import { headingTitle, visibleHeadingIndexes } from './blocks.js'
import { resolveThreads } from './discussion.js'
import { imageKey } from './next-parse.js'
import { resolveMarks } from './reader-store.js'
import { DOCUMENT_ID_PATTERN } from './tool-identity.js'

const titleOf = row => row.title || row.metadata?.title || row.pdfName
const issue = status => { throw Object.assign(new Error(), { status }) }
function integer(params, key, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (!params.has(key)) return fallback ?? issue(400)
  const text = params.get(key), value = Number(text)
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value > max) issue(400)
  return value
}

function catalog(store, params) {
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

function windowOf(reader, params, merge) {
  const { row, blocks, version } = reader
  if (row.item.trashed || !blocks.length) issue(404)
  if (integer(params, 'version', version) !== version) issue(409)
  const limit = integer(params, 'limit', 24, 48)
  if (!limit || (params.has('block') && params.has('offset'))) issue(400)
  const offset = params.has('block') ? blocks.findIndex(b => b.id === params.get('block')) : integer(params, 'offset', 0)
  if (offset < 0 || offset >= blocks.length) issue(416)
  const selected = blocks.slice(offset, offset + limit)
  const merged = merge(selected, reader.translation(selected))
  const notes = reader.annotations(selected)
  for (const block of merged) if (block.imagePath) block.imagePath = imageKey(block.imagePath)
  return { documentId: row.id, title: titleOf(row), version, offset, total: blocks.length, blocks: merged,
    marks: resolveMarks(notes, merged), threads: resolveThreads(notes, merged),
    ...(!params.has('version') && { headings: visibleHeadingIndexes(blocks).map(i =>
      ({ id: blocks[i].id, title: headingTitle(blocks[i]).slice(0, 200) })) }) }
}

// This mode registers only exact GET routes. The existing library request discovers
// it without a second capability probe or a second backend in the same process.
export function registerNextView(ctx, store, { base, json, sameOrigin, merge }) {
  function handle(path, request) {
    if (request.method !== 'GET') return json({}, 405)
    if (!sameOrigin(request)) return json({}, 403)
    const params = new URL(request.url).searchParams
    if (path === '/library') return json({ nextPage: catalog(store, new URLSearchParams()) })
    if (path === '/next-list') return json(catalog(store, params))
    const id = params.get('id')
    if (!DOCUMENT_ID_PATTERN.test(id)) issue(400)
    if (path === '/next-window') {
      const page = store.withReader(id, reader => windowOf(reader, params, merge))
      if (!page) issue(404)
      return json(page)
    }
    const row = store.get(id)
    if (!row || row.item.trashed) issue(404)
    if (path === '/next-version') return json({ version: row.version })
    if (integer(params, 'version') !== row.version) issue(409)
    const asset = store.image(id, params.get('name'), row.version)
    if (!asset || !['jpeg', 'png', 'webp'].includes(asset.format)) issue(404)
    return new Response(asset.bytes, { headers: { 'Content-Type': 'image/' + asset.format,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' } })
  }
  ctx.inject(['connection'], scope => {
    for (const path of ['/library', '/next-list', '/next-window', '/next-version', '/next-image']) {
      scope.connection.fetch.register({ path: base + path, methods: ['GET'], requestBody: 'buffered', fetch(request) {
        try { return handle(path, request) } catch (error) {
          const status = [400, 404, 409, 416].includes(error.status) ? error.status : 500
          return json({ status }, status)
        }
      } })
    }
  })
}
