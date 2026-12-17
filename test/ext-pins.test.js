/**
 * B1 固定版本（pin / follow）纯函数矩阵。
 *
 * 锁住 `ext-pins.ts` 的四件事：
 *   1. `normalizePins` 丢非法项 / 未知字段 / 原型键，不抛；
 *   2. `decideUpdate` 全矩阵：follow / pinned-hold / pinned-drift / revoked 压过 pin / blocked-host；
 *   3. `pinnedRow` 字段：pinned / pinnedVersion / pinDrift / canUpdate / sourceKind；
 *   4. 版本号校验与版本模块同口径（路径穿越 / 盘符 / 控制字符一律拒）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizePins, decideUpdate, pinnedRow, validPinVersion, EXT_PINS_FILE,
} from '../src/ext-pins.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

test('B1-pins-1 normalizePins：合法项保留、未知字段丢弃', () => {
  const out = normalizePins({
    alpha: {
      version: ' 1.2.0 ',
      sha256: SHA_A.toUpperCase(),
      pinnedAt: 1765940000000.9,
      note: '  先钉住  ',
      extra: 'drop-me',
      evil: { nested: true },
    },
    beta: { version: '2.0.0' },
  });
  assert.deepEqual(out, {
    alpha: {
      version: '1.2.0',
      sha256: SHA_A,
      pinnedAt: 1765940000000,
      note: '先钉住',
    },
    beta: { version: '2.0.0' },
  });
  assert.equal(Object.prototype.hasOwnProperty.call(out.alpha, 'extra'), false, '未知字段必须丢弃');
  assert.equal(Object.prototype.hasOwnProperty.call(out.alpha, 'evil'), false, '未知字段必须丢弃');
});

test('B1-pins-2 normalizePins：非法 id / 原型键 / 非法版本 / 坏 sha / 非对象项一律丢', () => {
  const protoRaw = JSON.parse('{"__proto__":{"version":"1.0.0"},"constructor":{"version":"1.0.0"},"prototype":{"version":"1.0.0"}}');
  const raw = {
    ...protoRaw,
    'Bad_ID': { version: '1.0.0' },
    'a': { version: '1.0.0' },             // id 太短（正则要求第二个字符起至少 1 位）
    'has/slash': { version: '1.0.0' },
    'ok-ver-bad': { version: '../1.0' },   // 版本含 ..
    'ok-ver-slash': { version: '1/0' },
    'ok-ver-drive': { version: 'C:1' },
    'ok-ver-ctl': { version: '1.0\u0000' },
    'ok-ver-num': { version: 1 },
    'ok-sha-bad': { version: '1.0.0', sha256: 'not-a-sha' },
    'ok-null': null,
    'ok-arr': [1, 2],
    'ok-str': '1.0.0',
    'ok-good': { version: '1.0.0', sha256: SHA_B, pinnedAt: 'yesterday', note: 42 },
  };
  assert.equal(Object.prototype.hasOwnProperty.call(raw, '__proto__'), true, '夹具必须含真实原型键');
  const out = normalizePins(raw);
  assert.deepEqual(out, { 'ok-good': { version: '1.0.0', sha256: SHA_B } });
  assert.equal(({}).version, undefined, '不能污染 Object.prototype');
  assert.equal(Object.keys(out).length, 1);
  /** 非对象 / 数组 / null 入参 → 空表（不抛） */
  assert.deepEqual(normalizePins(null), {});
  assert.deepEqual(normalizePins(undefined), {});
  assert.deepEqual(normalizePins([]), {});
  assert.deepEqual(normalizePins('x'), {});
  assert.deepEqual(normalizePins(42), {});
});

test('B1-pins-3 validPinVersion 口径与版本模块一致；常量文件名为 ext-pins.json', () => {
  assert.equal(validPinVersion(' 1.2.3-beta.1 '), '1.2.3-beta.1');
  for (const bad of ['', '   ', '../x', 'a/b', 'a\\b', 'C:1', '1.0\x01', null, undefined, 1, {}]) {
    assert.equal(validPinVersion(bad), '', `应判非法：${String(bad)}`);
  }
  assert.equal(EXT_PINS_FILE, 'ext-pins.json');
});

