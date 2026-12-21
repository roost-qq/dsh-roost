/**
 * DSH 后台作业只读镜像桥接（F2 B3b · 206）。
 *
 * 把 DSH `ctx.jobs` 的 `settled` 终态事件镜像进 roost 自己的只读台账
 * (`<dataDir>/background/dsh-jobs.json`)，并复用 U15 回执口径给主人私聊发一次
 * 完成/失败通知。**纯逻辑 + 零 DSH 依赖**：订阅/会话映射/发送由 host 注入，
 * 模块本身可单测。
 *
 * 口径（handoff/182 §2.2）：
 *   · 只收 `type === 'settled'`；`completed→done / failed→failed / killed→cancelled`；
 *     `cause === 'teardown'` 与缺 `job.id`/`job.owner` 的事件一律忽略；
 *   · 只镜终态（v1 不留 running/stopping 行），以 `jobId` 幂等：同 id 重复投递只记一条/只通知一次；
 *   · 记录只存元数据与脱敏摘要（`label≤60`、`detail≤200` 过 `redactText`），
 *     **不存 output 环/result 正文/完整命令**；`chatKey/sessionId` 只落盘、不进视图；
 *   · 通知状态机对齐 U15：`none/pending/inflight/sent/review/skipped/failed/unknown`，
 *     先落 `inflight` 再发送，按 `classifySendResult` 收敛；`failed/unknown` 永不重发；
 *   · 只对 owner 私聊会话（`chatId === ownerId()` 且私聊 preset/kind）发 c2c 回执；
 *     群会话只镜像不发；`notifyOnDone:false` / 无主人 / 限流命中落 `skipped`；
 *   · 启动恢复：只保留终态行、`inflight` 改判 `unknown`、**永不补发/不重跑**；
 *   · 裁剪：终态按 `keepTerminalDays` / `keepTerminalMax` 裁旧。
 */
import nodeFs from 'node:fs';
import { retryFileBusy, writeJsonAtomic } from './atomic.js';
import { redactText } from './redact.js';
import { newAttemptId, classifySendResult } from './delivery-receipt.js';
import { backgroundSettings } from './config.js';
export const DSH_JOBS_VERSION = 1;
/** DSH `JobStatus` 终态 → roost 镜像状态（其余（running/stopping）v1 忽略） */
export const DSH_STATUS_MAP = {
    completed: 'done',
    failed: 'failed',
    killed: 'cancelled',
};
export const DSH_JOB_STATUSES = ['done', 'failed', 'cancelled'];
export const DSH_TERMINAL = new Set(DSH_JOB_STATUSES);
/** 通知状态（与 bg-tasks 的 U15 口径一致） */
export const DSH_NOTIFY_STATES = ['none', 'pending', 'inflight', 'sent', 'review', 'skipped', 'failed', 'unknown'];
export const DSH_NOTIFY_FINAL = new Set(['sent', 'review', 'skipped', 'failed', 'unknown']);
export const DSH_LABEL_MAX = 60;
export const DSH_DETAIL_MAX = 200;
export const DSH_JOB_ID_MAX = 120;
const HOUR_MS = 3600_000;
function clipText(v, max) {
    const s = String(v ?? '').replace(/\s+/g, ' ').trim();
    const a = Array.from(s);
    return a.length <= max ? a.join('') : a.slice(0, max).join('');
}
function nowOf(now) {
    if (typeof now === 'function') {
        const v = Number(now());
        return Number.isFinite(v) ? v : Date.now();
    }
    if (typeof now === 'number' && Number.isFinite(now))
        return now;
    return Date.now();
}
function warnOf(log) {
    return (m) => {
        try {
            if (typeof log === 'function')
                log(m);
            else
                log?.warn?.(m);
        }
        catch { /* 日志失败不影响镜像 */ }
    };
}
function infoOf(log) {
    return (m) => {
        try {
            if (typeof log === 'function')
                return;
            log?.info?.(m);
        }
        catch { /* 同上 */ }
    };
}
function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}
/**
 * 把一条 DSH jobs 事件归一成镜像候选记录（纯函数，不改入参）。
 *
 * 只认 `type==='settled'`；缺 `job.id`/`job.owner`、`cause==='teardown'`、
 * 非终态或未知状态一律返回 `null`。`label`/`detail` 先 `redactText` 再截断；
 * `detail` 缺失时退回 `exit code: <exitCode>`。
 */
