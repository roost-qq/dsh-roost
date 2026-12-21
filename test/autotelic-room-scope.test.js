// 216 自驱观察按会话隔离与证据约束：观察/同步带 chatId、按房间切窗、证据硬校验、
// 游标 seen[]、执行前快照、blocked 等待名单、房间绑定 prompt 裁剪。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as observeMod from '../src/autotelic-observe.js';
import { createChatObserveSync } from '../src/chat-observe-sync.js';
import * as autotelicMod from '../src/autotelic.js';
import { createPlanner } from '../src/autotelic-planner.js';
import { createExecV5 } from '../src/autotelic-exec.js';
import { parseIntents, TAG_VOCAB } from '../src/autotelic-plan.js';

const { createObserve, createEmotionBridge, OBSERVE_CHAT_ID_MAX } = observeMod;
const {
  createAutotelic, buildObservationWindows, normalizeCursor,
  readWaitingObservations, recordWaitingObservation,
  WAITING_FILE, WAITING_MAX, SEEN_MAX, WINDOW_MAX_ROWS, STATE_FILE,
} = autotelicMod;

const goodTag = TAG_VOCAB[0].tag;

function freshDir(t) {
  const d = mkdtempSync(join(tmpdir(), 'roost-room-216-'));
  t.after(() => { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 回收 */ } });
  return d;
}

function obsRow(id, at, text, chatId, source = 'chat', tag = '牵挂') {
  return { id, at, ts: at, source, tag, text, chatId };
}

/** 内存观察桩：decide 只用 observe.list({limit}) */
function stubObserve(rowsRef) {
  return { list: () => rowsRef.rows };
}

function capturingPlanner() {
  const calls = [];
  return {
    calls,
    planner: {
      decideRound: async (o) => {
        calls.push(o);
        return { outcome: 'all-dead', candidates: [], verdicts: [], tickets: [], deadReasons: [] };
      },
    },
  };
}

function makeObserve(file) {
  return createObserve({
    file,
    hooks: {
      write: (f, text) => appendFileSync(f, text, 'utf8'),
      schedule: () => () => {},
    },
    flushMs: 1,
    maxBuffer: 1000,
  });
}

/* 1. append 落 chatId、归一/上限；旧行可读；list({chatId}) 精确过滤，'' 不含 source=chat */
test('1. observe：chatId 归一/上限、旧行兼容、list 按房间与本地窗口过滤', (t) => {
  const dir = freshDir(t);
  const file = join(dir, 'observations.jsonl');
  /** 先写两条旧格式行（无 chatId 字段）：旧 chat 行 + 旧 note 行 */
  appendFileSync(file, [
    JSON.stringify({ id: 'old-chat', ts: 10, source: 'chat', tag: '牵挂', text: '旧聊天行没有 chatId 字段', salience: 1 }),
    JSON.stringify({ id: 'old-note', ts: 11, source: 'note', tag: '牵挂', text: '旧本地行没有 chatId 字段', salience: 1 }),
  ].join('\n') + '\n', 'utf8');
  const ob = makeObserve(file);
  const r1 = ob.append({ source: 'chat', tag: '牵挂', text: '房间A里说的一件具体事', salience: 1, ts: 20, chatId: '  roomA  ' });
  assert.equal(r1.ok, true);
  assert.equal(r1.row.chatId, 'roomA', 'trim 归一');
  const longId = 'x'.repeat(200);
  const r2 = ob.append({ source: 'chat', tag: '牵挂', text: '超长房间号也要被截断后仍可写', salience: 1, ts: 21, chatId: longId });
  assert.equal(r2.row.chatId.length, OBSERVE_CHAT_ID_MAX, 'chatId 上限截断');
  ob.append({ source: 'emotion', tag: '牵挂', text: '本地情绪观察不属于任何群', salience: 1, ts: 22 });
  ob.append({ source: 'chat', tag: '牵挂', text: '无 chatId 的 chat 行会被隔离', salience: 1, ts: 23 });
  ob.flush();

  const all = ob.list({});
  assert.ok(all.some((r) => r.id === 'old-chat'), '旧行无 chatId 照常可读');
  assert.ok(all.some((r) => r.id === 'old-note'), '旧 note 行照常可读');
  const roomA = ob.list({ chatId: 'roomA' });
  assert.deepEqual(roomA.map((r) => r.id), [r1.row.id], '房间窗口精确匹配 chatId 且仅 source=chat');
  assert.equal(roomA[0].text, '房间A里说的一件具体事');
  const local = ob.list({ chatId: '' });
  assert.ok(local.some((r) => r.id === 'old-note'), '本地窗口包含旧 note');
  assert.ok(local.some((r) => r.source === 'emotion'), '本地窗口包含 emotion');
  assert.equal(local.some((r) => r.source === 'chat'), false, 'chatId:"" 本地窗口不得含 source=chat（旧 chat 行也不行）');
  assert.equal(ob.byTag('牵挂', { chatId: 'roomA' }).length, 1, 'byTag 支持房间过滤');
  assert.equal(ob.stats().total, all.length, 'stats 不破坏');
  assert.equal(ob.list({ chatId: 'roomB' }).length, 0);
});

