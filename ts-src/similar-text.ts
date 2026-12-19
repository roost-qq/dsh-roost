/**
 * 文本相似度与出站去重判定（U63，零依赖纯函数）。
 *
 * 为什么单独一个文件：全仓以前有三套相似度口径——
 *   · `outbound-dup.ts`：bigram Jaccard，只去空白、不去标点，名字却叫 `diceOf`；
 *   · `awake.ts`：bigram Dice（可重复计数）+ 先抹括号动作；
 *   · `memory.ts`：bigram Jaccard + 否定词/数字冲突护栏。
 * 三套数值互不可比，调阈值只能靠猜。这里收口成一份纯函数：
 *   · `normalizeForSimilarity`：小写、去 `<message>` 标签、去空白/标点/符号；
 *   · `similarText`：按 code point 切 bigram 集合做 Jaccard（中文/日文/韩文安全）；
 *   · `conflictOf`：否定词计数或数字序列不一致 → 判定「改口」而不是「复述」；
 *   · `dupExemptReason`：URL / 代码 / 模型标记 / 引用 / 卡片 / 媒体 / 显式豁免；
 *   · `shouldSuppressDuplicate`：发送前统一判定，返回原因供单测与审计。
 *
 * 默认口径（D63 推荐）：默认关（由配置 `chat.outboundDedup.enabled` 控制）、
 * 开启后阈值 0.45、归一化后短于 8 字不判重、超长取头尾各半、否定/数字冲突不拦。
 */

/** 开启后默认阈值（D63 推荐：0.45） */
export const SIMILAR_SOFT_DEFAULT = 0.45;
/** 阈值下限：再低几乎什么都能撞上，误伤不可控 */
export const SIMILAR_MIN_THRESHOLD = 0.2;
/** 阈值上限：再高只挡一字不差，失去「抑制复述」的意义 */
export const SIMILAR_MAX_THRESHOLD = 0.9;

/** 否定词集（与 `memory.ts` 的 conflicting 同思路；抽到这里共用） */
const NEG_WORDS = /[不没无非未勿否别]/g;
/** 数字序列（整数/小数），用于发现「3 栋」→「4 栋」这类改口 */
const NUM_RE = /\d+(?:\.\d+)?/g;

/**
 * 归一化：只保留「有信息量」的字符。
 *
 * - 去掉 `<message>` / `</message>` 这类包裹标签（aura 同源做法）；
 * - 转小写；
 * - 去掉 Unicode 空白、标点、符号（`\s` + `\p{P}` + `\p{S}`）。
 *
 * 幂等：对已归一化的串再跑一次结果不变；空/纯符号返回空串。
 */
