// 167 · 工具定义折叠 B1（tool-loader 纯逻辑 + 可注入注册器）
// 覆盖：manifest 分组 / 目录摘要 / load_tools 参数校验 / 展开状态（3 轮·5 分钟·3 组）/
//       loadGroups 幂等与 disposer / 权限复核（noTools、档位、人格、forceDeny、能力策略）
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LOAD_TOOL_NAME,
  TOOL_LOADER_ALWAYS,
  TOOL_LOADER_GROUPS,
  TOOL_LOADER_MANIFEST,
  TOOL_LOADER_DEFAULTS,
  buildToolLoaderManifest,
  buildCatalogText,
  buildLoadToolDef,
  validateLoaderGroups,
  createExpansionState,
  bumpTurn,
  markLoaded,
  isLoaded,
  pruneExpired,
  loadedGroups,
  createToolLoader,
  loaderPolicyFor,
} from '../src/tool-loader.js';

const NOW0 = 1_800_000_000_000;

function fakeRegistry() {
  const registered = [];
  const disposed = [];
  return {
    registered,
    disposed,
    ctx: {
      register(tool) {
        registered.push(tool);
        return () => { disposed.push(tool.name); };
      },
    },
  };
}

/** 把全部 deferred 工具都塞进 loader 的暂存区（模拟 mount 时被代理拦下） */
function stashAll(loader, manifest = TOOL_LOADER_MANIFEST) {
  for (const g of manifest.groups) {
    for (const name of g.tools) {
      loader.stash(name, { name, description: `def-${name}`, execute: async () => ({ ok: true }) });
    }
  }
  return loader;
}

function freshLoader(opts = {}) {
  let now = NOW0;
  const loader = createToolLoader({
    now: () => now,
    maxGroups: 3,
    ttlTurns: 3,
    ttlMinutes: 5,
    ...opts,
  });
  stashAll(loader);
  return { loader, advance: (ms) => { now += ms; } };
}

test('M1 manifest：always 恰好 8 个（7 核心 + roost_task），八个折叠组齐全，总计 48 个宿主工具且无重名', () => {
  assert.deepEqual(TOOL_LOADER_ALWAYS, [
    'qq_send', 'qq_close', 'qq_send_file', 'qq_retract',
    'chat_look', 'memory_search', 'memory_note', 'roost_task',
  ]);
  assert.equal(TOOL_LOADER_ALWAYS.length, 8);
  assert.deepEqual(
    TOOL_LOADER_GROUPS.map((g) => g.id),
    ['group', 'sticker-gallery', 'autotelic', 'subscribe', 'qq-extra', 'memory-extra', 'background', 'self-expression'],
  );
  const all = [...TOOL_LOADER_MANIFEST.always, ...TOOL_LOADER_MANIFEST.deferred];
  assert.equal(TOOL_LOADER_MANIFEST.always.length, 8);
  assert.equal(TOOL_LOADER_MANIFEST.deferred.length, 40);
  assert.equal(new Set(all).size, 48);
  assert.equal(all.length, 48);
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.memory_review, 'memory-extra');
  assert.equal(TOOL_LOADER_GROUPS.find((g) => g.id === 'memory-extra').tools.length, 6);
  assert.ok(TOOL_LOADER_MANIFEST.deferred.includes('memory_review'));
  assert.ok(!TOOL_LOADER_MANIFEST.deferred.includes('roost_task'));
  for (const n of TOOL_LOADER_ALWAYS) assert.ok(!TOOL_LOADER_MANIFEST.deferred.includes(n));
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.qq_group_info, 'group');
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.gallery_edit, 'sticker-gallery');
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.subscription_cancel, 'subscribe');
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.qq_search, 'qq-extra');
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.lookup_meme, 'memory-extra');
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.autotelic_note, 'autotelic');
  assert.equal(TOOL_LOADER_MANIFEST.groupOf.qq_send, undefined);
  // 每组都有短标题与一句摘要，且不是空壳
  for (const g of TOOL_LOADER_GROUPS) {
    assert.ok(g.title && g.summary && Array.isArray(g.tools) && g.tools.length > 0);
    for (const t of g.tools) assert.ok(TOOL_LOADER_ALWAYS.includes(t) === false);
  }
});

