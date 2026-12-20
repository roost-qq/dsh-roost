/**
 * 一键备份：把数据目录打包成 zip，换电脑时导入，下次启动才换上。
 * ==========================================================
 *
 * ZIP 编码思路来自调研对象 aurabot 的 `src/core/backup.js`（零依赖：
 * `node:zlib` 的 `crc32` / `deflateRawSync` / `inflateRawSync` + 手写
 * local/central/EOCD 头）。我们不引第三方依赖，也不搬它那套 sessions /
 * 市场模块 / workspaceDir 恢复 —— 我们只有一个数据目录。
 *
 * 三条硬规矩（报告 §12.1-A2、交接 §3③）：
 *
 * 1. **恢复不能在运行中做**。插件内存里的配置和状态随时会写回去，把刚
 *    恢复的文件盖掉。所以导入只解到 `.restore/`，`applyPendingRestore()`
 *    必须在 `host.apply()` 里、`loadConfig()` **之前**调用。
 * 2. **被换掉的文件挪到 `backups/pre-restore-<时间戳>/`**，随时能找回，
 *    不删。SQLite 的 `-wal` / `-shm` 也要一起挪：只换主库、留着旧 WAL，
 *    启动时 SQLite 会把旧事务重放到新库上（aurabot 同款坑）。
 * 3. **SQLite 用一致性快照**。运行中直接 copy `journal.sqlite` 可能拿到
 *    写了一半的页；这里用只读连接 `VACUUM INTO` 到临时文件再读，快照
 *    自带已提交数据。快照失败就整份备份失败，不交半成品。
 *
 * 包里不装 logs / 缓存 / 备份自身 / node_modules（见 SKIP），也不装
 * `*.sqlite-wal` / `*.sqlite-shm`（数据已在快照里，带上反而危险）。
 */
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync, } from 'node:fs';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
import { DEFAULTS, currentBotId } from './config.js';
import { EXT_DEFAULT_SCOPES } from './ext-registry.js';
import { checkPath, clearAuthReset, clearRestoreJournal, dataBoundary, moveChecked, readAuthReset, readRestoreJournal, restoreOrderOf, safeRel, unsafePath, writeAuthReset, writeRestoreJournal, } from './backup-boundary.js';
export { safeRel, restoreOrderOf };
export const MANIFEST = 'dsh-roost-backup.json';
export const SCHEMA = 1;
export const APP = 'dsh-roost';
export const BACKUP_PREFIX = 'dsh-roost-backup-';
const MAX_ZIP = 0xfffffff0; // 没做 zip64，超过 4GB 明确报错
const MAX_FILE = 2 ** 31 - 1; // Buffer / readFileSync 的边界
const DEFLATE_MAX = 64 * 1024 * 1024; // 再大的单文件直接 store，别占满内存
const MAX_FILES = 20000;
const MAX_UNPACKED = 512 * 1024 * 1024; // 解包总量上限，挡 zip 炸弹
const STORE_EXT = /\.(png|jpe?g|gif|webp|mp3|mp4|m4a|ogg|opus|webm|zip|7z|rar|pth|index|onnx|safetensors|wav|bin)$/i;
/**
 * 批 1 新增的恢复状态标记：不进备份（都是运行态，不是用户数据）。
 * `.restore-journal.json` 是 zip 恢复 apply journal；`.restore-auth-reset.json`
 * 是恢复后授权清理通知；`.rollback-*` 是批 2 的回滚标记（先一并排除，
 * 免得旧版本或降级时被打包/覆盖）。
 */
const BATCH1_MARKERS = [
    '.restore-journal.json', '.restore-auth-reset.json',
    '.rollback-pending.json', '.rollback-journal.json', '.rollback-stage',
];
/** 不进备份的东西：备份自身、恢复暂存、日志、缓存、依赖。 */
const SKIP = [
    'backups', '.restore', '.restore-pending.json', ...BATCH1_MARKERS, 'logs', 'tmp',
    /**
     * 恢复失败标记（A4）：是**给面板看的状态**，不是用户数据。打进包等于把
     * 「上次恢复失败」复制到新机器上——恢复过去只会立刻被标记拦住，白折腾一趟。
     */
    '.restore-failed.json',
    'voice-cache', 'archive-cache',
    /**
     * U14 入站图片读缓存（`<dataDir>/media-cache`）：纯缓存、可重建，且体积有上限
     * （默认 200MB），不进备份（per-bot 嵌套路径由 shouldSkip 的路径段规则兜住）。
     */
    'media-cache',
    /**
     * U67a 聊天图片引用索引的运行态 WAL：主 `image-refs/index.json` 进备份（小、无明文 chatId、
     * 换机后仍可凭 appid/fileid 重建），但 `wal.jsonl`（及 `*.tmp` 残片由下方 .tmp 规则挡）
     * 是运行态日志，不进备份；per-bot 嵌套路径由 shouldSkip 的路径段规则兜住。
     */
    'image-refs/wal.jsonl',
    /**
     * F2 B2（143 D6 推荐 A）：后台任务台账 `<dataDir>/background/tasks.json`
     * 是运行态（含 error 摘要/通知态），默认不进备份包；恢复后按重启语义收尾。
     * per-bot 嵌套路径由 shouldSkip 的路径段规则兜住。
     */
    'background',
    /** 方案 L：一扩展一令牌的明文，进 E4 包等于把长期凭据复制到备份文件 */
    'secrets',
    /** 市场安装的暂存目录（`.market-tmp/<id>`）：随时可重建，没必要进包；
     *  Windows 目录被占用时 rm 会静默失败，留残留也不该被备份带走。 */
    '.market-tmp',
    /**
     * 本地 ONNX 运行时与模型（e5-small 135MB + hs-rerank 160MB + 运行时几十 MB）。
     * 它们是**可重装的下载物**，不是用户数据：打进备份会让包体轻松超过
     * 云盘（Gitee / WebDAV 常见 100MB）上限，定时备份从此一直失败。
     * 换机器重装一次就行，别拿备份带宽换。
     */
    'onnx-runtime', 'onnx-models',
    /**
     * C2 per-bot 162（141 D4）：以下目录要么是 per-bot 保留区（`bots/` 下是
     * 别的机器人的状态/令牌/请求文件，绝不能跨鸟打包），要么是可重装的共享
     * 资产（扩展/依赖/框架/语音模型）：留根不迁、不进备份，根模式备份=纯状态
     * 且不超过 `stageRestore` 512MB 解包上限，换机器可重装。
     */
    'bots', 'roost', 'extensions', 'deps',
    'tts-models', 'tts-runtime', 'tts-edge',
];
/**
 * 例外：D11 `purge` 留下的行级备份要**进统一包格式**（§3③），否则换电脑
 * 时带不走「真删之前那份原文」。只放行这一个形状，`backups/` 下别的一律
 * 拒绝，免得恢复包能覆盖掉备份目录里的任意文件。
 */