export function mapDshEvent(evt) {
    if (!isPlainObject(evt) || evt.type !== 'settled')
        return null;
    const job = isPlainObject(evt.job) ? evt.job : null;
    if (!job)
        return null;
    const jobId = clipText(job.id, DSH_JOB_ID_MAX);
    if (!jobId)
        return null;
    const owner = typeof job.owner === 'string' ? job.owner.trim() : '';
    if (!owner)
        return null;
    const cause = clipText(evt.cause ?? job.cause ?? '', 40);
    if (cause === 'teardown')
        return null;
    const dsStatus = String(job.status ?? '').trim();
    const status = DSH_STATUS_MAP[dsStatus];
    if (!status)
        return null;
    const jobKind = clipText(job.kind ?? '', 40) || 'job';
    const rawLabel = job.label !== undefined && job.label !== null ? String(job.label) : '';
    const label = clipText(redactText(rawLabel), DSH_LABEL_MAX) || jobKind;
    let rawDetail = '';
    if (job.detail !== undefined && job.detail !== null)
        rawDetail = String(job.detail);
    else if (typeof job.exitCode === 'number' && Number.isFinite(job.exitCode))
        rawDetail = `exit code: ${job.exitCode}`;
    const detail = clipText(redactText(rawDetail), DSH_DETAIL_MAX);
    const startedNum = Number(job.startedAt);
    const finishedNum = Number(job.finishedAt);
    const startedAt = Number.isFinite(startedNum) && startedNum > 0 ? Math.floor(startedNum) : 0;
    const finishedAt = Number.isFinite(finishedNum) && finishedNum > 0 ? Math.floor(finishedNum) : 0;
    return {
        jobId,
        jobKind,
        label,
        status,
        dsStatus,
        cause,
        producerReported: evt.producerReported !== false && cause !== 'teardown',
        detail,
        startedAt,
        finishedAt,
        owner,
    };
}
/**
 * 视图白名单（面板 `/background/tasks` 的 `dshJobs.rows`）：
 * 只出 `id/source/kind/label/status/detail/startedAt/finishedAt/notify{state,at}`；
 * **不输出** `chatKey`/`sessionId`/`owner`/`attemptId`/`cause`/output/result 原文。
 */
export function viewOf(rec) {
    if (!isPlainObject(rec))
        return null;
    const labelRaw = rec.label !== undefined && rec.label !== null ? redactText(String(rec.label)) : '';
    const out = {
        id: clipText(rec.jobId ?? rec.id, DSH_JOB_ID_MAX),
        source: 'dsh',
        kind: clipText(rec.jobKind ?? rec.kind, 40) || 'job',
        label: clipText(labelRaw, DSH_LABEL_MAX) || 'job',
        status: DSH_TERMINAL.has(rec.status) ? rec.status : 'failed',
    };
    if (rec.detail !== undefined && rec.detail !== null && String(rec.detail) !== '') {
        out.detail = clipText(redactText(String(rec.detail)), DSH_DETAIL_MAX);
    }
    const startedAt = Number(rec.startedAt);
    if (Number.isFinite(startedAt) && startedAt > 0)
        out.startedAt = startedAt;
    const finishedAt = Number(rec.finishedAt);
    if (Number.isFinite(finishedAt) && finishedAt > 0)
        out.finishedAt = finishedAt;
    const n = isPlainObject(rec.notify) ? rec.notify : {};
    const notify = {
        state: DSH_NOTIFY_STATES.includes(n.state) ? n.state : 'none',
    };
    const at = Number(n.at);
    if (Number.isFinite(at) && at > 0)
        notify.at = at;
    out.notify = notify;
    return out;
}
/**
 * 启动恢复（只保留终态历史、永不补发、不留 running 行）：
 *   · 丢弃非终态/缺 id/非法形状的行；
 *   · 通知 `inflight` → `unknown`（可能已发，永不重发）；
 *   · 通知态非法 → `none`；
 *   · 按 `jobId` 去重（先到先得）；
 *   · 只重建白名单存储字段（旧文件里的未知字段/output/result 等一律不带入）。
 * 返回 `{ jobs, recovered }`（recovered = 被整理/丢弃的行数；入参不改）。
 */
