// 028：接话判定内核（aurabot V2 形态）——新契约测试。
//
// 覆盖：配置形状 / resolvePolicy 覆写白名单 / 判定顺序回归（ignoreWords 在必回前、
// 连聊在静默时段前、direct 受 mustMaxPerHour 主人豁免、background 只旁听、ignoreAtOthers）/
// 概率链（interjectChance × mood.chatty、冷却、突发、每小时、pending interject 计入）/
// 迁移矩阵（normalizeDecide）/ 决策链结构 / groupDecide 钩子 / 静音与 pace / 期望标记。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULTS, normalizeDecide, loadConfig, saveConfig } from '../src/config.js';
import {
  createDecider, resolvePolicy, responseModeOf, parseAwaitReply, inQuietHours,
  decideGroupReply, DEFAULT_POLICY, OVERRIDE_KEYS, GROUP_RESPONSE_MODES,
} from '../src/roost-decide.js';
import { createExtHookRegistry } from '../src/ext-api-hooks.js';
import { moodChattyOf } from '../src/mood.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const T0 = new Date(2026, 0, 1, 12, 0, 0).getTime();

const decideCfg = (policy = {}, extra = {}) => ({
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

const group = (chatId = 'G', extra = {}) => ({
  chat: { kind: 'group', chatId },
  sender: { openid: 'U1', name: '群友' },
  msgId: `m-${Math.random()}`,
  content: '随便聊点什么',
  ...extra,
});
const c2c = (extra = {}) => ({
  chat: { kind: 'c2c', chatId: 'U1' },
  sender: { openid: 'U1', name: '主人' },
  msgId: 'p-1',
  content: '你好',
  ...extra,
});

const MK_DEFAULTS = {
  now: () => T0,
  random: () => 0.42,
  ownerIds: () => [],
  isOwnMessage: null,
  moodChatty: () => 1,
  isMuted: () => false,
  paceOf: () => undefined,
  wakeWordsOf: () => [],
  groupDecide: null,
  isBotSender: () => false,
};
const mk = (cfg, opts = {}) => createDecider({ cfg: () => cfg, ...MK_DEFAULTS, ...opts });

/* ------------------------------------------------------------------ */
/* 配置契约                                                            */
/* ------------------------------------------------------------------ */

test('DEFAULTS.roostHost.decide：新契约形状与默认值（照搬 V2）', () => {
  const d = DEFAULTS.roostHost.decide;
  assert.equal(d._schema, 2);
  assert.deepEqual(d.policy, {
    proactiveEnabled: true,
    engagedEnabled: null,
    interjectChance: 0.22,
    cooldownSec: 60,
    maxPerHour: 10,
    quietHours: [1, 8],
    engagedMax: 4,
    burstMax: 8,
    burstWindowSec: 120,
    mustMaxPerHour: 100,
    ignoreAtOthers: false,
    guestQuietFrom: null,
    guestQuietTo: null,
  });
  assert.deepEqual(d.triggers, { private: true, mention: true, quote: true, name: true, poke: false });
  assert.equal(d.responseMode, 'chat');
  assert.deepEqual(d.ignoreWords, ['/']);
  assert.deepEqual(d.wakeWords, []);
  assert.deepEqual(d.overrides, {});
  assert.deepEqual(d.merge, { waitSec: 1.5, maxSec: 10, adaptive: true });
  /** 旧键不再存在于 DEFAULTS（旧键读取路径已删） */
  assert.equal(d.mode, undefined);
  assert.equal(d.engagedMaxTurns, undefined);
  assert.equal(d.quietStartHour, undefined);
  assert.equal(DEFAULTS.group.interruptChance, undefined);
  assert.equal(DEFAULTS.group.responseModes, undefined);
  assert.equal(DEFAULTS.group.memberFilter, undefined);
  assert.equal(DEFAULTS.roostHost.merge.waitSec, undefined);
  assert.deepEqual([...OVERRIDE_KEYS], ['proactiveEnabled', 'engagedEnabled', 'interjectChance', 'responseMode']);
  assert.deepEqual([...GROUP_RESPONSE_MODES], ['chat', 'modules', 'off']);
});

test('resolvePolicy：全局 policy + 按会话覆写（只认 4 键；频道 guild 优先）', () => {
  const cfg = {
    roostHost: {
      decide: {
        _schema: 2,
        policy: { ...DEFAULT_POLICY, interjectChance: 0.22 },
        responseMode: 'chat',
        overrides: JSON.parse('{"G1":{"interjectChance":0.5,"responseMode":"modules","maxPerHour":99,"__proto__":{"polluted":true}},"G2":{"proactiveEnabled":false,"engagedEnabled":true}}'),
      },
    },
    guild: { overrides: { 'guild:C1': { interjectChance: 0.1, responseMode: 'off', maxPerHour: 1 } } },
  };
  const a = resolvePolicy(cfg, 'G1');
  assert.equal(a.interjectChance, 0.5);
  assert.equal(a.responseMode, 'modules');
  assert.equal(a.maxPerHour, 10, '白名单外的键不许混进策略');
  assert.equal(a.polluted, undefined, '原型键不许污染');
  assert.equal(a.overridden, true);
  const b = resolvePolicy(cfg, 'G2');
  assert.equal(b.proactiveEnabled, false);
  assert.equal(b.engagedEnabled, true);
  assert.equal(b.interjectChance, 0.22, '未覆写的键沿用全局');
  const c = resolvePolicy(cfg, 'guild:C1');
  assert.equal(c.interjectChance, 0.1, '频道覆写优先');
  assert.equal(c.responseMode, 'off');
  assert.equal(c.maxPerHour, 10, '频道覆写也只认 4 键');
  assert.equal(responseModeOf(cfg, 'G1'), 'modules');
  assert.equal(responseModeOf(cfg, 'OTHER'), 'chat');
});

test('resolvePolicy：普通群不吃 guild.overrides；decide.overrides 可作频道兜底', () => {
  const cfg = {
    roostHost: {
      decide: {
        _schema: 2,
        policy: { ...DEFAULT_POLICY },
        responseMode: 'chat',
        overrides: { G1: { interjectChance: 0.3 }, 'guild:C2': { interjectChance: 0.4 } },
      },
    },
    guild: { overrides: { G1: { interjectChance: 0.9 } } },
  };
  assert.equal(resolvePolicy(cfg, 'G1').interjectChance, 0.3, '普通群只认 decide.overrides');
  assert.equal(resolvePolicy(cfg, 'guild:C2').interjectChance, 0.4, '频道无 guild 覆写时兜底 decide.overrides');
});

/* ------------------------------------------------------------------ */
/* 迁移矩阵                                                            */
/* ------------------------------------------------------------------ */

test('迁移矩阵：旧默认 100 + 23 词/0.25/3/300 → 0.22 + 清空 + _migrated', () => {
  const words = Array.from({ length: 23 }, (_, i) => `词${i}`);
  const out = normalizeDecide(
    { mode: 'ai', cooldownSec: 20, maxRepliesPerMin: 3, maxPerHour: 0, burstMax: 0, burstWindowSec: 120, quietStartHour: 0, quietEndHour: 0, wakeWords: ['小A'], ignoreWords: ['!'], silent: false, guestQuietFrom: '', guestQuietTo: '' },
    { interruptChance: 100, interests: words, minRelevance: 0.25, minRecentMessages: 3, activeWindowSec: 300 },
    {},
    { waitSec: 2, maxSec: 8 },
  );
  assert.equal(out._schema, 2);
  assert.equal(out.policy.interjectChance, 0.22);
  assert.equal(out.policy.proactiveEnabled, true, 'mode=ai → proactiveEnabled true');
  assert.equal(out.policy.cooldownSec, 20);
  assert.equal(out.policy.maxPerHour, 0);
  assert.equal(out.policy.burstMax, 0);
  assert.equal(out.policy.engagedMax, 4, '缺 engagedMaxTurns 用 V2 默认 4');
  assert.deepEqual(out.policy.quietHours, [1, 8], '旧 0/0 = 关 → 回落 V2 默认 [1,8]（行为变化）');
  assert.equal(out.policy.guestQuietFrom, null);
  assert.equal(out.policy.guestQuietTo, null);
  assert.deepEqual(out.wakeWords, ['小A'], 'wakeWords 不丢');
  assert.deepEqual(out.ignoreWords, ['!'], 'ignoreWords 不丢');
  assert.deepEqual(out.merge, { waitSec: 2, maxSec: 8, adaptive: true });
  assert.ok(out._migrated?.at, '迁移过要写 _migrated.at');
  assert.deepEqual(out._migrated.cleared, ['interests', 'minRelevance', 'minRecentMessages', 'activeWindowSec']);
  assert.equal(out.mode, undefined, '旧 mode 不再输出');
  assert.equal(out.maxRepliesPerMin, undefined);
  assert.equal(out.shortAskMustReply, undefined);
  assert.equal(out.replyToMe, undefined);
});

test('迁移矩阵：用户显式 35 → 0.35；旧静默时段不同 → 保留；silent:true → off', () => {
  const a = normalizeDecide({ mode: 'window', silent: false }, { interruptChance: 35 }, {}, {});
  assert.equal(a.policy.interjectChance, 0.35);
  assert.equal(a.policy.proactiveEnabled, true, 'window → true');
  assert.equal(a.responseMode, 'chat');
  const b = normalizeDecide({ mode: 'engaged', quietStartHour: 22, quietEndHour: 7 }, { interruptChance: 0 }, {}, {});
  assert.equal(b.policy.interjectChance, 0);
  assert.deepEqual(b.policy.quietHours, [22, 7]);
  assert.equal(b.policy.proactiveEnabled, true, 'engaged → true');
  const c = normalizeDecide({ silent: true }, {}, {}, {});
  assert.equal(c.responseMode, 'off');
});

test('迁移矩阵：mode 全枚举映射（mention→false，其余→true，未识别按 ai）', () => {
  const cases = { ai: true, window: true, engaged: true, mention: false, unknown_mode: true };
  for (const [mode, expected] of Object.entries(cases)) {
    assert.equal(normalizeDecide({ mode }, {}, {}, {}).policy.proactiveEnabled, expected, `mode=${mode}`);
  }
});

test('迁移矩阵：旧 group.overrides / responseModes 换算，observe→off，未知键丢弃', () => {
  const out = normalizeDecide({ mode: 'ai' }, {
    overrides: {
      G1: { interruptChance: 30, mode: 'mention', responseMode: 'observe', proactiveEnabled: false, engagedEnabled: true, maxPerHour: 7, quietStartHour: 1 },
      G2: { interruptChance: 100, replyToMe: true },
    },
    responseModes: { G3: 'observe', G4: 'off', G5: 'chat', G6: 'bogus' },
  }, {}, {});
  assert.deepEqual(out.overrides.G1, {
    interjectChance: 0.3, responseMode: 'off', proactiveEnabled: false, engagedEnabled: true,
  });
  assert.deepEqual(out.overrides.G2, { interjectChance: 1 }, '未知旧键全丢');
  assert.deepEqual(out.overrides.G3, { responseMode: 'off' }, '旧 observe 一律映射到 off');
  assert.deepEqual(out.overrides.G4, { responseMode: 'off' });
  assert.deepEqual(out.overrides.G5, { responseMode: 'chat' });
  assert.equal(out.overrides.G6, undefined);
});

test('迁移矩阵：已 _schema:2 不二次迁移；非法值收窄；缺省补齐', () => {
  const out = normalizeDecide({
    _schema: 2,
    policy: { interjectChance: 0.5, quietHours: [2, 5], guestQuietFrom: '22:00', guestQuietTo: '22:00', cooldownSec: -5 },
    responseMode: 'bogus',
    overrides: { G1: { interjectChance: 3, responseMode: 'off', maxPerHour: 99 }, G2: { mode: 'mention' } },
  }, { interruptChance: 10, interests: ['旧词'] }, {}, { waitSec: 0.1, maxSec: 0.2 });
  assert.equal(out.policy.interjectChance, 0.5, '已迁移配置原样保留');
  assert.deepEqual(out.policy.quietHours, [2, 5]);
  assert.equal(out.policy.guestQuietFrom, null, '起止相同 = 关');
  assert.equal(out.policy.cooldownSec, 0, '负数夹到 0');
  assert.equal(out.responseMode, 'chat', '非法响应模式回落 chat');
  assert.deepEqual(out.overrides, { G1: { interjectChance: 1, responseMode: 'off' } }, '覆写收窄到白名单、非法条目丢弃');
  assert.equal(out._migrated, undefined, '已 _schema:2 不写 _migrated');
  assert.equal(out.ignoreWords[0], '/');
});

test('迁移落盘：loadConfig/saveConfig 保留 _migrated、清掉旧键；新装无 _migrated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-decide-mig-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    const fresh = loadConfig();
    assert.equal(fresh.roostHost.decide._schema, 2);
    assert.equal(fresh.roostHost.decide._migrated, undefined);
    assert.equal(fresh.roostHost.decide.policy.interjectChance, 0.22);

    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      roostHost: {
        decide: { mode: 'mention', cooldownSec: 20, maxRepliesPerMin: 3, quietStartHour: 22, quietEndHour: 7, wakeWords: ['饭'] },
        merge: { waitSec: 2, maxSec: 8, groupWaitSec: 5, groupMaxSec: 15, checkCompleteness: true, steerInGroup: true },
      },
      group: { interruptChance: 100, interests: ['a'], minRelevance: 0.25, minRecentMessages: 3, activeWindowSec: 300, briefMaxItems: 12 },
    }), 'utf8');
    const cfg = loadConfig();
    assert.equal(cfg.roostHost.decide.policy.proactiveEnabled, false, 'mention → false');
    assert.equal(cfg.roostHost.decide.policy.interjectChance, 0.22);
    assert.deepEqual(cfg.roostHost.decide.policy.quietHours, [22, 7]);
    assert.deepEqual(cfg.roostHost.decide.wakeWords, ['饭']);
    assert.deepEqual(cfg.roostHost.decide.merge, { waitSec: 2, maxSec: 8, adaptive: true });
    assert.ok(cfg.roostHost.decide._migrated.at);
    assert.equal(cfg.group.briefMaxItems, 12);
    assert.equal(cfg.group.interruptChance, undefined, '旧 group 键不再留在内存配置');
    assert.equal(cfg.roostHost.merge.waitSec, undefined, '旧 merge 窗口键不再留在内存配置');
    assert.equal(cfg.roostHost.merge.steerInGroup, true, 'steerInGroup 仍保留');

    const saved = saveConfig(cfg);
    assert.ok(saved.roostHost.decide._migrated.at, 'saveConfig 后 _migrated 不被 pruneTo 裁掉');
    const again = loadConfig();
    assert.equal(again.roostHost.decide._migrated.at, saved.roostHost.decide._migrated.at, '再次载入不二次迁移（时间不变）');
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
  }
});

