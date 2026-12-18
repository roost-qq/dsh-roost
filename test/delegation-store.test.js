/**
 * 166 · 统一异步任务 B1：delegation-store 存储测试。
 *
 * 覆盖 dataDir 调用方注入的 file 路径、envelope/seq、scope 过滤、损坏归档 + .bak 恢复、
 * save 失败 damaged、recoverOnLoad 不重跑、save 时终态裁剪。只导入构建产物 ../src/*.js。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createDelegationStore,
  recoverOnLoad,
  DELEGATION_STORE_VERSION,
} from '../src/delegation-store.js';
import {
  createTask,
  transition,
  markNoticePending,
  claimNotice,
} from '../src/delegation-model.js';
import { TASK_DISABLED } from '../src/subagent-bridge.js';

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function freshFile() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-delegation-'));
  return { dir, file: join(dir, 'delegation', 'tasks.json') };
}

function scopeOf(over = {}) {
  return { platform: 'qq', botId: 'bot-1', selfId: 'bot-1', ...over };
}

function makeTask(over = {}) {
  return createTask({
    id: 'a1b2c3d4e5f6',
    child: 'child-1',
    room: 'room-1',
    sid: 'sid-1',
    user: 'user-1',
    rank: 5,
    login: 'bot-1',
    botId: 'bot-1',
    platform: 'qq',
    goal: '做一个任务',
    now: NOW,
    ...over,
  });
}

function doneTask(over = {}) {
  const t = makeTask(over);
  return transition(transition(t, 'launch', NOW + 100), 'complete', NOW + 200, { result: '完成' });
}

function envelope(tasks, over = {}) {
  return {
    v: DELEGATION_STORE_VERSION,
    scope: scopeOf(),
    seq: 1,
    updatedAt: NOW,
    tasks,
    ...over,
  };
}

function captureLog() {
  const lines = [];
  return { lines, log: { warn: (m) => lines.push(String(m)), info: (m) => lines.push(String(m)), debug: () => {} } };
}

test('S1 缺文件：空台账、不建文件/目录、seq/updatedAt 归零', () => {
  const { dir, file } = freshFile();
  const { log, lines } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW });
  const r = store.load();
  assert.deepEqual(r, { ok: true, tasks: [], recovered: 0, corrupt: false, seq: 0, updatedAt: 0 });
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(join(dir, 'delegation')), false);
  assert.deepEqual(lines, []);
  assert.equal(store.damaged, false);
  assert.equal(store.file, file);
  assert.equal(store.seq, 0);
});

test('S2 保存/读取往返：envelope {v,scope,seq,updatedAt,tasks}、seq 递增、.bak 留上一版', () => {
  const { file } = freshFile();
  const { log } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW });
  const t1 = doneTask();
  const r1 = store.save([t1], { now: NOW + 10 });
  assert.equal(r1.ok, true);
  assert.equal(r1.seq, 1);
  assert.equal(r1.tasks.length, 1);
  const raw1 = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(raw1, envelope([t1], { seq: 1, updatedAt: NOW + 10 }));
  assert.equal(existsSync(`${file}.bak`), false, '首次写入无需备份旧版');

  const t2 = doneTask({ id: 'b2c3d4e5f6a1', goal: '第二个' });
  const r2 = store.save([t1, t2], { now: NOW + 20 });
  assert.equal(r2.ok, true);
  assert.equal(r2.seq, 2);
  assert.equal(store.seq, 2);
  const raw2 = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw2.seq, 2);
  assert.equal(raw2.updatedAt, NOW + 20);
  assert.equal(raw2.tasks.length, 2);
  assert.equal(existsSync(`${file}.bak`), true, '第二次写前备份上一版');
  const bak = JSON.parse(readFileSync(`${file}.bak`, 'utf8'));
  assert.equal(bak.seq, 1);
  assert.equal(bak.tasks.length, 1);

  const loaded = store.load();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.corrupt, false);
  assert.equal(loaded.recovered, 0);
  assert.equal(loaded.seq, 2);
  assert.equal(loaded.updatedAt, NOW + 20);
  assert.deepEqual(loaded.tasks, [t1, t2]);
});

test('S3 scope 过滤：不属于当前 bot/账号/平台的行丢弃并 warn，匹配行保留', () => {
  const { file } = freshFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const keep = doneTask({ id: 'keep-0000001' });
  const rows = [
    keep,
    doneTask({ id: 'otherbot-001', botId: 'bot-2' }),
    doneTask({ id: 'otheruser-01', login: 'bot-2' }),
    doneTask({ id: 'otherplat-01', platform: 'discord' }),
    null,
    { id: 'bad-state-01', state: 'weird' },
  ];
  writeFileSync(file, JSON.stringify(envelope(rows)), 'utf8');
  const { log, lines } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW });
  const r = store.load();
  assert.equal(r.ok, true);
  assert.equal(r.corrupt, false);
  assert.deepEqual(r.tasks.map((t) => t.id), [keep.id]);
  assert.ok(lines.some((l) => /不属于当前|丢弃/.test(l)), `应有过滤警告，实际：${lines.join('|')}`);

  // envelope scope 与行字段缺失时按 envelope 兜底，同样过滤
  const rows2 = [
    { id: 'nofields-001', state: 'completed', created: NOW, endedAt: NOW + 1, notice: { state: 'none', attempts: 0, claimedAt: 0, lastError: '' } },
  ];
  const { file: file2 } = freshFile();
  mkdirSync(join(file2, '..'), { recursive: true });
  writeFileSync(file2, JSON.stringify(envelope(rows2, { scope: scopeOf({ botId: 'bot-X' }) })), 'utf8');
  const { log: log2, lines: lines2 } = captureLog();
  const store2 = createDelegationStore({ file: file2, scope: scopeOf(), log: log2, now: NOW });
  assert.deepEqual(store2.load().tasks, []);
  assert.ok(lines2.some((l) => /不属于当前|丢弃/.test(l)));
});

test('S4 损坏 JSON：归档 .corrupt-*、空台账继续、warn，不抛', () => {
  const { dir, file } = freshFile();
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '{ not json !!!', 'utf8');
  const { log, lines } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW });
  const r = store.load();
  assert.equal(r.ok, true);
  assert.equal(r.corrupt, true);
  assert.deepEqual(r.tasks, []);
  assert.equal(r.recovered, 0);
  assert.equal(existsSync(file), false, '损坏文件已归档移走');
  const files = readdirSync(join(dir, 'delegation'));
  assert.ok(files.some((f) => f.startsWith('tasks.json.corrupt-')), `应归档损坏文件，实际：${files.join(',')}`);
  assert.ok(lines.some((l) => /损坏|归档/.test(l)));

  const store2 = createDelegationStore({ file, scope: scopeOf(), log, now: NOW + 1 });
  assert.equal(store2.load().tasks.length, 0, '归档后下次读是空台账');
});

test('S5 损坏主文件 + 可用 .bak：从 .bak 恢复并原子修复主文件', () => {
  const { file } = freshFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const t1 = doneTask({ id: 'bak-00000001' });
  const t2 = doneTask({ id: 'bak-00000002' });
  writeFileSync(`${file}.bak`, JSON.stringify(envelope([t1, t2], { seq: 7 })), 'utf8');
  writeFileSync(file, '<<<corrupt>>>', 'utf8');
  const { log, lines } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW + 50 });
  const r = store.load();
  assert.equal(r.ok, true);
  assert.equal(r.corrupt, true);
  assert.deepEqual(r.tasks.map((t) => t.id), [t1.id, t2.id]);
  assert.equal(r.seq, 7);
  assert.ok(existsSync(file), '主文件已修复');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).tasks.map((t) => t.id), [t1.id, t2.id]);
  assert.ok(lines.some((l) => /恢复|bak|损坏/.test(l)));
});

test('S6 save 失败：置 damaged、后续 save 不再尝试、仅 status/cancel 允许，start 报 TASK_DISABLED', () => {
  const { file } = freshFile();
  const { log, lines } = captureLog();
  let calls = 0;
  const store = createDelegationStore({
    file,
    scope: scopeOf(),
    log,
    now: NOW,
    writeJson: () => { calls += 1; throw new Error('disk full'); },
  });
  const t = doneTask();
  const r1 = store.save([t], { now: NOW });
  assert.equal(r1.ok, false);
  assert.equal(r1.damaged, true);
  assert.match(r1.message, /disk full/);
  assert.equal(store.damaged, true);
  assert.equal(calls, 1);
  assert.ok(lines.some((l) => /保存失败/.test(l)));
  assert.equal(existsSync(file), false);

  const r2 = store.save([t], { now: NOW + 1 });
  assert.equal(r2.ok, false);
  assert.equal(r2.damaged, true);
  assert.equal(calls, 1, 'damaged 后不再写盘');

  assert.deepEqual(store.checkAction('status'), { ok: true }, 'damaged 仍允许 status');
  assert.deepEqual(store.checkAction('cancel'), { ok: true }, 'damaged 仍允许 cancel');
  for (const action of ['start', 'steer', 'resume', 'retry', 'accept', 'rework']) {
    const c = store.checkAction(action);
    assert.equal(c.ok, false, `${action} 应被拒`);
    assert.equal(c.code, TASK_DISABLED);
    assert.match(c.message, /读写异常|暂停/);
    assert.equal(store.allows(action), false);
  }
  assert.equal(store.allows('status'), true);
  assert.equal(store.allows('cancel'), true);
  assert.equal(store.damaged, true, 'damaged 保持粘滞');
  const badInput = store.save('not-array');
  assert.equal(badInput.ok, false);
  assert.equal(badInput.damaged, true);
});

test('S7 非法行过滤与 load 不写盘：无效行丢弃、有效行保留、原文件逐字未变', () => {
  const { file } = freshFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const good = doneTask({ id: 'good-0000001' });
  const txt = JSON.stringify(envelope([good, { nope: true }, null, 'str']));
  writeFileSync(file, txt, 'utf8');
  const { log, lines } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW });
  const r = store.load();
  assert.deepEqual(r.tasks.map((t) => t.id), [good.id]);
  assert.equal(readFileSync(file, 'utf8'), txt, 'load 不得改写磁盘');
  assert.ok(lines.some((l) => /无效|丢弃/.test(l)));
});

test('S8 store.load 恢复：starting/running→interrupted、pending 保留、sending→done，不自动重跑', () => {
  const { file } = freshFile();
  mkdirSync(join(file, '..'), { recursive: true });
  const starting = makeTask({ id: 'start-000001' });
  const running = transition(makeTask({ id: 'run-00000001' }), 'launch', NOW + 1);
  const failed = { ...makeTask({ id: 'fail-0000001' }), state: 'failed', endedAt: NOW + 2 };
  const cancelled = { ...makeTask({ id: 'cancel-00001' }), state: 'cancelled', endedAt: NOW + 2 };
  const timeout = { ...makeTask({ id: 'timeout-001' }), state: 'timeout', endedAt: NOW + 2 };
  const pending = markNoticePending(doneTask({ id: 'pending-0001' }), NOW);
  const sending = claimNotice(markNoticePending(doneTask({ id: 'send-0000001' }), NOW), NOW + 3, { noticeRetries: 3 }).task;
  writeFileSync(file, JSON.stringify(envelope([starting, running, failed, cancelled, timeout, pending, sending])), 'utf8');
  const { log } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW + 100 });
  const r = store.load();
  assert.equal(r.ok, true);
  assert.equal(r.recovered, 3, 'starting + running + sending');
  const byId = Object.fromEntries(r.tasks.map((t) => [t.id, t]));
  assert.equal(byId['start-000001'].state, 'interrupted');
  assert.equal(byId['run-00000001'].state, 'interrupted');
  assert.equal(byId['start-000001'].error.code, 'INTERRUPTED_RESTART');
  assert.ok(byId['start-000001'].error.message.includes('未自动重跑'));
  assert.equal(byId['start-000001'].notice.state, 'pending');
  assert.equal(byId['run-00000001'].notice.state, 'pending');
  assert.equal(byId['fail-0000001'].state, 'failed');
  assert.equal(byId['cancel-00001'].state, 'cancelled');
  assert.equal(byId['timeout-001'].state, 'timeout');
  assert.equal(byId['pending-0001'].notice.state, 'pending');
  assert.equal(byId['send-0000001'].notice.state, 'done');
  assert.equal(r.tasks.length, 7, '不新增/重跑任务');
  assert.equal(r.tasks.some((t) => t.state === 'starting' || t.state === 'running'), false);
  // recoverOnLoad 也从 store 转出
  assert.equal(typeof recoverOnLoad, 'function');
});

test('S9 保存裁剪：终态保留最近 100 条 / 14 天，active 永不裁，落盘即裁剪结果', () => {
  const { file } = freshFile();
  const { log } = captureLog();
  const store = createDelegationStore({ file, scope: scopeOf(), log, now: NOW });
  const activeOld = makeTask({ id: 'active-old-1', now: NOW - 30 * DAY });
  const list = [activeOld];
  for (let i = 0; i < 105; i++) {
    const at = NOW - i * 60_000;
    list.push({ ...doneTask({ id: `done-${String(i).padStart(4, '0')}`, now: at - 10 }), endedAt: at });
  }
  const old = { ...doneTask({ id: 'old-beyond-1', now: NOW - 15 * DAY }), endedAt: NOW - 15 * DAY };
  list.push(old);
  const r = store.save(list, { now: NOW });
  assert.equal(r.ok, true);
  assert.equal(r.tasks.length, 101, 'active 1 + 最新 100 终态');
  const onDisk = JSON.parse(readFileSync(file, 'utf8')).tasks;
  const ids = onDisk.map((t) => t.id);
  assert.ok(ids.includes('active-old-1'));
  assert.ok(ids.includes('done-0000') && ids.includes('done-0099'));
  assert.ok(!ids.includes('done-0100'));
  assert.ok(!ids.includes('old-beyond-1'));
  const loaded = store.load();
  assert.equal(loaded.tasks.length, 101);
});
