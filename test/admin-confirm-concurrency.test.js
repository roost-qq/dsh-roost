/**
 * 021：确认闸门并发正确性 + 批准后配额/复核。
 *
 * 覆盖：
 *   · 时序 A/B/C：并发/交错管理员文件请求不覆盖、不批错对象、不互删票；
 *   · 时序 D：危险命令确认与管理员文件确认互不挤占、互不误用；
 *   · 多条待确认时只回「确认」不盲批，需带短编号「确认 #XXXX」；
 *   · 同请求重试去重、错误指纹只拒本次不销毁合法票；
 *   · 安全性质保持（主人 c2c / 非 api- / TTL / 单次消费）；
 *   · recheckConfirm 按 kind 核对各自开关；
 *   · host guard 批准放行后继续走配额段（总量 + 单项各扣 1 次）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  createConfirmGate, runAdminFileConfirmGuard, fileWriteFingerprint, isCommandTool,
} from '../src/safety.js';
import { recheckConfirm } from '../src/security-recheck.js';

const OWNER = 'OWNER-1';
const BOT = 'bot-1';

const idOf = (text) => {
  const m = /编号 #([0-9A-F]{4})/.exec(String(text || ''));
  return m ? m[1] : '';
};
const fileArgs = (filePath, content) => ({ file_path: filePath, path: filePath, content });

function makeRig() {
  const sent = [];
  const auditLog = [];
  const cfg = { security: { dangerousConfirm: true, adminFileConfirm: { enabled: true, tools: [] } } };
  const gate = createConfirmGate({
    send: (to, text) => sent.push({ to, text }),
    ownerOf: () => OWNER,
    botIdOf: () => BOT,
    readCfg: () => cfg,
  });
  const req = (tag, chatId, filePath, content, tool = 'write') => runAdminFileConfirmGuard({
    cfg,
    name: tool,
    args: fileArgs(filePath, content),
    bucket: 'admin',
    ours: true,
    chatId,
    ownerId: OWNER,
    gate,
    audit: (a) => auditLog.push({ tag, ...a }),
    warn: () => {},
  });
  const say = (text) => gate.onMessageDetailed(OWNER, text, {
    senderId: OWNER, kind: 'c2c', fromApi: false, ownerNow: OWNER,
  });
  return { cfg, gate, req, say, sent, auditLog };
}

test('时序 A：两条管理员文件请求并存不覆盖；只回「确认」不盲批，带编号才批指定对象', () => {
  const r = makeRig();
  assert.match(String(r.req('req1', 'chat-A', 'D:/work/a.txt', 'AAA').result), /需要确认/);
  const id1 = idOf(r.sent[0].text);
  assert.match(String(r.req('req2', 'chat-B', 'D:/work/b.txt', 'BBB').result), /需要确认/);
  const id2 = idOf(r.sent[1].text);
  assert.ok(id1 && id2 && id1 !== id2, '每条待确认有独立短编号');
  assert.equal(r.gate.listPending(OWNER).length, 2, '两条待确认都在队列里，互不覆盖');

  const amb = r.say('确认');
  assert.equal(amb.handled, true, '确认词被闸门接管，不喂给模型');
  assert.equal(amb.approved, false, '多条待确认时只回「确认」不盲批');
  assert.match(amb.notice, /2 条待确认/);
  assert.ok(amb.notice.includes(`#${id1}`) && amb.notice.includes(`#${id2}`), '提示列出全部编号');

  const fpA = fileWriteFingerprint('write', fileArgs('D:/work/a.txt', 'AAA'));
  assert.equal(r.gate.consume(OWNER, 'admin-file:write', fpA, { kind: 'adminFile' }).code, 'E_SETTLED',
    '歧义「确认」后没有任何请求被批准');

  assert.equal(r.say(`确认 #${id1}`).approved, true, '带编号只批请求 1');
  /** 请求 2 先重试：拿不到自己的票，拒绝且不销毁请求 1 的票 */
  const resB = r.req('req2-retry-first', 'chat-B', 'D:/work/b.txt', 'BBB');
  assert.match(String(resB.result), /失效/);
  assert.equal(r.auditLog.some((a) => a.note === 'admin-file E_FINGERPRINT'), true);
  /** 请求 1 重试：自己的票还在，正常放行 */
  assert.equal(r.req('req1-retry', 'chat-A', 'D:/work/a.txt', 'AAA').result, undefined);
  /** 请求 2 仍未批准，只能重新询问，不能借请求 1 的票执行 */
  assert.match(String(r.req('req2-again', 'chat-B', 'D:/work/b.txt', 'BBB').result), /需要确认/);
  const pending2 = r.gate.listPending(OWNER);
  assert.equal(pending2.length, 1);
  assert.equal(pending2[0].id, id2, '同请求重试去重复用编号');
  assert.equal(r.say(`确认 #${id2}`).approved, true);
  assert.equal(r.req('req2-final', 'chat-B', 'D:/work/b.txt', 'BBB').result, undefined);
});

