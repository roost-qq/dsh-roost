/**
 * 自定义情绪项（V2 借鉴 4c）。
 *
 * 这一版**不进提示词**，所以断言全落在两件事上：
 *   1. 落盘正确（写进去、读得回、老文件不多出字段）；
 *   2. 边界收得住（保留键、超界值、没声明的键、重复键）。
 *
 * 跑法：node --test test/mood-emotions.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMood, parseMoodMark } from '../src/mood.js';
import { normalizeMoodEmotions, MAX_EXTRA_EMOTIONS } from '../src/config.js';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mood-emo-'));
  process.env.DSH_ROOST_DATA = dir;
  return {
    dir,
    done: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        /* Windows 偶发 ENOTEMPTY，跟被测代码无关 */
      }
    },
  };
}

const rawOf = (dir) => JSON.parse(readFileSync(join(dir, 'mood.json'), 'utf8'));
const emo = (...keys) => keys.map(([key, label, def]) => ({ key, label, default: def }));

/* ---------------- 配置归一化 ---------------- */

test('归一化：去重、空键丢掉、label 缺省用键名', () => {
  const m = { emotions: [{ key: 'a', label: '' }, { key: 'a', label: '重复' }, { key: '  ' }, { key: 'b' }] };
  normalizeMoodEmotions(m);
  assert.deepEqual(m.emotions, [
    { key: 'a', label: 'a', default: 0.5 },
    { key: 'b', label: 'b', default: 0.5 },
  ]);
});

test('归一化：非法字符集一律拒（和面板加项时的校验同一口径）', () => {
  const mood = {
    emotions: [
      { key: 'a.b', label: '带点', default: 0.5 },
      { key: '1abc', label: '数字开头', default: 0.5 },
      { key: 'x y', label: '带空格', default: 0.5 },
      { key: '烦躁', label: '合法', default: 0.5 },
      { key: 'calm_down', label: '合法下划线', default: 0.5 },
    ],
  };
  normalizeMoodEmotions(mood);
  assert.deepEqual(mood.emotions.map((x) => x.key), ['烦躁', 'calm_down']);
});

test('归一化：保留键与原型污染名一律拒', () => {
  const m = {
    emotions: [
      { key: 'valence', label: '心情' },
      { key: 'reason', label: '原因' },
      { key: '__proto__', label: 'x' },
      { key: 'constructor', label: 'x' },
      { key: '__whatever', label: 'x' },
      { key: 'ok', label: '可以' },
    ],
  };
  normalizeMoodEmotions(m);
  assert.deepEqual(m.emotions.map((x) => x.key), ['ok']);
});

test('归一化：超界 default 被夹回 0..1，最多 7 条', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ key: 'k' + i, label: 'L' + i }));
  const m = { emotions: [{ key: 'hi', default: 9 }, { key: 'lo', default: -3 }, ...many] };
  normalizeMoodEmotions(m);
  assert.equal(m.emotions.length, MAX_EXTRA_EMOTIONS);
  assert.equal(m.emotions[0].default, 1);
  assert.equal(m.emotions[1].default, 0);
});

test('归一化：不是数组就清空，不炸', () => {
  const m = { emotions: '乱七八糟' };
  normalizeMoodEmotions(m);
  assert.deepEqual(m.emotions, []);
  normalizeMoodEmotions(null);
  assert.equal(normalizeMoodEmotions({}), undefined);
});

/* ---------------- 标记解析 ---------------- */

test('标记：配置里的键能解析，未配置的键不当情绪项', () => {
  assert.deepEqual(parseMoodMark('烦躁=0.8', ['烦躁']), { 烦躁: 0.8 });
  /** 不传键表 = 老行为，一个自定义键都不认 */
  assert.deepEqual(parseMoodMark('烦躁=0.8'), { reason: '烦躁=0.8' });
});

test('标记：reason 里带 a=b 不会被拆断', () => {
  /**
   * 这是「任意 a=b 都当情绪」那版最容易踩的坑：原因里一个等号就把句子劈成两半。
   * 只认配置里声明的键，`a` 不在表里，整段仍归 reason。
   */
  assert.deepEqual(parseMoodMark('reason=她说 a=b', ['烦躁']), { reason: '她说 a=b' });
});

test('标记：短键名不抢长键名（rea 不能吃掉 reason）', () => {
  assert.deepEqual(parseMoodMark('reason=被凶了', ['rea']), { reason: '被凶了' });
});

