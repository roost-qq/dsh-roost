import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createGroupAdmin, normalizeTargets, reasonText,
  MAX_BATCH, MAX_MUTE_SEC, DAILY_LIMITS,
} from '../src/group-admin.js';

/**
 * 这一层不重写业务，只负责三件事：收窄参数、翻译结果、留痕计数。
 * 所以用例也都盯这三件，**不测官方接口本身**（那是 bot 侧的事）。
 */

const make = (reply = () => ({ ok: true })) => {
  const calls = [];
  const audits = [];
  const adm = createGroupAdmin({
    rpc: async (m, p) => {
      calls.push([m, p]);
      return reply(m, p);
    },
    audit: (e) => audits.push(e),
    now: () => Date.parse('2026-11-13T05:00:00Z'),
  });
  return { adm, calls, audits };
};

test('normalizeTargets：去空、去重、保序，也吃单个字符串', () => {
  assert.deepEqual(normalizeTargets(['a', ' a ', '', null, 'b', 'b']), ['a', 'b']);
  assert.deepEqual(normalizeTargets('a'), ['a']);
  assert.deepEqual(normalizeTargets(undefined), []);
});

test('reasonText：认得的原因给人话，认不得的原样吐回去', () => {
  assert.match(reasonText('need_invite'), /内邀/);
  assert.match(reasonText('not_admin'), /管理员/);
  assert.equal(reasonText('weird', '兜底'), '兜底');
});

test('info：缺群号直接拒，不打协议', async () => {
  const { adm, calls } = make();
  const r = await adm.info('');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_params');
  assert.equal(calls.length, 0);
});

test('info：正常返回，并带上今天已用次数', async () => {
  const { adm } = make(() => ({ groupOpenid: 'g1', name: '斗罗内测', canManage: true, role: 'admin', invited: true }));
  const r = await adm.info('g1');
  assert.equal(r.ok, true);
  assert.equal(r.name, '斗罗内测');
  assert.equal(r.canManage, true);
  assert.deepEqual(r.used, { mute: 0, kick: 0, join: 0, banAll: 0, retract: 0 });
});

test('mute：超 20 人 / 超 30 天 本地先拦，不打协议', async () => {
  const { adm, calls } = make();
  const many = await adm.mute({ groupId: 'g1', targets: Array.from({ length: MAX_BATCH + 1 }, (_, i) => `u${i}`), seconds: 60 });
  assert.equal(many.reason, 'too_many');
  const long = await adm.mute({ groupId: 'g1', targets: ['u1'], seconds: MAX_MUTE_SEC + 1 });
  assert.equal(long.reason, 'too_long');
  assert.equal(calls.length, 0);
});

test('mute：正常走通，计数 +1，审计记一行', async () => {
  const { adm, calls, audits } = make();
  const r = await adm.mute({ groupId: 'g1', targets: ['u1', 'u2'], seconds: 600 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.targets, ['u1', 'u2']);
  assert.equal(calls[0][0], 'group.mute');
  assert.equal(calls[0][1].seconds, 600);
  assert.equal(adm.usedOf('mute'), 1);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].op, 'group.mute');
  assert.match(audits[0].note, /禁言 600s/);
});