test('时序 B/C：同工具跨群并发不串批；错误指纹试探不清除任何合法票', () => {
  const r = makeRig();
  r.req('A', 'group-1', '/data/config.yaml', 'env: prod', 'edit');
  const idA = idOf(r.sent[0].text);
  r.req('B', 'group-2', '/data/other.yaml', 'env: dev', 'edit');
  const idB = idOf(r.sent[1].text);

  assert.equal(r.say(`确认 #${idA}`).approved, true);
  assert.equal(r.say(`确认 #${idB}`).approved, true, '两条都批准后各有一张独立票');

  /** 第三份不同内容拿同工具来试探：只拒本次，两张合法票都还在 */
  const wrong = r.gate.consume(
    OWNER, 'admin-file:edit', fileWriteFingerprint('edit', fileArgs('/data/evil.yaml', 'x')), { kind: 'adminFile' },
  );
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'E_FINGERPRINT');

  assert.equal(r.req('A-run', 'group-1', '/data/config.yaml', 'env: prod', 'edit').result, undefined);
  assert.equal(r.req('B-run', 'group-2', '/data/other.yaml', 'env: dev', 'edit').result, undefined);
});

test('时序 D：危险命令确认与管理员文件确认互不挤占、互不误用', () => {
  const r = makeRig();
  r.gate.ask(OWNER, { key: 'dangerous:rm', reason: '删除目录 /tmp/x', fingerprint: 'fp-danger-rm' });
  const dangerId = idOf(r.sent[0].text);
  r.req('file', 'chat-adminA', '/etc/hosts', 'x', 'write');
  const fileId = idOf(r.sent[1].text);
  assert.ok(dangerId && fileId && dangerId !== fileId);

  const amb = r.say('确认');
  assert.equal(amb.approved, false, '跨功能两条待确认同样不盲批');
  assert.equal(r.gate.consume(OWNER, 'dangerous:rm', 'fp-danger-rm').code, 'E_SETTLED');

  /** 批危险命令：文件请求不执行，危险命令只消费自己那张 */
  assert.equal(r.say(`确认 #${dangerId}`).approved, true);
  assert.equal(r.gate.consume(OWNER, 'dangerous:rm', 'fp-danger-rm').ok, true);
  assert.match(String(r.req('file-retry1', 'chat-adminA', '/etc/hosts', 'x', 'write').result), /需要确认/);

  /** 再批文件请求：危险命令的票已消费，文件请求正常放行 */
  assert.equal(r.say(`确认 #${fileId}`).approved, true);
  assert.equal(r.req('file-retry2', 'chat-adminA', '/etc/hosts', 'x', 'write').result, undefined);

  /** 反向：先批文件请求，危险命令 consume 不得放行，也不销毁文件票 */
  const r2 = makeRig();
  r2.gate.ask(OWNER, { key: 'dangerous:rm', reason: '删除目录 /tmp/x', fingerprint: 'fp-danger-rm' });
  r2.req('file', 'chat-adminB', '/etc/hosts', 'y', 'write');
  const fId = idOf(r2.sent[1].text);
  assert.equal(r2.say(`确认 #${fId}`).approved, true);
  const wrongDanger = r2.gate.consume(OWNER, 'dangerous:rm', 'fp-danger-rm');
  assert.equal(wrongDanger.ok, false);
  assert.equal(wrongDanger.code, 'E_FINGERPRINT');
  assert.equal(r2.req('file-run', 'chat-adminB', '/etc/hosts', 'y', 'write').result, undefined,
    '错误消费不销毁文件请求的合法票');
});

