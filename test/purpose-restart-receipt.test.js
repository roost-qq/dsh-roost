/**
 * U15 批 A：purpose 投递回执 + 重启防重。
 *
 * 口径：at-most-once。盘上残留 `lastOutcome='pending'` = 上一轮可能已经发出去了，
 * 重启后记 `interrupted` 并按正常间隔顺延，不重跑模型、不重发；审核中/结果不明
 * （`unknown`）与 `interrupted` 一律不走 `retryMs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPurposeRunner } from '../src/purpose-run.js';
import { createPurposeState } from '../src/purpose-state.js';
import { applyPurposeOutcome } from '../src/purpose-settle.js';
import { DEFAULT_PURPOSE_CONFIG as CFG, DEFAULT_DRIVES } from '../src/purpose-engine.js';

const now = new Date(2026, 0, 15, 14, 30, 0, 0).getTime();
const HOUR = 3600_000;
const RETRY_MS = 15 * 60_000;
const GAP = 3 * HOUR;

const FU = {
  id: 'follow:g1:上次说的面试', kind: 'memory-follow-up',
  chatId: 'g1', text: '上次说的面试怎么样了？', question: '上次说的面试怎么样了？',
  fact: '面试', factChatId: 'g1',
  sourceId: 'follow:g1:上次说的面试', weight: 2,
};
const TURN_TEXT = '面试那事后来怎么样啦？\n【目的】关心\n【状态】完成\n【需求】关心';

const stateFile = (dir) => join(dir, 'purpose-state.json');
const readDisk = (dir) => JSON.parse(readFileSync(stateFile(dir), 'utf8'));

/** 模拟重启前的盘上状态：写盘后丢弃实例，后面新建 stateStore/runner */
function seedState(dir, patch) {
  const p = createPurposeState({ dir, log: () => {} });
  p.write((s) => {
    Object.assign(s, patch);
    return s;
  });
}

function mkRunner(dir, over = {}) {
  const stateStore = createPurposeState({ dir, log: () => {} });
  const cfg = {
    ...CFG, enabled: true,
    gapMinMs: GAP, gapMaxMs: GAP, retryMs: RETRY_MS, maxAttempts: 3,
    ...(over.cfg || {}),
  };
  const runner = createPurposeRunner({
    cfgOf: () => cfg,
    stateStore,
    collect: () => ({ items: over.items || [] }),
    runTurn: over.runTurn || (async () => TURN_TEXT),
    deliver: over.deliver || (async () => 'sent'),
    lastOwnerAt: () => now - 3 * HOUR,
    busy: () => false,
    followUps: over.followUps || (() => []),
    now: () => now,
    log: {},
  });
  runner.stateStore = stateStore;
  return runner;
}

const pendingSeed = (extra = {}) => ({
  day: '2026-01-15', countToday: 1, attempts: 1,
  lastOutcome: 'pending', lastAttemptId: 'purpose:owner:abc:1234',
  nextFireAt: now - 1000,
  ...extra,
});

