/**
 * 批19 · P2-4（222）：`db-readonly` 字符串键查表不许走原型链。
 *
 * 基线缺陷（7aecb6a）：`db=__proto__` 经 `(DB_FILES as any)[key]` 命中原型返回
 * 真值，绕过库白名单；随后 `(ALLOWED_TABLES as any)['__proto__'].slice()` 抛
 * TypeError → 宿主 500 且 body 带内部错误消息。这里锁死模块层：
 * 原型键一律按「未知库/未知表」拒绝（`DB_REFUSED`），合法查询不变。
 *
 * 跑法：node --test test/b19-db-readonly-proto.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  dbFileOf, metaOf, normalizeQuery, listTables, queryRows, countRows, exportRows, ALLOWED_TABLES, DB_FILES,
} from '../src/db-readonly.js';

const PROTO_KEYS = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'];

test('dbFileOf / metaOf：原型键一律当未知（空串 / null）', () => {
  for (const k of PROTO_KEYS) {
    assert.equal(dbFileOf(k), '', `dbFileOf(${k}) 不该命中原型`);
    assert.equal(metaOf(k), null, `metaOf(${k}) 不该命中原型`);
  }
  assert.equal(dbFileOf('journal'), DB_FILES.journal);
  assert.equal(dbFileOf('graph'), DB_FILES.graph);
  assert.ok(metaOf('journal'));
});

function refused(fn) {
  try {
    fn();
  } catch (e) {
    assert.equal(e.code, 'DB_REFUSED', `应是 DB_REFUSED，实际 ${e.code}: ${e.message}`);
    assert.ok(!/slice is not a function|Cannot read properties/.test(e.message), `不许泄漏 TypeError：${e.message}`);
    return e.message;
  }
  assert.fail('应当抛 DB_REFUSED');
}

test('normalizeQuery：db 为原型键 → DB_REFUSED（不 500、不 TypeError）', () => {
  for (const k of PROTO_KEYS) {
    const msg = refused(() => normalizeQuery({ db: k }));
    assert.match(msg, /白名单/);
  }
});

test('normalizeQuery：合法 db 下 table 为原型键 → DB_REFUSED', () => {
  for (const k of PROTO_KEYS) {
    const msg = refused(() => normalizeQuery({ db: 'journal', table: k }));
    assert.match(msg, /白名单/);
    refused(() => normalizeQuery({ db: 'graph', table: k }));
  }
});

test('queryRows / countRows / exportRows：原型键在碰 db 之前就拒', () => {
  for (const k of PROTO_KEYS) {
    refused(() => queryRows(null, { db: k }));
    refused(() => countRows(null, { db: 'journal', table: k }));
    refused(() => exportRows(null, { db: 'graph', table: k }));
  }
});

test('listTables：原型键库给空清单不抛；合法库照旧', () => {
  const fakeDb = { prepare: () => { throw new Error('不该查库'); } };
  for (const k of PROTO_KEYS) assert.deepEqual(listTables(fakeDb, k), []);
  const okDb = { prepare: () => ({ get: () => ({ n: 3 }) }) };
  assert.deepEqual(listTables(okDb, 'journal').map((x) => x.name), ['journal']);
});

test('合法查询不变：默认 journal.journal / graph.entity 通过', () => {
  const j = normalizeQuery({});
  assert.equal(j.db, 'journal');
  assert.equal(j.table, 'journal');
  const g = normalizeQuery({ db: 'graph', table: 'entity' });
  assert.equal(g.db, 'graph');
  assert.equal(g.table, 'entity');
  const all = normalizeQuery({ db: 'journal', table: 'journal', limit: 9999 });
  assert.equal(all.limit, 200);
  assert.equal(ALLOWED_TABLES.journal[0], 'journal');
});
