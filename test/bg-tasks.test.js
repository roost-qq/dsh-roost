// F2 B0 · 后台任务台账纯逻辑（bg-tasks.ts）+ background 配置段。
// 全部纯函数 / 临时目录，不碰真实 dataDir；默认配置关、旧配置读不写盘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BG_STATUSES, BG_TERMINAL, BG_KINDS, BG_DEFAULT_KINDS, BG_NOTIFY_STATES,
  createTask, transition, cancelTask, markNotify, claimNotify,
  recoverOnLoad, pruneTerminal, viewOf, dedupeKeyOf, terminalStatusOf,
} from '../src/bg-tasks.js';
import { DEFAULTS, backgroundSettings, loadConfig, saveConfig } from '../src/config.js';

const NOW = new Date('2026-12-18T10:00:00Z').getTime();
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const mk = (over = {}) => createTask({
  now: NOW, kind: 'profile-rebuild', label: '重建档案', origin: 'panel',
  owner: { peer: 'owner', chatId: 'openid-owner' }, rand: 'ab12', kinds: BG_DEFAULT_KINDS,
  ...over,
});

const errCode = (code) => (e) => e && e.code === code;

test('T1 创建：id 形状、字段、label 裁剪、params 只留白名单标量', () => {
  assert.deepEqual([...BG_STATUSES], ['queued', 'running', 'done', 'failed', 'cancelled']);
  assert.ok(BG_TERMINAL.has('done') && BG_TERMINAL.has('failed') && BG_TERMINAL.has('cancelled'));
  assert.ok(!BG_TERMINAL.has('queued') && !BG_TERMINAL.has('running'));
  assert.deepEqual(BG_KINDS, ['profile-rebuild', 'gist-impression', 'mind-refresh', 'consolidate', 'backup']);
  assert.deepEqual(BG_DEFAULT_KINDS, ['profile-rebuild', 'gist-impression', 'mind-refresh']);
  assert.deepEqual(BG_NOTIFY_STATES, ['none', 'pending', 'inflight', 'sent', 'review', 'skipped', 'failed', 'unknown']);

  const t = mk({
    label: '  重建档案\n超长标签'.repeat(12),
    dedupeKey: ' profile-rebuild:p1 ',
    params: {
      personKey: 'p1', profileKey: 'keep-me', day: 20261218, flag: true, count: 3,
      prompt: '不要存我', content: '正文', path: 'C:\\secret', file: 'x.txt',
      obj: { a: 1 }, arr: [1, 2], nil: null, nan: NaN,
    },
    seq: 7,
  });
  assert.equal(t.id, `bg-${NOW.toString(36)}-ab12`);
  assert.equal(t.kind, 'profile-rebuild');
  assert.equal(t.status, 'queued');
  assert.equal(t.createdAt, NOW);
  assert.equal(t.origin, 'panel');
  assert.deepEqual(t.owner, { peer: 'owner', chatId: 'openid-owner' });
  assert.equal(t.dedupeKey, 'profile-rebuild:p1');
  assert.equal(t.seq, 7);
  assert.equal(t.notify.state, 'none');
  assert.ok(t.label.length <= 60, 'label ≤ 60');
  assert.ok(!t.label.includes('\n'), '换行折叠');
  assert.deepEqual(t.params, { personKey: 'p1', profileKey: 'keep-me', day: 20261218, flag: true, count: 3 });
  assert.equal(JSON.stringify(t).includes('不要存我'), false, 'prompt 不落台账');

  /** 注入 id 也接受；空 label 回落 kind */
  const t2 = createTask({ now: NOW, kind: 'mind-refresh', label: '   ', id: 'bg-custom', kinds: BG_KINDS });
  assert.equal(t2.id, 'bg-custom');
  assert.equal(t2.label, 'mind-refresh');
  assert.equal(t2.notify.state, 'none');
});

test('T1b kinds 白名单校验与 origin 校验', () => {
  assert.throws(() => mk({ kind: 'not-a-kind' }), errCode('kind_not_allowed'));
  assert.throws(() => mk({ kinds: ['mind-refresh'], kind: 'profile-rebuild' }), errCode('kind_not_allowed'));
  assert.throws(() => mk({ origin: 'nobody' }), errCode('invalid_origin'));
  /** 配置 kinds 含 consolidate/backup 时可用 */
  assert.equal(mk({ kind: 'backup', kinds: BG_KINDS }).kind, 'backup');
});

