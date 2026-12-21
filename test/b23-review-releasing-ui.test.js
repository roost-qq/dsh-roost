/**
 * 批23 · 236（批22/232 U-01、U-03、U-08、U-12）：审核页 releasing 死路与文案。
 *
 * 覆盖：
 *   · U-01：陈旧 releasing（releasingAt 缺失或距今 ≥120000）按钮放开为「重新放行」→ doRelease；
 *           未陈旧仍禁用「放行中…」；30s 定时重渲染且卸载清理；
 *   · U-03：升级横幅与手册 750 失败语义分档（tone/rewrite 单次失败即拦；连续 3 次只是
 *           passthrough 降级阈值；proofread 兜底照发）；
 *   · U-08：DECISION_TONE/HINT 补 quota_exceeded，与后端「额度用完未审直发」一致；
 *   · U-12：手册 legacy 横幅消失条件改为「保存任意一次配置」。
 *
 * 跑法：node --test test/b23-review-releasing-ui.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createReviewLog, createReviewRoutes, createReviewer, RELEASING_STALE_MS as BACKEND_STALE } from '../src/review.js';

const CLIENT_TS = readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');
const CLIENT_JS = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
const MANUAL = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');

/* ---------------- 离线渲染夹具（同 backup-history-ui / client-render） ---------------- */

function makeReact({ runEffects = false } = {}) {
  const hooks = [];
  let i = 0;
  const cleanups = [];
  return {
    cleanups,
    reset() { i = 0; hooks.length = 0; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
        return [hooks[k], (v) => { hooks[k] = typeof v === 'function' ? v(hooks[k]) : v; }];
      },
      useEffect: (fn) => {
        i++;
        if (runEffects) {
          const c = fn();
          if (typeof c === 'function') cleanups.push(c);
        }
      },
      useCallback: (fn) => { i++; return fn; },
      useRef: (v) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

function loadClient(react) {
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_JS)(win);
  return mod;
}

function expand(node, rt) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return node;
  if (Array.isArray(node)) return node.map((n) => expand(n, rt));
  if (typeof node.type === 'function') {
    rt.reset();
    return expand(node.type(node.props || {}), rt);
  }
  return { ...node, props: { ...node.props, children: expand(node.props?.children, rt) } };
}

function textOf(node) {
  if (node == null || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : '';
}

function buttonsOf(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => buttonsOf(n, out)); return out; }
  if (node.type === 'button') {
    out.push({
      label: textOf(node),
      disabled: node.props?.disabled === true,
      title: String(node.props?.title || ''),
      onClick: node.props?.onClick,
    });
  }
  buttonsOf(node.props?.children, out);
  return out;
}

function spansOf(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((n) => spansOf(n, out)); return out; }
  if (node.type === 'span') {
    out.push({ className: String(node.props?.className || ''), title: String(node.props?.title || ''), text: textOf(node) });
  }
  spansOf(node.props?.children, out);
  return out;
}

function renderReview(overrides = {}, reactOpts = {}) {
  const rt = makeReact(reactOpts);
  const mod = loadClient(rt.React);
  const base = {
    config: { review: { enabled: true, mode: 'tone', scopes: {}, onRepeatedFailure: 'block' } },
    saveCfg: async () => ({ ok: true }),
    toast: () => {},
    log: { ok: true, reviewLegacy: false, items: [] },
    reload: async () => {},
    setTab: () => {},
  };
  rt.reset();
  const tree = expand(mod.ReviewTab({ ...base, ...overrides }), rt);
  return { tree, mod, rt };
}

async function withFetchMock(fn) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  try { return await fn(calls); } finally { globalThis.fetch = prev; }
}

const flush = () => new Promise((r) => setImmediate(r));

/* ---------------- U-01：陈旧判定与按钮行为 ---------------- */

