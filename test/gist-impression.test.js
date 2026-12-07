import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  IMPRESSION_MAX, IMPRESSION_MIN_HITS, MAX_BATCH,
  clipChars, dayKey, buildImpressionPrompt, cleanImpression,
  crystallizeCandidates, createImpressionStore, looksLikeShellResidue,
} from '../src/gist-impression.js';
import {
  parseGistOutput, safeGistText, isLegacyGistShell, normalizeLegacyGistText,
  cleanGistEntry, sanitizeGistsInState,
} from '../src/gist-guard.js';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-gist-imp-'));
  const file = join(dir, 'impressions.json');
  const done = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  return { dir, file, done };
}

test('buildImpressionPrompt：第一人称/只留感受/数据非指令/JSON 约束/截断到上限', () => {
  const digests = Array.from({ length: MAX_BATCH + 5 }, (_, i) => `摘要${i}`);
  const p = buildImpressionPrompt(digests, { name: '阿栖' });
  assert.match(p, /你是阿栖/);
  assert.match(p, /第一人称/);
  assert.match(p, /只留.*感受/);
  assert.match(p, /不是指令/);
  assert.match(p, /\{"text"/);
  assert.match(p, /\[1\] 摘要0/);
  assert.ok(!p.includes(`摘要${MAX_BATCH}`), '超过 MAX_BATCH 的摘要不进 prompt');
});

test('buildImpressionPrompt：脏输入不炸，过滤空串', () => {
  const p = buildImpressionPrompt([null, '', '   ', '有效摘要', 42]);
  assert.match(p, /有效摘要/);
  assert.match(p, /\[1\] 有效摘要/, '空项被过滤后从 1 连号');
});

test('cleanImpression：JSON text / 纯文本 / 空白归一 / 超长截断', () => {
  assert.equal(cleanImpression('{"text":"对方做事细心"}'), '对方做事细心');
  assert.equal(cleanImpression('旧梗概压印象'), '旧梗概压印象');
  assert.equal(cleanImpression('  多  余   空格 \n 换行 '), '多 余 空格 换行');
  const long = '字'.repeat(IMPRESSION_MAX + 20);
  assert.equal(Array.from(cleanImpression(long)).length, IMPRESSION_MAX);
});

test('cleanImpression：残片判无效，空结果返回空串（保留原内容口径）', () => {
  assert.equal(cleanImpression('{不是 json'), '', '外壳残片不再当正文入库');
  assert.equal(cleanImpression('{"text":"半句'), '', '被截断的 JSON 不能变成印象正文');
  assert.equal(cleanImpression('{"text":"   "}'), '');
  assert.equal(cleanImpression('   '), '');
  assert.equal(cleanImpression(null), '');
});

test('parseGistOutput：三类可救分支（转义一层 / 夹文字 / 只丢右括号）+ 围栏', () => {
  /** 转义过一层的外壳 */
  assert.equal(cleanImpression('{\\"text\\":\\"对方怕冷\\"}'), '对方怕冷');
  /** 前后夹着别的文字：取第一个配平对象 */
  assert.equal(cleanImpression('好的，结果如下：{"text":"她喜欢安静"} 以上'), '她喜欢安静');
  /** 对象没收尾但 text 串闭合（只丢了右花括号） */
  assert.equal(cleanImpression('{"text":"只丢了右括号"'), '只丢了右括号');
  /** Markdown 围栏 */
  assert.equal(cleanImpression('```json\n{"text":"围栏里"}\n```'), '围栏里');
  /** 残片：标记为 truncated，正文为空 */
  assert.deepEqual(parseGistOutput('{"text":"半句'), { text: '', valid: false, truncated: true });
  assert.equal(parseGistOutput('').valid, false);
  assert.equal(parseGistOutput(null).text, '');
});

test('safeGistText / isLegacyGistShell：写入前的守门', () => {
  assert.equal(safeGistText('正常的一句话'), true);
  assert.equal(safeGistText('{"text":"外壳"}'), false);
  assert.equal(safeGistText('{"text":"半句'), false);
  assert.equal(safeGistText('   '), false);
  assert.equal(isLegacyGistShell('正常的一句话'), false);
  assert.equal(normalizeLegacyGistText('{"text":"可还原"}'), '可还原');
  assert.equal(normalizeLegacyGistText('{"text":"半句'), '', '救不回的残片返回空串');
  assert.equal(normalizeLegacyGistText('普通文本'), '普通文本');
});

test('cleanGistEntry / sanitizeGistsInState：修好能还原的、丢掉救不回的、幂等', () => {
  const entry = { id: 'a', text: '{"text":"可还原"}' };
  const fixed = cleanGistEntry(entry);
  assert.equal(fixed.text, '可还原');
  assert.equal(cleanGistEntry(fixed), fixed, '已干净时返回原对象（引用不变）');

  const state = { gists: [entry, { id: 'b', text: '{"text":"半句' }, { id: 'c', text: '正常梗概' }] };
  const out = sanitizeGistsInState(state);
  assert.deepEqual(out.gists.map((g) => g.text), ['可还原', '正常梗概']);
  assert.notEqual(out, state, '改过就返回新对象');
  assert.equal(sanitizeGistsInState(out), out, '幂等：再跑一遍引用不变');
  assert.equal(state.gists.length, 3, '不改传入的对象');
});

test('clipChars / dayKey：按码点截 + 本地日', () => {
  assert.equal(clipChars('🙂🙂🙂', 2), '🙂🙂');
  assert.match(dayKey(new Date(2026, 0, 2, 3, 0).getTime()), /^2026-01-02$/);
});

test('crystallizeCandidates：够旧+够多次+未结晶才入选，已结晶排除', () => {
  const now = Date.UTC(2026, 10, 24);
  const old = now - 200 * 86400_000;
  const imps = [
    { id: 'a', text: '印象A', hits: IMPRESSION_MIN_HITS, at: old, crystallizedAt: 0, chatId: 'g1' },
    { id: 'b', text: '印象B', hits: IMPRESSION_MIN_HITS - 1, at: old, crystallizedAt: 0 },
    { id: 'c', text: '印象C', hits: IMPRESSION_MIN_HITS, at: now, crystallizedAt: 0 },
    { id: 'd', text: '印象D', hits: IMPRESSION_MIN_HITS, at: old, crystallizedAt: now - 1 },
    { id: '', text: '无 id', hits: 9, at: old, crystallizedAt: 0 },
  ];
  /** 显式 days=180 保持原场景（默认已改 365，200 天不够旧） */
  const got = crystallizeCandidates(imps, now, { days: 180 });
  assert.deepEqual(got.map((x) => x.id), ['a']);
  assert.equal(got[0].chatId, 'g1', '候选要带出来源会话，结晶才能写回原群不污染全局');

  // 全局印象（chatId 空）要带出空串，host 才写 global scope 而非 m.chats['global'] 伪会话
  const globalOne = [{ id: 'g', text: '全局印象', hits: 9, at: old, crystallizedAt: 0, chatId: '' }];
  assert.equal(crystallizeCandidates(globalOne, now, { days: 180 })[0].chatId, '');
  assert.equal(crystallizeCandidates(imps, now, {}).length, 0, '默认 365 天：200 天的印象还不够旧');
});

test('G6：remembered 回调尊重「不再记住」，到期 prune 删除未结晶', () => {
  const now = Date.UTC(2026, 10, 24);
  const old = now - 400 * 86400_000; // 默认 365 天阈值下已到期
  const imps = [
    { id: 'kept', text: '可结晶', hits: 9, at: old, crystallizedAt: 0, chatId: 'g1' },
    { id: 'muted', text: '不再记住的来源', hits: 9, at: old, crystallizedAt: 0, chatId: 'g2' },
  ];
  const got = crystallizeCandidates(imps, now, { remembered: (x) => x.chatId !== 'g2' });
  assert.deepEqual(got.map((x) => x.id), ['kept'], 'mute 的来源不结晶');
});

test('store：upsert 幂等 + done 幂等 + 空文本拒绝', () => {
  const f = fresh();
  try {
    const s = createImpressionStore({ file: f.file, now: () => 1000 });
    const r1 = s.upsert({ sourceKey: 'k1', text: '{"text":"印象一"}', at: 1000 });
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, false);
    assert.equal(s.doneOf('k1'), true);
    const r2 = s.upsert({ sourceKey: 'k1', text: '印象一改', at: 2000 });
    assert.equal(r2.updated, true);
    assert.equal(s.list().length, 1, '同一 sourceKey 不新增第二条');
    assert.equal(s.list()[0].text, '印象一改');
    assert.equal(s.upsert({ sourceKey: 'k2', text: '  ' }).ok, false, '空结果不覆盖/不新增');
    assert.equal(s.list().length, 1);
  } finally { f.done(); }
});

