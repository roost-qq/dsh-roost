/**
 * 批20 · 226（221 残余）：回滚后授权清理告警脱敏增强。
 *
 * 基线 `safeAuthWarnText` 只遮盘符/POSIX 路径；本组测试经真实
 * `applyPendingRollback` 注入 `sanitizeAuth` 抛错，断言 `warnings[0]` 与
 * `log.warn` 同时覆盖：盘符/UNC/POSIX 路径、URL userinfo 与敏感查询参数、
 * Authorization/Bearer、常见令牌前缀、JSON/键值敏感字段、普通文本不误遮、
 * 超长截断（warnings 单条 ≤200）。成功路径不带 warnings 由 b19 既有测试覆盖。
 *
 * 跑法：node --test test/b20-snapshot-warn-redact.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as snapMod from '../src/snapshot.js';

const {
  applyPendingRollback, createSnapshot, scheduleRollback,
} = snapMod;
/** 基线（0b845de）未导出 safeAuthWarnText；用命名空间取值让修前红树能跑出逐条失败。 */
const safeAuthWarnText = snapMod.safeAuthWarnText;

function temp(t) {
  const d = mkdtempSync(join(tmpdir(), 'roost-snap-redact-'));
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
async function rollbackWithError(t, message, now) {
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
  return { r, w: r.warnings[0], log: warns[0], data };
}

test('盘符路径（含用户名、多处）→ <路径>，用户名不进 warnings/日志', async (t) => {
  const { w, log } = await rollbackWithError(
    t,
    '写入失败：C:\\Users\\alice\\roost\\permissions.json 与 D:\\bots\\bob\\config.json 不可写',
    1700000101000,
  );
  assert.ok(!w.includes('alice') && !w.includes('bob'), `仍含用户名：${w}`);
  assert.ok(!w.includes('permissions.json') && !w.includes('config.json'), `仍含路径：${w}`);
  assert.equal((w.match(/<路径>/g) || []).length, 2, `两处路径都应替换：${w}`);
  assert.ok(log.includes('<路径>') && !log.includes('alice'), `日志脱敏失败：${log}`);
});

test('UNC 路径 \\\\fileserver\\share\\secret\\x.json → <路径>', async (t) => {
  const { w, log } = await rollbackWithError(
    t,
    '读取 \\\\fileserver\\share\\secret\\x.json 失败：EACCES',
    1700000102000,
  );
  assert.ok(!w.includes('fileserver') && !w.includes('share') && !w.includes('secret'), `仍含 UNC 路径：${w}`);
  assert.ok(!w.includes('x.json'), `仍含 UNC 文件名：${w}`);
  assert.ok(w.includes('<路径>'), `应替换为 <路径>：${w}`);
  assert.ok(w.includes('EACCES'), `普通错误码应保留：${w}`);
  assert.ok(!log.includes('fileserver'), `日志仍含 UNC 路径：${log}`);
});

test('POSIX 绝对路径 /home/alice/.roost/config.json → <路径>', async (t) => {
  const { w, log } = await rollbackWithError(
    t,
    'EACCES: permission denied, open /home/alice/.roost/config.json',
    1700000103000,
  );
  assert.ok(!w.includes('alice') && !w.includes('.roost'), `仍含 POSIX 路径：${w}`);
  assert.ok(w.includes('<路径>'), `应替换为 <路径>：${w}`);
  assert.ok(w.includes('EACCES: permission denied'), `普通错误文本应保留：${w}`);
  assert.ok(!log.includes('alice'), `日志仍含 POSIX 路径：${log}`);
});

test('URL userinfo 与敏感查询参数脱敏，host 保留', async (t) => {
  const { w, log } = await rollbackWithError(
    t,
    '请求失败 https://bot:s3cret@api.example.com/x?token=abc123&key=K999',
    1700000104000,
  );
  assert.ok(!w.includes('s3cret') && !w.includes('abc123') && !w.includes('K999'), `凭据泄漏：${w}`);
  assert.ok(w.includes('api.example.com'), `host 应保留便于排障：${w}`);
  assert.ok(w.includes('https://<凭据>@api.example.com'), `userinfo 应替换：${w}`);
  assert.ok(w.includes('token=***') && w.includes('key=***'), `查询参数值应脱敏：${w}`);
  assert.ok(!log.includes('s3cret') && !log.includes('abc123') && !log.includes('K999'), `日志泄漏：${log}`);
});

test('URL 查询敏感参数大小写不敏感（TOKEN/Access_Token/Password/SIG/Signature/Secret/Code）', async (t) => {
  const msg = 'GET https://api.example.com/cb?TOKEN=t1&Access_Token=t2&Password=p3&SIG=s4&Signature=s5&Secret=s6&Code=c7&safe=ok';
  const { w } = await rollbackWithError(t, msg, 1700000105000);
  for (const secret of ['t1', 't2', 'p3', 's4', 's5', 's6', 'c7']) {
    assert.ok(!w.includes(secret), `参数值 ${secret} 未脱敏：${w}`);
  }
  assert.ok(w.includes('safe=ok'), `非敏感参数应保留：${w}`);
  assert.equal((w.match(/=\*\*\*/g) || []).length, 7, `7 个敏感参数都应脱敏：${w}`);
});

test('Authorization: Bearer 与裸 Bearer → Bearer ***', async (t) => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const { w, log } = await rollbackWithError(
    t,
    `上游拒绝 Authorization: Bearer ${token}；重试裸 Bearer ${token} 仍失败`,
    1700000106000,
  );
  assert.ok(!w.includes(token) && !w.includes('eyJhbGciOiJIUzI1NiJ9'), `Bearer token 泄漏：${w}`);
  assert.equal((w.match(/Bearer \*\*\*/g) || []).length, 2, `两处 Bearer 都应脱敏：${w}`);
  assert.ok(!log.includes('eyJhbGciOiJIUzI1NiJ9'), `日志泄漏 Bearer：${log}`);
});

