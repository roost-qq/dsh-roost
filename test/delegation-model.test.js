/**
 * 166 · 统一异步任务 B1：delegation-model 纯逻辑测试。
 *
 * 只测纯函数（状态机 / 去重 / 并发 / 裁剪 / 验收链 / 摘要 / round guard / notice / 取消词），
 * 不接 host、不读写文件、不起定时器。导入构建产物 ../src/*.js。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  TASK_STATES,
  TASK_ACTIVE_STATES,
  TASK_TERMINAL_STATES,
  TASK_STATE_LABELS,
  TASK_TRANSITIONS,
  TASK_ACTIONS,
  TASK_TOOL_NAME,
  TASK_TOOL_DESCRIPTION,
  NOTICE_STATES,
  TERMINAL_KEEP_MAX,
  TERMINAL_KEEP_DAYS,
  ROUND_CLOSED_MESSAGE,
  CANCEL_CLARIFY_TEXT,
  isTaskState,
  isActive,
  isTerminal,
  createTask,
  transition,
  cancelTask,
  canAccept,
  canRework,
  canResume,
  canRetry,
  reworkGoal,
  resumeGoal,
  retryGoal,
  resumeHint,
  linkTaskChain,
  dedupeKeyOf,
  findDuplicateStart,
  activeCount,
  activeCountFor,
  checkCapacity,
  pruneTasks,
  viewOf,
  summaryOf,
  statusText,
  parseCancelText,
  cancelText,
  createRoundGuard,
  roundBefore,
  roundAfter,
  roundStep,
  normalizeNotice,
  markNoticePending,
  claimNotice,
  noticeSucceeded,
  noticeFailed,
  expireNotice,
  noticeAfterRestart,
  recoverOnLoad,
} from '../src/delegation-model.js';
import {
  TASK_DISABLED,
  TASK_LIMIT,
  TASK_DEDUPED,
  TASK_DUPLICATE_NEXT,
  ROUND_CLOSED,
} from '../src/subagent-bridge.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function base(over = {}) {
  return createTask({
    id: 'a1b2c3d4e5f6',
    child: 'child-0001',
    room: 'room-1',
    sid: 'sid-1',
    user: 'user-1',
    rank: 5,
    login: 'bot-1',
    botId: 'bot-1',
    platform: 'qq',
    goal: '写一份报告',
    filename: '',
    now: NOW,
    ...over,
  });
}

function completed(over = {}) {
  const t = base(over);
  const r = transition(t, 'launch', NOW + 1000);
  return transition(r, 'complete', NOW + 2000, { result: '报告正文' });
}

/* ---------------- 常量 / 形状 ---------------- */

test('M1 常量：7 态、8 动作、通知 5 态、工具名 roost_task 与短描述', () => {
  assert.deepEqual([...TASK_STATES], [
    'starting', 'running', 'completed', 'failed', 'cancelled', 'timeout', 'interrupted',
  ]);
  assert.deepEqual([...TASK_ACTIVE_STATES], ['starting', 'running']);
  assert.deepEqual([...TASK_TERMINAL_STATES], [
    'completed', 'failed', 'cancelled', 'timeout', 'interrupted',
  ]);
  assert.deepEqual(Object.keys(TASK_STATE_LABELS).sort(), [...TASK_STATES].sort());
  assert.equal(TASK_TOOL_NAME, 'roost_task');
  assert.deepEqual([...TASK_ACTIONS], [
    'start', 'status', 'steer', 'cancel', 'resume', 'retry', 'accept', 'rework',
  ]);
  assert.deepEqual([...NOTICE_STATES], ['none', 'pending', 'sending', 'done', 'expired']);
  assert.equal(TERMINAL_KEEP_MAX, 100);
  assert.equal(TERMINAL_KEEP_DAYS, 14);
  assert.equal(typeof TASK_TOOL_DESCRIPTION, 'string');
  assert.ok(TASK_TOOL_DESCRIPTION.length > 20 && TASK_TOOL_DESCRIPTION.length < 600);
  for (const word of ['start', 'status', 'cancel', 'accept', 'rework']) {
    assert.ok(TASK_TOOL_DESCRIPTION.includes(word), `描述应提到 ${word}`);
  }
  assert.ok(!TASK_TOOL_DESCRIPTION.includes('<interruptible'));
});

