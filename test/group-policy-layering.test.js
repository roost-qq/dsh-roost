// 025 接话分层：把「必回 / 连聊 / 插话」从互斥四选一拆成正交层。
//
// 纯函数测试：注入 `now` / `random` / `isOwnMessage`，**不起服务**。
// 用例编号与 `handoff/025-group-policy/task.md` §六 一一对应，改动时别改号。
//
// 这一组最要紧的不是「新功能有没有生效」，而是**升级零变化**：
// T2 / T5 / T10 / T12 是守门用例，它们在改之前就必须是绿的。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createDecider } from '../src/roost-decide.js';

const T0 = 1_700_000_000_000;

const group = (chatId = 'G', extra = {}) => ({
  chat: { kind: 'group', chatId }, content: '随便聊点什么', ...extra,
});
const c2c = { chat: { kind: 'c2c', chatId: 'U' }, content: '你好' };

/**
 * 造一个 decider。`decide` 就是 `roostHost.decide` 那一段；`now` 用可变闭包，
 * 冷却 / 连聊窗口都靠它推进。
 */
const mk = (decide, { now = () => T0, random = () => 0.42, isOwnMessage = null } = {}) =>
  createDecider({ cfg: () => ({ roostHost: { decide } }), now, random, isOwnMessage });

/* ------------------------------------------------------------------ */
/* T1 连聊真的会生效（修前：连聊分支永远走不到）                        */
/* ------------------------------------------------------------------ */

test('T1 连聊：mode=engaged、概率 100、她 1 分钟前说过 → 接，reason 含「连聊中」', () => {
  let t = T0;
  const d = mk({ mode: 'engaged', engagedMaxTurns: 6 }, { now: () => t, random: () => 0.99 });
  d.noteReplied('G');
  t += 60_000;
  const v = d.check(group());
  assert.equal(v.go, true);
  assert.match(v.reason, /连聊中/);
  assert.equal(v.mode, 'engaged', '连聊要单独记一档 mode，不能和插话混在一起');
});

/* ------------------------------------------------------------------ */
/* T2 零变化守门：ai 模式一个字都不变                                  */
/* ------------------------------------------------------------------ */

test('T2 零变化守门：mode=ai 同场景仍是「交给模型判断」', () => {
  let t = T0;
  const d = mk({ mode: 'ai', engagedMaxTurns: 6 }, { now: () => t, random: () => 0.99 });
  d.noteReplied('G');
  t += 60_000;
  const v = d.check(group());
  assert.equal(v.go, true);
  assert.equal(v.reason, '交给模型判断', 'ai 模式不该被连聊抢走');
  /** 改前没有 mode 字段（undefined），改后是 interject；两者都不是 engaged */
  assert.notEqual(v.mode, 'engaged');
  assert.ok(v.mode === undefined || v.mode === 'interject');
});

/* ------------------------------------------------------------------ */
/* T3 连聊次数上限（修前：计数锚在 lastReplyAt，永远清零）             */
/* ------------------------------------------------------------------ */

test('T3 连聊上限：连 6 条后停，engagedMaxTurns=0 直接关', () => {
  let t = T0;
  const d = mk({ mode: 'engaged', engagedMaxTurns: 6 }, { now: () => t, random: () => 0.99 });
  const seen = [];
  /** 每接一条就 noteReplied 一次——这正是旧代码把计数清零的那个动作 */
  for (let i = 0; i < 8; i += 1) {
    d.noteReplied('G');
    seen.push(d.check(group('G', { content: `第 ${i + 1} 句` })));
  }
  for (let i = 0; i < 6; i += 1) {
    assert.equal(seen[i].go, true, `第 ${i + 1} 条还在上限内，该接`);
  }
  for (let i = 6; i < 8; i += 1) {
    assert.equal(seen[i].go, false, `第 ${i + 1} 条超上限，该停`);
    assert.match(seen[i].reason, /连着接了 6 次/);
    assert.equal(seen[i].mode, 'engaged', '超限也还在「连聊」这一档里，不许退回插话');
  }

  /**
   * 0 = 关。**别被 `|| 6` 吃掉**。
   *
   * 「关」是这一层不生效、落到常规判定——不是「窗口内静默」。早先这里返回
   * `连聊已关闭`，于是「连聊开 + 上限 0」反而比「连聊开关关掉」更安静，与面板
   * hint「填 0 = 关掉连聊」正好相反（026 收口）。
   */
  const d0 = mk({ mode: 'engaged', engagedMaxTurns: 0 }, { now: () => t, random: () => 0.99 });
  d0.noteReplied('G');
  /** 越过默认 20 秒冷却，否则先被「攒着」那条接走，看的是冷却不是常规判定 */
  t += 60_000;
  const off = d0.check(group('G'));
  assert.equal(off.go, true, '0 = 关掉连聊，不是静默：仍按常规判定');
  assert.equal(off.reason, '交给模型判断');
  assert.notEqual(off.mode, 'engaged');
});

