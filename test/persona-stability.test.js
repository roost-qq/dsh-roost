/**
 * U43 批 A · 人格稳定度（纯函数 + 旁路存储 + 锚点生命周期 + 配置归一）
 *
 * 覆盖子方案 T1–T5、T15 与 buildReport 口径；全部临时目录，不写真实 dataDir。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, existsSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  shingleSet,
  Jaccard2,
  JaccardLines,
  splitProfileSentences,
  scoreOf,
  bandOf,
  buildReport,
  createStabilityStore,
  chatHashOf,
  STABILITY_ANCHOR_TEXT_MAX,
  STABILITY_BAND_LABELS,
} from '../src/persona-stability.js';
import { createExtPersona } from '../src/ext-persona.js';

function mk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-stability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}
const stateFile = (dir) => join(dir, 'persona-stability.json');
const readState = (dir) => JSON.parse(readFileSync(stateFile(dir), 'utf8'));

/* ---------------- T1 Jaccard2 / shingleSet ---------------- */

test('T1 Jaccard2：同串=1、无重合=0、CJK 二元切分、空串/单字边界', () => {
  assert.equal(Jaccard2('她是一个温柔的猫娘', '她是一个温柔的猫娘'), 1);
  assert.equal(Jaccard2('abcd', 'wxyz'), 0);
  assert.equal(Jaccard2('', ''), 1, '两边空→1');
  assert.equal(Jaccard2('', 'abc'), 0, '一方空→0');
  assert.equal(Jaccard2('abc', ''), 0);

  const s = shingleSet('abc');
  assert.deepEqual([...s].sort(), ['ab', 'bc'], '连续 2 字 shingle');
  assert.deepEqual([...shingleSet('猫')], ['猫'], '<2 字符按单字符集');
  assert.equal(shingleSet('   ').size, 0, '纯空白归一为空');

  /** CJK：'猫娘' 与 '猫娘' 共享 1 个 bigram；'猫娘' vs '狗娘' 共享 '娘' 单字不算 bigram，但 shingle 是 '猫娘'/'狗娘' → 0 */
  assert.equal(Jaccard2('猫娘', '狗娘'), 0);
  assert.ok(Jaccard2('温柔猫娘', '猫娘') > 0);
});

test('T1b Jaccard2：空白归一、emoji 按码点不切半、大小写不改写', () => {
  assert.equal(Jaccard2('a  b\nc', 'a b c'), 1, '连续空白/换行先归一');
  assert.equal(Jaccard2('😀😃', '😀😃'), 1, 'emoji 按码点取 bigram');
  /** 若按 UTF-16 code unit 切，'😀😃' 会被切出 surrogate 碎片；按码点只应有 1 个 bigram */
  assert.equal(shingleSet('😀😃').size, 1);
  assert.equal(Jaccard2('😀😃', '😀😄'), 0);
  assert.equal(Jaccard2('Ab', 'ab'), 0, '不做大小写折叠');
});

/* ---------------- T2 JaccardLines / splitProfileSentences ---------------- */

test('T2 JaccardLines：行集合忽略顺序与重复、都空=1、一方空=0', () => {
  assert.equal(JaccardLines(['a', 'b'], ['b', 'a']), 1, '顺序无关');
  assert.equal(JaccardLines(['a', 'a', 'b'], ['a', 'b']), 1, '重复行归一');
  assert.equal(JaccardLines([], []), 1);
  assert.equal(JaccardLines(['a'], []), 0);
  assert.equal(JaccardLines(['a', 'b'], ['b', 'c']), 1 / 3);
  assert.equal(JaccardLines('a\nb', ['a', 'b']), 1, '字符串按行切');
});

test('T2b splitProfileSentences 与 profiles.accumulate 同口径（;；|｜、trim、去空）', () => {
  assert.deepEqual(splitProfileSentences('喜欢猫;爱喝奶茶；讨厌下雨|｜  晚上活跃  '), [
    '喜欢猫', '爱喝奶茶', '讨厌下雨', '晚上活跃',
  ]);
  assert.deepEqual(splitProfileSentences(''), []);
  assert.deepEqual(splitProfileSentences(' ; ； | '), []);
});

