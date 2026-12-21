/**
 * 批20 · 225（220 残余）：`install()` / `installInner()` 接严格模式纵深闸 `enableGate`。
 *
 * 背景：批19 给宿主单件路由 + `installFromSource` + `updateAll` 前置闸加了闸，
 * 但 `install()` 本身不消费 `enableGate`——直接调 `install()` / `installInner()`
 * 的代码路径可绕过严格模式。加固后：`installInner` 在 entry / 撤回校验之后、
 * `resolveVersionEntry` 与手写目录备份之前过闸；被拒直接返回 `{...gate, ok:false}`，
 * 不下载、不备份、不落位、不改启用状态、不写 clientStore；`updateAll` 把
 * `enableGate` 透传进 `installOpts` 形成双层闸；脚本路径不受影响。
 *
 * 跑法：node --test test/b20-ext-install-gate.test.js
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
import { sha256Of } from '../src/ext-script-perms.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-install-gate-'));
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

async function rig({ ids = ['alpha', 'beta'] } = {}) {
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

/** 模拟 ext-panel.enableGate：未安装 id 的 configSpecOf 为空 → missing:[] → 放行 */
function realStyleGate(registry, calls = []) {
  return (id) => {
    calls.push(id);
    const spec = registry.configSpecOf(id);
    if (!spec || !spec.length) return { ok: true, id, missing: [] };
    return {
      ok: false, reason: 'strict_required', id, missing: ['apiKey'],
      message: '缺 1 项必填，严格模式下不能启用：apiKey',
    };
  };
}

const bodyOf = (r, id) => {
  const row = r.registry.list().find((e) => e.id === id);
  return fs.readFileSync(join(row.dir, 'server.mjs'), 'utf8');
};

// ---------------------------------------------------------------- 1. 拒闸

test('1 直接 install + 拒闸：返回字段完整、不下载、不备份、内容/版本/启用状态不变', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  const beforeRow = r.registry.list().find((e) => e.id === 'alpha');
  const beforeVersion = beforeRow?.manifest?.version ?? beforeRow?.source?.version ?? null;
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.install('alpha', { enableGate: missingGate({ alpha: ['apiKey', 'baseUrl'] }, calls) });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'strict_required');
  assert.deepEqual(out.missing, ['apiKey', 'baseUrl'], 'missing 必须透出');
  assert.match(out.message, /严格模式下不能启用/);
  assert.match(out.message, /apiKey、baseUrl/, 'message 含缺失项');
  assert.deepEqual(calls, ['alpha'], '闸按 id 调用一次');
  assert.deepEqual(r.ctl.downloads, [], '被拒者不许下载');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/, '已装内容没被替换');
  assert.equal(r.clientStore.get('ext:alpha').enabled, true, '启用记录未变');
  const afterRow = r.registry.list().find((e) => e.id === 'alpha');
  assert.equal(afterRow.dir, beforeRow.dir);
  assert.equal(afterRow?.manifest?.version ?? afterRow?.source?.version ?? null, beforeVersion, '版本未变');
  assert.equal(fs.existsSync(join(r.dir, 'backups')), false, '被拒者不应产生任何备份目录');
});

test('1b 拒闸对 foreign 手写目录：连备份都不做（闸在备份之前）', async () => {
  const r = await rig({ ids: ['alpha'] });
  // 手写目录（无 .source.json）：takeOver 才备份，但拒闸应先于备份
  const foreignDir = join(r.registry.rootDir ?? r.registry.pathOf('alpha'));
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(join(foreignDir, 'plugin.json'), manifest('alpha'), 'utf8');
  const out = await r.market.install('alpha', {
    takeOver: true,
    enableGate: missingGate({ alpha: ['apiKey'] }),
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'strict_required');
  assert.equal(fs.existsSync(join(r.dir, 'backups')), false, '闸先于备份，不许产生备份目录');
  assert.equal(fs.readFileSync(join(foreignDir, 'plugin.json'), 'utf8'), manifest('alpha'), '手写目录原样保留');
});

// ---------------------------------------------------------------- 2. 放行

test('2 闸放行 ok:true：install 正常更新（下载 1 次、内容换成新版）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.install('alpha', { enableGate: missingGate({}, calls) });
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(calls, ['alpha']);
  assert.deepEqual(r.ctl.downloads, ['alpha'], '放行者正常下载一次');
  assert.match(bodyOf(r, 'alpha'), /\/\/ new/, '内容应更新为新版');
});

