// 014：brokerReview（aurabot 口径代发决断）契约单测 + 审核移除配置/配额/功能契约。
//
// 全部注入假 `runTurn` / 假上下文提供器，不调真实模型、不起宿主、不写 review-log.json。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createBrokerReview, shouldBrokerReview, parseBrokerVerdict,
  buildBrokerPrompt, clipBrokerText,
  BROKER_KEEP, BROKER_SILENCE, BROKER_MAX_INPUT, BROKER_TIMEOUT_MS,
} from '../src/broker-review.js';
import { DEFAULTS, loadConfig } from '../src/config.js';
import { FEATURES, FEATURE_HOME, visibleFeatures } from '../src/features.js';
import { QUOTA_DEFAULTS, QUOTA_WIRED, QUOTA_LABELS, QUOTA_SUGGEST } from '../src/quota.js';

const OWNER = 'owner-openid-001';

/* ---------------- 1. 门控 ---------------- */

test('BR-01 门控纯函数：仅 c2c + target===ownerId 触发，其余一律不触发', () => {
  assert.equal(shouldBrokerReview({ scene: 'c2c', target: OWNER, ownerId: OWNER }), true);
  assert.equal(shouldBrokerReview({ scene: 'group', target: OWNER, ownerId: OWNER }), false);
  assert.equal(shouldBrokerReview({ scene: 'guild', target: OWNER, ownerId: OWNER }), false);
  assert.equal(shouldBrokerReview({ scene: 'c2c', target: 'other-user', ownerId: OWNER }), false);
  assert.equal(shouldBrokerReview({ scene: 'c2c', target: OWNER, ownerId: '' }), false);
  assert.equal(shouldBrokerReview({ scene: 'c2c', target: '', ownerId: '' }), false);
  assert.equal(shouldBrokerReview(), false);
});

test('BR-02 brokerReview 内部同样守目标/场景/开关：非主人、群、extensions 关时不调模型直发', async () => {
  let calls = 0;
  const runTurn = async () => { calls += 1; return '/'; };
  const b = createBrokerReview({ runTurn, ownerIdOf: () => OWNER, enabledOf: () => true });
  for (const arg of [
    { text: 'hi', scene: 'group', target: OWNER },
    { text: 'hi', scene: 'c2c', target: 'u-other' },
  ]) {
    const r = await b.brokerReview(arg);
    assert.deepEqual(r, { ok: true, send: true, text: 'hi', reviewed: false });
  }
  assert.equal(calls, 0);

  const disabled = createBrokerReview({ runTurn, enabledOf: () => false });
  const r = await disabled.brokerReview({ text: '开关关时直接发', scene: 'c2c', target: OWNER, ownerId: OWNER });
  assert.deepEqual(r, { ok: true, send: true, text: '开关关时直接发', reviewed: false });
  assert.equal(calls, 0);
});

/* ---------------- 2. 输入截断与上下文要素 ---------------- */

test('BR-03 原文 800 字截断：prompt 含前 800 字、不含第 801 字，人格截 5000 字', async () => {
  const text = '甲'.repeat(800) + 'TAIL801' + '丙'.repeat(400);
  let prompt = '';
  const b = createBrokerReview({
    ownerIdOf: () => OWNER,
    personaTextOf: () => 'p'.repeat(5000) + 'PTAIL5001',
    runTurn: async (p) => { prompt = p; return BROKER_KEEP; },
  });
  const r = await b.brokerReview({ text, scene: 'c2c', target: OWNER });
  assert.equal(r.send, true);
  assert.equal(r.text, text, '返回 text 仍是未截断的完整原文');
  assert.ok(prompt.includes('甲'.repeat(800) + '\n'));
  assert.equal(prompt.includes('TAIL801'), false, '第 801 字不得进 prompt');
  assert.ok(prompt.includes('p'.repeat(5000)));
  assert.equal(prompt.includes('PTAIL5001'), false, '人格第 5001 字不进 prompt');
  assert.equal(clipBrokerText(text, BROKER_MAX_INPUT).length, 800);
});