/* ---------------- T3 scoreOf / bandOf ---------------- */

test('T3 scoreOf：权重 0.5/0.3/0.2、缺失分量按剩余权重归一、四舍五入、0/100 边界', () => {
  assert.deepEqual(scoreOf({ body: 0, supplement: 0, profiles: 0 }), { score: 100, band: 'stable', drift: 0 });
  assert.equal(scoreOf({ body: 1, supplement: 1, profiles: 1 }).score, 0);
  assert.equal(scoreOf({ body: 1, supplement: 1, profiles: 1 }).band, 'large');

  /** 0.5*0 + 0.3*(1/3) + 0.2*0 = 0.1 → score 90 */
  const r = scoreOf({ body: 0, supplement: 1 / 3, profiles: 0 });
  assert.equal(r.score, 90);
  assert.equal(r.band, 'stable');
  assert.ok(Math.abs(r.drift - 0.1) < 1e-9);

  /** 缺失分量归一：只有 body=1 → D=1 → 0 分，不是 50 分 */
  assert.equal(scoreOf({ body: 1, supplement: null, profiles: null }).score, 0);
  assert.equal(scoreOf({ body: 0, supplement: null, profiles: null }).score, 100);
  /** 也接受 {drift} 形状 */
  assert.equal(scoreOf({ body: { drift: 1 }, supplement: { drift: null } }).score, 0);
});

test('T3b scoreOf / bandOf：无分量→null/unknown（不伪造 100）；四档边界 90/70/50', () => {
  assert.deepEqual(scoreOf({}), { score: null, band: 'unknown', drift: null });
  assert.deepEqual(scoreOf({ body: null, supplement: undefined, profiles: null }), { score: null, band: 'unknown', drift: null });
  assert.equal(bandOf(100), 'stable');
  assert.equal(bandOf(90), 'stable');
  assert.equal(bandOf(89), 'mild');
  assert.equal(bandOf(70), 'mild');
  assert.equal(bandOf(69), 'notable');
  assert.equal(bandOf(50), 'notable');
  assert.equal(bandOf(49), 'large');
  assert.equal(bandOf(0), 'large');
  assert.equal(bandOf(null), 'unknown');
  assert.equal(bandOf(undefined), 'unknown');
  assert.equal(STABILITY_BAND_LABELS.stable, '稳定');
  assert.equal(STABILITY_BAND_LABELS.mild, '轻度漂移');
  assert.equal(STABILITY_BAND_LABELS.notable, '明显漂移');
  assert.equal(STABILITY_BAND_LABELS.large, '大幅漂移');
  assert.equal(STABILITY_BAND_LABELS.unknown, '尚未建立锚点');
});

/* ---------------- T4 store 基础 / 损坏容错 / 环形 ---------------- */

test('T4 createStabilityStore：read 不写盘、首次写入建文件、原子写无 tmp 残留', (t) => {
  const dir = mk(t);
  const logs = [];
  const store = createStabilityStore({ dataDir: dir, now: () => 1000, log: (m) => logs.push(m) });

  assert.deepEqual(store.read(), { version: 1, anchors: { personas: {}, profiles: {} }, events: [] });
  assert.equal(existsSync(stateFile(dir)), false, 'read 不得创建 sidecar');

  const r = store.setAnchor('persona', 'default', { body: { text: '你好' } }, { source: 'manual' });
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.equal(existsSync(stateFile(dir)), true);
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp')), [], '原子写不应留 .tmp');
  const st = readState(dir);
  assert.equal(st.version, 1);
  assert.equal(st.anchors.personas.default.body.text, '你好');
  assert.equal(st.anchors.personas.default.body.source, 'manual');
  assert.equal(st.anchors.personas.default.body.at, 1000);
  assert.equal(st.anchors.personas.default.body.sha256, createHash('sha256').update('你好', 'utf8').digest('hex'));
  assert.equal(logs.length, 0);
});

