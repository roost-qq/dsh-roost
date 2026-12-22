/**
 * 批24 · 239（231 后端 P3 三项）：B-05 / B-06 / B-08。
 *
 *  B-05 `autotelic-exec.ts` `settle()`：`blocked` 终态落账本为 `blocked`（不再混进 `abandoned`）；
 *       done/failed/aborted/rejected 映射保持。
 *  B-06 `ext-market.ts` 纵深闸结果补 `skipped:'strict-required'`：`installInner` / `installFromSource`
 *       的拒闸与闸异常两处均带，且保留 gate 的 reason/missing/message；`updateAll` 双层场景透传。
 *  B-08 `autotelic.ts` / `host.ts` 旧式无快照 steps-only 工单边界固化：行为不改（legacy 路径
 *       不受 216 房间/窗口签名/等待名单守卫保护），用测试固定边界并由源码契约钉住注释。
 *
 * 跑法：node --test test/b24-audit-p3-backend.test.js（需先 npm run build:ts）
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { createExecV5 } from '../src/autotelic-exec.js';
import { createAutotelic, WAITING_FILE } from '../src/autotelic.js';
import { TAG_VOCAB } from '../src/autotelic-plan.js';
import {
  createExtRegistry, createExtSecrets, createClientStore,
} from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { hashDir, extractTarGz, pickSubtree, writeFiles } from '../src/ext-bundle.js';

const goodTag = TAG_VOCAB[0].tag;
const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-b24-audit-p3-'));
  HOMES.push(d);
  return d;
}

function freshDir() {
  return tmpHome();
}

/* ------------------------------------------------------------------------- */
/* 一、B-05 账本 blocked 终态（autotelic-exec settle）                          */
/* ------------------------------------------------------------------------- */

function fakeBook() {
  const calls = { max: [], added: [], closed: [] };
  return {
    calls,
    book: {
      setMaxActive: (n) => { calls.max.push(n); },
      addTask: (t) => { calls.added.push(t); return { ok: true, task: { id: `bk-${calls.added.length}` } }; },
      close: (id, status, why) => { calls.closed.push({ id, status, why }); },
    },
  };
}

const baseTicket = (steps, extra = {}) => ({
  id: 'b24-t-1', intent: '整理笔记', tag: goodTag, steps,
  budget: { maxSteps: 4, timeoutMs: 5000 }, ownerSide: false, ...extra,
});

test('1 B-05 settle(blocked)：账本 close 第 2 参为 blocked，why 保留 [blocked] 原文（修前红）', async () => {
  const { calls, book } = fakeBook();
  const ex = createExecV5({
    settings: () => ({ maxTasksActive: 5 }),
    book,
    hooks: { execStep: async () => { throw new Error('blocked 单不应执行任何一步'); } },
    log: {},
  });
  const r = await ex.run(baseTicket([{ desc: '读一遍笔记', level: 'read-only' }]), {
    verify: async () => ({ ok: false, why: '证据窗口签名已变化（b24 测试）' }),
  });
  assert.equal(r.status, 'blocked');
  assert.equal(calls.closed.length, 1, '终态必须落账本一次');
  assert.equal(calls.closed[0].id, 'bk-1');
  assert.equal(calls.closed[0].status, 'blocked', 'blocked 不得再记成 abandoned');
  assert.equal(calls.closed[0].why, '[blocked] 证据窗口签名已变化（b24 测试）', 'why 原文格式保持 [status] why');
  assert.deepEqual(calls.max, [5], 'setMaxActive 调用保持');
  assert.equal(calls.added.length, 1, 'addTask 调用保持');
  assert.equal(calls.added[0].title, '整理笔记');
});

