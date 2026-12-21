// 头像本地缓存。
//
// 这条链路的错法都很安静：缓存没写成功 → 模型拿到一个不存在的路径 →
// 发图时才发现（或者干脆发不出去）；TTL 判错 → 每轮都去 qlogo 拉一次，
// 群里刷屏时就是一串公网请求。所以断言盯「请求次数」和「文件真的在」。
//
// 主人 2026-11-16 定的两条规则也是测试重点：
//   · TTL 内同一个 openid 不再下载（哪怕 URL 变了）；
//   · 强制查询（force）必须重新下载。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createAvatarCache } from '../src/avatar-cache.js';

/** 一字节的假图，够用来验「落盘内容对不对」 */
const IMG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

/**
 * 起一个假图床，返回 { url, hits }。
 *
 * `hits` 是请求计数——缓存是否生效只能靠它判断，光看文件 mtime 看不出
 * 「又下了一次、内容一样」这种情况。
 */
async function fakeImage(t, { type = 'image/jpeg', status = 200, body = IMG } = {}) {
  const hits = [];
  const srv = createServer((req, res) => {
    hits.push(req.url);
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  const { port } = srv.address();
  return { url: `http://127.0.0.1:${port}/a.jpg`, hits };
}

const tmpDir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-av-'));
  t.after(() => fsp.rm(d, { recursive: true, force: true }));
  return d;
};

test('头像：首次下载写成本地文件，返回绝对路径', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir });

  const p = await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(path.isAbsolute(p), true, '必须给绝对路径，模型要能直接用');
  assert.equal(p.startsWith(dir), true);
  assert.deepEqual(await fsp.readFile(p), IMG);
  assert.equal(img.hits.length, 1);
});

test('头像：TTL 内不再下载（哪怕 URL 变了）', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 60_000 });

  const p1 = await av.pathOf({ openid: 'U1', url: img.url });
  /**
   * qlogo 每次下发的 key 都不一样，所以第二条 URL 必然「不同」。
   * 如果实现按 URL 比对，这里就会再下一次——而规则是 TTL 内不更新。
   */
  const p2 = await av.pathOf({ openid: 'U1', url: `${img.url}?key=other` });
  assert.equal(p2, p1);
  assert.equal(img.hits.length, 1, 'TTL 内不该再打图床');
});

test('头像：force 无视 TTL，重新下载', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 60_000 });

  await av.pathOf({ openid: 'U1', url: img.url });
  await av.pathOf({ openid: 'U1', url: img.url, force: true });
  assert.equal(img.hits.length, 2, 'qq_who 查询要拿最新的');
});

test('头像：过期后自然重新下载', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  /**
   * `ttlMs=0` → 每次都已过期，等价于「等了一天」。
   *
   * 这是整组用例里最尖的一条：`mtimeMs` 带亚毫秒小数，同一毫秒内写完再读，
   * `Date.now() - at` 会是负数，没取整就会被当成「还没过期」。CI 上它曾随机
   * 只打了一次图床（Node 22 过 / Node 24 挂），修法见 `avatar-cache.js` 里
   * `aged` 那段注释。**别把这条改成 ttlMs=1 加 sleep 绕过去**——那等于把
   * 「精确到毫秒」这个语义丢了。
   */
  const av = createAvatarCache({ dir, ttlMs: 0 });

  await av.pathOf({ openid: 'U1', url: img.url });
  await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(img.hits.length, 2);
});

test('头像：没有新地址时用旧文件（不误清缓存）', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 60_000 });

  const p1 = await av.pathOf({ openid: 'U1', url: img.url });
  const p2 = await av.pathOf({ openid: 'U1' });
  assert.equal(p2, p1);
  const p3 = await av.pathOf({ openid: 'U1', url: '' });
  assert.equal(p3, p1);
});

