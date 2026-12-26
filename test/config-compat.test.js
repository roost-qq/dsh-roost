// 旧 ai-chat 设置项的体验对齐：直连之后曾经写死/丢失的三个值，重新可配且默认值不变。
//
// 关键不只是「DEFAULTS 里多几个键」：面板保存会按 DEFAULTS 形状 pruneTo，
// 键不在 DEFAULTS 里就会被静默裁掉，用户改了也存不住。所以这里直接钉 DEFAULTS。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DEFAULTS, loadConfig, patchConfig, publicConfig, backgroundSettings, normalizeMediaCache, normalizeImageRefs, normalizeVolcanoVoice, normalizeSecurityApproval, normalizeResourceScope } from '../src/config.js';
import { createDecider } from '../src/roost-decide.js';
import { createPayloadBuilder } from '../src/roost-payload.js';
import { createRoostHostChannel } from '../src/channel.js';
import { patchForFeature, readFeatures } from '../src/features.js';

test('配置形状：旧设置项迁到 decide.policy / decide.merge（否则面板保存会被 pruneTo 裁掉）', () => {
  assert.equal(DEFAULTS.roostHost.decide.policy.engagedMax, 4, '028 起连聊上限默认照搬 V2 = 4');
  assert.equal(DEFAULTS.roostHost.maxImages, 4, '旧 ai-chat maxImages 默认 4');
  /** 超大图压缩也必须在 DEFAULTS 里，否则面板关掉之后保存会被裁回默认开 */
  assert.equal(DEFAULTS.roostHost.compressImages, true, '超过上限先压缩，默认开');
  assert.equal(DEFAULTS.roostHost.imageMaxMB, 5, '单张读图上限默认 5MB，面板可改');
  assert.equal(DEFAULTS.roostHost.markdown, true, '旧 ai-chat markdown 默认开');
  assert.equal(DEFAULTS.roostHost.decide.merge.waitSec, 1.5);
  assert.equal(DEFAULTS.roostHost.decide.merge.maxSec, 10);
  assert.equal(DEFAULTS.roostHost.decide.merge.adaptive, true);
});

test('U61：security.approval 段进 DEFAULTS，归一化夹取/回默认且幂等', () => {
  assert.deepEqual(DEFAULTS.security.approval, {
    enabled: true,
    ttlMs: 300_000,
    maxPendingPerChat: 1,
    maxPendingGlobal: 8,
    viaPanel: true,
    legacyConfirmFlags: true,
  });
  const sec = { approval: { enabled: 'false', ttlMs: 1, maxPendingPerChat: 0, maxPendingGlobal: 'bad', viaPanel: 'false', legacyConfirmFlags: 'false' } };
  normalizeSecurityApproval(sec);
  assert.equal(sec.approval.enabled, false);
  assert.equal(sec.approval.ttlMs, 30_000, '低于下限夹到 30s');
  assert.equal(sec.approval.maxPendingPerChat, 1);
  assert.equal(sec.approval.maxPendingGlobal, 8, '非法回默认');
  assert.equal(sec.approval.viaPanel, false);
  assert.equal(sec.approval.legacyConfirmFlags, false);
  const hi = { approval: { ttlMs: 99_999_999, maxPendingPerChat: 999, maxPendingGlobal: -1 } };
  normalizeSecurityApproval(hi);
  assert.equal(hi.approval.ttlMs, 3_600_000, '超过上限夹到 1h');
  assert.equal(hi.approval.maxPendingPerChat, 16);
  assert.equal(hi.approval.maxPendingGlobal, 1);
  const snap = JSON.stringify(hi);
  normalizeSecurityApproval(hi);
  assert.equal(JSON.stringify(hi), snap, '幂等');
});