test('BR-04 上下文五要素齐全时全部进 prompt：人格/心情/主人档案/记忆 8×90/最近聊天 20 与重复提示', async () => {
  const memItems = Array.from({ length: 12 }, (_, i) => ({ text: `记忆${i}-` + '长'.repeat(120), at: Date.now() - 3600_000 }));
  const recent = Array.from({ length: 25 }, (_, i) => ({
    role: i === 21 || i % 5 === 0 ? 'bot' : 'user',
    text: i === 21 ? '周末一起去爬山看日出吧' : `最近消息第${i}条`,
    at: 1000 + i * 100, // 时间戳递增
  }));
  recent.sort((a, b) => b.at - a.at); // 模拟 journal.listChat 的 DESC 返回（内部按 at 排正）
  let prompt = '';
  const b = createBrokerReview({
    ownerIdOf: () => OWNER,
    ownerNameOf: () => '阿宝',
    personaTextOf: () => 'PERSONA-MARKER 温柔理性',
    moodTextOf: () => 'MOOD-MARKER 心情不错',
    profileOf: () => ({ alias: '宝贝', persona: '喜欢猫的程序员', impression: '讨厌打扰' }),
    memoryOf: {
      recall: (q) => {
        if (!String(q).startsWith('周末一起去爬山')) return [];
        return memItems.map((m) => ({ it: m }));
      },
    },
    recentChatOf: () => recent,
    runTurn: async (p) => { prompt = p; return BROKER_KEEP; },
  });
  const text = '周末一起去爬山看日出吧！';
  await b.brokerReview({ text, scene: 'c2c', target: OWNER });
  assert.ok(prompt.includes('PERSONA-MARKER'), '含人格');
  assert.ok(prompt.includes('MOOD-MARKER'), '含心情');
  assert.ok(prompt.includes('你平时叫 TA「宝贝」') && prompt.includes('喜欢猫的程序员'), '含主人档案');
  assert.ok(prompt.includes('【她记得的事】'), '含记忆标题');
  const memLines = prompt.split('\n').filter((l) => l.startsWith('· 记忆'));
  assert.equal(memLines.length, 8, '记忆最多 8 条');
  assert.ok(memLines[0].length <= 2 + 90, '每条记忆正文 ≤90 字');
  assert.ok(prompt.includes('你们最近聊过（越靠后越新）：'), '含最近聊天');
  const chatLines = prompt.split('\n').filter((l) => l.startsWith('你：') || l.startsWith('阿宝：'));
  assert.equal(chatLines.length, 20, '最近聊天恰好取最近 20 条');
  assert.equal(chatLines.at(-1), '阿宝：最近消息第24条', '最新的一条（at 最大）排在最后');
  assert.ok(prompt.includes('注意：你最近已经发过很像的话'), '重复内容提示出现');
});

test('BR-05a 上下文全缺时不抛：缺失降级为空段，verdict 照常解析', async () => {
  const bMissing = createBrokerReview({
    runTurn: async (p) => {
      assert.ok(p.includes('想以你的名义私聊'), '空上下文仍有主体 prompt');
      assert.equal(p.includes('【她记得的事】'), false);
      assert.equal(p.includes('你们最近聊过'), false);
      return BROKER_KEEP;
    },
  });
  const r1 = await bMissing.brokerReview({ text: 'hello 主人', scene: 'c2c', target: OWNER, ownerId: OWNER });
  assert.equal(r1.send, true);
  assert.equal(r1.text, 'hello 主人');
});

function throwingBrokerDeps() {
  const boom = (name) => () => { throw new Error(`${name} fail`); };
  return {
    ownerIdOf: boom('owner'),
    ownerNameOf: boom('name'),
    personaTextOf: boom('persona'),
    moodTextOf: boom('mood'),
    profileOf: boom('profile'),
    memoryOf: boom('mem'),
    aliasesOf: boom('alias'),
    recentChatOf: boom('recent'),
    runTurn: async () => BROKER_SILENCE,
  };
}

