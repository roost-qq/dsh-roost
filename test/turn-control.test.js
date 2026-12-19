/**
 * B3a：`turn-control.js`（每会话活跃轮状态机）单测。
 *
 * 新契约：不再有 `interruptible` 字段 / `markInterruptible()`；新增
 * `restarted` / `usedTool` / `steps` / `revoked` / `toolsBlocked` 与
 * `noteStep` / `markUsedTool` / `markRestarted` / `markRevoked`。
 * `tryInterrupt` 只按 开关 / 阶段 / 权限 / 非 superseded 判定。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTurnControl } from '../src/turn-control.js';

const mk = (opts = {}) => createTurnControl(opts);
const c2c = { chatId: 'c1', senderId: 'u1', bucket: 'member', kind: 'c2c' };
const group = (over = {}) => ({ chatId: 'g1', senderId: 'u1', bucket: 'member', kind: 'group', ...over });

test('T1 生命周期：begin 初始状态（无 interruptible）/ bind / 阶段迁移 / done 终态 / finish', () => {
  let tick = 1000;
  const tc = mk({ now: () => tick });
  const b = tc.begin('c1', c2c);
  assert.equal(b.key, 'c1');
  assert.equal(b.chatId, 'c1');
  assert.equal(b.senderId, 'u1');
  assert.equal(b.bucket, 'member');
  assert.equal(b.kind, 'c2c');
  assert.equal(b.stage, 'preparing');
  assert.equal('interruptible' in b, false, 'interruptible 字段必须退役');
  assert.equal(b.superseded, false);
  assert.equal(b.interrupted, false);
  assert.equal(b.restarted, false);
  assert.equal(b.usedTool, false);
  assert.equal(b.steps, 0);
  assert.deepEqual(b.revoked, []);
  assert.equal(b.toolsBlocked, false);
  assert.equal(b.startedAt, 1000);
  assert.equal(tc.isActive('c1'), true);
  assert.equal(tc.size(), 1);
  assert.equal(typeof tc.markInterruptible, 'undefined', 'markInterruptible 必须删除');

  tick = 1100;
  const agent = { id: 'a1' };
  assert.equal(tc.bind('c1', { agent, sid: 's1' }), true);
  const bound = tc.get('c1');
  assert.equal(bound.agent, agent);
  assert.equal(bound.sid, 's1');
  assert.equal(bound.stage, 'preparing', 'bind 不推进阶段');
  assert.equal(bound.boundAt, 1100);

  assert.equal(tc.setStage('c1', 'model'), true);
  assert.equal(tc.get('c1').stage, 'model');
  assert.equal(tc.setStage('c1', 'review'), true);
  assert.equal(tc.setStage('c1', 'sending'), true);
  assert.equal(tc.get('c1').stage, 'sending');
  assert.equal(tc.setStage('c1', 'done'), true);
  assert.equal(tc.setStage('c1', 'model'), false, 'done 是终态');
  assert.equal(tc.finish('c1'), true);
  assert.equal(tc.get('c1'), null);
  assert.equal(tc.finish('c1'), false);
});

test('T1b begin 覆盖旧条目：状态全部重置；restarted 可由调用方带入；非法阶段不崩', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.bind('c1', { agent: { old: true }, sid: 'old' });
  tc.setStage('c1', 'model');
  tc.tryInterrupt('c1', { senderId: 'u1' });
  tc.markRestarted('c1');
  tc.noteStep('c1', { toolCall: true });
  tc.markRevoked('c1', 'm1', { toolsBlocked: true });
  assert.equal(tc.shouldDiscard('c1'), true);

  const again = tc.begin('c1', { ...c2c, senderId: 'u2', restarted: true });
  assert.equal(again.stage, 'preparing');
  assert.equal(again.restarted, true, '调用方带入链状态');
  assert.equal(again.usedTool, false);
  assert.equal(again.steps, 0);
  assert.deepEqual(again.revoked, []);
  assert.equal(again.toolsBlocked, false);
  assert.equal(again.superseded, false);
  assert.equal(again.interrupted, false);
  assert.equal(again.senderId, 'u2');
  assert.equal(tc.get('c1').agent, undefined);
  assert.equal(tc.get('c1').sid, undefined);
  assert.equal(tc.shouldDiscard('c1'), false);
  assert.equal(tc.size(), 1);

  assert.equal(tc.setStage('nope', 'model'), false);
  assert.equal(tc.setStage('c1', 'bogus'), false);
  assert.equal(tc.get('c1').stage, 'preparing');
  assert.equal(tc.bind('nope', { agent: {} }), false);
});

test('T1c get 返回副本（revoked 深拷贝），改返回值不影响内部状态', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  tc.markRevoked('c1', 'm1');
  const a = tc.get('c1');
  a.stage = 'done';
  a.superseded = true;
  a.revoked.push('hack');
  const b = tc.get('c1');
  assert.equal(b.stage, 'model');
  assert.equal(b.superseded, false);
  assert.deepEqual(b.revoked, ['m1']);
});

test('T2 命中与幂等：model 阶段命中置 superseded/interrupted；再调返回 superseded', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.deepEqual(tc.tryInterrupt('c1', { senderId: 'u2' }), { interrupted: true, reason: 'allow' });
  const e = tc.get('c1');
  assert.equal(e.superseded, true);
  assert.equal(e.interrupted, true);
  assert.equal(tc.shouldDiscard('c1'), true);
  const second = tc.tryInterrupt('c1', { senderId: 'u2' });
  assert.deepEqual(second, { interrupted: false, reason: 'superseded' });
  assert.equal(tc.get('c1').stage, 'model');
  const ghost = tc.tryInterrupt('ghost', { senderId: 'u1', bucket: 'owner', mode: 'must' });
  assert.deepEqual(ghost, { interrupted: false, reason: 'no_active' });
});

test('T3 不读标签：active 上残留 interruptible/tag 字段不影响判定（无 locked 分支）', () => {
  const tc = mk();
  tc.begin('c1', { ...c2c, interruptible: false });
  const raw = tc.get('c1');
  assert.equal('interruptible' in raw, false);
  tc.setStage('c1', 'model');
  /** 即使内部/外部塞进旧字段，判定也不看它 */
  const entry = tc.get('c1');
  assert.equal(tc.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true);
  assert.equal(entry.superseded, false, '副本不被改');
});

