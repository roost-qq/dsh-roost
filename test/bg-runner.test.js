// F2 B1 · 后台任务运行器（bg-runner.ts）单测：
// 并发串行、超时/中止、取消语义（queued/running 不撒谎）、去重/队列满、失败脱敏、
// 隐私视图、回执 WAL + U15 五分类、启动恢复不重跑、clear 清理。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBgRunner } from '../src/bg-runner.js';
import { createBgStore } from '../src/bg-store.js';
import { createTask, transition, claimNotify, BG_DEFAULT_KINDS } from '../src/bg-tasks.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 2500, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(5);
  }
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
    clearAll() {
      closed = true;
      items.length = 0;
    },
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

function fresh(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-bg-runner-'));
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
  let seq = 0;
  const make = (extra = {}) => createBgRunner({
    file,
    config: () => bg,
    now: over.now || (() => Date.now()),
    rand: over.rand || (() => `r${String(++seq).padStart(3, '0')}`),
    timers,
    log: { warn: (m) => logs.push(String(m)), info: () => {} },
    audit: (e) => audits.push(e),
    ownerOf: over.ownerOf || (() => 'owner1'),
    ...(over.exec ? { exec: over.exec } : {}),
    ...(over.notify ? { notify: over.notify } : {}),
    ...extra,
  });
  const readLedger = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  const ledgerTask = (id) => readLedger()?.tasks?.find((t) => t.id === id) || null;
  return {
    dir, file, timers, audits, logs, bg, make, readLedger, ledgerTask,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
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

test('T5 并发串行：maxConcurrent=1 只跑第一个，其余 queued，完成一个才起下一个', async () => {
  const f = fresh();
  try {
    const d = deferredExec();
    const runner = f.make({ exec: d.exec });
    const s1 = runner.submit({ kind: 'profile-rebuild', label: '任务A' });
    const s2 = runner.submit({ kind: 'gist-impression', label: '任务B' });
    const s3 = runner.submit({ kind: 'mind-refresh', label: '任务C' });
    assert.equal(s1.task.status, 'running', '第一个立即 running');
    assert.equal(s2.task.status, 'queued');
    assert.equal(s3.task.status, 'queued');
    await tick(5);
    assert.equal(d.calls.length, 1, '仅一个执行器被调用');
    assert.equal(d.calls[0].id, s1.task.id);
    assert.equal(runner.snapshot().running, 1);
    assert.equal(runner.snapshot().queued, 2);

    d.pending.get(s1.task.id).resolve({ summary: 'A 完成' });
    await waitFor(() => d.calls.length === 2, 2000, '第二个开始');
    assert.equal(runner.view(s1.task.id).status, 'done');
    assert.equal(runner.view(s2.task.id).status, 'running');
    assert.equal(runner.view(s3.task.id).status, 'queued');

    d.pending.get(s2.task.id).resolve({ summary: 'B 完成' });
    await waitFor(() => d.calls.length === 3);
    d.pending.get(s3.task.id).resolve({ summary: 'C 完成' });
    await waitFor(() => runner.view(s3.task.id).status === 'done');

    const ledger = f.readLedger();
    assert.deepEqual(ledger.tasks.map((t) => t.status), ['done', 'done', 'done']);
    assert.equal(ledger.tasks.every((t) => t.finishedAt > 0), true);
    assert.equal(f.audits.filter((a) => a.op === 'bg.task.create').length, 3);
  } finally { f.cleanup(); }
});

test('T6 超时中止：超时触发 abort → 生产方拒绝 → failed(timeout)', async () => {
  const f = fresh();
  try {
    let capturedSignal = null;
    let abortedAt = 0;
    const runner = f.make({
      exec: (task, { signal }) => {
        capturedSignal = signal;
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedAt = Date.now();
            reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'aborted' }));
          });
        });
      },
      notify: async () => ({ ok: true, id: 'm1' }),
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '会超时' });
    await tick(5);
    assert.equal(capturedSignal.aborted, false);
    assert.equal(f.timers.fire('bg-timeout:'), true, '应登记超时定时器');
    assert.equal(capturedSignal.aborted, true, '超时后 signal.aborted=true');
    await waitFor(() => runner.view(sub.task.id).status === 'failed');
    const v = runner.view(sub.task.id);
    assert.equal(v.error.code, 'timeout');
    assert.ok(abortedAt > 0);
    await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === 'sent');
  } finally { f.cleanup(); }
});

