// U65 B2 页签重命名：纯函数（校验 / 独立键 / 显示名）+ 菜单与个性化同一弹窗 +
// 全显示点接入（导航 / 组 title / 隐藏标记 / Alt+K / 面包屑 / toast）+ a11y。
//
// 不引 jsdom：沿用 nav-context-menu / client-render 的假 React + 最小 DOM 桩。

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const CLIENT_SRC = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
const LABELS_KEY = 'roost.ui.labels.v1';
const UI_KEY = 'roost.ui.v1';

/* ---------------- 会重渲染的假 React ---------------- */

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
    flushCleanups() {
      for (const slot of hooks) {
        if (slot && typeof slot.cleanup === 'function') {
          const fn = slot.cleanup;
          slot.cleanup = null;
          try { fn(); } catch {}
        }
      }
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

/* ---------------- 环境桩 ---------------- */

const store = {};
const writes = [];
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { writes.push([k, String(v)]); store[k] = String(v); },
  removeItem: (k) => { writes.push([k, null]); delete store[k]; },
};

let cannedExtPages = [];
let cannedFeatureDefs = [];
const CANNED = {
  '/status': { ok: true, installed: true, running: true, hasCreds: true },
  '/setup': { ok: true, needed: false },
  '/config': { ok: true, config: { server: {}, persona: { current: 'default' } } },
  '/mood': { ok: true, valence: 0, energy: 0, sociability: 0, updatedAt: 0 },
  '/memory': { ok: true, facts: [], diary: [], graph: {} },
  '/graph': { ok: true, stats: {}, entities: [], edges: [], ended: [] },
  '/chats': { ok: true, chats: [] },
  '/features': { ok: true, features: [], on: {} },
  '/caps': { ok: true, features: [], preview: [] },
  '/extensions/ui': { ok: true, pages: [] },
};
let activeFetch = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const p = String(url).replace(/^https?:\/\/[^/]+/, '');
  const key = p.replace(/^\/roost\/api/, '').split('?')[0];
  activeFetch++;
  let body = CANNED[key] ?? { ok: true };
  if (key === '/extensions/ui') body = { ok: true, pages: cannedExtPages };
  if (key === '/quick') {
    let parsed = {};
    try { parsed = JSON.parse(init?.body || '{}'); } catch {}
    if (parsed.op === 'features.get') body = { ok: true, features: cannedFeatureDefs, on: {} };
  }
  return {
    ok: true,
    status: 200,
    text: async () => { activeFetch--; return JSON.stringify(body); },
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
    _focused: 0,
    _selected: 0,
    focus() { doc.activeElement = el; el._focused += 1; },
    select() { el._selected += 1; },
    blur() { if (doc.activeElement === el) doc.activeElement = null; },
    getBoundingClientRect() { return { left: 100, top: 40, right: 180, bottom: 70, width: 80, height: 30 }; },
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
    addEventListener(type, fn, capture) { (listeners[type] ||= []).push({ fn, capture: Boolean(capture) }); },
    removeEventListener(type, fn, capture) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.findIndex((x) => x.fn === fn && x.capture === Boolean(capture));
      if (i >= 0) arr.splice(i, 1);
    },
    querySelector() { return null; },
    getElementById() { return null; },
    createElement() { return { id: '', textContent: '', style: {}, remove() {}, appendChild() {} }; },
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

/* ---------------- 树工具 ---------------- */

function walkTree(node, cb) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walkTree(n, cb)); return; }
  cb(node);
  walkTree(node.props?.children, cb);
}
const nodesWith = (tree, pred) => {
  const out = [];
  walkTree(tree, (n) => { if (pred(n)) out.push(n); });
  return out;
};
const textOf = (node) => {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  return textOf(node.props?.children);
};
const findTab = (tree, label) => nodesWith(tree, (n) => n.props?.className === 'roost-tab' && textOf(n) === label)[0];
const findMenu = (tree) => nodesWith(tree, (n) => n.props?.role === 'menu')[0];
const findMenuItems = (tree) => nodesWith(tree, (n) => n.props?.role === 'menuitem');
const menuActionItem = (tree, action) => findMenuItems(tree).find((n) => n.props['data-action'] === action);
const findDialog = (tree) => nodesWith(tree, (n) => n.props?.role === 'dialog')[0];
const findAlert = (tree) => nodesWith(tree, (n) => n.props?.role === 'alert')[0];
const findOverlay = (tree) => nodesWith(tree, (n) => n.props?.className === 'cap-modal' && Number(n.props?.style?.zIndex) === 100)[0];
const findScrollBody = (tree) => nodesWith(tree, (n) => String(n.props?.className || '').includes('roost-scroll-body'))[0];
const findButton = (root, text) => nodesWith(root, (n) => n.type === 'button' && textOf(n) === text)[0];
const shapeOf = (node) => {
  if (node == null || typeof node !== 'object') return typeof node === 'string' ? node : typeof node;
  if (Array.isArray(node)) return node.map(shapeOf);
  return {
    type: typeof node.type === 'function' ? `fn:${node.type.name || 'anon'}` : node.type,
    className: node.props?.className || '',
    children: shapeOf(node.props?.children),
  };
};
const subTabLabels = (tree) => nodesWith(tree, (n) => n.props?.className === 'roost-tab').map(textOf);

