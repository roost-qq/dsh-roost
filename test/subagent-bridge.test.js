/**
 * F1 批 1：子智能体委派桥（纯逻辑 + 配置/特性开关，默认关零接线）。
 *
 * 只测纯函数与配置/feature 契约，不接 host/tools、不启动 DSH。
 * 导入构建产物 `../src/*.js`（与其它测试同惯例）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SUBAGENT_DISABLED,
  SUBAGENT_UNAVAILABLE,
  FORBIDDEN,
  HOST_UNAVAILABLE,
  INVALID_TASK,
  BUSY,
  DUPLICATE,
  LIMIT_REACHED,
  DEPTH_EXCEEDED,
  TIMEOUT,
  ABORTED,
  EMPTY_OUTPUT,
  INCOMPLETE,
  START_FAILED,
  TASK_DISABLED,
  TASK_NOT_FOUND,
  TASK_STATE,
  INVALID_ACTION,
  TASK_LIMIT,
  TASK_DEDUPED,
  TASK_DUPLICATE_NEXT,
  PRESET_UNAVAILABLE,
  REVIEW_BUSY,
  REVIEW_ONLY,
  ROUND_CLOSED,
  INTERNAL,
  SUBAGENT_ERROR_CODES,
  RAW_SUBAGENT_DENY,
  DEFAULT_SUBAGENT_CFG,
  fail,
  normalizeChatSubagent,
  validateSubagentTask,
  computeDelegateTimeoutMs,
  checkDelegateAllowed,
  extractSubagentResultText,
  truncateSubagentResult,
  subagentTaskHash,
  subagentAuditNote,
  resultToParent,
  mapHostError,
} from '../src/subagent-bridge.js';
import { DEFAULTS, loadConfig, saveConfig, normalizeChatSubagent as cfgNormalizeSubagent } from '../src/config.js';
import {
  FEATURES, FEATURE_GROUPS, FEATURE_HOME, featureDef, featureHomeGaps,
  forcedDenyTools, readFeatures, visibleFeatures,
} from '../src/features.js';

function freshDir() {
  const d = mkdtempSync(join(tmpdir(), 'roost-subagent-'));
  process.env.DSH_ROOST_DATA = d;
  return d;
}

function writeCfg(dir, obj) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(obj, null, 2), 'utf8');
}

/* ---------------- 错误码 / 基础形状 ---------------- */

test('T1 错误码常量齐全，fail 统一形状且不丢 0 毫秒', () => {
  for (const [name, value] of Object.entries(SUBAGENT_ERROR_CODES)) {
    assert.equal(value, name, `${name} 的常量值应等于名字`);
  }
  for (const c of [
    SUBAGENT_DISABLED, SUBAGENT_UNAVAILABLE, FORBIDDEN, HOST_UNAVAILABLE, INVALID_TASK,
    BUSY, DUPLICATE, LIMIT_REACHED, DEPTH_EXCEEDED, TIMEOUT, ABORTED, EMPTY_OUTPUT,
    INCOMPLETE, START_FAILED,
    TASK_DISABLED, TASK_NOT_FOUND, TASK_STATE, INVALID_ACTION, TASK_LIMIT, TASK_DEDUPED,
    TASK_DUPLICATE_NEXT, PRESET_UNAVAILABLE, REVIEW_BUSY, REVIEW_ONLY, ROUND_CLOSED, INTERNAL,
  ]) {
    assert.equal(typeof c, 'string');
    assert.equal(SUBAGENT_ERROR_CODES[c], c);
  }
  assert.deepEqual(RAW_SUBAGENT_DENY, ['subagent', 'subagent_fork']);
  assert.deepEqual(fail(TIMEOUT, '超时'), { ok: false, code: TIMEOUT, message: '超时', ms: 0 });
  assert.deepEqual(fail(TIMEOUT, '超时', 123.4), { ok: false, code: TIMEOUT, message: '超时', ms: 123 });
  assert.deepEqual(fail(TIMEOUT, '超时', undefined), { ok: false, code: TIMEOUT, message: '超时', ms: 0 });
});