const RETENTION_BACKUP = /^backups\/pre-retention-[\w.-]+\.json$/;
export const isRetentionBackup = (name) => RETENTION_BACKUP.test(`backups/${name}`);
/** 跳过规则同时用于打包与解包，防止有人往包里塞 `backups/` 覆盖掉备份。 */
export function shouldSkip(rel) {
    if (RETENTION_BACKUP.test(rel))
        return false; // 行级备份是唯一放行的备份目录条目
    if (SKIP.some((s) => rel === s || rel.startsWith(s + '/')))
        return true;
    /**
     * 扩展原子落位的暂存 `.<id>.installing` 与回滚残留 `.<id>.old`：
     * 名字里带 id，SKIP 的精确/前缀匹配管不到，按路径段形状判。
     * `walk()` 不按点目录通用跳过，不显式排除会把半成品一起打包。
     */
    if (rel.split('/').some((s) => /^\.[^/]*\.(installing|old)$/.test(s)))
        return true;
    /** per-bot 数据根下的 `<bot>/media-cache`（只按路径段判，不误伤 personas/media-cache.md） */
    if (/^bots\/[^/]+\/media-cache(?:\/|$)/.test(rel))
        return true;
    /** U67a：per-bot 的 `image-refs/wal.jsonl` 不进备份（主 index.json 仍进包；*.tmp 走下方通用 .tmp 规则） */
    if (/^bots\/[^/]+\/image-refs\/wal\.jsonl(?:\/|$)/.test(rel))
        return true;
    if (rel.split('/').includes('node_modules'))
        return true;
    if (rel.endsWith('.tmp') || rel.endsWith('.sqlite-wal') || rel.endsWith('.sqlite-shm'))
        return true;
    return false;
}
const dirOf = (root) => join(root, 'backups');
const stageDir = (root) => join(root, '.restore');
const pendingFile = (root) => join(root, '.restore-pending.json');
/** 恢复失败标记：写一次、只读，面板与启动日志据此提示「上次恢复失败」。 */
const failedFile = (root) => join(root, '.restore-failed.json');
/** 遍历数据目录，返回 POSIX 相对路径（不跟随符号链接）。
 *
 * `oversize`：超过单文件上限的**不静默跳过**，记下来让调用方报错。
 * 以前直接 `continue`，于是包里缺了整个 `journal.sqlite`，
 * 备份却回 `ok` —— 文件头自己批评的「假成功比报错难查得多」。
 */
function walk(root, rel = '', out = [], oversize = []) {
    for (const item of readdirSync(join(root, rel), { withFileTypes: true })) {
        const next = rel ? `${rel}/${item.name}` : item.name;
        if (shouldSkip(next))
            continue;
        if (item.isSymbolicLink())
            continue;
        const full = join(root, ...next.split('/'));
        if (item.isDirectory())
            walk(root, next, out, oversize);
        else if (item.isFile()) {
            if (statSync(full).size <= MAX_FILE)
                out.push({ rel: next, full });
            else
                oversize.push(next);
        }
    }
    return out;
}
function listFiles(dir) {
    const out = [];
    const walkFiles = (d, rel = '') => {
        for (const item of readdirSync(join(d, rel), { withFileTypes: true })) {
            const next = rel ? `${rel}/${item.name}` : item.name;
            if (item.isDirectory())
                walkFiles(d, next);
            else if (item.isFile())
                out.push(next);
        }
    };
    if (existsSync(dir))
        walkFiles(dir);
    return out;
}
/** rename 失败（跨盘）时退化成 copy + 删；两边都建好父目录。 */
function move(from, to) {
    mkdirSync(dirname(to), { recursive: true });
    try {
        renameSync(from, to);
    }
    catch {
        copyFileSync(from, to);
        rmSync(from, { force: true });
    }
}
/** DOS 时间戳：ZIP 头里存的是本地时间，不是 UTC。 */
const dosTime = (d) => ({
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
});
function localHeader(e) {
    const name = Buffer.from(e.name, 'utf8');
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x0800, 6); // 文件名 UTF-8
    h.writeUInt16LE(e.method, 8);
    h.writeUInt16LE(e.time, 10);
    h.writeUInt16LE(e.date, 12);
    h.writeUInt32LE(e.crc, 14);
    h.writeUInt32LE(e.packed, 18);
    h.writeUInt32LE(e.size, 22);
    h.writeUInt16LE(name.length, 26);
    return Buffer.concat([h, name]);
}
function centralHeader(e) {
    const name = Buffer.from(e.name, 'utf8');
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(0x0800, 8);
    h.writeUInt16LE(e.method, 10);
    h.writeUInt16LE(e.time, 12);
    h.writeUInt16LE(e.date, 14);
    h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(e.packed, 20);
    h.writeUInt32LE(e.size, 24);
    h.writeUInt16LE(name.length, 28);
    h.writeUInt32LE(e.offset, 42);
    return Buffer.concat([h, name]);
}
/**
 * SQLite 的一致性快照：只读打开源库，`VACUUM INTO` 到临时文件再读回来。
 * 目标文件必须不存在，所以每次用随机名；读完立刻删。
 * 没有 node:sqlite（Node 22.0~22.4 的老版本）时返回 null，由调用方决定
 * 是报错还是照旧复制 —— 这里选择报错，因为半份备份比没有备份更危险。
 */
export function sqliteSnapshot(file) {
    const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite') || {};
    if (!DatabaseSync)
        throw new Error(`当前 Node 没有 node:sqlite，无法给 ${basename(file)} 做一致性快照`);
    const out = join(tmpdir(), `dsh-roost-snap-${randomUUID()}.sqlite`);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        db.exec(`VACUUM INTO '${out.replace(/\\/g, '/').replace(/'/g, "''")}'`);
    }
    finally {
        try {
            db.close();
        }
        catch { }
    }
    try {
        return readFileSync(out);
    }
    finally {
        rmSync(out, { force: true });
    }
}
/**
 * 打包数据目录。
 * @param {{root:string, out?:string, now?:Date, version?:string}} opts
 *        out 默认为 `<root>/backups/`，CLI 可指向别处；now 供测试固定时间戳。
 * @returns {{file:string, name:string, files:number, bytes:number, skipped:string[], manifest:object}}
 */
