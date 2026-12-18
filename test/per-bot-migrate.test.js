/**
 * 146 · C2 per-bot 阶段 B1：迁移内核 + 启动接线 + 3 路由 + 路径收口（T1–T14）
 *
 * 全部使用临时 root（mkdtempSync）+ try/finally 还原 env/activeBotId，绝不碰真实 ~/.dsh。
 * 模块用动态 import：基线（3c9785b）缺 per-bot-migrate.js 时逐条显红，而不是整文件导入期失败。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

import * as configMod from '../src/config.js';
import { createBackup, listBackups, stageRestore, cancelRestore } from '../src/backup.js';

const FIXED_NOW = new Date('2026-12-18T06:00:00.000Z');

async function getMod() {
  return import('../src/per-bot-migrate.js');
}

/** 建临时 DSH_ROOST_DATA 根，还原 env / activeBotId；fn 可 async */
async function withRoot(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-roost-146-'));
  const prevData = process.env.DSH_ROOST_DATA;
  const prevBot = process.env.DSH_ROOST_BOT;
  delete process.env.DSH_ROOST_BOT;
  process.env.DSH_ROOST_DATA = root;
  if (typeof configMod.setActiveBotId === 'function') configMod.setActiveBotId('');
  try {
    return await fn(root);
  } finally {
    if (typeof configMod.setActiveBotId === 'function') configMod.setActiveBotId('');
    if (prevData === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = prevData;
    if (prevBot === undefined) delete process.env.DSH_ROOST_BOT;
    else process.env.DSH_ROOST_BOT = prevBot;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function seedState(root, { config = true, memory = true, personas = true } = {}) {
  if (config) writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
  if (memory) writeFileSync(join(root, 'memory.json'), JSON.stringify({ list: [{ id: 'f1', text: 'hi' }] }), 'utf8');
  if (personas) {
    mkdirSync(join(root, 'personas'), { recursive: true });
    writeFileSync(join(root, 'personas', '小栖.md'), '# 人格\n你好呀', 'utf8');
  }
}

function zipNames(root) {
  const dir = join(root, 'backups');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith('.zip')).sort();
}

function writeMarker(root, botId, obj) {
  mkdirSync(join(root, 'bots'), { recursive: true });
  writeFileSync(join(root, 'bots', `.migrate-${botId}.json`), JSON.stringify(obj, null, 2), 'utf8');
}

function stripComments(src) {
  let out = '';
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { state = 'line'; out += '  '; i += 2; continue; }
      if (ch === '/' && next === '*') { state = 'block'; out += '  '; i += 2; continue; }
      if (ch === "'") { state = 'single'; out += ch; i++; continue; }
      if (ch === '"') { state = 'double'; out += ch; i++; continue; }
      if (ch === '`') { state = 'template'; out += ch; i++; continue; }
      out += ch; i++; continue;
    }
    if (state === 'line') {
      out += ch === '\n' ? '\n' : ' ';
      if (ch === '\n') state = 'code';
      i++; continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i++; continue;
    }
    if (ch === '\\') { out += ch + (next ?? ''); i += 2; continue; }
    if ((state === 'single' && ch === "'") || (state === 'double' && ch === '"') || (state === 'template' && ch === '`')) state = 'code';
    out += ch; i++;
  }
  return out;
}

const TS_DIR = new URL('../ts-src/', import.meta.url);
const readTs = (name) => readFileSync(new URL(name, TS_DIR), 'utf8');

/* ---------------- T1 ---------------- */

test('T1 默认（无 env/无请求）：readStatus 零副作用、layout root、canMigrate false', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    const st = M.readStatus({ root, botId: '', envSet: false });
    assert.equal(st.ok, true);
    assert.equal(st.layout, 'root');
    assert.equal(st.botId, '');
    assert.equal(st.envSet, false);
    assert.equal(st.migrated, false);
    assert.equal(st.canMigrate, false);
    assert.equal(st.reason, 'no-bot-id');
    assert.ok(Array.isArray(st.sharedKeep) && st.sharedKeep.includes('extensions'));
    assert.equal(existsSync(join(root, 'bots')), false, '默认读状态不许创建 bots/');

    const boot = M.runPerBotStartup({ root, botId: '' });
    assert.equal(boot.ok, true);
    assert.equal(boot.noop, true);
    assert.equal(existsSync(join(root, 'bots')), false, '无 botId 启动迁移必须零副作用');
    assert.equal(configMod.dataDir(), root, '未设 env 时 dataDir() 逐字等于 root');
  });
});

/* ---------------- T2 ---------------- */

