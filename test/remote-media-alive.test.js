// 任务 269：线上素材副本发送前探活 + 失效自动重传。
//
// 修的是真实故障：发 `<<image: #14>>` 时日志一直说「复用了线上副本（没重传）」，
// 但官方素材池早被清空，结果图没发出去、只回了文字。这里钉住四件事：
//   1. 复用前必须在线确认（批量探活 / 分页拉全 / 共享快照）；
//   2. 探活未命中 → 清映射（dropRemote / 删路径缓存）+ 重新上传；
//   3. 发送被拒（40034008 等）→ 作废旧映射 → 重传 → 重试一次，不静默吞图；
//   4. 面板删素材「已不存在」也清映射，非本进程/权限/网络错误不误清。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createActionRunner } from '../src/outbound-actions.js';
import { createRoostHostChannel } from '../src/channel.js';
import { createGallery } from '../src/gallery.js';
import {
  fetchOnlineMediaIds,
  reconcileOnlineMedia,
  createOnlineMediaProbe,
  mediaDeleteDropsRemote,
} from '../src/host.js';

const PATH14 = 'C:/图库/14.png';
const PATH6 = 'C:/图库/6.png';
const PATH19 = 'C:/图库/19.png';

function resolve(seq) {
  if (seq === 14) return PATH14;
  if (seq === 6) return PATH6;
  if (seq === 19) return PATH19;
  return '';
}

/** 假通道：记录上传/发送/删素材，上传返回递增的新引用 */
function fakeChannel() {
  const calls = [];
  let uploadSeq = 0;
  return {
    calls,
    async send(p) { calls.push(['send', p]); return { ok: true, id: `m${calls.length}` }; },
    async sendFile(p) { calls.push(['file', p]); return { ok: true, id: `f${calls.length}` }; },
    async uploadMarkdownImage(p) {
      calls.push(['upload', p]);
      uploadSeq += 1;
      return { url: `qqbot-media://new${uploadSeq}`, imageId: `new${uploadSeq}` };
    },
  };
}

/** 三个图库序号都在线上（可注入自定义 imageId/url） */
function remotes(entries = {}) {
  const map = {
    14: { imageId: 'i14', url: 'qqbot-media://old14', expireAt: 0 },
    6: { imageId: 'i6', url: 'qqbot-media://old6', expireAt: 0 },
    19: { imageId: 'i19', url: 'qqbot-media://old19', expireAt: 0 },
    ...entries,
  };
  return (seq) => map[seq] ?? null;
}

/* ---------------- A. 发送前在线探活 ---------------- */

test('探活命中：线上副本还在 → 复用旧引用、0 次上传、不 dropRemote', async () => {
  const ch = fakeChannel();
  const dropped = [];
  const logs = [];
  let probes = 0;
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => { probes += 1; return { ok: true, alive: new Set(['i14']) }; },
    log: (m) => logs.push(m),
  });
  await run({ text: '看 <<image: #14>>', target: 'g1', scene: 'group' });
  assert.equal(probes, 1, '复用前要探活一次');
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 0, '线上还在就别重传');
  assert.deepEqual(dropped, [], '还在的映射不能清');
  const sent = ch.calls.find((c) => c[0] === 'send')[1];
  assert.match(sent.text, /qqbot-media:\/\/old14/);
  assert.ok(logs.some((l) => /#14 复用了线上副本（没重传）/.test(l)));
});

test('探活未命中：dropRemote 清映射 → 重新上传 1 次 → 发送用新 URL 并写失效重传日志', async () => {
  const ch = fakeChannel();
  const dropped = [];
  const marked = [];
  const logs = [];
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    markRemote: (seq, info) => marked.push([seq, info.imageId]),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i6']) }),
    log: (m) => logs.push(m),
  });
  await run({ text: '看 <<image: #14>>', target: 'g1', scene: 'group' });
  assert.deepEqual(dropped, ['i14'], '失效映射必须清掉');
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1, '失效就重新上传一次');
  const sent = ch.calls.find((c) => c[0] === 'send')[1];
  assert.match(sent.text, /qqbot-media:\/\/new1/, '正文要用新引用');
  assert.doesNotMatch(sent.text, /old14/, '失效的旧引用不能再发');
  assert.ok(logs.some((l) => /#14 的线上副本已不在（可能被清空\/过期），重新上传/.test(l)), '日志要能看出失效重传');
  assert.deepEqual(marked, [[14, 'new1']], '新上传要记下新映射');
});

