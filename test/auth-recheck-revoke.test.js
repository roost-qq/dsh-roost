/**
 * 215 · 权限复核与撤权中止（对齐 aura V2 beta.49 思路，按我方架构落）。
 *
 * 覆盖：
 *   · 委派 runtime：资格快照 + recheck（subagent.enabled / chat.tools / allowInGroup /
 *     owner 变更 / bot 变更）走既有 interrupt 终态、通知保留、不自动重跑、幂等；
 *   · stopChildJobs：只 kill owner===childId 的作业、失败继续、jobs 缺失静默；
 *   · 重启恢复 load() 仍只标 interrupted；
 *   · bg-runner recheck：queued 取消、running 走既有取消、仍允许不动、幂等、停用零副作用；
 *   · host.ts 接线契约：applyConfigBody / ensureDelegation / hostCaps。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDelegationStore } from '../src/delegation-store.js';
import { createDelegationRuntime } from '../src/delegation-runtime.js';
import { createTask } from '../src/delegation-model.js';
import { ABORTED } from '../src/subagent-bridge.js';
import { createBgRunner } from '../src/bg-runner.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const HOST_TS = readFileSync(join(ROOT, 'ts-src', 'host.ts'), 'utf8');

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

function freshDir(prefix = 'roost-auth-recheck-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeClock(start = NOW) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setNow: (v) => { t = v; },
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    size: () => timers.size,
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

function makeSubagents() {
  const calls = { start: [], interrupt: [], dispose: [] };
  const activations = [];
  const sub = {
    getProvider: (provider) => ({ provider, continuable: true }),
    startActivation(spec) {
      calls.start.push(spec);
      let resolveResult;
      const result = new Promise((res) => { resolveResult = res; });
      const activation = {
        childId: spec.childId,
        id: 'act-' + spec.childId,
        agent: { id: 'sub-agent', steer: async () => {}, cancel: () => {} },
        result,
        dispose: async () => { calls.dispose.push(spec.childId); },
        resolve: resolveResult,
      };
      activations.push(activation);
      return activation;
    },
    interrupt: (child, why) => calls.interrupt.push({ child, why }),
    cancel: () => {},
  };
  return { sub, calls, activations };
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
  const logs = [];
  const log = {
    info: (m) => logs.push(['info', m].map(String).join(' ')),
    warn: (m) => logs.push(['warn', m].map(String).join(' ')),
    debug: (m) => logs.push(['debug', m].map(String).join(' ')),
  };
  const store = over.store || createDelegationStore({
    file,
    scope: { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' },
    log,
    now: clock.now,
  });
  const subgen = over.subgen || makeSubagents();
  const audits = [];
  const wakes = [];
  const cfg = over.cfg || cfgOn();
  const state = { owner: 'owner1', bot: 'bot-1', ...(over.state || {}) };
  const runtime = createDelegationRuntime({
    cfg: typeof cfg === 'function' ? cfg : () => cfg,
    store,
    log,
    now: clock.now,
    wake: over.wake || (async (req) => { wakes.push(req); return { ok: true }; }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: () => subgen.sub,
      parentOf: () => ({ id: 'parent-agent', ctx: {} }),
      workRoot: () => join(dir, 'delegation'),
      filesRoot: () => join(dir, 'delegation', 'files'),
      interruptChild: (child, why) => { subgen.calls.interrupt.push({ child, why }); },
      recordUsage: () => {},
      audit: (e) => audits.push(e),
      ownerOf: () => state.owner,
      botIdOf: () => state.bot,
      getJobs: () => over.jobs || null,
      ...(over.hostCaps || {}),
    },
  });
  return {
    dir, file, clock, store, log, logs, subgen, runtime, cfg, state, audits, wakes,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} },
  };
}

function startInput(over = {}) {
  return {
    goal: '整理本周记录并给出结论',
    room: 'room-1',
    sid: 'sid-1',
    user: 'owner1',
    rank: 5,
    bucket: 'owner',
    chatKind: 'c2c',
    sessionKey: 'room-1',
    login: 'owner1',
    botId: 'bot-1',
    platform: 'qq',
    scope: 'host',
    filename: '',
    ...over,
  };
}

async function startAndRun(rt, over = {}) {
  if (!rt.runtime.loaded) rt.runtime.load();
  const r = rt.runtime.start(startInput(over));
  assert.equal(r.ok, true, JSON.stringify(r));
  await tick();
  const t = rt.runtime.getTask(r.id);
  assert.equal(t.state, 'running', 'start 后应进入 running');
  const act = rt.subgen.activations.at(-1);
  return { r, id: r.id, act };
}

function fakeTimers() {
  const items = [];
  let closed = false;
  return {
    after(fn, ms, label) {
      if (closed) return null;
      const e = { fn, ms, label, done: false };
      items.push(e);
      return e;
    },
    clearAll() { closed = true; items.length = 0; },
    size() { return items.length; },
    fire(pred) {
      const i = items.findIndex((e) => !e.done && (typeof pred === 'string' ? e.label.includes(pred) : pred(e)));
      if (i < 0) return false;
      const [e] = items.splice(i, 1);
      e.done = true;
      e.fn();
      return true;
    },
  };
}

function freshBg(over = {}) {
  const dir = freshDir('roost-auth-recheck-bg-');
  const file = join(dir, 'background', 'tasks.json');
  const timers = over.timers || fakeTimers();
  const audits = [];
  const logs = [];
  const bg = {
    enabled: true,
    maxConcurrent: 1,
    queueMax: 8,
    timeoutSec: 30,
    cancelGraceSec: 15,
    keepTerminalDays: 7,
    keepTerminalMax: 200,
    notifyOnDone: true,
    notifyTimer: 'failures',
    notifyMaxChars: 180,
    notifyMaxPerHour: 6,
    kinds: ['profile-rebuild', 'gist-impression', 'mind-refresh'],
    ...(over.bg || {}),
  };
  const runner = createBgRunner({
    file,
    config: () => bg,
    now: over.now || (() => Date.now()),
    rand: over.rand || (() => 'r001'),
    timers,
    log: { warn: (m) => logs.push(String(m)), info: () => {} },
    audit: (e) => audits.push(e),
    ownerOf: () => 'owner1',
    ...(over.exec ? { exec: over.exec } : {}),
    ...(over.notify ? { notify: over.notify } : {}),
  });
  const readLedger = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  return {
    dir, file, timers, audits, logs, bg, runner, readLedger,
    ledgerTask: (id) => readLedger()?.tasks?.find((t) => t.id === id) || null,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} },
  };
}

function deferredExec() {
  const calls = [];
  const pending = new Map();
  const exec = (task, ctx) => {
    calls.push({ id: task.id, ctx });
    return new Promise((resolve, reject) => pending.set(task.id, { resolve, reject }));
  };
  return { calls, pending, exec };
}

/* ------------------------------------------------------------------ */
/* D1–D8 委派 runtime recheck                                          */
/* ------------------------------------------------------------------ */

