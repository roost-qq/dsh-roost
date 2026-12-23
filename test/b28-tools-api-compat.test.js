// 批28 · 258：新内核 ToolsService 工具清单兼容（P0 审核全拦 + P1 收权 fail-open）。
//
// 新版 DSH 内核 `ToolsService` 只有 `get(name, scope?)` / `getAll(scope?)` /
// `restrict(filter)`，没有 `schemas()`。修之前 `permissions.ts` 9 处 `tools.schemas()`
// 直接 `ok:false`，`host.ts` 多处 `typeof t.schemas === 'function' ? t.schemas() : []`
// 静默变空清单：
//   · P0：`reviewTurn` 的 `restrictTurnTools(..., { denyAll:true })` 必失败 →
//     review.ts 归 `model_error` → 默认 tone 档每条 QQ 回复被拦死；
//   · P1：guest/member/白名单收权拿不到清单 → 只 warn 继续跑模型（fail-open）。
//
// 本文件盯四件事：
//   1. 兼容层纯函数：只有 `getAll`（无 `schemas`）时五个 plan* 与 `schemas` 版结果一致；
//      混合形状 / extraNames / 两者皆无 / getAll 抛错 / 空数组 一律 fail-closed；
//   2. 作用域绑定：`getAll` 必须收到 agent 作用域，restrict 转发到原服务；
//   3. P1 行为：getAll-only 的 guest/member deny 覆盖本地写工具并保留说话/记忆工具；
//   4. 源码契约：host 的 reviewOnly / mainDeny / 二次核验 / planByCapabilities /
//      currentPool 与 qq-tool-state / tools 不再直接依赖 `schemas()`；既有接线保留。
//
// 跑法：node --test test/b28-tools-api-compat.test.js

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const NAMES = [
  'qq_send', 'qq_close', 'qq_send_file', 'memory_search', 'memory_note',
  'pwsh', 'write', 'edit', 'bash', 'read', 'roost_task', 'chat_look',
];

/** 旧内核形状：schemas() 返回 {name} 数组 */
const schemasTools = (names = NAMES) => ({ schemas: () => names.map((name) => ({ name })) });

/** 新内核形状：只有 getAll(scope?)，返回 ToolDefinition 形状（含 name）；不含 schemas */
const getAllTools = (names = NAMES, calls = []) => ({
  getAll(scope) {
    calls.push(scope);
    return names.map((name) => ({ name, description: `${name} desc`, execute: async () => '' }));
  },
});

async function loadPerms() {
  return await import('../src/permissions.js');
}

/* ---------------- 1. 兼容层纯函数：getAll-only 与 schemas 版一致 ---------------- */

test('T1 planDenyTools：getAll-only 与 schemas 版结果一致', async () => {
  const { planDenyTools } = await loadPerms();
  const a = planDenyTools(schemasTools());
  const b = planDenyTools(getAllTools());
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual(b.deny, a.deny);
  assert.deepEqual(b.deny, ['qq_send', 'qq_close', 'qq_send_file']);
});

test('T2 planGuestTools：getAll-only 与 schemas 版结果一致（P1 本地写工具全收）', async () => {
  const { planGuestTools } = await loadPerms();
  const a = planGuestTools(schemasTools());
  const b = planGuestTools(getAllTools());
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual([...b.deny].sort(), [...a.deny].sort());
  for (const n of ['pwsh', 'write', 'edit', 'bash', 'memory_note', 'read', 'roost_task']) {
    assert.ok(b.deny.includes(n), `${n} 必须被收走（P1：不能因缺 schemas 变空放行）`);
  }
  for (const n of ['memory_search', 'qq_send', 'qq_close']) {
    assert.ok(!b.deny.includes(n), `${n} 必须保留（GUEST_KEEP_TOOLS）`);
  }
});

test('T3 planNoToolsDeny：getAll-only 与 schemas 版一致（保留 NO_TOOLS_KEEP）', async () => {
  const { planNoToolsDeny, NO_TOOLS_KEEP } = await loadPerms();
  const a = planNoToolsDeny(schemasTools());
  const b = planNoToolsDeny(getAllTools());
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual([...b.deny].sort(), [...a.deny].sort());
  for (const n of NO_TOOLS_KEEP) assert.ok(!b.deny.includes(n), `${n} 是说话三件，不能收`);
  assert.ok(b.deny.includes('pwsh') && b.deny.includes('write') && b.deny.includes('roost_task'));
});

