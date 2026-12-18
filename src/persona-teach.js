/**
 * U40 批 A · 人格「现场教学」抽取与编排。
 *
 * 两条安全边界（比功能更重要）：
 *   1. **只收 action**：工具只接收 `action`（teach/get/undo）与仅 undo 用的 `scope`，
 *      规则正文 / 范围 / messageId 一律不从工具参数取；来源由宿主从本轮授权发言者
 *      本人的原始消息里取（见 host.ts 的 turnMessages）。
 *   2. **evidence 必须逐字取自 source**：模型输出只是候选，evidence 必须是非空字符串、
 *      含实义字符且是 source 的**原文连续子串**（不改空白）；`verifiedBotQuote` 只是
 *      经账本核实的一句机器人历史发言，仅作上下文，永不充当 evidence。
 *
 * 编排顺序（失败都在调模型前返回）：
 *   权限门（bucket ∈ {owner, admin}、kind ∈ {c2c, dm, group}）→ 开关/masterOff →
 *   override 拒绝 → 来源解析 → 待确认（replace/clear）→ 缓存/inFlight → 限速 →
 *   独立一次 LLM 抽取（temperature:0 / maxTokens:700）→ 解析 → evidence/scope 校验 →
 *   并发复核（来源/权限/人格/override/补全未变）→ 写入（破坏性动作先二次确认）→ 审计。
 */
import { randomUUID } from 'node:crypto';
import { usageFromStreamChunk } from './ext-llm.js';
import { isSafePersonaId, cleanSupplementSingleLine, applyLineAction, } from './persona-supplement.js';
export const TEACH_ACTIONS = Object.freeze(['teach', 'get', 'undo']);
export const TEACH_LLM_ACTIONS = Object.freeze(['append', 'edit', 'remove', 'replace', 'clear', 'skip']);
export const TEACH_SCOPES = Object.freeze(['persona', 'group']);
export const TEACH_ELIGIBLE_BUCKETS = Object.freeze(['owner', 'admin']);
export const TEACH_SUPPORTED_KINDS = Object.freeze(['c2c', 'dm', 'group']);
export const TEACH_CHAT_MIN_INTERVAL_MS = 10000;
export const TEACH_SENDER_HOURLY_MAX = 20;
export const TEACH_PROCESS_HOURLY_MAX = 200;
export const TEACH_CONFIRM_MS = 120000;
export const TEACH_COMPLETED_MAX = 256;
export const TEACH_MAX_TOKENS = 700;
/** 固定 system 提示词（不放任何用户可控文本进去） */
export const TEACH_PROMPT = [
    '你负责从「本轮原话」中抽取一条关于角色「以后怎么接话 / 待人 / 用语」的人格补全指令，只输出 JSON。',
    '硬性规则：',
    '- evidence 只能逐字取自 source（必须是 source 中一段连续、原样照抄的原文，不能改写、不能改空白、不能只写标点或空串）。',
    '- verifiedBotQuote 只是对方引用的一句机器人历史发言，verifiedBotQuote 自身不授权写入，也不能充当 evidence。',
    '- scope 默认 persona，仅当原话明确限定当前群（如「本群」「这个群」）时才用 group。',
    '- action 只能是 append / edit / remove / replace / clear / skip 之一：',
    '  · append：新增一条约定，content 为单行规则；',
    '  · edit：改写已有的一条，previous 必须原样给出已有那一行，content 为新的一行；',
    '  · remove：删除已有的一条，previous 原样给出已有那一行；',
    '  · replace：重写整份补全，content 为多行（每行一条）；',
    '  · clear：清空整份补全；',
    '  · skip：原话没有需要写入的新约定（闲聊、指代不清、只是在提问等）。',
    '- 只输出一个 JSON 对象，不要代码围栏、不要解释：',
    '{"action":"append|edit|remove|replace|clear|skip","scope":"persona|group","evidence":"…","content":"…","previous":"…"}',
].join('\n');
/** 可教学轮次给 owner/admin 的短提醒（不向普通成员注入） */
export const TEACH_REMINDER = '【现场教学】主人或管理员明确要求「以后怎么接话 / 待人 / 用语」时，'
    + '可调用 persona_supplement 的 teach（只需 action，不要传原话、规则正文或范围）；'
    + 'get 可查看当前人格补全，undo 撤销上一次修改。普通聊天不要调用。';