export function recoverOnLoad(records) {
    const list = Array.isArray(records)
        ? records
        : (isPlainObject(records) ? Object.values(records) : []);
    let recovered = 0;
    const seen = new Set();
    const jobs = [];
    for (const raw of list) {
        if (!isPlainObject(raw)) {
            recovered += 1;
            continue;
        }
        const jobId = typeof raw.jobId === 'string' ? raw.jobId.trim().slice(0, DSH_JOB_ID_MAX)
            : (typeof raw.id === 'string' ? raw.id.trim().slice(0, DSH_JOB_ID_MAX) : '');
        if (!jobId) {
            recovered += 1;
            continue;
        }
        if (seen.has(jobId)) {
            recovered += 1;
            continue;
        }
        const status = String(raw.status ?? '');
        if (!DSH_TERMINAL.has(status)) {
            recovered += 1;
            continue;
        }
        seen.add(jobId);
        const rawLabel = raw.label !== undefined && raw.label !== null ? String(raw.label) : '';
        const label = clipText(redactText(rawLabel), DSH_LABEL_MAX) || 'job';
        const rawDetail = raw.detail !== undefined && raw.detail !== null ? String(raw.detail) : '';
        const detail = clipText(redactText(rawDetail), DSH_DETAIL_MAX);
        const n = isPlainObject(raw.notify) ? raw.notify : {};
        let state = DSH_NOTIFY_STATES.includes(n.state) ? n.state : 'none';
        if (n.state === 'inflight') {
            state = 'unknown';
            recovered += 1;
        }
        else if (!DSH_NOTIFY_STATES.includes(n.state))
            recovered += 1;
        const notify = { state };
        if (typeof n.attemptId === 'string' && n.attemptId.trim())
            notify.attemptId = n.attemptId.trim().slice(0, 120);
        const at = Number(n.at);
        if (Number.isFinite(at) && at > 0)
            notify.at = at;
        const startedAt = Number(raw.startedAt);
        const finishedAt = Number(raw.finishedAt);
        const rec = {
            jobId,
            jobKind: clipText(raw.jobKind ?? raw.kind ?? '', 40) || 'job',
            label,
            status,
            dsStatus: clipText(raw.dsStatus ?? '', 20),
            cause: clipText(raw.cause ?? '', 40),
            producerReported: raw.producerReported !== false,
            detail,
            startedAt: Number.isFinite(startedAt) && startedAt > 0 ? Math.floor(startedAt) : 0,
            finishedAt: Number.isFinite(finishedAt) && finishedAt > 0 ? Math.floor(finishedAt) : 0,
            chatKey: typeof raw.chatKey === 'string' ? raw.chatKey.trim().slice(0, 128) : '',
            sessionId: typeof raw.sessionId === 'string' ? raw.sessionId.trim().slice(0, 160) : '',
            notify,
        };
        jobs.push(rec);
    }
    return { jobs, recovered };
}
/**
 * 终态裁剪：只保留终态行，按 `max`（keepTerminalMax）与 `days`（keepTerminalDays）
 * 裁掉最老的（时间取 finishedAt || startedAt）。返回新数组，保留原顺序。
 */
