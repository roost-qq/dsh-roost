/**
 * B1 固定版本（pin / follow）集成测试：真实 registry + 桩索引 / 下载。
 *
 * 锁住：
 *   1. 无 pin 时行为与现状一致（全部 follow）；
 *   2. `setPin` 只接受已装且有 sha256 的 id / 版本，非法参数逐一拒绝；
 *   3. `detectUpdates()`：pin 行不进 `rows`，进 `pinned[]`；revoked 永远压过 pin；
 *   4. `updateAll()`：跳过 pin 行、`results` 带 `skipped:'pin'`，显式传 pin 的 id 也不更新；
 *   5. `list()` 行：`pinned / pinnedVersion / pinDrift / canUpdate / sourceKind`；
 *   6. quick 作用域表里 `extensions.market.pin` 归 `ext:manage`。
 *
 * 跑法：node --test test/ext-market-pin.test.js
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  createExtRegistry, createExtSecrets, createClientStore, MANIFEST_FILE, SOURCE_FILE,
} from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { hashDir } from '../src/ext-bundle.js';
import { OP_SCOPE } from '../src/ext-quick-scopes.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});
function tmpHome(prefix = 'roost-ext-pin-') {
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
  command: 'node', args: ['server.mjs'],
}, null, 2) + '\n';

const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

async function rig({ ids = ['alpha', 'beta'] } = {}) {
  const dir = tmpHome();
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore: createClientStore({ dir }),
    log: { warn: () => {}, info: () => {} },
  });
  const entries = [];
  for (const id of ids) {
    const tpl = join(tmpHome(), id);
    writeTree(tpl, filesOf(id, 'old'));
    entries.push({ id, version: '1.0.0', kind: 'dsh-extension', path: `plugins/${id}`, sha256: await hashDir(tpl) });
  }
  let idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };

  const ctl = {
    downloads: [],
    published: false,
    pins: {},
    pinWrites: 0,
    failPinWrite: false,
    revokePatches: [],
  };
  const capStore = {
    enabled: () => true,
    get: () => ({ forceDeny: [] }),
    patch: (o) => { ctl.revokePatches.push(o); },
  };
  const market = createExtMarket({
    dir,
    registry,
    capStore,
    extPatch: { render: (list) => ({ written: true, ids: list }) },
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads.push(entry.id);
      writeTree(dest, filesOf(entry.id, ctl.published ? 'new' : 'old'));
      return {};
    },
    pins: () => ctl.pins,
    savePins: (next) => {
      if (ctl.failPinWrite) throw new Error('磁盘只读');
      ctl.pinWrites += 1;
      ctl.pins = JSON.parse(JSON.stringify(next));
    },
    log: { info: () => {}, warn: () => {} },
    now: () => 1765940000123,
  });

  async function publishNew() {
    ctl.published = true;
    const next = [];
    for (const e of entries) {
      const tpl = join(tmpHome(), e.id);
      writeTree(tpl, filesOf(e.id, 'new'));
      next.push({ ...e, version: '2.0.0', sha256: await hashDir(tpl) });
    }
    idx = { ...idx, plugins: next };
    entries.splice(0, entries.length, ...next);
  }
  function markRevoked(id, revoked = true) {
    idx = {
      ...idx,
      plugins: idx.plugins.map((e) => (e.id === id ? { ...e, revoked } : e)),
    };
  }
  return { dir, market, registry, ctl, publishNew, markRevoked, entries };
}

async function installAll(r, ids = ['alpha', 'beta']) {
  for (const id of ids) {
    const one = await r.market.install(id);
    assert.equal(one.ok, true, one.message);
  }
}

test('B1-int-1 无 pin：detectUpdates 行为与现状一致，pinned 为空数组；list 行 canUpdate === updateAvailable', async () => {
  const r = await rig();
  await installAll(r);
  const before = await r.market.detectUpdates();
  assert.deepEqual(before.rows, []);
  assert.deepEqual(before.pinned, []);

  await r.publishNew();
  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows.map((x) => x.id).sort(), ['alpha', 'beta']);
  assert.deepEqual(scan.pinned, []);

  const listed = await r.market.list();
  const alpha = listed.rows.find((x) => x.id === 'alpha');
  assert.equal(alpha.pinned, false);
  assert.equal(alpha.pinnedVersion, '');
  assert.equal(alpha.pinDrift, false);
  assert.equal(alpha.updateAvailable, true);
  assert.equal(alpha.canUpdate, true);
  assert.equal(alpha.sourceKind, 'market');
  assert.deepEqual(r.market.pins, {});
});

test('B1-int-2 setPin：只接受已装且有 sha 的 id / 当前已装版本，非法参数逐一拒', async () => {
  const r = await rig();
  await installAll(r, ['alpha']);

  assert.equal(r.market.setPin({ id: 'Bad_ID', mode: 'pin' }).reason, 'bad_id');
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'weird' }).reason, 'bad_mode');
  assert.equal(r.market.setPin({ id: 'ghost', mode: 'pin' }).reason, 'not_installed', '未知 id 拒绝');
  assert.equal(r.market.setPin({ id: 'beta', mode: 'pin' }).reason, 'not_installed', '索引里有但未装 → 拒');
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin', version: '2.0.0' }).reason, 'version_mismatch', '不能固定没装的版本');
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin', version: '../1.0.0' }).reason, 'version_mismatch', '非法版本号');
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin', version: 1 }).reason, 'version_mismatch', '非字符串版本号');
  assert.equal(r.ctl.pinWrites, 0, '被拒时一个字节都不写');

  /** 成功：缺省 version = 当前已装版本 */
  const ok = r.market.setPin({ id: 'alpha', mode: 'pin' });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(ok.id, 'alpha');
  assert.equal(ok.pin.version, '1.0.0');
  assert.match(ok.pin.sha256, /^[0-9a-f]{64}$/);
  assert.equal(ok.pin.pinnedAt, 1765940000123);
  assert.equal(r.ctl.pinWrites, 1);
  assert.equal(r.ctl.pins.alpha.version, '1.0.0');
  assert.deepEqual(r.market.pins.alpha, {
    version: '1.0.0', sha256: ok.pin.sha256, pinnedAt: 1765940000123,
  });

  /** task 签名：setPin({id, version}) 也认；显式传当前版本同样通过 */
  const again = r.market.setPin({ id: 'alpha', version: '1.0.0' });
  assert.equal(again.ok, true);
  assert.equal(again.pin.version, '1.0.0');

  /** 手写目录（无 .source.json / 无 sha）不能固定 */
  const extRoot = join(r.registry.pathOf('alpha'), '..');
  writeTree(join(extRoot, 'handmade'), { [MANIFEST_FILE]: manifest('handmade') });
  assert.equal(r.market.setPin({ id: 'handmade', mode: 'pin' }).reason, 'not_installed');

  /** 写盘异常如实回报 */
  r.ctl.failPinWrite = true;
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).reason, 'pin_write_failed');
  r.ctl.failPinWrite = false;
});