test('M2 manifest 可重建且常量一致（buildToolLoaderManifest 独立副本）', () => {
  const m = buildToolLoaderManifest();
  assert.equal(m.groups.length, 8);
  assert.deepEqual(m.groupIds, TOOL_LOADER_GROUPS.map((g) => g.id));
  m.groups[0].tools.push('x');
  assert.ok(!TOOL_LOADER_MANIFEST.groups[0].tools.includes('x'), '返回副本，不许污染常量');
});

test('M3 目录摘要：列出各组短名与一句摘要，不含完整工具定义/参数 schema', () => {
  const text = buildCatalogText();
  for (const g of TOOL_LOADER_GROUPS) {
    assert.ok(text.includes(g.id), `缺组名 ${g.id}`);
    assert.ok(text.includes(g.summary), `缺摘要 ${g.id}`);
  }
  assert.ok(!text.includes('"parameters"') && !text.includes('inputSchema'));
  assert.ok(!text.includes('def-qq_group_info'), '不能把完整定义塞进目录');
  assert.ok(!/type:\s*['"]object['"]/.test(text));
  assert.ok(text.length < 1500, '目录必须是短摘要（不是全量定义）');
});

test('M4 load_tools 定义：名字固定、groups 必填且只认已登记组名', () => {
  const def = buildLoadToolDef({ onLoad: async () => ({ ok: true }) });
  assert.equal(def.name, LOAD_TOOL_NAME);
  assert.equal(def.name, 'load_tools');
  assert.match(def.description, /load_tools/);
  assert.match(def.description, /group/);
  assert.equal(def.parameters.groups.required, true);
  assert.equal(def.parameters.groups.type, 'array');
  assert.deepEqual(def.parameters.groups.items.enum, TOOL_LOADER_GROUPS.map((g) => g.id));
});

test('M5 load_tools 参数校验：非数组/空/未知组/重复超限全部拒绝且不注册任何工具', async () => {
  const { loader } = freshLoader();
  const reg = fakeRegistry();
  // 校验器本身：未知组 / 非数组 / 超过 maxGroups 都必须拒绝
  assert.equal(validateLoaderGroups(['group', 'autotelic', 'subscribe', 'qq-extra'], TOOL_LOADER_MANIFEST, 3).ok, false);
  assert.equal(validateLoaderGroups(['unknown'], TOOL_LOADER_MANIFEST, 3).ok, false);
  assert.equal(validateLoaderGroups([], TOOL_LOADER_MANIFEST, 3).ok, false);
  assert.deepEqual(validateLoaderGroups(['group', 'group'], TOOL_LOADER_MANIFEST, 3), { ok: true, groups: ['group'] });
  const def = loader.buildLoadToolDef();
  for (const bad of [undefined, null, 'group', [], ['nope'], ['group', 'nope'], ['group', 1], [null]]) {
    const r = await def.execute({ groups: bad }, { tools: reg.ctx });
    assert.equal(r.ok, false, `应拒: ${JSON.stringify(bad)}`);
    assert.ok(r.message, '拒绝必须给人话');
  }
  assert.equal(reg.registered.length, 0);

  const r2 = await def.execute({ groups: ['group', 'autotelic', 'subscribe', 'qq-extra'] }, { tools: reg.ctx });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /3/);
  assert.equal(reg.registered.length, 0);
});

test('M6 load_tools 成功：去重、按组注册、提示下一步；返回文案含已加载数量', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('room-1', 'owner-1');
  const reg = fakeRegistry();
  const def = loader.buildLoadToolDef();
  const r = await def.execute({ groups: ['group', 'group'] }, { tools: reg.ctx });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.count, 8);
  assert.match(r.message, /已加载 8 个，下一步按工具定义调用/);
  assert.equal(reg.registered.length, 8);
  assert.deepEqual(reg.registered.map((t) => t.name).sort(), [...TOOL_LOADER_GROUPS[0].tools].sort());
  assert.equal(loader.isLoaded('room-1', 'owner-1', 'group'), true);
});

