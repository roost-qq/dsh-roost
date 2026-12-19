/**
 * 任务 032：单文件脚本 —— 权限声明 + 脚本市场 + 体积上限。
 *
 * 这一份守住四条「不许退让」的线：
 *   1. **未声明的权限对应 API 是 `undefined`**，不是「能用但警告」；
 *   2. **安装确认之前一个字节都不落盘**（`needs_scope_confirm` 只是返回，
 *      目录里没有东西）；
 *   3. **sha256 不符 / 超 256KB / 未知权限 = 拒绝**，不是警告后继续；
 *   4. **存量 inprocess 扩展行为不变**：清单里没有 `permissions` 时，工厂拿到的
 *      参数与改动前完全一样，`__context` 照常被调用。
 *
 * 跑法：node --test test/script-market.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  SCRIPT_MAX_BYTES, SCRIPT_PERMS, buildScriptApi, describePerms, normalizePerms,
  scriptsEnabled, sha256Of,
} from '../src/ext-script-perms.js';
import {
  runInProcessAction, warmInProcess, readInProcessContext, clearInProcessCache,
} from '../src/ext-inprocess.js';
import {
  createExtMarket, pickScripts, validateScriptEntry, assertSafeScriptUrl,
} from '../src/ext-market.js';
import {
  createExtRegistry, createClientStore, createExtSecrets,
} from '../src/ext-registry.js';
import { DEFAULTS, normalizeScriptsCfg } from '../src/config.js';

const HOMES = [];
test.after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpDir(tag = 'roost-script-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), tag));
  HOMES.push(d);
  return d;
}

let seq = 0;
/** 每个用例一个独立「脚本目录 + 数据目录」，id 唯一（模块缓存按 id 存） */
function makeScript(source, { perms = [], enabled = true } = {}) {
  const dataDir = tmpDir('roost-script-data-');
  const id = `s${++seq}`;
  const root = join(dataDir, 'scripts', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'index.mjs'), source, 'utf8');
  return { id, root, entry: 'index.mjs', dataDir, perms, cfg: { scripts: { enabled } } };
}

const cleanupScript = (o) => {
  clearInProcessCache(o.id);
  try { fs.rmSync(o.dataDir, { recursive: true, force: true }); } catch { /* Windows 偶尔 EBUSY */ }
};

// ---------------------------------------------------------------- 权限模型

test('T1 默认配置：脚本开（DEFAULTS.scripts.enabled === true），且能加载执行', async () => {
  assert.equal(DEFAULTS.scripts.enabled, true, '主人 2026-12-11 定：脚本默认开');
  assert.equal(scriptsEnabled({}), true, '没配过 = 开');
  assert.equal(scriptsEnabled({ scripts: { enabled: 'false' } }), false, '字符串 false 也要判成关');
  assert.equal(normalizeScriptsCfg({ enabled: 'TRUE' }).enabled, true);

  const s = makeScript(`
export function createActions({ api, id }) {
  return { async ping() { return { ok: true, message: 'pong:' + id + ':' + (api ? Object.keys(api).join(',') : 'no-api') }; } };
}
`);
  try {
    const r = await runInProcessAction({ ...s, action: 'ping', script: true });
    assert.equal(r.handled, true, '默认配置下脚本必须能跑');
    /** U68：resourceScope 默认开启 → 声明了权限的脚本会多一个受控 `api.timer` 键 */
    assert.equal(r.result.message, `pong:${s.id}:timer`);
  } finally { cleanupScript(s); }
});

test('T2 scripts.enabled=false：不加载、市场段不展示', async () => {
  const s = makeScript(`
export function createActions() { return { async ping() { return { ok: true, message: 'ran' }; } }; }
`, { enabled: false });
  try {
    const r = await runInProcessAction({ ...s, action: 'ping', script: true });
    assert.equal(r.handled, false, '停用之后连 import 都不做');
    assert.match(r.reason, /停用/);
    assert.equal(readInProcessContext(s.id, {}), '', '停用的脚本不该有上下文');
  } finally { cleanupScript(s); }

  /** 市场段：开关关掉时 `scripts` 是空数组（面板据此整段不画） */
  const rig = marketRig({ scripts: [scriptEntry('abc')], scriptCfg: () => ({ enabled: false }) });
  const list = await rig.market.list();
  assert.equal(list.scriptsEnabled, false);
  assert.deepEqual(list.scripts, []);
  const ins = await rig.market.install('abc', { confirmScopes: true });
  assert.equal(ins.ok, false);
  assert.equal(ins.reason, 'scripts_disabled');
});

