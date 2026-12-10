/**
 * A4（018）：恢复失败时**反序回滚**，不留半新半旧的数据目录。
 *
 * 全部用临时目录 + 注入 `moveImpl`，不起服务：
 *  · 注入点只在 `applyPendingRestore` 的替换循环里（生产默认就是 `move`），
 *    所以「替换到一半失败」能稳定复现，不用真去制造磁盘满 / 文件占用；
 *  · **T1 不注入任何东西**，走的就是生产路径——它是「成功路径没被碰坏」的
 *    唯一证据，只跑失败路径等于没验正常路径。
 *
 * 关于 `keepOld()`：它在替换开始前就把**所有**旧文件挪进 `pre-restore-<ts>/`，
 * 所以「第 N 个替换失败」之后，数据目录里第 N 个及之后的文件其实**不存在**
 * （旧内容在 keep 里）。回滚要连这些一起搬回去，否则失败后目录是缺文件的。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as backup from '../src/backup.js';

const { createBackup, stageRestore, pendingRestore, shouldSkip } = backup;
const fixedNow = new Date('2026-12-10T02:00:00.000Z');

/** 生产 `move` 的同款语义：rename 失败（跨盘）退化成 copy + 删。测试里当直通用。 */
function realMove(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    copyFileSync(from, to);
    rmSync(from, { force: true });
  }
}

/**
 * 可注入的 mover：`fail(from, to, n)` 返回字符串就抛（n 从 1 起）。
 * `calls` 留着给「反序」断言用——终点在 `.restore/` 里的那次就是「新内容退回暂存」。
 */
function mover(fail = () => '') {
  const calls = [];
  const fn = (from, to) => {
    calls.push({ from, to });
    const why = fail(from, to, calls.length);
    if (why) throw new Error(why);
    realMove(from, to);
  };
  fn.calls = calls;
  return fn;
}

const base = (p) => p.replace(/\\/g, '/').split('/').pop();
const inStage = (p) => p.replace(/\\/g, '/').includes('/.restore/');
const inKeep = (p) => p.replace(/\\/g, '/').includes('/pre-restore-');

/**
 * 造一对目录：`src` 是「备份里那份新内容」，`root` 是「当前数据目录（旧内容）」。
 * 导出 → 暂存，回到「下次启动就该换上去」的状态。
 */
function scene(t, { srcConfig, rootConfig } = {}) {
  const dirs = [];
  const mk = (prefix) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  const src = mk('roost-rb-src-');
  const root = mk('roost-rb-root-');
  const out = mk('roost-rb-zip-');
  t.after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const ctx = { src, root };
  const cfg = (v) => JSON.stringify((typeof v === 'function' ? v(ctx) : v) ?? { server: { port: 17321 } });
  writeFileSync(join(src, 'config.json'), cfg(srcConfig));
  writeFileSync(join(src, 'f1.txt'), 'NEW-1');
  writeFileSync(join(src, 'f2.txt'), 'NEW-2');
  writeFileSync(join(src, 'f3.txt'), 'NEW-3');

  writeFileSync(join(root, 'config.json'), cfg(rootConfig));
  writeFileSync(join(root, 'f1.txt'), 'OLD-1');
  writeFileSync(join(root, 'f2.txt'), 'OLD-2');
  writeFileSync(join(root, 'f3.txt'), 'OLD-3');

  const exp = createBackup({ root: src, out, now: fixedNow });
  stageRestore({ zip: exp.file, root });
  assert.ok(existsSync(join(root, '.restore')), '前置：暂存已就绪');
  return { src, root, zip: exp.file };
}

const run = (root, opts = {}) => backup.applyPendingRestore({ root, ...opts });
const catchIt = (fn) => {
  try { fn(); } catch (e) { return e; }
  return null;
};
const text = (root, name) => readFileSync(join(root, name), 'utf8');
const marker = (root) => JSON.parse(readFileSync(join(root, '.restore-failed.json'), 'utf8'));