/* ------------------------------------------------------------------ */
/* 判定顺序回归                                                        */
/* ------------------------------------------------------------------ */

test('总开关：关着时私聊和群消息都不接（含字符串 "false"）', () => {
  for (const enabled of [false, 'false']) {
    const d = mk({ ...decideCfg(), enabled });
    for (const evt of [c2c(), group()]) {
      const v = d.check(evt);
      assert.equal(v.go, false);
      assert.match(v.reason, /总开关/);
    }
  }
});

test('私聊：默认接（force/must）；triggers.private=false 不接', () => {
  const ok = mk(decideCfg()).check(c2c());
  assert.equal(ok.go, true);
  assert.equal(ok.force, true);
  assert.equal(ok.reason, '私聊');
  assert.equal(ok.kind, 'direct');
  const off = mk(decideCfg({}, { triggers: { private: false, mention: true, quote: true, name: true, poke: false } })).check(c2c());
  assert.equal(off.go, false);
  assert.match(off.reason, /私聊已关闭/);
});

test('ignoreWords 在必回之前：命中前缀即使 @ 也不接', () => {
  const d = mk(decideCfg({}, { ignoreWords: ['/', '!'] }));
  const v = d.check(group('G', { content: '/roll', mentioned: true }));
  assert.equal(v.go, false);
  assert.match(v.reason, /像是别的插件的指令/);
  const v2 = d.check(group('G', { content: '!help', mentioned: true }));
  assert.equal(v2.go, false);
  const ok = d.check(group('G', { content: '正常说话', mentioned: true }));
  assert.equal(ok.go, true);
});

