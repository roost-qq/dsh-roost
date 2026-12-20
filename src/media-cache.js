/**
 * U14 入站媒体缓存（media-cache）：按 fileId / 规范化 URL 复用入站图片原始字节。
 *
 * 目录：`<dir>/{index.json, blobs/<sha256>.bin}`（内容寻址，多键共享同一 blob）。
 * 索引只存 `keyHash = sha256('mc1\\0' + canonicalKey)`，**不落明文 URL / rkey / fileId**。
 *
 * 约束（136 子方案 §4/§5）：
 *   · 纯模块、零第三方依赖；`dir` 可为 string 或 `() => string`（宿主按 per-bot 懒解析）；
 *   · `now/maxBytes/maxFileBytes/maxEntries/ttlMs` 均可注入（数值或函数）便于测试与配置热读；
 *   · LRU 按 `lastAccessAt`、TTL 按 `createdAt`（命中不续命）；超容量/条数淘汰最旧；
 *   · **无定时器**：首次 get/put/stats 惰性 prune；
 *   · 原子写复用 `atomic.ts`（随机 tmp + rename，无 `.tmp` 残留）；POSIX 下 0600 best-effort；
 *   · 损坏/缺 blob/非图片字节一律按 miss 回源，不把异常抛进调用方；
 *   · 键只来自 http(s)；私网/回环/本地路径/data URL 不建键；不用文件名建键。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { writeFileAtomic, writeJsonAtomic } from './atomic.js';
export const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ENTRIES = 2000;
const KEY_PREFIX = 'mc1\0';
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_ALIASES = 8;
const MAX_KEY_LEN = 2048;
const MAX_FID_LEN = 256;
const PERSIST_MIN_MS = 60_000;
const QQ_FILE_HOST_RE = /(^|\.)(qpic\.cn|nt\.qq\.com\.cn|qq\.com)$/i;
function sha256Hex(input) {
    return createHash('sha256').update(input).digest('hex');
}
function keyHashOf(key) {
    return sha256Hex(KEY_PREFIX + key);
}
/**  清洗 fileId：拒绝空串 / data / base64 / file / 本地路径 / 控制字符 / 过长 / 不可见字符 */
export function cleanFileId(raw) {
    if (raw === undefined || raw === null)
        return '';
    if (typeof raw !== 'string' && typeof raw !== 'number')
        return '';
    const s = String(raw).trim();
    if (!s || s.length > MAX_FID_LEN)
        return '';
    if (/[\x00-\x1f\x7f]/.test(s))
        return '';
    if (/^(base64:\/\/|data:|file:\/\/)/i.test(s))
        return '';
    if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\') || s.startsWith('/') || s.startsWith('\\'))
        return '';
    if (!/^[\x21-\x7e]+$/.test(s))
        return '';
    return s;
}
/** 从 QQ 官方媒体域 URL 的 `appid` 参数提 appid（仅纯数字 1..20 位；非 QQ 域 / 非法返回空串） */
export function extractQqAppIdFromUrl(url) {
    const s = String(url ?? '').trim();
    if (!s)
        return '';
    let u;
    try {
        u = new URL(s);
    }
    catch {
        return '';
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        return '';
    if (u.username || u.password)
        return '';
    const host = String(u.hostname || '').toLowerCase();
    if (!QQ_FILE_HOST_RE.test(host))
        return '';
    const raw = u.searchParams.get('appid');
    if (raw === null || raw === undefined)
        return '';
    const id = String(raw).trim();
    return /^\d{1,20}$/.test(id) ? id : '';
}
/** 从 QQ 官方媒体域 URL 的 `fileid` / `file_id` 参数提 fileId（抗 rkey 轮换） */
export function extractQqFileIdFromUrl(url) {
    const s = String(url ?? '').trim();
    if (!s)
        return '';
    let u;
    try {
        u = new URL(s);
    }
    catch {
        return '';
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        return '';
    if (u.username || u.password)
        return '';
    const host = String(u.hostname || '').toLowerCase();
    if (!QQ_FILE_HOST_RE.test(host))
        return '';
    const raw = u.searchParams.get('fileid') ?? u.searchParams.get('file_id');
    return cleanFileId(raw);
}
/** 字面量判断私网 / 回环 / 本地域名（不做 DNS） */
function isPrivateHost(hostRaw) {
    let host = String(hostRaw || '').trim().toLowerCase();
    if (!host)
        return true;
    if (host.startsWith('[') && host.endsWith(']'))
        host = host.slice(1, -1);
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))
        return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (m) {
        const p = m.slice(1).map(Number);
        if (p.some((n) => n > 255))
            return true;
        const [a, b] = p;
        if (a === 0 || a === 10 || a === 127)
            return true;
        if (a === 169 && b === 254)
            return true;
        if (a === 172 && b >= 16 && b <= 31)
            return true;
        if (a === 192 && b === 168)
            return true;
        if (a === 100 && b >= 64 && b <= 127)
            return true;
        return false;
    }
    if (host.includes(':')) {
        if (host === '::' || host === '::1')
            return true;
        if (/^f[cd][0-9a-f]{2}:/.test(host))
            return true;
        if (/^fe[89ab][0-9a-f]:/.test(host))
            return true;
        if (host.startsWith('::ffff:')) {
            const v4 = host.slice(7);
            if (v4.includes('.'))
                return isPrivateHost(v4);
        }
        return false;
    }
    return false;
}
/** 规范化 URL 键：仅 http(s)、去 fragment、小写 host/协议、去默认端口、保留 query/rkey */
function canonicalUrlKey(raw) {
    const s = String(raw ?? '').trim();
    if (!s || s.length > MAX_KEY_LEN)
        return '';
    if (/^(data:|base64:\/\/|file:\/\/)/i.test(s))
        return '';
    let u;
    try {
        u = new URL(s);
    }
    catch {
        return '';
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
        return '';
    if (u.username || u.password)
        return '';
    if (!u.hostname)
        return '';
    if (isPrivateHost(u.hostname))
        return '';
    u.hash = '';
    const out = u.toString();
    if (out.length > MAX_KEY_LEN)
        return '';
    return out;
}
/**
 * 附件 → 规范键数组（有序、去重）：`fid:<fileId>` 在前，`url:<canonicalUrl>` 在后。
 * 来源优先级：`fileId` → `file_id` → QQ URL 的 `fileid` / `file_id`；**不用文件名**。
 */
export function canonicalMediaCacheKeys(attachment) {
    if (!attachment || typeof attachment !== 'object')
        return [];
    const out = [];
    const seen = new Set();
    const push = (k) => {
        if (!k || seen.has(k))
            return;
        seen.add(k);
        out.push(k);
    };
    let fid = cleanFileId(attachment.fileId);
    if (!fid)
        fid = cleanFileId(attachment.file_id);
    if (!fid)
        fid = extractQqFileIdFromUrl(attachment.url);
    if (fid)
        push(`fid:${fid}`);
    const url = canonicalUrlKey(attachment.url);
    if (url)
        push(`url:${url}`);
    return out;
}
/** 读回校验用的最小魔数嗅探（PNG / JPEG / GIF / WebP / BMP），与 roost-payload 同口径 */
function looksLikeImage(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 2)
        return false;
    if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)
        return true;
    if (buf[0] === 0xff && buf[1] === 0xd8)
        return true;
    if (buf.length >= 3 && buf.toString('latin1', 0, 3) === 'GIF')
        return true;
    if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP')
        return true;
    if (buf[0] === 0x42 && buf[1] === 0x4d)
        return true;
    return false;
}
/**
 * 创建媒体缓存实例。
 *
 * @param {object} opts
 * @param {string|(()=>string)} opts.dir 缓存根目录（`<dataDir>/media-cache` 由宿主懒解析）
 * @param {number|(()=>number)} [opts.maxBytes] 总容量上限（默认 200MiB）
 * @param {number|(()=>number)} [opts.maxFileBytes] 单文件上限（默认 10MiB）
 * @param {number|(()=>number)} [opts.maxEntries] 最大条数（默认 2000）
 * @param {number|(()=>number)} [opts.ttlMs] 过期时间（按 createdAt，默认 24h）
 * @param {number|(()=>number)} [opts.maxBytes] ...
 * @param {number|(()=>number)} [opts.now] 时钟（默认 Date.now）
 * @param {((m:string)=>void)|{warn?:Function}} [opts.log] 警告输出（只写泛化描述，不含 URL/键）
 * @param {boolean|(()=>boolean)} [opts.enabled] 仅作实例状态暴露，供调用方判断
 */
