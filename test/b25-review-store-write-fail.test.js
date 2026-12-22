/**
 * 批25 · 248-A（拍板 4B）：审核日志 `update` 写盘失败即抛错、`release` 中止不发。
 *
 * 基线缺陷（97eb0a4）：
 *   · `createReviewLog.update()` 忽略 `save()` 的返回值，写失败仍返回 next；
 *   · `createReviewRoutes.release()` 占位 `releasing` 写失败照发原文（并发/重试会重发）；
 *     成功后 `released` 写失败仍报 ok:true（磁盘恢复后可再次放行）。
 *
 * 加固后（4B）：
 *   · `update`：找不到仍返回 null；save 返回 false → 抛 `REVIEW_STORE_WRITE_FAILED`；
 *     `append` / `clear` 语义不变（仍只 warn、不抛）；
 *   · `release` 占位 update 抛错 → 500 `storage_failed`，send 不被调用；
 *   · `release` 最终 update 抛错 / 返回 null → 500 `released_not_persisted` + `sent:true`；
 *   · send 失败时的回滚 update 抛错被 rollback 吞掉，仍返回原 `send_failed` 文案。
 *
 * 写盘失败的构造：`createReviewLog` 新增可选注入 `writeJson`（默认 `writeJsonAtomic` 不变），
 * 单测注入一个按需抛错的写盘器，比赌真实文件系统权限稳定。
 *
 * 跑法：node --test test/b25-review-store-write-fail.test.js（需先 npm run build:ts）
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as reviewMod from '../src/review.js';
import { createReviewLog, createReviewRoutes } from '../src/review.js';

/**
 * 批25 新增导出。基线树（97eb0a4）没有它：用命名空间读取 + 字面量兜底，
 * 让每条用例在红树上也能独立跑出红/绿，而不是整份文件 import 失败。
 */
const REVIEW_STORE_WRITE_FAILED = reviewMod.REVIEW_STORE_WRITE_FAILED ?? 'REVIEW_STORE_WRITE_FAILED';

const DIRS = [];
after(() => {
  for (const d of DIRS) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpDir() {
  const d = mkdtempSync(join(tmpdir(), 'roost-b25-review-'));
  DIRS.push(d);
  return d;
}

const ROW = {
  scene: 'group', chatId: 'g1', mode: 'tone', decision: 'blocked',
  before: '被拦下的原文', after: '被拦下的原文', dims: [], reason: 'model_error',
};

/**
 * 真落盘 store + 可注入写盘器。
 * `shouldFail(list, callNo)` 返回 true 时这一次写模拟磁盘失败（抛 EACCES）。
 */
function rig(shouldFail = () => false) {
  const dir = tmpDir();
  const warns = [];
  let saves = 0;
  const store = createReviewLog({
    dirOf: () => dir,
    log: { warn: (m) => warns.push(String(m)) },
    writeJson: (file, list) => {
      saves += 1;
      if (shouldFail(list, saves)) {
        throw Object.assign(new Error('EACCES: permission denied (模拟只读磁盘)'), { code: 'EACCES' });
      }
      writeFileSync(file, JSON.stringify(list), 'utf8');
    },
  });
  const disk = () => JSON.parse(readFileSync(join(dir, 'review-log.json'), 'utf8'));
  return { dir, store, warns, disk, saves: () => saves };
}

test('1 update 写盘失败：抛 REVIEW_STORE_WRITE_FAILED（带 code），磁盘记录保持原状', () => {
  let fail = false;
  const r = rig(() => fail);
  const row = r.store.append(ROW);
  assert.equal(r.store.get(row.id).decision, 'blocked');

  fail = true;
  let caught = null;
  try { r.store.update(row.id, { decision: 'released', releasedAt: 1, releasingAt: null }); }
  catch (e) { caught = e; }
  assert.ok(caught, 'update 写盘失败必须抛错');
  assert.equal(caught.code, REVIEW_STORE_WRITE_FAILED);
  assert.equal(REVIEW_STORE_WRITE_FAILED, 'REVIEW_STORE_WRITE_FAILED');
  assert.match(caught.message, /review-log 写盘失败/);
  assert.match(r.warns.join('\n'), /review-log 写不进去/, '仍保留原来的 warn 日志');
  assert.equal(r.disk()[0].decision, 'blocked', '磁盘上仍是旧状态（没有半截写入）');
  assert.equal(r.store.get(row.id).decision, 'blocked');
});

test('2 update 找不到记录：返回 null，不抛错也不触发写盘', () => {
  let fail = true;
  const r = rig(() => fail);
  const before = r.saves();
  fail = true;
  assert.equal(r.store.update('nope', { decision: 'released' }), null);
  assert.equal(r.saves(), before, '找不到记录不该尝试写盘');
});

test('3 append / clear 语义不变：写盘失败仍只 warn 不抛', () => {
  let fail = false;
  const r = rig(() => fail);
  r.store.append({ ...ROW, before: '第 1 条' });
  r.store.append({ ...ROW, before: '第 2 条' });
  fail = true;

  let row = null;
  assert.doesNotThrow(() => { row = r.store.append({ ...ROW, before: '第 3 条（写不进去）' }); });
  assert.ok(row && typeof row.id === 'string' && row.id.length > 0, 'append 仍返回新行');
  assert.equal(r.disk().length, 2, '写失败时磁盘仍是旧的两条');

  let removed = null;
  assert.doesNotThrow(() => { removed = r.store.clear(); });
  assert.equal(removed, 2, 'clear 仍返回读到的条数');
  assert.equal(r.disk().length, 2, 'clear 写失败也不抛');
  assert.match(r.warns.join('\n'), /review-log 写不进去/);
});

test('4 默认写盘器（writeJsonAtomic）不变：append → update → released 全流程正常', async () => {
  const dir = tmpDir();
  const store = createReviewLog({ dirOf: () => dir });
  const row = store.append(ROW);
  const sent = [];
  const routes = createReviewRoutes({ store, send: async (o) => { sent.push(o); return { ok: true }; } });
  const ok = await routes.release({ id: row.id });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.status, 200);
  assert.equal(sent.length, 1);
  const disk = JSON.parse(readFileSync(join(dir, 'review-log.json'), 'utf8'));
  assert.equal(disk[0].decision, 'released');
  assert.equal(typeof disk[0].releasedAt, 'number');
  assert.equal(disk[0].releasingAt, null);
  assert.equal(store.get(row.id).decision, 'released');
  const again = await routes.release({ id: row.id });
  assert.equal(again.reason, 'already_released');
  assert.equal(sent.length, 1, '已放行不得再发');
});

test('5 release 占位写盘失败：500 storage_failed，原文一次都不发，记录仍 blocked', async () => {
  let fail = false;
  const r = rig(() => fail);
  const row = r.store.append(ROW);
  fail = true;
  const sent = [];
  const routes = createReviewRoutes({ store: r.store, send: async (o) => { sent.push(o); return { ok: true }; } });
  const out = await routes.release({ id: row.id });
  assert.equal(out.status, 500);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'storage_failed');
  assert.equal(out.message, '审核日志写盘失败，原文没有发出');
  assert.equal(out.sent, undefined, '没发出去就不该带 sent:true');
  assert.equal(sent.length, 0, '占位没落盘绝不能调 send');
  assert.equal(r.disk()[0].decision, 'blocked', '磁盘记录保持 blocked（没落半截 releasing）');
});

