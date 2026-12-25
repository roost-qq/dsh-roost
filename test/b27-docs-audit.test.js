/**
 * 批 27 · 256 线 · 文档体检修复回归（对应 253 报告 P1/P2/P3）。
 *
 * 这些断言只读仓库里的文档与生成器产物，不依赖外部网络：
 *  - 逐条钉住 253 报告里的关键修复点；
 *  - 另做本地相对链接 / 锚点 / 表格列数 / 行尾基础检查（脚本内实现，不引依赖）。
 *
 * 跑法：node --test test/b27-docs-audit.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAX_BODY_BYTES } from '../src/api-v1.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const README = read('README.md');
const CONTRIBUTING = read('CONTRIBUTING.md');
const NOTICES = read('THIRD-PARTY-NOTICES.md');
const MANUAL = read('docs/USER-MANUAL.md');
const API = read('docs/API.md');
const LAYERS = read('docs/上下文分层.md');
const ACCESS = read('docs/接入说明.md');
const AUTOTELIC = read('docs/自驱引擎.md');
const EXT_GUIDE = read('docs/写一个扩展.md');
const IMAGES = read('docs/images/README.md');

/** 取两个标记之间的正文（找不到标记直接报错，避免静默空段）。 */
function between(text, start, end) {
  const a = text.indexOf(start);
  assert.notEqual(a, -1, `找不到起始标记：${start}`);
  const b = text.indexOf(end, a + start.length);
  assert.notEqual(b, -1, `找不到结束标记：${end}`);
  return text.slice(a + start.length, b);
}

test('B27-1 README 特性表行数与「36 条特性」一致，且补齐撤回/引用回复/官方图文卡片', () => {
  const section = between(README, '## 特性', '36 条特性');
  const rows = section.split('\n').filter((l) => l.startsWith('|'));
  const dataRows = rows.slice(2); // 去掉表头与分隔行
  assert.equal(dataRows.length, 36, 'README 特性表应有 36 行');
  assert.ok(README.includes('36 条特性'), 'README 应写「36 条特性」');
  for (const kw of ['撤回', '引用回复', '官方图文卡片']) {
    assert.ok(dataRows.some((r) => r.includes(kw)), `README 特性表缺「${kw}」`);
  }
});

test('B27-2 手册「特性逐条说明」与 README 特性表条数一致且补齐缺项', () => {
  const section = between(MANUAL, '## 特性逐条说明', '\n---\n');
  const bullets = section.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(bullets.length, 36, '手册特性逐条说明应有 36 条');
  for (const kw of [
    '敏感操作授权中继', '工具定义折叠', 'DSH 后台作业镜像', '按人遗忘',
    '出站近似去重', '扩展 + 可调设置', '轻量代发决断', '按群自动整理',
  ]) {
    assert.ok(bullets.some((b) => b.includes(kw)), `手册特性逐条说明缺「${kw}」`);
  }
  for (const kw of ['能撤回', '引用回复', '官方图文卡片']) {
    assert.ok(bullets.some((b) => b.includes(kw)), `手册特性逐条说明缺「${kw}」`);
  }
});

test('B27-3 README 表情包锚点改为 #表情包与图库，不再有失效的 #表情包', () => {
  const refs = README.match(/docs\/USER-MANUAL\.md#[^)\s]+/g) || [];
  assert.ok(refs.length > 0, 'README 应含指向手册的锚点链接');
  assert.ok(refs.includes('docs/USER-MANUAL.md#表情包与图库'), 'README 应指向 #表情包与图库');
  assert.ok(!README.includes('docs/USER-MANUAL.md#表情包)'), 'README 不应再有 #表情包 失效锚点');
  assert.ok(MANUAL.includes('## 表情包与图库'), '手册标题应为「表情包与图库」');
});

test('B27-4 README 不再写「面板暂时看不到队列长度」，保留内存队列说明', () => {
  assert.ok(!README.includes('面板暂时看不到队列长度'), '过期的队列长度说明应删除');
  assert.ok(!README.includes('stats() 已备好'), '过期的 stats() 说明应删除');
  assert.ok(README.includes('排队只存内存'), '应保留「排队只存内存」');
  assert.ok(README.includes('进程重启时正在排的那条会丢'), '应保留重启丢排队说明');
});

test('B27-5 README Node 徽章链接不再是占位 #', () => {
  const m = README.match(/\[!\[Node\]\([^)]+\)\]\(([^)]*)\)/) || README.match(/!\[Node\]\([^)]+\)/);
  assert.ok(m, 'README 应保留 Node 徽章');
  if (m[1] !== undefined) {
    assert.notEqual(m[1], '#', 'Node 徽章链接不应指向 #');
    assert.equal(m[1], 'package.json', 'Node 徽章链接应指向 package.json');
  }
});

