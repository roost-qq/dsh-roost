/**
 * U61（P1）通用敏感操作授权中继
 * ================================
 *
 * 为什么需要它：危险操作此前只有两条路——同请求自报 `confirm:true`（扩展自己
 * 就能填，等于没有主人确认）或两套专用闸门（危险命令文本确认、改资料按钮）。
 * 这里补上第三套通用设施：**主人在私聊里一次性批准某次具体操作**。
 *
 * 语义（对齐 178 §1.4 与 D61-1～4 推荐口径）：
 *   · 票据只在内存（Map），**不落盘**：重启即失效，短时状态落盘只会变成
 *     「三天前的请求还挂着」；
 *   · 票据只发主人 c2c（`sendOut` target = ownerId()），**永不发群**；
 *   · 批准只认主人本人：按钮要求点击者 === 当前 owner 且来自 c2c；
 *     文本兜底只认「确认」「取消」两字面且必须 c2c + sender === owner + 非 api-；
 *     面板结算走 owner 会话栅栏（`route()` 自动过 `fence`）；
 *   · 结算/消费前**再读**当前配置与主人（复用 184 `security-recheck.ts` 口径），
 *     开关关了 / 主人换了 / 机器人实例换了 / 配置读不出来一律 fail-closed；
 *   · 参数不存原文：只存 `argsDigest`（sha256(canonicalJson(args)) 前 16 hex）
 *     与 ≤160 字脱敏摘要；按钮 data 用 nonce 而不是票据 id 明文；
 *   · 单次消费、绑定 op/argsDigest/fingerprint，过期/已结算/参数不符全部拒；
 *   · 并发上限：同 chat 只挂一条（默认 1，命中返回 E_BUSY 且**不覆盖旧票**），
 *     全局默认 8（命中返回 E_TOO_MANY）；
 *   · 不阻塞当前轮：调用方拿到 pending / approvalId 后重试兑换（D61-2）。
 *
 * 零网络、依赖注入（ownerOf/cfgOf/sendOut/audit/now/botIdOf），纯逻辑可单测。
 * 审计只走 `audit.ts` 白名单，`note` 固定为
 * `op=<ApprovalOp> ticket=<id 前 8 位> digest=<16 hex> result=<ok|deny:CODE>`，
 * **绝不记参数原文、URL、文本或 owner 明文**。
 */

import { createHash, randomBytes } from 'node:crypto';
import { recheckConfirm } from './security-recheck.js';
import { buildActionKeyboard, isConfirmWord } from './profile-confirm.js';
import { decodeButtonData } from './roost-interaction.js';

/** 票据有效期默认 5 分钟（与危险命令确认闸门对齐） */
export const APPROVAL_TTL_MS = 300_000;
/** 合法 TTL 范围：30 秒 ~ 1 小时（归一化时夹取） */
export const APPROVAL_TTL_MIN_MS = 30_000;
export const APPROVAL_TTL_MAX_MS = 3_600_000;
export const APPROVAL_MAX_PER_CHAT = 1;
export const APPROVAL_MAX_GLOBAL = 8;
export const APPROVAL_MAX_PER_CHAT_CAP = 16;
export const APPROVAL_MAX_GLOBAL_CAP = 64;
export const APPROVAL_SUMMARY_MAX = 160;
/** 按钮 data 的通道判别字段（与 `pf` / `pick` 并列） */
export const APPROVAL_BUTTON_TAG = 'ap';
/** 终态票据在内存里再留 10 分钟，便于把「已过期」和「不存在」区分开 */
const TERMINAL_GRACE_MS = 10 * 60_000;

export type ApprovalOp =
  | 'ext.group.mute' | 'ext.group.kick'
  | 'panel.group.mute' | 'panel.group.kick' | 'panel.group.retract'
  | 'panel.group.ban_all' | 'panel.group.join' | 'panel.channel.send'
  | 'panel.memory.forget_hard' | 'panel.backup.restore'
  | 'ext.agent.llm';

export type ApprovalState =
  | 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed' | 'cancelled';

export interface ApprovalOpMeta {
  /** 给主人看的中文名 */
  label: string;
  /** 分期（P1 已接线；P2/P3 先登记类型与注册表，不接线） */
  stage: 'P1' | 'P2' | 'P3';
  /** 是否已在宿主/扩展接线上生效 */
  wired: boolean;
}

/**
 * op 注册表。P2（彻底遗忘/备份恢复）与 P3（扩展 agent:write）只登记不接线，
 * 对应入口留到后续批次；P1 里 `panel.channel.send` 仅登记类型（渠道发帖迁移在 P2）。
 */
