import { headingTitle, visibleHeadingIndexes } from './blocks.js'
import { MAX_CATEGORIES, READ_STATUSES, SORT_MODES, VIEW_KEYS } from './library.js'
import { resolveThreads } from './discussion.js'
import { imageKey } from './next-parse.js'
import { resolveMarks } from './reader-store.js'
import { parseOutlineFile } from './outline.js'
import { validId } from './paper-preferences.js'
import { DOCUMENT_ID_PATTERN } from './tool-identity.js'

const titleOf = row => row.displayTitle || row.title || row.metadata?.title || row.pdfName
const issue = status => { throw Object.assign(new Error(), { status }) }
function integer(params, key, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (!params.has(key)) return fallback ?? issue(400)
  const text = params.get(key), value = Number(text)
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value > max) issue(400)
  return value
}

export function fullCatalog(store, params) {
  if (!params.has('page') && !params.has('allIds')) return { nextPage: catalog(store, new URLSearchParams()) }
  let selection, tags
  try {
    selection = JSON.parse(params.get('selection') || '{"kind":"view","name":"all"}')
    tags = JSON.parse(params.get('tags') || '[]')
  } catch { issue(400) }
  const status = params.get('status') || ''
  if (!['view', 'trash', 'collection', 'search'].includes(selection?.kind) || typeof selection.name !== 'string' ||
      !Array.isArray(tags) || tags.length > 100 || tags.some(tag => typeof tag !== 'string') ||
      (status && !READ_STATUSES.includes(status))) issue(400)
  const all = params.get('allIds') === '1'
  const page = store.catalogPage({ selection, tags, status, query: params.get('query') || '',
    sessionId: params.get('sessionId'), order: params.get('sort') || params.get('order'),
    limit: all ? 400 : integer(params, 'limit', 50, 400), offset: integer(params, 'offset', 0),
    revision: params.has('revision') ? integer(params, 'revision') : undefined, lite: all || params.get('lite') === '1' })
  if (all) return { items: page.items, revision: page.revision, total: page.total, storageNext: true }
  return { ...page, readStatuses: READ_STATUSES, sortModes: SORT_MODES, maxCategories: MAX_CATEGORIES, viewKeys: VIEW_KEYS }
}

export function catalog(store, params) {
  const offset = integer(params, 'offset', 0), limit = 32
  const query = params.get('query')?.trim()
  if (query) {
    if (query.length > 512) issue(400)
    const result = store.search({ query, offset, limit, trashed: false })
    return { total: result.matched, offset, limit, query, degraded: !!result.degraded,
      items: result.hits.map(({ documentId, blockId, paper, snippet }) =>
        ({ documentId, blockId, title: paper, snippet, readable: true })) }
  }
  const { items, total } = store.list({ offset, limit, trashed: false })
  return { total, offset, limit, items: items.map(row => ({ documentId: row.id, title: titleOf(row), readable: row.readable })) }
}

// Legacy links carry a relative path, never a location to open on disk.
function assetName(raw) {
  if (!raw?.trim()) issue(400)
  const name = imageKey(raw.trim())
  if (/[:\x00]/.test(name) || name.split('/').some(part => !part || part === '.' || part === '..')) issue(400)
  return name
}

function windowOf(reader, params, merge) {
  const { row, length, version } = reader
  if (row.item.trashed || !length) issue(404)
  if (integer(params, 'version', version) !== version) issue(409)
  const limit = integer(params, 'limit', 24, 48)
  if (!limit || (params.has('block') && params.has('offset'))) issue(400)
  const panel = params.get('panel') === '1'
  const progress = panel && !params.has('start') && !params.has('offset') ? row.item.progress : null
  const block = params.get('block') || progress?.block
  const offset = block ? reader.indexOf(block) : integer(params, 'offset', 0)
  if (offset < 0 || offset >= length) issue(416)
  const selected = reader.slice(offset, offset + limit)
  const merged = merge(selected, reader.translation(selected))
  const notes = reader.annotations(selected)
  for (const block of merged) if (block.imagePath) block.imagePath = imageKey(block.imagePath)
  const page = { documentId: row.id, title: titleOf(row), version, offset, total: length, pdfVersion: row.pdfDigest ?? row.id, blocks: merged,
    marks: resolveMarks(notes, merged), threads: resolveThreads(notes, merged) }
  if (panel && !params.has('offset')) {
    const document = { id: row.id, pdfName: row.pdfName }
    let { starts = {}, lastPage = 0 } = reader.pages?.() ?? {}
    if (!reader.pages) for (const b of reader.blocks) if (Number.isSafeInteger(b.page) && b.page > 0) {
      starts[b.page] ??= b.id
      lastPage = Math.max(lastPage, b.page)
    }
    Object.assign(page, { document, starts, lastPage, outlineText: parseOutlineFile(reader.outline).text,
      progress: block ? { block } : progress })
  } else if (!panel && !params.has('version')) {
    const headings = reader.headings?.() ?? visibleHeadingIndexes(reader.blocks).map(i => reader.blocks[i])
    page.headings = headings.map(b => ({ id: b.id, title: headingTitle(b).slice(0, 200) }))
  }
  return page
}