/* 2. chat-observe-sync：带 chatId、跨群同文不互相去重、无 chatId/不允许房间跳过并 warn 一次 */
test('2. 同步：每条 append 带 chatId、跨群同文不同 key、无 chatId 跳过、不允许房间 warn 一次', (t) => {
  const dir = freshDir(t);
  const file = join(dir, 'observations.jsonl');
  const observe = makeObserve(file);
  const same = '主人今天认真说了一件事，希望她一直记得这件事。';
  const rows = [
    { role: 'user', chatId: 'roomA', text: same, at: 1000 },
    { role: 'user', chatId: 'roomB', text: same, at: 1000 }, // 同文同时间，但不同房间
    { role: 'user', text: '没有 chatId 的旧行应该跳过，不能串进任何群', at: 1001 },
    { role: 'user', chatId: 'roomDenied', text: '不允许的房间不该写入观察', at: 1002 },
    { role: 'bot', chatId: 'roomDenied', text: '不允许的房间第二条，只 warn 一次', at: 1003 },
  ];
  const logs = [];
  const sync = createChatObserveSync({
    journal: { listChat: () => rows },
    observe,
    ownerId: () => 'owner1',
    isChatAllowed: (cid) => (cid === 'roomA' || cid === 'roomB' ? true : { allowed: false, reason: '未允许的群' }),
    log: (s) => logs.push(s),
  });
  assert.equal(sync.collect(), 2, 'A、B 两条写入；同文不互相去重');
  assert.equal(sync.collect(), 0, '第二轮去重为 0');
  const a = observe.list({ chatId: 'roomA' });
  const b = observe.list({ chatId: 'roomB' });
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.equal(a[0].chatId, 'roomA');
  assert.equal(b[0].chatId, 'roomB');
  assert.equal(observe.list({ chatId: 'roomDenied' }).length, 0, '不允许的房间不写');
  assert.equal(observe.list({}).filter((r) => !r.chatId).length, 0, '无 chatId 的行也没写');
  assert.equal(logs.filter((s) => s.includes('未允许的群')).length, 1, '同一拒绝原因只 warn 一次');
  assert.ok(logs.some((s) => s.includes('无 chatId')), '无 chatId 跳过给 warn');
  assert.equal(logs.filter((s) => s.includes('无 chatId')).length, 1, '无 chatId 也只 warn 一次');
});

/* 3. 两群观察切窗互不混：房间 A 窗口不含 B 文本；一次只喂一个窗口 */
test('3. 切窗：两群观察分窗、按最新时间倒序、一次决策只喂一个房间窗口', async (t) => {
  const dir = freshDir(t);
  const rows = [
    obsRow('a1', 1000, '群A的第一条观察文本', 'roomA'),
    obsRow('a2', 2000, '群A的第二条观察文本', 'roomA'),
    obsRow('b1', 3000, '群B的第一条观察文本', 'roomB'),
    obsRow('b2', 4000, '群B的第二条观察文本', 'roomB'),
  ];
  const ref = { rows };
  const { calls, planner } = capturingPlanner();
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe: stubObserve(ref), planner, log: () => {} });
  const r1 = await e.decide({ round: 1 });
  assert.equal(r1.window.kind, 'room');
  assert.equal(r1.window.chatId, 'roomB', '最新一条时间更晚的房间先喂');
  assert.deepEqual(calls[0].observations.map((o) => o.id), ['b1', 'b2']);
  assert.ok(calls[0].observations.every((o) => !o.text.includes('群A')), 'B 窗口不含 A 文本');
  const r2 = await e.decide({ round: 2 });
  assert.equal(r2.window.chatId, 'roomA');
  assert.deepEqual(calls[1].observations.map((o) => o.id), ['a1', 'a2']);
  assert.ok(calls[1].observations.every((o) => !o.text.includes('群B')), 'A 窗口不含 B 文本');
  assert.equal((await e.decide({ round: 3 })).outcome, 'skipped-seen', '两窗都已见后定时不再跑');
});

