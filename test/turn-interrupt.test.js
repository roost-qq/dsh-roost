/**
 * B3a：`turns.run` 真中止 / onAssistantMessage 通用步数回调 / 沉默与 skip 行为。
 *
 * 行为类用 `createTurnRunner` + 假 `ctx`/假 `agent`；宿主接线用 `ts-src/host.ts`
 * 源码切片（TS transpile 去注释）做下标断言。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { createTurnRunner } from '../src/turn.js';
import { createActionRunner } from '../src/outbound-actions.js';

function makeRunner(opts = {}) {
  process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-turn-interrupt-'));
  let handler = null;
  const ctx = {
    on: (type, fn) => {
      if (type === 'session/event') handler = fn;
      return () => {};
    },
    sessions: {},
  };
  const runner = createTurnRunner({
    ctx,
    log: { info: () => {}, warn: () => {}, debug: () => {} },
    upstreamRetry: { enabled: false },
    ...opts,
  });
  const followups = [];
  const cancels = [];
  const agent = {
    session: { id: 'S1' },
    followup: async (message) => { followups.push(message); },
    cancel: (cause) => { cancels.push(cause); },
  };
  const emit = (event) => handler(agent.session, event);
  return { runner, agent, emit, followups, cancels };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = (p) => p.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, err: e }));

const textMsg = (text, turn = 1, extra = {}) => ({
  type: 'assistant/message',
  data: { turn, step: 1, message: { content: [{ type: 'text', text }] }, ...extra },
});
const turnEnd = (turn = 1, kind = 'completed') => ({
  type: 'turn/end',
  data: { turn, reason: { kind } },
});

/* ---------------- T9 abort / cancel ---------------- */

test('T9 abort 触发 agent.cancel({kind:"user"}) 恰好一次；turn/end aborted 收尾', async () => {
  const { runner, agent, emit, followups, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  assert.equal(followups.length, 1);
  assert.equal(cancels.length, 0);
  ctrl.abort();
  assert.equal(cancels.length, 1);
  assert.deepEqual(cancels[0], { kind: 'user' });
  assert.equal(Object.prototype.hasOwnProperty.call(cancels[0], 'keepInbox'), false);
  assert.equal(runner.waiting, 1);
  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.ok, false);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(runner.waiting, 0);
});

test('T9b abort 后重复 abort 只 cancel 一次；interrupted 消息不计正文', async () => {
  const { runner, agent, emit, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  emit(textMsg('想一下', 1));
  ctrl.abort();
  ctrl.abort();
  assert.equal(cancels.length, 1);
  emit({ type: 'assistant/message', data: { turn: 1, interrupted: true, message: { content: [{ type: 'text', text: '半截' }] } } });
  emit(turnEnd(1, 'aborted'));
  const r = await settle(p);
  assert.equal(r.err?.kind, 'aborted');
});

test('T9c 无 turn/end 时 8 秒兜底 abort 收尾（mock timers）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { runner, agent, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runner.waiting, 1);
  ctrl.abort();
  assert.equal(cancels.length, 1);
  t.mock.timers.tick(7999);
  assert.equal(runner.waiting, 1);
  t.mock.timers.tick(1);
  const r = await settle(p);
  assert.equal(r.err?.kind, 'aborted');
  assert.equal(runner.waiting, 0);
});

test('T9d 正常结束后再 abort 不再 cancel；cancel 抛错被吞；已 aborted 即拒不投递', async () => {
  const { runner, agent, emit, cancels } = makeRunner();
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  emit(textMsg('答', 1));
  emit(turnEnd(1, 'completed'));
  assert.equal(await p, '答');
  ctrl.abort();
  assert.equal(cancels.length, 0);

  const r2 = makeRunner();
  const ag2 = { session: { id: 'S1' }, followup: async () => {}, cancel: () => { throw new Error('boom'); } };
  const c2 = new AbortController();
  const p2 = r2.runner.run(ag2, '在吗', { signal: c2.signal });
  await tick();
  c2.abort();
  r2.emit(turnEnd(1, 'aborted'));
  assert.equal((await settle(p2)).err?.kind, 'aborted');

  const r3 = makeRunner();
  const c3 = new AbortController();
  c3.abort();
  const res3 = await settle(r3.runner.run(r3.agent, '在吗', { signal: c3.signal }));
  assert.equal(res3.err?.kind, 'aborted');
  assert.match(res3.err.message, /打断/);
  assert.equal(r3.followups.length, 0);
  assert.equal(r3.cancels.length, 0);
});