test('T6b 超时宽限：生产方忽略 abort，宽限期后才 failed(timeout)，期间保持 running', async () => {
  const f = fresh();
  try {
    const runner = f.make({
      exec: () => new Promise(() => {}),
      notify: async () => ({ ok: true }),
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '死等' });
    await tick(5);
    f.timers.fire('bg-timeout:');
    assert.equal(runner.view(sub.task.id).status, 'running', '超时刚触发不提前落终态');
    assert.equal(f.timers.fire('bg-timeout-grace:'), true, '应登记宽限定时器');
    await waitFor(() => runner.view(sub.task.id).status === 'failed');
    assert.equal(runner.view(sub.task.id).error.code, 'timeout');
    assert.match(runner.view(sub.task.id).error.message, /宽限期|超时/);
  } finally { f.cleanup(); }
});

test('T7 排队中取消：queued 立即 cancelled，执行器从未被调用', async () => {
  const f = fresh();
  try {
    const d = deferredExec();
    const runner = f.make({ exec: d.exec });
    const first = runner.submit({ kind: 'profile-rebuild', label: '占位' });
    const victim = runner.submit({ kind: 'gist-impression', label: '排队取消' });
    await tick(5);
    assert.equal(runner.view(victim.task.id).status, 'queued');
    const c = runner.cancel(victim.task.id);
    assert.equal(c.changed, true);
    assert.equal(runner.view(victim.task.id).status, 'cancelled');
    assert.equal(runner.view(victim.task.id).cancelRequested, true);
    assert.equal(f.ledgerTask(victim.task.id).status, 'cancelled');
    assert.equal(d.calls.some((x) => x.id === victim.task.id), false, '被取消的排队任务不执行');
    d.pending.get(first.task.id).resolve({ summary: 'ok' });
    await waitFor(() => runner.view(first.task.id).status === 'done');
    assert.equal(d.calls.length, 1);
  } finally { f.cleanup(); }
});

test('T8 运行中取消不撒谎：确认 abort 才 cancelled；忽略 abort 则 grace 后 failed(cancel-timeout)', async () => {
  // A：生产方确认中止 → cancelled
  const f1 = fresh();
  try {
    const runner = f1.make({
      exec: (task, { signal }) => new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })));
      }),
      notify: async () => ({ ok: true }),
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '可取消' });
    await tick(5);
    const c = runner.cancel(sub.task.id);
    assert.equal(c.task.status, 'running', '取消请求立即回显仍是 running');
    assert.equal(c.task.cancelRequested, true);
    await waitFor(() => runner.view(sub.task.id).status === 'cancelled', 2000, '等待取消确认');
    assert.equal(runner.view(sub.task.id).error, undefined);
    assert.ok(f1.audits.some((a) => a.op === 'bg.task.finish' && /status=cancelled/.test(a.note)));
  } finally { f1.cleanup(); }

  // B：生产方忽略 abort → 宽限期后 failed(cancel-timeout)，期间不谎称 cancelled
  const f2 = fresh();
  try {
    let notifyCalls = 0;
    const runner = f2.make({
      exec: () => new Promise(() => {}),
      notify: async () => { notifyCalls += 1; return { ok: true }; },
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '顽固任务' });
    await tick(5);
    runner.cancel(sub.task.id);
    await tick(10);
    assert.equal(runner.view(sub.task.id).status, 'running', '未 settle 前不得先标 cancelled');
    assert.equal(f2.timers.fire('bg-cancel-grace:'), true);
    await waitFor(() => runner.view(sub.task.id).status === 'failed');
    const v = runner.view(sub.task.id);
    assert.equal(v.error.code, 'cancel-timeout');
    assert.match(v.error.message, /可能仍在运行/);
    await tick(20);
    assert.equal(notifyCalls, 0, '取消超时不发完成回执');
    assert.equal(f2.ledgerTask(sub.task.id).notify.state, 'skipped');
  } finally { f2.cleanup(); }
});