test('安全性质：只认主人 c2c / 非 api- / 普通聊天不吞 / TTL 过期失效 / 单次消费', () => {
  let now = 10_000;
  const sent = [];
  const gate = createConfirmGate({
    send: (to, text) => sent.push(text),
    now: () => now,
    ttlMs: 100,
    ownerOf: () => OWNER,
    botIdOf: () => BOT,
    readCfg: () => ({ security: { dangerousConfirm: true, adminFileConfirm: { enabled: true } } }),
  });
  gate.ask(OWNER, { key: 'dangerous:rm', reason: 'x', fingerprint: 'fp1' });
  const id = idOf(sent[0]);

  const ctx = { senderId: OWNER, kind: 'c2c', fromApi: false, ownerNow: OWNER };
  assert.equal(gate.onMessage(OWNER, `确认 #${id}`, { ...ctx, kind: 'group' }), false, '群聊不算');
  assert.equal(gate.onMessage(OWNER, `确认 #${id}`, { ...ctx, senderId: 'other' }), false, '非主人不算');
  assert.equal(gate.onMessage(OWNER, `确认 #${id}`, { ...ctx, fromApi: true }), false, '扩展 api- 不算');
  assert.equal(gate.onMessage(OWNER, '今天吃什么', ctx), false, '普通聊天不吞');
  assert.equal(gate.hasPending(OWNER), true, '不合法回复保留 pending');

  assert.equal(gate.onMessage(OWNER, `确认 #${id}`, ctx), true);
  assert.equal(gate.consume(OWNER, 'dangerous:rm', 'fp1').ok, true);
  assert.equal(gate.consume(OWNER, 'dangerous:rm', 'fp1').code, 'E_SETTLED', '单次消费防重放');

  /** TTL：pending 与已批准票都过期失效 */
  gate.ask(OWNER, { key: 'dangerous:rm', reason: 'y', fingerprint: 'fp2' });
  const id2 = idOf(sent[sent.length - 1]);
  now += 101;
  assert.equal(gate.hasPending(OWNER), false, '过期 pending 自动清理');
  assert.equal(gate.onMessage(OWNER, `确认 #${id2}`, ctx), false, '过期票不能批');
  gate.ask(OWNER, { key: 'dangerous:rm', reason: 'z', fingerprint: 'fp3' });
  const id3 = idOf(sent[sent.length - 1]);
  assert.equal(gate.onMessage(OWNER, `确认 #${id3}`, ctx), true);
  now += 101;
  const expired = gate.consume(OWNER, 'dangerous:rm', 'fp3');
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'E_EXPIRED', '批准后过期同样失效');
});

