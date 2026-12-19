// 169 B2 · consolidate 瘦身（legacyWrites 去双写）+ dueDay 跨日补跑（158 §5.6 / §6）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { createMemory } from '../src/memory.js';
import { createConsolidate, buildPrompt, yesterdayOf } from '../src/consolidate.js';

const noop = () => {};
const DAY = 86_400_000;

function localDay(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 真 journal + 真 memory + 假 graph/profiles/onChatProfile（可断言瘦身时零调用）。
 */
function rig({ now, rows = null, plan = null, legacyWrites = undefined, onGenerate = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-cslim-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const day = yesterdayOf(now);
  const base = Date.parse(`${day}T09:00:00`);
  const j = createJournal({ file: join(data, 'j.sqlite'), log: noop });
  const seed = rows || [
    { id: 'r1', at: base + 60_000, chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '今天聊好了周末去爬山，说好了周六早上八点集合' },
    { id: 'r2', at: base + 120_000, chatId: 'g1', sender: '乙', role: 'user', kind: 'chat', text: '我周六要加班，来不了，下次再约' },
    { id: 'r3', at: base + 180_000, chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '那就改成周日下午三点，地点还是老地方' },
  ];
  for (const r of seed) j.add(r);
  const m = createMemory({ now: () => now, log: noop });

  const graphCalls = { episode: 0, edge: 0, close: 0 };
  const graph = {
    enabled: () => true,
    addEpisode: () => { graphCalls.episode += 1; return { id: 'ep1' }; },
    addEdge: () => { graphCalls.edge += 1; return true; },
    closeEdge: () => { graphCalls.close += 1; return 1; },
    hasActive: () => false,
    isSuppressed: () => false,
  };
  const profileNotes = [];
  const profiles = {
    enabled: true,
    recent: () => [{ key: 'u1', name: '甲', impression: '旧印象' }],
    note: (args) => { profileNotes.push(args); return 1; },
  };
  const chatSaves = [];
  const onChatProfile = (x) => { chatSaves.push(x); return { ok: true }; };
  const prompts = [];
  const defaultPlan = {
    summary: '今天商量了集合安排',
    ranks: [['r1', 'normal']],
    compress: [{ id: 'r3', digest: '改到周日下午三点' }],
    triples: [{ s: '甲', rel: '认识', o: '乙', scope: 'chat' }],
    agreements: ['周六早上八点集合'],
    closed: [{ s: '甲', rel: '约定', o: '周六爬山' }],
    profiles: [{ who: '甲', openid: 'u1', impression: '很热心', tips: '说话直接' }],
    chat: { vibe: '热闹', topics: '约爬山', impression: '积极' },
  };
  let planNow = plan ?? defaultPlan;
  const generate = async (p) => {
    prompts.push(p);
    if (typeof onGenerate === 'function') onGenerate(p);
    return JSON.stringify(planNow);
  };
  const opts = {
    journal: j, graph, memory: m, generate, aliasesOf: () => [], log: noop, now: () => now,
    profiles, profilesEnabled: true, chatImpression: true, isGroupChatId: () => true, onChatProfile,
  };
  if (legacyWrites !== undefined) opts.legacyWrites = legacyWrites;
  const c = createConsolidate(opts);
  return {
    dir, data, day, j, m, c, prompts, graphCalls, profileNotes, chatSaves,
    setPlan: (p) => { planNow = p; },
    run: (o = {}) => c.run({ day, ...o }),
    facts: () => m.listFull('g1', []).chat,
    done: () => {
      try { j.close(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
    },
  };
}

/* ---------------- T27：瘦身 prompt / 落盘 ---------------- */

test('T27a：buildPrompt legacyWrites=false 去掉 agreements/closed/profiles/chat 及上下文；默认仍含', () => {
  const items = [{ line: '[r1] 一句话' }];
  const full = buildPrompt({
    day: '2026-12-18', chatName: 'g1', items, facts: ['旧事实A'], profiles: { enabled: true, lines: ['· 甲：旧印象'] },
    followUp: true, chatImpression: true, chatImpressionChars: 120,
  });
  assert.match(full, /"agreements"/);
  assert.match(full, /"closed":\[\]/);
  assert.match(full, /"profiles":/);
  assert.match(full, /"chat":\{/);
  assert.match(full, /你已经记得的事/);
  assert.match(full, /已经写过的熟人档案/);

  const slim = buildPrompt({
    day: '2026-12-18', chatName: 'g1', items, facts: ['旧事实A'], profiles: { enabled: true, lines: ['· 甲：旧印象'] },
    followUp: true, chatImpression: true, chatImpressionChars: 120, legacyWrites: false,
  });
  assert.doesNotMatch(slim, /"agreements"/);
  assert.doesNotMatch(slim, /"closed"/);
  assert.doesNotMatch(slim, /"profiles"/);
  assert.doesNotMatch(slim, /"chat":\{/);
  assert.doesNotMatch(slim, /agreements：/);
  assert.doesNotMatch(slim, /closed：/);
  assert.doesNotMatch(slim, /profiles：/);
  assert.doesNotMatch(slim, /chat：这个群/);
  assert.doesNotMatch(slim, /你已经记得的事/);
  assert.doesNotMatch(slim, /已经写过的熟人档案/);
  // 保留的正块与格式骨架仍在
  for (const k of ['"summary"', '"ranks"', '"compress"', '"triples"', '1. summary', '2. ranks', '3. compress', '4. triples']) {
    assert.ok(slim.includes(k), `瘦身 prompt 应保留 ${k}`);
  }
  // revoked 是保留块：有候选时仍出现
  const slimRev = buildPrompt({
    day: '2026-12-18', chatName: 'g1', items,
    revocation: { ids: ['r1'], lines: ['[r1] 旧约定'], before: 0 }, legacyWrites: false,
  });
  assert.match(slimRev, /"revoked":\[\]/);
  assert.match(slimRev, /7\. revoked/);
});

test('T27b：legacyWrites=false 实跑——不写 facts/profiles/chat/closed，摘要/评级/压缩/三元组照常', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  const r = rig({ now, legacyWrites: false });
  t.after(r.done);
  const out = await r.run();
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.digests, 1, '摘要照写');
  assert.equal(out.ranked, 1, '评级照常');
  assert.equal(out.compressed, 1, '压缩照常');
  assert.equal(out.triples, 1, '三元组照常');
  assert.equal(out.agreements, 0);
  assert.equal(out.closed, 0);
  assert.equal(out.profiles, 0);
  assert.equal(out.chatProfiles, 0);
  assert.deepEqual(out.agreementOps, []);
  assert.equal(out.followUps, 0);
  // stats 形状完整（面板/测试结构不破）
  for (const k of ['chats', 'rows', 'ranked', 'compressed', 'triples', 'agreements', 'closed', 'revoked',
    'digests', 'suppressed', 'self', 'selfSkip', 'profiles', 'followUps', 'chatProfiles',
    'chatProfilesSkipped', 'agreementOps', 'fallback', 'outdated', 'updated', 'mode', 'errors']) {
    assert.ok(Object.hasOwn(out, k), `stats 缺键 ${k}`);
  }
  assert.equal(r.facts().length, 0, 'facts 不写 agreements');
  assert.equal(r.profileNotes.length, 0, 'profiles.note 不调用');
  assert.equal(r.chatSaves.length, 0, 'onChatProfile 不调用');
  assert.equal(r.graphCalls.edge, 1, 'triples 仍写图');
  assert.equal(r.graphCalls.close, 0, 'closed 不平白关边');
  assert.ok(r.j.get(`day:${r.day}:g1`), '摘要行已落');
  assert.equal(r.j.get('r1').level, 'normal', '评级已改');
  // prompt 瘦身：模型看不到 agreements/profiles/chat
  assert.equal(r.prompts.length, 1);
  assert.doesNotMatch(r.prompts[0], /"agreements"/);
  assert.doesNotMatch(r.prompts[0], /"profiles"/);
  assert.doesNotMatch(r.prompts[0], /"chat":\{/);
});

test('T27c：默认 legacyWrites=true 旧路径逐字兼容（写约定/档案/群印象/关边）', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  const r = rig({ now });
  t.after(r.done);
  const out = await r.run();
  assert.equal(out.ok, true, out.reason);
  assert.equal(out.agreements, 1);
  assert.equal(out.closed, 1);
  assert.equal(out.profiles, 1);
  assert.equal(out.chatProfiles, 1);
  assert.ok(r.facts().some((f) => f.text === '约定：周六早上八点集合'));
  assert.equal(r.profileNotes.length, 1);
  assert.equal(r.profileNotes[0].impression, '很热心');
  assert.equal(r.chatSaves.length, 1);
  assert.equal(r.chatSaves[0].profile.vibe, '热闹');
  assert.equal(r.graphCalls.close, 1);
  assert.match(r.prompts[0], /"agreements"/);
  assert.match(r.prompts[0], /"profiles"/);
  assert.match(r.prompts[0], /"chat":\{/);
});

test('T27d：legacyWrites 为函数时 run 开头取快照（中途切开关不影响本轮到下一轮）', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  let legacy = false;
  const r = rig({
    now,
    legacyWrites: () => legacy,
    // generate 中途翻开关：本轮仍按 run 开头的 false 快照瘦身执行
    onGenerate: () => { legacy = true; },
    plan: {
      summary: '一句话摘要',
      agreements: ['中途切换不该写进来'],
      profiles: [{ who: '甲', openid: 'u1', impression: '中途' }],
    },
  });
  t.after(r.done);
  const out1 = await r.run();
  assert.equal(out1.agreements, 0, '开头 false 快照：本轮不写约定');
  assert.equal(r.profileNotes.length, 0);
  assert.equal(legacy, true, 'generate 中途已翻转开关');

  // 同一份 rig 换个 day（前一天）验证下一次 run 现读变成 true
  const day2 = localDay(now - 2 * DAY);
  const base2 = Date.parse(`${day2}T09:00:00`);
  r.j.add({ id: 'x1', at: base2, chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '昨天说好周一一起吃饭，别忘了' });
  const out2 = await r.c.run({ day: day2 });
  assert.equal(out2.ok, true, out2.reason);
  assert.equal(out2.agreements, 1, '下一轮现读 true 走旧路径');
  assert.equal(r.profileNotes.length, 1);
});

/* ---------------- T22：dueDay 跨日补跑（14 天上限） ---------------- */

function dueRig(now) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-cdue-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const j = createJournal({ file: join(data, 'j.sqlite'), log: noop });
  const m = createMemory({ now: () => now, log: noop });
  const c = createConsolidate({ journal: j, graph: null, memory: m, generate: null, now: () => now, log: noop });
  return {
    j, m, c,
    done: () => {
      try { j.close(); } catch {}
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
    },
  };
}

test('T22a：昨天无行不阻塞前天积压 → 返回最早未完成日；补完后回空', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  const r = dueRig(now);
  t.after(r.done);
  const day2 = localDay(now - 2 * DAY);
  const day3 = localDay(now - 3 * DAY);
  r.j.add({ id: 'a', at: Date.parse(`${day2}T10:00:00`), chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '前天群里聊了点事' });
  r.j.add({ id: 'b', at: Date.parse(`${day3}T10:00:00`), chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '大前天也有积压' });
  // 昨天没有任何行：旧判据在这里永久返回空
  assert.equal(r.c.dueDay({ hour: 4, at: now }), day3, '从最早未完成日补起');
  const r3 = await r.c.run({ day: day3 });
  assert.equal(r3.ok, true, r3.reason);
  assert.equal(r.c.dueDay({ hour: 4, at: now }), day2, '补完最早一天后推进到下一个积压日');
  const r2 = await r.c.run({ day: day2 });
  assert.equal(r2.ok, true, r2.reason);
  assert.equal(r.c.dueDay({ hour: 4, at: now }), '', '全部完成回空');
});

test('T22b：hour 之前不跑；昨天已完成 + 前天未完成仍返回前天', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  const r = dueRig(now);
  t.after(r.done);
  const yday = localDay(now - DAY);
  const day2 = localDay(now - 2 * DAY);
  r.j.add({ id: 'y1', at: Date.parse(`${yday}T10:00:00`), chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '昨天聊了天' });
  r.j.add({ id: 'd2', at: Date.parse(`${day2}T10:00:00`), chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '前天也聊了' });
  r.j.add({ id: `day:${yday}:g1`, at: Date.parse(`${yday}T23:00:00`), chatId: 'g1', role: 'digest', kind: 'digest', level: 'important', text: '昨天摘要' });
  assert.equal(r.c.dueDay({ hour: 4, at: now }), day2);
  assert.equal(r.c.dueDay({ hour: 11, at: now }), '', 'hour 前不跑');
  assert.equal(r.c.dueDay({ hour: 0, at: Date.parse('2026-12-19T00:30:00') }), day2, '过零点后也扫');
});

test('T22c：回溯上限 14 天（第 15 天不再自动补，backlog 仍可见；手动 run 任意日期照跑）', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  const r = dueRig(now);
  t.after(r.done);
  const day15 = localDay(now - 15 * DAY);
  r.j.add({ id: 'o15', at: Date.parse(`${day15}T10:00:00`), chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '半个月前的积压' });
  assert.equal(r.c.dueDay({ hour: 4, at: now }), '', '超 14 天不自动补');
  const bl = r.c.backlog({ days: 30, at: now });
  assert.equal(bl.pending, 1, 'backlog 仍能看见（同源 done 判据）');
  assert.equal(bl.items[0].day, day15);
  // 手动 run 仍可指定任意日期
  const out = await r.c.run({ day: day15 });
  assert.equal(out.ok, true, out.reason);
  assert.ok(r.j.get(`day:${day15}:g1`));
  assert.equal(r.c.dueDay({ hour: 4, at: now }), '');
});

test('T22d：14 天边界内返回最早一天；全部空天不阻塞', async (t) => {
  const now = Date.parse('2026-12-19T10:00:00');
  const r = dueRig(now);
  t.after(r.done);
  const day14 = localDay(now - 14 * DAY);
  r.j.add({ id: 'd14', at: Date.parse(`${day14}T10:00:00`), chatId: 'g1', sender: '甲', role: 'user', kind: 'chat', text: '刚好第 14 天' });
  assert.equal(r.c.dueDay({ hour: 4, at: now }), day14, 'i=14 仍在窗口内');
  // 空天不写任何东西也能正常回空
  const r2 = dueRig(now);
  t.after(r2.done);
  assert.equal(r2.c.dueDay({ hour: 4, at: now }), '');
});
