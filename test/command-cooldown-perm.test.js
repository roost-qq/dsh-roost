/**
 * U56：指令覆盖的运行时判定（触发名禁用 / 权限覆盖 / 冷却 / 上报 specs）
 *
 * 跑法：node --test test/command-cooldown-perm.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HOST_COMMANDS,
  hostCommandSpecs,
  hostCommandGate,
  extCommandGate,
  noteCommandCooldown,
} from '../src/chat-commands.js';

const EMPTY_OV = () => ({ aliases: [], disabledNames: [], cooldownSec: 0, authorities: [] });
const msgOf = (over = {}) => ({
  chat: { chatId: 'g1', kind: 'group', ...(over.chat || {}) },
  sender: { openid: 'u1', name: '张三', ...(over.sender || {}) },
  command: 'model',
  args: [],
  content: '/model',
  ...over,
});

test('清单：默认无覆盖时 14 条输出与既有断言逐项一致、无 hidden 字段', () => {
  const specs = hostCommandSpecs({ prefix: '/' });
  assert.equal(specs.length, 14);
  const model = specs.find((s) => s.name === 'model');
  assert.deepEqual(model.aliases, ['模型', '换模型']);
  assert.deepEqual(Object.keys(model).sort(), ['admin', 'aliases', 'desc', 'name', 'ownerOnly', 'usage']);
  assert.equal(model.admin, true);
  assert.equal(model.ownerOnly, false);
  assert.equal(specs.find((s) => s.name === 'reset').ownerOnly, true);
  assert.equal('hidden' in model, false);
});

test('清单：合并自定义别名（声明在前）；禁用别名/主名/全部触发名的表现', () => {
  const base = { 'host:model': { ...EMPTY_OV(), aliases: ['选模型'] } };
  const merged = hostCommandSpecs({ prefix: '!', overrides: base }).find((s) => s.name === 'model');
  assert.deepEqual(merged.aliases, ['模型', '换模型', '选模型']);
  assert.equal(merged.usage.startsWith('!'), true);
  assert.equal('hidden' in merged, false);

  const disableAlias = hostCommandSpecs({
    overrides: { 'host:model': { ...EMPTY_OV(), disabledNames: ['换模型'] } },
  }).find((s) => s.name === 'model');
  assert.deepEqual(disableAlias.aliases, ['模型']);

  const disablePrimary = hostCommandSpecs({
    overrides: { 'host:model': { ...EMPTY_OV(), disabledNames: ['model'] } },
  }).find((s) => s.name === 'model');
  assert.ok(disablePrimary, '主名被禁但还有别名时仍上报');
  assert.equal(disablePrimary.hidden, true, '主名隐藏、别名仍可用');
  assert.deepEqual(disablePrimary.aliases, ['模型', '换模型']);

  const allOff = hostCommandSpecs({
    overrides: { 'host:model': { ...EMPTY_OV(), disabledNames: ['model', '模型', '换模型'] } },
  });
  assert.equal(allOff.some((s) => s.name === 'model'), false, '全部触发名禁用时整条不上报');
  assert.equal(allOff.length, 13);

  const tooMany = hostCommandSpecs({
    overrides: { 'host:model': { ...EMPTY_OV(), aliases: ['选模型', '换一换', '看看'] } },
  }).find((s) => s.name === 'model');
  assert.deepEqual(tooMany.aliases, ['模型', '换模型', '选模型', '换一换'], '声明在前且最多 4 个');
});

test('宿主 gate：legacy disabled / 触发名禁用读 msg.command（不是 data.name）', async () => {
  const no = await hostCommandGate({ name: 'model', msg: msgOf(), commands: {} });
  assert.equal(no.ok, true);
  assert.equal(no.canonical, 'model');

  const legacy = await hostCommandGate({
    name: 'mood', msg: msgOf({ command: 'mood' }),
    commands: { disabled: ['mood'] },
  });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.code, 'disabled');
  assert.equal(legacy.message, '这个命令已被禁用');

  const overrides = { 'host:model': { ...EMPTY_OV(), disabledNames: ['换模型'] } };
  /** 反例：data.name 是主名 model，但真实触发词是「换模型」——必须按 msg.command 拒 */
  const viaAlias = await hostCommandGate({
    name: 'model', msg: msgOf({ command: '换模型' }),
    commands: { overrides },
  });
  assert.equal(viaAlias.ok, false, '禁用按真实触发词生效');
  assert.equal(viaAlias.code, 'disabled');

  const viaPrimary = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }),
    commands: { overrides },
  });
  assert.equal(viaPrimary.ok, true);
  const viaOtherAlias = await hostCommandGate({
    name: 'model', msg: msgOf({ command: '模型' }),
    commands: { overrides },
  });
  assert.equal(viaOtherAlias.ok, true, '未禁用的声明别名仍可用');

  const primaryOff = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }),
    commands: { overrides: { 'host:model': { ...EMPTY_OV(), disabledNames: ['model'] } } },
  });
  assert.equal(primaryOff.ok, false);
  const aliasOn = await hostCommandGate({
    name: 'model', msg: msgOf({ command: '模型' }),
    commands: { overrides: { 'host:model': { ...EMPTY_OV(), disabledNames: ['model'] } } },
  });
  assert.equal(aliasOn.ok, true, '主名被禁但别名仍启用时走别名可用');

  const customAlias = await hostCommandGate({
    name: 'model', msg: msgOf({ command: '选模型' }),
    commands: { overrides: { 'host:model': { ...EMPTY_OV(), aliases: ['选模型'] } } },
  });
  assert.equal(customAlias.ok, true);
});

