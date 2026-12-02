/**
 * 注入标题的**漂移护栏**。
 *
 * 这张表最容易出的问题不是写错，是**被人绕过**：以后谁在宿主里加一个新的
 * `【xxx】` 注入块，只要没人回来登记，出站清洗就静默不认识它——表现是
 * 「模型复述了记忆块，整段发到群里」，而且没有任何报错。
 *
 * 所以这里直接扫源码：`src/*.js` 里每个以 `` `【 `` 开头的模板字面量，
 * 它的标题都必须能在 `inject-heads.js` 的三张表之一里找到归属。
 * 找不到 = 测试红 = 加块的人必须做一次取舍（删 / 不删 / 为什么）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALL_HEADS, INJECT_STRONG, INJECT_LINE, NOT_CLEANED } from '../src/inject-heads.js';
import { cleanOutbound } from '../src/outbound-clean.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/**
 * 本文件自己会把标题编译成正则（`` `【(?:${…})` ``），扫到的不是"注入块"。
 * 排除掉，否则护栏会把自己判成漏登记。
 */
const SKIP_FILES = new Set(['outbound-clean.js']);

/** 注释行不算注入块：那里写的是文档举例 */
const isComment = (line) => {
  const t = line.trim();
  return t.startsWith('*') || t.startsWith('//') || t.startsWith('/*');
};

/** 从 `` `【后面的内容 `` 里取标题：到 `】` / `${` / 冒号为止 */
const headOf = (raw) => String(raw).split(/】|\$\{|[:：]/)[0].trim();

const registered = (head) => ALL_HEADS.some((h) => h.startsWith(head) || head.startsWith(h));

test('漂移护栏：源码里每个【标题】都登记过（删 / 不删 / 为什么）', () => {
  const missing = [];
  for (const f of readdirSync(SRC)) {
    if (!f.endsWith('.js') || SKIP_FILES.has(f)) continue;
    const lines = readFileSync(join(SRC, f), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (isComment(line)) return;
      for (const m of line.matchAll(/`【([^`\n]{0,60})/g)) {
        const head = headOf(m[1]);
        if (!head || registered(head)) continue;
        missing.push(`${f}:${i + 1} 【${head}`);
      }
    });
  }
  assert.deepEqual(missing, [], `这些注入标题没登记，加一行到 inject-heads.js 并说明删不删：\n${missing.join('\n')}`);
});

test('三张表互不重叠，且都非空', () => {
  const strong = new Set(INJECT_STRONG);
  const line = new Set(INJECT_LINE);
  const none = new Set(Object.keys(NOT_CLEANED));
  for (const h of strong) assert.ok(!line.has(h) && !none.has(h), `${h} 重复登记`);
  for (const h of line) assert.ok(!none.has(h), `${h} 重复登记`);
  assert.ok(strong.size >= 5 && line.size >= 10, '表被清空了？');
});

test('记忆块与截断残片：以前会原样漏出去，现在必须删掉', () => {
  /**
   * 复核时的原始复现：这两个以前都是"原样返回"。
   *
   * 标题出现在**开头**时整条都是注入内容，直接返空串 —— 这也是原有
   * `【系统提醒…】` 开头的处理口径，不为新标题破例。
   */
  assert.equal(cleanOutbound('【你记得的事（通用）】\n- 喜欢猫\n\n后面还有正文'), '');
  /** 标题在中间：只留标题前那半句 */
  assert.equal(cleanOutbound('我跟你说\n【你记得的事（通用）】\n- 喜欢猫'), '我跟你说');
  assert.equal(cleanOutbound('【系统提醒'), '');
  assert.equal(cleanOutbound('【这个群特有的事】\n· 周三有课'), '');
  assert.equal(cleanOutbound('【答应过还没做的】\n· 借书'), '');
});

test('不该删的一个都不动', () => {
  /** 她自己写的小标题：不在登记表里 */
  assert.equal(cleanOutbound('【今日推荐】\n- A'), '【今日推荐】\n- A');
  /** 表情标记由 face-table 组码，删了会把消息清空 */
  assert.equal(cleanOutbound('【表情: 呲牙】'), '【表情: 呲牙】');
  /** 普通词只在行首才算复述 */
  assert.equal(cleanOutbound('他说【这几天】他去看猫了'), '他说【这几天】他去看猫了');
  /** 未闭合但不是已知标题前缀 → 当正文 */
  assert.equal(cleanOutbound('【今天'), '【今天');
});

test('代码围栏里的标题不算复述：她可能正在讲代码', () => {
  /**
   * 登记表从 2 条扩到三十余条后，`【这几天】`、`【关系】` 这类**普通词**
   * 也会出现在她写的示例里。以前只认 `系统提醒`，撞上的概率低；现在不豁免
   * 就会把她「你收到的是 `【系统提醒】` 这四个字」整条截断。
   */
  const fenced = '我给你看就是这样：\n```\n【系统提醒，不是主人说的话】\n```\n看到了吧';
  assert.equal(cleanOutbound(fenced), fenced, '围栏块原样保留');

  const inline = '你收到的是 `【系统提醒】` 这四个字';
  assert.equal(cleanOutbound(inline), inline, '行内代码原样保留');

  /** 围栏在前、正文在后：正文里的行首标题照样要删 */
  assert.equal(
    cleanOutbound('看这个：\n```\n【这几天】\n```\n【这几天】\n· 周三'),
    '看这个：\n```\n【这几天】\n```',
  );

  /** 围栏在注入块之后：整条都是注入内容，仍然返空 */
  assert.equal(cleanOutbound('【系统提醒】\n```\ncode\n```'), '');
});
