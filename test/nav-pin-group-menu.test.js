// U65 B3 固定到组顶 + 一级分组右键菜单（纯面板层）：
//   1. 固定键 roost.ui.pins.v1（集合/校验/上限/坏入口 fail-safe；不写 roost.ui.v1）；
//   2. applyPinnedOrder 稳定分区；moveTabInGroup 第 6 参分段（null 时逐字等价旧实现）；
//   3. 二级页签菜单 pin/unpin + up/down 分段边界 reason、单页组无 pin、隐藏优先保留 pin；
//   4. 渲染：data-pin 仅 CSS 指示不加文本；持久化重载仍固定；个性化 aria-pressed 固定按钮；
//   5. groupMenuItemsOf 纯函数 + 一级分组右键/键盘菜单（manage/resetOrder/hideGroup）；
//   6. 整组隐藏：只写非保护可见页；整组将消失先 ConfirmModal，取消零改动、确认后可由个性化恢复；
//   7. 键盘/焦点/外部关闭/触屏退化/XSS 纯文本；默认无 pins 时顺序文本不变。
//
// 不引 jsdom：沿用 nav-context-menu.test.js 的假 React + 最小 DOM 桩。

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
let failPinsWrite = false;
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => {
    if (failPinsWrite && k === 'roost.ui.pins.v1') throw new Error('QuotaExceededError');
    store[k] = String(v);
  },
  removeItem: (k) => { delete store[k]; },
};

const EVIL_EXT_LABEL = '<img src=x onerror=alert(1)>';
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
  '/extensions/ui': {
    ok: true,
    pages: [{ id: 'evil', name: 'evil-ext', nav: { label: EVIL_EXT_LABEL, group: 'mods' } }],
  },
};
let activeFetch = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  const p = String(url).replace(/^https?:\/\/[^/]+/, '');
  const key = p.replace(/^\/roost\/api/, '').split('?')[0];
  activeFetch++;
  const body = CANNED[key] ?? { ok: true };
  return {
    ok: true,
    status: 200,
    text: async () => {
      activeFetch--;
      return JSON.stringify(body);
    },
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

function makeDoc() {
  const listeners = {};
  return {
    baseURI: '',
    activeElement: null,
    _listeners: listeners,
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
    createElement() {
      return { id: '', textContent: '', style: {}, remove() {}, appendChild() {} };
    },
    head: { appendChild() {} },
  };
}

function makeWin(coarse) {
  const listeners = {};
  return {
    innerWidth: 1200,
    innerHeight: 800,
    _listeners: listeners,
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
}

function loadClient(react, setupWin) {
  let mod = null;
  const win = {
    __ModuleLoader__: { load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); } },
  };
  if (typeof setupWin === 'function') setupWin(win);
  globalThis.__roostClientWindow = win;
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(win);
  return { mod, win };
}

