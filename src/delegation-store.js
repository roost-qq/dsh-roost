/**
 * 166 B1：统一异步任务台账存储（IO 层，仅持久化）。
 *
 * 与 161 `bg-store`/`bg-tasks` 完全分账：本模块只服务 `delegation/tasks.json`，
 * 复用的只有 `ts-src/atomic.ts` 的原子写（`writeJsonAtomic` / `writeFileAtomic`）。
 *
 * 约定（159 子方案 §3.1 / §3.4 / §3.5 / §10 B1）：
 *   · 路径由调用方注入（宿主用 `join(dataDir(), 'delegation', 'tasks.json')`），不硬编码 root；
 *   · envelope `{v:1, scope:{platform,botId,selfId}, seq, updatedAt, tasks}`；
 *   · 缺文件 → 空台账且不建文件/目录；
 *   · 读坏 JSON/形状 → 原文件归档 `tasks.json.corrupt-<ts>` + warn；同目录 `.bak` 可解析则恢复
 *     并原子修复主文件，否则空台账继续；
 *   · 加载时过滤无效行与 scope 不一致行（warn），再 `recoverOnLoad`（只标 interrupted，不重跑）；
 *   · `save` 前把上一版合法主文件留到 `.bak`（坏主文件归档，不覆盖好 `.bak`）；写前裁剪终态；
 *   · `save` 失败置 `damaged`（粘滞）；damaged 时 `checkAction` 仅允许 `status`/`cancel`；
 *   · `load()` 不自动写盘（恢复结果由调用方/下次 save 落盘）。
 */
import nodeFs from 'node:fs';
import { retryFileBusy, writeFileAtomic, writeJsonAtomic } from './atomic.js';
import { pruneTasks, recoverOnLoad, isTaskState, } from './delegation-model.js';
import { fail, TASK_DISABLED } from './subagent-bridge.js';
export const DELEGATION_STORE_VERSION = 1;
export { recoverOnLoad };
function nowOf(now) {
    try {
        const v = typeof now === 'function' ? Number(now()) : Number(now);
        return Number.isFinite(v) ? v : Date.now();
    }
    catch {
        return Date.now();
    }
}
function warnOf(log) {
    return (m) => {
        try {
            if (typeof log === 'function')
                log(m);
            else if (typeof log?.warn === 'function')
                log.warn(m);
            else if (typeof log?.info === 'function')
                log.info(m);
        }
        catch { /* 日志失败不影响台账 */ }
    };
}
function infoOf(log) {
    return (m) => {
        try {
            if (typeof log?.info === 'function')
                log.info(m);
            else if (typeof log?.warn === 'function')
                log.warn(m);
        }
        catch { /* 日志失败不影响台账 */ }
    };
}
function normalizeScope(scope) {
    const s = scope && typeof scope === 'object' ? scope : {};
    return {
        platform: String(s.platform ?? ''),
        botId: String(s.botId ?? ''),
        selfId: String(s.selfId ?? ''),
    };
}
function isValidRow(t) {
    return Boolean(t && typeof t === 'object'
        && typeof t.id === 'string' && t.id.length > 0
        && isTaskState(String(t.state ?? '')));
}
/**
 * 解析台账文本：接受 envelope `{v, scope, seq, updatedAt, tasks}`；也接受裸数组（兼容旧/手工文件）。
 * 形状不对返回 null（按损坏处理）。
 */