test('T4b 损坏 JSON：读当空 + log，不抛、不改写坏文件；事件环形默认 500 丢最旧', (t) => {
  const dir = mk(t);
  const logs = [];
  writeFileSync(stateFile(dir), '{坏 JSON', 'utf8');
  const store = createStabilityStore({ dataDir: dir, log: (m) => logs.push(m) });
  const st = store.read();
  assert.deepEqual(st, { version: 1, anchors: { personas: {}, profiles: {} }, events: [] });
  assert.equal(logs.length, 1, '损坏要 log 一次');
  assert.match(logs[0], /损坏|读取/);
  assert.equal(readFileSync(stateFile(dir), 'utf8'), '{坏 JSON', 'read 不得改写坏文件');

  /** 预置 500 条事件（默认上限），再记一条 → 只留最近 500，最旧被丢 */
  const seeded = {
    version: 1,
    anchors: { personas: {}, profiles: {} },
    events: Array.from({ length: 500 }, (_, i) => ({
      at: i + 1, layer: 'persona', target: 'default', actor: 'system', kind: 'write',
      delta: {}, clamped: false, detail: '',
    })),
  };
  writeFileSync(stateFile(dir), JSON.stringify(seeded), 'utf8');
  const s2 = createStabilityStore({ dataDir: dir, now: () => 9999 });
  const ev = s2.recordEvent({ layer: 'persona', target: 'default', actor: 'panel', kind: 'write', delta: { chars: 3 }, detail: 'save' });
  assert.equal(ev.at, 9999);
  const after = readState(dir);
  assert.equal(after.events.length, 500, '环形上限 500');
  assert.equal(after.events[0].at, 2, '最旧的 at=1 被丢');
  assert.equal(after.events[499].at, 9999);
  assert.equal(after.events[499].actor, 'panel');
});

/* ---------------- T5 锚点生命周期 ---------------- */

test('T5 锚点生命周期：setAnchor 覆盖+anchor 事件；内容相同不写盘不重复事件；clearAnchor 只删锚点保留事件', (t) => {
  const dir = mk(t);
  let tick = 100;
  const store = createStabilityStore({ dataDir: dir, now: () => (tick += 10) });

  const r1 = store.setAnchor('persona', 'default', { body: { text: '第一版' } }, { source: 'manual', actor: 'panel' });
  assert.equal(r1.changed, true);
  let st = readState(dir);
  assert.equal(st.events.length, 1);
  assert.equal(st.events[0].kind, 'anchor');
  assert.equal(st.events[0].actor, 'panel');
  assert.equal(st.events[0].target, 'default');

  const beforeText = readFileSync(stateFile(dir), 'utf8');
  const r2 = store.setAnchor('persona', 'default', { body: { text: '第一版' } }, { source: 'reset', actor: 'panel' });
  assert.equal(r2.changed, false, '内容相同重复 set 不算变更');
  assert.equal(readFileSync(stateFile(dir), 'utf8'), beforeText, '内容相同重复 set 不写盘');
  assert.equal(readState(dir).events.length, 1, '不重复事件');

  const r3 = store.setAnchor('persona', 'default', { body: { text: '第二版' } }, { source: 'reset', actor: 'panel' });
  assert.equal(r3.changed, true);
  st = readState(dir);
  assert.equal(st.anchors.personas.default.body.text, '第二版');
  assert.equal(st.anchors.personas.default.body.source, 'reset');
  assert.equal(st.events.length, 2, '覆盖旧快照并记 anchor 事件');

  assert.equal(store.clearAnchor('persona', 'default'), true);
  st = readState(dir);
  assert.equal(st.anchors.personas.default, undefined, 'clearAnchor 删锚点');
  assert.equal(st.events.length, 2, 'clearAnchor 保留事件');
  assert.equal(store.clearAnchor('persona', 'default'), false, '再次 clear 无变化');
});