test('T2 状态机合法迁移：queued→running→done/failed、queued→cancelled，原对象不可变', () => {
  const q = mk();
  const before = JSON.stringify(q);
  const r = transition(q, 'start', NOW + 1000);
  assert.equal(r.status, 'running');
  assert.equal(r.startedAt, NOW + 1000);
  assert.equal(q.status, 'queued', '原对象不可变');
  assert.equal(JSON.stringify(q), before);

  const withProgress = { ...r, progress: { done: 1, total: 3, text: '第一步' } };
  const d = transition(withProgress, 'done', NOW + 5000, { result: { summary: '档案 3 项已更新', ref: 'chat-profiles/p1' } });
  assert.equal(d.status, 'done');
  assert.equal(d.finishedAt, NOW + 5000);
  assert.equal(d.progress, undefined, '终态清空 progress');
  assert.deepEqual(d.result, { ok: true, summary: '档案 3 项已更新', ref: 'chat-profiles/p1' });
  assert.equal(d.startedAt, NOW + 1000);

  const f = transition(r, 'fail', NOW + 6000, { error: { code: 'model', message: '第一行\n第二行堆栈\n    at x' } });
  assert.equal(f.status, 'failed');
  assert.equal(f.finishedAt, NOW + 6000);
  assert.equal(f.error.code, 'model');
  assert.ok(f.error.message.length <= 200);
  assert.equal(f.error.message.includes('堆栈'), false, '堆栈不进台账');

  const longMsg = 'x'.repeat(500);
  const f2 = transition(r, 'fail', NOW + 7000, { error: { code: 'internal', message: longMsg } });
  assert.equal(f2.error.message.length, 200);

  const c = transition(q, 'cancel', NOW + 500);
  assert.equal(c.status, 'cancelled');
  assert.equal(c.finishedAt, NOW + 500);
  assert.equal(c.cancelRequested, true);
});

test('T2b 非法迁移拒绝与终态不可逆', () => {
  const q = mk();
  assert.throws(() => transition(q, 'done', NOW), errCode('illegal_transition'));
  assert.throws(() => transition(q, 'fail', NOW), errCode('illegal_transition'));
  assert.throws(() => transition(q, 'bogus', NOW), errCode('illegal_transition'));

  const running = transition(q, 'start', NOW + 1);
  assert.throws(() => transition(running, 'start', NOW + 2), errCode('illegal_transition'));
  assert.throws(() => transition(running, 'cancel', NOW + 2), errCode('cancel_not_confirmed'));
  assert.throws(() => transition(running, 'cancel-timeout', NOW + 2), errCode('cancel_not_confirmed'));

  const done = transition(running, 'done', NOW + 3);
  for (const ev of ['start', 'done', 'fail', 'cancel', 'cancel-timeout', 'restart-interrupt']) {
    assert.throws(() => transition(done, ev, NOW + 4), errCode('terminal_immutable'), `done 不可 ${ev}`);
  }
  const failed = transition(running, 'fail', NOW + 3, { error: { code: 'timeout', message: '超时' } });
  for (const ev of ['start', 'done', 'fail', 'cancel']) {
    assert.throws(() => transition(failed, ev, NOW + 4), errCode('terminal_immutable'));
  }
  const cancelled = transition(q, 'cancel', NOW + 3);
  assert.throws(() => transition(cancelled, 'start', NOW + 4), errCode('terminal_immutable'));
});

test('T3 取消：queued 立即、running 只标 cancelRequested、确认/超时分别落终态', () => {
  const q = mk();
  const cq = cancelTask(q, NOW + 10);
  assert.equal(cq.status, 'cancelled');
  assert.equal(cq.finishedAt, NOW + 10);
  assert.equal(cq.cancelRequested, true);
  assert.equal(q.status, 'queued', '原对象不变');

  const running = transition(mk(), 'start', NOW + 1);
  const cr = cancelTask(running, NOW + 20);
  assert.equal(cr.status, 'running', '未确认前不得先标 cancelled');
  assert.equal(cr.cancelRequested, true);
  assert.equal(cr.finishedAt, undefined);
  assert.equal(cancelTask(cr, NOW + 21).status, 'running', '重复取消幂等');

  /** 生产方确认中止 → cancelled */
  const confirmed = transition(cr, 'cancel', NOW + 30);
  assert.equal(confirmed.status, 'cancelled');
  assert.equal(confirmed.finishedAt, NOW + 30);
  assert.equal(confirmed.cancelRequested, true);

  /** 取消后超时未 settle → failed(cancel-timeout)，不谎称已停 */
  const timeout = transition(cr, 'cancel-timeout', NOW + 40);
  assert.equal(timeout.status, 'failed');
  assert.equal(timeout.finishedAt, NOW + 40);
  assert.equal(timeout.error.code, 'cancel-timeout');
  assert.match(timeout.error.message, /可能/);

  /** 终态上取消是 no-op */
  const done = transition(running, 'done', NOW + 50);
  assert.equal(cancelTask(done, NOW + 60).status, 'done');
  assert.equal(cancelTask(done, NOW + 60).finishedAt, NOW + 50);
});

