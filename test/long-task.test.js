/**
 * 长程任务活动窗口：默认关；开启后「5 分钟内没有成功 qq_send 才截断」。
 *
 * 这里用 node:test 的 mock timers 走真实时间线，锁住四件事：
 *   · 4:00 提醒、5:00 截断；
 *   · 成功发送重置窗口，失败/提醒本身不重置；
 *   · hardCap 不随发送重置；
 *   · 正常结束后不留幽灵 timer。
 */

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTurnRunner } from '../src/turn.js';
import { longTaskSettings, formatSpan, loadConfig, saveConfig } from '../src/config.js';

const LONG = { enabled: true, idleSec: 300, remindSec: 240, hardCapSec: 1800 };

function makeRunner({ longTask, timeoutSec = 150, steerFail = false, sid = 'S1' } = {}) {
  process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-long-task-'));
  let handler = null;
  const ctx = {
    on: (type, fn) => {
      if (type === 'session/event') handler = fn;
      return () => {};
    },
    sessions: {},
  };
  const steers = [];
  const follows = [];
  const agent = {
    session: { id: sid },
    followup: async (msg) => { follows.push(msg); },
    steer: async (msg) => {
      if (steerFail) throw new Error('steer 不可用');
      steers.push(msg);
      return true;
    },
  };
  const runner = createTurnRunner({
    ctx,
    log: { info: () => {}, warn: () => {} },
    timeoutSec,
    longTask: () => longTask,
  });
  return {
    runner,
    agent,
    steers,
    follows,
    emit: (event) => handler(agent.session, event),
  };
}

function enableTimers(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
}

async function advance(t, ms) {
  t.mock.timers.tick(ms);
  await Promise.resolve();
  await Promise.resolve();
}

async function start(opts = {}) {
  const env = makeRunner(opts);
  const p = env.runner.run(env.agent, '开始长程任务');
  await Promise.resolve();
  let err = null;
  p.catch((e) => { err = e; });
  return { ...env, p, getErr: () => err };
}

test('配置归一化：非法值回落，remind < idle <= hardCap 恒成立', () => {
  assert.deepEqual(longTaskSettings(), {
    enabled: false, idleSec: 300, remindSec: 240, hardCapSec: 1800,
  });
  assert.deepEqual(
    longTaskSettings({ enabled: true, idleSec: 60, remindSec: 120, hardCapSec: 30 }),
    { enabled: true, idleSec: 60, remindSec: 30, hardCapSec: 60 },
  );
  /** 手改配置常把布尔写成字符串，认 `'true'`；其它一律按关 */
  assert.equal(longTaskSettings({ enabled: 'true' }).enabled, true);
  assert.equal(longTaskSettings({ enabled: 'false' }).enabled, false);
});

test('formatSpan：提醒文案不写死 5 分钟', () => {
  assert.equal(formatSpan(300), '5 分钟');
  assert.equal(formatSpan(240), '4 分钟');
  assert.equal(formatSpan(120), '2 分钟');
  assert.equal(formatSpan(90), '90 秒');
  assert.equal(formatSpan(60), '60 秒');
  assert.equal(formatSpan(0), '0 秒');
});

test('存盘归一化：手改的非法值不会原样落盘', () => {
  process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-long-task-cfg-'));
  saveConfig({ chat: { longTask: { enabled: true, idleSec: 99999, remindSec: 10, hardCapSec: 1 } } });
  const cfg = loadConfig();
  assert.equal(cfg.chat.longTask.idleSec, 3600);
  assert.equal(cfg.chat.longTask.remindSec, 30);
  assert.equal(cfg.chat.longTask.hardCapSec, 3600);
});

test('默认关：仍是 150s 绝对超时，不提醒也不读长程配置', async (t) => {
  enableTimers(t);
  const s = await start({ timeoutSec: 150 });
  await advance(t, 149_000);
  assert.equal(s.steers.length, 0);
  assert.equal(s.getErr(), null);
  await advance(t, 1_000);
  assert.ok(s.getErr(), '150s 到点应截断');
  assert.equal(s.getErr().kind, 'timeout');
  await s.p.catch(() => {});
});