/* ---------------- 配置默认 / 归一化 ---------------- */

test('T2 DEFAULTS.chat.subagent 17 键默认块齐全（027：enabled 开、forceDelegate 关 + _schema:2）', () => {
  assert.deepEqual(DEFAULTS.chat.subagent, {
    enabled: true,
    forceDelegate: false,
    agentPreset: 'roost-subagent',
    workspacePreset: 'roost-subagent-workspace',
    taskTimeoutMin: 30,
    maxActive: 6,
    maxActivePerUser: 2,
    resultMaxChars: 4000,
    maxTaskChars: 8000,
    reviewTimeoutSec: 120,
    allowInGroup: false,
    allowAdmin: false,
    dedupeWindowSec: 60,
    noticeRetries: 3,
    keepReadOnly: false,
    sentContextWindowSec: 180,
    _schema: 2,
  });
  assert.deepEqual(DEFAULT_SUBAGENT_CFG, DEFAULTS.chat.subagent);
  assert.equal(cfgNormalizeSubagent, normalizeChatSubagent, 'config 应复用同一归一化函数');
  assert.equal('timeoutSec' in DEFAULTS.chat.subagent, false, '旧 timeoutSec 不留在默认块');
  assert.equal('maxPerTurn' in DEFAULTS.chat.subagent, false, 'maxPerTurn 已弃用');
});

const T3_HIGH_INPUT = {
  enabled: 'true', forceDelegate: 'true', agentPreset: '  my-agent_1.2  ', workspacePreset: '  ws_agent-2  ',
  taskTimeoutMin: 9999, maxActive: 0, maxActivePerUser: 99, resultMaxChars: 1, maxTaskChars: 99999,
  reviewTimeoutSec: 9999, allowInGroup: 'false', allowAdmin: 1, dedupeWindowSec: 9999,
  noticeRetries: 99, keepReadOnly: 'true', sentContextWindowSec: -5, timeoutSec: 300, maxPerTurn: 2, extra: 'drop-me',
};
const T3_HIGH_EXPECTED = {
  enabled: true, forceDelegate: false, agentPreset: 'my-agent_1.2', workspacePreset: 'ws_agent-2',
  taskTimeoutMin: 180, maxActive: 1, maxActivePerUser: 4, resultMaxChars: 200, maxTaskChars: 16000,
  reviewTimeoutSec: 600, allowInGroup: false, allowAdmin: false, dedupeWindowSec: 600,
  noticeRetries: 10, keepReadOnly: true, sentContextWindowSec: 0, _schema: 2,
};
const T3_LOW_INPUT = {
  enabled: 'false', forceDelegate: 'nope', agentPreset: '../evil', workspacePreset: 'a b c',
  taskTimeoutMin: -1, maxActive: -5, maxActivePerUser: 0, resultMaxChars: -100, maxTaskChars: 1,
  timeoutSec: 5, dedupeWindowSec: -1, noticeRetries: -1, keepReadOnly: 1,
  sentContextWindowSec: -1, allowInGroup: 'true',
};
const T3_LOW_EXPECTED = {
  enabled: false,
  forceDelegate: false, // 027：'nope' 非法回落默认 false；显式 enabled:'false' 仍保持 false
  agentPreset: 'roost-subagent', workspacePreset: 'roost-subagent-workspace',
  taskTimeoutMin: 1, maxActive: 1, maxActivePerUser: 1, resultMaxChars: 200, maxTaskChars: 500,
  reviewTimeoutSec: 10, allowInGroup: true, allowAdmin: false, dedupeWindowSec: 0,
  noticeRetries: 0, keepReadOnly: false, sentContextWindowSec: 0, _schema: 2,
};
const T4_ON_DISK_EXPECTED = {
  enabled: true, forceDelegate: false, agentPreset: 'roost-subagent', workspacePreset: 'roost-subagent-workspace',
  taskTimeoutMin: 180, maxActive: 12, maxActivePerUser: 2, resultMaxChars: 200, maxTaskChars: 16000,
  reviewTimeoutSec: 600, allowInGroup: false, allowAdmin: false, dedupeWindowSec: 60,
  noticeRetries: 10, keepReadOnly: true, sentContextWindowSec: 0, _schema: 2,
};