test('T9 失败脱敏：错误里的密钥/多行堆栈不进台账，message ≤200 且已 redact', async () => {
  const f = fresh();
  try {
    const rawSecret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
    const runner = f.make({
      exec: async () => {
        const err = new Error(`模型调用失败 ${rawSecret} token=supersecret123\n    at stack-line-should-not-store\n    at more`);
        err.code = 'model';
        throw err;
      },
      notify: async () => ({ ok: true }),
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '会失败' });
    await waitFor(() => runner.view(sub.task.id).status === 'failed');
    const v = runner.view(sub.task.id);
    assert.equal(v.error.code, 'model');
    assert.ok(v.error.message.length <= 200);
    assert.equal(v.error.message.includes('stack-line-should-not-store'), false, '堆栈不进台账');
    assert.equal(v.error.message.includes(rawSecret), false, '密钥必须脱敏');
    assert.match(v.error.message, /sk-\*\*\*/);
    const raw = readFileSync(f.file, 'utf8');
    assert.equal(raw.includes(rawSecret), false, '台账文件不含原始密钥');
    assert.equal(raw.includes('supersecret123'), false);
    assert.equal(raw.includes('stack-line-should-not-store'), false);
  } finally { f.cleanup(); }
});

test('T10 隐私最小化：params 敏感键剔除、台账不泄 prompt/正文、视图隐藏 ref/chatId/dedupeKey', async () => {
  const f = fresh();
  let capturedText = '';
  try {
    const runner = f.make({
      exec: async () => ({ ok: true, summary: '已完成', ref: 'chat-profiles/internal-path' }),
      notify: async (task, info) => { capturedText = info.text; return { ok: true }; },
    });
    const sub = runner.submit({
      kind: 'profile-rebuild',
      label: '重建档案',
      owner: { peer: 'owner', chatId: 'openid-owner-secret' },
      dedupeKey: 'profile-rebuild:p1',
      params: {
        personKey: 'p1',
        sources: 4,
        prompt: '绝密提示词正文',
        content: '绝密内容',
        path: 'C:\\secret\\path',
        nested: { a: 1 },
      },
    });
    await waitFor(() => runner.view(sub.task.id).status === 'done');
    await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === 'sent');
    const raw = readFileSync(f.file, 'utf8');
    for (const leak of ['绝密提示词正文', '绝密内容']) {
      assert.equal(raw.includes(leak), false, `台账不得含 ${leak}`);
    }
    const ledgerTask = f.ledgerTask(sub.task.id);
    assert.deepEqual(ledgerTask.params, { personKey: 'p1', sources: 4 });
    const view = runner.view(sub.task.id);
    assert.equal(view.params, undefined);
    assert.equal(view.dedupeKey, undefined);
    assert.equal(view.owner.chatId, undefined);
    assert.equal(view.result.ref, undefined);
    assert.equal(view.result.summary, '已完成');
    const snap = runner.snapshot();
    assert.equal(JSON.stringify(snap).includes('绝密提示词'), false);
    assert.equal(JSON.stringify(snap).includes('openid-owner-secret'), false);
    assert.equal(capturedText.includes('绝密提示词正文'), false, '回执不含正文');
    assert.equal(capturedText.includes('重建档案'), true);
    assert.equal(capturedText.includes(sub.task.id), true);
  } finally { f.cleanup(); }
});

