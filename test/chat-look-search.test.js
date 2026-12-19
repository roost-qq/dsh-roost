// 186 · U21：`chat_look` 关键词检索（search）+ 上下文摊开（around）
//
// 走真 SQLite 账本（node:sqlite）验工具端到端契约，而不是只测 mock：
//   · 关键词命中 / 游标分页 / anchor；
//   · LIKE 通配符转义与默认只搜正文；
//   · today 本地日边界；around 前后文与 0–20 夹值、找不到不冒充成功；
//   · 撤回过滤 / 跨会话隐私门 / 轮次额度 / journal 源拒绝 / 模型口径过滤；
//   · schema 与 tool-loader 估算同步。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildToolDefs } from '../src/tools.js';
import { createLedgerReader } from '../src/ledger-read.js';
import { dayOf, startOfDay } from '../src/journal.js';
import * as TL from '../src/tool-loader.js';

const sqlite = process.getBuiltinModule?.('node:sqlite');
const DAY = 86_400_000;

/** 造一份真账本（含 v5 reply_to / v6 media 可选列之外，工具会用到的全部列） */
function seed(dir, rows) {
  const botsDir = join(dir, 'data', 'bots', 'main');
  mkdirSync(botsDir, { recursive: true });
  const file = join(botsDir, 'events.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec(`
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      bot_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      msg_id TEXT,
      user_id TEXT,
      user_name TEXT,
      content TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      time_basis TEXT NOT NULL,
      dedupe TEXT NOT NULL UNIQUE,
      msg_idx TEXT,
      ref_msg_idx TEXT,
      union_openid TEXT,
      quoted TEXT,
      payload TEXT NOT NULL,
      plugin TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      reply_to TEXT
    );
  `);
  const cols = ['id', 'bot_id', 'kind', 'chat_id', 'msg_id', 'user_id', 'user_name', 'content',
    'at', 'observed_at', 'time_basis', 'dedupe', 'payload', 'plugin', 'source', 'reply_to',
    'quoted', 'ref_msg_idx'];
  const ins = db.prepare(`INSERT INTO events (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
  for (const r of rows) {
    const at = r.at ?? Date.now();
    const self = r.self === true;
    ins.run(
      r.id, 'main', r.kind ?? 'group_message', r.chatId ?? 'g1', r.msgId ?? '',
      r.userId ?? '', r.userName ?? '', r.content ?? '', at, at, 'server', r.id,
      r.payload ?? '{}', r.plugin ?? (self ? 'host' : ''), r.source ?? (self ? 'host' : 'gateway'),
      r.replyTo ?? null, r.quoted ?? null, r.refMsgIdx ?? null,
    );
  }
  db.close();
  return file;
}

/**
 * 建一个完整工具夹具：真账本 + `buildToolDefs`；spy 统计实际碰库次数。
 * `recalledOf` 模拟撤回集合；`failLedger` 模拟账本没开。
 */
async function withRig(opts, fn) {
  const {
    rows = [],
    bucket = 'owner',
    kind = 'c2c',
    chatId = 'g1',
    cfg = {},
    sessions = {},
    turnRef = null,
    recalledOf = null,
    failLedger = false,
  } = opts || {};
  const dir = mkdtempSync(join(tmpdir(), 'roost-look-search-'));
  if (rows.length) seed(dir, rows);
  else mkdirSync(join(dir, 'data', 'bots', 'main'), { recursive: true });
  const reader = createLedgerReader({ roostDirOf: () => dir, log: () => {} });
  const calls = { recent: 0, chats: 0, modelSearch: 0, modelAround: 0, journal: 0 };
  const ledger = {
    ...reader,
    available: () => (failLedger ? false : reader.available()),
    recent: (a) => { calls.recent += 1; return reader.recent(a); },
    chats: (a) => { calls.chats += 1; return reader.chats(a); },
    modelSearch: (a) => { calls.modelSearch += 1; return reader.modelSearch(a); },
    modelAround: (a) => { calls.modelAround += 1; return reader.modelAround(a); },
  };
  const journal = {
    recentTimeline: () => { calls.journal += 1; return []; },
    search: async () => [],
    add: () => ({ added: true }),
  };
  const defs = buildToolDefs({
    journal,
    graphOf: () => ({}),
    callerOf: () => ({ bucket, chatId, kind, aliases: [], turnRef }),
    cfgOf: () => cfg,
    ledgerOf: () => ledger,
    sessionOf: (id) => sessions[id] ?? null,
    recalledOf,
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  try {
    return await fn({ look: byName.chat_look, def: byName.chat_look, calls, dir, reader });
  } finally {
    try { reader.close(); } catch { /* 忽略 */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ---------------- 1. search：命中、顺序、游标、anchor、who ---------------- */

test('search：命中当前会话关键词，正序 + anchor + next 游标正确', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 3600_000;
  await withRig({
    rows: [
      { id: 'e1', msgId: 'm1', userName: '张三', content: '暗号 第一条', at: base + 1000 },
      { id: 'e2', msgId: 'm2', self: true, content: '暗号 第二条', at: base + 2000 },
      { id: 'e3', msgId: 'm3', userName: '李四', content: '暗号 第三条', at: base + 3000 },
      { id: 'e4', msgId: 'm4', userName: '王五', content: '暗号 第四条', at: base + 4000 },
    ],
  }, async ({ look }) => {
    const p1 = await look.execute({ what: 'search', q: '暗号', limit: 2 });
    assert.equal(p1.ok, true);
    assert.equal(p1.what, 'search');
    assert.equal(p1.source, 'ledger');
    assert.equal(p1.chatId, 'g1');
    assert.equal(p1.count, 2);
    assert.deepEqual(p1.items.map((x) => x.text), ['暗号 第三条', '暗号 第四条'], '页内正序（老的在前）');
    for (const it of p1.items) {
      assert.ok(it.at > 0 && typeof it.time === 'string' && it.time.length === 5);
      assert.ok(it.who && typeof it.text === 'string');
      assert.equal(typeof it.anchor, 'string');
      assert.match(it.anchor, /^\d+$/);
    }
    assert.equal(p1.next, p1.items[0].anchor, 'next 是本页最老那条的 seq');

    const p2 = await look.execute({ what: 'search', q: '暗号', limit: 2, cursor: p1.next });
    assert.equal(p2.ok, true);
    assert.deepEqual(p2.items.map((x) => x.text), ['暗号 第一条', '暗号 第二条']);
    assert.deepEqual(p2.items.map((x) => x.who), ['张三', '你'], '她自己说的署名为「你」');
    assert.equal(p2.next, '', '翻到底了 next 为空串');
  });
});

/* ---------------- 2. q 空 / 纯空白 ---------------- */

test('search：q 空或纯空白 → 明确提示，不碰库、不吃额度', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const turnRef = { lookCalls: 0 };
  await withRig({
    rows: [{ id: 'e1', msgId: 'm1', userName: '张三', content: '随便什么', at: Date.now() }],
    cfg: { chat: { lookMaxCalls: 3 } },
    turnRef,
  }, async ({ look, calls }) => {
    for (const args of [{ what: 'search' }, { what: 'search', q: '   ' }]) {
      const r = await look.execute(args);
      assert.equal(r.ok, false);
      assert.equal(r.message, '关键词检索要带 q（要找的那句话或词）');
      assert.equal(calls.modelSearch, 0, '参数不合法不该碰库');
      assert.equal(turnRef.lookCalls, 0, '参数不合法不该吃额度');
    }
  });
});

/* ---------------- 3. LIKE 通配符转义 + 默认只搜正文 ---------------- */

test('search：q 里的 % / _ / \\ 按字面匹配，不命中无关行；默认不搜附件', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 60_000;
  await withRig({
    rows: [
      { id: 'e1', userName: '甲', content: '折扣 100% 真便宜', at: base + 1000 },
      { id: 'e2', userName: '乙', content: '折扣 100元 不匹配', at: base + 2000 },
      { id: 'e3', userName: '丙', content: '字段 a_b 下划线', at: base + 3000 },
      { id: 'e4', userName: '丁', content: '字段 axb 普通', at: base + 4000 },
      { id: 'e5', userName: '戊', content: '反斜杠 c:\\dir 测试', at: base + 5000 },
      { id: 'e6', userName: '己', content: '反斜杠 c:dir 测试', at: base + 6000 },
      {
        id: 'e7', userName: '庚', content: '普通正文没有词',
        payload: JSON.stringify({ attachments: [{ type: 'file', filename: '关键文件.pdf' }] }),
        at: base + 7000,
      },
    ],
  }, async ({ look }) => {
    const pct = await look.execute({ what: 'search', q: '100%', limit: 10 });
    assert.deepEqual(pct.items.map((x) => x.who), ['甲'], '% 必须转义成字面量');

    const und = await look.execute({ what: 'search', q: 'a_b', limit: 10 });
    assert.deepEqual(und.items.map((x) => x.who), ['丙'], '_ 必须转义成字面量');

    const bsl = await look.execute({ what: 'search', q: 'c:\\dir', limit: 10 });
    assert.deepEqual(bsl.items.map((x) => x.who), ['戊'], '反斜杠自己先转义');

    const att = await look.execute({ what: 'search', q: '关键文件', limit: 10 });
    assert.equal(att.ok, true);
    assert.equal(att.count, 0, '默认 searchAttachments:false，只搜正文');
  });
});

/* ---------------- 4. today 本地日边界 ---------------- */

test('search：today=true 只返回本地当天 00:00 之后；不传 today 覆盖更早', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const start = startOfDay(dayOf(Date.now()));
  const todayAt = Math.max(Date.now(), start + 1000);
  const ydayAt = start - 60_000;
  await withRig({
    rows: [
      { id: 'e1', userName: '昨天的人', content: '范围词 昨天', at: ydayAt },
      { id: 'e2', userName: '今天的人', content: '范围词 今天', at: todayAt },
    ],
  }, async ({ look }) => {
    const today = await look.execute({ what: 'search', q: '范围词', today: true });
    assert.equal(today.ok, true);
    assert.deepEqual(today.items.map((x) => x.who), ['今天的人'], '昨天 23:59 的不算今天');

    const all = await look.execute({ what: 'search', q: '范围词' });
    assert.deepEqual(all.items.map((x) => x.who), ['昨天的人', '今天的人'], '不传 today 覆盖整个账本窗口');
  });
});

/* ---------------- 5. around：anchor 摊开、夹 0–20、默认 5 ---------------- */

test('search：around 用 search 的 anchor 取前后文；before/after 生效并夹 0–20', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 3600_000;
  const rows = Array.from({ length: 27 }, (_, i) => ({
    id: `e${i + 1}`,
    msgId: `m${i + 1}`,
    userName: `人${i + 1}`,
    content: i + 1 === 24 ? `第${i + 1}条 目标词 锚点` : `第${i + 1}条 内容`,
    at: base + (i + 1) * 1000,
  }));
  await withRig({ rows }, async ({ look }) => {
    const hit = await look.execute({ what: 'search', q: '目标词' });
    assert.equal(hit.count, 1);
    const anchor = hit.items[0].anchor;

    // 中间锚点（第 12 条）+ 默认 before=5 / after=5
    const s12 = await look.execute({ what: 'search', q: '第12条' });
    assert.equal(s12.count, 1);
    const mid = await look.execute({ what: 'around', messageId: s12.items[0].anchor });
    assert.equal(mid.ok, true);
    assert.equal(mid.what, 'around');
    assert.equal(mid.source, 'ledger');
    assert.equal(mid.center, s12.items[0].anchor);
    assert.equal(mid.count, 11, '默认前后各 5 + 中心 1');
    assert.equal(mid.items[5].anchor, mid.center, '中心行在窗口正中');
    assert.ok(mid.items[5].text.includes('第12条'));
    assert.equal(mid.hasMore, true, '前面还有更早的');

    // before 夹 20、after=0：第 24 条往前 20 条 + 中心
    const big = await look.execute({ what: 'around', messageId: anchor, before: 999, after: 0 });
    assert.equal(big.ok, true);
    assert.equal(big.count, 21, 'before 夹在 20，after=0 不再带后面的');
    assert.equal(big.items[0].text, '第4条 内容');
    assert.equal(big.items[20].anchor, anchor, '中心行落在末尾');

    // 负值夹到 0
    const zero = await look.execute({ what: 'around', messageId: s12.items[0].anchor, before: -5, after: -1 });
    assert.equal(zero.ok, true);
    assert.equal(zero.count, 1, 'before/after 负值夹 0，只剩中心行');
    assert.equal(zero.items[0].anchor, s12.items[0].anchor);

    // 按 msg_id / id 也能定位（historyAround 三种都认）
    const byMsg = await look.execute({ what: 'around', messageId: 'm12', before: 1, after: 1 });
    assert.equal(byMsg.ok, true);
    assert.equal(byMsg.center, s12.items[0].anchor);
    const byId = await look.execute({ what: 'around', messageId: 'e12', before: 1, after: 1 });
    assert.equal(byId.center, s12.items[0].anchor);
    assert.equal(hit.items[0].anchor, anchor);
  });
});

/* ---------------- 6. around 找不到 ---------------- */

test('around：不存在 / 不可见的记录 → ok:false 明确提示，不拿空数组冒充', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 60_000;
  await withRig({
    rows: [
      { id: 'e1', msgId: 'm1', userName: '张三', content: '正常消息', at: base + 1000 },
      { id: 'e2', msgId: 'm2', userName: '', content: '插件回复', plugin: 'echo', source: 'plugin', at: base + 2000 },
    ],
  }, async ({ look }) => {
    const missing = await look.execute({ what: 'around', messageId: '99999' });
    assert.equal(missing.ok, false);
    assert.equal(missing.message, '这个会话里没有这条记录（anchor 可能已过期或不在本会话）');
    assert.equal(missing.items, undefined, '不返回空 items');

    const hidden = await look.execute({ what: 'around', messageId: 'm2' });
    assert.equal(hidden.ok, false, '插件回复不可见，不能当中心摊开');
    assert.equal(hidden.message, '这个会话里没有这条记录（anchor 可能已过期或不在本会话）');
  });
});