test('T3 normalizeChatSubagent：17 键缺省/非法回落、越界夹紧、新键优先、旧键迁移、迁移标记、不改入参', () => {
  assert.deepEqual(normalizeChatSubagent(undefined), DEFAULT_SUBAGENT_CFG);
  assert.deepEqual(normalizeChatSubagent(null), DEFAULT_SUBAGENT_CFG);
  assert.deepEqual(normalizeChatSubagent([]), DEFAULT_SUBAGENT_CFG);
  assert.deepEqual(normalizeChatSubagent('garbage'), DEFAULT_SUBAGENT_CFG);
  assert.deepEqual(normalizeChatSubagent({
    enabled: 'maybe', forceDelegate: {}, agentPreset: '', workspacePreset: 'bad preset',
    taskTimeoutMin: 'abc', maxActive: NaN, maxActivePerUser: null, resultMaxChars: {}, maxTaskChars: [],
    reviewTimeoutSec: 'abc', allowInGroup: 1, allowAdmin: 'maybe', dedupeWindowSec: 'x',
    noticeRetries: {}, keepReadOnly: null, sentContextWindowSec: [],
  }), DEFAULT_SUBAGENT_CFG);

  const before = structuredClone(T3_HIGH_INPUT);
  const out = normalizeChatSubagent(T3_HIGH_INPUT);
  assert.deepEqual(T3_HIGH_INPUT, before, '不得修改入参');
  assert.deepEqual(out, T3_HIGH_EXPECTED);
  assert.equal('extra' in out, false);
  assert.equal('timeoutSec' in out, false, '旧 timeoutSec 不出现在新对象');
  assert.equal('maxPerTurn' in out, false, 'maxPerTurn 读入忽略');

  assert.deepEqual(normalizeChatSubagent(T3_LOW_INPUT), T3_LOW_EXPECTED);
  assert.equal(normalizeChatSubagent({ agentPreset: 'a b' }).agentPreset, 'roost-subagent');
  assert.equal(normalizeChatSubagent({ agentPreset: 'x'.repeat(65) }).agentPreset, 'roost-subagent');
  assert.equal(normalizeChatSubagent({ workspacePreset: 'x'.repeat(65) }).workspacePreset, 'roost-subagent-workspace');

  // timeoutSec -> reviewTimeoutSec：新键优先、缺新键才读旧键、越界夹紧
  assert.equal(normalizeChatSubagent({ timeoutSec: 300 }).reviewTimeoutSec, 300);
  assert.equal(normalizeChatSubagent({ timeoutSec: 300, reviewTimeoutSec: 60 }).reviewTimeoutSec, 60);
  assert.equal(normalizeChatSubagent({ reviewTimeoutSec: 60, timeoutSec: 300 }).reviewTimeoutSec, 60);
  assert.equal(normalizeChatSubagent({ timeoutSec: 'bad' }).reviewTimeoutSec, 120);
  assert.equal(normalizeChatSubagent({ timeoutSec: 9999 }).reviewTimeoutSec, 600);
  assert.equal(normalizeChatSubagent({ timeoutSec: 5 }).reviewTimeoutSec, 10);
  assert.equal(normalizeChatSubagent({ timeoutSec: 300, reviewTimeoutSec: 'bad' }).reviewTimeoutSec, 120);
});

