/**
 * 梗匹配纯逻辑：字面（沿用 memes.ts 旧规则）+ 拼音首字母 + 有限 ASCII 模糊。
 *
 * ## 为什么零依赖
 *
 * 仓内零运行依赖是铁律。这里只借 Node 自带的 `Intl.Collator('zh-CN')`
 * （ICU 按拼音排序）做「汉字 → 声母」映射，配一张 23 个边界字表与
 * 一张 40–60 条的常见多音字表；不做全拼、不做汉字 bigram Dice。
 *
 * 自检失败（无 ICU / 非拼音排序）时整体退回纯字面（不抛、不误配）——
 * 现象只是「拼音查不到」，字面/注入/工具照常可用。
 *
 * ## 边界
 *
 * 只接受字符串，不碰 fs / 网络 / 时间；所有函数确定性、无副作用。
 */

/** 23 个声母边界字（没有 i / u / v 声母行） */
export const INITIAL_BOUNDS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['a', '阿'], ['b', '八'], ['c', '擦'], ['d', '搭'], ['e', '蛾'], ['f', '发'],
  ['g', '噶'], ['h', '哈'], ['j', '击'], ['k', '喀'], ['l', '拉'], ['m', '妈'],
  ['n', '拿'], ['o', '哦'], ['p', '啪'], ['q', '期'], ['r', '然'], ['s', '撒'],
  ['t', '塌'], ['w', '挖'], ['x', '昔'], ['y', '压'], ['z', '匝'],
] as const);

/**
 * 只收「首字母会变」的常见多音字（58 条，值按字母去重）。
 *
 * 不以全量字典为目标：表越长约容易把不是多音的字也塞进来。
 */
export const POLYPHONE_INITIALS: Readonly<Record<string, string>> = Object.freeze({
  长: 'cz', 重: 'cz', 行: 'xh', 乐: 'ly', 传: 'cz', 朝: 'cz', 藏: 'cz', 曾: 'cz',
  参: 'cs', 单: 'dcs', 解: 'jx', 降: 'jx', 系: 'xj', 奇: 'qj', 会: 'hk', 便: 'bp',
  提: 'td', 宿: 'sx', 查: 'cz', 沈: 'sc', 厦: 'sx', 仇: 'cq', 折: 'zs', 弹: 'dt',
  调: 'dt', 区: 'qo', 泊: 'bp', 否: 'fp', 辟: 'pb', 扁: 'bp', 禅: 'cs', 颤: 'cz',
  车: 'cj', 乘: 'cs', 盛: 'cs', 畜: 'cx', 伺: 'cs', 刹: 'cs', 幢: 'cz', 恶: 'ew',
  秘: 'mb', 率: 'ls', 磅: 'bp', 膀: 'bp', 堡: 'bp', 暴: 'bp', 炮: 'pb', 澄: 'cd',
  匙: 'cs', 臭: 'cx', 卡: 'kq', 壳: 'kq', 蔓: 'mw', 弄: 'nl', 栖: 'qx', 尉: 'wy',
  校: 'xj', 给: 'gj',
});

/** 字符缓存上限（与参考实现同口径），满了整体清空重来 */
const CHAR_CACHE_MAX = 8192;

/** ASCII 字母数字：返回自身小写 */
const ASCII_ALNUM = /^[a-zA-Z0-9]$/;
/** 拉丁词边界口径（与 memes.ts 一致） */
const LATIN = /[a-z0-9_]/;
/** 汉字区：基本区 + 扩展 A + 兼容区（够覆盖日常词条与梗） */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function detectCollator(): Intl.Collator | null {
  try {
    if (typeof Intl === 'undefined' || typeof Intl.Collator !== 'function') return null;
    const collator = new Intl.Collator('zh-CN', { sensitivity: 'base' });
    /** 样本自检：边界字必须严格递增，且常见字落在对应声母段内 */
    for (let i = 1; i < INITIAL_BOUNDS.length; i += 1) {
      if (!(collator.compare(INITIAL_BOUNDS[i - 1][1], INITIAL_BOUNDS[i][1]) < 0)) return null;
    }
    if (!(collator.compare('发', '防') <= 0 && collator.compare('防', '噶') < 0)) return null;
    if (!(collator.compare('啪', '破') <= 0 && collator.compare('破', '期') < 0)) return null;
    if (!(collator.compare('阿', '八') < 0 && collator.compare('匝', '做') <= 0)) return null;
    return collator;
  } catch {
    return null;
  }
}

