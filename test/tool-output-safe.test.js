/**
 * 工具返回值净化：免疫宿主的「value is not lossless JSON」
 * ========================================================
 *
 * 为什么单独测这一层：DSH 宿主对 `execute()` 的返回值逐属性查原型与值类型，
 * **不走 `toJSON`**，`undefined` 键、`NaN`、`Date`、`Buffer`、`Map`、循环引用
 * 一律当场拒绝。而这类失败的特点是「日志里看不出、`JSON.stringify` 正常」，
 * 出了事只能靠猜——所以净化层本身必须钉死，不能靠人工试。
 *
 * 三个测试目标，按重要性排：
 *   1. **合法值一个字节都不改**（T2 是生命线）。净化层要是动了合法值，等于
 *      给 42 个工具同时加随机副作用，比原 bug 更糟。
 *   2. 非法值全部被换成宿主收得下的形态（T1 / T4 / T5）。
 *   3. 包装没改语义：同步还是同步、异步还是 Promise（T7）。
 *
 * 文件里的 `lossless()` 是**宿主快照校验的复刻**（照调查报告 §3.1 的判定规则），
 * 用来证明「净化后的值真能过宿主那一关」，而不是只看净化函数自己的口径。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { jsonSafe, wrapExecute, shapeTool } from '../src/tools.js';
import { buildGroupToolDefs } from '../src/group-tools.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ *
 * 宿主快照校验的复刻（调查报告 §3.1）
 * ------------------------------------------------------------------ */

/**
 * 判断一个值能不能过宿主那一关。
 *
 * 规则**逐条对齐**从 DSH `app.asar` 抽出来的 `walkJsonValue`
 * （2026-12-10 抽取，见报告 §四）：
 *   · `null` / 布尔 / 字符串直接过；
 *   · 数字只拒 `!Number.isFinite` 与 `-0`——**大数（1e21）是收的**，
 *     别自己加 `isSafeInteger`，那会误判（1.5e300 也是整数）；
 *   · 对象原型必须是 `Object.prototype` 或 `null`，且**自有键必须全是
 *     可枚举字符串键**（Symbol 键、不可枚举自有属性都判死）；
 *   · 数组原型必须是 `Array.prototype`，自有键数必须恰好 `length + 1`
 *     （不许有洞、不许带额外属性）；
 *   · 其余（Date / Map / Set / Buffer / TypedArray / 类实例 / BigInt /
 *     函数 / Symbol / 循环引用）一律不合法。
 */
function lossless(v, path = new WeakSet()) {
  if (v === null) return true;
  const t = typeof v;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(v) && !Object.is(v, -0);
  if (t !== 'object') return false;
  if (path.has(v)) return false;
  path.add(v);
  try {
    const ownKeys = Reflect.ownKeys(v);
    if (ownKeys.some((k) => typeof k !== 'string')) return false;

    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype) return false;
      /** 数组的自有键恰好是 `length` + 每个下标（`length` 本身不可枚举，不参与这条判定） */
      if (ownKeys.length !== v.length + 1) return false;
      for (let i = 0; i < v.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(v, i)) return false;
        if (!lossless(v[i], path)) return false;
      }
      return true;
    }

    /** 对象的自有键必须**全是可枚举字符串键**（Symbol 键、不可枚举属性宿主都判死） */
    if (ownKeys.some((k) => !Object.prototype.propertyIsEnumerable.call(v, k))) return false;
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const k of ownKeys) {
      /** 关键：**键在、值是 undefined** 也要判死（这就是 qq_mute 原 bug） */
      if (v[k] === undefined) return false;
      if (!lossless(v[k], path)) return false;
    }
    return true;
  } finally {
    path.delete(v);
  }
}

/** 类实例夹具（原型不是 Object.prototype） */
class Point {
  constructor(x, y) {
    this.x = x;
    this.y = y;
  }

  get length() {
    return Math.hypot(this.x, this.y);
  }
}

/* ------------------------------------------------------------------ *
 * T1：24 类值逐一断言
 * ------------------------------------------------------------------ */

const NULL_PROTO = Object.assign(Object.create(null), { a: 1, b: 'x' });

