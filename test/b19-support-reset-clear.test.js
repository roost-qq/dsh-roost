/**
 * 批19 · P1-4（221）：清数据白名单补漏 + dataDir 写入全面对账护栏。
 *
 * 基线缺陷（7aecb6a）：`DSH_CLEAR_NAMES` 漏了 `affinity.json`、`usage.json`、
 * `usage/`、`chat-profiles.json`（以及其它她记住的状态/任务记录）——清数据时
 * 这些既不清也不进 backups/<stamp>/。这里锁住新增名单、计划目标、与 KEEP
 * 不交集，并用源码护栏扫描 ts-src 里所有 `join(dataDir(), '<字面量>')`，
 * 每一项必须归入 CLEAR / KEEP / 显式豁免表（豁免表逐项注释原因）。
 *
 * 跑法：node --test test/b19-support-reset-clear.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { basename, join } from 'node:path';

import {
  clearDataPlan, DSH_CLEAR_NAMES, DSH_KEEP_NAMES,
} from '../src/support-reset.js';

const MUST_ADD = ['affinity.json', 'usage.json', 'usage', 'chat-profiles.json'];

/** 批23 B-02 补漏：经 dirOf()/常量/ledgerPath() 间接拼出的落盘名（旧护栏漏扫） */
const MUST_ADD_B23 = [
  'review-log.json', 'autotelic-state.json', 'autotelic-ledger.jsonl', 'waiting-observations.json',
];

/** 批25 · 1B：原豁免的纯缓存/诊断/运行态租约 4 项纳入 CLEAR（仍只挪进 backups 不删除） */
const MUST_ADD_B25 = ['media-cache', 'activate-error.log', 'autotelic-env.json', 'ports.json'];

/**
 * 间接落盘名显式清单（来源 file:line）：
 *   review-log.json           历史残留文件（原 ts-src/review.ts 写入；014 删 review.ts 后不再新写，仍归 CLEAR 供用户手动清数据时备份挪走）
 *   autotelic-state.json      ts-src/autotelic.ts:46 STATE_FILE → :600 join(dir, STATE_FILE)
 *   waiting-observations.json ts-src/autotelic.ts:51 WAITING_FILE → :602 waitingPath()
 *   autotelic-ledger.jsonl    ts-src/autotelic-ledger.ts:28 LEDGER_FILE → :255 ledgerPath(dir)
 * 另：对清单每项反查 ts-src 中 `const <NAME>_FILE = '...'` 声明（或 join 字面量），
 * 确保清单不过时；未把全部 *_FILE 常量并入（index.json/plugin.json 等属子目录/扩展包内文件）。
 */
const INDIRECT_NAMES = [
  'review-log.json', 'autotelic-state.json', 'waiting-observations.json', 'autotelic-ledger.jsonl',
];

/**
 * 不加入 CLEAR 的显式豁免（每项给出原因）。运行态/程序性目录：
 *   ext-pins.json        已装扩展固定版本管理状态（与 extensions 同语义）
 *   memory-review.lock   运行锁文件
 *   modules              她自写的用户模块代码（程序性目录，独立管理）
 *   onnx-models / onnx-runtime / tts-models / tts-runtime / tts-edge  可重装运行时与模型
 *   rewrite-backups      改写迁移前的备份（属备份，不主动删）
 *   roost                框架安装目录（程序，不是数据）
 *   scripts              已装扩展脚本（程序性目录，与 extensions 同语义）
 *   workspace            工作区文件（可能被 DSH 工作区引用，非记忆/日志/图库）
 *
 * 批25 · 1B（主人拍板）：原豁免的 4 个纯缓存/诊断/运行态租约项——media-cache（入站图片
 * 读缓存）、activate-error.log（激活失败诊断日志）、autotelic-env.json（Python 解释器
 * 探测缓存，24h 自动重建）、ports.json（端口租约）——已纳入 CLEAR，不再豁免；
 * 仍只挪进 backups/<stamp>/ 不直接删。
 */
const EXEMPT = new Set([
  'ext-pins.json', 'memory-review.lock', 'modules',
  'rewrite-backups', 'roost', 'scripts', 'tts-edge', 'tts-models', 'tts-runtime', 'workspace',
]);