export function createBackup({ root, out, now = new Date(), version = '', log = () => { } } = {}) {
    if (!root)
        throw new Error('没给数据目录');
    /**
     * 没有 `config.json` 就**不是能恢复的备份**。
     *
     * `stageRestore()` 把它当硬校验（恢复时缺了直接拒：「备份里没有 config.json」），
     * 可导出这边以前不管——从一个没启动过的目录、或者拷了一半的目录导出来的包，
     * 用户以为备份好了，等换电脑那天才发现装不回去。**假成功比报错难查得多**，
     * 所以在这里提前挡，而且要在动任何文件之前挡（别留半个 zip 或空的 backups/）。
     *
     * 定时 / 云备份那条路也走这里：`runBackup()` 会把它兜成 `{ok:false, message}`，
     * 面板和日志都能看见，不会静默。
     */
    if (!existsSync(join(root, 'config.json'))) {
        throw new Error('这个目录里没有 config.json，不像 dsh-roost 的数据目录（或还没启动过）：'
            + '先启动一次插件让它把配置落盘，再来导出。');
    }
    const dest = out || dirOf(root);
    mkdirSync(dest, { recursive: true });
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
    let name = `${BACKUP_PREFIX}${stamp}.zip`;
    /** 同一分钟导出两次别互相覆盖（改名而非覆盖，备份永远不删旧文件） */
    if (existsSync(join(dest, name))) {
        let n = 2;
        while (existsSync(join(dest, `${BACKUP_PREFIX}${stamp}-${n}.zip`)))
            n += 1;
        name = `${BACKUP_PREFIX}${stamp}-${n}.zip`;
    }
    const final = join(dest, name);
    const tmp = `${final}.tmp`;
    const oversize = [];
    const items = walk(root, '', [], oversize);
    /**
     * 有文件超过单文件上限就**整包取消**。
     *
     * 静默跳过的话，备份返回 `ok` 但包里缺了整个 `journal.sqlite`——
     * 用户以为有备份，真出事才发现缺的是最要紧的那份。
     */
    if (oversize.length) {
        throw new Error(`这些文件超过单文件上限（2GB），备份已取消：${oversize.join('、')}`);
    }
    /** `backups/` 被整段跳过，但行级备份要单独收进包（不递归备份目录）。 */
    try {
        const bdir = dirOf(root);
        for (const n of readdirSync(bdir)) {
            if (!isRetentionBackup(n))
                continue;
            const full = join(bdir, n);
            if (statSync(full).isFile())
                items.push({ rel: `backups/${n}`, full });
        }
    }
    catch { }
    const fh = openSync(tmp, 'w');
    const entries = [];
    const skipped = [];
    const snapshots = [];
    let offset = 0;
    let bytes = 0;
    const put = (entryName, data, at) => {
        const method = data.length <= DEFLATE_MAX && !STORE_EXT.test(entryName) ? 8 : 0;
        const body = method === 8 ? deflateRawSync(data) : data;
        const { time, date } = dosTime(at);
        const e = {
            name: entryName, method, time, date, crc: crc32(data),
            packed: body.length, size: data.length, offset,
        };
        const head = localHeader(e);
        if (offset + head.length + body.length > MAX_ZIP)
            throw new Error('数据超过 4GB，一个备份放不下');
        writeSync(fh, head);
        writeSync(fh, body);
        offset += head.length + body.length;
        entries.push(e);
    };
    try {
        for (const { rel, full } of items) {
            try {
                const st = statSync(full);
                let data;
                if (rel.endsWith('.sqlite')) {
                    data = sqliteSnapshot(full);
                    snapshots.push(rel);
                }
                else {
                    data = readFileSync(full);
                }
                put(`data/${rel}`, data, st.mtime);
                bytes += data.length;
            }
            catch (e) {
                // 文件正被占用/删掉、或 SQLite 快照失败：记下来，不静默跳过
                skipped.push(rel);
                log(`备份跳过 ${rel}：${e?.message ?? e}`);
            }
        }
        if (skipped.length)
            throw new Error(`这些文件没能打包，备份已取消：${skipped.join('、')}`);
        if (entries.length + 1 > MAX_FILES || entries.length + 1 > 0xffff)
            throw new Error('文件太多，一个备份放不下');
        const manifest = {
            schema: SCHEMA, app: APP, version,
            createdAt: now.toISOString(), dataDir: resolve(root), home: homedir(),
            platform: process.platform, files: entries.length, bytes,
            snapshots, skipped,
            /** C2 per-bot 162：当前实例身份（根模式为空串）；旧读者忽略该可选字段 */
            botId: currentBotId() || '',
        };
        put(MANIFEST, Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), now);
        const central = Buffer.concat(entries.map(centralHeader));
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0);
        end.writeUInt16LE(entries.length, 8);
        end.writeUInt16LE(entries.length, 10);
        end.writeUInt32LE(central.length, 12);
        end.writeUInt32LE(offset, 16);
        writeSync(fh, Buffer.concat([central, end]));
        closeSync(fh);
        renameSync(tmp, final);
        return { file: final, name, files: manifest.files, bytes, skipped, snapshots, manifest };
    }
    catch (e) {
        try {
            closeSync(fh);
        }
        catch { }
        rmSync(tmp, { force: true });
        throw e;
    }
}
/** 读 zip 的中央目录：只看文件尾，不把整份备份读进内存。 */
function readEntries(fh, size) {
    const tailLen = Math.min(size, 22 + 65535);
    const tail = Buffer.alloc(tailLen);
    readSync(fh, tail, 0, tailLen, size - tailLen);
    let end = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === 0x06054b50) {
            end = i;
            break;
        }
    }
    if (end < 0)
        throw new Error('不是有效的备份文件（找不到 zip 目录）');
    const count = tail.readUInt16LE(end + 10);
    const dirSize = tail.readUInt32LE(end + 12);
    const dirOffset = tail.readUInt32LE(end + 16);
    if (count > MAX_FILES || dirSize > size - dirOffset)
        throw new Error('备份文件的目录太大，已拒绝');
    const dir = Buffer.alloc(dirSize);
    readSync(fh, dir, 0, dirSize, dirOffset);
    const entries = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
        if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50)
            throw new Error('备份文件的目录损坏');
        const nameLen = dir.readUInt16LE(p + 28);
        const extraLen = dir.readUInt16LE(p + 30);
        const commentLen = dir.readUInt16LE(p + 32);
        entries.push({
            method: dir.readUInt16LE(p + 10),
            crc: dir.readUInt32LE(p + 16),
            packed: dir.readUInt32LE(p + 20),
            size: dir.readUInt32LE(p + 24),
            offset: dir.readUInt32LE(p + 42),
            name: dir.toString('utf8', p + 46, p + 46 + nameLen),
        });
        p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}
function readEntry(fh, e) {
    const head = Buffer.alloc(30);
    readSync(fh, head, 0, 30, e.offset);
    if (head.readUInt32LE(0) !== 0x04034b50)
        throw new Error(`备份文件损坏：${e.name}`);
    const start = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (start + e.packed > fstatSync(fh).size)
        throw new Error(`备份文件被截断：${e.name}`);
    const raw = Buffer.alloc(e.packed);
    readSync(fh, raw, 0, e.packed, start);
    if (e.method !== 0 && e.method !== 8)
        throw new Error(`备份文件用了不支持的压缩方式：${e.name}`);
    const data = e.method === 8
        ? inflateRawSync(raw, { maxOutputLength: Math.max(e.size, 1) })
        : raw;
    if (data.length !== e.size || crc32(data) !== e.crc)
        throw new Error(`备份文件校验失败：${e.name}`);
    return data;
}
/**
 * C2 per-bot 162（141 D4 联动）：恢复来源与当前实例身份校验（纯函数）。
 *
 * 四态：
 *   · 同鸟（包与当前都有 botId 且相同）→ 通过；
 *   · 异鸟（都有 botId 且不同）→ 拒绝，提示切换 `DSH_ROOST_BOT` 或取消 env 以根模式恢复；
 *   · per-bot 包（有 botId）在根模式（当前空串）→ 拒绝并提示设 `DSH_ROOST_BOT=<包内 botId>`；
 *     CLI 显式 `--force-bot` 可放行一次（`{ forceBot:true }`）；
 *   · 旧根包（无 botId）在 per-bot 下 → 允许但 `legacy:true` + 警告文本（面板必显）。
 *
 * @param {object} manifest 备份 zip 里的 manifest（可为 null）
 * @param {string} [curBotId] 当前实例 id（默认 `currentBotId()`）
 * @param {{forceBot?:boolean}} [opts]
 * @returns {{ok:boolean, legacy:boolean, reason:string, botId:string, message:string, forced?:boolean}}
 */
export function checkBackupForBot(manifest, curBotId = currentBotId(), opts = {}) {
    const packBot = String(manifest && typeof manifest === 'object' ? (manifest.botId || '') : '').trim();
    const cur = String(curBotId || '').trim();
    const force = opts && opts.forceBot === true;
    if (packBot && cur) {
        if (packBot === cur) {
            return { ok: true, legacy: false, reason: '', botId: packBot, message: '' };
        }
        return {
            ok: false, legacy: false, reason: 'bot-mismatch', botId: packBot,
            message: `这份备份属于机器人「${packBot}」，当前实例是「${cur}」：跨机器人恢复已拒绝。`
                + `请切换 DSH_ROOST_BOT=${packBot} 并重启后再恢复，或取消 DSH_ROOST_BOT 以根模式恢复（需显式 --force-bot）。`,
        };
    }
    if (packBot && !cur) {
        if (force) {
            return {
                ok: true, legacy: false, forced: true, reason: '', botId: packBot,
                message: `已用 --force-bot 强制把机器人「${packBot}」的备份恢复到根模式目录，请确认这是你要的结果。`,
            };
        }
        return {
            ok: false, legacy: false, reason: 'per-bot-package-in-root', botId: packBot,
            message: `这份备份来自 per-bot 机器人「${packBot}」，而当前未设置 DSH_ROOST_BOT（根目录模式）。`
                + `请设置 DSH_ROOST_BOT=${packBot} 并重启后再恢复；如确实要恢复到根目录，CLI 可用 --force-bot 显式放行。`,
        };
    }
    if (!packBot && cur) {
        return {
            ok: true, legacy: true, reason: 'legacy-package', botId: '',
            message: `这是旧版根模式备份（不含 botId），将按当前机器人「${cur}」的状态恢复；`
                + '如非本意，请取消 DSH_ROOST_BOT 以根模式恢复。',
        };
    }
    return { ok: true, legacy: false, reason: '', botId: '', message: '' };
}
/**
 * 校验备份并**只**解到 `.restore/`，下次启动才换上去。
 * 这个函数绝不碰现有的数据文件 —— 运行中调用也安全。
 * @param {{zip:string, root:string, forceBot?:boolean}} opts
 */
