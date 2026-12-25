// 014：无工具直调流（`no-tool-stream`）与宿主生成轮切片契约。
//
// 由已删除的逐句审核测试 `b25-review-no-tools` / `b30-review-direct-stream` 迁出仍适用断言：
//   · `runNoToolStream` / `collectNoToolStream` 本体：拒绝工具参数与流内工具块、abort 竞速、
//     挂起 Promise / 同步无限流不饿死事件循环、usage 仅非空回调一次、错误码透传；
//   · `pluginFilterTurn`：既有行为与契约不弱化（system/user 分离、队列、超时、usage 记账）；
//   · `brokerReviewTurn`：代发决断模型回合同样零工具、独立 system、120s 默认预算、modelFailure 归因；
//   · `planDenyAllTools` 纯函数与 `restrictTurnTools` denyAll 分支顺序保持型（denyAll 仍被 systemTurn 使用）。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { runNoToolStream, collectNoToolStream, createNoToolQueue } from '../src/no-tool-stream.js';

const readSrc = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

function sliceBetween(src, start, end, label) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, `找不到切片起点：${label}（${start}）`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `找不到切片终点：${label}（${end}）`);
  return src.slice(a, b);
}
const stripBlockComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, ' ');

const filterSeg = (text) => sliceBetween(text, 'async function pluginFilterTurn(', 'async function brokerReviewTurn(', 'pluginFilterTurn');
const brokerSeg = (text) => sliceBetween(text, 'async function brokerReviewTurn(', 'const brokerReviewRunner = createBrokerReview(', 'brokerReviewTurn');
const fakeTools = (names) => ({ schemas: () => names.map((name) => ({ name })) });

function makeFakeLlm(opts, calls) {
  return {
    stream: (params) => {
      calls.push(params);
      return opts.streamImpl ? opts.streamImpl(params) : textStream(['ok']);
    },
  };
}

function makeFakeCtx(opts, fakeLlm) {
  const globalSel = opts.globalSel !== undefined ? opts.globalSel : { provider: 'p-def', model: 'm-def' };
  return {
    get: (name) => {
      if (name === 'llm') return opts.noLlm ? null : fakeLlm;
      if (name === 'agentDefaultModel') return { currentSelection: () => globalSel };
      return null;
    },
  };
}

function defaultModelStateOf(pickModelFor, cfg) {
  return (chatId, kind) => ({
    effective: pickModelFor({
      byChat: cfg.model?.byChat, byKind: cfg.model?.byKind, defaultSel: cfg.model?.default,
      chatId, kind, globalSel: { provider: 'p-def', model: 'm-def' },
    }),
  });
}

async function loadTurnDeps() {
  const { pickModelFor } = await import('../src/model-pick.js');
  const { usageFromStreamChunk } = await import('../src/ext-llm.js');
  const { createModelAvailability, ModelUnavailable } = await import('../src/model-availability.js');
  const { BROKER_SYSTEM_PROMPT } = await import('../src/broker-review.js');
  return { pickModelFor, usageFromStreamChunk, createModelAvailability, ModelUnavailable, BROKER_SYSTEM_PROMPT };
}

/**
 * 文件级保活/清理：Node 22 测试运行器下 fake `timers.after` 不能 `unref`（否则挂起等超时的
 * Promise 会被记 `cancelledByParent`，NS-10 起整段取消）；但不 `unref` 后成功路径遗留的
 * 长定时器（5s / 默认 120s）会拖住进程退出，所以全部登记、文件结束时统一清掉。
 */
const liveFakeTimers = new Set();
after(() => {
  for (const t of liveFakeTimers) clearTimeout(t);
  liveFakeTimers.clear();
});