test('T2 预检 happy path：entries 含 config/memory/personas，不含共享/保留', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    mkdirSync(join(root, 'extensions', 'ext'), { recursive: true });
    writeFileSync(join(root, 'extensions', 'ext', 'x.js'), '// x', 'utf8');
    mkdirSync(join(root, 'onnx-models'), { recursive: true });
    mkdirSync(join(root, 'bots', 'x'), { recursive: true }); // 自动 mkdir 的空目录视为空

    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, true, pre.message);
    assert.equal(pre.already, false);
    assert.equal(pre.reason, '');
    const names = pre.plan.entries.map((e) => e.name);
    assert.ok(names.includes('config.json'));
    assert.ok(names.includes('memory.json'));
    assert.ok(names.includes('personas'));
    for (const s of ['extensions', 'onnx-models', 'bots', 'backups']) {
      assert.equal(names.includes(s), false, `${s} 不应进 entries`);
      assert.ok(pre.plan.keepShared.includes(s), `${s} 应在 keepShared`);
    }
    const kindOf = (n) => pre.plan.entries.find((e) => e.name === n)?.kind;
    assert.equal(kindOf('config.json'), 'file');
    assert.equal(kindOf('personas'), 'dir');
    assert.equal(existsSync(join(root, 'backups')), false, '预检不写盘');
    assert.equal(existsSync(join(root, 'bots', '.migrate-x.json')), false, '预检不写 marker');
  });
});

/* ---------------- T3 ---------------- */

test('T3 迁移主流程：搬到 bots/x、根无状态、pre-per-bot 备份存在、movedCount 正确', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW, version: '1.4.13' });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.already, false);
    assert.equal(r.movedCount, 3);
    assert.equal(r.phase, 'done');

    const bot = join(root, 'bots', 'x');
    assert.equal(existsSync(join(bot, 'config.json')), true);
    assert.equal(existsSync(join(bot, 'memory.json')), true);
    assert.equal(existsSync(join(bot, 'personas', '小栖.md')), true);
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'memory.json')), false);
    assert.equal(existsSync(join(root, 'personas')), false);

    assert.ok(r.backup && existsSync(r.backup), '返回的 backup 必须存在');
    assert.equal(resolve(r.backup), join(root, r.backupRel));
    assert.match(basename(r.backup), /^pre-per-bot-.*\.zip$/);
    assert.equal(r.backupRel.startsWith('backups/'), true);

    const marker = M.readMigrateMarker({ root, botId: 'x' });
    assert.equal(marker.phase, 'done');
    assert.equal(marker.movedCount, 3);
    assert.equal(marker.backup, r.backupRel);
    assert.equal(existsSync(join(root, 'bots', '.migrated-x.json')), true);
    assert.equal(existsSync(join(root, 'bots', '.request-x.json')), false);
  });
});

/* ---------------- T4 ---------------- */

test('T4 共享白名单留根：全部共享/缓存/保留目录不迁移、bots/x 内不存在', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    const sharedFiles = [
      ['onnx-models', 'a'],
      ['onnx-runtime', 'r'],
      ['tts-models', 'b'],
      ['tts-runtime', 'c'],
      ['tts-edge', 'd'],
      ['deps', 'e'],
      ['tmp', 'f'],
      ['extensions/ext', 'x.js'],
      ['roost', 'package.json'],
      ['backups', 'old.zip'],
      ['logs', 'l.txt'],
      ['voice-cache', 'v'],
      ['archive-cache', 'a'],
      ['.market-tmp', 'z'],
      ['media-cache', 'm'],
    ];
    for (const [dir, file] of sharedFiles) {
      mkdirSync(join(root, dir), { recursive: true });
      writeFileSync(join(root, dir, file), 'keep', 'utf8');
    }
    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, true, pre.message);
    const names = pre.plan.entries.map((e) => e.name);
    for (const [dir] of sharedFiles) {
      assert.equal(names.includes(dir.split('/')[0]), false, `${dir} 不应进 entries`);
    }

    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, true, r.message);
    const bot = join(root, 'bots', 'x');
    for (const [dir, file] of sharedFiles) {
      assert.equal(existsSync(join(root, dir, file)), true, `${dir}/${file} 必须留在根`);
      assert.equal(existsSync(join(bot, dir)), false, `${dir} 不应出现在 bots/x`);
    }
  });
});

/* ---------------- T5 ---------------- */

