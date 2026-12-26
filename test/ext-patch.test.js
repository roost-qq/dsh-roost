/**
 * 受管块同步（实施阶段 1.2 / 验收 8a、8c 前置）。
 *
 * 盯的是方案 L 的三条硬约束和一处最容易越界的地方：
 *  1. 受管块零 `!!js` / YAML tag / `${...}`，`env` 只有三个白名单键；
 *  2. `command` 永远指向宿主 launcher，扩展清单的 command/args 不许进来；
 *  3. 用户手写条目一条不动、幂等、默认不写盘（保守开关）；
 *  4. 受管块标记不成对时拒绝改文件，写完失败要能逐字节回滚。
 *
 * 跑法：node --test test/ext-patch.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import {
  BLOCK_BEGIN,
  BLOCK_END,
  ALLOWED_ENV_KEYS,
  renderEntry,
  renderBlock,
  assertManagedShape,
  rejectExpressions,
  mergeManaged,
  createExtPatch,
  launcherPath,
} from '../src/ext-patch.js';

function tmpProfile(t) {
  const d = fs.mkdtempSync(join(os.tmpdir(), 'roost-ext-patch-'));
  // 同 test/mood.test.js：Windows 的 rmSync 偶发 ENOTEMPTY 不算测试失败。
  t.after(() => {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* 忽略 */ }
  });
  return d;
}

const opts = { apiUrl: 'http://127.0.0.1:19731/v1', dir: 'C:/tmp/roost-data', roostDir: 'C:/tmp/roost' };

test('定稿形状：command 指向 launcher，env 只有三个引用名，零明文零表达式', () => {
  const block = renderBlock(['bili'], opts);
  assert.match(block, /command: node/);
  assert.match(block, /args: \['C:\/tmp\/roost\/src\/ext-launcher.mjs'\]/);
  assert.match(block, /ROOST_EXT_ID: 'bili'/);
  assert.match(block, /failOnStartupError: false/);
  assert.match(block, /serverName: bili/);
  for (const k of ALLOWED_ENV_KEYS) assert.ok(block.includes(`${k}:`), k);
  assert.equal(rejectExpressions(block).length, 0);
  assert.equal(/\$\{credential:/.test(block), false);
  assert.equal(/expandTemplates/.test(block), false);
  assert.equal(/ROOST_API_TOKEN/.test(block), false, '令牌绝不进受管块');
  assert.equal(/maxInstructionBytes/.test(block), false, '沿用官方默认 32768，不自定义');
  assert.match(launcherPath(), /ext-launcher\.mjs$/);
});

test('结构校验：拒绝 !!js / 模板插值 / tab / 非白名单 env 键 / 缺字段', () => {
  const good = renderBlock(['bili'], opts);
  assert.equal(assertManagedShape(good).ok, true);
  assert.deepEqual(assertManagedShape(good).ids, ['bili']);

  const bad = (s) => assertManagedShape(s).ok;
  assert.equal(bad(good.replace("command: node", "command: !!js process.env.CMD")), false);
  assert.equal(bad(good.replace("ROOST_API_URL: 'http://127.0.0.1:19731/v1'", "ROOST_API_URL: '${credential:REF}'")), false);
  assert.equal(bad(good.replace('        env:', '        env:\n          EVIL_TOKEN: x')), false);
  assert.equal(bad(good.replace(/^    /m, '\t')), false);
  assert.equal(bad(good.replace('        failOnStartupError: false\n', '')), false);
  assert.equal(rejectExpressions('a\n\t!!js x').length >= 2, true);
  // 单感叹号本地 tag、小写/带短横的 env 键也不能漏
  assert.equal(bad(good.replace('command: node', 'command: !js evil')), false);
  assert.equal(bad(good.replace('        env:', '        env:\n          token: x')), false);
  assert.equal(bad(good.replace('        env:', '        env:\n          bad-key: x')), false);
});

test('mergeManaged：用户手写条目一条不动，重复合并幂等', () => {
  const user = [
    '# 用户自己写的',
    '- insert:',
    '    - id: my-own',
    '      name: some-plugin',
    '',
  ].join('\n');
  const block = renderBlock(['bili'], opts);
  const once = mergeManaged(user, block);
  assert.match(once, /- id: my-own/);
  assert.match(once, /- id: mcp-bili/);
  assert.equal(once.indexOf('- id: my-own') < once.indexOf(BLOCK_BEGIN), true, '受管块追加在用户内容之后');

  const twice = mergeManaged(once, block);
  assert.equal(twice, once, '幂等');
  assert.equal((twice.match(/BLOCK|mcp-bili/g) || []).length, (once.match(/BLOCK|mcp-bili/g) || []).length);
});

test('标记不成对 / 顺序颠倒 / 重复：拒绝合并，不猜用户意图', () => {
  const block = renderBlock(['bili'], opts);
  assert.throws(() => mergeManaged(`${BLOCK_BEGIN}\n- insert:\n`, block), /不成对/);
  assert.throws(() => mergeManaged(`${BLOCK_END}\n${BLOCK_BEGIN}\n`, block), /不成对|重复|顺序颠倒/);
  // 用户在手写注释里抄了完整 BEGIN，indexOf 会错位，宁可拒绝改文件
  const copied = `# 备注：${BLOCK_BEGIN} 是标记\n${BLOCK_BEGIN}\nold\n${BLOCK_END}\n`;
  assert.throws(() => mergeManaged(copied, block), /重复/);
});

test('保守开关：默认不写盘；apply:true 才写，且备份脱敏', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  fs.writeFileSync(file, '- insert:\n    - id: user-handwritten\n      name: x\n  # token: super-secret-value\n', 'utf8');
  const before = fs.readFileSync(file, 'utf8');

  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });
  const preview = p.render(['bili']);
  assert.equal(preview.written, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before, '默认绝不碰宿主 profile');
  assert.match(preview.text, /- id: mcp-bili/);

  const applied = p.render(['bili'], { apply: true });
  assert.equal(applied.written, true);
  assert.equal(applied.changed, true);
  assert.match(fs.readFileSync(file, 'utf8'), /- id: user-handwritten/);
  assert.match(fs.readFileSync(file, 'utf8'), /- id: mcp-bili/);
  assert.ok(applied.backup && fs.existsSync(applied.backup));
  assert.equal(/super-secret-value/.test(fs.readFileSync(applied.backup, 'utf8')), false, '备份不含明文');

  // 第二次：内容一致 → 不写盘、不再产生备份
  const again = p.render(['bili'], { apply: true });
  assert.equal(again.changed, false);
  assert.equal(again.written, false);
});

