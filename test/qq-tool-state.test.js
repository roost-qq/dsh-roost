/**
 * QQ 工具状态与「发言方式」提示词的回归测试。
 *
 * 覆盖 2026-11-10 那次 `unknown tool` 的三处成因，以及原先埋在
 * `apply()` 闭包内、无法单测的注册层逻辑（等待 / 还原 / 落盘 / 汇总）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildOutputPrompt, createQqToolState, registeredToolNames,
} from '../src/qq-tool-state.js';

const MOUNTED = { ok: true, names: ['qq_send', 'qq_close', 'qq_send_file'] };
const ALL = new Set(['qq_send', 'qq_close', 'qq_send_file']);

/* ---------------- 提示词模板 ---------------- */

test('提示词：工具没挂上时不注入', () => {
  assert.equal(buildOutputPrompt({ mounted: null, denied: null, registeredNames: ALL }), '');
  assert.equal(buildOutputPrompt({ mounted: { ok: false }, denied: null }), '');
  assert.equal(buildOutputPrompt(), '');
});

test('提示词：报挂上却没挂 qq_send 时也不注入', () => {
  assert.equal(buildOutputPrompt({
    mounted: { ok: true, names: ['qq_close'] }, denied: null, registeredNames: null,
  }), '');
});

/**
 * 重构前的 907 段全部固定句子（取自 HEAD 版 host.js）。
 * 抽模块时最容易悄悄丢半句，这里逐条钉死；少一条就说明原有功能缺失。
 */
test('原有提示词逐句保留（重构快照）', () => {
  const text = buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: ALL, ttsEnabled: true,
  });
  const original = [
    '【发言方式】',
    '你手上有这几个工具：`qq_send`（发一段话）、`qq_close`（给这段对话收尾），以及（装了的话）`qq_send_file`（发一个文件）。',
    '· 想说话就调 `qq_send`，一次发一段，按需要可以分多次。**别把要发的话写进正文**。',
    '· 调过 `qq_send` 之后，你回复的正文**不会**再发出去——正文只当思考用。',
    '· **只在私聊里**、聊到自然结束对方要走的时候，可以用 `qq_close` 记一句「收在哪 / 下次怎么接」，然后不说话。群里没有「聊完」这回事，别用。',
    '· 一个工具都不调时，正文会照常发出去（旧方式）。**不要又调工具又写正文**——那样只发工具那条，正文会被丢掉。',
    '· 想发**语音条**时，按前面语音说明的 `<voice>…</voice>` 写法，',
    '· 要发文件（文档、表格、压缩包、图片都算）就调 `qq_send_file`，参数是**绝对路径**，一轮最多一个。',
  ];
  for (const line of original) {
    assert.ok(text.includes(line), `原模板句子丢失：${line.slice(0, 32)}`);
  }
});

test('提示词：正常轮讲全三个工具，分段说明与语音开关都生效', () => {
  const text = buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: ALL, ttsEnabled: true,
  });
  assert.ok(text.includes('qq_send') && text.includes('qq_close') && text.includes('qq_send_file'));
  assert.ok(text.includes('一次发一段，按需要可以分多次'), '中性描述分段用法');
  assert.doesNotMatch(text, /段数不限|调几次发几条|别刷屏/, '既不写「不限」，也不下节约指令');
  assert.doesNotMatch(text, /一轮最多 \d+ 段/, '文件仍是「一轮最多一个」，别误伤');
  assert.ok(text.includes('<voice>'), '语音开着要教 <voice>…</voice> 标签');
  assert.doesNotMatch(text, /<<say/, '不再教旧的 say 格式');
});

test('提示词：想久了先发已想到的部分——默认不注入，开关开才注入', () => {
  const args = { mounted: MOUNTED, denied: null, registeredNames: ALL };
  const off = buildOutputPrompt(args);
  assert.doesNotMatch(off, /想比较久/, '默认不注入新引导，保持原有语气');
  const on = buildOutputPrompt({ ...args, longThinkHint: true });
  assert.ok(on.includes('想比较久'), '开关开时注入');
  assert.ok(on.includes('这还是同一轮'), '必须说清是同一轮，别让模型以为要等对方');
});

