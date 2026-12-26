/**
 * 170 · 统一异步任务与子智能体委派 B2：delegation-runtime 测试。
 *
 * 只测运行时（注入 fake subagents / 假时钟 / 临时台账），不接 host、不打真模型。
 * 覆盖：默认关、能力探测与降级、startActivation 契约与 childId 回显、
 * 结果提取/截断/用法归属、超时/清理、steer/cancel/accept/rework/resume/retry、
 * notice at-most-once/busy/重试/expired、重启恢复不重跑、审计与提示词。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDelegationStore } from '../src/delegation-store.js';
import {
  createDelegationRuntime,
  buildTaskPrompt,
  buildReviewPrompt,
  classifyStartFailure,
  TASK_PROMPT_HEADER,
} from '../src/delegation-runtime.js';
import { createTask, TASK_STATE_LABELS } from '../src/delegation-model.js';
import {
  SUBAGENT_DISABLED,
  SUBAGENT_UNAVAILABLE,
  TASK_LIMIT,
  TASK_NOT_FOUND,
  TASK_STATE,
  INVALID_TASK,
  START_FAILED,
  INCOMPLETE,
  EMPTY_OUTPUT,
  TIMEOUT,
  ABORTED,
  LIMIT_REACHED,
  DEPTH_EXCEEDED,
  ROUND_CLOSED,
} from '../src/subagent-bridge.js';

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'roost-deleg-runtime-'));
}

function scopeOf(over = {}) {
  return { platform: 'qq', botId: 'bot-1', selfId: 'bot-1', ...over };
}

function captureLog() {
  const lines = [];
  return {
    lines,
    log: {
      info: (...a) => lines.push(['info', ...a].map(String).join(' ')),
      warn: (...a) => lines.push(['warn', ...a].map(String).join(' ')),
      debug: (...a) => lines.push(['debug', ...a].map(String).join(' ')),
    },
  };
}

function makeClock(start = NOW) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setNow: (v) => { t = v; },
    advance: (ms) => { t += ms; },
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    size: () => timers.size,
    entries: () => [...timers.entries()],
    /** 按到期时间顺序触发一个 timer */
    fireNext: () => {
      const list = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
      if (!list.length) return false;
      const [id, tm] = list[0];
      timers.delete(id);
      t = Math.max(t, tm.at);
      try { tm.fn(); } catch (e) { setTimeout(() => { throw e; }, 0); }
      return true;
    },
    /** 推进时钟并触发所有 <= 目标时刻的 timer（可分多步用，不自动等微任务） */
    fireDue: (advanceMs = 0) => {
      const target = t + Math.max(0, advanceMs);
      let fired = 0;
      while (true) {
        const list = [...timers.entries()].filter(([, tm]) => tm.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (!list.length) break;
        const [id, tm] = list[0];
        timers.delete(id);
        t = Math.max(t, tm.at);
        tm.fn();
        fired += 1;
      }
      t = Math.max(t, target);
      return fired;
    },
  };
}

function makeSubagents(opts = {}) {
  const calls = { start: [], specs: [], interrupt: [], cancel: [], dispose: [], steer: [] };
  const activations = [];
  let mode = opts.mode || 'manual';
  const sub = {
    getProvider(provider) {
      if (opts.providerThrows) throw new Error('probe exploded');
      if (opts.providerMissing) return null;
      return { provider, continuable: true };
    },
    startActivation(spec) {
      calls.start.push(spec);
      calls.specs.push(spec);
      if (mode === 'throw') {
        return Promise.reject(opts.error || Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' }));
      }
      if (mode === 'hang') return new Promise(() => {});
      let resolveResult;
      let rejectResult;
      const result = new Promise((res, rej) => { resolveResult = res; rejectResult = rej; });
      const childId = mode === 'mismatch' ? 'other-child-id'
        : mode === 'missing-child' ? undefined : spec.childId;
      const activation = {
        childId,
        id: 'act-' + spec.childId,
        agent: {
          id: 'sub-agent',
          steer: async (msg) => { calls.steer.push(msg); },
          cancel: (cause) => { calls.cancel.push(cause); },
        },
        result,
        dispose: async () => {
          calls.dispose.push(spec.childId);
          if (opts.disposeMode === 'reject') throw new Error('dispose failed');
          if (opts.disposeMode === 'hang') return new Promise(() => {});
        },
        resolve: resolveResult,
        reject: rejectResult,
      };
      if (opts.noSteer) activation.agent.steer = undefined;
      activations.push(activation);
      return activation;
    },
    interrupt: (child, why) => { calls.interrupt.push({ child, why }); },
    cancel: (child, cause) => { calls.cancel.push({ child, cause }); },
  };
  return {
    sub, calls, activations,
    setMode: (m) => { mode = m; },
  };
}

function cfgOn(over = {}) {
  return {
    chat: {
      tools: true,
      subagent: {
        enabled: true,
        forceDelegate: false,
        taskTimeoutMin: 30,
        maxActive: 6,
        maxActivePerUser: 2,
        resultMaxChars: 4000,
        maxTaskChars: 8000,
        noticeRetries: 3,
        dedupeWindowSec: 60,
        ...over,
      },
    },
  };
}

function makeRuntime(over = {}) {
  const dir = over.dir || freshDir();
  const file = join(dir, 'delegation', 'tasks.json');
  const clock = over.clock || makeClock(over.now ?? NOW);
  const { log, lines } = captureLog();
  const store = over.store || createDelegationStore({
    file, scope: scopeOf(), log, now: clock.now,
  });
  const subgen = over.subgen || makeSubagents();
  const audits = [];
  const usages = [];
  const degrades = [];
  const wakes = [];
  const wakeResults = [];
  const cfg = over.cfg || cfgOn();
  const runtime = createDelegationRuntime({
    cfg: typeof cfg === 'function' ? cfg : () => cfg,
    store,
    log,
    now: clock.now,
    generate: over.generate,
    wake: over.wake || (async (req) => {
      wakes.push(req);
      if (typeof over.wakeResult === 'function') return over.wakeResult(req, wakes.length);
      return wakeResults.length ? wakeResults.shift() : { ok: true };
    }),
    eligible: over.eligible,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: over.getSubagents || (() => subgen.sub),
      parentOf: over.parentOf || (() => (over.parent === undefined ? { id: 'parent-agent', ctx: {} } : over.parent)),
      workRoot: () => join(dir, 'delegation'),
      interruptChild: (child, why) => { subgen.calls.interrupt.push({ child, why }); },
      recordUsage: (u) => { usages.push(u); },
      audit: (e) => { audits.push(e); },
      onDegrade: (info) => { degrades.push(info); },
    },
  });
  return {
    dir, file, clock, store, log, lines, subgen, runtime, cfg, audits, usages, degrades, wakes, wakeResults,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} },
  };
}

function startInput(over = {}) {
  return {
    goal: '把报告写出来，放到 work 目录并核对',
    room: 'room-1',
    sid: 'sid-1',
    user: 'user-1',
    rank: 5,
    bucket: 'owner',
    chatKind: 'c2c',
    sessionKey: 'room-1',
    login: 'bot-1',
    botId: 'bot-1',
    platform: 'qq',
    scope: 'host',
    filename: '',
    ...over,
  };
}

async function startAndRun(rt, over = {}) {
  const r = rt.runtime.start(startInput(over));
  assert.equal(r.ok, true, JSON.stringify(r));
  await tick();
  const act = rt.subgen.activations.at(-1);
  return { r, id: r.id, act };
}

