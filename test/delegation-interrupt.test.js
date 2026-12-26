/**
 * B3a（159 §7.2/§7.3/§9 T19/T20/T21）：忙时补充合并 / 纠正重想 / 2s 窗口 / 取消优先。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  createMerger, SUPPLEMENT_WAIT_MS, SUPPLEMENT_MAX_MS, RETYPE_MS,
} from '../src/roost-merge.js';
import { createTurnControl } from '../src/turn-control.js';
import { classifyIncoming, decideSupplement, isCorrectionText } from '../src/interrupt-policy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const HOST = ts.transpileModule(readSrc('ts-src/host.ts'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true },
}).outputText;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evt = (content, over = {}) => ({
  content,
  chat: { chatId: 'c1', kind: 'c2c' },
  sender: { name: '甲', openid: 'U1' },
  ...over,
});

/* ---------------- 常量 ---------------- */

test('T19-0 常量：补充 1.5s / 最长 10s / 重打 2s；createMerger 默认 maxSec=10', () => {
  assert.equal(SUPPLEMENT_WAIT_MS, 1500);
  assert.equal(SUPPLEMENT_MAX_MS, 10000);
  assert.equal(RETYPE_MS, 2000);
  const src = readSrc('ts-src/roost-merge.ts');
  assert.match(src, /maxSec = 10/);
  assert.match(src, /const maxMs = \(isGroup\)[\s\S]*?10\) \* 1000/);
});

/* ---------------- T19 忙时补充窗口 ---------------- */

test('T19 busy 补充：force 私聊不再立即 steer，1.5s 窗口合并后一次 onSteer（文本合并）', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.01, maxSec: 0.05,
    trackBusy: true, supplementMode: true,
    supplementWaitMs: 30, supplementMaxMs: 120, retypeMs: 40,
    steerInGroup: true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async (_id, b) => { steered.push(b); return true; },
  });
  try {
    m.add(evt('第一条'), { force: true });
    assert.equal(flushed.length, 1, '首条空闲 force 立即 flush 并置 busy');
    m.add(evt('补充一'), { force: true });
    m.add(evt('补充二'), { force: true });
    await sleep(10);
    assert.equal(steered.length, 0, '忙时 force 不立即 steer（进补充窗口）');
    await sleep(45);
    assert.equal(steered.length, 1, '1.5s（测试 30ms）到期一次 onSteer');
    assert.equal(steered[0].count, 2, '两条合并');
    assert.match(steered[0].text, /补充一/);
    assert.match(steered[0].text, /补充二/);
  } finally { m.dispose(); }
});

test('T19b busy 补充：群聊一次 steer 合并文本带发言人名；最长窗口到期必放行（不无限等）', async () => {
  const steered = [];
  const m = createMerger({
    waitSec: 0.01, maxSec: 0.05,
    trackBusy: true, supplementMode: true, steerInGroup: true,
    supplementWaitMs: 40, supplementMaxMs: 70, retypeMs: 40,
    onFlush: () => {},
    onSteer: async (_id, b) => { steered.push(b); return true; },
  });
  let t = null;
  try {
    m.add(evt('开轮', { chat: { chatId: 'G1', kind: 'group' } }), { force: true });
    /** 持续连发：每 15ms 一条，等待 40ms > 间隔，应靠 max 70ms 硬上限放行 */
    t = setInterval(() => m.add(evt('连发', { chat: { chatId: 'G1', kind: 'group' }, sender: { name: '乙', openid: 'U2' } }), { force: true }), 15);
    await sleep(110);
    clearInterval(t);
    t = null;
    assert.ok(steered.length >= 1, '最长窗口到期必须放行');
    assert.match(steered[0].steerText, /乙/, '群聊 steerText 带发言人名');
    assert.ok(steered[0].count >= 2, '窗口内多条合并');
  } finally {
    if (t) clearInterval(t);
    m.dispose();
  }
});

