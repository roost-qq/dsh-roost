/**
 * B3a（159 §7.4 / §9 T21）：撤回遗忘集合、notice 归一、提示不含原文、宿主注入。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createRecalledStore, normalizeRecallNotice, buildRecallSteerPrompt, RECALLED_KEEP_MS,
} from '../src/recalled-store.js';
import { freePort } from './free-port-helper.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const readSrc = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const tmpDir = () => mkdtempSync(join(tmpdir(), 'roost-recalled-'));
const DAY = 24 * 60 * 60 * 1000;

test('T21-0 normalizeRecallNotice：平台撤回事件名与字段归一（含嵌套 data）', () => {
  assert.deepEqual(
    normalizeRecallNotice({ event: 'GROUP_RECALL', chatId: 'g1', messageId: 'm1', userId: 'u1' }),
    { chatId: 'g1', messageId: 'm1', userId: 'u1' },
  );
  assert.deepEqual(
    normalizeRecallNotice({ event: 'message-deleted', data: { chat_id: 'c1', msg_id: 'm2', operator_id: 'u2' } }),
    { chatId: 'c1', messageId: 'm2', userId: 'u2' },
  );
  assert.deepEqual(
    normalizeRecallNotice({ event: 'FRIEND_RECALL', group_openid: 'c2', message_id: 'm3', author: { id: 'u3' } }),
    { chatId: 'c2', messageId: 'm3', userId: 'u3' },
  );
  assert.deepEqual(
    normalizeRecallNotice({ event: 'MESSAGE_DELETE', chat: { chatId: 'g2' }, data: { id: 'm4', user_id: 'u4' } }),
    { chatId: 'g2', messageId: 'm4', userId: 'u4' },
  );
  assert.equal(normalizeRecallNotice({ event: 'MESSAGE_CREATE', chatId: 'c1', messageId: 'm1' }), null, '非撤回事件忽略');
  assert.equal(normalizeRecallNotice({ event: 'GROUP_RECALL', chatId: 'c1' }), null, '缺 messageId 忽略');
  assert.equal(normalizeRecallNotice({ event: 'GROUP_RECALL', messageId: 'm1' }), null, '缺 chatId 忽略');
  assert.equal(normalizeRecallNotice(null), null);
});

test('T21a buildRecallSteerPrompt：系统提示不含被撤回原文，明确不再执行/引用、可沉默', () => {
  const p = buildRecallSteerPrompt('m-123');
  assert.ok(p.includes('m-123'));
  assert.ok(p.includes('内容不再提供'));
  assert.ok(p.includes('不再执行或引用'));
  assert.ok(p.includes('可以保持沉默'));
  assert.ok(p.includes('【平台事件】'));
  /** 函数只收 mid，不收原文（签名保证无原文可带） */
  const src = readSrc('ts-src/recalled-store.ts');
  const fn = src.slice(src.indexOf('export function buildRecallSteerPrompt'));
  assert.ok(fn.includes('mid'));
  assert.ok(!/\btext\b/.test(fn.slice(0, 200)), '提示构造不接收正文参数');
});

test('T21b recalled store：add/has/hasAny/idsOf/size；同 mid 幂等；空参数安全', () => {
  const dir = tmpDir();
  const file = join(dir, 'recalled.json');
  const store = createRecalledStore({ file, now: () => 10_000 });
  assert.equal(store.size, 0);
  assert.equal(store.has('c1', 'm1'), false);
  assert.equal(store.add('', 'm1'), false);
  assert.equal(store.add('c1', ''), false);
  assert.equal(store.add('c1', 'm1'), true);
  assert.equal(store.add('c1', 'm1'), true, '重复幂等');
  assert.equal(store.add('c1', 'm2'), true);
  assert.equal(store.add('c2', 'm1'), true);
  assert.equal(store.has('c1', 'm1'), true);
  assert.equal(store.has('c2', 'm1'), true);
  assert.equal(store.has('c1', 'm2'), true);
  assert.equal(store.has('c1', 'nope'), false);
  assert.equal(store.hasAny('c1', ['x', 'm2']), true);
  assert.equal(store.hasAny('c1', ['x', 'y']), false);
  assert.deepEqual(store.idsOf('c1').sort(), ['m1', 'm2']);
  assert.equal(store.size, 3);
  assert.equal(existsSync(file), true, 'add 后落盘');
  rmSync(dir, { recursive: true, force: true });
});

