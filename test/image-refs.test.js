// 197 · U67a chatImageRefs：本地索引（index.json 0600 + WAL）、提取/归一、TTL/maxEntries、
// 备份与迁移边界、rehydrate 降级、payload 旁路采集不改字段（T1–T11）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  writeFileSync, appendFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { createImageRefs } from '../src/image-refs.js';
import { createPayloadBuilder } from '../src/roost-payload.js';
import { cleanFileId, extractQqAppIdFromUrl, extractQqFileIdFromUrl } from '../src/media-cache.js';
import { createBackup, shouldSkip, stageRestore } from '../src/backup.js';
import { attachmentsOfRow } from '../src/ledger-read.js';
import * as Migrate from '../src/per-bot-migrate.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG2 = Buffer.concat([PNG, Buffer.from([0x11, 0x22, 0x33])]);
const DAY = 86_400_000;
const BASE = 1_800_000_000_000;
const sha16Of = (buf) => createHash('sha1').update(buf).digest('hex').slice(0, 16);
const keyOf = (chatId, msgId, slot) => createHash('sha256')
  .update(`ir1\0${chatId}\0${msgId}\0${slot}`).digest('hex').slice(0, 32);

function tempDir(t, prefix = 'roost-ir-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {} });
  return dir;
}

function setup(t, cfgOver = {}, startNow = BASE) {
  const data = tempDir(t);
  const nowRef = { v: startNow };
  const cfg = { enabled: true, ttlDays: 30, maxEntries: 2000, ...cfgOver };
  const logs = [];
  const make = (cfgBox = cfg, logArr = logs) => createImageRefs({
    dir: () => join(data, 'image-refs'),
    cfgOf: () => ({ roostHost: { imageRefs: cfgBox } }),
    now: () => nowRef.v,
    log: (m) => logArr.push(String(m)),
  });
  const refs = make();
  return {
    data, dir: join(data, 'image-refs'), cfg, nowRef, logs, make, refs,
    indexFile: join(data, 'image-refs', 'index.json'),
    walFile: join(data, 'image-refs', 'wal.jsonl'),
  };
}

function addRef(refs, msgId, over = {}) {
  return refs.record({
    chatId: 'CHAT_SECRET_OPENID',
    msgId,
    at: BASE,
    images: [{
      appid: '1020',
      fileid: 'FILEID_SECRET_ABCD1234',
      sha16: sha16Of(PNG),
      width: 800,
      height: 600,
      size: 1234,
      src: 'self',
      slot: 1,
      path: 'images/qq-x-1.png',
      ...over,
    }],
  });
}

/* ------------------------------------------------------------------ */
test('T1 提取：QQ URL 取 appid/fileid；缺参/非 QQ 域/userinfo/本地格式均拒', () => {
  const good = 'https://multimedia.nt.qq.com.cn/download?appid=1020&fileid=AbC_123-xyz&rkey=SECRET_RKEY';
  assert.equal(extractQqAppIdFromUrl(good), '1020');
  assert.equal(extractQqFileIdFromUrl(good), 'AbC_123-xyz');
  assert.equal(extractQqAppIdFromUrl('https://qpic.cn/x?appid=7&fileid=f1'), '7');
  assert.equal(extractQqFileIdFromUrl('https://nt.qq.com.cn/x?file_id=f2'), 'f2');

  assert.equal(extractQqAppIdFromUrl('https://multimedia.nt.qq.com.cn/download?fileid=x'), '', '缺 appid');
  assert.equal(extractQqFileIdFromUrl('https://multimedia.nt.qq.com.cn/download?appid=1020'), '', '缺 fileid');
  assert.equal(extractQqAppIdFromUrl('https://multimedia.nt.qq.com.cn/download?appid=abc&fileid=x'), '', 'appid 非数字');
  assert.equal(extractQqAppIdFromUrl('https://multimedia.nt.qq.com.cn/download?appid=123456789012345678901&fileid=x'), '', 'appid 超 20 位');

  for (const bad of [
    'https://evil.com/download?appid=1&fileid=x',
    'https://localhost/download?appid=1&fileid=x',
    'https://127.0.0.1/download?appid=1&fileid=x',
    'https://user:pass@multimedia.nt.qq.com.cn/download?appid=1&fileid=x',
    'http://multimedia.nt.qq.com.cn.evil.com/download?appid=1&fileid=x',
    'data:image/png;base64,AAAA',
    'file:///C:/x.png?appid=1&fileid=x',
    'base64://AAAA',
    'C:\\x.png?appid=1&fileid=x',
  ]) {
    assert.equal(extractQqAppIdFromUrl(bad), '', `拒 appid：${bad}`);
    assert.equal(extractQqFileIdFromUrl(bad), '', `拒 fileid：${bad}`);
  }
  for (const badFid of [
    '', 'a b', 'a\x01b', 'x'.repeat(257), 'data:image/png;base64,AAAA', 'base64://AAAA',
    'file:///x', 'C:\\x', '/etc/passwd', '\\\\server\\share',
  ]) {
    assert.equal(cleanFileId(badFid), '', `cleanFileId 拒：${JSON.stringify(badFid).slice(0, 40)}`);
  }
  assert.equal(cleanFileId('  AbC_123-xyz  '), 'AbC_123-xyz');
});