test('U68：extensions.resourceScope 默认段在 DEFAULTS 里，归一化夹取非法值且旧盘零迁移', () => {
  assert.equal(DEFAULTS.extensions.resourceScope.enabled, true, '资源作用域默认开启');
  assert.equal(DEFAULTS.extensions.resourceScope.killGraceMs, 2000);
  assert.equal(DEFAULTS.extensions.resourceScope.disposeTimeoutMs, 1500);
  assert.equal(DEFAULTS.extensions.resourceScope.httpDefaultTimeoutMs, 30000);
  assert.equal(DEFAULTS.extensions.resourceScope.keepTempOnUninstall, false);

  const box = normalizeResourceScope({
    enabled: ' FALSE ', killGraceMs: 999999, disposeTimeoutMs: '1', httpDefaultTimeoutMs: -5, keepTempOnUninstall: 'true',
  });
  assert.equal(box.enabled, false, '字符串 false 归一为关');
  assert.equal(box.killGraceMs, 60000, '越界夹取');
  assert.equal(box.disposeTimeoutMs, 10, '低于下限夹取');
  assert.equal(box.httpDefaultTimeoutMs, 10, '负数夹取到下限');
  assert.equal(box.keepTempOnUninstall, true, '字符串 true 归一为开');

  const bad = normalizeResourceScope({ enabled: 'maybe', killGraceMs: 'abc', disposeTimeoutMs: null, httpDefaultTimeoutMs: '', keepTempOnUninstall: 0 });
  assert.deepEqual(bad, {
    enabled: true, killGraceMs: 2000, disposeTimeoutMs: 1500, httpDefaultTimeoutMs: 30000, keepTempOnUninstall: false,
  }, '非法值回默认');

  /** 旧盘没有该段：loadConfig 合并 DEFAULTS 后自动补齐，无需迁移 */
  const dir = mkdtempSync(join(tmpdir(), 'roost-cfg-u68-'));
  const prevEnv = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ scripts: { enabled: true } }), 'utf8');
    const cfg = loadConfig();
    assert.equal(cfg.extensions.resourceScope.enabled, true);
    assert.equal(cfg.extensions.resourceScope.disposeTimeoutMs, 1500);
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevEnv;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});

test('U80：火山复刻两键在 DEFAULTS 里，归一截断 120 / 白名单回落 / 幂等', () => {  assert.equal(DEFAULTS.tts.volcano.customVoiceType, '', '默认空串');
  assert.equal(DEFAULTS.tts.volcano.customResourceId, 'seed-icl-2.0', '默认 2.0');
  const box = { volcano: { customVoiceType: `  ${'S'.repeat(150)}  `, customResourceId: 'bad' } };
  normalizeVolcanoVoice(box);
  assert.equal(box.volcano.customVoiceType.length, 120);
  assert.equal(box.volcano.customResourceId, 'seed-icl-2.0');
  const first = JSON.stringify(box);
  normalizeVolcanoVoice(box);
  assert.equal(JSON.stringify(box), first, '幂等');
  for (const rid of ['seed-icl-1.0', 'seed-icl-1.0-concurr']) {
    const b = { volcano: { customVoiceType: ' S_1 ', customResourceId: rid } };
    normalizeVolcanoVoice(b);
    assert.equal(b.volcano.customVoiceType, 'S_1');
    assert.equal(b.volcano.customResourceId, rid);
  }
});

test('连聊上限：按配置走（engagedMax），不再硬编码 3', () => {
  let t = new Date(2026, 0, 1, 12, 0, 0).getTime();
  const group = (msgId) => ({ chat: { kind: 'group', chatId: 'g1' }, sender: { openid: 'u1' }, content: '继续聊', msgId });
  const cfg = {
    enabled: true,
    roostHost: {
      decide: {
        _schema: 2,
        policy: { ...DEFAULTS.roostHost.decide.policy, engagedEnabled: true, engagedMax: 2, interjectChance: 1, cooldownSec: 0, maxPerHour: 100, burstMax: 100 },
        triggers: { private: true, mention: true, quote: true, name: true, poke: false },
        responseMode: 'chat', ignoreWords: ['/'], wakeWords: [], overrides: {},
        merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
      },
    },
  };
  const d = createDecider({ cfg: () => cfg, now: () => t, random: () => 0.1 });
  assert.equal(d.check(group('m1')).go, true);
  d.noteReplied('g1');
  t += 1000;
  const a = d.check(group('m2'));
  assert.equal(a.go, true);
  assert.equal(a.mode, 'engaged');
  d.noteReplied('g1');
  t += 1000;
  const b = d.check(group('m3'));
  assert.equal(b.go, true);
  d.noteReplied('g1');
  t += 1000;
  const c = d.check(group('m4'));
  assert.equal(c.go, false, '超过 engagedMax=2 要停');
  assert.match(c.reason, /连续次数上限/);
});