test('响应模式：off / modules 都不接且 observe:true（旁听记录保留）；私聊不受影响', () => {
  const off = mk(decideCfg({}, { responseMode: 'off' })).check(group());
  assert.equal(off.go, false);
  assert.equal(off.observe, true);
  assert.match(off.reason, /不接话/);
  const mod = mk(decideCfg({}, { responseMode: 'modules' })).check(group());
  assert.equal(mod.go, false);
  assert.equal(mod.observe, true);
  assert.match(mod.reason, /扩展模块/);
  assert.equal(mk(decideCfg({}, { responseMode: 'off' })).check(c2c()).go, true);
});

test('触发：@ / 引用 / 唤醒词与各自开关', () => {
  const d = mk(decideCfg());
  const at = d.check(group('G', { content: '你看这个', mentioned: true }));
  assert.equal(at.go, true);
  assert.equal(at.force, true);
  assert.equal(at.mode, 'must');
  assert.equal(at.kind, 'direct');
  assert.equal(at.tier, 'direct');
  assert.equal(at.reason, '被直接叫到');

  const offMention = mk(decideCfg({}, { triggers: { private: true, mention: false, quote: true, name: true, poke: false } }))
    .check(group('G', { mentioned: true }));
  assert.equal(offMention.go, false);
  assert.match(offMention.reason, /被 @.*触发已关闭/);

  const own = new Set(['m-own']);
  const isOwnMessage = (_c, id) => own.has(String(id));
  const quote = mk(decideCfg(), { isOwnMessage }).check(group('G', { content: '这句怎么样', replyTo: 'm-own' }));
  assert.equal(quote.go, true);
  assert.equal(quote.force, true);
  assert.equal(quote.mode, 'must');
  const quoteOff = mk(decideCfg({}, { triggers: { private: true, mention: true, quote: false, name: true, poke: false } }), { isOwnMessage })
    .check(group('G', { content: '这句怎么样', replyTo: 'm-own' }));
  assert.equal(quoteOff.go, false);
  assert.match(quoteOff.reason, /引用.*触发已关闭/);
  /** 引用别人：不按引用判，普通消息按概率（random 0.99 不中） */
  const quoteOther = mk(decideCfg(), { isOwnMessage, random: () => 0.99 })
    .check(group('G', { content: '这句怎么样', replyTo: 'm-999' }));
  assert.equal(quoteOther.go, false);

  const wake = mk(decideCfg({}, { wakeWords: ['米饭'] })).check(group('G', { content: '今晚吃米饭吗' }));
  assert.equal(wake.go, true);
  assert.equal(wake.force, true);
  const wakeOff = mk(decideCfg({}, { wakeWords: ['米饭'], triggers: { private: true, mention: true, quote: true, name: false, poke: false } }))
    .check(group('G', { content: '今晚吃米饭吗' }));
  assert.equal(wakeOff.go, false);
  assert.match(wakeOff.reason, /唤醒词.*触发已关闭/);

  /** 人格卡唤醒词优先于 decide.wakeWords */
  const personaFirst = mk(decideCfg({}, { wakeWords: ['饭'] }), { wakeWordsOf: () => ['米饭'], random: () => 0.99 });
  assert.equal(personaFirst.check(group('G', { content: '米饭好了' })).go, true, '人格词命中');
  const personaOnly = mk(decideCfg({}, { wakeWords: ['饭'] }), { wakeWordsOf: () => ['米饭'], random: () => 0.99 });
  assert.equal(personaOnly.check(group('G', { content: '饭好了' })).go, false, '人格词非空时不回落到全局词');
  const fallback = mk(decideCfg({}, { wakeWords: ['饭'] }), { wakeWordsOf: () => [], random: () => 0.99 });
  assert.equal(fallback.check(group('G', { content: '饭好了' })).go, true, '人格没写词回落到全局');
});

