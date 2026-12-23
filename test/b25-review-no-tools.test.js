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

/**
 * 从 `src/host.js` 真实切片加载 `reviewTurn` / `pluginFilterTurn`（去掉 TS 类型的产物可直接执行），
 * 依赖通过 `with (sandbox)` 注入：队列与 `runNoToolStream` 用 `src/review.js` 的真实实现。
 */
async function loadHostTurns(overrides = {}) {
  const reviewMod = await import('../src/review.js');
  const { pickModelFor } = await import('../src/model-pick.js');
  const { usageFromStreamChunk } = await import('../src/ext-llm.js');
  const { createModelAvailability, ModelUnavailable } = await import('../src/model-availability.js');
  const src = readSrc('src/host.js');
  const body = `${reviewSeg(src)}\n${filterSeg(src)}`;
  const realMa = createModelAvailability({});
  const cfg = { review: {}, model: { default: { provider: 'p-def', model: 'm-def' } } };
  const sandbox = {
    reviewQueue: reviewMod.createReviewQueue(),
    pluginFilterQueue: reviewMod.createReviewQueue(),
    timers: { after: (fn, ms) => setTimeout(fn, ms), every: () => null, clearAll() {}, size: () => 0 },
    ctx: { get: () => null },
    cfg,
    log: { warn() {}, debug() {} },
    modelStateOf: (chatId, kind) => ({
      effective: pickModelFor({
        byChat: cfg.model?.byChat, byKind: cfg.model?.byKind, defaultSel: cfg.model?.default,
        chatId, kind, globalSel: null,
      }),
    }),
    pickModelFor,
    parseReviewModel: reviewMod.parseReviewModel,
    REVIEW_SYSTEM_PROMPT: reviewMod.REVIEW_SYSTEM_PROMPT,
    runNoToolStream: reviewMod.runNoToolStream,
    usageFromStreamChunk,
    usage: { recordOnce() {} },
    modelAvailability: realMa,
    ModelUnavailable,
    ...overrides,
  };
  const make = new Function('sandbox', `with (sandbox) { return (function() { ${body}\n return { reviewTurn, pluginFilterTurn }; })(); }`);
  return make(sandbox);
}

/** 剥掉块注释（保留字符串字面量）：正向断言与负向断言都跑在真实代码上，防「写进注释」冒充接线 */
const stripBlockComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, ' ');

