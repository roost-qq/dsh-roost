/**
 * 116 · U12 批 2：快照式完整备份（`ts-src/snapshot.ts`）。
 *
 * 覆盖：清单/ID/拷贝内容与 sha256、跳过 SKIP 与 snapshots 自身、sqlite
 * `VACUUM INTO`、空目录/无数据、非法 id 与损坏快照拒绝、symlink 快照目录拒绝、
 * 失败清理、保留策略（keep/maxBytes/pending 保护）、同秒不覆盖与单飞、
 * 异步让出事件循环、per-bot 数据目录范围。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSnapshot, getSnapshotJob, listSnapshots, pruneSnapshots, readSnapshot,
  resolveSnapshotDir, scheduleRollback,
} from '../src/snapshot.js';
import { dataDir, setActiveBotId } from '../src/config.js';

const fixedNow = new Date('2026-12-17T03:00:00.000Z');
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function temp(t, prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return d;
}

function makeRoot(t, files = { 'config.json': '{"server":{"port":17321}}' }) {
  const root = temp(t, 'roost-snap-root-');
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  }
  return root;
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

test('S1 创建快照：目录/ID/清单字段/拷贝内容与 sha256 正确', async (t) => {
  const root = makeRoot(t, {
    'config.json': '{"server":{"port":17321}}',
    'memory.json': '{"global":[]}',
    'persons/a.txt': 'hello-快照',
  });
  const m = await createSnapshot({ root, now: fixedNow, version: '1.4.13', botId: 'b1', prune: false });
  assert.match(m.id, /^manual-\d{8}-\d{6}-[0-9a-f]{8}$/, 'id 形状 manual-YYYYMMDD-HHmmss-8hex');
  assert.equal(m.id, `manual-20261217-030000-${m.id.slice(-8)}`);
  assert.equal(m.kind, 'manual');
  assert.equal(m.label, '手动完整备份');
  assert.equal(m.createdAt, fixedNow.getTime());
  assert.equal(m.version, '1.4.13');
  assert.equal(m.botId, 'b1');
  assert.equal(m.complete, true);
  assert.equal(m.files, 3);
  assert.equal(m.bytes, Buffer.byteLength('{"server":{"port":17321}}') + Buffer.byteLength('{"global":[]}') + Buffer.byteLength('hello-快照'));

  const dir = resolveSnapshotDir(root, m.id);
  assert.ok(existsSync(join(dir, 'snapshot.json')));
  const disk = readJson(join(dir, 'snapshot.json'));
  assert.deepEqual(disk, m, '落盘清单与返回值一致');
  assert.equal(readFileSync(join(dir, 'persons', 'a.txt'), 'utf8'), 'hello-快照');
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), '{"server":{"port":17321}}');

  const byRel = new Map(m.entries.map((e) => [e.rel, e]));
  assert.equal(byRel.get('persons/a.txt').size, Buffer.byteLength('hello-快照'));
  assert.equal(byRel.get('persons/a.txt').sha256, sha256('hello-快照'));
  assert.equal(byRel.get('config.json').sha256, sha256('{"server":{"port":17321}}'));
  assert.equal(byRel.get('memory.json').sha256, sha256('{"global":[]}'));

  const list = listSnapshots(root);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, m.id);
  assert.equal(list[0].files, 3);
  assert.equal(list[0].bytes, m.bytes);
  assert.deepEqual(readSnapshot(root, m.id), m);
});

test('S2 跳过 SKIP 项与 snapshots 自身，symlink 记入 skipped', async (t) => {
  const root = makeRoot(t, {
    'config.json': '{"server":{"port":17321}}',
    'data.txt': 'keep',
    'logs/a.log': 'log',
    'tmp/x.tmp': 'tmp',
    'secrets/s.json': '{"token":"SECRET"}',
    'node_modules/pkg/index.js': 'module',
    '.restore/x.txt': 'stage',
    '.rollback-pending.json': '{"snapshotId":"x"}',
    'journal.sqlite-wal': 'wal',
    'journal.sqlite-shm': 'shm',
    'foo.tmp': 'tmp',
    'onnx-runtime/blob': 'onnx',
  });
  const first = await createSnapshot({ root, now: new Date('2026-12-17T03:00:01.000Z'), prune: false });
  const second = await createSnapshot({ root, now: new Date('2026-12-17T03:00:02.000Z'), prune: false });
  assert.equal(first.files, 2);
  assert.equal(second.files, 2, '第二次快照不能把第一份快照拷进去');
  const rels = second.entries.map((e) => e.rel).sort();
  assert.deepEqual(rels, ['config.json', 'data.txt']);

  const dir = resolveSnapshotDir(root, second.id);
  assert.equal(existsSync(join(dir, 'backups')), false, '快照里不能有 backups/');
  assert.equal(existsSync(join(dir, 'logs')), false);
  assert.equal(existsSync(join(dir, 'secrets')), false);
  assert.equal(existsSync(join(dir, 'node_modules')), false);
  assert.equal(existsSync(join(dir, '.restore')), false);
  assert.equal(existsSync(join(dir, '.rollback-pending.json')), false);
  assert.equal(existsSync(join(dir, 'journal.sqlite-wal')), false);

  /** symlink 跳过并记 skipped（环境不支持创建符号链接则跳过这一段） */
  const outside = temp(t, 'roost-snap-out-');
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE');
  let linked = true;
  try {
    symlinkSync(outside, join(root, 'linkdir'), 'junction');
  } catch {
    try { symlinkSync(join(outside, 'secret.txt'), join(root, 'linkfile')); } catch { linked = false; }
  }
  if (linked) {
    const third = await createSnapshot({ root, now: new Date('2026-12-17T03:00:03.000Z'), prune: false });
    assert.equal(third.entries.some((e) => e.rel.startsWith('link')), false, 'symlink 不进快照');
    assert.ok(third.skipped.some((s) => s.includes('link')), `skipped 要记录 symlink：${JSON.stringify(third.skipped)}`);
    const d3 = resolveSnapshotDir(root, third.id);
    assert.equal(existsSync(join(d3, 'linkdir')), false);
  }
});

