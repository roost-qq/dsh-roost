/**
 * 170 · 统一异步任务与子智能体委派 B2：delegation-tool 测试（roost_task 8 action）。
 *
 * 覆盖：工具定义/schema/render、actor 解析、权限与开关门、降级门、
 * 容量/去重、round guard 包装、动作分发与 scope 隔离、异常兜底。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDelegationStore } from '../src/delegation-store.js';
import { createDelegationRuntime } from '../src/delegation-runtime.js';
import {
  createTaskTool,
  resolveTaskActor,
  canDelegateActor,
  isForcedDelegationActive,
  planForcedMainDeny,
  isMainAllowedTool,
  resolveTaskScope,
  TASK_TOOL_NAME as TOOL_NAME_FROM_TOOL,
  TASK_TURN_HINT,
  rankOfBucket,
  MAIN_ALLOW_RE,
  READ_ONLY_KEEP,
} from '../src/delegation-tool.js';
import {
  TASK_TOOL_NAME,
  TASK_ACTIONS,
  createRoundGuard,
  roundBefore,
} from '../src/delegation-model.js';
import {
  SUBAGENT_DISABLED,
  SUBAGENT_UNAVAILABLE,
  FORBIDDEN,
  HOST_UNAVAILABLE,
  INVALID_TASK,
  INVALID_ACTION,
  TASK_LIMIT,
  TASK_NOT_FOUND,
  TASK_STATE,
  REVIEW_ONLY,
  ROUND_CLOSED,
  INTERNAL,
} from '../src/subagent-bridge.js';

const ROUND_BUSY = 'ROUND_BUSY';
const ROUND_STATUS_LIMIT = 'ROUND_STATUS_LIMIT';

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'roost-deleg-tool-'));
}

function scopeOf() {
  return { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' };
}

function cfgOf(over = {}) {
  return {
    chat: {
      tools: true,
      subagent: {
        _schema: 2,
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

function makeEnv(opts = {}) {
  const dir = opts.dir || freshDir();
  let now = opts.now ?? NOW;
  const clock = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  const file = join(dir, 'delegation', 'tasks.json');
  const store = createDelegationStore({ file, scope: scopeOf(), log: { warn: () => {}, info: () => {} }, now: () => now });
  const calls = { start: [], steer: [], interrupts: [], dispose: 0, audits: [], degrades: [], usages: [] };
  const activations = [];
  const subagents = {
    startActivation(spec) {
      calls.start.push(spec);
      let resolveResult;
      const result = new Promise((res) => { resolveResult = res; });
      const act = {
        childId: opts.childMode === 'mismatch' ? 'other' : spec.childId,
        id: 'act',
        agent: { steer: async (m) => { calls.steer.push(m); } },
        result,
        dispose: async () => { calls.dispose += 1; },
        resolve: resolveResult,
      };
      activations.push(act);
      return act;
    },
    interrupt: (child) => calls.interrupts.push(child),
  };
  let cfg = opts.cfg || cfgOf(opts.sub || {});
  const runtime = createDelegationRuntime({
    cfg: () => cfg,
    store,
    log: { warn: () => {}, info: () => {}, debug: () => {} },
    now: () => now,
    wake: async () => ({ ok: true }),
    eligible: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: opts.getSubagents || (() => subagents),
      parentOf: () => ({ id: 'parent', ctx: {} }),
      workRoot: () => join(dir, 'delegation'),
      interruptChild: (child) => calls.interrupts.push(child),
      recordUsage: (u) => calls.usages.push(u),
      audit: (e) => calls.audits.push(e),
      onDegrade: (d) => calls.degrades.push(d),
    },
  });
  runtime.load();
  const actor = (over = {}) => ({
    sid: 'sid-1',
    room: 'room-1',
    sessionKey: 'room-1',
    kind: 'c2c',
    chatKind: 'c2c',
    user: 'owner-1',
    bucket: 'owner',
    rank: 0,
    fromVerifiedTextMessage: true,
    agent: { session: { id: 'sid-1' } },
    review: null,
    ...over,
  });
  const tool = createTaskTool({
    runtime,
    cfgOf: () => cfg,
    actorOf: () => (opts.actor === undefined ? actor(opts.actorOver || {}) : opts.actor),
    guardOf: () => opts.guard || null,
    onRoundStop: opts.onRoundStop || null,
    log: { warn: () => {} },
  });
  return {
    dir, file, store, runtime, tool, calls, activations, actor,
    setNow: (v) => { now = v; },
    advance: (ms) => { now += ms; },
    setCfg: (v) => { cfg = v; },
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} },
  };
}

async function startTask(env, args = {}, actorOver = {}) {
  const r = await env.tool.execute({ action: 'start', goal: '写一份报告', ...args });
  await tick();
  return r;
}

function finishLatestTask(env, result = { stopReason: 'completed', output: [{ type: 'text', text: '结果正文' }] }) {
  const act = env.activations.at(-1);
  assert.ok(act, '应有激活');
  act.resolve(result);
  return tick().then(() => tick());
}

const OWNER_SCOPE = { room: 'room-1', sid: 'sid-1', user: 'owner-1' };

/* ------------------------------------------------------------------ */
/* T1 工具定义                                                          */
/* ------------------------------------------------------------------ */