const COLLATOR = detectCollator();

/** `Intl.Collator` 可用性自检结果；false 时所有拼音层退化为空 */
export const pinyinAvailable = Boolean(COLLATOR);

const charCache = new Map<string, string>();

/**
 * 单个字符的首字母。
 *
 * ASCII 字母数字返回自身小写；符号 / 表情 / 空白返回空串；
 * 汉字用边界字二分（排序键即拼音）；无可用 collator 或越界返回空串。
 */
export function charInitials(ch: string, opts: { available?: boolean } = {}): string {
  const s = String(ch ?? '').slice(0, 2);
  if (!s) return '';
  const available = opts.available === undefined ? pinyinAvailable : Boolean(opts.available);
  if (!available || !COLLATOR) return '';
  if (ASCII_ALNUM.test(s)) return s.toLowerCase();
  if (!HAN.test(s)) return '';
  const cached = charCache.get(s);
  if (cached !== undefined) return cached;
  let out = '';
  let lo = 0;
  let hi = INITIAL_BOUNDS.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cmp = COLLATOR.compare(INITIAL_BOUNDS[mid][1], s);
    if (cmp <= 0) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found >= 0) out = INITIAL_BOUNDS[found][0];
  if (charCache.size >= CHAR_CACHE_MAX) charCache.clear();
  charCache.set(s, out);
  return out;
}

/** 一个字符的全部可能首字母（含多音字）；符号/表情/空白返回空数组 */
function initialOptions(ch: string, available: boolean): string[] {
  if (!available) return [];
  if (ASCII_ALNUM.test(ch)) return [ch.toLowerCase()];
  if (!HAN.test(ch)) return [];
  const primary = charInitials(ch, { available });
  const extra = POLYPHONE_INITIALS[ch] || '';
  const out: string[] = [];
  if (primary) out.push(primary);
  for (const it of extra) {
    if (it && !out.includes(it)) out.push(it);
  }
  return out;
}

/**
 * 把文本逐字符展开为所有首字母组合。
 *
 * - `available:false` 或空/纯符号 → `[]`；
 * - 乘积超过 `cap`（默认 16）时截断，保留最早（默认优先）的组合；
 * - ASCII 字符原样保留小写（因此 `xswl` 自身就是首字母串）。
 */
export function initialsVariants(text: string, cap = 16, opts: { available?: boolean } = {}): string[] {
  const available = opts.available === undefined ? pinyinAvailable : Boolean(opts.available);
  if (!available) return [];
  const raw = String(text ?? '').normalize('NFKC').toLowerCase();
  if (!raw) return [];
  const limit = Math.max(1, Math.trunc(Number(cap) || 16));
  let variants = [''];
  for (const ch of raw) {
    if (ch === ' ') continue;
    const options = initialOptions(ch, available);
    if (!options.length) continue;
    const next: string[] = [];
    outer: for (const base of variants) {
      for (const one of options) {
        const joined = base + one;
        if (!next.includes(joined)) next.push(joined);
        if (next.length >= limit) break outer;
      }
    }
    if (next.length) variants = next;
  }
  return variants.filter(Boolean);
}

/**
 * 紧凑化：NFKC → 小写 → 去掉空白与标点/符号（`\p{P}` / `\p{S}`）。
 *
 * 用于拼音/模糊层；判重与落盘仍用 `normalizeMemeKey`（保持历史行为）。
 */
