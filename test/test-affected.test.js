/**
 * 任务 012 · 本地受影响选测脚本（scripts/test-affected.mjs）的纯函数与模块行为断言。
 *
 * 不依赖当前工作树真实 diff：选测规则全部用合成测试全集 + 合成文本断言；
 * 只有最后一条 CLI `--list` 冒烟会真实 spawn 一次脚本（带 --files，不走 git）。
 *
 * 跑法：node --test test/test-affected.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_JOBS,
  DEFAULT_TIMEOUT,
  DEFAULT_SMOKE,
  DOC_AUDIT_TESTS,
  GENERIC_BASENAMES,
  parseArgs,
  splitFiles,
  normalizeRel,
  normalizeChangedFiles,
  classifyChange,
  logicalUnit,
  selectTests,
  formatSummary,
  formatList,
} from '../scripts/test-affected.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const UNIVERSE = [
  ...DEFAULT_SMOKE,
  'test/a-imports-src.test.js',
  'test/b-reads-ts.test.js',
  'test/c-reads-client.test.js',
  'test/d-unrelated.test.js',
  'test/e-self.test.js',
  'test/f-basename.test.js',
  'test/g-generic.test.js',
  'test/h-imports-index.test.js',
  'test/i-template.test.js',
];

const TEXTS = new Map([
  ['test/a-imports-src.test.js', "import { x } from '../src/x.js';\nawait import('../src/x.js');\n"],
  ['test/b-reads-ts.test.js', "const s = readFileSync(new URL('../ts-src/x.ts', import.meta.url), 'utf8');\n"],
  ['test/c-reads-client.test.js', "import '../client/client.js';\nconst s = readFileSync('client-src/client.ts', 'utf8');\n"],
  ['test/d-unrelated.test.js', "import { y } from '../src/other.js';\n"],
  ['test/e-self.test.js', '// 没有任何源码引用\n'],
  ['test/f-basename.test.js', "const s = readFileSync(join(ROOT, 'src', 'x.js'), 'utf8');\n"],
  ['test/g-generic.test.js', "const s = readFileSync(join(ROOT, 'src', 'index.js'), 'utf8');\n"],
  ['test/h-imports-index.test.js', "import '../src/index.js';\n"],
  ['test/i-template.test.js', "const h = await import(`../src/host.js?ak=${Date.now()}`);\nassert.equal(PKG.exports['.'], './src/host.js');\n"],
]);

const readText = (t) => TEXTS.get(t) ?? '';

test('TA-1 parseArgs 默认值、--files 重复/逗号/等号形态与非法参数', () => {
  const d = parseArgs([]);
  assert.equal(d.base, null);
  assert.deepEqual(d.files, []);
  assert.equal(d.filesProvided, false);
  assert.equal(d.list, false);
  assert.equal(d.full, false);
  assert.equal(d.smoke, false);
  assert.equal(d.jobs, DEFAULT_JOBS);
  assert.equal(d.timeout, DEFAULT_TIMEOUT);
  assert.equal(d.help, false);

  const a = parseArgs([
    '--base', 'origin/main',
    '--files', 'ts-src/x.ts, src/x.js',
    '--files=docs/USER-MANUAL.md',
    '--list', '--jobs', '8', '--timeout=5000',
  ]);
  assert.equal(a.base, 'origin/main');
  assert.equal(a.filesProvided, true);
  assert.deepEqual(a.files, ['docs/USER-MANUAL.md', 'src/x.js', 'ts-src/x.ts']);
  assert.equal(a.list, true);
  assert.equal(a.jobs, 8);
  assert.equal(a.timeout, 5000);

  const empty = parseArgs(['--files', '']);
  assert.equal(empty.filesProvided, true);
  assert.deepEqual(empty.files, []);

  assert.throws(() => parseArgs(['--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--jobs', '0']), /正整数/);
  assert.throws(() => parseArgs(['--timeout', 'abc']), /正整数/);
  assert.throws(() => parseArgs(['--base']), /缺少参数值/);
});

test('TA-2 splitFiles / normalizeRel / normalizeChangedFiles 归一化与去重排序', () => {
  assert.deepEqual(splitFiles(' a.js , ,b.js '), ['a.js', 'b.js']);
  assert.equal(normalizeRel('.\\src\\x.js'), 'src/x.js');
  assert.equal(normalizeRel('./docs/USER-MANUAL.md'), 'docs/USER-MANUAL.md');
  assert.deepEqual(
    normalizeChangedFiles(['b\\x.js', 'a.js', 'b/x.js', './a.js', '', '  ']),
    ['a.js', 'b/x.js'],
  );
});

test('TA-3 classifyChange 分类覆盖（test/source/doc/unknown）', () => {
  assert.equal(classifyChange('test/a.test.js'), 'test');
  assert.equal(classifyChange('ts-src/host.ts'), 'source');
  assert.equal(classifyChange('src/host.js'), 'source');
  assert.equal(classifyChange('client-src/client.ts'), 'source');
  assert.equal(classifyChange('client/client.js'), 'source');
  assert.equal(classifyChange('README.md'), 'doc');
  assert.equal(classifyChange('docs/USER-MANUAL.md'), 'doc');
  assert.equal(classifyChange('CONTRIBUTING.md'), 'doc');

  for (const f of [
    'package.json',
    'scripts/test-affected.mjs',
    'tsconfig.json',
    'tsconfig.build.json',
    '.github/workflows/ci.yml',
    'cordis.patch.yml',
    'personas/roost/persona.json',
    'test/helper.js',
    'unknown-entry.txt',
  ]) {
    assert.equal(classifyChange(f), 'unknown', `${f} 应归为 unknown 触发回退`);
  }
});

test('TA-4 logicalUnit：ts-src↔src 与 client-src↔client 视为同一逻辑单元', () => {
  const ts = logicalUnit('ts-src/x.ts');
  assert.deepEqual(ts.paths, ['ts-src/x.ts', 'src/x.js']);
  assert.deepEqual(ts.basenames, ['x.ts', 'x.js']);
  assert.deepEqual(logicalUnit('src/x.js').paths, ['ts-src/x.ts', 'src/x.js']);

  assert.deepEqual(logicalUnit('client-src/client.ts').paths, ['client-src/client.ts', 'client/client.js']);
  assert.deepEqual(logicalUnit('client/client.js').paths, ['client-src/client.ts', 'client/client.js']);

  const dts = logicalUnit('ts-src/globals.d.ts');
  assert.deepEqual(dts.paths, ['ts-src/globals.d.ts']);
  assert.equal(logicalUnit('README.md'), null);
});

test('TA-5 ts-src/x.ts 变更命中 import 与 readFileSync 测试，且与 src/x.js 等价', () => {
  const r = selectTests({ changedFiles: ['ts-src/x.ts'], tests: UNIVERSE, readText });
  assert.equal(r.mode, 'affected');
  assert.equal(r.full, false);
  assert.ok(r.selected.includes('test/a-imports-src.test.js'), 'import/await import 引用应命中');
  assert.ok(r.selected.includes('test/b-reads-ts.test.js'), 'readFileSync 读 ts-src/x.ts 应命中');
  assert.ok(r.selected.includes('test/f-basename.test.js'), '独立文件名字面量兜底应命中');
  assert.ok(!r.selected.includes('test/d-unrelated.test.js'), '无关测试不应被选中');
  assert.ok(!r.selected.includes('test/e-self.test.js'), '未引用源码的测试不应被选中');
  assert.ok(!r.selected.includes('test/g-generic.test.js'), '通用名 index.js 不参与兜底');

  const js = selectTests({ changedFiles: ['src/x.js'], tests: UNIVERSE, readText });
  assert.deepEqual(js.selected, r.selected, 'src/x.js 与 ts-src/x.ts 选测结果应一致');
});

test('TA-6 client-src/client.ts ↔ client/client.js 命中引用 client 的测试', () => {
  const ts = selectTests({ changedFiles: ['client-src/client.ts'], tests: UNIVERSE, readText });
  assert.ok(ts.selected.includes('test/c-reads-client.test.js'));
  assert.ok(!ts.selected.includes('test/d-unrelated.test.js'));
  const js = selectTests({ changedFiles: ['client/client.js'], tests: UNIVERSE, readText });
  assert.deepEqual(js.selected, ts.selected);
});

test('TA-7 测试文件自身变更必选，且不连带无关测试', () => {
  const r = selectTests({ changedFiles: ['test/e-self.test.js'], tests: UNIVERSE, readText });
  assert.equal(r.mode, 'affected');
  assert.ok(r.selected.includes('test/e-self.test.js'));
  assert.ok(!r.selected.includes('test/d-unrelated.test.js'));
  for (const s of DEFAULT_SMOKE) assert.ok(r.selected.includes(s), `smoke 缺 ${s}`);

  // 被删除/不在全集里的测试文件不应崩，只是忽略自身
  const gone = selectTests({ changedFiles: ['test/deleted.test.js'], tests: UNIVERSE, readText });
  assert.equal(gone.mode, 'affected');
  assert.deepEqual(gone.selected, [...DEFAULT_SMOKE].sort());
});

test('TA-8 文档类只选文档审计 + smoke，不回退全量', () => {
  for (const docFile of ['README.md', 'docs/USER-MANUAL.md']) {
    const r = selectTests({ changedFiles: [docFile], tests: UNIVERSE, readText });
    assert.equal(r.mode, 'affected', `${docFile} 不应回退全量`);
    assert.equal(r.full, false);
    for (const d of DOC_AUDIT_TESTS) assert.ok(r.selected.includes(d), `缺文档审计 ${d}`);
    for (const s of DEFAULT_SMOKE) assert.ok(r.selected.includes(s));
    assert.ok(!r.selected.includes('test/d-unrelated.test.js'));
    assert.match(r.reason, /docs:/);
  }
});

test('TA-9 scripts/package.json/.github 等未知改动回退全量并打印原因', () => {
  const all = [...UNIVERSE].sort();
  for (const f of ['package.json', 'scripts/build-ts.mjs', '.github/workflows/ci.yml', 'cordis.patch.yml', 'test/helper.js']) {
    const r = selectTests({ changedFiles: [f], tests: UNIVERSE, readText });
    assert.equal(r.mode, 'full', `${f} 应回退全量`);
    assert.equal(r.full, true);
    assert.deepEqual(r.selected, all);
    assert.match(r.reason, /full fallback/);
    assert.ok(r.reason.includes(f), `原因里应包含 ${f}`);
  }
});

test('TA-10 smoke 始终并入、去重、排序稳定', () => {
  const r1 = selectTests({ changedFiles: ['test/config.test.js', 'ts-src/x.ts'], tests: UNIVERSE, readText });
  const r2 = selectTests({ changedFiles: ['test/config.test.js', 'ts-src/x.ts'], tests: UNIVERSE, readText });
  assert.deepEqual(r1.selected, r2.selected, '同样输入应得到稳定结果');
  assert.deepEqual(r1.selected, [...r1.selected].sort(), '选中列表应排序');
  assert.equal(new Set(r1.selected).size, r1.selected.length, '不应有重复');
  const smokeHits = r1.selected.filter((f) => f === 'test/config.test.js');
  assert.equal(smokeHits.length, 1, 'smoke 与自身变更重叠时只出现一次');
});

test('TA-11 空变更集回退全量并说明原因', () => {
  const r = selectTests({ changedFiles: [], tests: UNIVERSE, readText });
  assert.equal(r.mode, 'full');
  assert.equal(r.full, true);
  assert.deepEqual(r.selected, [...UNIVERSE].sort());
  assert.match(r.reason, /empty changed set/);
});

test('TA-12 basename 兜底有明确规则：独立文件名命中、通用名黑名单不命中', () => {
  assert.ok(GENERIC_BASENAMES.has('index.js'));
  assert.ok(!GENERIC_BASENAMES.has('x.js'));
  const x = selectTests({ changedFiles: ['ts-src/x.ts'], tests: UNIVERSE, readText });
  assert.ok(x.selected.includes('test/f-basename.test.js'));
  const idx = selectTests({ changedFiles: ['ts-src/index.ts'], tests: UNIVERSE, readText });
  assert.ok(idx.selected.includes('test/h-imports-index.test.js'), '显式 import 应命中');
  assert.ok(!idx.selected.includes('test/g-generic.test.js'), '通用名 index.js 不参与 basename 兜底');
});

test('TA-13 模板字面量静态前缀与 ./ 根相对路径字面量也能命中', () => {
  const r = selectTests({ changedFiles: ['ts-src/host.ts'], tests: UNIVERSE, readText });
  assert.ok(r.selected.includes('test/i-template.test.js'));
  assert.ok(!r.selected.includes('test/d-unrelated.test.js'));
});

test('TA-14 formatSummary / formatList 摘要可 grep，CLI --list 退出码与输出正确', () => {
  const line = formatSummary({
    base: 'origin/main', changedCount: 3, selectedCount: 9, totalCount: 584, mode: 'affected', reason: 'docs: README.md',
  });
  assert.equal(
    line,
    '[test:affected] base=origin/main changed=3 selected=9/584 mode=affected reason=docs: README.md',
  );

  const r = selectTests({ changedFiles: ['package.json'], tests: UNIVERSE, readText });
  const list = formatList(r, { base: 'origin/main' });
  const lines = list.split('\n');
  assert.match(lines[0], /^\[test:affected\] base=origin\/main changed=1 selected=\d+\/\d+ mode=full reason=full fallback:/);
  assert.equal(lines.length, r.selected.length + 1, '摘要一行 + 每个选中文件一行');

  const res = spawnSync(
    process.execPath,
    ['scripts/test-affected.mjs', '--list', '--files', 'docs/USER-MANUAL.md'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(res.status, 0, `--list 应退出 0，stderr=${res.stderr}`);
  const out = res.stdout.split(/\r?\n/).filter(Boolean);
  assert.match(out[0], /^\[test:affected\] base=\(files\) changed=1 selected=\d+\/\d+ mode=affected reason=docs:/);
  assert.ok(out.includes('test/b27-docs-audit.test.js'), '--list 应列出文档审计测试');
  assert.ok(out.includes('test/config.test.js'), '--list 应列出 smoke');
  assert.ok(!out.includes('test/account.test.js'), '--list 不应列出无关测试');

  const bad = spawnSync(process.execPath, ['scripts/test-affected.mjs', '--bogus'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(bad.status, 2, '未知参数应以退出码 2 拒绝');
});

test('TA-15 package.json 脚本契约：test 未改、新增 3 个脚本、新脚本不进包', () => {
  assert.equal(PKG.version, '1.5.0');
  assert.equal(PKG.scripts.test, 'node --test "test/**/*.test.js"', 'test 脚本必须保持原样');
  assert.equal(PKG.scripts['test:affected'], 'node scripts/test-affected.mjs');
  assert.equal(
    PKG.scripts['test:parallel'],
    'node --test --test-concurrency=4 --test-timeout=120000 "test/**/*.test.js"',
  );
  assert.equal(PKG.scripts['test:serial'], 'node --test --test-concurrency=1 "test/**/*.test.js"');

  assert.ok(Array.isArray(PKG.files));
  assert.ok(!PKG.files.includes('scripts/test-affected.mjs'), '选测脚本不应进 files 白名单');
  assert.ok(!PKG.files.some((f) => String(f).includes('test-affected')), 'files 白名单不应包含 test-affected');
  assert.deepEqual(Object.keys(PKG.devDependencies).sort(), ['@types/node', 'esbuild', 'typescript']);
  assert.equal(PKG.dependencies, undefined, '不应新增运行时依赖');
});

test('TA-16 smoke 清单规模 6–12、去重、覆盖主链路且文件真实存在', () => {
  assert.ok(DEFAULT_SMOKE.length >= 6 && DEFAULT_SMOKE.length <= 12, `smoke 应有 6–12 个文件，实际 ${DEFAULT_SMOKE.length}`);
  assert.equal(new Set(DEFAULT_SMOKE).size, DEFAULT_SMOKE.length, 'smoke 不应重复');
  for (const core of [
    'test/client-render.test.js',
    'test/config.test.js',
    'test/routes.test.js',
    'test/sandbox.test.js',
    'test/sandbox-dsh.test.js',
    'test/b27-docs-audit.test.js',
  ]) {
    assert.ok(DEFAULT_SMOKE.includes(core), `smoke 缺核心文件 ${core}`);
  }
  for (const f of [...DEFAULT_SMOKE, ...DOC_AUDIT_TESTS]) {
    assert.match(f, /^test\/.+\.test\.js$/);
    assert.ok(fs.existsSync(path.join(ROOT, f)), `smoke/审计文件不存在：${f}`);
  }
});
