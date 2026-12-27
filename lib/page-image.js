import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnvironment, killProcessTree } from './mineru-sdk.js'
import { checkPageKey, pageDirectory, pageFile, withPageBudget } from './next-page-budget.js'

const HELPER_PATH = fileURLToPath(new URL('./page-image-helper.py', import.meta.url))
const RESULT_BEGIN = 'DSH-PAPER-PAGE-BEGIN'
const RESULT_END = 'DSH-PAPER-PAGE-END'
const MAX_STDOUT_BYTES = 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024
/** 默认启动器:与 mineru-sdk 同款白名单判定,只认 uvx。 */
const DEFAULT_COMMAND = 'uvx'
const UVX_COMMANDS = ['uvx', 'uvx.exe']
/** 包版本钉死:本机 uv 缓存里就是这两个版本,不跟随上游漂移;不加 --offline(首次运行要联网下载)。 */
const PYPDFIUM_SPEC = 'pypdfium2==5.13.0'
const PILLOW_SPEC = 'pillow==12.3.0'
const DEFAULT_WIDTH = 1200
const DEFAULT_QUALITY = 80
const DEFAULT_FORMAT = 'webp'
const DEFAULT_TIMEOUT_MS = 120000
/** 单次渲染的页数上限:省略 pages 时按它截断,多出来的进 skipped。 */
const MAX_PAGES = 50
/** 裁边画布落盘的文件名,与 helper 共用同一个字面量。 */
const CANVAS_FILE = 'canvas.json'
const UNAVAILABLE_GUIDE = '需要 uvx 在 PATH 上;首次运行需联网下载 pypdfium2 与 pillow。'

/** 渲染不可用(uvx 缺失、启动失败、退出码非 0、超时、helper 报错)的统一错误码。 */
export const PAGE_IMAGE_UNAVAILABLE = 'PAGE_IMAGE_UNAVAILABLE'

/**
 * 判断一个错误是不是「页面图渲染不可用」。调用方据此降级 —— 本模块只负责把原因说清楚,
 * 绝不吞掉错误。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isPageImageUnavailable(error) {
  return Boolean(error) && error.code === PAGE_IMAGE_UNAVAILABLE
}

function unavailableError(detail) {
  const error = new Error(`页面图渲染不可用:${detail}。${UNAVAILABLE_GUIDE}`)
  error.code = PAGE_IMAGE_UNAVAILABLE
  return error
}

function abortError() {
  const error = new Error('页面图渲染已取消')
  error.name = 'AbortError'
  return error
}

/**
 * 解析启动器。**非 uvx 一律拒绝** —— `--from <包>` 的语义只对 uvx 成立,换成别的启动器
 * 只会得到一个看不懂的报错。这里只做名字判定,不碰 PATH:全部命中缓存时不会起子进程。
 */
export function resolveCommand(command) {
  const configured = typeof command === 'string' ? command.trim() : ''
  const resolved = configured === '' ? DEFAULT_COMMAND : configured
  if (!UVX_COMMANDS.includes(basename(resolved).toLowerCase())) {
    throw unavailableError(`启动器 ${resolved} 不是 uvx`)
  }
  return resolved
}

function positiveInt(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`页面图渲染的 ${name} 必须是正整数`)
  return number
}

function normalizeFormat(format) {
  const resolved = typeof format === 'string' && format.trim() !== '' ? format.trim().toLowerCase() : DEFAULT_FORMAT
  if (resolved !== DEFAULT_FORMAT) throw new Error(`页面图渲染暂不支持 ${resolved} 格式,只支持 webp`)
  return resolved
}

function normalizeQuality(quality) {
  if (quality === undefined || quality === null || quality === '') return DEFAULT_QUALITY
  const number = Number(quality)
  if (!Number.isFinite(number)) throw new Error('页面图渲染的 quality 必须是数字')
  return Math.min(100, Math.max(1, Math.round(number)))
}

/**
 * 归一化页码。返回三份:能交给 helper 的 requested(去重升序、已截断到上限)、
 * 参数本身就不合法的 invalid、以及超出单次上限的 overflow。后两份直接进 skipped。
 *
 * page 字段保留原始输入值(可能是字符串),这样调用方能看出是哪一条被丢了。
 */