async function loadTurns(opts = {}) {
  const { pickModelFor, usageFromStreamChunk, createModelAvailability, ModelUnavailable, BROKER_SYSTEM_PROMPT } = await loadTurnDeps();
  const calls = [];
  const records = [];
  const warns = [];
  const failureProviders = [];
  const timersAfter = opts.timersAfter || [];
  const cfg = { model: { default: { provider: 'p-def', model: 'm-def' }, ...(opts.modelCfg || {}) } };
  const fakeLlm = makeFakeLlm(opts, calls);
  const ctx = makeFakeCtx(opts, fakeLlm);
  const realMa = createModelAvailability({});
  const modelAvailability = {
    ...realMa,
    modelFailure: (provider, e) => { failureProviders.push(provider); return realMa.modelFailure(provider, e); },
  };
  const sandbox = {
    pluginFilterQueue: createNoToolQueue(),
    timers: {
      /**
       * 不 `unref`：生产 `timers.after` 会 unref（不阻进程退出），但 Node 22 测试运行器在
       * 「唯一活跃句柄是 unref 定时器」时会把事件循环判空，挂起的超时 Promise 记
       * `cancelledByParent`（NS-10 起整段被取消；本地 Node 22.23.4 与 CI Node 22 可复现）。
       * 夹具这里只为保活到超时触发，`timersAfter` 与超时语义断言不受影响；遗留定时器由
       * 文件级 `after` 钩子清掉。
       */
      after: (fn, ms) => {
        timersAfter.push(ms);
        const t = setTimeout(() => { liveFakeTimers.delete(t); fn(); }, ms);
        liveFakeTimers.add(t);
        return t;
      },
      every: () => null,
      clearAll() { for (const t of liveFakeTimers) clearTimeout(t); liveFakeTimers.clear(); },
      size: () => liveFakeTimers.size,
    },
    ctx, cfg,
    log: { warn: (m) => warns.push(String(m)), info() {}, debug() {} },
    modelStateOf: opts.modelStateOfImpl || defaultModelStateOf(pickModelFor, cfg),
    pickModelFor, runNoToolStream, BROKER_SYSTEM_PROMPT, usageFromStreamChunk,
    usage: { recordOnce: (row) => { records.push(row); return true; } },
    modelAvailability, ModelUnavailable,
  };
  const src = readSrc('src/host.js');
  const body = `${filterSeg(src)}\n${brokerSeg(src)}`;
  const make = new Function('sandbox', `with (sandbox) { return (function() { ${body}\n return { pluginFilterTurn, brokerReviewTurn }; })(); }`);
  const { pluginFilterTurn, brokerReviewTurn } = make(sandbox);
  return { pluginFilterTurn, brokerReviewTurn, ModelUnavailable, calls, records, warns, failureProviders, timersAfter, sandbox };
}

function textStream(texts, tail = [{ type: 'finish', reason: { kind: 'stop' } }]) {
  return (async function* () {
    for (const t of texts) yield { type: 'text-delta', text: t };
    for (const c of tail) yield c;
  })();
}

/* ---------------- 源码接线契约（pluginFilterTurn / brokerReviewTurn / helper） ---------------- */

