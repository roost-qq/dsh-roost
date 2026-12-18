/**
 * 164：U04 残余两规则（变量根递归删除 / Python 内联运行期删除）。
 *
 * V1–V2  `rm -rf ${ROOT}/` / `$ROOT/` 变量根命中；普通相对路径、显式子路径、echo 不误伤
 * P1–P4  `python -c "shutil.rmtree(...)"` 与 `os.system("rm -rf /")` 命中；
 *        `python -c "print(...)"`、字符串里的同名字样、普通脚本执行不误伤
 * X1     调用入口（dangerScanArgs → isDangerousCommand）判定与直接调用一致
 * 既有 050/066 规则（danger-deep / safety-residual / safety）保持原判，不在此文件重复。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isDangerousCommand, dangerScanArgs } from '../src/safety.js';

const run = (c) => isDangerousCommand('bash', { command: c });

const danger = (c, key) => {
  const r = run(c);
  assert.equal(r.dangerous, true, `${c} 应判危险（实际 ${r.dangerous}）`);
  if (key) assert.equal(r.key, key, `${c} 的 key 应为 ${key}，实际 ${r.key}`);
};

const safe = (c) => {
  const r = run(c);
  assert.equal(r.dangerous, false, `${c} 不该判危险（实际 key=${r.key}）`);
};

/* ---------------- 规则 1：变量根递归删除 ---------------- */

test('V1 rm -rf 变量根（${ROOT}/、$ROOT/、带引号、/*）命中 rm-var-root', () => {
  for (const c of [
    'rm -rf ${ROOT}/',
    'rm -rf $ROOT/',
    'rm -rf "$ROOT/"',
    "rm -rf '${ROOT}'",
    'rm -rf ${ROOT}/*',
    'rm -r -f ${DATA_ROOT}/',
    'rm -rf --recursive ${ROOT}/',
  ]) {
    danger(c, 'rm-var-root');
  }
});

test('V2 变量根边界：相对路径、显式子路径、echo/纯文本不误伤', () => {
  for (const c of [
    'rm -rf ./node_modules',
    'rm -rf build/',
    'rm -rf ${ROOT}/cache',
    'rm -rf $ROOT/build/tmp',
    'rm -rf ./${ROOT}/',
    'rm -rf /tmp/build-cache',
    'echo "rm -rf ${ROOT}/"',
    'printf %s "rm -rf $ROOT/"',
  ]) {
    safe(c);
  }
});

test('V3 变量根在命令替换 / shell -c 载荷里同样命中', () => {
  danger('bash -c "rm -rf ${ROOT}/"', 'rm-var-root');
  danger('eval "rm -rf $ROOT/"', 'rm-var-root');
  danger('cd /tmp && rm -rf ${ROOT}/', 'rm-var-root');
});

/* ---------------- 规则 2：Python 内联运行期删除 ---------------- */

test('P1 python -c shutil.rmtree(...) 命中 py-rmtree', () => {
  for (const c of [
    'python -c "import shutil; shutil.rmtree(\'/\')"',
    'python3 -c \'import shutil; shutil.rmtree("/tmp/data")\'',
    'python3.11 -c "import shutil;shutil.rmtree(\\"/\\")"',
    'python -c "from shutil import rmtree; rmtree(\'/\')"',
    'python -c "import shutil as s; s.rmtree(\'/\')"',
  ]) {
    danger(c, 'py-rmtree');
  }
});

test('P2 普通 python -c（print / 数学 / 只读）不误伤', () => {
  for (const c of [
    'python -c "print(\'hello\')"',
    'python3 -c "print(1 + 1)"',
    'python -c "import os; print(os.getcwd())"',
    'python -c "print(\'shutil.rmtree is only a name\')"',
    'python -c "import shutil; print(shutil.__name__)"',
    'python script.py',
  ]) {
    safe(c);
  }
});

test('P3 python -c 调 os.system / subprocess 删除命中 py-exec；正常 shell 字符串命令不误伤', () => {
  danger('python -c "import os; os.system(\'rm -rf ${ROOT}/\')"', 'py-exec');
  danger('python -c "import subprocess; subprocess.run(\'rm -rf ${ROOT}/\', shell=True)"', 'py-exec');
  assert.equal(run('python -c "import os; os.system(\'rm -rf /\')"').dangerous, true, 'os.system rm -rf / 也危险');
  safe('python -c "import os; os.system(\'ls -la /tmp\')"');
  safe('python -c "import os; os.system(\'echo rm -rf nothing\')"');
});

test('P4 python 内联多行 / 变量赋值形式仍命中；负边界：非 -c 内联不在本规则', () => {
  danger("python -c 'import shutil\nshutil.rmtree(\"build\")'", 'py-rmtree');
  danger("python3 -c 'import os\nos.system(\"rm -rf ${ROOT}/\")'", 'py-exec');
  safe('python3 -m pytest');
  safe("node -e \"console.log('hi')\"");
});

/* ---------------- 入口一致性 ---------------- */

test('X1 dangerScanArgs 入口判定一致（V1/P1 命中，V2/P2 边界 SAFE）', () => {
  for (const [c, key] of [
    ['rm -rf ${ROOT}/', 'rm-var-root'],
    ['python -c "import shutil; shutil.rmtree(\'/\')"', 'py-rmtree'],
  ]) {
    const r = isDangerousCommand('bash', dangerScanArgs({ command: c }));
    assert.equal(r.dangerous, true, `${c} 经 dangerScanArgs 应判危险`);
    assert.equal(r.key, key, `${c} 经 dangerScanArgs 的 key 应为 ${key}，实际 ${r.key}`);
  }
  for (const c of ['rm -rf ./node_modules', 'python -c "print(1)"']) {
    const r = isDangerousCommand('bash', dangerScanArgs({ command: c }));
    assert.equal(r.dangerous, false, `${c} 经 dangerScanArgs 不该判危险（实际 key=${r.key}）`);
  }
});
