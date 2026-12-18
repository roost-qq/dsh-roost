// F2 B0 · 后台任务台账存储（bg-store.ts）：原子写、损坏归档、.bak 恢复、重载迁移、裁剪往返。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBgStore, BG_STORE_VERSION } from '../src/bg-store.js';
import { createTask, transition, claimNotify, pruneTerminal, BG_DEFAULT_KINDS } from '../src/bg-tasks.js';

const NOW = new Date('2026-12-18T10:00:00Z').getTime();

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-store-'));
  const file = join(dir, 'background', 'tasks.json');
  const logs = [];
  const store = (over = {}) => createBgStore({
    file,
    now: () => NOW,
    log: { warn: (m) => logs.push(m) },
    ...over,
  });
  return { dir, file, logs, store, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }) };
}

const mk = (over = {}) => createTask({
  now: NOW, kind: 'profile-rebuild', label: '重建档案', origin: 'panel', rand: 'ab12',
  kinds: BG_DEFAULT_KINDS, ...over,
});

test('S1 首次 load：缺文件返回空台账，不建文件也不建目录', () => {
  const t = fresh();
  try {
    const s = t.store();
    const r = s.load();
    assert.deepEqual(r, { tasks: [], recovered: 0, corrupt: false });
    assert.equal(existsSync(t.file), false, '不建 tasks.json');
    assert.equal(existsSync(join(t.dir, 'background')), false, '不建父目录');
    assert.equal(t.logs.length, 0);
  } finally { t.cleanup(); }
});

test('S2 save：原子写、无 .tmp、envelope 含 version/seq/updatedAt，二次保存留 .bak', () => {
  const t = fresh();
  try {
    const s = t.store();
    const a = mk({ seq: 1, rand: 'aaaa' });
    const b = mk({ seq: 2, rand: 'bbbb' });
    const env = s.save([a, b]);
    assert.equal(env.version, BG_STORE_VERSION);
    assert.equal(env.version, 1);
    assert.equal(env.seq, 2);
    assert.equal(env.updatedAt, NOW);
    assert.equal(env.tasks.length, 2);

    const raw = readFileSync(t.file, 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, env);
    assert.equal(readdirSync(join(t.dir, 'background')).filter((n) => n.includes('.tmp')).length, 0, '无 .tmp 残留');
    assert.equal(existsSync(`${t.file}.bak`), false, '首次保存无旧文件可备');

    /** 第二次保存：旧版合法内容进 .bak，主文件为新版 */
    const c = mk({ seq: 3, rand: 'cccc' });
    const env2 = s.save([a, b, c], { seq: 3 });
    assert.equal(env2.seq, 3);
    assert.equal(existsSync(`${t.file}.bak`), true);
    const bak = JSON.parse(readFileSync(`${t.file}.bak`, 'utf8'));
    assert.equal(bak.tasks.length, 2, '.bak 是上一次合法版本');
    assert.equal(JSON.parse(readFileSync(t.file, 'utf8')).tasks.length, 3);
  } finally { t.cleanup(); }
});

test('S3 损坏 JSON：不抛、归档 tasks.json.corrupt-<ts>、warn、空台账启动', () => {
  const t = fresh();
  try {
    const dir = join(t.dir, 'background');
    const s0 = t.store();
    s0.save([mk({ seq: 1 })]);
    /** 半截 JSON */
    writeFileSync(t.file, '{"version":1,"tasks":[{"id":"bg-x"', 'utf8');
    const s = t.store();
    const r = s.load();
    assert.deepEqual(r.tasks, []);
    assert.equal(r.recovered, 0);
    assert.equal(r.corrupt, true);
    assert.equal(t.logs.some((m) => /损坏/.test(m)), true, '要 warn');

    const names = readdirSync(dir);
    const archived = names.filter((n) => n.startsWith('tasks.json.corrupt-'));
    assert.equal(archived.length, 1, `归档命名 tasks.json.corrupt-<ts>，实际 ${names.join(',')}`);
    assert.equal(readFileSync(join(dir, archived[0]), 'utf8'), '{"version":1,"tasks":[{"id":"bg-x"', '原始坏文件内容保留');
    assert.equal(existsSync(t.file), false, '坏文件已移走');
  } finally { t.cleanup(); }
});