function parseFile(text) {
    if (typeof text !== 'string' || !text.trim())
        return null;
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return null;
    }
    let rawTasks;
    let scope = {};
    let v = DELEGATION_STORE_VERSION;
    let seq = 0;
    let updatedAt = 0;
    if (Array.isArray(parsed)) {
        rawTasks = parsed;
    }
    else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
        rawTasks = parsed.tasks;
        if (parsed.scope && typeof parsed.scope === 'object')
            scope = parsed.scope;
        const vn = Number(parsed.v ?? parsed.version);
        if (Number.isFinite(vn) && vn > 0)
            v = Math.round(vn);
        const sn = Number(parsed.seq);
        if (Number.isFinite(sn))
            seq = Math.max(0, Math.floor(sn));
        const un = Number(parsed.updatedAt);
        if (Number.isFinite(un))
            updatedAt = Math.max(0, Math.round(un));
    }
    else {
        return null;
    }
    return { v, scope, seq, updatedAt, tasks: rawTasks };
}
function filterValidRows(rows, warn) {
    const out = [];
    let invalid = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
        if (isValidRow(row))
            out.push(row);
        else
            invalid += 1;
    }
    if (invalid > 0)
        warn(`任务台账有 ${invalid} 条无效记录，已丢弃`);
    return out;
}
function filterScopeRows(rows, storeScope, envScope, warn) {
    const env = envScope && typeof envScope === 'object' ? envScope : {};
    const out = [];
    let dropped = 0;
    for (const t of rows) {
        const platform = String(t.platform ?? '') || String(env.platform ?? '');
        const botId = String(t.botId ?? '') || String(env.botId ?? '');
        const login = String(t.login ?? '') || String(env.selfId ?? env.login ?? '');
        const badPlatform = Boolean(storeScope.platform && platform && platform !== storeScope.platform);
        const badBot = Boolean(storeScope.botId && botId && botId !== storeScope.botId);
        const badLogin = Boolean(storeScope.selfId && login && login !== storeScope.selfId);
        if (badPlatform || badBot || badLogin) {
            dropped += 1;
            continue;
        }
        out.push(t);
    }
    if (dropped > 0) {
        warn(`任务台账有 ${dropped} 条不属于当前 bot/账号，已丢弃`);
    }
    return out;
}
function archiveCorrupt(fs, file, at, warn) {
    let target = `${file}.corrupt-${at}`;
    let n = 1;
    while (fs.existsSync(target))
        target = `${file}.corrupt-${at}-${n++}`;
    try {
        retryFileBusy(() => fs.renameSync(file, target));
        return target;
    }
    catch (e) {
        try {
            fs.copyFileSync(file, target);
            try {
                fs.rmSync(file, { force: true });
            }
            catch { }
            return target;
        }
        catch {
            warn(`任务台账损坏且归档失败：${String(e?.message ?? e).slice(0, 120)}`);
            return '';
        }
    }
}
/**
 * @param {object} opts
 * @param {string} opts.file 台账文件绝对/相对路径（调用方注入）
 * @param {{platform?:string, botId?:string, selfId?:string}} [opts.scope] 当前 bot/账号作用域
 * @param {any} [opts.log] 日志器（warn/info 或函数）
 * @param {number|(() => number)} [opts.now] 时钟（毫秒）
 * @param {any} [opts.fs] 可选 fs 注入（单测用），默认 node:fs
 * @param {(file:string, value:any, opts?:any)=>any} [opts.writeJson] 可选原子写注入（失败注入测试用）
 */
