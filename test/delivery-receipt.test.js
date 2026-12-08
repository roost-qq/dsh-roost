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
