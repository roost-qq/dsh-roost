/**
 * 028：标记契约按会话能力裁剪。
 *
 * 这份东西教的是「这一轮能做什么」。教了做不到比不教更糟——模型会照着写、
 * 发现没反应、再写。所以每条用例都对着一个**运行态判据**钉：
 * 会话类型（频道 / 私聊）、本轮注册工具、主人档、框架是否连上。
 *
 * ## 为什么用 `import * as` 而不是具名导入
 *
 * 这份文件要能在**基线 commit** 上跑出「旧行为无条件教全量」的红
 * （`handoff/028-marker-caps/task.md` §四 的修前预期），而不是因为
 * 「`markerCaps` / `MARKER_LINES` 还不存在」整个文件链不上、8 条全红。
 * 所以新增符号按命名空间取，基线里取到 `undefined` 时 `caps` 就是 `undefined`，
 * 旧实现忽略第二个参数、照旧返回全量常量——T2 / T3 / T4 因此红在**真因**上。
 * 修完之后三个符号都存在，走的是同一条断言，没有第二套逻辑。
 *
 * 用例编号与 task.md §四 一一对应；T8 是本文件补的防漂移守卫。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as M from '../src/marker-contract.js';

const { MARKER_CONTRACT, MARKER_LINES, PICK_CONTRACT_LINE, pickMarkerContract } = M;

/** 全工具轮：`qq_retract` 在，撤回才教 */
const ALL_TOOLS = new Set(['qq_send', 'qq_send_file', 'qq_retract', 'memory_search']);

/**
 * 造一份契约。`caps` 走 `M.markerCaps`——基线没有这个导出时它是 `undefined`，
 * 旧实现的第二个参数里只有 `picks`，`caps` 被忽略（正是要暴露的那个现状）。
 */
const text = (opts = {}) => {
  const { kind = 'c2c', tools = ALL_TOOLS, connected = false, canWriteFacts = true, picks = false, legacy = false } = opts;
  const caps = M.markerCaps ? M.markerCaps({ kind, tools, connected, canWriteFacts }) : undefined;
  return pickMarkerContract(null, { picks, caps, legacy }).text;
};

/* ------------------------------------------------------------------ */
/* T1 私聊 + 全工具 + 主人档：一条都不少（防回归，修前绿）                */
/* ------------------------------------------------------------------ */

test('T1 私聊 / 全工具 / 主人档：契约与全量常量逐字节相同', () => {
  const t = text({ kind: 'c2c', tools: ALL_TOOLS, canWriteFacts: true });
  for (const m of [
    '<<skip>>', '<<silence:', '<<remember:', '<<remember-here:', '<<replace:',
    '<<forget:', '<<persona:', '<<clear>>', '<<close:', '<<quote:', '<<retract>>',
    '<<mood:', '<<button:',
  ]) {
    assert.ok(t.includes(m), `全能力轮缺 ${m}`);
  }
  /**
   * 全能力 = 旧契约。裁剪不该在「什么都能做」的会话里改一个字，
   * 否则每轮都在动 system 前缀、prompt 缓存全失效。
   */
  assert.equal(t, MARKER_CONTRACT, '全能力会话必须与全量常量逐字节相同');
});

/* ------------------------------------------------------------------ */
/* T2 频道：不教按钮 / 引用 / 撤回（修前红：旧行为全含）                  */
/* ------------------------------------------------------------------ */

test('T2 频道会话：不含 button / quote / retract，其余照常', () => {
  const t = text({ kind: 'guild', tools: ALL_TOOLS, connected: true, canWriteFacts: true });
  assert.ok(!t.includes('<<button:'), '频道通道没有按钮回传，教了就是死按钮');
  assert.ok(!t.includes('<<quote'), '频道消息没有引用能力');
  assert.ok(!t.includes('<<retract>>'), '频道不走 qq_retract 那条路（撤回用 retractChannelMessage）');
  /** 其余照常：`core` / 主人档的 `mood` 不该被频道身份连坐 */
  assert.ok(t.includes('<<skip>>'), 'skip 在频道里照样有效');
  assert.ok(t.includes('<<silence:'), '频道里也能让群安静');
  assert.ok(t.includes('<<mood:'), '主人档心情在频道里照常');
  assert.ok(t.includes('【回复里的标记】'), '首句说明任何裁剪结果都得带，否则模型会把标记讲给对方听');
});

/* ------------------------------------------------------------------ */
/* T3 群友轮次：不教全局记忆、群内记忆与心情（修前红）                    */
/* ------------------------------------------------------------------ */

