/**
 * U56：聊天指令覆盖纯逻辑 + 配置归一化
 *
 * 跑法：node --test test/command-overrides.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  COMMAND_LIMITS,
  RESERVED_COMMAND_NAMES,
  BAD_KEYS,
  OVERRIDE_KEY_RE,
  NAME_RE,
  isBadKey,
  normalizeName,
  isReservedName,
  isValidOverrideKey,
  parseOverrideKey,
  overrideKeyOf,
  normalizeCommandOverride,
  normalizeOverrides,
  getOverride,
  mergeAliases,
  effectiveTriggerNames,
  resolveAuthorityLevel,
  authorityAllowed,
  authorityLevelsForGate,
  cooldownKeyOf,
} from '../src/command-overrides.js';

test('保留名：框架内核 17 条，忽略大小写；未知名不算保留', () => {
  assert.equal(RESERVED_COMMAND_NAMES.length, 17);
  for (const n of ['help', 'menu', 'ping', '绑定群号', '绑定成员', '绑定qq', 'qq验证码', 'whoami',
    'claim', 'status', 'stats', 'admin', 'plugins', 'enable', 'disable', '群插件', 'reload']) {
    assert.ok(RESERVED_COMMAND_NAMES.includes(n), `缺保留名 ${n}`);
    assert.equal(isReservedName(n), true, `${n} 应为保留名`);
  }
  assert.equal(isReservedName('HELP'), true, '保留名判定忽略大小写');
  assert.equal(isReservedName('model'), false);
  assert.equal(isReservedName(''), false);
});

test('组合键：合法 host/ext 解析与合成；非法形状/原型键拒绝', () => {
  assert.equal(parseOverrideKey('host:model').source, 'host');
  assert.deepEqual(parseOverrideKey('host:model'), { key: 'host:model', source: 'host', ownerId: '', name: 'model' });
  assert.deepEqual(parseOverrideKey('ext:bili:refresh'), {
    key: 'ext:bili:refresh', source: 'ext', ownerId: 'bili', name: 'refresh',
  });
  assert.deepEqual(parseOverrideKey('ext:a-b:cmd-1'), {
    key: 'ext:a-b:cmd-1', source: 'ext', ownerId: 'a-b', name: 'cmd-1',
  });
  for (const bad of ['model', 'host:', 'host:Model', 'host:1abc', 'host:__proto__', 'host:a:b',
    'ext:bili', 'ext:bili:', 'ext:Bili:x', 'ext:a:x:y', '__proto__', 'constructor', 'prototype', '']) {
    assert.equal(isValidOverrideKey(bad), false, `不该接受 ${bad}`);
    assert.equal(parseOverrideKey(bad), null, `解析 ${bad} 应为 null`);
  }
  assert.equal(overrideKeyOf('host', '', 'model'), 'host:model');
  assert.equal(overrideKeyOf('ext', 'bili', 'refresh'), 'ext:bili:refresh');
  assert.equal(overrideKeyOf('other', 'x', 'y'), '');
  assert.ok(OVERRIDE_KEY_RE.test('host:model'));
  assert.ok(NAME_RE.test('选模型'));
  assert.equal(BAD_KEYS.length, 3);
  for (const k of BAD_KEYS) assert.equal(isBadKey(k), true);
});

test('normalizeName：trim+lowercase；空格/斜杠/超长/原型键拒绝；中文合法', () => {
  assert.equal(normalizeName(' 选模型 '), '选模型');
  assert.equal(normalizeName('Model'), 'model');
  assert.equal(normalizeName('a_b-1'), 'a_b-1');
  assert.equal(normalizeName('模型 2'), '');
  assert.equal(normalizeName('/模型'), '');
  assert.equal(normalizeName('a'.repeat(17)), '');
  assert.equal(normalizeName('a'.repeat(16)), 'a'.repeat(16));
  assert.equal(normalizeName(''), '');
  assert.equal(normalizeName(null), '');
  assert.equal(normalizeName('__proto__'), '', '原型键不是合法名字');
});

test('normalizeCommandOverride：字段归一、去重、限额、冷却夹紧、authorities 裁剪', () => {
  assert.equal(normalizeCommandOverride(null), null);
  assert.equal(normalizeCommandOverride([]), null);
  assert.equal(normalizeCommandOverride('x'), null);
  const withProto = JSON.parse('{"__proto__":{"x":1},"aliases":[]}');
  assert.equal(normalizeCommandOverride(withProto), null, '含自有原型键整条拒');

  assert.deepEqual(normalizeCommandOverride({}), {
    aliases: [], disabledNames: [], cooldownSec: 0, authorities: [],
  });

  const n = normalizeCommandOverride({
    aliases: [' 选模型 ', '选模型', 'a b', '/坏', 'Model2', 'x'.repeat(17), '一', '二', '三', '四'],
    disabledNames: ['换模型', '换模型', 'bad name', ...Array.from({ length: 20 }, (_, i) => `d${i}`)],
    cooldownSec: 1.5,
    authorities: [5, 1, 1, 0, 6, '2', 2.5, 3],
  });
  assert.deepEqual(n.aliases, ['选模型', 'model2', '一', '二'], '非法项丢弃、去重、最多 4 个');
  assert.equal(n.disabledNames.length, COMMAND_LIMITS.maxDisabledNames);
  assert.equal(n.disabledNames[0], '换模型');
  assert.equal(n.disabledNames[1], 'd0');
  assert.equal(n.cooldownSec, 2, '四舍五入');
  assert.deepEqual(n.authorities, [1, 3, 5]);

  assert.equal(normalizeCommandOverride({ cooldownSec: -1 }).cooldownSec, 0);
  assert.equal(normalizeCommandOverride({ cooldownSec: 86401 }).cooldownSec, 86400);
  assert.equal(normalizeCommandOverride({ cooldownSec: 'abc' }).cooldownSec, 0);
  assert.equal(normalizeCommandOverride({ cooldownSec: Infinity }).cooldownSec, 0);
  assert.equal(normalizeCommandOverride({ cooldownSec: null }).cooldownSec, 0);

  const clipped = normalizeCommandOverride({ authorities: [1, 3, 4, 5] }, [4, 5]);
  assert.deepEqual(clipped.authorities, [4, 5], 'authorities 裁到声明门允许子集');
  const clipped2 = normalizeCommandOverride({ authorities: [1, 3, 5] }, new Set([5]));
  assert.deepEqual(clipped2.authorities, [5]);
});

test('normalizeOverrides：只留合法键、最多 256 条、旧值/脏值归一为 {}', () => {
  assert.deepEqual(normalizeOverrides(undefined), {});
  assert.deepEqual(normalizeOverrides(null), {});
  assert.deepEqual(normalizeOverrides([]), {});
  assert.deepEqual(normalizeOverrides('x'), {});

  const fromJson = JSON.parse('{"__proto__":{"x":1},"constructor":{"x":1},"host:Bad":{"aliases":["x"]},"host:model":{"aliases":["选模型"],"cooldownSec":30}}');
  const n = normalizeOverrides(fromJson);
  assert.deepEqual(Object.keys(n), ['host:model']);
  assert.deepEqual(n['host:model'], { aliases: ['选模型'], disabledNames: [], cooldownSec: 30, authorities: [] });
  assert.equal(Object.getPrototypeOf(n), Object.prototype, '输出仍是普通对象');

  const many = {};
  for (let i = 0; i < 300; i++) many[`host:c${i}`] = { aliases: [] };
  const capped = normalizeOverrides(many);
  assert.equal(Object.keys(capped).length, COMMAND_LIMITS.maxOverrides);

  const overrides = { 'host:model': { aliases: ['选模型'], disabledNames: [], cooldownSec: 30, authorities: [4, 5] } };
  assert.deepEqual(getOverride(overrides, 'host:model').aliases, ['选模型']);
  assert.equal(getOverride(overrides, 'host:effort'), null);
  assert.equal(getOverride(overrides, '__proto__'), null);
  assert.equal(getOverride(null, 'host:model'), null);
  /** 只认自有键：原型上借来的键不算 */
  assert.equal(getOverride(Object.create(overrides), 'host:model'), null);
});

