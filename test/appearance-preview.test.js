// 192 · U65-2 外观实时预览：纯函数契约 + 草稿预览（不写盘/不调 setPrefs）+
// 应用一次提交 / 取消恢复已提交 / 卸载清理 + 校验安全 + 预览卡与 CSS 契约。
//
// 做法沿用 client-effects / nav-context-menu：会重渲染的假 React + effect cleanup +
// stub rootRef（style 键值表 / classList 记录），不引 jsdom。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/* ---------------- 会重渲染、能跑 effect/cleanup 的假 React ---------------- */

function makeReact() {
  const hooks = [];
  let cursor = 0;
  let dirty = false;
  let pending = [];
  const same = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

  return {
    reset() {
      hooks.length = 0;
      cursor = 0;
      dirty = false;
      pending = [];
    },
    get dirty() { return dirty; },
    clearDirty() { dirty = false; },
    takePending() { const p = pending; pending = []; return p; },
    beginRender() { cursor = 0; },
    hooks,
    /** 卸载：把所有 effect 的 cleanup 都跑一遍（等价 React unmount） */
    unmount() {
      for (const slot of hooks) {
        if (slot && slot.kind === 'effect' && typeof slot.cleanup === 'function') {
          const fn = slot.cleanup;
          slot.cleanup = null;
          fn();
        }
      }
    },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++;
        if (!hooks[k]) hooks[k] = { kind: 'state', v: typeof init === 'function' ? init() : init };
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
        if (!prev || !same(prev.deps, deps)) {
          if (prev && typeof prev.cleanup === 'function') {
            const old = prev.cleanup;
            prev.cleanup = null;
            old();
          }
          hooks[k] = { kind: 'effect', deps, fn, cleanup: null };
          pending.push(k);
        }
      },
      useCallback: (fn, deps) => {
        const k = cursor++;
        const prev = hooks[k];
        if (prev && prev.kind === 'cb' && same(prev.deps, deps)) return prev.fn;
        hooks[k] = { kind: 'cb', deps, fn };
        return fn;
      },
      useRef: (v) => {
        const k = cursor++;
        if (!hooks[k]) hooks[k] = { kind: 'ref', current: v };
        return hooks[k];
      },
      Fragment: 'fragment',
    },
  };
}

const plainReact = () => ({
  createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
  useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
  Fragment: 'fragment',
});

/* ---------------- 环境桩 ---------------- */

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};

function resetStore() {
  for (const k of Object.keys(store)) delete store[k];
}

function loadClient(react) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

/** stub 根节点：style 键值表 + classList 记录（applyPreviewToRoot 不碰别的键） */
function makeRootEl() {
  const styleMap = {};
  const classSet = new Set();
  return {
    style: {
      setProperty: (k, v) => { styleMap[k] = String(v); },
      removeProperty: (k) => { delete styleMap[k]; },
      getPropertyValue: (k) => styleMap[k] || '',
    },
    classList: {
      add: (...xs) => xs.forEach((x) => classSet.add(x)),
      remove: (...xs) => xs.forEach((x) => classSet.delete(x)),
      contains: (x) => classSet.has(x),
    },
    _style: styleMap,
    _classes: classSet,
  };
}

const DEFAULT_PREFS = {
  hidden: [], order: {}, accent: 'host', anim: true,
  cardBg: { color: '', alpha: 50 }, extTheme: false,
};

/* ---------------- 渲染树小工具 ---------------- */

