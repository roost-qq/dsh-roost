/**
 * U67a：聊天图片引用索引（`chatImageRefs`，零网络）。
 *
 * 目录：`<dataDir>/image-refs/`（宿主按 per-bot `dataDir()` 懒解析）：
 *   · `index.json`（主快照，原子写，POSIX 0600）：`{ v:1, updatedAt, entries:{[key]:entry} }`
 *   · `wal.jsonl`（追加日志，每行 `{"op":"put","k":key,"e":entry}` / `{"op":"del","k":key}`）
 *   · `index.json.bad`（快照损坏时的备份，最多保留一份）
 *
 * 数据模型（`entry = { a,f,c,w,h,s,at,src,slot,p }`）：
 *   · `a` appid（纯数字 1..20）；`f` fileid（清洗见 media-cache.cleanFileId，明文仅存 0600 本机）
 *   · `c` 内容 sha1 前 16 位（与 `images/<sha16>.<ext>` 文件名同源）；`w/h/s` 可选尺寸/字节（0 未知）
 *   · `at` 入站时间（TTL/淘汰）；`src` `'self'|'quote'`；`slot` 同消息第几张（1 起）
 *   · `p` 相对 dataDir 的本地路径（如 `images/qq-xxx-1.png`，不含用户目录）
 * 键：`sha256('ir1\0' + chatId + '\0' + msgId + '\0' + slot).slice(0,32)`（不落 chatId/msgId 明文）。
 *
 * 约束：
 *   · 零网络：`rehydrate({path, fetcher})` 只在注入 fetcher 时调用；默认 null → `rebuild-unavailable`；
 *   · 无定时器：TTL / maxEntries 在 record / lookup / prune / stats 时惰性清理；
 *   · 写路径先 append WAL，再节流（≤60s 或 dispose）原子写快照并截断 WAL；
 *   · 日志/异常脱敏：绝不输出 fileid / chatId / msgId / URL / 原始错误 message；
 *   · 不存 rkey、签名 query、URL 原件；只认 QQ 媒体域 URL 与清洗后的 appid/fileid；
 *   · 关闭（`enabled:false`）完全不建目录、不读不写不清理（热读生效）。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { writeFileAtomic, writeJsonAtomic } from './atomic.js';
import { normalizeImageRefs } from './config.js';
import { cleanFileId, extractQqAppIdFromUrl, extractQqFileIdFromUrl } from './media-cache.js';
import { sniffImageType } from './roost-payload.js';
const KEY_PREFIX = 'ir1\0';
const SNAPSHOT_MIN_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_WAL_LINE = 4096;
const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const APPID_RE = /^\d{1,20}$/;
const INDEX_FILE = 'index.json';
const BAD_FILE = 'index.json.bad';
const WAL_FILE = 'wal.jsonl';
const COMPACT_TMP = 'wal.compact.tmp';
const sha1Hex16 = (buf) => createHash('sha1').update(buf).digest('hex').slice(0, 16);
const sha256Hex = (s) => createHash('sha256').update(s).digest('hex');
const keyOf = (chatId, msgId, slot) => sha256Hex(`${KEY_PREFIX}${chatId}\0${msgId}\0${slot}`).slice(0, 32);
function cleanAppId(v) {
    if (typeof v !== 'string' && typeof v !== 'number')
        return '';
    const s = String(v).trim();
    return APPID_RE.test(s) ? s : '';
}
function cleanSha16(v) {
    if (typeof v !== 'string')
        return '';
    const s = v.trim().toLowerCase();
    return HEX16.test(s) ? s : '';
}
function cleanSlot(v) {
    const n = Number(v);
    if (!Number.isFinite(n))
        return 1;
    return Math.max(1, Math.min(1000, Math.floor(n)));
}
function cleanDim(v) {
    if (v === null || v === undefined || typeof v === 'boolean')
        return 0;
    const n = Number(v);
    if (!Number.isFinite(n))
        return 0;
    return Math.max(0, Math.min(1_000_000_000, Math.floor(n)));
}
function cleanAt(v, fallback) {
    if (v === null || v === undefined || typeof v === 'boolean' || v === '')
        return fallback;
    const n = Number(v);
    if (!Number.isFinite(n))
        return fallback;
    return Math.max(0, Math.floor(n));
}
/** 相对 dataDir 的本地图路径：只接受 `images/<安全文件名>`，`..`/盘符/控制字符一律丢 */
function cleanRelPath(v) {
    if (typeof v !== 'string')
        return '';
    let s = v.trim().replace(/\\/g, '/');
    if (!s || s.length > 320 || /[\x00-\x1f\x7f]/.test(s))
        return '';
    const idx = s.toLowerCase().lastIndexOf('/images/');
    if (idx >= 0)
        s = s.slice(idx + 1);
    else if (/^[A-Za-z]:\//.test(s) || s.startsWith('/')) {
        if (!s.startsWith('images/'))
            return '';
    }
    if (!s.startsWith('images/'))
        return '';
    const name = s.slice('images/'.length);
    if (!name || name.includes('/') || name === '.' || name === '..' || name.includes('..'))
        return '';
    if (!/^[A-Za-z0-9._-]+$/.test(name))
        return '';
    return `images/${name}`;
}
function sanitizeEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const a = cleanAppId(raw.a);
    const f = cleanFileId(raw.f);
    const c = cleanSha16(raw.c);
    if (!a || !f || !c)
        return null;
    const atRaw = Number(raw.at);
    if (!Number.isFinite(atRaw) || atRaw < 0)
        return null;
    return {
        a,
        f,
        c,
        w: cleanDim(raw.w),
        h: cleanDim(raw.h),
        s: cleanDim(raw.s),
        at: Math.floor(atRaw),
        src: raw.src === 'quote' ? 'quote' : 'self',
        slot: cleanSlot(raw.slot),
        p: cleanRelPath(raw.p),
    };
}
function refView(key, e) {
    return {
        key,
        appid: e.a,
        fileid: e.f,
        sha16: e.c,
        width: e.w,
        height: e.h,
        size: e.s,
        at: e.at,
        src: e.src,
        slot: e.slot,
        path: e.p,
    };
}
/**
 * 创建图片引用索引实例。
 *
 * @param {object} [opts]
 * @param {string|(()=>string)} [opts.dir] 索引目录（宿主传 `() => join(dataDir(),'image-refs')`）
 * @param {object|(()=>object)} [opts.cfgOf] 配置读取器（返回完整 cfg 或 imageRefs 段；每次热读）
 * @param {()=>number} [opts.now] 时钟（默认 Date.now）
 * @param {((m:string)=>void)|{warn?:Function}} [opts.log] 脱敏 warn 输出
 */
