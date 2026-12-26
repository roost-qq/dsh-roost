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
 *     附带记忆/最近聊天跟随 `memoryOffOf`，主人档案跟随 `profilesEnabledOf`（关闭时不读不注入）；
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

const HEARSAY_TAG = '（听说的）';

function memItemText(item: any): string {
  if (!isObj(item)) return strOf(item).trim();
  const status = propOr(item, 'status', '');
  if (status === 'guess') return '';
  const text = strOf(propOr(item, 'text', '')).trim();
  const needTag = Boolean(text) && status === 'hearsay' && !text.endsWith(HEARSAY_TAG);
  return needTag ? `${text}${HEARSAY_TAG}` : text;
}

function memDedupeKey(s: string): string {
  return s.endsWith(HEARSAY_TAG) ? s.slice(0, s.length - HEARSAY_TAG.length) : s;
}

function pushMemRow(rows: any[], seen: Set<string>, item: any) {
  if (rows.length >= 8) return;
  const s = memItemText(item);
  if (s === '') return;
  const key = memDedupeKey(s);
  if (seen.has(key)) return;
  seen.add(key);
  const at = Number(propOr(isObj(item) ? item : null, 'at', 0));
  rows.push({ text: s, at: Number.isFinite(at) ? at : 0 });
}

function collectRankedRows(mem: any, ctxIn: any, push: (it: any) => void) {
  if (typeof mem.listRanked !== 'function') return;
  const r = safeCall(() => mem.listRanked(ctxIn.target, ctxIn.aliases, { annotate: true }), null);
  if (!isObj(r)) return;
  arrOf(propOr(r, 'chat', [])).forEach(push);
  arrOf(propOr(r, 'global', [])).forEach(push);
}

function clipMemBody(text: any): string {
  const s = strOf(text);
  if (!s.endsWith(HEARSAY_TAG)) return s.slice(0, 90);
  const body = s.slice(0, s.length - HEARSAY_TAG.length);
  return `${body.slice(0, 90)}${HEARSAY_TAG}`;
}

function memLineText(r: any, nowMs: number): string {
  const fresh = r.at > 0 && nowMs - r.at < 10 * 60 * 1000;
  const note = fresh ? '（刚刚记下的，可能正是这条消息自己写的）' : '';
  return `· ${clipMemBody(r.text)}${note}`;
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
  collectRankedRows(mem, ctxIn, (it) => pushMemRow(rows, seen, it));
  return memSection(rows);
}

/* ---------------- 最近聊天段 ---------------- */

const normProbe = (s: any): string =>
  strOf(s).replace(/[^一-龥a-zA-Z0-9]/g, '').slice(0, 120);

function oneLine(s: any, max: number): string {
  return strOf(s).replace(/[\r\n]/g, ' ').slice(0, max);
}

const ERASED_TEXT = '（已按用户要求遗忘）';
const CLEARED_TEXT = '（已清空）';

function isActiveRow(e: any): boolean {
  if (!isObj(e)) return false;
  return [propOr(e, 'forgottenAt', null), propOr(e, 'invalidAt', null), propOr(e, 'invalidatedAt', null)]
    .every((v) => !v);
}

function isAllowedSpeechRole(role: string): boolean {
  if (role === '') return true;
  if (role === 'user') return true;
  return role === 'bot';
}

/** 只留真实发言：kind=chat（或缺省兼容旧行）+ bot 已送达主动话 kind=proactive（对齐防复读 C1 口径） */
function isChatRowKind(e: any): boolean {
  const kind = strOf(propOr(e, 'kind', ''));
  const role = strOf(propOr(e, 'role', ''));
  if (!isAllowedSpeechRole(role)) return false;
  if (kind === '') return true;
  if (kind === 'chat') return true;
  if (kind !== 'proactive') return false;
  return role === 'bot' || propOr(e, 'who', '') === 'bot';
}

function isUsableRecentText(raw: string): boolean {
  return raw !== '' && raw !== ERASED_TEXT && raw !== CLEARED_TEXT;
}

/** 清洗外部昵称/扩展 sender 为单行短标签：去 CR/LF 与冒号防伪造「你：」前缀，截 20 字 */
function cleanSenderLabel(sender: string): string {
  const flat = oneLine(sender, 60).replace(/[：:]/g, ' ');
  return flat.replace(/\s+/g, ' ').trim().slice(0, 20);
}

const UNTRUSTED_SPEAKER_LABEL = '对方';

function cleanOwnerName(ownerName: any): string {
  const s = strOf(ownerName).trim();
  return s || '主人';
}

function rowSenderId(e: any): string {
  return strOf(propOr(e, 'senderId', propOr(e, 'senderOpenid', propOr(e, 'openid', '')))).trim();
}