test('T5 备份生成与可用性：迁移前生成、zip 含 config.json、可 stageRestore 校验', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    let backupSawRootConfig = false;
    let backupSawBotConfig = null;
    const r = M.migratePerBot({
      root, botId: 'x', now: FIXED_NOW, version: '1.4.13',
      createBackup: (opts) => {
        backupSawRootConfig = existsSync(join(root, 'config.json'));
        backupSawBotConfig = existsSync(join(root, 'bots', 'x', 'config.json'));
        return createBackup(opts);
      },
    });
    assert.equal(r.ok, true, r.message);
    assert.equal(backupSawRootConfig, true, '备份必须在迁移前生成（当时根仍有 config.json）');
    assert.equal(backupSawBotConfig, false, '备份时 bots/x 还没有 config.json');

    const zips = zipNames(root).filter((n) => n.startsWith('pre-per-bot-'));
    assert.equal(zips.length, 1);
    const zip = join(root, 'backups', zips[0]);
    assert.equal(existsSync(zip), true);

    const stageRoot = join(root, 'stage-check');
    mkdirSync(stageRoot, { recursive: true });
    const st = stageRestore({ zip, root: stageRoot });
    assert.equal(st.ok, true);
    assert.equal(existsSync(join(stageRoot, '.restore', 'config.json')), true, '备份 zip 必须含 config.json');
    cancelRestore(stageRoot);

    // listBackups 现状只认 dsh-roost-backup- 前缀（B2 适配）；此处只确认调用不报错
    assert.ok(Array.isArray(listBackups(root)));
  });
});

/* ---------------- T6 ---------------- */

test('T6 幂等：重复迁移 already:true、不新增 zip、不再搬', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    const r1 = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r1.ok, true, r1.message);
    const zips1 = zipNames(root);
    assert.equal(zips1.length, 1);

    const r2 = M.migratePerBot({ root, botId: 'x', now: new Date('2026-12-18T07:00:00.000Z') });
    assert.equal(r2.ok, true);
    assert.equal(r2.already, true);
    assert.equal(r2.movedCount, 3);
    assert.deepEqual(zipNames(root), zips1, '幂等重复迁移不许生成第二份 zip');
    assert.equal(existsSync(join(root, 'config.json')), false);
    assert.equal(existsSync(join(root, 'bots', 'x', 'config.json')), true);

    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, true);
    assert.equal(pre.already, true);
    assert.equal(pre.reason, 'already-done');

    const marker = M.readMigrateMarker({ root, botId: 'x' });
    assert.equal(marker.phase, 'done');
  });
});

/* ---------------- T7 ---------------- */

test('T7 拒绝：bot 目录非空（无 done 标记）', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ server: { port: 17321 } }), 'utf8');
    mkdirSync(join(root, 'bots', 'x'), { recursive: true });
    writeFileSync(join(root, 'bots', 'x', 'config.json'), JSON.stringify({ keep: 1 }), 'utf8');

    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, false);
    assert.equal(pre.reason, 'bot-dir-not-empty');

    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'bot-dir-not-empty');
    assert.equal(readFileSync(join(root, 'config.json'), 'utf8').includes('17321'), true, '根配置零改动');
    assert.equal(readFileSync(join(root, 'bots', 'x', 'config.json'), 'utf8'), JSON.stringify({ keep: 1 }), '已有 bot 数据不许覆盖');
    assert.equal(existsSync(join(root, 'backups')), false, '预检拒绝时不生成备份');
    assert.equal(existsSync(join(root, 'bots', '.migrate-x.json')), false);
  });

  await withRoot(async (root) => {
    seedState(root);
    mkdirSync(join(root, 'bots', 'x'), { recursive: true });
    writeFileSync(join(root, 'bots', 'x', 'activate-error.log'), '上一次激活失败日志', 'utf8');
    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, true, `仅宿主诊断日志不算用户数据：${pre.message}`);
    assert.equal(pre.reason, '');
  });
});

/* ---------------- T8 ---------------- */

test('T8 拒绝：根无 config.json（空根/仅共享资产；二次 bot 申领）', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    mkdirSync(join(root, 'onnx-models'), { recursive: true });
    writeFileSync(join(root, 'onnx-models', 'm.onnx'), 'x', 'utf8');
    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, false);
    assert.equal(pre.reason, 'no-root-state');
    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-root-state');
    assert.equal(existsSync(join(root, 'backups')), false);
    assert.equal(existsSync(join(root, 'bots', '.migrate-x.json')), false);
  });

  await withRoot(async (root) => {
    seedState(root);
    const r1 = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r1.ok, true, r1.message);
    const pre2 = M.precheckPerBotMigration({ root, botId: 'y' });
    assert.equal(pre2.ok, false, '根数据已被 x 申领后第二只鸟不能再申领');
    assert.equal(pre2.reason, 'no-root-state');
  });
});

/* ---------------- T9 ---------------- */