test('T12 回执 WAL：先落盘 inflight 再调 notify，完成落 sent 且 attemptId 形状合法', async () => {
  const f = fresh();
  const seen = [];
  try {
    const runner = f.make({
      exec: async () => ({ summary: '档案已更新 2 项' }),
      notify: async (task, info) => {
        const raw = JSON.parse(readFileSync(f.file, 'utf8'));
        const row = raw.tasks.find((t) => t.id === task.id);
        seen.push({ state: row?.notify?.state, attemptId: row?.notify?.attemptId, info });
        return { ok: true, id: 'm1', pending: false };
      },
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '重建档案' });
    await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === 'sent');
    assert.equal(seen.length, 1, '回执只发一次');
    assert.equal(seen[0].state, 'inflight', '调 notify 时台账已落 inflight（WAL）');
    const attempt = seen[0].attemptId;
    assert.match(attempt, /^bg:[^:]{1,16}:[0-9a-z]+:[0-9a-z]{4}$/);
    assert.equal(seen[0].info.attemptId, attempt);
    assert.equal(seen[0].info.owner, 'owner1');
    assert.equal(f.ledgerTask(sub.task.id).notify.state, 'sent');
    assert.equal(f.ledgerTask(sub.task.id).notify.attemptId, attempt);
  } finally { f.cleanup(); }
});

test('T13 回执五分类：sent/review/dry→skipped/definite→failed/unknown，unknown 永不重发', async () => {
  const cases = [
    ['sent', { ok: true, id: 'm1' }, 'sent', 1],
    ['review', { ok: true, pending: true }, 'review', 1],
    ['dry', { ok: true, dryRun: true }, 'skipped', 1],
    ['definite', { ok: false, code: 'disabled', message: '未开启' }, 'failed', 1],
    ['unknown', { ok: false, network: true }, 'unknown', 1],
  ];
  for (const [name, result, expected, expectedCalls] of cases) {
    const f = fresh();
    try {
      let calls = 0;
      const notify = async () => { calls += 1; return result; };
      const runner = f.make({
        exec: async () => ({ summary: name }),
        notify,
      });
      const sub = runner.submit({ kind: 'profile-rebuild', label: `回执-${name}` });
      await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === expected, 2000, `通知状态 ${name}`);
      assert.equal(calls, expectedCalls, `${name}: 发送一次`);
      const task = f.ledgerTask(sub.task.id);
      assert.equal(task.notify.state, expected, name);
      // 重启后：已定局（含 unknown）不再重发
      const runner2 = f.make({ exec: async () => ({ summary: '不应重跑' }), notify });
      await tick(20);
      assert.equal(calls, expectedCalls, `${name}: 重启后不重发`);
      assert.equal(f.ledgerTask(sub.task.id).notify.state, expected);
      assert.equal(runner2.view(sub.task.id).status, 'done');
      // notify 抛异常 → unknown
    } finally { f.cleanup(); }
  }

  // notify 抛错同样按 unknown 收尾，不自动重试
  const f = fresh();
  try {
    let calls = 0;
    const runner = f.make({
      exec: async () => ({ summary: 'ok' }),
      notify: async () => { calls += 1; throw new Error('network boom'); },
    });
    const sub = runner.submit({ kind: 'profile-rebuild', label: '抛错回执' });
    await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === 'unknown');
    assert.equal(calls, 1);
    f.make({ notify: async () => { calls += 1; return { ok: true }; } });
    await tick(20);
    assert.equal(calls, 1, 'unknown 重启后不得重发');
  } finally { f.cleanup(); }
});