test('T3b 守卫状态：noteStep 计步/usedTool；markRestarted 只一次；markRevoked/toolsBlocked', () => {
  const tc = mk();
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.equal(tc.noteStep('c1', { toolCall: false }), true);
  assert.equal(tc.get('c1').steps, 1);
  assert.equal(tc.get('c1').usedTool, false);
  assert.equal(tc.noteStep('c1', { toolCall: true }), true);
  assert.equal(tc.get('c1').steps, 2);
  assert.equal(tc.get('c1').usedTool, true);
  assert.equal(tc.markUsedTool('c1'), true);

  assert.equal(tc.markRestarted('c1'), true);
  assert.equal(tc.get('c1').restarted, true);
  assert.equal(tc.markRestarted('c1'), false, '同链只记一次');
  assert.equal(tc.markRestarted('nope'), false);

  assert.equal(tc.markRevoked('c1', 'm1'), true);
  assert.equal(tc.markRevoked('c1', 'm1'), true, '重复幂等');
  assert.deepEqual(tc.get('c1').revoked, ['m1']);
  assert.equal(tc.get('c1').toolsBlocked, false);
  assert.equal(tc.markRevoked('c1', 'm2', { toolsBlocked: true }), true);
  assert.equal(tc.get('c1').toolsBlocked, true);
  assert.equal(tc.markRevoked('c1', ''), false);
  assert.equal(tc.markRevoked('nope', 'm1'), false);
});

test('T4 阶段闸：preparing / review / sending / done 均不命中且不置位', () => {
  for (const stage of ['preparing', 'review', 'sending', 'done']) {
    const tc = mk();
    tc.begin('c1', c2c);
    if (stage !== 'preparing') assert.equal(tc.setStage('c1', stage), true);
    const r = tc.tryInterrupt('c1', { senderId: 'u2', bucket: 'owner', mode: 'must' });
    assert.equal(r.interrupted, false, `${stage} 不应被命中`);
    assert.equal(r.reason, 'stage', `${stage} 拒因应为 stage，实际 ${r.reason}`);
    const e = tc.get('c1');
    assert.equal(e.superseded, false);
    assert.equal(e.interrupted, false);
    assert.equal(tc.shouldDiscard('c1'), false);
  }
});

test('T5 权限矩阵：私聊放行；群聊 owner / 本轮触发者 / must 放行；其余拒', () => {
  for (const kind of ['c2c', 'dm', 'private']) {
    const tc = mk();
    tc.begin('k', { chatId: 'k', senderId: 'owner-x', bucket: 'member', kind });
    tc.setStage('k', 'model');
    assert.equal(tc.tryInterrupt('k', { senderId: 'stranger', bucket: 'member' }).interrupted, true, kind);
  }
  {
    const tc = mk();
    tc.begin('g1', group());
    tc.setStage('g1', 'model');
    assert.equal(tc.tryInterrupt('g1', { senderId: 'owner-1', bucket: 'owner' }).interrupted, true);
  }
  {
    const tc = mk();
    tc.begin('g1', group({ senderId: 'u1' }));
    tc.setStage('g1', 'model');
    assert.equal(tc.tryInterrupt('g1', { senderId: 'u1', bucket: 'member' }).interrupted, true);
  }
  {
    const tc = mk();
    tc.begin('g1', group());
    tc.setStage('g1', 'model');
    assert.equal(tc.tryInterrupt('g1', { senderId: 'u2', bucket: 'member', mode: 'must' }).interrupted, true);
  }
  for (const [who, bucket] of [['u2', 'admin'], ['u2', 'member'], ['u2', 'manager'], ['u2', 'helper'], ['u2', 'unknown']]) {
    const tc = mk();
    tc.begin('g1', group({ senderId: 'u1', bucket: 'member' }));
    tc.setStage('g1', 'model');
    const r = tc.tryInterrupt('g1', { senderId: who, bucket });
    assert.equal(r.interrupted, false, `群聊 ${bucket} 不应打断`);
    assert.equal(r.reason, 'permission');
    assert.equal(tc.get('g1').superseded, false);
  }
  {
    const tc = mk();
    tc.begin('g1', group({ senderId: '' }));
    tc.setStage('g1', 'model');
    assert.deepEqual(tc.tryInterrupt('g1', { senderId: '', bucket: 'member' }), { interrupted: false, reason: 'permission' });
  }
});

