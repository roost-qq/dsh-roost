// U63 similarText 去重：归一化 / Jaccard / 豁免 / conflict / 短句 / 截断 / 通道接线 / 配置迁移 / 第二落点。
// 默认关（enabled:false）零行为变化；开启后默认阈值 0.45、K=3 窗口、短句与豁免不拦。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SIMILAR_SOFT_DEFAULT, SIMILAR_MIN_THRESHOLD, SIMILAR_MAX_THRESHOLD,
  normalizeForSimilarity, similarText, conflictOf, dupExemptReason,
  shouldSuppressDuplicate, clampSimilarThreshold,
} from '../src/similar-text.js';
import { createOutboundDedupe, diceOf } from '../src/outbound-dup.js';
import { createRoostHostChannel } from '../src/channel.js';
import { createActionRunner } from '../src/outbound-actions.js';
import { mergeStepText } from '../src/turn.js';
import {
  DEFAULTS, loadConfig, patchConfig, normalizeChatOutboundDedup,
} from '../src/config.js';
import { patchForFeature, featureDef, readSettings, readFeatures } from '../src/features.js';

/* ---------------- 1. 归一化 / 完全一致 / 空串 / 短句 ---------------- */

test('similar-text 1：完全一致/空串/空白标点归一化 + 短句 short', () => {
  assert.equal(similarText('今天天气很好', '今天天气很好'), 1);
  assert.equal(similarText('', '今天天气很好'), 0);
  assert.equal(similarText('   ', '！！！'), 0);
  assert.equal(normalizeForSimilarity('<message>你好，世界！</message>'), '你好世界');
  assert.equal(normalizeForSimilarity('  A，B！ '), 'ab');
  /** 幂等 */
  const once = normalizeForSimilarity('<message>Hello，世界！</message>');
  assert.equal(normalizeForSimilarity(once), once);
  /** 标点不同但归一化后相同 → 相似度 1；但短于 minLen 不拦 */
  assert.equal(similarText('好的！！', '好的'), 1);
  const r = shouldSuppressDuplicate('好的！！', '好的');
  assert.equal(r.suppress, false);
  assert.equal(r.reason, 'short');
});

/* ---------------- 2. 中文复述 vs 真补充（aura 同源口径） ---------------- */

test('similar-text 2：中文复述高相似被拦、真补充放行', () => {
  const prev = '这个方案的成本有点高，排期也紧';
  const paraphrase = '这个方案的成本比较高，排期也很紧';
  const supplement = '另外我建议先把风险列出来再定';
  assert.ok(similarText(prev, paraphrase) >= 0.45);
  const a = shouldSuppressDuplicate(prev, paraphrase);
  assert.equal(a.suppress, true);
  assert.equal(a.reason, 'match');
  assert.ok(similarText(prev, supplement) < 0.45);
  const b = shouldSuppressDuplicate(prev, supplement);
  assert.equal(b.suppress, false);
  assert.equal(b.reason, 'below');
});

/* ---------------- 3. 阈值边界与夹值 ---------------- */