// ---------------------------------------------------------------- 3. 首次安装

test('3 首次安装 + 真实风格闸（未装 → missing 空 → ok）：不被误伤', async () => {
  const r = await rig({ ids: ['alpha'] });
  const calls = [];
  const out = await r.market.install('alpha', { enableGate: realStyleGate(r.registry, calls) });
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(calls, ['alpha']);
  assert.equal(r.registry.list().some((e) => e.id === 'alpha'), true, '首次安装应落位成功');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
  assert.equal(r.clientStore.get('ext:alpha').enabled, true);
});

// ---------------------------------------------------------------- 4. 旧行为

test('4 不传 enableGate：行为与旧版一致（正常下载/更新）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.install('alpha');
  assert.equal(out.ok, true, out.message);
  assert.deepEqual(r.ctl.downloads, ['alpha']);
  assert.match(bodyOf(r, 'alpha'), /\/\/ new/);
});

// ---------------------------------------------------------------- 5. updateAll 透传

test('5 updateAll 把 enableGate 透传进 installOpts：前置放行但 installInner 拒闸时仍拦（双层）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  let n = 0;
  const gate = (id) => {
    calls.push(id);
    n += 1;
    // 第 1 次是 updateAll 前置逐条闸（放行），第 2 次是 installInner 纵深闸（拒绝）
    if (n === 1) return { ok: true, id, missing: [] };
    return {
      ok: false, reason: 'strict_required', id, missing: ['apiKey'],
      message: '缺 1 项必填，严格模式下不能启用：apiKey',
    };
  };
  const out = await r.market.updateAll([], { enableGate: gate });
  assert.equal(out.ok, false, '被纵深闸拦下不得算 ok:true');
  assert.deepEqual(calls, ['alpha', 'alpha'], 'updateAll 前置闸 + installInner 各过一次');
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, false);
  assert.equal(row.reason, 'strict_required');
  assert.match(row.message, /严格模式下不能启用/);
  assert.deepEqual(r.ctl.downloads, [], '纵深闸拒绝后不许下载');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/, '内容保持旧版');
  assert.equal(r.clientStore.get('ext:alpha').enabled, true, '启用状态未变');
});

test('6 源码契约：installInner 解构 enableGate、updateAll installOpts 透传、install 整包透传 opts', () => {
  const market = fs.readFileSync(new URL('../ts-src/ext-market.ts', import.meta.url), 'utf8');
  assert.match(market, /async function installInner\([^)]*enableGate = null/, 'installInner opts 解构须含 enableGate = null');
  assert.match(market, /typeof enableGate === 'function'[\s\S]{0,400}await enableGate\(key\)/, 'installInner 须过闸且兼容异步');
  assert.match(market, /\{ \.\.\.gate, ok: false \}/, '拒闸须原样透出 gate 字段');
  const updateAt = market.indexOf('async function updateAll(');
  assert.ok(updateAt > 0);
  const updateBlock = market.slice(updateAt, updateAt + 1200);
  assert.match(updateBlock, /typeof enableGate === 'function' \? \{ enableGate \} : \{\}/, 'installOpts 须透传 enableGate');
  const installAt = market.indexOf('async function install(id, opts');
  assert.ok(installAt > 0);
  const installBlock = market.slice(installAt, installAt + 1600);
  assert.match(installBlock, /installInner\(key, opts, idx\)/, 'install 须把 opts（含 enableGate）整体传给 installInner');
  assert.ok(!/enableGate/.test(installBlock), 'install 不对 script 路径做前置闸（脚本 id 不适用 EXT_ID_RE）');
});

// ---------------------------------------------------------------- 6. Promise / 抛错