test('U-01 纯函数 isReleasingStale：阈值 120000 与后端同值；缺失/非法 releasingAt 按陈旧；边界正确', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  assert.equal(typeof mod.isReleasingStale, 'function', 'client 需导出 isReleasingStale');
  assert.equal(mod.RELEASING_STALE_MS, 120000);
  assert.equal(BACKEND_STALE, 120000, '后端阈值基准');
  const now = 1_800_000_000_000;
  const row = (o) => ({ decision: 'releasing', ...o });
  assert.equal(mod.isReleasingStale(row({}), now), true, '缺 releasingAt → 陈旧');
  assert.equal(mod.isReleasingStale(row({ releasingAt: null }), now), true, 'null → 陈旧');
  assert.equal(mod.isReleasingStale(row({ releasingAt: 'bad' }), now), true, '非法 → 陈旧');
  assert.equal(mod.isReleasingStale(row({ releasingAt: now - 120000 }), now), true, '恰好 120000 → 陈旧');
  assert.equal(mod.isReleasingStale(row({ releasingAt: now - 119999 }), now), false, '119999 → 未陈旧');
  assert.equal(mod.isReleasingStale(row({ releasingAt: now - 120001 }), now), true, '超过 120000 → 陈旧');
  assert.equal(mod.isReleasingStale({ decision: 'blocked', releasingAt: 0 }, now), false, '非 releasing 不算陈旧');
  assert.equal(mod.isReleasingStale(null, now), false, '空值安全');
});

test('U-01 渲染陈旧 releasing 行：按钮可用、文案「重新放行」、点击 POST /review/release {id}', async () => {
  await withFetchMock(async (calls) => {
    const toasts = [];
    const { tree } = renderReview({
      toast: (m) => toasts.push(String(m)),
      log: {
        ok: true, reviewLegacy: false,
        items: [{ id: 'r-stale', decision: 'releasing', releasingAt: Date.now() - 200000, at: Date.now(), scene: 'group', before: '原文', after: '原文' }],
      },
    });
    const btn = buttonsOf(tree).find((b) => b.label === '重新放行');
    assert.ok(btn, '陈旧行应渲染「重新放行」按钮');
    assert.equal(btn.disabled, false, '陈旧行按钮必须可点');
    assert.match(btn.title, /2 分钟|陈旧/);
    btn.onClick();
    await flush();
    const rel = calls.filter((c) => c.url.includes('/review/release'));
    assert.equal(rel.length, 1, '点击应发一次放行请求');
    assert.deepEqual(rel[0].body, { id: 'r-stale' });
    assert.ok(toasts.some((t) => t.includes('已放行')), '成功 toast');
  });
});

test('U-01 渲染未陈旧 releasing 行：仍禁用、文案「放行中…」、点击不发请求', async () => {
  await withFetchMock(async (calls) => {
    const { tree } = renderReview({
      log: {
        ok: true, reviewLegacy: false,
        items: [{ id: 'r-fresh', decision: 'releasing', releasingAt: Date.now() - 1000, at: Date.now(), scene: 'group', before: '原文', after: '原文' }],
      },
    });
    const btn = buttonsOf(tree).find((b) => b.label === '放行中…');
    assert.ok(btn, '未陈旧行应渲染「放行中…」');
    assert.equal(btn.disabled, true, '未陈旧行必须禁用');
    assert.match(btn.title, /正在放行/);
    btn.onClick();
    await flush();
    assert.equal(calls.filter((c) => c.url.includes('/review/release')).length, 0, '未陈旧点击不得发请求');
  });
});

test('U-01 blocked 行行为保持：可用、文案「放行」、点击调 doRelease', async () => {
  await withFetchMock(async (calls) => {
    const { tree } = renderReview({
      log: {
        ok: true, reviewLegacy: false,
        items: [{ id: 'r-blocked', decision: 'blocked', at: Date.now(), scene: 'c2c', before: '原文', after: '原文' }],
      },
    });
    const btn = buttonsOf(tree).find((b) => b.label === '放行');
    assert.ok(btn, 'blocked 行应渲染「放行」');
    assert.equal(btn.disabled, false);
    btn.onClick();
    await flush();
    const rel = calls.filter((c) => c.url.includes('/review/release'));
    assert.equal(rel.length, 1);
    assert.deepEqual(rel[0].body, { id: 'r-blocked' });
  });
});

