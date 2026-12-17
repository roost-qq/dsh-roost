/**
 * 029 · 人物墙增加备注（notes）与标签筛选。
 *
 * 两半各测各的：
 *   · 数据半边（`src/profiles.js`）——备注的写入语义。**重点是"覆盖"不是"累积"**：
 *     `impression/tips/dislikes` 走 `accumulate()` 按句攒，备注要是也走那条路，
 *     用户每次失焦保存都会把旧备注再接一遍。
 *   · 面板半边（`client/client.js`）——筛选纯函数 + 人物页渲染。筛选逻辑放在
 *     client 里（浏览器侧没有 fs，拿不到 ts-src），所以照 `filterStars` 的老规矩
 *     导出成纯函数，在 Node 里单独断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as profilesMod from '../src/profiles.js';

const { createProfiles } = profilesMod;
/**
 * 故意不用 `import { NOTES_MAX }`：基线还没有这个导出，静态具名导入会让整份文件
 * 在加载期就挂掉，「修前必红」只能得到"14 条一起红"这种没有鉴别力的结论。
 * 走命名空间取值，基线时是 `undefined`，逐条用例各自红。
 */
const NOTES_MAX = profilesMod.NOTES_MAX;

/* ---------------- 数据半边：备注写入 ---------------- */

function fresh(seed = []) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-notes-'));
  const file = join(dir, 'profiles.json');
  writeFileSync(file, JSON.stringify(seed), 'utf8');
  return {
    dir,
    file,
    raw: () => readFileSync(file, 'utf8'),
    mtime: () => statSync(file).mtimeMs,
    store: () => createProfiles({ file, now: () => 1700000000000 }),
    done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }),
  };
}

/** 老版本写出来的行：没有 notes 字段 */
const LEGACY = [{ key: 'u1', name: '小明', impression: '爱打球', tags: ['同事'], at: 1, hits: 3 }];

test('T1：notes 超 200 字截断到 NOTES_MAX（不报错）', () => {
  const f = fresh(LEGACY);
  try {
    const p = f.store();
    const r = p.edit('u1', { notes: '字'.repeat(300) });
    assert.equal(r.ok, true, r.message);
    const row = p.recent(0)[0];
    assert.equal(Array.from(row.notes).length, NOTES_MAX);
    assert.equal(NOTES_MAX, 200, '上限常量本身要对得上任务书（200）');
  } finally { f.done(); }
});

test('T1b：notes 是覆盖式写入，连存两次不会累积（不能走 accumulate）', () => {
  const f = fresh(LEGACY);
  try {
    const p = f.store();
    p.edit('u1', { notes: '第一次写的备注' });
    p.edit('u1', { notes: '第二次改过的备注' });
    const row = p.recent(0)[0];
    assert.equal(row.notes, '第二次改过的备注');
    assert.ok(!row.notes.includes('第一次'), '旧备注不该被拼在新备注后面');
    /** 同一段话连存两次也只该有一份（accumulate 去重后也会留一份，这里一并钉住） */
    p.edit('u1', { notes: '第二次改过的备注' });
    assert.equal(p.recent(0)[0].notes, '第二次改过的备注');
  } finally { f.done(); }
});

test('T2：老行没有 notes —— 读出来按空串用，且只读不写盘', () => {
  const f = fresh(LEGACY);
  try {
    const before = f.raw();
    const beforeAt = f.mtime();
    const p = f.store();
    const row = p.recent(0)[0];
    assert.equal(row.notes ?? '', '', '老行没有 notes，读出来按空串用');
    /** 读注入块也不该顺手补一个 notes:'' 写回去 */
    p.text({ enabled: true, day: '2026-01-01' });
    assert.equal(f.raw(), before, '只读不该改文件字节');
    assert.equal(f.mtime(), beforeAt, '只读不该写盘（mtime 不变）');
  } finally { f.done(); }
});

test('T2b：给老行补 notes，其它字段（除 at 时间戳）原样不动', () => {
  const f = fresh(LEGACY);
  try {
    const p = f.store();
    assert.equal(p.edit('u1', { notes: '这人是同事，别聊工作' }).ok, true);
    const raw = JSON.parse(f.raw())[0];
    assert.equal(raw.notes, '这人是同事，别聊工作');
    /** 老字段一个不少、值不变、顺序也不变（只在末尾追加新字段） */
    const kept = Object.keys(raw).filter((k) => !['at', 'notes', 'ownerFields'].includes(k));
    assert.deepEqual(kept, Object.keys(LEGACY[0]).filter((k) => k !== 'at'), '老字段的键序不该被打乱');
    for (const k of kept) assert.deepEqual(raw[k], LEGACY[0][k], `字段 ${k} 被改动了`);
    /** 手填就锁住：这是 edit() 既有的 ownerFields 语义，notes 复用它 */
    assert.deepEqual(raw.ownerFields, ['notes']);
  } finally { f.done(); }
});

