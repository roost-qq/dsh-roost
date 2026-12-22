// 批24 · 242-A：avatar-cache 未来 mtime 边界（文件 mtimeMs 超前 Date.now()）。
//
// 背景：`ts-src/avatar-cache.ts` 的 `pathOf` 用 `Date.now() - Math.floor(hit.at)`
// 算「已过多少整毫秒」。文件系统时间可能超前系统时钟（毫秒级偏差 / 亚毫秒进位，
// Windows NTFS 常见），取整后仍大于当前时刻，裸减法得到负数：`ttlMs: 0`
// （每次都该重下）时 `负数 < 0` 成立 → 被误判成命中，只打一次图床。
// 修法：`aged` 钳到非负——未来时间戳视为 0 ms 前刚写：
//   · `ttlMs: 0`：`0 < 0` 为假 → 每次都过期重下；
//   · `ttlMs > 0`：视为刚写入 → 不误判过期。
//
// 复现方式：包装 `fsImpl.stat`，让缓存文件返回未来的 `mtimeMs`（模拟文件系统
// 时间超前于系统时钟），其余 fs 操作走真实实现。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { createAvatarCache } from '../src/avatar-cache.js';

/** 一字节假图（口径同 test/avatar-cache.test.js） */
const IMG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
/** 超前量：足够大，保证整条用例执行期间 mtime 始终在 Date.now() 之前（未来） */
const FUTURE_MS = 500;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, '..', 'ts-src', 'avatar-cache.ts');

/** 起一个假图床，返回 { url, hits }（hits 是请求计数，口径同 avatar-cache.test.js） */
async function fakeImage(t) {
  const hits = [];
  const srv = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(200, { 'content-type': 'image/jpeg' });
    res.end(IMG);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  const { port } = srv.address();
  return { url: `http://127.0.0.1:${port}/a.jpg`, hits };
}

const tmpDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-av-b24-'));
  t.after(() => fsp.rm(d, { recursive: true, force: true }));
  return d;
};

/**
 * 包装 stat：让 stat 返回「此刻 + FUTURE_MS」的超前 mtimeMs（模拟文件系统时钟超前），
 * 其余 fs 方法透传真实实现。产品代码只从 stat 结果里读 `mtimeMs`。
 */
const futureMtimeFs = () => ({
  stat: async () => ({ mtimeMs: Date.now() + FUTURE_MS }),
});

test('242-A1：未来 mtime（Date.now()+500）+ ttlMs:0 → 两次都重下（修前必红）', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 0, fsImpl: futureMtimeFs() });

  const p1 = await av.pathOf({ openid: 'U1', url: img.url });
  const p2 = await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(p1, p2, '同一 key 路径应稳定');
  assert.equal(path.isAbsolute(p1), true);
  assert.deepEqual(await fsp.readFile(p1), IMG, '落盘内容应是假图');
  assert.equal(img.hits.length, 2, 'ttlMs:0 时未来 mtime 也必须每次重下（不得被负数 aged 当成命中）');
});

test('242-A2：未来 mtime + ttlMs:60000 → 视为刚写入，不重下（保持型）', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 60_000, fsImpl: futureMtimeFs() });

  const p1 = await av.pathOf({ openid: 'U1', url: img.url });
  const p2 = await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(p2, p1);
  assert.equal(img.hits.length, 1, 'TTL 内未来 mtime 不该被误判过期');
});

test('242-A3：正常过去/当前 mtime + ttlMs:0 → 两次都重下（口径对照，真实 fs）', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 0 });

  await av.pathOf({ openid: 'U1', url: img.url });
  await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(img.hits.length, 2, 'ttlMs:0 应对真实文件也每次重下');
});

test('242-A4：未来 mtime（内存 miss 后目录重扫 stat 路径）+ ttlMs:0 → 仍重下', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 0, fsImpl: futureMtimeFs() });

  await av.pathOf({ openid: 'U1', url: img.url });
  av.reset();
  await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(img.hits.length, 2, 'reset 后从目录重扫到未来 mtime 也必须判为过期');
});

test('242-A5：源码契约——aged 对 Date.now()-Math.floor(hit.at) 做非负钳制', async () => {
  const src = await fsp.readFile(SRC, 'utf8');
  assert.match(
    src,
    /const aged = Math\.max\(0, Date\.now\(\) - Math\.floor\(hit\?\.at \?\? 0\)\);/,
    'ts-src/avatar-cache.ts 的 aged 必须用 Math.max(0, …) 钳到非负',
  );
  assert.doesNotMatch(src, /const aged = Date\.now\(\) -/, '不得退回裸减法');
});
