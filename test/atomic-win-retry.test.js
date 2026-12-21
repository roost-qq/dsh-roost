// 218 · Windows 原子写重试（retryFileBusy / writeFileAtomic）与状态落盘收口回归。
//
// 覆盖：win32 下 EBUSY/EPERM/EACCES 的 5→10→20→40→80ms 退避、非 win32 与
// 非占用错误码不重试、6 次后原样抛出；独占 `wx` tmp、失败清 tmp 且不动原目标、
// 重命名走重试；写路径收口的源码契约（不再裸 `tmp + renameSync`）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { retryFileBusy, writeFileAtomic, writeJsonAtomic } from '../src/atomic.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(HERE, '..');
const ATOMIC = join(ROOT, 'src', 'atomic.js');

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'roost-atomic-retry-'));
}

/** 构造可注入的最小 fs：真实 node:fs 打底，按需覆盖个别方法 */
function fsWith(overrides = {}) {
  return {
    mkdirSync: (...a) => fs.mkdirSync(...a),
    statSync: (...a) => fs.statSync(...a),
    openSync: (...a) => fs.openSync(...a),
    writeFileSync: (...a) => fs.writeFileSync(...a),
    closeSync: (...a) => fs.closeSync(...a),
    chmodSync: (...a) => fs.chmodSync(...a),
    renameSync: (...a) => fs.renameSync(...a),
    unlinkSync: (...a) => fs.unlinkSync(...a),
    ...overrides,
  };
}

const busyOf = (code) => Object.assign(new Error(`${code}: busy`), { code });

test('R1 retryFileBusy：win32 下 EBUSY / EPERM / EACCES 重试后成功（第 3 次成功，调用 3 次）', () => {
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    let calls = 0;
    const sleeps = [];
    const got = retryFileBusy(() => {
      calls += 1;
      if (calls <= 2) throw busyOf(code);
      return `${code}:ok`;
    }, { platform: 'win32', sleep: (ms) => sleeps.push(ms) });
    assert.equal(got, `${code}:ok`);
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [5, 10]);
  }
});

test('R2 retryFileBusy：延迟序列严格为 5→10→20→40→80ms（共 5 次等待）', () => {
  const sleeps = [];
  let calls = 0;
  assert.throws(
    () => retryFileBusy(() => {
      calls += 1;
      throw busyOf('EBUSY');
    }, { platform: 'win32', sleep: (ms) => sleeps.push(ms) }),
    /EBUSY: busy/,
  );
  assert.deepEqual(sleeps, [5, 10, 20, 40, 80]);
  assert.equal(calls, 6);
});

test('R3 retryFileBusy：非 win32 不重试，首次失败即原样抛出', () => {
  let calls = 0;
  const sleeps = [];
  const boom = busyOf('EBUSY');
  assert.throws(
    () => retryFileBusy(() => {
      calls += 1;
      throw boom;
    }, { platform: 'linux', sleep: (ms) => sleeps.push(ms) }),
    (e) => e === boom,
  );
  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
});

test('R4 retryFileBusy：非占用错误码（如 ENOENT）不重试', () => {
  for (const code of ['ENOENT', 'ENOSPC', 'EISDIR', undefined]) {
    let calls = 0;
    const sleeps = [];
    const boom = code ? Object.assign(new Error(code), { code }) : new Error('no code');
    assert.throws(
      () => retryFileBusy(() => {
        calls += 1;
        throw boom;
      }, { platform: 'win32', sleep: (ms) => sleeps.push(ms) }),
      (e) => e === boom,
    );
    assert.equal(calls, 1, `${String(code)} 不该重试`);
    assert.deepEqual(sleeps, []);
  }
});

test('R5 retryFileBusy：连续占用超过 80ms 后原样抛出最后错误（共 6 次尝试）', () => {
  const errors = [];
  const sleeps = [];
  let last;
  assert.throws(
    () => retryFileBusy(() => {
      last = busyOf('EPERM');
      errors.push(last);
      throw last;
    }, { platform: 'win32', sleep: (ms) => sleeps.push(ms) }),
    (e) => e === last && e.code === 'EPERM',
  );
  assert.equal(errors.length, 6);
  assert.deepEqual(sleeps, [5, 10, 20, 40, 80]);
});

