import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { headingEntries, markedSegments, repairAssetMarkers, splitBlocks } from './blocks.js'
import { blockOwners } from './reading-order.js'
import { blobPath, openPack, publishBlob, writePack } from './next-pack.js'
import { optimizeImage } from './next-image.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Input bytes never depend on an external path. Display names are not object keys.
export function prepareDocument(root, input, pending) {
  const { pdf, content = [], markdown = '', outline = '', translation = {}, images = [] } = input
  if (!Buffer.isBuffer(pdf) || !pdf.length) throw new Error('Missing PDF bytes')
  const id = hash(pdf)
  if (input.id !== undefined && input.id !== id) throw new Error('PDF identity mismatch')
  if (!Array.isArray(content) || typeof markdown !== 'string' || typeof outline !== 'string' ||
      !Array.isArray(translation.blocks ?? []) || !Array.isArray(images)) throw new TypeError('Invalid document')
  publishBlob(root, pdf, 'pdf', pending)
  const names = new Set()
  const assets = images.map(({ name, bytes }) => {
    if (!name || typeof name !== 'string' || names.has(name) || /[:\\\x00]/.test(name) ||
        name.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid image reference')
    names.add(name)
    const image = optimizeImage(bytes)
    return { name, format: image.format, id: publishBlob(root, image.bytes, image.format, pending?.length < 24 ? pending : undefined) }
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
  // Original parsing payload and baseline translation remain immutable, edits are sparse DB rows.
  const pack = writePack(root, [...segments, { content, markdown, outline, translation, assets }], { pending, splitAt: count })
  return { id, pack: pack.id, count }
}

export function readSource(root, ref) {
  const pack = openPack(root, ref.pack)
  try {
    if (pack.length !== ref.count + 1) throw new Error('Document directory mismatch')
    return pack.read(ref.count)
  } finally { pack.close() }
}

export function checkBlob(root, id, type) {
  const bytes = readFileSync(blobPath(root, id, type))
  if (hash(bytes) !== id) throw new Error('Damaged document resource')
  return bytes
}