test('T11 启动恢复：running→failed(interrupted-restart)、queued→cancelled、inflight→unknown，不重跑不重发', async () => {
  const f = fresh();
  try {
    const now = Date.now() - 10_000;
    const base = { origin: 'panel', createdAt: now, owner: { peer: 'owner' }, ownerFields: undefined };
    const tRun = transition(createTask({
      ...base, now, id: 'bg-run-1', kind: 'profile-rebuild', label: '运行中被重启', seq: 1, kinds: BG_DEFAULT_KINDS,
    }), 'start', now + 10);
    const tQueue = createTask({
      ...base, now, id: 'bg-queue-1', kind: 'gist-impression', label: '排队中被重启', seq: 2, kinds: BG_DEFAULT_KINDS,
    });
    let tDone = transition(createTask({
      ...base, now, id: 'bg-done-1', kind: 'mind-refresh', label: '完成待回执', seq: 3, kinds: BG_DEFAULT_KINDS,
    }), 'start', now + 20);
    tDone = transition(tDone, 'done', now + 30, { result: { summary: '旧摘要' } });
    tDone = claimNotify(tDone, 'bg:owner1:aaaa:bbbb', now + 31);
    const store0 = createBgStore({ file: f.file, now: () => now + 1000, log: { warn: () => {} } });
    store0.save([tRun, tQueue, tDone]);

    let execCalls = 0;
    let notifyCalls = 0;
    const runner = f.make({
      exec: async () => { execCalls += 1; return { summary: '不应执行' }; },
      notify: async () => { notifyCalls += 1; return { ok: true }; },
    });
    await tick(20);
    assert.equal(execCalls, 0, '重启不重跑遗留任务');
    assert.equal(notifyCalls, 0, 'inflight 可能已发，不重发');

    const vRun = runner.view('bg-run-1');
    assert.equal(vRun.status, 'failed');
    assert.equal(vRun.error.code, 'interrupted-restart');
    const vQueue = runner.view('bg-queue-1');
    assert.equal(vQueue.status, 'cancelled');
    assert.equal(vQueue.error.code, 'stale-before-restart');
    const vDone = runner.view('bg-done-1');
    assert.equal(vDone.status, 'done');
    assert.equal(vDone.notify.state, 'unknown');
    assert.equal(runner.snapshot().tasks.length, 3);

    const saved = f.readLedger();
    assert.equal(saved.tasks.find((t) => t.id === 'bg-run-1').status, 'failed');
    assert.equal(saved.tasks.find((t) => t.id === 'bg-queue-1').status, 'cancelled');
    assert.equal(saved.tasks.find((t) => t.id === 'bg-done-1').notify.state, 'unknown');
    assert.ok(f.audits.some((a) => a.op === 'bg.task.recover' && a.note === 'recovered=3'));
  } finally { f.cleanup(); }
});

test('T14 开关/去重/队列上限：disabled 拒绝、同 dedupeKey 不新建、queueMax 满报 queue_full', async () => {
  // disabled
  const off = fresh({ bg: { enabled: false } });
  try {
    const r = off.make({ exec: async () => ({}) });
    assert.throws(() => r.submit({ kind: 'profile-rebuild' }), (e) => e?.code === 'disabled');
    assert.equal(existsSync(off.file), false, '默认关不建台账');
  } finally { off.cleanup(); }

  const f = fresh({ bg: { queueMax: 2 } });
  try {
    const d = deferredExec();
    const runner = f.make({ exec: d.exec });
    const a = runner.submit({ kind: 'profile-rebuild', label: 'A', dedupeKey: 'profile-rebuild:p1' });
    const dup = runner.submit({ kind: 'profile-rebuild', label: 'A2', dedupeKey: 'profile-rebuild:p1' });
    assert.equal(dup.deduped, true);
    assert.equal(dup.task.id, a.task.id, '同 key 活跃返回已有 id');
    assert.equal(f.readLedger().tasks.length, 1, '去重不新建');
    const b = runner.submit({ kind: 'gist-impression', label: 'B' });
    assert.equal(b.task.status, 'queued');
    assert.throws(
      () => runner.submit({ kind: 'mind-refresh', label: 'C' }),
      (e) => e?.code === 'queue_full',
      '活跃数达到 queueMax 报 queue_full',
    );
    assert.equal(f.readLedger().tasks.length, 2, '队列满不落第三条');
    await tick(5);
    d.pending.get(a.task.id).resolve({ summary: 'A done' });
    await waitFor(() => runner.view(a.task.id).status === 'done');
    // 终态后再建同 key 允许新建
    const again = runner.submit({ kind: 'profile-rebuild', label: 'A3', dedupeKey: 'profile-rebuild:p1' });
    assert.equal(again.deduped, false);
    assert.notEqual(again.task.id, a.task.id);
  } finally { f.cleanup(); }
});

