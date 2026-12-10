// 027：让「按频道覆写」真正生效（`guild.overrides` 进判定层）。
//
// 背景（026 报告 §4.5）：频道页一直在写 `guild.overrides['guild:<guildId>']`，
// 配置段也声明了，但判定层只读 `group.overrides` —— **读方 0 处**，存得下去、
// 从不生效。本单让它生效，且不改用户配置（两份数据不合并）。
//
// 纯函数测试：只调 `createDecider` / `resolveGroupPolicy`，不起服务、不碰磁盘。
// 用例编号与 `handoff/027-guild-override/task.md` §四 一一对应，改动时别改号。
//
// **T2 / T4 是守门用例**：它们在改之前就是绿的（兜底路径与普通群不受影响），
// 改完必须仍然绿。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDecider, resolveGroupPolicy } from '../src/roost-decide.js';

const T0 = 1_700_000_000_000;

/** 频道会话：框架与频道页用的是同一个键 `guild:<guildId>` */
const CH = 'guild:G1';

const group = (chatId = 'G', extra = {}) => ({
  chat: { kind: 'group', chatId }, content: '随便聊点什么', ...extra,
});

/**
 * 造一个 decider。`cfg` 是 `{ roostHost: { decide }, group, guild }` 整份现读配置；
 * `now` 用可变闭包推进冷却 / 连聊窗口。
 */
const mk = (cfg, { now = () => T0, random = () => 0.99 } = {}) =>
  createDecider({ cfg: () => cfg, now, random });

/* ------------------------------------------------------------------ */
/* T1 频道覆写真的被读了（修前：整份 `guild.overrides` 没人读）          */
/* ------------------------------------------------------------------ */

test('T1 频道：只写 guild.overrides[mode:mention] → 没 @ 就不接', () => {
  const cfg = {
    roostHost: { decide: { mode: 'ai' } },
    group: {},
    guild: { overrides: { [CH]: { mode: 'mention' } } },
  };
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false, '频道覆写写了「只在被 @ 时回」，这句没 @ 就不该接');
  assert.match(v.reason, /只在被 @ 时回复/);
  /** 修前这里读的是 `group.overrides`（空）→ 落回 ai → 概率 100 → 接 */
  assert.equal(
    resolveGroupPolicy(cfg, CH).overridden, true,
    'overridden 要认频道覆写——面板「已覆写 N 项」靠它',
  );
});

/* ------------------------------------------------------------------ */
/* T2 兜底：手写进 group.overrides 的同一份键仍然生效（守门，修前绿）    */
/* ------------------------------------------------------------------ */

test('T2 兜底：同一份覆写手写进 group.overrides 仍然生效', () => {
  const cfg = {
    roostHost: { decide: { mode: 'ai' } },
    group: { overrides: { [CH]: { mode: 'mention' } } },
    guild: {},
  };
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false, '群覆写的兜底路径一个字都不许变');
  assert.match(v.reason, /只在被 @ 时回复/);
});

/* ------------------------------------------------------------------ */
/* T3 优先级：两处都写、内容不同 → 以频道覆写为准                       */
/* ------------------------------------------------------------------ */

test('T3 优先级：两处同时写 → guild 优先（两个方向都要对）', () => {
  /** 频道说「只在被 @ 时回」，群覆写说「每条都看」→ 听频道的 */
  const a = mk({
    roostHost: { decide: {} },
    group: { overrides: { [CH]: { mode: 'ai' } } },
    guild: { overrides: { [CH]: { mode: 'mention' } } },
  }).check(group(CH));
  assert.equal(a.go, false, '频道优先：频道写 mention 就不该按群覆写的 ai 接');

  /** 反向：频道说「每条都看」、群覆写说 mention → 也听频道的 */
  const b = mk({
    roostHost: { decide: {} },
    group: { overrides: { [CH]: { mode: 'mention' } } },
    guild: { overrides: { [CH]: { mode: 'ai' } } },
  }).check(group(CH));
  assert.equal(b.go, true, '频道优先：频道写 ai 就该按概率接');
  assert.equal(b.reason, '交给模型判断');
});