/* ------------------------------------------------------------------ */
/* T4 连聊不被冷却拦（修前：连聊排在冷却之后）                          */
/* ------------------------------------------------------------------ */

test('T4 冷却：连聊照接，ai 仍按老规矩攒着等冷却结束', () => {
  let t = T0;
  const decide = (mode) => ({ mode, cooldownSec: 60, maxRepliesPerMin: 0, engagedMaxTurns: 6 });

  const eng = mk(decide('engaged'), { now: () => t, random: () => 0.99 });
  eng.noteReplied('G');
  t += 10_000;
  const a = eng.check(group('G'));
  assert.equal(a.go, true);
  assert.match(a.reason, /连聊中/);
  assert.equal(a.cooling, undefined, '连聊不进冷却——冷却期里丢一句很怪');

  /** ai 这条是既有行为：冷却期内**攒着**（go 真但带 cooling），不是丢掉 */
  const ai = mk(decide('ai'), { now: () => t, random: () => 0.99 });
  ai.noteReplied('G');
  const b = ai.check(group('G'));
  assert.equal(b.cooling, true, 'ai 仍然走冷却：攒着，不当场接');
  assert.match(b.reason, /冷却/);
  assert.notEqual(b.mode, 'engaged');
});

/* ------------------------------------------------------------------ */
/* T5 窗口外不连聊（守门：改前也是这个结果）                            */
/* ------------------------------------------------------------------ */

test('T5 窗口外：她 4 分钟前说过（> 3 分钟）→ 连聊不生效，落回 ai 判定', () => {
  let t = T0;
  const d = mk({ mode: 'engaged', engagedMaxTurns: 6 }, { now: () => t, random: () => 0.99 });
  d.noteReplied('G');
  t += 4 * 60_000;
  const v = d.check(group());
  assert.equal(v.reason, '交给模型判断');
  assert.notEqual(v.mode, 'engaged');
});

/* ------------------------------------------------------------------ */
/* T6 窗口时长可调（修前：写死 3 分钟）                                */
/* ------------------------------------------------------------------ */

test('T6 窗口可调：engageMin=1、她 2 分钟前说过 → 不算连聊', () => {
  let t = T0;
  /**
   * 带一个刹车键（`maxPerHour`）是**故意的**：不带的话「没开任何策略闸就直接
   * 交给模型」那条早退会先发生，改前的连聊分支根本走不到，这条用例就失去
   * 鉴别力（改前也会绿）。带上它，改前会按写死的 3 分钟接、改后按 1 分钟不接。
   */
  const d = mk({ mode: 'engaged', engageMin: 1, engagedMaxTurns: 6, maxPerHour: 100 },
    { now: () => t, random: () => 0.99 });
  d.noteReplied('G');
  t += 2 * 60_000;
  const v = d.check(group());
  assert.doesNotMatch(v.reason, /连聊中/, '写死 3 分钟的话这里会接，说明窗口没跟着配置走');
  assert.notEqual(v.mode, 'engaged');
});

/* ------------------------------------------------------------------ */
/* T7 引用她的消息 → 必回（修前：mention 模式下只认 @）                 */
/* ------------------------------------------------------------------ */

test('T7 引用她的消息：replyToMe 打开时必回，关着 / 引用别人时不回', () => {
  const own = new Set(['m-100']);
  const isOwnMessage = (chatId, id) => own.has(String(id));
  const evt = group('G', { content: '这句怎么样', replyTo: 'm-100' });

  const on = mk({ mode: 'mention', replyToMe: true }, { random: () => 0.99, isOwnMessage });
  const v = on.check(evt);
  assert.equal(v.go, true);
  assert.match(v.reason, /引用了她的消息/);
  assert.equal(v.force, true, '必回要带 force，别被合并窗口拖着');
  assert.equal(v.mode, 'must');

  /** 默认关：一个字都不该变 */
  const off = mk({ mode: 'mention', replyToMe: false }, { random: () => 0.99, isOwnMessage });
  assert.equal(off.check(evt).go, false);

  /** 引用的是别人的消息 → 不按引用判，仍按 mention 模式不接 */
  const other = mk({ mode: 'mention', replyToMe: true }, { random: () => 0.99, isOwnMessage });
  assert.equal(other.check(group('G', { content: '这句怎么样', replyTo: 'm-999' })).go, false);

  /** 没注入 isOwnMessage（老调用方 / simulate）→ 整段跳过，不崩也不误判 */
  const noHook = mk({ mode: 'mention', replyToMe: true }, { random: () => 0.99 });
  assert.equal(noHook.check(evt).go, false);

  /** replyTo 是 null（大多数消息）→ 先判空，别把 null 当 id 去比 */
  assert.equal(on.check(group('G', { content: '这句怎么样', replyTo: null })).go, false);
});

/* ------------------------------------------------------------------ */
/* T8 叫到唤醒词 → 必回（修前：mention 模式下只认 @）                   */
/* ------------------------------------------------------------------ */