function ctxEvent(anchor) {
  const state = { prevented: false, stopped: false };
  return {
    state,
    ev: {
      clientX: 120, clientY: 80, currentTarget: anchor, target: anchor,
      preventDefault() { state.prevented = true; },
      stopPropagation() { state.stopped = true; },
    },
  };
}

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
      if (node.props?.role === 'menuitem') session.itemEls[node.props['data-action']] = el;
      if (node.type === 'input' && cls.includes('roost-input')) session.inputEl = el;
    }
    if (el && menuEls.length) menuEls.forEach((m) => m._desc.push(el));
    const nextMenu = node.props?.role === 'menu' && el ? menuEls.concat([el]) : menuEls;
    walk(node.props?.children, nextMenu);
  };
  walk(tree, []);
}

function resetStore(tab, labelsRaw) {
  for (const k of Object.keys(store)) delete store[k];
  writes.length = 0;
  store['roost.tab'] = tab;
  store['roost.logs.auto'] = '0';
  if (labelsRaw !== undefined) store[LABELS_KEY] = labelsRaw;
}

async function createSession({ tab = 'mood', labelsRaw, coarse = false, extPages = [], features = [] } = {}) {
  resetStore(tab, labelsRaw);
  cannedExtPages = extPages;
  cannedFeatureDefs = features;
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
    mod, rt, doc,
    itemEls: {}, menuEl: null, scrollEl: null, inputEl: null,
    async render() {
      let tree = null;
      let stable = 0;
      for (let i = 0; i < 60; i++) {
        rt.clearDirty();
        rt.beginRender();
        tree = mod.RoostPage();
        session.menuEl = null;
        session.inputEl = null;
        attachRefs(tree, doc, session);
        const pending = rt.takePending();
        for (const k of pending) await rt.runEffect(k);
        for (let n = 0; n < 80 && activeFetch > 0; n++) await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        await new Promise((r) => setTimeout(r, 0));
        await Promise.resolve();
        if (!rt.dirty) {
          stable += 1;
          if (stable >= 2) return tree;
        } else {
          stable = 0;
        }
      }
      throw new Error('假 React 重渲染轮数超限');
    },
    anchorEl(label = 'mood') {
      const el = makeEl({ type: 'button', props: { className: 'roost-tab', children: [label] } }, doc);
      el._rect = { left: 100, top: 200, right: 180, bottom: 230, width: 80, height: 30 };
      return el;
    },
  };
  return session;
}

async function openRenameFromMenu(s, label = '心情') {
  let tree = await s.render();
  const tab = findTab(tree, label);
  assert.ok(tab, `应找到页签「${label}」`);
  const anchor = s.anchorEl(label);
  tab.props.onContextMenu(ctxEvent(anchor).ev);
  tree = await s.render();
  const item = menuActionItem(tree, 'rename');
  assert.ok(item, '二级页签菜单应有重命名项');
  assert.equal(textOf(item), '重命名…');
  item.props.onClick();
  tree = await s.render();
  return { tree, anchor };
}

async function changeInput(s, value) {
  const dialog = findDialog(await s.render());
  assert.ok(dialog, '弹窗已打开');
  const input = nodesWith(dialog, (n) => n.type === 'input')[0];
  assert.ok(input, '弹窗应有输入框');
  input.props.onChange({ target: { value } });
  return await s.render();
}

async function clickDialogButton(s, text) {
  const dialog = findDialog(await s.render());
  assert.ok(dialog, '弹窗已打开');
  const btn = findButton(dialog, text);
  assert.ok(btn, `弹窗应有「${text}」按钮`);
  btn.props.onClick();
  return await s.render();
}

/* ---------------- 1. 纯函数 ---------------- */

