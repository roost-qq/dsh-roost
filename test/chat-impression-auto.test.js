/**
 * 030：群印象自动生成（搭每日整理同一次模型调用）。
 *
 * 这件事最容易静默出错的地方不是"写不进去"，而是**写多了**：
 *   · 私聊/频道被建一行"群印象"；
 *   · 模型没给 `chat` 却把已有的（面板手填的）印象覆盖成空；
 *   · 开关关着却还在 prompt 里教模型写这个键（等于给默认用户改了提示词）；
 *   · 为了"能生成"多调一次模型（凌晨一天一次的成本被翻倍）。
 * 下面按这四类各钉一条，另外钉住"回调抛错不许弄挂整理"。
 *
 * 用**真实的 journal / memory / chat-profiles.json**（不是全假 stub）：
 * 只测"回调被调用"会漏掉"save 把它写成空壳"这类真实落盘问题。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createJournal } from '../src/journal.js';
import { createMemory } from '../src/memory.js';
import { createGroupChatProfiles } from '../src/group-chat-profile.js';
import { createConsolidate, buildPrompt, yesterdayOf } from '../src/consolidate.js';

const noop = () => {};

/**
 * 基线（未上线）没有 `parseChatProfile` 这个导出。
 * 静态 import 不存在的具名导出会让**整个文件**加载失败，那样 T2（本该绿）
 * 也会显示红，看不出"防回归"这一条到底守没守住。所以动态取。
 */
const loadParse = async () => (await import('../src/consolidate.js')).parseChatProfile;

/**
 * 一个真实的巩固场景：临时数据目录 + 真 journal + 真 chat-profiles.json。
 *
 * @param {object} o
 * @param {string} [o.chatId]   会话 id
 * @param {string} [o.kind]     'group' 之外的都当"不是群"（私聊 c2c / 频道 guild）
 * @param {boolean} [o.enabled] 群印象开关
 * @param {number} [o.chars]    每栏字数上限
 * @param {object} [o.plan]     模型返回的 JSON
 * @param {Array} [o.seed]      预置的 chat-profiles.json 内容（测"旧值保留"）
 * @param {Function} [o.sink]   自定义 onChatProfile（测抛错）
 */
