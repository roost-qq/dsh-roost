/**
 * 034 · 上下文分层守护：时间只给在该给的地方，order 表不许过期。
 *
 * 三条用例都对着 `docs/上下文分层.md` 的结论钉，防止「谁顺手改一行、静默失去
 * 时间感 / 表格变成第二份过期文档」：
 *
 *   D1 目的回合（主动找主人）**只有**正文这一处时间，粒度到分钟 → 必须在；
 *   D2 QQ 回合的 902 段只给「日期 + 时段」→ 一旦带上 HH:MM，system 前缀
 *      每分钟失效一次，903–910 全段跟着重算（`turn-scene.ts:79-82` 的账）；
 *   D3 文档第一节的 order 集合必须等于代码里的 order 集合，否则改提示词的人
 *      会照着一张假表选 order。
 *
 * 为什么这三条值得单独一份文件：它们守的都是**文档与代码之间**的那根线，
 * 单个模块的单测看不见（`purpose-prompt.test.js` 只断言 `/14:30/`，
 * 改成「删掉时间句但保留别处的 14:30」照样绿）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { buildPurposePrompt } from '../src/purpose-prompt.js';
import { sceneClock } from '../src/turn-scene.js';

/** 固定时刻，分钟与小时都非零，才能暴露「把分钟写进 902」这类问题 */
const NOW = new Date(2026, 0, 15, 14, 30, 0, 0).getTime();

/* ------------------------------------------------------------------ */
/* D1 目的回合：唯一时间来源必须在，且到分钟                             */
/* ------------------------------------------------------------------ */

test('D1 目的 prompt 含「现在是 YYYY-MM-DD HH:MM」', () => {
  const text = buildPurposePrompt({ now: NOW });
  assert.match(
    text,
    /现在是 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/,
    '自驱轮次不挂 902，这行是它唯一的时间来源；删了模型就没有时间感',
  );
  assert.ok(text.includes('2026-01-15 14:30'), `时间句内容不对：${text.split('\n')[1]}`);
  assert.match(text, /（周[日一二三四五六]）/, '星期也要在——「周末别催」这类设定靠它');
});

/* ------------------------------------------------------------------ */
/* D2 902 场景时间：只到时段，绝不带 HH:MM                              */
/* ------------------------------------------------------------------ */

test('D2 sceneClock 含「现在是」，但不含 HH:MM', () => {
  const t = sceneClock(NOW);
  assert.match(t, /^现在是 /, `格式变了：${t}`);
  assert.doesNotMatch(
    t,
    /\d{1,2}:\d{2}/,
    '902 是 system 段，带分钟等于每分钟换一次前缀，prompt 缓存全失效',
  );
  /** 时段粒度还在：14:30 属于「下午」 */
  assert.match(t, /1月15日 周[日一二三四五六] 下午/);
});

/* ------------------------------------------------------------------ */
/* D3 文档的 order 集合 == 代码的 order 集合                            */
/* ------------------------------------------------------------------ */

/**
 * 从文档里取 order 集合：只认**表头第一格是 `order`** 的表格。
 *
 * 这样第四节「区间 → 用途」那张表（第一格是 `906 / 906.5` 这种区间写法）
 * 不会被误当成登记表，第三节的链路表也不会。
 */
function ordersFromDoc(md) {
  const set = new Set();
  let inOrderTable = false;
  for (const raw of md.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('|')) {
      inOrderTable = false;
      continue;
    }
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (!cells.length) continue;
    if (cells[0] === 'order') {
      inOrderTable = true;
      continue;
    }
    if (!inOrderTable) continue;
    const n = Number(cells[0]);
    if (Number.isFinite(n)) set.add(n);
  }
  return set;
}

/** 从 `host.ts` 取 order 集合：只认整行就是 `order: <数字>,` 的那种（段注册） */
function ordersFromCode(src) {
  const set = new Set();
  for (const m of src.matchAll(/^\s*order:\s*(\d+(?:\.\d+)?),?\s*$/gm)) set.add(Number(m[1]));
  return set;
}

const sorted = (s) => [...s].sort((a, b) => a - b);

test('D3 order 集合：docs/上下文分层.md 与 ts-src/host.ts 相等', () => {
  const md = readFileSync(new URL('../docs/上下文分层.md', import.meta.url), 'utf8');
  const code = readFileSync(new URL('../ts-src/host.ts', import.meta.url), 'utf8');
  const doc = ordersFromDoc(md);
  const real = ordersFromCode(code);

  assert.ok(doc.size >= 10, `文档只解析出 ${doc.size} 个 order，解析逻辑可能失效了`);
  assert.ok(real.size >= 10, `代码只解析出 ${real.size} 个 order，解析逻辑可能失效了`);
  assert.deepEqual(sorted(doc), sorted(real), 'order 表与代码不一致：新增/删除段后必须同步改文档第一节');

  /** 已知重叠是**文档写明的结论**，不是漏改：906 由两段共用，906.5 紧随其后 */
  assert.ok(doc.has(906) && doc.has(906.5), '906 / 906.5 必须在表里');
  assert.ok(!doc.has(911), '910 是安全边界，不许有人在它后面加段');
});
