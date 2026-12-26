// 011：让「追问」轮的 `noTools: true` 真正生效（只能说话、不能动手）。
//
// 修之前这个实参是**空转**的：`restrictTurnTools` 的形参表里没有 `noTools`，
// 参数对象上的索引签名（`[key: string]: any`，006 加的）把它静默吞掉，
// 于是「追问」这一轮照常拿到全量工具——限制只写在代码里，从未落地。
//
// 这里盯两件事：
//   1. 纯函数 `planNoToolsDeny()` 算得对：保留说话类三件，其余全收；
//   2. 它真的**接上了**：产物 `src/host.js` 里 `noTools` 分支排在能力策略**之前**，
//      `!plan.ok` 时带 `fatal`，追问调用点见到 `fatal` 就放弃这一轮（返回 `'skipped'`）。
//
// 纯函数用动态 import：改前模块里没有这个导出，让失败落在每条用例上，
// 而不是整个文件加载失败、把集成断言一起遮住（那样只看得见一个红点）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** 假的 tools 服务：只实现 `schemas()`，形状与 DSH 一致（`{name}` 数组） */
const fakeTools = (names) => ({ schemas: () => names.map((name) => ({ name })) });

/** 取纯函数；改前这里拿不到导出，断言即红（import 层面就没有这个函数） */
async function loadPerms() {
  const m = await import('../src/permissions.js');
  assert.equal(typeof m.planNoToolsDeny, 'function', 'planNoToolsDeny 必须是导出的纯函数');
  assert.ok(Array.isArray(m.NO_TOOLS_KEEP), 'NO_TOOLS_KEEP 必须是数组');
  return m;
}

/* ---------------- 纯函数 ---------------- */

test('T1 noTools：deny = 全部挂着 − 说话类三件', async () => {
  const { planNoToolsDeny } = await loadPerms();
  const r = planNoToolsDeny(fakeTools(['memory_search', 'qq_send', 'qq_close', 'qq_send_file']));
  assert.deepEqual(r, { ok: true, deny: ['memory_search'] });
});

test('T2 三个说话类都不在 deny 里（含 qq_send_file）', async () => {
  const { planNoToolsDeny, NO_TOOLS_KEEP } = await loadPerms();
  assert.deepEqual(NO_TOOLS_KEEP, ['qq_send', 'qq_close', 'qq_send_file'], '保留名单就是这三件');

  const r = planNoToolsDeny(fakeTools([
    'bash', 'chat_look', 'memory_search', 'qq_send', 'qq_close', 'qq_send_file',
  ]));
  assert.equal(r.ok, true);
  for (const n of ['qq_send', 'qq_close', 'qq_send_file']) {
    assert.ok(!r.deny.includes(n), `${n} 必须保留（那是「怎么说话」，不是「碰这台机器」）`);
  }
  assert.deepEqual([...r.deny].sort(), ['bash', 'chat_look', 'memory_search']);
});

test('T3 schemas() 空数组 → ok:false 且有 reason（调用方据此放弃）', async () => {
  const { planNoToolsDeny } = await loadPerms();
  const r = planNoToolsDeny(fakeTools([]));
  assert.equal(r.ok, false, '报不出清单就是「禁不掉」，不能当成「没东西可禁」');
  assert.equal(typeof r.reason, 'string');
  assert.ok(r.reason.length > 0);
});

test('T4 schemas() 抛错 → ok:false，不把异常抛出去', async () => {
  const { planNoToolsDeny } = await loadPerms();
  const boom = { schemas: () => { throw new Error('schemas 炸了'); } };
  let r;
  assert.doesNotThrow(() => { r = planNoToolsDeny(boom); }, '追问链路每 60 秒跑一次，这里不许抛');
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /schemas 炸了/);
});

test('T5 只有说话类 → deny === []，不是 ok:false', async () => {
  const { planNoToolsDeny } = await loadPerms();
  const r = planNoToolsDeny(fakeTools(['qq_send', 'qq_close', 'qq_send_file']));
  assert.equal(r.ok, true, '没东西可禁 ≠ 禁不掉：这一轮可以照常跑');
  assert.deepEqual(r.deny, []);
});

/* ---------------- 集成断言：纯函数对，还得真接上 ---------------- */

test('集成：noTools 分支接在 restrictTurnTools 里（先于能力策略），fatal 会让追问轮放弃', () => {
  const artifact = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');

  /** 用 includes 而不是 match：失败时不要把 1 MB 产物整段打进输出 */
  assert.ok(artifact.includes('planNoToolsDeny'), '产物里必须真的用上 planNoToolsDeny');

  const fnStart = artifact.indexOf('function restrictTurnTools(');
  assert.ok(fnStart > 0, '产物里找不到 restrictTurnTools');
  const noToolsAt = artifact.indexOf('if (noTools)', fnStart);
  assert.ok(noToolsAt > fnStart, 'restrictTurnTools 里必须有 noTools 分支');

  /** 能力策略那次调用（定义在它前面，所以从 fnStart 往后找） */
  const capAt = artifact.indexOf('planByCapabilities(agent', fnStart);
  assert.ok(capAt > noToolsAt, 'noTools 分支必须排在 planByCapabilities **之前**，否则被能力策略绕过');

  const block = artifact.slice(noToolsAt, capAt);
  assert.match(block, /planNoToolsDeny\(t\)/, 'noTools 分支必须调 planNoToolsDeny');
  assert.match(
    block,
    /if \(!plan\.ok\)\s*return \{ ok: false, reason: plan\.reason, fatal: true, \.\.\.\(plan\.code \? \{ code: plan\.code \} : \{\}\) \}/,
    '!plan.ok 必须返回带 fatal 的对象（「限制没落地，别跑」），034 起同时透传读失败错误码',
  );
  assert.match(block, /t\.restrict\(\{ deny: plan\.deny \}\)/, '正常路径必须真 restrict');
  assert.match(block, /qqToolRegistry\.setDenied\(agent, plan\.deny\)/, 'setDenied 必须一起走，否则「本轮收了哪些」的记录与实际不符');
  assert.match(block, /qqToolRegistry\.wrapRestore\(agent, off\)/, 'wrapRestore 必须一起走');

  // 追问调用点：真的传了 noTools: true，且收工具失败（006 起含非 fatal 非 nothing）就放弃这一轮
  const nudgeAt = artifact.indexOf('noTools: true');
  assert.ok(nudgeAt > 0, '追问调用点必须真的传 noTools: true');
  const sentAt = artifact.indexOf("return 'sent'", nudgeAt);
  assert.ok(sentAt > nudgeAt, '找不到追问的 return \'sent\'');
  const call = artifact.slice(nudgeAt, sentAt);
  assert.match(call, /if \(!cut\.ok && !cut\.nothing\)/, '追问调用点必须判 !cut.ok && !cut.nothing');
  assert.match(call, /return 'skipped'/, "放弃这一轮要返回 'skipped'——外层 .then 只在 'sent' 时推进标记");
  assert.doesNotMatch(call, /markCool\(/, 'skipped 不许加冷却（一次清单读不到不该冷却 15 分钟）');
});