test('图片上限：maxImages 热读，0 = 一次都不下图，函数值生效', async () => {
  const atts = Array.from({ length: 6 }, (_, i) => ({ type: 'image', url: `http://img.local/${i}.png` }));
  const evt = {
    chat: { kind: 'group', chatId: 'g1' }, sender: { openid: 'u1' },
    content: '看图', attachments: atts,
  };
  const rpc = async () => ({ bucket: 'member', level: '', role: '' });

  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; return { ok: false }; };
  const build0 = createPayloadBuilder({ rpc, vision: () => true, maxImages: 0, fetchImpl });
  await build0(evt, { send: async () => ({}) });
  assert.equal(fetches, 0, 'maxImages=0 不该下载任何图');

  let n = 2;
  const build2 = createPayloadBuilder({ rpc, vision: () => true, maxImages: () => n, fetchImpl });
  await build2(evt, { send: async () => ({}) });
  assert.equal(fetches, 2, '函数形式要热读');
});

test('markdown 开关：payload.channel.markdown 跟着配置，@ 标签才知道该不该拼', async () => {
  const rpc = async () => ({ bucket: 'member' });
  const evt = { chat: { kind: 'group', chatId: 'g1' }, sender: { openid: 'u1' }, content: '你好' };
  const on = createPayloadBuilder({ rpc, markdown: () => true });
  const off = createPayloadBuilder({ rpc, markdown: () => false });
  const a = await on(evt, { send: async () => ({}) });
  const b = await off(evt, { send: async () => ({}) });
  assert.equal(a.channel.markdown, true);
  assert.equal(b.channel.markdown, false);
});

test('markdown 开关：关掉后 msg.send 不带 markdown（@ 与加粗会按纯文字发）', async () => {
  const calls = [];
  const host = { rpc: async (m, p) => { calls.push([m, p]); return { id: 'm1' }; } };
  const off = createRoostHostChannel({ host, markdownEnabled: () => false });
  await off.send({ target: 'g1', text: '**加粗**' });
  assert.equal(calls[0][1].markdown, undefined);
  assert.equal(calls[0][1].content, '**加粗**');

  const on = createRoostHostChannel({ host, markdownEnabled: () => true });
  await on.send({ target: 'g1', text: '**加粗**' });
  assert.equal(calls[1][1].markdown.content, '**加粗**');
});

test('视觉能力三态：auto 才去问模型；「未知」和探测失败一律照发', async () => {
  /**
   * `vision: 'auto'` 是 2026-11-13 加的第三态（面板「视觉能力」的「自动」）。
   *
   * 这里要钉住的是**降级的方向**：只有宿主明确说「这个模型看不了图」才不发图。
   * 未知（`inputModalities` 缺省）和探测失败都必须照发——把用户发的图悄悄丢掉，
   * 比多带一张图糟得多，而且模型那边往往只是多几个 token。
   */
  const evt = {
    chat: { kind: 'c2c', chatId: 'c1' }, sender: { openid: 'u1' },
    content: '看图', attachments: [{ type: 'image', url: 'http://img.local/1.png' }],
  };
  const rpc = async () => ({ bucket: 'member' });
  /** 下载必然失败：这样「发不发图」只看 vision 判定，不受网络影响 */
  const fetchImpl = async () => ({ ok: false });
  const asked = [];
  const mk = (answer) => createPayloadBuilder({
    rpc,
    vision: () => 'auto',
    canSee: async (o) => { asked.push(o); return answer(); },
    fetchImpl,
  });

  const off = await mk(async () => false)(evt, { send: async () => ({}) });
  assert.match(off.rendered, /这一轮没开看图/, '明确看不了图 → 只给文字提示');
  assert.deepEqual(off.images, []);
  assert.deepEqual(asked[0], { chatId: 'c1', kind: 'c2c' }, '要按这个聊天问');

  for (const [label, answer] of [
    ['未知', async () => null],
    ['探测抛错', async () => { throw new Error('boom'); }],
    ['能看', async () => true],
  ]) {
    const p = await mk(answer)(evt, { send: async () => ({}) });
    assert.doesNotMatch(p.rendered, /这一轮没开看图/, `${label} 时必须照发`);
  }

  /** 老的两态不受影响：true 永远发、false 永远不发 */
  const always = createPayloadBuilder({ rpc, vision: () => true, fetchImpl });
  assert.doesNotMatch((await always(evt, { send: async () => ({}) })).rendered, /这一轮没开看图/);
  const never = createPayloadBuilder({ rpc, vision: () => false, fetchImpl });
  assert.match((await never(evt, { send: async () => ({}) })).rendered, /这一轮没开看图/);
});

/* ---------------- 运行态开关（2026-11-18） ---------------- */

/**
 * `enabled` / `dryRun` 必须在 DEFAULTS 顶层：`loadConfig()` 走 pruneTo，
 * DEFAULTS 里没有的键会被静默裁掉——面板改了也存不住（这条踩过好几次）。
 */
