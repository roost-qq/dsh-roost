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
  const original = `- insert:\n    - id: x\n      name: y${BLOCK_BEGIN}\nold\n${BLOCK_END}\n`;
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