test('T3 未声明 fs:data → ctx.fs 为 undefined（不是「能用但警告」）', async () => {
  const s = makeScript(`
export function createActions({ api }) {
  return { async probe() { return { ok: true, message: JSON.stringify({ fs: api.fs === undefined, http: api.http === undefined }) }; } };
}
`, { perms: [] });
  try {
    const r = await runInProcessAction({ ...s, action: 'probe', script: true });
    assert.equal(r.handled, true);
    assert.deepEqual(JSON.parse(r.result.message), { fs: true, http: true });
  } finally { cleanupScript(s); }

  /** 声明了就真有，而且只能碰自己的目录 */
  const ok = buildScriptApi({ id: 'demo', perms: ['fs:data'], dataDir: tmpDir('roost-script-fs-') });
  assert.equal(typeof ok.fs.read, 'function');
  ok.fs.write('a/b.txt', 'hello');
  assert.equal(ok.fs.read('a/b.txt'), 'hello');
  assert.throws(() => ok.fs.read('../../config.json'), /只能读写自己的数据目录/);
  assert.equal(ok.http, undefined, '只声明了 fs:data，http 必须还是 undefined');
});

test('T4 未声明 context:inject → __context 不被调用（返回空串）', async () => {
  const src = `
export function createActions() {
  return {
    async ping() { return { ok: true }; },
    __context() { return '不该出现的上下文'; },
  };
}
`;
  const noPerm = makeScript(src, { perms: [] });
  try {
    const w = await warmInProcess({ ...noPerm, script: true });
    assert.equal(w.ok, true, '预热本身要成功');
    assert.equal(readInProcessContext(noPerm.id, { userText: 'hi' }), '', '没声明就不该调用');
  } finally { cleanupScript(noPerm); }

  const withPerm = makeScript(src, { perms: ['context:inject'] });
  try {
    const w = await warmInProcess({ ...withPerm, script: true });
    assert.equal(w.ok, true);
    assert.equal(readInProcessContext(withPerm.id, { userText: 'hi' }), '不该出现的上下文');
  } finally { cleanupScript(withPerm); }
});

test('权限集合变化要重建动作表（缓存键必须含权限）', async () => {
  const s = makeScript(`
export function createActions({ api }) {
  return { async has() { return { ok: true, message: api.fs ? 'yes' : 'no' }; } };
}
`, { perms: [] });
  try {
    const first = await runInProcessAction({ ...s, action: 'has', script: true });
    assert.equal(first.result.message, 'no');
    /** 同一份文件、同一个 id，只改权限：必须拿到新 api，不能命中旧 actions */
    const second = await runInProcessAction({ ...s, action: 'has', script: true, perms: ['fs:data'] });
    assert.equal(second.result.message, 'yes', '权限变了就该重建，否则「加了权限要重启才生效」');
  } finally { cleanupScript(s); }
});

