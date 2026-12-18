/**
 * 后台任务台账纯逻辑（F2 B0）。
 *
 * 纯函数、零 I/O、零定时器、零 host 依赖：状态机、取消、通知状态机、重启恢复、
 * 终态裁剪、视图白名单、去重键口径都在这里。落盘由 `bg-store.ts` 负责，
 * 队列/执行/通知发送留 B1 的 runner/host。
 *
 * 口径（见 handoff/143 子方案 §3.1–3.2、§3.5、§3.7、§3.10）：
 *   · 五态 `queued/running/done/failed/cancelled`，**终态不可逆**；
 *   · 取消：queued 立即 cancelled；running 只标 `cancelRequested` 等生产方确认，
 *     未确认不先标 cancelled；超时未 settle 由外部按 `cancel-timeout` 落 failed；
 *   · 通知：`none/pending/inflight/sent/review/skipped/failed/unknown`，
 *     `inflight` 重启恢复为 `unknown`（可能已发，永不重发）；
 *   · 重启恢复**不自动重跑**：running→failed(interrupted-restart)、
 *     queued→cancelled(stale-before-restart)；
 *   · 台账只存标量元数据与脱敏摘要，**不存 prompt/模型输出/聊天原文**。
 */
export const BG_STATUSES = ['queued', 'running', 'done', 'failed', 'cancelled'];
export const BG_TERMINAL = new Set(['done', 'failed', 'cancelled']);
export const BG_ACTIVE = new Set(['queued', 'running']);
/** 全量 kind 名（配置 `kinds` 只能从中选；默认值见 BG_DEFAULT_KINDS） */
export const BG_KINDS = ['profile-rebuild', 'gist-impression', 'mind-refresh', 'consolidate', 'backup'];
export const BG_DEFAULT_KINDS = ['profile-rebuild', 'gist-impression', 'mind-refresh'];
export const BG_ORIGINS = ['panel', 'timer', 'owner', 'ext', 'model'];
export const BG_NOTIFY_STATES = ['none', 'pending', 'inflight', 'sent', 'review', 'skipped', 'failed', 'unknown'];
/** 通知已定局：终态后不得再迁移/再认领（`unknown` 永不重发） */
export const BG_NOTIFY_FINAL = new Set(['sent', 'review', 'skipped', 'failed', 'unknown']);
export const BG_ERROR_CODES = ['timeout', 'model', 'aborted', 'internal', 'interrupted-restart', 'cancel-timeout'];
export const BG_LABEL_MAX = 60;
export const BG_ERROR_MAX = 200;
/** 摘要上限：2 × 默认 notifyMaxChars(180)；调用方可经 extra.maxSummary 覆盖 */
export const BG_SUMMARY_MAX = 360;
const BG_PARAM_MAX_KEYS = 16;
const BG_PARAM_STRING_MAX = 200;
const BG_DEDUPE_MAX = 160;
/** 台账模块统一错误（带 code，便于调用方/测试区分） */
export class BgTaskError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'BgTaskError';
        this.code = code;
    }
}
function nowMs(now) {
    const n = Number(now);
    return Number.isFinite(n) ? n : Date.now();
}
/** 折叠空白并截断（label / error.message / summary 共用的形状约束） */
function clampText(v, max) {
    return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}