test('提示词：长程任务说明默认不注入，开关开才注入', () => {
  const args = { mounted: MOUNTED, denied: null, registeredNames: ALL };
  const off = buildOutputPrompt(args);
  assert.doesNotMatch(off, /长程任务/, '默认关，不改老提示词');
  const on = buildOutputPrompt({ ...args, longTaskHint: true });
  const added = on.split('\n').filter((line) => line.includes('长程任务'));
  assert.equal(added.length, 2, '只加两行长程说明');
  for (const line of added) {
    assert.doesNotMatch(line, /正文|我在想|等下一条消息/, '长程说明不得踩发言红线');
  }
  assert.ok(added.some((line) => line.includes('如果')), '软引导，不压正常短回复');
  /** 时长必须跟着配置走，不能写死「5 分钟」 */
  const on8 = buildOutputPrompt({ ...args, longTaskHint: true, longTaskIdleText: '8 分钟' });
  assert.ok(on8.includes('每 8 分钟'), '提示词里的时长跟着面板配置');
  assert.doesNotMatch(on8, /每 5 分钟/, '不再写死 5 分钟');
});

test('提示词：长时间思考引导是软建议，不压正常短回复', () => {
  const text = buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: ALL, longThinkHint: true,
  });
  assert.ok(text.includes('可以先把已经想到的部分') && text.includes('如果'), '用「如果/可以」不命令');
  assert.doesNotMatch(text, /每次都先|必须先|一定要先说/, '不许压正常一句话就答完的短回复');
  assert.doesNotMatch(text, /以上|上面/, '这段不引用「上面」，避免把权限/工具协议圈进去');
  /**
   * 两轮对抗测试钉死的三条：
   *   · 不许提「正文」：同段 :91 已写「调过 qq_send 正文不会再发出去」，
   *     说「把正文说出来」会诱导模型把答案写进正文 → 用户只收到空话。
   *   · 不许出现「我想想哈」之类拖延话术（主人二次定稿）：先发的必须是
   *     已经想到的内容，空话既占回话额度又显得敷衍。
   *   · 想好后那句同样走 qq_send（「把剩下的说出来」）。
   */
  const added = text.split('· 如果这件事要想比较久')[1]?.split('· **只在私聊里**')[0] ?? '';
  assert.ok(added.length > 0, '引导句必须注入');
  assert.doesNotMatch(added, /正文/, '引导句不许提「正文」，否则和同段规则打架');
  assert.doesNotMatch(added, /我想想|等我|稍等|正在想|让我想/, '不许引导拖延话术，先发的必须是已想到的内容');
  assert.ok(added.includes('把剩下的说出来'), '想好后的那句也要走 qq_send');
  assert.ok(added.includes('能答的部分先答'), '新消息插话时也先答已想到的部分');
});

test('提示词：收走任一输出通道就整块闭嘴', () => {
  for (const denied of [['qq_send'], ['qq_close'], ['qq_send', 'qq_close']]) {
    assert.equal(buildOutputPrompt({ mounted: MOUNTED, denied, registeredNames: ALL }), '');
  }
});

test('提示词：只关「发文件」时保留分段发言，但两处文件字句都摘掉', () => {
  const text = buildOutputPrompt({
    mounted: MOUNTED, denied: ['qq_send_file'], registeredNames: ALL,
  });
  assert.ok(text.includes('一次发一段，按需要可以分多次'), '分段发言要留着');
  assert.ok(!text.includes('qq_send_file'), '不许再教模型调被收走的文件工具');
});

test('提示词：注册清单缺输出通道时闭嘴，读不到清单按旧行为注入', () => {
  assert.equal(buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: new Set(['qq_send']),
  }), '', '兜底判据要和逐轮 deny 一样看全部输出通道');
  assert.ok(buildOutputPrompt({ mounted: MOUNTED, denied: null, registeredNames: null })
    .includes('qq_send'));
});

