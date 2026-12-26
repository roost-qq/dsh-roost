/**
 * 037：扩展 `group/decide` 钩子注册接线回归。
 *
 * 覆盖：扩展经 `createActions({ hooks })` 注册 → decider 否决生效；卸载/停用/重载反注册；
 * 同扩展 id 去重；未知钩子名拒绝；异常/Promise/超时 fail-open；多扩展按注册顺序；
 * 旧扩展（不用 hooks）不回归；工厂失败回滚本次注册。
 *
 * 跑法：node --test test/ext-hook-register.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createExtHookRegistry } from '../src/ext-api-hooks.js';
import {
  warmInProcess,
  forgetInProcess,
  reloadInProcess,
  runInProcessAction,
  clearInProcessCache,
} from '../src/ext-inprocess.js';

let seq = 0;

function makeExt(source) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-hook037-'));
  writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  return { root, id: `h${++seq}`, entry: 'main.mjs' };
}

function cleanupExt(ext) {
  try { forgetInProcess(ext.id, 'test-cleanup'); } catch { /* 旁路 */ }
  try { clearInProcessCache(ext.id, 'test-cleanup'); } catch { /* 旁路 */ }
  try { rmSync(ext.root, { recursive: true, force: true }); } catch { /* Windows 偶发 EBUSY */ }
}

const ORIGINAL = { reply: true, mode: 'must', reason: '原判定' };

test('037 注册表：同 id 去重、token 注销不误删新注册、unregisterOwner 清理、未知钩子拒绝', () => {
  const logs = [];
  const reg = createExtHookRegistry({ log: (m) => logs.push(m), timeoutMs: 50 });
  assert.equal(reg.register('unknown/hook', () => {}, { id: 'a' }).ok, false);
  assert.equal(reg.register('group/decide', 'not-a-fn', { id: 'a' }).ok, false);

  const r1 = reg.register('group/decide', () => ({ reply: false, reason: 'a1' }), { id: 'a', owner: 'a' });
  const r2 = reg.register('group/decide', () => ({ reply: false, reason: 'a2' }), { id: 'a', owner: 'a' });
  assert.equal(r1.ok, true);
  assert.equal(reg.list()['group/decide'].filter((x) => x === 'a').length, 1, '同扩展 id 去重');
  assert.equal(reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' }).reason, 'a2', '新注册替换旧钩子');

  assert.equal(reg.unregister('group/decide', 'a', r1.token), 0, '旧 token 不删新注册');
  assert.deepEqual(reg.list()['group/decide'], ['a']);
  assert.equal(reg.unregister('group/decide', 'a', r2.token), 1);
  assert.equal(reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' }).reply, true);

  reg.register('group/decide', () => ({ reply: false }), { id: 'b', owner: 'b' });
  reg.register('group/decide', () => ({ reply: false }), { id: 'c', owner: 'c' });
  assert.equal(reg.unregisterOwner('b'), 1);
  assert.deepEqual(reg.list()['group/decide'], ['c']);
  assert.equal(reg.unregisterOwner(''), 0);
});

test('037 进程内扩展注册 group/decide：否决生效、卸载后消失、重载按新版本替换/移除', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const srcV1 = `
export function createActions({ hooks }) {
  const r = hooks.on('group/decide', () => ({ reply: false, reason: 'veto-v1' }));
  return { regOk: () => r.ok };
}
`;
  const ext = makeExt(srcV1);
  try {
    const w = await warmInProcess({ ...ext, hookRegistry: reg });
    assert.equal(w.ok, true);
    assert.deepEqual(reg.list()['group/decide'], [ext.id]);
    const veto = reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' });
    assert.equal(veto.reply, false);
    assert.equal(veto.reason, 'veto-v1');

    // 模拟卸载 / 停用：forgetInProcess 清缓存并反注册钩子
    forgetInProcess(ext.id, 'uninstall');
    assert.deepEqual(reg.list()['group/decide'] || [], []);
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' }).reply, true, '卸载后恢复原判定');

    // 重载为新版本：同一扩展 id 替换（不叠加），新钩子生效
    const srcV2 = `
export function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false, reason: 'veto-v2' }));
  return { ping: () => 'pong' };
}
`;
    writeFileSync(join(ext.root, 'main.mjs'), srcV2, 'utf8');
    const r2 = await reloadInProcess({ ...ext, hookRegistry: reg });
    assert.equal(r2.ok, true);
    assert.deepEqual(reg.list()['group/decide'], [ext.id]);
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' }).reason, 'veto-v2');

    // 重载为不再注册钩子的版本：旧钩子被移除
    writeFileSync(join(ext.root, 'main.mjs'), 'export function createActions() { return { ping: () => 1 }; }\n', 'utf8');
    const r3 = await reloadInProcess({ ...ext, hookRegistry: reg });
    assert.equal(r3.ok, true);
    assert.deepEqual(reg.list()['group/decide'] || [], []);
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' }).reply, true);
  } finally {
    cleanupExt(ext);
  }
});

test('037 多扩展按注册顺序执行，逐个卸载互不影响', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 50 });
  const mk = (tag) => makeExt(`
export function createActions({ hooks }) {
  hooks.on('group/decide', (d) => ({ reason: (d.reason || '') + '+${tag}' }));
  return { ok: () => true };
}
`);
  const a = mk('a');
  const b = mk('b');
  try {
    assert.equal((await warmInProcess({ ...a, hookRegistry: reg })).ok, true);
    assert.equal((await warmInProcess({ ...b, hookRegistry: reg })).ok, true);
    assert.deepEqual(reg.list()['group/decide'], [a.id, b.id], '按注册顺序');
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, '原判定+a+b');
    forgetInProcess(a.id, 'uninstall');
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, '原判定+b', '只移除被卸载扩展的钩子');
    forgetInProcess(b.id, 'uninstall');
    assert.equal(reg.runGroupDecide({ ...ORIGINAL }, {}).reason, '原判定');
  } finally {
    cleanupExt(a);
    cleanupExt(b);
  }
});