test('写入前原文保留在内存用于回滚：标记损坏时文件逐字节不变', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const broken = `${BLOCK_BEGIN}\n- insert:\n`; // 只有起标记
  fs.writeFileSync(file, broken, 'utf8');
  const p = createExtPatch({ profileDir: profile, apiUrl: opts.apiUrl, dir: opts.dir, roostDir: opts.roostDir });
  assert.throws(() => p.render(['bili'], { apply: true }), /不成对/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
});

test('BEGIN 前的用户内容没换行时补分隔；合并失败不留半截备份', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = `- insert:\n    - id: x\n      name: y${BLOCK_BEGIN}\n- id: foreign\n  name: old\n${BLOCK_END}\n`;
  fs.writeFileSync(file, original, 'utf8');
  const block = renderBlock(['bili'], opts);
  const merged = mergeManaged(original, block);
  assert.equal(/name: y# >>>/.test(merged), false, '注释不能粘在 YAML 值后面');
  assert.match(merged, /name: y\n# >>>/);

  fs.writeFileSync(file, `${BLOCK_BEGIN}\n- insert:\n`, 'utf8');
  const p = createExtPatch({ profileDir: profile, apiUrl: opts.apiUrl, dir: opts.dir, roostDir: opts.roostDir });
  assert.throws(() => p.render(['bili'], { apply: true }), /不成对/);
  assert.equal(fs.readdirSync(profile).filter((f) => f.includes('roost-bak')).length, 0, '失败不落备份');
});

test('多扩展：按 id 排序生成，结构校验逐条覆盖', () => {
  const block = renderBlock(['bili', 'bili-helper', 'weather'], opts);
  const shape = assertManagedShape(block);
  assert.equal(shape.ok, true, shape.problems.join('；'));
  assert.deepEqual(shape.ids, ['bili', 'bili-helper', 'weather']);
  assert.equal(/ROOST_EXT_ID: 'other'/.test(block), false);
  assert.match(renderEntry('bili-helper', opts), /ROOST_EXT_ID: 'bili-helper'/);
});

/**
 * 端口必须在**渲染时**求值，不能创建时算死。
 *
 * 真机场景：`config.json` 写 17321，被占 → `createInboundServer()` 漂到 17322 上真听。
 * 若受管块仍写 17321，扩展连过去是 **connection refused**（不是 401）：
 * 不走鉴权、不记 `ext.auth_failed`、面板两个状态都不亮 —— 静默失联。
 */
test('运行期端口优先：getPort 变化后重新渲染的 URL 跟着变', (t) => {
  const profile = tmpProfile(t);
  let live = 0;
  const p = createExtPatch({
    profileDir: profile, dir: opts.dir, roostDir: opts.roostDir,
    port: 17321,
    getPort: () => live || undefined,
  });

  const before = p.render(['bili']);
  assert.ok(
    before.block.includes("ROOST_API_URL: 'http://127.0.0.1:17321/v1'"),
    `没 listen 时用配置端口，实际：${before.block.split('\n').find((l) => l.includes('ROOST_API_URL'))}`,
  );

  live = 17322; // 模拟真实端口漂移
  const after = p.render(['bili']);
  assert.ok(
    after.block.includes("ROOST_API_URL: 'http://127.0.0.1:17322/v1'"),
    `漂移后要用实际端口，实际：${after.block.split('\n').find((l) => l.includes('ROOST_API_URL'))}`,
  );
  assert.ok(!after.block.includes(':17321/'), '漂移后不能再残留旧端口');

  // 显式 apiUrl 优先级最高（测试与自定义部署要用）
  const forced = createExtPatch({
    profileDir: profile, dir: opts.dir, roostDir: opts.roostDir,
    apiUrl: 'http://127.0.0.1:19999/v1', getPort: () => 17322,
  });
  assert.match(forced.render(['bili']).block, /:19999\/v1/);
});

test('getPort 抛错时退回配置端口，不让安装因此失败', (t) => {
  const profile = tmpProfile(t);
  const p = createExtPatch({
    profileDir: profile, dir: opts.dir, roostDir: opts.roostDir,
    port: 17333,
    getPort: () => { throw new Error('server 还没建'); },
  });
  assert.match(p.render(['bili']).block, /:17333\/v1/);
});

// ---- 223：受管块写入去固定 tmp（唯一 tmp / 失败只清本次 / 原子回滚 / busy 重试）----

const busyOf = (code) => Object.assign(new Error(`${code}: busy`), { code });
const withFs = (overrides = {}) => ({ ...fs, ...overrides });

test('受管块 223-B1：预置固定 ${file}.tmp 垃圾时写入成功，不依赖也不破坏它', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = '- insert:\n    - id: user-handwritten\n      name: x\n';
  fs.writeFileSync(file, original, 'utf8');
  const fixedTmp = `${file}.tmp`;
  fs.writeFileSync(fixedTmp, 'GARBAGE-FIXED-TMP', 'utf8');

  const opened = [];
  const impl = withFs({
    openSync: (p, flag, mode) => {
      opened.push({ p, flag });
      return fs.openSync(p, flag, mode);
    },
  });
  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir, fsImpl: impl });
  const applied = p.render(['bili'], { apply: true });
  assert.equal(applied.written, true);
  assert.match(fs.readFileSync(file, 'utf8'), /- id: mcp-bili/);
  assert.equal(fs.readFileSync(fixedTmp, 'utf8'), 'GARBAGE-FIXED-TMP', '固定 .tmp 垃圾不得被覆盖或删除');
  assert.equal(opened.length, 1);
  assert.notEqual(opened[0].p, fixedTmp, '不得再使用固定 ${file}.tmp');
  assert.equal(opened[0].flag, 'wx', '临时文件独占创建');
  assert.match(opened[0].p, new RegExp(`[\\\\/]\\.cordis\\.patch\\.yml\\.${process.pid}\\.[0-9a-f]{8}\\.tmp$`));
  const leftover = fs.readdirSync(profile).filter((n) => n.endsWith('.tmp') && n !== 'cordis.patch.yml.tmp');
  assert.deepEqual(leftover, [], '本次 tmp 已 rename 掉，不残留');
});

