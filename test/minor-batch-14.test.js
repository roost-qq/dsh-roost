// 199 · 批14 小修合集（四项最小改动守门）：
//   A G1-08 pin 残余：install({pin:true})、setPin 失败降级、卸载清 pin、重装不继承、坏文件容错；
//   B 051c：兜底/超时后迟到的 onStart 不再创建 budgetTimer（正常 onStart/超时语义不变）；
//   C 119：面板脚本停用行在 disabled 且 disabledAt>0 时追加本地时间、0/缺失省略；
//   D 手册目录结构 tools.js 补 memory_review + pin/来源边界说明。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import {
  createExtRegistry, createExtSecrets, createClientStore,
} from '../src/ext-registry.js';
import { createExtMarket } from '../src/ext-market.js';
import { hashDir } from '../src/ext-bundle.js';
import * as extPins from '../src/ext-pins.js';
import { createReviewer } from '../src/review.js';

const HOMES = [];
after(() => {
  for (const d of HOMES) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  }
});

function tmpHome(prefix = 'roost-minor14-') {
  const d = fs.mkdtempSync(join(os.tmpdir(), prefix));
  HOMES.push(d);
  return d;
}

function writeTree(root, files) {
  fs.mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    fs.mkdirSync(join(p, '..'), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
  }
}

const manifest = (id) => JSON.stringify({
  api: 1, kind: 'dsh-extension', id, serverName: id,
  name: `扩展${id}`, description: '说明', transport: 'stdio',
  command: 'node', args: ['server.mjs'],
}, null, 2) + '\n';

const filesOf = (id, body) => ({ 'plugin.json': manifest(id), 'server.mjs': `// ${body}\n` });

/** 真 registry + 真 ext-market，仅索引/下载/固定存储打桩（同 ext-market-pin 夹具） */
async function rig({ ids = ['alpha', 'beta'], withSavePins = true } = {}) {
  const dir = tmpHome();
  const registry = createExtRegistry({
    dir, secrets: createExtSecrets({ dir }), clientStore: createClientStore({ dir }),
    log: { warn: () => {}, info: () => {} },
  });
  const entries = [];
  for (const id of ids) {
    const tpl = join(tmpHome(), id);
    writeTree(tpl, filesOf(id, 'old'));
    entries.push({ id, version: '1.0.0', kind: 'dsh-extension', path: `plugins/${id}`, sha256: await hashDir(tpl) });
  }
  const idx = { schema: 1, repo: 'o/r', branch: 'main', plugins: entries };
  const ctl = {
    pins: {}, pinWrites: 0, failPinWrite: false, pinsBroken: false, downloads: [],
  };
  const market = createExtMarket({
    dir, registry,
    capStore: { enabled: () => true, get: () => ({ forceDeny: [] }), patch: () => {} },
    extPatch: { render: (list) => ({ ids: list }) },
    fetchText: async () => JSON.stringify(idx),
    download: async (entry, dest) => {
      ctl.downloads.push(entry.id);
      writeTree(dest, filesOf(entry.id, 'old'));
      return {};
    },
    pins: () => {
      if (ctl.pinsBroken) throw new Error('pins 文件损坏');
      return ctl.pins;
    },
    ...(withSavePins ? {
      savePins: (next) => {
        if (ctl.failPinWrite) throw new Error('磁盘只读');
        ctl.pinWrites += 1;
        ctl.pins = JSON.parse(JSON.stringify(next));
      },
    } : {}),
    log: { info: () => {}, warn: () => {} },
    now: () => 1765940000123,
  });
  return { dir, market, registry, ctl, entries };
}

/* ---------------- A 组：G1-08 pin 残余 ---------------- */

test('A1 deletePin 纯函数：只删指定 id、保留其它扩展、非法/坏表不抛', () => {
  const raw = {
    alpha: { version: '1.0.0', sha256: 'a'.repeat(64), pinnedAt: 123 },
    beta: { version: '2.0.0', sha256: 'b'.repeat(64) },
    bad: { version: '../x' },
  };
  const deletePin = extPins.deletePin;
  const next = deletePin(raw, 'alpha');
  assert.deepEqual(next, { beta: { version: '2.0.0', sha256: 'b'.repeat(64) } },
    '只删 alpha，beta 原样保留，坏项按 normalizePins 口径丢弃');
  assert.ok(raw.alpha, '不修改入参');
  const norm = deletePin(raw, 'ghost');
  assert.deepEqual(norm, {
    alpha: { version: '1.0.0', sha256: 'a'.repeat(64), pinnedAt: 123 },
    beta: { version: '2.0.0', sha256: 'b'.repeat(64) },
  }, '不存在的 id 不删任何键，只做规范化');
  assert.deepEqual(norm, deletePin(raw, 'ghost'), '不存在的 id 幂等');
  assert.deepEqual(deletePin(raw, '../evil'), norm, '非法 id 不删任何键');
  assert.deepEqual(deletePin(null, 'alpha'), {});
  assert.deepEqual(deletePin('garbage', 'alpha'), {});
});

