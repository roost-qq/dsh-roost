// 复习信号（V2 借鉴 4a）：显式复习只改衰减，不碰"真检索"那三个字段。
//
// 这条链路最危险的退化不是"没生效"，而是**悄悄变成 touch()**：
// 复习顺手把 hitDays 抬了、把 w 抬了，于是"点一下按钮"就等于"被想起一次"，
// 列表重新冻结。所以断言重点盯三件事：
//   1. 复习绝不写 hitDays / lastHit / lastHitDay / w / tier
//   2. importance 有硬顶（τ 最多 ×1.5），不会让一条旧事永远压住新事
//   3. 没复习过的库一个字节都不变

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 必须用动态 import：`dataDir()` 在**调用时**读环境变量，静态 import 会在
 * 模块体执行前就把 memory.js 求值完。先设环境再取模块，顺序不能反。
 */
process.env.DSH_ROOST_DATA = mkdtempSync(join(tmpdir(), 'roost-review-'));

const {
  createMemory, reviewTouch, factDecayView, retentionTauOf, retentionOf, scoreOfFact,
  REVIEW_IMP_STEP, RETENTION_BASE, TIER_DECAY,
} = await import('../src/memory.js');

const fresh = (tag) => {
  const dir = mkdtempSync(join(tmpdir(), `roost-review-${tag}-`));
  process.env.DSH_ROOST_DATA = dir;
  return { dir, mem: createMemory({}) };
};
const readRaw = () => JSON.parse(readFileSync(join(process.env.DSH_ROOST_DATA, 'memory.json'), 'utf8'));
const metaOf = (raw, chatId, text) => raw.meta?.chats?.[chatId]?.[text] || {};
const DAY = 86_400_000;

/* ---------------- reviewTouch：纯函数语义 ---------------- */

test('reviewTouch 返回新对象，入参一个字节不动', () => {
  const src = { w: 2, at: 1000, reviewedAt: 0, hitDays: 3 };
  const out = reviewTouch(src, { now: 5000 });
  assert.equal(src.reviewedAt, 0, '入参不能被改');
  assert.equal(src.importance, undefined, '入参不能被改出 importance');
  assert.notEqual(out, src, '必须是新对象');
  assert.equal(out.reviewedAt, 5000);
  assert.equal(out.lastReviewAt, 5000);
  assert.equal(out.reviewCount, 1);
});

test('importance 按指数逼近 1，永远不越界', () => {
  let m = {};
  const seen = [];
  for (let i = 0; i < 40; i += 1) {
    m = reviewTouch(m, { now: 1000 + i });
    seen.push(m.importance);
  }
  assert.equal(seen[0], 0.5 + (1 - 0.5) * REVIEW_IMP_STEP, '第一次从缺省 0.5 起算');
  assert.ok(seen.every((x) => x > 0 && x <= 1), `全部落在 (0,1]：${seen.slice(0, 3)}`);
  assert.ok(seen[39] > 0.999, '逼近 1');
  /** 单调不降 */
  for (let i = 1; i < seen.length; i += 1) assert.ok(seen[i] >= seen[i - 1]);
});

test('importance 封顶后 τ 最多变成 1.5 倍（不会让旧事永远压住新事）', () => {
  const base = { at: Date.now() - 20 * DAY, tier: 'long' };
  const tau0 = retentionTauOf(base);
  assert.equal(tau0, RETENTION_BASE, '无热度、importance 缺省时 τ 就是 base');

  let m = base;
  for (let i = 0; i < 40; i += 1) m = reviewTouch(m, { now: Date.now() });
  const tau1 = retentionTauOf(m);
  assert.ok(tau1 <= RETENTION_BASE * 1.5 + 1e-9, `τ 上限 1.5 倍，实际 ${tau1}`);
  assert.ok(tau1 > RETENTION_BASE * 1.49, '封顶后应贴着 1.5 倍');
});

test('低信念（confidence<0.5）不抬 importance，但次数和起点照记', () => {
  const out = reviewTouch({ confidence: 0.2, importance: 0.5 }, { now: 9000 });
  assert.equal(out.importance, 0.5, '被反驳到快不信了，不该更抗遗忘');
  assert.equal(out.reviewCount, 1, '复习次数照记');
  assert.equal(out.reviewedAt, 9000);
});

test('reviewCount 有上限，脏数据不会撑爆', () => {
  const out = reviewTouch({ reviewCount: 99_999 }, { now: 1 });
  assert.ok(out.reviewCount <= 9999);
});