test('T4 旧配置迁移：缺键读归一出默认且不写盘；timeoutSec→reviewTimeoutSec、maxPerTurn 丢弃；存盘归一', () => {
  const dir = freshDir();
  writeCfg(dir, { chat: { typing: true } });
  const before = readFileSync(join(dir, 'config.json'), 'utf8');
  const loaded = loadConfig();
  assert.deepEqual(loaded.chat.subagent, DEFAULT_SUBAGENT_CFG);
  assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), before, '读配置不得写盘');

  // 盘上是 147 旧键：loadConfig 应迁移且不写盘
  const dirOld = freshDir();
  writeCfg(dirOld, {
    chat: {
      subagent: {
        enabled: 'true',
        agentPreset: 'old-preset',
        timeoutSec: 300,
        maxPerTurn: 3,
        allowInGroup: 'true',
      },
    },
  });
  const oldBefore = readFileSync(join(dirOld, 'config.json'), 'utf8');
  const oldCfg = loadConfig();
  assert.equal(oldCfg.chat.subagent.enabled, true);
  assert.equal(oldCfg.chat.subagent.reviewTimeoutSec, 300, '旧 timeoutSec 迁移到 reviewTimeoutSec');
  assert.equal(oldCfg.chat.subagent.allowInGroup, true);
  assert.equal(oldCfg.chat.subagent.agentPreset, 'old-preset');
  assert.equal('timeoutSec' in oldCfg.chat.subagent, false);
  assert.equal('maxPerTurn' in oldCfg.chat.subagent, false);
  assert.equal(oldCfg.chat.subagent.maxActive, 6, '其余新键取默认');
  assert.equal(readFileSync(join(dirOld, 'config.json'), 'utf8'), oldBefore, '读配置迁移不写盘');

  const dir2 = freshDir();
  saveConfig({
    chat: {
      subagent: {
        enabled: 'true',
        forceDelegate: 'true',
        agentPreset: '../bad',
        taskTimeoutMin: 999,
        maxActive: 99,
        maxActivePerUser: 'x',
        timeoutSec: 9999,
        maxPerTurn: 0,
        resultMaxChars: 1,
        maxTaskChars: 99999,
        allowInGroup: 'false',
        noticeRetries: 99,
        sentContextWindowSec: -5,
        keepReadOnly: 'true',
      },
    },
  });
  const onDisk = JSON.parse(readFileSync(join(dir2, 'config.json'), 'utf8'));
  assert.deepEqual(onDisk.chat.subagent, T4_ON_DISK_EXPECTED);
  assert.equal('timeoutSec' in onDisk.chat.subagent, false, '旧键不落盘');
  assert.equal('maxPerTurn' in onDisk.chat.subagent, false, '弃用键不落盘');
  assert.deepEqual(loadConfig().chat.subagent, onDisk.chat.subagent, 'load/save 往返一致');

  const dir3 = freshDir();
  saveConfig({ chat: { subagent: { enabled: 'false', timeoutSec: 'bad' } } });
  const cfg3 = loadConfig();
  // B3b：显式 false 保持，其余缺项由 DEFAULTS 补齐（不再整段等于 DEFAULT）
  assert.equal(cfg3.chat.subagent.enabled, false, '显式 false 保持');
  assert.deepEqual({ ...cfg3.chat.subagent, enabled: true }, DEFAULT_SUBAGENT_CFG,
    '除显式 false 外，其余缺项由 DEFAULTS 补齐且归一化');
});

/* ---------------- feature 开关 ---------------- */

