/**
 * 扩展代发决断（brokerReview，对齐 aurabot V2 `broker.ts` 口径，任务 014）。
 *
 * 只用于「扩展/模块以主人名义私聊主人」这一条代发路径（触发门控在 `ext-api-hooks`）：
 *   · 输入：原文前 800 字进提示词；附人格（前 5000 字）、心情、主人档案、记忆 ≤8 条
 *     （每条 90 字）、最近聊天 ≤20 条与重复内容提示；任一上下文缺失或抛错都降级为空段；
 *   · 输出：模型只输出 `原样` 或 `/`（SILENCE）；只认 trim 后严格等于 `原样` 且原文非空 → 发原文，
 *     其余（含 `/`、解释性长句、空串）一律不发。**绝不拿模型输出替换正文**；
 *   · 模型回合：由宿主注入的 `runTurn` 走无工具直调（`noTools: true`、`timeoutMs: 120000`）；
 *   · 失败策略：任何异常 `log.warn` 后按原文放行（fail-open）；
 *   · 开关：复用宿主注入的 `enabledOf`（`extensions.enabled`），无独立配置键；
 *     不写审核日志文件、不扣任何审核配额、不设一键放行。
 */

export const BROKER_KEEP = '原样';
export const BROKER_SILENCE = '/';
export const BROKER_MAX_INPUT = 800;
export const BROKER_PERSONA_MAX = 5000;
export const BROKER_TIMEOUT_MS = 120000;

export const BROKER_SYSTEM_PROMPT = [
  '你是 QQ 消息代发决断器，只判断一条以你名义私聊主人的消息要不要发出去。',
  '本请求没有任何工具可用，不要调用工具；不要解释、不要复述正文、不要输出 JSON。',
  '只输出两个字「原样」（表示原文照发）或一个斜杠「/」（表示不发）。',
].join('\n');

const isObj = (v: any): boolean => v !== null && typeof v === 'object';

function strOf(v: any): string {
  return v == null ? '' : String(v);
}

function propOr(obj: any, key: string, fallback: any): any {
  if (obj == null) return fallback;
  return obj[key] == null ? fallback : obj[key];
}

function arrOf(v: any): any[] {
  return Array.isArray(v) ? v : [];
}

