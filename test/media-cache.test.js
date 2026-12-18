/**
 * U14 入站媒体缓存（media-cache）核心单元测试：T1–T2、T6–T9、T17–T18。
 *
 * 全部走临时目录 + 注入 now，不碰真实 ~/.dsh；不发起任何网络请求。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  createMediaCache, canonicalMediaCacheKeys, extractQqFileIdFromUrl,
  DEFAULT_MAX_BYTES, DEFAULT_MAX_FILE_BYTES, DEFAULT_TTL_MS, DEFAULT_MAX_ENTRIES,
} from '../src/media-cache.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/** 精确 len 字节的合法图片（PNG 魔数 + 填充字节） */
function img(len, fill = 1) {
  assert.ok(len >= PNG.length);
  return Buffer.concat([PNG, Buffer.alloc(len - PNG.length, fill)]);
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function tmp(t, name = 'mc') {
  const base = mkdtempSync(join(tmpdir(), 'roost-mc-'));
  t.after(() => { try { rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* 系统回收 */ } });
  return join(base, name);
}

const readIndex = (dir) => JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'));
const blobsOf = (dir) => {
  const d = join(dir, 'blobs');
  return existsSync(d) ? readdirSync(d).sort() : [];
};

test('T1 模块导出与默认常量（200MiB / 10MiB / 24h / 2000）且不含常驻定时器', () => {
  assert.equal(DEFAULT_MAX_BYTES, 200 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_FILE_BYTES, 10 * 1024 * 1024);
  assert.equal(DEFAULT_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(DEFAULT_MAX_ENTRIES, 2000);
  for (const fn of [createMediaCache, canonicalMediaCacheKeys, extractQqFileIdFromUrl]) {
    assert.equal(typeof fn, 'function');
  }
  const src = readFileSync(new URL('../ts-src/media-cache.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bsetInterval\s*\(/, '不得新增常驻定时器');
  assert.doesNotMatch(src, /\bsetTimeout\s*\(/, '不得新增定时器');
});

test('T2 缓存键：QQ fileid 提取 / rkey 轮换同 fid / URL 规范化 / 拒绝危险输入 / 不用文件名', () => {
  // QQ 官方媒体域：fid 在前、规范化 url 在后
  const qq = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhRabc123&rkey=OLD&spec=0';
  assert.deepEqual(canonicalMediaCacheKeys({ type: 'image', url: qq }), [
    'fid:EhRabc123',
    `url:${qq}`,
  ]);
  // 同一 fileid 换 rkey：fid 键相同，url 键不同
  const qqNew = qq.replace('rkey=OLD', 'rkey=NEW');
  const k1 = canonicalMediaCacheKeys({ url: qq });
  const k2 = canonicalMediaCacheKeys({ url: qqNew });
  assert.equal(k1[0], 'fid:EhRabc123');
  assert.equal(k2[0], 'fid:EhRabc123');
  assert.notEqual(k1[1], k2[1]);
  // file_id 参数名亦可提取
  assert.equal(extractQqFileIdFromUrl('https://gchat.qpic.cn/gchatpic_new/x?file_id=FILE_9'), 'FILE_9');
  // 非白名单域名不抽 fid
  assert.equal(extractQqFileIdFromUrl('https://evil.example.com/x?fileid=NO'), '');
  assert.equal(extractQqFileIdFromUrl('https://evilqq.com/x?fileid=NO'), '');
  // 附件显式 fileId / file_id 优先
  const explicit = canonicalMediaCacheKeys({
    url: 'https://multimedia.nt.qq.com.cn/download?fileid=FROMURL&rkey=x',
    fileId: 'DIRECT',
  });
  assert.deepEqual(explicit, [
    'fid:DIRECT',
    'url:https://multimedia.nt.qq.com.cn/download?fileid=FROMURL&rkey=x',
  ]);
  assert.ok(canonicalMediaCacheKeys({ file_id: 'FROM_FIELD', url: 'https://cdn.example.com/a.png' }).includes('fid:FROM_FIELD'));

  // URL 规范化：去 fragment / 协议与 host 小写 / 去默认端口 / 保留 query 顺序
  assert.deepEqual(canonicalMediaCacheKeys({
    url: 'HTTPS://Example.COM:443/a/b?z=1&a=2#frag',
  }), ['url:https://example.com/a/b?z=1&a=2']);
  assert.deepEqual(canonicalMediaCacheKeys({ url: 'http://Example.COM:80/p?q=1' }), ['url:http://example.com/p?q=1']);
  assert.notEqual(
    canonicalMediaCacheKeys({ url: 'https://example.com/a?x=1' })[0],
    canonicalMediaCacheKeys({ url: 'https://example.com/a?x=2' })[0],
    'query 不同视为不同资源',
  );

  // 拒绝：data / base64 / file / 本地盘符 / UNC / 用户密码 / 私网回环 / 超长
  const bad = [
    'data:image/png;base64,AAAA',
    'base64://AAAA',
    'file:///etc/passwd',
    'C:\\tmp\\a.png',
    '\\\\server\\share\\a.png',
    'https://user:pass@example.com/a.png',
    'http://localhost/a.png',
    'http://foo.localhost/a.png',
    'http://printer.local/a.png',
    'http://10.0.0.1/a.png',
    'http://127.0.0.1/a.png',
    'http://172.16.0.1/a.png',
    'http://192.168.1.2/a.png',
    'http://169.254.1.1/a.png',
    'http://[::1]/a.png',
    'https://example.com/' + 'a'.repeat(2100),
  ];
  for (const url of bad) {
    assert.deepEqual(canonicalMediaCacheKeys({ url }), [], `应拒绝 ${url.slice(0, 60)}`);
  }
  // 私网 URL 不建键，但对应的非法 fileId 也被清洗
  assert.deepEqual(canonicalMediaCacheKeys({ url: 'http://192.168.1.2/a.png', fileId: 'bad\u0001id' }), []);
  assert.deepEqual(canonicalMediaCacheKeys({ url: 'https://cdn.example.com/a.png', fileId: 'x'.repeat(300) }), [
    'url:https://cdn.example.com/a.png',
  ]);
  // 不用文件名建键：同文件名不同 URL 独立
  assert.deepEqual(canonicalMediaCacheKeys({ url: 'https://a.example.com/same.png', filename: 'same.png' }), [
    'url:https://a.example.com/same.png',
  ]);
  assert.deepEqual(canonicalMediaCacheKeys({ url: 'https://b.example.com/same.png', filename: 'same.png' }), [
    'url:https://b.example.com/same.png',
  ]);
  assert.deepEqual(canonicalMediaCacheKeys({ filename: 'only-name.png' }), []);
  assert.deepEqual(canonicalMediaCacheKeys(null), []);
});

test('T6 容量与 LRU：totalBytes 不超上限、按 lastAccessAt 淘汰、maxEntries 生效', (t) => {
  const dir = tmp(t, 'mc-lru');
  let now = 1;
  const cache = createMediaCache({ dir, maxBytes: 2500, maxFileBytes: 10000, now: () => now });
  const A = img(1000, 1), B = img(1000, 2), C = img(1000, 3);
  assert.equal(cache.put(['fid:A'], A), true);
  now = 2;
  assert.equal(cache.put(['fid:B'], B), true);
  now = 3;
  assert.equal(cache.get(['fid:A']).length, 1000, '刷新 A 的 lastAccessAt');
  now = 4;
  assert.equal(cache.put(['fid:C'], C), true);
  assert.equal(cache.get(['fid:A']) !== undefined, true, 'A 最近访问过，应保留');
  assert.equal(cache.get(['fid:C']) !== undefined, true, 'C 刚写入，应保留');
  assert.equal(cache.get(['fid:B']) === undefined, true, 'B 最久未访问，应被淘汰');
  const st = cache.stats();
  assert.equal(st.count, 2);
  assert.ok(st.totalBytes <= 2500, `totalBytes=${st.totalBytes} 应 <= 2500`);
  assert.equal(blobsOf(dir).length, 2);

  // maxEntries
  const dir2 = tmp(t, 'mc-entries');
  let t2 = 10;
  const c2 = createMediaCache({ dir: dir2, maxEntries: 2, maxBytes: 1e9, now: () => t2 });
  c2.put(['fid:A'], img(100, 4)); t2 = 11;
  c2.put(['fid:B'], img(100, 5)); t2 = 12;
  c2.get(['fid:A']); t2 = 13;
  c2.put(['fid:C'], img(100, 6));
  assert.equal(c2.stats().count, 2);
  assert.equal(c2.get(['fid:A']) !== undefined, true);
  assert.equal(c2.get(['fid:B']) === undefined, true, 'B 最旧被条数上限淘汰');
  assert.equal(c2.get(['fid:C']) !== undefined, true);
});

test('T7 TTL：按 createdAt 过期（边界 miss）、过期清 blob 与记录、重复 put 不续命', (t) => {
  const dir = tmp(t, 'mc-ttl');
  let now = 1000;
  const cache = createMediaCache({ dir, ttlMs: 10_000, now: () => now });
  const A = img(500, 7);
  assert.equal(cache.put(['fid:X'], A), true);
  now = 10_999; // diff=9999 < 10000
  assert.deepEqual(cache.get(['fid:X']), A);
  now = 11_000; // 边界：diff=10000 过期
  assert.equal(cache.get(['fid:X']), undefined);
  now = 15_000;
  assert.equal(cache.get(['fid:X']), undefined);
  // 过期后 blob 和索引记录都被清掉
  assert.equal(blobsOf(dir).length, 0);
  const idx = readIndex(dir);
  assert.deepEqual(idx.records, {});
  assert.deepEqual(idx.keyToHash, {});

  // 重复 put 同内容不延长 createdAt
  let t2 = 1000;
  const c2 = createMediaCache({ dir: tmp(t, 'mc-ttl2'), ttlMs: 10_000, now: () => t2 });
  const B = img(500, 8);
  c2.put(['fid:Y'], B);
  t2 = 3000;
  c2.put(['fid:Y', 'url:https://example.com/y.png'], B);
  t2 = 10_500; // 距原 createdAt 9500 < 10000（若被续命到 3000 则更不会过期，用下一个点区分）
  assert.deepEqual(c2.get(['fid:Y']), B);
  t2 = 12_000; // 距原 createdAt 11000 > 10000；若 createdAt 被改成 3000 则是 9000 仍有效
  assert.equal(c2.get(['fid:Y']), undefined, 'createdAt 不能被重复 put 续命');
});

test('T8 单文件上限 maxFileBytes：超限 put 返回 false 且不落 blob，恰等上限可写', (t) => {
  const dir = tmp(t, 'mc-size');
  const cache = createMediaCache({ dir, maxFileBytes: 1500, now: () => 1000 });
  const big = img(2000, 9);
  assert.equal(cache.put(['fid:BIG'], big), false);
  assert.equal(existsSync(join(dir, 'blobs')) ? blobsOf(dir).length : 0, 0);
  assert.equal(cache.get(['fid:BIG']), undefined);
  assert.equal(cache.stats().count, 0);
  assert.equal(cache.put(['fid:EMPTY'], Buffer.alloc(0)), false);
  assert.equal(cache.put(['fid:STR'], 'not-a-buffer'), false);
  assert.equal(cache.put([], img(100, 1)), false);
  const exact = img(1500, 3);
  assert.equal(cache.put(['fid:OK'], exact), true);
  assert.deepEqual(cache.get(['fid:OK']), exact);
});

test('T9 损坏与缺失容错：坏 index 当空 + warn、缺 blob 清理、篡改长度/魔数当 miss、坏目录不抛', (t) => {
  // 1) 非 JSON index
  const d1 = tmp(t, 'mc-bad-json');
  mkdirSync(d1, { recursive: true });
  writeFileSync(join(d1, 'index.json'), '{not json', 'utf8');
  const warns = [];
  const c1 = createMediaCache({ dir: d1, log: (m) => warns.push(String(m)) });
  assert.equal(c1.get(['fid:X']), undefined);
  assert.ok(warns.some((m) => /索引/.test(m)), '坏索引应记 warn');

  // 2) 错误形状 index
  for (const bad of [
    JSON.stringify({ version: 2, records: {}, keyToHash: {} }),
    JSON.stringify({ version: 1, records: [], keyToHash: {} }),
    JSON.stringify(null),
  ]) {
    const d = tmp(t, 'mc-bad-shape');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'index.json'), bad, 'utf8');
    const c = createMediaCache({ dir: d, log: () => {} });
    assert.equal(c.get(['fid:X']), undefined);
    assert.equal(c.put(['fid:X'], img(300, 2)), true, '坏索引后仍可正常写入');
    assert.equal(c.get(['fid:X']) !== undefined, true);
  }

  // 3) 缺 blob：get 当 miss，并清掉记录与别名
  const d3 = tmp(t, 'mc-missing-blob');
  const c3 = createMediaCache({ dir: d3, now: () => 1000 });
  const A = img(400, 4);
  c3.put(['fid:A', 'url:https://example.com/a.png'], A);
  for (const f of blobsOf(d3)) rmSync(join(d3, 'blobs', f));
  assert.equal(c3.get(['fid:A']), undefined);
  const idx3 = readIndex(d3);
  assert.deepEqual(idx3.records, {});
  assert.deepEqual(idx3.keyToHash, {});
  assert.equal(c3.put(['fid:A'], A), true, '清理后可重新写入');
  assert.deepEqual(c3.get(['fid:A']), A);

  // 4) 篡改 blob（长度不符 / 内容非图片魔数）→ 当 miss 并清记录
  const d4 = tmp(t, 'mc-tamper');
  const c4 = createMediaCache({ dir: d4, now: () => 1000 });
  const B = img(600, 5);
  c4.put(['fid:B'], B);
  const blobName = blobsOf(d4)[0];
  const blobPath = join(d4, 'blobs', blobName);
  writeFileSync(blobPath, B.subarray(0, 100));
  assert.equal(c4.get(['fid:B']), undefined, '长度不符');
  assert.equal(c4.put(['fid:B'], B), true);
  writeFileSync(blobPath, Buffer.alloc(B.length, 0x41)); // 同长度但非图片魔数
  assert.equal(c4.get(['fid:B']), undefined, '非图片魔数');
  assert.equal(blobsOf(d4).length, 0);

  // 5) 目录不可写/被普通文件占位：put 返回 false 不抛，get 返回 undefined 不抛
  const d5base = mkdtempSync(join(tmpdir(), 'roost-mc-bad-'));
  t.after(() => { try { rmSync(d5base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {} });
  const blocker = join(d5base, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const warns2 = [];
  const c5 = createMediaCache({ dir: join(blocker, 'media-cache'), log: (m) => warns2.push(String(m)) });
  assert.equal(c5.get(['fid:X']), undefined);
  assert.equal(c5.put(['fid:X'], img(200, 1)), false);
  assert.equal(typeof c5.stats().count, 'number');
  assert.ok(warns2.length >= 1, '坏目录写失败应记 warn');
});

test('T17 隐私与日志：索引落盘只有哈希（无明文 URL/rkey/fileid），原子写无 .tmp 残留，日志不打敏感串', (t) => {
  const dir = tmp(t, 'mc-privacy');
  const logs = [];
  const cache = createMediaCache({ dir, now: () => 1000, log: (m) => logs.push(String(m)) });
  const url = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=SECRET_FID&rkey=SECRET_RKEY&spec=0';
  const keys = canonicalMediaCacheKeys({ type: 'image', url });
  const data = img(700, 6);
  assert.equal(cache.put(keys, data), true);
  assert.deepEqual(cache.get(keys), data);
  assert.equal(cache.get(keys).toString('base64'), data.toString('base64'));
  cache.stats();

  const text = readFileSync(join(dir, 'index.json'), 'utf8');
  for (const forbidden of ['rkey', 'SECRET_FID', 'SECRET_RKEY', 'fileid', 'http://', 'https://', data.toString('base64')]) {
    assert.equal(text.includes(forbidden), false, `index.json 不应出现 ${forbidden}`);
  }
  const idx = JSON.parse(text);
  assert.equal(idx.version, 1);
  const hex64 = /^[0-9a-f]{64}$/;
  for (const sha of Object.keys(idx.records)) {
    assert.match(sha, hex64);
    const rec = idx.records[sha];
    assert.equal(sha, sha256(data));
    assert.ok(rec.keys.length >= 1);
    for (const kh of rec.keys) assert.match(kh, hex64);
    assert.equal(typeof rec.size, 'number');
    assert.equal(typeof rec.createdAt, 'number');
    assert.equal(typeof rec.lastAccessAt, 'number');
  }
  for (const [kh, sha] of Object.entries(idx.keyToHash)) {
    assert.match(kh, hex64);
    assert.match(String(sha), hex64);
  }
  // 文件名就是 sha256.bin，无路径穿越
  assert.deepEqual(blobsOf(dir), [`${sha256(data)}.bin`]);
  // 原子写：不残留 .tmp
  for (const n of [...readdirSync(dir), ...readdirSync(join(dir, 'blobs'))]) {
    assert.equal(n.endsWith('.tmp'), false, `残留临时文件：${n}`);
  }
  // 日志不含 URL/rkey/base64
  const joined = logs.join('\n');
  assert.equal(joined.includes('SECRET_RKEY'), false);
  assert.equal(joined.includes('SECRET_FID'), false);
  assert.equal(joined.includes('https://'), false);
  assert.equal(joined.includes(data.toString('base64').slice(0, 20)), false);
});

test('T18 统计 / clear / prune 孤儿：hits/misses 递增、clear 清空、prune 清残项', (t) => {
  const dir = tmp(t, 'mc-stats');
  const cache = createMediaCache({
    dir, maxBytes: 3200, maxFileBytes: 1600, ttlMs: 5000, maxEntries: 9, now: () => 1000,
  });
  const A = img(800, 1);
  assert.equal(cache.get(['fid:A']), undefined);
  let st = cache.stats();
  assert.equal(st.misses, 1);
  assert.equal(st.hits, 0);
  assert.equal(cache.put(['fid:A'], A), true);
  assert.deepEqual(cache.get(['fid:A']), A);
  assert.deepEqual(cache.get(['fid:A']), A);
  st = cache.stats();
  assert.equal(st.hits, 2);
  assert.equal(st.count, 1);
  assert.equal(st.totalBytes, A.length);
  assert.equal(st.maxBytes, 3200);
  assert.equal(st.maxFileBytes, 1600);
  assert.equal(st.ttlMs, 5000);
  assert.equal(st.maxEntries, 9);
  assert.equal(st.dir, dir);
  assert.equal(typeof st.evictions, 'number');

  // 手工注入孤儿 keyToHash 项与无键 record，prune() 清掉
  const idx = readIndex(dir);
  idx.keyToHash['0'.repeat(64)] = 'f'.repeat(64);
  idx.records['e'.repeat(64)] = { size: 10, createdAt: 1, lastAccessAt: 1, keys: [] };
  writeFileSync(join(dir, 'index.json'), JSON.stringify(idx), 'utf8');
  const c2 = createMediaCache({ dir, now: () => 1000 });
  c2.prune();
  const after = readIndex(dir);
  assert.equal(after.keyToHash['0'.repeat(64)], undefined);
  assert.equal(after.records['e'.repeat(64)], undefined);
  assert.ok(Object.keys(after.records).length >= 1, '无关记录不动');

  // clear 清掉所有 key 与 blobs
  const c3 = createMediaCache({ dir, now: () => 1000 });
  assert.equal(c3.clear() >= 1, true);
  st = c3.stats();
  assert.equal(st.count, 0);
  assert.equal(st.totalBytes, 0);
  assert.equal(blobsOf(dir).length, 0);
  assert.equal(c3.get(['fid:A']), undefined);
});

test('多键共享同一 blob + 每 blob 别名上限 8 + delete 清理', (t) => {
  const dir = tmp(t, 'mc-alias');
  const cache = createMediaCache({ dir, now: () => 1000 });
  const data = img(600, 2);
  const keys = ['fid:F1'];
  for (let i = 0; i < 12; i++) keys.push(`url:https://example.com/i${i}.png`);
  assert.equal(cache.put(keys, data), true);
  assert.equal(cache.stats().count, 1);
  assert.equal(blobsOf(dir).length, 1);
  const rec = Object.values(readIndex(dir).records)[0];
  assert.ok(rec.keys.length <= 8, `每 blob 别名不超过 8 个，实际 ${rec.keys.length}`);
  // 通过不同别名读到同一份
  assert.deepEqual(cache.get(['url:https://example.com/i0.png']), data);
  // delete 别名键，最后一个删掉后记录与 blob 一并清理
  assert.equal(cache.delete(['url:https://example.com/i0.png']), true);
  assert.equal(cache.get(['url:https://example.com/i0.png']), undefined);
  assert.equal(cache.get(['fid:F1']) !== undefined, true, '其它别名仍可命中');
  for (const k of keys) cache.delete(k);
  assert.equal(cache.stats().count, 0);
  assert.equal(blobsOf(dir).length, 0);
});

test('enabled 选项与 stats 热读阈值（maxBytes/ttlMs 函数形式）', (t) => {
  const dir = tmp(t, 'mc-enabled');
  let on = false;
  let maxBytes = 2000;
  const cache = createMediaCache({
    dir,
    enabled: () => on,
    maxBytes: () => maxBytes,
    now: () => 1000,
  });
  assert.equal(cache.enabled, false);
  on = true;
  assert.equal(cache.enabled, true);
  const data = img(800, 1);
  cache.put(['fid:E'], data);
  assert.equal(cache.stats().maxBytes, 2000);
  maxBytes = 500;
  // 阈值热读后 put 新内容触发更严格淘汰
  cache.put(['fid:F'], img(800, 2));
  assert.ok(cache.stats().totalBytes <= 800, 'maxBytes 函数值改写后应即时生效');
});