export function stageRestore({ zip, root, now = new Date(), forceBot = false } = {}) {
    if (!zip || !root)
        throw new Error('没给备份文件或数据目录');
    /** 批 1 源校验：备份文件本身必须是单链接普通文件（拒符号链接 / 硬链接） */
    let zipSt;
    try {
        zipSt = lstatSync(zip);
    }
    catch (e) {
        throw new Error(`读不到备份文件：${e?.message ?? e}`);
    }
    if (zipSt.isSymbolicLink() || !zipSt.isFile()) {
        throw new Error(`备份文件必须是普通文件（拒绝符号链接）：${zip}`);
    }
    if (zipSt.nlink !== 1) {
        throw new Error(`备份文件存在硬链接（nlink=${zipSt.nlink}），已拒绝：${zip}`);
    }
    const size = statSync(zip).size;
    const fh = openSync(zip, 'r');
    const stage = stageDir(root);
    try {
        const entries = readEntries(fh, size);
        const head = entries.find((e) => e.name === MANIFEST);
        if (!head)
            throw new Error('这不是 dsh-roost 的备份文件');
        const manifest = JSON.parse(readEntry(fh, head).toString('utf8'));
        if (manifest.schema !== SCHEMA || manifest.app !== APP)
            throw new Error('这个备份的格式认不出来，先更新插件');
        /** C2 per-bot 162：来源 bot 校验（异鸟/根模式收到 per-bot 包拒绝；旧根包 legacy 放行） */
        const botCheck = checkBackupForBot(manifest, currentBotId(), { forceBot: forceBot === true });
        if (!botCheck.ok)
            throw new Error(botCheck.message);
        // 先全部校验完、解到暂存；任何一条坏掉都不留下半份 .restore/
        rmSync(stage, { recursive: true, force: true });
        rmSync(pendingFile(root), { force: true });
        mkdirSync(stage, { recursive: true });
        let files = 0;
        let unpacked = 0;
        for (const e of entries) {
            if (e.name === MANIFEST)
                continue;
            if (!e.name.startsWith('data/'))
                throw new Error(`备份里有不认识的条目：${e.name}`);
            const rel = e.name.slice(5);
            if (!safeRel(rel) || shouldSkip(rel))
                throw new Error(`备份里有不安全的路径：${rel}`);
            unpacked += e.size;
            if (unpacked > MAX_UNPACKED)
                throw new Error('备份解压后太大，已拒绝');
            const dest = resolve(stage, ...rel.split('/'));
            if (!dest.startsWith(resolve(stage) + sep))
                throw new Error(`备份里有不安全的路径：${rel}`);
            const data = readEntry(fh, e);
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, data);
            files += 1;
        }
        if (!existsSync(join(stage, 'config.json')))
            throw new Error('备份里没有 config.json');
        const info = {
            at: now.getTime(), files, createdAt: manifest.createdAt, version: manifest.version,
            dataDir: manifest.dataDir, home: manifest.home, platform: manifest.platform,
            snapshots: manifest.snapshots || [],
            /** C2 per-bot 162：来源 bot / legacy 标记与警告（面板 toast 必显 legacy 警告） */
            botId: typeof manifest.botId === 'string' ? manifest.botId : '',
            legacy: botCheck.legacy === true,
            warn: botCheck.message || '',
        };
        writeFileSync(pendingFile(root), JSON.stringify(info, null, 2), 'utf8');
        return {
            ok: true, files, info, manifest,
            botId: info.botId, legacy: info.legacy, warn: info.warn,
            ...(botCheck.forced ? { forced: true } : {}),
        };
    }
    catch (e) {
        rmSync(stage, { recursive: true, force: true });
        rmSync(pendingFile(root), { force: true });
        throw e;
    }
    finally {
        try {
            closeSync(fh);
        }
        catch { }
    }
}
/** 有没有待应用的恢复（面板可以显示「下次启动生效」）。 */
export function pendingRestore(root) {
    try {
        return JSON.parse(readFileSync(pendingFile(root), 'utf8'));
    }
    catch {
        return null;
    }
}
/**
 * 上一次恢复失败留下的标记（`applyPendingRestore` 失败时写）。
 *
 * 只读，不改任何东西；坏文件当「没有」。面板与启动日志拿它显示
 * 「上次恢复失败，请重新选择备份文件」——**失败不能再是静默的**，
 * 否则用户只会看到数据目录变成半新半旧，却不知道发生了什么。
 */
export function failedRestore(root) {
    try {
        return JSON.parse(readFileSync(failedFile(root), 'utf8'));
    }
    catch {
        return null;
    }
}
/** 取消待应用的恢复，不动任何现有数据。 */
export function cancelRestore(root) {
    rmSync(stageDir(root), { recursive: true, force: true });
    rmSync(pendingFile(root), { force: true });
}
/**
 * `restoreOrderOf` 已移到 `backup-boundary.ts`（由本文件 re-export，保持既有导入面）。
 * 这里保留一段说明：回滚顺序规则仍是「最后动的先还原 + sqlite 主库排在
 * `-wal`/`-shm` 之后」，见 `backup-boundary.ts:restoreOrderOf`。
 */
/** 暂存区逐文件校验：拒符号链接 / 非普通文件 / 硬链接，返回 POSIX 相对路径清单。 */
function stageFilesChecked(b) {
    const stageChk = checkPath(b, '.restore', { dir: true });
    if (stageChk.kind !== 'present')
        throw unsafePath('.restore', '暂存目录不存在');
    const out = [];
    const walkStage = (rel) => {
        const dir = join(b.root, '.restore', ...(rel ? rel.split('/') : []));
        for (const item of readdirSync(dir, { withFileTypes: true })) {
            const next = rel ? `${rel}/${item.name}` : item.name;
            const stageRel = `.restore/${next}`;
            if (item.isSymbolicLink())
                throw unsafePath(stageRel, '暂存区含符号链接');
            if (item.isDirectory())
                walkStage(next);
            else if (item.isFile()) {
                const chk = checkPath(b, stageRel);
                if (chk.kind !== 'present')
                    throw unsafePath(stageRel, '暂存文件缺失');
                out.push(next);
            }
            else {
                throw unsafePath(stageRel, '暂存区含非普通文件');
            }
        }
    };
    walkStage('');
    return out;
}
/**
 * 替换到一半失败时的**反序回滚**（A4）。
 *
 * 为什么必须做：`keepOld()` 在替换开始前就把所有旧文件挪进了
 * `pre-restore-<ts>/`，所以第 N 个 `move` 抛错时，数据目录处于「前 N−1 个
 * 是新内容、后面几个在数据目录里干脆不存在（旧内容在 keep 里）」的状态——
 * 比半新半旧更难收拾。这里把它还原成恢复前。
 *
 * 三条设计点：
 *  · **反序**：`moved` 的插入顺序就是「旧文件被挪走」的顺序（与替换顺序
 *    一致），倒着走，最后动的先还原；sqlite 主库还要再往后（见 `restoreOrderOf`）。
 *  · **容错**：单个文件回滚失败只记账、继续回滚其余。Windows 上 `rmSync`
 *    对占用文件会抛，不能因为一个删不掉就中断整轮回滚。
 *  · **新内容不直接丢**：已经换上去了的那份先退回 `.restore/` 原位（它本来
 *    就从那儿来），退不回去才删；有残留时暂存区保留，人工还能捞。
 *
 * 批 1 起每次搬动都走 `moveChecked`（边界 + `nlink===1` + 目标非普通文件拒绝）；
 * 失败标记新增 `kind:'restore'`（旧读取方不传/不认也无害）。
 *
 * 回滚本身要碰 `config.json` 吗？**不碰**——路径改写与授权清理发生在全部替换成功之后，
 * 失败时它还是备份里那份原样的配置，回滚只按 keep 里的旧内容还原。
 *
 * @returns {Error} 由调用方 `throw`（错误里带「已替换 / 已回滚 / 待回滚」）
 */
