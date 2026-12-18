// memory-review-store.ts：原子写 / 损坏归档 / .bak 恢复 / 锁单飞 / shortTerm TTL。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createReviewStore, createShortTermStore, REVIEW_COMPACT_INDENT,
} from '../src/memory-review-store.js';
import { emptyReviewState, budgetTake, markAttempted, badBatchKey, recordBadBatch } from '../src/memory-review.js';

const NOW = new Date(2026, 11, 19, 10, 0, 0).getTime();
const DAY = 86_400_000;

function dirOf(t, tag) {
  const dir = mkdtempSync(join(tmpdir(), `roost-mr-${tag}-`));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

test('review store：缺文件返回空状态且不建文件/目录', (t) => {
  const dir = dirOf(t, 'rev-miss');
  const file = join(dir, 'sub', 'memory-review-state.json');
  const store = createReviewStore({ file, now: () => NOW });
  const st = store.load();
  assert.equal(st.batches.count, 0);
  assert.equal(st.v, 1);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(join(dir, 'sub')), false);
});

test('review store：save/load 原子往返（紧凑 JSON），预算+游标+badBatches 完整保留', (t) => {
  const dir = dirOf(t, 'rev-rt');
  const file = join(dir, 'memory-review-state.json');
  const store = createReviewStore({ file, now: () => NOW });
  let st = emptyReviewState(NOW);
  st = budgetTake(st, { now: NOW, limit: 12 }).state;
  st = markAttempted(st, { day: '2026-12-19', chatId: 'g1', entries: [{ seq: 11 }, { seq: 13 }] });
  st = recordBadBatch(st, { day: '2026-12-19', chatId: 'g1', firstIndex: 120 }).state;
  st.lastReview = { at: NOW, chatId: 'g1', source: 'tool', ok: true, added: 2 };
  st.lastReviewByChat.g1 = NOW;
  const saved = store.save(st);
  assert.equal(saved.batches.count, 1);
  assert.ok(existsSync(file));
  const rawText = readFileSync(file, 'utf8');
  assert.equal(rawText.includes('\n  '), false, '按约定紧凑写盘');
  const loaded = createReviewStore({ file, now: () => NOW }).load();
  assert.equal(loaded.batches.count, 1);
  assert.equal(loaded.processed['2026-12-19'].attempted.g1, 13);
  assert.equal(loaded.badBatches[badBatchKey('2026-12-19', 'g1', 120)].formatErrors, 1);
  assert.equal(loaded.lastReview.chatId, 'g1');
  assert.equal(loaded.lastReviewByChat.g1, NOW);
  assert.equal(REVIEW_COMPACT_INDENT, 0);
});

test('review store：损坏文件归档 .corrupt-<ts>（只留最近 1 份）并归零，不抛', (t) => {
  const dir = dirOf(t, 'rev-cor');
  const file = join(dir, 'memory-review-state.json');
  writeFileSync(file, '{bad json', 'utf8');
  let clock = NOW;
  const store = createReviewStore({ file, now: () => clock });
  const st = store.load();
  assert.equal(st.batches.count, 0, '损坏按空状态启动');
  const list = () => readdirSync(dir).filter((n) => n.startsWith('memory-review-state.json.corrupt-'));
  assert.equal(list().length, 1);
  assert.equal(readFileSync(join(dir, list()[0]), 'utf8'), '{bad json');
  assert.equal(existsSync(file), false, '损坏主文件已移走');

  // 再坏一次（时间戳不同）：旧 corrupt 只保留最近一份
  clock = NOW + 5000;
  writeFileSync(file, '{also bad', 'utf8');
  const st2 = store.load();
  assert.equal(st2.batches.count, 0);
  const list2 = list();
  assert.equal(list2.length, 1, '只留最近 1 份 .corrupt');
  assert.equal(readFileSync(join(dir, list2[0]), 'utf8'), '{also bad');
});

test('review store：主文件损坏时从 .bak 恢复（并写回主文件）', (t) => {
  const dir = dirOf(t, 'rev-bak');
  const file = join(dir, 'memory-review-state.json');
  const store = createReviewStore({ file, now: () => NOW });
  const a = emptyReviewState(NOW);
  a.batches = { day: '2026-12-19', count: 5 };
  a.lastReview = { at: NOW - 1000, chatId: 'gA', source: 'tool', ok: true, added: 3 };
  store.save(a);
  const b = emptyReviewState(NOW);
  b.batches = { day: '2026-12-19', count: 6 };
  store.save(b);
  assert.ok(existsSync(`${file}.bak`), '第二次保存把上一版留到 .bak');

  writeFileSync(file, 'garbage-not-json', 'utf8');
  const recovered = createReviewStore({ file, now: () => NOW + 1000 }).load();
  assert.equal(recovered.batches.count, 5, '从 .bak 恢复上一版');
  assert.equal(recovered.lastReview.chatId, 'gA');
  const nowMain = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(nowMain.batches.count, 5, '恢复后写回主文件');
  const corrupts = readdirSync(dir).filter((n) => n.startsWith('memory-review-state.json.corrupt-'));
  assert.equal(corrupts.length, 1);
});

test('withReviewLock：进程内单飞、并发第二次返回 busy、结束后释放可重入', async (t) => {
  const dir = dirOf(t, 'rev-lock');
  const file = join(dir, 'memory-review-state.json');
  const lockFile = join(dir, 'memory-review.lock');
  const store = createReviewStore({ file, lockFile, now: () => NOW });

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const first = store.withReviewLock(() => gate);
  assert.ok(existsSync(lockFile), '持锁期间锁文件存在');
  const second = await store.withReviewLock(() => 'second');
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'busy');
  release(42);
  const r1 = await first;
  assert.deepEqual(r1, { ok: true, value: 42 });
  assert.equal(existsSync(lockFile), false, '结束后删锁');

  const r3 = await store.withReviewLock(() => 'again');
  assert.deepEqual(r3, { ok: true, value: 'again' });

  await assert.rejects(store.withReviewLock(() => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(lockFile), false, '异常也释放锁');
  assert.deepEqual(await store.withReviewLock(() => 7), { ok: true, value: 7 });
});