test('T1 正常恢复：新内容就位、旧文件进 pre-restore、.restore 与 pending 都清', (t) => {
  const { root } = scene(t);
  /** 不传 moveImpl：走的就是生产路径，这条是「成功路径零变化」的证据 */
  const r = run(root, { now: 1700000000000 });

  assert.equal(r.applied, 4, 'config.json + f1/f2/f3');
  assert.equal(text(root, 'f1.txt'), 'NEW-1');
  assert.equal(text(root, 'f2.txt'), 'NEW-2');
  assert.equal(text(root, 'f3.txt'), 'NEW-3');
  assert.ok(r.kept && r.kept.includes('pre-restore-1700000000000'), '旧文件要能找回');
  assert.equal(readFileSync(join(r.kept, 'f1.txt'), 'utf8'), 'OLD-1');
  assert.equal(pendingRestore(root), null, 'pending 要清');
  assert.ok(!existsSync(join(root, '.restore')), '暂存要清');
  assert.ok(!existsSync(join(root, '.restore-failed.json')), '成功路径不该留失败标记');
});

test('T2 第 3 个文件替换失败 → 已替换的按反序回滚，目录回到恢复前', (t) => {
  const { root } = scene(t);
  /** 按调用序号失败（不按文件名）：`keepOld` 走的是真 `move`，不计入 `calls` */
  const mv = mover((from, to, n) => (n === 3 ? '磁盘满' : ''));

  const err = catchIt(() => run(root, { now: 1700000000100, moveImpl: mv }));
  assert.ok(err, '替换失败必须抛错，不能静默');

  const m = /已替换 (\d+) 个，已回滚 (\d+) \/ 待回滚 (\d+)/.exec(err.message);
  assert.ok(m, `错误里要写清进度：${err.message}`);
  assert.equal(Number(m[1]), 2, '第 3 个失败 → 前 2 个已替换');
  assert.equal(Number(m[2]), Number(m[1]), '已替换的都要回滚成功');
  assert.equal(Number(m[3]), 0, '这轮不该有残留');

  // 内容 = 恢复前（含失败的那个，别留半截）
  assert.equal(text(root, 'f1.txt'), 'OLD-1');
  assert.equal(text(root, 'f2.txt'), 'OLD-2');
  assert.equal(text(root, 'f3.txt'), 'OLD-3');
  // 失败后不可重跑、不留暂存
  assert.equal(pendingRestore(root), null);
  assert.ok(!existsSync(join(root, '.restore')));

  // 反序：新内容退回暂存的顺序，必须是「已替换顺序」的倒序
  const appliedOrder = mv.calls.filter((c) => inStage(c.from)).map((c) => base(c.to)).slice(0, -1);
  const backOrder = mv.calls.filter((c) => inStage(c.to)).map((c) => base(c.to));
  assert.equal(appliedOrder.length, 2, '前置：确实替换了 2 个才失败');
  assert.deepEqual(backOrder, appliedOrder.slice().reverse(), '回滚必须反序（最后动的先还原）');
});

test('T3 回滚时再失败一个 → 不崩、错误带进度、失败标记里有残留清单', (t) => {
  const { root } = scene(t);
  /** 第 3 次替换失败；回滚时让「最后替换的那个」的旧文件搬不回去 */
  const lastApplied = () => base(mv.calls[2].to);
  const mv = mover((from, to, n) => {
    if (n === 3) return '磁盘满';
    if (inKeep(from) && base(from) === lastApplied()) return '文件被占用';
    return '';
  });

  const err = catchIt(() => run(root, { now: 1700000000200, moveImpl: mv }));
  assert.ok(err, '必须抛错');
  const m = /已回滚 (\d+) \/ 待回滚 (\d+)/.exec(err.message);
  assert.ok(m, err.message);
  assert.equal(Number(m[2]), 1, '回滚失败的那个要计入待回滚');
  const stuckRel = base(mv.calls[2].to);
  assert.match(err.message, new RegExp(stuckRel.replaceAll('.', '\\.')), '错误里要点出回滚失败的文件');

  const info = marker(root);
  assert.ok(Array.isArray(info.residual) && info.residual.length === 1, '标记里要有残留清单');
  assert.ok(info.residual.some((x) => String(x).includes(stuckRel)));
  assert.equal(typeof info.at, 'number', '标记里要有时间');
  assert.ok(info.error, '标记里要有原始错误');
  assert.equal(typeof backup.failedRestore, 'function', '要有只读读取函数给面板用');
  assert.deepEqual(backup.failedRestore(root), info, 'failedRestore 读到的就是这份');

  // 有残留 → 暂存与 pending 都保留（人工介入），但**不许自动重跑**
  assert.ok(existsSync(join(root, '.restore')), '有残留时暂存要保留');
  assert.ok(pendingRestore(root), '有残留时 pending 要保留');
  assert.deepEqual(run(root, { now: 1700000000201 }), { applied: 0, kept: null }, '残留态不许重跑');
  assert.ok(!existsSync(join(root, stuckRel)), '没重跑，残留的那个还是缺的');
});