test('S3 sqlite 用 VACUUM INTO：运行中 WAL 未 checkpoint 的数据也在快照里', async (t) => {
  const sqlite = process.getBuiltinModule?.('node:sqlite');
  if (!sqlite) { t.skip('当前 Node 没有 node:sqlite'); return; }
  const root = makeRoot(t);
  const dbFile = join(root, 'journal.sqlite');
  const db = new sqlite.DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, text TEXT)');
  db.prepare('INSERT INTO t (id, text) VALUES (?, ?)').run(1, '未 checkpoint 的行');
  /** 故意不 close：运行中创建快照，验证不是直接 copy 运行库 */
  try {
    const m = await createSnapshot({ root, now: fixedNow, prune: false });
    const dir = resolveSnapshotDir(root, m.id);
    assert.equal(existsSync(join(dir, 'journal.sqlite-wal')), false, '快照里不能带 -wal');
    assert.equal(existsSync(join(dir, 'journal.sqlite-shm')), false, '快照里不能带 -shm');
    const ro = new sqlite.DatabaseSync(join(dir, 'journal.sqlite'), { readOnly: true });
    try {
      const row = ro.prepare('SELECT text FROM t WHERE id = 1').get();
      assert.equal(row.text, '未 checkpoint 的行', '快照必须包含已提交行');
    } finally {
      ro.close();
    }
  } finally {
    db.close();
  }
});

test('S4 无数据/空目录：拒绝创建且不留半成品；list/prune 安全返回空', async (t) => {
  const empty = temp(t, 'roost-snap-empty-');
  await assert.rejects(
    () => createSnapshot({ root: empty, now: fixedNow }),
    /config\.json/,
    '空目录没有 config.json 应明确拒绝',
  );
  assert.deepEqual(listSnapshots(empty), []);
  assert.deepEqual(pruneSnapshots(empty, { keep: 1 }), { removed: [], kept: [] });
  assert.equal(existsSync(join(empty, 'backups', 'snapshots')), false, '失败不应留下快照根');
  assert.equal(getSnapshotJob(), null, '失败后单飞状态要清');

  const noDir = join(empty, 'does-not-exist');
  assert.deepEqual(listSnapshots(noDir), []);
  assert.deepEqual(pruneSnapshots(noDir), { removed: [], kept: [] });
});