test('头像：下载失败又没有旧文件 → 空串，不抛', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t, { status: 403 });
  const av = createAvatarCache({ dir });
  assert.equal(await av.pathOf({ openid: 'U1', url: img.url }), '');
});

test('头像：下载失败但有旧文件 → 退回旧文件', async (t) => {
  const dir = tmpDir(t);
  const ok = await fakeImage(t);
  const av = createAvatarCache({ dir, ttlMs: 60_000 });
  const p1 = await av.pathOf({ openid: 'U1', url: ok.url });

  const bad = await fakeImage(t, { status: 500 });
  const p2 = await av.pathOf({ openid: 'U1', url: bad.url, force: true });
  assert.equal(p2, p1, '拿不到新的就用旧的，别把已有缓存丢了');
});

test('头像：扩展名按 content-type 走（png 不会被存成 jpg）', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t, { type: 'image/png' });
  const av = createAvatarCache({ dir });
  const p = await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(path.extname(p), '.png');
});

test('头像：没 openid 直接空串（不拿别人的图顶）', async (t) => {
  const dir = tmpDir(t);
  const av = createAvatarCache({ dir });
  assert.equal(await av.pathOf({ openid: '', url: 'http://x/a.jpg' }), '');
});

test('头像：同一个人的并发请求只下载一次', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const av = createAvatarCache({ dir });

  const [a, b, c] = await Promise.all([
    av.pathOf({ openid: 'U1', url: img.url }),
    av.pathOf({ openid: 'U1', url: img.url }),
    av.pathOf({ openid: 'U1', url: img.url }),
  ]);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(img.hits.length, 1, '并发去重没生效');
});

test('头像：换扩展名时旧文件被清掉，目录里只留一份', async (t) => {
  const dir = tmpDir(t);
  const jpg = await fakeImage(t, { type: 'image/jpeg' });
  const png = await fakeImage(t, { type: 'image/png' });
  const av = createAvatarCache({ dir, ttlMs: 60_000 });

  const p1 = await av.pathOf({ openid: 'U1', url: jpg.url });
  const p2 = await av.pathOf({ openid: 'U1', url: png.url, force: true });
  assert.notEqual(p1, p2);
  assert.equal(fs.existsSync(p1), false, '旧格式文件该删掉');

  const names = (await fsp.readdir(dir)).filter((n) => !n.endsWith('.tmp'));
  assert.equal(names.length, 1);
});

// ---- 223：异步写加固（唯一随机 tmp / 独占创建 / 失败只清本次 / win32 busy 重试）----

const busyOf = (code) => Object.assign(new Error(`${code}: busy`), { code });
const keyOfId = (id) => createHash('sha1').update(String(id)).digest('hex').slice(0, 20);

test('头像 223-A1：rename 瞬时 EBUSY 在 win32 按 5→10 退避重试后成功', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const key = keyOfId('U1');
  const sleeps = [];
  const opened = [];
  let renameCalls = 0;
  const fsImpl = {
    open: async (p, flag, mode) => {
      opened.push({ p, flag });
      return fsp.open(p, flag, mode);
    },
    rename: async (from, to) => {
      renameCalls += 1;
      if (renameCalls <= 2) throw busyOf('EBUSY');
      return fsp.rename(from, to);
    },
  };
  const av = createAvatarCache({ dir, fsImpl, platform: 'win32', sleep: (ms) => { sleeps.push(ms); } });

  const p = await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(p, path.join(dir, `${key}.jpg`));
  assert.deepEqual(await fsp.readFile(p), IMG);
  assert.equal(renameCalls, 3, '首次失败 + 第 2 次失败 + 第 3 次成功');
  assert.deepEqual(sleeps, [5, 10]);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].flag, 'wx', '临时文件必须独占创建');
  assert.equal(opened[0].p.endsWith('.tmp'), true);
  assert.deepEqual(await fsp.readdir(dir), [`${key}.jpg`], '成功后不留 tmp');
});