/** 只取首行：堆栈/多行错误不进台账（脱敏由调用方负责） */
function firstLine(v, max) {
    const s = String(v ?? '').replace(/\r\n?/g, '\n');
    const line = s.split('\n').map((x) => x.trim()).find((x) => x.length > 0) ?? '';
    return line.replace(/\s+/g, ' ').slice(0, max);
}
export function isTerminalStatus(status) {
    return BG_TERMINAL.has(status);
}
/** 终态返回状态名，非终态/非法返回 null（接受 task 或 status 字符串） */
export function terminalStatusOf(taskOrStatus) {
    const s = typeof taskOrStatus === 'string' ? taskOrStatus : taskOrStatus?.status;
    return BG_TERMINAL.has(s) ? s : null;
}
export function isActiveTask(task) {
    return !!task && BG_ACTIVE.has(task.status);
}
/** 随机 4 位后缀（注入 rand 便于测试；与 delivery-receipt 的 attemptId 同风格） */
function randomSuffix(rand) {
    let r = String(rand ?? '').replace(/[^0-9a-z]/gi, '').toLowerCase();
    if (r.length < 4) {
        r += Math.random().toString(36).slice(2).replace(/[^0-9a-z]/g, '');
    }
    return r.slice(0, 4).padEnd(4, '0');
}
/** 敏感键：prompt/正文/密钥/内部路径一律不进 params（`profileKey` 这类正常键不误伤） */
const SENSITIVE_KEY_RE = /prompt|content|secret|token|password|passwd|apikey|api_key|authorization|cookie|stack|body|raw|message|text/i;
const SENSITIVE_EXACT_RE = /^(path|file|filepath|filename|file_path|file_name|dir|dirpath|directory)$/i;
function normalizeParams(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params))
        return undefined;
    const out = {};
    let count = 0;
    for (const key of Object.keys(params)) {
        if (count >= BG_PARAM_MAX_KEYS)
            break;
        if (!/^[A-Za-z][A-Za-z0-9_.-]{0,40}$/.test(key))
            continue;
        if (SENSITIVE_KEY_RE.test(key) || SENSITIVE_EXACT_RE.test(key))
            continue;
        const v = params[key];
        if (typeof v === 'string') {
            out[key] = v.trim().slice(0, BG_PARAM_STRING_MAX);
            count++;
        }
        else if (typeof v === 'number') {
            if (!Number.isFinite(v))
                continue;
            out[key] = v;
            count++;
        }
        else if (typeof v === 'boolean') {
            out[key] = v;
            count++;
        }
    }
    return Object.keys(out).length ? out : undefined;
}
function normalizeOwner(owner) {
    if (!owner || typeof owner !== 'object' || Array.isArray(owner))
        return undefined;
    const out = {};
    if (owner.peer === 'owner' || owner.peer === 'local')
        out.peer = owner.peer;
    if (typeof owner.chatId === 'string' && owner.chatId.trim())
        out.chatId = owner.chatId.trim().slice(0, 64);
    return Object.keys(out).length ? out : undefined;
}
function normalizeError(err) {
    const src = err && typeof err === 'object' ? err : { message: err };
    const rawCode = String(src.code ?? '').trim();
    const code = BG_ERROR_CODES.includes(rawCode) ? rawCode : 'internal';
    return { code, message: firstLine(src.message, BG_ERROR_MAX) };
}
function normalizeResult(res, maxSummary) {
    const src = res && typeof res === 'object' ? res : {};
    const max = Number.isFinite(Number(maxSummary)) && Number(maxSummary) > 0
        ? Math.floor(Number(maxSummary))
        : BG_SUMMARY_MAX;
    const out = { ok: src.ok !== false };
    if (src.summary !== undefined && src.summary !== null) {
        const s = clampText(src.summary, max);
        if (s)
            out.summary = s;
    }
    if (src.ref !== undefined && src.ref !== null) {
        const r = clampText(src.ref, 200);
        if (r)
            out.ref = r;
    }
    return out;
}
/**
 * 创建一条 queued 任务（纯函数，不改入参）。
 *
 * 可选校验（传入 `tasks` / `queueMax` 时）：
 *   · 同 `dedupeKey` 在 queued/running 已存在 → 返回已有任务副本并带 `deduped:true`（不新建）；
 *   · 活跃（queued+running）条数 ≥ `queueMax` → 抛 `BgTaskError('queue_full')`（不静默丢）。
 *
 * @param {object} input { now, kind, label, origin, owner, dedupeKey, params, kinds, seq?, id?, rand?, tasks?, queueMax? }
 */