test('BR-05b 上下文提供器全抛错时不抛：逐段吞错降级，verdict 照常解析', async () => {
  const bThrow = createBrokerReview(throwingBrokerDeps());
  const r2 = await bThrow.brokerReview({ text: '容错', scene: 'c2c', target: OWNER, ownerId: OWNER });
  assert.equal(r2.send, false);
});

test('BR-06 记忆回落：无 recall 时走 listRanked / list，仍 ≤8 条×90 字', async () => {
  let prompt = '';
  const b = createBrokerReview({
    ownerIdOf: () => OWNER,
    memoryOf: {
      listRanked: () => ({
        chat: ['聊天记忆A', '聊天记忆B'],
        global: ['全局记忆C', '全局记忆D'],
      }),
    },
    runTurn: async (p) => { prompt = p; return BROKER_KEEP; },
  });
  await b.brokerReview({ text: 'hi', scene: 'c2c', target: OWNER });
  assert.ok(prompt.includes('· 聊天记忆A') && prompt.includes('· 全局记忆D'));

  let prompt2 = '';
  const b2 = createBrokerReview({
    ownerIdOf: () => OWNER,
    memoryOf: { list: () => ({ chat: ['旧接口1', '旧接口2'], global: [] }) },
    runTurn: async (p) => { prompt2 = p; return BROKER_KEEP; },
  });
  await b2.brokerReview({ text: 'hi', scene: 'c2c', target: OWNER });
  assert.ok(prompt2.includes('· 旧接口1') && prompt2.includes('· 旧接口2'));
});

/* ---------------- 3. verdict 解析 ---------------- */

test('BR-07 `原样` → send:true 且 text 原样不动；模型任何回显都替换不了正文', async () => {
  const original = '  主人，原文有数字 42 和 空格  ';
  const b = createBrokerReview({ runTurn: async () => '  原样\n', ownerIdOf: () => OWNER });
  const r = await b.brokerReview({ text: original, scene: 'c2c', target: OWNER });
  assert.deepEqual(r, { ok: true, send: true, text: original, reviewed: true });
  assert.deepEqual(parseBrokerVerdict('原样', original).text, original);
});

test('BR-08 `/`（SILENCE）→ send:false，不改正文', async () => {
  const original = '这条不想发的话';
  const b = createBrokerReview({ runTurn: async () => ' / \n', ownerIdOf: () => OWNER });
  const r = await b.brokerReview({ text: original, scene: 'c2c', target: OWNER });
  assert.deepEqual(r, { ok: true, send: false, text: original, reviewed: true });
});

test('BR-09 其它/空输出 → send:false（长解释、部分匹配、JSON、空串一律不发）', async () => {
  for (const raw of ['', '   \n', '原样发吧', '原样\n补充说明', '不发', '要发：原样', '改写后的话', '{"verdict":"pass","text":"原样"}']) {
    const b = createBrokerReview({ runTurn: async () => raw, ownerIdOf: () => OWNER });
    const r = await b.brokerReview({ text: '原文 123', scene: 'c2c', target: OWNER });
    assert.equal(r.send, false, `raw=${JSON.stringify(raw)} 必须不发`);
    assert.equal(r.text, '原文 123');
  }
});

test('BR-10 runTurn 收到 noTools:true 与 timeoutMs:120000', async () => {
  let seenOpts = null;
  const b = createBrokerReview({
    runTurn: async (_p, opts) => { seenOpts = opts; return BROKER_KEEP; },
  });
  await b.brokerReview({ text: '检查参数', scene: 'c2c', target: OWNER, ownerId: OWNER });
  assert.equal(seenOpts.noTools, true);
  assert.equal(seenOpts.timeoutMs, 120000);
  assert.equal(BROKER_TIMEOUT_MS, 120000);
});

/* ---------------- 4. fail-open 与无副作用 ---------------- */