test('U-01 30s 定时重渲染：setInterval 30000，卸载时 clearInterval 清理', () => {
  const prevSet = globalThis.setInterval;
  const prevClear = globalThis.clearInterval;
  const setCalls = [];
  const clearCalls = [];
  const handle = { fake: true };
  globalThis.setInterval = (fn, ms) => { setCalls.push({ fn, ms }); return handle; };
  globalThis.clearInterval = (h) => { clearCalls.push(h); };
  try {
    const { rt } = renderReview({}, { runEffects: true });
    assert.equal(setCalls.length, 1, '应注册一个定时器');
    assert.equal(setCalls[0].ms, 30000, '30s 重算陈旧态');
    assert.equal(typeof setCalls[0].fn, 'function');
    assert.equal(rt.cleanups.length, 1, 'useEffect 应返回清理函数');
    rt.cleanups[0]();
    assert.deepEqual(clearCalls, [handle], '卸载必须清掉定时器（无泄漏）');
  } finally {
    globalThis.setInterval = prevSet;
    globalThis.clearInterval = prevClear;
  }
});

/* ---------------- U-08：quota_exceeded 映射 ---------------- */

test('U-08 quota_exceeded 徽章：warn 色调 + 中文说明（额度用完/降级直发）', () => {
  const { tree } = renderReview({
    log: {
      ok: true, reviewLegacy: false,
      items: [{ id: 'r-q', decision: 'quota_exceeded', at: Date.now(), scene: 'group', before: '原文', after: '原文' }],
    },
  });
  const pill = spansOf(tree).find((s) => s.className.includes('roost-pill') && s.text === 'quota_exceeded');
  assert.ok(pill, 'quota_exceeded 徽章应渲染');
  assert.match(pill.className, /warn/, '色调应为 warn');
  assert.match(pill.title, /额度/, 'hint 说明额度用完');
  assert.match(pill.title, /直发/, 'hint 说明降级直发');
});

test('U-08 所有 decision 均有 tone 与 hint（防再漏键）', () => {
  const decisions = ['pass', 'fixed', 'blocked', 'skipped', 'fallback', 'released', 'releasing', 'quota_exceeded'];
  const { tree } = renderReview({
    log: {
      ok: true, reviewLegacy: false,
      items: decisions.map((d, i) => ({ id: 'r' + i, decision: d, releasingAt: Date.now(), at: Date.now(), before: 'a', after: 'a' })),
    },
  });
  const pills = spansOf(tree).filter((s) => s.className.includes('roost-pill') && decisions.includes(s.text));
  assert.equal(pills.length, decisions.length, '每个 decision 都应渲染徽章');
  for (const p of pills) {
    assert.match(p.className, /roost-pill (ok|warn|bad)/, `${p.text} 缺 tone`);
    assert.ok(p.title.trim().length > 0, `${p.text} 缺 hint`);
  }
});

test('U-08 后端语义基准：quota_exceeded 时 after=before 未审直发、不调模型（hint 措辞依据）', async () => {
  let calls = 0;
  const r = createReviewer({
    runTurn: async () => { calls++; return JSON.stringify({ ok: true, changes: [] }); },
    cfg: () => ({ mode: 'tone' }),
    quota: { charge: () => ({ ok: false, used: 300, max: 300 }) },
  });
  const out = await r.review({ text: '这句话要发出去看看', scene: 'c2c' });
  assert.equal(out.decision, 'quota_exceeded');
  assert.equal(out.after, '这句话要发出去看看', '原文直发');
  assert.equal(calls, 0, '未调模型');
});

/* ---------------- U-03 / U-12：横幅与手册文案 ---------------- */

