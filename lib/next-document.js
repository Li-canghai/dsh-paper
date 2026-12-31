import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { blockKindOf, headingEntries, markedSegments, repairAssetMarkers, splitBlocks } from './blocks.js'
import { blockOwners } from './reading-order.js'
import { blobPath, openPack, publishBlob, stagePdf, writePack } from './next-pack.js'
import { optimizeImage } from './next-image.js'
import { parsedBundle } from './next-parse.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Only elide exact duplicates. The original source may contain extra whitespace,
// OCR repairs or Markdown markup; never derive it by normalizing the search view.
function segmentMarkdown(segments) {
  return segments.map(row => `<!-- b:${row.blockId} -->\n${row.text}`).join('\n\n')
}

function storeMarkdown(segments, markdown, allowGaps) {
  const crlf = markdown.includes('\r\n')
  const end = crlf ? '\r\n' : '\n'
  const base = segmentMarkdown(segments)
  const body = crlf ? base.replaceAll('\n', end) : base
  if (body === markdown) return { crlf, trailing: false }
  if (body + end === markdown) return { crlf, trailing: true }
  // A preamble, marker indentation or one extra blank line should not duplicate
  // the paper. Keep the exact gaps between successive matches, never their offsets.
  // Stop at the first miss: repaired or mixed line endings can need the literal tail.
  if (allowGaps && segments.length && markdown.length >= 4096) {
    const gaps = []
    let cursor = 0, saved = 0
    for (const row of segments) {
      const text = crlf ? row.text.replaceAll('\n', end) : row.text
      const at = markdown.indexOf(text, cursor)
      if (at < 0 || !text.length) return markdown
      gaps.push(markdown.slice(cursor, at))
      cursor = at + text.length
      saved += text.length
    }
    gaps.push(markdown.slice(cursor))
    if (saved > markdown.length / 2 && saved > 16 * gaps.length) return { crlf, gaps }
  }
  return markdown
}