export function compactMemeText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/** 与 memes.ts 的 `normalizeMemeKey` 同口径（不 strip 标点） */
export function normalizeMemeText(value: unknown): string {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

/** 拉丁词按边界：`ai` 不该命中 `mail`（与 memes.ts 逐字一致） */
export function containsAsciiKey(text: string, key: string): boolean {
  if (!key) return false;
  let from = 0;
  for (let at = text.indexOf(key, from); at >= 0; at = text.indexOf(key, from)) {
    const left = LATIN.test(key[0]) && at > 0 && LATIN.test(text[at - 1]);
    const right = LATIN.test(key.at(-1) as string) && at + key.length < text.length && LATIN.test(text[at + key.length]);
    if (!left && !right) return true;
    from = at + key.length;
  }
  return false;
}

/**
 * 有界编辑距离（Levenshtein）。
 *
 * `max` 给定后超过上限提前返回 `max + 1`，避免长串白算。
 * 只应喂短 ASCII 串；调用方负责长度/字符集门槛。
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  const s = String(a ?? '');
  const t = String(b ?? '');
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  if (Math.abs(s.length - t.length) > max) return max + 1;
  let prev = Array.from({ length: t.length + 1 }, (_, j) => j);
  let cur = new Array<number>(t.length + 1);
  for (let i = 1; i <= s.length; i += 1) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev[t.length];
}

function normalizeForScore(keyInfo: any, queryCompact: string, available: boolean) {
  if (keyInfo && typeof keyInfo === 'object') {
    const raw = String(keyInfo.raw ?? '');
    const compact = keyInfo.compact !== undefined ? String(keyInfo.compact) : compactMemeText(raw);
    const initials = Array.isArray(keyInfo.initials)
      ? keyInfo.initials.map(String).filter(Boolean)
      : (available ? initialsVariants(compact, 16, { available }) : []);
    return { raw, compact, initials };
  }
  const raw = normalizeMemeText(keyInfo);
  const compact = compactMemeText(raw);
  const initials = available ? initialsVariants(compact, 16, { available }) : [];
  return { raw, compact, initials };
}

export interface PreparedMemeQuery {
  text: string;
  normalized: string;
  compact: string;
  term: boolean;
  fuzzy: boolean;
  mode: 'query' | 'message';
  available: boolean;
  /** query 模式下由 compact 推出的首字母串候选（纯 ASCII 即自身） */
  queryInitials: string[];
  /** message 模式下从整段文本抽出的拉丁/数字 token（2–24 位，≤32 个） */
  tokens: string[];
}

/**
 * 预先整理查询（整条 `lookupDetailed` 只跑一次，避免对 2 万 key 反复归一/抽 token）。
 */
export function prepareMemeQuery(text: unknown, opts: { mode?: string; available?: boolean } = {}): PreparedMemeQuery {
  const mode: 'query' | 'message' = opts.mode === 'query' ? 'query' : 'message';
  const available = opts.available === undefined ? pinyinAvailable : Boolean(opts.available);
  const raw = String(text ?? '');
  const normalized = normalizeMemeText(raw);
  const compact = compactMemeText(raw);
  const term = normalized.length <= 24;
  const fuzzy = normalized.length >= 2;

  let queryInitials: string[] = [];
  let tokens: string[] = [];
  if (available && compact) {
    if (mode === 'query') {
      if (/^[a-z0-9]+$/.test(compact)) {
        queryInitials = [compact];
      } else {
        queryInitials = initialsVariants(compact, 16, { available });
      }
    } else {
      /** 只吃拉丁 token，不把整句汉字的首字母拿来硬配（避免长句张冠李戴） */
      const found = normalized.match(/[a-z0-9_]+/g) || [];
      const seen = new Set<string>();
      for (const token of found) {
        if (token.length < 2 || token.length > 24) continue;
        if (seen.has(token)) continue;
        seen.add(token);
        tokens.push(token);
        if (tokens.length >= 32) break;
      }
    }
  }
  return { text: raw, normalized, compact, term, fuzzy, mode, available, queryInitials, tokens };
}

export type MemeMatchKind = 'exact' | 'contains' | 'initials' | 'initials-contains' | 'fuzzy';

export interface MemeScore {
  score: number;
  match: MemeMatchKind;
}

const MIN_INITIAL_EXACT = 2;
const MIN_INITIAL_CONTAINS = 3;
const MIN_FUZZY_LEN = 4;
/** 新层（拼音/模糊）分值上限：必须低于旧字面长句最低分 30 + len */
const MAX_NEW_SCORE = 29;

function isAsciiCompact(s: string): boolean {
  return /^[a-z0-9]+$/.test(s);
}