/* ------------------------------------------------------------------ */
test('T2 落盘形状与隐私：index.json 仅白名单字段、无明文 chatId/msgId/rkey、日志无 fileid、POSIX 0600', (t) => {
  const f = setup(t);
  const r = addRef(f.refs, 'MSG_SECRET_ROBOT1.0_XYZ');
  assert.equal(r.added, 1);
  assert.equal(r.skipped, '');

  const raw = readFileSync(f.indexFile, 'utf8');
  const snap = JSON.parse(raw);
  assert.equal(snap.v, 1);
  assert.equal(typeof snap.updatedAt, 'number');
  const keys = Object.keys(snap.entries);
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^[0-9a-f]{32}$/);
  assert.equal(keys[0], keyOf('CHAT_SECRET_OPENID', 'MSG_SECRET_ROBOT1.0_XYZ', 1), 'key = sha256(ir1\\0chat\\0msg\\0slot)[:32]');

  const e = snap.entries[keys[0]];
  assert.deepEqual(Object.keys(e).sort(), ['a', 'at', 'c', 'f', 'h', 'p', 's', 'slot', 'src', 'w']);
  assert.equal(e.a, '1020');
  assert.equal(e.f, 'FILEID_SECRET_ABCD1234', 'fileid 明文仅存在 0600 本机索引');
  assert.equal(e.c, sha16Of(PNG));
  assert.equal(e.w, 800);
  assert.equal(e.h, 600);
  assert.equal(e.s, 1234);
  assert.equal(e.src, 'self');
  assert.equal(e.slot, 1);
  assert.equal(e.p, 'images/qq-x-1.png');
  assert.equal(e.at, BASE);

  assert.equal(raw.includes('CHAT_SECRET_OPENID'), false, '不落 chatId 明文');
  assert.equal(raw.includes('MSG_SECRET_ROBOT1.0_XYZ'), false, '不落 msgId 明文');
  assert.equal(raw.includes('rkey'), false, '不存 rkey');
  const files = readdirSync(f.dir);
  assert.deepEqual(files, ['index.json'], 'WAL 快照后截断，无 .tmp 残留');
  for (const name of files) {
    assert.equal(readFileSync(join(f.dir, name), 'utf8').includes('rkey'), false);
  }
  if (process.platform !== 'win32') {
    assert.equal(statSync(f.indexFile).mode & 0o777, 0o600, 'POSIX 0600');
  }
  assert.equal(f.logs.join('\n').includes('FILEID_SECRET_ABCD1234'), false, '日志不得含 fileid 原文');
  assert.equal(f.logs.join('\n').includes('CHAT_SECRET_OPENID'), false, '日志不得含 chatId');

  const ref = f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'MSG_SECRET_ROBOT1.0_XYZ', slot: 1 });
  assert.equal(ref.appid, '1020');
  assert.equal(ref.fileid, 'FILEID_SECRET_ABCD1234');
  assert.equal(ref.sha16, sha16Of(PNG));
  assert.equal(ref.src, 'self');
  assert.equal(ref.path, 'images/qq-x-1.png');
  assert.equal(f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'MSG_SECRET_ROBOT1.0_XYZ', slot: 2 }), null);
});