test('T5b 锚点截断 20000 字符并标 truncated:true；补全/群补全/档案锚点幂等', (t) => {
  const dir = mk(t);
  const store = createStabilityStore({ dataDir: dir, now: () => 200 });
  const long = '字'.repeat(STABILITY_ANCHOR_TEXT_MAX + 30);
  store.setAnchor('persona', 'default', { body: { text: long } }, { source: 'manual' });
  const body = store.getAnchor('persona', 'default').body;
  assert.equal(Array.from(body.text).length, STABILITY_ANCHOR_TEXT_MAX);
  assert.equal(body.truncated, true);
  assert.equal(body.sha256, createHash('sha256').update(long, 'utf8').digest('hex'), 'sha256 按完整原文算');

  const short = store.getAnchor('persona', 'default');
  assert.equal(short.body.truncated, true);
  store.setAnchor('persona', 'default', { body: { text: long } }, { source: 'reset' });
  assert.equal(readState(dir).events.length, 1, '超长文本重复 set 仍幂等');

  /** 补全 + 群补全（按 chatHash 键） */
  const chatId = 'group-1';
  const hash = chatHashOf(chatId);
  store.setAnchor('persona', 'default', {
    supplement: { lines: ['规则A', '规则B'] },
    groupSupplements: { [hash]: { lines: ['本群规则'] } },
  }, { source: 'manual' });
  const a = store.getAnchor('persona', 'default');
  assert.deepEqual(a.supplement.lines, ['规则A', '规则B']);
  assert.deepEqual(a.groupSupplements[hash].lines, ['本群规则']);
  /** 行顺序变了但集合相同 → 不重写 */
  const before = readFileSync(stateFile(dir), 'utf8');
  store.setAnchor('persona', 'default', { supplement: { lines: ['规则B', '规则A'] } }, { source: 'reset' });
  assert.equal(readFileSync(stateFile(dir), 'utf8'), before);

  /** 档案锚点整份幂等 */
  const map = { u1: { fields: { impression: '爱喝奶茶', tips: '', dislikes: '', style: '', persona: '' } } };
  assert.equal(store.setAnchor('profiles', '', map, { source: 'reset' }).changed, true);
  const before2 = readFileSync(stateFile(dir), 'utf8');
  assert.equal(store.setAnchor('profiles', '', map, { source: 'manual' }).changed, false);
  assert.equal(readFileSync(stateFile(dir), 'utf8'), before2);
  assert.equal(store.getAnchor('profiles', 'u1').fields.impression, '爱喝奶茶');
  assert.equal(store.getAnchor('profiles', 'nope'), null);
});

/* ---------------- 事件清洗 / recentEvents ---------------- */

test('T6 recordEvent：delta 只留数字、detail 折行截断、recentEvents 取最近 N 条', (t) => {
  const dir = mk(t);
  let tick = 0;
  const store = createStabilityStore({ dataDir: dir, now: () => (tick += 1) });
  store.recordEvent({
    layer: 'profiles', target: 'u1', actor: 'manual', kind: 'write',
    delta: { fields: 2, text: '不该保留', lines: '3', nested: { a: 1 } },
    detail: 'manual-edit\n第二行',
  });
  store.recordEvent({ layer: 'persona', target: 'default', actor: 'panel', kind: 'write', delta: { chars: 10 }, detail: 'save' });
  store.recordEvent({ layer: 'persona', target: 'default', actor: 'teach', kind: 'clamp', clamped: true, delta: {}, detail: 'x'.repeat(300) });

  const st = readState(dir);
  assert.deepEqual(st.events[0].delta, { fields: 2, lines: 3 }, 'delta 只留有限数字');
  assert.equal(st.events[0].detail.includes('\n'), false, 'detail 折行');
  assert.equal(st.events[2].clamped, true);
  assert.equal(st.events[2].detail.length, 200, 'detail 截 200');

  const recent = store.recentEvents(2);
  assert.equal(recent.length, 2);
  assert.equal(recent[1].actor, 'teach');
  assert.equal(store.recentEvents(0).length, 3, 'limit 0 返回全部');
});

