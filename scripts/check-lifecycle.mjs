// 生命周期静态门禁：找裸 setInterval / 裸 process.on。
//
// 为什么要有：裸注册不随模块卸载回收。扩展被禁用或卸载后，定时器还在跑、
// 监听还挂着，是真泄漏（表现为同一时刻备份两遍、重载后重复投递）。
// 正解是注册时记住句柄，在卸载路径 clearInterval / off。
//
// 只扫服务端源码 ts-src/，**故意不扫 client-src/**：
// 浏览器端的定时器基本都配了 clearInterval（注册 9 处、清理 24 处），
// 行级正则看不出「注册-清理」的配对关系，纳入只会把成对的清理也报成泄漏。
// 噪声一多，人就会开始无视这道门禁——那比没有门禁更糟。
// 同理不扫 src/（tsc 产物，重复计数且行号对不上源码）、scripts/ 与 test/
// （构建脚本与测试不在插件生命周期内）。
//
// 豁免：在命中行**同行或上一行**写 `// lifecycle-safe: 原因` 或
// `// timer-ok: 原因`。冒号后必须有实质说明——空说明仍然报错，否则
// 豁免会退化成「加个标记就过」的橡皮图章。
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ROOTS = ['ts-src']

const RULES = [
  { re: /(^|[^.\w])setInterval\s*\(/, hint: '裸 setInterval：注册处要能在卸载时 clearInterval' },
  { re: /^\s*process\.on\s*\(/, hint: '裸 process.on：注册处要能在卸载时 off' },
]

/** 冒号后必须跟非空白：`// lifecycle-safe:` 这种空说明不算豁免 */
const WAIVER = /\/\/\s*(?:lifecycle-safe|timer-ok):\s*\S/

/** 纯注释行（`//`、块注释续行 `*`、块注释起始），注释里提到 setInterval 不算命中 */
const COMMENT_LINE = /^\s*(\/\/|\*|\/\*)/

function walk(dir, out) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name)
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules') continue
      walk(p, out)
    } else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
      out.push(p)
    }
  }
  return out
}

const files = []
for (const r of ROOTS) walk(join(ROOT, r), files)

const hits = []
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (COMMENT_LINE.test(line)) continue
    const rule = RULES.find((r) => r.re.test(line))
    if (!rule) continue
    // 豁免只看命中行与紧邻上一行：我方既有风格是把 `// timer-ok: ...` 写在上方
    const waived = WAIVER.test(line) || (i > 0 && WAIVER.test(lines[i - 1]))
    if (waived) continue
    hits.push({ file: relative(ROOT, file).split(sep).join('/'), line: i + 1, hint: rule.hint })
  }
}

if (hits.length === 0) {
  console.log(`生命周期门禁：${files.length} 个文件，0 处待定性`)
  process.exit(0)
}

for (const h of hits) console.error(`${h.file}:${h.line}  ${h.hint}`)
console.error('')
console.error(`生命周期门禁：${files.length} 个文件，${hits.length} 处裸注册未定性。`)
console.error('处理方式：把句柄存下来在卸载路径清理；确实与进程同生命周期，再加 // lifecycle-safe: 原因')
// 命中必须阻断：只报告不阻塞等于没有门禁（参考实现就是只打印计数，别照抄）
process.exit(1)
