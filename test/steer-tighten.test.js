/**
 * 群聊 owner 轮 + 群友 steer 插话的工具收紧（对齐 aurabot ownerTools）。
 *
 * 安全判据抽成纯函数 `shouldSteerTighten` 单测；宿主侧的编排（steer 成功后
 * 收紧、轮末 LIFO 恢复并清空）用结构断言钉住，防止后人改动时把这道闸拆掉。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shouldSteerTighten } from '../src/permissions.js';

test('owner 轮 + 非 owner/admin 插话 → 收紧', () => {
  for (const b of ['member', 'helper', 'manager', 'unknown', '']) {
    assert.equal(shouldSteerTighten('owner', b), true, `${b || '(空)'} 插话应收紧`);
  }
});

test('owner 轮 + owner/admin 插话 → 不收紧（可信身份）', () => {
  assert.equal(shouldSteerTighten('owner', 'owner'), false);
  assert.equal(shouldSteerTighten('owner', 'admin'), false);
});

test('非 owner 轮一律不额外收紧（本来已按触发者收过）', () => {
  for (const t of ['member', 'admin', 'helper', 'unknown', '']) {
    assert.equal(shouldSteerTighten(t, 'member'), false, `turn=${t || '(空)'} 不该再收`);
    assert.equal(shouldSteerTighten(t, 'owner'), false);
  }
});

test('结构：收紧用整层 restrictTurnTools，不列固定工具名', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('async function tightenForSteer'), src.indexOf('这个会话当前人格声明的工具限制'));
  assert.match(fn, /restrictTurnTools\(agent, \{ mode: 'chat', bucket: steererBucket, chatId \}\)/,
    '必须走整层收紧（白名单差集），不能列固定 deny 名单');
  assert.match(fn, /shouldSteerTighten\(turnBucket, steererBucket\)/, '必须按判据决定是否收紧');
  assert.match(fn, /isPrivateKind/, '必须排除私聊');
});

test('结构：只在 steer 成功之后收紧，失败回退攒批时不动权限', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const steered = await turns.steer'), src.indexOf('return steered;'));
  assert.match(block, /if \(steered\)/, '必须有 steer 成功判断');
  assert.ok(block.indexOf('await turns.steer') < block.indexOf('if (steered)'), '先 steer 再判成功');
  assert.match(block, /tightenForSteer/, '成功后调收紧');
});

test('结构：轮末 LIFO 恢复并清空收紧句柄，防泄漏到下一轮', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const block = src.slice(src.indexOf('const tightens = steerTightens.get'), src.indexOf('if (sid) speaker.delete'));
  assert.match(block, /steerTightens\.delete/, '必须清空，不能泄漏到下一轮');
  assert.match(block, /i = tightens\.length - 1; i >= 0; i--/, '必须 LIFO 逆序恢复');
  assert.match(block, /tightens\[i\]\?\.\(\)/, '逐个调用 off 恢复');
});

test('结构：身份查不到按 unknown 收紧（fail-closed）', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('async function tightenForSteer'), src.indexOf('这个会话当前人格声明的工具限制'));
  assert.match(fn, /let steererBucket = 'unknown'/, '默认身份必须是 unknown');
  assert.match(fn, /按未知身份收紧/, '查询失败要打日志说明按未知收紧');
});