test('配置形状：总开关与试运行在 DEFAULTS 顶层，缺省「开 + 不试运行」', () => {
  assert.equal(DEFAULTS.enabled, true, '老配置没有这个键，必须默认开');
  assert.equal(DEFAULTS.dryRun, false, '试运行默认关，不能替任何人做决定');
});

test('总开关 / 试运行：面板写入的是顶层布尔，不套子树', () => {
  const a = patchForFeature('botEnabled', false);
  assert.deepEqual(a, { config: { enabled: false } });
  const b = patchForFeature('dryRun', true);
  assert.deepEqual(b, { config: { dryRun: true } });
});

/**
 * 手改 `config.json` 写成字符串的情况。判据（`features.js` 的 isOff）要认，
 * 面板才可能显示成关着；否则就是「面板说关着、实际还在跑」。
 */
test('总开关：手改成字符串 "false" 也算关', () => {
  assert.equal(readFeatures({ enabled: 'false' }).botEnabled, false);
  assert.equal(readFeatures({ enabled: 'false ' }).botEnabled, false);
  assert.equal(readFeatures({}).botEnabled, true);
  /** 试运行反过来：没写过就是关，写了字符串 "true" 才算开 */
  assert.equal(readFeatures({}).dryRun, false);
  assert.equal(readFeatures({ dryRun: 'true' }).dryRun, true);
});

/* ---------------- U67a 图片引用索引配置（197） ---------------- */

test('U67a 配置形状：roostHost.imageRefs 在 DEFAULTS 里（防 pruneTo 裁掉）且 publicConfig 保留', () => {
  assert.deepEqual(DEFAULTS.roostHost.imageRefs, { enabled: true, ttlDays: 30, maxEntries: 2000 });
  const pub = publicConfig(loadConfig());
  assert.deepEqual(pub.roostHost.imageRefs, { enabled: true, ttlDays: 30, maxEntries: 2000 });
});

test('U67a normalizeImageRefs：字符串布尔/夹逼范围/非法回落默认/就地修改幂等', () => {
  assert.deepEqual(normalizeImageRefs(undefined), { enabled: true, ttlDays: 30, maxEntries: 2000 });
  assert.deepEqual(normalizeImageRefs(null), { enabled: true, ttlDays: 30, maxEntries: 2000 });
  assert.equal(normalizeImageRefs({ enabled: 'false' }).enabled, false);
  assert.equal(normalizeImageRefs({ enabled: ' FALSE ' }).enabled, false);
  assert.equal(normalizeImageRefs({ enabled: '0' }).enabled, false);
  assert.equal(normalizeImageRefs({ enabled: 'off' }).enabled, false);
  assert.equal(normalizeImageRefs({ enabled: 'true' }).enabled, true);
  assert.equal(normalizeImageRefs({ enabled: '1' }).enabled, true);
  assert.equal(normalizeImageRefs({ enabled: 'on' }).enabled, true);
  assert.equal(normalizeImageRefs({ enabled: 'maybe' }).enabled, true, '认不出默认开');
  assert.equal(normalizeImageRefs({ enabled: 0 }).enabled, true, '非布尔/非字符串默认开');
  assert.equal(normalizeImageRefs({ ttlDays: 0 }).ttlDays, 1);
  assert.equal(normalizeImageRefs({ ttlDays: 999 }).ttlDays, 365);
  assert.equal(normalizeImageRefs({ ttlDays: 'x' }).ttlDays, 30);
  assert.equal(normalizeImageRefs({ maxEntries: 1 }).maxEntries, 100);
  assert.equal(normalizeImageRefs({ maxEntries: 99999 }).maxEntries, 10000);
  assert.equal(normalizeImageRefs({ maxEntries: 'x' }).maxEntries, 2000);
  const box = { enabled: false, ttlDays: 90 };
  assert.equal(normalizeImageRefs(box), box, '就地修改并返回同一对象');
  assert.deepEqual(box, { enabled: false, ttlDays: 90, maxEntries: 2000 });
  const snap = JSON.stringify(box);
  normalizeImageRefs(box);
  assert.equal(JSON.stringify(box), snap, '幂等');
});