test('T6 开关热切/抛错容错；hard 缺省 true / 抛错按 true / false 仍软取代', () => {
  let on = true;
  const tc = mk({ enabled: () => on, hard: () => { throw new Error('boom-hard'); } });
  tc.begin('c1', c2c);
  tc.setStage('c1', 'model');
  assert.equal(tc.hardEnabled(), true);
  assert.equal(tc.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true);
  on = false;
  tc.begin('c2', c2c);
  tc.setStage('c2', 'model');
  assert.deepEqual(tc.tryInterrupt('c2', { senderId: 'u2' }), { interrupted: false, reason: 'disabled' });
  on = true;
  tc.begin('c3', c2c);
  tc.setStage('c3', 'model');
  assert.equal(tc.tryInterrupt('c3', { senderId: 'u2' }).interrupted, true);
  const soft = mk({ hard: () => false });
  assert.equal(soft.hardEnabled(), false);
  soft.begin('c1', c2c);
  soft.setStage('c1', 'model');
  assert.equal(soft.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true, 'hard=false 仍软取代旧稿');
  assert.equal(mk().hardEnabled(), true);
});

test('T7 跨会话隔离与实例隔离', () => {
  const tc = mk();
  tc.begin('A', { chatId: 'A', senderId: 'ua', bucket: 'member', kind: 'c2c' });
  tc.begin('B', { chatId: 'B', senderId: 'ub', bucket: 'member', kind: 'c2c' });
  tc.setStage('A', 'model');
  tc.setStage('B', 'model');
  assert.equal(tc.tryInterrupt('A', { senderId: 'x' }).interrupted, true);
  assert.equal(tc.shouldDiscard('A'), true);
  assert.equal(tc.shouldDiscard('B'), false);
  tc.markRestarted('A');
  assert.equal(tc.get('B').restarted, false);
  assert.equal(tc.tryInterrupt('B', { senderId: 'y' }).interrupted, true);

  const a = mk();
  const b = mk();
  a.begin('c1', c2c);
  a.setStage('c1', 'model');
  assert.equal(b.isActive('c1'), false);
  assert.equal(b.tryInterrupt('c1', { senderId: 'u2' }).interrupted, false);
  assert.equal(a.tryInterrupt('c1', { senderId: 'u2' }).interrupted, true);
});

test('T8 空 key / 非字符串 key / 缺省入参安全', () => {
  const tc = mk();
  assert.equal(tc.begin('', c2c), null);
  assert.equal(tc.begin(null), null);
  assert.equal(tc.begin(undefined), null);
  assert.equal(tc.size(), 0);
  assert.equal(tc.bind('', { agent: {} }), false);
  assert.equal(tc.setStage('', 'model'), false);
  assert.equal(tc.noteStep('', {}), false);
  assert.equal(tc.markUsedTool(''), false);
  assert.equal(tc.markRestarted(''), false);
  assert.equal(tc.markRevoked('', 'm1'), false);
  assert.deepEqual(tc.tryInterrupt(''), { interrupted: false, reason: 'no_active' });
  assert.equal(tc.shouldDiscard(''), false);
  assert.equal(tc.get(''), null);
  assert.equal(tc.finish(''), false);
  assert.equal(tc.isActive(''), false);

  const e = tc.begin(123, { kind: 'c2c', senderId: 'u1' });
  assert.equal(e.key, '123');
  assert.equal(tc.isActive('123'), true);
  tc.setStage(123, 'model');
  assert.equal(tc.tryInterrupt(123, { senderId: 'u2' }).interrupted, true);
  assert.equal(tc.finish('123'), true);

  const tc2 = mk();
  const blank = tc2.begin('x');
  assert.equal(blank.senderId, '');
  assert.equal(tc2.bind('x', null), true);
  tc2.setStage('x', 'model');
  const r = tc2.tryInterrupt('x', null);
  assert.equal(r.interrupted, false);
  assert.equal(r.reason, 'permission');
});
