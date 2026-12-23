/**
 * 批29 · 261：231 §4.2 剩余测试盲区（市场闸 workRoot 清理 / enableGate 兼容分支 / 原子写失败分支）。
 *
 * 覆盖：
 *   · `installFromSource` 拒闸（同步/异步）与闸异常（同步 throw / 异步 reject）后，
 *     `tmpRoot`（`<dir>/.market-tmp`）下不残留 `source-*` workRoot；成功路径同样清理；
 *   · `installInner` / `updateAll` 对 `enableGate` 返回 `true` / `undefined` / `null`
 *     的放行兼容口径；`installInner` 闸抛错返回 `gate_failed` + `skipped:'strict-required'`；
 *   · `writeFileAtomic` 在 `openSync` 成功、`writeFileSync(fd)` 抛错时关闭 fd、清理自己
 *     创建的 tmp、不 rename；`closeSync` 也抛错时仍清 tmp 并重抛原写入错误。
 *
 * 全部注入假实现（download / fetchCommit / enableGate / fsImpl），不联网。
 * 跑法：node --test test/b29-blindspots-gate-atomic.test.js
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
import { writeFileAtomic } from '../src/atomic.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome(prefix = 'roost-b29-gate-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), prefix));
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
  command: 'node', args: ['server.mjs'], version: '1.2.3',
}, null, 2) + '\n';
const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

const sourceTmpRoot = (home) => join(home, '.market-tmp');
const sourceWorkDirs = (home) => {
  const root = sourceTmpRoot(home);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((n) => n.startsWith('source-'));
};

/** 源码直装夹具：注入 download（直接写 rawDir，不联网）与 fetchCommit 假实现。 */
function sourceRig({ id = 'srcext' } = {}) {
  const home = tmpHome('roost-b29-source-');
  const clientStore = createClientStore({ dir: home });
  const secrets = createExtSecrets({ dir: home });
  const registry = createExtRegistry({ dir: home, secrets, clientStore });
  const ctl = { downloads: 0, fetchCommit: 0 };
  const market = createExtMarket({
    dir: home, registry, clientStore, secrets,
    download: async () => { throw new Error('不应走默认网络下载'); },
    fetchText: async () => JSON.stringify({ schema: 1, repo: 'o/r', branch: 'main', plugins: [] }),
    extGroups: { add: () => {}, remove: () => {} },
    extPatch: { render: (ids) => ({ ok: true, ids }) },
    capStore: null,
    marketCfg: () => ({}),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const download = async (entry, dest) => {
    ctl.downloads += 1;
    const files = filesOf(id, 'source');
    const sub = String(entry?.path || '');
    writeTree(sub ? join(dest, ...sub.split('/')) : dest, files);
    return 2;
  };
  const fetchCommit = async () => {
    ctl.fetchCommit += 1;
    return { sha: 'a'.repeat(40) };
  };
  return { home, registry, clientStore, secrets, market, ctl, download, fetchCommit, id };
}

/* ------------------------------------------------------------------------- */
/* 一、installFromSource：拒闸/异常/成功后的 workRoot 清理                       */
/* ------------------------------------------------------------------------- */

test('1 installFromSource 同步拒闸：返回拒闸形状且 tmpRoot 下不残留 source-* workRoot', async () => {
  const r = await sourceRig();
  const calls = [];
  const out = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    download: r.download,
    fetchCommit: r.fetchCommit,
    enableGate: (id) => {
      calls.push(id);
      return { ok: false, reason: 'strict_required', id, missing: ['apiKey'], message: '缺 apiKey' };
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'strict_required');
  assert.deepEqual(out.missing, ['apiKey'], 'gate 字段必须保留');
  assert.equal(out.message, '缺 apiKey');
  assert.equal(out.id, 'srcext');
  assert.equal(out.skipped, 'strict-required', '拒闸结果带 skipped');
  assert.deepEqual(calls, ['srcext'], '闸按 id 调用一次');
  assert.equal(r.ctl.downloads, 1, '拒闸前已完成下载（workRoot 确实建过）');
  assert.equal(r.ctl.fetchCommit, 0, '拒闸后不再解析 commit');
  assert.deepEqual(sourceWorkDirs(r.home), [], 'tmpRoot 下不得残留 source-* 目录');
  assert.equal(fs.existsSync(join(r.home, 'extensions', 'srcext')), false, '不得落位');
  assert.equal(r.registry.read('srcext'), null);
  assert.equal(fs.existsSync(join(r.home, 'backups')), false, '不得产生备份');
});

test('2 installFromSource 异步拒闸与闸异常：workRoot 清理、gate_failed + skipped', async () => {
  const asyncReject = await sourceRig();
  const out1 = await asyncReject.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    download: asyncReject.download, fetchCommit: asyncReject.fetchCommit,
    enableGate: async (id) => ({ ok: false, reason: 'strict_required', id, missing: ['token'], message: '缺 token' }),
  });
  assert.equal(out1.ok, false);
  assert.equal(out1.reason, 'strict_required');
  assert.equal(out1.skipped, 'strict-required');
  assert.deepEqual(out1.missing, ['token']);
  assert.deepEqual(sourceWorkDirs(asyncReject.home), [], '异步拒闸后也不得残留 source-*');

  const asyncThrow = await sourceRig();
  const out2 = await asyncThrow.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    download: asyncThrow.download, fetchCommit: asyncThrow.fetchCommit,
    enableGate: async () => { throw new Error('b29 async gate boom'); },
  });
  assert.equal(out2.ok, false);
  assert.equal(out2.reason, 'gate_failed');
  assert.equal(out2.skipped, 'strict-required');
  assert.equal(out2.id, 'srcext');
  assert.match(out2.message, /b29 async gate boom/);
  assert.deepEqual(sourceWorkDirs(asyncThrow.home), [], '异步异常后也不得残留 source-*');

  const syncThrow = await sourceRig();
  const out3 = await syncThrow.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    download: syncThrow.download, fetchCommit: syncThrow.fetchCommit,
    enableGate: () => { throw new Error('b29 sync gate boom'); },
  });
  assert.equal(out3.ok, false);
  assert.equal(out3.reason, 'gate_failed');
  assert.equal(out3.skipped, 'strict-required');
  assert.deepEqual(sourceWorkDirs(syncThrow.home), [], '同步异常后也不得残留 source-*');
  assert.equal(fs.existsSync(join(syncThrow.home, 'extensions', 'srcext')), false);
});

