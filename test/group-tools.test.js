import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildGroupToolDefs } from '../src/group-tools.js';

/**
 * 这一层是「模型手上的群管」。
 *
 * 重点不是功能，而是**边界**：
 *   · 只读的群状态谁都能问；
 *   · 写动作只有主人能用；
 *   · 踢人**故意不给模型**（不可逆），这条要钉死，别哪天顺手加上；
 *   · 群聊摘要（C5-1）只在主人私聊、且目标只能是群——群里回复人人看得见。
 */

const makeAdmin = (over = {}) => {
  const calls = [];
  return {
    calls,
    admin: {
      async info(gid) {
        calls.push(['info', gid]);
        return over.info ?? { ok: true, name: '斗罗内测', role: 'admin', canManage: true, invited: true, memberCount: 9 };
      },
      async mute(a) {
        calls.push(['mute', a]);
        return over.mute ?? { ok: true, seconds: a.seconds, targets: a.targets };
      },
      async join(a) {
        calls.push(['join', a]);
        return over.join ?? { ok: true, requests: [{ member_openid: 'u1', join_request_id: 'r1' }] };
      },
      async members(a) {
        calls.push(['members', a]);
        return over.members ?? {
          ok: true,
          from: 'official',
          members: [
            { openid: 'u1', name: '唐三' },
            { openid: 'u2', name: '小舞' },
            { openid: 'u3', name: '张三' },
          ],
          nextIndex: 0,
        };
      },
      async muteStatus(gid) {
        calls.push(['muteStatus', gid]);
        return over.muteStatus ?? {
          ok: true,
          supported: true,
          globalRule: { mode: 'none', scheduleRules: [], recurringRules: [] },
          members: [],
        };
      },
      async retract(a) {
        calls.push(['retract', a]);
        return over.retract ?? { ok: true, msgId: a.msgId };
      },
      async banAll(a) {
        calls.push(['banAll', a]);
        return over.banAll ?? { ok: true, mode: a.mode, before: 'none', after: a.mode, verified: true };
      },
    },
  };
};

const defs = (ctx) => buildGroupToolDefs({
  groupOf: () => ctx.admin,
  callerOf: () => ctx.caller,
  ledgerOf: () => ctx.ledger || null,
  sessionOf: ctx.sessionOf || (() => null),
  cfgOf: () => ctx.cfg || {},
});
const tool = (ctx, name) => defs(ctx).find((d) => d.name === name);

/**
 * `senderId` 不能省：主人判定要 `bucket === 'owner'` **且**这一轮有真实发送者。
 * 主动搭话轮被宿主塞了 `bucket:'owner'` 却没有发送者，只看 bucket 会放行。
 */
const owner = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'g1', kind: 'group' };
const member = { bucket: 'member', senderId: 'U_MEMBER', chatId: 'g1', kind: 'group' };

/** 账本夹具：recent 是正序（老在前），和 ledger-read.js 一致 */
const makeLedger = (rows = []) => ({
  available: () => true,
  recent: ({ limit }) => rows.slice(-limit),
});
const groupSession = (id) => ({ chatId: id, kind: 'group', title: 'QQ · 斗罗内测' });
const ownerPrivate = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'U_OWNER', kind: 'c2c' };

test('工具清单：原有四个都在，新增四个只读/应急，**仍然没有踢人**', () => {
  const { admin } = makeAdmin();
  const names = buildGroupToolDefs({ groupOf: () => admin, callerOf: () => owner }).map((d) => d.name).sort();
  assert.deepEqual(names, [
    'qq_ban_all', 'qq_group_brief', 'qq_group_info', 'qq_group_members',
    'qq_join_request', 'qq_mute', 'qq_mute_status', 'qq_retract_other',
  ]);
  assert.ok(!names.includes('qq_kick'), '踢人不能出现在模型手里');
  for (const n of ['qq_group_info', 'qq_mute', 'qq_join_request', 'qq_group_brief']) {
    assert.ok(names.includes(n), `原有工具不能丢：${n}`);
  }
});

test('qq_group_info：没连上框架时说清原因，不抛错', async () => {
  const t = tool({ admin: null, caller: member }, 'qq_group_info');
  const r = await t.execute({});
  assert.equal(r.ok, false);
  assert.match(r.message, /还没连上/);
});

