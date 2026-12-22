// 批25 · 243：审核轮 / 插件过滤生成轮工具收口必抛修复（denyAll + 还原 + usage 条件记录）。
//
// 修之前：reviewTurn / pluginFilterTurn 都传 noTools:true → 按 NO_TOOLS_KEEP 留三件
// （qq_send / qq_close / qq_send_file）→ 紧接着的二次核验看见还挂着就必抛
// 「审核轮还留着 …」→ review.ts 归 model_error → tone/rewrite 一律 blocked；
// 插件过滤生成轮同样必抛。另外两函数在正常/异常路径都没调 cut.off?.()，
// 长期复用会话的权限层随消息量累积；recordSessionTurn 在必抛路径也空写。
//
// 本文件盯四件事：
//   1. 纯函数 planDenyAllTools：全部工具进 deny（不保留三件，也不保留 roost_task），
//      空清单 / 读不出 / 非法 tools 一律 ok:false（fail-closed）；
//   2. 保持型：planNoToolsDeny 与 NO_TOOLS_KEEP 未改（追问轮语义不动）；
//   3. 接线契约：两函数改传 denyAll:true、不再传 noTools:true；restrictTurnTools 之后
//      有 try/finally 调 cut.off 恰好一次；recordSessionTurn 受 modelStarted 保护；
//      denyAll 分支排在 noTools 之后、reviewOnly / 能力策略之前；
//   4. 行为级：denyAll 的 deny 清单喂给假 tools 后，二次核验的残留集合为空，
//      不再触发「还留着」必抛（与旧 noTools 保留三件形成对照）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** 假的 tools 服务：只实现 schemas()，形状与 DSH 一致（{name} 数组） */
const fakeTools = (names) => ({ schemas: () => names.map((name) => ({ name })) });

const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

/** 取纯函数模块；基线没有 planDenyAllTools 时由各用例断言红，而不是整文件加载失败 */
async function loadPerms() {
  return await import('../src/permissions.js');
}

/** 稳健切片：从 start 标记切到 end 标记（end 必须先于 start 之后出现） */
function sliceBetween(src, start, end, label) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `找不到切片起点：${label}`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `找不到切片终点：${label}`);
  return src.slice(a, b);
}

const reviewSeg = (text) => sliceBetween(text, 'async function reviewTurn(', 'const reviewLog = createReviewLog(', 'reviewTurn');
const filterSeg = (text) => sliceBetween(text, 'async function pluginFilterTurn(', 'const reviewer = createReviewer(', 'pluginFilterTurn');

/* ---------------- 纯函数：planDenyAllTools ---------------- */

test('T1 planDenyAllTools：全部工具进 deny（含三件保留工具与 roost_task），一个都不留', async () => {
  const { planDenyAllTools } = await loadPerms();
  assert.equal(typeof planDenyAllTools, 'function', 'planDenyAllTools 必须是导出的纯函数');
  const all = ['qq_send', 'qq_close', 'qq_send_file', 'roost_task', 'bash', 'memory_search'];
  const r = planDenyAllTools(fakeTools(all));
  assert.equal(r.ok, true);
  assert.deepEqual([...r.deny].sort(), [...all].sort(), 'deny 必须覆盖全部工具，不得保留 NO_TOOLS_KEEP 或 roost_task');
  for (const n of ['qq_send', 'qq_close', 'qq_send_file', 'roost_task']) {
    assert.ok(r.deny.includes(n), `${n} 在 denyAll 轮必须被收走`);
  }
});

test('T2 planDenyAllTools：仅有说话三件时也全部 deny（与 noTools 的 [] 形成对照）', async () => {
  const { planDenyAllTools } = await loadPerms();
  const r = planDenyAllTools(fakeTools(['qq_send', 'qq_close', 'qq_send_file']));
  assert.equal(r.ok, true);
  assert.deepEqual([...r.deny].sort(), ['qq_close', 'qq_send', 'qq_send_file']);
});

