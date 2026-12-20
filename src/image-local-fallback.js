/**
 * U67b P-3：本地账本媒体回填（零网络）。
 *
 * 只做一件事：已知图片内容哈希 `sha16`（197 索引 entry.c），在框架账本
 * 媒体目录 `<mediaDir>/<yyyymmdd>/<sha16>.<ext>`（`ledger.saveImages=true`
 * 时的框架留档布局）里按日期倒序找最新一份，校验文件类型/大小/魔数/sha1_16
 * 后把字节交回给 `image-refs.rehydrate` 写回 `images/`。
 *
 * 安全边界：
 *   · 输入只接受 `sha16`、绝对路径 `mediaDir`、`maxBytes`（默认 20MB）；
 *   · 只扫 `mediaDir/<8位数字>/` 一层，不递归、不跟随符号链接（日期目录与
 *     候选文件都先 `lstat` 拒绝链接/非普通文件）；
 *   · 先校验大小再读，读后按魔数（PNG/JPEG/GIF/WebP，与 197 同口径）与
 *     `sha1_16` 双重校验；任何失败只回固定 reason，不含真实路径/文件名/内容；
 *   · 全程 try/catch 不抛错，不写盘、不删文件、无定时器、不碰全局。
 *
 * `createLocalFallbackFetcher` 是给宿主 `rehydrate` 用的 fetcher 适配层：
 * 每次调用懒取框架 `ledger.mediaPaths`（成功拿到的 mediaDir 在内存里短缓存
 * 60 秒，无定时器），失败/旧框架/留档关闭/目录缺失一律降级 `unsupported`，
 * 只记一次固定文案 warn（绝不含 fileid/路径/目录）。
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
const HEX16 = /^[0-9a-f]{16}$/;
const DAY_RE = /^\d{8}$/;
/** 允许的扩展名与内容类型（框架落盘后缀可能是 jpg，也接受 jpeg） */
const ALLOWED_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
const ALLOWED_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const sha1Hex16 = (buf) => createHash('sha1').update(buf).digest('hex').slice(0, 16);
/**
 * 魔数识别（与 197 / `roost-payload.guessMime` 同口径：PNG/JPEG/GIF/WebP）。
 * 只认字节头，不信任扩展名。
 */
function magicOf(buf) {
    if (!buf || buf.length < 12)
        return '';
    if (buf[0] === 0xff && buf[1] === 0xd8)
        return 'image/jpeg';
    if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG')
        return 'image/png';
    if (buf.toString('latin1', 0, 3) === 'GIF')
        return 'image/gif';
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP')
        return 'image/webp';
    return '';
}
/**
 * 在本地账本媒体目录里按 `sha16` 找回一份图片字节。
 *
 * 日期目录按目录名（`yyyymmdd`）倒序；同一日期里按固定扩展名顺序取第一份。
 * **最新日期中一旦出现候选文件，就以它为准**：校验失败（符号链接/非图/超限/
 * 哈希不符）直接返回失败，不继续回退到更老日期（避免被篡改的新副本悄悄
 * 盖过旧副本；报告与测试均按此规则）。
 *
 * @param {{ sha16: string, mediaDir: string, maxBytes?: number }} opts
 */
export function findLocalImage(opts = {}) {
    try {
        const sha16 = typeof opts?.sha16 === 'string' ? opts.sha16 : '';
        if (!HEX16.test(sha16))
            return { ok: false, reason: 'bad-params' };
        const rawMax = opts?.maxBytes;
        const maxBytes = rawMax === undefined ? DEFAULT_MAX_BYTES : Number(rawMax);
        if (!Number.isFinite(maxBytes) || !Number.isInteger(maxBytes) || maxBytes <= 0) {
            return { ok: false, reason: 'bad-params' };
        }
        const rawDir = opts?.mediaDir;
        if (typeof rawDir !== 'string' || !rawDir || rawDir.includes('\0') || !isAbsolute(rawDir)) {
            return { ok: false, reason: 'bad-params' };
        }
        const mediaDir = resolve(rawDir);
        let rootStat;
        try {
            rootStat = fs.statSync(mediaDir);
        }
        catch {
            return { ok: false, reason: 'unsupported' };
        }
        if (!rootStat.isDirectory())
            return { ok: false, reason: 'unsupported' };
        let dayNames;
        try {
            dayNames = fs.readdirSync(mediaDir);
        }
        catch {
            return { ok: false, reason: 'unsupported' };
        }
        const days = dayNames.filter((n) => DAY_RE.test(n)).sort().reverse();
        for (const day of days) {
            const dayPath = join(mediaDir, day);
            let dayStat;
            try {
                dayStat = fs.lstatSync(dayPath);
            }
            catch {
                continue;
            }
            /** 日期目录本身是符号链接/不是目录 → 整目录跳过（不跟随到 mediaDir 外） */
            if (dayStat.isSymbolicLink() || !dayStat.isDirectory())
                continue;
            let names;
            try {
                names = fs.readdirSync(dayPath);
            }
            catch {
                continue;
            }
            for (const ext of ALLOWED_EXTS) {
                const name = `${sha16}.${ext}`;
                if (!names.includes(name))
                    continue;
                const file = join(dayPath, name);
                let st;
                try {
                    st = fs.lstatSync(file);
                }
                catch {
                    return { ok: false, reason: 'unsupported' };
                }
                /** 拒绝符号链接与任何非普通文件（不读链接目标） */
                if (st.isSymbolicLink() || !st.isFile())
                    return { ok: false, reason: 'unsupported' };
                if (st.size <= 0)
                    return { ok: false, reason: 'bad-image' };
                if (st.size > maxBytes)
                    return { ok: false, reason: 'too-large' };
                let buf;
                try {
                    buf = fs.readFileSync(file);
                }
                catch {
                    return { ok: false, reason: 'no-file' };
                }
                if (buf.length === 0)
                    return { ok: false, reason: 'bad-image' };
                if (buf.length > maxBytes)
                    return { ok: false, reason: 'too-large' };
                if (st.size > 0 && buf.length !== st.size)
                    return { ok: false, reason: 'bad-image' };
                const mime = magicOf(buf);
                if (!mime || !ALLOWED_MIME.has(mime))
                    return { ok: false, reason: 'bad-image' };
                if (sha1Hex16(buf) !== sha16)
                    return { ok: false, reason: 'sha-mismatch' };
                return { ok: true, buf, path: file };
            }
        }
        return { ok: false, reason: 'no-file' };
    }
    catch {
        return { ok: false, reason: 'unsupported' };
    }
}
/**
 * 造宿主 `rehydrate` 用的本地回填 fetcher。
 *
 * 输入 `{ rpc, log, maxBytes, cacheMs, now }`；返回 `async (args) => result`，
 * 只读取 `args.sha16`（197 `rehydrate` 会把 entry.c 一并传入），不使用 appid/fileid。
 * 目录来源懒取 `ledger.mediaPaths`：`saveImages!==true` 或 `mediaDir` 缺失/非绝对
 * 路径 → `unsupported`；RPC 失败/旧框架无方法同样降级，不抛、只 warn 一次。
 */
