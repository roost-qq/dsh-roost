// 批25 · 245-A/B：`qq_send` 审核阻断回执按原因分档（N3）+ humanAuthored 只读核实锁定。
//
// 背景（N3）：`qq_send` 被 `review_blocked` 时旧回执固定为
// 「这条没过发送前审核（reason），别原样重发，换个说法。」。而 `blocked` 实际只来自
// `review.ts` 的 `fail()`：`model_error` / `timeout` / `bad_json` 都是审核子系统/
// 模型输出失败，不是内容被否决。把基础设施故障说成「内容没过、换个说法」会诱导
// 模型同一轮反复重调 `qq_send`（会话日志 3 连重试），白烧模型调用与审核排队。
//
// 修法：`review.ts` 导出纯函数 `reviewBlockedToolMessage(reason)`：
//   · model_error / timeout / bad_json / 缺失或空 reason → 故障档：明说审核服务异常、
//     没有发出去、不是内容被否决、本轮不要重试（不出现「换个说法」）；
//   · 其它/未知 reason（预留内容否决）→ 旧口径，含「换个说法」。
// `host.ts` 的 `qq_send` blocked 分支只调用该纯函数，不再自己拼固定句。
//
// 跑法：node --test test/b25-qqsend-review-msg.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as reviewMod from '../src/review.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const fn = reviewMod.reviewBlockedToolMessage;

const FAULT_KWS = ['审核服务', '没有发出去', '不是内容', '不要重试'];
const FORBIDDEN_IN_FAULT = ['换个说法', '没过发送前审核'];

/** 断言故障档回执：含四关键词、不带旧口径，且 ok 保持 false */
function expectFault(reason, label) {
  assert.equal(typeof fn, 'function', 'src/review.js 应导出 reviewBlockedToolMessage（N3 纯函数）');
  const r = fn(reason);
  assert.equal(r?.ok, false, `${label}: ok 必须保持 false（这条没有发出去）`);
  const msg = String(r?.message ?? '');
  for (const kw of FAULT_KWS) assert.ok(msg.includes(kw), `${label}: 故障档文案应含「${kw}」，实际：${msg}`);
  for (const bad of FORBIDDEN_IN_FAULT) assert.ok(!msg.includes(bad), `${label}: 故障档不得含「${bad}」，实际：${msg}`);
  assert.ok(!/换个说法|换个措辞|换种说法/.test(msg), `${label}: 故障档不得含诱导重试的「换个说法」类措辞，实际：${msg}`);
  const shown = String(reason ?? '').trim();
  if (shown) assert.ok(msg.includes(shown), `${label}: 文案应带出 reason「${shown}」，实际：${msg}`);
  return { r, msg };
}

test('245-A1：model_error → 故障档（审核服务/没有发出去/不是内容/不要重试，且不含换个说法/没过发送前审核）', () => {
  const { msg } = expectFault('model_error', 'model_error');
  assert.ok(msg.includes('model_error'), '文案应带出 reason');
});

test('245-A2：timeout 与 bad_json → 故障档（同 model_error，并带出各自 reason）', () => {
  for (const reason of ['timeout', 'bad_json']) {
    const { msg } = expectFault(reason, reason);
    assert.ok(msg.includes(reason), `${reason}: 文案应带出 reason`);
  }
});

test('245-A3：reason 缺失/空串/纯空白 → 仍按故障档处理', () => {
  for (const v of [undefined, null, '', '   ', '\t\n']) {
    const { msg } = expectFault(v, `reason=${JSON.stringify(v)}`);
    assert.ok(msg.includes('unknown'), '缺失 reason 文案里用 unknown 占位');
  }
});

test('245-A4：未知/内容型 reason → 旧口径（含「换个说法」，不把内容否决说成服务故障）', () => {
  assert.equal(typeof fn, 'function', 'src/review.js 应导出 reviewBlockedToolMessage（N3 纯函数）');
  for (const reason of ['content_blocked', 'policy', 'unsafe_content']) {
    const r = fn(reason);
    assert.equal(r?.ok, false, `${reason}: ok 必须为 false`);
    const msg = String(r?.message ?? '');
    assert.ok(msg.includes('没过发送前审核'), `${reason}: 陈旧/内容型 reason 走旧口径，实际：${msg}`);
    assert.ok(msg.includes('换个说法'), `${reason}: 旧口径应保留「换个说法」，实际：${msg}`);
    assert.ok(msg.includes(reason), `${reason}: 文案应带出 reason，实际：${msg}`);
    assert.ok(!msg.includes('审核服务'), `${reason}: 不得把内容型 reason 说成审核服务故障，实际：${msg}`);
    assert.ok(!msg.includes('不要重试'), `${reason}: 内容否决不应套用故障档的「不要重试」，实际：${msg}`);
  }
});

