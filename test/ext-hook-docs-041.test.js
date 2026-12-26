/**
 * 041：037 扩展事件钩子文档与类型同步守卫。
 *
 * 037 新增的进程内扩展 `hooks.on(name, fn)` 最小 API 此前只在代码注释与报告里说明；
 * 本测试守住三份对外文档不再漂移：
 *  - 白名单 `EXT_EVENT_HOOKS` 每个钩子名都出现在 docs/API.md、docs/extension.d.ts、
 *    docs/写一个扩展.md（以后新增钩子忘了同步文档会红）；
 *  - `renderApiMd` / `renderDts` 与磁盘生成物完全相等（与 `ext-docs:check` 同口径）；
 *  - `docs/写一个扩展.md` §3.7 的关键契约齐全；
 *  - `extension.d.ts` 的钩子字面量来自 `EXT_EVENT_HOOKS`，`API.md` §12 清单一致；
 *  - 超时常量 `EXT_HOOK_TIMEOUT_MS` 与注册表默认值一致（只导出常量，行为不变）。
 *
 * 跑法：node --test test/ext-hook-docs-041.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { renderApiMd, renderDts } from '../src/ext-docs.js';
import {
  EXT_EVENT_HOOKS,
  EXT_HOOK_TIMEOUT_MS,
  createExtHookRegistry,
} from '../src/ext-api-hooks.js';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const VERSION = JSON.parse(read('package.json')).version;
const API_MD = read('docs/API.md');
const DTS = read('docs/extension.d.ts');
const GUIDE = read('docs/写一个扩展.md');
const HOOKS_TS = read('ts-src/ext-api-hooks.ts');

/** 取 start 之后、end 之前的正文（找不到标记直接失败，避免静默空段）。 */
function between(text, start, end) {
  const a = text.indexOf(start);
  assert.notEqual(a, -1, `找不到起始标记：${start}`);
  const b = text.indexOf(end, a + start.length);
  assert.notEqual(b, -1, `找不到结束标记：${end}`);
  return text.slice(a + start.length, b);
}

const guide37 = between(GUIDE, '### 3.7 ', '\n## 4. ');
const api12Start = API_MD.indexOf('## 12. ');
assert.notEqual(api12Start, -1, 'docs/API.md 缺第 12 节');
const api12 = API_MD.slice(api12Start);

test('041-1 白名单 EXT_EVENT_HOOKS 的每个钩子名都出现在三份对外文档里', () => {
  assert.ok(Array.isArray(EXT_EVENT_HOOKS) && EXT_EVENT_HOOKS.length > 0, 'EXT_EVENT_HOOKS 不能为空');
  for (const name of EXT_EVENT_HOOKS) {
    assert.ok(API_MD.includes(name), `docs/API.md 缺钩子名：${name}`);
    assert.ok(DTS.includes(`'${name}'`), `docs/extension.d.ts 缺钩子字面量：'${name}'`);
    assert.ok(GUIDE.includes(name), `docs/写一个扩展.md 缺钩子名：${name}`);
    assert.ok(guide37.includes(name), `docs/写一个扩展.md §3.7 缺钩子名：${name}`);
  }
});

test('041-2 renderApiMd / renderDts 与磁盘生成物完全一致', () => {
  assert.equal(API_MD, renderApiMd({ version: VERSION }), 'docs/API.md 与源码生成结果不一致（重跑 npm run ext-docs）');
  assert.equal(DTS, renderDts(), 'docs/extension.d.ts 与源码生成结果不一致（重跑 npm run ext-docs）');
});