test('一批 3 张图（#14/#6/#19）只探活一次（批量快照）', async () => {
  const ch = fakeChannel();
  let probes = 0;
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: () => true,
    probeRemoteAlive: async () => { probes += 1; return { ok: true, alive: new Set(['i14', 'i6', 'i19']) }; },
    log: () => {},
  });
  await run({ text: '三张 <<image: #14>> <<image: #6>> <<image: #19>>', target: 'g1', scene: 'group' });
  assert.equal(probes, 1, '同一轮多张图只查一次在线清单');
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 0);
  const sent = ch.calls.find((c) => c[0] === 'send')[1];
  assert.match(sent.text, /old14/);
  assert.match(sent.text, /old6/);
  assert.match(sent.text, /old19/);
});

test('探活分页：fetchOnlineMediaIds 循环 nextCursor 拉全，只信完整清单', async () => {
  const cursors = [];
  const ch = {
    async listImages({ cursor }) {
      cursors.push(cursor);
      if (!cursor) return { ok: true, images: [{ imageId: 'i1' }], nextCursor: 'c1', remaining: 97 };
      if (cursor === 'c1') return { ok: true, images: [{ imageId: 'i2' }], nextCursor: 'c2', remaining: 97 };
      return { ok: true, images: [{ imageId: 'i3' }], nextCursor: '', remaining: 97 };
    },
  };
  const r = await fetchOnlineMediaIds(ch);
  assert.equal(r.ok, true);
  assert.deepEqual([...r.alive].sort(), ['i1', 'i2', 'i3']);
  assert.equal(r.pages, 3);
  assert.equal(r.remaining, 97, 'remaining 取第一页');
  assert.deepEqual(cursors, ['', 'c1', 'c2']);
});

test('分页中途报错/游标重复：整次探测失败，不返回半份清单', async () => {
  const broken = {
    async listImages({ cursor }) {
      if (!cursor) return { ok: true, images: [{ imageId: 'i1' }], nextCursor: 'c1' };
      return { ok: false, message: '第二页挂了' };
    },
  };
  const r1 = await fetchOnlineMediaIds(broken);
  assert.equal(r1.ok, false);
  assert.equal(r1.alive, null, '半份清单不能当在线集合用');
  assert.match(r1.message, /第二页挂了/);

  const throwing = { async listImages() { throw new Error('网络断了'); } };
  const r2 = await fetchOnlineMediaIds(throwing);
  assert.equal(r2.ok, false);
  assert.match(r2.message, /网络断了/);

  const loop = {
    async listImages() { return { ok: true, images: [{ imageId: 'x' }], nextCursor: 'same' }; },
  };
  const r3 = await fetchOnlineMediaIds(loop);
  assert.equal(r3.ok, false, '游标死循环必须判失败');
  assert.match(r3.message, /分页异常/);

  const unsupported = await fetchOnlineMediaIds({});
  assert.equal(unsupported.ok, false);
});

test('共享快照：TTL 内多次探活只调一次 listImages，并发合并，过期后刷新', async () => {
  let listCalls = 0;
  const ch = {
    async listImages() {
      listCalls += 1;
      return { ok: true, images: [{ imageId: 'i14' }], nextCursor: '', remaining: 99 };
    },
  };
  const probe = createOnlineMediaProbe({ listImagesOf: () => ch, ttlMs: 20 });
  const a = await probe.fetchSnapshot();
  const b = await probe.fetchSnapshot();
  assert.equal(a.ok, true);
  assert.equal(a.cached, false);
  assert.equal(b.cached, true);
  assert.equal(listCalls, 1, 'TTL 内共享快照');

  probe.reset();
  const all = await Promise.all(Array.from({ length: 5 }, () => probe.fetchSnapshot()));
  assert.equal(listCalls, 2, '并发请求合并到同一次 listImages');
  assert.ok(all.every((x) => x.ok && x.alive.has('i14')));

  await new Promise((r) => setTimeout(r, 30));
  const c = await probe.fetchSnapshot();
  assert.equal(listCalls, 3, 'TTL 过期后重新拉');
  assert.equal(c.cached, false);
});