test('T3 群友轮次（canWriteFacts=false）：不含 mood / 全局 remember / remember-here', () => {
  const t = text({ kind: 'group', tools: ALL_TOOLS, canWriteFacts: false });
  assert.ok(!t.includes('<<mood:'), '群友写 mood 会被 apply-markers 静默摘掉');
  assert.ok(!/<<remember:/.test(t), '全局记忆只有主人能写');
  assert.ok(!t.includes('<<replace:'), 'replace 与 remember 同一道闸门');
  assert.ok(!t.includes('<<forget:'), 'forget 与 remember 同一道闸门');
  /**
   * 034：`remember-here` 原来被 028 判成「永远」，但解析侧
   * （`apply-markers.ts:60`）与 `remember` 是同一个 `canWriteFacts` 闸门。
   * 群友轮次教它 = 教一句写了会被静默摘掉的标记。
   */
  assert.ok(!t.includes('<<remember-here:'), 'remember-here 与 remember 同一道闸门，群友轮次不教');
  assert.ok(t.includes('<<skip>>'), '群里最常用的 skip 不能因为降权被摘');
  assert.ok(t.includes('<<quote:'), '群里能引用（有 #N 序号）');
  assert.ok(t.includes('<<retract>>'), '工具在、又不是频道，撤回照常');
});

/* ------------------------------------------------------------------ */
/* T4 工具缺 qq_retract：不教撤回（修前红）                              */
/* ------------------------------------------------------------------ */

test('T4 本轮没注册 qq_retract：不含 retract，引用与收束照常', () => {
  const t = text({ kind: 'c2c', tools: new Set(['qq_send']), canWriteFacts: true });
  assert.ok(!t.includes('<<retract>>'), '工具没挂上就点不动');
  assert.ok(t.includes('<<quote:'), '引用是出站层的能力，与工具无关');
  assert.ok(t.includes('<<close:'), '私聊的收束跟工具无关');
});

/* ------------------------------------------------------------------ */
/* T5 调用方契约不裁剪（防回归，修前绿）                                 */
/* ------------------------------------------------------------------ */

test('T5 调用方给了 payload.system：原样使用，一个字节都不裁', () => {
  const caller = '调用方自己的契约\n第二行 `<<whatever: x>>`';
  const caps = M.markerCaps ? M.markerCaps({ kind: 'guild', tools: new Set() }) : undefined;
  const r = pickMarkerContract(caller, { picks: true, caps });
  assert.equal(r.source, 'caller');
  assert.equal(r.text, caller, '调用方那份和它自己的解析侧配套，我们不知道它教了什么');
});

/* ------------------------------------------------------------------ */
/* T6 caps 缺省 / legacy：与旧输出逐字节相同（防回归，修前绿）            */
/* ------------------------------------------------------------------ */

test('T6 caps 缺省与 legacy=true：逐字节回到 1.4.13 的全量契约', () => {
  assert.equal(pickMarkerContract(null).text, MARKER_CONTRACT, 'caps 缺省必须等于旧行为');
  const restricted = M.markerCaps ? M.markerCaps({ kind: 'guild', tools: new Set(), canWriteFacts: false }) : undefined;
  const legacy = pickMarkerContract(null, { caps: restricted, legacy: true }).text;
  assert.equal(legacy, MARKER_CONTRACT, 'legacy 必须压过 caps，回到旧输出');
  /** picks 也不能借裁剪改变位置：仍插在收尾句之前 */
  const withPick = pickMarkerContract(null, { picks: true, caps: restricted, legacy: true }).text;
  assert.equal(withPick.replace('\n' + PICK_CONTRACT_LINE, ''), MARKER_CONTRACT);
});

/* ------------------------------------------------------------------ */
/* T7 连上框架才教 pick（防回归，修前绿）                                */
/* ------------------------------------------------------------------ */

test('T7 connected=true 才含 pick；没连上不教', () => {
  const on = text({ kind: 'guild', connected: true, picks: true });
  assert.ok(on.includes('<<pick:'), '连上框架才有点击回传');
  assert.ok(on.indexOf('<<pick') < on.indexOf('这些标记要单独写清楚'), '仍插在收尾句之前');

  const off = text({ kind: 'guild', connected: false, picks: false });
  assert.ok(!off.includes('<<pick:'), '没连框架时教了只会得到点了没反应的按钮');
});

/* ------------------------------------------------------------------ */
/* T8 防漂移：裁剪表的每行文本都来自全量契约，没被改写                     */
/* ------------------------------------------------------------------ */

