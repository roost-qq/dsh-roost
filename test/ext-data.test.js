/**
 * 扩展专属数据目录（`ext.data.path` / `read` / `write`）。
 *
 * 这三条端点的边界只有一句话：**只能碰自己那一格**
 * （`<dataDir>/extension-data/<extId>/`）。所以用例集中在越界与限额上，
 * 而不是「能不能写成功」——那个反而最容易。
 *
 * 为什么这件事重要：MCP 子进程的 cwd 是**安装目录**，市场更新会整目录替换；
 * 把用户文档写进去等于等着丢。给它一个自己的目录，是这类扩展能不能
 * 长期用的前提。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createExtApiHooks } from '../src/ext-api-hooks.js';

/** 最小依赖：这三条端点只用到 dataDirOf 与 client.extId */
function makeHooks(dataDir) {
  return createExtApiHooks({
    dataDirOf: () => dataDir,
    log: () => {},
  });
}

function tmp() {
  return mkdtempSync(join(tmpdir(), 'dsh-extdata-'));
}
const cleanup = (d) => { try { rmSync(d, { recursive: true, force: true }); } catch { /* EBUSY */ } };

const CLIENT = { extId: 'kb' };

test('path：返回自己那一格 + depsDir，并建好目录', async () => {
  const base = tmp();
  try {
    const r = await makeHooks(base)['ext.data.path']({ client: CLIENT });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.id, 'kb');
    assert.equal(r.body.dir, join(base, 'extension-data', 'kb'));
    assert.equal(r.body.depsDir, join(base, 'deps'));
    assert.ok(existsSync(r.body.dir), '目录应该被建出来');
  } finally { cleanup(base); }
});

test('path：没有绑扩展的令牌一律拒', async () => {
  const base = tmp();
  try {
    const r = await makeHooks(base)['ext.data.path']({ client: {} });
    assert.equal(r.status, 403);
    assert.equal(r.body.ok, false);
  } finally { cleanup(base); }
});

test('path：不同扩展拿到不同目录（不能串格）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const a = await hooks['ext.data.path']({ client: { extId: 'kb' } });
    const b = await hooks['ext.data.path']({ client: { extId: 'bili' } });
    assert.notEqual(a.body.dir, b.body.dir);
    assert.ok(a.body.dir.endsWith(join('extension-data', 'kb')));
    assert.ok(b.body.dir.endsWith(join('extension-data', 'bili')));
  } finally { cleanup(base); }
});

test('write → read：写进去能读回来', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const w = await hooks['ext.data.write']({
      client: CLIENT, body: { path: 'docs/a.md', text: '# 退款流程\n内容' },
    });
    assert.equal(w.status, 200);
    assert.equal(w.body.path, 'docs/a.md');
    assert.ok(existsSync(join(base, 'extension-data', 'kb', 'docs', 'a.md')), '子目录应自动创建');

    const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: 'docs/a.md' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.text, '# 退款流程\n内容');
    assert.equal(r.body.truncated, false);
  } finally { cleanup(base); }
});

test('write：base64 写二进制（sqlite / 向量表用这条路）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252]);
    const w = await hooks['ext.data.write']({
      client: CLIENT, body: { path: 'vectors.sqlite', base64: bytes.toString('base64') },
    });
    assert.equal(w.status, 200);
    const back = readFileSync(join(base, 'extension-data', 'kb', 'vectors.sqlite'));
    assert.deepEqual([...back], [...bytes]);
  } finally { cleanup(base); }
});

test('write：后缀不在白名单一律拒（数据目录不该出现可执行文件）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    for (const p of ['run.js', 'x.mjs', 'evil.exe', 'a.dll', 'b.bat', 'noext']) {
      const r = await hooks['ext.data.write']({ client: CLIENT, body: { path: p, text: 'x' } });
      assert.equal(r.status, 400, `${p} 应该被拒`);
    }
  } finally { cleanup(base); }
});

test('write：路径穿越一律拒', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const cases = ['../escape.json', '../../x.json', 'a/../../b.json', '/etc/passwd', 'C:/Windows/x.json', 'x\0.json'];
    for (const p of cases) {
      const r = await hooks['ext.data.write']({ client: CLIENT, body: { path: p, text: 'x' } });
      assert.equal(r.status, 400, `${p} 应该被拒`);
    }
    assert.equal(existsSync(join(base, 'escape.json')), false, '不能真的写出去');
  } finally { cleanup(base); }
});

test('read：路径穿越一律拒', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    mkdirSync(join(base, 'secrets'), { recursive: true });
    writeFileSync(join(base, 'secrets', 'kb.json'), '{"token":"xxx"}');
    const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: '../secrets/kb.json' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.text, undefined, '绝不能把内容带出来');
  } finally { cleanup(base); }
});

