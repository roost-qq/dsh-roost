/**
 * 240 · 批24 · 231 B-09：升级前旧任务（无 authSnapshot）不因 owner/bot 回退值被误中断。
 *
 * 覆盖：
 *   · 无 authSnapshot + user≠ownerId 的旧任务 running → recheck 不中断（修前红：owner_changed）；
 *   · legacy 任务仍校验配置类判据：subagent.enabled / allowInGroup / chat.tools / resolveTaskScope；
 *   · legacy 任务跳过 owner/bot 比对（bot 变化也不误杀）；
 *   · 有 authSnapshot 的新任务 owner/bot 变化仍中断（保持型）；
 *   · 源码契约：snapshotOf 回退分支带 legacy 标记、checkEligibility 在 owner/bot 比对之前跳过 legacy；
 *     snapshotOf 仅在 checkEligibility 内调用一次（不落盘、不污染对外对象）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDelegationStore } from '../src/delegation-store.js';
import { createDelegationRuntime } from '../src/delegation-runtime.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const RUNTIME_TS = readFileSync(join(ROOT, 'ts-src', 'delegation-runtime.ts'), 'utf8');

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

function freshDir(prefix = 'roost-b24-legacy-') {
  return mkdtempSync(join(tmpdir(), prefix));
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
    fireDue: (advanceMs = 0) => {
      const target = t + Math.max(0, advanceMs);
      while (true) {
        const list = [...timers.entries()].filter(([, tm]) => tm.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (!list.length) break;
        const [id, tm] = list[0];
        timers.delete(id);
        t = Math.max(t, tm.at);
        tm.fn();
      }
      t = Math.max(t, target);
    },
  };
}

function makeSubagents() {
  const calls = { start: [], interrupt: [] };
  const sub = {
    getProvider: (provider) => ({ provider, continuable: true }),
    startActivation(spec) {
      calls.start.push(spec);
      let resolveResult;
      const result = new Promise((res) => { resolveResult = res; });
      return {
        childId: spec.childId,
        id: 'act-' + spec.childId,
        agent: { id: 'sub-agent', steer: async () => {}, cancel: () => {} },
        result,
        dispose: async () => {},
        resolve: resolveResult,
      };
    },
    interrupt: (child, why) => calls.interrupt.push({ child, why }),
    cancel: () => {},
  };
  return { sub, calls };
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

function makeRuntime() {
  const dir = freshDir();
  const file = join(dir, 'delegation', 'tasks.json');
  const clock = makeClock(NOW);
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
  const subgen = makeSubagents();
  const cfg = cfgOn();
  const state = { owner: 'owner1', bot: 'bot-1' };
  const runtime = createDelegationRuntime({
    cfg: () => cfg,
    store,
    log,
    now: clock.now,
    wake: async () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: () => subgen.sub,
      parentOf: () => ({ id: 'parent-agent', ctx: {} }),
      workRoot: () => join(dir, 'delegation'),
      filesRoot: () => join(dir, 'delegation', 'files'),
      interruptChild: (child, why) => subgen.calls.interrupt.push({ child, why }),
      recordUsage: () => {},
      audit: () => {},
      ownerOf: () => state.owner,
      botIdOf: () => state.bot,
      getJobs: () => null,
    },
  });
  return {
    dir, clock, logs, subgen, runtime, cfg, state,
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
  return { id: r.id, t };
}

/** 模拟升级前落盘的旧任务：去掉 authSnapshot（内存任务对象即持久化对象本身）。 */
function stripSnapshot(rt, id) {
  const t = rt.runtime.getTask(id);
  assert.ok(t && t.authSnapshot && typeof t.authSnapshot === 'object', '新任务应带 authSnapshot');
  delete t.authSnapshot;
  assert.equal(t.authSnapshot, undefined, '旧任务无 authSnapshot');
  return t;
}

/* ------------------------------------------------------------------ */
/* L1–L6 旧任务（无 authSnapshot）                                     */
/* ------------------------------------------------------------------ */

test('L1 旧任务无 authSnapshot、user≠ownerId、running → recheck 不中断（修前红：owner_changed）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { user: 'admin-openid' });
    stripSnapshot(rt, id);
    const sum = rt.runtime.recheck('config');
    assert.equal(sum.checked, 1);
    assert.deepEqual(sum.interrupted, [], '旧任务不应被误中断');
    assert.deepEqual(sum.reasons, {});
    const t = rt.runtime.getTask(id);
    assert.equal(t.state, 'running', '运行中状态保持');
    assert.equal(rt.subgen.calls.interrupt.length, 0);
  } finally { rt.cleanup(); }
});