test('T3 planDenyAllTools：空清单 / 无内容 → ok:false 且有 reason（fail-closed）', async () => {
  const { planDenyAllTools } = await loadPerms();
  for (const t of [fakeTools([]), { schemas: () => null }, { schemas: () => [{}] }]) {
    const r = planDenyAllTools(t);
    assert.equal(r.ok, false, '报不出清单就是「禁不掉」，不能当成「没东西可禁」');
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length > 0);
  }
});

test('T4 planDenyAllTools：extraNames 并入 deny（含预知 deferred 名）', async () => {
  const { planDenyAllTools } = await loadPerms();
  const r = planDenyAllTools(fakeTools(['bash']), ['qq_send', 'roost_task', 'deferred_x', '']);
  assert.equal(r.ok, true);
  assert.deepEqual([...r.deny].sort(), ['bash', 'deferred_x', 'qq_send', 'roost_task']);
});

test('T5 planDenyAllTools：非法 tools 对象 / schemas 抛错 → ok:false，不把异常抛出去', async () => {
  const { planDenyAllTools } = await loadPerms();
  for (const bad of [null, undefined, {}, { schemas: 'not-a-fn' }, { schemas: 123 }]) {
    let r;
    assert.doesNotThrow(() => { r = planDenyAllTools(bad); }, '非法 tools 不许抛');
    assert.equal(r.ok, false);
    assert.ok(String(r.reason).length > 0);
  }
  const boom = { schemas: () => { throw new Error('schemas 炸了'); } };
  let r;
  assert.doesNotThrow(() => { r = planDenyAllTools(boom); });
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /schemas 炸了/);
});

test('T6 保持型：planNoToolsDeny 仍保留三件、NO_TOOLS_KEEP 未改（追问轮语义不动）', async () => {
  const { planNoToolsDeny, NO_TOOLS_KEEP, planDenyAllTools } = await loadPerms();
  assert.deepEqual(NO_TOOLS_KEEP, ['qq_send', 'qq_close', 'qq_send_file']);
  assert.equal(typeof planDenyAllTools, 'function');
  const r = planNoToolsDeny(fakeTools(['bash', 'qq_send', 'qq_close', 'qq_send_file', 'roost_task']));
  assert.equal(r.ok, true);
  assert.deepEqual([...r.deny].sort(), ['bash', 'roost_task'], 'noTools 仍只收走非说话工具');
  const only = planNoToolsDeny(fakeTools(['qq_send', 'qq_close', 'qq_send_file']));
  assert.deepEqual(only, { ok: true, deny: [] }, 'noTools 下只剩说话三件时 deny 为空');
});

/* ---------------- 源码契约：接线（ts-src 源与 src 产物都核） ---------------- */

test('T7 reviewTurn 接线：改传 denyAll:true、不再传 noTools:true，覆盖两种产物', async () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const seg = reviewSeg(readSrc(rel));
    assert.match(seg, /restrictTurnTools\(agent,\s*\{[^}]*\bdenyAll:\s*true\b/, `${rel} reviewTurn 必须传 denyAll: true`);
    assert.doesNotMatch(seg, /noTools:\s*true/, `${rel} reviewTurn 不得再传 noTools: true`);
    assert.match(seg, /if \(!cut\?\.ok\)\s+throw new Error/, '限制没落地仍 fail-closed 抛错');
    assert.match(seg, /审核轮还留着/, '二次核验（残留三件检查）必须保留');
    assert.match(seg, /审核轮工具限制没落地/, '原有失败文案保留');
  }
});

test('T8 pluginFilterTurn 接线：改传 denyAll:true、不再传 noTools:true，覆盖两种产物', async () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const seg = filterSeg(readSrc(rel));
    assert.match(seg, /restrictTurnTools\(agent,\s*\{[^}]*\bdenyAll:\s*true\b/, `${rel} pluginFilterTurn 必须传 denyAll: true`);
    assert.doesNotMatch(seg, /noTools:\s*true/, `${rel} pluginFilterTurn 不得再传 noTools: true`);
    assert.match(seg, /if \(!cut\?\.ok\)\s+throw new Error/, '限制没落地仍 fail-closed 抛错');
    assert.match(seg, /插件过滤轮还留着/, '二次核验必须保留');
    assert.match(seg, /插件过滤轮工具限制没落地/, '原有失败文案保留');
  }
});

