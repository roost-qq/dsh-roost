// 人格记忆继承（V2 借鉴 4b）：复制不搬家 / 幂等 / 只写目标物理键。
//
// 这条链路最容易「看起来成功其实写错了地方」——写进逻辑键、写进别人格，
// 或者重复点一次提交就把权重刷高一次。所以断言全盯**盘上的字节**，不盯返回值。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 必须用动态 import：`dataDir()` 在**调用时**读环境变量，而静态 import
 * 会在模块体执行前就把 memory.js 求值完。先设环境再取模块，顺序不能反。
 */
process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-inherit-'));

const { createMemory } = await import('../src/memory.js');
const { scopeKey, inheritGuard } = await import('../src/persona-scope.js');

const fresh = (tag) => {
  const dir = mkdtempSync(join(tmpdir(), `roost-inherit-${tag}-`));
  process.env.DSH_ROOST_DATA = dir;
  return { dir, mem: createMemory({}) };
};
const readRaw = () => JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
const phys = (chatId, persona) => scopeKey(chatId, persona, true);

/* ---------------- 键映射的前提 ---------------- */

test('物理键再过一次 scopeKey 不会被二次拼接', () => {
  const k = phys('g1', 'bob');
  assert.equal(k, 'g1::p:bob');
  /** 路由侧依赖这一条：把物理键喂回包装后的 store 必须是幂等的 */
  assert.equal(scopeKey(k, 'carol', true), k, '已含 ::p: 的键原样返回');
});

/* ---------------- 复制不搬家 ---------------- */

test('继承只写目标人格的物理键，来源与逻辑键一个字节不动', () => {
  const { mem } = fresh('copy');
  const src = phys('g1', 'alice');
  const dst = phys('g1', 'bob');
  mem.add(src, '主人喜欢喝冰美式', 'chat', { w: 4 });

  const r = mem.inheritInto({ rows: [{ chatId: dst, text: '主人喜欢喝冰美式', opts: { w: 4 } }] });
  assert.equal(r.added, 1);
  assert.equal(r.skipped, 0);

  const raw = readRaw();
  assert.deepEqual(raw.chats[src], ['主人喜欢喝冰美式'], '来源不能少一条');
  assert.deepEqual(raw.chats[dst], ['主人喜欢喝冰美式'], '目标要有');
  assert.equal(raw.chats.g1, undefined, '绝不能写进逻辑键（隔离开着时逻辑键读不到）');
});

test('继承保住权重 / 层级 / 可信度 / 标签 / 归属，不降级成普通条目', () => {
  const { mem } = fresh('meta');
  const dst = phys('g1', 'bob');
  mem.inheritInto({
    rows: [{
      chatId: dst,
      text: '她怕打雷',
      opts: { w: 5, tier: 'core', status: 'hearsay', tags: ['雷'], about: 'q100', at: 111 },
    }],
  });
  const m = readRaw().meta.chats[dst]['她怕打雷'];
  assert.equal(m.w, 5, '权重丢了，继承就白做');
  assert.equal(m.tier, 'core');
  assert.equal(m.status, 'hearsay');
  assert.deepEqual(m.tags, ['雷']);
  assert.equal(m.about, 'q100');
  assert.equal(m.at, 111, '事发时间要跟着走，否则老事实会假装是刚记的');
});

/* ---------------- 幂等 ---------------- */

test('重复提交幂等：已有条目跳过，权重与 at 都不动', () => {
  const { mem } = fresh('idem');
  const dst = phys('g1', 'bob');
  const rows = [{ chatId: dst, text: '主人住在杭州', opts: { w: 3, at: 111 } }];

  const r1 = mem.inheritInto({ rows });
  assert.equal(r1.added, 1);
  const first = readRaw().meta.chats[dst]['主人住在杭州'];

  const r2 = mem.inheritInto({ rows });
  assert.equal(r2.added, 0);
  assert.equal(r2.skipped, 1);

  const second = readRaw().meta.chats[dst]['主人住在杭州'];
  assert.equal(second.w, first.w, '重复提交不能把权重刷高');
  assert.equal(second.at, first.at, '重复提交不能把 at 改成现在');
  assert.equal(readRaw().chats[dst].length, 1, '不能出现两条一样的');
});

