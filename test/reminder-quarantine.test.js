// 001 C-C：小闹钟损坏文件隔离 + 隔离失败拒绝写盘兜底。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeFs, { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReminderStore } from '../src/reminder-store.js';
import { readJson, readJsonDetailed } from '../src/autotelic-store.js';

const NOW = new Date('2026-11-25T00:00:00').getTime();
const FUTURE = '2026-11-26 10:00';
/** 与实现约定一致：同目录最多保留最近 3 份本文件 `.bad-*` */
const BAD_KEEP = 3;

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'rem-q-'));
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const badFiles = (dir, base = 'reminders.json') =>
  readdirSync(dir).filter((n) => n.startsWith(`${base}.bad-`)).sort();

test('损坏 JSON：load 返空并隔离为 .bad-*（字节一致），后续 save 写出合法新文件且保留隔离件', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const corrupt = Buffer.from('{"broken":[1,2, "SECRET-PAYLOAD"', 'utf8');
    writeFileSync(file, corrupt);
    const warns = [];
    const s = createReminderStore({ file, now: () => NOW, newId: () => 'id-new', log: (m) => warns.push(m) });

    assert.deepEqual(s.load(), []);
    assert.equal(existsSync(file), false, '损坏的原路径已移走');
    const bad = badFiles(dir);
    assert.equal(bad.length, 1);
    assert.equal(bad[0], `reminders.json.bad-${NOW}`, '文件名是原路径 + .bad-<时间戳>');
    assert.deepEqual(readFileSync(join(dir, bad[0])), corrupt, '隔离件原始字节逐字节不变');
    assert.equal(warns.length, 1);
    assert.doesNotMatch(warns[0], /SECRET-PAYLOAD/, '告警不含损坏文件原文');

    const r = s.add(FUTURE, '叫她喝水', { at: NOW });
    assert.equal(r.ok, true);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(Array.isArray(saved), true);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].note, '叫她喝水');
    assert.deepEqual(readFileSync(join(dir, bad[0])), corrupt, 'save 不动隔离件');
    assert.equal(badFiles(dir).length, 1);
  });
});

test('顶层非数组（对象 / 字符串 / null）同样隔离并按空表加载', () => {
  for (const raw of ['{"a":1}', '"hello"', 'null', '123']) {
    withDir((dir) => {
      const file = join(dir, 'reminders.json');
      writeFileSync(file, raw, 'utf8');
      const warns = [];
      const s = createReminderStore({ file, now: () => NOW, log: (m) => warns.push(m) });
      assert.deepEqual(s.load(), []);
      const bad = badFiles(dir);
      assert.equal(bad.length, 1, `顶层非数组也隔离：${raw}`);
      assert.equal(readFileSync(join(dir, bad[0]), 'utf8'), raw);
      assert.equal(warns.length, 1);
      assert.match(warns[0], /顶层不是数组/);
    });
  }
});

test('空文件按解析失败隔离，不静默当空表覆盖', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    writeFileSync(file, '', 'utf8');
    const s = createReminderStore({ file, now: () => NOW, log: () => {} });
    assert.deepEqual(s.load(), []);
    assert.equal(existsSync(file), false);
    const bad = badFiles(dir);
    assert.equal(bad.length, 1);
    assert.equal(readFileSync(join(dir, bad[0]), 'utf8'), '');
  });
});

test('正常文件与 ENOENT 首次运行不产生 .bad-*，行为与旧版一致', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const warns = [];
    const s = createReminderStore({ file, now: () => NOW, newId: () => 'id-1', log: (m) => warns.push(m) });
    /** ENOENT：空表、不建文件、不产生 .bad-*、不告警 */
    assert.deepEqual(s.load(), []);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(warns.length, 0);

    /** 正常写入后再读，不产生 .bad-* */
    s.add(FUTURE, '正常提醒', { at: NOW });
    assert.equal(badFiles(dir).length, 0);
    const s2 = createReminderStore({ file, now: () => NOW, log: (m) => warns.push(m) });
    const items = s2.load();
    assert.equal(items.length, 1);
    assert.equal(items[0].note, '正常提醒');
    assert.equal(badFiles(dir).length, 0);
    assert.equal(warns.length, 0, '正常路径不告警');
  });
});

