/**
 * 批23（237 · B-04）：`safeAuthWarnText` 告警脱敏漏网补齐。
 *
 * 基线（3db1c1f）缺口：
 *   · 裸 `tok=` / `auth=` / `passwd=` / `pwd=` / `credential=` / `key=` 不遮；
 *   · 引号内带空格的值只遮第一段（`"token":"abc def ghi"` → `"token":"*** def ghi"`）；
 *   · `~/.ssh/id_rsa` 等 `~/` 路径不遮；
 *   · `C://Users//alice//x.json` 双斜杠盘符不遮。
 *
 * 本组经真实 `applyPendingRollback` 注入 `sanitizeAuth` 抛错核对 warnings[0]/log.warn，
 * 并直接导出 `safeAuthWarnText` 核对规则表；≤160 截断与告警 ≤200 保持不变。
 * 跑法：node --test test/b23-snapshot-auth-warn-leaks.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as snapMod from '../src/snapshot.js';

const {
  applyPendingRollback, createSnapshot, scheduleRollback, safeAuthWarnText,
} = snapMod;

function temp(t) {
  const d = mkdtempSync(join(tmpdir(), 'roost-snap-b23-'));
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

/** 真实回滚注入 sanitizeAuth 抛错，返回 warnings[0] 与 warn 日志。 */
async function rollbackWithError(t, message, now = 1700000300000) {
  const { data } = await prepare(t, { 'a.txt': 'SNAP-A' });
  const warns = [];
  const r = applyPendingRollback({
    root: data,
    now,
    sanitizeAuth: () => { throw new Error(message); },
    log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(r.applied, true, '授权清理失败不得阻断回滚');
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 1, `warnings 应有 1 条：${JSON.stringify(r.warnings)}`);
  assert.equal(warns.length, 1, '应记一条 warn 日志');
  assert.match(warns[0], /^\[roost\] .*授权清理失败/);
  assert.ok(r.warnings[0].length <= 200, `warnings 单条超长：${r.warnings[0].length}`);
  assert.ok(warns[0].length <= 200, `日志行超长：${warns[0].length}`);
  return { r, w: r.warnings[0], log: warns[0], data };
}

test('237 裸键名 tok/auth/key/passwd/pwd/credential(s) 均遮为 ***，键名保留', () => {
  const direct = safeAuthWarnText(new Error('boom tok=SUPERSECRET tail'));
  assert.equal(direct, 'boom tok=*** tail');
  assert.ok(!direct.includes('SUPERSECRET'));

  const keys = ['tok', 'auth', 'key', 'passwd', 'pwd', 'credential', 'credentials'];
  const msg = keys.map((k, i) => `${k}=SECRET_${i}_XYZ`).join(' ');
  const out = safeAuthWarnText(new Error(msg));
  for (const k of keys) assert.ok(out.includes(`${k}=***`), `键 ${k} 应保留且值脱敏：${out}`);
  for (let i = 0; i < keys.length; i += 1) {
    assert.ok(!out.includes(`SECRET_${i}_XYZ`), `第 ${i} 个密钥值泄漏：${out}`);
  }
});

test('237 tok=SUPERSECRET 经真实回滚 warnings[0] 与 log.warn 不泄漏（补 b19 漏断言）', async (t) => {
  const { w, log } = await rollbackWithError(t, 'EACCES: boom tok=SUPERSECRET tail');
  assert.ok(!w.includes('SUPERSECRET'), `warnings 泄漏 tok 值：${w}`);
  assert.ok(!log.includes('SUPERSECRET'), `日志泄漏 tok 值：${log}`);
  assert.ok(w.includes('tok=***'), `应遮为 tok=***：${w}`);
  assert.ok(w.includes('EACCES'), '普通错误码应保留');
});

test('237 引号内带空格值整体遮罩（双引号/单引号），保留键名、引号与普通字段', () => {
  const j1 = safeAuthWarnText(new Error('{"token":"abc def ghi"}'));
  assert.equal(j1, '{"token":"***"}');
  const j2 = safeAuthWarnText(new Error('{"token":"abc def ghi","msg":"ok"}'));
  assert.equal(j2, '{"token":"***","msg":"ok"}');
  const j3 = safeAuthWarnText(new Error('{"password":"my secret pass","api_key":"key with space"}'));
  assert.ok(!j3.includes('my secret pass') && !j3.includes('key with space'), `带空格值未整体遮罩：${j3}`);
  assert.ok(j3.includes('"password":"***"') && j3.includes('"api_key":"***"'), `键名/引号应保留：${j3}`);
  const s1 = safeAuthWarnText(new Error("token='a b c' tail"));
  assert.equal(s1, "token='***' tail");
  const s2 = safeAuthWarnText(new Error('{"tok":"x y z","msg":"keep"}'));
  assert.equal(s2, '{"tok":"***","msg":"keep"}');
});

test('237 ~/ 家目录路径脱敏；a~b 与 URL 中的 ~ 不误伤', () => {
  const a = safeAuthWarnText(new Error('open ~/.ssh/id_rsa failed'));
  assert.equal(a, 'open <路径> failed');
  assert.ok(!a.includes('id_rsa') && !a.includes('.ssh'), `家目录路径泄漏：${a}`);
  const b = safeAuthWarnText(new Error('~/.ssh/config'));
  assert.equal(b, '<路径>');
  const c = safeAuthWarnText(new Error('cp ~/foo /tmp/bar'));
  assert.equal(c, 'cp <路径> <路径>');
  assert.ok(!c.includes('foo') && !c.includes('/tmp/bar'), `路径泄漏：${c}`);
  const plain = safeAuthWarnText(new Error('a~b is fine'));
  assert.equal(plain, 'a~b is fine');
  const url = safeAuthWarnText(new Error('see https://example.com/~user/x'));
  assert.ok(url.includes('https://example.com/~user/x'), `URL 中 ~ 不应被误遮：${url}`);
});

test('237 C:// 双斜杠盘符路径脱敏；单斜杠/反斜杠仍遮；https:// 不误吞', () => {
  const a = safeAuthWarnText(new Error('path C://Users//alice//x.json'));
  assert.equal(a, 'path <路径>');
  assert.ok(!a.includes('alice') && !a.includes('x.json'), `双斜杠盘符路径泄漏：${a}`);
  const b = safeAuthWarnText(new Error('D://data//b.txt'));
  assert.equal(b, '<路径>');
  const c = safeAuthWarnText(new Error('C:\\Users\\alice\\x.json'));
  assert.equal(c, '<路径>');
  const d = safeAuthWarnText(new Error('C:/Users/alice/x.json'));
  assert.equal(d, '<路径>');
  const url = safeAuthWarnText(new Error('see https://example.com/a/b'));
  assert.equal(url, 'see https://example.com/a/b');
});

test('237 普通文本不误伤：keyboard / score=100 / monkey=1 / author / tokenizer', () => {
  const a = safeAuthWarnText(new Error('keyboard open /home/u/x'));
  assert.equal(a, 'keyboard open <路径>');
  assert.ok(a.includes('keyboard'), `keyboard 不应被遮：${a}`);
  assert.equal(safeAuthWarnText(new Error('score=100 total=200')), 'score=100 total=200');
  assert.equal(safeAuthWarnText(new Error('monkey=1 keyboard=2')), 'monkey=1 keyboard=2');
  assert.equal(safeAuthWarnText(new Error('author 写回失败')), 'author 写回失败');
  assert.equal(safeAuthWarnText(new Error('tokenizer=abc')), 'tokenizer=abc');
  assert.equal(safeAuthWarnText(new Error('{"token":"***"}')), '{"token":"***"}');
});

test('237 URL 查询/凭据脱敏不回归（新增键名规则不破坏 host 保留）', () => {
  const r = safeAuthWarnText(new Error('https://bot:s3cret@api.example.com/x?token=abc123&key=K999'));
  assert.equal(r, 'https://<凭据>@api.example.com/x?token=***&key=***');
  const r2 = safeAuthWarnText(new Error('GET https://api.example.com/cb?TOKEN=t1&Password=p3&safe=ok'));
  assert.ok(!r2.includes('t1') && !r2.includes('p3'), `URL 参数泄漏：${r2}`);
  assert.ok(r2.includes('safe=ok'), `普通参数应保留：${r2}`);
});

test('237 多键同串全部脱敏（含 secret/password/token/api_key），计数不串位', () => {
  const keys = ['tok', 'auth', 'passwd', 'pwd', 'credential', 'credentials', 'key', 'secret', 'password', 'token', 'api_key'];
  const msg = keys.map((k, i) => `${k}=V${i}SECRET`).join(' ');
  const out = safeAuthWarnText(new Error(msg));
  for (let i = 0; i < keys.length; i += 1) {
    assert.ok(!out.includes(`V${i}SECRET`), `第 ${i} 个值泄漏：${out}`);
  }
  assert.equal((out.match(/=\*\*\*/g) || []).length, keys.length, `应遮 ${keys.length} 处：${out}`);
  for (const k of keys) assert.ok(out.includes(`${k}=***`), `键名 ${k} 应保留：${out}`);
});

test('237 大小写/冒号/等号/带空格引号键写法均遮', () => {
  assert.equal(safeAuthWarnText(new Error('TOKEN: "abc def"')), 'TOKEN: "***"');
  assert.equal(safeAuthWarnText(new Error("'PASSWORD' = 'x y z'")), "'PASSWORD' = '***'");
  assert.equal(safeAuthWarnText(new Error('Auth=SECRETVAL')), 'Auth=***');
  assert.equal(safeAuthWarnText(new Error('tok: "a b"')), 'tok: "***"');
});

test('237 真实回滚：新规则脱敏生效且 warnings[0]/log.warn 仍 ≤200、超长带 ...', async (t) => {
  const msg = `boom tok=SEC1 "token":"abc def ghi" ~/.ssh/id_rsa C://Users//alice//x.json ${'z'.repeat(400)}`;
  const { w, log } = await rollbackWithError(t, msg);
  assert.ok(w.length <= 200, `warnings 超长：${w.length}`);
  assert.ok(log.length <= 200, `日志行超长：${log.length}`);
  assert.ok(w.includes('...'), `warnings 超长应带省略号：${w}`);
  assert.ok(log.includes('...') && log.endsWith('...'), `日志行超长应截断带省略号：${log}`);
  assert.ok(log.startsWith('[roost] '), `日志缺前缀：${log}`);
  for (const secret of ['SEC1', 'abc', 'def', 'ghi', 'alice', 'id_rsa', 'x.json']) {
    assert.ok(!w.includes(secret), `warnings 泄漏 ${secret}：${w}`);
    assert.ok(!log.includes(secret), `日志泄漏 ${secret}：${log}`);
  }
  assert.ok(w.includes('tok=***') && w.includes('"token":"***"'), `新规则占位丢失：${w}`);
  assert.ok(w.includes('<路径>'), `路径占位丢失：${w}`);
  assert.ok(!w.includes('z'.repeat(200)), '超长尾部不应原样出现');
});