test('1 sanitizeTabLabel：合法/trim/空白折叠/12 码点/emoji/超长/空/控制符/bidi/保留片段', () => {
  const rt = makeStatefulReact();
  const doc = makeDoc();
  globalThis.document = doc;
  const { mod } = loadClient(rt.React);
  const ok = (raw) => mod.sanitizeTabLabel(raw);

  assert.deepEqual(ok('  我的页签  '), { ok: true, value: '我的页签', reason: '' });
  assert.deepEqual(ok('两个   空格'), { ok: true, value: '两个 空格', reason: '' });
  assert.equal(ok('abcdefghijkl').ok, true);
  assert.equal([...ok('abcdefghijkl').value].length, 12);
  assert.equal(ok('abcdefghijklm').ok, false);
  assert.equal(ok('abcdefghijklm').reason, 'too-long');
  // 12 个 emoji = 12 码点（不是 24 UTF-16 单元）
  assert.equal(ok('😀'.repeat(12)).ok, true);
  assert.equal(ok('😀'.repeat(12)).value, '😀'.repeat(12));
  assert.equal(ok('😀'.repeat(13)).reason, 'too-long');
  assert.equal(ok('').reason, 'empty');
  assert.equal(ok('   ').reason, 'empty');
  assert.equal(ok(null).reason, 'empty');
  assert.equal(ok(123).reason, 'empty');
  assert.equal(ok('a\u0000b').reason, 'bad-char');
  assert.equal(ok('a\nb').reason, 'bad-char');
  assert.equal(ok('abc\n').reason, 'bad-char', '控制符不因 trim 放过');
  assert.equal(ok('\u202e反转').reason, 'bad-char');
  assert.equal(ok('\u2066隔离\u2069').reason, 'bad-char');
  assert.equal(ok('测试（已隐藏）').reason, 'reserved');
  assert.equal(ok('测试（已固定）').reason, 'reserved');
  assert.equal(ok('测试（固定）').reason, 'reserved');
});

test('2 readTabLabels：坏 JSON/错 v/数组/原型键/坏 id/非字符串/超长/条数上限，不写 roost.ui.v1', () => {
  writes.length = 0;
  for (const k of Object.keys(store)) delete store[k];
  const rt = makeStatefulReact();
  globalThis.document = makeDoc();
  const { mod } = loadClient(rt.React);

  store[LABELS_KEY] = '{oops';
  assert.deepEqual(mod.readTabLabels(), {});
  store[LABELS_KEY] = JSON.stringify({ v: 2, labels: { mood: '别名' } });
  assert.deepEqual(mod.readTabLabels(), {});
  store[LABELS_KEY] = JSON.stringify([]);
  assert.deepEqual(mod.readTabLabels(), {});
  store[LABELS_KEY] = JSON.stringify({ v: 1, labels: [] });
  assert.deepEqual(mod.readTabLabels(), {});

  const protoLabels = JSON.parse('{"v":1,"labels":{"__proto__":"坏","constructor":"坏","mood":"我的心情","ext:imagegen":"画图","context":"上下文别名","setup":"接入别名","bad key":"x","../evil":"x","ch-message":"旧页"}}');
  store[LABELS_KEY] = JSON.stringify(protoLabels);
  assert.deepEqual(mod.readTabLabels(), { mood: '我的心情', 'ext:imagegen': '画图' });

  store[LABELS_KEY] = JSON.stringify({ v: 1, labels: { mood: 123, her: '', awake: 'a\u0000b', talk: '（已隐藏）', profile: 'x'.repeat(13), people: '人物2', memory: '记忆2' } });
  assert.deepEqual(mod.readTabLabels(), { people: '人物2', memory: '记忆2' });

  // 64 条上限（这里只有少量静态/扩展 key 类型；用 80 个 ext:* 键验证截断）
  const many = {};
  for (let i = 0; i < 80; i++) many[`ext:e${i}`] = `名${i}`;
  store[LABELS_KEY] = JSON.stringify({ v: 1, labels: many });
  const capped = mod.readTabLabels();
  assert.equal(Object.keys(capped).length, 64, '最多保留 64 条');

  // 2KB 字节上限：大量 12 字中文/emoji 让总序列化超 2048 后被截掉
  const heavy = {};
  for (let i = 0; i < 60; i++) heavy[`ext:h${i}`] = '😀'.repeat(12);
  store[LABELS_KEY] = JSON.stringify({ v: 1, labels: heavy });
  const limited = mod.readTabLabels();
  const bytes = Buffer.byteLength(JSON.stringify({ v: 1, labels: limited }), 'utf8');
  assert.ok(bytes <= 2048, `序列化应 ≤2048 字节，实际 ${bytes}`);
  assert.ok(Object.keys(limited).length > 0 && Object.keys(limited).length < 60);
  assert.equal(writes.some(([k]) => k === UI_KEY || k === LABELS_KEY), false, '读校验不写任何键');
});

