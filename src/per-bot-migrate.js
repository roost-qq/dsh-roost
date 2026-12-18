/**
 * C2 per-bot 阶段 B1：迁移内核（纯模块）
 * =====================================
 *
 * 把根模式的数据目录一次性搬进 `bots/<botId>/`，共享资产（模型 / 扩展 / deps /
 * 框架 / 旧备份 / 缓存）留在根目录。设计约束（见 `handoff/141-c2-per-bot-b-precheck/子方案.md`）：
 *
 *   1. **显式触发、重启执行**：面板/接口只写请求文件，真正搬盘发生在下次启动、
 *      `setActiveBotId` 之后、任何 `dataDir()/loadConfig()` 之前；运行中不 rename
 *      （SQLite 句柄已打开，Windows 会 EBUSY 或状态分裂）。
 *   2. **先备份再动盘**：`createBackup({root, out})` 生成 `root/backups/pre-per-bot-<stamp>.zip`；
 *      备份失败就一项都不搬。
 *   3. **先落盘再动盘**：journal（`bots/.migrate-<id>.json`）每一步都 `writeFileAtomic`。
 *   4. **失败逆序回滚、不覆盖用户数据**：目标已存在只记 `residual`，绝不覆盖；
 *      全程只 rename + 清理自己产生的请求/暂存，不 `rm` 用户数据。
 *   5. **幂等**：`phase:'done'` 或「`bots/<id>/config.json` 在且根无 `config.json`」
 *      → `{ok:true, already:true}`，不重复备份/搬运。
 *
 * 控制文件统一放 `root/bots/`（保留目录，永远不参与迁移）：
 *   · `bots/.migrate-<id>.json`         迁移 journal（phase: prepared/backed_up/moving/done/rolled_back/failed）
 *   · `bots/.migrated-<id>.json`        完成审计（at / backup / movedCount）
 *   · `bots/.request-<id>.json`         迁移请求（confirm:'MIGRATE'）
 *   · `bots/.rollback-request-<id>.json` 回滚请求（confirm:'ROLLBACK'）
 */
