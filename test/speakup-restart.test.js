/**
 * U15 批 B：speakup 投递回执 + 重启防重。
 *
 * 口径：at-most-once。切段完成后、首段 `send` 之前同步落盘 `inflight`；
 * 结果按 `classifySendResult` 处置并同一次 save 清在途；盘上残留 `inflight`
 * 新建实例时按「可能已发」顺延到 `at + minInterval`，本轮不重发。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpeakUp } from '../src/speakup.js';

const MINUTE = 60_000;
const CFG = {
  enabled: true,
  chatId: 'u1',
  awakeFrom: 0,
  awakeTo: 24,
  minIntervalMinutes: 1,
  maxIntervalMinutes: 1,
  maxPerDay: 3,
  followUps: 1,
  prompt: 'x',
};

const fileOf = (dir) => join(dir, 'speakup.json');
const diskOf = (dir) => JSON.parse(readFileSync(fileOf(dir), 'utf8'));

function make(dir, { raw = '你好呀', send, cfg = {} } = {}) {
  const calls = [];
  const su = createSpeakUp({
    dataDir: dir,
    cfgOf: () => ({ speakUp: { ...CFG, ...cfg } }),
    ownerOf: () => 'u1',
    generate: async () => raw,
    send: async (payload) => {
      calls.push(payload);
      return send ? send(payload, calls.length - 1) : { ok: true, id: 'm1' };
    },
    log: () => {},
  });
  return { su, calls };
}

test('发送前已落盘：首段 send 回调内读盘能看到 inflight，且 requestId 等于 inflight.id', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let seen = null;
  let reqId = '';
  const { su, calls } = make(dir, {
    send: async (payload) => {
      seen = diskOf(dir).inflight;
      reqId = payload.requestId;
      return { ok: true, id: 'm1' };
    },
  });
  const r = await su.fire('测试');
  assert.equal(r.ok, true, r.why);
  assert.equal(calls.length, 1);
  assert.ok(seen, 'send 被调用时 inflight 必须已经在盘上');
  assert.equal(seen.target, 'u1');
  assert.equal(seen.scene, 'c2c');
  assert.ok(seen.id && seen.at > 0);
  assert.equal(reqId, seen.id, '首段 requestId = attemptId');
});

test('成功后：inflight 清除且 nextAt 推进、todayCount+1（同一次 save）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = Date.now();
  const { su } = make(dir, { send: async () => ({ ok: true, id: 'm1' }) });
  const r = await su.fire('测试');
  assert.equal(r.ok, true, r.why);
  const disk = diskOf(dir);
  assert.equal(disk.inflight, undefined, '成功后在盘上清掉 inflight');
  assert.equal(su.state().inflight, undefined);
  assert.ok(disk.nextAt >= before + MINUTE, `nextAt 应推进一个间隔，实际 ${disk.nextAt - before}ms`);
  assert.equal(disk.todayCount, 1);
  assert.equal(disk.day, new Date().toDateString());
});

test('失败分支（definite：rate）：清 inflight 并按 code 重排，不占额度', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = Date.now();
  const { su } = make(dir, { send: async () => ({ ok: false, code: 'rate', message: '太密' }) });
  const r = await su.fire('测试');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'rate');
  const disk = diskOf(dir);
  assert.equal(disk.inflight, undefined, '失败也要清 inflight');
  assert.ok(disk.nextAt >= before + MINUTE && disk.nextAt <= Date.now() + MINUTE + 1000,
    `rate 应重排到 now+1min，实际 ${disk.nextAt - before}ms`);
  assert.equal(Number(disk.todayCount || 0), 0, '明确未发不占今日额度');
});

test('失败分支（definite：quota）：清 inflight 并推到明天', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r3b-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = Date.now();
  const { su } = make(dir, { send: async () => ({ ok: false, code: 'quota', message: '额度用完' }) });
  const r = await su.fire('测试');
  assert.equal(r.ok, false);
  const disk = diskOf(dir);
  assert.equal(disk.inflight, undefined);
  // scheduleNextDay：次日 awakeFrom（CFG.awakeFrom=0）+ 0–30 分钟随机抖动。
  // 不能断言 `> before + 60min`：23 点后本地时间离次日 0 点不足 1 小时，会误报。
  const expectedStart = new Date(Date.now());
  expectedStart.setDate(expectedStart.getDate() + 1);
  expectedStart.setHours(0, 0, 0, 0);
  assert.ok(disk.nextAt >= expectedStart.getTime(), `quota 应推到下一天（≥ 次日 0 点），实际 ${disk.nextAt - before}ms 后`);
  assert.ok(disk.nextAt < expectedStart.getTime() + 30 * MINUTE + 1000, `quota 次日抖动不应超过 30 分钟，实际 ${disk.nextAt - before}ms 后`);
  assert.equal(Number(disk.todayCount || 0), 0);
});

test('review / unknown 视为已用：清 inflight、计数 +1、不重发', async (t) => {
  for (const [name, resp, expectPending] of [
    ['review', { ok: true, pending: true, requestId: 'rh-1' }, true],
    ['unknown', { ok: false, network: true, message: '断线' }, false],
  ]) {
    const dir = mkdtempSync(join(tmpdir(), `roost-speakup-r3c-${name}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const before = Date.now();
    const { su, calls } = make(dir, { send: async () => resp });
    const r = await su.fire('测试');
    assert.equal(r.ok, false, `${name} 不该当成功返回`);
    assert.equal(r.unclear, true, `${name} 应标 unclear`);
    assert.equal(Boolean(r.pending), expectPending);
    assert.equal(calls.length, 1);
    const disk = diskOf(dir);
    assert.equal(disk.inflight, undefined, `${name} 后清 inflight`);
    assert.equal(disk.todayCount, 1, `${name} 视为已用`);
    assert.ok(disk.nextAt >= before + MINUTE, `${name} 按正常间隔顺延，不重试`);
  }
});

test('盘上残留 inflight 新建实例：nextAt ≥ inflight.at + minInterval，tick 本轮不发送', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const at = now - 10_000;
  const inflight = { id: 'speakup:u1:abc:1234', at, scene: 'c2c', target: 'u1' };
  writeFileSync(fileOf(dir), JSON.stringify({
    nextAt: now - 5 * MINUTE,
    todayCount: 1,
    day: new Date(now).toDateString(),
    lastOwnerAt: 0, lastBotAt: 0, lastText: '', silenceUntil: 0, unanswered: 0,
    inflight,
  }), 'utf8');
  const { su, calls } = make(dir);
  const st = su.state();
  assert.equal(st.inflight, undefined, '读入后清掉残留 inflight');
  assert.ok(st.nextAt >= at + MINUTE, `nextAt 至少推到 at+minInterval，实际 ${st.nextAt - at}ms`);
  assert.ok(st.nextAt > now, '本轮已顺延到未来');
  const disk = diskOf(dir);
  assert.equal(disk.inflight, undefined);
  assert.ok(disk.nextAt >= at + MINUTE);
  const r = await su.tick(now);
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0, '恢复后本轮不重发');
});

test('requestId 透传：首段 = inflight.id，第二段 = `${id}:1`', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let inflightId = '';
  const { su, calls } = make(dir, {
    raw: '第一段<<next: 1ms>>第二段',
    send: async (payload, i) => {
      if (i === 0) inflightId = diskOf(dir).inflight?.id || '';
      return { ok: true, id: `m${i}` };
    },
  });
  const r = await su.fire('测试');
  assert.equal(r.ok, true, r.why);
  assert.equal(calls.length, 2, '两段各发一次');
  assert.ok(calls[0].requestId, '首段必须带 requestId');
  assert.equal(calls[0].requestId, inflightId, '首段 requestId 等于落盘的 inflight.id');
  assert.equal(calls[1].requestId, `${inflightId}:1`, '第二段按 ${id}:${seg} 约定');
  assert.equal(diskOf(dir).inflight, undefined, '整轮结束后清 inflight');
});

test('dryRun：清 inflight、不占今日额度、仍返回 ok + dryRun 透传', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-r6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { su, calls } = make(dir, { send: async () => ({ ok: true, dryRun: true }) });
  const r = await su.fire('测试');
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true, 'dryRun 要透传给扩展队列');
  assert.equal(calls.length, 1);
  const disk = diskOf(dir);
  assert.equal(disk.inflight, undefined, 'dryRun 也要清 inflight');
  assert.equal(Number(disk.todayCount || 0), 0, '试运行不占今日额度');
  assert.ok(disk.nextAt > Date.now() - 1000, '试运行后仍正常排下一次');
});