test('头像 223-A2：非 win32 或非占用错误不重试，失败回旧图/空串', async (t) => {
  // 非 win32：EBUSY 也不重试
  const dir1 = tmpDir(t);
  const img1 = await fakeImage(t);
  let calls1 = 0;
  const sleeps1 = [];
  const logs1 = [];
  const av1 = createAvatarCache({
    dir: dir1,
    platform: 'linux',
    sleep: (ms) => { sleeps1.push(ms); },
    log: (m) => { logs1.push(m); },
    fsImpl: {
      rename: async () => {
        calls1 += 1;
        throw busyOf('EBUSY');
      },
    },
  });
  assert.equal(await av1.pathOf({ openid: 'U1', url: img1.url }), '', '无旧图返回空串');
  assert.equal(calls1, 1, '非 win32 首次即抛，不重试');
  assert.deepEqual(sleeps1, []);
  assert.equal(logs1.length, 1);
  assert.deepEqual(await fsp.readdir(dir1), [], '失败后不留本次 tmp');

  // win32 但非占用错误码：不重试，退回旧图且旧图不动
  const dir2 = tmpDir(t);
  const img2 = await fakeImage(t);
  const av2 = createAvatarCache({ dir: dir2, ttlMs: 60_000 });
  const oldPath = await av2.pathOf({ openid: 'U1', url: img2.url });
  let calls2 = 0;
  const sleeps2 = [];
  const av3 = createAvatarCache({
    dir: dir2,
    platform: 'win32',
    sleep: (ms) => { sleeps2.push(ms); },
    fsImpl: {
      rename: async () => {
        calls2 += 1;
        throw Object.assign(new Error('EIO: io'), { code: 'EIO' });
      },
    },
  });
  const got = await av3.pathOf({ openid: 'U1', url: img2.url, force: true });
  assert.equal(got, oldPath, '新图写失败要退回旧图');
  assert.equal(calls2, 1, 'EIO 不属于占用错误，不重试');
  assert.deepEqual(sleeps2, []);
  assert.deepEqual(await fsp.readFile(oldPath), IMG, '旧图内容不受影响');
  assert.deepEqual(await fsp.readdir(dir2), [path.basename(oldPath)], '不留本次 tmp');
});

test('头像 223-A3：写失败只清本次 tmp、不删别人的 tmp，返回旧图或空串', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const key = keyOfId('U1');
  const av = createAvatarCache({ dir, ttlMs: 60_000 });
  const oldPath = await av.pathOf({ openid: 'U1', url: img.url });

  // 另一个写者预置的 tmp：不是本次创建的，绝不能删
  const otherTmp = path.join(dir, `.${key}.jpg.99999.deadbeef.tmp`);
  await fsp.writeFile(otherTmp, 'OTHER-WRITER');

  const logs = [];
  const fsImpl = {
    open: async (p, flag, mode) => {
      const fh = await fsp.open(p, flag, mode);
      return {
        writeFile: async () => { throw Object.assign(new Error('ENOSPC: disk full'), { code: 'ENOSPC' }); },
        close: () => fh.close(),
      };
    },
  };
  const av2 = createAvatarCache({ dir, fsImpl, log: (m) => { logs.push(m); } });
  const got = await av2.pathOf({ openid: 'U1', url: img.url, force: true });
  assert.equal(got, oldPath, '写失败返回旧图');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /ENOSPC/);
  assert.deepEqual(await fsp.readFile(oldPath), IMG);
  assert.equal(await fsp.readFile(otherTmp, 'utf8'), 'OTHER-WRITER', '不得删别人的 tmp');
  const names = await fsp.readdir(dir);
  assert.deepEqual(names.sort(), [`.${key}.jpg.99999.deadbeef.tmp`, `${key}.jpg`].sort(), '本次 tmp 已清、别人的保留');

  // 没有旧图时：返回空串、不残留
  const dir2 = tmpDir(t);
  const img2 = await fakeImage(t);
  const logs2 = [];
  const av3 = createAvatarCache({ dir: dir2, fsImpl, log: (m) => { logs2.push(m); } });
  assert.equal(await av3.pathOf({ openid: 'U1', url: img2.url }), '');
  assert.equal(logs2.length, 1);
  assert.deepEqual(await fsp.readdir(dir2), [], '首次失败也不留 tmp');
});