export function createTask(input = {}) {
    const now = nowMs(input.now);
    const kind = String(input.kind ?? '').trim();
    const kinds = Array.isArray(input.kinds) && input.kinds.length ? input.kinds : BG_DEFAULT_KINDS;
    if (!BG_KINDS.includes(kind) || !kinds.includes(kind)) {
        throw new BgTaskError('kind_not_allowed', `任务类型不在白名单：${kind || '(空)'}`);
    }
    const origin = input.origin === undefined ? 'panel' : String(input.origin);
    if (!BG_ORIGINS.includes(origin)) {
        throw new BgTaskError('invalid_origin', `未知任务来源：${origin}`);
    }
    const label = clampText(input.label, BG_LABEL_MAX) || kind;
    const owner = normalizeOwner(input.owner);
    const dedupeKeyRaw = clampText(input.dedupeKey, BG_DEDUPE_MAX);
    const dedupeKey = dedupeKeyRaw || undefined;
    const tasks = Array.isArray(input.tasks) ? input.tasks : null;
    if (tasks && dedupeKey) {
        const hit = tasks.find((t) => t && t.dedupeKey === dedupeKey && BG_ACTIVE.has(t.status));
        if (hit)
            return { ...hit, deduped: true };
    }
    if (tasks && input.queueMax !== undefined && input.queueMax !== null) {
        const qmaxRaw = Number(input.queueMax);
        const qmax = Number.isFinite(qmaxRaw) ? Math.max(1, Math.floor(qmaxRaw)) : 8;
        const active = tasks.filter((t) => t && BG_ACTIVE.has(t.status)).length;
        if (active >= qmax) {
            throw new BgTaskError('queue_full', `后台任务队列已满（${active}/${qmax}）`);
        }
    }
    const at = Math.max(0, Math.floor(now));
    const id = input.id !== undefined && String(input.id).trim()
        ? String(input.id).trim()
        : `bg-${at.toString(36)}-${randomSuffix(input.rand)}`;
    let seq;
    if (input.seq !== undefined && input.seq !== null && Number.isFinite(Number(input.seq))) {
        seq = Math.max(0, Math.floor(Number(input.seq)));
    }
    else if (tasks) {
        seq = tasks.reduce((m, t) => Math.max(m, Number(t?.seq) || 0), 0) + 1;
    }
    else {
        seq = 1;
    }
    const params = normalizeParams(input.params);
    const task = {
        id,
        kind,
        label,
        status: 'queued',
        createdAt: at,
        origin,
        ...(owner ? { owner } : {}),
        ...(dedupeKey ? { dedupeKey } : {}),
        ...(params ? { params } : {}),
        notify: { state: 'none' },
        seq,
    };
    return task;
}
/**
 * 状态迁移（不可变式，返回新对象；非法转换抛 `BgTaskError`）。
 *
 * 事件：
 *   · queued  + start            → running（记 startedAt）
 *   · queued  + cancel           → cancelled（立即）
 *   · queued  + restart-stale    → cancelled（error.code='stale-before-restart'）
 *   · running + done             → done（extra.result，清 progress）
 *   · running + fail             → failed（extra.error，清 progress）
 *   · running + cancel           → cancelled（**必须已 cancelRequested:true**，生产方确认）
 *   · running + cancel-timeout   → failed（error.code='cancel-timeout'，需已 cancelRequested）
 *   · running + restart-interrupt→ failed（error.code='interrupted-restart'，不自动重跑）
 *   · 终态 + 任何事件            → 抛 `terminal_immutable`
 */
