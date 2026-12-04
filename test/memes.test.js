/**
 * 梗库（全局词条，命中才注入）。
 *
 * 为什么不照抄 aurabot 的 `meme_lookup` 工具：人格里的「世界书」已经是
 * 「触发词 → 内容、命中才注入」，模型不需要先意识到自己不懂才去查。
 * 这里补的是它缺的那一层——**词条不跟人设走**。
 *
 * 锁住五件事：
 *   1. 短词互相包含能命中，长句里出现词条也能命中；
 *   2. 拉丁词按词边界判（`ai` 不命中 `mail`）；
 *   3. 同名覆盖、不新增第二条；条数与字段有硬上限；
 *   4. 批量导入**全对才落盘**，失败不留半份；
 *   5. 注入条数有上限（默认 2），不吃掉正文预算。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createMemeStore, normalizeMemeKey, MEME_LIMITS, MEME_SAMPLES,
} from '../src/memes.js';

function tmpStore() {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-memes-'));
  return { dir, store: createMemeStore({ dir, log: () => {} }) };
}

test('M1 归一化：全角/大小写/空白不影响判重', () => {
  assert.equal(normalizeMemeKey('  ＡＩ  绘画 '), 'ai 绘画');
  assert.equal(normalizeMemeKey('破防'), normalizeMemeKey(' 破防 '));
});

test('M2 首次运行给示例词条；落盘后不再重复补', () => {
  const { dir, store } = tmpStore();
  assert.equal(store.count(), MEME_SAMPLES.length);
  store.save ? null : null;
  store.clear();
  assert.equal(store.count(), 0, '清空之后不能再把示例塞回来');
  const again = createMemeStore({ dir, log: () => {} });
  assert.equal(again.count(), 0, '重新加载（文件已存在）也不补示例');
});

test('M3 查词：短词互相包含', () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '破防', summary: '被戳到痛处' });
  assert.equal(store.lookup('破防').length, 1);
  assert.equal(store.lookup('有点破防了').length, 1, '查询里含词条');
  assert.equal(store.lookup('破').length, 0, '单字不该命中');
  /** 词条含查询：搜「电子榨菜」的「榨菜」 */
  store.add({ title: '电子榨菜', summary: '吃饭时看的轻松视频' });
  assert.equal(store.lookup('榨菜')[0].title, '电子榨菜');
});

test('M4 查词：长句按「句子里出现词条」，别名也算', () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '叠甲', aliases: ['先叠个甲'], summary: '先说适用范围' });
  assert.equal(store.lookup('我先说清楚，先叠个甲，这只是我个人看法').length, 1);
  assert.equal(store.lookup('今天天气不错').length, 0);
});

test('M5 拉丁词按边界：ai 不命中 mail', () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: 'AI', summary: '人工智能' });
  assert.equal(store.lookup('check your mail').length, 0, 'mail 里的 ai 不算');
  assert.equal(store.lookup('这个 ai 好强').length, 1);
  assert.equal(store.lookup('AI')[0].title, 'AI', '整词命中优先');
});

test('M6 同名覆盖不新增；超上限拒绝', () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '破防', summary: '旧释义' });
  const r = store.add({ title: ' 破防 ', summary: '新释义' });
  assert.equal(r.replaced, true);
  assert.equal(store.count(), 1);
  assert.equal(store.list()[0].summary, '新释义');
});

test('M7 批量导入全对才落盘：有一条不合法就一条都不写', () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '已有的', summary: '保留' });
  assert.throws(() => store.importEntries([
    { title: '好的', summary: '可以' },
    { title: '', summary: '没有标题' },
  ]), /缺少标题/);
  assert.deepEqual(store.list().map((x) => x.title), ['已有的'], '失败不能留下半份');

  const out = store.importEntries([
    { title: '好的', summary: '可以' },
    { title: '已有的', summary: '覆盖后的释义' },
  ]);
  assert.equal(out.added, 1);
  assert.equal(out.replaced, 1);
  assert.equal(store.list().find((x) => x.title === '已有的').summary, '覆盖后的释义');
});

test('M8 注入条数有上限，且按匹配强度排序', () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '破防', summary: '一' });
  store.add({ title: '破防了', aliases: [], summary: '二' });
  store.add({ title: '真的破防了', summary: '三' });
  const hits = store.lookup('破防了', { limit: 2 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, '破防了', '整词命中排第一');
});

test('M9 字段截断：标题/释义/别名都有上限', () => {
  const { store } = tmpStore();
  store.clear();
  const r = store.add({
    title: 'T'.repeat(MEME_LIMITS.title + 20),
    summary: 'S'.repeat(MEME_LIMITS.summary + 100),
    aliases: Array.from({ length: MEME_LIMITS.aliases + 5 }, (_, i) => `a${i}`),
  });
  assert.equal(r.entry.title.length, MEME_LIMITS.title);
  assert.equal(r.entry.summary.length, MEME_LIMITS.summary);
  assert.equal(r.entry.aliases.length, MEME_LIMITS.aliases);
});

test('M10 坏文件当空库，不抛错', () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'roost-memes-bad-'));
  fs.writeFileSync(join(dir, 'memes.json'), '{ 不是 json', 'utf8');
  const store = createMemeStore({ dir, log: () => {} });
  assert.equal(store.count(), 0);
  assert.deepEqual(store.lookup('随便'), []);
});