test('qq_group_info：私聊里又没给 groupId 时拒绝', async () => {
  const { admin } = makeAdmin();
  const t = tool({ admin, caller: { bucket: 'owner', chatId: 'u1', kind: 'c2c' } }, 'qq_group_info');
  const r = await t.execute({});
  assert.equal(r.ok, false);
  assert.match(r.message, /不是群聊/);
});

test('qq_group_info：普通群友也能问（只读）', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: member }, 'qq_group_info');
  const r = await t.execute({});
  assert.equal(r.ok, true);
  assert.equal(r.name, '斗罗内测');
  assert.equal(r.canManage, true);
  assert.equal(r.role, 'admin');
});

test('qq_mute：非主人直接拒，一次都不调后端', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: member }, 'qq_mute');
  const r = await t.execute({ memberOpenids: 'u1', seconds: 60 });
  assert.equal(r.ok, false);
  assert.match(r.message, /只有主人/);
  assert.equal(ctx.calls.length, 0);
});

test('qq_mute：主人正常执行，多个 openid 会被拆开', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: owner }, 'qq_mute');
  const r = await t.execute({ memberOpenids: 'u1, u2\nu3', seconds: 600 });
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.calls[0][1].targets, ['u1', 'u2', 'u3']);
  assert.equal(r.seconds, 600);
  assert.match(r.note, /已禁言 3 人/);
});

test('qq_mute：解禁（seconds=0）文案是「已解禁」', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: owner }, 'qq_mute');
  const r = await t.execute({ memberOpenids: 'u1', seconds: 0 });
  assert.equal(r.ok, true);
  assert.match(r.note, /已解禁/);
});

test('qq_mute：私聊里没 groupId 时拒绝（别把她自己那个单聊当成群）', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: { bucket: 'owner', chatId: 'u1', kind: 'c2c' } }, 'qq_mute');
  const r = await t.execute({ memberOpenids: 'u1', seconds: 60 });
  assert.equal(r.ok, false);
  assert.equal(ctx.calls.length, 0);
});

test('qq_join_request：列表任何人都能看（给主人汇报用）', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: member }, 'qq_join_request');
  const r = await t.execute({ action: 'list' });
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
  assert.equal(ctx.calls[0][1].action, 'list');
});

test('qq_join_request：approve 非主人被拒', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: member }, 'qq_join_request');
  const r = await t.execute({ action: 'approve', memberOpenid: 'u1', joinRequestId: 'r1' });
  assert.equal(r.ok, false);
  assert.match(r.message, /只有主人/);
  assert.equal(ctx.calls.length, 0);
});

test('qq_join_request：主人 approve 成功', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: owner }, 'qq_join_request');
  const r = await t.execute({ action: 'approve', memberOpenid: 'u1', joinRequestId: 'r1' });
  assert.equal(r.ok, true);
  assert.match(r.note, /已通过/);
});