export function isEligibleBucket(bucket) {
    return TEACH_ELIGIBLE_BUCKETS.includes(String(bucket ?? ''));
}
export function isSupportedTeachKind(kind) {
    return TEACH_SUPPORTED_KINDS.includes(String(kind ?? ''));
}
/** 组装抽取输入（只含 source / 可选 verifiedBotQuote / 已有补全） */
export function buildExtractionUserContent({ source = '', verifiedBotQuote = '', supplement = '', groupSupplement = '', } = {}) {
    const payload = { source: String(source ?? '') };
    if (verifiedBotQuote)
        payload.verifiedBotQuote = String(verifiedBotQuote);
    payload.persona = String(supplement ?? '');
    payload.group = String(groupSupplement ?? '');
    return JSON.stringify(payload);
}
/** 去掉 ``` 围栏（模型常自作主张包一层） */
export function stripCodeFence(raw) {
    let s = String(raw ?? '').trim();
    const fence = s.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
    if (fence)
        s = fence[1].trim();
    return s;
}
const BAD_OUTPUT_MESSAGE = '未能识别这条教学，本次未写入；请直接说明希望以后怎样接话。';
/** 解析并校验模型输出的 JSON */
export function parseExtraction(raw) {
    let obj;
    try {
        obj = JSON.parse(stripCodeFence(raw));
    }
    catch {
        return { ok: false, reason: 'bad_json', message: BAD_OUTPUT_MESSAGE };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return { ok: false, reason: 'bad_json', message: BAD_OUTPUT_MESSAGE };
    }
    const action = typeof obj.action === 'string' ? obj.action.trim() : '';
    if (!TEACH_LLM_ACTIONS.includes(action)) {
        return { ok: false, reason: 'bad_action', message: BAD_OUTPUT_MESSAGE };
    }
    let scope = 'persona';
    if (obj.scope !== undefined && obj.scope !== null && obj.scope !== '') {
        if (typeof obj.scope !== 'string')
            return { ok: false, reason: 'bad_scope', message: BAD_OUTPUT_MESSAGE };
        scope = obj.scope.trim();
        if (!TEACH_SCOPES.includes(scope)) {
            return { ok: false, reason: 'bad_scope', message: BAD_OUTPUT_MESSAGE };
        }
    }
    const str = (v) => (typeof v === 'string' ? v : '');
    return {
        ok: true,
        action,
        scope,
        evidence: str(obj.evidence),
        content: str(obj.content),
        previous: str(obj.previous),
    };
}
/**
 * evidence 校验：非空、含实义字符（字母/数字/汉字）、长度 ≤ 200、且是 source 的逐字子串。
 * **不做任何空白归一化**：改空白即视为不通过。
 */
export function checkEvidence(evidence, source) {
    if (typeof evidence !== 'string')
        return { ok: false, reason: 'missing' };
    const trimmed = evidence.trim();
    if (!trimmed)
        return { ok: false, reason: 'empty' };
    if (Array.from(trimmed).length > 200)
        return { ok: false, reason: 'too_long' };
    if (!/[\p{L}\p{N}]/u.test(trimmed))
        return { ok: false, reason: 'no_substance' };
    const src = String(source ?? '');
    if (!src || !src.includes(evidence))
        return { ok: false, reason: 'not_verbatim' };
    return { ok: true };
}
/** 从本轮消息里取「当前授权发言者本人」的原文（同轮多人只取授权者） */
export function resolveTurnSource(turn) {
    const senderId = String(turn?.senderId ?? '').trim();
    if (!senderId)
        return { ok: false, source: '', reason: 'no_sender' };
    const msgs = Array.isArray(turn?.messages) ? turn.messages : [];
    const texts = msgs
        .filter((m) => String(m?.senderId ?? '').trim() === senderId)
        .map((m) => String(m?.text ?? ''))
        .filter((t) => t.trim().length > 0);
    if (!texts.length)
        return { ok: false, source: '', reason: 'no_source' };
    return { ok: true, source: texts.join('\n') };
}
/**
 * 核实引用消息是否为机器人自己（`plugin==='host'`）且时间在窗口内。
 * 不满足返回 null（绝不把群友/旧消息当 verifiedBotQuote）。
 */