test('T5 features.ts：chatSubagent 默认开（B3b）、affects roost_task、文案/分组/归属齐全', () => {
  const def = featureDef('chatSubagent');
  assert.ok(def, 'FEATURES 缺 chatSubagent');
  assert.equal(def.source, 'config');
  assert.deepEqual(def.path, ['chat', 'subagent', 'enabled']);
  assert.equal(def.default, true, 'B3b 必须显式 default:true');
  assert.deepEqual(def.affects, ['roost_task']);
  assert.equal(def.staged, undefined, 'chatSubagent 是可见开关');
  assert.ok(def.label && def.desc && def.offHint, '中文文案要补全');
  assert.match(def.label, /后台任务/);
  assert.match(def.desc, /后台/);
  assert.match(def.offHint, /roost_task|后台任务/);
  assert.ok(!def.desc.includes('收回当前回复'), '旧同步文案已替换');
  assert.ok(!def.offHint.includes('roost_delegate'), '旧工具名已替换');
  assert.ok(FEATURE_HOME.chatSubagent, 'FEATURE_HOME 必须有归属');
  const grouped = FEATURE_GROUPS.filter((g) => g.ids.includes('chatSubagent'));
  assert.equal(grouped.length, 1, '必须且只能在一个分组里');
  assert.ok(visibleFeatures().some((f) => f.id === 'chatSubagent'));
  assert.deepEqual(featureHomeGaps().missing, []);
  assert.deepEqual(featureHomeGaps().unknown, []);

  assert.equal(readFeatures({}, {}).chatSubagent, true, 'B3b 缺省视为开');
  assert.equal(readFeatures({ chat: { subagent: { enabled: 'false' } } }, {}).chatSubagent, false, '显式 false 保持');
  assert.equal(readFeatures({ chat: { subagent: { enabled: true } } }, {}).chatSubagent, true);

  const pool = ['roost_task', 'memory_search'];
  assert.ok(!forcedDenyTools(DEFAULTS, {}, pool).includes('roost_task'), '默认开不收走工具');
  assert.ok(forcedDenyTools({ chat: { subagent: { enabled: false } } }, {}, pool).includes('roost_task'), '显式关才收走工具');
  assert.deepEqual(forcedDenyTools(DEFAULTS, {}, ['memory_search']), [], '池里没有就不吐');
});

/* ---------------- task 校验 ---------------- */

test('T6 validateSubagentTask：非字符串/空白/超长拒绝，正常 trim 不截断', () => {
  for (const bad of [undefined, null, 123, {}, [], true]) {
    const r = validateSubagentTask(bad, 8000);
    assert.equal(r.ok, false);
    assert.equal(r.code, INVALID_TASK);
  }
  for (const blank of ['', '   ', '\n\t ']) {
    const r = validateSubagentTask(blank, 8000);
    assert.equal(r.ok, false);
    assert.equal(r.code, INVALID_TASK);
  }
  const long = validateSubagentTask('x'.repeat(11), 10);
  assert.equal(long.ok, false);
  assert.equal(long.code, INVALID_TASK);
  assert.match(long.message, /过长/);

  const ok = validateSubagentTask('  写一份报告  ', 8000);
  assert.deepEqual(ok, { ok: true, task: '写一份报告' });
  assert.deepEqual(validateSubagentTask('x'.repeat(10), 10), { ok: true, task: 'x'.repeat(10) });
});

/* ---------------- 超时 / 权限 ---------------- */

test('T7 computeDelegateTimeoutMs：默认 120s、夹 10..600、受父轮预算夹紧、longTask 分支', () => {
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 120 }), 120_000);
  assert.equal(computeDelegateTimeoutMs({}), 120_000, '缺省沿用 120s');
  assert.equal(computeDelegateTimeoutMs({ reviewTimeoutSec: 60 }), 60_000, '新键 reviewTimeoutSec 兼容');
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 1 }), 10_000);
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 9999, chat: { turnTimeoutSec: 2000 } }), 600_000);
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 9999 }), 140_000, '默认父轮 150s → 上限 140s');
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 'bad' }), 120_000);
  /** 默认父轮 150s → 上限 140s；600s 被夹到 140s */
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 600, chat: { turnTimeoutSec: 150 } }), 140_000);
  /** 父轮 60s → 上限 50s */
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 120, chat: { turnTimeoutSec: 60 } }), 50_000);
  /** 父轮预算极小 → 下限 10s */
  assert.equal(computeDelegateTimeoutMs({ timeoutSec: 120, chat: { turnTimeoutSec: 15 } }), 10_000);
  /** longTask 开启用 idleSec 口径（300 → 290s） */
  assert.equal(computeDelegateTimeoutMs({
    timeoutSec: 600,
    chat: { turnTimeoutSec: 150, longTask: { enabled: true, idleSec: 300 } },
  }), 290_000);
  assert.equal(computeDelegateTimeoutMs({
    timeoutSec: 120,
    chat: { turnTimeoutSec: 60, longTask: { enabled: true, idleSec: 300 } },
  }), 120_000, 'longTask 开启时不再用 turnTimeoutSec');
  /** 显式 longTask 参数同样生效 */
  assert.equal(computeDelegateTimeoutMs({
    timeoutSec: 600,
    chat: { turnTimeoutSec: 150 },
    longTask: { enabled: true, idleSec: 120 },
  }), 110_000);
  assert.equal(computeDelegateTimeoutMs({
    timeoutSec: 600,
    longTask: { enabled: true, idleSec: 60 },
  }), 50_000);
});

