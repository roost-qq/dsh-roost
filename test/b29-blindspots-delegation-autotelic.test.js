/**
 * 批29 · 261：231 §4.2 剩余测试盲区（委派 recheck starting / 后台 cancel 无 controller / 自驱 216 post-step）。
 *
 * 覆盖：
 *   · `delegationRuntime.recheck` 对 `starting` 状态任务（launch 尚未完成、active 已有 controller）
 *     在撤权后走既有 interrupt 终态并 abort controller；仍合资格时不动；
 *   · `bg-runner` 在 controller 缺失的 running 任务上 `cancel()` 不抛错、标 cancelRequested、
 *     不排宽限定时器（经公开 `clear()` 停用后可达；正常运行态 controller 恒存在，见报告）；
 *   · 自驱 216：步骤 1 执行后观察窗口变化 → post-step guard 在步骤 2 前拦下，整单 blocked
 *     并写等待名单；窗口未变时两步照常跑完。
 *
 * 跑法：node --test test/b29-blindspots-delegation-autotelic.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDelegationStore } from '../src/delegation-store.js';
import { createDelegationRuntime } from '../src/delegation-runtime.js';
import { createBgRunner } from '../src/bg-runner.js';
import { createExecV5 } from '../src/autotelic-exec.js';
import { createAutotelic, WAITING_FILE, readWaitingObservations } from '../src/autotelic.js';
import { TAG_VOCAB } from '../src/autotelic-plan.js';

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const goodTag = TAG_VOCAB[0].tag;

function freshDir(t, prefix = 'roost-b29-deleg-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* 忽略 */ } });
  return d;
}

function makeClock(start = NOW) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    size: () => timers.size,
  };
}

function cfgOn(over = {}) {
  return {
    chat: {
      tools: true,
      subagent: {
        enabled: true, forceDelegate: false, taskTimeoutMin: 30,
        maxActive: 6, maxActivePerUser: 2, resultMaxChars: 4000, maxTaskChars: 8000,
        noticeRetries: 3, dedupeWindowSec: 60, ...over,
      },
    },
  };
}

/** starting 夹具：startActivation 返回永不 resolve 的 Promise，任务停在 starting 等 launch。 */
function makeDelegationRig(t) {
  const dir = freshDir(t);
  const file = join(dir, 'delegation', 'tasks.json');
  const clock = makeClock();
  const logs = [];
  const log = {
    info: (m) => logs.push(['info', m].map(String).join(' ')),
    warn: (m) => logs.push(['warn', m].map(String).join(' ')),
    debug: (m) => logs.push(['debug', m].map(String).join(' ')),
  };
  const store = createDelegationStore({
    file,
    scope: { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' },
    log,
    now: clock.now,
  });
  const calls = { start: [], interrupt: [] };
  const sub = {
    getProvider: (provider) => ({ provider, continuable: true }),
    startActivation(spec) {
      calls.start.push(spec);
      return new Promise(() => {});
    },
    interrupt: (child, why) => calls.interrupt.push({ child, why }),
    cancel: () => {},
  };
  const cfg = cfgOn();
  const audits = [];
  const runtime = createDelegationRuntime({
    cfg: () => cfg,
    store,
    log,
    now: clock.now,
    wake: async () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: () => sub,
      parentOf: () => ({ id: 'parent-agent', ctx: {} }),
      workRoot: () => join(dir, 'delegation'),
      filesRoot: () => join(dir, 'delegation', 'files'),
      interruptChild: (child, why) => calls.interrupt.push({ child, why }),
      recordUsage: () => {},
      audit: (e) => audits.push(e),
      ownerOf: () => 'owner1',
      botIdOf: () => 'bot-1',
      getJobs: () => null,
    },
  });
  runtime.load();
  return { dir, file, cfg, runtime, calls, audits, logs };
}

function startInput(over = {}) {
  return {
    goal: '整理本周记录并给出结论', room: 'room-1', sid: 'sid-1', user: 'owner1',
    rank: 5, bucket: 'owner', chatKind: 'c2c', sessionKey: 'room-1',
    login: 'owner1', botId: 'bot-1', platform: 'qq', scope: 'host', filename: '',
    ...over,
  };
}

/* ------------------------------------------------------------------------- */
/* 一、委派 recheck：starting 状态任务                                          */
/* ------------------------------------------------------------------------- */

