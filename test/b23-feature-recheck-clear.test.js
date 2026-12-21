/**
 * 批23 · 235（231 B-01 + B-02）：功能开关复核接线 + 清数据白名单补漏。
 *
 * 覆盖：
 *   · A 源码契约：`features.patch` 的 `p.config` 分支在 `patchConfig` 之后、
 *     `send(200)` 之前调 `recheckAfterConfigChange('feature:' + id)`；
 *     `recheckAfterConfigChange` 本体未改；`p.store` 分支仍走 `capStore.patch`。
 *   · A 行为：`patchForFeature` 写回配置后 `delegationRuntime.recheck` 能中断
 *     在跑任务（`subagent_disabled` / `tools_disabled`）；`qqTools` 口径保持。
 *   · B：`DSH_CLEAR_NAMES` 补 `review-log.json` / `autotelic-state.json` /
 *     `autotelic-ledger.jsonl` / `waiting-observations.json`，计划与备份目标正确，
 *     间接落盘名护栏已扩展到 `*_FILE` 常量声明值与 `review-log.json`。
 *
 * 跑法：node --test test/b23-feature-recheck-clear.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDelegationStore } from '../src/delegation-store.js';
import { createDelegationRuntime } from '../src/delegation-runtime.js';
import { ABORTED } from '../src/subagent-bridge.js';
import { patchForFeature } from '../src/features.js';
import { clearDataPlan, DSH_CLEAR_NAMES, DSH_KEEP_NAMES } from '../src/support-reset.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const HOST_TS = fs.readFileSync(join(ROOT, 'ts-src', 'host.ts'), 'utf8');
const B19_SRC = fs.readFileSync(join(HERE, 'b19-support-reset-clear.test.js'), 'utf8');

const NEW_CLEAR_NAMES = [
  'review-log.json',
  'autotelic-state.json',
  'autotelic-ledger.jsonl',
  'waiting-observations.json',
];

/** 与 b19 测试同口径的显式豁免表（只用于归类检查；不改 product 代码） */
const EXEMPT = new Set([
  'activate-error.log', 'autotelic-env.json', 'ext-pins.json', 'memory-review.lock',
  'media-cache', 'modules', 'ports.json',
  'rewrite-backups', 'roost', 'scripts', 'tts-edge', 'tts-models', 'tts-runtime', 'workspace',
]);

/** 去掉块注释与行注释，避免契约断言被注释里的字样骗过 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');
}

function between(src, a, b, label = '') {
  const at = src.indexOf(a);
  assert.ok(at >= 0, `${label}找不到起始锚点：${a}`);
  const end = src.indexOf(b, at + a.length);
  assert.ok(end > at, `${label}找不到结束锚点：${b}`);
  return src.slice(at, end);
}

/* ------------------------------------------------------------------ */
/* A · 功能开关写配置触发复核（B-01）                                   */
/* ------------------------------------------------------------------ */