test('T8 checkDelegateAllowed：开关/档位/会话类型矩阵 fail-closed', () => {
  const r0 = checkDelegateAllowed({ enabled: false, bucket: 'owner', kind: 'c2c', allowInGroup: true });
  assert.equal(r0.ok, false);
  assert.equal(r0.code, SUBAGENT_DISABLED);

  assert.deepEqual(checkDelegateAllowed({ enabled: true, bucket: 'owner', kind: 'c2c', allowInGroup: false }), { ok: true });
  for (const bucket of ['admin', 'manager', 'helper', 'member', 'unknown', '', undefined]) {
    const r = checkDelegateAllowed({ enabled: true, bucket, kind: 'c2c', allowInGroup: true });
    assert.equal(r.ok, false);
    assert.equal(r.code, FORBIDDEN, `${String(bucket)} 必须被拒`);
  }
  const g0 = checkDelegateAllowed({ enabled: true, bucket: 'owner', kind: 'group', allowInGroup: false });
  assert.equal(g0.ok, false);
  assert.equal(g0.code, FORBIDDEN);
  assert.deepEqual(checkDelegateAllowed({ enabled: true, bucket: 'owner', kind: 'group', allowInGroup: true }), { ok: true });
  for (const kind of ['guild', 'channel', 'other', '', undefined]) {
    const r = checkDelegateAllowed({ enabled: true, bucket: 'owner', kind, allowInGroup: true });
    assert.equal(r.ok, false);
    assert.equal(r.code, FORBIDDEN);
  }
});

/* ---------------- 结果提取 / 截断 ---------------- */

test('T9 extractSubagentResultText：只取 text 块，忽略 reasoning/image', () => {
  const r = extractSubagentResultText({
    stopReason: 'completed',
    output: [
      { type: 'reasoning', text: '私密思考' },
      { type: 'text', text: '第一段' },
      { type: 'image', url: 'http://x' },
      { type: 'text', text: '  ' },
      { type: 'text', text: '第二段' },
    ],
  });
  assert.deepEqual(r, { ok: true, text: '第一段\n第二段' });
  assert.ok(!JSON.stringify(r).includes('私密'));

  assert.deepEqual(extractSubagentResultText('直接字符串'), { ok: true, text: '直接字符串' });
  assert.deepEqual(extractSubagentResultText([{ type: 'text', text: '数组块' }]), { ok: true, text: '数组块' });
  assert.deepEqual(extractSubagentResultText({ stopReason: 'completed', output: '字符串 output' }), { ok: true, text: '字符串 output' });
});

test('T9b extractSubagentResultText：含 tool-call/tool_use 块整体拒为 INCOMPLETE，不返回正文/不泄露入参', () => {
  const cases = [
    { stopReason: 'completed', output: [{ type: 'text', text: '看起来完成' }, { type: 'tool-call', name: 'bash', input: 'rm -rf /secret' }] },
    { stopReason: 'completed', output: [{ type: 'tool_use', id: 't1', input: { cmd: 'cat /secret' } }, { type: 'text', text: '正文' }] },
    [{ type: 'text', text: '数组正文' }, { type: 'tool_use', input: 'secret' }],
    { stopReason: 'completed', output: [{ type: 'tool-call', name: 'bash', input: 'ls' }] },
    { type: 'tool_use', id: 'only-tool' },
    { output: [{ type: 'text', text: '正文' }, { type: 'tool-call', name: 'x' }] },
  ];
  for (const c of cases) {
    const r = extractSubagentResultText(c);
    assert.equal(r.ok, false);
    assert.equal(r.code, INCOMPLETE, `含工具调用块应 INCOMPLETE：${JSON.stringify(c).slice(0, 80)}`);
    const out = JSON.stringify(r);
    assert.ok(!out.includes('看起来完成'));
    assert.ok(!out.includes('正文'));
    assert.ok(!out.includes('rm -rf'));
    assert.ok(!out.includes('/secret'));
    assert.ok(!out.includes('only-tool'));
  }
});