test('T9 拒绝：待恢复/回滚状态在场（.restore/.restore-pending/... 全部）', async () => {
  const M = await getMod();
  const cases = [
    '.restore-pending.json', '.restore', '.restore-journal.json',
    '.rollback-pending.json', '.rollback-journal.json',
  ];
  for (const p of cases) {
    await withRoot(async (root) => {
      seedState(root);
      if (p === '.restore') mkdirSync(join(root, p), { recursive: true });
      else writeFileSync(join(root, p), '{}', 'utf8');
      const pre = M.precheckPerBotMigration({ root, botId: 'x' });
      assert.equal(pre.ok, false, `${p} 必须拒绝迁移`);
      assert.equal(pre.reason, 'pending-restore-rollback', `${p} reason`);
      const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'pending-restore-rollback');
      assert.equal(existsSync(join(root, 'backups')), false, `${p}: 不生成备份`);
      assert.equal(existsSync(join(root, 'bots', '.migrate-x.json')), false, `${p}: 不写 marker`);
      assert.equal(existsSync(join(root, 'config.json')), true, `${p}: 根数据未动`);
    });
  }
});

/* ---------------- T10 ---------------- */

test('T10 非法 botId：拒绝且零改动；合法 id 仍可正常迁移', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    const before = readdirSync(root).sort();
    for (const bad of ['a/b', '..', '中文', '', 'a\\b', 'a b', 'a'.repeat(65)]) {
      const pre = M.precheckPerBotMigration({ root, botId: bad });
      assert.equal(pre.ok, false, `precheck 必须拒绝 ${JSON.stringify(bad)}`);
      assert.equal(pre.reason, 'bad-bot-id');
      const r = M.migratePerBot({ root, botId: bad, now: FIXED_NOW });
      assert.equal(r.ok, false, `migrate 必须拒绝 ${JSON.stringify(bad)}`);
      assert.equal(r.reason, 'bad-bot-id');
    }
    assert.deepEqual(readdirSync(root).sort(), before, '非法 id 不许产生任何文件改动');
    assert.equal(existsSync(join(root, 'bots')), false, '非法 id 不许创建 bots/');

    const ok = M.migratePerBot({ root, botId: 'good_1', now: FIXED_NOW });
    assert.equal(ok.ok, true, ok.message);
    assert.equal(existsSync(join(root, 'bots', 'good_1', 'config.json')), true);
  });
});

/* ---------------- T11 ---------------- */

