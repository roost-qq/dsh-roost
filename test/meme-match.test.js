/**
 * 梗匹配纯逻辑（meme-match）：无依赖、无 fs/网络/时间。
 *
 * 覆盖 T1–T12 中纯函数部分：边界表、首字母、多音字、紧凑化、编辑距离、
 * 可用性降级、评分层级与字面优先。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INITIAL_BOUNDS,
  POLYPHONE_INITIALS,
  pinyinAvailable,
  charInitials,
  initialsVariants,
  compactMemeText,
  editDistance,
  scoreMemeMatch,
  prepareMemeQuery,
} from '../src/meme-match.js';

test('T0 边界表 23 条 + 多音字表 40–60 条', () => {
  assert.equal(INITIAL_BOUNDS.length, 23);
  const letters = INITIAL_BOUNDS.map((x) => x[0]).join('');
  assert.equal(letters, 'abcdefghjklmnopqrstwxyz');
  assert.equal(/[iuv]/.test(letters), false, '没有 i/u/v 声母行');
  for (const [letter, bound] of INITIAL_BOUNDS) {
    assert.equal(letter.length, 1);
    assert.equal(bound.length, 1);
  }
  const polyKeys = Object.keys(POLYPHONE_INITIALS);
  assert.ok(polyKeys.length >= 40 && polyKeys.length <= 60, `多音字表条数 ${polyKeys.length} 应在 40–60`);
  assert.equal(POLYPHONE_INITIALS['长'], 'cz');
  assert.equal(POLYPHONE_INITIALS['重'], 'cz');
  for (const [ch, vals] of Object.entries(POLYPHONE_INITIALS)) {
    assert.equal(ch.length, 1);
    assert.ok(vals.length >= 2, `${ch} 的变体应至少两个首字母`);
    assert.equal(new Set(vals.split('')).size, vals.length, `${ch} 的变体不应重复`);
  }
  assert.equal(typeof pinyinAvailable, 'boolean');
});

test('T1/T6 首字母基础：汉字、ASCII、全角与标点', () => {
  assert.equal(charInitials('破'), 'p');
  assert.equal(charInitials('防'), 'f');
  assert.equal(charInitials('A'), 'a');
  assert.equal(charInitials('7'), '7');
  assert.equal(charInitials('！'), '');
  assert.equal(charInitials('😀'), '');
  assert.equal(charInitials(' '), '');

  assert.deepEqual(initialsVariants('破防'), ['pf']);
  assert.deepEqual(initialsVariants('笑死我了'), ['xswl']);
  assert.deepEqual(initialsVariants('破防了！'), ['pfl']);
  assert.deepEqual(initialsVariants('ＰＦ'), ['pf'], '全角经 NFKC 转半角小写');
  assert.deepEqual(initialsVariants('xswl'), ['xswl'], 'ASCII 原样保留');
  assert.deepEqual(initialsVariants('！？ 😀'), [], '纯符号/空白/表情不产生首字母');
});

test('T5/T12 多音字变体逐字符展开 + cap 截断保留首组合', () => {
  const grown = initialsVariants('长大');
  assert.ok(grown.includes('cd'), '长=chang + 大=d');
  assert.ok(grown.includes('zd'), '长=zhang + 大=d');
  assert.equal(grown.length, 2);

  const only = initialsVariants('破防');
  assert.deepEqual(only, ['pf'], '不含多音字的词不被误扩');

  const first = charInitials('长').repeat(10);
  const many = initialsVariants('长'.repeat(10), 16);
  assert.ok(many.length <= 16, '乘积超过 cap 时必须截断');
  assert.equal(many.length, 16);
  assert.equal(many[0], first, '必须保留首组合');
  for (const v of many) assert.equal(v.length, 10);

  const smallCap = initialsVariants('长'.repeat(4), 3);
  assert.ok(smallCap.length <= 3);
  assert.equal(smallCap[0], charInitials('长').repeat(4));
});

test('T6 紧凑化：NFKC/小写/去空白与标点符号', () => {
  assert.equal(compactMemeText(' ＰＦ！'), 'pf');
  assert.equal(compactMemeText('破 防\t了。'), '破防了');
  assert.equal(compactMemeText('笑死我了😀！'), '笑死我了');
  assert.equal(compactMemeText('a-b_c d'), 'abcd');
  assert.equal(compactMemeText(null), '');
});

test('T8 有界编辑距离', () => {
  assert.equal(editDistance('xswl', 'xswll'), 1);
  assert.equal(editDistance('xswl', 'xswl'), 0);
  assert.equal(editDistance('', 'abc'), 3);
  assert.equal(editDistance('abc', ''), 3);
  assert.equal(editDistance('abc', 'xyz'), 3);
  assert.equal(editDistance('abc', 'abd'), 1);
  assert.ok(editDistance('abcdef', 'uvwxyz', 1) > 1, '超过 max 返回 max+1');
  assert.equal(editDistance('xswl', 'xswll', 1), 1);
});

test('T12/T22 可用性降级：不可用时退纯字面、不抛', () => {
  assert.deepEqual(initialsVariants('破防', 16, { available: false }), []);
  assert.equal(charInitials('破', { available: false }), '');
  assert.equal(scoreMemeMatch('pf', '破防', { mode: 'query', available: false }), null);
  assert.equal(scoreMemeMatch('xswll', 'xswl', { mode: 'query', available: false }), null);
  const literal = scoreMemeMatch('破防', '破防', { mode: 'query', available: false });
  assert.equal(literal.match, 'exact');
  assert.equal(literal.score, 102);
});

test('T3/T7/T10 字面层级与拉丁边界保持旧口径', () => {
  assert.deepEqual(scoreMemeMatch('破防', '破防', { mode: 'query' }), { score: 102, match: 'exact' });
  assert.deepEqual(scoreMemeMatch('有点破防了', '破防', { mode: 'message' }), { score: 42, match: 'contains' });
  assert.deepEqual(scoreMemeMatch('破防了', '破防', { mode: 'query' }), { score: 42, match: 'contains' });
  assert.deepEqual(scoreMemeMatch('破防', '有点破防', { mode: 'query' }), { score: 52, match: 'contains' });
  const long = '今天天气不错我们一起去吃火锅吧反正也没别的事情可做好无聊啊';
  assert.ok(long.length > 24);
  assert.deepEqual(scoreMemeMatch(long, '火锅', { mode: 'message' }), { score: 32, match: 'contains' });
  assert.equal(scoreMemeMatch(long, '破防', { mode: 'message' }), null);
  assert.equal(scoreMemeMatch('check your mail', 'ai', { mode: 'message' }), null);
  assert.equal(scoreMemeMatch('这个 ai 好强', 'ai', { mode: 'message' }).match, 'contains');
});

test('T1/T2 首字母层级：精确/包含与最小长度门槛', () => {
  const pf = scoreMemeMatch('pf', '破防', { mode: 'query' });
  assert.equal(pf.match, 'initials');
  assert.equal(pf.score, 28);

  const xsw = scoreMemeMatch('xsw', '笑死我了', { mode: 'query' });
  assert.equal(xsw.match, 'initials-contains');
  assert.equal(xsw.score, 25);

  const inner = scoreMemeMatch('笑死我啦吧啊', '笑死我了', { mode: 'query' });
  assert.equal(inner.match, 'initials-contains', '中文查询首字母串包含 key 变体');
  assert.equal(inner.score, 22);

  assert.equal(scoreMemeMatch('xs', '笑死我了', { mode: 'query' }), null, '2 位不参与包含');
  assert.equal(scoreMemeMatch('x', '笑死我了', { mode: 'query' }), null, '单字不命中');
  assert.equal(scoreMemeMatch('s', '笑死我了', { mode: 'query' }), null);
});

test('字面永远压过拼音：新层分值 <30，长句字面 ≥30+len', () => {
  const cases = [
    scoreMemeMatch('pf', '破防', { mode: 'query' }),
    scoreMemeMatch('xsw', '笑死我了', { mode: 'query' }),
    scoreMemeMatch('xswll', 'xswl', { mode: 'query' }),
    scoreMemeMatch('p'.repeat(10), '破'.repeat(10), { mode: 'query' }),
  ];
  for (const hit of cases) {
    assert.ok(hit, '夹具应命中');
    assert.ok(hit.score < 30, `${hit.match} 分值 ${hit.score} 应 <30`);
    assert.ok(['initials', 'initials-contains', 'fuzzy'].includes(hit.match));
  }
  const literalLong = scoreMemeMatch('今天天气不错我们一起去吃火锅吧反正也没别的事情可做好无聊啊', '火锅', { mode: 'message' });
  assert.ok(literalLong.score >= 30 + 2);
  assert.ok(literalLong.score > cases[0].score);
});

test('T4/T5 多音字评分 + 中文无字面兜底 + 不做全拼', () => {
  assert.equal(scoreMemeMatch('cd', '长大', { mode: 'query' }).match, 'initials');
  assert.equal(scoreMemeMatch('zd', '长大', { mode: 'query' }).match, 'initials');
  const homophone = scoreMemeMatch('破房', '破防', { mode: 'query' });
  assert.equal(homophone.match, 'initials');
  assert.equal(homophone.score, 28);
  assert.equal(scoreMemeMatch('pofang', '破防', { mode: 'query' }), null, '不做全拼');
  assert.equal(scoreMemeMatch('changda', '长大', { mode: 'query' }), null);
});

test('T8 ASCII 有限模糊：长度 ≥4 且编辑距离 ≤1', () => {
  const f = scoreMemeMatch('xswll', 'xswl', { mode: 'query' });
  assert.equal(f.match, 'fuzzy');
  assert.ok(f.score >= 12 && f.score < 18);
  assert.equal(scoreMemeMatch('xswlll', 'xswl', { mode: 'query' }), null, '编辑距离 2 不命中');
  assert.equal(scoreMemeMatch('xswl', 'xswl', { mode: 'query' }).match, 'exact');
  assert.equal(scoreMemeMatch('pff', '破防', { mode: 'query' }), null, '长度 3 不做模糊');
  assert.equal(scoreMemeMatch('paf', '破防', { mode: 'query' }), null);
  const zero = scoreMemeMatch('pf', 'pf', { mode: 'query' });
  assert.equal(zero.match, 'exact');
  const near = scoreMemeMatch('abcd', 'abcde', { mode: 'query' });
  assert.equal(near.match, 'fuzzy');
});

test('T9 message 模式只吃拉丁 token，不拿整句汉字首字母硬配', () => {
  const hit = scoreMemeMatch('今天又是 xswl 的一天', '笑死我了', { mode: 'message' });
  assert.equal(hit.match, 'initials');
  assert.ok(hit.score < 30);
  assert.equal(scoreMemeMatch('今天看见一只小狗', '笑死我了', { mode: 'message' }), null);
  assert.equal(scoreMemeMatch('今天看见一只小狗', '小狗', { mode: 'message' }).match, 'contains');
});

test('message token 提取有界：2–24 位、去重、最多 32 个', () => {
  const longToken = 'a'.repeat(25);
  const q = prepareMemeQuery(`${longToken} ab ab ${Array.from({ length: 40 }, (_, i) => `t${i}`).join(' ')}`, { mode: 'message' });
  assert.equal(q.tokens.includes(longToken), false, '超过 24 位不抽取');
  assert.equal(q.tokens.length, 32, '最多 32 个 token');
  assert.equal(q.tokens.filter((t) => t === 'ab').length, 1, '重复 token 去重');
  const one = prepareMemeQuery('破防', { mode: 'message' });
  assert.deepEqual(one.tokens, []);
  const query = prepareMemeQuery('破房！', { mode: 'query' });
  assert.deepEqual(query.queryInitials, ['pf']);
  const ascii = prepareMemeQuery('ＰＦ！', { mode: 'query' });
  assert.deepEqual(ascii.queryInitials, ['pf']);
});
