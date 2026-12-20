// U65-1 导航二级页签右键菜单（PR-A）：纯函数 + 渲染/事件/键盘/触屏/刷新。
//
// 不引 jsdom：沿用 client-render / client-effects 的假 React 思路，再补最小
// DOM 桩（document.activeElement / addEventListener / 元素 ref.focus），
// 让「打开→焦点进菜单→方向键→Escape 焦点回触发页签→外部点击/切页关闭」
// 整条链路在 Node 里真跑。
//
// 覆盖：
//   1. 纯函数：moveTabInGroup / navMenuItemsOf / menuPos；
//   2. 渲染与触发：右键 mood 出现 role=menu（5 个 menuitem），一级分组不弹；
//   3. 隐藏/恢复闭环 + 保护页不可隐藏；
//   4. 键盘与焦点：ContextMenu / Shift+F10 / Arrow 跳过禁用 / Escape 回焦点 /
//      外部 pointerdown / blur / resize / scroll / Tab / 切页关闭；
//   5. 组内排序：写 prefs.order[groupId]、导航顺序变化、边界禁用、
//      PersonalizeTab.move 与菜单共用 moveTabInGroup；
//   6. 触屏退化：COARSE_POINTER 为真时不弹、不 preventDefault、不报错；
//   7. 刷新此页：正文 key overview → overview:1、tab 不变；源码契约（B1 链接动作限定、改名/置顶/外跳不做）。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT_SRC = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

/* ---------------- 会重渲染的假 React + effect 清理 ---------------- */

function makeStatefulReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
  return {
    reset() {
      hooks.length = 0;
      cursor = 0;
      dirty = false;
      pending = [];
    },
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
          if (!Object.is(val, slot.v)) {
            slot.v = val;
            dirty = true;
          }
        }];
      },
      useEffect: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (!prev || !same(deps, prev.deps)) {
          /** 等价 React：依赖变了先执行上一次 cleanup，再排队新 effect */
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

/** 不跑状态的一次性假 React：纯函数 / 单组件直接调用用 */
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

/* ---------------- 环境桩：localStorage / fetch / document / window ---------------- */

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
  '/extensions/ui': { ok: true, pages: [] },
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

/** 最小 DOM 元素桩：ref 回调拿到的对象；focus 会改 document.activeElement */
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
    blur() {
      if (doc.activeElement === el) doc.activeElement = null;
    },
    getBoundingClientRect() {
      return el._rect || { left: 100, top: 40, right: 180, bottom: 70, width: 80, height: 30 };
    },
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    contains(target) {
      return target === el || el._desc.includes(target);
    },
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
  const win = {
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
  return win;
}

function loadClient(react, setupWin) {
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => {
        mod = cfg.factory((name) => (name === 'react' ? react : {}));
      },
    },
  };
  if (typeof setupWin === 'function') setupWin(win);
  globalThis.__roostClientWindow = win;
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(win);
  return { mod, win };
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
const findScrollBody = (tree) => nodesWith(tree, (n) => String(n.props?.className || '').includes('roost-scroll-body'))[0];
const subTabLabels = (tree) => nodesWith(tree, (n) => n.props?.className === 'roost-tab').map(textOf);
const isDescendant = (parent, child) => {
  let hit = false;
  walkTree(parent, (n) => { if (n === child) hit = true; });
  return hit;
};

/** 给整棵树里带 ref 的宿主节点挂元素桩（等价 React commit 阶段设置 ref） */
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

function resetStore(tab, uiPref) {
  for (const k of Object.keys(store)) delete store[k];
  store['roost.tab'] = tab;
  /** 关掉概览/排障的 3s 日志轮询：测试不 unmount 组件，留着会让进程退不出去 */
  store['roost.logs.auto'] = '0';
  if (uiPref) store['roost.ui.v1'] = JSON.stringify(uiPref);
}

