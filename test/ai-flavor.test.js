/**
 * AI 味体检：只指出、不改写。
 *
 * 我方语气来自人格正文，出站自动改写会把人格覆盖掉（见 `ai-flavor.js` 头注释），
 * 所以这套规则的产品定位是「诊断」，不是「修复」。测试也按这个定位写：
 * 重点是**真人闲聊不许报警**，而不是把 AI 句子一个字不差地抓全。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { detect, describe, AI_FLAVOR_LIMITS } from '../src/ai-flavor.js';

const hits = (text) => detect(text).hits.map((x) => x.text);

test('F1 真人闲聊不报警：日常口语一律 clean', () => {
  for (const s of ['我觉得这个不太好', '你是不是在忙', '行', '刚吃完饭', '最后，我先走了', '这游戏真不行']) {
    const r = detect(s);
    assert.equal(r.verdict, 'clean', `${s} 不该被判成 AI 味：${r.score}`);
  }
});

test('F2 身份暴露一票 strong', () => {
  for (const s of ['作为AI，我不能这么做', '作为一个语言模型，我没有偏好', '我是一个人工智能']) {
    assert.equal(detect(s).verdict, 'strong', s);
  }
});

test('F3 客服收尾一票 strong', () => {
  assert.equal(detect('希望对你有帮助').verdict, 'strong');
  assert.equal(detect('如果还有问题，还有什么可以帮你的').verdict, 'strong');
  assert.equal(detect('好的，随时告诉我').verdict, 'mild', '「随时告诉我」单独出现是轻微');
});

test('F4 模板句要成套才算：单个「首先」不报警', () => {
  assert.equal(detect('首先，我得走了').verdict, 'clean', '一个「首先」只是说话习惯');
  assert.notEqual(detect('首先，要这样；其次，那样；最后，收尾。').verdict, 'clean');
});

test('F5 低权重规则只提示不报警', () => {
  const r = detect('非常非常地感谢');
  assert.equal(r.verdict, 'clean');
  assert.equal(r.hits.length, 1, '但要能看见');
  assert.match(r.hits[0].note, /叠用/);
});

test('F6 重复虚词命中（拼句子的典型痕迹）', () => {
  assert.equal(detect('这是我们的的方案').hits.some((x) => x.text === '的的'), true);
});

test('F7 单条规则最多算两次，避免一句话刷满权重', () => {
  const r = detect('总的来说一。总的来说二。总的来说三。总的来说四。');
  assert.equal(r.hits.length, 2, '同一规则最多留两条');
  assert.ok(r.score <= 4);
});

test('F8 长文本按上限截断，不炸', () => {
  const r = detect('啊'.repeat(AI_FLAVOR_LIMITS.text + 500));
  assert.equal(r.verdict, 'clean');
});

test('F9 只读：不改输入、不给建议替换文本', () => {
  const src = '作为AI，希望对你有帮助';
  const r = detect(src);
  assert.equal(src, '作为AI，希望对你有帮助');
  assert.equal('rewrite' in r, false, '不能悄悄给一份改写稿');
  assert.ok(r.hits.every((x) => typeof x.start === 'number' && x.start >= 0));
});

test('F10 describe 给人话结论', () => {
  assert.match(describe(detect('作为AI，我建议你这样做')), /像模型写的/);
  assert.match(describe(detect('我觉得还行')), /没发现/);
  assert.equal(describe(null), '没发现明显的 AI 腔。');
});