test('B1-int-3 固定后 detectUpdates：pin 行进 pinned[] 不进 rows；list 行字段正确', async () => {
  const r = await rig();
  await installAll(r);
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  await r.publishNew();

  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows.map((x) => x.id), ['beta'], 'pin 行不进 rows');
  assert.equal(scan.pinned.length, 1);
  const pinned = scan.pinned[0];
  assert.equal(pinned.id, 'alpha');
  assert.equal(pinned.pinnedVersion, '1.0.0');
  assert.equal(pinned.latestVersion, '2.0.0');
  assert.equal(pinned.latestSha, r.entries.find((e) => e.id === 'alpha').sha256);
  assert.equal(pinned.drift, undefined);

  const listed = await r.market.list();
  const a = listed.rows.find((x) => x.id === 'alpha');
  const b = listed.rows.find((x) => x.id === 'beta');
  assert.equal(a.updateAvailable, true, '旧字段 updateAvailable 仍是「索引哈希不一致」');
  assert.equal(a.pinned, true);
  assert.equal(a.pinnedVersion, '1.0.0');
  assert.equal(a.pinDrift, false);
  assert.equal(a.canUpdate, false, '固定后不可直接更新');
  assert.equal(a.sourceKind, 'market');
  assert.equal(b.pinned, false);
  assert.equal(b.canUpdate, true);
});

test('B1-int-4 updateAll：默认批次跳过 pin 行，results 说明 skipped:pin；只下载未固定的', async () => {
  const r = await rig();
  await installAll(r);
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  await r.publishNew();
  r.ctl.downloads = [];

  const out = await r.market.updateAll();
  assert.equal(out.ok, true, out.message);
  assert.equal(out.skipped, 1);
  assert.deepEqual(r.ctl.downloads, ['beta'], '固定行绝不能被更新');
  const byId = new Map(out.results.map((x) => [x.id, x]));
  assert.equal((byId.get('beta')).ok, true);
  assert.equal((byId.get('alpha')).skipped, 'pin');
  assert.equal((byId.get('alpha')).reason, 'pinned-hold');
  assert.match(out.message, /跳过 1 个已固定版本/);

  /** 已装版本没被动过 */
  const src = JSON.parse(fs.readFileSync(join(r.registry.pathOf('alpha'), SOURCE_FILE), 'utf8'));
  assert.equal(src.version, '1.0.0');
  assert.equal(r.ctl.pins.alpha.version, '1.0.0');
});