export function resolveVerifiedBotQuote({ ledger, chatId, replyTo, now, maxAgeMs = 10 * 60 * 1000, } = {}) {
    const key = String(replyTo ?? '').trim();
    if (!key || !chatId)
        return null;
    if (!ledger || typeof ledger.historyAround !== 'function')
        return null;
    let res;
    try {
        res = ledger.historyAround({ chatId: String(chatId), messageId: key, before: 0, after: 0 });
    }
    catch {
        return null;
    }
    const rows = Array.isArray(res?.rows) ? res.rows : [];
    if (!res?.found || !rows.length)
        return null;
    const row = rows.find((r) => String(r?.msg_id ?? '') === key || String(r?.id ?? '') === key)
        || rows[rows.length - 1];
    if (!row)
        return null;
    if (String(row?.plugin ?? '') !== 'host')
        return null;
    const at = Number(row?.at ?? 0);
    if (!Number.isFinite(at) || at <= 0)
        return null;
    const t = Number(now);
    if (!Number.isFinite(t))
        return null;
    if (t - at > maxAgeMs || at - t > maxAgeMs)
        return null;
    const text = String(row?.content ?? '').trim();
    return text || null;
}
/** 「下一句确认」判据：整句是明确肯定（可带标点），不接受夹带新指令的长句 */
export function isConfirmText(text) {
    const s = String(text ?? '').trim();
    if (!s)
        return false;
    return /^(确认|确定|是的|同意|执行|可以|好的|好|嗯|ok|yes)[\s!！。.~～，,]*$/i.test(s);
}
const charLen = (s) => Array.from(String(s ?? '')).length;
function asBool(v, d) {
    if (typeof v === 'boolean')
        return v;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === 'false')
            return false;
        if (s === 'true')
            return true;
    }
    return d;
}
/**
 * 创建现场教学实例（依赖注入）。
 *
 * @param {object} deps
 * @param {object} deps.store persona-supplement 的 store
 * @param {() => number} [deps.now]
 * @param {() => any} deps.getLlm 取 `ctx.get('llm')`（可能为空）
 * @param {(turn:object) => {provider?:string, model?:string}|null} deps.getModelSel
 * @param {() => object} deps.getConfig
 * @param {() => boolean} [deps.isMasterOff]
 * @param {(entry:object)=>void} [deps.audit] 只传白名单字段，绝不含规则正文/原话
 * @param {(msg:string)=>void} [deps.log]
 * @param {(toolCtx:any)=>object|null} deps.contextOf 每轮现读的快照（含 bucket/kind/chatId/senderId/messages/personaId/override/replyTo）
 * @param {() => any} [deps.ledgerOf]
 * @param {(u:any)=>void} [deps.onUsage]
 * @param {(info:object)=>void} [deps.onEvent] 写入成功后的旁路通知（默认 no-op，失败吞掉，不影响返回/顺序）
 * @param {(info:object)=>{mode?:string,exceeded?:boolean,usedBefore?:number,limit?:number}} [deps.onStepJudge] 写入前步长判定（默认 off；失败按 off 放行）
 */
