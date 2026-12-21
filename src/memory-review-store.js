/**
 * 记忆整理的状态存储（158 §5.4–§5.5 / B1）
 * =========================================
 *
 * 只做持久化：不调模型、不跑定时器、不接 host。
 *   · `memory-review-state.json`：日预算 / 尝试时间 / 游标 / 坏批计数（新文件，不复用 consolidate-progress）
 *   · `short-term.json`：私聊短期印象（带 TTL；`through` 防旧批覆盖新批）
 *   · `memory-review.lock`：跨进程锁（`open wx` + 过期/死 pid 回收）
 *
 * 容错：主文件损坏 → 归档为 `<file>.corrupt-<ts>`（只留最近 1 份）→ 尝试从 `.bak` 恢复 → 仍失败按空状态启动；
 * 每次成功保存前把上一版合法主文件留到 `.bak`（坏主文件不覆盖好 `.bak`）。
 * 原子写复用 `atomic.ts` 的 `writeJsonAtomic`（随机 tmp + rename）。
 */
import fs from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { retryFileBusy, writeJsonAtomic } from './atomic.js';
import { emptyReviewState, normalizeReviewState } from './memory-review.js';
export const REVIEW_STORE_VERSION = 1;
/** 紧凑写盘（158 §5.5 指定 `{indent:0}`） */
export const REVIEW_COMPACT_INDENT = 0;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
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
        catch { /* 日志失败不影响存储 */ }
    };
}
function isPlainObject(v) {
    return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
function clipChars(s, max) {
    const a = Array.from(String(s ?? ''));
    return a.length <= max ? a.join('') : a.slice(0, max).join('');
}
function normSpace(s) {
    return String(s ?? '').replace(/\s+/g, ' ').trim();
}
function pidAlive(pid) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0)
        return false;
    try {
        process.kill(n, 0);
        return true;
    }
    catch (e) {
        return e?.code === 'EPERM';
    }
}
/** 归档损坏主文件（重命名）；同目录下只保留最近 1 份 `.corrupt-*` */
function archiveCorrupt(file, ms, warn) {
    try {
        const dir = dirname(file);
        const base = `${basename(file)}.corrupt-`;
        try {
            for (const name of fs.readdirSync(dir)) {
                if (name.startsWith(base)) {
                    try {
                        fs.rmSync(join(dir, name), { force: true });
                    }
                    catch { }
                }
            }
        }
        catch { }
        let target = `${file}.corrupt-${ms}`;
        let n = 1;
        while (fs.existsSync(target))
            target = `${file}.corrupt-${ms}-${n++}`;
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
                warn(`损坏状态文件归档失败：${String(e?.message ?? e).slice(0, 120)}`);
                return '';
            }
        }
    }
    catch (e) {
        warn(`损坏状态文件归档失败：${String(e?.message ?? e).slice(0, 120)}`);
        return '';
    }
}
function readJsonObject(file) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        const v = JSON.parse(text);
        return isPlainObject(v) ? v : null;
    }
    catch {
        return null;
    }
}
/**
 * @param {object} o
 * @param {string} o.file `memory-review-state.json` 路径
 * @param {string} [o.lockFile] 锁文件路径（默认同目录 `memory-review.lock`）
 * @param {number|(() => number)} [o.now] 注入时钟（毫秒）
 * @param {((m:string)=>void)|{warn?:(m:string)=>void}} [o.log]
 */