test('T8 唤醒词：叫到就回，不区分大小写，没叫到照旧不回', () => {
  const d = mk({ mode: 'mention', wakeWords: ['米饭', 'Bot'] }, { random: () => 0.99 });
  const v = d.check(group('G', { content: '今晚吃米饭吗' }));
  assert.equal(v.go, true);
  assert.match(v.reason, /叫到了/);
  assert.match(v.reason, /米饭/);
  assert.equal(v.mode, 'must');

  /** 英文词大小写不敏感（子串命中） */
  assert.equal(d.check(group('G', { content: 'hey bot 在不在' })).go, true);

  /** 没命中 → 仍按 mention 模式不接 */
  assert.equal(d.check(group('G', { content: '今天天气不错' })).go, false);

  /** 词表为空 = 关（默认就是空） */
  const empty = mk({ mode: 'mention', wakeWords: [] }, { random: () => 0.99 });
  assert.equal(empty.check(group('G', { content: '今晚吃米饭吗' })).go, false);
});

/* ------------------------------------------------------------------ */
/* T9 追问在 mention 下也生效（修前：被模式收敛提前 return 挡掉）       */
/* ------------------------------------------------------------------ */

test('T9 追问：shortAskMustReply 打开时 mention 模式也回', () => {
  const on = mk({ mode: 'mention', shortAskMustReply: true }, { random: () => 0.99 });
  const v = on.check(group('G', { content: '在吗' }));
  assert.equal(v.go, true);
  assert.match(v.reason, /追问/);
  assert.equal(v.force, true);

  /** 关着就照旧：mention 模式不接 */
  const off = mk({ mode: 'mention', shortAskMustReply: false }, { random: () => 0.99 });
  assert.equal(off.check(group('G', { content: '在吗' })).go, false);
});

/* ------------------------------------------------------------------ */
/* T10 老配置 vs 显式默认值：逐条判定必须一模一样                      */
/* ------------------------------------------------------------------ */

test('T10 兼容：老配置（无新键）与显式写默认值，12 组输入逐条一致', () => {
  const legacy = { mode: 'ai', cooldownSec: 20, maxRepliesPerMin: 3 };
  const explicit = {
    mode: 'ai', cooldownSec: 20, maxRepliesPerMin: 3,
    /** 四个新键的默认值：null / 3 / false / [] */
    engagedEnabled: null, engageMin: 3, replyToMe: false, wakeWords: [],
  };

  const cases = [
    c2c,
    group('G', { mentioned: true }),
    group('G', { content: '' }),
    group('G', { content: '/roll' }),
    group('G', { addressed: true }),
    group('G', { content: '在吗？' }),
    group('G', { content: '', attachments: [{ type: 'image', url: 'http://x/1.png' }] }),
    group('G'),
    group('G', { content: '这句怎么样', replyTo: 'm-1' }),
    group('G', { content: '今晚吃米饭' }),
    group('G', { content: '', attachments: [{ type: 'voice', asrText: '听我说' }] }),
    group('G2', { content: '另一个群' }),
  ];
  assert.equal(cases.length, 12);

  for (const evt of cases) {
    /** 每个用例都要新实例：冷却 / 计数都是按会话攒的 */
    const a = mk(legacy).check(evt);
    const b = mk(explicit).check(evt);
    assert.deepEqual(
      { go: a.go, force: a.force, cooling: a.cooling, reason: a.reason },
      { go: b.go, force: b.force, cooling: b.cooling, reason: b.reason },
      `老配置与显式默认在「${evt.content || '(空)'}${evt.mentioned ? ' @' : ''}」上不一致`,
    );
  }
});

/* ------------------------------------------------------------------ */
/* T11 组合能力：ai + 连聊（aurabot 的默认形态）                        */
/* ------------------------------------------------------------------ */

test('T11 组合：engagedEnabled=true + mode=ai → 连聊生效', () => {
  let t = T0;
  const d = mk({ mode: 'ai', engagedEnabled: true, engagedMaxTurns: 6 },
    { now: () => t, random: () => 0.99 });
  d.noteReplied('G');
  t += 60_000;
  const v = d.check(group());
  assert.equal(v.go, true);
  assert.match(v.reason, /连聊中/);
  assert.equal(v.mode, 'engaged');
});

/* ------------------------------------------------------------------ */
/* T12 显式覆盖优先（守门：改前没有 mode 字段，同样通过）               */
/* ------------------------------------------------------------------ */

test('T12 显式覆盖：engagedEnabled=false + mode=engaged → 连聊不生效', () => {
  let t = T0;
  const d = mk({ mode: 'engaged', engagedEnabled: false, engagedMaxTurns: 6 },
    { now: () => t, random: () => 0.99 });
  d.noteReplied('G');
  t += 60_000;
  const v = d.check(group());
  assert.equal(v.go, true, '关掉连聊不等于不接话：仍按 ai 判定');
  assert.notEqual(v.mode, 'engaged', '显式 false 必须压过 mode=engaged');
});