// This mode registers only exact GET routes. The existing library request discovers
// it without a second capability probe or a second backend in the same process.
export function registerNextView(ctx, store, { base, json, sameOrigin, merge, downloads = {}, full = false, localGloss }) {
  function handle(path, request) {
    if (request.method !== 'GET') return json({}, 405)
    if (!sameOrigin(request)) return json({}, 403)
    if (Object.hasOwn(downloads, path)) return downloads[path](request).catch(() => json({ status: 500 }, 500))
    const params = new URL(request.url).searchParams
    if (path === '/library') return json({ nextPage: catalog(store, new URLSearchParams()) })
    if (path === '/next-list') return json(catalog(store, params))
    if (path === '/reader') params.set('panel', '1')
    const legacyImage = path === '/analysis-asset'
    const id = params.get(path === '/reader' || legacyImage ? 'documentId' : 'id')
    if (!DOCUMENT_ID_PATTERN.test(id)) issue(400)
    if (path === '/next-window' || path === '/reader') {
      const panel = params.get('panel') === '1'
      if (panel && (!full || !validId(params.get('sessionId')))) issue(400)
      const page = store.withReader(id, reader => windowOf(reader, params, merge))
      if (!page) issue(404)
      if (page.document) {
        page.localGloss = !!localGloss?.()
        page.usage = store.translations.usage(id, 0).summary
      }
      return json(page)
    }
    const row = store.get(id)
    if (!row || row.item.trashed) issue(404)
    if (path === '/next-version') {
      const translated = full && params.has('from') && store.translations.onlyTranslations(id, integer(params, 'from'), row.version)
      return json({ version: row.version, ...(translated && { translated: true }) })
    }
    if (row.kind === 'bibliography') issue(404)
    if ((!legacyImage || params.has('version')) && integer(params, 'version') !== row.version) issue(409)
    const raw = params.get(legacyImage ? 'path' : 'name')
    const name = legacyImage ? assetName(raw) : raw
    let asset = store.image(id, name, row.version)
    // Old Markdown may contain an already escaped URL or a query/fragment suffix.
    // Prefer the literal registered name, including '#' and '%' in real filenames.
    if (!asset && legacyImage && /[%?#]/.test(raw)) {
      let decoded = raw.split(/[?#]/, 1)[0]
      try { decoded = decodeURIComponent(decoded) } catch { /* literal percent */ }
      const fallback = assetName(decoded)
      if (fallback !== name) asset = store.image(id, fallback, row.version)
    }
    if (!asset || !['jpeg', 'png', 'webp'].includes(asset.format)) issue(404)
    return new Response(asset.bytes, { headers: { 'Content-Type': 'image/' + asset.format,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' } })
  }
  ctx.inject(['connection'], scope => {
    for (const path of [...(full ? ['/reader', '/analysis-asset'] : ['/library']), '/next-list', '/next-window', '/next-version', '/next-image', ...Object.keys(downloads)]) {
      scope.connection.fetch.register({ path: base + path, methods: ['GET'], requestBody: 'buffered', fetch(request) {
        try { return handle(path, request) } catch (error) {
          const status = [400, 404, 409, 416].includes(error.status) ? error.status : 500
          return json({ status }, status)
        }
      } })
    }
  })
}

// Register only concrete routes, never a fallback into the retired file repository.
export function registerFullRoutes(ctx, { base, json, sameOrigin, bodyOf }, groups) {
  ctx.inject(['connection'], scope => {
    for (const [paths, methods, handle] of groups) for (const path of paths) {
      scope.connection.fetch.register({ path: base + path, methods, requestBody: 'buffered', async fetch(request) {
        if (!methods.includes(request.method)) return json({}, 405)
        if (!sameOrigin(request)) return json({ error: '拒绝跨源请求' }, 403)
        try {
          const body = request.method === 'GET' ? undefined : await bodyOf(request)
          return await handle(request, new URL(request.url), path, body)
        } catch (error) {
          if (error.code === 'JOURNAL_COMMIT_PENDING') {
            return json({ code: error.code, error: '日志已提交，请重开库核对结果，勿直接重试。' }, 503)
          }
          if (error.message?.includes('Storage version conflict')) return json({ error: '数据已变更，请刷新后再试。' }, 409)
          if ([400, 404, 409, 413, 415].includes(error.status)) return json({ error: error.message }, error.status)
          return json({ error: '新库请求未能完成。' }, 500)
        }
      } })
    }
  })
}