test('T6：备注清空 → ownerFields 里不再有 notes（交还自动提炼）', () => {
  const f = fresh(LEGACY);
  try {
    const p = f.store();
    p.edit('u1', { notes: '先写一段' });
    assert.deepEqual(p.recent(0)[0].ownerFields, ['notes']);
    p.edit('u1', { notes: '' });
    const row = p.recent(0)[0];
    assert.equal(row.notes, '');
    assert.ok(!(row.ownerFields || []).includes('notes'), '清空后不该还锁着这个字段');
    /** 清空的是 notes，别的已锁字段不能被顺手解锁 */
    p.edit('u1', { tips: '别催他' });
    p.edit('u1', { notes: '' });
    assert.deepEqual(p.recent(0)[0].ownerFields, ['tips']);
  } finally { f.done(); }
});

test('备注不注入提示词：render 里一个字符都不带（本任务只做面板可见）', () => {
  const f = fresh(LEGACY);
  try {
    const p = f.store();
    p.edit('u1', { notes: '面板里自己看的备注' });
    const txt = p.text({ enabled: true, day: '2026-01-01' });
    assert.match(txt, /爱打球/, '印象照旧进稳定段');
    assert.ok(!txt.includes('面板里自己看的备注'), '备注不该进提示词');
  } finally { f.done(); }
});

test('「不再记住」把备注一起清掉（档案正文不该只清一半）', () => {
  /** 直接按"新版本写出来的行"落盘：基线跑这条会红，才说明用例有鉴别力 */
  const f = fresh([{ key: 'u1', name: '小明', impression: '爱打球', notes: '这人是同事', ownerFields: ['notes'], at: 1, hits: 1 }]);
  try {
    const p = f.store();
    assert.equal(p.recent(0)[0].notes, '这人是同事', '前置条件：盘里确实有备注');
    p.setNoMemory('u1', true);
    const row = p.recent(0)[0];
    assert.equal(row.noMemory, true);
    assert.equal(row.notes, undefined);
    assert.deepEqual(row.ownerFields, undefined);
  } finally { f.done(); }
});

/* ---------------- 面板半边：筛选纯函数 + 人物页渲染 ---------------- */

/** 够用的 React 替身（同 test/client-render.test.js，只实现本页用到的 hook） */
function makeReact() {
  const hooks = [];
  let i = 0;
  return {
    reset() { i = 0; hooks.length = 0; },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = i++;
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init;
        return [hooks[k], (v) => { hooks[k] = v; }];
      },
      useEffect: () => { i++; },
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
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  let mod = null;
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})); },
    },
  };
  globalThis.__roostClientWindow = win;
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win);
  return mod;
}

/** 函数组件真的执行掉（子组件不调等于没测，见 client-render.test.js 的说明） */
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

/** 人物页 01–06 的编号（沿用 client-render.test.js 的口径：roost-sec-n） */
function numsOf(node) {
  const out = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (String(n.props?.className || '').includes('roost-sec')) {
      const kids = Array.isArray(n.props?.children) ? n.props.children : [];
      const head = kids.find((c) => String(c?.props?.className || '').includes('roost-sec-h'));
      const hk = Array.isArray(head?.props?.children) ? head.props.children : [];
      const num = hk.find((c) => String(c?.props?.className || '').includes('roost-sec-n'));
      const numTxt = textOf(num);
      /** 无编号的小节（群印象那张总览卡）不算进编号序列 */
      if (numTxt) out.push(numTxt);
      return;
    }
    walk(n.props?.children);
  })(node);
  return out;
}

/** 可交互控件数（input / button / textarea / select）——「只增不减」的量尺 */
function controlsOf(node) {
  let n = 0;
  (function walk(x) {
    if (!x || typeof x !== 'object') return;
    if (Array.isArray(x)) return x.forEach(walk);
    if (['input', 'button', 'textarea', 'select'].includes(x.type)) n++;
    walk(x.props?.children);
  })(node);
  return n;
}

const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
};

/** 人物页要的假快照（字段形状照 /memory 返回） */
const memFixture = {
  chatId: 'G1',
  profiles: [{ name: '阿岚', impression: '爱在半夜发图', tips: '别催她睡' }],
  events: [],
  graph: { stats: { entities: 0, edges: 0, ended: 0, episodes: 0 }, edges: [] },
  chats: [], scene: null,
};
const tabProps = (extra = {}) => ({
  mem: memFixture, toast: () => {}, reload: () => {},
  quick: async () => ({ ok: true }), busy: false, setTab: () => {},
  ...extra,
});

/** 筛选用的假人物表：标签大小写混着来，备注里带"同事" */
const ROWS = [
  { key: 'u1', name: '小明', alias: '明明', tags: ['同事'], notes: '这人是同事，别聊工作' },
  { key: 'u2', name: '小红', tags: ['同事', '球友'], notes: '' },
  { key: 'u3', name: '阿岚', tags: ['Work'], notes: '半夜发图' },
  { key: 'u4', name: '老王', tags: [] },
];
const namesOf = (rows) => rows.map((r) => r.name);