/* 4. 证据 id 来自 B 群而规划 A → 候选作废（deadReason 可见） */
test('4. 证据硬校验：用 B 群观察 id 给 A 群候选当证据 → 作废并给出 deadReason', async (t) => {
  const dir = freshDir(t);
  const rows = [
    obsRow('a1', 5000, '群A的第一条具体观察', 'roomA'),
    obsRow('a2', 6000, '群A的第二条具体观察', 'roomA'),
    obsRow('b1', 1000, '群B的第一条观察不应被引用', 'roomB'),
    obsRow('b2', 2000, '群B的第二条观察不应被引用', 'roomB'),
  ];
  const observe = stubObserve({ rows });
  let gateCalls = 0;
  const planner = createPlanner({
    decisionFile: join(dir, 'decisions.jsonl'),
    intentTurn: async () => JSON.stringify([{
      title: '整理群A提到的东西', tag: goodTag, reason: '两次注意到',
      evidence: ['a1', 'b1'], // b1 属于群B，不在选中窗口
    }]),
    gateTurn: async () => { gateCalls += 1; return '[]'; },
  });
  const exec = null;
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe, planner, executor: exec, log: () => {} });
  const r = await e.decide({ round: 1 });
  assert.equal(r.outcome, 'all-dead');
  assert.equal(r.tickets.length, 0);
  assert.equal(gateCalls, 0, '全灭轮不调把关');
  assert.ok(r.deadReasons.some((x) => x.includes('观察窗口之外')), `deadReasons 可见：${JSON.stringify(r.deadReasons)}`);
});

/* 5. 证据条数与不同时间：<2 / >8 / 同一时间作废；2..8 且 ≥2 不同时间通过 */
test('5. 证据硬校验：<2、>8、同一时间戳作废；2..8 且 ≥2 不同时间通过', () => {
  const obs = [
    { id: 'v1', at: 1, source: 'chat', text: '一条' },
    { id: 's1', at: 10, source: 'chat', text: '同时间一' },
    { id: 's2', at: 10, source: 'chat', text: '同时间二' },
    { id: 'p1', at: 100, source: 'chat', text: '一' },
    { id: 'p2', at: 200, source: 'chat', text: '二' },
    { id: 'p3', at: 300, source: 'chat', text: '三' },
    ...Array.from({ length: 9 }, (_, i) => ({ id: `m${i + 1}`, at: 1000 + i * 10, source: 'chat', text: `多${i + 1}` })),
    ...Array.from({ length: 8 }, (_, i) => ({ id: `q${i + 1}`, at: 2000 + i * 10, source: 'chat', text: `八${i + 1}` })),
  ];
  const cand = (title, evidence) => ({ title, tag: goodTag, reason: '两次注意到', evidence });
  const raw = JSON.stringify([
    cand('只有一条证据', ['v1']),
    cand('九条证据超上限', ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']),
    cand('同时间不算两次', ['s1', 's2']),
    cand('三条合法候选', ['p1', 'p2', 'p3']),
    cand('八条合法边界', ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7', 'q8']),
  ]);
  const r = parseIntents(raw, { observations: obs, maxCandidates: 8 });
  assert.deepEqual(r.candidates.map((c) => c.title), ['三条合法候选', '八条合法边界']);
  assert.equal(r.deadReasons.length, 3, `三条作废：${JSON.stringify(r.deadReasons)}`);
  assert.ok(r.deadReasons.some((x) => x.includes('只有 1 条')), '<2 作废');
  assert.ok(r.deadReasons.some((x) => x.includes('上限 8')), '>8 作废');
  assert.ok(r.deadReasons.some((x) => x.includes('时间全部相同')), '同一时间作废');
});

/* 6. 本地窗口与房间窗口分离：emotion/note 不能当 A 群证据；本地窗口自身可走通用链路 */
test('6. 本地与房间分离：本地来源不进房间窗与证据；本地窗口自身可决策+执行守卫通过', async (t) => {
  const dir = freshDir(t);
  const rows = [
    obsRow('a1', 5000, '群A的第一条观察', 'roomA'),
    obsRow('a2', 6000, '群A的第二条观察', 'roomA'),
    obsRow('l1', 3000, '本地情绪或笔记条目一', '', 'note'),
    obsRow('l2', 4000, '本地情绪或笔记条目二', '', 'emotion'),
  ];
  const { calls, planner } = capturingPlanner();
  const e1 = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe: stubObserve({ rows }), planner, log: () => {} });
  const r1 = await e1.decide({ round: 1 });
  assert.equal(r1.window.kind, 'room');
  assert.equal(r1.window.chatId, 'roomA');
  assert.deepEqual(calls[0].observations.map((o) => o.id), ['a1', 'a2'], '房间窗口不含本地 emotion/note');
  assert.equal(calls[0].observations.some((o) => o.id === 'l1' || o.id === 'l2'), false);
  /** 本地 id 不能当 A 群证据（窗口 id 集合校验） */
  const bad = parseIntents(JSON.stringify([{ title: '拿本地当群证据', tag: goodTag, reason: 'x', evidence: ['a1', 'l1'] }]), {
    observations: calls[0].observations,
  });
  assert.equal(bad.candidates.length, 0);
  assert.ok(bad.deadReasons.some((x) => x.includes('观察窗口之外')));

  /** 只有本地来源：独立本地窗口可走完整链路（决策→ticket→执行守卫通过） */
  const dir2 = freshDir(t);
  const localRows = { rows: [
    obsRow('l1', 1000, '她自己写下的一条本地笔记', '', 'note'),
    obsRow('l2', 2000, '又过一段时间想起这件事', '', 'note'),
  ] };
  const realPlanner = createPlanner({
    decisionFile: join(dir2, 'decisions.jsonl'),
    intentTurn: async () => JSON.stringify([{ title: '整理自己的本地笔记', tag: goodTag, reason: '两次想起', evidence: ['l1', 'l2'] }]),
    gateTurn: async () => JSON.stringify([{ i: 1, verdict: 'pass', why: '是她自己的事' }]),
  });
  let ran = 0;
  let verifyRes = null;
  let gotTicket = null;
  const executor = {
    async run(ticket, opts) {
      ran += 1;
      gotTicket = ticket;
      verifyRes = opts?.verify ? await opts.verify(ticket) : null;
      return { status: 'done' };
    },
  };
  const e2 = createAutotelic({
    dir: dir2, cfgOf: () => ({ enabled: true }), observe: stubObserve(localRows),
    planner: realPlanner, executor, log: () => {},
  });
  const d = await e2.decide({ round: 1 });
  assert.equal(d.outcome, 'tickets');
  const ticket = d.tickets[0];
  assert.equal(ticket.evidenceSnapshot.kind, 'local');
  assert.equal(ticket.evidenceSnapshot.chatId, '');
  const ex = await e2.execute(ticket);
  assert.equal(ex.ok, true, ex.why || '');
  assert.equal(ran, 1);
  assert.equal(verifyRes?.ok, true, '本地窗口签名未变，守卫放行');
  assert.deepEqual(gotTicket.evidenceSnapshot.items.map((i) => i.id), ['l1', 'l2']);
});