test('NS-01 pluginFilterTurn 源码契约：system 独立传参、user 单独、无工具直调、队列与超时释放', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const seg = stripBlockComments(filterSeg(readSrc(rel)));
    assert.match(seg, /runNoToolStream\(llm, params,/, `${rel} 必须调 runNoToolStream`);
    assert.match(seg, /system,/, 'input.system 独立作为 system');
    assert.match(seg, /content:\s*\[\{\s*type:\s*'text',\s*text:\s*user\s*\}\]/, 'input.user 单独作为唯一 user');
    assert.doesNotMatch(seg, /\bturns\.run\s*\(|\btools\s*:|toolHistory|\bagentFor\s*\(|\brestrictTurnTools\s*\(/, '不得走会话或传工具');
    assert.match(seg, /modelAvailability\.modelFailure\(filterProvider,\s*e\)/, '保留 modelFailure 归因');
    assert.match(seg, /kind:\s*'timeout'/, '保留超时 kind:timeout');
    assert.ok(seg.includes('pluginFilterQueue.acquire(waitMs)'), '必须排队 acquire');
    assert.equal((seg.match(/\brelease\(\)/g) || []).length, 1, 'release() 恰好一次');
    assert.equal((seg.match(/usage\.recordOnce\(/g) || []).length, 1, 'usage.recordOnce 恰好一处');
    assert.match(seg, /source:\s*'system'[\s\S]{0,60}extId:\s*'plugin-filter'/, 'usage source system + plugin-filter');
  }
});

test('NS-02 brokerReviewTurn 源码契约：独立短 system、默认 120s、无工具、usage 记 system 而非审核配额', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const seg = stripBlockComments(brokerSeg(readSrc(rel)));
    assert.match(seg, /timeoutMs\s*=\s*120000/, '默认预算 120000ms');
    assert.match(seg, /runNoToolStream\(llm, params,/, '必须走 runNoToolStream');
    assert.match(seg, /system:\s*BROKER_SYSTEM_PROMPT/, '独立 BROKER_SYSTEM_PROMPT');
    assert.doesNotMatch(seg, /\bturns\.run\s*\(|\btools\s*:|toolHistory|quota\.charge/, '不传工具、不走会话、不扣审核配额');
    assert.match(seg, /modelAvailability\.modelFailure\(provider,\s*e\)/, '保留 modelFailure 归因');
    assert.match(seg, /extId:\s*'broker-review'/, '用量挂 broker-review');
  }
  const helperSrc = readSrc('src/no-tool-stream.js');
  const helper = stripBlockComments(sliceBetween(helperSrc, 'export async function runNoToolStream(', 'export function createNoToolQueue', 'runNoToolStream'));
  assert.match(helper, /llm\.stream\(params\)/);
  assert.match(helper, /params\.tools\s*!=\s*null/);
  assert.match(helper, /collectNoToolStream\(/);
  const collector = helperSrc.slice(helperSrc.indexOf('async function collectNoToolStream('));
  assert.match(collector, /if\s*\(billed\s*&&\s*typeof onUsage\s*===\s*'function'\)/, 'collectNoToolStream 仅非空 billed 回调');
});

/* ---------------- runNoToolStream / collectNoToolStream 行为级 ---------------- */

test('NS-03 runNoToolStream：params 带 tools/toolHistory 时发送前抛错，llm.stream 与 onStart 均不触发', async () => {
  for (const extra of [{ tools: [{ name: 'bash' }] }, { toolHistory: { tools: [] } }]) {
    let started = 0;
    let streamed = 0;
    const llm = { stream: () => { streamed += 1; return textStream(['x']); } };
    await assert.rejects(
      runNoToolStream(llm, { provider: 'p', model: 'm', messages: [], ...extra }, { onStart: () => { started += 1; } }),
      /无工具请求中出现了工具/,
    );
    assert.equal(streamed, 0);
    assert.equal(started, 0);
  }
  await assert.rejects(runNoToolStream(null, { messages: [] }), /没有暴露 llm\.stream/);
});

test('NS-04 流内各形态工具块一律拒绝且不返回半截文本', async () => {
  const tails = [
    [{ type: 'tool-call', id: 't1', name: 'qq_send' }],
    [{ type: 'block-end', index: 1, block: { type: 'tool-call', id: 't2', name: 'bash' } }],
    [{ type: 'finish', reason: { kind: 'tool-calls' } }],
    [{ type: 'block-start', index: 0, blockType: 'tool-call' }],
    [{ type: 'tool-call-delta', index: 0, id: 't', argumentsDelta: '{}' }],
  ];
  for (const tail of tails) {
    await assert.rejects(
      runNoToolStream({ stream: () => textStream(['half'], [...tail, { type: 'finish', reason: { kind: 'stop' } }]) }, { messages: [] }),
      /无工具回合拒绝模型的工具调用/,
    );
  }
});

test('NS-05 finish error/aborted 与外部 signal 取消：抛错不返半截，error 带 code', async () => {
  await assert.rejects(
    runNoToolStream({ stream: () => textStream([''], [{ type: 'finish', reason: { kind: 'error', failure: { message: 'rate limited', code: 'RATE_LIMIT' } } }]) }, { messages: [] }),
    (e) => e.message === 'rate limited' && e.code === 'RATE_LIMIT',
  );
  await assert.rejects(
    runNoToolStream({ stream: () => textStream(['partial'], [{ type: 'finish', reason: { kind: 'aborted', failure: { message: 'aborted' } } }]) }, { messages: [] }),
    (e) => e?.name === 'AbortError',
  );
  const c = new AbortController();
  c.abort();
  let called = 0;
  await assert.rejects(
    runNoToolStream({ stream: () => { called += 1; return textStream(['x']); } }, { messages: [] }, { signal: c.signal }),
    (e) => e?.name === 'AbortError',
  );
  assert.equal(called, 0, '已 abort 不发起 stream');
});

test('NS-06 流中途（next 挂起中）abort：本地循环及时退出且关闭迭代器，生成器 finally 执行', async () => {
  let closed = false;
  const ctrl = new AbortController();
  const stream = {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      if (!this._sent) { this._sent = true; return { done: false, value: { type: 'text-delta', text: 'pa' } }; }
      return new Promise(() => {});
    },
    async return() { closed = true; return { done: true }; },
  };
  const t0 = Date.now();
  const p = assert.rejects(runNoToolStream({ stream: () => stream }, { messages: [] }, { signal: ctrl.signal }), (e) => e?.name === 'AbortError');
  setTimeout(() => ctrl.abort(), 40);
  await p;
  assert.ok(Date.now() - t0 < 1000, 'abort 后及时退出');
  assert.equal(closed, true);

  let genFinally = false;
  const c2 = new AbortController();
  const p2 = assert.rejects(runNoToolStream({
    stream: (params) => (async function* () {
      try {
        yield { type: 'text-delta', text: 'partial' };
        await new Promise((resolve) => params.signal.addEventListener('abort', resolve, { once: true }));
      } finally { genFinally = true; }
    })(),
  }, { signal: c2.signal }, { signal: c2.signal }), (e) => e?.name === 'AbortError');
  setTimeout(() => c2.abort(), 40);
  await p2;
  assert.equal(genFinally, true);
});

test('NS-07 usage 口径：仅拿到非空 usage 时 onUsage 回调一次（异常/工具拒绝无 usage 不回调）', async () => {
  let bills = 0;
  const u = (chunk) => chunk?.type === 'usage' ? chunk.usage : null;
  const out = await runNoToolStream({
    stream: () => textStream(['ok'], [
      { type: 'usage', usage: { output: 5 } },
      { type: 'usage', usage: { output: 12 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]),
  }, { messages: [] }, { usageFromChunk: u, onUsage: () => { bills += 1; } });
  assert.equal(out, 'ok');
  assert.equal(bills, 1);

  bills = 0;
  await assert.rejects(runNoToolStream({
    stream: () => textStream([''], [{ type: 'tool-call', name: 'bash' }]),
  }, { messages: [] }, { usageFromChunk: u, onUsage: () => { bills += 1; } }));
  assert.equal(bills, 0);
});

test('NS-08 createNoToolQueue：串行执行、超时自动放门且后续调用不堵死', async () => {
  const q = createNoToolQueue();
  const order = [];
  const r1 = await q.acquire(100);
  const p2 = q.acquire(500).then((rel) => { order.push(2); rel(); });
  setTimeout(() => { order.push(1); r1(); }, 20);
  await p2;
  assert.deepEqual(order, [1, 2]);

  const hold = await q.acquire(100);
  await assert.rejects(q.acquire(30), (e) => e?.code === 'NO_TOOL_QUEUE_BUSY');
  hold(); // 迟到释放也不影响新获取的门
  const r3 = await q.acquire(100);
  r3();
});

/* ---------------- pluginFilterTurn 与 brokerReviewTurn 行为切片 ---------------- */

test('NS-09 pluginFilterTurn：input.system 进 system、user 单独、无 tools，模型收到参数干净', async () => {
  const env = await loadTurns({ streamImpl: () => textStream(['session.kind === "group"']) });
  const out = await env.pluginFilterTurn({ system: 'SYS-过滤角色-9f2c', user: 'U-过滤链接-4a81' }, { timeoutMs: 5000 });
  assert.equal(out, 'session.kind === "group"');
  const p = env.calls[0];
  assert.equal(p.system, 'SYS-过滤角色-9f2c');
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].content[0].text, 'U-过滤链接-4a81');
  assert.equal('tools' in p, false);
  assert.equal('toolHistory' in p, false);

  const envStr = await loadTurns();
  await envStr.pluginFilterTurn('纯字符串输入', { timeoutMs: 5000 });
  assert.equal(envStr.calls[0].messages[0].content[0].text, '纯字符串输入');
  assert.ok(envStr.calls[0].system.length > 0);
});

test('NS-10 pluginFilterTurn：工具块拒绝与凭据错归因 ModelUnavailable，超时与排队超时均 kind:timeout', async () => {
  const envTool = await loadTurns({ streamImpl: () => textStream([''], [{ type: 'tool-call', name: 'bash' }]) });
  await assert.rejects(envTool.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 5000 }), /无工具回合拒绝模型的工具调用/);

  const envCred = await loadTurns({
    streamImpl: () => textStream([''], [{ type: 'finish', reason: { kind: 'error', failure: { message: 'no API key for provider route p-def', code: 'MISSING_CREDENTIAL' } } }]),
  });
  await assert.rejects(envCred.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 5000 }), (e) => e instanceof envCred.ModelUnavailable);
  assert.deepEqual(envCred.failureProviders, ['p-def']);

  let closed = false;
  const envT = await loadTurns({
    streamImpl: (p) => (async function* () {
      try {
        yield { type: 'text-delta', text: 'session.' };
        await new Promise((resolve) => p.signal.addEventListener('abort', resolve, { once: true }));
      } finally { closed = true; }
    })(),
  });
  await assert.rejects(envT.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 350 }), (e) => e?.kind === 'timeout');
  assert.equal(closed, true);

  const rel = await envT.sandbox.pluginFilterQueue.acquire(100);
  try {
    const before = envT.calls.length;
    await assert.rejects(envT.pluginFilterTurn({ system: 's', user: 'u2' }, { timeoutMs: 400 }), (e) => e?.kind === 'timeout');
    assert.equal(envT.calls.length, before);
  } finally { rel(); }
});