test('M2 createTask：字段齐全、deadline=now+任务时限、notice=none、不修改入参', () => {
  const input = {
    id: 't-0000000001',
    child: 'c-1',
    room: 'r1',
    sid: 's1',
    user: 'u1',
    rank: 4,
    login: 'bot',
    botId: 'b1',
    platform: 'qq',
    goal: '  整理文件  ',
    filename: 'out.md',
    now: NOW,
  };
  const snapshot = structuredClone(input);
  const t = createTask(input);
  assert.deepEqual(input, snapshot, '不得修改入参');
  assert.equal(t.id, 't-0000000001');
  assert.equal(t.kind, 'subagent');
  assert.equal(t.state, 'starting');
  assert.equal(t.room, 'r1');
  assert.equal(t.sid, 's1');
  assert.equal(t.user, 'u1');
  assert.equal(t.rank, 4);
  assert.equal(t.login, 'bot');
  assert.equal(t.botId, 'b1');
  assert.equal(t.platform, 'qq');
  assert.equal(t.scope, 'host');
  assert.equal(t.agentPreset, 'roost-subagent');
  assert.equal(t.goal, '整理文件');
  assert.equal(t.filename, 'out.md');
  assert.equal(t.child, 'c-1');
  assert.equal(t.created, NOW);
  assert.equal(t.deadline, NOW + 30 * MIN);
  assert.equal(t.startedAt, 0);
  assert.equal(t.endedAt, 0);
  assert.equal(t.result, '');
  assert.equal(t.error, null);
  assert.equal(t.accepted, false);
  assert.equal(t.previous, null);
  assert.equal(t.next, null);
  assert.equal(t.progress, '');
  assert.equal(t.cleanup, '');
  assert.deepEqual(t.notice, { state: 'none', attempts: 0, claimedAt: 0, lastError: '' });
  assert.equal(t.dedupeKey, dedupeKeyOf({ room: 'r1', user: 'u1', sid: 's1', goal: '整理文件', filename: 'out.md' }));

  const custom = createTask({
    room: 'r', sid: 's', user: 'u', goal: 'x', taskTimeoutMin: 5, now: NOW, scope: 'workspace', agentPreset: 'p1',
  });
  assert.equal(custom.deadline, NOW + 5 * MIN);
  assert.equal(custom.scope, 'workspace');
  assert.equal(custom.agentPreset, 'p1');
  assert.match(custom.id, /^[a-f0-9]{12}$/);
  assert.ok(custom.child.length >= 8);
  assert.equal(custom.rank, 0);
  assert.throws(() => createTask({ room: 'r', sid: 's', user: 'u', goal: '   ', now: NOW }));
  assert.throws(() => createTask(null));
});

/* ---------------- 状态机 ---------------- */

test('M3 状态机：合法迁移表 / 终态不可逆 / 不修改原对象', () => {
  assert.deepEqual(Object.keys(TASK_TRANSITIONS.completed), []);
  for (const st of TASK_TERMINAL_STATES) {
    assert.deepEqual(Object.keys(TASK_TRANSITIONS[st]), []);
  }
  for (const st of TASK_STATES) assert.equal(isTaskState(st), true);
  assert.equal(isTaskState('done'), false);

  const t = base();
  const snap = structuredClone(t);
  const run = transition(t, 'launch', NOW + 10);
  assert.equal(run.state, 'running');
  assert.equal(run.startedAt, NOW + 10);
  assert.deepEqual(t, snap, 'transition 不得改写入参');
  assert.equal(isActive(t), true);
  assert.equal(isTerminal(t), false);

  const done = transition(run, 'complete', NOW + 20, { result: '好' });
  assert.equal(done.state, 'completed');
  assert.equal(done.result, '好');
  assert.equal(done.endedAt, NOW + 20);
  assert.equal(isTerminal(done), true);
  assert.equal(transition(done, 'cancel', NOW + 30), null, '终态不可逆');
  assert.equal(transition(done, 'complete', NOW + 30), null);
  assert.equal(transition(run, 'launch', NOW + 30), null, 'running 不能再次 launch');
  assert.equal(transition(run, 'unknown', NOW + 30), null);
  assert.equal(transition(null, 'launch', NOW), null);

  for (const [event, expected] of [
    ['fail', 'failed'], ['cancel', 'cancelled'], ['timeout', 'timeout'], ['interrupt', 'interrupted'],
  ]) {
    const fromStarting = transition(base(), event, NOW + 11, { error: { code: event.toUpperCase(), message: 'x' } });
    assert.equal(fromStarting.state, expected);
    assert.equal(fromStarting.endedAt, NOW + 11);
    assert.equal(fromStarting.error.code, event.toUpperCase());
    const fromRunning = transition(run, event, NOW + 12);
    assert.equal(fromRunning.state, expected);
  }
  const c = cancelTask(run, NOW + 13);
  assert.equal(c.state, 'cancelled');
  assert.equal(c.endedAt, NOW + 13);
  assert.equal(cancelTask(done, NOW + 14), null);

  const guardId = transition(t, 'launch', NOW + 5, { id: 'evil', state: 'completed' });
  assert.equal(guardId.id, 'a1b2c3d4e5f6', 'extra 不能篡改 id');
  assert.equal(guardId.state, 'running', 'extra 不能篡改目标状态');
});