/* 7. 旧 chat 行无 chatId 不进任何房间窗口（也不进本地窗口） */
test('7. 旧 chat 行无 chatId：不进任何房间窗口/本地窗口，直接 skipped-no-observation', async (t) => {
  const dir = freshDir(t);
  const rows = [
    obsRow('old1', 1000, '旧聊天行一没有 chatId', ''),
    obsRow('old2', 2000, '旧聊天行二没有 chatId', ''),
    obsRow('a1', 3000, '房间A只有一条不够成窗', 'roomA'),
  ];
  const { calls, planner } = capturingPlanner();
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe: stubObserve({ rows }), planner, log: () => {} });
  const r = await e.decide({ round: 1 });
  assert.equal(r.outcome, 'skipped-no-observation');
  assert.equal(r.ok, false);
  assert.equal(calls.length, 0, '无可用窗口不调 planner');
  const wins = buildObservationWindows(rows.map((r0) => ({ ...r0 })));
  assert.equal(wins.length, 0, '旧 chat 行不参与切窗');
});

/* 8. 游标 seen[]：同 signature 第二次定时 skip；新观察后 signature 变化可再决策；旧字符串游标兼容 */
test('8. 游标：seen 数组去重、窗口变化后可再决策、旧字符串游标兼容重写', async (t) => {
  const dir = freshDir(t);
  const stateFile = join(dir, STATE_FILE);
  /** 先放一个旧格式字符串游标（兼容读入，不能崩也不能丢） */
  writeFileSync(stateFile, JSON.stringify({ cursor: 'legacy-string-signature', project: null }), 'utf8');
  assert.deepEqual(normalizeCursor('legacy-string-signature'), { seen: ['legacy-string-signature'] });
  assert.equal(normalizeCursor(Array.from({ length: 70 }, (_, i) => `s${i}`)).seen.length, SEEN_MAX, 'seen 上限 64 裁旧');
  assert.equal(normalizeCursor(Array.from({ length: 70 }, (_, i) => `s${i}`)).seen.at(-1), 's69');

  const ref = { rows: [
    obsRow('a1', 1000, '第一次观察内容', 'roomA'),
    obsRow('a2', 2000, '第二次观察内容', 'roomA'),
  ] };
  const { calls, planner } = capturingPlanner();
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe: stubObserve(ref), planner, log: () => {} });
  const r1 = await e.decide({ round: 1 });
  assert.equal(r1.ok, true);
  assert.equal(calls.length, 1);
  const sig1 = r1.window.signature;
  const saved1 = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.ok(Array.isArray(saved1.cursor.seen), '游标以 seen 数组落盘');
  assert.ok(saved1.cursor.seen.includes(sig1));
  assert.ok(saved1.cursor.seen.includes('legacy-string-signature'), '旧字符串游标兼容保留');

  const r2 = await e.decide({ round: 2 });
  assert.equal(r2.outcome, 'skipped-seen', '同 signature 第二次定时运行 skip');
  assert.equal(calls.length, 1, '不重复调 planner');

  ref.rows = [...ref.rows, obsRow('a3', 3000, '窗口里出现的新观察改变了签名', 'roomA')];
  const r3 = await e.decide({ round: 3 });
  assert.equal(r3.ok, true);
  assert.notEqual(r3.window.signature, sig1, '新观察后窗口签名改变');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].observations.length, 3);
  const seen3 = JSON.parse(readFileSync(stateFile, 'utf8')).cursor.seen;
  assert.ok(seen3.includes(r3.window.signature));
});