function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const n of node) walk(n, fn); return; }
  fn(node);
  walk(node.props?.children, fn);
}
function collect(tree, pred) {
  const out = [];
  walk(tree, (n) => { if (pred(n)) out.push(n); });
  return out;
}
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const kids = node.props?.children;
  return kids ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : '';
}
const hasClass = (node, cls) => String(node.props?.className || '').split(/\s+/).includes(cls);
const byClass = (tree, cls) => collect(tree, (n) => hasClass(n, cls));
const byExactClass = byClass;
const inputByClass = (tree, cls) => byClass(tree, cls).find((n) => n.type === 'input');
const buttonByText = (tree, text) => collect(tree, (n) => n.type === 'button' && textOf(n) === text)[0];
const buttonByAria = (tree, aria) => collect(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === aria)[0];
const switchByLabel = (tree, label) => collect(
  tree,
  (n) => typeof n.type === 'function' && n.type.name === 'Switch' && n.props?.label === label,
)[0];
const toggleSwitch = (tree, label) => {
  const sw = switchByLabel(tree, label);
  assert.ok(sw, `找不到开关：${label}`);
  sw.props.onToggle(!sw.props.on);
};
const swatchByLabel = (tree, label) => collect(
  tree,
  (n) => n.type === 'button' && hasClass(n, 'roost-swatch') && n.props?.['aria-label'] === label,
)[0];

/* ---------------- PersonalizeTab 驱动夹具 ---------------- */

function setupPersonalize(initialPrefs, { parentCommit = false } = {}) {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const root = makeRootEl();
  let prefs = initialPrefs;
  const setPrefsCalls = [];
  const toasts = [];
  let parentWrites = 0;

  const props = () => ({
    uiPref: prefs,
    setPrefs: (next) => {
      const val = typeof next === 'function' ? next(prefs) : next;
      setPrefsCalls.push(val);
      if (parentCommit) {
        prefs = val;
        parentWrites++;
        // 模拟 RoostPage 的 writeUiPref effect：uiPref 变一次写一次盘
        store['roost.ui.v1'] = JSON.stringify(val);
      }
    },
    toast: (msg) => { toasts.push(msg); },
    extPages: [],
    rootRef: { current: root },
    initialGroup: 'self',
  });

  const flush = () => {
    let tree;
    for (let i = 0; i < 20; i++) {
      rt.clearDirty();
      rt.beginRender();
      tree = mod.PersonalizeTab(props());
      for (const k of rt.takePending()) {
        const slot = rt.hooks[k];
        if (!slot || slot.kind !== 'effect') continue;
        const out = slot.fn();
        if (typeof out === 'function') slot.cleanup = out;
      }
      if (!rt.dirty) break;
    }
    return tree;
  };

  let ptTree = flush();
  return {
    mod,
    rt,
    root,
    flush,
    tree: () => ptTree,
    setPrefsCalls,
    toasts,
    get parentWrites() { return parentWrites; },
    act(fn) {
      fn(ptTree);
      ptTree = flush();
      return ptTree;
    },
  };
}

/* ---------------- 1. appearanceVarsOf 契约 ---------------- */