/* ------------------------------------------------------------------ */
test('T3 TTL 与 maxEntries 惰性清理：按 at 过期/淘汰、配置热读、无定时器', (t) => {
  const f = setup(t, { ttlDays: 30, maxEntries: 2000 });
  assert.equal(addRef(f.refs, 'm-old').added, 1);
  assert.equal(f.refs.stats().entries, 1);
  // 未过期前仍在
  f.nowRef.v = BASE + 29 * DAY;
  assert.equal(f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'm-old', slot: 1 })?.appid, '1020');
  // 满 30 天：lookup 惰性 prune
  f.nowRef.v = BASE + 30 * DAY;
  assert.equal(f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'm-old', slot: 1 }), null);
  assert.equal(f.refs.stats().entries, 0);
  assert.equal(JSON.parse(readFileSync(f.indexFile, 'utf8')).entries ? Object.keys(JSON.parse(readFileSync(f.indexFile, 'utf8')).entries).length : 0, 0);

  // maxEntries：配置下限 100（传 2 被夹到 100），105 条按 at 淘汰最旧 5 条
  const g = setup(t, { maxEntries: 2 });
  for (let i = 0; i < 105; i += 1) {
    const r = g.refs.record({
      chatId: 'c1', msgId: `m${i}`, at: BASE - 10_000 + i,
      images: [{ appid: '1020', fileid: `fid_${i}`, sha16: sha16Of(PNG), src: 'self', slot: 1, path: 'images/a.png' }],
    });
    assert.equal(r.added, 1);
  }
  assert.equal(g.refs.stats().entries, 100, 'maxEntries 夹到 100 并按 at 淘汰最旧');
  assert.equal(g.refs.lookup({ chatId: 'c1', msgId: 'm0', slot: 1 }), null, '最旧 m0 被淘汰');
  assert.equal(g.refs.lookup({ chatId: 'c1', msgId: 'm4', slot: 1 }), null, '最旧 m4 被淘汰');
  assert.equal(g.refs.lookup({ chatId: 'c1', msgId: 'm5', slot: 1 })?.fileid, 'fid_5');
  assert.equal(g.refs.lookup({ chatId: 'c1', msgId: 'm104', slot: 1 })?.fileid, 'fid_104');

  // 热改配置：maxEntries=120，再记一条 → 101 条（不立刻裁到 120）
  g.cfg.maxEntries = 120;
  g.refs.record({
    chatId: 'c1', msgId: 'm105', at: BASE,
    images: [{ appid: '1020', fileid: 'fid_105', sha16: sha16Of(PNG), src: 'self', slot: 1, path: 'images/a.png' }],
  });
  assert.equal(g.refs.stats().entries, 101, '配置热读生效');
  assert.equal(g.refs.prune().removed, 0);

  const src = readFileSync(new URL('../src/image-refs.js', import.meta.url), 'utf8');
  assert.equal(/\bsetInterval\s*\(|\bsetTimeout\s*\(/.test(src), false, '模块不得有定时器');
});