test('别名合并：声明在前、去重、总上限 4；触发名剔除禁用', () => {
  assert.deepEqual(mergeAliases(['模型', '换模型'], ['换模型', '选模型']), ['模型', '换模型', '选模型']);
  assert.deepEqual(mergeAliases(['a', 'b', 'c', 'd'], ['e']), ['a', 'b', 'c', 'd'], '超过 4 个时自定义被截掉，声明优先');
  assert.deepEqual(mergeAliases(['a'], ['b', 'c', 'd', 'e']), ['a', 'b', 'c', 'd']);
  assert.deepEqual(mergeAliases(null, null), []);

  assert.deepEqual(effectiveTriggerNames({
    name: 'model',
    declaredAliases: ['模型', '换模型'],
    customAliases: ['选模型'],
    disabledNames: ['换模型'],
  }), ['model', '模型', '选模型']);
  assert.deepEqual(effectiveTriggerNames({
    name: 'model',
    declaredAliases: ['模型'],
    customAliases: [],
    disabledNames: ['model'],
  }), ['模型'], '主名被禁但别名仍可用');
  assert.deepEqual(effectiveTriggerNames({
    name: 'model',
    declaredAliases: ['模型'],
    customAliases: [],
    disabledNames: ['model', '模型'],
  }), [], '全部禁用为空数组');
});