test('常见令牌前缀 sk-/ghp_/github_pat_/xoxb-/AKIA → ***', async (t) => {
  const tokens = [
    'sk-test_abcdefghijklmnop',
    'ghp_ABCDEFGHIJKLMNOPQRST',
    'github_pat_ABCDEFGHIJKLMNOPQRSTUV',
    'xoxb-1234567890-abcdefghij',
    'AKIAABCDEFGHIJKLMNOP',
  ];
  const { w, log } = await rollbackWithError(
    t,
    `凭据：${tokens.join(' 和 ')} 均无效`,
    1700000107000,
  );
  for (const tok of tokens) {
    assert.ok(!w.includes(tok), `令牌 ${tok} 未脱敏：${w}`);
    assert.ok(!w.includes(tok.slice(0, 8)), `令牌前缀 ${tok.slice(0, 8)} 残留：${w}`);
    assert.ok(!log.includes(tok), `日志仍含令牌 ${tok}：${log}`);
  }
  assert.ok(w.includes('***'), `应替换为 ***：${w}`);
});

test('JSON/键值片段敏感键的值 → ***，键名与普通字段保留', async (t) => {
  const { w, log } = await rollbackWithError(
    t,
    '配置片段 {"token":"tok_1234567890","msg":"x","password":"pw_987654","api_key":"ak_555","authorization":"Basic dXNlcjpwYXNz"} 解析失败',
    1700000108000,
  );
  for (const secret of ['tok_1234567890', 'pw_987654', 'ak_555', 'dXNlcjpwYXNz']) {
    assert.ok(!w.includes(secret), `JSON 值 ${secret} 未脱敏：${w}`);
  }
  assert.ok(w.includes('"token":"***"'), `token 键名应保留：${w}`);
  assert.ok(w.includes('"msg":"x"'), `普通字段应保留：${w}`);
  assert.ok(w.includes('"password":"***"'), `password 键名应保留：${w}`);
  assert.ok(w.includes('"api_key":"***"'), `api_key 键名应保留：${w}`);
  assert.ok(w.includes('"authorization":"***"'), `authorization 键名应保留：${w}`);
  assert.ok(!log.includes('tok_1234567890'), `日志仍含 JSON 令牌：${log}`);
});

test('普通可读错误文本不被误遮（ownerAliases 写回失败 / EACCES）', async (t) => {
  const { w, log } = await rollbackWithError(
    t,
    'ownerAliases 写回失败：EACCES: permission denied',
    1700000109000,
  );
  assert.ok(w.includes('ownerAliases 写回失败'), `普通文本被误遮：${w}`);
  assert.ok(w.includes('EACCES: permission denied'), `普通错误被误遮：${w}`);
  assert.ok(!w.includes('***') && !w.includes('<路径>'), `不应出现占位符：${w}`);
  assert.ok(log.includes('ownerAliases 写回失败'), `日志普通文本被误遮：${log}`);
});

test('超长消息截断到 ≤200 且保留省略号，空白被压缩', async (t) => {
  const longTail = 'y'.repeat(500);
  const { w } = await rollbackWithError(
    t,
    `第一行\n\t第二行   第三行 ${longTail}`,
    1700000110000,
  );
  assert.ok(w.length <= 200, `warnings 超长：${w.length}`);
  assert.ok(!w.includes(longTail), '超长尾部的长串不得原样出现');
  assert.ok(w.includes('...'), `超长应截断带省略号：${w}`);
  assert.ok(!/\s{2,}/.test(w), `空白应压缩为单空格：${JSON.stringify(w)}`);
});

test('safeAuthWarnText 规则表（直接导出核对）', () => {
  const cases = [
    ['C:\\Users\\alice\\secret\\config.json', '<路径>'],
    ['\\\\fileserver\\share\\secret\\x.json', '<路径>'],
    ['/home/alice/.roost/config.json', '<路径>'],
    ['https://bot:s3cret@api.example.com/x?token=abc123&key=K999', 'https://<凭据>@api.example.com/x?token=***&key=***'],
    ['Authorization: Bearer eyJabc.def.ghi', 'Authorization: Bearer ***'],
    ['Bearer eyJabc.def.ghi', 'Bearer ***'],
    ['sk-test_abcdefghijklmnop', '***'],
    ['ghp_ABCDEFGHIJKLMNOPQRST', '***'],
    ['github_pat_ABCDEFGHIJKLMNOPQRSTUV', '***'],
    ['xoxb-1234567890-abcdefghij', '***'],
    ['AKIAABCDEFGHIJKLMNOP', '***'],
    ['{"token":"tok_1234567890","msg":"x"}', '{"token":"***","msg":"x"}'],
    ['ownerAliases 写回失败', 'ownerAliases 写回失败'],
    ['EACCES: permission denied', 'EACCES: permission denied'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(safeAuthWarnText(new Error(input)), expected, `规则不符：${input}`);
  }
});