test('T16 回执开关/限流/无主人：notifyOnDone=false、无 owner、超 notifyMaxPerHour 均 skipped 不发', async () => {
  // notifyOnDone=false
  {
    const f = fresh({ bg: { notifyOnDone: false } });
    try {
      let calls = 0;
      const runner = f.make({ exec: async () => ({ summary: 'ok' }), notify: async () => { calls += 1; return { ok: true }; } });
      const sub = runner.submit({ kind: 'profile-rebuild', label: '关回执' });
      await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === 'skipped');
      assert.equal(calls, 0);
    } finally { f.cleanup(); }
  }
  // 无 owner
  {
    const f = fresh({ ownerOf: () => '' });
    try {
      let calls = 0;
      const runner = f.make({ exec: async () => ({ summary: 'ok' }), notify: async () => { calls += 1; return { ok: true }; } });
      const sub = runner.submit({ kind: 'profile-rebuild', label: '无主人' });
      await waitFor(() => f.ledgerTask(sub.task.id)?.notify?.state === 'skipped');
      assert.equal(calls, 0);
    } finally { f.cleanup(); }
  }
  // 限流：notifyMaxPerHour=1，两条完成通知只发一条
  {
    const f = fresh({ bg: { notifyMaxPerHour: 1 } });
    try {
      let calls = 0;
      const runner = f.make({ exec: async () => ({ summary: 'ok' }), notify: async () => { calls += 1; return { ok: true }; } });
      const a = runner.submit({ kind: 'profile-rebuild', label: '第一条' });
      await waitFor(() => f.ledgerTask(a.task.id)?.notify?.state === 'sent');
      const b = runner.submit({ kind: 'gist-impression', label: '第二条' });
      await waitFor(() => f.ledgerTask(b.task.id)?.status === 'done');
      await waitFor(() => f.ledgerTask(b.task.id)?.notify?.state === 'skipped');
      assert.equal(calls, 1, '限流内只发一条');
    } finally { f.cleanup(); }
  }
});

