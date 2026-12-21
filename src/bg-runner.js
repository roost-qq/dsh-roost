/**
 * 后台任务运行器（F2 B1）。
 *
 * 把 B0 的纯逻辑台账（`bg-tasks.ts`）与落盘（`bg-store.ts`）接成可执行的单队列：
 *   · 五态机（queued→running→done|failed|cancelled，终态不可逆）；
 *   · 并发上限 `background.maxConcurrent`（默认 1：共享 `consolidate` 会话，
 *     并发 >1 会撞 `turns.run` 的会话锁并重复记账）；
 *   · 队列上限 `background.queueMax` 与 `dedupeKey` 去重（走 `createTask` 口径）；
 *   · 超时（`timeoutSec`）+ 取消（`cancelGraceSec`），AbortController 传给执行器；
 *   · 启动 `recoverOnLoad`（由 `bg-store.load()` 执行）：遗留 running→failed、
 *     queued→cancelled，**不自动重跑**、不重发在途通知；
 *   · 完成回执复用 U15（`delivery-receipt.ts`）：先落盘 `inflight` 再调用
 *     `notify`，按 `classifySendResult` 落终态（`unknown` 永不重发）；
 *     `background.notifyTimer`（默认 `'failures'`）只对 `origin:'timer'` 生效；
 *   · 隐私：台账只存标量元数据与脱敏摘要；审计只记 id/kind/status/时间/
 *     耗时/错误码，不记 prompt、正文、模型输出。
 *
 * 可注入 `store/file/fs/now/rand/timers/exec/notify/ownerOf/audit/log` 便于单测；
 * 零第三方依赖。
 */
import { createBgStore } from './bg-store.js';
import { createTimers } from './timers.js';
import { redactText } from './redact.js';
import { backgroundSettings } from './config.js';
import { newAttemptId, classifySendResult } from './delivery-receipt.js';
import { BG_ACTIVE, BG_TERMINAL, BgTaskError, createTask, transition, cancelTask, claimNotify, markNotify, viewOf, dedupeKeyOf, isNotifyFinal, } from './bg-tasks.js';
const HOUR_MS = 3600_000;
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
        catch { /* 日志失败不影响运行器 */ }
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
function clipText(v, max) {
    const a = Array.from(String(v ?? '').replace(/\s+/g, ' ').trim());
    return a.length <= max ? a.join('') : a.slice(0, max).join('');
}
/**
 * 回执文本（§3.5）：只含任务标签、id、脱敏摘要/错误首行；不引用用户原文与模型全文。
 * `maxChars` 默认 180（`background.notifyMaxChars`）。
 */
export function receiptTextOf(task, { maxChars = 180 } = {}) {
    const label = clipText(task?.label || task?.kind || '后台任务', 60);
    const id = String(task?.id || '').slice(0, 80);
    let text;
    if (task?.status === 'done') {
        const sum = clipText(task?.result?.summary || '', 360);
        text = '【后台任务】' + label + ' 已完成（' + id + '）' + (sum ? ' · ' + sum : '');
    }
    else {
        const msg = clipText(task?.error?.message || '未知错误', 80);
        text = '【后台任务】' + label + ' 失败：' + msg;
    }
    const max = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
        ? Math.max(1, Math.floor(Number(maxChars)))
        : 180;
    const chars = Array.from(text);
    return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}
