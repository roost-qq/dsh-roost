/**
 * 主动消息里的**下游标记**必须留给 `outbound-actions.js`。
 *
 * 回归背景：`speakup.js` 以前在 send 之前 `replace(/<<[^>]*>>/g, '')`，
 * 一刀把所有标记抹平 —— 于是「让 ta 主动发图文卡片 / 发张截图 / 发语音」
 * 全部无效，看起来像「主动消息不支持富文本」，实际是这一行吃掉了标记。
 * 被动回复那条链路没有这行，所以聊天里一直正常。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSpeakUp, splitSegments } from '../src/speakup.js';

function make(raw) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-'));
  const calls = [];
  const su = createSpeakUp({
    dataDir: dir,
    cfgOf: () => ({ prompt: '说点什么', chatId: 'u1', awake: {} }),
    ownerOf: () => 'u1',
    generate: async () => raw,
    send: async (x) => { calls.push(x); return { ok: true, id: 'm1' }; },
    log: () => {},
  });
  return { su, calls, dir };
}

test('卡片标记原样交给下游（不在 speakup 里被抹掉）', async (t) => {
  const { su, calls, dir } = make('这个视频好看 <<card: 猫|一只猫|https://www.bilibili.com/video/BV1xx411c7mD|https://i0.hdslb.com/a.jpg>>');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true, r.why);
  assert.equal(calls.length, 1);
  assert.match(calls[0].text, /<<card:/, '卡片必须活着到 outbound');
  assert.match(calls[0].text, /这个视频好看/, '正文也在');
});

test('只有卡片没有正文：仍然算「有内容」，不会被判成空', async (t) => {
  const { su, calls, dir } = make('<<card: 猫|一只猫|https://www.bilibili.com/video/BV1xx411c7mD|https://i0.hdslb.com/a.jpg>>');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true, '只发卡片不该被当成「去掉标记后没内容」');
  assert.equal(calls.length, 1);
});

test('图片标记也保留（发截图那条路）', async (t) => {
  const { su, calls, dir } = make('给你看这个 <<image-alone: C:/tmp/shots/BV1xx411c7mD-20.jpg>>');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true);
  assert.match(calls[0].text, /<<image-alone:/);
});

test('silence 仍然由 speakup 自己摘掉，并作为 silenceMs 往下传', async (t) => {
  const { su, calls, dir } = make('嗯 <<silence: 30m>>');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true);
  assert.equal(/<<silence/i.test(calls[0].text), false, 'silence 不该留在正文里');
  assert.ok(Number(calls[0].silenceMs) >= 30 * 60_000, '时长要传给下游');
});

test('纯 <<skip>> 依然是她不说话（不算失败、不发送）', async (t) => {
  const { su, calls, dir } = make('<<skip>>');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true);
  assert.equal(calls.length, 0);
});

test('纯 <<silence>> 没有正文：仍走一次发送记下静默，不当成空内容', async (t) => {
  const { su, calls, dir } = make('<<silence: 30m>>');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true);
  assert.equal(r.silent, true, '纯静默是合法结局，不是 skipped');
  assert.equal(calls.length, 1, '要走一次发送让下游记 silenceUntil');
  assert.ok(Number(calls[0].silenceMs) >= 30 * 60_000);
  const st = su.state();
  assert.ok(st.silenceUntil > Date.now(), '静默截止时间要记下来');
  assert.equal(st.todayCount, 0, '纯静默不占今日额度');
});

/* ---------------- 段间间隔（<<next: 3s>>） ---------------- */

test('splitSegments：无标记 = 单段、零等待（老行为逐字不变）', () => {
  const segs = splitSegments('就一句话');
  assert.deepEqual(segs, [{ text: '就一句话', waitMs: 0 }]);
});

test('splitSegments：按秒/毫秒切段，间隔挂在下一段', () => {
  const segs = splitSegments('第一段<<next: 3s>>第二段<<next: 500ms>>第三段');
  assert.deepEqual(segs.map((s) => s.text), ['第一段', '第二段', '第三段']);
  assert.deepEqual(segs.map((s) => s.waitMs), [0, 3000, 500]);
});