test('A1 源码契约：features.patch 的 p.config 分支在 patchConfig 后调 recheckAfterConfigChange(\'feature:\' + id)，且在 send(200) 前', () => {
  const block = stripComments(between(HOST_TS, "case 'features.patch':", "case 'retention.apply':", 'features.patch'));
  const m = block.match(/if\s*\(\s*p\.config\s*\)\s*\{([\s\S]*?)\}/);
  assert.ok(m, '找不到 p.config 分支');
  const branch = m[1];
  const patchAt = branch.search(/patchConfig\(\s*p\.config\s*\)/);
  const recheckAt = branch.search(/recheckAfterConfigChange\(\s*'feature:'\s*\+\s*id\s*\)/);
  assert.ok(patchAt >= 0, 'p.config 分支应调用 patchConfig(p.config)');
  assert.ok(recheckAt > patchAt, 'recheckAfterConfigChange 必须在 patchConfig 之后');

  const absRecheck = block.search(/recheckAfterConfigChange\(\s*'feature:'\s*\+\s*id\s*\)/);
  const absSend = block.search(/return\s+send\(\s*res\s*,\s*200/);
  assert.ok(absRecheck >= 0 && absSend > absRecheck, 'recheck 必须在 send(200) 之前');
});

test('A2 源码契约：recheckAfterConfigChange 本体未改（两个 try/catch、不新建实例）；p.store 分支仍走 capStore.patch 且不重复调复核', () => {
  const helper = between(HOST_TS, 'function recheckAfterConfigChange(', 'function applyConfigBody', 'recheckAfterConfigChange');
  assert.match(helper, /delegationRuntime\.recheck\(source\)/);
  assert.match(helper, /bgRunner\.recheck\(source\)/);
  assert.equal((helper.match(/try\s*\{/g) || []).length, 2, '两段各自 try/catch');
  assert.equal((helper.match(/catch/g) || []).length, 2, '两段各自 catch，不抛错');
  assert.equal(/createDelegationRuntime|createBgRunner/.test(helper), false, '不新建实例');

  const block = stripComments(between(HOST_TS, "case 'features.patch':", "case 'retention.apply':", 'features.patch'));
  const storeAt = block.search(/else\s+if\s*\(\s*p\.store\s*\)/);
  const sendAt = block.search(/return\s+send\(\s*res\s*,\s*200/);
  assert.ok(storeAt >= 0 && sendAt > storeAt, '找不到 p.store 分支');
  const storeBranch = block.slice(storeAt, sendAt);
  assert.match(storeBranch, /capStore\.patch\(/, 'p.store 分支仍走 capStore.patch');
  assert.equal(/recheckAfterConfigChange/.test(storeBranch), false, 'p.store 不额外调复核（不涉及撤权判据，见报告）');
});

/* ---- 行为 harness（复用 215 auth-recheck-revoke 的 delegationRuntime 搭法） ---- */

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function makeClock(start = NOW) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
  };
}

function makeSubagents() {
  const calls = { start: [], interrupt: [] };
  const activations = [];
  const sub = {
    getProvider: (provider) => ({ provider, continuable: true }),
    startActivation(spec) {
      calls.start.push(spec);
      let resolveResult;
      const result = new Promise((res) => { resolveResult = res; });
      const activation = {
        childId: spec.childId,
        id: 'act-' + spec.childId,
        agent: { id: 'sub-agent', steer: async () => {}, cancel: () => {} },
        result,
        dispose: async () => {},
        resolve: resolveResult,
      };
      activations.push(activation);
      return activation;
    },
    interrupt: (child, why) => calls.interrupt.push({ child, why }),
    cancel: () => {},
  };
  return { sub, calls, activations };
}

function cfgOn() {
  return {
    chat: {
      tools: true,
      subagent: {
        enabled: true,
        forceDelegate: false,
        taskTimeoutMin: 30,
        maxActive: 6,
        maxActivePerUser: 2,
        resultMaxChars: 4000,
        maxTaskChars: 8000,
        noticeRetries: 3,
        dedupeWindowSec: 60,
      },
    },
    qqTools: { enabled: true },
  };
}

function freshDir(prefix = 'roost-b23-recheck-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRuntime() {
  const dir = freshDir();
  const file = join(dir, 'delegation', 'tasks.json');
  const clock = makeClock();
  const logs = [];
  const log = {
    info: (m) => logs.push(['info', m].map(String).join(' ')),
    warn: (m) => logs.push(['warn', m].map(String).join(' ')),
    debug: (m) => logs.push(['debug', m].map(String).join(' ')),
  };
  const store = createDelegationStore({
    file,
    scope: { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' },
    log,
    now: clock.now,
  });
  const subgen = makeSubagents();
  const audits = [];
  const cfg = cfgOn();
  const state = { owner: 'owner1', bot: 'bot-1' };
  const runtime = createDelegationRuntime({
    cfg: () => cfg,
    store,
    log,
    now: clock.now,
    wake: async () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: () => subgen.sub,
      parentOf: () => ({ id: 'parent-agent', ctx: {} }),
      workRoot: () => join(dir, 'delegation'),
      filesRoot: () => join(dir, 'delegation', 'files'),
      interruptChild: (child, why) => { subgen.calls.interrupt.push({ child, why }); },
      recordUsage: () => {},
      audit: (e) => audits.push(e),
      ownerOf: () => state.owner,
      botIdOf: () => state.bot,
      getJobs: () => null,
    },
  });
  return {
    dir, clock, log, logs, subgen, runtime, cfg, state, audits,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} },
  };
}