test('提示词：注册清单里没有文件工具时，首行也不提它', () => {
  const text = buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: new Set(['qq_send', 'qq_close']),
  });
  assert.ok(!text.includes('qq_send_file'));
  assert.ok(text.includes('qq_send'));
});

/* ---------------- schemas 读取 ---------------- */

test('注册清单：兼容三种形状，读不到返回 null', () => {
  const obj = { ctx: { tools: { schemas: () => [{ name: 'qq_send' }, { tool: { name: 'qq_close' } }] } } };
  assert.deepEqual([...registeredToolNames(obj)].sort(), ['qq_close', 'qq_send']);
  const strs = { ctx: { tools: { schemas: () => ['qq_send', 'qq_close', ''] } } };
  assert.deepEqual([...registeredToolNames(strs)].sort(), ['qq_close', 'qq_send'], '字符串数组也要认，空名丢弃');
  assert.equal(registeredToolNames({ ctx: { tools: { schemas: () => { throw new Error('x'); } } } }), null);
  assert.equal(registeredToolNames({}), null);
});

/* ---------------- 状态容器 ---------------- */

function makeState({ waitMs = 20 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-tool-state-'));
  const logs = [];
  const state = createQqToolState({ dirOf: () => dir, log: (m) => logs.push(m), waitMs });
  return { dir, logs, state, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('状态：按 agent 记挂载，两个会话互不串味', () => {
  const { state, cleanup } = makeState();
  try {
    const a = {}, b = {};
    state.setMounted(a, { chatId: 'A' }, { ok: true, names: ['qq_send'], mode: 'plain' });
    assert.equal(state.mountedOf(a).ok, true);
    assert.equal(state.mountedOf(b), undefined, 'B 没挂过，不能因为 A 成功就被当成挂上');
    state.setMounted(b, { chatId: 'B' }, { ok: false, reason: 'import 失败' });
    assert.equal(state.mountedOf(b).ok, false);
    assert.equal(state.mountedOf(a).ok, true, 'B 失败不许把 A 的状态改掉');
  } finally { cleanup(); }
});

test('汇总：全部会话明细都在，不再只显示最后一次挂载', () => {
  const { state, cleanup } = makeState();
  try {
    state.setMounted({}, { chatId: 'A' }, { ok: true, names: ['qq_send'] });
    state.setMounted({}, { chatId: 'B' }, { ok: false, reason: '炸了' });
    const s = state.summary();
    assert.equal(s.sessionCount, 2);
    assert.equal(s.failedCount, 1);
    assert.equal(s.ok, false, '有会话失败就不能报全绿');
    assert.ok(s.reason.includes('B'));
    assert.ok(Array.isArray(s.names), '原 /status 的 names 字段不能丢');
    assert.equal(typeof s.reason, 'string', '原 /status 的 reason 字段不能丢');
    assert.deepEqual(s.sessions.map((x) => x.chatId).sort(), ['A', 'B']);
  } finally { cleanup(); }
});

test('落盘：顶层兼容字段是最后一次，sessions 数组保留全部会话', () => {
  const { dir, state, cleanup } = makeState();
  try {
    state.setMounted({}, { chatId: 'A' }, { ok: true, names: ['qq_send'] });
    state.setMounted({}, { chatId: 'B' }, { ok: true, names: ['qq_send', 'qq_close'] });
    const j = JSON.parse(readFileSync(join(dir, 'tool-state.json'), 'utf8'));
    assert.equal(j.chatId, 'B');
    assert.equal(j.ok, true);
    assert.deepEqual(j.names, ['qq_send', 'qq_close'], '排查脚本读的 names 要保留');
    assert.equal(typeof j.mode, 'string');
    assert.equal(typeof j.reason, 'string');
    assert.equal(typeof j.at, 'number');
    assert.equal(j.sessions.length, 2);
    assert.ok(j.sessions.some((x) => x.chatId === 'A'));
  } finally { cleanup(); }
});

test('落盘：会话数超过 50 时只保留最近 50 个', () => {
  const { dir, state, cleanup } = makeState();
  try {
    for (let i = 0; i < 60; i += 1) {
      state.setMounted({}, { chatId: `chat-${i}` }, { ok: true, names: [] });
    }
    const j = JSON.parse(readFileSync(join(dir, 'tool-state.json'), 'utf8'));
    assert.equal(j.sessions.length, 50);
    assert.equal(j.chatId, 'chat-59');
    const ids = j.sessions.map((x) => x.chatId);
    assert.ok(ids.includes('chat-59'), '刚写入的当前会话必须保留');
    assert.ok(ids.includes('chat-10'), '最近 50 个要保留');
    assert.ok(!ids.includes('chat-0'), '最旧的应被淘汰');
    assert.equal(j.sessions[0].chatId, 'chat-59', '明细要最新在前');
  } finally { cleanup(); }
});

test('落盘：目录不可写时记日志而不抛异常', () => {
  const logs = [];
  const state = createQqToolState({ dirOf: () => '/definitely/not/here', log: (m) => logs.push(m) });
  assert.doesNotThrow(() => state.setMounted({}, { chatId: 'A' }, { ok: true, names: [] }));
  assert.ok(logs.some((m) => m.includes('写盘失败')));
});

test('轮末还原：撤销成功后清状态，撤销抛异常时保留状态在闭嘴侧', () => {
  const { state, logs, cleanup } = makeState();
  try {
    const agent = {};
    state.setDenied(agent, ['qq_send']);
    assert.ok(state.deniedOf(agent).has('qq_send'));
    state.wrapRestore(agent, () => {})();
    assert.equal(state.deniedOf(agent), undefined);

    state.setDenied(agent, ['qq_send']);
    const bad = state.wrapRestore(agent, () => { throw new Error('撤销失败'); });
    assert.throws(() => bad(), /撤销失败/);
    assert.ok(state.deniedOf(agent).has('qq_send'), '掩码可能还在，状态必须留着');
    assert.ok(logs.some((m) => m.includes('还原工具权限失败')));
  } finally { cleanup(); }
});

test('等待：挂载完成就立即返回；超时会记日志且不阻塞', async () => {
  const { state, logs, cleanup } = makeState({ waitMs: 15 });
  try {
    const fast = {}, slow = {};
    state.setReady(fast, Promise.resolve());
    state.setReady(slow, new Promise(() => {}));
    await state.waitFor(fast);
    assert.equal(logs.length, 0, '正常完成不该记警告');
    await state.waitFor(slow);
    assert.ok(logs.some((m) => m.includes('超过 15 毫秒')), '超时必须留痕');
  } finally { cleanup(); }
});

test('等待：没有挂载 Promise 时直接返回', async () => {
  const { state, cleanup } = makeState();
  try {
    await state.waitFor({});
  } finally { cleanup(); }
});

test('等待：挂载 Promise 失败时不把整轮带崩', async () => {
  const { state, cleanup } = makeState({ waitMs: 20 });
  try {
    const agent = {};
    state.setReady(agent, Promise.reject(new Error('import 炸了')));
    await assert.doesNotReject(() => state.waitFor(agent));
  } finally { cleanup(); }
});

/* ---------------- 907 段：撤回（`qq_retract`） ---------------- */

/**
 * 撤回这条提示词的措辞是**安全边界**，不是文案：教错一句就会让模型
 * 答应撤别人的消息、或者在超时后无限重试。所以按四问逐条钉住。
 */
const withRetract = (extra = {}) => buildOutputPrompt({
  mounted: { ok: true, names: ['qq_send', 'qq_close', 'qq_retract'] },
  denied: [],
  registeredNames: null,
  ...extra,
});

test('撤回提示：工具挂上就教，教的是「撤自己的」', () => {
  const p = withRetract();
  assert.match(p, /qq_retract/);
  assert.match(p, /你自己刚发的/, '必须限定「自己的」');
});

test('撤回提示：绝不出现「可以撤别人的」', () => {
  const p = withRetract();
  assert.match(p, /撤不了别人的/);
  assert.doesNotMatch(p, /可以撤别人|也能撤别人的|帮别人撤/, '教了它就会答应做不到的事');
});

test('撤回提示：写明 2 分钟，并说超时别重试', () => {
  const p = withRetract();
  assert.match(p, /2 分钟/);
  assert.match(p, /别再试|别重试/);
});

test('撤回提示：说明「撤了不代表没说过」', () => {
  const p = withRetract();
  assert.match(p, /看过的人已经看过/, '不写这句它会把撤回当成可以随便说的许可');
});

test('撤回提示：工具被 deny 时整句不出现', () => {
  const p = withRetract({ denied: ['qq_retract'] });
  assert.doesNotMatch(p, /qq_retract/);
});

test('撤回提示：注册清单里没有它时也不教（跨版本兜底）', () => {
  const p = withRetract({ registeredNames: new Set(['qq_send', 'qq_close']) });
  assert.doesNotMatch(p, /qq_retract/);
});

/* ---------------- 907 段：权限句 / 记忆 / 提案（2026-11-26 补） ---------------- */

/** 带「可选只读工具 + 自驱工具」的完整清单，用来验逐条裁剪 */
const ALL_TOOLS = new Set([
  ...ALL, 'qq_who', 'qq_search', 'qq_retract', 'memory_search', 'memory_note', 'autotelic_propose',
]);

test('权限句：qq_search 不许再写「只在当前会话」', () => {
  const p = buildOutputPrompt({ mounted: MOUNTED, denied: null, registeredNames: ALL_TOOLS });
  assert.doesNotMatch(p, /只在当前会话/, '2026-11-16 定的是「其他人也能跨会话」，旧文案把边界说反了');
  assert.match(p, /只能搜到自己的消息/, '边界是「谁的消息」，不是「哪个会话」');
});

test('场景句：qq_close 必须点明只在私聊', () => {
  const p = buildOutputPrompt({ mounted: MOUNTED, denied: null, registeredNames: ALL_TOOLS });
  assert.match(p, /只在私聊里/);
  assert.match(p, /群里没有「聊完」这回事/, '不写这句群里每轮都会白调一次');
});

test('记忆：memory_search 常教，memory_note 只给能写的那一轮', () => {
  const base = { mounted: MOUNTED, denied: null, registeredNames: ALL_TOOLS };
  const guest = buildOutputPrompt({ ...base, memoryWrite: false });
  assert.match(guest, /memory_search/);
  assert.doesNotMatch(guest, /memory_note/, '群里教它写记忆，execute 必然按 canWrite 拒');
  const owner = buildOutputPrompt({ ...base, memoryWrite: true });
  assert.match(owner, /memory_note/);
});

test('记忆 / 提案：没挂上时不教', () => {
  const p = buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: new Set(['qq_send', 'qq_close']),
    memoryWrite: true,
  });
  assert.doesNotMatch(p, /memory_search/);
  assert.doesNotMatch(p, /autotelic_propose/);
});

test('记忆 / 提案：本轮被收走时不教', () => {
  const p = buildOutputPrompt({
    mounted: MOUNTED, denied: ['memory_search', 'autotelic_propose'],
    registeredNames: ALL_TOOLS, memoryWrite: true,
  });
  assert.doesNotMatch(p, /memory_search/);
  assert.doesNotMatch(p, /autotelic_propose/);
});

test('提案：措辞不许承诺「一定会被采纳」', () => {
  const p = buildOutputPrompt({
    mounted: MOUNTED, denied: null, registeredNames: ALL_TOOLS, memoryWrite: true,
  });
  assert.match(p, /框架代码你改不到/, '必须说清它自己改不了');
  assert.match(p, /由主人定/, '成不成不在它');
  assert.doesNotMatch(p, /一定会|保证/, '不许给确定性承诺');
});