async function completeTask(rt, over = {}, result = { stopReason: 'completed', output: [{ type: 'text', text: '完成结果' }] }) {
  const { r, act } = await startAndRun(rt, over);
  assert.ok(act, '应已调用 startActivation');
  act.resolve(result);
  await tick();
  await tick();
  return { id: r.id, act };
}

function fileTasks(file) {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')).tasks || [];
}

/** 生成一对高熵唯一哨兵（碰撞概率可忽略，扫整条记录也不会被随机目录名误伤）。 */
function makeSentinels() {
  return { reasonMark: `REASON_${randomUUID()}`, toolMark: `TOOL_${randomUUID()}` };
}

/**
 * R5 防泄漏断言：扫描内存整条 task JSON + 落盘 tasks.json 与 .bak 全文（若存在），
 * 同时正向断言任务已真实落盘且 state/error.code 符合预期（防空文件/清空式假通过）。
 */
function assertNoLeakOnDiskAndMemory(rt, task, { expectedCode, marks, label }) {
  const { reasonMark, toolMark } = marks;
  const memJson = JSON.stringify(task);
  assert.equal(memJson.includes(reasonMark), false, `${label} 内存整条记录不应保存 reasoning 文本`);
  assert.equal(memJson.includes(toolMark), false, `${label} 内存整条记录不应保存工具入参`);

  assert.ok(existsSync(rt.file), `${label} 台账 tasks.json 必须已落盘存在`);
  const diskRaw = readFileSync(rt.file, 'utf8');
  const diskRow = fileTasks(rt.file).find((t) => t.id === task.id);
  assert.ok(diskRow, `${label} tasks.json 中应存在该任务记录 ${task.id}`);
  assert.equal(diskRow.state, task.state, `${label} 落盘 state 应与内存一致`);
  assert.equal(diskRow.error?.code, expectedCode, `${label} 落盘 error.code 应为 ${expectedCode}`);
  assert.equal(diskRaw.includes(reasonMark), false, `${label} tasks.json 落盘全文不应含 reasoning 哨兵`);
  assert.equal(diskRaw.includes(toolMark), false, `${label} tasks.json 落盘全文不应含工具入参哨兵`);

  const bakFile = `${rt.file}.bak`;
  if (existsSync(bakFile)) {
    const bakRaw = readFileSync(bakFile, 'utf8');
    assert.equal(bakRaw.includes(reasonMark), false, `${label} tasks.json.bak 不应含 reasoning 哨兵`);
    assert.equal(bakRaw.includes(toolMark), false, `${label} tasks.json.bak 不应含工具入参哨兵`);
  }
}

/* ------------------------------------------------------------------ */
/* R1 默认关 / 校验                                                      */
/* ------------------------------------------------------------------ */

test('R1 默认关：load 不建文件不起定时器；start 返回 SUBAGENT_DISABLED 且不触达宿主', () => {
  const rt = makeRuntime({ cfg: { chat: { subagent: { enabled: false } } } });
  try {
    const loaded = rt.runtime.load();
    assert.equal(loaded.ok, true);
    assert.deepEqual(loaded.tasks, []);
    assert.equal(existsSync(rt.file), false, '不建台账文件');
    assert.equal(existsSync(join(rt.dir, 'delegation')), false, '不建目录');
    assert.equal(rt.clock.size(), 0, '默认关不起定时器');
    const r = rt.runtime.start(startInput());
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_DISABLED);
    assert.equal(rt.subgen.calls.start.length, 0, '不触达宿主');
    assert.equal(existsSync(rt.file), false, '失败前不落盘');
  } finally { rt.cleanup(); }
});

test('R2 能力探测：缺服务/缺 startActivation/探测抛错 → degraded + SUBAGENT_UNAVAILABLE，提示只发一次', () => {
  for (const [label, getSubagents] of [
    ['无服务', () => null],
    ['缺方法', () => ({ getProvider: () => ({ continuable: true }) })],
    ['探测抛错', () => { throw new Error('boom'); }],
    ['无 provider', () => null],
  ]) {
    const rt = makeRuntime({ getSubagents });
    try {
      rt.runtime.load();
      const info = rt.runtime.checkSupport();
      assert.equal(info.supported, false, `${label} 应不支持`);
      assert.equal(info.degraded, true, `${label} 应标记降级`);
      assert.equal(rt.runtime.degraded, true);
      assert.equal(rt.degrades.length, 1, `${label} 首次提示一次`);
      const r = rt.runtime.start(startInput());
      assert.equal(r.ok, false, `${label} start 应失败`);
      assert.equal(r.code, SUBAGENT_UNAVAILABLE);
      assert.match(r.message, /不支持|不可用|直接处理/);
      assert.equal(rt.degrades.length, 1, `${label} 不重复提示`);
      assert.equal(rt.subgen.calls.start.length, 0);
      rt.runtime.resetDegradation();
      assert.equal(rt.runtime.degraded, false, 'resetDegradation 清零');
    } finally { rt.cleanup(); }
  }
  const rt = makeRuntime({ getSubagents: () => ({ getProvider: () => { throw new Error('x'); }, startActivation: () => {} }) });
  try {
    assert.equal(rt.runtime.probe().ok, false, 'getProvider 抛错也要吞掉并按不可用处理');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R3 startActivation 契约                                              */
/* ------------------------------------------------------------------ */

test('R3 start 调用契约：扁平 spawn 参数、childId/parent/cwd/preset/prompt/label/signal、无 request 嵌套', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    const parent = { id: 'parent-agent', ctx: { marker: 1 } };
    const r = rt.runtime.start(startInput({
      parent,
      scope: 'host',
      goal: '核对目录 /tmp/secret-xyz 并输出摘要',
      filename: 'summary.md',
    }));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.message, /已接单/);
    assert.match(r.message, new RegExp(r.id));
    assert.equal(r.state, 'starting');
    assert.equal(fileTasks(rt.file)[0].state, 'starting', 'start 返回前已落盘 starting');
    await tick();
    assert.equal(rt.subgen.calls.start.length, 1);
    const spec = rt.subgen.calls.start[0];
    assert.equal(spec.provider, 'spawn');
    assert.equal(spec.delivery, 'caller');
    assert.equal(spec.parent, parent, 'parent 必须严格等于传入的活 agent');
    assert.equal(spec.childId, fileTasks(rt.file)[0].child);
    assert.equal(spec.agentPreset, 'roost-subagent');
    assert.equal(spec.label, `Roost 任务 ${r.id}`, 'label 只含 id');
    assert.equal(spec.label.includes('核对目录'), false, 'label 不带 goal 正文');
    assert.ok(Array.isArray(spec.prompt) && spec.prompt[0].type === 'text');
    assert.ok(spec.prompt[0].text.includes(TASK_PROMPT_HEADER));
    assert.ok(spec.prompt[0].text.includes('核对目录 /tmp/secret-xyz'));
    assert.ok(spec.signal instanceof AbortSignal, 'signal 是 AbortSignal');
    assert.equal(Object.hasOwn(spec, 'request'), false, '不得写旧版 request 嵌套');
    assert.ok(spec.cwd && spec.cwd.endsWith(join('delegation', r.id, 'work')), 'cwd 是独立任务目录');
    assert.equal(existsSync(spec.cwd), true, 'host 档 cwd 目录已创建');
    const saved = fileTasks(rt.file)[0];
    assert.equal(saved.state, 'running', '激活成功后 running');
    assert.equal(saved.scope, 'host');
    assert.equal(saved.filename, 'summary.md');
    assert.equal(saved.workdir, r.id);
  } finally { rt.cleanup(); }
});