test('M7 展开状态按 3 轮过期：加载后第 1/2/3 轮仍有效，第 4 次新消息起失效', () => {
  const st = createExpansionState({ maxGroups: 3, ttlTurns: 3, ttlMinutes: 5 });
  const t0 = NOW0;
  assert.equal(bumpTurn(st, 'r', 'u', { now: t0 }), 1);
  const m = markLoaded(st, { room: 'r', user: 'u', groups: ['group'], now: t0 });
  assert.equal(m.ok, true);
  assert.equal(isLoaded(st, { room: 'r', user: 'u', group: 'group', now: t0 }), true);
  for (let i = 2; i <= 4; i++) {
    assert.equal(bumpTurn(st, 'r', 'u', { now: t0 + i }), i);
    assert.equal(
      isLoaded(st, { room: 'r', user: 'u', group: 'group', now: t0 + i }),
      true,
      `第 ${i} 轮（差 ${i - 1}）应仍有效`,
    );
  }
  bumpTurn(st, 'r', 'u', { now: t0 + 5 }); // turn 5，差 4 > 3
  assert.equal(isLoaded(st, { room: 'r', user: 'u', group: 'group', now: t0 + 5 }), false);
});

test('M8 展开状态按 5 分钟过期（注入 now），pruneExpired 清掉且不误伤其他发言人', () => {
  const st = createExpansionState({ maxGroups: 3, ttlTurns: 3, ttlMinutes: 5 });
  bumpTurn(st, 'r', 'u', { now: NOW0 });
  bumpTurn(st, 'r', 'v', { now: NOW0 });
  markLoaded(st, { room: 'r', user: 'u', groups: ['subscribe'], now: NOW0 });
  markLoaded(st, { room: 'r', user: 'v', groups: ['autotelic'], now: NOW0 + 2 * 60_000 });
  assert.equal(pruneExpired(st, { now: NOW0 + 5 * 60_000 - 1 }), 0);
  assert.equal(isLoaded(st, { room: 'r', user: 'u', group: 'subscribe', now: NOW0 + 5 * 60_000 - 1 }), true);
  assert.equal(pruneExpired(st, { now: NOW0 + 5 * 60_000 }), 1);
  assert.equal(isLoaded(st, { room: 'r', user: 'u', group: 'subscribe', now: NOW0 + 5 * 60_000 }), false);
  assert.equal(isLoaded(st, { room: 'r', user: 'v', group: 'autotelic', now: NOW0 + 5 * 60_000 }), true);
});

test('M9 展开状态按 会话+发言人 隔离，且最多 3 组', () => {
  const st = createExpansionState({ maxGroups: 3, ttlTurns: 3, ttlMinutes: 5 });
  bumpTurn(st, 'r1', 'u1', { now: NOW0 });
  bumpTurn(st, 'r2', 'u1', { now: NOW0 });
  bumpTurn(st, 'r1', 'u2', { now: NOW0 });
  assert.equal(markLoaded(st, { room: 'r1', user: 'u1', groups: ['group', 'autotelic'], now: NOW0 }).ok, true);
  assert.equal(isLoaded(st, { room: 'r1', user: 'u1', group: 'group', now: NOW0 }), true);
  assert.equal(isLoaded(st, { room: 'r2', user: 'u1', group: 'group', now: NOW0 }), false);
  assert.equal(isLoaded(st, { room: 'r1', user: 'u2', group: 'group', now: NOW0 }), false);
  assert.equal(markLoaded(st, { room: 'r1', user: 'u1', groups: ['subscribe'], now: NOW0 }).ok, true);
  assert.equal(markLoaded(st, { room: 'r1', user: 'u1', groups: ['qq-extra'], now: NOW0 }).ok, false);
  assert.deepEqual(loadedGroups(st, { room: 'r1', user: 'u1', now: NOW0 }).sort(), ['autotelic', 'group', 'subscribe']);
  // 已有组重复标记不占额度；新组与旧组并集超限仍拒
  assert.equal(markLoaded(st, { room: 'r1', user: 'u1', groups: ['group'], now: NOW0 }).ok, true);
  assert.equal(markLoaded(st, { room: 'r1', user: 'u1', groups: ['group', 'memory-extra'], now: NOW0 }).ok, false);
});

