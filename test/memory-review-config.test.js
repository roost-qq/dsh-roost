// 169 B2 · 记忆整理混合式重做：配置/功能开关/工具门控（158 §9.1/§9.2/§5.1）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULTS, normalizeMemoryReview, loadConfig, saveConfig } from '../src/config.js';
import {
  FEATURES, FEATURE_HOME, forcedDenyTools, featureDef, readFeatures, visibleFeatures,
} from '../src/features.js';
import { buildToolDefs, registerMemoryTools } from '../src/tools.js';
import { REVIEW_TOOL_NAME, REVIEW_TOOL_DESCRIPTION } from '../src/memory-review.js';

const noop = () => {};

function withData(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mr-cfg-'));
  const old = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    return fn(dir);
  } finally {
    if (old === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = old;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

function toolRig({ cfg, bucket = 'owner', chatId = 'g1', kind = 'group', turnRef = null, adapter } = {}) {
  const reqs = [];
  let bucketNow = bucket;
  const mergedCfg = cfg || {};
  const defs = buildToolDefs({
    journal: { search: async () => [], add: () => ({ added: true }) },
    graphOf: () => ({}),
    callerOf: () => ({ bucket: bucketNow, chatId, kind, turnRef }),
    cfgOf: () => mergedCfg,
    memoryReview: adapter === undefined
      ? async (req) => {
        reqs.push(req);
        return { ok: true, added: 1, message: '整理好了' };
      }
      : adapter,
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  return { defs, byName, reqs, setBucket: (b) => { bucketNow = b; } };
}

/* ---------------- T29 配置默认 / 归一 / 往返 ---------------- */

test('T29a：DEFAULTS.memory.review 全键默认值与 158 §9.1 一致', () => {
  const r = DEFAULTS.memory.review;
  assert.ok(r && typeof r === 'object');
  assert.equal(r.enabled, true, '主开关默认开');
  assert.equal(r.tool, true);
  assert.equal(r.catchUp, true);
  assert.equal(r.dailyBatches, 12);
  assert.equal(r.maxLines, 80);
  assert.equal(r.maxChars, 6000);
  assert.equal(r.privateWindowHours, 2);
  assert.equal(r.groupWindowHours, 24);
  assert.equal(r.catchUpMinLines, 50);
  assert.equal(r.catchUpCooldownHours, 6);
  assert.equal(r.catchUpWindowHours, 24);
  assert.equal(r.toolCooldownMinutes, 10);
  assert.deepEqual(r.shortTerm, { enabled: true, inject: true, hours: 2, chars: 150 });
});

test('T29b：normalizeMemoryReview 缺省 true / 字符串布尔 / 越界夹紧 / shortTerm 布尔', () => {
  let m = {};
  normalizeMemoryReview(m);
  assert.equal(m.review.enabled, true, '缺键必须归 true，不能 isOn(undefined)=false');
  assert.equal(m.review.tool, true);
  assert.equal(m.review.catchUp, true);
  assert.deepEqual(m.review.shortTerm, { enabled: true, inject: true, hours: 2, chars: 150 });

  m = {
    review: {
      enabled: 'false', tool: ' TRUE ', catchUp: 'false',
      dailyBatches: '999', maxLines: 1, maxChars: 999999,
      privateWindowHours: 0, groupWindowHours: 9999,
      catchUpMinLines: 1, catchUpCooldownHours: 100, catchUpWindowHours: -5,
      toolCooldownMinutes: 9999,
      shortTerm: 'false',
    },
  };
  normalizeMemoryReview(m);
  assert.equal(m.review.enabled, false);
  assert.equal(m.review.tool, true);
  assert.equal(m.review.catchUp, false);
  assert.equal(m.review.dailyBatches, 100, '夹 0..100');
  assert.equal(m.review.maxLines, 10, '夹 10..160');
  assert.equal(m.review.maxChars, 20000, '夹 1000..20000');
  assert.equal(m.review.privateWindowHours, 1);
  assert.equal(m.review.groupWindowHours, 168);
  assert.equal(m.review.catchUpMinLines, 5);
  assert.equal(m.review.catchUpCooldownHours, 48);
  assert.equal(m.review.catchUpWindowHours, 1);
  assert.equal(m.review.toolCooldownMinutes, 1440);
  assert.equal(m.review.shortTerm.enabled, false, '布尔 shortTerm 覆盖 enabled');
  assert.equal(m.review.shortTerm.inject, true);
  assert.equal(m.review.shortTerm.hours, 2);
  assert.equal(m.review.shortTerm.chars, 150);

  m = { review: { dailyBatches: 0, shortTerm: { enabled: 'false', inject: 0, hours: 99, chars: 1, extra: 1 } } };
  normalizeMemoryReview(m);
  assert.equal(m.review.dailyBatches, 0, '0 合法（关闭自动）');
  assert.equal(m.review.shortTerm.enabled, false);
  assert.equal(m.review.shortTerm.inject, true, 'isOn(0) 保持既有口径 → 真');
  assert.equal(m.review.shortTerm.hours, 48);
  assert.equal(m.review.shortTerm.chars, 40);
  assert.equal(m.review.shortTerm.extra, undefined, '未知键洗掉');

  m = { review: { catchUpWindowHours: 'bad', dailyBatches: '', shortTerm: null } };
  normalizeMemoryReview(m);
  assert.equal(m.review.catchUpWindowHours, 24);
  assert.equal(m.review.dailyBatches, 12);
  assert.deepEqual(m.review.shortTerm, { enabled: true, inject: true, hours: 2, chars: 150 });
});

test('T29c：loadConfig 老配置自动补默认；saveConfig pruneTo 保留全键并夹紧越界值', () => {
  withData((dir) => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      memory: { enabled: true, chatImpression: true },
    }), 'utf8');
    const loaded = loadConfig();
    assert.equal(loaded.memory.review.enabled, true, '老配置升级默认开');
    assert.equal(loaded.memory.review.shortTerm.inject, true);

    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      memory: {
        review: {
          enabled: 'false', dailyBatches: 500, maxLines: 3,
          catchUpMinLines: 999, toolCooldownMinutes: -5,
          shortTerm: { hours: '7.3', chars: '999', inject: 'false' },
          bogusKey: 'drop',
        },
      },
    }), 'utf8');
    const dirty = loadConfig();
    assert.equal(dirty.memory.review.enabled, false);
    assert.equal(dirty.memory.review.dailyBatches, 100);
    assert.equal(dirty.memory.review.maxLines, 10);
    assert.equal(dirty.memory.review.catchUpMinLines, 160);
    assert.equal(dirty.memory.review.toolCooldownMinutes, 0);
    assert.equal(dirty.memory.review.shortTerm.hours, 7.3);
    assert.equal(dirty.memory.review.shortTerm.chars, 400);
    assert.equal(dirty.memory.review.shortTerm.inject, false);
    assert.equal(dirty.memory.review.bogusKey, undefined, 'pruneTo 裁掉未知键');

    const saved = saveConfig({ memory: { review: { dailyBatches: 5, catchUpMinLines: 10, shortTerm: { inject: false } } } });
    assert.equal(saved.memory.review.enabled, true, '基线 DEFAULTS 补全');
    assert.equal(saved.memory.review.dailyBatches, 5);
    assert.equal(saved.memory.review.catchUpMinLines, 10);
    assert.equal(saved.memory.review.shortTerm.inject, false);
    assert.equal(saved.memory.review.tool, true, '未提的默认项保留');
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal(disk.memory.review.dailyBatches, 5);
    assert.equal(disk.memory.review.shortTerm.chars, 150);
    for (const k of ['enabled', 'tool', 'catchUp', 'maxLines', 'maxChars', 'privateWindowHours',
      'groupWindowHours', 'catchUpCooldownHours', 'catchUpWindowHours', 'toolCooldownMinutes']) {
      assert.ok(Object.hasOwn(disk.memory.review, k), `落盘缺键 ${k}`);
    }
  });
});