test('T1 工具定义：名字/描述/8 action enum/参数齐全/render 数组文本', () => {
  const env = makeEnv();
  try {
    assert.equal(TOOL_NAME_FROM_TOOL, 'roost_task');
    assert.equal(TASK_TOOL_NAME, 'roost_task');
    const def = env.tool;
    assert.equal(def.name, 'roost_task');
    assert.ok(def.description.includes('roost_task'));
    for (const a of ['start', 'status', 'steer', 'cancel', 'resume', 'retry', 'accept', 'rework']) {
      assert.ok(def.description.includes(a), `描述应提及 ${a}`);
    }
    assert.deepEqual(def.parameters.action.enum, [...TASK_ACTIONS]);
    assert.equal(def.parameters.action.required, true);
    for (const k of ['id', 'goal', 'requirement', 'extra', 'filename', 'background', 'longTask']) {
      assert.ok(def.parameters[k], `缺少参数 ${k}`);
    }
    assert.equal(typeof def.output, 'object');
    assert.equal(def.output.schema.type, 'object');
    const okRender = def.output.render({}, { ok: true, id: 'abc', message: '已接单 abc' });
    assert.ok(Array.isArray(okRender));
    assert.equal(okRender[0].type, 'text');
    assert.match(okRender[0].text, /已接单/);
    const failRender = def.output.render({}, { ok: false, code: 'TASK_STATE', message: '不行' });
    assert.ok(Array.isArray(failRender));
    assert.match(failRender[0].text, /TASK_STATE/);
    assert.ok(TASK_TURN_HINT.includes('roost_task'));
    assert.ok(TASK_TURN_HINT.includes('结束本轮'));
    assert.ok(MAIN_ALLOW_RE instanceof RegExp);
    assert.ok(Array.isArray(READ_ONLY_KEEP));
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* T2 actor 解析                                                         */
/* ------------------------------------------------------------------ */

test('T2 resolveTaskActor：必须本轮可核验文本来源；review token 单独识别；缺字段一律 null', () => {
  const agent = { session: { id: 'sid-1' } };
  const speaker = new Map();
  const reviewTokens = new Map();
  assert.equal(resolveTaskActor({ agent, speaker, reviewTokens }), null, '无 speaker 无 token');

  speaker.set('sid-1', { payload: { sender: { id: 'u1' }, text: '帮个忙' }, bucket: 'owner', chatId: 'room-1', chatKind: 'c2c', sessionKey: 'room-1' });
  const a = resolveTaskActor({ agent, speaker, reviewTokens });
  assert.equal(a.sid, 'sid-1');
  assert.equal(a.room, 'room-1');
  assert.equal(a.kind, 'c2c');
  assert.equal(a.user, 'u1');
  assert.equal(a.bucket, 'owner');
  assert.equal(a.fromVerifiedTextMessage, true);
  assert.equal(a.review, null);

  speaker.set('sid-1', { payload: { sender: { id: 'u1' }, text: '   ' }, bucket: 'owner', chatId: 'room-1', chatKind: 'c2c' });
  assert.equal(resolveTaskActor({ agent, speaker, reviewTokens }), null, '空正文不算核验来源');
  speaker.set('sid-1', { payload: { sender: {}, text: 'hi' }, bucket: 'owner', chatId: 'room-1', chatKind: 'c2c' });
  assert.equal(resolveTaskActor({ agent, speaker, reviewTokens }), null, '缺 sender.id 不算核验来源');
  speaker.set('sid-1', { payload: { sender: { id: 'u1' }, text: 'hi' }, bucket: '', chatId: 'room-1', chatKind: 'c2c' });
  assert.equal(resolveTaskActor({ agent, speaker, reviewTokens }), null, '缺 bucket 不算核验来源');

  reviewTokens.set('sid-1', {
    taskId: 'task-123', room: 'room-1', user: 'u1', bucket: 'owner', rank: 0, kind: 'c2c', chatKind: 'c2c', sessionKey: 'room-1',
  });
  const rv = resolveTaskActor({ agent, speaker, reviewTokens });
  assert.equal(rv.review.taskId, 'task-123');
  assert.equal(rv.fromVerifiedTextMessage, true);
  assert.equal(rv.bucket, 'owner');
  assert.equal(resolveTaskActor({ agent: { session: { id: 'sid-2' } }, speaker, reviewTokens }), null);
  assert.equal(resolveTaskActor({ agent: null, speaker, reviewTokens: null }), null);
});

/* ------------------------------------------------------------------ */
/* T3 权限 / 开关门                                                      */
/* ------------------------------------------------------------------ */

test('T3 权限与开关门：enabled/owner/私聊/allowInGroup/allowAdmin/来源核验；未知动作与 review 门', async () => {
  const env = makeEnv();
  try {
    // 先关开关
    env.setCfg({ chat: { subagent: { enabled: false } } });
    const disabled = await env.tool.execute({ action: 'start', goal: 'x' });
    assert.equal(disabled.ok, false);
    assert.equal(disabled.code, SUBAGENT_DISABLED);
    env.setCfg(cfgOf());

    const unknown = await env.tool.execute({ action: 'do_thing' });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.code, INVALID_ACTION);

    // actor 解析失败
    const envNoActor = makeEnv({ actor: null });
    try {
      const r = await envNoActor.tool.execute({ action: 'start', goal: 'x' });
      assert.equal(r.ok, false);
      assert.equal(r.code, HOST_UNAVAILABLE);
    } finally { envNoActor.cleanup(); }

    // 非 owner / 非 c2c / 未被允许
    const cases = [
      [{ bucket: 'member', kind: 'c2c' }, false],
      [{ bucket: 'admin', kind: 'c2c' }, false],
      [{ bucket: 'owner', kind: 'group' }, false],
      [{ bucket: 'member', kind: 'group' }, false],
      [{ bucket: 'owner', kind: 'c2c', fromVerifiedTextMessage: false }, false],
    ];
    for (const [over, ok] of cases) {
      const e = makeEnv({ actorOver: over });
      try {
        const r = await e.tool.execute({ action: 'status' });
        if (!ok) {
          assert.equal(r.ok, false, JSON.stringify(over));
          assert.equal(r.code, FORBIDDEN, JSON.stringify(over));
        }
      } finally { e.cleanup(); }
    }

    // group + allowInGroup true + owner 允许
    const envGroup = makeEnv({ sub: { allowInGroup: true }, actorOver: { kind: 'group', chatKind: 'group' } });
    try {
      const r = await envGroup.tool.execute({ action: 'start', goal: '群里任务' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(envGroup.activations.length, 1);
    } finally { envGroup.cleanup(); }

    // admin + allowAdmin true 允许（workspace 档）
    const envAdmin = makeEnv({ sub: { allowAdmin: true }, actorOver: { bucket: 'admin', rank: 1 } });
    try {
      const r = await envAdmin.tool.execute({ action: 'start', goal: '管理员任务' });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(envAdmin.calls.start[0].agentPreset, 'roost-subagent-workspace');
      assert.equal(Object.hasOwn(envAdmin.calls.start[0], 'cwd'), false);
    } finally { envAdmin.cleanup(); }

    // review token：仅 accept/rework 且 id 匹配
    const envRev = makeEnv();
    try {
      const started = await startTask(envRev, { goal: '待验收' });
      assert.equal(started.ok, true);
      await finishLatestTask(envRev);
      const saved = envRev.runtime.getTask(started.id);
      assert.equal(saved.state, 'completed');
      envRev.runtime; // review actor
      // 用新工具实例绑定 review actor
      const actorRev = envRev.actor({ bucket: 'owner', review: { taskId: started.id }, user: 'owner-1' });
      const revTool = createTaskTool({
        runtime: envRev.runtime,
        cfgOf: () => cfgOf(),
        actorOf: () => actorRev,
      });
      const badAction = await revTool.execute({ action: 'start', goal: '再来一个' });
      assert.equal(badAction.ok, false);
      assert.equal(badAction.code, REVIEW_ONLY);
      const badId = await revTool.execute({ action: 'accept', id: 'ffffffffffff' });
      assert.equal(badId.ok, false);
      assert.equal(badId.code, REVIEW_ONLY);
      const acc = await revTool.execute({ action: 'accept', id: started.id });
      assert.equal(acc.ok, true, JSON.stringify(acc));
      assert.equal(envRev.runtime.getTask(started.id).accepted, true);
    } finally { envRev.cleanup(); }
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* T4 降级门                                                            */
/* ------------------------------------------------------------------ */

test('T4 降级门：无 ctx.subagents → SUBAGENT_UNAVAILABLE 友好文案，一次性提示，不调 startActivation', async () => {
  const env = makeEnv({ getSubagents: () => null });
  try {
    const r = await env.tool.execute({ action: 'start', goal: '跑脚本' });
    assert.equal(r.ok, false);
    assert.equal(r.code, SUBAGENT_UNAVAILABLE);
    assert.match(r.message, /直接处理|不可用|不支持/);
    assert.equal(env.calls.start.length, 0);
    assert.equal(env.calls.degrades.length, 1);
    const r2 = await env.tool.execute({ action: 'status' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, SUBAGENT_UNAVAILABLE);
    assert.equal(env.calls.degrades.length, 1, '不重复提示');
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* T5 容量 / 去重                                                        */
/* ------------------------------------------------------------------ */

test('T5 容量与去重：每用户/全局 TASK_LIMIT；同键活跃去重；终态窗口去重；resume/retry 跳过去重', async () => {
  const env = makeEnv({ sub: { maxActivePerUser: 2, maxActive: 3 } });
  try {
    const a = await startTask(env, { goal: '任务一' });
    assert.equal(a.ok, true);
    const dup = await startTask(env, { goal: '任务一' });
    assert.equal(dup.ok, true);
    assert.equal(dup.deduped, true, '活跃同键去重');
    assert.equal(dup.id, a.id);
    assert.equal(env.calls.start.length, 1, '去重不二次启动');
    const b = await startTask(env, { goal: '任务二' });
    assert.equal(b.ok, true);
    const third = await startTask(env, { goal: '任务三' });
    assert.equal(third.ok, false);
    assert.equal(third.code, TASK_LIMIT);
    assert.equal(env.calls.start.length, 2);

    // 另一用户触发全局上限（3）
    const e2 = makeEnv({ sub: { maxActivePerUser: 2, maxActive: 3 } });
    try {
      const u1a = await e2.tool.execute({ action: 'start', goal: 'u1-a' });
      const u1b = await e2.tool.execute({ action: 'start', goal: 'u1-b' });
      assert.equal(u1a.ok && u1b.ok, true);
      const e2b = createTaskTool({
        runtime: e2.runtime,
        cfgOf: () => cfgOf({ maxActivePerUser: 2, maxActive: 3 }),
        actorOf: () => e2.actor({ user: 'user-2' }),
      });
      const u2a = await e2b.execute({ action: 'start', goal: 'u2-a' });
      assert.equal(u2a.ok, true);
      const u2b = await e2b.execute({ action: 'start', goal: 'u2-b' });
      assert.equal(u2b.ok, false);
      assert.equal(u2b.code, TASK_LIMIT, '全局上限');
    } finally { e2.cleanup(); }
  } finally { env.cleanup(); }

  // 终态窗口去重 + resume 跳过去重
  const env2 = makeEnv({ sub: { dedupeWindowSec: 60 } });
  try {
    const r = await startTask(env2, { goal: '会完成的' });
    await finishLatestTask(env2);
    const dupTerm = await startTask(env2, { goal: '会完成的' });
    assert.equal(dupTerm.ok, true);
    assert.equal(dupTerm.deduped, true, '终态 60s 内同键去重');
    assert.equal(dupTerm.id, r.id);
    // 时间窗过去
    env2.advance(61_000);
    const fresh = await startTask(env2, { goal: '会完成的' });
    assert.equal(fresh.ok, true);
    assert.notEqual(fresh.deduped, true);
    assert.notEqual(fresh.id, r.id);
    // retry 跳过 dedupe
    const first = await startTask(env2, { goal: '重跑目标' });
    await finishLatestTask(env2, { stopReason: 'completed', output: [{ type: 'text', text: 'x' }] });
    // 用取消后的任务测 retry
    const cancelTool = env2.tool;
    await cancelTool.execute({ action: 'cancel', id: first.id, scope: OWNER_SCOPE }); // completed 应报状态错误
    const run2 = await startTask(env2, { goal: '可重试目标' });
    await cancelTool.execute({ action: 'cancel', id: run2.id });
    await tick(); await tick(); await tick();
    const ret = await cancelTool.execute({ action: 'retry', id: run2.id, extra: '再试一次' });
    assert.equal(ret.ok, true, JSON.stringify(ret));
    assert.notEqual(ret.id, run2.id);
    assert.notEqual(ret.deduped, true);
  } finally { env2.cleanup(); }

  // dedupeWindowSec=0 关闭终态窗口，但活跃仍去重
  const env3 = makeEnv({ sub: { dedupeWindowSec: 0 } });
  try {
    const a = await startTask(env3, { goal: '窗口关' });
    const dupActive = await startTask(env3, { goal: '窗口关' });
    assert.equal(dupActive.deduped, true);
    await finishLatestTask(env3);
    const next = await startTask(env3, { goal: '窗口关' });
    assert.notEqual(next.deduped, true);
    assert.notEqual(next.id, a.id);
  } finally { env3.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* T6-T7 round guard 包装                                               */
/* ------------------------------------------------------------------ */

test('T6 round guard：start 成功后本轮关闭；二次 start/status 拒绝固定提示；status 同轮去重/最多 3；新轮重置', async () => {
  const env = makeEnv();
  const guard = createRoundGuard();
  env.cleanup();
  const env2 = makeEnv({ guard });
  try {
    const r1 = await env2.tool.execute({ action: 'start', goal: '第一单' });
    assert.equal(r1.ok, true);
    assert.equal(guard.closed, true, 'start 后本轮关闭');
    const r2 = await env2.tool.execute({ action: 'start', goal: '第二单' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, ROUND_CLOSED);
    assert.match(r2.message, /本轮到此结束/);
    assert.equal(env2.calls.start.length, 1, '不触达二次启动');
    // 新轮新 guard
    const guard2 = createRoundGuard();
    const tool2 = createTaskTool({
      runtime: env2.runtime,
      cfgOf: () => cfgOf(),
      actorOf: () => env2.actor(),
      guardOf: () => guard2,
    });
    const s1 = await tool2.execute({ action: 'status' });
    assert.equal(s1.ok, true);
    assert.equal(guard2.closed, false, 'status 成功不关闭');
    const s2 = await tool2.execute({ action: 'status' });
    assert.equal(s2.ok, false, '全量 status 同轮第二次去重');
    assert.equal(s2.code, ROUND_STATUS_LIMIT);
    assert.match(s2.message, /本轮已查询/);
    // 同 id status 去重
    const guard3 = createRoundGuard();
    const tool3 = createTaskTool({
      runtime: env2.runtime,
      cfgOf: () => cfgOf(),
      actorOf: () => env2.actor(),
      guardOf: () => guard3,
    });
    const id1 = await tool3.execute({ action: 'status', id: 'aaaaaaaaaaaa' });
    assert.equal(id1.ok, true);
    const id2 = await tool3.execute({ action: 'status', id: 'aaaaaaaaaaaa' });
    assert.equal(id2.ok, false);
    assert.equal(id2.code, ROUND_STATUS_LIMIT);
    // 最多 3 次（不同 id）
    const guard4 = createRoundGuard();
    const tool4 = createTaskTool({
      runtime: env2.runtime,
      cfgOf: () => cfgOf(),
      actorOf: () => env2.actor(),
      guardOf: () => guard4,
    });
    for (const id of ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc']) {
      const r = await tool4.execute({ action: 'status', id });
      assert.equal(r.ok, true);
    }
    const fourth = await tool4.execute({ action: 'status', id: 'dddddddddddd' });
    assert.equal(fourth.ok, false);
    assert.equal(fourth.code, ROUND_STATUS_LIMIT);
  } finally { env2.cleanup(); }
});

test('T7 round guard：pending 并行 ROUND_BUSY；blocked≥2 stopped 回调；异常兜底 INTERNAL 且不泄露堆栈', async () => {
  const guard = createRoundGuard();
  guard.pending = true;
  const env = makeEnv({ guard });
  try {
    const busy = await env.tool.execute({ action: 'status' });
    assert.equal(busy.ok, false);
    assert.equal(busy.code, ROUND_BUSY);
    assert.match(busy.message, /并行|正在处理/);
    guard.pending = false;

    // 连续撞关闭：blocked 1 → 2 stopped + onRoundStop
    let stoppedCalls = 0;
    guard.closed = true;
    guard.reply = '本轮到此结束。直接回复处理结果，不再派遣、查询状态或调用其他工具。';
    const env2 = makeEnv({ guard, onRoundStop: () => { stoppedCalls += 1; } });
    try {
      const b1 = await env2.tool.execute({ action: 'status' });
      assert.equal(b1.code, ROUND_CLOSED);
      assert.equal(guard.stopped, false);
      const b2 = await env2.tool.execute({ action: 'status' });
      assert.equal(b2.code, ROUND_CLOSED);
      assert.equal(guard.stopped, true, 'blocked>=2 stopped');
      assert.equal(stoppedCalls, 1);
    } finally { env2.cleanup(); }

    // 异常兜底：runtime.start 抛错 → INTERNAL 固定文案，无堆栈；失败后 guard 关闭
    const env3 = makeEnv();
    try {
      env3.runtime.start = () => { throw new Error('secret-internal-stack-detail'); };
      const guard5 = createRoundGuard();
      const tool5 = createTaskTool({
        runtime: env3.runtime,
        cfgOf: () => cfgOf(),
        actorOf: () => env3.actor(),
        guardOf: () => guard5,
      });
      const r = await tool5.execute({ action: 'start', goal: '触发异常' });
      assert.equal(r.ok, false);
      assert.equal(r.code, INTERNAL);
      assert.equal(r.message, '本次操作失败');
      assert.equal(JSON.stringify(r).includes('secret-internal-stack-detail'), false);
      assert.equal(guard5.closed, true, '失败后本轮关闭');
      const r2 = await tool5.execute({ action: 'start', goal: '再来' });
      assert.equal(r2.code, ROUND_CLOSED);
    } finally { env3.cleanup(); }
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* T8 动作分发 / scope 隔离 / 参数校验                                   */
/* ------------------------------------------------------------------ */

test('T8 动作链经工具：status/steer/cancel/accept/rework/resume/retry 返回形状与跨用户隔离', async () => {
  const env = makeEnv();
  try {
    const started = await startTask(env, { goal: '输入输出调色', filename: 'tone.json', background: true, longTask: true });
    assert.equal(started.ok, true);
    assert.equal(started.state, 'starting');
    assert.equal(env.runtime.getTask(started.id).filename, 'tone.json');

    // 夸用户隔离
    const otherTool = createTaskTool({
      runtime: env.runtime,
      cfgOf: () => cfgOf(),
      actorOf: () => env.actor({ user: 'user-2' }),
    });
    const stOther = await otherTool.execute({ action: 'status', id: started.id });
    assert.equal(stOther.ok, true);
    assert.equal(stOther.message, '没有对应的任务');
    const cancelOther = await otherTool.execute({ action: 'cancel', id: started.id });
    assert.equal(cancelOther.ok, false);
    assert.equal(cancelOther.code, TASK_NOT_FOUND);
    assert.equal(env.runtime.getTask(started.id).state, 'running');

    const stOwn = await env.tool.execute({ action: 'status' });
    assert.equal(stOwn.ok, true);
    assert.match(stOwn.message, new RegExp(started.id));
    assert.equal(stOwn.message.includes('输入输出调色'), true, 'goal 摘要前 60 字可给模型');
    assert.equal(stOwn.message.includes('/'), false, '摘要不含路径');

    const steer = await env.tool.execute({ action: 'steer', id: started.id, goal: '补一句' });
    assert.equal(steer.ok, true, JSON.stringify(steer));
    const badSteer = await env.tool.execute({ action: 'steer', id: started.id, goal: '' });
    assert.equal(badSteer.ok, false);
    assert.equal(badSteer.code, INVALID_TASK);

    await finishLatestTask(env);
    const acceptEarlyCancel = await env.tool.execute({ action: 'cancel', id: started.id });
    assert.equal(acceptEarlyCancel.ok, false, 'completed 不能再 cancel');
    assert.equal(acceptEarlyCancel.code, TASK_STATE);
    const rework = await env.tool.execute({ action: 'rework', id: started.id, requirement: '改成英文' });
    assert.equal(rework.ok, true, JSON.stringify(rework));
    assert.notEqual(rework.id, started.id);
    assert.ok(env.runtime.getTask(rework.id).goal.includes('返工要求：改成英文'));
    await tick();

    // cancel → resume
    const r2 = await startTask(env, { goal: '第二个' });
    const cancel = await env.tool.execute({ action: 'cancel', id: r2.id });
    assert.equal(cancel.ok, true);
    assert.equal(cancel.state, 'cancelled');
    await tick(); await tick(); await tick();
    const resume = await env.tool.execute({ action: 'resume', id: r2.id, extra: '接着做' });
    assert.equal(resume.ok, true, JSON.stringify(resume));
    assert.notEqual(resume.id, r2.id);
    await tick();
    // accept 成功路径（先清掉前两条活跃任务，避免每人并发上限）
    await env.tool.execute({ action: 'cancel', id: rework.id });
    await env.tool.execute({ action: 'cancel', id: resume.id });
    await tick(); await tick(); await tick();
    const r3 = await startTask(env, { goal: '第三个' });
    assert.equal(r3.ok, true, JSON.stringify(r3));
    await finishLatestTask(env);
    const acc = await env.tool.execute({ action: 'accept', id: r3.id });
    assert.equal(acc.ok, true);
    assert.match(acc.message, /已记录验收/);
    // 无结果形状：所有响应都有 ok
    for (const r of [started, stOwn, steer, rework, cancel, resume, acc]) {
      assert.equal(typeof r.ok, 'boolean');
      assert.equal(JSON.stringify(r).includes('undefined'), false);
    }
    const badArgs = await env.tool.execute({ action: 'start', goal: '   ' });
    assert.equal(badArgs.ok, false);
    assert.equal(badArgs.code, INVALID_TASK);
    const overlong = await env.tool.execute({ action: 'start', goal: '长'.repeat(8001) });
    assert.equal(overlong.ok, false);
    assert.equal(overlong.code, INVALID_TASK);
    assert.match(overlong.message, /过长/);
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* T9 纯逻辑：权限判据 / 强制委派判定 / 工具面收窄                        */
/* ------------------------------------------------------------------ */

test('T9 canDelegateActor / isForcedDelegationActive / resolveTaskScope 矩阵', () => {
  const cfg = cfgOf({ allowInGroup: false, allowAdmin: false, forceDelegate: true });
  const owner = { bucket: 'owner', kind: 'c2c', user: 'u1', fromVerifiedTextMessage: true };
  assert.equal(canDelegateActor(owner, cfg), true);
  assert.equal(canDelegateActor({ ...owner, kind: 'group' }, cfg), false, '群默认不可');
  const cfgGroup = cfgOf({ allowInGroup: true, forceDelegate: true });
  assert.equal(canDelegateActor({ ...owner, kind: 'group' }, cfgGroup), true, '群放开+owner 可');
  assert.equal(canDelegateActor({ ...owner, bucket: 'member', kind: 'group' }, cfgGroup), false, '群友放开也不可');
  assert.equal(canDelegateActor({ ...owner, bucket: 'admin' }, cfg), false, 'admin 默认不可');
  assert.equal(canDelegateActor({ ...owner, bucket: 'admin' }, cfgOf({ allowAdmin: true })), true, 'allowAdmin 后 admin 可');
  assert.equal(canDelegateActor({ ...owner, fromVerifiedTextMessage: false }, cfg), false, '来源未核验不可');
  assert.equal(canDelegateActor(null, cfg), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ forceDelegate: true }), actor: owner, supported: true }), true);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ forceDelegate: false }), actor: owner, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: { chat: { subagent: { enabled: false, forceDelegate: true } } }, actor: owner, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ forceDelegate: true }), actor: owner, supported: false }), false, '降级不强制');
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ forceDelegate: true }), actor: owner, supported: true, kind: 'system' }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgOf({ forceDelegate: true }), actor: { ...owner, bucket: 'member' }, supported: true }), false);
  assert.equal(isForcedDelegationActive({ cfg: cfgGroup, actor: { ...owner, kind: 'group' }, supported: true }), true);

  const host = resolveTaskScope({ cfg: cfgOf(), bucket: 'owner', kind: 'c2c' });
  assert.equal(host.scope, 'host');
  assert.equal(host.agentPreset, 'roost-subagent');
  const wsTools = resolveTaskScope({ cfg: { chat: { tools: false, subagent: { enabled: true } } }, bucket: 'owner', kind: 'c2c' });
  assert.equal(wsTools.scope, 'workspace');
  assert.equal(wsTools.agentPreset, 'roost-subagent-workspace');
  const wsAdmin = resolveTaskScope({ cfg: cfgOf({ allowAdmin: true }), bucket: 'admin', kind: 'c2c' });
  assert.equal(wsAdmin.scope, 'workspace', '管理员默认 workspace 档');
  assert.equal(wsAdmin.agentPreset, 'roost-subagent-workspace');
  const grpOwner = resolveTaskScope({ cfg: cfgOf({ allowInGroup: true }), bucket: 'owner', kind: 'group' });
  assert.equal(grpOwner.scope, 'host');
  assert.equal(rankOfBucket('owner'), 0);
  assert.equal(rankOfBucket('member'), 5);
});

test('T10 主会话工具收窄：默认收走全部本机/MCP/执行/原始子代理，保留 QQ/记忆/任务；keepReadOnly 只放回只读探索', () => {
  const pool = [
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'list_files', 'list_directory', 'search_files',
    'bash', 'pwsh', 'web_search', 'web_fetch', 'mcp__bili__search', 'autotelic_run_python', 'autotelic_write_module',
    'subagent', 'subagent_fork', 'load_tools',
    'qq_send', 'qq_close', 'qq_send_file', 'memory_search', 'memory_note', 'persona_view_reference_images',
    'chat_look', 'sticker_pick', 'gallery_list', 'lookup_meme', 'subscription_records', 'ext_memory_search',
    'roost_status', 'roost_delivery', 'roost_tools', 'roost_tool', 'roost_task',
  ];
  const deny = planForcedMainDeny(pool, { keepReadOnly: false });
  for (const n of [
    'read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'list_files', 'list_directory', 'search_files',
    'bash', 'pwsh', 'web_search', 'web_fetch', 'mcp__bili__search', 'autotelic_run_python', 'autotelic_write_module',
    'subagent', 'subagent_fork', 'load_tools',
  ]) {
    assert.ok(deny.includes(n), `默认强制委派应收走 ${n}`);
  }
  for (const n of [
    'qq_send', 'qq_close', 'qq_send_file', 'memory_search', 'memory_note', 'persona_view_reference_images',
    'chat_look', 'sticker_pick', 'gallery_list', 'lookup_meme', 'subscription_records', 'ext_memory_search',
    'roost_status', 'roost_delivery', 'roost_tools', 'roost_tool', 'roost_task',
  ]) {
    assert.equal(deny.includes(n), false, `不应收走 ${n}`);
  }
  const keep = planForcedMainDeny(pool, { keepReadOnly: true });
  for (const n of READ_ONLY_KEEP) assert.equal(keep.includes(n), false, `keepReadOnly 应保留 ${n}`);
  for (const n of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'mcp__bili__search', 'autotelic_run_python', 'subagent']) {
    assert.ok(keep.includes(n), `keepReadOnly 仍应收走 ${n}`);
  }
  assert.equal(isMainAllowedTool('roost_task', { keepReadOnly: false }), true);
  assert.equal(isMainAllowedTool('read', { keepReadOnly: false }), false);
  assert.equal(isMainAllowedTool('read', { keepReadOnly: true }), true);
  assert.equal(isMainAllowedTool('mcp__x', { keepReadOnly: true }), false);
  assert.equal(isMainAllowedTool('autotelic_run_python', { keepReadOnly: true }), false);
  assert.equal(isMainAllowedTool('subagent', { keepReadOnly: true }), false);
  assert.equal(isMainAllowedTool('qq_send', {}), true);
  assert.equal(planForcedMainDeny([], {}).length, 0);
});
