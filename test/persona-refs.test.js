/**
 * U41 批 A · 人格参考图素材存储单测（temp 目录夹具，不写真实 personas/）。
 * 覆盖 §5 S1–S8（另加 S9 坏图跳过）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  createPersonaRefs,
  sniffImageMime,
  MAX_REF_BYTES,
  MAX_REFS,
  MAX_REF_NOTE_CHARS,
} from '../src/persona-refs.js';

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngOf = (tag = 'a') => Buffer.concat([PNG_HEAD, Buffer.from(`IHDR-${tag}`, 'utf8')]);
const jpegOf = (tag = 'a') => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from(`JFIF-${tag}`, 'utf8'),
]);
const webpOf = (tag = 'a') => {
  const payload = Buffer.from(`VP8-${tag}`, 'utf8');
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(4 + payload.length, 4);
  head.write('WEBP', 8, 'ascii');
  return Buffer.concat([head, payload]);
};
const dataUrlOf = (mime, buf) => `data:${mime};base64,${buf.toString('base64')}`;
const sha16 = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);

function mk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-refs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return { dir, store: createPersonaRefs({ dataDir: dir }) };
}
const refDir = (dir, id) => join(dir, 'personas', '.refs', id);
const readIndex = (dir, id) => JSON.parse(readFileSync(join(refDir(dir, id), 'index.json'), 'utf8'));

test('S1 PNG 魔数接受并按内容寻址落盘（index.json 形状 + 原子写无 tmp 残留）', (t) => {
  const { dir, store } = mk(t);
  const buf = pngOf('s1');
  const r = store.upload('default', { buffer: buf, note: '正面立绘' });
  assert.equal(r.ok, true);
  const id = sha16(buf);
  assert.equal(r.image.id, id);
  assert.match(r.image.id, /^[0-9a-f]{16}$/);
  assert.equal(r.image.file, `${id}.png`);
  assert.equal(r.image.mime, 'image/png');
  assert.equal(r.image.bytes, buf.length);
  assert.equal(r.image.sha256, createHash('sha256').update(buf).digest('hex'));
  assert.equal(r.image.note, '正面立绘');
  assert.equal(r.image.reference, true);
  assert.equal(typeof r.image.at, 'number');

  const file = join(refDir(dir, 'default'), `${id}.png`);
  assert.equal(existsSync(file), true, '按内容寻址文件必须存在');
  assert.deepEqual(readFileSync(file), buf, '落盘字节应与上传一致');

  const idx = readIndex(dir, 'default');
  assert.equal(idx.v, 1);
  assert.equal(idx.images.length, 1);
  assert.equal(idx.images[0].id, id);
  assert.equal(idx.images[0].file, `${id}.png`);

  const names = readdirSync(refDir(dir, 'default'));
  assert.deepEqual(names.filter((n) => n.includes('.tmp')), [], '原子写不应留临时文件');

  /** note 超过 60 字截断；不认扩展名与 Content-Type：真实 PNG 字节配任意 dataURL 声明也按魔数落盘 */
  const r2 = store.upload('default', {
    dataUrl: dataUrlOf('image/webp', pngOf('note-long')),
    note: '字'.repeat(MAX_REF_NOTE_CHARS + 20),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.image.mime, 'image/png', 'mime 以魔数为准，不信 dataURL 声明');
  assert.equal(r2.image.file.endsWith('.png'), true);
  assert.equal(Array.from(r2.image.note).length, MAX_REF_NOTE_CHARS);
});

test('S2 JPEG / WebP 接受；GIF / SVG / 随机字节拒（不认扩展名与声明 mime）', (t) => {
  const { dir, store } = mk(t);
  const jpg = jpegOf('s2');
  const rj = store.upload('default', { buffer: jpg });
  assert.equal(rj.ok, true);
  assert.equal(rj.image.mime, 'image/jpeg');
  assert.equal(rj.image.file.endsWith('.jpg'), true);

  const webp = webpOf('s2');
  const rw = store.upload('default', { dataUrl: dataUrlOf('image/webp', webp) });
  assert.equal(rw.ok, true);
  assert.equal(rw.image.mime, 'image/webp');
  assert.equal(rw.image.file.endsWith('.webp'), true);

  const gif = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.from('gif-data')]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  const random = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
  for (const [name, buf] of [['GIF', gif], ['SVG', svg], ['随机字节', random]]) {
    const r = store.upload('default', { buffer: buf });
    assert.equal(r.ok, false, `${name} 必须被拒`);
    assert.equal(r.reason, 'bad_format');
    const r2 = store.upload('default', { dataUrl: dataUrlOf('image/png', buf) });
    assert.equal(r2.ok, false, `${name} 即使声明成 image/png 也必须被拒`);
  }
  assert.equal(sniffImageMime(gif), '');
  assert.equal(sniffImageMime(svg), '');
  assert.equal(store.list('default').length, 2, '只落了 JPEG 与 WebP 两张');
  assert.equal(existsSync(join(refDir(dir, 'default'), `${sha16(gif)}.png`)), false);
});

