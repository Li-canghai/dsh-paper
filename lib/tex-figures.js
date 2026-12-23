/**
 * 图表资源层：把源码包里的图片变成阅读器能显示的位图。
 *
 * 三条实测约束：
 *   - 40 篇抽样里矢量图 252 个、位图 95 个 —— 绝大多数图片是 PDF/PS 矢量，浏览器不能直接显示，
 *     必须转成 PNG；
 *   - 转换要外部命令（pdftocairo），所以命令执行**注入**：测试不依赖本机装没装 TeX Live，
 *     生产路径由 pipeline 传真实执行器；
 *   - 转换失败不是错误，是「这张图拿不到」—— 返回 null，调用方就不产这一块，让 MinerU 那份留着。
 *
 * 这一层有 IO（写文件、跑命令），但没有隐藏状态。
 */
import { execFile } from 'node:child_process'
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { readGroup, readOptional, skipSpaces } from './tex-prepare.js'
import { inlineText } from './tex-inline.js'

const BACKSLASH = '\\'

/** 位图后缀：浏览器直接能显示，复制即可。 */
const RASTER_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])
/** 矢量后缀：需要 pdftocairo 转位图。EPS/PS 需要 ghostscript，本机没有，按不可用处理。 */
const VECTOR_EXTENSIONS = new Set(['.pdf'])

/** 图片类型：raster / vector / null（不认识或本机转不了）。 */
export function imageKindOf(name) {
  const lower = String(name ?? '').toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot === -1) return null
  const extension = lower.slice(dot)
  if (RASTER_EXTENSIONS.has(extension)) return 'raster'
  if (VECTOR_EXTENSIONS.has(extension)) return 'vector'
  return null
}

/** 取 figure 容器里的 caption（可能带短标题）。 */
function captionOf(text) {
  const at = text.indexOf(BACKSLASH + 'caption')
  if (at === -1) return ''
  let cursor = skipSpaces(text, at + 'caption'.length + 1)
  const short = readOptional(text, cursor)
  if (short !== null) cursor = skipSpaces(text, short.end)
  const group = readGroup(text, cursor)
  return group === null ? '' : inlineText(group.content)
}

/**
 * 从 figure 容器里取图片路径与 caption。
 *
 * 只认第一个 includegraphics：一张图里放多个子图的写法（subfigure / 手排两栏）在源码里
 * 是两次独立的 includegraphics，取第一个至少保证「有图」；子图拼合是第 3 批之后的事。
 * 没有 includegraphics 时返回 null（纯 TikZ 图属于这种情况，本机没有编译链，拿不到）。
 */
export function figureOf(body) {
  const source = String(body ?? '')
  const at = source.indexOf(BACKSLASH + 'includegraphics')
  if (at === -1) return null
  let cursor = skipSpaces(source, at + BACKSLASH.length + 'includegraphics'.length)
  const options = readOptional(source, cursor)
  if (options !== null) cursor = skipSpaces(source, options.end)
  const group = readGroup(source, cursor)
  if (group === null) return null
  const path = group.content.trim()
  if (path === '') return null
  let width = ''
  if (options !== null) {
    const start = options.content.indexOf('width=')
    if (start !== -1) {
      let end = start + 'width='.length
      while (end < options.content.length && options.content[end] !== ',' && options.content[end] !== ']') end += 1
      width = options.content.slice(start + 'width='.length, end).trim()
    }
  }
  return { path, caption: captionOf(source), width }
}

const execFileAsync = promisify(execFile)

/** 默认执行器：跑 pdftocairo 转位图，失败只回错误码（不抛）。 */
async function defaultRunner(command, args) {
  try {
    await execFileAsync(command, args, { windowsHide: true })
    return { code: 0 }
  } catch (error) {
    return { code: Number.isInteger(error?.code) ? error.code : 1 }
  }
}

/** 文件存在与否，不抛错。 */
async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * 把一张图落成可显示的文件。
 *
 * @param {{name: string, bytes: Buffer, targetDir: string, targetName: string,
 *          runner: (command: string, args: string[]) => Promise<{code?: number}>}} input
 * @returns {Promise<{path: string, kind: 'raster'|'vector'} | null>}
 */
export async function materializeFigure({ name, bytes, targetDir, targetName, runner = defaultRunner } = {}) {
  const kind = imageKindOf(name)
  if (kind === null || !Buffer.isBuffer(bytes) || bytes.length === 0) return null
  if (typeof targetDir !== 'string' || targetDir === '' || typeof targetName !== 'string' || targetName === '') return null
  await mkdir(targetDir, { recursive: true })
  const target = join(targetDir, targetName)

  if (kind === 'raster') {
    try {
      await writeFile(target, bytes)
      return { path: targetName, kind }
    } catch {
      return null
    }
  }

  // 矢量：先落一份临时 PDF，再让 pdftocairo 转 PNG（200dpi，与页图缓存同一档）。
  const tempPdf = join(targetDir, targetName.replace(/\.pdf$/i, '') + '.src.pdf')
  const stem = target.replace(/\.png$/i, '')
  try {
    await writeFile(tempPdf, bytes)
    if (typeof runner !== 'function') return null
    const result = await runner('pdftocairo', ['-png', '-r', '200', '-singlefile', tempPdf, stem])
    if (result?.code !== 0 && result?.code !== undefined) return null
    if (!await exists(stem + '.png')) return null
    return { path: targetName, kind }
  } catch {
    return null
  } finally {
    await rm(tempPdf, { force: true })
  }
}