function loadPlainModule() {
  const plain = makePlainReact();
  const { mod } = loadClient(plain.React);
  return { mod, plain };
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
const findGrp = (tree, label) => nodesWith(tree, (n) => n.props?.className === 'roost-grp' && textOf(n) === label)[0];
const findMenu = (tree) => nodesWith(tree, (n) => n.props?.role === 'menu')[0];
const findMenuItems = (tree) => nodesWith(tree, (n) => n.props?.role === 'menuitem');
const subTabLabels = (tree) => nodesWith(tree, (n) => n.props?.className === 'roost-tab').map(textOf);
const groupLabels = (tree) => nodesWith(tree, (n) => n.props?.className === 'roost-grp').map(textOf);
const menuActionItem = (tree, action) =>
  findMenuItems(tree).find((n) => n.props['data-action'] === action);
const findScrollBody = (tree) => nodesWith(tree, (n) => String(n.props?.className || '').includes('roost-scroll-body'))[0];
const isDescendant = (parent, child) => {
  let hit = false;
  walkTree(parent, (n) => { if (n === child) hit = true; });
  return hit;
};
const toastText = (tree) => {
  const node = nodesWith(tree, (n) => n.props?.style?.zIndex === 2147483000)[0];
  return node ? textOf(node) : '';
};
const findModal = (tree) => {
  const el = nodesWith(tree, (n) => typeof n.type === 'function' && n.type.name === 'ConfirmModal')[0];
  return el ? el.type(el.props) : undefined;
};
const buttonByText = (root, label) =>
  nodesWith(root, (n) => (n.type === 'button' || n.props?.type === 'button') && textOf(n) === label)[0];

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

/* ---------------- 会话夹具 ---------------- */

function resetStore(tab, uiPref, pins) {
  for (const k of Object.keys(store)) delete store[k];
  store['roost.tab'] = tab;
  store['roost.logs.auto'] = '0';
  if (uiPref) store['roost.ui.v1'] = JSON.stringify(uiPref);
  if (pins !== undefined && pins !== null) {
    store['roost.ui.pins.v1'] = typeof pins === 'string' ? pins : JSON.stringify(pins);
  }
}

const getPrefs = () => JSON.parse(store['roost.ui.v1'] || '{}');
const getPinsRaw = () => (store['roost.ui.pins.v1'] ? JSON.parse(store['roost.ui.pins.v1']) : null);

async function createSession({ tab = 'mood', uiPref = null, pins = null, coarse = false } = {}) {
  resetStore(tab, uiPref, pins);
  const rt = makeStatefulReact();
  const doc = makeDoc();
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  const baseWin = makeWin(coarse);
  const { mod } = loadClient(rt.React, (w) => {
    w.innerWidth = baseWin.innerWidth;
    w.innerHeight = baseWin.innerHeight;
    w._listeners = baseWin._listeners;
    w.addEventListener = baseWin.addEventListener;
    w.removeEventListener = baseWin.removeEventListener;
    w.matchMedia = baseWin.matchMedia;
  });
  const session = {
    mod, rt, doc, win: globalThis.__roostClientWindow,
    itemEls: {}, menuEl: null, scrollEl: null,
    async render() {
      let tree = null;
      for (let i = 0; i < 30; i++) {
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
    anchorEl(label = 'mood', cls = 'roost-tab') {
      const el = makeEl({ type: 'button', props: { className: cls, children: [label] } }, doc);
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

/* ---------------- 1. 纯函数：固定键 / 分区 / 排序 ---------------- */

test('纯函数 readTabPins/writeTabPins/togglePin：校验 / 上限 / fail-safe / 不碰 roost.ui.v1', () => {
  const { mod } = loadPlainModule();
  assert.equal(typeof mod.readTabPins, 'function');
  assert.equal(typeof mod.writeTabPins, 'function');
  assert.equal(typeof mod.togglePin, 'function');
  assert.equal(typeof mod.applyPinnedOrder, 'function');
  assert.equal(typeof mod.groupMenuItemsOf, 'function');

  resetStore();
  store['roost.ui.v1'] = 'SENTINEL-V1';
  assert.deepEqual(mod.readTabPins(), { pinned: [] }, '无键回落空');

  for (const bad of ['{oops', '[]', 'null', '"x"', JSON.stringify({ v: 2, pinned: ['mood'] }), JSON.stringify({ v: 1, pinned: 'mood' })]) {
    store['roost.ui.pins.v1'] = bad;
    assert.deepEqual(mod.readTabPins(), { pinned: [] }, `坏入口要回空：${bad}`);
  }
  store['roost.ui.pins.v1'] = JSON.stringify({
    v: 1,
    pinned: ['mood', 'ext:imagegen', 'mood', 'context', 'setup', 'ext:../evil', 'ext:a b', 'nope', '__proto__', 'constructor', 42, ''],
  });
  assert.deepEqual(mod.readTabPins(), { pinned: ['mood', 'ext:imagegen'] }, '只留 TABS 静态页/合法 ext，去重并排除隐藏历史页与垃圾');

  /* 原始文本超过 2048 字节直接拒绝（fail-safe），不读半截 */
  store['roost.ui.pins.v1'] = JSON.stringify({ v: 1, pinned: ['mood'], pad: 'x'.repeat(2100) });
  assert.deepEqual(mod.readTabPins(), { pinned: [] }, '原文超 2048 字节整份拒');

  /* 条数 ≤64 同时字节 ≤2048：长 ext id 会被字节预算截断，短 id 到 64 上限 */
  const longIds = Array.from({ length: 70 }, (_, i) => `ext:${String(i).padStart(2, '0')}${'a'.repeat(30)}`);
  assert.equal(mod.writeTabPins(longIds), true);
  const storedLong = getPinsRaw();
  assert.ok(storedLong.pinned.length > 0 && storedLong.pinned.length < 70, '长 id 列表受 2048 字节预算截断');
  assert.ok(Buffer.byteLength(JSON.stringify(storedLong), 'utf8') <= 2048, '序列化必须 ≤2048 字节');
  assert.equal(mod.writeTabPins(Array.from({ length: 80 }, (_, i) => `ext:${i}`)), true);
  const storedMany = getPinsRaw();
  assert.equal(storedMany.pinned.length, 64, '短 id 到 64 条上限');

  /* 集合语义：写时去重保留首次；togglePin 不改入参 */
  const base = ['mood'];
  const added = mod.togglePin(base, 'her');
  assert.deepEqual(added, ['mood', 'her']);
  assert.deepEqual(base, ['mood'], 'togglePin 不改原数组');
  assert.deepEqual(mod.togglePin(added, 'mood'), ['her'], '已固定再点=取消');
  assert.deepEqual(mod.togglePin(added, 'nope'), ['mood', 'her'], '非法 id 不动');
  assert.deepEqual(mod.writeTabPins({ v: 1, pinned: ['people', 'mood', 'people'] }), true);
  assert.deepEqual(getPinsRaw(), { v: 1, pinned: ['people', 'mood'] }, '写盘去重保留首次出现');

  /* 写失败返回 false 不抛；全程 roost.ui.v1 不动 */
  failPinsWrite = true;
  assert.equal(mod.writeTabPins(['mood']), false, 'setItem 抛错要返回 false');
  failPinsWrite = false;
  assert.equal(store['roost.ui.v1'], 'SENTINEL-V1', '固定偏好绝不改 roost.ui.v1');
});

test('纯函数 applyPinnedOrder：稳定分区、不改入参、Set/数组都认；空/无命中保持顺序', () => {
  const { mod } = loadPlainModule();
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const out = mod.applyPinnedOrder(ids, new Set(['d', 'b']));
  assert.deepEqual(out, ['b', 'd', 'a', 'c', 'e'], '固定成员按原相对顺序在前，其余按原序在后');
  assert.deepEqual(ids, ['a', 'b', 'c', 'd', 'e'], '不改入参');
  assert.deepEqual(mod.applyPinnedOrder(ids, ['c']), ['c', 'a', 'b', 'd', 'e'], '数组入参等价');
  assert.deepEqual(mod.applyPinnedOrder(ids, []), ids, '空集原序');
  assert.deepEqual(mod.applyPinnedOrder(ids, new Set(['ghost'])), ids, '未命中原序');
  assert.deepEqual(mod.applyPinnedOrder([], new Set(['a'])), []);
  assert.notEqual(mod.applyPinnedOrder(ids, new Set(['a'])), ids, '返回新数组');
});

test('纯函数 moveTabInGroup：旧 5 参逐字等价；第 6 参固定分段 / 边界返回原引用', () => {
  const { mod } = loadPlainModule();
  const g = { id: 'g', tabs: ['a', 'b', 'c', 'd'] };
  const ids = g.tabs;
  const prefs = { hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false };
  /* 旧 5 参（不传第 6 参 / null）与 187 行为逐字一致 */
  const legacy = mod.moveTabInGroup(prefs, g, ids, 'b', -1);
  assert.deepEqual(legacy.order.g, ['b', 'a', 'c', 'd']);
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'b', -1, null) === prefs, false);
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'a', -1, null) === prefs, true, '组首上移返回原引用');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'd', 1) === prefs, true, '组尾下移返回原引用');
  const hiddenLegacy = mod.moveTabInGroup({ ...prefs, hidden: ['c'] }, g, ids, 'b', 1);
  assert.deepEqual(hiddenLegacy.order.g, ['a', 'd', 'b', 'c'], '隐藏页不参与可见序、移动后接末尾（旧口径）');

  /* 第 6 参：显示序 = 固定块 + 非固定块；只在同段相邻交换 */
  const pins = new Set(['c']);
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'c', 1, pins) === prefs, true, '固定页不能下移到非固定区');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'a', -1, pins) === prefs, true, '非固定页不能上移越过固定块');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'c', -1, pins) === prefs, true, '固定块首上移边界返回原引用');
  const swapNonPin = mod.moveTabInGroup(prefs, g, ids, 'c', 0, pins);
  assert.equal(swapNonPin === prefs, true, 'dir=0 返回原引用');
  const movedNonPin = mod.moveTabInGroup(prefs, g, ids, 'b', -1, pins);
  assert.deepEqual(movedNonPin.order.g, ['c', 'b', 'a', 'd'], '非固定页在非固定段内上移，固定块仍在最前');
  const twoPins = new Set(['c', 'd']);
  const movedPinned = mod.moveTabInGroup(prefs, g, ids, 'd', -1, twoPins);
  assert.deepEqual(movedPinned.order.g, ['d', 'c', 'a', 'b'], '固定页之间可互换，非固定保持相对序');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'd', 1, new Set(['c'])) === prefs, true, '非固定边界下移? d 为组尾→原引用');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'ghost', 1, pins) === prefs, true, '不在组内返回原引用');
  /* 右侧可见页写「可见新序 + 其余接后」，隐藏页保留在后 */
  const hiddenPinned = mod.moveTabInGroup({ ...prefs, hidden: ['b'] }, g, ids, 'a', 1, new Set(['c']));
  assert.deepEqual(hiddenPinned.order.g, ['c', 'd', 'a', 'b'], '可见新序 + 隐藏页接后');
});