test('3 setTabLabel / tabDisplayName：默认名/空/非法删除与 no-op、own-property、不污染原对象', () => {
  const rt = makeStatefulReact();
  globalThis.document = makeDoc();
  const { mod } = loadClient(rt.React);
  const base = { mood: '别名' };
  const set = mod.setTabLabel(base, 'mood', '新名');
  assert.deepEqual(set, { mood: '新名' });
  assert.deepEqual(base, { mood: '别名' }, '不改原对象');
  assert.deepEqual(mod.setTabLabel(base, 'mood', '  '), {}, '空值删除已有键');
  assert.deepEqual(mod.setTabLabel(base, 'her', '  '), base, '空值且无键 no-op');
  assert.deepEqual(mod.setTabLabel({ mood: '别名', her: '自定义' }, 'her', '人格'), { mood: '别名' }, '等于默认名删除键');
  assert.deepEqual(mod.setTabLabel(base, 'her', '自定义'), { mood: '别名', her: '自定义' });
  assert.equal(mod.setTabLabel(base, 'her', 'x'.repeat(20)), base, '非法值 no-op 返回原引用');
  assert.equal(mod.setTabLabel(base, 'context', '上下文2'), base, '隐藏页不可改名');
  assert.equal(mod.setTabLabel(base, '__proto__', '污染'), base, '非白名单 key no-op');
  assert.deepEqual(mod.setTabLabel({}, 'ext:imagegen', '画图'), { 'ext:imagegen': '画图' });
  assert.deepEqual(mod.setTabLabel({ 'ext:imagegen': '画图' }, 'ext:imagegen', '画图', '画图'), {}, '扩展页等于默认名也删键');

  const labels = { mood: '我的心情', her: '坏\u0000名' };
  assert.equal(mod.tabDisplayName('mood', '心情', labels), '我的心情');
  assert.equal(mod.tabDisplayName('her', '人格', labels), '人格', '存储值非法回落默认');
  assert.equal(mod.tabDisplayName('talk', '聊天', labels), '聊天', '无键回落默认');
  assert.equal(mod.tabDisplayName('__proto__', '默认', {}), '默认', 'own-property 防原型');
  assert.equal(mod.tabDisplayName('constructor', '默认', {}), '默认');
  assert.equal(mod.tabDisplayName('context', '上下文', { context: '假名' }), '上下文', '不可改名页忽略标签');
  assert.equal(mod.tabDisplayName('mood', '心情', null), '心情');
});

test('4 writeTabLabels：只写合法条目、空则删键、localStorage 抛错静默返回 false', () => {
  const rt = makeStatefulReact();
  globalThis.document = makeDoc();
  const { mod } = loadClient(rt.React);
  for (const k of Object.keys(store)) delete store[k];
  writes.length = 0;
  assert.equal(mod.writeTabLabels({ mood: '我的心情', bad: 'x', her: 'x'.repeat(20) }), true);
  assert.deepEqual(JSON.parse(store[LABELS_KEY]), { v: 1, labels: { mood: '我的心情' } });
  assert.equal(writes.some(([k]) => k === UI_KEY), false, '不写 roost.ui.v1');
  assert.equal(mod.writeTabLabels({}), true);
  assert.equal(LABELS_KEY in store, false, '无自定义名时删掉 labels 键');
  assert.equal(writes.some(([k]) => k === UI_KEY), false);

  const orig = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => { throw new Error('quota'); };
  try {
    assert.equal(mod.writeTabLabels({ mood: '别名' }), false, '写失败不抛，返回 false');
  } finally {
    globalThis.localStorage.setItem = orig;
  }
});

/* ---------------- 2. 菜单 → 弹窗 → 保存与全显示点 ---------------- */

test('5 菜单打开弹窗：role=dialog/预填全选/计数/恢复默认 disabled/Esc 取消与焦点归还', async () => {
  const s = await createSession({ tab: 'mood' });
  const { tree, anchor } = await openRenameFromMenu(s, '心情');
  assert.equal(findMenu(tree), undefined, '打开弹窗后关闭右键菜单');
  const dialog = findDialog(tree);
  assert.ok(dialog, '应有 role=dialog');
  assert.equal(dialog.props['aria-modal'], 'true');
  assert.equal(dialog.props['aria-labelledby'], 'roost-rename-title');
  const title = nodesWith(dialog, (n) => n.props?.id === 'roost-rename-title')[0];
  assert.equal(textOf(title), '重命名页签');
  assert.ok(textOf(dialog).includes('仅改导航显示名，不改路由与功能；留空/恢复默认'));
  const input = nodesWith(dialog, (n) => n.type === 'input')[0];
  assert.equal(input.props.value, '心情', '预填当前有效名');
  assert.equal(input.props.autoFocus, true);
  assert.equal(s.doc.activeElement?.tag, 'input', '打开后焦点进入输入框');
  assert.equal(s.doc.activeElement?._selected, 1, '打开后全选输入框内容');
  assert.ok(textOf(dialog).includes('2/12'), '计数按码点显示 N/12');
  assert.equal(findButton(dialog, '保存').props.className, 'roost-primary');
  assert.equal(findButton(dialog, '恢复默认').props.disabled, true, '无自定义时恢复默认 disabled');
  const overlay = findOverlay(tree);
  assert.ok(overlay, '遮罩 z-index=100 高于菜单（90）');
  assert.ok(overlay.props.onClick);

  // Esc 取消：不写盘、焦点回到触发页签
  const escPrevented = { v: false };
  dialog.props.onKeyDown({ key: 'Escape', preventDefault() { escPrevented.v = true; } });
  const afterEsc = await s.render();
  assert.equal(escPrevented.v, true);
  assert.equal(findDialog(afterEsc), undefined, 'Esc 关闭弹窗');
  assert.equal(s.doc.activeElement, anchor, '关闭后焦点还给触发点');
  assert.equal(store[LABELS_KEY], undefined, '取消不写 labels 键');
  assert.equal(writes.some(([k]) => k === LABELS_KEY), false);
});