test('R6 writeFileAtomic：正常写内容逐字节一致、无残留 tmp、POSIX 模式保留', () => {
  const dir = tmpDir();
  const f = join(dir, 'normal.json');
  writeFileAtomic(f, '{"a":1}\n');
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}\n');
  assert.deepEqual(readdirSync(dir), ['normal.json'], '不留 tmp');
  // 覆盖写保留已有 0600（POSIX 上真实可验证；Windows 忽略 mode 不报错）
  const sec = join(dir, 'secret.json');
  writeFileAtomic(sec, 's1', { mode: 0o600 });
  writeFileAtomic(sec, 's2');
  assert.equal(readFileSync(sec, 'utf8'), 's2');
  if (process.platform !== 'win32') {
    assert.equal(statSync(sec).mode & 0o777, 0o600, '继承目标文件既有权限');
  }
  assert.deepEqual(readdirSync(dir).sort(), ['normal.json', 'secret.json']);
});

test('R7 writeFileAtomic：重命名持续 EBUSY → 6 次尝试后抛原错，清掉自己的 tmp 且不动原目标', () => {
  const dir = tmpDir();
  const f = join(dir, 'target.json');
  writeFileSync(f, 'OLD', 'utf8');
  const sleeps = [];
  const tmpPaths = [];
  let renameCalls = 0;
  const impl = fsWith({
    openSync: (p, flag, mode) => {
      tmpPaths.push(p);
      return fs.openSync(p, flag, mode);
    },
    renameSync: () => {
      renameCalls += 1;
      throw busyOf('EBUSY');
    },
  });
  assert.throws(
    () => writeFileAtomic(f, 'NEW', { fsImpl: impl, platform: 'win32', sleep: (ms) => sleeps.push(ms) }),
    (e) => e?.code === 'EBUSY',
  );
  assert.equal(renameCalls, 6, '初始 1 次 + 重试 5 次');
  assert.deepEqual(sleeps, [5, 10, 20, 40, 80]);
  assert.equal(readFileSync(f, 'utf8'), 'OLD', '失败不得动原目标');
  assert.deepEqual(readdirSync(dir), ['target.json'], '失败后不留自己的 tmp');
  assert.equal(tmpPaths.length, 1);
  assert.equal(existsSync(tmpPaths[0]), false);
});

test('R8 writeFileAtomic：tmp 用 wx 独占创建；EEXIST 时不覆盖也不清别人的 tmp、不重试', () => {
  const dir = tmpDir();
  const f = join(dir, 'exclusive.json');
  writeFileSync(f, 'OLD', 'utf8');
  let sawFlag = '';
  let sawMode = -1;
  let unlinkCalls = 0;
  let renameCalls = 0;
  const impl = fsWith({
    openSync: (p, flag, mode) => {
      sawFlag = flag;
      sawMode = mode;
      return fs.openSync(p, flag, mode);
    },
  });
  writeFileAtomic(f, 'NEW', { fsImpl: impl, mode: 0o600, platform: 'win32', sleep: () => {} });
  assert.equal(sawFlag, 'wx', '临时文件必须独占创建');
  assert.equal(sawMode, 0o600, '显式 mode 要传给 openSync');
  assert.equal(readFileSync(f, 'utf8'), 'NEW');

  const impl2 = fsWith({
    openSync: () => { throw busyOf('EEXIST'); },
    unlinkSync: () => { unlinkCalls += 1; },
    renameSync: () => { renameCalls += 1; },
  });
  const sleeps = [];
  assert.throws(
    () => writeFileAtomic(f, 'X', { fsImpl: impl2, platform: 'win32', sleep: (ms) => sleeps.push(ms) }),
    (e) => e?.code === 'EEXIST',
  );
  assert.equal(unlinkCalls, 0, '撞名时 tmp 不属于自己，绝不能删');
  assert.equal(renameCalls, 0);
  assert.deepEqual(sleeps, [], 'EEXIST 不是占用错误，不重试');
  assert.equal(readFileSync(f, 'utf8'), 'NEW', '原目标不动');
});