test('纯函数 navMenuItemsOf：pin/unpin/单页组/固定分段 reason/隐藏标记/保护页', () => {
  const { mod } = loadPlainModule();
  const tabs = [['a', 'A'], ['b', 'B'], ['c', 'C']];
  const prefs = { hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false };
  const cur = mod.navMenuItemsOf({ tabId: 'a', groupId: 'g', prefs, groupTabs: tabs, activeTab: 'a' });
  assert.deepEqual(cur.map((x) => x.id), ['refresh', 'up', 'down', 'copylink', 'opentab', 'pin', 'hide', 'personalize']);
  assert.deepEqual(cur.map((x) => x.label), ['刷新此页', '上移', '下移', '复制链接', '在新标签页打开', '固定到组顶', '隐藏此页', '去个性化管理']);

  const pinnedCur = mod.navMenuItemsOf({ tabId: 'c', groupId: 'g', prefs, groupTabs: tabs, activeTab: 'c', pinned: ['c'] });
  assert.deepEqual(pinnedCur.map((x) => x.id), ['refresh', 'up', 'down', 'copylink', 'opentab', 'unpin', 'hide', 'personalize']);
  assert.equal(pinnedCur.find((x) => x.id === 'up').disabled, true, '固定块只有一个且不是段首? 固定块首');
  assert.match(pinnedCur.find((x) => x.id === 'up').reason, /固定区内已在最前/);
  assert.equal(pinnedCur.find((x) => x.id === 'down').disabled, true);
  assert.match(pinnedCur.find((x) => x.id === 'down').reason, /下面是未固定页签/);
  const pinnedMid = mod.navMenuItemsOf({ tabId: 'a', groupId: 'g', prefs, groupTabs: tabs, activeTab: 'c', pinned: ['c'] });
  assert.equal(pinnedMid.find((x) => x.id === 'up').disabled, true);
  assert.match(pinnedMid.find((x) => x.id === 'up').reason, /上面是固定页签/);
  assert.equal(pinnedMid.find((x) => x.id === 'down').disabled, false, '非固定段中间可下移');

  const single = mod.navMenuItemsOf({ tabId: 'overview', groupId: 'home', prefs, groupTabs: [['overview', '概览']], activeTab: 'overview' });
  assert.deepEqual(single.map((x) => x.id), ['refresh', 'copylink', 'opentab', 'rename', 'hide', 'personalize'], '单页未固定不出现 pin/up/down');
  const singlePinned = mod.navMenuItemsOf({ tabId: 'overview', groupId: 'home', prefs, groupTabs: [['overview', '概览']], activeTab: 'overview', pinned: ['overview'] });
  assert.deepEqual(singlePinned.map((x) => x.id), ['refresh', 'copylink', 'opentab', 'rename', 'unpin', 'hide', 'personalize'], '已固定恒可取消固定');

  const hidden = mod.navMenuItemsOf({ tabId: 'a', groupId: 'g', prefs: { ...prefs, hidden: ['a'] }, groupTabs: tabs.filter(([id]) => id !== 'a'), activeTab: 'a', pinned: ['a'] });
  assert.deepEqual(hidden.map((x) => x.id), ['unhide', 'copylink', 'opentab', 'personalize'], '隐藏标记菜单不提供固定/取消固定');

  const prot = mod.navMenuItemsOf({ tabId: 'caps', groupId: 'power', prefs, groupTabs: [['caps', '权限'], ['model', '模型']], activeTab: 'caps', pinned: ['caps'] });
  assert.equal(prot.find((x) => x.id === 'unpin').disabled, false, '保护页可固定（菜单给取消固定）');
  assert.equal(prot.find((x) => x.id === 'hide').disabled, true, '保护页仍不能隐藏');
  const protUnpinned = mod.navMenuItemsOf({ tabId: 'caps', groupId: 'power', prefs, groupTabs: [['caps', '权限'], ['model', '模型']], activeTab: 'caps' });
  assert.equal(protUnpinned.find((x) => x.id === 'pin').disabled, false, '保护页可固定');
});

/* ---------------- 2. 渲染：固定到组顶 ---------------- */