/* ---------------- 7. 撤回过滤（search 命中 + around 窗口） ---------------- */

test('撤回过滤：search 命中与 around 窗口里的已撤回消息都不露出，中心被撤则拒绝', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 60_000;
  const recalled = new Set(['m1', 'ev2']);
  const recalledOf = (_chatId, ids) => Array.isArray(ids) && ids.some((id) => recalled.has(String(id)));
  await withRig({
    rows: [
      { id: 'ev1', msgId: 'm1', userName: '甲', content: '关键词 一', at: base + 1000 },
      { id: 'ev2', msgId: 'm2', userName: '乙', content: '关键词 二', at: base + 2000 },
      { id: 'ev3', msgId: 'm3', userName: '丙', content: '关键词 三', at: base + 3000 },
      { id: 'ev4', msgId: 'm4', userName: '丁', content: '能看见的邻居', at: base + 4000 },
    ],
    recalledOf,
  }, async ({ look }) => {
    const s = await look.execute({ what: 'search', q: '关键词', limit: 10 });
    assert.equal(s.ok, true);
    assert.deepEqual(s.items.map((x) => x.who), ['丙'], 'msgId 与 eventId 两种口径的撤回都被滤掉');

    const around = await look.execute({ what: 'around', messageId: s.items[0].anchor, before: 2, after: 1 });
    assert.equal(around.ok, true);
    assert.deepEqual(around.items.map((x) => x.who), ['丙', '丁'], '窗口里的已撤回消息同样滤掉');
    assert.equal(around.count, 2);

    const centerRecalled = await look.execute({ what: 'around', messageId: 'm1' });
    assert.equal(centerRecalled.ok, false, '中心行已撤回 → 不摊开它的上下文');
    assert.equal(centerRecalled.message, '这个会话里没有这条记录（anchor 可能已过期或不在本会话）');
  });
});

