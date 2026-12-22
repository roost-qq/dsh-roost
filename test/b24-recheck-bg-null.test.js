/**
 * 240 · 批24 · 231 B-07：`bgRunner` 提前 `let` 声明 + 判空去 TDZ。
 *
 * 覆盖：
 *   · 源码契约：`let bgRunner: any = null` 在 `recheckAfterConfigChange` 之前；全文件不再对
 *     `bgRunner` 绑定本身用 `typeof`（仅允许 `typeof bgRunner.recheck`）；构造处由 `const` 改为赋值且仅 1 处；
 *   · 行为契约（抽 helper 原文在 `new Function` 跑）：
 *     - bgRunner 为 null（尚未赋值 / 提前调用）→ 不抛错、零 warn（无误导性「Cannot access ... before initialization」）；
 *     - bgRunner 为对象且带 recheck → 以 source 调用 `recheck(source)`；
 *     - delegationRuntime.recheck 抛错 → 被 catch，warn 含原文，不阻断；
 *     - bgRunner.recheck 抛错 → 被 catch，warn 含原文，不阻断，且不影响委派分支。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const HOST_TS = readFileSync(join(ROOT, 'ts-src', 'host.ts'), 'utf8');

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

/** 抽出 helper 原文，仅去掉两处 TS 类型注解（不改变语句/空白/文案），供 new Function 执行。 */
function extractHelper() {
  const raw = between(HOST_TS, 'function recheckAfterConfigChange(', 'function applyConfigBody(', 'recheckAfterConfigChange');
  const js = raw
    .replace(/\(source:\s*string\)/, '(source)')
    .replace(/catch\s*\(\s*e:\s*any\s*\)/g, 'catch (e)');
  assert.equal(/: any\b|source: string/.test(js), false, 'helper 已无残留 TS 注解');
  return js;
}

function buildHelper() {
  const make = new Function('bgRunner', 'delegationRuntime', 'log', `${extractHelper()}\nreturn recheckAfterConfigChange;`);
  return (bgRunner, delegationRuntime, log, source = 'config') => make(bgRunner, delegationRuntime, log)(source);
}

function makeLog() {
  const logs = [];
  return {
    logs,
    log: {
      warn: (m) => logs.push(String(m)),
      info: (m) => logs.push('info:' + String(m)),
      debug: (m) => logs.push('debug:' + String(m)),
    },
  };
}

/* ------------------------------------------------------------------ */
/* C1–C4 源码契约                                                      */
/* ------------------------------------------------------------------ */

