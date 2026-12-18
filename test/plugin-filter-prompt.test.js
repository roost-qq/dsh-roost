/**
 * U55 批 3：plugin-filter-prompt 纯逻辑（system ≤1000 / user ≤2000 / 字段表 13 项）
 *
 * 跑法：node --test test/plugin-filter-prompt.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  PLUGIN_FILTER_SYSTEM,
  PLUGIN_FILTER_FIELDS,
  PLUGIN_FILTER_MAX_USER_PROMPT,
  buildPluginFilterUserPrompt,
} from '../src/plugin-filter-prompt.js';

test('system 常量：≤1000 字，只含角色/输出约束（单条表达式、不要解释、不要 Markdown/代码围栏）', () => {
  assert.equal(typeof PLUGIN_FILTER_SYSTEM, 'string');
  assert.ok(PLUGIN_FILTER_SYSTEM.length > 0, 'system 不能为空');
  assert.ok(PLUGIN_FILTER_SYSTEM.length <= 1000, `system 超过 1000 字：${PLUGIN_FILTER_SYSTEM.length}`);
  for (const word of ['只输出一条表达式', '不要解释', 'Markdown', '代码围栏']) {
    assert.ok(PLUGIN_FILTER_SYSTEM.includes(word), `system 缺约束：${word}`);
  }
  // 字段表不应塞进 system（应放 user）
  assert.equal(PLUGIN_FILTER_SYSTEM.includes('【字段表】'), false, '字段表应放 user 消息');
});

test('字段表：13 个字段齐全，带类型 / 默认值 / 语义', () => {
  assert.equal(PLUGIN_FILTER_FIELDS.length, 13);
  const names = PLUGIN_FILTER_FIELDS.map((f) => f.name);
  assert.deepEqual(names, [
    'kind', 'isDirect', 'chatId', 'groupId', 'guildId', 'channelId', 'userId', 'botId',
    'isCommand', 'command', 'level', 'isOwner', 'mentioned',
  ]);
  for (const f of PLUGIN_FILTER_FIELDS) {
    assert.ok(f.type && f.fallback !== undefined && f.desc, `字段 ${f.name} 缺类型/默认值/语义`);
  }
  const user = buildPluginFilterUserPrompt('只接收群聊消息');
  for (const name of names) {
    assert.ok(user.includes(`- ${name}:`), `user 消息缺字段 ${name}`);
  }
  assert.ok(user.includes('0 主人') && user.includes('9999 无权限'), 'level 语义缺失');
});

test('user 消息：含语法、正反例与用户描述，总长 ≤2000 字', () => {
  const desc = '只在群 123 里且管理员以上才让插件生效';
  const user = buildPluginFilterUserPrompt(desc);
  assert.ok(user.length <= PLUGIN_FILTER_MAX_USER_PROMPT, `user 超过 2000 字：${user.length}`);
  assert.ok(user.includes('【语法】') && user.includes('【正例】') && user.includes('【反例】'));
  for (const token of ['session.kind', '&&', '||', '!', 'includes', 'startsWith', 'endsWith']) {
    assert.ok(user.includes(token), `语法说明缺 ${token}`);
  }
  assert.ok(user.includes(desc), '用户描述原样带入');
  assert.ok(user.includes('不要写 session.foo'), '反例缺失');
});

test('超长描述：截断并附提示，仍不超过 2000 字', () => {
  const user = buildPluginFilterUserPrompt('长'.repeat(6000));
  assert.ok(user.length <= PLUGIN_FILTER_MAX_USER_PROMPT, `截断后仍超长：${user.length}`);
  assert.ok(user.includes('已截断'), '截断要附提示');
  assert.ok(user.includes('【字段表】'), '截断不能吃掉字段表');
});

test('不实现解析/求值：源码不含 eval / new Function / new RegExp', () => {
  const src = readFileSync(new URL('../ts-src/plugin-filter-prompt.ts', import.meta.url), 'utf8');
  assert.equal(/\beval\s*\(/.test(src), false, 'prompt 模块不得 eval');
  assert.equal(/new\s+Function\s*\(/.test(src), false, 'prompt 模块不得 new Function');
  assert.equal(/new\s+RegExp\s*\(/.test(src), false, 'prompt 模块不得 new RegExp');
});
