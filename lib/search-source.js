import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createBlockReader } from './block-cache.js'
import { repairAssetMarkers } from './blocks.js'

const readBlocks = createBlockReader()

/** Include the repair rule and block-list bytes without parsing every unchanged paper on each query. */
export async function searchContentFingerprint(document) {
  if (typeof document.contentPath !== 'string' || document.contentPath === '') return ''
  try {
    return createHash('sha256').update('asset-markers:v1\0').update(await readFile(document.contentPath)).digest('hex')
  } catch { return 'asset-markers:v1:unavailable' }
}

/** Legacy asset markers are derived in memory; stored Markdown and user anchors remain untouched. */
export async function readSearchMarkdown(document, source) {
  const markdown = source ?? (typeof document.markdown === 'string' ? document.markdown : await readFile(document.markdownPath, 'utf8'))
  if (!/^<!-- b:[\w.-]+ -->\r?$/m.test(markdown)) return markdown
  if (typeof document.contentPath !== 'string' || document.contentPath === '') return markdown
  const { blocks } = await readBlocks(document.contentPath)
  return repairAssetMarkers(markdown, blocks)
}