test('宿主 gate：权限覆盖只收紧，roles.resolve 失败按无权限拒；未配置不查档', async () => {
  let calls = 0;
  const resolveBucket = async (m) => { calls++; return m?.bucket || 'member'; };
  const commands = {
    overrides: { 'host:model': { ...EMPTY_OV(), authorities: [4, 5] } },
  };
  const owner = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', bucket: 'owner' }),
    commands, resolveBucket,
  });
  assert.equal(owner.ok, true);
  const admin = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', bucket: 'admin' }),
    commands, resolveBucket,
  });
  assert.equal(admin.ok, true);
  const member = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', bucket: 'member' }),
    commands, resolveBucket,
  });
  assert.equal(member.ok, false);
  assert.equal(member.code, 'forbidden');
  assert.match(member.message, /权限不够/);

  const unknown = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', bucket: 'unknown' }),
    commands, resolveBucket,
  });
  assert.equal(unknown.ok, false, '未知档 0 永不满足');

  const boom = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }),
    commands,
    resolveBucket: async () => { throw new Error('roles.resolve 超时'); },
  });
  assert.equal(boom.ok, false, 'resolve 失败按无权限拒绝');
  assert.equal(boom.code, 'forbidden');

  calls = 0;
  const noAuth = await hostCommandGate({ name: 'model', msg: msgOf({ command: 'model' }), commands: {}, resolveBucket });
  assert.equal(noAuth.ok, true);
  assert.equal(calls, 0, '没配 authorities 不查档');
});

test('宿主 gate：冷却按命令+群+用户，未到拒并回剩余秒；单聊/换用户不互相影响', async () => {
  const cooldowns = new Map();
  const commands = {
    overrides: { 'host:model': { ...EMPTY_OV(), cooldownSec: 30 } },
  };
  const t0 = 1_700_000_000_000;
  const first = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }), commands, cooldowns, now: t0,
  });
  assert.equal(first.ok, true);
  assert.equal(first.cooldownSec, 30);
  assert.ok(first.cooldownKey.includes('host:model'));
  noteCommandCooldown(cooldowns, first.cooldownKey, t0);

  const second = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }), commands, cooldowns, now: t0 + 10_000,
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'cooldown');
  assert.equal(second.message, '这个命令 20 秒后才能再用');
  assert.equal(second.left, 20);

  const otherUser = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }), commands, cooldowns, now: t0 + 10_000,
  });
  assert.equal(otherUser.ok, false, '同会话同用户仍受限');
  const differentUser = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', sender: { openid: 'u2' } }), commands, cooldowns, now: t0 + 10_000,
  });
  assert.equal(differentUser.ok, true, '别的用户不受影响');
  const differentChat = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', chat: { chatId: 'g2' } }), commands, cooldowns, now: t0 + 10_000,
  });
  assert.equal(differentChat.ok, true, '别的群不受影响');

  const after = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }), commands, cooldowns, now: t0 + 30_000,
  });
  assert.equal(after.ok, true, '到点恢复');

  const noChat = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', chat: { chatId: '' } }), commands, cooldowns, now: t0 + 1_000,
  });
  assert.equal(noChat.ok, true, '缺 chatId 无法隔离时不冷却');
  assert.equal(noChat.cooldownKey, '');
  const noUser = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model', sender: { openid: '' } }), commands, cooldowns, now: t0 + 1_000,
  });
  assert.equal(noUser.ok, true, '缺 userId 无法隔离时不冷却');
  assert.equal(noUser.cooldownKey, '');
});