test('后端返回的失败原因（need_invite）会带 reason 给模型', async () => {
  const ctx = makeAdmin({ mute: { ok: false, reason: 'need_invite', message: '群管内邀没开' } });
  const t = tool({ admin: ctx.admin, caller: owner }, 'qq_mute');
  const r = await t.execute({ memberOpenids: 'u1', seconds: 60 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'need_invite');
  assert.match(r.message, /内邀/);
});

/* ---------------- C5-1 主人私聊·群聊摘要 ---------------- */

const briefCtx = (over = {}) => ({
  admin: null,
  caller: ownerPrivate,
  ledger: makeLedger([
    { time: '10:01', who: '唐三', text: '今天打不打' },
    { time: '10:02', who: '小舞', text: '打啊' },
    { time: '10:03', who: '唐三', text: '那就八点' },
  ]),
  sessionOf: groupSession,
  ...over,
});

test('qq_group_brief：普通群友、主人在群里，一律拒（回复人人看得见）', async () => {
  for (const caller of [member, owner, { bucket: 'owner', chatId: 'g1', kind: 'channel' }]) {
    const t = tool(briefCtx({ caller }), 'qq_group_brief');
    const r = await t.execute({ groupId: 'G_1' });
    assert.equal(r.ok, false, `${caller.bucket}/${caller.kind} 不该能查`);
    assert.match(r.message, /只能主人在私聊里查/);
  }
});

test('qq_group_brief：不给 groupId / 目标不是群 / 会话不存在，各有各的说法', async () => {
  const t = tool(briefCtx(), 'qq_group_brief');
  assert.match((await t.execute({})).message, /要给出群 openid/);
  const priv = tool(briefCtx({ sessionOf: () => ({ kind: 'c2c', title: 'QQ · 某人的私聊' }) }), 'qq_group_brief');
  assert.match((await priv.execute({ groupId: 'U_SOMEONE' })).message, /别人的私聊/);
  const missing = tool(briefCtx({ sessionOf: () => null }), 'qq_group_brief');
  assert.match((await missing.execute({ groupId: 'G_404' })).message, /找不到这个会话/);
});

test('qq_group_brief：账本没开时说清原因，不冒充「群里没人说话」', async () => {
  const off = { available: () => false, recent: () => [] };
  const t = tool(briefCtx({ ledger: off }), 'qq_group_brief');
  const r = await t.execute({ groupId: 'G_1' });
  assert.equal(r.ok, false);
  assert.match(r.message, /账本没开/);
});

test('qq_group_brief：按人聚合 + 时间段 + 只给主人，条数受配置与 50 上限管', async () => {
  const t = tool(briefCtx({ cfg: { group: { briefMaxItems: 2 } } }), 'qq_group_brief');
  const r = await t.execute({ groupId: 'G_1' });
  assert.equal(r.ok, true);
  assert.equal(r.name, '斗罗内测');
  assert.equal(r.audience, '只给主人');
  assert.equal(r.count, 2, '默认跟随 group.briefMaxItems');
  assert.equal(r.from, '10:02');
  assert.equal(r.to, '10:03');
  assert.deepEqual(r.people.map((p) => [p.who, p.count]), [['小舞', 1], ['唐三', 1]]);
  assert.equal(r.items[0].who, '小舞');

  const all = await t.execute({ groupId: 'G_1', limit: 999 });
  assert.equal(all.count, 3);
  assert.deepEqual(all.people.map((p) => [p.who, p.count]), [['唐三', 2], ['小舞', 1]]);
  assert.equal(all.people[0].last, '那就八点');
});

test('qq_group_brief：账本空时给出空态提示，不抛错', async () => {
  const t = tool(briefCtx({ ledger: makeLedger([]) }), 'qq_group_brief');
  const r = await t.execute({ groupId: 'G_1' });
  assert.equal(r.ok, true);
  assert.equal(r.count, 0);
  assert.deepEqual(r.people, []);
  assert.match(r.hint, /没有记录/);
});

/* ---------------- 权限判定与目标解析 ---------------- */

test('主人判定：没有真实发送者的轮次一律不是主人（bucket 被塞 owner 也挡）', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: { bucket: 'owner', chatId: 'g1', kind: 'group' } }, 'qq_mute');
  const r = await t.execute({ memberOpenids: 'u1', seconds: 60 });
  assert.equal(r.ok, false);
  assert.match(r.message, /只有主人/);
  assert.equal(ctx.calls.length, 0, '这道门要在调后端之前就拦下');
});

test('qq_mute：给昵称也能落到人（昵称 → openid 在服务端解析）', async () => {
  const ctx = makeAdmin();
  const t = tool({ admin: ctx.admin, caller: owner }, 'qq_mute');
  const r = await t.execute({ who: '张三', seconds: 600 });
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.calls.find((c) => c[0] === 'mute')[1].targets, ['u3']);
});

test('qq_mute：昵称对上多人时不猜，回候选清单并指名道姓', async () => {
  const ctx = makeAdmin({
    members: {
      ok: true,
      from: 'official',
      members: [
        { openid: 'u1', name: '张三' },
        { openid: 'u2', name: '张三丰' },
      ],
      nextIndex: 0,
    },
  });
  const t = tool({ admin: ctx.admin, caller: owner }, 'qq_mute');
  /** 用「张」：完整昵称对不上任何人，只能走包含匹配，于是两个都命中 */
  const r = await t.execute({ who: '张', seconds: 60 });
  assert.equal(r.ok, false);
  assert.equal(r.ambiguous, true);
  assert.match(r.message, /张三丰/);
  assert.equal(ctx.calls.filter((c) => c[0] === 'mute').length, 0, '歧义时一次都不许写');
});