test('mute：协议说 need_invite，原样透传，且不计数', async () => {
  const { adm, audits } = make(() => ({ ok: false, reason: 'need_invite' }));
  const r = await adm.mute({ groupId: 'g1', targets: ['u1'], seconds: 60 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'need_invite');
  assert.match(r.message, /内邀/);
  assert.equal(adm.usedOf('mute'), 0, '失败不该占额度');
  assert.match(audits[0].note, /失败/);
});

test('mute：到日上限就拒，不打协议', async () => {
  const { adm } = make();
  for (let i = 0; i < DAILY_LIMITS.mute; i++) {
    await adm.mute({ groupId: 'g1', targets: [`u${i}`], seconds: 60 });
  }
  const calls = [];
  const adm2 = createGroupAdmin({
    rpc: async (m, p) => { calls.push([m, p]); return { ok: true }; },
    now: () => Date.parse('2026-11-13T05:00:00Z'),
  });
  // 上面那轮不共享状态，这里再从零打满一次，确认第 N+1 次被拦
  for (let i = 0; i < DAILY_LIMITS.mute; i++) {
    await adm2.mute({ groupId: 'g1', targets: [`u${i}`], seconds: 60 });
  }
  const before = calls.length;
  const r = await adm2.mute({ groupId: 'g1', targets: ['ux'], seconds: 60 });
  assert.equal(r.reason, 'daily_limit');
  assert.equal(calls.length, before);
});

test('kick：need_invite 带人话提示；正常带 addToBlacklist', async () => {
  const { adm, calls } = make(() => ({ ok: false, reason: 'need_invite' }));
  const bad = await adm.kick({ groupId: 'g1', targets: ['u1'] });
  assert.equal(bad.reason, 'need_invite');

  const ok = make();
  const r = await ok.adm.kick({ groupId: 'g1', targets: ['u1'], addToBlacklist: true });
  assert.equal(r.ok, true);
  assert.equal(ok.calls[0][0], 'group.kick');
  assert.equal(ok.calls[0][1].addToBlacklist, true);
});

test('join：list 不计数；approve 缺参数拒掉', async () => {
  const { adm, calls } = make(() => ({ ok: true, requests: [{ member_openid: 'u1', join_request_id: 'r1' }] }));
  const listed = await adm.join({ groupId: 'g1', action: 'list' });
  assert.equal(listed.ok, true);
  assert.equal(adm.usedOf('join'), 0, '只看不占额度');

  const bad = await adm.join({ groupId: 'g1', action: 'approve' });
  assert.equal(bad.reason, 'bad_params');
  assert.equal(calls.filter((c) => c[1].action !== 'list').length, 0);
});

test('join：approve 正常，计数 +1，审计带 peerId', async () => {
  const { adm, audits } = make();
  const r = await adm.join({ groupId: 'g1', action: 'approve', memberOpenid: 'u1', joinRequestId: 'r1' });
  assert.equal(r.ok, true);
  assert.equal(adm.usedOf('join'), 1);
  assert.equal(audits[0].peerId, 'u1');
});

test('协议抛错：包成 ok:false，带 code 让面板区分网络/权限', async () => {
  const adm = createGroupAdmin({
    rpc: async () => { throw Object.assign(new Error('连不上'), { code: 'NETWORK' }); },
  });
  const r = await adm.info('g1');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'NETWORK');
});

/* ---------------- 禁言状态 / 全员禁言 / 撤回 / 成员 / 黑名单 / 策略 ---------------- */

test('muteStatus：归一 supported 与在禁名单；官方没给 global_rule 时说成「查不到」', async () => {
  const { adm } = make(() => ({
    ok: true,
    supported: true,
    globalRule: { mode: 'schedule', scheduleRules: [{ a: 1 }], recurringRules: [] },
    members: [{ memberOpenid: 'u1', username: '张三', expireAt: '2026-12-04T10:00:00+08:00' }],
  }));
  const r = await adm.muteStatus('g1');
  assert.equal(r.ok, true);
  assert.equal(r.supported, true);
  assert.equal(r.globalRule.mode, 'schedule');
  assert.equal(r.members[0].username, '张三');

  const bare = make(() => ({ ok: true, supported: false }));
  const b = await bare.adm.muteStatus('g1');
  assert.equal(b.supported, false);
  assert.equal(b.globalRule.mode, 'none');
});

test('muteStatus：框架缺这条出口时翻译成 need_framework，不说成群不支持', async () => {
  const adm = createGroupAdmin({
    rpc: async () => { throw Object.assign(new Error('没有这个方法：group.mute_status'), { code: 'NOT_FOUND' }); },
  });
  const r = await adm.muteStatus('g1');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'need_framework');
  assert.match(r.message, /升级框架/);
});

test('members：官方内邀没开时退回账本，并标明来源', async () => {
  const { adm } = make(() => ({ ok: false, reason: 'need_invite' }));
  const plain = await adm.members({ groupId: 'g1' });
  assert.equal(plain.ok, false);
  assert.equal(plain.reason, 'need_invite');

  const withFallback = createGroupAdmin({
    rpc: async () => ({ ok: false, reason: 'need_invite' }),
    fallbackMembers: (gid) => [{ openid: 'u1', name: '张三', lastAt: 1700000000000, count: 3 }],
  });
  const r = await withFallback.members({ groupId: 'g1' });
  assert.equal(r.ok, true);
  assert.equal(r.from, 'ledger');
  assert.equal(r.members[0].openid, 'u1');
  /** 账本里的「最后发言」要传到面板，不能在这一层丢掉 */
  assert.equal(r.members[0].lastAt, 1700000000000);
  assert.equal(r.members[0].count, 3);
  assert.match(r.note, /不是全部成员/);
});

test('members：官方可用时每页夹到 30，并带回 nextIndex', async () => {
  const { adm, calls } = make(() => ({ ok: true, members: [{ memberOpenid: 'u1', username: '张三' }], nextIndex: 30 }));
  const r = await adm.members({ groupId: 'g1', limit: 100 });
  assert.equal(r.from, 'official');
  assert.equal(r.nextIndex, 30);
  assert.equal(calls[0][1].limit, 30);
});