test('1 delegation recheck starting + 撤权：interrupted、abort controller、interruptChild、notice pending', async (t) => {
  const rt = makeDelegationRig(t);
  const r = rt.runtime.start(startInput());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.state, 'starting', 'start 立即返回 starting');
  await tick(5);
  assert.equal(rt.calls.start.length, 1, 'launchTask 已调用 startActivation');
  const before = rt.runtime.getTask(r.id);
  assert.equal(before.state, 'starting', '激活未返回时任务保持 starting');

  rt.cfg.chat.subagent.enabled = false;
  const sum = rt.runtime.recheck('config');
  assert.equal(sum.checked, 1, 'starting 属于 active，必须被复核');
  assert.deepEqual(sum.interrupted, [r.id]);
  assert.equal(sum.reasons[r.id], 'subagent_disabled');

  const after = rt.runtime.getTask(r.id);
  assert.equal(after.state, 'interrupted', '走既有 interrupt 终态');
  assert.equal(after.error.code, 'ABORTED');
  assert.match(after.error.message, /权限或配置已变更/);
  assert.equal(after.notice.state, 'pending', '通知保留 pending');
  assert.equal(rt.calls.interrupt.some((x) => x.child === after.child && x.why === 'interrupted'), true,
    'interruptChild 被调用');
  assert.ok(rt.audits.some((x) => x.op === 'task.recheck' && /config:subagent_disabled/.test(x.note || '')),
    '审计记 task.recheck');

  /** abort controller 后 launchTask 的 race 应退出，不得再落 failed/覆盖 interrupted */
  await tick(10);
  assert.equal(rt.runtime.getTask(r.id).state, 'interrupted');
  assert.equal(rt.calls.start.length, 1, '不重新启动');

  const again = rt.runtime.recheck('config');
  assert.equal(again.checked, 0, '已终态不再计入（幂等）');
  assert.deepEqual(again.interrupted, []);
});

test('2 delegation recheck starting + 仍合资格：不改状态、不中断', async (t) => {
  const rt = makeDelegationRig(t);
  const r = rt.runtime.start(startInput());
  await tick(5);
  assert.equal(rt.runtime.getTask(r.id).state, 'starting');
  const sum = rt.runtime.recheck('config');
  assert.equal(sum.checked, 1);
  assert.deepEqual(sum.interrupted, []);
  assert.equal(rt.runtime.getTask(r.id).state, 'starting', '合资格的 starting 任务保持不动');
  assert.equal(rt.calls.interrupt.length, 0);
});

/* ------------------------------------------------------------------------- */
/* 二、后台 cancel：controller 缺失分支（公开 clear() 后可达）                    */
/* ------------------------------------------------------------------------- */

function fakeTimers() {
  const items = [];
  return {
    items,
    after(fn, ms, label) { const e = { fn, ms, label, done: false }; items.push(e); return e; },
    clearAll() { items.length = 0; },
    size() { return items.length; },
  };
}

