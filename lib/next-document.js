import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { blockKindOf, headingEntries, markedSegments, repairAssetMarkers, splitBlocks } from './blocks.js'
import { blockOwners } from './reading-order.js'
import { blobPath, openPack, publishBlob, writePack } from './next-pack.js'
import { optimizeImage } from './next-image.js'
import { parsedBundle } from './next-parse.js'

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

// One exact UTF-16 run, not a fuzzy match. A fixed number of probes keeps
// misses linear even for long equations or blocks with repetitive text.
function sharedRun(text, base) {
  if (typeof text !== 'string' || typeof base !== 'string' || text.length < 96 || base.length < 96) return
  for (const probe of [32, Math.floor(text.length / 2), text.length - 64]) {
    let from = base.indexOf(text.slice(probe, probe + 32))
    if (from < 0) continue
    let start = probe, end = probe + 32, to = from + 32
    while (start && from && text[start - 1] === base[from - 1]) { start--; from-- }
    while (end < text.length && to < base.length && text[end] === base[to]) { end++; to++ }
    if (end - start < 96) continue
    const span = [from, to, text.slice(0, start), text.slice(end)]
    if (expandRun(base, span) === text) return span
  }
}

function expandRun(base, span) {
  if (!Array.isArray(span)) throw new Error('Invalid shared text range')
  const [from, to, prefix, suffix] = span
  if (span.length !== 4 || typeof base !== 'string' || !Number.isInteger(from) || !Number.isInteger(to) ||
      from < 0 || from >= to || to > base.length || typeof prefix !== 'string' || typeof suffix !== 'string') {
    throw new Error('Invalid shared text range')
  }
  return prefix + base.slice(from, to) + suffix
}

// Headings retain their full metadata. Other IDs already include the page;
// store it once, and encode the number of skipped raw rows as a small delta.
function compactHeader(header, i) {
  const { id, type, page, bbox, at } = header
  const prefix = `p${page}-`
  if (type === 'heading' || !id.startsWith(prefix)) return header
  return [page, id.slice(prefix.length), type, bbox, at - i]
}

function expandHeader(row, i) {
  if (!Array.isArray(row)) return row
  const [page, suffix, type, bbox, skipped] = row
  if (!Number.isInteger(page) || page < 1 || typeof suffix !== 'string' || typeof type !== 'string' ||
      !Number.isInteger(skipped) || skipped < 0) throw new Error('Invalid reader header')
  return { id: `p${page}-${suffix}`, type, page, ...(bbox === null ? {} : { bbox }), at: i + skipped }
}

function contentAt(pack, first, index) {
  const [item, ref, span] = pack.read(first + index)
  if (ref !== undefined) {
    if (!Number.isInteger(ref) || ref < 0 || ref >= first - 1) throw new Error('Invalid source text reference')
    const text = pack.read(ref).text
    item.text = span === undefined ? text : expandRun(text, span)
  }
  return item
}

function translationAt(data, stored, i, sourceText) {
  const [row, index, span] = data.layoutVersion === 2 ? stored : [stored]
  if ((row?.id ?? null) !== data.keys[i]) throw new Error('Reader translation mismatch')
  if (index !== undefined) {
    const header = data.layout[index]
    if (!Number.isInteger(index) || header?.type !== 'para' || header.id !== row.id) {
      throw new Error('Invalid translation reference')
    }
    row.zh = expandRun(sourceText(index), span)
  }
  return row
}

// Input bytes never depend on an external path. Display names are not object keys.
export function prepareDocument(root, input, pending, version = 3) {
  const { pdf, content = [], markdown = '', outline = '', translation = {}, images = [] } = input
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw new Error('Missing PDF bytes')
  if (!Array.isArray(content) || typeof markdown !== 'string' || typeof outline !== 'string' ||
      !Array.isArray(translation.blocks ?? []) || !Array.isArray(images)) throw new TypeError('Invalid document')
  const id = publishBlob(root, pdf, 'pdf', pending, input.id)
  const assets = publishImages(root, images, pending)
  return packSource(root, id, { content, markdown, outline, translation, assets, blocks: splitBlocks(content) }, pending, version)
}