test('2 B-05 保持型：done→done、failed→failed、aborted/rejected→abandoned', async () => {
  const runCase = async (name, steps, { execStep, extra = {} } = {}) => {
    const { calls, book } = fakeBook();
    const ex = createExecV5({
      book,
      hooks: { execStep: execStep || (async () => ({ ok: true, observation: '做完了' })) },
      log: {},
    });
    await ex.run(baseTicket(steps, extra));
    return { name, calls, closed: calls.closed[0] };
  };

  const done = await runCase('done', [{ desc: '读笔记', level: 'read-only' }]);
  assert.equal(done.closed.status, 'done');
  assert.match(done.closed.why, /^\[done\] /);

  const failed = await runCase('failed', [{ desc: '读笔记', level: 'read-only' }], {
    execStep: async () => ({ ok: false, observation: '读失败了' }),
  });
  assert.equal(failed.closed.status, 'failed');
  assert.match(failed.closed.why, /^\[failed\] /);

  const aborted = await runCase('aborted', [
    { desc: '读笔记一', level: 'read-only' },
    { desc: '读笔记二', level: 'read-only' },
  ], { extra: { budget: { maxSteps: 1, timeoutMs: 5000 } } });
  assert.equal(aborted.closed.status, 'abandoned', '步数预算耗尽 aborted → abandoned');
  assert.match(aborted.closed.why, /^\[aborted\] /);

  const rejected = await runCase('rejected', [{ desc: '修改 host.json 端口', level: 'write-data' }]);
  assert.equal(rejected.closed.status, 'abandoned', '硬禁区 rejected → abandoned');
  assert.match(rejected.closed.why, /^\[rejected\] /);

  /** 确认队列取消 → aborted → abandoned 保持 */
  const { calls: cancelCalls, book: cancelBook } = fakeBook();
  const exCancel = createExecV5({ book: cancelBook, log: {} });
  await exCancel.run(baseTicket([{ desc: '给主人说一句', level: 'touch-owner' }], { id: 'b24-cancel', ownerSide: true }));
  const c = exCancel.cancel('b24-cancel');
  assert.equal(c.status, 'aborted');
  assert.equal(cancelCalls.closed[0].status, 'abandoned');
  assert.match(cancelCalls.closed[0].why, /^\[aborted\] /);
});

/* ------------------------------------------------------------------------- */
/* 二、B-06 市场纵深闸结果补 skipped:'strict-required'                         */
/* ------------------------------------------------------------------------- */

const manifest = (id) => JSON.stringify({
  api: 1, kind: 'dsh-extension', id, serverName: id,
  name: `扩展${id}`, description: '说明', transport: 'stdio',
  command: 'node', args: ['server.mjs'],
}, null, 2) + '\n';
const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

function writeTree(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    fs.mkdirSync(join(p, '..'), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
}

async function rig({ ids = ['alpha', 'beta'] } = {}) {
  const dir = tmpHome();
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
  return { dir, clientStore, registry, market, ctl, publishNew, installAll };
}

const bodyOf = (r, id) => {
  const row = r.registry.list().find((e) => e.id === id);
  return fs.readFileSync(join(row.dir, 'server.mjs'), 'utf8');
};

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

test('3 B-06 install() 同步拒闸：skipped:strict-required 且 reason/missing/message 保留（修前红）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  const out = await r.market.install('alpha', {
    enableGate: (id) => {
      calls.push(id);
      return {
        ok: false, reason: 'strict_required', id, missing: ['apiKey', 'baseUrl'],
        message: '缺 2 项必填，严格模式下不能启用：apiKey、baseUrl',
      };
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.skipped, 'strict-required', '纵深闸拒闸须带 skipped');
  assert.equal(out.reason, 'strict_required');
  assert.deepEqual(out.missing, ['apiKey', 'baseUrl'], 'missing 保留');
  assert.match(out.message, /apiKey、baseUrl/, 'message 保留');
  assert.deepEqual(calls, ['alpha']);
  assert.deepEqual(r.ctl.downloads, [], '被拒者不下载');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
  assert.equal(r.clientStore.get('ext:alpha').enabled, true);
});

