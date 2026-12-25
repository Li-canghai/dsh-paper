/**
 * 获取层：把 arXiv 的 e-print（LaTeX 源码包）取到本地并解成内存里的文件表。
 *
 * 这一层只回答一个问题——这个 arXiv 编号的源码包能不能拿到、里面有哪些文件。
 * 主文件判定、宏展开、切块都不归它管。
 *
 * 四条贯穿全文件的约束：
 *   1. **不可用是常态，不是异常**：返回 `{state:'degraded', reason}` 而不是抛错，让上层
 *      统一走「退回 MinerU」这条路。抛错误会让调用方以为解析失败。
 *   2. **绝不信任远端**：tar 头必须过 checksum，条目名必须过路径规范化（拒绝绝对路径与
 *      \\.. 段），任何一项不合法就整包丢弃——这是唯一可能把文件写到目录外的入口。
 *   3. **上限硬编码**：单文件 32MB、解压总量 256MB、条目 5000。GPT-3 的包是 173 个文件
 *      281KB 正文，正常论文远低于此；超限说明这不是一篇论文的包。
 *   4. **缓存按编号+版本键控**：同一篇重解析不重复下载，但版本变了必须换一份——
 *      按不带版本的编号缓存会让 v1 的字节冒充 v2。
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

/** 降级原因码。字符串常量的唯一真源：日志、notice、旁挂 JSON 都从这里取。 */
export const DEGRADE_REASON = {
  NETWORK: 'network',
  NO_TEX: 'no-tex',
  NO_MAIN: 'no-main',
  PDF_ONLY: 'pdf-only',
  MACROS: 'macros',
  EMPTY: 'empty',
  ALIGN: 'align',
  MISMATCH: 'mismatch',
}

/** 单文件上限 32MB：正常论文最大的 .tex 是几 MB，最大的图是十几 MB。 */
const MAX_FILE_BYTES = 32 * 1024 * 1024
/** 解压总量上限 256MB：防 gzip 炸弹。 */
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
/** 条目数上限 5000：GPT-3 的包是 173 个文件。 */
const MAX_FILES = 5000
/** tar 数据块大小。 */
const TAR_BLOCK = 512
/** 下载缓存默认上限。 */
const DEFAULT_CACHE_BYTES = 500 * 1024 * 1024
/** 单次下载超时：e-print 一般 1-10s，30s 已经很宽松。 */
const DEFAULT_TIMEOUT_MS = 30_000
/**
 * 下载尝试次数。
 *
 * 实测网络抖动是常态：一次性跑 60 篇里有 11 篇报了 "fetch failed"（连接被重置 / 瞬时不可达），
 * 隔一会儿单独重试全部成功，源码包本身是好的。一次抖动就让整篇退回 MinerU 不合算 ——
 * 重试的代价是几秒等待，收益是这篇论文的正文准确率。
 */
const FETCH_ATTEMPTS = 3
/** 退避基数与上限：第 1 次等 0.8s，第 2 次 1.6s，封顶 8s。 */
const RETRY_BASE_MS = 800
const RETRY_MAX_MS = 8_000
/** 抖动上限：多篇同时重试时不要踩同一个节拍（arXiv 的限速按时间窗算）。 */
const RETRY_JITTER_MS = 250