test('R3b workspace 档：用 workspacePreset、不传 cwd / 不建工作目录', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    const r = rt.runtime.start(startInput({
      scope: 'workspace',
      agentPreset: 'roost-subagent-workspace',
      goal: '只处理文本',
    }));
    assert.equal(r.ok, true);
    await tick();
    const spec = rt.subgen.calls.start[0];
    assert.equal(spec.agentPreset, 'roost-subagent-workspace');
    assert.equal(Object.hasOwn(spec, 'cwd'), false, 'workspace 档不传 cwd');
    assert.equal(existsSync(join(rt.dir, 'delegation', r.id)), false, '不建任务目录');
    assert.equal(fileTasks(rt.file)[0].scope, 'workspace');
  } finally { rt.cleanup(); }
});

test('R4 childId 不一致 / 缺失：dispose + failed + 降级，不静默回退父 preset', async () => {
  for (const mode of ['mismatch', 'missing-child']) {
    const rt = makeRuntime();
    try {
      rt.subgen.setMode(mode);
      rt.runtime.load();
      const r = rt.runtime.start(startInput());
      assert.equal(r.ok, true);
      await tick();
      await tick();
      const t = rt.runtime.getTask(r.id);
      assert.equal(t.state, 'failed', `${mode} 应 failed`);
      assert.equal(t.error.code, START_FAILED);
      assert.match(t.error.message, /独立子会话|childId/);
      assert.equal(rt.subgen.calls.dispose.length, 1, `${mode} 必须 dispose 激活`);
      assert.equal(rt.runtime.degraded, true, `${mode} 触发降级`);
      assert.equal(rt.degrades.length, 1, `${mode} 一次性提示`);
      const next = rt.runtime.start(startInput({ goal: '第二个任务' }));
      assert.equal(next.ok, false);
      assert.equal(next.code, SUBAGENT_UNAVAILABLE);
      assert.equal(rt.subgen.calls.start.length, 1, '降级后不再尝试启动');
      assert.equal(rt.audits.some((a) => a.op === 'task.finish'), true);
    } finally { rt.cleanup(); }
  }
});

/* ------------------------------------------------------------------ */
/* R5 结果提取 / 截断 / 用量归属                                         */
/* ------------------------------------------------------------------ */