test('复习只写衰减相关的键，绝不碰 hitDays / lastHit / w / tier', () => {
  const src = { w: 3, tier: 'long', hitDays: 7, lastHit: 111, lastHitDay: '2026-01-01', at: 222 };
  const out = reviewTouch(src, { now: 999 });
  assert.equal(out.hitDays, 7, 'hitDays 是 G8 的专属字段');
  assert.equal(out.lastHit, 111);
  assert.equal(out.lastHitDay, '2026-01-01');
  assert.equal(out.w, 3, 'w 是「被反复提到」的权重，复习不是提到');
  assert.equal(out.tier, 'long', '升档由 evidence 独占');
});

/* ---------------- retention 同源 ---------------- */

test('retentionOf 与 retentionTauOf 同源：τ 天时保留度恰为 1/e', () => {
  const now = 1_700_000_000_000;
  const meta = { at: now - 20 * DAY, hitDays: 0, importance: 0.5, tier: 'long' };
  const tau = retentionTauOf(meta, RETENTION_BASE * TIER_DECAY.long);
  assert.equal(tau, 20);
  const r = retentionOf(meta, now, RETENTION_BASE * TIER_DECAY.long);
  assert.ok(Math.abs(r - Math.exp(-1)) < 1e-9, `应为 1/e，实际 ${r}`);
});

test('factDecayView 对 core 档报 Infinity（它根本不衰减）', () => {
  const old = factDecayView({ tier: 'core', at: Date.now() - 999 * DAY });
  const now = factDecayView({ tier: 'core', at: Date.now() });
  assert.equal(old.tau, Infinity, '不能拿兜底值 20 冒充「20 天」');
  /** 亮度本身还含权重维度，所以不要求等于 1；要求的是「时间不影响它」 */
  assert.equal(old.brightness, now.brightness, 'core 不随时间变暗');
});

test('复习后分数变大，但涨幅受 importance 上限约束', () => {
  const now = 1_700_000_000_000;
  const before = { at: now - 30 * DAY, tier: 'long', w: 1 };
  const s0 = scoreOfFact(before, now);
  const after = reviewTouch(before, { now });
  const s1 = scoreOfFact(after, now);
  assert.ok(s1 > s0, `复习应当提高分数：${s0} → ${s1}`);
  /** 复习把起点拉回今天，衰减项变 1；上限由 τ 的 1.5 倍兜住 */
  assert.ok(s1 <= 1 + 1e-9, '分数不该超过 w 本身（core 之外）');
});

/* ---------------- reviewFacts：写盘行为 ---------------- */

test('批量复习两条只落一次盘，两条都改了', () => {
  const { mem } = fresh('batch');
  mem.add('g1', '主人住在杭州', 'chat', { w: 2 });
  mem.add('g1', '主人养了只猫', 'chat', { w: 2 });
  const raw0 = readRaw();
  assert.ok(!('importance' in metaOf(raw0, 'g1', '主人住在杭州')), '复习前不该有 importance');

  const r = mem.reviewFacts('g1', ['主人住在杭州', '主人养了只猫'], { scope: 'chat' });
  assert.equal(r.ok, true);
  assert.equal(r.done, 2);
  assert.deepEqual(r.items.map((x) => x.changed.includes('importance')), [true, true]);

  const raw1 = readRaw();
  for (const t of ['主人住在杭州', '主人养了只猫']) {
    const m = metaOf(raw1, 'g1', t);
    assert.ok(m.importance > 0.5, `${t} 的 importance 应上抬：${m.importance}`);
    assert.equal(m.reviewCount, 1);
    assert.ok(m.lastReviewAt > 0);
    assert.equal(m.hitDays, undefined, '复习不能顺手写热度');
  }
});

test('一条都没命中时不落盘，连文件都不建', () => {
  const { mem } = fresh('nohit');
  const r = mem.reviewFacts('g1', ['根本不存在的一条'], { scope: 'chat' });
  assert.equal(r.done, 0);
  assert.equal(r.ok, true, '没写盘不算失败');
  assert.equal(existsSync(join(process.env.DSH_ROOST_DATA, 'memory.json')), false, '不该平白建文件');
  assert.match(r.items[0].message, /没找到/);
});

test('已归档 / 被取代的条目不接受复习（复习不会让它回来）', () => {
  const { mem } = fresh('archived');
  mem.add('g1', '这条已经归档了', 'chat');
  mem.editFact('g1', 'chat', '这条已经归档了', { archivedAt: Date.now() });
  const r = mem.reviewFacts('g1', ['这条已经归档了'], { scope: 'chat' });
  assert.equal(r.done, 0);
  assert.match(r.items[0].message, /先恢复/);
  const m = metaOf(readRaw(), 'g1', '这条已经归档了');
  assert.equal(m.reviewCount, undefined, '被拒绝的条目不该留下复习痕迹');
});