test('retract：没有消息 ID 直接拒；成功才计数并留审计', async () => {
  const { adm, audits } = make();
  const none = await adm.retract({ groupId: 'g1', msgId: '' });
  assert.equal(none.reason, 'no_msg_id');
  assert.match(none.message, /撤回不了/);

  const r = await adm.retract({ groupId: 'g1', msgId: 'M1' });
  assert.equal(r.ok, true);
  assert.equal(adm.usedOf('retract'), 1);
  assert.equal(audits[0].op, 'group.retract');
  assert.match(audits[0].note, /M1/);
});

test('banAll：开启必须 confirm；三态各自透出，审计带基线', async () => {
  const { adm, calls, audits } = make(() => ({ ok: true, verified: true, mode: 'always', before: 'none', after: 'always' }));
  const noConfirm = await adm.banAll({ groupId: 'g1', mode: 'always' });
  assert.equal(noConfirm.reason, 'need_confirm');
  assert.equal(calls.length, 0, '没确认就一次都不许发');

  const ok = await adm.banAll({ groupId: 'g1', mode: 'always', confirm: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, true);
  assert.equal(adm.usedOf('banAll'), 1);
  assert.match(audits[0].note, /none → always/);

  /** 关闭不需要确认：解禁永远安全 */
  const off = await adm.banAll({ groupId: 'g1', mode: 'none' });
  assert.equal(off.ok, true);
});

test('banAll：官方未开放写入 → unsupported + 基线；写失败 → write_failed，都不计数', async () => {
  const grey = make(() => ({ ok: false, reason: 'unsupported', before: 'none', after: 'none', msg: '状态没变' }));
  const r = await grey.adm.banAll({ groupId: 'g1', mode: 'always', confirm: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unsupported');
  assert.equal(r.before, 'none');
  assert.match(r.message, /QQ 群设置/);
  assert.equal(grey.adm.usedOf('banAll'), 0);
  assert.match(grey.audits[0].note, /未生效/);

  const broken = make(() => ({ ok: false, reason: 'write_failed', before: 'none', after: 'none', msg: '405' }));
  const b = await broken.adm.banAll({ groupId: 'g1', mode: 'always', confirm: true });
  assert.equal(b.reason, 'write_failed');
  assert.match(b.message, /写入请求本身失败/);
  assert.equal(b.detail, '405');
});

test('banAll：到日上限就拒', async () => {
  const { adm, calls } = make(() => ({ ok: true, verified: true, before: 'none', after: 'always' }));
  for (let i = 0; i < DAILY_LIMITS.banAll; i++) {
    await adm.banAll({ groupId: 'g1', mode: 'always', confirm: true });
  }
  const before = calls.length;
  const r = await adm.banAll({ groupId: 'g1', mode: 'always', confirm: true });
  assert.equal(r.reason, 'daily_limit');
  assert.equal(calls.length, before);
});

test('blacklist：list 只读不计；add 走协议并审计', async () => {
  const { adm, audits, calls } = make(() => ({ ok: true, members: [{ memberOpenid: 'u9', username: '发广告的' }] }));
  const listed = await adm.blacklist({ groupId: 'g1' });
  assert.equal(listed.members[0].name, '发广告的');

  const added = await adm.blacklist({ groupId: 'g1', action: 'add', targets: ['u9', 'u9'] });
  assert.equal(added.ok, true);
  assert.deepEqual(added.targets, ['u9']);
  const writes = calls.filter((c) => c[0] === 'group.blacklist' && c[1].action !== 'list');
  assert.equal(writes[0][1].action, 'add');
  assert.deepEqual(writes[0][1].memberOpenids, ['u9']);
  assert.match(audits[0].note, /加入黑名单/);
});

test('strategies / strategyAdmin：只读透传，写操作记审计', async () => {
  const { adm, audits } = make((m) => (m === 'group.strategy'
    ? { ok: true, strategies: [{ strategyId: 's1' }], total: 1 }
    : { ok: true, strategyId: 's1' }));
  const r = await adm.strategies({ groupId: 'g1' });
  assert.equal(r.strategies.length, 1);

  const w = await adm.strategyAdmin({ action: 'execute', strategyId: 's1' });
  assert.equal(w.ok, true);
  assert.equal(audits[0].op, 'group.strategy');
  assert.match(audits[0].note, /execute s1/);

  const bad = await adm.strategyAdmin({ action: 'weird' });
  assert.equal(bad.reason, 'bad_params');
});