test('B1-pins-4 decideUpdate 矩阵：follow / pinned-hold / pinned-drift', () => {
  assert.equal(decideUpdate(), 'follow', '无参数 = 无 pin = follow');
  assert.equal(decideUpdate({ installedVersion: '1.0.0', latestVersion: '2.0.0' }), 'follow');
  assert.equal(decideUpdate({ pin: null, installedVersion: '1.0.0', latestVersion: '2.0.0' }), 'follow');
  /** 非法 pin 记录（空版本 / 非对象）按无 pin 处理 */
  assert.equal(decideUpdate({ pin: { version: '' }, installedVersion: '1.0.0' }), 'follow');
  assert.equal(decideUpdate({ pin: { version: '../x' }, installedVersion: '1.0.0' }), 'follow');
  assert.equal(decideUpdate({ pin: '1.0.0', installedVersion: '1.0.0' }), 'follow');

  const pin = { version: '1.0.0' };
  assert.equal(decideUpdate({ pin, installedVersion: '1.0.0', latestVersion: '2.0.0' }), 'pinned-hold', '已装 == pin → 钉住不自动改');
  assert.equal(decideUpdate({ pin, installedVersion: '1.0.0', latestVersion: '1.0.0' }), 'pinned-hold');
  assert.equal(decideUpdate({ pin, installedVersion: '1.1.0', latestVersion: '2.0.0' }), 'pinned-drift', '已装 != pin → 漂移提示，不自动改');
  assert.equal(decideUpdate({ pin, installedVersion: '', latestVersion: '2.0.0' }), 'pinned-drift', '已装版本未知 → 按漂移提示');
});

test('B1-pins-5 decideUpdate：revoked 永远压过 pin（不能被 pin 遮挡）', () => {
  const pin = { version: '1.0.0' };
  assert.equal(decideUpdate({ pin, installedVersion: '1.0.0', latestVersion: '2.0.0', indexRevoked: true }), 'revoked',
    '索引撤回必须压过 pinned-hold');
  assert.equal(decideUpdate({ pin, installedVersion: '1.1.0', latestVersion: '2.0.0', indexRevoked: true }), 'revoked',
    '索引撤回必须压过 pinned-drift');
  assert.equal(decideUpdate({ pin, installedVersion: '1.0.0', pinRevoked: true }), 'revoked',
    'pin 的那一版被撤回同样压过 pin');
  assert.equal(decideUpdate({ installedVersion: '1.0.0', indexRevoked: true }), 'revoked', '无 pin 时照旧 revoked');
  assert.equal(decideUpdate({ pin, installedVersion: '1.0.0', indexRevoked: true, hostOk: false }), 'revoked',
    'revoked 也压过 blocked-host');
});

test('B1-pins-6 decideUpdate：blocked-host 压过 pin，但不压 revoked', () => {
  const pin = { version: '1.0.0' };
  assert.equal(decideUpdate({ installedVersion: '1.0.0', hostOk: false }), 'blocked-host');
  assert.equal(decideUpdate({ pin, installedVersion: '1.0.0', hostOk: false }), 'blocked-host');
  assert.equal(decideUpdate({ pin, installedVersion: '1.1.0', hostOk: false }), 'blocked-host');
});

test('B1-pins-7 pinnedRow 字段：无 pin 时旧行为等价（canUpdate === updateAvailable）', () => {
  assert.deepEqual(pinnedRow({
    id: 'alpha', pin: null, installedVersion: '1.0.0', updateAvailable: true, sourceKind: 'market',
  }), {
    pinned: false, pinnedVersion: '', pinDrift: false, canUpdate: true, sourceKind: 'market',
  });
  assert.deepEqual(pinnedRow({ pin: null, updateAvailable: false }), {
    pinned: false, pinnedVersion: '', pinDrift: false, canUpdate: false, sourceKind: 'market',
  });
  assert.equal(pinnedRow({ pin: null, foreign: true }).sourceKind, 'manual', '手写目录 = manual');
  assert.equal(pinnedRow({ pin: null, sourceKind: 'git' }).sourceKind, 'git');
  assert.equal(pinnedRow({ pin: null, sourceKind: 'manual' }).sourceKind, 'manual');
});

test('B1-pins-8 pinnedRow 字段：有 pin 时 canUpdate 必为 false、pinDrift 按已装版本判', () => {
  const pin = { version: '1.0.0' };
  assert.deepEqual(pinnedRow({
    id: 'alpha', pin, installedVersion: '1.0.0', updateAvailable: true, sourceKind: 'market',
  }), {
    pinned: true, pinnedVersion: '1.0.0', pinDrift: false, canUpdate: false, sourceKind: 'market',
  });
  assert.deepEqual(pinnedRow({
    id: 'alpha', pin, installedVersion: '1.1.0', updateAvailable: true, sourceKind: 'market',
  }), {
    pinned: true, pinnedVersion: '1.0.0', pinDrift: true, canUpdate: false, sourceKind: 'market',
  });
  /** 非法 pin 记录不等价于有 pin */
  assert.deepEqual(pinnedRow({ pin: { version: '..' }, installedVersion: '1.0.0', updateAvailable: true }), {
    pinned: false, pinnedVersion: '', pinDrift: false, canUpdate: true, sourceKind: 'market',
  });
});