test('B27-6 CONTRIBUTING 覆盖 TS 源/产物分离与现行 CI 门禁', () => {
  for (const kw of [
    'ts-src/', 'client-src/', 'npm run build:ts', 'npm run check:ts-sync',
    'tsconfig.build.json', 'tsconfig.client.json', 'npm run typecheck', 'check-lifecycle.mjs',
  ]) {
    assert.ok(CONTRIBUTING.includes(kw), `CONTRIBUTING 缺 ${kw}`);
  }
  assert.ok(!CONTRIBUTING.includes('没有构建步骤'), '不应再声称没有构建步骤');
  assert.ok(!CONTRIBUTING.includes('提 PR 前跑这五步'), '不应再写旧的「五步」标题');
  assert.ok(!CONTRIBUTING.includes('改了 `src/` 下的子模块'), '子模块说明应改为 ts-src/');
  assert.ok(!CONTRIBUTING.includes('`src/` 只准用 Node 内置模块'), '零依赖约定应指向 ts-src/');
});

test('B27-7 上下文分层登记 roost-persona-refs，901 出现三次，去掉「尚未打 tag」', () => {
  assert.ok(LAYERS.includes('roost-persona-refs'), '分段表应含 roost-persona-refs');
  assert.ok(LAYERS.includes('PERSONA_REFS_HINT'), '应写清 PERSONA_REFS_HINT 上限');
  assert.ok(LAYERS.includes('host.ts:15185'), '应登记实际位置 host.ts:15185（任务 268 后行号）');
  assert.ok(LAYERS.includes('901 出现三次'), '自检口径应改为 901 出现三次');
  assert.ok(LAYERS.includes('`autotelic-self`、`roost-stickers` 与 `roost-persona-refs`'), '应列出三段');
  assert.ok(!LAYERS.includes('尚未打 tag'), '不应再有「尚未打 tag」');
});

test('B27-8 API.md 请求体上限统一为 2 MB，不再含手写 1MB', () => {
  assert.equal(MAX_BODY_BYTES, 2 * 1024 * 1024, 'MAX_BODY_BYTES 应为 2MB');
  const mb = String(MAX_BODY_BYTES / 1024 / 1024);
  assert.ok(API.includes(`请求体超过 ${mb} MB`), `错误码应写请求体超过 ${mb} MB`);
  assert.ok(API.includes(`的 ${mb} MB 请求体上限约束`), 'ext.data.write 应写 2 MB 请求体上限');
  assert.ok(API.includes('≤512KB'), 'ext.data.write 仍应保留 512KB 限制');
  assert.ok(!API.includes('请求体超过 1 MB'), 'API.md 不应再有手写 1 MB 错误码');
  assert.ok(!API.includes('的 1MB 请求体上限约束'), 'API.md 不应再有 1MB 请求体上限');
  const hooks = read('src/ext-api-hooks.js');
  assert.ok(hooks.includes('MAX_BODY_BYTES = 2MB'), 'ext-api-hooks 注释应同步 2MB');
  assert.ok(!hooks.includes('MAX_BODY_BYTES = 1MB'), 'ext-api-hooks 注释不应残留 1MB');
});

test('B27-9 API.md 未接线 0 条时不再输出「已预留路由与鉴权……只差业务实现」', () => {
  assert.ok(API.includes('当前一条都没有'), '状态列说明应保留「当前一条都没有」');
  assert.ok(!API.includes('未接线的 0 条端点'), '不应再输出「未接线的 0 条端点」');
  assert.ok(!API.includes('只差业务实现。第三方可以先按此契约开发'), '0 条时不应再输出旧模板注记');
  assert.ok(API.includes('当前没有未接线的端点'), '应输出 0 条分支的新注记');
});

