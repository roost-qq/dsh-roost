/**
 * 扩展上下文拼装（`ext-context.js`）。
 *
 * 这段代码的输出会直接进 system prompt，拼错了模型看到的就是错的，
 * 而且线上极难复现（要刚好有那个扩展、刚好热过、刚好在那一轮）。
 * 所以把每个判断都钉成用例：
 *   · 哪些扩展算数（只有 inprocess + 有 entry）
 *   · 没热过怎么办（跳过 + 踢预热，不能读成空串糊过去）
 *   · 两段的顺序（现算在前、静态在后）
 *   · 单个扩展炸了不能连累别人
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createExtContextJoiner } from '../src/ext-context.js';

const inproc = (id, entry = 'main.mjs') => ({
  id, dir: `/tmp/${id}`, manifest: { id, ui: { runtime: 'inprocess', entry } },
});

/** 默认桩：全部热过、没有现算内容、没有静态段 */
function joiner(over = {}) {
  return createExtContextJoiner({
    listOf: () => [],
    readContext: () => '',
    isWarm: () => true,
    onCold: () => {},
    renderStatic: () => '',
    ...over,
  });
}

test('没有任何扩展：空串', () => {
  assert.equal(joiner()('g1'), '');
});

test('热过的扩展有内容：原样拼进去，chatId 传对', () => {
  const seen = [];
  const join = joiner({
    listOf: () => [inproc('kb')],
    readContext: (id, input) => { seen.push([id, input]); return '【知识】退款流程…'; },
  });
  assert.equal(join('g1'), '【知识】退款流程…');
  assert.deepEqual(seen, [['kb', { chatId: 'g1', userText: '' }]]);
});

test('没热过：跳过这一轮，并踢一次预热', () => {
  const cold = [];
  const join = joiner({
    listOf: () => [inproc('kb')],
    isWarm: () => false,
    onCold: (ext) => cold.push(ext.id),
    readContext: () => { throw new Error('没热过就不该去读'); },
  });
  assert.equal(join('g1'), '');
  assert.deepEqual(cold, ['kb']);
});

test('不是 inprocess 的扩展：完全不碰（不读、不预热）', () => {
  const cold = [];
  const join = joiner({
    listOf: () => [{ id: 'mcp-only', dir: '/tmp/x', manifest: { id: 'mcp-only', ui: { runtime: 'mcp' } } }],
    isWarm: () => false,
    onCold: (ext) => cold.push(ext.id),
  });
  assert.equal(join('g1'), '');
  assert.deepEqual(cold, [], 'MCP 扩展没有 __context 可言，不该被预热');
});

test('inprocess 但没写 entry：跳过', () => {
  const cold = [];
  const join = joiner({
    listOf: () => [{ id: 'bad', dir: '/tmp/b', manifest: { id: 'bad', ui: { runtime: 'inprocess' } } }],
    isWarm: () => false,
    onCold: (ext) => cold.push(ext.id),
  });
  assert.equal(join('g1'), '');
  assert.deepEqual(cold, []);
});

test('顺序：现算段在前、静态段在后', () => {
  const join = joiner({
    listOf: () => [inproc('kb')],
    readContext: () => '【现算】',
    renderStatic: () => '【静态】',
  });
  assert.equal(join('g1'), '【现算】\n\n【静态】');
});

test('只有静态段：也要注入（现有扩展全是这种）', () => {
  const join = joiner({ renderStatic: () => '【静态】' });
  assert.equal(join('g1'), '【静态】');
});

test('多个扩展按清单顺序拼，空内容的不占位', () => {
  const join = joiner({
    listOf: () => [inproc('a'), inproc('b'), inproc('c')],
    readContext: (id) => (id === 'b' ? '' : `[${id}]`),
  });
  assert.equal(join('g1'), '[a]\n\n[c]');
});

test('单个扩展读崩了：别人照常注入', () => {
  const join = joiner({
    listOf: () => [inproc('bad'), inproc('good')],
    readContext: (id) => {
      if (id === 'bad') throw new Error('炸了');
      return '[good]';
    },
  });
  assert.equal(join('g1'), '[good]');
});

test('listOf 抛错：返回空串，不往上抛', () => {
  const join = joiner({ listOf: () => { throw new Error('注册表读不到'); } });
  assert.equal(join('g1'), '');
});

test('renderStatic 抛错：现算段不受影响', () => {
  const join = joiner({
    listOf: () => [inproc('kb')],
    readContext: () => '【现算】',
    renderStatic: () => { throw new Error('炸了'); },
  });
  assert.equal(join('g1'), '【现算】');
});

test('onCold 抛错：不影响这一轮返回', () => {
  const join = joiner({
    listOf: () => [inproc('kb')],
    isWarm: () => false,
    onCold: () => { throw new Error('预热调度炸了'); },
  });
  assert.equal(join('g1'), '');
});

test('userTextOf 有值时传进 readContext', () => {
  let got = null;
  const join = joiner({
    listOf: () => [inproc('kb')],
    userTextOf: (chatId) => `会话${chatId}的问题`,
    readContext: (id, input) => { got = input; return ''; },
  });
  join('g1');
  assert.equal(got.userText, '会话g1的问题');
});

test('userTextOf 抛错：退成空串，不阻断注入', () => {
  let got = null;
  const join = joiner({
    listOf: () => [inproc('kb')],
    userTextOf: () => { throw new Error('取正文炸了'); },
    readContext: (id, input) => { got = input; return '[x]'; },
  });
  assert.equal(join('g1'), '[x]');
  assert.equal(got.userText, '');
});

test('内容两头的空白会被去掉（避免拼出多余空行）', () => {
  const join = joiner({
    listOf: () => [inproc('kb')],
    readContext: () => '\n\n  【知识】  \n\n',
  });
  assert.equal(join('g1'), '【知识】');
});

test('chatId 为空（后台会话）：照样能注入', () => {
  const join = joiner({
    listOf: () => [inproc('kb')],
    readContext: (id, input) => (input.chatId === '' ? '[后台]' : '[群]'),
  });
  assert.equal(join(''), '[后台]');
  assert.equal(join(undefined), '[后台]');
});

test('缺必需依赖时构造即报错（早失败好过运行时静默）', () => {
  assert.throws(() => createExtContextJoiner({}), /listOf/);
  assert.throws(() => createExtContextJoiner({ listOf: () => [] }), /readContext/);
});
