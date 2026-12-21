/**
 * U46 批 A：群印象人工修改锁字段（ownerFields）+ 解锁 + 自动生成跳过。
 *
 * 对应 handoff/121-u46-group-impression/子方案.md §5 A 组 1–8 与 17：
 *   · manual 非空即锁、显式空串即解锁；
 *   · auto 剔除锁定字段、全跳过不写盘不动 at；
 *   · unlock 只解锁保留文本不动 at；旧数据（无 ownerFields）全量覆盖照旧；
 *   · 脏 ownerFields 读入归一、不落空数组；clear 删行连带清锁；
 *   · 真 consolidate 回调被锁跳过计 chatProfilesSkipped（未锁对照仍计 chatProfiles）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createGroupChatProfiles } from '../src/group-chat-profile.js';
import { createJournal } from '../src/journal.js';
import { createMemory } from '../src/memory.js';
import { createConsolidate, yesterdayOf } from '../src/consolidate.js';

function fresh(seed = [], clock = { t: 1700000000000 }) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-chatlock-'));
  const file = join(dir, 'chat-profiles.json');
  writeFileSync(file, JSON.stringify(seed), 'utf8');
  const raw = () => {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
  };
  return {
    file, raw,
    clock,
    store: () => createGroupChatProfiles({ file, now: () => clock.t }),
    done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

/* ---------------- A1：手动写非空字段即锁 ---------------- */

test('A1：手动 save 写 vibe → 行含 ownerFields:[\'vibe\']，其余两栏不在锁里', () => {
  const f = fresh();
  try {
    const p = f.store();
    const r = p.save('g1', { vibe: '热闹' });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.ownerFields, ['vibe'], '返回值要带 ownerFields');
    const row = p.get('g1');
    assert.deepEqual(row.ownerFields, ['vibe']);
    assert.ok(!row.ownerFields.includes('topics'));
    assert.ok(!row.ownerFields.includes('impression'));
    const disk = f.raw()[0];
    assert.deepEqual(disk.ownerFields, ['vibe'], '锁要落盘');
  } finally { f.done(); }
});

/* ---------------- A2：自动写入跳过锁定字段 ---------------- */

test('A2：自动 save 三栏、仅 vibe 被锁 → 只更新其余两栏并返回 written/skipped', () => {
  const f = fresh([{ chatId: 'g1', vibe: '手改气氛', topics: '旧话题', impression: '旧印象', ownerFields: ['vibe'], at: 1 }]);
  try {
    const p = f.store();
    f.clock.t = 500;
    const r = p.save('g1', { vibe: '模型气氛', topics: '新话题', impression: '新印象' }, { source: 'auto' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.written, ['topics', 'impression']);
    assert.deepEqual(r.skipped, ['vibe']);
    const row = p.get('g1');
    assert.equal(row.vibe, '手改气氛', '锁定字段必须保留手改值');
    assert.equal(row.topics, '新话题');
    assert.equal(row.impression, '新印象');
    assert.equal(row.at, 500, '真实写入要更新 at');
    assert.deepEqual(row.ownerFields, ['vibe'], '自动写入不改锁');
  } finally { f.done(); }
});

/* ---------------- A3：三栏全锁 → 不写盘、不动 at ---------------- */

test('A3：三栏全锁时自动写入不落盘、at 不变、返回 ok:false', () => {
  const f = fresh([{
    chatId: 'g1', vibe: '手改气氛', topics: '手改话题', impression: '手改印象',
    ownerFields: ['vibe', 'topics', 'impression'], at: 1,
  }]);
  try {
    const p = f.store();
    f.clock.t = 999;
    const r = p.save('g1', { vibe: '模型气氛', topics: '模型话题', impression: '模型印象' }, { source: 'auto' });
    assert.equal(r.ok, false);
    assert.equal(r.message, '已锁定，跳过');
    assert.deepEqual(r.skipped, ['vibe', 'topics', 'impression']);
    const row = p.get('g1');
    assert.equal(row.vibe, '手改气氛');
    assert.equal(row.topics, '手改话题');
    assert.equal(row.impression, '手改印象');
    assert.equal(row.at, 1, '全部跳过不许更新 at');
    assert.equal(f.raw()[0].at, 1, '盘上 at 也不许变');
  } finally { f.done(); }
});

/* ---------------- A4：手动传空串清空并交还自动 ---------------- */

test('A4：手动传空串清空 vibe → 该栏置空且移锁，随后自动写入可再填', () => {
  const f = fresh();
  try {
    const p = f.store();
    p.save('g1', { vibe: '手改气氛' });
    assert.deepEqual(p.get('g1').ownerFields, ['vibe']);

    f.clock.t = 600;
    const cleared = p.save('g1', { vibe: '' });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.message, '群印象已清空');
    assert.deepEqual(cleared.ownerFields, []);
    const row = p.get('g1');
    assert.equal(row.vibe, '');
    assert.ok(!Array.isArray(row.ownerFields) || row.ownerFields.length === 0, '锁要移除且不落空数组');

    f.clock.t = 700;
    const auto = p.save('g1', { vibe: '自动气氛' }, { source: 'auto' });
    assert.equal(auto.ok, true);
    assert.deepEqual(auto.written, ['vibe']);
    assert.equal(p.get('g1').vibe, '自动气氛', '交还后自动写入能重新填上');
    assert.equal(p.get('g1').at, 700);
  } finally { f.done(); }
});

