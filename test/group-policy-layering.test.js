// 028 接话分层（V2 形态）：必回 / 连聊 / 插话的正交关系与按会话覆写分层。
// 纯函数测试：注入 now / random / isOwnMessage，不起服务。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDecider, DEFAULT_POLICY } from '../src/roost-decide.js';

const T0 = new Date(2026, 0, 1, 12, 0, 0).getTime();

const group = (chatId = 'G', extra = {}) => ({
  chat: { kind: 'group', chatId },
  sender: { openid: 'U1' },
  msgId: `m-${Math.random()}`,
  content: '随便聊点什么',
  ...extra,
});
const c2c = { chat: { kind: 'c2c', chatId: 'U' }, sender: { openid: 'U1' }, msgId: 'p1', content: '你好' };

const cfgOf = (policy = {}, extra = {}) => ({
  enabled: true,
  roostHost: {
    decide: {
      _schema: 2,
      policy: { ...DEFAULT_POLICY, ...policy },
      triggers: { private: true, mention: true, quote: true, name: true, poke: false },
      responseMode: 'chat',
      ignoreWords: ['/'],
      wakeWords: [],
      overrides: {},
      merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
      ...extra,
    },
  },
});
const mk = (cfg, { now = () => T0, random = () => 0.99, isOwnMessage = null, ownerIds = () => [] } = {}) =>
  createDecider({ cfg: () => cfg, now, random, isOwnMessage, ownerIds });

test('连聊开关三态：null 跟随 interjectChance>0；false 关；true 强制开', () => {
  let t = T0;
  // 默认 null + interjectChance 0.22 > 0 → 续接照常
  const d = mk(cfgOf({ engagedEnabled: null, engagedMax: 4, cooldownSec: 0, maxPerHour: 100, burstMax: 100 }), { now: () => t, random: () => 0.1 });
  assert.equal(d.check(group('G', { msgId: 'm1', content: '一' })).go, true);
  d.noteReplied('G');
  t += 1000;
  const cont = d.check(group('G', { msgId: 'm2', content: '二' }));
  assert.equal(cont.go, true);
  assert.equal(cont.mode, 'engaged');

  // interjectChance 0 且 engagedEnabled null → 连聊关（先以概率 1 建立连聊场景，再改成 0）
  const t2 = T0;
  const cfg2 = cfgOf({ engagedEnabled: null, interjectChance: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100 });
  const d2 = mk(cfg2, { now: () => t2, random: () => 0.1 });
  assert.equal(d2.check(group('G', { msgId: 'n1', content: '一' })).go, true);
  d2.noteReplied('G');
  cfg2.roostHost.decide.policy.interjectChance = 0;
  const v2 = d2.check(group('G', { msgId: 'n2', content: '二' }));
  assert.equal(v2.go, false);
  assert.equal(v2.reason, '群聊续接关闭或已达连续次数上限');

  // engagedEnabled false 压过 interjectChance > 0
  const d3 = mk(cfgOf({ engagedEnabled: false, interjectChance: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100 }), { now: () => T0, random: () => 0.1 });
  assert.equal(d3.check(group('G', { msgId: 'o1', content: '一' })).go, true);
  d3.noteReplied('G');
  const v3 = d3.check(group('G', { msgId: 'o2', content: '二' }));
  assert.equal(v3.go, false);
  assert.equal(v3.reason, '群聊续接关闭或已达连续次数上限');

  // engagedEnabled true + interjectChance 0 → 续接仍开
  const d4 = mk(cfgOf({ engagedEnabled: true, interjectChance: 0, cooldownSec: 0, maxPerHour: 100, burstMax: 100 }), { now: () => T0, random: () => 0.1 });
  assert.equal(d4.check(group('G', { msgId: 'q0', content: '叫她', mentioned: true })).go, true);
  d4.noteReplied('G');
  const v4 = d4.check(group('G', { msgId: 'q1', content: '接一句' }));
  assert.equal(v4.go, true, 'engagedEnabled=true 时续接不看 interjectChance');
  assert.equal(v4.mode, 'engaged');
});

test('连聊不被冷却与配额拦（continuing 在冷却 / 每小时 / 静默之前）', () => {
  let t = T0;
  const cfg = cfgOf({ interjectChance: 1, cooldownSec: 600, maxPerHour: 1, burstMax: 1, engagedEnabled: true, engagedMax: 4, quietHours: [11, 13] });
  const d = mk(cfg, { now: () => t, random: () => 0.1 });
  assert.equal(d.check(group('G', { msgId: 'c1', content: '一', mentioned: true })).go, true, '第一条 direct（静默时段内也放行）');
  t += 1000;
  const second = d.check(group('G', { msgId: 'c2', content: '二' }));
  assert.equal(second.go, true, 'pending 同场景续接：绕过冷却/配额/静默');
  assert.equal(second.mode, 'engaged');
});