test('T4 dedupeKeyOf：各 kind 口径与缺参回落空串', () => {
  assert.equal(dedupeKeyOf({ kind: 'profile-rebuild', personKey: 'p1' }), 'profile-rebuild:p1');
  assert.equal(dedupeKeyOf({ kind: 'gist-impression', sourceKey: 'g1', day: '2026-12-18' }), 'gist-impression:g1:2026-12-18');
  assert.equal(dedupeKeyOf({ kind: 'mind-refresh', day: '2026-12-18' }), 'mind-refresh:2026-12-18');
  assert.equal(dedupeKeyOf({ kind: 'consolidate', day: '2026-12-18' }), 'consolidate:2026-12-18');
  assert.equal(dedupeKeyOf({ kind: 'backup', day: '2026-12-18' }), 'backup:2026-12-18');
  assert.equal(dedupeKeyOf({ kind: 'profile-rebuild' }), '', '缺 personKey 返回空串');
  assert.equal(dedupeKeyOf({ kind: 'gist-impression', sourceKey: 'g1' }), '', '缺 day 返回空串');
  assert.equal(dedupeKeyOf({ kind: 'mind-refresh' }), '');
  assert.equal(dedupeKeyOf({ kind: 'unknown', day: 'd' }), '');
  assert.equal(dedupeKeyOf(), '');
});

test('T4b 去重键与队列上限：活跃同键返回已有任务，终态可重建，满队列拒绝', () => {
  const a = mk({ dedupeKey: 'profile-rebuild:p1', rand: 'aaaa', seq: 1 });
  const tasks = [a];
  const hit = createTask({
    now: NOW + 1000, kind: 'profile-rebuild', label: '再来一次', dedupeKey: 'profile-rebuild:p1',
    kinds: BG_DEFAULT_KINDS, tasks, rand: 'bbbb', seq: 2,
  });
  assert.equal(hit.id, a.id);
  assert.equal(hit.deduped, true);
  assert.equal(tasks.length, 1, '不新建、不改台账');

  /** 终态后同键允许新建 */
  const doneA = transition(transition(a, 'start', NOW + 1), 'done', NOW + 2);
  const fresh = createTask({
    now: NOW + 3000, kind: 'profile-rebuild', label: '重建档案', dedupeKey: 'profile-rebuild:p1',
    kinds: BG_DEFAULT_KINDS, tasks: [doneA], rand: 'cccc',
  });
  assert.notEqual(fresh.id, a.id);
  assert.equal(fresh.deduped, undefined);
  assert.equal(fresh.seq, doneA.seq + 1);

  /** queueMax=2：已有两个活跃 → 第三个 queue_full */
  const q1 = mk({ dedupeKey: 'k1', rand: '1111' });
  const q2 = mk({ dedupeKey: 'k2', rand: '2222' });
  const active = [q1, q2];
  assert.throws(() => createTask({
    now: NOW + 5000, kind: 'mind-refresh', label: '第三条', kinds: BG_DEFAULT_KINDS,
    tasks: active, queueMax: 2, rand: '3333',
  }), errCode('queue_full'));
  assert.equal(active.length, 2, '拒绝时台账条数不变');
});