test('权限刻度：bucket/等级 → 5 主人 / 4 管理员 / 3 群管 / 2 助手 / 1 普通成员 / 0 未知', () => {
  assert.equal(resolveAuthorityLevel('owner'), 5);
  assert.equal(resolveAuthorityLevel('admin'), 4);
  assert.equal(resolveAuthorityLevel('manager'), 3);
  assert.equal(resolveAuthorityLevel('helper'), 2);
  assert.equal(resolveAuthorityLevel('member'), 1);
  for (const bad of ['unknown', '', '  ', 'guest', 'OWNER?', null, undefined, true]) {
    assert.equal(resolveAuthorityLevel(bad), 0, `${String(bad)} 应为 0`);
  }
  assert.equal(resolveAuthorityLevel(0), 5);
  assert.equal(resolveAuthorityLevel(1), 4);
  assert.equal(resolveAuthorityLevel(2), 3);
  assert.equal(resolveAuthorityLevel(3), 2);
  assert.equal(resolveAuthorityLevel(4), 1);
  assert.equal(resolveAuthorityLevel(10), 1, '10+ 插件等级归普通成员');
  assert.equal(resolveAuthorityLevel(9999), 1, '框架 9999 无权限等级按 bucketOfLevel 归 member');
  assert.equal(resolveAuthorityLevel(-1), 0, '负数非法按未知');
  assert.equal(resolveAuthorityLevel(NaN), 0);
  assert.equal(resolveAuthorityLevel(Infinity), 0);
  assert.equal(resolveAuthorityLevel('3'), 2, '数字字符串按等级');

  assert.equal(authorityAllowed([], 'unknown'), true, '空 authorities 不额外限制');
  assert.equal(authorityAllowed(null, 'member'), true);
  assert.equal(authorityAllowed([4, 5], 'owner'), true);
  assert.equal(authorityAllowed([4, 5], 'admin'), true);
  assert.equal(authorityAllowed([4, 5], 'manager'), false);
  assert.equal(authorityAllowed([5], 0), true, '数字等级 0 也是主人');
  assert.equal(authorityAllowed([4, 5], 'unknown'), false, '未知永不满足');
  assert.equal(authorityAllowed([4, 5], ''), false);

  assert.deepEqual(authorityLevelsForGate({ ownerOnly: true }), [5]);
  assert.deepEqual(authorityLevelsForGate({ admin: true }), [4, 5]);
  assert.deepEqual(authorityLevelsForGate({ admin: true, ownerOnly: true }), [5], 'ownerOnly 优先');
  assert.deepEqual(authorityLevelsForGate({}), [1, 2, 3, 4, 5]);
});