/* ------------------------------------------------------------------ */
test('T4 WAL 原子与恢复：WAL 回放、残行跳过、重复 put 幂等、快照损坏 .bad（最多一份）、无 .tmp 残留', (t) => {
  const f = setup(t);
  addRef(f.refs, 'm1');
  assert.equal(existsSync(f.indexFile), true, '首次写后立即快照');
  assert.equal(existsSync(f.walFile), false, '快照后 WAL 已截断');

  // 60s 节流窗口内第二次写只进 WAL，不更新快照
  const r2 = addRef(f.refs, 'm2');
  assert.equal(r2.added, 1);
  assert.equal(existsSync(f.walFile), true, '节流窗口内先追加 WAL');
  assert.equal(Object.keys(JSON.parse(readFileSync(f.indexFile, 'utf8')).entries).length, 1, '快照仍是旧的 1 条');
  assert.equal(readFileSync(f.walFile, 'utf8').includes('m2'), false, 'WAL 不含 msgId 明文');

  // 残行（半个 JSON）→ 回放跳过并 warn，前序 m2 保留
  appendFileSync(f.walFile, '{"op":"put","k":"broken', 'utf8');
  const logs2 = [];
  const refs2 = f.make(f.cfg, logs2);
  assert.equal(refs2.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'm2', slot: 1 })?.fileid, 'FILEID_SECRET_ABCD1234', 'WAL put 回放命中');
  assert.equal(refs2.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'm1', slot: 1 })?.fileid, 'FILEID_SECRET_ABCD1234', '快照 m1 保留');
  assert.ok(logs2.some((m) => /WAL 发现 1 行无法解析/.test(m)), '残行 warn（只报行数）');
  assert.equal(logs2.join('\n').includes('FILEID_SECRET_ABCD1234'), false);
  assert.deepEqual(readdirSync(f.dir).filter((n) => n.endsWith('.tmp')), [], '无 .tmp 残留');
  assert.equal(Object.keys(JSON.parse(readFileSync(f.indexFile, 'utf8')).entries).length, 2, '恢复后快照含 2 条');
  assert.equal(existsSync(f.walFile), false, '恢复后 WAL 已截断');

  // 快照已含 entry + 重复 WAL put → 幂等不重复
  const snap = JSON.parse(readFileSync(f.indexFile, 'utf8'));
  const k1 = keyOf('CHAT_SECRET_OPENID', 'm1', 1);
  appendFileSync(f.walFile, `${JSON.stringify({ op: 'put', k: k1, e: snap.entries[k1] })}\n`, 'utf8');
  const refs3 = f.make(f.cfg, []);
  assert.equal(refs3.stats().entries, 2, '重复 WAL put 幂等');
  assert.equal(refs3.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'm1', slot: 1 })?.fileid, 'FILEID_SECRET_ABCD1234');

  // 快照损坏 → 空表 + .bad（最多一份）
  const d2 = tempDir(t);
  const dir2 = join(d2, 'image-refs');
  mkdirSync(dir2, { recursive: true });
  writeFileSync(join(dir2, 'index.json'), '{broken-first', 'utf8');
  const logs4 = [];
  const refs4 = createImageRefs({
    dir: () => dir2,
    cfgOf: () => ({ roostHost: { imageRefs: { enabled: true } } }),
    now: () => BASE,
    log: (m) => logs4.push(String(m)),
  });
  assert.equal(refs4.stats().entries, 0);
  const bad = join(dir2, 'index.json.bad');
  assert.equal(existsSync(bad), true, '损坏索引保留 .bad');
  assert.equal(readFileSync(bad, 'utf8'), '{broken-first');
  assert.equal(existsSync(join(dir2, 'index.json')), false, '坏快照已移走，按空表继续');
  assert.ok(logs4.some((m) => m.includes('损坏')));
  // 再次损坏：.bad 仍只保留第一份，不被覆盖
  writeFileSync(join(dir2, 'index.json'), '{broken-second', 'utf8');
  const refs5 = createImageRefs({
    dir: () => dir2,
    cfgOf: () => ({ roostHost: { imageRefs: { enabled: true } } }),
    now: () => BASE,
    log: () => {},
  });
  assert.equal(refs5.stats().entries, 0);
  assert.equal(readFileSync(bad, 'utf8'), '{broken-first', '.bad 最多一份');
  assert.deepEqual(readdirSync(dir2).filter((n) => n.endsWith('.tmp')), []);
});

/* ------------------------------------------------------------------ */
test('T5 rehydrate：本地文件仍在 → ok 且 fetcher 0 次调用（相对/绝对路径均可）', async (t) => {
  const f = setup(t);
  const sha = sha16Of(PNG);
  addRef(f.refs, 'm-local', { sha16: sha, path: `images/${sha}.png` });
  const imgDir = join(f.data, 'images');
  mkdirSync(imgDir, { recursive: true });
  const file = join(imgDir, `${sha}.png`);
  writeFileSync(file, PNG);
  let calls = 0;
  const fetcher = async () => { calls += 1; return PNG2; };
  const a = await f.refs.rehydrate({ path: file, fetcher });
  assert.equal(a.ok, true);
  assert.equal(a.path, file);
  assert.equal(calls, 0, '本地在绝不联网');
  const b = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher });
  assert.equal(b.ok, true);
  assert.equal(calls, 0);
});

/* ------------------------------------------------------------------ */
test('T6 rehydrate：缺图 + 注入 fetcher 同字节 → 参数正确、原子写回、sha 校验通过、prune 不删新文件', async (t) => {
  const f = setup(t);
  const sha = sha16Of(PNG);
  addRef(f.refs, 'm-miss', { sha16: sha, path: `images/${sha}.png` });
  const imgDir = join(f.data, 'images');
  const file = join(imgDir, `${sha}.png`);
  assert.equal(existsSync(file), false);
  const seen = [];
  const fetcher = async (args) => { seen.push(args); return PNG; };
  const r = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher });
  assert.equal(r.ok, true);
  assert.equal(r.path, file);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { appid: '1020', fileid: 'FILEID_SECRET_ABCD1234', timeoutMs: 15000, sha16: sha });
  assert.equal(existsSync(file), true, '已原子写回 images/<sha16>.png');
  assert.deepEqual(readFileSync(file), PNG);
  assert.deepEqual(readdirSync(imgDir), [`${sha}.png`], '原目录只新增该文件，无 .tmp 残留');
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const pr = f.refs.prune();
  assert.equal(pr.removed, 0);
  assert.equal(existsSync(file), true, 'prune 不删新文件');
  // 再次 rehydrate 本地已在 → 不再调 fetcher
  const again = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher });
  assert.equal(again.ok, true);
  assert.equal(seen.length, 1);
});

