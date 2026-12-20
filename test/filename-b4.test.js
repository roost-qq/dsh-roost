/**
 * 207 · 159 B4 最小半版：`filename` 结果安全落盘（不自动发送）。
 *
 * 覆盖任务书 A1–A6：
 *   · 合法名 report.md / data.csv / 笔记.txt 落盘内容=最终文本、0600、目录 files/<taskId>/；
 *   · 非法名矩阵全部不写盘且任务仍 done（artifactError 枚举 + 未落盘提示）；
 *   · 已存在不覆盖；>2MB 拒；符号链接目录/文件拒绝；失败/取消/超时任务不落盘；
 *   · 台账/view/status/accept/review 只给相对路径，不泄绝对路径/openid/正文；
 *   · 群聊/非主人 gate 不派发不落盘；rework 新 taskId 各自目录不遮挡；
 *   · workspace/host 一视同仁，且绝不调用 sendOut/sendFile/qq_send_file。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDelegationStore } from '../src/delegation-store.js';
import {
  createDelegationRuntime,
  buildReviewPrompt,
  writeDelegationArtifact,
  validateArtifactFilename,
  ARTIFACT_MAX_BYTES,
} from '../src/delegation-runtime.js';
import { viewOf, artifactNoticeOf, ARTIFACT_ERROR_LABELS } from '../src/delegation-model.js';
import { createTaskTool } from '../src/delegation-tool.js';
import { FORBIDDEN } from '../src/subagent-bridge.js';

const NOW = 1_800_000_000_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const OWNER = 'openid-owner-secret-000000000001';
const ROOM = 'room-1';
const SID = 'sid-1';
const SCOPE = { room: ROOM, sid: SID, user: OWNER };

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'roost-filename-b4-'));
}

function makeClock(start = NOW) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setNow: (v) => { t = v; },
    advance: (ms) => { t += ms; },
    setTimeout: (fn, ms = 0) => {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    fireDue: (advance = 0) => {
      const target = t + Math.max(0, advance);
      let fired = 0;
      while (fired < 200) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
        if (!due.length) break;
        const [id, x] = due[0];
        timers.delete(id);
        t = Math.max(t, x.at);
        x.fn();
        fired += 1;
      }
      t = Math.max(t, target);
      return fired;
    },
  };
}

function cfgOn(over = {}) {
  return {
    chat: {
      tools: true,
      subagent: {
        enabled: true,
        forceDelegate: false,
        taskTimeoutMin: 30,
        maxActive: 6,
        maxActivePerUser: 4,
        resultMaxChars: 4000,
        maxTaskChars: 8000,
        noticeRetries: 3,
        dedupeWindowSec: 60,
        ...over,
      },
    },
  };
}

function makeEnv(over = {}) {
  const dir = over.dir || freshDir();
  const filesRoot = over.filesRoot !== undefined ? over.filesRoot : join(dir, 'delegation', 'files');
  const file = join(dir, 'delegation', 'tasks.json');
  const clock = over.clock || makeClock(NOW);
  const logLines = [];
  const log = {
    info: (...a) => logLines.push(['info', ...a].map(String).join(' ')),
    warn: (...a) => logLines.push(['warn', ...a].map(String).join(' ')),
    debug: (...a) => logLines.push(['debug', ...a].map(String).join(' ')),
  };
  const store = createDelegationStore({
    file,
    scope: { platform: 'qq', botId: 'bot-1', selfId: 'bot-1' },
    log,
    now: clock.now,
  });
  const calls = { start: [], dispose: [] };
  const activations = [];
  const subgen = {
    getProvider: () => ({ provider: 'spawn', continuable: true }),
    startActivation(spec) {
      calls.start.push(spec);
      let resolve;
      let reject;
      const result = new Promise((res, rej) => { resolve = res; reject = rej; });
      const activation = {
        childId: spec.childId,
        id: `act-${spec.childId}`,
        agent: { id: 'sub-agent', steer: async () => {}, cancel: () => {} },
        result,
        dispose: async () => { calls.dispose.push(spec.childId); },
        resolve,
        reject,
      };
      activations.push(activation);
      return activation;
    },
    interrupt: () => {},
    cancel: () => {},
  };
  const audits = [];
  const wakes = [];
  const sends = [];
  const cfg = over.cfg || cfgOn();
  const runtime = createDelegationRuntime({
    cfg: () => cfg,
    store,
    log,
    now: clock.now,
    wake: async (req) => { wakes.push(req); return { ok: true }; },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    hostCaps: {
      getSubagents: () => subgen,
      parentOf: () => ({ id: 'parent-agent', ctx: {}, model: { current: () => ({ model: 'm-1' }) } }),
      workRoot: () => join(dir, 'delegation'),
      ...(over.noFilesRoot ? {} : { filesRoot: () => filesRoot }),
      interruptChild: () => {},
      recordUsage: () => {},
      audit: (e) => audits.push(e),
      degradeNotice: () => {},
      sendOut: (...a) => { sends.push(['sendOut', ...a]); },
      sendFile: (...a) => { sends.push(['sendFile', ...a]); },
      qq_send_file: (...a) => { sends.push(['qq_send_file', ...a]); },
    },
  });
  runtime.load();
  return {
    dir, filesRoot, file, clock, runtime, activations, calls, sends, audits, wakes, logLines, cfg, store,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} },
  };
}

function startInput(over = {}) {
  return {
    goal: '把报告写出来并核对',
    room: ROOM,
    sid: SID,
    user: OWNER,
    rank: 5,
    bucket: 'owner',
    chatKind: 'c2c',
    sessionKey: ROOM,
    login: 'bot-1',
    botId: 'bot-1',
    platform: 'qq',
    scope: 'host',
    filename: '',
    ...over,
  };
}

async function startAndRun(env, over = {}) {
  const r = env.runtime.start(startInput(over));
  assert.equal(r.ok, true, JSON.stringify(r));
  await tick();
  const act = env.activations.at(-1);
  assert.ok(act, '应已启动激活');
  return { r, id: r.id, act };
}

async function completeTask(env, over = {}, text = '完成结果') {
  const { r, id, act } = await startAndRun(env, over);
  act.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] });
  await tick();
  await tick();
  return { r, id, act };
}

function artifactPathOf(env, id, name) {
  return join(env.filesRoot, id, name);
}

/* ------------------------------------------------------------------ */
/* A1 合法名落盘 + 提示/视图/脱敏                                         */
/* ------------------------------------------------------------------ */

