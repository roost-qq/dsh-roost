import { test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveTargets, describeMembers } from '../src/member-resolve.js';

/**
 * 目标解析只有一个职责：把「张三 / @张三 / openid」落到一个确定的 openid。
 *
 * 重点全在**不猜**上——禁言错人不会报错，只会安静地禁错，所以
 * 「像但不等于」「两个人同时对上」都必须回给调用方，不许替人挑。
 */

const POOL = [
  { openid: 'EC58D8A1', name: '唐三' },
  { openid: 'EC58D8A2', name: '小舞' },
  { openid: 'EC58D8A3', name: '张三' },
  { openid: 'EC58D8A4', name: '张三丰' },
];

test('openid 精确命中：唯一没有歧义的一路', () => {
  const r = resolveTargets({ text: 'EC58D8A2', members: POOL });
  assert.equal(r.ok, true);
  assert.equal(r.hits[0].name, '小舞');
});

test('昵称完全一致优先于包含匹配（不会先命中「张三丰」）', () => {
  const r = resolveTargets({ text: '张三', members: POOL });
  assert.equal(r.ok, true);
  assert.equal(r.hits[0].openid, 'EC58D8A3');
});

test('带 @ 或全角 @ 都能解析', () => {
  assert.equal(resolveTargets({ text: '@小舞', members: POOL }).hits[0].openid, 'EC58D8A2');
  assert.equal(resolveTargets({ text: '＠小舞', members: POOL }).hits[0].openid, 'EC58D8A2');
});

test('包含匹配只有一个命中时算解析成功', () => {
  const r = resolveTargets({ text: '三丰', members: POOL });
  assert.equal(r.ok, true);
  assert.equal(r.hits[0].openid, 'EC58D8A4');
});

test('包含匹配命中多人：ambiguous + 候选清单，不替人挑', () => {
  const r = resolveTargets({ text: '张', members: POOL });
  assert.equal(r.ok, false);
  assert.equal(r.ambiguous, true);
  assert.deepEqual(r.candidates.map((m) => m.name), ['张三', '张三丰']);
  assert.deepEqual(r.hits, [], '有歧义时不能顺手给一个「最像的」');
  assert.match(r.message, /2 个人/);
});

test('重名（昵称完全一致但有两个人）：同样算歧义', () => {
  const dup = [
    { openid: 'A1', name: '小明' },
    { openid: 'A2', name: ' 小明 ' },
  ];
  const r = resolveTargets({ text: '小明', members: dup });
  assert.equal(r.ambiguous, true);
  assert.equal(r.candidates.length, 2);
});

test('找不到 / 空输入 / 空名单：各有各的 reason，不抛错', () => {
  assert.equal(resolveTargets({ text: '李四', members: POOL }).reason, 'not_found');
  assert.equal(resolveTargets({ text: '   ', members: POOL }).reason, 'empty');
  assert.equal(resolveTargets({ text: '张三', members: [] }).reason, 'not_found');
  assert.equal(resolveTargets({}).reason, 'empty');
});

test('候选数量受 limit 约束，名单里的空 openid 会被剔掉', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ openid: `A${i}`, name: `张三${i}` }));
  many.push({ openid: '', name: '张三空' });
  const r = resolveTargets({ text: '张三', members: many, limit: 3 });
  assert.equal(r.ambiguous, true);
  assert.equal(r.candidates.length, 3);
  assert.ok(r.candidates.every((m) => m.openid));
});

test('describeMembers：群里只给昵称与序号，私聊才带 openid', () => {
  const inGroup = describeMembers([{ openid: 'A1', name: '唐三' }]);
  assert.deepEqual(inGroup, [{ index: 1, name: '唐三' }]);
  const inDm = describeMembers([{ openid: 'A1', name: '唐三' }], { withOpenid: true });
  assert.deepEqual(inDm, [{ index: 1, name: '唐三', openid: 'A1' }]);
});