test('035 跨群绑定：A/B 两群相同 admin-file 写入独立排队不合并；批准 A 后 B 不得消费 A 票', () => {
  const r = makeRig();
  const args = fileArgs('D:/work/shared.txt', 'SAME-CONTENT');
  const reqIn = (tag, chatId) => runAdminFileConfirmGuard({
    cfg: r.cfg, name: 'write', args, bucket: 'admin', ours: true,
    chatId, ownerId: OWNER, gate: r.gate,
    audit: (a) => r.auditLog.push({ tag, ...a }), warn: () => {},
  });

  assert.match(String(reqIn('A', 'group-A').result), /需要确认/);
  const idA = idOf(r.sent[0].text);
  assert.match(String(reqIn('B', 'group-B').result), /需要确认/);
  const idB = idOf(r.sent[1].text);
  assert.ok(idA && idB && idA !== idB, '跨群相同写入不能合并成一张票，编号独立');
  const pending = r.gate.listPending(OWNER);
  assert.equal(pending.length, 2, '两条待确认各自占一条');
  assert.deepEqual(pending.map((x) => x.sourceChatId).sort(), ['group-A', 'group-B'], '待确认绑定来源会话');

  /** 主人只批 A 群那张票 */
  assert.equal(r.say(`确认 #${idA}`).approved, true);
  const fp = fileWriteFingerprint('write', args);
  assert.equal(r.gate.consume(OWNER, 'admin-file:write', fp, { kind: 'adminFile', sourceChatId: 'group-B' }).code,
    'E_FINGERPRINT', 'B 群用自己来源消费 A 群批准票必须失败');

  /** B 群走 guard：拒绝且不销毁 A 群的票 */
  assert.match(String(reqIn('B-consume', 'group-B').result), /失效/);
  assert.equal(r.auditLog.some((a) => a.tag === 'B-consume' && a.note === 'admin-file E_FINGERPRINT'), true);

  /** A 群自己的消费仍成功一次 */
  assert.equal(reqIn('A-run', 'group-A').result, undefined, 'A 群凭自己的来源消费 A 票放行');
  /** B 群仍未获批：重新询问并复用原编号，不借用 A 票 */
  assert.match(String(reqIn('B-again', 'group-B').result), /需要确认/);
  const pendingB = r.gate.listPending(OWNER);
  assert.equal(pendingB.length, 1);
  assert.equal(pendingB[0].id, idB, 'B 群同来源同请求重试去重复用编号');
  assert.equal(pendingB[0].sourceChatId, 'group-B');
  assert.equal(r.say(`确认 #${idB}`).approved, true);
  assert.equal(reqIn('B-run', 'group-B').result, undefined, 'B 群批准后凭自己来源放行');
});

test('035 跨 kind 隔离：同 key/fp 不同 kind 不合并、错 kind 消费只拒本次不删合法票', () => {
  const r = makeRig();
  r.gate.ask(OWNER, { key: 'same-key', fingerprint: 'same-fp', kind: 'danger', sourceChatId: 'chat-A', reason: '危险动作' });
  const dangerId = idOf(r.sent[0].text);
  r.gate.ask(OWNER, { key: 'same-key', fingerprint: 'same-fp', kind: 'adminFile', sourceChatId: 'chat-A', reason: '文件写入' });
  const fileId = idOf(r.sent[1].text);
  assert.ok(dangerId && fileId && dangerId !== fileId, '同 key/fp/来源但不同 kind 不能合并');
  assert.equal(r.gate.listPending(OWNER).length, 2);

  assert.equal(r.say(`确认 #${dangerId}`).approved, true);
  assert.equal(r.say(`确认 #${fileId}`).approved, true);

  assert.equal(r.gate.consume(OWNER, 'same-key', 'same-fp', { kind: 'danger', sourceChatId: 'chat-A' }).ok, true,
    'danger 只消费 danger 票');
  const wrongKind = r.gate.consume(OWNER, 'same-key', 'same-fp', { kind: 'danger', sourceChatId: 'chat-A' });
  assert.equal(wrongKind.ok, false);
  assert.equal(wrongKind.code, 'E_FINGERPRINT', '错 kind 不匹配（仍剩 adminFile 票）');
  assert.equal(r.gate.consume(OWNER, 'same-key', 'same-fp', { kind: 'adminFile', sourceChatId: 'chat-A' }).ok, true,
    '错 kind 消费不删 adminFile 合法票');

  /** 反向：先批 adminFile，danger 用 adminFile kind 来消费不得命中 */
  const r2 = makeRig();
  r2.gate.ask(OWNER, { key: 'k2', fingerprint: 'fp2', kind: 'adminFile', sourceChatId: 'chat-B', reason: 'x' });
  const f2 = idOf(r2.sent[0].text);
  assert.equal(r2.say(`确认 #${f2}`).approved, true);
  const cross = r2.gate.consume(OWNER, 'k2', 'fp2', { kind: 'danger', sourceChatId: 'chat-B' });
  assert.equal(cross.code, 'E_FINGERPRINT');
  assert.equal(r2.gate.consume(OWNER, 'k2', 'fp2', { kind: 'adminFile', sourceChatId: 'chat-B' }).ok, true,
    '错 kind 试探不销毁合法 adminFile 票');

  /** recheckConfirm 纯函数：票据带 kind/sourceChatId 时错类型/错来源均拒绝 */
  const base = {
    ask: { key: 'admin-file:write', fp: 'fp', at: 100, ownerAtAsk: OWNER, botId: BOT, kind: 'adminFile', sourceChatId: 'group-A' },
    ownerNow: OWNER, botId: BOT, key: 'admin-file:write', fingerprint: 'fp', approvedNow: true, now: 200, ttlMs: 1000,
    nowCfg: { security: { dangerousConfirm: true, adminFileConfirm: { enabled: true } } },
  };
  assert.equal(recheckConfirm({ ...base, kind: 'adminFile', sourceChatId: 'group-A' }).ok, true);
  assert.equal(recheckConfirm({ ...base, kind: 'adminFile', sourceChatId: 'group-B' }).code, 'E_FINGERPRINT');
  assert.equal(recheckConfirm({ ...base, kind: 'danger', sourceChatId: 'group-A' }).code, 'E_FINGERPRINT');
});