test('戳一戳：triggers.poke 默认关；打开后 20s 去抖', () => {
  let t = T0;
  const d0 = mk(decideCfg(), { now: () => t });
  const off = d0.check({ chat: { kind: 'group', chatId: 'G' }, sender: { openid: 'U1' }, trigger: 'poke', msgId: 'pk1' });
  assert.equal(off.go, false);
  assert.match(off.reason, /戳一戳触发已关闭/);
  const d = mk(decideCfg({}, { triggers: { private: true, mention: true, quote: true, name: true, poke: true } }), { now: () => t });
  const a = d.check({ chat: { kind: 'group', chatId: 'G' }, sender: { openid: 'U1' }, trigger: 'poke', msgId: 'pk2' });
  assert.equal(a.go, true);
  assert.equal(a.mode, 'must');
  assert.equal(a.kind, 'direct');
  t += 10_000;
  const b = d.check({ chat: { kind: 'group', chatId: 'G' }, sender: { openid: 'U2' }, trigger: 'poke', msgId: 'pk3' });
  assert.equal(b.go, false);
  assert.match(b.reason, /戳一戳太频繁/);
  t += 11_000;
  const c = d.check({ chat: { kind: 'group', chatId: 'G' }, sender: { openid: 'U2' }, trigger: 'poke', msgId: 'pk4' });
  assert.equal(c.go, true);
});

