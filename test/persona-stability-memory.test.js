/**
 * U43 批 C · 事实记忆信念单日步长上限（`stability.guard.facts` + `maxConfidenceUpPerDay`）
 *
 * 覆盖 134 子方案 §3.2 L5 / §4 批 C `memory.ts` 行 / §5 T8：
 *   · facts 默认关：不传 guard 与 facts:false 与基线逐字节/深度一致；
 *   · facts:true：单次 ±0.25/−0.5 保持，同日正向净增 ≤ 上限，跨本地日可继续，负向不封顶；
 *   · evidence 新项 additive `{relation,delta,at}`；老条目不改写、不计入、不因开启被回写；
 *   · evidenceOf 兼容、≤12 条上限仍成立；
 *   · config：DEFAULTS / normalizeStability / pruneTo 往返。
 *
 * 全部用临时目录，不碰真实 dataDir；时间全部显式给定（本地时区构造），不依赖当前时刻。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemory, applyEvidence, evidenceOf, EVIDENCE_RELATIONS } from '../src/memory.js';
import {
  DEFAULTS, normalizeStability, loadConfig, saveConfig,
} from '../src/config.js';

const GUARD = Object.freeze({ facts: true, maxConfidenceUpPerDay: 0.5 });
const OFF = Object.freeze({ facts: false, maxConfidenceUpPerDay: 0.5 });
const D1 = new Date(2026, 11, 18, 10, 0, 0, 0).getTime();
const D1_LATE = new Date(2026, 11, 18, 23, 59, 30, 0).getTime();
const D2_EARLY = new Date(2026, 11, 19, 0, 0, 5, 0).getTime();
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-stab-mem-'));
  t.after(() => {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });
  return dir;
}

function setData(t, dir) {
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
  });
}

/** 预置一条低信念事实的 memory.json（不走真实 dataDir） */
function seedMemory(dir, confidence, evidence = []) {
  const meta = { w: 1, at: D1 };
  if (confidence !== undefined) meta.confidence = confidence;
  if (evidence.length) meta.evidence = evidence;
  writeFileSync(join(dir, 'memory.json'), JSON.stringify({
    global: ['主人住在杭州'],
    chats: {},
    meta: { global: { '主人住在杭州': meta }, chats: {} },
  }, null, 2), 'utf8');
}

const rawOf = (dir) => JSON.parse(readFileSync(join(dir, 'memory.json'), 'utf8'));
const itemAt = (at, tag = 'x') => ({ kind: 'journal', detail: `证据 ${tag}`, at });

/* ---------------- 配置：默认、归一、往返 ---------------- */

test('C1 config：默认 facts:false / maxConfidenceUpPerDay:0.5，其它 stability 字段不动', () => {
  assert.equal(DEFAULTS.stability.guard.facts, false, '默认关');
  assert.equal(DEFAULTS.stability.guard.maxConfidenceUpPerDay, 0.5, '默认上限 0.5');
  assert.equal(DEFAULTS.stability.guard.mode, 'warn', '既有默认保持');
  assert.equal(DEFAULTS.stability.guard.maxNewProfileSentencesPerDay, 1);
  assert.equal(DEFAULTS.stability.guard.warnChangedLinesPerDay, 8);
  assert.equal(DEFAULTS.stability.enabled, true);
});