/** 合法 8 类：`same: true` 表示必须原样（deepStrictEqual 含原型） */
const LEGAL = [
  { name: 'L1 null', value: null },
  { name: 'L2 布尔', value: false },
  { name: 'L3 字符串（含中文/引号/换行）', value: '中文 with "quotes"\n换行\t' },
  { name: 'L4 安全整数', value: Number.MAX_SAFE_INTEGER },
  { name: 'L5 浮点', value: 1.5 },
  { name: 'L6 纯数组', value: [1, 'a', null, true, 1.5] },
  { name: 'L7 纯对象', value: { ok: true, n: 3, s: 'x', nested: { deep: [1, 2] } } },
  { name: 'L8 无原型对象', value: NULL_PROTO },
];

/** 非法 16 类：每项给出「净化后应当长什么样」的断言 */
const ILLEGAL = [
  {
    name: 'I1 对象键 undefined → 删键',
    value: { a: 1, b: undefined },
    check: (out) => {
      assert.deepStrictEqual(Object.keys(out), ['a']);
      assert.equal('b' in out, false, '是删键，不是 b:null');
    },
  },
  {
    name: 'I2 数组元素 undefined → null',
    value: [1, undefined, 3],
    check: (out) => assert.deepStrictEqual(out, [1, null, 3]),
  },
  { name: 'I3 NaN → null', value: NaN, check: (out) => assert.equal(out, null) },
  { name: 'I4 Infinity → null', value: Infinity, check: (out) => assert.equal(out, null) },
  { name: 'I5 -Infinity → null', value: -Infinity, check: (out) => assert.equal(out, null) },
  {
    name: 'I6 -0 → 0',
    value: -0,
    check: (out) => {
      assert.equal(Object.is(out, -0), false, '不能还是 -0');
      assert.equal(out, 0);
    },
  },
  { name: 'I7 BigInt → 字符串', value: 10n, check: (out) => assert.equal(out, '10') },
  {
    name: 'I8 函数 → 删键',
    value: { ok: true, fn: () => 1 },
    check: (out) => {
      assert.deepStrictEqual(Object.keys(out), ['ok']);
      assert.equal('fn' in out, false);
    },
  },
  {
    name: 'I9 Symbol → 删键',
    value: { ok: true, sym: Symbol('s') },
    check: (out) => assert.deepStrictEqual(Object.keys(out), ['ok']),
  },
  {
    name: 'I10 Buffer → 带标注的文本',
    value: Buffer.from('hi 中文', 'utf8'),
    check: (out) => assert.deepStrictEqual(out, { type: 'binary', encoding: 'utf8', text: 'hi 中文' }),
  },
  {
    name: 'I11 Uint8Array（真二进制）→ base64',
    value: new Uint8Array([0xff, 0xfe, 0x00]),
    check: (out) => {
      assert.equal(out.type, 'binary');
      assert.equal(out.encoding, 'base64');
      assert.equal(out.base64, Buffer.from([0xff, 0xfe, 0x00]).toString('base64'));
    },
  },
  {
    name: 'I12 Date → ISO',
    value: new Date('2026-12-10T00:00:00.000Z'),
    check: (out) => assert.equal(out, '2026-12-10T00:00:00.000Z'),
  },
  {
    name: 'I13 Map → [[键, 值], …]',
    value: new Map([['a', 1], ['b', { c: 2 }]]),
    check: (out) => assert.deepStrictEqual(out, [['a', 1], ['b', { c: 2 }]]),
  },
  {
    name: 'I14 Set → 数组',
    value: new Set([1, 'two']),
    check: (out) => assert.deepStrictEqual(out, [1, 'two']),
  },
  {
    name: 'I15 类实例 → 取自有字段',
    value: { p: new Point(3, 4) },
    check: (out) => assert.deepStrictEqual(out, { p: { x: 3, y: 4 } }),
  },
  {
    name: 'I16 Error → {name,message,stack?}',
    value: { err: new TypeError('炸了') },
    check: (out) => {
      assert.equal(out.err.name, 'TypeError');
      assert.equal(out.err.message, '炸了');
      assert.equal(typeof out.err.stack, 'string');
    },
  },
];

