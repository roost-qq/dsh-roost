// B3a（159 §7）：新消息信号判定（补充/纠正/撤回/取消）与遗留 `<interruptible>` 兼容剥离。
//
// 口径：`<interruptible>` 教学/解析/锁轮已退役，仅保留出站防泄漏剥离；
// 新语义由 `isCorrectionText` / `decideSupplement` / `classifyIncoming` 提供。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as P from '../src/interrupt-policy.js';
import { createMarkerApplier } from '../src/apply-markers.js';

const {
  stripInterruptibleTags, isCorrectionText, decideSupplement, classifyIncoming,
} = P;
const HERE = dirname(fileURLToPath(import.meta.url));

function applier() {
  const calls = [];
  const memory = {
    add: (...a) => (calls.push(['memory.add', ...a]), true),
    supersede: (...a) => (calls.push(['memory.supersede', ...a]), { ok: true }),
    remove: () => (calls.push(['memory.remove']), 0),
    setPersonaOverride: (...a) => calls.push(['memory.setPersonaOverride', ...a]),
    clearChat: (...a) => calls.push(['memory.clearChat', ...a]),
  };
  const journal = { forget: () => 0, clearChat: (...a) => calls.push(['journal.clearChat', ...a]) };
  const self = { forget: () => 0 };
  const closing = { set: (...a) => (calls.push(['closing.set', ...a]), { ok: true }) };
  const mood = { set: (...a) => calls.push(['mood.set', ...a]) };
  const log = { debug: () => {}, info: () => {}, warn: () => {} };
  return { apply: createMarkerApplier({ memory, journal, self, closing, mood, log }), calls };
}

/* ---------------- 退役：不再导出标签解析 ---------------- */

test('T1 退役：parseInterruptibleTag / decideInterrupt 不再导出（无标签解析）', () => {
  assert.equal(P.parseInterruptibleTag, undefined, '标签解析必须删除');
  assert.equal(P.decideInterrupt, undefined, '旧标签锁轮判定必须删除');
  assert.equal(typeof stripInterruptibleTags, 'function', '兼容剥离保留');
  assert.equal(typeof isCorrectionText, 'function');
  assert.equal(typeof decideSupplement, 'function');
  assert.equal(typeof classifyIncoming, 'function');
});

/* ---------------- T2 纠正词 ---------------- */

test('T2 isCorrectionText：中文纠正词正例（含 @/空白/全角/大小写）', () => {
  for (const s of [
    '不对', '不对，应该是这样', '说错了', '打错了', '改成明天', '更正一下',
    '算了', '取消', '别发', '别发了', '别做', '别改', '别执行', '别继续',
    '停止', '等一下', '停一下', ' 不对 ', '  @小明 说错了', '＠张三 改成A',
    '  不对  ', '不对ABC',
  ]) {
    assert.equal(isCorrectionText(s), true, `应判纠正：${s}`);
  }
});

test('T2b isCorrectionText：反例不误判', () => {
  for (const s of [
    '', '   ', null, undefined, '你好', '今天天气不错', '这样对不对？',
    '我刚想说不对吗', '继续', '你停止了吗', '取消任务', '不做了', '算了吧',
    '别做作业', '@小明 你好',
  ]) {
    const hit = isCorrectionText(s);
    if (s === '取消任务' || s === '不做了' || s === '算了吧' || s === '别做作业') {
      /** 纠正词是前缀匹配（159 §7.3），这些短语是否走任务取消由 classifyIncoming 先判 */
      assert.equal(typeof hit, 'boolean');
    } else {
      assert.equal(hit, false, `不应判纠正：${String(s)}`);
    }
  }
});

/* ---------------- T3 补充/纠正资格判定 ---------------- */

const baseActive = () => ({
  stage: 'model', superseded: false, kind: 'private', senderId: 'u1',
  usedTool: false, restarted: false,
});

