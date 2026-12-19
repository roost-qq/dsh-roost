/**
 * 新消息信号判定（补充 / 纠正 / 撤回 / 任务取消）+ 遗留标签兼容剥离
 * ===================================================================
 *
 * B3a（159 §7）：interruptible 标签的教学 / 解析 / 锁轮语义已**退役**；本模块不再
 * 导出 `parseInterruptibleTag`，也不读取任何模型标签。只保留 `stripInterruptibleTags`
 * 作出站防泄漏的兼容剥离（旧模型 / 旧会话仍可能输出该标签；**仅兼容剥离，语义已退役，
 * 后续版本再移除**），代码块里的示例原样保留。
 *
 * 新语义全部来自入站消息本身（纯函数、零 IO）：
 *   · `isCorrectionText`：中文纠正词判定（剥离开头 @/空白，大小写不敏感）；
 *   · `decideSupplement`：忙时能否补充/纠正（开关 / 阶段 / 权限 / 未用工具 / 未重想）；
 *   · `classifyIncoming`：取消任务优先 → 撤回 → 纠正 → 补充 → 普通。
 */
import { codeRanges, inCode } from './outbound-actions.js';
import { parseCancelText } from './delegation-model.js';

/** 完整标签形状（仅兼容剥离用，不参与任何语义解析） */
const COMPLETE_TAG_RE = /<interruptible\b([^<>\n]*?)(?:\/>|>\s*(true|false|0|1|yes|no)?\s*<\/interruptible\s*>)/gi;

/**
 * 从 `<interruptible` 的 `<` 起，向后扫出残片结束位置（只吃标签语法字符）。
 * 仅兼容剥离使用。
 */
function fragmentEnd(s: string, start: number): number {
  const n = s.length;
  let i = start + '<interruptible'.length;
  while (i < n) {
    const ch = s[i];
    if (ch === '>') return i + 1;
    if (ch === '/' && s[i + 1] === '>') return i + 2;
    if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') break;
      i += 1;
      continue;
    }
    const rest = s.slice(i);
    const attr = rest.match(/^[A-Za-z_][\w-]*\s*=\s*(?:"[^"<>\n]*"|'[^'<>\n]*'|[^\s"'<>]*)/);
    if (attr) {
      i += attr[0].length;
      continue;
    }
    const bool = rest.match(/^(?:true|false|0|1|yes|no)(?![A-Za-z0-9_])/i);
    if (bool) {
      i += bool[0].length;
      continue;
    }
    break;
  }
  return i;
}

/**
 * 出站兼容剥离：删掉代码块之外所有 `<interruptible>` 标签（开/闭/自闭合/大小写混写），
 * 其余内容逐字保留（不 trim、不改换行与空白结构）。
 *
 * **仅兼容剥离，语义已退役**：不解析取值、不影响打断/补充判定；后续版本再移除。
 * 围栏 / 行内代码里的标签原样保留；不误伤 `<voice>` / `<say>` / `<<skip>>` 等现有标签。
 */
export function stripInterruptibleTags(raw: string): string {
  const s = String(raw ?? '');
  if (!s || !/interruptible/i.test(s)) return s;
  const ranges = codeRanges(s);
  const spans: Array<[number, number]> = [];
  const covered = (at: number) => spans.some(([a, b]) => at >= a && at < b);

  for (const m of s.matchAll(COMPLETE_TAG_RE)) {
    const at = m.index ?? 0;
    if (inCode(at, ranges)) continue;
    spans.push([at, at + m[0].length]);
  }
  for (const m of s.matchAll(/<\/interruptible\s*>/gi)) {
    const at = m.index ?? 0;
    if (inCode(at, ranges) || covered(at)) continue;
    spans.push([at, at + m[0].length]);
  }
  for (const m of s.matchAll(/<interruptible\b/gi)) {
    const at = m.index ?? 0;
    if (inCode(at, ranges) || covered(at)) continue;
    const end = fragmentEnd(s, at);
    if (end > at) spans.push([at, end]);
  }
  if (!spans.length) return s;

  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let last = 0;
  for (const [a, b] of spans) {
    if (a < last) continue;
    out += s.slice(last, a);
    last = b;
  }
  out += s.slice(last);
  return out;
}

/** 纠正词（159 §7.3，参考 aura queue.ts；可扩展中文口语） */
const CORRECTION_RE = /^(?:不对|说错了|打错了|改成|更正|算了|取消|别(?:发|做|改|执行|继续)|停止|等一下|停一下)/i;

/** 剥离开头空白与 @ 提及（含全角 ＠），保留其余原文 */
function stripLeadingMentions(text: any): string {
  let s = String(text ?? '');
  for (let i = 0; i < 4; i += 1) {
    const next = s.replace(/^(?:[\s\u3000]+|[@＠][^\s@＠]+[\s\u3000]*)/, '');
    if (next === s) break;
    s = next;
  }
  return s.trim();
}

