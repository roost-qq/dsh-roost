/**
 * 批28 · 259 · 工具参数 schema 对齐 DSH value-schema DSL（P2）。
 *
 * 覆盖：
 *   B28-1  persona_view_reference_images.limit 移除 minimum/maximum，保留 integer 与 1–5 描述
 *   B28-2  bg_list.limit 移除 minimum/maximum，status enum 保留
 *   B28-3  两工具扁平参数表通过最小 DSH value-schema DSL 校验（schema.ts author keys）
 *   B28-4  两工具 toJsonSchema 产物通过最小 enforced JSON Schema subset 校验（json-schema.ts）
 *   B28-5  registerMemoryTools 在 DSL 校验注册器下两工具均注册成功
 *   B28-6  buildToolDefs 全注入工具参数递归审计无 DSL 不支持关键字
 *   B28-7  ts-src/tools.ts 与 src/tools.js 无 DSL 不支持关键字属性
 *   B28-8  最小校验器自检：minimum/maximum/pattern 会被拒绝
 *   B28-9  行为回归：clampViewLimit 边界不变（默认 3、0→1、超上限→5、非数字→3、字符串数字）
 *   B28-10 行为回归：bg_list 执行钳制 1..50 默认 10、非法 status 丢弃
 *   B28-11 权限与每轮限次不变：persona 仅 owner/admin 且每轮 1 次；bg_list 仅主人
 *
 * 依据（只读核对）：
 *   Roost-Desktop/upstream/deepseek-harness/packages/core/tools/src/schema.ts
 *   Roost-Desktop/upstream/deepseek-harness/packages/core/tools/src/json-schema.ts
 * DSH 支持的约束关键字：type/oneOf/properties/required/additionalProperties/items/enum/const
 * 注解关键字：description/title/default/examples；参数属性可带 required:true。
 * 数值约束 minimum/maximum 等不在白名单内，会让 defineTool 注册直接抛
 * `unsupported JSON schema: parameters.limit.minimum is not supported by the value schema DSL`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildToolDefs, registerMemoryTools, toJsonSchema } from '../src/tools.js';

const TOOLS_TS = readFileSync(new URL('../ts-src/tools.ts', import.meta.url), 'utf8');
const TOOLS_JS = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');

const ANNOTATIONS = new Set(['description', 'title', 'default', 'examples']);
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);
const RAW_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  ...ANNOTATIONS,
]);
const UNSUPPORTED_KEYWORDS = [
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'pattern', 'multipleOf',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'format',
];

const plainRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

function scalarMatches(type, v) {
  switch (type) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v) && !Object.is(v, -0);
    case 'integer': return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && !Object.is(v, -0);
    case 'boolean': return typeof v === 'boolean';
    case 'null': return v === null;
    default: return false;
  }
}

/** 最小校验器：镜像 DSH schema.ts 的 ParameterSchemaSpec / ValueSchemaSpec 作者键白名单 */
function validateFlatValue(node, path, allowRequired, violations) {
  if (!plainRecord(node)) {
    violations.push(`${path} must be a value schema object`);
    return;
  }
  const base = ['description', 'title', 'default', 'examples', ...(allowRequired ? ['required'] : [])];
  if (Object.hasOwn(node, 'required')) {
    if (!allowRequired) violations.push(`${path}.required is not supported here`);
    else if (node.required !== true) violations.push(`${path}.required must be true when present`);
  }
  if (Object.hasOwn(node, 'oneOf')) {
    if (Object.hasOwn(node, 'type')) violations.push(`${path} cannot declare both type and oneOf`);
    const allowed = new Set([...base, 'oneOf', 'type']);
    for (const k of Object.keys(node)) {
      if (!allowed.has(k)) violations.push(`${path}.${k} is not supported by the value schema DSL`);
    }
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      violations.push(`${path}.oneOf must be an array of at least two value schemas`);
    } else {
      node.oneOf.forEach((b, i) => validateFlatValue(b, `${path}.oneOf[${i}]`, false, violations));
    }
    return;
  }
  const type = node.type;
  if (!['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json'].includes(type)) {
    violations.push(`${path}.type must be string/number/integer/boolean/null/array/object/json, or use oneOf`);
    return;
  }
  const byType = {
    string: ['type', 'enum', 'const'],
    number: ['type', 'enum', 'const'],
    integer: ['type', 'enum', 'const'],
    boolean: ['type', 'enum', 'const'],
    null: ['type', 'enum', 'const'],
    array: ['type', 'items'],
    object: ['type', 'properties', 'additionalProperties'],
    json: ['type'],
  };
  const allowed = new Set([...base, ...byType[type]]);
  for (const k of Object.keys(node)) {
    if (!allowed.has(k)) violations.push(`${path}.${k} is not supported by the value schema DSL`);
  }
  if (type === 'object') {
    if (typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be explicitly true or false`);
    }
    if (Object.hasOwn(node, 'properties')) {
      if (!plainRecord(node.properties)) {
        violations.push(`${path}.properties must be an object of value schemas`);
      } else {
        for (const [k, v] of Object.entries(node.properties)) {
          validateFlatValue(v, `${path}.properties.${k}`, false, violations);
        }
      }
    }
  }
  if (type === 'array' && Object.hasOwn(node, 'items')) {
    validateFlatValue(node.items, `${path}.items`, false, violations);
  }
  if (SCALAR_TYPES.has(type)) {
    if (Object.hasOwn(node, 'enum')) {
      if (!Array.isArray(node.enum) || node.enum.length === 0
        || !node.enum.every((v) => scalarMatches(type, v))) {
        violations.push(`${path}.enum must be a non-empty array of ${type} values`);
      }
    }
    if (Object.hasOwn(node, 'const') && !scalarMatches(type, node.const)) {
      violations.push(`${path}.const must be a ${type} value`);
    }
  }
  if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') {
    violations.push(`${path}.description must be a string`);
  }
}

function validateParameterSpec(params) {
  const violations = [];
  if (!plainRecord(params)) return ['parameters must be an object of value schemas'];
  for (const [k, v] of Object.entries(params)) {
    validateFlatValue(v, `parameters.${k}`, true, violations);
  }
  return violations;
}

/** 最小校验器：镜像 DSH json-schema.ts 的 enforced subset 关键字白名单 */
function validateRawSchema(node, path, violations) {
  if (!plainRecord(node)) {
    violations.push(`${path} must be a schema object`);
    return;
  }
  for (const k of Object.keys(node)) {
    if (!RAW_KEYWORDS.has(k)) {
      violations.push(`${path}.${k} is not a supported keyword (subset: type/oneOf/properties/required/additionalProperties/items/enum/const + annotations)`);
    }
  }
  if (Object.hasOwn(node, 'description') && typeof node.description !== 'string') {
    violations.push(`${path}.description must be a string`);
  }
  const hasType = Object.hasOwn(node, 'type');
  const hasOneOf = Object.hasOwn(node, 'oneOf');
  if (hasType && hasOneOf) {
    violations.push(`${path} cannot declare both type and oneOf`);
    return;
  }
  if (!hasType && !hasOneOf) return;
  if (hasOneOf) {
    if (!Array.isArray(node.oneOf) || node.oneOf.length < 2) {
      violations.push(`${path}.oneOf must be an array of at least two schemas`);
    } else {
      node.oneOf.forEach((b, i) => validateRawSchema(b, `${path}.oneOf[${i}]`, violations));
    }
    return;
  }
  const type = node.type;
  if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(type)) {
    violations.push(`${path}.type must be one of object/array/string/number/integer/boolean/null`);
    return;
  }
  if (type !== 'object') {
    for (const k of ['properties', 'required', 'additionalProperties']) {
      if (Object.hasOwn(node, k)) violations.push(`${path}.${k} is not supported on type "${type}"`);
    }
  }
  if (type !== 'array' && Object.hasOwn(node, 'items')) {
    violations.push(`${path}.items is not supported on type "${type}"`);
  }
  if (!SCALAR_TYPES.has(type) && (Object.hasOwn(node, 'enum') || Object.hasOwn(node, 'const'))) {
    violations.push(`${path}.enum/const is not supported on type "${type}"`);
  }
  if (type === 'object') {
    if (Object.hasOwn(node, 'additionalProperties') && typeof node.additionalProperties !== 'boolean') {
      violations.push(`${path}.additionalProperties must be a boolean`);
    }
    if (Object.hasOwn(node, 'properties')) {
      if (!plainRecord(node.properties)) {
        violations.push(`${path}.properties must be an object of schemas`);
      } else {
        for (const [k, v] of Object.entries(node.properties)) {
          validateRawSchema(v, `${path}.properties.${k}`, violations);
        }
      }
    }
    if (Object.hasOwn(node, 'required')) {
      if (!Array.isArray(node.required) || node.required.some((x) => typeof x !== 'string')) {
        violations.push(`${path}.required must be an array of strings`);
      } else if (plainRecord(node.properties)) {
        for (const k of node.required) {
          if (!Object.hasOwn(node.properties, k)) {
            violations.push(`${path}.required names "${k}" which is not in properties`);
          }
        }
      }
    }
  }
  if (type === 'array' && Object.hasOwn(node, 'items')) {
    validateRawSchema(node.items, `${path}.items`, violations);
  }
  if (SCALAR_TYPES.has(type)) {
    if (Object.hasOwn(node, 'enum')) {
      if (!Array.isArray(node.enum) || node.enum.length === 0
        || !node.enum.every((v) => scalarMatches(type, v))) {
        violations.push(`${path}.enum must be a non-empty array of ${type} values`);
      }
    }
    if (Object.hasOwn(node, 'const') && !scalarMatches(type, node.const)) {
      violations.push(`${path}.const must be a ${type} value`);
    }
  }
}

function validateRawRoot(schema) {
  const violations = [];
  validateRawSchema(schema, 'schema', violations);
  return violations;
}

/** 模拟真实 DSH defineTool 的参数注册校验：只要出现 DSL 外关键字就抛错 */
function dslCompileCheck(def) {
  const violations = validateParameterSpec(def.parameters);
  if (violations.length) throw new Error(`unsupported JSON schema: ${violations.join('; ')}`);
  return def;
}

function makeRig(opts = {}) {
  const calls = [];
  let bucket = opts.bucket ?? 'owner';
  let turnKey = opts.turnKey ?? 'turn-1';
  const adapter = {
    readRefs(limit) {
      calls.push(['readRefs', limit]);
      return Array.isArray(opts.refs) ? opts.refs.slice(0, limit) : [];
    },
    modelSeesImage: async () => {
      calls.push(['modelSeesImage']);
      return true;
    },
    shrinkImage: async () => null,
    admitPromptContent: async (items) => items.map((_x, i) => ({
      type: 'image',
      attachment: { attachmentId: `att-${i}`, mime: 'image/png' },
    })),
    turnKeyOf: () => turnKey,
    personaIdOf: () => 'p1',
    log: () => {},
  };
  const bgCalls = [];
  const bgList = async (args) => {
    bgCalls.push(['list', args]);
    return { ok: true, tasks: [] };
  };
  const bgCancel = async (args) => {
    bgCalls.push(['cancel', args]);
    return { ok: true };
  };
  const base = {
    journal: {},
    graphOf: () => ({}),
    callerOf: () => ({ bucket, chatId: 'c1', kind: 'group' }),
    cfgOf: () => ({ memory: { tools: true }, chat: { tools: true } }),
  };
  const defs = buildToolDefs({
    ...base,
    personaRefs: adapter,
    bgList,
    bgCancel,
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  return {
    base,
    defs,
    byName,
    calls,
    bgCalls,
    setBucket: (b) => { bucket = b; },
    setTurnKey: (k) => { turnKey = k; },
  };
}

test('B28-1 persona_view_reference_images.limit 移除 minimum/maximum，保留 integer 与 1–5 描述', () => {
  const r = makeRig();
  const tool = r.byName.persona_view_reference_images;
  assert.ok(tool, '注入 personaRefs 后应挂出工具');
  assert.deepEqual(Object.keys(tool.parameters), ['limit']);
  const lim = tool.parameters.limit;
  assert.equal(lim.type, 'integer');
  assert.equal(Object.hasOwn(lim, 'minimum'), false);
  assert.equal(Object.hasOwn(lim, 'maximum'), false);
  assert.match(lim.description, /1–5/);
  assert.match(lim.description, /默认 3/);
  assert.equal(Object.hasOwn(lim, 'required'), false);
});

test('B28-2 bg_list.limit 移除 minimum/maximum，status enum 保留', () => {
  const r = makeRig();
  const tool = r.byName.bg_list;
  assert.ok(tool, '注入 bgList 后应挂出工具');
  assert.deepEqual(Object.keys(tool.parameters).sort(), ['limit', 'status']);
  const lim = tool.parameters.limit;
  assert.equal(lim.type, 'integer');
  assert.equal(Object.hasOwn(lim, 'minimum'), false);
  assert.equal(Object.hasOwn(lim, 'maximum'), false);
  assert.match(lim.description, /1–50/);
  assert.match(lim.description, /默认 10/);
  assert.equal(tool.parameters.status.type, 'string');
  assert.deepEqual(tool.parameters.status.enum, ['queued', 'running', 'done', 'failed', 'cancelled']);
});

test('B28-3 两个工具的扁平参数表通过最小 DSH value-schema DSL 校验', () => {
  const r = makeRig();
  for (const name of ['persona_view_reference_images', 'bg_list', 'bg_cancel']) {
    const def = r.byName[name];
    assert.ok(def, `应挂出 ${name}`);
    assert.deepEqual(validateParameterSpec(def.parameters), [], `${name} 参数表不应含 DSL 外关键字`);
    assert.doesNotThrow(() => dslCompileCheck(def), `${name} 经模拟 defineTool 校验应通过`);
  }
});

test('B28-4 两个工具 toJsonSchema 产物通过最小 enforced JSON Schema subset 校验', () => {
  const r = makeRig();
  for (const name of ['persona_view_reference_images', 'bg_list']) {
    const def = r.byName[name];
    const schema = toJsonSchema(def.parameters);
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(validateRawRoot(schema), [], `${name} toJsonSchema 产物不应含不支持的 JSON Schema 关键字`);
    const props = schema.properties;
    assert.ok(props && props.limit, `${name} 应声明 limit`);
    assert.equal(props.limit.type, 'integer');
    for (const k of UNSUPPORTED_KEYWORDS) {
      assert.equal(Object.hasOwn(props.limit, k), false, `${name}.limit 不应出现 ${k}`);
    }
  }
});

test('B28-5 registerMemoryTools 在 DSL 校验注册器下两个工具均注册成功', async () => {
  const r = makeRig();
  const registered = [];
  const agent = {
    ctx: {
      tools: {
        schemas: () => [],
        register(tool) {
          // 注册器若发现 DSL 外关键字会像真 DSH 一样抛错
          const violations = validateRawRoot(tool.parameters);
          if (violations.length) throw new Error(`unsupported JSON schema: ${violations.join('; ')}`);
          registered.push(tool);
          return () => {};
        },
      },
    },
  };
  const res = await registerMemoryTools({
    agent,
    journal: r.base.journal,
    graphOf: r.base.graphOf,
    callerOf: r.base.callerOf,
    cfgOf: r.base.cfgOf,
    personaRefs: {
      readRefs: () => [],
      modelSeesImage: async () => true,
      turnKeyOf: () => 'turn-1',
      personaIdOf: () => 'p1',
    },
    bgList: async () => ({ ok: true, tasks: [] }),
    bgCancel: async () => ({ ok: true }),
  });
  assert.equal(res.ok, true, res.reason || '');
  assert.ok(res.names.includes('persona_view_reference_images'));
  assert.ok(res.names.includes('bg_list'));
  for (const name of ['persona_view_reference_images', 'bg_list']) {
    const got = registered.find((t) => t.name === name);
    assert.ok(got, `${name} 应已注册`);
    assert.deepEqual(validateRawRoot(got.parameters), [], `${name} 注册参数应通过 enforced subset 校验`);
  }
});

test('B28-6 buildToolDefs 全注入工具参数递归审计无 DSL 不支持关键字', () => {
  const defs = buildToolDefs({
    journal: {},
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'c1', kind: 'group' }),
    cfgOf: () => ({
      memory: { tools: true, review: { enabled: true, tool: true, dailyBatches: 12 } },
      chat: { tools: true },
      persona: { teach: { enabled: true } },
    }),
    personaRefs: {
      readRefs: () => [],
      modelSeesImage: async () => true,
      turnKeyOf: () => 'turn-1',
      personaIdOf: () => 'p1',
    },
    personaSupplement: {},
    memeLookup: () => [],
    memoryReview: () => ({}),
    bgList: async () => ({ ok: true, tasks: [] }),
    bgCancel: async () => ({ ok: true }),
  });
  assert.ok(defs.length >= 8, `应覆盖全部工具，实际 ${defs.length}`);
  for (const def of defs) {
    assert.deepEqual(validateParameterSpec(def.parameters), [], `${def.name} 参数表不应含 DSL 外关键字`);
    assert.deepEqual(validateRawRoot(toJsonSchema(def.parameters)), [], `${def.name} JSON Schema 应合法`);
  }
});

test('B28-7 ts-src/tools.ts 与 src/tools.js 无 DSL 不支持关键字属性', () => {
  const re = new RegExp(`\\b(${UNSUPPORTED_KEYWORDS.join('|')})\\s*:`, 'g');
  for (const [label, src] of [['ts-src/tools.ts', TOOLS_TS], ['src/tools.js', TOOLS_JS]]) {
    const hits = [...src.matchAll(re)].map((m) => `${m[1]}@${src.slice(0, m.index).split('\n').length}`);
    assert.deepEqual(hits, [], `${label} 不应出现 DSL 不支持的参数关键字：${hits.join(', ')}`);
  }
});

test('B28-8 最小校验器自检：minimum/maximum/pattern 会被拒绝', () => {
  const bad = {
    limit: { type: 'integer', minimum: 1, maximum: 5, description: 'x' },
    name: { type: 'string', pattern: '^a$' },
  };
  const flat = validateParameterSpec(bad);
  assert.ok(flat.some((v) => v.includes('minimum')), 'flat 校验应报 minimum');
  assert.ok(flat.some((v) => v.includes('maximum')), 'flat 校验应报 maximum');
  assert.ok(flat.some((v) => v.includes('pattern')), 'flat 校验应报 pattern');

  const raw = validateRawRoot({
    type: 'object',
    properties: { limit: { type: 'integer', minimum: 1, maximum: 5 } },
    additionalProperties: false,
  });
  assert.ok(raw.some((v) => v.includes('minimum')));
  assert.ok(raw.some((v) => v.includes('maximum')));
});

test('B28-9 行为回归：clampViewLimit 边界不变（默认 3、0→1、超上限→5、非数字→3、字符串数字）', async () => {
  const cases = [
    [undefined, 3],
    [null, 3],
    ['', 3],
    [0, 1],
    [-3, 1],
    [1, 1],
    [2, 2],
    [2.9, 2],
    [5, 5],
    [9, 5],
    ['4', 4],
    ['abc', 3],
  ];
  for (const [raw, expect] of cases) {
    const r = makeRig();
    const tool = r.byName.persona_view_reference_images;
    const args = raw === undefined ? {} : { limit: raw };
    const res = await tool.execute(args);
    assert.equal(res.ok, true, `limit=${String(raw)} 应成功`);
    const got = r.calls.find((c) => c[0] === 'readRefs');
    assert.ok(got, `limit=${String(raw)} 应调用 readRefs`);
    assert.equal(got[1], expect, `limit=${String(raw)} 应夹到 ${expect}`);
  }
});

test('B28-10 行为回归：bg_list 执行钳制 1..50 默认 10、非法 status 丢弃', async () => {
  const cases = [
    [{}, { limit: 10 }],
    [{ limit: 0 }, { limit: 10 }],
    [{ limit: -5 }, { limit: 10 }],
    [{ limit: 1 }, { limit: 1 }],
    [{ limit: 5 }, { limit: 5 }],
    [{ limit: 2.9 }, { limit: 2 }],
    [{ limit: 50 }, { limit: 50 }],
    [{ limit: 999 }, { limit: 50 }],
    [{ limit: 'abc' }, { limit: 10 }],
    [{ limit: '12' }, { limit: 12 }],
    [{ status: 'done' }, { status: 'done', limit: 10 }],
    [{ status: 'bogus', limit: 999 }, { limit: 50 }],
  ];
  const r = makeRig();
  const tool = r.byName.bg_list;
  for (const [args, expect] of cases) {
    r.bgCalls.length = 0;
    const res = await tool.execute(args);
    assert.equal(res.ok, true);
    assert.deepEqual(r.bgCalls, [['list', expect]], `args=${JSON.stringify(args)} 应传 ${JSON.stringify(expect)}`);
  }
});

test('B28-11 权限与每轮限次不变：persona 仅 owner/admin 且每轮 1 次；bg_list 仅主人', async () => {
  for (const b of ['member', 'helper', 'chat', 'guest', '']) {
    const r = makeRig({ bucket: b });
    const res = await r.byName.persona_view_reference_images.execute({});
    assert.equal(res.ok, false);
    assert.equal(res.message, '读取参考图只对主人和管理员开放');
    assert.equal(r.calls.length, 0);
    const bg = await r.byName.bg_list.execute({});
    assert.equal(bg.ok, false);
    assert.equal(bg.message, '后台任务只对主人开放');
  }
  for (const b of ['owner', 'admin']) {
    const r = makeRig({ bucket: b });
    assert.equal((await r.byName.persona_view_reference_images.execute({})).ok, true);
    const second = await r.byName.persona_view_reference_images.execute({});
    assert.equal(second.ok, false);
    assert.match(second.message, /这一轮已经/);
    r.setTurnKey('turn-2');
    assert.equal((await r.byName.persona_view_reference_images.execute({})).ok, true);
  }
});