test('重启恢复①：盘上 pending → runOnce 返回 interrupted，runTurn 与 deliver 零调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr1-'));
  try {
    seedState(dir, pendingSeed());
    let turnCalls = 0;
    let deliverCalls = 0;
    const r = mkRunner(dir, {
      runTurn: async () => { turnCalls += 1; return TURN_TEXT; },
      deliver: async () => { deliverCalls += 1; return 'sent'; },
    });
    const out = await r.runOnce();
    assert.equal(out.outcome, 'interrupted');
    assert.equal(turnCalls, 0, '恢复不能重跑模型');
    assert.equal(deliverCalls, 0, '恢复不能重发');
    const disk = readDisk(dir);
    assert.equal(disk.lastOutcome, 'interrupted');
    assert.equal(disk.lastAttemptId, 'purpose:owner:abc:1234', '幂等键保留');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复②：nextFireAt 走正常间隔，不是 retryMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr2-'));
  try {
    seedState(dir, pendingSeed({ nextFireAt: now - 1000 }));
    const r = mkRunner(dir);
    const out = await r.runOnce();
    assert.equal(out.outcome, 'interrupted');
    const disk = readDisk(dir);
    assert.notEqual(disk.nextFireAt, now + RETRY_MS, '不能按 retryMs 重试');
    assert.ok(disk.nextFireAt >= now + GAP, `应至少顺延正常间隔 ${GAP}ms，实际 ${disk.nextFireAt - now}`);
    assert.ok(disk.nextFireAt > now + RETRY_MS);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复③：countToday / attempts 不因恢复回退', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr3-'));
  try {
    seedState(dir, pendingSeed({ countToday: 2, attempts: 2 }));
    const r = mkRunner(dir);
    const out = await r.runOnce();
    assert.equal(out.outcome, 'interrupted');
    const disk = readDisk(dir);
    assert.equal(disk.countToday, 2, '已消耗的额度不回退');
    assert.equal(disk.attempts, 2, 'attempts 不因恢复变化');
    assert.equal(r.status().countToday, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复④：deliver 返回 pending/review → outcome unknown，下一轮不是 retryMs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr4-'));
  try {
    const r = mkRunner(dir, {
      followUps: () => [FU],
      deliver: async () => 'review',
    });
    const out = await r.runOnce();
    assert.equal(out.outcome, 'unknown', '审核中不算送达也不算失败');
    assert.equal(r.status().lastOutcome, 'unknown');
    const disk = readDisk(dir);
    assert.notEqual(disk.nextFireAt, now + RETRY_MS, 'unknown 不能按 retryMs 重试');
    assert.ok(disk.nextFireAt >= now + GAP);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复⑤：deliver 返回 dry（试运行）→ outcome silent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr5-'));
  try {
    const r = mkRunner(dir, {
      followUps: () => [FU],
      deliver: async () => 'dry',
    });
    const out = await r.runOnce();
    assert.equal(out.outcome, 'silent');
    assert.equal(r.status().lastOutcome, 'silent');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复⑥：deliver 抛错（网络不明）→ outcome unknown 不重试', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr6-'));
  try {
    const r = mkRunner(dir, {
      followUps: () => [FU],
      deliver: async () => { throw new Error('socket hang up'); },
    });
    const out = await r.runOnce();
    assert.equal(out.outcome, 'unknown');
    assert.equal(r.status().lastOutcome, 'unknown');
    const disk = readDisk(dir);
    assert.notEqual(disk.nextFireAt, now + RETRY_MS, '结果不明不能按 retryMs 重试');
    assert.ok(disk.nextFireAt >= now + GAP);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复⑦：手动 fire() 在残留 pending 时也不重发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr7-'));
  try {
    seedState(dir, pendingSeed());
    let turnCalls = 0;
    let deliverCalls = 0;
    const r = mkRunner(dir, {
      runTurn: async () => { turnCalls += 1; return TURN_TEXT; },
      deliver: async () => { deliverCalls += 1; return 'sent'; },
    });
    const out = await r.fire('手动');
    assert.equal(out.outcome, 'interrupted');
    assert.equal(turnCalls, 0);
    assert.equal(deliverCalls, 0);
    assert.equal(readDisk(dir).lastOutcome, 'interrupted');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重启恢复⑧：发送前已落盘 pending，lastAttemptId 作为 requestId 传出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'prr8-'));
  try {
    let captured = null;
    const r = mkRunner(dir, {
      followUps: () => [FU],
      deliver: async (_text, _purpose, _friend, payload) => {
        captured = { payload, disk: readDisk(dir) };
        return 'sent';
      },
    });
    const out = await r.runOnce();
    assert.equal(out.outcome, 'sent');
    assert.ok(captured, 'deliver 应被调用');
    assert.equal(captured.disk.lastOutcome, 'pending', '投递回调里盘上已是写前标记（WAL）');
    const requestId = captured.payload?.requestId;
    assert.ok(typeof requestId === 'string' && requestId.length > 0, 'deliver 应收到非空 requestId');
    assert.equal(requestId, captured.disk.lastAttemptId, 'requestId 必须等于盘上 lastAttemptId');
    assert.ok(requestId.startsWith('purpose:owner:'), `前缀应稳定，实际 ${requestId}`);
    assert.equal(requestId.slice(requestId.lastIndexOf(':') + 1).length, 4, '随机后缀 4 位');
    const disk = readDisk(dir);
    assert.equal(disk.lastAttemptId, requestId, '结算后 lastAttemptId 保留');
    assert.equal(disk.lastOutcome, 'sent');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('结算：unknown / interrupted 不走 retryMs，failed 仍重试', () => {
  const make = (attempts = 1) => ({
    day: '2026-01-15', countToday: 1, attempts,
    drives: { ...DEFAULT_DRIVES }, pending: [], history: [],
  });
  const cfg = { ...CFG, retryMs: RETRY_MS, maxAttempts: 3 };
  const unknown = make();
  applyPurposeOutcome(unknown, { now, config: cfg, outcome: 'unknown' });
  assert.notEqual(unknown.nextFireAt, now + RETRY_MS);
  assert.ok(unknown.nextFireAt > now + RETRY_MS);

  const interrupted = make();
  applyPurposeOutcome(interrupted, { now, config: cfg, outcome: 'interrupted' });
  assert.notEqual(interrupted.nextFireAt, now + RETRY_MS);
  assert.ok(interrupted.nextFireAt > now + RETRY_MS);

  const failed = make();
  applyPurposeOutcome(failed, { now, config: cfg, outcome: 'failed' });
  assert.equal(failed.nextFireAt, now + RETRY_MS, '明确失败才按 retryMs 重试');
});

test('结构：host.ts 的 purpose deliver 使用 classifySendResult + requestId 透传，catch 落 unknown', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const start = src.indexOf('deliver: async (text, _purpose, friend');
  assert.ok(start >= 0, '找不到 purpose deliver');
  const end = src.indexOf('lastOwnerAt:', start);
  const block = src.slice(start, end);
  assert.match(block, /classifySendResult\(r\)/, 'deliver 必须走统一分类');
  assert.match(block, /skipped === 'duplicate'/, '重复跳过要映成 silent');
  assert.match(block, /requestId/, 'payload 要带 requestId');
  assert.match(block, /return 'unknown'/, 'catch / 不明结果落 unknown');
});