async function startAndRun(rt, over = {}) {
  if (!rt.runtime.loaded) rt.runtime.load();
  const r = rt.runtime.start({
    goal: '整理本周记录并给出结论',
    room: 'room-1',
    sid: 'sid-1',
    user: 'owner1',
    rank: 5,
    bucket: 'owner',
    chatKind: 'c2c',
    sessionKey: 'room-1',
    login: 'owner1',
    botId: 'bot-1',
    platform: 'qq',
    scope: 'host',
    filename: '',
    ...over,
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  await tick();
  const t = rt.runtime.getTask(r.id);
  assert.equal(t.state, 'running', 'start 后应进入 running');
  return { id: r.id };
}

/** 模拟 patchConfig 对内存配置的深合并（不碰磁盘） */
function applyPatch(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
      applyPatch(target[k], v);
    } else target[k] = v;
  }
  return target;
}

test('A3 行为：patchForFeature(\'chatSubagent\', false) 写回配置后 recheck 中断 running 任务（subagent_disabled）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt);
    const p = patchForFeature('chatSubagent', false);
    assert.deepEqual(p.config, { chat: { subagent: { enabled: false } } });
    applyPatch(rt.cfg, p.config);

    const sum = rt.runtime.recheck('feature:chatSubagent');
    assert.equal(sum.checked, 1);
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'subagent_disabled');
    const t = rt.runtime.getTask(id);
    assert.equal(t.state, 'interrupted');
    assert.equal(t.error.code, ABORTED);
    assert.ok(rt.audits.some((x) => x.op === 'task.recheck' && /feature:chatSubagent:subagent_disabled/.test(x.note || '')), '审计带来源 feature:chatSubagent');
  } finally { rt.cleanup(); }
});

test('A4 行为：patchForFeature(\'chatTools\', false) 写回配置后 recheck 中断 host 档任务（tools_disabled）', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { scope: 'host' });
    const p = patchForFeature('chatTools', false);
    assert.deepEqual(p.config, { chat: { tools: false } });
    applyPatch(rt.cfg, p.config);

    const sum = rt.runtime.recheck('feature:chatTools');
    assert.deepEqual(sum.interrupted, [id]);
    assert.equal(sum.reasons[id], 'tools_disabled');
    assert.equal(rt.runtime.getTask(id).state, 'interrupted');
  } finally { rt.cleanup(); }
});

