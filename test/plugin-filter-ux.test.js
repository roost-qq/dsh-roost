/**
 * U55 批 3：plugin-filter-ux 纯逻辑（全部注入桩，不打真网 / 不调真模型）
 *
 * 跑法：node --test test/plugin-filter-ux.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPluginFilterUx,
  isSafePluginId,
  PLUGIN_FILTER_UPGRADE_MESSAGE,
} from '../src/plugin-filter-ux.js';

const PLUGINS_OK = [
  { id: '__core', name: '内核', enabled: true, filter: { enabled: false, valid: true } },
  { id: 'ext:dsh', name: 'DSH 扩展', enabled: true, filter: { enabled: false, valid: true } },
  { id: 'p1', name: '插件一', version: '1.0.0', enabled: true, filter: { enabled: true, valid: true, expression: "session.kind === 'group'", prompt: '只群聊' } },
  { id: 'p2', name: '插件二', version: '2.0.0', enabled: false, filter: { enabled: true, valid: false, error: '字段不支持' } },
];

function makeUx({ list = PLUGINS_OK, model = async () => "session.kind === 'group'", onFramework = null } = {}) {
  const calls = [];
  const modelCalls = [];
  const logs = [];
  const log = {
    info: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
  };
  const callFramework = async (path, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    let body;
    if (init.body) {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ path, method, body, init });
    if (onFramework) {
      const custom = await onFramework({ path, method, body, calls });
      if (custom !== undefined) return custom;
    }
    if (path === '/api/plugins' && method === 'GET') return list;
    if (path === '/api/plugin-filters/check' && method === 'POST') {
      const expr = String(body?.expression ?? '');
      if (expr.includes('session.foo')) {
        return { ok: true, valid: false, error: 'unsupported_field', message: '不支持的字段：foo', pos: 8 };
      }
      const out = { ok: true, valid: true, normalized: expr, description: '会话类型为群聊' };
      if (Array.isArray(body?.samples)) {
        out.results = body.samples.map((s, index) => ({ index, pass: s.kind === 'group' }));
      }
      return out;
    }
    const m = path.match(/^\/api\/plugins\/([^/]+)\/filter$/);
    if (m && method === 'PUT') {
      const expr = String(body?.expression ?? '');
      if (expr.includes('bad')) {
        throw Object.assign(new Error('表达式无效'), {
          status: 400,
          body: { ok: false, error: 'syntax_error', message: '括号未闭合', pos: 5 },
        });
      }
      return { ok: true, filter: { prompt: body?.prompt ?? '', expression: expr, valid: true, description: '群聊' } };
    }
    if (m && method === 'DELETE') return { ok: true, removed: true };
    throw Object.assign(new Error('not found'), { status: 404, body: { error: 'not_found' } });
  };
  const callModel = async (input) => {
    modelCalls.push(input);
    return await model(input);
  };
  const ux = createPluginFilterUx({ callFramework, callModel, log });
  return { ux, calls, modelCalls, logs };
}

test('isSafePluginId：字母数字开头、≤64、无 .. 与路径分隔符', () => {
  assert.equal(isSafePluginId('p1'), true);
  assert.equal(isSafePluginId('my-plugin_2.0'), true);
  assert.equal(isSafePluginId(''), false);
  assert.equal(isSafePluginId('../x'), false);
  assert.equal(isSafePluginId('a/b'), false);
  assert.equal(isSafePluginId('a'.repeat(65)), false);
  assert.equal(isSafePluginId('__core'), false, '下划线开头不满足框架 isSafeId（该 id 本来也会被过滤）');
});

test('listPlugins：筛掉 ext:* 与 __core，保留 filter 状态（无/已启用/无效）', async () => {
  const { ux, calls } = makeUx();
  const r = await ux.listPlugins();
  assert.equal(r.ok, true);
  assert.equal(r.supported, true);
  assert.deepEqual(r.plugins.map((p) => p.id), ['p1', 'p2']);
  assert.deepEqual(r.plugins[0].filter, {
    enabled: true, valid: true, expression: "session.kind === 'group'", prompt: '只群聊',
  });
  assert.deepEqual(r.plugins[1].filter, { enabled: true, valid: false, error: '字段不支持' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/plugins');
});

test('能力探测：旧框架首行无 filter 字段 → 426 framework_too_old，并缓存不再打网络', async () => {
  const oldList = [{ id: 'p1', name: '插件一', enabled: true }];
  const { ux, calls } = makeUx({ list: oldList });
  const r1 = await ux.listPlugins();
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 426);
  assert.equal(r1.error, 'framework_too_old');
  assert.equal(r1.message, PLUGIN_FILTER_UPGRADE_MESSAGE);
  assert.match(r1.message, /升级框架/);
  const before = calls.length;
  const r2 = await ux.generate({ pluginId: 'p1', description: '只群聊' });
  assert.equal(r2.status, 426);
  assert.equal(r2.error, 'framework_too_old');
  assert.equal(calls.length, before, '已判旧框架，后续不应再打框架');
});

test('能力探测：连接失败 → 502 framework_unreachable，不缓存（下次重试）', async () => {
  const { ux, calls } = makeUx({
    onFramework: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
  });
  const r1 = await ux.listPlugins();
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 502);
  assert.equal(r1.error, 'framework_unreachable');
  assert.match(r1.message, /连不上框架/);
  await ux.listPlugins();
  assert.equal(calls.length, 2, '连接失败是暂时性的，不应缓存成不支持');
});

test('generate 成功：调模型（带 system/user）→ 原文交框架 check → 只回候选、绝不保存', async () => {
  const { ux, calls, modelCalls } = makeUx();
  const r = await ux.generate({ pluginId: 'p1', description: '只让群聊消息触发' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.valid, true);
  assert.equal(r.raw, "session.kind === 'group'");
  assert.equal(r.normalized, "session.kind === 'group'");
  assert.equal(r.description, '会话类型为群聊');
  assert.equal(r.error, '');
  assert.equal(modelCalls.length, 1);
  assert.ok(modelCalls[0].system.includes('只输出一条表达式'), '模型调用要带 system 约束');
  assert.ok(modelCalls[0].user.includes('只让群聊消息触发'), 'user 消息要带用户描述');
  assert.ok(modelCalls[0].user.length <= 2000);
  assert.equal(modelCalls[0].timeoutMs, 15000);
  const check = calls.find((c) => c.path === '/api/plugin-filters/check');
  assert.ok(check, '必须交框架 check');
  assert.deepEqual(check.body, { expression: "session.kind === 'group'" });
  assert.equal(calls.some((c) => c.method === 'PUT' || c.method === 'DELETE'), false, 'generate 绝不保存');
});

test('generate 非法表达式：框架 check valid:false → 只回错误（带 pos），不保存', async () => {
  const { ux, calls } = makeUx({ model: async () => 'session.foo === 1' });
  const r = await ux.generate({ pluginId: 'p1', description: '未知字段' });
  assert.equal(r.ok, false);
  assert.equal(r.valid, false);
  assert.equal(r.error, 'unsupported_field');
  assert.equal(r.pos, 8);
  assert.equal(r.raw, 'session.foo === 1');
  assert.equal(calls.some((c) => c.method === 'PUT'), false);
});

test('generate 带围栏 / if 包装 / 多行废话：框架即使归一化通过也只回错误、不保存', async () => {
  for (const raw of [
    '```js\nsession.kind === \'group\'\n```',
    "if (session.kind === 'group') { true }",
    "session.kind === 'group'\n解释：只允许群聊",
  ]) {
    const { ux, calls } = makeUx({ model: async () => raw });
    const r = await ux.generate({ pluginId: 'p1', description: '只群聊' });
    assert.equal(r.ok, false, `应拒绝：${raw}`);
    assert.equal(r.error, 'invalid_output');
    assert.equal(r.raw, raw.trim());
    assert.equal(calls.some((c) => c.method === 'PUT'), false);
  }
});

test('generate 框架 404 → 426 framework_too_old，并标记 unsupported 缓存', async () => {
  const { ux, calls } = makeUx({
    onFramework: async ({ path, method }) => {
      if (path === '/api/plugins' && method === 'GET') return PLUGINS_OK;
      if (path === '/api/plugin-filters/check') {
        throw Object.assign(new Error('not found'), { status: 404, body: { error: 'not_found' } });
      }
      return undefined;
    },
  });
  const r = await ux.generate({ pluginId: 'p1', description: '只群聊' });
  assert.equal(r.ok, false);
  assert.equal(r.status, 426);
  assert.equal(r.error, 'framework_too_old');
  assert.equal(r.raw, "session.kind === 'group'");
  const before = calls.length;
  const r2 = await ux.save({ pluginId: 'p1', prompt: 'x', expression: "session.kind === 'group'" });
  assert.equal(r2.status, 426);
  assert.equal(calls.length, before, '判不支持后不再打框架');
});

test('generate 模型超时 / 空输出 / 抛错：明确文案、不交框架 check、不保存', async () => {
  {
    const { ux, calls } = makeUx({
      model: async () => { throw Object.assign(new Error('模型超时'), { kind: 'timeout' }); },
    });
    const r = await ux.generate({ pluginId: 'p1', description: '只群聊' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'model_timeout');
    assert.match(r.message, /超时/);
    assert.equal(calls.some((c) => c.path === '/api/plugin-filters/check'), false);
    assert.equal(calls.some((c) => c.method === 'PUT'), false);
  }
  {
    const { ux, calls } = makeUx({ model: async () => '   ' });
    const r = await ux.generate({ pluginId: 'p1', description: '只群聊' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'model_failed');
    assert.match(r.message, /没有输出表达式/);
    assert.equal(calls.some((c) => c.path === '/api/plugin-filters/check'), false);
  }
  {
    const { ux } = makeUx({ model: async () => { throw new Error('上游 502'); } });
    const r = await ux.generate({ pluginId: 'p1', description: '只群聊' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'model_failed');
    assert.match(r.message, /未保存/);
  }
});

test('generate 参数校验：pluginId 不合法 / description 为空 → 400 bad_request，不调模型', async () => {
  const { ux, modelCalls, calls } = makeUx();
  const r1 = await ux.generate({ pluginId: '../x', description: '只群聊' });
  assert.equal(r1.status, 400);
  assert.equal(r1.error, 'bad_request');
  const r2 = await ux.generate({ pluginId: 'p1', description: '   ' });
  assert.equal(r2.status, 400);
  assert.equal(r2.error, 'bad_request');
  assert.equal(modelCalls.length, 0);
  assert.equal(calls.length, 0);
});

test('check：samples 超 50 条先拦 400；合法响应带 normalized/description/results 透传', async () => {
  const { ux, calls } = makeUx();
  const tooMany = await ux.check({ expression: "session.kind === 'group'", samples: new Array(51).fill({}) });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.error, 'bad_request');
  assert.equal(calls.length, 0, '超限不应打框架');

  const ok = await ux.check({
    expression: "session.kind === 'group'",
    samples: [{ kind: 'group' }, { kind: 'c2c' }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.valid, true);
  assert.equal(ok.normalized, "session.kind === 'group'");
  assert.equal(ok.description, '会话类型为群聊');
  assert.deepEqual(ok.results, [{ index: 0, pass: true }, { index: 1, pass: false }]);
});

test('check：语法非法按框架 200 valid:false 透传；框架 400 透传 error/message/pos', async () => {
  {
    const { ux } = makeUx();
    const r = await ux.check({ expression: 'session.foo === 1' });
    assert.equal(r.ok, true);
    assert.equal(r.valid, false);
    assert.equal(r.error, 'unsupported_field');
    assert.equal(r.pos, 8);
  }
  {
    const { ux } = makeUx({
      onFramework: async ({ path }) => {
        if (path === '/api/plugin-filters/check') {
          throw Object.assign(new Error('bad'), {
            status: 400,
            body: { ok: false, error: 'bad_request', message: 'expression 必须是字符串' },
          });
        }
        return undefined;
      },
    });
    const r = await ux.check({ expression: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.error, 'bad_request');
    assert.equal(r.message, 'expression 必须是字符串');
  }
});

test('save：PUT /api/plugins/:id/filter（body 带 prompt/expression），成功透传 filter', async () => {
  const { ux, calls } = makeUx();
  const r = await ux.save({
    pluginId: 'p1', prompt: '只让群聊触发', expression: "session.kind === 'group'",
  });
  assert.equal(r.ok, true);
  assert.equal(r.removed, false);
  assert.equal(r.filter.expression, "session.kind === 'group'");
  const put = calls.find((c) => c.method === 'PUT');
  assert.ok(put);
  assert.equal(put.path, '/api/plugins/p1/filter');
  assert.deepEqual(put.body, { prompt: '只让群聊触发', expression: "session.kind === 'group'" });
  assert.equal(calls.some((c) => c.path === '/api/plugin-filters/check'), false, 'save 不再走 check');
});

test('save：框架 400 透传 error/message/pos；连接失败 → 502 framework_unreachable', async () => {
  {
    const { ux } = makeUx();
    const r = await ux.save({ pluginId: 'p1', prompt: 'x', expression: 'bad(' });
    assert.equal(r.ok, false);
    assert.equal(r.status, 400);
    assert.equal(r.error, 'syntax_error');
    assert.equal(r.message, '括号未闭合');
    assert.equal(r.pos, 5);
  }
  {
    const { ux } = makeUx({
      onFramework: async ({ path, method }) => {
        if (path === '/api/plugins' && method === 'GET') return PLUGINS_OK;
        throw new Error('connect ECONNREFUSED');
      },
    });
    const r = await ux.save({ pluginId: 'p1', prompt: 'x', expression: "session.kind === 'group'" });
    assert.equal(r.ok, false);
    assert.equal(r.status, 502);
    assert.equal(r.error, 'framework_unreachable');
  }
});

test('clear：DELETE /api/plugins/:id/filter 返回 removed；404 映射 426 并缓存', async () => {
  {
    const { ux, calls } = makeUx();
    const r = await ux.clear('p1');
    assert.equal(r.ok, true);
    assert.equal(r.removed, true);
    const del = calls.find((c) => c.method === 'DELETE');
    assert.ok(del);
    assert.equal(del.path, '/api/plugins/p1/filter');
  }
  {
    const { ux, calls } = makeUx({
      onFramework: async ({ path, method }) => {
        if (path === '/api/plugins' && method === 'GET') return PLUGINS_OK;
        if (method === 'DELETE') throw Object.assign(new Error('nope'), { status: 405, body: {} });
        return undefined;
      },
    });
    const r = await ux.clear('p1');
    assert.equal(r.ok, false);
    assert.equal(r.status, 426);
    assert.equal(r.error, 'framework_too_old');
    const before = calls.length;
    const r2 = await ux.clear('p1');
    assert.equal(r2.status, 426);
    assert.equal(calls.length, before);
  }
});

test('日志与返回值不含模型描述正文 / 密钥 / accessKey', async () => {
  const secret = 'SECRET-ACCESS-KEY-xyz';
  const desc = '绝密描述-不要进日志-ABC';
  const { ux, logs } = makeUx({
    onFramework: async ({ path, method }) => {
      if (path === '/api/plugins' && method === 'GET') return PLUGINS_OK;
      if (path === '/api/plugin-filters/check') {
        throw Object.assign(new Error(`connect failed key=${secret}`), { status: 502 });
      }
      return undefined;
    },
    model: async () => "session.kind === 'group'",
  });
  const r = await ux.generate({ pluginId: 'p1', description: desc });
  const all = JSON.stringify({ r, logs });
  assert.equal(all.includes(desc), false, '日志/返回不得含描述正文');
  assert.equal(all.includes(secret), false, '日志/返回不得含密钥');
});