/* ---------------- 去重 / 并发 ---------------- */

test('M4 dedupeKey/去重窗口：活跃恒命中、终态窗口内命中、超窗或 next 不命中', () => {
  const key = dedupeKeyOf({ room: 'r', user: 'u', sid: 's', goal: ' 做A ', filename: '' });
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key, dedupeKeyOf({ room: 'r', user: 'u', sid: 's', goal: '做A', filename: '' }));
  assert.notEqual(key, dedupeKeyOf({ room: 'r2', user: 'u', sid: 's', goal: '做A', filename: '' }));
  assert.notEqual(key, dedupeKeyOf({ room: 'r', user: 'u2', sid: 's', goal: '做A', filename: '' }));
  assert.notEqual(key, dedupeKeyOf({ room: 'r', user: 'u', sid: 's2', goal: '做A', filename: '' }));
  assert.notEqual(key, dedupeKeyOf({ room: 'r', user: 'u', sid: 's', goal: '做B', filename: '' }));
  assert.notEqual(key, dedupeKeyOf({ room: 'r', user: 'u', sid: 's', goal: '做A', filename: 'f.txt' }));

  const active = base({ goal: '做A', room: 'r', user: 'u', sid: 's' });
  assert.equal(findDuplicateStart([active], key, { now: NOW + 1_000_000, dedupeWindowSec: 60 }), active);
  const done = { ...completed({ goal: '做A', room: 'r', user: 'u', sid: 's' }), endedAt: NOW + 5000 };
  assert.equal(findDuplicateStart([done], key, { now: NOW + 5000 + 60_000, dedupeWindowSec: 60 }), done, '窗口边界仍在窗口');
  assert.equal(findDuplicateStart([done], key, { now: NOW + 5000 + 60_001, dedupeWindowSec: 60 }), null);
  assert.equal(findDuplicateStart([done], key, { now: NOW + 5000 + 1000, dedupeWindowSec: 0 }), null, '0 秒关闭窗口');
  const linked = { ...done, next: 'next-id' };
  assert.equal(findDuplicateStart([linked], key, { now: NOW + 5000 + 100 }), null, '有 next 不重复');
  assert.equal(findDuplicateStart([done], dedupeKeyOf({ room: 'x', user: 'x', sid: 'x', goal: 'x' }), { now: NOW + 5000 + 100 }), null);
  assert.equal(findDuplicateStart(null, key, {}), null);
});

