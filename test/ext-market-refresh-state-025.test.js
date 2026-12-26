/**
 * 025：市场状态刷新（后端）
 *
 * 锁住三件事：
 *   1. 批量更新 / 检查更新期间 progress() 不再返回上一次安装的残留终态；
 *   2. 终态（done/failed/confirm）超过 progressTtlMs 视作 idle；
 *   3. list() 索引失败不再 throw：无缓存返回结构化 ok:false，有缓存返回 stale:true 缓存列表。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { createExtMarket } from '../src/ext-market.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-market-refresh-'));
  HOMES.push(d);
  return d;
}

const INDEX_EMPTY = JSON.stringify({ schema: 1, repo: 'o/r', branch: 'main', plugins: [] });
const INDEX_ONE = JSON.stringify({
  schema: 1, repo: 'o/r', branch: 'main',
  plugins: [{
    id: 'demo-ext', kind: 'dsh-extension', name: 'Demo', description: '演示',
    path: 'plugins/demo-ext', sha256: 'a'.repeat(64), transport: 'stdio', tags: ['工具'],
  }],
});

function rig({ fetchText, now, verifyIndex } = {}) {
  const dir = tmpHome();
  return createExtMarket({
    dir,
    indexUrl: 'https://index.example.test/plugins.json',
    marketCfg: () => ({ marketSource: 'custom', indexUrl: 'https://index.example.test/plugins.json' }),
    fetchText: fetchText || (async () => INDEX_EMPTY),
    verifyIndex: verifyIndex || (() => ({ ok: true, verified: true, reason: 'custom' })),
    registry: { list: () => [], install: () => ({ ok: false }) },
    log: { warn: () => {}, info: () => {} },
    ...(now ? { now } : {}),
  });
}

test('025-B1 安装残留 failed 后 updateAll 全程不再显示旧进度', async () => {
  let gate = null;
  let calls = 0;
  const m = rig({
    fetchText: async () => {
      calls += 1;
      if (calls > 1 && gate) await gate;
      return INDEX_EMPTY;
    },
  });
  const ir = await m.install('ghost-ext');
  assert.equal(ir.ok, false);
  assert.equal(m.progress().phase, 'failed');
  assert.equal(m.progress().id, 'ghost-ext');

  let release;
  gate = new Promise((r) => { release = r; });
  const pending = m.updateAll([], {});
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const mid = m.progress();
  assert.notEqual(mid.phase, 'failed', '批量更新期间不得还是上次安装的 failed');
  assert.ok(['batch', 'index'].includes(mid.phase), `批量中应为批量/检查态，实际 ${mid.phase}`);
  assert.notEqual(mid.id, 'ghost-ext');

  release();
  const ur = await pending;
  assert.equal(ur.ok, true);
  const done = m.progress();
  assert.equal(done.phase, 'done');
  assert.equal(done.label, '完成');
  assert.equal(done.message, '没有需要更新的扩展');
});

test('025-B2 detectUpdates 结束置终态；索引失败置 failed 并保留原因', async () => {
  let online = true;
  const m = rig({
    fetchText: async () => {
      if (!online) throw new Error('simulated network down');
      return INDEX_EMPTY;
    },
  });
  await m.install('ghost-ext');
  online = false;
  const bad = await m.detectUpdates();
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'index_failed');
  assert.equal(m.progress().phase, 'failed');
  assert.match(m.progress().message, /索引拉取失败/);

  online = true;
  const ok = await m.detectUpdates();
  assert.equal(ok.ok, true);
  assert.equal(m.progress().phase, 'done');
  assert.equal(m.progress().message, '都是最新版');
});

test('025-B3 终态超过 progressTtlMs 视作 idle（TTL 内仍可读）', async () => {
  let clock = 1000;
  const m = rig({ now: () => clock });
  const ir = await m.install('ghost-ext');
  assert.equal(ir.ok, false);
  assert.equal(m.progress().phase, 'failed');
  assert.equal(m.progress().at, 1000);

  clock += 29_999;
  assert.equal(m.progress().phase, 'failed', 'TTL 内仍返回终态');
  clock += 1;
  const idle = m.progress();
  assert.equal(idle.ok, true);
  assert.equal(idle.phase, 'idle');
  assert.equal(idle.percent, 0);
  assert.equal(idle.label, '没有在装');
  assert.equal(idle.at, 0);
});

test('025-B4 list 索引失败无缓存：结构化 ok:false，不抛异常', async () => {
  const m = rig({ fetchText: async () => { throw new Error('simulated network down'); } });
  const r = await m.list({ refresh: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'index_failed');
  assert.match(r.message, /索引拉取失败/);
  assert.match(r.message, /simulated network down/);
  assert.deepEqual(r.rows, []);
  assert.equal(r.total, 0);
  assert.deepEqual(r.facets, { categories: [], tags: [] });
  assert.equal(typeof r.scriptsEnabled, 'boolean');
  assert.deepEqual(r.scripts, []);
});

test('025-B5 list 索引失败有缓存：返回缓存列表 + stale:true，筛选仍作用在缓存上', async () => {
  let online = true;
  const m = rig({
    fetchText: async () => {
      if (!online) throw new Error('simulated network down');
      return INDEX_ONE;
    },
  });
  const first = await m.list({ refresh: false });
  assert.equal(first.ok, true);
  assert.equal(first.rows.length, 1);
  assert.equal(first.stale, undefined, '正常返回不带 stale');

  online = false;
  const cached = await m.list({ refresh: true });
  assert.equal(cached.ok, true);
  assert.equal(cached.stale, true);
  assert.equal(typeof cached.cachedAt, 'number');
  assert.equal(cached.rows.length, 1);
  assert.equal(cached.rows[0].id, 'demo-ext');
  assert.match(cached.message, /索引拉取失败/);
  assert.match(cached.message, /缓存/);

  const filtered = await m.list({ refresh: true, q: 'nomatch-xyz' });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.stale, true);
  assert.equal(filtered.rows.length, 0);
  assert.equal(filtered.total, 1);
});