test('一条都没写进去时不落盘：文件字节不变', () => {
  const { dir, mem } = fresh('nowrite');
  const dst = phys('g1', 'bob');
  mem.inheritInto({ rows: [{ chatId: dst, text: '主人养了只猫', opts: {} }] });
  const before = readFileSync(join(dir, 'memory.json'));

  const r = mem.inheritInto({ rows: [{ chatId: dst, text: '主人养了只猫', opts: {} }] });
  assert.equal(r.added, 0);
  const after = readFileSync(join(dir, 'memory.json'));
  assert.equal(Buffer.compare(before, after), 0, '没有改动就不该重写整份文件');
});

/* ---------------- 脏输入 ---------------- */

test('空正文 / 缺会话 / null 行都被跳过，不写脏数据', () => {
  const { dir, mem } = fresh('dirty');
  const r = mem.inheritInto({
    rows: [{ chatId: '', text: '没有会话' }, { chatId: 'g1::p:bob', text: '   ' }, null],
  });
  assert.equal(r.added, 0);
  assert.equal(r.skipped, 3);
  assert.equal(existsSync(join(dir, 'memory.json')), false, '一条都没进就不该建文件');
});

test('inheritInto 收到空数组直接返回，不读盘也不建文件', () => {
  const { dir, mem } = fresh('empty');
  const r = mem.inheritInto({ rows: [] });
  assert.deepEqual(r, { ok: true, added: 0, skipped: 0, dropped: [] });
  assert.equal(existsSync(join(dir, 'memory.json')), false);
});

/* ---------------- 时间护栏（旧 at 不许顶替新事实） ---------------- */

test('继承带回的旧 at 不能把目标库里更新的近似事实打进历史', () => {
  // 2026-11-29 复核：继承原样带来源 at（面板明示「事发时间要跟着走」），
  // 但 supersede 拿这个旧时间给目标新事实写 until，新事实反而移出注入队列。
  const { mem } = fresh('old-at');
  const dst = phys('g1', 'bob');
  const nowAt = Date.now();
  mem.add(dst, '主人住在杭州', 'chat', { w: 5, at: nowAt, status: 'fact' });

  mem.inheritInto({
    rows: [{ chatId: dst, text: '主人住在杭州市', opts: { at: 1000, w: 3, status: 'fact' } }],
  });
  const raw = readRaw();
  const newer = raw.meta.chats[dst]['主人住在杭州'];
  assert.equal(newer.until, undefined, '新的那条不能被 60 天前的旧说法顶掉');
  assert.equal(newer.supersededBy, undefined);
  assert.equal(raw.meta.chats[dst]['主人住在杭州市'].at, 1000, '继承项自己的事发时间照旧保留');
});

test('新 at 正常顶替旧事实，护栏不误伤日常改口', () => {
  const { mem } = fresh('new-at');
  const dst = phys('g1', 'bob');
  mem.add(dst, '主人住在杭州', 'chat', { w: 5, at: 1000, status: 'fact' });
  mem.add(dst, '主人住在杭州市', 'chat', { w: 5, at: Date.now(), status: 'fact' });
  const raw = readRaw();
  assert.ok(raw.meta.chats[dst]['主人住在杭州'].until > 0, '真正更晚的说法仍要顶掉旧的');
});

/* ---------------- 前置校验 ---------------- */

test('inheritGuard：隔离没开 / 同一个人格 / 人格不存在都拒绝', () => {
  const ids = ['alice', 'bob'];

  const off = inheritGuard({ from: 'alice', to: 'bob', state: { enabled: false }, personaIds: ids });
  assert.equal(off.code, 400);
  assert.match(off.message, /人格隔离/);

  assert.equal(inheritGuard({ from: '', to: 'bob', state: { enabled: true }, personaIds: ids }).code, 400);
  assert.equal(inheritGuard({ from: 'alice', to: 'alice', state: { enabled: true }, personaIds: ids }).code, 400);
  assert.equal(inheritGuard({ from: 'alice', to: 'nobody', state: { enabled: true }, personaIds: ids }).code, 404);
  assert.equal(inheritGuard({ from: 'ghost', to: 'bob', state: { enabled: true }, personaIds: ids }).code, 404);
  assert.equal(inheritGuard({ from: 'alice', to: 'bob', state: { enabled: true }, personaIds: ids }), null);
});
