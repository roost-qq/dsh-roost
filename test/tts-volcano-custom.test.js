/**
 * U80：豆包（火山）自定义复刻音色增量测试。
 *
 * 走现有 volcano provider 插槽：customVoiceType 非空时 speaker 用它、资源按
 * customResourceId 白名单（默认 seed-icl-2.0）；留空时逐字走旧预置路径。
 * 全部注入 fetchImpl，零真实网络。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { extraSpeech, extraConfigured } from '../src/tts-providers.js';
import { DEFAULTS, loadConfig, saveConfig } from '../src/config.js';
import { createTts } from '../src/tts.js';
import { runPreview } from '../src/tts-preview.js';

const mp3 = () => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200, 0x61)]);
const res = (body, init = {}) => new Response(body, {
  status: init.status || 200,
  headers: { 'content-type': init.contentType || 'audio/mpeg', ...(init.headers || {}) },
});

/** 火山真实返回：code=0 带 base64 数据，最后 code=20000000 是结束包 */
function volcanoStream() {
  const data = mp3().toString('base64');
  return JSON.stringify({ header: { code: 0 }, data })
    + JSON.stringify({ header: { code: 20000000 } });
}

function recorder(response) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return typeof response === 'function' ? response(calls.length, url, init) : response;
  };
  return { calls, fetchImpl };
}

/** 每个测试独立的临时配置目录 */
function tempConfig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-tts-volcano-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  });
  return { dir, file: join(dir, 'config.json') };
}

test('复刻 1：默认版本 seed-icl-2.0，customVoiceType 去空白，speaker/文本/语速正确', async () => {
  const { calls, fetchImpl } = recorder(res(volcanoStream()));
  const cfg = { volcano: { apiKey: 'SECRET_KEY', customVoiceType: ' S_Test ', speedRatio: 1.5 } };
  const out = await extraSpeech('volcano', '你好', cfg, fetchImpl);
  const h = calls[0].init.headers;
  assert.equal(h['X-Api-Resource-Id'], 'seed-icl-2.0');
  assert.equal(h['X-Api-Key'], 'SECRET_KEY');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.req_params.speaker, 'S_Test');
  assert.equal(body.req_params.text, '你好');
  assert.equal(body.req_params.audio_params.speech_rate, 50);
  assert.equal(out.contentType, 'audio/mpeg');
  assert.ok(out.audio.length > 100);
});

test('复刻 2：显式版本 seed-icl-1.0 / seed-icl-1.0-concurr 头正确', async () => {
  for (const rid of ['seed-icl-1.0', 'seed-icl-1.0-concurr']) {
    const { calls, fetchImpl } = recorder(res(volcanoStream()));
    const cfg = { volcano: { apiKey: 'k', customVoiceType: 'S_Test', customResourceId: rid } };
    await extraSpeech('volcano', '你好', cfg, fetchImpl);
    assert.equal(calls[0].init.headers['X-Api-Resource-Id'], rid, `${rid} 要原样进资源头`);
    assert.equal(JSON.parse(calls[0].init.body).req_params.speaker, 'S_Test');
  }
});

test('复刻 3：空白 custom 回退预置音色与自动资源，与旧行为一致', async () => {
  for (const customVoiceType of ['', '   ', undefined]) {
    const { calls, fetchImpl } = recorder(res(volcanoStream()));
    const cfg = { volcano: { apiKey: 'k', voiceType: 'zh_female_vv_uranus_bigtts', customVoiceType, resourceId: '' } };
    await extraSpeech('volcano', '你好', cfg, fetchImpl);
    assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'seed-tts-2.0');
    assert.equal(JSON.parse(calls[0].init.body).req_params.speaker, 'zh_female_vv_uranus_bigtts');
  }
  const { calls, fetchImpl } = recorder(res(volcanoStream()));
  await extraSpeech('volcano', '你好', { volcano: { apiKey: 'k', voiceType: 'zh_male_xxx', customVoiceType: '  ' } }, fetchImpl);
  assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'seed-tts-1.0');
  assert.equal(JSON.parse(calls[0].init.body).req_params.speaker, 'zh_male_xxx');
});