test('T8 裁剪表与全量契约同源：每行文本都能在旧契约里找到', () => {
  assert.ok(Array.isArray(MARKER_LINES), 'MARKER_LINES 必须是数组');
  assert.ok(MARKER_LINES.length >= 12, `裁剪表少了行：${MARKER_LINES.length}`);
  for (const l of MARKER_LINES) {
    /** 行首 `· ` 是排版；`remember-here` 在全量契约里是续写的，比对时去掉 */
    const bare = String(l.text).replace(/^· /, '');
    assert.ok(MARKER_CONTRACT.includes(bare), `「${bare.slice(0, 24)}…」不在全量契约里，措辞被改过`);
    assert.ok(l.cap, '每行都得有标签，否则永远拼不出来');
  }
  const caps = M.markerCaps ? [...M.markerCaps({ kind: 'c2c', tools: ALL_TOOLS, canWriteFacts: true, connected: true })] : [];
  for (const l of MARKER_LINES) assert.ok(caps.includes(l.cap), `标签 ${l.cap} 没有被 markerCaps 认领`);
});

/* ================================================================== */
/* 034：把「教什么」和「解析侧认什么」对齐                              */
/*                                                                    */
/* 028 收口时漏了两处：`remember-here` 被当成「永远可用」，工具判据也   */
/* 只看注册清单、看不到本轮 `restrict({deny})`。两处都是同一个病——      */
/* 教了一句写了会被静默摘掉 / 点了没有反应的标记。                       */
/* ================================================================== */

/**
 * 034 的扣减接缝。基线（028 之后、034 之前）没有 `usableToolNames`，
 * 取到 `undefined` 时退回注册清单——于是 T10 红在**真因**上（deny 没被扣），
 * 而不是红在「函数不存在」。
 */
const usable = (reg, denied) => (M.usableToolNames ? M.usableToolNames(reg, denied) : reg);

/* ------------------------------------------------------------------ */
/* T9 群友轮次：两条记忆标记一起消失（修前红：remember-here 恒在）        */
/* ------------------------------------------------------------------ */

test('T9 群友轮次：<<remember:>> 与 <<remember-here:>> 一起消失', () => {
  const t = text({ kind: 'group', tools: ALL_TOOLS, canWriteFacts: false });
  assert.ok(!/<<remember:/.test(t), '全局记忆只有主人能写');
  assert.ok(!t.includes('<<remember-here:'), '群内记忆与全局记忆同一道闸门（apply-markers.ts:60）');
  /**
   * 反证：主人轮次两条都在——说明这是「按档裁剪」，不是把整行删了。
   * 少了这半条，`MARKER_LINES` 里误删 remember-here 也能过。
   */
  const owner = text({ kind: 'group', tools: ALL_TOOLS, canWriteFacts: true });
  assert.ok(/<<remember:/.test(owner), '主人轮次必须教全局记忆');
  assert.ok(owner.includes('<<remember-here:'), '主人轮次必须教群内记忆');
});

/* ------------------------------------------------------------------ */
/* T10 本轮 deny 收走 qq_retract：不教撤回（修前红：只看注册清单）        */
/* ------------------------------------------------------------------ */

test('T10 本轮 deny 含 qq_retract：契约不含 retract', () => {
  const tools = usable(ALL_TOOLS, new Set(['qq_retract']));
  const t = text({ kind: 'c2c', tools, canWriteFacts: true });
  assert.ok(!t.includes('<<retract>>'), 'deny 收走了 qq_retract，这一轮教了也点不动');
  assert.ok(t.includes('<<quote:'), 'deny 只收走一个工具，其余照常');
  assert.ok(t.includes('<<close:'), '私聊的收束与工具无关');
});

/* ------------------------------------------------------------------ */
/* T11 deny 不含 qq_retract、注册清单有：照常教（防回归，修前绿）        */
/* ------------------------------------------------------------------ */

test('T11 deny 不含 qq_retract、注册清单有：照常教 retract', () => {
  const t = text({ kind: 'c2c', tools: usable(ALL_TOOLS, new Set()), canWriteFacts: true });
  assert.ok(t.includes('<<retract>>'), '没被收走就该教，别把扣减写成一律不教');
});

/* ------------------------------------------------------------------ */
/* T12 主人 + 全能力：输出与 028 逐字节一致，remember-here 仍续写行末     */
/* ------------------------------------------------------------------ */

test('T12 主人 + 全能力：整段与全量常量逐字节相同，remember-here 仍续在 remember 行末', () => {
  const t = text({ kind: 'c2c', tools: ALL_TOOLS, canWriteFacts: true, connected: false });
  assert.equal(t, MARKER_CONTRACT, '主人全能力轮不能因为 034 动一个字（prompt 缓存按字节命中）');
  const line = t.split('\n').find((l) => l.includes('<<remember:'));
  assert.ok(line, 'remember 行不见了');
  assert.ok(
    line.endsWith('只想在这个群记得：`<<remember-here: 内容>>`。'),
    `remember-here 必须续在 remember 行末（1.4.13 的写法），实际：${line}`,
  );
  assert.ok(
    !t.split('\n').some((l) => l.startsWith('· 只想在这个群记得')),
    '不能变成单独一行——那会改掉 system 前缀',
  );
});