test('受管块 223-B2：成功写后 bak 仍在、返回结构不变、内容正确且不遗留 tmp', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = '- insert:\n    - id: user-handwritten\n      name: x\n# token: super-secret-value\n';
  fs.writeFileSync(file, original, 'utf8');
  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });
  const applied = p.render(['bili'], { apply: true });
  assert.deepEqual(Object.keys(applied).sort(), ['backup', 'block', 'changed', 'ids', 'path', 'text', 'written'].sort());
  assert.equal(applied.written, true);
  assert.equal(applied.changed, true);
  assert.equal(applied.path, file);
  assert.deepEqual(applied.ids, ['bili']);
  assert.equal(fs.readFileSync(file, 'utf8'), applied.text);
  assert.ok(applied.backup && fs.existsSync(applied.backup));
  assert.equal(/super-secret-value/.test(fs.readFileSync(applied.backup, 'utf8')), false, 'bak 仍脱敏');
  assert.deepEqual(fs.readdirSync(profile).sort(), ['cordis.patch.yml', applied.backup.split(/[\\/]/).pop()].sort());
});

test('受管块 223-B3：写后校验失败时原文逐字节回滚、本次 tmp 清理、回滚走原子写', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = '- insert:\n    - id: user-handwritten\n      name: x\n# tail-no-newline';
  fs.writeFileSync(file, original, 'utf8');

  const opened = [];
  const writes = [];
  const impl = withFs({
    openSync: (p, flag, mode) => {
      opened.push({ p, flag });
      return fs.openSync(p, flag, mode);
    },
    writeFileSync: (target, data, o) => {
      writes.push(typeof target === 'number' ? 'fd' : String(target));
      if (typeof target === 'number') {
        return fs.writeFileSync(target, String(data).replace(BLOCK_END, '# broken end'), o);
      }
      return fs.writeFileSync(target, data, o);
    },
  });
  const warns = [];
  const p = createExtPatch({
    profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir,
    fsImpl: impl, log: { warn: (m) => { warns.push(m); } },
  });
  assert.throws(() => p.render(['bili'], { apply: true }), /标记丢失|写后校验失败/);
  assert.equal(fs.readFileSync(file, 'utf8'), original, '原文逐字节还原（含无结尾换行）');
  assert.equal(opened.length, 2, '1 次本次写入 tmp + 1 次回滚原子写 tmp');
  for (const o of opened) assert.equal(o.flag, 'wx');
  assert.equal(opened.every((o) => fs.existsSync(o.p)), false, '本次 tmp 与回滚 tmp 都不得残留');
  assert.equal(opened.some((o) => o.p === `${file}.tmp`), false, '不使用固定 tmp');
  const left = fs.readdirSync(profile).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(left, [], '目录无残留 tmp');
  assert.ok(warns.some((m) => /写入失败/.test(m) && /已回滚/.test(m)), `应记回滚告警：${warns.join(' | ')}`);
});

test('受管块 223-B4：rename 瞬时 EBUSY 在 win32 按 5→10 退避重试成功', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = '- insert:\n    - id: user-handwritten\n      name: x\n';
  fs.writeFileSync(file, original, 'utf8');
  const fixedTmp = `${file}.tmp`;
  fs.writeFileSync(fixedTmp, 'GARBAGE', 'utf8');
  let renameCalls = 0;
  const sleeps = [];
  const impl = withFs({
    renameSync: (from, to) => {
      renameCalls += 1;
      if (renameCalls <= 2) throw busyOf('EBUSY');
      return fs.renameSync(from, to);
    },
  });
  const p = createExtPatch({
    profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir,
    fsImpl: impl, platform: 'win32', sleep: (ms) => { sleeps.push(ms); },
  });
  const applied = p.render(['bili'], { apply: true });
  assert.equal(applied.written, true);
  assert.equal(renameCalls, 3);
  assert.deepEqual(sleeps, [5, 10]);
  assert.match(fs.readFileSync(file, 'utf8'), /- id: mcp-bili/);
  assert.equal(fs.readFileSync(fixedTmp, 'utf8'), 'GARBAGE', '固定 tmp 垃圾不被动');
  assert.deepEqual(fs.readdirSync(profile).filter((n) => n.endsWith('.tmp')), ['cordis.patch.yml.tmp']);
});