test('1 appearanceVarsOf：默认空、紫色预设、自定义混色、全透明、坏值与 no-anim', () => {
  const mod = loadClient(plainReact());
  const V = (pref, opts) => mod.appearanceVarsOf(pref, opts);

  assert.deepEqual(V({ accent: 'host', cardBg: { color: '', alpha: 50 }, anim: true }),
    { style: {}, classes: [] }, '默认（宿主强调色 + 跟随主题 + 50%）不注入任何变量/类');

  const purple = V({ accent: 'purple', cardBg: { color: '', alpha: 50 }, anim: true });
  assert.deepEqual(purple.style, { '--roost-accent': '#a371f7', '--roost-accent-light': '#7c3aed' });
  assert.deepEqual(purple.classes, []);

  const custom = V({ accent: 'host', cardBg: { color: '#123456', alpha: 73 }, anim: true });
  assert.equal(custom.style['--roost-card-fill'], 'color-mix(in srgb, #123456 27%, transparent)',
    '与旧实现逐字一致：opacity = 100 - alpha');

  const alphaOnly = V({ accent: 'host', cardBg: { color: '', alpha: 80 }, anim: true });
  assert.equal(alphaOnly.style['--roost-card-fill'],
    'color-mix(in srgb,var(--accent) 1.6%,color-mix(in srgb,var(--dsw-alias-bg-l1, color-mix(in srgb,currentColor 5%,transparent)) 20%,transparent))');

  const clear = V({ accent: 'host', cardBg: { color: '#123456', alpha: 100 }, anim: true });
  assert.equal(clear.style['--roost-card-fill'], 'transparent');
  assert.deepEqual(clear.classes, ['card-transparent']);

  const noAnim = V({ accent: 'host', cardBg: { color: '', alpha: 50 }, anim: false });
  assert.deepEqual(noAnim.classes, ['no-anim']);

  const both = V({ accent: 'teal', cardBg: { color: '', alpha: 100 }, anim: false });
  assert.deepEqual(both.classes, ['no-anim', 'card-transparent']);

  assert.deepEqual(V({ accent: 'host', cardBg: { color: 'red;background:black', alpha: 50 }, anim: true }),
    { style: {}, classes: [] }, '注入串被 readCardBg 拒掉，回落空');
  assert.equal(V({ accent: 'host', cardBg: { color: '', alpha: 999 }, anim: true }).style['--roost-card-fill'], 'transparent');
  assert.equal(V({ accent: 'host', cardBg: { color: '#abc', alpha: -5 }, anim: true }).style['--roost-card-fill'],
    'color-mix(in srgb, #abc 100%, transparent)', 'alpha 夹到 0 = 完全不透明');
  assert.deepEqual(V(null), { style: {}, classes: [] }, 'null 入参不抛');
  assert.deepEqual(V({ accent: 'nope', cardBg: null, anim: 'x' }), { style: {}, classes: [] }, '非法类型安全回落');

  const withBase = V({ accent: 'purple', cardBg: { color: '', alpha: 50 } }, { baseStyle: { color: 'inherit' } });
  assert.equal(withBase.style.color, 'inherit', 'opts.baseStyle 可透传，但不改外观变量口径');
  assert.equal(withBase.style['--roost-accent'], '#a371f7');
});

/* ---------------- 2. 持久化形状不变 / 预览不写盘 ---------------- */

test('2 持久化形状不变：readUiPref 仍是 6 字段整对象；草稿预览不产生 roost.ui.v1 写入', () => {
  resetStore();
  const { mod, root, act, setPrefsCalls } = setupPersonalize({ ...DEFAULT_PREFS, cardBg: { ...DEFAULT_PREFS.cardBg } });
  assert.deepEqual(mod.readUiPref(), {
    hidden: [], order: {}, accent: 'host', anim: true, cardBg: { color: '', alpha: 50 }, extTheme: false,
  }, '6 字段对象一字不改');

  let tree = act((t) => swatchByLabel(t, '紫').props.onClick());
  tree = act((t) => inputByClass(t, 'roost-pf-color').props.onChange({ target: { value: '#123456' } }));
  tree = act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: '73' } }));

  assert.equal(setPrefsCalls.length, 0, '预览阶段不调用 setPrefs');
  assert.equal(store['roost.ui.v1'], undefined, '预览不产生 roost.ui.v1 写入');
  assert.equal(root._style['--roost-accent'], '#a371f7', '根节点确实预览了紫色');
  assert.equal(root._style['--roost-card-fill'], 'color-mix(in srgb, #123456 27%, transparent)');
});

/* ---------------- 3. 草稿不写盘 / 不触发父级重渲染 ---------------- */