test('标记：大小写不同的键名要回到配置里声明的写法', () => {
  /**
   * 配置声明的是 `angry`，模型写成 `Angry` 也要落到同一个键上——
   * 否则同一个维度会因为大小写分裂成两个字段。
   */
  assert.deepEqual(parseMoodMark('Angry=0.4', ['angry']), { angry: 0.4 });
});

/* ---------------- 落盘与读回 ---------------- */

test('老文件：没有自定义情绪项时不写这个键（字节级不变）', () => {
  const { dir, done } = fresh();
  const m = createMood();
  try {
    m.feedback('up');
    assert.equal('emotions' in rawOf(dir), false, '没人加过情绪项，磁盘上就不该冒出这个字段');
  } finally {
    done();
  }
});

test('落盘：setEmotion 写进去、get 读得回，值被夹在 0..1', () => {
  const { dir, done } = fresh();
  const m = createMood({ cfgOf: () => ({ emotions: emo(['irritated', '烦躁', 0.5]) }) });
  try {
    assert.equal(m.setEmotion('irritated', 0.8).applied, true);
    assert.equal(rawOf(dir).emotions.irritated, 0.8);

    m.setEmotion('irritated', 5);
    assert.equal(rawOf(dir).emotions.irritated, 1, '超界要夹回来，不能把 5 写进去');
  } finally {
    done();
  }
});

test('落盘：没在配置里声明的键写不进去', () => {
  const { done } = fresh();
  const m = createMood({ cfgOf: () => ({ emotions: emo(['irritated', '烦躁']) }) });
  try {
    const r = m.setEmotion('随便什么', 0.5);
    assert.equal(r.applied, false);
    assert.match(r.why, /没有这个情绪项/);
  } finally {
    done();
  }
});

test('标记写入：模型写 `<<mood: 烦躁=0.8>>` 会落到盘上，未知键忽略', () => {
  const { dir, done } = fresh();
  const m = createMood({ cfgOf: () => ({ emotions: emo(['烦躁', '烦躁', 0.5]) }) });
  try {
    m.set(parseMoodMark('烦躁=0.8', m.emotionKeys()));
    assert.equal(rawOf(dir).emotions['烦躁'], 0.8);

    /**
     * 直接喂一个没声明的键：`set()` 只遍历配置里的项，未知键一律忽略。
     * 这是 `mood.json` 不攒垃圾的最后一道闸（`pruneTo` 管不到这个文件）。
     */
    m.set({ 不存在: 1 });
    assert.equal('不存在' in rawOf(dir).emotions, false, '没声明的键不能进 mood.json');
  } finally {
    done();
  }
});

/* ---------------- 列表与衰减 ---------------- */

test('列表：只列配置里的项，没存过就给缺省值', () => {
  const { done } = fresh();
  const m = createMood({ cfgOf: () => ({ emotions: emo(['a', 'A', 0.7], ['b', 'B', 0.2]) }) });
  try {
    assert.deepEqual(m.listEmotions(), [
      { key: 'a', label: 'A', default: 0.7, value: 0.7 },
      { key: 'b', label: 'B', default: 0.2, value: 0.2 },
    ]);
  } finally {
    done();
  }
});

test('列表：盘上留着已删项的旧值，也不出现在界面上', () => {
  const { dir, done } = fresh();
  writeFileSync(join(dir, 'mood.json'), JSON.stringify({
    valence: 0, energy: 0.5, sociability: 0.5, updatedAt: Date.now(), emotions: { gone: 0.9 },
  }), 'utf8');
  const m = createMood({ cfgOf: () => ({ emotions: emo(['kept', '留着', 0.5]) }) });
  try {
    assert.deepEqual(m.listEmotions().map((x) => x.key), ['kept']);
  } finally {
    done();
  }
});

test('衰减：自定义项按同一个半衰期回到缺省值', () => {
  const { dir, done } = fresh();
  /** 8 小时前写的：半衰期 4h → 只剩 1/4 的偏离量 */
  writeFileSync(join(dir, 'mood.json'), JSON.stringify({
    valence: 0, energy: 0.5, sociability: 0.5,
    updatedAt: Date.now() - 8 * 3_600_000,
    emotions: { irritated: 1 },
  }), 'utf8');
  const m = createMood({ cfgOf: () => ({ emotions: emo(['irritated', '烦躁', 0.5]) }) });
  try {
    const v = m.get().emotions.irritated;
    assert.ok(v < 1, `必须衰减：${v}`);
    assert.ok(v > 0.5, `不能衰减过头（缺省值 0.5）：${v}`);
    assert.ok(Math.abs(v - 0.625) < 0.02, `8 小时约 0.625，实际 ${v}`);
  } finally {
    done();
  }
});

