// 批21 · 230：写路径第二批收口（6 文件 13 处 writeFileAtomic）源码守卫 + 行为。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync,
  existsSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeSidecar, readSidecar } from '../src/sticker-manage.js';
import { writeUserModule } from '../src/autotelic-skills.js';
import { createDream } from '../src/dream.js';
import { createJournal } from '../src/journal.js';
import { createSelf } from '../src/self.js';
import { createPersonas } from '../src/personas.js';
import { createStickers, UNCATEGORIZED } from '../src/stickers.js';
import { createStickerSync, SYNC_DEFAULTS } from '../src/sticker-sync.js';
import { buildScriptApi } from '../src/ext-script-perms.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TARGETS = [
  'ts-src/autotelic-skills.ts',
  'ts-src/ext-script-perms.ts',
  'ts-src/dream.ts',
  'ts-src/sticker-manage.ts',
  'ts-src/sticker-sync.ts',
  'ts-src/personas.ts',
];

const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 系统回收 */ } };

/** 递归收集目录下残留的原子写 tmp 文件（`.xxx.pid.rand.tmp`） */
function tmpFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.tmp')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function png(w, h, bytes) {
  const b = Buffer.alloc(Math.max(bytes, 33), 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12);
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

test('源码守卫：6 文件不再直接 writeFileSync，node:fs import 不含 writeFileSync', () => {
  for (const rel of TARGETS) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\bwriteFileSync\s*\(/, `${rel} 不应再有直接 writeFileSync 调用`);
    const m = src.match(/import\s*\{([^}]*)\}\s*from\s*['"]node:fs['"]/);
    assert.ok(m, `${rel} 应保留 node:fs 具名 import`);
    assert.ok(!/\bwriteFileSync\b/.test(m[1]), `${rel} 的 node:fs import 不应含 writeFileSync`);
  }
});

test('sticker-manage.writeSidecar：写标签/说明正确、无 tmp 残留、空标签删文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b21-sidecar-'));
  try {
    const abs = join(dir, '猫.png');
    writeFileSync(abs, 'img');
    const r = writeSidecar(abs, ['开心', '开心', '猫'], '周末');
    assert.deepEqual(r, { ok: true, tags: ['开心', '猫'], note: '周末' });
    const f = `${abs}.tags`;
    assert.equal(readFileSync(f, 'utf8'), '开心, 猫; 周末\n');
    assert.deepEqual(readSidecar(abs), { tags: ['开心', '猫'], note: '周末' });
    assert.deepEqual(tmpFiles(dir), [], '写入后不应残留 .tmp');

    // 覆盖写同样原子、无残留
    const r2 = writeSidecar(abs, [], '只有说明');
    assert.deepEqual(r2, { ok: true, tags: [], note: '只有说明' });
    assert.equal(readFileSync(f, 'utf8'), '; 只有说明\n');
    assert.deepEqual(tmpFiles(dir), []);

    // 空标签 + 空说明 → 删文件（既有行为）
    const r3 = writeSidecar(abs, [], '');
    assert.deepEqual(r3, { ok: true, tags: [], note: '' });
    assert.equal(existsSync(f), false, '空侧车文件应被删除');
    assert.deepEqual(tmpFiles(dir), []);
  } finally { cleanup(dir); }
});

test('autotelic-skills.writeUserModule：成功写 index.mjs 无 tmp 残留，非法输入仍拒', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b21-mod-'));
  try {
    const code = 'export default { name: "ok" }';
    const r = writeUserModule({ dir, id: 'ok-mod', code });
    assert.equal(r.ok, true);
    assert.equal(r.file, join(dir, 'ok-mod', 'index.mjs'));
    assert.equal(typeof r.note, 'string');
    assert.equal(readFileSync(r.file, 'utf8'), code);
    assert.deepEqual(tmpFiles(dir), [], '写模块后不应残留 .tmp');

    assert.equal(writeUserModule({ dir, id: '../evil', code }).ok, false, '坏 id');
    assert.equal(writeUserModule({ dir, id: 'no-def', code: 'const x = 1' }).ok, false, '缺 default');
    assert.equal(writeUserModule({ dir, id: 'imp', code: 'import fs from "node:fs"; export default {}' }).ok, false, '禁 import');
    assert.deepEqual(tmpFiles(dir), []);
  } finally { cleanup(dir); }
});

test('dream：写日记 md 内容完整且无 tmp 残留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b21-dream-'));
  const prev = process.env.DSH_ROOST_DATA;
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  process.env.DSH_ROOST_DATA = data;
  const j = createJournal({ file: join(data, 'j.sqlite') });
  try {
    const day = '2026-12-21';
    const base = Date.parse(`${day}T10:00:00`);
    j.add({ id: 'a', at: base, chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '今天聊了搬家' });
    j.add({ id: `day:${day}:g1`, at: base + 1000, chatId: 'g1', role: 'digest', kind: 'digest', text: '甲说下个月搬到上海' });
    const d = createDream({
      journal: j, self: createSelf(),
      generate: async () => JSON.stringify({ reflection: ['先问一句'], tomorrow: [] }),
      now: () => base + 3600_000,
    });
    const r = await d.run({ day });
    assert.equal(r.ok, true, r.reason);
    const file = join(data, 'dreams', `${day}.md`);
    const md = readFileSync(file, 'utf8');
    assert.ok(md.includes('# 梦 · 2026-12-21'));
    assert.ok(md.includes('甲说下个月搬到上海'));
    assert.ok(md.includes('先问一句'));
    assert.deepEqual(tmpFiles(join(data, 'dreams')), [], '写日记后不应残留 .tmp');
  } finally {
    try { j.close(); } catch {}
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    cleanup(dir);
  }
});

