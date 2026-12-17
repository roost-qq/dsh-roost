/**
 * U40 批 A · 人格补全存储与行级动作单测（temp 目录夹具，不写真实 personas/）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  createPersonaSupplementStore,
  applyLineAction,
  formatSupplementBlocks,
  assertSafePersonaId,
  isSafePersonaId,
  cleanSupplementSingleLine,
  normalizeSupplementText,
  checkSupplementLimits,
  MAX_SUPPLEMENT_CHARS,
  MAX_SUPPLEMENT_LINES,
  MAX_SUPPLEMENT_LINE_CHARS,
  SUPPLEMENT_HISTORY_MAX,
} from '../src/persona-supplement.js';

function mkStore(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-supp-'));
  let t = opts.now ?? 1_700_000_000_000;
  const store = createPersonaSupplementStore({
    dataDir: dir,
    now: () => (typeof opts.now === 'function' ? opts.now() : t),
  });
  return {
    dir,
    store,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    tick: (ms = 1000) => { t += ms; },
  };
}

test('存储：append 追加到全局补全文件，不改 personas/<id>.md 一字节', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const orig = '---\nname: 默认\n---\n正文\n';
  mkdirSync(join(r.dir, 'personas'), { recursive: true });
  writeFileSync(join(r.dir, 'personas', 'default.md'), orig, 'utf8');

  const res = r.store.apply({ personaId: 'default', action: 'append', content: '不要用「好的呢」，改成「嗯」', actor: 'u1' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.scope, 'persona');
  assert.match(res.message, /下轮生效/);

  const file = join(r.dir, 'personas', '.supplements', 'default.md');
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(file, 'utf8'), '不要用「好的呢」，改成「嗯」\n');
  assert.equal(r.store.read('default'), '不要用「好的呢」，改成「嗯」');
  assert.equal(readFileSync(join(r.dir, 'personas', 'default.md'), 'utf8'), orig, '原人格文件不得改动');
});

test('存储：append 按整行去重，重复行 no-op 且不写历史', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '少用感叹号' });
  const again = r.store.apply({ personaId: 'default', action: 'append', content: '  少用感叹号  ' });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.match(again.message, /已有这个约定/);
  assert.equal(r.store.history('default').length, 1);
});

test('存储：edit 唯一行匹配成功改写', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '旧规则' });
  r.store.apply({ personaId: 'default', action: 'append', content: '另一条' });
  const res = r.store.apply({ personaId: 'default', action: 'edit', previous: '旧规则', content: '新规则' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(r.store.read('default'), '新规则\n另一条');
});

test('存储：edit/remove 缺行、多行重复、空 previous 均拒', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'replace', content: '重复行\n重复行\n唯一行' });
  for (const act of [
    { action: 'edit', previous: '不存在', content: 'x' },
    { action: 'remove', previous: '不存在' },
    { action: 'edit', previous: '重复行', content: 'x' },
    { action: 'remove', previous: '重复行' },
    { action: 'edit', previous: '   ', content: 'x' },
    { action: 'remove', previous: '' },
  ]) {
    const res = r.store.apply({ personaId: 'default', ...act });
    assert.equal(res.ok, false, JSON.stringify(act));
    assert.match(res.message, /找不到唯一对应的原规则/);
  }
  assert.equal(r.store.read('default'), '重复行\n重复行\n唯一行');
});

test('存储：remove 唯一行成功；删空后删除文件', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '只此一条' });
  const file = r.store.filePathOf('default', 'persona');
  assert.equal(existsSync(file), true);
  const res = r.store.apply({ personaId: 'default', action: 'remove', previous: '只此一条' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(existsSync(file), false, '空内容应删除文件');
  assert.equal(r.store.read('default'), '');
});

test('存储：replace 多行逐行清洗（CRLF/控制字符/连续空白/空行）', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const raw = '第一行\r\n\r\n  第二行\u0007   带\t空白  \r\n第三行\r第四行\n';
  const res = r.store.apply({ personaId: 'default', action: 'replace', content: raw });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(r.store.read('default'), '第一行\n第二行 带 空白\n第三行\n第四行');
});

test('存储：replace 空内容拒绝；clear 清空并删文件；skip 不变更', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '规则一' });
  const emptyReplace = r.store.apply({ personaId: 'default', action: 'replace', content: ' \n \u0001 ' });
  assert.equal(emptyReplace.ok, false);
  assert.match(emptyReplace.message, /内容不能为空/);

  const skip = r.store.apply({ personaId: 'default', action: 'skip' });
  assert.equal(skip.ok, true);
  assert.equal(skip.changed, false);
  assert.match(skip.message, /没有需要写入的新约定/);
  assert.equal(r.store.read('default'), '规则一');

  const clear = r.store.apply({ personaId: 'default', action: 'clear' });
  assert.equal(clear.ok, true);
  assert.equal(clear.changed, true);
  assert.equal(existsSync(r.store.filePathOf('default', 'persona')), false);
});

test('限额：超行数 / 超单行 / 超总字数均拒绝且不写', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const overLines = Array.from({ length: MAX_SUPPLEMENT_LINES + 1 }, (_, i) => `行${i + 1}`).join('\n');
  const a = r.store.apply({ personaId: 'default', action: 'replace', content: overLines });
  assert.equal(a.ok, false);
  assert.match(a.message, new RegExp(`${MAX_SUPPLEMENT_LINES} 条`));
  assert.equal(r.store.read('default'), '');

  const overLine = '字'.repeat(MAX_SUPPLEMENT_LINE_CHARS + 1);
  const b = r.store.apply({ personaId: 'default', action: 'append', content: overLine });
  assert.equal(b.ok, false);
  assert.match(b.message, /已达上限/);

  const overChars = Array.from({ length: 21 }, () => '字'.repeat(195)).join('\n');
  assert.ok(overChars.length > MAX_SUPPLEMENT_CHARS);
  const c = r.store.apply({ personaId: 'default', action: 'replace', content: overChars });
  assert.equal(c.ok, false);
  assert.match(c.message, /4000 字/);
  assert.equal(r.store.read('default'), '');
});

test('限额：满 40 行后 append fail-closed 拒绝新写入，已有规则保留', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const full = Array.from({ length: MAX_SUPPLEMENT_LINES }, (_, i) => `第${i + 1}条`).join('\n');
  assert.equal(r.store.apply({ personaId: 'default', action: 'replace', content: full }).ok, true);
  const res = r.store.apply({ personaId: 'default', action: 'append', content: '第41条' });
  assert.equal(res.ok, false);
  assert.equal(r.store.read('default'), full, 'fail-closed：旧条目一条都不能丢');
});

test('清洗：append/edit 的 content 规范成单行', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const res = r.store.apply({
    personaId: 'default', action: 'append', content: '  第一段\r\n\r\n第二段\u0001\t  尾巴  ',
  });
  assert.equal(res.ok, true);
  assert.equal(r.store.read('default'), '第一段 第二段 尾巴');
  assert.equal(cleanSupplementSingleLine('a\n\n b '), 'a b');
  assert.equal(normalizeSupplementText(' a \r\n b '), 'a\nb');
  assert.equal(checkSupplementLimits('ok').ok, true);
});

test('群键：同人格两个群 sha256 隔离、互不可见', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const g1 = 'group-openid-A';
  const g2 = 'group-openid-B';
  const h1 = createHash('sha256').update(g1, 'utf8').digest('hex');
  const h2 = createHash('sha256').update(g2, 'utf8').digest('hex');

  const res = r.store.apply({ personaId: 'default', scope: 'group', chatId: g1, action: 'append', content: '本群不提工资' });
  assert.equal(res.ok, true);
  const p1 = join(r.dir, 'personas', '.supplements', 'default', 'groups', `${h1}.md`);
  const p2 = join(r.dir, 'personas', '.supplements', 'default', 'groups', `${h2}.md`);
  assert.equal(existsSync(p1), true);
  assert.equal(existsSync(p2), false);
  assert.equal(r.store.read('default', { scope: 'group', chatId: g1 }), '本群不提工资');
  assert.equal(r.store.read('default', { scope: 'group', chatId: g2 }), '');
  assert.equal(r.store.read('default', { scope: 'persona' }), '', '群补全不能落到全局');
  const all1 = r.store.readAll('default', g1);
  assert.equal(all1.supplement, '');
  assert.equal(all1.group, '本群不提工资');
});

test('safeId：非法 id 拒绝，中文合法通过', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  for (const bad of ['', '..', '../evil', 'a/b', 'a\\b', 'a..b', '.hidden', 'trail.', 'a<b', 'a:b', 'x\u0001y', '  ']) {
    assert.equal(isSafePersonaId(bad), false, `应拒绝 ${JSON.stringify(bad)}`);
    assert.throws(() => assertSafePersonaId(bad));
    const res = r.store.apply({ personaId: bad, action: 'append', content: 'x' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invalid_id');
  }
  assert.equal(assertSafePersonaId('大肥鱼'), '大肥鱼');
  assert.equal(r.store.apply({ personaId: '大肥鱼', action: 'append', content: '规则' }).ok, true);
  assert.equal(r.store.read('大肥鱼'), '规则');
});

test('原子写：写入后不留 .tmp 残file', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '一' });
  r.store.apply({ personaId: 'default', action: 'append', content: '二' });
  const base = join(r.dir, 'personas', '.supplements');
  const names = readdirSync(base);
  assert.equal(names.some((n) => n.endsWith('.tmp')), false);
  const rootNames = readdirSync(join(r.dir, 'personas'));
  assert.equal(rootNames.some((n) => n.endsWith('.tmp')), false);
});

test('历史：记录 before/after/actor/at，按 scope 隔离', (t) => {
  const r = mkStore({ now: () => 1234567890 });
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: 'a', actor: 'u1' });
  r.store.apply({ personaId: 'default', scope: 'group', chatId: 'g1', action: 'append', content: 'b', actor: 'u2' });
  const gHist = r.store.history('default', { scope: 'persona' });
  assert.equal(gHist.length, 1);
  assert.equal(gHist[0].before, '');
  assert.equal(gHist[0].after, 'a');
  assert.equal(gHist[0].actor, 'u1');
  assert.equal(gHist[0].at, 1234567890);
  const grp = r.store.history('default', { scope: 'group', chatId: 'g1' });
  assert.equal(grp.length, 1);
  assert.equal(grp[0].after, 'b');
  assert.equal(r.store.history('default', { scope: 'group', chatId: 'g2' }).length, 0);
});

test('历史：每 scope 只保留最近 50 条', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  for (let i = 0; i < 30; i += 1) {
    r.store.apply({ personaId: 'default', action: 'append', content: `循环${i}` });
    r.store.apply({ personaId: 'default', action: 'remove', previous: `循环${i}` });
  }
  const hist = r.store.history('default');
  assert.equal(hist.length, SUPPLEMENT_HISTORY_MAX);
  assert.equal(hist[hist.length - 1].after, '');
  assert.equal(hist[hist.length - 1].action, 'remove');
  assert.equal(hist[0].action, 'append');
});

test('undo：精确恢复 before，连续 undo 逐步回退', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '第一条' });
  r.store.apply({ personaId: 'default', action: 'append', content: '第二条' });
  r.store.apply({ personaId: 'default', action: 'edit', previous: '第一条', content: '第一条改' });
  assert.equal(r.store.read('default'), '第一条改\n第二条');

  const u1 = r.store.undo({ personaId: 'default' });
  assert.equal(u1.ok, true);
  assert.equal(u1.restored, true);
  assert.equal(r.store.read('default'), '第一条\n第二条');

  const u2 = r.store.undo({ personaId: 'default' });
  assert.equal(u2.restored, true);
  assert.equal(r.store.read('default'), '第一条');

  const u3 = r.store.undo({ personaId: 'default' });
  assert.equal(u3.restored, true);
  assert.equal(r.store.read('default'), '');
  assert.equal(existsSync(r.store.filePathOf('default', 'persona')), false);

  const u4 = r.store.undo({ personaId: 'default' });
  assert.equal(u4.ok, false);
  assert.equal(u4.restored, false);
  assert.match(u4.message, /没有可撤销/);
});

test('undo：replace / clear 也能精确恢复整份旧内容', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'replace', content: 'a\nb' });
  r.store.apply({ personaId: 'default', action: 'replace', content: 'c\nd\ne' });
  assert.equal(r.store.read('default'), 'c\nd\ne');
  assert.equal(r.store.undo({ personaId: 'default' }).restored, true);
  assert.equal(r.store.read('default'), 'a\nb');
  r.store.apply({ personaId: 'default', action: 'clear' });
  assert.equal(r.store.read('default'), '');
  assert.equal(r.store.undo({ personaId: 'default' }).restored, true);
  assert.equal(r.store.read('default'), 'a\nb');
});

test('并发：非 append 的 expectedBefore 不一致拒绝 stale 不写', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  r.store.apply({ personaId: 'default', action: 'append', content: '原规则' });
  const stale = r.store.apply({
    personaId: 'default', action: 'edit', previous: '原规则', content: '新规则', expectedBefore: '别的内容',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'stale');
  assert.match(stale.message, /刚刚更新过/);
  assert.equal(r.store.read('default'), '原规则');

  const ok = r.store.apply({
    personaId: 'default', action: 'edit', previous: '原规则', content: '新规则', expectedBefore: '原规则',
  });
  assert.equal(ok.ok, true);
  assert.equal(r.store.read('default'), '新规则');

  /** append 不受 expectedBefore 限制 */
  const app = r.store.apply({
    personaId: 'default', action: 'append', content: '再加一条', expectedBefore: '过期快照',
  });
  assert.equal(app.ok, true);
  assert.equal(r.store.read('default'), '新规则\n再加一条');
});