/* ---------------- 8. 隐私门：跨会话复用同一套判定 ---------------- */

test('隐私门：search/around 复用现有跨会话门，拒绝时一次都不碰库', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 60_000;
  const rows = [
    { id: 'e1', msgId: 'm1', chatId: 'g2', userName: '别群人', content: '跨群内容', at: base + 1000 },
    { id: 'e2', msgId: 'm2', chatId: 'g1', userName: '本群人', content: '本群内容', at: base + 2000 },
  ];
  const sessions = { g2: { kind: 'group', title: 'QQ · 别的群' }, u9: { kind: 'c2c', title: 'QQ · 私聊 某人' } };

  // 群友在群里搜别的群 → 拒，不碰库
  await withRig({ rows, bucket: 'member', kind: 'group', chatId: 'g1', sessions }, async ({ look, calls }) => {
    const r = await look.execute({ what: 'search', chatId: 'g2', q: '跨群内容' });
    assert.equal(r.ok, false);
    assert.equal(calls.modelSearch, 0);
    const r2 = await look.execute({ what: 'around', chatId: 'g2', messageId: 'm1' });
    assert.equal(r2.ok, false);
    assert.equal(calls.modelAround, 0);
  });

  // 主人在群里默认 → 拒，不碰库
  await withRig({
    rows, bucket: 'owner', kind: 'group', chatId: 'g1', sessions,
    cfg: { chat: { crossChatInGroup: false } },
  }, async ({ look, calls }) => {
    const r = await look.execute({ what: 'search', chatId: 'g2', q: '跨群内容' });
    assert.equal(r.ok, false);
    assert.equal(calls.modelSearch, 0);
  });

  // 主人在群里 + 开关打开 → 放行
  await withRig({
    rows, bucket: 'owner', kind: 'group', chatId: 'g1', sessions,
    cfg: { chat: { crossChatInGroup: true } },
  }, async ({ look }) => {
    const r = await look.execute({ what: 'search', chatId: 'g2', q: '跨群内容' });
    assert.equal(r.ok, true);
    assert.equal(r.items[0].who, '别群人');
  });

  // 主人在私聊查群 → 放行（search + around）
  await withRig({
    rows, bucket: 'owner', kind: 'c2c', chatId: 'owner', sessions,
  }, async ({ look }) => {
    const r = await look.execute({ what: 'search', chatId: 'g2', q: '跨群内容' });
    assert.equal(r.ok, true);
    assert.equal(r.name, '别的群');
    const a = await look.execute({ what: 'around', chatId: 'g2', messageId: r.items[0].anchor });
    assert.equal(a.ok, true);
    assert.equal(a.items[0].text, '跨群内容');
  });

  // 私聊目标任何情况下都拒
  await withRig({
    rows, bucket: 'owner', kind: 'c2c', chatId: 'owner', sessions,
  }, async ({ look, calls }) => {
    const r = await look.execute({ what: 'search', chatId: 'u9', q: '跨群内容' });
    assert.equal(r.ok, false);
    assert.match(r.message, /私聊/);
    assert.equal(calls.modelSearch, 0);
  });
});