test('T7 reviewTurn 直调契约：走无工具流 helper，不传工具参数、不走 turns.run 或 agent 会话', async () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const seg = stripBlockComments(reviewSeg(readSrc(rel)));
    assert.match(seg, /async function reviewTurn\(prompt, \{ timeoutMs = 4000, onStart = null, signal = null \}/, `${rel} 保留签名与切片标记`);
    assert.match(seg, /runNoToolStream\(llm, params,/, `${rel} reviewTurn 必须调用 runNoToolStream 直调 helper`);
    assert.match(seg, /system:\s*REVIEW_SYSTEM_PROMPT/, `${rel} 独立 system 角色提示传给直调参数`);
    assert.match(seg, /ctx\.get\?\.\('llm'\)/, `${rel} llm 必须在使用时从 ctx.get('llm') 现取`);
    assert.doesNotMatch(seg, /\bturns\.run\s*\(/, `${rel} 不得再走 turns.run 会话回合`);
    assert.doesNotMatch(seg, /\btools\s*:/, `${rel} 不得出现 tools: 工具数组参数`);
    assert.doesNotMatch(seg, /toolHistory/, `${rel} 不得传 toolHistory`);
    assert.doesNotMatch(seg, /\bagentFor\s*\(|\brestrictTurnTools\s*\(|\brecordSessionTurn\s*\(|model\.select\s*\(/, `${rel} 不再建会话/收工具/改会话模型`);
    assert.match(seg, /modelAvailability\.modelFailure\(reviewProvider,\s*e\)/, `${rel} 保留 modelFailure 凭据归因`);
  }
  /** helper 本体契约（ts-src 与 src 两域）：本体里真调 llm.stream(params) 且发送前校验工具参数 */
  for (const rel of ['ts-src/review.ts', 'src/review.js']) {
    const raw = readSrc(rel);
    const helper = stripBlockComments(sliceBetween(raw, 'function runNoToolStream(', 'export function parseReviewJson', 'runNoToolStream'));
    assert.match(helper, /llm\.stream\(params\)/, `${rel} helper 本体必须直调 llm.stream(params)`);
    assert.match(helper, /params\.tools\s*!=\s*null/, `${rel} helper 发送前必须检查 tools`);
    assert.match(helper, /collectNoToolStream\(/, `${rel} helper 必须走 collectNoToolStream 收流`);
    assert.doesNotMatch(helper, /turns\.run\(/, `${rel} helper 不得调 turns.run`);
  }
});

test('T8 pluginFilterTurn 直调契约：走无工具流 helper，system 独立传参、不拼 user、不走 turns.run', async () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const seg = stripBlockComments(filterSeg(readSrc(rel)));
    assert.match(seg, /runNoToolStream\(llm, params,/, `${rel} pluginFilterTurn 必须调用 runNoToolStream 直调 helper`);
    assert.match(seg, /system,/, `${rel} input.system 独立作为 system 参数`);
    assert.match(seg, /content:\s*\[\{\s*type:\s*'text',\s*text:\s*user\s*\}\]/, `${rel} input.user 单独作为唯一 user 消息文本`);
    assert.doesNotMatch(seg, /\bturns\.run\s*\(/, `${rel} 不得再走 turns.run`);
    assert.doesNotMatch(seg, /\btools\s*:/, `${rel} 不得出现 tools: 工具数组参数`);
    assert.doesNotMatch(seg, /\$\{system\}\\n\\n\$\{user\}/, `${rel} 不得再把 system+user 拼成一个 user 字符串`);
    assert.doesNotMatch(seg, /\bagentFor\s*\(|\brestrictTurnTools\s*\(|\brecordSessionTurn\s*\(/, `${rel} 不再建会话/收工具`);
    assert.match(seg, /modelAvailability\.modelFailure\(filterProvider,\s*e\)/, `${rel} 保留 modelFailure 凭据归因`);
    assert.match(seg, /kind:\s*'timeout'/, `${rel} 保留排队超时 kind:'timeout' 契约`);
  }
});

test('T9 队列与释放契约：两函数均 acquire(waitMs) 排队并在 finally 里 release() 恰好一次', async () => {
  for (const [label, pick, queueName] of [['reviewTurn', reviewSeg, 'reviewQueue'], ['pluginFilterTurn', filterSeg, 'pluginFilterQueue']]) {
    for (const rel of ['ts-src/host.ts', 'src/host.js']) {
      const seg = stripBlockComments(pick(readSrc(rel)));
      assert.ok(seg.includes(`${queueName}.acquire(waitMs)`), `${rel} ${label}：必须调 ${queueName}.acquire(waitMs)`);
      assert.match(seg, /Math\.max\(200, Math\.floor\(/, `${rel} ${label}：保留 waitMs ≥200 的有界等待`);
      const releaseHits = seg.match(/\brelease\(\)/g) || [];
      assert.equal(releaseHits.length, 1, `${rel} ${label}：release() 只调一次`);
      const relAt = seg.indexOf('release();');
      const lastFin = seg.lastIndexOf('finally {');
      assert.ok(lastFin >= 0 && relAt > lastFin && relAt - lastFin < 400, `${rel} ${label}：release() 必须位于最外层 finally 块内`);
      /** 切片末尾确为函数收尾（覆盖完整函数体，不是只切半截） */
      const afterRel = seg.slice(relAt + 'release();'.length);
      assert.ok(afterRel.includes('}') && afterRel.replace(/[}\s]/g, '').length === 0, `${rel} ${label}：release() 后应只剩闭合大括号收尾函数体`);
    }
  }
});

test('T10 usage 契约：无会话直调改走 usage.recordOnce，且只在拿到 billed 用量的 onUsage 回调里记一次', async () => {
  for (const [label, pick, srcVal] of [['reviewTurn', reviewSeg, "'review'"], ['pluginFilterTurn', filterSeg, "'system'"]]) {
    for (const rel of ['ts-src/host.ts', 'src/host.js']) {
      const seg = pick(readSrc(rel));
      assert.equal((seg.match(/recordSessionTurn\(/g) || []).length, 0, `${rel} ${label}：无会话直调不得再调 recordSessionTurn`);
      assert.equal((seg.match(/usage\.recordOnce\(/g) || []).length, 1, `${rel} ${label}：usage.recordOnce 恰好一处`);
      assert.match(seg, /onUsage:\s*\(billed\)\s*=>/, `${rel} ${label}：recordOnce 由 onUsage(billed) 回调触发`);
      const cbIdx = seg.indexOf('onUsage:');
      const recIdx = seg.indexOf('usage.recordOnce(');
      assert.ok(recIdx > cbIdx && recIdx - cbIdx < 250, `${rel} ${label}：usage.recordOnce 位于 onUsage 回调体内`);
      assert.ok(seg.includes(`source: ${srcVal}`), `${rel} ${label}：source 必须为 ${srcVal}`);
      assert.match(seg, /usage:\s*billed\b/, `${rel} ${label}：usage 传 billed 原始量`);
    }
  }
  assert.match(readSrc('src/review.js').slice(readSrc('src/review.js').indexOf('async function collectNoToolStream(')), /if\s*\(billed\s*&&\s*typeof onUsage\s*===\s*'function'\)/, 'collectNoToolStream 仅在拿到非空 billed 时才回调 onUsage');
});

test('T10b 行为级（不靠字符串 includes）：实跑两函数切片，fake llm.stream 收到的请求不含任何 tools/toolHistory 字段', async () => {
  const seen = [];
  const fakeLlm = {
    stream: (params) => {
      seen.push(params);
      return (async function* () {
        yield { type: 'text-delta', text: '{"verdict":"pass","text":"x","dims":[]}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { reviewTurn, pluginFilterTurn } = await loadHostTurns({
    ctx: { get: (name) => (name === 'llm' ? fakeLlm : name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p-def', model: 'm-def' }) } : null) },
  });
  const out1 = await reviewTurn('待审文本', { timeoutMs: 2000, signal: new AbortController().signal });
  const out2 = await pluginFilterTurn({ system: 'S-过滤规则', user: 'U-用户需求' }, { timeoutMs: 2000 });
  assert.equal(out1, '{"verdict":"pass","text":"x","dims":[]}');
  assert.ok(out2.length > 0);
  assert.equal(seen.length, 2);
  for (const p of seen) {
    assert.equal('tools' in p, false, '实收参数不得含 tools 键');
    assert.equal(p.tools, undefined);
    assert.equal('toolHistory' in p, false, '实收参数不得含 toolHistory 键');
    assert.equal(Array.isArray(p.messages) && p.messages.length === 1, true, 'messages 恰好 1 条');
  }
  assert.equal(seen[0].system, (await import('../src/review.js')).REVIEW_SYSTEM_PROMPT);
  assert.equal(seen[1].system, 'S-过滤规则');
  assert.equal(seen[1].messages[0].content[0].text, 'U-用户需求');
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
