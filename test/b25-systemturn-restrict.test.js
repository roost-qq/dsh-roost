/**
 * 批25 · 244 · 系统会话工具收口（N2）+ 会话标题重复前缀（N4）
 *
 *  N2：systemTurn() 在 turns.run 之前对 agent 做系统轮工具收口，
 *      复用 restrictTurnTools(..., { mode:'all', bucket:'owner', chatId, reviewOnly:true })
 *      （只保留 roost_task，其余本地/网络/MCP/QQ 工具全 deny），
 *      !cut.ok 时在 turns.run 之前抛错（fail-closed），finally 用 cut.off?.() 还原。
 *  N4：sessionTitle() 遇到已带「QQ · 」前缀的名字原样返回，不再叠第二层；
 *      既有真值表与新增前缀去重用例在 test/chat-name.test.js（本文件只钉 N2 的源码契约）。
 *
 * 为什么是源码契约而非行为级：systemTurn 是 ts-src/host.ts 里 apply() 闭包内的函数，
 * 未导出，要行为级调用需拉起整台宿主（DSH/模型/会话服务），改动面远超本线红线；
 * 故与仓内既有契约测试同法，对 systemTurn 函数体（去注释后的纯代码）做切片断言。
 *
 * 跑法：node --test test/b25-systemturn-restrict.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const HOST_TS = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
const BT = String.fromCharCode(96);

/**
 * 扫描器：同长度返回 code（去注释、留字符串）与 masked（注释与字符串内容都换成空格），
 * 供大括号/小括号配平使用；单/双引号串与模板串整体跳过（本函数内没有嵌套模板）。
 */
function scan(src) {
  const n = src.length;
  const code = [];
  const masked = [];
  let i = 0;
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { code[i] = ' '; masked[i] = ' '; i++; }
      continue;
    }
    if (c === '/' && d === '*') {
      code[i] = ' '; masked[i] = ' '; code[i + 1] = ' '; masked[i + 1] = ' '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        code[i] = src[i] === '\n' ? '\n' : ' ';
        masked[i] = src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < n) {
        code[i] = ' '; masked[i] = ' '; code[i + 1] = ' '; masked[i + 1] = ' '; i += 2;
      }
      continue;
    }
    if (c === "'" || c === '"' || c === BT) {
      const q = c;
      code[i] = c; masked[i] = ' '; i++;
      while (i < n) {
        if (src[i] === '\\') {
          code[i] = src[i]; masked[i] = ' ';
          if (i + 1 < n) {
            code[i + 1] = src[i + 1];
            masked[i + 1] = src[i + 1] === '\n' ? '\n' : ' ';
          }
          i += 2; continue;
        }
        if (src[i] === q) { code[i] = q; masked[i] = ' '; i++; break; }
        code[i] = src[i];
        masked[i] = src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    code[i] = c; masked[i] = c;
    i++;
  }
  return { code: code.join(''), masked: masked.join('') };
}

function systemTurnBody() {
  const anchor = 'async function systemTurn(';
  const start = HOST_TS.indexOf(anchor);
  assert.ok(start >= 0, 'ts-src/host.ts 找不到 systemTurn 定义');
  const win = HOST_TS.slice(start, start + 8000);
  const { code, masked } = scan(win);
  const openParen = masked.indexOf('(', anchor.length - 1);
  let depth = 0;
  let closeParen = -1;
  for (let i = openParen; i < masked.length; i++) {
    if (masked[i] === '(') depth++;
    else if (masked[i] === ')') {
      depth--;
      if (depth === 0) { closeParen = i; break; }
    }
  }
  assert.ok(closeParen > openParen, 'systemTurn 参数列表配平失败');
  let bodyStart = -1;
  for (let i = closeParen + 1; i < masked.length; i++) {
    if (masked[i] === '{') { bodyStart = i; break; }
  }
  assert.ok(bodyStart > closeParen, 'systemTurn 函数体起始定位失败');
  depth = 0;
  let bodyEnd = -1;
  for (let i = bodyStart; i < masked.length; i++) {
    if (masked[i] === '{') depth++;
    else if (masked[i] === '}') {
      depth--;
      if (depth === 0) { bodyEnd = i + 1; break; }
    }
  }
  assert.ok(bodyEnd > bodyStart, 'systemTurn 函数体配平失败');
  return code.slice(bodyStart, bodyEnd);
}