test('复习不动 hitDays：G8 的热度只能由真实引用写', () => {
  const { mem } = fresh('heat');
  mem.add('g1', '主人不吃香菜', 'chat');
  mem.bumpHeat([{ text: '主人不吃香菜', hitDays: 3, lastHitDay: '2026-01-01', lastHit: 1767225600000 }], { scope: 'chat', chatId: 'g1' });
  const r = mem.reviewFacts('g1', ['主人不吃香菜'], { scope: 'chat' });
  assert.equal(r.done, 1);
  const m = metaOf(readRaw(), 'g1', '主人不吃香菜');
  assert.equal(m.hitDays, 3, '复习不得改写热度');
  assert.equal(m.lastHitDay, '2026-01-01');
  assert.equal(m.lastHit, 1767225600000);
  assert.equal(r.items[0].before.tau, 20 * 4, 'τ 应含 hitDays 带来的 4 倍强度');
});

test('reviewFacts 回报 before/after，面板才有东西可说', () => {
  const { mem } = fresh('view');
  mem.add('g1', '主人每天六点起床', 'chat', { w: 2 });
  const r = mem.reviewFacts('g1', ['主人每天六点起床'], { scope: 'chat' });
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.before.reviewCount, 0);
  assert.equal(it.after.reviewCount, 1);
  assert.equal(it.before.importance, 0.5);
  assert.ok(it.after.importance > it.before.importance);
  assert.ok(it.after.brightness > it.before.brightness, '亮度必须真的变，用户看得见的就是这个');
  assert.ok(it.after.tau > it.before.tau, 'τ 变长');
});

/* ---------------- 老库兼容 ---------------- */

/* ---------------- 人格隔离：旧共享键里的事实 ---------------- */

test('人格隔离下旧共享键的事实：读得到，但必须显式补旧键才改得到', async () => {
  const { mem: raw } = fresh('legacy-scope');
  raw.add('g1', '主人喜欢喝冰美式', 'chat');
  const { createPersonaScope } = await import('../src/persona-scope.js');
  const scope = createPersonaScope({
    cfgOf: () => ({ persona: { scope: { enabled: true } } }),
    personaOf: () => 'alice',
    ownership: {
      get: () => ({ policy: 'shared', owner: '', byChat: {}, marks: {} }),
      save: () => ({ ok: true }),
    },
  });
  const mem = scope.wrapMemory(raw);

  /** 读路径是 read 模式，自动追加旧键 → 面板看得见 */
  assert.equal(mem.listFull('g1').chat.length, 1, '前置条件：看得见');
  /** 写路径 alias 为 null，包装层不补旧键 → 只给账号别名就找不到 */
  assert.equal(mem.editFact('g1', 'chat', '主人喜欢喝冰美式', { tier: 'core' }, []).ok, false);
  assert.equal(mem.reviewFacts('g1', ['主人喜欢喝冰美式'], { scope: 'chat' }).done, 0);

  /** 调用方补上 `legacyKeys()` 就改得到，且写在事实真正所在的键上 */
  const legacy = scope.legacyKeys('g1');
  assert.deepEqual(legacy, ['g1']);
  const r = mem.reviewFacts('g1', ['主人喜欢喝冰美式'], { scope: 'chat', aliases: legacy });
  assert.equal(r.done, 1, '补旧键后应能复习');
  const m = metaOf(readRaw(), 'g1', '主人喜欢喝冰美式');
  assert.equal(m.reviewCount, 1, '要写旧键本身');
  assert.equal(m.hitDays, undefined, '复习仍不得写热度');
});

test('没复习过的库不会凭空多出 importance / reviewCount', () => {
  const { mem } = fresh('legacy');
  mem.add('g1', '主人住在杭州', 'chat', { w: 2 });
  const m = metaOf(readRaw(), 'g1', '主人住在杭州');
  for (const k of ['importance', 'reviewCount', 'lastReviewAt']) {
    assert.equal(k in m, false, `老库不该出现 ${k}`);
  }
  /** 缺省值仍然按 0.5 参与计算，与升级前一致 */
  assert.equal(retentionTauOf(m, RETENTION_BASE), 20);
});

test('listFull 暴露 importance / reviewCount / lastReviewAt', () => {
  const { mem } = fresh('listfull');
  mem.add('g1', '主人住在杭州', 'chat');
  mem.reviewFacts('g1', ['主人住在杭州'], { scope: 'chat' });
  const full = mem.listFull('g1');
  const f = full.chat.find((x) => x.text === '主人住在杭州');
  assert.ok(f, '应能读到这条');
  assert.equal(f.reviewCount, 1);
  assert.ok(f.importance > 0.5);
  assert.ok(f.lastReviewAt > 0);
  assert.equal(f.hitDays, 0, '没被引用过就是 0');
});
