/**
 * 015（A1）：扩展必填配置的「可见性」专项。
 *
 * 覆盖两件事，**两件事的边界必须分清**：
 *   1. 面板「已安装」列表的每行多一个 `configStatus`，让「必填没填」看得见
 *      （T1–T7）；
 *   2. 接入判定**一个字节都没动**（P1）。这条是红线保护：将来谁想顺手把
 *      「启动硬拦截」也做了，P1 会立刻红——先读 handoff/015 的 §一。
 *
 * 为什么不做硬拦截（决定与依据见 handoff/015-ext-config-status/task.md §一）：
 * 我方扩展是 MCP 子进程，接入点只在安装/更新后触发一次，**没有独立的「启用」
 * 动作**；老用户机器上很可能存在「必填为空但一直在跑」的扩展，升级后硬拦会
 * 让它们直接起不来。所以这里只加展示，`extEnabledOf` / `render` 一律不碰。
 *
 * 跑法：node --test test/ext-config-status.test.js（需先 npm run build:ts）
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  createExtRegistry, createClientStore, MANIFEST_FILE,
} from '../src/ext-registry.js';
import { createExtConfig } from '../src/ext-config.js';
import { createExtPanel } from '../src/ext-panel.js';
import { createExtPatch } from '../src/ext-patch.js';

/** 统一在文件级 after 里清：夹具函数不必把 test context 一路传下来。 */
const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});
function tmpHome() {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-cfgstatus-'));
  HOMES.push(d);
  return d;
}

const quiet = { warn: () => {}, info: () => {}, error: () => {} };

/**
 * 造一个已安装扩展并拿到面板实例。
 * @param {string} id
 * @param {object|null} configDecl 清单里的 `config` 声明（**对象**：字段名 → 声明，
 *   与 `normalizeConfigSpec` 的口径一致；传 null 表示这份清单没有 config）
 */
function stage(id, configDecl = null) {
  const d = tmpHome();
  const src = join(d, id);
  fs.mkdirSync(src, { recursive: true });
  const m = {
    id, serverName: id, name: `扩展${id}`, description: `${id} 的说明`,
    transport: 'stdio', command: 'node', args: ['server.mjs'],
    sha256: 'b'.repeat(64), size: 128, publishedAt: '2026-11-10',
  };
  if (configDecl) m.config = configDecl;
  fs.writeFileSync(join(src, MANIFEST_FILE), `${JSON.stringify(m, null, 2)}\n`, 'utf8');

  const registry = createExtRegistry({ dir: d });
  const r = registry.install(src, {});
  assert.equal(r.ok, true, r.reason);

  const clientStore = createClientStore({ dir: d });
  /** 与 host.js 的接线一致：面板与「保存」共用同一个 ext-config 实例。 */
  const extCfg = createExtConfig({ dir: d, log: quiet });
  const panel = createExtPanel({ dir: d, registry, clientStore, config: extCfg, cfg: {}, log: quiet });
  return { d, registry, extCfg, panel };
}

/** 取已安装列表里的那一行（`configStatus` 就挂在这里）。 */
function rowOf(panel, id) {
  const rows = panel.usageRows().rows;
  const row = rows.find((x) => x.id === id);
  assert.ok(row, `列表里没有 ${id}`);
  return row;
}

/** 断言 `configStatus` 的形状完整（改前它整块不存在，这里会先红）。 */
function statusOf(row) {
  assert.ok(row.configStatus, '已安装列表的行必须带 configStatus');
  assert.equal(typeof row.configStatus.ok, 'boolean');
  assert.ok(Array.isArray(row.configStatus.missing));
  return row.configStatus;
}

// ---------------------------------------------------------------------------
// T1–T7：列表里的必填完整度
// ---------------------------------------------------------------------------

test('T1 声明了 required 且为空 → ok:false，missing 里是该项的 label', () => {
  const { panel } = stage('needtok', {
    token: { type: 'string', label: '访问令牌', required: true },
  });
  const st = statusOf(rowOf(panel, 'needtok'));
  assert.equal(st.ok, false);
  assert.deepEqual(st.missing, ['访问令牌']);
});

test('T2 必填已填 → ok:true、missing 为空', () => {
  const { panel, registry, extCfg } = stage('filled', {
    token: { type: 'string', label: '访问令牌', required: true },
  });
  const saved = extCfg.save('filled', registry.configSpecOf('filled'), { token: 'abc-123' });
  assert.equal(saved.ok, true, saved.message);
  const st = statusOf(rowOf(panel, 'filled'));
  assert.equal(st.ok, true);
  assert.deepEqual(st.missing, []);
});

test('T3 清单没有 config 声明 → ok:true（不能因为没声明就报缺）', () => {
  const { panel } = stage('nocfg', null);
  const row = rowOf(panel, 'nocfg');
  assert.equal(row.hasConfig, false);
  const st = statusOf(row);
  assert.equal(st.ok, true);
  assert.deepEqual(st.missing, []);
});