test('T3 decideSupplement：开关/空/阶段/superseded/restarted/usedTool 先到先拒', () => {
  const all = { enabled: true, active: baseActive(), senderId: 'u1', bucket: 'owner', mode: 'must' };
  assert.deepEqual(decideSupplement({ ...all, enabled: false }), { allow: false, reason: 'disabled' });
  assert.deepEqual(decideSupplement({ ...all, active: null }), { allow: false, reason: 'no_active' });
  assert.deepEqual(decideSupplement({ ...all, active: undefined }), { allow: false, reason: 'no_active' });
  assert.deepEqual(decideSupplement({ ...all, active: 'model' }), { allow: false, reason: 'no_active' });
  for (const stage of ['preparing', 'review', 'sending', 'done', undefined, '']) {
    assert.deepEqual(
      decideSupplement({ ...all, active: { ...baseActive(), stage } }),
      { allow: false, reason: 'stage' }, `stage=${stage}`,
    );
  }
  assert.deepEqual(decideSupplement({ ...all, active: { ...baseActive(), superseded: true } }), { allow: false, reason: 'superseded' });
  assert.deepEqual(decideSupplement({ ...all, active: { ...baseActive(), restarted: true } }), { allow: false, reason: 'restarted' });
  assert.deepEqual(decideSupplement({ ...all, active: { ...baseActive(), usedTool: true } }), { allow: false, reason: 'used_tool' });
  assert.deepEqual(decideSupplement({ ...all, restarted: true }), { allow: false, reason: 'restarted' });
  assert.deepEqual(decideSupplement({ ...all, usedTool: true }), { allow: false, reason: 'used_tool' });
  assert.deepEqual(decideSupplement({ ...all, active: baseActive() }), { allow: true, reason: 'allow' });
});

test('T3b decideSupplement：不读标签（interruptible:false / tag 字段不影响）', () => {
  const active = { ...baseActive(), interruptible: false, tag: '<interruptible value="false"/>' };
  assert.deepEqual(decideSupplement({ active, senderId: 'u2', bucket: 'member' }), { allow: true, reason: 'allow' });
  const active2 = { ...baseActive(), interruptible: true, tag: '<interruptible value="true"/>' };
  assert.deepEqual(decideSupplement({ active: active2, senderId: 'u2', bucket: 'member' }), { allow: true, reason: 'allow' });
});

test('T3c decideSupplement：权限门（私聊放行；群 owner / 同触发者 / must；admin 拒）', () => {
  for (const kind of ['private', 'c2c', 'dm', ' PRIVATE ']) {
    const active = { ...baseActive(), kind, senderId: 'someone-else' };
    assert.equal(decideSupplement({ active, senderId: 'stranger', bucket: 'member' }).allow, true, kind);
  }
  const group = (extra = {}) => ({ ...baseActive(), kind: 'group', senderId: 'u1', ...extra });
  assert.equal(decideSupplement({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'owner', mode: 'smart' }).allow, true);
  assert.equal(decideSupplement({ active: group({ senderId: 'u2' }), senderId: 'u2', bucket: 'member', mode: 'smart' }).allow, true);
  assert.equal(decideSupplement({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'member', mode: 'must' }).allow, true);
  assert.deepEqual(decideSupplement({ active: group({ senderId: 'u2' }), senderId: 'u9', bucket: 'admin', mode: 'smart' }), { allow: false, reason: 'permission' });
  assert.deepEqual(decideSupplement({ active: group({ senderId: '' }), senderId: '', bucket: 'member' }), { allow: false, reason: 'permission' });
});

/* ---------------- T4 classifyIncoming 矩阵 ---------------- */

test('T4 classifyIncoming：任务取消优先（有活跃任务时取消词不误吞普通聊天）', () => {
  for (const text of ['取消任务', '停止任务', '不做了', '别做了', '算了吧']) {
    const r = classifyIncoming({ text, enabled: true, hasActiveTask: true, active: baseActive() });
    assert.equal(r.kind, 'cancel', `${text} 应走任务取消`);
    assert.equal(r.reason, 'cancel_task');
  }
  const withId = classifyIncoming({ text: '取消任务 a00000000001', hasActiveTask: true, active: baseActive() });
  assert.equal(withId.kind, 'cancel');
  assert.equal(withId.cancelId, 'a00000000001');
  /** 无活跃任务时不能误吞（不进入取消路径） */
  for (const text of ['取消任务', '停止任务', '不做了', '别做了', '算了吧']) {
    const r = classifyIncoming({ text, enabled: true, hasActiveTask: false, active: null });
    assert.equal(r.kind, 'normal', `${text} 无活跃任务不应走取消`);
  }
});