test('S3 解码后 >5MB 拒、空图拒；恰好 5MB 边界接受', (t) => {
  const { dir, store } = mk(t);
  const big = Buffer.concat([PNG_HEAD, Buffer.alloc(MAX_REF_BYTES - PNG_HEAD.length + 1)]);
  assert.equal(big.length, MAX_REF_BYTES + 1);
  const rBig = store.upload('default', { buffer: big });
  assert.equal(rBig.ok, false);
  assert.equal(rBig.reason, 'too_large');
  assert.equal(store.list('default').length, 0);
  assert.equal(existsSync(refDir(dir, 'default')), false, '拒收时不应建目录/落盘');

  const rEmpty = store.upload('default', { buffer: Buffer.alloc(0) });
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.reason, 'empty');
  const rEmptyUrl = store.upload('default', { dataUrl: 'data:image/png;base64,' });
  assert.equal(rEmptyUrl.ok, false);
  const rNoInput = store.upload('default', {});
  assert.equal(rNoInput.ok, false);

  const exact = Buffer.concat([PNG_HEAD, Buffer.alloc(MAX_REF_BYTES - PNG_HEAD.length)]);
  assert.equal(exact.length, MAX_REF_BYTES);
  const rExact = store.upload('default', { buffer: exact });
  assert.equal(rExact.ok, true, '恰好 5MB 应接受');
  assert.equal(rExact.image.bytes, MAX_REF_BYTES);
});

test('S4 第 9 张拒（每人上限 8）；满额时同图重复上传仍按去重成功', (t) => {
  const { store } = mk(t);
  const uploaded = [];
  for (let i = 0; i < MAX_REFS; i += 1) {
    const r = store.upload('default', { buffer: pngOf(`s4-${i}`) });
    assert.equal(r.ok, true, `第 ${i + 1} 张应成功`);
    uploaded.push(r.image);
  }
  assert.equal(store.list('default').length, MAX_REFS);
  const r9 = store.upload('default', { buffer: pngOf('s4-9') });
  assert.equal(r9.ok, false);
  assert.equal(r9.reason, 'limit');
  assert.equal(store.list('default').length, MAX_REFS);

  const rDup = store.upload('default', { buffer: pngOf('s4-0') });
  assert.equal(rDup.ok, true, '同图不占新名额');
  assert.equal(rDup.duplicate, true);
  assert.equal(rDup.image.id, uploaded[0].id);
  assert.equal(store.list('default').length, MAX_REFS);
});

test('S5 非法 personaId（../x、a/b、空等）一律拒，不在目录外落盘', (t) => {
  const { dir, store } = mk(t);
  const png = pngOf('s5');
  for (const bad of ['../x', 'a/b', '', '..', '.', 'x\\y', ' a', 'a ']) {
    assert.equal(store.upload(bad, { buffer: png }).ok, false, `upload 应拒 ${JSON.stringify(bad)}`);
    assert.deepEqual(store.list(bad), [], `list 应拒 ${JSON.stringify(bad)}`);
    assert.equal(store.save(bad, sha16(png), { note: 'x' }).ok, false);
    assert.equal(store.delete(bad, sha16(png)).ok, false);
    assert.equal(store.removeAll(bad).ok, false);
    assert.deepEqual(store.readRefsForTool(bad), []);
    assert.equal(store.readFileMeta(bad, sha16(png)), null);
  }
  assert.equal(existsSync(join(dir, 'personas', '.refs', 'x')), false, '不得越界创建目录');
  assert.equal(existsSync(join(dir, 'x')), false, '不得在 dataDir 根下创建目录');
  assert.equal(existsSync(join(dir, 'personas', '.refs')), false);
});

test('S6 同图重复上传不增条（内容寻址去重）', (t) => {
  const { dir, store } = mk(t);
  const buf = pngOf('s6');
  const r1 = store.upload('default', { buffer: buf, note: '旧备注' });
  const r2 = store.upload('default', { dataUrl: dataUrlOf('image/png', buf) });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.duplicate, true);
  assert.equal(r2.image.id, r1.image.id);
  assert.equal(store.list('default').length, 1, '同图只占 1 条');
  const files = readdirSync(refDir(dir, 'default')).filter((n) => n !== 'index.json');
  assert.equal(files.length, 1, '磁盘上也只留 1 份图');
  assert.equal(readIndex(dir, 'default').images.length, 1);
  /** 同图重复上传带新备注：只更新备注，不新增条目 */
  const r3 = store.upload('default', { buffer: buf, note: '新备注' });
  assert.equal(r3.ok, true);
  assert.equal(r3.image.note, '新备注');
  assert.equal(store.list('default').length, 1);
});

