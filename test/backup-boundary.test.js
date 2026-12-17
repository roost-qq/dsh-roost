/**
 * 111 · U12 批 1：备份恢复安全边界（H-P0-1 前半）。
 *
 * 全部临时目录、不碰真实 dataDir；覆盖 §6 A 的 10 类场景：
 * inode/硬链接/符号链接/junction、路径逃逸、EXDEV copy 回退、root/父段
 * 身份变化、失败反序回滚、journal 断电恢复（applying/committed）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  constants as fsConstants, copyFileSync, existsSync, linkSync, lstatSync,
  mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkPath, dataBoundary, moveChecked, readRestoreJournal, runRestoreMoves,
  safeRel, unsafePath, writeRestoreJournal,
} from '../src/backup-boundary.js';
import * as backup from '../src/backup.js';

const {
  applyPendingRestore, createBackup, failedRestore, pendingRestore, recoverInterruptedRestore,
  stageRestore,
} = backup;
const fixedNow = new Date('2026-12-17T02:00:00.000Z');

function temp(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

function scene(t, { srcExtra = null, rootExtra = null } = {}) {
  const src = temp(t, 'roost-bn-src-');
  const root = temp(t, 'roost-bn-root-');
  const out = temp(t, 'roost-bn-zip-');
  writeFileSync(join(src, 'config.json'), JSON.stringify({ server: { port: 17321 }, mark: 'NEW' }));
  writeFileSync(join(src, 'f1.txt'), 'NEW-1');
  writeFileSync(join(src, 'f2.txt'), 'NEW-2');
  writeFileSync(join(src, 'f3.txt'), 'NEW-3');
  writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 }, mark: 'OLD' }));
  writeFileSync(join(root, 'f1.txt'), 'OLD-1');
  writeFileSync(join(root, 'f2.txt'), 'OLD-2');
  writeFileSync(join(root, 'f3.txt'), 'OLD-3');
  if (srcExtra) srcExtra(src);
  if (rootExtra) rootExtra(root);
  const exp = createBackup({ root: src, out, now: fixedNow, version: '1.4.13' });
  stageRestore({ zip: exp.file, root });
  assert.ok(existsSync(join(root, '.restore')), '前置：暂存已就绪');
  return { src, root, out, zip: exp.file };
}

const read = (p) => readFileSync(p, 'utf8');
const catchIt = (fn) => { try { fn(); } catch (e) { return e; } return null; };

test('B1 合法往返：apply 成功、旧文件进 pre-restore、stage/pending/journal 清', (t) => {
  const { root } = scene(t);
  const r = applyPendingRestore({ root, now: 1700000001000 });
  assert.equal(r.applied, 4);
  assert.equal(read(join(root, 'f1.txt')), 'NEW-1');
  assert.equal(read(join(root, 'f2.txt')), 'NEW-2');
  assert.equal(read(join(root, 'f3.txt')), 'NEW-3');
  assert.ok(r.kept && r.kept.includes('pre-restore-1700000001000'));
  assert.equal(read(join(r.kept, 'f1.txt')), 'OLD-1');
  assert.equal(pendingRestore(root), null);
  assert.equal(existsSync(join(root, '.restore')), false);
  assert.equal(readRestoreJournal(root), null, '成功后 journal 要清');
  assert.equal(existsSync(join(root, '.restore-failed.json')), false);
});

test('B2 nlink>1 硬链接源（.restore 内）被拒，外部文件与旧内容不动', (t) => {
  const { root } = scene(t);
  const outside = temp(t, 'roost-bn-out-');
  const ext = join(outside, 'ext.txt');
  writeFileSync(ext, 'OUTSIDE');
  const staged = join(root, '.restore', 'f1.txt');
  rmSync(staged, { force: true });
  linkSync(ext, staged);
  assert.equal(lstatSync(staged).nlink, 2, '前置：硬链接 nlink=2');
  const err = catchIt(() => applyPendingRestore({ root, now: 1700000002000 }));
  assert.ok(err, '硬链接源必须被拒');
  assert.match(err.message, /硬链接|不安全/);
  assert.equal(err.code, 'UNSAFE_PATH');
  assert.equal(read(join(root, 'f1.txt')), 'OLD-1', '目标不得被写入');
  assert.equal(read(ext), 'OUTSIDE', '外部文件不得被改');
});

test('B3 目标旧文件是硬链接被拒，已挪旧文件反序回滚', (t) => {
  const { root } = scene(t);
  const outside = temp(t, 'roost-bn-out-');
  const ext = join(outside, 'ext.txt');
  writeFileSync(ext, 'OUTSIDE');
  const oldF1 = join(root, 'f1.txt');
  rmSync(oldF1, { force: true });
  linkSync(ext, oldF1);
  const oldConfig = read(join(root, 'config.json'));
  const err = catchIt(() => applyPendingRestore({ root, now: 1700000003000 }));
  assert.ok(err);
  assert.match(err.message, /硬链接|不安全/);
  assert.equal(read(oldF1), 'OUTSIDE', '硬链接目标不被搬走/改写');
  assert.equal(read(ext), 'OUTSIDE');
  assert.equal(read(join(root, 'config.json')), oldConfig, '提前挪走的旧文件要回滚');
});

test('B4 暂存父目录被换成 junction 拒绝（需环境支持 junction/symlink）', (t) => {
  const { root } = scene(t, {
    srcExtra: (src) => {
      mkdirSync(join(src, 'sub'), { recursive: true });
      writeFileSync(join(src, 'sub', 'a.txt'), 'NEW-SUB');
    },
    rootExtra: (root) => {
      mkdirSync(join(root, 'sub'), { recursive: true });
      writeFileSync(join(root, 'sub', 'a.txt'), 'OLD-SUB');
    },
  });
  const outside = temp(t, 'roost-bn-out-');
  writeFileSync(join(outside, 'a.txt'), 'OUTSIDE');
  const stageSub = join(root, '.restore', 'sub');
  rmSync(stageSub, { recursive: true, force: true });
  try {
    symlinkSync(outside, stageSub, 'junction');
  } catch {
    t.skip('当前环境不能创建 junction/符号链接');
    return;
  }
  const err = catchIt(() => applyPendingRestore({ root, now: 1700000004000 }));
  assert.ok(err, 'junction 必须被拒');
  assert.match(err.message, /不安全|符号链接/);
  assert.equal(read(join(outside, 'a.txt')), 'OUTSIDE', '不得写到 junction 外部');
  assert.equal(read(join(root, 'sub', 'a.txt')), 'OLD-SUB', '旧内容不动');
});

test('B5 safeRel / checkPath / unsafePath：路径逃逸与逐组件校验', (t) => {
  for (const bad of ['', '../x', 'a/../b', '/etc/passwd', 'C:/x', 'a\\b', 'a//b', 'a/./b', 'a:b', 'a\0b']) {
    assert.equal(safeRel(bad), false, `safeRel 应拒绝 ${JSON.stringify(bad)}`);
  }
  assert.equal(safeRel('personas/小栖.md'), true);
  assert.equal(safeRel('data/a.json'), true);

  const root = temp(t, 'roost-bn-cp-');
  mkdirSync(join(root, 'd'));
  writeFileSync(join(root, 'd', 'a.txt'), 'A');
  const b = dataBoundary(root);
  assert.ok(b.root && b.id);
  const present = checkPath(b, 'd/a.txt');
  assert.equal(present.kind, 'present');
  assert.ok(typeof present.key === 'string' && present.key.length > 0);
  assert.equal(checkPath(b, 'd/none.txt').kind, 'absent');
  const created = checkPath(b, 'x/y', { dir: true, create: true });
  assert.equal(created.kind, 'present');
  assert.ok(existsSync(join(root, 'x', 'y')));

  for (const bad of ['../x', '/etc/passwd', 'C:/x', 'a\\b', 'a:b', 'a//b', '']) {
    const err = catchIt(() => checkPath(b, bad));
    assert.ok(err, `checkPath 应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(err.code, 'UNSAFE_PATH');
  }
  const u = unsafePath('x', 'why');
  assert.equal(u.code, 'UNSAFE_PATH');
  assert.match(u.message, /不安全/);
});

test('B6 目标位置是目录（旧 keepOld 静默跳过）→ 报错并回滚，旧文件全部恢复', (t) => {
  const { root } = scene(t);
  const oldConfig = read(join(root, 'config.json'));
  rmSync(join(root, 'f1.txt'), { force: true });
  mkdirSync(join(root, 'f1.txt'));
  const err = catchIt(() => applyPendingRestore({ root, now: 1700000006000 }));
  assert.ok(err, '目录占位必须报错');
  assert.match(err.message, /不是普通文件|不安全/);
  assert.equal(read(join(root, 'config.json')), oldConfig);
  assert.equal(read(join(root, 'f2.txt')), 'OLD-2');
  assert.equal(read(join(root, 'f3.txt')), 'OLD-3');
  assert.ok(lstatSync(join(root, 'f1.txt')).isDirectory(), '目录保持原样');
  const marker = failedRestore(root);
  assert.ok(marker && marker.kind === 'restore', '要留失败标记且 kind=restore');
  assert.deepEqual(marker.residual, [], '没有残留');
});

test('B7 EXDEV：copy 回退用 COPYFILE_EXCL 且复核源 key；源被换则拒并清半成品', (t) => {
  const root = temp(t, 'roost-bn-xdev-');
  const b = dataBoundary(root);
  writeFileSync(join(root, 'src.txt'), 'PAYLOAD');
  const modes = [];
  const exdev = () => { const e = new Error('xdev'); e.code = 'EXDEV'; throw e; };
  const r = moveChecked({
    srcBoundary: b, dstBoundary: b, srcRel: 'src.txt', dstRel: 'moved/dst.txt',
    renameImpl: exdev,
    copyImpl: (from, to, mode) => {
      modes.push(mode);
      copyFileSync(from, to, mode);
    },
  });
  assert.equal(r.copied, true);
  assert.equal(modes[0], fsConstants.COPYFILE_EXCL, '必须用 COPYFILE_EXCL 独占创建');
  assert.equal(existsSync(join(root, 'src.txt')), false);
  assert.equal(read(join(root, 'moved', 'dst.txt')), 'PAYLOAD');

  writeFileSync(join(root, 'src2.txt'), 'ORIG');
  const err = catchIt(() => moveChecked({
    srcBoundary: b, dstBoundary: b, srcRel: 'src2.txt', dstRel: 'dst2.txt',
    renameImpl: exdev,
    copyImpl: (from, to, mode) => {
      copyFileSync(from, to, mode);
      // 模拟 copy 期间源被换成另一个 inode
      rmSync(from);
      writeFileSync(from, 'SWAPPED');
    },
  }));
  assert.ok(err, 'copy 中源被换必须拒');
  assert.equal(err.code, 'UNSAFE_PATH');
  assert.equal(existsSync(join(root, 'dst2.txt')), false, '半成品目标要清掉');
  assert.equal(read(join(root, 'src2.txt')), 'SWAPPED', '不删被换后的源文件');
});

test('B8 root/父段身份变化：boundary 旧快照校验失败、key 变化可检测', (t) => {
  const root = temp(t, 'roost-bn-id-');
  writeFileSync(join(root, 'a.txt'), 'A');
  const b = dataBoundary(root);
  assert.equal(checkPath(b, 'a.txt').kind, 'present');
  const moved = root + '-moved';
  renameSync(root, moved);
  mkdirSync(root);
  writeFileSync(join(root, 'a.txt'), 'A2');
  t.after(() => rmSync(moved, { recursive: true, force: true }));
  const err = catchIt(() => checkPath(b, 'a.txt'));
  assert.ok(err && err.code === 'UNSAFE_PATH');
  assert.match(err.message, /身份已变化|不安全/);
  const err2 = catchIt(() => moveChecked({ srcBoundary: b, dstBoundary: b, srcRel: 'a.txt', dstRel: 'b.txt' }));
  assert.ok(err2 && err2.code === 'UNSAFE_PATH');

  const root2 = temp(t, 'roost-bn-id2-');
  mkdirSync(join(root2, 'sub'));
  writeFileSync(join(root2, 'sub', 'f.txt'), '1');
  const b2 = dataBoundary(root2);
  const k1 = checkPath(b2, 'sub/f.txt').key;
  renameSync(join(root2, 'sub'), join(root2, 'subOld'));
  mkdirSync(join(root2, 'sub'));
  writeFileSync(join(root2, 'sub', 'f.txt'), '2');
  const k2 = checkPath(b2, 'sub/f.txt').key;
  assert.notEqual(k1, k2, '父段 inode 变了 key 必须变');
});

test('B9 第 N 个文件失败：反序回滚、标记 kind=restore、journal 清掉', (t) => {
  const { root } = scene(t);
  let n = 0;
  const moveImpl = (from, to) => {
    // 只计替换阶段（from 在 .restore 内）
    if (String(from).replace(/\\/g, '/').includes('/.restore/')) {
      n += 1;
      if (n === 3) throw new Error('磁盘满');
    }
    mkdirSync(join(to, '..'), { recursive: true });
    try {
      // 真实移动
      copyFileSync(from, to);
      rmSync(from, { force: true });
    } catch (e) { throw e; }
  };
  const err = catchIt(() => applyPendingRestore({ root, now: 1700000009000, moveImpl }));
  assert.ok(err && /恢复失败/.test(err.message));
  assert.equal(read(join(root, 'config.json')).includes('OLD'), true);
  assert.equal(read(join(root, 'f1.txt')), 'OLD-1');
  assert.equal(read(join(root, 'f2.txt')), 'OLD-2');
  assert.equal(read(join(root, 'f3.txt')), 'OLD-3');
  assert.equal(readRestoreJournal(root), null);
  const marker = failedRestore(root);
  assert.ok(marker && marker.kind === 'restore');
  assert.deepEqual(marker.residual, []);
  assert.equal(existsSync(join(root, '.restore')), false);
  assert.equal(pendingRestore(root), null);
});

test('B10 断电恢复（applying）：反向还原到恢复前、写失败标记、再次启动不重跑', (t) => {
  const root = temp(t, 'roost-bn-rec-');
  mkdirSync(join(root, 'backups', 'pre-restore-123'), { recursive: true });
  mkdirSync(join(root, '.restore'), { recursive: true });
  // 恢复前：root 旧内容；keep 里是已挪走的旧内容；root 的 config 已被新内容替换
  writeFileSync(join(root, 'backups', 'pre-restore-123', 'config.json'), 'OLD-CONFIG');
  writeFileSync(join(root, 'backups', 'pre-restore-123', 'f1.txt'), 'OLD-1');
  writeFileSync(join(root, 'config.json'), 'NEW-CONFIG');
  writeFileSync(join(root, '.restore', 'f1.txt'), 'NEW-1');
  writeFileSync(join(root, '.restore-pending.json'), JSON.stringify({ at: 123, files: 2 }));
  writeRestoreJournal(root, {
    v: 1, phase: 'applying', at: 123, keep: 'backups/pre-restore-123', stage: '.restore',
    steps: [
      { rel: 'config.json', sys: 'old', fromKey: 'a', toKey: 'b', done: true },
      { rel: 'f1.txt', sys: 'old', fromKey: 'c', toKey: 'd', done: true },
      { rel: 'config.json', sys: 'stage', fromKey: 'e', toKey: 'f', done: true },
    ],
  });

  const rec = recoverInterruptedRestore({ root, now: 1700000010000 });
  assert.equal(rec.recovered, true);
  assert.deepEqual(rec.residual, []);
  assert.equal(read(join(root, 'config.json')), 'OLD-CONFIG', '旧配置还原');
  assert.equal(read(join(root, 'f1.txt')), 'OLD-1', '旧文件还原');
  assert.equal(readRestoreJournal(root), null, 'journal 要清');
  assert.equal(existsSync(join(root, '.restore')), false, '无残留时暂存清掉');
  assert.equal(pendingRestore(root), null, 'pending 清掉，再次启动不重跑');
  const marker = failedRestore(root);
  assert.ok(marker && marker.kind === 'restore');
  assert.match(marker.error, /中断/);
  assert.deepEqual(marker.residual, []);

  const again = recoverInterruptedRestore({ root });
  assert.equal(again.recovered, false, 'journal 已清，不再恢复');
  assert.deepEqual(applyPendingRestore({ root }), { applied: 0, kept: null }, '不自动重跑');
  assert.equal(read(join(root, 'config.json')), 'OLD-CONFIG');
});

test('B11 断电恢复（committed）：只清理残留暂存/pending，不写失败标记', (t) => {
  const root = temp(t, 'roost-bn-rec2-');
  mkdirSync(join(root, '.restore'), { recursive: true });
  writeFileSync(join(root, 'config.json'), 'CURRENT');
  writeFileSync(join(root, '.restore', 'stray.txt'), 'X');
  writeFileSync(join(root, '.restore-pending.json'), JSON.stringify({ at: 1 }));
  writeRestoreJournal(root, { v: 1, phase: 'committed', at: 1, keep: '', stage: '.restore', steps: [] });
  const rec = recoverInterruptedRestore({ root });
  assert.equal(rec.recovered, true);
  assert.equal(rec.phase, 'committed');
  assert.equal(existsSync(join(root, '.restore')), false);
  assert.equal(pendingRestore(root), null);
  assert.equal(readRestoreJournal(root), null);
  assert.equal(failedRestore(root), null);
  assert.equal(read(join(root, 'config.json')), 'CURRENT');
});

test('B12 runRestoreMoves：成功执行；中途失败按 restoreOrderOf 反序回滚', (t) => {
  const root = temp(t, 'roost-bn-run-');
  const b = dataBoundary(root);
  writeFileSync(join(root, 'a.txt'), 'A');
  writeFileSync(join(root, 'b.txt'), 'B');
  const ok = runRestoreMoves({
    boundary: b,
    moves: [{ rel: 'a.txt', fromRel: 'a.txt', toRel: 'm/a.txt' }, { rel: 'b.txt', fromRel: 'b.txt', toRel: 'm/b.txt' }],
  });
  assert.deepEqual(ok.applied, ['a.txt', 'b.txt']);
  assert.equal(read(join(root, 'm', 'a.txt')), 'A');
  assert.equal(read(join(root, 'm', 'b.txt')), 'B');

  writeFileSync(join(root, 'c.txt'), 'C');
  writeFileSync(join(root, 'd.txt'), 'D');
  let calls = 0;
  const err = catchIt(() => runRestoreMoves({
    boundary: b,
    moves: [{ rel: 'c.txt', fromRel: 'c.txt', toRel: 'm2/c.txt' }, { rel: 'd.txt', fromRel: 'd.txt', toRel: 'm2/d.txt' }],
    moveImpl: (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error('boom');
      mkdirSync(join(to, '..'), { recursive: true });
      copyFileSync(from, to);
      rmSync(from, { force: true });
    },
  }));
  assert.ok(err && /恢复移动失败/.test(err.message));
  assert.equal(err.rolledBack, 1);
  assert.deepEqual(err.residual, []);
  assert.equal(read(join(root, 'c.txt')), 'C', '已完成的移动要搬回');
  assert.equal(existsSync(join(root, 'm2', 'c.txt')), false);
  assert.equal(read(join(root, 'd.txt')), 'D');
});

test('B13 stageRestore 源校验：硬链接/非普通 zip 被拒', (t) => {
  const src = temp(t, 'roost-bn-zip-src-');
  const out = temp(t, 'roost-bn-zip-out-');
  const root = temp(t, 'roost-bn-zip-root-');
  writeFileSync(join(src, 'config.json'), '{}');
  const exp = createBackup({ root: src, out, now: fixedNow });
  const hard = join(out, 'hard.zip');
  linkSync(exp.file, hard);
  assert.equal(lstatSync(hard).nlink, 2);
  assert.throws(() => stageRestore({ zip: hard, root }), /硬链接/);
  assert.equal(existsSync(join(root, '.restore')), false);
});
