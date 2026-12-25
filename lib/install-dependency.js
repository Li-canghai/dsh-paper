import { spawn } from 'node:child_process'

import { childEnvironment, killProcessTree } from './mineru-sdk.js'

/**
 * 「一键装依赖」—— 设置页自检卡上那个按钮的后端。
 *
 * 🔴 **只认这里写死的命令，不接受客户端传命令。** 这是插件里唯一会替用户执行安装的地方，
 * 它的输入面必须窄到「选一条预置命令」，而不是「跑一个字符串」—— 否则任何能发同源请求的东西
 * 都能在这台机器上执行任意命令。这也是它与 `runVersionProbe` 最大的不同：那个只跑 --version。
 *
 * 🔴 与 renderer-status 的分工：那边**只读**（探「装没装」），这边**只写**（装）。分开的理由是
 * 设置页每次打开都会探一次，如果把装也塞进探测里，打开设置页就成了副作用。
 */

/** 与 renderer-status 的 installHints 用同一组 id —— 界面上按钮和它是同一条建议。 */
const INSTALLERS = Object.freeze({
  win32: Object.freeze({
    uv: Object.freeze({ command: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e', '--accept-source-agreements', '--accept-package-agreements'] }),
    'uv-pip': Object.freeze({ command: 'python', args: ['-m', 'pip', 'install', 'uv'] }),
  }),
  darwin: Object.freeze({
    uv: Object.freeze({ command: 'brew', args: ['install', 'uv'] }),
  }),
  linux: Object.freeze({
    uv: Object.freeze({ command: 'sh', args: ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh'] }),
  }),
})

/** 一条安装命令跑多久算失败：winget 在慢网下确实会跑到一分钟以上。 */
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000

/**
 * 这一台机器上有哪些可执行的安装方式（供界面决定显示哪几个按钮）。
 *
 * @param {string} platform process.platform
 * @returns {{id: string, available: boolean}[]}
 */
export function installerIdsOf(platform) {
  const table = INSTALLERS[platform] ?? INSTALLERS.linux
  return Object.keys(table).map(id => ({ id, available: true }))
}

/**
 * 跑一条预置安装命令。
 *
 * 🔴 失败必须带回**真实输出**（stderr 优先）：用户点的是「一键安装」，装不上时他唯一的线索
 * 就是这条命令说了什么。只说一句「安装失败」等于让他重来一次还是不知道为什么。
 *
 * @param {{id: string, platform?: string, parentEnv?: object, timeoutMs?: number, runInstall?: Function}} options
 * @returns {Promise<{ok: boolean, id: string, command: string, output: string, reason: string}>}
 */
export async function installDependency(options = {}) {
  const id = typeof options.id === 'string' ? options.id : ''
  const platform = typeof options.platform === 'string' ? options.platform : process.platform
  const table = INSTALLERS[platform] ?? INSTALLERS.linux
  const recipe = table[id]
  const label = recipe === undefined ? '' : recipe.command + ' ' + recipe.args.join(' ')
  if (recipe === undefined) {
    return { ok: false, id, command: '', output: '', reason: '没有这个依赖的安装方式：' + (id === '' ? '(空)' : id) }
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const run = typeof options.runInstall === 'function' ? options.runInstall : spawnInstall
  let outcome
  try {
    outcome = await run({ command: recipe.command, args: recipe.args, env: childEnvironment({}, options.parentEnv ?? process.env), timeoutMs })
  } catch (error) {
    return { ok: false, id, command: label, output: '', reason: '安装命令没能启动：' + String(error?.message ?? error) }
  }
  if (outcome.ok === true) return { ok: true, id, command: label, output: outcome.output ?? '', reason: '' }
  return { ok: false, id, command: label, output: outcome.output ?? '', reason: outcome.reason ?? '安装命令失败' }
}

/** 默认实现：跑安装命令，收下两路输出。 */
function spawnInstall(launch) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(launch.command, launch.args, {
        env: launch.env,
        windowsHide: true,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, reason: String(error?.message ?? error), output: '' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      finish({ ok: false, output: (stderr + stdout).trim(), reason: `安装超过 ${Math.round(launch.timeoutMs / 1000)} 秒，已中止` })
    }, launch.timeoutMs)
    timer.unref?.()
    // 只留尾部：winget 的进度条会刷出几万行，整段回给浏览器等于把一段终端日志塞进抽屉。
    const keep = text => (text.length > 4000 ? text.slice(-4000) : text)
    child.stdout.on('data', chunk => { stdout = keep(stdout + Buffer.from(chunk).toString('utf8')) })
    child.stderr.on('data', chunk => { stderr = keep(stderr + Buffer.from(chunk).toString('utf8')) })
    child.on('error', error => finish({
      ok: false,
      output: stderr.trim(),
      // winget / brew 不存在与「装了但失败」是两种修法，必须分开。
      reason: error?.code === 'ENOENT'
        ? `这台电脑找不到 ${launch.command}，请改用下一条安装方式`
        : String(error?.message ?? error),
    }))
    child.on('close', code => {
      const output = (stderr.trim() === '' ? stdout : stderr).trim()
      if (code === 0) return finish({ ok: true, output })
      finish({ ok: false, output, reason: output === '' ? `安装命令退出码 ${code}` : output.split(/\r?\n/).slice(-1)[0] })
    })
  })
}