test('T4 planDenyAllTools：getAll-only 与 schemas 版一致（审核轮全部收走，含三件与 roost_task）', async () => {
  const { planDenyAllTools } = await loadPerms();
  const a = planDenyAllTools(schemasTools());
  const b = planDenyAllTools(getAllTools());
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.deepEqual([...b.deny].sort(), [...a.deny].sort());
  for (const n of ['qq_send', 'qq_close', 'qq_send_file', 'roost_task', 'pwsh']) {
    assert.ok(b.deny.includes(n), `${n} 在 denyAll 轮必须被收走`);
  }
});

test('T5 planPersonaTools：getAll-only 与 schemas 版一致（tools: [] 全禁、[a] 只留 a+输出）', async () => {
  const { planPersonaTools } = await loadPerms();
  for (const persona of [[], ['edit'], ['memory_search', 'pwsh']]) {
    const a = planPersonaTools(schemasTools(), persona);
    const b = planPersonaTools(getAllTools(), persona);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.deepEqual([...b.deny].sort(), [...a.deny].sort(), `persona=${JSON.stringify(persona)} 结果应一致`);
  }
  const only = planPersonaTools(getAllTools(), ['edit']);
  assert.ok(!only.deny.includes('edit'), '人格允许的 edit 保留');
  assert.ok(only.deny.includes('pwsh') && only.deny.includes('write'), '未允许的本地写工具收走');
});

/* ---------------- 2. 形状 / extraNames / fail-closed ---------------- */

test('T6 getAll 返回混合形状（字符串 / {name} / {tool:{name}} / 脏项）都能规范化', async () => {
  const { listToolNames, planGuestTools, planDenyAllTools } = await loadPerms();
  const mixed = {
    getAll: () => ['qq_send', { name: 'pwsh' }, { tool: { name: 'edit' } }, {}, null, { name: '' }, 42],
  };
  const names = listToolNames(mixed);
  assert.equal(names.ok, true);
  assert.deepEqual([...names.names].sort(), ['edit', 'pwsh', 'qq_send']);
  const guest = planGuestTools(mixed);
  assert.equal(guest.ok, true);
  assert.deepEqual([...guest.deny].sort(), ['edit', 'pwsh']);
  const all = planDenyAllTools(mixed);
  assert.deepEqual([...all.deny].sort(), ['edit', 'pwsh', 'qq_send']);
});

test('T7 extraNames 并入五个 plan*（getAll-only 同样生效，不重复）', async () => {
  const { planDenyTools, planGuestTools, planNoToolsDeny, planDenyAllTools, planPersonaTools } = await loadPerms();
  const t = getAllTools(['qq_send', 'read']);
  const extra = ['qq_group_info', 'read', '', 'deferred_x'];

  assert.deepEqual(
    planDenyTools(t, ['qq_group_info', 'read'], extra).deny.sort(),
    ['qq_group_info', 'read'],
  );
  const guest = planGuestTools(t, undefined, extra);
  assert.equal(guest.ok, true);
  for (const n of ['qq_group_info', 'deferred_x', 'read']) assert.ok(guest.deny.includes(n));
  assert.equal(guest.deny.filter((n) => n === 'qq_group_info').length, 1, 'extraNames 不重复');

  const no = planNoToolsDeny(t, extra);
  assert.ok(no.deny.includes('qq_group_info') && no.deny.includes('deferred_x'));

  const all = planDenyAllTools(t, extra);
  assert.deepEqual([...all.deny].sort(), ['deferred_x', 'qq_group_info', 'qq_send', 'read'].sort());

  const persona = planPersonaTools(t, ['memory_search'], null, extra);
  assert.equal(persona.ok, true);
  assert.ok(persona.deny.includes('qq_group_info') && persona.deny.includes('read'));
});

