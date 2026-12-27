/**
 * 读 PDF 的文档信息字典（Title / Author / CreationDate）。
 *
 * 走 lib/pdf-metadata-helper.py —— **复用页面图那条链**（uvx + pypdfium2==5.13.0），
 * 所以不新增依赖、不引第二个 PDF 解析器。读不出元数据**不是错误**：那只是这条回退链的一环，
 * 由调用方继续往下试（MinerU 标题）。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { childEnvironment, killProcessTree } from './mineru-sdk.js'

const HELPER_PATH = fileURLToPath(new URL('./pdf-metadata-helper.py', import.meta.url))
const RESULT_BEGIN = 'DSH-PAPER-META-BEGIN'
const RESULT_END = 'DSH-PAPER-META-END'
const MAX_STDOUT_BYTES = 64 * 1024
const MAX_STDERR_BYTES = 16 * 1024
/** 默认启动器:与 page-image.js 同款白名单判定,只认 uvx。 */
const DEFAULT_COMMAND = 'uvx'
/** 包版本与 page-image.js 钉同一个:两条链共用一个 uv 环境,版本漂移会两边都出问题。 */
const PYPDFIUM_SPEC = 'pypdfium2==5.13.0'
/** 读元数据是毫秒级的;超过这个时间说明启动器本身卡住了,不必再等。 */
const DEFAULT_TIMEOUT_MS = 30000

/**
 * 元数据的规范形状。取不到一律空串 —— 调用方按「这段没有」处理。
 *
 * @param {unknown} value
 * @returns {{title: string, author: string, created: string, available: boolean}}
 */
export function normalizePdfMetadata(value) {
  const textOf = key => (typeof value?.[key] === 'string' ? value[key] : '')
  return {
    title: textOf('title'),
    author: textOf('author'),
    created: textOf('created'),
    available: value?.ok === true,
  }
}

/** 从 helper 的 stdout 里取出定界标记之间的 JSON。 */
function resultPayload(stdout) {
  const begin = stdout.lastIndexOf(RESULT_BEGIN)
  const end = stdout.indexOf(RESULT_END, begin + RESULT_BEGIN.length)
  if (begin < 0 || end < 0) throw new Error('PDF 元数据桥接器没有返回结果标记')
  return JSON.parse(stdout.slice(begin + RESULT_BEGIN.length, end).trim())
}

/**
 * 启动 helper 并把 payload 喂进去（与 page-image.js 的启动形态逐条对齐）。
 *
 * @param {{command?: string, args: string[], env?: object, timeoutMs?: number, signal?: AbortSignal}} launch
 * @param {object} payload
 */
export async function runPdfMetadataHelper(launch, payload) {
  return new Promise((resolve, reject) => {
    if (launch.signal?.aborted) { reject(launch.signal.reason ?? new Error('PDF 元数据读取已取消')); return }
    const child = spawn(launch.command, launch.args, {
      env: launch.env,
      windowsHide: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    // 🔴 **按字节累积、最后一次性解码**（与 picker.js 同一条教训，那边已经踩过）：
    // `stdout += chunk` 会对每个 chunk 各解一次 UTF-8，一个中文字符刚好跨在两块之间时
    // 就被解成两个 U+FFFD —— 标题/作者跟着坏掉，而这里读的正是**要变成文件名的**那两段。
    // 分块边界取决于管道缓冲与内容长度，换台机器就可能复现。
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
    const abort = () => {
      if (settled) return
      killProcessTree(child)
      fail(new Error('PDF 元数据读取已取消'))
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      fail(new Error('PDF 元数据读取超过 ' + launch.timeoutMs + ' ms'))
    }, launch.timeoutMs)
    timer.unref?.()
    launch.signal?.addEventListener?.('abort', abort, { once: true })
    if (launch.signal?.aborted) abort()
    child.stdout.on('data', chunk => {
      stdout = Buffer.concat([stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')])
      if (stdout.length > MAX_STDOUT_BYTES) { child.kill(); fail(new Error('PDF 元数据桥接器输出超过限制')) }
    })
    child.stderr.on('data', chunk => {
      // 与 stdout 同理按字节累积；只留尾部 —— 报错时的有用信息总在最后。
      stderr = Buffer.concat([stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')])
      if (stderr.length > MAX_STDERR_BYTES) stderr = stderr.subarray(-MAX_STDERR_BYTES)
    })
    child.on('error', fail)
    child.on('close', code => {
      if (settled) return
      try {
        const detail = stderr.toString('utf8').trim()
        if (code !== 0) throw new Error('PDF 元数据桥接器退出码 ' + code + (detail ? ':' + detail : ''))
        succeed(resultPayload(stdout.toString('utf8')))
      } catch (error) { fail(error) }
    })
    child.stdin.on('error', fail)
    child.stdin.end(JSON.stringify(payload))
  })
}

/**
 * 读一份 PDF 的元数据。
 *
 * 🔴 **任何失败都降级成空元数据**（连同 `available: false`），绝不抛 —— 元数据只是「能不能
 * 据此改名」的输入之一，读不到就该让调用方去试下一条回退，而不是让整次解析失败。
 *
 * @param {string} pdfPath
 * @param {{command?: string, runHelper?: Function, parentEnv?: object, timeoutMs?: number, signal?: AbortSignal}} [options]
 * @returns {Promise<{title: string, author: string, created: string, available: boolean, error?: string}>}
 */
export async function readPdfMetadata(pdfPath, options = {}) {
  const path = typeof pdfPath === 'string' ? pdfPath.trim() : ''
  if (path === '') return { ...normalizePdfMetadata(null), error: 'PDF 路径为空' }
  const command = typeof options.command === 'string' && options.command.trim() !== '' ? options.command.trim() : DEFAULT_COMMAND
  const launch = {
    command,
    args: [...(options.verifyDigest ? ['--offline'] : []), '--from', PYPDFIUM_SPEC, 'python', HELPER_PATH],
    env: childEnvironment({}, options.parentEnv ?? process.env),
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS,
    signal: options.signal,
  }
  try {
    const result = await (options.runHelper ?? runPdfMetadataHelper)(launch, { pdfPath: path, ...(options.verifyDigest && { verifyDigest: options.verifyDigest }) })
    if (result?.ok !== true) {
      return { ...normalizePdfMetadata(null), error: typeof result?.error === 'string' ? result.error : '未返回元数据' }
    }
    if (options.verifyDigest) return { verified: result.verified === true }
    return normalizePdfMetadata(result)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...normalizePdfMetadata(null), error: message }
  }
}