/* ------------------------------------------------------------------ */
test('T7 rehydrate 降级与安全：默认 rebuild-unavailable、sha-mismatch/bad-image 不落盘、异常捕获、no-ref', async (t) => {
  const f = setup(t);
  const sha = sha16Of(PNG);
  addRef(f.refs, 'm-safe', { sha16: sha, path: `images/${sha}.png` });
  const file = join(f.data, 'images', `${sha}.png`);

  // 默认 fetcher=null → rebuild-unavailable
  const d = await f.refs.rehydrate({ path: `images/${sha}.png` });
  assert.equal(d.ok, false);
  assert.equal(d.reason, 'rebuild-unavailable');
  assert.equal(existsSync(file), false);

  // 错字节（合法 PNG 魔数但内容不同）→ sha-mismatch，不写
  const wrong = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher: async () => PNG2 });
  assert.deepEqual(wrong, { ok: false, reason: 'sha-mismatch' });
  assert.equal(existsSync(file), false);

  // 非图 / 空 → bad-image，不写
  const bad1 = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher: async () => Buffer.from('not-an-image') });
  assert.deepEqual(bad1, { ok: false, reason: 'bad-image' });
  const bad2 = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher: async () => Buffer.alloc(0) });
  assert.deepEqual(bad2, { ok: false, reason: 'bad-image' });

  // 已有 0 字节占位文件也不被覆盖
  mkdirSync(join(f.data, 'images'), { recursive: true });
  writeFileSync(file, Buffer.alloc(0));
  const bad3 = await f.refs.rehydrate({ path: `images/${sha}.png`, fetcher: async () => PNG2 });
  assert.equal(bad3.ok, false);
  assert.equal(statSync(file).size, 0, '失败不覆盖已有文件');
  rmSync(file);

  // fetcher 抛超时 → 捕获返回 timeout，不冒泡
  const timeout = await f.refs.rehydrate({
    path: `images/${sha}.png`,
    fetcher: async () => { throw Object.assign(new Error('request timeout with secret'), { name: 'AbortError' }); },
  });
  assert.deepEqual(timeout, { ok: false, reason: 'timeout' });
  const other = await f.refs.rehydrate({
    path: `images/${sha}.png`,
    fetcher: async () => { throw new Error('boom FILEID_SECRET_ABCD1234'); },
  });
  assert.deepEqual(other, { ok: false, reason: 'fetch-failed' });

  // 无 ref → no-ref
  const nr = await f.refs.rehydrate({ path: 'images/0000000000000000.png', fetcher: async () => PNG });
  assert.deepEqual(nr, { ok: false, reason: 'no-ref' });
  assert.equal(f.logs.join('\n').includes('FILEID_SECRET_ABCD1234'), false);
});

