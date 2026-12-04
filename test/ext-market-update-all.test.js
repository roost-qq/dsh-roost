/**
 * 「全部更新」批量入口（V2 借鉴：市场批量更新）。
 *
 * 背景：一次移植季往往同时改好几个扩展，而装完要重启 DSH 才生效；逐个点
 * 等于重启好几遍。批量只解决「点一次」，判据仍然是**目录哈希**（扩展没有
 * version 契约），不引版本号语义。
 *
 * 这里锁住四件事：
 *   1. 有更新的按顺序全部更新，判据与单条更新完全一致；
 *   2. 都最新时直接收工，不下载；
 *   3. **单条失败不中断**——已成功的要保持成功，失败项单独回报；
 *   4. 传 ids 时只更新选中的那几条。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createExtRegistry, createExtSecrets, createClientStore,
} from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { hashDir } from '../src/ext-bundle.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-updateall-'));
  HOMES.push(d);
  return d;
}

function writeTree(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    fs.mkdirSync(join(p, '..'), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
}

const manifest = (id) => JSON.stringify({
  api: 1, kind: 'dsh-extension', id, serverName: id,
  name: `扩展${id}`, description: '说明', transport: 'stdio',
  command: 'node', args: ['server.mjs'],
}, null, 2) + '\n';

/** 同一个 id 的「旧版 / 新版」目录内容，只有 server.mjs 不同 */
const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

async function rig({ ids = ['alpha', 'beta'] } = {}) {
  const dir = tmpHome();
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore: createClientStore({ dir }),
  });
  /** 索引可变：同一个 rig 里先按旧 sha 装，再把 sha 换成新版 */
  const entries = [];
  for (const id of ids) {
    const tpl = join(tmpHome(), id);
    writeTree(tpl, filesOf(id, 'old'));
    entries.push({ id, kind: 'dsh-extension', path: `plugins/${id}`, sha256: await hashDir(tpl) });
  }
  let idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };

  const ctl = { downloads: [], published: false };
  const market = createExtMarket({
    dir,
    registry,
    extPatch: { render: (list) => ({ written: true, ids: list }) },
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads.push(entry.id);
      /** 模拟一条下载失败：批量流程必须继续跑后面的 */
      if (ctl.published && entry.id === 'broken') throw new Error('下载失败：连接被重置');
      /** 索引里的 sha 与下载到的内容必须一致，否则 market 会按「哈希不符」拒装 */
      writeTree(dest, filesOf(entry.id, ctl.published ? 'new' : 'old'));
      return {};
    },
    log: { info: () => {}, warn: () => {} },
  });

  /** 把索引里所有条目换成「新版」的 sha（内容确实变了） */
  async function publishNew() {
    ctl.published = true;
    const next = [];
    for (const e of entries) {
      const tpl = join(tmpHome(), e.id);
      writeTree(tpl, filesOf(e.id, 'new'));
      next.push({ ...e, sha256: await hashDir(tpl) });
    }
    idx = { ...idx, plugins: next };
    entries.splice(0, entries.length, ...next);
  }

  return { dir, market, registry, ctl, publishNew };
}

const ids = (r) => r.results.map((x) => x.id).sort();

test('U1 全部更新：有更新的按顺序都更新掉', async () => {
  const r = await rig();
  for (const id of ['alpha', 'beta']) {
    const one = await r.market.install(id);
    assert.equal(one.ok, true, one.message);
  }
  await r.publishNew();
  const scan = await r.market.detectUpdates();
  assert.equal(scan.rows.length, 2, '两个都该被认成有更新');

  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(ids(out), ['alpha', 'beta']);
  assert.equal(out.results.every((x) => x.ok), true);
  assert.deepEqual(r.ctl.downloads, ['alpha', 'beta'], '顺序执行，不并发');
});

test('U2 都是最新版：不下载，直接回报', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.market.install('alpha');
  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, []);
  assert.match(out.message, /没有需要更新/);
  assert.deepEqual(r.ctl.downloads, []);
});

test('U3 单条失败不中断：成功的保持成功，失败项单独回报', async () => {
  const r = await rig({ ids: ['alpha', 'broken'] });
  for (const id of ['alpha', 'broken']) {
    const one = await r.market.install(id);
    assert.equal(one.ok, true, one.message);
  }
  await r.publishNew();
  const out = await r.market.updateAll();
  assert.equal(out.ok, false, '有失败项时整体 ok=false');
  const byId = new Map(out.results.map((x) => [x.id, x]));
  assert.equal(byId.get('alpha').ok, true, '前面的成功不能被后面的失败吞掉');
  assert.equal(byId.get('broken').ok, false);
  assert.equal(byId.get('broken').reason, 'install_failed');
  assert.match(byId.get('broken').message, /下载失败/);
  assert.equal(r.ctl.downloads.includes('alpha'), true, '失败之后仍要把剩下的跑完');
});

test('U4 传 ids 时只更新选中的', async () => {
  const r = await rig();
  for (const id of ['alpha', 'beta']) await r.market.install(id);
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll(['beta']);
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(ids(out), ['beta']);
  assert.deepEqual(r.ctl.downloads, ['beta']);
});

test('U5 传了不存在的 id：不误更新别的', async () => {
  const r = await rig();
  await r.market.install('alpha');
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll(['nope']);
  assert.equal(out.ok, true);
  assert.deepEqual(out.results, []);
  assert.deepEqual(r.ctl.downloads, []);
});