/* ---------------- T29/T30 功能开关 ---------------- */

test('features memoryReview：元数据/默认开/分组与归属/关掉收 memory_review 工具', () => {
  const f = featureDef('memoryReview');
  assert.ok(f, 'feature 必须注册');
  assert.deepEqual(f.path, ['memory', 'review', 'enabled']);
  assert.deepEqual(f.requires, ['memory']);
  assert.deepEqual(f.affects, ['memory_review']);
  assert.equal(f.default, true);
  assert.equal(FEATURE_HOME.memoryReview, 'memory');
  assert.ok(f.label && f.desc && f.offHint, '中文 label/desc/offHint 必填');
  assert.equal(readFeatures({}).memoryReview, true, '空配置默认开');
  assert.equal(readFeatures({ memory: { enabled: false } }).memoryReview, false, '依赖 memory 关则显示关');
  assert.ok(visibleFeatures().some((x) => x.id === 'memoryReview'));

  const pool = ['memory_search', 'memory_note', 'memory_review', 'qq_send'];
  assert.deepEqual(
    forcedDenyTools({ memory: { enabled: false, tools: true } }, {}, pool).sort(),
    ['memory_note', 'memory_review', 'memory_search'],
  );
  assert.deepEqual(forcedDenyTools({ memory: { review: { enabled: false } } }, {}, pool), ['memory_review']);
  assert.deepEqual(forcedDenyTools(DEFAULTS, {}, pool), [], '默认全开不收工具');
  /** memoryTools 的 affects 不混入 memory_review（父任务口径） */
  const mt = FEATURES.find((x) => x.id === 'memoryTools');
  assert.deepEqual(mt.affects, ['memory_search', 'memory_note']);
});