export function transition(task, event, now, extra = {}) {
    if (!task || typeof task !== 'object')
        throw new BgTaskError('invalid_task', '任务对象无效');
    const cur = task.status;
    if (BG_TERMINAL.has(cur)) {
        throw new BgTaskError('terminal_immutable', `任务 ${task.id} 已是终态 ${cur}，不可再迁移`);
    }
    const t = nowMs(now);
    const ev = String(event ?? '');
    if (cur === 'queued') {
        if (ev === 'start') {
            return { ...task, status: 'running', startedAt: t };
        }
        if (ev === 'cancel') {
            const next = { ...task, status: 'cancelled', finishedAt: t, cancelRequested: true };
            delete next.progress;
            return next;
        }
        if (ev === 'restart-stale') {
            const next = {
                ...task, status: 'cancelled', finishedAt: t, cancelRequested: true,
                error: { code: 'stale-before-restart', message: '重启前尚未开始，已取消' },
            };
            delete next.progress;
            return next;
        }
        throw new BgTaskError('illegal_transition', `queued 不允许事件 ${ev}`);
    }
    if (cur === 'running') {
        if (ev === 'done') {
            const next = {
                ...task, status: 'done', finishedAt: t,
                result: normalizeResult(extra?.result, extra?.maxSummary),
            };
            delete next.progress;
            return next;
        }
        if (ev === 'fail') {
            const next = {
                ...task, status: 'failed', finishedAt: t,
                error: normalizeError(extra?.error ?? extra),
            };
            delete next.progress;
            return next;
        }
        if (ev === 'cancel') {
            if (task.cancelRequested !== true) {
                throw new BgTaskError('cancel_not_confirmed', '运行中任务取消需生产方确认（先标 cancelRequested）');
            }
            const next = { ...task, status: 'cancelled', finishedAt: t, cancelRequested: true };
            delete next.progress;
            return next;
        }
        if (ev === 'cancel-timeout') {
            if (task.cancelRequested !== true) {
                throw new BgTaskError('cancel_not_confirmed', '未请求取消的任务不能按 cancel-timeout 结束');
            }
            const next = {
                ...task, status: 'failed', finishedAt: t,
                error: {
                    code: 'cancel-timeout',
                    message: clampText(extra?.message ?? '取消超时，任务可能仍在收尾', BG_ERROR_MAX),
                },
            };
            delete next.progress;
            return next;
        }
        if (ev === 'restart-interrupt') {
            const next = {
                ...task, status: 'failed', finishedAt: t,
                error: { code: 'interrupted-restart', message: '进程重启，任务中断（不自动重跑）' },
            };
            delete next.progress;
            return next;
        }
        throw new BgTaskError('illegal_transition', `running 不允许事件 ${ev}`);
    }
    throw new BgTaskError('illegal_transition', `未知状态 ${cur}`);
}
/**
 * 取消任务（不可变式）：
 *   · queued  → 立即 cancelled（不调用生产方）；
 *   · running → 仅标 `cancelRequested:true`，状态保持 running（等生产方确认或外部超时）；
 *   · 终态    → 原样返回（幂等 no-op）。
 */
export function cancelTask(task, now) {
    if (!task || typeof task !== 'object')
        throw new BgTaskError('invalid_task', '任务对象无效');
    if (BG_TERMINAL.has(task.status))
        return { ...task };
    if (task.status === 'queued')
        return transition(task, 'cancel', now);
    if (task.status === 'running') {
        if (task.cancelRequested === true)
            return { ...task };
        return { ...task, cancelRequested: true };
    }
    throw new BgTaskError('illegal_transition', `未知状态 ${task.status}`);
}
/** 通知状态是否已定局（sent/review/skipped/failed/unknown） */
export function isNotifyFinal(state) {
    return BG_NOTIFY_FINAL.has(state);
}
/**
 * 标记通知状态（不可变式）。
 * 仅 done/failed 任务可标记（cancelled 不发回执）；合法迁移：
 *   · none/pending → pending/skipped/failed（不能跳过 inflight 直接 sent/review）；
 *   · inflight → sent/review/skipped/failed/unknown；
 *   · 终态（含 unknown）只能同态幂等，改为其它态抛 `notify_final`。
 * 只有非空 `attemptId` / 有限 `at` 才覆盖原值（空值不抹掉已有记录）。
 */
export function markNotify(task, state, opts = {}) {
    if (!task || typeof task !== 'object')
        throw new BgTaskError('invalid_task', '任务对象无效');
    const st = String(state ?? '');
    if (!BG_NOTIFY_STATES.includes(st)) {
        throw new BgTaskError('invalid_notify_state', `未知通知状态：${st || '(空)'}`);
    }
    if (task.status !== 'done' && task.status !== 'failed') {
        throw new BgTaskError('not_terminal', '只有 done/failed 任务可以标记完成通知');
    }
    const prev = task.notify && typeof task.notify === 'object' ? task.notify : { state: 'none' };
    const prevState = BG_NOTIFY_STATES.includes(prev.state) ? prev.state : 'none';
    if (prevState === st) {
        return { ...task, notify: { ...prev, state: st } };
    }
    if (BG_NOTIFY_FINAL.has(prevState)) {
        throw new BgTaskError('notify_final', `通知状态 ${prevState} 已定局，不可改为 ${st}`);
    }
    const allowed = (prevState === 'none' || prevState === 'pending')
        ? ['pending', 'skipped', 'failed'].includes(st)
        : prevState === 'inflight'
            ? ['sent', 'review', 'skipped', 'failed', 'unknown'].includes(st)
            : false;
    if (!allowed) {
        throw new BgTaskError('illegal_notify_transition', `${prevState} 不允许通知事件 ${st}`);
    }
    const nextNotify = { state: st };
    const rawAttemptId = opts?.attemptId !== undefined ? String(opts.attemptId).trim() : '';
    const attemptId = rawAttemptId || prev.attemptId;
    if (attemptId)
        nextNotify.attemptId = attemptId;
    const atNum = opts?.at !== undefined ? Number(opts.at) : NaN;
    const at = Number.isFinite(atNum) ? atNum : prev.at;
    if (at !== undefined && Number.isFinite(at))
        nextNotify.at = at;
    return { ...task, notify: nextNotify };
}
/**
 * 认领一次通知发送：先落 `inflight` 再发送由调用方保证（WAL 语义）。
 * 只允许 done/failed 任务、且通知处于 none/pending；重复认领/终态后认领抛错。
 */