test('C1 源码契约：let bgRunner: any = null 位于 recheckAfterConfigChange 之前；构造处仅 1 处改为赋值', () => {
  const declIdx = HOST_TS.indexOf('let bgRunner: any = null');
  const helperIdx = HOST_TS.indexOf('function recheckAfterConfigChange(');
  const assignIdx = HOST_TS.indexOf('bgRunner = createBgRunner({');
  assert.ok(declIdx > 0, '存在提前声明 let bgRunner: any = null');
  assert.ok(helperIdx > declIdx, '提前声明必须在 helper 定义之前');
  assert.ok(assignIdx > helperIdx, '构造处赋值位于 helper 之后（原 const 位置）');
  assert.equal((HOST_TS.match(/bgRunner = createBgRunner\(\{/g) || []).length, 1, '构造处赋值仅 1 处');
  assert.equal(/const bgRunner\b|let bgRunner\s*=\s*createBgRunner/.test(HOST_TS), false, '不再以 const/let 在构造处延迟声明');
  assert.equal((HOST_TS.match(/let bgRunner\b/g) || []).length, 1, '全文件仅 1 处 let bgRunner 声明');
});

test('C2 源码契约：helper 判空写法为 bgRunner && typeof bgRunner.recheck === \'function\'，无 typeof bgRunner TDZ 写法', () => {
  const helper = between(HOST_TS, 'function recheckAfterConfigChange(', 'function applyConfigBody(', 'recheckAfterConfigChange');
  assert.match(helper, /if \(bgRunner && typeof bgRunner\.recheck === 'function'\) \{/, '判空新写法');
  assert.equal(/typeof bgRunner\s*!==/.test(helper), false, 'helper 不再有 typeof bgRunner !== 写法');
  assert.equal(/typeof\s+bgRunner(?!\.)/.test(HOST_TS), false, '全文件不再对 bgRunner 绑定本身用 typeof（仅允许 typeof bgRunner.recheck）');
  assert.match(helper, /bgRunner\.recheck\(source\);/, '仍以 source 调后台复核');
  assert.match(helper, /catch \(e: any\) \{ log\.warn\(`后台任务配置复核失败：\$\{e\?\.message \?\? e\}`\); \}/, '后台复核异常仍被外层 catch 并 warn 原文');
  assert.match(helper, /delegationRuntime\.recheck\(source\)/, '委派分支不动');
  assert.equal(/createDelegationRuntime|createBgRunner/.test(helper), false, '不因未启用而新建实例');
});

/* ------------------------------------------------------------------ */
/* R1–R5 行为契约（helper 原文在 new Function 执行）                    */
/* ------------------------------------------------------------------ */

test('R1 bgRunner=null、delegationRuntime=null → 不抛错且零 warn', () => {
  const call = buildHelper();
  const { logs, log } = makeLog();
  assert.doesNotThrow(() => call(null, null, log));
  assert.deepEqual(logs, [], '未创建实例时不应产生任何 warn（含误导性 TDZ warn）');
});

test('R2 提前调用（bgRunner 尚未赋值，仍为 null）→ 不抛错且零 warn', () => {
  const helper = extractHelper();
  const logs = [];
  const log = { warn: (m) => logs.push(String(m)) };
  // 模拟 host 作用域：先有 `let bgRunner = null` 提前声明，再定义 helper，并在赋值前提前调用。
  const run = new Function('delegationRuntime', 'log', `let bgRunner = null;\n${helper}\nrecheckAfterConfigChange('early');\nreturn bgRunner;`);
  assert.doesNotThrow(() => run(null, log));
  assert.deepEqual(logs, [], '提前调用时零 warn');
});

test('R3 bgRunner 为对象且带 recheck → 以 source 调用 recheck(source)；无 recheck 时跳过', () => {
  const call = buildHelper();
  const { logs, log } = makeLog();
  const called = [];
  const bg = { recheck: (src) => called.push(src) };
  call(bg, null, log);
  assert.deepEqual(called, ['config']);
  assert.deepEqual(logs, []);
  call(bg, null, log);
  assert.deepEqual(called, ['config', 'config']);
  // 无 recheck 方法的对象/非对象：跳过不抛错
  assert.doesNotThrow(() => call({}, null, log));
  assert.doesNotThrow(() => call(0, null, log));
  assert.doesNotThrow(() => call('x', null, log));
  assert.deepEqual(called, ['config', 'config'], '无 recheck 不调用');
  assert.deepEqual(logs, []);
});

test('R4 delegationRuntime.recheck 抛错 → 被 catch，warn 含原文；bgRunner 分支仍执行', () => {
  const call = buildHelper();
  const { logs, log } = makeLog();
  const called = [];
  const dr = { recheck: () => { throw new Error('boom-委派'); } };
  const bg = { recheck: (src) => called.push(src) };
  assert.doesNotThrow(() => call(bg, dr, log));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^委派任务配置复核失败：boom-委派$/);
  assert.deepEqual(called, ['config'], '委派分支异常不影响后台分支');
});

test('R5 bgRunner.recheck 抛错 → 被 catch，warn 含原文，不阻断', () => {
  const call = buildHelper();
  const { logs, log } = makeLog();
  const bg = { recheck: () => { throw new Error('boom-后台'); } };
  assert.doesNotThrow(() => call(bg, null, log));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^后台任务配置复核失败：boom-后台$/);
});