test('T1 24 类值逐一断言：合法 8 类原样、非法 16 类被换/删，且结果全部过宿主快照', () => {
  assert.equal(LEGAL.length + ILLEGAL.length, 24, '表必须是 8 + 16 = 24 类');

  for (const c of LEGAL) {
    const out = jsonSafe(c.value);
    assert.deepStrictEqual(out, c.value, `${c.name}：合法值必须原样`);
    assert.ok(lossless(out), `${c.name}：净化后要过宿主快照`);
  }

  for (const c of ILLEGAL) {
    assert.equal(lossless(c.value), false, `${c.name}：这个输入本来就过不了宿主快照（夹具有效性）`);
    const out = jsonSafe(c.value);
    c.check(out);
    assert.ok(lossless(out), `${c.name}：净化后必须过宿主快照，实际 ${JSON.stringify(out)}`);
  }
});

/* ------------------------------------------------------------------ *
 * T2：合法值逐字节不变（生命线）
 * ------------------------------------------------------------------ */

test('T2 合法值逐字节不变：键序、字符串、数字精度、原型一个都不动', () => {
  const sample = { ok: true, n: 1.5, s: '中文', a: [1, 2], o: { x: null } };
  const snapshot = JSON.stringify(sample);
  const out = jsonSafe(sample);

  assert.deepStrictEqual(out, sample, '深比较必须完全相等');
  assert.equal(JSON.stringify(out), snapshot, '序列化结果必须一字不差');
  assert.deepStrictEqual(Object.keys(out), ['ok', 'n', 's', 'a', 'o'], '键序不能变');

  /** 更刁的样本：空串/空容器/大安全整数/浮点误差/emoji/特殊字符/20 个键 */
  const wide = {};
  for (let i = 0; i < 20; i += 1) wide[`k${i}`] = i;
  const hard = {
    emptyString: '',
    emptyArray: [],
    emptyObject: {},
    bigSafe: Number.MAX_SAFE_INTEGER,
    minSafe: Number.MIN_SAFE_INTEGER,
    float: 0.1 + 0.2,
    tiny: 5e-324,
    huge: 1.7976931348623157e308,
    /** 宿主只拒 `!isFinite` 和 `-0`：1e21 这种**超出安全整数**的数它是收的，不许动 */
    bigNum: 1e21,
    emoji: '🎴🀄️',
    ctrl: '\u0000\u001f',
    nullProto: Object.assign(Object.create(null), { only: 1 }),
    wide,
    nested: [{ a: [{ b: [[[null]]] }] }],
  };
  const hardSnapshot = JSON.stringify(hard);
  const outHard = jsonSafe(hard);
  assert.deepStrictEqual(outHard, hard);
  assert.equal(JSON.stringify(outHard), hardSnapshot);
  assert.equal(Object.getPrototypeOf(outHard.nullProto), null, '无原型对象不能变成普通对象');
  assert.deepStrictEqual(Object.keys(outHard.wide), Object.keys(wide), '20 个键的顺序也要一致');

  /** 纯函数：不许写回入参 */
  assert.deepStrictEqual(sample, JSON.parse(snapshot), '入参被改过了');
  assert.equal(sample.o.x, null);

  /**
   * `__proto__` 是自有可枚举键的对象（`JSON.parse` 就能造出来）：
   * 复制时必须按**数据属性**写回，不能用 `out[k] = …`——那会走 setter 改原型，
   * 结果是「键丢了 + 原型被污染」。
   */
  const tricky = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
  const outTricky = jsonSafe(tricky);
  assert.equal(Object.getPrototypeOf(outTricky), Object.prototype, '原型不能被污染');
  assert.equal({}.polluted, undefined, '全局 Object.prototype 不能被污染');
  assert.deepStrictEqual(Object.keys(outTricky), ['__proto__', 'ok'], '__proto__ 必须作为普通键保留');
  assert.deepStrictEqual(outTricky.__proto__, { polluted: true });
  assert.ok(lossless(outTricky));
});

/* ------------------------------------------------------------------ *
 * T3：undefined 在对象里删键、在数组里变 null
 * ------------------------------------------------------------------ */

