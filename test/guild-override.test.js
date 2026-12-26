// 028：按频道覆写（`guild.overrides`）与新 4 键白名单（027 行为在新契约下的延续）。
// 纯函数测试：只调 createDecider / resolvePolicy / loadConfig，不起服务。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDecider, resolvePolicy, DEFAULT_POLICY } from '../src/roost-decide.js';
import { loadConfig } from '../src/config.js';

const T0 = new Date(2026, 0, 1, 12, 0, 0).getTime();
const CH = 'guild:G1';

const group = (chatId = 'G', extra = {}) => ({
  chat: { kind: 'group', chatId },
  sender: { openid: 'U1' },
  msgId: `m-${Math.random()}`,
  content: '随便聊点什么',
  ...extra,
});

const cfgOf = ({ policy = {}, decideOv = {}, guildOv = {} } = {}) => ({
  enabled: true,
  roostHost: {
    decide: {
      _schema: 2,
      policy: { ...DEFAULT_POLICY, ...policy },
      triggers: { private: true, mention: true, quote: true, name: true, poke: false },
      responseMode: 'chat',
      ignoreWords: ['/'],
      wakeWords: [],
      overrides: decideOv,
      merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
    },
  },
  guild: { overrides: guildOv },
});

const mk = (cfg, { now = () => T0, random = () => 0.99 } = {}) =>
  createDecider({ cfg: () => cfg, now, random });

test('T1 频道覆写生效：guild.overrides 的 interjectChance / responseMode 进判定层', () => {
  const cfg = cfgOf({ guildOv: { [CH]: { interjectChance: 0 } } });
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false);
  assert.equal(v.reason, '主动旁听关闭');
  assert.equal(resolvePolicy(cfg, CH).overridden, true);
  const off = cfgOf({ guildOv: { [CH]: { responseMode: 'off' } } });
  const r = mk(off).check(group(CH));
  assert.equal(r.go, false);
  assert.equal(r.observe, true);
});

test('T2 兜底：decide.overrides 里同一频道的覆写仍生效', () => {
  const cfg = cfgOf({ decideOv: { [CH]: { interjectChance: 0 } } });
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false);
  assert.equal(v.reason, '主动旁听关闭');
});

test('T3 优先级：两处同时写 → guild.overrides 优先（两个方向）', () => {
  const a = cfgOf({ decideOv: { [CH]: { interjectChance: 1 } }, guildOv: { [CH]: { interjectChance: 0 } } });
  assert.equal(mk(a, { random: () => 0.01 }).check(group(CH)).go, false, '频道写 0 压过 decide.overrides 的 1');
  const b = cfgOf({ decideOv: { [CH]: { interjectChance: 0 } }, guildOv: { [CH]: { interjectChance: 1 } } });
  assert.equal(mk(b, { random: () => 0.01 }).check(group(CH)).go, true, '频道写 1 压过 decide.overrides 的 0');
});

test('T4 前缀隔离：普通群 G1 不吃 guild.overrides["G1"]', () => {
  const cfg = cfgOf({ guildOv: { G1: { interjectChance: 0 } } });
  const v = mk(cfg, { random: () => 0.01 }).check(group('G1'));
  assert.equal(v.go, true, '不带 guild: 前缀的键不作用于普通群');
  assert.equal(resolvePolicy(cfg, 'G1').overridden, false);
});

test('T5 白名单：频道覆写里的错键 / 原型键被忽略，白名单键照生效', () => {
  const cfg = cfgOf({
    guildOv: {
      [CH]: JSON.parse('{"maxPerHr":1,"__proto__":{"polluted":true},"interjectChance":0.5}'),
    },
  });
  const r = resolvePolicy(cfg, CH);
  assert.equal(r.interjectChance, 0.5, '白名单键生效');
  assert.equal(r.maxPerHr, undefined, '错键不混进判据');
  assert.equal(r.polluted, undefined, '原型键不混进判据');
  assert.equal(r.overridden, true);
});

test('T6 频道覆写 engagedEnabled=false 压过全局 engagedEnabled=null（连聊关）', () => {
  let t = T0;
  const cfg = cfgOf({ policy: { engagedEnabled: null, interjectChance: 1 }, guildOv: { [CH]: { engagedEnabled: false } } });
  const d = mk(cfg, { now: () => t, random: () => 0.1 });
  assert.equal(d.check(group(CH, { mentioned: true, msgId: 'a1' })).go, true);
  d.noteReplied(CH);
  t += 1000;
  const v = d.check(group(CH, { msgId: 'a2' }));
  assert.equal(v.go, false);
  assert.equal(v.reason, '群聊续接关闭或已达连续次数上限');
});

test('附：guild.overrides 被手填成非对象时，decide.overrides 兜底仍然生效', () => {
  const cfg = cfgOf({ decideOv: { [CH]: { interjectChance: 0 } }, guildOv: { [CH]: 'bad' } });
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false);
  assert.equal(v.reason, '主动旁听关闭');
});

test('迁移：旧频道覆写 interruptChance(0–100) / mode 换算，未知键丢弃', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-guild-mig-'));
  const prev = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      roostHost: { decide: { mode: 'ai' } },
      guild: { overrides: { [CH]: { interruptChance: 30, mode: 'mention', responseMode: 'observe', maxPerHour: 7 } } },
    }), 'utf8');
    const cfg = loadConfig();
    assert.deepEqual(cfg.guild.overrides[CH], { interjectChance: 0.3, responseMode: 'off' });
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
  }
});
