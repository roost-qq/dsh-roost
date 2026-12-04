/**
 * 进程内「每轮上下文」（`__context`）：宿主同步读，扩展异步加载。
 *
 * 这条链路的两个死穴，用例都盯着：
 *   · **必须同步**：`systemPrompt.context` 的 `text()` 是同步的，扩展若把
 *     `__context` 写成 async，返回的 Promise 会被拼成 `[object Promise]`
 *     塞进 system prompt —— 比不注入更糟，所以必须被拦成空串。
 *   · **失败不能影响回话**：预热失败、扩展抛错、入口不存在，都只能让这一轮
 *     少一段资料，绝不能让她的正常回复变成报错。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  warmInProcess, readInProcessContext, isInProcessWarm, clearInProcessCache,
} from '../src/ext-inprocess.js';
import { MAX_CONTEXT_CHARS } from '../src/ext-prompt.js';

let seq = 0;
function makeExt(source) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-extctx-'));
  writeFileSync(join(root, 'main.mjs'), source, 'utf8');
  return { root, id: `c${++seq}`, entry: 'main.mjs' };
}

const cleanup = (root) => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows EBUSY */ }
};

const CTX_MODULE = `
export function createActions() {
  return {
    __context({ chatId, userText }) {
      return '【知识】会话 ' + chatId + ' 问的是 ' + userText;
    },
  };
}
`;

test('未预热：读回空串，且 isWarm 为 false', () => {
  const ext = makeExt(CTX_MODULE);
  try {
    clearInProcessCache(ext.id);
    assert.equal(isInProcessWarm(ext.id), false);
    assert.equal(readInProcessContext(ext.id, { chatId: 'g1', userText: '你好' }), '');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('预热后：同步读到文本，chatId / userText 都传得进去', async () => {
  const ext = makeExt(CTX_MODULE);
  try {
    clearInProcessCache(ext.id);
    const r = await warmInProcess(ext);
    assert.equal(r.ok, true);
    assert.equal(isInProcessWarm(ext.id), true);

    const out = readInProcessContext(ext.id, { chatId: 'g1', userText: '退款流程' });
    assert.equal(out, '【知识】会话 g1 问的是 退款流程');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('扩展没实现 __context：空串（现有 7 个 inprocess 扩展就是这种）', async () => {
  const ext = makeExt(`
export function createActions() {
  return { ping() { return 'pong'; } };
}
`);
  try {
    clearInProcessCache(ext.id);
    await warmInProcess(ext);
    assert.equal(isInProcessWarm(ext.id), true, '动作表建好了，算热过');
    assert.equal(readInProcessContext(ext.id, { chatId: 'g1' }), '');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('写成 async：返回空串，绝不让 Promise 混进同步链路', async () => {
  const ext = makeExt(`
export function createActions() {
  return {
    async __context() { return '这是异步的，应该被拒'; },
  };
}
`);
  try {
    clearInProcessCache(ext.id);
    await warmInProcess(ext);
    assert.equal(readInProcessContext(ext.id, { chatId: 'g1' }), '');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('P0 回归：async __context 抛错不能产生未处理拒绝（会把宿主带下去）', async () => {
  /**
   * Node 22 默认 `--unhandled-rejections=throw`：一个没人接的 Promise 拒绝
   * 会让整个进程退出。宿主里没有任何 `unhandledRejection` 监听，
   * 所以这条必须由 `readInProcessContext` 自己接住。
   *
   * 这里跑在测试进程里——真漏了的话进程会崩，整个文件直接失败。
   */
  const ext = makeExt(`
export function createActions() {
  return {
    async __context() { throw new Error('boom-async'); },
  };
}
`);
  try {
    clearInProcessCache(ext.id);
    await warmInProcess(ext);
    assert.equal(readInProcessContext(ext.id, { chatId: 'g1' }), '');
    /** 给 rejection 一个冒头的机会：真没接住的话这里就崩了 */
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(true, '走到这里说明拒绝被接住了');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('并发预热 + 动作：createActions 只调一次（去重生效）', async () => {
  const ext = makeExt(`
let built = 0;
export function createActions() {
  built += 1;
  return {
    __context() { return 'n=' + built; },
    which() { return built; },
  };
}
`);
  try {
    clearInProcessCache(ext.id);
    const { runInProcessAction } = await import('../src/ext-inprocess.js');
    /** 同时发起：预热 + 两次动作，模拟「第一轮对话」和「用户点按钮」撞在一起 */
    const [w, a1, a2] = await Promise.all([
      warmInProcess(ext),
      runInProcessAction({ ...ext, action: 'which' }),
      runInProcessAction({ ...ext, action: 'which' }),
    ]);
    assert.equal(w.ok, true);
    assert.equal(a1.result, 1, '工厂只该被调用一次');
    assert.equal(a2.result, 1);
    assert.equal(readInProcessContext(ext.id, { chatId: 'g1' }), 'n=1');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('扩展抛错：空串，不往上抛', async () => {
  const ext = makeExt(`
export function createActions() {
  return {
    __context() { throw new Error('扩展内部炸了'); },
  };
}
`);
  try {
    clearInProcessCache(ext.id);
    await warmInProcess(ext);
    assert.equal(readInProcessContext(ext.id, { chatId: 'g1' }), '');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('超长截断到单段上限', async () => {
  const ext = makeExt(`
export function createActions() {
  return {
    __context() { return '字'.repeat(${MAX_CONTEXT_CHARS + 500}); },
  };
}
`);
  try {
    clearInProcessCache(ext.id);
    await warmInProcess(ext);
    const out = readInProcessContext(ext.id, { chatId: 'g1' });
    assert.equal(out.length, MAX_CONTEXT_CHARS);
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('预热失败：返回 ok:false，不抛；之后读取仍是空串', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-extctx-'));
  const id = `c${++seq}`;
  try {
    clearInProcessCache(id);
    const r = await warmInProcess({ id, root, entry: '不存在.mjs' });
    assert.equal(r.ok, false);
    assert.ok(r.reason, '要给出原因');
    assert.equal(isInProcessWarm(id), false);
    assert.equal(readInProcessContext(id, { chatId: 'g1' }), '');
  } finally {
    clearInProcessCache(id);
    cleanup(root);
  }
});

test('入口没导出 createActions：ok:false，理由说清楚', async () => {
  const ext = makeExt(`export const nothing = 1;`);
  try {
    clearInProcessCache(ext.id);
    const r = await warmInProcess(ext);
    assert.equal(r.ok, false);
    assert.match(r.reason, /createActions/);
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});

test('预热与动作共用一份缓存：预热后调动作不重建实例', async () => {
  const ext = makeExt(`
let built = 0;
export function createActions() {
  built += 1;
  return {
    __context() { return 'n=' + built; },
    which() { return built; },
  };
}
`);
  try {
    clearInProcessCache(ext.id);
    await warmInProcess(ext);
    const { runInProcessAction } = await import('../src/ext-inprocess.js');
    const r = await runInProcessAction({ ...ext, action: 'which' });
    assert.equal(r.handled, true);
    assert.equal(r.result, 1, 'createActions 只应该被调用一次');
  } finally {
    clearInProcessCache(ext.id);
    cleanup(ext.root);
  }
});