test('NS-11 pluginFilterTurn usage 与对抗回归：有 usage 记一次；无 usage 不记；Promise 型流超时可打断；modelStateOf 抛错回落', async () => {
  const envU = await loadTurns({
    streamImpl: () => textStream(['false'], [{ type: 'usage', usage: { inputTokens: 55, outputTokens: 12 } }, { type: 'finish', reason: { kind: 'stop' } }]),
  });
  await envU.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 5000 });
  assert.equal(envU.records.length, 1);
  assert.equal(envU.records[0].source, 'system');
  assert.equal(envU.records[0].extId, 'plugin-filter');
  assert.deepEqual(envU.records[0].usage, { uncached: 55, cacheRead: 0, cacheWrite: 0, output: 12 });

  const envNo = await loadTurns();
  await envNo.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 5000 });
  assert.equal(envNo.records.length, 0);

  const envHang = await loadTurns({ streamImpl: () => new Promise(() => {}) });
  const t0 = Date.now();
  await assert.rejects(envHang.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 300 }), (e) => e?.kind === 'timeout');
  assert.ok(Date.now() - t0 < 1200);

  const envFallback = await loadTurns({ modelStateOfImpl: () => { throw new Error('boom'); }, modelCfg: { default: {} }, globalSel: { provider: 'p-global', model: 'm-global' } });
  await envFallback.pluginFilterTurn({ system: 's', user: 'u' }, { timeoutMs: 2000 });
  assert.equal(envFallback.calls[0].provider, 'p-global');
  assert.equal(envFallback.calls[0].model, 'm-global');
});