test('BR-11 模型回合抛错 / 超时拒绝 / 未注入 runTurn → fail-open send:true 原文 + log.warn', async () => {
  const warns = [];
  const b = createBrokerReview({
    runTurn: async () => { throw new Error('model timeout boom'); },
    log: { warn: (...a) => warns.push(a) },
  });
  const original = '出错也要原文发出去';
  const r = await b.brokerReview({ text: original, scene: 'c2c', target: OWNER, ownerId: OWNER });
  assert.deepEqual(r, { ok: true, send: true, text: original, reviewed: false });
  assert.equal(warns.length, 1, '异常必须记一次 warn');

  const warns2 = [];
  const bNoTurn = createBrokerReview({ log: { warn: (...a) => warns2.push(a) } });
  const r2 = await bNoTurn.brokerReview({ text: original, scene: 'c2c', target: OWNER, ownerId: OWNER });
  assert.equal(r2.send, true);
  assert.equal(r2.text, original);
  assert.equal(warns2.length, 1);
});

test('BR-12 不写 review-log.json、不扣审核配额、无独立配置、无可一键放行接口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-review-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    const b = createBrokerReview({ runTurn: async () => '/' });
    await b.brokerReview({ text: '不落盘', scene: 'c2c', target: OWNER, ownerId: OWNER });
    assert.equal(existsSync(join(dir, 'review-log.json')), false, '不产生 review-log.json');
    assert.equal(existsSync(join(dir, 'config.json')), false, '不新增/写配置');

    for (const rel of ['ts-src/broker-review.ts', 'src/broker-review.js', 'ts-src/ext-api-hooks.ts']) {
      const raw = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
      const src = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      assert.equal(src.includes('review-log.json'), false, `${rel} 代码不引用 review-log.json`);
      assert.equal(src.includes('quota.charge'), false, `${rel} 不扣配额`);
      assert.equal(src.includes('/review/release'), false, `${rel} 无一键放行`);
      assert.equal(src.includes('writeFileSync'), false, `${rel} 不写文件`);
    }
    assert.equal(DEFAULTS.review, undefined, 'DEFAULTS.review 已删');
    assert.equal('review' in QUOTA_DEFAULTS, false);
    assert.equal('review' in QUOTA_WIRED, false);
    assert.equal('review' in QUOTA_LABELS, false);
    assert.equal('review' in QUOTA_SUGGEST, false);
    assert.equal(FEATURES.find((f) => f.id === 'review'), undefined);
    assert.equal('review' in FEATURE_HOME, false);
    assert.ok(FEATURES.find((f) => f.id === 'memoryReview'), 'memory.review 功能项保留');
    assert.equal('review' in FEATURE_HOME, false);
    assert.equal(visibleFeatures().some((f) => f.id === 'review'), false);
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
  }
});

test('BR-13 老 config.json 含 review 键：loadConfig 忽略不报错、不主动删盘上键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'broker-cfg-'));
  const prev = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try {
    const raw = { review: { enabled: 'weird-string', mode: 'not-a-mode', timeoutMs: -999 }, chat: { interrupt: { enabled: false } } };
    writeFileSync(join(dir, 'config.json'), JSON.stringify(raw), 'utf8');
    const cfg = loadConfig();
    assert.equal('review' in cfg, false, '运行时 cfg 不暴露旧 review 键');
    assert.equal(cfg.chat.interrupt.enabled, false, '无关配置正常读取');
    const onDisk = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    assert.deepEqual(onDisk.review, raw.review, '盘上旧 review 键不被 loadConfig 主动删改');
  } finally {
    if (prev === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prev;
  }
});

test('BR-14 prompt 构建器直接调用时也截断 800/5000 且只认两种输出规则文案', () => {
  const p = buildBrokerPrompt({ text: 'x'.repeat(900), persona: 'p'.repeat(6000), ownerName: '主人' });
  assert.ok(p.includes('x'.repeat(800)));
  assert.equal(p.includes('x'.repeat(801)), false);
  assert.ok(p.includes('只输出 原样'));
  assert.ok(p.includes('只输出 /'));
});