/**
 * 发言来源可信度（只看可信字段，绝不凭昵称猜身份）：
 *   · `owner`：显式 isOwner/fromOwner，或 senderId 与 ownerId 一致；
 *   · `external`：fromApi、`api-` 前缀的扩展投递 id，或 senderId 与 ownerId 不符；
 *   · 空串：普通聊天行，交给昵称清洗与 ownerName 对照。
 */
function senderTrustOf(e: any, ownerId: string): string {
  if (propOr(e, 'isOwner', false) === true || propOr(e, 'fromOwner', false) === true) return 'owner';
  if (propOr(e, 'fromApi', false) === true || /^api-/i.test(strOf(propOr(e, 'id', '')).trim())) return 'external';
  const sid = rowSenderId(e);
  if (!sid) return '';
  return ownerId && sid === ownerId ? 'owner' : 'external';
}

/** 外部身份标签：清洗后保留可区分来源；空 / 「你」/ 「主人」/ 与主人同名一律降级成「对方」 */
function externalSpeakerLabel(e: any, ownerName: string): string {
  const label = cleanSenderLabel(strOf(propOr(e, 'sender', '')).trim());
  const ownerLabel = cleanSenderLabel(ownerName);
  return !label || ['你', '主人', ownerLabel].includes(label) ? UNTRUSTED_SPEAKER_LABEL : label;
}

/**
 * 最近聊天行的说话人标签。身份只来自可信来源：
 *   · bot 行 → 「你」；
 *   · 外部来源（扩展投递等）→ 清洗后的来源标签，危险/同名昵称降级「对方」，绝不等于主人名；
 *   · 经核验的主人行（isOwner/fromOwner/senderId===ownerId/无 sender 字段的旧主人行）→ ownerName；
 *   · 其余普通发言人：同名主人昵称保持主人名；「你」/空串降级「对方」；其它按清洗标签。
 */
function recentSpeaker(e: any, isBot: boolean, ownerName: string, ownerId = ''): string {
  if (isBot) return '你';
  const owner = cleanOwnerName(ownerName);
  const rawSender = propOr(e, 'sender', null);
  const label = cleanSenderLabel(strOf(rawSender).trim());
  const trust = senderTrustOf(e, ownerId);
  if (trust === 'external') return externalSpeakerLabel(e, owner);
  if (trust === 'owner') return owner;
  if (rawSender === null) return owner;
  if (label === cleanSenderLabel(owner)) return owner;
  if (!label || label === '你') return UNTRUSTED_SPEAKER_LABEL;
  return label;
}

function toRecentRow(e: any, ownerName: string, ownerId = '') {
  const isBot = propOr(e, 'role', '') === 'bot' || propOr(e, 'who', '') === 'bot';
  const at = Number(propOr(e, 'at', 0));
  return {
    who: isBot ? 'bot' : 'user',
    label: recentSpeaker(e, isBot, ownerName, ownerId),
    raw: strOf(propOr(e, 'text', '')).trim(),
    at: Number.isFinite(at) ? at : 0,
  };
}