export const APPROVAL_OPS: Record<ApprovalOp, ApprovalOpMeta> = {
  'ext.group.mute': { label: '扩展禁言群成员', stage: 'P1', wired: true },
  'ext.group.kick': { label: '扩展移出群成员', stage: 'P1', wired: true },
  'panel.group.mute': { label: '面板禁言群成员', stage: 'P1', wired: true },
  'panel.group.kick': { label: '面板移出群成员', stage: 'P1', wired: true },
  'panel.group.retract': { label: '面板撤回群消息', stage: 'P1', wired: true },
  'panel.group.ban_all': { label: '面板开启全员禁言', stage: 'P1', wired: true },
  'panel.group.join': { label: '面板审批入群申请', stage: 'P1', wired: true },
  /** 类型/注册表已登记；渠道发帖票据兑换随 P2 一起接线 */
  'panel.channel.send': { label: '面板发送频道帖', stage: 'P1', wired: false },
  'panel.memory.forget_hard': { label: '面板彻底遗忘记忆', stage: 'P2', wired: false },
  'panel.backup.restore': { label: '面板恢复备份', stage: 'P2', wired: false },
  'ext.agent.llm': { label: '扩展调用模型', stage: 'P3', wired: false },
};

export type ApprovalCode =
  | 'E_UNKNOWN_OP'
  | 'E_APPROVAL_OFF'
  | 'E_CONFIG_UNREADABLE'
  | 'E_NO_OWNER'
  | 'E_BUSY'
  | 'E_TOO_MANY'
  | 'E_DELIVER_FAILED'
  | 'E_SETTLED'
  | 'E_EXPIRED'
  | 'E_BAD_DECISION'
  | 'E_DENIED'
  | 'E_ARGS_MISMATCH'
  | 'E_FINGERPRINT'
  | 'E_CONFIG_CHANGED'
  | 'E_OWNER_CHANGED'
  | 'E_OWNER_MISSING'
  | 'E_BOT_MISMATCH';

export const APPROVAL_MESSAGES: Record<ApprovalCode, string> = {
  E_UNKNOWN_OP: '不认识的敏感操作类型。',
  E_APPROVAL_OFF: '敏感操作授权中继已关闭。',
  E_CONFIG_UNREADABLE: '安全配置读不出来，已按失败关闭拒绝，请检查配置文件后重新发起。',
  E_NO_OWNER: '没有可用的主人私聊地址，无法发起授权请求。',
  E_BUSY: '这个会话已有一条待批准的授权请求，请先处理或等它过期。',
  E_TOO_MANY: '待批准的授权请求太多了，请先处理已有的请求。',
  E_DELIVER_FAILED: '授权请求没能发到主人私聊（发送失败），请稍后重新发起。',
  E_SETTLED: '这条授权票据不存在或已结算，请重新发起。',
  E_EXPIRED: '这条授权请求已过期，请重新发起。',
  E_BAD_DECISION: '不认识的授权决定。',
  E_DENIED: '这次授权只有主人在私聊里确认才算数。',
  E_ARGS_MISMATCH: '票据与本次操作的参数不一致，已拒绝。',
  E_FINGERPRINT: '票据与本次操作的目标不一致（指纹不符），已拒绝。',
  E_CONFIG_CHANGED: '敏感操作批准开关在执行前变了，旧的批准已失效，请重新发起。',
  E_OWNER_CHANGED: '主人身份在执行前发生了变化，旧的批准已失效，请重新发起。',
  E_OWNER_MISSING: '当前没有可用的主人私聊地址，旧的批准已失效，请重新发起。',
  E_BOT_MISMATCH: '这张票据属于另一只机器人实例，不能跨实例使用，请重新发起。',
};

export interface ApprovalActor {
  kind: 'owner' | 'ext' | 'panel' | 'tool';
  id: string;
  bucket: string;
}

export interface ApprovalTicket {
  id: string;
  op: ApprovalOp;
  botId: string;
  chatId: string;
  extId: string;
  actor: ApprovalActor;
  argsDigest: string;
  summary: string;
  fingerprint: string;
  owner: string;
  createdAt: number;
  expiresAt: number;
  state: ApprovalState;
  nonce: string;
  delivery: 'button' | 'text' | 'both';
  settledAt?: number;
  consumedAt?: number;
}

export interface ApprovalSettings {
  enabled: boolean;
  ttlMs: number;
  maxPendingPerChat: number;
  maxPendingGlobal: number;
  viaPanel: boolean;
  legacyConfirmFlags: boolean;
}

