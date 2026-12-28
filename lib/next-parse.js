import { isDeepStrictEqual } from 'node:util'
import { markBlocks, splitBlocks } from './blocks.js'
import { rewriteMarkdownBody } from './blocks-markdown.js'
import { localMarkdownImagePaths } from './markdown-assets.js'
import { buildOutline, DEFAULT_OUTLINE_BUDGET_BYTES, outlineFileText } from './outline.js'

export const imageKey = name => name.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')

export function imageNames(markdown, content) {
  const names = new Set(localMarkdownImagePaths(markdown).map(imageKey))
  for (const row of content) if (row?.img_path) names.add(imageKey(row.img_path))
  return [...names]
}

export function requireImages(markdown, content, names) {
  for (const key of imageNames(markdown, content)) {
    if (!names.has(key)) throw new Error(`missing or unsafe image: ${key}`)
  }
}

// IDs are addresses, not evidence of identity. Unlike fuzzy Markdown alignment,
// we have both structured sources, including table bodies and image digests.
function identities(blocks, assets) {
  const images = new Map(assets.map(a => [a.name, a.id]))
  const unique = new Map()
  const keys = blocks.map(block => {
    const { id, bbox, displayTitle, ...body } = block
    const image = block.imagePath && images.get(imageKey(block.imagePath))
    const key = JSON.stringify([body, image])
    unique.set(key, unique.has(key) || !(block.sourceText.trim() || block.html || image) ||
      (block.imagePath && !image) ? null : id)
    return key
  })
  return { unique, keys }
}

function align(blocks, assets, previous, content) {
  // An unchanged source sequence is unambiguous even if paragraphs repeat.
  if (isDeepStrictEqual(previous.content, content) && isDeepStrictEqual(previous.assets, assets)) {
    for (const [i, block] of blocks.entries()) block.id = previous.blocks[i].id
    return { sameContent: true, highWater: previous.highWater ?? [], kept: blocks.length, retired: 0 }
  }
  const old = identities(previous.blocks, previous.assets)
  const next = identities(blocks, assets)
  // A retired address must stay retired even after an intervening parse has
  // dropped the whole page. Reserve imported orphans as well as live IDs.
  const high = new Map(previous.highWater ?? [])
  function reserve(id) {
    const match = /^(p\d+-[a-z])(\d+)$/.exec(id)
    if (!match) return
    const n = Number(match[2])
    if (!Number.isSafeInteger(n)) throw new Error('Invalid block ordinal')
    high.set(match[1], Math.max(n, high.get(match[1]) ?? 0))
  }
  for (const b of previous.blocks) reserve(b.id)
  for (const b of previous.translation.blocks ?? []) reserve(b?.id)
  for (const id of previous.editedIds) reserve(id)
  for (const note of [...previous.marks, ...previous.threads]) reserve(note?.blockId)
  let kept = 0
  for (const [i, block] of blocks.entries()) {
    const key = next.keys[i]
    const same = old.unique.get(key)
    if (same && next.unique.get(key)) {
      block.id = same
      kept++
    } else {
      const prefix = block.id.replace(/\d+$/, '')
      const n = (high.get(prefix) ?? 0) + 1
      if (!Number.isSafeInteger(n)) throw new Error('Block ordinal exhausted')
      high.set(prefix, n)
      block.id = prefix + n
    }
  }
  return { highWater: [...high], kept, retired: previous.blocks.length - kept }
}

// The provider returns a complete in-memory parse, never a path or a partial patch.
export function parsedBundle(result, previous, assets, budget = DEFAULT_OUTLINE_BUDGET_BYTES) {
  const { contentList: content, markdown } = result
  if (!Array.isArray(content) || typeof markdown !== 'string' || !markdown.trim()) throw new Error('Incomplete parse')
  if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error('Invalid outline budget')
  const blocks = splitBlocks(content)
  if (!blocks.length) throw new Error('Missing parsed blocks')
  requireImages(markdown, content, new Set(assets.map(a => a.name)))
  const identity = previous ? align(blocks, assets, previous, content) : { kept: 0, retired: 0 }
  const marked = markBlocks(markdown, blocks)
  const rewritten = rewriteMarkdownBody(marked.markdown, blocks)
  const outline = outlineFileText(buildOutline(markdown, budget, blocks), budget)
  return { ...identity, blocks, content, markdown: rewritten.markdown, outline, unmatched: marked.unmatched }
}