export function createReviewStore({ file, lockFile = '', log = () => { }, now = () => Date.now() } = {}) {
    if (typeof file !== 'string' || !file.trim())
        throw new TypeError('createReviewStore 需要注入 file 路径');
    const lockPath = lockFile || join(dirname(file), 'memory-review.lock');
    const bakFile = `${file}.bak`;
    const warn = warnOf(log);
    /** 进程内单飞标志（含异步 fn 在飞期间） */
    let inProcess = false;
    /**
     * 读状态：缺文件 → 空状态（不建文件/目录）；损坏 → 归档 + `.bak` 恢复 + 空兜底；
     * 正常 → normalizeReviewState 洗形状（不自动写盘）。
     */
    function load() {
        const ms = nowOf(now);
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                return emptyReviewState(ms);
            warn(`记忆整理状态读取失败（${e?.code || e?.message}），按空状态启动`);
            return emptyReviewState(ms);
        }
        let parsed = null;
        try {
            const v = JSON.parse(text);
            if (isPlainObject(v))
                parsed = v;
        }
        catch {
            parsed = null;
        }
        if (!parsed) {
            const archived = archiveCorrupt(file, ms, warn);
            warn(`记忆整理状态损坏，已归档到 ${archived || '(归档失败)'}，尝试从 .bak 恢复`);
            const bakParsed = readJsonObject(bakFile);
            if (bakParsed) {
                const st = normalizeReviewState(bakParsed, { now: ms });
                try {
                    writeJsonAtomic(file, st, { indent: REVIEW_COMPACT_INDENT });
                    warn('记忆整理状态已从 .bak 恢复');
                }
                catch (e) {
                    warn(`从 .bak 恢复后写回失败：${String(e?.message ?? e).slice(0, 120)}`);
                }
                return st;
            }
            return emptyReviewState(ms);
        }
        return normalizeReviewState(parsed, { now: ms });
    }
    /**
     * 原子保存：先把上一版**合法**主文件写到 `.bak`，再原子写新状态。
     * 写失败向上抛（调用方据此不调模型、下次重试）。
     */
    function save(state) {
        const ms = nowOf(now);
        const st = normalizeReviewState(state, { now: ms });
        try {
            const prev = readJsonObject(file);
            if (prev) {
                try {
                    writeJsonAtomic(bakFile, normalizeReviewState(prev, { now: ms }), { indent: REVIEW_COMPACT_INDENT });
                }
                catch { /* 备份失败不影响主写入 */ }
            }
        }
        catch { /* ignore */ }
        writeJsonAtomic(file, st, { indent: REVIEW_COMPACT_INDENT });
        return st;
    }
    /**
     * 单飞 + 跨进程锁：进程内忙直接 `{ok:false, reason:'busy'}`；锁文件用 `open wx` 独占创建，
     * 已存在时若未过期且 pid 仍活 → busy；过期或死 pid → 回收后重试一次。
     * 成功后执行 `fn`（可同步可异步），无论成功/异常都释放锁（nonce 校验，避免误删别人的新锁）。
     * @returns {Promise<{ok:true, value:any}|{ok:false, reason:'busy'}>}
     */
    async function withReviewLock(fn, { staleMs = 15 * 60_000 } = {}) {
        if (inProcess)
            return { ok: false, reason: 'busy' };
        const ms = nowOf(now);
        try {
            fs.mkdirSync(dirname(lockPath), { recursive: true });
        }
        catch { /* open 失败会照常抛 */ }
        const nonce = `${process.pid}-${ms}-${Math.random().toString(36).slice(2)}`;
        const stale = Number(staleMs) > 0 ? Number(staleMs) : 15 * 60_000;
        let got = false;
        for (let attempt = 0; attempt < 3 && !got; attempt += 1) {
            try {
                const fd = fs.openSync(lockPath, 'wx');
                try {
                    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: ms, nonce }));
                }
                finally {
                    try {
                        fs.closeSync(fd);
                    }
                    catch { }
                }
                got = true;
            }
            catch (e) {
                if (e?.code !== 'EEXIST')
                    throw e;
                let info = null;
                try {
                    info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                }
                catch {
                    info = null;
                }
                const infoAt = Number(info?.at);
                const staleByTime = !Number.isFinite(infoAt) || (ms - infoAt) >= stale;
                const deadPid = !info || !pidAlive(info.pid);
                if (staleByTime || deadPid) {
                    try {
                        fs.rmSync(lockPath, { force: true });
                    }
                    catch { }
                    continue;
                }
                return { ok: false, reason: 'busy' };
            }
        }
        if (!got)
            return { ok: false, reason: 'busy' };
        inProcess = true;
        try {
            const value = await fn();
            return { ok: true, value };
        }
        finally {
            inProcess = false;
            try {
                const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
                if (cur?.nonce === nonce)
                    fs.rmSync(lockPath, { force: true });
            }
            catch { /* 锁已被别人回收/删除：nothing to do */ }
        }
    }
    return { file, lockFile: lockPath, load, save, withReviewLock };
}
/**
 * 短期印象存储 `<dataDir>/short-term.json`：
 * `{ v:1, chats: { [chatId]: { text, at, through } } }`，TTL 默认 2h、容量默认 200（按 through 旧者先淘汰）。
 * `get(chatId, now, hours)` 判 `now - through <= hours*3600e3`；`set` 要求 `through` 严格大于旧值
 * （防旧批覆盖新批），并在写入时顺带清理过期条目。
 *
 * @param {object} o
 * @param {string} o.file
 * @param {number|(() => number)} [o.now]
 * @param {((m:string)=>void)|{warn?:(m:string)=>void}} [o.log]
 * @param {number} [o.max] 容量上限（默认 200）
 * @param {number} [o.ttlHours] 过期小时数（默认 2）
 * @param {number} [o.chars] 单条文本上限（默认 150）
 */
