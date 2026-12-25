// 014：扩展代发接线测试（`/v1/message` → `ext-api-hooks` → `brokerReview`）。
//
// 验证：
//   · 仅 `scene === 'c2c' && target === ownerId()` 调 `brokerReviewOf()`，群聊/非主人私聊直发且不调；
//   · `send:false` 时不调 `channel.send`、返回 `{ ok:false }` 契约；`send:true` 发**原文**而非模型回显；
//   · 真实 `createBrokerReview` 串接异常时 fail-open 原文发出；
//   · host.ts / channel-post.ts 已无旧 reviewer / reviewQueue / `/review/*` 路由，保留 pluginFilterTurn 与 autotelic 复盘。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createExtApiHooks } from '../src/ext-api-hooks.js';
import { createBrokerReview } from '../src/broker-review.js';

const OWNER = 'owner-openid-001';

function rig(over = {}) {
  const calls = { send: [], onInbound: [], brokerReview: [] };
  const hooks = createExtApiHooks({
    cfgOf: () => ({ extensions: { enabled: true } }),
    memoryOf: () => ({ hasAuthz: () => true, listRanked: () => ({ global: [], chat: [] }) }),
    aliasesOf: () => [],
    ownerOf: () => OWNER,
    channelOf: () => ({
      get: () => ({
        send: async (p) => { calls.send.push(p); return { ok: true, id: `m-${calls.send.length}` }; },
      }),
    }),
    onInbound: (p) => { calls.onInbound.push(p); },
    brokerReviewOf: over.brokerReviewOf,
    log: () => {},
  });
  return { hooks, calls };
}

async function postAndReply(hooks, calls, body, replyText) {
  const r = await hooks.message({ body, client: { extId: 'bili' } });
  assert.equal(r.status, 202, `入队应 202：${JSON.stringify(r.body)}`);
  const p = calls.onInbound.at(-1);
  assert.equal(typeof p.__channel?.send, 'function');
  const out = await p.__channel.send(replyText, {});
  return out;
}

test('EX-01 主人私聊代发：调 brokerReview 一次；判 `原样` 发原文（即便 verdict.text 被篡改也不采用）', async () => {
  const { hooks, calls } = rig({
    brokerReviewOf: () => ({
      brokerReview: async (args) => { calls.brokerReview.push(args); return { ok: true, send: true, text: '被模型改写的话', reviewed: true }; },
    }),
  });
  const out = await postAndReply(hooks, calls, { chatId: OWNER, text: '给我一个推送' }, '  原始代发正文 42 ');
  assert.equal(out.ok, true);
  assert.equal(calls.brokerReview.length, 1, '必须恰好调一次 brokerReview');
  assert.equal(calls.brokerReview[0].scene, 'c2c');
  assert.equal(calls.brokerReview[0].target, OWNER);
  assert.equal(calls.brokerReview[0].ownerId, OWNER);
  assert.equal(calls.brokerReview[0].text, '  原始代发正文 42 ');
  assert.equal(calls.brokerReview[0].moduleId, 'bili');
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].text, '  原始代发正文 42 ', '发出的必须是原文，不被模型/verdict.text 替换');
});

test('EX-02 主人私聊代发：判 `/`（send:false）时不调 channel.send，返回未发契约', async () => {
  const { hooks, calls } = rig({
    brokerReviewOf: () => ({
      brokerReview: async (args) => { calls.brokerReview.push(args); return { ok: true, send: false, text: '这条', reviewed: true }; },
    }),
  });
  const out = await postAndReply(hooks, calls, { chatId: OWNER, text: '给我一个推送' }, '这条');
  assert.equal(out.ok, false);
  assert.equal(typeof out.message, 'string');
  assert.equal(calls.send.length, 0, 'send:false 一个字节都不许发');
  assert.equal(calls.brokerReview.length, 1);
});

test('EX-03 群聊 / 私聊非主人：直发且不调用 brokerReview（即便 broker 配了也返回 send:false）', async () => {
  const { hooks, calls } = rig({
    brokerReviewOf: () => ({
      brokerReview: async (...a) => { calls.brokerReview.push(a); return { ok: true, send: false }; },
    }),
  });
  const g = await postAndReply(hooks, calls, { scene: 'group', chatId: 'group-1', text: '群消息' }, '群里的话');
  assert.equal(g.ok, true);
  const u = await postAndReply(hooks, calls, { scene: 'c2c', chatId: 'someone-else', text: '私聊' }, '对别人的话');
  assert.equal(u.ok, true);
  assert.equal(calls.brokerReview.length, 0, '非 c2c+owner 不得调用 brokerReview');
  assert.equal(calls.send.length, 2);
  assert.deepEqual(calls.send.map((s) => s.text), ['群里的话', '对别人的话']);
});