export function claimNotify(task, attemptId, now) {
    if (!task || typeof task !== 'object')
        throw new BgTaskError('invalid_task', '任务对象无效');
    const id = String(attemptId ?? '').trim();
    if (!id)
        throw new BgTaskError('invalid_attempt_id', 'attemptId 不能为空');
    if (task.status !== 'done' && task.status !== 'failed') {
        throw new BgTaskError('not_terminal', '只有 done/failed 任务可以认领完成通知');
    }
    const prevState = task.notify && typeof task.notify === 'object' ? task.notify.state : 'none';
    if (prevState === 'inflight')
        throw new BgTaskError('notify_inflight', '通知已在途，不能重复认领');
    if (BG_NOTIFY_FINAL.has(prevState))
        throw new BgTaskError('notify_final', `通知状态 ${prevState} 已定局，不能重发`);
    if (prevState !== 'none' && prevState !== 'pending') {
        throw new BgTaskError('illegal_notify_transition', `通知状态 ${prevState} 不能认领`);
    }
    return { ...task, notify: { state: 'inflight', attemptId: id, at: nowMs(now) } };
}
/**
 * 启动加载恢复（at-most-once，不自动重跑）：
 *   · running → failed(error.code='interrupted-restart')；
 *   · queued  → cancelled(error.code='stale-before-restart')；
 *   · notify.state==='inflight' → 'unknown'（可能已发，永不重发）；
 *   · 终态任务不改（除 notify inflight）。
 * 返回 `{ tasks, recovered }`（recovered = 有变更的任务条数；入参数组/对象不改）。
 */
export function recoverOnLoad(tasks, opts = {}) {
    const list = Array.isArray(tasks) ? tasks : [];
    const now = nowMs(opts?.now);
    let recovered = 0;
    const out = list.map((task) => {
        if (!task || typeof task !== 'object')
            return task;
        let next = task;
        let changed = false;
        if (next.status === 'running') {
            next = transition(next, 'restart-interrupt', now);
            changed = true;
        }
        else if (next.status === 'queued') {
            next = transition(next, 'restart-stale', now);
            changed = true;
        }
        if (next.notify && next.notify.state === 'inflight') {
            next = { ...next, notify: { ...next.notify, state: 'unknown' } };
            changed = true;
        }
        if (changed)
            recovered += 1;
        return next;
    });
    return { tasks: out, recovered };
}
/**
 * 终态裁剪：queued/running 永远保留；终态按 `max`（keepTerminalMax）与 `days`
 * （keepTerminalDays）裁掉最老的。返回新数组，保留原顺序。
 */
export function pruneTerminal(tasks, opts = {}) {
    const list = Array.isArray(tasks) ? tasks : [];
    const now = nowMs(opts?.now);
    const maxRaw = Number(opts?.max);
    const max = Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw)) : 200;
    const daysRaw = Number(opts?.days);
    const days = Number.isFinite(daysRaw) && daysRaw >= 0 ? daysRaw : 7;
    const cutoff = now - days * 24 * 3600_000;
    const terminals = [];
    list.forEach((task, idx) => {
        if (task && typeof task === 'object' && BG_TERMINAL.has(task.status)) {
            const time = Number(task.finishedAt ?? task.createdAt ?? 0) || 0;
            terminals.push({ task, idx, time, seq: Number(task.seq) || 0 });
        }
    });
    terminals.sort((a, b) => {
        if (b.time !== a.time)
            return b.time - a.time;
        if (b.seq !== a.seq)
            return b.seq - a.seq;
        return b.idx - a.idx;
    });
    const keep = new Set();
    for (const item of terminals) {
        if (keep.size >= max)
            break;
        if (item.time < cutoff)
            break;
        keep.add(item.idx);
    }
    const out = [];
    list.forEach((task, idx) => {
        if (!task || typeof task !== 'object' || !BG_TERMINAL.has(task.status) || keep.has(idx))
            out.push(task);
    });
    return out;
}
/**
 * 字段白名单视图（面板/工具返回用）：省略 `params`（内部路径/敏感键）、
 * `dedupeKey`（可能含 openid/personKey）、`result.ref`（内部路径）、
 * 原始 prompt/正文/未知字段；`owner` 只留 `peer`（不带 chatId/openid）；
 * `notify` 只留 `state` 与 `at`（不暴露 attemptId 细节）；文本字段全部限长。
 */