export function createDelegationStore({ file, scope, now, log, fs: fsIn, writeJson = writeJsonAtomic } = {}) {
    if (typeof file !== 'string' || !file.trim()) {
        throw new TypeError('createDelegationStore 需要注入 file 路径');
    }
    const fs = fsIn && typeof fsIn === 'object' ? fsIn : nodeFs;
    const warn = warnOf(log);
    const info = infoOf(log);
    const ownScope = normalizeScope(scope);
    const bakFile = `${file}.bak`;
    let seq = 0;
    let seqFloor = 0;
    let updatedAt = 0;
    let damaged = false;
    const currentNow = (override) => nowOf(override !== undefined ? override : now);
    /** 写新版本前把当前合法主文件原样留一份到 .bak；坏主文件归档，绝不覆盖好 .bak */
    function backupExisting(at) {
        if (!fs.existsSync(file))
            return;
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch {
            return;
        }
        let parsed = null;
        try {
            parsed = parseFile(text);
        }
        catch {
            parsed = null;
        }
        if (!parsed) {
            const archived = archiveCorrupt(fs, file, at, warn);
            warn(`任务台账保存前发现损坏主文件，已归档到 ${archived || '(归档失败)'}`);
            return;
        }
        try {
            writeFileAtomic(bakFile, text);
        }
        catch { /* 备份失败不影响主写入 */ }
    }
    /**
     * 读取台账：缺文件→空台账不建目录；损坏→归档 + `.bak` 恢复/空台账兜底；
     * 正常→过滤无效行/scope 不一致行 + `recoverOnLoad`；**不自动写盘**。
     */
    function load() {
        if (!fs.existsSync(file)) {
            return { ok: true, tasks: [], recovered: 0, corrupt: false, seq: 0, updatedAt: 0 };
        }
        const at = currentNow();
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch {
            text = '';
        }
        let parsed = null;
        try {
            parsed = parseFile(text);
        }
        catch {
            parsed = null;
        }
        if (!parsed) {
            const archived = archiveCorrupt(fs, file, at, warn);
            warn(`任务台账损坏，已归档到 ${archived || '(归档失败)'}，本次从空台账继续`);
            if (fs.existsSync(bakFile)) {
                try {
                    const bakText = fs.readFileSync(bakFile, 'utf8');
                    const bakParsed = parseFile(bakText);
                    if (bakParsed) {
                        const valid = filterValidRows(bakParsed.tasks, warn);
                        const env = {
                            v: DELEGATION_STORE_VERSION,
                            scope: normalizeScope(bakParsed.scope),
                            seq: bakParsed.seq,
                            updatedAt: bakParsed.updatedAt,
                            tasks: valid,
                        };
                        try {
                            writeJsonAtomic(file, env, { indent: 2, newline: true });
                        }
                        catch (e) {
                            warn(`从 .bak 恢复任务台账后修复主文件失败：${String(e?.message ?? e).slice(0, 120)}`);
                        }
                        const scoped = filterScopeRows(valid, ownScope, bakParsed.scope, warn);
                        const rec = recoverOnLoad(scoped, { now: at });
                        seq = Math.max(seq, bakParsed.seq);
                        seqFloor = Math.max(seqFloor, bakParsed.seq);
                        updatedAt = bakParsed.updatedAt;
                        info(`任务台账已从 .bak 恢复（${rec.tasks.length} 条）`);
                        return {
                            ok: true,
                            tasks: rec.tasks,
                            recovered: rec.recovered,
                            corrupt: true,
                            restored: true,
                            seq: bakParsed.seq,
                            updatedAt: bakParsed.updatedAt,
                        };
                    }
                }
                catch { /* .bak 读坏也回落空台账 */ }
            }
            return { ok: true, tasks: [], recovered: 0, corrupt: true, seq: 0, updatedAt: 0 };
        }
        const valid = filterValidRows(parsed.tasks, warn);
        const scoped = filterScopeRows(valid, ownScope, parsed.scope, warn);
        const rec = recoverOnLoad(scoped, { now: at });
        seq = Math.max(seq, parsed.seq);
        seqFloor = Math.max(seqFloor, parsed.seq);
        updatedAt = parsed.updatedAt;
        return {
            ok: true,
            tasks: rec.tasks,
            recovered: rec.recovered,
            corrupt: false,
            seq: parsed.seq,
            updatedAt: parsed.updatedAt,
        };
    }
    /**
     * 原子保存：写前留 `.bak`、裁剪终态（最近 100 条 / 14 天，active 永不裁）、seq 递增。
     * 失败置 `damaged=true` 并返回 `{ok:false, damaged:true, message}`（不抛）。
     */
    function save(tasks, opts = {}) {
        if (damaged) {
            return { ok: false, damaged: true, message: '任务台账写入曾失败，已暂停保存，请查看日志' };
        }
        if (!Array.isArray(tasks)) {
            return { ok: false, damaged: false, message: 'delegation-store.save 需要 tasks 数组' };
        }
        const at = currentNow(opts?.now);
        const kept = pruneTasks(tasks, {
            now: at,
            keep: opts?.keepTerminalMax,
            days: opts?.keepTerminalDays,
        });
        try {
            backupExisting(at);
            const nextSeq = Math.max(seq, seqFloor) + 1;
            const env = {
                v: DELEGATION_STORE_VERSION,
                scope: ownScope,
                seq: nextSeq,
                updatedAt: at,
                tasks: kept,
            };
            writeJson(file, env, { indent: 2, newline: true });
            seq = nextSeq;
            seqFloor = nextSeq;
            updatedAt = at;
            return { ok: true, file, seq, updatedAt: at, tasks: kept };
        }
        catch (e) {
            damaged = true;
            const msg = String(e?.message ?? e ?? '未知错误').replace(/\s+/g, ' ').slice(0, 160);
            warn(`任务台账保存失败，已暂停派遣：${msg}`);
            return { ok: false, damaged: true, message: `任务台账保存失败：${msg}` };
        }
    }
    /** damaged 时仅允许 status/cancel；其余动作报 TASK_DISABLED */
    function checkAction(action) {
        const act = String(action ?? '');
        if (!damaged || act === 'status' || act === 'cancel')
            return { ok: true };
        return { ...fail(TASK_DISABLED, '任务记录读写异常，已暂停派遣，请查看日志'), damaged: true };
    }
    function allows(action) {
        return checkAction(action).ok === true;
    }
    return {
        file,
        scope: ownScope,
        load,
        save,
        checkAction,
        allows,
        get damaged() { return damaged; },
        get seq() { return seq; },
        get updatedAt() { return updatedAt; },
    };
}