test('EX-04 接线真实 brokerReview：runTurn 抛错时 fail-open 原文发出；runTurn 回 `/` 时中止', async () => {
  const warns = [];
  const broker = createBrokerReview({
    enabledOf: () => true,
    ownerIdOf: () => OWNER,
    runTurn: async () => { throw new Error('llm down'); },
    log: { warn: (...a) => warns.push(a) },
  });
  const { hooks, calls } = rig({ brokerReviewOf: () => broker });
  const out = await postAndReply(hooks, calls, { chatId: OWNER, text: 'hi' }, 'fail-open 原文');
  assert.equal(out.ok, true);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].text, 'fail-open 原文');
  assert.equal(warns.length, 1);

  const brokerNo = createBrokerReview({ enabledOf: () => true, ownerIdOf: () => OWNER, runTurn: async () => '/' });
  const r2 = rig({ brokerReviewOf: () => brokerNo });
  const out2 = await postAndReply(r2.hooks, r2.calls, { chatId: OWNER, text: 'hi' }, '被拦的话');
  assert.equal(out2.ok, false);
  assert.equal(r2.calls.send.length, 0);
});

test('EX-05 未注入 brokerReviewOf（null）：主人私聊也直发不炸', async () => {
  const { hooks, calls } = rig({ brokerReviewOf: null });
  const out = await postAndReply(hooks, calls, { chatId: OWNER, text: 'hi' }, '直发正文');
  assert.equal(out.ok, true);
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].text, '直发正文');
});

test('EX-06 源码接线契约：host/channel-post/ext-api-hooks 已无逐句审核器与 /review/* 路由，保留同名不同物', () => {
  for (const rel of ['ts-src/host.ts', 'src/host.js']) {
    const s = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    assert.ok(s.includes('brokerReviewOf: () => brokerReviewRunner'), `${rel} 注入 brokerReviewOf`);
    assert.ok(s.includes('brokerReviewRunner = createBrokerReview({'), `${rel} 创建 brokerReview 实例`);
    assert.ok(s.includes('async function pluginFilterTurn('), `${rel} 保留 pluginFilterTurn`);
    assert.ok(s.includes('reviewTurn: (prompt) => autotelicRun('), `${rel} 保留 autotelic 复盘 reviewTurn`);
    assert.ok(s.includes('reviewer: autotelicReviewer'), `${rel} 保留 autotelicReviewer`);
    for (const gone of [
      'reviewerOf', 'reviewer.review(', 'createReviewer(', 'createReviewLog(', 'createReviewRoutes(', 'createReviewQueue(',
      "'./review.js'", "route('/review/log'", "route('/review/release'", "route('/review/clear'", 'isReviewLegacyDefault',
      'reviewBlockedToolMessage', 'parseReviewModel', 'REVIEW_SYSTEM_PROMPT',
    ]) {
      assert.equal(s.includes(gone), false, `${rel} 不应再含 ${gone}`);
    }
  }
  for (const rel of ['ts-src/channel-post.ts', 'src/channel-post.js', 'ts-src/ext-api-hooks.ts', 'src/ext-api-hooks.js']) {
    const s = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
    assert.equal(s.includes('reviewer.review('), false, `${rel} 不再有 reviewer.review`);
  }
  const hooksSrc = readFileSync(new URL('../ts-src/ext-api-hooks.ts', import.meta.url), 'utf8');
  assert.equal(hooksSrc.includes('reviewerOf'), false);
  assert.ok(hooksSrc.includes('brokerReviewOf = null'), '参数名已对齐 brokerReviewOf');
  assert.ok(hooksSrc.includes('shouldBrokerReview({ scene, target, ownerId: ownerKey })'), 'ext-api-hooks 门控调用');

  // memory.review 与 memory-review 模块原样保留
  const configSrc = readFileSync(new URL('../ts-src/config.ts', import.meta.url), 'utf8');
  assert.ok(configSrc.includes('normalizeMemoryReview(cfg.memory)'), '保留 memory.review 归一化');
  assert.equal(configSrc.includes('normalizeReview('), false);
  assert.equal(configSrc.includes('isReviewLegacyDefault'), false);
  assert.ok(existsBuilt('src/no-tool-stream.js') && existsBuilt('src/broker-review.js'), '新增 src 产物存在');
  assert.equal(existsBuilt('src/review.js'), false, 'src/review.js 已删除');
});

function existsBuilt(rel) {
  try { readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'); return true; } catch { return false; }
}