test('T8 两个 API 都没有 → 五个 plan* 全部 ok:false，reason 明确提到 schemas/getAll', async () => {
  const { planDenyTools, planGuestTools, planNoToolsDeny, planDenyAllTools, planPersonaTools, readToolSchemas, listToolNames } = await loadPerms();
  for (const bad of [null, undefined, {}, { restrict() {} }, { schemas: 'not-a-fn', getAll: 123 }]) {
    assert.equal(readToolSchemas(bad).ok, false);
    assert.equal(listToolNames(bad).ok, false);
    for (const [label, fn] of [
      ['planDenyTools', () => planDenyTools(bad)],
      ['planGuestTools', () => planGuestTools(bad)],
      ['planNoToolsDeny', () => planNoToolsDeny(bad)],
      ['planDenyAllTools', () => planDenyAllTools(bad)],
      ['planPersonaTools', () => planPersonaTools(bad, [])],
    ]) {
      let r;
      assert.doesNotThrow(() => { r = fn(); }, `${label} 不许抛`);
      assert.equal(r.ok, false, `${label} 必须 fail-closed`);
      assert.match(String(r.reason), /schemas.*getAll|getAll.*schemas/, `${label} reason 应说明两个 API 都缺`);
    }
  }
});

test('T9 getAll 抛错 → ok:false 不抛异常，reason 带原始错误信息', async () => {
  const { planDenyTools, planGuestTools, planNoToolsDeny, planDenyAllTools, planPersonaTools, readToolSchemas } = await loadPerms();
  const boom = { getAll: () => { throw new Error('getAll 炸了'); } };
  assert.equal(readToolSchemas(boom).ok, false);
  assert.match(readToolSchemas(boom).reason, /getAll 炸了/);
  for (const [label, fn] of [
    ['planDenyTools', () => planDenyTools(boom)],
    ['planGuestTools', () => planGuestTools(boom)],
    ['planNoToolsDeny', () => planNoToolsDeny(boom)],
    ['planDenyAllTools', () => planDenyAllTools(boom)],
    ['planPersonaTools', () => planPersonaTools(boom, [])],
  ]) {
    let r;
    assert.doesNotThrow(() => { r = fn(); }, `${label} 不许把异常抛出去`);
    assert.equal(r.ok, false, `${label} 必须 ok:false`);
    assert.match(String(r.reason), /getAll 炸了/);
  }
});

test('T10 getAll 返回空数组 / 非数组 → ok:false（fail-closed，不当作「没东西可禁」）', async () => {
  const { planDenyTools, planGuestTools, planNoToolsDeny, planDenyAllTools, planPersonaTools, listToolNames } = await loadPerms();
  for (const empty of [{ getAll: () => [] }, { getAll: () => null }, { getAll: () => ({}) }, { getAll: () => [{}] }]) {
    const names = listToolNames(empty);
    assert.equal(names.ok, false, '空清单/非数组读不出工具名');
    assert.match(String(names.reason), /空/);
    for (const [label, fn] of [
      ['planDenyTools', () => planDenyTools(empty)],
      ['planGuestTools', () => planGuestTools(empty)],
      ['planNoToolsDeny', () => planNoToolsDeny(empty)],
      ['planDenyAllTools', () => planDenyAllTools(empty)],
      ['planPersonaTools', () => planPersonaTools(empty, [])],
    ]) {
      const r = fn();
      assert.equal(r.ok, false, `${label} 空清单必须 fail-closed`);
      assert.equal(r.nothing, undefined, `${label} 空清单不能标成 nothing:true（那是「没有可收的」而非「读不到」）`);
    }
  }
});

test('T11 优先 schemas()：两者都存在时只调 schemas，不调 getAll', async () => {
  const { listToolNames, readToolSchemas } = await loadPerms();
  let getAllCalls = 0;
  const both = {
    schemas: () => [{ name: 'qq_send' }],
    getAll: () => { getAllCalls += 1; return [{ name: 'pwsh' }]; },
  };
  const read = readToolSchemas(both);
  assert.equal(read.ok, true);
  assert.equal(read.via, 'schemas');
  assert.deepEqual(read.schemas, [{ name: 'qq_send' }]);
  const names = listToolNames(both);
  assert.deepEqual(names.names, ['qq_send']);
  assert.equal(getAllCalls, 0, '有 schemas() 时不得走 getAll()');
});

