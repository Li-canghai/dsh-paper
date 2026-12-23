import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { childEnvironment } from './mineru-sdk.js'

/**
 * 「这台电脑能不能渲染原页 / 解析 PDF」的**自检**。
 *
 * 🔴 为什么需要它：页面图与解析都靠一条外部链 —— `uvx --from pypdfium2 python helper`。
 * 换台电脑最常见的情形是**这台机器根本没有 uv**，此时界面上只有一句
 * 「页面图渲染暂不可用」，用户不知道该装什么、装完要不要重启。这个模块把
 * 「缺什么、怎么装」变成结构化的一份结果，由设置卡直接显示。
 *
 * 本模块**只读**：不安装、不改配置、不写盘；探测失败一律如实报告，不抛。
 */

/** 与 page-image.js / pdf-metadata.js / mineru-sdk.js 同款白名单：只认 uvx。 */
const DEFAULT_COMMAND = 'uvx'
const UVX_COMMANDS = ['uvx', 'uvx.exe']
/** 探测只想知道「在不在」，给它几百毫秒足够；慢到超时本身就是一条结论。 */
const DEFAULT_TIMEOUT_MS = 8000

/**
 * 各平台的安装指引。**命令是给人复制去执行的**，所以给整条、不带占位符。
 *
 * @param {string} platform `process.platform`
 */
function installHints(platform) {
  if (platform === 'win32') {
    return [
      { id: 'uv', title: '安装 uv（自带 uvx）', command: 'winget install --id=astral-sh.uv -e', note: '装完重开 DSH Desktop，否则新 PATH 不会进已运行的进程。' },
      { id: 'uv-pip', title: '没有 winget 时', command: 'python -m pip install uv', note: '需要本机已有 Python 3.10 或更新。' },
    ]
  }
  if (platform === 'darwin') {
    return [
      { id: 'uv', title: '安装 uv（自带 uvx）', command: 'brew install uv', note: '或 curl -LsSf https://astral.sh/uv/install.sh | sh' },
    ]
  }
  return [
    { id: 'uv', title: '安装 uv（自带 uvx）', command: 'curl -LsSf https://astral.sh/uv/install.sh | sh', note: '装完重开 DSH Desktop。' },
  ]
}

/** 一次探测的结论骨架。`available` 为假时 `reason` 一定有话说。 */
function unavailable(reason, extra = {}) {
  return { available: false, reason, version: '', command: '', ...extra }
}

/**
 * 跑一次 `<command> --version`。ENOENT = 没装；其它失败也要如实带回 stderr 尾巴。
 *
 * @param {{command: string, parentEnv?: object, timeoutMs?: number, runProbe?: Function}} options
 */
async function runVersionProbe(options = {}) {
  const command = typeof options.command === 'string' && options.command.trim() !== '' ? options.command.trim() : DEFAULT_COMMAND
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const run = typeof options.runProbe === 'function' ? options.runProbe : spawnVersion
  return run({ command, env: childEnvironment({}, options.parentEnv ?? process.env), timeoutMs })
}

/** 默认实现：起一个极短命的子进程读版本号。stdout 按字节收，最后一次性解码。 */
function spawnVersion(launch) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(launch.command, ['--version'], {
        env: launch.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, missing: false, detail: String(error?.message ?? error) })
      return
    }
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, missing: false, detail: `探测超过 ${launch.timeoutMs} ms` })
    }, launch.timeoutMs)
    timer.unref?.()
    child.stdout.on('data', chunk => { stdout = Buffer.concat([stdout, Buffer.from(chunk)]) })
    child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, Buffer.from(chunk)]) })
    // ENOENT 就是「这台电脑没装」，与「装了但跑不起来」要分开：修法完全不同。
    child.on('error', error => finish({ ok: false, missing: error?.code === 'ENOENT', detail: String(error?.message ?? error) }))
    child.on('close', code => {
      const out = stdout.toString('utf8').trim()
      if (code === 0) return finish({ ok: true, version: out.split(/\r?\n/)[0] ?? '' })
      const detail = stderr.toString('utf8').trim() || out
      finish({ ok: false, missing: false, detail: detail === '' ? `退出码 ${code}` : detail })
    })
  })
}

/**
 * 探测本机的页面图渲染器。
 *
 * 判据只有一条：`uvx --version` 能不能跑通。包装没装**不在这里判断** ——
 * 它是首次运行时由 uv 自己下载的，判它只会给出误导性的「不可用」。
 *
 * @param {{command?: string, parentEnv?: object, platform?: string, timeoutMs?: number, runProbe?: Function}} [options]
 * @returns {Promise<{available: boolean, reason: string, version: string, command: string,
 *                    launcherIsUvx: boolean, hints: {id: string, title: string, command: string, note: string}[],
 *                    fix: string}>}
 */
export async function probeRenderer(options = {}) {
  const configured = typeof options.command === 'string' ? options.command.trim() : ''
  const command = configured === '' ? DEFAULT_COMMAND : configured
  const platform = typeof options.platform === 'string' ? options.platform : process.platform
  const hints = installHints(platform)
  const launcherIsUvx = UVX_COMMANDS.includes(basename(command).toLowerCase())
  const base = { version: '', command, launcherIsUvx, hints, fix: '' }

  if (!launcherIsUvx) {
    // 与 page-image.js 同一判定：--from 的语义只对 uvx 成立，别的启动器只会给出看不懂的报错。
    return {
      ...base,
      ...unavailable(`启动器 ${command} 不是 uvx`, {
        fix: `把插件配置的 mineruCommand 改回 uvx，或指向 uvx.exe 的完整路径。`,
      }),
    }
  }

  // 🔴 自检**自己绝不能抛**：它是设置卡上的一块面板，一条异常会让整张卡渲染不出来。
  // 探不动就如实报「不可用 + 原因」，比让界面崩掉有用得多。
  let probe
  try {
    probe = await runVersionProbe({ command, parentEnv: options.parentEnv, timeoutMs: options.timeoutMs, runProbe: options.runProbe })
  } catch (error) {
    return {
      ...base,
      ...unavailable(`探测失败：${error instanceof Error ? error.message : String(error)}`, {
        fix: '这通常是环境问题而不是安装问题；先确认能在终端里直接跑 uvx --version。',
      }),
    }
  }
  if (probe.ok === true) {
    return { available: true, reason: '', version: probe.version ?? '', command, launcherIsUvx, hints, fix: '' }
  }
  if (probe.missing === true) {
    return {
      ...base,
      ...unavailable(`找不到 ${command}`, {
        fix: '按下面的命令装一次 uv（自带 uvx），装完重开 DSH Desktop。',
      }),
    }
  }
  return {
    ...base,
    ...unavailable(`${command} 跑不起来：${probe.detail ?? '未知原因'}`, {
      fix: '若 uv 已装仍是这个报错，把插件配置的 mineruCommand 设成 uvx.exe 的完整路径。',
    }),
  }
}