/** 032：028 新增的时长静音状态 mutes.json 归属定为 CLEAR（清数据时挪进 backups） */
const MUST_ADD_032 = ['mutes.json'];

/** 断言某个名字已归入 CLEAR（不在 KEEP / EXEMPT，且 clearDataPlan 会挪进 backups/<stamp>/） */
function assertClearJob(name, stamp) {
  assert.ok(DSH_CLEAR_NAMES.includes(name), `CLEAR 缺 ${name}`);
  assert.equal(DSH_KEEP_NAMES.includes(name), false, `${name} 不应进 KEEP`);
  assert.equal(EXEMPT.has(name), false, `${name} 已纳入 CLEAR，不应再留在豁免表`);
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp });
  assert.equal(plan.ok, true);
  const job = plan.jobs.find((j) => basename(j.from) === name);
  assert.ok(job, `计划缺 ${name}`);
  assert.equal(job.side, 'dsh');
  assert.ok(job.to.includes(join('backups', stamp)), `${name} 目标应在 backups/${stamp} 下`);
  assert.equal(basename(job.to), name);
  assert.equal(plan.kept.includes(name), false, `${name} 不应在 kept`);
}

test('CLEAR 名单含全部必补项；无重复；与 KEEP 不交集', () => {
  for (const name of MUST_ADD) assert.ok(DSH_CLEAR_NAMES.includes(name), `CLEAR 缺 ${name}`);
  for (const name of ['observations.jsonl', 'decisions.jsonl', 'delegation', 'background',
    'image-refs', 'impressions.json', 'short-term.json', 'profiles.json', 'persons.json',
    'notes', 'reminders.json', 'wakeup.json', 'takeover.json', 'say-pending.json',
    'opening-pending.json', 'persona-ownership.json', 'autotelic-schedule.json',
    'autotelic-ledger.json', 'autotelic-journal', 'dreams', 'dream-seeds.json']) {
    assert.ok(DSH_CLEAR_NAMES.includes(name), `对账补漏项缺 ${name}`);
  }
  assert.equal(new Set(DSH_CLEAR_NAMES).size, DSH_CLEAR_NAMES.length, 'CLEAR 名单有重复');
  const overlap = DSH_CLEAR_NAMES.filter((n) => DSH_KEEP_NAMES.includes(n));
  assert.deepEqual(overlap, [], 'CLEAR 与 KEEP 不得交集');
});

test('批23 B-02：CLEAR 含 4 个间接落盘名，clearDataPlan 会清它们', () => {
  for (const name of MUST_ADD_B23) {
    assert.ok(DSH_CLEAR_NAMES.includes(name), `CLEAR 缺 ${name}`);
    assert.equal(DSH_KEEP_NAMES.includes(name), false, `${name} 不应进 KEEP`);
    assert.equal(EXEMPT.has(name), false, `${name} 不应被豁免`);
  }
  assert.equal(new Set(DSH_CLEAR_NAMES).size, DSH_CLEAR_NAMES.length, 'CLEAR 名单有重复');
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp: 'clear-b23' });
  const names = plan.jobs.map((j) => basename(j.from));
  for (const name of MUST_ADD_B23) assert.ok(names.includes(name), `计划缺 ${name}`);
});

test('批25 1B：CLEAR 含 4 个原豁免缓存/诊断/租约项，不在 KEEP、不再豁免，clearDataPlan 会挪进 backups', () => {
  for (const name of MUST_ADD_B25) assertClearJob(name, 'clear-b25');
  assert.equal(new Set(DSH_CLEAR_NAMES).size, DSH_CLEAR_NAMES.length, 'CLEAR 名单有重复');
});

test('032：mutes.json 归入 CLEAR，不在 KEEP、不再豁免，clearDataPlan 会把它挪进 backups', () => {
  for (const name of MUST_ADD_032) assertClearJob(name, 'clear-032');
  assert.equal(new Set(DSH_CLEAR_NAMES).size, DSH_CLEAR_NAMES.length, 'CLEAR 名单有重复');
});