export function createLocalFallbackFetcher(opts = {}) {
    const rpc = typeof opts?.rpc === 'function' ? opts.rpc : null;
    const log = typeof opts?.log === 'function'
        ? opts.log
        : (opts?.log && typeof opts.log.warn === 'function' ? opts.log.warn.bind(opts.log) : null);
    const now = typeof opts?.now === 'function' ? opts.now : () => Date.now();
    const rawMax = opts?.maxBytes;
    const maxBytes = rawMax === undefined ? DEFAULT_MAX_BYTES : Number(rawMax);
    const safeMax = Number.isFinite(maxBytes) && Number.isInteger(maxBytes) && maxBytes > 0
        ? maxBytes
        : DEFAULT_MAX_BYTES;
    const rawCache = Number(opts?.cacheMs);
    const cacheMs = Number.isFinite(rawCache) && rawCache >= 0 ? rawCache : 60_000;
    let cached = null;
    let warned = false;
    const warnOnce = () => {
        if (warned)
            return;
        warned = true;
        try {
            if (log)
                log('图片本地回填不可用（框架图片留档未开启、目录缺失或版本较旧）');
        }
        catch { }
    };
    return async function localFallbackFetcher(args = {}) {
        try {
            const sha16 = typeof args?.sha16 === 'string' ? args.sha16 : '';
            if (!HEX16.test(sha16))
                return { ok: false, reason: 'bad-params' };
            if (!rpc) {
                warnOnce();
                return { ok: false, reason: 'unsupported' };
            }
            let nowMs = Number(now());
            if (!Number.isFinite(nowMs))
                nowMs = Date.now();
            let mediaDir = '';
            if (cached && nowMs - cached.at >= 0 && nowMs - cached.at < cacheMs) {
                mediaDir = cached.mediaDir;
            }
            if (!mediaDir) {
                let r;
                try {
                    r = await rpc('ledger.mediaPaths', {}, { timeout: 4000 });
                }
                catch {
                    cached = null;
                    warnOnce();
                    return { ok: false, reason: 'unsupported' };
                }
                /** 容错 `{ data: { mediaDir, saveImages } }` 包裹（与 198/201 口径一致） */
                const payload = r && typeof r === 'object' && r.data && typeof r.data === 'object' ? r.data : r;
                const dir = typeof payload?.mediaDir === 'string' ? payload.mediaDir : '';
                const saveImages = payload?.saveImages === true;
                if (!saveImages || !dir || dir.includes('\0') || !isAbsolute(dir)) {
                    cached = null;
                    warnOnce();
                    return { ok: false, reason: 'unsupported' };
                }
                cached = { at: nowMs, mediaDir: dir };
                mediaDir = dir;
            }
            const res = findLocalImage({ sha16, mediaDir, maxBytes: safeMax });
            if (res.ok)
                return { ok: true, buf: res.buf };
            if (res.reason === 'unsupported')
                warnOnce();
            return { ok: false, reason: res.reason };
        }
        catch {
            return { ok: false, reason: 'unsupported' };
        }
    };
}
/** 保留给需要校验请求输入形状的调用方（避免 route 与模块两套正则漂移） */
export function isValidLocalSha16(v) {
    return typeof v === 'string' && HEX16.test(v);
}
/** 保留给单元测试/宿主诊断的扩展名白名单（只读常量副本） */
export const LOCAL_FALLBACK_EXTS = Object.freeze([...ALLOWED_EXTS]);