function normalizePages(pages) {
  if (pages === undefined || pages === null) return { requested: null, invalid: [], overflow: [] }
  if (!Array.isArray(pages)) throw new Error('页面图渲染的 pages 必须是页码数组')
  const invalid = []
  const kept = []
  const seen = new Set()
  for (const value of pages) {
    const number = typeof value === 'number' ? value : Number(value)
    if (!Number.isSafeInteger(number) || number < 1) {
      invalid.push({ page: value, reason: '页码必须是正整数' })
      continue
    }
    if (seen.has(number)) continue
    seen.add(number)
    kept.push(number)
  }
  kept.sort((left, right) => left - right)
  const overflow = kept.slice(MAX_PAGES).map(page => ({ page, reason: `超过单次渲染上限 ${MAX_PAGES} 页` }))
  return { requested: kept.slice(0, MAX_PAGES), invalid, overflow }
}

/** 缓存键必须含内容标识:优先用调用方给的 documentId,否则算 PDF 文件的 sha256。 */
async function resolveDocumentKey(input, pdfPath) {
  const documentId = typeof input.documentId === 'string' ? input.documentId.trim() : ''
  if (documentId !== '') {
    checkPageKey(documentId)
    return documentId
  }
  try {
    return createHash('sha256').update(await readFile(pdfPath)).digest('hex')
  } catch (error) {
    throw unavailableError(`读不到 PDF ${pdfPath}(${error.message})`)
  }
}

/** 裁边档位的文件名后缀：不裁保持接入前的原样（旧缓存照常命中），裁边另起一套。 */
const CROP_SUFFIX = '-crop'
/** 纸色段的文件名形状：-p-<sheet>-<appearance>，三段各自过白名单，缺省（无 paper）不加段。 */
const PAPER_SEGMENT_PREFIX = '-p-'
const PAPER_SHEET_PATTERN = /^(?:cotton|laid|linen|onionskin|parchment|night)$/
const PAPER_APPEARANCE_PATTERN = /^(?:light|dark)$/
const PAPER_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/

function cacheFileName(page, width, format, suffix = '') {
  return `${page}@${width}${suffix}.${format}`
}

/**
 * 归一化纸色选项。缺省/null → null（不加纸色段、不传 helper、像素不动，与接入前逐字节一致）；
 * 否则必须是 { sheet, appearance, color }：sheet 与 appearance 会拼进缓存文件名，color 以
 * #rrggbb 透传给 helper 做乘算合成 —— 三者各过白名单，任一不过就抛错而不是拿半个纸色去渲染。
 */
function normalizePaper(paper) {
  if (paper === undefined || paper === null) return null
  if (typeof paper !== 'object') throw new Error('页面图渲染的 paper 必须是 { sheet, appearance, color }')
  const sheet = typeof paper.sheet === 'string' ? paper.sheet.trim() : ''
  const appearance = typeof paper.appearance === 'string' ? paper.appearance.trim() : ''
  const color = typeof paper.color === 'string' ? paper.color.trim() : ''
  if (sheet === '' || appearance === '' || color === '') {
    throw new Error('页面图渲染的 paper 需要 sheet、appearance 与 #rrggbb 的 color')
  }
  if (!PAPER_SHEET_PATTERN.test(sheet)) throw new Error('页面图渲染的 paper 纸样未知：' + sheet)
  if (!PAPER_APPEARANCE_PATTERN.test(appearance)) throw new Error('页面图渲染的 paper 外观未知：' + appearance)
  if (!PAPER_COLOR_PATTERN.test(color)) throw new Error('页面图渲染的 paper 纸色必须是 #rrggbb，收到：' + color)
  return { sheet, appearance, color }
}

/**
 * 读 WEBP 头部拿像素尺寸。缓存命中时尺寸只能从文件本身读出来 —— 这正是「读不动的缓存文件
 * 当未命中」的判据:头解析不出来就重渲。VP8X / VP8 (有损) / VP8L (无损) 三种容器都认。
 */
function readWebpSize(buffer) {
  if (buffer.length < 16) return null
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return null
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const data = offset + 8
    if (fourcc === 'VP8X' && data + 10 <= buffer.length) {
      return {
        width: buffer.readUIntLE(data + 4, 3) + 1,
        height: buffer.readUIntLE(data + 7, 3) + 1,
      }
    }
    if (fourcc === 'VP8 ' && data + 10 <= buffer.length) {
      if (buffer[data + 3] !== 0x9d || buffer[data + 4] !== 0x01 || buffer[data + 5] !== 0x2a) return null
      return {
        width: buffer.readUInt16LE(data + 6) & 0x3fff,
        height: buffer.readUInt16LE(data + 8) & 0x3fff,
      }
    }
    if (fourcc === 'VP8L' && data + 5 <= buffer.length) {
      if (buffer[data] !== 0x2f) return null
      const bits = buffer.readUInt32LE(data + 1)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    offset = data + size + (size % 2)
  }
  return null
}