test('菜单固定 → 本组首位 + data-pin + 新键持久化，取消固定回基序；默认无 pins 顺序文本不变', async () => {
  /* 默认（无 pins 键）：顺序与文本与旧版一致，无 data-pin */
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  const baseLabels = subTabLabels(tree);
  assert.deepEqual(baseLabels.slice(0, 4), ['人格', '聊天', '资料', '心情'], '无 pins 时保持声明序');
  assert.ok(nodesWith(tree, (n) => n.props?.className === 'roost-tab').every((n) => n.props['data-pin'] === undefined), '无 pins 不给 data-pin');
  assert.equal(store['roost.ui.pins.v1'], undefined, '仅在显式动作时才创建 pins 键');
  const v1Before = store['roost.ui.v1'];

  findTab(tree, '心情').props.onContextMenu(ctxEvent(s.anchorEl('心情')).ev);
  tree = await s.render();
  const pinBtn = menuActionItem(tree, 'pin');
  assert.ok(pinBtn, '未固定菜单给「固定到组顶」');
  assert.equal(textOf(pinBtn), '固定到组顶');
  assert.equal(pinBtn.props['aria-disabled'], undefined);
  pinBtn.props.onClick();
  tree = await s.render();

  assert.deepEqual(getPinsRaw(), { v: 1, pinned: ['mood'] }, '固定写 roost.ui.pins.v1');
  assert.equal(store['roost.ui.v1'], v1Before, 'roost.ui.v1 一字未动');
  assert.equal(findMenu(tree), undefined, '点固定后菜单关闭');
  const pinnedLabels = subTabLabels(tree);
  assert.equal(pinnedLabels[0], '心情', '固定页到本组首位');
  assert.deepEqual(pinnedLabels.slice(1), baseLabels.filter((x) => x !== '心情'), '其余页相对序不变');
  assert.equal(findTab(tree, '心情').props['data-pin'], '1', '固定页 data-pin=1');
  assert.ok(nodesWith(tree, (n) => n.props?.className === 'roost-tab' && textOf(n) !== '心情').every((n) => n.props['data-pin'] === undefined), '未固定页无 data-pin');
  assert.match(toastText(tree), /「心情」已固定到组顶/);

  /* 重载（新会话读同一 pins 键）：仍固定 */
  const reload = await createSession({ tab: 'mood', pins: getPinsRaw(), uiPref: JSON.parse(store['roost.ui.v1']) });
  let rTree = await reload.render();
  assert.equal(subTabLabels(rTree)[0], '心情', '重载后仍固定在首位');
  assert.equal(findTab(rTree, '心情').props['data-pin'], '1');

  /* 固定后的菜单：取消固定 → 回基序 */
  findTab(rTree, '心情').props.onContextMenu(ctxEvent(reload.anchorEl('心情')).ev);
  rTree = await reload.render();
  const unpin = menuActionItem(rTree, 'unpin');
  assert.ok(unpin && textOf(unpin) === '取消固定', '已固定给「取消固定」');
  assert.equal(unpin.props['aria-disabled'], undefined);
  unpin.props.onClick();
  rTree = await reload.render();
  assert.deepEqual(getPinsRaw(), { v: 1, pinned: [] }, '取消固定写空集合');
  assert.deepEqual(subTabLabels(rTree), baseLabels, '取消固定恢复基序');
  assert.equal(findTab(rTree, '心情').props['data-pin'], undefined);
  assert.match(toastText(rTree), /「心情」已取消固定/);
});

test('多固定顺序随 order / 声明序；菜单 up/down 分段边界在渲染层可用', async () => {
  const s = await createSession({
    tab: 'mood',
    pins: { v: 1, pinned: ['profile', 'her'] },
    uiPref: { hidden: [], order: { self: ['profile', 'her'] }, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false },
  });
  let tree = await s.render();
  const labels = subTabLabels(tree);
  assert.deepEqual(labels.slice(0, 2), ['资料', '人格'], '固定块内顺序听 prefs.order');
  assert.equal(findTab(tree, '资料').props['data-pin'], '1');
  assert.equal(findTab(tree, '人格').props['data-pin'], '1');
  assert.equal(findTab(tree, '聊天').props['data-pin'], undefined);

  /* 固定页下移：固定块内可换位（资料 → 人格 之后? 资料已在固定块首，down 与下一个固定页人格互换） */
  findTab(tree, '资料').props.onContextMenu(ctxEvent(s.anchorEl('资料')).ev);
  tree = await s.render();
  const down = menuActionItem(tree, 'down');
  assert.equal(down.props['aria-disabled'], undefined, '固定块首下移可用（下面还是固定页）');
  down.props.onClick();
  tree = await s.render();
  assert.deepEqual(subTabLabels(tree).slice(0, 2), ['人格', '资料'], '固定页之间可换位');
  assert.equal(getPrefs().order.self[0], 'her', '写回 order.self 新可见序');

  /* 非固定页「聊天」在固定块之后的首位：up 禁用 reason 上面是固定页 */
  findTab(tree, '聊天').props.onContextMenu(ctxEvent(s.anchorEl('聊天')).ev);
  tree = await s.render();
  const chatUp = menuActionItem(tree, 'up');
  assert.equal(chatUp.props['aria-disabled'], 'true');
  assert.match(chatUp.props.title, /上面是固定页签/);
  assert.equal(chatUp.props.tabIndex, -1);
  /* 非固定页上移到不了固定块：点击不改 order */
  chatUp.props.onClick();
  tree = await s.render();
  assert.equal(getPrefs().order.self[0], 'her', '不能越过固定块');
});

test('保护页可固定；单页组已固定可取消；隐藏优先保留 pin，恢复显示回固定块', async () => {
  /* 保护页（caps）：可 pin，hide 仍禁用 */
  const prot = await createSession({ tab: 'caps' });
  let pTree = await prot.render();
  findTab(pTree, '权限').props.onContextMenu(ctxEvent(prot.anchorEl('权限')).ev);
  pTree = await prot.render();
  assert.equal(menuActionItem(pTree, 'pin').props['aria-disabled'], undefined, '保护页可固定');
  menuActionItem(pTree, 'pin').props.onClick();
  pTree = await prot.render();
  assert.deepEqual(getPinsRaw(), { v: 1, pinned: ['caps'] });
  assert.equal(findTab(pTree, '权限').props['data-pin'], '1');
  findTab(pTree, '权限').props.onContextMenu(ctxEvent(prot.anchorEl('权限')).ev);
  pTree = await prot.render();
  assert.equal(menuActionItem(pTree, 'hide').props['aria-disabled'], 'true', '保护页仍不可隐藏');
  assert.equal(menuActionItem(pTree, 'unpin').props['aria-disabled'], undefined);

  /* 固定 mood 后隐藏：导航消失、hidden 写入、pins 保留；恢复标记右键只 unhide/personalize；恢复后回固定块 */
  const s = await createSession({ tab: 'mood', pins: { v: 1, pinned: ['mood'] } });
  let tree = await s.render();
  assert.equal(subTabLabels(tree)[0], '心情');
  findTab(tree, '心情').props.onContextMenu(ctxEvent(s.anchorEl('心情')).ev);
  tree = await s.render();
  menuActionItem(tree, 'hide').props.onClick();
  tree = await s.render();
  assert.deepEqual(getPrefs().hidden, ['mood'], '写入 hidden');
  assert.deepEqual(getPinsRaw(), { v: 1, pinned: ['mood'] }, '隐藏不删固定成员');
  assert.equal(subTabLabels(tree).includes('心情'), false, '隐藏优先：导航不渲染');
  const marker = nodesWith(tree, (n) => n.props?.className === 'roost-nav-current')[0];
  assert.ok(marker && textOf(marker).includes('心情（已隐藏）'), '隐藏当前位置标记照旧');
  marker.props.onContextMenu(ctxEvent(s.anchorEl('心情（已隐藏）')).ev);
  tree = await s.render();
  assert.deepEqual(findMenuItems(tree).map((n) => n.props['data-action']), ['unhide', 'copylink', 'opentab', 'personalize'], '隐藏标记菜单不出现 pin/unpin/up/down');
  menuActionItem(tree, 'unhide').props.onClick();
  tree = await s.render();
  assert.deepEqual(getPrefs().hidden, []);
  assert.equal(subTabLabels(tree)[0], '心情', '恢复后仍回到固定块');
  assert.equal(findTab(tree, '心情').props['data-pin'], '1');
});

