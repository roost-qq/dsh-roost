#!/usr/bin/env node
/**
 * 本地受影响选测 + 受控并行入口（任务 012；结论来源：008 报告 §5.6.3）。
 *
 * 定位与边界：
 *  - 只服务**本地开发/验收**，不改 CI、不改运行时、不改变任何既有测试语义；
 *  - 选测是**保守超集**：git diff + 测试文件的静态 import/require/路径字面量映射
 *    （ts-src↔src、client-src↔client 视为同一逻辑单元）+ 独立文件名兜底 + 固定 smoke；
 *    静态分析与 smoke 兜底**不是全覆盖**，漏网风险由 smoke 与「未知改动回退全量」兜底；
 *  - 合并前 / CI 仍跑全量（`npm test` / `npm run test:parallel`），不要用选测替代全量门禁；
 *  - 零第三方依赖，只用 Node 内置模块。
 *
 * 用法：
 *   node scripts/test-affected.mjs [--base <ref>] [--files <a,b,...>] [--list]
 *                                  [--full] [--smoke] [--jobs <n>] [--timeout <ms>]
 * 说明：
 *   --base <ref>     基准（默认 origin/main → main → HEAD~1，实际用的 base 会打印在摘要里）
 *   --files <a,b>    直接指定变更集（可重复；跳过 git，调试/单测用）
 *   --list           只打印摘要与选中的测试文件（每行一个），不执行
 *   --full           直接全量（等价于 test:parallel，但仍走本脚本）
 *   --smoke          只跑固定 smoke 清单（调试用）
 *   --jobs <n>       --test-concurrency，默认 4
 *   --timeout <ms>   --test-timeout，默认 120000
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_JOBS = 4;
export const DEFAULT_TIMEOUT = 120000;

/** 固定 smoke：覆盖面板 / 配置 / 路由 / 打包 / 文档五条主链路，4 路并行实测约 53s。 */
export const DEFAULT_SMOKE = Object.freeze([
  'test/client-render.test.js',
  'test/config.test.js',
  'test/config-compat.test.js',
  'test/config-toggle.test.js',
  'test/routes.test.js',
  'test/sandbox.test.js',
  'test/sandbox-dsh.test.js',
  'test/b27-docs-audit.test.js',
  'test/ext-docs.test.js',
]);

/** 文档审计测试：docs/README 类改动只选这些 + smoke，不回退全量。 */
export const DOC_AUDIT_TESTS = Object.freeze([
  'test/b27-docs-audit.test.js',
  'test/ext-docs.test.js',
]);

/**
 * 通用文件名黑名单：basename 兜底只认「独立文件名字面量」，
 * 且这些过于通用的名字不参与兜底（避免明显无关的测试被大面积误选）。
 * 显式路径引用（`../src/x.js` / `src/x.js` / `ts-src/x.ts`）不受黑名单影响。
 */
export const GENERIC_BASENAMES = Object.freeze(new Set([
  'index.js', 'index.ts',
  'main.js', 'main.ts',
  'types.js', 'types.ts',
  'utils.js', 'utils.ts',
  'common.js', 'common.ts',
  'constants.js', 'constants.ts',
  'helpers.js', 'helpers.ts',
]));

/** 规范化仓库相对路径：反斜杠转正斜杠、去掉前导 `./`、去空白。 */
export function normalizeRel(file) {
  return String(file ?? '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
}

/** 变更集去重 + 排序（稳定、可复现）。 */
export function normalizeChangedFiles(files) {
  const out = new Set();
  for (const f of files || []) {
    const n = normalizeRel(f);
    if (n) out.add(n);
  }
  return [...out].sort();
}

/** 逗号分隔的 --files 值拆成数组（去空白、去空项）。 */
export function splitFiles(value) {
  return String(value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

function parsePositiveInt(raw, flag) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s) || Number(s) <= 0) throw new Error(`${flag} 需要正整数，收到：${raw}`);
  return Number(s);
}