/* 9. blocked/等待名单：执行时窗口已变 → blocked 不执行；同证据不重复等待；窗口变化后可重试 */
test('9. 执行前快照：窗口已变 blocked 不执行、签名落等待名单、同证据不重复、新窗口可重试', async (t) => {
  const dir = freshDir(t);
  const ref = { rows: [
    obsRow('a1', 1000, '房间A观察一', 'roomA'),
    obsRow('a2', 2000, '房间A观察二', 'roomA'),
  ] };
  const observe = stubObserve(ref);
  const makePlanner = () => createPlanner({
    decisionFile: join(dir, 'decisions.jsonl'),
    intentTurn: async () => JSON.stringify([{ title: '整理房间A的事', tag: goodTag, reason: '两次注意到', evidence: ['a1', 'a2'] }]),
    gateTurn: async () => JSON.stringify([{ i: 1, verdict: 'pass', why: '可以' }]),
  });
  let stepped = 0;
  const executor = createExecV5({
    hooks: { execStep: async () => { stepped += 1; return { ok: true, observation: '做完了' }; } },
    log: {},
  });
  const e = createAutotelic({
    dir, cfgOf: () => ({ enabled: true }), observe, planner: makePlanner(), executor, log: () => {},
  });
  const d1 = await e.decide({ round: 1 });
  assert.equal(d1.tickets.length, 1);
  const t1 = d1.tickets[0];
  const sig1 = t1.evidenceSnapshot.signature;
  assert.ok(sig1);

  /** 执行前窗口出现新观察 → 签名变了 */
  ref.rows.push(obsRow('a3', 3000, '执行前窗口里冒出的新观察', 'roomA'));
  const b1 = await e.execute(t1);
  assert.equal(b1.ok, false);
  assert.equal(b1.status, 'blocked', '窗口变化按 blocked 结果处理');
  assert.equal(b1.blocked, true);
  assert.match(String(b1.why), /窗口签名已变化/);
  assert.equal(stepped, 0, '旧证据一步都不执行');
  const waitingFile = join(dir, WAITING_FILE);
  assert.equal(existsSync(waitingFile), true, 'blocked 签名落盘等待名单');
  assert.ok(readWaitingObservations(waitingFile).some((x) => x.signature === sig1));

  /** 同证据再次执行：命中等待名单，不重复等待/不重复记录、仍不执行 */
  const b2 = await e.execute(t1);
  assert.equal(b2.status, 'blocked');
  assert.equal(b2.alreadyWaiting, true);
  assert.equal(b2.waitingAdded, false);
  assert.equal(readWaitingObservations(waitingFile).length, 1, '同签名不重复入名单');
  assert.equal(stepped, 0);

  /** 窗口确实变了（新签名未被 blocked）→ 新一轮决策可重试并执行 */
  const d2 = await e.decide({ round: 2 });
  assert.equal(d2.tickets.length, 1);
  const t2 = d2.tickets[0];
  assert.notEqual(t2.evidenceSnapshot.signature, sig1);
  const ok = await e.execute(t2);
  assert.equal(ok.ok, true, ok.why || '');
  assert.equal(ok.status, 'done');
  assert.equal(stepped, 1);
});