test('受管块 223-B5：非占用错误不重试并回滚；回滚自身失败记 warn 且不掩盖原错误', (t) => {
  // rename EIO（win32 也不重试）→ 回滚原文、清本次 tmp
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = '- insert:\n    - id: user-handwritten\n      name: x\n';
  fs.writeFileSync(file, original, 'utf8');
  let calls = 0;
  const sleeps = [];
  const warns = [];
  const impl = withFs({
    renameSync: (from, to) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('EIO: io'), { code: 'EIO' });
      return fs.renameSync(from, to);
    },
  });
  const p = createExtPatch({
    profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir,
    fsImpl: impl, platform: 'win32', sleep: (ms) => { sleeps.push(ms); },
    log: { warn: (m) => { warns.push(m); } },
  });
  assert.throws(() => p.render(['bili'], { apply: true }), /EIO/);
  assert.equal(calls, 2, '受管 rename 不重试（1 次失败）+ 回滚原子写 rename 1 次');
  assert.deepEqual(sleeps, [], 'EIO 不是占用错误，不重试');
  assert.equal(fs.readFileSync(file, 'utf8'), original, '失败回滚原文');
  assert.ok(warns.some((m) => /已回滚/.test(m)));
  assert.deepEqual(fs.readdirSync(profile).filter((n) => n.endsWith('.tmp')), [], '本次 tmp 清理');

  // 回滚自身失败（第二次 openSync 抛 EROFS）：记 warn，抛出的仍是原错误 EIO
  const profile2 = tmpProfile(t);
  const file2 = join(profile2, 'cordis.patch.yml');
  fs.writeFileSync(file2, original, 'utf8');
  let openCalls = 0;
  const impl2 = withFs({
    openSync: (p2, flag, mode) => {
      openCalls += 1;
      if (openCalls >= 2) throw Object.assign(new Error('EROFS: readonly'), { code: 'EROFS' });
      return fs.openSync(p2, flag, mode);
    },
    renameSync: () => { throw Object.assign(new Error('EIO: io'), { code: 'EIO' }); },
  });
  const warns2 = [];
  const p2 = createExtPatch({
    profileDir: profile2, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir,
    fsImpl: impl2, platform: 'win32', sleep: () => {},
    log: { warn: (m) => { warns2.push(m); } },
  });
  assert.throws(() => p2.render(['bili'], { apply: true }), (e) => e?.code === 'EIO', '不得用回滚错误掩盖原错误');
  assert.equal(openCalls, 2, '本次 tmp + 回滚原子写各一次 open');
  assert.ok(warns2.some((m) => /回滚失败/.test(m) && /EROFS/.test(m) && /EIO/.test(m)), `应记回滚失败 warn：${warns2.join(' | ')}`);
  assert.equal(fs.existsSync(file2), true, '回滚失败不改动/不误删原文件');
});

// ---- #229：受管块重绘保留 DSH 设置页追加的条目（llm-pi-ai / agent-default-model）----

const DSH_LLM_PI_AI = [
  '- id: llm-pi-ai',
  '  name: "@deepseek-ai/dsh-llm-pi-ai"',
  '  config:',
  '    providers:',
  '      openrouter:',
  '        baseURL: https://openrouter.ai/api/v1',
  '        apiKeyEnv: OPENROUTER_API_KEY',
  '        models:',
  '          - id: anthropic/claude-sonnet-4',
  '            name: "Claude Sonnet 4"',
  '          - id: openai/gpt-5',
  '            name: "GPT-5"',
].join('\n');

const DSH_DEFAULT_MODEL = [
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config:',
  '    provider: openrouter',
  '    model: anthropic/claude-sonnet-4',
].join('\n');

/** 模拟 DSH 设置页写入：两段顶层条目，中间一个空行，末尾带换行（追加在 END 标记之前）。 */
const DSH_ENTRIES = `${DSH_LLM_PI_AI}\n\n${DSH_DEFAULT_MODEL}\n`;

const countOcc = (text, needle) => text.split(needle).length - 1;

/** 把内容插到 END 标记所在行之前，模拟 DSH 设置页保存时往文件末尾（受管块内）追加。 */
function injectBeforeEnd(text, snippet) {
  const j = text.indexOf(BLOCK_END);
  assert.ok(j >= 0, '测试前置：存在 END 标记');
  const before = text.slice(0, j);
  const after = text.slice(j);
  const sep = before.endsWith('\n') ? '' : '\n';
  return `${before}${sep}${snippet}${after}`;
}

/** 基线（修复前）的 mergeManaged 实现，用于「无外来内容逐字节一致」对照。 */
function legacyMergeManaged(original, block) {
  if (!original.includes(BLOCK_BEGIN)) {
    const sep = original.endsWith('\n') || !original ? '' : '\n';
    return `${original}${sep}\n${block}\n`;
  }
  const i = original.indexOf(BLOCK_BEGIN);
  const j = original.indexOf(BLOCK_END);
  const head = original.slice(0, i);
  const sep = head && !head.endsWith('\n') ? '\n' : '';
  return `${head}${sep}${block}${original.slice(j + BLOCK_END.length)}`;
}

test('#229 复现：END 前注入 DSH 模型配置后重绘，两段逐字节保留且二次合并幂等', () => {
  const seeded = mergeManaged('- insert:\n    - id: user-handwritten\n      name: keep-me\n', renderBlock(['bili'], opts));
  const injected = injectBeforeEnd(seeded, DSH_ENTRIES);
  const next = mergeManaged(injected, renderBlock(['bili', 'demo'], opts));

  assert.ok(next.includes(DSH_LLM_PI_AI), 'llm-pi-ai 段（含 providers/models/apiKeyEnv）逐字节保留');
  assert.ok(next.includes(DSH_DEFAULT_MODEL), 'agent-default-model 段逐字节保留');
  assert.ok(next.includes(DSH_ENTRIES.trim()), '两段之间空行与相对顺序保持');
  assert.match(next, /- id: mcp-bili/);
  assert.match(next, /- id: mcp-demo/);
  assert.ok(next.indexOf('- id: mcp-demo') < next.indexOf('- id: llm-pi-ai'), '外来条目在新受管段之后');
  assert.ok(next.indexOf('- id: agent-default-model') < next.indexOf(BLOCK_END), '外来条目仍在 BLOCK_END 之前');
  assert.match(next, /- id: user-handwritten/);

  const again = mergeManaged(next, renderBlock(['bili', 'demo'], opts));
  assert.equal(again, next, '同一 block 再次合并输出完全一致');
  assert.equal(countOcc(again, '- id: llm-pi-ai'), 1);
  assert.equal(countOcc(again, '- id: agent-default-model'), 1);
});