test('复刻 4：同时给预置与复刻字段 → 复刻赢，预置 voice/resourceId 被忽略；非法版本回默认', async () => {
  const { calls, fetchImpl } = recorder(res(volcanoStream()));
  const cfg = {
    volcano: {
      apiKey: 'k',
      voiceType: 'zh_female_vv_uranus_bigtts',
      resourceId: 'seed-tts-2.0',
      customVoiceType: 'S_Win',
      customResourceId: 'seed-icl-1.0',
    },
  };
  await extraSpeech('volcano', '你好', cfg, fetchImpl);
  assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'seed-icl-1.0');
  assert.equal(JSON.parse(calls[0].init.body).req_params.speaker, 'S_Win');

  /** 未归一化的非法 customResourceId（绕过配置直调）也回落到 2.0 */
  const bad = recorder(res(volcanoStream()));
  await extraSpeech('volcano', '你好', {
    volcano: { apiKey: 'k', customVoiceType: 'S_Win', customResourceId: 'seed-tts-2.0' },
  }, bad.fetchImpl);
  assert.equal(bad.calls[0].init.headers['X-Api-Resource-Id'], 'seed-icl-2.0');
});

test('复刻 5：45000030 / resource not granted → 复刻版本权限提示，不回显响应体与 Key', async () => {
  const bodies = [
    JSON.stringify({ header: { code: 45000030 }, message: 'resource not granted SECRET_KEY_BODY' }),
    JSON.stringify({ header: { code: 123 }, message: 'resource not granted' }),
  ];
  for (const bad of bodies) {
    const { fetchImpl } = recorder(res(bad, { contentType: 'application/json' }));
    await assert.rejects(
      extraSpeech('volcano', '你好', { volcano: { apiKey: 'SECRET_KEY', customVoiceType: 'S_Test' } }, fetchImpl),
      (e) => {
        assert.match(e.message, /声音复刻版本/);
        assert.match(e.message, /权限/);
        assert.ok(!e.message.includes('SECRET_KEY'), '错误消息不能回显 Key');
        assert.ok(!e.message.includes('SECRET_KEY_BODY'), '错误消息不能回显整段响应体');
        assert.match(e.message, /错误码/);
        return true;
      },
    );
  }
});

test('复刻 6：55000000 / mismatched with speaker → 音色 ID/训练状态/复刻版本提示', async () => {
  const bodies = [
    JSON.stringify({ header: { code: 55000000 }, message: 'speaker mismatched with resource' }),
    JSON.stringify({ header: { code: 9 }, message: 'mismatched with speaker S_Test' }),
    JSON.stringify({ header: { code: 9 }, message: 'speaker S_Test not found' }),
  ];
  for (const bad of bodies) {
    const { fetchImpl } = recorder(res(bad, { contentType: 'application/json' }));
    await assert.rejects(
      extraSpeech('volcano', '你好', { volcano: { apiKey: 'SECRET_KEY', customVoiceType: 'S_Test' } }, fetchImpl),
      (e) => {
        assert.match(e.message, /无法使用该复刻音色/);
        assert.match(e.message, /音色 ID/);
        assert.match(e.message, /训练状态/);
        assert.ok(!e.message.includes('SECRET_KEY'));
        return true;
      },
    );
  }
});

test('复刻 7：预置同错误码仍走原提示，不被复刻文案覆盖', async () => {
  const bad = JSON.stringify({ header: { code: 45000030 }, message: 'resource not granted' });
  await assert.rejects(
    extraSpeech('volcano', '你好', { volcano: { apiKey: 'k', voiceType: 'zh_male_xxx' } }, recorder(res(bad)).fetchImpl),
    (e) => {
      assert.match(e.message, /豆包语音返回错误码 45000030/);
      assert.ok(!/声音复刻|复刻版本|训练状态/.test(e.message), '预置分支不该出现复刻专属文案');
      return true;
    },
  );
  const bad2 = JSON.stringify({ header: { code: 55000000 }, message: 'mismatched with speaker' });
  await assert.rejects(
    extraSpeech('volcano', '你好', { volcano: { apiKey: 'k', voiceType: 'zh_male_xxx' } }, recorder(res(bad2)).fetchImpl),
    (e) => {
      assert.match(e.message, /55000000/);
      assert.ok(!/复刻音色/.test(e.message));
      return true;
    },
  );
});

