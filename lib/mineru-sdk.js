import { spawn } from 'node:child_process'
import { basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const HELPER_PATH = fileURLToPath(new URL('./mineru-sdk-helper.py', import.meta.url))
const RESULT_BEGIN = 'DSH-PAPER-MINERU-BEGIN'
const RESULT_END = 'DSH-PAPER-MINERU-END'
const MAX_STDOUT_BYTES = 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024
/**
 * 启动器:与官方 `@deepseek-ai/dsh-mcp-client` 的 mineru 行同款。Windows 上 uvx 不在 PATH
 * 时由插件 config 的 `mineruCommand` 覆盖(见 index.js 的接线),不再读环境变量。
 */
const DEFAULT_COMMAND = 'uvx'
// Pin the SDK itself: the MCP formatter omits structured results and leaves its SDK unpinned.
const DEFAULT_PACKAGE_SPEC = 'mineru-open-sdk==0.2.5'
const UVX_COMMANDS = ['uvx', 'uvx.exe']
const INHERITED_ENV = [
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'HOME',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)',
  'CommonProgramFiles', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'NO_COLOR', 'FORCE_COLOR', 'CI',
]

/**
 * The environment a controlled child process gets.
 *
 * Only the names in {@link INHERITED_ENV} are copied from the parent, so a harness
 * credential (`MINERU_API_TOKEN` and friends) never reaches a child that renders output a
 * dialog or a spill file could echo back. `serverEnv` names are added on top of that.
 *
 * @param serverEnv - values this child needs beyond the inherited set.
 * @param parentEnv - the environment to read the inherited names from.
 * @returns the child environment.
 */
export function childEnvironment(serverEnv, parentEnv) {
  const env = {}
  for (const name of INHERITED_ENV) {
    if (typeof parentEnv[name] === 'string') env[name] = parentEnv[name]
  }
  // 🔴 **Python 子进程的 stdio 必须钉 UTF-8，否则换台电脑就崩**：Python 在 Windows 上按
  // **系统 ANSI 代码页**编解码管道（中文简体机 cp936/GBK、繁体 cp950），而 Node 侧写进去、
  // 读回来的都是 UTF-8 字节。实测（模拟 ACP=936）：带中文的 pdfPath 直接
  // `UnicodeDecodeError: 'gbk' codec can't decode byte` —— 整页图与整篇解析全失败，
  // 而本机 ACP=65001（UTF-8）时一条都复现不出来，所以必须有这行而不能靠「本机能跑」。
  // PYTHONIOENCODING 优先于 PYTHONUTF8，两个都给是为了盖住「用户在系统里设了别的值」。
  // 三个 helper 内部还会再 reconfigure 一次（双保险，且不依赖环境变量传递）。
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONUTF8 = '1'
  return { ...env, ...serverEnv }
}

function safeErrorText(value, secret) {
  const text = String(value ?? '').slice(-MAX_STDERR_BYTES)
  return secret ? text.replaceAll(secret, '[REDACTED]') : text
}

/**
 * CR-12 终止子进程整棵树：Windows 用 taskkill /T /F（不经 shell），非 0 或超时回退 child.kill()；
 * POSIX 杀进程组 -pid（需 spawn detached:true），失败回退 child.kill。
 * 返回 Promise 供测试/安装器等待终止动作完成；解析 helper 的 abort/超时回调不 await 它。
 */