test('T10 extractSubagentResultText：非完成态 INCOMPLETE、无文本 EMPTY_OUTPUT、error 不当输出', () => {
  for (const stopReason of ['aborted', 'error', 'max-tokens', 'refusal']) {
    const r = extractSubagentResultText({
      stopReason,
      output: [{ type: 'text', text: '部分正文不该当成功' }],
    });
    assert.equal(r.ok, false);
    assert.equal(r.code, INCOMPLETE);
    assert.ok(!JSON.stringify(r).includes('部分正文不该当成功'));
  }
  const onlyReasoning = extractSubagentResultText({
    stopReason: 'completed',
    output: [{ type: 'reasoning', text: '只有思考' }],
  });
  assert.equal(onlyReasoning.ok, false);
  assert.equal(onlyReasoning.code, EMPTY_OUTPUT);
  assert.ok(!JSON.stringify(onlyReasoning).includes('只有思考'));

  const errObj = extractSubagentResultText({ stopReason: 'completed', error: 'boom-secret' });
  assert.equal(errObj.ok, false);
  assert.notEqual(errObj.code, 'SUCCESS');
  assert.ok(!JSON.stringify(errObj).includes('boom-secret'));

  const errOnly = extractSubagentResultText({ error: 'boom-secret' });
  assert.equal(errOnly.ok, false);
  assert.ok(!JSON.stringify(errOnly).includes('boom-secret'));

  assert.equal(extractSubagentResultText('').code, EMPTY_OUTPUT);
  assert.equal(extractSubagentResultText({ stopReason: 'completed', output: [] }).code, EMPTY_OUTPUT);
  assert.equal(extractSubagentResultText(null).code, EMPTY_OUTPUT);
});

test('T11 truncateSubagentResult：边界不截、超长截断并附标记、chars 与返回一致', () => {
  const exact = truncateSubagentResult('abcde', 5);
  assert.deepEqual(exact, { text: 'abcde', chars: 5, truncated: false });

  const short = truncateSubagentResult('abc', 5);
  assert.equal(short.truncated, false);
  assert.equal(short.text, 'abc');

  const src = '字'.repeat(20);
  const cut = truncateSubagentResult(src, 10);
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.startsWith('字'.repeat(10)));
  assert.ok(cut.text.endsWith('\n…（已截断，原 20 字）'));
  assert.equal(cut.chars, cut.text.length);
  assert.equal(cut.text, '字'.repeat(10) + '\n…（已截断，原 20 字）');
});

/* ---------------- hash / 审计 / 返回形状 ---------------- */

test('T12 subagentTaskHash：sha256 稳定、trim 等价、不同任务不同', () => {
  const h1 = subagentTaskHash('写报告');
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(subagentTaskHash('写报告'), h1);
  assert.equal(subagentTaskHash('  写报告\n'), h1, 'trim 后应一致');
  assert.notEqual(subagentTaskHash('写报告'), subagentTaskHash('写总结'));
});