test(`.bad-* 超过上限 ${BAD_KEEP} 份时清理最旧，非 .bad-* 文件不动`, () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    writeFileSync(join(dir, 'reminders.json.bad-100'), 'old-1');
    writeFileSync(join(dir, 'reminders.json.bad-200'), 'old-2');
    writeFileSync(join(dir, 'reminders.json.bad-250'), 'old-3');
    writeFileSync(join(dir, 'other.json.bad-1'), 'foreign');
    writeFileSync(join(dir, 'keep.txt'), 'keep');
    writeFileSync(file, '{bad', 'utf8');
    const s = createReminderStore({ file, now: () => 300, log: () => {} });

    assert.deepEqual(s.load(), []);
    assert.equal(existsSync(join(dir, 'reminders.json.bad-100')), false, '超过上限时最旧一份被清理');
    assert.equal(existsSync(join(dir, 'reminders.json.bad-200')), true);
    assert.equal(existsSync(join(dir, 'reminders.json.bad-250')), true);
    assert.equal(existsSync(join(dir, 'reminders.json.bad-300')), true);
    assert.equal(existsSync(join(dir, 'other.json.bad-1')), true, '不删非本文件前缀的 .bad-*');
    assert.equal(existsSync(join(dir, 'keep.txt')), true);

    /** 同一毫秒再次损坏：后缀递增，仍只留最近 3 份本文件 .bad-* */
    writeFileSync(file, '{bad again', 'utf8');
    s.load();
    const bad = badFiles(dir);
    assert.deepEqual(bad, ['reminders.json.bad-250', 'reminders.json.bad-300', 'reminders.json.bad-300-1']);
    assert.equal(readFileSync(join(dir, 'reminders.json.bad-300-1'), 'utf8'), '{bad again');
    assert.equal(existsSync(join(dir, 'other.json.bad-1')), true, '清理仍不碰非本文件前缀');
  });
});

test('隔离失败（rename 抛 EBUSY）：damaged 后 save 拒绝写盘、原损坏文件不变、warn 一次且不抛异常', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const corrupt = '{"broken":true';
    writeFileSync(file, corrupt, 'utf8');
    const fakeFs = Object.create(nodeFs);
    fakeFs.renameSync = () => {
      const e = new Error('resource busy');
      e.code = 'EBUSY';
      throw e;
    };
    const warns = [];
    const s = createReminderStore({
      file, now: () => NOW, newId: () => 'id-d', log: (m) => warns.push(m), fs: fakeFs,
    });

    assert.deepEqual(s.load(), []);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /隔离失败/);
    assert.match(warns[0], /修复或移除/);
    assert.equal(existsSync(file), true, '损坏原文件仍在原位');
    assert.equal(readFileSync(file, 'utf8'), corrupt);
    assert.equal(badFiles(dir).length, 0);

    /** damaged：add / save 全部拒绝写盘且如实报失败（不再假报成功），不抛未捕获异常，不重复告警 */
    let addRes;
    assert.doesNotThrow(() => {
      addRes = s.add(FUTURE, '不该写进去', { at: NOW });
    });
    assert.equal(addRes.ok, false, 'damaged 下 add 不得返回成功');
    assert.match(addRes.message, /不可写|未生效/);
    assert.equal(s.list().some((r) => r.id === addRes.id), false, 'list 里没有幽灵条目');
    let saveRes;
    assert.doesNotThrow(() => { saveRes = s.save([{ id: 'x', at: NOW + 1000, note: '覆盖尝试' }]); });
    assert.equal(saveRes.ok, false, 'damaged 下 save 返回失败');
    assert.equal(s.status().storageDegraded, true, 'damaged 对外可见');
    assert.equal(readFileSync(file, 'utf8'), corrupt, 'SAVE 没有覆盖原损坏文件');
    assert.equal(warns.length, 1, 'damaged 告警只发一次');
    assert.deepEqual(s.load(), [], '后续读取仍按空表且不再重试隔离/告警');
    assert.equal(readFileSync(file, 'utf8'), corrupt);
  });
});

