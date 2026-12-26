import { lstat, mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { downloadArchive, readMineruArchive } from './mineru.js'
import { imageNames } from './next-parse.js'
import { blobPath } from './next-pack.js'
import { MAX_RESULT_ARCHIVE_BYTES, requestedFilesFromZip } from './result-archive.js'
import { DEFAULT_SETTINGS } from './storage.js'
import { isRateLimitError, SubmissionLimiter } from './resolver.js'

// Only the SDK helper's fixed files inside a fresh per-call directory are inputs.
// In particular, never interpret img_path or an archive entry as a host path.
async function outputFile(dir, name, reported, signal) {
  const file = join(dir, name)
  if (typeof reported !== 'string' || relative(file, reported) || relative(file, await realpath(file))) {
    throw new Error('Unexpected SDK output location')
  }
  const info = await lstat(file)
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_RESULT_ARCHIVE_BYTES) throw new Error('Invalid SDK output')
  return readFile(file, { signal })
}

async function bundle(receipt, dir, signal, fetch) {
  if (receipt?.status !== 'success') throw new Error('Missing SDK result')
  let archive, document
  if (receipt.archive_path !== undefined) {
    archive = await outputFile(dir, 'result.zip', receipt.archive_path, signal)
    document = readMineruArchive(archive)
  } else {
    const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const markdown = decode(await outputFile(dir, 'full.md', receipt.extract_path, signal))
    const rows = await outputFile(dir, 'content_list.json', receipt.content_list_path, signal)
    document = { markdown, contentList: JSON.parse(decode(rows)) }
  }
  const names = imageNames(document.markdown, document.contentList)
  if (!names.length) return document
  archive ??= await downloadArchive(receipt.zip_url, fetch, signal)
  const files = requestedFilesFromZip(archive, names)
  if (files.size !== names.length) throw new Error('Incomplete SDK images')
  return { ...document, images: names.map(name => ({ name, bytes: files.get(name) })) }
}

export function createNextMineru(root, { sdkParse, sdkConfig, submissionsPerMinute, fetch = globalThis.fetch }) {
  const limiter = new SubmissionLimiter(submissionsPerMinute)
  return async ({ id, signal }) => {
    await limiter.acquire(signal)
    const config = sdkConfig()
    if (config === null) throw new Error('MinerU not configured')
    const scratch = join(root, 'sdk-output')
    await mkdir(scratch, { recursive: true, mode: 0o700 })
    if (!(await lstat(scratch)).isDirectory() || relative(scratch, await realpath(scratch))) throw new Error('Linked SDK directory')
    const outputDir = await mkdtemp(join(scratch, 'parse-'))
    const { parseTimeoutMs: timeoutMs, parseLanguage: language, parseOcr: ocr } = DEFAULT_SETTINGS
    signal.throwIfAborted()
    try {
      // One submission only. A lost response does not prove the remote request was free.
      const result = await sdkParse({ pdfPath: blobPath(root, id, 'pdf'), outputDir, model: 'vlm',
        timeoutMs, language, ocr, signal }, { config })
      signal.throwIfAborted()
      return await bundle(result, outputDir, signal, fetch)
    } catch (error) {
      if (isRateLimitError(error)) limiter.penalize()
      throw error
    }
  }
}