test('C1b normalizeStability：facts 认 true/false/字符串、非法回落 false；上限 clamp 0..1、非法回落 0.5', () => {
  const norm = (guard) => normalizeStability({ stability: { guard } }).stability.guard;

  assert.equal(norm({ facts: true }).facts, true);
  assert.equal(norm({ facts: 'true' }).facts, true);
  assert.equal(norm({ facts: ' TRUE ' }).facts, true);
  assert.equal(norm({ facts: false }).facts, false);
  assert.equal(norm({ facts: 'false' }).facts, false);
  assert.equal(norm({ facts: 'yes' }).facts, false, '非法字符串回落 false');
  assert.equal(norm({ facts: 1 }).facts, false, '数字不算 true');
  assert.equal(norm({}).facts, false, '缺键回落 false');

  assert.equal(norm({ maxConfidenceUpPerDay: 0.25 }).maxConfidenceUpPerDay, 0.25);
  assert.equal(norm({ maxConfidenceUpPerDay: '0.8' }).maxConfidenceUpPerDay, 0.8, '数字串可解析');
  assert.equal(norm({ maxConfidenceUpPerDay: 0 }).maxConfidenceUpPerDay, 0);
  assert.equal(norm({ maxConfidenceUpPerDay: 2 }).maxConfidenceUpPerDay, 1, '上界夹紧');
  assert.equal(norm({ maxConfidenceUpPerDay: -0.5 }).maxConfidenceUpPerDay, 0, '下界夹紧');
  for (const bad of ['abc', '', '   ', null, undefined, true, false, NaN, {}]) {
    assert.equal(norm({ maxConfidenceUpPerDay: bad }).maxConfidenceUpPerDay, 0.5, `非法值回落 0.5：${String(bad)}`);
  }

  const g = norm({ mode: 'clamp', facts: 'true', maxConfidenceUpPerDay: 0.3, warnChangedLinesPerDay: 12 });
  assert.equal(g.mode, 'clamp', '既有 mode 归一不变');
  assert.equal(g.warnChangedLinesPerDay, 12, '既有数值归一不变');
  assert.equal(g.maxNewProfileSentencesPerDay, 1, '缺省既有字段仍补默认');
});

test('C1c 配置往返：旧配置缺键读归一出默认且不写盘；保存后两个新键不被 pruneTo 裁掉', (t) => {
  const dir = tempDir(t);
  setData(t, dir);
  const file = join(dir, 'config.json');
  /** 旧版配置：没有 facts / maxConfidenceUpPerDay */
  writeFileSync(file, JSON.stringify({ stability: { guard: { mode: 'clamp' } } }), 'utf8');
  const before = readFileSync(file, 'utf8');

  const cfg = loadConfig();
  assert.equal(cfg.stability.guard.facts, false);
  assert.equal(cfg.stability.guard.maxConfidenceUpPerDay, 0.5);
  assert.equal(cfg.stability.guard.mode, 'clamp');
  assert.equal(readFileSync(file, 'utf8'), before, '只读加载不改盘');

  cfg.stability.guard.facts = true;
  cfg.stability.guard.maxConfidenceUpPerDay = 0.25;
  saveConfig(cfg);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.stability.guard.facts, true, 'facts 必须活过 pruneTo');
  assert.equal(saved.stability.guard.maxConfidenceUpPerDay, 0.25, '上限必须活过 pruneTo');

  const again = loadConfig();
  assert.equal(again.stability.guard.facts, true);
  assert.equal(again.stability.guard.maxConfidenceUpPerDay, 0.25);
});

/* ---------------- facts:false = 老路径逐字节一致 ---------------- */

test('C2 facts:false：同序列与不传 guard 深度相等（JSON 逐字节），新字段一个都不出现', () => {
  const seq = [
    ['reinforce', itemAt(D1, 'a')],
    ['weaken', itemAt(D1 + 1000, 'b')],
    ['contradict', itemAt(D1 + 2000, 'c')],
    ['neutral', itemAt(D1 + 3000, 'd')],
    ['reinforce', null],
  ];
  let base = { confidence: 0.2 };
  let off = { confidence: 0.2 };
  for (const [rel, item] of seq) {
    base = applyEvidence(base, rel, item);
    off = applyEvidence(off, rel, item, { stabilityGuard: OFF, now: D1 + 5000 });
    assert.deepEqual(off, base);
    assert.equal(JSON.stringify(off), JSON.stringify(base), 'facts:false 与基线逐字节一致');
  }
  for (const e of off.evidence) {
    assert.equal('relation' in e, false, '关着时不加 relation');
    assert.equal('delta' in e, false, '关着时不加 delta');
  }
});