test('A2 install({pin:true}) 成功后固定到刚装版本与 sha256；默认安装不带 pin', async () => {
  const r = await rig();
  const out = await r.market.install('alpha', { pin: true });
  assert.equal(out.ok, true, out.message);
  assert.equal(out.pinned, true, '结果标注已固定');
  assert.equal(out.pin?.version, '1.0.0');
  assert.match(out.pin?.sha256 ?? '', /^[0-9a-f]{64}$/);
  assert.equal(out.pin.sha256, r.entries[0].sha256, 'sha256 必须等于刚装来源哈希');
  assert.match(out.message, /已固定版本 1\.0\.0/, '提示写明已固定版本');
  assert.equal(r.ctl.pins.alpha.version, '1.0.0');
  assert.equal(r.ctl.pins.alpha.sha256, r.entries[0].sha256);
  assert.equal(r.ctl.pinWrites, 1, '只写一次 pin 文件');

  const plain = await r.market.install('beta');
  assert.equal(plain.ok, true, plain.message);
  assert.equal(plain.pinned, undefined, '未带 pin:true 时保持旧返回形状');
  assert.equal(r.market.pins.beta, undefined, '默认安装不自动固定');
});

test('A3 install({pin:true}) setPin 失败降级：安装仍成功，如实标注「已装但未固定」原因', async () => {
  const r1 = await rig();
  r1.ctl.failPinWrite = true;
  const out1 = await r1.market.install('alpha', { pin: true });
  assert.equal(out1.ok, true, '写 pin 失败不能推翻安装');
  assert.equal(out1.pinned, false);
  assert.equal(out1.pinError?.reason, 'pin_write_failed');
  assert.match(out1.message, /已装但未固定/);
  assert.match(out1.message, /磁盘只读/, '原因要带上写盘失败信息');
  assert.equal(r1.market.pins.alpha, undefined, '写盘失败时没有 pin 记录');
  assert.ok(r1.registry.read('alpha'), '扩展本体已装好');

  const r2 = await rig({ withSavePins: false });
  const out2 = await r2.market.install('alpha', { pin: true });
  assert.equal(out2.ok, true, '无落盘器也不能推翻安装');
  assert.equal(out2.pinned, false);
  assert.equal(out2.pinError?.reason, 'pin_unavailable');
  assert.equal(out2.pinUnavailable, true);
  assert.match(out2.message, /已装但未固定/);
  assert.ok(r2.registry.read('alpha'));
});

test('A4 卸载清 pin 孤儿：不影响其它扩展 pin；重装不继承旧 pin（除非 pin:true）', async () => {
  const r = await rig();
  assert.equal((await r.market.install('alpha', { pin: true })).ok, true);
  assert.equal((await r.market.install('beta', { pin: true })).ok, true);
  assert.equal(r.ctl.pins.alpha.version, '1.0.0');
  assert.equal(r.ctl.pins.beta.version, '1.0.0');

  const removed = r.market.remove('alpha');
  assert.equal(removed.ok, true, removed.message);
  assert.equal(r.market.pins.alpha, undefined, '卸载后该 id 的 pin 必须被清掉');
  assert.equal(r.market.pins.beta?.version, '1.0.0', '其它扩展的 pin 不能受影响');

  /** 即使磁盘上还留着旧孤儿记录，重装未带 pin:true 也不继承（清掉回到跟随最新） */
  r.ctl.pins.alpha = { version: '0.9.0', sha256: 'a'.repeat(64) };
  const again = await r.market.install('alpha');
  assert.equal(again.ok, true, again.message);
  assert.equal(r.market.pins.alpha, undefined, '重装默认跟随最新，不继承旧 pin');
  assert.equal(r.market.pins.beta?.version, '1.0.0', 'beta 仍固定');

  const repin = await r.market.install('alpha', { pin: true });
  assert.equal(repin.ok, true, repin.message);
  assert.equal(repin.pinned, true);
  assert.equal(r.market.pins.alpha.version, '1.0.0');
});

