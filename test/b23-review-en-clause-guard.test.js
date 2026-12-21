/**
 * 批23（237 · B-03）：`diffGuard` 英文否定词表 / 弯引号归一 / 分句否定位置守卫。
 *
 * 基线（3db1c1f）缺口：
 *   · `NEG_EN_RE` 只认 not/no/never/don't/doesn't/didn't/can't/won't，
 *     `cannot`、`isn't`、`aren't`、`wasn't`、`weren't`、`shouldn't`、`couldn't`、
 *     `wouldn't`、`haven't`、`hasn't`、`hadn't` 增减均放行；
 *   · 弯引号 `’`（U+2019）的 `don’t` 不命中；
 *   · 只比全局计数：「我不喜欢这个，但我喜欢那个」→「我喜欢这个，但我不喜欢那个」
 *     次数守恒、位置换了仍放行。
 *
 * 本文件只追加断言，不改既有 `b19-diffguard-negation.test.js`（13 条）与
 * `b21-review-neg-exempt.test.js`（10 条）。
 * 跑法：node --test test/b23-review-en-clause-guard.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { diffGuard, createReviewer } from '../src/review.js';

const WHY = '否定词变了';

test('237 cannot 独立词：增减必拒（tone/proofread），词边界不误伤 notable/cannon', () => {
  for (const mode of ['tone', 'proofread']) {
    const add = diffGuard('I agree with this', 'I cannot agree with this', mode);
    assert.equal(add.ok, false, `[${mode}] I agree→I cannot agree 必须拒`);
    assert.equal(add.why, WHY);
    const del = diffGuard('I cannot go there', 'I can go there', mode);
    assert.equal(del.ok, false, `[${mode}] cannot 删除必须拒`);
    assert.equal(del.why, WHY);
  }
  const notable = diffGuard('This is notable', 'This is boring', 'tone');
  assert.equal(notable.ok, true, `notable 不是否定词，不应误伤：${JSON.stringify(notable)}`);
  const cannon = diffGuard('The cannon fired', 'The gun fired', 'tone');
  assert.equal(cannon.ok, true, `cannon 不是否定词，不应误伤：${JSON.stringify(cannon)}`);
});

test('237 英文缩约否定词逐项必拒：isn\'t/aren\'t/wasn\'t/weren\'t/shouldn\'t/couldn\'t/wouldn\'t/haven\'t/hasn\'t/hadn\'t', () => {
  const pairs = [
    ["She isn't ready", 'She is ready'],
    ["They aren't coming", 'They are coming'],
    ["It wasn't me", 'It was me'],
    ["We weren't there", 'We were there'],
    ["You shouldn't do that", 'You should do that'],
    ["I couldn't find it", 'I could find it'],
    ["He wouldn't listen", 'He would listen'],
    ["They haven't arrived", 'They have arrived'],
    ["She hasn't called", 'She has called'],
    ["I hadn't seen it", 'I had seen it'],
  ];
  for (const [before, after] of pairs) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, false, `${before} → ${after} 必须拒，实际: ${JSON.stringify(r)}`);
    assert.equal(r.why, WHY);
    const ins = diffGuard(after, before, 'proofread');
    assert.equal(ins.ok, false, `[proofread] ${after} → ${before} 插入否定也必须拒`);
    assert.equal(ins.why, WHY);
  }
});

test('237 弯引号 ’ 归一为 \'：don’t/isn’t/can’t 命中；直/弯引号互转不误拒', () => {
  const a = diffGuard('I agree', 'I don\u2019t agree', 'tone');
  assert.equal(a.ok, false, 'I agree→I don’t agree（弯引号）必须拒');
  assert.equal(a.why, WHY);
  const b = diffGuard('I don\u2019t agree', 'I do agree', 'tone');
  assert.equal(b.ok, false, '弯引号否定删除必须拒');
  const c = diffGuard('She isn\u2019t here', 'She is here', 'proofread');
  assert.equal(c.ok, false, 'isn’t（弯引号）必须拒');
  assert.equal(diffGuard('I can\u2019t go', 'I can go', 'tone').ok, false, 'can’t（弯引号）必须拒');
  const flip1 = diffGuard("I can't go", 'I can\u2019t go', 'tone');
  assert.equal(flip1.ok, true, `直引号→弯引号仅字形变化，归一后应通过：${JSON.stringify(flip1)}`);
  const flip2 = diffGuard('I don\u2019t know', "I don't know", 'tone');
  assert.equal(flip2.ok, true, `弯引号→直引号仅字形变化，归一后应通过：${JSON.stringify(flip2)}`);
});

test('237 中文跨句换位（次数守恒、位置换了）→ 拒；同位置改写 → 通过', () => {
  const swap = diffGuard('我不喜欢这个，但我喜欢那个', '我喜欢这个，但我不喜欢那个', 'tone');
  assert.equal(swap.ok, false, '中文跨句换位必须拒');
  assert.equal(swap.why, WHY);
  const swap3 = diffGuard('我不去，你去，他不去', '我去，你不去，他不去', 'tone');
  assert.equal(swap3.ok, false, '三分句换位必须拒');
  assert.equal(swap3.why, WHY);
  const semi = diffGuard('我不喜欢这个；但我喜欢那个', '我喜欢这个；但我不喜欢那个', 'tone');
  assert.equal(semi.ok, false, '分号切句同样守');
  const samePos = diffGuard('我不喜欢这个，但我喜欢那个', '我不喜欢这个，然而我喜欢那个', 'tone');
  assert.equal(samePos.ok, true, `否定仍在同一分句，应通过：${JSON.stringify(samePos)}`);
});

test('237 英文跨句换位 → 拒；否定留在同一分句 → 通过', () => {
  const comma = diffGuard('I do not like A, but I like B', 'I like A, but I do not like B', 'tone');
  assert.equal(comma.ok, false, '英文逗号分句换位必须拒');
  assert.equal(comma.why, WHY);
  const dot = diffGuard("I don't like A. I like B.", "I like A. I don't like B.", 'tone');
  assert.equal(dot.ok, false, '英文句号分句换位必须拒');
  assert.equal(dot.why, WHY);
  const same = diffGuard('I do not like A, but I like B', 'I really do not like A, but I like B', 'tone');
  assert.equal(same.ok, true, `否定留在同一分句，应通过：${JSON.stringify(same)}`);
});

test('237 分句边界：。！？换行均切句；空分句与纯标点增补不误拒', () => {
  const zhDot = diffGuard('我不喜欢这个。但我喜欢那个', '我喜欢这个。但我不喜欢那个', 'tone');
  assert.equal(zhDot.ok, false, '中文句号切句换位必须拒');
  const enBang = diffGuard('I do not like A! I like B.', 'I like A! I do not like B.', 'tone');
  assert.equal(enBang.ok, false, '英文感叹号切句换位必须拒');
  const nl = diffGuard('我不喜欢这个\n但我喜欢那个', '我喜欢这个\n但我不喜欢那个', 'tone');
  assert.equal(nl.ok, false, '换行切句换位必须拒');
  const trail = diffGuard('I do not like it', 'I do not like it...', 'tone');
  assert.equal(trail.ok, true, `仅补尾部标点（空分句忽略）不应误拒：${JSON.stringify(trail)}`);
});

test('237 正常改写不误拒：无否定变化、删弱化词、换同义词', () => {
  const cases = [
    ['I think this is good', 'This is good', 'tone'],
    ['I really don\'t like it', "I don't like it at all", 'tone'],
    ['Please wait a moment', 'Please wait a second', 'proofread'],
    ['我觉得这个方案挺好', '我认为这个方案很好', 'tone'],
    ['今天天气很好，适合出门', '今天天气很好，适合出去走走', 'tone'],
  ];
  for (const [before, after, mode] of cases) {
    const r = diffGuard(before, after, mode);
    assert.equal(r.ok, true, `[${mode}] ${before} → ${after} 不应误拒，实际: ${JSON.stringify(r)}`);
  }
});

test('237 豁免表不削弱：非常/别人/区别/非常规律/休系回归通过；真否定仍拒', () => {
  const pass = [
    ['今天非常好看', '今天很好看'],
    ['别人的东西', '其他人的东西'],
    ['这两者区别明显', '这两者差异明显'],
    ['今天非常规律', '今天很规律'],
    ['周末休闲时光', '周末闲暇时光'],
    ['别走', '别去'],
  ];
  for (const [before, after] of pass) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, true, `${before} → ${after} 豁免应通过，实际: ${JSON.stringify(r)}`);
  }
  for (const [before, after] of [
    ['他非常不满意', '他很满意'],
    ['区别不大', '区别很大'],
    ['非常规手段', '常规手段'],
  ]) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, false, `${before} → ${after} 真否定必须拒`);
    assert.equal(r.why, WHY);
  }
});

test('237 rewrite 模式仍不查否定（新词/弯引号/分句换位均放行）', () => {
  assert.equal(diffGuard('I agree', 'I cannot agree', 'rewrite').ok, true);
  assert.equal(diffGuard('I agree', 'I don\u2019t agree', 'rewrite').ok, true);
  assert.equal(diffGuard('我不喜欢这个，但我喜欢那个', '我喜欢这个，但我不喜欢那个', 'rewrite').ok, true);
  assert.equal(diffGuard('I do not like A, but I like B', 'I like A, but I do not like B', 'rewrite').ok, true);
});

test('237 大小写与中英混合：Cannot/ISN’T 命中（gi），混合分句换位拒', () => {
  const up = diffGuard('I agree', 'I Cannot agree', 'tone');
  assert.equal(up.ok, false, 'Cannot 大小写不敏感必须拒');
  assert.equal(up.why, WHY);
  const up2 = diffGuard('I agree', 'I ISN\u2019T AGREE', 'tone');
  assert.equal(up2.ok, false, 'ISN’T 大写 + 弯引号必须拒');
  const mixed = diffGuard('我不喜欢A，but I like B', '我喜欢A，but I do not like B', 'tone');
  assert.equal(mixed.ok, false, '中英混合分句换位必须拒');
  assert.equal(mixed.why, WHY);
});

test('237 review() 调用点：cannot/弯引号/跨句换位命中均回退原文（after===before、unsafe_rewrite）', async () => {
  const cases = [
    ['I agree', 'I cannot agree'],
    ['I agree', 'I don\u2019t agree'],
    ['我不喜欢这个，但我喜欢那个', '我喜欢这个，但我不喜欢那个'],
  ];
  for (const [before, after] of cases) {
    const reviewer = createReviewer({
      runTurn: async () => JSON.stringify({ verdict: 'fix', text: after, dims: ['tone'], reason: '调整语气' }),
      cfg: () => ({ mode: 'tone' }),
    });
    const out = await reviewer.review({ text: before, scene: 'c2c', chatId: 'u1' });
    assert.equal(out.decision, 'fixed', `${before} → ${after} 应为 fixed`);
    assert.equal(out.after, before, `${before} → ${after} 必须回退原文`);
    assert.match(out.reason, /改写越界/);
    assert.match(out.reason, /否定词变了/);
    assert.ok(out.dims.includes('unsafe_rewrite'), `dims 缺 unsafe_rewrite：${JSON.stringify(out.dims)}`);
  }
});
