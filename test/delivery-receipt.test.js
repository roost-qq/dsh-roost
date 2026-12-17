/**
 * 富内容投递回执：本轮多段里有失败时，把成功/失败按类型汇总回给模型，
 * 让它如实说明「部分没送达」，不要宣称全部成功、不要自动重发整条。
 *
 * 我方每段 qq_send 是同步回执，故回执只在**最后一段**的返回 note 里带出，
 * 不改 delivery.js 终态机、不改 journal「确认才记」的硬规则。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deliveryReceiptNote } from '../src/qq-tools.js';
import {
  classifySendResult, newAttemptId, markInflight, clearInflight, recoverInflight, DEFINITE_CODES,
} from '../src/delivery-receipt.js';

test('没有失败段时不打扰：返回空串', () => {
  assert.equal(deliveryReceiptNote({ sentTypes: ['text'], failedTypes: [] }), '');
  assert.equal(deliveryReceiptNote({ sentTypes: ['text'] }), '');
  assert.equal(deliveryReceiptNote(), '');
});

test('有失败段：回执含失败/成功计数，并提醒不要宣称全部成功、不要重发整条', () => {
  const note = deliveryReceiptNote({ sentTypes: ['text', 'text'], failedTypes: ['text'] });
  assert.match(note, /1 段没发出/);
  assert.match(note, /2 段已发出/);
  assert.match(note, /不要宣称全部成功/);
  assert.match(note, /别自动重发整条消息/);
});

test('全是失败段：不显示「已发出」那半句', () => {
  const note = deliveryReceiptNote({ sentTypes: [], failedTypes: ['text', 'text'] });
  assert.match(note, /2 段没发出/);
  assert.doesNotMatch(note, /已发出/);
});

test('类型去重：同类多段只列一次名字，但计数用原始段数', () => {
  const note = deliveryReceiptNote({ sentTypes: ['text', 'text', 'file'], failedTypes: ['text', 'text'] });
  assert.match(note, /2 段没发出去（text）/);
  assert.match(note, /3 段已发出（text、file）/);
});

test('结构：qq_send 成功返回附上回执，失败/成功都计入本轮状态', () => {
  const tools = readFileSync(new URL('../ts-src/qq-tools.ts', import.meta.url), 'utf8');
  assert.match(tools, /const receipt = deliveryReceiptNote\(st\)/, '成功返回前要算本轮回执');
  assert.match(tools, /note: \[r\.note \|\| '发出去了，正文不用再写一遍', receipt\]/, '回执要附在 note 后');
});

test('结构：宿主的 sendOf 在成功/失败时分别计 sentTypes / failedTypes', () => {
  const src = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(src, /st2\.sentTypes\.push\('text'\)/, '成功段计入 sentTypes');
  assert.match(src, /stFail\.failedTypes\.push\('text'\)/, '失败段计入 failedTypes');
});

test('结构：回执不改 journal「确认才记」与 delivery 终态机', () => {
  const host = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  /** sentTypes/failedTypes 只出现在轮次状态与 sendOf，不碰 journalAdd 记账条件 */
  const receiptLines = host.split(/\r?\n/).filter((l) => /sentTypes|failedTypes/.test(l));
  assert.ok(receiptLines.length >= 3, '回执状态读写都在 host 侧');
  for (const line of receiptLines) {
    assert.doesNotMatch(line, /journalAdd/, '回执不能改日记记账');
  }
});

/* ---------------- U15 批 A：投递回执纯模块（delivery-receipt.ts） ---------------- */

test('classifySendResult：ok 且未进审核/未跳过 → sent', () => {
  assert.equal(classifySendResult({ ok: true }), 'sent');
  assert.equal(classifySendResult({ ok: true, pending: false, id: 'm1' }), 'sent');
});

test('classifySendResult：pending（审核中）→ review，不算送达', () => {
  assert.equal(classifySendResult({ ok: true, pending: true }), 'review');
  assert.equal(classifySendResult({ ok: true, pending: true, requestId: 'rh-1' }), 'review');
});