/* ------------------------------------------------------------------ */
test('T8 旧数据兼容：无目录空 stats 不建目录、record 自动建、旧附件无参数不报错、ledger-read 结构不变', (t) => {
  const data = tempDir(t);
  const dir = join(data, 'image-refs');
  const logs = [];
  const refs = createImageRefs({
    dir: () => dir,
    cfgOf: () => ({ roostHost: { imageRefs: { enabled: true } } }),
    now: () => BASE,
    log: (m) => logs.push(m),
  });
  const s0 = refs.stats();
  assert.deepEqual(s0, { enabled: true, entries: 0, canRebuild: 0, bytes: 0 });
  assert.equal(existsSync(dir), false, '空目录 stats 不创建 image-refs');
  assert.deepEqual(Object.keys(s0).sort(), ['bytes', 'canRebuild', 'enabled', 'entries']);

  const noRef = refs.record({
    chatId: 'c1', msgId: 'old1',
    images: [{ url: 'https://multimedia.nt.qq.com.cn/download?appid=1020&rkey=ONLY_RKEY', data: PNG.toString('base64') }],
  });
  assert.deepEqual(noRef, { added: 0, skipped: 'no-ref' }, '缺 fileid 不报错不写入');
  assert.equal(existsSync(dir), false);

  const ok = refs.record({
    chatId: 'c1', msgId: 'new1',
    images: [{ appid: '1020', fileid: 'f_new', sha16: sha16Of(PNG), slot: 1, src: 'self', path: 'images/a.png' }],
  });
  assert.equal(ok.added, 1);
  assert.equal(existsSync(join(dir, 'index.json')), true, 'record 自动建目录并落快照');

  // 旧账本行附件结构不变（不含 appid/fileid 新字段）
  const rows = attachmentsOfRow({
    payload: JSON.stringify({
      attachments: [{ type: 'image', url: 'https://multimedia.nt.qq.com.cn/download?appid=1020&fileid=f1&rkey=r', width: 10, height: 20, size: 2048 }],
    }),
  });
  assert.deepEqual(rows, [{ kind: 'image', desc: '图片 10×20 2KB', url: 'https://multimedia.nt.qq.com.cn/download?appid=1020&fileid=f1&rkey=r' }]);
  assert.equal('fileid' in rows[0], false);
});

/* ------------------------------------------------------------------ */
test('T9 开关关零副作用：不建目录/不读不写/record no-op，热改下一轮生效、打开不回补旧消息', async (t) => {
  const f = setup(t, { enabled: false });
  assert.deepEqual(addRef(f.refs, 'off1'), { added: 0, skipped: 'disabled' });
  assert.deepEqual(f.refs.stats(), { enabled: false, entries: 0, canRebuild: 0, bytes: 0 });
  assert.equal(f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'off1', slot: 1 }), null);
  assert.equal(f.refs.lookupByPath('images/qq-x-1.png'), null);
  assert.deepEqual(f.refs.prune(), { removed: 0 });
  assert.equal((await f.refs.rehydrate({ path: 'images/qq-x-1.png' })).reason, 'no-ref');
  f.refs.dispose();
  assert.equal(existsSync(f.dir), false, '关态自始至终不建目录不写盘');

  // 热打开：只影响之后 record，不回溯之前 off1
  f.cfg.enabled = true;
  assert.equal(addRef(f.refs, 'on1').added, 1);
  assert.equal(f.refs.stats().entries, 1);
  assert.equal(f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'off1', slot: 1 }), null, '打开不回补旧消息');
  assert.equal(f.refs.lookup({ chatId: 'CHAT_SECRET_OPENID', msgId: 'on1', slot: 1 })?.appid, '1020');

  // 热关闭：之后 record 不再写，但目录/已有数据保留
  f.cfg.enabled = false;
  const before = readFileSync(f.indexFile, 'utf8');
  assert.deepEqual(addRef(f.refs, 'off2'), { added: 0, skipped: 'disabled' });
  assert.equal(readFileSync(f.indexFile, 'utf8'), before, '关态不写盘');
});