export function createMediaCache(opts = {}) {
    const options = opts || {};
    const resolveDir = () => {
        try {
            const d = typeof options.dir === 'function' ? options.dir() : options.dir;
            return typeof d === 'string' ? d : '';
        }
        catch {
            return '';
        }
    };
    const resolveNow = () => {
        try {
            const v = typeof options.now === 'function' ? options.now() : options.now;
            const n = Number(v);
            return Number.isFinite(n) ? n : Date.now();
        }
        catch {
            return Date.now();
        }
    };
    const resolveEnabled = () => {
        try {
            const e = typeof options.enabled === 'function' ? options.enabled() : options.enabled;
            return e !== false;
        }
        catch {
            return true;
        }
    };
    const positiveNum = (v, fallback) => {
        try {
            const raw = typeof v === 'function' ? v() : v;
            const n = Number(raw);
            return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
        }
        catch {
            return fallback;
        }
    };
    const resolveLimits = () => {
        let ttlMs = DEFAULT_TTL_MS;
        try {
            const raw = typeof options.ttlMs === 'function' ? options.ttlMs() : options.ttlMs;
            const n = Number(raw);
            if (Number.isFinite(n) && n >= 0)
                ttlMs = Math.round(n);
        }
        catch { }
        return {
            maxBytes: Math.max(1, positiveNum(options.maxBytes, DEFAULT_MAX_BYTES)),
            maxFileBytes: Math.max(1, positiveNum(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES)),
            maxEntries: Math.max(1, positiveNum(options.maxEntries, DEFAULT_MAX_ENTRIES)),
            ttlMs,
        };
    };
    const warn = (m) => {
        try {
            if (typeof options.log === 'function')
                options.log(m);
            else if (options.log && typeof options.log.warn === 'function')
                options.log.warn(m);
        }
        catch { }
    };
    let loaded = false;
    let loadedDir = '';
    let lastPersistAt = 0;
    let dirty = false;
    const records = new Map();
    const keyToHash = new Map();
    const counters = { hits: 0, misses: 0, evictions: 0 };
    const indexFile = (d) => join(d, 'index.json');
    const blobPathOf = (d, sha) => join(d, 'blobs', `${sha}.bin`);
    /** lstat 普通文件大小；不是普通文件 / 符号链接 / 不存在返回 -1 */
    const regularFileSize = (p) => {
        try {
            const st = fs.lstatSync(p);
            if (st.isSymbolicLink() || !st.isFile())
                return -1;
            return st.size;
        }
        catch {
            return -1;
        }
    };
    const resetState = () => {
        records.clear();
        keyToHash.clear();
    };
    const loadIndex = (d) => {
        resetState();
        let dropped = false;
        let text;
        try {
            text = fs.readFileSync(indexFile(d), 'utf8');
        }
        catch (e) {
            if (e && e.code === 'ENOENT')
                return false;
            warn('媒体缓存索引读不到（按空索引继续）');
            return false;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            warn('媒体缓存索引损坏（按空索引继续）');
            return false;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
            || parsed.version !== 1
            || !parsed.records || typeof parsed.records !== 'object' || Array.isArray(parsed.records)
            || !parsed.keyToHash || typeof parsed.keyToHash !== 'object' || Array.isArray(parsed.keyToHash)) {
            warn('媒体缓存索引形状不对（按空索引继续）');
            return false;
        }
        for (const sha of Object.keys(parsed.records)) {
            if (!HEX64.test(sha)) {
                dropped = true;
                continue;
            }
            const r = parsed.records[sha];
            if (!r || typeof r !== 'object' || Array.isArray(r)) {
                dropped = true;
                continue;
            }
            const size = Number(r.size);
            const createdAt = Number(r.createdAt);
            const lastAccessAt = Number(r.lastAccessAt);
            if (![size, createdAt, lastAccessAt].every(Number.isFinite)) {
                dropped = true;
                continue;
            }
            if (size < 0 || createdAt < 0 || lastAccessAt < 0) {
                dropped = true;
                continue;
            }
            const rawKeys = Array.isArray(r.keys) ? r.keys : [];
            const keys = [...new Set(rawKeys.filter((k) => typeof k === 'string' && HEX64.test(k)))].slice(0, MAX_ALIASES);
            if (!keys.length) {
                dropped = true;
                continue;
            }
            if (keys.length !== rawKeys.length)
                dropped = true;
            records.set(sha, { size, createdAt, lastAccessAt, keys });
        }
        for (const kh of Object.keys(parsed.keyToHash)) {
            const sha = parsed.keyToHash[kh];
            if (!HEX64.test(kh) || typeof sha !== 'string' || !records.has(sha)) {
                dropped = true;
                continue;
            }
            if (!keyToHash.has(kh))
                keyToHash.set(kh, sha);
            const rec = records.get(sha);
            if (!rec.keys.includes(kh)) {
                if (rec.keys.length < MAX_ALIASES)
                    rec.keys.push(kh);
                else
                    dropped = true;
            }
        }
        if (dropped)
            dirty = true;
        return true;
    };
    const removeRecord = (sha, d) => {
        const rec = records.get(sha);
        if (!rec)
            return false;
        for (const kh of rec.keys) {
            if (keyToHash.get(kh) === sha)
                keyToHash.delete(kh);
        }
        for (const [kh, s] of [...keyToHash]) {
            if (s === sha)
                keyToHash.delete(kh);
        }
        records.delete(sha);
        try {
            if (HEX64.test(sha))
                fs.unlinkSync(blobPathOf(d, sha));
        }
        catch { }
        return true;
    };
    /** 清过期 / 缺 blob / 无键记录与孤儿 keyToHash；返回是否有变化 */
    const pruneExpired = (nowMs, d) => {
        const { ttlMs } = resolveLimits();
        let changed = false;
        for (const [sha, rec] of [...records]) {
            if (nowMs - rec.createdAt >= ttlMs) {
                removeRecord(sha, d);
                changed = true;
                continue;
            }
            const sz = regularFileSize(blobPathOf(d, sha));
            if (sz < 0 || sz !== rec.size) {
                removeRecord(sha, d);
                changed = true;
            }
        }
        for (const [kh, sha] of [...keyToHash]) {
            if (!records.has(sha)) {
                keyToHash.delete(kh);
                changed = true;
            }
        }
        for (const [sha, rec] of [...records]) {
            rec.keys = rec.keys.filter((kh) => keyToHash.get(kh) === sha);
            if (!rec.keys.length) {
                removeRecord(sha, d);
                changed = true;
            }
        }
        return changed;
    };
    /** LRU 淘汰（lastAccessAt 升序 → createdAt 升序 → sha 字典序），protected 不立即淘汰 */
    const evict = (nowMs, d, protectedSha) => {
        const limits = resolveLimits();
        let changed = false;
        const totalOf = () => {
            let s = 0;
            for (const rec of records.values())
                s += rec.size;
            return s;
        };
        while (records.size > 0 && (totalOf() > limits.maxBytes || records.size > limits.maxEntries)) {
            const list = [...records.entries()].filter(([sha]) => sha !== protectedSha);
            if (!list.length)
                break;
            list.sort((a, b) => {
                const ra = a[1];
                const rb = b[1];
                if (ra.lastAccessAt !== rb.lastAccessAt)
                    return ra.lastAccessAt - rb.lastAccessAt;
                if (ra.createdAt !== rb.createdAt)
                    return ra.createdAt - rb.createdAt;
                return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0);
            });
            const [sha] = list[0];
            if (removeRecord(sha, d)) {
                counters.evictions += 1;
                changed = true;
            }
            else {
                break;
            }
        }
        return changed;
    };
    const persist = (d, nowMs) => {
        if (!d)
            return false;
        const out = { version: 1, records: {}, keyToHash: {} };
        for (const [sha, rec] of records) {
            out.records[sha] = {
                size: rec.size,
                createdAt: rec.createdAt,
                lastAccessAt: rec.lastAccessAt,
                keys: [...rec.keys],
            };
        }
        for (const [kh, sha] of keyToHash)
            out.keyToHash[kh] = sha;
        try {
            writeJsonAtomic(indexFile(d), out, { indent: 0, newline: false, mode: 0o600 });
            lastPersistAt = nowMs;
            dirty = false;
            return true;
        }
        catch {
            warn('媒体缓存索引写入失败（不影响本次使用）');
            return false;
        }
    };
    /** 按需加载索引（dir 变化自动重载），首次加载后做一次惰性 prune */
    const ensureLoaded = () => {
        const d = resolveDir();
        if (!d)
            return '';
        if (loaded && loadedDir === d)
            return d;
        loaded = true;
        loadedDir = d;
        dirty = false;
        lastPersistAt = 0;
        loadIndex(d);
        try {
            const t = resolveNow();
            const a = pruneExpired(t, d);
            const b = evict(t, d, null);
            if (a || b || dirty)
                persist(d, t);
        }
        catch { }
        return d;
    };
    const keyListOf = (input) => {
        if (typeof input === 'string')
            return input ? [input] : [];
        if (Array.isArray(input)) {
            return [...new Set(input.filter((k) => typeof k === 'string' && k.length > 0))];
        }
        return [];
    };
    const get = (keysInput, at) => {
        const keys = keyListOf(keysInput);
        if (!keys.length)
            return undefined;
        const d = ensureLoaded();
        if (!d)
            return undefined;
        const nowMs = at === undefined ? resolveNow() : Number(at);
        let found = null;
        let changed = false;
        try {
            for (const key of keys) {
                const kh = keyHashOf(key);
                const sha = keyToHash.get(kh);
                if (!sha)
                    continue;
                const rec = records.get(sha);
                if (!rec) {
                    keyToHash.delete(kh);
                    changed = true;
                    continue;
                }
                const { ttlMs } = resolveLimits();
                if (nowMs - rec.createdAt >= ttlMs) {
                    removeRecord(sha, d);
                    changed = true;
                    continue;
                }
                const p = blobPathOf(d, sha);
                const sz = regularFileSize(p);
                if (sz < 0 || sz !== rec.size) {
                    removeRecord(sha, d);
                    changed = true;
                    continue;
                }
                let buf;
                try {
                    buf = fs.readFileSync(p);
                }
                catch {
                    removeRecord(sha, d);
                    changed = true;
                    continue;
                }
                if (!Buffer.isBuffer(buf) || buf.length !== rec.size || !looksLikeImage(buf)) {
                    removeRecord(sha, d);
                    changed = true;
                    continue;
                }
                found = { sha, rec, buf };
                break;
            }
        }
        catch {
            warn('媒体缓存读取异常（按未命中继续）');
            found = null;
        }
        if (!found) {
            counters.misses += 1;
            if (changed || dirty)
                persist(d, nowMs);
            return undefined;
        }
        counters.hits += 1;
        const { sha, rec, buf } = found;
        rec.lastAccessAt = nowMs;
        let aliasesChanged = false;
        for (const key of keys) {
            if (rec.keys.length >= MAX_ALIASES)
                break;
            const kh = keyHashOf(key);
            if (keyToHash.has(kh))
                continue;
            keyToHash.set(kh, sha);
            rec.keys.push(kh);
            aliasesChanged = true;
        }
        dirty = true;
        if (aliasesChanged || !lastPersistAt || nowMs - lastPersistAt >= PERSIST_MIN_MS) {
            persist(d, nowMs);
        }
        return buf;
    };
    const put = (keysInput, buf, _meta) => {
        const keys = keyListOf(keysInput).slice(0, MAX_ALIASES);
        if (!Buffer.isBuffer(buf) || buf.length <= 0 || !keys.length)
            return false;
        const limits = resolveLimits();
        if (buf.length > limits.maxFileBytes)
            return false;
        try {
            const d = ensureLoaded();
            if (!d)
                return false;
            const nowMs = resolveNow();
            const sha = sha256Hex(buf);
            if (!HEX64.test(sha))
                return false;
            const bp = blobPathOf(d, sha);
            const existingSize = regularFileSize(bp);
            let sameExisting = false;
            if (existingSize === buf.length) {
                try {
                    sameExisting = fs.readFileSync(bp).equals(buf);
                }
                catch {
                    sameExisting = false;
                }
            }
            if (!sameExisting) {
                try {
                    writeFileAtomic(bp, buf, { mode: 0o600 });
                }
                catch {
                    warn('媒体缓存写入失败（不影响本次回复）');
                    return false;
                }
            }
            const hashes = keys.map(keyHashOf);
            for (const kh of hashes) {
                const oldSha = keyToHash.get(kh);
                if (oldSha && oldSha !== sha) {
                    const oldRec = records.get(oldSha);
                    if (oldRec) {
                        oldRec.keys = oldRec.keys.filter((x) => x !== kh);
                        if (!oldRec.keys.length)
                            removeRecord(oldSha, d);
                    }
                    else {
                        keyToHash.delete(kh);
                    }
                }
                keyToHash.set(kh, sha);
            }
            const existing = records.get(sha);
            if (existing) {
                for (const kh of hashes) {
                    if (!existing.keys.includes(kh) && existing.keys.length < MAX_ALIASES)
                        existing.keys.push(kh);
                }
                existing.size = buf.length;
                existing.lastAccessAt = nowMs;
            }
            else {
                records.set(sha, {
                    size: buf.length,
                    createdAt: nowMs,
                    lastAccessAt: nowMs,
                    keys: [...new Set(hashes)].slice(0, MAX_ALIASES),
                });
            }
            const a = pruneExpired(nowMs, d);
            const b = evict(nowMs, d, sha);
            if (a || b)
                dirty = true;
            return persist(d, nowMs);
        }
        catch {
            warn('媒体缓存写入失败（不影响本次回复）');
            return false;
        }
    };
    const del = (keysInput) => {
        const keys = keyListOf(keysInput);
        if (!keys.length)
            return false;
        const d = ensureLoaded();
        if (!d)
            return false;
        try {
            const nowMs = resolveNow();
            let changed = false;
            for (const key of keys) {
                const kh = keyHashOf(key);
                const sha = keyToHash.get(kh);
                if (!sha)
                    continue;
                keyToHash.delete(kh);
                changed = true;
                const rec = records.get(sha);
                if (rec) {
                    rec.keys = rec.keys.filter((x) => x !== kh);
                    if (!rec.keys.length)
                        removeRecord(sha, d);
                }
            }
            if (changed)
                persist(d, nowMs);
            return changed;
        }
        catch {
            warn('媒体缓存删除失败');
            return false;
        }
    };
    const prune = (at) => {
        const d = ensureLoaded();
        if (!d)
            return 0;
        try {
            const nowMs = at === undefined ? resolveNow() : Number(at);
            const before = records.size;
            const a = pruneExpired(nowMs, d);
            const b = evict(nowMs, d, null);
            if (a || b || dirty)
                persist(d, nowMs);
            return Math.max(0, before - records.size);
        }
        catch {
            return 0;
        }
    };
    const clear = () => {
        const d = ensureLoaded();
        if (!d)
            return 0;
        try {
            let removed = 0;
            for (const sha of [...records.keys()]) {
                if (removeRecord(sha, d))
                    removed += 1;
            }
            keyToHash.clear();
            persist(d, resolveNow());
            return removed;
        }
        catch {
            warn('媒体缓存清空失败');
            return 0;
        }
    };
    const stats = (at) => {
        const d = ensureLoaded();
        const limits = resolveLimits();
        try {
            if (d) {
                const nowMs = at === undefined ? resolveNow() : Number(at);
                const a = pruneExpired(nowMs, d);
                const b = evict(nowMs, d, null);
                if (a || b || dirty)
                    persist(d, nowMs);
            }
        }
        catch { }
        let totalBytes = 0;
        for (const rec of records.values())
            totalBytes += rec.size;
        return {
            count: records.size,
            totalBytes,
            maxBytes: limits.maxBytes,
            maxFileBytes: limits.maxFileBytes,
            ttlMs: limits.ttlMs,
            maxEntries: limits.maxEntries,
            hits: counters.hits,
            misses: counters.misses,
            evictions: counters.evictions,
            dir: d,
        };
    };
    const api = { get, put, delete: del, prune, clear, stats };
    Object.defineProperty(api, 'enabled', { enumerable: true, get: resolveEnabled });
    return api;
}
