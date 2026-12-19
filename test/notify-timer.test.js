// 195 · 175 回执静音：background.notifyTimer 枚举/归一 + runNotify 按 origin 策略跳过或发送。
// 覆盖三值矩阵（failures/all/none）、默认归一、非 timer 不受影响、notifyOnDone 优先、限流/无 owner、文档。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBgRunner } from '../src/bg-runner.js';
import { DEFAULTS, backgroundSettings } from '../src/config.js';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 2500, label = '条件') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${label}`);
    await tick(5);
  }
}

const fakeTimers = () => ({ after: () => null, clearAll: () => {} });

function fixture(bgOver = {}, { owner = 'owner1' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-notify-timer-'));
  const file = join(dir, 'background', 'tasks.json');
  const bg = {
    enabled: true,
    maxConcurrent: 1,
    queueMax: 8,
    timeoutSec: 30,
    cancelGraceSec: 15,
    keepTerminalDays: 7,
    keepTerminalMax: 200,
    notifyOnDone: true,
    notifyTimer: 'failures',
    notifyMaxChars: 180,
    notifyMaxPerHour: 6,
    kinds: ['profile-rebuild', 'gist-impression', 'mind-refresh'],
    ...bgOver,
  };
  let seq = 0;
  const ledger = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  const task = (id) => ledger()?.tasks?.find((t) => t.id === id) || null;
  const make = ({ exec, notify, ownerOf = () => owner } = {}) => createBgRunner({
    file,
    config: () => bg,
    now: () => Date.now(),
    rand: () => `r${String(++seq).padStart(3, '0')}`,
    timers: fakeTimers(),
    log: { warn: () => {}, info: () => {} },
    audit: () => {},
    ownerOf,
    exec: exec || (async () => ({ summary: 'ok' })),
    notify: notify || (async () => ({ ok: true })),
  });
  return { dir, file, bg, ledger, task, make, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

const okExec = async () => ({ summary: 'ok' });
const badExec = async () => { throw Object.assign(new Error('boom'), { code: 'internal' }); };

test('N1 配置默认与归一：DEFAULTS.background.notifyTimer=failures，合法三值大小写/空白容忍，非法/缺失回落 failures', () => {
  assert.equal(DEFAULTS.background.notifyTimer, 'failures');
  assert.equal(backgroundSettings(undefined).notifyTimer, 'failures');
  assert.equal(backgroundSettings({}).notifyTimer, 'failures');
  assert.equal(backgroundSettings({ notifyTimer: 'failures' }).notifyTimer, 'failures');
  assert.equal(backgroundSettings({ notifyTimer: 'all' }).notifyTimer, 'all');
  assert.equal(backgroundSettings({ notifyTimer: 'none' }).notifyTimer, 'none');
  for (const v of [' ALL ', 'All', 'NONE', ' none ', ' FAILURES']) {
    assert.ok(['all', 'none', 'failures'].includes(backgroundSettings({ notifyTimer: v }).notifyTimer));
  }
  assert.equal(backgroundSettings({ notifyTimer: ' ALL ' }).notifyTimer, 'all');
  assert.equal(backgroundSettings({ notifyTimer: 'None' }).notifyTimer, 'none');
  for (const bad of ['bogus', '', ' true ', 1, null, undefined, [], {}, false]) {
    assert.equal(backgroundSettings({ notifyTimer: bad }).notifyTimer, 'failures', `非法值 ${JSON.stringify(bad)} 回落 failures`);
  }
});

test('N2 默认（未设 notifyTimer）：timer done 落 skipped，不发送、不认领、不占限流额度', async () => {
  const f = fixture({ notifyTimer: undefined, notifyMaxPerHour: 1 });
  try {
    const calls = [];
    const runner = f.make({ notify: async (task, meta) => { calls.push({ id: task.id, meta }); return { ok: true }; } });
    const a = runner.submit({ kind: 'profile-rebuild', label: '定时成功', origin: 'timer' });
    await waitFor(() => f.task(a.task.id)?.notify?.state === 'skipped', 2500, 'timer done skipped');
    await tick(30);
    assert.equal(calls.length, 0, 'timer done 默认不发回执');
    assert.equal(f.task(a.task.id).notify.attemptId, undefined, 'skipped 不写 attemptId/inflight');
    assert.equal(f.task(a.task.id).status, 'done');
    // 额度未被消耗：随后 owner 手动任务 done 仍能发
    const b = runner.submit({ kind: 'gist-impression', label: '手动成功', origin: 'owner' });
    await waitFor(() => f.task(b.task.id)?.notify?.state === 'sent', 2500, 'owner done sent');
    assert.equal(calls.length, 1, 'skipped 不占 notifyMaxPerHour 频次');
  } finally { f.cleanup(); }
});

test('N3 默认（未设 notifyTimer）：timer failed 仍按原路径发送失败回执恰一次', async () => {
  const f = fixture({ notifyTimer: undefined });
  try {
    const calls = [];
    const runner = f.make({
      exec: badExec,
      notify: async (task, meta) => { calls.push({ id: task.id, text: meta?.text }); return { ok: true }; },
    });
    const sub = runner.submit({ kind: 'mind-refresh', label: '定时失败', origin: 'timer' });
    await waitFor(() => f.task(sub.task.id)?.notify?.state === 'sent', 2500, 'timer failed sent');
    await tick(30);
    assert.equal(calls.length, 1, '失败回执恰一次');
    assert.equal(f.task(sub.task.id).status, 'failed');
    assert.match(String(calls[0].text), /定时失败 失败/);
    assert.equal(f.task(sub.task.id).notify.attemptId !== undefined, true, '走认领写 attemptId');
  } finally { f.cleanup(); }
});

test("N4 notifyTimer:'all'：timer done 与 timer failed 都按原路径发送", async () => {
  const f = fixture({ notifyTimer: 'all' });
  try {
    const calls = [];
    const runner = f.make({
      exec: async (task) => {
        if (task.kind === 'mind-refresh') throw Object.assign(new Error('boom'), { code: 'internal' });
        return { summary: 'ok' };
      },
      notify: async (task, meta) => { calls.push(meta?.text || ''); return { ok: true }; },
    });
    const ok = runner.submit({ kind: 'profile-rebuild', label: '定时成功', origin: 'timer' });
    await waitFor(() => f.task(ok.task.id)?.notify?.state === 'sent', 2500, 'all timer done sent');
    const fail = runner.submit({ kind: 'mind-refresh', label: '定时失败', origin: 'timer' });
    await waitFor(() => f.task(fail.task.id)?.notify?.state === 'sent', 2500, 'all timer failed sent');
    assert.equal(calls.length, 2, "all 下 timer done/failed 都发");
    assert.ok(calls.some((c) => c.includes('已完成')));
    assert.ok(calls.some((c) => c.includes('失败')));
  } finally { f.cleanup(); }
});

test("N5 notifyTimer:'none'：timer done 与 timer failed 都落 skipped，零发送", async () => {
  const f = fixture({ notifyTimer: 'none' });
  try {
    let calls = 0;
    const runner = f.make({
      exec: async (task) => {
        if (task.kind === 'mind-refresh') throw Object.assign(new Error('boom'), { code: 'internal' });
        return { summary: 'ok' };
      },
      notify: async () => { calls += 1; return { ok: true }; },
    });
    const ok = runner.submit({ kind: 'profile-rebuild', label: '定时成功', origin: 'timer' });
    await waitFor(() => f.task(ok.task.id)?.notify?.state === 'skipped', 2500, 'none timer done skipped');
    const fail = runner.submit({ kind: 'mind-refresh', label: '定时失败', origin: 'timer' });
    await waitFor(() => f.task(fail.task.id)?.notify?.state === 'skipped', 2500, 'none timer failed skipped');
    await tick(30);
    assert.equal(calls, 0, "none 下 timer 全静默");
    assert.equal(f.task(ok.task.id).notify.attemptId, undefined);
    assert.equal(f.task(fail.task.id).notify.attemptId, undefined);
  } finally { f.cleanup(); }
});

test('N6 非 timer origin（panel/owner/ext/model）在 failures/none 下 done 与 failed 均不受影响', async () => {
  for (const policy of ['failures', 'none']) {
    for (const origin of ['panel', 'owner', 'ext', 'model']) {
      const f = fixture({ notifyTimer: policy });
      try {
        let calls = 0;
        const runner = f.make({
          exec: async (task) => {
            if (task.kind === 'mind-refresh') throw Object.assign(new Error('boom'), { code: 'internal' });
            return { summary: 'ok' };
          },
          notify: async () => { calls += 1; return { ok: true }; },
        });
        const done = runner.submit({ kind: 'profile-rebuild', label: `${origin} 成功`, origin });
        await waitFor(() => f.task(done.task.id)?.notify?.state === 'sent', 2500, `${policy}/${origin} done sent`);
        const failed = runner.submit({ kind: 'mind-refresh', label: `${origin} 失败`, origin });
        await waitFor(() => f.task(failed.task.id)?.notify?.state === 'sent', 2500, `${policy}/${origin} failed sent`);
        assert.equal(calls, 2, `${policy}/${origin} 非 timer 照发 done+failed`);
      } finally { f.cleanup(); }
    }
  }
});

test('N7 notifyOnDone:false 优先于 notifyTimer：即使是 all 或 timer failed 也不发', async () => {
  const f = fixture({ notifyOnDone: false, notifyTimer: 'all' });
  try {
    let calls = 0;
    const runner = f.make({
      exec: badExec,
      notify: async () => { calls += 1; return { ok: true }; },
    });
    const sub = runner.submit({ kind: 'mind-refresh', label: '关闭总闸', origin: 'timer' });
    await waitFor(() => f.task(sub.task.id)?.notify?.state === 'skipped', 2500, 'notifyOnDone=false skipped');
    await tick(30);
    assert.equal(calls, 0);
  } finally { f.cleanup(); }
});

test('N8 无 owner 与限流仍生效：timer failed 无主人 skipped；超 notifyMaxPerHour 第二条 skipped', async () => {
  // 无 owner
  {
    const f = fixture({ notifyMaxPerHour: 6 }, { owner: '' });
    try {
      let calls = 0;
      const runner = f.make({ exec: badExec, notify: async () => { calls += 1; return { ok: true }; } });
      const sub = runner.submit({ kind: 'mind-refresh', label: '无主人失败', origin: 'timer' });
      await waitFor(() => f.task(sub.task.id)?.notify?.state === 'skipped', 2500, '无 owner skipped');
      await tick(30);
      assert.equal(calls, 0);
    } finally { f.cleanup(); }
  }
  // 限流：notifyMaxPerHour=1，两条 timer failed 只发一条
  {
    const f = fixture({ notifyMaxPerHour: 1 });
    try {
      let calls = 0;
      const runner = f.make({ exec: badExec, notify: async () => { calls += 1; return { ok: true }; } });
      const a = runner.submit({ kind: 'mind-refresh', label: '失败一', origin: 'timer' });
      await waitFor(() => f.task(a.task.id)?.notify?.state === 'sent', 2500, '第一条失败发送');
      const b = runner.submit({ kind: 'mind-refresh', label: '失败二', origin: 'timer' });
      await waitFor(() => f.task(b.task.id)?.notify?.state === 'skipped', 2500, '第二条失败被限流');
      await tick(30);
      assert.equal(calls, 1, '超限流不再发');
    } finally { f.cleanup(); }
  }
});

test('N9 文档：USER-MANUAL 后台任务台账段写明 notifyTimer 默认 failures/all/none 与仅对 timer 生效', () => {
  const manual = readFileSync(new URL('../docs/USER-MANUAL.md', import.meta.url), 'utf8');
  assert.match(manual, /background\.notifyTimer/);
  assert.match(manual, /'failures'|`failures`/);
  assert.match(manual, /'all'|`all`/);
  assert.match(manual, /'none'|`none`/);
  assert.match(manual, /origin.{0,10}timer|timer.{0,20}生效|仅对.{0,20}timer/);
});