export function killProcessTree(child, { spawnImpl = spawn, platform = process.platform, killImpl } = {}) {
  const fallbackKill = arg => { try { child?.kill(arg) } catch {} }
  if (!Number.isInteger(child?.pid) || child.pid <= 0) { fallbackKill(); return Promise.resolve() }
  if (platform === 'win32') {
    return new Promise(resolve => {
      let settled = false
      let killer = null
      let timer = null
      const done = code => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (code !== 0) fallbackKill()
        resolve()
      }
      try {
        killer = spawnImpl('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch { fallbackKill(); resolve(); return }
      timer = setTimeout(() => { try { killer.kill() } catch {}; done(1) }, 2000)
      timer.unref?.()
      killer.on('error', () => done(1))
      killer.on('close', code => done(code))
    })
  }
  const killGroup = killImpl ?? ((pid, sig) => process.kill(pid, sig))
  try { killGroup(-child.pid, 'SIGKILL') } catch { fallbackKill('SIGKILL') }
  return Promise.resolve()
}

function resultPayload(stdout) {
  const begin = stdout.lastIndexOf(RESULT_BEGIN)
  const end = stdout.indexOf(RESULT_END, begin + RESULT_BEGIN.length)
  if (begin < 0 || end < 0) throw new Error('MinerU SDK 桥接器没有返回结果标记')
  const json = stdout.slice(begin + RESULT_BEGIN.length, end).trim()
  const parsed = JSON.parse(json)
  if (!parsed || parsed.ok !== true || !parsed.result || typeof parsed.result !== 'object') {
    throw new Error(typeof parsed?.error === 'string' ? parsed.error : 'MinerU SDK 桥接器返回无效结果')
  }
  return parsed.result
}

/**
 * 把一枚「插件已录入的 MinerU Key」解析成 SDK 桥接的启动配置。
 *
 * **纯函数**:令牌由调用方解出后经 `options.secret` 传进来(生产路径是 resolver 读
 * `<runtimeRoot>/mineru.json`),这里既不读文件也不拼 `$DSH_HOME` 路径 —— 否则单测要造一个
 * 假 home 才能测一个字符串解析。启动器默认 `uvx`,可由 `options.command` 覆盖(来自插件
 * config 的 `mineruCommand`);**非 uvx 启动器一律拒绝**,因为 `--from <包>` 的语义只对 uvx
 * 成立,换成别的启动器只会得到一个看不懂的报错。
 *
 * @param {{secret?: string, command?: string}} [options]
 * @returns {{command: string, packageSpec: string, secret: string}|null} null 表示桥接不可用。
 */
export function mineruSdkConfig(options = {}) {
  const secret = typeof options.secret === 'string' ? options.secret.trim() : ''
  if (secret === '') return null
  const configuredCommand = typeof options.command === 'string' ? options.command.trim() : ''
  const command = configuredCommand === '' ? DEFAULT_COMMAND : configuredCommand
  if (!UVX_COMMANDS.includes(basename(command).toLowerCase())) return null
  return { command, packageSpec: DEFAULT_PACKAGE_SPEC, secret }
}

export async function runMineruSdkHelper(launch, payload) {
  return new Promise((resolve, reject) => {
    if (launch.signal?.aborted) { reject(launch.signal.reason ?? new Error('MinerU SDK 调用已取消')); return }
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd || undefined,
      env: launch.env,
      windowsHide: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let settled = false
    const finish = callback => value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      launch.signal?.removeEventListener?.('abort', abort)
      callback(value)
    }
    const fail = finish(reject)
    const succeed = finish(resolve)
    const append = (current, chunk, limit) => {
      const next = Buffer.concat([current, Buffer.from(chunk)])
      if (next.length > limit) throw new Error('MinerU SDK 桥接器输出超过限制')
      return next
    }
    const abort = () => {
      if (settled) return
      killProcessTree(child)
      fail(new Error('MinerU SDK 调用已取消'))
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      fail(new Error(`MinerU SDK 调用超过 ${launch.timeoutMs} ms`))
    }, launch.timeoutMs)
    timer.unref?.()
    launch.signal?.addEventListener?.('abort', abort, { once: true })
    if (launch.signal?.aborted) abort()
    child.stdout.on('data', chunk => {
      try { stdout = append(stdout, chunk, MAX_STDOUT_BYTES) } catch (error) { child.kill(); fail(error) }
    })
    child.stderr.on('data', chunk => {
      try { stderr = append(stderr, chunk, MAX_STDERR_BYTES) } catch (error) { child.kill(); fail(error) }
    })
    child.on('error', fail)
    child.on('close', code => {
      if (settled) return
      try {
        if (code !== 0) {
          // The helper's diagnostic is in its bounded JSON envelope, including on failure.
          if (stdout.includes(RESULT_BEGIN)) resultPayload(stdout.toString('utf8'))
          const detail = safeErrorText(stderr.toString('utf8'), launch.secret).trim()
          throw new Error(`MinerU SDK 桥接器退出码 ${code}${detail ? `：${detail}` : ''}`)
        }
        succeed(resultPayload(stdout.toString('utf8')))
      } catch (error) { fail(new Error(safeErrorText(error?.message ?? error, launch.secret))) }
    })
    child.stdin.on('error', fail)
    child.stdin.end(JSON.stringify(payload))
  })
}

/**
 * 用配置好的 SDK 桥接解析一篇 PDF;桥接不可用时返回 `null`(调用方据此报「未配置」)。
 *
 * `options.config` 是调用方**已经解出**的配置,优先用它;没给才由 `options.secret` /
 * `options.command` 现算一份(单测可以直接喂值)。令牌**只经子进程环境**传给 helper,绝不
 * 进命令行 —— `args` 里只有包名与 helper 路径,而进程列表对同机其他用户可见。
 */
export async function parseWithConfiguredMineruSdk(input, options = {}) {
  const config = options.config !== undefined ? options.config : mineruSdkConfig(options)
  if (config === null) return null
  // 🔴 **不加 `--offline`**：它是「换台电脑就解析不了」的第二号原因。
  // 本机装了那个包，加不加都是 122–127 ms（实测三轮，差值在噪声内，**没有任何收益**）；
  // 而在一台 uv 缓存是空的机器上，它直接让解析**必然失败**（实测冷缓存）：
  //   × No solution found when resolving tool dependencies:
  //     Because mineru-open-mcp was not found in the cache …
  // 首次运行本来就要联网下载 —— 这正是 page-image.js 那条链一直不加它的理由。
  const launch = {
    command: config.command,
    args: ['--from', config.packageSpec, 'python', HELPER_PATH],
    env: childEnvironment({ MINERU_API_TOKEN: config.secret }, options.parentEnv ?? process.env),
    timeoutMs: input.timeoutMs,
    signal: input.signal,
    packageSpec: config.packageSpec,
    secret: config.secret,
  }
  const payload = {
    pdfPath: input.pdfPath, outputDir: input.outputDir, model: input.model,
    timeoutMs: input.timeoutMs,
    language: input.language ?? 'ch', ocr: input.ocr ?? false,
    formula: true, table: true,
  }
  return (options.runHelper ?? runMineruSdkHelper)(launch, payload)
}