/* ------------------------------------------------------------------ */
test('T10 备份与迁移边界：WAL/tmp skip、主索引进备份、per-bot 迁移带走 image-refs', (t) => {
  assert.equal(shouldSkip('image-refs/wal.jsonl'), true);
  assert.equal(shouldSkip('image-refs/wal.compact.tmp'), true);
  assert.equal(shouldSkip('image-refs/index.json'), false, '主索引进备份');
  assert.equal(shouldSkip('bots/x/image-refs/wal.jsonl'), true);
  assert.equal(shouldSkip('bots/x/image-refs/wal.compact.tmp'), true);
  assert.equal(Migrate.SHARED_KEEP.includes('image-refs'), false, 'image-refs 不是共享保留目录');

  // 实际导出 + 恢复：index.json 在，WAL/tmp 不在
  const src = tempDir(t, 'roost-ir-bak-');
  writeFileSync(join(src, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  mkdirSync(join(src, 'image-refs'), { recursive: true });
  writeFileSync(join(src, 'image-refs', 'index.json'), JSON.stringify({ v: 1, updatedAt: BASE, entries: {} }), 'utf8');
  writeFileSync(join(src, 'image-refs', 'wal.jsonl'), '{"op":"put"}\n', 'utf8');
  writeFileSync(join(src, 'image-refs', 'wal.compact.tmp'), '{"op":"put"}\n', 'utf8');
  const out = tempDir(t, 'roost-ir-bak-out-');
  const exp = createBackup({ root: src, out, now: new Date('2026-12-20T03:00:00.000Z') });
  const target = tempDir(t, 'roost-ir-bak-target-');
  stageRestore({ zip: exp.file, root: target });
  const stage = join(target, '.restore');
  assert.equal(existsSync(join(stage, 'image-refs', 'index.json')), true, '主索引随备份恢复');
  assert.equal(existsSync(join(stage, 'image-refs', 'wal.jsonl')), false, 'WAL 不进备份');
  assert.equal(existsSync(join(stage, 'image-refs', 'wal.compact.tmp')), false, 'tmp 不进备份');

  // per-bot 迁移：image-refs 属于机器人数据随迁，不留在根共享区
  const root = tempDir(t, 'roost-ir-mig-');
  writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  writeFileSync(join(root, 'memory.json'), JSON.stringify({ list: [] }), 'utf8');
  mkdirSync(join(root, 'personas'), { recursive: true });
  writeFileSync(join(root, 'personas', '小栖.md'), '# 人格\n你好', 'utf8');
  mkdirSync(join(root, 'image-refs'), { recursive: true });
  writeFileSync(join(root, 'image-refs', 'index.json'), JSON.stringify({ v: 1, updatedAt: BASE, entries: {} }), 'utf8');
  writeFileSync(join(root, 'image-refs', 'wal.jsonl'), '', 'utf8');
  const pre = Migrate.precheckPerBotMigration({ root, botId: 'x' });
  assert.equal(pre.ok, true, pre.message);
  const r = Migrate.migratePerBot({ root, botId: 'x', now: new Date('2026-12-20T04:00:00.000Z') });
  assert.equal(r.ok, true, r.message);
  assert.equal(existsSync(join(root, 'bots', 'x', 'image-refs', 'index.json')), true, '随 bot 迁移');
  assert.equal(existsSync(join(root, 'image-refs')), false, '根目录不再保留');
});

/* ------------------------------------------------------------------ */
test('T11 端到端 payload→索引：顶层+引用图、payload 字段/值不变、slot/from 对应、重复幂等、stats 仅计数', async (t) => {
  const f = setup(t);
  const topUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1020&fileid=TOP_FILE_123&rkey=SECRET_RKEY';
  const quoteUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1021&fileid=QUOTE_FILE_456&rkey=Q_RKEY';
  const evt = {
    chat: { kind: 'group', chatId: 'CHAT_E2E' },
    sender: { openid: 'u1' },
    msgId: 'MSG_E2E',
    eventId: 'EVT_E2E',
    at: BASE,
    content: '看这两张图',
    attachments: [{ type: 'image', url: topUrl, contentType: 'image/png' }],
    elements: [{ type: 'quote', attachments: [{ type: 'image', url: quoteUrl, contentType: 'image/png' }] }],
  };
  const makeFetch = () => async (url) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    arrayBuffer: async () => (String(url).includes('QUOTE_FILE') ? PNG2 : PNG),
  });
  const rpc = async () => ({ bucket: 'member', level: '', role: '' });
  const withRefs = createPayloadBuilder({
    rpc, vision: () => true, maxImages: () => 4, fetchImpl: makeFetch(),
    dataDir: () => f.data, imageRefs: () => f.refs,
  });
  const without = createPayloadBuilder({
    rpc, vision: () => true, maxImages: () => 4, fetchImpl: makeFetch(),
    dataDir: () => f.data,
  });
  const pRef = await withRefs({ ...evt }, { send: async () => ({}) });
  const pOld = await without({ ...evt }, { send: async () => ({}) });
  assert.deepEqual(Object.keys(pRef).sort(), Object.keys(pOld).sort(), 'payload 字段集不变');
  assert.deepEqual(pRef.images, pOld.images, 'images 字段/值不变');
  assert.equal(pRef.rendered, pOld.rendered, 'rendered 不变');
  assert.equal(pRef.images.length, 2);
  assert.equal('imageRefs' in pRef, false, 'payload 不新增 imageRefs 字段');

  // 索引：2 条、slot/from 与 payload index/from 对应（entry.slot = index + 1）
  assert.equal(f.refs.stats().entries, 2);
  const top = f.refs.lookup({ chatId: 'CHAT_E2E', msgId: 'MSG_E2E', slot: 1 });
  const quote = f.refs.lookup({ chatId: 'CHAT_E2E', msgId: 'MSG_E2E', slot: 2 });
  assert.equal(top.src, 'self');
  assert.equal(top.appid, '1020');
  assert.equal(top.fileid, 'TOP_FILE_123');
  assert.equal(top.sha16, sha16Of(PNG));
  assert.equal(quote.src, 'quote');
  assert.equal(quote.appid, '1021');
  assert.equal(quote.fileid, 'QUOTE_FILE_456');
  assert.equal(quote.sha16, sha16Of(PNG2));
  const topImg = pRef.images.find((x) => x.from === 'self');
  const quoteImg = pRef.images.find((x) => x.from === 'quote');
  assert.equal(topImg.index + 1, top.slot);
  assert.equal(quoteImg.index + 1, quote.slot);
  assert.equal(top.path, `images/${topImg.name}`);
  assert.equal(quote.path, `images/${quoteImg.name}`);
  assert.equal(existsSync(join(f.data, top.path)), true);
  assert.equal(existsSync(join(f.data, quote.path)), true);

  // 索引文件无明文 chatId/msgId/rkey；stats 只计数不含 fileid
  const raw = readFileSync(f.indexFile, 'utf8');
  assert.equal(raw.includes('CHAT_E2E'), false);
  assert.equal(raw.includes('MSG_E2E'), false);
  assert.equal(raw.includes('SECRET_RKEY'), false);
  const st = f.refs.stats();
  assert.deepEqual(Object.keys(st).sort(), ['bytes', 'canRebuild', 'enabled', 'entries']);
  assert.equal(st.entries, 2);
  assert.equal(st.canRebuild, 2);
  assert.ok(st.bytes > 0);
  assert.equal(JSON.stringify(st).includes('TOP_FILE_123'), false);
  assert.equal(JSON.stringify(st).includes('images/'), false);

  // 同图同消息重复 build/record → 同 key 覆盖，不增条
  await withRefs({ ...evt }, { send: async () => ({}) });
  assert.equal(f.refs.stats().entries, 2, '重复 record 幂等不增条');
  const snap = JSON.parse(readFileSync(f.indexFile, 'utf8'));
  assert.equal(Object.keys(snap.entries).length, 2);

  // dispose flush 且不留 WAL/tmp
  f.refs.dispose();
  assert.equal(existsSync(f.walFile), false);
  assert.deepEqual(readdirSync(f.dir).filter((n) => n.endsWith('.tmp')), []);
});