test('A5 损坏 pins 文件、写盘失败与脚本卸载路径都容错且清孤儿', async () => {
  const r = await rig();
  await r.market.install('alpha', { pin: true });
  await r.market.install('beta', { pin: true });

  /** 读 pins 抛错（文件损坏）→ 卸载照常成功，不抛 */
  r.ctl.pinsBroken = true;
  const removed = r.market.remove('alpha');
  assert.equal(removed.ok, true, removed.message);
  assert.equal(r.registry.read('alpha'), null, '坏 pins 文件不能阻断卸载');
  r.ctl.pinsBroken = false;

  /** 写 pins 失败 → 卸载仍成功，warning 如实说明固定版本记录没清掉 */
  const r2 = await rig();
  await r2.market.install('alpha', { pin: true });
  r2.ctl.failPinWrite = true;
  const out2 = r2.market.remove('alpha');
  assert.equal(out2.ok, true, out2.message);
  assert.ok(out2.warnings?.some((w) => /固定版本记录清理失败/.test(w)), '写失败要进 warnings');
  assert.equal(r2.registry.read('alpha'), null);

  /** 脚本卸载路径：孤儿 pin 同样删除，其它扩展 pin 保留 */
  const r3 = await rig();
  const scriptDir = join(r3.dir, 'scripts', 'greet');
  writeTree(scriptDir, { '.source.json': JSON.stringify({ id: 'greet', sha256: 'c'.repeat(64), version: '1.0.0' }) });
  r3.ctl.pins = {
    greet: { version: '1.0.0', sha256: 'c'.repeat(64) },
    beta: { version: '1.0.0', sha256: 'b'.repeat(64) },
  };
  const gone = r3.market.remove('greet');
  assert.equal(gone.ok, true, gone.message);
  assert.equal(fs.existsSync(scriptDir), false, '脚本目录已删');
  assert.equal(r3.market.pins.greet, undefined, '脚本孤儿 pin 已清');
  assert.equal(r3.market.pins.beta?.version, '1.0.0', '其它扩展 pin 保留');
});

/* ---------------- B 组：051c 迟到 onStart 清理 ---------------- */

function withFakeTimers(fn) {
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  let seq = 0;
  const timers = new Map();
  globalThis.setTimeout = (cb, ms) => {
    const id = { id: ++seq };
    timers.set(id, { cb, ms: Number(ms), cleared: false });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const t = timers.get(id);
    if (t) t.cleared = true;
  };
  const list = () => [...timers.values()];
  const run = (t) => {
    if (!t || t.cleared) return;
    t.cleared = true;
    t.cb();
  };
  const api = {
    list,
    run,
    active: () => list().filter((t) => !t.cleared).length,
  };
  return Promise.resolve().then(() => fn(api)).finally(() => {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  });
}