test('T11 中断恢复：moving 续跑完成；backed_up 无搬动清理回未迁移', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    const bot = join(root, 'bots', 'x');
    mkdirSync(bot, { recursive: true });
    writeFileSync(join(bot, 'config.json'), '{"bot":1}', 'utf8');
    writeFileSync(join(bot, 'a.txt'), 'A', 'utf8');
    writeFileSync(join(root, 'b.txt'), 'B', 'utf8');
    mkdirSync(join(root, 'c'), { recursive: true });
    writeFileSync(join(root, 'c', 'c.txt'), 'C', 'utf8');
    mkdirSync(join(root, 'backups'), { recursive: true });
    writeFileSync(join(root, 'backups', 'pre-per-bot-test.zip'), 'dummy', 'utf8');
    writeFileSync(join(root, 'bots', '.request-x.json'), JSON.stringify({ v: 1, botId: 'x', confirm: 'MIGRATE' }), 'utf8');
    writeMarker(root, 'x', {
      v: 1, botId: 'x', phase: 'moving', backup: 'backups/pre-per-bot-test.zip',
      entries: [
        { name: 'config.json', kind: 'file', status: 'moved' },
        { name: 'a.txt', kind: 'file', status: 'moved' },
        { name: 'b.txt', kind: 'file', status: 'pending' },
        { name: 'c', kind: 'dir', status: 'pending' },
      ],
      residual: [],
    });

    const rec = M.recoverPerBotMigration({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(rec.ok, true, rec.message);
    assert.equal(rec.recovered, true);
    assert.equal(rec.phase, 'done');
    assert.equal(existsSync(join(bot, 'b.txt')), true);
    assert.equal(existsSync(join(bot, 'c', 'c.txt')), true);
    assert.equal(existsSync(join(root, 'b.txt')), false);
    assert.equal(existsSync(join(root, 'c')), false);
    const marker = M.readMigrateMarker({ root, botId: 'x' });
    assert.equal(marker.phase, 'done');
    assert.equal(marker.movedCount, 4);
    assert.deepEqual(zipNames(root), ['pre-per-bot-test.zip'], '恢复不重复备份');
    assert.equal(existsSync(join(root, 'bots', '.request-x.json')), false, '完成后请求文件清理');
  });

  await withRoot(async (root) => {
    seedState(root);
    mkdirSync(join(root, 'backups'), { recursive: true });
    writeFileSync(join(root, 'backups', 'pre-per-bot-old.zip'), 'dummy', 'utf8');
    writeMarker(root, 'x', {
      v: 1, botId: 'x', phase: 'backed_up', backup: 'backups/pre-per-bot-old.zip',
      entries: [{ name: 'config.json', kind: 'file', status: 'pending' }],
      residual: [],
    });
    writeFileSync(join(root, 'bots', '.request-x.json'), JSON.stringify({ v: 1, botId: 'x', confirm: 'MIGRATE' }), 'utf8');
    const rec = M.recoverPerBotMigration({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(rec.ok, true);
    assert.equal(rec.cleaned, true);
    assert.equal(existsSync(join(root, 'bots', '.migrate-x.json')), false, '未搬动标记清理回未迁移');
    assert.equal(existsSync(join(root, 'bots', '.request-x.json')), false);
    assert.equal(existsSync(join(root, 'config.json')), true);
    assert.equal(existsSync(join(root, 'backups', 'pre-per-bot-old.zip')), true, '备份保留');
  });
});

/* ---------------- T12 ---------------- */

test('T12 冲突/失败：两边都在不覆盖并回滚；rename 失败逆序回滚已搬项', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    const bot = join(root, 'bots', 'x');
    mkdirSync(bot, { recursive: true });
    writeFileSync(join(bot, 'config.json'), '{"from":"bot"}', 'utf8');
    writeFileSync(join(bot, 'a.txt'), 'BOT-A', 'utf8');
    writeFileSync(join(root, 'a.txt'), 'ROOT-A', 'utf8');
    writeFileSync(join(root, 'b.txt'), 'ROOT-B', 'utf8');
    writeFileSync(join(root, 'c.txt'), 'ROOT-C', 'utf8');
    writeMarker(root, 'x', {
      v: 1, botId: 'x', phase: 'moving', backup: '',
      entries: [
        { name: 'config.json', kind: 'file', status: 'moved' },
        { name: 'a.txt', kind: 'file', status: 'moved' },
        { name: 'b.txt', kind: 'file', status: 'pending' },
        { name: 'c.txt', kind: 'file', status: 'pending' },
      ],
      residual: [],
    });

    const rec = M.recoverPerBotMigration({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(rec.ok, false);
    assert.equal(rec.reason, 'recovery-conflict');
    assert.equal(rec.phase, 'failed');
    assert.ok(rec.residual.some((x) => x.name === 'a.txt' && x.why === 'both-exist'));
    // 根原有数据不丢、不覆盖
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'ROOT-A');
    assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'ROOT-B');
    assert.equal(readFileSync(join(root, 'c.txt'), 'utf8'), 'ROOT-C');
    // 已搬的 config.json 回滚回根
    assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), '{"from":"bot"}');
    // bot 侧冲突副本保留、不覆盖
    assert.equal(readFileSync(join(bot, 'a.txt'), 'utf8'), 'BOT-A');
    const marker = M.readMigrateMarker({ root, botId: 'x' });
    assert.equal(marker.phase, 'failed');
    assert.ok(Array.isArray(marker.residual) && marker.residual.some((x) => x.name === 'a.txt'));
  });

  await withRoot(async (root) => {
    seedState(root);
    writeFileSync(join(root, 'zzz.txt'), 'Z', 'utf8');
    let moveCalls = 0;
    const botPrefix = join('bots', 'x');
    const r = M.migratePerBot({
      root, botId: 'x', now: FIXED_NOW,
      fs: {
        renameSync: (from, to) => {
          const movingIntoBot = String(to).includes(botPrefix) && !String(from).includes(botPrefix);
          if (movingIntoBot) {
            moveCalls += 1;
            if (moveCalls === 2) throw new Error('模拟 rename 失败');
          }
          return nodeFs.renameSync(from, to);
        },
      },
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'move-failed');
    assert.equal(r.phase, 'rolled_back');
    assert.deepEqual(r.residual, []);
    assert.equal(r.rolledBack, 1);
    // 已搬的 config.json 必须逆序回滚到根
    assert.equal(existsSync(join(root, 'config.json')), true);
    assert.equal(existsSync(join(root, 'memory.json')), true);
    assert.equal(existsSync(join(root, 'personas', '小栖.md')), true);
    assert.equal(existsSync(join(root, 'zzz.txt')), true);
    assert.equal(existsSync(join(root, 'bots', 'x', 'config.json')), false);
    const zips = zipNames(root).filter((n) => n.startsWith('pre-per-bot-'));
    assert.equal(zips.length, 1, '失败后备份 zip 保留');
  });

  await withRoot(async (root) => {
    writeFileSync(join(root, 'memory.json'), '{"root":1}', 'utf8');
    mkdirSync(join(root, 'bots', 'x'), { recursive: true });
    writeFileSync(join(root, 'bots', 'x', 'config.json'), '{"bot":1}', 'utf8');
    writeMarker(root, 'x', {
      v: 1, botId: 'x', phase: 'failed', backup: '',
      entries: [{ name: 'config.json', kind: 'file', status: 'residual' }],
      residual: [{ name: 'config.json', why: 'target-exists' }],
    });
    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, false, 'failed marker 存在时不许按 already 放行');
    assert.notEqual(pre.already, true);
    assert.equal(pre.reason, 'no-root-state');
    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, false);
    assert.notEqual(r.already, true);
    const st = M.readStatus({ root, botId: 'x', envSet: true });
    assert.equal(st.migrated, false, 'failed 态 status 不许报 migrated');
    assert.equal(existsSync(join(root, 'memory.json')), true);

    // 未知/缺失 phase 的 marker：recover 不得当 moving 搬盘
    await withRoot(async (root2) => {
      seedState(root2);
      writeMarker(root2, 'x', { v: 1, botId: 'x', phase: 'weird', entries: [{ name: 'config.json', kind: 'file', status: 'pending' }], residual: [] });
      const rec = M.recoverPerBotMigration({ root: root2, botId: 'x' });
      assert.equal(rec.ok, false);
      assert.equal(rec.reason, 'invalid-marker-phase');
      assert.equal(existsSync(join(root2, 'config.json')), true, '未知 phase 不许搬盘');
      assert.equal(existsSync(join(root2, 'bots', 'x', 'config.json')), false);
    });
  });
});