/**
 * 归一化 helper 回传的裁边画布:四个方向都是 0–1 的占比,且裁完还剩得下东西。
 * 任何一项不成立就返回 null —— 调用方按「这一篇没裁」处理,不拿半套坐标去错位。
 *
 * @param {unknown} value helper 回来的 canvas 字段。
 * @returns {{left: number, top: number, right: number, bottom: number}|null}
 */
export function normalizeCanvas(value) {
  if (!value || typeof value !== 'object') return null
  const sides = ['left', 'top', 'right', 'bottom']
  const canvas = {}
  for (const side of sides) {
    const number = Number(value[side])
    if (!Number.isFinite(number) || number < 0 || number >= 1) return null
    canvas[side] = number
  }
  if (canvas.left + canvas.right >= 1 || canvas.top + canvas.bottom >= 1) return null
  return canvas
}

/** 缓存目录里的 canvas.json:命中缓存时 helper 不起子进程,画布只能从盘上读回来。 */
async function readCanvas(directory) {
  const path = join(directory, CANVAS_FILE)
  if (!pageFile(path)) return null
  try {
    return normalizeCanvas(JSON.parse(await readFile(path, 'utf8')))
  } catch {
    return null
  }
}

/** 阅读器两条路由共用。位图按变体合并，裁边坐标只依赖 PDF；请求结束不保留图片字节。 */
export function createReaderPageRenderer(options, render = renderPageImages) {
  const pending = new Map()
  function image(input) {
    const { documentId, pdfPath, pages, width, paper } = input
    if (!input.crop) return render(input, options)
    const key = JSON.stringify([documentId, pdfPath, pages, width, paper])
    const existing = pending.get(key)
    if (existing) return existing.promise
    const promise = Promise.resolve(render(input, options)).finally(() => pending.delete(key))
    pending.set(key, { documentId, pdfPath, promise })
    return promise
  }

  async function canvas({ documentId, pdfPath }, page) {
    const directory = pageDirectory(options.cacheDir, documentId)
    const cached = await readCanvas(directory)
    if (cached) return cached
    // 纸色和页码不同也使用同一张画布。只有单独取文字层时才需要自己启动渲染。
    for (const job of pending.values()) {
      if (job.documentId === documentId && job.pdfPath === pdfPath) return (await job.promise).canvas
    }
    return (await image({ documentId, pdfPath, pages: [page], width: DEFAULT_WIDTH, crop: true })).canvas
  }
  return { image, canvas }
}

/** 命中判据:文件在、大小 > 0、读得动、头解析得出尺寸。任何一步不成立都当未命中,不抛错。 */
async function readCacheEntry(path) {
  const info = pageFile(path)
  if (!info || info.size <= 0n) return null
  try {
    const data = await readFile(path)
    if (data.length === 0) return null
    const size = readWebpSize(data)
    if (size === null) return null
    return { data, width: size.width, height: size.height }
  } catch {
    return null
  }
}

async function collectCachedImages({ directory, enabled, created }, pages, width, format, suffix) {
  const hit = new Set()
  const images = []
  const expected = new Map()
  for (const page of pages) {
    const name = cacheFileName(page, width, format, suffix)
    const path = join(directory, name)
    let entry = await readCacheEntry(path)
    const existing = !entry && pageFile(path)
    if (existing && (enabled || existing.size > 0n)) {
      // Another process may just have finished the same page. Reuse it; never overwrite a stranger.
      entry = await readCacheEntry(path)
      if (!entry) throw unavailableError('无法确认已有页面图的归属，不覆盖')
    }
    if (!entry) {
      expected.set(page, path)
      if (enabled) created.add(name)
      continue
    }
    hit.add(page)
    images.push({
      page,
      data: new Uint8Array(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength),
      width: entry.width,
      height: entry.height,
      bytes: entry.data.byteLength,
      path,
    })
  }
  return { images, hit, expected }
}

/**
 * 运行页面图桥接器。默认实现:与 mineru-sdk.js 的 runMineruSdkHelper 同款(spawn 选项、
 * stdout/stderr 上限、超时、结果标记),便于单测用 options.runHelper 换掉。
 */