test('#229 外来条目在本仓段之前 / 之后都保留，块外用户内容不动且相对顺序不变', () => {
  const foreignA = '# DSH 设置页配置\n- id: first-foreign\n  name: a\n';
  const foreignB = '- id: second-foreign\n  name: b\n';
  const outsideBefore = '- insert:\n    - id: outside-before\n';
  const outsideAfter = '- id: outside-after\n';
  const original = `${outsideBefore}${BLOCK_BEGIN}\n${foreignA}${renderBlock(['bili'], opts).split('\n').slice(1, -1).join('\n')}\n${foreignB}${BLOCK_END}\n${outsideAfter}`;

  const merged = mergeManaged(original, renderBlock(['demo'], opts));
  assert.ok(merged.startsWith(`${outsideBefore}${BLOCK_BEGIN}\n`), '块外前部逐字节保留');
  assert.ok(merged.endsWith(`${BLOCK_END}\n${outsideAfter}`), '块外后部逐字节保留');
  assert.ok(!merged.includes('mcp-bili'), '旧扩展 mcp-bili 被移除');
  assert.match(merged, /- id: mcp-demo/);
  const posDemo = merged.indexOf('- id: mcp-demo');
  const posA = merged.indexOf('- id: first-foreign');
  const posB = merged.indexOf('- id: second-foreign');
  const posEnd = merged.indexOf(BLOCK_END);
  assert.ok(posDemo > 0 && posDemo < posA && posA < posB && posB < posEnd, '顺序：新受管段 → 外来 A → 外来 B → END');
  assert.equal(mergeManaged(merged, renderBlock(['demo'], opts)), merged, '幂等');
});

test('#229 受管块内独立注释行与外来条目内部注释逐字节保留', () => {
  const comment = '# 用户在设置页之外的备注：不要动下面的缩进和引号';
  const withComment = injectBeforeEnd(
    mergeManaged('', renderBlock(['bili'], opts)),
    `${comment}\n${DSH_LLM_PI_AI.replace("name: \"Claude Sonnet 4\"", "name: 'Claude Sonnet 4' # 注释")}\n`,
  );
  const out = mergeManaged(withComment, renderBlock(['bili'], opts));
  assert.ok(out.includes(comment), '独立注释保留');
  assert.ok(out.includes("name: 'Claude Sonnet 4' # 注释"), '行尾注释与单引号不重新序列化');
  assert.equal(mergeManaged(out, renderBlock(['bili'], opts)), out, '幂等且无注释复制');
  assert.equal(countOcc(out, comment), 1);
});

test('#229 卸载扩展（ids 变少）与清空（占位注释）时外来条目保留、mcp 子条目无残留', () => {
  let text = mergeManaged('', renderBlock(['bili', 'demo'], opts));
  text = injectBeforeEnd(text, DSH_ENTRIES);

  const one = mergeManaged(text, renderBlock(['bili'], opts));
  assert.match(one, /- id: mcp-bili/);
  assert.ok(!one.includes('mcp-demo'), '卸载的 mcp-demo 必须消失');
  assert.ok(one.includes(DSH_LLM_PI_AI) && one.includes(DSH_DEFAULT_MODEL));

  const empty = mergeManaged(one, renderBlock([], opts));
  assert.ok(empty.includes('# (暂无已装扩展)'), '空清单渲染占位注释');
  assert.equal(/- id: mcp-/.test(empty), false, '清空后不得残留任何 mcp-* 条目');
  assert.ok(empty.includes(DSH_LLM_PI_AI) && empty.includes(DSH_DEFAULT_MODEL));

  const emptyAgain = mergeManaged(empty, renderBlock([], opts));
  assert.equal(emptyAgain, empty, '占位注释 + 外来内容重复合并幂等');
});

test('#229 无外来内容的旧格式输出与旧 mergeManaged 逐字节一致', () => {
  const b1 = renderBlock(['bili'], opts);
  const b2 = renderBlock(['bili', 'demo'], opts);
  const b0 = renderBlock([], opts);
  const oldBlockOnly = b1.slice(BLOCK_BEGIN.length + 1, -BLOCK_END.length - 1);
  const cases = [
    ['', b1],
    ['# 头注释\n', b1],
    ['- insert:\n    - id: user\n      name: x\n', b0],
    [`${BLOCK_BEGIN}\n${oldBlockOnly}\n${BLOCK_END}\n`, b2],
    [`${BLOCK_BEGIN}\n# (暂无已装扩展)\n${BLOCK_END}`, b1],
    [`# 前\n${BLOCK_BEGIN}\n${b0.split('\n').slice(1, -1).join('\n')}\n${BLOCK_END}\n# 后\n`, b1],
  ];
  for (const [orig, blk] of cases) {
    assert.equal(mergeManaged(orig, blk), legacyMergeManaged(orig, blk), `与旧实现一致：${JSON.stringify(orig.slice(0, 30))}`);
  }
});