/* ---------------- buildReport ---------------- */

test('buildReport：三层加权 90 分（stable）、分量/锚点/事件摘要；响应不含正文', () => {
  const now = 1_800_000_000_000;
  const anchor = {
    body: { at: now - 5000, source: 'manual', text: '她是一个温柔的猫娘' },
    supplement: { at: now - 4000, source: 'manual', lines: ['a', 'b', 'c', 'd', 'e'] },
    groupSupplements: {
      [chatHashOf('g1')]: { at: now - 3000, source: 'manual', lines: ['g1', 'g2'] },
    },
  };
  const profilesAnchor = {
    u1: { at: now - 2000, source: 'manual', fields: { impression: '爱喝奶茶', tips: '', dislikes: '', style: '', persona: '' } },
  };
  const current = {
    body: '她是一个温柔的猫娘',
    supplement: ['a', 'b', 'c', 'd', 'x'],
    groupSupplement: ['g1'],
    profiles: { u1: { fields: { impression: '爱喝奶茶', tips: '', dislikes: '', style: '', persona: '' } } },
  };
  const events = [
    { at: now - 1000, target: 'default', kind: 'write', clamped: false },
    { at: now - 2000, target: 'default', kind: 'clamp', clamped: true },
    { at: now - 8 * 24 * 3600 * 1000, target: 'default', kind: 'write', clamped: false },
    { at: now - 500, target: 'other', kind: 'write', clamped: false },
  ];
  const r = buildReport({
    personaId: 'default', anchor, profilesAnchor, current, chatId: 'g1', events, now,
  });
  assert.equal(r.ok, true);
  assert.equal(r.personaId, 'default');
  assert.equal(r.score, 90, '0.5*0 + 0.3*(1-4/6) + 0.2*0 = 0.1 → 90');
  assert.equal(r.band, 'stable');
  assert.equal(r.components.body.drift, 0);
  assert.equal(r.components.body.weight, 0.5);
  assert.ok(Math.abs(r.components.supplement.drift - (1 - 4 / 6)) < 1e-9);
  assert.equal(r.components.supplement.weight, 0.3);
  assert.equal(r.components.profiles.drift, 0);
  assert.equal(r.components.profiles.weight, 0.2);
  assert.equal(r.anchor.bodyAt, now - 5000);
  assert.equal(r.anchor.supplementAt, now - 4000);
  assert.equal(r.anchor.profilesAt, now - 2000);
  assert.equal(r.anchor.source, 'manual');
  assert.deepEqual(r.events, { last7d: 2, clamped7d: 1, latestAt: now - 1000 });
  assert.equal(r.computedAt, now);
  assert.equal(r.note, '');
  assert.ok(Math.abs(r.groupD_sup - 0.5) < 1e-9, '本群补全只做明细，不混总分');
  const json = JSON.stringify(r);
  assert.equal(json.includes('温柔的猫娘'), false, '报告响应不含人格正文');
  assert.equal(json.includes('爱喝奶茶'), false, '报告响应不含档案正文');
  assert.equal(json.includes('"g1"'), false, '报告响应不含补全正文');
});