test('S4 损坏 + 可用 .bak：从 .bak 恢复任务并修复主文件，corrupt 仍如实标记', () => {
  const t = fresh();
  try {
    const s = t.store();
    const a = mk({ seq: 1, rand: 'aaaa', dedupeKey: 'profile-rebuild:p1' });
    s.save([a]);
    s.save([a, mk({ seq: 2, rand: 'bbbb' })]);
    /** 主文件写坏，.bak 还是只有 a 的合法版本 */
    writeFileSync(t.file, 'not-json', 'utf8');
    const s2 = t.store();
    const r = s2.load();
    assert.equal(r.corrupt, true);
    assert.equal(r.restoredFromBak, true);
    assert.equal(r.tasks.length, 1);
    assert.equal(r.tasks[0].id, a.id);
    const fixed = JSON.parse(readFileSync(t.file, 'utf8'));
    assert.equal(fixed.tasks.length, 1, '主文件从 .bak 修复');
    const names = readdirSync(join(t.dir, 'background'));
    assert.equal(names.some((n) => n.startsWith('tasks.json.corrupt-')), true);
    assert.equal(t.logs.some((m) => /bak/.test(m)), true);
  } finally { t.cleanup(); }
});

test('S5 重载恢复迁移：running→failed(interrupted-restart)、queued→cancelled、notify inflight→unknown；load 不自动写盘', () => {
  const t = fresh();
  try {
    const running = transition(mk({ seq: 1, rand: 'r001' }), 'start', NOW - 5000);
    const queued = mk({ seq: 2, rand: 'q001', dedupeKey: 'k-q' });
    const doneInflight = claimNotify(
      transition(transition(mk({ seq: 3, rand: 'd001' }), 'start', NOW - 5000), 'done', NOW - 4000),
      'bg:owner:abc:1234', NOW - 3000,
    );
    const s = t.store();
    s.save([running, queued, doneInflight]);
    const rawBefore = readFileSync(t.file, 'utf8');

    const s2 = t.store();
    const r = s2.load();
    assert.equal(r.recovered, 3);
    assert.equal(r.corrupt, false);
    const byId = Object.fromEntries(r.tasks.map((x) => [x.id, x]));
    assert.equal(byId[running.id].status, 'failed');
    assert.equal(byId[running.id].error.code, 'interrupted-restart');
    assert.equal(byId[queued.id].status, 'cancelled');
    assert.equal(byId[queued.id].error.code, 'stale-before-restart');
    assert.equal(byId[doneInflight.id].status, 'done');
    assert.equal(byId[doneInflight.id].notify.state, 'unknown');
    assert.equal(byId[doneInflight.id].notify.attemptId, 'bg:owner:abc:1234');
    assert.equal(readFileSync(t.file, 'utf8'), rawBefore, 'load 不自动写盘（等调用方 save）');

    /** 再次 load 仍按磁盘旧状态迁移，直到调用方保存归一侧 */
    const r2 = s2.load();
    assert.equal(r2.recovered, 3);
  } finally { t.cleanup(); }
});

