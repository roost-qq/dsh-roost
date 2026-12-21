/**
 * 批21 · 227（225 残余）：严格模式闸异步一致性。
 *
 * 背景：批19/20 后 `installInner` 已 `await enableGate` 并兜底异常，但
 *   · `updateAll` 前置逐条闸仍是同步调用：异步拒闸不等待（由 installInner 兜底，
 *     结果缺 `skipped:'strict-required'`），同步抛错直接中断整批；
 *   · `installFromSource` 闸仍是同步调用且此路径没有第二道闸：异步闸被绕过，
 *     同步抛错直接抛出。
 * 加固后：两处均 `await enableGate` + try/catch；`updateAll` 异常按保守拒绝记
 * `gate_failed`（`skipped:'strict-required'`）并继续后续行；`installFromSource`
 * 异常返回 `{ok:false, reason:'gate_failed', id, message}`，不落位、不写令牌。
 * 同步闸 / 无闸 / 双层调用计数 / 脚本路径行为不变。
 *
 * 跑法：node --test test/b21-ext-gate-async.test.js（需先 npm run build:ts）
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import {
  createExtRegistry, createExtSecrets, createClientStore,
  MANIFEST_FILE, SOURCE_FILE,
} from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { hashDir, extractTarGz, pickSubtree, writeFiles } from '../src/ext-bundle.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-gate-async-'));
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

/* ------------------------------------------------------------------------- */
/* 市场夹具（复用 b20-ext-install-gate.test.js 的 rig）                         */
/* ------------------------------------------------------------------------- */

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

const bodyOf = (r, id) => {
  const row = r.registry.list().find((e) => e.id === id);
  return fs.readFileSync(join(row.dir, 'server.mjs'), 'utf8');
};

/* ------------------------------------------------------------------------- */
/* 源码直装夹具（精简版 ext-source-install.test.js 的 makeRig）                  */
/* ------------------------------------------------------------------------- */

function tarHeader(name, size, { prefix = '', type = '0' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 100, 'utf8');
  h.write('0000644\0', 100, 8);
  h.write('0000000\0', 108, 8);
  h.write('0000000\0', 116, 8);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12);
  h.write('00000000000\0', 136, 12);
  h.write('        ', 148, 8);
  h.write(type, 156, 1);
  h.write('ustar\0', 257, 6);
  h.write('00', 263, 2);
  if (prefix) h.write(prefix.slice(0, 155), 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}