test('M10 loadGroups 幂等 + disposer 清理：重复调用不重复注册，dispose 全部收回且可重入', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('r', 'u');
  const reg = fakeRegistry();
  const first = await loader.loadGroups({ groups: ['subscribe'], ctx: reg.ctx });
  assert.equal(first.ok, true);
  assert.equal(reg.registered.length, 3);
  const second = await loader.loadGroups({ groups: ['subscribe'], ctx: reg.ctx });
  assert.equal(second.ok, true);
  assert.equal(second.count, 0);
  assert.equal(reg.registered.length, 3, '已加载组不得重复注册');
  assert.match(second.message, /已加载 0 个，下一步按工具定义调用/);
  loader.dispose();
  assert.deepEqual([...reg.disposed].sort(), [...TOOL_LOADER_GROUPS[3].tools].sort());
  loader.dispose();
  assert.equal(reg.disposed.length, 3, 'dispose 幂等');
});

test('M11 loadGroups 未知组与超 maxGroups 拒绝，不调用重注册', async () => {
  const { loader } = freshLoader({ maxGroups: 1 });
  loader.bumpTurn('r', 'u');
  const reg = fakeRegistry();
  const unknown = await loader.loadGroups({ groups: ['nope'], ctx: reg.ctx });
  assert.equal(unknown.ok, false);
  assert.match(unknown.message, /未知/);
  const ok = await loader.loadGroups({ groups: ['group'], ctx: reg.ctx });
  assert.equal(ok.ok, true);
  const over = await loader.loadGroups({ groups: ['subscribe'], ctx: reg.ctx });
  assert.equal(over.ok, false);
  assert.match(over.message, /最多/);
  assert.equal(reg.registered.length, 8);
});

test('M12 loadGroups 权限复核：noTools 轮 / 群友 chat 档拒绝加载任何 deferred 组', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('r', 'u');
  const reg = fakeRegistry();
  const noTools = await loader.loadGroups({
    groups: ['group'],
    ctx: reg.ctx,
    policy: { bucket: 'owner', noTools: true },
  });
  assert.equal(noTools.ok, false);
  assert.match(noTools.message, /权限/);
  assert.equal(reg.registered.length, 0);

  const member = await loader.loadGroups({
    groups: ['memory-extra'],
    ctx: reg.ctx,
    policy: { bucket: 'member', mode: 'chat', chatId: 'g1' },
  });
  assert.equal(member.ok, false);
  assert.equal(reg.registered.length, 0);
  assert.equal(loader.isLoaded('r', 'u', 'memory-extra'), false);
});

test('M13 loadGroups 权限复核：人格 tools 收窄只注册允许的子集，零允许整组拒绝', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('r', 'u');
  const reg = fakeRegistry();
  const part = await loader.loadGroups({
    groups: ['memory-extra'],
    ctx: reg.ctx,
    policy: { bucket: 'owner', mode: 'all', personaTools: ['lookup_meme', 'memory_*'] },
  });
  assert.equal(part.ok, true);
  assert.deepEqual(reg.registered.map((t) => t.name), ['lookup_meme']);
  const none = await loader.loadGroups({
    groups: ['group'],
    ctx: reg.ctx,
    policy: { bucket: 'owner', mode: 'all', personaTools: ['qq_send'] },
  });
  assert.equal(none.ok, false);
  assert.equal(reg.registered.length, 1);
});

