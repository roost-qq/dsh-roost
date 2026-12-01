import test from 'node:test';
import assert from 'node:assert/strict';
import { createMerger } from '../src/roost-merge.js';

const evt = (content) => ({ content, chat: { chatId: 'c1', kind: 'c2c' } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 收集 flush 出来的批次。
 * 用真定时器 + 短秒数（沿用 quote-by-index.test.js 的写法），不引入假时钟。
 */
function harness(opts = {}) {
  const batches = [];
  const logs = [];
  const m = createMerger({
    waitSec: 0.05,
    maxSec: 0.3,
    checkCompleteness: true,
    incompleteWaitSec: 0.08,
    onFlush: (_id, b) => batches.push(b),
    log: (s) => logs.push(s),
    ...opts,
  });
  return { m, batches, logs };
}

test('force + 话头：窗口内不 flush，第二句到达后合成一批', async () => {
  const { m, batches } = harness();
  m.add(evt('哦对了'), { force: true });
  m.add(evt('那个报错怎么办'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 0, '话头不该立刻 flush');
  await sleep(120);
  assert.equal(batches.length, 1, '延长窗口到期应 flush');
  assert.equal(batches[0].items.length, 2, '窗口内到达的消息应合进同一批');
});

test('force + 完整句：立即 flush，保住被 @ 的即时性', async () => {
  const { m, batches } = harness();
  m.add(evt('这个报错怎么办？'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 1, '完整句应立刻回');
  assert.equal(batches[0].items.length, 1);
});

test('force + 命令：即使像短碎片也立即 flush', async () => {
  const { m, batches } = harness();
  m.add(evt('/roll'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 1, '命令不能等');
});

test('force 话头也有硬上限：maxSec 到期必 flush，不会无限等', async () => {
  const { m, batches } = harness({ incompleteWaitSec: 0.5, maxSec: 0.2 });
  m.add(evt('哦对了'), { force: true });
  await sleep(300);
  assert.equal(batches.length, 1, 'maxTimer 到期必须放行');
  assert.equal(batches[0].items.length, 1);
});

test('checkCompleteness 默认关：老调用方 force 仍立即 flush', async () => {
  const { m, batches } = harness({ checkCompleteness: undefined });
  m.add(evt('哦对了'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 1, '默认关时行为不变');
});

test('checkCompleteness 传函数：现读开关，关掉后立即 flush', async () => {
  let on = false;
  const { m, batches } = harness({ checkCompleteness: () => on });
  m.add(evt('哦对了'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 1, '关着时立即回');
  on = true;
  m.add(evt('然后'), { force: true });
  await sleep(20);
  assert.equal(batches.length, 1, '打开后话头被延迟');
  await sleep(120);
  assert.equal(batches.length, 2, '窗口到期后放行');
});