test('#229 无标记文件先追加受管块、DSH 再往块内追加、后续重绘两者皆在且不重复', () => {
  const base = `- insert:\n    - id: user-top\n      name: x\n\n${DSH_LLM_PI_AI}\n`;
  const first = mergeManaged(base, renderBlock(['bili'], opts));
  assert.ok(first.startsWith(base), '无标记时原文件内容逐字节在前');
  assert.ok(first.indexOf(DSH_LLM_PI_AI) < first.indexOf(BLOCK_BEGIN), '原有 llm-pi-ai 留在受管块外');

  const injected = injectBeforeEnd(first, DSH_DEFAULT_MODEL);
  const next = mergeManaged(injected, renderBlock(['bili', 'demo'], opts));
  assert.ok(next.includes(DSH_LLM_PI_AI), '块外原有 llm-pi-ai 仍在');
  assert.ok(next.includes(DSH_DEFAULT_MODEL), '块内后追加的 agent-default-model 保留');
  assert.equal(countOcc(next, '- id: llm-pi-ai'), 1, '块外 llm-pi-ai 不重复');
  assert.equal(countOcc(next, '- id: agent-default-model'), 1, '块内 agent-default-model 只有一份');
  assert.ok(next.indexOf(DSH_DEFAULT_MODEL) > next.indexOf(BLOCK_BEGIN) && next.indexOf(DSH_DEFAULT_MODEL) < next.indexOf(BLOCK_END));
  assert.equal(mergeManaged(next, renderBlock(['bili', 'demo'], opts)), next);
});

test('#229 标记异常（含外来条目时）仍拒绝合并且 apply:true 文件逐字节不变、不落备份', (t) => {
  const block = renderBlock(['bili'], opts);
  const brokenSamples = [
    `${BLOCK_BEGIN}\n${DSH_DEFAULT_MODEL}\n`,
    `${BLOCK_END}\n${DSH_DEFAULT_MODEL}\n${BLOCK_BEGIN}\n`,
    `${BLOCK_BEGIN}\n${DSH_DEFAULT_MODEL}\n${BLOCK_END}\n${BLOCK_END}\n`,
    `${BLOCK_BEGIN}\nold\n${BLOCK_END}\n${BLOCK_BEGIN}\n${DSH_LLM_PI_AI}\n${BLOCK_END}\n`,
  ];
  for (const s of brokenSamples) assert.throws(() => mergeManaged(s, block), /不成对|重复|顺序颠倒/);

  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  fs.writeFileSync(file, brokenSamples[0], 'utf8');
  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });
  assert.throws(() => p.render(['bili'], { apply: true }), /不成对/);
  assert.equal(fs.readFileSync(file, 'utf8'), brokenSamples[0], '文件逐字节未被改动');
  assert.equal(fs.readdirSync(profile).filter((n) => n.includes('roost-bak')).length, 0, '拒绝合并不留备份');
});

test('#229 createExtPatch apply:true 全链路：模拟设置页写盘后重绘保留、写后校验通过、幂等不再写盘', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  fs.writeFileSync(file, '- insert:\n    - id: user-top\n      name: keep\n', 'utf8');
  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });

  const first = p.render(['bili'], { apply: true });
  assert.equal(first.written, true);

  // 模拟 DSH「设置 → 模型」保存：往文件末尾（落在受管块 END 之前）追加
  fs.writeFileSync(file, injectBeforeEnd(first.text, DSH_ENTRIES), 'utf8');
  const second = p.render(['bili', 'demo'], { apply: true });
  assert.equal(second.written, true);
  assert.equal(second.changed, true);
  assert.equal(fs.readFileSync(file, 'utf8'), second.text);
  assert.ok(second.text.includes(DSH_LLM_PI_AI) && second.text.includes(DSH_DEFAULT_MODEL));
  assert.match(second.text, /- id: mcp-demo/);

  const backupsAfterSecond = fs.readdirSync(profile).filter((n) => n.includes('roost-bak'));
  const third = p.render(['bili', 'demo'], { apply: true });
  assert.equal(third.changed, false);
  assert.equal(third.written, false);
  assert.equal(fs.readFileSync(file, 'utf8'), second.text, '第三次重绘内容不变');
  assert.deepEqual(fs.readdirSync(profile).filter((n) => n.includes('roost-bak')), backupsAfterSecond, '未变化不产生新备份');
});

test('#229 外来条目含内部空行/多层嵌套数组/多模型时保留内部字节，不因空行截断或重排', () => {
  const complexForeign = [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      openrouter:',
    '        apiKeyEnv: OPENROUTER_API_KEY',
    '        models:',
    '          - id: model-a',
    '            contextWindow: 200000',
    '',
    '          - id: model-b',
    '            reasoning: true',
    '            cost:',
    '              input: 3',
    '              output: 15',
  ].join('\n');
  let text = mergeManaged('', renderBlock(['bili'], opts));
  text = injectBeforeEnd(text, `${complexForeign}\n\n# 独立尾注释\n`);
  const out1 = mergeManaged(text, renderBlock(['demo'], opts));
  assert.ok(out1.includes(complexForeign), '含内部空行的多行块整体逐字节保留');
  assert.ok(out1.includes('# 独立尾注释'), '其后独立注释保留');
  assert.ok(!out1.includes('mcp-bili'), '旧 mcp-bili 被替换');
  const out2 = mergeManaged(out1, renderBlock(['demo'], opts));
  assert.equal(out2, out1, '幂等且不产生多余空行');
});

test('#229 扩展清单反复增减 3 轮后外来条目始终各一份、无空行累积', () => {
  let text = mergeManaged('- id: top-level\n  name: top\n', renderBlock(['bili'], opts));
  text = injectBeforeEnd(text, DSH_ENTRIES);
  const rounds = [['bili'], ['bili', 'demo', 'weather'], [], ['demo'], [] , ['bili']];
  for (const ids of rounds) {
    for (let k = 0; k < 3; k++) text = mergeManaged(text, renderBlock(ids, opts));
  }
  assert.equal(countOcc(text, DSH_LLM_PI_AI), 1);
  assert.equal(countOcc(text, DSH_DEFAULT_MODEL), 1);
  assert.equal(countOcc(text, BLOCK_BEGIN), 1);
  assert.equal(countOcc(text, BLOCK_END), 1);
  assert.ok(!text.includes('\n\n\n'), '不产生连续三个换行（多余空行累积）');
  assert.equal(mergeManaged(text, renderBlock(['bili'], opts)), text);
});