export function pruneTerminal(records, opts = {}) {
    const list = Array.isArray(records) ? records : [];
    const now = nowOf(opts?.now);
    const maxRaw = Number(opts?.max);
    const max = Number.isFinite(maxRaw) ? Math.max(0, Math.floor(maxRaw)) : 200;
    const daysRaw = Number(opts?.days);
    const days = Number.isFinite(daysRaw) && daysRaw >= 0 ? daysRaw : 7;
    const cutoff = now - days * 24 * 3600_000;
    const items = [];
    list.forEach((rec, idx) => {
        if (!isPlainObject(rec) || !DSH_TERMINAL.has(rec.status))
            return;
        const t = Number(rec.finishedAt) || Number(rec.startedAt) || 0;
        items.push({ rec, idx, time: t });
    });
    items.sort((a, b) => {
        if (b.time !== a.time)
            return b.time - a.time;
        return (b.idx - a.idx);
    });
    const keep = new Set();
    for (const item of items) {
        if (keep.size >= max)
            break;
        if (item.time < cutoff)
            break;
        keep.add(item.idx);
    }
    const out = [];
    list.forEach((rec, idx) => {
        if (keep.has(idx))
            out.push(rec);
    });
    return out;
}
/** 通知状态是否已定局（sent/review/skipped/failed/unknown） */
export function isNotifyFinal(state) {
    return DSH_NOTIFY_FINAL.has(state);
}
/**
 * 标记通知状态（不可变式，U15 对齐）：
 *   · none/pending → pending/skipped/failed；
 *   · inflight → sent/review/skipped/failed/unknown；
 *   · 终态（含 unknown）只能同态幂等，改其它态抛 `notify_final`；
 *   · 仅 done/failed 记录可通知（cancelled 不回执；置 skipped 时由调用方用 skip 旁路）。
 */
export function markDshNotify(rec, state, opts = {}) {
    if (!isPlainObject(rec))
        throw new Error('invalid_record');
    const st = String(state ?? '');
    if (!DSH_NOTIFY_STATES.includes(st))
        throw new Error(`invalid_notify_state: ${st || '(empty)'}`);
    if (rec.status !== 'done' && rec.status !== 'failed')
        throw new Error('not_terminal');
    const prev = isPlainObject(rec.notify) ? rec.notify : { state: 'none' };
    const prevState = DSH_NOTIFY_STATES.includes(prev.state) ? prev.state : 'none';
    if (prevState === st)
        return { ...rec, notify: { ...prev, state: st } };
    if (DSH_NOTIFY_FINAL.has(prevState))
        throw new Error(`notify_final: ${prevState} -> ${st}`);
    const allowed = (prevState === 'none' || prevState === 'pending')
        ? ['pending', 'skipped', 'failed'].includes(st)
        : prevState === 'inflight'
            ? ['sent', 'review', 'skipped', 'failed', 'unknown'].includes(st)
            : false;
    if (!allowed)
        throw new Error(`illegal_notify_transition: ${prevState} -> ${st}`);
    const notify = { state: st };
    const rawAttemptId = opts?.attemptId !== undefined ? String(opts.attemptId).trim() : '';
    const attemptId = rawAttemptId || prev.attemptId;
    if (attemptId)
        notify.attemptId = attemptId;
    const atNum = Number(opts?.at);
    const at = opts?.at !== undefined && Number.isFinite(atNum) ? atNum : prev.at;
    if (at !== undefined && Number.isFinite(Number(at)))
        notify.at = Number(at);
    return { ...rec, notify };
}
/**
 * 认领一次通知发送（WAL：先落 inflight 再发）。只允许 done/failed、通知态
 * none/pending；inflight/终态重复认领抛错。
 */