test('复刻 8：配置归一（>120 截断、非法版本回默认、幂等、pruneTo 不丢键）', (t) => {
  tempConfig(t);
  assert.equal(DEFAULTS.tts.volcano.customVoiceType, '');
  assert.equal(DEFAULTS.tts.volcano.customResourceId, 'seed-icl-2.0');

  const long = 'S_' + 'x'.repeat(200);
  const saved = saveConfig({
    tts: {
      enabled: true,
      provider: 'volcano',
      volcano: { apiKey: 'k', customVoiceType: `  ${long}  `, customResourceId: 'not-a-resource' },
    },
  });
  assert.equal(saved.tts.volcano.customVoiceType.length, 120, '超 120 字要截断');
  assert.equal(saved.tts.volcano.customVoiceType, long.slice(0, 120));
  assert.equal(saved.tts.volcano.customResourceId, 'seed-icl-2.0', '非法版本回落默认');
  const disk = JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'config.json'), 'utf8'));
  assert.equal(disk.tts.volcano.customVoiceType, long.slice(0, 120), 'pruneTo 不能把新键裁掉');
  assert.equal(disk.tts.volcano.customResourceId, 'seed-icl-2.0');

  /** 幂等：再存一次结果不变 */
  const again = saveConfig(loadConfig());
  assert.equal(again.tts.volcano.customVoiceType, long.slice(0, 120));
  assert.equal(again.tts.volcano.customResourceId, 'seed-icl-2.0');

  /** 合法枚举保留 + 手写脏值读盘归一 */
  for (const rid of ['seed-icl-2.0', 'seed-icl-1.0', 'seed-icl-1.0-concurr']) {
    writeFileSync(join(process.env.DSH_ROOST_DATA, 'config.json'), JSON.stringify({
      tts: { volcano: { customVoiceType: ' S_Keep ', customResourceId: rid } },
    }), 'utf8');
    const c = loadConfig();
    assert.equal(c.tts.volcano.customVoiceType, 'S_Keep');
    assert.equal(c.tts.volcano.customResourceId, rid);
  }
  writeFileSync(join(process.env.DSH_ROOST_DATA, 'config.json'), JSON.stringify({
    tts: { volcano: { customVoiceType: 12345, customResourceId: ['x'] } },
  }), 'utf8');
  const dirty = loadConfig();
  assert.equal(dirty.tts.volcano.customVoiceType, '12345');
  assert.equal(dirty.tts.volcano.customResourceId, 'seed-icl-2.0');
});

test('复刻 9：已存复刻 → 清空 customVoiceType 保存后走预置，customResourceId 保留不丢', (t) => {
  tempConfig(t);
  saveConfig({
    tts: { enabled: true, provider: 'volcano', volcano: { apiKey: 'k', customVoiceType: 'S_Old', customResourceId: 'seed-icl-1.0' } },
  });
  const before = loadConfig();
  assert.equal(before.tts.volcano.customVoiceType, 'S_Old');
  assert.equal(before.tts.volcano.customResourceId, 'seed-icl-1.0');

  saveConfig({
    ...before,
    tts: { ...before.tts, volcano: { ...before.tts.volcano, customVoiceType: '' } },
  });
  const after = loadConfig();
  assert.equal(after.tts.volcano.customVoiceType, '', '清空后不残留旧复刻 ID');
  assert.equal(after.tts.volcano.customResourceId, 'seed-icl-1.0', '清空复刻 ID 不应顺带删版本键');

  const calls = [];
  return extraSpeech('volcano', '你好', after.tts, async (url, init) => {
    calls.push({ url: String(url), init });
    return res(volcanoStream());
  }).then(() => {
    assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'seed-tts-2.0', '恢复预置后按 voiceType 自动配资源');
    assert.equal(JSON.parse(calls[0].init.body).req_params.speaker, after.tts.volcano.voiceType);
  });
});

