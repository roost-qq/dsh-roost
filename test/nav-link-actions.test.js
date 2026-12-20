// U65 B1 页签链接动作（复制链接 / 在新标签页打开）测试。
//
// 覆盖：
//   1. 纯函数：normalizeLinkTab / buildPanelLink（白名单、归一化、丢 search/hash、opaque 拒绝）；
//   2. copyPanelLink：clipboard 成功 / 缺失或 reject 降级 textarea+execCommand / 两级失败不抛；
//   3. openPanelLink：win.open(url,'_blank','noopener,noreferrer') / null 中性提示 / 失败不抛；
//   4. navMenuItemsOf：页签与隐藏标记菜单含 copylink/opentab；扩展页/opaque/缺 loc disabled+reason；
//   5. RoostPage 集成：复制成功关闭菜单还焦点、open 不改 tab/存储/location、扩展页禁用不触发；
//   6. 源码契约：无 location.href 跳转、无 javascript: 拼接、role=menu/menuitem 不污染 role=tab。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT_SRC = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

/* ---------------- 假 React ---------------- */

function makeStatefulReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    get dirty() { return dirty; },
    reset() { hooks.length = 0; cursor = 0; dirty = false; pending = []; },
    clearDirty() { dirty = false; },
    beginRender() { cursor = 0; },
    takePending() { const p = pending; pending = []; return p; },
    async runEffect(k) {
      const slot = hooks[k];
      const out = slot.fn();
      if (typeof out === 'function') slot.cleanup = out;
      else if (out && typeof out.then === 'function') await out;
    },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { v: typeof init === 'function' ? init() : init };
        const slot = hooks[k];
        return [slot.v, (next) => {
          const val = typeof next === 'function' ? next(slot.v) : next;
          if (!Object.is(val, slot.v)) { slot.v = val; dirty = true; }
        }];
      },
      useEffect: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (!prev || !same(deps, prev.deps)) {
          if (prev && typeof prev.cleanup === 'function') {
            const old = prev.cleanup;
            prev.cleanup = null;
            try { old(); } catch {}
          }
          hooks[k] = { deps, fn };
          pending.push(k);
        }
      },
      useCallback: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (prev && same(deps, prev.deps)) return prev.fn;
        hooks[k] = { deps, fn };
        return fn;
      },
      useRef: (v) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = { current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

function makePlainReact() {
  const hooks = [];
  let cursor = 0;
  return {
    begin() { cursor = 0; hooks.length = 0; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
        return [hooks[k], () => {}];
      },
      useEffect: () => { cursor++; },
      useCallback: (fn) => { cursor++; return fn; },
      useRef: (v) => { cursor++; return { current: v }; },
      Fragment: 'fragment',
    },
  };
}

/* ---------------- 环境桩 ---------------- */

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};

const CANNED = {
  '/memory': { ok: true, facts: [], diary: [], graph: {} },
  '/graph': { ok: true, stats: {}, entities: [], edges: [], ended: [] },
  '/closing': { ok: true, items: [] },
  '/chats': { ok: true, chats: [] },
  '/stickers': { ok: true, dir: '/x', items: [], chars: 0 },
  '/group/decisions': { ok: true, items: [] },
  '/config': { ok: true, config: { server: {}, persona: { current: 'default' } } },
  '/status': { ok: true, installed: true, running: true, hasCreds: true },
  '/mood': { ok: true, valence: 0, energy: 0, sociability: 0, updatedAt: 0 },
  '/features': { ok: true, features: [], on: {} },
  '/caps': { ok: true, features: [], preview: [] },
};
let currentExtPages = [];
let activeFetch = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const p = String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/roost\/api/, '').split('?')[0];
  activeFetch++;
  const body = p === '/extensions/ui' ? { ok: true, pages: currentExtPages } : (CANNED[p] ?? { ok: true });
  return {
    ok: true,
    status: 200,
    text: async () => { activeFetch--; return JSON.stringify(body); },
    json: async () => { activeFetch--; return body; },
  };
};

after(() => {
  globalThis.fetch = realFetch;
  delete globalThis.__roostClientWindow;
});

function makeEl(node, doc) {
  const listeners = {};
  const el = {
    tag: node?.type || 'div',
    props: node?.props || {},
    style: {},
    offsetHeight: 0,
    isConnected: true,
    _listeners: listeners,
    _desc: [],
    focus() {
      doc.activeElement = el;
      el._focusCount = (el._focusCount || 0) + 1;
    },
    blur() { if (doc.activeElement === el) doc.activeElement = null; },
    getBoundingClientRect() {
      return el._rect || { left: 100, top: 40, right: 180, bottom: 70, width: 80, height: 30 };
    },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    contains(target) { return target === el || el._desc.includes(target); },
  };
  return el;
}

