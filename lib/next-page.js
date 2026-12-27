import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, realpath } from 'node:fs/promises'
import { createPageImageTool } from './tool-host.js'
import { validateReadRequest } from './slicing.js'
import { DOCUMENT_ID_PATTERN } from './tool-identity.js'

import { constants, createReadStream } from 'node:fs'
import { join, relative } from 'node:path'
import { pageFile, withPdfBudget } from './next-page-budget.js'
import { createAssetRoutes, searchParamsOf, textResponse } from './asset-routes.js'
import { createReaderPageRenderer, PAGE_IMAGE_UNAVAILABLE } from './page-image.js'

const RENDER_FAILED = '原页渲染失败：'

// 独立库只以 store.get 返回的哈希地址定位原件。重新读字节核对 id，防止渲染缓存
// 掩盖已经损坏或被替换的 blob；校验失败时不进入渲染器，也不走旧库状态或路径。
export async function verifyOriginal(row) {
  if (typeof row?.pdfPath !== 'string' || row.pdfPath === '' || typeof row.id !== 'string') {
    return { ok: false, reason: '原件缺失或无法读取' }
  }
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(row.pdfPath)) hash.update(chunk)
  } catch {
    return { ok: false, reason: '原件缺失或无法读取' }
  }
  const digest = hash.digest('hex')
  if (digest !== (row.pdfDigest ?? row.id).toLowerCase()) return { ok: false, reason: '原件内容与文档身份不符' }
  return { ok: true }
}

// External viewers may save annotations in place. A data copy (or filesystem clone)
// is safe; a hard link, shared blob or user-supplied path is not.
export async function viewerCopy(store, row, signal) {
  const source = pageFile(row.pdfPath)
  if (!source || !(await verifyOriginal(row)).ok) throw new Error('Invalid original')
  signal?.throwIfAborted()
  const result = await withPdfBudget(store.root, row.pdfDigest ?? row.id, async ({ directory, created }) => {
    await mkdir(directory, { recursive: true })
    if (relative(directory, await realpath(directory))) throw new Error('Linked viewer directory')
    const path = join(directory, 'original.pdf')
    if (!pageFile(path)) {
      try {
        await copyFile(row.pdfPath, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
        created.add('original.pdf')
      } catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    const info = pageFile(path)
    if (!info || info.size !== source.size || !(await verifyOriginal({ id: row.pdfDigest ?? row.id, pdfPath: path })).ok) {
      throw new Error('Viewer copy was changed')
    }
    return { images: [{ path, bytes: Number(info.size) }], info }
  })
  const path = result.images[0].path
  const latest = pageFile(path)
  if (!latest || ['ino','dev','size','mtimeNs','ctimeNs'].some(k => latest[k] !== result.info[k])) throw new Error('Viewer copy changed')
  signal?.throwIfAborted()
  if (store.get(row.id)?.version !== row.version) throw new Error('Storage version conflict')
  return path
}

/**
 * 独立库的原页入口。只通过 store.get 定位，校验原件后复用旧工具的渲染与图片附件门控。
 *
 * @param {object} store openStore 返回的独立库；只调用 get，不打开旧库。
 * @param {object} [options]
 * @param {object} [options.ctx] 插件上下文：原始 attachments / llm 能力与 logger（均可缺省）
 * @param {string} [options.pageImageCacheDir] 独立库侧的原页缓存根（不指向旧 runtime）
 * @param {string} [options.mineruCommand] 渲染命令；缺省由渲染器回落
 * @param {Function} [options.renderPageImages] 渲染器注入接缝，缺省为 lib/page-image.js
 * @returns {Function} async request => 原 Paper_read page 的中间结果；另挂 respond(request, url?) 返回图片 Response
 */
export function createNextPage(store, options = {}) {
  if (!store || typeof store.get !== 'function') throw new TypeError('createNextPage requires a store with get(id)')
  const pageImages = createPageImageTool({
    ctx: options.ctx,
    renderPageImages: options.renderPageImages,
    pageImageCacheDir: options.pageImageCacheDir,
    mineruCommand: options.mineruCommand,
  })

  async function readPage(request) {
    if (!request || typeof request !== 'object') return { ok: false, notice: '缺少原页读取请求。' }
    const invalid = validateReadRequest(request)
    if (invalid) return invalid
    let row
    try {
      row = store.get(request.documentId)
    } catch (error) {
      return { ok: false, notice: RENDER_FAILED + String(error?.message ?? error).slice(0, 500) }
    }
    if (!row) return { ok: false, notice: '找不到这篇论文。' }
    const original = await verifyOriginal(row)
    if (!original.ok) return { ok: false, notice: RENDER_FAILED + '原件校验失败（' + original.reason + '）。' }
    return pageImages.readPage(request, { documentId: row.pdfDigest ?? row.id, pdfPath: row.pdfPath })
  }

  // Share the reader's paper/crop variants and request validation, but never consult legacy paths.
  const reader = createReaderPageRenderer({ cacheDir: options.pageImageCacheDir, command: options.mineruCommand }, options.renderPageImages)
  readPage.canvas = reader.canvas
  const assets = createAssetRoutes({ cacheDir: options.pageImageCacheDir, fontDir: options.fontDir,
    documentFor: id => store.get(id),
    async renderPageImages(input) {
      const row = store.get(input.documentId)
      const original = row?.pdfPath === input.pdfPath ? await verifyOriginal(row) : { ok: false, reason: 'PDF 已变更' }
      if (!original.ok) throw Object.assign(new Error(original.reason), { code: PAGE_IMAGE_UNAVAILABLE })
      try {
        const result = await reader.image({ ...input, documentId: row.pdfDigest ?? row.id })
        const image = result?.images?.[0]
        if (!image) return result
        const data = image.data ?? await readFile(image.path)
        return { images: [{ ...image, page: image.page ?? input.pages[0], data }] }
      } catch (cause) {
        throw Object.assign(new Error(cause.message), { code: PAGE_IMAGE_UNAVAILABLE })
      }
    },
  })
  readPage.font = assets['font-file']
  readPage.respond = async (request, url) => {
    if (request?.method && request.method !== 'GET') return textResponse('页面图只支持 GET', 405)
    const id = (searchParamsOf(request, url).get('documentId') ?? '').trim()
    if (!DOCUMENT_ID_PATTERN.test(id)) return textResponse('documentId 缺失或格式非法', 400)
    return assets['page-image'](request, url)
  }

  return readPage
}
