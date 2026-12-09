// 012：每日一页（daily journal）的写盘动作必须真的执行。
//
// 缺陷（修前）：`checkDailyReview` 里写的是
//   (autotelic.review() as any).then((r) => { … buildDailyPage … write('daily', …) })
// 但 `review()` 是**同步**函数（内部已经 `appendLedger(kind:'review')`），返回普通对象。
// 对普通对象调 `.then` 必抛 `TypeError`，被 `.catch` 吞成一条「每日复盘失败」日志：
//   · `buildDailyPage` 与 `write('daily', …)` **从未执行过** → `autotelic-journal/daily/` 恒空；
//   · 又因为「当天已有 review 行就 return」，每天第一次白跑一次，刊物永远补不上。
//
// 本文件钉两层：
//   A. `planDailyReview`（判定下沉成纯函数）五条口径 —— T1…T5；
//   B. 产物断言三条，防「纯函数对、宿主没接上」 —— P1…P3。
//
// ## 为什么用动态 import
//
// 修前 `planDailyReview` 根本不存在。静态 `import` 会让整份文件加载失败，只报一条错，
// 其余用例连跑都跑不到；动态 import 则让**每条用例各自红**（各自 `typeof` 断言失败）。
//
// ## 时区鉴别力（同 010 的写法）
//
// 「本地日期 vs UTC 日期」只在本机时区不是 UTC 时才可区分。GitHub CI 是 UTC，
// 那里任何实现都能过 —— 必须 **skip**，不能算绿。T5 先做时区判断再断言。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const p2 = (n) => String(n).padStart(2, '0');
/** 期望值自己算：本地时区的 YYYY-MM-DD（与被测实现无关） */
const localDayOf = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const utcDayOf = (d) => d.toISOString().slice(0, 10);

/**
 * 时区鉴别力：拿「本地 00:30」这个在东半球必然跨越 UTC 日界的时刻试一下。
 * 本机时区为 UTC 时两者相等 → 该用例 skip，不许当作绿。
 */
function hasTimeZonePower() {
  const probe = new Date(2026, 2, 5, 0, 30);
  return localDayOf(probe) !== utcDayOf(probe);
}
const SKIP = '本机时区为 UTC，UTC/本地无差别，此用例无鉴别力';

/**
 * 取被测纯函数。修前不存在 → 返回 undefined，让每条用例在自己的断言上红。
 * 注意：**不要**在这里调 `autotelic.review()` —— 它有副作用（会写账本）。
 */
async function loadPlan() {
  const url = new URL('../src/autotelic.js', import.meta.url);
  const mod = await import(url.href);
  return mod.planDailyReview;
}

/** 造一行账本（只喂假数据，不碰真账本文件） */
const row = (kind, at) => ({ kind, at: new Date(at).getTime() });

/* ======================= A. 纯函数 planDailyReview ======================= */

test('T1 enabled !== true → disabled，不跑', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 10, 30).getTime();
  const p = planDailyReview({ enabled: false, rows: [], now, hour: 10, batch: 3 });
  assert.equal(p.run, false);
  assert.equal(p.why, 'disabled');
  assert.equal(p.pending, 0);
  // enabled 缺省（undefined）也必须当关着
  assert.equal(planDailyReview({ rows: [], now }).why, 'disabled');
});

test('T2 当天 daily 文件已存在 → already（一天只一页）', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 23, 5).getTime();
  const rows = [row('step', new Date(2026, 2, 5, 22, 0)), row('review', new Date(2026, 2, 5, 9, 0))];
  // 014 语义变更：`already` 的判据从「账本里有 review 行」改为「当天 daily 文件已存在」。
  // 原断言（账本行 → already）会让手动复盘把当天这一页永久跳过，已在 014 修正。
  const p = planDailyReview({ enabled: true, rows, now, hour: 23, batch: 3, hasPage: true });
  assert.equal(p.run, false, '当天已经有一页了，不该再跑（哪怕到点了）');
  assert.equal(p.why, 'already');
  assert.equal(p.pending, 0);
});

test('T3 到点（getHours() === hour）→ hour', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 23, 5).getTime();
  const p = planDailyReview({ enabled: true, rows: [], now, hour: 23, batch: 3 });
  assert.equal(p.run, true, '到点就该跑，哪怕一条都没攒');
  assert.equal(p.why, 'hour');
  assert.equal(p.pending, 0);
});