test('ignoreAtOthers：@ 了别人时忽略名字唤醒；未 @ 别人时名字唤醒照常', () => {
  const base = { content: '米饭好香', atOthers: true, mentioned: false };
  const ignored = mk(decideCfg({ ignoreAtOthers: true }, { wakeWords: ['米饭'] })).check(group('G', base));
  assert.equal(ignored.go, false);
  assert.equal(ignored.observe, true, '有明确其他收件人 → background 只旁听');
  const notIgnored = mk(decideCfg({ ignoreAtOthers: false }, { wakeWords: ['米饭'] })).check(group('G', base));
  assert.equal(notIgnored.go, true);
  assert.equal(notIgnored.mode, 'must');
});

test('background：群友 @ 别人 / 明确其他收件人 → 不接，仅旁听', () => {
  const v = mk(decideCfg()).check(group('G', { content: '问你个事', atOthers: true }));
  assert.equal(v.go, false);
  assert.equal(v.observe, true);
  assert.equal(v.kind, 'background');
  assert.match(v.reason, /其他收件人/);
});

test('direct 受 mustMaxPerHour 限制，主人豁免', () => {
  let t = T0;
  const cfg = decideCfg({ mustMaxPerHour: 1 });
  const d = mk(cfg, { now: () => t, ownerIds: () => ['OWNER'] });
  const first = d.check(group('G', { sender: { openid: 'U1' }, mentioned: true, content: '一' }));
  assert.equal(first.go, true);
  d.noteReplied('G');
  t += 1000;
  const second = d.check(group('G', { sender: { openid: 'U1' }, mentioned: true, content: '二' }));
  assert.equal(second.go, false);
  assert.match(second.reason, /本小时被叫次数已达上限/);
  assert.equal(second.tier, 'direct');
  t += 1000;
  const owner = d.check(group('G', { sender: { openid: 'OWNER' }, mentioned: true, content: '三' }));
  assert.equal(owner.go, true, '主人豁免 mustMaxPerHour');
});

test('连聊（continuing）在静默时段之前：静默时段内仍接', () => {
  let t = T0; // 本地时间 12:00
  const cfg = decideCfg({
    interjectChance: 1,
    quietHours: [11, 13],
    engagedEnabled: true,
    engagedMax: 4,
    cooldownSec: 0,
    maxPerHour: 100,
    burstMax: 100,
  });
  const d = mk(cfg, { now: () => t, random: () => 0.1 });
  const first = d.check(group('G', { msgId: 'm1', content: '第一句', mentioned: true }));
  assert.equal(first.go, true, '第一条被直接叫到（direct 在静默时段之前）');
  t += 1000;
  const second = d.check(group('G', { msgId: 'm2', content: '第二句' }));
  assert.equal(second.go, true, '同场景续接在静默时段内不被拦');
  assert.equal(second.mode, 'engaged');
  assert.notEqual(second.reason, '静默时段');
  /** 对照：普通消息在静默时段被拦 */
  const other = mk(decideCfg({ interjectChance: 1, quietHours: [11, 13], cooldownSec: 0, maxPerHour: 100, burstMax: 100 }), { now: () => T0, random: () => 0.1 })
    .check(group('G2', { msgId: 'm3', content: '普通一句' }));
  assert.equal(other.go, false);
  assert.equal(other.reason, '静默时段');
});