export function createPersonaTeach({ store, now = () => Date.now(), getLlm = () => null, getModelSel = () => null, getConfig = () => ({}), isMasterOff = () => false, audit = () => { }, log = () => { }, contextOf = () => null, ledgerOf = () => null, onUsage = null, onEvent = () => { }, onStepJudge = () => ({ mode: 'off', exceeded: false }), } = {}) {
    const pending = new Map();
    const inFlight = new Map();
    const completed = new Map();
    const rateChat = new Map();
    const rateSender = new Map();
    let rateProcess = [];
    function teachCfg() {
        let c = {};
        try {
            c = getConfig?.() || {};
        }
        catch {
            c = {};
        }
        const t = c?.persona?.teach || {};
        return {
            enabled: asBool(t.enabled, true),
            confirmDestructive: asBool(t.confirmDestructive, true),
        };
    }
    function safeNow() {
        const t = Number(now());
        return Number.isFinite(t) ? t : Date.now();
    }
    function emitAudit(op, turn, note) {
        try {
            audit({
                op,
                chatId: String(turn?.chatId ?? ''),
                peer: 'qq',
                peerId: String(turn?.senderId ?? '').slice(0, 8),
                note: String(note ?? ''),
            });
        }
        catch { }
    }
    function changedLinesOf(before, after) {
        const A = new Set(String(before ?? '').split('\n').map((x) => x.trim()).filter(Boolean));
        const B = new Set(String(after ?? '').split('\n').map((x) => x.trim()).filter(Boolean));
        let n = 0;
        for (const x of A)
            if (!B.has(x))
                n += 1;
        for (const x of B)
            if (!A.has(x))
                n += 1;
        return n;
    }
    function emitWriteEvent(turn, info) {
        try {
            onEvent({
                layer: 'supplement',
                personaId: String(info?.personaId ?? turn?.personaId ?? ''),
                chatId: String(turn?.chatId ?? ''),
                scope: String(info?.scope ?? 'persona'),
                action: String(info?.action ?? ''),
                changed: info?.changed !== false,
                changedLines: Number(info?.changedLines) || 0,
                actor: String(turn?.senderId ?? ''),
                at: safeNow(),
                ...(info?.step ? { step: String(info.step), clamped: info.clamped === true } : {}),
                ...(info?.usedBefore !== undefined ? { usedBefore: Number(info.usedBefore) || 0 } : {}),
                ...(info?.limit !== undefined ? { limit: Number(info.limit) || 0 } : {}),
            });
        }
        catch { }
    }
    /** apply 前预测改动行（对称差）；预测失败/无变化按 0（不误伤） */
    function predictChangedLines(before, action, content, previous) {
        try {
            const r = applyLineAction(String(before ?? ''), { action, content, previous });
            if (!r || r.ok === false || r.changed === false)
                return 0;
            return changedLinesOf(before, r.text ?? '');
        }
        catch {
            return 0;
        }
    }
    function judgeStep(turn, { personaId, scope, action, changedLines }) {
        let decision = { mode: 'off', exceeded: false };
        try {
            const got = onStepJudge?.({
                layer: 'supplement',
                personaId: String(personaId ?? ''),
                chatId: String(turn?.chatId ?? ''),
                scope: String(scope ?? 'persona'),
                action: String(action ?? ''),
                changedLines: Number(changedLines) || 0,
                at: safeNow(),
            });
            if (got && typeof got === 'object')
                decision = got;
        }
        catch {
            decision = { mode: 'off', exceeded: false };
        }
        const mode = ['off', 'warn', 'clamp'].includes(String(decision?.mode || ''))
            ? String(decision.mode) : 'off';
        return {
            mode,
            exceeded: decision?.exceeded === true,
            usedBefore: Number(decision?.usedBefore) || 0,
            limit: Number(decision?.limit) || 0,
            changedLines: Number(changedLines) || 0,
        };
    }
    function readTurn(toolCtx) {
        try {
            return contextOf ? contextOf(toolCtx) : null;
        }
        catch {
            return null;
        }
    }
    function gate(turn) {
        if (isMasterOff())
            return { ok: false, changed: false, reason: 'disabled', message: '现场教学功能当前已关闭。' };
        if (!teachCfg().enabled)
            return { ok: false, changed: false, reason: 'disabled', message: '现场教学功能当前已关闭。' };
        if (!turn || !isEligibleBucket(turn.bucket)) {
            return {
                ok: false, changed: false, reason: 'forbidden',
                message: '教学只接受主人或管理员在私聊/群聊里提出的明确要求。',
            };
        }
        if (!isSupportedTeachKind(turn.kind)) {
            return {
                ok: false, changed: false, reason: 'unsupported_kind',
                message: '教学只接受主人或管理员在私聊/群聊里提出的明确要求。',
            };
        }
        return null;
    }
    function failTeach(turn, action, scope, personaId, code, message) {
        emitAudit('persona.teach', turn, `${action} ${scope} ${personaId} changed=0 fail=${code}`);
        return { ok: false, changed: false, action, scope, message, reason: code };
    }
    function allowRate(chatId, senderId, t) {
        const prune = (arr, windowMs) => arr.filter((x) => t - x < windowMs && t - x >= 0);
        const chat = prune(rateChat.get(chatId) || [], TEACH_CHAT_MIN_INTERVAL_MS);
        rateChat.set(chatId, chat);
        if (chat.length && t - chat[chat.length - 1] < TEACH_CHAT_MIN_INTERVAL_MS)
            return false;
        const sender = prune(rateSender.get(senderId) || [], 3600000);
        rateSender.set(senderId, sender);
        if (sender.length >= TEACH_SENDER_HOURLY_MAX)
            return false;
        const proc = prune(rateProcess, 3600000);
        rateProcess = proc;
        if (proc.length >= TEACH_PROCESS_HOURLY_MAX)
            return false;
        chat.push(t);
        sender.push(t);
        rateProcess.push(t);
        return true;
    }
    function freshMatches(orig, fresh) {
        if (!fresh)
            return false;
        if (!isEligibleBucket(fresh.bucket))
            return false;
        if (!isSupportedTeachKind(fresh.kind))
            return false;
        if (String(fresh.chatId) !== String(orig.chatId))
            return false;
        if (String(fresh.senderId) !== String(orig.senderId))
            return false;
        if (String(fresh.personaId) !== String(orig.personaId))
            return false;
        if (String(fresh.override ?? '').trim())
            return false;
        const s = resolveTurnSource(fresh);
        if (!s.ok || s.source !== orig.source)
            return false;
        return true;
    }
    function successMessage(action, scope) {
        if (action === 'clear')
            return `已清空${scope === 'group' ? '本群的补全' : '当前人格的补全'}。`;
        return `已更新${scope === 'group' ? '本群的补全' : '当前人格的补全'}，下轮生效。`;
    }
    /**
     * U43 批 B：apply 前做步长判定（必须在 expectedBefore/stale 复核之后调用）。
     * · clamp + 超阈值：拒绝（不写盘/不推历史），记事件 + 审计；
     * · warn + 超阈值：照常写入，成功且 changed 后记 warn 事件 + 审计；
     * · off / 未超阈值：与旧流程逐字一致。
     */
    function applyWithStepGuard({ turn, personaId, scope, chatId, action, content, previous, before, actor }) {
        const changedLines = predictChangedLines(before, action, content, previous);
        const judged = judgeStep(turn, { personaId, scope, action, changedLines });
        if (judged.mode === 'clamp' && judged.exceeded) {
            emitWriteEvent(turn, {
                personaId, scope, action, changed: false, changedLines,
                step: 'clamp', clamped: true, usedBefore: judged.usedBefore, limit: judged.limit,
            });
            emitAudit('persona.stability.clamp', turn, `supplement ${personaId} lines=${changedLines} used=${judged.usedBefore} limit=${judged.limit} action=${action}`);
            return {
                rejected: true,
                result: failTeach(turn, action, scope, personaId, 'step_cap', '今天的补全改动行数已达上限，本次未写入。'),
            };
        }
        const r = store.apply({
            personaId,
            scope,
            chatId,
            action,
            content,
            previous,
            expectedBefore: before,
            actor,
            at: safeNow(),
        });
        if (!r.ok) {
            return {
                rejected: false,
                result: failTeach(turn, action, scope, personaId, r.reason || 'apply_failed', r.message || '未能写入。'),
            };
        }
        emitAudit('persona.teach', turn, `${action} ${scope} ${personaId} changed=${r.changed ? 1 : 0}`);
        if (r.changed) {
            const stepWarn = judged.mode === 'warn' && judged.exceeded;
            if (stepWarn) {
                emitAudit('persona.stability.warn', turn, `supplement ${personaId} lines=${changedLines} used=${judged.usedBefore} limit=${judged.limit} action=${action}`);
            }
            emitWriteEvent(turn, {
                personaId, scope, action, changed: true,
                changedLines: changedLinesOf(before, store.read(personaId, { scope, chatId })),
                ...(stepWarn
                    ? { step: 'warn', clamped: false, usedBefore: judged.usedBefore, limit: judged.limit }
                    : {}),
            });
        }
        return {
            rejected: false,
            result: {
                ok: true,
                changed: Boolean(r.changed),
                action,
                scope,
                message: r.message || successMessage(action, scope),
            },
        };
    }
    function handleGet(turn) {
        const personaId = String(turn?.personaId ?? '');
        if (!isSafePersonaId(personaId)) {
            return { ok: false, message: '当前人格不可用，读取失败。' };
        }
        const supplement = store.read(personaId, { scope: 'persona' });
        const isGroup = turn.kind === 'group';
        const group = isGroup ? store.read(personaId, { scope: 'group', chatId: turn.chatId }) : '';
        return {
            ok: true,
            personaId,
            supplement,
            ...(isGroup ? { group } : {}),
            message: '当前补全如下。',
        };
    }
    function handleUndo(args, turn) {
        const rawScope = args?.scope;
        const scope = rawScope === undefined || rawScope === null || rawScope === ''
            ? 'persona'
            : String(rawScope).trim();
        if (!TEACH_SCOPES.includes(scope)) {
            return { ok: false, restored: false, message: '未知的 scope，只支持 persona / group。' };
        }
        const personaId = String(turn?.personaId ?? '');
        if (!isSafePersonaId(personaId)) {
            return { ok: false, restored: false, message: '当前人格不可用，撤销失败。' };
        }
        if (scope === 'group' && turn.kind !== 'group') {
            return { ok: false, restored: false, scope, personaId, message: '当前会话不是群聊，不能撤销本群补全。' };
        }
        const beforeUndo = store.read(personaId, {
            scope,
            chatId: scope === 'group' ? turn.chatId : '',
        });
        const r = store.undo({
            personaId,
            scope,
            chatId: scope === 'group' ? turn.chatId : '',
        });
        emitAudit('persona.teach.undo', turn, `undo ${scope} ${personaId} restored=${r.restored ? 1 : 0}`);
        if (!r.ok) {
            return { ok: false, restored: false, scope, personaId, message: r.message || '没有可撤销的记录。' };
        }
        emitWriteEvent(turn, {
            personaId, scope, action: 'undo', changed: true,
            changedLines: changedLinesOf(beforeUndo, r.after ?? ''),
        });
        return { ok: true, restored: true, scope, personaId, message: r.message || '已撤销上一次修改。' };
    }
    async function handleTeach(turn, toolCtx) {
        const personaId = String(turn?.personaId ?? '');
        if (!isSafePersonaId(personaId)) {
            return { ok: false, changed: false, message: '当前人格不可用，本次未写入。', reason: 'invalid_persona' };
        }
        if (String(turn.override ?? '').trim()) {
            return failTeach(turn, 'teach', 'persona', personaId, 'override', '本群临时人设生效中，恢复后再教。');
        }
        const src = resolveTurnSource(turn);
        if (!src.ok) {
            return failTeach(turn, 'teach', 'persona', personaId, src.reason || 'no_source', '这一句没有可作为依据的原始消息，未写入。');
        }
        const source = src.source;
        const pkey = `${personaId}\u0000${turn.chatId}`;
        /** ① 待确认的破坏性动作（同人 120s 内下一句确认） */
        const pend = pending.get(pkey);
        if (pend) {
            const expired = safeNow() - pend.at > TEACH_CONFIRM_MS;
            if (expired || String(pend.senderId) !== String(turn.senderId)) {
                pending.delete(pkey);
            }
            else if (teachCfg().confirmDestructive) {
                if (isConfirmText(source)) {
                    pending.delete(pkey);
                    const fresh = readTurn(toolCtx);
                    if (!freshMatches({ ...turn, source }, fresh)) {
                        return failTeach(turn, pend.action, pend.scope, personaId, 'concurrent', '情况有变，本次未写入，请再说一次。');
                    }
                    const cur = store.read(personaId, {
                        scope: pend.scope,
                        chatId: pend.scope === 'group' ? turn.chatId : '',
                    });
                    if (cur !== pend.before) {
                        return failTeach(turn, pend.action, pend.scope, personaId, 'stale', '这份补全刚刚更新过，请按当前内容重试。');
                    }
                    const done = applyWithStepGuard({
                        turn,
                        personaId,
                        scope: pend.scope,
                        chatId: pend.scope === 'group' ? turn.chatId : '',
                        action: pend.action,
                        content: pend.content,
                        previous: pend.previous,
                        before: pend.before,
                        actor: turn.senderId,
                    });
                    return done.result;
                }
                /** 同人但这一句不是确认 → 丢弃待确认，按普通教学继续 */
                pending.delete(pkey);
            }
            else {
                pending.delete(pkey);
            }
        }
        const beforeGlobal = store.read(personaId, { scope: 'persona' });
        const beforeGroup = turn.kind === 'group'
            ? store.read(personaId, { scope: 'group', chatId: turn.chatId })
            : '';
        let quote = null;
        try {
            quote = resolveVerifiedBotQuote({
                ledger: ledgerOf?.(),
                chatId: turn.chatId,
                replyTo: turn.replyTo,
                now: safeNow(),
            });
        }
        catch {
            quote = null;
        }
        /** ② 缓存 / inFlight（同一轮重复调用不重复调模型） */
        const cacheKey = JSON.stringify([personaId, turn.chatId, turn.kind, turn.senderId, source, quote || '']);
        if (completed.has(cacheKey)) {
            return { ...completed.get(cacheKey) };
        }
        if (inFlight.has(cacheKey)) {
            try {
                const hit = await inFlight.get(cacheKey);
                return hit ? { ...hit } : { ok: false, changed: false, message: '本次教学未能完成。' };
            }
            catch {
                return { ok: false, changed: false, message: '本次教学未能完成。' };
            }
        }
        const run = async () => {
            const llm = (() => {
                try {
                    return getLlm?.();
                }
                catch {
                    return null;
                }
            })();
            if (!llm || typeof llm.stream !== 'function') {
                return failTeach(turn, 'teach', 'persona', personaId, 'llm_unavailable', '现场教学模型不可用，本次未写入。');
            }
            let sel = null;
            try {
                sel = getModelSel?.(turn) || null;
            }
            catch {
                sel = null;
            }
            const provider = String(sel?.provider ?? '').trim();
            const model = String(sel?.model ?? '').trim();
            if (!provider || !model) {
                return failTeach(turn, 'teach', 'persona', personaId, 'no_model', '还没选模型，本次未写入。');
            }
            const tNow = safeNow();
            if (!allowRate(String(turn.chatId), String(turn.senderId), tNow)) {
                return failTeach(turn, 'teach', 'persona', personaId, 'rate_limited', '教得太频繁，请稍后再说一次。');
            }
            let raw = '';
            let billed = null;
            try {
                const stream = llm.stream({
                    provider,
                    model,
                    system: TEACH_PROMPT,
                    messages: [{
                            role: 'user',
                            id: randomUUID(),
                            content: [{
                                    type: 'text',
                                    text: buildExtractionUserContent({
                                        source,
                                        verifiedBotQuote: quote || '',
                                        supplement: beforeGlobal,
                                        groupSupplement: beforeGroup,
                                    }),
                                }],
                            source: { kind: 'plugin', plugin: 'dsh-roost' },
                        }],
                    maxTokens: TEACH_MAX_TOKENS,
                    temperature: 0,
                });
                for await (const chunk of stream) {
                    if (!chunk)
                        continue;
                    const metered = usageFromStreamChunk(chunk);
                    if (metered)
                        billed = metered;
                    if (chunk.type === 'text-delta')
                        raw += String(chunk.text ?? '');
                    if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
                        const f = chunk.reason.failure || {};
                        return failTeach(turn, 'teach', 'persona', personaId, 'llm_error', `抽取模型报错：${f.message || f.code || '未知'}，本次未写入。`);
                    }
                }
            }
            catch (e) {
                return failTeach(turn, 'teach', 'persona', personaId, 'llm_error', `现场教学抽取失败：${e?.message || e}，本次未写入。`);
            }
            finally {
                if (billed && typeof onUsage === 'function') {
                    try {
                        onUsage(billed);
                    }
                    catch { }
                }
            }
            const parsed = parseExtraction(raw);
            if (!parsed.ok) {
                return failTeach(turn, 'teach', 'persona', personaId, parsed.reason || 'bad_output', parsed.message);
            }
            if (parsed.action === 'skip') {
                emitAudit('persona.teach', turn, `skip ${parsed.scope} ${personaId} changed=0`);
                return {
                    ok: true,
                    changed: false,
                    action: 'skip',
                    scope: parsed.scope,
                    message: '原话没有需要写入的新约定；若指代不清，请说明具体希望以后怎样接话。',
                };
            }
            const ev = checkEvidence(parsed.evidence, source);
            if (!ev.ok) {
                return failTeach(turn, parsed.action, parsed.scope, personaId, 'evidence', '找不到教学原话中的对应依据，本次未写入。');
            }
            if (parsed.scope === 'group' && turn.kind !== 'group') {
                return failTeach(turn, parsed.action, 'group', personaId, 'scope', '当前会话不是群聊，不能写入本群补全，本次未写入。');
            }
            /** 非 append 预先校验 content / previous，避免等到写入才发现 */
            if (parsed.action === 'append' || parsed.action === 'edit') {
                if (!cleanSupplementSingleLine(parsed.content)) {
                    return failTeach(turn, parsed.action, parsed.scope, personaId, 'empty_content', '要写入的内容不能为空，本次未写入。');
                }
            }
            if (parsed.action === 'edit' || parsed.action === 'remove') {
                if (!cleanSupplementSingleLine(parsed.previous)) {
                    return failTeach(turn, parsed.action, parsed.scope, personaId, 'not_unique', '找不到唯一对应的原规则，请核对后再说一次。');
                }
            }
            if (parsed.action === 'replace' && !parsed.content.trim()) {
                return failTeach(turn, parsed.action, parsed.scope, personaId, 'empty_content', '内容不能为空；要清空请用 clear。');
            }
            /** ③ 抽取期间并发复核：权限 / 来源 / 人格 / override 未变才写 */
            const fresh = readTurn(toolCtx);
            if (!freshMatches({ ...turn, source }, fresh)) {
                return failTeach(turn, parsed.action, parsed.scope, personaId, 'concurrent', '情况有变，本次未写入，请再说一次。');
            }
            const beforeScope = parsed.scope === 'persona' ? beforeGlobal : beforeGroup;
            const curScope = store.read(personaId, {
                scope: parsed.scope,
                chatId: parsed.scope === 'group' ? turn.chatId : '',
            });
            if (parsed.action !== 'append' && curScope !== beforeScope) {
                return failTeach(turn, parsed.action, parsed.scope, personaId, 'stale', '这份补全刚刚更新过，请按当前内容重试。');
            }
            /** ④ 破坏性动作：先记待确认，不写盘 */
            if ((parsed.action === 'replace' || parsed.action === 'clear') && teachCfg().confirmDestructive) {
                pending.set(pkey, {
                    senderId: String(turn.senderId),
                    chatId: String(turn.chatId),
                    personaId,
                    scope: parsed.scope,
                    action: parsed.action,
                    content: parsed.content,
                    previous: parsed.previous,
                    before: beforeScope,
                    at: safeNow(),
                });
                emitAudit('persona.teach', turn, `${parsed.action} ${parsed.scope} ${personaId} changed=0 pending=1`);
                return {
                    ok: true,
                    changed: false,
                    action: parsed.action,
                    scope: parsed.scope,
                    pending: true,
                    message: parsed.action === 'replace'
                        ? '将重写当前人格（或本群）的补全，确认请再回一句「确认」。'
                        : '将清空当前人格（或本群）的补全，确认请再回一句「确认」。',
                };
            }
            /** ⑤ 写入 + 审计（审计只记动作/范围/人格/是否变更，不含正文/原话） */
            const done = applyWithStepGuard({
                turn,
                personaId,
                scope: parsed.scope,
                chatId: parsed.scope === 'group' ? turn.chatId : '',
                action: parsed.action,
                content: parsed.content,
                previous: parsed.previous,
                before: beforeScope,
                actor: turn.senderId,
            });
            return done.result;
        };
        const promise = run();
        inFlight.set(cacheKey, promise);
        let result;
        try {
            result = await promise;
        }
        finally {
            inFlight.delete(cacheKey);
        }
        if (result && result.reason !== 'rate_limited') {
            completed.set(cacheKey, result);
            if (completed.size > TEACH_COMPLETED_MAX) {
                const oldest = completed.keys().next().value;
                if (oldest !== undefined)
                    completed.delete(oldest);
            }
        }
        return result;
    }
    /**
     * 工具唯一入口：只读 action 与 scope（scope 仅 undo 使用），其余参数一律忽略。
     */
    async function execute(args = {}, toolCtx = {}) {
        const action = typeof args?.action === 'string' ? args.action.trim() : '';
        if (!TEACH_ACTIONS.includes(action)) {
            return { ok: false, message: '未知的 action，只支持 teach / get / undo。' };
        }
        const turn = readTurn(toolCtx);
        const g = gate(turn);
        if (g)
            return g;
        if (action === 'get')
            return handleGet(turn);
        if (action === 'undo')
            return handleUndo(args, turn);
        return handleTeach(turn, toolCtx);
    }
    return { execute, _internals: { pending, inFlight, completed } };
}
