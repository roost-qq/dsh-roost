// 167 · 工具定义折叠 B1 宿主/配置/权限协同（源码切片 + 纯函数行为）
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULTS, loadConfig, saveConfig, normalizeChatToolLoader } from '../src/config.js';
import {
  planDenyTools, planGuestTools, planNoToolsDeny, planPersonaTools,
} from '../src/permissions.js';
import { resolvePolicy } from '../src/capabilities.js';
import { TOOL_LOADER_MANIFEST } from '../src/tool-loader.js';

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

test('H1 配置默认关：chat.toolLoader = {enabled:false,maxGroups:3,ttlTurns:3,ttlMinutes:5}', () => {
  assert.deepEqual(DEFAULTS.chat.toolLoader, {
    enabled: false, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5,
  });
  assert.equal(DEFAULTS.chat.toolLoader.enabled, false);
});

test('H2 normalizeChatToolLoader：字符串布尔、clamp 1..8 / 1..20 / 1..120、非法回落', () => {
  assert.deepEqual(normalizeChatToolLoader(undefined), {
    enabled: false, maxGroups: 3, ttlTurns: 3, ttlMinutes: 5,
  });
  assert.deepEqual(normalizeChatToolLoader({ enabled: 'true', maxGroups: 99, ttlTurns: 0, ttlMinutes: 999 }), {
    enabled: true, maxGroups: 8, ttlTurns: 1, ttlMinutes: 120,
  });
  assert.deepEqual(normalizeChatToolLoader({ enabled: 'false', maxGroups: -3, ttlTurns: 2.6, ttlMinutes: 'abc' }), {
    enabled: false, maxGroups: 1, ttlTurns: 3, ttlMinutes: 5,
  });
  assert.equal(normalizeChatToolLoader({ enabled: 'yes' }).enabled, false, '认不出按默认关（fail-closed）');
  assert.equal(normalizeChatToolLoader({ enabled: 1 }).enabled, false);
  const src = stripComments(readTs('config.ts'));
  const calls = src.match(/normalizeChatToolLoader\(/g) || [];
  assert.ok(calls.length >= 3, `loadConfig/saveConfig 两挂点 + 导出处（实际 ${calls.length}）`);
});

test('H3 loadConfig / saveConfig 真实走归一化且落盘合法', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-167-cfg-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      chat: { toolLoader: { enabled: 'true', maxGroups: 50, ttlTurns: 'x', ttlMinutes: 0 } },
    }), 'utf8');
    const c = loadConfig();
    assert.equal(c.chat.toolLoader.enabled, true);
    assert.equal(c.chat.toolLoader.maxGroups, 8);
    assert.equal(c.chat.toolLoader.ttlTurns, 3);
    assert.equal(c.chat.toolLoader.ttlMinutes, 1);
    const saved = saveConfig({ chat: { toolLoader: { enabled: false, maxGroups: 0, ttlTurns: 99, ttlMinutes: 7 } } });
    assert.deepEqual(saved.chat.toolLoader, { enabled: false, maxGroups: 1, ttlTurns: 20, ttlMinutes: 7 });
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(disk.chat.toolLoader, { enabled: false, maxGroups: 1, ttlTurns: 20, ttlMinutes: 7 });
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('H4 host.ts 装配：默认关不建 loader（逐字节老路），开启才建 + deferring registry + load_tools + dispose', () => {
  const src = stripComments(readTs('host.ts'));
  assert.match(src, /from\s+['"]\.\/tool-loader\.js['"]/, '必须导入 tool-loader');
  assert.match(src, /enabled\s*===\s*true/, '必须以严格 === true 判开启（默认关）');
  const createIdx = src.indexOf('createToolLoader(');
  assert.ok(createIdx > 0, '必须调用 createToolLoader');
  const around = src.slice(Math.max(0, createIdx - 700), createIdx + 500);
  assert.match(around, /enabled\s*===\s*true/, 'createToolLoader 必须在 enabled===true 分支内');
  assert.match(around, /toolLoader\s*=\s*null|let\s+toolLoader/, '默认无 loader');
  // 五个工具注册入口走 regAgent（默认 = agent 本体）
  assert.match(src, /const\s+regAgent\s*=\s*toolLoader\s*\?\s*\w+\(\s*agent\s*,\s*toolLoader\s*\)\s*:\s*agent/, '默认关 regAgent === agent');
  for (const fn of ['registerMemoryTools', 'registerQqTools', 'registerStickerTools', 'registerGalleryTools', 'registerSubscriptionTools']) {
    const i = src.indexOf(fn + '({');
    assert.ok(i > 0, `找不到 ${fn}(`);
    const seg = src.slice(i, i + 260);
    assert.match(seg, /agent:\s*regAgent/, `${fn} 必须传 regAgent（默认关即原 agent）`);
  }
  assert.match(src, /load_tools|buildLoadToolDef/, '必须注册 load_tools');
  assert.match(src, /loader\.dispose\(|toolLoader\.dispose\(|\.dispose\(\)/, 'mount 清理必须 dispose loader');
  assert.match(src, /bumpTurn\(/, '轮次钩子必须调用 bumpTurn');
  assert.match(src, /deferredNames\(|preknown/i, '策略必须能拿到 deferred 预知名集合');
});

test('H5 permissions/capabilities 预知名集合：传入才把未注册 deferred 纳入，未传行为不变', () => {
  const deferred = TOOL_LOADER_MANIFEST.deferred;
  const fake = {
    schemas: () => [{ name: 'qq_send' }, { name: 'memory_search' }, { name: 'qq_close' }, { name: 'read' }],
  };
  // 未传：与原行为一致
  assert.equal(planDenyTools(fake, ['qq_group_info']).ok, false);
  const baseGuest = planGuestTools(fake).deny.slice().sort();
  assert.deepEqual(baseGuest, ['read']);
  const baseNo = planNoToolsDeny(fake).deny.slice().sort();
  assert.deepEqual(baseNo, ['memory_search', 'read']);

  // 传入 extraNames：未知但已登记在 manifest 的名字被纳入
  assert.equal(planDenyTools(fake, ['qq_group_info'], ['qq_group_info']).ok, true);
  const guest = planGuestTools(fake, undefined, deferred);
  assert.equal(guest.ok, true);
  assert.ok(guest.deny.includes('qq_group_info'));
  assert.ok(guest.deny.includes('gallery_edit'));
  assert.ok(!guest.deny.includes('qq_send'), '白名单内仍保留');
  const noTools = planNoToolsDeny(fake, deferred);
  assert.ok(noTools.deny.includes('qq_group_info'));

  const persona = planPersonaTools(fake, ['memory_search'], null, deferred);
  assert.equal(persona.ok, true);
  assert.ok(persona.deny.includes('qq_group_info'));
  assert.ok(persona.deny.includes('read'));
  assert.ok(!persona.deny.includes('memory_search'), '人格允许的名字保留');

  const store = {
    defaults: {
      owner: { allow: ['*'] }, admin: { allow: [] }, manager: { allow: [] }, helper: { allow: [] },
      member: { allow: ['memory_search'] },
    },
  };
  const base = resolvePolicy({ pool: ['qq_send', 'memory_search'], bucket: 'owner', store });
  assert.ok(!base.deny.includes('qq_group_info'));
  const withExtra = resolvePolicy({
    pool: ['qq_send', 'memory_search'], bucket: 'owner', store, extraNames: deferred,
  });
  assert.equal(withExtra.ok, true);
  assert.ok(withExtra.allow.includes('qq_group_info'), 'owner * 应放行预知的 deferred 名字');
  const member = resolvePolicy({
    pool: ['qq_send', 'memory_search'], bucket: 'member', store, extraNames: deferred,
  });
  assert.ok(member.deny.includes('gallery_edit'), 'member 默认 deny 必须覆盖 deferred');
  assert.ok(member.deny.includes('qq_mute'));
  assert.ok(member.allow.includes('qq_group_info'), 'member 默认白名单里的 deferred 名允许');
});