export function createImageRefs(opts = {}) {
    const options = opts || {};
    const resolveDir = () => {
        try {
            const d = typeof options.dir === 'function' ? options.dir() : options.dir;
            return typeof d === 'string' ? d.trim() : '';
        }
        catch {
            return '';
        }
    };
    const resolveNow = () => {
        try {
            const v = typeof options.now === 'function' ? options.now() : options.now;
            const n = Number(v);
            return Number.isFinite(n) ? Math.floor(n) : Date.now();
        }
        catch {
            return Date.now();
        }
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
    const readCfg = () => {
        let raw = {};
        try {
            const c = typeof options.cfgOf === 'function' ? options.cfgOf() : options.cfgOf;
            const seg = c && typeof c === 'object' ? (c.roostHost?.imageRefs ?? c.imageRefs ?? c) : null;
            raw = seg && typeof seg === 'object' && !Array.isArray(seg) ? { ...seg } : {};
        }
        catch {
            raw = {};
        }
        return normalizeImageRefs(raw);
    };
    let loaded = false;
    let loadedDir = '';
    let dirty = false;
    let lastPersistAt = 0;
    const entries = new Map();
    const indexFileOf = (d) => join(d, INDEX_FILE);
    const walFileOf = (d) => join(d, WAL_FILE);
    const badFileOf = (d) => join(d, BAD_FILE);
    const dataDirOf = (d) => dirname(resolve(d));
    const reset = () => {
        entries.clear();
        dirty = false;
        lastPersistAt = 0;
    };
    const snapshotOf = () => {
        const out = { v: 1, updatedAt: resolveNow(), entries: {} };
        for (const [k, e] of entries)
            out.entries[k] = { ...e };
        return out;
    };
    const truncateWal = (d) => {
        const wal = walFileOf(d);
        const tmp = join(d, COMPACT_TMP);
        try {
            if (!fs.existsSync(wal))
                return;
            fs.renameSync(wal, tmp);
            try {
                fs.unlinkSync(tmp);
            }
            catch { }
        }
        catch (e) {
            if (e?.code !== 'ENOENT')
                warn('图片引用索引 WAL 截断失败（留待下次回放）');
        }
    };
    const persist = (d) => {
        if (!d)
            return false;
        try {
            fs.mkdirSync(d, { recursive: true });
            writeJsonAtomic(indexFileOf(d), snapshotOf(), { indent: 2, newline: false, mode: 0o600 });
            truncateWal(d);
            dirty = false;
            lastPersistAt = resolveNow();
            return true;
        }
        catch (e) {
            warn(`图片引用索引快照写入失败（不影响本轮）：${String(e?.code || 'error')}`);
            return false;
        }
    };
    const appendWalLine = (d, obj) => {
        try {
            const line = JSON.stringify(obj);
            if (!line || line.length > MAX_WAL_LINE)
                return false;
            fs.mkdirSync(d, { recursive: true });
            const wal = walFileOf(d);
            fs.appendFileSync(wal, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
            if (process.platform !== 'win32') {
                try {
                    fs.chmodSync(wal, 0o600);
                }
                catch { }
            }
            return true;
        }
        catch (e) {
            warn(`图片引用索引 WAL 追加失败（不影响本轮）：${String(e?.code || 'error')}`);
            return false;
        }
    };
    const backupBadIndex = (d) => {
        try {
            const idx = indexFileOf(d);
            const bad = badFileOf(d);
            if (!fs.existsSync(bad)) {
                try {
                    fs.copyFileSync(idx, bad);
                }
                catch { }
            }
            try {
                fs.unlinkSync(idx);
            }
            catch { }
        }
        catch { }
    };
    /** 装载 index.json；返回被丢弃的脏条目数。损坏/形状不对 → 空表 + `.bad` 备份（最多一份） */
    const loadIndex = (d) => {
        const idx = indexFileOf(d);
        let text = '';
        try {
            text = fs.readFileSync(idx, 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                return 0;
            warn('图片引用索引读不到（按空索引继续）');
            return 0;
        }
        let parsed;
        try {
            parsed = JSON.parse(text);
        }
        catch {
            warn('图片引用索引损坏（按空索引继续，已保留 .bad）');
            backupBadIndex(d);
            return 0;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
            || parsed.v !== 1 || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
            warn('图片引用索引形状不对（按空索引继续，已保留 .bad）');
            backupBadIndex(d);
            return 0;
        }
        let dropped = 0;
        for (const key of Object.keys(parsed.entries)) {
            if (!HEX32.test(key)) {
                dropped += 1;
                continue;
            }
            const e = sanitizeEntry(parsed.entries[key]);
            if (!e) {
                dropped += 1;
                continue;
            }
            entries.set(key, e);
        }
        return dropped;
    };
    /** 回放 WAL（幂等覆盖）；残行/非法行跳过并只记行数（不打印内容） */
    const replayWal = (d) => {
        let text = '';
        try {
            text = fs.readFileSync(walFileOf(d), 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                return 0;
            warn('图片引用索引 WAL 读不到（按空 WAL 继续）');
            return 0;
        }
        let applied = 0;
        let badLines = 0;
        for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line)
                continue;
            if (line.length > MAX_WAL_LINE) {
                badLines += 1;
                continue;
            }
            let obj;
            try {
                obj = JSON.parse(line);
            }
            catch {
                badLines += 1;
                continue;
            }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.k !== 'string' || !HEX32.test(obj.k)) {
                badLines += 1;
                continue;
            }
            if (obj.op === 'put') {
                const e = sanitizeEntry(obj.e);
                if (!e) {
                    badLines += 1;
                    continue;
                }
                entries.set(obj.k, e);
                applied += 1;
            }
            else if (obj.op === 'del') {
                entries.delete(obj.k);
                applied += 1;
            }
            else {
                badLines += 1;
            }
        }
        if (badLines > 0)
            warn(`图片引用索引 WAL 发现 ${badLines} 行无法解析（已跳过）`);
        return applied;
    };
    const ttlMsOf = (cfg) => Math.max(1, Number(cfg?.ttlDays) || 30) * DAY_MS;
    const maxEntriesOf = (cfg) => Math.max(1, Number(cfg?.maxEntries) || 2000);
    /** 惰性清理：先按 at 过期（TTL），再超 maxEntries 按 at 淘汰最旧（并列保新插入） */
    const pruneInternal = (d, cfg, nowMs) => {
        if (!d || !entries.size)
            return 0;
        const ttlMs = ttlMsOf(cfg);
        let removed = 0;
        for (const [k, e] of [...entries]) {
            if (nowMs - e.at >= ttlMs) {
                if (appendWalLine(d, { op: 'del', k }))
                    entries.delete(k);
                else
                    entries.delete(k);
                removed += 1;
            }
        }
        const max = maxEntriesOf(cfg);
        if (entries.size > max) {
            const ordered = [...entries.entries()]
                .map(([k, e], i) => ({ k, at: e.at, i }))
                .sort((x, y) => (x.at - y.at) || (x.i - y.i));
            for (const row of ordered.slice(0, entries.size - max)) {
                appendWalLine(d, { op: 'del', k: row.k });
                entries.delete(row.k);
                removed += 1;
            }
        }
        if (removed > 0)
            dirty = true;
        return removed;
    };
    /** 按需装载（dir 变更自动切目录并落盘旧目录）；手动 prune 过期/超限 */
    const ensureLoaded = () => {
        const cfg = readCfg();
        if (!cfg.enabled)
            return '';
        const d = resolveDir();
        if (!d)
            return '';
        if (loaded && loadedDir === d)
            return d;
        if (loaded && loadedDir && dirty)
            persist(loadedDir);
        loaded = true;
        loadedDir = d;
        reset();
        const dropped = loadIndex(d);
        const replayed = replayWal(d);
        if (dropped > 0 || replayed > 0)
            dirty = true;
        const removed = pruneInternal(d, cfg, resolveNow());
        if (removed > 0)
            dirty = true;
        if (dirty)
            persist(d);
        return d;
    };
    const maybePruneOnRead = (d, cfg) => {
        const removed = pruneInternal(d, cfg, resolveNow());
        if (removed > 0)
            persist(d);
        return removed;
    };
    const normalizeItem = (item, baseAt, nowMs) => {
        if (!item || typeof item !== 'object' || Array.isArray(item))
            return null;
        let appid = cleanAppId(item.appid ?? item.a ?? item.appId ?? item.app_id);
        let fileid = cleanFileId(item.fileid ?? item.f ?? item.fileId ?? item.file_id);
        const att = item.attachment && typeof item.attachment === 'object' ? item.attachment : null;
        if (!appid && att)
            appid = cleanAppId(att.appId ?? att.appid ?? att.app_id);
        if (!fileid && att)
            fileid = cleanFileId(att.fileId ?? att.file_id ?? att.fileid);
        const url = item.url ?? att?.url;
        if (!appid && url)
            appid = extractQqAppIdFromUrl(url);
        if (!fileid && url)
            fileid = extractQqFileIdFromUrl(url);
        if (!appid || !fileid)
            return null;
        let sha16 = cleanSha16(item.sha16 ?? item.c ?? item.sha);
        if (!sha16) {
            let buf = null;
            if (Buffer.isBuffer(item.buf))
                buf = item.buf;
            else if (Buffer.isBuffer(item.data))
                buf = item.data;
            else if (typeof item.data === 'string' && item.data) {
                try {
                    const b64 = item.data.replace(/^data:[^;]+;base64,/, '');
                    const b = Buffer.from(b64, 'base64');
                    if (b.length > 0)
                        buf = b;
                }
                catch { }
            }
            if (!buf && typeof item.path === 'string' && item.path) {
                try {
                    const st = fs.statSync(item.path);
                    if (st.isFile() && st.size > 0)
                        buf = fs.readFileSync(item.path);
                }
                catch { }
            }
            if (!buf || !buf.length)
                return null;
            sha16 = sha1Hex16(buf);
            if (!cleanSha16(sha16))
                return null;
        }
        const rawSrc = item.src !== undefined ? item.src : item.from;
        const src = rawSrc === 'quote' ? 'quote' : 'self';
        let slotRaw = item.slot;
        if (slotRaw === undefined || slotRaw === null) {
            const idx = Number(item.index);
            if (Number.isFinite(idx))
                slotRaw = idx + 1;
        }
        const slot = cleanSlot(slotRaw);
        const at = cleanAt(item.at, baseAt);
        const p = cleanRelPath(item.p ?? item.path ?? item.pathRel);
        return {
            a: appid,
            f: fileid,
            c: sha16,
            w: cleanDim(item.width ?? item.w),
            h: cleanDim(item.height ?? item.h),
            s: cleanDim(item.size ?? item.s),
            at: Number.isFinite(at) ? at : baseAt,
            src,
            slot,
            p,
        };
    };
    /** 记录一条消息里的图片引用（同 key 幂等覆盖；只接受 appid+fileid+sha16 齐全的项） */
    function record(input = {}) {
        try {
            const cfg = readCfg();
            if (!cfg.enabled)
                return { added: 0, skipped: 'disabled' };
            const chatId = String(input?.chatId ?? input?.chat ?? '').trim();
            const msgId = String(input?.msgId ?? '').trim();
            if (!chatId || !msgId)
                return { added: 0, skipped: 'no-key' };
            const d = ensureLoaded();
            if (!d)
                return { added: 0, skipped: 'no-dir' };
            const nowMs = resolveNow();
            const baseAt = cleanAt(input?.at, nowMs);
            const images = Array.isArray(input?.images) ? input.images : [];
            let accepted = 0;
            let newKeys = 0;
            for (const item of images) {
                const e = normalizeItem(item, baseAt, nowMs);
                if (!e)
                    continue;
                const k = keyOf(chatId, msgId, e.slot);
                if (!appendWalLine(d, { op: 'put', k, e }))
                    continue;
                const existed = entries.has(k);
                entries.set(k, e);
                accepted += 1;
                if (!existed)
                    newKeys += 1;
            }
            if (accepted === 0)
                return { added: 0, skipped: 'no-ref' };
            dirty = true;
            pruneInternal(d, cfg, nowMs);
            const now = resolveNow();
            if (!lastPersistAt || now - lastPersistAt >= SNAPSHOT_MIN_MS)
                persist(d);
            return { added: newKeys, skipped: '' };
        }
        catch (e) {
            warn(`图片引用索引记录异常（不影响本轮）：${String(e?.code || 'error')}`);
            return { added: 0, skipped: 'error' };
        }
    }
    /** 按 chatId/msgId/slot（1 起）查引用；不返回也不记录明文 key 来源 */
    function lookup({ chatId, msgId, slot } = {}) {
        try {
            const cfg = readCfg();
            if (!cfg.enabled)
                return null;
            const cid = String(chatId ?? '').trim();
            const mid = String(msgId ?? '').trim();
            if (!cid || !mid)
                return null;
            const d = ensureLoaded();
            if (!d)
                return null;
            maybePruneOnRead(d, cfg);
            const k = keyOf(cid, mid, cleanSlot(slot));
            const e = entries.get(k);
            return e ? refView(k, e) : null;
        }
        catch {
            return null;
        }
    }
    /** 由本地图片路径（绝对或相对 dataDir）反查最新同 sha 的引用 */
    function lookupByPath(absOrRelPath) {
        try {
            const cfg = readCfg();
            if (!cfg.enabled)
                return null;
            const raw = String(absOrRelPath ?? '').trim().replace(/\\/g, '/');
            if (!raw)
                return null;
            const d = ensureLoaded();
            if (!d)
                return null;
            maybePruneOnRead(d, cfg);
            const base = raw.split('/').pop() || '';
            const m = /^([0-9a-f]{16})\.[A-Za-z0-9]+$/.exec(base.toLowerCase());
            const pickLatest = (list) => {
                let best = null;
                for (const row of list) {
                    if (!best || row[1].at > best[1].at)
                        best = row;
                }
                return best;
            };
            if (m) {
                const hit = pickLatest([...entries.entries()].filter(([, e]) => e.c === m[1]));
                if (hit)
                    return refView(hit[0], hit[1]);
            }
            const rel = cleanRelPath(raw);
            if (rel) {
                const hit = pickLatest([...entries.entries()].filter(([, e]) => e.p && e.p === rel));
                if (hit)
                    return refView(hit[0], hit[1]);
            }
            return null;
        }
        catch {
            return null;
        }
    }
    /** 计数统计（不含任何原值）：enabled / entries / canRebuild / bytes */
    function stats() {
        const cfg = readCfg();
        if (!cfg.enabled)
            return { enabled: false, entries: 0, canRebuild: 0, bytes: 0 };
        try {
            const d = ensureLoaded();
            if (!d)
                return { enabled: true, entries: 0, canRebuild: 0, bytes: 0 };
            maybePruneOnRead(d, cfg);
            let canRebuild = 0;
            for (const e of entries.values()) {
                if (e.a && e.f && e.c)
                    canRebuild += 1;
            }
            const bytes = entries.size ? Buffer.byteLength(JSON.stringify(snapshotOf()), 'utf8') : 0;
            return { enabled: true, entries: entries.size, canRebuild, bytes };
        }
        catch {
            return { enabled: true, entries: 0, canRebuild: 0, bytes: 0 };
        }
    }
    /** 手动惰性清理（过期 TTL + 超 maxEntries），有删除则立即落盘 */
    function prune() {
        try {
            const cfg = readCfg();
            if (!cfg.enabled)
                return { removed: 0 };
            const d = ensureLoaded();
            if (!d)
                return { removed: 0 };
            const removed = pruneInternal(d, cfg, resolveNow());
            if (removed > 0)
                persist(d);
            return { removed };
        }
        catch {
            return { removed: 0 };
        }
    }
    const mapFetchReason = (e, raw) => {
        const allowed = ['not-found', 'expired', 'deleted', 'timeout', 'unsupported', 'rebuild-unavailable'];
        const r = typeof raw?.reason === 'string' ? raw.reason : '';
        if (allowed.includes(r))
            return r;
        const er = typeof e?.reason === 'string' ? e.reason : '';
        if (allowed.includes(er))
            return er;
        const code = String(e?.code ?? '').toLowerCase();
        if (e?.name === 'AbortError' || code === 'etimedout' || code === 'timeout' || /timeout|timed out|aborted/i.test(String(e?.message ?? ''))) {
            return 'timeout';
        }
        return 'fetch-failed';
    };
    const localTargetOf = (d, rawPath) => {
        if (isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath))
            return resolve(rawPath);
        return resolve(dataDirOf(d), rawPath.replace(/\\/g, '/'));
    };
    const safeWriteTarget = (d, target) => {
        try {
            const imagesDir = resolve(join(dataDirOf(d), 'images'));
            const t = resolve(target);
            if (t !== join(imagesDir, basename(t)))
                return false;
            const name = basename(t);
            if (!name || name === '.' || name === '..' || !/^[A-Za-z0-9._-]+$/.test(name))
                return false;
            return t.startsWith(imagesDir + sep);
        }
        catch {
            return false;
        }
    };
    /**
     * 重建/取回本地图：本地文件仍在（size>0）直接 ok 不联网；否则按索引 + 注入 fetcher 取字节，
     * 校验魔数与 sha16 后原子写回原路径。默认 fetcher=null → `rebuild-unavailable`。
     */
    async function rehydrate({ path: rawPath, fetcher } = {}) {
        const p = String(rawPath ?? '').trim();
        if (!p)
            return { ok: false, reason: 'no-ref' };
        const d = (() => {
            try {
                return resolveDir() || '';
            }
            catch {
                return '';
            }
        })();
        const target = d ? localTargetOf(d, p) : resolve(p);
        try {
            const st = fs.statSync(target);
            if (st.isFile() && st.size > 0)
                return { ok: true, path: target };
        }
        catch { }
        const ref = lookupByPath(p);
        if (!ref)
            return { ok: false, reason: 'no-ref' };
        const fn = typeof fetcher === 'function' ? fetcher : null;
        if (!fn)
            return { ok: false, reason: 'rebuild-unavailable' };
        let raw;
        try {
            raw = await fn({ appid: ref.appid, fileid: ref.fileid, timeoutMs: 15000, sha16: ref.sha16 });
        }
        catch (e) {
            return { ok: false, reason: mapFetchReason(e) };
        }
        let buf = null;
        if (Buffer.isBuffer(raw))
            buf = raw;
        else if (raw && typeof raw === 'object') {
            if (raw.ok === false)
                return { ok: false, reason: mapFetchReason(null, raw) };
            if (Buffer.isBuffer(raw.buf))
                buf = raw.buf;
            else if (Buffer.isBuffer(raw.buffer))
                buf = raw.buffer;
            else if (Buffer.isBuffer(raw.data))
                buf = raw.data;
            else if (typeof raw.data === 'string' && raw.data) {
                try {
                    buf = Buffer.from(raw.data.replace(/^data:[^;]+;base64,/, ''), 'base64');
                }
                catch { }
            }
        }
        if (!Buffer.isBuffer(buf) || buf.length === 0)
            return { ok: false, reason: 'bad-image' };
        if (!sniffImageType(buf))
            return { ok: false, reason: 'bad-image' };
        if (sha1Hex16(buf) !== ref.sha16)
            return { ok: false, reason: 'sha-mismatch' };
        if (!d || !safeWriteTarget(d, target))
            return { ok: false, reason: 'bad-path' };
        try {
            fs.mkdirSync(dirname(target), { recursive: true });
            writeFileAtomic(target, buf, { mode: 0o600 });
        }
        catch (e) {
            warn(`图片引用重建写回失败：${String(e?.code || 'error')}`);
            return { ok: false, reason: 'write-failed' };
        }
        return { ok: true, path: target };
    }
    /** 退出/卸载：flush 快照并截断 WAL（关闭态不写盘） */
    function dispose() {
        try {
            if (loaded && loadedDir && dirty && readCfg().enabled)
                persist(loadedDir);
        }
        catch { }
        loaded = false;
        loadedDir = '';
        reset();
    }
    return { record, lookup, lookupByPath, stats, prune, rehydrate, dispose };
}