test('头像 223-A4：预置同 key 旧 .tmp 不干扰，新 tmp 含随机段且每次不同', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const key = keyOfId('U1');
  const staleOld = path.join(dir, `.${key}.${process.pid}.tmp`);
  const staleGarbage = path.join(dir, `.${key}.jpg.${process.pid}.00000000.tmp`);
  await fsp.writeFile(staleOld, 'STALE-OLD');
  await fsp.writeFile(staleGarbage, 'STALE-GARBAGE');

  const opened = [];
  const fsImpl = {
    open: async (p, flag, mode) => {
      opened.push(p);
      return fsp.open(p, flag, mode);
    },
  };
  const av = createAvatarCache({ dir, fsImpl });
  const p = await av.pathOf({ openid: 'U1', url: img.url });
  assert.equal(p, path.join(dir, `${key}.jpg`));
  assert.deepEqual(await fsp.readFile(p), IMG);
  assert.equal(await fsp.readFile(staleOld, 'utf8'), 'STALE-OLD', '旧固定名 tmp 不被覆盖/删除');
  assert.equal(await fsp.readFile(staleGarbage, 'utf8'), 'STALE-GARBAGE', '预置垃圾 tmp 不被覆盖/删除');
  assert.equal(opened.length, 1);
  assert.notEqual(opened[0], staleOld);
  assert.notEqual(opened[0], staleGarbage);
  assert.match(path.basename(opened[0]), new RegExp(`^\\.${key}\\.jpg\\.${process.pid}\\.[0-9a-f]{8}\\.tmp$`), `tmp 名形状不对：${opened[0]}`);

  // 两次失败写拿到的是不同的随机 tmp（不是 pid 固定名）
  const dir2 = tmpDir(t);
  const img2 = await fakeImage(t);
  const opened2 = [];
  const failing = {
    open: async (p, flag, mode) => {
      opened2.push(p);
      const fh = await fsp.open(p, flag, mode);
      return {
        writeFile: async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); },
        close: () => fh.close(),
      };
    },
  };
  const av2 = createAvatarCache({ dir: dir2, fsImpl: failing });
  await av2.pathOf({ openid: 'U1', url: img2.url });
  await av2.pathOf({ openid: 'U1', url: img2.url });
  assert.equal(opened2.length, 2);
  assert.notEqual(opened2[0], opened2[1], '每次写必须是唯一随机 tmp');
  assert.deepEqual(await fsp.readdir(dir2), [], '失败清理后目录为空');
});

test('头像 223-A5：独占创建撞名 EEXIST 不删别人的 tmp、不抛', async (t) => {
  const dir = tmpDir(t);
  const img = await fakeImage(t);
  const key = keyOfId('U1');
  const someoneTmp = path.join(dir, `.${key}.jpg.${process.pid}.abcdef01.tmp`);
  await fsp.writeFile(someoneTmp, 'NOT-OURS');
  let unlinkCalls = 0;
  const logs = [];
  const av = createAvatarCache({
    dir,
    log: (m) => { logs.push(m); },
    fsImpl: {
      open: async () => { throw busyOf('EEXIST'); },
      unlink: async (...a) => { unlinkCalls += 1; return fsp.unlink(...a); },
    },
  });
  assert.equal(await av.pathOf({ openid: 'U1', url: img.url }), '');
  assert.equal(unlinkCalls, 0, '没创建成功就没有所有权，绝不能删');
  assert.equal(await fsp.readFile(someoneTmp, 'utf8'), 'NOT-OURS');
  assert.equal(logs.length, 1);
});