test('删掉再加回来：盘上的旧值被清掉，从缺省重新开始', () => {
  const { dir, done } = fresh();
  writeFileSync(join(dir, 'mood.json'), JSON.stringify({
    valence: 0, energy: 0.5, sociability: 0.5,
    updatedAt: Date.now(),
    emotions: { irritated: 0.95 },
  }), 'utf8');
  try {
    const before = createMood({ cfgOf: () => ({ emotions: emo(['irritated', '烦躁', 0.5]) }) });
    assert.equal(before.get().emotions.irritated, 0.95, '配置还在时旧值照常读');

    /** 用户把它从配置里删掉，之后随便改一次心情触发一次 save */
    const removed = createMood({ cfgOf: () => ({ emotions: [] }) });
    removed.set({ valence: 0.1 });
    const raw = rawOf(dir);
    assert.equal(raw.emotions, undefined, '删掉的项不该在盘上留旧值');

    /** 后来又加回来：旧值不再复活，面板看到的是缺省 0.5（还没有存储值） */
    const again = createMood({ cfgOf: () => ({ emotions: emo(['irritated', '烦躁', 0.5]) }) });
    assert.equal(again.get().emotions.irritated, undefined, '0.95 不该复活');
    const listed = again.listEmotions().find((x) => x.key === 'irritated');
    assert.ok(listed);
    assert.equal(listed.value, 0.5, '面板从缺省值开始');
  } finally {
    done();
  }
});

/* ---------------- 配置往返（这是整条链最容易静默失效的一环） ----------------
 * `saveConfig` 用 `pruneTo(DEFAULTS)` 裁键：`mood.emotions` 一旦没登记进
 * DEFAULTS，面板存得上、重载就没了，而且日志里一个字都没有。
 * 这组断言就是钉住那条线。
 */

test('配置往返：mood.emotions 存得进、重载读得回', async () => {
  const { dir, done } = fresh();
  const { saveConfig, loadConfig } = await import('../src/config.js');
  try {
    saveConfig({ mood: { emotions: emo(['irritated', '烦躁', 0.2], ['close', '亲昵', 0.8]) } });
    const back = loadConfig().mood.emotions;
    assert.equal(back.length, 2, `存了 2 条，读回 ${back.length} 条——多半是没进 DEFAULTS`);
    assert.deepEqual(back[0], { key: 'irritated', label: '烦躁', default: 0.2 });
    assert.deepEqual(back[1], { key: 'close', label: '亲昵', default: 0.8 });
    /** 盘上也真的写了 */
    const raw = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal(raw.mood.emotions.length, 2);
  } finally {
    done();
  }
});

test('配置往返：改别的 mood 字段不会把 emotions 冲掉（patchConfig 深合并）', async () => {
  const { done } = fresh();
  const { saveConfig, patchConfig, loadConfig } = await import('../src/config.js');
  try {
    saveConfig({ mood: { emotions: emo(['close', '亲昵', 0.8]) } });
    /** 面板上改半衰期走的就是这条路：只提交它自己那一项 */
    patchConfig({ mood: { halfLifeHours: 6 } });
    const cfg = loadConfig();
    assert.equal(cfg.mood.halfLifeHours, 6, '改动要生效');
    assert.equal(cfg.mood.emotions.length, 1, 'emotions 不能被顺手抹掉');
    assert.equal(cfg.mood.emotions[0].key, 'close');
  } finally {
    done();
  }
});

test('配置往返：手写的脏 emotions 在出口被归一化（超 7 条截断、保留键丢掉）', async () => {
  const { dir, done } = fresh();
  const { loadConfig } = await import('../src/config.js');
  try {
    const many = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, label: `标${i}`, default: 0.5 }));
    many.push({ key: 'reason', label: '抢占', default: 0.5 });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ mood: { emotions: many } }), 'utf8');
    const back = loadConfig().mood.emotions;
    assert.equal(back.length, MAX_EXTRA_EMOTIONS, `上限 ${MAX_EXTRA_EMOTIONS} 条`);
    assert.ok(!back.some((x) => x.key === 'reason'), 'reason 是保留键，不能当情绪项');
  } finally {
    done();
  }
});