test('4 B-06 install() 异步拒闸：skipped:strict-required 且 gate 字段完整（修前红）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const out = await r.market.install('alpha', {
    enableGate: async (id) => ({
      ok: false, reason: 'strict_required', id, missing: ['apiKey'], message: '缺 apiKey',
    }),
  });
  assert.equal(out.ok, false);
  assert.equal(out.skipped, 'strict-required');
  assert.equal(out.reason, 'strict_required');
  assert.deepEqual(out.missing, ['apiKey']);
  assert.equal(out.message, '缺 apiKey');
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
});

test('5 B-06 install() 闸同步抛错 / 异步 reject：gate_failed + skipped:strict-required（修前红）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];

  const syncOut = await r.market.install('alpha', {
    enableGate: () => { throw new Error('b24 sync boom'); },
  });
  assert.equal(syncOut.ok, false);
  assert.equal(syncOut.reason, 'gate_failed');
  assert.equal(syncOut.id, 'alpha');
  assert.equal(syncOut.skipped, 'strict-required', '闸异常结果须带 skipped');
  assert.match(syncOut.message, /保守拒绝安装/);
  assert.match(syncOut.message, /b24 sync boom/);
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);

  const asyncOut = await r.market.install('alpha', {
    enableGate: async () => { throw new Error('b24 async boom'); },
  });
  assert.equal(asyncOut.ok, false);
  assert.equal(asyncOut.reason, 'gate_failed');
  assert.equal(asyncOut.skipped, 'strict-required');
  assert.match(asyncOut.message, /b24 async boom/);
  assert.deepEqual(r.ctl.downloads, [], '异步 reject 也不下载');
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
  assert.equal(r.clientStore.get('ext:alpha').enabled, true);
});

test('6 B-06 installFromSource 拒闸（异步/同步）：skipped:strict-required，不落位不备份（修前红）', async () => {
  for (const mode of ['async', 'sync']) {
    const r = await sourceRig();
    const gate = mode === 'async'
      ? async (id) => ({ ok: false, reason: 'strict_required', id, missing: ['apiKey'], message: '缺 apiKey' })
      : (id) => ({ ok: false, reason: 'strict_required', id, missing: ['apiKey'], message: '缺 apiKey' });
    const out = await r.market.installFromSource({ repo: 'owner/name', ref: 'v1.0.0', enableGate: gate });
    assert.equal(out.ok, false, mode);
    assert.equal(out.skipped, 'strict-required', `${mode} 拒闸须带 skipped`);
    assert.equal(out.reason, 'strict_required');
    assert.equal(out.id, 'srcext');
    assert.deepEqual(out.missing, ['apiKey'], 'missing 保留');
    assert.equal(out.message, '缺 apiKey');
    assert.equal(r.registry.read('srcext'), null, '不得落位');
    assert.equal(r.clientStore.get('ext:srcext'), null);
    assert.equal(r.secrets.read('srcext'), null);
    assert.equal(fs.existsSync(join(r.home, 'extensions', 'srcext')), false);
    assert.equal(fs.existsSync(join(r.home, 'backups')), false, '被拒时不产生备份');
  }
});

test('7 B-06 installFromSource 闸异常（同步 throw / 异步 reject）：gate_failed + skipped:strict-required（修前红）', async () => {
  const asyncR = await sourceRig();
  const asyncOut = await asyncR.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    fetchCommit: async () => { asyncR.ctl.fetchCommit += 1; return { sha: 'a'.repeat(40) }; },
    enableGate: async () => { throw new Error('b24 source async boom'); },
  });
  assert.equal(asyncOut.ok, false);
  assert.equal(asyncOut.reason, 'gate_failed');
  assert.equal(asyncOut.id, 'srcext');
  assert.equal(asyncOut.skipped, 'strict-required', '源码闸异常须带 skipped');
  assert.match(asyncOut.message, /保守拒绝安装/);
  assert.match(asyncOut.message, /b24 source async boom/);
  assert.equal(asyncR.ctl.fetchCommit, 0);
  assert.equal(asyncR.registry.read('srcext'), null);
  assert.equal(fs.existsSync(join(asyncR.home, 'extensions', 'srcext')), false);

  const syncR = await sourceRig();
  const syncOut = await syncR.market.installFromSource({
    repo: 'owner/name', ref: 'v1.0.0',
    enableGate: () => { throw new Error('b24 source sync boom'); },
  });
  assert.equal(syncOut.ok, false);
  assert.equal(syncOut.reason, 'gate_failed');
  assert.equal(syncOut.skipped, 'strict-required');
  assert.match(syncOut.message, /b24 source sync boom/);
  assert.equal(syncR.registry.read('srcext'), null);
  assert.equal(fs.existsSync(join(syncR.home, 'backups')), false);
});