test('T9 通知状态机：claim 先占 inflight，终态后不可再改/再认领', () => {
  const done = transition(transition(mk(), 'start', NOW + 1), 'done', NOW + 2, { result: { summary: 'ok' } });
  const claimed = claimNotify(done, 'bg:owner:abc:1234', NOW + 3);
  assert.deepEqual(claimed.notify, { state: 'inflight', attemptId: 'bg:owner:abc:1234', at: NOW + 3 });
  assert.equal(done.notify.state, 'none', '原对象不变');
  assert.throws(() => claimNotify(claimed, 'bg:owner:abc:5678', NOW + 4), errCode('notify_inflight'));

  const sent = markNotify(claimed, 'sent', { at: NOW + 5 });
  assert.equal(sent.notify.state, 'sent');
  assert.equal(sent.notify.attemptId, 'bg:owner:abc:1234', '保留 attemptId');
  assert.equal(sent.notify.at, NOW + 5);
  assert.throws(() => claimNotify(sent, 'bg:owner:abc:9999', NOW + 6), errCode('notify_final'));
  assert.throws(() => markNotify(sent, 'inflight'), errCode('notify_final'));
  assert.equal(markNotify(sent, 'sent').notify.state, 'sent', '同态幂等');

  const unknown = markNotify(claimed, 'unknown');
  assert.equal(unknown.notify.state, 'unknown');
  assert.throws(() => markNotify(unknown, 'sent'), errCode('notify_final'));
  assert.throws(() => claimNotify(unknown, 'x', NOW + 7), errCode('notify_final'));

  const review = markNotify(claimed, 'review');
  assert.equal(review.notify.state, 'review');
  const skipped = markNotify(claimed, 'skipped');
  assert.equal(skipped.notify.state, 'skipped');
  const failed = markNotify(claimed, 'failed');
  assert.equal(failed.notify.state, 'failed');

  /** 不能跳过 inflight 直接 sent/review；非终态任务不能标通知；空值不抹掉已有 attemptId/at */
  assert.throws(() => markNotify(done, 'sent'), errCode('illegal_notify_transition'));
  const queued = mk({ rand: 'q999' });
  assert.throws(() => markNotify(queued, 'pending'), errCode('not_terminal'));
  const kept = markNotify(claimed, 'sent', { attemptId: '   ', at: NaN });
  assert.equal(kept.notify.attemptId, 'bg:owner:abc:1234');
  assert.equal(kept.notify.at, NOW + 3);

  assert.throws(() => markNotify(claimed, 'bogus'), errCode('invalid_notify_state'));
  assert.throws(() => claimNotify(done, '', NOW), errCode('invalid_attempt_id'));
  const running = transition(mk(), 'start', NOW + 1);
  assert.throws(() => claimNotify(running, 'bg:x:1:abcd', NOW + 2), errCode('not_terminal'));
});

test('T9b 重启恢复：inflight 通知 → unknown（永不重发），attemptId 保留', () => {
  const done = transition(transition(mk(), 'start', NOW + 1), 'done', NOW + 2);
  const claimed = claimNotify(done, 'bg:owner:abc:1234', NOW + 3);
  const r = recoverOnLoad([claimed], { now: NOW + 100 });
  assert.equal(r.recovered, 1);
  assert.equal(r.tasks[0].status, 'done');
  assert.equal(r.tasks[0].notify.state, 'unknown');
  assert.equal(r.tasks[0].notify.attemptId, 'bg:owner:abc:1234');
  assert.throws(() => claimNotify(r.tasks[0], 'bg:owner:abc:9999', NOW + 101), errCode('notify_final'));
  assert.equal(claimed.notify.state, 'inflight', '入参不被改');
});