test('C2b facts:false：add / recordEvidence 落盘文件与不传 guard 的两份 memory.json 逐字节相同', (t) => {
  const dA = tempDir(t);
  const dB = tempDir(t);
  const ops = (m, guard) => {
    const o = guard ? { stabilityGuard: guard } : null;
    m.add('g1', '主人住在杭州', 'global', { evidence: itemAt(D1, '1'), ...(o || {}) });
    m.add('g1', '主人住在杭州', 'global', { evidence: itemAt(D1 + 100, '2'), ...(o || {}) });
    m.recordEvidence('g1', '主人住在杭州', 'weaken', itemAt(D1 + 200, '3'), 'global', o);
  };

  setData(t, dA);
  ops(createMemory({ now: () => D1 }), null);
  const rawA = readFileSync(join(dA, 'memory.json'), 'utf8');

  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dB;
  ops(createMemory({ now: () => D1 }), OFF);
  const rawB = readFileSync(join(dB, 'memory.json'), 'utf8');
  process.env.DSH_ROOST_DATA = prev;

  assert.equal(rawB, rawA, 'facts:false 与老调用落盘逐字节一致');
  const ev = rawOf(dA).meta.global['主人住在杭州'].evidence;
  assert.equal(ev.length, 3);
  for (const e of ev) {
    assert.equal('relation' in e, false);
    assert.equal('delta' in e, false);
  }
});

/* ---------------- facts:true：单日正向净增上限 ---------------- */

test('C3 facts:true：低初始 0.2 同日三次 reinforce → 0.45 / 0.7 / 0.7（净增封顶 0.5），单次步长仍 +0.25', () => {
  let e = { confidence: 0.2 };
  const steps = [
    { conf: 0.45, delta: 0.25 },
    { conf: 0.7, delta: 0.25 },
    { conf: 0.7, delta: 0 },
  ];
  for (let i = 0; i < 3; i += 1) {
    e = applyEvidence(e, 'reinforce', itemAt(D1 + i * 1000, String(i)), { stabilityGuard: GUARD });
    near(e.confidence, steps[i].conf);
    const last = e.evidence.at(-1);
    assert.equal(last.relation, 'reinforce');
    near(last.delta, steps[i].delta);
    assert.equal(last.at, D1 + i * 1000);
  }
  assert.equal(e.proofs, 3, '带出处每次都算一条佐证');
  const net = e.evidence.reduce((s, x) => s + Number(x.delta || 0), 0);
  near(net, 0.5, 1e-6);
});

test('C4 facts:true 经 recordEvidence 落盘：confidence/evidence 新字段形态与重复调用上限', (t) => {
  const dir = tempDir(t);
  setData(t, dir);
  seedMemory(dir, 0.2);
  const m = createMemory({ now: () => D1 });

  const r1 = m.recordEvidence('g1', '主人住在杭州', 'reinforce', itemAt(D1 + 1, 'a'), 'global', { stabilityGuard: GUARD });
  near(r1.confidence, 0.45);
  const r2 = m.recordEvidence('g1', '主人住在杭州', 'reinforce', itemAt(D1 + 2, 'b'), 'global', { stabilityGuard: GUARD });
  near(r2.confidence, 0.7);
  const r3 = m.recordEvidence('g1', '主人住在杭州', 'reinforce', itemAt(D1 + 3, 'c'), 'global', { stabilityGuard: GUARD });
  near(r3.confidence, 0.7);

  const meta = rawOf(dir).meta.global['主人住在杭州'];
  near(meta.confidence, 0.7);
  assert.equal(meta.evidence.length, 3);
  assert.deepEqual(meta.evidence.map((x) => x.relation), ['reinforce', 'reinforce', 'reinforce']);
  near(meta.evidence[0].delta, 0.25);
  near(meta.evidence[1].delta, 0.25);
  near(meta.evidence[2].delta, 0);
  assert.equal(meta.evidence[0].detail, '证据 a', '原有 item 字段保留');
  assert.equal(meta.evidence[0].at, D1 + 1);
});

