import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 发布前闸门（`prepack`）—— npm 打包与发布时**自动**跑，不需要任何人工步骤。
 *
 * 🔴 为什么必须存在：`lib/client.js` 的标记块是 `lib/client-parts/` 的拼接产物，
 * `lib/library-model.js` 同理。源与产物不同步时**发出去的包照样能跑**（产物已经是对的），
 * 但装的人改分片就静默失效，而且下一个改源码的人会基于一份假的产物工作。
 * 这类错只有机械检查能拦住，靠「发布前记得跑一次」是守不住的。
 *
 * 🔴 逐文件跑测试而不是 `node --test`：`--test` 会自己 spawn 子进程，在受限沙箱里
 * 直接 EPERM（本机实测），一次环境问题会伪装成「测试失败」。逐文件既绕开它，
 * 又能明确指出是哪一个文件红了 —— 发布失败时那句话就是唯一的线索。
 */

const root = fileURLToPath(new URL('..', import.meta.url))

/**
 * CR-14 纯函数：仅当确属沙箱禁止子进程（无断言失败特征）时允许跳过。
 * 有 AssertionError / ERR_ASSERTION 一律不跳过，避免把真实回归洗成环境限制。
 */
export function shouldSkipAsSandboxError({ status, errorCode, output = '', allowSubprocessTests = false } = {}) {
  if (allowSubprocessTests) return false
  if (status === 0) return false
  if (errorCode === 'EPERM') return true
  const text = typeof output === 'string' ? output : String(output ?? '')
  return !/\bAssertionError\b|\bERR_ASSERTION\b/.test(text) && /\b(?:spawn|spawnSync)\b[^\n]*EPERM/.test(text)
}

/**
 * 删一个**只用于诊断**的临时文件，删不掉就算了。
 *
 * 🔴 `rmSync` 的 `force: true` 只忽略「文件不存在」，**不忽略 EPERM**。Windows 上刚被
 * 子进程写过的文件常常还挂着几毫秒（句柄延迟释放、杀软扫描），于是闸门在**全部测试都通过
 * 之后**挂在删日志这一行 —— 一次纯属环境噪音的失败，报的却是「发布被拒绝」。
 * 这类文件本来就不该有决定权。
 */
const sleepSync = ms => {
  const buffer = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(buffer, 0, 0, ms)
}

const removeQuietly = path => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(path, { force: true })
      return
    } catch {
      // 退了 5 次还删不掉就留着：它不影响打包，也不在 files 白名单里，不会进包。
      if (attempt === 4) return
      sleepSync(20 * (attempt + 1))
    }
  }
}