test('B27-10 自驱引擎列全 13 种 kind，面板入口改为「人设 → 自驱引擎（实验）」', () => {
  for (const k of [
    'boot', 'project', 'step', 'deny', 'stuck', 'review', 'tune', 'manual',
    'dream', 'ticket', 'evidence', 'skill', 'verdict',
  ]) {
    assert.ok(AUTOTELIC.includes('`' + k + '`'), `自驱引擎文档缺 kind：${k}`);
  }
  assert.ok(AUTOTELIC.includes('共 13 种'), '应写明 kind 共 13 种');
  assert.ok(AUTOTELIC.includes('人设 → 自驱引擎（实验）'), '面板入口应为「人设 → 自驱引擎（实验）」');
  assert.ok(!AUTOTELIC.includes('主动搭话 → 07 自驱引擎'), '不应残留旧面板入口');
});

test('B27-11 自驱引擎验收测试条数按当前实测口径', () => {
  assert.ok(AUTOTELIC.includes('`test/autotelic.test.js` 39 条'), 'autotelic 测试条数应为 39');
  assert.ok(AUTOTELIC.includes('`test/routes.test.js` 169 条'), 'routes 测试条数应为 169');
  assert.ok(!AUTOTELIC.includes('38 条 + `test/routes.test.js` 133 条'), '不应残留旧条数');
});

test('B27-12 手册只读接口路径与旧版导入位置修正', () => {
  assert.ok(MANUAL.includes('GET /roost/api/tasks'), '手册应写 GET /roost/api/tasks');
  assert.ok(!MANUAL.includes('来自 `GET /tasks`'), '不应残留 GET /tasks');
  assert.ok(ACCESS.includes('面板「记忆 → 从旧版导入」'), '接入说明应改为「记忆 → 从旧版导入」');
  assert.ok(!ACCESS.includes('面板「排障 → 从旧版导入」'), '不应残留「排障 → 从旧版导入」');
});

test('B27-13 手册向导四步/六步、右键菜单去重、导航形态与 preset/测试量级修正', () => {
  assert.ok(MANUAL.includes('首次接入向导（四步）'), '应写首次接入向导四步');
  assert.ok(MANUAL.includes('侧栏「Roost → 接入」（六步一键流程）'), '应写侧栏接入六步');
  assert.ok(!MANUAL.includes('接入向导（七步一键流程）'), '不应再写七步');
  assert.ok(!MANUAL.includes('复制链接 / 在新标签页打开 / 复制链接 / 在新标签页打开'), '右键菜单不应重复两项');
  assert.ok(!MANUAL.includes('组内两行导航'), '不应再写「组内两行导航」');
  assert.ok(MANUAL.includes('组内二级页签单行导航'), '应写实际导航形态');
  assert.ok(MANUAL.includes('四档 agent preset'), 'cordis.patch.yml 应写四档 preset');
  assert.ok(MANUAL.includes('preset-roost-subagent-workspace'), '应列出子智能体 preset');
  assert.ok(!MANUAL.includes('1800+ 条测试'), '不应写死 1800+ 条测试');
  assert.ok(MANUAL.includes('全量单测'), '应改为不写死数字的「全量单测」');
});

test('B27-14 第三方声明使用 AGPL-3.0-only', () => {
  assert.ok(NOTICES.includes('AGPL-3.0-only'), 'THIRD-PARTY-NOTICES 应写 AGPL-3.0-only');
  assert.ok(!NOTICES.includes('本仓库主体为 AGPL-3.0（'), '不应残留 AGPL-3.0 简称');
});

test('B27-15 写一个扩展：入口标签与令牌注入说明与实现一致', () => {
  assert.ok(EXT_GUIDE.includes('扩展 → 已装扩展 → 「想自己写一个扩展？」'), '入口标签应为已装扩展/想自己写一个扩展？');
  assert.ok(!EXT_GUIDE.includes('扩展 → 已安装'), '不应残留旧标签「已安装」');
  assert.ok(EXT_GUIDE.includes('secrets/<id>.json'), '令牌说明应提到 secrets/<id>.json');
  assert.ok(EXT_GUIDE.includes('ROOST_API_TOKEN'), '令牌说明应提到注入 ROOST_API_TOKEN');
  assert.ok(EXT_GUIDE.includes('宿主 launcher'), '令牌说明应写明由宿主 launcher 注入');
});