function makeBody() {
  return {
    children: [],
    appendChild(el) {
      el.parentNode = this;
      this.children.push(el);
      return el;
    },
    removeChild(el) {
      const i = this.children.indexOf(el);
      if (i >= 0) this.children.splice(i, 1);
      el.parentNode = null;
      return el;
    },
  };
}

function makeDoc() {
  const listeners = {};
  const doc = {
    baseURI: '',
    activeElement: null,
    _listeners: listeners,
    body: makeBody(),
    head: { appendChild() {} },
    _created: [],
    _execCommands: [],
    _execResult: true,
    addEventListener(type, fn, capture) {
      (listeners[type] ||= []).push({ fn, capture: Boolean(capture) });
    },
    removeEventListener(type, fn, capture) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.findIndex((x) => x.fn === fn && x.capture === Boolean(capture));
      if (i >= 0) arr.splice(i, 1);
    },
    querySelector() { return null; },
    getElementById() { return null; },
    createElement(tag) {
      const el = {
        tagName: String(tag || '').toUpperCase(),
        value: '',
        style: {},
        attrs: {},
        parentNode: null,
        isConnected: true,
        setAttribute(k, v) { this.attrs[k] = v; },
        select() { this._selected = true; },
        focus() { doc.activeElement = el; },
        remove() { if (this.parentNode && this.parentNode.removeChild) this.parentNode.removeChild(this); },
      };
      doc._created.push(el);
      return el;
    },
    execCommand(cmd) {
      doc._execCommands.push(cmd);
      return doc._execResult !== false;
    },
  };
  return doc;
}

function makeWin({ coarse = false, loc = null, open = null } = {}) {
  const listeners = {};
  const win = {
    innerWidth: 1200,
    innerHeight: 800,
    _listeners: listeners,
    location: loc,
    open: typeof open === 'function' ? open : (() => null),
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    matchMedia(q) {
      return {
        media: q,
        matches: coarse ? /pointer:\s*coarse|hover:\s*none/.test(q) : false,
        addEventListener() {},
        removeEventListener() {},
      };
    },
  };
  return win;
}

function loadClient(react, cfg = {}) {
  let mod = null;
  const win = makeWin(cfg);
  win.__ModuleLoader__ = {
    load: (c) => { mod = c.factory((name) => (name === 'react' ? react : {})); },
  };
  globalThis.__roostClientWindow = win;
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(win);
  return { mod, win };
}

function loadPlain() {
  const plain = makePlainReact();
  let mod = null;
  const win = makeWin();
  win.__ModuleLoader__ = {
    load: (c) => { mod = c.factory((name) => (name === 'react' ? plain.React : {})); },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(win);
  return mod;
}

/* ---------------- 树遍历 ---------------- */

function walkTree(node, cb) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walkTree(n, cb)); return; }
  cb(node);
  walkTree(node.props?.children, cb);
}
const textOf = (node) => {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
};
const nodesWith = (tree, pred) => {
  const out = [];
  walkTree(tree, (n) => { if (pred(n)) out.push(n); });
  return out;
};
const findTab = (tree, label) => nodesWith(tree, (n) => n.props?.className === 'roost-tab' && textOf(n) === label)[0];
const findMenu = (tree) => nodesWith(tree, (n) => n.props?.role === 'menu')[0];
const findMenuItems = (tree) => nodesWith(tree, (n) => n.props?.role === 'menuitem');
const findScrollBody = (tree) => nodesWith(tree, (n) => String(n.props?.className || '').includes('roost-scroll-body'))[0];
const menuActionItem = (tree, action) =>
  findMenuItems(tree).find((n) => n.props['data-action'] === action);

function attachRefs(tree, doc, session) {
  const walk = (node, menuEls) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach((n) => walk(n, menuEls)); return; }
    if (typeof node.type === 'function') return;
    let el = null;
    const ref = node.props?.ref;
    if (ref) {
      el = makeEl(node, doc);
      if (typeof ref === 'function') ref(el);
      else if (typeof ref === 'object') ref.current = el;
      const cls = String(node.props?.className || '');
      if (cls.includes('roost-scroll-body')) session.scrollEl = el;
      if (node.props?.role === 'menu') session.menuEl = el;
      if (node.props?.role === 'menuitem') {
        el._rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        session.itemEls[node.props['data-action']] = el;
      }
    }
    if (el && menuEls.length) menuEls.forEach((m) => m._desc.push(el));
    const nextMenu = node.props?.role === 'menu' && el ? menuEls.concat([el]) : menuEls;
    walk(node.props?.children, nextMenu);
  };
  walk(tree, []);
}

function resetStore(tab, uiPref) {
  for (const k of Object.keys(store)) delete store[k];
  store['roost.tab'] = tab;
  store['roost.logs.auto'] = '0';
  if (uiPref) store['roost.ui.v1'] = JSON.stringify(uiPref);
}