test('T10 重启恢复：running→failed(interrupted-restart)、queued→cancelled，不自动重跑', () => {
  const running = { ...transition(mk({ rand: 'r001' }), 'start', NOW + 1), progress: { done: 1, total: 2 } };
  const queued = mk({ rand: 'q001', dedupeKey: 'k-q' });
  const done = transition(transition(mk({ rand: 'd001' }), 'start', NOW + 1), 'done', NOW + 2);
  const inflightRunning = claimNotify(
    transition(transition(mk({ rand: 'x001' }), 'start', NOW + 1), 'fail', NOW + 2, { error: { code: 'model', message: 'x' } }),
    'bg:owner:abc:1234', NOW + 3,
  );
  const r = recoverOnLoad([running, queued, done, inflightRunning], { now: NOW + 999 });
  assert.equal(r.tasks.length, 4);
  assert.equal(r.recovered, 3, 'running + queued + notify inflight 各算一条');

  const [r1, r2, r3, r4] = r.tasks;
  assert.equal(r1.status, 'failed');
  assert.equal(r1.error.code, 'interrupted-restart');
  assert.equal(r1.finishedAt, NOW + 999);
  assert.equal(r1.progress, undefined);
  assert.notEqual(r1.status, 'queued', '不自动重排队/重跑');

  assert.equal(r2.status, 'cancelled');
  assert.equal(r2.error.code, 'stale-before-restart');
  assert.equal(r2.cancelRequested, true);
  assert.equal(r2.finishedAt, NOW + 999);

  assert.equal(r3.status, 'done');
  assert.equal(r3.notify.state, 'none');

  assert.equal(r4.status, 'failed');
  assert.equal(r4.error.code, 'model', '终态 error 不被覆盖');
  assert.equal(r4.notify.state, 'unknown');

  assert.equal(running.status, 'running', '入参不被改');
  assert.equal(queued.status, 'queued');
  /** 空台账安全 */
  assert.deepEqual(recoverOnLoad([], { now: NOW }), { tasks: [], recovered: 0 });
});

test('T11 pruneTerminal：运行态保留、按 max 与 days 裁最老、保持原序', () => {
  const mkT = (status, finishedAt, seq, rand) => {
    const t = mk({ rand, seq });
    if (status === 'queued') return t;
    const running = transition(t, 'start', finishedAt - 10);
    if (status === 'running') return running;
    if (status === 'cancelled') return transition(t, 'cancel', finishedAt);
    if (status === 'failed') return transition(running, 'fail', finishedAt, { error: { code: 'internal', message: 'x' } });
    return transition(running, 'done', finishedAt);
  };
  const now = NOW;
  const list = [
    mkT('queued', 0, 1, 'q001'),
    mkT('done', now - 1 * HOUR, 2, 't002'),
    mkT('running', 0, 3, 'r003'),
    mkT('failed', now - 2 * HOUR, 4, 't004'),
    mkT('cancelled', now - 3 * HOUR, 5, 't005'),
    mkT('done', now - 8 * DAY, 6, 't006'),
    mkT('done', now - 9 * DAY, 7, 't007'),
  ];

  const p1 = pruneTerminal(list, { max: 2, days: 7, now });
  assert.deepEqual(p1.map((t) => t.id), [list[0].id, list[1].id, list[2].id, list[3].id], '保留运行态 + 最新 2 条终态，原序');

  const p2 = pruneTerminal(list, { max: 10, days: 7, now });
  assert.deepEqual(p2.map((t) => t.id), [list[0].id, list[1].id, list[2].id, list[3].id, list[4].id], '超 7 天的终态裁掉');

  assert.equal(pruneTerminal(list, { max: 0, days: 7, now }).length, 2, 'max=0 只留运行态');
  assert.equal(pruneTerminal(list, { max: 200, days: 7, now }).length, 5);
  assert.equal(list.length, 7, '原数组不变');
});

test('T12 viewOf：字段白名单、省略 params/内部路径/chatId，terminalStatusOf 辅助', () => {
  const base = mk({ params: { personKey: 'p1' }, dedupeKey: 'profile-rebuild:openid-owner' });
  const task = {
    ...base,
    label: 'L'.repeat(200),
    prompt: 'SECRET-PROMPT',
    content: 'SECRET-CONTENT',
    secret: 'SECRET-KEY',
    params: { personKey: 'p1', path: 'C:\\Users\\secret\\file.txt', prompt: 'SECRET-PARAM' },
    progress: { done: 2, total: 5, text: '处理中'.repeat(30) },
    result: { ok: true, summary: '完成', ref: 'C:\\Users\\openid-owner\\chat-profiles\\x.json' },
    error: { code: 'model', message: '错误' },
  };
  const v = viewOf(task);
  const text = JSON.stringify(v);
  assert.equal(v.id, base.id);
  assert.equal(v.kind, 'profile-rebuild');
  assert.equal(v.status, 'queued');
  assert.equal(v.notify.state, 'none');
  assert.deepEqual(v.owner, { peer: 'owner' }, 'chatId 不进视图');
  assert.equal(v.params, undefined, 'params 整体不进视图');
  assert.equal(v.dedupeKey, undefined, 'dedupeKey 可能含 openid/personKey，不进视图');
  assert.equal(v.result.ref, undefined, 'result.ref 内部路径不进视图');
  assert.equal(v.result.summary, '完成');
  assert.ok(v.label.length <= 60, '外部构造的超长 label 在视图里也截断');
  assert.equal(text.includes('SECRET'), false);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('openid'), false);
  assert.equal(text.includes('C:\\\\'), false);
  assert.ok(v.progress.text.length <= 80);
  assert.equal(v.error.message, '错误');
  assert.equal(viewOf(null), null);

  assert.equal(terminalStatusOf(base), null);
  assert.equal(terminalStatusOf('running'), null);
  const done = transition(transition(base, 'start', NOW + 1), 'done', NOW + 2);
  assert.equal(terminalStatusOf(done), 'done');
  assert.equal(terminalStatusOf('failed'), 'failed');
});