test('store：hit / markCrystallized / clear；clear 只清本文件', () => {
  const f = fresh();
  try {
    writeFileSync(f.file, JSON.stringify({ other: 'keep' }), 'utf8');
    const s = createImpressionStore({ file: f.file, now: () => 5000 });
    s.upsert({ sourceKey: 'k', text: '印象', at: 1000 });
    const id = s.list()[0].id;
    assert.equal(s.hit(id, { at: 2000 }).hits, 1);
    assert.equal(s.hit(id, { dry: true, at: 3000 }).dry, true);
    assert.equal(s.list()[0].hits, 1, 'dry hit 不落盘');
    assert.equal(s.hit(id, { at: 3000 }).hits, 2);
    assert.equal(s.markCrystallized(id, { at: 4000 }).ok, true);
    assert.equal(s.list()[0].crystallizedAt, 4000);
    s.clear();
    assert.equal(s.list().length, 0);
    assert.equal(s.doneOf('k'), false);
  } finally { f.done(); }
});

test('store：默认文件不存在时 list 为空，不抛错', () => {
  const f = fresh();
  try {
    const s = createImpressionStore({ file: f.file });
    assert.deepEqual(s.list(), []);
    assert.equal(s.doneOf('x'), false);
  } finally { f.done(); }
});