export function createShortTermStore({ file, log = () => { }, now = () => Date.now(), max = 200, ttlHours = 2, chars = 150 } = {}) {
    if (typeof file !== 'string' || !file.trim())
        throw new TypeError('createShortTermStore 需要注入 file 路径');
    const bakFile = `${file}.bak`;
    const warn = warnOf(log);
    const maxRows = Number(max) > 0 ? Math.floor(Number(max)) : 200;
    const ttlH = Number(ttlHours) > 0 ? Number(ttlHours) : 2;
    const maxChars = Number(chars) > 0 ? Math.min(150, Math.floor(Number(chars))) : 150;
    function empty() {
        return { v: 1, chats: {} };
    }
    function sanitize(raw) {
        const out = empty();
        if (!isPlainObject(raw) || !isPlainObject(raw.chats))
            return out;
        for (const [cid, rv] of Object.entries(raw.chats)) {
            const row = rv;
            const id = String(cid ?? '').trim();
            if (!id || !isPlainObject(row))
                continue;
            const text = normSpace(row.text);
            const at = Number(row.at);
            const through = Number(row.through);
            if (!text)
                continue;
            if (!Number.isFinite(at) || at <= 0)
                continue;
            if (!Number.isFinite(through) || through <= 0)
                continue;
            out.chats[id] = { text: clipChars(text, maxChars), at, through };
        }
        return out;
    }
    function load() {
        const ms = nowOf(now);
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                return empty();
            warn(`短期印象读取失败（${e?.code || e?.message}），按空处理`);
            return empty();
        }
        let parsed = null;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            parsed = null;
        }
        if (!isPlainObject(parsed)) {
            const archived = archiveCorrupt(file, ms, warn);
            warn(`短期印象文件损坏，已归档到 ${archived || '(归档失败)'}`);
            const bakParsed = readJsonObject(bakFile);
            if (bakParsed) {
                const st = sanitize(bakParsed);
                try {
                    writeJsonAtomic(file, st, { indent: REVIEW_COMPACT_INDENT });
                }
                catch { }
                return st;
            }
            return empty();
        }
        return sanitize(parsed);
    }
    function saveState(state) {
        try {
            const prev = readJsonObject(file);
            if (prev) {
                try {
                    writeJsonAtomic(bakFile, sanitize(prev), { indent: REVIEW_COMPACT_INDENT });
                }
                catch { }
            }
        }
        catch { /* ignore */ }
        writeJsonAtomic(file, state, { indent: REVIEW_COMPACT_INDENT });
        return state;
    }
    /** 返回内部 chats 副本（面板只读用） */
    function all() {
        const st = load();
        const out = {};
        for (const [cid, row] of Object.entries(st.chats))
            out[cid] = { ...row };
        return out;
    }
    /** 新鲜度：`now - through <= hours*3600e3`（through 缺失时退回 at） */
    function get(chatId, atNow = nowOf(now), hours = ttlH) {
        const cid = String(chatId ?? '').trim();
        if (!cid)
            return null;
        const st = load();
        const row = st.chats[cid];
        if (!row || !row.text)
            return null;
        const ref = Number(row.through ?? row.at);
        if (!(ref > 0))
            return null;
        const t = Number(atNow);
        const useNow = Number.isFinite(t) && t > 0 ? t : nowOf(now);
        const h = Number(hours) > 0 ? Number(hours) : ttlH;
        if (useNow - ref > h * HOUR_MS)
            return null;
        return { text: row.text, at: row.at, through: row.through };
    }
    /** 写入：空文本拒绝；`through` 必须严格大于旧值；顺手清理过期与淘汰超容量项 */
    function set(chatId, { text = '', at = 0, through = 0, chars: c } = {}) {
        const cid = String(chatId ?? '').trim();
        if (!cid)
            return { ok: false, reason: 'empty' };
        const limit = Number(c) > 0 ? Math.min(150, Math.floor(Number(c))) : maxChars;
        const body = clipChars(normSpace(text), limit);
        if (!body)
            return { ok: false, reason: 'empty' };
        const ms = nowOf(now);
        const atMs = Number(at) > 0 ? Number(at) : ms;
        const throughMs = Number(through) > 0 ? Number(through) : atMs;
        const st = load();
        const old = st.chats[cid];
        if (old && Number(old.through) >= throughMs)
            return { ok: false, reason: 'stale' };
        st.chats[cid] = { text: body, at: atMs, through: throughMs };
        /** 过期清理（以本次写入的基准时间 atMs 判断，避免测试注入时钟漂移） */
        for (const [k, row] of Object.entries(st.chats)) {
            const ref = Number(row?.through ?? row?.at);
            if (!(ref > 0) || atMs - ref > ttlH * HOUR_MS)
                delete st.chats[k];
        }
        /** 容量上限：按 through/at 最旧的先淘汰 */
        const keys = Object.keys(st.chats);
        if (keys.length > maxRows) {
            keys.sort((a, b) => {
                const ra = st.chats[a];
                const rb = st.chats[b];
                return (Number(ra.through ?? ra.at) || 0) - (Number(rb.through ?? rb.at) || 0)
                    || String(a).localeCompare(String(b));
            });
            for (const k of keys.slice(0, keys.length - maxRows))
                delete st.chats[k];
        }
        saveState(st);
        return { ok: true, row: { ...st.chats[cid] } };
    }
    /** 清理过期条目（默认 2h），返回清掉的条数；有变化才写盘 */
    function prune(atNow = nowOf(now), hours = ttlH) {
        const ms = Number(atNow) > 0 ? Number(atNow) : nowOf(now);
        const h = Number(hours) > 0 ? Number(hours) : ttlH;
        const st = load();
        let removed = 0;
        for (const [k, row] of Object.entries(st.chats)) {
            const ref = Number(row?.through ?? row?.at);
            if (!(ref > 0) || ms - ref > h * HOUR_MS) {
                delete st.chats[k];
                removed += 1;
            }
        }
        if (removed)
            saveState(st);
        return removed;
    }
    /** 清掉单个会话的短期印象；不存在返回 false */
    function clear(chatId) {
        const cid = String(chatId ?? '').trim();
        if (!cid)
            return false;
        const st = load();
        if (!st.chats[cid])
            return false;
        delete st.chats[cid];
        saveState(st);
        return true;
    }
    return { file, load, all, get, set, prune, clear };
}
// 保留常量供需要毫秒换算的调用方（避免重复魔数）
export const REVIEW_STORE_DAY_MS = DAY_MS;