test('T12b 配置：DEFAULTS.background 全字段默认关', () => {
  assert.deepEqual(DEFAULTS.background, {
    enabled: false,
    maxConcurrent: 1,
    queueMax: 8,
    timeoutSec: 600,
    cancelGraceSec: 15,
    keepTerminalDays: 7,
    keepTerminalMax: 200,
    notifyOnDone: true,
    notifyTimer: 'failures',
    notifyMaxChars: 180,
    notifyMaxPerHour: 6,
    kinds: ['profile-rebuild', 'gist-impression', 'mind-refresh'],
    dshJobs: false,
  });
});

test('T12c backgroundSettings：字符串布尔、clamp 范围、非法回落、kinds 白名单去重', () => {
  const def = backgroundSettings(undefined);
  assert.deepEqual(def, DEFAULTS.background);
  assert.deepEqual(backgroundSettings(null), DEFAULTS.background);
  assert.deepEqual(backgroundSettings('bogus'), DEFAULTS.background);

  assert.equal(backgroundSettings({ enabled: 'true' }).enabled, true);
  assert.equal(backgroundSettings({ enabled: ' TRUE ' }).enabled, true);
  assert.equal(backgroundSettings({ enabled: 'false' }).enabled, false);
  assert.equal(backgroundSettings({ enabled: 'yes' }).enabled, false, '默认关 fail-closed');
  assert.equal(backgroundSettings({ enabled: 1 }).enabled, false);
  assert.equal(backgroundSettings({ notifyOnDone: 'false' }).notifyOnDone, false);
  assert.equal(backgroundSettings({ notifyOnDone: 'true' }).notifyOnDone, true);
  assert.equal(backgroundSettings({ notifyOnDone: 'nope' }).notifyOnDone, true, '非法回落默认 true');
  assert.equal(backgroundSettings({}).notifyTimer, 'failures', 'notifyTimer 默认 failures');
  assert.equal(backgroundSettings({ notifyTimer: 'all' }).notifyTimer, 'all');
  assert.equal(backgroundSettings({ notifyTimer: ' ALL ' }).notifyTimer, 'all', '大小写/空白归一');
  assert.equal(backgroundSettings({ notifyTimer: 'None' }).notifyTimer, 'none');
  assert.equal(backgroundSettings({ notifyTimer: 'FAILURES' }).notifyTimer, 'failures');
  assert.equal(backgroundSettings({ notifyTimer: 'bogus' }).notifyTimer, 'failures', '非法枚举回退默认');
  assert.equal(backgroundSettings({ notifyTimer: 1 }).notifyTimer, 'failures');
  assert.equal(backgroundSettings({ notifyTimer: '' }).notifyTimer, 'failures');

  const clamped = backgroundSettings({
    maxConcurrent: 999, queueMax: 0, timeoutSec: 1, cancelGraceSec: 9999,
    keepTerminalDays: 0, keepTerminalMax: 99999, notifyMaxChars: 1, notifyMaxPerHour: 1000,
  });
  assert.equal(clamped.maxConcurrent, 4);
  assert.equal(clamped.queueMax, 1);
  assert.equal(clamped.timeoutSec, 30);
  assert.equal(clamped.cancelGraceSec, 120);
  assert.equal(clamped.keepTerminalDays, 1);
  assert.equal(clamped.keepTerminalMax, 1000);
  assert.equal(clamped.notifyMaxChars, 40);
  assert.equal(clamped.notifyMaxPerHour, 60);

  const bad = backgroundSettings({
    maxConcurrent: 'abc', queueMax: null, timeoutSec: 'abc', cancelGraceSec: 'x',
    keepTerminalDays: NaN, keepTerminalMax: {}, notifyMaxChars: [], notifyMaxPerHour: '',
  });
  assert.equal(bad.maxConcurrent, 1);
  assert.equal(bad.queueMax, 8);
  assert.equal(bad.timeoutSec, 600);
  assert.equal(bad.cancelGraceSec, 15);
  assert.equal(bad.keepTerminalDays, 7);
  assert.equal(bad.keepTerminalMax, 200);
  assert.equal(bad.notifyMaxChars, 180);
  assert.equal(bad.notifyMaxPerHour, 6);

  assert.deepEqual(
    backgroundSettings({ kinds: ['mind-refresh', 'mind-refresh', 'bad', 'consolidate', 42, 'backup'] }).kinds,
    ['mind-refresh', 'consolidate', 'backup'],
  );
  assert.deepEqual(backgroundSettings({ kinds: ['bad'] }).kinds, DEFAULTS.background.kinds);
  assert.deepEqual(backgroundSettings({ kinds: 'mind-refresh' }).kinds, DEFAULTS.background.kinds);
  assert.deepEqual(backgroundSettings({ kinds: [] }).kinds, DEFAULTS.background.kinds);
});