/* ---------------- T30 工具注册 / 权限 / 频控 ---------------- */

test('T30a：memory_review 条件挂载（adapter/enabled/tool/memory/tools/chat.tools/dailyBatches）', () => {
  const baseCfg = { memory: { enabled: true, tools: true, review: { enabled: true, tool: true, dailyBatches: 12 } }, chat: { tools: true } };
  const on = toolRig({ cfg: baseCfg });
  assert.ok(on.byName[REVIEW_TOOL_NAME], '默认条件挂载');
  assert.equal(on.byName[REVIEW_TOOL_NAME].description, REVIEW_TOOL_DESCRIPTION);
  assert.deepEqual(on.byName[REVIEW_TOOL_NAME].parameters, {}, '无参数');
  assert.equal(typeof on.byName[REVIEW_TOOL_NAME].output.render, 'function');

  const offs = [
    { memory: { ...baseCfg.memory, enabled: false } },
    { memory: { ...baseCfg.memory, tools: false } },
    { memory: { ...baseCfg.memory, review: { ...baseCfg.memory.review, enabled: false } } },
    { memory: { ...baseCfg.memory, review: { ...baseCfg.memory.review, tool: false } } },
    { memory: { ...baseCfg.memory, review: { ...baseCfg.memory.review, dailyBatches: 0 } } },
    { ...baseCfg, chat: { tools: false } },
  ];
  for (const cfg of offs) {
    const rig = toolRig({ cfg });
    assert.equal(rig.byName[REVIEW_TOOL_NAME], undefined, `不该挂：${JSON.stringify(cfg.memory.review || cfg.chat)}`);
  }
  /** 不传 adapter（老调用方/老测试夹具）不出现（既有工具清单不变） */
  const legacy = buildToolDefs({
    journal: { search: async () => [], add: () => ({}) },
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'g1' }),
    cfgOf: () => baseCfg,
  });
  assert.equal(legacy.some((d) => d.name === REVIEW_TOOL_NAME), false);
});