test('041-3 写一个扩展.md §3.7 关键契约齐全', () => {
  assert.ok(guide37.length > 400, '§3.7 应有实质内容，不是一句「见 API.md」');
  for (const kw of [
    'inprocess',
    'MCP/stdio',
    'worker',
    '脚本形态',
    'hooks?.on?.',
    '同步',
    'async',
    'Promise',
    `${EXT_HOOK_TIMEOUT_MS}ms`,
    'fail-open',
    '{ reply: false }',
    'off',
    'token',
    '停用 / 卸载 / 重载',
    '自动反注册',
    '同 id',
    '替换',
    '不负责真正发消息',
  ]) {
    assert.ok(guide37.includes(kw), `§3.7 缺关键契约：${kw}`);
  }
  assert.doesNotMatch(guide37, /可异步|异步执行/, '§3.7 不应暗示钩子可异步');
});

test('041-4 extension.d.ts 类型齐全且钩子字面量来自 EXT_EVENT_HOOKS；API.md 清单一致', () => {
  for (const name of [
    'ExtEventHookName', 'GroupDecideDecision', 'GroupDecideInfo',
    'GroupDecideHook', 'ExtHooksOnResult', 'ExtHooksApi',
  ]) {
    assert.ok(DTS.includes(`export type ${name} =`) || DTS.includes(`export interface ${name} {`),
      `docs/extension.d.ts 缺类型：${name}`);
  }
  assert.match(DTS, /export interface ExtHooksApi \{\s*on\(name: ExtEventHookName, fn: GroupDecideHook\): ExtHooksOnResult;\s*\}/,
    'ExtHooksApi.on 签名应与实现一致');
  assert.ok(DTS.includes('[key: string]: any;'), 'GroupDecideDecision 应保留扩展字段索引签名');
  assert.ok(DTS.includes('off?: () => void;'), 'ExtHooksOnResult 应带 off 句柄');

  const union = between(DTS, 'export type ExtEventHookName =', ';');
  const literals = [...union.matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(literals, [...EXT_EVENT_HOOKS], 'ExtEventHookName 字面量应严格等于 EXT_EVENT_HOOKS');

  const hookLike = new Set([...api12.matchAll(/`([a-z][a-z0-9-]*\/[a-z][a-z0-9-]*)`/g)].map((m) => m[1]));
  assert.deepEqual([...hookLike].sort(), [...EXT_EVENT_HOOKS].sort(), 'API.md §12 钩子清单应与 EXT_EVENT_HOOKS 一致');
  assert.ok(api12.includes(`**${EXT_HOOK_TIMEOUT_MS}ms**`), 'API.md §12 超时应由 EXT_HOOK_TIMEOUT_MS 生成');
  assert.ok(api12.includes('hooks?.on?.'), 'API.md §12 应写旧宿主守卫');
  assert.ok(api12.includes('写一个扩展.md') && api12.includes('§3.7'), 'API.md §12 应指向教程 §3.7');
});

test('041-5 超时常量导出等于注册表默认值，默认注册表按该值 fail-open', () => {
  assert.equal(EXT_HOOK_TIMEOUT_MS, 300, 'EXT_HOOK_TIMEOUT_MS 应为 300');
  assert.match(HOOKS_TS, /timeoutMs = EXT_HOOK_TIMEOUT_MS/, '注册表默认 timeoutMs 应引用导出常量，不写第二份数字');

  const logs = [];
  const reg = createExtHookRegistry({ log: (m) => logs.push(m) });
  const r = reg.register('group/decide', () => {
    const until = Date.now() + EXT_HOOK_TIMEOUT_MS + 30;
    while (Date.now() < until) { /* 同步卡满超时 */ }
    return { reply: false, reason: 'slow' };
  }, { id: 'slow', owner: 'slow' });
  assert.equal(r.ok, true);
  const out = reg.runGroupDecide({ reply: true, mode: 'must', reason: '原判定' }, { chatId: 'G' });
  assert.equal(out.reply, true, '超时应 fail-open 保持原判定');
  assert.equal(out.reason, '原判定');
  assert.ok(logs.some((m) => m.includes(`>${EXT_HOOK_TIMEOUT_MS}ms`)), '日志应带默认超时毫秒数');
});