async function createSession({ tab = 'mood', uiPref = null, coarse = false } = {}) {
  resetStore(tab, uiPref);
  const rt = makeStatefulReact();
  const doc = makeDoc();
  globalThis.document = doc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  const baseWin = makeWin(coarse);
  const { mod, win } = loadClient(rt.React, (w) => {
    w.innerWidth = baseWin.innerWidth;
    w.innerHeight = baseWin.innerHeight;
    w._listeners = baseWin._listeners;
    w.addEventListener = baseWin.addEventListener;
    w.removeEventListener = baseWin.removeEventListener;
    w.matchMedia = baseWin.matchMedia;
  });
  const session = {
    mod, rt, doc, win,
    itemEls: {},
    menuEl: null,
    scrollEl: null,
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
    /** 造一个可聚焦、带 rect 的触发元素桩 */
    anchorEl(label = 'mood') {
      const el = makeEl({ type: 'button', props: { className: 'roost-tab', children: [label] } }, doc);
      el._rect = { left: 100, top: 200, right: 180, bottom: 230, width: 80, height: 30 };
      return el;
    },
    subTab(label, tree) {
      return findTab(tree, label);
    },
    tabLabelOf(tree, label) {
      return findTab(tree, label);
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

const getPrefs = () => JSON.parse(store['roost.ui.v1'] || '{}');
const menuActionItem = (tree, action) =>
  findMenuItems(tree).find((n) => n.props['data-action'] === action);

/* ---------------- 1. 纯函数 ---------------- */

test('纯函数：navMenuItemsOf 项序列 / 保护页与边界禁用，moveTabInGroup 与 menuPos', () => {
  resetStore('mood');
  const win = makeWin(false);
  const plain = makePlainReact();
  let mod = null;
  win.__ModuleLoader__ = { load: (cfg) => { mod = cfg.factory((n) => (n === 'react' ? plain.React : {})); } };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(win);
  assert.equal(typeof mod.navMenuItemsOf, 'function', '需导出 navMenuItemsOf 给单测');
  assert.equal(typeof mod.moveTabInGroup, 'function', '需导出 moveTabInGroup 给单测');
  assert.equal(typeof mod.menuPos, 'function', '需导出 menuPos 给单测');

  const selfTabs = [
    ['her', '人格'], ['talk', '聊天'], ['profile', '资料'], ['mood', '心情'],
    ['awake', '主动搭话'], ['autotelic', '自驱'], ['memory', '记忆'], ['people', '人物'],
  ];
  const prefs = { hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false };
  const loc = { origin: 'https://panel.example', pathname: '/app/Harness/dsh/' };

  const current = mod.navMenuItemsOf({ tabId: 'mood', groupId: 'self', prefs, groupTabs: selfTabs, activeTab: 'mood', loc });
  assert.deepEqual(current.map((x) => x.id),
    ['refresh', 'up', 'down', 'copylink', 'opentab', 'rename', 'pin', 'hide', 'personalize']);
  assert.deepEqual(current.map((x) => x.label),
    ['刷新此页', '上移', '下移', '复制链接', '在新标签页打开', '重命名…', '固定到组顶', '隐藏此页', '去个性化管理']);
  for (const it of current) assert.equal(it.disabled, false, `${it.id} 在当前页中间位置应可用`);

  const nonCurrent = mod.navMenuItemsOf({ tabId: 'mood', groupId: 'self', prefs, groupTabs: selfTabs, activeTab: 'her', loc });
  assert.deepEqual(nonCurrent.map((x) => x.id),
    ['up', 'down', 'copylink', 'opentab', 'rename', 'pin', 'hide', 'personalize'], '非当前页不出现刷新此页');

  /* U65 B3 固定态：已固定给取消固定且 up/down 用分段边界 reason */
  const pinnedPrefs = { ...prefs, order: { self: ['mood', 'her'] } };
  const pinnedItems = mod.navMenuItemsOf({
    tabId: 'mood', groupId: 'self', prefs: pinnedPrefs, groupTabs: selfTabs, activeTab: 'mood', pinned: ['mood'],
  });
  assert.deepEqual(pinnedItems.map((x) => x.id),
    ['refresh', 'up', 'down', 'copylink', 'opentab', 'rename', 'unpin', 'hide', 'personalize']);
  assert.equal(pinnedItems.find((x) => x.id === 'up').disabled, true, '固定块首 up 禁用');
  assert.match(pinnedItems.find((x) => x.id === 'up').reason, /固定区内已在最前/);
  assert.equal(pinnedItems.find((x) => x.id === 'down').disabled, true, '固定块只有一个且下面是未固定页时 down 禁用');
  assert.match(pinnedItems.find((x) => x.id === 'down').reason, /下面是未固定页签/);
  const unpinnedAfterPin = mod.navMenuItemsOf({
    tabId: 'her', groupId: 'self', prefs: pinnedPrefs, groupTabs: selfTabs, activeTab: 'mood', pinned: ['mood'],
  });
  assert.equal(unpinnedAfterPin.find((x) => x.id === 'up').disabled, true, '非固定块首不能越过固定页');
  assert.match(unpinnedAfterPin.find((x) => x.id === 'up').reason, /上面是固定页签/);

  const hiddenPrefs = { ...prefs, hidden: ['mood'] };
  const hiddenItems = mod.navMenuItemsOf({
    tabId: 'mood', groupId: 'self', prefs: hiddenPrefs, groupTabs: selfTabs.filter(([id]) => id !== 'mood'), activeTab: 'mood', loc,
  });
  assert.deepEqual(hiddenItems.map((x) => x.id), ['unhide', 'copylink', 'opentab', 'personalize'],
    '隐藏页当前标记：恢复显示 + 链接两项 + 去个性化管理');
  assert.ok(hiddenItems.some((x) => x.id === 'unhide' && x.label === '恢复显示' && !x.disabled),
    '隐藏页当前标记要出现可用的「恢复显示」');
  assert.equal(hiddenItems.some((x) => x.id === 'hide'), false, '已隐藏不再给隐藏项');
  assert.equal(hiddenItems.some((x) => x.id === 'refresh'), false, '隐藏标记不提供刷新');

  const prot = mod.navMenuItemsOf({
    tabId: 'caps', groupId: 'power', prefs,
    groupTabs: [['caps', '权限'], ['model', '模型'], ['deps', '依赖']], activeTab: 'caps', loc,
  });
  const hideItem = prot.find((x) => x.id === 'hide');
  assert.equal(hideItem.disabled, true, '保护页不能隐藏');
  assert.match(hideItem.reason, /不能隐藏/, '禁用原因要说明是恢复入口');
  assert.equal(prot.find((x) => x.id === 'up').disabled, true, '组首上移禁用');

  const last = mod.navMenuItemsOf({ tabId: 'people', groupId: 'self', prefs, groupTabs: selfTabs, activeTab: 'people', loc });
  assert.equal(last.find((x) => x.id === 'down').disabled, true, '组尾下移禁用');
  assert.equal(last.find((x) => x.id === 'up').disabled, false);
  const single = mod.navMenuItemsOf({ tabId: 'overview', groupId: 'home', prefs, groupTabs: [['overview', '概览']], activeTab: 'overview', loc });
  assert.equal(single.some((x) => x.id === 'up' || x.id === 'down'), false, '单页组不出现上移/下移');
  assert.equal(single.some((x) => x.id === 'pin'), false, '未固定时单页组不出现固定项');

  /* moveTabInGroup：换位、隐藏页接后、边界返回原引用 */
  const g = { id: 'self', tabs: selfTabs.map(([id]) => id) };
  const ids = g.tabs;
  const upMood = mod.moveTabInGroup(prefs, g, ids, 'mood', -1);
  assert.deepEqual(upMood.order.self, ['her', 'talk', 'mood', 'profile', 'awake', 'autotelic', 'memory', 'people']);
  assert.equal(upMood === prefs, false, '移动成功要返回新对象');
  assert.deepEqual(prefs.order, {}, '不能改原 prefs');
  const withHidden = mod.moveTabInGroup({ ...prefs, hidden: ['awake'], order: {} }, g, ids, 'people', -1);
  assert.deepEqual(withHidden.order.self,
    ['her', 'talk', 'profile', 'mood', 'autotelic', 'people', 'memory', 'awake'],
    '隐藏页不参与可见顺序、移动后接在末尾');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'her', -1) === prefs, true, '组首上移返回原引用');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'people', 1) === prefs, true, '组尾下移返回原引用');
  assert.equal(mod.moveTabInGroup(prefs, g, ids, 'ghost', 1) === prefs, true, '不在组内返回原引用');

  /* menuPos：常规点 / 右缘翻转 / 下缘翻上 / 统一视口夹取 */
  const vp = { width: 800, height: 600 };
  assert.deepEqual(mod.menuPos({ x: 100, y: 100 }, 180, 180, vp), { left: 100, top: 100 });
  const right = mod.menuPos({ x: 780, y: 100 }, 180, 180, vp);
  assert.ok(right.left <= 800 - 180 - 8, '靠右要翻到左侧/夹在视口内');
  const bottom = mod.menuPos({ x: 100, y: 590 }, 180, 180, vp);
  assert.ok(bottom.top <= 600 - 180 - 8, '靠下要翻到上方/夹在视口内');
  const rect = { left: 700, right: 760, top: 400, bottom: 430, width: 60, height: 30 };
  const fromRect = mod.menuPos(rect, 170, 180, vp);
  assert.equal(fromRect.left, 580, '键盘锚点靠右：以 right 对齐翻左');
  assert.equal(fromRect.top, 228, '键盘锚点靠下：翻到 top 上方');
});