test('#229 BEGIN 前无换行且块内有外来内容：补分隔换行，外来内容不泄到标记外', () => {
  const original = `- insert:\n    - id: x\n      name: y${BLOCK_BEGIN}\n${DSH_DEFAULT_MODEL}\n${BLOCK_END}\n`;
  const merged = mergeManaged(original, renderBlock(['bili'], opts));
  assert.equal(/name: y# >>>/.test(merged), false);
  assert.match(merged, /name: y\n# >>>/);
  assert.ok(merged.indexOf(DSH_DEFAULT_MODEL) > merged.indexOf(BLOCK_BEGIN));
  assert.ok(merged.indexOf(DSH_DEFAULT_MODEL) < merged.indexOf(BLOCK_END));
});

// ---- 023：外来 YAML 合并安全（独立 insert 组 / 用户 mcp-* / 空行注释 / 保守拒绝）----

const blockSlice = (text) => text.slice(text.indexOf(BLOCK_BEGIN), text.indexOf(BLOCK_END) + BLOCK_END.length);

test('023 外来独立 - insert: 组保留父行；空 roost 块合法且幂等；有扩展时两组独立', () => {
  const foreignGroup = [
    '- insert:',
    '    - id: user-local-plugin',
    "      name: '@user/local-plugin'",
    '      config:',
    '        foo: bar',
  ].join('\n');
  const foreignBlock = `${BLOCK_BEGIN}\n${foreignGroup}\n${BLOCK_END}\n`;
  const mergedEmpty = mergeManaged(foreignBlock, renderBlock([], opts));
  assert.ok(mergedEmpty.includes('# (暂无已装扩展)'));
  assert.ok(mergedEmpty.includes(foreignGroup), '独立 insert 组连父行逐字节保留');
  assert.equal(assertManagedShape(blockSlice(mergedEmpty)).ok, true, '合并后块结构合法');
  assert.equal(mergeManaged(mergedEmpty, renderBlock([], opts)), mergedEmpty, '空 roost 块幂等');

  const mergedWith = mergeManaged(foreignBlock, renderBlock(['bili'], opts));
  assert.equal(countOcc(mergedWith, '- insert:'), 2, 'roost 组与外来组各自独立，不拆父合并');
  assert.ok(mergedWith.includes(foreignGroup));
  assert.ok(mergedWith.includes('- id: mcp-bili'));
  assert.equal(assertManagedShape(blockSlice(mergedWith)).ok, true);
  assert.equal(mergeManaged(mergedWith, renderBlock(['bili'], opts)), mergedWith, '幂等');
});

test('023 用户自建 mcp-* 条目保留，roost 固定模板生成的条目照常移除', () => {
  const custom = [
    '- insert:',
    '    - id: mcp-my-custom-server',
    "      name: 'my-own-server'",
    '      config:',
    '        url: http://127.0.0.1:9999/sse',
  ].join('\n');
  const roostInner = renderBlock(['bili'], opts).split('\n').slice(1, -1).join('\n');
  const orig = `${BLOCK_BEGIN}\n${roostInner}\n${custom}\n${BLOCK_END}\n`;
  const merged = mergeManaged(orig, renderBlock(['bili'], opts));
  assert.ok(merged.includes('mcp-my-custom-server') && merged.includes('9999'), '用户自建 mcp-* 不被删');
  assert.equal(countOcc(merged, '- id: mcp-bili'), 1, '旧 roost 条目被替换成一份');
  assert.equal(countOcc(merged, '- insert:'), 2);
  assert.equal(mergeManaged(merged, renderBlock(['bili'], opts)), merged, '幂等');
});

test('023 含空行/注释的外来条目原样保留，合并后结构合法', () => {
  const withBlank = `${BLOCK_BEGIN}\n- insert:\n    - id: mcp-old\n      name: 'pkg'\n\n      config:\n        timeout: 30\n${BLOCK_END}\n`;
  const merged = mergeManaged(withBlank, renderBlock([], opts));
  assert.ok(merged.includes("name: 'pkg'\n\n      config:\n        timeout: 30"), '含空行条目逐字节保留');
  assert.equal(assertManagedShape(blockSlice(merged)).ok, true, '不再残留悬空缩进');
  assert.equal(mergeManaged(merged, renderBlock([], opts)), merged, '幂等');
});

test('023 块内 --- 多文档 / 锚点 / 异常缩进：拒绝改文件、原文件逐字节不变、不落备份', (t) => {
  const block = renderBlock(['bili'], opts);
  const badSamples = [
    `${BLOCK_BEGIN}\n---\n- id: other\n${BLOCK_END}\n`,
    `${BLOCK_BEGIN}\n- id: llm\n  name: &anchor x\n${BLOCK_END}\n`,
    `${BLOCK_BEGIN}\n    - id: dangling\n${BLOCK_END}\n`,
  ];
  for (const s of badSamples) assert.throws(() => mergeManaged(s, block), /拒绝改文件|无法判定|多文档|锚点/);

  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const original = badSamples[0];
  fs.writeFileSync(file, original, 'utf8');
  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });
  assert.throws(() => p.render(['bili'], { apply: true }), /拒绝改文件|无法判定|多文档/);
  assert.equal(fs.readFileSync(file, 'utf8'), original, '文件逐字节未动');
  assert.equal(fs.readdirSync(profile).filter((n) => n.includes('roost-bak')).length, 0, '拒绝不落备份');
});