test('8 B-06 updateAll 双层（同步计数闸）：前置放行、installInner 拒闸 → 行 skipped:strict-required（修前红）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  let n = 0;
  const out = await r.market.updateAll([], {
    enableGate: (id) => {
      calls.push(id);
      n += 1;
      if (n === 1) return { ok: true, id, missing: [] };
      return {
        ok: false, reason: 'strict_required', id, missing: ['apiKey'],
        message: '缺 1 项必填，严格模式下不能启用：apiKey',
      };
    },
  });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, ['alpha', 'alpha'], '前置闸 + 纵深闸各一次');
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, false);
  assert.equal(row.reason, 'strict_required');
  assert.equal(row.skipped, 'strict-required', '双层场景最终行必须带 skipped');
  assert.match(row.message, /严格模式下不能启用/);
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
});

test('9 B-06 updateAll 双层（异步闸两次结果不同）：纵深闸拒 → 行 skipped:strict-required（修前红）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  let n = 0;
  const out = await r.market.updateAll([], {
    enableGate: async (id) => {
      calls.push(id);
      n += 1;
      await new Promise((res) => setTimeout(res, 1));
      if (n === 1) return { ok: true, id, missing: [] };
      return {
        ok: false, reason: 'strict_required', id, missing: ['baseUrl'],
        message: '缺 1 项必填，严格模式下不能启用：baseUrl',
      };
    },
  });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, ['alpha', 'alpha']);
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, false);
  assert.equal(row.reason, 'strict_required');
  assert.equal(row.skipped, 'strict-required', '异步闸两层结果不同也要带 skipped');
  assert.match(row.message, /严格模式下不能启用/);
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
});

test('10 B-06 updateAll 双层：前置放行、installInner 闸抛错 → 行 gate_failed + skipped:strict-required（修前红）', async () => {
  const r = await rig({ ids: ['alpha'] });
  await r.installAll();
  await r.publishNew();
  r.ctl.downloads = [];
  const calls = [];
  let n = 0;
  const out = await r.market.updateAll([], {
    enableGate: (id) => {
      calls.push(id);
      n += 1;
      if (n === 1) return { ok: true, id, missing: [] };
      throw new Error('b24 inner gate boom');
    },
  });
  assert.equal(out.ok, false);
  assert.deepEqual(calls, ['alpha', 'alpha']);
  const row = out.results.find((x) => x.id === 'alpha');
  assert.equal(row.ok, false);
  assert.equal(row.reason, 'gate_failed');
  assert.equal(row.skipped, 'strict-required', '纵深闸异常结果行也要带 skipped');
  assert.match(row.message, /保守拒绝安装/);
  assert.match(row.message, /b24 inner gate boom/);
  assert.deepEqual(r.ctl.downloads, []);
  assert.match(bodyOf(r, 'alpha'), /\/\/ old/);
});