async function createSession({
  tab = 'mood', uiPref = null, coarse = false,
  loc = { origin: 'https://panel.example', pathname: '/app/Harness/dsh/' },
  open = null, extPages = [],
} = {}) {
  resetStore(tab, uiPref);
  currentExtPages = extPages;
  const rt = makeStatefulReact();
  const doc = makeDoc();
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  const { mod, win } = loadClient(rt.React, { coarse, loc, open });
  const session = {
    mod, rt, doc, win,
    itemEls: {}, menuEl: null, scrollEl: null,
    async render() {
      let tree = null;
      for (let i = 0; i < 25; i++) {
        rt.clearDirty();
        rt.beginRender();
        tree = mod.RoostPage();
        attachRefs(tree, doc, session);
        const pending = rt.takePending();
        for (const k of pending) await rt.runEffect(k);
        for (let n = 0; n < 50 && activeFetch > 0; n++) await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        if (!rt.dirty) return tree;
      }
      throw new Error('假 React 重渲染轮数超限（疑似 effect 自激）');
    },
    anchorEl(label = 'mood') {
      const el = makeEl({ type: 'button', props: { className: 'roost-tab', children: [label] } }, doc);
      el._rect = { left: 100, top: 200, right: 180, bottom: 230, width: 80, height: 30 };
      return el;
    },
  };
  return session;
}

function ctxEvent(anchor, x = 120, y = 80) {
  const state = { prevented: false, stopped: false };
  return {
    state,
    ev: {
      clientX: x, clientY: y, currentTarget: anchor, target: anchor,
      preventDefault() { state.prevented = true; },
      stopPropagation() { state.stopped = true; },
    },
  };
}

/* ---------------- 1. 纯函数：normalizeLinkTab ---------------- */

test('normalizeLinkTab：KNOWN_TABS 白名单、setup→connect、LEGACY→ch-api、ext/未知/空拒绝', () => {
  const mod = loadPlain();
  assert.equal(typeof mod.normalizeLinkTab, 'function', '需导出 normalizeLinkTab');
  assert.deepEqual(mod.normalizeLinkTab('mood'), { ok: true, tab: 'mood' });
  assert.deepEqual(mod.normalizeLinkTab('context'), { ok: true, tab: 'context' }, '隐藏页 context 可链接');
  assert.deepEqual(mod.normalizeLinkTab('caps'), { ok: true, tab: 'caps' }, '保护页允许链接');
  assert.deepEqual(mod.normalizeLinkTab('setup'), { ok: true, tab: 'connect' }, 'setup 归一到 connect');
  for (const old of ['ch-channels', 'ch-message', 'ch-content', 'ch-member']) {
    assert.deepEqual(mod.normalizeLinkTab(old), { ok: true, tab: 'ch-api' }, `${old} 归一 ch-api`);
  }
  assert.deepEqual(mod.normalizeLinkTab('ext:imagegen'), { ok: false, reason: 'ext-not-linkable' });
  assert.deepEqual(mod.normalizeLinkTab('ext:'), { ok: false, reason: 'ext-not-linkable' });
  assert.deepEqual(mod.normalizeLinkTab(''), { ok: false, reason: 'empty-tab' });
  assert.deepEqual(mod.normalizeLinkTab('   '), { ok: false, reason: 'empty-tab' });
  assert.deepEqual(mod.normalizeLinkTab(null), { ok: false, reason: 'empty-tab' });
  assert.deepEqual(mod.normalizeLinkTab('no-such-tab'), { ok: false, reason: 'unknown-tab' });
  assert.deepEqual(mod.normalizeLinkTab('constructor'), { ok: false, reason: 'unknown-tab' },
    '不能从原型链上误放行 constructor/__proto__');
  assert.deepEqual(mod.normalizeLinkTab('__proto__'), { ok: false, reason: 'unknown-tab' });
});

/* ---------------- 2. 纯函数：buildPanelLink ---------------- */