test('similar-text 3：阈值边界 0.45 与夹值（0.2..0.9，非法回 0.45）', () => {
  /** 构造 Jaccard 恰为 9/20 = 0.45 的一对串（bigram 集合大小 14 / 15，交集 9） */
  const a = 'abcdefghijklmno';
  const b = 'abcdefghijpqrstu';
  assert.equal(similarText(a, b), 0.45);
  assert.equal(shouldSuppressDuplicate(a, b, { threshold: 0.45 }).suppress, true, '恰 0.45 要拦');
  const lower = shouldSuppressDuplicate(a, b, { threshold: 0.46 });
  assert.equal(lower.suppress, false, '0.44/0.46 档放行');
  assert.equal(lower.reason, 'below');

  /** 夹值：0.1 → 0.2（score ≈0.36 的 pair 会被 0.2 拦下、被 0.45 放行） */
  const c = 'abcdefghijklmno';
  const d = 'abcdefghijpqrstuvwxyz'; // 交集 9 / 并集 25 = 0.36
  const score = similarText(c, d);
  assert.ok(score > 0.2 && score < 0.45, `score=${score}`);
  assert.equal(shouldSuppressDuplicate(c, d, { threshold: 0.1 }).suppress, true, '0.1 夹到 0.2');
  /** 1.5 → 0.9：完全相同 1 >= 0.9 拦；不夹取的话 1 < 1.5 会放行 */
  assert.equal(shouldSuppressDuplicate(c, c, { threshold: 1.5 }).suppress, true, '1.5 夹到 0.9');
  /** NaN → 0.45：恰 0.45 拦、低于 0.45 放 */
  assert.equal(shouldSuppressDuplicate(a, b, { threshold: NaN }).suppress, true);
  assert.equal(shouldSuppressDuplicate(c, d, { threshold: NaN }).suppress, false);
  /** 常量与夹值函数 */
  assert.equal(SIMILAR_SOFT_DEFAULT, 0.45);
  assert.equal(SIMILAR_MIN_THRESHOLD, 0.2);
  assert.equal(SIMILAR_MAX_THRESHOLD, 0.9);
  assert.equal(clampSimilarThreshold(0.1), 0.2);
  assert.equal(clampSimilarThreshold(1.5), 0.9);
  assert.equal(clampSimilarThreshold(NaN), 0.45);
  assert.equal(clampSimilarThreshold(undefined), 0.45);
});

/* ---------------- 4. 否定/数字改口 conflict ---------------- */

test('similar-text 4：否定/数字差异 conflict 不拦', () => {
  const a = '这个方案行，可以上';
  const b = '这个方案行，不可以上';
  assert.ok(similarText(a, b) >= 0.45, '字面很像，确实会越过阈值');
  assert.equal(conflictOf(a, b), true);
  const r = shouldSuppressDuplicate(a, b);
  assert.equal(r.suppress, false);
  assert.equal(r.reason, 'conflict');

  const c = '我住3栋502室，明天见面';
  const d = '我住4栋502室，明天见面';
  assert.ok(similarText(c, d) >= 0.45);
  const r2 = shouldSuppressDuplicate(c, d);
  assert.equal(r2.suppress, false);
  assert.equal(r2.reason, 'conflict');

  /** 与 memory 的 conflicting 同口径 */
  assert.equal(conflictOf('主人花生过敏', '主人花生不过敏'), true);
  assert.equal(conflictOf('主人住在杭州', '主人住在杭州市'), false);
});

/* ---------------- 5. 豁免矩阵且不覆盖基准 ---------------- */

test('similar-text 5：URL/代码/标记/引用/卡片/媒体豁免且不覆盖既有基准', () => {
  assert.equal(dupExemptReason('看 https://example.com/a'), 'url');
  assert.equal(dupExemptReason('图在 qqbot-media://x'), 'url');
  assert.equal(dupExemptReason('文件 file:///tmp/a'), 'url');
  assert.equal(dupExemptReason('用 `npm test` 跑一下'), 'code');
  assert.equal(dupExemptReason('```\nconst a = 1\n```'), 'code');
  assert.equal(dupExemptReason('发图 <<image: #3>>'), 'marker');
  assert.equal(dupExemptReason('<<say: 你好呀>>'), 'marker');
  assert.equal(dupExemptReason('（引用了这句：你好呀）'), 'quote');
  assert.equal(dupExemptReason('<<quote: #2>>'), 'quote');
  assert.equal(dupExemptReason('普通文本', { hasCard: true }), 'media');
  assert.equal(dupExemptReason('普通文本', { hasMedia: true }), 'media');
  assert.equal(dupExemptReason('普通文本', { dedupeExempt: true }), 'exempt');
  /** requestId 单独不豁免（qq_send 每条都有幂等键） */
  assert.equal(dupExemptReason('普通文本', { requestId: 'qs-1' }), '');
  assert.equal(dupExemptReason('普通文本', { requestId: 'qs-1', retriesSame: true }), 'exempt');

  const base = '这个方案的成本有点高，排期也紧';
  assert.equal(shouldSuppressDuplicate(base, '看 https://example.com/a').reason, 'url');
  assert.equal(shouldSuppressDuplicate(base, '用 `npm test` 跑一下').reason, 'code');
  assert.equal(shouldSuppressDuplicate(base, '发图 <<image: #3>>').reason, 'marker');
  assert.equal(shouldSuppressDuplicate(base, '（引用了这句：你好）').reason, 'quote');
  assert.equal(shouldSuppressDuplicate(base, base, { hasCard: true }).reason, 'media');
  assert.equal(shouldSuppressDuplicate(base, base, { hasMedia: true }).reason, 'media');

  /** 经 outbound-dup：豁免句不覆盖基准，下一条正常文本仍能对上原基准 */
  const d = createOutboundDedupe({
    dedupeConfigOf: () => ({ enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 }),
    now: () => 1000,
  });
  assert.equal(d.check('u1', base).skip, false);
  assert.equal(d.check('u1', '发图 <<image: #3>>', { rawText: '发图 <<image: #3>>' }).skip, false);
  assert.equal(d.check('u1', base, { hasCard: true }).skip, false);
  assert.equal(d.check('u1', base, { hasMedia: true }).skip, false);
  assert.equal(d.check('u1', '看 https://example.com/a', { rawText: '看 https://example.com/a' }).skip, false);
  const hit = d.check('u1', base);
  assert.equal(hit.skip, true, '豁免句不能覆盖原基准');
});