test('D1 running + subagent.enabled 关 → interrupted、interruptChild 被调、notice pending、不自动重跑', async () => {
  const rt = makeRuntime();
  try {
    const { id, act } = await startAndRun(rt);
    const t0 = rt.runtime.getTask(id);
    assert.equal(t0.notice.state, 'none');
    rt.cfg.chat.subagent.enabled = false;

    const sum = rt.runtime.recheck('config');
    assert.equal(sum.checked, 1);
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'subagent_disabled');

    const t = rt.runtime.getTask(id);
    assert.equal(t.state, 'interrupted', '走既有 interrupt 终态');
    assert.equal(t.error.code, ABORTED);
    assert.match(t.error.message, /权限或配置已变更/);
    assert.match(t.error.message, /结果未知/);
    assert.match(t.error.message, /未自动重跑/);
    assert.equal(t.notice.state, 'pending', '通知保留 pending');
    assert.notEqual(t.accepted, true);
    assert.ok(rt.subgen.calls.interrupt.some((x) => x.child === t.child), 'interruptChild 被调用');
    assert.equal(rt.subgen.calls.start.length, 1, '不重新 startActivation');
    assert.equal(rt.runtime.activeCount, 0, 'active 已清空');

    // 通知仍按既有状态机发送
    rt.clock.fireDue(200);
    await tick(); await tick();
    assert.equal(rt.wakes.length, 1, '中断通知仍发出');
    assert.equal(rt.wakes[0].id, id);
    assert.match(String(rt.wakes[0].prompt), /权限或配置已变更/);
    assert.equal(rt.subgen.calls.start.length, 1, '通知过程也不重跑');
    assert.equal(act !== undefined, true);
  } finally { rt.cleanup(); }
});