test('T3 对象里 undefined 删键（不是 null）；数组里 undefined 变 null；稀疏数组不留洞', () => {
  const out = jsonSafe({ keep: 1, drop: undefined, also: { deep: undefined, ok: 2 } });
  assert.deepStrictEqual(Object.keys(out), ['keep', 'also']);
  assert.deepStrictEqual(Object.keys(out.also), ['ok']);

  const arr = jsonSafe([1, undefined, 3]);
  assert.deepStrictEqual(arr, [1, null, 3]);
  assert.equal(arr.length, 3);

  /** 稀疏：`[1, , 3]` + 尾部放大长度 */
  const sparse = [1, , 3];
  sparse[5] = 6;
  const fixed = jsonSafe(sparse);
  assert.deepStrictEqual(fixed, [1, null, 3, null, null, 6]);
  assert.equal(fixed.length, 6);
  for (let i = 0; i < fixed.length; i += 1) {
    assert.ok(i in fixed, `下标 ${i} 不能是洞`);
  }
  assert.ok(lossless(fixed), '稀疏数组净化后要过宿主快照');

  /** 顶层 undefined（工具什么都没返回）→ null */
  assert.equal(jsonSafe(undefined), null);
});

/* ------------------------------------------------------------------ *
 * T4：Buffer / Date / Map / Set / BigInt 的形态
 * ------------------------------------------------------------------ */

test('T4 Buffer/Date/Map/Set/BigInt 形态固定（文本优先，解不出走 base64）', () => {
  assert.deepStrictEqual(jsonSafe(Buffer.from('abc')), {
    type: 'binary', encoding: 'utf8', text: 'abc',
  });
  /** 带 BOM/非法 UTF-8 的字节走 base64 */
  const raw = Buffer.from([0xc3, 0x28]);
  const b = jsonSafe(raw);
  assert.equal(b.encoding, 'base64');
  assert.equal(Buffer.from(b.base64, 'base64').equals(raw), true, 'base64 必须能还原');

  assert.equal(jsonSafe(new Date(0)), '1970-01-01T00:00:00.000Z');
  assert.equal(jsonSafe(new Date('nope')), 'Invalid Date', 'Invalid Date 不能抛');

  assert.deepStrictEqual(jsonSafe(new Map([[1, 'a']])), [[1, 'a']]);
  assert.deepStrictEqual(jsonSafe(new Set(['x'])), ['x']);
  assert.equal(jsonSafe(12345678901234567890n), '12345678901234567890');

  /** 裸 ArrayBuffer（不是 TypedArray）：不单独处理会掉进类实例分支变成 `{}`，内容静默丢光 */
  const ab = new ArrayBuffer(3);
  new Uint8Array(ab).set([0x61, 0x62, 0x63]);
  assert.deepStrictEqual(jsonSafe(ab), { type: 'binary', encoding: 'utf8', text: 'abc' });

  /** 嵌套在对象/数组里也一样 */
  const mixed = jsonSafe({
    when: new Date(0),
    tags: new Set(['a']),
    big: 7n,
    buf: Buffer.from('z'),
  });
  assert.deepStrictEqual(mixed, {
    when: '1970-01-01T00:00:00.000Z',
    tags: ['a'],
    big: '7',
    buf: { type: 'binary', encoding: 'utf8', text: 'z' },
  });
  assert.ok(lossless(mixed));
});

/* ------------------------------------------------------------------ *
 * T5：循环引用与深度上限
 * ------------------------------------------------------------------ */

test('T5 循环引用写 [Circular]、同一对象出现在两个分支不算循环、超深写 [Too deep]', () => {
  const a = { n: 1 };
  a.self = a;
  const out = jsonSafe(a);
  assert.equal(out.n, 1);
  assert.equal(out.self, '[Circular]');
  assert.ok(lossless(out));

  /** 数组里的自引用 */
  const arr = [1];
  arr.push(arr);
  assert.deepStrictEqual(jsonSafe(arr), [1, '[Circular]']);

  /** 路径判定：同一个对象挂在两个兄弟键上**不是**循环引用 */
  const shared = { x: 1 };
  const twins = jsonSafe({ p: shared, q: shared });
  assert.deepStrictEqual(twins, { p: { x: 1 }, q: { x: 1 } });

  /** 深度：20 层以内不动，超过写 [Too deep] */
  const build = (n) => {
    let node = { leaf: true };
    for (let i = 0; i < n; i += 1) node = { child: node };
    return node;
  };
  const shallow = jsonSafe(build(5));
  assert.equal(JSON.stringify(shallow).includes('[Too deep]'), false, '5 层不该被截断');

  const deep = jsonSafe(build(40));
  const text = JSON.stringify(deep);
  assert.ok(text.includes('[Too deep]'), '40 层必须截断');
  assert.ok(lossless(deep), '截断后仍要过宿主快照');
  assert.ok(!text.includes('[Circular]'), '深度截断不该误报成循环引用');
});