test('固定写盘失败：内存仍生效（本次可见）且有明确提示，不假装已保存', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  failPinsWrite = true;
  try {
    findTab(tree, '心情').props.onContextMenu(ctxEvent(s.anchorEl('心情')).ev);
    tree = await s.render();
    menuActionItem(tree, 'pin').props.onClick();
    tree = await s.render();
  } finally {
    failPinsWrite = false;
  }
  assert.equal(store['roost.ui.pins.v1'], undefined, '写失败不落盘');
  assert.equal(subTabLabels(tree)[0], '心情', '本页内存仍生效');
  assert.equal(findTab(tree, '心情').props['data-pin'], '1');
  assert.match(toastText(tree), /浏览器不让保存/);
  assert.match(toastText(tree), /重开后会丢/);
});

test('个性化页固定按钮：aria-pressed / 与菜单同一 togglePin / 分段上下移 / 隐藏页可操作不可见', () => {
  const { mod } = loadPlainModule();
  const calls = [];
  const setPrefsCalls = [];
  const toasts = [];
  const basePrefs = { hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false };
  const treeOf = (pinned, hidden = []) => {
    const uiPref = { ...basePrefs, hidden };
    const tree = mod.PersonalizeTab({
      uiPref,
      setPrefs: (fn) => { setPrefsCalls.push(typeof fn === 'function' ? fn(uiPref) : fn); },
      toast: (m) => toasts.push(m),
      extPages: [],
      initialGroup: 'self',
      rootRef: { current: null },
      pinned,
      onTogglePin: (id) => calls.push(id),
    });
    return tree;
  };
  let tree = treeOf(['mood']);
  const moodBtn = nodesWith(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '取消固定：心情')[0];
  assert.ok(moodBtn, '固定行按钮 aria-label 带「取消固定：心情」');
  assert.equal(moodBtn.props['aria-pressed'], 'true', '已固定 aria-pressed=true');
  assert.equal(textOf(moodBtn), '取消固定');
  moodBtn.props.onClick();
  assert.deepEqual(calls, ['mood'], '点击走 onTogglePin（与菜单同源）');

  const unpinnedBtn = nodesWith(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '固定到组顶：人格')[0];
  assert.ok(unpinnedBtn);
  assert.equal(unpinnedBtn.props['aria-pressed'], 'false');
  assert.equal(unpinnedBtn.props.disabled, false);
  unpinnedBtn.props.onClick();
  assert.deepEqual(calls, ['mood', 'her']);

  /* 固定块边界：固定 mood 后，mood 行上移禁用；非固定块首 her? 实际 order: mood 固定；
     可见序 [mood, her, talk, ...]；her 的 up 应禁用（上面是固定页签）。 */
  const upMood = nodesWith(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '把心情上移')[0];
  assert.equal(upMood.props.disabled, true, '固定块首上移禁用');
  const upHer = nodesWith(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '把人格上移')[0];
  assert.equal(upHer.props.disabled, true, '非固定块首上移禁用（上面是固定页）');
  const downMood = nodesWith(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '把心情下移')[0];
  assert.equal(downMood.props.disabled, true, '固定唯一且下面是未固定页→下移禁用');

  /* 点击下移：moveTabInGroup(..., pinSet) 共用；her 上移被禁用不会写；talk 上移会写 order */
  const upTalk = nodesWith(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === '把聊天上移')[0];
  assert.equal(upTalk.props.disabled, false, '非固定段内可上移');
  upTalk.props.onClick();
  assert.equal(setPrefsCalls.length, 1);
  assert.deepEqual(setPrefsCalls[0].order.self.slice(0, 4), ['mood', 'talk', 'her', 'profile'], 'order 写可见新序（固定块仍首，非固定段内交换）');

  /* 单页可见时未固定页禁用固定：概览组隐藏个性化/设置总览后只剩「概览」 */
  const { mod: plainMod } = loadPlainModule();
  const t2 = plainMod.PersonalizeTab({
    uiPref: { ...basePrefs, hidden: ['personalize', 'summary'] },
    setPrefs: () => {},
    toast: () => {},
    extPages: [],
    initialGroup: 'home',
    rootRef: { current: null },
    pinned: [],
    onTogglePin: () => {},
  });
  const ovPin = nodesWith(t2, (n) => n.type === 'button' && n.props?.['aria-label'] === '固定到组顶：概览')[0];
  assert.ok(ovPin, '概览页在概览组列表中');
  assert.equal(ovPin.props.disabled, true, '组内可见页 ≤1 未固定时禁用 pin');

  /* 隐藏页的固定按钮仍可取消固定（隐藏优先但成员关系在） */
  const t3 = treeOf(['mood'], ['mood']);
  const hiddenPin = nodesWith(t3, (n) => n.type === 'button' && n.props?.['aria-label'] === '取消固定：心情')[0];
  assert.ok(hiddenPin && hiddenPin.props['aria-pressed'] === 'true', '隐藏页仍可取消固定');
  assert.equal(hiddenPin.props.disabled, false);
});

test('写盘前不建 pins 键；重载/空 pins 文本与顺序与旧版一致；XSS 扩展名只当纯文本', async () => {
  const s = await createSession({ tab: 'ext' });
  let tree = await s.render();
  /* 扩展页异步加载：多等一拍再渲染 */
  await new Promise((r) => setTimeout(r, 10));
  tree = await s.render();
  /* 此时扩展页已加载（/extensions/ui 返回 evil 扩展） */
  const evilTabs = nodesWith(tree, (n) => n.props?.className === 'roost-tab' && textOf(n) === EVIL_EXT_LABEL);
  assert.equal(evilTabs.length, 1, '扩展页标签按文本渲染（不解析成 HTML）');
  const evil = evilTabs[0];
  assert.equal(evil.props['data-pin'], undefined);
  evil.props.onContextMenu(ctxEvent(s.anchorEl(EVIL_EXT_LABEL)).ev);
  tree = await s.render();
  menuActionItem(tree, 'pin').props.onClick();
  tree = await s.render();
  assert.match(toastText(tree), /已固定到组顶/);
  assert.ok(toastText(tree).includes(EVIL_EXT_LABEL), 'toast 里按纯文本展示名称');
  assert.equal(nodesWith(tree, (n) => n.type === 'img').length, 0, '不得出现生成的 img 元素');
  assert.equal(nodesWith(tree, (n) => n.props?.onerror || n.props?.onError).length, 0, '不得带 onerror 属性');
  assert.equal(nodesWith(tree, (n) => n.props?.dangerouslySetInnerHTML).length, 0, '不得用 innerHTML 注入');
  assert.equal(findTab(tree, EVIL_EXT_LABEL).props['data-pin'], '1');
});