/** 可执行错误 → 台账 error（code 白名单回落 internal；message 脱敏后由 transition 截断） */
function normalizeFailure(err, fallbackCode) {
    const src = err && typeof err === 'object' ? err : { message: err };
    const rawCode = String(src.code ?? '').trim();
    const allowed = ['timeout', 'model', 'aborted', 'internal'];
    let code = allowed.includes(rawCode) ? rawCode : '';
    if (!code) {
        const name = String(src.name ?? '');
        if (name === 'AbortError' || /abort/i.test(String(src.message ?? '')))
            code = 'aborted';
        else if (name === 'ModelUnavailable' || /model/i.test(rawCode))
            code = 'model';
        else
            code = fallbackCode || 'internal';
    }
    const message = redactText(String(src.message ?? src ?? '后台任务失败'));
    return { code, message };
}
function normalizeSuccess(res) {
    if (typeof res === 'string')
        return { ok: true, summary: res };
    if (!res || typeof res !== 'object')
        return { ok: true };
    const out = { ok: res.ok !== false };
    if (res.summary !== undefined && res.summary !== null)
        out.summary = redactText(String(res.summary));
    if (res.ref !== undefined && res.ref !== null)
        out.ref = String(res.ref);
    return out;
}
/**
 * 创建后台任务运行器（构造时即完成 load + recoverOnLoad，不自动重跑）。
 *
 * @param {object} opts
 * @param {object} [opts.store] 注入 bg-store 实例（默认用 file 新建）
 * @param {string} [opts.file] 台账文件路径（store 缺省时必填）
 * @param {object} [opts.fs] 注入 fs（传给 createBgStore，便于单测）
 * @param {Function|object} [opts.config] 配置读取器：返回完整 cfg 或 background 段
 * @param {Function|string} [opts.rand] 随机后缀来源
 * @param {Function} [opts.now] 时钟（毫秒）
 * @param {object} [opts.timers] 注入定时器登记表（默认 createTimers）
 * @param {Function} [opts.exec] 默认执行器 `(task, { signal, progress }) => result`
 * @param {Function} [opts.notify] 回执发送 `(task, { attemptId, owner, text }) => sendResult`
 * @param {Function} [opts.ownerOf] 主人 id 解析
 * @param {Function} [opts.audit] 审计回调（`audit.ts` 同签名的子集）
 * @param {object|Function} [opts.log] 日志
 */
