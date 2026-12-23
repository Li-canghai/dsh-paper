import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 改版本号并交给 CI 发布。
 *
 * 用法：
 *   node scripts/release.mjs 0.9.0   把版本改成 0.9.0，过闸门，提交，推送；CI 接手发布
 *   node scripts/release.mjs --dry-run 0.9.0   只演算，不写文件
 *
 * 🔴 **版本号必须显式给**，不从 commit message 推断。
 * 早先的实现按 `feat:` / `!:` 自动推档位，那条路有两个问题：
 *   1. 「发不发」变成「代码进了主干」的副作用。npm 上已发布的版本不可覆盖、不可删除，
 *      任何一次顺手提交都可能产生一个版本。
 *   2. 版本号由脚本猜，人就没法用 `0.9.0` 这样的整数分档表达「这一批值得一个 minor」。
 * 现在版本号是人给的输入，脚本只负责把它写对、验对、送出去。
 *
 * 🔴 本脚本**不打 tag、不 publish**。
 * tag 与 publish 都交给 .github/workflows/dsh-paper-release.yml：它盯着
 * package.json 的 version 变化，先查 npm 判断这个版本是否已存在（幂等），
 * 过发布闸门，然后自己打 tag 并 publish。
 * 让 CI 打 tag 而不是人打，tag 才恒等于实际发出去的那个版本 ——
 * 人忘了打 tag 是**静默失败**：commit 推上去了、界面上一切正常，npm 上什么都不会发生。
 *
 * 🔴 **必须在能起子进程的环境里跑**（full-access / 普通终端）。
 * 脚本靠 `spawnSync` 读 git 的输出，而受限沙箱（workspace-write 档）禁止
 * 管道型 stdio，于是会挂在：
 *     Error: git status --porcelain -- . 跑不起来：spawnSync git EPERM
 * 这不是脚本的 bug，也不是 git 的问题 —— 是这个进程不被允许建管道。
 * 受限档下要让 agent 跑它，必须提权到 danger-full-access；提不了权就退回到手工做
 * 同样四步：改 `package.json` 与 `package-lock.json` 的 version → 只暂存这两个文件 →
 * 提交 → `git push origin HEAD`。剩下的 tag 与 publish 本来就在 CI 里，不受本地权限影响。
 */

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const positional = args.filter(argument => !argument.startsWith('--'))

const step = (label, command, commandArgs, options = {}) => {
  // 🔴 Windows 上 `npm` 是 `npm.cmd`，而 .cmd 不是可执行文件 —— `spawnSync` 不带 shell
  // 会直接返回 `status: null` + `error: ENOENT`。原来的判据只看 status !== 0，
  // 于是报的是「失败（退出码 unset）」：既没说清是什么错，也看不出是根本没能启动。
  // 加 shell 让 cmd.exe 去解析它，同时把 error 单独报出来。
  const shell = process.platform === 'win32' && /\.cmd$/i.test(command)
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: 'inherit', shell, ...options })
  if (result.error) {
    console.error('\n发布中止：' + label + ' 跑不起来 —— ' + String(result.error.message ?? result.error))
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error('\n发布中止：' + label + ' 失败（退出码 ' + String(result.status ?? 'unset') + '）')
    process.exit(1)
  }
  return result
}

/**
 * 取一条命令的输出。
 *
 * 🔴 失败必须抛，「命令出错」不能表现成「输出为空」：这条路径原来返回 `''`，
 * 受限沙箱里 `spawnSync` 取管道输出会 EPERM，于是 `git log` 拿到空串、脚本心平气和地
 * 说「没有任何 commit，没有要发的」并以 0 退出 —— 一次本该报警的失败，伪装成了一次
 * 「确实没东西可发」的正常结论。
 *
 * ⚠️ 也正因为走管道，**本函数在受限沙箱里根本起不来**（EPERM）。见到这个报错时不要怀疑
 * 命令本身，提权重跑；提不了就按文件头注释里那四步手工做。
 */