export function normalizeForSimilarity(text: unknown): string {
  return String(text ?? '')
    .replace(/<\/?message\b[^>]*>/gi, '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 两个 bigram 集合的 Jaccard（导出供 memory 等保留各自归一化差异的调用方复用同一口径） */
export function jaccardSets(A: Set<string>, B: Set<string>): number {
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const g of A) if (B.has(g)) hit += 1;
  return hit / (A.size + B.size - hit);
}

/** 按 code point 切字符 bigram 集合；长度 1 时放单字（避免「嗯」永远无特征） */
export function bigramSetOf(normalized: string): Set<string> {
  const chars = Array.from(normalized);
  const out = new Set<string>();
  for (let i = 0; i + 1 < chars.length; i += 1) out.add(chars[i] + chars[i + 1]);
  if (!out.size && chars.length) out.add(chars[0]);
  return out;
}

function jaccard(A: Set<string>, B: Set<string>): number {
  return jaccardSets(A, B);
}

/**
 * 字符 bigram 集合 Jaccard 相似度（0~1）。
 *
 * - 空串（归一化后）返回 0；
 * - 归一化后完全相同返回 1；
 * - 逐 code point 切分，中文/emoji 不会被代理对切坏。
 */
export function similarText(a: unknown, b: unknown): number {
  const x = normalizeForSimilarity(a);
  const y = normalizeForSimilarity(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  return jaccard(bigramSetOf(x), bigramSetOf(y));
}

/**
 * 两句话是不是「字面像但意思相反」：否定词个数不同，或数字序列不同。
 *
 * 只查两件零成本的事；宁可漏判（继续让模型显式改口），也不能把相反的意思
 * 当复述吞掉。`memory.ts` 的 `conflicting` 也走这里，保证同一口径。
 */
export function conflictOf(a: unknown, b: unknown): boolean {
  const x = String(a ?? '');
  const y = String(b ?? '');
  const nx = (x.match(NEG_WORDS) || []).length;
  const ny = (y.match(NEG_WORDS) || []).length;
  if (nx !== ny) return true;
  const dx = x.match(NUM_RE) || [];
  const dy = y.match(NUM_RE) || [];
  if (dx.length !== dy.length) return true;
  return dx.some((n, i) => n !== dy[i]);
}

export type DupExemptReason = '' | 'exempt' | 'media' | 'marker' | 'url' | 'code' | 'quote';

export interface DupExemptMeta {
  hasCard?: boolean;
  hasMedia?: boolean;
  exempt?: boolean;
  dedupeExempt?: boolean;
  requestId?: string;
  retriesSame?: boolean;
}

/**
 * 豁免判定：只要命中任一项，该条**不参与判重也不覆盖基准**。
 *
 * 优先级（先命中的先返回）：
 *   · `exempt`：显式 `dedupeExempt` / 同 `requestId` 重试（`retriesSame`）→ 放行并重置基准；
 *   · `media`：卡片/媒体（`hasCard`/`hasMedia`）——正文常为空或只是图床 URL；
 *   · `url`：含 http(s) / qqbot-media / file URL；
 *   · `code`：三连代码块或成对反引号；
 *   · `quote`：引用块/合并转发摘要开头、或 `<<quote:>>` 标记；
 *   · `marker`：`<<...>>` 模型标记（image/say/file/at/face/…）。
 *
 * 注意：`requestId` 单独存在**不豁免**（`qq_send` 每条都带幂等键，若豁免
 * 等于把分段回复整条路放掉）；只有同 requestId 重试（`retriesSame`）或显式
 * `dedupeExempt` 才按 `exempt` 处理。
 */
export function dupExemptReason(rawText: unknown, meta: DupExemptMeta = {}): DupExemptReason {
  const m = meta || {};
  if (m.exempt === true || m.dedupeExempt === true || m.retriesSame === true) return 'exempt';
  if (m.hasMedia === true || m.hasCard === true) return 'media';
  const s = String(rawText ?? '');
  if (!s) return '';
  if (/https?:\/\/|qqbot-media:\/\/|file:\/\//i.test(s)) return 'url';
  /** 三连代码块，或成对反引号（行内代码）；单个孤立反引号不算 */
  if (s.includes('```') || (s.match(/`/g) || []).length >= 2) return 'code';
  if (/^\s*(?:（引用了这句：|\(引用了这句：|【合并转发|\[合并转发|合并转发[:：]|引用[:：])/.test(s) || /<<\s*quote\b/i.test(s)) return 'quote';
  if (/<<[\s\S]*?>>/.test(s)) return 'marker';
  return '';
}

export interface DupGuardOpts {
  /** 阈值（夹到 0.2..0.9，非法/NaN → 0.45） */
  threshold?: number;
  /** 归一化后短于这个字数不判重（默认 8） */
  minLen?: number;
  /** 超长截头尾各一半（默认 2000） */
  maxChars?: number;
  /** 否定词/数字不一致时不拦（默认 true） */
  conflict?: boolean;
  /** 透传豁免元信息（调用方从通道载荷拿到的 hasCard/hasMedia/...） */
  hasCard?: boolean;
  hasMedia?: boolean;
  exempt?: boolean;
  dedupeExempt?: boolean;
  retriesSame?: boolean;
  requestId?: string;
}

export type DupReason =
  | 'ok' | 'empty' | 'short' | 'exempt'
  | 'media' | 'marker' | 'url' | 'code' | 'quote'
  | 'conflict' | 'below' | 'match';

export interface DupDecision {
  suppress: boolean;
  score: number;
  reason: DupReason;
}

/** 阈值夹取：非法/NaN/空 → 默认 0.45；越界夹到 0.2..0.9 */
export function clampSimilarThreshold(v: unknown): number {
  if (v === undefined || v === null || v === '') return SIMILAR_SOFT_DEFAULT;
  const n = Number(v);
  if (!Number.isFinite(n)) return SIMILAR_SOFT_DEFAULT;
  return Math.min(SIMILAR_MAX_THRESHOLD, Math.max(SIMILAR_MIN_THRESHOLD, n));
}

/** 超长文本取头尾各半（按 code point），避免只比前半段误判 */
function headTail(normalized: string, maxChars: number): string {
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  const head = Math.floor(maxChars / 2);
  const tail = maxChars - head;
  return chars.slice(0, head).join('') + chars.slice(chars.length - tail).join('');
}

/**
 * 发送前统一判定：返回是否拦截、相似度与原因（供单测与审计）。
 *
 * 顺序：空 → 豁免（任一侧命中即放行）→ 归一化空 → 短句 → 冲突 → 阈值。
 * 注意豁免检查放在短句之前：`<<image: #3>>` 归一化后只剩 `image3`（6 字），
 * 若先判短句会被报成 `short`，审计就看不出是标记豁免。
 */
export function shouldSuppressDuplicate(prev: unknown, next: unknown, opts: DupGuardOpts = {}): DupDecision {
  const o = opts || {};
  const rawNext = String(next ?? '');
  const rawPrev = String(prev ?? '');
  if (!rawNext.trim() || !rawPrev.trim()) return { suppress: false, score: 0, reason: 'empty' };

  const exNext = dupExemptReason(rawNext, o);
  if (exNext) return { suppress: false, score: 0, reason: exNext };
  const exPrev = dupExemptReason(rawPrev, o);
  if (exPrev) return { suppress: false, score: 0, reason: exPrev };

  const a = normalizeForSimilarity(rawPrev);
  const b = normalizeForSimilarity(rawNext);
  if (!a || !b) return { suppress: false, score: 0, reason: 'empty' };

  const threshold = clampSimilarThreshold(o.threshold);
  const minLenRaw = Number(o.minLen);
  const minLen = Number.isFinite(minLenRaw) ? Math.max(1, Math.floor(minLenRaw)) : 8;
  const maxCharsRaw = Number(o.maxChars);
  const maxChars = Number.isFinite(maxCharsRaw) && maxCharsRaw > 0 ? Math.max(2, Math.floor(maxCharsRaw)) : 2000;

  const aCmp = headTail(a, maxChars);
  const bCmp = headTail(b, maxChars);
  const score = aCmp === bCmp ? 1 : jaccard(bigramSetOf(aCmp), bigramSetOf(bCmp));

  if (Array.from(a).length < minLen || Array.from(b).length < minLen) {
    return { suppress: false, score, reason: 'short' };
  }
  if (o.conflict !== false && conflictOf(rawPrev, rawNext)) {
    return { suppress: false, score, reason: 'conflict' };
  }
  if (score >= threshold) return { suppress: true, score, reason: 'match' };
  return { suppress: false, score, reason: 'below' };
}