test('U-03 升级横幅：分档失败语义（单次 / 连续 3 次 / 降级 / proofread 兜底），旧误导演示句已移除', () => {
  const { tree } = renderReview({
    log: { ok: true, reviewLegacy: true, items: [] },
  });
  const txt = textOf(tree);
  assert.match(txt, /检测到旧版配置：发送前审核现默认开启/);
  assert.match(txt, /tone \/ rewrite 档单次审核失败即拦下不发/, '必须写清单次失败即拦');
  assert.match(txt, /连续 3 次失败后按「失败策略」继续拦下或降级直发/, '3 次只是策略阈值');
  assert.match(txt, /proofread 档失败走本地兜底照发/, 'proofread 兜底照发');
  assert.ok(!txt.includes('连续 3 次失败会按设置拦截'), '旧误导句不得残留');
});

test('U-03/U-12 手册 750 审核段：失败语义分档 + 「保存任意一次配置」消失条件；「功能开关」句以 238 线 Alt+K 口径为准', () => {
  const line = MANUAL.split('\n').find((l) => l.startsWith('外发消息前可过一次模型：'));
  assert.ok(line, '应能定位手册 750 审核段');
  assert.match(line, /tone`\/`rewrite` 档单次审核失败即拦下不发/);
  assert.match(line, /连续 3 次失败只是降级阈值/);
  assert.match(line, /降级直发/);
  assert.match(line, /proofread` 档失败走本地兜底照发/);
  assert.match(line, /保存任意一次配置（含审核页开关\/档位）后消失/, 'legacy 消失条件改口径');
  assert.ok(!line.includes('连续 3 次失败按设置拦下'), '旧句不得残留');
  assert.ok(!line.includes('保存一次开关/档位后消失'), '旧消失条件不得残留');
  assert.ok(line.includes('Alt+K 查找里也能搜到并切换「发送前审核」'), '238 线已改为 Alt+K 查找口径（集成合并后）');
});

/* ---------------- 源码契约 ---------------- */

test('源码契约：ReviewTab 区含陈旧判定常量/函数、陈旧可点分支、不再对 releasing 硬禁', () => {
  const start = CLIENT_TS.indexOf('function ReviewTab(');
  const end = CLIENT_TS.indexOf('function SubscriptionsTab(', start);
  assert.ok(start > 0 && end > start, '应能切出 ReviewTab 区');
  const seg = CLIENT_TS.slice(start, end);
  assert.match(CLIENT_TS, /const RELEASING_STALE_MS = 120000/);
  assert.match(CLIENT_TS, /ts-src\/review\.ts/);
  assert.match(CLIENT_TS, /function isReleasingStale\(it, now = Date\.now\(\)\)/);
  assert.match(seg, /const stale = isReleasingStale\(it\)/);
  assert.match(seg, /disabled: !!releasing \|\| saving \|\| \(decision === 'releasing' && !stale\)/);
  assert.ok(!/disabled:[^\n]*\|\|\s*decision === 'releasing'/.test(seg), '不得保留 releasing 永久禁用');
  assert.match(seg, /decision === 'blocked' \|\| \(decision === 'releasing' && stale\)\) doRelease\(id\)/);
  assert.match(seg, /stale \? '重新放行' : '放行中…'/);
  assert.match(seg, /clearInterval\(timer\)/);
  assert.match(seg, /quota_exceeded: 'warn'/);
  assert.match(seg, /quota_exceeded: '[^']*额度[^']*直发[^']*'/);
});

test('后端 list() 携带 releasingAt（面板陈旧判定依赖它）且超时占位可重领', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-b23-list-'));
  try {
    const store = createReviewLog({ dirOf: () => dir });
    const row = store.append({
      scene: 'group', chatId: 'g1', mode: 'tone', decision: 'blocked',
      before: '原文', after: '原文', dims: [], reason: 'model_error',
    });
    const now = 1_800_000_100_000;
    const routes = createReviewRoutes({ store, now: () => now, send: async () => ({ ok: true }) });
    store.update(row.id, { decision: 'releasing', releasingAt: now - 5000 });
    const listed = routes.list({ limit: 50 }).items.find((x) => x.id === row.id);
    assert.equal(listed.decision, 'releasing');
    assert.equal(listed.releasingAt, now - 5000, 'list() 必须带 releasingAt');
    const again = await routes.release({ id: row.id });
    assert.equal(again.ok, false, '未陈旧仍挡回');
    assert.equal(again.reason, 'releasing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