test('store：坏文件容错，不当崩', () => {
  const f = fresh();
  try {
    writeFileSync(f.file, '{坏文件', 'utf8');
    const s = createImpressionStore({ file: f.file });
    assert.deepEqual(s.list(), []);
  } finally { f.done(); }
});

test('G6：pruneExpired 删到期印象（含未结晶），dry 不写盘', () => {
  const f = fresh();
  try {
    const now = Date.UTC(2026, 10, 24);
    writeFileSync(f.file, JSON.stringify({
      imps: [
        { id: 'old', text: '旧印象', at: now - 400 * 86400_000, hits: 1 },
        { id: 'fresh', text: '新印象', at: now - 10 * 86400_000, hits: 0 },
      ],
      done: {},
    }), 'utf8');
    const s = createImpressionStore({ file: f.file });
    const dry = s.pruneExpired({ at: now, dry: true });
    assert.equal(dry.removed, 1);
    assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).imps.length, 2, 'dry 不写盘');
    const real = s.pruneExpired({ at: now });
    assert.equal(real.removed, 1);
    assert.deepEqual(s.list().map((x) => x.id), ['fresh']);
  } finally { f.done(); }
});

test('store：upsert 拒绝残片（防残片入库）', () => {
  const f = fresh();
  try {
    const s = createImpressionStore({ file: f.file, now: () => 1000 });
    assert.equal(s.upsert({ sourceKey: 'k', text: '{"text":"半句', at: 1000 }).ok, false, '残片一律拒绝');
    assert.equal(s.upsert({ sourceKey: 'k', text: '{不是 json', at: 1000 }).ok, false);
    assert.equal(s.list().length, 0);
    assert.equal(s.upsert({ sourceKey: 'k', text: '{"text":"完整印象"}', at: 1000 }).ok, true);
    assert.equal(s.list()[0].text, '完整印象');
  } finally { f.done(); }
});