test('T10 aborted 不进入 upstream 重试；旧 turn/end 串轮守卫', async () => {
  const { runner, agent, emit, followups, cancels } = makeRunner({
    upstreamRetry: { enabled: true, attempts: 2, delayMs: 0 },
  });
  const ctrl = new AbortController();
  const p = runner.run(agent, '在吗', { signal: ctrl.signal });
  await tick();
  ctrl.abort();
  emit(turnEnd(1, 'aborted'));
  assert.equal((await settle(p)).err?.kind, 'aborted');
  assert.equal(followups.length, 1);
  assert.equal(cancels.length, 1);

  const r2 = makeRunner();
  const p2 = r2.runner.run(r2.agent, '在吗');
  await tick();
  r2.emit(textMsg('新轮回答', 2));
  r2.emit(turnEnd(1, 'completed'));
  await tick();
  assert.equal(r2.runner.waiting, 1, '旧轮 turn/end 不得 finish 新 waiter');
  r2.emit(turnEnd(2, 'completed'));
  assert.equal(await p2, '新轮回答');
});

/* ---------------- T11 onAssistantMessage：通用回调，不解析标签 ---------------- */

test('T11 onAssistantMessage：thinking/text/toolCall 原样回调；interrupted 不调；纯工具调用也调；抛错被吞', async () => {
  const { runner, agent, emit } = makeRunner();
  const infos = [];
  const p = runner.run(agent, '在吗', { onAssistantMessage: (info) => infos.push(info) });
  await tick();
  emit({
    type: 'assistant/message',
    data: {
      turn: 1, step: 2,
      message: {
        content: [
          { type: 'reasoning', text: '准备 <interruptible value="false"/>' },
          { type: 'text', text: '我先查一下' },
          { type: 'tool-call', id: 't1' },
        ],
      },
    },
  });
  assert.equal(infos.length, 1);
  assert.equal(infos[0].turn, 1);
  assert.equal(infos[0].step, 2);
  assert.match(infos[0].thinking, /interruptible/);
  assert.equal(infos[0].text, '我先查一下');
  assert.equal(infos[0].toolCall, true);

  emit({
    type: 'assistant/message',
    data: { turn: 1, step: 3, interrupted: true, message: { content: [{ type: 'text', text: '被打断' }] } },
  });
  assert.equal(infos.length, 1, 'interrupted 消息不调 hook');

  emit({
    type: 'assistant/message',
    data: { turn: 1, step: 4, message: { content: [{ type: 'reasoning', text: '想' }, { type: 'tool-call', id: 't2' }] } },
  });
  assert.equal(infos.length, 2, '纯工具调用也要调 hook');
  assert.equal(infos[1].text, '');
  assert.equal(infos[1].toolCall, true);
  emit(turnEnd(1, 'completed'));
  assert.equal(await p, '我先查一下');

  const r2 = makeRunner();
  const p2 = r2.runner.run(r2.agent, '在吗', { onAssistantMessage: () => { throw new Error('hook boom'); } });
  await tick();
  r2.emit(textMsg('正常回答', 1));
  r2.emit(turnEnd(1, 'completed'));
  assert.equal(await p2, '正常回答');
});

/* ---------------- T12 沉默：retryEmptyThinking:false 不触发二次调用 ---------------- */

test('T12 沉默：retryEmptyThinking:false 时仅有思考/无正文不补发、resolve 空；true 时才补发一次', async () => {
  const r = makeRunner();
  const p = r.runner.run(r.agent, '在吗', { retryEmptyThinking: false });
  await tick();
  r.emit({
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '想了想还是不说' }] } },
  });
  r.emit(turnEnd(1, 'completed'));
  const res = await settle(p);
  assert.equal(res.ok, false);
  assert.equal(res.err?.kind, 'empty');
  assert.equal(r.followups.length, 1, '只投递原始一条，不补发（review/recall 语义）');

  const r2 = makeRunner();
  const p2 = r2.runner.run(r2.agent, '在吗', { retryEmptyThinking: true });
  await tick();
  r2.emit({
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: '想了想' }] } },
  });
  r2.emit(turnEnd(1, 'completed'));
  await tick();
  assert.equal(r2.followups.length, 2, '普通轮保持现状：仅有思考补发一次');
  r2.emit({ type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: '补一句' }] } } });
  r2.emit(turnEnd(2, 'completed'));
  assert.equal(await p2, '补一句');
});

test('T12b <<skip>> / 空回复：出站不发送、不报错；混合正文只发正文', async () => {
  const calls = [];
  const ch = { async send(p) { calls.push(p); return { ok: true, id: `m${calls.length}` }; } };
  const run = createActionRunner({ channel: () => ch });
  const r1 = await run({ text: '<<skip>>', target: 'c1', scene: 'c2c' });
  assert.equal(r1.sent, false, 'skip 不发');
  assert.equal(calls.length, 0, '通道一次都没碰');
  const r2 = await run({ text: '', target: 'c1', scene: 'c2c' });
  assert.equal(r2.sent, false);
  assert.equal(calls.length, 0);
  const r3 = await run({ text: '好的 <<skip>> 那我先说这句', target: 'c1', scene: 'c2c' });
  assert.equal(r3.sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, '好的  那我先说这句', 'skip 摘掉、正文照发');
  assert.doesNotMatch(calls[0].text, /skip/i);
});

/* ---------------- T13 host 接线（源码切片） ---------------- */

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
function codeOf(rel) {
  return ts.transpileModule(readSrc(rel), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true },
  }).outputText;
}
const HOST = codeOf('ts-src/host.ts');

