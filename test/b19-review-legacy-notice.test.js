/**
 * 批19 · P1-3（219）：旧配置缺 `review` 键的升级告知 + features 清单条目。
 *
 * 基线缺陷（7aecb6a）：旧盘 `config.json` 顶层缺 `review` 键时经 merge 静默吃到
 * 默认开 + tone；没有升级告知，`features.ts` 也没有审核开关条目。
 * 口径：**保持新装默认开 / tone 不动**（主人 2026-12-13 拍板），只补告知入口、
 * additive 状态字段与功能清单；判定不持久化新键（以盘上 saved.review 是否存在为准）。
 *
 * 跑法：node --test test/b19-review-legacy-notice.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig, isReviewLegacyDefault } from '../src/config.js';
import {
  FEATURES, FEATURE_GROUPS, FEATURE_HOME, featureDef, readFeatures, patchForFeature, featureHomeGaps,
} from '../src/features.js';

function freshDir(cfg) {
  const d = mkdtempSync(join(tmpdir(), 'roost-review-legacy-'));
  process.env.DSH_ROOST_DATA = d;
  if (cfg !== undefined) writeFileSync(join(d, 'config.json'), typeof cfg === 'string' ? cfg : JSON.stringify(cfg, null, 2), 'utf8');
  return d;
}

test('legacy 判定：已有配置缺 review 键/为 null/非对象 → true；新装/坏文件/已有 review → false', (t) => {
  const dirs = [];
  const mk = (cfg) => { const d = freshDir(cfg); dirs.push(d); return d; };
  t.after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

  mk(undefined);
  assert.equal(isReviewLegacyDefault(), false, '无文件（新装）= 非 legacy');
  mk({ server: { port: 18000 } });
  assert.equal(isReviewLegacyDefault(), true, '有文件且顶层无 review 键 = legacy');
  mk({ server: { port: 18000 }, review: null });
  assert.equal(isReviewLegacyDefault(), true, 'review 为 null = legacy');
  mk({ server: { port: 18000 }, review: 'bad' });
  assert.equal(isReviewLegacyDefault(), true, 'review 非对象 = legacy');
  mk({ server: { port: 18000 }, review: { mode: 'tone' } });
  assert.equal(isReviewLegacyDefault(), false, '只存 mode 也算已有 review');
  mk('{not json');
  assert.equal(isReviewLegacyDefault(), false, '坏文件回落 = 非 legacy');
  mk('');
  assert.equal(isReviewLegacyDefault(), false, '空文件 = 非 legacy');
});

test('legacy 时生效配置仍 enabled:true / mode:tone；新装同样', (t) => {
  const dirs = [];
  t.after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
  dirs.push(freshDir());
  const fresh = loadConfig();
  assert.equal(fresh.review.enabled, true);
  assert.equal(fresh.review.mode, 'tone');

  dirs.push(freshDir({ server: { port: 18000 } }));
  assert.equal(isReviewLegacyDefault(), true, '前提：确实是 legacy');
  const legacy = loadConfig();
  assert.equal(legacy.review.enabled, true, 'legacy 仍默认开（主人 12-13 拍板）');
  assert.equal(legacy.review.mode, 'tone');
});

test('保存含 review 键后重读：不再 legacy', (t) => {
  const d = freshDir({ server: { port: 18000 } });
  t.after(() => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  assert.equal(isReviewLegacyDefault(), true);
  writeFileSync(join(d, 'config.json'), JSON.stringify({ server: { port: 18000 }, review: { mode: 'tone' } }, null, 2), 'utf8');
  assert.equal(isReviewLegacyDefault(), false);
  const cfg = loadConfig();
  assert.equal(cfg.review.enabled, true);
});

test('features 清单含 review：可读默认 true、可关、patchForFeature 指向 review.enabled', () => {
  const f = featureDef('review');
  assert.ok(f, 'FEATURES 缺 review 条目');
  assert.equal(f.source, 'config');
  assert.deepEqual(f.path, ['review', 'enabled']);
  assert.ok(FEATURES.some((x) => x.id === 'review'));
  assert.ok(FEATURE_GROUPS.some((g) => g.ids.includes('review')), 'FEATURE_GROUPS 缺 review');
  assert.equal(FEATURE_HOME.review, 'review');
  const gaps = featureHomeGaps();
  assert.deepEqual(gaps.missing, []);
  assert.deepEqual(gaps.unknown, []);

  assert.equal(readFeatures({ review: { enabled: true } }).review, true);
  assert.equal(readFeatures({ review: { enabled: false } }).review, false);
  assert.equal(readFeatures({}).review, true, '缺省按开（与默认开一致）');
  const patch = patchForFeature('review', false);
  assert.deepEqual(patch, { config: { review: { enabled: false } } });
  assert.deepEqual(patchForFeature('review', true), { config: { review: { enabled: true } } });
});

test('client 源码契约：审核页有 legacy 横幅（知道了按钮 / 关掉后消失锚点）与 releasing 状态', () => {
  const client = fs.readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');
  assert.match(client, /log\?\.reviewLegacy === true/);
  assert.match(client, /检测到旧版配置：发送前审核现默认开启/);
  assert.match(client, /setLegacyAck\(true\)/);
  assert.match(client, /'知道了'/);
  assert.match(client, /releasing: 'warn'/);
  assert.match(client, /decision === 'releasing'/);
});

test('host 源码契约：/review/log 响应 additive 带 reviewLegacy（不新开路由）', () => {
  const host = fs.readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  assert.match(host, /reviewRoutes\.list\(\{ limit: u\.searchParams\.get\('limit'\) \}\), reviewLegacy: isReviewLegacyDefault\(\)/);
  const config = fs.readFileSync(new URL('../ts-src/config.ts', import.meta.url), 'utf8');
  assert.match(config, /export function isReviewLegacyDefault\(\)/);
});

