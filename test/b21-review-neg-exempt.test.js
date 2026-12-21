/**
 * 批21（228）· 224 残余：diffGuard 豁免表精准化与扩容。
 *
 * 基线缺陷：`非常(?!规)` 让「非常规律」（=非常+规律）被当作「非+常规」而误拒；
 * 豁免表之外的「别/休」系常用复合词（区别/辨别/鉴别/甄别/别墅/别致/别称/别名/
 * 别针/别具、休闲/休眠/休整/休养/休憩）仍按字面计数。
 *
 * 本文件只追加断言，不改 `test/b19-diffguard-negation.test.js` 的既有 13 条。
 * 跑法：node --test test/b21-review-neg-exempt.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { diffGuard, createReviewer } from '../src/review.js';

test('228 非常规律豁免：非常规律→很规律（tone/proofread 均通过）；非常规手段→常规手段仍拒', () => {
  for (const mode of ['tone', 'proofread']) {
    const r = diffGuard('今天非常规律', '今天很规律', mode);
    assert.equal(r.ok, true, `[${mode}] 非常规律→很规律 应通过，实际: ${JSON.stringify(r)}`);
  }
  const bad = diffGuard('非常规手段', '常规手段', 'tone');
  assert.equal(bad.ok, false, '非常规 = 非+常规，仍必须拒');
  assert.equal(bad.why, '否定词变了');
});

test('228 非常规整→规整仍保守拒（仅「规律」明确为名词，其它 非常+规X 一律保守）', () => {
  const r = diffGuard('非常规整', '规整', 'tone');
  assert.equal(r.ok, false, '非常规整 语义拿不准，保守按「非」计数');
  assert.equal(r.why, '否定词变了');
  const p = diffGuard('这里非常规整', '这里很规整', 'proofread');
  assert.equal(p.ok, false);
});

test('228 「别」系 10 词逐对通过（区别/辨别/鉴别/甄别/别墅/别致/别称/别名/别针/别具）', () => {
  const cases = [
    ['这两者区别明显', '这两者差异明显', 'tone'],
    ['仔细辨别方向', '仔细分辨方向', 'proofread'],
    ['需要鉴别真伪', '需要分辨真伪', 'tone'],
    ['认真甄别信息', '认真筛选信息', 'proofread'],
    ['那栋别墅很漂亮', '那栋洋房很漂亮', 'tone'],
    ['布置得很别致', '布置得很精致', 'tone'],
    ['这是它的别称', '这是它的俗称', 'proofread'],
    ['这个别名很长', '这个外号很长', 'tone'],
    ['用别针固定纸', '用夹子固定纸', 'proofread'],
    ['别具一格的设计', '独具一格的设计', 'tone'],
  ];
  for (const [before, after, mode] of cases) {
    const r = diffGuard(before, after, mode);
    assert.equal(r.ok, true, `[${mode}] ${before} → ${after} 应通过（别系豁免），实际: ${JSON.stringify(r)}`);
  }
});

test('228 「休」系 5 词逐对通过（休闲/休眠/休整/休养/休憩）', () => {
  const cases = [
    ['周末休闲时光', '周末闲暇时光', 'tone'],
    ['系统进入休眠', '系统进入待机', 'proofread'],
    ['队伍休整三天', '队伍整顿三天', 'tone'],
    ['在家休养身体', '在家调养身体', 'tone'],
    ['公园休憩片刻', '公园小憩片刻', 'proofread'],
  ];
  for (const [before, after, mode] of cases) {
    const r = diffGuard(before, after, mode);
    assert.equal(r.ok, true, `[${mode}] ${before} → ${after} 应通过（休系豁免），实际: ${JSON.stringify(r)}`);
  }
});

test('228 混合守卫：区别不大→区别很大 拒；别墅不错→别墅好 拒；别具一格→别具匠心 通过', () => {
  const a = diffGuard('区别不大', '区别很大', 'tone');
  assert.equal(a.ok, false, '豁免「区别」后残留的「不」仍要守：不 1→0 必须拒');
  assert.equal(a.why, '否定词变了');
  const b = diffGuard('别墅不错', '别墅好', 'tone');
  assert.equal(b.ok, false, '豁免「别墅」后「不错」的「不」仍按字面计数');
  assert.equal(b.why, '否定词变了');
  const c = diffGuard('别具一格', '别具匠心', 'tone');
  assert.equal(c.ok, true, '别具豁免后两侧都无残留否定，应通过');
  const d = diffGuard('区别不明显', '区别明显', 'proofread');
  assert.equal(d.ok, false, '区别 豁免不得吞掉相邻的「不」');
});

test('228 真否定不降级：别走→别去 通过；别走→走 / 休想→想 / 无权限→有权限 / 非本人→本人 / 没有→有 仍拒', () => {
  const same = diffGuard('别走', '别去', 'tone');
  assert.equal(same.ok, true, '别走→别去：两侧「别」各 1 次，计数一致应通过');
  for (const [before, after] of [
    ['别走', '走'],
    ['别管我', '管我'],
    ['休想', '想'],
    ['无权限', '有权限'],
    ['非本人', '本人'],
    ['没有', '有'],
    ['未完成', '完成'],
  ]) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, false, `${before} → ${after} 必须拒，实际: ${JSON.stringify(r)}`);
    assert.equal(r.why, '否定词变了');
  }
});

test('228 本批不加的复合词仍按字面计数（非凡/非议/无效/未免/未必/不同 不豁免）', () => {
  for (const [before, after] of [
    ['非凡的成就', '平凡的成就'],
    ['非议很多', '议论很多'],
    ['无效操作', '有效操作'],
    ['未免太急', '太急'],
    ['未必会来', '会来'],
    ['不同意见', '相同意见'],
  ]) {
    const r = diffGuard(before, after, 'tone');
    assert.equal(r.ok, false, `${before} → ${after} 未豁免应拒，实际: ${JSON.stringify(r)}`);
    assert.equal(r.why, '否定词变了');
  }
});

test('228 英文回归：词边界行为不变（not good→bad 拒；nothing→something 仍不误伤）', () => {
  assert.equal(diffGuard('not good', 'bad', 'tone').ok, false);
  assert.equal(diffGuard('I do not agree', 'I do agree', 'tone').ok, false);
  assert.equal(
    diffGuard('There is nothing here', 'There is something here', 'tone').ok,
    true,
    '词边界仍生效：nothing 里的 no 不算独立否定词（与既有 13 条口径一致）',
  );
});

test('228 rewrite 档仍不查否定：非常规律→不规律 通过', () => {
  assert.equal(diffGuard('今天非常规律', '今天不规律', 'rewrite').ok, true);
  assert.equal(diffGuard('别墅不错', '别墅不好', 'rewrite').ok, true);
});

test('228 review() 调用点：豁免通过采纳改写；命中拒回退原文（after===before）', async () => {
  const okReviewer = createReviewer({
    runTurn: async () => JSON.stringify({
      verdict: 'fix', text: '今天很规律', dims: ['tone'], reason: '调整语气',
    }),
    cfg: () => ({ mode: 'tone' }),
  });
  const ok = await okReviewer.review({ text: '今天非常规律', scene: 'c2c', chatId: 'u1' });
  assert.equal(ok.decision, 'fixed');
  assert.equal(ok.after, '今天很规律', '非常规律 豁免后合法改写应被采纳');

  const badReviewer = createReviewer({
    runTurn: async () => JSON.stringify({
      verdict: 'fix', text: '今天不规律', dims: ['tone'], reason: '调整语气',
    }),
    cfg: () => ({ mode: 'tone' }),
  });
  const bad = await badReviewer.review({ text: '今天非常规律', scene: 'c2c', chatId: 'u1' });
  assert.equal(bad.decision, 'fixed');
  assert.equal(bad.after, '今天非常规律', '命中否定词变化必须回退原文 after===before');
  assert.match(bad.reason, /改写越界/);
  assert.match(bad.reason, /否定词变了/);
  assert.ok(bad.dims.includes('unsafe_rewrite'));
});