function makeTar(files) {
  const parts = [];
  for (const [rel, content] of Object.entries(files)) {
    const buf = Buffer.from(content, 'utf8');
    const norm = rel.replace(/\\/g, '/');
    let name = norm;
    let prefix = '';
    if (Buffer.byteLength(norm) > 100) {
      const segs = norm.split('/');
      prefix = segs.slice(0, -1).join('/');
      name = segs.at(-1);
    }
    parts.push(tarHeader(name, buf.length, { prefix }), buf, Buffer.alloc((512 - (buf.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

async function sourceRig({ id = 'srcext' } = {}) {
  const home = tmpHome();
  const clientStore = createClientStore({ dir: home });
  const secrets = createExtSecrets({ dir: home });
  const registry = createExtRegistry({ dir: home, secrets, clientStore });
  const m = JSON.parse(manifest(id));
  m.version = '1.2.3';
  const gz = gzipSync(makeTar({
    'repo-main/plugin.json': `${JSON.stringify(m, null, 2)}\n`,
    'repo-main/server.mjs': '// server\n',
  }));
  const ctl = { downloads: 0, fetchCommit: 0 };
  const market = createExtMarket({
    dir: home, registry, clientStore,
    download: async (entry, dest) => {
      ctl.downloads += 1;
      const files = pickSubtree(extractTarGz(gz, { strip: 1 }), entry?.path || '');
      if (!files.size) throw new Error('分发包为空');
      await writeFiles(dest, files, { rejectSkips: true });
      return files.size;
    },
    fetchText: async () => JSON.stringify({ schema: 1, repo: 'o/r', branch: 'main', plugins: [] }),
    extGroups: { add: () => {}, remove: () => {} },
    extPatch: { render: (ids) => ({ ok: true, ids }) },
    capStore: null,
    marketCfg: () => ({}),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return { home, registry, clientStore, secrets, market, ctl, id };
}

/* ------------------------------------------------------------------------- */
/* 一、updateAll 前置逐条闸                                                    */
/* ------------------------------------------------------------------------- */

test('1 updateAll + 异步拒闸：skipped:strict-required / missing / message 完整，不下载，其余行正常', async () => {
  const r = await rig({ ids: ['alpha', 'beta'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.updateAll([], {
    enableGate: async (id) => {
      calls.push(id);
      if (id === 'alpha') {
        return { ok: false, reason: 'strict_required', missing: ['token'], message: '缺配置' };
      }
      return { ok: true, id, missing: [] };
    },
  });
  assert.equal(out.ok, false);
  const alpha = out.results.find((x) => x.id === 'alpha');
  assert.equal(alpha.ok, false);
  assert.equal(alpha.reason, 'strict_required');
  assert.equal(alpha.skipped, 'strict-required');
  assert.deepEqual(alpha.missing, ['token'], 'missing 必须透出');
  assert.equal(alpha.message, '缺配置');
  assert.equal(alpha.name, 'alpha');
  assert.equal(calls.includes('alpha'), true, '闸被调用');
  const beta = out.results.find((x) => x.id === 'beta');
  assert.equal(beta.ok, true, beta.message);
  assert.deepEqual(r.ctl.downloads, ['beta'], '被拒者不下载，其余照常');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/, 'alpha 保持旧版');
  assert.match(bodyOf(r, 'beta'), /\/\/ new/, 'beta 已更新');
  assert.equal(r.clientStore.get('ext:alpha').enabled, true, '启用状态未变');
});

test('2 updateAll + 异步放行闸：正常更新成功，闸按 id 调用（双层两次）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.updateAll([], {
    enableGate: async (id) => {
      calls.push(id);
      return { ok: true, missing: [] };
    },
  });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.results[0].ok, true);
  assert.deepEqual(r.ctl.downloads, ['alpha']);
  assert.deepEqual(calls, ['alpha', 'alpha'], '前置闸 + installInner 纵深闸各一次');
  assert.match(bodyOf(r, 'alpha'), /\/\/ new/);
});

test('3 updateAll + 异步 reject 闸：不抛出，记 gate_failed，后续行仍被处理', async () => {
  const r = await rig({ ids: ['alpha', 'beta'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], {
    enableGate: async (id) => {
      if (id === 'alpha') throw new Error('boom');
      return { ok: true, id, missing: [] };
    },
  });
  assert.equal(out.ok, false);
  const alpha = out.results.find((x) => x.id === 'alpha');
  assert.equal(alpha.ok, false);
  assert.equal(alpha.reason, 'gate_failed');
  assert.equal(alpha.skipped, 'strict-required');
  assert.match(alpha.message, /boom/);
  assert.match(alpha.message, /严格模式闸检查失败/);
  const beta = out.results.find((x) => x.id === 'beta');
  assert.equal(beta.ok, true, '后续行不被一行异常中断');
  assert.deepEqual(r.ctl.downloads, ['beta']);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
  assert.match(bodyOf(r, 'beta'), /\/\/ new/);
});

test('4 updateAll + 同步抛错闸：不冒泡出 updateAll，记 gate_failed，后续行正常', async () => {
  const r = await rig({ ids: ['alpha', 'beta'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.updateAll([], {
    enableGate: (id) => {
      if (id === 'alpha') throw new Error('boom2');
      return { ok: true, id, missing: [] };
    },
  });
  assert.equal(out.ok, false);
  const alpha = out.results.find((x) => x.id === 'alpha');
  assert.equal(alpha.ok, false);
  assert.equal(alpha.reason, 'gate_failed');
  assert.equal(alpha.skipped, 'strict-required');
  assert.match(alpha.message, /boom2/);
  const beta = out.results.find((x) => x.id === 'beta');
  assert.equal(beta.ok, true);
  assert.deepEqual(r.ctl.downloads, ['beta']);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
});

test('5 updateAll + 同步拒闸回归：字段与批20 一致，双层调用计数不变', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.updateAll([], {
    enableGate: (id) => {
      calls.push(id);
      return {
        ok: false, reason: 'strict_required', id, missing: ['apiKey', 'baseUrl'],
        message: '缺 2 项必填，严格模式下不能启用：apiKey、baseUrl',
      };
    },
  });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, ['alpha'], '前置闸拒绝后不再进 install');
  const row = out.results[0];
  assert.equal(row.ok, false);
  assert.equal(row.reason, 'strict_required');
  assert.equal(row.skipped, 'strict-required');
  assert.deepEqual(row.missing, ['apiKey', 'baseUrl']);
  assert.match(row.message, /apiKey、baseUrl/);
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);

  const r2 = await rig({ ids: ['alpha'] });
  await r2.installAll();
  await r2.publishNew();
  r2.ctl.downloads = [];
  const calls2 = [];
  const okOut = await r2.market.updateAll([], {
    enableGate: (id) => {
      calls2.push(id);
      return { ok: true, id, missing: [] };
    },
  });
  assert.equal(okOut.ok, true, okOut.message);
  assert.deepEqual(calls2, ['alpha', 'alpha'], '同步闸下仍每行两次');
  assert.deepEqual(r2.ctl.downloads, ['alpha']);
});

/* ------------------------------------------------------------------------- */
/* 二、installFromSource 闸                                                    */
/* ------------------------------------------------------------------------- */

test('6 installFromSource + 异步拒闸：{...gate, ok:false} 保留 reason/missing/message，不落位', async () => {
  const r = await sourceRig();
  const calls = [];
  const out = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    fetchCommit: async () => { r.ctl.fetchCommit += 1; return { sha: 'a'.repeat(40) }; },
    enableGate: async (id) => {
      calls.push(id);
      return { ok: false, reason: 'strict_required', id, missing: ['apiKey'], message: '缺 apiKey' };
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'strict_required');
  assert.deepEqual(out.missing, ['apiKey'], 'missing 必须保留');
  assert.equal(out.message, '缺 apiKey');
  assert.equal(out.id, 'srcext');
  assert.deepEqual(calls, ['srcext'], '闸按 id 调用一次');
  assert.equal(r.ctl.fetchCommit, 0, '拒闸后不再解析 commit');
  assert.equal(r.registry.read('srcext'), null, '不得落位');
  assert.equal(r.clientStore.get('ext:srcext'), null, '不得写令牌');
  assert.equal(r.secrets.read('srcext'), null);
  assert.equal(fs.existsSync(join(r.home, 'extensions', 'srcext')), false);
  assert.equal(fs.existsSync(join(r.home, 'backups')), false);
});

test('7 installFromSource + 异步放行闸：闸通过后流程继续并落位成功', async () => {
  const r = await sourceRig();
  const calls = [];
  const out = await r.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    enableGate: async (id) => { calls.push(id); return { ok: true, missing: [] }; },
  });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.id, 'srcext');
  assert.deepEqual(calls, ['srcext']);
  assert.equal(r.ctl.downloads, 1, '放行后正常下载');
  assert.equal(r.registry.read('srcext')?.id, 'srcext');
  const src = JSON.parse(fs.readFileSync(join(r.home, 'extensions', 'srcext', SOURCE_FILE), 'utf8'));
  assert.equal(src.kind, 'git');
});

test('8 installFromSource + 异步 reject / 同步 throw：均返回 gate_failed，不抛出、不落位', async () => {
  const r1 = await sourceRig();
  const asyncOut = await r1.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    fetchCommit: async () => { r1.ctl.fetchCommit += 1; return { sha: 'a'.repeat(40) }; },
    enableGate: async () => { throw new Error('async gate boom'); },
  });
  assert.equal(asyncOut.ok, false);
  assert.equal(asyncOut.reason, 'gate_failed');
  assert.equal(asyncOut.id, 'srcext');
  assert.match(asyncOut.message, /保守拒绝安装/);
  assert.match(asyncOut.message, /async gate boom/);
  assert.equal(r1.ctl.fetchCommit, 0);
  assert.equal(r1.registry.read('srcext'), null);
  assert.equal(r1.clientStore.get('ext:srcext'), null);

  const r2 = await sourceRig();
  const syncOut = await r2.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    enableGate: () => { throw new Error('sync gate boom'); },
  });
  assert.equal(syncOut.ok, false);
  assert.equal(syncOut.reason, 'gate_failed');
  assert.equal(syncOut.id, 'srcext');
  assert.match(syncOut.message, /sync gate boom/);
  assert.equal(r2.registry.read('srcext'), null);
  assert.equal(r2.clientStore.get('ext:srcext'), null);
  assert.equal(fs.existsSync(join(r2.home, 'extensions', 'srcext')), false);
});