export function claimDshNotify(rec, attemptId, now) {
    if (!isPlainObject(rec))
        throw new Error('invalid_record');
    const id = String(attemptId ?? '').trim();
    if (!id)
        throw new Error('invalid_attempt_id');
    if (rec.status !== 'done' && rec.status !== 'failed')
        throw new Error('not_terminal');
    const prevState = isPlainObject(rec.notify) && DSH_NOTIFY_STATES.includes(rec.notify.state)
        ? rec.notify.state : 'none';
    if (prevState === 'inflight')
        throw new Error('notify_inflight');
    if (DSH_NOTIFY_FINAL.has(prevState))
        throw new Error(`notify_final: ${prevState}`);
    if (prevState !== 'none' && prevState !== 'pending') {
        throw new Error(`illegal_notify_transition: ${prevState}`);
    }
    return { ...rec, notify: { state: 'inflight', attemptId: id, at: nowOf(now) } };
}
/**
 * 回执文本（§2.2.4）：
 *   · done   → `【后台任务】<jobKind> <label> 已完成（<jobId>）`
 *   · failed → `【后台任务】<jobKind> <label> 失败：<detail 首行 80 字>`
 *   · cancelled/其它 → 空串（不回执）；总长受 `maxChars`（notifyMaxChars）限制。
 */