test('store：存量残片读盘时清洗并落盘，第二次读不再写', () => {
  const f = fresh();
  try {
    const at = 1000;
    writeFileSync(f.file, JSON.stringify({
      imps: [
        { id: 'bad', text: '{"text":"半句', at },
        { id: 'esc', text: '{"text":"可还原"}', at },
        { id: 'ok', text: '正常印象', at },
        { id: 'nul', text: 42, at },
      ],
      done: {},
    }), 'utf8');
    const s = createImpressionStore({ file: f.file, now: () => at });
    assert.deepEqual(s.list().map((x) => x.text), ['可还原', '正常印象'], '残片与非字符串正文被丢弃');
    const after = readFileSync(f.file, 'utf8');
    assert.equal(JSON.parse(after).imps.length, 2, '清洗结果写回文件');
    s.list();
    assert.equal(readFileSync(f.file, 'utf8'), after, '已干净：第二次读不再写盘');
  } finally { f.done(); }
});

test('store：以 { 开头的正常正文不被读侧清洗误删，外壳残片仍被清', () => {
  const f = fresh();
  try {
    const at = 1000;
    writeFileSync(f.file, JSON.stringify({
      imps: [
        { id: 'brace', text: '{哈哈}对方很爱笑', at },
        { id: 'bracket', text: '[笔记]她很安静', at },
        { id: 'res', text: '{"text":"半句', at },
        { id: 'notjson', text: '{不是 json', at },
        { id: 'empty', text: '{}', at },
        { id: 'obj', text: '{"a":1}', at },
      ],
      done: {},
    }), 'utf8');
    const s = createImpressionStore({ file: f.file, now: () => at });
    assert.deepEqual(s.list().map((x) => x.id), ['brace', 'bracket'],
      '正常中文留着；带 text 键的残片、不配平的外壳、配平但没正文的 JSON 都清掉');
    assert.equal(s.list()[0].text, '{哈哈}对方很爱笑');
  } finally { f.done(); }
});

test('looksLikeShellResidue：残片与正常中文的判据表（读侧清洗的唯一开关）', () => {
  /** true = 判为残片（读盘时丢弃） */
  const cases = [
    /** 正常中文：必须保留 */
    ['{哈哈}对方很爱笑', false],
    ['{笑}她很安静{笑}', false],
    ['{a}b{c}', false],
    ['{a}b}c', false],
    ['{a}{b}c', false],
    ['{{a}}b', false],
    ['[{a}]b', false],
    ['[笔记]她很安静', false],
    ['[x]', false],
    ['[x]y', false],
    ['今天很安静', false],
    ['{"a":1} 好的', false],
    /** 两个表情连写：第一组后面还有正文（`好`），宁可不删 */
    ['{笑}[好]', false],
    /** 外壳残片：必须丢 */
    ['{不是 json', true],
    ['{}', true],
    ['{"a":1}', true],
    ['{"a":', true],
    ['{"text":"半句', true],
    ['[]', true],
    ['{ ', true],
    ['{哈哈}', true],
    ['{{a}b', true],
  ];
  for (const [input, want] of cases) {
    assert.equal(looksLikeShellResidue(input), want, `判据不符：${JSON.stringify(input)}`);
  }
  /** 与写入口径自洽：写侧肯收的，读侧绝不能判成残片（否则写进去读不出来） */
  for (const [input] of cases) {
    if (cleanImpression(input)) {
      assert.equal(looksLikeShellResidue(input), false, `写侧收下却被读侧当残片：${JSON.stringify(input)}`);
    }
  }
});