function scoreInitialsPair(
  qStr: string,
  kStr: string,
  best: MemeScore | null,
  asciiQuery: boolean,
): MemeScore | null {
  if (!qStr || !kStr) return best;
  let out = best;
  const take = (score: number, match: MemeMatchKind) => {
    if (!out || score > out.score) out = { score, match };
  };
  const asciiLong = asciiQuery && qStr.length >= MIN_FUZZY_LEN;
  const close = asciiLong ? editDistance(qStr, kStr, 2) <= 1 : false;
  if (qStr.length >= MIN_INITIAL_EXACT && qStr === kStr) {
    take(Math.min(26 + Math.min(qStr.length, 8), MAX_NEW_SCORE), 'initials');
  }
  /**
   * 纯 ASCII 查询（拉丁 token）只走「整词精确 / 短前缀包含 / 长度≥4 的编辑距离 1」；
   * 不允许「key 只是长 token 的一段」（xswlll 不该被 xswl 的 contains 吞掉）。
   * 中文查询推出的首字母串没有这层整词语义，包含规则照常。
   */
  if (qStr.length >= MIN_INITIAL_CONTAINS && kStr.includes(qStr) && !close) {
    take(Math.min(22 + Math.min(qStr.length, 8), MAX_NEW_SCORE), 'initials-contains');
  }
  if (!asciiQuery && kStr.length >= MIN_INITIAL_CONTAINS && qStr.includes(kStr)) {
    take(Math.min(18 + Math.min(kStr.length, 8), MAX_NEW_SCORE), 'initials-contains');
  }
  return out;
}

function scoreFuzzyCandidate(qCompact: string, cand: string, best: MemeScore | null): MemeScore | null {
  if (!qCompact || !cand) return best;
  if (!isAsciiCompact(qCompact) || qCompact.length < MIN_FUZZY_LEN) return best;
  if (!isAsciiCompact(cand)) return best;
  const d = editDistance(qCompact, cand, 1);
  if (d > 1) return best;
  const score = Math.min(12 + Math.min(Math.max(qCompact.length, cand.length), 5), 17);
  if (!best || score > best.score) return { score, match: 'fuzzy' };
  return best;
}

/**
 * 为单个词条 key 打分（取字面 / 首字母 / 模糊中最高者）。
 *
 * `query` 可以是 `prepareMemeQuery` 的产物，也可以是原始文本；
 * `key` 可以是预计算对象 `{ raw, compact, initials }` 或原始 key 字符串。
 * 无可命中项返回 `null`。
 */
export function scoreMemeMatch(
  query: PreparedMemeQuery | string,
  keyInfo: any,
  opts: { mode?: string; available?: boolean } = {},
): MemeScore | null {
  const prep = typeof query === 'string'
    ? prepareMemeQuery(query, opts)
    : query;
  if (!prep || !prep.normalized) return null;
  const available = prep.available;
  const key = normalizeForScore(keyInfo, prep.compact, available);
  if (!key.raw) return null;

  let best: MemeScore | null = null;
  const take = (score: number, match: MemeMatchKind) => {
    if (!best || score > best.score) best = { score, match };
  };

  /** 1) 字面规则：与旧版逐字一致（含边界与单字限制） */
  const q = prep.normalized;
  if (key.raw === q) take(100 + key.raw.length, 'exact');
  else if (prep.term && prep.fuzzy && containsAsciiKey(key.raw, q)) take(50 + q.length, 'contains');
  else if (prep.term && prep.fuzzy && containsAsciiKey(q, key.raw)) take(40 + key.raw.length, 'contains');
  else if (!prep.term && containsAsciiKey(q, key.raw)) take(30 + key.raw.length, 'contains');

  if (!available || !key.initials.length) return best;

  /** 2) 首字母 / 模糊层：query 模式用 compact 推首字母串，message 模式只用 token */
  const asciiQuery = prep.mode === 'message' || /^[a-z0-9]+$/.test(prep.compact);
  const qList = prep.mode === 'query' ? prep.queryInitials : prep.tokens;
  for (const qStr of qList) {
    for (const kStr of key.initials) {
      best = scoreInitialsPair(qStr, kStr, best, asciiQuery);
    }
    if (isAsciiCompact(qStr) && qStr.length >= MIN_FUZZY_LEN) {
      best = scoreFuzzyCandidate(qStr, key.compact, best);
      for (const kStr of key.initials) {
        best = scoreFuzzyCandidate(qStr, kStr, best);
      }
    }
  }
  return best;
}
