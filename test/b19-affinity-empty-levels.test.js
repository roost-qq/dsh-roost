/**
 * 批19 · P3-2（222）：`affinity.levels = []` 与「未设」同义，静默回落内置九档。
 *
 * 基线缺陷（7aecb6a）：DEFAULTS 的 `affinity.levels` 就是 `[]`（语义「用内置九档」），
 * 但 `normalizeAffinity` 只把 `undefined/null` 当未设，`[]` 走 `validateLevels`
 * 失败 → 每次 `loadConfig()` 都打印「好感度档位非法（只有 0 档）…」。
 * 非空但非法（如重叠两档）仍要告警并回退。
 *
 * 跑法：node --test test/b19-affinity-empty-levels.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, DEFAULTS } from '../src/config.js';

function freshDir() {
  const d = mkdtempSync(join(tmpdir(), 'roost-aff-lv-'));
  process.env.DSH_ROOST_DATA = d;
  return d;
}

function writeCfg(dir, obj) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(obj, null, 2), 'utf8');
}

function warnsOf(fn) {
  const got = [];
  const orig = console.warn;
  console.warn = (...a) => { got.push(a.map(String).join(' ')); };
  try {
    const out = fn();
    return { out, warns: got };
  } finally {
    console.warn = orig;
  }
}

const isLevelWarn = (w) => w.includes('好感度档位非法');

test('默认配置 / 空盘：loadConfig 不打印「好感度档位非法」，档位为内置九档', () => {
  freshDir();
  const { out, warns } = warnsOf(() => loadConfig());
  assert.equal(warns.filter(isLevelWarn).length, 0, `不该告警：${warns.filter(isLevelWarn).join(' | ')}`);
  assert.equal(out.affinity.levels.length, 9);
  assert.equal(out.affinity.levels[0].name, '极度排斥');
  assert.deepEqual(DEFAULTS.affinity.levels, [], 'DEFAULTS 的值不变（仍是空数组）');
});

test('盘上显式 levels=[]：静默回落内置九档，不告警', () => {
  const d = freshDir();
  writeCfg(d, { affinity: { levels: [] } });
  const { out, warns } = warnsOf(() => loadConfig());
  assert.equal(warns.filter(isLevelWarn).length, 0, `不该告警：${warns.filter(isLevelWarn).join(' | ')}`);
  assert.equal(out.affinity.levels.length, 9);
});

test('非空但非法（重叠两档）：仍告警并整份回退内置九档', () => {
  const d = freshDir();
  writeCfg(d, { affinity: { levels: [
    { min: -100, max: 0, name: '冷' },
    { min: -10, max: 100, name: '热' },
    { min: 100, max: 100, name: '满' },
  ] } });
  const { out, warns } = warnsOf(() => loadConfig());
  assert.equal(warns.filter(isLevelWarn).length, 1, `应告警一次：${warns.join(' | ')}`);
  assert.equal(out.affinity.levels.length, 9);
});

test('合法自定义档位：保留用户档位且不告警', () => {
  const d = freshDir();
  const custom = [
    { min: -100, max: 0, name: '冷' },
    { min: 0, max: 50, name: '平' },
    { min: 50, max: 100, name: '热' },
  ];
  writeCfg(d, { affinity: { levels: custom } });
  const { out, warns } = warnsOf(() => loadConfig());
  assert.equal(warns.filter(isLevelWarn).length, 0);
  assert.deepEqual(out.affinity.levels.map((x) => x.name), ['冷', '平', '热']);
  assert.deepEqual(out.affinity.levels, custom);
});