/* ------------------------------------------------------------------ */
test('T12 采集失败隔离：imageRefs.record 抛错/异常不外抛、不改变 payload、日志脱敏', async (t) => {
  const data = tempDir(t);
  const logs = [];
  const badRefs = {
    record() {
      throw Object.assign(new Error('disk full FILEID_SECRET_ABCD1234'), { code: 'ENOSPC' });
    },
  };
  const build = createPayloadBuilder({
    rpc: async () => ({ bucket: 'member', level: '', role: '' }),
    vision: () => true, maxImages: () => 4,
    dataDir: () => data,
    imageRefs: () => badRefs,
    log: (m) => logs.push(String(m)),
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => PNG,
    }),
  });
  const evt = {
    chat: { kind: 'group', chatId: 'CHAT_FAIL' },
    sender: { openid: 'u1' },
    msgId: 'MSG_FAIL',
    at: BASE,
    content: '看图',
    attachments: [{ type: 'image', url: 'https://multimedia.nt.qq.com.cn/download?appid=1020&fileid=FAIL_FID&rkey=R', contentType: 'image/png' }],
  };
  const payload = await build(evt, { send: async () => ({}) });
  assert.equal(payload.images.length, 1, '记录失败不影响本轮取图');
  assert.ok(payload.images[0].data.length > 0);
  assert.match(payload.rendered, /发来一张图，已存到本地/);
  assert.ok(logs.some((m) => m.includes('ENOSPC')), '失败记 warn（仅错误码）');
  assert.equal(logs.join('\n').includes('FILEID_SECRET_ABCD1234'), false, '日志不含 fileid 原文');
  assert.equal(logs.join('\n').includes('FAIL_FID'), false);
  assert.equal(logs.join('\n').includes('disk full'), false, '不外泄原始错误 message');
});