test('A1 合法名 report.md / data.csv / 笔记.txt：内容=最终文本、0600、目录 files/<taskId>/、不泄绝对路径/正文/openid', async () => {
  for (const [i, name] of ['report.md', 'data.csv', '笔记.txt'].entries()) {
    const env = makeEnv();
    try {
      const body = `最终结果正文-#${i}-报告\n第二行 ${name}`;
      const goal = `写报告目标-${i}`;
      const { id } = await completeTask(env, { goal, filename: name }, body);
      const t = env.runtime.getTask(id);
      assert.equal(t.state, 'completed', `${name} 任务应成功`);
      assert.equal(t.error, null);
      const rel = `delegation/files/${id}/${name}`;
      assert.deepEqual(t.artifact, {
        filename: name,
        bytes: Buffer.byteLength(body, 'utf8'),
        at: NOW,
        path: rel,
      });
      const abs = artifactPathOf(env, id, name);
      assert.equal(existsSync(abs), true, `${name} 应落盘`);
      assert.equal(readFileSync(abs, 'utf8'), body, '落盘内容=通过校验的最终文本');
      if (process.platform !== 'win32') {
        assert.equal(statSync(abs).mode & 0o777, 0o600, '文件 0600');
        assert.equal(statSync(join(env.filesRoot, id)).mode & 0o777, 0o700, '任务目录 0700');
      }
      assert.equal(t.artifactError, undefined);

      // viewOf：只透出 path/filename/bytes，不含 at、绝对路径、openid、正文
      const v = viewOf(t);
      assert.deepEqual(v.artifact, { path: rel, filename: name, bytes: Buffer.byteLength(body, 'utf8') });
      assert.equal(Object.hasOwn(v, 'artifactError'), false);
      assert.equal(Object.hasOwn(v.artifact, 'at'), false, 'viewOf 不透出内部 at');
      const vj = JSON.stringify(v);
      for (const secret of [env.dir, env.filesRoot, abs, body, goal, OWNER]) {
        assert.equal(vj.includes(secret), false, `viewOf 不应含 ${secret}`);
      }

      // 台账落盘字段只有相对路径
      const saved = JSON.parse(readFileSync(env.file, 'utf8')).tasks.find((x) => x.id === id);
      assert.equal(saved.artifact.path, rel);
      // 台账 artifact 字段只有相对路径（注：任务既有 cwd/workdir 为 host 档工作目录，按设计是 dataDir 下的绝对路径，不属本线 artifact 字段）
      assert.equal(JSON.stringify(saved.artifact).includes(env.dir), false, '台账 artifact 不含 dataDir 绝对路径');
      assert.equal(Object.hasOwn(saved, 'artifactError'), false, '成功时台账无 artifactError');

      // 日志/审计不泄路径、正文、文件名
      const logBlob = env.logLines.join('\n');
      const auditBlob = JSON.stringify(env.audits);
      for (const secret of [env.filesRoot, env.dir, abs, body, name, OWNER]) {
        assert.equal(logBlob.includes(secret), false, `日志不应含 ${secret}`);
        assert.equal(auditBlob.includes(secret), false, `审计不应含 ${secret}`);
      }

      // status / accept / review 给相对路径 + qq_send_file 提示
      const expected = `结果文件已落盘：${rel}（可用 qq_send_file 发送或手动取用）`;
      assert.equal(artifactNoticeOf(t), expected);
      const st = env.runtime.status({ id, scope: SCOPE });
      assert.equal(st.ok, true);
      assert.ok(st.message.includes(expected), `status 应追加落盘提示：${st.message}`);
      assert.equal(st.message.includes(env.dir), false, 'status 不含绝对路径');
      const stList = env.runtime.status({ scope: SCOPE });
      assert.ok(stList.message.includes(expected), '列表 status 同样提示');
      const acc = env.runtime.accept({ id, scope: SCOPE });
      assert.equal(acc.ok, true);
      assert.ok(acc.message.includes(`已记录验收 ${id}`));
      assert.ok(acc.message.includes(expected), `accept 应追加落盘提示：${acc.message}`);
      const rp = buildReviewPrompt(t);
      assert.ok(rp.includes(expected), 'review 提示应告知相对路径');
      assert.equal(rp.includes(env.dir), false, 'review 提示不含绝对路径');
      const payload = JSON.parse(rp.split('\n').at(-1));
      assert.deepEqual(payload.artifact, { path: rel, filename: name, bytes: Buffer.byteLength(body, 'utf8') });
      assert.equal(payload.artifactError, '');
    } finally { env.cleanup(); }
  }
});