test('T30b：owner gate / 同轮限 1 次 / execute 再验开关 / render 内容块数组', async () => {
  const cfg = { memory: { enabled: true, tools: true, review: { enabled: true, tool: true, dailyBatches: 12 } } };
  const turnRef = {};
  const rig = toolRig({ cfg, bucket: 'member', chatId: 'g1', kind: 'group', turnRef });
  const tool = rig.byName[REVIEW_TOOL_NAME];
  assert.ok(tool);

  const denied = await tool.execute({});
  assert.equal(denied.ok, false);
  assert.match(denied.message, /主人/);
  assert.equal(rig.reqs.length, 0, '群成员不触发整理');
  assert.equal(turnRef.reviewCalls, undefined, '被拒不计次');

  rig.setBucket('owner');
  const ok = await tool.execute({});
  assert.equal(ok.ok, true);
  assert.deepEqual(rig.reqs, [{ chatId: 'g1', kind: 'group', source: 'tool' }]);
  assert.equal(turnRef.reviewCalls, 1, '记入 turnRef');
  assert.deepEqual(tool.output.render({}, ok), [{ type: 'text', text: JSON.stringify(ok) }]);

  const again = await tool.execute({});
  assert.equal(again.ok, false);
  assert.match(again.message, /本轮已经整理过了/);
  assert.equal(rig.reqs.length, 1, '同轮第 2 次不调适配器');

  /** 注册后配置被面板关掉：execute 现读 cfgOf 再验 */
  cfg.memory.review.tool = false;
  const r2 = await tool.execute({});
  assert.equal(r2.ok, false);
  assert.match(r2.message, /关着/);
  assert.equal(rig.reqs.length, 1, '关掉后不调适配器');
  cfg.memory.review.tool = true;

  cfg.memory.review.dailyBatches = 0;
  const r3 = await tool.execute({});
  assert.equal(r3.ok, false);
  assert.match(r3.message, /批次|关着/);
  assert.equal(rig.reqs.length, 1);
});

test('T30c：适配器失败 / 抛错回友好消息，且结果仍经 render 成 JSON 文本块', async () => {
  const cfg = { memory: { enabled: true, tools: true, review: { enabled: true, tool: true, dailyBatches: 12 } } };
  const fail = toolRig({ cfg, adapter: async () => ({ ok: false, message: '今天的整理次数用完了' }) });
  const r1 = await fail.byName[REVIEW_TOOL_NAME].execute({});
  assert.deepEqual(r1, { ok: false, message: '今天的整理次数用完了' });

  const boom = toolRig({ cfg, adapter: async () => { throw new Error('boom'); } });
  const r2 = await boom.byName[REVIEW_TOOL_NAME].execute({});
  assert.equal(r2.ok, false);
  assert.match(r2.message, /现在没法整理/);
  assert.match(boom.byName[REVIEW_TOOL_NAME].output.render({}, r2)[0].text, /现在没法整理/);
});

test('T30d：registerMemoryTools 透传 memoryReview（注册成功/失败语义不变）', async () => {
  const registered = [];
  const agent = {
    ctx: {
      tools: {
        schemas: () => [],
        register: (tool) => { registered.push(tool); return noop; },
      },
    },
  };
  const cfg = { memory: { enabled: true, tools: true, review: { enabled: true, tool: true, dailyBatches: 12 } } };
  let called = 0;
  const r = await registerMemoryTools({
    agent,
    journal: { search: async () => [], add: () => ({ added: true }) },
    graphOf: () => ({}),
    callerOf: () => ({ bucket: 'owner', chatId: 'g1', kind: 'c2c' }),
    cfgOf: () => cfg,
    memoryReview: async (req) => { called += 1; return { ok: true, req }; },
    log: noop,
  });
  assert.equal(r.ok, true, r.reason);
  assert.ok(r.names.includes(REVIEW_TOOL_NAME), `已注册清单：${r.names.join(',')}`);
  const tool = registered.find((t) => t.name === REVIEW_TOOL_NAME);
  assert.ok(tool, '注册器收到 memory_review');
  const out = await tool.execute({});
  assert.equal(out.ok, true);
  assert.equal(called, 1);
  assert.deepEqual(out.req, { chatId: 'g1', kind: 'c2c', source: 'tool' });
});