const boolOf = (v: any, d: boolean): boolean => {
  if (v === false || v === 'false') return false;
  if (v === true || v === 'true') return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'false') return false;
    if (s === 'true') return true;
  }
  return d;
};

const intOf = (v: any, d: number, min: number, max: number): number => {
  if (v === undefined || v === null || v === '') return d;
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

/**
 * 读 `security.approval` 段并归一（与 `config.ts` 的读盘/存盘归一同一口径）。
 * 缺省 / 脏值回默认，数值越界夹取。
 */
export function approvalSettingsOf(cfg: any): ApprovalSettings {
  const sec = cfg && typeof cfg === 'object' ? cfg.security : null;
  const a = sec && typeof sec === 'object' && sec.approval && typeof sec.approval === 'object'
    ? sec.approval
    : {};
  return {
    enabled: boolOf(a.enabled, true),
    ttlMs: intOf(a.ttlMs, APPROVAL_TTL_MS, APPROVAL_TTL_MIN_MS, APPROVAL_TTL_MAX_MS),
    maxPendingPerChat: intOf(a.maxPendingPerChat, APPROVAL_MAX_PER_CHAT, 1, APPROVAL_MAX_PER_CHAT_CAP),
    maxPendingGlobal: intOf(a.maxPendingGlobal, APPROVAL_MAX_GLOBAL, 1, APPROVAL_MAX_GLOBAL_CAP),
    viaPanel: boolOf(a.viaPanel, true),
    legacyConfirmFlags: boolOf(a.legacyConfirmFlags, true),
  };
}

/** 稳定序列化：对象键排序，数组保序；不依赖调用方传参顺序 */
export function canonicalArgs(value: any): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalArgs(v === undefined ? null : v)).join(',')}]`;
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalArgs(value[k])}`).join(',')}}`;
}

/** 参数摘要：sha256(canonicalJson(args)) 前 16 hex（不存原文 / URL） */
export function approvalDigest(args: any): string {
  return createHash('sha256').update(canonicalArgs(args ?? null)).digest('hex').slice(0, 16);
}

/** 摘要脱敏：去 URL、去换行、截 160 字（按码点，不切坏 emoji） */
export function sanitizeSummary(summary: any): string {
  let s = String(summary ?? '');
  s = s.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, '[链接]');
  s = s.replace(/\bwww\.[^\s"'<>]+/gi, '[链接]');
  s = s.replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > APPROVAL_SUMMARY_MAX ? chars.slice(0, APPROVAL_SUMMARY_MAX).join('') : s;
}

function noteOf(ticket: Pick<ApprovalTicket, 'op' | 'id' | 'argsDigest'>, result: string): string {
  return `op=${ticket.op} ticket=${String(ticket.id).slice(0, 8)} digest=${String(ticket.argsDigest).slice(0, 16)} result=${result}`;
}

function peerIdOf(actor: ApprovalActor): string {
  /** owner 只记角色不记 openid（连前 8 位也不落审计） */
  if (!actor || actor.kind === 'owner') return '';
  return String(actor.id || '').slice(0, 8);
}

function auditChatIdOf(ticket: Pick<ApprovalTicket, 'chatId' | 'owner'>): string {
  if (!ticket.chatId) return 'panel';
  if (ticket.chatId === ticket.owner) return 'c2c';
  return String(ticket.chatId);
}

const BTN_APPROVE = 'y';
const BTN_DENY = 'n';
const CANCEL_RE = /^\s*取消\s*[!！。.~～…]*\s*$/;

function isCancelWord(said: any): boolean {
  return CANCEL_RE.test(String(said ?? ''));
}

export interface CreateApprovalInput {
  op: ApprovalOp | string;
  args?: any;
  actor?: Partial<ApprovalActor>;
  chatId?: string;
  extId?: string;
  summary?: string;
  fingerprint?: string;
  delivery?: 'button' | 'text' | 'both';
}

export interface SettleBy {
  kind?: 'button' | 'text' | 'panel' | string;
  operatorId?: string;
  senderId?: string;
  chatId?: string;
  scene?: string;
  nonce?: string;
  fromApi?: boolean;
  actorId?: string;
}

export interface ConsumeInput {
  op?: ApprovalOp | string;
  argsDigest?: string;
  fingerprint?: string;
}

export interface ApprovalRelayDeps {
  ownerOf: () => string;
  cfgOf: () => any;
  sendOut?: (payload: any) => any;
  audit?: (entry: any) => void;
  now?: () => number;
  botIdOf?: () => string;
  log?: (m: string) => void;
}

/**
 * 造一个授权中继实例。
 *
 * @param {object} deps
 * @param {() => string} deps.ownerOf 当前主人 c2c openid（每次现取）
 * @param {() => any} deps.cfgOf 当前配置（host 传 `loadConfigForRecheck`，坏盘抛错/返回 Error）
 * @param {(payload:object) => any} [deps.sendOut] 主动私聊发送（`sendOut` 同口径）
 * @param {(entry:object) => void} [deps.audit] 审计写入口
 * @param {() => number} [deps.now] 可注入时钟
 * @param {() => string} [deps.botIdOf] 当前机器人实例 id
 * @param {(m:string) => void} [deps.log]
 */
export function createApprovalRelay({
  ownerOf, cfgOf, sendOut, audit = () => {}, now = () => Date.now(),
  botIdOf = () => '', log = () => {},
}: ApprovalRelayDeps) {
  if (typeof ownerOf !== 'function') throw new Error('授权中继需要 ownerOf 函数');
  if (typeof cfgOf !== 'function') throw new Error('授权中继需要 cfgOf 函数');

  /** ticket.id → ticket（含终态，过宽限期后由 prune 删除） */
  const tickets = new Map<string, ApprovalTicket>();

  const safeOwner = (): string => {
    try { return String(ownerOf() || '').trim(); } catch { return ''; }
  };
  const safeBot = (): string => {
    try { return String(botIdOf() || '').trim(); } catch { return ''; }
  };
  const readCfg = (): any => {
    try {
      const c = cfgOf();
      if (c instanceof Error) return c;
      return c;
    } catch (e) {
      return e instanceof Error ? e : new Error(String(e));
    }
  };
  const cfgUsable = (c: any): boolean => Boolean(c) && typeof c === 'object' && !Array.isArray(c) && !(c instanceof Error);

  const busyKeyOf = (t: Pick<ApprovalTicket, 'chatId' | 'extId'>): string => {
    if (t.chatId) return `chat:${t.chatId}`;
    if (t.extId) return `ext:${t.extId}`;
    return 'panel';
  };

  const isLive = (t: ApprovalTicket): boolean => t.state === 'pending' || t.state === 'approved';

  /** 惰性清理：过期标记 expired（保留到宽限期，便于返回 E_EXPIRED），终态过宽限删掉 */
  function prune() {
    const t = now();
    for (const [id, tk] of tickets) {
      if (isLive(tk) && t >= tk.expiresAt) {
        tk.state = 'expired';
        tk.nonce = '';
        audit({
          op: 'approval.expire',
          chatId: auditChatIdOf(tk),
          peer: tk.actor.kind,
          peerId: peerIdOf(tk.actor),
          note: noteOf(tk, 'ok'),
        });
        log(`[approval] 票据过期 ${tk.id.slice(0, 8)} (${tk.op})`);
      }
      if (!isLive(tk) && t >= tk.expiresAt + TERMINAL_GRACE_MS) tickets.delete(id);
    }
  }

  function pendingList(): ApprovalTicket[] {
    prune();
    return [...tickets.values()].filter((t) => t.state === 'pending');
  }

  function findTicket(ticketId: string): ApprovalTicket | null {
    const key = String(ticketId ?? '').trim();
    if (!key) return null;
    const exact = tickets.get(key);
    if (exact) return exact;
    /** 面板 `GET /approvals` 只给 id 前 8 位；按前缀唯一匹配（歧义按不存在处理） */
    if (key.length >= 4) {
      const hits = [...tickets.values()].filter((t) => t.id.startsWith(key));
      if (hits.length === 1) return hits[0];
    }
    return null;
  }

  function auditDeny(op: string, ticketId: string, digest: string, code: string, actor?: Partial<ApprovalActor>, chatId = '') {
    const actorKind = (actor?.kind === 'owner' || actor?.kind === 'ext' || actor?.kind === 'panel' || actor?.kind === 'tool')
      ? actor.kind : 'tool';
    audit({
      op: 'approval.deny',
      chatId: chatId && chatId !== safeOwner() ? chatId : 'panel',
      peer: actorKind,
      peerId: actorKind === 'owner' ? '' : String(actor?.id ?? '').slice(0, 8),
      note: `op=${op || '?'} ticket=${String(ticketId || '-').slice(0, 8) || '-'} digest=${String(digest || '-').slice(0, 16) || '-'} result=deny:${code}`,
    });
  }

  /**
   * 结算 / 消费前复核：现读配置 + 当前 owner + 当前 botId（复用 184 口径）。
   * 配置读不出来、开关关了、主人变了/没了、跨实例，一律拒绝。
   */
  function recheck(ticket: ApprovalTicket): { ok: true } | { ok: false; code: ApprovalCode } {
    const raw = readCfg();
    if (!cfgUsable(raw)) return { ok: false, code: 'E_CONFIG_UNREADABLE' };
    /**
     * 复用 `recheckConfirm` 的固定顺序（配置可读 → 开关 → owner → bot）。
     * 这个闸门只受 `security.approval.enabled` 管，`dangerousConfirm` 与它无关，
     * 传一份中性副本避免「关了危险命令确认顺带废掉所有授权票据」。
     */
    const cfgForCheck = {
      ...raw,
      security: {
        ...(raw.security && typeof raw.security === 'object' ? raw.security : {}),
        dangerousConfirm: true,
      },
    };
    const r = recheckConfirm({
      ask: {
        key: ticket.op,
        fingerprint: ticket.fingerprint || '',
        at: ticket.createdAt,
        owner: ticket.owner,
        botId: ticket.botId,
      },
      nowCfg: cfgForCheck,
      ownerNow: safeOwner(),
      botId: safeBot(),
      key: ticket.op,
      fingerprint: ticket.fingerprint || '',
      approvedNow: true,
      now: now(),
      ttlMs: Math.max(1, ticket.expiresAt - ticket.createdAt),
      requireOwner: true,
      requireBot: true,
      kind: 'approval',
    });
    if (r.ok) return { ok: true };
    const rr: any = r;
    /** 对外统一叫 E_CONFIG_CHANGED（任务书口径）；其余错误码原样透出 */
    const code = rr.code === 'E_APPROVAL_OFF' ? 'E_CONFIG_CHANGED' : (rr.code as ApprovalCode);
    return { ok: false, code: APPROVAL_MESSAGES[code] ? code : 'E_CONFIG_CHANGED' };
  }

  /**
   * 发起一次授权请求：校验 → 建票 → 私聊主人（按钮 + 文本兜底）。
   * `sendOut` 失败 / 抛错 / owner 为空 → 不留下任何 pending 残留。
   */
  async function create({
    op, args = {}, actor, chatId = '', extId = '', summary = '', fingerprint = '', delivery = 'both',
  }: CreateApprovalInput): Promise<any> {
    prune();
    const opKey = String(op ?? '').trim() as ApprovalOp;
    const digest = approvalDigest(args);
    const actorNorm: ApprovalActor = {
      kind: (actor?.kind === 'owner' || actor?.kind === 'ext' || actor?.kind === 'panel' || actor?.kind === 'tool')
        ? actor.kind : 'tool',
      id: String(actor?.id ?? '').trim().slice(0, 120),
      bucket: String(actor?.bucket ?? '').trim().slice(0, 32),
    };
    const deny = (code: ApprovalCode, extra: any = {}) => {
      auditDeny(opKey, '', digest, code, actorNorm, String(chatId || ''));
      return { ok: false, code, message: APPROVAL_MESSAGES[code], ...extra };
    };
    if (!Object.prototype.hasOwnProperty.call(APPROVAL_OPS, opKey)) return deny('E_UNKNOWN_OP');

    const rawCfg = readCfg();
    if (!cfgUsable(rawCfg)) return deny('E_CONFIG_UNREADABLE');
    const settings = approvalSettingsOf(rawCfg);
    if (!settings.enabled) return deny('E_APPROVAL_OFF');

    const owner = safeOwner();
    if (!owner) return deny('E_NO_OWNER');

    const ttlMs = settings.ttlMs;
    const t = now();
    const base = {
      op: opKey,
      botId: safeBot(),
      chatId: String(chatId ?? '').trim().slice(0, 200),
      extId: String(extId ?? '').trim().slice(0, 120),
      actor: actorNorm,
      argsDigest: digest,
      summary: sanitizeSummary(summary) || '（没有补充说明）',
      fingerprint: String(fingerprint ?? '').slice(0, 400),
      owner,
      createdAt: t,
      expiresAt: t + ttlMs,
    };

    const key = busyKeyOf(base as any);
    const live = [...tickets.values()].filter(isLive);
    const same = live.find((x) => busyKeyOf(x) === key);
    if (same) {
      return deny('E_BUSY', { ticketId: same.id.slice(0, 8) });
    }
    if (live.length >= settings.maxPendingGlobal) return deny('E_TOO_MANY');

    const id = `apr_${randomBytes(8).toString('hex')}`;
    const nonce = randomBytes(6).toString('hex');
    const mode: 'button' | 'text' | 'both' = delivery === 'button' || delivery === 'text' ? delivery : 'both';
    const ticket: ApprovalTicket = {
      id, ...base, state: 'pending', nonce, delivery: mode,
    };

    /**
     * 先占位再发送：并发两次 create 不会同时通过上限检查；发送失败立刻删掉，
     * 不留脏 pending（主人没收到就不该挂票）。
     */
    tickets.set(id, ticket);
    const label = APPROVAL_OPS[opKey].label;
    const mins = Math.max(1, Math.round(ttlMs / 60_000));
    const lines = [
      `【要授权】${label}`,
      ticket.summary,
      `参数摘要：${ticket.argsDigest}`,
      `${mins} 分钟内有效，只放行这一次。`,
    ];
    if (mode !== 'button') lines.push('（按钮显示不出来时，直接回「确认」或「取消」。）');
    const keyboard = mode !== 'text'
      ? buildActionKeyboard({
        tag: APPROVAL_BUTTON_TAG,
        nonce,
        approveLabel: '确认',
        denyLabel: '拒绝',
        approveVisited: '✓ 已批准',
        denyVisited: '✓ 已拒绝',
        extra: { id: id.slice(0, 8) },
      })
      : null;

    try {
      if (typeof sendOut !== 'function') throw new Error('未接入发送通道');
      const r = await sendOut({
        scene: 'c2c',
        kind: 'c2c',
        target: owner,
        text: lines.join('\n'),
        markdown: true,
        ...(keyboard ? { keyboard } : {}),
      });
      if (r && r.ok === false) throw new Error(r.message || r.reason || r.code || '发送被拒');
    } catch (e: any) {
      tickets.delete(id);
      log(`[approval] 发起授权私聊失败：${e?.message ?? e}`);
      return deny('E_DELIVER_FAILED');
    }
    /** 发送期间若已被 dispose/取消，就不再算创建成功 */
    if (ticket.state !== 'pending') {
      return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    }

    audit({
      op: 'approval.request',
      chatId: auditChatIdOf(ticket),
      peer: ticket.actor.kind,
      peerId: peerIdOf(ticket.actor),
      note: noteOf(ticket, 'ok'),
    });
    log(`[approval] 已请求授权 ${ticket.id.slice(0, 8)} (${opKey}) → 主人私聊`);
    return { ok: true, ticket, approvalId: ticket.id };
  }

  /**
   * 主人给出决定（按钮 / 文本 / 面板）：先到先赢，后到 `E_SETTLED`。
   * 非主人 / 群聊 / api- 来源一律 `E_DENIED` 且票据仍 pending。
   */
  function settle(ticketId: string, decision: string, by: SettleBy = {}): any {
    prune();
    const ticket = findTicket(ticketId);
    if (!ticket) return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    if (ticket.state === 'expired') return { ok: false, code: 'E_EXPIRED', message: APPROVAL_MESSAGES.E_EXPIRED };
    if (ticket.state !== 'pending') return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };

    const deny = (code: ApprovalCode) => {
      auditDeny(ticket.op, ticket.id, ticket.argsDigest, code, ticket.actor, auditChatIdOf(ticket));
      return { ok: false, code, message: APPROVAL_MESSAGES[code] };
    };

    if (decision !== 'approve' && decision !== 'reject') return deny('E_BAD_DECISION');
    if (now() >= ticket.expiresAt) {
      ticket.state = 'expired';
      ticket.nonce = '';
      audit({
        op: 'approval.expire', chatId: auditChatIdOf(ticket), peer: ticket.actor.kind,
        peerId: peerIdOf(ticket.actor), note: noteOf(ticket, 'ok'),
      });
      return { ok: false, code: 'E_EXPIRED', message: APPROVAL_MESSAGES.E_EXPIRED };
    }

    /** 结算前复核（U62）：开关 / owner / bot / 配置可读，任一变化 → cancelled */
    const rc: any = recheck(ticket);
    if (!rc.ok) {
      ticket.state = 'cancelled';
      ticket.nonce = '';
      return deny(rc.code);
    }

    const ownerNow = safeOwner();
    const kind = String(by?.kind ?? '').trim();
    if (kind === 'button') {
      if (by?.fromApi === true) return deny('E_DENIED');
      const operatorId = String(by?.operatorId ?? '').trim();
      const chatId = String(by?.chatId ?? '').trim();
      const scene = String(by?.scene ?? '').trim();
      const ids = [];
      if (operatorId) ids.push(operatorId);
      else if (scene === 'c2c' && chatId) ids.push(chatId);
      if (!ids.length || !ids.includes(ownerNow)) return deny('E_DENIED');
      if (scene && scene !== 'c2c') return deny('E_DENIED');
      if (scene === 'c2c' && chatId && chatId !== ownerNow) return deny('E_DENIED');
      if (by?.nonce !== undefined && String(by.nonce) !== ticket.nonce) return deny('E_DENIED');
    } else if (kind === 'text') {
      if (by?.fromApi === true) return deny('E_DENIED');
      const senderId = String(by?.senderId ?? '').trim();
      const chatId = String(by?.chatId ?? '').trim();
      const scene = String(by?.scene ?? '').trim();
      if (!senderId || senderId !== ownerNow) return deny('E_DENIED');
      if (scene && scene !== 'c2c') return deny('E_DENIED');
      if (chatId !== ownerNow) return deny('E_DENIED');
    } else if (kind === 'panel') {
      if (by?.nonce !== undefined && String(by.nonce) !== ticket.nonce) return deny('E_DENIED');
    } else {
      return deny('E_DENIED');
    }

    ticket.state = decision === 'approve' ? 'approved' : 'rejected';
    ticket.nonce = '';
    ticket.settledAt = now();
    audit({
      op: decision === 'approve' ? 'approval.approve' : 'approval.reject',
      chatId: auditChatIdOf(ticket),
      peer: ticket.actor.kind,
      peerId: peerIdOf(ticket.actor),
      note: noteOf(ticket, 'ok'),
    });
    log(`[approval] 票据 ${ticket.id.slice(0, 8)} ${decision === 'approve' ? '已批准' : '已拒绝'}（${kind}）`);
    return {
      ok: true,
      id: ticket.id,
      ticketId: ticket.id,
      op: ticket.op,
      state: ticket.state,
      decision,
      summary: ticket.summary,
      digest: ticket.argsDigest,
      message: decision === 'approve' ? '已批准，调用方可以带 approvalId 重试了。' : '已拒绝这次授权请求。',
    };
  }

  /**
   * 兑换已批准的票据：单次消费，绑定 op / argsDigest / fingerprint。
   * 过期、已结算、参数不符、复核失败全部拒绝且不放行。
   */
  function consume(ticketId: string, input: ConsumeInput = {}): any {
    prune();
    const ticket = findTicket(ticketId);
    if (!ticket) return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    if (ticket.state === 'expired') return { ok: false, code: 'E_EXPIRED', message: APPROVAL_MESSAGES.E_EXPIRED };
    if (ticket.state !== 'approved') return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };

    const deny = (code: ApprovalCode) => {
      auditDeny(ticket.op, ticket.id, ticket.argsDigest, code, ticket.actor, auditChatIdOf(ticket));
      return { ok: false, code, message: APPROVAL_MESSAGES[code] };
    };

    if (now() >= ticket.expiresAt) {
      ticket.state = 'expired';
      ticket.nonce = '';
      audit({
        op: 'approval.expire', chatId: auditChatIdOf(ticket), peer: ticket.actor.kind,
        peerId: peerIdOf(ticket.actor), note: noteOf(ticket, 'ok'),
      });
      return { ok: false, code: 'E_EXPIRED', message: APPROVAL_MESSAGES.E_EXPIRED };
    }

    if (input.op !== undefined && String(input.op) !== ticket.op) return deny('E_ARGS_MISMATCH');
    const digest = String(input.argsDigest ?? '').trim();
    if (!digest || digest !== ticket.argsDigest) return deny('E_ARGS_MISMATCH');
    if (ticket.fingerprint) {
      const fp = String(input.fingerprint ?? '').trim();
      if (!fp || fp !== ticket.fingerprint) return deny('E_FINGERPRINT');
    }

    const rc: any = recheck(ticket);
    if (!rc.ok) {
      ticket.state = 'cancelled';
      ticket.nonce = '';
      return deny(rc.code);
    }

    ticket.state = 'consumed';
    ticket.nonce = '';
    ticket.consumedAt = now();
    audit({
      op: 'approval.consume',
      chatId: auditChatIdOf(ticket),
      peer: ticket.actor.kind,
      peerId: peerIdOf(ticket.actor),
      note: noteOf(ticket, 'ok'),
    });
    log(`[approval] 票据 ${ticket.id.slice(0, 8)} 已兑换消费（${ticket.op}）`);
    return { ok: true, id: ticket.id, ticketId: ticket.id, op: ticket.op, state: ticket.state };
  }

  /**
   * 按钮回调入口（`INTERACTION_CREATE`）。
   * 返回 `null` = 不是 `ap` 通道（调用方继续往下，不吞别的按钮）；
   * 返回对象 = 归本通道（`ok:false` 也要回执，避免点了没反应）。
   */
  function handleInteraction(parsed: any): any {
    const btn = decodeButtonData(parsed?.buttonData);
    if (!btn || btn.t !== APPROVAL_BUTTON_TAG) return null;
    prune();
    const nonce = String(btn.n ?? '').trim();
    let hit: ApprovalTicket | null = null;
    for (const t of tickets.values()) {
      if (t.state === 'pending' && t.nonce && t.nonce === nonce) { hit = t; break; }
    }
    if (!hit) {
      return { ok: false, stale: true, code: 'E_SETTLED', message: '这条授权请求已经失效了（过期、已处理或被新的请求顶掉）。' };
    }
    if (btn.v !== BTN_APPROVE && btn.v !== BTN_DENY) {
      return { ok: false, stale: true, code: 'E_BAD_DECISION', message: '不认识的按钮值。' };
    }
    const operatorId = String(parsed?.operatorId ?? '').trim();
    const chatId = String(parsed?.chatId ?? '').trim();
    const scene = String(parsed?.scene ?? '').trim();
    const fromApi = parsed?.fromApi === true || /^api-/i.test(operatorId);
    return settle(hit.id, btn.v === BTN_APPROVE ? 'approve' : 'reject', {
      kind: 'button', operatorId, chatId, scene, nonce, fromApi,
    });
  }

  /**
   * 文本兜底入口：只认主人 c2c 的「确认」「取消」两字面。
   * 返回 `null` = 不归本通道（不吞正常聊天，也不动任何票据）；
   * 返回对象 = 已处理（成功/失败都要回执）。
   */
  function handleText({ chatId, text, senderId, kind, fromApi = false }: any = {}): any {
    prune();
    const approve = isConfirmWord(text);
    const reject = isCancelWord(text);
    if (!approve && !reject) return null;
    const ownerNow = safeOwner();
    const from = String(senderId ?? '').trim();
    const cid = String(chatId ?? '').trim();
    if (fromApi || !ownerNow || !from || from !== ownerNow) return null;
    if (String(kind ?? '').trim() !== 'c2c' || cid !== ownerNow) return null;
    /** 主人私聊里「确认」不指定票据：多条时取最近创建的一条（与文本兜底同口径） */
    let latest: ApprovalTicket | null = null;
    for (const t of tickets.values()) {
      if (t.state === 'pending' && t.owner === ownerNow && (!latest || t.createdAt >= latest.createdAt)) latest = t;
    }
    if (!latest) return null;
    return settle(latest.id, approve ? 'approve' : 'reject', {
      kind: 'text', chatId: cid, senderId: from, scene: 'c2c', fromApi,
    });
  }

  /** 只读脱敏列表（面板 `GET /approvals`）：不含参数原文/URL/owner/chatId */
  function list(): Array<{ id: string; op: ApprovalOp; summary: string; createdAt: number; expiresAt: number; state: ApprovalState }> {
    return pendingList()
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => ({
        id: t.id.slice(0, 8),
        op: t.op,
        summary: t.summary,
        createdAt: t.createdAt,
        expiresAt: t.expiresAt,
        state: t.state,
      }));
  }

  function stateOf(ticketId: string): ApprovalState | '' {
    prune();
    const t = findTicket(ticketId);
    return t ? t.state : '';
  }

  function pendingCount(): number {
    return pendingList().length;
  }

  function expire(ticketId: string): any {
    prune();
    const t = findTicket(ticketId);
    if (!t) return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    if (!isLive(t)) return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    t.state = 'expired';
    t.nonce = '';
    audit({
      op: 'approval.expire', chatId: auditChatIdOf(t), peer: t.actor.kind,
      peerId: peerIdOf(t.actor), note: noteOf(t, 'ok'),
    });
    return { ok: true, id: t.id, state: t.state };
  }

  function cancel(ticketId: string): any {
    prune();
    const t = findTicket(ticketId);
    if (!t) return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    if (!isLive(t)) return { ok: false, code: 'E_SETTLED', message: APPROVAL_MESSAGES.E_SETTLED };
    t.state = 'cancelled';
    t.nonce = '';
    return { ok: true, id: t.id, state: t.state };
  }

  /** 卸载/重载：取消所有待批准票据并清空 Map；可重复调用 */
  function dispose(): void {
    for (const t of tickets.values()) {
      if (isLive(t)) {
        t.state = 'cancelled';
        t.nonce = '';
      }
    }
    tickets.clear();
  }

  return {
    create,
    settle,
    consume,
    handleInteraction,
    handleText,
    list,
    stateOf,
    pendingCount,
    expire,
    cancel,
    dispose,
    _tickets: tickets,
  };
}