test('S5 非法 id / 缺 config.json / 非白名单前缀全部拒绝', async (t) => {
  const root = makeRoot(t);
  for (const bad of [
    '', '../x', 'manual-20261217-030000-abcdef12/..', '/abs', 'C:/x',
    'manual-20261217-030000-abcdef12\\x', 'evil-20261217-030000-abcdef12',
    'manual-20261217-030000-zzzzzzzz', 'manual-20261217-030000-abcdef1',
  ]) {
    assert.throws(() => resolveSnapshotDir(root, bad), /不合法|不存在/, `应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(readSnapshot(root, bad), null);
    assert.throws(() => scheduleRollback(root, bad), /不合法|不存在/, `预约也应拒绝 ${JSON.stringify(bad)}`);
  }

  /** 目录名合法、有 snapshot.json 但缺 config.json → resolve 拒 */
  const m = await createSnapshot({ root, now: fixedNow, prune: false });
  const dir = resolveSnapshotDir(root, m.id);
  rmSync(join(dir, 'config.json'));
  assert.throws(() => resolveSnapshotDir(root, m.id), /config\.json/);
  assert.equal(readSnapshot(root, m.id), null, '损坏快照不进 readSnapshot');
  assert.equal(listSnapshots(root).length, 0, '损坏快照不进列表');
});

test('S6 快照目录被换成 symlink/junction 时拒绝（环境支持时）', async (t) => {
  const root = makeRoot(t);
  const m = await createSnapshot({ root, now: fixedNow, prune: false });
  const dir = resolveSnapshotDir(root, m.id);
  const outside = temp(t, 'roost-snap-out-');
  mkdirSync(join(outside, 'config.json'), { recursive: true });
  rmSync(dir, { recursive: true, force: true });
  try {
    symlinkSync(outside, dir, 'junction');
  } catch {
    try { symlinkSync(outside, dir); } catch { t.skip('当前环境不能创建 junction/符号链接'); return; }
  }
  assert.throws(() => resolveSnapshotDir(root, m.id), /不是普通目录|越出|快照/);
  assert.equal(readSnapshot(root, m.id), null);
  assert.equal(listSnapshots(root).length, 0);
});

test('S7 创建失败清理：写盘抛 ENOSPC 时无可见快照、无 .partial-* 残留', async (t) => {
  const root = makeRoot(t, {
    'config.json': '{"server":{"port":17321}}',
    'a.txt': 'A',
    'b.txt': 'B',
  });
  let writes = 0;
  await assert.rejects(
    () => createSnapshot({
      root, now: fixedNow,
      writeImpl: async (p, buf) => {
        writes += 1;
        if (writes >= 2) {
          const e = new Error('no space left on device');
          e.code = 'ENOSPC';
          throw e;
        }
        const { writeFile } = await import('node:fs/promises');
        await writeFile(p, buf);
      },
    }),
    /ENOSPC|no space/,
  );
  assert.equal(listSnapshots(root).length, 0, '失败不产生可见快照');
  const snapBase = join(root, 'backups', 'snapshots');
  const leftovers = existsSync(snapBase) ? readdirSync(snapBase).filter((n) => n.startsWith('.partial-')) : [];
  assert.deepEqual(leftovers, [], '不得残留 .partial-*');
  assert.equal(getSnapshotJob(), null, '失败后单飞状态释放');
});

test('S8 pruneSnapshots：keep 保留最新 N 份、按时间删最旧', async (t) => {
  const root = makeRoot(t);
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const m = await createSnapshot({
      root, now: new Date(Date.UTC(2026, 11, 17, 3, 0, i)), prune: false,
    });
    ids.push(m.id);
  }
  assert.equal(listSnapshots(root).length, 4);
  const r = pruneSnapshots(root, { keep: 2 });
  assert.equal(r.removed.length, 2);
  assert.deepEqual(r.removed.slice().sort(), ids.slice(0, 2).sort(), '删的是最旧两份');
  const left = listSnapshots(root).map((s) => s.id);
  assert.deepEqual(left, [ids[3], ids[2]], '列表按时间倒序且最新两份保留');
  for (const gone of ids.slice(0, 2)) {
    assert.equal(existsSync(join(root, 'backups', 'snapshots', gone)), false);
  }
});

test('S9 pruneSnapshots：maxBytes 生效且不删最新 / pending 引用的快照', async (t) => {
  const root = makeRoot(t, { 'config.json': '{"pad":"' + 'x'.repeat(200) + '"}' });
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const m = await createSnapshot({
      root, now: new Date(Date.UTC(2026, 11, 17, 3, 0, i)), prune: false,
    });
    ids.push(m.id);
  }
  /** 预约最旧那份为回滚目标：它必须被保护，即使 keep=1 / maxBytes 极小 */
  scheduleRollback(root, ids[0]);
  const r = pruneSnapshots(root, { keep: 1, maxBytes: 1 });
  const left = listSnapshots(root).map((s) => s.id);
  assert.ok(left.includes(ids[0]), 'pending 引用的快照不删');
  assert.ok(left.includes(ids[2]), '最新一份永不删');
  assert.equal(left.includes(ids[1]), false, '中间的应被删除');
  assert.deepEqual(r.removed, [ids[1]]);
});

test('S10 同秒两次创建不覆盖；并发第二个返回 SNAPSHOT_BUSY；job 状态可见', async (t) => {
  const root = makeRoot(t, {
    'config.json': '{"server":{"port":17321}}',
    'a.txt': 'A',
    'b.txt': 'B',
  });
  const a = await createSnapshot({ root, now: fixedNow, prune: false });
  const b = await createSnapshot({ root, now: fixedNow, prune: false });
  assert.notEqual(a.id, b.id, '同秒不能覆盖，id 必须不同');
  assert.ok(existsSync(join(root, 'backups', 'snapshots', a.id)));
  assert.ok(existsSync(join(root, 'backups', 'snapshots', b.id)));

  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = createSnapshot({
    root, now: new Date('2026-12-17T04:00:00.000Z'), prune: false,
    writeImpl: async (p, buf) => {
      await gate;
      const { writeFile } = await import('node:fs/promises');
      await writeFile(p, buf);
    },
  });
  const job = getSnapshotJob();
  assert.ok(job && job.running === true, '运行中 snapshotJob 可见');
  await assert.rejects(
    () => createSnapshot({ root, now: fixedNow, prune: false }),
    (e) => e?.code === 'SNAPSHOT_BUSY' && /还在进行/.test(e.message),
  );
  release();
  const done = await slow;
  assert.match(done.id, /^manual-20261217-040000-/);
  assert.equal(getSnapshotJob(), null, '完成后 snapshotJob 回到 null');
});

test('S11 异步拷贝让出事件循环（不长时间卡死收发）', async (t) => {
  const files = { 'config.json': '{"server":{"port":17321}}' };
  for (let i = 0; i < 30; i++) files[`many/f${i}.txt`] = `data-${i}`;
  const root = makeRoot(t, files);
  let ticked = false;
  setTimeout(() => { ticked = true; }, 0);
  await createSnapshot({ root, now: fixedNow, prune: false });
  assert.equal(ticked, true, '快照拷贝期间定时器/事件循环必须能跑');
});

test('S12 per-bot 范围：快照只含当前 dataDir，不含 sibling bot 与共享目录', async (t) => {
  const base = temp(t, 'roost-snap-bot-');
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = base;
  t.after(() => {
    setActiveBotId('');
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
  });
  setActiveBotId('b1');
  const b1 = dataDir();
  writeFileSync(join(b1, 'config.json'), '{"bot":"b1"}');
  writeFileSync(join(b1, 'b1.txt'), 'B1');
  const b2 = join(base, 'bots', 'b2');
  mkdirSync(b2, { recursive: true });
  writeFileSync(join(b2, 'config.json'), '{"bot":"b2"}');
  writeFileSync(join(b2, 'b2.txt'), 'B2');
  mkdirSync(join(base, 'extensions', 'ext'), { recursive: true });
  writeFileSync(join(base, 'extensions', 'ext', 'x.js'), 'shared');

  const m = await createSnapshot({ root: b1, now: fixedNow, prune: false });
  assert.ok(existsSync(join(b1, 'backups', 'snapshots', m.id)));
  assert.deepEqual(m.entries.map((e) => e.rel).sort(), ['b1.txt', 'config.json']);
  const dir = resolveSnapshotDir(b1, m.id);
  assert.equal(existsSync(join(dir, 'b2.txt')), false);
  assert.equal(existsSync(join(dir, 'extensions')), false);
});