function withTempData(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-cfg-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  });
  return { dir, file: join(dir, 'config.json') };
}

test('T12d 配置读：旧配置缺 background 键读归一出默认且不写盘，手改脏值生效', (t) => {
  const { file } = withTempData(t);
  writeFileSync(file, JSON.stringify({ enabled: true, chat: { longTask: { enabled: false } } }, null, 2), 'utf8');
  const before = readFileSync(file, 'utf8');
  const c0 = loadConfig();
  assert.deepEqual(c0.background, DEFAULTS.background);
  assert.equal(readFileSync(file, 'utf8'), before, '读盘归一化不写盘');

  writeFileSync(file, JSON.stringify({
    background: {
      enabled: 'false', maxConcurrent: 99, queueMax: 0, timeoutSec: 'abc',
      cancelGraceSec: 999, keepTerminalDays: 0, keepTerminalMax: 99999,
      notifyOnDone: 'false', notifyMaxChars: 1, notifyMaxPerHour: 1000,
      kinds: ['mind-refresh', 'bad', 'mind-refresh', 'backup'],
    },
  }, null, 2), 'utf8');
  const c1 = loadConfig();
  assert.deepEqual(c1.background, {
    enabled: false, maxConcurrent: 4, queueMax: 1, timeoutSec: 600,
    cancelGraceSec: 120, keepTerminalDays: 1, keepTerminalMax: 1000,
    notifyOnDone: false, notifyTimer: 'failures', notifyMaxChars: 40, notifyMaxPerHour: 60,
    kinds: ['mind-refresh', 'backup'], dshJobs: false,
  });
});

test('T12e 配置写：saveConfig 归一落盘、pruneTo 保留 background、往返一致', (t) => {
  const { file } = withTempData(t);
  const saved = saveConfig({
    background: {
      enabled: 'true', maxConcurrent: 9, queueMax: '4', timeoutSec: 0,
      cancelGraceSec: 999, keepTerminalDays: 'x', keepTerminalMax: 5,
      notifyOnDone: 'false', notifyTimer: ' NONE ', notifyMaxChars: 9999, notifyMaxPerHour: 0,
      kinds: ['gist-impression', 'bad', 'gist-impression', 'consolidate'],
    },
  });
  const expected = {
    enabled: true, maxConcurrent: 4, queueMax: 4, timeoutSec: 30,
    cancelGraceSec: 120, keepTerminalDays: 7, keepTerminalMax: 10,
    notifyOnDone: false, notifyTimer: 'none', notifyMaxChars: 600, notifyMaxPerHour: 1,
    kinds: ['gist-impression', 'consolidate'], dshJobs: false,
  };
  assert.deepEqual(saved.background, expected);
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(disk.background, expected, '磁盘上也是归一侧');
  assert.equal(disk.background.enabled, true, '字符串布尔不落盘');

  const reloaded = loadConfig();
  assert.deepEqual(reloaded.background, expected, '往返一致');

  /** 删掉 background 键保存 → pruneTo 以 DEFAULTS 补回完整形状（默认关） */
  const again = saveConfig({});
  assert.deepEqual(again.background, DEFAULTS.background);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).background, DEFAULTS.background);
});