/* ---------------- 3. 作用域绑定 / P1 行为 ---------------- */

test('T12 readToolSchemas/listToolNames 显式 scope：getAll 收到 agent 作用域', async () => {
  const { readToolSchemas, listToolNames } = await loadPerms();
  const calls = [];
  const agent = { id: 'agent-A' };
  const tools = getAllTools(['qq_send', 'pwsh'], calls);
  const read = readToolSchemas(tools, { scope: agent });
  assert.equal(read.ok, true);
  assert.equal(read.via, 'getAll');
  assert.equal(calls[0], agent, 'getAll 必须收到 agent 作用域（DSH 的 ScopeKey 就是 agent 对象）');
  const names = listToolNames(tools, { scope: agent });
  assert.equal(names.ok, true);
  assert.equal(calls[1], agent);
  assert.deepEqual([...names.names].sort(), ['pwsh', 'qq_send']);
});

test('T13 bindToolScope：getAll() 无参自动带作用域，restrict 转发原服务，形状保持', async () => {
  const { bindToolScope, planGuestTools, planDenyAllTools } = await loadPerms();
  const calls = { getAll: [], restrict: [], off: 0 };
  const agent = { id: 'agent-B' };
  const raw = {
    getAll(scope) { calls.getAll.push(scope); return [{ name: 'qq_send' }, { name: 'pwsh' }, { name: 'write' }]; },
    restrict(arg) { calls.restrict.push({ arg, self: this }); return () => { calls.off += 1; }; },
  };
  const t = bindToolScope(raw, agent);
  assert.equal(typeof t.schemas, 'undefined', '原服务没有 schemas，绑定后也不能凭空多出 schemas');
  assert.equal(typeof t.getAll, 'function');
  assert.equal(typeof t.restrict, 'function');

  const guest = planGuestTools(t);
  assert.equal(guest.ok, true);
  assert.deepEqual([...guest.deny].sort(), ['pwsh', 'write']);
  assert.equal(calls.getAll[0], agent, '绑定后的 getAll() 无参也要把 agent 传给原服务');

  const all = planDenyAllTools(t);
  assert.deepEqual([...all.deny].sort(), ['pwsh', 'qq_send', 'write']);

  const off = t.restrict({ deny: guest.deny });
  assert.deepEqual(calls.restrict[0].arg, { deny: ['pwsh', 'write'] });
  assert.equal(calls.restrict[0].self, raw, 'restrict 必须以原服务为 receiver（DSH 靠 this.ctx 取 agent 作用域）');
  off();
  assert.equal(calls.off, 1);
});

test('T14 P1 回归：假 agent {ctx:{tools:{getAll,restrict}}} 走绑定后收权真实落地（deny 来自清单、非空）', async () => {
  const { bindToolScope, planGuestTools, planPersonaTools, planNoToolsDeny } = await loadPerms();
  const names = ['pwsh', 'write', 'edit', 'bash', 'memory_search', 'qq_send', 'qq_close', 'qq_send_file', 'roost_task'];
  const calls = { restrict: [] };
  const agent = {
    id: 'qq-agent',
    ctx: {
      tools: {
        getAll: (scope) => {
          assert.equal(scope, agent, 'restrictTurnTools 绑定的作用域必须是这个 agent');
          return names.map((name) => ({ name }));
        },
        restrict: (arg) => { calls.restrict.push(arg); return () => {}; },
      },
    },
  };
  const t = bindToolScope(agent.ctx.tools, agent);
  const plan = planGuestTools(t);
  assert.equal(plan.ok, true);
  assert.deepEqual([...plan.deny].sort(), ['bash', 'edit', 'pwsh', 'qq_send_file', 'roost_task', 'write']);
  assert.ok(plan.deny.length >= 4, '不会因无 schemas 变空');
  t.restrict({ deny: plan.deny });
  assert.deepEqual(calls.restrict[0], { deny: plan.deny });

  const no = planNoToolsDeny(t);
  assert.ok(no.ok && no.deny.includes('pwsh') && !no.deny.includes('qq_send'));
  const persona = planPersonaTools(t, [], ['memory_search']);
  assert.equal(persona.ok, true);
  assert.ok(persona.deny.includes('pwsh') && !persona.deny.includes('qq_send'));
});