/** 解析命令行参数（纯函数；未知参数/非法值抛错）。 */
export function parseArgs(argv = []) {
  const out = {
    base: null,
    files: [],
    filesProvided: false,
    list: false,
    full: false,
    smoke: false,
    jobs: DEFAULT_JOBS,
    timeout: DEFAULT_TIMEOUT,
    help: false,
  };
  const need = (i, flag) => {
    if (i >= argv.length) throw new Error(`${flag} 缺少参数值`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--') continue;
    if (a === '--list') out.list = true;
    else if (a === '--full') out.full = true;
    else if (a === '--smoke') out.smoke = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--base') out.base = need(++i, '--base');
    else if (a.startsWith('--base=')) out.base = a.slice('--base='.length);
    else if (a === '--files') { out.filesProvided = true; out.files.push(...splitFiles(need(++i, '--files'))); }
    else if (a.startsWith('--files=')) { out.filesProvided = true; out.files.push(...splitFiles(a.slice('--files='.length))); }
    else if (a === '--jobs') out.jobs = parsePositiveInt(need(++i, '--jobs'), '--jobs');
    else if (a.startsWith('--jobs=')) out.jobs = parsePositiveInt(a.slice('--jobs='.length), '--jobs');
    else if (a === '--timeout') out.timeout = parsePositiveInt(need(++i, '--timeout'), '--timeout');
    else if (a.startsWith('--timeout=')) out.timeout = parsePositiveInt(a.slice('--timeout='.length), '--timeout');
    else throw new Error(`未知参数：${a}（--help 查看用法）`);
  }
  if (out.base !== null && !String(out.base).trim()) throw new Error('--base 不能为空');
  out.files = normalizeChangedFiles(out.files);
  return out;
}

/**
 * 变更文件分类：
 *  - test：`test/**\/*.test.js` 自身；
 *  - source：`ts-src/*.ts`、`src/*.js`、`client-src/*.ts`、`client/*.js`；
 *  - doc：README.md / CONTRIBUTING.md / THIRD-PARTY-NOTICES.md / LICENSE / docs/**；
 *  - unknown：其余一律回退全量（scripts/**、package.json、tsconfig*、.github/**、
 *    cordis.patch.yml、personas/**、test 下非测试辅助文件、未知入口等）。
 */
export function classifyChange(file) {
  const f = normalizeRel(file);
  if (!f) return 'unknown';
  if (/^test\/.*\.test\.js$/.test(f)) return 'test';
  if (/^test\//.test(f)) return 'unknown';
  if (/^ts-src\/.+\.ts$/.test(f)) return 'source';
  if (/^src\/.+\.js$/.test(f)) return 'source';
  if (/^client-src\/.+\.ts$/.test(f)) return 'source';
  if (/^client\/.+\.js$/.test(f)) return 'source';
  if (f === 'README.md' || f === 'CONTRIBUTING.md' || f === 'THIRD-PARTY-NOTICES.md' || f === 'LICENSE') return 'doc';
  if (/^docs\//.test(f)) return 'doc';
  return 'unknown';
}

/**
 * 逻辑单元：`ts-src/x.ts` ↔ `src/x.js`、`client-src/x.ts` ↔ `client/x.js` 视为同一单元。
 * `.d.ts` 只有自身、不映射到不存在的 .js 产物。
 * 非 source 文件返回 null。
 */
export function logicalUnit(file) {
  const f = normalizeRel(file);
  if (f.endsWith('.d.ts')) {
    return { paths: [f], basenames: [path.posix.basename(f)] };
  }
  let m = f.match(/^(ts-src|src|client-src|client)\/(.+)\.(ts|js)$/);
  if (!m) return null;
  const [, dir, stem, ext] = m;
  const isClient = dir === 'client-src' || dir === 'client';
  const relStem = stem;
  const tsPath = isClient ? `client-src/${relStem}.ts` : `ts-src/${relStem}.ts`;
  const jsPath = isClient ? `client/${relStem}.js` : `src/${relStem}.js`;
  const base = path.posix.basename(relStem);
  return {
    paths: [tsPath, jsPath],
    basenames: [`${base}.ts`, `${base}.js`],
  };
}

/** 从测试文本中提取可能指向源码的路径命中（纯函数，供单测）。 */
export function matchTestText(testFile, text, pathIndex, basenameIndex) {
  const hits = new Set();
  if (!text) return hits;
  const dir = path.posix.dirname(normalizeRel(testFile));
  for (const m of String(text).matchAll(/(['"`])([^'"`\r\n]{1,400})\1/g)) {
    let s = m[2];
    if (!s) continue;
    // 模板字面量带插值：取 `${` 之前的静态前缀（如 `../src/host.js?ak=${...}`）
    const tplIdx = s.indexOf('${');
    if (tplIdx !== -1) s = s.slice(0, tplIdx);
    s = s.trim();
    if (!s || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) continue;
    s = s.replace(/[?#].*$/, '').replace(/\\/g, '/');
    if (!s) continue;

    // 1) 路径解析：相对 import/require/URL 字面量（同时兼容 ./ 被写成仓库根相对），
    //    或仓库根相对路径字面量
    const cands = [];
    if (s.startsWith('./') || s.startsWith('../')) {
      cands.push(path.posix.normalize(path.posix.join(dir, s)));
      if (s.startsWith('./')) cands.push(path.posix.normalize(s.slice(2)));
    } else if (/^(ts-src|src|client-src|client)\//.test(s)) {
      cands.push(path.posix.normalize(s));
    }
    for (const cand of cands) {
      for (const v of [cand, `${cand}.js`, `${cand}.ts`, `${cand}/index.js`]) {
        const ids = pathIndex.get(v);
        if (ids) for (const id of ids) hits.add(id);
      }
    }

    // 2) 独立文件名兜底：不含路径分隔符的字面量，与目标 basename 完全相等
    if (!s.includes('/')) {
      const b = path.posix.basename(s);
      if (b && !GENERIC_BASENAMES.has(b)) {
        const ids = basenameIndex.get(b);
        if (ids) for (const id of ids) hits.add(id);
      }
    }
  }
  return hits;
}

/**
 * 选测核心（纯函数）：输入变更集与测试全集，返回选中集合与原因。
 *
 * @param {object} opts
 * @param {string[]} opts.changedFiles 变更文件（仓库相对路径）
 * @param {string[]} opts.tests 测试全集（仓库相对路径，如 test/x.test.js）
 * @param {(testPath: string) => string} [opts.readText] 读取测试文本（CLI 传 fs 实现；单测传 map）
 * @param {string[]} [opts.smoke] 固定 smoke 清单
 * @param {string[]} [opts.docAuditTests] 文档审计测试清单
 * @param {string|null} [opts.base] 基准名（仅回显）
 * @returns {{base: string|null, mode: 'affected'|'full', full: boolean, changed: string[],
 *   selected: string[], total: number, reasons: string[], reason: string, smoke: string[]}}
 */
export function selectTests({
  changedFiles = [],
  tests = [],
  readText,
  smoke = DEFAULT_SMOKE,
  docAuditTests = DOC_AUDIT_TESTS,
  base = null,
} = {}) {
  const changed = normalizeChangedFiles(changedFiles);
  const universe = [...new Set((tests || []).map(normalizeRel).filter(Boolean))].sort();
  const universeSet = new Set(universe);
  const read = typeof readText === 'function' ? readText : () => '';
  const smokeSelected = [...new Set((smoke || []).map(normalizeRel))]
    .filter((f) => universeSet.has(f))
    .sort();

  const fullResult = (reason) => ({
    base,
    mode: 'full',
    full: true,
    changed,
    selected: [...universe],
    total: universe.length,
    reasons: [reason],
    reason,
    smoke: smokeSelected,
  });

  if (changed.length === 0) return fullResult('full fallback: empty changed set');

  const classified = changed.map((file) => ({ file, kind: classifyChange(file) }));
  const unknown = classified.filter((c) => c.kind === 'unknown');
  if (unknown.length) {
    return fullResult(`full fallback: unmapped change ${unknown.map((c) => c.file).join(', ')}`);
  }

  const selected = new Set();
  const reasons = [];

  // 测试文件自身变更 → 必选该文件（不存在于全集则忽略）
  const changedTests = classified.filter((c) => c.kind === 'test').map((c) => c.file);
  for (const t of changedTests) if (universeSet.has(t)) selected.add(t);
  if (changedTests.length) reasons.push(`tests: ${changedTests.join(', ')}`);

  // 文档类 → 文档审计测试 + smoke，不回退全量
  const docFiles = classified.filter((c) => c.kind === 'doc').map((c) => c.file);
  if (docFiles.length) {
    for (const d of docAuditTests.map(normalizeRel)) if (universeSet.has(d)) selected.add(d);
    reasons.push(`docs: ${docFiles.join(', ')} -> docs audit + smoke`);
  }

  // 源码/产物 → 映射到引用/读取它的测试（保守超集）
  const sourceFiles = classified.filter((c) => c.kind === 'source').map((c) => c.file);
  if (sourceFiles.length) {
    const pathIndex = new Map(); // path -> Set<unitId>
    const basenameIndex = new Map(); // basename -> Set<unitId>
    const addIndex = (index, key, id) => {
      if (!index.has(key)) index.set(key, new Set());
      index.get(key).add(id);
    };
    for (const f of sourceFiles) {
      const unit = logicalUnit(f);
      if (!unit) continue;
      const id = unit.paths[0];
      for (const p of unit.paths) addIndex(pathIndex, p, id);
      for (const b of unit.basenames) addIndex(basenameIndex, b, id);
    }
    let hitTests = 0;
    for (const t of universe) {
      const text = read(t);
      const hits = matchTestText(t, text, pathIndex, basenameIndex);
      if (hits.size > 0) {
        selected.add(t);
        hitTests++;
      }
    }
    reasons.push(`source: ${sourceFiles.join(', ')} -> ${hitTests} referencing test(s)`);
  }

  // 任何变更集最后都并入固定 smoke
  for (const s of smokeSelected) selected.add(s);
  reasons.push(`smoke: ${smokeSelected.length}`);

  const selectedSorted = [...selected].sort();
  return {
    base,
    mode: 'affected',
    full: false,
    changed,
    selected: selectedSorted,
    total: universe.length,
    reasons,
    reason: reasons.join('; '),
    smoke: smokeSelected,
  };
}

/** 摘要首行（可 grep）。 */
export function formatSummary({
  base = null,
  changedCount = 0,
  selectedCount = 0,
  totalCount = 0,
  mode = 'affected',
  reason = '',
} = {}) {
  const tail = reason ? ` reason=${reason}` : '';
  return `[test:affected] base=${base ?? '(auto)'} changed=${changedCount} selected=${selectedCount}/${totalCount} mode=${mode}${tail}`;
}

/** --list 输出（摘要 + 每个选中文件一行；不执行）。 */
export function formatList(result, { base = null, extraReason = '' } = {}) {
  const reason = [result.reason, extraReason].filter(Boolean).join('; ');
  const summary = formatSummary({
    base: base ?? result.base,
    changedCount: result.changed.length,
    selectedCount: result.selected.length,
    totalCount: result.total,
    mode: result.mode,
    reason,
  });
  return [summary, ...result.selected].join('\n');
}

/** 递归收集 test/**\/*.test.js（仓库相对 posix 路径，排序稳定）。 */
export function listTests(root) {
  const out = [];
  const walk = (relDir) => {
    const abs = path.join(root, relDir);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const rel = `${relDir}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules') continue;
        walk(rel);
      } else if (ent.isFile() && /\.test\.js$/.test(ent.name)) {
        out.push(rel);
      }
    }
  };
  walk('test');
  return out.sort();
}

function git(root, args) {
  const r = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

/** 解析基准：显式 --base 必须存在；默认 origin/main → main → HEAD~1。 */
export function resolveBaseRef(root, requested) {
  if (requested) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `${requested}^{commit}`]) === null) {
      throw new Error(`基准不存在：${requested}`);
    }
    return { base: requested, fallback: false };
  }
  for (const cand of ['origin/main', 'main', 'HEAD~1']) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `${cand}^{commit}`]) !== null) {
      return { base: cand, fallback: cand !== 'origin/main' };
    }
  }
  throw new Error('无法确定基准（依次尝试 origin/main、main、HEAD~1 均不存在），请用 --base 指定');
}

/** 变更集 = git diff <base>（已提交+暂存+未暂存）+ 未跟踪文件；去重排序。 */
export function listChangedFiles(root, base) {
  const diff = git(root, ['diff', '--name-only', '-z', base]) ?? '';
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']) ?? '';
  return normalizeChangedFiles([...diff.split('\0'), ...untracked.split('\0')]);
}

function printHelp() {
  console.log(`用法：node scripts/test-affected.mjs [选项]

  --base <ref>      基准（默认 origin/main，不存在则 main，再不行 HEAD~1）
  --files <a,b,...> 直接指定变更集（可重复；跳过 git，调试/单测用）
  --list            只打印摘要与选中的测试文件，不执行
  --full            直接全量（等价 test:parallel，但仍走本脚本）
  --smoke           只跑固定 smoke 清单（调试用）
  --jobs <n>        并行度（--test-concurrency），默认 ${DEFAULT_JOBS}
  --timeout <ms>    单测超时（--test-timeout），默认 ${DEFAULT_TIMEOUT}
  -h, --help        显示本帮助`);
}

function runMain() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[test:affected] ${e.message}`);
    process.exit(2);
  }
  if (args.help) {
    printHelp();
    return;
  }

  const tests = listTests(repoRoot);
  const readText = (t) => fs.readFileSync(path.join(repoRoot, t), 'utf8');

  let changed = [];
  let base = args.base;
  let baseNote = '';
  let forcedMode = null;
  let forcedReason = '';

  if (args.smoke) {
    forcedMode = 'affected';
    forcedReason = '--smoke (smoke only)';
    base = base ?? '(smoke)';
  } else if (args.full) {
    forcedMode = 'full';
    forcedReason = '--full';
    if (!base) {
      try {
        const r = resolveBaseRef(repoRoot, null);
        base = r.base;
        if (r.fallback) baseNote = `base fallback: origin/main missing -> ${r.base}`;
        changed = listChangedFiles(repoRoot, base);
      } catch {
        base = '(full)';
      }
    } else {
      changed = listChangedFiles(repoRoot, base);
    }
  } else if (args.filesProvided) {
    changed = normalizeChangedFiles(args.files);
    base = base ?? '(files)';
  } else {
    try {
      const r = resolveBaseRef(repoRoot, base);
      base = r.base;
      if (r.fallback) baseNote = `base fallback: origin/main missing -> ${r.base}`;
      changed = listChangedFiles(repoRoot, base);
    } catch (e) {
      console.error(`[test:affected] ${e.message}`);
      process.exit(2);
    }
  }

  let result;
  if (forcedMode === 'full') {
    result = {
      base,
      mode: 'full',
      full: true,
      changed,
      selected: [...tests],
      total: tests.length,
      reasons: [forcedReason],
      reason: forcedReason,
      smoke: [],
    };
  } else if (forcedMode === 'affected') {
    const smoke = DEFAULT_SMOKE.map(normalizeRel).filter((f) => tests.includes(f)).sort();
    result = {
      base,
      mode: 'affected',
      full: false,
      changed,
      selected: smoke,
      total: tests.length,
      reasons: [forcedReason],
      reason: forcedReason,
      smoke,
    };
  } else {
    result = selectTests({ changedFiles: changed, tests, readText, base });
  }

  const extraReason = baseNote;
  const reason = [result.reason, extraReason].filter(Boolean).join('; ');
  const summary = formatSummary({
    base,
    changedCount: result.changed.length,
    selectedCount: result.selected.length,
    totalCount: result.total,
    mode: result.mode,
    reason,
  });

  if (args.list) {
    console.log(formatList(result, { base, extraReason }));
    return;
  }

  console.log(summary);
  const nodeArgs = [
    '--test',
    `--test-concurrency=${args.jobs}`,
    `--test-timeout=${args.timeout}`,
    ...(result.mode === 'full' ? ['test/**/*.test.js'] : result.selected),
  ];
  const child = spawnSync(process.execPath, nodeArgs, { cwd: repoRoot, stdio: 'inherit' });
  if (child.error) {
    console.error(`[test:affected] 启动 node --test 失败：${child.error.message}`);
    process.exit(1);
  }
  if (child.signal) {
    const map = { SIGINT: 130, SIGTERM: 143 };
    process.exit(map[child.signal] ?? 1);
  }
  process.exit(child.status ?? 1);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMain) runMain();