/* ---------------- T13 ---------------- */

test('T13 显式回滚：done → 根数据恢复、共享资产不动、residual 不覆盖', async () => {
  const M = await getMod();
  await withRoot(async (root) => {
    seedState(root);
    mkdirSync(join(root, 'extensions', 'ext'), { recursive: true });
    writeFileSync(join(root, 'extensions', 'ext', 'x.js'), 'shared-ext', 'utf8');
    mkdirSync(join(root, 'deps'), { recursive: true });
    writeFileSync(join(root, 'deps', 'd.js'), 'shared-dep', 'utf8');
    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, true, r.message);
    M.writeRollbackRequest({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(existsSync(join(root, 'bots', '.rollback-request-x.json')), true);

    const rb = M.rollbackPerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(rb.ok, true, rb.message);
    assert.equal(rb.phase, 'rolled_back');
    assert.equal(rb.restored, 3);
    assert.deepEqual(rb.residual, []);
    assert.equal(existsSync(join(root, 'config.json')), true);
    assert.equal(existsSync(join(root, 'memory.json')), true);
    assert.equal(existsSync(join(root, 'personas', '小栖.md')), true);
    const bot = join(root, 'bots', 'x');
    assert.equal(existsSync(join(bot, 'config.json')), false);
    assert.equal(existsSync(join(bot, 'memory.json')), false);
    assert.equal(existsSync(join(bot, 'personas')), false);
    // 共享资产不动
    assert.equal(readFileSync(join(root, 'extensions', 'ext', 'x.js'), 'utf8'), 'shared-ext');
    assert.equal(readFileSync(join(root, 'deps', 'd.js'), 'utf8'), 'shared-dep');
    assert.equal(existsSync(join(bot, 'extensions')), false);
    assert.equal(existsSync(join(bot, 'deps')), false);
    // 备份保留、marker rolled_back、请求清理
    assert.equal(existsSync(r.backup), true);
    assert.equal(M.readMigrateMarker({ root, botId: 'x' }).phase, 'rolled_back');
    assert.equal(existsSync(join(root, 'bots', '.rollback-request-x.json')), false);
    assert.equal(existsSync(join(root, 'bots', '.migrated-x.json')), false, '干净回滚后审计标记清理');
  });

  await withRoot(async (root) => {
    seedState(root);
    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, true, r.message);
    writeFileSync(join(root, 'config.json'), '{"new":"root-config"}', 'utf8');
    const rb = M.rollbackPerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(rb.ok, false);
    assert.equal(rb.phase, 'failed');
    assert.ok(rb.residual.some((x) => x.name === 'config.json' && x.why === 'target-exists'));
    assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), '{"new":"root-config"}', '根已存在目标不许覆盖');
    assert.equal(existsSync(join(root, 'bots', 'x', 'config.json')), true, 'bot 侧原件保留不丢');
    assert.equal(existsSync(join(root, 'memory.json')), true, '其他条目仍正常回滚');
    assert.equal(existsSync(join(root, 'personas', '小栖.md')), true);
    assert.equal(existsSync(r.backup), true, '备份保留');

    // 解决根冲突后可重试回滚（failed 态显式回滚），不再永久卡死
    rmSync(join(root, 'config.json'));
    M.writeRollbackRequest({ root, botId: 'x', now: FIXED_NOW });
    const boot = M.runPerBotStartup({ root, botId: 'x', now: FIXED_NOW, log: { info() {}, warn() {}, error() {} } });
    assert.equal(boot.ok, true, boot.message);
    assert.equal(boot.rolledBack, true);
    assert.equal(existsSync(join(root, 'config.json')), true);
    assert.equal(existsSync(join(root, 'bots', 'x', 'config.json')), false);
    assert.equal(M.readMigrateMarker({ root, botId: 'x' }).phase, 'rolled_back');
  });
});