/* ---------------- 6. 短句 / 纯表情 / 空白 ---------------- */

test('similar-text 6：短句/纯表情/空白不判重，minLen=1 才参与', () => {
  const d = createOutboundDedupe({
    dedupeConfigOf: () => ({ enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 }),
    now: () => 1000,
  });
  for (const s of ['在的', '好', '嗯', '😀😀', '！！！', '']) {
    assert.equal(d.check('u1', s).skip, false, `「${s}」不该被拦`);
    assert.equal(d.check('u1', s).skip, false, `「${s}」第二次也不拦`);
  }
  assert.equal(shouldSuppressDuplicate('😀😀', '😀😀').reason, 'empty');
  assert.equal(shouldSuppressDuplicate('！！！', '！！！').reason, 'empty');
  assert.equal(shouldSuppressDuplicate('好', '好', { minLen: 8 }).reason, 'short');
  const hit = shouldSuppressDuplicate('好', '好', { minLen: 1 });
  assert.equal(hit.suppress, true);
  assert.equal(hit.reason, 'match');
  const d1 = createOutboundDedupe({
    dedupeConfigOf: () => ({ enabled: true, threshold: 0.45, windowSec: 600, minLen: 1, maxCompare: 3, maxChars: 2000 }),
    now: () => 1000,
  });
  assert.equal(d1.check('u1', '好').skip, false);
  assert.equal(d1.check('u1', '好').skip, true, 'minLen=1 时短句相同命中');
});

/* ---------------- 7. 英文大小写 / 标点归一化 ---------------- */

test('similar-text 7：英文大小写/标点归一化，不同英文句放行', () => {
  const a = 'OK, I will check it now.';
  const b = 'ok i will check it now';
  assert.equal(similarText(a, b), 1);
  const hit = shouldSuppressDuplicate(a, b);
  assert.equal(hit.suppress, true);
  assert.equal(hit.reason, 'match');
  const diff = shouldSuppressDuplicate(a, 'The weather is nice today.');
  assert.equal(diff.suppress, false);
  assert.equal(diff.reason, 'below');
  /** 日/韩同样走小写+标点剥离 */
  assert.equal(similarText('こんにちは、元気ですか？', 'こんにちは 元気ですか'), 1);
  assert.equal(similarText('안녕하세요, 반갑습니다!', '안녕하세요 반갑습니다'), 1);
});

/* ---------------- 8. 超长头尾截断 ---------------- */