test('S7 reference:false 保留文件但工具视图不返回；重新打开恢复', (t) => {
  const { dir, store } = mk(t);
  const a = store.upload('default', { buffer: pngOf('s7-a'), note: '甲' }).image;
  const b = store.upload('default', { buffer: pngOf('s7-b'), note: '乙' }).image;
  const saved = store.save('default', a.id, { reference: false, note: '甲-隐藏' });
  assert.equal(saved.ok, true);
  assert.equal(saved.image.reference, false);
  assert.equal(saved.image.note, '甲-隐藏');
  assert.equal(existsSync(join(refDir(dir, 'default'), a.file)), true, '关闭参考不删文件');
  assert.equal(store.list('default').length, 2, '列表仍保留（面板可见）');

  const forTool = store.readRefsForTool('default', 3);
  assert.deepEqual(forTool.map((x) => x.id), [b.id], '工具视图只返回 reference !== false 的图');
  assert.equal(forTool[0].mime, 'image/png');
  assert.deepEqual(forTool[0].buffer, pngOf('s7-b'));

  /** limit 生效：恢复后 2 张，limit=1 只给 1 张；缺省 3 */
  store.save('default', a.id, { reference: true });
  assert.equal(store.readRefsForTool('default').length, 2);
  assert.equal(store.readRefsForTool('default', 1).length, 1);
  assert.equal(store.readRefsForTool('default', 1)[0].id, a.id);

  /** save 未知 imageId / 非法 imageId 拒 */
  assert.equal(store.save('default', 'deadbeefdeadbeef', { note: 'x' }).ok, false);
  assert.equal(store.save('default', '../x', { note: 'x' }).ok, false);
});

test('S8 delete 删文件+条目、removeAll 清目录、index.json 损坏返回空不抛', (t) => {
  const { dir, store } = mk(t);
  const a = store.upload('default', { buffer: pngOf('s8-a') }).image;
  const b = store.upload('default', { buffer: pngOf('s8-b') }).image;
  const del = store.delete('default', a.id);
  assert.equal(del.ok, true);
  assert.equal(existsSync(join(refDir(dir, 'default'), a.file)), false, '删图要删文件');
  assert.deepEqual(store.list('default').map((x) => x.id), [b.id], '元数据项同步移除');
  assert.equal(store.delete('default', a.id).ok, false, '重复删除返回 not_found');
  assert.equal(store.delete('default', '../x').ok, false);

  /** index.json 损坏：返回空列表、不抛；之后仍可继续上传重建索引 */
  writeFileSync(join(refDir(dir, 'default'), 'index.json'), '{broken json', 'utf8');
  assert.deepEqual(store.list('default'), []);
  assert.deepEqual(store.readRefsForTool('default'), []);
  assert.equal(store.readFileMeta('default', b.id), null);
  const again = store.upload('default', { buffer: pngOf('s8-c') });
  assert.equal(again.ok, true, '坏索引后可重新建立');
  assert.equal(store.list('default').length, 1);

  const rm = store.removeAll('default');
  assert.equal(rm.ok, true);
  assert.equal(rm.removed, true);
  assert.equal(existsSync(refDir(dir, 'default')), false, 'removeAll 清掉整个目录');
  assert.deepEqual(store.list('default'), []);
  assert.equal(store.removeAll('default').ok, true, '重复 removeAll 幂等');
});

test('S9 readRefsForTool 逐张复核：缺失 / 改坏魔数 / 越界文件跳过不抛；readFileMeta 同口径', (t) => {
  const { dir, store } = mk(t);
  const a = store.upload('default', { buffer: pngOf('s9-a') }).image;
  const b = store.upload('default', { buffer: pngOf('s9-b') }).image;
  const c = store.upload('default', { buffer: pngOf('s9-c') }).image;
  const base = refDir(dir, 'default');

  rmSync(join(base, a.file), { force: true });
  writeFileSync(join(base, b.file), Buffer.from('GIF89a-not-a-png'), 'utf8');

  const got = store.readRefsForTool('default', 5);
  assert.deepEqual(got.map((x) => x.id), [c.id], '坏图与缺失文件被跳过，不抛');
  assert.equal(store.readFileMeta('default', a.id), null);
  assert.equal(store.readFileMeta('default', b.id), null);
  const meta = store.readFileMeta('default', c.id);
  assert.equal(meta.mime, 'image/png', 'Content-Type 取魔数');
  assert.equal(meta.path, join(base, c.file));
  assert.equal(meta.id, c.id);

  /** 全部坏掉：返回空数组不抛 */
  writeFileSync(join(base, c.file), Buffer.from('not an image'), 'utf8');
  assert.deepEqual(store.readRefsForTool('default', 5), []);
});