export async function runPageImageHelper(launch, payload) {
  return new Promise((resolve, reject) => {
    if (launch.signal?.aborted) { reject(launch.signal.reason ?? abortError()); return }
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
      if (next.length > limit) throw new Error('页面图桥接器输出超过限制')
      return next
    }
    const abort = () => {
      if (settled) return
      killProcessTree(child)
      fail(abortError())
    }
    const timer = setTimeout(() => {
      killProcessTree(child)
      fail(new Error(`页面图渲染超过 ${launch.timeoutMs} ms`))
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
          const detail = stderr.toString('utf8').slice(-MAX_STDERR_BYTES).trim()
          throw new Error(`页面图桥接器退出码 ${code}${detail ? `:${detail}` : ''}`)
        }
        succeed(resultPayload(stdout.toString('utf8')))
      } catch (error) { fail(error) }
    })
    child.stdin.on('error', fail)
    child.stdin.end(JSON.stringify(payload))
  })
}

function resultPayload(stdout) {
  const begin = stdout.lastIndexOf(RESULT_BEGIN)
  const end = stdout.indexOf(RESULT_END, begin + RESULT_BEGIN.length)
  if (begin < 0 || end < 0) throw new Error('页面图桥接器没有返回结果标记')
  const parsed = JSON.parse(stdout.slice(begin + RESULT_BEGIN.length, end).trim())
  if (!parsed || parsed.ok !== true || !parsed.result || typeof parsed.result !== 'object') {
    throw new Error(typeof parsed?.error === 'string' ? parsed.error : '页面图桥接器返回无效结果')
  }
  return parsed.result
}

/** 把 helper 写在盘上的图片读回来;读不动只记 skipped,不炸整次调用。 */
async function readRenderedImage(entry, skipped, expected) {
  const page = Number(entry?.page)
  const path = typeof entry?.path === 'string' ? entry.path : ''
  if (path === '') {
    skipped.push({ page, reason: '渲染结果没有返回路径' })
    return null
  }
  try {
    if (!expected || resolve(path) !== expected || !pageFile(expected)) throw new Error('渲染结果路径无效')
    const data = await readFile(expected)
    if (data.length === 0) throw new Error('文件是 0 字节')
    if (!readWebpSize(data)) throw new Error('渲染结果不是 WebP')
    return {
      page,
      data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      width: Number(entry.width) || 0,
      height: Number(entry.height) || 0,
      bytes: data.byteLength,
      path: expected,
    }
  } catch (error) {
    skipped.push({ page, reason: `渲染结果读不动(${error.message})` })
    return null
  }
}

/**
 * 把 PDF 页渲染成图片字节,带磁盘缓存。
 *
 * **一次子进程渲染多页**:需要渲的页码一次性交给 helper,禁止每页起一个进程。图片字节
 * 不走 stdout —— helper 直接写盘,stdout 只回传路径与元数据。
 *
 * 缓存落在 `<cacheDir>/pages/<内容标识>/<页码>@<宽度>[<纸色段>][-crop].webp`,helper 用临时文件 + 原子替换
 * 写入;页码越界或参数非法只进 `skipped`,不抛错。渲染本身不可用(uvx 缺失、超时、
 * helper 报错)才抛带 `PAGE_IMAGE_UNAVAILABLE` 的错误,由调用方决定怎么降级。
 *
 * @param {{pdfPath?: string, pages?: number[], width?: number, quality?: number, format?: string, documentId?: string, timeoutMs?: number, signal?: AbortSignal, crop?: boolean, paper?: {sheet: string, appearance: 'light'|'dark', color: string}}} input
 * @param {{cacheDir?: string, runHelper?: Function, command?: string, parentEnv?: NodeJS.ProcessEnv, pageCacheMaxBytes?: number, pageCacheMinAgeMs?: number}} options
 */