test('R9 writeFileAtomic：重命名瞬时 EBUSY 经重试成功（集成 retryFileBusy 延迟序列）', () => {
  const dir = tmpDir();
  const f = join(dir, 'retry.json');
  writeFileSync(f, 'OLD', 'utf8');
  let renameCalls = 0;
  const sleeps = [];
  const impl = fsWith({
    renameSync: (from, to) => {
      renameCalls += 1;
      if (renameCalls <= 2) throw busyOf('EBUSY');
      return fs.renameSync(from, to);
    },
  });
  writeFileAtomic(f, 'NEW', { fsImpl: impl, platform: 'win32', sleep: (ms) => sleeps.push(ms) });
  assert.equal(renameCalls, 3);
  assert.deepEqual(sleeps, [5, 10]);
  assert.equal(readFileSync(f, 'utf8'), 'NEW');
  assert.deepEqual(readdirSync(dir), ['retry.json']);
});

test('R10 writeJsonAtomic：不可序列化值仍抛 TypeError，目标不动且无 tmp', () => {
  const dir = tmpDir();
  const f = join(dir, 'bad.json');
  writeFileSync(f, '{"old":1}', 'utf8');
  for (const bad of [undefined, () => {}, Symbol('x')]) {
    assert.throws(() => writeJsonAtomic(f, bad), TypeError);
  }
  assert.equal(readFileSync(f, 'utf8'), '{"old":1}');
  assert.deepEqual(readdirSync(dir), ['bad.json']);
});

test('R11 并发两个写入者：落盘永远是某一次完整写入、互不覆盖、无残留 tmp', async () => {
  const dir = tmpDir();
  const f = join(dir, 'race.json');
  const script = `
    import { writeFileAtomic } from ${JSON.stringify(`file://${ATOMIC.replace(/\\/g, '/')}`)};
    const file = process.env.RACE_FILE;
    const tag = process.env.RACE_TAG;
    const TARGET = 12;
    const MAX_ATTEMPTS = TARGET * 6;
    let n = 0;
    let attempts = 0;
    while (n < TARGET && attempts < MAX_ATTEMPTS) {
      attempts++;
      try {
        writeFileAtomic(file, tag + '#' + n++ + '#' + 'x'.repeat(32768));
      } catch {}
    }
    console.log(JSON.stringify({ tag, n, attempts }));
  `;
  const run = (tag) => new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RACE_FILE: f, RACE_TAG: tag },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
  const results = await Promise.all(['w1', 'w2'].map(run));
  for (const r of results) {
    assert.equal(r.code, 0, `子进程异常退出：${r.err.slice(0, 300)}`);
    const stat = JSON.parse(r.out.trim().split('\n').pop());
    assert.equal(stat.n, 12, `写者 ${stat.tag} 只写了 ${stat.n}/12 次（尝试 ${stat.attempts} 次）`);
  }
  const got = readFileSync(f, 'utf8');
  assert.match(got, /^w[12]#\d+#x{32768}$/, '落盘内容必须是某一次完整写入');
  assert.deepEqual(readdirSync(dir), ['race.json'], '并发后不留 tmp');
});

test('R12 写路径收口源码契约：上述状态落盘不再裸 tmp + renameSync', () => {
  const mustUseFileAtomic = [
    'ext-config.ts', 'ext-api-hooks.ts', 'delivery.ts', 'sessions.ts', 'ext-memory-store.ts',
    'outbound-policy.ts', 'outbound-purpose-policy.ts', 'pending-opening.ts', 'persona-refs.ts',
    'config.ts', 'gallery.ts', 'ext-panel.ts', 'ext-registry.ts', 'host.ts', 'update.ts',
  ];
  const mustUseRetry = ['bg-store.ts', 'bg-dsh-jobs.ts', 'delegation-store.ts', 'memory-review-store.ts', 'recalled-store.ts'];
  for (const name of mustUseFileAtomic) {
    const src = fs.readFileSync(join(ROOT, 'ts-src', name), 'utf8');
    assert.match(src, /write(?:File|Json)Atomic\s*\(/, `${name} 必须实际调用统一原子写`);
    assert.ok(!/renameSync\s*\(\s*tmp\b/.test(src), `${name} 不应再裸 renameSync(tmp, ...)`);
  }
  for (const name of mustUseRetry) {
    const src = fs.readFileSync(join(ROOT, 'ts-src', name), 'utf8');
    assert.match(src, /retryFileBusy\s*\(/, `${name} 的归档 rename 必须走 retryFileBusy`);
    assert.ok(!/renameSync\s*\(\s*tmp\b/.test(src), `${name} 不应再裸 renameSync(tmp, ...)`);
  }
});