test('M5 并发计数与上限：全局 maxActive / 同 room+user maxActivePerUser，终态不占位', () => {
  const tasks = [];
  for (let i = 0; i < 6; i++) tasks.push(base({ id: `u1-${i}`, user: i < 2 ? 'user-1' : `user-${i + 1}`, room: 'r1' }));
  tasks.push(completed({ id: 'done-1', user: 'user-1' }));
  assert.equal(activeCount(tasks), 6);
  assert.equal(activeCountFor(tasks, 'r1', 'user-1'), 2);
  const r = checkCapacity(tasks, { room: 'r1', user: 'user-9', maxActive: 6, maxActivePerUser: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.code, TASK_LIMIT);

  const perUser = checkCapacity(tasks.slice(0, 3), { room: 'r1', user: 'user-1', maxActive: 6, maxActivePerUser: 2 });
  assert.equal(perUser.ok, false);
  assert.equal(perUser.code, TASK_LIMIT);
  assert.equal(perUser.active, 3);
  assert.equal(perUser.mine, 2);

  assert.deepEqual(
    checkCapacity(tasks.slice(0, 1), { room: 'r1', user: 'user-1', maxActive: 6, maxActivePerUser: 2 }),
    { ok: true, active: 1, mine: 1 },
  );
  const differentRoom = checkCapacity(tasks.slice(0, 3), { room: 'r2', user: 'user-1', maxActive: 6, maxActivePerUser: 2 });
  assert.equal(differentRoom.ok, true, '同 user 不同 room 不计同人并发');
});

/* ---------------- 保留裁剪 ---------------- */

test('M6 裁剪：终态最近 100 条 / 14 天先到者裁，active 永不裁，保持原顺序', () => {
  const tasks = [];
  const activeOld = base({ id: 'active-old', now: NOW - 100 * DAY });
  tasks.push(activeOld);
  tasks.push(base({ id: 'active-new', now: NOW }));
  const makeDone = (i, endedAt) => ({
    ...completed({ id: `done-${String(i).padStart(3, '0')}`, now: endedAt - 1000 }),
    endedAt,
  });
  for (let i = 0; i < 105; i++) tasks.push(makeDone(i, NOW - i * MIN));
  const oldBeyond = makeDone(999, NOW - 15 * DAY);
  tasks.unshift(oldBeyond);

  const kept = pruneTasks(tasks, { now: NOW, keep: 100, days: 14 });
  const ids = kept.map((t) => t.id);
  assert.ok(ids.includes('active-old'), 'active 再老也保留');
  assert.ok(ids.includes('active-new'));
  assert.ok(!ids.includes(oldBeyond.id), '超过 14 天必裁');
  assert.equal(ids.includes('done-099'), true, '第 100 新的保留');
  assert.equal(ids.includes('done-100'), false, '第 101 新被裁');
  assert.equal(kept.filter((t) => !isActive(t)).length, 100);
  assert.equal(kept.length, 102);
  assert.equal(kept[0].id, 'active-old', '保持原顺序');
  assert.equal(kept[1].id, 'active-new');

  const boundary = pruneTasks([makeDone(1, NOW - 14 * DAY)], { now: NOW, keep: 100, days: 14 });
  assert.equal(boundary.length, 1, '恰好 14 天保留');
  assert.equal(pruneTasks(null).length, 0);
  assert.equal(pruneTasks([], {}).length, 0);
});

/* ---------------- 验收 / 返工 / 续跑链 ---------------- */

test('M7 动作前置：accept/rework 仅 completed 未验收无 next；resume/retry 仅可恢复终态', () => {
  const done = completed();
  assert.equal(canAccept(done), true);
  assert.equal(canRework(done), true);
  assert.equal(canAccept({ ...done, accepted: true }), false);
  assert.equal(canRework({ ...done, accepted: true }), false);
  assert.equal(canAccept({ ...done, next: 'n1' }), false);
  assert.equal(canRework({ ...done, next: 'n1' }), false);
  assert.equal(canAccept(base()), false);
  assert.equal(canAccept(transition(base(), 'launch', NOW + 1)), false);
  assert.equal(canAccept(null), false);

  for (const state of ['failed', 'cancelled', 'timeout', 'interrupted']) {
    const t = { ...done, state };
    assert.equal(canResume(t), true, `${state} 可 resume`);
    assert.equal(canRetry(t), true, `${state} 可 retry`);
    assert.equal(canResume({ ...t, accepted: true }), false);
    assert.equal(canResume({ ...t, next: 'n1' }), false);
    assert.equal(canRetry({ ...t, next: 'n1' }), false);
    assert.equal(canResume({ ...t, cleanup: '释放失败' }), false, 'cleanup 未确认不得再启动');
    assert.equal(canRetry({ ...t, cleanup: '释放失败' }), false);
  }
  assert.equal(canResume(done), false);
  assert.equal(canRetry(done), false);
  assert.equal(canResume(base()), false, 'active 不可 resume');
  assert.equal(canResume(transition(base(), 'launch', NOW + 1)), false);
  assert.equal(canResume(null), false);
});

test('M8 reworkGoal/resumeGoal/retryGoal/resumeHint：拼接、摘要截 600、空返工拒绝', () => {
  const old = {
    ...completed({ goal: '原目标' }),
    result: '结'.repeat(700),
    state: 'timeout',
    progress: '最近操作 read',
    workdir: '2026-12-19-abc',
  };
  const rw = reworkGoal(old, '  改短一点  ');
  assert.equal(rw, `原目标\n上次结果摘要（仅供参考）：${'结'.repeat(600)}\n返工要求：改短一点`);
  assert.throws(() => reworkGoal(old, '   '), /返工要求/);
  assert.equal(reworkGoal(old, '改短', { summaryMaxChars: 5 }), '原目标\n上次结果摘要（仅供参考）：结结结结结\n返工要求：改短');

  assert.equal(resumeGoal(old), '原目标');
  assert.equal(resumeGoal(old, '  继续第3章 '), '原目标\n发起人补充：继续第3章');
  assert.equal(retryGoal(old, '重来'), '原目标\n发起人补充：重来');
  assert.equal(retryGoal(old), '原目标');

  const hint = resumeHint(old);
  assert.ok(hint.includes('从上次任务继续'));
  assert.ok(hint.includes('核实现有产物'));
  assert.ok(hint.includes('不要重复执行'));
  assert.ok(hint.includes('2026-12-19-abc'));
  assert.ok(hint.includes('timeout'));
  assert.ok(hint.includes('最近操作 read'));
  assert.equal(resumeHint(null), '');
});

test('M9 next/previous 链：linkTaskChain 双向写入且不修改入参', () => {
  const old = completed({ id: 'old-1' });
  const next = base({ id: 'new-2', previous: null });
  const beforeOld = structuredClone(old);
  const beforeNext = structuredClone(next);
  const linked = linkTaskChain(old, next);
  assert.equal(linked.previous.next, 'new-2');
  assert.equal(linked.next.previous, 'old-1');
  assert.deepEqual(old, beforeOld);
  assert.deepEqual(next, beforeNext);
  assert.equal(canRework(linked.previous), false, '有 next 后旧任务不能再返工');
  assert.equal(canResume({ ...linked.previous, state: 'failed', cleanup: '' }), false);
  assert.throws(() => linkTaskChain({ id: '' }, next));
});

/* ---------------- 取消词 / 摘要 / 脱敏视图 ---------------- */

test('M10 parseCancelText / cancelText：短语与 12 位 id、唯一取消、多个澄清、失配放行', () => {
  for (const s of ['取消任务', '算了吧', '不做了', '不用做了', '停止任务', '别做了', '算了，不做了', '取消任务 #a1b2c3d4e5f6', '算了吧啊！']) {
    assert.equal(parseCancelText(s).matched, true, s);
  }
  assert.equal(parseCancelText('取消任务 #a1b2c3d4e5f6').id, 'a1b2c3d4e5f6');
  for (const s of ['你好', '取消一下', '取消', '别停', '取消任务 abc', '']) {
    assert.equal(parseCancelText(s).matched, false, s);
  }

  const t1 = base({ id: 'a1b2c3d4e5f6' });
  const t2 = base({ id: '111122223333' });
  const done = completed({ id: 'deadbeef0000' });
  const single = cancelText({ text: '取消任务', tasks: [t1, done], room: 'room-1', user: 'user-1', now: NOW + 5 });
  assert.equal(single.matched, true);
  assert.equal(single.status, 'cancelled');
  assert.equal(single.id, t1.id);
  assert.equal(single.task.state, 'cancelled');
  assert.match(single.message, /已请求中止/);

  const byId = cancelText({ text: '取消任务 #111122223333', tasks: [t1, t2], room: 'room-1', user: 'user-1', now: NOW + 5 });
  assert.equal(byId.status, 'cancelled');
  assert.equal(byId.id, t2.id);

  const multi = cancelText({ text: '不做了', tasks: [t1, t2], room: 'room-1', user: 'user-1', now: NOW + 5 });
  assert.equal(multi.status, 'clarify');
  assert.equal(multi.message, CANCEL_CLARIFY_TEXT);
  assert.deepEqual(multi.ids, [t1.id, t2.id]);

  const wrongUser = cancelText({ text: '取消任务', tasks: [t1], room: 'room-1', user: 'other', now: NOW + 5 });
  assert.equal(wrongUser.matched, false);
  assert.equal(wrongUser.reason, 'no_active');
  const noMatch = cancelText({ text: '取消任务', tasks: [done], room: 'room-1', user: 'user-1', now: NOW + 5 });
  assert.equal(noMatch.matched, false);
  assert.equal(cancelText({ text: '你好', tasks: [t1] }).matched, false);
});

test('M11 summaryOf / statusText：标签、截断、筛选、最近 10 条倒序、空提示', () => {
  const active = { ...base({ goal: '很长的目标'.repeat(20) }), progress: '最近操作 write' };
  const s = summaryOf(active, { now: NOW + 12_900 });
  assert.ok(s.startsWith(`${active.id} · 正在派发 · `), s);
  assert.ok(s.includes('已用 12 秒'));
  assert.ok(s.includes('最近操作 write'));
  assert.ok(s.includes('很长的目标'.slice(0, 10)));
  assert.ok(!s.includes('\n'));

  const done = completed({ id: 'done-0000001', goal: '目标A' });
  const doneAccepted = { ...done, accepted: true };
  assert.ok(summaryOf(done, { now: NOW }).includes('执行结束，待验收'));
  assert.ok(summaryOf(doneAccepted, { now: NOW }).includes('已验收'));
  const failed = { ...base({ id: 'fail-0000001' }), state: 'failed', error: { code: 'X', message: '炸了' }, endedAt: NOW + 10 };
  assert.ok(summaryOf(failed, { now: NOW }).includes('失败'));
  assert.ok(summaryOf(failed, { now: NOW }).includes('炸了'));

  assert.equal(statusText([], {}), '没有对应的任务');
  const list = [];
  for (let i = 0; i < 12; i++) list.push(base({ id: `t-${String(i).padStart(2, '0')}`, room: 'r1', user: 'u1', sid: 's1' }));
  const text = statusText(list, { now: NOW });
  const lines = text.split('\n');
  assert.equal(lines.length, 10, '最多最近 10 条');
  assert.ok(lines[0].startsWith('t-11 '), '最新在前');
  assert.ok(lines.at(-1).startsWith('t-02 '));
  assert.equal(statusText(list, { now: NOW, room: 'r2' }), '没有对应的任务');
  assert.equal(statusText(list, { now: NOW, room: 'r1', user: 'u2' }), '没有对应的任务');
  assert.equal(statusText(list, { now: NOW, sid: 's1', limit: 2 }).split('\n').length, 2);
});

test('M12 viewOf：只含脱敏白名单，不含 goal/result/child/cwd/room/user/login/error.message', () => {
  const t = {
    ...completed({ goal: 'SECRET-GOAL', user: 'SECRET-USER', room: 'SECRET-ROOM', child: 'SECRET-CHILD', filename: 'secret.txt' }),
    login: 'SECRET-LOGIN',
    cwd: '/secret/path',
    result: 'SECRET-RESULT',
    progress: 'SECRET-PROGRESS',
    error: { code: 'E1', message: 'SECRET-ERROR' },
    cleanup: '释放失败，已请求强制中断',
  };
  const v = viewOf(t);
  assert.deepEqual(Object.keys(v).sort(), [
    'accepted', 'cleanup', 'created', 'endedAt', 'errorCode', 'goalChars', 'hasResult',
    'id', 'ms', 'next', 'notice', 'previous', 'resultChars', 'scope', 'state',
  ]);
  assert.equal(v.id, t.id);
  assert.equal(v.state, 'completed');
  assert.equal(v.goalChars, 'SECRET-GOAL'.length);
  assert.equal(v.hasResult, true);
  assert.equal(v.resultChars, 'SECRET-RESULT'.length);
  assert.equal(v.errorCode, 'E1');
  assert.deepEqual(v.notice, { state: 'none', attempts: 0 });
  const json = JSON.stringify(v);
  for (const secret of ['SECRET-GOAL', 'SECRET-RESULT', 'SECRET-CHILD', 'SECRET-USER', 'SECRET-ROOM', 'SECRET-LOGIN', '/secret/path', 'SECRET-PROGRESS', 'SECRET-ERROR']) {
    assert.ok(!json.includes(secret), `viewOf 不得泄露 ${secret}`);
  }
  assert.equal(viewOf(null), null);
});

/* ---------------- round guard ---------------- */

test('M13 round guard：每轮最多 1 次 start、成功后关闭、二次拒绝/blocked 停、pending 并发拒', () => {
  const g = createRoundGuard();
  assert.deepEqual(roundBefore(g, 'start', ''), { ok: true });
  assert.equal(g.pending, true);
  const busy = roundBefore(g, 'start', '');
  assert.equal(busy.ok, false);
  assert.equal(busy.code, 'ROUND_BUSY');
  roundAfter(g, 'start', { ok: true });
  assert.equal(g.pending, false);
  assert.equal(g.closed, true);
  assert.equal(g.starts, 1);

  const again = roundBefore(g, 'start', '');
  assert.equal(again.ok, false);
  assert.equal(again.code, ROUND_CLOSED);
  assert.ok(again.message.includes(ROUND_CLOSED_MESSAGE));
  assert.equal(g.blocked, 1);
  assert.equal(g.stopped, false);
  const again2 = roundBefore(g, 'start', '');
  assert.equal(again2.ok, false);
  assert.equal(g.blocked, 2);
  assert.equal(g.stopped, true, '连续两次撞关闭即停');
  assert.equal(roundBefore(g, 'status', '').ok, false);
});

test('M14 round guard status：同轮去重、最多 3 次、全量查询后再查拒、失败也关闭', () => {
  const g = createRoundGuard();
  for (let i = 0; i < 3; i++) {
    assert.equal(roundBefore(g, 'status', `id-${i}`).ok, true);
    roundAfter(g, 'status', { ok: true });
  }
  assert.equal(g.statusTotal, 3);
  assert.equal(g.closed, false, 'status 成功不关闭本轮');
  const fourth = roundBefore(g, 'status', 'id-3');
  assert.equal(fourth.ok, false);
  assert.equal(fourth.code, 'ROUND_STATUS_LIMIT');
  assert.equal(g.closed, true);

  const dup = createRoundGuard();
  assert.equal(roundBefore(dup, 'status', 'same').ok, true);
  roundAfter(dup, 'status', { ok: true });
  const same = roundBefore(dup, 'status', 'same');
  assert.equal(same.ok, false);
  assert.equal(same.code, 'ROUND_STATUS_LIMIT');
  assert.ok(same.message.includes('本轮已查询'));

  const full = createRoundGuard();
  assert.equal(roundBefore(full, 'status', '').ok, true);
  roundAfter(full, 'status', { ok: true });
  assert.equal(roundBefore(full, 'status', 'any').ok, false);

  const failStatus = createRoundGuard();
  assert.equal(roundBefore(failStatus, 'status', 'x').ok, true);
  roundAfter(failStatus, 'status', { ok: false, message: '查不到' });
  assert.equal(failStatus.closed, true);
  assert.ok(failStatus.reply.includes('查不到'));

  const failStart = createRoundGuard();
  assert.equal(roundBefore(failStart, 'start', '').ok, true);
  roundAfter(failStart, 'start', { ok: false, message: '并发满' });
  assert.equal(failStart.closed, true);
  assert.ok(failStart.reply.includes('并发满'));
  assert.ok(failStart.reply.includes(ROUND_CLOSED_MESSAGE));
});

test('M15 round guard step：closed 后 2 步停、未 closed 不计、stopped 幂等', () => {
  const g = createRoundGuard();
  assert.equal(roundStep(g), false);
  assert.equal(g.steps, 0);
  g.closed = true;
  assert.equal(roundStep(g), false);
  assert.equal(g.steps, 1);
  assert.equal(g.stopped, false);
  assert.equal(roundStep(g), true);
  assert.equal(g.steps, 2);
  assert.equal(roundStep(g), true);
  assert.equal(g.stopped, true);
});

/* ---------------- notice 状态机 / 重启恢复 ---------------- */

test('M16 notice：pending→claim(sending,attempts+1)→done；失败回 pending；3 次用尽 expired', () => {
  let t = markNoticePending(completed(), NOW);
  assert.equal(t.notice.state, 'pending');

  let c1 = claimNotice(t, NOW + 1, { noticeRetries: 3 });
  assert.equal(c1.ok, true);
  assert.equal(c1.task.notice.state, 'sending');
  assert.equal(c1.task.notice.attempts, 1);
  assert.equal(c1.task.notice.claimedAt, NOW + 1);
  assert.equal(claimNotice(c1.task, NOW + 2).ok, false, 'sending 不能重复 claim');
  assert.equal(claimNotice(completed(), NOW).ok, false, 'none 不能 claim');
  const done = noticeSucceeded(c1.task, NOW + 3);
  assert.equal(done.notice.state, 'done');
  assert.equal(claimNotice(done, NOW + 4).ok, false);

  let p = markNoticePending(completed(), NOW);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const c = claimNotice(p, NOW + attempt * 10, { noticeRetries: 3 });
    assert.equal(c.ok, true, `第 ${attempt} 次可认领`);
    assert.equal(c.task.notice.attempts, attempt);
    p = noticeFailed(c.task, NOW + attempt * 10 + 1, `err-${attempt}`, { noticeRetries: 3 });
    assert.equal(p.notice.claimedAt, 0);
    if (attempt < 3) {
      assert.equal(p.notice.state, 'pending');
      assert.equal(p.notice.lastError, `err-${attempt}`);
    } else {
      assert.equal(p.notice.state, 'expired', 'attempts 达上限转 expired');
    }
  }
  const exhausted = claimNotice(p, NOW + 100, { noticeRetries: 3 });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.code, 'NOTICE_EXHAUSTED');
  assert.equal(exhausted.task.notice.state, 'expired');
  assert.equal(markNoticePending(p, NOW + 101).notice.state, 'expired', 'expired 不被 finish 重开');

  const exp = expireNotice(c1.task, NOW + 5, '授权已失效');
  assert.equal(exp.notice.state, 'expired');
  assert.equal(exp.notice.lastError, '授权已失效');
  assert.equal(normalizeNotice(undefined).state, 'none');
});