function rollbackFailedRestore({ root, stage, keep, files, applied, moved, moveImpl, error, renameImpl, copyImpl }) {
    const residual = [];
    let restored = 0;
    let b = null;
    try {
        b = dataBoundary(root);
    }
    catch {
        b = null;
    }
    const rootPath = b?.root ?? root;
    const keepRel = relative(rootPath, keep).split(sep).join('/');
    const stageRelBase = relative(rootPath, stage).split(sep).join('/');
    const relAbs = (rel) => join(rootPath, ...rel.split('/'));
    const checkedMove = (srcRel, dstRel) => {
        if (!b)
            throw new Error('数据目录边界不可用');
        return moveChecked({
            srcBoundary: b, dstBoundary: b, srcRel, dstRel,
            ...(typeof moveImpl === 'function' ? { moveImpl } : {}),
            renameImpl, copyImpl,
        });
    };
    for (const rel of restoreOrderOf(moved)) {
        const cur = relAbs(rel);
        const old = join(keep, ...rel.split('/'));
        const wasApplied = applied.includes(rel);
        try {
            if (existsSync(old)) {
                if (wasApplied && existsSync(cur)) {
                    /** 新内容（或半截拷贝）先退回暂存区原位；退不回去就删，别卡住整轮 */
                    try {
                        checkedMove(rel, `${stageRelBase}/${rel}`);
                    }
                    catch {
                        rmSync(cur, { force: true });
                    }
                }
                checkedMove(`${keepRel}/${rel}`, rel);
            }
            else if (wasApplied && existsSync(cur)) {
                /** 恢复前本来没有这个文件：只删新内容 */
                rmSync(cur, { force: true });
            }
            if (wasApplied)
                restored += 1;
        }
        catch (e2) {
            residual.push(`${rel}：${e2?.message || e2}`);
        }
    }
    /** 全还原干净了就把空的 keep 目录收掉，别在 `backups/` 里留个空壳 */
    let kept = null;
    try {
        if (readdirSync(keep).length)
            kept = keep;
        else
            rmSync(keep, { recursive: true, force: true });
    }
    catch { }
    const info = {
        at: Date.now(),
        atText: new Date().toISOString(),
        kind: 'restore',
        error: String(error?.message || error),
        /** 替换成功的 rel（按完成顺序） */
        applied: applied.slice(),
        restored,
        /** 残留清单：回滚失败的那些（`rel：原因`） */
        residual,
        kept,
        /** 有残留时暂存区保留（里面可能还有能捞的新内容） */
        stage: residual.length ? stage : null,
    };
    /** 标记**先**写：后面清暂存/pending 时万一断电，下次启动还靠它拦住重跑 */
    try {
        writeFileSync(failedFile(rootPath), JSON.stringify(info, null, 2), 'utf8');
    }
    catch { }
    /** journal 已走完回滚，删掉它免得下次启动把已回滚的状态再走一遍 */
    try {
        clearRestoreJournal(rootPath);
    }
    catch { }
    const head = `恢复失败：替换 ${files[applied.length] || '?'} 时出错（${error?.message || error}）；`
        + `已替换 ${applied.length} 个，已回滚 ${restored} / 待回滚 ${residual.length}`;
    if (residual.length) {
        /**
         * 回滚也有残留：暂存与 pending 都留着（人工介入），但**不许自动重跑**——
         * `.restore/` 已被部分消耗，再跑一遍只会把更乱的状态当新状态换上去。
         * 拦住下一次靠 `.restore-failed.json`（见 `applyPendingRestore` 开头）。
         */
        return new Error(`${head}（${residual.join('；')}）。暂存与 pending 已保留，请人工处理；`
            + `标记：${failedFile(rootPath)}`);
    }
    rmSync(stage, { recursive: true, force: true });
    rmSync(join(rootPath, '.restore-pending.json'), { force: true });
    return new Error(`${head}，数据目录已还原到恢复前（新内容仍在备份包里，可重新导入）`);
}
/**
 * 恢复成功后清理授权回退面（H-P0-2 / D1 五项）。
 *
 * 为什么在「恢复成功那一刻」做：下一行 `loadConfig()` 就会把盘上配置读进内存，
 * 面板也可能立刻读到旧授权；放到下次启动异步清已经晚了一轮。
 * 五项固定映射（即使某项文件不存在也照列在 `.restore-auth-reset.json` 里）：
 *   1. `config.json.ownerAliases` → `[]`
 *   2. `config.json.permissions` → `DEFAULTS.permissions`
 *   3. `capabilities.json` → 隔离到 `backups/pre-restore-auth-<ts>/`（active 不存在=停用）
 *   4. `api-clients.json` → 逐条保留 id/hash/extId/enabled，scopes 降为
 *      `EXT_DEFAULT_SCOPES` 并写 `authResetAt`（不整份删除，避免已有 secrets 的扩展
 *      因 `ensure()` 只在 secrets 缺失时重建而永久 401）
 *   5. `persona-ownership.json` → 隔离 + `config.persona.scope.enabled=false`
 * `secrets/` 不进包、也不在这里动。
 */