test('6 保存：新键写入、导航/组 title/隐藏标记/菜单与 toast/正文不变', async () => {
  const s = await createSession({ tab: 'mood' });
  // 先让 RoostPage 完成首屏（既有 uiPref 会写 roost.ui.v1），再清空写入记录
  let tree = await s.render();
  const uiBefore = store[UI_KEY];
  const bodyBefore = JSON.stringify(shapeOf(findScrollBody(tree)));
  writes.length = 0;

  const opened = await openRenameFromMenu(s, '心情');
  assert.equal(opened.tree && s.doc.activeElement?.tag, 'input');
  tree = await changeInput(s, '我的心情');
  const dialog = findDialog(tree);
  assert.ok(textOf(dialog).includes('4/12'), '输入后计数更新 4/12');
  tree = await clickDialogButton(s, '保存');
  assert.equal(findDialog(tree), undefined, '保存后关闭弹窗');
  assert.deepEqual(JSON.parse(store[LABELS_KEY]), { v: 1, labels: { mood: '我的心情' } });
  assert.equal(store[UI_KEY], uiBefore, 'roost.ui.v1 内容不变');
  assert.equal(writes.some(([k]) => k === UI_KEY), false, '改名过程不写 roost.ui.v1');
  assert.equal(s.doc.activeElement, opened.anchor, '保存后焦点归还触发页签');

  // 导航二级页签文本、组 title
  assert.ok(subTabLabels(tree).includes('我的心情'), '导航显示自定义名');
  assert.equal(subTabLabels(tree).includes('心情'), false);
  const grp = nodesWith(tree, (n) => n.props?.className === 'roost-grp' && textOf(n) === '人设')[0];
  assert.ok(grp && String(grp.props.title).includes('我的心情'), '一级组 title 页名列表走自定义名');
  // 正文内部标题/内容不改（不改 tab key、不改正文子树）
  assert.equal(findScrollBody(tree).props.key, 'mood', '改名不改正文 key/路由');
  assert.equal(JSON.stringify(shapeOf(findScrollBody(tree))), bodyBefore, '页面正文结构/文字不变');
  assert.ok(bodyBefore.includes('fn:MoodTab'));
  assert.ok(textOf(tree).includes('已将页签改名为「我的心情」'), '成功 toast');

  // 隐藏：标记「自定义名（已隐藏）」、隐藏 toast 用自定义名
  const tab = findTab(tree, '我的心情');
  const anchor2 = s.anchorEl('我的心情');
  tab.props.onContextMenu(ctxEvent(anchor2).ev);
  tree = await s.render();
  const hide = menuActionItem(tree, 'hide');
  assert.ok(hide);
  hide.props.onClick();
  tree = await s.render();
  const marker = nodesWith(tree, (n) => n.props?.className === 'roost-nav-current')[0];
  assert.ok(marker, '隐藏当前页有位置标记');
  assert.equal(textOf(marker), '我的心情（已隐藏）');
  assert.ok(textOf(tree).includes('「我的心情」已从导航隐藏'), '隐藏 toast 使用自定义名');
  assert.equal(subTabLabels(tree).includes('我的心情'), false);

  // 隐藏标记菜单：恢复显示 toast 仍用自定义名
  const markerEl = s.anchorEl('我的心情（已隐藏）');
  marker.props.onContextMenu(ctxEvent(markerEl).ev);
  tree = await s.render();
  const unhide = menuActionItem(tree, 'unhide');
  assert.ok(unhide);
  unhide.props.onClick();
  tree = await s.render();
  assert.ok(textOf(tree).includes('「我的心情」回到导航'), '恢复显示 toast 使用自定义名');
  assert.ok(subTabLabels(tree).includes('我的心情'));
});

