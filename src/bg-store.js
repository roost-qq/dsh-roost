/**
 * 后台任务台账存储（F2 B0）。
 *
 * 落盘位置由宿主注入（B1 用 `<dataDir>/background/tasks.json`）；本模块
 * **零定时器、零 process.on、不接 host**，便于纯单测。
 *
 * 约定（handoff/143 子方案 §3.1、§3.6）：
 *   · 缺文件 → 空台账且**不建文件/目录**；
 *   · 读坏 JSON/形状 → 原文件归档为 `tasks.json.corrupt-<ts>` + `log.warn` + 空台账不抛；
 *     同目录 `.bak` 若可用则恢复（并原子修复主文件）；
 *   · 成功读后调用 `recoverOnLoad`（running→failed(interrupted-restart)、
 *     queued→cancelled、notify inflight→unknown），**load 不自动写盘**；
 *   · `save(tasks, meta?)` 用 `writeJsonAtomic`（随机 tmp + rename），
 *     写入前把上一版合法主文件留到 `.bak`（损坏的旧文件不会覆盖好 `.bak`）。
 */
import nodeFs from 'node:fs';
import { retryFileBusy, writeJsonAtomic } from './atomic.js';
import { BG_STATUSES, recoverOnLoad } from './bg-tasks.js';
export const BG_STORE_VERSION = 1;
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
        catch { /* 日志失败不影响台账 */ }
    };
}
function isValidTask(t) {
    return !!t && typeof t === 'object' && typeof t.id === 'string' && t.id.length > 0
        && typeof t.kind === 'string' && BG_STATUSES.includes(t.status);
}
/**
 * 解析台账文本：接受 envelope `{version, seq, updatedAt, tasks}` 或裸数组（老格式）。
 * 形状不对返回 null（按损坏处理）；单条缺 id/status 的脏项过滤掉。
 */
function parseLedger(text) {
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
    let version = BG_STORE_VERSION;
    let seq = 0;
    let updatedAt = 0;
    if (Array.isArray(parsed)) {
        rawTasks = parsed;
    }
    else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.tasks)) {
        rawTasks = parsed.tasks;
        if (Number.isFinite(Number(parsed.version)))
            version = Number(parsed.version);
        if (Number.isFinite(Number(parsed.seq)))
            seq = Number(parsed.seq);
        if (Number.isFinite(Number(parsed.updatedAt)))
            updatedAt = Number(parsed.updatedAt);
    }
    else {
        return null;
    }
    const tasks = rawTasks.filter(isValidTask);
    for (const t of tasks) {
        const s = Number(t.seq);
        if (Number.isFinite(s) && s > seq)
            seq = s;
    }
    return { version, seq, updatedAt, tasks };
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
    catch (e) {
        /** Windows 上偶发占用：退回复制再删，仍失败则如实 warn（不抛） */
        try {
            fs.copyFileSync(file, target);
            try {
                fs.rmSync(file, { force: true });
            }
            catch { }
            return target;
        }
        catch {
            warn(`后台任务台账损坏且归档失败：${String(e?.message ?? e).slice(0, 120)}`);
            return '';
        }
    }
}
/**
 * @param {object} opts
 * @param {string} opts.file 台账文件路径（注入便于单测）
 * @param {number|(() => number)} [opts.now] 时钟（毫秒）
 * @param {{ warn?: (m: string) => void } | ((m: string) => void)} [opts.log]
 */