test('B27-16 截图说明与 README 描述一致，252 的新图数字与文件未回退', () => {
  assert.ok(IMAGES.includes('1462×1356'), '截图说明应保留 1462×1356');
  assert.ok(IMAGES.includes('176,631 字节'), '截图说明应保留 176,631 字节');
  assert.ok(IMAGES.includes('2026-12-23'), '截图说明应保留 2026-12-23 版');
  assert.ok(IMAGES.includes('7/30/90 天用量趋势'), '截图说明应同步 7/30/90 天趋势');
  assert.ok(!IMAGES.includes('1462×1289'), '不应回退旧尺寸');
  assert.ok(!IMAGES.includes('56307'), '不应回退旧字节数');
  assert.ok(!IMAGES.includes('近 7 天用量'), '不应残留只写近 7 天的旧描述');
  assert.ok(README.includes('八格状态'), 'README 描述应为八格状态');
  const st = fs.statSync(path.join(ROOT, 'docs/images/overview.png'));
  assert.equal(st.size, 176631, 'overview.png 应为 252 更新后的 176,631 字节');
});

/** GitHub 风格 slug：小写、去标点/emoji、空格逐个转 `-`（保留中文）。 */
function slugify(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/ /g, '-');
}

function docFiles() {
  const docs = fs.readdirSync(path.join(ROOT, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`);
  return ['README.md', 'CONTRIBUTING.md', 'THIRD-PARTY-NOTICES.md', ...docs, 'docs/images/README.md'];
}

function anchorsOf(rel) {
  const set = new Set();
  for (const line of read(rel).split('\n')) {
    const m = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/);
    if (m) set.add(slugify(m[1]));
  }
  return set;
}

test('B27-17 文档本地相对链接与锚点全部有效', () => {
  const bad = [];
  const cache = new Map();
  for (const rel of docFiles()) {
    const text = read(rel);
    for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const [p, hash] = target.split('#');
      const resolved = p ? path.resolve(path.dirname(path.join(ROOT, rel)), p) : path.join(ROOT, rel);
      if (!fs.existsSync(resolved)) {
        bad.push(`${rel} → 文件不存在：${target}`);
        continue;
      }
      if (hash && resolved.endsWith('.md')) {
        const key = path.relative(ROOT, resolved).replace(/\\/g, '/');
        if (!cache.has(key)) cache.set(key, anchorsOf(key));
        let decoded = hash;
        try { decoded = decodeURIComponent(hash); } catch { /* 保留原值 */ }
        if (!cache.get(key).has(decoded)) bad.push(`${rel} → 锚点不存在：${target}`);
      }
    }
  }
  assert.deepEqual(bad, [], '存在失效的本地相对链接或锚点');
});

test('B27-18 文档表格列数一致（按转义竖线口径）', () => {
  const bad = [];
  for (const rel of docFiles()) {
    const lines = read(rel).split('\n');
    let inTable = false;
    let cols = 0;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*\|/.test(l)) {
        const cells = l.replace(/\\\|/g, '').split('|').length - 2;
        if (!inTable) {
          inTable = true;
          cols = cells;
        } else if (cells !== cols) {
          bad.push(`${rel}:${i + 1} 列数 ${cells} ≠ 表头 ${cols}`);
        }
      } else {
        inTable = false;
      }
    }
  }
  assert.deepEqual(bad, [], '存在列数不一致的 Markdown 表格');
});

test('B27-19 改动文档无 CRLF / BOM，行尾为 LF', () => {
  const files = [
    'README.md', 'CONTRIBUTING.md', 'THIRD-PARTY-NOTICES.md',
    'docs/USER-MANUAL.md', 'docs/API.md', 'docs/上下文分层.md',
    'docs/接入说明.md', 'docs/自驱引擎.md', 'docs/写一个扩展.md',
    'docs/images/README.md', 'ts-src/ext-docs.ts', 'ts-src/ext-api-hooks.ts',
    'test/b27-docs-audit.test.js',
  ];
  const bad = [];
  for (const rel of files) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) bad.push(`${rel} 含 BOM`);
    if (buf.includes(0x0d)) bad.push(`${rel} 含 CRLF/CR`);
  }
  assert.deepEqual(bad, [], '存在 BOM 或 CRLF');
});