test('1 244-A 源码契约：systemTurn 在 turns.run 前调 restrictTurnTools 收口（reviewOnly:true）', () => {
  const body = systemTurnBody();
  const m = body.match(/restrictTurnTools\s*\(\s*agent\s*,\s*\{[^}]*\}\s*\)/);
  assert.ok(m, 'systemTurn 必须调 restrictTurnTools(agent, { ... }) 收口');
  assert.match(m[0], /mode:\s*'all'/, 'mode 必须为 all（不按档位留白）');
  assert.match(m[0], /bucket:\s*'owner'/);
  assert.match(m[0], /chatId:\s*chat\.chatId/);
  assert.match(m[0], /reviewOnly:\s*true/, '只保留 roost_task，其余按实际 schema 全 deny');
  const agentForIdx = body.indexOf('await agentFor(chat)');
  const restrictIdx = body.indexOf('restrictTurnTools(');
  const runIdx = body.indexOf('turns.run(');
  assert.ok(agentForIdx >= 0 && restrictIdx > agentForIdx, '收口必须在 agentFor(chat) 之后');
  assert.ok(runIdx > restrictIdx, '收口必须在 turns.run 之前');
});

test('2 244-A 源码契约：!cut.ok 在 turns.run 之前抛错（fail-closed，不跑模型）', () => {
  const body = systemTurnBody();
  const guard = body.match(/if\s*\(\s*!cut\??\.ok\s*\)\s*throw\s+new\s+Error\(/);
  assert.ok(guard, '必须检查 cut.ok，失败直接抛错');
  const guardIdx = body.indexOf(guard[0]);
  const runIdx = body.indexOf('turns.run(');
  assert.ok(guardIdx >= 0 && runIdx > guardIdx, '抛错闸必须在 turns.run 之前');
  assert.match(body.slice(guardIdx, guardIdx + 160), /系统轮工具收口没落地/, '错误文案应可诊断');
});

test('3 244-A 源码契约：finally 用 try/catch 调 cut.off 还原本轮限制', () => {
  const body = systemTurnBody();
  const finIdx = body.indexOf('} finally {');
  assert.ok(finIdx >= 0, 'systemTurn 必须有 finally 还原块');
  const fin = body.slice(finIdx);
  assert.match(fin, /try\s*\{\s*cut\??\.off\??\.\(\s*\)\s*;?\s*\}\s*catch\s*\{/, 'finally 必须包 cut.off?.() 且吞掉还原异常');
  const offIdx = fin.indexOf('.off');
  const recIdx = fin.indexOf('recordSessionTurn(');
  assert.ok(offIdx >= 0 && recIdx > offIdx, '先还原工具掩码，再记 session turn');
});

test('4 244-A 源码契约：turns.run 只在收口成功路径，且 systemTurn 内只调一次', () => {
  const body = systemTurnBody();
  const runs = [...body.matchAll(/turns\.run\s*\(/g)];
  assert.equal(runs.length, 1, 'systemTurn 只允许一处 turns.run');
  assert.match(
    body,
    /if\s*\(\s*!cut\??\.ok\s*\)\s*throw\s+new\s+Error\([^;]*\)\s*;\s*try\s*\{\s*return\s+await\s+turns\.run\s*\(/,
    'turns.run 必须位于收口成功闸之后的 try 里',
  );
});

test('5 保持型：turns.run 调用参数（source/timeoutMs）与文本原样不变', () => {
  const body = systemTurnBody();
  assert.match(
    body,
    /turns\.run\(\s*agent\s*,\s*String\(text \?\? ''\)\s*,\s*\{\s*source:\s*\{\s*kind:\s*'roost-ext-system',\s*speaker:\s*\{\s*role:\s*'none'\s*\}\s*\},\s*timeoutMs,\s*\}\s*\)/,
    'turns.run 的 agent/text/source/timeoutMs 形状不变',
  );
});

test('6 保持型：recordSessionTurn 字段与 ModelUnavailable 抛错映射不变', () => {
  const body = systemTurnBody();
  assert.match(
    body,
    /await recordSessionTurn\(\{\s*meterKey:\s*chat\.chatId,\s*sessionId:\s*sysSid \|\| sessions\.get\(chat\.sessionKey\) \|\| '',\s*source:\s*'system',\s*extId:\s*key,\s*model:\s*usageModelNameOf\(agent, chat\.chatId, chat\.kind\),\s*personaId:\s*personaByChat\.get\(chat\.chatId\) \|\| '',\s*\}\)/,
    'recordSessionTurn 字段不变',
  );
  assert.match(
    body,
    /const mapped = modelAvailability\.modelFailure\(\s*String\(modelStateOf\(chat\.chatId, chat\.kind\)\.effective\?\.provider \?\? ''\), e,\s*\)/,
    '模型错误归因入参不变',
  );
  assert.match(body, /throw mapped instanceof ModelUnavailable \? mapped : e;/, 'ModelUnavailable 抛错映射不变');
});

test('7 保持型：systemTurn 的 chat 构造与缺 name 抛错不变', () => {
  const body = systemTurnBody();
  assert.match(body, /if \(!key\) throw new Error\('systemTurn 缺 name'\);/, '缺 name 仍立即抛错');
  assert.match(
    body,
    /chatId:\s*[^,]+,\s*sessionKey:\s*[^,]+,\s*kind:\s*'system',\s*name:\s*String\(windowName \|\|/,
    '系统会话 chat 的键/kind/name 形状不变',
  );
});