test('buildPanelLink：只留 origin+pathname+?tab=，丢掉 search/hash 与全部敏感参数', () => {
  const mod = loadPlain();
  const loc = {
    origin: 'https://panel.example',
    pathname: '/app/Harness/dsh/',
    search: '?token=SECRET&session=sess123&code=999&rkey=rk42&openid=openid-x',
    hash: '#secret-fragment',
  };
  const r = mod.buildPanelLink('mood', loc);
  assert.deepEqual(r, { ok: true, url: 'https://panel.example/app/Harness/dsh/?tab=mood' });
  for (const leak of ['SECRET', 'session', 'code=', 'rkey', 'openid', '#secret', '?token']) {
    assert.equal(r.url.includes(leak), false, `链接不得带出原地址内容「${leak}」`);
  }
  assert.equal(mod.buildPanelLink('ch-message', loc).url, 'https://panel.example/app/Harness/dsh/?tab=ch-api');
  assert.equal(mod.buildPanelLink('setup', loc).url, 'https://panel.example/app/Harness/dsh/?tab=connect');
  assert.equal(mod.buildPanelLink('context', loc).url, 'https://panel.example/app/Harness/dsh/?tab=context');
  assert.equal(mod.buildPanelLink('caps', loc).url, 'https://panel.example/app/Harness/dsh/?tab=caps');
  assert.equal(mod.buildPanelLink('mood', { ...loc, pathname: '' }).url,
    'https://panel.example/?tab=mood', 'pathname 为空回退 /');
  assert.equal(mod.buildPanelLink('mood', { ...loc, pathname: '/a/?x=1#y' }).url,
    'https://panel.example/a/?tab=mood', 'pathname 里夹带的查询/hash 也不得注入');
  assert.equal(mod.buildPanelLink('mood', { ...loc, origin: 'http://127.0.0.1:3000' }).url,
    'http://127.0.0.1:3000/app/Harness/dsh/?tab=mood', 'http 本机地址允许');
  assert.ok(/encodeURIComponent\(norm\.tab\)/.test(CLIENT_SRC), 'tab 参数必须经 encodeURIComponent');
});

test('buildPanelLink：loc 缺失 / opaque origin / 非 http(s) origin 拒绝并给 reason', () => {
  const mod = loadPlain();
  assert.deepEqual(mod.buildPanelLink('mood', null), { ok: false, reason: 'no-location' });
  assert.deepEqual(mod.buildPanelLink('mood', undefined), { ok: false, reason: 'no-location' });
  assert.deepEqual(mod.buildPanelLink('mood', { origin: '', pathname: '/' }), { ok: false, reason: 'no-location' });
  assert.deepEqual(mod.buildPanelLink('mood', { origin: 'null', pathname: '/' }), { ok: false, reason: 'opaque-origin' });
  assert.deepEqual(mod.buildPanelLink('mood', { origin: 'file://', pathname: '/x' }), { ok: false, reason: 'opaque-origin' });
  assert.deepEqual(mod.buildPanelLink('mood', { origin: 'javascript:alert(1)', pathname: '/' }), { ok: false, reason: 'opaque-origin' });
  assert.deepEqual(mod.buildPanelLink('ext:imagegen', { origin: 'https://p.test', pathname: '/' }),
    { ok: false, reason: 'ext-not-linkable' }, '扩展页原因优先于 origin 判定');
  assert.deepEqual(mod.buildPanelLink('', { origin: 'https://p.test', pathname: '/' }),
    { ok: false, reason: 'empty-tab' });
});

/* ---------------- 3. copyPanelLink ---------------- */

test('copyPanelLink：clipboard 成功只调一次 writeText(url)，toast「链接已复制」', async () => {
  const mod = loadPlain();
  const writes = [];
  const toasts = [];
  const url = 'https://panel.example/app/Harness/dsh/?tab=mood';
  const nav = { clipboard: { writeText: async (u) => { writes.push(u); } } };
  const doc = { createElement() { throw new Error('clipboard 成功不该碰 document'); } };
  const r = await mod.copyPanelLink(url, { navigator: nav, document: doc, toast: (m) => toasts.push(m) });
  assert.deepEqual(r, { ok: true, method: 'clipboard' });
  assert.deepEqual(writes, [url], 'writeText 只调用一次且内容就是链接');
  assert.deepEqual(toasts, ['链接已复制']);
});

test('copyPanelLink：剪贴板缺失/reject 降级离屏 readonly textarea + execCommand，节点必移除', async () => {
  const mod = loadPlain();
  const url = 'https://panel.example/app/Harness/dsh/?tab=ch-api';
  const variants = [
    { name: '缺剪贴板', navigator: {} },
    { name: 'writeText 抛错', navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } } },
  ];
  for (const v of variants) {
    const doc = makeDoc();
    const toasts = [];
    let writes = 0;
    if (v.navigator.clipboard) {
      v.navigator.clipboard.writeText = () => { writes++; return Promise.reject(new Error('denied')); };
    }
    const r = await mod.copyPanelLink(url, { navigator: v.navigator, document: doc, toast: (m) => toasts.push(m) });
    assert.deepEqual(r, { ok: true, method: 'exec' }, `${v.name}: 应降级 execCommand 成功`);
    if (v.navigator.clipboard) assert.equal(writes, 1, `${v.name}: writeText 只尝试一次`);
    const ta = doc._created.find((el) => el.tagName === 'TEXTAREA');
    assert.ok(ta, `${v.name}: 应创建 textarea`);
    assert.equal(ta.value, url);
    assert.equal(ta.attrs.readonly, 'readonly', 'textarea 必须只读');
    assert.equal(ta.style.position, 'fixed');
    assert.equal(ta.style.left, '-9999px');
    assert.equal(ta._selected, true, '必须 select() 选中');
    assert.deepEqual(doc._execCommands, ['copy']);
    assert.equal(doc.body.children.includes(ta), false, '临时 textarea 必须从 DOM 移除');
    assert.equal(ta.parentNode, null);
    assert.deepEqual(toasts, ['链接已复制']);
  }
});