test('对外静默窗口：非主人被拦，主人豁免', () => {
  const cfg = decideCfg({ guestQuietFrom: '11:00', guestQuietTo: '13:00' });
  const d = mk(cfg, { ownerIds: () => ['OWNER'] });
  const blocked = d.check(group('G', { sender: { openid: 'U1' }, mentioned: true, content: '在吗' }));
  assert.equal(blocked.go, false);
  assert.equal(blocked.reason, '对外静默窗口');
  const owner = d.check(group('G', { sender: { openid: 'OWNER' }, mentioned: true, content: '在吗' }));
  assert.equal(owner.go, true);
});

/* ------------------------------------------------------------------ */
/* 概率链                                                              */
/* ------------------------------------------------------------------ */

test('概率：interjectChance × mood.chatty（0.4–1.5），输出 chance 为实际抽签值', () => {
  const hit = mk(decideCfg({ interjectChance: 0.22 }), { random: () => 0.10, moodChatty: () => 0.5 })
    .check(group('G', { content: '普通一句' }));
  assert.equal(hit.go, true);
  assert.ok(Math.abs(hit.chance - 0.11) < 1e-9, `期望 0.11，实际 ${hit.chance}`);
  const miss = mk(decideCfg({ interjectChance: 0.22 }), { random: () => 0.12, moodChatty: () => 0.5 })
    .check(group('G', { content: '普通一句' }));
  assert.equal(miss.go, false);
  assert.equal(miss.reason, '本次旁听');
  const cap = mk(decideCfg({ interjectChance: 0.9 }), { random: () => 0.99, moodChatty: () => 1.5 })
    .check(group('G', { content: '普通一句' }));
  assert.equal(cap.chance, 1, '乘积封顶 1');
});

test('概率链：冷却 / 突发 / 每小时上限依次生效', () => {
  let t = T0;
  const cooldown = mk(decideCfg({ interjectChance: 1, cooldownSec: 60, maxPerHour: 10, burstMax: 100 }), { now: () => t, random: () => 0.1 });
  assert.equal(cooldown.check(group('G', { sender: { openid: 'U1' }, msgId: 'a1' })).go, true);
  cooldown.noteReplied('G');
  t += 10_000;
  const cool = cooldown.check(group('G', { sender: { openid: 'U2' }, msgId: 'a2' }));
  assert.equal(cool.go, false);
  assert.equal(cool.reason, '旁听预算或间隔');
  t += 51_000;
  assert.equal(cooldown.check(group('G', { sender: { openid: 'U2' }, msgId: 'a3' })).go, true, '冷却过后恢复');

  t = T0;
  const burst = mk(decideCfg({ interjectChance: 1, cooldownSec: 0, burstMax: 1, burstWindowSec: 120, maxPerHour: 100 }), { now: () => t, random: () => 0.1 });
  assert.equal(burst.check(group('G', { sender: { openid: 'U1' }, msgId: 'b1' })).go, true);
  burst.noteReplied('G');
  t += 1000;
  const hitBurst = burst.check(group('G', { sender: { openid: 'U2' }, msgId: 'b2' }));
  assert.equal(hitBurst.go, false);
  assert.equal(hitBurst.reason, '短时间发言已达上限');
  t += 121_000;
  assert.equal(burst.check(group('G', { sender: { openid: 'U2' }, msgId: 'b3' })).go, true, '突发窗口过后恢复');

  t = T0;
  const hour = mk(decideCfg({ interjectChance: 1, cooldownSec: 0, burstMax: 100, maxPerHour: 1 }), { now: () => t, random: () => 0.1 });
  assert.equal(hour.check(group('G', { sender: { openid: 'U1' }, msgId: 'c1' })).go, true);
  hour.noteReplied('G');
  t += 1000;
  const hitHour = hour.check(group('G', { sender: { openid: 'U2' }, msgId: 'c2' }));
  assert.equal(hitHour.go, false);
  assert.equal(hitHour.reason, '旁听预算或间隔');
  t += 3_600_001;
  assert.equal(hour.check(group('G', { sender: { openid: 'U2' }, msgId: 'c3' })).go, true, '一小时额度恢复');
});

test('pending interject 计入冷却与每小时配额（攒批期间不超发）', () => {
  let t = T0;
  const d = mk(decideCfg({ interjectChance: 1, cooldownSec: 0, burstMax: 100, maxPerHour: 1 }), { now: () => t, random: () => 0.1 });
  const first = d.check(group('G', { sender: { openid: 'U1' }, msgId: 'p1' }));
  assert.equal(first.go, true);
  /** 还没 noteReplied（仍在攒批），pending interject 已计入配额：新场景的普通消息被拦 */
  t += 1000;
  d.scenes.clear('G');
  const second = d.check(group('G', { sender: { openid: 'U2' }, msgId: 'p2' }));
  assert.equal(second.go, false);
  assert.equal(second.reason, '旁听预算或间隔');
  assert.equal(d.snapshot().G.pending.filter((p) => p.mode === 'interject').length, 1, 'pending interject 仍在排队');
});

