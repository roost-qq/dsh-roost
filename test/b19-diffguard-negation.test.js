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

/* ------------------------------------------------------------------ *
 * 批20（224）：非否定复合词豁免（最长匹配遮罩）
 * ------------------------------------------------------------------ */

test('224 豁免通过：非常/别人/特别/分别/未来/休息/无论/无数 等非否定复合词改写不误报', () => {
  const cases = [
    ['今天非常好看', '今天很好看'],
    ['别人的东西', '其他人的东西'],
    ['特别好吃', '很好吃'],
    ['分别处理', '各自处理'],
    ['未来再说', '以后再说'],
    ['休息一下', '歇一会儿'],
    ['无论如何', '怎样都行'],
    ['无数个', '好多'],
    ['差别不大', '差距不大'],
    ['告别昨天', '跟昨天说再见'],
    ['级别很高', '等级很高'],
    ['识别出来', '辨认出来'],
    ['休假几天', '放假几天'],
    ['退休以后', '退休之后'],
    ['午休时间', '午睡时间'],
    ['别处看看', '其他地方看看'],
    ['是非分明', '对错分明'],
    ['无比开心', '特别开心'],
  ];
  for (const [before, after] of cases) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, true, `${before} → ${after} 应通过（非否定复合词豁免），实际: ${JSON.stringify(r)}`);
  }
});

test('224 豁免通过（proofread/tone 双档）：个别/类别/别样/莫名/莫非/非但/无穷 等', () => {
  const cases = [
    ['个别同学请假', '少数同学请假', 'proofread'],
    ['这个类别很多', '这个种类很多', 'tone'],
    ['别样风景', '独特风景', 'tone'],
    ['莫名感动', '格外感动', 'tone'],
    ['莫非是他', '难道是他', 'tone'],
    ['非但如此', '而且如此', 'tone'],
    ['无比开心', '非常开心', 'tone'],
    ['无穷的力量', '巨大的力量', 'tone'],
  ];
  for (const [before, after, mode] of cases) {
    const r = diffGuard(before, after, mode);
    assert.equal(r.ok, true, `[${mode}] ${before} → ${after} 应通过，实际: ${JSON.stringify(r)}`);
  }
});

test('224 真否定守卫不降级：同意→不同意、我去→我不去、还没好→已经好了 等仍拒', () => {
  for (const [before, after] of [
    ['我同意', '我不同意'],
    ['我去', '我不去'],
    ['还没好', '已经好了'],
    ['可以', '不可以'],
    ['都来了', '都没来'],
    ['别走', '走吧'],
    ['勿动', '动'],
    ['无权限', '有权限'],
    ['非本人', '是本人'],
    ['甭管了', '管了'],
    ['休想跑', '想跑'],
    ['没事', '有事'],
  ]) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, false, `${before} → ${after} 必须拒，实际: ${JSON.stringify(r)}`);
    assert.equal(r.why, '否定词变了');
  }
});

test('224 混合：豁免词与真否定并存时仍判对（非常不满意拒 / 别人不去通过）', () => {
  const a = diffGuard('他非常不满意', '他很满意', 'tone');
  assert.equal(a.ok, false, '非常被豁免后残留的「不」仍必须计数：不满意→满意 要拒');
  assert.equal(a.why, '否定词变了');
  const b = diffGuard('别人不去', '其他人不去', 'tone');
  assert.equal(b.ok, true, '豁免「别人」不能吃掉「不」：不 1→1 应通过');
  const c = diffGuard('别人都不去', '别人都去', 'proofread');
  assert.equal(c.ok, false, '豁免「别人」后「都不去」的「不」仍要守');
  const d = diffGuard('非常不错', '很不错', 'tone');
  assert.equal(d.ok, true, '非常 豁免后 不错 的「不」两侧一致');
  const e = diffGuard('别人不对', '其他人不对', 'tone');
  assert.equal(e.ok, true, '别人 豁免后 不对 的「不」两侧一致');
  const f = diffGuard('别人不对', '其他人对', 'tone');
  assert.equal(f.ok, false, '别人 豁免后残留的「不」变化仍要拒');
});

test('224 非常规/未免/未必/无声/莫不 不豁免（保守回退安全方向）', () => {
  assert.equal(diffGuard('非常规手段', '常规手段', 'tone').ok, false, '非常规 = 非+常规，不能被「非常」遮罩吃掉');
  assert.equal(diffGuard('未免太急', '太急', 'tone').ok, false);
  assert.equal(diffGuard('未必会来', '会来', 'tone').ok, false);
  assert.equal(diffGuard('无声无息', '安静无声', 'tone').ok, false, '无声含缺乏义，不豁免');
  assert.equal(diffGuard('莫不欢喜', '欢喜', 'tone').ok, false, '莫不 不豁免');
});

test('224 英文回归：词边界行为不变（can\'t 拒 / nothing 不误伤）', () => {
  assert.equal(diffGuard("I can't go", 'I can go', 'tone').ok, false);
  assert.equal(diffGuard('There is nothing here', 'There is something here', 'tone').ok, true);
  assert.equal(diffGuard('She is not very happy', 'She is very happy', 'tone').ok, false);
  assert.equal(diffGuard('No way', 'Yes way', 'tone').ok, false);
});

test('224 豁免后 rewrite 仍不查；命中拒时 review 回退原文（after===before）', async () => {
  assert.equal(diffGuard('今天非常好看', '今天不好看', 'rewrite').ok, true, 'rewrite 档不查否定');
  const runTurn = async () => JSON.stringify({
    verdict: 'fix', text: '他很满意', dims: ['tone'], reason: '调整语气',
  });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  const out = await r.review({ text: '他非常不满意', scene: 'c2c', chatId: 'u1' });
  assert.equal(out.decision, 'fixed');
  assert.equal(out.after, '他非常不满意', '命中否定词变化必须回退原文 after===before');
  assert.match(out.reason, /改写越界/);
  assert.match(out.reason, /否定词变了/);
  assert.ok(out.dims.includes('unsafe_rewrite'));
});

test('224 豁免通过时 review() 正常采纳改写（不回退）', async () => {
  const runTurn = async () => JSON.stringify({
    verdict: 'fix', text: '今天很好看', dims: ['tone'], reason: '调整语气',
  });
  const r = createReviewer({ runTurn, cfg: () => ({ mode: 'tone' }) });
  const out = await r.review({ text: '今天非常好看', scene: 'c2c', chatId: 'u1' });
  assert.equal(out.decision, 'fixed');
  assert.equal(out.after, '今天很好看', '豁免后合法改写应被采纳');
});
