/**
 * U12 批 1：备份恢复的安全边界（H-P0-1 前半）。
 *
 * 只放**纯逻辑 + 文件系统校验**，不依赖 backup.ts（避免循环依赖）：
 *   · `fileId` / `dataBoundary`：目录身份锚 `dev:ino:birthtime`；
 *   · `checkPath`：逐组件 `lstat`，拒绝 symlink / junction / 硬链接（nlink !== 1）/
 *     目录占位，并校验 `realpath` 与路径一致、相对 root 不越界；
 *   · `moveChecked`：rename 优先，仅 `EXDEV` 才允许 `COPYFILE_EXCL` copy 回退；
 *     移动前后复核源/目标身份与 `nlink === 1`；
 *   · `runRestoreMoves`：按列表执行受检移动，失败时按 `restoreOrderOf` 反序回滚；
 *   · journal `.restore-journal.json` / 授权清理通知 `.restore-auth-reset.json`
 *     的小工具（原子写）。
 *
 * 所有路径参数都必须是 POSIX 相对路径（`safeRel`）；任何不合规/被替换的路径
 * 一律抛 `unsafePath()` 返回的错误，调用方据此拒绝恢复并进入 018 反序回滚。
 */
import { constants as fsConstants, copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from './atomic.js';
export const RESTORE_JOURNAL_FILE = '.restore-journal.json';
export const AUTH_RESET_FILE = '.restore-auth-reset.json';
export const ROLLBACK_PENDING_FILE = '.rollback-pending.json';
export const ROLLBACK_JOURNAL_FILE = '.rollback-journal.json';
/** 路径安全：只允许 `a/b/c.json` 这种相对 POSIX 路径（与 backup.ts 原实现逐字一致）。 */
export function safeRel(rel) {
    if (!rel || typeof rel !== 'string')
        return false;
    if (rel.includes('\\') || rel.includes('\0') || rel.startsWith('/'))
        return false;
    if (/^[a-zA-Z]:/.test(rel))
        return false;
    /** Windows 文件名禁用字符；`data/aa:b.txt` 会在 NTFS 上写进备用数据流，内容凭空消失 */
    if (/[<>:"|?*\x00-\x1f]/.test(rel))
        return false;
    return rel.split('/').every((s) => s && s !== '.' && s !== '..');
}
/**
 * 回滚的还原顺序：**显式规则**，不靠「反序」的副产物。
 *
 * 基准仍是「最后动的先还原」（`moved` 反序）。在此之上，**同一组 sqlite 的主库
 * 必须排在它的 `-wal` / `-shm` 之后**——即主库最后落地。原因：回滚中途断电时，
 * 磁盘上若是「旧 WAL + 新主库」，SQLite 会把旧事务重放到刚换上的新库
 * （见 backup.ts 文件头那条警告）。
 */
export function restoreOrderOf(moved) {
    const rev = [...moved].reverse();
    /** 主库（`x.sqlite`）排 1，sidecar（`-wal`/`-shm`）与其它文件排 0 */
    const rank = (rel) => (String(rel).endsWith('.sqlite') ? 1 : 0);
    return rev
        .map((rel, i) => ({ rel, i, r: rank(rel) }))
        /** 下标兜底：不依赖 `Array#sort` 的稳定性，同一档内仍是「最后动的先还原」 */
        .sort((a, b) => (a.r - b.r) || (a.i - b.i))
        .map((x) => x.rel);
}
/** 构造一个带 code 的安全边界错误；消息里必须带出问题路径。 */
export function unsafePath(rel, why = '路径越出数据目录边界') {
    const e = new Error(`备份恢复路径不安全：${rel}（${why}）`);
    e.code = 'UNSAFE_PATH';
    e.path = rel;
    e.why = why;
    return e;
}
/** 文件/目录身份键：`dev:ino:birthtimeNs`。 */
export function fileId(st) {
    return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}
/**
 * 为数据目录建立边界：先规范化 root（realpath），再记录 root 的目录身份。
 * @returns {{root:string, id:string}}
 */
export function dataBoundary(root) {
    if (!root || typeof root !== 'string')
        throw unsafePath(String(root), '没给数据目录');
    let real;
    try {
        real = realpathSync.native(root);
    }
    catch (e) {
        throw unsafePath(root, `数据目录不可访问：${e?.message ?? e}`);
    }
    let st;
    try {
        st = lstatSync(real, { bigint: true });
    }
    catch (e) {
        throw unsafePath(root, `读不到数据目录：${e?.message ?? e}`);
    }
    if (st.isSymbolicLink() || !st.isDirectory())
        throw unsafePath(root, '数据目录不是普通目录');
    return { root: real, id: fileId(st) };
}
const partsOf = (rel) => rel.split('/');
const parentOf = (rel) => {
    const i = rel.lastIndexOf('/');
    return i > 0 ? rel.slice(0, i) : '';
};
const absOf = (root, rel) => join(root, ...partsOf(rel));
/**
 * 逐组件校验路径。
 *
 * @param b Boundary
 * @param rel POSIX 相对路径
 * @param o `{dir?:boolean, create?:boolean}`；`dir` 表示末段要求是目录（可为缺失时创建）
 * @returns `{kind:'absent', path, key:null, st:null}` 或 `{kind:'present', path, key, st}`
 */
export function checkPath(b, rel, o = {}) {
    if (!safeRel(rel))
        throw unsafePath(rel, '非法相对路径');
    let rootSt;
    try {
        rootSt = lstatSync(b.root, { bigint: true });
    }
    catch (e) {
        throw unsafePath(rel, `数据根不可访问：${e?.message ?? e}`);
    }
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory() || fileId(rootSt) !== b.id) {
        throw unsafePath(rel, '数据根目录身份已变化（疑似被替换）');
    }
    let cur = b.root;
    const ids = [b.id];
    const parts = partsOf(rel);
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        cur = join(cur, part);
        const isDir = Boolean(o.dir) || i < parts.length - 1;
        let st;
        try {
            st = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
        }
        catch (e) {
            throw unsafePath(rel, `读取路径失败：${e?.message ?? e}`);
        }
        if (!st) {
            if (o.create && isDir) {
                try {
                    mkdirSync(cur);
                }
                catch (e) {
                    throw unsafePath(rel, `不能创建目录：${e?.message ?? e}`);
                }
                st = lstatSync(cur, { bigint: true });
            }
            else {
                return { kind: 'absent', path: cur, key: null, st: null };
            }
        }
        if (st.isSymbolicLink())
            throw unsafePath(rel, '路径里存在符号链接 / junction');
        if (isDir) {
            if (!st.isDirectory())
                throw unsafePath(rel, '目录位置被非目录占位');
        }
        else {
            if (!st.isFile())
                throw unsafePath(rel, '目标位置不是普通文件');
            if (st.nlink !== 1n)
                throw unsafePath(rel, '文件存在硬链接（nlink!==1）');
        }
        let real;
        try {
            real = realpathSync.native(cur);
        }
        catch (e) {
            throw unsafePath(rel, `realpath 失败：${e?.message ?? e}`);
        }
        const want = resolve(cur);
        if (real !== want)
            throw unsafePath(rel, 'realpath 与路径不一致（疑似经符号链接逃逸）');
        const relToRoot = relative(b.root, want);
        if (!relToRoot || isAbsolute(relToRoot) || relToRoot === '..'
            || relToRoot.startsWith(`..${sep}`) || relToRoot.startsWith('../')) {
            throw unsafePath(rel, '路径越出数据目录');
        }
        ids.push(fileId(st));
    }
    return { kind: 'present', path: cur, key: ids.join('/'), st: lstatSync(cur, { bigint: true }) };
}
function ensureParent(b, rel) {
    const p = parentOf(rel);
    if (!p)
        return;
    const st = checkPath(b, p, { dir: true, create: true });
    if (st.kind !== 'present')
        throw unsafePath(rel, '目标父目录不可用');
}
/**
 * 单步受检移动：目标必须不存在，源/目标都必须是边界内单链接普通文件。
 * 默认 rename 优先；只有 `EXDEV`（跨设备）才走 `COPYFILE_EXCL` 回退，
 * 并在删除源之前复核源 key 未变（防 TOCTOU）。注入 `moveImpl` 保留 018 测试契约。
 */
export function moveChecked(opts = {}) {
    const { srcBoundary, dstBoundary, srcRel, dstRel = srcRel, moveImpl, renameImpl = renameSync, copyImpl = copyFileSync, } = opts || {};
    if (!srcBoundary || !dstBoundary)
        throw unsafePath(srcRel, '缺少边界');
    if (!safeRel(srcRel) || !safeRel(dstRel))
        throw unsafePath(srcRel, '非法相对路径');
    const before = checkPath(srcBoundary, srcRel);
    if (before.kind !== 'present')
        throw unsafePath(srcRel, '源文件不存在');
    ensureParent(dstBoundary, dstRel);
    const dstBefore = checkPath(dstBoundary, dstRel);
    if (dstBefore.kind === 'present')
        throw unsafePath(dstRel, '目标位置已存在（拒绝覆盖）');
    let copied = false;
    if (typeof moveImpl === 'function') {
        moveImpl(before.path, dstBefore.path);
    }
    else {
        try {
            renameImpl(before.path, dstBefore.path);
        }
        catch (e) {
            if (e?.code !== 'EXDEV')
                throw e;
            try {
                copyImpl(before.path, dstBefore.path, fsConstants.COPYFILE_EXCL);
            }
            catch (e2) {
                try {
                    rmSync(dstBefore.path, { force: true });
                }
                catch { }
                throw e2;
            }
            copied = true;
            let afterSrc;
            try {
                afterSrc = checkPath(srcBoundary, srcRel);
            }
            catch (e3) {
                try {
                    rmSync(dstBefore.path, { force: true });
                }
                catch { }
                throw e3;
            }
            if (afterSrc.kind !== 'present' || afterSrc.key !== before.key) {
                try {
                    rmSync(dstBefore.path, { force: true });
                }
                catch { }
                throw unsafePath(srcRel, 'EXDEV 拷贝期间源文件被替换');
            }
            try {
                rmSync(before.path, { force: true });
            }
            catch (e4) {
                try {
                    rmSync(dstBefore.path, { force: true });
                }
                catch { }
                throw e4;
            }
        }
    }
    let afterSrc;
    try {
        afterSrc = checkPath(srcBoundary, srcRel);
    }
    catch (e) {
        throw e;
    }
    if (afterSrc.kind === 'present')
        throw unsafePath(srcRel, '移动后源文件仍存在（疑似被替换）');
    const placed = checkPath(dstBoundary, dstRel);
    if (placed.kind !== 'present' || placed.st.nlink !== 1n) {
        throw unsafePath(dstRel, '移动后目标不是普通单链接文件');
    }
    if (!moveImpl && !copied) {
        if (placed.st.dev !== before.st.dev || placed.st.ino !== before.st.ino) {
            throw unsafePath(dstRel, 'rename 后目标 inode 与源不一致');
        }
    }
    return { rel: dstRel, srcRel, key: placed.key, path: placed.path, copied };
}
/**
 * 批量受检移动：按顺序执行；中途失败时把已完成的步骤按 `restoreOrderOf`
 * 反序搬回原位置。残留项写进抛出的错误对象（`residual` / `applied`）。
 */
export function runRestoreMoves(opts = {}) {
    const { boundary, moves, moveImpl, renameImpl, copyImpl, orderOf = restoreOrderOf } = opts || {};
    if (!boundary)
        throw new Error('runRestoreMoves 缺少 boundary');
    const list = Array.isArray(moves) ? moves : [];
    const done = [];
    try {
        for (const m of list) {
            const fromRel = m.fromRel ?? m.srcRel;
            const toRel = m.toRel ?? m.dstRel ?? m.rel;
            const r = moveChecked({
                srcBoundary: boundary, dstBoundary: boundary,
                srcRel: fromRel, dstRel: toRel,
                moveImpl: m.moveImpl ?? moveImpl, renameImpl, copyImpl,
            });
            done.push({ rel: m.rel ?? toRel, fromRel, toRel, result: r });
        }
    }
    catch (e) {
        const residual = [];
        let rolledBack = 0;
        const byRel = new Map();
        for (const d of done)
            byRel.set(d.rel, d);
        const order = orderOf(done.map((d) => d.rel));
        for (const rel of order) {
            const d = byRel.get(rel);
            if (!d)
                continue;
            try {
                moveChecked({
                    srcBoundary: boundary, dstBoundary: boundary,
                    srcRel: d.toRel, dstRel: d.fromRel,
                    renameImpl, copyImpl,
                });
                rolledBack += 1;
            }
            catch (e2) {
                residual.push(`${rel}：${e2?.message ?? e2}`);
            }
        }
        const err = new Error(`恢复移动失败：${e?.message ?? e}；已回滚 ${rolledBack} / 待回滚 ${residual.length}`
            + (residual.length ? `（${residual.join('；')}）` : ''));
        err.cause = e;
        err.applied = done.map((d) => d.rel);
        err.rolledBack = rolledBack;
        err.residual = residual;
        throw err;
    }
    return { applied: done.map((d) => d.rel) };
}
/* ---------------- journal / 通知标记读写：统一原子写 ---------------- */
function markerFile(root, name) {
    return join(root, name);
}
export function readMarker(root, name) {
    try {
        const v = JSON.parse(readFileSync(markerFile(root, name), 'utf8'));
        return v && typeof v === 'object' ? v : null;
    }
    catch {
        return null;
    }
}
export function writeMarker(root, name, data) {
    writeFileAtomic(markerFile(root, name), `${JSON.stringify(data, null, 2)}\n`);
    return data;
}
export function removeMarker(root, name) {
    rmSync(markerFile(root, name), { force: true });
}
export const readRestoreJournal = (root) => readMarker(root, RESTORE_JOURNAL_FILE);
export const writeRestoreJournal = (root, data) => writeMarker(root, RESTORE_JOURNAL_FILE, data);
export const clearRestoreJournal = (root) => removeMarker(root, RESTORE_JOURNAL_FILE);
export const readAuthReset = (root) => readMarker(root, AUTH_RESET_FILE);
export const writeAuthReset = (root, data) => writeMarker(root, AUTH_RESET_FILE, data);
export const clearAuthReset = (root) => removeMarker(root, AUTH_RESET_FILE);
/** 批 2：历史回滚预约标记（`.rollback-pending.json`）与回滚三阶段 journal（`.rollback-journal.json`）。 */
export const readRollbackPending = (root) => readMarker(root, ROLLBACK_PENDING_FILE);
export const writeRollbackPending = (root, data) => writeMarker(root, ROLLBACK_PENDING_FILE, data);
export const clearRollbackPending = (root) => removeMarker(root, ROLLBACK_PENDING_FILE);
export const readRollbackJournal = (root) => readMarker(root, ROLLBACK_JOURNAL_FILE);
export const writeRollbackJournal = (root, data) => writeMarker(root, ROLLBACK_JOURNAL_FILE, data);
export const clearRollbackJournal = (root) => removeMarker(root, ROLLBACK_JOURNAL_FILE);