test('NS-12 brokerReviewTurn 行为：独立 BROKER_SYSTEM_PROMPT、120s 默认定时器、只回文本、usage 记 system/broker-review', async () => {
  const env = await loadTurns({
    streamImpl: () => textStream(['原样'], [{ type: 'usage', usage: { inputTokens: 20, outputTokens: 2 } }, { type: 'finish', reason: { kind: 'stop' } }]),
  });
  const out = await env.brokerReviewTurn('判定这条');
  assert.equal(out, '原样');
  assert.equal(env.timersAfter[0], 120000, '默认超时预算 120000ms');
  const p = env.calls[0];
  assert.equal('tools' in p, false);
  assert.equal('toolHistory' in p, false);
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].content[0].text, '判定这条');
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].source, 'system');
  assert.equal(env.records[0].extId, 'broker-review');

  const envSlow = await loadTurns({
    streamImpl: (params) => (async function* () {
      await new Promise((resolve) => params.signal.addEventListener('abort', resolve, { once: true }));
      yield { type: 'text-delta', text: 'late' };
    })(),
  });
  await assert.rejects(envSlow.brokerReviewTurn('x', { timeoutMs: 60 }), (e) => e?.kind === 'timeout');
});

test('NS-13 对抗：同步无限可迭代不会饿死事件循环，abort 定时器仍能触发退出', async () => {
  let closed = false;
  const ctrl = new AbortController();
  const t0 = Date.now();
  const p = assert.rejects(runNoToolStream({
    stream: () => ({
      [Symbol.iterator]() { return this; },
      next() { return { done: false, value: { type: 'text-delta', text: '.' } }; },
      return() { closed = true; return { done: true }; },
    }),
  }, { messages: [] }, { signal: ctrl.signal }), (e) => e?.name === 'AbortError');
  setTimeout(() => ctrl.abort(), 40);
  await p;
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(closed, true);
});