test('复核按 kind 核对各自开关：admin-file 只看 adminFileConfirm，danger 只看 dangerousConfirm', () => {
  const base = {
    ask: { key: 'admin-file:write', fp: 'fp', at: 100, ownerAtAsk: OWNER, botId: BOT },
    ownerNow: OWNER,
    botId: BOT,
    key: 'admin-file:write',
    fingerprint: 'fp',
    approvedNow: true,
    now: 200,
    ttlMs: 1000,
  };
  assert.equal(recheckConfirm({
    ...base, kind: 'adminFile',
    nowCfg: { security: { dangerousConfirm: false, adminFileConfirm: { enabled: true } } },
  }).ok, true, '关危险命令确认不误伤 admin-file 票据');
  assert.equal(recheckConfirm({
    ...base, kind: 'adminFile',
    nowCfg: { security: { dangerousConfirm: true, adminFileConfirm: { enabled: false } } },
  }).code, 'E_CONFIRM_OFF', 'adminFileConfirm 关闭时 admin-file 票据失效');
  assert.equal(recheckConfirm({
    ...base, kind: 'adminFile', nowCfg: { security: { dangerousConfirm: true } },
  }).code, 'E_CONFIRM_OFF', '缺省 adminFileConfirm 视为关');
  assert.equal(recheckConfirm({
    ...base, kind: 'danger',
    nowCfg: { security: { dangerousConfirm: false, adminFileConfirm: { enabled: true } } },
  }).code, 'E_CONFIRM_OFF', '危险命令票据仍看 dangerousConfirm');
});

/** 判断 AST 节点是否就是 host 的 tools.guard 回调，是则返回其源码文本 */
function guardCallbackText(ts, node, sf) {
  if (!ts.isCallExpression(node)) return null;
  if (!/\.guard$/.test(node.expression.getText(sf))) return null;
  if (!node.arguments.length) return null;
  const fnText = node.arguments[0].getText(sf);
  if (!fnText.includes('runAdminFileConfirmGuard')) return null;
  return fnText.includes('quota.charge') ? fnText : null;
}