test('classifySendResult：dryRun → dry（即使同时带 ok/pending）', () => {
  assert.equal(classifySendResult({ ok: true, dryRun: true }), 'dry');
  assert.equal(classifySendResult({ ok: true, dryRun: true, pending: true }), 'dry');
});

test('classifySendResult：skipped duplicate → definite（ok:true 也要拦）', () => {
  assert.equal(classifySendResult({ ok: true, skipped: 'duplicate' }), 'definite');
  assert.equal(classifySendResult({ ok: true, skipped: 'duplicate', message: '内容与上一条重复' }), 'definite');
});

test('classifySendResult：code:disabled → definite', () => {
  assert.equal(classifySendResult({ ok: false, code: 'disabled' }), 'definite');
});

test('classifySendResult：code:quota / rate → definite', () => {
  assert.equal(classifySendResult({ ok: false, code: 'quota' }), 'definite');
  assert.equal(classifySendResult({ ok: false, code: 'rate' }), 'definite');
  assert.equal(classifySendResult({ ok: false, code: 'no-authz' }), 'definite');
  assert.equal(classifySendResult({ ok: false, code: 'bad-request' }), 'definite');
  assert.ok(DEFINITE_CODES.has('disabled') && DEFINITE_CODES.has('quota') && DEFINITE_CODES.has('rate'));
});

test('classifySendResult：ok:false + network → unknown（白名单码配 network 也按不明）', () => {
  assert.equal(classifySendResult({ ok: false, network: true }), 'unknown');
  assert.equal(classifySendResult({ ok: false, network: true, code: 'NETWORK' }), 'unknown');
  assert.equal(classifySendResult({ ok: false, network: true, code: 'quota' }), 'unknown');
});

test('classifySendResult：null / undefined / 无码失败 → unknown', () => {
  assert.equal(classifySendResult(null), 'unknown');
  assert.equal(classifySendResult(undefined), 'unknown');
  assert.equal(classifySendResult({ ok: false, message: '没有内容可发' }), 'unknown');
  assert.equal(classifySendResult({ ok: false, code: 'some-new-code' }), 'unknown');
});

test('newAttemptId：稳定前缀 + 两次随机后缀不同', () => {
  const at = new Date(2026, 0, 15, 14, 30, 0, 0).getTime();
  const a = newAttemptId('purpose', 'owner-1234567890abcdef-extra', at);
  const b = newAttemptId('purpose', 'owner-1234567890abcdef-extra', at);
  const prefix = `purpose:owner-1234567890:${at.toString(36)}:`;
  assert.ok(a.startsWith(prefix), `前缀应为 ${prefix}，实际 ${a}`);
  assert.ok(b.startsWith(prefix));
  assert.equal(a.slice(prefix.length).length, 4, '随机后缀固定 4 位');
  assert.notEqual(a, b, '两次生成应不同');
  assert.equal(newAttemptId('purpose', 't', at, 'ab12'), `purpose:t:${at.toString(36)}:ab12`, '可显式指定后缀');
});

test('markInflight → clearInflight → recoverInflight 三步 + 空态 recovered:false', () => {
  const s = { nextAt: 123 };
  assert.deepEqual(recoverInflight(s, { now: 1 }), { recovered: false, at: 0, id: '' }, '无标记不恢复');
  markInflight(s, { id: 'purpose:o:1:abcd', at: 1000, scene: 'c2c', target: 'o' });
  assert.equal(s.inflight.id, 'purpose:o:1:abcd');
  clearInflight(s);
  assert.equal('inflight' in s, false, 'clear 后字段删除');
  markInflight(s, { id: 'purpose:o:2:efgh', at: 2000 });
  const r = recoverInflight(s, { now: 3000 });
  assert.deepEqual(r, { recovered: true, at: 2000, id: 'purpose:o:2:efgh' });
  assert.equal('inflight' in s, false, '恢复时取出并清掉');
  assert.equal(s.nextAt, 123, '不改别的字段');
});