test('qq_mute：@ 的人直接用当轮 mention 的 openid，不拿同名去猜', async () => {
  const ctx = makeAdmin({
    members: {
      ok: true, from: 'official', nextIndex: 0,
      members: [{ openid: 'u1', name: '张三' }, { openid: 'u2', name: '张三丰' }],
    },
  });
  const caller = {
    ...owner,
    payload: { mentions: [{ username: '张三', member_openid: 'U_MENTIONED' }] },
  };
  const r = await tool({ admin: ctx.admin, caller }, 'qq_mute').execute({ who: '@张三', seconds: 60 });
  assert.equal(r.ok, true);
  assert.deepEqual(ctx.calls.find((c) => c[0] === 'mute')[1].targets, ['U_MENTIONED']);
});

test('qq_mute：名单超过首页 30 人时会翻页，不能只查第一页就说查不到', async () => {
  const ctx = makeAdmin();
  const pages = [];
  ctx.admin.members = async (a) => {
    pages.push(a.startIndex);
    return a.startIndex === 0
      ? { ok: true, from: 'official', members: [{ openid: 'u1', name: '甲' }], nextIndex: 1 }
      : { ok: true, from: 'official', members: [{ openid: 'u2', name: '张三' }], nextIndex: 0 };
  };
  const r = await tool({ admin: ctx.admin, caller: owner }, 'qq_mute').execute({ who: '张三', seconds: 60 });
  assert.equal(r.ok, true);
  assert.deepEqual(pages, [0, 1]);
  assert.deepEqual(ctx.calls.find((c) => c[0] === 'mute')[1].targets, ['u2']);
});

test('qq_mute：群里不回 openid，主人私聊里才带', async () => {
  const ctx = makeAdmin();
  const inGroup = await tool({ admin: ctx.admin, caller: owner }, 'qq_mute')
    .execute({ memberOpenids: 'u1', seconds: 60 });
  assert.equal(inGroup.targets, undefined);

  const priv = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'U_OWNER', kind: 'c2c' };
  const inDm = await tool({ admin: ctx.admin, caller: priv }, 'qq_mute')
    .execute({ memberOpenids: 'u1', seconds: 60, groupId: 'g1' });
  assert.deepEqual(inDm.targets, ['u1']);
});

/* ---------------- 新增只读与应急工具 ---------------- */

test('qq_group_members：群里只给昵称与序号，私聊才给 openid', async () => {
  const ctx = makeAdmin();
  const g = await tool({ admin: ctx.admin, caller: member }, 'qq_group_members').execute({});
  assert.equal(g.ok, true);
  assert.equal(g.members.length, 3);
  assert.equal(g.members[0].name, '唐三');
  assert.equal(g.members[0].openid, undefined, '群里念 openid 等于当众公开身份');

  const priv = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'U_OWNER', kind: 'c2c' };
  const d = await tool({ admin: ctx.admin, caller: priv }, 'qq_group_members').execute({ groupId: 'g1' });
  assert.equal(d.members[0].openid, 'u1');
});

test('qq_group_members：走账本兜底时要说明「只有说过话的人」', async () => {
  const ctx = makeAdmin({
    members: { ok: true, from: 'ledger', members: [{ openid: 'u1', name: '唐三' }], note: '官方要内邀' },
  });
  const r = await tool({ admin: ctx.admin, caller: member }, 'qq_group_members').execute({});
  assert.equal(r.from, 'ledger');
  assert.match(r.note, /只有最近说过话的人/);
});

test('qq_mute_status：给出全员禁言文案与在禁名单，群里不带 openid', async () => {
  const ctx = makeAdmin({
    muteStatus: {
      ok: true,
      supported: true,
      globalRule: { mode: 'always', scheduleRules: [], recurringRules: [] },
      members: [{ memberOpenid: 'u9', username: '发广告的', expireAt: '2026-12-04T10:00:00+08:00' }],
    },
  });
  const r = await tool({ admin: ctx.admin, caller: member }, 'qq_mute_status').execute({});
  assert.equal(r.ok, true);
  assert.equal(r.globalRule.text, '全员禁言中');
  assert.equal(r.mutedCount, 1);
  assert.equal(r.muted[0].name, '发广告的');
  assert.equal(r.muted[0].openid, undefined);
});