test('S6 裁剪 + 保存往返：pruneTerminal 后 save，重载得到同一份台账', () => {
  const t = fresh();
  try {
    const now = NOW + 10 * 24 * 3600_000;
    const keepRun = transition(mk({ seq: 1, rand: 'r001' }), 'start', NOW);
    const keepDone = transition(transition(mk({ seq: 2, rand: 'd001' }), 'start', NOW), 'done', now - 3600_000);
    const oldDone = transition(transition(mk({ seq: 3, rand: 'd002' }), 'start', NOW), 'done', now - 30 * 24 * 3600_000);
    const s = t.store({ now: () => now });
    s.save([keepRun, keepDone, oldDone]);

    const loaded = s.load();
    assert.equal(loaded.recovered, 1, 'running 启动加载按重启恢复迁移');
    assert.equal(loaded.tasks.length, 3);
    assert.equal(loaded.tasks.find((x) => x.id === keepRun.id).status, 'failed');
    assert.equal(loaded.tasks.find((x) => x.id === keepRun.id).error.code, 'interrupted-restart');
    const pruned = pruneTerminal(loaded.tasks, { max: 200, days: 7, now });
    assert.deepEqual(pruned.map((x) => x.id), [keepRun.id, keepDone.id]);
    const env = s.save(pruned, { seq: 3 });
    assert.equal(env.updatedAt, now);
    assert.equal(env.seq, 3);

    const s2 = t.store({ now: () => now });
    const again = s2.load();
    assert.equal(again.recovered, 0, '已保存终态不再迁移');
    assert.deepEqual(again.tasks.map((x) => x.id), [keepRun.id, keepDone.id]);
    assert.equal(again.tasks[0].status, 'failed');
    assert.equal(again.tasks[1].status, 'done');
    assert.equal(readdirSync(join(t.dir, 'background')).filter((n) => n.includes('.tmp')).length, 0);

    /** load→裁剪→save：seq 单调不回退；meta.updatedAt 空值回落注入时钟 */
    const envNext = s2.save([], { seq: '' });
    assert.equal(envNext.seq, 3, '裁剪后 seq 仍不小于已加载的 seq');
    assert.equal(envNext.updatedAt, now);
    const envNull = s2.save([], { updatedAt: null });
    assert.equal(envNull.updatedAt, now, 'null updatedAt 不落成 0');
  } finally { t.cleanup(); }
});

test('S7 健壮性：空文件/非数组 shape 按损坏处理；坏主文件不覆盖好 .bak；seq 自动取最大', () => {
  const t = fresh();
  try {
    const dir = join(t.dir, 'background');
    const s = t.store();
    /** 首次保存自动建父目录，seq 取任务最大值 */
    const a = mk({ seq: 5, rand: 'aaaa' });
    const env = s.save([a]);
    assert.equal(env.seq, 5);
    assert.equal(existsSync(t.file), true);

    /** 再存一版合法 .bak（同一份 2 条，供损坏恢复） */
    const b = mk({ seq: 6, rand: 'bbbb' });
    s.save([a, b]);
    s.save([a, b]);

    /** 主文件坏成空文件 → 归档 + 从 .bak 恢复（好 .bak 不被坏主文件覆盖） */
    writeFileSync(t.file, '   ', 'utf8');
    const r = s.load();
    assert.equal(r.corrupt, true);
    assert.equal(r.tasks.length, 2);
    assert.equal(r.tasks[1].id, b.id);

    /** 非对象/无 tasks 的 JSON 也算损坏 */
    writeFileSync(t.file, JSON.stringify({ hello: 'world' }), 'utf8');
    const r2 = s.load();
    assert.equal(r2.corrupt, true);
    assert.ok(r2.tasks.length >= 0);
    const corruptBefore = readdirSync(dir).filter((n) => n.startsWith('tasks.json.corrupt-')).length;
    assert.ok(corruptBefore >= 2);

    /** 未先 load 直接 save 遇到坏主文件：先归档坏文件，且不覆盖好 .bak */
    const bakBefore = readFileSync(`${t.file}.bak`, 'utf8');
    writeFileSync(t.file, '{"broken":', 'utf8');
    const s3 = t.store();
    const env3 = s3.save([mk({ seq: 9, rand: 'dddd' })]);
    assert.equal(env3.seq, 9);
    assert.equal(readdirSync(dir).filter((n) => n.startsWith('tasks.json.corrupt-')).length, corruptBefore + 1);
    assert.equal(readFileSync(`${t.file}.bak`, 'utf8'), bakBefore, '好 .bak 不被坏主文件覆盖');
    assert.equal(t.logs.some((m) => /保存前发现损坏/.test(m)), true);
  } finally { t.cleanup(); }
});