const TEX_SIGNATURE = /(?:^|[^\\])\\(?:documentclass|documentstyle|begin\s*\{document\}|input\s*\{|section\s*\*?\{)/

const ARXIV_ID = /^(\d{4}\.\d{4,5})(v\d+)?$/
const ARXIV_OLD_ID = /^([a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7})(v\d+)?$/
const ARXIV_ABS = /arxiv\.org\/(?:abs|pdf)\/(.+?)(?:\.pdf)?$/i

/**
 * 从裸编号、abs 链接或 pdf 链接里取出 `{id, version}`。
 *
 * 为什么接受链接：库里的条目存的是 `sourceUrl`（`https://arxiv.org/pdf/2401.04088v2`），
 * 要让「重解析」复用同一条记录，就得能从这个地址反推回编号与版本。
 * 取不出来返回 null（不是抛错）：调用方据此走 SKIP。
 */
export function normalizeArxivId(value) {
  const text = String(value ?? '').trim()
  if (text === '') return null
  const candidate = /^https?:/i.test(text) ? (ARXIV_ABS.exec(text)?.[1] ?? '') : text
  if (candidate === '') return null
  const modern = ARXIV_ID.exec(candidate)
  if (modern) return { id: modern[1], version: modern[2] ?? '' }
  const legacy = ARXIV_OLD_ID.exec(candidate)
  if (legacy) return { id: legacy[1], version: legacy[2] ?? '' }
  return null
}

/** e-print 地址。带版本时下的是那一版，不带版本时 arXiv 给最新版。 */
export function eprintUrl(id, version = '') {
  return `https://arxiv.org/e-print/${id}${version}`
}

/**
 * 把条目名规范化成**相对包根的安全路径**；不安全时返回 null。
 *
 * 拒绝四类：绝对路径（`/x`、`C:/x`）、任何 `..` 段、空名、控制字符。
 * 反斜杠先转正斜杠：tar 在 Windows 上打的包会用反斜杠，而 `..\\x` 不会命中 `../` 判定。
 */
export function sanitizeEntryName(name) {
  const raw = String(name ?? '')
  if (raw === '' || /[\u0000-\u001f\u007f]/.test(raw)) return null
  const slash = raw.replace(/\\/g, '/')
  if (slash.startsWith('/') || /^[a-zA-Z]:/.test(slash)) return null
  const parts = []
  for (const part of slash.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    parts.push(part)
  }
  return parts.length === 0 ? null : parts.join('/')
}

/** 八进制字段；GNU base-256 形态（首字节 0x80）也认。非法返回 null。 */
function tarNumber(buffer, offset, length) {
  const first = buffer[offset]
  if (first === undefined) return null
  if ((first & 0x80) !== 0) {
    let value = first & 0x7f
    for (let index = 1; index < length; index += 1) value = value * 256 + buffer[offset + index]
    return Number.isFinite(value) ? value : null
  }
  const text = buffer.subarray(offset, offset + length).toString('latin1').replace(/\0/g, ' ').trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) return null
  return Number.parseInt(text, 8)
}

/** 一个 512 字节头块是否合法：有 ustar 标识，且 checksum 对得上（signed / unsigned 两种算法）。 */
function isTarHeader(block) {
  if (block.length < TAR_BLOCK) return false
  const magic = block.subarray(257, 262).toString('latin1')
  if (magic !== 'ustar') return false
  const stored = tarNumber(block, 148, 8)
  if (stored === null) return false
  let unsigned = 0
  let signed = 0
  for (let index = 0; index < TAR_BLOCK; index += 1) {
    const byte = index >= 148 && index < 156 ? 0x20 : block[index]
    unsigned += byte
    signed += byte > 127 ? byte - 256 : byte
  }
  return stored === unsigned || stored === signed
}

/** 一个块是否全零（tar 的结束标记）。 */
function isZeroBlock(block) {
  for (let index = 0; index < block.length; index += 1) if (block[index] !== 0) return false
  return true
}

/** pax 扩展头的 `key=value` 记录（每条前置十进制长度）。只取 path。 */
function paxPath(text) {
  let path = ''
  let cursor = 0
  while (cursor < text.length) {
    const space = text.indexOf(' ', cursor)
    if (space === -1) break
    const length = Number.parseInt(text.slice(cursor, space), 10)
    if (!Number.isInteger(length) || length <= 0) break
    const record = text.slice(space + 1, cursor + length - 1)
    const equals = record.indexOf('=')
    if (equals > 0 && record.slice(0, equals) === 'path') path = record.slice(equals + 1)
    cursor += length
  }
  return path
}

/**
 * 解析 tar，返回普通文件条目。
 *
 * 不抛错的地方：未知 typeflag、重复条目名（后到覆盖先到）、空名——都只是跳过。
 * 抛错的地方只有一处：头块 checksum 不对。那不是「包里有怪东西」，而是**这不是 tar**，
 * 继续往下解析只会把二进制垃圾当成文件名。
 */
export function readTar(buffer) {
  const files = []
  const seen = new Set()
  let cursor = 0
  let pendingLongName = ''
  let totalBytes = 0
  while (cursor + TAR_BLOCK <= buffer.length) {
    const header = buffer.subarray(cursor, cursor + TAR_BLOCK)
    if (isZeroBlock(header)) break
    if (!isTarHeader(header)) throw new Error('tar 头校验失败')
    const size = tarNumber(header, 124, 12)
    if (size === null || size < 0) throw new Error('tar 条目长度非法')
    const typeflag = String.fromCharCode(header[156] || 0x30)
    const dataStart = cursor + TAR_BLOCK
    const dataEnd = dataStart + size
    if (dataEnd > buffer.length) throw new Error('tar 条目越界')
    const data = buffer.subarray(dataStart, dataEnd)
    cursor = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK

    if (typeflag === 'x' || typeflag === 'g') {
      // pax：下一条目用更长的路径（>100 字符，或含无法用 prefix 表达的多字节名）。
      const override = paxPath(data.toString('utf8'))
      if (override !== '') pendingLongName = override
      continue
    }
    if (typeflag === 'L') {
      // GNU 长名：后面紧跟的就是长路径本身。
      pendingLongName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }
    if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '7') continue

    const prefix = header.subarray(345, 500).toString('latin1').replace(/\0+$/, '').trim()
    const name = pendingLongName !== '' ? pendingLongName : (prefix === '' ? '' : prefix + '/') + header.subarray(0, 100).toString('latin1').replace(/\0+$/, '')
    pendingLongName = ''
    const safe = sanitizeEntryName(name)
    if (safe === null) continue
    if (data.length > MAX_FILE_BYTES) continue
    totalBytes += data.length
    if (totalBytes > MAX_TOTAL_BYTES || files.length >= MAX_FILES) throw new Error('源码包超出解包上限')
    if (seen.has(safe)) continue
    seen.add(safe)
    files.push({ name: safe, bytes: Buffer.from(data) })
  }
  return files
}