/** 用 TypeScript AST 原样抽取 src/host.js 中 t.guard(...) 回调，驱动真实 guard 与配额。 */
function loadGuardRunner() {
  const require = createRequire(fileURLToPath(new URL('../package.json', import.meta.url)));
  const ts = require('typescript');
  const hostSrc = readFileSync(new URL('../src/host.js', import.meta.url), 'utf8');
  const sf = ts.createSourceFile('host.js', hostSrc, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  let guardArrow = null;
  (function walk(n) {
    if (guardArrow) return;
    const found = guardCallbackText(ts, n, sf);
    if (found) guardArrow = found;
    else ts.forEachChild(n, walk);
  })(sf);
  assert.ok(guardArrow, '应找到 host guard 回调源码');
  return guardArrow;
}

function speakerOf(sid) {
  if (sid === 'sess-adm-1') {
    return { bucket: 'admin', payload: { chat: { kind: 'c2c', chatId: 'adminChat' }, sender: { id: 'ADMIN-2' } } };
  }
  if (sid === 'sess-adm-2') {
    return { bucket: 'admin', payload: { chat: { kind: 'group', chatId: 'adminChat2' }, sender: { id: 'ADMIN-3' } } };
  }
  if (sid === 'sess-owner-1') {
    return { bucket: 'owner', payload: { chat: { kind: 'c2c', chatId: OWNER }, sender: { id: OWNER } } };
  }
  return null;
}

function dangerStub(enabled, name, args) {
  if (!enabled || name !== 'bash') return { dangerous: false };
  return JSON.stringify(args || {}).includes('rm -rf /')
    ? { dangerous: true, key: 'rm-root', reason: '递归删除根目录 / 家目录', fingerprint: 'fp-rm-root' }
    : { dangerous: false };
}

function makeGuardRunner(guardArrow, quotaFeatureOf, { adminEnabled, dangerous = false }) {
  const cfg = {
    quota: { tool: 5, write: 5, bash: 5 },
    security: { dangerousConfirm: true, adminFileConfirm: { enabled: adminEnabled } },
  };
  const sent = [];
  const gate = createConfirmGate({
    send: (to, text) => sent.push(text),
    ownerOf: () => OWNER,
    botIdOf: () => BOT,
    readCfg: () => cfg,
  });
  const charges = [];
  const warnLogs = [];
  const quotaTable = { tool: { limit: 5 }, write: { limit: 5 }, bash: { limit: 5 } };
  const quota = {
    table: () => quotaTable,
    charge: (o) => { charges.push(o.feature); return { ok: true }; },
  };
  const handlers = {
    toolDebug: { enabled: () => false, record() {} },
    cfg,
    sessions: {
      list: () => [
        { chatId: 'adminChat', sessionId: 'sess-adm-1', kind: 'c2c', preset: 'roost-admin' },
        { chatId: 'adminChat2', sessionId: 'sess-adm-2', kind: 'group', preset: 'roost-admin' },
        { chatId: OWNER, sessionId: 'sess-owner-1', kind: 'c2c', preset: 'roost-owner' },
      ],
    },
    speaker: { get: speakerOf },
    agentV1: { list: () => [] },
    isCommandTool,
    dangerScanArgs: (x) => x,
    isDangerousCommand: (name, args) => dangerStub(dangerous, name, args),
    ownerId: () => OWNER,
    normalizeKind: (x) => String(x || ''),
    confirmGate: gate,
    audit: () => {},
    runAdminFileConfirmGuard,
    quota,
    quotaFeatureOf,
    extRejections: { record() {} },
    log: { warn: (m) => warnLogs.push(String(m)), info() {} },
  };
  const sandboxProxy = new Proxy({}, {
    has: () => true,
    get: (_t, prop) => {
      if (prop === Symbol.unscopables) return undefined;
      if (prop in handlers) return handlers[prop];
      if (prop in globalThis) return globalThis[prop];
      return undefined;
    },
  });
  const guardFn = vm.runInNewContext(`((${guardArrow}))`, sandboxProxy);
  const adminExec = (callId) => ({
    name: 'write', callId, agent: { session: { id: 'sess-adm-1' } },
    args: { file_path: 'D:/work/a.txt', content: 'hello' },
  });
  const adminExec2 = (callId) => ({
    name: 'write', callId, agent: { session: { id: 'sess-adm-2' } },
    args: { file_path: 'D:/work/a.txt', content: 'hello' },
  });
  const bashExec = (callId) => ({
    name: 'bash', callId, agent: { session: { id: 'sess-owner-1' } },
    args: { command: 'rm -rf /' },
  });
  const confirmOwner = (text) => gate.onMessageDetailed(OWNER, text, {
    senderId: OWNER, kind: 'c2c', fromApi: false, ownerNow: OWNER,
  });
  return { guardFn, adminExec, adminExec2, bashExec, gate, charges, sent, warnLogs, confirmOwner };
}

test('配额：管理员文件确认批准放行后继续扣配额（总量 + 单项各 1 次）', async () => {
  const { quotaFeatureOf } = await import('../src/host.js');
  const guardArrow = loadGuardRunner();

  /** 对照：adminFileConfirm 关闭时一次写调用扣 2 次（tool + write） */
  const ctrl = makeGuardRunner(guardArrow, quotaFeatureOf, { adminEnabled: false });
  assert.equal(await ctrl.guardFn(ctrl.adminExec('c-a1')), undefined);
  assert.deepEqual(ctrl.charges, ['tool', 'write']);

  /** 管理员文件确认：未批准拦截不扣；批准放行后正常扣 2 次 */
  const afc = makeGuardRunner(guardArrow, quotaFeatureOf, { adminEnabled: true });
  assert.match(String(await afc.guardFn(afc.adminExec('c-b1'))), /需要确认/);
  assert.equal(afc.charges.length, 0, '未批准拦截不扣配额');
  const id = idOf(afc.sent[afc.sent.length - 1]);
  assert.equal(afc.confirmOwner(`确认 #${id}`).approved, true);
  assert.equal(await afc.guardFn(afc.adminExec('c-b2')), undefined, '批准后放行执行');
  assert.deepEqual(afc.charges, ['tool', 'write'], '批准放行后扣总量 + 单项');
  assert.deepEqual(afc.warnLogs, []);
});

test('配额：危险命令确认批准放行后继续扣配额（总量 + 单项各 1 次）', async () => {
  const { quotaFeatureOf } = await import('../src/host.js');
  const guardArrow = loadGuardRunner();
  const dgr = makeGuardRunner(guardArrow, quotaFeatureOf, { adminEnabled: false, dangerous: true });
  assert.match(String(await dgr.guardFn(dgr.bashExec('c-d1'))), /需要确认/);
  assert.equal(dgr.charges.length, 0);
  const dId = idOf(dgr.sent[dgr.sent.length - 1]);
  assert.equal(dgr.confirmOwner(`确认 #${dId}`).approved, true);
  assert.equal(await dgr.guardFn(dgr.bashExec('c-d2')), undefined);
  assert.deepEqual(dgr.charges, ['tool', 'bash'], '危险命令批准放行后也扣总量 + 单项');
  assert.deepEqual(dgr.warnLogs, []);
});

test('035 host 接线：两个群管理员会话相同写入不共用票据（chatId 来源透传到闸门）', async () => {
  const { quotaFeatureOf } = await import('../src/host.js');
  const guardArrow = loadGuardRunner();
  const g = makeGuardRunner(guardArrow, quotaFeatureOf, { adminEnabled: true });
  assert.match(String(await g.guardFn(g.adminExec('x-a1'))), /需要确认/);
  const id = idOf(g.sent[g.sent.length - 1]);
  assert.equal(g.confirmOwner(`确认 #${id}`).approved, true);
  assert.match(String(await g.guardFn(g.adminExec2('x-b1'))), /失效/,
    '另一个群的管理员会话不得消费 A 群批准票');
  assert.equal(g.charges.length, 0, '错群拒绝不扣配额');
  assert.equal(await g.guardFn(g.adminExec('x-a2')), undefined, 'A 群自己的会话可消费放行');
  assert.deepEqual(g.charges, ['tool', 'write']);
});