test('3 草稿：连续改 color/range 只更新根节点预览，store 未变、setPrefs 0 次', () => {
  resetStore();
  const h = setupPersonalize({ ...DEFAULT_PREFS, cardBg: { ...DEFAULT_PREFS.cardBg } });
  assert.deepEqual(h.root._style, {}, '初始根节点无注入');
  assert.deepEqual([...h.root._classes], []);

  const colors = ['#123456', '#abcdef', '#112233', '#445566', '#778899'];
  let tree = h.tree();
  for (const color of colors) {
    tree = h.act((t) => inputByClass(t, 'roost-pf-color').props.onChange({ target: { value: color } }));
    const expected = h.mod.appearanceVarsOf({
      accent: 'host', cardBg: { color, alpha: 50 }, anim: true,
    }).style['--roost-card-fill'];
    assert.equal(h.root._style['--roost-card-fill'], expected, `颜色 ${color} 应即时反映到根节点`);
    assert.equal(inputByClass(tree, 'roost-pf-color').props.value, color, '控件回显草稿值');
    const preview = byExactClass(tree, 'roost-appearance-preview')[0];
    assert.equal(preview.props.style['--roost-card-fill'], expected, '预览卡与根节点同源');
  }

  for (const alpha of [80, 65, 40, 15, 0]) {
    tree = h.act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: String(alpha) } }));
    const expected = h.mod.appearanceVarsOf({
      accent: 'host', cardBg: { color: '#778899', alpha }, anim: true,
    }).style['--roost-card-fill'];
    assert.equal(h.root._style['--roost-card-fill'], expected, `透明度 ${alpha} 应即时更新`);
    assert.equal(inputByClass(tree, 'roost-pf-alpha').props.value, alpha);
  }

  assert.equal(h.setPrefsCalls.length, 0, '连续预览期间 setPrefs 一次都不能调用');
  assert.equal(store['roost.ui.v1'], undefined, 'store 里没有出现 roost.ui.v1');
  const bar = byExactClass(tree, 'roost-appearance-bar')[0];
  assert.match(textOf(bar), /预览中（未应用）/);
  assert.equal(bar.props.role, 'status');
  assert.equal(bar.props['aria-live'], 'polite');
  assert.equal(buttonByText(tree, '应用').props.disabled, false);
  assert.equal(buttonByText(tree, '取消').props.disabled, false);
});

/* ---------------- 4. 应用一次提交 ---------------- */

test('4 应用：未改动时禁用；点「应用」只调 setPrefs 1 次完整草稿，写盘一次并 toast', () => {
  resetStore();
  const h = setupPersonalize({ ...DEFAULT_PREFS, cardBg: { ...DEFAULT_PREFS.cardBg } }, { parentCommit: true });
  let tree = h.tree();

  const applyBtn0 = buttonByText(tree, '应用');
  const cancelBtn0 = buttonByText(tree, '取消');
  assert.equal(applyBtn0.type, 'button');
  assert.equal(applyBtn0.props.disabled, true, '未改动时应用禁用');
  assert.equal(cancelBtn0.props.disabled, true, '未改动时取消禁用');
  assert.equal(cancelBtn0.type, 'button');

  tree = h.act((t) => swatchByLabel(t, '青').props.onClick());
  tree = h.act((t) => inputByClass(t, 'roost-pf-color').props.onChange({ target: { value: '#123456' } }));
  tree = h.act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: '73' } }));
  tree = h.act((t) => toggleSwitch(t, '界面动画'));
  tree = h.act((t) => toggleSwitch(t, '扩展页面跟随主题'));
  assert.equal(h.setPrefsCalls.length, 0, '应用前仍 0 次 setPrefs');
  assert.equal(store['roost.ui.v1'], undefined, '应用前不写盘');
  assert.equal(buttonByText(tree, '应用').props.disabled, false);

  tree = h.act((t) => buttonByText(t, '应用').props.onClick());
  assert.equal(h.setPrefsCalls.length, 1, '应用只提交一次');
  const submitted = h.setPrefsCalls[0];
  assert.deepEqual(submitted, {
    hidden: [], order: {}, accent: 'teal', anim: false,
    cardBg: { color: '#123456', alpha: 73 }, extTheme: true,
  }, '提交的是合并后的完整 6 字段 uiPref');
  assert.equal(h.parentWrites, 1, '持久化 effect 只写一次');
  assert.deepEqual(JSON.parse(store['roost.ui.v1']), submitted);
  assert.ok(h.toasts.some((x) => x.includes('已应用')), '应用后有 toast 提示');

  assert.equal(buttonByText(tree, '应用').props.disabled, true, '提交后回到未改动禁用态');
  assert.equal(buttonByText(tree, '取消').props.disabled, true);
  assert.deepEqual({ ...h.root._style }, h.mod.appearanceVarsOf(submitted).style, '根节点同步为已提交值');
  assert.ok(h.root._classes.has('no-anim'));
  assert.ok(!h.root._classes.has('card-transparent'));
});

/* ---------------- 5. 取消恢复已提交 ---------------- */