test('11 B-06 源码契约：installInner 与 installFromSource 闸段异常/拒绝均带 skipped:strict-required（修前红）', () => {
  const src = fs.readFileSync(new URL('../ts-src/ext-market.ts', import.meta.url), 'utf8');
  const innerAt = src.indexOf('async function installInner(');
  assert.ok(innerAt > 0, '找不到 installInner');
  const innerBlock = src.slice(innerAt, src.indexOf('async function ', innerAt + 10));
  assert.ok((innerBlock.match(/skipped: 'strict-required'/g) || []).length >= 2, 'installInner 闸段 catch 与拒闸两处都要带 skipped');

  const sourceAt = src.indexOf('async function installFromSource(');
  assert.ok(sourceAt > 0, '找不到 installFromSource');
  const sourceBlock = src.slice(sourceAt, src.indexOf('async function ', sourceAt + 10));
  assert.ok((sourceBlock.match(/skipped: 'strict-required'/g) || []).length >= 2, 'installFromSource 闸段 catch 与拒闸两处都要带 skipped');
  assert.match(sourceBlock, /skipped: 'strict-required'[\s\S]{0,120}message: `启用闸检查失败/, 'gate_failed 异常返回须带 skipped');
});

/* ------------------------------------------------------------------------- */
/* 三、B-08 旧式无快照 steps-only 工单边界固化（不改行为）                       */
/* ------------------------------------------------------------------------- */

const legacyTicket = (extra = {}) => ({
  id: 'b24-legacy-1', intent: '整理笔记', tag: goodTag,
  steps: [{ desc: '读一遍笔记', level: 'read-only' }],
  budget: { maxSteps: 2, timeoutMs: 1000 }, ownerSide: false,
  /** 批25 · 2C：旧式无快照单须显式 legacy:true（本文件各用例语义仍为「旧式路径行为保持」） */
  legacy: true,
  ...extra,
});

test('12 B-08 legacy steps-only 全空字段工单可执行完成，且不注入 verify/快照（保持型）', async () => {
  const dir = freshDir();
  let got = null;
  let gotOpts = null;
  const executor = {
    async run(ticket, opts) { got = ticket; gotOpts = opts; return { status: 'done' }; },
  };
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), executor, log: () => {} });
  const r = await e.execute(legacyTicket());
  assert.equal(r.ok, true);
  assert.equal(r.status, 'done');
  assert.equal(gotOpts.verify, undefined, 'legacy 不注入 verify（216 守卫不跑）');
  assert.equal(got.evidenceSnapshot, undefined);
  assert.equal('chatId' in got, false);
  assert.equal(fs.existsSync(join(dir, WAITING_FILE)), false, 'legacy 不落等待名单');

  /** 真实执行器下也真的跑完一步：legacy 路径不受 216 守卫影响 */
  let stepped = 0;
  const realExec = createExecV5({
    hooks: { execStep: async () => { stepped += 1; return { ok: true, observation: '读完了' }; } },
    log: {},
  });
  const dir2 = freshDir();
  const e2 = createAutotelic({ dir: dir2, cfgOf: () => ({ enabled: true }), executor: realExec, log: () => {} });
  const r2 = await e2.execute(legacyTicket({ id: 'b24-legacy-real' }));
  assert.equal(r2.ok, true, r2.why || '');
  assert.equal(r2.status, 'done');
  assert.equal(stepped, 1);
  assert.equal(fs.existsSync(join(dir2, WAITING_FILE)), false);
});

test('13 B-08 五类触发字段逐一单独出现：缺合法快照 → rejected（216），一步不执行（保持型）', async () => {
  const cases = [
    ['evidenceSnapshot', { evidenceSnapshot: {} }],
    ['chatId', { chatId: 'roomA' }],
    ['windowSignature', { windowSignature: 'sig-b24' }],
    ['windowKind', { windowKind: 'room' }],
    ['evidence', { evidence: ['obs-1'] }],
  ];
  for (const [name, extra] of cases) {
    const dir = freshDir();
    let ran = 0;
    const executor = { async run() { ran += 1; return { status: 'done' }; } };
    const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), executor, log: () => {} });
    const r = await e.execute(legacyTicket({ id: `b24-trigger-${name}`, ...extra }));
    assert.equal(r.ok, false, name);
    assert.equal(r.status, 'rejected', `${name} 单独出现也应走 216 校验`);
    assert.match(String(r.why), /缺少不可变证据快照/, `${name} 缺合法快照的拒绝原因`);
    assert.equal(ran, 0, `${name} 被拒时一步不执行`);
  }
});

test('14 B-08 evidence/空字段边界：evidence:[] 与全空串不触发（legacy 放行）；evidence:[\'\'] 长度>0 触发（rejected）', async () => {
  const dir = freshDir();
  let ran = 0;
  let gotOpts = null;
  const executor = {
    async run(_ticket, opts) { ran += 1; gotOpts = opts; return { status: 'done' }; },
  };
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), executor, log: () => {} });

  const emptyArr = await e.execute(legacyTicket({ id: 'b24-empty-arr', evidence: [] }));
  assert.equal(emptyArr.ok, true, emptyArr.why || '');
  assert.equal(emptyArr.status, 'done');
  assert.equal(gotOpts.verify, undefined, 'evidence:[] 不触发守卫');
  assert.equal(ran, 1);

  const allEmpty = await e.execute(legacyTicket({
    id: 'b24-all-empty', evidence: [], chatId: '', windowSignature: '', windowKind: '',
  }));
  assert.equal(allEmpty.ok, true, allEmpty.why || '');
  assert.equal(allEmpty.status, 'done');
  assert.equal(gotOpts.verify, undefined, '空串/空数组仍走 legacy');
  assert.equal(ran, 2);

  const oneEmptyStr = await e.execute(legacyTicket({ id: 'b24-one-empty-str', evidence: [''] }));
  assert.equal(oneEmptyStr.ok, false);
  assert.equal(oneEmptyStr.status, 'rejected');
  assert.match(String(oneEmptyStr.why), /缺少不可变证据快照/, 'evidence 长度 > 0（哪怕空串）就要走 216');
  assert.equal(ran, 2, '被拒不调执行器');

  const invalidSnap = await e.execute(legacyTicket({
    id: 'b24-bad-snap', evidenceSnapshot: { signature: '', items: [] },
  }));
  assert.equal(invalidSnap.status, 'rejected');
  assert.match(String(invalidSnap.why), /缺少不可变证据快照/);
  assert.equal(ran, 2);
});

test('15 B-08 源码契约：needsSnapshot 段与 /autotelic/execute 路由注释写明 legacy/216/不受守卫保护（修前红）', () => {
  const auto = fs.readFileSync(new URL('../ts-src/autotelic.ts', import.meta.url), 'utf8');
  const autoAt = auto.indexOf('const needsSnapshot');
  assert.ok(autoAt > 0, '找不到 needsSnapshot 判定');
  const autoBlock = auto.slice(Math.max(0, autoAt - 1800), autoAt + 200);
  assert.match(autoBlock, /legacy/i, 'autotelic 注释须标注 legacy 旧式路径');
  assert.match(autoBlock, /216/, 'autotelic 注释须标注 216 守卫边界');
  assert.match(autoBlock, /不受 216[\s\S]{0,60}守卫保护/, 'autotelic 注释须写明不受 216 守卫保护');
  assert.match(autoBlock, /不注入 `?verify`?/, 'autotelic 注释须写明不注入 verify');

  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const hostAt = host.indexOf("route('/autotelic/execute'");
  assert.ok(hostAt > 0, '找不到 /autotelic/execute 路由');
  const hostBlock = host.slice(Math.max(0, hostAt - 1400), hostAt + 200);
  assert.match(hostBlock, /legacy/i, 'host 路由注释须标注 legacy 旧式工单');
  assert.match(hostBlock, /216/, 'host 路由注释须标注 216 守卫边界');
  assert.match(hostBlock, /不受 216[\s\S]{0,60}守卫保护/, 'host 路由注释须写明不受 216 守卫保护');
  assert.match(hostBlock, /masterOff\(\)/, 'host 路由注释须写明仅受总开关等保护');
});