test('探活失败（抛错/不支持）：不静默复用旧引用，保守走上传', async () => {
  const ch = fakeChannel();
  const dropped = [];
  const logs = [];
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => { throw new Error('listImages 挂了'); },
    log: (m) => logs.push(m),
  });
  await run({ text: '看 <<image: #14>>', target: 'g1', scene: 'group' });
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1, '不可确认就不能复用，宁可重传');
  const sent = ch.calls.find((c) => c[0] === 'send')[1];
  assert.match(sent.text, /qqbot-media:\/\/new1/);
  assert.doesNotMatch(sent.text, /old14/);
  assert.deepEqual(dropped, [], '探活失败不能确认已失效，不清映射（上传成功会覆盖）');
  assert.ok(logs.some((l) => /探活失败.*按不可用处理/.test(l)));
});

test('未注入探活（老调用方/夹具）：保留旧行为直接复用', async () => {
  const ch = fakeChannel();
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    log: () => {},
  });
  await run({ text: '看 <<image: #14>>', target: 'g1', scene: 'group' });
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 0);
  const sent = ch.calls.find((c) => c[0] === 'send')[1];
  assert.match(sent.text, /qqbot-media:\/\/old14/);
});

/* ---------------- pathMediaCache 的 imageId 核对 ---------------- */

test('pathMediaCache：上传记 imageId；探活命中复用，未命中删缓存重传', async () => {
  const ch = fakeChannel();
  const alive = new Set();
  const logs = [];
  const run = createActionRunner({
    channel: () => ch,
    probeRemoteAlive: async () => ({ ok: true, alive }),
    log: (m) => logs.push(m),
  });
  const text = '看 <<image: C:/pic/a.png>> 这张';
  await run({ text, target: 'g1' });
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1);
  assert.match(ch.calls.find((c) => c[0] === 'send')[1].text, /new1/);
  /** 上传成功后宿主快照会补进新 imageId（这里模拟线上还在） */
  alive.add('new1');

  await run({ text, target: 'g1' });
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1, '线上还在 → 复用缓存');
  assert.match(ch.calls.filter((c) => c[0] === 'send')[1][1].text, /new1/);
  assert.ok(logs.some((l) => /这张图之前传过，复用线上副本/.test(l)));

  alive.clear();
  await run({ text, target: 'g1' });
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 2, '线上没了 → 删缓存重传');
  assert.match(ch.calls.filter((c) => c[0] === 'send')[2][1].text, /new2/);
  assert.ok(logs.some((l) => /这张图的线上副本已不在（可能被清空\/过期），重新上传/.test(l)));
});

test('pathMediaCache：上传结果缺 imageId 的旧条目无法确认，直接作废重传', async () => {
  const ch = fakeChannel();
  let n = 0;
  ch.uploadMarkdownImage = async (p) => {
    ch.calls.push(['upload', p]);
    n += 1;
    /** 第一次模拟老条目：没有 imageId；第二次正常返回 */
    return n === 1
      ? { url: 'qqbot-media://legacy' }
      : { url: 'qqbot-media://fresh', imageId: 'fresh1' };
  };
  const logs = [];
  const run = createActionRunner({
    channel: () => ch,
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['fresh1']) }),
    log: (m) => logs.push(m),
  });
  const text = '看 <<image: C:/pic/a.png>> 这张';
  await run({ text, target: 'g1' });
  await run({ text, target: 'g1' });
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 2);
  assert.match(ch.calls.filter((c) => c[0] === 'send')[1][1].text, /fresh/);
  assert.ok(logs.some((l) => /缺 imageId.*无法确认/.test(l)));
});

/* ---------------- 对账统一 ---------------- */