test('T16b notifyTimer（195）：默认 timer done 跳过 / timer failed 仍发 / 非 timer done 照发 / none 静默 / notifyOnDone 优先', async () => {
  const waitState = (f, id, st, label = 'notify 状态') =>
    waitFor(() => f.ledgerTask(id)?.notify?.state === st, 2500, label);

  // 默认（未设 notifyTimer → failures）：timer done skipped，不发不占频次
  {
    const f = fresh({ bg: { notifyTimer: undefined, notifyMaxPerHour: 1 } });
    try {
      let calls = 0;
      const runner = f.make({ exec: async () => ({ summary: 'ok' }), notify: async () => { calls += 1; return { ok: true }; } });
      const a = runner.submit({ kind: 'profile-rebuild', label: '定时成功', origin: 'timer' });
      await waitState(f, a.task.id, 'skipped', 'timer done 默认 skipped');
      await tick(20);
      assert.equal(calls, 0, 'timer done 不发回执');
      assert.equal(f.ledgerTask(a.task.id).notify.attemptId, undefined, '未认领 inflight');
      // 不占频次：随后手动 done 仍能发
      const b = runner.submit({ kind: 'gist-impression', label: '手动成功', origin: 'owner' });
      await waitState(f, b.task.id, 'sent', 'owner done 照发');
      assert.equal(calls, 1, '限流额度未被 timer skipped 消耗');
    } finally { f.cleanup(); }
  }

  // 默认：timer failed 仍发送；非 timer done 照发；'none' 全静默；notifyOnDone:false 优先
  {
    const f = fresh({ bg: { notifyTimer: undefined } });
    try {
      let calls = 0;
      const runner = f.make({
        exec: async (task) => {
          if (task.kind === 'mind-refresh') throw Object.assign(new Error('boom'), { code: 'internal' });
          return { summary: 'ok' };
        },
        notify: async () => { calls += 1; return { ok: true }; },
      });
      const fail = runner.submit({ kind: 'mind-refresh', label: '定时失败', origin: 'timer' });
      await waitState(f, fail.task.id, 'sent', 'timer failed 默认仍发');
      const panel = runner.submit({ kind: 'profile-rebuild', label: '面板成功', origin: 'panel' });
      await waitState(f, panel.task.id, 'sent', 'panel done 照发');
      assert.equal(calls, 2);
    } finally { f.cleanup(); }
  }
  {
    const f = fresh({ bg: { notifyTimer: 'none' } });
    try {
      let calls = 0;
      const runner = f.make({
        exec: async (task) => {
          if (task.kind === 'mind-refresh') throw Object.assign(new Error('boom'), { code: 'internal' });
          return { summary: 'ok' };
        },
        notify: async () => { calls += 1; return { ok: true }; },
      });
      const done = runner.submit({ kind: 'profile-rebuild', label: '定时成功', origin: 'timer' });
      await waitState(f, done.task.id, 'skipped', "none timer done");
      const failed = runner.submit({ kind: 'mind-refresh', label: '定时失败', origin: 'timer' });
      await waitState(f, failed.task.id, 'skipped', "none timer failed");
      await tick(20);
      assert.equal(calls, 0, "'none' 下 timer 全部静默");
      const manual = runner.submit({ kind: 'gist-impression', label: '非定时成功', origin: 'panel' });
      await waitState(f, manual.task.id, 'sent', "'none' 不影响非 timer");
      assert.equal(calls, 1);
    } finally { f.cleanup(); }
  }
  {
    const f = fresh({ bg: { notifyOnDone: false, notifyTimer: 'all' } });
    try {
      let calls = 0;
      const runner = f.make({
        exec: async () => { throw Object.assign(new Error('boom'), { code: 'internal' }); },
        notify: async () => { calls += 1; return { ok: true }; },
      });
      const sub = runner.submit({ kind: 'mind-refresh', label: '关闭回执', origin: 'timer' });
      await waitState(f, sub.task.id, 'skipped', 'notifyOnDone:false 优先');
      await tick(20);
      assert.equal(calls, 0, 'notifyOnDone:false 时即使 notifyTimer=all 也不发');
    } finally { f.cleanup(); }
  }
});

test('T20 teardown/clear：clear() 清空定时器、abort 在途，停止后不再接收任务', async () => {
  const f = fresh();
  try {
    let capturedSignal = null;
    const runner = f.make({
      exec: (task, { signal }) => {
        capturedSignal = signal;
        return new Promise(() => {});
      },
      notify: async () => ({ ok: true }),
    });
    const a = runner.submit({ kind: 'profile-rebuild', label: '在跑' });
    const b = runner.submit({ kind: 'gist-impression', label: '排队' });
    await tick(5);
    assert.ok(f.timers.size() >= 1, '运行中应有超时定时器');
    const before = f.readLedger();
    runner.clear();
    assert.equal(f.timers.size(), 0, 'clear 后定时器归零');
    assert.equal(capturedSignal.aborted, true, '在途任务被 abort');
    assert.equal(runner.view(a.task.id).status, 'running', 'clear 不伪造终态（交给重启恢复）');
    assert.equal(runner.view(b.task.id).status, 'queued');
    await tick(20);
    assert.deepEqual(f.readLedger(), before, 'clear 之后不再写盘');
    assert.throws(() => runner.submit({ kind: 'mind-refresh', label: '迟到' }), (e) => e?.code === 'runner_stopped');
  } finally { f.cleanup(); }
});
