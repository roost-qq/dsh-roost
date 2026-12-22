/**
 * 批24 · 241-A：`createInboundServer` 的 `close()` 与 `EADDRINUSE` 重试竞态。
 *
 * 竞态形状：第一个候选端口被占 → `error(EADDRINUSE)` 后 `setTimeout(0)` 顺延；
 * 若 `close()` 在错误事件已派发、重试定时器还没跑时被调用，旧实现里
 * `server.close()` 对尚未重新 listen 的 server 是空操作，随后 `listenNext()`
 * 会在下一个端口 listen 成功并永久存活（孤儿监听句柄）。
 *
 * 注（Windows / Node v22.23.4 实测）：`createInboundServer()` 返回后**同步**立即
 * `close()` 时 listen 还在挂起，`server.close()` 会把这次挂起直接取消、连
 * `error` 都不再派发（见用例 3/5 的「未监听」分支）；要打中竞态必须把 `close()`
 * 放在 `error(EADDRINUSE)` 已派发之后、重试定时器执行之前。这里用
 * `srv.server.once('error', () => srv.close())` 精确落在这个窗口——产品自己的
 * error 监听先注册先跑（已排好重试定时器），监听器随后同步 close()。
 *
 * 全部用 `node:net` 真占位/真重绑校验端口，不用 mock：
 * - 占位用 `listen(0)` 让系统直接给一个正被持有的端口（不存在「刚释放又被抢」）；
 * - 期望空闲的端口用 `freePort()` 取；
 * - 所有 net server 都在 `finally` 里关，`srv.close()` 在 `finally` 再补一次
 *   （修前竞态留下的孤儿监听 server 也能被这次 close 收掉，红树进程不会挂）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';

import { createInboundServer } from '../src/server.js';
import { freePort } from './free-port-helper.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 占住一个系统分配的回环端口，返回 { port, release }。 */
function occupy() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      const release = () => new Promise((r) => {
        try {
          s.close(() => r());
        } catch {
          r();
        }
      });
      resolve({ port, release });
    });
  });
}

/** 尝试在回环端口上 listen 一次；成功立刻关掉返回 true，被占返回 false。 */
function canListen(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        s.close(() => resolve(ok));
      } catch {
        resolve(ok);
      }
    };
    s.once('error', () => finish(false));
    s.listen(port, '127.0.0.1', () => finish(true));
  });
}

/** 轮询直到 fn() 为真（或超时），返回最终布尔值。 */
async function waitUntil(fn, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}

test('竞态：EADDRINUSE 已派发、重试定时器未跑时 close()，不得在下一端口留下孤儿监听', async () => {
  const a = await occupy();
  const b = await freePort();
  assert.notEqual(b, a.port);
  const logs = [];
  let sawError = false;
  let srv = null;
  try {
    srv = createInboundServer({ ports: [a.port, b], log: (m) => logs.push(m) });
    // 关键窗口：产品 error 监听先跑（已排好 setTimeout(0) 重试），这里随后同步 close()
    srv.server.once('error', (e) => {
      sawError = e.code === 'EADDRINUSE';
      srv.close();
    });
    // 覆盖「error 事件 → setTimeout(0) 重试 → 再失败再重试」多轮 tick
    await sleep(180);
    assert.equal(sawError, true, '应当先触发过 EADDRINUSE（证明 close() 落在竞态窗口内）');
    assert.equal(logs.some((m) => m.includes(`端口 ${a.port} 被占用`)), true, '应记录 A 被占用');
    assert.equal(logs.some((m) => m.includes(`监听 127.0.0.1:${b}`)), false, 'close() 之后不应在 B 上监听成功');
    assert.notEqual(srv.actualPort(), b, 'actualPort() 不应变成 B');
    assert.equal(srv.actualPort(), 0, '未成功监听过，actualPort() 应为 0');
    assert.equal(await canListen(b), true, 'B 应仍可被重新 listen（未被孤儿 server 占用）');
  } finally {
    // 修前：窗口内的 close 无效，这里第二次 close 把孤儿监听 server 收掉，避免测试进程挂起
    try { srv?.close(); } catch {}
    await a.release();
  }
});