test('C5 跨本地日可继续累加（含 23:59:30 → 00:00:05 本地日界）', () => {
  let e = { confidence: 0.2 };
  e = applyEvidence(e, 'reinforce', itemAt(D1, '1'), { stabilityGuard: GUARD });
  e = applyEvidence(e, 'reinforce', itemAt(D1 + 1000, '2'), { stabilityGuard: GUARD });
  e = applyEvidence(e, 'reinforce', itemAt(D1_LATE, '3'), { stabilityGuard: GUARD });
  near(e.confidence, 0.7, 1e-9);
  near(e.evidence.at(-1).delta, 0);

  /** 次日可以继续：+0.25 → 0.95，再 +0.25 封顶 1.0（当日净增 0.5） */
  e = applyEvidence(e, 'reinforce', itemAt(D2_EARLY, '4'), { stabilityGuard: GUARD });
  near(e.confidence, 0.95, 1e-9);
  near(e.evidence.at(-1).delta, 0.25);
  e = applyEvidence(e, 'reinforce', itemAt(D2_EARLY + 1000, '5'), { stabilityGuard: GUARD });
  near(e.confidence, 1, 1e-9);
  near(e.evidence.at(-1).delta, 0.25);
  e = applyEvidence(e, 'reinforce', itemAt(D2_EARLY + 2000, '6'), { stabilityGuard: GUARD });
  near(e.evidence.at(-1).delta, 0);
});

test('C6 负向不封顶：0.8 同日 weaken ×3 → 0.55/0.3/0.05，contradict 仍可到 0 以下夹紧', () => {
  let e = { confidence: 0.8 };
  const want = [0.55, 0.3, 0.05];
  for (let i = 0; i < 3; i += 1) {
    e = applyEvidence(e, 'weaken', itemAt(D1 + i, String(i)), { stabilityGuard: GUARD });
    near(e.confidence, want[i]);
    const last = e.evidence.at(-1);
    assert.equal(last.relation, 'weaken');
    near(last.delta, -0.25);
  }
  e = applyEvidence(e, 'contradict', itemAt(D1 + 10, 'c'), { stabilityGuard: GUARD });
  near(e.confidence, 0);
  near(e.evidence.at(-1).delta, -0.5, 1e-9);
  /** 负向净增为负 → 同日后续正向仍有额度（按净增算） */
  let p = { confidence: 0.8 };
  p = applyEvidence(p, 'weaken', itemAt(D1, 'w'), { stabilityGuard: GUARD });
  p = applyEvidence(p, 'reinforce', itemAt(D1 + 1, 'r1'), { stabilityGuard: GUARD });
  near(p.confidence, 0.8);
  p = applyEvidence(p, 'reinforce', itemAt(D1 + 2, 'r2'), { stabilityGuard: GUARD });
  near(p.confidence, 1, 1e-9);
});

test('C7 单次步长/neutral/未知关系与自定义上限：默认 0.5、上限 0.3 时只补剩余额度、上限 0 直接封死', () => {
  /** 单次步长：满信念降/升都按 ±0.25 / −0.5，neutral 与未知关系为 0 */
  let e = { confidence: 1 };
  e = applyEvidence(e, 'weaken', itemAt(D1, 'w'), { stabilityGuard: GUARD });
  near(e.confidence, 0.75);
  e = applyEvidence(e, 'contradict', itemAt(D1 + 1, 'c'), { stabilityGuard: GUARD });
  near(e.confidence, 0.25);
  e = applyEvidence(e, 'neutral', itemAt(D1 + 2, 'n'), { stabilityGuard: GUARD });
  near(e.confidence, 0.25);
  assert.equal(e.evidence.at(-1).relation, 'neutral');
  near(e.evidence.at(-1).delta, 0);
  e = applyEvidence(e, 'bogus', itemAt(D1 + 3, 'b'), { stabilityGuard: GUARD });
  near(e.confidence, 0.25);
  assert.equal(e.evidence.at(-1).relation, 'neutral');
  assert.equal(e.evidence.at(-1).delta, 0);

  /** 自定义上限 0.3：0.2 → 0.45，剩 0.05 → 0.5，再写 0 */
  const g03 = { facts: true, maxConfidenceUpPerDay: 0.3 };
  let p = { confidence: 0.2 };
  p = applyEvidence(p, 'reinforce', itemAt(D1, '1'), { stabilityGuard: g03 });
  near(p.confidence, 0.45);
  near(p.evidence.at(-1).delta, 0.25);
  p = applyEvidence(p, 'reinforce', itemAt(D1 + 1, '2'), { stabilityGuard: g03 });
  near(p.confidence, 0.5);
  near(p.evidence.at(-1).delta, 0.05, 1e-6);
  p = applyEvidence(p, 'reinforce', itemAt(D1 + 2, '3'), { stabilityGuard: g03 });
  near(p.confidence, 0.5);
  near(p.evidence.at(-1).delta, 0);

  /** 上限缺省（只给 facts:true）→ 回落 0.5 */
  let d = { confidence: 0.2 };
  d = applyEvidence(d, 'reinforce', { ...itemAt(D1, 'a') }, { stabilityGuard: { facts: true } });
  d = applyEvidence(d, 'reinforce', { ...itemAt(D1 + 1, 'b') }, { stabilityGuard: { facts: true } });
  d = applyEvidence(d, 'reinforce', { ...itemAt(D1 + 2, 'c') }, { stabilityGuard: { facts: true } });
  near(d.confidence, 0.7);

  /** 上限 0：正向增量归 0（仍保留 reinforce 证据条目） */
  let z = { confidence: 0.2 };
  z = applyEvidence(z, 'reinforce', itemAt(D1, 'z'), { stabilityGuard: { facts: true, maxConfidenceUpPerDay: 0 } });
  near(z.confidence, 0.2);
  near(z.evidence.at(-1).delta, 0);
});