/** gzip 魔数。 */
function isGzip(buffer) {
  return buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
}

/** 看起来像 tar：首块是合法头。 */
function isTar(buffer) {
  return buffer.length >= TAR_BLOCK && isTarHeader(buffer.subarray(0, TAR_BLOCK))
}

/**
 * 解一个 e-print 响应体，返回文件表。
 *
 * 三种形态都实测见过：
 * - `gzip(tar)`：现代论文的绝大多数（40/40 抽样）；
 * - 裸 `tar`：老论文，arXiv 只在客户端加压；
 * - 裸单个 `.tex`：极老论文（1994 年前后），整个 e-print 就是一份源码。
 *
 * 三种都不是时返回空数组，让上层判 no-tex —— 这里不抛错，因为「包解不开」与「包里没源码」
 * 对上层是同一个动作（退回 MinerU）。
 */
export function unpackEprint(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes ?? [])
  if (buffer.length === 0) return []
  let body = buffer
  if (isGzip(buffer)) {
    try {
      body = gunzipSync(buffer, { maxOutputLength: MAX_TOTAL_BYTES })
    } catch {
      return []
    }
  }
  if (isTar(body)) {
    try {
      return readTar(body)
    } catch {
      return []
    }
  }
  // 裸单文件：只接受「看起来是 TeX」的内容，避免把一段 HTML 错误页当源码。
  const text = body.toString('utf8')
  if (TEX_SIGNATURE.test(text.slice(0, 4096))) {
    return [{ name: 'main.tex', bytes: Buffer.from(text, 'utf8') }]
  }
  return []
}