test('splitSegments：代码块里的 <<next:>> 是写法示例，不切正文', () => {
  const segs = splitSegments('看 `<<next: 3s>>` 这样的写法');
  assert.equal(segs.length, 1, '围栏/行内代码里的 next 不能当分隔符');
  assert.match(segs[0].text, /<<next: 3s>>/, '示例原样留在正文里');
});

test('splitSegments：空段连同间隔一起丢，富文本段保留', () => {
  const card = '<<card: 猫|一只猫|https://a.com|https://b.com/a.jpg>>';
  const segs = splitSegments(`甲<<next: 2s>><<next: 3s>>${card}<<next: 1s>>乙`);
  assert.deepEqual(segs.map((s) => s.text), ['甲', card, '乙']);
  assert.deepEqual(segs.map((s) => s.waitMs), [0, 3000, 1000]);
});

test('splitSegments：间隔超 60s 钳到上限，段数超 5 段并进末段不丢内容', () => {
  const warns = [];
  const raw = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => x).join('<<next: 2m>>');
  const segs = splitSegments(raw, { log: (m) => warns.push(m) });
  assert.equal(segs.length, 5, '最多 5 段');
  assert.equal(segs[4].text, 'e\nf\ng', '超出的文本并入末段，一个字不丢');
  assert.ok(segs.every((s) => s.waitMs <= 60_000), '间隔不超 60s');
  assert.ok(warns.some((m) => /上限/.test(m)), '钳制要有日志');
});

test('分段 send：按段依次发出，卡片段原样到下游，记账只算一次', async (t) => {
  const card = '<<card: 猫|一只猫|https://a.com|https://b.com/a.jpg>>';
  const { su, calls, dir } = make(`先说一句<<next: 1ms>>${card}`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2, '两段各发一次');
  assert.match(calls[0].text, /先说一句/);
  assert.match(calls[1].text, /<<card:/, '卡片段原样留给 outbound');
  assert.equal(calls[0].silenceMs !== undefined, true, 'silenceMs 挂首段');
  assert.equal(calls[1].silenceMs, undefined, '后续段不重复设静默闸');
  const st = su.state();
  assert.equal(st.todayCount, 1, '分成两段也只算一次主动额度');
});

test('分段 send：中段失败不中断，后续照发', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-'));
  const calls = [];
  const su = createSpeakUp({
    dataDir: dir,
    cfgOf: () => ({ prompt: '说点什么', chatId: 'u1', awake: {} }),
    ownerOf: () => 'u1',
    generate: async () => '甲<<next: 1ms>>乙<<next: 1ms>>丙',
    send: async (x) => {
      calls.push(x.text);
      return x.text === '乙' ? { ok: false, code: 'rate', message: '太密' } : { ok: true, id: 'm1' };
    },
    log: () => {},
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await su.fire('测试', { target: 'u1' });
  assert.equal(r.ok, true, '首段成功即整轮成功');
  assert.deepEqual(calls, ['甲', '乙', '丙'], '中段失败不挡后段');
});

test('分段 send：段间总开关关掉（code:disabled）就停发后续段', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-speakup-'));
  const calls = [];
  const su = createSpeakUp({
    dataDir: dir,
    cfgOf: () => ({ prompt: '说点什么', chatId: 'u1', awake: {} }),
    ownerOf: () => 'u1',
    generate: async () => '甲<<next: 1ms>>乙<<next: 1ms>>丙',
    send: async (x) => {
      calls.push(x.text);
      return calls.length === 1 ? { ok: true, id: 'm1' } : { ok: false, code: 'disabled' };
    },
    log: () => {},
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await su.fire('测试', { target: 'u1' });
  assert.deepEqual(calls, ['甲', '乙'], '第二段撞 disabled 后不再发第三段');
});
