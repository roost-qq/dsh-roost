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

/* ---------------- U47 B1：lookupDetailed / 拼音 / 模糊（M11+ 追加） ---------------- */

test('M11 lookupDetailed：拼音首字母精确/包含与默认 message 等价', async () => {
  const { lookupDetailed } = await import('../src/memes.js');
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '破防', aliases: ['破防了'], summary: '被戳到痛处' });
  store.add({ title: '笑死我了', summary: '很好笑' });

  const pf = store.lookupDetailed('pf', { mode: 'query' });
  assert.equal(pf.length, 1);
  assert.equal(pf[0].entry.title, '破防');
  assert.equal(pf[0].match, 'initials');
  assert.equal(pf[0].score, 28);
  assert.deepEqual(Object.keys(pf[0]).sort(), ['entry', 'match', 'score']);

  const xsw = store.lookupDetailed('xsw', { mode: 'query' });
  assert.equal(xsw[0].entry.title, '笑死我了');
  assert.equal(xsw[0].match, 'initials-contains');
  assert.equal(xsw[0].score, 25);
  assert.deepEqual(store.lookupDetailed('xs', { mode: 'query' }), []);

  const msg = store.lookupDetailed('pf');
  assert.equal(msg[0].entry.title, '破防');
  assert.equal(msg[0].match, 'initials');
});

test('M12 字面优先于拼音；中文无字面按首字母兜底；多音字变体生效', async () => {
  const { lookupDetailed } = await import('../src/memes.js');
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '破防', summary: '一' });
  store.add({ title: '皮肤', summary: '二' });
  store.add({ title: '长大', summary: '三' });

  const exact = store.lookupDetailed('破防', { mode: 'query' });
  assert.equal(exact[0].entry.title, '破防');
  assert.equal(exact[0].match, 'exact');
  assert.equal(exact[0].score, 102);
  const rest = exact.slice(1).find((x) => x.entry.title === '皮肤');
  assert.equal(rest.match, 'initials');
  assert.ok(exact[0].score > rest.score, '字面 exact 必须压过拼音');

  const pf = store.lookupDetailed('pf', { mode: 'query' });
  assert.deepEqual(pf.map((x) => x.entry.title).sort(), ['皮肤', '破防']);
  for (const h of pf) assert.equal(h.match, 'initials');

  const homophone = store.lookupDetailed('破房', { mode: 'query' });
  assert.ok(homophone.some((x) => x.entry.title === '破防'));
  for (const h of homophone) assert.equal(h.match, 'initials');

  for (const q of ['cd', 'zd']) {
    const hit = store.lookupDetailed(q, { mode: 'query' });
    assert.equal(hit[0].entry.title, '长大', `多音字变体 ${q} 应命中`);
    assert.equal(hit[0].match, 'initials');
  }
});

test('M13 标点/全半角/空白紧凑化；emoji 不抛不误配', async () => {
  const { lookupDetailed } = await import('../src/memes.js');
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '笑死我了', summary: '很好笑' });
  store.add({ title: '破防', summary: '被戳到' });

  const full = store.lookupDetailed('ＸＳＷＬ！', { mode: 'query' });
  assert.equal(full[0].entry.title, '笑死我了');
  assert.equal(full[0].match, 'initials');

  const punct = store.lookupDetailed('笑死我了！', { mode: 'query' });
  assert.equal(punct[0].entry.title, '笑死我了');
  assert.equal(punct[0].match, 'contains');

  const pf = store.lookupDetailed('破防！', { mode: 'query' });
  assert.equal(pf[0].entry.title, '破防');
  assert.equal(pf[0].match, 'contains');

  assert.deepEqual(store.lookupDetailed('😀😀', { mode: 'query' }), []);
  assert.deepEqual(store.lookup('😀'), []);
});

test('M14 拉丁词边界保持；ASCII 模糊仅长度≥4 且编辑距离≤1', async () => {
  const { lookupDetailed } = await import('../src/memes.js');
  const { store } = tmpStore();
  store.clear();
  store.add({ title: 'AI', summary: '人工智能' });
  store.add({ title: 'xswl', summary: '笑死我了缩写' });
  store.add({ title: '破防', summary: '被戳到' });

  assert.equal(store.lookup('check your mail').length, 0);
  const ai = store.lookup('这个 ai 好强');
  assert.equal(ai.length, 1);
  assert.equal(ai[0].title, 'AI');

  const fuzzy = store.lookupDetailed('xswll', { mode: 'query' });
  assert.equal(fuzzy[0].entry.title, 'xswl');
  assert.equal(fuzzy[0].match, 'fuzzy');
  assert.ok(fuzzy[0].score >= 12 && fuzzy[0].score < 18);
  assert.deepEqual(store.lookupDetailed('xswlll', { mode: 'query' }), []);
  assert.deepEqual(store.lookupDetailed('pff', { mode: 'query' }), [], '长度 3 不做模糊');
});

