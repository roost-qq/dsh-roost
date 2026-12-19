/**
 * 扩展资源作用域（任务 190 / U68 P1）
 * ============================================================
 *
 * 给每个扩展实例（`extId` + 递增 `gen`）一份**可回收的资源作用域**：
 * 计时器、HTTP 请求、订阅等由扩展显式登记的资源，在停用 / 卸载 / 重载 /
 * 宿主 teardown 时统一释放。重复 `dispose()` 幂等，释放期间新登记失败关闭。
 *
 * ## 边界（别把它当沙箱）
 *
 * inprocess 扩展/脚本仍然跑在宿主进程里，能直接拿到 `process` / `fs` /
 * 全局 `setTimeout`。本模块只做「**受邀登记**的资源回收 + 显式作用域 API」，
 * 不扫描、不劫持全局计时器，也不提供隔离（真隔离见 worker 形态）。
 * `scope` 是运行期宿主能力，不新增扩展权限、不改安装确认书。
 *
 * ## 不做的事（P2）
 *
 * · `tempPath` 临时目录（`ext-tmp/<extId>/<gen>/`）与 `process` 子进程宽限强杀；
 * · 诊断路由 `GET /extensions/resources` 与面板展示。
 * 这里不伪造无句柄的实现，只保留 `snapshot()` 供宿主/测试诊断。
 *
 * ## 生命周期门禁
 *
 * 本模块不新起裸 `setInterval`：`interval()` 的句柄登记进作用域并带
 * `timer-ok` 说明；其余等待用一次性 `setTimeout` 并在 finally/回调里清理。
 */