test('B1-int-5 updateAll 显式传 pin 的 id：不下载，results 明确返回 pinned-hold', async () => {
  const r = await rig();
  await installAll(r);
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  await r.publishNew();
  r.ctl.downloads = [];

  const out = await r.market.updateAll(['alpha']);
  assert.equal(out.ok, true);
  assert.deepEqual(r.ctl.downloads, [], '显式点名也不更新固定行');
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].id, 'alpha');
  assert.equal(out.results[0].skipped, 'pin');
  assert.equal(out.results[0].reason, 'pinned-hold');

  /** 已是最新（无更新）但被 pin 的 id 显式传入：仍给出 pinned 说明 */
  const r2 = await rig({ ids: ['alpha'] });
  await installAll(r2, ['alpha']);
  assert.equal(r2.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  r2.ctl.downloads = [];
  const out2 = await r2.market.updateAll(['alpha']);
  assert.equal(out2.ok, true);
  assert.deepEqual(out2.results.map((x) => x.id), ['alpha']);
  assert.equal(out2.results[0].skipped, 'pin');
  assert.equal(out2.results[0].reason, 'pinned-hold');
  assert.deepEqual(r2.ctl.downloads, []);
});

test('B1-int-6 pin 漂移：已装 != pin 版本 → pinned-drift，不自动改，list.pinDrift=true', async () => {
  const r = await rig();
  await installAll(r, ['alpha']);
  const sha = r.entries[0].sha256;
  /** 直接伪造一条指向旧版本的 pin，模拟「装的是别的版本而 pin 记的是它」 */
  r.ctl.pins = { alpha: { version: '0.9.0', sha256: sha } };
  await r.publishNew();

  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows, []);
  assert.equal(scan.pinned.length, 1);
  assert.equal(scan.pinned[0].id, 'alpha');
  assert.equal(scan.pinned[0].pinnedVersion, '0.9.0');
  assert.equal(scan.pinned[0].drift, true);

  const listed = await r.market.list();
  const a = listed.rows.find((x) => x.id === 'alpha');
  assert.equal(a.pinned, true);
  assert.equal(a.pinDrift, true);
  assert.equal(a.canUpdate, false);

  r.ctl.downloads = [];
  const out = await r.market.updateAll();
  assert.deepEqual(r.ctl.downloads, []);
  assert.equal(out.results[0].skipped, 'pin');
  assert.equal(out.results[0].reason, 'pinned-drift');
});

test('B1-int-7 revoked 压过 pin：被撤回时照旧从 rows/pinned 消失并联动 revoke', async () => {
  const r = await rig();
  await installAll(r);
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  await r.publishNew();
  r.market.clearCache();
  r.markRevoked('alpha');

  const scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows.map((x) => x.id), ['beta'], '被撤回的 pin 行不进 rows');
  assert.equal(scan.pinned.some((x) => x.id === 'alpha'), false, '被撤回的 pin 行也不进 pinned（不是 pin 能挡的）');
  assert.equal(r.ctl.revokePatches.some((p) => (p.forceDeny || []).includes('mcp__alpha__*')), true,
    '被撤回的 pin 扩展必须照旧写 forceDeny');

  r.ctl.downloads = [];
  const out = await r.market.updateAll(['alpha']);
  assert.deepEqual(r.ctl.downloads, [], '被撤回的 pin 行不会被更新');
  assert.equal(out.results.length, 0, '被撤回的扩展不是「跳过」，是彻底不在更新目标里');
});

test('B1-int-8 解除固定：follow / version:null 清掉 pin，detectUpdates 回到 rows', async () => {
  const r = await rig();
  await installAll(r);
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  await r.publishNew();
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'follow' }).ok, true);
  assert.deepEqual(r.ctl.pins, {}, 'follow 后 pin 记录移除');
  assert.equal(r.market.pins.alpha, undefined);

  let scan = await r.market.detectUpdates();
  assert.deepEqual(scan.rows.map((x) => x.id).sort(), ['alpha', 'beta']);
  assert.deepEqual(scan.pinned, []);

  /** version:null 等价于 follow */
  assert.equal(r.market.setPin({ id: 'alpha', mode: 'pin' }).ok, true);
  assert.equal(r.market.pins.alpha.version, '1.0.0');
  const cleared = r.market.setPin({ id: 'alpha', version: null });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.pin, null);
  assert.deepEqual(r.ctl.pins, {});
  /** 对没固定的再 follow：幂等成功，不写盘 */
  const writes = r.ctl.pinWrites;
  const noop = r.market.setPin({ id: 'alpha', mode: 'follow' });
  assert.equal(noop.ok, true);
  assert.equal(r.ctl.pinWrites, writes);
});

test('B1-int-9 无落盘器（pin_unavailable）与 quick scope 表归属 ext:manage', async () => {
  const dir = tmpHome();
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore: createClientStore({ dir }),
  });
  const market = createExtMarket({
    dir, registry, fetchText: async () => JSON.stringify({ schema: 1, plugins: [] }),
  });
  assert.deepEqual(market.pins, {}, '不传 pins 读取器 = 无 pin');
  assert.equal(market.setPin({ id: 'alpha', mode: 'follow' }).ok, true, '没有固定项时 follow 幂等成功');
  assert.equal(OP_SCOPE['extensions.market.pin'], 'ext:manage', 'pin op 必须归 ext:manage（fail-closed 表）');
});