/* ---------------- 4. 源码契约：其余调用点不再直接依赖 schemas() ---------------- */

function sliceBetween(src, start, end, label) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `找不到切片起点：${label}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `找不到切片终点：${label}`);
  return src.slice(a, b);
}

test('T15 host 源码契约：reviewOnly / mainDeny / planByCapabilities / 二次核验 / currentPool 走兼容层，禁静默 []', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const src = readSrc(rel);
    const restrictFn = sliceBetween(src, 'function restrictTurnTools(', 'async function tightenForSteer', `${rel} restrictTurnTools`);

    assert.match(restrictFn, /bindToolScope\(rawT,\s*agent\)/, `${rel}：restrictTurnTools 必须绑定 agent 作用域`);
    assert.match(restrictFn, /listToolNames\(t\)/, `${rel}：reviewOnly/mainDeny 必须走 listToolNames(t)`);
    assert.doesNotMatch(restrictFn, /typeof t\.schemas === 'function'\s*\?\s*t\.schemas\(\)\s*:\s*\[\]/, `${rel}：不得再静默回退空清单 []`);
    assert.match(restrictFn, /if \(reviewOnly\) \{[\s\S]*?if \(!read\.ok\)\s*\{?\s*return \{ ok: false, reason: `review 轮读不到工具清单/, `${rel}：reviewOnly 读不到清单必须 fail-closed`);
    assert.match(restrictFn, /if \(mainDeny === null\) \{\s*return \{ ok: false, reason: '强制委派读不到工具清单（版本差异）', fatal: true \};/, `${rel}：mainDeny 读不到清单必须 fatal`);
    assert.match(restrictFn, /planForcedMainDeny\(/, `${rel}：mainDeny 仍用实际清单算`);
    // denyAll 仍走 planDenyAllTools + fatal
    const denyAllAt = restrictFn.indexOf('if (denyAll)');
    const reviewOnlyAt = restrictFn.indexOf('if (reviewOnly)');
    assert.ok(denyAllAt > 0 && reviewOnlyAt > denyAllAt, `${rel}：denyAll 仍在 reviewOnly 之前`);
    const denyAllBlock = restrictFn.slice(denyAllAt, reviewOnlyAt);
    assert.match(denyAllBlock, /planDenyAllTools\(t/, `${rel}：denyAll 走兼容层 planDenyAllTools`);
    assert.match(denyAllBlock, /if \(!plan\.ok\)\s+return \{ ok: false, reason: plan\.reason, fatal: true \}/, `${rel}：denyAll 读不到清单 fatal`);

    const capFn = sliceBetween(src, 'function planByCapabilities(', 'function restrictTurnTools(', `${rel} planByCapabilities`);
    assert.match(capFn, /bindToolScope\(rawT,\s*agent\)/, `${rel}：能力策略绑定作用域`);
    assert.match(capFn, /listToolNames\(t\)/, `${rel}：能力策略走兼容层读清单`);
    assert.doesNotMatch(capFn, /typeof t\.schemas !== 'function'\) return null/, `${rel}：能力策略不得因缺 schemas 直接 return null`);

    // 批30（263）起审核与插件过滤改无状态直调 runNoToolStream（不传 tools 参数），不再走会话 restrictTurnTools 二次核验
    const stripC = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const reviewSeg = stripC(sliceBetween(src, 'async function reviewTurn(', 'const reviewLog = createReviewLog(', `${rel} reviewTurn`));
    assert.match(reviewSeg, /runNoToolStream\(/, `${rel}：reviewTurn 走无工具直调 runNoToolStream`);
    assert.match(reviewSeg, /system: REVIEW_SYSTEM_PROMPT/, `${rel}：reviewTurn 传独立审核 system`);
    assert.doesNotMatch(reviewSeg, /turns\.run\(|restrictTurnTools\(|\btools\s*:/, `${rel}：reviewTurn 不再走会话回合或工具参数`);

    const filterSeg = stripC(sliceBetween(src, 'async function pluginFilterTurn(', 'const reviewer = createReviewer(', `${rel} pluginFilterTurn`));
    assert.match(filterSeg, /runNoToolStream\(/, `${rel}：pluginFilterTurn 走无工具直调 runNoToolStream`);
    assert.doesNotMatch(filterSeg, /turns\.run\(|restrictTurnTools\(|\btools\s*:/, `${rel}：pluginFilterTurn 不再走会话回合或工具参数`);

    const poolFn = sliceBetween(src, 'function currentPool()', 'const seen = Object.keys', `${rel} currentPool`);
    assert.match(poolFn, /readToolSchemas\(t,\s*\{ scope: live \}\)/, `${rel}：currentPool 走 readToolSchemas(scope)`);
    assert.doesNotMatch(poolFn, /typeof t\.schemas !== 'function'/, `${rel}：currentPool 不得因缺 schemas 跳过`);
  }
});

test('T16 其余调用点源码契约：qq-tool-state / tools 走兼容层，capabilities/marker-contract 无直接调用', () => {
  for (const rel of ['ts-src/qq-tool-state.ts', 'src/qq-tool-state.js']) {
    const src = readSrc(rel);
    assert.match(src, /readToolSchemas\(agent\?\.ctx\?\.tools,\s*\{ scope: agent \}\)/, `${rel}：registeredToolNames 走兼容层`);
    assert.doesNotMatch(src, /\.schemas\?\.\(\)/, `${rel}：不得再直接 schemas?.()`);
  }
  for (const rel of ['ts-src/tools.ts', 'src/tools.js']) {
    const src = readSrc(rel);
    assert.match(src, /readToolSchemas\(registry,\s*\{ scope: agent \}\)/, `${rel}：占用检测走兼容层`);
    assert.doesNotMatch(src, /typeof registry\.schemas === 'function' \? registry\.schemas\(\) : \[\]/, `${rel}：不得再回退 []`);
  }
  for (const rel of ['ts-src/capabilities.ts', 'ts-src/marker-contract.ts']) {
    const src = readSrc(rel);
    // 这两个文件只有注释提到 schemas()，没有可执行调用（pool 由 host 兼容层读好传入）
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(codeOnly, /\.schemas\s*\(/, `${rel}：不应存在直接的 schemas() 调用`);
  }
});

test('T17 源码契约：全仓 ts-src 可执行 schemas() 调用只留在兼容层 permissions.ts', () => {
  const files = ['host.ts', 'capabilities.ts', 'marker-contract.ts', 'qq-tool-state.ts', 'tools.ts'];
  for (const f of files) {
    const src = readSrc(`ts-src/${f}`);
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(codeOnly, /\.schemas\s*\(/, `ts-src/${f} 仍有直接 .schemas() 调用`);
  }
  const perms = readSrc('ts-src/permissions.ts');
  assert.match(perms, /export function readToolSchemas\(/, 'permissions.ts 必须导出 readToolSchemas');
  assert.match(perms, /export function listToolNames\(/, 'permissions.ts 必须导出 listToolNames');
  assert.match(perms, /export function bindToolScope\(/, 'permissions.ts 必须导出 bindToolScope');
});

test('T18 registeredToolNames：getAll-only 能读出集合；空 schemas 仍返回空 Set（保持旧语义）', async () => {
  const { registeredToolNames } = await import('../src/qq-tool-state.js');
  const agent = {
    ctx: {
      tools: {
        getAll: (scope) => {
          assert.equal(scope, agent);
          return [{ name: 'qq_send' }, { tool: { name: 'qq_close' } }];
        },
      },
    },
  };
  assert.deepEqual([...registeredToolNames(agent)].sort(), ['qq_close', 'qq_send']);
  const empty = { ctx: { tools: { schemas: () => [] } } };
  const set = registeredToolNames(empty);
  assert.ok(set instanceof Set && set.size === 0, '空数组仍返回空 Set（不是 null）');
  assert.equal(registeredToolNames({ ctx: { tools: { getAll: () => { throw new Error('x'); } } } }), null);
});