/* ---------------- 3. 一级分组菜单纯函数 ---------------- */

test('纯函数 groupMenuItemsOf：manage / resetOrder / hideGroup 的禁用、计数与将消失判定', () => {
  const { mod } = loadPlainModule();
  const prefs = { hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false };
  const selfTabs = [['her', '人格'], ['talk', '聊天'], ['profile', '资料'], ['mood', '心情']];
  const self = mod.groupMenuItemsOf({ group: { id: 'self' }, prefs, groupTabs: selfTabs, pinned: ['mood'] });
  assert.deepEqual(self.map((x) => x.id), ['manage', 'resetOrder', 'hideGroup']);
  assert.deepEqual(self.map((x) => x.label), ['去个性化管理本组', '重置本组顺序', '隐藏本组页签']);
  assert.equal(self[0].disabled, false);
  assert.equal(self[1].disabled, true, '无自定义顺序时禁用');
  assert.match(self[1].reason, /本组尚未自定义顺序/);
  assert.equal(self[2].disabled, false);
  assert.equal(self[2].count, 4, '全部非保护可见页');
  assert.equal(self[2].willVanish, true, '整组都会消失');

  const withOrder = mod.groupMenuItemsOf({
    group: { id: 'self' }, prefs: { ...prefs, order: { self: ['mood'] } }, groupTabs: selfTabs,
  });
  assert.equal(withOrder[1].disabled, false, '有 order[g.id] 即可重置');
  assert.equal(withOrder[1].reason, '');

  const homeTabs = [['overview', '概览'], ['summary', '设置总览'], ['personalize', '个性化']];
  const home = mod.groupMenuItemsOf({ group: { id: 'home' }, prefs, groupTabs: homeTabs, pinned: [] });
  assert.equal(home[2].disabled, false);
  assert.equal(home[2].count, 1, '保护页不纳入 hideable');
  assert.equal(home[2].willVanish, false, '还有保护页留着，组不会消失');

  const allProt = mod.groupMenuItemsOf({ group: { id: 'home' }, prefs, groupTabs: [['overview', '概览'], ['personalize', '个性化']] });
  assert.equal(allProt[2].disabled, true, '没有可隐藏页时禁用');
  assert.match(allProt[2].reason, /本组没有可隐藏的页签/);
  assert.equal(allProt[2].willVanish, false);

  const noTabs = mod.groupMenuItemsOf({ group: { id: 'ghost' }, prefs, groupTabs: [] });
  assert.equal(noTabs[2].disabled, true);
  assert.equal(noTabs[2].count, 0);
  assert.equal(noTabs[2].willVanish, false);
});

/* ---------------- 4. 渲染：一级分组菜单 ---------------- */

test('一级分组右键/键盘菜单：aria-label 分组操作、3 项 menuitem、不进滚动区、Escape 回焦点；触屏退化', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  const grp = findGrp(tree, '人设');
  assert.ok(grp, '一级分组人设存在');
  assert.equal(typeof grp.props.onContextMenu, 'function');
  assert.equal(typeof grp.props.onKeyDown, 'function');
  const anchor = s.anchorEl('人设', 'roost-grp');
  const { ev, state } = ctxEvent(anchor, 150, 110);
  grp.props.onContextMenu(ev);
  assert.equal(state.prevented, true);
  tree = await s.render();
  const menu = findMenu(tree);
  assert.ok(menu, '右键后出现菜单');
  assert.equal(menu.props['aria-label'], '分组操作');
  assert.match(menu.props.className, /roost-ctx-menu/);
  assert.equal(findMenuItems(tree).length, 3);
  assert.deepEqual(findMenuItems(tree).map((n) => n.props['data-action']), ['manage', 'resetOrder', 'hideGroup']);
  assert.deepEqual(findMenuItems(tree).map(textOf), ['去个性化管理本组', '重置本组顺序', '隐藏本组页签']);
  for (const it of findMenuItems(tree)) {
    assert.equal(it.type, 'button');
    assert.equal(it.props.type, 'button');
    assert.equal(it.props.role, 'menuitem');
    assert.notEqual(it.props.role, 'tab');
  }
  assert.equal(nodesWith(menu, (n) => n.props?.role === 'tab').length, 0, '菜单不含 role=tab');
  const body = findScrollBody(tree);
  assert.equal(isDescendant(body, menu), false, '菜单挂根节点层，不进滚动区');
  assert.equal(menuActionItem(tree, 'resetOrder').props['aria-disabled'], 'true', '无自定义顺序：重置项 aria-disabled');
  assert.match(menuActionItem(tree, 'resetOrder').props.title, /本组尚未自定义顺序/);
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'manage', '打开后焦点落第一个可用项');

  /* 分组菜单打开不改当前 tab */
  assert.equal(store['roost.tab'], 'mood');
  /* Escape 关闭并焦点还给分组按钮 */
  menu.props.onKeyDown({ key: 'Escape', preventDefault() {} });
  tree = await s.render();
  assert.equal(findMenu(tree), undefined);
  assert.equal(s.doc.activeElement, anchor, 'Escape 焦点回触发分组');

  /* 键盘 ContextMenu / Shift+F10 也能打开分组菜单 */
  const keyAnchor = s.anchorEl('人设', 'roost-grp');
  const k1 = ctxEvent(keyAnchor);
  grp.props.onKeyDown({ key: 'ContextMenu', currentTarget: keyAnchor, preventDefault: k1.ev.preventDefault });
  assert.equal(k1.state.prevented, true);
  tree = await s.render();
  assert.equal(findMenu(tree)?.props['aria-label'], '分组操作');
  findMenu(tree).props.onKeyDown({ key: 'Escape', preventDefault() {} });
  tree = await s.render();
  const k2 = ctxEvent(keyAnchor);
  findGrp(tree, '人设').props.onKeyDown({ key: 'F10', shiftKey: true, currentTarget: keyAnchor, preventDefault: k2.ev.preventDefault });
  assert.equal(k2.state.prevented, true);
  tree = await s.render();
  assert.equal(findMenu(tree)?.props['aria-label'], '分组操作');

  /* 外部 pointerdown 关闭（分组菜单同一套监听清理） */
  assert.equal((s.doc._listeners.pointerdown || []).length, 1);
  (s.doc._listeners.pointerdown || [])[0].fn({ target: makeEl({ type: 'div', props: {} }, s.doc) });
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, '外部 pointerdown 关闭');
  assert.equal((s.doc._listeners.pointerdown || []).length, 0, '关闭后清理 pointerdown');

  /* 触屏退化：分组右键/键盘都不弹、不 preventDefault、不报错 */
  const touch = await createSession({ tab: 'mood', coarse: true });
  let tTree = await touch.render();
  const tGrp = findGrp(tTree, '人设');
  const te = ctxEvent(touch.anchorEl('人设', 'roost-grp'));
  assert.doesNotThrow(() => tGrp.props.onContextMenu(te.ev));
  assert.equal(te.state.prevented, false, '触屏不拦截原生右键');
  let tKeyPrevented = false;
  assert.doesNotThrow(() => tGrp.props.onKeyDown({ key: 'ContextMenu', currentTarget: touch.anchorEl('人设', 'roost-grp'), preventDefault() { tKeyPrevented = true; } }));
  assert.equal(tKeyPrevented, false);
  tTree = await touch.render();
  assert.equal(findMenu(tTree), undefined, '触屏不显示菜单');
});