function markdownOf(pack, count, segments) {
  const stored = pack.read(pack.length - 1)
  if (typeof stored === 'string') return stored
  const rows = segments ?? Array.from({ length: count }, (_, i) => pack.read(i))
  if (stored?.gaps !== undefined) {
    const { gaps, crlf } = stored
    if (typeof crlf !== 'boolean' || !Array.isArray(gaps) || gaps.length !== count + 1 ||
        gaps.some(gap => typeof gap !== 'string')) throw new Error('Invalid stored Markdown gaps')
    return rows.map(({ text }, i) => gaps[i] + (crlf ? text.replaceAll('\n', '\r\n') : text)).join('') + gaps[count]
  }
  if (typeof stored?.crlf !== 'boolean' || typeof stored.trailing !== 'boolean') throw new Error('Invalid stored Markdown')
  const body = segmentMarkdown(rows)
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

function contentAt(pack, first, index, segments) {
  const [item, ref, span] = pack.read(first + index)
  if (ref !== undefined) {
    if (!Number.isInteger(ref) || ref < 0 || ref >= first - 1) throw new Error('Invalid source text reference')
    const text = (segments ? segments[ref] : pack.read(ref)).text
    item.text = span === undefined ? text : expandRun(text, span)
  }
  return item
}

function translationAt(data, stored, i, sourceText) {
  const [row, index, span] = data.layoutVersion === 2 ? stored : [stored]
  if ((row?.id ?? null) !== (data.keys?.[i] ?? data.translationIds?.[i])) throw new Error('Reader translation mismatch')
  if (index !== undefined) {
    const header = data.layout[index]
    if (!Number.isInteger(index) || header?.type !== 'para' || header.id !== row.id) {
      throw new Error('Invalid translation reference')
    }
    row.zh = expandRun(sourceText(index), span)
  }
  return row
}

// Only the offline importer can hand in a staged file descriptor. Plain objects
// from API requests must never be interpreted as file paths.
const pdfFiles = new WeakMap()
export function importedPdf(path, length) {
  const token = Object.freeze({ length })
  pdfFiles.set(token, path)
  return token
}

// Display names are not object keys.
export function prepareDocument(root, input, pending, version = 3) {
  const { pdf, content = [], markdown = '', outline = '', translation = {}, images = [] } = input
  const path = pdfFiles.get(pdf)
  if ((!path && !Buffer.isBuffer(pdf)) || !pdf.length) throw new Error('Missing PDF bytes')
  if (!Array.isArray(content) || typeof markdown !== 'string' || typeof outline !== 'string' ||
      !Array.isArray(translation.blocks ?? []) || !Array.isArray(images)) throw new TypeError('Invalid document')
  const id = path ? stagePdf(root, path, input.id) : publishBlob(root, pdf, 'pdf', pending, input.id)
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

export function prepareParse(root, id, result, previous, budget, version = 4) {
  if (!Array.isArray(result?.images ?? [])) throw new Error('Invalid parse images')
  const assets = publishImages(root, result.images ?? [])
  const parsed = parsedBundle(result, previous, assets, budget)
  // Alignment already compared raw content and assets and preserved every ID.
  // Reuse only when the exact Markdown and outline are also unchanged.
  const reuse = version >= 7 && previous?.ref?.count && parsed.sameContent &&
    parsed.markdown === previous.markdown && parsed.outline === previous.outline
  const ref = reuse ? previous.ref : packSource(root, id, { ...parsed, assets, translation: previous?.translation ?? {} }, undefined, version)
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
  // Let flat v7 rows share a Zstd frame only while they fit the encoder’s 64 KiB
  // UTF-8 budget. Markdown character count cannot predict the serialized tail size.
  let rows = [...segments, source], splitAt = version >= 7 ? undefined : count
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
    const original = storeMarkdown(segments, markdown, version >= 7)
    rows = [...segments, directory, ...raw, ...rowsOfTranslation, original]
    splitAt = new Set([count, count + 1, count + 1 + content.length, rows.length - 1])
    if (version >= 7 && layout.length >= 256) segmentDirectory(rows, splitAt, directory, layout, headings)
  }
  const pack = writePack(root, rows, { pending, splitAt, frameBytes: splitAt instanceof Set ? 32 * 1024 : undefined })
  return { id, pack: pack.id, count }
}

// Keep the search prefix and raw offsets stable. The last row is still Markdown.
const SECTION = 128
function segmentDirectory(rows, splitAt, directory, layout, headings) {
  const { keys, layout: compact } = directory
  const translations = new Map()
  keys?.forEach((id, i) => {
    if (!translations.has(id)) translations.set(id, [])
    translations.get(id).push(i)
  })
  const original = rows.pop()
  const base = rows.length
  const starts = {}, special = [], pages = new Map()
  let lastPage = 0
  layout.forEach(({ id, page, type }, i) => {
    if (type === 'math' || type === 'references') special.push(i)
    if (!Number.isSafeInteger(page) || page < 1) return
    starts[page] ??= id
    lastPage = Math.max(lastPage, page)
    if (!pages.has(page)) pages.set(page, [])
    pages.get(page).push(i)
  })
  Object.assign(directory, { layoutVersion: 3, size: layout.length, base, layout: undefined, keys: undefined,
    firstHeading: layout.findIndex(h => h.type === 'heading'), special })
  for (let i = 0; i < layout.length; i += SECTION) {
    splitAt.add(rows.length)
    rows.push(compact.slice(i, i + SECTION).map((row, j) => [row, translations.get(layout[i+j].id)]))
  }
  splitAt.add(rows.length)
  rows.push({ ids: layout.map(h => h.id), starts, lastPage, pages: [...pages], headings: [...headings.keys()] })
  splitAt.add(rows.length)
  rows.push(original)
}

function segment(pack, data, start) {
  const rows = pack.read(data.base + start / SECTION)
  if (rows.length !== Math.min(SECTION, data.size - start)) throw new Error('Invalid reader segment')
  return rows
}

function checkSegments(pack, count, data) {
  if (!Number.isSafeInteger(data.size) || data.size < 0 || data.size > data.raw || !Number.isSafeInteger(data.base) ||
      data.base < count + 1 + data.raw) {
    throw new Error('Document directory mismatch')
  }
  const tailRows = pack.length - data.base - Math.ceil(data.size / SECTION)
  if (tailRows !== 2 && tailRows !== 3) throw new Error('Document directory mismatch')
  data.tailRows = tailRows
  data.translationCount = data.base - (count + 1 + data.raw)
}

function directoryOf(pack, count, keepSegments = false) {
  const data = pack.read(count)
  let extra = 0
  if (data.layoutVersion === 3) {
    checkSegments(pack, count, data)
    if (keepSegments) return { data }
    const navigation = pack.read(pack.length - data.tailRows)
    if (navigation.ids?.length !== data.size) throw new Error('Document navigation mismatch')
    if (data.tailRows === 2) data.translationIds = []
    if (data.tailRows === 3) data.keys = pack.read(pack.length - 2)
    data.layout = []
    for (let start = 0; start < data.size; start += SECTION) {
      for (const [row, positions] of segment(pack, data, start)) {
        const i = data.layout.length, header = expandHeader(row, i)
        if (navigation.ids[i] !== header.id || (positions ?? []).some(pos => {
          if (!Number.isInteger(pos) || pos < 0) return true
          if (data.keys && data.keys[pos] !== header.id) return true
          if (!data.keys && data.translationIds[pos] !== undefined && data.translationIds[pos] !== header.id) return true
          if (!data.keys) data.translationIds[pos] = header.id
          return false
        })) {
          throw new Error('Document navigation mismatch')
        }
        data.layout.push(header)
      }
    }
    data.layoutVersion = 2
    extra = Math.ceil(data.size / SECTION) + data.tailRows - 1
  }
  if (pack.length === count + 1 && data.layoutVersion === undefined) return { source: data }
  if (![1, 2].includes(data.layoutVersion) || !Array.isArray(data.layout) || !Number.isSafeInteger(data.raw) || data.raw < 0 ||
      !(data.keys === undefined || data.keys === null || Array.isArray(data.keys)) ||
      pack.length !== count + 2 + extra + data.raw + (data.keys?.length ?? data.translationCount ?? 0)) {
    throw new Error('Document directory mismatch')
  }
  if (data.layoutVersion === 2) data.layout = data.layout.map(expandHeader)
  if (data.translationCount !== undefined && (data.translationCount < 0 || data.translationCount !== data.base - (count + 1 + data.raw))) {
    throw new Error('Document translation index mismatch')
  }
  if (data.translationIds && data.translationIds.length !== data.translationCount) {
    throw new Error('Document translation index mismatch')
  }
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
    const { source, data } = directoryOf(pack, ref.count, true)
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
    const { source, data } = directoryOf(pack, ref.count, true)
    return (source ?? data).assets
  } finally { pack.close() }
}