export const DEFAULT_SCOPE_CONFIG = Object.freeze({
    enabled: true,
    killGraceMs: 2000,
    disposeTimeoutMs: 1500,
    httpDefaultTimeoutMs: 30_000,
    keepTempOnUninstall: false,
});
const KINDS = new Set([
    'timer', 'interval', 'http', 'media', 'temp', 'process', 'subscription', 'other',
]);
function kindOf(v) {
    return KINDS.has(v) ? v : 'other';
}
function boolOf(v, dflt) {
    if (typeof v === 'boolean')
        return v;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (s === 'true' || s === '1' || s === 'on')
            return true;
        if (s === 'false' || s === '0' || s === 'off')
            return false;
        return dflt;
    }
    if (typeof v === 'number')
        return v !== 0;
    return dflt;
}
function numOf(v, dflt, lo, hi) {
    if (v === null || v === undefined || typeof v === 'boolean')
        return dflt;
    if (typeof v === 'string' && !v.trim())
        return dflt;
    const n = Number(v);
    if (!Number.isFinite(n))
        return dflt;
    return Math.min(hi, Math.max(lo, Math.round(n)));
}
/** 归一化 `extensions.resourceScope` 段（与 config.ts 的 normalizeResourceScope 同口径）。 */
export function scopeCfgOf(raw) {
    const box = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
        enabled: boolOf(box.enabled, true),
        killGraceMs: numOf(box.killGraceMs, 2000, 0, 60_000),
        disposeTimeoutMs: numOf(box.disposeTimeoutMs, 1500, 10, 60_000),
        httpDefaultTimeoutMs: numOf(box.httpDefaultTimeoutMs, 30_000, 10, 600_000),
        keepTempOnUninstall: boolOf(box.keepTempOnUninstall, false),
    };
}
function warnOf(log) {
    if (typeof log === 'function')
        return (m) => { try {
            log(m);
        }
        catch { /* 旁路 */ } };
    if (log && typeof log.warn === 'function')
        return (m) => { try {
            log.warn(m);
        }
        catch { /* 旁路 */ } };
    return () => { };
}
function disposedError(label) {
    const err = new Error(`资源作用域已释放（E_SCOPE_DISPOSED）：${label}`);
    err.code = 'E_SCOPE_DISPOSED';
    return err;
}
function makeScope(extId, gen, cfg, hooks) {
    const controller = new AbortController();
    const entries = [];
    let state = 'active';
    let created = 0;
    let disposed = 0;
    const byKind = {};
    let disposePromise = null;
    const warn = hooks.warn;
    const removeEntry = (rec) => {
        const i = entries.indexOf(rec);
        if (i >= 0)
            entries.splice(i, 1);
    };
    const track = (kind, handle, disposeFn, label = '') => {
        const k = kindOf(kind);
        const fn = typeof disposeFn === 'function' ? disposeFn : () => { };
        if (state !== 'active') {
            /** 失败关闭：释放后新登记的资源当场释放，不进入账本 */
            try {
                const r = fn(handle);
                if (r && typeof r.then === 'function')
                    r.catch?.(() => { });
            }
            catch (e) {
                warn(`[ext-scope] ${extId} 释放后登记资源已立即释放（${label || k}）：${e?.message ?? e}`);
            }
            return () => { };
        }
        const rec = { kind: k, handle, disposeFn: fn, label: String(label ?? ''), released: false };
        entries.push(rec);
        created += 1;
        byKind[k] = (byKind[k] ?? 0) + 1;
        return () => {
            if (rec.released)
                return;
            rec.released = true;
            removeEntry(rec);
            byKind[rec.kind] = Math.max(0, (byKind[rec.kind] ?? 1) - 1);
            disposed += 1;
            try {
                const r = rec.disposeFn(rec.handle);
                if (r && typeof r.then === 'function')
                    r.catch?.(() => { });
            }
            catch (e) {
                warn(`[ext-scope] ${extId} 释放资源失败（${rec.label || rec.kind}）：${e?.message ?? e}`);
            }
        };
    };
    const timer = (label, fn, ms) => {
        if (state !== 'active')
            return () => { };
        const delay = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 0;
        let release = () => { };
        const handle = setTimeout(() => {
            /** 先摘账再回调：触发后不再算 live */
            release();
            try {
                const r = fn?.();
                if (r && typeof r.then === 'function')
                    r.catch?.(() => { });
            }
            catch (e) {
                warn(`[ext-scope] ${extId} 定时器回调失败（${label}）：${e?.message ?? e}`);
            }
        }, delay);
        release = track('timer', handle, (h) => clearTimeout(h), label);
        return release;
    };
    const interval = (label, fn, ms) => {
        if (state !== 'active')
            return () => { };
        const delay = Number.isFinite(Number(ms)) ? Math.max(0, Number(ms)) : 0;
        // timer-ok: 句柄登记进 ResourceScope，dispose / release 统一 clearInterval
        const handle = setInterval(() => {
            try {
                const r = fn?.();
                if (r && typeof r.then === 'function')
                    r.catch?.(() => { });
            }
            catch (e) {
                warn(`[ext-scope] ${extId} 周期回调失败（${label}）：${e?.message ?? e}`);
            }
        }, delay);
        return track('interval', handle, (h) => clearInterval(h), label);
    };
    const fetchWrapped = (label, url, init = {}) => {
        if (state !== 'active')
            return Promise.reject(disposedError(label));
        const opts = init && typeof init === 'object' ? init : {};
        const { timeoutMs: rawTimeout, signal: callerSignal, ...rest } = opts;
        const timeoutMs = Number.isFinite(Number(rawTimeout)) && Number(rawTimeout) > 0
            ? Number(rawTimeout)
            : cfg.httpDefaultTimeoutMs;
        const timeoutCtrl = new AbortController();
        const timeoutHandle = setTimeout(() => {
            try {
                timeoutCtrl.abort();
            }
            catch { /* 已中止 */ }
        }, timeoutMs);
        const releaseTimeout = track('timer', timeoutHandle, (h) => clearTimeout(h), `${label}:timeout`);
        const signals = [controller.signal, timeoutCtrl.signal];
        if (callerSignal && typeof callerSignal.aborted === 'boolean')
            signals.push(callerSignal);
        let combined;
        try {
            combined = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : controller.signal;
        }
        catch {
            combined = controller.signal;
        }
        let releaseHttp = () => { };
        const p = (async () => {
            releaseHttp = track('http', label, () => { }, label);
            try {
                const fn = globalThis.fetch;
                if (typeof fn !== 'function')
                    throw new Error('fetch 不可用');
                return await fn(url, { ...rest, signal: combined });
            }
            catch (e) {
                /** 中止/超时只收敛成一条 warn，不向宿主冒泡成未处理拒绝 */
                if (e?.name === 'AbortError' || combined.aborted || controller.signal.aborted) {
                    warn(`[ext-scope] ${extId} 请求已中止（${label}）：${e?.message ?? e}`);
                }
                throw e;
            }
            finally {
                releaseHttp();
                releaseTimeout();
            }
        })();
        /** 调用方不接这个 Promise 时也不产生 unhandledRejection；await 仍会收到拒绝 */
        p.catch(() => { });
        return p;
    };
    const dispose = (reason = 'unload') => {
        if (disposePromise)
            return disposePromise;
        state = 'disposing';
        const why = String(reason ?? 'unload').replace(/[^\w.-]+/g, '_').slice(0, 32) || 'unload';
        const errors = [];
        const result = { ok: true, closed: 0, errors };
        disposePromise = (async () => {
            /** 1) abort：中止所有包装的 fetch */
            try {
                controller.abort(why);
            }
            catch {
                try {
                    controller.abort();
                }
                catch { /* 旁路 */ }
            }
            /**
             * 2) 清资源：timer/interval 按登记顺序倒序，然后订阅，再其余；
             *    每个 disposer 最多等 disposeTimeoutMs，超时记 warn 继续。
             */
            const reversed = entries.slice().reverse();
            const timers = reversed.filter((e) => e.kind === 'timer' || e.kind === 'interval');
            const subs = reversed.filter((e) => e.kind === 'subscription');
            const others = reversed.filter((e) => e.kind !== 'timer' && e.kind !== 'interval' && e.kind !== 'subscription');
            for (const rec of [...timers, ...subs, ...others]) {
                if (rec.released)
                    continue;
                rec.released = true;
                removeEntry(rec);
                byKind[rec.kind] = Math.max(0, (byKind[rec.kind] ?? 1) - 1);
                disposed += 1;
                result.closed += 1;
                const name = rec.label || rec.kind;
                try {
                    const out = rec.disposeFn(rec.handle);
                    if (out && typeof out.then === 'function') {
                        const settled = await new Promise((resolve) => {
                            let done = false;
                            const t = setTimeout(() => {
                                if (done)
                                    return;
                                done = true;
                                resolve({ timeout: true });
                            }, cfg.disposeTimeoutMs);
                            Promise.resolve(out).then(() => { if (done)
                                return; done = true; clearTimeout(t); resolve({ timeout: false }); }, (e) => { if (done)
                                return; done = true; clearTimeout(t); resolve({ timeout: false, err: e }); });
                        });
                        if (settled.timeout) {
                            errors.push(`timeout:${name}`);
                            warn(`[ext-scope] ${extId} 释放资源超时（${name}，${cfg.disposeTimeoutMs}ms）`);
                        }
                        else if (settled.err) {
                            errors.push(`${name}:${String(settled.err?.message ?? settled.err)}`);
                            warn(`[ext-scope] ${extId} 释放资源失败（${name}）：${settled.err?.message ?? settled.err}`);
                        }
                    }
                }
                catch (e) {
                    errors.push(`${name}:${String(e?.message ?? e)}`);
                    warn(`[ext-scope] ${extId} 释放资源失败（${name}）：${e?.message ?? e}`);
                }
            }
            state = 'disposed';
            result.ok = errors.length === 0;
            /** 审计只记计数，不记 URL / 路径 / 参数 */
            try {
                hooks.audit?.({
                    op: 'ext.scope.dispose',
                    chatId: 'panel',
                    peer: 'system',
                    note: `ext=${extId} gen=${gen} closed=${result.closed} errors=${errors.length} reason=${why}`,
                });
            }
            catch { /* 审计是旁路 */ }
            try {
                hooks.onDispose?.(scope);
            }
            catch { /* 旁路 */ }
            return result;
        })();
        return disposePromise;
    };
    const scope = {
        extId,
        gen,
        get signal() { return controller.signal; },
        get state() { return state; },
        track,
        timer,
        interval,
        fetch: fetchWrapped,
        dispose,
        stats() {
            return {
                created,
                disposed,
                live: created - disposed,
                byKind: { ...byKind },
            };
        },
    };
    return scope;
}
export function createScopeRegistry(opts = {}) {
    const warn = warnOf(opts?.log);
    const audit = typeof opts?.audit === 'function' ? opts.audit : undefined;
    const all = new Set();
    const latest = new Map();
    const gens = new Map();
    const resolveCfg = (cfg) => {
        let raw = null;
        if (cfg && typeof cfg === 'object') {
            if (cfg.extensions && typeof cfg.extensions === 'object' && cfg.extensions.resourceScope !== undefined) {
                raw = cfg.extensions.resourceScope;
            }
            else if (cfg.resourceScope !== undefined) {
                raw = cfg.resourceScope;
            }
            else if (cfg.enabled !== undefined || cfg.disposeTimeoutMs !== undefined || cfg.httpDefaultTimeoutMs !== undefined) {
                raw = cfg;
            }
        }
        if (raw === null && typeof opts?.configOf === 'function') {
            try {
                const cur = opts.configOf();
                if (cur && typeof cur === 'object') {
                    raw = cur.extensions?.resourceScope ?? (cur.enabled !== undefined ? cur : null);
                }
            }
            catch { /* 读配置失败按默认 */ }
        }
        return scopeCfgOf(raw);
    };
    const drop = (s) => {
        all.delete(s);
        if (latest.get(s.extId) === s)
            latest.delete(s.extId);
    };
    return {
        create(extId, cfg) {
            const id = String(extId ?? '').trim();
            if (!id)
                throw new Error('extId 不能为空');
            const sc = resolveCfg(cfg);
            if (!sc.enabled)
                return null;
            const gen = (gens.get(id) ?? 0) + 1;
            gens.set(id, gen);
            const scope = makeScope(id, gen, sc, { warn, audit, onDispose: drop });
            all.add(scope);
            latest.set(id, scope);
            return scope;
        },
        get(extId) {
            const s = latest.get(String(extId ?? '').trim());
            return s && s.state !== 'disposed' ? s : null;
        },
        async dispose(extId, reason = 'unload') {
            const id = String(extId ?? '').trim();
            const list = [...all].filter((s) => s.extId === id && s.state !== 'disposed');
            if (!list.length)
                return { ok: true, closed: 0, errors: [] };
            const results = [];
            for (const s of list) {
                try {
                    results.push(await s.dispose(reason));
                }
                catch (e) {
                    results.push({ ok: false, closed: 0, errors: [String(e?.message ?? e)] });
                }
            }
            return {
                ok: results.every((r) => r.ok),
                closed: results.reduce((n, r) => n + (r.closed || 0), 0),
                errors: results.flatMap((r) => r.errors || []),
            };
        },
        async disposeAll(reason = 'teardown') {
            const list = [...all].filter((s) => s.state !== 'disposed');
            if (!list.length)
                return { ok: true, closed: 0, errors: [] };
            const results = [];
            for (const s of list) {
                try {
                    results.push(await s.dispose(reason));
                }
                catch (e) {
                    results.push({ ok: false, closed: 0, errors: [String(e?.message ?? e)] });
                }
            }
            return {
                ok: results.every((r) => r.ok),
                closed: results.reduce((n, r) => n + (r.closed || 0), 0),
                errors: results.flatMap((r) => r.errors || []),
            };
        },
        snapshot() {
            return [...all]
                .filter((s) => s.state !== 'disposed')
                .map((s) => ({ extId: s.extId, gen: s.gen, state: s.state, stats: s.stats() }));
        },
    };
}
/* -------------------------------------------------------------------------- */
/* 进程共享注册表（宿主 configure 注入 log / audit / configOf）                 */
/* -------------------------------------------------------------------------- */
const sharedHooks = { log: null, audit: null, configOf: null };
export function configureScopeRegistry(next = {}) {
    if (next && typeof next === 'object') {
        if (next.log !== undefined)
            sharedHooks.log = next.log;
        if (next.audit !== undefined)
            sharedHooks.audit = next.audit;
        if (next.configOf !== undefined)
            sharedHooks.configOf = next.configOf;
    }
}
export function getScopeRegistry() {
    return sharedRegistry;
}
/** 解析当前生效的作用域配置：显式 cfg 优先，否则回落到宿主注入的 configOf。 */
export function resolveScopeConfig(cfg) {
    let raw = null;
    if (cfg && typeof cfg === 'object') {
        if (cfg.extensions && typeof cfg.extensions === 'object' && cfg.extensions.resourceScope !== undefined) {
            raw = cfg.extensions.resourceScope;
        }
        else if (cfg.resourceScope !== undefined) {
            raw = cfg.resourceScope;
        }
        else if (cfg.enabled !== undefined || cfg.disposeTimeoutMs !== undefined || cfg.httpDefaultTimeoutMs !== undefined) {
            raw = cfg;
        }
    }
    if (raw === null && typeof sharedHooks.configOf === 'function') {
        try {
            const cur = sharedHooks.configOf();
            if (cur && typeof cur === 'object') {
                raw = cur.extensions?.resourceScope ?? (cur.enabled !== undefined ? cur : null);
            }
        }
        catch { /* 旁路 */ }
    }
    return scopeCfgOf(raw);
}
const sharedRegistry = createScopeRegistry({
    log: {
        warn: (m) => {
            try {
                const l = sharedHooks.log;
                if (l && typeof l.warn === 'function')
                    l.warn(m);
            }
            catch { /* 旁路 */ }
        },
    },
    audit: (e) => { try {
        sharedHooks.audit?.(e);
    }
    catch { /* 旁路 */ } },
    configOf: () => {
        try {
            return sharedHooks.configOf?.();
        }
        catch {
            return null;
        }
    },
});