test('read：文件不存在回 404', async () => {
  const base = tmp();
  try {
    const r = await makeHooks(base)['ext.data.read']({ client: CLIENT, body: { path: 'nope.json' } });
    assert.equal(r.status, 404);
  } finally { cleanup(base); }
});

test('read：超过 512KB 截断并标记（文件由扩展自己 fs 写出来的场景）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    /** 走 write 端点写不进去（它自己也有 512KB 上限），所以直接落盘模拟「扩展自己 fs 写的」 */
    const dir = join(base, 'extension-data', 'kb');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'big.txt'), 'a'.repeat(600 * 1024));

    const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: 'big.txt' } });
    assert.equal(r.status, 200);
    assert.equal(r.body.truncated, true);
    assert.equal(r.body.text.length, 512 * 1024);
    /** `bytes` 是「这次真读到多少」；文件原始大小单独报在 sizeAtStat */
    assert.equal(r.body.bytes, 512 * 1024);
    assert.equal(r.body.sizeAtStat, 600 * 1024);
  } finally { cleanup(base); }
});

test('write：超过 512KB 拒（和 HTTP body 上限对齐，不写 8MB 那种假承诺）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const r = await hooks['ext.data.write']({
      client: CLIENT, body: { path: 'huge.txt', text: 'a'.repeat(512 * 1024 + 1) },
    });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /512KB/);
  } finally { cleanup(base); }
});

test('write：缺 text / base64 报错', async () => {
  const base = tmp();
  try {
    const r = await makeHooks(base)['ext.data.write']({ client: CLIENT, body: { path: 'a.json' } });
    assert.equal(r.status, 400);
    assert.match(r.body.message, /text|base64/);
  } finally { cleanup(base); }
});

test('write：原子替换——写一半失败不会留下半个文件', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    await hooks['ext.data.write']({ client: CLIENT, body: { path: 'a.json', text: '{"v":1}' } });
    await hooks['ext.data.write']({ client: CLIENT, body: { path: 'a.json', text: '{"v":2}' } });
    const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: 'a.json' } });
    assert.equal(r.body.text, '{"v":2}', '覆盖后应该是完整的新内容');
    assert.equal(existsSync(join(base, 'extension-data', 'kb', 'a.json.tmp')), false, '不能留 tmp');
  } finally { cleanup(base); }
});

test('read / write：没有绑扩展的令牌一律拒', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const r1 = await hooks['ext.data.read']({ client: {}, body: { path: 'a.json' } });
    const r2 = await hooks['ext.data.write']({ client: {}, body: { path: 'a.json', text: 'x' } });
    assert.equal(r1.status, 403);
    assert.equal(r2.status, 403);
  } finally { cleanup(base); }
});

test('dataDir 不可用时回 500，而不是静默写到当前目录', async () => {
  const hooks = makeHooks('');
  const r = await hooks['ext.data.path']({ client: CLIENT });
  assert.equal(r.status, 500);
});

/* ───────────────────────── 对抗测试回归（2026-12-04）───────────────────────── */

test('P0 回归：\\?\ 与 UNC 前缀一律拒', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const bad = [
      '\\\\?\\C:\\Windows\\win.ini',
      '\\\\?\\C:\\x.json',
      '\\\\?\\UNC\\server\\share\\x.json',
      '\\\\server\\share\\x.json',
      '\\\\.\\C:\\x.json',
      '//server/share/x.json',
    ];
    for (const p of bad) {
      const w = await hooks['ext.data.write']({ client: CLIENT, body: { path: p, text: 'x' } });
      assert.equal(w.status, 400, `write ${p} 应该被拒`);
      const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: p } });
      assert.equal(r.status, 400, `read ${p} 应该被拒`);
      assert.equal(r.body.text, undefined, `${p} 绝不能带出内容`);
    }
  } finally { cleanup(base); }
});