test('engagedMax：连聊到上限后停', () => {
  let t = T0;
  const cfg = decideCfg({ interjectChance: 1, engagedEnabled: true, engagedMax: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100 });
  const d = mk(cfg, { now: () => t, random: () => 0.1 });
  assert.equal(d.check(group('G', { sender: { openid: 'U1' }, msgId: 'e1' })).go, true);
  d.noteReplied('G');
  t += 1000;
  const second = d.check(group('G', { sender: { openid: 'U1' }, msgId: 'e2' }));
  assert.equal(second.go, true, '第一条连聊');
  assert.equal(second.mode, 'engaged');
  d.noteReplied('G');
  t += 1000;
  const third = d.check(group('G', { sender: { openid: 'U1' }, msgId: 'e3' }));
  assert.equal(third.go, false);
  assert.match(third.reason, /连续次数上限/);
});

test('botSender 普通发言降权 0.1', () => {
  const d = mk(decideCfg({ interjectChance: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100 }), { random: () => 0.5, isBotSender: () => true });
  const v = d.check(group('G', { sender: { openid: 'BOT' }, content: '机器人说话' }));
  assert.equal(v.go, false);
  assert.equal(v.reason, '机器人普通发言降权');
});

/* ------------------------------------------------------------------ */
/* 静音 / pace / 钩子 / 决策链 / 期望标记                              */
/* ------------------------------------------------------------------ */

test('时长静音：isMuted 为真时不接（静音中）', () => {
  const v = mk(decideCfg(), { isMuted: () => true }).check(group('G', { mentioned: true }));
  assert.equal(v.go, false);
  assert.equal(v.reason, '静音中');
});

test('pace：quiet 关掉主动与连聊；chatty 提高插话概率到 0.4', () => {
  const quiet = mk(decideCfg({ interjectChance: 1 }), { paceOf: () => 'quiet', random: () => 0.01 })
    .check(group('G', { content: '普通一句' }));
  assert.equal(quiet.go, false);
  assert.equal(quiet.reason, '主动旁听关闭');
  assert.equal(quiet.chance, 0);
  const chatty = mk(decideCfg({ interjectChance: 0.22 }), { paceOf: () => 'chatty', random: () => 0.35 })
    .check(group('G', { content: '普通一句' }));
  assert.equal(chatty.chance, 0.4);
  assert.equal(chatty.go, true);
});

test('hooks.groupDecide：veto / 改写 / 异常与 Promise fail-open', () => {
  const veto = mk(decideCfg(), { groupDecide: () => ({ reply: false, reason: '钩子拦了' }) })
    .check(group('G', { mentioned: true }));
  assert.equal(veto.go, false);
  assert.equal(veto.reason, '钩子拦了');

  const rewrite = mk(decideCfg({ interjectChance: 1 }), {
    random: () => 0.99,
    groupDecide: (decision, info) => {
      assert.equal(info.chatId, 'G');
      assert.ok(info.policy);
      assert.ok(info.scene);
      return { reply: true, mode: 'must', reason: '钩子放行' };
    },
  }).check(group('G', { content: '普通一句' }));
  assert.equal(rewrite.go, true);
  assert.equal(rewrite.force, true);
  assert.equal(rewrite.mode, 'must');
  assert.equal(rewrite.reason, '钩子放行');

  const boom = mk(decideCfg(), { groupDecide: () => { throw new Error('坏了'); } })
    .check(group('G', { mentioned: true }));
  assert.equal(boom.go, true, '异常 fail-open 保持原判定');

  const asyncHook = mk(decideCfg(), { groupDecide: () => Promise.resolve({ reply: false }) })
    .check(group('G', { mentioned: true }));
  assert.equal(asyncHook.go, true, '同步链不等待 Promise，保持原判定');
});

test('扩展钩子注册表：注册/注销 + 超时丢弃改写 + 异常保持原判定', () => {
  const logs = [];
  const reg = createExtHookRegistry({ log: (m) => logs.push(m), timeoutMs: 5 });
  assert.equal(reg.register('unknown/hook', () => {}).ok, false);
  assert.equal(reg.register('group/decide', () => ({ reply: false, reason: '改' })).ok, true);
  const r1 = reg.runGroupDecide({ reply: true, mode: 'must', reason: '原' }, { chatId: 'G' });
  assert.equal(r1.reply, false);
  assert.equal(r1.reason, '改');

  reg.clear();
  reg.register('group/decide', () => { const until = Date.now() + 20; while (Date.now() < until) {} return { reply: false, reason: '慢' }; });
  const r2 = reg.runGroupDecide({ reply: true, mode: 'must', reason: '原' }, { chatId: 'G' });
  assert.equal(r2.reply, true, '超时丢弃改写');
  assert.ok(logs.some((m) => m.includes('超时')));

  reg.clear();
  reg.register('group/decide', () => { throw new Error('炸'); });
  const r3 = reg.runGroupDecide({ reply: true, mode: 'must', reason: '原' }, { chatId: 'G' });
  assert.equal(r3.reply, true);
  assert.ok(logs.some((m) => m.includes('保持原判定')));
});