test('7 gate 返回 Promise：resolve {ok:false} 拒绝、resolve {ok:true} 放行', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];

  const rejected = await r.market.install('alpha', {
    enableGate: async (id) => ({
      ok: false, reason: 'strict_required', id, missing: ['apiKey'],
      message: '缺 1 项必填，严格模式下不能启用：apiKey',
    }),
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'strict_required');
  assert.deepEqual(rejected.missing, ['apiKey']);
  assert.match(rejected.message, /apiKey/);
  assert.deepEqual(r.ctl.downloads, [], 'Promise 拒闸也不许下载');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);

  const allowed = await r.market.install('alpha', {
    enableGate: async (id) => ({ ok: true, id, missing: [] }),
  });
  assert.equal(allowed.ok, true, allowed.message);
  assert.deepEqual(r.ctl.downloads, ['alpha']);
  assert.match(bodyOf(r, 'alpha'), /\/\/ new/);
});

test('8 gate 抛错 / 异步 reject：保守拒绝（gate_failed），不下载不落盘不改启用', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];

  const syncThrow = await r.market.install('alpha', {
    enableGate: () => { throw new Error('gate boom'); },
  });
  assert.equal(syncThrow.ok, false);
  assert.equal(syncThrow.reason, 'gate_failed');
  assert.match(syncThrow.message, /保守拒绝/);
  assert.match(syncThrow.message, /gate boom/);
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
  assert.equal(r.clientStore.get('ext:alpha').enabled, true);

  const asyncThrow = await r.market.install('alpha', {
    enableGate: async () => { throw new Error('gate async boom'); },
  });
  assert.equal(asyncThrow.ok, false);
  assert.equal(asyncThrow.reason, 'gate_failed');
  assert.match(asyncThrow.message, /gate async boom/);
  assert.deepEqual(r.ctl.downloads, [], '异步抛错也不许下载');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
});

// ---------------------------------------------------------------- 7. 脚本路径

const SCRIPT_SRC = `
export function createActions({ api }) {
  return { async ping() { return { ok: true, message: 'pong' }; } };
}
`;
const SCRIPT_SHA = sha256Of(Buffer.from(SCRIPT_SRC, 'utf8'));

test('9 脚本路径不因 enableGate 被误拒（含不以字母开头的脚本 id），且闸不被调用', async () => {
  const home = tmpHome();
  const clientStore = createClientStore({ dir: home });
  const registry = createExtRegistry({
    dir: home, secrets: createExtSecrets({ dir: home }), clientStore,
  });
  const scripts = ['daily', '9cron'].map((id) => ({
    id,
    name: `脚本${id}`,
    version: '1.0.0',
    url: `https://raw.githubusercontent.com/o/r/main/scripts/${id}/index.mjs`,
    sha256: SCRIPT_SHA,
    size: Buffer.byteLength(SCRIPT_SRC),
    permissions: [],
  }));
  const downloads = [];
  const market = createExtMarket({
    dir: home,
    registry,
    clientStore,
    scriptCfg: () => ({}),
    fetchText: async () => JSON.stringify({ repo: 'o/r', plugins: [], scripts }),
    downloadScript: async (entry) => {
      downloads.push(entry.id);
      return Buffer.from(SCRIPT_SRC, 'utf8');
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const calls = [];
  /** 若被误用于脚本路径：'9cron' 会因 EXT_ID_RE 不过得 bad_id，'daily' 也会被拒 */
  const gate = (id) => {
    calls.push(id);
    return { ok: false, reason: 'strict_required', id, missing: ['apiKey'], message: '拒绝' };
  };
  for (const id of ['daily', '9cron']) {
    const first = await market.install(id, { enableGate: gate });
    assert.equal(first.ok, false);
    assert.equal(first.reason, 'needs_scope_confirm', '脚本确认流程不受闸影响');
    const second = await market.install(id, { confirmScopes: true, enableGate: gate });
    assert.equal(second.ok, true, `${id} 脚本安装应成功：${second.message}`);
    assert.equal(second.kind, 'script');
    assert.equal(fs.readFileSync(join(home, 'scripts', id, 'index.mjs'), 'utf8'), SCRIPT_SRC);
  }
  assert.deepEqual(calls, [], '脚本路径不消费 enableGate');
  assert.deepEqual(downloads, ['daily', '9cron']);
});
