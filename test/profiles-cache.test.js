// profiles.ts 的写入即失效缓存 + alias/addAutoTag/sources（158 §7 / B1）。
//
// 现有 profiles.test.js 的固定日历日冻结断言保留；这里用注入时钟（今日=缓存 day）
// 验证真实运行路径上「写入后下一次 text() 立即刷新」。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createProfiles, dayKey, PERSON_TAGS_MAX } from '../src/profiles.js';

const FIXED = new Date(2026, 11, 19, 10, 0, 0).getTime();
const DAY = dayKey(FIXED);
const NEXT = dayKey(FIXED + 86_400_000);

function fresh(t, now = () => FIXED) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-prof-cache-'));
  const file = join(dir, 'profiles.json');
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return { file, dir, p: createProfiles({ file, now }) };
}

test('text() 同日重复读命中缓存：返回同一串且不写盘', (t) => {
  const { file, p } = fresh(t);
  p.note({ who: '小明', openid: 'u1', impression: '说话直', tips: '先给结论' });
  const bytes = readFileSync(file, 'utf8');
  const a = p.text({ enabled: true, day: DAY });
  const b = p.text({ enabled: true, day: DAY });
  assert.equal(a, b);
  assert.match(a, /小明/);
  assert.equal(readFileSync(file, 'utf8'), bytes, '读注入块不写盘');
});

test('写入即失效：note() 后同一日历日下一次 text() 立刻包含新字段', (t) => {
  const { p } = fresh(t);
  p.note({ who: '小明', openid: 'u1', impression: '爱聊游戏' });
  const before = p.text({ enabled: true, day: DAY });
  assert.match(before, /爱聊游戏/);
  assert.ok(!before.includes('说话很快'));

  p.note({ who: '小明', openid: 'u1', impression: '爱聊游戏', style: '说话很快' });
  const after = p.text({ enabled: true, day: DAY });
  assert.match(after, /说话很快/, '写入后缓存必须失效，不等跨天');
  assert.match(after, /爱聊游戏/);

  // 下一次重复读仍稳定
  assert.equal(p.text({ enabled: true, day: DAY }), after);
  // 跨日重算仍包含
  assert.match(p.text({ enabled: true, day: NEXT }), /说话很快/);
});

test('缓存 key 含 limit：limit=1 与 limit=6 同日不串结果', (t) => {
  const { p } = fresh(t);
  p.note({ who: '小明', openid: 'u1', impression: '甲的印象' });
  p.note({ who: '小红', openid: 'u2', impression: '乙的印象' });
  const one = p.text({ enabled: true, day: DAY, limit: 1 });
  const six = p.text({ enabled: true, day: DAY, limit: 6 });
  assert.match(one, /乙的印象/);
  assert.ok(!one.includes('甲'), 'limit=1 只给最新一个人');
  assert.match(six, /甲的印象/);
  assert.match(six, /乙的印象/);
  assert.equal(p.text({ enabled: true, day: DAY, limit: 1 }), one, '切回 limit=1 不串成 6 条');
});

test('edit/forget/setNoMemory/clearDislikes/setAddress/clear 写入后立即生效', (t) => {
  const { p } = fresh(t);
  p.note({ who: '小明', openid: 'u1', impression: '旧印象', dislikes: '别催' });
  p.note({ who: '小红', openid: 'u2', impression: '小红印象' });
  assert.match(p.text({ enabled: true, day: DAY }), /旧印象/);

  assert.equal(p.edit('u1', { impression: '新印象' }).ok, true);
  assert.match(p.text({ enabled: true, day: DAY }), /新印象/);

  assert.equal(p.clearDislikes('u1'), true);
  assert.ok(!p.text({ enabled: true, day: DAY }).includes('别催'));

  assert.equal(p.setAddress('u1', '明明').ok, true);
  assert.match(p.addressText({ chatId: 'g1' }), /叫他「明明」/);

  assert.equal(p.setNoMemory('u1', true), true);
  const noU1 = p.text({ enabled: true, day: DAY });
  assert.ok(!noU1.includes('u1') && !noU1.includes('新印象'));
  assert.match(noU1, /小红印象/);

  p.clear();
  assert.equal(p.text({ enabled: true, day: DAY }), '');
});

test('note alias：仅当无全局 alias / addresses["*"] 且未手填锁定时填', (t) => {
  const { p } = fresh(t);
  p.note({ who: '小明', openid: 'u1', impression: '爱打球', alias: '明明' });
  assert.equal(p.recent(1)[0].alias, '明明', '新档案无既有称呼 → 写入');

  // 已有全局 alias：不能被模型冲掉
  p.note({ who: '小明', openid: 'u1', impression: '爱打球', alias: '别的称呼' });
  assert.equal(p.recent(1)[0].alias, '明明');

  // 已有全局 addresses['*']：不写 alias
  p.setAddress('u1', '主人叫法');
  p.note({ who: '小明', openid: 'u1', impression: '爱打球', alias: '再换一个' });
  assert.equal(p.recent(1)[0].alias, '明明', '旧 alias 字段保留但不覆盖主人称呼');
  assert.equal(p.recent(1)[0].addresses['*'], '主人叫法');

  // 主人手填锁定 alias
  const { p: p2 } = fresh(t);
  p2.note({ who: '小红', openid: 'u2', impression: '爱笑', alias: '小笑' });
  p2.edit('u2', { alias: '手填称呼' });
  p2.note({ who: '小红', openid: 'u2', impression: '爱笑', alias: '模型称呼' });
  assert.equal(p2.recent(1)[0].alias, '手填称呼', 'ownerFields 锁定的 alias 不被覆盖');

  // 只有本场景 addresses（无全局）不挡 alias
  const { p: p3 } = fresh(t);
  p3.note({ who: '小刚', openid: 'u3', impression: '靠谱' });
  p3.setAddress('u3', '刚哥', { scope: 'g1' });
  p3.note({ who: '小刚', openid: 'u3', impression: '靠谱', alias: '小刚' });
  assert.equal(p3.recent(1)[0].alias, '小刚', '仅场景称呼不算全局称呼');
});