test('copyPanelLink：两级都失败/无 document 返回 {ok:false,method:none}，toast 失败文案，不抛', async () => {
  const mod = loadPlain();
  const failure = '复制失败：请手动复制页面地址并加上 ?tab=…';
  /* execCommand 返回 false */
  const doc1 = makeDoc();
  doc1._execResult = false;
  const t1 = [];
  const r1 = await mod.copyPanelLink('https://p.test/?tab=mood', { navigator: {}, document: doc1, toast: (m) => t1.push(m) });
  assert.deepEqual(r1, { ok: false, method: 'none' });
  assert.deepEqual(t1, [failure]);
  assert.equal(doc1._created.find((el) => el.tagName === 'TEXTAREA').parentNode, null, 'exec 失败也要移除节点');
  /* execCommand 抛错 */
  const doc2 = makeDoc();
  doc2.execCommand = () => { throw new Error('boom'); };
  const t2 = [];
  const r2 = await mod.copyPanelLink('https://p.test/?tab=mood', { navigator: {}, document: doc2, toast: (m) => t2.push(m) });
  assert.deepEqual(r2, { ok: false, method: 'none' });
  assert.deepEqual(t2, [failure]);
  assert.equal(doc2.body.children.length, 0, '抛错 finally 仍要移除节点');
  /* 无 navigator / 无 document */
  const t3 = [];
  const r3 = await mod.copyPanelLink('https://p.test/?tab=mood', { navigator: null, document: null, toast: (m) => t3.push(m) });
  assert.deepEqual(r3, { ok: false, method: 'none' });
  assert.deepEqual(t3, [failure]);
  /* 无 toast 也不抛 */
  const r4 = await mod.copyPanelLink('https://p.test/?tab=mood', { navigator: null, document: null });
  assert.deepEqual(r4, { ok: false, method: 'none' });
});

/* ---------------- 4. openPanelLink ---------------- */

test('openPanelLink：固定调 win.open(url,"_blank","noopener,noreferrer")，返回 popup 与中性提示', () => {
  const mod = loadPlain();
  const url = 'https://panel.example/app/?tab=mood';
  const calls = [];
  const toasts = [];
  const winNull = { open(...args) { calls.push(args); return null; } };
  const r1 = mod.openPanelLink(url, winNull, { toast: (m) => toasts.push(m) });
  assert.deepEqual(r1, { ok: true, popup: true }, '返回 null 时 popup=true（仅作提示依据）');
  assert.deepEqual(calls, [[url, '_blank', 'noopener,noreferrer']], '只调用一次且参数固定');
  assert.deepEqual(toasts, ['已请求在新标签页打开；若没弹出，请允许弹窗或改用「复制链接」']);

  const calls2 = [];
  const winObj = { open(...args) { calls2.push(args); return { closed: false }; } };
  const r2 = mod.openPanelLink(url, winObj);
  assert.deepEqual(r2, { ok: true, popup: false }, '返回窗口对象时 popup=false');
  assert.deepEqual(calls2, [[url, '_blank', 'noopener,noreferrer']]);
});

test('openPanelLink：win 缺失/open 抛错返回 {ok:false} 不抛', () => {
  const mod = loadPlain();
  const url = 'https://panel.example/app/?tab=mood';
  assert.deepEqual(mod.openPanelLink(url, null), { ok: false });
  assert.deepEqual(mod.openPanelLink(url, undefined), { ok: false });
  assert.deepEqual(mod.openPanelLink(url, {}), { ok: false });
  assert.deepEqual(mod.openPanelLink(url, { open() { throw new Error('blocked'); } }), { ok: false });
});

/* ---------------- 5. navMenuItemsOf 链接项 ---------------- */