test('A5 行为（保持型/口径）：qqTools 开关 path 是 [qqTools, enabled]，不是 tools_disabled 判据；关它 recheck 不误杀', async () => {
  const rt = makeRuntime();
  try {
    const { id } = await startAndRun(rt, { scope: 'host' });
    const p = patchForFeature('qqTools', false);
    assert.deepEqual(p.config, { qqTools: { enabled: false } });
    applyPatch(rt.cfg, p.config);

    const sum = rt.runtime.recheck('feature:qqTools');
    assert.deepEqual(sum.interrupted, [], 'qqTools.enabled 不参与 checkEligibility');
    assert.equal(rt.runtime.getTask(id).state, 'running');
    /** 真正的 tools_disabled 判据是 cfg.chat.tools === false，由 chatTools 开关驱动 */
    assert.deepEqual(patchForFeature('chatTools', false).config, { chat: { tools: false } });
  } finally { rt.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* B · 清数据白名单补 4 项 + 护栏扩展（B-02）                           */
/* ------------------------------------------------------------------ */

test('B1 DSH_CLEAR_NAMES 含 4 个漏项；无重复；与 KEEP 不交集；不在 EXEMPT', () => {
  for (const name of NEW_CLEAR_NAMES) {
    assert.ok(DSH_CLEAR_NAMES.includes(name), `CLEAR 缺 ${name}`);
    assert.equal(DSH_KEEP_NAMES.includes(name), false, `${name} 不得进 KEEP`);
    assert.equal(EXEMPT.has(name), false, `${name} 不得被豁免`);
  }
  assert.equal(new Set(DSH_CLEAR_NAMES).size, DSH_CLEAR_NAMES.length, 'CLEAR 名单有重复');
  assert.ok(DSH_CLEAR_NAMES.includes('autotelic-ledger.json'), '任务账本 json 仍保留');
  assert.ok(DSH_CLEAR_NAMES.includes('autotelic-ledger.jsonl'), '决策账本 jsonl 也要清');
});

test('B2 clearDataPlan(dsh) 计划包含 4 个漏项，均归 dsh 侧', () => {
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp: 'clear-b23' });
  assert.equal(plan.ok, true);
  const byFrom = new Map(plan.jobs.map((j) => [basename(j.from), j]));
  for (const name of NEW_CLEAR_NAMES) {
    const job = byFrom.get(name);
    assert.ok(job, `计划缺 ${name}`);
    assert.equal(job.side, 'dsh');
    assert.equal(basename(job.to), name);
  }
  assert.equal(plan.jobs.length, DSH_CLEAR_NAMES.length);
});

test('B3 间接落盘名归类：STATE_FILE/WAITING_FILE/LEDGER_FILE 声明值 + review-log.json 均归入 CLEAR/KEEP/EXEMPT', () => {
  const srcDir = join(ROOT, 'ts-src');
  const texts = new Map(
    fs.readdirSync(srcDir).filter((f) => f.endsWith('.ts')).map((f) => [f, fs.readFileSync(path.join(srcDir, f), 'utf8')]),
  );
  const decl = (file, name) => {
    const m = (texts.get(file) || '').match(new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*'([^']+)'`));
    assert.ok(m, `应从 ts-src/${file} 解析出 ${name}`);
    return m[1];
  };
  const indirect = new Set([
    decl('autotelic.ts', 'STATE_FILE'),
    decl('autotelic.ts', 'WAITING_FILE'),
    decl('autotelic-ledger.ts', 'LEDGER_FILE'),
    'review-log.json',
  ]);
  assert.deepEqual([...indirect].sort(), [...NEW_CLEAR_NAMES].sort(), '间接名清单应与 4 个漏项一致');
  assert.match(
    texts.get('review.ts') || '',
    /join\(\s*String\(dirOf\?\.\(\)[^,]*,\s*'review-log\.json'\s*\)/,
    'review-log.json 应仍是 dirOf() 拼接的间接落盘名',
  );
  const unclassified = [];
  for (const name of indirect) {
    const top = name.split('/')[0];
    const ok = DSH_CLEAR_NAMES.includes(name) || DSH_CLEAR_NAMES.includes(top)
      || DSH_KEEP_NAMES.includes(name) || DSH_KEEP_NAMES.includes(top)
      || EXEMPT.has(name) || EXEMPT.has(top);
    if (!ok) unclassified.push(name);
  }
  assert.deepEqual(unclassified, [], `间接落盘名未归类：${unclassified.join(', ')}`);
});

test('B4 护栏失明修复契约：b19 源码护栏已扩到 *_FILE 常量声明值与 review-log.json 间接清单', () => {
  assert.ok(B19_SRC.includes("[A-Z][A-Z0-9_]*_FILE"), 'b19 护栏应解析 const *_FILE 声明');
  assert.ok(B19_SRC.includes('INDIRECT_NAMES'), 'b19 护栏应有间接名清单');
  assert.ok(B19_SRC.includes('review-log.json'), 'b19 护栏应覆盖 review-log.json');
  assert.ok(B19_SRC.includes('ts-src/review.ts'), 'b19 护栏应注明 review-log.json 来源 file:line');
  assert.ok(B19_SRC.includes('ts-src/autotelic.ts'), 'b19 护栏应注明 autotelic 来源 file:line');
});

test('B5 备份目标：4 个漏项计划目标都在 backups/<stamp>/ 下，kept 不含它们', () => {
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp: 'clear-b23b' });
  const byFrom = new Map(plan.jobs.map((j) => [basename(j.from), j]));
  for (const name of NEW_CLEAR_NAMES) {
    const job = byFrom.get(name);
    assert.ok(job, `计划缺 ${name}`);
    assert.ok(job.to.includes(join('backups', 'clear-b23b')), `${name} 目标应在 backups/clear-b23b 下`);
    assert.equal(plan.kept.includes(name), false, `${name} 不应出现在 kept`);
  }
});