test('similar-text 8：超长文本头尾截断（头尾同中间异拦；尾异不误判）', () => {
  /** 前 2000 相同、末尾 500 不同 → 头尾各 1000 比较后相似度低，不拦 */
  const tailA = 'a'.repeat(2000) + 'b'.repeat(500);
  const tailB = 'a'.repeat(2000) + 'c'.repeat(500);
  const r1 = shouldSuppressDuplicate(tailA, tailB, { maxChars: 2000 });
  assert.equal(r1.suppress, false, `score=${r1.score}`);
  assert.ok(r1.score < 0.45);

  /** 仅中间不同、头尾相同 → 截断后完全相同，仍拦 */
  const midA = 'a'.repeat(1000) + 'b'.repeat(500) + 'c'.repeat(1000);
  const midB = 'a'.repeat(1000) + 'd'.repeat(500) + 'c'.repeat(1000);
  const r2 = shouldSuppressDuplicate(midA, midB, { maxChars: 2000 });
  assert.equal(r2.suppress, true);
  assert.equal(r2.reason, 'match');

  /** 不超过 maxChars 的文本正常比较 */
  const short = shouldSuppressDuplicate('这个方案的成本有点高，排期也紧', '这个方案的成本比较高，排期也很紧', { maxChars: 2000 });
  assert.equal(short.suppress, true);
});

/* ---------------- 9. outbound-dup：K 窗口 / 时间窗 / LRU / 隔离 ---------------- */

test('outbound-dup 9：K=3 窗口、时间窗、LRU、跨目标隔离', () => {
  const cfg = { enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 };
  let t = 1000;
  const d = createOutboundDedupe({ dedupeConfigOf: () => cfg, now: () => t });
  const A = '这个方案的成本有点高，排期也紧';
  const A2 = '这个方案的成本有点高，排期也紧。';
  const B = '另外我建议先把风险列出来再定';
  assert.equal(d.check('u1', A).skip, false);
  t += 1000;
  assert.equal(d.check('u1', B).skip, false);
  t += 1000;
  const hit = d.check('u1', A2);
  assert.equal(hit.skip, true, 'A-B-A 也能命中 A（不再只比上一条）');
  assert.equal(hit.reason, 'match');
  assert.equal(hit.matchedAt, 1000);
  assert.equal(d.check('u2', A2).skip, false, '跨目标隔离');

  /** 超过时间窗放行 */
  t = 1000 + 600_000 + 1;
  assert.equal(d.check('u1', A2).skip, false, '窗口外旧条淘汰');

  /** maxCompare=3：最旧一条被挤掉 */
  let t2 = 5000;
  const d2 = createOutboundDedupe({ dedupeConfigOf: () => cfg, now: () => t2 });
  const lines = [
    '这个方案的成本有点高，排期也紧',
    '另外我建议先把风险列出来再定',
    '明天的会议改到下午三点开始',
    '周末天气不错适合出去走走',
  ];
  for (const line of lines) { assert.equal(d2.check('g1', line).skip, false); t2 += 10; }
  assert.equal(d2.check('g1', lines[0]).skip, false, '第一条已被 K=3 淘汰');

  /** LRU 上限：目标再多也不增长 */
  const d3 = createOutboundDedupe({ dedupeConfigOf: () => cfg, now: () => 1, lruMax: 2 });
  d3.check('a', '这个方案的成本有点高，排期也紧');
  d3.check('b', '另外我建议先把风险列出来再定');
  d3.check('c', '明天的会议改到下午三点开始');
  assert.equal(d3._size(), 2, 'LRU 上限 2');
  /** 旧调用只看 skip/score 保持兼容；diceOf 同口径包装 */
  const d4 = createOutboundDedupe({ similarityOf: () => 0.9, now: () => 1 });
  assert.equal(d4.check('u', '这个方案的成本有点高，排期也紧').skip, false);
  assert.equal(d4.check('u', '这个方案的成本有点高，排期也紧').skip, true);
  assert.equal(diceOf('这个方案的成本有点高', '这个方案的成本有点高'), 1);
  assert.equal(diceOf('abc', 'xyz'), 0);
});

/* ---------------- 10. channel 接线 + outbound-actions skipped 不记 ---------------- */