test('P0 回归：目录 junction 指向外部一律拒（mklink /J 不需要管理员权限）', async (t) => {
  const base = tmp();
  const outside = tmp();
  const link = join(base, 'extension-data', 'kb', 'up');
  let made = false;
  try {
    mkdirSync(join(base, 'extension-data', 'kb'), { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'JUNCTION-SECRET');
    try {
      if (process.platform === 'win32') {
        execFileSync('cmd', ['/c', 'mklink', '/J', link, outside], { stdio: 'ignore' });
      } else {
        symlinkSync(outside, link, 'dir');
      }
      made = true;
    } catch { made = false; }

    if (!made) { t.skip('本机建不了 junction / symlink（Windows 需要开发者模式或 mklink 权限）'); return; }

    const hooks = makeHooks(base);
    const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: 'up/secret.txt' } });
    assert.equal(r.status, 400, '不能顺着 junction 读出去');
    assert.equal(r.body.text, undefined);

    const w = await hooks['ext.data.write']({ client: CLIENT, body: { path: 'up/secret.txt', text: 'OVERWRITE' } });
    assert.equal(w.status, 400, '不能顺着 junction 写出去');
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'JUNCTION-SECRET', '外部文件不能被改');
  } finally {
    /** 删 junction 必须用 rmdir：rmSync recursive 会顺着链接删掉外部目录里的东西 */
    try {
      if (process.platform === 'win32') execFileSync('cmd', ['/c', 'rmdir', link], { stdio: 'ignore' });
      else rmSync(link, { force: true });
    } catch { /* 没建成就没有可删的 */ }
    cleanup(base); cleanup(outside);
  }
});

test('P2 回归：非法 base64 不静默写垃圾（但 base64url 要放行）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    /** 真非法：含 `!`、四个 `=`、长度 %4==1 */
    for (const b of ['!!!not-base64!!!', '====', 'A', 'AA=A']) {
      const r = await hooks['ext.data.write']({ client: CLIENT, body: { path: 'x.bin', base64: b } });
      assert.equal(r.status, 400, `base64「${b}」应该被拒`);
    }
    assert.equal(existsSync(join(base, 'extension-data', 'kb', 'x.bin')), false);

    /** base64url（无填充、带 -_）是 Node 生态的常规输出，必须放行 */
    const url = Buffer.from('hello?~>').toString('base64url');
    const ok = await hooks['ext.data.write']({ client: CLIENT, body: { path: 'y.bin', base64: url } });
    assert.equal(ok.status, 200, `base64url「${url}」应该放行`);
    assert.equal(readFileSync(join(base, 'extension-data', 'kb', 'y.bin'), 'utf8'), 'hello?~>');
  } finally { cleanup(base); }
});

test('P0 回归：数据目录本身被换成 junction 时也要拒（锚点必须是 extension-data 的真实路径）', async (t) => {
  /**
   * 上一轮只防住了「数据目录**里面**的 junction」，把
   * `extension-data/kb` 整个换成指向外部的 junction 仍然全通。
   * 根因：锚点取的是 `realpath(<dataDir>/extension-data/kb)` 自己，
   * 于是「外部」被定义成了「内部」，检查恒真。
   */
  const base = tmp();
  const outside = tmp();
  const kbDir = join(base, 'extension-data', 'kb');
  let made = false;
  try {
    mkdirSync(join(base, 'extension-data'), { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'ORIGINAL');
    try {
      if (process.platform === 'win32') {
        execFileSync('cmd', ['/c', 'mklink', '/J', kbDir, outside], { stdio: 'ignore' });
      } else {
        symlinkSync(outside, kbDir, 'dir');
      }
      made = true;
    } catch { made = false; }

    if (!made) { t.skip('本机建不了 junction / symlink'); return; }

    const hooks = makeHooks(base);
    const r = await hooks['ext.data.read']({ client: CLIENT, body: { path: 'secret.txt' } });
    assert.equal(r.status, 400, '根目录是链接时不能读出去');
    assert.equal(r.body.text, undefined);

    const w = await hooks['ext.data.write']({ client: CLIENT, body: { path: 'secret.txt', text: 'PWNED' } });
    assert.equal(w.status, 400, '根目录是链接时不能写出去');
    assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'ORIGINAL');
  } finally {
    try {
      if (process.platform === 'win32') execFileSync('cmd', ['/c', 'rmdir', kbDir], { stdio: 'ignore' });
      else rmSync(kbDir, { force: true });
    } catch { /* 没建成就没有可删的 */ }
    cleanup(base); cleanup(outside);
  }
});

test('P2 回归：extId 不合法时直接拒（它是拼路径的输入）', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const bad = await hooks['ext.data.path']({ client: { extId: '..\\..\\evil' } });
    assert.notEqual(bad.status, 200, '非法 extId 不能拿到目录');
    assert.equal(bad.body.dir, undefined);
  } finally { cleanup(base); }
});

test('P2 回归：以 .. 开头的合法文件名不该被误伤', async () => {
  const base = tmp();
  try {
    const hooks = makeHooks(base);
    const w = await hooks['ext.data.write']({ client: CLIENT, body: { path: '..hidden.json', text: '{}' } });
    assert.equal(w.status, 200, '.hidden 是合法名字，只有真正的 .. 才是穿越');
  } finally { cleanup(base); }
});