test('damaged 下 legacy 条目的 close / patchDelivery 同样如实报失败，不假报成功', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const legacyFile = join(dir, 'speakup-reminders.json');
    writeFileSync(file, '{broken', 'utf8');
    writeFileSync(legacyFile, JSON.stringify([{
      id: 'leg-1', at: NOW + 7200_000, nextAt: NOW + 7200_000, note: '旧版提醒',
      createdAt: NOW, expiresAt: NOW + 7200_000, chatId: 'user-1',
    }]), 'utf8');
    const fakeFs = Object.create(nodeFs);
    fakeFs.renameSync = () => { const e = new Error('busy'); e.code = 'EBUSY'; throw e; };
    const s = createReminderStore({ file, legacyFile, now: () => NOW, log: () => {}, fs: fakeFs });
    assert.equal(s.list().some((r) => r.id === 'leg-1'), true, 'legacy 可读');
    const closeRes = s.close('leg-1');
    const markRes = s.markSending('leg-1');
    assert.equal(closeRes.ok, false, 'damaged 下 legacy close 不得假报成功');
    assert.equal(markRes.ok, false, 'damaged 下 markSending 不得假报成功');
    assert.equal(readFileSync(legacyFile, 'utf8').includes('leg-1'), true, 'legacy 磁盘未变');
    assert.equal(s.list().some((r) => r.id === 'leg-1'), true, 'legacy 仍列出');
  });
});

test('真实写盘失败：add/close/markSending 返回 ok:false 不抛异常、不回成功文案', () => {
  withDir((dir) => {
    /**
     * 平台差异：POSIX 下「父路径是文件」会让 load() 先读到 ENOTDIR，被当成损坏文件隔离
     * （warn 文案是「损坏且隔离失败」而非「写入失败」）。POSIX 改用只读目录制造纯写失败；
     * Windows 保持父路径是文件的 ENOTDIR 写法（读为 missing、写抛 ENOTDIR）。
     */
    let file;
    let roDir = '';
    if (process.platform === 'win32') {
      const parentFile = join(dir, 'plain-parent');
      writeFileSync(parentFile, 'x', 'utf8');
      file = join(parentFile, 'sub', 'reminders.json');
    } else {
      roDir = join(dir, 'ro-dir');
      mkdirSync(roDir, { recursive: true });
      chmodSync(roDir, 0o555);
      file = join(roDir, 'reminders.json');
    }
    try {
      const warns = [];
      const s = createReminderStore({ file, now: () => NOW, newId: () => 'id-e', log: (m) => warns.push(m) });
      const addRes = s.add(FUTURE, '写不进去', { at: NOW });
      assert.equal(addRes.ok, false);
      assert.match(addRes.message, /写入失败|未生效/);
      assert.deepEqual(s.list(NOW), [], '没有幽灵条目');
      assert.equal(s.close('id-e').ok, false);
      assert.equal(s.markSending('id-e').ok, false);
      assert.ok(warns.some((m) => /写入失败/.test(m)), '写盘失败记 warn');
    } finally {
      if (roDir) chmodSync(roDir, 0o755);
    }
  });
});

test('正常写入仍成功且 list 能查到', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const s = createReminderStore({ file, now: () => NOW, newId: () => 'id-ok', log: () => {} });
    const r = s.add(FUTURE, '正常提醒', { at: NOW });
    assert.equal(r.ok, true);
    assert.equal(s.list(NOW).some((x) => x.id === 'id-ok'), true, '成功后 list 查得到');
    assert.equal(s.close('id-ok').ok, true);
    assert.equal(s.list(NOW).length, 0);
  });
});