test('7 恢复默认与留空保存：删键回默认名；恢复默认按钮按有无自定义切换 disabled', async () => {
  const s = await createSession({ tab: 'mood', labelsRaw: JSON.stringify({ v: 1, labels: { mood: '我的心情' } }) });
  let tree = await s.render();
  assert.ok(subTabLabels(tree).includes('我的心情'), '重载先读回自定义名');
  const tab = findTab(tree, '我的心情');
  tab.props.onContextMenu(ctxEvent(s.anchorEl('我的心情')).ev);
  tree = await s.render();
  menuActionItem(tree, 'rename').props.onClick();
  tree = await s.render();
  let dialog = findDialog(tree);
  assert.equal(findButton(dialog, '恢复默认').props.disabled, false, '有自定义时可恢复默认');
  tree = await clickDialogButton(s, '恢复默认');
  assert.equal(findDialog(tree), undefined);
  assert.equal(LABELS_KEY in store, false, '恢复默认删掉 roost.ui.labels.v1');
  assert.ok(subTabLabels(tree).includes('心情'), '回到默认名');
  assert.ok(textOf(tree).includes('已恢复默认名「心情」'));

  // 留空保存等价恢复默认
  tree = await openRenameFromMenu(s, '心情').then((r) => r.tree);
  tree = await changeInput(s, '   ');
  tree = await clickDialogButton(s, '保存');
  assert.equal(findDialog(tree), undefined);
  assert.equal(LABELS_KEY in store, false, '留空保存不写键');

  // 输入与自己的默认名相同也删键
  store[LABELS_KEY] = JSON.stringify({ v: 1, labels: { mood: '旧别名' } });
  const s2 = await createSession({ tab: 'mood', labelsRaw: store[LABELS_KEY] });
  const opened = await openRenameFromMenu(s2, '旧别名');
  let t2 = await changeInput(s2, '心情');
  t2 = await clickDialogButton(s2, '保存');
  assert.equal(findDialog(t2), undefined);
  assert.equal(LABELS_KEY in store, false, '等于默认名删键');
  assert.ok(subTabLabels(t2).includes('心情'));
  assert.ok(opened);
});

test('8 重名：同组拒绝并 alert、跨组允许、保护页与扩展页可改名', async () => {
  const s = await createSession({ tab: 'mood' });
  let { tree } = await openRenameFromMenu(s, '心情');
  // 同组（人设）已有「人格」
  tree = await changeInput(s, '人格');
  tree = await clickDialogButton(s, '保存');
  assert.ok(findDialog(tree), '重名时弹窗保持打开');
  const alert = findAlert(tree);
  assert.ok(alert, '错误用 role=alert');
  assert.equal(textOf(alert), '本组已有同名页签');
  assert.equal(store[LABELS_KEY], undefined, '重名拒绝不写盘');
  // 跨组同名「概览」（home 组）允许
  tree = await changeInput(s, '概览');
  tree = await clickDialogButton(s, '保存');
  assert.equal(findDialog(tree), undefined, '跨组同名允许保存');
  assert.deepEqual(JSON.parse(store[LABELS_KEY]).labels, { mood: '概览' });

  // 保护页可改名（overview/概览 在概览组保护页）
  const sp = await createSession({ tab: 'caps' });
  let tp = await sp.render();
  const caps = findTab(tp, '权限');
  caps.props.onContextMenu(ctxEvent(sp.anchorEl('权限')).ev);
  tp = await sp.render();
  menuActionItem(tp, 'rename').props.onClick();
  tp = await sp.render();
  tp = await changeInput(sp, '我的权限');
  tp = await clickDialogButton(sp, '保存');
  assert.ok(subTabLabels(tp).includes('我的权限'), '保护页可改名');
  // 保护页仍不可隐藏（语义未受影响）
  const tab = findTab(tp, '我的权限');
  tab.props.onContextMenu(ctxEvent(sp.anchorEl('我的权限')).ev);
  tp = await sp.render();
  assert.equal(menuActionItem(tp, 'hide').props['aria-disabled'], 'true');

  // 扩展页可改名；卸载后残留键惰性保留、重装恢复
  const extPages = [{ id: 'imagegen', name: '画图扩展', nav: { label: '画图', group: 'mods' } }];
  const se = await createSession({ tab: 'ext', extPages });
  let te = await se.render();
  const extTab = findTab(te, '画图');
  assert.ok(extTab, '扩展页出现在所属组导航');
  extTab.props.onContextMenu(ctxEvent(se.anchorEl('画图')).ev);
  te = await se.render();
  menuActionItem(te, 'rename').props.onClick();
  te = await se.render();
  te = await changeInput(se, '生成图');
  te = await clickDialogButton(se, '保存');
  assert.ok(subTabLabels(te).includes('生成图'));
  assert.deepEqual(JSON.parse(store[LABELS_KEY]).labels, { 'ext:imagegen': '生成图' });

  // 卸载扩展：残留键仍保留在 store，但导航不显示；重装恢复自定义名
  const saved = store[LABELS_KEY];
  const su = await createSession({ tab: 'ext', extPages: [], labelsRaw: saved });
  const tu = await su.render();
  assert.equal(findTab(tu, '生成图'), undefined, '卸载后不显示扩展页');
  assert.equal(store[LABELS_KEY], saved, '残留键惰性保留');
  const sr = await createSession({ tab: 'ext', extPages, labelsRaw: saved });
  const tr = await sr.render();
  assert.ok(findTab(tr, '生成图'), '重装同名扩展恢复自定义名');
});