/* 10. 执行前快照：执行器只拿快照行，注入伪窗口外 id 被拒 */
test('10. 执行前快照：执行器只拿快照证据；伪造/窗口外 id 与缺快照被拒', async (t) => {
  const dir = freshDir(t);
  const ref = { rows: [
    obsRow('a1', 1000, '房间A观察一', 'roomA'),
    obsRow('a2', 2000, '房间A观察二', 'roomA'),
    obsRow('b1', 500, '房间B观察一不应混入', 'roomB'),
    obsRow('b2', 600, '房间B观察二不应混入', 'roomB'),
  ] };
  let calls = 0;
  const fakePlanner = {
    decideRound: async () => {
      calls += 1;
      return {
        outcome: 'tickets', candidates: [], verdicts: ['pass'], whys: ['ok'], deadReasons: [],
        tickets: [{
          id: `tk-${calls}`, intent: '整理房间A的事', tag: goodTag, reason: '两次注意到',
          evidence: ['a1', 'a2'], steps: [{ desc: '读笔记', level: 'read-only' }],
          budget: { maxSteps: 2, timeoutMs: 1000 }, ownerSide: false,
        }],
      };
    },
  };
  let ran = 0;
  let got = null;
  let verifyRes = null;
  const executor = {
    async run(ticket, opts) {
      ran += 1;
      got = ticket;
      verifyRes = opts?.verify ? await opts.verify(ticket) : null;
      return { status: 'done' };
    },
  };
  const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe: stubObserve(ref), planner: fakePlanner, executor, log: () => {} });
  const d = await e.decide({ round: 1 });
  const ticket = d.tickets[0];
  assert.equal(ticket.chatId, 'roomA');
  assert.equal(ticket.windowKind, 'room');
  assert.deepEqual(ticket.evidenceSnapshot.items.map((i) => i.id), ['a1', 'a2'], '快照只含选中窗口行');
  assert.ok(ticket.evidenceSnapshot.items.every((i) => !String(i.text).includes('房间B')), '快照不含别群文本');
  const ok = await e.execute(ticket);
  assert.equal(ok.ok, true, ok.why || '');
  assert.equal(verifyRes?.ok, true);
  assert.ok(got.evidenceSnapshot, '执行器拿到的是不可变快照');
  assert.equal(Object.isFrozen(got.evidenceSnapshot), true);
  assert.deepEqual(got.evidenceSnapshot.items.map((i) => i.id), ['a1', 'a2']);
  assert.equal(got.evidenceSnapshot.items.some((i) => String(i.text).includes('房间B')), false);

  /** 伪造窗口外/别群证据 id → 直接拒绝，不调执行器 */
  const tampered = { ...ticket, evidence: ['a1', 'b1'] };
  const bad = await e.execute(tampered);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'rejected');
  assert.match(String(bad.why), /快照/);
  assert.equal(ran, 1, '篡改单一步都不执行');
  /** 缺快照但带证据 → 拒绝 */
  const noSnap = { ...ticket, evidence: ['a1', 'a2'], evidenceSnapshot: undefined };
  const bad2 = await e.execute(noSnap);
  assert.equal(bad2.status, 'rejected');
  assert.equal(ran, 1);
});