test('3 bg-runner cancel：running 任务 controller 缺失（clear 后）不抛错、标 cancelRequested、不排宽限定时器', async (t) => {
  const dir = freshDir(t, 'roost-b29-bg-');
  const file = join(dir, 'background', 'tasks.json');
  const timers = fakeTimers();
  const audits = [];
  const bg = {
    enabled: true, maxConcurrent: 1, queueMax: 8, timeoutSec: 30, cancelGraceSec: 15,
    keepTerminalDays: 7, keepTerminalMax: 200, notifyOnDone: false,
    notifyTimer: 'failures', notifyMaxChars: 180, notifyMaxPerHour: 6,
    kinds: ['profile-rebuild', 'gist-impression', 'mind-refresh'],
  };
  let signals = [];
  const runner = createBgRunner({
    file,
    config: () => bg,
    now: () => NOW,
    rand: () => 'r001',
    timers,
    log: { warn: () => {}, info: () => {} },
    audit: (e) => audits.push(e),
    ownerOf: () => 'owner1',
    exec: (task, { signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    },
  });
  const a = runner.submit({ kind: 'profile-rebuild', label: '运行中' });
  await tick(5);
  assert.equal(a.task.status, 'running');
  assert.equal(signals.length, 1);

  /** 公开 stop/clear：清空 controllers 但按契约不写终态（重启按恢复语义收尾） */
  runner.clear();
  assert.equal(runner.view(a.task.id).status, 'running', 'clear 不写终态');
  const timersAfterClear = timers.size();

  const r = runner.cancel(a.task.id);
  assert.ok(r && r.changed === true, 'cancel 返回 changed:true 且不抛错');
  const v = runner.view(a.task.id);
  assert.equal(v.status, 'running', 'running 只标 cancelRequested');
  assert.equal(v.cancelRequested, true, 'controller 缺失也要标 cancelRequested');
  assert.equal(timers.size(), timersAfterClear, 'controller 缺失不排 cancel-grace 定时器');
  assert.equal(signals[0].aborted, true, 'clear 已 abort 在途 signal；cancel 无 controller 可再用，仅标 cancelRequested');

  const sum = runner.recheck('config');
  assert.deepEqual(sum, { checked: 0, cancelled: [], cancelling: [], reasons: {} },
    'clear 后 runner 已停止，recheck 零副作用');
});

/* ------------------------------------------------------------------------- */
/* 三、自驱 216：post-step 窗口变化触发守卫                                      */
/* ------------------------------------------------------------------------- */

function obsRow(id, at, text, chatId, source = 'chat', tag = goodTag) {
  return { id, at, ts: at, source, tag, text, chatId };
}

function plannerOneTicket() {
  return {
    decideRound: async () => ({
      outcome: 'tickets', candidates: [], verdicts: ['pass'], whys: ['ok'], deadReasons: [],
      tickets: [{
        id: 'tk-post-1', intent: '验证步骤后守卫', tag: goodTag, reason: '两次观察',
        evidence: ['a1', 'a2'],
        steps: [
          { desc: '第一步：读笔记', level: 'read-only' },
          { desc: '第二步：继续整理', level: 'read-only' },
        ],
        budget: { maxSteps: 2, timeoutMs: 5000 }, ownerSide: false,
      }],
    }),
  };
}

test('4 自驱 216 post-step：步骤 1 执行后窗口变化 → 步骤 2 前 blocked、写等待名单', async (t) => {
  const dir = freshDir(t, 'roost-b29-auto-');
  const rowsRef = { rows: [
    obsRow('a1', 1000, '房间A观察一：今天提到整理笔记', 'roomA'),
    obsRow('a2', 2000, '房间A观察二：又说了一次整理笔记', 'roomA'),
  ] };
  const observe = { list: () => rowsRef.rows };
  const executed = [];
  const executor = createExecV5({
    settings: () => ({ maxTasksActive: 5 }),
    hooks: {
      execStep: async (step) => {
        executed.push(step.desc);
        if (executed.length === 1) {
          /** 步骤 1 执行期间窗口出现新观察 → 签名变化 */
          rowsRef.rows.push(obsRow('a3', 3000, '房间A新观察：窗口已经变了', 'roomA'));
        }
        return { ok: true, observation: '完成' };
      },
    },
    log: {},
  });
  const e = createAutotelic({
    dir, cfgOf: () => ({ enabled: true }), observe, planner: plannerOneTicket(),
    executor, log: () => {},
  });
  const d = await e.decide({ round: 1 });
  assert.equal(d.outcome, 'tickets');
  const ticket = d.tickets[0];
  const sig = ticket.evidenceSnapshot.signature;
  assert.ok(sig, '行动单带证据快照签名');

  const r = await e.execute(ticket);
  assert.equal(r.status, 'blocked', 'post-step 守卫应把整单收场为 blocked');
  assert.equal(r.ok, false);
  assert.equal(r.blocked, true);
  assert.deepEqual(executed, ['第一步：读笔记'], '步骤 1 已执行，步骤 2 被拦下不得执行');
  assert.equal(r.signature, sig, '返回原证据签名');
  assert.match(String(r.why), /窗口签名已变化|blocked/, `why 应说明窗口变化：${r.why}`);
  assert.equal(existsSync(join(dir, WAITING_FILE)), true, 'blocked 签名写入等待名单');
  const waiting = readWaitingObservations(join(dir, WAITING_FILE));
  assert.ok(waiting.some((x) => x.signature === sig), '等待名单含该证据签名');
});

test('5 自驱 216 post-step 对照：窗口未变时两步正常跑完（done）', async (t) => {
  const dir = freshDir(t, 'roost-b29-auto-ok-');
  const rowsRef = { rows: [
    obsRow('a1', 1000, '房间A观察一：今天提到整理笔记', 'roomA'),
    obsRow('a2', 2000, '房间A观察二：又说了一次整理笔记', 'roomA'),
  ] };
  const observe = { list: () => rowsRef.rows };
  const executed = [];
  const executor = createExecV5({
    settings: () => ({ maxTasksActive: 5 }),
    hooks: {
      execStep: async (step) => {
        executed.push(step.desc);
        return { ok: true, observation: '完成' };
      },
    },
    log: {},
  });
  const e = createAutotelic({
    dir, cfgOf: () => ({ enabled: true }), observe, planner: plannerOneTicket(),
    executor, log: () => {},
  });
  const d = await e.decide({ round: 1 });
  const r = await e.execute(d.tickets[0]);
  assert.equal(r.ok, true, r.why || '');
  assert.equal(r.status, 'done');
  assert.deepEqual(executed, ['第一步：读笔记', '第二步：继续整理'], '窗口稳定时两步都执行');
  assert.equal(existsSync(join(dir, WAITING_FILE)), false, '未 blocked 不写等待名单');
});