test('L2 旧任务 + subagent.enabled=false → 仍中断（subagent_disabled）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { user: 'admin-openid' });
    stripSnapshot(rt, id);
    rt.cfg.chat.subagent.enabled = false;
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'subagent_disabled');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('L3 旧群任务 + allowInGroup=false → 仍中断（group_disabled）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { room: 'group-1', sid: 'sid-g', chatKind: 'group', scope: 'host', user: 'admin-openid' });
    stripSnapshot(rt, id);
    rt.cfg.chat.subagent.allowInGroup = false;
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'group_disabled');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('L4 旧 host 任务 + chat.tools=false → 仍中断（tools_disabled）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { scope: 'host', user: 'admin-openid' });
    stripSnapshot(rt, id);
    rt.cfg.chat.tools = false;
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'tools_disabled');
  } finally { rt.cleanup(); }
});

test('L5 旧 host 任务 bucket 不在允许范围 → 仍中断（scope_revoked）', async () => {
  const rt = makeRuntime();
  try {
    const { id, t } = await startAndRun(rt, { scope: 'host', bucket: 'owner', user: 'admin-openid' });
    stripSnapshot(rt, id);
    t.bucket = 'stranger';
    t.user = 'admin-openid';
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'scope_revoked');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('L6 旧任务 owner/bot 均变化 → 不误杀（跳过 owner/bot 比对）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { user: 'admin-openid', botId: 'bot-old' });
    stripSnapshot(rt, id);
    rt.state.owner = 'owner2';
    rt.state.bot = 'bot-2';
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [], 'legacy 任务不比较 owner/bot');
    assert.equal(rt.runtime.getTask(id).state, 'running');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* N1–N2 新任务（有 authSnapshot）保持型语义                            */
/* ------------------------------------------------------------------ */

test('N1 新任务（有 authSnapshot）+ owner 变更 → 仍中断（owner_changed）', async () => {
  const rt = makeRuntime();
  try {
    const { id, t } = await startAndRun(rt);
    assert.equal(typeof t.authSnapshot, 'object', '新任务带快照');
    rt.state.owner = 'owner2';
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'owner_changed');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('N2 新任务（有 authSnapshot）+ bot 变更 → 仍中断（bot_changed）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt);
    rt.state.bot = 'bot-2';
    const sum = rt.runtime.recheck('config');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'bot_changed');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* S1 源码契约                                                         */
/* ------------------------------------------------------------------ */

test('S1 源码契约：回退分支带 legacy:true；legacy 在配置类判据之后、owner/bot 比对之前跳过；snapshotOf 仅内用', () => {
  const snapFn = between(RUNTIME_TS, 'function snapshotOf(', 'function checkEligibility(', 'snapshotOf');
  const branches = snapFn.split('return {').slice(1);
  assert.equal(branches.length, 2, 'snapshotOf 恰有两个分支');
  assert.match(branches[0], /legacy:\s*false/, '有 authSnapshot 分支 legacy:false');
  assert.match(branches[1], /legacy:\s*true/, '无 authSnapshot 回退分支 legacy:true');
  assert.match(branches[1], /ownerId:\s*String\(t\?\.user \?\? ''\)/, '回退 ownerId 仍取 t.user（仅字段归一，不用于 legacy 比对）');

  const elig = between(RUNTIME_TS, 'function checkEligibility(', 'function recheck(', 'checkEligibility');
  const legacySkip = elig.search(/if\s*\(\s*snap\.legacy\s*===\s*true\s*\)\s*return\s*\{\s*ok:\s*true\s*\}/);
  const ownerIdx = elig.indexOf("'owner_changed'");
  const botIdx = elig.indexOf("'bot_changed'");
  const subIdx = elig.indexOf("'subagent_disabled'");
  const groupIdx = elig.indexOf("'group_disabled'");
  const toolsIdx = elig.indexOf("'tools_disabled'");
  const scopeIdx = elig.indexOf("'scope_revoked'");
  assert.ok(legacySkip > 0, 'checkEligibility 存在 legacy 跳过分支');
  assert.ok(legacySkip > subIdx && legacySkip > groupIdx && legacySkip > toolsIdx && legacySkip > scopeIdx, '全局/群/tools/scope 判据仍先于 legacy 跳过');
  assert.ok(legacySkip < ownerIdx, 'legacy 跳过在 owner_changed 比对之前');
  assert.ok(legacySkip < botIdx, 'legacy 跳过在 bot_changed 比对之前');

  assert.equal((RUNTIME_TS.match(/snapshotOf\(/g) || []).length, 2, 'snapshotOf 仅定义 1 处 + checkEligibility 内调用 1 处（无落盘调用点）');
  const callLine = RUNTIME_TS.split('\n').find((l) => /const snap = snapshotOf\(task\)/.test(l)) || '';
  assert.ok(callLine, '唯一调用点在 checkEligibility');
  assert.equal(/persist|writeJson|writeFile|store\./.test(snapFn), false, 'snapshotOf 内无持久化/落盘调用');
});