/* ------------------------------------------------------------------ *
 * T6：注册层集成（7 处注册是否全覆盖）
 * ------------------------------------------------------------------ */

/** 会返回 `{ targets: undefined }` 的假 def——就是 qq_mute 那个 bug 的最小复刻 */
const badDef = () => ({
  name: 'fake_tool',
  description: '假工具',
  parameters: { q: { type: 'string' } },
  execute: () => ({ ok: true, targets: undefined, list: [undefined] }),
});

test('T6 注册层：假 def 返回 { targets: undefined }，经 shapeTool 后键消失、宿主快照通过', async () => {
  /** 修前的形状先钉死：裸 def 的返回值确实过不了宿主快照 */
  const raw = badDef();
  const rawOut = raw.execute();
  assert.equal('targets' in rawOut, true, '夹具有效性：裸 def 确实留了 targets 键');
  assert.equal(lossless(rawOut), false, '夹具有效性：裸 def 的返回值宿主会拒');

  /** ① 无 defineTool：转 JSON Schema 那条路 */
  const plain = shapeTool(badDef(), null);
  assert.equal(plain.parameters.type, 'object', '参数仍是 JSON Schema');
  const plainOut = plain.execute({});
  assert.equal('targets' in plainOut, false, 'targets 键必须消失');
  assert.deepStrictEqual(plainOut.list, [null], '数组里的 undefined 变 null');
  assert.ok(lossless(plainOut), '必须过宿主快照');

  /** ② 有 defineTool：DSH 自己的工具对象那条路 */
  let seen = null;
  const fakeDefine = (d) => {
    seen = d;
    return { ...d, marker: true };
  };
  const viaDefine = shapeTool(badDef(), fakeDefine);
  assert.equal(viaDefine.marker, true);
  assert.equal(typeof seen.execute, 'function');
  const defineOut = await viaDefine.execute({});
  assert.equal('targets' in defineOut, false);
  assert.ok(lossless(defineOut));

  /** ③ 不改入参：原 def 的 execute 还是原来那个 */
  const keep = badDef();
  const original = keep.execute;
  shapeTool(keep, null);
  assert.equal(keep.execute, original, 'shapeTool 不能就地改掉原 def');
  assert.equal('targets' in keep.execute(), true, '原 def 行为不变');
});

test('T6b 7 处注册全部经过 shapeTool（改一处即全覆盖的静态证据）', () => {
  const sites = [
    ['tools.ts', 'registry.register(tool)'],
    ['qq-tools.ts', 'registry.register(tool)'],
    ['sticker-tools.ts', 'registry.register(tool)'],
    ['gallery-tools.ts', 'registry.register(shapeTool(def, defineTool))'],
    ['menu-tool.ts', 'registry.register(shapeTool(def, defineTool))'],
    ['profile-tool.ts', 'registry.register(shapeTool(def, defineTool))'],
    ['roost-tools.ts', 'registry.register(shapeTool(def, defineTool))'],
  ];
  assert.equal(sites.length, 7, '注册点就是 7 处');

  for (const [file, call] of sites) {
    const text = readFileSync(join(ROOT, 'ts-src', file), 'utf8');
    assert.ok(text.includes(call), `${file} 里找不到 ${call}（注册点变了，净化可能漏覆盖）`);
    assert.ok(text.includes('shapeTool('), `${file} 必须经过 shapeTool`);
  }

  /** 那 3 处「直接 register(tool)」的 tool 必须来自 shapeTool，不能是裸 def */
  for (const file of ['tools.ts', 'qq-tools.ts', 'sticker-tools.ts']) {
    const text = readFileSync(join(ROOT, 'ts-src', file), 'utf8');
    assert.match(
      text,
      /const tool = shapeTool\(def, defineTool\);\s*\n\s*const off = registry\.register\(tool\);/,
      `${file}：tool 必须由 shapeTool 产出，否则净化漏了`,
    );
  }
});

/* ------------------------------------------------------------------ *
 * T7：异步仍是 Promise，同步不许变成异步
 * ------------------------------------------------------------------ */