test('buildReport：无锚点→null/unknown（不伪造 100）；缺失分量归一；截断 note', () => {
  const now = 1_800_000_000_000;
  const none = buildReport({ personaId: 'default', anchor: null, current: { body: '任意正文' }, now });
  assert.equal(none.score, null);
  assert.equal(none.band, 'unknown');
  assert.equal(none.note, '尚未建立锚点');
  assert.equal(none.components.body.drift, null);
  assert.equal(none.components.supplement.drift, null);
  assert.equal(none.components.profiles.drift, null);

  /** 只有 body 锚点：缺失的补全/档案不参与，按剩余权重归一 */
  const onlyBody = buildReport({
    personaId: 'default',
    anchor: { body: { at: now, source: 'manual', text: 'abcd' } },
    current: { body: 'abcd' },
    now,
  });
  assert.equal(onlyBody.score, 100);
  assert.equal(onlyBody.band, 'stable');
  assert.equal(onlyBody.components.supplement.drift, null);

  const trunc = buildReport({
    personaId: 'default',
    anchor: { body: { at: now, source: 'manual', text: 'abcd', truncated: true } },
    current: { body: 'abcd' },
    now,
  });
  assert.equal(trunc.score, 100);
  assert.match(trunc.note, /截断/);

  /** 档案字段：两边空跳过、一方空→1 */
  const prof = buildReport({
    personaId: 'default',
    anchor: { body: { at: now, source: 'manual', text: 'abcd' } },
    profilesAnchor: { u1: { at: now, source: 'manual', fields: { impression: '旧印象', tips: '', dislikes: '', style: '', persona: '' } } },
    current: {
      body: 'abcd',
      profiles: { u1: { fields: { impression: '', tips: '', dislikes: '', style: '', persona: '' } } },
    },
    now,
  });
  assert.equal(prof.components.profiles.drift, 1, '一方空→1（只算非空字段）');
});

/* ---------------- T15 config 归一 ---------------- */

test('T15 config：DEFAULTS.stability 默认齐全、normalizeStability 归一/非法回落、pruneTo 保留、旧配置读不写盘', async (t) => {
  const dir = mk(t);
  const oldEnv = process.env.DSH_ROOST_DATA;
  t.after(() => {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
  });
  process.env.DSH_ROOST_DATA = dir;

  const m = await import(`../src/config.js?t=${Date.now()}-${Math.random()}`);
  assert.equal(m.DEFAULTS.stability.enabled, true);
  assert.equal(m.DEFAULTS.stability.anchorAuto, true);
  assert.equal(m.DEFAULTS.stability.maxEvents, 500);
  assert.equal(m.DEFAULTS.stability.guard.mode, 'warn');
  assert.equal(m.DEFAULTS.stability.guard.maxNewProfileSentencesPerDay, 1);
  assert.equal(m.DEFAULTS.stability.guard.minAutoAnchorSimilarity, 0.35);
  assert.equal(m.DEFAULTS.stability.guard.minAutoAnchorSimilarityPersona, 0.6);
  assert.equal(m.DEFAULTS.stability.guard.warnChangedLinesPerDay, 8);

  const cfg = m.normalizeStability({
    stability: {
      enabled: 'false',
      anchorAuto: 'FALSE',
      maxEvents: 99999,
      guard: {
        mode: 'bogus',
        maxNewProfileSentencesPerDay: -3,
        minAutoAnchorSimilarity: 2,
        minAutoAnchorSimilarityPersona: 'x',
        warnChangedLinesPerDay: '12',
      },
    },
  });
  assert.equal(cfg.stability.enabled, false, '"false" 字符串判关');
  assert.equal(cfg.stability.anchorAuto, false);
  assert.equal(cfg.stability.maxEvents, 5000, '越界截到上限');
  assert.equal(cfg.stability.guard.mode, 'warn', '非法 mode 回落 warn');
  assert.equal(cfg.stability.guard.maxNewProfileSentencesPerDay, 0);
  assert.equal(cfg.stability.guard.minAutoAnchorSimilarity, 1);
  assert.equal(cfg.stability.guard.minAutoAnchorSimilarityPersona, 0.6, '非法回落默认');
  assert.equal(cfg.stability.guard.warnChangedLinesPerDay, 12);

  /** 缺省/非法值补默认；合法三档保留 */
  for (const mode of ['off', 'warn', 'clamp']) {
    assert.equal(m.normalizeStability({ stability: { guard: { mode } } }).stability.guard.mode, mode);
  }
  const empty = m.normalizeStability({});
  assert.equal(empty.stability.enabled, true);
  assert.equal(empty.stability.guard.mode, 'warn');

  /** 旧配置缺 stability：loadConfig 归一出默认、不触发写盘 */
  const oldText = JSON.stringify({ server: { port: 17321 } });
  writeFileSync(join(dir, 'config.json'), oldText, 'utf8');
  const loaded = m.loadConfig();
  assert.equal(loaded.stability.enabled, true);
  assert.equal(loaded.stability.guard.mode, 'warn');
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), oldText, 'loadConfig 不得回写旧配置');

  /** saveConfig 的 pruneTo 必须保留 stability（且归一后落盘） */
  m.saveConfig({ stability: { enabled: false, guard: { mode: 'nope' } } });
  const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.equal(disk.stability.enabled, false);
  assert.equal(disk.stability.guard.mode, 'warn');
  assert.equal(disk.stability.guard.maxNewProfileSentencesPerDay, 1);
  assert.equal(disk.stability.anchorAuto, true);
});