test('manage：关闭菜单并跳个性化页，initialGroup 定为本组', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  menuActionItem(tree, 'manage').props.onClick();
  tree = await s.render();
  assert.equal(store['roost.tab'], 'personalize', '切到个性化页');
  assert.equal(findMenu(tree), undefined, '菜单关闭');
  const el = nodesWith(tree, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.ok(el, '个性化页组件节点已渲染');
  assert.equal(el.props.initialGroup, 'self', 'initialGroup=人设组');

  /* 群与频道组（channel）同样传组 id */
  const s2 = await createSession({ tab: 'ch-home' });
  let t2 = await s2.render();
  findGrp(t2, '群与频道').props.onContextMenu(ctxEvent(s2.anchorEl('群与频道', 'roost-grp')).ev);
  t2 = await s2.render();
  menuActionItem(t2, 'manage').props.onClick();
  t2 = await s2.render();
  assert.equal(store['roost.tab'], 'personalize');
  const el2 = nodesWith(t2, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.equal(el2.props.initialGroup, 'channel');
});

test('resetOrder：只删本组 order[groupId]，其它组保留；导航回到声明序', async () => {
  const uiPref = {
    hidden: [], order: { self: ['mood', 'her'], mods: ['ext:evil'] },
    accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false,
  };
  const s = await createSession({ tab: 'mood', uiPref });
  let tree = await s.render();
  /* self 组当前顺序：mood 在前 */
  assert.equal(subTabLabels(tree)[0], '心情', '自定义 order 生效');
  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  const btn = menuActionItem(tree, 'resetOrder');
  assert.equal(btn.props['aria-disabled'], undefined, '有 order[self] 可用');
  btn.props.onClick();
  tree = await s.render();
  assert.equal(getPrefs().order?.self, undefined, 'self 键被删');
  assert.deepEqual(getPrefs().order?.mods, ['ext:evil'], '其它组 order 保留');
  assert.equal(subTabLabels(tree)[0], '人格', '导航回声明序（人格首位）');
  assert.match(toastText(tree), /已重置本组顺序/);
  assert.equal(findMenu(tree), undefined);
});

test('hideGroup 部分隐藏（保留保护页）：只写非保护可见页、不弹确认、组仍在', async () => {
  const s = await createSession({ tab: 'overview' });
  let tree = await s.render();
  findGrp(tree, '概览').props.onContextMenu(ctxEvent(s.anchorEl('概览', 'roost-grp')).ev);
  tree = await s.render();
  const btn = menuActionItem(tree, 'hideGroup');
  assert.equal(btn.props['aria-disabled'], undefined, '有可隐藏页（设置总览）');
  btn.props.onClick();
  tree = await s.render();
  assert.equal(findModal(tree), undefined, '不会整组消失→不弹确认');
  assert.deepEqual(getPrefs().hidden, ['summary'], '只隐藏非保护页 summary');
  assert.equal(getPrefs().hidden.includes('overview'), false);
  assert.equal(getPrefs().hidden.includes('personalize'), false);
  assert.ok(groupLabels(tree).includes('概览'), '保护页仍在→组仍渲染');
  assert.ok(subTabLabels(tree).includes('设置总览') === false, '被隐藏页从二级行消失');
  assert.ok(subTabLabels(tree).includes('概览') && subTabLabels(tree).includes('个性化'));
  assert.match(toastText(tree), /已隐藏本组 1 个页签（保护页保留）；可在个性化页恢复/);
});

test('hideGroup 整组将消失：先 ConfirmModal；取消零改动，确认后组消失但个性化可逐页恢复', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  const allSelf = ['her', 'talk', 'profile', 'mood', 'awake', 'autotelic', 'memory', 'people'];

  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  menuActionItem(tree, 'hideGroup').props.onClick();
  tree = await s.render();
  /* 点击后菜单关，确认弹窗出现 */
  assert.equal(findMenu(tree), undefined, '整组隐藏点击后先关菜单');
  let modal = findModal(tree);
  assert.ok(modal, '整组将消失必须先弹 ConfirmModal');
  assert.match(textOf(modal), /隐藏整组页签？/);
  assert.match(textOf(modal), /隐藏后本组将从导航消失，可在 概览 → 个性化 里恢复/);
  assert.match(textOf(modal), /8 个非保护页签/);
  assert.deepEqual(getPrefs().hidden, [], '确认前零改动（hidden 未写）');
  assert.ok(groupLabels(tree).includes('人设'), '确认前组仍在');

  /* 取消：模态关闭、hidden 仍为空 */
  buttonByText(modal, '取消').props.onClick();
  tree = await s.render();
  assert.equal(findModal(tree), undefined, '取消关闭弹窗');
  assert.deepEqual(getPrefs().hidden, [], '取消零改动');
  assert.ok(groupLabels(tree).includes('人设'));
  assert.equal(subTabLabels(tree)[0], '人格', '取消不改导航顺序');

  /* 重新打开并确认 */
  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  menuActionItem(tree, 'hideGroup').props.onClick();
  tree = await s.render();
  modal = findModal(tree);
  assert.ok(modal);
  buttonByText(modal, '隐藏本组').props.onClick();
  tree = await s.render();
  assert.equal(findModal(tree), undefined, '确认后弹窗关闭');
  assert.deepEqual(getPrefs().hidden, allSelf, '确认后把本组全部可见非保护页写入 hidden');
  assert.equal(groupLabels(tree).includes('人设'), false, '整组消失，不再有组按钮');
  assert.equal(findGrp(tree, '人设'), undefined);
  assert.equal(subTabLabels(tree).includes('心情'), false);
  assert.match(toastText(tree), /已隐藏本组 8 个页签（保护页保留）；可在个性化页恢复/);
  /* 当前页（心情）被隐藏：正文仍渲染，位置标记出现 */
  assert.ok(findScrollBody(tree), '当前页正文仍在');
  const marker = nodesWith(tree, (n) => n.props?.className === 'roost-nav-current')[0];
  assert.ok(marker, '隐藏后当前位置标记出现');
  assert.match(textOf(marker), /心情（已隐藏）/);

  /* 个性化页仍能进：点概览组再点个性化页，组切换与隐藏页开关都在，可逐页恢复 */
  findGrp(tree, '概览').props.onClick();
  tree = await s.render();
  assert.equal(findTab(tree, '概览')?.props['data-on'], '1', '概览组不回首屏? 点概览组按既有人设回 overview');
  const perTab = findTab(tree, '个性化');
  assert.ok(perTab, '个性化页签（保护页）仍在');
  perTab.props.onClick();
  tree = await s.render();
  assert.equal(store['roost.tab'], 'personalize');
  const pNode = nodesWith(tree, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.ok(pNode, '个性化页渲染');
  /* 直接展开个性化页（plain 假 React 不跑 effect，但按钮树完整） */
  const { mod: plainMod } = loadPlainModule();
  let pTree = null;
  let captured = null;
  const prefsNow = JSON.parse(store['roost.ui.v1']);
  pTree = plainMod.PersonalizeTab({
    uiPref: prefsNow,
    setPrefs: (fn) => { captured = typeof fn === 'function' ? fn(prefsNow) : fn; },
    toast: () => {},
    extPages: [],
    initialGroup: 'self',
    rootRef: { current: null },
    pinned: [],
    onTogglePin: () => {},
  });
  const groupBtns = nodesWith(pTree, (n) => n.type === 'button' && textOf(n) === '人设');
  assert.equal(groupBtns.length, 1, '个性化页一级组切换仍列出「人设」');
  const hiddenSwitch = nodesWith(pTree, (n) => n.props?.label === '心情显示')[0];
  assert.ok(hiddenSwitch, '隐藏页的显示开关仍在');
  assert.equal(hiddenSwitch.props.on, false, '开关显示已隐藏');
  hiddenSwitch.props.onToggle();
  assert.ok(captured, '点击开关调用 setPrefs');
  assert.equal(captured.hidden.includes('mood'), false, '个性化页可恢复「心情」');
  assert.equal(captured.hidden.length, allSelf.length - 1, '只恢复了一页，其余保持隐藏');
});

test('分组菜单：清空/整组隐藏保留固定关系（隐藏优先）；菜单项 role=tab 不污染', async () => {
  /* 固定整组后整组隐藏：pins 保留；保护页组（概览）部分隐藏也保留 pins */
  const s = await createSession({ tab: 'mood', pins: { v: 1, pinned: ['mood', 'people'] } });
  let tree = await s.render();
  assert.equal(subTabLabels(tree)[0], '心情');
  assert.equal(subTabLabels(tree)[1], '人物');
  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  menuActionItem(tree, 'hideGroup').props.onClick();
  tree = await s.render();
  buttonByText(findModal(tree), '隐藏本组').props.onClick();
  tree = await s.render();
  assert.deepEqual(getPinsRaw(), { v: 1, pinned: ['mood', 'people'] }, '整组隐藏保留 pins（不自动删）');
  assert.ok(getPrefs().hidden.includes('mood') && getPrefs().hidden.includes('people'));

  /* 保护页组（概览）隐藏 summary：pins 对概览/个性化保留 */
  const s2 = await createSession({ tab: 'overview', pins: { v: 1, pinned: ['overview', 'personalize'] } });
  let t2 = await s2.render();
  assert.deepEqual(subTabLabels(t2), ['概览', '个性化', '设置总览'], '保护页固定块在前');
  findGrp(t2, '概览').props.onContextMenu(ctxEvent(s2.anchorEl('概览', 'roost-grp')).ev);
  t2 = await s2.render();
  menuActionItem(t2, 'hideGroup').props.onClick();
  t2 = await s2.render();
  assert.equal(findModal(t2), undefined);
  assert.deepEqual(getPrefs().hidden, ['summary']);
  assert.deepEqual(getPinsRaw(), { v: 1, pinned: ['overview', 'personalize'] });
  assert.deepEqual(subTabLabels(t2), ['概览', '个性化'], '固定保护页仍在且保持固定块');
});

test('分组菜单键盘焦点循环 / 滚动与切页关闭 / 触屏走个性化页完备（菜单不弹）', async () => {
  const s = await createSession({ tab: 'mood', uiPref: { hidden: [], order: { self: ['mood'] }, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false } });
  let tree = await s.render();
  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  const menu = findMenu(tree);
  assert.ok(menu);
  /* 三项都可用：方向键循环到 End/Home */
  const kd = menu.props.onKeyDown;
  kd({ key: 'End', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'hideGroup', 'End 到最后可用项');
  kd({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'manage', 'ArrowDown 循环回首项');
  kd({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'hideGroup', 'ArrowUp 反向循环');
  kd({ key: 'Home', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'manage');
  /* 滚动容器 scroll 关闭 */
  (s.scrollEl._listeners.scroll || []).slice().forEach((fn) => fn());
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, '滚动关闭分组菜单');
  assert.equal((s.win._listeners.blur || []).length, 0, '关闭后清理 window blur');
  /* 打开后点分组（切页）关闭 */
  findGrp(tree, '人设').props.onContextMenu(ctxEvent(s.anchorEl('人设', 'roost-grp')).ev);
  tree = await s.render();
  assert.ok(findMenu(tree));
  findGrp(tree, '人设').props.onClick();
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, '点分组（切页）关闭菜单');
});