test('T7 包装不改语义：异步 execute 仍是 Promise 且已净化；同步的仍是同步；this 与入参保留', async () => {
  const asyncTool = shapeTool({
    name: 'async_tool',
    parameters: {},
    execute: async ({ x }) => ({ ok: true, when: new Date(0), got: x, drop: undefined }),
  }, null);
  const p = asyncTool.execute({ x: 'v' });
  assert.equal(typeof p.then, 'function', '异步工具必须仍返回 Promise');
  assert.ok(p instanceof Promise);
  const out = await p;
  assert.deepStrictEqual(out, { ok: true, when: '1970-01-01T00:00:00.000Z', got: 'v' });
  assert.ok(lossless(out));

  /** 同步工具：返回值不能被包成 Promise */
  const syncTool = shapeTool({
    name: 'sync_tool',
    parameters: {},
    execute: ({ x }) => ({ ok: true, got: x, n: NaN }),
  }, null);
  const s = syncTool.execute({ x: 'y' });
  assert.equal(s instanceof Promise, false, '同步工具不许变成异步');
  assert.equal(typeof s.then, 'undefined');
  assert.deepStrictEqual(s, { ok: true, got: 'y', n: null });

  /** 普通数据里带一个 `then` 函数（回调句柄之类）不能被误判成 Promise */
  const thenish = shapeTool({
    name: 'thenish',
    parameters: {},
    execute: () => ({ ok: true, then: () => 1 }),
  }, null);
  const t2 = thenish.execute({});
  assert.equal(t2 instanceof Promise, false, '{then:fn} 是普通对象，不是 Promise');
  assert.deepStrictEqual(t2, { ok: true }, '函数值被删掉，其余保留');

  /** this 与 arity */
  const holder = {
    tag: 'T',
    execute(a, b) {
      return { tag: this.tag, n: a + b };
    },
  };
  const wrapped = wrapExecute(holder).execute;
  assert.equal(wrapped.length, 2, 'execute.length 要照抄原函数');
  assert.deepStrictEqual(wrapped.call({ tag: 'X' }, 1, 2), { tag: 'X', n: 3 });

  /** 异常照旧抛（净化不该吞掉工具自己的错误） */
  const boom = shapeTool({
    name: 'boom',
    parameters: {},
    execute: async () => { throw new Error('原生错误'); },
  }, null);
  await assert.rejects(() => boom.execute({}), /原生错误/);

  /** 没有 execute 的 def 原样返回（既有 shapeTool 用例就传这种） */
  const noExec = { name: 'x', parameters: { a: { type: 'string' } } };
  assert.equal(wrapExecute(noExec), noExec);
});

/* ------------------------------------------------------------------ *
 * T8：qq_mute 不再写 targets 键
 * ------------------------------------------------------------------ */

function muteTool(caller) {
  const calls = [];
  const admin = {
    async mute(a) {
      calls.push(a);
      return { ok: true, seconds: a.seconds, targets: a.targets };
    },
    async members() {
      return { ok: true, from: 'official', members: [{ openid: 'u1', name: '唐三' }], nextIndex: 0 };
    },
  };
  const defs = buildGroupToolDefs({
    groupOf: () => admin,
    callerOf: () => caller,
    ledgerOf: () => null,
    sessionOf: () => null,
    cfgOf: () => ({}),
  });
  return { def: defs.find((d) => d.name === 'qq_mute'), calls };
}

test('T8 qq_mute：群里（canShowOpenid 为 false）返回对象**键集合不含 targets**', async () => {
  /** 主人在群里：isOwner 为 true、kind 为 group → canShowOpenid() 为 false */
  const groupOwner = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'g1', kind: 'group' };
  const { def, calls } = muteTool(groupOwner);

  const r = await def.execute({ memberOpenids: 'u1,u2', seconds: 60 });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1, '后端要真的被调用');
  assert.deepStrictEqual(calls[0].targets, ['u1', 'u2'], '内部仍用完整名单（note 里的数字靠它）');
  assert.match(r.note, /已禁言 2 人/);

  assert.equal('targets' in r, false, '不许留「键在、值 undefined」——宿主会判 not lossless JSON');
  assert.deepStrictEqual(Object.keys(r).sort(), ['note', 'ok', 'seconds']);
  assert.ok(lossless(r), '返回值必须过宿主快照');

  /** 经 shapeTool 包装后同样干净（双保险） */
  const wrapped = shapeTool(def, null);
  const r2 = await wrapped.execute({ memberOpenids: 'u1', seconds: 0 });
  assert.equal('targets' in r2, false);
  assert.match(r2.note, /已解禁 1 人/);
  assert.ok(lossless(r2));
});