function between(src, a, b, label) {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label || ''}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label || ''}找不到结束锚点：${b}`);
  return src.slice(at, end);
}
const handleTurnSeg = () =>
  between(HOST, 'async function handleTurn(payload) {', 'function onInbound(payload) {', 'handleTurn：');
const onSteerSeg = () =>
  between(HOST, 'onSteer: async (chatId, batch) =>', 'onFlush: (_chatId, batch) =>', 'onSteer：');

test('T13a host：不再 import/调用 parseInterruptibleTag；主 turns.run 带 signal 与 onAssistantMessage（只 noteStep）', () => {
  assert.equal(/parseInterruptibleTag/.test(HOST), false);
  assert.equal(/markInterruptible/.test(HOST), false);
  const ht = handleTurnSeg();
  const mainStart = ht.indexOf('const rawReply = await turns.run(agent, text, {');
  const mainEnd = ht.indexOf('if (turnControl.shouldDiscard(tcKey))', mainStart);
  const mainCall = ht.slice(mainStart, mainEnd);
  assert.match(mainCall, /signal:\s*turnAbort\.signal/);
  assert.ok(mainCall.includes('onAssistantMessage'));
  const hook = mainCall.slice(mainCall.indexOf('onAssistantMessage:'), mainCall.indexOf('\n                    },', mainCall.indexOf('onAssistantMessage:')));
  assert.ok(hook.includes('turnControl.noteStep(tcKey'));
  assert.ok(!hook.includes('parseInterruptibleTag'));
  assert.ok(!hook.includes('markInterruptible'));
});

test('T13b host：turnAborts 建在 turnControl 后；begin 后 set、finally 按引用 delete', () => {
  const ctlAt = HOST.indexOf('const turnControl = createTurnControl({');
  const mapAt = HOST.indexOf('const turnAborts = new Map');
  assert.ok(ctlAt >= 0 && mapAt > ctlAt);
  const ht = handleTurnSeg();
  const beginAt = ht.indexOf('turnControl.begin(');
  const newAt = ht.indexOf('const turnAbort = new AbortController()');
  const setAt = ht.indexOf('turnAborts.set(tcKey, turnAbort)');
  const tryAt = ht.indexOf('\n            try {\n                modelProvider = String(modelStateOf');
  assert.ok(beginAt >= 0 && newAt > beginAt && setAt > newAt && setAt < tryAt);
  const finallySeg = ht.slice(ht.indexOf('\n            finally {'));
  assert.ok(finallySeg.includes('turnControl.finish(tcKey)'));
  assert.ok(finallySeg.includes('turnAborts.get(tcKey) === turnAbort'));
  assert.ok(finallySeg.includes('turnAborts.delete(tcKey)'));
});

test('T13c host：onSteer 纠正分支在 hardEnabled() 下 abort 当前轮；取消分支走 runtime.cancel', () => {
  const seg = onSteerSeg();
  const hitAt = seg.indexOf("if (inc.kind === 'correction')");
  assert.ok(hitAt >= 0);
  const branch = seg.slice(hitAt, seg.indexOf('if (activeNow?.superseded)', hitAt));
  assert.ok(branch.includes('turnControl.tryInterrupt(keyId'));
  assert.ok(branch.includes('turnControl.markRestarted(keyId)'));
  assert.ok(branch.includes('roostMerger.holdForRetype(keyId)'));
  assert.ok(branch.includes('turnControl.hardEnabled()'));
  assert.ok(branch.includes('turnAborts.get(keyId)?.abort()'));
  const cancelAt = seg.indexOf("if (inc.kind === 'cancel')");
  assert.ok(cancelAt >= 0);
  const cancelSeg = seg.slice(cancelAt, seg.indexOf("if (inc.kind === 'correction')", cancelAt));
  assert.ok(cancelSeg.includes('rt.cancel('), '取消分支调 runtime.cancel');
  assert.ok(cancelSeg.includes('return true;'), '取消命中吞消息');
});

test('T13d host：catch 静默分支补记已发段（recordSentSegments），与丢弃分支互斥', () => {
  const ht = handleTurnSeg();
  const finallyAt = ht.indexOf('\n            finally {');
  const catchAt = ht.lastIndexOf('\n            catch (e) {', finallyAt);
  const catchSeg = ht.slice(catchAt, finallyAt);
  const guardAt = catchSeg.indexOf('if (turnControl.shouldDiscard(tcKey)');
  const retAt = catchSeg.indexOf('return;', guardAt);
  const silent = catchSeg.slice(guardAt, retAt);
  assert.ok(silent.includes('recordSentSegments()'));
  assert.ok(!silent.includes('log.warn('));
  assert.ok(!silent.includes('postReply('));
  const discard = between(ht, 'if (turnControl.shouldDiscard(tcKey))', "turnControl.setStage(tcKey, 'review')", '丢弃分支：');
  assert.ok(discard.includes('journalAdd(') && discard.includes('return;'));
});