test('D2 仍合资格 → recheck 不改任务（状态/台账/deadline 不变）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt);
    const before = JSON.stringify(rt.runtime.getTask(id));
    const timersBefore = rt.clock.size();
    const auditsBefore = rt.audits.length;

    const sum = rt.runtime.recheck('config');
    assert.equal(sum.checked, 1);
    assert.deepEqual(sum.interrupted, []);
    assert.deepEqual(sum.reasons, {});
    assert.equal(JSON.stringify(rt.runtime.getTask(id)), before, '任务记录未改');
    assert.equal(rt.clock.size(), timersBefore, '不重置 deadline 定时器');
    assert.equal(rt.subgen.calls.interrupt.length, 0);
    assert.equal(rt.audits.length, auditsBefore, '不写额外审计');
    assert.equal(rt.runtime.getTask(id).state, 'running');
  } finally { rt.cleanup(); }
});

test('D3 host 档 + chat.tools=false → 中断（tools_disabled）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { scope: 'host' });
    rt.cfg.chat.tools = false;
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'tools_disabled');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('D4 group 任务 + allowInGroup=false → 中断（group_disabled）；workspace 群任务同样不允许', async () => {
  const rt = makeRuntime();
  try {
    const a = await startAndRun(rt, { room: 'group-1', sid: 'sid-g', chatKind: 'group', scope: 'host' });
    const b = await startAndRun(rt, { room: 'group-2', sid: 'sid-g2', chatKind: 'group', scope: 'workspace' });
    rt.cfg.chat.subagent.allowInGroup = false;
    const sum = rt.runtime.recheck('config');
    assert.deepEqual([...sum.interrupted].sort(), [a.id, b.id].sort());
    assert.equal(sum.reasons[a.id], 'group_disabled');
    assert.equal(sum.reasons[b.id], 'group_disabled');
    assert.equal(rt.runtime.getTask(a.id).state, 'interrupted');
    assert.equal(rt.runtime.getTask(b.id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('D5 owner 变更 → 中断（owner_changed）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt);
    rt.state.owner = 'owner2';
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'owner_changed');
    const t = rt.runtime.getTask(id);
    assert.equal(t.state, 'interrupted');
    assert.match(t.error.message, /权限或配置已变更/);
  } finally { rt.cleanup(); }
});

test('D6 bot 身份变化 → 中断（bot_changed）；取不到当前 bot 时不误杀', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt);
    rt.state.bot = '';
    assert.deepEqual(rt.runtime.recheck('config').interrupted, [], '当前 bot 取不到时不误杀');
    rt.state.bot = 'bot-2';
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'bot_changed');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('D7 stopChildJobs：只 kill owner===childId；失败独立 try/catch 继续；jobs 缺失静默', () => {
  const killed = [];
  const jobs = {
    listCalls: [],
    list(arg) {
      jobs.listCalls.push(arg);
      return [
        { id: 'j-1', owner: 'child-1' },
        { id: 'j-2', owner: 'child-2' },
        { id: 'j-3', owner: 'child-1' },
        { id: 'j-4', owner: 'child-1' },
        { id: 'j-5', owner: 'child-1' },
      ];
    },
    kill(id, owner, reason) {
      killed.push({ id, owner, reason });
      if (id === 'j-3') throw new Error('kill exploded');
      if (id === 'j-4') return false;
      return true;
    },
  };
  const rt = makeRuntime({ jobs });
  try {
    const out = rt.runtime.stopChildJobs('child-1', 'cleanup');
    assert.deepEqual(killed.map((x) => x.id), ['j-1', 'j-3', 'j-4', 'j-5'], '只 kill child-1 的作业且不因失败中断');
    assert.equal(killed.some((x) => x.id === 'j-2'), false, '其它 owner 不动');
    assert.equal(killed.every((x) => x.owner === 'child-1' && x.reason === 'cleanup'), true);
    assert.deepEqual(out, { attempted: 4, stopped: 2, failed: 2 });
    assert.equal(jobs.listCalls[0], 'child-1');
    assert.ok(rt.logs.some((l) => l.includes('子会话后台作业停止失败')), '失败只 warn');

    // jobs 服务缺失静默跳过
    const rtNoJobs = makeRuntime();
    try {
      const r2 = rtNoJobs.runtime.stopChildJobs('child-1', 'cleanup');
      assert.deepEqual(r2, { attempted: 0, stopped: 0, failed: 0 });
    } finally { rtNoJobs.cleanup(); }
  } finally { rt.cleanup(); }
});

test('D8 recheck 中断路径触发 stopChildJobs（owner 过滤）且幂等（第二次无中断）', async () => {
  const killed = [];
  const jobs = {
    list: () => [{ id: 'j-a', owner: 'child-x' }, { id: 'j-b', owner: 'other-child' }],
    kill: (id, owner, reason) => { killed.push({ id, owner, reason }); return true; },
  };
  const rt = makeRuntime({ jobs });
  try {
    const { id } = await startAndRun(rt, { child: 'child-x' });
    rt.cfg.chat.subagent.enabled = false;
    const first = rt.runtime.recheck('config');
    assert.deepEqual(first.interrupted, [id]);
    assert.deepEqual(killed.map((x) => x.id), ['j-a'], '只清理本任务子会话的作业');
    assert.equal(killed[0].reason, 'interrupted');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');

    const second = rt.runtime.recheck('config');
    assert.equal(second.checked, 0, '已终态不再计入');
    assert.deepEqual(second.interrupted, [], '第二次无中断（幂等）');
    assert.deepEqual(second.reasons, {});
    assert.equal(killed.length, 1, '不重复 kill');
  } finally { rt.cleanup(); }
});

test('D9 重启恢复回归：load() 仍只标 interrupted（INTERRUPTED_RESTART）不重跑，恢复时清理子会话作业', async () => {
  const dir = freshDir();
  const file = join(dir, 'delegation', 'tasks.json');
  mkdirSync(join(dir, 'delegation'), { recursive: true });
  const base = { kind: 'subagent', room: 'room-1', sid: 'sid-1', user: 'owner1', login: '', botId: 'bot-1', platform: 'qq', now: NOW };
  const starting = createTask({ ...base, id: 'aaaaaaaaaaaa', child: 'child-a', goal: '启动中遗留' });
  const running = createTask({ ...base, id: 'bbbbbbbbbbbb', child: 'child-b', goal: '运行中遗留' });
  starting.bucket = 'owner'; starting.chatKind = 'c2c'; starting.sessionKey = 'room-1';
  running.bucket = 'owner'; running.chatKind = 'c2c'; running.sessionKey = 'room-1';
  writeFileSync(file, JSON.stringify({
    v: 1, scope: { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' }, seq: 2, updatedAt: NOW, tasks: [starting, running],
  }), 'utf8');
  const killed = [];
  const jobs = {
    list: () => [{ id: 'ja', owner: 'child-a' }, { id: 'jb', owner: 'child-b' }, { id: 'jc', owner: 'child-c' }],
    kill: (id, owner) => { killed.push(id); return true; },
  };
  const rt = makeRuntime({ dir, jobs });
  try {
    const res = rt.runtime.load();
    assert.equal(res.ok, true);
    assert.equal(rt.subgen.calls.start.length, 0, 'load 不重跑');
    assert.deepEqual(rt.subgen.calls.interrupt.map((x) => x.child).sort(), ['child-a', 'child-b']);
    const byId = Object.fromEntries(rt.runtime.listTasks().map((t) => [t.id, t]));
    assert.equal(byId.aaaaaaaaaaaa.state, 'interrupted');
    assert.equal(byId.aaaaaaaaaaaa.error.code, 'INTERRUPTED_RESTART');
    assert.equal(byId.bbbbbbbbbbbb.state, 'interrupted');
    assert.equal(byId.bbbbbbbbbbbb.error.code, 'INTERRUPTED_RESTART');
    assert.deepEqual(killed.sort(), ['ja', 'jb'], '恢复中断路径按 owner 清理子会话作业');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* B1–B4 后台任务 recheck                                              */
/* ------------------------------------------------------------------ */

test('B1 queued 任务 + kind 被移出 enabledKinds → cancelled（原因权限或配置已变更），running 仍允许不动', async () => {
  const f = freshBg();
  try {
    const d = deferredExec();
    const runner = createBgRunner({
      file: f.file,
      config: () => f.bg,
      timers: f.timers,
      log: { warn: () => {}, info: () => {} },
      audit: (e) => f.audits.push(e),
      ownerOf: () => 'owner1',
      exec: d.exec,
    });
    const a = runner.submit({ kind: 'profile-rebuild', label: '在跑' });
    const b = runner.submit({ kind: 'gist-impression', label: '排队待取消' });
    const c = runner.submit({ kind: 'mind-refresh', label: '排队仍允许' });
    await tick(5);
    assert.equal(runner.view(a.task.id).status, 'running');
    assert.equal(runner.view(b.task.id).status, 'queued');
    assert.equal(runner.view(c.task.id).status, 'queued');

    f.bg.kinds = ['profile-rebuild', 'mind-refresh'];
    const sum = runner.recheck('config');
    assert.deepEqual(sum.cancelled, [b.task.id]);
    assert.deepEqual(sum.cancelling, []);
    assert.equal(sum.reasons[b.task.id], 'kind_disabled');
    assert.equal(runner.view(b.task.id).status, 'cancelled');
    assert.match(runner.view(b.task.id).error.message, /权限或配置已变更/);
    assert.equal(runner.view(a.task.id).status, 'running', '仍允许的 running 不动');
    assert.equal(runner.view(c.task.id).status, 'queued', '仍允许的 queued 不动');
    assert.ok(f.audits.some((x) => x.op === 'bg.task.recheck' && /status=cancelled/.test(x.note)));
    assert.equal(d.calls.some((x) => x.id === b.task.id), false, '被取消的 queued 不执行');

    d.pending.get(a.task.id).resolve({ summary: '完成' });
    await tick(10);
    assert.equal(runner.view(a.task.id).status, 'done');
  } finally { f.cleanup(); }
});

test('B2 running + background.enabled 关 → 触发既有取消（cancelRequested/abort），确认后落 cancelled；queued 直接 cancelled', async () => {
  const f = freshBg();
  try {
    let signalRef = null;
    const runner = createBgRunner({
      file: f.file,
      config: () => f.bg,
      timers: f.timers,
      log: { warn: () => {}, info: () => {} },
      audit: (e) => f.audits.push(e),
      ownerOf: () => 'owner1',
      exec: (task, { signal }) => new Promise((resolve, reject) => {
        signalRef = signal;
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'aborted' })));
      }),
      notify: async () => ({ ok: true }),
    });
    const a = runner.submit({ kind: 'profile-rebuild', label: '运行中' });
    const b = runner.submit({ kind: 'gist-impression', label: '排队中' });
    await tick(5);
    assert.equal(signalRef.aborted, false);

    f.bg.enabled = false;
    const sum = runner.recheck('config');
    assert.deepEqual(sum.cancelling, [a.task.id]);
    assert.deepEqual(sum.cancelled, [b.task.id]);
    assert.equal(sum.reasons[a.task.id], 'background_disabled');
    assert.equal(sum.reasons[b.task.id], 'background_disabled');
    assert.equal(runner.view(a.task.id).status, 'running', 'running 走既有取消，不直接改终态');
    assert.equal(runner.view(a.task.id).cancelRequested, true);
    assert.equal(signalRef.aborted, true, 'abort 已触发');
    assert.match(runner.view(a.task.id).error.message, /权限或配置已变更/);
    assert.equal(runner.view(b.task.id).status, 'cancelled');
    assert.match(runner.view(b.task.id).error.message, /权限或配置已变更/);
    assert.ok(f.audits.some((x) => x.op === 'bg.task.recheck' && /status=running/.test(x.note)));

    await tick(10);
    assert.equal(runner.view(a.task.id).status, 'cancelled', '生产方确认 abort 后落 cancelled');
    assert.match(runner.view(a.task.id).error.message, /权限或配置已变更/);

    // 幂等：第二次 recheck 不再报告取消
    const again = runner.recheck('config');
    assert.deepEqual(again.cancelling, []);
    assert.deepEqual(again.cancelled, []);
    assert.deepEqual(again.reasons, {});
  } finally { f.cleanup(); }
});

test('B3 bg recheck 仍允许 / 停用态零副作用 / 幂等', () => {
  const f = freshBg();
  try {
    const runner = f.runner;
    const a = runner.submit({ kind: 'profile-rebuild', label: '允许1' });
    assert.equal(a.task.status, 'running');
    const auditsBefore = f.audits.length;
    const sum = runner.recheck('config');
    assert.equal(sum.checked, 1);
    assert.deepEqual(sum.cancelled, []);
    assert.deepEqual(sum.cancelling, []);
    assert.deepEqual(sum.reasons, {});
    assert.equal(runner.view(a.task.id).status, 'running', '仍允许不动');
    assert.equal(f.audits.length, auditsBefore, '不写额外审计');

    // 停用态（无任务）零副作用
    const f2 = freshBg({ bg: { enabled: false } });
    try {
      const s2 = f2.runner.recheck('config');
      assert.deepEqual(s2, { checked: 0, cancelled: [], cancelling: [], reasons: {} });
      assert.equal(existsSync(f2.file), false, '不写台账');
    } finally { f2.cleanup(); }
  } finally { f.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* H1 host 接线契约                                                    */
/* ------------------------------------------------------------------ */

test('H1 host 接线：applyConfigBody 落定后调两个 recheck（空引用安全）；ensureDelegation 先 recheck；hostCaps 注入', () => {
  const body = between(HOST_TS, 'function applyConfigBody(', 'const extConfigHooks', 'applyConfigBody');
  const saveIdx = body.indexOf('cfg = fullSave ? saveConfig(body) : patchConfig(body)');
  const recheckIdx = body.indexOf("recheckAfterConfigChange('config')");
  const retIdx = body.indexOf('return {\n      status: 200');
  assert.ok(saveIdx > 0 && recheckIdx > saveIdx && retIdx > recheckIdx, 'recheck 必须在 cfg 落定之后、返回之前');

  const helper = between(HOST_TS, 'function recheckAfterConfigChange(', 'function applyConfigBody', 'recheckAfterConfigChange');
  assert.match(helper, /delegationRuntime\.recheck\(source\)/, '调用委派 recheck');
  assert.match(helper, /bgRunner\.recheck\(source\)/, '调用后台 recheck');
  assert.match(helper, /bgRunner && typeof bgRunner\.recheck === 'function'/, '空引用安全（提前声明 + 判空）');
  const declIdx = HOST_TS.indexOf('let bgRunner: any = null');
  const helperIdx = HOST_TS.indexOf('function recheckAfterConfigChange(');
  assert.ok(declIdx > 0 && helperIdx > declIdx, 'bgRunner 必须在 helper 之前以 let 提前声明（避免 TDZ）');
  assert.equal(/typeof bgRunner(?!\.)/.test(HOST_TS), false, '不再对 bgRunner 绑定本身使用 typeof（对 TDZ 绑定不安全；仅允许 typeof bgRunner.recheck）');
  assert.equal((HOST_TS.match(/bgRunner = createBgRunner\(\{/g) || []).length, 1, '构造处改为赋值且仅 1 处');
  assert.equal(/const bgRunner\b/.test(HOST_TS), false, '不再用 const 延迟声明 bgRunner');
  assert.match(helper, /catch/, '异常旁路不阻断保存');
  assert.equal(/createDelegationRuntime|createBgRunner/.test(helper), false, '不因未启用而创建实例');

  const ensure = between(HOST_TS, 'function ensureDelegation()', 'function ensureTaskTool(', 'ensureDelegation');
  const disabledBlock = between(ensure, 'if (cfg.chat?.subagent?.enabled !== true) {', 'return null;', 'ensureDelegation 关闭分支');
  assert.ok(disabledBlock.indexOf("delegationRuntime.recheck('config')") > 0, '关闭分支先 recheck');
  assert.ok(
    disabledBlock.indexOf("delegationRuntime.recheck('config')") < disabledBlock.indexOf('delegationRuntime.resetDegradation()'),
    'recheck 在 resetDegradation 之前',
  );
  assert.equal(/createDelegationRuntime/.test(disabledBlock), false, '关闭分支不新建 runtime');

  assert.match(HOST_TS, /saveCfg: \(next\) => \{[\s\S]{0,160}recheckAfterConfigChange\('config'\)/, 'saveCfg 旁路也触发 recheck');
  assert.match(HOST_TS, /ownerAliases: next \}\);\s*recheckAfterConfigChange\('owner'\)/, 'ownerAliases 路由触发 recheck');

  const caps = between(HOST_TS, 'delegationRuntime = createDelegationRuntime({', 'const loaded = delegationRuntime.load()', 'hostCaps');
  assert.match(caps, /ownerOf: \(\) =>/, '注入 ownerOf');
  assert.match(caps, /botIdOf: \(\) =>/, '注入 botIdOf');
  assert.match(caps, /getJobs: \(\) =>/, '注入 getJobs（ctx.get("jobs")）');
  assert.match(caps, /subscriptionIdentityOf\(\)/, 'bot 身份沿用宿主口径');
});