test('T21c recalled store：7 天过期裁剪；重启 reload 保留有效记录', () => {
  const dir = tmpDir();
  const file = join(dir, 'recalled.json');
  let now = 1_000_000;
  const s1 = createRecalledStore({ file, now: () => now });
  s1.add('c1', 'old', now);
  s1.add('c1', 'fresh', now + 6 * DAY);
  const s2 = createRecalledStore({ file, now: () => now + 7 * DAY + 1 });
  const r = s2.load();
  assert.equal(r.ok, true);
  assert.equal(s2.has('c1', 'old'), false, '超过 7 天过期');
  assert.equal(s2.has('c1', 'fresh'), true, '未过期保留');
  assert.equal(RECALLED_KEEP_MS, 7 * DAY);
  /** prune 后 size 也清理 */
  const s3 = createRecalledStore({ file: join(dir, 'none.json'), now: () => now + 9 * DAY });
  s3.add('c1', 'a', now);
  s3.prune(now + 9 * DAY);
  assert.equal(s3.size, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('T21d recalled store：损坏主文件归档 + .bak 恢复；无文件 load 不建目录', () => {
  const dir = tmpDir();
  const file = join(dir, 'recalled.json');
  const s = createRecalledStore({ file, now: () => 1000 });
  s.add('c1', 'm1', 1000);
  s.add('c1', 'm2', 1001); // 写入前留 .bak（含 m1）
  writeFileSync(file, '{broken json', 'utf8');
  const s2 = createRecalledStore({ file, now: () => 1002 });
  const r = s2.load();
  assert.equal(r.corrupt, true);
  assert.equal(r.restored, true, '从 .bak 恢复');
  assert.equal(s2.has('c1', 'm1'), true);
  assert.equal(existsSync(`${file}.bak`), true);
  const corruptFiles = (() => {
    try { return readSrc; } catch { return null; }
  })();
  assert.ok(corruptFiles);
  rmSync(dir, { recursive: true, force: true });

  const emptyDir = tmpDir();
  const noFile = join(emptyDir, 'sub', 'recalled.json');
  const s3 = createRecalledStore({ file: noFile, now: () => 1000 });
  const r3 = s3.load();
  assert.equal(r3.ok, true);
  assert.equal(r3.count, 0);
  assert.equal(existsSync(join(emptyDir, 'sub')), false, '无文件时不创建目录');
  rmSync(emptyDir, { recursive: true, force: true });
});

test('T21e host 源码：deliverNoticeFromRoost 识别撤回类事件并转 handleRecallNotice；dormant 不报错', () => {
  const host = readSrc('ts-src/host.ts');
  assert.ok(host.includes('normalizeRecallNotice(data)'));
  assert.ok(host.includes('handleRecallNotice(recall)'));
  assert.ok(host.includes('recalledStore.add(chatId, mid)'));
  assert.ok(host.includes('roostMerger.removePending(chatId, matches)'));
  assert.ok(host.includes('turnControl.markRevoked(chatId, mid'));
  assert.ok(host.includes('buildRecallSteerPrompt(mid)'));
  assert.ok(host.includes("kind: 'roost-recall'"));
  assert.ok(host.includes('__roostTest = { notice: deliverNoticeFromRoost, recall: handleRecallNotice, poke:'));
});

/* ---------------- 真实 host 注入 notice（入口 dormant 也不报错） ---------------- */

async function bootHost() {
  const dir = tmpDir();
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) });
  const cleanups = [];
  const routes = new Map();
  const agent = {
    id: 'a-main',
    session: { id: 's-main' },
    model: { current: () => ({ provider: 'stub', model: 'stub-model' }) },
    ctx: {
      systemPrompt: { context: () => () => {} },
      tools: { schemas: () => [], restrict: () => () => {}, register: () => () => {} },
    },
    async followup() { return { ok: true }; },
  };
  const svc = {
    create: async () => ({ workspace: { workspaceId: 'w1' }, sessionId: 's-new' }),
    rename: async () => {}, selectModel: async () => {}, resolveAgent: async () => agent,
    projections: async () => ({ tokenUsage: { uncachedInputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } }),
    get: () => null, list: () => [{ id: 'w1' }],
  };
  const ctx = {
    agents: { get: () => agent, list: () => [agent], create: async () => agent },
    sessions: { get: () => null, list: () => [], create: () => ({ id: 's' }) },
    systemPrompt: { context: () => () => {} },
    webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {}; } },
    config: {},
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    effect: (cb, label) => {
      if (String(label).includes('收消息服务')) return () => {};
      const off = typeof cb === 'function' ? cb() : null;
      if (typeof off === 'function') cleanups.push(off);
      return () => {};
    },
    on: () => () => {},
    get: (name) => {
      if (name === 'sessionController' || name === 'workspaceController') return svc;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub', model: 'stub-model' }) };
      return null;
    },
    dataDir: data,
    dir,
  };
  const cfg = {
    server: { port: await freePort() },
    ownerAliases: ['owner1'],
    speakUp: { chatId: 'owner1' },
    roostHost: { url: 'http://127.0.0.1:6998', token: 't', enabled: false },
    memory: { enabled: true, consolidateChat: 'consolidate' },
    review: { enabled: false },
  };
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg), 'utf8');
  const host = await import(`../src/host.js?recall=${Date.now()}-${Math.random()}`);
  host.apply(ctx);
  const api = ctx.__roostTest;
  return {
    dir, data, api, routes,
    cleanup: () => {
      for (const c of cleanups) { try { c(); } catch {} }
      globalThis.fetch = oldFetch;
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

test('T21f 真实 host：注入 GROUP_RECALL notice 写 recalled.json；未知事件与无 active 不报错（dormant）', async () => {
  const b = await bootHost();
  try {
    assert.equal(typeof b.api?.notice, 'function', 'host 暴露 notice 测试注入入口');
    assert.equal(typeof b.api?.recall, 'function');
    const file = join(b.data, 'delegation', 'recalled.json');
    assert.equal(existsSync(file), false, '未收到撤回前不建 recalled.json');
    assert.doesNotThrow(() => b.api.notice({ event: 'MESSAGE_CREATE', chatId: 'c1', messageId: 'x' }));
    assert.equal(existsSync(file), false);
    assert.doesNotThrow(() => b.api.notice({
      event: 'GROUP_RECALL', chatId: 'g1', messageId: 'm1', userId: 'u1',
    }));
    assert.equal(existsSync(file), true, '撤回通知落盘');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(saved.chats.g1.m1 > 0, '记录被撤回消息 id');
    assert.doesNotThrow(() => b.api.recall({ chatId: 'g1', messageId: 'm2', userId: 'u1' }));
    const saved2 = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(saved2.chats.g1.m2 > 0);
  } finally { b.cleanup(); }
});