export function sanitizeRestoredAuth(root, opts = {}) {
    if (!root)
        throw new Error('没给数据目录');
    const keep = typeof opts.keep === 'string' ? opts.keep : '';
    const keepTs = keep
        ? /pre-restore-(\d+)[\\/]*$/.exec(keep.replace(/[\\/]+$/, ''))
        : null;
    const now = opts.now !== undefined && Number.isFinite(Number(opts.now))
        ? Number(opts.now)
        : (keepTs ? Number(keepTs[1]) : Date.now());
    const base = root;
    const items = [
        { file: 'config.json', field: 'ownerAliases', action: 'cleared' },
        { file: 'config.json', field: 'permissions', action: 'reset-default' },
        { file: 'capabilities.json', action: 'quarantined' },
        { file: 'api-clients.json', action: 'scopes-reset-to-default' },
        { file: 'persona-ownership.json', action: 'quarantined' },
    ];
    /** 1/2/5（配置侧）：损坏或空 config 不崩，按默认字段补齐后原子写 */
    const configFile = join(base, 'config.json');
    let cfg = {};
    try {
        cfg = JSON.parse(readFileSync(configFile, 'utf8'));
    }
    catch {
        cfg = {};
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg))
        cfg = {};
    cfg.ownerAliases = [];
    cfg.permissions = { ...DEFAULTS.permissions };
    if (!cfg.persona || typeof cfg.persona !== 'object' || Array.isArray(cfg.persona))
        cfg.persona = {};
    if (!cfg.persona.scope || typeof cfg.persona.scope !== 'object' || Array.isArray(cfg.persona.scope)) {
        cfg.persona.scope = {};
    }
    cfg.persona.scope.enabled = false;
    writeFileAtomic(configFile, `${JSON.stringify(cfg, null, 2)}\n`);
    /** 3/5：隔离 capabilities.json 与 persona-ownership.json（存在才搬，不建空隔离目录） */
    let quarantinedDir = null;
    let qBoundary = null;
    const ensureQuarantineDir = () => {
        if (!qBoundary)
            qBoundary = dataBoundary(base);
        if (!quarantinedDir) {
            let n = 1;
            let dirName = `pre-restore-auth-${now}`;
            while (existsSync(join(base, 'backups', dirName))) {
                n += 1;
                dirName = `pre-restore-auth-${now}-${n}`;
            }
            mkdirSync(join(base, 'backups', dirName), { recursive: true });
            quarantinedDir = `backups/${dirName}`;
        }
        return join(base, ...quarantinedDir.split('/'));
    };
    const quarantine = (name) => {
        const src = join(base, name);
        let st;
        try {
            st = lstatSync(src);
        }
        catch {
            return;
        }
        if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1)
            return;
        try {
            ensureQuarantineDir();
            moveChecked({
                srcBoundary: qBoundary, dstBoundary: qBoundary,
                srcRel: name, dstRel: `${quarantinedDir}/${name}`,
            });
        }
        catch { /* 隔离失败不拖垮恢复收尾；标记里仍列出该项 */ }
    };
    quarantine('capabilities.json');
    quarantine('persona-ownership.json');
    /** 4：api-clients.json 逐条降 scope，不删除记录；原文件先留一份在隔离目录可查 */
    const clientsFile = join(base, 'api-clients.json');
    let rawClients = null;
    try {
        rawClients = readFileSync(clientsFile, 'utf8');
    }
    catch {
        rawClients = null;
    }
    if (rawClients !== null) {
        try {
            const dstDir = ensureQuarantineDir();
            const orig = join(dstDir, 'api-clients.json');
            if (!existsSync(orig))
                copyFileSync(clientsFile, orig);
        }
        catch { /* 原记录留底失败不影响降 scope */ }
    }
    if (rawClients !== null) {
        try {
            const parsed = JSON.parse(rawClients);
            if (parsed && typeof parsed === 'object' && Array.isArray(parsed.clients)) {
                const resetAt = new Date(now).toISOString();
                const next = {
                    ...parsed,
                    clients: parsed.clients.map((c) => (c && typeof c === 'object'
                        ? { ...c, scopes: [...EXT_DEFAULT_SCOPES], authResetAt: resetAt }
                        : c)),
                };
                writeFileAtomic(clientsFile, `${JSON.stringify(next, null, 2)}\n`);
            }
        }
        catch { /* 坏 JSON 保留原样，不崩 */ }
    }
    const info = { at: now, items, quarantinedDir };
    writeAuthReset(base, info);
    return info;
}
/** 读取 `.restore-auth-reset.json`（坏文件当「没有」）。 */
export function authResetStatus(root) {
    if (!root)
        return null;
    return readAuthReset(root);
}
/** 面板点「知道了」：清掉授权清理通知，`/backup/status` 的 `authReset` 变回 null。 */
export function ackAuthReset(root) {
    if (!root)
        return false;
    try {
        clearAuthReset(root);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * **启动时、`applyPendingRestore` 之前**调用：读 `.restore-journal.json`。
 *
 *  · `committed`：上次已经全部换上并写好了配置/授权清理，只把没来得及删的
 *    暂存 / pending / 失败标记清掉；
 *  · `applying`（或 `prepared`）：进程在替换半途被杀/断电。按 journal 步骤
 *    反序把已换上的新内容退回 `.restore/`、把已搬进 keep 的旧内容搬回数据目录，
 *    还原到恢复前 → 写 `.restore-failed.json`（带 `kind:'restore'`）拦住自动重跑。
 *    有残留时保留 stage/pending 并写明，残留绝不当作新恢复再跑一遍。
 */
export function recoverInterruptedRestore(rootOrOpts = {}) {
    const opts = typeof rootOrOpts === 'string' ? { root: rootOrOpts } : (rootOrOpts || {});
    const root = opts.root;
    if (!root)
        throw new Error('没给数据目录');
    let journal;
    try {
        journal = readRestoreJournal(root);
    }
    catch {
        journal = null;
    }
    if (!journal) {
        /** 坏文件也清掉，别每次启动都卡在它身上 */
        try {
            if (existsSync(join(root, '.restore-journal.json')))
                clearRestoreJournal(root);
        }
        catch { }
        return { recovered: false };
    }
    const now = opts.now !== undefined && Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
    let b;
    try {
        b = dataBoundary(root);
    }
    catch (e) {
        return { recovered: false, error: String(e?.message ?? e) };
    }
    const rootPath = b.root;
    const stageAbs = join(rootPath, '.restore');
    const pendingAbs = join(rootPath, '.restore-pending.json');
    const failedAbs = join(rootPath, '.restore-failed.json');
    if (journal.phase === 'committed') {
        rmSync(stageAbs, { recursive: true, force: true });
        rmSync(pendingAbs, { force: true });
        rmSync(failedAbs, { force: true });
        clearRestoreJournal(rootPath);
        return { recovered: true, phase: 'committed', residual: [], restored: 0, applied: [] };
    }
    const steps = Array.isArray(journal.steps) ? journal.steps.slice() : [];
    const keepRel = safeRel(journal.keep) ? String(journal.keep) : '';
    const keepAbs = keepRel ? join(rootPath, keepRel) : '';
    const residual = [];
    const appliedRels = [];
    let restoredOld = 0;
    for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i];
        if (!step || typeof step.rel !== 'string' || !safeRel(step.rel))
            continue;
        const rel = step.rel;
        try {
            if (step.sys === 'stage') {
                /** 新内容（stage → root）：若已落到 root，搬回 `.restore/rel` */
                const rootChk = checkPath(b, rel);
                const stageRel = `.restore/${rel}`;
                const stageChk = checkPath(b, stageRel);
                if (rootChk.kind === 'present') {
                    if (stageChk.kind === 'absent') {
                        moveChecked({ srcBoundary: b, dstBoundary: b, srcRel: rel, dstRel: stageRel });
                    }
                    else {
                        /** 两边都在（copy 回退中途被杀）：stage 已有新内容，root 这份多余 */
                        rmSync(join(rootPath, ...rel.split('/')), { force: true });
                    }
                    appliedRels.push(rel);
                }
            }
            else if (step.sys === 'old') {
                /** 旧内容（root → keep）：若在 keep，搬回 root（root 必须为空） */
                if (!keepRel)
                    throw new Error('journal 缺 keep 路径');
                const keepFileRel = `${keepRel}/${rel}`;
                const keepChk = checkPath(b, keepFileRel);
                if (keepChk.kind === 'present') {
                    const rootChk = checkPath(b, rel);
                    if (rootChk.kind === 'present')
                        throw new Error('还原目标位置已存在内容');
                    moveChecked({ srcBoundary: b, dstBoundary: b, srcRel: keepFileRel, dstRel: rel });
                    restoredOld += 1;
                }
            }
        }
        catch (e) {
            residual.push(`${rel}：${e?.message ?? e}`);
        }
    }
    let kept = null;
    if (keepAbs && existsSync(keepAbs)) {
        if (residual.length) {
            kept = keepAbs;
        }
        else {
            try {
                if (readdirSync(keepAbs).length)
                    kept = keepAbs;
                else
                    rmSync(keepAbs, { recursive: true, force: true });
            }
            catch {
                kept = keepAbs;
            }
        }
    }
    if (!residual.length) {
        rmSync(stageAbs, { recursive: true, force: true });
        rmSync(pendingAbs, { force: true });
    }
    const marker = {
        at: now,
        atText: new Date(now).toISOString(),
        kind: 'restore',
        error: residual.length
            ? `上次恢复在替换过程中被中断，反向还原有 ${residual.length} 项残留`
            : '上次恢复在替换过程中被中断，已按 journal 反向还原到恢复前',
        applied: appliedRels,
        restored: restoredOld,
        residual,
        kept,
        stage: residual.length ? '.restore' : null,
    };
    try {
        writeFileSync(failedAbs, JSON.stringify(marker, null, 2), 'utf8');
    }
    catch { }
    try {
        clearRestoreJournal(rootPath);
    }
    catch { }
    return {
        recovered: true,
        phase: String(journal.phase || 'applying'),
        restored: restoredOld,
        applied: appliedRels,
        residual,
    };
}
/**
 * **启动时、读配置之前**调用：把 `.restore/` 换上去。
 * 被换掉的文件（含 SQLite 的 -wal/-shm）挪到 `backups/pre-restore-<时间戳>/`。
 *
 * 批 1 起全程走边界校验：逐组件拒 symlink/junction/目录占位；源/目标要求
 * `nlink===1`；每步先落 journal（`.restore-journal.json`），成功后置
 * `committed` 再清理；失败走 018 反序回滚。
 * 全部替换成功后，同一收尾阶段做配置路径改写 + `sanitizeRestoredAuth` 清理
 * 五项授权回退面。
 *
 * @param {{root:string, now?:number, moveImpl?:Function}} opts
 *        `moveImpl` 只为测试注入（模拟「第 N 个文件替换失败」），默认就是 `move`。
 * @returns {{applied:number, kept:string|null}}
 */