function scene({ chatId = 'g1', kind = 'group', enabled = true, chars = 120, plan = {}, seed = null, sink = null, dry = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-ci-'));
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = data;

  const day = yesterdayOf(Date.now());
  const base = Date.parse(`${day}T10:00:00`);
  const j = createJournal({ file: join(data, 'j.sqlite'), log: noop });
  j.add({
    id: 'a', at: base, chatId, sender: '甲', role: 'user', kind: 'chat',
    text: '这个群最近一直在聊世界杯预选赛，气氛挺热闹',
  });

  const file = join(data, 'chat-profiles.json');
  if (seed) writeFileSync(file, JSON.stringify(seed), 'utf8');
  const store = createGroupChatProfiles({ file, log: noop });

  const prompts = [];
  let calls = 0;
  const generate = async (p) => { calls += 1; prompts.push(p); return JSON.stringify(plan); };

  /** 默认落盘走真实的 chatProfiles.save（与宿主同一条路径） */
  const seen = [];
  const onChatProfile = sink || ((e) => { seen.push(e); store.save(e.chatId, e.profile); });

  const c = createConsolidate({
    journal: j, graph: null, memory: createMemory(), generate,
    aliasesOf: () => [], log: noop, now: () => Date.now(),
    chatImpression: enabled,
    chatImpressionChars: chars,
    /** 宿主注入的"是不是群"判据；判不到（false）就不写 */
    isGroupChatId: () => kind === 'group',
    onChatProfile,
  });

  return {
    c, day, prompts, seen,
    calls: () => calls,
    run: () => c.run({ day, dry }),
    saved: () => {
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        return Array.isArray(raw) ? raw : (Array.isArray(raw?.chats) ? raw.chats : []);
      } catch { return []; }
    },
    done: () => {
      try { j.close(); } catch {}
      if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
      else process.env.DSH_ROOST_DATA = oldEnv;
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

const base = { day: '2026-12-10', chatName: 'g1', items: [{ line: '[a] 一句话' }] };

/* ---------------- T1：prompt 契约 ---------------- */

test('T1：开关开着时 prompt 带 chat 契约，且写明「长期成立 / 没把握就省略」', () => {
  const p = buildPrompt({ ...base, chatImpression: true, chatImpressionChars: 120 });
  assert.ok(p.includes('"chat":{"vibe"'), 'JSON 契约里要有 chat 这个可选键');
  assert.ok(p.includes('长期成立'), '要写明只收长期成立的内容');
  assert.ok(p.includes('没有把握就整个省略'), '要给出"拿不准就别写"的出口');
  assert.ok(p.includes('≤120字'), '字数上限要进 prompt，模型才知道截到哪');
  /** 上限是参数，不是写死 120 */
  assert.ok(buildPrompt({ ...base, chatImpression: true, chatImpressionChars: 60 }).includes('≤60字'));
});

/* ---------------- T2：关着时逐字节不变（防回归，基线就绿） ---------------- */

test('T2：开关关着时 prompt 与旧版逐字节一致（连 chat 这个键都不出现）', () => {
  const legacy = buildPrompt({ ...base });
  const off = buildPrompt({ ...base, chatImpression: false });
  assert.equal(off, legacy, '不传 / 传 false 必须得到完全相同的 prompt');
  assert.ok(!off.includes('长期成立'), '关着时不该有这段说明');
  assert.ok(!off.includes('"chat":{"vibe"'), '关着时不该出现 chat 契约');
  /** 只有 triples 的 `scope=chat` 说明会出现，那是老内容，不能被误判成新契约 */
  assert.ok(off.includes('scope=chat'), '老的 triples scope 说明要原样保留');
});

/* ---------------- T3：解析容错 ---------------- */

test('T3：parseChatProfile 只收三个键、空值当没写、超长截断、全空返回 null', async () => {
  const parse = await loadParse();
  assert.equal(typeof parse, 'function', '基线没有这个导出 → 这条在修前是红的');

  /** 非对象一律 null（模型常给字符串、数组、null） */
  for (const bad of [null, undefined, '', 'vibe', 42, [], [1, 2]]) {
    assert.equal(parse(bad), null, `${JSON.stringify(bad)} 不该被当成群印象`);
  }
  /** 全空 / 只有空白 / 只有不认识的键 → null（不建行、不覆盖） */
  assert.equal(parse({}), null);
  assert.equal(parse({ vibe: '', topics: '   ', impression: '' }), null);
  assert.equal(parse({ name: '群名', memberCount: 9 }), null, '只认 vibe/topics/impression');

  /** 只保留非空字段，其余键丢掉；前后空白去掉 */
  assert.deepEqual(parse({ vibe: ' 热闹 ', topics: '', impression: '友善', extra: 'x' }),
    { vibe: '热闹', impression: '友善' });

  /** 默认截 120；显式 max 生效；中文按字符算，不按字节 */
  const long = '气'.repeat(200);
  assert.equal(parse({ vibe: long }).vibe.length, 120);
  assert.equal(parse({ vibe: long }, { max: 60 }).vibe.length, 60);
  assert.equal(parse({ vibe: long }, { max: 0 }).vibe.length, 120, '非法 max 回落 120，不截成空串');
});

/* ---------------- T4：私聊/频道不生成 ---------------- */

test('T4：私聊 / 频道不写群印象；同样的输出放到群里才写（对照组）', async (t) => {
  const plan = { summary: '聊了球赛', chat: { vibe: '热闹', topics: '球赛', impression: '爱聊体育' } };

  /** 私聊（c2c）：模型就算给了 chat 也不许建行 */
  const priv = scene({ chatId: 'u1', kind: 'c2c', plan });
  t.after(priv.done);
  const r1 = await priv.run();
  assert.equal(r1.ok, true, r1.reason);
  assert.equal(priv.seen.length, 0, '私聊不该调 onChatProfile');
  assert.equal(priv.saved().length, 0, '私聊不该在 chat-profiles.json 里建行');
  assert.equal(r1.chatProfiles, 0);

  /** 频道（guild）同理 */
  const ch = scene({ chatId: 'c1', kind: 'guild', plan });
  t.after(ch.done);
  await ch.run();
  assert.equal(ch.seen.length, 0, '频道也不写');
  assert.equal(ch.saved().length, 0);

  /**
   * 对照组：同样的 plan 换成群就必须写。
   * 没有这一组的话，基线（回调从不被调）也会"通过"，用例等于没有鉴别力。
   */
  const grp = scene({ chatId: 'g1', kind: 'group', plan });
  t.after(grp.done);
  await grp.run();
  assert.equal(grp.seen.length, 1, '群聊要调一次');
  assert.equal(grp.saved().length, 1, '群聊要真的建行');
});

/* ---------------- T5：群聊 + 非空 chat 真落盘 ---------------- */

test('T5：群聊整理顺带写进 chat-profiles.json，且不额外调模型', async (t) => {
  const s = scene({
    plan: {
      summary: '群里在聊世界杯预选赛',
      chat: { vibe: ' 热闹 ', topics: '世界杯预选赛', impression: '爱聊体育' },
    },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.ok, true, r.reason);

  const rows = s.saved();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].chatId, 'g1');
  assert.equal(rows[0].vibe, '热闹', '前后空白要去掉');
  assert.equal(rows[0].topics, '世界杯预选赛');
  assert.equal(rows[0].impression, '爱聊体育');
  assert.ok(rows[0].at > 0, '要记更新时间（面板按它排序）');
  assert.equal(r.chatProfiles, 1, '统计里要算一次');

  /** ⑥.5：零额外模型调用——整个过程只该有本来就有的那一次整理调用 */
  assert.equal(s.calls(), 1, `只该调一次模型（实际 ${s.calls()}）`);
  assert.ok(s.prompts[0].includes('"chat":{"vibe"'), '同一次调用的 prompt 里带着契约');
});

/* ---------------- T6：部分字段为空 → 只覆盖非空字段 ---------------- */

test('T6：模型只给一个字段时，只覆盖那一栏，其余旧值保留', async (t) => {
  const s = scene({
    seed: [{ chatId: 'g1', vibe: '旧气氛', topics: '旧话题', impression: '旧印象', at: 1 }],
    plan: { chat: { topics: '新话题', vibe: '' } },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.ok, true, r.reason);

  const row = s.saved().find((x) => x.chatId === 'g1');
  assert.equal(row.topics, '新话题', '给了的要更新');
  assert.equal(row.vibe, '旧气氛', '空串不许把旧值抹掉');
  assert.equal(row.impression, '旧印象', '没给的字段保持不动');
});

/* ---------------- T7：回调抛错不弄挂整理 ---------------- */

test('T7：群印象回调抛错只记日志，整理主流程照常成功', async (t) => {
  let tried = 0;
  const s = scene({
    plan: { summary: '聊了球赛', chat: { vibe: '热闹' } },
    sink: () => { tried += 1; throw new Error('盘满了'); },
  });
  t.after(s.done);
  const r = await s.run();

  assert.equal(tried, 1, '回调要真的被调到（否则这条在基线也是绿的，证明不了容错）');
  assert.equal(r.ok, true, '回调炸了不许把整理弄成失败');
  assert.equal(r.errors.length, 0, '不算整理本身的错误');
  assert.equal(r.digests, 1, '摘要行照写，这天不会因为群印象失败而重跑');
  assert.equal(r.chatProfiles, 0, '没写成就别记账');
});

/* ---------------- 额外：开关关 / 模型没给 chat ---------------- */

test('开关关着：prompt 不提 chat，回调不被调（默认用户零变化）', async (t) => {
  const s = scene({
    enabled: false,
    plan: { summary: '聊了球赛', chat: { vibe: '热闹', topics: '球赛' } },
  });
  t.after(s.done);
  const r = await s.run();
  assert.equal(s.seen.length, 0, '关着时不许写');
  assert.equal(s.saved().length, 0);
  assert.equal(r.chatProfiles, 0);
  assert.ok(!s.prompts[0].includes('"chat":{"vibe"'), '关着时 prompt 里不该有契约');
  assert.equal(s.calls(), 1, '开关关着不影响整理本身的调用次数');
});

test('模型没给 chat / 给了全空：不建行、不覆盖、不额外调用', async (t) => {
  const s1 = scene({ seed: [{ chatId: 'g1', vibe: '旧气氛', at: 1 }], plan: { summary: '聊了球赛' } });
  t.after(s1.done);
  await s1.run();
  assert.equal(s1.seen.length, 0, '没有 chat 键就不该调回调');
  assert.equal(s1.saved()[0].vibe, '旧气氛', '旧值一个字都不许动');
  assert.equal(s1.calls(), 1);

  const s2 = scene({ plan: { chat: { vibe: '', topics: '  ', impression: '' } } });
  t.after(s2.done);
  await s2.run();
  assert.equal(s2.seen.length, 0, '全空等于没给');
  assert.equal(s2.saved().length, 0, '全空不许建一个空壳行');
});

test('dry-run 只算不写：群印象也不落盘', async (t) => {
  const s = scene({ dry: true, plan: { chat: { vibe: '热闹' } } });
  t.after(s.done);
  const r = await s.run();
  assert.equal(r.dry, true);
  assert.equal(s.seen.length, 0, 'dry 不许写盘');
  assert.equal(s.saved().length, 0);
});