test('被权限拒绝不写冷却；noteCommandCooldown 惰性清理超 2000 条', async () => {
  const cooldowns = new Map();
  const commands = {
    overrides: { 'host:model': { ...EMPTY_OV(), cooldownSec: 30, authorities: [5] } },
  };
  const denied = await hostCommandGate({
    name: 'model', msg: msgOf({ command: 'model' }),
    commands, cooldowns, now: 1000,
    resolveBucket: async () => 'member',
  });
  assert.equal(denied.ok, false);
  assert.equal(cooldowns.size, 0, '被拒的命令不占冷却');

  const t0 = 1_700_000_000_000;
  const old = t0 - 25 * 60 * 60 * 1000;
  for (let i = 0; i < 2100; i++) cooldowns.set(`k${i}`, old);
  noteCommandCooldown(cooldowns, 'fresh', t0);
  assert.ok(cooldowns.size <= 2000, '清理后不超过 2000 条');
  assert.equal(cooldowns.get('fresh'), t0);

  const recent = new Map();
  for (let i = 0; i < 2100; i++) recent.set(`r${i}`, t0 - 1000);
  noteCommandCooldown(recent, 'fresh2', t0);
  assert.equal(recent.size, 2000);
  assert.equal(recent.get('fresh2'), t0);
});

test('扩展 gate：按 ext:<id>:<name> 查覆盖，禁用/权限/冷却与宿主同口径', async () => {
  const overrides = {
    'ext:bili:refresh': {
      aliases: ['刷一下'], disabledNames: ['刷新'], cooldownSec: 10, authorities: [3, 4, 5],
    },
  };
  const declaredAliases = ['刷新'];
  const deniedAlias = await extCommandGate({
    extId: 'bili', name: 'refresh', declaredAliases, overrides,
    msg: msgOf({ command: '刷新' }),
  });
  assert.equal(deniedAlias.ok, false);
  assert.equal(deniedAlias.code, 'disabled');

  const deniedPerm = await extCommandGate({
    extId: 'bili', name: 'refresh', declaredAliases, overrides,
    msg: msgOf({ command: 'refresh' }),
    resolveBucket: async () => 'member',
  });
  assert.equal(deniedPerm.ok, false);
  assert.equal(deniedPerm.code, 'forbidden');

  const ok = await extCommandGate({
    extId: 'bili', name: 'refresh', declaredAliases, overrides,
    msg: msgOf({ command: '刷一下' }),
    resolveBucket: async () => 'manager',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.cooldownSec, 10);
  assert.ok(ok.cooldownKey.includes('ext:bili:refresh'));

  const noOverride = await extCommandGate({
    extId: 'bili', name: 'hot', declaredAliases: [], overrides,
    msg: msgOf({ command: 'hot' }),
  });
  assert.equal(noOverride.ok, true);
  assert.equal(noOverride.cooldownSec, 0);
});

test('HOST_COMMANDS 14 条顺序仍与既有断言一致', () => {
  assert.deepEqual(HOST_COMMANDS.slice(0, 3).map((c) => c.name), ['model', 'effort', 'silent']);
  assert.equal(HOST_COMMANDS.length, 14);
});