export function applyPendingRestore({ root, now = Date.now(), moveImpl, renameImpl, copyImpl } = {}) {
    if (!root)
        throw new Error('没给数据目录');
    const pending = pendingRestore(root);
    if (!pending)
        return { applied: 0, kept: null };
    const stageAbs = stageDir(root);
    if (!existsSync(stageAbs)) {
        rmSync(pendingFile(root), { force: true });
        return { applied: 0, kept: null };
    }
    /**
     * 上次恢复失败留下的标记 → **不自动重跑**。
     * `.restore/` 已经被部分消耗（文件被 `move` 走了），再跑一遍只会更乱。
     * 用户重新选一份备份时 `stageRestore()` 会写一份更新的 pending（`at` 更大），
     * 那时标记就不该再拦住这次。
     */
    const previous = failedRestore(root);
    if (previous && !(Number(pending.at) > Number(previous.at)))
        return { applied: 0, kept: null };
    const b = dataBoundary(root);
    const rootPath = b.root;
    const keepRel = `backups/pre-restore-${now}`;
    const keep = join(rootPath, ...keepRel.split('/'));
    const files = stageFilesChecked(b);
    const journal = {
        v: 1, phase: 'applying', at: now, keep: keepRel, stage: '.restore', steps: [],
    };
    writeRestoreJournal(rootPath, journal);
    const record = (step) => {
        journal.steps.push(step);
        writeRestoreJournal(rootPath, journal);
    };
    const markDone = (step, toKey) => {
        step.done = true;
        if (toKey)
            step.toKey = toKey;
        writeRestoreJournal(rootPath, journal);
    };
    const realCheckedMove = (srcRel, dstRel) => moveChecked({
        srcBoundary: b, dstBoundary: b, srcRel, dstRel, renameImpl, copyImpl,
    });
    const moved = new Set();
    const keepOld = (rel) => {
        if (moved.has(rel))
            return;
        /** 先校验：目标位置是目录 / symlink / 硬链接时抛错（旧逻辑会静默跳过） */
        const cur = checkPath(b, rel);
        moved.add(rel);
        if (cur.kind !== 'present')
            return;
        const step = { rel, sys: 'old', fromKey: cur.key, toKey: '', done: false };
        record(step);
        const res = realCheckedMove(rel, `${keepRel}/${rel}`);
        markDone(step, res.key);
    };
    /**
     * 已替换成功的 rel（按完成顺序）：失败时靠它算「哪些要反序还原」
     */
    const applied = [];
    try {
        for (const rel of files) {
            keepOld(rel);
            /** 旧 WAL/SHM 不能留：SQLite 会把旧事务重放到刚换上的新库 */
            if (rel.endsWith('.sqlite')) {
                keepOld(`${rel}-wal`);
                keepOld(`${rel}-shm`);
            }
        }
        /**
         * 注意：这里的**插入顺序不再决定回滚顺序**。回滚侧由 `restoreOrderOf()`
         * 显式保证「sqlite 主库最后还原」，与下面的调用次序无关——别把那条规则
         * 又退化成「反序恰好对」。
         */
        for (const rel of files) {
            const stageRel = `.restore/${rel}`;
            const srcChk = checkPath(b, stageRel);
            if (srcChk.kind !== 'present')
                throw unsafePath(stageRel, '暂存源文件缺失');
            const step = { rel, sys: 'stage', fromKey: srcChk.key, toKey: '', done: false };
            record(step);
            const res = moveChecked({
                srcBoundary: b, dstBoundary: b, srcRel: stageRel, dstRel: rel,
                ...(typeof moveImpl === 'function' ? { moveImpl } : {}),
                renameImpl, copyImpl,
            });
            applied.push(rel);
            markDone(step, res.key);
        }
    }
    catch (e) {
        throw rollbackFailedRestore({
            root: rootPath, stage: join(rootPath, '.restore'), keep, files,
            applied, moved, moveImpl, error: e, renameImpl, copyImpl,
        });
    }
    /**
     * 配置里可能写着旧机器的数据目录绝对路径（tts 安装目录、模型路径等）。
     * 只把「旧数据目录」这段换成这台机器的路径，别动别的内容；JSON 字符串
     * 里的反斜杠要按转义后的形式替换，用 JSON.stringify 取字面量片段。
     */
    const config = join(rootPath, 'config.json');
    if (pending.dataDir && resolve(pending.dataDir) !== resolve(root) && existsSync(config)) {
        const esc = (s) => JSON.stringify(s).slice(1, -1);
        const raw = readFileSync(config, 'utf8');
        const old = esc(pending.dataDir);
        /**
         * 走原子写：这是**启动路径上、`loadConfig()` 之前**唯一一次改配置。
         * 直接 `writeFileSync` 写一半断电，`config.json` 就被截断，
         * 下次启动所有设置要重配。
         */
        if (raw.includes(old))
            writeFileAtomic(config, raw.replaceAll(old, esc(resolve(root))));
    }
    /** 恢复成功后清理授权回退面（与配置原子写同一收尾阶段，早于 loadConfig()） */
    sanitizeRestoredAuth(rootPath, { keep, now });
    /** 全部成功：先落 committed，再清理暂存/pending/失败标记，最后删 journal */
    journal.phase = 'committed';
    writeRestoreJournal(rootPath, journal);
    rmSync(join(rootPath, '.restore'), { recursive: true, force: true });
    rmSync(join(rootPath, '.restore-pending.json'), { force: true });
    /** 成功一次就把上一次的失败标记清掉，否则面板会一直显示「上次恢复失败」 */
    rmSync(join(rootPath, '.restore-failed.json'), { force: true });
    clearRestoreJournal(rootPath);
    return { applied: files.length, kept: moved.size ? keep : null };
}
/** 备份清单：完整包 + D11 purge 的行级备份，供面板只读展示。 */
export function listBackups(root) {
    const dir = dirOf(root);
    if (!existsSync(dir))
        return [];
    const out = [];
    for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (!statSync(full).isFile())
            continue;
        const kind = name.startsWith(BACKUP_PREFIX) && name.endsWith('.zip')
            ? 'full'
            : name.startsWith('pre-retention-') && name.endsWith('.json') ? 'retention' : null;
        if (!kind)
            continue;
        const st = statSync(full);
        out.push({ name, kind, bytes: st.size, at: st.mtimeMs });
    }
    return out.sort((a, b) => b.at - a.at);
}
/**
 * 面板「用这一份恢复」能不能接这个名字——只认我们自己打出来的整包 zip。
 *
 * 面板传上来的名字来自备份清单，但它终究是**请求参数**：挡掉路径分隔符和
 * `..`，再卡 `BACKUP_PREFIX` + `.zip` 两头，剩下的才可能落到 `backups/` 里。
 * 抽成纯函数是为了单测（`test/backup-import.test.js`），路由里只剩一句话。
 */