test('T4 回滚干净后 pendingRestore() 为 null（不可重跑），.restore 不残留', (t) => {
  const { root } = scene(t);
  const mv = mover((from, to, n) => (n === 2 ? '磁盘满' : ''));

  assert.throws(() => run(root, { now: 1700000000300, moveImpl: mv }), /恢复失败/);
  assert.equal(pendingRestore(root), null, '失败后 pending 必须清掉，否则下次启动会再跑一遍');
  assert.ok(!existsSync(join(root, '.restore')), '回滚干净后暂存不残留');
  assert.ok(existsSync(join(root, '.restore-failed.json')), '但要留下失败标记给面板');
  assert.deepEqual(run(root, { now: 1700000000301 }), { applied: 0, kept: null }, '没有 pending，不可重跑');
  assert.equal(text(root, 'f1.txt'), 'OLD-1', '失败后目录内容 = 恢复前');
  assert.equal(text(root, 'f2.txt'), 'OLD-2');
  assert.equal(text(root, 'f3.txt'), 'OLD-3');
});

test('T5 失败后 config.json 的旧路径仍是原样（改写只在全部替换成功后）', (t) => {
  /**
   * 「备份来自另一台机器」：包里的 config.json 记着 `src` 的绝对路径。
   * 路径改写（`pending.dataDir` → 当前 root）现在就在替换循环之后，所以失败时
   * 本来就不会执行 —— **修前就绿**，这条是「确认现状」而不是「修缺陷」。
   * 它守的是：别把改写提前到循环里、也别塞进回滚分支。
   */
  const { root, src } = scene(t, {
    srcConfig: ({ src: s }) => ({ gptSovits: { dir: join(s, 'gpt') } }),
    rootConfig: ({ src: s }) => ({ gptSovits: { dir: join(s, 'gpt') } }),
  });
  const before = text(root, 'config.json');
  const mv = mover((from, to, n) => (n === 3 ? '磁盘满' : ''));

  assert.ok(catchIt(() => run(root, { now: 1700000000400, moveImpl: mv })), '要先真的失败');

  const after = JSON.parse(text(root, 'config.json'));
  assert.equal(after.gptSovits.dir, join(src, 'gpt'), '旧路径不能被改写成当前数据目录');
  assert.ok(!after.gptSovits.dir.includes(root), '当前目录的路径不该出现在 config.json 里');
  assert.equal(text(root, 'config.json'), before, '失败后 config.json 逐字节回到恢复前');
});

test('T6 .restore-failed.json 不进下一次备份（shouldSkip）', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roost-rb-skip-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  writeFileSync(join(root, 'config.json'), '{}');
  writeFileSync(join(root, 'f1.txt'), 'x');
  writeFileSync(join(root, '.restore-failed.json'), JSON.stringify({ at: 1, error: 'e', residual: [] }));

  assert.equal(shouldSkip('.restore-failed.json'), true, '失败标记不能被打进包');
  assert.equal(shouldSkip('.restore-failed.json.bak'), false, '精确/前缀匹配，别误伤同名开头');

  const exp = createBackup({ root, out: join(root, 'backups'), now: fixedNow });
  assert.equal(exp.files, 2, '只有 config.json + f1.txt，失败标记不该进包');
});
