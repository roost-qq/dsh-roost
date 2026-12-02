/**
 * 「最近一次调用结果」：面板要能回答「服务到底在不在」，而不是只知道配置填了。
 *
 * 复核结论：`tts.js` 早就有 `lastFail` + 60 秒冷却（`status()` 会报
 * `upstream_unreachable`），`memory.vector.status` 也有 `lastError`。
 * 缺的是**统一形状 + 面板可见**。这一层只做这件事，不新建第二套判断。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { recordCall, callStatus, healthSnapshot, resetHealth } from '../src/provider-health.js';
import { createTts } from '../src/tts.js';

const openAiCfg = (patch = {}) => ({
  tts: {
    enabled: true,
    provider: 'openai',
    baseUrl: 'https://speech.example/v1',
    apiKey: 'secret',
    model: 'tts-test',
    ...patch,
  },
});

test('记录与读取：成功/失败都留形状，未调用过返回 null', () => {
  resetHealth();
  assert.equal(callStatus('tts'), null);
  recordCall('tts', { ok: true, code: 'openai' });
  assert.deepEqual(
    { ok: callStatus('tts').ok, code: callStatus('tts').code },
    { ok: true, code: 'openai' },
  );
  recordCall('tts', { ok: false, code: 'upstream_5xx', message: 'HTTP 502' });
  assert.equal(callStatus('tts').ok, false);
  assert.equal(callStatus('tts').message, 'HTTP 502');
  assert.ok(callStatus('tts').at > 0);
  assert.deepEqual(Object.keys(healthSnapshot()), ['tts']);
});

test('消息截断：只留一行能显示的长度，别把堆栈塞进状态接口', () => {
  resetHealth();
  recordCall('image', { ok: false, code: 'x', message: 'y'.repeat(5000) });
  assert.equal(callStatus('image').message.length, 200);
});

test('空 key 不记（调用方拼错不该污染快照）', () => {
  resetHealth();
  recordCall('', { ok: true });
  recordCall(null, { ok: true });
  assert.deepEqual(healthSnapshot(), {});
});

test('TTS 失败会落到 lastCall 上（面板据此显示原因）', async () => {
  resetHealth();
  const tts = createTts({
    cfgOf: () => openAiCfg(),
    /** 上游 502：既是「服务那边有问题」，也正是用户最常遇到的形态 */
    fetchImpl: async () => new Response('upstream boom', { status: 502 }),
    log: () => {},
  });
  await assert.rejects(() => tts.synthesize('你好'));
  const last = callStatus('tts');
  assert.ok(last, '失败必须记一条，否则面板还是只能翻日志');
  assert.equal(last.ok, false);
  assert.ok(last.code, `应带错误码，实际：${JSON.stringify(last)}`);
});

test('TTS 成功会覆盖掉上一次失败', async () => {
  resetHealth();
  const tts = createTts({
    cfgOf: () => openAiCfg(),
    fetchImpl: async () => new Response(Buffer.from('audio'), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg' },
    }),
    log: () => {},
  });
  recordCall('tts', { ok: false, code: 'old', message: '旧失败' });
  await tts.synthesize('你好');
  assert.equal(callStatus('tts').ok, true, '成功一次就该翻绿，不用等冷却结束');
});