test('3 installFromSource 成功路径：落位成功后同样清理 workRoot', async () => {
  const r = await sourceRig();
  const out = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    download: r.download, fetchCommit: r.fetchCommit,
    enableGate: async () => ({ ok: true, missing: [] }),
  });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.id, 'srcext');
  assert.equal(r.registry.read('srcext')?.id, 'srcext');
  assert.deepEqual(sourceWorkDirs(r.home), [], '成功安装后不得残留 source-* workRoot');
});

/* ------------------------------------------------------------------------- */
/* 二、enableGate 兼容口径（true / undefined / null）与异常形状                  */
/* ------------------------------------------------------------------------- */

async function marketRig(ids = ['alpha']) {
  const dir = tmpHome('roost-b29-market-');
  const clientStore = createClientStore({ dir });
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore,
  });
  const entries = [];
  for (const id of ids) {
    const tpl = join(tmpHome(), id);
    writeTree(tpl, filesOf(id, 'old'));
    entries.push({ id, kind: 'dsh-extension', path: `plugins/${id}`, sha256: await hashDir(tpl) });
  }
  let idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };
  const ctl = { downloads: [], published: false };
  const market = createExtMarket({
    dir, registry, clientStore,
    extPatch: { render: (list) => ({ written: true, ids: list }) },
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads.push(entry.id);
      writeTree(dest, filesOf(entry.id, ctl.published ? 'new' : 'old'));
      return {};
    },
    log: { info: () => {}, warn: () => {} },
  });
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
  for (const id of ids) {
    const one = await market.install(id);
    assert.equal(one.ok, true, `${id} 初始安装失败：${one.message}`);
  }
  return { dir, market, ctl, publishNew };
}

test('4 installInner：enableGate 返回 true / undefined / null 均按放行兼容', async () => {
  for (const [label, value] of [['true', true], ['undefined', undefined], ['null', null]]) {
    const r = await marketRig(['alpha']);
    await r.publishNew();
    r.ctl.downloads = [];
    const calls = [];
    const out = await r.market.install('alpha', {
      enableGate: (id) => { calls.push(id); return value; },
    });
    assert.equal(out.ok, true, `${label} 应放行：${out.message}`);
    assert.deepEqual(calls, ['alpha'], `${label} 闸按 id 调用一次`);
    assert.deepEqual(r.ctl.downloads, ['alpha'], `${label} 放行后正常下载`);
  }
});

test('5 updateAll：enableGate 返回 true / undefined / null 时前置闸与纵深闸均不误拦', async () => {
  for (const [label, value] of [['true', true], ['undefined', undefined], ['null', null]]) {
    const r = await marketRig(['alpha']);
    await r.publishNew();
    r.ctl.downloads = [];
    const calls = [];
    const out = await r.market.updateAll([], {
      enableGate: (id) => { calls.push(id); return value; },
    });
    assert.equal(out.ok, true, `${label} updateAll 应成功：${out.message}`);
    assert.equal(out.results[0].ok, true, `${label} 行应成功`);
    assert.deepEqual(r.ctl.downloads, ['alpha'], `${label} 正常更新下载`);
    assert.deepEqual(calls, ['alpha', 'alpha'], `${label} 前置闸 + installInner 纵深闸各一次`);
  }
});