test('M14 loaderPolicyFor：owner 全允许、forceDeny 通配收窄、personaTools 空数组全禁、能力策略档位生效', () => {
  const owner = loaderPolicyFor({ bucket: 'owner', mode: 'all' });
  assert.equal(owner.ok, true);
  assert.equal(owner.allowed.length, 40);
  assert.ok(owner.allowed.includes('qq_group_info'));

  const forced = loaderPolicyFor({ bucket: 'owner', mode: 'all', forceDeny: ['qq_*'] });
  assert.ok(!forced.allowed.some((n) => n.startsWith('qq_')));
  assert.ok(forced.allowed.includes('lookup_meme'));

  const personaEmpty = loaderPolicyFor({ bucket: 'owner', mode: 'all', personaTools: [] });
  assert.equal(personaEmpty.allowed.length, 0);

  const noTools = loaderPolicyFor({ bucket: 'owner', noTools: true });
  assert.equal(noTools.allowed.length, 0);

  // 能力策略启用：member 默认 allow 只有 memory_search（不在 deferred 内）
  const store = {
    defaults: {
      owner: { allow: ['*'] },
      admin: { allow: [] },
      manager: { allow: [] },
      helper: { allow: [] },
      member: { allow: ['memory_search'] },
    },
  };
  const capMember = loaderPolicyFor({ bucket: 'member', mode: 'all', store });
  // normalizeStore 会用默认档位补全：member 默认 allow 含四个 deferred 名
  assert.deepEqual([...capMember.allowed].sort(), ['qq_group_info', 'qq_search', 'qq_who', 'sticker_pick']);
  assert.ok(!capMember.allowed.includes('gallery_edit'));
  const capOwner = loaderPolicyFor({ bucket: 'owner', mode: 'all', store });
  assert.ok(capOwner.allowed.includes('qq_group_info'));
  const capOwnerForce = loaderPolicyFor({ bucket: 'owner', mode: 'all', store, forceDeny: ['gallery_*'] });
  assert.ok(!capOwnerForce.allowed.some((n) => n.startsWith('gallery_')));
});

test('M15 loadGroups 走能力策略 store 复核：owner 放行、member 拒绝', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('r', 'u');
  const reg = fakeRegistry();
  const store = {
    defaults: {
      owner: { allow: ['*'] },
      admin: { allow: [] }, manager: { allow: [] }, helper: { allow: [] },
      member: { allow: ['memory_search'] },
    },
  };
  const denied = await loader.loadGroups({
    groups: ['autotelic'], ctx: reg.ctx,
    policy: { bucket: 'member', mode: 'all', store },
  });
  assert.equal(denied.ok, false);
  const ok = await loader.loadGroups({
    groups: ['autotelic'], ctx: reg.ctx,
    policy: { bucket: 'owner', mode: 'all', store },
  });
  assert.equal(ok.ok, true);
  assert.equal(reg.registered.length, 6);
});

test('M16 默认配置与实例默认值：enabled 默认 false、3 组/3 轮/5 分钟', () => {
  assert.deepEqual(TOOL_LOADER_DEFAULTS, { enabled: false, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5 });
  const loader = createToolLoader();
  assert.equal(loader.enabled, false);
  assert.equal(loader.maxGroups, 3);
  assert.equal(loader.ttlTurns, 3);
  assert.equal(loader.ttlMinutes, 5);
  assert.equal(loader.deferredNames().length, 40);
  assert.equal(loader.isDeferred('qq_send'), false);
  assert.equal(loader.isDeferred('qq_group_info'), true);
  assert.equal(loader.isDeferred('memory_review'), true);
  assert.equal(loader.isDeferred('roost_task'), false);
  assert.equal(loader.isDeferred('read'), false, 'DSH 预设工具不归我方折叠');
  assert.equal(loader.isDeferred('mcp__x__y'), false, 'MCP 扩展工具不折叠');
});

test('M17 注册失败回滚：中途 register 抛错时已注册的收回、状态不记已加载', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('r', 'u');
  const disposed = [];
  let n = 0;
  const ctx = {
    register(tool) {
      n++;
      if (n === 2) throw new Error('boom');
      return () => { disposed.push(tool.name); };
    },
  };
  const r = await loader.loadGroups({ groups: ['subscribe'], ctx });
  assert.equal(r.ok, false);
  assert.match(r.message, /boom/);
  assert.equal(disposed.length, 1);
  assert.equal(loader.isLoaded('r', 'u', 'subscribe'), false);
});

test('M18 stash 缺失（未由宿主暂存的定义）明确失败而不是静默少加载', async () => {
  const { loader } = freshLoader();
  loader.bumpTurn('r', 'u');
  const reg = fakeRegistry();
  // 新建一个不带 stash 的 loader 独立测
  const bare = createToolLoader({ now: () => NOW0 });
  bare.bumpTurn('r', 'u');
  const r = await bare.loadGroups({ groups: ['subscribe'], ctx: reg.ctx });
  assert.equal(r.ok, false);
  assert.match(r.message, /暂存|未找到|不可用/);
  assert.equal(reg.registered.length, 0);
  assert.equal(loader.deferredNames().length, 40);
});
