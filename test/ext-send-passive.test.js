/**
 * S40：`/v1/send` 被动回复支持。
 *
 * 覆盖：`resolvePassiveReply` 从账本校验 msgId/自动取最近入站；`/v1/send`
 * 带被动回复时跳过 group_push 授权检查，并把 msgId/receivedAt 传给
 * sendVoice / send；过期或查不到仍按主动 403。
 *
 * 跑法：node --test test/ext-send-passive.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createExtApiHooks, resolvePassiveReply, PASSIVE_WINDOW_MS } from '../src/ext-api-hooks.js';

function rig(over = {}) {
  const calls = { send: [], sendVoice: [] };
  const hooks = createExtApiHooks({
    cfgOf: () => ({}),
    memoryOf: () => ({
      listRanked: () => ({ global: [], chat: [] }),
      add: () => true,
      hasAuthz: () => over.authz === true,
    }),
    journalOf: () => ({ recent: () => [] }),
    aliasesOf: () => [],
    channelOf: () => ({
      get: () => ({
        send: async (p) => { calls.send.push(p); return { ok: true, id: 'm1' }; },
        sendVoice: async (p) => { calls.sendVoice.push(p); return { ok: true, id: 'v1' }; },
      }),
    }),
    outActionsOf: () => (async (a) => { calls.send.push(a); return { ok: true }; }),
    ledgerOf: () => ({ recent: () => over.rows || [] }),
    dataDirOf: () => over.dataDir ?? '',
    setupOf: () => ({ roostOwner: () => 'u1', ownersConfigured: true }),
  });
  return { hooks, calls };
}

function voiceDir() {
  const dir = mkdtempSync(join(tmpdir(), 'roost-s40-'));
  const data = join(dir, 'extension-data', 'singer');
  mkdirSync(data, { recursive: true });
  const silk = join(data, 'song.silk');
  writeFileSync(silk, 'SILK');
  return { dir, silk };
}

test('S40-1 resolvePassiveReply：显式 msgId 命中账本 / passive:true 自动取最近用户入站（忽略 bot 自己）', () => {
  const now = 1_000_000_000;
  const rows = [
    { self: false, msgId: 'M1', at: now - 10 * 60_000 },
    { self: true, msgId: 'BOT', at: now - 60_000 },
  ];
  const cases = [
    [{ msgId: 'M1' }, { msgId: 'M1', receivedAt: now - 10 * 60_000 }],
    [{ passive: true }, { msgId: 'M1', receivedAt: now - 10 * 60_000 }],
  ];
  for (const [body, want] of cases) {
    assert.deepEqual(resolvePassiveReply({ body, ledger: { recent: () => rows }, chatId: 'G1', now }), want, JSON.stringify(body));
  }
});

test('S40-3 resolvePassiveReply：超窗口 / 查不到 / 没请求被动 → null', () => {
  const now = 1_000_000_000;
  const old = [{ self: false, msgId: 'M1', at: now - PASSIVE_WINDOW_MS - 1 }];
  assert.equal(resolvePassiveReply({ body: { msgId: 'M1' }, ledger: { recent: () => old }, chatId: 'G1', now }), null, '过期应 null');
  assert.equal(resolvePassiveReply({ body: { passive: true }, ledger: { recent: () => [] }, chatId: 'G1', now }), null, '没有入站应 null');
  assert.equal(resolvePassiveReply({ body: {}, ledger: { recent: () => old }, chatId: 'G1', now }), null, '没请求被动应 null');
  assert.equal(resolvePassiveReply({ body: { msgId: 'NOPE', receivedAt: now - 1000 }, ledger: { recent: () => [] }, chatId: 'G1', now }), null, '账本查不到且无有效 receivedAt 应 null');
});

test('S40-4 /v1/send 群聊无 group_push 授权：带有效被动 msgId 放行，sendVoice 收到 msgId/receivedAt', async (t) => {
  const { dir, silk } = voiceDir();
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 忽略 */ } });
  const now = Date.now();
  const { hooks, calls } = rig({
    dataDir: dir,
    authz: false,
    rows: [{ self: false, msgId: 'ROBOT1.0_abc', at: now - 30_000 }],
  });
  const r = await hooks.send({
    body: { target: 'group:G1', scene: 'group', voice: silk, passive: true },
    client: { extId: 'singer' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(calls.sendVoice.length, 1);
  assert.equal(calls.sendVoice[0].msgId, 'ROBOT1.0_abc');
  assert.equal(calls.sendVoice[0].receivedAt, now - 30_000);
});

test('S40-5 /v1/send 群聊无 group_push 授权：没有被动记录仍 403', async (t) => {
  const { dir, silk } = voiceDir();
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* 忽略 */ } });
  const { hooks, calls } = rig({ dataDir: dir, authz: false, rows: [] });
  const r = await hooks.send({
    body: { target: 'group:G1', scene: 'group', voice: silk, passive: true },
    client: { extId: 'singer' },
  });
  assert.equal(r.status, 403, JSON.stringify(r.body));
  assert.match(String(r.body.message), /group_push/);
  assert.equal(calls.sendVoice.length, 0);
});

test('S40-6 /v1/send 文本带被动参数：ch.send 收到 msgId/receivedAt', async () => {
  const now = Date.now();
  const { hooks, calls } = rig({
    authz: false,
    rows: [{ self: false, msgId: 'ROBOT1.0_txt', at: now - 5_000 }],
  });
  const r = await hooks.send({
    body: { target: 'group:G1', scene: 'group', text: '在唱了', msgId: 'ROBOT1.0_txt' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(calls.send.length, 1);
  assert.equal(calls.send[0].msgId, 'ROBOT1.0_txt');
  assert.equal(calls.send[0].receivedAt, now - 5_000);
});