test('navMenuItemsOf：页签与隐藏标记菜单含 copylink/opentab；扩展页/opaque/缺 loc disabled+reason', () => {
  const mod = loadPlain();
  const loc = { origin: 'https://panel.example', pathname: '/app/Harness/dsh/' };
  const prefs = { hidden: [], order: {} };
  const visible = mod.navMenuItemsOf({
    tabId: 'mood', groupId: 'self', prefs,
    groupTabs: [['her', '人格'], ['mood', '心情'], ['talk', '聊天']], activeTab: 'mood', loc,
  });
  assert.deepEqual(visible.map((x) => x.id),
    ['refresh', 'up', 'down', 'copylink', 'opentab', 'rename', 'pin', 'hide', 'personalize']);
  const copy = visible.find((x) => x.id === 'copylink');
  const open = visible.find((x) => x.id === 'opentab');
  assert.equal(copy.disabled, false);
  assert.equal(open.disabled, false);
  assert.equal(copy.label, '复制链接');
  assert.equal(open.label, '在新标签页打开');
  assert.match(copy.hint, /只复制页面链接，不带当前子页签\/筛选/);
  assert.match(open.hint, /尽力而为/);

  const hidden = mod.navMenuItemsOf({
    tabId: 'mood', prefs: { hidden: ['mood'], order: {} }, groupTabs: [], activeTab: 'mood', loc,
  });
  assert.deepEqual(hidden.map((x) => x.id), ['unhide', 'copylink', 'opentab', 'personalize']);
  assert.equal(hidden.find((x) => x.id === 'copylink').disabled, false);

  const contextMenu = mod.navMenuItemsOf({
    tabId: 'context', prefs, groupTabs: [], activeTab: 'context', loc,
  });
  assert.deepEqual(contextMenu.map((x) => x.id), ['copylink', 'opentab', 'personalize']);
  assert.equal(contextMenu.find((x) => x.id === 'copylink').disabled, false, 'context 隐藏标记可链接');

  const extMenu = mod.navMenuItemsOf({
    tabId: 'ext:imagegen', prefs, groupTabs: [['ext:imagegen', '画图']], activeTab: 'ext:imagegen', loc,
  });
  for (const id of ['copylink', 'opentab']) {
    const it = extMenu.find((x) => x.id === id);
    assert.ok(it, `扩展页菜单仍有 ${id} 项`);
    assert.equal(it.disabled, true, `${id} 扩展页不可链接`);
    assert.equal(it.code, 'ext-not-linkable');
    assert.match(it.reason, /扩展页.*ext-not-linkable/);
  }

  const opaqueMenu = mod.navMenuItemsOf({
    tabId: 'mood', prefs, groupTabs: [['mood', '心情'], ['her', '人格']], activeTab: 'mood',
    loc: { origin: 'null', pathname: '/' },
  });
  for (const id of ['copylink', 'opentab']) {
    const it = opaqueMenu.find((x) => x.id === id);
    assert.equal(it.disabled, true, 'opaque origin 不可链接');
    assert.equal(it.code, 'opaque-origin');
    assert.match(it.reason, /opaque-origin/);
  }

  const noLoc = mod.navMenuItemsOf({
    tabId: 'mood', prefs, groupTabs: [['mood', '心情'], ['her', '人格']], activeTab: 'mood',
  });
  for (const id of ['copylink', 'opentab']) {
    const it = noLoc.find((x) => x.id === id);
    assert.equal(it.disabled, true, '缺 loc 不可链接');
    assert.equal(it.code, 'no-location');
  }
});

/* ---------------- 6. RoostPage 集成 ---------------- */

test('RoostPage：复制链接写入只含 ?tab= 的深链，成功后关闭菜单并归还焦点', async () => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  try {
    const loc = {
      origin: 'https://panel.example',
      pathname: '/app/Harness/dsh/',
      search: '?token=SECRET&session=abc&code=999&rkey=zzz&openid=o1',
      hash: '#secret-hash',
    };
    const s = await createSession({ tab: 'mood', loc });
    let tree = await s.render();
    const anchor = s.anchorEl('心情');
    findTab(tree, '心情').props.onContextMenu(ctxEvent(anchor).ev);
    tree = await s.render();
    const item = menuActionItem(tree, 'copylink');
    assert.ok(item, '页签菜单应有复制链接');
    assert.equal(item.props['aria-disabled'], undefined, '普通页签复制链接可用');
    assert.equal(textOf(item), '复制链接');
    await item.props.onClick();
    tree = await s.render();

    const ta = s.doc._created.filter((el) => el.tagName === 'TEXTAREA').pop();
    assert.ok(ta, '无剪贴板时应走 textarea 降级');
    assert.equal(ta.value, 'https://panel.example/app/Harness/dsh/?tab=mood');
    assert.equal(ta.value.includes('SECRET'), false, '不得复制原始 token/session');
    assert.equal(ta.value.includes('secret-hash'), false, '不得带原 hash');
    assert.equal(ta.style.position, 'fixed');
    assert.equal(ta.style.left, '-9999px');
    assert.equal(ta.attrs.readonly, 'readonly');
    assert.deepEqual(s.doc._execCommands, ['copy']);
    assert.equal(s.doc.body.children.includes(ta), false, '临时节点已移除');
    assert.ok(textOf(tree).includes('链接已复制'), '应出现成功 toast');
    assert.equal(findMenu(tree), undefined, '成功后菜单关闭');
    assert.equal(s.doc.activeElement, anchor, '焦点归还触发页签');
  } finally {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
  }
});