test('T19c busy 补充：期间当前轮结束 release() 直接 flush 成新轮；idle 行为不变（force 立即/普通群 5/15）', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.02, maxSec: 0.08,
    trackBusy: true, supplementMode: true, steerInGroup: true,
    supplementWaitMs: 80, supplementMaxMs: 200, retypeMs: 50,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async (_id, b) => { steered.push(b); return true; },
  });
  try {
    m.add(evt('开轮'), { force: true });
    assert.equal(flushed.length, 1);
    m.add(evt('轮到一半补一句'), { force: true });
    await sleep(10);
    assert.equal(steered.length, 0, '补充窗口内还没 steer');
    m.release('c1');
    assert.equal(flushed.length, 2, 'release 把补充批直接 flush 成新轮');
    assert.equal(flushed[1].count, 1);
    assert.match(flushed[1].text, /轮到一半补一句/);
  } finally { m.dispose(); }

  const idle = [];
  const m2 = createMerger({
    waitSec: 0.02, maxSec: 0.08, groupWaitSec: 0.05, groupMaxSec: 0.12, adaptive: false,
    onFlush: (_id, b) => idle.push(b),
  });
  try {
    m2.add(evt('私聊立刻', { chat: { chatId: 'U', kind: 'c2c' } }), { force: true });
    assert.equal(idle.length, 1, 'idle force 立即 flush');
    m2.add(evt('群里一句', { chat: { chatId: 'G', kind: 'group' } }));
    await sleep(20);
    assert.equal(idle.length, 1, '群聊 idle 等 groupWaitSec');
    await sleep(60);
    assert.equal(idle.length, 2, '群聊窗口到期放行');
  } finally { m2.dispose(); }
});

test('T19d enabled=false（supplementMode=false）：忙时维持旧行为矩阵（私聊 force 立即 steer）', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.02, maxSec: 0.08,
    trackBusy: true, supplementMode: false, steerInGroup: true,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async (_id, b) => { steered.push(b); return true; },
  });
  try {
    m.add(evt('开轮'), { force: true });
    assert.equal(flushed.length, 1);
    m.add(evt('忙时私聊立刻'), { force: true });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(steered.length, 1, '旧矩阵：忙时 force 私聊立即 steer');
    assert.equal(flushed.length, 1, '不另开新轮');
  } finally { m.dispose(); }
});

test('T19e 护栏保留：补充模式下 steerMaxPerTurn 达上限退回攒批，release 补交不丢', async () => {
  const flushed = [];
  const steered = [];
  const m = createMerger({
    waitSec: 0.02, maxSec: 0.08,
    trackBusy: true, supplementMode: true, steerInGroup: true,
    steerMaxPerTurn: 1, supplementWaitMs: 20, supplementMaxMs: 100,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async (_id, b) => { steered.push(b); return true; },
  });
  try {
    m.add(evt('开轮'), { force: true });
    m.add(evt('第一次补'), { force: true });
    await sleep(40);
    assert.equal(steered.length, 1, '第一次 steer 成功');
    m.add(evt('第二次补'), { force: true });
    await sleep(40);
    assert.equal(steered.length, 1, '触顶后不再 steer');
    m.release('c1');
    assert.equal(flushed.length, 2, 'release 补交');
    assert.match(flushed[1].text, /第二次补/);
  } finally { m.dispose(); }
});

/* ---------------- T20 纠正与 2s 窗口 ---------------- */

test('T20 纠正判定 + 守卫：model 阶段/未用工具/未重想命中；usedTool/restarted/stage 退化补充', () => {
  const base = { chatId: 'c1', senderId: 'u1', bucket: 'member', kind: 'c2c' };
  const active = { stage: 'model', superseded: false, kind: 'c2c', senderId: 'u1', usedTool: false, restarted: false };
  assert.equal(isCorrectionText('不对，我说错了'), true);
  assert.equal(classifyIncoming({ text: '不对', active, senderId: 'u1' }).kind, 'correction');
  assert.equal(classifyIncoming({ text: '补充一句', active, senderId: 'u1' }).kind, 'supplement');
  assert.equal(classifyIncoming({ text: '不对', active: { ...active, usedTool: true }, senderId: 'u1' }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: { ...active, restarted: true }, senderId: 'u1' }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '不对', active: { ...active, stage: 'sending' }, senderId: 'u1' }).kind, 'normal');
  assert.equal(decideSupplement({ active: { ...active, usedTool: true }, senderId: 'u1' }).reason, 'used_tool');
  assert.equal(decideSupplement({ active: { ...active, restarted: true }, senderId: 'u1' }).reason, 'restarted');
  /** 开关关：不硬重想（退普通） */
  assert.equal(classifyIncoming({ text: '不对', enabled: false, active, senderId: 'u1' }).kind, 'normal');
});

test('T20b 纠正执行：tryInterrupt 取代旧轮 + markRestarted；同链第二次不重想；hard=false 只软丢弃不 abort', () => {
  const tc = createTurnControl({ hard: () => false });
  tc.begin('c1', { chatId: 'c1', senderId: 'u1', bucket: 'member', kind: 'c2c' });
  tc.setStage('c1', 'model');
  const hit = tc.tryInterrupt('c1', { senderId: 'u1' });
  assert.deepEqual(hit, { interrupted: true, reason: 'allow' });
  assert.equal(tc.shouldDiscard('c1'), true, 'hard=false 也软丢弃旧稿');
  assert.equal(tc.markRestarted('c1'), true);
  /** 同链（带入 restarted）第二次纠正不命中 */
  const tc2 = createTurnControl();
  tc2.begin('c1', { chatId: 'c1', senderId: 'u1', bucket: 'member', kind: 'c2c', restarted: true });
  tc2.setStage('c1', 'model');
  assert.equal(classifyIncoming({ text: '不对', active: tc2.get('c1'), senderId: 'u1' }).kind, 'normal');
  assert.equal(tc2.hardEnabled(), true);
  assert.equal(tc.hardEnabled(), false);
});

