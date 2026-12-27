import { createHash } from 'node:crypto'
import { extname, join } from 'node:path'
import { stemOf } from './store-paths.js'
import { MAX_STEM_CHARS, sanitizeSegment } from './rename.js'
import { previousCitation } from './next-artifacts.js'
import { BIBLIOGRAPHY_FORMATS, cslOfRecord, serializeBibliography } from './bibliography-formats.js'
import { createStoreBibliographyImporter } from './bibliography-import.js'
import { createCitationStyles } from './citation-styles.js'
import { resolveThreads } from './discussion.js'
import { exportHtml, notesMarkdown } from './export.js'
import { imageKey } from './next-parse.js'
import { parseOutlineFile } from './outline.js'
import { resolveMarks } from './reader-store.js'
import { createSerialTail } from './serial-tail.js'
import { acquireFileLock } from './file-lock.js'

const ID = /^[a-f0-9]{64}$/
const MAX_EXPORT_ASSET_BYTES = 2 * 1024 * 1024
const IMAGE_MIME = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'], ['.svg', 'image/svg+xml']])
const DEFAULT_BASE = '/api/dsh-paper'

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })
}

function singleDocumentId(request) {
  const ids = Array.isArray(request?.documentIds) ? request.documentIds : request?.documentId === undefined ? [] : [request.documentId]
  if (ids.length !== 1) throw new Error('这个动作一次处理一篇论文。')
  if (typeof ids[0] !== 'string' || !ID.test(ids[0])) throw new Error('论文 ID 无效')
  return ids[0]
}

/**
 * Independent-store bibliography actions. Rows come only from the new store;
 * styles live under its own root and never read the legacy runtime/library.
 */