test('PersonalizeTab：move 与菜单共用 moveTabInGroup，initialGroup 决定默认打开的组', () => {
  resetStore('personalize');
  const plain = makePlainReact();
  const win = makeWin(false);
  let mod = null;
  win.__ModuleLoader__ = { load: (cfg) => { mod = cfg.factory((n) => (n === 'react' ? plain.React : {})); } };
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(win);

  const slice = CLIENT_SRC.slice(CLIENT_SRC.indexOf('function PersonalizeTab'), CLIENT_SRC.indexOf('function PersonalizeTab') + 20000);
  assert.match(slice, /setPrefs\(\(prev\) => moveTabInGroup\(prev, g, groupIds, id, dir, pinSet\)\)/,
    'PersonalizeTab.move 必须调用共享纯函数（U65 B3 传入固定集，不许维护第二份 splice/order 逻辑）');
  assert.match(slice, /const \[editGroup, setEditGroup\] = useState\(\(\) => \(/, 'initialGroup 初始化要进 useState');

  plain.begin();
  const tree = mod.RoostPage();
  const el = nodesWith(tree, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.ok(el, '个性化页组件应出现在渲染树里');
  plain.begin();
  const sub = el.type({
    ...el.props,
    initialGroup: 'mods',
    uiPref: mod.readUiPref(),
    setPrefs: () => {},
    toast: () => {},
    extPages: [],
  });
  const groups = nodesWith(sub, (n) => n.type === 'button' && n.props?.['aria-pressed'] !== undefined && textOf(n) === '扩展');
  assert.ok(groups.length >= 1, '个性化页有一级组切换按钮');
  assert.equal(groups[0].props['data-on'], '1', '传 initialGroup=mods 时默认打开「扩展」组');
});

/* ---------------- 2. 渲染/触发 ---------------- */

test('渲染/触发：mood 页签右键出现 role=menu 含 9 个 menuitem，一级分组弹「分组操作」菜单', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  assert.equal(findMenu(tree), undefined, '初始不该有菜单');
  assert.equal(nodesWith(tree, (n) => n.props?.role === 'menu').length, 0);

  const mood = findTab(tree, '心情');
  assert.ok(mood, '当前组应有「心情」页签');
  assert.equal(typeof mood.props.onContextMenu, 'function', '二级页签要挂右键处理');
  assert.equal(typeof mood.props.onKeyDown, 'function', '二级页签要挂键盘菜单键');

  const anchor = s.anchorEl('心情');
  const { ev, state } = ctxEvent(anchor, 160, 96);
  mood.props.onContextMenu(ev);
  assert.equal(state.prevented, true, '桌面右键要 preventDefault');
  tree = await s.render();

  const menu = findMenu(tree);
  assert.ok(menu, '右键后应渲染 role=menu');
  assert.equal(menu.props['aria-label'], '页签操作');
  assert.match(menu.props.className, /roost-ctx-menu/);
  const items = findMenuItems(tree);
  assert.equal(items.length, 9, '9 项菜单（B1 链接 2 + B2 重命名 + B3 固定）');
  assert.deepEqual(items.map((n) => n.props['data-action']),
    ['refresh', 'up', 'down', 'copylink', 'opentab', 'rename', 'pin', 'hide', 'personalize']);
  assert.deepEqual(items.map(textOf),
    ['刷新此页', '上移', '下移', '复制链接', '在新标签页打开', '重命名…', '固定到组顶', '隐藏此页', '去个性化管理']);
  for (const it of items) {
    assert.equal(it.type, 'button');
    assert.equal(it.props.type, 'button');
    assert.notEqual(it.props.role, 'tab', '菜单项绝不能用 role=tab');
  }
  assert.equal(nodesWith(menu, (n) => n.props?.role === 'tab').length, 0, '菜单子树不含 role=tab');
  assert.equal(menu.props.style?.position, undefined, '定位走 CSS .roost-ctx-menu（fixed）+ left/top');
  assert.match(menu.props.style?.left || '', /^\d+px$/);
  assert.match(menu.props.style?.top || '', /^\d+px$/);

  // 菜单不能进滚动区
  const body = findScrollBody(tree);
  assert.ok(body, '正文滚动容器存在');
  assert.equal(isDescendant(body, menu), false, '菜单必须挂在根节点层，不进 .roost-scroll-body');

  // 一级分组：U65 B3 起挂右键/键盘菜单，aria-label 为「分组操作」，菜单项仍是 menuitem
  const grp = findGrp(tree, '人设');
  assert.ok(grp, '一级分组存在');
  assert.equal(typeof grp.props.onContextMenu, 'function', '一级 .roost-grp 挂右键（分组操作）');
  assert.equal(typeof grp.props.onKeyDown, 'function', '一级 .roost-grp 挂键盘菜单键');
  const gEnter = ctxEvent(s.anchorEl('人设'), 140, 100);
  grp.props.onContextMenu(gEnter.ev);
  assert.equal(gEnter.state.prevented, true, '分组右键也要 preventDefault');
  tree = await s.render();
  const gMenu = findMenu(tree);
  assert.ok(gMenu, '一级分组右键应渲染菜单');
  assert.equal(gMenu.props['aria-label'], '分组操作');
  assert.deepEqual(findMenuItems(tree).map((n) => n.props['data-action']), ['manage', 'resetOrder', 'hideGroup']);
  assert.deepEqual(findMenuItems(tree).map(textOf), ['去个性化管理本组', '重置本组顺序', '隐藏本组页签']);
  assert.equal(nodesWith(gMenu, (n) => n.props?.role === 'tab').length, 0, '分组菜单也不含 role=tab');
  // Escape 关闭并把焦点还给分组按钮
  gMenu.props.onKeyDown({ key: 'Escape', preventDefault() {} });
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, 'Escape 关闭分组菜单');
});

/* ---------------- 3. 隐藏 / 恢复闭环 + 保护页 ---------------- */

test('隐藏/恢复：写 hidden、导航消失、当前标记出「恢复显示」，保护页不可隐藏', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  const mood = findTab(tree, '心情');
  const anchor = s.anchorEl('心情');
  mood.props.onContextMenu(ctxEvent(anchor).ev);
  tree = await s.render();
  const hideBtn = menuActionItem(tree, 'hide');
  assert.ok(hideBtn, '有隐藏此页');
  hideBtn.props.onClick();
  tree = await s.render();

  assert.deepEqual(getPrefs().hidden, ['mood'], '偏好 hidden 要写入 mood');
  assert.deepEqual(JSON.parse(store['roost.ui.v1']).hidden, ['mood'], 'localStorage roost.ui.v1 同步');
  assert.equal(subTabLabels(tree).includes('心情'), false, '隐藏后导航不再有心情页签');
  assert.ok(findScrollBody(tree), '当前页不跳走，正文还在');
  const marker = nodesWith(tree, (n) => n.props?.className === 'roost-nav-current')[0];
  assert.ok(marker, '隐藏当前页要有位置标记');
  assert.match(textOf(marker), /心情（已隐藏）/);
  assert.equal(typeof marker.props.onContextMenu, 'function', '隐藏当前标记也要挂右键菜单');

  const markerEl = s.anchorEl('心情（已隐藏）');
  marker.props.onContextMenu(ctxEvent(markerEl).ev);
  tree = await s.render();
  const unhideBtn = menuActionItem(tree, 'unhide');
  assert.ok(unhideBtn, '隐藏标记右键应出现「恢复显示」');
  assert.equal(textOf(unhideBtn), '恢复显示');
  assert.equal(findMenuItems(tree).length, 4, '隐藏标记：恢复显示 + 复制链接 / 在新标签页打开 + 去个性化管理');
  assert.deepEqual(findMenuItems(tree).map((n) => n.props['data-action']),
    ['unhide', 'copylink', 'opentab', 'personalize']);
  unhideBtn.props.onClick();
  tree = await s.render();
  assert.deepEqual(getPrefs().hidden, [], '恢复显示要从 hidden 移除');
  assert.ok(subTabLabels(tree).includes('心情'), '恢复后心情回到导航');
  assert.equal(findMenu(tree), undefined, '执行动作后菜单关闭');

  /* 保护页：隐藏项 aria-disabled=true 且点击无变化 */
  const s2 = await createSession({ tab: 'caps' });
  let t2 = await s2.render();
  const caps = findTab(t2, '权限');
  caps.props.onContextMenu(ctxEvent(s2.anchorEl('权限')).ev);
  t2 = await s2.render();
  const capHide = menuActionItem(t2, 'hide');
  assert.ok(capHide, '保护页仍显示隐藏项（说明原因）');
  assert.equal(capHide.props['aria-disabled'], 'true', '保护页隐藏项 aria-disabled=true');
  assert.equal(capHide.props.tabIndex, -1, '禁用项 tabIndex=-1');
  assert.match(capHide.props.title, /不能隐藏/);
  capHide.props.onClick();
  t2 = await s2.render();
  assert.deepEqual(getPrefs().hidden, [], '点保护页隐藏项不能改 hidden');
  assert.ok(subTabLabels(t2).includes('权限'));
});