test('C8 老 evidence（无 relation/delta）不计数、不改写；同日新写入才占用额度', () => {
  const oldRows = [
    { kind: 'journal', detail: '老证据 1', at: D1 },
    { kind: 'manual', detail: '老证据 2', at: D1 + 5 },
  ];
  const prev = { confidence: 0.4, proofs: 2, evidence: oldRows };
  const oldJson = JSON.stringify(oldRows);

  const next = applyEvidence(prev, 'reinforce', itemAt(D1 + 100, '新'), { stabilityGuard: GUARD });
  /** 老条目不计入净增 → 首次 +0.25 全额可用 */
  near(next.confidence, 0.65);
  near(next.evidence.at(-1).delta, 0.25);
  assert.equal(next.evidence[0].detail, '老证据 1');
  assert.equal(JSON.stringify(next.evidence.slice(0, 2)), oldJson, '老条目字节不变');
  assert.equal('relation' in next.evidence[0], false, '不给老条目补 relation');
  assert.equal('delta' in next.evidence[0], false, '不给老条目补 delta');
  assert.equal(next.evidence[2].relation, 'reinforce');

  /** 只带老证据的 meta：再写两次仍按上限 0.5 截（老条目不消耗额度） */
  let again = { confidence: 0.2, evidence: oldRows.map((x) => ({ ...x })) };
  again = applyEvidence(again, 'reinforce', itemAt(D1 + 1, 'a'), { stabilityGuard: GUARD });
  again = applyEvidence(again, 'reinforce', itemAt(D1 + 2, 'b'), { stabilityGuard: GUARD });
  again = applyEvidence(again, 'reinforce', itemAt(D1 + 3, 'c'), { stabilityGuard: GUARD });
  near(again.confidence, 0.7);
  near(again.evidence.at(-1).delta, 0);
});

test('C9 老 evidence 落盘后开 guard 写入：老条目原样、不被回写；新条目带 relation/delta/at', (t) => {
  const dir = tempDir(t);
  setData(t, dir);
  const olds = [
    { kind: 'journal', detail: '旧1', at: D1 },
    { kind: 'manual', detail: '旧2', at: D1 + 50 },
  ];
  const oldJson = JSON.stringify(olds);
  seedMemory(dir, 0.4, olds);
  const beforeRaw = JSON.stringify(rawOf(dir).meta.global['主人住在杭州'].evidence);

  const m = createMemory({ now: () => D1 });
  const r = m.recordEvidence('g1', '主人住在杭州', 'reinforce', itemAt(D1 + 100, '新'), 'global', { stabilityGuard: GUARD });
  near(r.confidence, 0.65);

  const raw = rawOf(dir);
  const ev = raw.meta.global['主人住在杭州'].evidence;
  assert.equal(ev.length, 3);
  assert.equal(JSON.stringify(ev.slice(0, 2)), oldJson, '旧条目字节完全一致');
  assert.equal(beforeRaw.includes('"relation"'), false, '预置本来就没有 relation');
  assert.equal(ev[2].relation, 'reinforce');
  assert.equal(ev[2].delta, 0.25);
  assert.equal(ev[2].at, D1 + 100);
  assert.equal(ev[2].detail, '证据 新', '新条目保留出处');
});