test('T9 还原契约：两函数在 restrictTurnTools 之后用 try/finally 调 cut.off 恰好一次，且位于模型调用之后', async () => {
  for (const [label, pick] of [['reviewTurn', reviewSeg], ['pluginFilterTurn', filterSeg]]) {
    for (const rel of ['ts-src/host.ts', 'src/host.js']) {
      const seg = pick(readSrc(rel));
      const restrictAt = seg.indexOf('restrictTurnTools(agent,');
      assert.ok(restrictAt > 0, `${rel} ${label}：找不到 restrictTurnTools 调用`);
      const offHits = seg.match(/cut\?\.off\?\.\(\)/g) || [];
      assert.equal(offHits.length, 1, `${rel} ${label}：cut?.off?.() 必须恰好出现一次（正常/异常都只还原一次）`);
      const offAt = seg.indexOf('cut?.off?.()');
      const runAt = seg.indexOf('turns.run(');
      assert.ok(runAt > restrictAt, `${rel} ${label}：turns.run 必须在 restrictTurnTools 之后`);
      assert.ok(offAt > runAt, `${rel} ${label}：off 调用必须在模型调用之后的 finally 里，不是提前调`);
      /** 紧邻的 try/finally：off 调用前最近一个 finally，且离它不远（在同一 finally 块内） */
      const finBefore = seg.lastIndexOf('finally {', offAt);
      assert.ok(finBefore > runAt, `${rel} ${label}：off 调用必须在 turns.run 之后的 finally 块中`);
      assert.ok(offAt - finBefore < 500, `${rel} ${label}：off 调用要紧跟在 finally 块里`);
      /** 保护二次核验与模型调用的外层 try 存在：restrict 后先 let modelStarted 再 try */
      const flagAt = seg.indexOf('let modelStarted = false');
      assert.ok(flagAt > restrictAt && flagAt < runAt, `${rel} ${label}：restrict 之后、turns.run 之前要声明 modelStarted`);
      assert.match(seg.slice(flagAt, runAt), /\btry\s*\{/, `${rel} ${label}：modelStarted 之后要有 try 包住核验与模型调用`);
    }
  }
});

test('T10 usage 契约：recordSessionTurn 受 modelStarted 条件保护，且 modelStarted=true 在 turns.run 前', async () => {
  for (const [label, pick] of [['reviewTurn', reviewSeg], ['pluginFilterTurn', filterSeg]]) {
    for (const rel of ['ts-src/host.ts', 'src/host.js']) {
      const seg = pick(readSrc(rel));
      const recHits = seg.match(/recordSessionTurn\(/g) || [];
      assert.equal(recHits.length, 1, `${rel} ${label}：recordSessionTurn 应只有一处调用`);
      assert.match(
        seg,
        /if\s*\(modelStarted\)\s*\{\s*await recordSessionTurn\(/,
        `${rel} ${label}：recordSessionTurn 必须包在 if (modelStarted) 里（必抛/未调模型不写 usage）`,
      );
      const setAt = seg.search(/modelStarted\s*=\s*true/);
      const runAt = seg.indexOf('turns.run(');
      assert.ok(setAt > 0 && setAt < runAt, `${rel} ${label}：modelStarted=true 必须在 turns.run 之前`);
      assert.ok((seg.match(/modelStarted\s*=\s*true/g) || []).length === 1, `${rel} ${label}：modelStarted 置真只有一处`);
    }
  }
});

test('T11 restrictTurnTools denyAll 分支：调 planDenyAllTools、fatal 语义、排在 noTools 后 reviewOnly/能力策略前', async () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const src = readSrc(rel);
    const fnStart = src.indexOf('function restrictTurnTools(');
    assert.ok(fnStart > 0, `${rel}：找不到 restrictTurnTools`);
    const noToolsAt = src.indexOf('if (noTools)', fnStart);
    const denyAllAt = src.indexOf('if (denyAll)', fnStart);
    const reviewOnlyAt = src.indexOf('if (reviewOnly)', fnStart);
    const capAt = src.indexOf('planByCapabilities(agent', fnStart);
    assert.ok(noToolsAt > fnStart && denyAllAt > noToolsAt, `${rel}：denyAll 分支必须排在 noTools 之后`);
    assert.ok(reviewOnlyAt > denyAllAt, `${rel}：denyAll 分支必须排在 reviewOnly 之前`);
    assert.ok(capAt > reviewOnlyAt, `${rel}：能力策略仍在最后（不能被 denyAll 抢位）`);
    const block = src.slice(denyAllAt, reviewOnlyAt);
    assert.match(block, /planDenyAllTools\(/, 'denyAll 必须用 planDenyAllTools');
    assert.match(block, /if \(!plan\.ok\)\s+return \{ ok: false, reason: plan\.reason, fatal: true \}/, '!plan.ok 必须带 fatal:true');
    assert.match(block, /t\.restrict\(\{ deny \}\)/, '正常路径必须真 restrict');
    assert.match(block, /qqToolRegistry\.setDenied\(agent, deny\)/, 'setDenied 必须一起走');
    assert.match(block, /qqToolRegistry\.wrapRestore\(agent, off\)/, 'wrapRestore 必须一起走');
    assert.doesNotMatch(block, /NO_TOOLS_KEEP|planNoToolsDeny/, 'denyAll 分支不得复用 noTools 的保留清单');
    assert.match(block, /fatal: true/, 'restrict 抛错路径也要带 fatal');
    /** noTools 分支保持型（原样还在） */
    const noToolsBlock = src.slice(noToolsAt, denyAllAt);
    assert.match(noToolsBlock, /planNoToolsDeny\(t/, 'noTools 分支仍走 planNoToolsDeny');
  }
});

/* ---------------- 行为级：二次核验不再因保留三件触发 ---------------- */

test('T12 行为：denyAll 的 deny 清单覆盖残留检查工具 → 不再触发「审核轮还留着」，旧 noTools 会触发', async () => {
  const { planDenyAllTools, planNoToolsDeny } = await loadPerms();
  const names = ['qq_send', 'qq_close', 'qq_send_file', 'roost_task', 'bash'];
  const tools = fakeTools(names);

  /** 模拟 apply 的二次核验：schemas() 报「本轮实际挂着」= 全部 − deny */
  const residualDanger = (deny) => {
    const left = tools.schemas()
      .map((s) => String(s?.name ?? s?.tool?.name ?? ''))
      .filter((n) => !deny.includes(n));
    return left.filter((n) => n === 'qq_send' || n === 'qq_close' || n === 'qq_send_file');
  };

  const all = planDenyAllTools(tools);
  assert.equal(all.ok, true);
  assert.deepEqual(residualDanger(all.deny), [], 'denyAll 后无残留 → 二次核验不抛，审核轮可进入模型调用');

  const old = planNoToolsDeny(tools);
  assert.equal(old.ok, true);
  assert.deepEqual(residualDanger(old.deny), ['qq_send', 'qq_close', 'qq_send_file'], '旧 noTools 残留三件 → 对照：必触发「还留着」');
});

test('T13 行为：假 agent 走 denyAll 的 restrict/setDenied/off 路径形状（restrict 收到全量 deny，off 只调一次）', async () => {
  const { planDenyAllTools } = await loadPerms();
  const names = ['qq_send', 'qq_close', 'qq_send_file', 'roost_task'];
  const calls = { restrict: [], off: 0 };
  const tools = {
    schemas: () => names.map((name) => ({ name })),
    restrict: (arg) => { calls.restrict.push(arg); return () => { calls.off += 1; }; },
  };
  const plan = planDenyAllTools(tools);
  assert.equal(plan.ok, true);
  const off = tools.restrict({ deny: plan.deny });
  assert.deepEqual(calls.restrict, [{ deny: ['qq_send', 'qq_close', 'qq_send_file', 'roost_task'] }]);
  off();
  assert.equal(calls.off, 1, 'off 必须恰好还原一次');
});