/**
 * 是不是纠正词（中文口语）。
 * 剥离开头空白 / @ 提及后匹配，大小写不敏感；不判断当前是否有活跃轮。
 */
export function isCorrectionText(text: any): boolean {
  const s = stripLeadingMentions(text);
  if (!s) return false;
  return CORRECTION_RE.test(s);
}

export type SupplementDecision = { allow: boolean; reason: string };

/**
 * 忙时补充/纠正资格判定（替代旧 `decideInterrupt` 矩阵；**不读任何标签**）。
 *
 * 顺序（先到先拒）：
 *   1. `enabled === false` → disabled
 *   2. `active` 空 / 非对象 → no_active
 *   3. `active.stage !== 'model'` → stage
 *   4. `active.superseded === true` → superseded
 *   5. `restarted`（本轮/链已硬重想一次）→ restarted
 *   6. `usedTool`（本轮已调过工具/发过段，避免重复副作用）→ used_tool
 *   7. 权限门：私聊放行；群聊 owner / 本轮触发者 / mode==='must' → allow，否则 permission
 */
export function decideSupplement(input: {
  enabled?: boolean;
  active: any | null;
  senderId?: string;
  bucket?: string;
  mode?: string;
  usedTool?: boolean;
  restarted?: boolean;
}): SupplementDecision {
  const { enabled, active, senderId, bucket, mode } = input || ({} as any);
  if (enabled === false) return { allow: false, reason: 'disabled' };
  if (!active || typeof active !== 'object') return { allow: false, reason: 'no_active' };
  if (active.stage !== 'model') return { allow: false, reason: 'stage' };
  if (active.superseded === true) return { allow: false, reason: 'superseded' };
  if (input?.restarted === true || active.restarted === true) return { allow: false, reason: 'restarted' };
  if (input?.usedTool === true || active.usedTool === true) return { allow: false, reason: 'used_tool' };

  const kind = String(active.kind ?? '').trim().toLowerCase();
  const isPrivate = active.isPrivate === true || kind === 'private' || kind === 'c2c' || kind === 'dm';
  if (isPrivate) return { allow: true, reason: 'allow' };

  const who = String(senderId ?? '').trim();
  const bucketName = String(bucket ?? '').trim();
  const activeSender = String(active.senderId ?? '').trim();
  const must = String(mode ?? '').trim() === 'must';
  if (bucketName === 'owner') return { allow: true, reason: 'allow' };
  if (who !== '' && activeSender !== '' && who === activeSender) return { allow: true, reason: 'allow' };
  if (must) return { allow: true, reason: 'allow' };
  return { allow: false, reason: 'permission' };
}

export type IncomingKind = 'normal' | 'supplement' | 'correction' | 'recall' | 'cancel';

export type IncomingClassified = {
  kind: IncomingKind;
  text: string;
  reason: string;
  /** 任务取消命中时的任务编号（可空 = 取消当前用户唯一活跃任务） */
  cancelId?: string | null;
};

/**
 * 入站消息分类（159 §7.3 / §7.4）：
 *   1. **任务取消优先**：`parseCancelText` 命中且存在活跃任务 → `cancel`（不误吞普通聊天；
 *      无活跃任务时「取消任务」等短语不进入取消路径）；
 *   2. 撤回事件（`recall: true`）→ `recall`；
 *   3. 开关关 / 无活跃轮 / 守卫不通过 → `normal`；
 *   4. 纠正词 → `correction`；
 *   5. 其余 → `supplement`。
 */
export function classifyIncoming(input: {
  text?: any;
  enabled?: boolean;
  active?: any | null;
  hasActiveTask?: boolean;
  senderId?: string;
  bucket?: string;
  mode?: string;
  usedTool?: boolean;
  restarted?: boolean;
  recall?: boolean;
}): IncomingClassified {
  const text = String(input?.text ?? '').trim();
  const cancel = parseCancelText(text);
  if (cancel.matched && input?.hasActiveTask === true) {
    return { kind: 'cancel', text, reason: 'cancel_task', cancelId: cancel.id };
  }
  if (input?.recall === true) return { kind: 'recall', text, reason: 'recall' };
  if (input?.enabled === false) return { kind: 'normal', text, reason: 'disabled' };
  const gate = decideSupplement({ ...(input || {}), active: input?.active ?? null });
  if (!gate.allow) return { kind: 'normal', text, reason: gate.reason };
  if (isCorrectionText(text)) return { kind: 'correction', text, reason: 'correction' };
  return { kind: 'supplement', text, reason: 'supplement' };
}