test('C10 evidenceOf 兼容 + ≤12 上限：老条目原样返回，新条目带附加字段，超过 12 条丢最旧', () => {
  const oldMeta = { confidence: 0.6, proofs: 1, evidence: [{ kind: 'journal', detail: 'old', at: D1 }] };
  const oldOut = evidenceOf(oldMeta);
  assert.deepEqual(Object.keys(oldOut).sort(), ['confidence', 'evidence', 'proofs']);
  assert.deepEqual(oldOut.evidence[0], { kind: 'journal', detail: 'old', at: D1 });

  let e = { confidence: 0.2 };
  for (let i = 0; i < 15; i += 1) {
    e = applyEvidence(e, 'reinforce', itemAt(D1 + i, `n${i}`), { stabilityGuard: GUARD });
  }
  const out = evidenceOf(e);
  assert.deepEqual(Object.keys(out).sort(), ['confidence', 'evidence', 'proofs']);
  assert.equal(out.evidence.length, 12, '12 条上限保持');
  assert.equal(out.evidence[0].detail, '证据 n3', '先来的被挤掉');
  assert.equal(out.evidence.at(-1).detail, '证据 n14');
  assert.equal(out.proofs, 15);
  for (const x of out.evidence) {
    assert.ok(EVIDENCE_RELATIONS.includes(x.relation));
    assert.equal(typeof x.delta, 'number');
    assert.equal(typeof x.at, 'number');
  }
});

test('C11 无出处（item=null）开 guard 也受日限：不涨 proofs 但记 delta 账；关 guard 时行为逐字不变', () => {
  let on = { confidence: 0.2 };
  on = applyEvidence(on, 'reinforce', null, { stabilityGuard: GUARD, now: D1 });
  near(on.confidence, 0.45);
  assert.equal(on.proofs, 0, '无出处不涨 proofs');
  on = applyEvidence(on, 'reinforce', null, { stabilityGuard: GUARD, now: D1 + 1000 });
  near(on.confidence, 0.7);
  on = applyEvidence(on, 'reinforce', null, { stabilityGuard: GUARD, now: D1 + 2000 });
  near(on.confidence, 0.7, 1e-9);
  assert.equal(on.proofs, 0);

  let off = { confidence: 0.2 };
  off = applyEvidence(off, 'reinforce');
  off = applyEvidence(off, 'reinforce');
  off = applyEvidence(off, 'reinforce');
  near(off.confidence, 0.95, 1e-9);
  assert.equal(off.proofs, 0);
  assert.deepEqual(off.evidence, [], '关着时无出处不写账本');
});

test('C12 add(opts.stabilityGuard) 走同一校验：重提带证据受日限，新事实带证据 additive', (t) => {
  const dir = tempDir(t);
  setData(t, dir);
  seedMemory(dir, 0.2);
  const m = createMemory({ now: () => D1 });

  m.add('g1', '主人住在杭州', 'global', { evidence: itemAt(D1 + 1, 'a'), stabilityGuard: GUARD });
  m.add('g1', '主人住在杭州', 'global', { evidence: itemAt(D1 + 2, 'b'), stabilityGuard: GUARD });
  m.add('g1', '主人住在杭州', 'global', { evidence: itemAt(D1 + 3, 'c'), stabilityGuard: GUARD });
  let meta = rawOf(dir).meta.global['主人住在杭州'];
  near(meta.confidence, 0.7);
  assert.deepEqual(meta.evidence.map((x) => x.delta), [0.25, 0.25, 0]);

  /** 另一条事实：新建立（默认满信念 1，夹紧不变），证据项仍 additive 带 relation/delta */
  m.add('g1', '主人喜欢喝乌龙茶', 'global', { evidence: itemAt(D1 + 4, 'new'), stabilityGuard: GUARD });
  meta = rawOf(dir).meta.global['主人喜欢喝乌龙茶'];
  assert.equal(meta.confidence, undefined, '满信念 1 不落盘（老口径不变）');
  assert.equal(meta.evidence.length, 1);
  assert.equal(meta.evidence[0].relation, 'reinforce');
  assert.equal(meta.evidence[0].delta, 0.25);
  assert.equal(meta.evidence[0].at, D1 + 4);
});