/* ------------------------------------------------------------------ */
/* T4 前缀隔离：普通群的 chatId 不吃频道覆写（守门，修前绿）             */
/* ------------------------------------------------------------------ */

test('T4 前缀隔离：普通群 G1 不受 guild.overrides["G1"] 影响', () => {
  const cfg = {
    roostHost: { decide: { mode: 'ai' } },
    group: {},
    /** 手滑写了个不带前缀的键：不许当频道覆写用，也不许影响普通群 */
    guild: { overrides: { G1: { mode: 'mention' } } },
  };
  const v = mk(cfg).check(group('G1'));
  assert.equal(v.go, true, '前缀不是 guild: 就只认 group 层，不受频道覆写影响');
  assert.equal(v.reason, '交给模型判断');
});

/* ------------------------------------------------------------------ */
/* T5 白名单：频道覆写「读了」但只认 OVERRIDE_KEYS                      */
/* ------------------------------------------------------------------ */

test('T5 白名单：频道覆写里的错键 / 原型键被忽略，白名单键照生效', () => {
  /** 用 JSON.parse 造自有的 `__proto__` 键（对象字面量里它会被当成原型设置） */
  const cfg = {
    roostHost: { decide: {} },
    group: {},
    guild: {
      overrides: {
        [CH]: JSON.parse('{"maxPerHr":1,"__proto__":{"polluted":true},"mode":"mention"}'),
      },
    },
  };
  const r = resolveGroupPolicy(cfg, CH);
  assert.equal(r.decide.mode, 'mention', '白名单键要生效');
  assert.equal(r.decide.maxPerHr, undefined, '拼错的键不许混进判据');
  assert.equal(r.decide.polluted, undefined, '原型键不许混进判据');
  assert.equal(r.overridden, true, 'overridden 要认频道覆写（修前整份都读不到）');
});

/* ------------------------------------------------------------------ */
/* T6 插话概率：频道覆写里的 interruptChance 也生效                      */
/* ------------------------------------------------------------------ */

test('T6 插话概率：guild.overrides[interruptChance:0] → 普通消息全不接', () => {
  const cfg = {
    roostHost: { decide: { mode: 'ai' } },
    group: {},
    guild: { overrides: { [CH]: { interruptChance: 0 } } },
  };
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false);
  assert.match(v.reason, /插话概率 0%/);
  /** 修前 chance 取 group 段（缺省 100）→ policyOn 为假 → 「交给模型判断」直接接 */
});

/* ------------------------------------------------------------------ */
/* T7 连聊：频道覆写里的 engagedEnabled 也生效                          */
/* ------------------------------------------------------------------ */

test('T7 连聊：guild.overrides[engagedEnabled:true] + 她刚说过话 → 连聊篇', () => {
  let t = T0;
  const cfg = {
    roostHost: { decide: { mode: 'ai', engagedMaxTurns: 6 } },
    group: {},
    guild: { overrides: { [CH]: { engagedEnabled: true } } },
  };
  const d = mk(cfg, { now: () => t });
  d.noteReplied(CH);
  t += 60_000;
  const v = d.check(group(CH));
  assert.equal(v.go, true);
  assert.match(v.reason, /连聊中/, '频道覆写上开了连聊，就该走连聊层');
  assert.equal(v.mode, 'engaged');
});

/* ------------------------------------------------------------------ */
/* 附：不是对象的值不许把 group 兜底吃掉                                 */
/* ------------------------------------------------------------------ */

test('附：guild.overrides 被手填成非对象时，group 兜底仍然生效', () => {
  const cfg = {
    roostHost: { decide: { mode: 'ai' } },
    group: { overrides: { [CH]: { mode: 'mention' } } },
    guild: { overrides: { [CH]: 'mention' } },
  };
  const v = mk(cfg).check(group(CH));
  assert.equal(v.go, false, '坏值不该让兜底失效');
  assert.match(v.reason, /只在被 @ 时回复/);
});