test('037 未知钩子名/非函数被拒，工厂失败回滚本次注册', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 5 });
  const badName = makeExt(`
export function createActions({ hooks }) {
  return {
    tryBad: () => hooks.on('group/decide/extra', () => ({ reply: false })),
    tryNonFn: () => hooks.on('group/decide', 'nope'),
  };
}
`);
  try {
    const bad = await runInProcessAction({ ...badName, action: 'tryBad', hookRegistry: reg });
    assert.equal(bad.handled, true);
    assert.equal(bad.result.ok, false);
    assert.match(bad.result.reason, /未知钩子/);
    const nonFn = await runInProcessAction({ ...badName, action: 'tryNonFn', hookRegistry: reg });
    assert.equal(nonFn.result.ok, false);
    assert.match(nonFn.result.reason, /必须是函数/);
    assert.deepEqual(reg.list()['group/decide'] || [], []);
  } finally {
    cleanupExt(badName);
  }

  const broken = makeExt(`
export function createActions({ hooks }) {
  hooks.on('group/decide', () => ({ reply: false }));
  throw new Error('factory boom');
}
`);
  try {
    const w = await warmInProcess({ ...broken, hookRegistry: reg });
    assert.equal(w.ok, false);
    assert.deepEqual(reg.list()['group/decide'] || [], [], '工厂失败回滚本次注册');
  } finally {
    cleanupExt(broken);
  }
});

test('037 钩子异常/Promise/超时一律 fail-open 保持原判定并记日志', async () => {
  const logs = [];
  const reg = createExtHookRegistry({ log: (m) => logs.push(m), timeoutMs: 5 });
  const failOpen = makeExt(`
export function createActions({ hooks }) {
  return {
    install(mode) {
      if (mode === 'throw') return hooks.on('group/decide', () => { throw new Error('钩子炸了'); }).ok;
      if (mode === 'async') return hooks.on('group/decide', () => Promise.resolve({ reply: false })).ok;
      return hooks.on('group/decide', () => { const until = Date.now() + 20; while (Date.now() < until) {} return { reply: false }; }).ok;
    },
  };
}
`);
  try {
    for (const mode of ['throw', 'async', 'slow']) {
      const r = await runInProcessAction({ ...failOpen, action: 'install', payload: mode, hookRegistry: reg });
      assert.equal(r.result, true, `${mode} 注册成功`);
      const out = reg.runGroupDecide({ ...ORIGINAL }, { chatId: 'G' });
      assert.equal(out.reply, true, `${mode} 应 fail-open 保持原判定`);
      clearInProcessCache(failOpen.id, 'test');
    }
    assert.ok(logs.some((m) => m.includes('保持原判定')), '异常记日志');
    assert.ok(logs.some((m) => m.includes('Promise')), 'Promise 记日志');
    assert.ok(logs.some((m) => m.includes('超时')), '超时记日志');
  } finally {
    cleanupExt(failOpen);
  }
});

test('037 不用 hooks 的旧扩展不回归；脚本形态不注入 hooks', async () => {
  const reg = createExtHookRegistry({ log: () => {}, timeoutMs: 5 });
  const legacy = makeExt('export function createActions() { return { ping: () => "pong" }; }\n');
  try {
    const r = await runInProcessAction({ ...legacy, action: 'ping', hookRegistry: reg });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'pong');
    assert.deepEqual(reg.list()['group/decide'] || [], []);
  } finally {
    cleanupExt(legacy);
  }

  const scriptExt = makeExt(`
export function createActions({ hooks }) {
  return { hasHooks: () => typeof hooks };
}
`);
  try {
    const r = await runInProcessAction({ ...scriptExt, action: 'hasHooks', script: true, perms: ['panel:action'], hookRegistry: reg });
    assert.equal(r.handled, true);
    assert.equal(r.result, 'undefined', '脚本形态不注入 hooks（沿用权限模型）');
  } finally {
    cleanupExt(scriptExt);
  }
});