test('6 release 最终写盘失败：500 released_not_persisted + sent:true，原文只发一次，记录停在 releasing', async () => {
  /** 占位那次（列表里还没有 released）照常写；成功收尾那次（列表含 released）写失败 */
  const r = rig((list) => list.some((x) => x && x.decision === 'released'));
  const row = r.store.append(ROW);
  const sent = [];
  const routes = createReviewRoutes({ store: r.store, send: async (o) => { sent.push(o); return { ok: true }; } });
  const out = await routes.release({ id: row.id });
  assert.equal(out.status, 500);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'released_not_persisted');
  assert.equal(out.sent, true, '必须明确告诉调用方原文已经发出');
  assert.match(out.message, /原文已发出/);
  assert.match(out.message, /请勿重复放行/);
  assert.equal(sent.length, 1, '原文确实发出了一次');
  assert.equal(r.disk()[0].decision, 'releasing', '最终 released 没写进去，磁盘停在 releasing');
  assert.equal(r.disk()[0].releasedAt, undefined);

  /** 占位还在（未过陈旧阈值）：再点只回 releasing，不会二次发送 */
  const again = await routes.release({ id: row.id });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'releasing');
  assert.equal(sent.length, 1);
});

test('7 release 回滚写盘失败（send 抛错）：不掩盖原错误，仍是 send_failed + 原错误文案', async () => {
  /** call 1 = 造数 append，call 2 = 占位 releasing，call 3 = 回滚 blocked → 第 3 次起写失败 */
  const r = rig((_list, n) => n >= 3);
  const row = r.store.append(ROW);
  let sent = 0;
  const routes = createReviewRoutes({
    store: r.store,
    send: async () => { sent += 1; throw new Error('网络断了'); },
  });
  const out = await routes.release({ id: row.id });
  assert.equal(out.status, 200);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'send_failed');
  assert.match(out.message, /网络断了/);
  assert.equal(sent, 1);
  assert.equal(r.saves(), 3, 'append + 占位 + 回滚（失败）共三次写盘尝试');
  assert.equal(r.disk()[0].decision, 'releasing', '回滚没写进去是事实，但不得让 release 抛错');
});