export function isFullBackupName(name) {
    const s = String(name ?? '');
    if (!s || s !== s.trim())
        return false;
    if (s.includes('/') || s.includes('\\') || s.includes('..'))
        return false;
    return s.startsWith(BACKUP_PREFIX) && s.toLowerCase().endsWith('.zip');
}
/**
 * 恢复一份**别的版本**打出来的备份时，给一句人话提醒。
 *
 * 不拦：`schema` / `app` 才是硬门槛（`stageRestore` 里已经卡了），版本号只说明
 * 「数据结构可能对不上」。但也不能一声不吭——把 0.x 的包往 1.x 里恢复，缺的字段
 * 会以默认值出现，事后很难追。
 *
 * 大版本不同要说重一点：那已经不是「少几个字段」的量级。
 */
export function versionGapText(fromVersion, toVersion) {
    const from = String(fromVersion ?? '').trim();
    const to = String(toVersion ?? '').trim();
    if (!from || !to || from === to)
        return '';
    const major = (v) => Number(String(v).split('.')[0]) || 0;
    return major(from) !== major(to)
        ? `这份备份来自 v${from}，当前是 v${to}：**大版本不同**，数据结构大概率对不上，恢复前先想清楚。`
        : `这份备份来自 v${from}，当前是 v${to}：格式基本兼容，但新增字段会以默认值出现。`;
}
/**
 * D11 `purge` 备份的**行级还原**（§3③）。
 *
 * 和整包恢复是两件事：这里只把 `pre-retention-*.json` 里带原文的行插回去，
 * 不碰配置、不覆盖别的文件。抽成纯函数是为了能拿假 store 直接测，
 * 不用起整个 host。
 *
 * 三条硬要求：
 *  · **原样插回** —— 走 store 的 `insertRaw()`，不调用 `memory.add()` /
 *    `journal.add()`：前者会触发 `supersede()` 顺手作废相似事实，后者会
 *    重算 `level`/`keepUntil` 并丢掉 `accessed`/`invalidAt`/`vec`。
 *  · **幂等** —— 同一份重复还原、或目标行已经存在，都只报 `skipped`。
 *  · 重复还原不重开 sweep 由调用方（host）负责，这里不碰配置。
 *
 * @returns {{facts:number, journal:number, skipped:number}}
 */
export function restoreRetentionRows({ payload, memory, journal }) {
    const facts = Array.isArray(payload?.facts) ? payload.facts : [];
    const rows = Array.isArray(payload?.journal) ? payload.journal : [];
    const existing = new Set((memory.retention?.entries?.() || []).map((e) => JSON.stringify([
        String(e.scope || 'global'), String(e.chatId || ''), String(e.text ?? e.id ?? ''),
    ])));
    const seenFacts = new Set();
    const seenRows = new Set();
    let insertedFacts = 0;
    let insertedRows = 0;
    let skipped = 0;
    for (const raw of facts) {
        const row = {
            scope: raw.scope === 'chat' ? 'chat' : 'global',
            chatId: String(raw.chatId || ''),
            text: String(raw.text ?? raw.id ?? ''),
            w: Number(raw.w) || 1,
            at: Number(raw.at) || 0,
            src: raw.src ?? null,
            until: Number(raw.until) || 0,
            expiredBy: String(raw.expiredBy || ''),
            /**
             * 「原样插回」的字段清单要跟着 `retention.entries()` 走。
             * 这里漏一个，还原出来的那条就退回默认值——`status` 丢了最要命：
             * 「听说的」会变成「本人说的」，注入时不再带后缀。
             */
            status: String(raw.status || 'fact'),
            tier: String(raw.tier || 'long'),
            /** A2 双时态 / E1 指令 / E3 时效 / E2 待跟进：跟 `retention.entries()` 走 */
            kind: String(raw.kind || 'world'),
            occurredAt: Number(raw.occurredAt) || 0,
            directive: raw.directive === true,
            validFrom: Number(raw.validFrom) > 0 ? Number(raw.validFrom) : 0,
            validUntil: Number(raw.validUntil) > 0 ? Number(raw.validUntil) : 0,
            followUp: raw.followUp && Number(raw.followUp.at) > 0
                ? {
                    at: Number(raw.followUp.at),
                    tries: Math.max(0, Number(raw.followUp.tries) || 0),
                    ...(raw.followUp.question ? { question: String(raw.followUp.question).slice(0, 60) } : {}),
                }
                : null,
            pin: Number(raw.pin) || 0,
            reviewedAt: Number(raw.reviewedAt) || 0,
            /** G8 注入热度：跟着 retention.entries() 走，漏了还原就丢抗遗忘记录 */
            hitDays: Math.max(0, Math.trunc(Number(raw.hitDays) || 0)),
            lastHitDay: String(raw.lastHitDay || ''),
            lastHit: Number(raw.lastHit) || 0,
            archivedAt: Number(raw.archivedAt) || 0,
            /** 阶段8：被取代指针，跟着 retention.entries() 走，漏了还原就断链 */
            supersededBy: String(raw.supersededBy || ''),
            /** 变更留痕：跟着 `retention.entries()` 走，漏了还原就丢掉"改过什么" */
            updatedAt: Number(raw.updatedAt) || 0,
            changes: Array.isArray(raw.changes) ? raw.changes.slice(-6) : [],
            links: Array.isArray(raw.links) ? raw.links.slice(-3) : [],
            /** 标签：跟着 `retention.entries()` 走，漏一个还原就丢归类 */
            tags: Array.isArray(raw.tags) ? raw.tags : [],
            /** 证据账本三件套：跟着 `retention.entries()` 走，漏一个还原就丢证据 */
            proofs: Math.max(0, Number(raw.proofs) || 0),
            evidence: Array.isArray(raw.evidence) ? raw.evidence.slice(0, 12) : [],
            confidence: (() => {
                const v = Number(raw.confidence);
                return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
            })(),
        };
        if (!row.text) {
            skipped += 1;
            continue;
        }
        const key = JSON.stringify([row.scope, row.chatId, row.text]);
        if (seenFacts.has(key) || existing.has(key)) {
            skipped += 1;
            continue;
        }
        seenFacts.add(key);
        if (memory.insertRaw?.(row))
            insertedFacts += 1;
        else
            skipped += 1;
    }
    for (const raw of rows) {
        const id = String(raw?.id ?? '');
        if (!id || seenRows.has(id)) {
            skipped += 1;
            continue;
        }
        seenRows.add(id);
        if (journal.get?.(id)) {
            skipped += 1;
            continue;
        }
        /** 整行照抄：`normRow()` 会认蛇形/驼峰两套字段名，保留全部状态 */
        if (journal.insertRaw?.({ ...raw, id }))
            insertedRows += 1;
        else
            skipped += 1;
    }
    return { facts: insertedFacts, journal: insertedRows, skipped };
}