test('开启且无发送：4:00 提醒一次，5:00 空闲截断', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: LONG });
  await advance(t, 240_000);
  assert.equal(s.steers.length, 1, '4 分钟只提醒一次');
  assert.match(s.steers[0].content[0].text, /长程任务提醒/);
  assert.equal(s.steers[0].source.kind, 'roost-long-task-reminder');
  await advance(t, 59_000);
  assert.equal(s.getErr(), null, '4:59 还不能截断');
  await advance(t, 1_000);
  assert.equal(s.getErr()?.reason?.longTask, 'idle');
  await s.p.catch(() => {});
});

test('成功发送重置窗口：3:00 发送后 5:00 不截断，7:00 才再提醒', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: LONG });
  await advance(t, 180_000);
  assert.equal(s.runner.noteActivity('S1'), true, 'qq_send 成功应重置');
  assert.equal(s.steers.length, 0, '3:00 还没到提醒点');
  await advance(t, 60_000);
  assert.equal(s.getErr(), null, '原 5:00 截断点已被顺延');
  await advance(t, 180_000);
  assert.equal(s.steers.length, 1, '距发送 4 分钟才提醒');
  await advance(t, 59_000);
  assert.equal(s.getErr(), null);
  await advance(t, 1_000);
  assert.equal(s.getErr()?.reason?.longTask, 'idle', '距发送 5 分钟截断');
  await s.p.catch(() => {});
});

test('提醒本身不重置：4:00 提醒后 4:30 发送，5:00 不截断、8:30 再提醒', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: LONG });
  await advance(t, 240_000);
  assert.equal(s.steers.length, 1);
  await advance(t, 30_000);
  assert.equal(s.runner.noteActivity('S1'), true);
  await advance(t, 239_000);
  assert.equal(s.getErr(), null, '第二窗口还没到截断');
  assert.equal(s.steers.length, 1, '距发送 239s，还没到第二提醒');
  await advance(t, 1_000);
  assert.equal(s.steers.length, 2, '距发送 4 分钟（8:30）再次提醒');
  s.emit({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '好了' }] } } });
  s.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(await s.p, '好了');
});

test('hardCap 不随发送重置', async (t) => {
  enableTimers(t);
  const short = { enabled: true, idleSec: 300, remindSec: 240, hardCapSec: 600 };
  const s = await start({ longTask: short });
  await advance(t, 240_000);
  assert.equal(s.runner.noteActivity('S1'), true);
  await advance(t, 240_000);
  assert.equal(s.runner.noteActivity('S1'), true);
  await advance(t, 119_000);
  assert.equal(s.getErr(), null, '9:59 还没到硬上限');
  await advance(t, 1_000);
  assert.equal(s.getErr()?.reason?.longTask, 'hardCap');
  await s.p.catch(() => {});
});

test('steer 失败不影响截断时间线', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: LONG, steerFail: true });
  await advance(t, 240_000);
  assert.equal(s.steers.length, 0, 'steer 抛错被吞掉');
  await advance(t, 60_000);
  assert.equal(s.getErr()?.reason?.longTask, 'idle');
  await s.p.catch(() => {});
});

test('正常结束后不留下幽灵提醒或截断', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: LONG });
  await advance(t, 240_000);
  assert.equal(s.steers.length, 1);
  s.emit({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '说完了' }] } } });
  s.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await advance(t, 600_000);
  assert.equal(s.steers.length, 1, '结束后不再提醒');
  assert.equal(s.getErr(), null, '结束后不再截断');
  assert.equal(await s.p, '说完了');
});

test('sid 是数字时也能重置窗口（键统一成字符串）', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: LONG, sid: 12345 });
  await advance(t, 180_000);
  assert.equal(s.runner.noteActivity(12345), true, '数字 sid 也要能重置');
  await advance(t, 180_000);
  assert.equal(s.getErr(), null, '重置后原 5:00 截断点已被顺延');
  s.emit({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '好了' }] } } });
  s.emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(await s.p, '好了');
});

test('提醒文案跟着 idleSec 走，不写死 5 分钟', async (t) => {
  enableTimers(t);
  const s = await start({ longTask: { enabled: true, idleSec: 120, remindSec: 60, hardCapSec: 600 } });
  await advance(t, 60_000);
  assert.equal(s.steers.length, 1);
  assert.match(s.steers[0].content[0].text, /每 2 分钟/);
  await advance(t, 60_000);
  assert.equal(s.getErr()?.reason?.longTask, 'idle', '2 分钟到点截断');
  await s.p.catch(() => {});
});