test('T20c 2s 重打窗口：holdForRetype 内 release 延迟到窗口结束；窗口内新消息合并进同一批', async () => {
  const flushed = [];
  const m = createMerger({
    waitSec: 0.01, maxSec: 0.05,
    trackBusy: true, supplementMode: true, steerInGroup: true,
    supplementWaitMs: 25, supplementMaxMs: 150, retypeMs: 60,
    onFlush: (_id, b) => flushed.push(b),
    onSteer: async () => false,
  });
  try {
    m.add(evt('开轮'), { force: true });
    m.add(evt('不对'), { force: true });
    await sleep(40); // 补充窗口到期 steer 失败 → waiting
    assert.equal(flushed.length, 1);
    m.holdForRetype('c1', 60);
    const t0 = Date.now();
    m.release('c1');
    assert.equal(flushed.length, 1, '窗口未到不立即放行');
    m.add(evt('改成明天'), { force: true }); // 窗口内重打/修正
    await sleep(30);
    assert.equal(flushed.length, 1, '窗口未到仍不放行');
    await sleep(60);
    assert.equal(flushed.length, 2, '窗口结束放行新轮');
    assert.ok(Date.now() - t0 >= 55, '确实等满重打窗口');
    assert.equal(flushed[1].count, 2, '窗口内修正合并进同一批');
    assert.match(flushed[1].text, /改成明天/);
  } finally { m.dispose(); }
});

/* ---------------- T21 取消优先 / 撤回入口 ---------------- */

test('T21 取消优先：有活跃任务时取消词走 cancel；单字取消/无任务不误吞普通聊天', () => {
  const active = { stage: 'model', superseded: false, kind: 'c2c', senderId: 'u1' };
  assert.equal(classifyIncoming({ text: '取消任务', hasActiveTask: true, active, senderId: 'u1' }).kind, 'cancel');
  assert.notEqual(classifyIncoming({ text: '取消任务', hasActiveTask: false, active, senderId: 'u1' }).kind, 'cancel', '无活跃任务不得走取消');
  assert.equal(classifyIncoming({ text: '取消', hasActiveTask: true, active, senderId: 'u1' }).kind, 'correction', '单字「取消」不进任务取消');
  assert.equal(classifyIncoming({ text: '取消', hasActiveTask: false, active: null }).kind, 'normal');
  assert.equal(classifyIncoming({ text: '停止任务', hasActiveTask: true, active, senderId: 'u1' }).kind, 'cancel');
  assert.equal(classifyIncoming({ text: '别做了', hasActiveTask: true, active, senderId: 'u1' }).kind, 'cancel');
  assert.equal(classifyIncoming({ text: '算了吧', hasActiveTask: true, active, senderId: 'u1' }).kind, 'cancel');
  assert.equal(classifyIncoming({ text: '算了吧', hasActiveTask: false, active, senderId: 'u1' }).kind, 'correction', '无任务时算了吧按纠正重想');
  assert.equal(classifyIncoming({ text: '算了吧', hasActiveTask: false, active: null, senderId: 'u1' }).kind, 'normal');
});

test('T21b host 源码：onSteer 取消优先于纠正；撤回在 pending 移除且同轮 steer 无原文', () => {
  const seg = HOST.slice(HOST.indexOf('onSteer: async (chatId, batch) =>'), HOST.indexOf('onFlush: (_chatId, batch) =>'));
  const cancelAt = seg.indexOf("if (inc.kind === 'cancel')");
  const corrAt = seg.indexOf("if (inc.kind === 'correction')");
  assert.ok(cancelAt >= 0 && corrAt > cancelAt, '取消分支必须在纠正之前');
  const handler = HOST.slice(HOST.indexOf('function handleRecallNotice(notice) {'), HOST.indexOf('function deliverNoticeFromRoost(data) {'));
  assert.ok(handler.indexOf('removePending') < handler.indexOf('turns.steer('), '先移除 pending 再同轮 steer');
  assert.ok(handler.includes("source: { kind: 'roost-recall' }"));
  assert.ok(handler.includes('buildRecallSteerPrompt(mid)'));
  assert.ok(!handler.includes('notice?.text'), '撤回处理不读取/不携带原文');
});