/* ---------------- 9. 额度：lookMaxCalls 同口径 ---------------- */

test('额度：search/around 计入 lookMaxCalls，失败退款，参数拒绝不吃额度', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 60_000;
  const rows = [
    { id: 'e1', msgId: 'm1', userName: '张三', content: '额度词 内容', at: base + 1000 },
  ];
  const turnRef = { lookCalls: 0 };
  await withRig({ rows, cfg: { chat: { lookMaxCalls: 2 } }, turnRef }, async ({ look, calls }) => {
    assert.equal((await look.execute({ what: 'search', q: '额度词' })).ok, true);
    assert.equal((await look.execute({ what: 'around', messageId: 'm1' })).ok, true);
    const third = await look.execute({ what: 'search', q: '额度词' });
    assert.equal(third.ok, false);
    assert.match(third.message, /已经翻过 2 次/);
    assert.equal(calls.modelSearch, 1, '被拒那一次不再查库');
    assert.equal(turnRef.lookCalls, 2);

    // 参数被拒不吃额度
    const turnRef2 = { lookCalls: 0 };
    await withRig({ rows, cfg: { chat: { lookMaxCalls: 1 } }, turnRef: turnRef2 }, async ({ look: look2, calls: calls2 }) => {
      assert.equal((await look2.execute({ what: 'search', q: '' })).ok, false);
      assert.equal((await look2.execute({ what: 'search', source: 'journal', q: '额度词' })).ok, false);
      assert.equal(turnRef2.lookCalls, 0);
      assert.equal(calls2.modelSearch, 0);
    });

    // 账本没开 → 失败退款
    const turnRef3 = { lookCalls: 0 };
    await withRig({ rows, cfg: { chat: { lookMaxCalls: 1 } }, turnRef: turnRef3, failLedger: true }, async ({ look: look3 }) => {
      const fail = await look3.execute({ what: 'search', q: '额度词' });
      assert.equal(fail.ok, false);
      assert.match(fail.message, /账本没开/);
      assert.equal(turnRef3.lookCalls, 0, '失败要退回这一次额度');
    });
  });
});