test('冷却键：命令+会话+用户；缺任一项不冷却', () => {
  assert.equal(cooldownKeyOf('host:model', 'g1', 'u1'), 'host:model\0g1\0u1');
  assert.equal(cooldownKeyOf('host:model', '', 'u1'), '');
  assert.equal(cooldownKeyOf('host:model', 'g1', ''), '');
  assert.equal(cooldownKeyOf('', 'g1', 'u1'), '');
});

test('配置：commands.overrides 默认存在、旧配置读成 {}、脏值双向归一、legacy disabled 保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-commands-cfg-'));
  process.env.DSH_ROOST_DATA = dir;
  const { DEFAULTS } = await import('../src/config.js?t=' + Date.now());
  assert.deepEqual(DEFAULTS.commands.overrides, {}, 'overrides 必须是空 shape（开放字典）');

  // 旧配置：没有 overrides，有 legacy disabled 与字符串 enabled
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    commands: { enabled: 'false', disabled: ['mood', 'diary', '1BAD'] },
  }), 'utf8');
  const m1 = await import('../src/config.js?t=' + (Date.now() + 1));
  const old = m1.loadConfig();
  assert.equal(old.commands.enabled, false, '字符串 "false" 仍关');
  assert.deepEqual(old.commands.disabled, ['mood', 'diary'], 'legacy disabled 保留并归一');
  assert.deepEqual(old.commands.overrides, {}, '旧配置读成空覆盖');

  // 脏覆盖读盘归一
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    commands: {
      enabled: true,
      disabled: ['mood'],
      overrides: {
        'host:model': {
          aliases: [' 选模型 ', '选模型', 'bad name', '/x'],
          disabledNames: ['换模型', '不是触发名'],
          cooldownSec: 999999,
          authorities: [0, 6, 2, 2, 5, '1'],
        },
        'host:Bad': { aliases: ['x'] },
        'ext:bili:refresh': { aliases: ['刷一下'], cooldownSec: 30, authorities: [4, 5] },
        '__proto__': JSON.parse('{"x":1}'),
      },
    },
  }), 'utf8');
  const m2 = await import('../src/config.js?t=' + (Date.now() + 2));
  const cfg = m2.loadConfig();
  assert.deepEqual(Object.keys(cfg.commands.overrides).sort(), ['ext:bili:refresh', 'host:model']);
  assert.deepEqual(cfg.commands.overrides['host:model'], {
    aliases: ['选模型'],
    disabledNames: ['换模型', '不是触发名'],
    cooldownSec: 86400,
    authorities: [2, 5],
  });
  assert.deepEqual(cfg.commands.disabled, ['mood'], 'legacy disabled 保留');

  // 存盘：空 overrides 不丢，非空 overrides 保留
  const savedEmpty = m2.saveConfig({
    ...cfg,
    commands: { enabled: true, disabled: ['mood'], overrides: {} },
  });
  assert.deepEqual(savedEmpty.commands.overrides, {});
  const onDiskEmpty = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(onDiskEmpty.commands.overrides, {}, '空 overrides 存盘后仍在');
  assert.deepEqual(onDiskEmpty.commands.disabled, ['mood']);

  m2.saveConfig({
    ...savedEmpty,
    commands: {
      enabled: false,
      disabled: ['mood'],
      overrides: {
        'host:model': { aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5] },
      },
    },
  });
  const onDisk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.deepEqual(onDisk.commands.overrides, {
    'host:model': { aliases: ['选模型'], disabledNames: ['换模型'], cooldownSec: 30, authorities: [4, 5] },
  }, 'overrides 开放字典不在 pruneTo 时被裁掉');
  assert.equal(onDisk.commands.enabled, false);
  assert.deepEqual(onDisk.commands.disabled, ['mood']);
});