export function viewOf(task) {
    if (!task || typeof task !== 'object')
        return null;
    const out = {};
    if (task.id !== undefined)
        out.id = clampText(task.id, 80);
    if (task.kind !== undefined)
        out.kind = clampText(task.kind, 40);
    if (task.label !== undefined)
        out.label = clampText(task.label, BG_LABEL_MAX);
    if (task.status !== undefined)
        out.status = String(task.status);
    for (const k of ['createdAt', 'startedAt', 'finishedAt', 'cancelRequested', 'seq']) {
        if (task[k] !== undefined)
            out[k] = task[k];
    }
    if (task.origin !== undefined)
        out.origin = clampText(task.origin, 20);
    if (task.owner && typeof task.owner === 'object') {
        const owner = {};
        if (task.owner.peer === 'owner' || task.owner.peer === 'local')
            owner.peer = task.owner.peer;
        if (Object.keys(owner).length)
            out.owner = owner;
    }
    if (task.progress && typeof task.progress === 'object') {
        const progress = {
            done: Number(task.progress.done) || 0,
            total: Number(task.progress.total) || 0,
        };
        if (task.progress.text)
            progress.text = clampText(task.progress.text, 80);
        out.progress = progress;
    }
    if (task.result && typeof task.result === 'object') {
        const result = { ok: task.result.ok !== false };
        if (task.result.summary)
            result.summary = clampText(task.result.summary, BG_SUMMARY_MAX);
        out.result = result;
    }
    if (task.error && typeof task.error === 'object') {
        out.error = {
            code: clampText(task.error.code, 40) || 'internal',
            message: clampText(task.error.message, BG_ERROR_MAX),
        };
    }
    if (task.notify && typeof task.notify === 'object') {
        const notify = {
            state: BG_NOTIFY_STATES.includes(task.notify.state) ? task.notify.state : 'none',
        };
        if (task.notify.at !== undefined && Number.isFinite(Number(task.notify.at))) {
            notify.at = Number(task.notify.at);
        }
        out.notify = notify;
    }
    return out;
}
/**
 * 去重键口径（§3.4）：
 *   · `profile-rebuild:<personKey>`
 *   · `gist-impression:<sourceKey>:<day>`
 *   · `mind-refresh:<day>`
 *   · `consolidate:<day>`
 *   · `backup:<day|key>`
 * 缺必要参数 / 未知 kind → 空串（不生成半截键）。
 */
export function dedupeKeyOf(input = {}) {
    const src = input && typeof input === 'object' ? input : {};
    const kind = String(src.kind ?? '').trim();
    if (!BG_KINDS.includes(kind))
        return '';
    const day = clampText(src.day, 32);
    if (kind === 'profile-rebuild') {
        const personKey = clampText(src.personKey ?? src.key, 120);
        return personKey ? `profile-rebuild:${personKey}` : '';
    }
    if (kind === 'gist-impression') {
        const sourceKey = clampText(src.sourceKey ?? src.key, 120);
        return sourceKey && day ? `gist-impression:${sourceKey}:${day}` : '';
    }
    if (kind === 'mind-refresh')
        return day ? `mind-refresh:${day}` : '';
    if (kind === 'consolidate')
        return day ? `consolidate:${day}` : '';
    if (kind === 'backup') {
        const k = clampText(src.key ?? day, 120);
        return k ? `backup:${k}` : '';
    }
    return '';
}