test('direct 优先于静默 / 冷却 / 连聊：必回不等窗口', () => {
  let t = T0;
  const cfg = cfgOf({ interjectChance: 0, cooldownSec: 600, maxPerHour: 1, burstMax: 1, quietHours: [11, 13], mustMaxPerHour: 100 });
  const d = mk(cfg, { now: () => t });
  const a = d.check(group('G', { msgId: 'd1', content: '在吗', mentioned: true }));
  assert.equal(a.go, true);
  assert.equal(a.mode, 'must');
  d.noteReplied('G');
  t += 1000;
  const b = d.check(group('G', { msgId: 'd2', content: '再叫一次', mentioned: true }));
  assert.equal(b.go, true, 'direct 不受冷却 / 静默 / 概率影响');
});

test('私聊不受群响应模式 / 群静默时段影响；triggers.private=false 才关', () => {
  const off = cfgOf({ quietHours: [0, 23], guestQuietFrom: '00:00', guestQuietTo: '23:59' }, { responseMode: 'off' });
  assert.equal(mk(off).check(c2c).go, true, '私聊永远走私聊分支');
  const blocked = mk(cfgOf({}, { triggers: { private: false, mention: true, quote: true, name: true, poke: false } })).check(c2c);
  assert.equal(blocked.go, false);
  assert.match(blocked.reason, /私聊已关闭/);
});

test('按会话覆写分层：只影响该群，四键逐一生效', () => {
  const cfg = cfgOf({ interjectChance: 0.5, proactiveEnabled: true }, {
    overrides: {
      G_OFF: { proactiveEnabled: false },
      G_CHANCE: { interjectChance: 0 },
      G_MODE: { responseMode: 'modules' },
      G_ENG: { engagedEnabled: false },
    },
  });
  assert.equal(mk(cfg, { random: () => 0.99 }).check(group('G')).go, false, '全局概率 0.5 不中');
  const off = mk(cfg, { random: () => 0.01 }).check(group('G_OFF'));
  assert.equal(off.go, false);
  assert.equal(off.reason, '主动旁听关闭');
  const chance = mk(cfg, { random: () => 0.01 }).check(group('G_CHANCE'));
  assert.equal(chance.go, false);
  assert.equal(chance.reason, '主动旁听关闭');
  const mode = mk(cfg, { random: () => 0.01 }).check(group('G_MODE'));
  assert.equal(mode.observe, true);
  assert.match(mode.reason, /扩展模块/);
  assert.equal(mk(cfg, { random: () => 0.01 }).check(group('G_NORMAL')).go, true, '没覆写的群照常');
});

test('引用判定只在注入 isOwnMessage 时生效；引用别人不改变普通判定', () => {
  const own = new Set(['m-own']);
  const isOwnMessage = (_c, id) => own.has(id);
  const cfg = cfgOf({ interjectChance: 0, engagedEnabled: false });
  const quoted = mk(cfg, { isOwnMessage }).check(group('G', { content: '这啥', replyTo: 'm-own' }));
  assert.equal(quoted.go, true);
  assert.equal(quoted.mode, 'must');
  const other = mk(cfg, { isOwnMessage }).check(group('G', { content: '这啥', replyTo: 'm-other' }));
  assert.equal(other.go, false);
  const noHook = mk(cfg, { isOwnMessage: null }).check(group('G', { content: '这啥', replyTo: 'm-own' }));
  assert.equal(noHook.go, false, '没注入引用判定就按普通消息');
});

test('唤醒词大小写不敏感子串命中；空词表 = 关', () => {
  const d = mk(cfgOf({ interjectChance: 0 }, { wakeWords: ['米饭', 'Bot'] }), { random: () => 0.99 });
  assert.equal(d.check(group('G', { content: '今晚吃米饭吗', msgId: 'w1' })).mode, 'must');
  assert.equal(d.check(group('G', { content: 'hey bot 在不在', msgId: 'w2' })).mode, 'must');
  const empty = mk(cfgOf({ interjectChance: 0 }, { wakeWords: [] }), { random: () => 0.99 });
  assert.equal(empty.check(group('G', { content: '今晚吃米饭吗' })).go, false);
});

test('决策链：旁听与阻塞分类（observe / blocked / skip / throttled / reply）', () => {
  const d = mk(cfgOf({ interjectChance: 0.22 }), { random: () => 0.99 });
  d.check(group('G', { content: '随便说', msgId: 'a1' }));
  d.check(group('G', { content: '/roll', msgId: 'a2' }));
  d.check(group('G', { content: '问你', atOthers: true, msgId: 'a3' }));
  d.check(group('G', { content: '在', mentioned: true, msgId: 'a4' }));
  const rows = d.recent(4);
  assert.equal(rows[0].decision, 'reply');
  assert.equal(rows[0].tier, 'direct');
  assert.equal(rows[1].decision, 'observe');
  assert.equal(rows[2].decision, 'blocked');
  assert.equal(rows[3].decision, 'throttled');
  const mod = mk(cfgOf({}, { responseMode: 'modules' })).check(group('G', { msgId: 'a5' }));
  assert.equal(mod.observe, true);
});
