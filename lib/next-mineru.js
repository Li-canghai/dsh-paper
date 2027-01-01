import { lstat, mkdir, mkdtemp, opendir, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { downloadArchive, readMineruArchive } from './mineru.js'
import { imageNames } from './next-parse.js'
import { blobPath } from './next-pack.js'
import { MAX_RESULT_ARCHIVE_BYTES, requestedFilesFromZip } from './result-archive.js'
import { DEFAULT_SETTINGS } from './storage.js'
import { isRateLimitError, SubmissionLimiter, texForPdf } from './resolver.js'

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

async function directoryIdentity(dir) {
  const info = await lstat(dir)
  if (!info.isDirectory() || relative(dir, await realpath(dir))) throw new Error('Linked scratch directory')
  return { dev: info.dev, ino: info.ino }
}

// Windows may expose the same temporary directory through an 8.3 alias. Reject
// symlinks and junctions, but resolve benign aliases before creating children.
async function standaloneScratch(input) {
  const requested = resolve(typeof input.scratchRoot === 'string' && input.scratchRoot !== '' ? input.scratchRoot : tmpdir())
  await mkdir(requested, { recursive: true, mode: 0o700 })
  for (let p = requested; ; p = dirname(p)) {
    const info = await lstat(p)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Linked scratch directory')
    const parent = dirname(p)
    if (parent === p) break
  }
  const base = await realpath(requested)
  await directoryIdentity(base)
  return base
}

async function childDirectory(parent, prefix) {
  await mkdir(parent, { recursive: true, mode: 0o700 })
  await directoryIdentity(parent)
  const dir = await mkdtemp(join(parent, prefix))
  return { dir, identity: await directoryIdentity(dir) }
}

// Only direct regular files created in this call's fresh mkdtemp directory are removed.
// Unexpected directories, links or a replaced directory are left untouched.
async function removeOwnOutput(dir, identity) {
  let info
  try { info = await lstat(dir) } catch { return false }
  if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) return false
  try { if (relative(dir, await realpath(dir))) return false } catch { return false }
  let complete = true
  try {
    for await (const entry of await opendir(dir)) {
      const path = join(dir, entry.name)
      let child
      try { child = await lstat(path) } catch (error) { if (error?.code !== 'ENOENT') complete = false; continue }
      if (!child.isFile()) { complete = false; continue }
      try { await unlink(path) } catch { complete = false }
    }
  } catch { return false }
  if (!complete) return false
  try { await rmdir(dir) } catch { return false }
  return true
}

async function removeOwnStandalone(root, identity, source, sourceIdentity) {
  let info
  try { info = await lstat(root) } catch { return false }
  if (!info.isDirectory() || info.isSymbolicLink() || info.dev !== identity.dev || info.ino !== identity.ino) return false
  try { if (relative(root, await realpath(root))) return false } catch { return false }
  try {
    const current = await lstat(source)
    if (!current.isFile() || current.isSymbolicLink() || current.dev !== sourceIdentity.dev || current.ino !== sourceIdentity.ino) return false
    await unlink(source)
  } catch { return false }
  try { await rmdir(root); return true } catch { return false }
}

export function createNextMineru(root, { sdkParse, sdkConfig, submissionsPerMinute, fetch = globalThis.fetch, pageLines, documentLines }) {
  const limiter = new SubmissionLimiter(submissionsPerMinute)
  async function enhance(document, pdfPath, outputDir, signal, declared) {
    let work
    try {
      work = await childDirectory(outputDir, 'figures-')
      const result = await texForPdf({ pdfPath, declared, contentList: document.contentList, signal,
        figureDir: work.dir, fetchImpl: fetch, pageLines, documentLines })
      if (result?.state !== 'ready') return document
      const names = imageNames(document.markdown, result.list)
      const original = new Map((document.images ?? []).map(image => [image.name, image]))
      const images = []
      let total = 0
      for (const name of names) {
        if (original.has(name)) { images.push(original.get(name)); continue }
        if (!/^texfig-[a-f0-9]{12}\.png$/.test(name)) return document
        const bytes = await outputFile(work.dir, name, join(work.dir, name), signal)
        total += bytes.length
        if (!bytes.length || total > MAX_RESULT_ARCHIVE_BYTES) return document
        images.push({ name, bytes })
      }
      return { ...document, contentList: result.list, images }
    } catch {
      signal?.throwIfAborted()
      return document
    } finally {
      if (work) await removeOwnOutput(work.dir, work.identity)
    }
  }

  async function extract(pdfPath, outputDir, signal, config, { settings = DEFAULT_SETTINGS, arxivId, beforeSubmit }) {
    const { parseTimeoutMs: timeoutMs, parseLanguage: language, parseOcr: ocr } = settings
    signal?.throwIfAborted()
    try {
      // One submission only. A lost response does not prove the remote request was free.
      beforeSubmit?.()
      const result = await sdkParse({ pdfPath, outputDir, model: 'vlm',
        timeoutMs, language, ocr, signal }, { config })
      signal?.throwIfAborted()
      const document = await bundle(result, outputDir, signal, fetch)
      if (settings.texSourceEnabled !== true || !document.contentList?.length) return document
      const enhanced = await enhance(document, pdfPath, outputDir, signal, arxivId)
      signal?.throwIfAborted()
      return enhanced
    } catch (error) {
      if (isRateLimitError(error)) limiter.penalize()
      throw error
    }
  }
  async function parse(input = {}) {
    const { signal } = input
    if (input.pdf !== undefined) {
      // Standalone parses receive immutable in-memory bytes and never enter the library.
      if (!Buffer.isBuffer(input.pdf) || input.pdf.length === 0) throw new TypeError('Expected non-empty PDF buffer')
      await limiter.acquire(signal)
      const config = sdkConfig()
      if (config === null) throw new Error('MinerU not configured')
      signal?.throwIfAborted()
      const base = await standaloneScratch(input)
      const work = await childDirectory(base, 'dsh-paper-standalone-')
      const source = join(work.dir, 'source.pdf')
      let sourceIdentity, outputIdentity
      try {
        await writeFile(source, input.pdf, { flag: 'wx', mode: 0o600 })
        sourceIdentity = await lstat(source)
        const outputDir = join(work.dir, 'output')
        await mkdir(outputDir, { mode: 0o700 })
        outputIdentity = await directoryIdentity(outputDir)
        return await extract(source, outputDir, signal, config, input)
      } finally {
        if (outputIdentity) await removeOwnOutput(join(work.dir, 'output'), outputIdentity)
        if (sourceIdentity) await removeOwnStandalone(work.dir, work.identity, source, sourceIdentity)
      }
    }
    await limiter.acquire(signal)
    const config = sdkConfig()
    if (config === null) throw new Error('MinerU not configured')
    const scratch = join(root, 'sdk-output')
    await mkdir(scratch, { recursive: true, mode: 0o700 })
    if (!(await lstat(scratch)).isDirectory() || relative(scratch, await realpath(scratch))) throw new Error('Linked SDK directory')
    const outputDir = await mkdtemp(join(scratch, 'parse-'))
    const outputIdentity = await directoryIdentity(outputDir)
    try {
      return await extract(blobPath(root, input.id, 'pdf'), outputDir, signal, config, input)
    } finally {
      await removeOwnOutput(outputDir, outputIdentity)
    }
  }
  return Object.assign(parse, { submissionsPerMinute: limiter.rate })
}
