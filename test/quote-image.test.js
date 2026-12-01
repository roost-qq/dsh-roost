/**
 * 引用图进模型：用户「引用一张图问这是啥」时，模型要真能看到那张图。
 *
 * 覆盖：优先级（引用图排第一）、文案随附上更新、关闭看图、下载失败降级、
 * 以及本条顶层图的 index 配对不被引用图挤错位。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPayloadBuilder, describeAttachments } from '../src/roost-payload.js';
import { describeQuoteAttachments } from '../src/inbound.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function freshDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-quoteimg-'));
  process.env.DSH_ROOST_DATA = dir;
  mkdirSync(join(dir, 'images'), { recursive: true });
  return dir;
}
const cleanup = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* 系统回收 */ } };

const quoteEvt = () => ({
  chat: { kind: 'group', chatId: 'g1' },
  sender: { openid: 'u1' },
  msgId: 'MSGQ',
  content: '这是啥',
  quoted: '看看这个',
  elements: [{
    type: 'quote',
    attachments: [{ type: 'image', url: 'http://img.local/quoted.png', filename: 'q.png', contentType: 'image/png' }],
  }],
  attachments: [{ type: 'image', url: 'http://img.local/self1.png', contentType: 'image/png' }],
});

function harness(dir, { seen = [], failUrls = [] } = {}) {
  return createPayloadBuilder({
    rpc: async () => ({ bucket: 'member', level: '', role: '' }),
    vision: () => true,
    fetchImpl: async (url) => {
      seen.push(url);
      if (failUrls.includes(url)) return { ok: false, status: 404 };
      return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => PNG };
    },
    retryDelayMs: () => 0,
  });
}

test('引用图被下载且排在顶层图之前（模型优先看到用户指的那张）', async () => {
  const dir = freshDataDir();
  try {
    const seen = [];
    const build = harness(dir, { seen });
    const p = await build(quoteEvt());
    assert.ok(Array.isArray(p.images), 'images 应是数组');
    assert.equal(p.images.length, 2, '引用图 + 本条图都应取到');
    assert.equal(p.images[0].from, 'quote', '引用图排第一');
    assert.equal(p.images[0].url, 'http://img.local/quoted.png');
    assert.equal(p.images[1].from, 'self');
    assert.equal(p.images[1].url, 'http://img.local/self1.png');
    assert.deepEqual(p.quotedImageUrls, ['http://img.local/quoted.png']);
  } finally { cleanup(dir); }
});

test('引用图附上后文案改为「已附上」，不再说看不到', async () => {
  const dir = freshDataDir();
  try {
    const build = harness(dir);
    const p = await build(quoteEvt());
    assert.match(p.rendered, /引用的消息里有张图/);
    assert.match(p.rendered, /已附上/);
    assert.doesNotMatch(p.rendered, /我看不到图的内容/);
  } finally { cleanup(dir); }
});

test('引用图下载失败时降级为文字摘要，不谎称附上、不中断一轮', async () => {
  const dir = freshDataDir();
  try {
    const build = harness(dir, { failUrls: ['http://img.local/quoted.png'] });
    const p = await build(quoteEvt());
    assert.deepEqual(p.quotedImageUrls, [], '失败的图不进附上列表');
    assert.match(p.rendered, /引用的消息里有张图/);
    assert.match(p.rendered, /我看不到图的内容/, '失败要如实说看不到');
    assert.ok(p.images.some((x) => x.from === 'self' && x.data), '本条图不受影响');
  } finally { cleanup(dir); }
});

test('maxImages=0（关看图）时不下载引用图，文案仍说看不到', async () => {
  const dir = freshDataDir();
  try {
    const seen = [];
    const build = createPayloadBuilder({
      rpc: async () => ({ bucket: 'member', level: '', role: '' }),
      vision: () => true,
      maxImages: 0,
      fetchImpl: async (url) => { seen.push(url); return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => PNG }; },
      retryDelayMs: () => 0,
    });
    const p = await build(quoteEvt());
    assert.equal(seen.length, 0, '一张都不该下载');
    assert.match(p.rendered, /我看不到图的内容/);
  } finally { cleanup(dir); }
});

test('本条顶层图的 index 配对不被引用图挤错位', async () => {
  const dir = freshDataDir();
  try {
    const build = harness(dir);
    const p = await build(quoteEvt());
    /** self 图 index 仍是 0（按 attachments 顺序），describeAttachments 才能配对上 */
    const selfImg = p.images.find((x) => x.from === 'self');
    assert.equal(selfImg.index, 0, 'self 图 index 必须保持原顺序');
    const notes = describeAttachments(quoteEvt(), p.images);
    assert.ok(notes.some((s) => /已存到本地|能看到内容/.test(s)), `self 图文案应对上已下载的图：${notes.join(' | ')}`);
  } finally { cleanup(dir); }
});

test('describeQuoteAttachments 未传附上列表时保持原文案（Q6 契约）', () => {
  const ev = quoteEvt();
  const lines = describeQuoteAttachments(ev);
  assert.match(lines[0], /我看不到图的内容/);
  const lines2 = describeQuoteAttachments(ev, ['http://img.local/quoted.png']);
  assert.match(lines2[0], /已附上/);
});