test('8 release 回滚写盘失败（send 返回 ok:false）：仍透传原 message，不变成 storage_failed', async () => {
  const r = rig((_list, n) => n >= 3);
  const row = r.store.append(ROW);
  let sent = 0;
  const routes = createReviewRoutes({
    store: r.store,
    send: async () => { sent += 1; return { ok: false, message: '群被禁言了' }; },
  });
  const out = await routes.release({ id: row.id });
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'send_failed');
  assert.equal(out.message, '群被禁言了');
  assert.equal(sent, 1);
});

test('9 release 最终 update 返回 null（发送期间记录被淘汰）：500 released_not_persisted + sent:true', async () => {
  const row = { id: 'r1', decision: 'blocked', chatId: 'g1', before: '原文', scene: 'group' };
  let updates = 0;
  const store = {
    read: () => [row],
    get: () => ({ ...row }),
    update: (id, patch) => {
      updates += 1;
      if (updates === 1) return { ...row, ...patch };
      return null;
    },
    clear: () => 0,
  };
  let sent = 0;
  const routes = createReviewRoutes({ store, send: async () => { sent += 1; return { ok: true }; } });
  const out = await routes.release({ id: 'r1' });
  assert.equal(out.status, 500);
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'released_not_persisted');
  assert.equal(out.sent, true);
  assert.equal(sent, 1, '原文已发出一次');
  assert.equal(updates, 2);
});

test('10 源码契约：update 检查 save 并抛错；release 两处 update 均有 try/catch 且占位失败在 send 之前', () => {
  const tsPath = fileURLToPath(new URL('../ts-src/review.ts', import.meta.url));
  const src = readFileSync(tsPath, 'utf8');

  /** update：调 save 并检查返回值，失败抛带 code 的错误 */
  const updAt = src.indexOf('function update(id, patch)');
  assert.ok(updAt > 0, '找不到 update');
  const updBlock = src.slice(updAt, src.indexOf('function clear()', updAt));
  assert.match(updBlock, /if \(!save\(list\)\)/, 'update 必须检查 save 的返回值');
  assert.match(updBlock, /throw err/, 'save 失败必须抛错');
  assert.match(updBlock, /err\.code = REVIEW_STORE_WRITE_FAILED/, '抛错必须带 REVIEW_STORE_WRITE_FAILED');
  assert.match(src, /export const REVIEW_STORE_WRITE_FAILED = 'REVIEW_STORE_WRITE_FAILED'/);

  /** append / clear 不抛（语义不变） */
  const appAt = src.indexOf('function append(entry)');
  const appBlock = src.slice(appAt, src.indexOf('function get(id)', appAt));
  assert.ok(appAt > 0 && !/throw /.test(appBlock), 'append 不得抛错');
  const clrAt = src.indexOf('function clear()', updAt);
  const clrBlock = src.slice(clrAt, src.indexOf('return { fileOf', clrAt));
  assert.ok(clrAt > 0 && !/throw /.test(clrBlock), 'clear 不得抛错');

  /** release：占位 update 抛错 → storage_failed 且在 await send 之前 */
  const relAt = src.indexOf('async function release({ id }');
  assert.ok(relAt > 0, '找不到 release');
  const relBlock = src.slice(relAt, src.indexOf('function clear()', relAt));
  assert.match(relBlock, /try \{\s*claimed = store\.update\(rec\.id, \{ decision: 'releasing'/, '占位 update 必须在 try 内');
  assert.match(relBlock, /reason: 'storage_failed'/, '占位失败返回 storage_failed');
  const storageAt = relBlock.indexOf("reason: 'storage_failed'");
  const sendAt = relBlock.indexOf('await send(');
  assert.ok(storageAt > 0 && sendAt > storageAt, '占位失败的 return 必须在 send 之前');
  assert.match(relBlock, /message: '审核日志写盘失败，原文没有发出'/);

  /** release：最终 update 抛错 / null → released_not_persisted + sent:true，且在 await send 之后 */
  assert.match(relBlock, /try \{\s*persisted = store\.update\(rec\.id, \{ decision: 'released'/, '最终 update 必须在 try 内');
  assert.match(relBlock, /reason: 'released_not_persisted'/);
  assert.match(relBlock, /sent: true/);
  assert.match(relBlock, /persisted === null/);
  const notPersistedAt = relBlock.indexOf("reason: 'released_not_persisted'");
  assert.ok(notPersistedAt > sendAt, 'released_not_persisted 分支只能在 send 成功之后');
  assert.match(src, /writeJson = writeJsonAtomic/, 'createReviewLog 的 writeJson 注入须是可选、默认 writeJsonAtomic');
});