/* ---------------- 4. 键盘与焦点 ---------------- */

test('键盘与焦点：ContextMenu/Shift+F10 打开、方向键跳过禁用、Escape 回焦点、外部/滚动/切页关闭', async () => {
  const s = await createSession({ tab: 'her' });
  let tree = await s.render();
  const her = findTab(tree, '人格');
  assert.ok(her, '人设组当前页应为「人格」');
  const anchor = s.anchorEl('人格');
  assert.equal(typeof anchor.focus, 'function');

  // ContextMenu 键打开；焦点进第一个可用项 refresh（up 是禁用项）
  const k1 = ctxEvent(anchor);
  her.props.onKeyDown({ key: 'ContextMenu', currentTarget: anchor, preventDefault: k1.ev.preventDefault });
  assert.equal(k1.state.prevented, true);
  tree = await s.render();
  let menu = findMenu(tree);
  assert.ok(menu, 'ContextMenu 键应打开菜单');
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'refresh', '打开后焦点在第一个可用项');
  assert.equal(s.doc._listeners.pointerdown?.length, 1, 'menu 打开时挂 pointerdown 捕获监听');
  assert.equal((s.win._listeners.blur || []).length, 1, '挂 window blur');
  assert.equal((s.win._listeners.resize || []).length, 1, '挂 window resize');
  assert.equal((s.scrollEl._listeners.scroll || []).length, 1, '挂滚动容器 scroll');

  assert.equal(menuActionItem(tree, 'up').props['aria-disabled'], 'true', '组首 up 禁用');
  assert.equal(menuActionItem(tree, 'up').props.tabIndex, -1);

  // ArrowDown 跳过禁用项 up，落到 down
  const down = menu.props.onKeyDown;
  down({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'down', 'ArrowDown 跳过禁用项');
  down({ key: 'End', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'personalize', 'End 到最后一个可用项');
  down({ key: 'ArrowDown', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'refresh', 'ArrowDown 循环回第一个可用项');
  down({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'personalize', 'ArrowUp 反向循环');
  down({ key: 'Home', preventDefault() {} });
  assert.equal(s.doc.activeElement?.props?.['data-action'], 'refresh', 'Home 回第一个可用项');

  // Escape 关闭并把焦点还给触发页签
  let escPrevented = false;
  down({ key: 'Escape', preventDefault() { escPrevented = true; } });
  assert.equal(escPrevented, true);
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, 'Escape 关闭菜单');
  assert.equal(s.doc.activeElement, anchor, 'Escape 后焦点回到触发页签');
  assert.equal((s.doc._listeners.pointerdown || []).length, 0, '关闭后清理 pointerdown 监听');
  assert.equal((s.win._listeners.blur || []).length, 0, '关闭后清理 blur 监听');
  assert.equal((s.win._listeners.resize || []).length, 0, '关闭后清理 resize 监听');
  assert.equal((s.scrollEl._listeners.scroll || []).length, 0, '关闭后清理 scroll 监听');

  // Shift+F10 也能打开
  const k2 = ctxEvent(anchor);
  her.props.onKeyDown({ key: 'F10', shiftKey: true, currentTarget: anchor, preventDefault: k2.ev.preventDefault });
  assert.equal(k2.state.prevented, true);
  tree = await s.render();
  assert.ok(findMenu(tree), 'Shift+F10 应打开菜单');

  // 外部 pointerdown 关闭
  const pdowns = (s.doc._listeners.pointerdown || []).map((x) => x.fn);
  assert.equal(pdowns.length, 1);
  pdowns[0]({ target: makeEl({ type: 'div', props: {} }, s.doc) });
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, '菜单外 pointerdown 关闭');

  // blur / resize / 滚动容器 scroll 都关闭
  for (const kind of ['blur', 'resize', 'scroll']) {
    tree = await s.render();
    const tab = findTab(tree, '人格');
    tab.props.onContextMenu(ctxEvent(anchor).ev);
    tree = await s.render();
    assert.ok(findMenu(tree), `重开菜单（测 ${kind}）`);
    if (kind === 'scroll') (s.scrollEl._listeners.scroll || []).slice().forEach((fn) => fn());
    else (s.win._listeners[kind] || []).slice().forEach((fn) => fn());
    tree = await s.render();
    assert.equal(findMenu(tree), undefined, `${kind} 应关闭菜单`);
  }

  // Tab 键关闭
  tree = await s.render();
  findTab(tree, '人格').props.onContextMenu(ctxEvent(anchor).ev);
  tree = await s.render();
  findMenu(tree).props.onKeyDown({ key: 'Tab' });
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, 'Tab 键关闭菜单');

  // 切 tab 关闭
  findTab(tree, '人格').props.onContextMenu(ctxEvent(anchor).ev);
  tree = await s.render();
  assert.ok(findMenu(tree));
  const talk = findTab(tree, '聊天');
  talk.props.onClick();
  tree = await s.render();
  assert.equal(findMenu(tree), undefined, '切换 tab 自动关闭菜单');
  assert.equal(findTab(tree, '聊天').props['data-on'], '1', '已切到「聊天」');
});