/* ------------------------------------------------------------------------- */
/* 三、源码静态护栏                                                            */
/* ------------------------------------------------------------------------- */

test('9 源码契约：updateAll 前置闸与 installFromSource 闸均 await enableGate 并 try/catch', () => {
  const src = fs.readFileSync(new URL('../ts-src/ext-market.ts', import.meta.url), 'utf8');
  const updateAt = src.indexOf('async function updateAll(');
  assert.ok(updateAt > 0);
  const updateBlock = src.slice(updateAt, src.indexOf('async function ', updateAt + 10));
  assert.match(updateBlock, /try \{\s*gate = await enableGate\(row\.id\);\s*\} catch/, 'updateAll 前置闸须 await + try/catch');
  assert.match(updateBlock, /reason: 'gate_failed'/, 'updateAll 闸异常须记 gate_failed');
  assert.doesNotMatch(updateBlock, /const gate = enableGate\(/, 'updateAll 不得再同步直调闸');

  const sourceAt = src.indexOf('async function installFromSource(');
  assert.ok(sourceAt > 0);
  const sourceBlock = src.slice(sourceAt, src.indexOf('async function ', sourceAt + 10));
  assert.match(sourceBlock, /try \{\s*gate = await enableGate\(id\);\s*\} catch/, 'installFromSource 闸须 await + try/catch');
  assert.match(sourceBlock, /reason: 'gate_failed'/, 'installFromSource 闸异常须返回 gate_failed');
  assert.doesNotMatch(sourceBlock, /const gate = enableGate\(/, 'installFromSource 不得再同步直调闸');
});