test('错误动作 / 非法 scope / 群缺 chatId 均拒绝', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  const a = r.store.apply({ personaId: 'default', action: 'explode', content: 'x' });
  assert.equal(a.ok, false);
  assert.equal(a.reason, 'bad_action');
  const b = r.store.apply({ personaId: 'default', scope: 'global', action: 'append', content: 'x' });
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'bad_scope');
  const c = r.store.apply({ personaId: 'default', scope: 'group', chatId: '', action: 'append', content: 'x' });
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'invalid_id');
});

test('applyLineAction 纯函数：六动作与 changed 标志', () => {
  assert.equal(applyLineAction('', { action: 'skip' }).changed, false);
  assert.equal(applyLineAction('a', { action: 'append', content: 'a' }).changed, false);
  assert.equal(applyLineAction('a', { action: 'append', content: 'b' }).text, 'a\nb');
  assert.equal(applyLineAction('a\nb', { action: 'remove', previous: 'a' }).text, 'b');
  assert.equal(applyLineAction('a', { action: 'clear' }).text, '');
  assert.equal(applyLineAction('a', { action: 'replace', content: 'x\ny' }).text, 'x\ny');
  assert.equal(applyLineAction('a', { action: 'edit', previous: 'a', content: 'z' }).text, 'z');
});