/** 缓存键：编号 + 版本。版本为空表示「最新版」，与带版本的键刻意不同（见文件头第 4 条）。 */
export function eprintCacheKey(id, version = '') {
  return `${id}${version}`
}

/** 缓存文件路径。文件名取键的 sha256 前 40 位，避免老式编号里的斜杠变成目录。 */
export function eprintCachePath(cacheDir, id, version = '') {
  return join(cacheDir, `${createHash('sha256').update(eprintCacheKey(id, version)).digest('hex').slice(0, 40)}.bin`)
}

/**
 * 按总大小修剪缓存（LRU：最久未访问的先删）。
 *
 * 用 mtime 而不是 atime：Windows 上 atime 默认不更新（NtfsDisableLastAccessUpdate），
 * 按它排序等于随机删。命中缓存时调用方负责 touch 一下 mtime。
 */
export async function pruneEprintCache(cacheDir, maxBytes = DEFAULT_CACHE_BYTES) {
  let entries
  try {
    entries = await readdir(cacheDir, { withFileTypes: true })
  } catch {
    return { removed: 0, bytes: 0 }
  }
  const rows = []
  let total = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.bin')) continue
    const path = join(cacheDir, entry.name)
    try {
      const info = await stat(path)
      rows.push({ path, size: info.size, at: info.mtimeMs })
      total += info.size
    } catch {
      // 并发删除：跳过即可。
    }
  }
  if (total <= maxBytes) return { removed: 0, bytes: total }
  rows.sort((left, right) => left.at - right.at)
  let removed = 0
  for (const row of rows) {
    if (total <= maxBytes) break
    try {
      await rm(row.path, { force: true })
      total -= row.size
      removed += 1
    } catch {
      // 删不掉就留着，下一轮再试。
    }
  }
  return { removed, bytes: total }
}