/* ---------------- 5. 组内排序 ---------------- */

test('组内排序：上移写 prefs.order 且导航顺序变化；到顶禁用点击不变', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  const before = subTabLabels(tree);
  const moodIdx = before.indexOf('心情');
  assert.ok(moodIdx > 0, '心情不在首位才有上移空间');

  const mood = findTab(tree, '心情');
  mood.props.onContextMenu(ctxEvent(s.anchorEl('心情')).ev);
  tree = await s.render();
  const up = menuActionItem(tree, 'up');
  assert.equal(up.props['aria-disabled'], undefined);
  up.props.onClick();
  tree = await s.render();

  const order = getPrefs().order?.self;
  assert.ok(Array.isArray(order), '上移要写 prefs.order.self');
  const after = subTabLabels(tree);
  assert.equal(after.indexOf('心情'), moodIdx - 1, '导航「心情」前进一位');
  assert.ok(order.indexOf('mood') < order.indexOf('profile'), 'order 里 mood 排到 profile 前');
  assert.equal(after.length, before.length, '页签数量不变');

  /* 组首：up 禁用，点它不写 order、顺序不变 */
  const s2 = await createSession({ tab: 'her' });
  let t2 = await s2.render();
  const firstBefore = subTabLabels(t2);
  const her = findTab(t2, '人格');
  her.props.onContextMenu(ctxEvent(s2.anchorEl('人格')).ev);
  t2 = await s2.render();
  const up2 = menuActionItem(t2, 'up');
  assert.equal(up2.props['aria-disabled'], 'true', '组首上移 aria-disabled=true');
  assert.equal(up2.props.tabIndex, -1);
  up2.props.onClick();
  t2 = await s2.render();
  assert.deepEqual(subTabLabels(t2), firstBefore, '到顶点击不改变顺序');
  assert.equal(getPrefs().order?.self, undefined, '到顶点击不写 order');
});

