/**
 * 记忆提炼 todo 排序：一天超过 MAX_CHATS_PER_RUN 个会话时，私聊（主人）优先，
 * 不被发得晚的大群挤到第二天。只改顺序，不改批次数与截断语义。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemory } from '../src/memory.js';
import { createJournal } from '../src/journal.js';
import { createConsolidate, yesterdayOf } from '../src/consolidate.js';

const noop = () => {};

/**
 * 6 个会话：5 个群（首发言依次较早）+ 1 个私聊（首发言最晚，排第 6）。
 * 私聊 chatId 前 8 位 = PRIV0001，群 = GROUP001..GROUP005。
 */
function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-privorder-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const now = Date.parse('2026-11-27T12:00:00');
  const day = yesterdayOf(now);
  const base = Date.parse(`${day}T08:00:00`);
  const j = createJournal({ file: join(data, 'j.sqlite'), log: noop });
  /** 前 8 位必须唯一：buildPrompt 里的 chatName 取 chatId.slice(0,8) */
  const chats = ['GRP0001', 'GRP0002', 'GRP0003', 'GRP0004', 'GRP0005', 'PRIV0001'];
  chats.forEach((cid, idx) => {
    j.add({
      id: `${cid}-r1`, at: base + idx * 60_000, chatId: cid,
      sender: '甲', role: 'user', kind: 'chat',
      text: `在${cid}聊了一件具体的事，涉及排期和成本，细节要记下来`,
    });
  });
  const m = createMemory({ now: () => now, log: noop });
  const seenChats = [];
  const generate = async (p) => {
    const mm = /在「([^」]+)」里聊过的话/.exec(String(p));
    if (mm) seenChats.push(mm[1]);
    return JSON.stringify({ summary: '整理结果' });
  };
  return {
    j, day, seenChats,
    make: (isPrivateChatId) => createConsolidate({
      journal: j, graph: null, memory: m, generate, isPrivateChatId,
      aliasesOf: () => [], log: noop, now: () => now,
    }),
    doneAll: () => {
      try { j.close(); } catch {}
      if (prev === undefined) delete process.env.DSH_ROOST_DATA; else process.env.DSH_ROOST_DATA = prev;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
    },
  };
}

test('私聊排第 6 也先进 todo；原第 5 个群被截断到明天', async () => {
  const r = rig();
  try {
    const c = r.make((cid) => cid === 'PRIV0001');
    const st = await c.run({ day: r.day });
    assert.equal(st.chats, 5, '一轮仍只整理 5 个会话');
    assert.ok(r.seenChats.includes('PRIV0001'), '发得最晚的私聊必须进这一轮');
    assert.ok(!r.seenChats.includes('GRP0005'), '原第 5 个群被私聊挤到明天');
    assert.ok((st.truncated || []).includes('GRP0005'), 'truncated 要如实报被推迟的群');
  } finally { r.doneAll(); }
});

test('私聊排在最前：处理顺序里第一个就是私聊', async () => {
  const r = rig();
  try {
    const c = r.make((cid) => cid === 'PRIV0001');
    await c.run({ day: r.day });
    assert.equal(r.seenChats[0], 'PRIV0001', '私聊应第一个处理');
  } finally { r.doneAll(); }
});

test('不传判据 / 判据全 false：行为与原来一致（按首发言顺序截前 5）', async () => {
  const r = rig();
  try {
    const c = r.make(() => false);
    await c.run({ day: r.day });
    assert.ok(r.seenChats.includes('GRP0005'), '没有私聊判据时第 5 个群照常进');
    assert.ok(!r.seenChats.includes('PRIV0001'), '没有判据时第 6 个仍被推迟');
    for (let i = 1; i < r.seenChats.length; i++) {
      assert.ok(r.seenChats[i - 1] < r.seenChats[i], '同档位保持原顺序');
    }
  } finally { r.doneAll(); }
});

test('判据抛错时按中性排序，不打断巩固', async () => {
  const r = rig();
  try {
    const c = r.make(() => { throw new Error('判据坏了'); });
    const st = await c.run({ day: r.day });
    assert.equal(st.chats, 5, '判据出错也要照常整理 5 个');
    assert.ok(r.seenChats.includes('GRP0005'));
  } finally { r.doneAll(); }
});