test('9 校验失败内联提示：超长/保留后缀/控制符不写盘，计数显示当前码点数', async () => {
  const s = await createSession({ tab: 'mood' });
  await openRenameFromMenu(s, '心情');
  let tree = await changeInput(s, 'abcdefghijklm');
  assert.ok(textOf(findDialog(tree)).includes('13/12'));
  tree = await clickDialogButton(s, '保存');
  let alert = findAlert(tree);
  assert.ok(alert);
  assert.match(textOf(alert), /最多 12 个字/);
  assert.equal(writes.some(([k]) => k === LABELS_KEY), false);

  tree = await changeInput(s, '测试（已隐藏）');
  tree = await clickDialogButton(s, '保存');
  alert = findAlert(tree);
  assert.match(textOf(alert), /保留后缀/);
  assert.equal(writes.some(([k]) => k === LABELS_KEY), false);

  tree = await changeInput(s, 'a\u202eb');
  tree = await clickDialogButton(s, '保存');
  alert = findAlert(tree);
  assert.match(textOf(alert), /控制字符/);
  assert.equal(writes.some(([k]) => k === LABELS_KEY), false);
});

test('10 键盘与遮罩：Enter 保存、遮罩点击取消、输入聚焦全选、触屏不弹菜单/弹窗', async () => {
  const s = await createSession({ tab: 'mood' });
  const { tree: opened, anchor } = await openRenameFromMenu(s, '心情');
  let dialog = findDialog(opened);
  let tree = await changeInput(s, '键盘名');
  dialog = findDialog(tree);
  const enterState = { prevented: false };
  dialog.props.onKeyDown({ key: 'Enter', target: { tagName: 'INPUT' }, preventDefault() { enterState.prevented = true; } });
  tree = await s.render();
  assert.equal(enterState.prevented, true);
  assert.equal(findDialog(tree), undefined, 'Enter 保存并关闭');
  assert.deepEqual(JSON.parse(store[LABELS_KEY]).labels, { mood: '键盘名' });
  assert.equal(s.doc.activeElement, anchor);

  // 遮罩点击取消 + 焦点归还
  const anchor2 = s.anchorEl('键盘名');
  findTab(tree, '键盘名').props.onContextMenu(ctxEvent(anchor2).ev);
  tree = await s.render();
  menuActionItem(tree, 'rename').props.onClick();
  tree = await s.render();
  const overlay = findOverlay(tree);
  overlay.props.onClick();
  tree = await s.render();
  assert.equal(findDialog(tree), undefined);
  assert.equal(s.doc.activeElement, anchor2);
  assert.deepEqual(JSON.parse(store[LABELS_KEY]).labels, { mood: '键盘名' }, '取消不改已保存值');

  // 触屏：右键不弹菜单、不弹弹窗
  const touch = await createSession({ tab: 'mood', coarse: true });
  let tt = await touch.render();
  const { ev, state } = ctxEvent(touch.anchorEl('心情'));
  findTab(tt, '心情').props.onContextMenu(ev);
  assert.equal(state.prevented, false);
  tt = await touch.render();
  assert.equal(findMenu(tt), undefined);
  assert.equal(findDialog(tt), undefined);
});

test('11 个性化页「改名」按钮共用同一弹窗/提交路径；行标题使用自定义名', async () => {
  const s = await createSession({ tab: 'personalize' });
  let tree = await s.render();
  const el = nodesWith(tree, (n) => typeof n.type === 'function' && n.type.name === 'PersonalizeTab')[0];
  assert.ok(el, '个性化页元素存在');
  assert.equal(typeof el.props.onRename, 'function', 'PersonalizeTab 收到 onRename');
  assert.equal(el.props.tabLabels.mood, undefined);

  // 用同一弹窗提交 path：个性化页的 onRename 打开 dialog
  const anchor = s.anchorEl('个性化改名牌');
  el.props.onRename('mood', anchor);
  tree = await s.render();
  assert.ok(findDialog(tree), '个性化入口打开同一弹窗');
  tree = await changeInput(s, '我的心情');
  tree = await clickDialogButton(s, '保存');
  assert.deepEqual(JSON.parse(store[LABELS_KEY]).labels, { mood: '我的心情' });
  assert.equal(s.doc.activeElement, anchor, '焦点归还个性化页触发按钮');

  // PersonalizeTab 每行有「改名」按钮，行标题走自定义名，点击带触发元素调用 onRename
  const mod = s.mod;
  const props = {
    uiPref: mod.readUiPref(),
    setPrefs: () => {},
    toast: () => {},
    extPages: [],
    initialGroup: 'self',
    tabLabels: { mood: '我的心情' },
    onRename: (id, a) => { props.calls.push([id, a]); },
    calls: [],
  };
  const sub = mod.PersonalizeTab(props);
  const row = nodesWith(sub, (n) => n.props?.className === 'roost-pf-order').find((n) => {
    const buttons = nodesWith(n, (b) => b.type === 'button');
    return buttons.some((b) => textOf(b) === '改名');
  });
  assert.ok(row, '个性化页行应有改名按钮');
  const renameBtn = nodesWith(sub, (b) => b.type === 'button' && textOf(b) === '改名')
    .find((b) => String(b.props['aria-label'] || '').includes('我的心情'));
  assert.ok(renameBtn, '自定义名行的改名按钮存在');
  const trigger = s.anchorEl('改名');
  renameBtn.props.onClick({ currentTarget: trigger });
  assert.deepEqual(props.calls[0], ['mood', trigger], '按钮回调 onRename(id, 触发元素)');
});