test('245-A5：源码契约——host.ts 的 qq_send blocked 分支调用纯函数，旧固定拼接句已清除', () => {
  const hostSrc = fs.readFileSync(path.join(ROOT, 'ts-src', 'host.ts'), 'utf8');
  /** 模块级：旧固定拼接句（带 reviewed.reason 的模板）不再出现 */
  assert.equal(
    hostSrc.includes('这条没过发送前审核（${reviewed.reason}），别原样重发，换个说法。'),
    false,
    'ts-src/host.ts 不应再残留旧固定拼接句',
  );
  /** import 绑定了纯函数 */
  assert.match(
    hostSrc,
    /import\s*\{[^}]*\breviewBlockedToolMessage\b[^}]*\}\s*from\s*'\.\/review\.js'/,
    'host.ts 应从 ./review.js 导入 reviewBlockedToolMessage',
  );
  /** 稳健切片：sendOf 定义 → 审核通过后调用 postReply 之间，就是 qq_send 的审核段 */
  const start = hostSrc.indexOf('sendOf: async (raw, opts: any = {}) => {');
  assert.ok(start >= 0, '未找到 host.ts 的 sendOf（qq_send 宿主实现）');
  const end = hostSrc.indexOf('const sent = await postReply(c.payload, at.prefix', start);
  assert.ok(end > start, '未找到 sendOf 内审核之后的 postReply 边界');
  const slice = hostSrc.slice(start, end);
  assert.match(slice, /if\s*\(\s*reviewed\.decision\s*===\s*'blocked'\s*\)\s*\{/, '切片内应有 blocked 分支');
  assert.match(
    slice,
    /return\s+reviewBlockedToolMessage\(\s*reviewed\.reason\s*\)/,
    'qq_send 的 blocked 分支应 return reviewBlockedToolMessage(reviewed.reason)',
  );
  assert.ok(!slice.includes('这条没过发送前审核'), 'qq_send 审核段内不应再残留旧口径固定句');
  assert.ok(!slice.includes('别原样重发，换个说法'), 'qq_send 审核段内不应再拼接引导模型换说法的旧话');
});

test('245-A6：保持型——blocked 仍只由 fail() 产生（tone 下 model_error/bad_json → blocked；proofread → fallback）', async () => {
  const { createReviewer } = reviewMod;
  const boom = createReviewer({
    runTurn: async () => { throw new Error('boom'); },
    cfg: () => ({ mode: 'tone' }),
  });
  const out = await boom.review({ text: '今天天气不错', scene: 'c2c', chatId: 'u1' });
  assert.equal(out.decision, 'blocked');
  assert.equal(out.reason, 'model_error');
  assert.equal(out.mode, 'tone');
  assert.equal(out.after, '今天天气不错');
  assert.equal(out.before, '今天天气不错');
  assert.equal(out.scene, 'c2c');
  assert.equal(out.chatId, 'u1');
  assert.equal(out.degraded, false);
  assert.equal(typeof out.ms, 'number');
  assert.ok(Array.isArray(out.dims));
  assert.equal(out.dims.length, 0);

  const badJson = createReviewer({ runTurn: async () => '不是 JSON', cfg: () => ({ mode: 'tone' }) });
  const out2 = await badJson.review({ text: '今天天气不错' });
  assert.equal(out2.decision, 'blocked');
  assert.equal(out2.reason, 'bad_json');
  assert.equal(out2.mode, 'tone');

  const proof = createReviewer({ runTurn: async () => { throw new Error('boom'); }, cfg: () => ({ mode: 'proofread' }) });
  const out3 = await proof.review({ text: '今天天气不错' });
  assert.equal(out3.decision, 'fallback');
  assert.equal(out3.reason, 'model_error');
  assert.equal(out3.mode, 'proofread');
  assert.equal(typeof out3.after, 'string');
});

test('245-A7：保持型——humanAuthored:true 仍强制 proofread（语义未改）', async () => {
  const { createReviewer } = reviewMod;
  const calls = [];
  const r = createReviewer({
    runTurn: async (prompt) => { calls.push(prompt); return JSON.stringify({ verdict: 'pass', text: '', dims: [], reason: '没问题' }); },
    cfg: () => ({ mode: 'rewrite' }),
  });
  const out = await r.review({ text: '主人自己写错的这句话', humanAuthored: true });
  assert.equal(out.mode, 'proofread');
  assert.equal(out.decision, 'pass');
  assert.ok(calls[0].includes('只改错别字'), 'humanAuthored=true 的提示词应是 proofread 档');
});

test('245-A8：基线只读核实——生产 ts-src 仅 review.ts 出现 humanAuthored，无人把模型内容标成 true', () => {
  const dir = path.join(ROOT, 'ts-src');
  const offenders = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.ts') || name === 'review.ts') continue;
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    if (src.includes('humanAuthored')) offenders.push(name);
  }
  assert.deepEqual(offenders, [], `除 review.ts 外不应有生产代码传 humanAuthored，发现：${offenders.join(', ')}`);
});