test('qq_retract_other：按「最近第几条别人的消息」定位，撤完说清撤了谁的', async () => {
  const rows = [
    { seq: 1, time: '10:01', who: '唐三', text: '正常聊天', self: false, msgId: 'M1' },
    { seq: 2, time: '10:02', who: '广告号', text: '加微信', self: false, msgId: 'M2' },
    { seq: 3, time: '10:03', who: '（我）', text: '别发广告', self: true, msgId: 'M3' },
  ];
  const ctx = makeAdmin();
  const r = await tool({ admin: ctx.admin, caller: owner, ledger: makeLedger(rows) }, 'qq_retract_other')
    .execute({ index: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.who, '广告号', '倒数第一条别人的消息要跳过她自己发的那条');
  assert.equal(ctx.calls.find((c) => c[0] === 'retract')[1].msgId, 'M2');
});

test('qq_retract_other：超过两分钟本地先拦，不浪费一次官方调用', async () => {
  const rows = [{
    seq: 1, time: '10:02', who: '广告号', text: '加微信', self: false,
    msgId: 'M1', at: Date.now() - 3 * 60 * 1000,
  }];
  const ctx = makeAdmin();
  const r = await tool({ admin: ctx.admin, caller: owner, ledger: makeLedger(rows) }, 'qq_retract_other')
    .execute({});
  assert.equal(r.ok, false);
  assert.equal(r.tooLate, true);
  assert.match(r.message, /两分钟/);
  assert.equal(ctx.calls.filter((c) => c[0] === 'retract').length, 0);
});

test('qq_retract_other：账本没有消息 ID 时直接说撤不了，不发请求', async () => {
  const rows = [{ seq: 1, time: '10:02', who: '广告号', text: '加微信', self: false }];
  const ctx = makeAdmin();
  const r = await tool({ admin: ctx.admin, caller: owner, ledger: makeLedger(rows) }, 'qq_retract_other')
    .execute({});
  assert.equal(r.ok, false);
  assert.match(r.message, /没有官方消息 ID/);
  assert.equal(ctx.calls.filter((c) => c[0] === 'retract').length, 0);
});

test('qq_retract_other：非主人被拒', async () => {
  const ctx = makeAdmin();
  const r = await tool({ admin: ctx.admin, caller: member, ledger: makeLedger([]) }, 'qq_retract_other')
    .execute({});
  assert.equal(r.ok, false);
  assert.match(r.message, /只有主人/);
});

test('qq_ban_all：把 confirm 原样交给下层；官方未开放写入时如实说去群设置', async () => {
  const ctx = makeAdmin();
  const ok = await tool({ admin: ctx.admin, caller: owner }, 'qq_ban_all').execute({ mode: 'always', confirm: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, true);
  assert.equal(ctx.calls.find((c) => c[0] === 'banAll')[1].confirm, true, 'confirm 必须传给下层，由它统一判');

  /** 下层（group-admin）会拦：这里只验模型侧把这句提醒转达清楚 */
  const blocked = makeAdmin({ banAll: { ok: false, reason: 'need_confirm', message: '要先确认' } });
  const nc = await tool({ admin: blocked.admin, caller: owner }, 'qq_ban_all').execute({ mode: 'always' });
  assert.equal(nc.ok, false);
  assert.match(nc.message, /确认/);

  const grey = makeAdmin({ banAll: { ok: false, reason: 'unsupported', before: 'none', after: 'none', message: 'x' } });
  const r = await tool({ admin: grey.admin, caller: owner }, 'qq_ban_all').execute({ mode: 'always', confirm: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /QQ 群设置/);
});

test('163-C-07 qq_group_brief：本号行显示「你」，不进入 people 聚合；群友行不变', async () => {
  const ledger = makeLedger([
    { time: '10:01', who: '唐三', text: '今天打不打', self: false },
    { time: '10:02', who: '（未知）', text: '八点见', self: true },
    { time: '10:03', who: '小舞', text: '好', self: false },
  ]);
  const t = tool(briefCtx({ ledger }), 'qq_group_brief');
  const r = await t.execute({ groupId: 'G_1' });
  assert.equal(r.ok, true);
  assert.equal(r.count, 3);
  assert.deepEqual(r.items.map((x) => x.who), ['唐三', '你', '小舞']);
  assert.deepEqual(r.people.map((p) => [p.who, p.count]), [['唐三', 1], ['小舞', 1]]);
  assert.equal(r.people.some((p) => p.who === '你' || p.who === '（未知）'), false, '本号行不进 people 聚合');
});