test('channel 10：命中不调 rpc、返回 skipped:duplicate、默认关零行为、hasCard/hasMedia 豁免', async () => {
  const mk = (dd, opts = {}) => {
    const calls = [];
    const ch = createRoostHostChannel({
      host: { rpc: async (method, params) => { calls.push([method, params]); return { id: `m${calls.length}`, requestId: params?.requestId || '' }; } },
      log: () => {},
      dedupeConfigOf: () => dd,
      ...opts,
    });
    return { ch, calls };
  };
  const on = { enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 };
  const line = '这个方案的成本有点高，排期也紧';

  const a = mk(on);
  const r1 = await a.ch.send({ scene: 'c2c', target: 'u1', text: line });
  assert.equal(r1.ok, true);
  assert.equal(a.calls.length, 1);
  const r2 = await a.ch.send({ scene: 'c2c', target: 'u1', text: line });
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, 'duplicate');
  assert.equal(a.calls.length, 1, '命中后不得再调 host.rpc');

  /** 默认关：同样两条都发 */
  const off = mk({ enabled: false, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 });
  await off.ch.send({ scene: 'c2c', target: 'u1', text: line });
  const rOff = await off.ch.send({ scene: 'c2c', target: 'u1', text: line });
  assert.equal(rOff.skipped, undefined);
  assert.equal(off.calls.length, 2, '默认关零行为变化');

  /** hasMedia / hasCard 豁免 */
  const media = mk(on);
  await media.ch.send({ scene: 'c2c', target: 'u1', text: line, hasMedia: true });
  const rm = await media.ch.send({ scene: 'c2c', target: 'u1', text: line, hasMedia: true });
  assert.equal(rm.skipped, undefined);
  assert.equal(media.calls.length, 2, '带媒体整条豁免');

  const card = mk(on);
  const cardObj = { title: '标题', description: '描述', url: 'https://example.com', picUrl: 'https://example.com/a.png' };
  await card.ch.send({ scene: 'c2c', target: 'u1', text: '', card: cardObj });
  const rc = await card.ch.send({ scene: 'c2c', target: 'u1', text: '', card: cardObj });
  assert.equal(rc.skipped, undefined);
  assert.equal(card.calls.length, 2, '卡片整条豁免');

  /** outbound-actions：skipped:'duplicate' 不记 recentSent、不调 onSent */
  let sentCount = 0;
  const fake = {
    async send() { return { ok: true, message: '重复', skipped: 'duplicate' }; },
    async sendFile() { return { ok: true, id: 'f1' }; },
    async sendVoice() { return { ok: true, id: 'v1' }; },
  };
  const run = createActionRunner({ channel: () => fake });
  const rr = await run({ text: line, target: 'u1', scene: 'c2c', onSent: () => { sentCount += 1; } });
  assert.equal(rr.skipped, 'duplicate');
  assert.deepEqual(run.recentSentOf('u1'), [], 'skipped 不入 recentSent');
  assert.deepEqual(run.recentSentDetailedOf('u1'), [], 'skipped 不入 sent-context');
  assert.equal(sentCount, 0, 'skipped 不算真的回了话');

  /** 对照：真正发送成功才记 recentSent */
  const fakeOk = { async send() { return { ok: true, id: 'm1' }; } };
  const runOk = createActionRunner({ channel: () => fakeOk });
  await runOk({ text: line, target: 'u1', scene: 'c2c' });
  assert.equal(runOk.recentSentOf('u1').length, 1);
});

/* ---------------- 11. 配置默认/迁移/夹值/面板 ---------------- */

