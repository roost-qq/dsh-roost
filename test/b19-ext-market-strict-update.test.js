/**
 * 批19 · P2-1（220）：`updateAll` 接严格模式闸 `enableGate`。
 *
 * 基线缺陷（7aecb6a）：`config.extensions.strictRequired` 开启时，单件安装与源码
 * 直装已走 `enableViewGate`，但「全部更新」没有闸——`updateAll` 逐条 install，
 * 成功收尾 `clientStore.add({...enabled:true})` 把缺必填的扩展更新并重新启用。
 * 加固后：逐条先过 `enableGate(id)`，被拒者不下载、不落盘、不动启用状态，
 * 结果行带 `ok:false / reason:'strict_required' / skipped:'strict-required' / missing`。
 *
 * 跑法：node --test test/b19-ext-market-strict-update.test.js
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
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-strict-'));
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
const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

async function rig({ ids = ['alpha', 'beta'], extGroups = null } = {}) {
  const dir = tmpHome();
  const clientStore = createClientStore({ dir });
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore,
  });
  const entries = [];
  const oldSha = {};
  for (const id of ids) {
    const tpl = join(tmpHome(), id);
    writeTree(tpl, filesOf(id, 'old'));
    oldSha[id] = await hashDir(tpl);
    entries.push({ id, kind: 'dsh-extension', path: `plugins/${id}`, sha256: oldSha[id] });
  }
  let idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };
  const ctl = { downloads: [], published: false };
  const market = createExtMarket({
    dir,
    registry,
    ...(extGroups ? { extGroups } : {}),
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
  async function installAll() {
    for (const id of ids) {
      const one = await market.install(id);
      assert.equal(one.ok, true, `${id} 初始安装失败：${one.message}`);
    }
  }
  return { dir, clientStore, registry, market, ctl, oldSha, publishNew, installAll };
}

function missingGate(missingById, calls = []) {
  return (id) => {
    calls.push(id);
    const missing = missingById[id];
    if (!missing || !missing.length) return { ok: true, id, missing: [] };
    return {
      ok: false, reason: 'strict_required', id, missing: [...missing],
      message: `缺 ${missing.length} 项必填，严格模式下不能启用：${missing.join('、')}`,
    };
  };
}

const ids = (r) => r.results.map((x) => x.id).sort();

test('严格开 + 已装缺必填：该条 ok:false、skipped:strict-required、不下载、不改启用状态', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { enableGate: missingGate({ alpha: ['apiKey', 'baseUrl'] }) });
  assert.equal(out.ok, false, '被闸条目不得算 ok:true');
  assert.equal(out.results.length, 1);
  const row = out.results[0];
  assert.equal(row.id, 'alpha');
  assert.equal(row.ok, false);
  assert.equal(row.reason, 'strict_required');
  assert.equal(row.skipped, 'strict-required');
  assert.deepEqual(row.missing, ['apiKey', 'baseUrl']);
  assert.match(row.message, /严格模式下不能启用/);
  assert.deepEqual(r.ctl.downloads, [], '被闸者不许下载');
  assert.equal(r.clientStore.get('ext:alpha').enabled, true, '启用状态不动（仍是更新前状态）');
  const after = r.registry.list().find((e) => e.id === 'alpha');
  assert.match(fs.readFileSync(join(after.dir, 'server.mjs'), 'utf8'), /\/\/ old/, '已装内容没被替换成新版');
  assert.match(out.message, /0 个|1 个没成功/);
});

test('严格开 + 必填齐全（闸 ok:true）：正常更新', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.updateAll([], { enableGate: missingGate({}, calls) });
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(calls, ['alpha', 'alpha'], '逐条过闸：updateAll 前置闸 + installInner 纵深闸（批20·225 双层）');
  assert.deepEqual(ids(out), ['alpha']);
  assert.equal(out.results[0].ok, true);
  assert.deepEqual(r.ctl.downloads, ['alpha']);
  const alphaAfter = r.registry.list().find((e) => e.id === 'alpha');
  assert.match(fs.readFileSync(join(alphaAfter.dir, 'server.mjs'), 'utf8'), /\/\/ new/, '正常更新者应换成新版');
});

test('严格关（闸放行）：缺必填仍照常更新（旧行为不变）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { enableGate: () => ({ ok: true, id: 'alpha', missing: [] }) });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.results[0].ok, true);
  assert.deepEqual(r.ctl.downloads, ['alpha']);
});

test('混合批量：一条被闸、一条成功 → 计数 / message / ok 正确，后条不中断', async () => {
  const r = await rig({ ids: ['alpha', 'beta'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { enableGate: missingGate({ alpha: ['apiKey'] }) });
  assert.equal(out.ok, false);
  const byId = new Map(out.results.map((x) => [x.id, x]));
  assert.equal(byId.get('alpha').ok, false);
  assert.equal(byId.get('alpha').skipped, 'strict-required');
  assert.equal(byId.get('beta').ok, true);
  assert.deepEqual(r.ctl.downloads, ['beta'], '被闸条目不下载，其余照常');
  assert.match(out.message, /更新 1 个，1 个没成功/);
  const betaDir = r.registry.list().find((e) => e.id === 'beta');
  assert.match(fs.readFileSync(join(betaDir.dir, 'server.mjs'), 'utf8'), /\/\/ new/, 'beta 应已换成新版');
  const alphaDir = r.registry.list().find((e) => e.id === 'alpha');
  assert.match(fs.readFileSync(join(alphaDir.dir, 'server.mjs'), 'utf8'), /\/\/ old/, 'alpha 保持旧版');
});

test('显式 ids 过滤 + 闸：只处理选中条目', async () => {
  const r = await rig({ ids: ['alpha', 'beta'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.updateAll(['alpha'], { enableGate: missingGate({ alpha: ['apiKey'] }, calls) });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, ['alpha'], '未选中的 beta 不该过闸/更新');
  assert.deepEqual(ids(out), ['alpha']);
  assert.deepEqual(r.ctl.downloads, []);
});

test('不传 enableGate：行为与旧版一致（缺必填也照常更新）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.equal(out.ok, true, out.message);
  assert.equal(out.results[0].ok, true);
  assert.deepEqual(r.ctl.downloads, ['alpha']);
});

test('W3 008 warnings 透传与严格模式互不影响：ok:true + warnings 仍计入更新成功', async () => {
  const r = await rig({
    ids: ['alpha'],
    extGroups: { add: () => { throw new Error('组写失败'); } },
  });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], { enableGate: () => ({ ok: true, id: 'alpha', missing: [] }) });
  assert.equal(out.ok, true, out.message);
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, true);
  assert.equal(row.reason, '');
  assert.equal(row.skipped, undefined);
  assert.ok(Array.isArray(row.warnings) && row.warnings.length >= 1, 'warnings 要随结果行透传');
  assert.match(row.warnings[0], /权限组初始化失败/);
});

test('源码契约：host 的 extensions.market.updateAll 路由传 extPanel.enableGate', () => {
  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const at = host.indexOf("case 'extensions.market.updateAll'");
  assert.ok(at > 0, '找不到 updateAll 路由');
  const block = host.slice(at, at + 1200);
  assert.match(block, /enableGate:\s*\(id\)\s*=>\s*extPanel\.enableGate\(id\)/);
  const market = fs.readFileSync(new URL('../ts-src/ext-market.ts', import.meta.url), 'utf8');
  assert.match(market, /skipped:\s*'strict-required'/);
});