test('复刻 10：试听草稿生效且不写回已保存配置；草稿清空复刻走预置', async () => {
  const calls = [];
  const saved = {
    enabled: true,
    provider: 'volcano',
    volcano: { apiKey: 'SAVED_KEY', voiceType: 'zh_male_saved', resourceId: '', customVoiceType: '', customResourceId: 'seed-icl-2.0' },
  };
  const cfg = { tts: saved };
  const dataDir = join(tmpdir(), '__roost-tts-volcano-preview-no-write__');
  const tts = createTts({
    cfgOf: () => cfg,
    dataDir: () => dataDir,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return res(volcanoStream());
    },
  });

  const draft = {
    enabled: false,
    provider: 'volcano',
    volcano: { apiKey: 'DRAFT_KEY', voiceType: 'zh_male_saved', customVoiceType: 'S_Draft', customResourceId: 'seed-icl-1.0' },
  };
  const r = await runPreview({ text: '试听复刻', draft, synth: (text, opts) => tts.synthesize(text, opts) });
  assert.equal(r.ok, true);
  assert.equal(r.usedDraft, true);
  assert.equal(calls[0].init.headers['X-Api-Resource-Id'], 'seed-icl-1.0');
  assert.equal(calls[0].init.headers['X-Api-Key'], 'DRAFT_KEY');
  assert.equal(JSON.parse(calls[0].init.body).req_params.speaker, 'S_Draft');
  assert.equal(saved.volcano.customVoiceType, '', '试听不得写回已保存配置');
  assert.equal(JSON.stringify(cfg.tts), JSON.stringify(saved));
  assert.equal(existsSync(dataDir), false, '试听不落盘');

  /** 草稿把复刻 ID 清空 → 试听走预置 */
  const draftPreset = { ...draft, volcano: { ...draft.volcano, customVoiceType: '   ' } };
  await runPreview({ text: '试听预置', draft: draftPreset, synth: (text, opts) => tts.synthesize(text, opts) });
  assert.equal(calls[1].init.headers['X-Api-Resource-Id'], 'seed-tts-1.0');
  assert.equal(JSON.parse(calls[1].init.body).req_params.speaker, 'zh_male_saved');
});

test('复刻 11：安全（缺 Key / redirect:error / 2MB 上限 / 不回显 Key / 每次 UUID / extraConfigured 不变）', async () => {
  await assert.rejects(
    extraSpeech('volcano', '你好', { volcano: { customVoiceType: 'S_Test' } }, async () => { throw new Error('不该发请求'); }),
    /豆包语音需要 API Key/,
  );
  assert.equal(extraConfigured('volcano', { volcano: { customVoiceType: 'S_Test' } }), false, '复刻不新增密钥字段');
  assert.equal(extraConfigured('volcano', { volcano: { apiKey: 'k', customVoiceType: 'S_Test' } }), true);

  const ids = [];
  const seed = recorder(res(volcanoStream()));
  await extraSpeech('volcano', '你好', { volcano: { apiKey: 'SECRET_KEY', customVoiceType: 'S_Test' } }, seed.fetchImpl);
  assert.equal(seed.calls[0].init.redirect, 'error', '必须禁止重定向');
  assert.ok(!seed.calls[0].url.includes('SECRET_KEY'), 'URL 不含 Key');
  const id1 = seed.calls[0].init.headers['X-Api-Request-Id'];
  assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  ids.push(id1);
  const p2 = recorder(res(volcanoStream()));
  await extraSpeech('volcano', '你好', { volcano: { apiKey: 'SECRET_KEY', customVoiceType: 'S_Test' } }, p2.fetchImpl);
  assert.notEqual(p2.calls[0].init.headers['X-Api-Request-Id'], id1, '每次请求都要新的 UUID');
  assert.equal(ids.length, 1);

  /** HTTP 错误不回显 Key */
  const fail = recorder(res('SECRET_KEY_IN_BODY', { status: 403, contentType: 'text/plain' }));
  await assert.rejects(
    extraSpeech('volcano', '你好', { volcano: { apiKey: 'SECRET_KEY', customVoiceType: 'S_Test' } }, fail.fetchImpl),
    (e) => {
      assert.match(e.message, /HTTP 403/);
      assert.ok(!e.message.includes('SECRET_KEY'));
      return true;
    },
  );

  /** 响应 > 2MB 拒绝读取 */
  const big = 'x'.repeat(2 * 1024 * 1024 + 128);
  await assert.rejects(
    extraSpeech('volcano', '你好', { volcano: { apiKey: 'k', customVoiceType: 'S_Test' } }, async () => res(big, { contentType: 'application/json' })),
    /豆包语音返回内容过大/,
  );
});