test('U67a 配置读写：旧配置缺 imageRefs 归一出默认不写盘；脏值生效；patch 不重置其它 roostHost 字段', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-cfg-ir-'));
  const prevEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  });
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ roostHost: { maxImages: 6, vision: 'auto' } }, null, 2), 'utf8');
  const before = readFileSync(file, 'utf8');
  const c0 = loadConfig();
  assert.deepEqual(c0.roostHost.imageRefs, { enabled: true, ttlDays: 30, maxEntries: 2000 });
  assert.equal(c0.roostHost.maxImages, 6);
  assert.equal(readFileSync(file, 'utf8'), before, '读盘归一化不写盘');

  writeFileSync(file, JSON.stringify({
    roostHost: { maxImages: 6, imageRefs: { enabled: 'false', ttlDays: 999, maxEntries: 1 } },
  }, null, 2), 'utf8');
  const c1 = loadConfig();
  assert.deepEqual(c1.roostHost.imageRefs, { enabled: false, ttlDays: 365, maxEntries: 100 });

  const patched = patchConfig({ roostHost: { imageRefs: { enabled: true } } });
  assert.equal(patched.roostHost.imageRefs.enabled, true);
  assert.equal(patched.roostHost.imageRefs.ttlDays, 365, '未显式提交的 ttlDays 保留原值');
  assert.equal(patched.roostHost.imageRefs.maxEntries, 100, '未显式提交的 maxEntries 保留原值');
  assert.equal(patched.roostHost.maxImages, 6, '其它 roostHost 字段不被重置');
});

/* ---------------- U14 入站媒体缓存配置（139） ---------------- */

test('配置形状：roostHost.mediaCache 在 DEFAULTS 里（否则 pruneTo 静默裁掉）且 publicConfig 保留', () => {
  assert.deepEqual(DEFAULTS.roostHost.mediaCache, { enabled: true, maxMB: 200, ttlHours: 24 });
  const pub = publicConfig(loadConfig());
  assert.deepEqual(pub.roostHost.mediaCache, { enabled: true, maxMB: 200, ttlHours: 24 });
});

test('normalizeMediaCache：字符串布尔归一、数值夹逼、非法回落默认', () => {
  assert.deepEqual(normalizeMediaCache(undefined), { enabled: true, maxMB: 200, ttlHours: 24 });
  assert.deepEqual(normalizeMediaCache(null), { enabled: true, maxMB: 200, ttlHours: 24 });
  assert.deepEqual(normalizeMediaCache({ enabled: 'false' }), { enabled: false, maxMB: 200, ttlHours: 24 });
  assert.equal(normalizeMediaCache({ enabled: 'false ' }).enabled, false);
  assert.equal(normalizeMediaCache({ enabled: '0' }).enabled, false);
  assert.equal(normalizeMediaCache({ enabled: 'off' }).enabled, false);
  assert.equal(normalizeMediaCache({ enabled: 'true' }).enabled, true);
  assert.equal(normalizeMediaCache({ enabled: '1' }).enabled, true);
  assert.equal(normalizeMediaCache({ enabled: 'on' }).enabled, true);
  assert.equal(normalizeMediaCache({ enabled: 'maybe' }).enabled, true, '认不出的值默认开');
  assert.equal(normalizeMediaCache({ enabled: 0 }).enabled, true, '非布尔/非字符串默认开');
  assert.equal(normalizeMediaCache({ maxMB: 99999 }).maxMB, 4096);
  assert.equal(normalizeMediaCache({ maxMB: 0 }).maxMB, 1);
  assert.equal(normalizeMediaCache({ maxMB: 'abc' }).maxMB, 200);
  assert.equal(normalizeMediaCache({ maxMB: '300' }).maxMB, 300);
  assert.equal(normalizeMediaCache({ ttlHours: 0 }).ttlHours, 1);
  assert.equal(normalizeMediaCache({ ttlHours: 99999 }).ttlHours, 720);
  assert.equal(normalizeMediaCache({ ttlHours: 'x' }).ttlHours, 24);
  // 就地修改并返回同一对象
  const box = { enabled: false };
  assert.equal(normalizeMediaCache(box), box);
  assert.deepEqual(box, { enabled: false, maxMB: 200, ttlHours: 24 });
});