test('023 assertManagedShape 能拒绝悬空缩进/父级缺失的损坏样例', () => {
  const danglingSeq = `${BLOCK_BEGIN}\n# (暂无已装扩展)\n    - id: user-local-plugin\n      name: '@user/local-plugin'\n${BLOCK_END}\n`;
  const danglingMap = `${BLOCK_BEGIN}\n# (暂无已装扩展)\n      config:\n        timeout: 30\n${BLOCK_END}\n`;
  const okBlock = `${BLOCK_BEGIN}\n# (暂无已装扩展)\n${BLOCK_END}\n`;
  assert.equal(assertManagedShape(okBlock).ok, true);
  for (const bad of [danglingSeq, danglingMap]) {
    const res = assertManagedShape(bad);
    assert.equal(res.ok, false, `应拒绝损坏样例：${bad}`);
    assert.ok(res.problems.length > 0);
  }
});

// ---- 037：CRLF 配置兼容 + 重复 ID 校验/去重 ----

const toCrlf = (s) => s.replace(/\n/g, '\r\n');

test('037 CRLF 配置：重复安装不重复、外来条目保留、卸载无残留且输出统一 LF', (t) => {
  const profile = tmpProfile(t);
  const file = join(profile, 'cordis.patch.yml');
  const userTop = '- insert:\n    - id: user-top\n      name: keep-me\n';
  const foreignGroup = '- insert:\n    - id: mcp-custom\n      name: my-own\n      config:\n        url: http://127.0.0.1:9999/sse\n';
  let text = mergeManaged('', renderBlock(['bili', 'demo'], opts));
  text = injectBeforeEnd(text, `${DSH_ENTRIES}${foreignGroup}\n# 独立注释\n`);
  fs.writeFileSync(file, toCrlf(userTop + text), 'utf8');

  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });
  const first = p.render(['bili', 'demo'], { apply: true });
  assert.equal(first.written, true);
  const out = fs.readFileSync(file, 'utf8');
  assert.equal(out.includes('\r'), false, '写回统一 LF，不残留 CR');
  assert.equal(countOcc(out, '- id: mcp-bili'), 1, '重复安装不产生重复 mcp-bili');
  assert.equal(countOcc(out, '- id: mcp-demo'), 1);
  assert.ok(out.includes('- id: mcp-custom'), '用户自建 mcp-* 条目保留');
  assert.ok(out.includes(DSH_LLM_PI_AI) && out.includes(DSH_DEFAULT_MODEL), 'DSH 外来条目逐字节保留');
  assert.ok(out.includes('# 独立注释'));

  const again = p.render(['bili', 'demo'], { apply: true });
  assert.equal(again.changed, false, '规范化后再次渲染幂等');
  assert.equal(again.written, false);

  const removed = p.render(['bili'], { apply: true });
  assert.equal(removed.written, true);
  const after = fs.readFileSync(file, 'utf8');
  assert.equal(countOcc(after, '- id: mcp-demo'), 0, '卸载后 mcp-demo 无残留');
  assert.equal(countOcc(after, '- id: mcp-bili'), 1);
  assert.ok(after.includes('- id: mcp-custom') && after.includes(DSH_DEFAULT_MODEL), '卸载后外来条目仍在');
  assert.equal(after.includes('\r'), false);
});

test('037 CRLF 输入下旧受管条目全部被识别并移除，清空后只剩外来内容与占位', () => {
  let text = mergeManaged('', renderBlock(['bili', 'demo'], opts));
  text = injectBeforeEnd(text, DSH_ENTRIES);
  const crlf = toCrlf(text);
  const emptied = mergeManaged(crlf, renderBlock([], opts));
  assert.equal(/- id: mcp-/.test(emptied), false, 'CRLF 旧条目全部移除，不得残留');
  assert.ok(emptied.includes('# (暂无已装扩展)'));
  assert.ok(emptied.includes(DSH_LLM_PI_AI) && emptied.includes(DSH_DEFAULT_MODEL));
  assert.equal(emptied.includes('\r'), false);
  assert.equal(mergeManaged(emptied, renderBlock([], opts)), emptied, '幂等');
});

test('037 重复受管条目：assertManagedShape 报重复，重绘去重为单份', () => {
  const entryLines = renderBlock(['bili'], opts).split('\n').slice(2, -1).join('\n');
  const dupBlock = `${BLOCK_BEGIN}\n- insert:\n${entryLines}\n${entryLines}\n${BLOCK_END}\n`;
  const shape = assertManagedShape(dupBlock);
  assert.equal(shape.ok, false, '重复 id 必须校验失败');
  assert.ok(shape.problems.some((s) => s.includes('重复') && s.includes('mcp-bili')), shape.problems.join('；'));
  assert.deepEqual(shape.ids, ['bili'], 'ids 去重');

  const merged = mergeManaged(dupBlock, renderBlock(['bili'], opts));
  assert.equal(countOcc(merged, '- id: mcp-bili'), 1, '重绘后重复条目被清掉');
  assert.equal(mergeManaged(merged, renderBlock(['bili'], opts)), merged, '幂等');
  assert.equal(assertManagedShape(merged).ok, true);
});

test('037 传入重复 id：renderBlock/render 去重，不静默写出重复条目', (t) => {
  const block = renderBlock(['bili', 'bili', 'demo', 'bili'], opts);
  assert.equal(countOcc(block, '- id: mcp-bili'), 1);
  assert.deepEqual(assertManagedShape(block).ids, ['bili', 'demo']);

  const profile = tmpProfile(t);
  const p = createExtPatch({ profileDir: profile, dir: opts.dir, apiUrl: opts.apiUrl, roostDir: opts.roostDir });
  const r = p.render(['bili', 'bili'], { apply: true });
  assert.deepEqual(r.ids, ['bili']);
  assert.equal(countOcc(fs.readFileSync(p.file, 'utf8'), '- id: mcp-bili'), 1);
  assert.equal(assertManagedShape(toCrlf(renderBlock(['bili'], opts))).ok, true, 'CRLF 块结构校验同样通过');
});
