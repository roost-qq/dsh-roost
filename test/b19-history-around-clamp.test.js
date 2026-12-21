/**
 * 批19 · P1-2（222）：`/v1/history` 的 `around` 窗口必须套 `maxLimit` 上限。
 *
 * 基线缺陷（7aecb6a）：`before/after` 各自只夹到 200，不看 `maxLimit`；
 * 且响应的 `clampedTo` 是按无关的 `limit` 算的（传 `limit:999` 会误报）。
 * 这里用假账本 + 真 hook 实例，直接走 `hooks.history(...)`。
 *
 * 跑法：node --test test/b19-history-around-clamp.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createExtApiHooks } from '../src/ext-api-hooks.js';

const BASE = Date.UTC(2026, 11, 1, 0, 0, 0);
const CENTER = 201;
const TOTAL = 401;

const DEFAULT_HISTORY = {
  enabled: true,
  scopeRequired: true,
  crossChat: false,
  maxLimit: 500,
  retentionDays: 0,
  defaultInclude: ['text', 'sender', 'time'],
  allowScript: true,
};

function makeRows(total = TOTAL) {
  const rows = [];
  for (let i = 1; i <= total; i += 1) {
    rows.push({
      id: `e${i}`,
      seq: i,
      at: BASE + i * 1000,
      chat_id: 'g1',
      msg_id: `m${i}`,
      user_id: 'u1',
      user_name: '主人',
      content: `第${i}句`,
      payload: '{}',
    });
  }
  return rows;
}

function makeLedger({ total = TOTAL, centerSeq = CENTER, ignoreArgs = false } = {}) {
  const rows = makeRows(total);
  const calls = [];
  return {
    calls,
    rows,
    available: () => true,
    chats: () => [],
    historyAround(arg) {
      calls.push({ op: 'around', ...arg });
      if (ignoreArgs) return { rows: rows.slice(), found: true, hasMore: false, next: '' };
      const idx = centerSeq - 1;
      const start = Math.max(0, idx - arg.before);
      const end = Math.min(rows.length, idx + arg.after + 1);
      return { rows: rows.slice(start, end), found: true, hasMore: false, next: '' };
    },
    historyRecent(arg) {
      calls.push({ op: 'recent', limit: arg.limit });
      const n = Math.min(rows.length, arg.limit);
      return { rows: rows.slice(rows.length - n), next: '', hasMore: false };
    },
    historySearch(arg) {
      calls.push({ op: 'search', limit: arg.limit, q: arg.q });
      const n = Math.min(rows.length, arg.limit);
      return { rows: rows.slice(rows.length - n), next: '', hasMore: false };
    },
  };
}

function boot({ history = {}, ledger = makeLedger() } = {}) {
  const cfg = { extensions: { history: { ...DEFAULT_HISTORY, ...history } } };
  const hooks = createExtApiHooks({
    cfgOf: () => cfg,
    ledgerOf: () => ledger,
    lastChatOf: () => 'g1',
    ownerOf: () => 'u1',
    sessionOf: () => ({ kind: 'group' }),
    log: () => {},
  });
  const call = (body) => hooks.history({ body, client: { scopes: ['history:read'] } });
  return { ledger, call };
}

const idsOf = (r) => r.body.rows.map((x) => x.id);
const seqsOf = (r) => r.body.rows.map((x) => Number(x.id.slice(1)));

test('around 超限：before=200/after=200,maxLimit=10 → 10 行、含中心、时间正序、clampedTo=10', async () => {
  const { call, ledger } = boot({ history: { maxLimit: 10 } });
  const r = await call({ op: 'around', messageId: `m${CENTER}`, before: 200, after: 200 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rows.length, 10);
  assert.ok(idsOf(r).includes(`e${CENTER}`), '中心必须在结果里');
  assert.equal(r.body.clampedTo, 10, '真被夹了要带 clampedTo');
  const seqs = seqsOf(r);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '必须时间正序');
  assert.deepEqual(seqs, [CENTER - 4, CENTER - 3, CENTER - 2, CENTER - 1, CENTER, CENTER + 1, CENTER + 2, CENTER + 3, CENTER + 4, CENTER + 5]);
  assert.equal(ledger.calls[0].before, 4);
  assert.equal(ledger.calls[0].after, 5);
});

test('around 未超限：before=3/after=3,maxLimit=10 → 7 行、无 clampedTo、原样传参', async () => {
  const { call, ledger } = boot({ history: { maxLimit: 10 } });
  const r = await call({ op: 'around', messageId: `m${CENTER}`, before: 3, after: 3 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rows.length, 7);
  assert.equal(r.body.clampedTo, undefined, '没夹不许带 clampedTo');
  assert.deepEqual(idsOf(r), [CENTER - 3, CENTER - 2, CENTER - 1, CENTER, CENTER + 1, CENTER + 2, CENTER + 3].map((n) => `e${n}`));
  assert.equal(ledger.calls[0].before, 3);
  assert.equal(ledger.calls[0].after, 3);
});

test('around maxLimit=1：只给中心一条、clampedTo=1', async () => {
  const { call, ledger } = boot({ history: { maxLimit: 1 } });
  const r = await call({ op: 'around', messageId: `m${CENTER}`, before: 20, after: 20 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(idsOf(r), [`e${CENTER}`]);
  assert.equal(r.body.clampedTo, 1);
  assert.equal(ledger.calls[0].before, 0);
  assert.equal(ledger.calls[0].after, 0);
});

test('around 不被无关 limit 误报：limit=999 + 小前后 → 无 clampedTo', async () => {
  const { call } = boot({ history: { maxLimit: 10 } });
  const r = await call({ op: 'around', messageId: `m${CENTER}`, before: 2, after: 2, limit: 999 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rows.length, 5);
  assert.equal(r.body.clampedTo, undefined, 'around 的 clampedTo 不许按无关的 limit 算');
});

test('around 边界：before=0/after=0 且 maxLimit=10 → 只中心、无 clampedTo', async () => {
  const { call } = boot({ history: { maxLimit: 10 } });
  const r = await call({ op: 'around', messageId: `m${CENTER}`, before: 0, after: 0 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(idsOf(r), [`e${CENTER}`]);
  assert.equal(r.body.clampedTo, undefined);
});

test('around 单侧极限：before=0/after=200,maxLimit=5 → 中心 + 4 后；before=200/after=0 → 中心 + 4 前', async () => {
  const a = boot({ history: { maxLimit: 5 } });
  const r1 = await a.call({ op: 'around', messageId: `m${CENTER}`, before: 0, after: 200 });
  assert.deepEqual(seqsOf(r1), [CENTER, CENTER + 1, CENTER + 2, CENTER + 3, CENTER + 4]);
  assert.equal(r1.body.clampedTo, 5);
  assert.equal(a.ledger.calls[0].before, 0);
  assert.equal(a.ledger.calls[0].after, 4);

  const b = boot({ history: { maxLimit: 5 } });
  const r2 = await b.call({ op: 'around', messageId: `m${CENTER}`, before: 200, after: 0 });
  assert.deepEqual(seqsOf(r2), [CENTER - 4, CENTER - 3, CENTER - 2, CENTER - 1, CENTER]);
  assert.equal(r2.body.clampedTo, 5);
  assert.equal(b.ledger.calls[0].before, 4);
  assert.equal(b.ledger.calls[0].after, 0);
});

test('recent / search：maxLimit 与 clampedTo 旧行为不变', async () => {
  const { call } = boot({ history: { maxLimit: 50 } });
  const rec = await call({ op: 'recent', limit: 1000 });
  assert.equal(rec.status, 200, JSON.stringify(rec.body));
  assert.equal(rec.body.rows.length, 50);
  assert.equal(rec.body.clampedTo, 50);
  const small = await call({ op: 'recent', limit: 10 });
  assert.equal(small.body.rows.length, 10);
  assert.equal(small.body.clampedTo, undefined);

  const se = await call({ op: 'search', q: '某词', limit: 1000 });
  assert.equal(se.status, 200, JSON.stringify(se.body));
  assert.equal(se.body.rows.length, 50);
  assert.equal(se.body.clampedTo, 50);
  assert.ok(se.body.rows.some((x) => x.id === `e${TOTAL}`), 'search 路径要命中 historySearch 返回的行');
});

test('防御裁剪：账本无视参数返回 401 行时，响应仍 ≤ maxLimit 且含中心', async () => {
  const ledger = makeLedger({ ignoreArgs: true });
  const { call } = boot({ history: { maxLimit: 10 }, ledger });
  const r = await call({ op: 'around', messageId: `m${CENTER}`, before: 200, after: 200 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.rows.length, 10);
  const ids = idsOf(r);
  assert.ok(ids.includes(`e${CENTER}`), '裁剪后中心仍在');
  const seqs = seqsOf(r);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
});