test('T4 secret 类必填、密钥已存在 → 不算缺', () => {
  const { panel, registry, extCfg } = stage('secset', {
    apiKey: { type: 'string', label: '接口密钥', required: true, secret: true },
  });
  const spec = registry.configSpecOf('secset');
  const saved = extCfg.save('secset', spec, {}, { apiKey: 'sk-live-1' });
  assert.equal(saved.ok, true, saved.message);
  /** 前提核实：密钥确实落在 secretKeys 里（否则 T4 是空转） */
  assert.deepEqual(extCfg.secretKeys('secset'), ['apiKey']);
  const st = statusOf(rowOf(panel, 'secset'));
  assert.equal(st.ok, true);
  assert.deepEqual(st.missing, []);
});

test('T5 非必填字段为空 → 不算缺（必填已填时整行是干净的）', () => {
  const { panel, registry, extCfg } = stage('optional', {
    token: { type: 'string', label: '访问令牌', required: true },
    nick: { type: 'string', label: '昵称' },
  });
  const saved = extCfg.save('optional', registry.configSpecOf('optional'), { token: 't' });
  assert.equal(saved.ok, true, saved.message);
  const st = statusOf(rowOf(panel, 'optional'));
  assert.equal(st.ok, true);
  assert.deepEqual(st.missing, []);
});

test('T6 格式错误不算「缺必填」（不能把「必须是数字」报成缺项）', () => {
  const { panel, registry, extCfg } = stage('badnum', {
    count: { type: 'number', label: '数量', required: true },
  });
  /**
   * 绕过面板的保存校验直接写盘：模拟「历史遗留的坏值」——值有、但不合法。
   * `ext-config.save` 本身不做校验（校验在 `saveConfig` 那一层），所以写得进去。
   */
  const saved = extCfg.save('badnum', registry.configSpecOf('badnum'), { count: 'abc' });
  assert.equal(saved.ok, true, saved.message);
  const st = statusOf(rowOf(panel, 'badnum'));
  assert.equal(st.ok, true);
  assert.deepEqual(st.missing, []);
});

test('T7 secret 类必填、密钥没配 → 算缺（证明 secretPresent 真的传进去了）', () => {
  const { panel } = stage('secmiss', {
    apiKey: { type: 'string', label: '接口密钥', required: true, secret: true },
  });
  const st = statusOf(rowOf(panel, 'secmiss'));
  assert.equal(st.ok, false);
  assert.deepEqual(st.missing, ['接口密钥']);
});

// ---------------------------------------------------------------------------
// P1：接入零变化
// ---------------------------------------------------------------------------

/**
 * 改前（基线 `a5b4ac9`）用同一份参数抓下来的受管块原文。
 *
 * 参数全部固定：`dir` / `roostDir` / `apiUrl` 都是写死的假路径，`profileDir`
 * 只用来判「文件在不在」且不写盘，所以这段输出**与机器无关、可逐字节比对**。
 * 任何「顺手改一下接入」的改动都会让这个字符串变化。
 */
const BASELINE_BLOCK = `# >>> dsh-roost managed extensions (do not edit) >>>
- insert:
    - id: mcp-bili
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: bili
        transport: stdio
        command: node
        args: ['D:/x/roost/src/ext-launcher.mjs']
        env:
          ROOST_API_URL: 'http://127.0.0.1:17321/v1'
          ROOST_EXT_ID: 'bili'
          ROOST_LAUNCHER_DIR: 'D:/x/data'
          ROOST_DEPS_DIR: 'D:/x/data/deps'
        failOnStartupError: false
    - id: mcp-douyu
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: douyu
        transport: stdio
        command: node
        args: ['D:/x/roost/src/ext-launcher.mjs']
        env:
          ROOST_API_URL: 'http://127.0.0.1:17321/v1'
          ROOST_EXT_ID: 'douyu'
          ROOST_LAUNCHER_DIR: 'D:/x/data'
          ROOST_DEPS_DIR: 'D:/x/data/deps'
        failOnStartupError: false
# <<< dsh-roost managed extensions <<<`;

/** 改前基线：930 字节 / sha256 见下（同样由基线代码抓取）。 */
const BASELINE_SHA256 = '3bef0e6222ef96ace39769bf9f1a679f54d127209fa814d86928024bfa0e4de5';

test('P1 回归：extPatch.render 的输出与改前逐字节一致（接入零变化）', () => {
  const profileDir = tmpHome();
  const patch = createExtPatch({
    dir: 'D:/x/data',
    profileDir,
    apiUrl: 'http://127.0.0.1:17321/v1',
    roostDir: 'D:/x/roost',
    log: quiet,
  });
  const r = patch.render(['bili', 'douyu']);

  assert.equal(r.block, BASELINE_BLOCK, '受管块内容与改前不一致：动到接入逻辑了');
  assert.equal(Buffer.byteLength(r.block, 'utf8'), 930);
  assert.equal(createHash('sha256').update(r.block, 'utf8').digest('hex'), BASELINE_SHA256);
  assert.deepEqual(r.ids, ['bili', 'douyu']);
  /** 默认不 apply：只渲染，不写盘、不留备份。 */
  assert.equal(r.written, false);
  assert.equal(fs.existsSync(join(profileDir, 'cordis.patch.yml')), false);
});