test('RoostPage：在新标签页打开只调 win.open 固定参数，不改 tab/roost.tab/location', async () => {
  const loc = {
    origin: 'https://panel.example',
    pathname: '/app/Harness/dsh/',
    search: '?token=SECRET&session=abc&code=999&rkey=zzz&openid=o1',
    hash: '#secret-hash',
  };
  const calls = [];
  const open = (...args) => { calls.push(args); return null; };
  const s = await createSession({ tab: 'mood', loc, open });
  let tree = await s.render();
  const anchor = s.anchorEl('心情');
  findTab(tree, '心情').props.onContextMenu(ctxEvent(anchor).ev);
  tree = await s.render();
  const item = menuActionItem(tree, 'opentab');
  assert.ok(item, '页签菜单应有在新标签页打开');
  const beforeTab = store['roost.tab'];
  const beforeLoc = JSON.stringify(loc);
  await item.props.onClick();
  tree = await s.render();

  assert.deepEqual(calls, [['https://panel.example/app/Harness/dsh/?tab=mood', '_blank', 'noopener,noreferrer']],
    'win.open 只调用一次且参数固定');
  assert.equal(store['roost.tab'], beforeTab, '不得改 roost.tab 存储');
  assert.equal(JSON.stringify(loc), beforeLoc, '不得改 location 对象/href/hash');
  assert.equal(s.win.location, loc, '当前 location 引用不变');
  assert.equal(store['roost.tab'], 'mood', '当前 tab 仍为 mood');
  assert.ok(textOf(tree).includes('已请求在新标签页打开；若没弹出，请允许弹窗或改用「复制链接」'),
    '应给中性提示');
  assert.equal(findMenu(tree), undefined, '成功后菜单关闭');
  assert.equal(s.doc.activeElement, anchor, '焦点归还触发页签');
});

test('RoostPage：win.open 抛错降级复制到剪贴板并给出说明', async () => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  try {
    const loc = { origin: 'https://panel.example', pathname: '/app/', search: '?token=SECRET#hash' };
    const s = await createSession({
      tab: 'mood', loc, open: () => { throw new Error('blocked'); },
    });
    let tree = await s.render();
    const anchor = s.anchorEl('心情');
    findTab(tree, '心情').props.onContextMenu(ctxEvent(anchor).ev);
    tree = await s.render();
    await menuActionItem(tree, 'opentab').props.onClick();
    tree = await s.render();
    const ta = s.doc._created.filter((el) => el.tagName === 'TEXTAREA').pop();
    assert.ok(ta, 'open 失败应降级 copyPanelLink');
    assert.equal(ta.value, 'https://panel.example/app/?tab=mood');
    assert.ok(textOf(tree).includes('链接已复制'), '复制降级 toast 应说明已复制');
    assert.equal(findMenu(tree), undefined);
    assert.equal(s.doc.activeElement, anchor);
  } finally {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
  }
});

test('RoostPage：扩展页菜单两项 disabled+title=reason，点击不调用 open/剪贴板', async () => {
  const extPages = [{ id: 'imagegen', name: '画图', nav: { label: '画图', group: 'mods' } }];
  const calls = [];
  const s = await createSession({
    tab: 'ext', loc: { origin: 'https://panel.example', pathname: '/app/' },
    open: (...a) => { calls.push(a); return null; }, extPages,
  });
  let tree = await s.render();
  const extTab = findTab(tree, '画图');
  assert.ok(extTab, '扩展页应出现在导航里');
  extTab.props.onClick();
  tree = await s.render();
  assert.equal(store['roost.tab'], 'ext:imagegen');
  findTab(tree, '画图').props.onContextMenu(ctxEvent(s.anchorEl('画图')).ev);
  tree = await s.render();
  const copy = menuActionItem(tree, 'copylink');
  const openItem = menuActionItem(tree, 'opentab');
  assert.ok(copy && openItem);
  for (const it of [copy, openItem]) {
    assert.equal(it.props['aria-disabled'], 'true', `${it.props['data-action']} 应 aria-disabled`);
    assert.equal(it.props.tabIndex, -1);
    assert.match(it.props.title, /扩展页.*ext-not-linkable/, 'title 应给不可链接原因');
  }
  copy.props.onClick();
  openItem.props.onClick();
  tree = await s.render();
  assert.equal(calls.length, 0, '禁用项不得调用 win.open');
  assert.equal(s.doc._created.filter((el) => el.tagName === 'TEXTAREA').length, 0, '禁用项不得复制');
  assert.ok(findMenu(tree), '禁用项点击后菜单保持');
});

