import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { blockKindOf, headingEntries, markedSegments, repairAssetMarkers, splitBlocks } from './blocks.js'
import { blockOwners } from './reading-order.js'
import { blobPath, openPack, publishBlob, writePack } from './next-pack.js'
import { optimizeImage } from './next-image.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Only elide exact duplicates. The original source may contain extra whitespace,
// OCR repairs or Markdown markup; never derive it by normalizing the search view.
function segmentMarkdown(segments) {
  return segments.map(row => `<!-- b:${row.blockId} -->\n${row.text}`).join('\n\n')
}

function storeMarkdown(segments, markdown) {
  const crlf = markdown.includes('\r\n')
  const end = crlf ? '\r\n' : '\n'
  const base = segmentMarkdown(segments)
  const body = crlf ? base.replaceAll('\n', end) : base
  if (body === markdown) return { crlf, trailing: false }
  if (body + end === markdown) return { crlf, trailing: true }
  return markdown
}

function markdownOf(pack, count) {
  const stored = pack.read(pack.length - 1)
  if (typeof stored === 'string') return stored
  if (typeof stored?.crlf !== 'boolean' || typeof stored.trailing !== 'boolean') throw new Error('Invalid stored Markdown')
  const body = segmentMarkdown(Array.from({ length: count }, (_, i) => pack.read(i)))
  const text = stored.trailing ? body + '\n' : body
  return stored.crlf ? text.replaceAll('\n', '\r\n') : text
}

function contentAt(pack, first, index) {
  const [item, ref] = pack.read(first + index)
  if (ref !== undefined) {
    if (!Number.isInteger(ref) || ref < 0 || ref >= first - 1) throw new Error('Invalid source text reference')
    item.text = pack.read(ref).text
  }
  return item
}