function safeCall(fn: () => any, fallback: any): any {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function safeText(fn: () => any): string {
  try {
    return strOf(fn()).trim();
  } catch {
    return '';
  }
}

/** 门控纯函数：仅私聊（c2c）且目标等于主人 id 时才需要代发决断 */
export function shouldBrokerReview(input: any = {}): boolean {
  const box = isObj(input) ? input : {};
  const t = strOf(propOr(box, 'target', ''));
  const o = strOf(propOr(box, 'ownerId', ''));
  const idsOk = t !== '' && o !== '' && t === o;
  return box.scene === 'c2c' && idsOk;
}

export function clipBrokerText(text: any, max = BROKER_MAX_INPUT): string {
  const n = Number(max);
  const limit = Math.max(0, Number.isFinite(n) ? n : 0);
  return strOf(text).slice(0, limit);
}

/** verdict 解析纯函数：只认 `原样`；返回的 `text` 永远是原文，绝不采用模型回显 */
export function parseBrokerVerdict(raw: any, text: any) {
  const original = strOf(text);
  const verdict = strOf(raw).trim();
  const send = verdict === BROKER_KEEP && original !== '';
  return { ok: true, send, text: original, reviewed: true };
}

/* ---------------- 主人档案段 ---------------- */

function formatProfileLine(p: any, ownerName: string): string {
  if (!p) return '';
  return typeof p === 'string' ? profileFromString(p, ownerName) : profileFromObj(p, ownerName);
}

function profileFromString(p: string, ownerName: string): string {
  const s = p.trim();
  return s ? `关于${ownerName}：${s.slice(0, 200)}` : '';
}

function profilePart(p: any, key: string, wrap: (v: string) => string, max: number): string {
  const s = strOf(propOr(p, key, '')).trim();
  return s ? wrap(s.slice(0, max)) : '';
}

function profileHandlePart(p: any): string {
  const raw = firstNonBlank([
    propOr(p, 'handle', ''),
    propOr(p, 'impression', ''),
    propOr(p, 'tips', ''),
  ]);
  const s = strOf(raw).trim();
  return s ? `你们的相处/印象：${s.slice(0, 60)}` : '';
}

function firstNonBlank(list: any[]): any {
  for (const v of list) {
    if (strOf(v).trim() !== '') return v;
  }
  return '';
}

function profileFromObj(p: any, ownerName: string): string {
  const parts = [
    profilePart(p, 'alias', (v) => `你平时叫 TA「${v}」`, 40),
    profilePart(p, 'persona', (v) => `TA 是${v}`, 60),
    profileHandlePart(p),
  ].filter(Boolean);
  return parts.length ? `关于${ownerName}：${parts.join('；')}` : '';
}

/* ---------------- 记忆段 ---------------- */

function itemRawText(item: any): string {
  if (!isObj(item)) return strOf(item).trim();
  return strOf(propOr(item, 'text', '')).trim();
}

function pushMemRow(rows: any[], seen: Set<string>, item: any) {
  if (rows.length >= 8) return;
  const s = itemRawText(item);
  if (s === '') return;
  if (seen.has(s)) return;
  seen.add(s);
  const at = Number(propOr(isObj(item) ? item : null, 'at', 0));
  rows.push({ text: s, at: Number.isFinite(at) ? at : 0 });
}

function recallQueries(ctxIn: any): string[] {
  const head = strOf(propOr(ctxIn, 'text', '')).slice(0, 200);
  return [head, strOf(propOr(ctxIn, 'ownerName', ''))].filter(Boolean);
}

function recallHits(mem: any, q: string): any[] {
  const hits = safeCall(
    () => mem.recall(q, { limit: 8, about: '', where: '代发决断', shown: false, excludeAbout: '' }),
    [],
  );
  return arrOf(hits);
}

function collectRecallRows(mem: any, ctxIn: any, push: (it: any) => void) {
  if (typeof mem.recall !== 'function') return;
  for (const q of recallQueries(ctxIn)) {
    recallHits(mem, q).forEach((h) => push(propOr(h, 'it', h)));
  }
}

function collectRankedRows(mem: any, ctxIn: any, push: (it: any) => void) {
  if (typeof mem.listRanked !== 'function') return;
  const r = safeCall(() => mem.listRanked(ctxIn.target, ctxIn.aliases, { annotate: false }), {});
  const box = isObj(r) ? r : {};
  [...arrOf(propOr(box, 'chat', [])), ...arrOf(propOr(box, 'global', []))].forEach(push);
}

function listFallbackItems(l: any): any[] {
  if (Array.isArray(l)) return l;
  const box = isObj(l) ? l : {};
  return [...arrOf(propOr(box, 'chat', [])), ...arrOf(propOr(box, 'global', []))];
}

function collectFallbackList(mem: any, ctxIn: any, rows: any[], push: (it: any) => void) {
  if (rows.length > 0) return;
  if (typeof mem.list !== 'function') return;
  const l = safeCall(() => mem.list(ctxIn.target, ctxIn.aliases), null);
  listFallbackItems(l).forEach(push);
}

function memLineText(r: any, nowMs: number): string {
  const fresh = r.at > 0 && nowMs - r.at < 10 * 60 * 1000;
  const note = fresh ? '（刚刚记下的，可能正是这条消息自己写的）' : '';
  return `· ${r.text.slice(0, 90)}${note}`;
}

function memSection(rows: any[]): string {
  if (!rows.length) return '';
  const nowMs = Date.now();
  return `【她记得的事】\n${rows.slice(0, 8).map((r) => memLineText(r, nowMs)).join('\n')}`;
}

function buildMemLine(mem: any, ctxIn: any): string {
  if (!isObj(mem)) return '';
  const rows: any[] = [];
  const seen = new Set<string>();
  const push = (it: any) => pushMemRow(rows, seen, it);
  collectRecallRows(mem, ctxIn, push);
  collectRankedRows(mem, ctxIn, push);
  collectFallbackList(mem, ctxIn, rows, push);
  return memSection(rows);
}

/* ---------------- 最近聊天段 ---------------- */

const normProbe = (s: any): string =>
  strOf(s).replace(/[^一-龥a-zA-Z0-9]/g, '').slice(0, 120);

function oneLine(s: any, max: number): string {
  return strOf(s).replace(/\n/g, ' ').slice(0, max);
}

function isActiveRow(e: any): boolean {
  if (!isObj(e)) return false;
  return [propOr(e, 'forgottenAt', null), propOr(e, 'invalidAt', null), propOr(e, 'invalidatedAt', null)]
    .every((v) => !v);
}

function toRecentRow(e: any) {
  const isBot = propOr(e, 'role', '') === 'bot' || propOr(e, 'who', '') === 'bot';
  const at = Number(propOr(e, 'at', 0));
  return {
    who: isBot ? 'bot' : 'owner',
    raw: strOf(propOr(e, 'text', '')).trim(),
    at: Number.isFinite(at) ? at : 0,
  };
}

function prepareRecentRows(rowsIn: any): any[] {
  if (!Array.isArray(rowsIn)) return [];
  return rowsIn
    .filter(isActiveRow)
    .map(toRecentRow)
    .filter((r) => r.raw !== '')
    .sort((a, b) => a.at - b.at);
}

function isSimilarBotRow(r: any, probe: string): boolean {
  const t = normProbe(r.raw);
  if (t === '') return false;
  const head = probe.slice(0, 12);
  return t.includes(head) || t.slice(0, 12) === head;
}

function findRepeatRow(rows: any[], text: any): any {
  const probe = normProbe(text);
  if (probe.length < 8) return null;
  const recentBot = rows.filter((r) => r.who === 'bot').slice(-30);
  const hit = recentBot.find((r) => isSimilarBotRow(r, probe));
  return hit || null;
}

function dupNoteOf(repeated: any): string {
  if (!repeated) return '\n（你在私聊里最近没发过几乎一样的内容。）';
  return `\n（注意：你最近已经发过很像的话：「${oneLine(repeated.raw, 60)}」——这条如果再发就是重复打扰。）`;
}

function recentSection(tail: any[], repeated: any, ownerName: string): string {
  const lines = tail.map((e) => `${e.who === 'bot' ? '你' : ownerName}：${oneLine(e.raw, 50)}`).join('\n');
  return `你们最近聊过（越靠后越新）：\n${lines}${dupNoteOf(repeated)}`;
}

function buildRecentLine(rowsIn: any, ctxIn: any): string {
  const rows = prepareRecentRows(rowsIn);
  const tail = rows.slice(-20);
  if (!tail.length) return '';
  const repeated = findRepeatRow(rows, propOr(ctxIn, 'text', ''));
  return recentSection(tail, repeated, strOf(propOr(ctxIn, 'ownerName', '主人')));
}

/* ---------------- Prompt 组装与决断主流程 ---------------- */

export function buildBrokerPrompt(opts: any = {}): string {
  const {
    text, ownerName = '主人', moduleId = '模块', persona = '',
    moodLine = '', profileLine = '', memLine = '', recentLine = '',
  } = opts || {};
  return [
    `【系统提醒，不是${ownerName}说的话】模块「${moduleId}」想以你的名义私聊${ownerName}一条消息，原文如下：`,
    '━━━━━━━━━━━━',
    clipBrokerText(text, BROKER_MAX_INPUT),
    '━━━━━━━━━━━━',
    persona ? `【你是谁】\n${strOf(persona).slice(0, BROKER_PERSONA_MAX)}\n` : '',
    moodLine ? `【你现在的心情】\n${moodLine}\n` : '',
    profileLine ? `【${ownerName}在你眼里】\n${profileLine}\n` : '',
    memLine ? `${memLine}\n` : '',
    recentLine ? `【${recentLine}】\n` : '',
    `你要决定的是：这条消息要不要以你的名义发给${ownerName}。`,
    '- 判断依据：像不像你说话、值不值得说、会不会让 TA 觉得烦或者误会（结合上面的人格、心情、记忆与最近聊天）。',
    '- 觉得没必要、时机不对、口吻不像你、容易引起误会，就不发。',
    '',
    '【重要：关于「是不是已经说过了」】',
    '- 「她记得的事」只说明你**知道**这件事，不等于你已经**讲过**给TA听。',
    '- 先浏览/记进记忆再推送时，「刚刚记下的」那条很可能就是本条消息自己刚写进去的草稿，不是旧话重提。',
    '- 判断「这条已经讲过了」，只以【你们最近聊过】里**实际发出去的消息**为准。',
    '',
    `（另：这与你自己的主动搭话计划无关，不影响你下次什么时候找${ownerName}，也不占你的说话次数。）`,
    '输出规则（只输出下面两种之一，不要解释、不要改写正文）：',
    `· 原样发：只输出 ${BROKER_KEEP}`,
    `· 不发：只输出 ${BROKER_SILENCE}`,
  ].filter(Boolean).join('\n');
}

function callText(fn: any, ...args: any[]): string {
  if (typeof fn !== 'function') return '';
  return safeText(() => fn(...args));
}

function resolveGate(box: any, ownerIdOf: any) {
  const inputOwner = strOf(propOr(box, 'ownerId', ''));
  const ownerKey = inputOwner || callText(ownerIdOf);
  const target = strOf(propOr(box, 'target', propOr(box, 'chatId', '')));
  const scene = propOr(box, 'scene', 'c2c');
  return { scene, target, ownerId: ownerKey };
}

function safeAliases(aliasesOf: any, to: string): any[] {
  if (typeof aliasesOf !== 'function') return [];
  const a = safeCall(() => aliasesOf(to), []);
  return Array.isArray(a) ? a : [];
}

function buildContextPrompt(d: any, gate: any, original: string, ownerName: string): string {
  const persona = callText(d.personaTextOf, gate.target).slice(0, BROKER_PERSONA_MAX);
  const moodLine = callText(d.moodTextOf);
  const profileRaw = typeof d.profileOf === 'function' ? safeCall(() => d.profileOf(gate.ownerId), null) : null;
  const profileLine = safeCall(() => formatProfileLine(profileRaw, ownerName), '');
  const mem = typeof d.memoryOf === 'function' ? safeCall(d.memoryOf, null) : d.memoryOf;
  const memIn = { text: original, target: gate.target, ownerName, aliases: safeAliases(d.aliasesOf, gate.target) };
  const memLine = safeCall(() => buildMemLine(mem, memIn), '');
  const recentRows = typeof d.recentChatOf === 'function' ? safeCall(() => d.recentChatOf(gate.target, 30), null) : null;
  const recentLine = safeCall(() => buildRecentLine(recentRows, { text: original, ownerName }), '');
  return buildBrokerPrompt({
    text: original,
    moduleId: strOf(d.moduleId) || '模块',
    ownerName,
    persona,
    moodLine,
    profileLine,
    memLine,
    recentLine,
  });
}

async function runBrokerModel(runTurn: any, prompt: string) {
  if (typeof runTurn !== 'function') {
    return { failed: true, error: new Error('brokerReview 未注入 runTurn') };
  }
  try {
    const value = await runTurn(prompt, { timeoutMs: BROKER_TIMEOUT_MS, noTools: true });
    return { failed: false, value };
  } catch (error) {
    return { failed: true, error };
  }
}

function errText(e: any): string {
  return strOf(propOr(e, 'message', e || '未知错误'));
}

function warnFailOpen(log: any, error: any) {
  try {
    const w = isObj(log) ? log.warn : null;
    if (typeof w !== 'function') return;
    w.call(log, '代发决断（brokerReview）出错，按原文放行：', errText(error));
  } catch { /* 日志失败不阻塞放行 */ }
}

const passThrough = (text: string) => ({ ok: true, send: true, text, reviewed: false });

/**
 * 建代发决断器。依赖全部经 `deps` 注入（懒求值，任一缺失降级），方便纯单测与宿主接线。
 *
 * @param {object} deps
 * @param {() => boolean} [deps.enabledOf]       复用 `extensions.enabled`（默认开；返回 false 时直接放行不审）
 * @param {() => string} [deps.ownerIdOf]        主人 openid
 * @param {() => string} [deps.ownerNameOf]      主人称呼（默认「主人」）
 * @param {(chatId:string)=>string} [deps.personaTextOf] 人格正文（内部截前 5000 字）
 * @param {() => string} [deps.moodTextOf]       心情描述
 * @param {(ownerId:string)=>any} [deps.profileOf] 主人档案（对象或字符串）
 * @param {() => any} [deps.memoryOf]            roost memory 实例（recall / listRanked / list）或实例本身
 * @param {(chatId:string)=>any[]} [deps.aliasesOf] 会话别名
 * @param {(chatId:string, limit:number)=>any[]} [deps.recentChatOf] 最近日记行（`{role,text,at}`）
 * @param {(prompt:string, opts:object)=>Promise<string>} deps.runTurn 无工具模型回合
 * @param {object} [deps.log]                    `{ warn, info }`
 */
function pickFnOr(v: any, dft: () => any): () => any {
  return typeof v === 'function' ? v : dft;
}

export function createBrokerReview(deps: any = {}) {
  const d = isObj(deps) ? deps : {};
  const enabledOf = pickFnOr(d.enabledOf, () => true);
  const ownerIdOf = pickFnOr(d.ownerIdOf, () => '');
  const ownerNameOf = pickFnOr(d.ownerNameOf, () => '主人');

  async function brokerReview(input: any = {}) {
    const box = isObj(input) ? input : {};
    const original = strOf(propOr(box, 'text', ''));
    const enabled = safeCall(() => enabledOf() !== false, false);
    if (!enabled) return passThrough(original);

    const gate = resolveGate(box, ownerIdOf);
    if (!shouldBrokerReview(gate)) return passThrough(original);
    if (original === '') return { ok: true, send: false, text: '', reviewed: false };

    const ownerName = callText(ownerNameOf) || '主人';
    const prompt = buildContextPrompt({ ...d, moduleId: propOr(box, 'moduleId', '') }, gate, original, ownerName);
    const res = await runBrokerModel(d.runTurn, prompt);
    if (res.failed) {
      warnFailOpen(d.log, res.error);
      return passThrough(original);
    }
    return parseBrokerVerdict(res.value, original);
  }

  return { brokerReview };
}
