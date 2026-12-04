/**
 * 「整轮只有思考、没有正文 → 补发一次」的不变量测试（对齐 aurabot #705）。
 *
 * 背景：`rescueFromThinking` 只认「定稿 / 最后 N 行」这类标记，模型直接把话
 * 写在思考里又没写标记时，这一轮一个字都发不出去，用户看到的是「已读不回」。
 * 补法是**再问一次**：`agent.followup` 追一条系统提醒，让它在**同一会话**的
 * 新一轮里把正文补出来。
 *
 * 这里锁住五件事：
 *   1. 想了没说 → 补发一次，第二轮有正文就正常发出；
 *   2. 补发后还是只有思考 → 只补一次，最终仍按 empty 收尾（不许死循环）；
 *   3. 调用方没开开关（主动搭话/系统轮）→ 一次都不补；
 *   4. 这一轮已经用 `qq_send` 发过话 → 不是「什么都没说」，不补；
 *   5. 空回复里没有思考（模型决定不说）→ 不补，省一次调用。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTurnRunner } from '../src/turn.js';

/** 搭一个最小宿主：只认 `session/event`，手动 emit 事件来驱动一轮 */
function makeRunner(opts = {}) {
  process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-turn-empty-'));
  let handler = null;
  const ctx = {
    on: (type, fn) => {
      if (type === 'session/event') handler = fn;
      return () => {};
    },
    sessions: {},
  };
  const runner = createTurnRunner({ ctx, log: { info: () => {}, warn: () => {} }, ...opts });
  /**
   * 注意：`run()` 自己也会用 `agent.followup` 投递这一轮的用户消息，
   * 所以这里必须按 source.kind 只数**补发**，不能数总调用次数。
   */
  const followups = [];
  const agent = {
    session: { id: 'S1' },
    followup: async (message) => { followups.push(message); },
  };
  const emit = (event) => handler(agent.session, event);
  const retries = () => followups.filter((m) => m?.source?.kind === 'roost-empty-thinking-retry');
  return { runner, agent, emit, followups, retries };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const reasoningMsg = (text, turn = 1) => ({
  type: 'assistant/message',
  data: { turn, message: { content: [{ type: 'reasoning', text }] } },
});

const textMsg = (text, turn = 1) => ({
  type: 'assistant/message',
  data: { turn, message: { content: [{ type: 'text', text }] } },
});

const turnEnd = (turn = 1) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } });

test('想了没说 → 补发一次，第二轮有正文就发出去', async () => {
  const { runner, agent, emit, retries } = makeRunner();
  const p = runner.run(agent, '在吗', { retryEmptyThinking: true });
  await tick();
  emit(reasoningMsg('她可能在忙，随便回一句吧'));
  emit(turnEnd(1));
  await tick();
  assert.equal(retries().length, 1, '应该补发一次');
  assert.match(retries()[0].content[0].text, /只输出了思考/, '提醒要说清对方没收到');
  assert.match(retries()[0].content[0].text, /<<skip>>/, '必须给「不回」的出口');
  /** 补发后的新一轮：这次给了正文 */
  emit(reasoningMsg('再想一下', 2));
  emit(textMsg('在的', 2));
  emit(turnEnd(2));
  assert.equal(await p, '在的');
  assert.equal(retries().length, 1, '只补一次');
});

test('补发后仍然只有思考 → 只补一次，最终按 empty 收尾', async () => {
  const { runner, agent, emit, retries } = makeRunner();
  const p = runner.run(agent, '在吗', { retryEmptyThinking: true }).catch((e) => e);
  await tick();
  emit(reasoningMsg('想想', 1));
  emit(turnEnd(1));
  await tick();
  assert.equal(retries().length, 1);
  emit(reasoningMsg('还在想', 2));
  emit(turnEnd(2));
  await tick();
  assert.equal(retries().length, 1, '第二轮不许再补，否则死循环');
  const err = await p;
  assert.equal(err.kind, 'empty');
});

test('没开开关（主动搭话/系统轮）→ 一次都不补', async () => {
  const { runner, agent, emit, retries } = makeRunner();
  const p = runner.run(agent, '主动说点什么').catch((e) => e);
  await tick();
  emit(reasoningMsg('想想说什么'));
  emit(turnEnd(1));
  const err = await p;
  assert.equal(retries().length, 0);
  assert.equal(err.kind, 'empty');
});

test('这一轮已经用 qq_send 发过话 → 不补发', async () => {
  const { runner, agent, emit, retries } = makeRunner();
  const p = runner.run(agent, '在吗', { retryEmptyThinking: true }).catch((e) => e);
  await tick();
  /** 模拟宿主在 qq_send 成功后调 noteActivity */
  runner.noteActivity('S1');
  emit(reasoningMsg('话已经用工具发出去了，正文不用写'));
  emit(turnEnd(1));
  const err = await p;
  assert.equal(retries().length, 0, '发过话就不算「什么都没说」');
  assert.equal(err.kind, 'empty');
});

test('空回复但没有思考（模型决定不说）→ 不补发', async () => {
  const { runner, agent, emit, retries } = makeRunner();
  const p = runner.run(agent, '在吗', { retryEmptyThinking: true }).catch((e) => e);
  await tick();
  emit(turnEnd(1));
  const err = await p;
  assert.equal(retries().length, 0);
  assert.equal(err.kind, 'empty');
});

test('有思考但还没结束（interrupted）→ 不补发', async () => {
  const { runner, agent, emit, retries } = makeRunner();
  const p = runner.run(agent, '在吗', { retryEmptyThinking: true }).catch((e) => e);
  await tick();
  emit(reasoningMsg('想想'));
  emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } });
  const err = await p;
  assert.equal(retries().length, 0);
  assert.notEqual(err.kind, 'completed');
});