test('B1 兜底触发后迟到的 onStart 不再新建 budgetTimer，且晚到拒绝不 unhandled', async () => {
  await withFakeTimers(async (ft) => {
    let seenOpts = null;
    let rejectTurn = null;
    const runTurn = (prompt, opts) => {
      seenOpts = opts;
      return new Promise((_, reject) => { rejectTurn = reject; });
    };
    const r = createReviewer({
      runTurn, cfg: () => ({ mode: 'tone', timeoutMs: 1000 }), waitsForStart: true,
    });
    const unhandled = [];
    const onUnhandled = (e) => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const p = r.review({ text: '这句话要发出去看看吧' });
      await Promise.resolve();
      await Promise.resolve();
      assert.ok(seenOpts, 'runTurn 应已进入');
      assert.equal(ft.active(), 1, '只有兜底定时器在跑');
      assert.equal(ft.list()[0].ms, 2000, '兜底 = timeoutMs * 2');
      ft.run(ft.list()[0]);
      const out = await p;
      assert.equal(out.decision, 'blocked');
      assert.match(out.reason, /timeout/);
      assert.equal(ft.active(), 0, 'finally 后无活跃定时器');

      const count = ft.list().length;
      seenOpts.onStart();
      assert.equal(ft.list().length, count, '迟到的 onStart 不能再创建 budgetTimer');
      assert.equal(ft.active(), 0, '没有遗留活跃句柄');

      rejectTurn(new Error('late reject'));
      await new Promise((res) => setImmediate(res));
      assert.equal(unhandled.length, 0, 'p.catch 要兜住晚到的拒绝');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

test('B2 正常 onStart / 预算超时 / 等待排队语义不变', async () => {
  await withFakeTimers(async (ft) => {
    let seenOpts = null;
    const runTurn = (prompt, opts) => {
      seenOpts = opts;
      opts.onStart();
      return new Promise(() => {});
    };
    const r = createReviewer({
      runTurn, cfg: () => ({ mode: 'tone', timeoutMs: 1000 }), waitsForStart: true,
    });
    const p = r.review({ text: '这条也要发出去看看吧' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ft.active(), 1, 'onStart 后只剩 budgetTimer（兜底已清）');
    const budget = ft.list().find((t) => !t.cleared);
    assert.equal(budget.ms, 1000, '预算从 onStart 起算 timeoutMs');
    ft.run(budget);
    const out = await p;
    assert.equal(out.decision, 'blocked');
    assert.match(out.reason, /timeout/);
    assert.equal(seenOpts.signal.aborted, true, '预算超时要 abort signal');
    assert.equal(ft.active(), 0);

    /** 非 waitsForStart 路径：调用即起算（旧行为不变） */
    let opts2 = null;
    const r2 = createReviewer({
      runTurn: (prompt, opts) => { opts2 = opts; return new Promise(() => {}); },
      cfg: () => ({ mode: 'tone', timeoutMs: 1000 }),
    });
    const p2 = r2.review({ text: '旧路径也要保持原本超时行为' });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(ft.active(), 1, '默认 waitsForStart=false 立即 arm');
    assert.equal(ft.list().find((t) => !t.cleared).ms, 1000);
    ft.run(ft.list().find((t) => !t.cleared));
    const out2 = await p2;
    assert.equal(out2.decision, 'blocked');
    assert.equal(opts2.signal.aborted, true);
    assert.equal(ft.active(), 0);
  });
});

/* ---------------- C 组：119 disabledAt 面板展示 ---------------- */

test('C1 scriptDisabledAtSuffix：disabled 且 disabledAt>0 追加本地时间，0/缺失省略；面板行接线', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    Fragment: 'fragment',
  };
  new Function('window', src)({
    __ModuleLoader__: { load: (cfg) => { mod = cfg.factory((n) => (n === 'react' ? react : {})); } },
  });
  const suffix = mod.scriptDisabledAtSuffix;
  assert.equal(typeof suffix, 'function', '应导出 scriptDisabledAtSuffix');
  const at = 1765940000123;
  const expected = ` · ${new Date(at).toLocaleString('zh-CN')}`;
  assert.equal(suffix({ id: 'alpha', disabled: true }, { alpha: { disabledAt: at } }), expected);
  assert.equal(suffix({ id: 'alpha', disabled: true }, { alpha: { disabledAt: 0 } }), '', 'disabledAt=0 省略');
  assert.equal(suffix({ id: 'alpha', disabled: true }, { alpha: {} }), '', '缺失 disabledAt 省略');
  assert.equal(suffix({ id: 'alpha', disabled: true }, null), '', '无 scriptHealth 不抛');
  assert.equal(suffix({ id: 'alpha', disabled: false }, { alpha: { disabledAt: at } }), '', '未停用不显示时间');
  assert.equal(suffix({ id: 'alpha', disabled: true }, { alpha: { disabledAt: -5 } }), '', '负值省略');
  assert.equal(suffix({ id: 'alpha', disabled: true }, { alpha: { disabledAt: 'bad' } }), '', '非法值省略');

  assert.ok(src.includes('function scriptDisabledAtSuffix(x, scriptHealth)'), '展示逻辑在面板客户端');
  assert.ok(src.includes('const offSuffix = scriptDisabledAtSuffix(x, scriptHealth)'), '脚本行要调用该 helper');
  assert.ok(src.includes('` · 已停用（${x.disabledReason === \'hang\' ? \'卡住\' : \'崩溃\'}）${offSuffix}`'),
    '旧文案行要追加时间后缀');
  assert.ok(src.includes('` · ${b.text}${svc.state === \'disabled\' ? offSuffix : \'\'}`'),
    'serviceState 停用徽章同样追加时间后缀');
});

/* ---------------- D 组：手册 memory_review 条目 ---------------- */

test('D1 手册目录结构 tools.js 补 memory_review，并写明 pin/来源/inprocess 边界', () => {
  const manual = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');
  assert.match(manual, /tools\.js\s+记忆工具（memory_search \/ memory_note \/ memory_review）定义与挂载/,
    '目录结构 tools.js 要列出 memory_review');
  assert.ok(manual.includes('memory_review 工具（仅主人）'), '既有混合式整理章节的 memory_review 说明保留');
  assert.ok(manual.includes('install({ pin: true })'), '手册要写明 install({pin:true}) 行为');
  assert.ok(manual.includes('已装但未固定'), '手册要写明 pin 失败降级文案');
  assert.ok(manual.includes('卸载成功后只删除该扩展在 `ext-pins.json` 里的记录'), '手册要写明卸载清 pin');
  assert.ok(manual.includes('sourceKind: \'git\''), '手册要写明 git 来源边界');
  assert.ok(manual.includes('不会热重载'), '手册要写明 inprocess 子模块不热重载');
});