test('注入块：全局/本群两块，群内与全局重复行去重，非群聊不渲染群块', () => {
  const b1 = formatSupplementBlocks({ supplement: '规则A\n规则B', group: '规则B\n本群规则C', kind: 'group' });
  assert.equal(b1.length, 2);
  assert.match(b1[0], /【人格补全（主人教过的长期约定）】/);
  assert.match(b1[0], /· 规则A\n· 规则B/);
  assert.match(b1[1], /【本群人格补全】/);
  assert.match(b1[1], /· 本群规则C/);
  assert.doesNotMatch(b1[1], /规则B/, '群补全里与全局重复的行不重复渲染');

  const b2 = formatSupplementBlocks({ supplement: '规则A', group: '本群规则C', kind: 'c2c' });
  assert.equal(b2.length, 1);
  assert.doesNotMatch(b2.join('\n'), /本群规则C/);

  const b3 = formatSupplementBlocks({ supplement: '', group: '本群规则C', kind: 'group' });
  assert.equal(b3.length, 1);
  assert.match(b3[0], /【本群人格补全】/);

  assert.deepEqual(formatSupplementBlocks({ supplement: '', group: '', kind: 'group' }), []);
  assert.deepEqual(formatSupplementBlocks({ supplement: '规则A', group: '规则A', kind: 'group' }).length, 1);
});

test('读：不存在的补全返回空串；非法 id/scope 返回空串不抛', (t) => {
  const r = mkStore();
  t.after(r.cleanup);
  assert.equal(r.store.read('default'), '');
  assert.equal(r.store.read('../evil'), '');
  assert.equal(r.store.read('default', { scope: 'bad' }), '');
  assert.deepEqual(r.store.readAll('default', 'g1'), { supplement: '', group: '' });
});