test('ensureQuota 失效清理与探活共用 reconcileOnlineMedia：只在的留、没了的清', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'roost-269-gallery-'));
  const root = join(dataDir, 'stickers');
  mkdirSync(root, { recursive: true });
  const p = join(root, 'a.png');
  writeFileSync(p, 'AAA');
  const fake = {
    snapshot: () => ({
      items: [{ file: 'a.png', path: p, rel: 'a.png', cat: '', tags: [], usage: '', size: 3, mtime: 0, root }],
      cats: [],
      roots: [root],
    }),
    dir: () => root,
  };
  const gallery = createGallery({ dataDir, stickers: fake });
  try {
    gallery.sync({});
    const seq = gallery.list({}, {}).items[0].seq;
    gallery.markRemote(seq, { imageId: 'i14', url: 'qqbot-media://old14' });

    const ch = {
      async listImages({ cursor }) {
        if (!cursor) return { ok: true, images: [{ imageId: 'i6' }], nextCursor: 'p2', remaining: 98 };
        return { ok: true, images: [], nextCursor: '', remaining: 98 };
      },
    };
    const probe = createOnlineMediaProbe({ listImagesOf: () => ch, ttlMs: 50 });
    const snap = await probe.fetchSnapshot();
    assert.equal(snap.ok, true);
    assert.deepEqual([...snap.alive], ['i6']);
    const warns = [];
    const dropped = reconcileOnlineMedia(gallery, snap.alive, { warn: (m) => warns.push(m) });
    assert.equal(dropped, 1);
    assert.equal(gallery.remoteOf(seq), null, '线上已没了的映射要清掉');
    assert.ok(warns.some((m) => /的线上副本已不在（可能被清空\/过期），已清掉映射/.test(m)));

    /** 还在线上的不能误清 */
    gallery.markRemote(seq, { imageId: 'i6', url: 'qqbot-media://ok6' });
    const dropped2 = reconcileOnlineMedia(gallery, snap.alive, { warn: () => {} });
    assert.equal(dropped2, 0);
    assert.equal(gallery.remoteOf(seq).imageId, 'i6');
  } finally {
    try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});

/* ---------------- B. 发送失败自愈 ---------------- */

test('发送被拒且用了线上副本：作废旧映射 → 重传 → 重试一次成功，正文用新 URL', async () => {
  const ch = fakeChannel();
  const dropped = [];
  const logs = [];
  let sendN = 0;
  ch.send = async (p) => {
    ch.calls.push(['send', p]);
    sendN += 1;
    if (sendN === 1) {
      return { ok: false, markdownRejected: true, hasImage: true, message: '40034008 markdown 被拒' };
    }
    return { ok: true, id: 'm-ok' };
  };
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i14']) }),
    log: (m) => logs.push(m),
  });
  const r = await run({ text: '看这张 <<image: #14>> 好看吗', target: 'g1', scene: 'group' });
  assert.equal(r.ok, true);
  assert.equal(r.sent, true);
  assert.deepEqual(dropped, ['i14'], '发送被拒要作废旧映射');
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1, '从本地路径重新上传一次');
  const sends = ch.calls.filter((c) => c[0] === 'send');
  assert.equal(sends.length, 2, '最多重试一次');
  assert.match(sends[0][1].text, /old14/, '第一次用旧引用');
  assert.match(sends[1][1].text, /qqbot-media:\/\/new1/, '重试正文用新 URL');
  assert.doesNotMatch(sends[1][1].text, /old14/);
  assert.ok(logs.some((l) => /作废 1 个线上副本映射并重传 1 张，重试一次/.test(l)));
});

test('重试仍失败：不无限循环、最多重传一次，写明确日志（imageId/已重传）后按既有路径降级', async () => {
  const ch = fakeChannel();
  const dropped = [];
  const logs = [];
  let sendN = 0;
  ch.send = async (p) => {
    ch.calls.push(['send', p]);
    sendN += 1;
    if (sendN <= 2) return { ok: false, markdownRejected: true, hasImage: true, message: '40034008 markdown 被拒' };
    return { ok: true, id: 'm-plain', markdown: false };
  };
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i14']) }),
    log: (m) => logs.push(m),
  });
  const r = await run({ text: '看这张 <<image: #14>> 好看吗', target: 'g1', scene: 'group' });
  assert.equal(r.ok, true);
  assert.equal(r.sent, true);
  assert.deepEqual(dropped, ['i14']);
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1, '重传只做一次，不能循环');
  const sends = ch.calls.filter((c) => c[0] === 'send');
  assert.equal(sends.length, 3, '初次 + 重传重试一次 + 最终降级纯文本一次');
  assert.equal(sends[2][1].allowImageStrip, true, '只有最终降级才允许剥图');
  assert.ok(logs.some((l) => /重传后重试仍失败（imageId=i14；已重传 1 张）/.test(l)), '日志要带 imageId/是否重传');
  assert.ok(logs.some((l) => /已按既有降级路径发纯文本（图片未送达）/.test(l)));
});