test('note sources：最多 6 条 additive、不注入、遗忘时清除', (t) => {
  const { p } = fresh(t);
  const mk = (i) => ({ day: DAY, journalId: `j${i}`, at: FIXED - i * 1000, fields: ['style'], quote: `原话${i}` });
  p.note({ who: '小明', openid: 'u1', impression: '爱打球', style: '直接', sources: [mk(1), mk(2)] });
  let row = p.recent(1)[0];
  assert.equal(row.sources.length, 2);
  assert.equal(row.sources[0].journalId, 'j1');
  // 重复来源去重
  p.note({ who: '小明', openid: 'u1', style: '直接', sources: [mk(1)] });
  row = p.recent(1)[0];
  assert.equal(row.sources.length, 2, '重复来源不重复记');
  // 上限 6：保留最近 6 条
  p.note({ who: '小明', openid: 'u1', style: '直接', sources: [mk(3), mk(4), mk(5), mk(6), mk(7), mk(8)] });
  row = p.recent(1)[0];
  assert.equal(row.sources.length, 6);
  assert.equal(row.sources.at(-1).journalId, 'j8');
  // 不注入
  const txt = p.text({ enabled: true, day: DAY });
  assert.ok(!txt.includes('原话8') && !txt.includes('j8'), '来源引用不进提示词');
  // 无效 source 被忽略
  p.note({ who: '小红', openid: 'u2', impression: '爱笑', sources: [{ bad: 1 }, null, 'x'] });
  assert.equal(p.recent(1).find((r) => r.key === 'u2').sources, undefined);
  // 不再记住时一起清掉
  p.setNoMemory('u1', true);
  assert.equal(p.recent(10).find((r) => r.key === 'u1').sources, undefined);
});

test('addAutoTag：尊重 owner 锁定、喜/恶互斥、上限 8、主人不可讨厌、不建新档案', (t) => {
  const { p } = fresh(t);
  assert.equal(p.addAutoTag('nobody', '喜欢').ok, false, '没有档案不新建');

  p.note({ who: '小明', openid: 'u1', impression: '爱打球' });
  let r = p.addAutoTag('u1', '喜欢');
  assert.equal(r.ok, true);
  assert.deepEqual(r.tags, ['喜欢']);
  assert.equal(p.recent(1)[0].tagsBy, 'auto');

  // 不喜欢 → 互斥替换掉「喜欢」
  r = p.addAutoTag('u1', '讨厌');
  assert.equal(r.ok, true);
  assert.deepEqual(r.tags, ['讨厌']);
  r = p.addAutoTag('u1', '喜欢');
  assert.deepEqual(r.tags, ['喜欢']);

  // 重复打同一个标签：幂等成功且不写乱
  r = p.addAutoTag('u1', '喜欢');
  assert.equal(r.ok, true);
  assert.deepEqual(r.tags, ['喜欢']);

  // 普通标签直到上限 8
  for (let i = 0; i < 7; i += 1) {
    r = p.addAutoTag('u1', `标签${i}`);
    assert.equal(r.ok, true, r.message);
  }
  assert.equal(p.recent(1)[0].tags.length, PERSON_TAGS_MAX);
  r = p.addAutoTag('u1', '第九个');
  assert.equal(r.ok, false);
  assert.match(r.message, /最多 8/);
  // 已有标签重提仍可（不受上限误伤）
  assert.equal(p.addAutoTag('u1', '标签0').ok, true);

  // owner 手填标签后自动路径不能再改
  p.edit('u1', { tags: ['同事'] });
  r = p.addAutoTag('u1', '喜欢');
  assert.equal(r.ok, false);
  assert.match(r.message, /主人手填/);
  assert.deepEqual(p.recent(1)[0].tags, ['同事']);

  // 主人不能被自动打「讨厌」
  p.note({ who: '主人', openid: 'owner1', impression: '很好相处' });
  r = p.addAutoTag('owner1', '讨厌', { isOwner: true });
  assert.equal(r.ok, false);
  assert.match(r.message, /不能讨厌主人/);
  assert.equal(p.recent(1)[0].tags, undefined);

  // 标签超长 / 空
  assert.equal(p.addAutoTag('u1', '').ok, false);
  assert.equal(p.addAutoTag('u1', '超过八个字长度限制的').ok, false);

  // 不再记住的人不能打标
  p.setNoMemory('u1', true);
  assert.equal(p.addAutoTag('u1', '喜欢').ok, false);
});
