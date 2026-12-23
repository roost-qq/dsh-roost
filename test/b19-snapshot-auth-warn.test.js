/**
 * 批19 · P2-3（221）：回滚后授权清洗失败不再被空 catch 吞掉。
 *
 * 基线缺陷（7aecb6a）：`applyPendingRollback` 成功收尾
 * `try { sanitizeRestoredAuth(...); } catch { /* 不阻断 *\/ }` —— 异常完全静默，
 * ownerAliases/permissions/scopes/persona-ownership 可能残留却无日志无返回。
 * 加固后：回滚仍成交（applied:true、journal/stage/pending 照清），返回值 additive
 * 带 `warnings`（脱敏 ≤200 字），日志 warn 一条；成功时无 warnings。
 *
 * 跑法：node --test test/b19-snapshot-auth-warn.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyPendingRollback, createSnapshot, pendingRollback, scheduleRollback,
} from '../src/snapshot.js';

function temp(t) {
  const d = mkdtempSync(join(tmpdir(), 'roost-snap-auth-'));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

function makeData(t, files = {}) {
  const data = temp(t);
  const base = { 'config.json': JSON.stringify({ server: { port: 17321 } }) };
  for (const [rel, content] of Object.entries({ ...base, ...files })) {
    const p = join(data, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  return data;
}

async function prepare(t, files) {
  const data = makeData(t, files);
  const snap = await createSnapshot({ root: data, now: new Date('2026-12-20T03:00:00.000Z'), prune: false });
  writeFileSync(join(data, 'a.txt'), 'CUR-A');
  scheduleRollback(data, snap.id);
  return { data, snap };
}

test('sanitizeAuth 抛错：applied 仍为 true、warnings 带原因、log.warn 被调用、收尾清理照做', async (t) => {
  const { data } = await prepare(t, { 'a.txt': 'SNAP-A' });
  const warns = [];
  const r = applyPendingRollback({
    root: data,
    now: 1700000095000,
    sanitizeAuth: () => { throw new Error('ownerAliases 写回失败'); },
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true, '授权清理失败不得阻断回滚');
  assert.equal(readFileSync(join(data, 'a.txt'), 'utf8'), 'SNAP-A');
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 1, `warnings 应有 1 条：${JSON.stringify(r.warnings)}`);
  assert.match(r.warnings[0], /授权清理失败/);
  assert.match(r.warnings[0], /ownerAliases 写回失败/);
  assert.equal(warns.length, 1, '应记一条 warn 日志');
  assert.match(warns[0], /\[roost\].*授权清理失败/);
  /** 收尾清理不被跳过 */
  assert.equal(pendingRollback(data), null);
  assert.equal(existsSync(join(data, '.rollback-journal.json')), false);
  assert.equal(existsSync(join(data, '.rollback-stage')), false);
  assert.ok(r.archiveId, '回滚前归档仍生成');
});

test('sanitizeAuth 成功：无 warnings 字段、不记 warn', async (t) => {
  const { data } = await prepare(t, { 'a.txt': 'SNAP-A' });
  const warns = [];
  let calls = 0;
  const r = applyPendingRollback({
    root: data,
    now: 1700000096000,
    sanitizeAuth: () => { calls += 1; },
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true);
  assert.equal(calls, 1, '注入的清洗函数应被调用');
  assert.equal('warnings' in r, false, '成功时不带 warnings');
  assert.deepEqual(warns, []);
});

test('脱敏与截断：路径不进 warnings、超长截断、总长 ≤200', async (t) => {
  const { data } = await prepare(t, { 'a.txt': 'SNAP-A' });
  const longTail = 'x'.repeat(400);
  const err = new Error(`EACCES: C:\\Users\\alice\\secret\\config.json 写不进去 /home/alice/roost/permissions.json tok=SUPERSECRET ${longTail}`);
  const r = applyPendingRollback({
    root: data,
    now: 1700000097000,
    sanitizeAuth: () => { throw err; },
    log: { warn: () => {} },
  });
  assert.equal(r.applied, true);
  const w = r.warnings[0];
  assert.ok(w.length <= 200, `warnings 超长：${w.length}`);
  assert.ok(!w.includes('alice'), `脱敏失败，仍含用户名/路径：${w}`);
  assert.ok(w.includes('[路径]') || w.includes('<路径>'), `应替换为 <路径>：${w}`);
  assert.ok(!w.includes(longTail), '超长尾部的长串不得原样出现');
  assert.ok(!w.includes('SUPERSECRET'), `tok 值不得原样出现（批23/237 补断言）：${w}`);
  assert.ok(!w.includes('tok=SUPERSECRET'), `tok= 后的完整值不得原样出现（批29/261 加固）：${w}`);
  assert.ok(w.includes('tok=***'), `键名应保留且值遮为 tok=***（批29/261 加固）：${w}`);
  assert.ok(w.includes('...'), `超长应截断带省略号：${w}`);
});

test('未注入 log：默认走 console.warn 留痕（不静默）', async (t) => {
  const { data } = await prepare(t, { 'a.txt': 'SNAP-A' });
  const warns = [];
  const orig = console.warn;
  console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
  try {
    const r = applyPendingRollback({
      root: data,
      now: 1700000098000,
      sanitizeAuth: () => { throw new Error('boom'); },
    });
    assert.equal(r.applied, true);
    assert.equal(warns.filter((x) => /授权清理失败/.test(x)).length, 1);
  } finally {
    console.warn = orig;
  }
});