const capture = (command, commandArgs) => {
  const result = spawnSync(command, commandArgs, { cwd: root, encoding: 'utf8' })
  if (result.error) throw new Error(command + ' ' + commandArgs.join(' ') + ' 跑不起来：' + String(result.error.message ?? result.error))
  if (result.status !== 0) throw new Error(command + ' ' + commandArgs.join(' ') + ' 失败（退出码 ' + String(result.status) + '）：' + String(result.stderr ?? '').trim().slice(0, 400))
  return String(result.stdout ?? '').trim()
}

const manifestPath = join(root, 'package.json')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const current = String(manifest.version ?? '0.0.0')

const next = positional[0]
if (next === undefined) {
  console.error('用法：node scripts/release.mjs <版本号> [--dry-run]')
  console.error('例如：node scripts/release.mjs ' + current.split('.').map((part, index) => (index === 2 ? Number(part) + 1 : part)).join('.'))
  console.error('\n当前版本 ' + current + '。版本号必须显式给 —— 本脚本不再从 commit message 推断。')
  process.exit(1)
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(next)) {
  console.error('发布中止：' + next + ' 不是合法的 semver 版本号（形如 0.9.0 或 0.9.0-rc.1）')
  process.exit(1)
}
if (next === current) {
  console.error('发布中止：版本号还是 ' + current + '，没有改动。')
  console.error('CI 盯着 package.json 的 version 变化，版本没变就不会有发布。')
  process.exit(1)
}

const [curMajor, curMinor, curPatch] = current.split('-')[0].split('.').map(Number)
const [nxtMajor, nxtMinor, nxtPatch] = next.split('-')[0].split('.').map(Number)
const order = nxtMajor - curMajor || nxtMinor - curMinor || nxtPatch - curPatch
if (order < 0) {
  console.error('发布中止：' + next + ' 比当前版本 ' + current + ' 低。npm 不接受倒退的版本号。')
  process.exit(1)
}

console.log('当前 ' + current + ' → 发布 ' + next)
if (dryRun) {
  console.log('--dry-run：不写文件、不提交、不推送。')
  process.exit(0)
}

// 1) 先过闸门。放在最前面：此时工作树还没被改过，失败什么都不用回滚。
//    注意这道闸门在 CI 里还会再跑一次（node scripts/prepack.mjs），这里跑是为了
//    在版本号已经写进文件、commit 已经做出来之前就失败。
step('prepack 闸门', process.execPath, ['scripts/prepack.mjs'])

// 2) 工作树必须是干净的。别把别人的改动裹进这次发布。
if (capture('git', ['status', '--porcelain', '--', '.']) !== '') {
    console.error('发布中止：dsh-paper 工作树有未提交的改动，先提交它们')
  process.exit(1)
}

// 3) 改版本号。
manifest.version = next
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
// 🔴 lockfile 也要跟着改：它顶层与 packages[''] 里各存一份 version，
// 只改 package.json 会留下两份互相矛盾的版本号，且发布后工作树是脏的 ——
// 下一次发版会被「工作树必须干净」那道检查拦下来，而人看到的只是「发布中止」。
const lockPath = join(root, 'package-lock.json')
let lockChanged = false
try {
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  if (lock.version !== next || (lock.packages && lock.packages[''] && lock.packages[''].version !== next)) {
    lock.version = next
    if (lock.packages && lock.packages['']) lock.packages[''].version = next
    writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n')
    lockChanged = true
  }
} catch (error) {
  // 没有 lockfile 是这个包的正常形态之一；读得出却写不进才是问题。
  if (error?.code !== 'ENOENT') throw error
}

// 4) 提交。只提交版本号那两个文件 —— 别顺手带上别的东西。
const files = lockChanged ? ['package.json', 'package-lock.json'] : ['package.json']
step('提交版本号', 'git', ['commit', '-m', 'chore(dsh-paper): 发布 v' + next, '--', ...files])

// 5) 推送。到这里为止人能做的都做完了，剩下交给 CI。
//
// 🔴 不推 tag：tag 由 CI 在 publish 之前自己打，这样它恒等于实际发出去的版本。
step('推送', 'git', ['push', 'origin', 'HEAD'])

console.log('\n已推送 v' + next + '。')
console.log('CI 会在 Actions 里跑「dsh-paper release」：查 npm → 过闸门 → 打 tag dsh-paper-v' + next + ' → publish。')
console.log('查看进度：gh run list --workflow=dsh-paper-release.yml --limit 1')