test('personas：删除批次 manifest/备份完整无 tmp，撤销可恢复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b21-persona-'));
  try {
    const p = createPersonas({ dataDir: dir });
    p.save('b21a', '---\nlabel: 甲\n---\nA');
    p.save('b21b', '---\nlabel: 乙\n---\nB');

    const r = p.removeMany(['b21a', 'b21b']);
    assert.equal(r.ok, true);
    assert.deepEqual(r.removed.sort(), ['b21a', 'b21b']);
    assert.ok(r.batch);
    const bdir = join(dir, 'personas', '.backup', r.batch);
    const man = JSON.parse(readFileSync(join(bdir, 'manifest.json'), 'utf8'));
    assert.equal(man.items.length, 2);
    assert.equal(readFileSync(join(bdir, 'b21a.md'), 'utf8'), '---\nlabel: 甲\n---\nA');
    assert.equal(readFileSync(join(bdir, 'b21b.md'), 'utf8'), '---\nlabel: 乙\n---\nB');
    assert.deepEqual(tmpFiles(join(dir, 'personas', '.backup')), [], '批次目录不应残留 .tmp');

    // 制造冲突文件后撤销：冲突留底走原子写，恢复原文
    writeFileSync(join(dir, 'personas', 'b21a.md'), '新内容');
    const u = p.undoBatch(r.batch);
    assert.deepEqual(u.restored.sort(), ['b21a', 'b21b']);
    assert.equal(readFileSync(join(dir, 'personas', 'b21a.md'), 'utf8'), '---\nlabel: 甲\n---\nA');
    assert.equal(readFileSync(join(dir, 'personas', 'b21b.md'), 'utf8'), '---\nlabel: 乙\n---\nB');
    const cfile = join(dir, 'personas', '.backup', `${r.batch}-undo`, 'b21a.md');
    assert.equal(readFileSync(cfile, 'utf8'), '新内容', '冲突留底保留旧目标内容');
    assert.deepEqual(tmpFiles(join(dir, 'personas')), [], '撤销后不应残留 .tmp');
  } finally { cleanup(dir); }
});

test('sticker-sync：apply 与 absorbOne 写 .tags 内容不变且无 tmp 残留', () => {
  const root = mkdtempSync(join(tmpdir(), 'roost-b21-sync-'));
  try {
    mkdirSync(join(root, 'images'), { recursive: true });
    writeFileSync(join(root, 'images', 'aa11.png'), png(240, 240, 100 * 1024));
    writeFileSync(join(root, 'images', 'msg-1.png'), png(240, 240, 80 * 1024));
    const stickers = createStickers({ dataDir: root, cacheMs: 0 });
    const sync = createStickerSync({ dataDir: root, stickers });

    const r = sync.apply({}, { picks: [{ name: 'aa11.png', folder: '开心', tags: '开心, 猫' }] });
    assert.equal(r.ok, true);
    assert.equal(r.copied, 1);
    const dir = join(stickers.dir({}), '开心');
    assert.equal(readFileSync(join(dir, '开心_猫.png.tags'), 'utf8'), '开心, 猫');

    const a = sync.absorbOne(join(root, 'images', 'msg-1.png'), SYNC_DEFAULTS, { source: '私聊 1', stickersCfg: {} });
    assert.equal(a.ok, true, a.reason);
    const side = readFileSync(join(root, 'stickers', UNCATEGORIZED, '偷.png.tags'), 'utf8');
    assert.equal(side, '; 偷来的（私聊 1）');
    assert.deepEqual(tmpFiles(join(root, 'stickers')), [], '侧车写后不应残留 .tmp');
  } finally { cleanup(root); }
});

test('ext-script-perms dataFs.write：原子写返回绝对路径、无 tmp 残留、越界仍抛', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'roost-b21-fs-'));
  try {
    const api = buildScriptApi({ id: 'b21fs', perms: ['fs:data'], dataDir });
    const abs = api.fs.write('sub/a.txt', '你好');
    assert.equal(abs, join(dataDir, 'scripts-data', 'b21fs', 'sub', 'a.txt'));
    assert.equal(readFileSync(abs, 'utf8'), '你好');
    assert.equal(api.fs.write('empty.txt', null), join(dataDir, 'scripts-data', 'b21fs', 'empty.txt'));
    assert.equal(readFileSync(join(dataDir, 'scripts-data', 'b21fs', 'empty.txt'), 'utf8'), '');
    assert.deepEqual(tmpFiles(join(dataDir, 'scripts-data')), []);
    assert.throws(() => api.fs.write('../escape.txt', 'x'), /只能读写自己的数据目录/);
  } finally { cleanup(dataDir); }
});