export function createNextBibliography(store, { base = DEFAULT_BASE, merge } = {}) {
  if (!store || typeof store.all !== 'function' || typeof store.get !== 'function' || typeof store.library !== 'function' || typeof store.root !== 'string') {
    throw new TypeError('A storage-next store is required')
  }
  if (typeof merge !== 'function') throw new TypeError('createNextBibliography requires mergeReaderBlocks')
  const mount = String(base).replace(/\/+$/, '')
  const lockFile = join(store.root, '.bibliography-style.lock')
  const serial = createSerialTail()

  async function readStyleState() {
    const { value, version } = store.preference('citation')
    return { settings: version ? value : previousCitation(store.root), version }
  }
  function withStyleWrite(operation) {
    return serial(async () => {
      const lease = await acquireFileLock(lockFile, { message: 'CSL 样式设置正被另一个操作占用，请稍后重试' })
      try {
        await lease.assertOwned()
        return await operation()
      } finally { await lease.release() }
    })
  }
  const styleRepository = {
    styleFiles: store.artifacts,
    root: store.root,
    snapshot: readStyleState,
    withNamedWrite: (_name, operation) => withStyleWrite(operation),
    update(operation) {
      return withStyleWrite(async () => {
        const state = await readStyleState()
        const result = await operation(state)
        store.setPreference('citation', state.settings, state.version ?? 0)
        return result
      })
    },
  }
  const styles = createCitationStyles(styleRepository)

  async function exportRecords(documentIds, format = 'csl-json', options = {}) {
    if (!Array.isArray(documentIds) || !documentIds.length || documentIds.length > 5000 || documentIds.some(id => typeof id !== 'string' || !ID.test(id))) throw new Error('请选择 1–5000 条有效书目')
    const ids = [...new Set(documentIds)]
    const items = []
    for (const id of ids) {
      const record = store.get(id)
      if (!record) throw new Error('书目不存在：' + id)
      items.push(await cslOfRecord(record))
    }
    const exportId = createHash('sha256').update(ids.join('\n')).digest('hex')
    if (BIBLIOGRAPHY_FORMATS.includes(format)) return { format, count: items.length, exportId,
      extension: { bibtex: 'bib', ris: 'ris', 'csl-json': 'json' }[format], text: await serializeBibliography(items, format) }
    if (!['csl', 'apa', 'gb-t-7714'].includes(format)) throw new Error('导出格式必须是 bibtex / ris / csl-json / csl / apa / gb-t-7714')
    const rendered = items.map(item => item.DOI ? { ...item, URL: undefined } : item)
    const output = await styles.render(rendered, { ...options, ...(['apa', 'gb-t-7714'].includes(format) ? { style: format } : {}) })
    return { ...output, format, count: items.length, exportId, extension: 'txt' }
  }

  async function assetsOf(id, version, blocks) {
    const assets = {}
    const seen = new Set()
    for (const block of blocks) {
      if (typeof block?.imagePath !== 'string' || block.imagePath.trim() === '') continue
      const key = imageKey(block.imagePath)
      if (seen.has(key)) continue
      seen.add(key)
      let asset
      try { asset = store.image(id, key, version) } catch { continue }
      if (!asset || !asset.bytes || asset.bytes.byteLength === 0 || asset.bytes.byteLength > MAX_EXPORT_ASSET_BYTES) continue
      const mime = IMAGE_MIME.get(extname(key).toLowerCase())
        ?? ({ png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }[asset.format] ?? 'application/octet-stream')
      assets[block.imagePath] = { mime, base64: Buffer.from(asset.bytes).toString('base64') }
    }
    return assets
  }

  async function exportPaper(documentId, action, row = store.get(documentId)) {
    if (!row) throw new Error('论文不存在')
    if (row.kind === 'bibliography' || !row.readable) throw new Error('这篇论文没有可用的 Markdown，无法导出')
    const view = store.withReader(documentId, data => {
      const blocks = data.blocks
      const merged = merge(blocks, data.translation(blocks))
      const annotations = data.annotations()
      return { title: typeof data.row.pdfName === 'string' && data.row.pdfName !== '' ? data.row.pdfName : documentId.slice(0, 8),
        merged, marks: resolveMarks(annotations, merged), threads: resolveThreads(annotations, merged),
        outlineText: parseOutlineFile(data.outline).text }
    })
    if (!view) throw new Error('论文不存在')
    if (action === 'notes') {
      return { format: 'markdown', text: notesMarkdown({ document: { id: documentId, pdfName: view.title },
        blocks: view.merged, marks: view.marks, threads: view.threads, outlineText: view.outlineText, title: view.title }) }
    }
    if (action !== 'html') throw new Error('导出操作必须是 html / citation / notes')
    return { format: 'html', text: exportHtml({ document: { id: documentId, pdfName: view.title },
      blocks: view.merged, translation: view.merged, marks: view.marks, threads: view.threads,
      outlineText: view.outlineText, assets: await assetsOf(documentId, row.version, view.merged), title: view.title }) }
  }

  function writeExportFile(name, text) {
    store.artifacts.put(name, Buffer.from(text))
  }
  function readExportFile(name) {
    const bytes = store.artifacts.get(name)
    if (!bytes) throw Object.assign(new Error('Missing export'), { code: 'ENOENT' })
    return bytes
  }

  async function run(request) {
    const action = typeof request?.action === 'string' ? request.action.trim() : ''
    if (action === 'styles') return { ok: true, notice: '已读取 CSL 样式。', styleCatalog: await styles.list() }
    if (action === 'style-install') return { ok: true, notice: 'CSL 样式已安装。', styleCatalog: await styles.install(request.data) }
    if (action === 'style-select') return { ok: true, notice: '默认 CSL 样式已保存。', styleCatalog: await styles.select(request.style, request.locale) }
    if (action === 'import') {
      if (typeof store.addBibliography !== 'function' || typeof store.updateCatalog !== 'function') throw new Error('当前独立库不支持书目导入')
      const importer = createStoreBibliographyImporter(store)
      const report = await importer.run(request)
      return { ok: report.failures.length === 0, notice: (report.dryRun ? '预览：' : '已处理：') + '新增 ' + report.imported + ' 条，补全 ' + report.updated + ' 条，保留 ' + report.unchanged + ' 条，失败 ' + report.failures.length + ' 条。', importReport: report }
    }
    if (action === 'citation') {
      const format = request.format ?? 'bibtex'
      const result = await exportRecords([singleDocumentId(request)], format, { style: request.style, locale: request.locale, mode: request.citationMode })
      return { ok: true, notice: '已按 ' + result.format + ' 生成引用。', citation: result.text, format: result.format }
    }
    if (action === 'export') {
      const result = await exportRecords(request.documentIds, request.format ?? 'csl-json', { style: request.style, locale: request.locale, mode: request.citationMode })
      const file = result.exportId + '.' + result.extension
      await writeExportFile(file, result.text)
      return { ok: true, notice: '已导出 ' + result.count + ' 条书目。', ...result, url: mount + '/export?file=' + encodeURIComponent(file) }
    }
    if (action === 'notes' || action === 'html') {
      const documentId = singleDocumentId(request)
      const row = store.get(documentId)
      const outcome = await exportPaper(documentId, action, row)
      store.artifacts.put(documentId + (action === 'html' ? '.html' : '.notes.md'), Buffer.from(outcome.text),
        undefined, { id: documentId, version: row.version })
      return { ok: true, notice: '已导出，可通过下载链接保存。', url: mount + '/export?documentId=' + encodeURIComponent(documentId) + '&action=' + action }
    }
    throw new Error('不支持的书目操作')
  }

  async function download(request) {
    if (!request || request.method !== 'GET') return json({ error: '导出地址只接受 GET' }, 405)
    let url
    try { url = new URL(request.url, 'http://localhost') } catch { return json({ error: '导出地址无效' }, 400) }
    const file = url.searchParams.get('file')
    if (file !== null) {
      if (!/^[a-f0-9]{64}\.(bib|ris|json|txt)$/.test(file)) return json({ error: '书目导出地址无效' }, 400)
      try {
        const bytes = await readExportFile(file)
        return new Response(bytes, { headers: {
          'Content-Type': file.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
          'Content-Disposition': 'attachment; filename="bibliography.' + file.split('.').at(-1) + '"',
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        } })
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return json({ error: '书目导出不存在，请重新导出。' }, 404)
        throw error
      }
    }
    const documentId = url.searchParams.get('documentId') ?? ''
    const action = url.searchParams.get('action') ?? ''
    if (!ID.test(documentId) || !['html', 'notes'].includes(action)) return json({ error: '导出地址无效' }, 400)
    const suffix = action === 'html' ? '.html' : '.notes.md'
    try {
      const bytes = await readExportFile(documentId + suffix)
      const row = store.get(documentId)
      let disposition = `attachment; filename="paper${suffix}"`
      // Preserve the generic download name until a library rename supplies a label.
      if (row?.renamedBy) {
        const stem = sanitizeSegment(stemOf(row.pdfName)).slice(0, MAX_STEM_CHARS).toWellFormed()
        const name = encodeURIComponent(stem + suffix).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
        disposition += `; filename*=UTF-8''${name}`
      }
      return new Response(bytes, { headers: {
        'Content-Type': action === 'html' ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
        'Content-Disposition': disposition,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      } })
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return json({ error: '导出不存在，请重新调用 Paper_library 导出。' }, 404)
      throw error
    }
  }

  // UI exports return inline text; only explicit file exports publish a download.
  async function http(request, url, path, body) {
    if (request.method === 'GET' && path === '/export') return download(request)
    try {
      if (path === '/citation-styles') {
        if (request.method === 'GET') return json(await styles.list())
        if (!['install', 'select'].includes(body.action)) throw new Error('样式操作必须是 install / select')
        return json(await run({ ...body, action: 'style-' + body.action }))
      }
      if (path === '/bibliography-import') return json(await run({ ...body, action: 'import' }))
      if (path === '/bibliography-export') return json(await run({ ...body, action: 'export', citationMode: body.mode }))
      const { documentId, style, locale, mode } = body
      if (typeof documentId !== 'string' || !ID.test(documentId)) throw new Error('论文 ID 无效')
      const action = typeof body.action === 'string' ? body.action : 'html'
      const format = typeof body.format === 'string' ? body.format : 'gb-t-7714'
      return json(action === 'citation' ? await exportRecords([documentId], format, { style, locale, mode })
        : await exportPaper(documentId, action))
    } catch (error) {
      if (error.code || error.message?.includes('Storage version conflict')) throw error
      return json({ error: error.message }, error.message === '论文不存在' ? 404 : 400)
    }
  }

  const actions = Object.freeze(['citation', 'export', 'notes', 'html', 'styles', 'style-select', 'style-install',
    ...(typeof store.addBibliography === 'function' && typeof store.updateCatalog === 'function' ? ['import'] : [])])
  return { run, actions, download, http }
}