/* ---------------- 10. source=journal 明确拒绝 ---------------- */

test('source=journal + search/around → 明确拒绝并指向 memory_search', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const turnRef = { lookCalls: 0 };
  await withRig({
    rows: [{ id: 'e1', msgId: 'm1', userName: '张三', content: '日记词', at: Date.now() }],
    cfg: { chat: { lookMaxCalls: 2 } },
    turnRef,
  }, async ({ look, calls }) => {
    const s = await look.execute({ what: 'search', q: '日记词', source: 'journal' });
    assert.equal(s.ok, false);
    assert.match(s.message, /memory_search/);
    assert.match(s.message, /日记/);
    const a = await look.execute({ what: 'around', messageId: 'm1', source: 'journal' });
    assert.equal(a.ok, false);
    assert.match(a.message, /memory_search/);
    assert.equal(calls.journal, 0, '不误查日记');
    assert.equal(calls.modelSearch + calls.modelAround, 0);
    assert.equal(turnRef.lookCalls, 0);
  });
});

/* ---------------- 11. 模型口径过滤：插件回复 / 命令 / 通知不混入 ---------------- */

test('口径过滤：插件回复、被插件回过的 /命令、通知不混入 search 与 around', async (t) => {
  if (!sqlite?.DatabaseSync) return t.skip('node:sqlite 不可用');
  const base = Date.now() - 60_000;
  await withRig({
    rows: [
      { id: 'e1', msgId: 'm1', userName: '张三', content: '过滤词 真人', at: base + 1000 },
      { id: 'e2', msgId: 'm2', userName: '', content: '过滤词 插件回复', plugin: 'echo', source: 'plugin', at: base + 2000 },
      { id: 'e3', msgId: 'm3', userName: '李四', content: '/过滤词 命令', at: base + 3000 },
      { id: 'e4', msgId: 'm4', userName: '', content: '命令回应', plugin: 'echo', source: 'plugin', replyTo: 'm3', at: base + 3500 },
      { id: 'e5', msgId: 'm5', self: true, content: '过滤词 我自己说的', at: base + 4000 },
      { id: 'e6', msgId: 'm6', // 有名字、来源也像入站，但 kind=notice：与 recent 一样剔除
        userName: '系统', source: 'gateway', kind: 'notice', content: '过滤词 通知', at: base + 5000 },
    ],
  }, async ({ look }) => {
    const s = await look.execute({ what: 'search', q: '过滤词', limit: 10 });
    assert.equal(s.ok, true);
    assert.deepEqual(s.items.map((x) => x.text), ['过滤词 真人', '过滤词 我自己说的']);
    assert.deepEqual(s.items.map((x) => x.who), ['张三', '你']);

    const a = await look.execute({ what: 'around', messageId: 'm1', before: 0, after: 10 });
    assert.equal(a.ok, true);
    assert.deepEqual(a.items.map((x) => x.text), ['过滤词 真人', '过滤词 我自己说的'], '窗口里同样只留真人 + 她自己');
  });
});

