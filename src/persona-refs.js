/**
 * U41 批 A · 人格参考图素材存储（纯本地 fs，无网络）。
 *
 * 定位：
 *   · 落盘在 `<dataDir>/personas/.refs/<safePersonaId>/`，与 `.supplements` 侧车同口径，
 *     **不改 personas/<id>.md 一字节**、不污染人格列表；
 *   · `index.json`：`{ v:1, images:[{ id, file, sha256, bytes, mime, note, reference, at }] }`；
 *   · 图片按内容寻址 `<sha256 前 16 hex>.<ext>`，同图重复上传不重复占位；
 *   · 格式只收 PNG / JPEG / WebP，按**魔数**判定（不认扩展名与 Content-Type）；
 *   · 单张解码后 ≤ 5MB、每人格 ≤ 8 张；`reference:false` 保留文件但工具视图不返回；
 *   · 图片先写同目录 `*.tmp-<pid>` 再 rename；元数据用 `writeFileAtomic`；
 *   · `index.json` 损坏按空列表处理、不抛；`readRefsForTool` 逐张复核魔数与大小，坏图跳过。
 *
 * 本模块不碰网络、不碰模型、不碰审计；供 host.ts / 测试注入临时目录。
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
import { assertSafePersonaId, isSafePersonaId } from './persona-supplement.js';
export const MAX_REF_BYTES = 5 * 1024 * 1024;
export const MAX_REFS = 8;
export const MAX_REF_NOTE_CHARS = 60;
export const MAX_TOOL_REFS = 5;
export const REF_INDEX_VERSION = 1;
const EXT_OF_MIME = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
});
const MIME_OF_EXT = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    webp: 'image/webp',
});
/** 图片文件名：内容寻址（sha256 前 16 hex + 固定后缀），不接受调用方拼路径 */
const REF_FILE_RE = /^[0-9a-f]{16}\.(png|jpg|webp)$/;
/** imageId：16–32 位 hex（只查表，不拼路径） */
const REF_ID_RE = /^[0-9a-f]{16,32}$/;
/** 上传只收 data:image/(png|jpeg|webp);base64,<base64>（拒 SVG/HTML/脚本） */
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
/** 按魔数判定图片类型；不认识返回空串（GIF / SVG / 随机字节一律拒）。 */
export function sniffImageMime(buf) {
    const b = Buffer.isBuffer(buf) ? buf : (buf instanceof Uint8Array ? Buffer.from(buf) : null);
    if (!b || b.length < 4)
        return '';
    if (b.length >= 8
        && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
        && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a)
        return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
        return 'image/jpeg';
    if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') {
        return 'image/webp';
    }
    return '';
}
/** 备注清洗：去控制字符、压缩空白、截到 ≤60 字（codepoint 口径） */
export function cleanRefNote(raw) {
    const s = String(raw ?? '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return Array.from(s).slice(0, MAX_REF_NOTE_CHARS).join('');
}
/**
 * 解析上传输入（dataUrl 或 buffer），返回 `{ ok, buffer, mime }` 或 `{ ok:false, reason, message }`。
 * 先看大小再判魔数（避免对超大垃圾做多余判断）；魔数是唯一可信的格式依据。
 */
function parseImageInput(input) {
    const src = input && typeof input === 'object' ? input : {};
    let buf = null;
    if (Buffer.isBuffer(src.buffer))
        buf = src.buffer;
    else if (src.buffer instanceof Uint8Array)
        buf = Buffer.from(src.buffer);
    else if (typeof src.dataUrl === 'string') {
        const m = DATA_URL_RE.exec(src.dataUrl);
        if (!m)
            return { ok: false, reason: 'bad_data_url', message: '只收 PNG / JPEG / WebP 的 dataURL（data:image/…;base64,…）' };
        const b64 = m[2];
        if (!b64 || /=[^=]/.test(b64)) {
            return { ok: false, reason: 'bad_data_url', message: '图片数据不是合法的 base64' };
        }
        try {
            buf = Buffer.from(b64, 'base64');
        }
        catch {
            return { ok: false, reason: 'bad_data_url', message: '图片数据解不开' };
        }
    }
    else {
        return { ok: false, reason: 'bad_input', message: '缺图片数据（dataUrl 或 buffer）' };
    }
    if (!buf || !buf.length)
        return { ok: false, reason: 'empty', message: '图片是空的' };
    if (buf.length > MAX_REF_BYTES) {
        return { ok: false, reason: 'too_large', message: `单张最多 ${MAX_REF_BYTES / (1024 * 1024)}MB` };
    }
    const mime = sniffImageMime(buf);
    if (!mime)
        return { ok: false, reason: 'bad_format', message: '只收 PNG / JPEG / WebP 图片（按文件内容判定）' };
    return { ok: true, buffer: buf, mime };
}
/**
 * 创建人格参考图存储。
 *
 * @param {object} [o]
 * @param {string|(() => string)} o.dataDir 数据目录（与 config.dataDir 同口径）
 */
export function createPersonaRefs({ dataDir } = {}) {
    const dataRoot = typeof dataDir === 'function' ? dataDir : () => String(dataDir ?? '');
    const refsRoot = () => join(String(dataRoot() || ''), 'personas', '.refs');
    const dirOf = (personaId) => join(refsRoot(), assertSafePersonaId(personaId));
    const indexPathOf = (personaId) => join(dirOf(personaId), 'index.json');
    const emptyIndex = () => ({ v: REF_INDEX_VERSION, images: [] });
    /** 读 index.json：不存在 / 损坏 / 形状不对一律返回空列表，不抛 */
    function readIndex(personaId) {
        let raw = '';
        try {
            raw = fs.readFileSync(indexPathOf(personaId), 'utf8');
        }
        catch {
            return emptyIndex();
        }
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return emptyIndex();
        }
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.images))
            return emptyIndex();
        const images = [];
        for (const it of parsed.images) {
            if (!it || typeof it !== 'object')
                continue;
            const id = String(it.id ?? '');
            const file = String(it.file ?? '');
            if (!REF_ID_RE.test(id) || !REF_FILE_RE.test(file))
                continue;
            if (!file.startsWith(`${id}.`))
                continue;
            const ext = file.slice(file.lastIndexOf('.') + 1);
            const mime = MIME_OF_EXT[ext] || '';
            if (!mime)
                continue;
            const bytes = Number(it.bytes);
            images.push({
                id,
                file,
                sha256: typeof it.sha256 === 'string' ? it.sha256 : '',
                bytes: Number.isFinite(bytes) && bytes > 0 ? Math.trunc(bytes) : 0,
                mime,
                note: cleanRefNote(it.note),
                reference: it.reference !== false,
                at: Number.isFinite(Number(it.at)) ? Number(it.at) : 0,
            });
        }
        return { v: REF_INDEX_VERSION, images };
    }
    function writeIndex(personaId, idx) {
        const payload = { v: REF_INDEX_VERSION, images: idx.images || [] };
        writeFileAtomic(indexPathOf(personaId), `${JSON.stringify(payload, null, 2)}\n`);
    }
    /** 图片写入：同目录 `*.tmp-<pid>` 再 rename（元数据不写半截） */
    function writeImageFile(dir, file, buf) {
        const target = join(dir, file);
        try {
            const st = fs.statSync(target);
            if (st.isFile() && st.size === buf.length)
                return target;
        }
        catch { }
        const tmp = join(dir, `${file}.tmp-${process.pid}-${randomBytes(3).toString('hex')}`);
        try {
            fs.writeFileSync(tmp, buf);
            fs.renameSync(tmp, target);
            return target;
        }
        catch (e) {
            try {
                fs.rmSync(tmp, { force: true });
            }
            catch { }
            throw e;
        }
    }
    /** 列出一个人的参考图（元数据副本；非法 id 返回空列表） */
    function list(personaId) {
        if (!isSafePersonaId(personaId))
            return [];
        return readIndex(personaId).images.map((it) => ({ ...it }));
    }
    /**
     * 上传一张参考图。
     * 成功返回 `{ ok:true, duplicate?, image, images }`；失败返回 `{ ok:false, reason, message }`。
     */
    function upload(personaId, input = {}) {
        if (!isSafePersonaId(personaId)) {
            return { ok: false, reason: 'invalid_id', message: '非法的 personaId' };
        }
        const id = String(personaId);
        const parsed = parseImageInput(input);
        if (!parsed.ok)
            return parsed;
        const buf = parsed.buffer;
        const mime = parsed.mime;
        const sha256 = createHash('sha256').update(buf).digest('hex');
        const imageId = sha256.slice(0, 16);
        const file = `${imageId}.${EXT_OF_MIME[mime]}`;
        const idx = readIndex(id);
        const existing = idx.images.find((it) => it.id === imageId || it.sha256 === sha256);
        const note = cleanRefNote(input?.note);
        if (existing) {
            /** 同图重复上传不重复占位；带新备注时只更新备注 */
            if (note && note !== existing.note) {
                existing.note = note;
                writeIndex(id, idx);
            }
            return {
                ok: true, duplicate: true, image: { ...existing },
                images: idx.images.map((it) => ({ ...it })),
            };
        }
        if (idx.images.length >= MAX_REFS) {
            return { ok: false, reason: 'limit', message: `每个人格最多 ${MAX_REFS} 张参考图` };
        }
        const dir = dirOf(id);
        fs.mkdirSync(dir, { recursive: true });
        writeImageFile(dir, file, buf);
        const entry = {
            id: imageId,
            file,
            sha256,
            bytes: buf.length,
            mime,
            note,
            reference: true,
            at: Date.now(),
        };
        idx.images.push(entry);
        writeIndex(id, idx);
        return {
            ok: true, image: { ...entry },
            images: idx.images.map((it) => ({ ...it })),
        };
    }
    /** 改备注 / 「作为参考图」开关 */
    function save(personaId, imageId, patch = {}) {
        if (!isSafePersonaId(personaId)) {
            return { ok: false, reason: 'invalid_id', message: '非法的 personaId' };
        }
        const id = String(personaId);
        const iid = String(imageId ?? '');
        if (!REF_ID_RE.test(iid))
            return { ok: false, reason: 'bad_image_id', message: '非法的 imageId' };
        const idx = readIndex(id);
        const hit = idx.images.find((it) => it.id === iid);
        if (!hit)
            return { ok: false, reason: 'not_found', message: '没有这张参考图' };
        if (patch && Object.prototype.hasOwnProperty.call(patch, 'note')) {
            hit.note = cleanRefNote(patch.note);
        }
        if (patch && Object.prototype.hasOwnProperty.call(patch, 'reference')) {
            hit.reference = patch.reference !== false;
        }
        writeIndex(id, idx);
        return {
            ok: true, image: { ...hit },
            images: idx.images.map((it) => ({ ...it })),
        };
    }
    /** 删除一张参考图：删文件 + 元数据项 */
    function deleteRef(personaId, imageId) {
        if (!isSafePersonaId(personaId)) {
            return { ok: false, reason: 'invalid_id', message: '非法的 personaId' };
        }
        const id = String(personaId);
        const iid = String(imageId ?? '');
        if (!REF_ID_RE.test(iid))
            return { ok: false, reason: 'bad_image_id', message: '非法的 imageId' };
        const idx = readIndex(id);
        const at = idx.images.findIndex((it) => it.id === iid);
        if (at < 0)
            return { ok: false, reason: 'not_found', message: '没有这张参考图' };
        const [removed] = idx.images.splice(at, 1);
        writeIndex(id, idx);
        const stillUsed = idx.images.some((it) => it.file === removed.file);
        if (!stillUsed) {
            try {
                fs.rmSync(join(dirOf(id), removed.file), { force: true });
            }
            catch { }
        }
        return {
            ok: true, removed: { ...removed },
            images: idx.images.map((it) => ({ ...it })),
        };
    }
    /** 删人格时级联清掉整个 `.refs/<id>/` 目录 */
    function removeAll(personaId) {
        if (!isSafePersonaId(personaId)) {
            return { ok: false, reason: 'invalid_id', message: '非法的 personaId' };
        }
        const dir = dirOf(personaId);
        const existed = fs.existsSync(dir);
        try {
            fs.rmSync(dir, { recursive: true, force: true });
        }
        catch (e) {
            return { ok: false, reason: 'remove_failed', message: `清理参考图失败：${e?.message ?? e}` };
        }
        return { ok: true, removed: existed };
    }
    /**
     * 工具视图：只返回 `reference !== false` 的前 `limit` 张（默认 3、上限 5）。
     * 逐张复核魔数与大小（≤5MB、非空），文件缺失 / 损坏跳过不抛。
     */
    function readRefsForTool(personaId, limit = 3) {
        if (!isSafePersonaId(personaId))
            return [];
        const id = String(personaId);
        let n = Number(limit);
        if (!Number.isFinite(n))
            n = 3;
        n = Math.min(MAX_TOOL_REFS, Math.max(1, Math.trunc(n)));
        const idx = readIndex(id);
        const out = [];
        for (const it of idx.images) {
            if (out.length >= n)
                break;
            if (it.reference === false)
                continue;
            try {
                const filePath = join(dirOf(id), it.file);
                const st = fs.statSync(filePath);
                if (!st.isFile() || st.size <= 0 || st.size > MAX_REF_BYTES)
                    continue;
                const buf = fs.readFileSync(filePath);
                if (!buf.length || buf.length > MAX_REF_BYTES)
                    continue;
                const mime = sniffImageMime(buf);
                if (!mime)
                    continue;
                out.push({
                    id: it.id,
                    note: it.note,
                    reference: true,
                    bytes: buf.length,
                    mime,
                    buffer: buf,
                });
            }
            catch {
                /* 文件被手删 / 读不动：跳过该张，不抛 */
            }
        }
        return out;
    }
    /**
     * 按元数据查表取一张图的元信息 + 绝对路径（供 `/personas/refs/file` 用）。
     * 文件缺失、大小越界、魔数不合法一律返回 null；`Content-Type` 以魔数为准。
     */
    function readFileMeta(personaId, imageId) {
        if (!isSafePersonaId(personaId))
            return null;
        const id = String(personaId);
        const iid = String(imageId ?? '');
        if (!REF_ID_RE.test(iid))
            return null;
        const idx = readIndex(id);
        const hit = idx.images.find((it) => it.id === iid);
        if (!hit)
            return null;
        try {
            const dir = dirOf(id);
            const filePath = join(dir, hit.file);
            const st = fs.statSync(filePath);
            if (!st.isFile() || st.size <= 0 || st.size > MAX_REF_BYTES)
                return null;
            const fd = fs.openSync(filePath, 'r');
            let head;
            try {
                const chunk = Buffer.alloc(16);
                const n = fs.readSync(fd, chunk, 0, 16, 0);
                head = chunk.subarray(0, n);
            }
            finally {
                fs.closeSync(fd);
            }
            const mime = sniffImageMime(head);
            if (!mime)
                return null;
            return { ...hit, mime, path: filePath };
        }
        catch {
            return null;
        }
    }
    return {
        list,
        upload,
        save,
        delete: deleteRef,
        removeAll,
        readRefsForTool,
        readFileMeta,
    };
}