test('决策链 recent()：结构齐全、新在前、上限 40', () => {
  const d = mk(decideCfg(), { random: () => 0.99 });
  d.check(group('G', { content: '/roll', msgId: 'r1' }));
  d.check(group('G', { content: '你看', mentioned: true, msgId: 'r2' }));
  assert.ok(d.recent(2).some((x) => x.reason.includes('像是别的插件的指令') && x.decision === 'blocked'));
  for (let i = 0; i < 50; i += 1) {
    d.check(group('G', { content: `第 ${i} 句`, msgId: `x${i}` }));
    d.noteReplied('G');
  }
  const r = d.recent(2);
  assert.equal(r.length, 2);
  for (const row of r) {
    assert.ok(row.at > 0);
    assert.equal(row.chatId, 'G');
    assert.ok(typeof row.kind === 'string' && row.kind.length > 0);
    assert.ok(['direct', 'continue', 'interject'].includes(row.tier), `tier=${row.tier}`);
    assert.ok(['reply', 'skip', 'observe', 'blocked', 'throttled'].includes(row.decision));
    assert.ok(typeof row.reason === 'string' && row.reason.length > 0);
    assert.equal(typeof row.chance, 'number');
  }
  assert.equal(d.recent().length, 20, '默认最近 20 条');
  assert.equal(d.recent(40).length, 40, '环形上限 40');
  assert.equal(d.recent(100).length, 40);
  const all = d.recent(40);
  assert.equal(all[0].decision, 'throttled');
});

test('parseAwaitReply：解析结尾 <await-reply user kind>，参与者校验', () => {
  assert.deepEqual(
    parseAwaitReply('好的<await-reply user="u1" kind="image"/>', ['u1']),
    { uid: 'u1', kind: 'image' },
  );
  assert.deepEqual(
    parseAwaitReply('<message>hi</message>\n<await-reply user="u1" kind="message"/>', ['u1']),
    { uid: 'u1', kind: 'message' },
  );
  assert.equal(parseAwaitReply('好的<await-reply user="u2" kind="image"/>', ['u1']), undefined, '非参与者不认');
  assert.equal(parseAwaitReply('好的<await-reply user="u1" kind="voice"/>', ['u1']), undefined, '非法 kind 不认');
  assert.equal(parseAwaitReply('普通回复', ['u1']), undefined);
});

test('纯函数：inQuietHours 支持数组/策略对象与跨夜', () => {
  assert.equal(inQuietHours([0, 0], 3), false, '起止相同 = 关');
  assert.equal(inQuietHours([22, 7], 23), true);
  assert.equal(inQuietHours([22, 7], 3), true);
  assert.equal(inQuietHours([22, 7], 12), false);
  assert.equal(inQuietHours([22, 7], 7), false, '右端不含');
  assert.equal(inQuietHours({ quietHours: [1, 8] }, 1), true);
});

test('纯函数：decideGroupReply 顺序（continuing 先于静默时段）', () => {
  const scene = { kind: 'continue', reason: '接续', sceneId: 's1', candidates: [], waitMs: 0, duplicate: false };
  const pol = { ...DEFAULT_POLICY, quietHours: [11, 13], engagedEnabled: true, engagedMax: 4 };
  const continuing = decideGroupReply({
    policy: pol, scene, continuing: true, now: T0, hour: 12, fromOwner: false, engagedRun: 0,
    joined: false, rand: () => 0.99, interjectTimes: [], botReplyTimes: [], mustTimes: [],
  });
  assert.equal(continuing.reply, true);
  assert.equal(continuing.mode, 'engaged');
  const notContinuing = decideGroupReply({
    policy: pol, scene, continuing: false, now: T0, hour: 12, fromOwner: false, engagedRun: 0,
    joined: false, rand: () => 0.99, interjectTimes: [], botReplyTimes: [], mustTimes: [],
  });
  assert.equal(notContinuing.reply, false);
  assert.equal(notContinuing.reason, '静默时段');
});

test('moodChattyOf：0.4–1.5 五档；无状态 1.0', () => {
  assert.equal(moodChattyOf(null), 1.0);
  assert.equal(moodChattyOf(undefined), 1.0);
  assert.equal(moodChattyOf({ valence: 1, energy: 1, sociability: 1 }), 1.5);
  assert.equal(moodChattyOf({ valence: 0.6, energy: 0.7, sociability: 0.7 }), 1.2);
  assert.equal(moodChattyOf({ valence: 0, energy: 0.5, sociability: 0.5 }), 1.0);
  assert.equal(moodChattyOf({ valence: -0.2, energy: 0.5, sociability: 0.5 }), 0.6);
  assert.equal(moodChattyOf({ valence: -1, energy: 0, sociability: 0 }), 0.4);
});