function main() {
const failures = []
/** 跑不起来但**不是代码问题**的用例（沙箱禁子进程）。它们不阻断发布，但必须被说出来。 */
const skipped = []
const run = (label, args, options = {}) => {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit', ...options })
  if (result.status !== 0) failures.push(label + '（退出码 ' + String(result.status ?? 'unset') + '）')
}

// 1) 源与产物必须同步；与 check.mjs 的静态/冒烟闸门完全对齐。
run('分片与 lib/client.js 不同步', ['scripts/sync-client-parts.mjs', '--check'])
run('library-model 源与产物不同步', ['scripts/sync-library-model.mjs', '--check'])
run('宿主模块与浏览器分片的同名实现已分叉', ['scripts/check-mirrored-helpers.mjs', '--check'])
run('paper-sheets 与 client.js 内嵌块不同步', ['scripts/sync-paper-sheets.mjs', '--check'])
run('决策编号文档引用检查失败', ['scripts/check-doc-refs.mjs'])
run('客户端/工具注册冒烟失败', ['scripts/smoke.mjs'])

// 2) 每个参与运行的模块都得能加载（找语法错，比等 Node import 时才炸早一步）。
if (existsSync(join(root, 'lib'))) {
  for (const entry of readdirSync(join(root, 'lib')).filter(name => name.endsWith('.js')).sort()) {
    run('语法检查失败 lib/' + entry, ['--check', join(root, 'lib', entry)])
  }
} else {
  failures.push('lib/ 不存在')
}

// 3) 测试。发布出去的东西没人会替你跑一遍，所以在这里跑。
// 🔴 用 `node <文件>` 而不是 `node --test <文件>`：后者会为每个文件 spawn 一个子进程，
// 在受限沙箱里直接 EPERM（本机实测），于是**所有**用例都「失败」—— 那是运行方式的问题，
// 不是代码的问题，而它会把真正的回归淹没在一片红里。
const testDir = join(root, 'test')
if (existsSync(testDir)) {
  for (const entry of readdirSync(testDir).filter(name => name.endsWith('.test.js')).sort()) {
    // 🔴 输出重定向到**文件**而不是管道：受限沙箱里 pipe 型 stdio 一律 EPERM，
    // 而 inherit 又看不到输出（判断不了"是环境还是代码"）。文件两头都不碰。
    const logPath = join(root, `.prepack-test.${process.pid}.log`)
    const fd = openSync(logPath, 'w')
    let result
    try {
      result = spawnSync(process.execPath, [join('test', entry)], { cwd: root, stdio: ['ignore', fd, fd] })
    } finally {
      closeSync(fd)
    }
    if (result.status === 0) { removeQuietly(logPath); continue }
    const output = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
    removeQuietly(logPath)
    // 🔴 「跑不起来」与「跑出来是坏的」必须分开。四个文件要起 powershell 或子进程
    // （metadata-fetch / mineru-sdk / picker / rename），受限沙箱一律 EPERM —— 本机实测：
    // 同一份代码在完整权限下它们全绿。把环境限制当成发布阻断，等于让闸门永远红着，
    // 而永远红着的闸门最后一定会被绕过（这正是它比没有闸门更糟的地方）。
    if (shouldSkipAsSandboxError({ status: result.status, errorCode: result.error?.code, output, allowSubprocessTests: process.env.DSH_PAPER_ALLOW_SUBPROCESS_TESTS === '1' })) {
      skipped.push('test/' + entry + '（沙箱禁止子进程，发布机跑不了这一项）')
      continue
    }
    failures.push('测试失败 test/' + entry + '（退出码 ' + String(result.status ?? 'unset') + '）')
  }
} else {
  failures.push('test/ 不存在')
}

// 4) 发布产物的边界：不该进包的东西一旦混进去，就再没人会去删它。
//    只查 files 白名单（磁盘上有 docs/ test/ 是正常的，它们本来就该在仓库里）。
try {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const files = Array.isArray(manifest.files) ? manifest.files : []
  if (files.length === 0) failures.push('package.json 缺 files 白名单：没有它会把整个仓库打进包里')
  for (const forbidden of ['docs', 'test', 'scripts', 'node_modules', '.github']) {
    if (files.some(entry => entry === forbidden || entry.startsWith(forbidden + '/'))) {
      failures.push('files 白名单里不该出现 ' + forbidden + '/（发布产物只留运行必需的东西）')
    }
  }
  // 运行时真正用到的那些，漏了就是装完加载失败。
  for (const required of ['lib', 'cordis.patch.yml']) {
    if (!files.includes(required)) failures.push('files 白名单缺 ' + required + '（装完会加载失败）')
  }
  // 维护规则不进包：AGENTS.md 是给改代码的人的（它引用的 docs/ 也不进包），
  // 混进白名单只会在 npm 页面上多出一个自说自话的孤立页面。
  if (files.includes('AGENTS.md')) {
    failures.push('files 白名单里不该出现 AGENTS.md（那是维护规则，不进 npm 包）')
  }
  // README 是对外门面：相对链接只能指向包里真有的东西。docs/ 与 AGENTS.md 都在
  // 白名单之外，写进 README 就等于在 npm 页面上留一个 404。
  if (existsSync(join(root, 'README.md'))) {
    const readmeText = readFileSync(join(root, 'README.md'), 'utf8')
    for (const match of readmeText.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1]
      // 绝对 URL 不属于包内文件，不归这道闸门管。
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
      if (/(^|\/)docs\/|(^|\/)AGENTS\.md/.test(target)) {
        failures.push('README.md 链接了 ' + target + '（不在包里，npm 页面上是死链）')
      }
    }
  }
  // 三方许可声明：不在白名单里就不会进包，装了的人看不到自己装了些什么。
  if (!files.includes('THIRD_PARTY_NOTICES.md')) {
    failures.push('files 白名单缺 THIRD_PARTY_NOTICES.md（三方组件的许可声明不会随包发布）')
  } else if (!existsSync(join(root, 'THIRD_PARTY_NOTICES.md'))) {
    failures.push('THIRD_PARTY_NOTICES.md 在白名单里但磁盘上不存在')
  }
} catch (error) {
  failures.push('读不出 package.json：' + String(error?.message ?? error))
}

if (skipped.length > 0) {
  console.log('\nprepack 跳过（环境限制，不是代码问题）：')
  for (const item of skipped) console.log('  · ' + item)
}
if (failures.length > 0) {
  console.error('\nprepack 拒绝发布：')
  for (const failure of failures) console.error('  · ' + failure)
  process.exit(1)
}
console.log('prepack: 源与产物同步、语法通过、测试通过、发布边界干净。')
}

// 仅在作为脚本直接执行时跑发布闸门；单测 import shouldSkipAsSandboxError 不触发打包/测试。
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main()
}