/* 11. 房间绑定 prompt 裁剪：不含别群文本与全局人格/技能段；本地窗口保持原行为 */
test('11. 房间绑定 prompt：只标本群、不拼全局人格/技能段；本地窗口仍保留全局段', async (t) => {
  const dir = freshDir(t);
  let captured = '';
  const mk = () => createPlanner({
    decisionFile: join(dir, `d-${Math.random()}.jsonl`),
    intentTurn: async (prompt) => { captured = prompt; return '[]'; },
    gateTurn: async () => '[]',
  });
  const observations = [
    { id: 'a1', at: 1000, source: 'chat', text: '群A文本一' },
    { id: 'a2', at: 2000, source: 'chat', text: '群A文本二' },
  ];
  await mk().decideRound({
    round: 1, observations,
    persona: { summary: 'SECRET-PERSONA', instinctExtra: 'SECRET-INSTINCT' },
    skillIndex: 'SKILL-INDEX-SECRET',
    constraintRulesText: '- 不要半夜说话',
    scope: { kind: 'room', chatId: 'roomA' },
  });
  assert.match(captured, /本窗口仅来自群 roomA/, 'prompt 显式标注房间');
  assert.match(captured, /2~8 条/, '意图 prompt 写明 evidence 条数规则');
  assert.match(captured, /当前观察窗口/, '意图 prompt 写明证据须在当前窗口');
  assert.match(captured, /不要半夜说话/, '约束段保留');
  assert.equal(/SECRET-PERSONA|SECRET-INSTINCT|SKILL-INDEX-SECRET/.test(captured), false, '房间窗口不注入全局人格/技能内容');
  assert.equal(/人格卡摘要|本能层附加段|【技能索引|【她是谁/.test(captured), false, '房间窗口不拼全局人格/技能段标题');
  assert.equal(/群B文本|其它群观察/.test(captured), false, '不含别群文本');
  assert.match(captured, /群A文本一/);

  /** 本地窗口保持现有行为：人格/本能/技能段照旧 */
  let localPrompt = '';
  await createPlanner({
    decisionFile: join(dir, 'local-decisions.jsonl'),
    intentTurn: async (prompt) => { localPrompt = prompt; return '[]'; },
    gateTurn: async () => '[]',
  }).decideRound({
    round: 2, observations,
    persona: { summary: 'LOCAL-PERSONA', instinctExtra: 'LOCAL-INSTINCT' },
    skillIndex: 'LOCAL-SKILL',
    constraintRulesText: '- 不要半夜说话',
    scope: { kind: 'local', chatId: '' },
  });
  assert.match(localPrompt, /人格卡摘要/);
  assert.match(localPrompt, /LOCAL-PERSONA/);
  assert.match(localPrompt, /技能索引/);
  assert.match(localPrompt, /LOCAL-SKILL/);
});

/* 12. 房间窗口 <2 条或同时间 → 不产生窗口（skipped-no-observation） */
test('12. 窗口门槛：<2 条、同一时间戳都不成窗 → skipped-no-observation', async (t) => {
  const cases = [
    [obsRow('a1', 1000, '只有一条', 'roomA')],
    [obsRow('a1', 1000, '同时间一', 'roomA'), obsRow('a2', 1000, '同时间二', 'roomA')],
    [obsRow('l1', 1000, '本地同时间一', '', 'note'), obsRow('l2', 1000, '本地同时间二', '', 'note')],
  ];
  for (const rows of cases) {
    const dir = freshDir(t);
    const { calls, planner } = capturingPlanner();
    const e = createAutotelic({ dir, cfgOf: () => ({ enabled: true }), observe: stubObserve({ rows }), planner, log: () => {} });
    const r = await e.decide({ round: 1 });
    assert.equal(r.outcome, 'skipped-no-observation');
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0);
  }
  /** 超 40 条只取最近 40 条（升序），签名与内容符合上限 */
  const many = Array.from({ length: 50 }, (_, i) => obsRow(`m${i + 1}`, 1000 + i * 100, `第${i + 1}条观察`, 'roomA'));
  const wins = buildObservationWindows(many);
  assert.equal(wins.length, 1);
  assert.equal(wins[0].rows.length, WINDOW_MAX_ROWS);
  assert.equal(wins[0].rows[0].id, 'm11', '保留最近 40 条');
  assert.equal(wins[0].rows.at(-1).id, 'm50');
});

/* 13. 等待名单落盘：上限 256 裁旧、损坏容忍、旧数组形状兼容、同签名不重复 */
test('13. 等待名单：≤256 裁旧、损坏容忍重写、同签名去重', (t) => {
  const dir = freshDir(t);
  const file = join(dir, WAITING_FILE);
  writeFileSync(file, '{这不是合法 JSON', 'utf8');
  assert.deepEqual(readWaitingObservations(file), [], '损坏文件按空名单容忍');
  const first = recordWaitingObservation(file, { signature: 'sig0', chatId: 'roomA', why: 'test' });
  assert.equal(first.ok, true);
  assert.equal(first.added, true);
  assert.equal(readWaitingObservations(file).length, 1, '损坏后重写恢复');
  for (let i = 1; i <= 260; i++) recordWaitingObservation(file, { signature: `sig${i}`, chatId: 'roomA', at: i });
  const list = readWaitingObservations(file);
  assert.equal(list.length, WAITING_MAX, '上限 256 裁旧');
  assert.equal(list.some((x) => x.signature === 'sig0'), false, '最旧的被裁掉');
  assert.equal(list.at(-1).signature, 'sig260');
  const dup = recordWaitingObservation(file, { signature: 'sig260' });
  assert.equal(dup.added, false, '同签名不重复加');
  assert.equal(readWaitingObservations(file).length, WAITING_MAX);
  /** 旧数组字符串形状兼容 */
  writeFileSync(file, JSON.stringify(['legacy-sig']), 'utf8');
  assert.equal(readWaitingObservations(file)[0].signature, 'legacy-sig');
  assert.equal(recordWaitingObservation(file, { signature: 'legacy-sig' }).added, false);
});