/* ---------------- T14 ---------------- */

test('T14 启动插入顺序 + 3 路由 + 路径收口 + fail-closed', async () => {
  const M = await getMod();
  const host = stripComments(readTs('host.ts'));
  const impLine = host.split(/\r?\n/).find((l) => /from ['"]\.\/per-bot-migrate\.js['"]/.test(l))
    || host.slice(host.indexOf("from './per-bot-migrate.js'") - 200, host.indexOf("from './per-bot-migrate.js'") + 30);
  assert.ok(impLine.includes('runPerBotStartup') || host.includes('runPerBotStartup'), 'host 必须导入 runPerBotStartup');
  assert.ok(host.includes("from './per-bot-migrate.js'"), 'host 必须导入 per-bot-migrate.js');

  const applyAt = host.indexOf('export function apply(');
  assert.ok(applyAt >= 0);
  const body = host.slice(applyAt);
  const setAt = body.indexOf('setActiveBotId(process.env.DSH_ROOST_BOT');
  const runAt = body.indexOf('runPerBotStartup({');
  const firstDataDir = body.indexOf('dataDir(');
  const loadAt = body.indexOf('loadConfig()');
  assert.ok(setAt >= 0 && runAt >= 0 && firstDataDir >= 0 && loadAt >= 0);
  assert.ok(setAt < runAt, `setActiveBotId 必须在 runPerBotStartup 之前（${setAt} vs ${runAt}）`);
  assert.ok(runAt < firstDataDir, `runPerBotStartup 必须在首个 dataDir( 之前（${runAt} vs ${firstDataDir}）`);
  assert.ok(runAt < loadAt, `runPerBotStartup 必须在 loadConfig() 之前（${runAt} vs ${loadAt}）`);
  const runCall = body.slice(runAt, body.indexOf(';', runAt) + 1);
  assert.ok(/root\s*:\s*sharedDir\(\)/.test(runCall), 'runPerBotStartup 必须传 root: sharedDir()');
  assert.ok(/botId\s*:\s*currentBotId\(\)/.test(runCall), 'runPerBotStartup 必须传 botId: currentBotId()');

  assert.equal(host.includes("route('/per-bot/status'"), true, '缺 GET /per-bot/status 路由');
  assert.equal(host.includes("route('/per-bot/migrate'"), true, '缺 POST /per-bot/migrate 路由');
  assert.equal(host.includes("route('/per-bot/rollback'"), true, '缺 POST /per-bot/rollback 路由');
  assert.ok(host.includes("body?.confirm !== 'MIGRATE'"), 'migrate 路由必须严格校验 confirm MIGRATE');
  assert.ok(host.includes("body?.confirm !== 'ROLLBACK'"), 'rollback 路由必须严格校验 confirm ROLLBACK');

  const setup = stripComments(readTs('setup.ts'));
  assert.equal((setup.match(/join\(sharedDir\(\), 'roost'\)/g) || []).length, 4, 'setup.ts 4 处 roost 必须走 sharedDir()');
  assert.equal(setup.includes("join(dataDir(), 'roost')"), false, 'setup.ts 不许残留 join(dataDir(), roost)');
  assert.ok(/import\s*\{\s*sharedDir\s*\}\s*from\s*'\.\/config\.js'/.test(setup), 'setup.ts 必须 import sharedDir');
  assert.ok(setup.includes('assertCanWipe(dirOf(), { dataDir: dataDir(), home: homedir() })'), 'assertCanWipe 护栏保留');

  const payload = stripComments(readTs('roost-payload.ts'));
  assert.equal(/function\s+dataDir\s*\(/.test(payload), false, 'roost-payload.ts 不许再自建 dataDir()');
  assert.ok(/import\s*\{[^}]*\bdataDir\b[^}]*\}\s*from\s*'\.\/config\.js'/.test(payload), 'roost-payload.ts 必须从 config.js 导入 dataDir');
  assert.equal(/from\s*'node:os'/.test(payload), false, 'roost-payload.ts 不应再依赖 homedir');

  const ledger = stripComments(readTs('ledger-read.ts'));
  assert.equal(/function\s+dataDir\s*\(/.test(ledger), false, 'ledger-read.ts 不许再自建 dataDir()');
  assert.ok(/import\s*\{[^}]*\bsharedDir\b[^}]*\}\s*from\s*'\.\/config\.js'/.test(ledger), 'ledger-read.ts 必须从 config.js 导入 sharedDir');
  assert.ok(ledger.includes("join(sharedDir(), 'roost')"), 'ledger-read.ts roost 回退必须走 sharedDir()');

  // 运行时：请求 + env 不匹配 → warn 且保留请求；合法请求 → 启动执行迁移
  await withRoot(async (root) => {
    seedState(root);
    M.writeMigrateRequest({ root, botId: 'other', now: FIXED_NOW });
    const logs = [];
    const log = { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
    const boot = M.runPerBotStartup({ root, botId: 'x', log, now: FIXED_NOW });
    assert.equal(boot.ok, true);
    assert.equal(boot.noop, true);
    assert.equal(existsSync(join(root, 'bots', '.request-other.json')), true, 'env 不匹配时保留请求');
    assert.equal(existsSync(join(root, 'config.json')), true, 'env 不匹配时不执行迁移');
    assert.ok(logs.some((m) => m.includes('other')), 'env 不匹配必须 warn');

    M.writeMigrateRequest({ root, botId: 'x', now: FIXED_NOW });
    const boot2 = M.runPerBotStartup({ root, botId: 'x', log, now: FIXED_NOW });
    assert.equal(boot2.ok, true, boot2.message);
    assert.equal(boot2.migrated, true);
    assert.equal(existsSync(join(root, 'bots', 'x', 'config.json')), true);
    assert.equal(existsSync(join(root, 'config.json')), false);
  });

  // 运行时：failed marker → fail-closed（抛错 + 写 activate-error.log 含 marker 路径）
  await withRoot(async (root) => {
    seedState(root);
    writeMarker(root, 'x', {
      v: 1, botId: 'x', phase: 'failed', backup: 'backups/pre-per-bot-x.zip',
      entries: [{ name: 'a.txt', kind: 'file', status: 'residual' }],
      residual: [{ name: 'a.txt', why: 'target-exists' }],
    });
    assert.throws(
      () => M.runPerBotStartup({ root, botId: 'x', log: { info() {}, warn() {}, error() {} } }),
      /per-bot 启动迁移\/恢复\/回滚失败/,
    );
    const errLog = join(root, 'activate-error.log');
    assert.equal(existsSync(errLog), true, 'fail-closed 必须写 activate-error.log');
    const text = readFileSync(errLog, 'utf8');
    assert.ok(text.includes('.migrate-x.json'), '错误说明必须含 marker 路径');
    assert.ok(text.includes('a.txt'), '错误说明必须含残留项');
  });

  // 运行时：备份失败 fail-closed；宿主外层 catch 落的 bots/x/activate-error.log 不阻断重试
  await withRoot(async (root) => {
    seedState(root);
    M.writeMigrateRequest({ root, botId: 'x', now: FIXED_NOW });
    assert.throws(
      () => M.runPerBotStartup({
        root, botId: 'x', now: FIXED_NOW, log: { info() {}, warn() {}, error() {} },
        createBackup: () => { throw new Error('模拟磁盘满'); },
      }),
      /per-bot 启动迁移\/恢复\/回滚失败/,
    );
    assert.equal(existsSync(join(root, 'activate-error.log')), true);
    assert.equal(existsSync(join(root, 'config.json')), true, '备份失败不得搬动任何数据');
    // 模拟 host 外层 catch 的 dataDir()/activate-error.log（per-bot 下落在 bots/x）
    mkdirSync(join(root, 'bots', 'x'), { recursive: true });
    writeFileSync(join(root, 'bots', 'x', 'activate-error.log'), 'outer catch log', 'utf8');
    const pre = M.precheckPerBotMigration({ root, botId: 'x' });
    assert.equal(pre.ok, true, `备份失败后应可重试：${pre.message}`);
    const r = M.migratePerBot({ root, botId: 'x', now: FIXED_NOW });
    assert.equal(r.ok, true, r.message);
    assert.equal(existsSync(join(root, 'bots', 'x', 'config.json')), true);
  });
});