test('重试仍失败且纯文本也失败：停住不循环，返回失败并写日志', async () => {
  const ch = fakeChannel();
  const logs = [];
  ch.send = async (p) => {
    ch.calls.push(['send', p]);
    return { ok: false, markdownRejected: true, hasImage: true, message: '40034008 还是拒' };
  };
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: () => true,
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i14']) }),
    log: (m) => logs.push(m),
  });
  const r = await run({ text: '看这张 <<image: #14>>', target: 'g1', scene: 'group' });
  assert.equal(r.ok, false);
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1);
  assert.equal(ch.calls.filter((c) => c[0] === 'send').length, 3);
  assert.ok(logs.some((l) => /重传后重试仍失败/.test(l)));
  assert.ok(logs.some((l) => /降级纯文本也失败/.test(l)));
});

test('本次没用线上副本（新上传）发送失败：不重传，仍按原逻辑失败/降级', async () => {
  const ch = fakeChannel();
  ch.send = async (p) => {
    ch.calls.push(['send', p]);
    return { ok: false, markdownRejected: true, hasImage: true, message: '40034008 markdown 被拒' };
  };
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    probeRemoteAlive: async () => ({ ok: true, alive: new Set() }),
    log: () => {},
  });
  const r = await run({ text: '看这张 <<image: #14>>', target: 'g1', scene: 'group' });
  assert.equal(r.ok, false);
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1, '新上传失败不重复上传');
  assert.equal(ch.calls.filter((c) => c[0] === 'send').length, 1, '不重试');
});

test('channel：纯文字 markdown 被拒仍降级纯文本（既有行为不变）', async () => {
  const seen = [];
  const host = {
    rpc: async (method, p) => {
      seen.push({ method, p });
      if (seen.length === 1) {
        const e = new Error('40034008 markdown 和 content 不能同时给');
        e.http = 400;
        throw e;
      }
      return { id: 'ok', requestId: p.requestId };
    },
  };
  const ch = createRoostHostChannel({ host, log: () => {} });
  const r = await ch.send({ target: 'g1', text: '**加粗** 你好' });
  assert.equal(r.ok, true);
  assert.equal(r.markdown, false);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].p.content, '加粗 你好');
});

test('channel：带图 markdown 被拒不剥图降级，返回 markdownRejected；allowImageStrip 才降级', async () => {
  const seen = [];
  const host = {
    rpc: async (method, p) => {
      seen.push({ method, p });
      if (p?.markdown) {
        const e = new Error('40034008 markdown 被拒');
        e.http = 400;
        throw e;
      }
      return { id: 'ok', requestId: p.requestId };
    },
  };
  const ch = createRoostHostChannel({ host, log: () => {} });
  const body = '看 ![](qqbot-media://old14) 文字';
  const r1 = await ch.send({ target: 'g1', text: body });
  assert.equal(r1.ok, false);
  assert.equal(r1.markdownRejected, true);
  assert.equal(r1.hasImage, true);
  assert.equal(seen.length, 1, '带图被拒时不能偷偷发纯文本把图剥掉');

  const r2 = await ch.send({ target: 'g1', text: body, allowImageStrip: true });
  assert.equal(r2.ok, true);
  assert.equal(r2.markdown, false);
  assert.equal(seen.length, 3, '最终降级：md 一次 + 纯文本一次');
  assert.equal(seen[2].p.content, '看  文字');
});