/* ---------------- 6. 去个性化管理 ---------------- */

test('去个性化管理：菜单跳到个性化页并把 initialGroup 定在该页签所属组', async () => {
  const s = await createSession({ tab: 'mood' });
  let tree = await s.render();
  findTab(tree, '心情').props.onContextMenu(ctxEvent(s.anchorEl('心情')).ev);
  tree = await s.render();
  const item = menuActionItem(tree, 'personalize');
  assert.ok(item, '菜单有去个性化管理');
  assert.equal(textOf(item), '去个性化管理');
  item.props.onClick();
  tree = await s.render();
  assert.equal(store['roost.tab'], 'personalize', '应切到个性化页');
  assert.equal(findMenu(tree), undefined, '点击动作后菜单关闭');
  const el = nodesWith(tree, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.ok(el, '个性化页已渲染');
  assert.equal(el.props.initialGroup, 'self', '心情在人设组：initialGroup 应为 self');

  const s2 = await createSession({ tab: 'ch-home' });
  let t2 = await s2.render();
  findTab(t2, '频道总览').props.onContextMenu(ctxEvent(s2.anchorEl('频道总览')).ev);
  t2 = await s2.render();
  menuActionItem(t2, 'personalize').props.onClick();
  t2 = await s2.render();
  assert.equal(store['roost.tab'], 'personalize');
  const el2 = nodesWith(t2, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.equal(el2.props.initialGroup, 'channel', '频道总览在群与频道组：initialGroup 应为 channel');
});

/* ---------------- 7. 触屏退化 ---------------- */

test('触屏退化：COARSE_POINTER 为真时不弹菜单、不 preventDefault、不报错；桌面正常', async () => {
  const touch = await createSession({ tab: 'mood', coarse: true });
  let tree = await touch.render();
  const mood = findTab(tree, '心情');
  const { ev, state } = ctxEvent(touch.anchorEl('心情'));
  assert.doesNotThrow(() => mood.props.onContextMenu(ev));
  assert.equal(state.prevented, false, '触屏不拦截原生右键（不弹出自定义菜单）');
  tree = await touch.render();
  assert.equal(findMenu(tree), undefined, '触屏不显示自定义菜单');

  let keyPrevented = false;
  assert.doesNotThrow(() => mood.props.onKeyDown({
    key: 'ContextMenu', currentTarget: touch.anchorEl('心情'),
    preventDefault() { keyPrevented = true; },
  }));
  assert.equal(keyPrevented, false);
  tree = await touch.render();
  assert.equal(findMenu(tree), undefined);

  const desktop = await createSession({ tab: 'mood', coarse: false });
  let dTree = await desktop.render();
  findTab(dTree, '心情').props.onContextMenu(ctxEvent(desktop.anchorEl('心情')).ev);
  dTree = await desktop.render();
  assert.ok(findMenu(dTree), '桌面同样操作正常弹出菜单');
});

/* ---------------- 7. 刷新与源码契约 ---------------- */

test('刷新此页：正文 key overview → overview:1 且 tab 不变；源码契约：B1 链接动作 + B2 重命名限定（置顶/分组菜单不做）', async () => {
  const s = await createSession({ tab: 'overview' });
  let tree = await s.render();
  let body = findScrollBody(tree);
  assert.equal(body.props.key, 'overview', '初始正文 key 为 tab');
  const overview = findTab(tree, '概览');
  assert.ok(overview, '概览组二级页签存在');
  overview.props.onContextMenu(ctxEvent(s.anchorEl('概览')).ev);
  tree = await s.render();
  const refresh = menuActionItem(tree, 'refresh');
  assert.ok(refresh, '当前页应有刷新此页');
  assert.match(refresh.props.title, /未保存的输入会丢失/, '刷新项 title 要写明未保存输入会丢');
  refresh.props.onClick();
  tree = await s.render();
  body = findScrollBody(tree);
  assert.equal(body.props.key, 'overview:1', '刷新后正文容器 key 变 overview:1（重新挂载）');
  assert.equal(store['roost.tab'], 'overview', '刷新不切换 tab');
  assert.equal(findTab(tree, '概览').props['data-on'], '1', '概览仍高亮');

  // 再刷一次：连续计数
  findTab(tree, '概览').props.onContextMenu(ctxEvent(s.anchorEl('概览')).ev);
  tree = await s.render();
  menuActionItem(tree, 'refresh').props.onClick();
  tree = await s.render();
  assert.equal(findScrollBody(tree).props.key, 'overview:2');
  assert.equal(store['roost.tab'], 'overview');

  /* 源码契约（U65 B1+B2+B3 合入后）：菜单块明确做复制链接 / 新标签页打开 / 重命名（弹窗）/
     固定 / 一级分组菜单（分组操作），但必须限定：
     · 链接只由 buildPanelLink 拼 origin + pathname + ?tab=（不读原地址 search/hash）；
     · 打开只经 openPanelLink → win.open(url,'_blank','noopener,noreferrer')，菜单块不直接
       调用 window.open，不写 location.href/hash，不拼 javascript:；
     · 菜单项保持 role=menuitem、不混入 role=tab；aria-label 随菜单种类切换。 */
  const blockStart = CLIENT_SRC.indexOf('const ctxIsGroup = Boolean(ctxMenu');
  const blockEnd = CLIENT_SRC.indexOf('}, [ctxMenu]);', blockStart);
  const menuStart = CLIENT_SRC.indexOf("key: 'roost-ctx-menu'");
  const menuEnd = CLIENT_SRC.indexOf('提示条固定在底部', menuStart);
  const linkStart = CLIENT_SRC.indexOf('const LINK_REASON_TEXT');
  const linkEnd = CLIENT_SRC.indexOf('function panelWindow', linkStart);
  assert.ok(blockStart > 0 && blockEnd > blockStart, '找不到导航菜单逻辑块');
  assert.ok(menuStart > 0 && menuEnd > menuStart, '找不到导航菜单渲染块');
  assert.ok(linkStart > 0 && linkEnd > linkStart, '找不到链接动作纯函数块');
  const menuCode = CLIENT_SRC.slice(blockStart, blockEnd) + CLIENT_SRC.slice(menuStart, menuEnd);
  const linkCode = CLIENT_SRC.slice(linkStart, linkEnd);
  assert.ok(menuCode.includes("id === 'copylink' || id === 'opentab'"), '菜单块明确分派 copylink / opentab');
  assert.ok(CLIENT_SRC.includes("id: 'copylink'") && CLIENT_SRC.includes("label: '复制链接'"),
    '页签菜单/隐藏标记模型含「复制链接」');
  assert.ok(CLIENT_SRC.includes("id: 'opentab'") && CLIENT_SRC.includes("label: '在新标签页打开'"),
    '页签菜单/隐藏标记模型含「在新标签页打开」');
  assert.equal(menuCode.includes('window.open('), false, '菜单块不得直接 window.open（只经 openPanelLink）');
  assert.match(linkCode, /win\.open\(String\(url\), '_blank', 'noopener,noreferrer'\)/,
    '新标签页打开只允许固定 _blank + noopener,noreferrer');
  assert.equal(/location\s*\.\s*(?:href|hash)\s*=/.test(menuCode + linkCode), false,
    '不得写 location.href / location.hash 跳转或改 hash');
  assert.equal(/javascript:/i.test(linkCode), false, '链接动作块不得拼接 javascript:');
  assert.equal(/loc\s*\.\s*(?:search|hash)\b/.test(linkCode), false,
    '链接构造不得读取/拼接原地址 search 或 hash');
  assert.ok(menuCode.includes("id === 'rename'") && CLIENT_SRC.includes('重命名页签') && CLIENT_SRC.includes("role: 'dialog'"), '重命名走弹窗（role=dialog）');
  assert.ok(menuCode.includes('groupMenuItemsOf('), '导航菜单代码块要调用分组菜单纯函数模型');
  assert.ok(CLIENT_SRC.includes("id: 'pin'") && CLIENT_SRC.includes("id: 'unpin'"), '固定项 id 必须存在');
  assert.ok(CLIENT_SRC.includes("id: 'hideGroup'"), '分组菜单 hideGroup 必须存在');
  assert.ok(CLIENT_SRC.includes("className: 'roost-ctx-menu'"), '菜单样式类在产物里');
  assert.ok(CLIENT_SRC.includes("role: 'menu'") && CLIENT_SRC.includes("role: 'menuitem'"), 'ARIA role 在产物里');
  assert.ok(CLIENT_SRC.includes("ctxIsGroup ? '分组操作' : '页签操作'"), 'aria-label 随菜单种类切换');
  assert.ok(CLIENT_SRC.includes("refreshSeq > 0 ? `${tab}:${refreshSeq}` : tab"), '正文 key 规则在产物里');
});