/* ---------------- A5：unlock 全部/指定栏 ---------------- */

test('A5：unlock 指定栏/全部 → 只移锁保留文本，at 不变', () => {
  const f = fresh();
  try {
    const p = f.store();
    f.clock.t = 100;
    p.save('g1', { vibe: '气氛', topics: '话题', impression: '印象' });
    assert.deepEqual(p.get('g1').ownerFields, ['vibe', 'topics', 'impression']);

    f.clock.t = 200;
    const r1 = p.unlock('g1', ['vibe']);
    assert.equal(r1.ok, true);
    assert.deepEqual(r1.ownerFields, ['topics', 'impression']);
    let row = p.get('g1');
    assert.equal(row.vibe, '气氛', '解锁不改文本');
    assert.equal(row.topics, '话题');
    assert.equal(row.impression, '印象');
    assert.equal(row.at, 100, 'unlock 不改 at');
    assert.deepEqual(row.ownerFields, ['topics', 'impression']);

    f.clock.t = 300;
    const r2 = p.unlock('g1');
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.ownerFields, []);
    row = p.get('g1');
    assert.equal(row.vibe, '气氛');
    assert.equal(row.topics, '话题');
    assert.equal(row.impression, '印象');
    assert.equal(row.at, 100, '全量 unlock 也不改 at');
    assert.ok(!row.ownerFields || row.ownerFields.length === 0);

    const miss = p.unlock('nope');
    assert.equal(miss.ok, false);
    assert.deepEqual(miss.ownerFields, []);
  } finally { f.done(); }
});

/* ---------------- A6：旧数据无 ownerFields → 自动照旧全量覆盖（修前绿对照） ---------------- */

test('A6：旧数据无 ownerFields → 自动写入照旧全量覆盖（兼容回归）', () => {
  const f = fresh([{ chatId: 'g1', vibe: '旧气氛', topics: '旧话题', impression: '旧印象', at: 1 }]);
  try {
    const p = f.store();
    f.clock.t = 300;
    p.save('g1', { vibe: '新气氛', topics: '新话题', impression: '新印象' }, { source: 'auto' });
    const row = p.get('g1');
    assert.equal(row.vibe, '新气氛');
    assert.equal(row.topics, '新话题');
    assert.equal(row.impression, '新印象');
    assert.equal(row.at, 300);
    assert.ok(!row.ownerFields, '自动写入不凭空造锁字段');
  } finally { f.done(); }
});

/* ---------------- A7：脏 ownerFields 读入归一、写回不落空数组 ---------------- */

test('A7：脏 ownerFields（非数组/未知键/重复/空数组）读入归一，写回不落 []', () => {
  const f = fresh([
    { chatId: 'g1', vibe: 'a', ownerFields: ['vibe', 'vibe', 'bogus', 123, 'topics'] },
    { chatId: 'g2', vibe: 'b', ownerFields: [] },
    { chatId: 'g3', vibe: 'c', ownerFields: 'vibe' },
    { chatId: 'g4', vibe: 'd', ownerFields: ['nope'] },
  ]);
  try {
    const p = f.store();
    assert.deepEqual(p.get('g1').ownerFields, ['vibe', 'topics'], '去重、丢弃未知键与非字符串');
    assert.ok(!Object.prototype.hasOwnProperty.call(p.get('g2'), 'ownerFields'), '空数组归一为缺省');
    assert.ok(!Object.prototype.hasOwnProperty.call(p.get('g3'), 'ownerFields'), '非数组归一为缺省');
    assert.ok(!Object.prototype.hasOwnProperty.call(p.get('g4'), 'ownerFields'), '全未知键归一为缺省');
    assert.deepEqual(p.recent(0).find((r) => r.chatId === 'g1').ownerFields, ['vibe', 'topics']);

    /** 触发一次落盘：脏数据不回流，也不出现 ownerFields: [] */
    p.save('g1', { impression: '新增' });
    const disk = f.raw();
    const d1 = disk.find((r) => r.chatId === 'g1');
    assert.deepEqual(d1.ownerFields, ['vibe', 'topics', 'impression']);
    for (const r of disk) {
      if ('ownerFields' in r) assert.ok(Array.isArray(r.ownerFields) && r.ownerFields.length > 0);
    }
    assert.ok(!readFileSync(f.file, 'utf8').includes('"ownerFields":[]'), '不落空数组');
  } finally { f.done(); }
});