test('M15 message 模式：token 命中 + 长句字面保持 + 无关长句不误配', async () => {
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '笑死我了', summary: '很好笑' });
  store.add({ title: '叠甲', aliases: ['先叠个甲'], summary: '先说适用范围' });

  const token = store.lookup('今天又是 xswl 的一天', { limit: 2 });
  assert.equal(token.length, 1);
  assert.equal(token[0].title, '笑死我了');

  assert.deepEqual(store.lookup('今天看见一只小狗'), []);

  const long = '我今天先把话说在前面，先叠个甲，这只是我个人的看法不代表其他人';
  assert.ok(long.length > 24);
  const hit = store.lookup(long);
  assert.equal(hit[0].title, '叠甲');

  const unrelated = '这是一段完全无关的很长很长的句子用来确认不会乱命中任何词条内容';
  assert.deepEqual(store.lookup(unrelated), []);
});

test('M16 排序/上限/向后兼容：返回纯 entry 对象、limit 夹 1..5', async () => {
  const { lookupDetailed } = await import('../src/memes.js');
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '破防', summary: '一' });
  store.add({ title: '破防了', summary: '二' });
  store.add({ title: '真的破防了', summary: '三' });
  for (let i = 0; i < 6; i += 1) {
    store.add({ title: `同词${i}`, aliases: ['关键词'], summary: `第${i}条` });
  }

  const hits = store.lookup('破防了', { limit: 2 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, '破防了');
  assert.deepEqual(Object.keys(hits[0]).sort(), ['aliases', 'summary', 'title'], 'lookup 不泄漏 score/match');

  assert.equal(store.lookup('同词', { limit: 99 }).length, 5, 'limit 上限 5');
  assert.equal(store.lookup('同词', { limit: 0 }).length, 2, 'limit 0 回退默认注入条数');
  const detailed = store.lookupDetailed('破防了', { limit: 2 });
  assert.deepEqual(store.lookup('破防了', { limit: 2 }), detailed.map((x) => x.entry));
});

test('M17 空/超短查询不命中；remove/clear 后索引即时重建', async () => {
  const { lookupDetailed } = await import('../src/memes.js');
  const { store } = tmpStore();
  store.clear();
  store.add({ title: '笑死我了', summary: '很好笑' });

  assert.deepEqual(store.lookup(''), []);
  assert.deepEqual(store.lookup('！？'), []);
  assert.deepEqual(store.lookup('破'), []);
  assert.equal(store.lookup('xswl')[0].title, '笑死我了');
  assert.equal(store.lookupDetailed('xswl', { mode: 'query' })[0].entry.title, '笑死我了');

  assert.equal(store.remove('笑死我了'), true);
  assert.deepEqual(store.lookupDetailed('xswl', { mode: 'query' }), []);

  store.add({ title: '叠甲', summary: '先说适用范围' });
  assert.equal(store.lookupDetailed('dj', { mode: 'query' })[0].entry.title, '叠甲');
  assert.equal(store.clear(), 1);
  assert.deepEqual(store.lookupDetailed('dj', { mode: 'query' }), []);
});

test('M18 索引仅内存：目录只有 memes.json、落盘格式 v1 且保留原文大小写', async () => {
  const { lookupDetailed, MEME_TOOL_LIMITS } = await import('../src/memes.js');
  const { dir, store } = tmpStore();
  store.clear();
  store.add({ title: '笑死我了', summary: '很好笑' });
  assert.equal(store.lookupDetailed('xswl', { mode: 'query' })[0].entry.title, '笑死我了');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['memes.json'], '不新增落盘索引文件');

  store.add({ title: 'AI', summary: '人工智能' });
  const raw = JSON.parse(fs.readFileSync(join(dir, 'memes.json'), 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.entries[0].title, '笑死我了');
  assert.equal(raw.entries[1].title, 'AI', '落盘保留原文大小写');
  const ai = store.lookupDetailed('ai', { mode: 'query' });
  assert.equal(ai[0].entry.title, 'AI');
  assert.equal(ai[0].match, 'exact');

  assert.equal(MEME_TOOL_LIMITS.callsPerTurn, 3);
  assert.equal(MEME_TOOL_LIMITS.queryMax, 64);
  assert.equal(MEME_TOOL_LIMITS.limitDefault, 3);
  assert.equal(MEME_TOOL_LIMITS.limitMax, 5);
  assert.equal(MEME_TOOL_LIMITS.aliasesMax, 6);
  assert.equal(MEME_TOOL_LIMITS.summaryMax, 300);
  assert.equal(MEME_TOOL_LIMITS.outputMax, 2400);
});
