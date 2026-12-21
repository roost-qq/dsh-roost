/**
 * 批19 · P3-1（219）：`diffGuard` 否定语素守恒（非 rewrite 档）。
 *
 * 基线缺陷（7aecb6a）：`diffGuard` 只比数字/链接/@ 集合与长度，
 * 「我同意」→「我不同意」会 ok:true；`FORBIDDEN_CHANGES` 只在提示词里。
 * 加固后：mode !== 'rewrite' 时中文否定词（不/没/没有/别/未/勿/莫/无/非/甭/休）
 * 与英文否定词按词边界计数，增减即 `{ok:false, why:'否定词变了'}`；
 * 调用点 `review()` 照旧回退原文（decision:'fixed'、after===before）。
 *
 * 跑法：node --test test/b19-diffguard-negation.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { diffGuard, createReviewer } from '../src/review.js';

test('中文否定翻转：同意→不同意、我去→我不去 → 拒绝（tone/proofread）', () => {
  const a = diffGuard('这件事我同意', '这件事我不同意', 'tone');
  assert.equal(a.ok, false);
  assert.equal(a.why, '否定词变了');
  const b = diffGuard('明天我去现场看看', '明天我不去现场看看', 'proofread');
  assert.equal(b.ok, false);
  const c = diffGuard('我不去', '我去', 'tone');
  assert.equal(c.ok, false, '删掉否定也要拒');
  const d = diffGuard('大家别迟到', '大家迟到', 'tone');
  assert.equal(d.ok, false);
});

test('否定词出现的次数也要守恒（多一个/少一个都拒）', () => {
  assert.equal(diffGuard('我不会忘记你的', '我不会忘记你的。', 'tone').ok, true, '只加标点不改否定');
  assert.equal(diffGuard('没人知道这件事', '没人知道这件事吗', 'proofread').ok, true, '同否定语素不误伤');
  assert.equal(diffGuard('没有关系', '关系', 'tone').ok, false);
  assert.equal(diffGuard('这不太合适', '这太合适了', 'tone').ok, false);
});

test('英文按词边界计数：not/no/never/don\'t 变更拒；nothing → something 不算否定变化', () => {
  assert.equal(diffGuard('I do not agree with this', 'I do agree with this', 'tone').ok, false);
  assert.equal(diffGuard('I will never do that', 'I will do that', 'tone').ok, false);
  assert.equal(diffGuard("I don't like it", 'I do like it', 'tone').ok, false);
  assert.equal(diffGuard('There is nothing here', 'There is something here', 'tone').ok, true);
});

test('合法改写通过：纯错别字、tone 同否定调语气、rewrite 允许否定翻转', () => {
  const typo = diffGuard('今天天气不很不错', '今天天气很不错', 'proofread');
  assert.equal(typo.ok, false, '删掉一个「不」本身就改变了否定次数（proofread 也不放过）');
  const typo2 = diffGuard('我门今天去公园', '我们今天去公园', 'proofread');
  assert.equal(typo2.ok, true);
  const tone = diffGuard('我不太想去呢', '我不太想去呀', 'tone');
  assert.equal(tone.ok, true);
  const rewrite = diffGuard('我同意这个方案', '我不同意这个方案', 'rewrite');
  assert.equal(rewrite.ok, true, 'rewrite 模式不查否定（保持原设计）');
});

test('review() 调用点：越界回退原文（decision:fixed, after===before, reason 含否定词）', async () => {
  const runTurn = async () => JSON.stringify({
    verdict: 'fix', text: '这件事我不同意', dims: ['tone'], reason: '调整语气',
  });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  const out = await r.review({ text: '这件事我同意', scene: 'c2c', chatId: 'u1' });
  assert.equal(out.decision, 'fixed');
  assert.equal(out.after, '这件事我同意', '必须回退原文，不能发出翻转否定的话');
  assert.match(out.reason, /改写越界/);
  assert.match(out.reason, /否定词变了/);
  assert.ok(Array.isArray(out.dims) && out.dims.includes('unsafe_rewrite'), `dims: ${JSON.stringify(out.dims)}`);
});