/* ---------------- A8：返回值 / recent / get 透出；clear 连带清锁 ---------------- */

test('A8：save 返回与 recent/get 透出 ownerFields；217 clear 保留空行并清锁', () => {
  const f = fresh();
  try {
    const p = f.store();
    const r = p.save('g1', { vibe: '热闹', topics: '聊球', impression: '友善' });
    assert.equal(r.ok, true);
    assert.equal(r.message, '群印象已保存');
    assert.deepEqual(r.ownerFields, ['vibe', 'topics', 'impression']);
    assert.deepEqual(p.get('g1').ownerFields, ['vibe', 'topics', 'impression']);
    assert.deepEqual(p.recent(0)[0].ownerFields, ['vibe', 'topics', 'impression']);

    assert.equal(p.clear('g1'), true);
    const cleared = p.get('g1');
    assert.ok(cleared, '217：clear 保留空行（不删行）');
    assert.equal(cleared.vibe, '');
    assert.equal(cleared.topics, '');
    assert.equal(cleared.impression, '');
    assert.ok(!cleared.ownerFields || cleared.ownerFields.length === 0, 'clear 清锁');
    assert.equal(f.raw().length, 1, 'clear 后盘上仍有一行空行');

    const auto = p.save('g1', { vibe: '自动气氛', topics: '自动话题', impression: '自动印象' }, { source: 'auto' });
    assert.equal(auto.ok, true);
    assert.deepEqual(auto.written, ['vibe', 'topics', 'impression']);
    assert.deepEqual(auto.skipped, []);
    const row = p.get('g1');
    assert.equal(row.vibe, '自动气氛');
    assert.ok(!row.ownerFields, 'clear 后空行不带旧锁，自动可再写入');
  } finally { f.done(); }
});

/* ---------------- A17：真 consolidate 回调被锁跳过计 chatProfilesSkipped ---------------- */

function autoScene({ seed = [], plan = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-chatlock-ci-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const day = yesterdayOf(Date.now());
  const base = Date.parse(`${day}T10:00:00`);
  const j = createJournal({ file: join(data, 'j.sqlite'), log: () => {} });
  j.add({
    id: 'a', at: base, chatId: 'g1', sender: '甲', role: 'user', kind: 'chat',
    text: '这个群最近一直在聊世界杯预选赛，气氛挺热闹',
  });
  const file = join(data, 'chat-profiles.json');
  if (seed) writeFileSync(file, JSON.stringify(seed), 'utf8');
  const store = createGroupChatProfiles({ file, log: () => {} });
  const c = createConsolidate({
    journal: j, graph: null, memory: createMemory(),
    generate: async () => JSON.stringify(plan),
    aliasesOf: () => [], log: () => {}, now: () => Date.now(),
    chatImpression: true, chatImpressionChars: 120,
    isGroupChatId: () => true,
    onChatProfile: (e) => store.save(e.chatId, e.profile, { source: 'auto' }),
  });
  return {
    run: () => c.run({ day }),
    saved: () => {
      try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
    },
    done: () => {
      try { j.close(); } catch {}
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

test('A17a：自动回调遇锁定行 → 不覆盖，chatProfiles=0、chatProfilesSkipped=1', async (t) => {
  const s = autoScene({
    seed: [{ chatId: 'g1', vibe: '手改气氛', topics: '手改话题', impression: '手改印象', ownerFields: ['vibe', 'topics', 'impression'], at: 1 }],
    plan: { summary: '聊了球赛', chat: { vibe: '模型气氛', topics: '模型话题', impression: '模型印象' } },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.chatProfiles, 0, '被锁跳过不算写入');
  assert.equal(r.chatProfilesSkipped, 1, '被锁跳过要计 chatProfilesSkipped');
  const row = s.saved().find((x) => x.chatId === 'g1');
  assert.equal(row.vibe, '手改气氛');
  assert.equal(row.topics, '手改话题');
  assert.equal(row.impression, '手改印象');
  assert.equal(row.at, 1, '被锁跳过不动 at');
});

test('A17b：未锁对照 → 照常写入，chatProfiles=1、chatProfilesSkipped=0', async (t) => {
  const s = autoScene({
    plan: { summary: '聊了球赛', chat: { vibe: '热闹', topics: '球赛', impression: '爱聊体育' } },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.chatProfiles, 1);
  assert.equal(r.chatProfilesSkipped, 0);
  const row = s.saved().find((x) => x.chatId === 'g1');
  assert.equal(row.vibe, '热闹');
  assert.equal(row.topics, '球赛');
  assert.equal(row.impression, '爱聊体育');
});