import * as nodeFs from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { safeSeg } from './config.js';
import { writeFileAtomic } from './atomic.js';
import { createBackup as defaultCreateBackup } from './backup.js';
/** 迁移时留在根目录的共享资产 / 缓存 / 保留目录（§6.1） */
export const SHARED_KEEP = [
    'onnx-models', 'onnx-runtime',
    'tts-models', 'tts-runtime', 'tts-edge',
    'deps', 'extensions', 'tmp',
    'roost', 'backups', 'bots',
    'logs', 'voice-cache', 'archive-cache', '.market-tmp', 'media-cache',
    'activate-error.log',
];
/** 根目录保留区：永远不参与迁移/拷贝 */
export const RESERVED_ROOT = ['bots'];
const SHARED_SET = new Set(SHARED_KEEP);
const RESERVED_SET = new Set(RESERVED_ROOT);
/** 迁移控制文件名（都在 `root/bots/` 下） */
export const MIGRATE_MARKER_FILE = (botId) => `.migrate-${botId}.json`;
export const MIGRATED_MARKER_FILE = (botId) => `.migrated-${botId}.json`;
export const MIGRATE_REQUEST_FILE = (botId) => `.request-${botId}.json`;
export const ROLLBACK_REQUEST_FILE = (botId) => `.rollback-request-${botId}.json`;
const CONTROL_RE = /^\.(?:migrate|migrated|request|rollback-request)-.*\.json$/;
/** 存在任一即拒绝迁移：先让用户处理完恢复/回滚，避免语义交叉 */
const PENDING_PATHS = [
    '.restore', '.restore-pending.json', '.restore-journal.json', '.restore-failed.json',
    '.restore-auth-reset.json', '.rollback-pending.json', '.rollback-journal.json', '.rollback-stage',
];
const defaultFs = {
    existsSync: nodeFs.existsSync,
    readdirSync: nodeFs.readdirSync,
    readFileSync: nodeFs.readFileSync,
    writeFileSync: nodeFs.writeFileSync,
    mkdirSync: nodeFs.mkdirSync,
    renameSync: nodeFs.renameSync,
    statSync: nodeFs.statSync,
    lstatSync: nodeFs.lstatSync,
    rmSync: nodeFs.rmSync,
    unlinkSync: nodeFs.unlinkSync,
};
const fsOf = (fs) => (fs ? { ...defaultFs, ...fs } : defaultFs);
const nowDateOf = (now) => (now instanceof Date ? now : new Date(now ?? Date.now()));
const nowIsoOf = (now) => nowDateOf(now).toISOString();
const stampOf = (now) => nowDateOf(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
const logWarn = (log, msg) => {
    try {
        if (log && typeof log.warn === 'function')
            log.warn(msg);
    }
    catch { }
};
const logInfo = (log, msg) => {
    try {
        if (log && typeof log.info === 'function')
            log.info(msg);
    }
    catch { }
};
const backupLogOf = (log) => (msg) => {
    try {
        if (log && typeof log.info === 'function')
            log.info(msg);
        else if (log && typeof log.warn === 'function')
            log.warn(msg);
        else if (typeof log === 'function')
            log(msg);
    }
    catch { }
};
const botsDirOf = (root) => join(root, 'bots');
const botDirOf = (root, botId) => join(root, 'bots', botId);
const markerPathOf = (root, botId) => join(root, 'bots', MIGRATE_MARKER_FILE(botId));
const migratedMarkerPathOf = (root, botId) => join(root, 'bots', MIGRATED_MARKER_FILE(botId));
const requestPathOf = (root, botId) => join(root, 'bots', MIGRATE_REQUEST_FILE(botId));
const rollbackRequestPathOf = (root, botId) => join(root, 'bots', ROLLBACK_REQUEST_FILE(botId));
/** 单个路径段：防 marker 被篡改后把文件搬出 root/botDir */
function safeEntryName(name) {
    const s = String(name ?? '');
    return Boolean(s) && s !== '.' && s !== '..' && !s.includes('/') && !s.includes('\\') && !s.includes(':');
}
function readJsonSafe(file, F, log, label) {
    if (!F.existsSync(file))
        return null;
    try {
        const raw = F.readFileSync(file, 'utf8');
        const obj = JSON.parse(String(raw));
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            logWarn(log, `[per-bot] ${label} 损坏（不是对象），已忽略`);
            return null;
        }
        return obj;
    }
    catch (e) {
        logWarn(log, `[per-bot] ${label} 损坏已忽略：${e?.message ?? e}`);
        return null;
    }
}
function writeJsonAtomic(file, obj, _F) {
    writeFileAtomic(file, JSON.stringify(obj, null, 2));
}
function removeFileSafe(file, F) {
    try {
        if (F.existsSync(file))
            F.rmSync(file, { force: true });
    }
    catch { }
}
function backupAbsOf(root, marker) {
    const rel = String(marker?.backup ?? '').trim();
    if (!rel)
        return '';
    return resolve(root, ...rel.split('/'));
}
function safeBotId(botId) {
    let id = '';
    try {
        id = safeSeg(botId);
    }
    catch (e) {
        return { ok: false, id: '', message: e?.message || `botId 不合法：「${String(botId ?? '')}」` };
    }
    if (!id)
        return { ok: false, id: '', message: 'botId 不能为空' };
    return { ok: true, id };
}
/** 读迁移 journal（损坏/缺失返回 null，不抛） */
export function readMigrateMarker({ root, botId, log, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok || !root)
        return null;
    const obj = readJsonSafe(markerPathOf(root, b.id), F, log, `迁移标记 .migrate-${b.id}.json`);
    if (!obj)
        return null;
    if (obj.botId && obj.botId !== b.id) {
        logWarn(log, `[per-bot] 迁移标记 botId 不匹配（${obj.botId} ≠ ${b.id}），已忽略`);
        return null;
    }
    if (obj.entries !== undefined && !Array.isArray(obj.entries)) {
        logWarn(log, `[per-bot] 迁移标记 entries 形状不对，已忽略`);
        return null;
    }
    return obj;
}
/** 读完成审计标记（只读展示用） */
export function readMigratedMarker({ root, botId, log, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok || !root)
        return null;
    return readJsonSafe(migratedMarkerPathOf(root, b.id), F, log, `迁移审计标记 .migrated-${b.id}.json`);
}
/** 读迁移请求（损坏返回 null） */
export function readMigrateRequest({ root, botId, log, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok || !root)
        return null;
    const obj = readJsonSafe(requestPathOf(root, b.id), F, log, `迁移请求 .request-${b.id}.json`);
    if (!obj)
        return null;
    if (obj.botId && obj.botId !== b.id) {
        logWarn(log, `[per-bot] 迁移请求 botId 不匹配（${obj.botId} ≠ ${b.id}），已忽略`);
        return null;
    }
    return obj;
}
/** 读回滚请求（损坏返回 null） */
export function readRollbackRequest({ root, botId, log, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok || !root)
        return null;
    const obj = readJsonSafe(rollbackRequestPathOf(root, b.id), F, log, `回滚请求 .rollback-request-${b.id}.json`);
    if (!obj)
        return null;
    if (obj.botId && obj.botId !== b.id) {
        logWarn(log, `[per-bot] 回滚请求 botId 不匹配（${obj.botId} ≠ ${b.id}），已忽略`);
        return null;
    }
    return obj;
}
/** 原子登记迁移请求（只写请求文件，不搬盘；重启后生效） */
export function writeMigrateRequest({ root, botId, now, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok)
        return { ok: false, reason: 'bad-bot-id', message: b.message };
    if (!root)
        return { ok: false, reason: 'no-root-state', message: '没有数据根目录' };
    F.mkdirSync(botsDirOf(root), { recursive: true });
    const request = { v: 1, botId: b.id, at: nowIsoOf(now), confirm: 'MIGRATE' };
    const file = requestPathOf(root, b.id);
    writeJsonAtomic(file, request, F);
    return { ok: true, file, request };
}
/** 原子登记回滚请求（只写请求文件，不搬盘；重启后生效） */
export function writeRollbackRequest({ root, botId, now, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok)
        return { ok: false, reason: 'bad-bot-id', message: b.message };
    if (!root)
        return { ok: false, reason: 'no-root-state', message: '没有数据根目录' };
    F.mkdirSync(botsDirOf(root), { recursive: true });
    const request = { v: 1, botId: b.id, at: nowIsoOf(now), confirm: 'ROLLBACK' };
    const file = rollbackRequestPathOf(root, b.id);
    writeJsonAtomic(file, request, F);
    return { ok: true, file, request };
}
/** 清理请求文件（仅自己的控制文件） */
export function clearMigrateRequest({ root, botId, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok || !root)
        return;
    removeFileSafe(requestPathOf(root, b.id), F);
}
export function clearRollbackRequest({ root, botId, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    if (!b.ok || !root)
        return;
    removeFileSafe(rollbackRequestPathOf(root, b.id), F);
}
/**
 * 预检（只读、不写盘）。
 * 返回 `{ok, reason, message, plan:{keepShared, sharedPresent, entries:[{name,kind}]}}`；
 * 已处于 per-bot 布局时返回 `{ok:true, already:true, reason:'already-done'}`。
 */
export function precheckPerBotMigration({ root, botId, log, fs } = {}) {
    const F = fsOf(fs);
    const b = safeBotId(botId);
    const base = { ok: false, reason: '', message: '', plan: null, botId: String(botId ?? ''), root: String(root ?? '') };
    if (!b.ok)
        return { ...base, reason: 'bad-bot-id', message: b.message };
    const id = b.id;
    base.botId = id;
    if (!root || !F.existsSync(root)) {
        return { ...base, reason: 'no-root-state', message: '数据根目录不存在' };
    }
    const rootHasConfig = F.existsSync(join(root, 'config.json'));
    const botDir = botDirOf(root, id);
    const botHasConfig = F.existsSync(join(botDir, 'config.json'));
    const marker = readMigrateMarker({ root, botId: id, log, fs: F });
    const markerDone = Boolean(marker && marker.phase === 'done');
    /** failed/moving 等未完成标记存在时绝不按「布局像已迁移」放行（防掩盖根/bot 分裂） */
    const alreadyLayout = botHasConfig && !rootHasConfig && (!marker || markerDone);
    if (markerDone || alreadyLayout) {
        return {
            ...base, ok: true, already: true, reason: 'already-done',
            message: '数据已经在 per-bot 布局中，无需重复迁移',
            plan: { keepShared: [...SHARED_KEEP], sharedPresent: [], entries: [] },
        };
    }
    if (!rootHasConfig) {
        return { ...base, reason: 'no-root-state', message: '根目录没有 config.json（不是根模式数据，或已被迁走）' };
    }
    for (const p of PENDING_PATHS) {
        if (F.existsSync(join(root, p))) {
            return {
                ...base, reason: 'pending-restore-rollback',
                message: `根目录存在未决的恢复/回滚状态（${p}），请先处理或取消后再迁移`,
            };
        }
    }
    /** 任一 bot 的未完成迁移标记都拦住新迁移（含损坏的当前 bot 标记，防覆盖现场） */
    const ctrl = botsDirOf(root);
    if (F.existsSync(ctrl)) {
        let names = [];
        try {
            names = F.readdirSync(ctrl);
        }
        catch { }
        for (const n of names) {
            if (!/^\.migrate-.*\.json$/.test(n))
                continue;
            const m = readJsonSafe(join(ctrl, n), F, log, `迁移标记 ${n}`);
            if (!m) {
                if (n === MIGRATE_MARKER_FILE(id)) {
                    return { ...base, reason: 'migration-in-progress', message: `迁移标记 ${n} 损坏，请先人工处理` };
                }
                continue;
            }
            if (!m.phase || !['done', 'rolled_back'].includes(m.phase)) {
                return {
                    ...base, reason: 'migration-in-progress',
                    message: `存在未完成的迁移标记（${n}，phase=${m.phase ?? '缺失'}），请先恢复或回滚`,
                };
            }
        }
    }
    if (F.existsSync(botDir)) {
        let inside = [];
        try {
            inside = F.readdirSync(botDir);
        }
        catch (e) {
            return { ...base, reason: 'bot-dir-not-empty', message: `读 bots/${id} 失败：${e?.message ?? e}` };
        }
        /** 激活期失败日志（activate-error.log）是宿主自己落的诊断文件，不算用户数据 */
        const userItems = inside.filter((n) => n !== 'activate-error.log');
        if (userItems.length > 0) {
            return {
                ...base, reason: 'bot-dir-not-empty',
                message: `bots/${id} 已有数据（${userItems.length} 项），拒绝覆盖已有用户数据`,
            };
        }
    }
    let dirents = [];
    try {
        dirents = F.readdirSync(root, { withFileTypes: true });
    }
    catch (e) {
        return { ...base, reason: 'no-root-state', message: `读根目录失败：${e?.message ?? e}` };
    }
    const entries = [];
    const sharedPresent = [];
    for (const d of dirents) {
        const name = String(d?.name ?? '');
        if (!name)
            continue;
        if (SHARED_SET.has(name) || RESERVED_SET.has(name)) {
            if (SHARED_SET.has(name))
                sharedPresent.push(name);
            continue;
        }
        if (CONTROL_RE.test(name))
            continue;
        if (/^\.(?:restore|rollback)/.test(name))
            continue;
        if (!safeEntryName(name))
            continue;
        const isDir = typeof d?.isDirectory === 'function' ? d.isDirectory() : F.statSync(join(root, name)).isDirectory();
        entries.push({ name, kind: isDir ? 'dir' : 'file' });
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    sharedPresent.sort();
    return {
        ...base, ok: true, already: false, reason: '', message: '',
        botDirEmpty: true,
        plan: { keepShared: [...SHARED_KEEP], sharedPresent, entries },
    };
}
/** 失败/恢复冲突时：按 journal 逆序把已搬项移回根；目标已存在记 residual 不覆盖 */
function rollbackMovedOnFailure({ root, botId, marker, F, log, nowIso }) {
    const botDir = botDirOf(root, botId);
    const residual = [];
    let restored = 0;
    const entries = Array.isArray(marker.entries) ? marker.entries : [];
    for (let i = entries.length - 1; i >= 0; i--) {
        const ent = entries[i];
        if (!ent || ent.status !== 'moved')
            continue;
        if (!safeEntryName(ent.name)) {
            residual.push({ name: String(ent?.name ?? ''), why: 'unsafe-name' });
            ent.status = 'residual';
            continue;
        }
        const src = join(botDir, ent.name);
        const dst = join(root, ent.name);
        if (!F.existsSync(src)) {
            if (F.existsSync(dst)) {
                ent.status = 'rolled_back';
                restored += 1;
                continue;
            }
            residual.push({ name: ent.name, why: 'missing-both' });
            ent.status = 'residual';
            continue;
        }
        if (F.existsSync(dst)) {
            residual.push({ name: ent.name, why: 'target-exists' });
            ent.status = 'residual';
            continue;
        }
        try {
            F.renameSync(src, dst);
            ent.status = 'rolled_back';
            restored += 1;
        }
        catch (e) {
            residual.push({ name: ent.name, why: String(e?.message ?? e) });
            ent.status = 'residual';
        }
    }
    marker.residual = residual;
    marker.phase = residual.length ? 'failed' : 'rolled_back';
    marker.updatedAt = nowIso;
    if (residual.length)
        marker.failedAt = nowIso;
    logInfo(log, `[per-bot] 迁移失败回滚：已还原 ${restored} 项，残留 ${residual.length} 项`);
    return { residual, restored };
}
/** 全部搬完后的硬校验：bots/<id>/config.json 在、根无 config.json、根无任何 entries */
function verifyDoneLayout({ root, botId, marker, F }) {
    const botDir = botDirOf(root, botId);
    if (!F.existsSync(join(botDir, 'config.json'))) {
        return { ok: false, message: `迁移后 bots/${botId}/config.json 不存在` };
    }
    if (F.existsSync(join(root, 'config.json'))) {
        return { ok: false, message: '迁移后根目录仍有 config.json' };
    }
    const left = [];
    for (const ent of (Array.isArray(marker.entries) ? marker.entries : [])) {
        if (!safeEntryName(ent?.name))
            continue;
        if (F.existsSync(join(root, ent.name)))
            left.push(ent.name);
    }
    if (left.length)
        return { ok: false, message: `迁移后根目录仍有条目：${left.join('、')}` };
    return { ok: true, message: '' };
}
/**
 * 执行迁移（默认由启动接线调用；CLI/单测可直接调用）。
 * 返回 `{ok, already?, movedCount, backup, backupRel, phase, ...}`；
 * 失败返回 `{ok:false, reason, message, residual?, ...}`。
 */
export function migratePerBot(opts = {}) {
    const { root, botId, now, version = '', log } = opts;
    const F = fsOf(opts.fs);
    const backupFn = typeof opts.backup === 'function'
        ? opts.backup
        : (typeof opts.createBackup === 'function' ? opts.createBackup : defaultCreateBackup);
    const nowDate = nowDateOf(now);
    const nowIso = nowDate.toISOString();
    const b = safeBotId(botId);
    if (!b.ok)
        return { ok: false, reason: 'bad-bot-id', message: b.message };
    const id = b.id;
    if (!root || !F.existsSync(root)) {
        return { ok: false, reason: 'no-root-state', message: '数据根目录不存在' };
    }
    const markerPath = markerPathOf(root, id);
    const botDir = botDirOf(root, id);
    const rootHasConfig = F.existsSync(join(root, 'config.json'));
    const botHasConfig = F.existsSync(join(botDir, 'config.json'));
    const existingMarker = readMigrateMarker({ root, botId: id, log, fs: F });
    const existingDone = Boolean(existingMarker && existingMarker.phase === 'done');
    if (existingDone || (botHasConfig && !rootHasConfig && (!existingMarker || existingDone))) {
        return {
            ok: true, already: true, phase: 'done',
            movedCount: Number(existingMarker?.movedCount) || 0,
            backup: backupAbsOf(root, existingMarker),
            backupRel: String(existingMarker?.backup ?? ''),
            marker: existingMarker,
        };
    }
    const pre = precheckPerBotMigration({ root, botId: id, log, fs: F });
    if (!pre.ok)
        return { ok: false, reason: pre.reason, message: pre.message, plan: pre.plan };
    if (pre.already) {
        return { ok: true, already: true, phase: 'done', movedCount: 0, backup: '', backupRel: '', plan: pre.plan };
    }
    const planEntries = (pre.plan?.entries || []).map((e) => ({ name: e.name, kind: e.kind, status: 'pending' }));
    /** 1. 迁移前备份（失败即一项都不搬） */
    let backupAbs = '';
    let backupRel = '';
    try {
        const bdir = join(root, 'backups');
        F.mkdirSync(bdir, { recursive: true });
        const stamp = stampOf(nowDate);
        let targetName = `pre-per-bot-${stamp}.zip`;
        if (F.existsSync(join(bdir, targetName))) {
            let n = 2;
            while (F.existsSync(join(bdir, `pre-per-bot-${stamp}-${n}.zip`)))
                n += 1;
            targetName = `pre-per-bot-${stamp}-${n}.zip`;
        }
        const created = backupFn({ root, out: bdir, now: nowDate, version, log: backupLogOf(log) });
        const srcFile = created?.file || (created?.name ? join(bdir, created.name) : '');
        backupAbs = join(bdir, targetName);
        if (srcFile && resolve(srcFile) !== resolve(backupAbs))
            F.renameSync(srcFile, backupAbs);
        if (!F.existsSync(backupAbs))
            throw new Error('备份文件未生成');
        backupRel = relative(root, backupAbs).split(sep).join('/');
    }
    catch (e) {
        return { ok: false, reason: 'backup-failed', message: `迁移前备份失败：${e?.message ?? e}` };
    }
    /** 2. 写 journal（先落盘再动盘） */
    const marker = {
        v: 1, botId: id, phase: 'backed_up', at: nowIso, updatedAt: nowIso,
        backup: backupRel, entries: planEntries, residual: [],
    };
    const writeMarker = (m) => writeJsonAtomic(markerPath, { ...m, updatedAt: nowIso }, F);
    try {
        F.mkdirSync(botsDirOf(root), { recursive: true });
        F.mkdirSync(botDir, { recursive: true });
        writeMarker(marker);
    }
    catch (e) {
        return { ok: false, reason: 'journal-failed', message: `写迁移日志失败：${e?.message ?? e}`, backup: backupAbs, backupRel };
    }
    marker.phase = 'moving';
    writeMarker(marker);
    /** 3. 逐项 rename；每项成功都先更新 journal */
    let failedEntry = null;
    for (let i = 0; i < marker.entries.length; i++) {
        const ent = marker.entries[i];
        if (!safeEntryName(ent.name)) {
            ent.status = 'failed';
            ent.error = 'unsafe-name';
            failedEntry = { name: String(ent.name ?? ''), why: 'unsafe-name' };
            writeMarker(marker);
            break;
        }
        const src = join(root, ent.name);
        const dst = join(botDir, ent.name);
        try {
            if (!F.existsSync(src))
                throw new Error('源路径不存在');
            if (F.existsSync(dst)) {
                const err = new Error('目标已存在');
                err.code = 'EEXIST';
                throw err;
            }
            F.mkdirSync(botDir, { recursive: true });
            F.renameSync(src, dst);
            ent.status = 'moved';
            writeMarker(marker);
        }
        catch (e) {
            ent.status = 'failed';
            ent.error = String(e?.message ?? e);
            failedEntry = { name: ent.name, why: String(e?.message ?? e) };
            writeMarker(marker);
            break;
        }
    }
    if (failedEntry) {
        const rb = rollbackMovedOnFailure({ root, botId: id, marker, F, log, nowIso });
        writeMarker(marker);
        const clean = rb.residual.length === 0;
        if (clean)
            removeFileSafe(requestPathOf(root, id), F);
        return {
            ok: false, reason: 'move-failed',
            message: `搬移 ${failedEntry.name} 失败（${failedEntry.why}），${clean ? '已回滚已搬项' : '存在残留，保留现场'}`,
            failed: failedEntry, residual: rb.residual, rolledBack: rb.restored,
            phase: marker.phase, backup: backupAbs, backupRel, marker,
        };
    }
    /** 4. 校验最终布局 */
    const verify = verifyDoneLayout({ root, botId: id, marker, F });
    if (!verify.ok) {
        const rb = rollbackMovedOnFailure({ root, botId: id, marker, F, log, nowIso });
        writeMarker(marker);
        return {
            ok: false, reason: 'verify-failed', message: verify.message,
            residual: rb.residual, phase: marker.phase, backup: backupAbs, backupRel, marker,
        };
    }
    /** 5. 完成：marker done + 审计标记 + 删请求 */
    marker.phase = 'done';
    marker.movedCount = marker.entries.length;
    marker.finishedAt = nowIso;
    marker.residual = [];
    writeMarker(marker);
    try {
        writeJsonAtomic(migratedMarkerPathOf(root, id), {
            v: 1, botId: id, at: nowIso, backup: backupRel, movedCount: marker.movedCount,
        }, F);
    }
    catch (e) {
        logWarn(log, `[per-bot] 写迁移审计标记失败：${e?.message ?? e}`);
    }
    removeFileSafe(requestPathOf(root, id), F);
    logInfo(log, `[per-bot] 已迁移 ${marker.movedCount} 项到 bots/${id}，备份：${backupAbs}`);
    return {
        ok: true, already: false, phase: 'done',
        movedCount: marker.movedCount, backup: backupAbs, backupRel, marker,
    };
}
/**
 * 中断恢复：
 *   · `moving` → 续搬（源在根且目标缺 → rename；源缺目标在 → 标 moved；
 *     两边都在/都不在 → 冲突不覆盖，回滚已搬项并记 residual）；
 *   · `prepared`/`backed_up` 且无搬动 → 清理标记/请求回到未迁移；
 *   · `failed` → 保留现场并报错拦截，不自动重跑。
 */
export function recoverPerBotMigration(opts = {}) {
    const { root, botId, now, log } = opts;
    const F = fsOf(opts.fs);
    const nowDate = nowDateOf(now);
    const nowIso = nowDate.toISOString();
    const b = safeBotId(botId);
    if (!b.ok)
        return { ok: false, reason: 'bad-bot-id', message: b.message };
    const id = b.id;
    if (!root || !F.existsSync(root)) {
        return { ok: false, reason: 'no-root-state', message: '数据根目录不存在' };
    }
    const markerPath = markerPathOf(root, id);
    const marker = readMigrateMarker({ root, botId: id, log, fs: F });
    if (!marker)
        return { ok: true, recovered: false, noop: true, phase: '' };
    if (marker.phase === 'done') {
        return {
            ok: true, recovered: false, already: true, phase: 'done',
            movedCount: Number(marker.movedCount) || (Array.isArray(marker.entries) ? marker.entries.length : 0),
            backup: backupAbsOf(root, marker), marker,
        };
    }
    if (marker.phase === 'rolled_back') {
        return { ok: true, recovered: false, phase: 'rolled_back', backup: backupAbsOf(root, marker), marker };
    }
    if (marker.phase === 'failed') {
        return {
            ok: false, reason: 'migration-failed',
            message: '上次 per-bot 迁移失败并有残留，不自动重跑；请先处理残留或显式回滚',
            phase: 'failed', residual: marker.residual || [], marker, backup: backupAbsOf(root, marker),
        };
    }
    if (!['prepared', 'backed_up', 'moving'].includes(marker.phase)) {
        return {
            ok: false, reason: 'invalid-marker-phase',
            message: `迁移标记 phase 不合法（${String(marker.phase ?? '缺失')}），拒绝按 moving 处理`,
            phase: String(marker.phase ?? ''), marker, backup: backupAbsOf(root, marker),
        };
    }
    const botDir = botDirOf(root, id);
    const entries = Array.isArray(marker.entries) ? marker.entries : [];
    if (marker.phase === 'prepared' || marker.phase === 'backed_up') {
        let anyMoved = false;
        for (const ent of entries) {
            if (!safeEntryName(ent?.name))
                continue;
            const src = join(root, ent.name);
            const dst = join(botDir, ent.name);
            if (!F.existsSync(src) && F.existsSync(dst)) {
                anyMoved = true;
                break;
            }
            if (F.existsSync(src) && F.existsSync(dst)) {
                anyMoved = true;
                break;
            }
        }
        if (!anyMoved) {
            removeFileSafe(markerPath, F);
            removeFileSafe(requestPathOf(root, id), F);
            logInfo(log, `[per-bot] 清理未开始搬移的迁移标记（phase=${marker.phase}），回到未迁移`);
            return { ok: true, recovered: true, cleaned: true, phase: marker.phase, backup: backupAbsOf(root, marker) };
        }
        marker.phase = 'moving';
    }
    const writeMarker = (m) => writeJsonAtomic(markerPath, { ...m, updatedAt: nowIso }, F);
    marker.phase = 'moving';
    writeMarker(marker);
    let failure = null;
    for (const ent of entries) {
        if (failure)
            break;
        if (!safeEntryName(ent?.name)) {
            ent.status = 'conflict';
            ent.error = 'unsafe-name';
            failure = { name: String(ent?.name ?? ''), why: 'unsafe-name' };
            writeMarker(marker);
            break;
        }
        const src = join(root, ent.name);
        const dst = join(botDir, ent.name);
        const srcExists = F.existsSync(src);
        const dstExists = F.existsSync(dst);
        if (srcExists && !dstExists) {
            try {
                F.mkdirSync(botDir, { recursive: true });
                F.renameSync(src, dst);
                ent.status = 'moved';
                writeMarker(marker);
            }
            catch (e) {
                ent.status = 'failed';
                ent.error = String(e?.message ?? e);
                failure = { name: ent.name, why: String(e?.message ?? e) };
                writeMarker(marker);
            }
        }
        else if (!srcExists && dstExists) {
            ent.status = 'moved';
            writeMarker(marker);
        }
        else if (srcExists && dstExists) {
            ent.status = 'conflict';
            ent.error = 'both-exist';
            failure = { name: ent.name, why: 'both-exist' };
            writeMarker(marker);
        }
        else {
            ent.status = 'conflict';
            ent.error = 'missing-both';
            failure = { name: ent.name, why: 'missing-both' };
            writeMarker(marker);
        }
    }
    if (failure) {
        const rb = rollbackMovedOnFailure({ root, botId: id, marker, F, log, nowIso });
        const residual = [...rb.residual, { name: failure.name, why: failure.why }];
        marker.phase = 'failed';
        marker.residual = residual;
        marker.failedAt = nowIso;
        marker.updatedAt = nowIso;
        writeMarker(marker);
        return {
            ok: false, reason: 'recovery-conflict',
            message: `恢复中断迁移时遇到冲突（${failure.name}：${failure.why}），已回滚可回滚项并保留现场`,
            residual, phase: 'failed', marker, backup: backupAbsOf(root, marker),
        };
    }
    const verify = verifyDoneLayout({ root, botId: id, marker, F });
    if (!verify.ok) {
        const rb = rollbackMovedOnFailure({ root, botId: id, marker, F, log, nowIso });
        writeMarker(marker);
        return {
            ok: false, reason: 'verify-failed', message: verify.message,
            residual: rb.residual, phase: marker.phase, backup: backupAbsOf(root, marker), marker,
        };
    }
    marker.phase = 'done';
    marker.movedCount = entries.length;
    marker.finishedAt = nowIso;
    marker.residual = [];
    marker.updatedAt = nowIso;
    writeMarker(marker);
    try {
        writeJsonAtomic(migratedMarkerPathOf(root, id), {
            v: 1, botId: id, at: nowIso, backup: marker.backup || '', movedCount: entries.length,
        }, F);
    }
    catch (e) {
        logWarn(log, `[per-bot] 写迁移审计标记失败：${e?.message ?? e}`);
    }
    removeFileSafe(requestPathOf(root, id), F);
    logInfo(log, `[per-bot] 已恢复中断迁移：${entries.length} 项位于 bots/${id}`);
    return {
        ok: true, recovered: true, phase: 'done',
        movedCount: entries.length, backup: backupAbsOf(root, marker), marker,
    };
}
/**
 * 显式回滚（只对 phase==='done' 的迁移）：
 * 按 journal 逆序把 `bots/<id>/<name>` 移回根；根目标已存在 → residual 不覆盖；
 * 共享资产从未在 entries 里，天然不动；保留备份 zip。
 */
export function rollbackPerBot(opts = {}) {
    const { root, botId, now, log } = opts;
    const F = fsOf(opts.fs);
    const nowIso = nowIsoOf(now);
    const b = safeBotId(botId);
    if (!b.ok)
        return { ok: false, reason: 'bad-bot-id', message: b.message };
    const id = b.id;
    if (!root || !F.existsSync(root)) {
        return { ok: false, reason: 'no-root-state', message: '数据根目录不存在' };
    }
    const markerPath = markerPathOf(root, id);
    const marker = readMigrateMarker({ root, botId: id, log, fs: F });
    if (!marker)
        return { ok: false, reason: 'no-marker', message: '找不到迁移标记，无法回滚' };
    if (marker.phase === 'rolled_back') {
        removeFileSafe(rollbackRequestPathOf(root, id), F);
        return {
            ok: true, already: true, phase: 'rolled_back', restored: 0,
            residual: marker.residual || [], backup: backupAbsOf(root, marker), marker,
        };
    }
    /** done 正常回滚；failed（迁移失败或上次回滚残留）允许显式重试，不覆盖根已有目标 */
    if (marker.phase !== 'done' && marker.phase !== 'failed') {
        return {
            ok: false, reason: 'not-done',
            message: `迁移标记 phase=${marker.phase}，只有已完成或失败待处理的迁移才能回滚`,
            phase: marker.phase, marker,
        };
    }
    const botDir = botDirOf(root, id);
    const entries = Array.isArray(marker.entries) ? marker.entries : [];
    const residual = [];
    let restored = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
        const ent = entries[i];
        if (!safeEntryName(ent?.name)) {
            residual.push({ name: String(ent?.name ?? ''), why: 'unsafe-name' });
            if (ent)
                ent.status = 'residual';
            continue;
        }
        const src = join(botDir, ent.name);
        const dst = join(root, ent.name);
        const srcExists = F.existsSync(src);
        const dstExists = F.existsSync(dst);
        if (!srcExists && !dstExists) {
            residual.push({ name: ent.name, why: 'missing-both' });
            ent.status = 'residual';
            continue;
        }
        if (!srcExists && dstExists) {
            ent.status = 'restored';
            restored += 1;
            continue;
        }
        if (dstExists) {
            residual.push({ name: ent.name, why: 'target-exists' });
            ent.status = 'residual';
            continue;
        }
        try {
            F.renameSync(src, dst);
            ent.status = 'restored';
            restored += 1;
        }
        catch (e) {
            residual.push({ name: ent.name, why: String(e?.message ?? e) });
            ent.status = 'residual';
        }
    }
    marker.phase = residual.length ? 'failed' : 'rolled_back';
    marker.rolledBackAt = nowIso;
    marker.updatedAt = nowIso;
    marker.residual = residual;
    writeJsonAtomic(markerPath, marker, F);
    removeFileSafe(rollbackRequestPathOf(root, id), F);
    if (residual.length === 0)
        removeFileSafe(migratedMarkerPathOf(root, id), F);
    if (residual.length) {
        logWarn(log, `[per-bot] 回滚未完成：残留 ${residual.length} 项（${residual.map((r) => r.name).join('、')}）`);
    }
    else {
        logInfo(log, `[per-bot] 已回滚 ${restored} 项到根目录，备份保留：${backupAbsOf(root, marker) || '（无）'}`);
    }
    return {
        ok: residual.length === 0, phase: marker.phase, restored, residual,
        backup: backupAbsOf(root, marker), marker,
    };
}
/** 状态（只读；不建目录、不写文件） */
export function readStatus({ root, botId = '', envSet, log, fs } = {}) {
    const F = fsOf(fs);
    const rootStr = String(root ?? '');
    const env = envSet === undefined ? Boolean(botId) : Boolean(envSet);
    const base = {
        ok: true, root: rootStr, botId: '', envSet: env, layout: 'root',
        rootHasState: false, botDirHasState: false, migrated: false,
        canMigrate: false, reason: '', pendingRequest: null, pendingRollback: null,
        marker: null, backupFile: '', sharedKeep: [...SHARED_KEEP],
        /** 162 D6：bots/<id>/config.json 已存在的已迁移机器人（供面板未设 env 警告条） */
        migratedBots: [],
    };
    let id = '';
    try {
        id = safeSeg(botId);
    }
    catch {
        return { ...base, ok: false, botId: String(botId ?? ''), reason: 'bad-bot-id' };
    }
    base.botId = id;
    base.layout = id ? 'per-bot' : 'root';
    if (!rootStr)
        return { ...base, reason: 'no-root-state' };
    const rootHasState = F.existsSync(join(rootStr, 'config.json'));
    base.rootHasState = rootHasState;
    try {
        const botsRoot = join(rootStr, 'bots');
        if (F.existsSync(botsRoot)) {
            for (const name of F.readdirSync(botsRoot)) {
                if (!name || name.startsWith('.'))
                    continue;
                try {
                    if (F.statSync(join(botsRoot, name)).isDirectory()
                        && F.existsSync(join(botsRoot, name, 'config.json'))) {
                        base.migratedBots.push(name);
                    }
                }
                catch { }
            }
        }
        base.migratedBots.sort();
    }
    catch { }
    const botDirHasState = Boolean(id) && F.existsSync(join(rootStr, 'bots', id, 'config.json'));
    base.rootHasState = rootHasState;
    base.botDirHasState = botDirHasState;
    if (!id) {
        base.reason = 'no-bot-id';
        return base;
    }
    const marker = readMigrateMarker({ root: rootStr, botId: id, log, fs: F });
    base.marker = marker;
    base.pendingRequest = readMigrateRequest({ root: rootStr, botId: id, log, fs: F });
    base.pendingRollback = readRollbackRequest({ root: rootStr, botId: id, log, fs: F });
    base.migrated = Boolean((marker && marker.phase === 'done')
        || (botDirHasState && !rootHasState && (!marker || marker.phase === 'done')));
    let backupFile = '';
    if (marker?.backup) {
        const p = backupAbsOf(rootStr, marker);
        if (p && F.existsSync(p))
            backupFile = p;
    }
    if (!backupFile) {
        try {
            const bdir = join(rootStr, 'backups');
            if (F.existsSync(bdir)) {
                const zips = F.readdirSync(bdir).filter((n) => /^pre-per-bot-.*\.zip$/.test(n)).sort();
                if (zips.length)
                    backupFile = join(bdir, zips[zips.length - 1]);
            }
        }
        catch { }
    }
    base.backupFile = backupFile;
    if (base.migrated) {
        base.reason = 'already-done';
        return base;
    }
    if (base.pendingRollback) {
        base.reason = 'rollback-pending';
        return base;
    }
    if (base.pendingRequest) {
        base.reason = 'request-pending';
        return base;
    }
    const pre = precheckPerBotMigration({ root: rootStr, botId: id, log, fs: F });
    if (pre.ok && !pre.already) {
        base.canMigrate = true;
        base.reason = '';
    }
    else {
        base.reason = pre.already ? 'already-done' : (pre.reason || 'not-ready');
    }
    return base;
}
/** fail-closed：写可读错误（含 marker/备份路径）到根 activate-error.log 并抛错中止激活 */
function failClosedStartup({ root, botId, info, F, now }) {
    const markerPath = markerPathOf(root, botId);
    const backup = info?.backup || backupAbsOf(root, info?.marker || {}) || '';
    const residual = Array.isArray(info?.residual)
        ? info.residual.map((r) => `${r?.name}(${r?.why})`).join('、')
        : '';
    const msg = `per-bot 启动迁移/恢复/回滚失败：${info?.reason || 'error'}`
        + (info?.message ? `——${info.message}` : '')
        + `（botId=${botId}；标记：${markerPath}${backup ? `；备份：${backup}` : ''}${residual ? `；残留：${residual}` : ''}）`;
    try {
        F.writeFileSync(join(root, 'activate-error.log'), `${nowIsoOf(now)}\n${msg}\n\n`, { encoding: 'utf8', flag: 'a' });
    }
    catch { }
    const err = new Error(msg);
    err.code = 'PER_BOT_MIGRATION_FAILED';
    err.reason = info?.reason || '';
    throw err;
}
/**
 * 启动接线（`host.apply()` 内、`setActiveBotId` 之后、首个 `dataDir()/loadConfig()` 之前调用）。
 *   · 无 botId → 零副作用（不建 bots/、不写文件；有遗留请求只 warn 保留）；
 *   · 有迁移/恢复/回滚请求但 env 不匹配 → 不执行 + warn + 保留请求；
 *   · 迁移/恢复/回滚失败 → fail-closed（写 activate-error.log + 抛错中止激活）。
 */
export function runPerBotStartup(opts = {}) {
    const { root, botId, log } = opts;
    const F = fsOf(opts.fs);
    const backupFn = typeof opts.backup === 'function'
        ? opts.backup
        : (typeof opts.createBackup === 'function' ? opts.createBackup : defaultCreateBackup);
    const nowDate = nowDateOf(opts.now);
    const b = safeBotId(botId);
    if (!b.ok) {
        if (!String(botId ?? '').trim()) {
            try {
                if (root && F.existsSync(join(root, 'bots'))) {
                    const pending = F.readdirSync(join(root, 'bots'))
                        .filter((n) => /^\.(?:request|rollback-request)-.*\.json$/.test(n));
                    if (pending.length) {
                        logWarn(log, `[per-bot] 检测到待执行请求（${pending.join('、')}），但当前未设置 DSH_ROOST_BOT，已保留请求不执行；设置对应环境变量并重启后生效`);
                    }
                }
            }
            catch { }
            return { ok: true, noop: true, botId: '' };
        }
        throw new Error(b.message || 'botId 不合法');
    }
    const id = b.id;
    if (!root || !F.existsSync(root))
        return { ok: true, noop: true, botId: id };
    /** env 不匹配：别的 bot 的请求只 warn，不执行、不删除 */
    try {
        const ctrl = join(root, 'bots');
        if (F.existsSync(ctrl)) {
            for (const n of F.readdirSync(ctrl)) {
                const m = /^\.(?:rollback-)?request-(.+)\.json$/.exec(n);
                if (!m)
                    continue;
                if (m[1] && m[1] !== id) {
                    logWarn(log, `[per-bot] 存在属于 bot「${m[1]}」的待执行请求（${n}），当前 DSH_ROOST_BOT=${id}，不执行并保留请求`);
                }
            }
        }
    }
    catch { }
    /** 1. 中断恢复（moving/prepared/backed_up）；failed 直接拦截 */
    let marker = readMigrateMarker({ root, botId: id, log, fs: F });
    if (marker && ['moving', 'prepared', 'backed_up'].includes(marker.phase)) {
        const rec = recoverPerBotMigration({ root, botId: id, now: nowDate, log, fs: F });
        if (!rec.ok)
            failClosedStartup({ root, botId: id, info: rec, F, now: nowDate });
        if (rec.recovered || rec.cleaned) {
            logInfo(log, `[per-bot] 启动恢复完成（${rec.phase || 'done'}）${rec.movedCount ? `，共 ${rec.movedCount} 项` : ''}${rec.backup ? `，备份：${rec.backup}` : ''}`);
        }
        marker = readMigrateMarker({ root, botId: id, log, fs: F });
    }
    /** 2. 回滚请求（先于 failed 拦截：failed 态允许显式回滚重试） */
    const rbReq = readRollbackRequest({ root, botId: id, log, fs: F });
    if (rbReq && rbReq.confirm === 'ROLLBACK' && (!rbReq.botId || rbReq.botId === id)) {
        const rb = rollbackPerBot({ root, botId: id, now: nowDate, log, fs: F });
        if (!rb.ok)
            failClosedStartup({ root, botId: id, info: rb, F, now: nowDate });
        removeFileSafe(rollbackRequestPathOf(root, id), F);
        logInfo(log, `[per-bot] 已按请求回滚到根目录（${rb.restored || 0} 项）${rb.backup ? `，备份保留：${rb.backup}` : ''}`);
        return { ok: true, rolledBack: true, botId: id, ...rb };
    }
    if (rbReq)
        logWarn(log, `[per-bot] 回滚请求校验失败（confirm=${rbReq.confirm ?? ''}），已忽略并保留`);
    if (marker && marker.phase === 'failed') {
        failClosedStartup({
            root, botId: id, F, now: nowDate,
            info: {
                reason: 'migration-failed',
                message: '上次 per-bot 迁移失败并有残留，已拦截本次启动；请处理残留或显式回滚',
                residual: marker.residual || [], marker, backup: backupAbsOf(root, marker),
            },
        });
    }
    /** 3. 迁移请求 */
    const req = readMigrateRequest({ root, botId: id, log, fs: F });
    if (req) {
        if (req.confirm !== 'MIGRATE' || (req.botId && req.botId !== id)) {
            logWarn(log, `[per-bot] 迁移请求校验失败（confirm=${req.confirm ?? ''}），已忽略并保留`);
            return { ok: true, noop: true, botId: id, reason: 'bad-migrate-request' };
        }
        const m = migratePerBot({
            root, botId: id, now: nowDate, version: opts.version || '',
            log, fs: F, createBackup: backupFn,
        });
        if (!m.ok)
            failClosedStartup({ root, botId: id, info: m, F, now: nowDate });
        removeFileSafe(requestPathOf(root, id), F);
        if (m.already) {
            logInfo(log, '[per-bot] 已处于 per-bot 布局，清理重复迁移请求');
            return { ok: true, already: true, botId: id, ...m };
        }
        logInfo(log, `[per-bot] 已迁移 ${m.movedCount} 项到 bots/${id}，备份：${m.backup}`);
        return { ok: true, migrated: true, botId: id, ...m };
    }
    return { ok: true, noop: true, botId: id, marker };
}