test('T3：标签筛选——多选取并集，大小写归一', () => {
  const rt = makeReact();
  const { filterPeople } = loadClient(rt.React);
  assert.deepEqual(namesOf(filterPeople(ROWS, { tags: ['同事'] })), ['小明', '小红']);
  assert.deepEqual(namesOf(filterPeople(ROWS, { tags: ['球友', 'work'] })), ['小红', '阿岚'],
    '多选是并集；work 要能命中 Work');
  assert.deepEqual(namesOf(filterPeople(ROWS, { tags: ['不存在'] })), []);
  assert.deepEqual(namesOf(filterPeople(ROWS, { tags: [] })), namesOf(ROWS), '全不选 = 不筛');
});

test('T4：搜索匹配 name / 称呼 / notes', () => {
  const rt = makeReact();
  const { filterPeople } = loadClient(rt.React);
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: '同事' })), ['小明'], '备注命中');
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: '明明' })), ['小明'], '称呼命中');
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: 'U4' })), ['老王'], 'key 命中且不分大小写');
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: '阿岚' })), ['阿岚']);
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: '没有这个人' })), []);
  /** 标签 + 关键字同时生效（先过标签再过关键字） */
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: '小红', tags: ['球友'] })), ['小红']);
});

test('T5：空条件原样返回全量、顺序不变（清空筛选能回到原样）', () => {
  const rt = makeReact();
  const { filterPeople } = loadClient(rt.React);
  const out = filterPeople(ROWS);
  assert.deepEqual(namesOf(out), namesOf(ROWS));
  assert.deepEqual(namesOf(filterPeople(ROWS, { q: '   ', tags: [] })), namesOf(ROWS), '纯空格等于没搜');
  assert.deepEqual(namesOf(filterPeople(null, { q: 'x' })), [], '没数据不炸');
});

test('标签池：去重、大小写归一，但显示保留用户填的原样', () => {
  const rt = makeReact();
  const { collectTags } = loadClient(rt.React);
  assert.deepEqual(collectTags(ROWS), ['同事', '球友', 'Work']);
  assert.deepEqual(collectTags([{ tags: ['Work'] }, { tags: ['work', ' 同事 '] }]), ['Work', '同事']);
  assert.deepEqual(collectTags(null), []);
});

test('T7：人物页照样渲染（01–06 不断号），控件只增不减', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const tree = expand(mod.PeopleTab(tabProps()), rt);
  assert.deepEqual(numsOf(tree), ['01', '02', '03', '04', '05', '06'], '人物页编号不该动');
  const txt = textOf(tree);
  for (const must of ['人物墙（1）', '全部', '久未联系', '不造假维度', '熟人小档案（1）']) {
    assert.ok(txt.includes(must), `人物页缺少「${must}」`);
  }
  /** 基线（改前）同一 fixture 下的控件数：20。只许增不许减 */
  assert.ok(controlsOf(tree) >= 20, `控件数不该减少（现在 ${controlsOf(tree)}）`);
});

test('T7b：档案里真有标签时，人物墙画出可点的标签 chips', () => {
  const rt = makeReact();
  const mod = loadClient(rt.React);
  const mem = {
    ...memFixture,
    profiles: [
      { name: '小明', tags: ['同事'] },
      { name: '小红', tags: ['同事', '球友'] },
    ],
  };
  const tree = expand(mod.PeopleTab(tabProps({ mem })), rt);
  const txt = textOf(tree);
  assert.ok(txt.includes('同事'), '标签池要画出来');
  assert.ok(txt.includes('球友'), '多个标签都要在');
  assert.equal(txt.split('同事').length - 1, 1, '同名标签只该有一个 chip');
  /** 有标签时控件只增：基线 20 + 两个 chip = 22 */
  assert.ok(controlsOf(tree) >= 22, `标签 chips 要真的画成可点的控件（现在 ${controlsOf(tree)}）`);
  assert.ok(numsOf(tree).join(',') === '01,02,03,04,05,06', '加了 chips 也不能多出小节');
});

test('T7c：人物详情里有备注框（4 行、失焦保存、走 persona.edit）', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.ok(src.includes('备注（只在这里看得见，不进提示词）'), '详情要能写备注');
  assert.ok(src.includes("quick('persona.edit'"), '备注走现有写入口，不新增路由');
  assert.ok(src.includes('onBlur: saveNotes'), '失焦保存（不是每敲一个字就发请求）');
  assert.ok(src.includes('rows: 4'), '备注框 4 行');
  assert.ok(!src.includes('/person/notes'), '不许偷偷新增 HTTP 路由');
});

test('U45 B1：人物编辑改读详情 + diff patch；记忆栏分页不新增 HTTP 路由', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');
  assert.ok(src.includes('let person = detail?.person || null'), 'startEdit 读详情');
  assert.ok(src.includes('patch: diff'), '只提交差异字段');
  assert.ok(src.includes('共 ${Number(memBlock?.total) || 0} 条'), '记忆栏显示共 N 条');
  assert.ok(src.includes('加载更多'), 'hasMore 时出加载更多');
  assert.ok(!src.includes('/person/notes'), '分页不新增 /person/notes 路由');
});