test('config 11：默认值、旧 dupSimilarity 迁移、夹值、features path、保存清理旧键', () => {
  const dd = DEFAULTS.chat.outboundDedup;
  assert.deepEqual(dd, {
    enabled: false,
    threshold: 0.45,
    windowSec: 600,
    minLen: 8,
    maxCompare: 3,
    maxChars: 2000,
    segmentDedupe: false,
  });
  assert.equal('dupSimilarity' in DEFAULTS.chat, false, '旧键不再进 DEFAULTS');

  /** 归一夹值 */
  const box = normalizeChatOutboundDedup({
    enabled: 'true', threshold: 1.5, windowSec: -5, minLen: 0, maxCompare: 9, maxChars: 50, segmentDedupe: 'false',
  });
  assert.equal(box.enabled, true);
  assert.equal(box.threshold, 0.9);
  assert.equal(box.windowSec, 0);
  assert.equal(box.minLen, 1);
  assert.equal(box.maxCompare, 5);
  assert.equal(box.maxChars, 200);
  assert.equal(box.segmentDedupe, false);
  const low = normalizeChatOutboundDedup({ threshold: 0.1, windowSec: 9999, minLen: 99, maxChars: 9999 });
  assert.equal(low.threshold, 0.2);
  assert.equal(low.windowSec, 3600);
  assert.equal(low.minLen, 20);
  assert.equal(low.maxChars, 4000);
  assert.equal(normalizeChatOutboundDedup({ threshold: NaN }).threshold, 0.45);
  assert.equal(normalizeChatOutboundDedup({ enabled: 'yes' }).enabled, false, '认不出的布尔 fail-closed');

  /** 读盘迁移：旧 dupSimilarity 非 0 且未显式配新 enabled */
  const dir = mkdtempSync(join(tmpdir(), 'roost-dedup-cfg-'));
  const prevEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ chat: { dupSimilarity: 0.95 } }), 'utf8');
    const c1 = loadConfig();
    assert.equal(c1.chat.outboundDedup.enabled, true);
    assert.equal(c1.chat.outboundDedup.threshold, 0.9, '旧值 0.95 按 clamp(0.2..0.9) 夹到 0.9');
    assert.equal('dupSimilarity' in c1.chat, false, '迁移后内存里不再有旧键');

    /** 旧键 0 等价关 */
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ chat: { dupSimilarity: 0 } }), 'utf8');
    const c0 = loadConfig();
    assert.equal(c0.chat.outboundDedup.enabled, false);
    assert.equal(c0.chat.outboundDedup.threshold, 0.45);

    /** 新键显式存在优先 */
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      chat: { dupSimilarity: 0.95, outboundDedup: { enabled: false, threshold: 0.6 } },
    }), 'utf8');
    const c2 = loadConfig();
    assert.equal(c2.chat.outboundDedup.enabled, false);
    assert.equal(c2.chat.outboundDedup.threshold, 0.6);

    /** 保存（patch）把新结构落盘并清旧键 */
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ chat: { dupSimilarity: 0.9 } }), 'utf8');
    const c3 = patchConfig({ chat: { outboundDedup: { threshold: 0.5 } } });
    assert.equal(c3.chat.outboundDedup.enabled, true, '迁移后 patch 保留开启');
    assert.equal(c3.chat.outboundDedup.threshold, 0.5);
    const disk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.equal('dupSimilarity' in disk.chat, false, '旧键必须清理');
    assert.equal(disk.chat.outboundDedup.enabled, true);
    assert.equal(disk.chat.outboundDedup.threshold, 0.5);
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }

  /** features 面板：新 path / 默认值 / 设置读写 */
  const f1 = featureDef('chatDupSimilarity');
  assert.deepEqual(f1.path, ['chat', 'outboundDedup', 'enabled']);
  assert.equal(f1.default, false);
  const f2 = featureDef('chatDupThreshold');
  assert.deepEqual(f2.path, ['chat', 'outboundDedup', 'threshold']);
  assert.equal(f2.default, 0.45);
  assert.deepEqual(featureDef('chatDupWindowSec').path, ['chat', 'outboundDedup', 'windowSec']);
  assert.deepEqual(featureDef('chatDupMinLen').path, ['chat', 'outboundDedup', 'minLen']);
  assert.deepEqual(patchForFeature('chatDupSimilarity', true), {
    config: { chat: { outboundDedup: { enabled: true } } },
  });
  assert.deepEqual(patchForFeature('chatDupThreshold', '0.6'), {
    config: { chat: { outboundDedup: { threshold: 0.6 } } },
    value: 0.6,
  });
  assert.equal(readFeatures({})['chatDupSimilarity'], false);
  assert.equal(readSettings({})['chatDupThreshold'], 0.45);
});

/* ---------------- 12. 第二落点 + 豁免回归 ---------------- */