test('A1b 落盘的是截断后的最终文本（resultMaxChars 生效后），且已验收再读仍带提示', async () => {
  const env = makeEnv({ cfg: cfgOn({ resultMaxChars: 200 }) });
  try {
    const longText = 'A'.repeat(1000);
    const { id } = await completeTask(env, { filename: 'long.txt' }, longText);
    const t = env.runtime.getTask(id);
    assert.equal(t.state, 'completed');
    assert.ok(t.result.length < longText.length && t.result.length > 0, '结果先按上限截断');
    const abs = artifactPathOf(env, id, 'long.txt');
    assert.equal(readFileSync(abs, 'utf8'), t.result, '文件内容=截断后的最终文本');
    assert.equal(t.artifact.bytes, Buffer.byteLength(t.result, 'utf8'));
    const acc1 = env.runtime.accept({ id, scope: SCOPE });
    assert.ok(acc1.message.includes(`结果文件已落盘：delegation/files/${id}/long.txt`));
    const acc2 = env.runtime.accept({ id, scope: SCOPE });
    assert.equal(acc2.ok, true);
    assert.ok(acc2.message.includes(`delegation/files/${id}/long.txt`), '重复验收也带相对路径提示');
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* A2 非法名矩阵                                                         */
/* ------------------------------------------------------------------ */

test('A2 非法名矩阵：全部不写盘、任务仍 done、artifactError=invalid-name、提示中文原因', async () => {
  const invalid = [
    '../x.txt', 'a/b.txt', 'a\\b.txt', 'C:x.txt', 'C:\\x.txt',
    'CON.txt', 'con.md', 'PRN.txt', 'AUX.txt', 'NUL.csv', 'COM1.txt', 'LPT9.md',
    'a', 'x.exe', 'a b.txt', 'a\tb.txt', 'a\nb.txt', 'a\u0000.txt',
    'x'.repeat(61) + '.txt', 'a.txt.', '.hidden.txt', 'a..b.txt', '中文 .txt', 'x'.repeat(64) + '.md',
    'a.pdf', 'a.tar.gz',
  ];
  for (const name of invalid) {
    const r = validateArtifactFilename(name);
    assert.equal(r.ok, false, `validate 应拒 ${JSON.stringify(name)}`);
    assert.equal(r.reason, 'invalid-name');
  }
  // 合法的边界样例
  for (const name of ['REPORT.MD', 'a-b_c.1.csv', '笔记.txt', 'x'.repeat(60) + '.md']) {
    assert.equal(validateArtifactFilename(name).ok, true, `validate 应放 ${name}`);
  }

  const env = makeEnv();
  try {
    for (const [i, name] of invalid.entries()) {
      const { id } = await completeTask(env, { goal: `非法名-${i}`, filename: name }, `不该落盘-${i}`);
      const t = env.runtime.getTask(id);
      assert.equal(t.state, 'completed', `${JSON.stringify(name)} 任务仍应 done`);
      assert.equal(t.error, null);
      assert.equal(t.artifact, undefined, `${JSON.stringify(name)} 不应有 artifact`);
      assert.equal(t.artifactError, 'invalid-name', `${JSON.stringify(name)} 记 invalid-name`);
      assert.equal(existsSync(env.filesRoot), false, '整个 files 目录都不应创建');
      const v = viewOf(t);
      assert.equal(v.artifact, undefined);
      assert.equal(v.artifactError, 'invalid-name');
      assert.ok(env.runtime.status({ id, scope: SCOPE }).message.includes('未落盘：文件名不合法'));
      assert.ok(env.runtime.accept({ id, scope: SCOPE }).message.includes('未落盘：文件名不合法'));
      const rp = buildReviewPrompt(t);
      assert.ok(rp.includes('结果文件未落盘：文件名不合法'));
      assert.equal(rp.includes(env.dir), false);
    }
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* A3 不覆盖                                                             */
/* ------------------------------------------------------------------ */

test('A3 已存在同名文件：不覆盖（旧内容不变）、artifactError=file-exists、任务仍 done', async () => {
  const env = makeEnv();
  try {
    const { r, id } = await startAndRun(env, { filename: 'report.md' });
    assert.equal(r.ok, true);
    const dir = join(env.filesRoot, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const abs = join(dir, 'report.md');
    writeFileSync(abs, 'OLD-CONTENT', { mode: 0o600 });
    env.activations.at(-1).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'NEW-RESULT' }] });
    await tick(); await tick();
    const t = env.runtime.getTask(id);
    assert.equal(t.state, 'completed', '落盘失败不改任务成功终态');
    assert.equal(t.result, 'NEW-RESULT');
    assert.equal(t.artifact, undefined);
    assert.equal(t.artifactError, 'file-exists');
    assert.equal(readFileSync(abs, 'utf8'), 'OLD-CONTENT', '旧文件内容不变');
    const st = env.runtime.status({ id, scope: SCOPE });
    assert.ok(st.message.includes('未落盘：同名文件已存在'));
    assert.equal(st.message.includes('NEW-RESULT'), true, '结果正文仍作为任务结果展示（既有行为）');
    const rp = buildReviewPrompt(t);
    assert.ok(rp.includes('结果文件未落盘：同名文件已存在'));
    const payload = JSON.parse(rp.split('\n').at(-1));
    assert.equal(payload.artifact, null);
    assert.equal(payload.artifactError, 'file-exists');
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* A4 超限 2MB                                                           */
/* ------------------------------------------------------------------ */

test('A4 超过 2MB 拒写（too-large）、不建目录不留半成品；恰好 2MB 可写', () => {
  const dir = freshDir();
  try {
    const filesRoot = join(dir, 'delegation', 'files');
    const taskId = 'abcdef123456';
    const big = 'A'.repeat(ARTIFACT_MAX_BYTES + 1);
    const r = writeDelegationArtifact({ filesRoot, taskId, filename: 'big.txt', text: big, now: NOW });
    assert.deepEqual(r, { ok: false, reason: 'too-large' });
    assert.equal(existsSync(join(filesRoot, taskId)), false, '超限不应创建任务目录/文件');
    assert.equal(existsSync(join(filesRoot, taskId, 'big.txt')), false);
    // 恰好 2MB 边界允许
    const exact = 'B'.repeat(ARTIFACT_MAX_BYTES);
    const ok = writeDelegationArtifact({ filesRoot, taskId, filename: 'big.txt', text: exact, now: NOW });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.artifact.bytes, ARTIFACT_MAX_BYTES);
    assert.equal(statSync(join(filesRoot, taskId, 'big.txt')).size, ARTIFACT_MAX_BYTES);
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(filesRoot, taskId, 'big.txt')).mode & 0o777, 0o600);
    }
  } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
});

/* ------------------------------------------------------------------ */
/* A5 符号链接 / 越界                                                    */
/* ------------------------------------------------------------------ */

test('A5 符号链接目录/文件拒绝（root/taskDir/target），外部不受影响', async (t) => {
  // 5a 任务目录是 junction（指向外部）→ 运行时应记录 symlink 且不写外部
  const env = makeEnv();
  try {
    const outside = join(env.dir, 'outside-task');
    mkdirSync(outside, { recursive: true });
    const { r, id } = await startAndRun(env, { filename: 'leak.md' });
    assert.equal(r.ok, true);
    mkdirSync(env.filesRoot, { recursive: true, mode: 0o700 });
    let made = false;
    try {
      symlinkSync(outside, join(env.filesRoot, id), 'junction');
      made = true;
    } catch { /* 环境不支持 junction */ }
    if (made) {
      assert.equal(lstatSync(join(env.filesRoot, id)).isSymbolicLink(), true);
      env.activations.at(-1).resolve({ stopReason: 'completed', output: [{ type: 'text', text: '机密正文' }] });
      await tick(); await tick();
      const task = env.runtime.getTask(id);
      assert.equal(task.state, 'completed', '符号链接拒绝后任务仍 done');
      assert.equal(task.artifact, undefined);
      assert.equal(task.artifactError, 'symlink');
      assert.equal(existsSync(join(outside, 'leak.md')), false, '不得写到 junction 外部');
      assert.ok(env.runtime.status({ id, scope: SCOPE }).message.includes('未落盘：目标是符号链接'));
    } else {
      t.diagnostic('环境不支持 junction，跳过运行期 taskDir 符号链接子项');
    }
  } finally { env.cleanup(); }

  // 5b root 自身是符号链接 → 直接 writer 拒绝
  const env2 = makeEnv();
  try {
    const outsideRoot = join(env2.dir, 'outside-root');
    mkdirSync(outsideRoot, { recursive: true });
    mkdirSync(join(env2.dir, 'delegation'), { recursive: true });
    let made = false;
    try {
      symlinkSync(outsideRoot, env2.filesRoot, 'junction');
      made = true;
    } catch { /* 忽略 */ }
    if (made) {
      const r = writeDelegationArtifact({ filesRoot: env2.filesRoot, taskId: 'abcdef123456', filename: 'x.md', text: 'x', now: NOW });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'symlink');
      assert.equal(existsSync(join(outsideRoot, 'abcdef123456')), false);
    } else {
      t.diagnostic('环境不支持 junction，跳过 root 符号链接子项');
    }
  } finally { env2.cleanup(); }

  // 5c 目标文件是符号链接 → 拒绝且不覆盖链接目标
  const env3 = makeEnv();
  try {
    const outsideFile = join(env3.dir, 'outside-target.md');
    writeFileSync(outsideFile, 'OUTSIDE-KEEP');
    const { r, id } = await startAndRun(env3, { filename: 'report.md' });
    assert.equal(r.ok, true);
    const taskDir = join(env3.filesRoot, id);
    mkdirSync(taskDir, { recursive: true, mode: 0o700 });
    let made = false;
    try {
      symlinkSync(outsideFile, join(taskDir, 'report.md'), 'file');
      made = true;
    } catch { /* Windows 无权限时可能建不了文件符号链接 */ }
    if (made) {
      env3.activations.at(-1).resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'NEW' }] });
      await tick(); await tick();
      const task = env3.runtime.getTask(id);
      assert.equal(task.state, 'completed');
      assert.equal(task.artifact, undefined);
      assert.equal(task.artifactError, 'symlink');
      assert.equal(readFileSync(outsideFile, 'utf8'), 'OUTSIDE-KEEP', '不得跟随符号链接覆盖外部文件');
    } else {
      t.diagnostic('环境不能创建文件符号链接，跳过 target symlink 子项');
    }
  } finally { env3.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* A6 非 done 终态不落盘 + 群聊/非主人 gate                               */
/* ------------------------------------------------------------------ */

test('A6 取消 / 失败 / 超时任务不落盘，也不记 artifact/artifactError', async () => {
  // 取消
  const env = makeEnv();
  try {
    const { id } = await startAndRun(env, { filename: 'cancel.md' });
    const c = env.runtime.cancel({ id, reason: '不做了', scope: SCOPE });
    assert.equal(c.ok, true);
    await tick();
    const t = env.runtime.getTask(id);
    assert.equal(t.state, 'cancelled');
    assert.equal(t.artifact, undefined);
    assert.equal(t.artifactError, undefined);
    assert.equal(existsSync(env.filesRoot), false, '取消不建 files 目录');

    // 失败（stopReason 非 completed）
    const f = await startAndRun(env, { goal: '失败任务', filename: 'fail.md' });
    env.activations.at(-1).resolve({ stopReason: 'error', error: 'boom' });
    await tick(); await tick();
    const tf = env.runtime.getTask(f.id);
    assert.equal(tf.state, 'failed');
    assert.equal(tf.artifact, undefined);
    assert.equal(tf.artifactError, undefined);
    assert.equal(existsSync(env.filesRoot), false, '失败不落盘');

    // 超时
    const to = await startAndRun(env, { goal: '超时任务', filename: 'timeout.md' });
    assert.equal(to.r.ok, true);
    env.clock.advance(30 * 60_000 + 1000);
    env.clock.fireDue(0);
    await tick();
    const tt = env.runtime.getTask(to.id);
    assert.equal(tt.state, 'timeout');
    assert.equal(tt.artifact, undefined);
    assert.equal(tt.artifactError, undefined);
    assert.equal(existsSync(env.filesRoot), false, '超时不落盘');
  } finally { env.cleanup(); }
});

test('A6b 群聊/非主人被工具 gate 拦下：不派发、不落盘、无 artifact', async () => {
  const env = makeEnv();
  try {
    const tool = createTaskTool({
      runtime: env.runtime,
      cfgOf: () => env.cfg,
      actorOf: () => ({
        sid: SID, room: ROOM, sessionKey: ROOM, kind: 'group', chatKind: 'group',
        user: OWNER, bucket: 'owner', rank: 0, login: 'bot-1',
        fromVerifiedTextMessage: true, agent: null, review: null,
      }),
    });
    const g = await tool.execute({ action: 'start', goal: '群聊派活', filename: 'group.md' });
    assert.equal(g.ok, false);
    assert.equal(g.code, FORBIDDEN);
    const memberTool = createTaskTool({
      runtime: env.runtime,
      cfgOf: () => env.cfg,
      actorOf: () => ({
        sid: SID, room: ROOM, sessionKey: ROOM, kind: 'c2c', chatKind: 'c2c',
        user: 'member-user', bucket: 'member', rank: 5, login: 'bot-1',
        fromVerifiedTextMessage: true, agent: null, review: null,
      }),
    });
    const m = await memberTool.execute({ action: 'start', goal: '非主人派活', filename: 'member.md' });
    assert.equal(m.ok, false);
    assert.equal(m.code, FORBIDDEN);
    assert.equal(env.calls.start.length, 0, '未派发子任务');
    assert.equal(env.runtime.listTasks().length, 0);
    assert.equal(existsSync(env.filesRoot), false);
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* A7 rework 各自目录不遮挡                                              */
/* ------------------------------------------------------------------ */

test('A7 rework：新 taskId 独立目录写同名文件，旧 task 文件不被覆盖', async () => {
  const env = makeEnv();
  try {
    const first = await completeTask(env, { goal: '初版', filename: 'report.md' }, 'V1 内容');
    const oldAbs = artifactPathOf(env, first.id, 'report.md');
    assert.equal(readFileSync(oldAbs, 'utf8'), 'V1 内容');
    const rw = env.runtime.rework({ id: first.id, goal: '改成 V2', scope: SCOPE });
    assert.equal(rw.ok, true, JSON.stringify(rw));
    assert.notEqual(rw.id, first.id);
    await tick();
    const act = env.activations.at(-1);
    act.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'V2 内容' }] });
    await tick(); await tick();
    const t2 = env.runtime.getTask(rw.id);
    assert.equal(t2.state, 'completed');
    assert.equal(t2.filename, 'report.md');
    assert.equal(t2.artifact.path, `delegation/files/${rw.id}/report.md`);
    const newAbs = artifactPathOf(env, rw.id, 'report.md');
    assert.equal(readFileSync(newAbs, 'utf8'), 'V2 内容');
    assert.equal(readFileSync(oldAbs, 'utf8'), 'V1 内容', '旧任务文件保持不变');
    assert.notEqual(t2.artifact.path, env.runtime.getTask(first.id).artifact.path);
  } finally { env.cleanup(); }
});

