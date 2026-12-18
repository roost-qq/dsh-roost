/**
 * U14 入站媒体缓存与备份隔离（T14）：media-cache 不进备份、嵌套 per-bot 路径跳过、
 * 恶意备份夹带 media-cache 时恢复被拒。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackup, shouldSkip, stageRestore } from '../src/backup.js';

function temp(t, label = 'roost-bak-mc-') {
  const dir = mkdtempSync(join(tmpdir(), label));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* 系统回收 */ } });
  return dir;
}

/** 等长替换 zip 里的文件名（local + central 头各一份） */
function patchName(buf, from, to) {
  assert.equal(from.length, to.length, '测试辅助：替换必须等长');
  const a = Buffer.from(from, 'utf8');
  const b = Buffer.from(to, 'utf8');
  const out = Buffer.from(buf);
  let hits = 0;
  for (let i = 0; i + a.length <= out.length; i++) {
    if (out.subarray(i, i + a.length).equals(a)) { b.copy(out, i); hits += 1; }
  }
  assert.ok(hits >= 2, `测试辅助：应至少命中 local 与 central 两处，实际 ${hits}`);
  return out;
}

test('T14 shouldSkip：media-cache 顶层与 bots/<id>/media-cache 跳过，不误伤同名后缀', () => {
  for (const rel of [
    'media-cache',
    'media-cache/index.json',
    'media-cache/blobs/abc.bin',
    'bots/q1/media-cache',
    'bots/q1/media-cache/index.json',
    'bots/q1/media-cache/blobs/abc.bin',
    /** 162 B2：`bots` 整树加入 SKIP（per-bot 状态/令牌不进任何备份） */
    'bots/q1/other/media-cache/a.bin',
  ]) {
    assert.equal(shouldSkip(rel), true, `应跳过 ${rel}`);
  }
  for (const rel of [
    'memory.json',
    'personas/media-cache.md',
    'media-cache-notes.txt',
    'my-media-cache/index.json',
    'x/media-cache/a.bin',
  ]) {
    assert.equal(shouldSkip(rel), false, `不应误伤 ${rel}`);
  }
});

test('T14 备份导出不含 media-cache（含 per-bot 嵌套），同名字样文件照常带走', (t) => {
  const src = temp(t);
  writeFileSync(join(src, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  writeFileSync(join(src, 'memory.json'), '{"list":[]}', 'utf8');
  mkdirSync(join(src, 'personas'), { recursive: true });
  writeFileSync(join(src, 'personas', 'media-cache.md'), '# 同名后缀不是缓存', 'utf8');
  mkdirSync(join(src, 'media-cache', 'blobs'), { recursive: true });
  writeFileSync(join(src, 'media-cache', 'index.json'), '{"version":1}', 'utf8');
  writeFileSync(join(src, 'media-cache', 'blobs', 'x.bin'), Buffer.from([1, 2, 3]));
  mkdirSync(join(src, 'bots', 'q1', 'media-cache'), { recursive: true });
  writeFileSync(join(src, 'bots', 'q1', 'media-cache', 'index.json'), '{"version":1}', 'utf8');

  const out = temp(t, 'roost-bak-mc-out-');
  const exp = createBackup({ root: src, out, now: new Date('2026-12-10T03:00:00.000Z') });
  const target = temp(t, 'roost-bak-mc-target-');
  stageRestore({ zip: exp.file, root: target });
  const stage = join(target, '.restore');
  assert.equal(existsSync(join(stage, 'config.json')), true);
  assert.equal(existsSync(join(stage, 'memory.json')), true);
  assert.equal(existsSync(join(stage, 'personas', 'media-cache.md')), true, '同名后缀文件不应被跳过');
  assert.equal(existsSync(join(stage, 'media-cache')), false, '顶层 media-cache 不进备份');
  assert.equal(existsSync(join(stage, 'bots', 'q1', 'media-cache')), false, 'per-bot media-cache 不进备份');
});

test('T14 恶意备份夹带 media-cache 条目时 stageRestore 拒绝且不留 .restore', (t) => {
  const root = temp(t);
  writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  // 造一个 13 字符相对路径的同长条目，之后替换成 media-cache/x（13 字符）
  mkdirSync(join(root, 'aaaaaaaaaaa'), { recursive: true });
  writeFileSync(join(root, 'aaaaaaaaaaa', 'x'), 'evil-cache', 'utf8');
  const exp = createBackup({ root, out: join(root, 'backups'), now: new Date('2026-12-10T03:00:00.000Z') });
  const patched = patchName(readFileSync(exp.file), 'data/aaaaaaaaaaa/x', 'data/media-cache/x');
  const badZip = join(root, 'evil.zip');
  writeFileSync(badZip, patched);
  assert.throws(() => stageRestore({ zip: badZip, root }), /不安全的路径/);
  assert.equal(existsSync(join(root, '.restore')), false, '被拒后不得留下 .restore 半成品');
  assert.equal(existsSync(join(root, 'media-cache')), false, '被拒后不得落 media-cache 目录');
});
