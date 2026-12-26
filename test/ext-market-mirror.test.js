/**
 * 扩展市场索引的**多源取回**：主源优先，失败才并发后备。
 *
 * 守的是国内最常见的那个场景：配了 `github` 源，但 `raw.githubusercontent.com`
 * 「能连上、就是很慢 / 被重置」——而同一份 `index.json` 在 Gitee 镜像上是现成的。
 * 改前只有单源，主源一失败市场就整个打不开。
 *
 * 七条：
 *   T1 主源成功 → **只请求一次**，镜像一次都没被请求（正常路径零变化）
 *   T2 主源抛错 → 用镜像的内容（且镜像同样过验签）
 *   T3 全失败 → 聚合错误，含**每个** URL 与各自原因
 *   T4 `custom` 源 → custom 在前，github / gitee 作为后备
 *   T5 候选去重 → `repo` 为空时 github / gitee 落到同一地址，只留一个
 *   T6 主源内容坏了（缺 `plugins`）→ 与「请求失败」同等对待，换镜像
 *   T7 主源**验签失败** → **不换源**，镜像一次都不被请求（供应链告警不能被换源掩盖）
 *
 * 跑法：node --test test/ext-market-mirror.test.js
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

/**
 * 用命名空间导入而不是具名导入：`indexUrlCandidates` 是本次新增的导出，
 * 基线代码里没有它。具名导入在 ESM→CJS 互操作下会在**加载阶段**就报
 * 「没有这个导出」，整个文件一条都跑不起来——那样连 T1（本来就该绿的
 * 防回归项）都变成红的，修前必红就失去了鉴别力。
 */
import * as extMarket from '../src/ext-market.js';

const { createExtMarket, indexUrlFor, DEFAULT_EXT_INDEX_URL, DEFAULT_EXT_REPO } = extMarket;

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});
function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-market-mirror-'));
  HOMES.push(d);
  return d;
}

/** 一份能过 `pickExtensions` 的索引 */
const indexBody = (id) => JSON.stringify({
  schema: 1,
  repo: DEFAULT_EXT_REPO,
  branch: 'main',
  plugins: [{ id, kind: 'dsh-extension', name: id, path: `plugins/${id}`, sha256: 'a'.repeat(64) }],
});

/**
 * 最小 rig：注入 `fetchText` 假实现，**不起网络**。
 * `plan` 按 URL 决定「返回内容 / 抛错 / 延迟」，并记下请求顺序。
 */
function rig({ plan, marketCfg, verifyIndex } = {}) {
  const calls = [];
  const market = createExtMarket({
    dir: tmpHome(),
    registry: { list: () => [], install: () => ({ ok: true }), isForeign: () => false },
    marketCfg: marketCfg || (() => ({ source: 'github', indexUrl: '' })),
    fetchText: async (url) => {
      calls.push(url);
      const act = (plan || {})[url];
      if (typeof act === 'function') return act(url);
      if (act === undefined) throw new Error(`不该请求这个地址：${url}`);
      return act;
    },
    verifyIndex,
    download: async () => 0,
    log: { info: () => {}, warn: () => {} },
  });
  return { market, calls };
}

/** 主源 / 镜像的实际地址（由 `indexUrlFor` 给出，与 `indexUrlCandidates` 同源，别在测试里手拼） */
const PRIMARY = indexUrlFor({ source: 'github', repo: DEFAULT_EXT_REPO });
const MIRROR = indexUrlFor({ source: 'gitee', repo: DEFAULT_EXT_REPO });
/** 新导出的取用点：基线没有它 → T4/T5 红（这是「修前必红」的一部分） */
const candidatesOf = (cfg) => extMarket.indexUrlCandidates(cfg);

test('T1 主源成功：只请求一次，镜像一次都没被请求', async () => {
  assert.match(PRIMARY, /raw\.githubusercontent\.com/, '主源该是 GitHub raw');
  assert.match(MIRROR, /gitee\.com/, '镜像该是 Gitee');
  const { market, calls } = rig({ plan: { [PRIMARY]: indexBody('from-primary') } });
  const out = await market.list();
  assert.deepEqual(calls, [PRIMARY], '主源正常时不该多打一次镜像（省流量、也避免用到旧镜像）');
  assert.deepEqual(out.rows.map((r) => r.id), ['from-primary']);
});

test('T2 主源失败：自动用镜像，且镜像同样过验签', async () => {
  const verified = [];
  const { market, calls } = rig({
    plan: { [PRIMARY]: () => { throw new Error('连接被重置'); }, [MIRROR]: indexBody('from-mirror') },
    verifyIndex: async ({ url }) => { verified.push(url); return { ok: true }; },
  });
  const out = await market.list();
  assert.deepEqual(calls, [PRIMARY, MIRROR], '先主源、失败后才打镜像');
  assert.deepEqual(out.rows.map((r) => r.id), ['from-mirror']);
  assert.ok(verified.includes(MIRROR), '换源不等于可以不验签：镜像的内容也要验');
});