test('5 取消：恢复已提交紫色/卡片底，不残留预览值；已提交 host 时清掉预览变量', () => {
  resetStore();
  const committed = { ...DEFAULT_PREFS, accent: 'purple', cardBg: { color: '#123456', alpha: 50 } };
  const h = setupPersonalize(committed, { parentCommit: true });
  assert.equal(h.root._style['--roost-accent'], '#a371f7');
  assert.equal(h.root._style['--roost-accent-light'], '#7c3aed');
  assert.equal(h.root._style['--roost-card-fill'], 'color-mix(in srgb, #123456 50%, transparent)');

  let tree = h.act((t) => swatchByLabel(t, '青').props.onClick());
  tree = h.act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: '73' } }));
  assert.equal(h.root._style['--roost-accent'], '#2bb8b8', '预览切到青色');
  assert.equal(h.root._style['--roost-card-fill'], 'color-mix(in srgb, #123456 27%, transparent)');

  tree = h.act((t) => buttonByText(t, '取消').props.onClick());
  assert.equal(h.root._style['--roost-accent'], '#a371f7', '取消不能简单删键，要恢复已提交紫色');
  assert.equal(h.root._style['--roost-accent-light'], '#7c3aed');
  assert.equal(h.root._style['--roost-card-fill'], 'color-mix(in srgb, #123456 50%, transparent)',
    '卡片底回到已提交透明度，不残留 27% 预览值');
  assert.equal(h.setPrefsCalls.length, 0, '取消不调用 setPrefs');
  assert.equal(store['roost.ui.v1'], undefined, '取消不写盘');
  assert.equal(buttonByText(tree, '应用').props.disabled, true);

  // 已提交紫色 -> 草稿宿主 -> 根节点去掉变量 -> 取消恢复紫色
  tree = h.act((t) => swatchByLabel(t, '跟随宿主').props.onClick());
  assert.equal(h.root._style['--roost-accent'], undefined, '草稿跟随宿主时预览移除 --roost-accent');
  assert.equal(h.root._style['--roost-accent-light'], undefined);
  tree = h.act((t) => buttonByText(t, '取消').props.onClick());
  assert.equal(h.root._style['--roost-accent'], '#a371f7', '取消后紫色变量回来');
  assert.equal(h.root._style['--roost-accent-light'], '#7c3aed');

  // 已提交默认（无 card-fill）：预览出现 -> 取消后不残留
  const h2 = setupPersonalize({ ...DEFAULT_PREFS, cardBg: { ...DEFAULT_PREFS.cardBg } });
  assert.equal(h2.root._style['--roost-card-fill'], undefined);
  h2.act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: '73' } }));
  assert.ok(h2.root._style['--roost-card-fill'], '预览期有 card-fill');
  h2.act((t) => buttonByText(t, '取消').props.onClick());
  assert.equal(h2.root._style['--roost-card-fill'], undefined, '取消后无预览残留');
});

/* ---------------- 6. 卸载清理 ---------------- */

test('6 卸载：根节点恢复已提交外观，无草稿变量/类泄漏，无全局监听', () => {
  resetStore();
  const committed = { ...DEFAULT_PREFS, accent: 'purple', cardBg: { color: '', alpha: 50 } };
  const h = setupPersonalize(committed);
  assert.equal(h.root._style['--roost-accent'], '#a371f7');

  h.act((t) => swatchByLabel(t, '青').props.onClick());
  h.act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: '100' } }));
  h.act((t) => toggleSwitch(t, '界面动画'));
  assert.equal(h.root._style['--roost-accent'], '#2bb8b8');
  assert.equal(h.root._style['--roost-card-fill'], 'transparent');
  assert.ok(h.root._classes.has('card-transparent'));
  assert.ok(h.root._classes.has('no-anim'));

  h.rt.unmount();
  assert.equal(h.root._style['--roost-accent'], '#a371f7', '卸载恢复已提交紫色');
  assert.equal(h.root._style['--roost-accent-light'], '#7c3aed');
  assert.equal(h.root._style['--roost-card-fill'], undefined, '未提交的 card-fill 不泄漏');
  assert.ok(!h.root._classes.has('card-transparent'), '未提交的 card-transparent 移除');
  assert.ok(!h.root._classes.has('no-anim'), '未提交的 no-anim 移除');

  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const slice = src.slice(src.indexOf('function PersonalizeTab'), src.indexOf('function RoostPage'));
  assert.ok(slice.includes('useEffect(() => () =>'), '卸载 cleanup 必须在组件源码里');
  assert.equal(slice.includes('addEventListener'), false, '个性化页不挂全局监听，避免泄漏');
});