test('clearDataPlan(dsh)：jobs 含四必有项，目标都在 backups/<stamp>/ 下', () => {
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp: 'clear-t' });
  assert.equal(plan.ok, true);
  const byFrom = new Map(plan.jobs.map((j) => [basename(j.from), j]));
  for (const name of MUST_ADD) {
    const job = byFrom.get(name);
    assert.ok(job, `计划缺 ${name}`);
    assert.equal(job.side, 'dsh');
    assert.ok(job.to.includes(join('backups', 'clear-t')), `${name} 目标应在 backups/clear-t 下`);
    assert.equal(basename(job.to), name);
  }
  assert.ok(byFrom.has('background') && byFrom.has('delegation'), '任务/委派记录应进清理计划');
  assert.equal(plan.jobs.length, DSH_CLEAR_NAMES.length);
});

test('豁免表里的运行态/缓存/程序目录没有被误加进 CLEAR 或 KEEP', () => {
  for (const name of EXEMPT) {
    assert.equal(DSH_CLEAR_NAMES.includes(name), false, `${name} 不应被清`);
    assert.equal(DSH_KEEP_NAMES.includes(name), false, `${name} 也不该塞进 KEEP`);
  }
});

test('clearDataPlan 的 kept 与 structure 保持原语义（kept=DSH_KEEP_NAMES，jobs 名无路径分隔符）', () => {
  const plan = clearDataPlan({ side: 'dsh', dshDir: join(process.cwd(), 'fixture-data'), stamp: 'clear-k' });
  assert.deepEqual(plan.kept, [...DSH_KEEP_NAMES]);
  for (const job of plan.jobs) {
    const name = basename(job.from);
    assert.ok(name && name !== '.' && name !== '..', `非法条目名：${job.from}`);
    assert.equal(job.from.endsWith(name), true);
  }
  const bad = clearDataPlan({ side: 'dsh', dshDir: '/' });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'dsh-dir');
});

test('源码护栏：ts-src 里所有 join(dataDir(), \'<字面量>\') 与间接落盘名均已归类（CLEAR/KEEP/豁免）', () => {
  const dir = new URL('../ts-src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const srcDir = decodeURIComponent(dir);
  const names = new Set();
  const allText = [];
  for (const f of fs.readdirSync(srcDir)) {
    if (!f.endsWith('.ts')) continue;
    const text = fs.readFileSync(path.join(srcDir, f), 'utf8');
    allText.push(text);
    const re = /join\(\s*dataDir\(\)\s*,\s*'([^']+)'/g;
    let m;
    while ((m = re.exec(text))) names.add(m[1]);
  }
  /**
   * 批23 B-02：间接落盘名（`const <NAME>_FILE = '...'` 声明值 + dirOf() 字面量）纳入归类；
   * 旧护栏只扫 `join(dataDir(), '<字面量>')`，这 4 个全部漏扫。
   */
  for (const name of INDIRECT_NAMES) names.add(name);
  const joinedSrc = allText.join('\n');
  /** 014：review.ts 已删，review-log.json 仅为历史残留文件，不再要求 ts-src 有新写入点 */
  const requiredIndirect = INDIRECT_NAMES.filter((n) => n !== 'review-log.json');
  for (const name of requiredIndirect) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const declared = new RegExp(`const\\s+[A-Z][A-Z0-9_]*_FILE\\s*=\\s*'${escaped}'`).test(joinedSrc)
      || new RegExp(`join\\([^\\n]*,\\s*'${escaped}'\\)`).test(joinedSrc);
    assert.ok(declared, `间接名 ${name} 在 ts-src 找不到 *_FILE 声明或落盘点`);
  }
  assert.ok(names.size > 50, `扫描到的条目太少（${names.size}），正则或路径可能失效`);
  const unclassified = [];
  for (const name of names) {
    const top = name.split('/')[0];
    const ok = DSH_CLEAR_NAMES.includes(name) || DSH_CLEAR_NAMES.includes(top)
      || DSH_KEEP_NAMES.includes(name) || DSH_KEEP_NAMES.includes(top)
      || EXEMPT.has(name) || EXEMPT.has(top);
    if (!ok) unclassified.push(name);
  }
  assert.deepEqual(unclassified, [], `未归类的 dataDir 条目（加到 CLEAR/KEEP/EXEMPT 并说明原因）：${unclassified.join(', ')}`);
});
