/**
 * 批19 · P1-1（219）：审核放行 `release()` 同步占位 + 失败回滚 + 陈旧回收。
 *
 * 基线缺陷（7aecb6a）：`store.get` → `await send` → `store.update(released)`
 * 之间没有占位，两条并发放行同一 blocked 记录都会通过检查各发一次原文。
 * 加固后：await 前同步占位 `decision:'releasing'`；
 *   · 并发第二请求 → `{ok:false, reason:'releasing'}` 不重发；
 *   · send 抛错 / `r.ok===false` → 回滚 `blocked`（清 releasingAt）可重试；
 *   · 超过 `RELEASING_STALE_MS` 的陈旧占位可被重新领取；
 *   · 成功 → `released` + `releasedAt` + 清 `releasingAt`。
 *
 * 跑法：node --test test/b19-review-release-atomic.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createReviewLog, createReviewRoutes, RELEASING_STALE_MS,
} from '../src/review.js';

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-rel-atomic-'));
  const store = createReviewLog({ dirOf: () => dir });
  const row = store.append({
    scene: 'group', chatId: 'g1', mode: 'tone', decision: 'blocked',
    before: '被拦下的原文', after: '被拦下的原文', dims: [], reason: 'model_error',
  });
  return Promise.resolve(fn({ store, row })).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('并发放行同一记录：只发一次；第二个返回 releasing；最终 released', () => withStore(async ({ store, row }) => {
  let releaseSend;
  const sent = [];
  const routes = createReviewRoutes({
    store,
    now: () => 1_800_000_000_000,
    send: (o) => {
      sent.push(o);
      return new Promise((resolve) => { releaseSend = () => resolve({ ok: true }); });
    },
  });
  const p1 = routes.release({ id: row.id });
  /** 此刻 await send 已挂起：记录应为 releasing（同步占位） */
  assert.equal(store.get(row.id).decision, 'releasing');
  assert.equal(store.get(row.id).releasingAt, 1_800_000_000_000);
  const r2 = await routes.release({ id: row.id });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'releasing');
  assert.match(r2.message, /正在放行/);
  assert.equal(sent.length, 1, '并发第二请求不得再发一次');
  releaseSend();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  assert.equal(sent.length, 1);
  const final = store.get(row.id);
  assert.equal(final.decision, 'released');
  assert.equal(typeof final.releasedAt, 'number');
  assert.equal(final.releasingAt, null, '成功收尾清 releasingAt');
}));

test('已放行再点：already_released 且不再发', () => withStore(async ({ store, row }) => {
  const sent = [];
  const routes = createReviewRoutes({ store, send: async (o) => { sent.push(o); return { ok: true }; } });
  assert.equal((await routes.release({ id: row.id })).ok, true);
  const again = await routes.release({ id: row.id });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already_released');
  assert.equal(sent.length, 1);
}));

test('send 抛错：回滚 blocked 且原错误文案不变，可重试成功', () => withStore(async ({ store, row }) => {
  const routes = createReviewRoutes({
    store,
    send: async () => { throw new Error('网络断了'); },
  });
  const fail = await routes.release({ id: row.id });
  assert.equal(fail.ok, false);
  assert.equal(fail.reason, 'send_failed');
  assert.match(fail.message, /网络断了/);
  assert.equal(store.get(row.id).decision, 'blocked', '失败必须回滚 blocked');
  assert.equal(store.get(row.id).releasingAt, null);
  /** 重试（换成功通道） */
  const sent = [];
  const okRoutes = createReviewRoutes({ store, send: async (o) => { sent.push(o); return { ok: true }; } });
  const ok = await okRoutes.release({ id: row.id });
  assert.equal(ok.ok, true);
  assert.equal(sent.length, 1);
}));

test('send 返回 ok:false：回滚 blocked 并透传 message，可重试', () => withStore(async ({ store, row }) => {
  const routes = createReviewRoutes({ store, send: async () => ({ ok: false, message: '群被禁言了' }) });
  const r = await routes.release({ id: row.id });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'send_failed');
  assert.equal(r.message, '群被禁言了');
  assert.equal(store.get(row.id).decision, 'blocked');
  assert.equal(store.get(row.id).releasingAt, null);
  const sent = [];
  const okRoutes = createReviewRoutes({ store, send: async (o) => { sent.push(o); return { ok: true }; } });
  assert.equal((await okRoutes.release({ id: row.id })).ok, true);
  assert.equal(sent.length, 1);
}));

test('陈旧 releasing（超过 RELEASING_STALE_MS）可重新领取并发出', () => withStore(async ({ store, row }) => {
  const now = 1_800_000_100_000;
  store.update(row.id, { decision: 'releasing', releasingAt: now - RELEASING_STALE_MS - 1 });
  const sent = [];
  const routes = createReviewRoutes({ store, now: () => now, send: async (o) => { sent.push(o); return { ok: true }; } });
  const r = await routes.release({ id: row.id });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(sent.length, 1);
  assert.equal(store.get(row.id).decision, 'released');
}));

test('未过期的 releasing（阈值内）挡住不重发', () => withStore(async ({ store, row }) => {
  const now = 1_800_000_100_000;
  store.update(row.id, { decision: 'releasing', releasingAt: now - RELEASING_STALE_MS + 5000 });
  const sent = [];
  const routes = createReviewRoutes({ store, now: () => now, send: async (o) => { sent.push(o); return { ok: true }; } });
  const r = await routes.release({ id: row.id });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'releasing');
  assert.equal(sent.length, 0);
}));

test('原有拒绝语义不变：not_found / not_blocked / no_target / no_channel', () => withStore(async ({ store }) => {
  const okRoutes = createReviewRoutes({ store, send: async () => ({ ok: true }) });
  const nf = await okRoutes.release({ id: 'nope' });
  assert.equal(nf.status, 404);
  assert.equal(nf.reason, 'not_found');

  const pass = store.append({ scene: 'c2c', chatId: 'u1', decision: 'pass', before: 'x', after: 'x' });
  const nb = await okRoutes.release({ id: pass.id });
  assert.equal(nb.ok, false);
  assert.equal(nb.reason, 'not_blocked');
  assert.equal(store.get(pass.id).decision, 'pass', '非 blocked 不得被占位改写');

  const noTarget = store.append({ scene: 'c2c', chatId: '', decision: 'blocked', before: 'x', after: 'x' });
  const nt = await okRoutes.release({ id: noTarget.id });
  assert.equal(nt.reason, 'no_target');
  assert.equal(store.get(noTarget.id).decision, 'blocked');

  const blank = store.append({ scene: 'c2c', chatId: 'u1', decision: 'blocked', before: 'x', after: 'x' });
  const noCh = await createReviewRoutes({ store }).release({ id: blank.id });
  assert.equal(noCh.status, 500);
  assert.equal(noCh.reason, 'no_channel');
  assert.equal(store.get(blank.id).decision, 'blocked');
}));

test('占位 update 返回 null（记录被并发淘汰）：返回 404 not_found 且不发送', async () => {
  const row = { id: 'r1', decision: 'blocked', chatId: 'g1', before: 'x', scene: 'group' };
  const store = {
    read: () => [row],
    get: () => ({ ...row }),
    update: () => null,
    clear: () => 0,
  };
  let sent = 0;
  const routes = createReviewRoutes({ store, send: async () => { sent += 1; return { ok: true }; } });
  const r = await routes.release({ id: 'r1' });
  assert.equal(r.status, 404);
  assert.equal(r.reason, 'not_found');
  assert.equal(sent, 0);
  assert.equal(RELEASING_STALE_MS, 120_000);
});