/* ------------------------------------------------------------------ */
/* A8 workspace 档 + 不自动发送                                          */
/* ------------------------------------------------------------------ */

test('A8 workspace 档同样只落本机；全程不调用 sendOut / sendFile / qq_send_file', async () => {
  const env = makeEnv();
  try {
    const { id } = await completeTask(env, {
      scope: 'workspace', agentPreset: 'roost-subagent-workspace', filename: 'notes.md',
    }, 'workspace 结果');
    const t = env.runtime.getTask(id);
    assert.equal(t.scope, 'workspace');
    assert.equal(t.state, 'completed');
    assert.equal(readFileSync(artifactPathOf(env, id, 'notes.md'), 'utf8'), 'workspace 结果');
    assert.equal(existsSync(join(env.dir, 'delegation', id)), false, 'workspace 不建任务 cwd 目录');
    // 提示/状态/验收/通知走一遍也不触发任何发送
    env.runtime.status({ id, scope: SCOPE });
    env.runtime.status({ scope: SCOPE });
    env.runtime.accept({ id, scope: SCOPE });
    buildReviewPrompt(t);
    env.clock.fireDue(10_000);
    await tick(); await tick();
    assert.deepEqual(env.sends, [], '不得自动调用 sendOut/sendFile/qq_send_file');
    const code = readFileSync(join(process.cwd(), 'src', 'delegation-runtime.js'), 'utf8');
    assert.equal(/sendOut\s*\(|sendFile\s*\(|qq_send_file\s*\(/.test(code), false, '运行时模块无发送调用');
  } finally { env.cleanup(); }
});

test('A9 无 filesRoot 配置时不落盘（no-root）且错误枚举有中文说明；写入器直接测试覆盖多种拒绝原因', async () => {
  const env = makeEnv({ noFilesRoot: true });
  try {
    const { id } = await completeTask(env, { filename: 'report.md' }, '结果');
    const t = env.runtime.getTask(id);
    assert.equal(t.state, 'completed');
    assert.equal(t.artifact, undefined);
    assert.equal(t.artifactError, 'no-root');
    assert.equal(ARTIFACT_ERROR_LABELS['no-root'], '未配置文件存储目录');
    assert.ok(env.runtime.status({ id, scope: SCOPE }).message.includes('未落盘：未配置文件存储目录'));
  } finally { env.cleanup(); }

  const dir = freshDir();
  try {
    const filesRoot = join(dir, 'files');
    // taskId 穿越/非法
    for (const tId of ['../evil', 'a/b', 'a.b', '', 'x'.repeat(65)]) {
      const r = writeDelegationArtifact({ filesRoot, taskId: tId, filename: 'a.md', text: 'x', now: NOW });
      assert.equal(r.ok, false);
      assert.equal(['invalid-task-id'].includes(r.reason), true, `taskId=${JSON.stringify(tId)} -> ${r.reason}`);
    }
    // 空 root
    const nr = writeDelegationArtifact({ filesRoot: '', taskId: 'abcdef123456', filename: 'a.md', text: 'x', now: NOW });
    assert.deepEqual(nr, { ok: false, reason: 'no-root' });
    // 任务目录位置被普通文件占用 → unsafe-dir
    mkdirSync(filesRoot, { recursive: true });
    writeFileSync(join(filesRoot, 'abcdef123456'), 'i am a file');
    const ud = writeDelegationArtifact({ filesRoot, taskId: 'abcdef123456', filename: 'a.md', text: 'x', now: NOW });
    assert.deepEqual(ud, { ok: false, reason: 'unsafe-dir' });
  } finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
});