test('T5 入口 300KB → 拒绝加载并报「超过 256KB」', async () => {
  const big = `// ${'x'.repeat(300 * 1024)}\nexport function createActions() { return {}; }\n`;
  const s = makeScript(big, { perms: [] });
  try {
    await assert.rejects(
      () => runInProcessAction({ ...s, action: 'x', script: true }),
      /超过 256KB/,
    );
  } finally { cleanupScript(s); }

  /** 索引声明的 size 超限：装前就拒，连下载都不发 */
  const rig = marketRig({ scripts: [scriptEntry('big', { size: SCRIPT_MAX_BYTES + 1 })] });
  const r = await rig.market.install('big', { confirmScopes: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_entry');
  assert.match(r.message, /超过 256KB/);
  assert.deepEqual(rig.downloads, [], '超限的条目不该走到下载');
});

test('T6 未知权限 root → 安装拒绝（封闭集合）', async () => {
  const rig = marketRig({ scripts: [scriptEntry('evil', { permissions: ['fs:data', 'root'] })] });
  const r = await rig.market.install('evil', { confirmScopes: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_entry');
  assert.match(r.message, /未知项/);
  assert.match(r.message, /root/);
  assert.equal(fs.existsSync(join(rig.home, 'scripts', 'evil')), false, '拒装就不该有目录');

  /** 纯函数层面：未知项全部列出来，且不混进 perms */
  const norm = normalizePerms(['fs:data', 'root', 'root', 'nope']);
  assert.equal(norm.ok, false);
  assert.deepEqual(norm.unknown, ['root', 'nope']);
  assert.deepEqual(norm.perms, ['fs:data']);
  assert.ok([...SCRIPT_PERMS].every((p) => describePerms([p])[0].label), '每条权限都要有人话标签');
});

// ---------------------------------------------------------------- 市场安装

const SCRIPT_SRC = `
export function createActions({ api }) {
  return { async ping() { return { ok: true, message: 'pong' }; } };
}
`;
const SCRIPT_SHA = sha256Of(Buffer.from(SCRIPT_SRC, 'utf8'));

function scriptEntry(id, extra = {}) {
  return {
    id,
    name: `脚本${id}`,
    version: '1.0.0',
    url: `https://raw.githubusercontent.com/o/r/main/scripts/${id}/index.mjs`,
    sha256: SCRIPT_SHA,
    size: Buffer.byteLength(SCRIPT_SRC),
    permissions: [],
    ...extra,
  };
}

function marketRig({ scripts = [], plugins = [], scriptCfg = () => ({}) } = {}) {
  const home = tmpDir('roost-script-market-');
  const clientStore = createClientStore({ dir: home });
  const secrets = createExtSecrets({ dir: home });
  const registry = createExtRegistry({ dir: home, secrets, clientStore });
  const downloads = [];
  const market = createExtMarket({
    dir: home,
    registry,
    clientStore,
    scriptCfg,
    fetchText: async () => JSON.stringify({ repo: 'o/r', plugins, scripts }),
    downloadScript: async (entry) => {
      downloads.push(entry.id);
      return Buffer.from(SCRIPT_SRC, 'utf8');
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return { home, market, registry, clientStore, secrets, downloads };
}

test('安装确认之前一个字节都不落盘，确认后入口是 index.mjs 且记录权限', async () => {
  const rig = marketRig({ scripts: [scriptEntry('daily', { permissions: ['fs:data', 'context:inject'] })] });
  const first = await rig.market.install('daily');
  assert.equal(first.ok, false);
  assert.equal(first.reason, 'needs_scope_confirm');
  assert.equal(first.kind, 'script', '面板据此换文案（「我知道了，安装」）');
  assert.deepEqual(first.scopes, ['fs:data', 'context:inject']);
  assert.match(first.message, /读写自己的数据目录/, '确认页要逐项说人话');
  assert.match(first.message, /每轮上下文/);
  assert.equal(fs.existsSync(join(rig.home, 'scripts', 'daily')), false, '没确认就不能有目录');
  assert.deepEqual(rig.downloads, [], '没确认连下载都不该发');

  const second = await rig.market.install('daily', { confirmScopes: true });
  assert.equal(second.ok, true, second.message);
  const dir = join(rig.home, 'scripts', 'daily');
  assert.equal(fs.readFileSync(join(dir, 'index.mjs'), 'utf8'), SCRIPT_SRC);
  const source = JSON.parse(fs.readFileSync(join(dir, '.source.json'), 'utf8'));
  assert.equal(source.sha256, SCRIPT_SHA);
  assert.deepEqual(source.permissions, ['fs:data', 'context:inject']);

  /** 装完之后 list 要能看出来「已装」，且不再提示有更新 */
  const list = await rig.market.list();
  const row = list.scripts.find((x) => x.id === 'daily');
  assert.equal(row.installed, true);
  assert.equal(row.updateAvailable, false);
  assert.equal(row.installable, true);
});

test('T7 sha256 不符 → 不落位（扩展那条规则扩到脚本）', async () => {
  const rig = marketRig({ scripts: [scriptEntry('bad', { sha256: 'a'.repeat(64) })] });
  const r = await rig.market.install('bad', { confirmScopes: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'hash_mismatch');
  assert.match(r.message, /sha256 与索引不一致/);
  assert.equal(fs.existsSync(join(rig.home, 'scripts', 'bad')), false, '哈希不符绝不能落位');
  assert.deepEqual(rig.downloads, ['bad'], '下载了才发现不符，这条路径要走完才知道');
});

test('缺 sha256 的条目：装前就拒（无法校验内容）', async () => {
  const rig = marketRig({ scripts: [scriptEntry('nohash', { sha256: '' })] });
  const r = await rig.market.install('nohash', { confirmScopes: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_entry');
  assert.match(r.message, /sha256/);
  assert.deepEqual(rig.downloads, []);
});

test('撤回（revoked）对脚本同样生效', async () => {
  const rig = marketRig({ scripts: [scriptEntry('gone')] });
  /** 顶层 revoked 数组是扩展与脚本共用的 */
  const market = createExtMarket({
    dir: rig.home,
    registry: rig.registry,
    scriptCfg: () => ({}),
    fetchText: async () => JSON.stringify({ repo: 'o/r', plugins: [], scripts: [scriptEntry('gone')], revoked: ['gone'] }),
    downloadScript: async () => Buffer.from(SCRIPT_SRC, 'utf8'),
    log: { info: () => {}, warn: () => {} },
  });
  const r = await market.install('gone', { confirmScopes: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'revoked');
  const list = await market.list();
  assert.equal(list.scripts[0].revoked, true);
  assert.equal(list.scripts[0].installable, false);
});

test('脚本卸载只删脚本目录，数据目录保留', async () => {
  const rig = marketRig({ scripts: [scriptEntry('keepdata')] });
  assert.equal((await rig.market.install('keepdata', { confirmScopes: true })).ok, true);
  const dataDir = join(rig.home, 'scripts-data', 'keepdata');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(join(dataDir, 'state.json'), '{"n":1}', 'utf8');

  const r = rig.market.remove('keepdata');
  assert.equal(r.ok, true, r.message);
  assert.equal(fs.existsSync(join(rig.home, 'scripts', 'keepdata')), false);
  assert.equal(fs.readFileSync(join(dataDir, 'state.json'), 'utf8'), '{"n":1}', '用户数据不该被卸载删掉');
});

test('脚本地址白名单：非 https / 非白名单主机一律拒', () => {
  assert.equal(assertSafeScriptUrl('https://raw.githubusercontent.com/o/r/main/a.mjs'),
    'https://raw.githubusercontent.com/o/r/main/a.mjs');
  assert.throws(() => assertSafeScriptUrl('http://raw.githubusercontent.com/o/r/main/a.mjs'), /https/);
  assert.throws(() => assertSafeScriptUrl('https://example.com/a.mjs'), /白名单/);
  assert.throws(() => assertSafeScriptUrl('file:///c:/x.mjs'), /https/);
});

test('pickScripts / validateScriptEntry 只认合法条目', () => {
  assert.deepEqual(pickScripts({}), [], '没有 scripts 段就是空');
  assert.equal(pickScripts({ scripts: [null, 'x', scriptEntry('ok')] }).length, 1);
  assert.equal(validateScriptEntry(scriptEntry('ok')).ok, true);
  assert.equal(validateScriptEntry(scriptEntry('ok', { entry: 'evil.mjs' })).ok, false, 'entry 不许改写');
  assert.equal(validateScriptEntry(scriptEntry('BAD_ID')).ok, false);
  assert.equal(validateScriptEntry(scriptEntry('ok', { permissions: 'fs:data,http' })).ok, true, '逗号分隔也认');
});

// ---------------------------------------------------------------- 防回归

test('T8 存量 inprocess 扩展（无 permissions）：工厂参数与改动前一致', async () => {
  const dataDir = tmpDir('roost-legacy-');
  const root = join(dataDir, 'ext');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(join(root, 'main.mjs'), `
export function createActions(args) {
  return {
    async keys() { return { ok: true, message: Object.keys(args).sort().join(',') }; },
    __context() { return 'legacy-ctx'; },
  };
}
`, 'utf8');
  const id = `legacy${++seq}`;
  try {
    /** 不传 perms（= 清单里没有 permissions 字段） */
    const r = await runInProcessAction({ id, root, entry: 'main.mjs', action: 'keys' });
    assert.equal(r.handled, true);
    assert.equal(r.result.message, 'config,env,id,log,scope,secrets,systemTurn',
      'U68：resourceScope 默认开启只追加 scope 参数；其余参数与改动前一致');
    assert.equal(readInProcessContext(id, {}), 'legacy-ctx', '存量扩展的 __context 必须照常调用');
  } finally {
    clearInProcessCache(id);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('T9 路径越界（../）仍然拒绝', async () => {
  const root = tmpDir('roost-escape-');
  try {
    await assert.rejects(
      () => runInProcessAction({ id: `esc${++seq}`, root, entry: '../evil.mjs', action: 'x', script: true, perms: [] }),
      /必须在扩展目录内/,
    );
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('没有引入 node:vm 当沙盒（vm 不是安全边界）', () => {
  const base = join(process.cwd(), 'ts-src');
  for (const f of ['ext-script-perms.ts', 'ext-inprocess.ts', 'ext-market.ts']) {
    const text = fs.readFileSync(join(base, f), 'utf8');
    assert.equal(/from\s+['"]node:vm['"]|require\(['"]vm['"]\)/.test(text), false, `${f} 不许 import vm`);
  }
});