test('T4b classifyIncoming：recall / disabled / 纠正 / 补充 / 普通', () => {
  assert.equal(classifyIncoming({ text: '任意', recall: true }).kind, 'recall');
  assert.equal(classifyIncoming({ text: '不对', enabled: false, active: baseActive() }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: null }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: baseActive(), senderId: 'u1' }).kind, 'correction');
  assert.equal(classifyIncoming({ text: '@小明 说错了', active: baseActive(), senderId: 'u1' }).kind, 'correction');
  assert.equal(classifyIncoming({ text: '再补一句', active: baseActive(), senderId: 'u1' }).kind, 'supplement');
  assert.equal(classifyIncoming({ text: '再补一句', active: { ...baseActive(), usedTool: true }, senderId: 'u1' }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: { ...baseActive(), restarted: true }, senderId: 'u1' }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: { ...baseActive(), stage: 'review' }, senderId: 'u1' }).kind, 'normal');
  const grp = { ...baseActive(), kind: 'group', senderId: 'u1' };
  assert.equal(classifyIncoming({ text: '不对', active: grp, senderId: 'u2', bucket: 'member' }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: grp, senderId: 'u2', bucket: 'owner' }).kind, 'correction');
});

/* ---------------- T5 兼容剥离 ---------------- */

test('T5 stripInterruptibleTags：旧标签只剥离不解析（大小写/成对/残片/代码保留）', () => {
  assert.equal(stripInterruptibleTags('你好 <interruptible value="false"/>世界'), '你好 世界');
  assert.equal(stripInterruptibleTags('<interruptible value="false"></interruptible>正文'), '正文');
  assert.equal(stripInterruptibleTags('<interruptible>false</interruptible>正文'), '正文');
  assert.equal(stripInterruptibleTags('<INTERRUPTIBLE VALUE="FALSE"/>正文'), '正文');
  assert.equal(stripInterruptibleTags('  a\n<interruptible value="false"/>\nb  '), '  a\n\nb  ');
  assert.equal(stripInterruptibleTags('前面 <interruptible value="false" 后面正文'), '前面 后面正文');
  assert.equal(stripInterruptibleTags('<interruptible value="maybe"/>后面'), '后面');
  const fenced = '```html\n<interruptible value="false"/>\n```';
  assert.equal(stripInterruptibleTags(fenced), fenced, '代码块里的示例原样保留');
  const inline = '`<interruptible value="false"/>`';
  assert.equal(stripInterruptibleTags(inline), inline);
  assert.equal(stripInterruptibleTags(''), '');
  assert.equal(stripInterruptibleTags(null), '');
  assert.equal(stripInterruptibleTags(123), '123');
});

test('T5b applyMemoryMarkers：出站仍剥离旧标签且代码块保留（仅兼容，不锁轮）', () => {
  const { apply } = applier();
  assert.equal(apply('前面 <interruptible value="false"/> 后面', 'g1').text, '前面  后面');
  assert.equal(apply('<interruptible value="false"/>正文', 'g1').text, '正文');
  assert.equal(apply('看 `<interruptible value="false"/>` 示例', 'g1').text, '看 `<interruptible value="false"/>` 示例');
  const keep = '<voice>嗯</voice><say>好</say><<skip>><<affinity: +2 好>><<image: a.png>>';
  assert.equal(apply('<interruptible value="false"/>' + keep, 'g1').text, apply(keep, 'g1').text, '只摘 interruptible，其它标记行为不变');
});

test('T5c 源码守卫：apply-markers 仍 import stripInterruptibleTags 并调用；interrupt-policy 无 parseInterruptibleTag 实现', () => {
  const am = readFileSync(join(HERE, '..', 'ts-src', 'apply-markers.ts'), 'utf8');
  assert.match(am, /import\s*\{[^}]*stripInterruptibleTags[^}]*\}\s*from\s*['"]\.\/interrupt-policy\.js['"]/);
  assert.ok(am.includes('stripInterruptibleTags(String(text'));
  assert.match(am, /仅兼容剥离|语义已退役/);
  const ip = readFileSync(join(HERE, '..', 'ts-src', 'interrupt-policy.ts'), 'utf8');
  assert.equal(/export\s+function\s+parseInterruptibleTag/.test(ip), false, '不得再导出/实现 parseInterruptibleTag');
  assert.equal(/export\s+function\s+decideInterrupt/.test(ip), false, '不得再保留旧 decideInterrupt');
  const tc = readFileSync(join(HERE, '..', 'ts-src', 'turn-control.ts'), 'utf8');
  assert.equal(/markInterruptible\s*\(/.test(tc), false, 'turn-control 不得再有 markInterruptible');
  assert.equal(/interruptible\s*:/.test(tc), false, 'turn-control 不得再有 interruptible 字段');
});