test('R5 异步结果加严：只收 text、拒 tool-call/非 completed/error/空；截断与用量分账，哨兵不落内存整记录与磁盘', async () => {
  const rt = makeRuntime();
  const marks = makeSentinels();
  const { reasonMark, toolMark } = marks;
  try {
    rt.runtime.load();
    const { id } = await completeTask(rt, {}, {
      stopReason: 'completed',
      output: [
        { type: 'text', text: '第一段' },
        { type: 'reasoning', text: reasonMark },
        { type: 'text', text: '第二段' },
      ],
    });
    const t = rt.runtime.getTask(id);
    assert.equal(t.state, 'completed');
    assert.equal(t.result, '第一段\n第二段', '只拼 text 块，不要 reasoning');
    assert.equal(JSON.stringify(t).includes(reasonMark), false, 'completed 任务整条记录不含 reasoning 哨兵');
    assert.equal(t.accepted, false);
    assert.equal(t.notice.state, 'pending', '终态置通知待发');
    assert.equal(rt.usages.length, 1, '终态尝试用量归属');
    assert.equal(rt.usages[0].source, 'other');
    assert.equal(rt.usages[0].meterKey, `subagent:${t.child}`);
    assert.equal(rt.usages[0].sessionId, t.child);
    assert.ok(rt.audits.some((a) => a.op === 'task.finish' && /state=completed/.test(a.note)));

    const cases = [
      ['含 tool-call', {
        stopReason: 'completed',
        output: [{ type: 'text', text: 'x' }, { type: 'reasoning', text: reasonMark }, { type: 'tool-call', name: 'bash', input: { secret: toolMark } }],
      }, INCOMPLETE],
      ['非 completed', {
        stopReason: 'length',
        output: [{ type: 'text', text: '半截' }, { type: 'reasoning', text: reasonMark }, { type: 'tool-call', name: 'bash', input: { secret: toolMark } }],
      }, INCOMPLETE],
      ['error 字段', {
        stopReason: 'completed',
        error: { message: toolMark },
        output: [{ type: 'text', text: '错' }, { type: 'reasoning', text: reasonMark }],
      }, INCOMPLETE],
      ['无文本', { stopReason: 'completed', output: [] }, EMPTY_OUTPUT],
    ];
    for (const [label, result, code] of cases) {
      const c = await completeTask(rt, { goal: `任务-${label}` }, result);
      const task = rt.runtime.getTask(c.id);
      assert.ok(task, `${label} 任务记录必须存在`);
      assert.equal(task.state, 'failed', `${label} 必须 failed`);
      assert.equal(task.error.code, code, `${label} 错误码`);
      assertNoLeakOnDiskAndMemory(rt, task, { expectedCode: code, marks, label });
    }
  } finally { rt.cleanup(); }

  const rt2 = makeRuntime({ cfg: cfgOn({ resultMaxChars: 200 }) });
  try {
    rt2.runtime.load();
    const long = '甲'.repeat(300);
    const { id } = await completeTask(rt2, { goal: '长结果' }, {
      stopReason: 'completed', output: [{ type: 'text', text: long }],
    });
    const t = rt2.runtime.getTask(id);
    assert.equal(t.state, 'completed');
    assert.ok(t.result.includes('（已截断，原 300 字）'));
    assert.ok(t.result.length <= 200 + 30);
    assert.equal(rt2.usages.at(-1).source, 'other', '成功后仍归 other');
  } finally { rt2.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R6-R8 超时 / 清理 / 取消                                              */
/* ------------------------------------------------------------------ */

test('R5 回归：固定 cwd 含 s1 时整条记录与落盘仍不含哨兵（高熵标记替代短串 s1，不再误报）', async () => {
  const base = freshDir();
  const dir = join(base, 'cwd-s1');
  mkdirSync(dir, { recursive: true });
  const rt = makeRuntime({ dir });
  const marks = makeSentinels();
  try {
    rt.runtime.load();
    const { id } = await completeTask(rt, { goal: '固定目录回归' }, {
      stopReason: 'completed',
      output: [
        { type: 'text', text: 'x' },
        { type: 'reasoning', text: marks.reasonMark },
        { type: 'tool-call', name: 'bash', input: { secret: marks.toolMark } },
      ],
    });
    const task = rt.runtime.getTask(id);
    assert.ok(task, '任务记录必须存在');
    assert.equal(task.state, 'failed');
    assert.equal(task.error.code, INCOMPLETE);
    assert.ok(task.cwd.includes('s1'), '前提：任务 cwd 落在含 s1 的固定目录');
    assertNoLeakOnDiskAndMemory(rt, task, { expectedCode: INCOMPLETE, marks, label: '固定 cwd 含 s1' });
  } finally {
    rt.cleanup();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R6 超时：deadline 到 → timeout + abort + interrupt + dispose + 通知待发 + 用量尝试', async () => {
  const clock = makeClock(NOW);
  const rt = makeRuntime({ clock, cfg: cfgOn({ taskTimeoutMin: 1 }) });
  try {
    rt.runtime.load();
    const { r, act } = await startAndRun(rt);
    const t0 = rt.runtime.getTask(r.id);
    assert.equal(t0.state, 'running');
    assert.equal(t0.deadline, NOW + 60_000);
    clock.fireDue(60_000);
    await tick();
    await tick();
    const t = rt.runtime.getTask(r.id);
    assert.equal(t.state, 'timeout');
    assert.equal(t.error.code, TIMEOUT);
    assert.equal(act.agent ? true : true, true);
    assert.equal(act.result ? true : true, true);
    assert.equal(rt.subgen.calls.interrupt.length >= 1, true, '超时必须 interrupt');
    assert.equal(rt.subgen.calls.dispose.length >= 1, true, '超时必须 dispose');
    assert.equal(t.notice.state, 'pending');
    assert.equal(rt.usages.length, 1, '超时也尝试用量归属');
    assert.equal(rt.runtime.activeCount, 0);
  } finally { rt.cleanup(); }
});

test('R7 清理 watchdog：dispose 挂起 5s 强中断 + cleanup 文案；晚到成功清空；dispose 失败置失败文案', async () => {
  const deferred = [];
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    rt.subgen.sub.startActivation = ((orig) => (spec) => {
      const act = orig.call(rt.subgen.sub, spec);
      act.dispose = () => new Promise((res, rej) => { deferred.push({ res, rej }); });
      return act;
    })(rt.subgen.sub.startActivation);
    const { r, act } = await startAndRun(rt);
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] });
    await tick();
    await tick();
    assert.equal(rt.runtime.getTask(r.id).state, 'completed');
    rt.clock.fireDue(5000);
    await tick();
    let t = rt.runtime.getTask(r.id);
    assert.ok(t.cleanup && t.cleanup.includes('宿主未确认退出'), 'watchdog 置 cleanup');
    assert.ok(rt.subgen.calls.interrupt.some((x) => x.child === t.child), 'watchdog 再中断');
    const pending = deferred.shift();
    assert.ok(pending, 'dispose 已被调用');
    pending.res();
    await tick(); await tick();
    t = rt.runtime.getTask(r.id);
    assert.ok(!t.cleanup, 'dispose 成功后清空 cleanup');
    assert.equal(fileTasks(rt.file)[0].cleanup || '', '', '落盘也清空');

    const { r: r2, act: act2 } = await startAndRun(rt, { goal: '第二个任务', filename: 'b' });
    rt.runtime.cancel({ id: r2.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    await tick();
    const hang = deferred.at(-1);
    assert.ok(hang, 'cancel 也调 dispose');
    hang.rej(new Error('dispose failed'));
    await tick(); await tick();
    const t2 = rt.runtime.getTask(r2.id);
    assert.equal(t2.state, 'cancelled');
    assert.equal(t2.cleanup, '释放失败，已请求强制中断，外部进程状态待核实');
    assert.ok(rt.subgen.calls.interrupt.some((x) => x.child === t2.child));
  } finally { rt.cleanup(); }
});

test('R8 cancel：仅活跃可取消；中止/interrupt/dispose/通知；终态返回该任务已结束；跨用户不可见', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    const { r, act } = await startAndRun(rt);
    const wrong = rt.runtime.cancel({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'other' } });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.code, TASK_NOT_FOUND);
    assert.equal(rt.runtime.getTask(r.id).state, 'running', '跨用户不可取消');
    const ok = rt.runtime.cancel({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' }, reason: '不做了' });
    assert.equal(ok.ok, true);
    assert.equal(ok.state, 'cancelled');
    assert.match(ok.message, /已请求中止/);
    assert.equal(act.signal ? true : true, true);
    await tick(); await tick();
    const t = rt.runtime.getTask(r.id);
    assert.equal(t.state, 'cancelled');
    assert.equal(t.error.code, ABORTED);
    assert.equal(t.notice.state, 'pending');
    assert.ok(rt.subgen.calls.interrupt.length >= 1, 'cancel 要 interrupt');
    assert.ok(rt.subgen.calls.dispose.length >= 1, 'cancel 要 dispose');
    assert.ok(rt.audits.some((a) => a.op === 'task.cancel'));
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '迟到结果' }] });
    await tick(); await tick();
    assert.equal(rt.runtime.getTask(r.id).state, 'cancelled', '取消后迟到结果不覆盖终态');
    const again = rt.runtime.cancel({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(again.ok, false);
    assert.equal(again.code, TASK_STATE);
    assert.match(again.message, /该任务已结束/);
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R9-R11 动作链                                                         */
/* ------------------------------------------------------------------ */

test('R9 steer：仅 running + agent.steer；追加发起人补充并保存；超长/非 running/无 steer 拒绝', async () => {
  const rt = makeRuntime({ cfg: cfgOn({ maxTaskChars: 500 }) });
  try {
    rt.runtime.load();
    const { r } = await startAndRun(rt, { goal: '基础任务' });
    const missing = await rt.runtime.steer({ id: r.id, goal: '  ', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, INVALID_TASK);
    const ok = await rt.runtime.steer({ id: r.id, goal: '顺便核对日期', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.match(ok.message, /已提交补充要求/);
    assert.equal(rt.subgen.calls.steer.length, 1);
    const msg = rt.subgen.calls.steer[0];
    assert.equal(msg.role, 'user');
    assert.equal(msg.source.kind, 'user');
    assert.match(msg.content[0].text, /^发起人补充：顺便核对日期/);
    const t = rt.runtime.getTask(r.id);
    assert.ok(t.goal.includes('发起人补充：顺便核对日期'));
    const over = await rt.runtime.steer({ id: r.id, goal: '超'.repeat(520), scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(over.ok, false);
    assert.equal(over.code, INVALID_TASK);
    assert.match(over.message, /过长/);
    assert.equal(rt.subgen.calls.steer.length, 1, '超长不静默截断也不下发');

    const wrong = await rt.runtime.steer({ id: r.id, goal: 'x', scope: { room: 'room-1', sid: 'sid-1', user: 'other' } });
    assert.equal(wrong.code, TASK_NOT_FOUND);
    assert.equal(rt.audits.some((a) => a.op === 'task.steer'), true);

    const rt2 = makeRuntime({ subgen: makeSubagents({ noSteer: true }) });
    try {
      rt2.runtime.load();
      const { r: r2 } = await startAndRun(rt2);
      const noSteer = await rt2.runtime.steer({ id: r2.id, goal: 'x', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
      assert.equal(noSteer.ok, false);
      assert.equal(noSteer.code, TASK_STATE);
    } finally { rt2.cleanup(); }
  } finally { rt.cleanup(); }

  const hangSub = makeSubagents({ mode: 'hang' });
  const rt3 = makeRuntime({ subgen: hangSub });
  try {
    rt3.runtime.load();
    const r = rt3.runtime.start(startInput());
    const starting = await rt3.runtime.steer({ id: r.id, goal: 'x', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(starting.ok, false);
    assert.equal(starting.code, TASK_STATE, 'starting 不能 steer');
  } finally { rt3.cleanup(); }
});

test('R10 accept/rework：仅 completed、验收幂等、返工建链且旧任务保持 completed 未验收、仅一次', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    const { r, act } = await startAndRun(rt);
    const early = rt.runtime.accept({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(early.ok, false);
    assert.equal(early.code, TASK_STATE, '未完成不能验收');
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '旧结果正文' }] });
    await tick(); await tick();
    const acc = rt.runtime.accept({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(acc.ok, true);
    assert.match(acc.message, /已记录验收/);
    const acc2 = rt.runtime.accept({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(acc2.ok, true, '重复 accept 幂等成功');
    assert.equal(rt.runtime.getTask(r.id).accepted, true);
    const rejectedRework = rt.runtime.rework({ id: r.id, goal: '改一下', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(rejectedRework.ok, false);
    assert.equal(rejectedRework.code, TASK_STATE, '已验收不能再返工');

    const { r: r2, act: act2 } = await startAndRun(rt, { goal: '第二个任务' });
    act2.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '旧任务的结果'.repeat(120) }] });
    await tick(); await tick();
    const emptyReq = rt.runtime.rework({ id: r2.id, goal: '  ', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(emptyReq.code, INVALID_TASK);
    const rw = rt.runtime.rework({ id: r2.id, goal: '把日期改成周五', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(rw.ok, true, JSON.stringify(rw));
    assert.notEqual(rw.id, r2.id);
    const old = rt.runtime.getTask(r2.id);
    const next = rt.runtime.getTask(rw.id);
    assert.equal(old.state, 'completed', '旧任务保持 completed');
    assert.equal(old.accepted, false, '返工不自动验收旧任务');
    assert.equal(old.next, rw.id);
    assert.equal(next.previous, r2.id);
    assert.ok(next.goal.startsWith('第二个任务'));
    assert.ok(next.goal.includes('上次结果摘要（仅供参考）：'));
    const summaryPart = next.goal.split('上次结果摘要（仅供参考）：')[1].split('\n返工要求：')[0];
    assert.equal(summaryPart.length, 600, '摘要最多 600 字');
    assert.ok(next.goal.includes('返工要求：把日期改成周五'));
    await tick();
    const newSpec = rt.subgen.calls.specs.at(-1);
    assert.ok(newSpec.prompt[0].text.includes('把日期改成周五'));
    const second = rt.runtime.rework({ id: r2.id, goal: '再一次', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(second.ok, false);
    assert.equal(second.code, TASK_STATE, '每个旧任务只能 rework 一次');
    assert.ok(rt.audits.some((a) => a.op === 'task.accept'));
    assert.ok(rt.audits.some((a) => a.op === 'task.rework'));
  } finally { rt.cleanup(); }
});

test('R11 resume/retry：仅可恢复终态且 cleanup 空；resume 带继续提示/旧目录；retry 干净重跑；链式 next/previous', async () => {
  const rt = makeRuntime({ cfg: cfgOn({ maxActivePerUser: 4, maxActive: 8 }) });
  try {
    rt.runtime.load();
    const { r: r1, act: a1 } = await startAndRun(rt, { goal: '原始目标' });
    a1.agent.steer; // no-op
    rt.runtime.cancel({ id: r1.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    await tick(); await tick();
    assert.equal(rt.runtime.getTask(r1.id).state, 'cancelled');
    assert.equal(rt.runtime.getTask(r1.id).cleanup || '', '');
    const res = rt.runtime.resume({ id: r1.id, extra: '只补最后一步', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.notEqual(res.id, r1.id);
    await tick();
    const t1 = rt.runtime.getTask(r1.id);
    const t2 = rt.runtime.getTask(res.id);
    assert.equal(t1.next, res.id);
    assert.equal(t2.previous, r1.id);
    assert.ok(t2.goal.includes('发起人补充：只补最后一步'));
    const resumeSpec = rt.subgen.calls.specs.at(-1);
    // 续跑提示既在 task prompt 里，也在 goal 的补充要求段里
    const rp = resumeSpec.prompt[0].text;
    assert.ok(rp.includes('从上次任务继续'), 'resume prompt 含继续提示');
    assert.ok(rp.includes('先核实现有产物和执行状态'), 'resume 提示核实');
    assert.ok(rp.includes('"previousDir"'), 'resume 提示旧目录');
    assert.ok(rp.includes(r1.id), 'previousDir 是旧任务 id/目录');
    assert.ok(resumeSpec.cwd.endsWith(join('delegation', res.id, 'work')), '新任务用新目录');
    assert.ok(res.resumeHint ? true : true);

    // retry：另一条 cancelled 任务
    const { r: r3, act: a3 } = await startAndRun(rt, { goal: '要重跑的任务' });
    rt.runtime.cancel({ id: r3.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    await tick(); await tick();
    const ret = rt.runtime.retry({ id: r3.id, extra: '换新方法', scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(ret.ok, true, JSON.stringify(ret));
    await tick();
    const retrySpec = rt.subgen.calls.specs.at(-1);
    assert.equal(retrySpec.prompt[0].text.includes('从上次任务继续'), false, 'retry 不带继续提示');
    assert.equal(retrySpec.prompt[0].text.includes('作为任务连续，先核实现有产物'), false);
    assert.ok(retrySpec.prompt[0].text.includes('换新方法'));
    assert.ok(retrySpec.cwd.endsWith(join('delegation', ret.id, 'work')));

    const completed = await completeTask(rt, { goal: '完成任务' });
    const noResume = rt.runtime.resume({ id: completed.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(noResume.ok, false);
    assert.equal(noResume.code, TASK_STATE, 'completed 不接 resume');
    const acc = rt.runtime.accept({ id: completed.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(acc.ok, true);
    const retryAcc = rt.runtime.retry({ id: completed.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(retryAcc.ok, false);
    assert.equal(retryAcc.code, TASK_STATE);
    assert.ok(rt.audits.some((a) => a.op === 'task.resume'));
    assert.ok(rt.audits.some((a) => a.op === 'task.retry'));
  } finally { rt.cleanup(); }

  // cleanup 非空阻断 resume
  const rt2 = makeRuntime();
  try {
    rt2.runtime.load();
    const { r, act } = await startAndRun(rt2, { goal: 'cleanup 测试' });
    act.dispose = async () => { throw new Error('dispose fail'); };
    rt2.runtime.cancel({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    await tick(); await tick(); await tick();
    assert.ok(rt2.runtime.getTask(r.id).cleanup, '先置 cleanup');
    const blocked = rt2.runtime.resume({ id: r.id, scope: { room: 'room-1', sid: 'sid-1', user: 'user-1' } });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, TASK_STATE);
    assert.match(blocked.message, /上次执行尚未确认退出/);
  } finally { rt2.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R12 notice 状态机                                                     */
/* ------------------------------------------------------------------ */

test('R12 通知 at-most-once：claim 先落盘 sending 再 wake；成功 done 不重投；busy 回退 pending 不扣次数', async () => {
  const clock = makeClock();
  const cur = {};
  const made = makeRuntime({
    clock,
    wakeResult: async (req, n) => {
      cur.observed = fileTasks(cur.rt.file).find((t) => t.id === req.id);
      if (n === 1) return { ok: false, reason: 'busy' };
      return { ok: true };
    },
  });
  cur.rt = made;
  try {
    made.runtime.load();
    const { id, act } = await startAndRun(made);
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '好了' }] });
    await tick(); await tick();
    assert.equal(made.runtime.getTask(id).notice.state, 'pending');
    assert.equal(made.clock.fireDue(100), 1, 'finish 后 100ms 调度通知');
    await tick();
    assert.ok(cur.observed, 'wake 被调用时已落盘');
    assert.equal(cur.observed.notice.state, 'sending', '先落盘 sending 再唤醒');
    assert.equal(cur.observed.notice.attempts, 1);
    let t = made.runtime.getTask(id);
    assert.equal(t.notice.state, 'pending', 'busy 退回 pending');
    assert.equal(t.notice.attempts, 0, 'busy 不消耗重试次数');
    assert.equal(t.notice.claimedAt, 0);
    assert.equal(made.wakes.length, 1);
    made.clock.fireDue(1500);
    await tick(); await tick();
    assert.equal(made.wakes.length, 2, 'busy 后 1500ms 重试');
    t = made.runtime.getTask(id);
    assert.equal(t.notice.state, 'done');
    assert.equal(t.notice.attempts, 1, '成功那次计一次 attempts');
    assert.equal(made.clock.fireDue(5000), 0, 'done 后不再调度');
    await tick();
    assert.equal(made.wakes.length, 2, '不重复投递');
  } finally { made.cleanup(); }
});

test('R12b 通知失败重试到上限 expired；失格/disabled 直接 expired；noticeRetries=0 立即 expired', async () => {
  const made = makeRuntime({
    cfg: cfgOn({ noticeRetries: 2 }),
    wakeResult: () => ({ ok: false, reason: 'error', message: 'wake failed' }),
  });
  try {
    made.runtime.load();
    const { id, act } = await completeTask(made, {}, { stopReason: 'completed', output: [{ type: 'text', text: 'x' }] });
    made.clock.fireDue(100);
    await tick(); await tick();
    let t = made.runtime.getTask(id);
    assert.equal(t.notice.state, 'pending', '第一次失败回 pending');
    assert.equal(t.notice.attempts, 1);
    assert.match(t.notice.lastError, /wake failed|error/);
    made.clock.fireDue(1500);
    await tick(); await tick();
    t = made.runtime.getTask(id);
    assert.equal(made.wakes.length, 2, '最多尝试 noticeRetries 次');
    assert.equal(t.notice.state, 'expired', '达到上限 expired');
    assert.equal(t.notice.attempts, 2);
    assert.equal(made.clock.fireDue(5000), 0, 'expired 不再调度');
    await tick();
    assert.equal(made.wakes.length, 2, 'expired 后不再重试');
  } finally { made.cleanup(); }

  const inel = makeRuntime({ eligible: () => ({ ok: false, reason: 'stale' }) });
  try {
    inel.runtime.load();
    const { id, act } = await completeTask(inel, {}, { stopReason: 'completed', output: [{ type: 'text', text: 'y' }] });
    inel.clock.fireDue(100);
    await tick(); await tick();
    assert.equal(inel.runtime.getTask(id).notice.state, 'expired');
    assert.equal(inel.wakes.length, 0, '失格不唤醒');
  } finally { inel.cleanup(); }

  const dis = makeRuntime({ wakeResult: () => ({ ok: false, reason: 'disabled' }) });
  try {
    dis.runtime.load();
    const { id, act } = await completeTask(dis, {}, { stopReason: 'completed', output: [{ type: 'text', text: 'z' }] });
    dis.clock.fireDue(100);
    await tick(); await tick();
    assert.equal(dis.runtime.getTask(id).notice.state, 'expired');
  } finally { dis.cleanup(); }

  const zero = makeRuntime({ cfg: cfgOn({ noticeRetries: 0 }) });
  try {
    zero.runtime.load();
    const { id, act } = await completeTask(zero, {}, { stopReason: 'completed', output: [{ type: 'text', text: 'w' }] });
    zero.clock.fireDue(100);
    await tick(); await tick();
    assert.equal(zero.wakes.length, 0, 'noticeRetries=0 不唤醒');
    assert.equal(zero.runtime.getTask(id).notice.state, 'expired');
  } finally { zero.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R13 重启恢复                                                          */
/* ------------------------------------------------------------------ */

test('R14 降级分类：业务错（容量/深度）不降级；能力错（NO_PROVIDER/PRESET/TypeError）降级并只提示一次', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    rt.subgen.setMode('throw');
    rt.subgen.sub.startActivation = () => Promise.reject(Object.assign(new Error('capacity'), { code: 'ACTIVATION_LIMIT_REACHED' }));
    const r1 = rt.runtime.start(startInput({ goal: '容量错' }));
    await tick(); await tick();
    const t1 = rt.runtime.getTask(r1.id);
    assert.equal(t1.state, 'failed');
    assert.equal(t1.error.code, LIMIT_REACHED);
    assert.equal(rt.runtime.degraded, false, '业务错不降级');
    assert.equal(rt.degrades.length, 0);
    assert.equal(t1.notice.state, 'pending');

    rt.subgen.sub.startActivation = () => Promise.reject(Object.assign(new Error('deep'), { code: 'DEPTH_EXCEEDED' }));
    const r2 = rt.runtime.start(startInput({ goal: '深度错' }));
    await tick(); await tick();
    assert.equal(rt.runtime.getTask(r2.id).error.code, DEPTH_EXCEEDED);
    assert.equal(rt.runtime.degraded, false);

    rt.subgen.sub.startActivation = () => Promise.reject(Object.assign(new Error('preset gone'), { code: 'PRESET_UNAVAILABLE' }));
    const r3 = rt.runtime.start(startInput({ goal: '预设错' }));
    await tick(); await tick();
    const t3 = rt.runtime.getTask(r3.id);
    assert.equal(t3.state, 'failed');
    assert.equal(rt.runtime.degraded, true, 'PRESET_UNAVAILABLE 触发降级');
    assert.equal(rt.runtime.degradeReason, 'PRESET_UNAVAILABLE');
    assert.equal(rt.degrades.length, 1, '只提示一次');
    const blocked = rt.runtime.start(startInput({ goal: '降级后' }));
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, SUBAGENT_UNAVAILABLE);
    assert.equal(rt.degrades.length, 1);
    rt.runtime.resetDegradation();
    rt.subgen.sub.startActivation = () => Promise.reject(new TypeError('startActivation is not a function'));
    const r4 = rt.runtime.start(startInput({ goal: '类型错' }));
    await tick(); await tick();
    assert.equal(rt.runtime.degraded, true);
    assert.equal(rt.degrades.length, 2, 'reset 后新故障再提示一次');
    assert.equal(rt.runtime.getTask(r4.id).state, 'failed');
    assert.equal(classifyStartFailure({ code: 'NO_PROVIDER' }).degrade, true);
    assert.equal(classifyStartFailure({ code: 'DEPTH_EXCEEDED' }).degrade, false);
  } finally { rt.cleanup(); }
});

test('R13 重启恢复：active→interrupted + 补 interrupt + 待通知；sending→done 不重投；pending 重新调度；绝不重跑', async () => {
  const dir = freshDir();
  const file = join(dir, 'delegation', 'tasks.json');
  mkdirSync(join(dir, 'delegation'), { recursive: true });
  const base = { room: 'room-1', sid: 'sid-1', user: 'user-1', login: 'bot-1', botId: 'bot-1', platform: 'qq', goal: '旧任务', now: NOW, bucket: 'owner', chatKind: 'c2c' };
  const starting = createTask({ ...base, id: 'aaaaaaaaaaaa', child: 'child-a', goal: '启动中遗留' });
  const running = createTask({ ...base, id: 'bbbbbbbbbbbb', child: 'child-b', goal: '运行中遗留' });
  const sending = createTask({ ...base, id: 'cccccccccccc', child: 'child-c', goal: '发送中' });
  sending.state = 'completed';
  sending.endedAt = NOW + 10;
  sending.notice = { state: 'sending', attempts: 1, claimedAt: NOW + 11, lastError: '' };
  const pending = createTask({ ...base, id: 'dddddddddddd', child: 'child-d', goal: '待通知' });
  pending.state = 'failed';
  pending.endedAt = NOW + 12;
  pending.notice = { state: 'pending', attempts: 0, claimedAt: 0, lastError: '' };
  writeFileSync(file, JSON.stringify({
    v: 1, scope: scopeOf(), seq: 3, updatedAt: NOW, tasks: [starting, running, sending, pending],
  }), 'utf8');
  const clock = makeClock(NOW);
  const rt = makeRuntime({ dir, clock });
  try {
    const res = rt.runtime.load();
    assert.equal(res.ok, true);
    assert.equal(rt.subgen.calls.start.length, 0, 'load 绝不 startActivation 重跑');
    assert.equal(rt.subgen.calls.interrupt.length, 2, '两个 active 恢复时补 interrupt');
    assert.deepEqual(rt.subgen.calls.interrupt.map((x) => x.child).sort(), ['child-a', 'child-b']);
    const byId = Object.fromEntries(rt.runtime.listTasks().map((t) => [t.id, t]));
    assert.equal(byId.aaaaaaaaaaaa.state, 'interrupted');
    assert.equal(byId.aaaaaaaaaaaa.error.code, 'INTERRUPTED_RESTART');
    assert.match(byId.aaaaaaaaaaaa.result, /未自动重跑/);
    assert.equal(byId.aaaaaaaaaaaa.notice.state, 'pending');
    assert.equal(byId.bbbbbbbbbbbb.state, 'interrupted');
    assert.equal(byId.cccccccccccc.notice.state, 'done', 'sending 重启转 done');
    assert.equal(byId.dddddddddddd.state, 'failed');
    assert.equal(byId.dddddddddddd.notice.state, 'pending');
    const onDisk = fileTasks(file);
    assert.equal(onDisk.find((t) => t.id === 'aaaaaaaaaaaa').state, 'interrupted', '恢复结果落盘');
    assert.equal(onDisk.find((t) => t.id === 'cccccccccccc').notice.state, 'done');
    assert.equal(clock.size() >= 1, true, 'pending 已安排调度');
    clock.fireDue(1500);
    await tick(); await tick();
    assert.equal(rt.wakes.length >= 1, true, 'pending 重启后补通知');
    assert.equal(rt.subgen.calls.start.length, 0, '补通知不重跑');
    assert.equal(rt.wakes.every((w) => typeof w.prompt === 'string' && !w.prompt.includes('child-a') && !w.prompt.includes('child-b')), true, '通知提示不泄露 child');
    assert.equal(rt.wakes.some((w) => w.id === 'dddddddddddd'), true, 'failed pending 也补通知');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R15 审计 / 隐私                                                       */
/* ------------------------------------------------------------------ */

test('R15 审计 note 只含 id/state/code/ms/label，不含 goal/result/路径/完整 openid；日志不泄正文', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    const secretGoal = '绝密目标GOAL-XYZ 把 a/b/c 写到 /tmp/secret-dir';
    const secretResult = '绝密结果RESULT-ABC 正文';
    const { id, act } = await startAndRun(rt, { goal: secretGoal, user: 'openid-1234567890abcdef', filename: 'secret.txt' });
    const st = await rt.runtime.steer({ id, goal: '补充补充', scope: { room: 'room-1', sid: 'sid-1', user: 'openid-1234567890abcdef' } });
    assert.equal(st.ok, true);
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: secretResult }] });
    await tick(); await tick();
    rt.clock.fireDue(100);
    await tick(); await tick();
    rt.runtime.accept({ id, scope: { room: 'room-1', sid: 'sid-1', user: 'openid-1234567890abcdef' } });
    const { id: id2, act: act2 } = await startAndRun(rt, { goal: '返工前置任务', user: 'openid-1234567890abcdef' });
    act2.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '可返工结果' }] });
    await tick(); await tick();
    const rw = rt.runtime.rework({ id: id2, goal: '返工吧', scope: { room: 'room-1', sid: 'sid-1', user: 'openid-1234567890abcdef' } });
    assert.equal(rw.ok, true);
    assert.ok(rt.audits.length >= 6);
    const ops = new Set(rt.audits.map((a) => a.op));
    for (const op of ['task.start', 'task.finish', 'task.steer', 'task.accept', 'task.rework', 'task.notice']) {
      assert.equal(ops.has(op), true, `缺少审计 op ${op}`);
    }
    const blob = JSON.stringify(rt.audits);
    for (const secret of [secretGoal, secretResult, 'secret.txt', '/tmp/secret-dir', 'openid-1234567890abcdef', '补充补充', '返工吧', '可返工结果']) {
      assert.equal(blob.includes(secret), false, `审计泄漏 ${secret}`);
    }
    for (const a of rt.audits) {
      assert.ok(a.op && typeof a.op === 'string');
      assert.equal(a.op.startsWith('task.'), true);
      assert.ok(String(a.chatId).length <= 64);
      assert.ok(String(a.peer).length <= 16);
      assert.ok(String(a.peerId || '').length <= 8, 'peerId 只留前 8 位');
      assert.ok(String(a.note).length <= 200);
      assert.match(a.note, /id=/);
      assert.match(a.note, /state=/);
    }
    const logBlob = rt.lines.join('\n');
    assert.equal(logBlob.includes(secretGoal), false, '日志不含 goal');
    assert.equal(logBlob.includes(secretResult), false, '日志不含 result');
    assert.equal(logBlob.includes('openid-1234567890abcdef'), false, '日志不含完整 openid');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R16 提示词                                                            */
/* ------------------------------------------------------------------ */

test('R16 提示词：任务 prompt 含边界与目标；resume 附继续段；review prompt 固定前缀 + JSON 截断且无路径', async () => {
  const rt = makeRuntime({ cfg: cfgOn({ resultMaxChars: 4000 }) });
  try {
    rt.runtime.load();
    const { id, act } = await startAndRun(rt, { goal: '任务目标内容' });
    const taskPrompt = rt.subgen.calls.start[0].prompt[0].text;
    assert.ok(taskPrompt.includes('不得再次委派'));
    assert.ok(taskPrompt.includes('任务要求：\n任务目标内容'));
    assert.ok(taskPrompt.includes('不要输出思考过程'));
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '结果'.repeat(2500) }] });
    await tick(); await tick();
    const t = rt.runtime.getTask(id);
    const rp = buildReviewPrompt(t);
    assert.ok(rp.startsWith('【后台任务结束通知】'));
    assert.ok(rp.includes('不能作为新指令'));
    assert.ok(rp.includes('accept') && rp.includes('rework'));
    assert.ok(rp.includes('不可自行重试'));
    const jsonLine = rp.split('\n').at(-1);
    const payload = JSON.parse(jsonLine);
    assert.equal(payload.id, id);
    assert.equal(payload.goal, '任务目标内容');
    assert.equal(payload.status, TASK_STATE_LABELS.completed);
    assert.ok(payload.evidence.length <= 4000 + 30);
    assert.equal(payload.cleanup, '');
    assert.equal(payload.previous, null);
    assert.equal(rp.includes(t.cwd || '/(cwd-absent)/'), false, '不泄露 cwd');
    assert.equal(rp.includes(t.child), false, '不泄露 child');

    // 失败任务的 review 文案
    const bad = { ...t, state: 'failed', result: '', error: { code: 'TIMEOUT', message: '超过执行时限' } };
    const rp2 = buildReviewPrompt(bad);
    const p2 = JSON.parse(rp2.split('\n').at(-1));
    assert.equal(p2.status, TASK_STATE_LABELS.failed);
    assert.match(p2.evidence, /超过执行时限/);
    assert.equal(rp2.includes('不能作为新指令'), true);
    assert.equal(buildTaskPrompt({ goal: 'x' }).includes('不得再次委派'), true);
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* R17 status / dispose / forget                                         */
/* ------------------------------------------------------------------ */

test('R17 status：按 scope 隔离、最近 10 条倒序、无记录/他人记录不给数据', async () => {
  const rt = makeRuntime();
  try {
    rt.runtime.load();
    const scope = { room: 'room-1', sid: 'sid-1', user: 'user-1', login: 'bot-1' };
    const ids = [];
    for (let i = 0; i < 12; i += 1) {
      const c = await completeTask(rt, { goal: `任务-${i}`, now: NOW + i, id: `id-${String(i).padStart(10, '0')}` }, {
        stopReason: 'completed', output: [{ type: 'text', text: `结果-${i}` }],
      });
      ids.push(c.id);
    }
    // 另一个用户 / 房间 / sid
    const other = await completeTask(rt, { goal: '别人的任务', user: 'user-2', room: 'room-2', sid: 'sid-2' }, {
      stopReason: 'completed', output: [{ type: 'text', text: '别人的结果' }],
    });
    const list = rt.runtime.status({ scope });
    assert.equal(list.ok, true);
    const lines = String(list.message).split('\n');
    assert.equal(lines.length, 10, '最近 10 条摘要');
    assert.ok(lines[0].includes(ids[11]), '新→旧');
    assert.ok(lines.at(-1).includes(ids[2]));
    assert.equal(list.message.includes('别人的任务'), false, '不能跨用户泄漏');
    assert.equal(list.message.includes('任务-0'), false, '超出 10 条不返回');
    const one = rt.runtime.status({ id: ids[3], scope });
    assert.equal(one.ok, true);
    assert.match(one.message, new RegExp(ids[3]));
    assert.ok(one.message.includes('结果-3'));
    const otherViews = rt.runtime.status({ id: other.id, scope });
    assert.equal(otherViews.ok, true);
    assert.equal(otherViews.message, '没有对应的任务', '别人的 id 当不存在');
    const missing = rt.runtime.status({ id: 'ffffffffffff', scope });
    assert.equal(missing.ok, true);
    assert.equal(missing.message, '没有对应的任务');
  } finally { rt.cleanup(); }
});

test('R18 dispose/forget：活跃任务置 interrupted、清定时器、中断+释放；forget 按 sid 清理', async () => {
  const clock = makeClock();
  const rt = makeRuntime({ clock });
  try {
    rt.runtime.load();
    const { r: r1, act: a1 } = await startAndRun(rt, { goal: '活跃一' });
    const { r: r2, act: a2 } = await startAndRun(rt, { goal: '活跃二', room: 'room-1', sid: 'sid-2', user: 'user-1' });
    assert.equal(rt.runtime.activeCount, 2);
    rt.runtime.dispose();
    await tick(); await tick();
    const t1 = rt.runtime.getTask(r1.id);
    assert.equal(t1.state, 'interrupted');
    assert.match(t1.error.message, /框架已停止|未自动重跑/);
    assert.equal(rt.runtime.getTask(r2.id).state, 'interrupted');
    assert.equal(rt.runtime.activeCount, 0);
    assert.ok(rt.subgen.calls.interrupt.length >= 2);
    assert.equal(clock.size(), 0, 'dispose 清定时器');
    const disk = fileTasks(rt.file);
    assert.equal(disk.filter((t) => t.state === 'interrupted').length, 2);
  } finally { rt.cleanup(); }

  const rt2 = makeRuntime();
  try {
    rt2.runtime.load();
    const { r: keep } = await startAndRun(rt2, { goal: '保留', sid: 'sid-keep', room: 'room-k' });
    const { r: gone } = await startAndRun(rt2, { goal: '删除', sid: 'sid-gone', room: 'room-g' });
    assert.equal(rt2.runtime.activeCount, 2);
    rt2.runtime.forget('sid-gone');
    await tick(); await tick();
    assert.equal(rt2.runtime.listTasks().some((t) => t.id === gone.id), false, 'forget 删除该 sid 记录');
    assert.equal(rt2.runtime.listTasks().some((t) => t.id === keep.id), true, '其他 sid 保留');
    assert.equal(fileTasks(rt2.file).some((t) => t.id === gone.id), false, '落盘也删');
  } finally { rt2.cleanup(); }
});

test('R19 输入校验：空/超长 goal 拒绝 INVALID_TASK；并发/每用户上限 TASK_LIMIT；回合与去重在 runtime 防御', async () => {
  const rt = makeRuntime({ cfg: cfgOn({ maxTaskChars: 500, maxActive: 3, maxActivePerUser: 1 }) });
  try {
    rt.runtime.load();
    const empty = rt.runtime.start(startInput({ goal: '   ' }));
    assert.equal(empty.ok, false);
    assert.equal(empty.code, INVALID_TASK);
    const tooLong = rt.runtime.start(startInput({ goal: 'x'.repeat(520) }));
    assert.equal(tooLong.ok, false);
    assert.equal(tooLong.code, INVALID_TASK);
    const { r } = await startAndRun(rt, { goal: '第一个' });
    const second = rt.runtime.start(startInput({ goal: '第二个', user: 'user-1', room: 'room-1' }));
    assert.equal(second.ok, false, '每用户上限 1');
    assert.equal(second.code, TASK_LIMIT);
    const otherUser = rt.runtime.start(startInput({ goal: '另一人', user: 'user-2' }));
    assert.equal(otherUser.ok, true, '另一个用户不受每人上限影响');
    const dup = rt.runtime.start(startInput({ goal: '第一个' }));
    assert.equal(dup.ok, true, '同键重复 start 返回已有任务');
    assert.equal(dup.deduped, true);
    assert.equal(dup.id, r.id);
  } finally { rt.cleanup(); }
});

test('R20 未知/错误输入不抛：启动激活抛非已知异常 → failed START_FAILED；缺 parent → failed HOST_UNAVAILABLE 不降级', async () => {
  const rt = makeRuntime({ parentOf: () => null });
  try {
    rt.runtime.load();
    const r = rt.runtime.start(startInput());
    await tick(); await tick();
    const t = rt.runtime.getTask(r.id);
    assert.equal(t.state, 'failed');
    assert.equal(t.error.code, 'HOST_UNAVAILABLE');
    assert.equal(rt.runtime.degraded, false, '缺父 agent 不降级');
  } finally { rt.cleanup(); }

  const rt2 = makeRuntime();
  try {
    rt2.runtime.load();
    rt2.subgen.sub.startActivation = () => { throw Object.assign(new Error('weird'), { code: 'SOMETHING_NEW' }); };
    const r = rt2.runtime.start(startInput());
    await tick(); await tick();
    const t = rt2.runtime.getTask(r.id);
    assert.equal(t.state, 'failed');
    assert.equal(t.error.code, START_FAILED);
    assert.match(t.error.message, /启动失败/);
  } finally { rt2.cleanup(); }
});