test('RoostPage：隐藏当前位置标记菜单含 copylink/opentab 且可复制页级链接', async () => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  try {
    const s = await createSession({
      tab: 'mood',
      uiPref: { hidden: ['mood'] },
      loc: { origin: 'https://panel.example', pathname: '/app/Harness/dsh/', search: '?token=SECRET#x' },
    });
    let tree = await s.render();
    const marker = nodesWith(tree, (n) => n.props?.className === 'roost-nav-current')[0];
    assert.ok(marker, '隐藏当前页应有位置标记');
    assert.match(textOf(marker), /心情（已隐藏）/);
    marker.props.onContextMenu(ctxEvent(s.anchorEl('心情（已隐藏）')).ev);
    tree = await s.render();
    const items = findMenuItems(tree);
    assert.deepEqual(items.map((n) => n.props['data-action']),
      ['unhide', 'copylink', 'opentab', 'personalize']);
    const copy = menuActionItem(tree, 'copylink');
    assert.equal(copy.props['aria-disabled'], undefined, '隐藏标记复制链接应可用');
    await copy.props.onClick();
    tree = await s.render();
    const ta = s.doc._created.filter((el) => el.tagName === 'TEXTAREA').pop();
    assert.equal(ta.value, 'https://panel.example/app/Harness/dsh/?tab=mood');
    assert.equal(findMenu(tree), undefined);
    assert.equal(store['roost.tab'], 'mood');
  } finally {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
  }
});

test('RoostPage：opaque origin 下链接两项 disabled（title 带 opaque-origin）', async () => {
  const s = await createSession({
    tab: 'mood', loc: { origin: 'null', pathname: '/' },
  });
  let tree = await s.render();
  findTab(tree, '心情').props.onContextMenu(ctxEvent(s.anchorEl('心情')).ev);
  tree = await s.render();
  for (const id of ['copylink', 'opentab']) {
    const it = menuActionItem(tree, id);
    assert.ok(it);
    assert.equal(it.props['aria-disabled'], 'true');
    assert.match(it.props.title, /opaque-origin/);
  }
});

/* ---------------- 7. 源码契约 ---------------- */

test('源码契约：链接动作无地址跳转/javascript:，role=menu/menuitem 不污染 role=tab', () => {
  const linkStart = CLIENT_SRC.indexOf('const LINK_REASON_TEXT');
  const linkEnd = CLIENT_SRC.indexOf('function panelWindow', linkStart);
  assert.ok(linkStart > 0 && linkEnd > linkStart, '找不到链接动作纯函数块');
  const linkCode = CLIENT_SRC.slice(linkStart, linkEnd);
  const blockStart = CLIENT_SRC.indexOf('const ctxIsGroup = Boolean(ctxMenu');
  const blockEnd = CLIENT_SRC.indexOf('}, [ctxMenu]);', blockStart);
  const menuStart = CLIENT_SRC.indexOf("key: 'roost-ctx-menu'");
  const menuEnd = CLIENT_SRC.indexOf('提示条固定在底部', menuStart);
  assert.ok(blockStart > 0 && blockEnd > blockStart);
  assert.ok(menuStart > 0 && menuEnd > menuStart);
  const menuCode = CLIENT_SRC.slice(blockStart, blockEnd) + CLIENT_SRC.slice(menuStart, menuEnd);

  assert.equal(/location\s*\.\s*(?:href|hash)\s*=/.test(menuCode + linkCode), false,
    '不得写 location.href / location.hash 跳转或改 hash');
  assert.equal(/javascript:/i.test(linkCode), false, '链接动作块不得拼接 javascript:');
  assert.equal(menuCode.includes('window.open('), false, '菜单块不得直接 window.open');
  assert.match(linkCode, /win\.open\(String\(url\), '_blank', 'noopener,noreferrer'\)/,
    '新标签页打开只允许固定 _blank + noopener,noreferrer');
  const buildStart = CLIENT_SRC.indexOf('function buildPanelLink');
  const buildEnd = CLIENT_SRC.indexOf('async function copyPanelLink', buildStart);
  const buildCode = CLIENT_SRC.slice(buildStart, buildEnd);
  assert.equal(/loc\s*\.\s*(?:search|hash)\b/.test(buildCode), false,
    'buildPanelLink 不得读取原地址 search/hash');
  assert.match(buildCode, /encodeURIComponent\(norm\.tab\)/, 'tab 必须编码');
  assert.equal(/['"`]javascript:/i.test(linkCode + menuCode), false,
    '不得直接接受 javascript: 外链');

  const menuJsx = CLIENT_SRC.slice(menuStart, menuEnd);
  assert.ok(menuJsx.includes("role: 'menu'"), '菜单用 role=menu');
  assert.ok(menuJsx.includes("role: 'menuitem'"), '菜单项用 role=menuitem');
  assert.equal(/role:\s*'tab'/.test(menuJsx), false, '菜单 JSX 不得混入 role=tab');
});