test('T13 subagentAuditNote：只含 ok/stop/id8/label/ms/code，label≤40，不含 task/result 正文', () => {
  const note = subagentAuditNote({
    ok: true,
    stopReason: 'completed',
    childId: 'abcdef1234567890',
    label: '子任务标题',
    ms: 1234,
    task: '这是任务正文不能出现',
    result: '这是结果正文不能出现',
    text: 'text-body',
  });
  assert.equal(note, 'ok=1 stop=completed id=abcdef12 label=子任务标题 ms=1234');
  assert.ok(!note.includes('不能出现'));
  assert.ok(!note.includes('text-body'));
  assert.ok(!note.includes('abcdef1234567890'), 'id 只留前 8');

  const longLabel = '标'.repeat(60);
  const failNote = subagentAuditNote({
    ok: false,
    code: TIMEOUT,
    id8: '1234567890',
    label: longLabel,
    ms: 0,
    task: 'secret-task',
  });
  assert.ok(failNote.startsWith('ok=0'));
  assert.ok(failNote.includes('code=TIMEOUT'));
  assert.ok(failNote.includes('id=12345678'));
  assert.ok(!failNote.includes('1234567890'));
  assert.ok(failNote.includes(`label=${'标'.repeat(40)}`));
  assert.ok(!failNote.includes('标'.repeat(41)), 'label 必须截到 40 字');
  assert.ok(!failNote.includes('secret-task'));

  const nl = subagentAuditNote({ ok: true, stopReason: 'completed', label: 'a\nb\tc', ms: 1 });
  assert.ok(!nl.includes('\n'), '审计 note 不得带换行');
  assert.ok(nl.includes('ok=1'));
});

test('T14 resultToParent：成功/失败形状键齐全，无 undefined', () => {
  const ok = resultToParent({ ok: true, text: '完成', childId: 'c1', name: '子任务', ms: 88.6 });
  assert.deepEqual(ok, {
    ok: true, text: '完成', childId: 'c1', name: '子任务', stopReason: 'completed', ms: 89,
  });
  assert.ok(Object.values(ok).every((v) => v !== undefined));

  const bad = resultToParent({ ok: false, code: TIMEOUT, message: '超时', ms: 10, name: '子任务', childId: 'c1' });
  assert.deepEqual(bad, {
    ok: false, code: TIMEOUT, message: '超时', ms: 10, name: '子任务', childId: 'c1',
  });
  const bad2 = resultToParent({ ok: false, code: START_FAILED, message: '启动失败' });
  assert.deepEqual(bad2, { ok: false, code: START_FAILED, message: '启动失败', ms: 0 });
  assert.ok(!('name' in bad2) && !('childId' in bad2));
});

test('T15 mapHostError：宿主错误码映射为稳定失败形状，保留原因短摘', () => {
  const depth = mapHostError({ code: 'DEPTH_EXCEEDED', message: 'too deep' });
  assert.equal(depth.ok, false);
  assert.equal(depth.code, DEPTH_EXCEEDED);
  assert.match(depth.message, /too deep/);

  const limit = mapHostError({ code: 'ACTIVATION_LIMIT_REACHED', message: 'full' });
  assert.equal(limit.code, LIMIT_REACHED);
  assert.match(limit.message, /full/);

  for (const code of ['PRESET_UNAVAILABLE', 'WORKING_DIRECTORY_UNAVAILABLE', 'NO_PROVIDER', 'UNAUTHORIZED', 'DRAINING']) {
    const r = mapHostError({ code, message: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.code, START_FAILED, `${code} 应归 START_FAILED`);
    assert.ok(r.message.includes(code));
  }
  const plain = mapHostError(new Error('boom'));
  assert.equal(plain.code, START_FAILED);
  assert.match(plain.message, /boom/);
  const long = mapHostError({ code: 'WEIRD', message: 'x'.repeat(500) });
  assert.equal(long.code, START_FAILED);
  assert.ok(long.message.length < 220, '原因短摘要截断');

  // 166 新增错误码常量存在且值等于名字（映射表保持 147 行为不倒退）
  for (const [name, value] of Object.entries({
    TASK_DISABLED, TASK_NOT_FOUND, TASK_STATE, INVALID_ACTION, TASK_LIMIT, TASK_DEDUPED,
    TASK_DUPLICATE_NEXT, PRESET_UNAVAILABLE, REVIEW_BUSY, REVIEW_ONLY, ROUND_CLOSED, INTERNAL,
  })) {
    assert.equal(value, name);
    assert.equal(SUBAGENT_ERROR_CODES[name], name);
  }
});