export function createBgStore({ file, now, log, fs: fsIn } = {}) {
    if (typeof file !== 'string' || !file.trim())
        throw new TypeError('createBgStore 需要注入 file 路径');
    /** 可选注入 fs（B1 runner 单测用）；默认 node:fs，不影响既有调用 */
    const fs = fsIn && typeof fsIn === 'object' ? fsIn : nodeFs;
    const warn = warnOf(log);
    const bakFile = `${file}.bak`;
    /** 最近一次 load 看到的 seq（save 取大者，保证 load→裁剪→save 后 seq 不回退） */
    let seqFloor = 0;
    /**
     * 把当前主文件（仅当合法）留一份到 .bak；坏主文件不覆盖好 .bak，
     * 而是先归档成 `.corrupt-<ts>`（避免未先 load 直接 save 时坏文件被静默覆盖）。
     */
    function backupExisting() {
        try {
            if (!fs.existsSync(file))
                return;
            const text = fs.readFileSync(file, 'utf8');
            const parsed = parseLedger(text);
            if (!parsed) {
                const archived = archiveCorrupt(fs, file, nowOf(now), warn);
                warn(`后台任务台账保存前发现损坏主文件，已归档到 ${archived || '(归档失败)'}`);
                return;
            }
            writeJsonAtomic(bakFile, {
                version: parsed.version,
                seq: parsed.seq,
                updatedAt: parsed.updatedAt,
                tasks: parsed.tasks,
            }, { indent: 2, newline: true });
        }
        catch { /* 备份失败不影响主写入 */ }
    }
    /**
     * 读台账：
     *   · 缺文件 → `{ tasks: [], recovered: 0, corrupt: false }`（不建文件/目录）；
     *   · 坏文件 → 归档 + 尝试 `.bak` 恢复 + 空台账兜底；
     *   · 成功读 → `recoverOnLoad` 迁移，返回 `{ tasks, recovered, corrupt, ... }`（不自动写盘）。
     */
    function load() {
        const ms = nowOf(now);
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                return { tasks: [], recovered: 0, corrupt: false };
            warn(`后台任务台账读取失败（${e?.code || e?.message}），按空台账启动`);
            return { tasks: [], recovered: 0, corrupt: true };
        }
        let corrupt = false;
        let archived = '';
        let restoredFromBak = false;
        let parsed = parseLedger(text);
        if (!parsed) {
            corrupt = true;
            archived = archiveCorrupt(fs, file, ms, warn);
            warn(`后台任务台账损坏，已归档到 ${archived || '(归档失败)'}，尝试从 .bak 恢复`);
            /** .bak 可用则恢复：解析后原子写回主文件，避免下次启动又空台账 */
            let bakParsed = null;
            try {
                if (fs.existsSync(bakFile))
                    bakParsed = parseLedger(fs.readFileSync(bakFile, 'utf8'));
            }
            catch {
                bakParsed = null;
            }
            if (bakParsed) {
                parsed = bakParsed;
                restoredFromBak = true;
                try {
                    writeJsonAtomic(file, {
                        version: bakParsed.version,
                        seq: bakParsed.seq,
                        updatedAt: bakParsed.updatedAt,
                        tasks: bakParsed.tasks,
                    }, { indent: 2, newline: true });
                    warn(`后台任务台账已从 .bak 恢复（${bakParsed.tasks.length} 条）`);
                }
                catch (e) {
                    warn(`后台任务台账从 .bak 恢复后写回失败：${String(e?.message ?? e).slice(0, 120)}`);
                }
            }
            else {
                parsed = { version: BG_STORE_VERSION, seq: 0, updatedAt: 0, tasks: [] };
            }
        }
        const recovered = recoverOnLoad(parsed.tasks, { now: ms });
        seqFloor = Math.max(seqFloor, parsed.seq, recovered.tasks.reduce((m, t) => Math.max(m, Number(t?.seq) || 0), 0));
        const out = { tasks: recovered.tasks, recovered: recovered.recovered, corrupt };
        if (archived)
            out.archived = archived;
        if (restoredFromBak)
            out.restoredFromBak = true;
        return out;
    }
    /**
     * 原子保存台账。envelope：`{ version: 1, seq, updatedAt, tasks }`。
     * `meta.seq` 与任务里最大 seq 取大者；`meta.updatedAt` 缺省用注入时钟。
     */
    function save(tasks, meta = {}) {
        const list = Array.isArray(tasks) ? tasks : [];
        const ms = nowOf(now);
        const metaSeq = meta?.seq !== undefined && meta?.seq !== null && meta?.seq !== ''
            && Number.isFinite(Number(meta.seq))
            ? Math.max(0, Math.floor(Number(meta.seq)))
            : 0;
        let seq = Math.max(metaSeq, seqFloor);
        for (const t of list) {
            const s = Number(t?.seq);
            if (Number.isFinite(s) && s > seq)
                seq = s;
        }
        const updatedAt = meta?.updatedAt !== undefined && meta?.updatedAt !== null && meta?.updatedAt !== ''
            && Number.isFinite(Number(meta.updatedAt))
            ? Number(meta.updatedAt)
            : ms;
        seqFloor = Math.max(seqFloor, seq);
        const envelope = {
            version: BG_STORE_VERSION,
            seq,
            updatedAt,
            tasks: list,
        };
        backupExisting();
        writeJsonAtomic(file, envelope, { indent: 2, newline: true });
        return envelope;
    }
    return { load, save };
}
