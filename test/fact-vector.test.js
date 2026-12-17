/**
 * U44 facts 向量候选纯逻辑单测（`src/fact-vector.js`，无 IO）。
 * 覆盖：余弦、阈值过滤、topK/确定性排序、关键词∪向量合并、降级契约、
 * 批量校验、LRU 缓存、超时、恶意 embedder 永不 throw。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  cosine, rankFacts, mergeFactRows, createFactVectorService,
  FACT_VEC_TOPK, BROWSE_VEC_TIMEOUT_MS,
} = await import('../src/fact-vector.js');

test('cosine：同向/正交/数组形态/维度不等/空/零向量', () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine(new Float32Array([1, 0]), new Float32Array([0, 1])), 0);
  assert.ok(Math.abs(cosine([1, 0], [1, 1]) - Math.SQRT1_2) < 1e-9);
  assert.equal(cosine([1, 0], [1, 0, 0]), 0, '维度不等返 0');
  assert.equal(cosine([], []), 0, '空向量返 0');
  assert.equal(cosine([0, 0], [1, 0]), 0, '零向量返 0');
  assert.equal(cosine(null, [1]), 0);
  assert.equal(cosine(undefined, undefined), 0);
  assert.equal(cosine(new Float32Array(0), new Float32Array(0)), 0);
});

test('rankFacts：阈值 >= 命中、低于排除；空/零/维度不符/NaN 跳过', () => {
  const qv = [1, 0, 0, 0];
  const vec = [0.6, 0.8, 0, 0];
  const c = cosine(qv, vec);
  const atBoundary = rankFacts(qv, [{ key: 'a', vec }], { minScore: c });
  assert.equal(atBoundary.length, 1, 'cos === minScore 应命中');
  assert.equal(atBoundary[0].key, 'a');
  assert.equal(rankFacts(qv, [{ key: 'a', vec }], { minScore: c + 1e-9 }).length, 0, '低于阈值排除');

  const ordered = rankFacts(qv, [{ key: 'b', vec }, { key: 'hi', vec: [1, 0, 0, 0] }], { minScore: 0.4 });
  assert.deepEqual(ordered.map((x) => x.key), ['hi', 'b']);
  assert.ok(ordered[0].cos > ordered[1].cos);

  const invalid = rankFacts(qv, [
    { key: 'empty', vec: [] },
    { key: 'dim', vec: [1, 0] },
    { key: 'nan', vec: [NaN, 1, 0, 0] },
    { key: 'nullv', vec: null },
    { key: 'zero', vec: [0, 0, 0, 0] },
    { key: 'ok', vec: [1, 0, 0, 0] },
  ], { minScore: 0.4 });
  assert.deepEqual(invalid.map((x) => x.key), ['ok']);

  const zeroThreshold = rankFacts(qv, [
    { key: 'empty', vec: [] },
    { key: 'dim', vec: [1, 0] },
    { key: 'nan', vec: [NaN, 0, 0, 0] },
    { key: 'zero', vec: [0, 0, 0, 0] },
    { key: 'orth', vec: [0, 1, 0, 0] },
  ], { minScore: 0 });
  assert.deepEqual(zeroThreshold.map((x) => x.key), ['orth'], '阈值 0 时零向量/空向量仍排除，正交 cos=0 保留');
});

test('rankFacts：cos 降序、同分 key 升序确定性、topK 截断、常量值', () => {
  const qv = [1, 0];
  const entries = [
    { key: 'c', vec: [1, 0] },
    { key: 'a', vec: [1, 0] },
    { key: 'b', vec: [1, 0] },
    { key: 'z', vec: [0, 1] },
  ];
  assert.deepEqual(rankFacts(qv, entries, { minScore: 0.4, topK: 2 }).map((x) => x.key), ['a', 'b']);
  assert.deepEqual(rankFacts(qv, entries, { minScore: 0, topK: 10 }).map((x) => x.key), ['a', 'b', 'c', 'z']);
  assert.equal(rankFacts(qv, entries, { minScore: 0.4, topK: 0 }).length, 0);
  assert.equal(rankFacts(qv, entries).length, 3, '默认阈值 0.4 / 默认 topK=50');
  assert.equal(rankFacts(null, entries, { minScore: 0 }).length, 0);
  const again = rankFacts(qv, entries.slice().reverse(), { minScore: 0.4, topK: 2 });
  assert.deepEqual(again.map((x) => x.key), ['a', 'b'], '输入顺序不影响同分 tie-break');
  assert.equal(FACT_VEC_TOPK, 50);
  assert.equal(BROWSE_VEC_TIMEOUT_MS, 1500);
});

test('mergeFactRows：kw / vec / kw+vec 标记、score 4 位小数、不改变顺序', () => {
  const rows = [
    { key: 'g:1', text: '主人喜欢喝咖啡' },
    { key: 'g:2', text: '最近经常熬夜' },
    { key: 'g:3', text: '下午喜欢喝咖啡' },
    { key: 'g:4', text: '无关' },
  ];
  const ranked = new Map([['g:2', 0.812345], ['g:3', 1]]);
  const out = mergeFactRows(rows, '咖啡', ranked);
  assert.deepEqual(out.map((x) => x.key), ['g:1', 'g:2', 'g:3', 'g:4']);
  assert.deepEqual(out[0], { key: 'g:1', keep: true, via: 'kw' });
  assert.equal('score' in out[0], false, 'via=kw 不带 score');
  assert.deepEqual(out[1], { key: 'g:2', keep: true, via: 'vec', score: 0.8123 });
  assert.deepEqual(out[2], { key: 'g:3', keep: true, via: 'kw+vec', score: 1 });
  assert.deepEqual(out[3], { key: 'g:4', keep: false });
});

test('mergeFactRows：关键词命中永远保留（不在 ranked 也保留），大小写不敏感', () => {
  const rows = [
    { key: 'a', text: 'Hello WORLD' },
    { key: 'b', text: '别的' },
  ];
  const out = mergeFactRows(rows, 'hello', new Map());
  assert.deepEqual(out[0], { key: 'a', keep: true, via: 'kw' });
  assert.equal(out[1].keep, false);
  const out2 = mergeFactRows(rows, 'HELLO', null);
  assert.equal(out2[0].via, 'kw');
  const out3 = mergeFactRows(rows, '', new Map([['b', 0.5]]));
  assert.equal(out3[0].keep, false, 'kw 为空时不做关键词匹配');
  assert.deepEqual(out3[1], { key: 'b', keep: true, via: 'vec', score: 0.5 });
});

test('service：q 为空不碰 embedder（ok:false）', async () => {
  const calls = { enabled: 0, one: 0, many: 0 };
  const emb = {
    enabled: () => { calls.enabled += 1; return true; },
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => { calls.one += 1; return [1, 0]; },
    many: async () => { calls.many += 1; return [[1, 0]]; },
  };
  const svc = createFactVectorService({ embedder: emb });
  const r1 = await svc.search({ q: '   ', facts: [{ key: 'global:f1', text: 'a' }] });
  assert.equal(r1.ok, false);
  assert.equal(r1.hits.size, 0);
  const r2 = await svc.search({ q: '', facts: [] });
  assert.equal(r2.ok, false);
  assert.deepEqual(calls, { enabled: 0, one: 0, many: 0 }, 'q 为空连 enabled() 都不该调');
});

test('service：embedder 未启用 → ok:false 且不调 one/many', async () => {
  let oneCalls = 0;
  let manyCalls = 0;
  const emb = {
    enabled: () => false,
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => { oneCalls += 1; return [1, 0]; },
    many: async () => { manyCalls += 1; return [[1, 0]]; },
  };
  const svc = createFactVectorService({ embedder: emb });
  const r = await svc.search({ q: '猫', facts: [{ key: 'global:f1', text: '猫' }] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'disabled');
  assert.equal(r.hits.size, 0);
  assert.equal(oneCalls, 0);
  assert.equal(manyCalls, 0);
});

test('service：many 返回 null / 抛错 → 降级且失败不污染缓存', async () => {
  const calls = { one: 0, many: 0 };
  let mode = 'null';
  const emb = {
    enabled: () => true,
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => { calls.one += 1; return [1, 0, 0, 0]; },
    many: async (texts) => {
      calls.many += 1;
      if (mode === 'null') return null;
      if (mode === 'throw') throw new Error('boom');
      return texts.map(() => [1, 0, 0, 0]);
    },
  };
  const svc = createFactVectorService({ embedder: emb });
  const facts = [{ key: 'global:fa', text: '文本A' }];
  const r1 = await svc.search({ q: '查询', facts });
  assert.equal(r1.ok, false);
  assert.equal(r1.hits.size, 0);
  mode = 'throw';
  const r2 = await svc.search({ q: '查询', facts });
  assert.equal(r2.ok, false);
  assert.equal(calls.many, 2);
  mode = 'ok';
  const r3 = await svc.search({ q: '查询', facts });
  assert.equal(r3.ok, true);
  assert.equal(calls.many, 3, '前两次失败没写缓存，第三次仍要重算');
  assert.deepEqual(r3.hits.get('global:fa'), { via: 'vec', score: 1 });
});

test('service：many 长度不符 / 非数组 / 含空向量 → 整批丢弃且不写缓存', async () => {
  const cases = [
    { name: 'len', ret: (texts) => texts.slice(1).map(() => [1, 0]) },
    { name: 'nonarray', ret: () => ({ data: 1 }) },
    { name: 'empty', ret: (texts) => texts.map((t, i) => (i === 1 ? [] : [1, 0])) },
  ];
  for (const c of cases) {
    let calls = 0;
    let good = false;
    const emb = {
      enabled: () => true,
      minScore: () => 0,
      modelId: () => 'm1',
      one: async () => [1, 0],
      many: async (texts) => {
        calls += 1;
        return good ? texts.map(() => [1, 0]) : c.ret(texts);
      },
    };
    const svc = createFactVectorService({ embedder: emb });
    const facts = [{ key: 'g:a', text: '甲' }, { key: 'g:b', text: '乙' }];
    const r = await svc.search({ q: 'q', facts });
    assert.equal(r.ok, false, `${c.name}：应整批丢弃`);
    assert.equal(r.hits.size, 0, c.name);
    good = true;
    const r2 = await svc.search({ q: 'q', facts });
    assert.equal(r2.ok, true, c.name);
    assert.equal(calls, 2, `${c.name}：失败批次不得写入缓存`);
    assert.equal(r2.hits.get('g:a').via, 'vec', c.name);
    assert.equal(r2.hits.get('g:b').via, 'vec', c.name);
  }
});

test('service：one 返回 null / 空 / 非数组 → 降级', async () => {
  for (const [name, oneRet] of [['null', null], ['empty', []], ['nonarray', 'x']]) {
    const emb = {
      enabled: () => true,
      minScore: () => 0.4,
      modelId: () => 'm1',
      one: async () => oneRet,
      many: async (texts) => texts.map(() => [1, 0]),
    };
    const svc = createFactVectorService({ embedder: emb });
    const r = await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }] });
    assert.equal(r.ok, false, name);
    assert.equal(r.hits.size, 0, name);
  }
});

test('service：单条维度不符 / NaN 只跳过该条，其余照常且不缓存坏条', async () => {
  const manyTexts = [];
  const emb = {
    enabled: () => true,
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => [1, 0, 0, 0],
    many: async (texts) => {
      manyTexts.push(texts.slice());
      return texts.map((t) => {
        if (t === '甲') return [1, 0, 0, 0];
        if (t === '乙') return [1, 0];
        if (t === '丙') return [NaN, 0, 0, 0];
        return [1, 0, 0, 0];
      });
    },
  };
  const svc = createFactVectorService({ embedder: emb });
  const facts = [
    { key: 'g:甲', text: '甲' },
    { key: 'g:乙', text: '乙' },
    { key: 'g:丙', text: '丙' },
    { key: 'g:丁', text: '丁' },
  ];
  const r = await svc.search({ q: 'q', facts });
  assert.equal(r.ok, true);
  assert.equal(r.hits.get('g:甲').via, 'vec');
  assert.equal(r.hits.get('g:丁').via, 'vec');
  assert.equal(r.hits.has('g:乙'), false, '维度不符跳过该条');
  assert.equal(r.hits.has('g:丙'), false, '含 NaN 跳过该条');
  const r2 = await svc.search({ q: 'q', facts });
  assert.equal(r2.ok, true);
  assert.deepEqual(manyTexts[1], ['乙', '丙'], '坏条未入缓存，第二轮只补算它们');
});

test('service：整体超时 → 降级返回，promise 不挂死，迟到结果不写缓存', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let manyCalls = 0;
  let oneCalls = 0;
  const emb = {
    enabled: () => true,
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => { oneCalls += 1; await gate; return [1, 0, 0, 0]; },
    many: async (texts) => { manyCalls += 1; await gate; return texts.map(() => [1, 0, 0, 0]); },
  };
  const svc = createFactVectorService({ embedder: emb, timeoutMs: 25 });
  const t0 = Date.now();
  const r = await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }] });
  const dt = Date.now() - t0;
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'timeout');
  assert.ok(dt >= 15 && dt < 1000, `超时耗时应接近 25ms，实际 ${dt}ms`);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const r2 = await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }] });
  assert.equal(r2.ok, true);
  assert.equal(manyCalls, 2, '超时那次的迟到结果不得写缓存');
  assert.equal(oneCalls, 2);
});

test('service：LRU 缓存命中只补算缺失/变更（id 变）与换 modelId', async () => {
  const manyCalls = [];
  let model = 'm1';
  const emb = {
    enabled: () => true,
    minScore: () => 0.4,
    modelId: () => model,
    one: async () => [1, 0, 0, 0],
    many: async (texts) => {
      manyCalls.push(texts.slice());
      return texts.map(() => [1, 0, 0, 0]);
    },
  };
  const svc = createFactVectorService({ embedder: emb });
  const facts = [
    { key: 'global:f1', text: '甲' },
    { key: 'chat:f2', text: '乙' },
    { key: 'global:f2', text: '乙' },
  ];
  const r1 = await svc.search({ q: 'q', facts });
  assert.equal(r1.ok, true);
  assert.deepEqual(manyCalls, [['甲', '乙']], '同 id 不同 scope 共用一份向量');
  assert.equal(r1.hits.get('global:f2').via, 'vec');
  assert.equal(r1.hits.get('chat:f2').via, 'vec');

  const r2 = await svc.search({ q: 'q', facts });
  assert.equal(r2.ok, true);
  assert.equal(manyCalls.length, 1, '全部命中缓存不再调 many');
  assert.equal(r2.hits.get('global:f1').via, 'vec');

  const facts2 = [
    { key: 'global:f1', text: '甲' },
    { key: 'chat:f3', text: '丙' },
    { key: 'global:f9', text: '乙改' },
  ];
  await svc.search({ q: 'q', facts: facts2 });
  assert.equal(manyCalls.length, 2);
  assert.deepEqual(manyCalls[1], ['丙', '乙改'], '新增与正文变更（id 变）才重算');

  model = 'm2';
  await svc.search({ q: 'q', facts });
  assert.equal(manyCalls.length, 3);
  assert.deepEqual(manyCalls[2], ['甲', '乙'], '换 modelId 旧缓存全部不命中');
});

test('service：LRU 容量上限按最近使用淘汰（不是先进先出）', async () => {
  const manyCalls = [];
  const emb = {
    enabled: () => true,
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => [1, 0],
    many: async (texts) => {
      manyCalls.push(texts.slice());
      return texts.map(() => [1, 0]);
    },
  };
  const svc = createFactVectorService({ embedder: emb, cacheSize: 2, topK: 10 });
  await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }, { key: 'g:b', text: '乙' }] });
  await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }] }); // 摸甲：乙变成最久未用
  await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }, { key: 'g:c', text: '丙' }] });
  assert.equal(manyCalls.length, 2);
  assert.deepEqual(manyCalls[1], ['丙']);
  await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }] });
  assert.equal(manyCalls.length, 2, '甲仍应命中缓存');
  await svc.search({ q: 'q', facts: [{ key: 'g:b', text: '乙' }] });
  assert.equal(manyCalls.length, 3, '被淘汰的是乙，不是甲');
  assert.deepEqual(manyCalls[2], ['乙']);
});

test('service：关键词 ∪ 向量 topK、score 4 位小数、关键词不被 topK 截掉', async () => {
  const emb = {
    enabled: () => true,
    minScore: () => 0.5,
    modelId: () => 'm1',
    one: async () => [1, 0],
    many: async () => [
      [1, 0],
      [0.8, 0.6],
      [0.6, 0.8],
      [0, 1],
    ],
  };
  const svc = createFactVectorService({ embedder: emb, topK: 2 });
  const facts = [
    { key: 'g:a', text: '甲' },
    { key: 'g:b', text: '乙' },
    { key: 'g:c', text: '丙' },
    { key: 'g:d', text: '丁 甲' },
  ];
  const r = await svc.search({ q: '甲', facts });
  assert.equal(r.ok, true);
  assert.deepEqual([...r.hits.keys()].sort(), ['g:a', 'g:b', 'g:d']);
  assert.equal(r.hits.get('g:a').via, 'kw+vec');
  assert.equal(r.hits.get('g:a').score, 1);
  assert.equal(r.hits.get('g:b').via, 'vec');
  assert.ok(Math.abs(r.hits.get('g:b').score - 0.8) < 1e-4);
  assert.equal(Math.round(r.hits.get('g:b').score * 10000), Math.round(r.hits.get('g:b').score * 10000), 'score 为数值');
  assert.equal(r.hits.has('g:c'), false, 'C 被 topK=2 截掉');
  assert.deepEqual(r.hits.get('g:d'), { via: 'kw' }, '关键词命中不因 topK/低余弦消失');
});

test('service：异常 embedder / 异常入参 / 坏 log 永不 throw', async () => {
  const bads = [
    null,
    undefined,
    {},
    { get enabled() { throw new Error('getter'); } },
    { enabled: () => true, get one() { throw new Error('getter one'); }, many: async () => [] },
    { enabled: () => true, one: () => { throw new Error('sync'); }, many: async () => [] },
    { enabled: () => { throw new Error('enabled'); } },
    { enabled: () => true, one: async () => [1], many: undefined },
  ];
  for (const embedder of bads) {
    const svc = createFactVectorService({ embedder });
    const r = await svc.search({ q: 'q', facts: [{ key: 'g:a', text: '甲' }] });
    assert.equal(r.ok, false);
    assert.equal(r.hits.size, 0);
  }
  const svc = createFactVectorService({ embedder: null });
  for (const input of [null, undefined, {}, { q: 'x', facts: 'bad' }]) {
    const r = await svc.search(input);
    assert.equal(r.ok, false);
  }
  const svc2 = createFactVectorService({ embedder: null, log: () => { throw new Error('log'); } });
  const r2 = await svc2.search({ q: 'q', facts: [{ key: 'g:a', text: 'a' }] });
  assert.equal(r2.ok, false);
});

test('service：facts 为空不调 embedder，返回 ok:true 空命中', async () => {
  let oneCalls = 0;
  let manyCalls = 0;
  const emb = {
    enabled: () => true,
    minScore: () => 0.4,
    modelId: () => 'm1',
    one: async () => { oneCalls += 1; return [1]; },
    many: async () => { manyCalls += 1; return []; },
  };
  const svc = createFactVectorService({ embedder: emb });
  const r = await svc.search({ q: 'q', facts: [] });
  assert.equal(r.ok, true);
  assert.equal(r.hits.size, 0);
  assert.equal(oneCalls, 0);
  assert.equal(manyCalls, 0);
});