test('withReviewLock：跨进程锁文件（活 pid 未过期=busy；过期或死 pid 回收）', async (t) => {
  const dir = dirOf(t, 'rev-lockfile');
  const file = join(dir, 'memory-review-state.json');
  const lockFile = join(dir, 'memory-review.lock');
  const store = createReviewStore({ file, lockFile, now: () => NOW });

  // 另一个活进程持锁（当前 pid 仍活，未过期）
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: NOW, nonce: 'other' }), 'utf8');
  const busy = await store.withReviewLock(() => 'x');
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, 'busy');
  assert.equal(existsSync(lockFile), true, '不能删别人的活锁');

  // 已过期（staleMs 15min 前）→ 回收后执行
  writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: NOW - 16 * 60_000, nonce: 'old' }), 'utf8');
  const stale = await store.withReviewLock(() => 'reclaimed');
  assert.deepEqual(stale, { ok: true, value: 'reclaimed' });
  assert.equal(existsSync(lockFile), false);

  // 无效 pid（模拟已退出）也回收
  writeFileSync(lockFile, JSON.stringify({ pid: 0, at: NOW, nonce: 'dead' }), 'utf8');
  const dead = await store.withReviewLock(() => 'dead-ok');
  assert.deepEqual(dead, { ok: true, value: 'dead-ok' });
});

test('shortTerm store：写入/新鲜读取/through 单调防旧覆盖/TTL 过期', (t) => {
  const dir = dirOf(t, 'stt');
  const file = join(dir, 'short-term.json');
  let clock = NOW;
  const st = createShortTermStore({ file, now: () => clock, ttlHours: 2, chars: 150 });
  assert.equal(st.get('u1'), null, '缺文件无印象');
  assert.equal(existsSync(file), false);

  let r = st.set('u1', { text: '在聊面试，有点紧张', at: NOW - 60_000, through: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.row.through, NOW);
  const fresh = st.get('u1', NOW);
  assert.equal(fresh.text, '在聊面试，有点紧张');
  assert.equal(fresh.through, NOW);

  // 旧批 through 不大于旧值 → 拒绝，不覆盖新印象
  r = st.set('u1', { text: '旧的批', at: NOW - 10 * 60_000, through: NOW - 40 * 60_000 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'stale');
  assert.equal(st.get('u1', NOW).text, '在聊面试，有点紧张');

  // 超过 2h TTL 读不到
  assert.equal(st.get('u1', NOW + 2 * 3600_000 + 1), null, 'TTL 过期不返回');
  assert.equal(st.get('u1', NOW + 2 * 3600_000 - 1000)?.text, '在聊面试，有点紧张', '边界内仍返回');

  // 空文本拒绝
  assert.equal(st.set('u1', { text: '   ' }).ok, false);
});

test('shortTerm store：TTL 清理、容量 LRU、换行折叠与截断 150 字', (t) => {
  const dir = dirOf(t, 'stt2');
  const file = join(dir, 'short-term.json');
  let clock = NOW;
  const st = createShortTermStore({ file, now: () => clock, max: 3, ttlHours: 2, chars: 150 });
  st.set('a', { text: 'A', at: NOW - 1000, through: NOW - 1000 });
  st.set('b', { text: 'B', at: NOW - 900, through: NOW - 900 });
  st.set('c', { text: 'C', at: NOW - 800, through: NOW - 800 });
  st.set('d', { text: 'D', at: NOW - 700, through: NOW - 700 });
  const keys = Object.keys(st.all()).sort();
  assert.deepEqual(keys, ['b', 'c', 'd'], '超过容量按 through 最旧淘汰');
  assert.equal(st.get('a', NOW), null);

  // 2h 后 prune：只清过期，返回清掉条数
  clock = NOW + 3 * 3600_000;
  const removed = st.prune(clock);
  assert.ok(removed >= 3, '过期条目被 prune 清除');
  assert.deepEqual(Object.keys(st.all()), []);
  st.set('new', { text: '新内容\n第二行', at: clock, through: clock });
  assert.equal(st.get('new', clock).text, '新内容 第二行', '换行折叠成空格');

  // 截断 150 字
  const long = '长'.repeat(300);
  st.set('long', { text: long, at: clock + 1000, through: clock + 1000 });
  assert.equal(Array.from(st.get('long', clock + 1000).text).length, 150);

  // 损坏文件（无 .bak 可恢复）归档后按空处理
  rmSync(`${file}.bak`, { force: true });
  writeFileSync(file, '{broken', 'utf8');
  assert.deepEqual(st.all(), {});
  const files = readdirSync(dir).filter((n) => n.startsWith('short-term.json.corrupt-'));
  assert.equal(files.length, 1);
});

test('shortTerm store：clear 删除单个会话', (t) => {
  const dir = dirOf(t, 'stt3');
  const file = join(dir, 'short-term.json');
  const st = createShortTermStore({ file, now: () => NOW });
  st.set('u1', { text: '一', at: NOW - 10, through: NOW - 10 });
  st.set('u2', { text: '二', at: NOW - 5, through: NOW - 5 });
  assert.equal(st.clear('u1'), true);
  assert.equal(st.get('u1', NOW), null);
  assert.equal(st.get('u2', NOW).text, '二');
  assert.equal(st.clear('u1'), false);
});

void mkdirSync;