test('T4 未到点但 pending >= batch → batch；batch = 0 不算攒够', async () => {
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  const now = new Date(2026, 2, 5, 10, 30).getTime();
  // 三条普通账本行、没有任何 review 行 → 上次复盘之后攒了 3 条
  const rows = [
    row('step', new Date(2026, 2, 5, 10, 0)),
    row('step', new Date(2026, 2, 5, 9, 0)),
    row('deny', new Date(2026, 2, 5, 8, 0)),
  ];
  const p = planDailyReview({ enabled: true, rows, now, hour: 23, batch: 3 });
  assert.equal(p.run, true, '攒够 3 条且未到点，也该跑');
  assert.equal(p.why, 'batch');
  assert.equal(p.pending, 3);

  // 差一条就不跑
  const p2rows = planDailyReview({ enabled: true, rows: rows.slice(0, 2), now, hour: 23, batch: 3 });
  assert.equal(p2rows.run, false, '只攒了 2 条，不够 batch=3');
  assert.equal(p2rows.why, 'not-due');
  assert.equal(p2rows.pending, 2);

  // batch = 0 = 不按条数触发，只能等 hour
  const p0 = planDailyReview({ enabled: true, rows, now, hour: 23, batch: 0 });
  assert.equal(p0.run, false, 'batch = 0 表示不按条数触发，攒再多也不该跑');
  assert.equal(p0.why, 'not-due');
});

test('T5 判定用本地日期（day 是本地那天，不是 UTC）', async (t) => {
  if (!hasTimeZonePower()) return t.skip(SKIP);
  const planDailyReview = await loadPlan();
  assert.equal(typeof planDailyReview, 'function', 'planDailyReview 未从 src/autotelic.js 导出');
  // 本地 00:30 的 review 行：UTC 口径下会落到**前一天**，本地口径下就是今天
  const at = new Date(2026, 2, 5, 0, 30);
  const now = new Date(2026, 2, 5, 9, 0).getTime();
  const p = planDailyReview({ enabled: true, rows: [row('review', at)], now, hour: 23, batch: 3 });
  assert.equal(p.day, localDayOf(new Date(now)), `day 应是本地日期，实际 ${p.day}`);
  // 鉴别力的核心：这一行的 UTC 日期与 day 不同。UTC 口径下 hasToday 会变 false
  assert.notEqual(utcDayOf(at), p.day, `本地 00:30 这一行的 UTC 日期不该等于 day（UTC ${utcDayOf(at)} vs day ${p.day}）`);
  /**
   * 014 语义变更后，账本行不再触发 `already`（判据改为「当天 daily 文件已存在」）。
   * 这里不传 `hasPage`（= false），09:00 没到 hour、只攒了 1 条 → `not-due`。
   * 原来断言的 `already` 正是 014 要反掉的语义，故同步改为 `not-due`。
   */
  assert.equal(p.run, false, '没到点、只攒了 1 条（< batch），不该跑');
  assert.equal(p.why, 'not-due');
});

/* ================= B. 产物断言：宿主真的接上了、且检查返回值 ================= */

const HOST_JS = new URL('../src/host.js', import.meta.url);
const hostSrc = readFileSync(HOST_JS, 'utf8');

test("P1 src/host.js：autotelic.review() 之后不再挂 .then(", () => {
  // 先确认调用点还在——否则下面那条「不命中」的断言是空过的
  assert.ok(hostSrc.includes('autotelic.review()'), 'src/host.js 里找不到 autotelic.review() 调用点');
  const bad = /autotelic\.review\(\)[^\n]*\.then\(/;
  const hit = hostSrc.match(bad);
  // 用 assert.ok 而不是 assert.match/equal：失败时别把整份 1MB 产物打进报告
  assert.ok(hit === null, `review() 是同步函数，不能再挂 .then：${hit && hit[0]}`);
});

test("P2 src/host.js：write('daily', …) 的返回值被检查（if (!…））", () => {
  // 容忍换行/空白，避免被 tsc 的换行策略影响
  const checked = /if\s*\(\s*!\s*autotelicJournal\.write\(\s*['"]daily['"]/;
  assert.ok(
    checked.test(hostSrc),
    "没检查 write 的返回值：write 失败返回 false 不抛，忽略返回值会静默当成功",
  );
});

test('P3 src/host.js：try/catch 仍在（「每日复盘失败」warn 作代理断言）', () => {
  assert.ok(
    hostSrc.includes('每日复盘失败'),
    '「每日复盘失败」warn 不见了：这段在 setInterval 回调里，抛出去会打断后面的心跳',
  );
});