// Input bytes never depend on an external path. Display names are not object keys.
export function prepareDocument(root, input, pending, layered = true) {
  const { pdf, content = [], markdown = '', outline = '', translation = {}, images = [] } = input
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw new Error('Missing PDF bytes')
  if (!Array.isArray(content) || typeof markdown !== 'string' || typeof outline !== 'string' ||
      !Array.isArray(translation.blocks ?? []) || !Array.isArray(images)) throw new TypeError('Invalid document')
  const id = publishBlob(root, pdf, 'pdf', pending, input.id)
  const names = new Set()
  const assets = images.map(({ name, bytes }) => {
    if (!name || typeof name !== 'string' || names.has(name) || /[:\\\x00]/.test(name) ||
        name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid image reference')
    names.add(name)
    const image = optimizeImage(bytes)
    return { name, format: image.format, id: publishBlob(root, image.bytes, image.format, pending) }
  })
  const blocks = splitBlocks(content)
  const owners = blockOwners(blocks)
  const headings = new Map(headingEntries(blocks).filter(h => !h.noise && !h.toc)
    .map(h => [h.index, { blockId: blocks[h.index].id, title: h.title }]))
  const sections = new Map(blocks.map((b, i) => [b.id, headings.get(owners[i])]))
  // Keep the exact source for export; this view mirrors readSearchMarkdown, including legacy repairs.
  const repaired = /^<!-- b:[\w.-]+ -->\r?$/m.test(markdown) ? repairAssetMarkers(markdown, blocks) : markdown
  const segments = markedSegments(repaired, { preserveIndent: true })
  for (const segment of segments) {
    const section = sections.get(segment.blockId)
    if (section) segment.section = section
  }
  const count = segments.length
  const source = { content, markdown, outline, translation, assets }
  // Keep the compact single-tail representation for short papers. No extra files,
  // no duplicate copy of the parsed content, and the search prefix stays unchanged.
  let rows = [...segments, source], splitAt = count
  if (layered && (content.length >= 64 || markdown.length >= 32768 || (translation.blocks?.length ?? 0) >= 64)) {
    const layout = []
    const raw = content.map(item => [item])
    const positions = new Map(segments.map((row, i) => [row.blockId, i]))
    for (let i = 0; i < content.length; i++) {
      if (blockKindOf(content[i]) === null) continue
      const { id, type, page, bbox } = blocks[layout.length]
      const pos = positions.get(id)
      if (pos !== undefined && content[i].text === segments[pos].text) {
        raw[i] = [{ ...content[i], text: null }, pos]
      }
      layout.push(type === 'heading' ? { ...blocks[layout.length], at: i } : { id, type, page, bbox, at: i })
    }
    const { blocks: translated, ...properties } = translation
    const entries = translated ?? []
    const directory = { layoutVersion: 1, layout, outline, assets, raw: content.length,
      translation: Array.isArray(translated) ? properties : translation,
      keys: Array.isArray(translated) ? entries.map(row => row?.id) : null }
    const original = storeMarkdown(segments, markdown)
    rows = [...segments, directory, ...raw, ...entries, original]
    splitAt = new Set([count, count + 1, count + 1 + content.length, rows.length - 1])
  }
  const pack = writePack(root, rows, { pending, splitAt, frameBytes: splitAt instanceof Set ? 32 * 1024 : undefined })
  return { id, pack: pack.id, count }
}

function directoryOf(pack, count) {
  const data = pack.read(count)
  if (pack.length === count + 1 && data.layoutVersion === undefined) return { source: data }
  if (data.layoutVersion !== 1 || !Array.isArray(data.layout) || !Number.isSafeInteger(data.raw) || data.raw < 0 ||
      !(data.keys === null || Array.isArray(data.keys)) || pack.length !== count + 2 + data.raw + (data.keys?.length ?? 0)) {
    throw new Error('Document directory mismatch')
  }
  return { data, first: count + 1, translations: count + 1 + data.raw }
}

export function readSource(root, ref) {
  const pack = openPack(root, ref.pack)
  try {
    const { source, data, first, translations } = directoryOf(pack, ref.count)
    if (source) return source
    const content = Array.from({ length: data.raw }, (_, i) => contentAt(pack, first, i))
    const translation = data.keys === null ? data.translation
      : { ...data.translation, blocks: data.keys.map((_, i) => pack.read(translations + i)) }
    return { content, markdown: markdownOf(pack, ref.count), outline: data.outline, translation, assets: data.assets }
  } finally { pack.close() }
}

// A lens is valid only inside the synchronous store snapshot. Keep the existing
// geometry and section logic; materialize source fields only for blocks it visits.
export function readerSource(pack, count) {
  const { source, data, first, translations } = directoryOf(pack, count)
  if (source) return { blocks: splitBlocks(source.content), outline: source.outline, markdown: source.markdown,
    baseline: () => source.translation }
  const blocks = data.layout.map(({ at, ...header }) => {
    if (!Number.isInteger(at) || at < 0 || at >= data.raw) throw new Error('Invalid reader offset')
    if (header.type === 'heading') return header
    let loaded
    function load() {
      if (!loaded) {
        loaded = splitBlocks([contentAt(pack, first, at)])[0]
        if (loaded?.type !== header.type || loaded.page !== header.page) throw new Error('Reader block mismatch')
      }
      return loaded
    }
    for (const key of ['sourceText', 'math', 'caption', 'html', 'footnote', 'imagePath', 'inserted', 'captureText']) {
      Object.defineProperty(header, key, { get: () => load()[key] })
    }
    return header
  })
  return { blocks, outline: data.outline, get markdown() { return markdownOf(pack, count) },
    baseline(ids) {
      const entries = []
      for (const [i, id] of (data.keys ?? []).entries()) {
        if (!ids.has(id)) continue
        const row = pack.read(translations + i)
        if (row.id !== id) throw new Error('Reader translation mismatch')
        entries.push(row)
      }
      return { blocks: entries }
    },
  }
}

export function checkBlob(root, id, type) {
  const bytes = readFileSync(blobPath(root, id, type))
  if (hash(bytes) !== id) throw new Error('Damaged document resource')
  return bytes
}