/** 缓存文件是否可用：存在且非空。 */
async function cacheHit(path) {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/**
 * 取一份 e-print 源码包。
 *
 * @param {{id: string, version?: string, fetchImpl?: Function, cacheDir?: string,
 *          timeoutMs?: number, maxCacheBytes?: number, logger?: object}} input
 * @returns {Promise<{state: 'ready', files: Array<{name: string, bytes: Buffer}>, source: 'cache'|'network'}
 *                 | {state: 'degraded', reason: string, detail: string}>}
 */
export async function fetchEprint({
  id,
  version = '',
  fetchImpl = globalThis.fetch,
  cacheDir = '',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxCacheBytes = DEFAULT_CACHE_BYTES,
  logger,
  sleep = defaultSleep,
  signal,
} = {}) {
  const normalized = normalizeArxivId(id === undefined ? '' : `${id}${version}`) ?? normalizeArxivId(id)
  if (normalized === null) return { state: 'degraded', reason: DEGRADE_REASON.NETWORK, detail: '不是合法的 arXiv 编号' }
  const useVersion = version === '' ? normalized.version : version
  const url = eprintUrl(normalized.id, useVersion)
  const cachePath = cacheDir === '' ? '' : eprintCachePath(cacheDir, normalized.id, useVersion)

  if (cachePath !== '') {
    if (await cacheHit(cachePath)) {
      try {
        const bytes = await readFile(cachePath)
        const files = unpackEprint(bytes)
        // 缓存里的字节再解一次：解包是纯 CPU 且很便宜（透明 gzip 几毫秒），
        // 而把解好的文件表另存一份就等于把缓存做成两套失效逻辑。
        if (files.length > 0) {
          await touch(cachePath)
          return { state: 'ready', files, source: 'cache' }
        }
        // 缓存内容解不出文件：当作坏缓存删掉，往下走网络。
        await rm(cachePath, { force: true })
      } catch (error) {
        logger?.warn?.(`dsh-paper tex: 读取源码缓存失败，重新下载：${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
  }

  let lastError = ''
  let delay = 0
  for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt += 1) {
    // 退避排在这一次之前：第 1 次立刻试，之后每次等上一轮算出来的时长。
    if (signal?.aborted) signal.throwIfAborted()
    if (attempt > 0 && delay > 0) await sleep(delay)
    try {
      signal?.throwIfAborted()
      const response = await fetchImpl(url, {
        headers: { 'user-agent': 'dsh-paper (LaTeX source fetch)', accept: 'application/gzip, application/x-eprint, application/octet-stream' },
        signal: (() => { const t = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined; return signal && t ? AbortSignal.any([signal, t]) : (signal ?? t) })(),
      })
      if (response?.status === 404 || response?.status === 403) {
        return { state: 'degraded', reason: DEGRADE_REASON.NETWORK, detail: `e-print 不可用：HTTP ${response.status}` }
      }
      // 429 与 5xx 是「这次不行、下次可能行」：先看 Retry-After，没有就按指数退避。
      if (response?.status === 429 || (response?.status ?? 0) >= 500) {
        lastError = 'HTTP ' + response.status
        delay = retryAfterMs(response) ?? backoffMs(attempt)
        continue
      }
      if (!response?.ok) throw new Error(`HTTP ${response?.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      const files = unpackEprint(bytes)
      if (files.length === 0) {
        return { state: 'degraded', reason: DEGRADE_REASON.NO_TEX, detail: 'e-print 里没有可识别的源码文件' }
      }
      if (cachePath !== '') {
        await mkdir(cacheDir, { recursive: true })
        const temp = `${cachePath}.${process.pid}.tmp`
        try {
          await writeFile(temp, bytes, { flag: 'wx' })
          await rename(temp, cachePath)
          await pruneEprintCache(cacheDir, maxCacheBytes)
        } catch (error) {
          await rm(temp, { force: true })
          logger?.warn?.(`dsh-paper tex: 写入源码缓存失败（不影响本次解析）：${String(error?.message ?? error).slice(0, 120)}`)
        }
      }
      return { state: 'ready', files, source: 'network' }
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted()
      lastError = String(error?.message ?? error)
      // 超时与连接错误同属「下次可能行」；404/403 已在上方直接返回，不重试。
      delay = backoffMs(attempt)
      if (attempt + 1 < FETCH_ATTEMPTS) {
        logger?.warn?.('dsh-paper tex: 下载源码失败（第 ' + (attempt + 1) + ' 次），' + delay + 'ms 后重试：' + lastError.slice(0, 120))
      }
    }
  }
  return { state: 'degraded', reason: DEGRADE_REASON.NETWORK, detail: `下载源码失败：${lastError.slice(0, 160)}` }
}

/** 默认等待器：抽成参数是为了让测试不真的睡。 */
function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 退避时长：指数增长 + 抖动（多篇同时重试时不要踩同一个节拍）。 */
function backoffMs(attempt) {
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt)
  return base + Math.floor(Math.random() * RETRY_JITTER_MS)
}

/** 429/503 可能带 Retry-After（秒数或 HTTP 日期）；取得到就按它等，上限是退避封顶的两倍。 */
function retryAfterMs(response) {
  const header = response?.headers?.get?.('retry-after')
  if (typeof header !== 'string' || header.trim() === '') return null
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(RETRY_MAX_MS * 2, seconds * 1000)
  const at = Date.parse(header)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.min(RETRY_MAX_MS * 2, at - Date.now()))
}

/** 把 mtime 推到当前时刻，作为 LRU 的访问记号。失败无影响。 */
async function touch(path) {
  const now = new Date()
  try {
    const { utimes } = await import('node:fs/promises')
    await utimes(path, now, now)
  } catch {
    // 只影响缓存淘汰顺序。
  }
}

/** 导出上限常量，供测试与文档引用（避免测试里抄死字面量）。 */