test('配置读写：旧配置缺键归一为默认且不主动写盘；盘上 "false" 生效；局部 patch 不重置其它 roostHost 字段', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-cfg-mc-'));
  const prevEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {}
  });
  const file = join(dir, 'config.json');

  // 旧配置完全没有 mediaCache：读出来是默认值，且读不写盘
  writeFileSync(file, JSON.stringify({ roostHost: { maxImages: 6, vision: 'auto' } }, null, 2), 'utf8');
  const before = readFileSync(file, 'utf8');
  const c0 = loadConfig();
  assert.deepEqual(c0.roostHost.mediaCache, { enabled: true, maxMB: 200, ttlHours: 24 });
  assert.equal(c0.roostHost.maxImages, 6);
  assert.equal(c0.roostHost.vision, 'auto');
  assert.equal(readFileSync(file, 'utf8'), before, '读盘归一化不应主动写文件');

  // 手写成字符串 "false" / 越界数字：读归一化真的生效
  writeFileSync(file, JSON.stringify({
    roostHost: {
      maxImages: 6, vision: 'auto', compressImages: false,
      mediaCache: { enabled: 'false', maxMB: 99999, ttlHours: 0 },
    },
  }, null, 2), 'utf8');
  const c1 = loadConfig();
  assert.deepEqual(c1.roostHost.mediaCache, { enabled: false, maxMB: 4096, ttlHours: 1 });

  // 模拟 /config?mode=patch 只改 mediaCache.enabled：其它 roostHost 字段不被重置
  const patched = patchConfig({ roostHost: { mediaCache: { enabled: true } } });
  assert.equal(patched.roostHost.mediaCache.enabled, true);
  assert.equal(patched.roostHost.maxImages, 6, 'maxImages 不能被重置回 4');
  assert.equal(patched.roostHost.vision, 'auto', 'vision 不能被重置');
  assert.equal(patched.roostHost.compressImages, false, 'compressImages 不能被重置');
  const pub = publicConfig(patched);
  assert.equal(pub.roostHost.mediaCache.enabled, true);
  // 落盘也是归一侧（布尔而非字符串）
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(onDisk.roostHost.mediaCache.enabled, true);
  assert.equal(onDisk.roostHost.mediaCache.maxMB, 4096, '未显式提交的 maxMB 保留原值（经归一化）');
  assert.equal(onDisk.roostHost.mediaCache.ttlHours, 1);
});

test('206：background.dshJobs 默认 false、字符串/非法归一、读写不丢键且旧键行为不变', () => {
  assert.equal(DEFAULTS.background.dshJobs, false, 'DEFAULTS 显式列出默认 false');
  assert.equal(backgroundSettings(undefined).dshJobs, false);
  assert.equal(backgroundSettings({ dshJobs: 'true' }).dshJobs, true);
  assert.equal(backgroundSettings({ dshJobs: ' TRUE ' }).dshJobs, true);
  assert.equal(backgroundSettings({ dshJobs: 'false' }).dshJobs, false);
  assert.equal(backgroundSettings({ dshJobs: 'yes' }).dshJobs, false, '非法字符串回落 false');
  assert.equal(backgroundSettings({ dshJobs: 1 }).dshJobs, false, '非布尔回落 false');
  assert.equal(backgroundSettings({ dshJobs: 'nope' }).dshJobs, false);
  const old = backgroundSettings({ enabled: 'true', notifyOnDone: 'false', notifyTimer: 'none' });
  assert.equal(old.enabled, true);
  assert.equal(old.notifyOnDone, false);
  assert.equal(old.notifyTimer, 'none');
  assert.equal(old.dshJobs, false, '旧键行为不变');

  const dir = mkdtempSync(join(tmpdir(), 'roost-cfg-206-'));
  const prevEnv = process.env.DSH_ROOST_DATA;
  try {
    process.env.DSH_ROOST_DATA = dir;
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ background: { dshJobs: true } }, null, 2), 'utf8');
    const c = loadConfig();
    assert.equal(c.background.dshJobs, true, 'load 认 dshJobs:true');
    assert.equal(c.background.enabled, false, '其余 background 键回落默认');
    const p = patchConfig({ background: { notifyMaxPerHour: 9 } });
    assert.equal(p.background.dshJobs, true, 'patch 不丢 dshJobs');
    assert.equal(p.background.notifyMaxPerHour, 9);
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(onDisk.background.dshJobs, true, '落盘保留 dshJobs');
    writeFileSync(file, JSON.stringify({ background: { dshJobs: ' TRUE ' } }, null, 2), 'utf8');
    assert.equal(loadConfig().background.dshJobs, true, '手改字符串 TRUE 归一为 true');
    writeFileSync(file, JSON.stringify({ background: { enabled: true } }, null, 2), 'utf8');
    const c3 = loadConfig();
    assert.equal(c3.background.dshJobs, false, '旧盘无该键默认 false');
    assert.equal(c3.background.enabled, true, '旧键 enabled 原样保留');
  } finally {
    if (prevEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevEnv;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
});