export function createBgRunner(opts = {}) {
    const now = () => nowOf(opts.now);
    const warn = warnOf(opts.log);
    const info = infoOf(opts.log);
    const randOf = () => {
        if (typeof opts.rand === 'function') {
            const v = opts.rand();
            return String(v ?? '');
        }
        if (typeof opts.rand === 'string' && opts.rand)
            return opts.rand;
        return Math.random().toString(36).slice(2, 8);
    };
    const timers = opts.timers && typeof opts.timers.after === 'function' && typeof opts.timers.clearAll === 'function'
        ? opts.timers
        : createTimers({ log: { warn } });
    const store = opts.store || createBgStore({
        file: opts.file,
        fs: opts.fs,
        now: () => now(),
        log: { warn },
    });
    const exec = typeof opts.exec === 'function' ? opts.exec : null;
    const notifyFn = typeof opts.notify === 'function' ? opts.notify : null;
    const ownerOf = typeof opts.ownerOf === 'function' ? opts.ownerOf : () => '';
    const auditFn = typeof opts.audit === 'function' ? opts.audit : null;
    let tasks = [];
    let booted = false;
    let stopped = false;
    let bootInfo = null;
    /** 每个运行中任务的控制器/状态（不落盘） */
    const controllers = new Map();
    /** 每个任务的一次性执行闭包（内存态；重启不重跑，所以不需要持久化） */
    const runners = new Map();
    /** 回执限流滑动窗（毫秒时间戳） */
    const notifyTimes = [];
    function auditEntry(op, note) {
        if (!auditFn)
            return;
        try {
            auditFn({ op, chatId: 'panel', note });
        }
        catch { /* 审计旁路失败不影响任务 */ }
    }
    function rawConfig() {
        const c = typeof opts.config === 'function' ? opts.config() : opts.config;
        if (!c || typeof c !== 'object')
            return {};
        if ('background' in c)
            return c.background || {};
        if ('enabled' in c || 'maxConcurrent' in c || 'queueMax' in c || 'kinds' in c)
            return c;
        return {};
    }
    function cfg() {
        return backgroundSettings(rawConfig());
    }
    function saveAll() {
        try {
            store.save(tasks);
            return true;
        }
        catch (e) {
            warn(`后台任务台账落盘失败：${clipText(e?.message ?? e, 160)}`);
            return false;
        }
    }
    function findTask(id) {
        return tasks.find((t) => t && t.id === id) || null;
    }
    function replaceTask(next) {
        const idx = tasks.findIndex((t) => t && t.id === next.id);
        if (idx >= 0)
            tasks[idx] = next;
        else
            tasks.push(next);
        return next;
    }
    function boot() {
        if (booted)
            return bootInfo;
        booted = true;
        const r = store.load();
        tasks = Array.isArray(r?.tasks) ? r.tasks : [];
        if (r?.corrupt)
            warn('后台任务台账损坏，已按归档/空台账恢复（不重跑遗留任务）');
        if (r?.recovered > 0) {
            saveAll();
            auditEntry('bg.task.recover', `recovered=${Number(r.recovered) || 0}`);
            info(`后台任务启动恢复：${r.recovered} 条遗留任务已按契约收尾（不重跑）`);
        }
        bootInfo = {
            tasks: tasks.length,
            recovered: Number(r?.recovered) || 0,
            corrupt: Boolean(r?.corrupt),
        };
        return bootInfo;
    }
    /** 启动（幂等）：完成 load + recoverOnLoad；返回 `{ tasks, recovered, corrupt }` */
    function start() {
        return boot();
    }
    function startTask(task) {
        const bg = cfg();
        let next;
        try {
            next = transition(task, 'start', now());
        }
        catch (e) {
            warn(`后台任务启动迁移失败（${task?.id}）：${clipText(e?.message ?? e, 120)}`);
            return;
        }
        replaceTask(next);
        saveAll();
        const ac = new AbortController();
        const handle = {
            ac,
            timedOut: false,
            cancelRequested: false,
            timeoutFired: false,
        };
        controllers.set(next.id, handle);
        const timeoutSec = Math.max(1, Number(bg.timeoutSec) || 600);
        const cancelGraceSec = Math.max(0, Number(bg.cancelGraceSec) || 15);
        timers.after(() => onTimeout(next.id), timeoutSec * 1000, `bg-timeout:${next.id}`);
        const progress = (p) => {
            const cur = findTask(next.id);
            if (!cur || cur.status !== 'running')
                return;
            const done = Number(p?.done);
            const total = Number(p?.total);
            const prog = {
                done: Number.isFinite(done) ? Math.max(0, done) : 0,
                total: Number.isFinite(total) ? Math.max(0, total) : 0,
            };
            const text = clipText(p?.text ?? '', 80);
            if (text)
                prog.text = text;
            replaceTask({ ...cur, progress: prog });
        };
        const runFn = runners.get(next.id) || exec;
        Promise.resolve()
            .then(() => {
            if (stopped)
                return undefined;
            if (typeof runFn !== 'function') {
                throw new BgTaskError('missing_executor', '没有可用的后台任务执行器');
            }
            return runFn({ ...next }, { signal: ac.signal, progress, taskId: next.id, kind: next.kind });
        })
            .then((res) => settleDone(next.id, res))
            .catch((err) => settleFail(next.id, err));
        schedule();
    }
    function onTimeout(id) {
        const handle = controllers.get(id);
        const cur = findTask(id);
        if (!handle || !cur || cur.status !== 'running' || handle.timeoutFired)
            return;
        handle.timeoutFired = true;
        handle.timedOut = true;
        try {
            acAbort(handle.ac, 'timeout');
        }
        catch { }
        const bg = cfg();
        const graceSec = Math.max(0, Number(bg.cancelGraceSec) || 15);
        timers.after(() => {
            const still = findTask(id);
            if (!still || still.status !== 'running')
                return;
            if (controllers.get(id) !== handle)
                return;
            finalizeFailure(id, { code: 'timeout', message: '任务超时且未在宽限期内结束' });
        }, graceSec * 1000, `bg-timeout-grace:${id}`);
    }
    function onCancelGrace(id) {
        const handle = controllers.get(id);
        const cur = findTask(id);
        if (!handle || !cur || cur.status !== 'running' || cur.cancelRequested !== true)
            return;
        if (controllers.get(id) !== handle)
            return;
        finalizeFailure(id, { code: 'cancel-timeout', message: '取消超时，任务可能仍在运行' }, { notify: false });
    }
    function acAbort(ac, reason) {
        const err = new Error(reason === 'timeout' ? '任务超时' : '任务已取消');
        err.name = 'AbortError';
        err.code = reason === 'timeout' ? 'timeout' : 'aborted';
        try {
            ac.abort(err);
        }
        catch {
            ac.abort();
        }
    }
    function cleanupController(id) {
        controllers.delete(id);
        runners.delete(id);
    }
    function updateTask(next, { persist = true } = {}) {
        replaceTask(next);
        if (persist)
            saveAll();
        return next;
    }
    function finalizeFailure(id, error, { notify = true } = {}) {
        const cur = findTask(id);
        if (!cur || cur.status !== 'running')
            return;
        let next;
        try {
            next = transition(cur, 'fail', now(), { error });
        }
        catch (e) {
            warn(`后台任务失败迁移异常（${id}）：${clipText(e?.message ?? e, 120)}`);
            cleanupController(id);
            return;
        }
        cleanupController(id);
        updateTask(next);
        auditEntry('bg.task.finish', `id=${next.id} status=failed code=${next.error?.code || 'internal'}`);
        schedule();
        if (notify)
            void runNotify(next);
        else
            void markNotifySkipped(next);
    }
    function finalizeCancelled(id) {
        const cur = findTask(id);
        if (!cur || cur.status !== 'running')
            return;
        let next;
        try {
            next = transition(cur, 'cancel', now());
        }
        catch (e) {
            warn(`后台任务取消迁移异常（${id}）：${clipText(e?.message ?? e, 120)}`);
            cleanupController(id);
            return;
        }
        cleanupController(id);
        updateTask(next);
        auditEntry('bg.task.finish', `id=${next.id} status=cancelled`);
        schedule();
    }
    async function markNotifySkipped(task) {
        const cur = findTask(task?.id);
        if (!cur || (cur.status !== 'done' && cur.status !== 'failed'))
            return;
        if (cur.notify && isNotifyFinal(cur.notify.state))
            return;
        try {
            const next = markNotify(cur, 'skipped', { at: now() });
            updateTask(next);
        }
        catch { /* 状态已定局则不覆盖 */ }
    }
    function settleDone(id, result) {
        if (stopped)
            return;
        const cur = findTask(id);
        const handle = controllers.get(id);
        if (!cur || cur.status !== 'running' || !handle)
            return;
        if (handle.cancelRequested === true || cur.cancelRequested === true) {
            finalizeCancelled(id);
            return;
        }
        if (handle.timedOut) {
            finalizeFailure(id, { code: 'timeout', message: '任务超时，已中止' });
            return;
        }
        const norm = normalizeSuccess(result);
        if (norm.ok === false) {
            finalizeFailure(id, norm.error || { code: 'internal', message: norm.message || result?.message || '任务失败' });
            return;
        }
        const bg = cfg();
        const maxSummary = Math.max(40, (Number(bg.notifyMaxChars) || 180) * 2);
        let next;
        try {
            next = transition(cur, 'done', now(), {
                result: { ok: true, summary: norm.summary, ref: norm.ref },
                maxSummary,
            });
        }
        catch (e) {
            warn(`后台任务完成迁移异常（${id}）：${clipText(e?.message ?? e, 120)}`);
            cleanupController(id);
            return;
        }
        cleanupController(id);
        updateTask(next);
        schedule();
        void runNotify(next);
    }
    function settleFail(id, err) {
        if (stopped)
            return;
        const cur = findTask(id);
        const handle = controllers.get(id);
        if (!cur || cur.status !== 'running' || !handle)
            return;
        if (cur.cancelRequested === true || handle.cancelRequested === true) {
            finalizeCancelled(id);
            return;
        }
        if (handle.timedOut) {
            finalizeFailure(id, { code: 'timeout', message: '任务超时，已中止' });
            return;
        }
        const failure = normalizeFailure(err, 'internal');
        finalizeFailure(id, failure);
    }
    async function runNotify(task) {
        const cur = findTask(task?.id);
        if (!cur || (cur.status !== 'done' && cur.status !== 'failed'))
            return;
        if (cur.error?.code === 'cancel-timeout') {
            await markNotifySkipped(cur);
            return;
        }
        if (cur.notify && isNotifyFinal(cur.notify.state))
            return;
        if (cur.notify?.state === 'inflight')
            return;
        const bg = cfg();
        const owner = String(ownerOf() || '').trim();
        if (bg.notifyOnDone !== true || !owner || !notifyFn) {
            await markNotifySkipped(cur);
            return;
        }
        /**
         * 195：定时任务（`origin:'timer'`）按 `background.notifyTimer` 静音：
         * `'failures'`（默认）仅跳过 done、失败仍走原路径；`'all'` 全发（等同旧行为）；
         * `'none'` done/failed 都跳过。手动/面板等非 timer origin 完全不受影响。
         * 放在 notifyOnDone/owner/notifyFn 之后、限流与认领之前：跳过不占通知频次、不写 inflight。
         */
        const timerPolicy = bg.notifyTimer === 'all' || bg.notifyTimer === 'none' ? bg.notifyTimer : 'failures';
        if (cur.origin === 'timer' && (timerPolicy === 'none' || (timerPolicy === 'failures' && cur.status === 'done'))) {
            await markNotifySkipped(cur);
            return;
        }
        const at = now();
        while (notifyTimes.length && at - notifyTimes[0] >= HOUR_MS)
            notifyTimes.shift();
        if (notifyTimes.length >= Math.max(1, Number(bg.notifyMaxPerHour) || 6)) {
            await markNotifySkipped(cur);
            return;
        }
        const attemptId = newAttemptId('bg', owner, cur.finishedAt || at, randOf());
        let claimed;
        try {
            claimed = claimNotify(cur, attemptId, at);
        }
        catch (e) {
            warn(`后台任务通知认领失败（${cur.id}）：${clipText(e?.message ?? e, 120)}`);
            return;
        }
        replaceTask(claimed);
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
        let after;
        try {
            after = markNotify(claimed, mapped, { attemptId, at: now() });
        }
        catch {
            after = { ...claimed, notify: { ...claimed.notify, state: mapped } };
        }
        updateTask(after);
        if (mapped === 'failed' || mapped === 'unknown') {
            auditEntry('bg.task.notify', `id=${claimed.id} state=${mapped}`);
        }
    }
    function schedule() {
        if (stopped)
            return;
        const bg = cfg();
        if (bg.enabled !== true)
            return;
        const max = Math.max(1, Math.min(4, Number(bg.maxConcurrent) || 1));
        let running = tasks.filter((t) => t && t.status === 'running').length;
        while (running < max) {
            const next = tasks
                .filter((t) => t && t.status === 'queued')
                .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))[0];
            if (!next)
                break;
            startTask(next);
            running += 1;
        }
    }
    /**
     * 入队一条后台任务（enabled=false 时抛 `disabled`；kind/队列/去重走 B0 口径）。
     * @returns {{ task: any, deduped: boolean }}
     */
    function submit(input = {}) {
        if (stopped)
            throw new BgTaskError('runner_stopped', '后台任务运行器已停止');
        const bg = cfg();
        if (bg.enabled !== true)
            throw new BgTaskError('disabled', '后台任务未开启');
        boot();
        const kind = String(input.kind ?? '').trim();
        let dedupeKey = input.dedupeKey;
        if (dedupeKey === undefined && input.dedupe && typeof input.dedupe === 'object') {
            dedupeKey = dedupeKeyOf({ kind, ...input.dedupe });
        }
        const created = createTask({
            now: now(),
            kind,
            label: input.label,
            origin: input.origin ?? 'panel',
            owner: input.owner,
            dedupeKey,
            params: input.params,
            kinds: bg.kinds,
            tasks,
            queueMax: bg.queueMax,
            id: input.id,
            rand: randOf(),
        });
        if (created.deduped) {
            const hit = findTask(created.id) || created;
            return { task: hit, deduped: true };
        }
        tasks.push(created);
        if (typeof input.run === 'function')
            runners.set(created.id, input.run);
        saveAll();
        auditEntry('bg.task.create', `kind=${created.kind} origin=${created.origin} id=${created.id}`);
        schedule();
        const cur = findTask(created.id) || created;
        return { task: cur, deduped: false };
    }
    /**
     * 取消任务：queued 立即 cancelled；running 只标 cancelRequested 并 abort，
     * 等生产方确认（→cancelled）或超过 cancelGraceSec（→failed/cancel-timeout）。
     */
    function cancel(id) {
        const cur = findTask(String(id ?? ''));
        if (!cur)
            return null;
        if (BG_TERMINAL.has(cur.status))
            return { task: viewOf(cur), changed: false };
        const bg = cfg();
        const next = cancelTask(cur, now());
        updateTask(next);
        auditEntry('bg.task.cancel', `id=${next.id} ok=true`);
        if (next.status === 'cancelled') {
            /** 排队中取消立即落终态：补记 bg.task.finish（§3.8：失败/取消都要留痕） */
            auditEntry('bg.task.finish', `id=${next.id} status=cancelled`);
            schedule();
            return { task: viewOf(next), changed: true };
        }
        const handle = controllers.get(next.id);
        if (handle && !handle.cancelRequested) {
            handle.cancelRequested = true;
            try {
                acAbort(handle.ac, 'cancel');
            }
            catch { }
            const graceSec = Math.max(0, Number(bg.cancelGraceSec) || 15);
            timers.after(() => onCancelGrace(next.id), graceSec * 1000, `bg-cancel-grace:${next.id}`);
        }
        return { task: viewOf(next), changed: true };
    }
    /**
     * 215 权限/配置复核：按当前 `backgroundSettings(cfg)` 检查 active 任务。
     * `background.enabled !== true` 或 `task.kind` 不在 `enabledKinds` 里 → 不允许：
     * queued 走既有取消路径落 cancelled（附 error.message），running 走既有取消
     * 机制（cancelRequested + abort + 宽限定时器）；仍允许的不动；幂等。
     */
    function recheck(reason = 'config') {
        const summary = {
            checked: 0,
            cancelled: [],
            cancelling: [],
            reasons: {},
        };
        if (stopped)
            return summary;
        const trigger = clipText(reason, 40) || 'config';
        const bg = cfg();
        const kinds = Array.isArray(bg.kinds) ? bg.kinds : [];
        for (const t of tasks.slice()) {
            if (!t || !BG_ACTIVE.has(t.status))
                continue;
            summary.checked += 1;
            let why = '';
            if (bg.enabled !== true)
                why = 'background_disabled';
            else if (!kinds.includes(String(t.kind ?? '')))
                why = 'kind_disabled';
            if (!why)
                continue;
            if (t.status === 'running' && t.cancelRequested === true)
                continue;
            const id = String(t.id);
            const msg = `权限或配置已变更（${why === 'background_disabled' ? '后台任务已关闭' : '任务类型已停用'}）`;
            const r = cancel(id);
            const cur = findTask(id);
            if (!r || !r.changed || !cur)
                continue;
            if (t.status === 'queued' && cur.status === 'cancelled') {
                updateTask({ ...cur, error: { code: 'aborted', message: msg } });
                auditEntry('bg.task.recheck', `id=${id} status=cancelled reason=${why} trigger=${trigger}`);
                summary.cancelled.push(id);
                summary.reasons[id] = why;
            }
            else if (t.status === 'running' && cur.status === 'running' && cur.cancelRequested === true) {
                updateTask({ ...cur, error: { code: 'aborted', message: msg } });
                auditEntry('bg.task.recheck', `id=${id} status=running reason=${why} trigger=${trigger}`);
                summary.cancelling.push(id);
                summary.reasons[id] = why;
            }
        }
        return summary;
    }
    /** 列表快照（只读白名单视图）：按 seq 新→旧，默认最近 50 条、上限 200 */
    function snapshot(opts2 = {}) {
        const status = String(opts2.status ?? '').trim();
        const filtered = status
            ? tasks.filter((t) => t && t.status === status)
            : tasks.slice();
        const sorted = filtered.slice().sort((a, b) => {
            const ds = (Number(b.seq) || 0) - (Number(a.seq) || 0);
            if (ds !== 0)
                return ds;
            return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
        });
        let limit = 50;
        if (opts2.limit !== undefined && opts2.limit !== null && Number.isFinite(Number(opts2.limit))) {
            limit = Math.min(200, Math.max(1, Math.floor(Number(opts2.limit))));
        }
        return {
            tasks: sorted.slice(0, limit).map((t) => viewOf(t)),
            total: tasks.length,
            matched: sorted.length,
            active: tasks.filter((t) => t && BG_ACTIVE.has(t.status)).length,
            running: tasks.filter((t) => t && t.status === 'running').length,
            queued: tasks.filter((t) => t && t.status === 'queued').length,
        };
    }
    /** 单条视图（字段白名单，同 `viewOf`）；不存在返回 null */
    function view(id) {
        const t = findTask(String(id ?? ''));
        return t ? viewOf(t) : null;
    }
    /** 停止运行器：abort 在途任务并清掉自己登记的定时器（不写终态，重启按恢复语义收尾） */
    function clear() {
        stopped = true;
        for (const [, handle] of controllers) {
            try {
                acAbort(handle.ac, 'cancel');
            }
            catch { }
        }
        controllers.clear();
        runners.clear();
        try {
            timers.clearAll();
        }
        catch { }
        notifyTimes.length = 0;
    }
    boot();
    return {
        start,
        submit,
        cancel,
        recheck,
        snapshot,
        view,
        clear,
        stop: clear,
        config: cfg,
    };
}