test('端到端（真实通道）：40034008 带图被拒 → 作废重传 → 新 URL 重试成功', async () => {
  const dropped = [];
  const rpcCalls = [];
  const host = {
    rpc: async (method, p) => {
      rpcCalls.push([method, p]);
      if (method === 'msg.send') {
        if (/old14/.test(String(p?.markdown?.content ?? ''))) {
          const e = new Error('40034008 markdown 被拒');
          e.http = 400;
          throw e;
        }
        return { id: 'm-ok', requestId: p.requestId };
      }
      if (method === 'media.markdownImage') return { url: 'qqbot-media://new14', imageId: 'new14' };
      return { ok: true };
    },
  };
  const ch = createRoostHostChannel({ host, log: () => {} });
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i14']) }),
    log: () => {},
  });
  const r = await run({ text: '看这张 <<image: #14>> 好看吗', target: 'g1', scene: 'group' });
  assert.equal(r.ok, true);
  assert.deepEqual(dropped, ['i14']);
  const sends = rpcCalls.filter(([m]) => m === 'msg.send');
  assert.equal(sends.length, 2, '一次被拒 + 一次新 URL 重试');
  assert.match(sends[0][1].markdown.content, /old14/);
  assert.match(sends[1][1].markdown.content, /new14/);
  assert.equal(rpcCalls.filter(([m]) => m === 'media.markdownImage').length, 1);
});

test('独立图（带尺寸）复用副本被拒：先作废重传重试 markdown 一次成功', async () => {
  const ch = fakeChannel();
  const dropped = [];
  const logs = [];
  let sendN = 0;
  ch.send = async (p) => {
    ch.calls.push(['send', p]);
    sendN += 1;
    if (sendN === 1) return { ok: false, markdownRejected: true, hasImage: true, message: '40034008 被拒' };
    return { ok: true, id: 'm-ok' };
  };
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i14']) }),
    log: (m) => logs.push(m),
  });
  await run({ text: '<<image-alone: #14|240x240>>', target: 'g1', scene: 'group' });
  assert.deepEqual(dropped, ['i14']);
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1);
  assert.equal(ch.calls.filter((c) => c[0] === 'file').length, 0, 'markdown 重试已成功，不必退回富媒体');
  const sends = ch.calls.filter((c) => c[0] === 'send');
  assert.equal(sends.length, 2);
  assert.match(sends[0][1].text, /old14/);
  assert.match(sends[1][1].text, /new1/);
  assert.ok(logs.some((l) => /带尺寸的独立图发送失败.*重传.*重试一次/.test(l)));
});

test('独立图（带尺寸）重试仍失败：退回 sendFile 原图，图不整条丢掉', async () => {
  const ch = fakeChannel();
  const dropped = [];
  ch.send = async (p) => {
    ch.calls.push(['send', p]);
    return { ok: false, markdownRejected: true, hasImage: true, message: '40034008 被拒' };
  };
  const run = createActionRunner({
    channel: () => ch,
    resolveImage: resolve,
    resolveRemote: remotes(),
    dropRemote: (id) => { dropped.push(id); return true; },
    probeRemoteAlive: async () => ({ ok: true, alive: new Set(['i14']) }),
    log: () => {},
  });
  await run({ text: '<<image-alone: #14|240x240>>', target: 'g1', scene: 'group' });
  assert.deepEqual(dropped, ['i14']);
  assert.equal(ch.calls.filter((c) => c[0] === 'upload').length, 1);
  assert.equal(ch.calls.filter((c) => c[0] === 'send').length, 2, '只重试一次');
  assert.equal(ch.calls.filter((c) => c[0] === 'file').length, 1, '最后退回 sendFile 原图');
});

/* ---------------- C. 面板删除路由映射清理 ---------------- */

test('mediaDeleteDropsRemote：成功/已不存在/404 清映射；非本进程/权限/网络不清', () => {
  assert.equal(mediaDeleteDropsRemote({ ok: true }), true);
  assert.equal(mediaDeleteDropsRemote({ ok: false, code: 'NOT_FOUND', message: '素材列表里没有 i1（可能已删除或已过期）' }), true);
  assert.equal(mediaDeleteDropsRemote({ ok: false, message: '404 not found' }), true);
  assert.equal(mediaDeleteDropsRemote({ ok: false, message: '素材已删除' }), true);

  assert.equal(mediaDeleteDropsRemote({
    ok: false,
    message: '拒绝删除非本进程上传的素材 i1（素材库是机器人级共享，可能属于其它插件）',
  }), false, '别人的素材不能误清本地映射');
  assert.equal(mediaDeleteDropsRemote({ ok: false, code: 'NO_SCOPE', message: '令牌没有 manage 权限' }), false);
  assert.equal(mediaDeleteDropsRemote({ ok: false, message: '网络错误 DELETE /v2/media-images/i1/delete: timeout' }), false);
  assert.equal(mediaDeleteDropsRemote(null), false);
});