test('legacyFile 损坏只 warn 不隔离（只读兼容文件不被移动/改写）', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const legacy = join(dir, 'speakup-reminders.json');
    writeFileSync(legacy, 'not-json-at-all', 'utf8');
    const warns = [];
    const s = createReminderStore({ file, legacyFile: legacy, now: () => NOW, log: (m) => warns.push(m) });

    assert.deepEqual(s.load(), []);
    assert.equal(readFileSync(legacy, 'utf8'), 'not-json-at-all', 'legacy 原样保留');
    assert.equal(badFiles(dir, 'speakup-reminders.json').length, 0, 'legacy 不产生 .bad-*');
    assert.equal(badFiles(dir).length, 0, '主文件没损坏不产生 .bad-*');
    assert.equal(warns.length, 1);
    assert.match(warns[0], /旧兼容文件损坏/);
    assert.equal(warns[0].includes(file), false);

    /** 警告只发一次 */
    s.load();
    assert.equal(warns.length, 1);
  });
});

test('legacyFile 顶层非数组同样只 warn 不隔离', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const legacy = join(dir, 'speakup-reminders.json');
    writeFileSync(legacy, '{"not":"array"}', 'utf8');
    const warns = [];
    const s = createReminderStore({ file, legacyFile: legacy, now: () => NOW, log: (m) => warns.push(m) });
    assert.deepEqual(s.load(), []);
    assert.equal(readFileSync(legacy, 'utf8'), '{"not":"array"}');
    assert.equal(badFiles(dir, 'speakup-reminders.json').length, 0);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /旧兼容文件损坏/);
  });
});

test('主文件损坏被隔离后，legacyFile 有效仍沿旧只读回退读出', () => {
  withDir((dir) => {
    const file = join(dir, 'reminders.json');
    const legacy = join(dir, 'speakup-reminders.json');
    writeFileSync(file, 'corrupt-main', 'utf8');
    writeFileSync(legacy, JSON.stringify([{ id: 'old', at: NOW + 60_000, note: '老提醒' }]), 'utf8');
    const warns = [];
    const s = createReminderStore({ file, legacyFile: legacy, now: () => NOW, log: (m) => warns.push(m) });
    const items = s.load();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'old');
    assert.equal(items[0].note, '老提醒');
    assert.equal(badFiles(dir).length, 1);
    assert.equal(readFileSync(legacy, 'utf8').includes('老提醒'), true, 'legacy 只读不动');
    assert.equal(warns.length, 1, '只有主文件隔离告警');
    assert.match(warns[0], /已隔离到/);
  });
});

test('createReminderStore({file:""}) 无存储文件：不静默假成功，读写都不抛异常', () => {
  const warns = [];
  const s = createReminderStore({ now: () => NOW, newId: () => 'mem-1', log: (m) => warns.push(m) });
  assert.deepEqual(s.load(), []);
  const r = s.add(FUTURE, '纯内存提醒', { at: NOW });
  assert.equal(r.ok, false, '没有存储文件不得返回已记下');
  assert.match(r.message, /没有配置存储文件/);
  assert.deepEqual(s.list(NOW), [], 'list 里没有幽灵条目');
  assert.equal(s.status().writable, false);
  assert.equal(warns.length, 0, '无存储文件不是损坏，不告警');
  let saveRes;
  assert.doesNotThrow(() => { saveRes = s.save([]); });
  assert.equal(saveRes.ok, false);
  assert.doesNotThrow(() => s.remove('mem-1'));
  assert.equal(s.markSending('mem-1').ok, false);
});

test('readJson 默认宽容语义不变；readJsonDetailed 能区分 missing / invalid / ok', () => {
  withDir((dir) => {
    const file = join(dir, 'x.json');
    assert.deepEqual(readJsonDetailed(file), { state: 'missing' });
    assert.equal(readJson(file, 'FALLBACK'), 'FALLBACK', 'ENOENT 仍返回 fallback');

    writeFileSync(file, '{oops', 'utf8');
    assert.equal(readJson(file, 'FALLBACK'), 'FALLBACK', '损坏 JSON 仍宽容返回 fallback');
    const bad = readJsonDetailed(file);
    assert.equal(bad.state, 'invalid');
    assert.ok(bad.error);

    writeFileSync(file, '\ufeff[1,2]', 'utf8');
    assert.deepEqual(readJsonDetailed(file), { state: 'ok', value: [1, 2] });
    assert.deepEqual(readJson(file, null), [1, 2]);
  });
});