/* ---------------- ext-persona onWrite 回调 ---------------- */

test('ext-persona onWrite：save/create/remove 成功后回调（含 kind/id/chars），失败不回调，默认 no-op 不影响返回', async () => {
  const files = new Map([['default', '默认正文']]);
  const store = {
    list: () => [...files.keys()].map((id) => ({ id, label: id, name: id, selfName: '', tags: [], chars: Array.from(files.get(id)).length })),
    read: (id) => (files.has(id) ? { id, label: id, name: id, selfName: '', tags: [], raw: files.get(id) } : null),
    save: (id, raw) => {
      if (/[/\\]/.test(id)) throw new Error('非法 id');
      files.set(id, raw);
      return { id };
    },
    remove: (id) => {
      if (id === 'default') throw new Error('默认人格不能删');
      files.delete(id);
      return { id };
    },
  };
  const cfgState = { persona: { current: 'default', byChat: {} }, model: { default: {}, byChat: {} } };
  const writes = [];
  const api = createExtPersona({
    personas: store,
    cfgOf: () => cfgState,
    loadDiskCfg: () => structuredClone(cfgState),
    saveCfg: (next) => next,
    onWrite: (info) => writes.push(info),
  });

  const saved = await api['personas.save']({ body: { id: 'default', raw: '改过' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.chars, 2);
  assert.deepEqual(writes[0], { kind: 'save', id: 'default', chars: 2 });

  const created = await api['personas.create']({ body: { id: 'cat', raw: '猫娘' } });
  assert.equal(created.status, 200);
  assert.equal(writes[1].kind, 'create');
  assert.equal(writes[1].id, 'cat');
  assert.equal(writes[1].chars, 2);

  const removed = await api['personas.remove']({ body: { id: 'cat', confirm: true } });
  assert.equal(removed.status, 200);
  assert.equal(writes[2].kind, 'remove');
  assert.equal(writes[2].id, 'cat');

  /** 失败路径不回调（不存在的 id 先被 404 挡住；删默认人格被 400 挡住） */
  const badSave = await api['personas.save']({ body: { id: 'a/b', raw: 'x' } });
  assert.equal(badSave.status, 404);
  const missing = await api['personas.save']({ body: { id: 'nope', raw: 'x' } });
  assert.equal(missing.status, 404);
  const badRemove = await api['personas.remove']({ body: { id: 'default', confirm: true } });
  assert.equal(badRemove.status, 400);
  assert.equal(writes.length, 3, '失败不调用 onWrite');

  /** 回调抛错不能改变成功返回 */
  const api2 = createExtPersona({
    personas: store,
    cfgOf: () => cfgState,
    loadDiskCfg: () => structuredClone(cfgState),
    saveCfg: (next) => next,
    onWrite: () => { throw new Error('boom'); },
  });
  const ok = await api2['personas.save']({ body: { id: 'default', raw: '再改' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
});