/* ---------------- 7. 校验与安全 ---------------- */

test('7 mergeCardBg 校验：拒注入 / 越界夹取 / 非法类型不抛；applyPreviewToRoot 只动自管键', () => {
  const mod = loadClient(plainReact());
  const M = mod.mergeCardBg;
  assert.deepEqual(M({ color: '#123456', alpha: 50 }, { color: 'red;background:black' }),
    { color: '', alpha: 50 }, '注入串被拒，颜色回落跟随主题');
  assert.deepEqual(M({ color: '#123456', alpha: 50 }, { alpha: 999 }), { color: '#123456', alpha: 100 });
  assert.deepEqual(M({ color: '#123456', alpha: 50 }, { alpha: -5 }), { color: '#123456', alpha: 0 });
  assert.deepEqual(M({ color: '#123456', alpha: 50 }, { alpha: '73' }), { color: '#123456', alpha: 73 });
  assert.deepEqual(M({ color: '#abc', alpha: 50 }, {}), { color: '#abc', alpha: 50 }, '#rgb 合法');
  assert.deepEqual(M({ color: '#abcd', alpha: 50 }, {}), { color: '', alpha: 50 }, '非 #rgb/#rrggbb 拒掉');
  assert.deepEqual(M(null, null), { color: '', alpha: 50 }, 'null 不抛');
  assert.deepEqual(M({ color: '#123456', alpha: 50 }, { alpha: 'abc' }), { color: '#123456', alpha: 50 }, '坏类型回落默认');
  assert.deepEqual(M({ color: '#123456', alpha: 50 }, { alpha: { bad: true } }), { color: '#123456', alpha: 50 });

  const root = makeRootEl();
  root.style.setProperty('--dsw-alias-bg-base', '#101010');
  root.classList.add('roost-root', 'keep-me');
  mod.applyPreviewToRoot(null, {}, [], 'null 根节点静默跳过');
  mod.applyPreviewToRoot(root, { '--roost-accent': '#a371f7', '--roost-accent-light': '#7c3aed' }, ['no-anim']);
  assert.equal(root._style['--roost-accent'], '#a371f7');
  assert.equal(root._style['--dsw-alias-bg-base'], '#101010', '不碰宿主令牌/其他内联样式');
  assert.ok(root._classes.has('no-anim'));
  assert.ok(root._classes.has('roost-root') && root._classes.has('keep-me'), '不碰其他类名');
  mod.applyPreviewToRoot(root, {}, []);
  assert.equal(root._style['--roost-accent'], undefined);
  assert.equal(root._style['--dsw-alias-bg-base'], '#101010');
  assert.ok(!root._classes.has('no-anim'));
  assert.ok(root._classes.has('roost-root') && root._classes.has('keep-me'));

  /** 无 setProperty/classList 的纯对象桩也能工作（测试/旧环境兼容） */
  const plain = { style: { '--dsw-alias-bg-base': '#101010' }, className: 'roost-root keep-me' };
  mod.applyPreviewToRoot(plain, { '--roost-card-fill': 'transparent' }, ['card-transparent']);
  assert.equal(plain.style['--roost-card-fill'], 'transparent');
  assert.equal(plain.style['--dsw-alias-bg-base'], '#101010');
  assert.match(plain.className, /\bcard-transparent\b/);
  mod.applyPreviewToRoot(plain, {}, []);
  assert.equal(plain.style['--roost-card-fill'], undefined);
  assert.doesNotMatch(plain.className, /\bcard-transparent\b/);
  assert.match(plain.className, /\broost-root\b/);

  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.equal((src.match(/color-mix\(in srgb, \$\{cardPref\.color\}/g) || []).length, 1,
    '自定义卡片底的 color-mix 公式只允许一份（appearanceVarsOf 同源）');
  assert.equal((src.match(/Math\.round\(8 \* opacity\)/g) || []).length, 1,
    '跟随主题的卡片底公式也只允许一份');
});

/* ---------------- 8. 预览卡 / CSS / extTheme ---------------- */

test('8 预览卡与 CSS：同源 inline 样式、无写死 hex、窄屏/减动效；extTheme 预览不发 postMessage', () => {
  resetStore();
  const h = setupPersonalize({ ...DEFAULT_PREFS, cardBg: { ...DEFAULT_PREFS.cardBg } });
  let tree = h.tree();
  let preview = byExactClass(tree, 'roost-appearance-preview')[0];
  assert.ok(preview, 'PersonalizeTab 顶部要有 .roost-appearance-preview 样例卡');
  assert.equal(preview.props['aria-hidden'], 'true', '样例卡纯装饰，不抢读屏');
  assert.deepEqual(preview.props.style, {}, '默认偏好：inline 无注入');

  tree = h.act((t) => swatchByLabel(t, '紫').props.onClick());
  tree = h.act((t) => inputByClass(t, 'roost-pf-color').props.onChange({ target: { value: '#123456' } }));
  tree = h.act((t) => inputByClass(t, 'roost-pf-alpha').props.onChange({ target: { value: '73' } }));
  preview = byExactClass(tree, 'roost-appearance-preview')[0];
  assert.deepEqual(preview.props.style, h.mod.appearanceVarsOf({
    ...DEFAULT_PREFS, accent: 'purple', cardBg: { color: '#123456', alpha: 73 },
  }).style, '预览卡 inline style 由 appearanceVarsOf 同源生成');

  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  const cssStart = src.indexOf('/* 外观实时预览');
  const cssEnd = src.indexOf('/* 首次接入向导', cssStart);
  assert.ok(cssStart > 0 && cssEnd > cssStart, 'CSS 区应有外观预览样式块');
  const css = src.slice(cssStart, cssEnd);
  for (const token of [
    '.roost-appearance-bar', '.roost-appearance-preview',
    'background:var(--roost-card-fill,var(--card-fill))',
    '@container (max-width: 420px)', '@media (prefers-reduced-motion:reduce)',
    'button:focus-visible{outline:2px solid var(--accent)',
  ]) assert.ok(css.includes(token), `外观预览 CSS 缺 ${token}`);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, '外观预览 CSS 不许写死 hex，只用令牌/变量');
  assert.equal(/rgba?\(/.test(css), false, '外观预览 CSS 不许写死 rgba 色值');

  const slice = src.slice(src.indexOf('function PersonalizeTab'), src.indexOf('function RoostPage'));
  assert.ok(slice.includes('applyPreviewToRoot'), 'PersonalizeTab 预览走 applyPreviewToRoot');
  assert.ok(slice.includes('appearanceVarsOf'), 'PersonalizeTab 用同源 appearanceVarsOf');
  assert.equal(slice.includes('postMessage'), false, '预览分支不向扩展 iframe postMessage');

  // 只切 extTheme：进入草稿（可应用/取消），不改根样式，不调 setPrefs，不发消息
  const beforeStyle = { ...h.root._style };
  const beforeClasses = [...h.root._classes];
  tree = h.act((t) => toggleSwitch(t, '扩展页面跟随主题'));
  assert.equal(h.setPrefsCalls.length, 0, '预览阶段 extTheme 不提交');
  assert.equal(store['roost.ui.v1'], undefined);
  assert.deepEqual({ ...h.root._style }, beforeStyle, 'extTheme 不影响根节点外观预览');
  assert.deepEqual([...h.root._classes], beforeClasses);
  assert.match(textOf(byExactClass(tree, 'roost-appearance-bar')[0]), /预览中（未应用）/);
});