test('T3 全失败：聚合错误含每个 URL 与各自原因', async () => {
  const { market } = rig({
    plan: {
      [PRIMARY]: () => { throw new Error('连接被重置'); },
      [MIRROR]: () => { throw new Error('HTTP 502'); },
    },
  });
  /**
   * 025 契约变更：`list()` 索引失败不再 throw（宿主会回 500、前端把失败响应当列表覆盖），
   * 改为结构化 `{ok:false, reason:'index_failed', message, rows:[]}`；聚合错误仍在 message 里。
   */
  const out = await market.list();
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'index_failed');
  assert.deepEqual(out.rows, []);
  assert.match(out.message, /市场索引取不回来/);
  assert.ok(out.message.includes(PRIMARY), `错误里要有主源地址：${out.message}`);
  assert.ok(out.message.includes(MIRROR), `错误里要有镜像地址：${out.message}`);
  assert.match(out.message, /连接被重置/);
  assert.match(out.message, /HTTP 502/);
});

test('T4 配 custom 源：custom 在前，github / gitee 作为后备', () => {
  const custom = 'https://mirror.example/ext/index.json';
  const list = candidatesOf({ source: 'custom', indexUrl: custom, repo: DEFAULT_EXT_REPO });
  assert.equal(list[0], custom, '自建源最可信，必须排第一');
  assert.ok(list.some((u) => /raw\.githubusercontent\.com/.test(u)), '自建源失败要能退回 GitHub');
  assert.ok(list.some((u) => /gitee\.com/.test(u)), '自建源失败要能退回 Gitee');
  assert.equal(list.length, 3);

  /** 非 custom 主源时，自建地址排最后 */
  const gh = candidatesOf({ source: 'github', indexUrl: custom, repo: DEFAULT_EXT_REPO });
  assert.match(gh[0], /raw\.githubusercontent\.com/);
  assert.equal(gh[gh.length - 1], custom);
});

test('T5 候选去重：repo 为空时 github / gitee 落到同一地址，只留一个', () => {
  const list = candidatesOf({ source: 'github', repo: '' });
  assert.deepEqual(list, [DEFAULT_EXT_INDEX_URL], '不去重等于把主源再打一遍');
});

test('T6 主源内容坏了（缺 plugins）：与请求失败同等对待，换镜像', async () => {
  const { market, calls } = rig({
    plan: {
      [PRIMARY]: JSON.stringify({ schema: 1, repo: DEFAULT_EXT_REPO }),
      [MIRROR]: indexBody('from-mirror'),
    },
  });
  const out = await market.list();
  assert.deepEqual(calls, [PRIMARY, MIRROR], '坏 JSON / 缺 plugins 也要换源，不能锁死在主源');
  assert.deepEqual(out.rows.map((r) => r.id), ['from-mirror']);
});

/**
 * T7 主源**验签失败** → 不换源，镜像一次都不被请求。
 *
 * 与 T2/T6 的区别是判据的性质：请求失败 / 坏 JSON 是「这个源坏了」，可以换；
 * 验签失败是「这份内容不可信（可能被篡改）」——换个源拿到能验过的内容就把
 * 供应链告警静默盖掉了，主源被篡改这件事对用户完全不可见。所以这条必须
 * 「宁可打不开市场」。
 *
 * 这条不是回归用例，是**安全性质的唯一守门人**：基线代码已经有 `throw e`，
 * 但没有一条用例钉住它，删掉那个 `if` 也没有测试会红。
 */
test('T7 主源验签失败：不换源，镜像一次都没被请求', async () => {
  const verified = [];
  const { market, calls } = rig({
    plan: {
      [PRIMARY]: indexBody('from-primary'),
      // 镜像**不该**被请求：真被请求了，fetchText 会抛「不该请求这个地址」
      [MIRROR]: indexBody('from-mirror'),
    },
    verifyIndex: async ({ url }) => {
      verified.push(url);
      return { ok: false, why: '签名不匹配（内容可能被篡改）' };
    },
  });

  /** 025 契约变更：list 改为结构化失败，但「内容不可信」的 code 与原因必须原样透出 */
  const out = await market.list();
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'index_failed');
  assert.equal(out.code, 'VERIFY_FAILED', `要按「内容不可信」原样上报，实际 code=${out.code}`);
  assert.match(out.message, /索引验签未通过/);
  assert.match(out.message, /签名不匹配/, '验签原因要带给用户，别降级成笼统的「取不回来」');

  assert.deepEqual(calls, [PRIMARY], '验签失败不换源：镜像一次都不许请求');
  assert.deepEqual(verified, [PRIMARY], '只验了主源那一份');
});