test('M17 noticeAfterRestart 与 recoverOnLoad：active→interrupted 不重跑、sending→done、其他终态不动', () => {
  const sending = claimNotice(markNoticePending(completed({ id: 'sending-task' }), NOW), NOW + 1, { noticeRetries: 3 }).task;
  assert.equal(sending.notice.state, 'sending');
  assert.equal(noticeAfterRestart(sending).notice.state, 'done');
  assert.equal(noticeAfterRestart({ ...sending, notice: { ...sending.notice, state: 'pending' } }).notice.state, 'pending');
  assert.equal(noticeAfterRestart(sending).notice.attempts, 1);

  const start = base({ id: 'start-1' });
  const run = transition(base({ id: 'run-1' }), 'launch', NOW + 10);
  const failed = { ...base({ id: 'failed-1' }), state: 'failed', endedAt: NOW + 20 };
  const cancelled = { ...base({ id: 'cancel-1' }), state: 'cancelled', endedAt: NOW + 20 };
  const timeout = { ...base({ id: 'timeout-1' }), state: 'timeout', endedAt: NOW + 20 };
  const pendingDone = markNoticePending(completed({ id: 'pending-1' }), NOW);
  const completedPlain = completed({ id: 'done-1' });
  const input = [start, run, failed, cancelled, timeout, pendingDone, completedPlain, sending];
  const snap = structuredClone(input);

  const r = recoverOnLoad(input, { now: NOW + 100 });
  assert.deepEqual(input, snap, '不修改入组/原任务');
  assert.equal(r.recovered, 3, 'start + run + sending 共三条变化');
  const byId = Object.fromEntries(r.tasks.map((t) => [t.id, t]));
  assert.equal(byId['start-1'].state, 'interrupted');
  assert.equal(byId['start-1'].error.code, 'INTERRUPTED_RESTART');
  assert.ok(byId['start-1'].error.message.includes('未自动重跑'));
  assert.ok(byId['start-1'].result.includes('未自动重跑'));
  assert.equal(byId['start-1'].endedAt, NOW + 100);
  assert.equal(byId['start-1'].notice.state, 'pending');
  assert.equal(byId[run.id].state, 'interrupted');
  assert.equal(byId[run.id].notice.state, 'pending');
  assert.equal(byId['failed-1'].state, 'failed');
  assert.equal(byId['cancel-1'].state, 'cancelled');
  assert.equal(byId['timeout-1'].state, 'timeout');
  assert.equal(byId['done-1'].state, 'completed');
  assert.equal(byId['pending-1'].notice.state, 'pending');
  assert.equal(byId['sending-task'].notice.state, 'done');
  assert.equal(r.tasks.length, input.length, '不新建/重跑任务');
  assert.equal(r.tasks.some((t) => t.state === 'running' || t.state === 'starting'), false);

  const again = recoverOnLoad(r.tasks, { now: NOW + 200 });
  assert.equal(again.recovered, 0, '恢复幂等：再跑一次没有变化');
});
