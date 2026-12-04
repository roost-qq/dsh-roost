/**
 * `/v1/embed`：把文本换成向量。
 *
 * 这条端点的关键不是"能不能算出来"，而是**算不出来时说清楚是哪一种算不出来**：
 *   · 宿主没配向量 → 501（扩展该回落关键词）
 *   · 上游端点不通 → 502（扩展该重试或提示用户）
 *   · 参数不对 → 400（扩展自己能改）
 * 三种混成 500 的话，扩展只能一律"静默降级"，用户永远不知道是没配还是挂了。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createExtApiHooks } from '../src/ext-api-hooks.js';

const CLIENT = { extId: 'kb' };

/** 假 embedder：返回固定维度的向量 */
function fakeEmbedder({ dim = 4, model = 'fake:1', fail = null } = {}) {
  return {
    enabled: () => true,
    modelId: () => model,
    async many(texts) {
      if (fail) throw new Error(fail);
      return texts.map((_, i) => Float32Array.from(Array.from({ length: dim }, (_, j) => i + j / 10)));
    },
  };
}

const hooks = (over = {}) => createExtApiHooks({ dataDirOf: () => '/tmp/x', log: () => {}, ...over });

test('正常：返回 model / dim / vectors', async () => {
  const r = await hooks({ embedderOf: () => fakeEmbedder() }).embed({
    client: CLIENT, body: { texts: ['退款流程', '群规'] },
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.model, 'fake:1');
  assert.equal(r.body.dim, 4);
  assert.equal(r.body.count, 2);
  assert.equal(r.body.vectors.length, 2);
  assert.equal(r.body.vectors[0].length, 4);
});

test('宿主没配向量：501，不是 500', async () => {
  const r = await hooks({ embedderOf: () => null }).embed({ client: CLIENT, body: { texts: ['x'] } });
  assert.equal(r.status, 501);
  assert.match(r.body.message, /向量/);
});

test('配了但没启用（enabled 为 false）：也回 501', async () => {
  const r = await hooks({
    embedderOf: () => ({ enabled: () => false, modelId: () => '', many: async () => [] }),
  }).embed({ client: CLIENT, body: { texts: ['x'] } });
  assert.equal(r.status, 501);
});

test('没绑扩展的令牌：403（这是给扩展算相似度的，不是通用 API）', async () => {
  const r = await hooks({ embedderOf: () => fakeEmbedder() }).embed({ client: {}, body: { texts: ['x'] } });
  assert.equal(r.status, 403);
});

test('缺 texts / 空数组：400', async () => {
  const h = hooks({ embedderOf: () => fakeEmbedder() });
  for (const body of [{}, { texts: [] }, { texts: 'abc' }]) {
    const r = await h.embed({ client: CLIENT, body });
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('超过 32 条：400，并说清给了多少', async () => {
  const r = await hooks({ embedderOf: () => fakeEmbedder() }).embed({
    client: CLIENT, body: { texts: Array.from({ length: 33 }, (_, i) => `t${i}`) },
  });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /33/);
});

test('全是空白：400（省一次没意义的计算）', async () => {
  const r = await hooks({ embedderOf: () => fakeEmbedder() }).embed({
    client: CLIENT, body: { texts: ['', '   ', '\n'] },
  });
  assert.equal(r.status, 400);
});

test('上游失败：502（不是 500 —— 扩展据此知道是"外面不通"）', async () => {
  const r = await hooks({ embedderOf: () => fakeEmbedder({ fail: '连接超时' }) }).embed({
    client: CLIENT, body: { texts: ['x'] },
  });
  assert.equal(r.status, 502);
  assert.match(r.body.message, /连接超时/);
});

test('宿主返回空数组：500', async () => {
  const r = await hooks({
    embedderOf: () => ({ enabled: () => true, modelId: () => 'm', many: async () => [] }),
  }).embed({ client: CLIENT, body: { texts: ['x'] } });
  assert.equal(r.status, 500);
});

test('超长文本被截到 2000 字（不让一次请求把内存拉爆）', async () => {
  let got = null;
  const r = await hooks({
    embedderOf: () => ({
      enabled: () => true,
      modelId: () => 'm',
      async many(texts) { got = texts; return texts.map(() => Float32Array.from([1, 0, 0, 0])); },
    }),
  }).embed({ client: CLIENT, body: { texts: ['字'.repeat(5000)] } });
  assert.equal(r.status, 200);
  assert.equal(got[0].length, 2000);
});