export function receiptTextOf(rec, { maxChars = 180 } = {}) {
    if (!isPlainObject(rec))
        return '';
    if (rec.status !== 'done' && rec.status !== 'failed')
        return '';
    const kind = clipText(rec.jobKind || 'job', 24);
    const label = clipText(rec.label || kind, DSH_LABEL_MAX);
    const id = clipText(rec.jobId || '', 80);
    let text;
    if (rec.status === 'done') {
        text = '【后台任务】' + kind + ' ' + label + ' 已完成（' + id + '）';
    }
    else {
        const msg = clipText(rec.detail || '未知错误', 80);
        text = '【后台任务】' + kind + ' ' + label + ' 失败：' + msg;
    }
    const max = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
        ? Math.max(1, Math.floor(Number(maxChars)))
        : 180;
    const chars = Array.from(text);
    return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
function archiveCorrupt(fs, file, ms, warn) {
    let target = `${file}.corrupt-${ms}`;
    let n = 1;
    while (fs.existsSync(target))
        target = `${file}.corrupt-${ms}-${n++}`;
    try {
        retryFileBusy(() => fs.renameSync(file, target));
        return target;
    }
    catch {
        try {
            fs.copyFileSync(file, target);
            try {
                fs.rmSync(file, { force: true });
            }
            catch { }
            return target;
        }
        catch {
            warn(`DSH 作业镜像台账损坏且归档失败`);
            return '';
        }
    }
}
/**
 * 创建 DSH 作业镜像服务（构造时即 load + recover，不自动写盘）。
 *
 * @param {object} opts
 * @param {string} opts.file 镜像台账路径（必填，host 注入 `<dataDir>/background/dsh-jobs.json`）
 * @param {object} [opts.fs] 注入 fs（单测）
 * @param {Function|number} [opts.now] 时钟
 * @param {Function} [opts.rand] 随机后缀
 * @param {object|Function} [opts.log] 日志（info/warn）
 * @param {Function} [opts.audit] 审计回调
 * @param {Function} [opts.config] 配置读取（返回 cfg 或 background 段）
 * @param {Function} [opts.ownerOf] 主人 id
 * @param {Function} [opts.notify] 发送 `(record, {attemptId, owner, text}) => sendResult`
 * @param {Function} [opts.resolveOwner] sessionId → `{chatKey, preset, kind, sessionId}|null`
 */
export function createDshJobsMirror(opts = {}) {
    if (typeof opts.file !== 'string' || !opts.file.trim()) {
        throw new TypeError('createDshJobsMirror 需要注入 file 路径');
    }
    const file = opts.file;
    const fs = opts.fs && typeof opts.fs === 'object' ? opts.fs : nodeFs;
    const warn = warnOf(opts.log);
    const info = infoOf(opts.log);
    const auditFn = typeof opts.audit === 'function' ? opts.audit : null;
    const ownerOf = typeof opts.ownerOf === 'function' ? opts.ownerOf : () => '';
    const notifyFn = typeof opts.notify === 'function' ? opts.notify : null;
    const resolveOwner = typeof opts.resolveOwner === 'function' ? opts.resolveOwner : () => null;
    const randOf = () => {
        if (typeof opts.rand === 'function') {
            const v = opts.rand();
            if (v !== undefined && v !== null && String(v))
                return String(v);
        }
        return Math.random().toString(36).slice(2, 8);
    };
    const bgCfg = () => {
        const c = typeof opts.config === 'function' ? opts.config() : opts.config;
        if (!isPlainObject(c))
            return backgroundSettings({});
        const raw = 'background' in c ? c.background : c;
        return backgroundSettings(raw);
    };
    let records = [];
    let loaded = false;
    let disposed = false;
    let subscribed = false;
    let loadInfo = { total: 0, recovered: 0, corrupt: false };
    /** 独立滑动小时窗（与 bgRunner 各按同一个 `notifyMaxPerHour` 计数；不在模块间共享） */
    const notifyTimes = [];
    function auditEntry(op, note) {
        if (!auditFn)
            return;
        try {
            auditFn({ op, chatId: 'panel', note });
        }
        catch { /* 旁路 */ }
    }
    function load() {
        if (loaded)
            return loadInfo;
        loaded = true;
        const ms = nowOf(opts.now);
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT') {
                loadInfo = { total: 0, recovered: 0, corrupt: false };
                return loadInfo;
            }
            warn(`DSH 作业镜像台账读取失败（${e?.code || e?.message}），按空表启动`);
            records = [];
            loadInfo = { total: 0, recovered: 0, corrupt: true };
            return loadInfo;
        }
        let parsed = null;
        let unsupportedVersion = '';
        try {
            parsed = JSON.parse(text);
        }
        catch {
            parsed = null;
        }
        if (!isPlainObject(parsed))
            parsed = null;
        else if (Number(parsed.version) !== DSH_JOBS_VERSION) {
            unsupportedVersion = String(parsed.version);
        }
        else if (!isPlainObject(parsed.jobs)) {
            parsed = null;
        }
        if (!parsed || unsupportedVersion) {
            const archived = archiveCorrupt(fs, file, ms, warn);
            warn(unsupportedVersion
                ? `DSH 作业镜像台账版本不支持（version=${unsupportedVersion}），已归档到 ${archived || '(归档失败)'}，按空表启动`
                : `DSH 作业镜像台账损坏，已归档到 ${archived || '(归档失败)'}，按空表启动`);
            records = [];
            loadInfo = {
                total: 0, recovered: 0, corrupt: true,
                ...(unsupportedVersion ? { unsupportedVersion } : {}),
            };
            return loadInfo;
        }
        const rec = recoverOnLoad(Object.values(parsed.jobs));
        records = rec.jobs;
        loadInfo = { total: records.length, recovered: rec.recovered, corrupt: false };
        if (rec.recovered > 0) {
            info(`DSH 作业镜像历史恢复：${records.length} 条终态记录（整理 ${rec.recovered} 条，不补发）`);
        }
        return loadInfo;
    }
    function saveAll() {
        try {
            const jobs = {};
            for (const r of records)
                jobs[r.jobId] = r;
            writeJsonAtomic(file, { version: DSH_JOBS_VERSION, updatedAt: nowOf(opts.now), jobs }, { indent: 2, newline: true });
            return true;
        }
        catch (e) {
            warn(`DSH 作业镜像台账落盘失败：${clipText(e?.message ?? e, 160)}`);
            return false;
        }
    }
    function findIndex(jobId) {
        return records.findIndex((r) => r && r.jobId === jobId);
    }
    async function skipNotify(jobId) {
        const idx = findIndex(jobId);
        if (idx < 0)
            return;
        const rec = records[idx];
        if (isNotifyFinal(rec.notify?.state) || rec.notify?.state === 'inflight')
            return;
        if (rec.status !== 'done' && rec.status !== 'failed') {
            // cancelled：无回执语义，直接标 skipped（不计入通知状态机终态冲突）
            records[idx] = { ...rec, notify: { state: 'skipped', ...(rec.notify?.at ? { at: rec.notify.at } : {}) } };
            saveAll();
            return;
        }
        try {
            records[idx] = markDshNotify(rec, 'skipped', { at: nowOf(opts.now) });
            saveAll();
        }
        catch { /* 已定局不覆盖 */ }
    }
    async function runNotify(jobId, sessionPreset, sessionKind) {
        if (disposed)
            return;
        load();
        const idx = findIndex(jobId);
        if (idx < 0)
            return;
        const rec = records[idx];
        if (rec.status !== 'done' && rec.status !== 'failed')
            return;
        const prevState = DSH_NOTIFY_STATES.includes(rec.notify?.state) ? rec.notify.state : 'none';
        if (DSH_NOTIFY_FINAL.has(prevState) || prevState === 'inflight')
            return;
        const bg = bgCfg();
        const owner = String(ownerOf() || '').trim();
        const isOwnerPrivate = !!owner && rec.chatKey === owner
            && (sessionPreset === 'roost-private' || sessionKind === 'c2c');
        if (bg.notifyOnDone !== true || !owner || !notifyFn || !isOwnerPrivate) {
            await skipNotify(jobId);
            return;
        }
        const at = nowOf(opts.now);
        while (notifyTimes.length && at - notifyTimes[0] >= HOUR_MS)
            notifyTimes.shift();
        if (notifyTimes.length >= Math.max(1, Number(bg.notifyMaxPerHour) || 6)) {
            await skipNotify(jobId);
            return;
        }
        const attemptId = newAttemptId('dsh', owner, rec.finishedAt || at, randOf());
        let claimed;
        try {
            claimed = claimDshNotify(rec, attemptId, at);
        }
        catch (e) {
            warn(`DSH 作业回执认领失败（${rec.jobId}）：${clipText(e?.message ?? e, 120)}`);
            return;
        }
        records[idx] = claimed;
        /** WAL：先落盘 inflight 再发送；落盘失败就不发（at-most-once） */
        if (!saveAll())
            return;
        notifyTimes.push(at);
        const text = receiptTextOf(claimed, { maxChars: bg.notifyMaxChars });
        let raw = null;
        let threw = false;
        try {
            raw = await notifyFn(claimed, { attemptId, owner, text });
        }
        catch {
            threw = true;
            raw = null;
        }
        const cls = threw ? 'unknown' : classifySendResult(raw);
        const mapped = cls === 'dry' ? 'skipped'
            : cls === 'definite' ? 'failed'
                : cls === 'sent' || cls === 'review' || cls === 'unknown' ? cls
                    : 'unknown';
        const curIdx = findIndex(jobId);
        if (curIdx < 0)
            return;
        let after;
        try {
            after = markDshNotify(claimed, mapped, { attemptId, at: nowOf(opts.now) });
        }
        catch {
            after = { ...claimed, notify: { ...claimed.notify, state: mapped } };
        }
        records[curIdx] = after;
        saveAll();
        if (mapped === 'failed' || mapped === 'unknown') {
            auditEntry('bg.dshjob.notify', `id=${claimed.jobId} state=${mapped}`);
        }
    }
    /**
     * 吃进一条 DSH jobs 事件：只收 settled 终态、只认 roost 会话（private/social）、
     * 按 jobId 幂等；写镜像 + 审计 + 触发回执（只有 done/failed 且 owner 私聊会发）。
     * 返回 `{ accepted, duplicate?, reason?, view? }`，任何丢弃都不抛。
     */
    async function ingest(evt) {
        if (disposed)
            return { accepted: false, reason: 'disposed' };
        load();
        const bg = bgCfg();
        if (bg.dshJobs !== true)
            return { accepted: false, reason: 'disabled' };
        const mapped = mapDshEvent(evt);
        if (!mapped)
            return { accepted: false, reason: 'ignored' };
        let ownerInfo = null;
        try {
            ownerInfo = resolveOwner(mapped.owner);
        }
        catch {
            ownerInfo = null;
        }
        if (!isPlainObject(ownerInfo))
            return { accepted: false, reason: 'foreign-session' };
        const preset = String(ownerInfo.preset ?? '');
        if (preset !== 'roost-private' && preset !== 'roost-social') {
            return { accepted: false, reason: 'foreign-session' };
        }
        const chatKey = String(ownerInfo.chatKey ?? '').trim();
        if (!chatKey)
            return { accepted: false, reason: 'foreign-session' };
        if (findIndex(mapped.jobId) >= 0)
            return { accepted: false, duplicate: true, reason: 'duplicate' };
        const at = nowOf(opts.now);
        const record = {
            jobId: mapped.jobId,
            jobKind: mapped.jobKind,
            label: mapped.label,
            status: mapped.status,
            dsStatus: mapped.dsStatus,
            cause: mapped.cause,
            producerReported: mapped.producerReported,
            detail: mapped.detail,
            startedAt: mapped.startedAt || at,
            finishedAt: mapped.finishedAt || at,
            chatKey,
            sessionId: mapped.owner,
            notify: { state: 'none' },
        };
        records.push(record);
        records = pruneTerminal(records, { now: at, days: bg.keepTerminalDays, max: bg.keepTerminalMax });
        saveAll();
        auditEntry('bg.dshjob.settled', `id=${record.jobId} kind=${record.jobKind} status=${record.status} origin=model`);
        if (record.status === 'cancelled') {
            await skipNotify(record.jobId);
        }
        else {
            await runNotify(record.jobId, preset, String(ownerInfo.kind ?? ''));
        }
        const cur = records[findIndex(record.jobId)];
        return { accepted: true, duplicate: false, view: viewOf(cur || record) };
    }
    /** 只读列表（视图白名单）：按 finishedAt/startedAt 新→旧，默认 50、上限 200 */
    function snapshot(snapOpts = {}) {
        load();
        const status = String(snapOpts.status ?? '').trim();
        const filtered = status ? records.filter((r) => r.status === status) : records.slice();
        const sorted = filtered.slice().sort((a, b) => {
            const df = (Number(b.finishedAt) || 0) - (Number(a.finishedAt) || 0);
            if (df !== 0)
                return df;
            return (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0);
        });
        let limit = 50;
        if (snapOpts.limit !== undefined && snapOpts.limit !== null && Number.isFinite(Number(snapOpts.limit))) {
            limit = Math.min(200, Math.max(1, Math.floor(Number(snapOpts.limit))));
        }
        return {
            rows: sorted.slice(0, limit).map(viewOf),
            total: records.length,
        };
    }
    function view(jobId) {
        load();
        const idx = findIndex(String(jobId ?? ''));
        return idx >= 0 ? viewOf(records[idx]) : null;
    }
    function recordsSnapshot() {
        load();
        return records.map((r) => ({ ...r, notify: { ...r.notify } }));
    }
    function dispose() {
        disposed = true;
        notifyTimes.length = 0;
    }
    function setSubscribed(v) {
        subscribed = v === true;
    }
    load();
    return {
        ingest,
        snapshot,
        view,
        records: recordsSnapshot,
        dispose,
        setSubscribed,
        get subscribed() { return subscribed; },
        get disposed() { return disposed; },
    };
}