function prepareRecentRows(rowsIn: any, ownerName: string, ownerId = ''): any[] {
  if (!Array.isArray(rowsIn)) return [];
  return rowsIn
    .filter((e) => isActiveRow(e) && isChatRowKind(e))
    .map((e) => toRecentRow(e, ownerName, ownerId))
    .filter((r) => isUsableRecentText(r.raw))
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

function recentSection(tail: any[], repeated: any): string {
  const lines = tail.map((e) => `${e.label}：${oneLine(e.raw, 50)}`).join('\n');
  return `你们最近聊过（越靠后越新）：\n${lines}${dupNoteOf(repeated)}`;
}

function buildRecentLine(rowsIn: any, ctxIn: any): string {
  const ownerName = cleanOwnerName(propOr(ctxIn, 'ownerName', '主人'));
  const ownerId = strOf(propOr(ctxIn, 'ownerId', '')).trim();
  const rows = prepareRecentRows(rowsIn, ownerName, ownerId);
  const tail = rows.slice(-20);
  if (!tail.length) return '';
  const repeated = findRepeatRow(rows, propOr(ctxIn, 'text', ''));
  return recentSection(tail, repeated);
}

/* ---------------- Prompt 组装与决断主流程 ---------------- */

function basisGuideLine(memoryOff: boolean): string {
  if (memoryOff) return '- 判断依据：像不像你说话、值不值得说、会不会让 TA 觉得烦或者误会。';
  return '- 判断依据：像不像你说话、值不值得说、会不会让 TA 觉得烦或者误会（结合上面的人格、心情、记忆与最近聊天）。';
}

function repeatGuideLines(memoryOff: boolean): string[] {
  if (memoryOff) return [];
  return [
    '',
    '【重要：关于「是不是已经说过了」】',
    '- 「她记得的事」只说明你**知道**这件事，不等于你已经**讲过**给TA听。',
    '- 先浏览/记进记忆再推送时，「刚刚记下的」那条很可能就是本条消息自己刚写进去的草稿，不是旧话重提。',
    '- 判断「这条已经讲过了」，只以【你们最近聊过】里**实际发出去的消息**为准。',
  ];
}

export function buildBrokerPrompt(opts: any = {}): string {
  const {
    text, ownerName = '主人', moduleId = '模块', persona = '',
    moodLine = '', profileLine = '', memLine = '', recentLine = '', memoryOff = false,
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
    basisGuideLine(memoryOff),
    '- 觉得没必要、时机不对、口吻不像你、容易引起误会，就不发。',
    ...repeatGuideLines(memoryOff),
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

/** 缺省兼容旧调用方按「未关」处理；谓词返回真值或抛错/undefined 时按「关」收口（隐私安全默认） */
function isMemoryOff(d: any, gate: any): boolean {
  if (typeof d.memoryOffOf !== 'function') return false;
  return Boolean(safeCall(() => d.memoryOffOf(gate.target, gate.ownerId), true));
}

/** 档案缺省关（与 config.profiles.enabled 默认 false 一致）；仅严格返回 true 才注入，异常按关 */
function isProfilesEnabled(d: any): boolean {
  if (typeof d.profilesEnabledOf !== 'function') return false;
  return safeCall(() => d.profilesEnabledOf() === true, false);
}

function profileLineOf(d: any, gate: any, ownerName: string): string {
  if (!isProfilesEnabled(d) || typeof d.profileOf !== 'function') return '';
  const raw = safeCall(() => d.profileOf(gate.ownerId), null);
  return safeCall(() => formatProfileLine(raw, ownerName), '');
}

function memAndRecentOf(d: any, gate: any, ctxIn: any, memOff: boolean) {
  if (memOff) return { memLine: '', recentLine: '' };
  const { original, ownerName } = ctxIn;
  const mem = typeof d.memoryOf === 'function' ? safeCall(() => d.memoryOf(gate.target), null) : d.memoryOf;
  const memIn = { text: original, target: gate.target, ownerName, aliases: safeAliases(d.aliasesOf, gate.target) };
  const memLine = safeCall(() => buildMemLine(mem, memIn), '');
  const recentRows = typeof d.recentChatOf === 'function' ? safeCall(() => d.recentChatOf(gate.target, 30), null) : null;
  const recentLine = safeCall(() => buildRecentLine(recentRows, { text: original, ownerName, ownerId: gate.ownerId }), '');
  return { memLine, recentLine };
}

function buildContextPrompt(d: any, gate: any, original: string, ownerName: string): string {
  const persona = callText(d.personaTextOf, gate.target, gate.ownerId).slice(0, BROKER_PERSONA_MAX);
  const moodLine = callText(d.moodTextOf);
  const memOff = isMemoryOff(d, gate);
  const profileLine = profileLineOf(d, gate, ownerName);
  const { memLine, recentLine } = memAndRecentOf(d, gate, { original, ownerName }, memOff);
  return buildBrokerPrompt({
    text: original,
    moduleId: strOf(d.moduleId) || '模块',
    ownerName,
    persona,
    moodLine,
    profileLine,
    memLine,
    recentLine,
    memoryOff: memOff,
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
 * @param {(chatId:string, senderId?:string)=>string} [deps.personaTextOf] 人格正文（内部截前 5000 字）
 * @param {() => string} [deps.moodTextOf]       心情描述
 * @param {() => boolean} [deps.profilesEnabledOf] 档案开关（缺省按 false；仅严格 true 注入，异常按关）
 * @param {(ownerId:string)=>any} [deps.profileOf] 主人档案（对象或字符串；仅档案开启时调用）
 * @param {(chatId:string, senderId?:string)=>boolean} [deps.memoryOffOf] 记忆/最近聊天关闭谓词
 *        （缺省按未关；返回真值、undefined 或抛错时不调用 memoryOf/recentChatOf）
 * @param {(chatId?:string)=>any} [deps.memoryOf] roost memory 实例（仅用 listRanked，annotate:true）
 * @param {(chatId:string)=>any[]} [deps.aliasesOf] 会话别名
 * @param {(chatId:string, limit:number)=>any[]} [deps.recentChatOf] 最近日记行（`{role,kind,sender,text,at}`）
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