function publishImages(root, images, pending) {
  const names = new Set()
  return images.map(({ name, bytes }) => {
    if (!name || typeof name !== 'string' || names.has(name) || /[:\\\x00]/.test(name) ||
        name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid image reference')
    names.add(name)
    const image = optimizeImage(bytes)
    return { name, format: image.format, id: publishBlob(root, image.bytes, image.format, pending) }
  })
}

export function prepareParse(root, id, result, previous, budget) {
  if (!Array.isArray(result?.images ?? [])) throw new Error('Invalid parse images')
  const assets = publishImages(root, result.images ?? [])
  const parsed = parsedBundle(result, previous, assets, budget)
  const ref = packSource(root, id, { ...parsed, assets, translation: previous?.translation ?? {} }, undefined, 4)
  if (!ref.count) throw new Error('No searchable blocks in parse')
  const { kept, retired, unmatched } = parsed
  return { ref, blocks: parsed.blocks, kept, retired, unmatched }
}

export function packSource(root, id, { content, markdown, outline, translation, assets, blocks, highWater }, pending, version) {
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
  // Even a short reparse must persist the reconciled IDs and retired ordinals.
  if (highWater || (version >= 2 && (content.length >= 64 || markdown.length >= 32768 || (translation.blocks?.length ?? 0) >= 64))) {
    const layout = []
    const raw = content.map(item => [item])
    const positions = new Map(segments.map((row, i) => [row.blockId, i]))
    for (let i = 0; i < content.length; i++) {
      if (blockKindOf(content[i]) === null) continue
      const { id, type, page, bbox } = blocks[layout.length]
      const pos = positions.get(id)
      if (pos !== undefined && content[i].text === segments[pos].text) {
        raw[i] = [{ ...content[i], text: null }, pos]
      } else if (version >= 3 && pos !== undefined) {
        const span = sharedRun(content[i].text, segments[pos].text)
        if (span) raw[i] = [{ ...content[i], text: null }, pos, span]
      }
      layout.push(type === 'heading' ? { ...blocks[layout.length], at: i } : { id, type, page, bbox, at: i })
    }
    const { blocks: translated, ...properties } = translation
    const entries = translated ?? []
    let rowsOfTranslation = entries
    if (version >= 3) {
      const byBlock = new Map(layout.map((header, i) => [header.id, i]))
      rowsOfTranslation = entries.map(row => {
        const index = byBlock.get(row?.id)
        const span = blocks[index]?.type === 'para' && sharedRun(row.zh, blocks[index].sourceText)
        return span ? [{ ...row, zh: null }, index, span] : [row]
      })
    }
    const directory = { layoutVersion: version >= 3 ? 2 : 1,
      highWater,
      layout: version >= 3 ? layout.map(compactHeader) : layout, outline, assets, raw: content.length,
      translation: Array.isArray(translated) ? properties : translation,
      keys: Array.isArray(translated) ? entries.map(row => row?.id) : null }
    const original = storeMarkdown(segments, markdown)
    rows = [...segments, directory, ...raw, ...rowsOfTranslation, original]
    splitAt = new Set([count, count + 1, count + 1 + content.length, rows.length - 1])
  }
  const pack = writePack(root, rows, { pending, splitAt, frameBytes: splitAt instanceof Set ? 32 * 1024 : undefined })
  return { id, pack: pack.id, count }
}

function directoryOf(pack, count) {
  const data = pack.read(count)
  if (pack.length === count + 1 && data.layoutVersion === undefined) return { source: data }
  if (![1, 2].includes(data.layoutVersion) || !Array.isArray(data.layout) || !Number.isSafeInteger(data.raw) || data.raw < 0 ||
      !(data.keys === null || Array.isArray(data.keys)) || pack.length !== count + 2 + data.raw + (data.keys?.length ?? 0)) {
    throw new Error('Document directory mismatch')
  }
  if (data.layoutVersion === 2) data.layout = data.layout.map(expandHeader)
  let previous = -1
  for (const { at } of data.layout) {
    if (!Number.isInteger(at) || at <= previous || at >= data.raw) throw new Error('Invalid reader offset')
    previous = at
  }
  return { data, first: count + 1, translations: count + 1 + data.raw }
}

// A standalone export needs neither block layout expansion into reader blocks nor annotations.
export function readMarkdownAssets(root, ref) {
  const pack = openPack(root, ref.pack)
  try {
    const { source, data } = directoryOf(pack, ref.count)
    const assets = new Map((source ?? data).assets.map(a => [a.name, a]))
    return { markdown: source ? source.markdown : markdownOf(pack, ref.count), image(name) {
      const asset = assets.get(name)
      return asset && checkBlob(root, asset.id, asset.format)
    } }
  } finally { pack.close() }
}

// The image directory lives beside the layout, not in the body or translation frames.
export function readAssets(root, ref) {
  const pack = openPack(root, ref.pack)
  try {
    const { source, data } = directoryOf(pack, ref.count)
    return (source ?? data).assets
  } finally { pack.close() }
}

export function readSource(root, ref) {
  const pack = openPack(root, ref.pack)
  try {
    const { source, data, first, translations } = directoryOf(pack, ref.count)
    if (source) return source
    const content = Array.from({ length: data.raw }, (_, i) => contentAt(pack, first, i))
    const translation = data.keys === null ? data.translation
      : { ...data.translation, blocks: data.keys.map((_, i) =>
        translationAt(data, pack.read(translations + i), i, index => content[data.layout[index].at].text)) }
    const result = { content, markdown: markdownOf(pack, ref.count), outline: data.outline, translation, assets: data.assets }
    if (data.highWater !== undefined) {
      result.highWater = data.highWater
      result.blocks = splitBlocks(content)
      if (result.blocks.length !== data.layout.length) throw new Error('Reparse layout mismatch')
      for (const [i, block] of result.blocks.entries()) {
        const header = data.layout[i]
        if (block.page !== header.page || block.type !== header.type) throw new Error('Reparse block mismatch')
        block.id = header.id
      }
    }
    return result
  } finally { pack.close() }
}

// A lens is valid only inside the synchronous store snapshot. Keep the existing
// geometry and section logic; materialize source fields only for blocks it visits.
export function readerSource(pack, count) {
  const { source, data, first, translations } = directoryOf(pack, count)
  if (source) return { blocks: splitBlocks(source.content), outline: source.outline, markdown: source.markdown,
    baseline: () => source.translation }
  const blocks = data.layout.map(({ at, ...header }) => {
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
      // Collect first: otherwise a translation, raw row and search reference
      // alternate between three frames and defeat the two-frame cache.
      const entries = []
      for (const [i, id] of (data.keys ?? []).entries()) {
        if (ids.has(id)) entries.push([i, pack.read(translations + i)])
      }
      return { blocks: entries.map(([i, row]) => translationAt(data, row, i, index => blocks[index].sourceText)) }
    },
  }
}

export function checkBlob(root, id, type) {
  const bytes = readFileSync(blobPath(root, id, type))
  if (hash(bytes) !== id) throw new Error('Damaged document resource')
  return bytes
}