test('6 installInner 闸抛错（同步 throw / 异步 reject）：gate_failed + skipped:strict-required', async () => {
  const r = await marketRig(['alpha']);
  await r.publishNew();
  r.ctl.downloads = [];

  const syncOut = await r.market.install('alpha', {
    enableGate: () => { throw new Error('b29 sync boom'); },
  });
  assert.equal(syncOut.ok, false);
  assert.equal(syncOut.reason, 'gate_failed');
  assert.equal(syncOut.skipped, 'strict-required');
  assert.equal(syncOut.id, 'alpha');
  assert.match(syncOut.message, /b29 sync boom/);
  assert.deepEqual(r.ctl.downloads, []);

  const asyncOut = await r.market.install('alpha', {
    enableGate: async () => { throw new Error('b29 async boom'); },
  });
  assert.equal(asyncOut.ok, false);
  assert.equal(asyncOut.reason, 'gate_failed');
  assert.equal(asyncOut.skipped, 'strict-required');
  assert.match(asyncOut.message, /b29 async boom/);
  assert.deepEqual(r.ctl.downloads, [], '异步 reject 同样不得下载');
});

/* ------------------------------------------------------------------------- */
/* 三、writeFileAtomic：openSync 成功后 writeFileSync(fd) 失败                   */
/* ------------------------------------------------------------------------- */

function fakeFsForWriteFailure({ closeThrows = false } = {}) {
  const calls = [];
  const fds = [];
  const fake = {
    mkdirSync: (...a) => calls.push(['mkdir', ...a]),
    statSync: () => { const e = new Error('ENOENT: no such file'); e.code = 'ENOENT'; throw e; },
    openSync: (p, flags, mode) => {
      calls.push(['open', p, flags, mode]);
      fds.push(p);
      return 7;
    },
    writeFileSync: (fd) => {
      calls.push(['write', fd]);
      throw new Error('disk full');
    },
    closeSync: (fd) => {
      calls.push(['close', fd]);
      if (closeThrows) throw new Error('close boom');
    },
    unlinkSync: (p) => calls.push(['unlink', p]),
    renameSync: (...a) => calls.push(['rename', ...a]),
    chmodSync: (...a) => calls.push(['chmod', ...a]),
  };
  return { fake, calls, fds };
}

test('7 writeFileAtomic：writeFileSync(fd) 抛错 → closeSync(fd)、清理 tmp、不 rename、原错重抛', () => {
  const dir = tmpHome('roost-b29-atomic-');
  const file = join(dir, 'x.json');
  const { fake, calls, fds } = fakeFsForWriteFailure();
  let err;
  try {
    writeFileAtomic(file, '{"a":1}', { fsImpl: fake, platform: 'linux', sleep: () => {} });
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'writeFileSync 失败必须抛出');
  assert.match(err.message, /disk full/);
  assert.deepEqual(calls.map((c) => c[0]), ['mkdir', 'open', 'write', 'close', 'unlink'],
    '顺序：建目录 → 独占开 tmp → 写失败 → 关 fd → 清 tmp');
  assert.equal(calls[1][1], fds[0], 'openSync 与 unlinkSync 指向同一 tmp');
  assert.equal(calls[1][2], 'wx', 'tmp 必须 wx 独占创建');
  assert.ok(/\.tmp$/.test(calls[1][1]), `tmp 名应带 .tmp：${calls[1][1]}`);
  assert.equal(calls[2][1], 7, 'writeFileSync 收到 openSync 返回的 fd');
  assert.equal(calls[3][1], 7, 'closeSync 收到同一 fd');
  assert.equal(calls[4][1], fds[0], 'unlinkSync 清理本次创建的 tmp');
  assert.equal(calls.some((c) => c[0] === 'rename'), false, '失败后不得 rename 目标');
  assert.equal(calls.some((c) => c[0] === 'chmod'), false, '失败后不得 chmod');
});

test('8 writeFileAtomic：writeFileSync 与 closeSync 都抛错 → 仍清 tmp 并重抛原写入错误', () => {
  const dir = tmpHome('roost-b29-atomic-');
  const file = join(dir, 'y.json');
  const { fake, calls, fds } = fakeFsForWriteFailure({ closeThrows: true });
  let err;
  try {
    writeFileAtomic(file, 'data', { fsImpl: fake, platform: 'linux', sleep: () => {} });
  } catch (e) {
    err = e;
  }
  assert.ok(err);
  assert.match(err.message, /disk full/, '重抛的应是原写入错误，不是 close 错误');
  assert.equal(calls.filter((c) => c[0] === 'close').length, 1, 'closeSync 仍被调用一次');
  assert.equal(calls.filter((c) => c[0] === 'unlink').length, 1, 'close 抛错也不得跳过 tmp 清理');
  assert.equal(calls.find((c) => c[0] === 'unlink')[1], fds[0]);
  assert.equal(calls.some((c) => c[0] === 'rename'), false);
});