export function readSource(root, ref, verify = false) {
  const pack = openPack(root, ref.pack)
  try {
    const { source, data, first, translations } = directoryOf(pack, ref.count)
    if (source) {
      if (verify) for (let i = 0; i < ref.count; i++) pack.read(i)
      return source
    }
    // The full view needs both the raw rows and Markdown. Resolve their shared
    // strings in one pass, dropping section metadata. Windows never take this path.
    const segments = Array.from({ length: ref.count }, (_, i) => {
      const { blockId, text } = pack.read(i)
      return { blockId, text }
    })
    const content = Array.from({ length: data.raw }, (_, i) => contentAt(pack, first, i, segments))
    const translationCount = data.keys?.length ?? data.translationCount ?? 0
    const translation = data.keys === null ? data.translation
      : { ...data.translation, blocks: Array.from({ length: translationCount }, (_, i) =>
          translationAt(data, pack.read(translations + i), i, index => content[data.layout[index].at].text)) }
    const result = { content, markdown: markdownOf(pack, ref.count, segments), outline: data.outline, translation, assets: data.assets }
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

// A live snapshot pins its directory. Across requests keep only a bounded weak
// reference so idle navigation maps need no timer or explicit reader teardown.
const navigation = new Map()
let weight = 0
function navigationOf(pack, data) {
  const key = pack.cacheKey
  const cached = key && navigation.get(key)
  if (cached) {
    const index = cached.ref.deref()
    if (index) return index
    navigation.delete(key)
    weight -= cached.cost
  }
  const index = pack.read(pack.length - (data.tailRows ?? 3))
  if (!Array.isArray(index.ids) || index.ids.length !== data.size || !Array.isArray(index.pages)) {
    throw new Error('Document navigation mismatch')
  }
  const cost = data.size + 1
  if (key && cost <= 32768) {
    while (weight + cost > 32768 || navigation.size >= 16) {
      const oldest = navigation.keys().next().value
      weight -= navigation.get(oldest).cost
      navigation.delete(oldest)
    }
    navigation.set(key, { ref: new WeakRef(index), cost })
    weight += cost
  }
  return index
}

function segmentedReader(pack, count, data) {
  if (data.tailRows === 3) data.keys = pack.read(pack.length - 2)
  else data.translationIds = []
  const sections = new Map(), loaded = new Map(), locations = new Map()
  // Page starts and headings need neither lookup. Upgrade each array in place
  // on first use, even when the directory exceeds the shared cache budget.
  let directory
  const nav = () => directory ??= navigationOf(pack, data)
  function indexOf(id) {
    const index = nav()
    if (index.ids) {
      const positions = new Map()
      for (let i = 0; i < index.ids.length; i++) positions.set(index.ids[i], i)
      index.positions = positions
      index.ids = undefined
    }
    return index.positions.get(id) ?? -1
  }
  function pageIndex() {
    const index = nav()
    if (!(index.pages instanceof Map)) index.pages = new Map(index.pages)
    return index.pages
  }
  function at(i) {
    if (loaded.has(i)) return loaded.get(i)
    if (!Number.isInteger(i) || i < 0 || i >= data.size) throw new Error('Invalid reader index')
    const start = i - i % SECTION
    if (!sections.has(start)) sections.set(start, segment(pack, data, start))
    const [row, positions] = sections.get(start)[i-start]
    const header = expandHeader(row, i)
    if (!Number.isInteger(header.at) || header.at < i || header.at >= data.raw) throw new Error('Invalid reader offset')
    const block = readerBlock(pack, count + 1, header)
    for (const pos of positions ?? []) {
      if (!data.keys) {
        if (data.translationIds[pos] !== undefined && data.translationIds[pos] !== block.id) throw new Error('Document navigation mismatch')
        data.translationIds[pos] = block.id
      }
    }
    loaded.set(i, block)
    locations.set(block.id, (positions ?? []).map(pos => [pos, i]))
    return block
  }
  return { length: data.size, firstHeading: data.firstHeading, outline: data.outline,
    get markdown() { return markdownOf(pack, count) },
    get blocks() { return Array.from({ length: data.size }, (_, i) => at(i)) },
    slice: (start, end) => Array.from({ length: Math.min(data.size, end) - start }, (_, i) => at(start + i)),
    indexOf,
    specials: () => data.special.map(at),
    byPage: page => (pageIndex().get(page) ?? []).map(at),
    pageRange(from, to) {
      const indexes = []
      for (const [page, rows] of pageIndex()) if (page >= from && page <= to) indexes.push(...rows)
      return indexes.sort((a,b) => a-b).map(at)
    },
    pages() { const { starts, lastPage } = nav(); return { starts: { ...starts }, lastPage } },
    headings: () => nav().headings.map(at),
    baseline(ids) {
      const entries = []
      for (const id of ids) {
        if (!locations.has(id)) {
          const i = indexOf(id)
          if (i >= 0) at(i)
        }
        for (const entry of locations.get(id) ?? []) entries.push(entry)
      }
      entries.sort(([a], [b]) => a-b)
      const first = count + 1 + data.raw
      // Read translations together before resolving spans against the other two frames.
      const stored = entries.map(([pos, i]) => {
        if (!Number.isInteger(pos) || pos < 0 || first + pos >= data.base) throw new Error('Invalid translation offset')
        return [pack.read(first + pos), i]
      })
      return { blocks: stored.map(([[row, ref, span], i]) => {
        const block = at(i)
        if (row.id !== block.id || (ref !== undefined && (ref !== i || block.type !== 'para'))) throw new Error('Invalid translation reference')
        if (ref !== undefined) row.zh = expandRun(block.sourceText, span)
        return row
      }) }
    },
  }
}

function readerBlock(pack, first, { at, ...header }) {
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
}

// A lens is valid only inside the synchronous store snapshot. Keep the existing
// geometry and section logic; materialize source fields only for blocks it visits.
export function readerSource(pack, count) {
  const { source, data, first, translations } = directoryOf(pack, count, true)
  if (data?.layoutVersion === 3) return segmentedReader(pack, count, data)
  if (source) return { blocks: splitBlocks(source.content), outline: source.outline, markdown: source.markdown,
    baseline: () => source.translation }
  // Validate every header above, but only allocate lazy field accessors for visited blocks.
  // The translation and window paths must share the same source load within this snapshot.
  const { layout } = data
  const loaded = []
  const at = i => loaded[i] ??= readerBlock(pack, first, layout[i])
  return { length: layout.length, layout, firstHeading: layout.findIndex(h => h.type === 'heading'),
    get blocks() { return layout.map((_, i) => at(i)) },
    slice: (start, end) => Array.from({ length: Math.min(layout.length, end) - start }, (_, i) => at(start + i)),
    outline: data.outline, get markdown() { return markdownOf(pack, count) },
    baseline(ids) {
      // Collect first: otherwise a translation, raw row and search reference
      // alternate between three frames and defeat the two-frame cache.
      const entries = []
      for (const [i, id] of (data.keys ?? []).entries()) {
        if (ids.has(id)) entries.push([i, pack.read(translations + i)])
      }
      return { blocks: entries.map(([i, row]) => translationAt(data, row, i, index => at(index).sourceText)) }
    },
  }
}

export function checkBlob(root, id, type) {
  const bytes = readFileSync(blobPath(root, id, type))
  if (hash(bytes) !== id) throw new Error('Damaged document resource')
  return bytes
}