test('NS-14 collectNoToolStream 非流对象直接抛错且摘监听', async () => {
  await assert.rejects(collectNoToolStream(123, {}), /未返回可迭代流/);
});

/* ---------------- 保持型：planDenyAllTools / restrictTurnTools denyAll（systemTurn 等仍在用） ---------------- */

test('NS-15 planDenyAllTools：全部工具进 deny（不保留三件与 roost_task），异常/空清单 fail-closed', async () => {
  const { planDenyAllTools, planNoToolsDeny, NO_TOOLS_KEEP } = await import('../src/permissions.js');
  const all = ['qq_send', 'qq_close', 'qq_send_file', 'roost_task', 'bash', 'memory_search'];
  const r = planDenyAllTools(fakeTools(all));
  assert.equal(r.ok, true);
  assert.deepEqual([...r.deny].sort(), [...all].sort());

  for (const bad of [{ schemas: () => [] }, { schemas: () => { throw new Error('schemas 炸了'); } }]) {
    const br = planDenyAllTools(bad);
    assert.equal(br.ok, false);
  }
  assert.deepEqual(NO_TOOLS_KEEP, ['qq_send', 'qq_close', 'qq_send_file']);
  assert.deepEqual([...planNoToolsDeny(fakeTools(['bash', 'qq_send'])).deny], ['bash'], 'noTools 仍只收非说话工具');
});

test('NS-16 restrictTurnTools denyAll 分支源码顺序与接线未因 014 改变', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const src = readSrc(rel);
    const fnStart = src.indexOf('function restrictTurnTools(');
    const noToolsAt = src.indexOf('if (noTools)', fnStart);
    const denyAllAt = src.indexOf('if (denyAll)', fnStart);
    const reviewOnlyAt = src.indexOf('if (reviewOnly)', fnStart);
    const capAt = src.indexOf('planByCapabilities(agent', fnStart);
    assert.ok(noToolsAt > fnStart && denyAllAt > noToolsAt && reviewOnlyAt > denyAllAt && capAt > reviewOnlyAt);
    const block = src.slice(denyAllAt, reviewOnlyAt);
    assert.match(block, /planDenyAllTools\(/);
    assert.match(block, /fatal:\s*true/);
    assert.match(block, /qqToolRegistry\.wrapRestore\(agent, off\)/);
  }
});