/* ---------------- 12. schema / 描述 / 估算同步 ---------------- */

test('schema 与说明：what 新枚举、新参数、描述改写、tool-loader 估算与真实定义一致', async () => {
  const cfg = { chat: { tools: true } };
  const defs = buildToolDefs({
    journal: { recentTimeline: () => [], search: async () => [], add: () => ({}) },
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'g1', kind: 'c2c', aliases: [], turnRef: null }),
    cfgOf: () => cfg,
    ledgerOf: () => null,
  });
  const def = defs.find((d) => d.name === 'chat_look');
  assert.ok(def);
  assert.deepEqual(def.parameters.what.enum, ['recent', 'chats', 'search', 'around']);
  assert.equal(def.parameters.q.type, 'string');
  assert.equal(def.parameters.today.type, 'boolean');
  assert.equal(def.parameters.messageId.type, 'string');
  assert.equal(def.parameters.before.type, 'number');
  assert.equal(def.parameters.after.type, 'number');
  assert.match(def.description, /search/);
  assert.match(def.description, /around/);
  assert.match(def.description, /memory_search/);
  assert.match(def.description, /7 天/);

  const est = TL.estimateToolTokens(def);
  assert.equal(TL.TOOL_LOADER_TOKEN_ESTIMATES.chat_look, est, 'TOOL_LOADER_TOKEN_ESTIMATES.chat_look 必须等于真实定义估算');
  assert.notEqual(est, 239, '描述与参数已变，估算应与旧值 239 不同');
});
