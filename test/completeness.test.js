import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isCommandText,
  isConversationLeadIn,
  shortFragment,
  looksComplete,
} from '../src/completeness.js';

const msg = (content) => ({ content, chat: { chatId: 'c1' } });

test('话头：没说完的起头判未完成，带句尾的判说完', () => {
  for (const text of ['哦对了', '对了', '我想起来了', '然后', '而且', '另外', '话说回来', '顺便']) {
    assert.equal(isConversationLeadIn(text), true, `${text} 应判话头`);
    assert.equal(looksComplete([msg(text)]).complete, false, `${text} 应判未完成`);
  }
  for (const text of ['对了。', '然后呢？', '今天天气不错', '好的收到']) {
    assert.equal(isConversationLeadIn(text), false, `${text} 不该判话头`);
    assert.equal(looksComplete([msg(text)]).complete, true, `${text} 应判说完`);
  }
});

test('短碎片：1–4 字无句尾才算，带标点/长句不算', () => {
  for (const text of ['嗯', '好', '那', '等下', 'ab12']) assert.equal(shortFragment(text), true, text);
  for (const text of ['嗯。', '好的呢那个', '？', '']) assert.equal(shortFragment(text), false, text);
});

test('连续碎片 >=3 判未完成；1–2 条不误伤（「嗯」「好」可能是完整回复）', () => {
  assert.deepEqual(looksComplete([msg('嗯'), msg('好')]), { complete: true, reason: 'default' });
  assert.deepEqual(looksComplete([msg('嗯'), msg('好'), msg('那')]), { complete: false, reason: 'fragments' });
  assert.deepEqual(looksComplete([msg('先说结论'), msg('嗯'), msg('好'), msg('那')]), { complete: false, reason: 'fragments' });
});

test('命令一律立即放行，即使看起来像短碎片/话头', () => {
  for (const text of ['/roll', '/roll 2d6', '\\ping', ' /help ']) {
    assert.equal(isCommandText(text), true, text);
    assert.deepEqual(looksComplete([msg(text)]), { complete: true, reason: 'command' });
    assert.equal(isConversationLeadIn(text), false, text);
    assert.equal(shortFragment(text), false, text);
  }
});

test('空批次与末尾句尾标点判说完', () => {
  assert.deepEqual(looksComplete([]), { complete: true, reason: 'empty' });
  assert.deepEqual(looksComplete([msg('哦对了'), msg('这个报错怎么办。')]), { complete: true, reason: 'end-mark' });
  assert.deepEqual(looksComplete([msg('这个报错怎么办！')]), { complete: true, reason: 'end-mark' });
});

test('判据看最后一条：中途的话头不影响末尾完整句', () => {
  assert.equal(looksComplete([msg('然后'), msg('查一下这个报错')]).complete, true);
});