test('12 Alt+K 页面条目/面包屑用自定义名；隐藏页 context 不给改名；损坏标签回落默认', async () => {
  const features = [{ id: 'moodEffects', label: '心情影响', desc: '测试功能项', home: 'mood', kind: 'toggle' }];
  const s = await createSession({
    tab: 'mood',
    labelsRaw: JSON.stringify({ v: 1, labels: { mood: '我的心情' } }),
    features,
  });
  let tree = await s.render();
  assert.ok(subTabLabels(tree).includes('我的心情'));

  // 打开 Alt+K 查找弹窗
  const searchBtn = nodesWith(tree, (n) => n.props?.className === 'roost-nav-search')[0];
  assert.ok(searchBtn);
  searchBtn.props.onClick();
  tree = await s.render();
  let input = nodesWith(tree, (n) => n.type === 'input' && /搜设置项/.test(String(n.props?.placeholder || '')))[0];
  assert.ok(input, 'Alt+K 查找弹窗已打开');
  input.props.onChange({ target: { value: '我的心情' } });
  tree = await s.render();
  assert.ok(textOf(tree).includes('我的心情'), '页面条目使用自定义名');
  // 清空再搜功能项，验证面包屑 group › 自定义页名
  input = nodesWith(tree, (n) => n.type === 'input' && /搜设置项/.test(String(n.props?.placeholder || '')))[0];
  input.props.onChange({ target: { value: '心情影响' } });
  tree = await s.render();
  assert.ok(textOf(tree).includes('人设 › 我的心情'), '功能项面包屑使用自定义名');

  // context 隐藏页位置标记菜单只有个性化，不提供改名
  const sc = await createSession({ tab: 'context' });
  let tc = await sc.render();
  const marker = nodesWith(tc, (n) => n.props?.className === 'roost-nav-current')[0];
  assert.ok(marker);
  assert.equal(textOf(marker), '上下文');
  marker.props.onContextMenu(ctxEvent(sc.anchorEl('上下文')).ev);
  tc = await sc.render();
  const items = findMenuItems(tc);
  assert.ok(items.length >= 1);
  assert.equal(items.some((n) => n.props['data-action'] === 'rename'), false, 'context 不提供改名');
  assert.ok(items.some((n) => n.props['data-action'] === 'personalize'));

  // 损坏标签值：默认名兜底不崩，不写 roost.ui.v1
  const bad = await createSession({ tab: 'mood', labelsRaw: '{"v":1,"labels":{"mood":"😀😀😀😀😀😀😀😀😀😀😀😀😀"}}' });
  const tb = await bad.render();
  assert.ok(subTabLabels(tb).includes('心情'), '超长坏值回落默认');
  assert.ok(!subTabLabels(tb).includes('心情（已隐藏）'));

  // 页面内部标题不改：正文仍是原页组件（MoodTab），不喂自定义标签
  const bodyTree = findScrollBody(tree);
  assert.ok(bodyTree);
  assert.equal(bodyTree.props.key, 'mood', '改名不改正文 key/路由');
  assert.ok(JSON.stringify(shapeOf(bodyTree)).includes('fn:MoodTab'), '正文仍渲染原页组件');
});

test('13 XSS：<img src=x> 仅作为文字显示，不生成元素/props，名字不进 CSS/URL', async () => {
  const s = await createSession({ tab: 'mood' });
  await openRenameFromMenu(s, '心情');
  let tree = await changeInput(s, '<img src=x>');
  assert.ok(textOf(findDialog(tree)).includes('11/12'), '11 码点合法');
  tree = await clickDialogButton(s, '保存');
  assert.deepEqual(JSON.parse(store[LABELS_KEY]).labels, { mood: '<img src=x>' });
  assert.ok(subTabLabels(tree).includes('<img src=x>'), '标签文本原样作为 React 文本节点');
  assert.equal(nodesWith(tree, (n) => n.type === 'img').length, 0, '没有生成 img 元素');
  assert.equal(nodesWith(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'dangerouslySetInnerHTML')).length, 0, '渲染树无 dangerouslySetInnerHTML');
  const grp = nodesWith(tree, (n) => n.props?.className === 'roost-grp' && textOf(n) === '人设')[0];
  assert.ok(String(grp?.props?.title || '').includes('<img src=x>'));
  assert.equal(CLIENT_SRC.includes('tabDisplay') && /location\.href\s*=\s*[^\n]*tabDisplay/.test(CLIENT_SRC), false, '名字不参与 URL');
});