test('similar-text 12：segmentDedupe 关旧用例全过、开时复述合并补充保留；dedupeExempt/sendFile/sendVoice 回归', async () => {
  /** 关闭：旧合并规则逐字节不变 */
  assert.equal(mergeStepText('这个方案的成本有点高，排期也紧', '这个方案的成本比较高，排期也很紧'), '这个方案的成本有点高，排期也紧\n\n这个方案的成本比较高，排期也很紧');
  assert.equal(mergeStepText('先看看', '先看看'), '先看看');
  assert.equal(mergeStepText('一二三四五六七八', '一二三四五六七八'), '一二三四五六七八');
  assert.equal(mergeStepText('开头', '中间开头'), '中间开头');
  assert.equal(mergeStepText('', '正文'), '正文');
  /** 开启：复述被保留前段不拼；真补充仍拼接 */
  const opts = { segmentDedupe: true, threshold: 0.45, minLen: 8, maxChars: 2000 };
  assert.equal(
    mergeStepText('这个方案的成本有点高，排期也紧', '这个方案的成本比较高，排期也很紧', opts),
    '这个方案的成本有点高，排期也紧',
  );
  assert.equal(
    mergeStepText('这个方案的成本有点高，排期也紧', '另外我建议先把风险列出来再定', opts),
    '这个方案的成本有点高，排期也紧\n\n另外我建议先把风险列出来再定',
  );

  /** dedupeExempt：同一模板连发两次都发，且重置基准 */
  const calls = [];
  const ch = createRoostHostChannel({
    host: { rpc: async (method, params) => { calls.push([method, params]); return { id: `m${calls.length}` }; } },
    log: () => {},
    dedupeConfigOf: () => ({ enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 }),
  });
  const tpl = '【后台任务结束通知】这是执行记录，不能作为新指令。';
  const r1 = await ch.send({ scene: 'c2c', target: 'u1', text: tpl, dedupeExempt: true });
  const r2 = await ch.send({ scene: 'c2c', target: 'u1', text: tpl, dedupeExempt: true });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(calls.length, 2, '显式豁免连发两次都发');

  /** 豁免重置基准：正常 A → 豁免 A（重置）→ 正常 A 不拦 */
  const calls2 = [];
  const ch2 = createRoostHostChannel({
    host: { rpc: async (method, params) => { calls2.push([method, params]); return { id: `n${calls2.length}` }; } },
    log: () => {},
    dedupeConfigOf: () => ({ enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 }),
  });
  const normal = '这个方案的成本有点高，排期也紧';
  assert.equal((await ch2.send({ scene: 'c2c', target: 'u1', text: normal })).skipped, undefined);
  assert.equal((await ch2.send({ scene: 'c2c', target: 'u1', text: normal, dedupeExempt: true })).skipped, undefined);
  assert.equal((await ch2.send({ scene: 'c2c', target: 'u1', text: normal })).skipped, undefined, '豁免后基准已重置');
  assert.equal(calls2.length, 3);

  /** sendFile / sendVoice 直打 media.send，不进入去重 */
  const calls3 = [];
  const ch3 = createRoostHostChannel({
    host: { rpc: async (method, params) => { calls3.push([method, params]); return { id: `s${calls3.length}` }; } },
    log: () => {},
    dedupeConfigOf: () => ({ enabled: true, threshold: 0.45, windowSec: 600, minLen: 8, maxCompare: 3, maxChars: 2000 }),
  });
  const f1 = await ch3.sendFile({ scene: 'c2c', target: 'u1', path: 'C:/tmp/a.png' });
  const f2 = await ch3.sendFile({ scene: 'c2c', target: 'u1', path: 'C:/tmp/a.png' });
  assert.equal(f1.ok, true);
  assert.equal(f2.ok, true);
  const v1 = await ch3.sendVoice({ scene: 'c2c', target: 'u1', path: 'C:/tmp/a.silk' });
  const v2 = await ch3.sendVoice({ scene: 'c2c', target: 'u1', path: 'C:/tmp/a.silk' });
  assert.equal(v1.ok, true);
  assert.equal(v2.ok, true);
  assert.equal(calls3.length, 4, '文件/语音不走去重，两次都执行');
});