test('正常顺延：A 被占时应在 B 上监听成功，close() 后 B 释放', async () => {
  const a = await occupy();
  const b = await freePort();
  assert.notEqual(b, a.port);
  const logs = [];
  let srv = null;
  try {
    srv = createInboundServer({ ports: [a.port, b], log: (m) => logs.push(m) });
    const landed = await waitUntil(() => srv.actualPort() === b, 3000);
    assert.equal(landed, true, `应在 B（${b}）上监听成功，实际 actualPort=${srv.actualPort()}，日志=${JSON.stringify(logs)}`);
    assert.equal(logs.some((m) => m.includes(`端口 ${a.port} 被占用`)), true, '应记录 A 被占用');
    assert.equal(logs.some((m) => m.includes(`监听 127.0.0.1:${b}`)), true, '应记录 B 监听成功');
    srv.close();
    const freed = await waitUntil(() => canListen(b), 3000);
    assert.equal(freed, true, 'close() 后 B 应释放，可重新 listen');
  } finally {
    try { srv?.close(); } catch {}
    await a.release();
  }
});

test('立即关闭：唯一空闲端口 C 上 listen 后马上 close()，C 不得被占用', async () => {
  const c = await freePort();
  let srv = null;
  try {
    srv = createInboundServer({ ports: [c], log: () => {} });
    srv.close();
    await sleep(120);
    assert.equal(srv.actualPort(), 0, '立即 close 后 actualPort() 应为 0');
    const free = await waitUntil(() => canListen(c), 2000);
    assert.equal(free, true, 'C 应仍可被重新 listen');
  } finally {
    try { srv?.close(); } catch {}
  }
});

test('多级 EADDRINUSE 链：A、B 都被占时立即 close()，不得顺延到 C 留下孤儿', async () => {
  const a = await occupy();
  const b = await occupy();
  const c = await freePort();
  assert.notEqual(c, a.port);
  assert.notEqual(c, b.port);
  const logs = [];
  let sawError = false;
  let srv = null;
  try {
    srv = createInboundServer({ ports: [a.port, b.port, c], log: (m) => logs.push(m) });
    // 与竞态用例同窗口：A 的 EADDRINUSE 已派发、重试定时器未跑时 close()
    srv.server.once('error', (e) => {
      sawError = e.code === 'EADDRINUSE';
      srv.close();
    });
    await sleep(200);
    assert.equal(sawError, true, '应当先触发过 A 的 EADDRINUSE');
    assert.equal(logs.some((m) => m.includes(`监听 127.0.0.1:${c}`)), false, 'close() 之后不应顺延到 C 监听成功');
    assert.equal(srv.actualPort(), 0, 'actualPort() 应为 0');
    const free = await waitUntil(() => canListen(c), 2000);
    assert.equal(free, true, 'C 应仍可被重新 listen');
  } finally {
    try { srv?.close(); } catch {}
    await b.release();
    await a.release();
  }
});

test('幂等：close() 连调多次不抛；监听中与未监听两种状态都成立', async () => {
  const a = await occupy();
  const b = await freePort();
  assert.notEqual(b, a.port);
  const c = await occupy();
  const d = await freePort();
  assert.notEqual(d, c.port);
  let live = null;
  let never = null;
  try {
    live = createInboundServer({ ports: [a.port, b], log: () => {} });
    const landed = await waitUntil(() => live.actualPort() === b, 3000);
    assert.equal(landed, true, '应先顺延到 B 监听成功');
    assert.doesNotThrow(() => { live.close(); live.close(); live.close(); });
    assert.equal(await waitUntil(() => canListen(b), 3000), true, '重复 close() 后 B 仍应释放');

    never = createInboundServer({ ports: [c.port, d], log: () => {} });
    never.close();
    never.close();
    await sleep(150);
    assert.equal(never.actualPort(), 0, '未监听状态重复 close 后 actualPort() 应为 0');
    assert.equal(await canListen(d), true, 'D 应仍可被重新 listen');
  } finally {
    try { live?.close(); } catch {}
    try { never?.close(); } catch {}
    await c.release();
    await a.release();
  }
});
