/**
 * issue #124：入站图片只能存盘给路径，**绝不能把裸 base64 image 块投给 DSH**。
 *
 * DSH 的模型适配层对 image 块一律读 `block.attachment.attachmentId`；
 * 裸块没有 `.attachment` → 抛 TypeError，且写进历史后每轮回放都炸。
 * `turn.js` 过去留过 `images.mode='block'|'both'` 的分支，2026-12-01 删除。
 *
 * 这里锁住的是「删掉之后真的再也投不出 image 块」，不是某次配置恰好没开。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTurnRunner } from '../src/turn.js';

function makeRunner() {
  process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-turn-image-'));
  let handler = null;
  const ctx = {
    on: (type, fn) => {
      if (type === 'session/event') handler = fn;
      return () => {};
    },
    sessions: {},
  };
  let captured = null;
  const agent = {
    session: { id: 'S1' },
    followup: async (msg) => { captured = msg; },
  };
  const runner = createTurnRunner({ ctx, log: { info: () => {}, warn: () => {} } });
  const emit = (event) => handler(agent.session, event);
  return { runner, agent, emit, getCaptured: () => captured };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 1×1 透明 PNG 的 base64 —— 只要能存盘就行，不验证像素 */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

async function runWithImages(images) {
  const { runner, agent, emit, getCaptured } = makeRunner();
  const p = runner.run(agent, '看看这张图', { images });
  await tick();
  emit({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: '看到了' }] } } });
  emit({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  await p;
  return getCaptured();
}

test('带图一轮：followup 只有 text 块，绝不出现裸 image 块', async () => {
  const msg = await runWithImages([{ data: PNG, mediaType: 'image/png', name: 'shot.png' }]);
  assert.ok(msg, 'followup 应被调用');
  assert.ok(Array.isArray(msg.content), 'content 应是块数组');
  assert.ok(msg.content.every((b) => b.type === 'text'), '不允许任何 image 块（裸 base64 会炸 DSH 适配层）');
  assert.match(msg.content[0].text, /本地：/, '存盘路径应写进文本');
});

test('多张图同样只存盘，不投块', async () => {
  const msg = await runWithImages([
    { data: PNG, mediaType: 'image/png' },
    { data: PNG, mediaType: 'image/png' },
  ]);
  assert.ok(msg.content.every((b) => b.type === 'text'));
  assert.equal(msg.content.length, 1, '始终是单 text 块');
});

test('无图一轮：content 形状不变（单 text 块，无路径后缀）', async () => {
  const msg = await runWithImages([]);
  assert.equal(msg.content.length, 1);
  assert.equal(msg.content[0].text, '看看这张图');
});