/* 14. 本地来源（情绪桥/纠偏）写观察带 chatId:''；不混入房间窗口 */
test('14. 本地来源：情绪桥与纠偏写 chatId 空串、只进本地窗口', (t) => {
  const dir = freshDir(t);
  const file = join(dir, 'observations.jsonl');
  const ob = makeObserve(file);
  const bridge = createEmotionBridge({
    observe: ob,
    fetchEmotions: () => [{ text: '心情不错，想找人说话', tag: '牵挂', salience: 0.7, ts: 1000 }],
  });
  assert.equal(bridge.collect(1000).written.length, 1);
  assert.equal(ob.observeCorrection('别熬夜了', { tag: '牵挂' })?.result?.row?.chatId, '');
  ob.append({ source: 'chat', tag: '牵挂', text: '房间A的聊天观察', salience: 1, ts: 2000, chatId: 'roomA' });
  ob.flush();
  const local = ob.list({ chatId: '' });
  assert.ok(local.some((r) => r.source === 'emotion' && r.chatId === ''), '情绪观察 chatId 空串在本地窗口');
  assert.ok(local.some((r) => r.source === 'note' && r.chatId === ''), '纠偏 note 本地窗口');
  const room = ob.list({ chatId: 'roomA' });
  assert.equal(room.length, 1);
  assert.equal(room[0].source, 'chat');
  assert.equal(local.some((r) => r.source === 'chat'), false);
});

/* 15. 房间失权：执行前房间不再允许 → blocked 不执行；同证据不重复等待；窗口变化后可重试 */
test('15. 房间失权：不再允许的房间 blocked 不执行，等待名单去重，窗口变化后可重试', async (t) => {
  const dir = freshDir(t);
  const ref = { rows: [
    obsRow('a1', 1000, '房间A观察一', 'roomA'),
    obsRow('a2', 2000, '房间A观察二', 'roomA'),
  ] };
  let allowed = true;
  const makePlanner = () => createPlanner({
    decisionFile: join(dir, 'decisions.jsonl'),
    intentTurn: async () => JSON.stringify([{ title: '整理房间A的事', tag: goodTag, reason: '两次注意到', evidence: ['a1', 'a2'] }]),
    gateTurn: async () => JSON.stringify([{ i: 1, verdict: 'pass', why: '可以' }]),
  });
  let stepped = 0;
  const executor = createExecV5({
    hooks: { execStep: async () => { stepped += 1; return { ok: true, observation: '做完了' }; } },
    log: {},
  });
  const e = createAutotelic({
    dir, cfgOf: () => ({ enabled: true }), observe: stubObserve(ref), planner: makePlanner(), executor,
    isChatAllowed: (cid) => (cid === 'roomA' ? { allowed, reason: allowed ? '' : '群已关闭' } : false),
    log: () => {},
  });
  const d1 = await e.decide({ round: 1 });
  const t1 = d1.tickets[0];
  /** 房间不再允许（窗口内容没变）→ 执行前复核拦住 */
  allowed = false;
  const b1 = await e.execute(t1);
  assert.equal(b1.status, 'blocked');
  assert.equal(b1.blocked, true);
  assert.match(String(b1.why), /不再允许/);
  assert.equal(stepped, 0, '失权房间一步都不执行');
  const waitingFile = join(dir, WAITING_FILE);
  assert.ok(readWaitingObservations(waitingFile).some((x) => x.signature === t1.evidenceSnapshot.signature));
  const b2 = await e.execute(t1);
  assert.equal(b2.status, 'blocked');
  assert.equal(b2.alreadyWaiting, true);
  assert.equal(readWaitingObservations(waitingFile).length, 1);
  assert.equal(stepped, 0);

  /** 重新允许 + 窗口出现新观察（新签名）→ 可重试并执行 */
  allowed = true;
  ref.rows.push(obsRow('a3', 3000, '窗口里出现的新观察', 'roomA'));
  const d2 = await e.decide({ round: 2 });
  assert.equal(d2.tickets.length, 1);
  const ok = await e.execute(d2.tickets[0]);
  assert.equal(ok.ok, true, ok.why || '');
  assert.equal(ok.status, 'done');
  assert.equal(stepped, 1);
});