export async function renderPageImages(input = {}, options = {}) {
  const cacheDir = typeof options.cacheDir === 'string' ? options.cacheDir.trim() : ''
  if (cacheDir === '') throw new Error('页面图渲染需要 options.cacheDir')
  const pdfPath = typeof input.pdfPath === 'string' ? input.pdfPath.trim() : ''
  if (pdfPath === '') throw new Error('页面图渲染需要 input.pdfPath')
  const command = resolveCommand(options.command)
  const width = positiveInt(input.width, DEFAULT_WIDTH, 'width')
  const quality = normalizeQuality(input.quality)
  const format = normalizeFormat(input.format)
  const timeoutMs = positiveInt(input.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs')
  const signal = input.signal
  if (signal?.aborted) throw abortError()
  // 裁边开关进缓存键:同一篇裁与不裁是两套像素,共用文件名会让开关切换后命中旧图。
  const crop = input.crop === true
  // 纸色进缓存键与渲染参数:同一页不同纸色是两套像素,必须落到不同文件,换纸不能命中旧图。
  const paper = normalizePaper(input.paper)
  const paperSuffix = paper === null ? '' : PAPER_SEGMENT_PREFIX + paper.sheet + '-' + paper.appearance
  const fileSuffix = paperSuffix + (crop ? CROP_SUFFIX : '')

  const pages = normalizePages(input.pages)
  const key = await resolveDocumentKey(input, pdfPath)
  return withPageBudget(options, key, budget => render(budget, options, {
    command, pdfPath, pages, width, format, fileSuffix, crop, paper, quality, timeoutMs, signal, key,
  }))
}

async function render(budget, options, params) {
  const { directory } = budget
  const { command, pdfPath, pages, width, format, fileSuffix, crop, paper, quality, timeoutMs, signal, key } = params
  // 与 helper 的缺省范围完全一致，不枚举同篇其它宽度和纸色，也不回传第 51 页以后的旧缓存。
  const cachedPages = pages.requested ?? Array.from({ length: MAX_PAGES }, (_, index) => index + 1)
  const { images: cachedImages, hit, expected } = await collectCachedImages(budget, cachedPages, width, format, fileSuffix)
  const missing = pages.requested === null ? null : [...expected.keys()]

  const skipped = [...pages.invalid, ...pages.overflow]
  const renderedImages = []
  let pageCount = null
  let renderedCanvas = null

  if (missing === null || missing.length > 0) {
    if (crop && pageFile(join(directory, CANVAS_FILE)) && !(await readCanvas(directory))) {
      throw unavailableError('已有裁边画布无效，不覆盖')
    }
    const launch = {
      command,
      args: ['--from', PYPDFIUM_SPEC, '--with', PILLOW_SPEC, 'python', HELPER_PATH],
      env: childEnvironment({}, options.parentEnv ?? process.env),
      timeoutMs,
      signal,
    }
    const payload = {
      pdfPath,
      outputDir: directory,
      pages: missing,
      limit: MAX_PAGES,
      skipPages: [...hit],
      width,
      quality,
      format,
      cropPages: crop,
      // 纸色段与裁边段合进一个文件后缀：与整页那份共存，切换纸色/开关不必重渲另一档。
      fileSuffix,
    }
    if (paper !== null) payload.paperColor = paper.color
    let result
    try {
      result = await (options.runHelper ?? runPageImageHelper)(launch, payload)
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw unavailableError(error instanceof Error ? error.message : String(error))
    }
    pageCount = Number.isSafeInteger(result?.pageCount) ? result.pageCount : null
    renderedCanvas = normalizeCanvas(result?.canvas)
    pageDirectory(options.cacheDir.trim(), key)
    for (const entry of Array.isArray(result?.images) ? result.images : []) {
      const image = await readRenderedImage(entry, skipped, expected.get(Number(entry?.page)))
      if (image !== null) renderedImages.push(image)
    }
    for (const item of Array.isArray(result?.skipped) ? result.skipped : []) {
      skipped.push({ page: item?.page, reason: String(item?.reason ?? '渲染被跳过') })
    }
  }

  // 缓存里可能留着同一 documentId 下更早版本的页图;有页数信息时把它挡掉。
  const stale = image => pageCount !== null && image.page > pageCount
  const keptRendered = renderedImages.filter(image => {
    if (!stale(image)) return true
    skipped.push({ page: image.page, reason: `页码超出文档页数 ${pageCount}` })
    return false
  })
  const keptCached = cachedImages.filter(image => {
    if (!stale(image)) return true
    skipped.push({ page: image.page, reason: `缓存页码超出文档页数 ${pageCount}` })
    return false
  })

  const images = [...keptCached, ...keptRendered].sort((left, right) => left.page - right.page)
  // 画布随结果一起回:调用方要靠它把词坐标平移到裁后的图上,读不到就是"没裁"。
  const canvas = crop ? (renderedCanvas ?? await readCanvas(directory)) : null
  return { images, rendered: keptRendered.length, cached: keptCached.length, skipped, canvas }
}