test('T8b qq_mute：主人私聊（canShowOpenid 为 true）仍然带 targets', async () => {
  const privateOwner = { bucket: 'owner', senderId: 'U_OWNER', chatId: 'U_OWNER', kind: 'c2c' };
  const { def } = muteTool(privateOwner);
  const r = await def.execute({ memberOpenids: 'u1', groupId: 'g9', seconds: 60 });
  assert.deepStrictEqual(r.targets, ['u1'], '私聊里该给就给，别把功能修没了');
  assert.ok(lossless(r));
});

/* ------------------------------------------------------------------ *
 * T9：全仓回归——对象字面量里的 `? x : undefined`
 * ------------------------------------------------------------------ */

/**
 * 只抓「对象字面量的键」这一种写法：行首是 `键:`，整行是
 * `cond ? a : undefined`。局部变量、函数入参、`return cond ? a : undefined`
 * 都不算（那些不产生 undefined 键）。
 */
const KEY_TERNARY_UNDEFINED = /^\s*(?:'[^']*'|"[^"]*"|[A-Za-z_$][\w$]*)\s*:\s*[^,]*\?[^,]*:\s*undefined\s*,?\s*$/;

/**
 * 逐条说明为何保留（**不是工具返回值**，宿主校验到不了这里）。
 * 新增命中必须要么改掉，要么在这里登记原因——否则 T9 红。
 */
const ALLOWED = [
  {
    file: 'usage.ts',
    needle: 'models: b.models',
    why: '天桶持久化结构（写 JSON 文件），不是工具返回值；落盘时 undefined 键自然丢弃',
  },
  {
    file: 'host.ts',
    needle: 'scopes: Array.isArray(b?.scopes)',
    why: '`/roost/pair/enable` 的**入参**，交给 pairing.enable() 的缺省逻辑，不是返回值',
  },
  {
    file: 'host.ts',
    needle: 'allowManage: typeof b?.allowManage',
    why: '同上，入参',
  },
  {
    file: 'purpose-run.ts',
    needle: 'ownerIdleMs: Number(lastOwnerAt())',
    why: '传给 evaluatePurposeTick 的内部 env，不出工具边界',
  },
];

test('T9 全仓回归：工具文件里对象字面量 `? x : undefined` 为零，其余命中逐条登记', () => {
  const dir = join(ROOT, 'ts-src');
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  const hits = [];
  for (const f of files) {
    const lines = readFileSync(join(dir, f), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (KEY_TERNARY_UNDEFINED.test(line)) hits.push({ file: f, line: i + 1, text: line.trim() });
    });
  }

  /** ① 工具实现文件（会产生工具返回值的那批）必须零命中 */
  const TOOL_FILES = new Set([
    'tools.ts', 'group-tools.ts', 'qq-tools.ts', 'sticker-tools.ts',
    'gallery-tools.ts', 'menu-tool.ts', 'profile-tool.ts', 'roost-tools.ts',
  ]);
  const inTools = hits.filter((h) => TOOL_FILES.has(h.file));
  assert.deepStrictEqual(
    inTools,
    [],
    `工具文件里还有 \`? x : undefined\`：${inTools.map((h) => `${h.file}:${h.line} ${h.text}`).join(' | ')}`,
  );

  /** ② 其余命中必须在 ALLOWED 里登记过 */
  const unexpected = hits.filter((h) => {
    if (TOOL_FILES.has(h.file)) return false;
    return !ALLOWED.some((a) => a.file === h.file && h.text.includes(a.needle));
  });
  assert.deepStrictEqual(
    unexpected,
    [],
    `新出现未登记的对象字面量 undefined：${unexpected.map((h) => `${h.file}:${h.line} ${h.text}`).join(' | ')}`
      + '（要么改成条件展开，要么在 ALLOWED 里写清为什么保留）',
  );

  /** ③ 已登记的那几条必须真的还在（防止登记表变成垃圾） */
  for (const a of ALLOWED) {
    assert.ok(
      hits.some((h) => h.file === a.file && h.text.includes(a.needle)),
      `ALLOWED 里的 ${a.file} / ${a.needle} 已经不存在了，删掉这条登记`,
    );
  }
});
