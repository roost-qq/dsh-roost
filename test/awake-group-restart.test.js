/**
 * U15 批 B：awake 群主动投递回执 + 重启防重。
 *
 * 口径：at-most-once。`wakeGroups` 调 `channelOf().send` 之前落盘
 * `groups[chatId].inflight` 并带 `requestId`；结果按 `classifySendResult`
 * 处置并同一次 save 清在途；读入后残留 inflight 按「已用」结案（当日 count+1、
 * nextAskAt 退避、清标记）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAwake } from '../src/awake.js';

const MINUTE = 60_000;
const NOON = new Date(2026, 0, 15, 14, 0, 0).getTime();
const CFG = {
  enabled: true,
  awakeFrom: 0,
  awakeTo: 0,
  missAfterHours: 6,
  minScore: 0.35,
  casualPerDay: 1,
  maxPerGroupPerDay: 3,
  groupQuietMinutes: 45,
  skipBackoffMinutes: 30,
  skipBackoffMaxMinutes: 360,
  groups: [{ chatId: 'g1', name: '摸鱼群' }],
};

const fileOf = (dir) => join(dir, 'awake.json');
const diskOf = (dir) => JSON.parse(readFileSync(fileOf(dir), 'utf8'));

function make(dir, { t = () => NOON, send, cfg = {} } = {}) {
  const calls = [];
  const awake = createAwake({
    dataDir: dir,
    cfgOf: () => ({ awake: { ...CFG, ...cfg } }),
    channelOf: () => ({
      send: async (payload) => {
        calls.push(payload);
        return send ? send(payload, calls.length - 1) : { ok: true, id: 'm1' };
      },
    }),
    authzOf: () => true,
    // 群里只剩「约定」这一档机会（miss 置 0、casual 强制 0）
    contextOf: ({ chatId }) => ({
      chatId, name: '摸鱼群', mood: { sociability: 1 }, agreements: ['周末看电影'], state: {},
    }),
    generate: async () => '你们在聊啥呢',
    log: () => {},
    now: t,
    rand: () => 0,
  });
  return { awake, calls };
}

test('发送前已落盘：send 回调内读盘能看到 groups[chatId].inflight，且 requestId 等于 inflight.id', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-awake-gr1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let seen = null;
  let reqId = '';
  const { awake, calls } = make(dir, {
    send: async (payload) => {
      seen = diskOf(dir).groups.g1?.inflight;
      reqId = payload.requestId;
      return { ok: true, id: 'm1' };
    },
  });
  const res = await awake.wakeGroups();
  assert.equal(res[0].ok, true, res[0].why);
  assert.equal(calls.length, 1);
  assert.ok(seen, 'send 被调用时 inflight 必须已经在盘上');
  assert.ok(seen.id && seen.at > 0);
  assert.equal(reqId, seen.id, 'requestId 等于在途 attemptId');
});

test('发送成功（sent）：count+1、inflight 清、封禁/退避归零', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-awake-gr2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { awake } = make(dir, { send: async () => ({ ok: true, id: 'm1' }) });
  const res = await awake.wakeGroups();
  assert.equal(res[0].ok, true, res[0].why);
  const st = awake.groupState('g1');
  assert.equal(st.count, 1, '成功计一次当日主动');
  assert.equal(st.inflight, undefined, '内存里清掉 inflight');
  assert.equal(diskOf(dir).groups.g1.inflight, undefined, '盘上也清掉 inflight');
  assert.equal(st.blockedUntil, 0);
  assert.equal(st.skipStreak, 0);
  assert.equal(st.nextAskAt, 0);
});

test('结果不明（network）：视为已用计数+退避、清 inflight、不重发', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-awake-gr3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { awake, calls } = make(dir, {
    send: async () => ({ ok: false, network: true, message: '断线' }),
  });
  const r1 = await awake.wakeGroups();
  assert.equal(r1[0].ok, false);
  const st = awake.groupState('g1');
  assert.equal(st.count, 1, '结果不明按已用扣额度');
  assert.equal(st.inflight, undefined, '清 inflight');
  assert.ok(st.nextAskAt >= NOON + 30 * MINUTE, `应退避 30 分钟，实际 ${st.nextAskAt - NOON}ms`);
  assert.equal(diskOf(dir).groups.g1.inflight, undefined);
  const r2 = await awake.wakeGroups();
  assert.equal(calls.length, 1, '同一轮不重发');
  assert.match(r2[0].why, /刚问过她/);
});

test('quota：写 blockedUntil、不重复计数、清 inflight', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-awake-gr4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { awake } = make(dir, {
    send: async () => ({ ok: false, code: 'quota', message: '额度用完' }),
  });
  const res = await awake.wakeGroups();
  assert.equal(res[0].ok, false);
  const st = awake.groupState('g1');
  assert.ok(st.blockedUntil > NOON, 'quota 要封到明天');
  assert.equal(Number(st.count || 0), 0, '明确未发不计数');
  assert.equal(st.inflight, undefined, '清 inflight');
  assert.equal(diskOf(dir).groups.g1.inflight, undefined);
});

test('带 inflight 的旧 state 启动：当日 count 计入、nextAskAt 退避、inflight 清', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-awake-gr5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const at = NOON - 10_000;
  const today = new Date(at).toDateString();
  writeFileSync(fileOf(dir), JSON.stringify({
    groups: {
      g1: {
        day: today,
        count: 1,
        lastUserAt: at - 3 * 60 * MINUTE,
        inflight: { id: 'awake:g1:abc:1234', at },
      },
    },
    c2c: { lastUserAt: 0 },
    casualDay: '', casualCount: 0,
  }), 'utf8');
  const { awake, calls } = make(dir);
  const st = awake.groupState('g1');
  assert.equal(st.inflight, undefined, '读入后清 inflight');
  assert.equal(st.day, today);
  assert.equal(st.count, 2, '残留 inflight 按已用：当日 count+1');
  assert.equal(st.lastBotAt, at);
  assert.equal(st.nextAskAt, NOON + 30 * MINUTE, 'nextAskAt 退避一个基础间隔');
  const disk = diskOf(dir);
  assert.equal(disk.groups.g1.inflight, undefined, '归一后落盘清掉 inflight');
  assert.equal(disk.groups.g1.count, 2);
  const res = await awake.wakeGroups();
  assert.equal(calls.length, 0, '恢复后本轮不重发');
  assert.equal(res[0].ok, false);
  assert.match(res[0].why, /刚问过她/);
});

test('dryRun：清 inflight、不计数', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-awake-gr6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { awake } = make(dir, { send: async () => ({ ok: true, dryRun: true }) });
  const res = await awake.wakeGroups();
  assert.equal(res[0].dryRun, true);
  const st = awake.groupState('g1');
  assert.equal(Number(st.count || 0), 0, '试运行不占群额度');
  assert.equal(st.inflight, undefined, '试运行也清 inflight');
  assert.equal(diskOf(dir).groups.g1.inflight, undefined);
});
