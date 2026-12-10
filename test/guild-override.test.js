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

/* ------------------------------------------------------------------ */
/* T11 / T12 迁移兜底：旧频道页把话题门槛按 0–100 存（027 验收退回）      */
/* ------------------------------------------------------------------ */

/**
 * 话题闸要真有鉴别力，得让它「走到」：`policyOn` 为假时判定链会在第 15 层
 * 之前就 `交给模型判断` 早退，话题闸根本轮不到判。`burstMax: 5` 只用来把
 * `policyOn` 打开，消息本身不超限，不改变别的层。
 */
const topicCfg = (minRelevance) => ({
  roostHost: { decide: { mode: 'ai', burstMax: 5 } },
  /** 词表在全局：命中 1 个词 = 相关度 0.3（见 `topicRelevance`） */
  group: { interests: ['米饭', '游戏'] },
  guild: { overrides: { [CH]: { minRelevance } } },
});

test('T11 迁移：频道覆写里旧的 minRelevance:30 → 读成 0.3，含词消息能接', () => {
  /**
   * 027 之前频道页的数字框是 0–100，用户填 30 写盘就是 30；027 让
   * `guild.overrides` 生效后，`judge` 里 `Math.min(1, 30)` 会夹成 1 →
   * 「相关度必须 100%」→ 那个频道除被叫到外基本不说话。
   */
  const cfg = topicCfg(30);
  assert.equal(resolveGroupPolicy(cfg, CH).decide.minRelevance, 0.3,
    '旧百分数要读时折回 0–1（修前是 30，被夹成 1）');

  const v = mk(cfg).check(group(CH, { content: '今天米饭真好吃' }));
  assert.equal(v.go, true, '含词消息的相关度 0.3 = 门槛 0.3，该接（修前被 100% 门槛拦掉）');
  /**
   * 话题闸开着时 reason 会写成「话题相关（0.30）」——这正好证明这一条是
   * **过了话题闸**之后放行的，而不是压根没进这一层。
   */
  assert.match(v.reason, /话题相关（0\.30）/);
});

test('T12 不重复折算：合法值 0.3 仍是 0.3；边界 1（100%）也不许折', () => {
  const cfg = topicCfg(0.3);
  assert.equal(resolveGroupPolicy(cfg, CH).decide.minRelevance, 0.3,
    '0.3 不能被再除一次（除两次会变成 0.003）');
  const v = mk(cfg).check(group(CH, { content: '今天米饭真好吃' }));
  assert.equal(v.go, true);

  /** 判据是 `> 1` 而不是 `>= 1`：`1` = 100%，折一下就变成 1% 了 */
  const one = topicCfg(1);
  assert.equal(resolveGroupPolicy(one, CH).decide.minRelevance, 1, '`1` 是合法值，不许折算');
});
