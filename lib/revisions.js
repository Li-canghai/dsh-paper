/**
 * The mtime+size fast path for Markdown and outline files.
 *
 * The injection decision walks every paper in `desired ∪ delivered` on every pre-step, and
 * the sidebar reads `/state` on a 2s rhythm; re-reading and re-hashing every whole Markdown
 * is then tens of megabytes of disk per turn for a hundred papers. Change detection here is
 * `stat`'s mtime plus size: when neither moved and the entry is still inside its trust
 * window, the previous outline and content hash are reused, and only a real change re-reads
 * the file and recomputes the hash.
 *
 * The trust window covers the one case mtime+size cannot see — an outside rewrite that
 * preserved both the original timestamp and the byte count (a restore, a tool that stamps
 * files). Such a change is picked up at the latest `REVISION_TRUST_MS` after it was cached.
 *
 * @module dsh-paper/revisions
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { headingTitle, splitBlocks, withDocumentTitle } from './blocks.js'
import { DEFAULT_OUTLINE_BUDGET_BYTES, OUTLINE_VERSION, buildOutline, outlineFileText, outlineInputRevision, parseOutlineFile } from './outline.js'
import { hydrateDocument, readDocumentManifest } from './portable.js'
import { replaceStateFile } from './storage.js'

/** Cached entries per file class; each paper keeps at most one outline, oldest evicted first. */
export const MAX_CACHED_FILES = 128
/** How long an mtime+size match is trusted before the file is read again. */
export const REVISION_TRUST_MS = 10 * 60 * 1000

function boundedCache(limit) {
  const entries = new Map()
  return {
    get: key => entries.get(key),
    set(key, value) {
      if (entries.size >= limit && !entries.has(key)) entries.delete(entries.keys().next().value)
      entries.set(key, value)
    },
    size: () => entries.size,
  }
}

/**
 * Build a paper-file reader with the mtime+size fast path.
 *
 * The read and stat implementations are injectable so a test can assert "unchanged means
 * nothing was read from disk"; production callers take the defaults.
 *
 * @param options - `{ readFileImpl, statImpl, nowImpl }`.
 * @returns `{ usableDocument, documentView, cachedFiles }`.
 */
export function createDocumentReader({
  readFileImpl = readFile,
  statImpl = stat,
  writeFileImpl = writeFile,
  replaceFileImpl = replaceStateFile,
  nowImpl = Date.now,
} = {}) {
  const markdowns = boundedCache(MAX_CACHED_FILES)
  const outlines = boundedCache(MAX_CACHED_FILES)
  const contents = boundedCache(MAX_CACHED_FILES)
  const pendingOutlines = new Map()

  /**
   * A cache entry is reused when its key matches, neither mtime nor size moved, and it is
   * still inside the trust window.
   *
   * The Markdown key carries the outline budget: a different budget must re-render the
   * outline rather than keep the truncation the old budget produced.
   *
   * @param cache - the cache for this file class.
   * @param path - the file to stat and, on a miss, read.
   * @param key - cache key (the path plus whatever else changes the read result).
   * @param read - builds the cache entry on a miss.
   * @returns the cache entry; a failed stat or read throws.
   */
  async function readCached(cache, path, key, read) {
    const info = await statImpl(path)
    if (!info.isFile()) throw new Error(`${path} 不是文件`)
    const now = nowImpl()
    const cached = cache.get(key)
    if (cached !== undefined
      && cached.mtimeMs === info.mtimeMs
      && cached.size === info.size
      && now - cached.readAt <= REVISION_TRUST_MS) return cached
    const value = { ...await read(info), mtimeMs: info.mtimeMs, size: info.size, readAt: now }
    cache.set(key, value)
    return value
  }

  /**
   * 读一篇论文的块列表，连同它的**指纹**一起交出去。
   *
   * 块列表是**可选**产物（旧批次、MinerU 降级都没有它），任何一步失败都按「这篇没有块列表」
   * 处理：注入退到纯标题目录，不报错、也不影响这篇论文本身的可用性。
   *
   * 指纹进 Markdown 的缓存键：目录由块序列渲染，块列表换了目录就得重渲 —— 而 Markdown 的
   * mtime 未必跟着动（手工换掉 content.json 是合法操作）。缺文件时指纹为空串，与"没有块列表"
   * 是同一种输入，同一个缓存项。
   */
  async function contentListOf(resolved) {
    const path = resolved.contentPath
    if (typeof path !== 'string' || path === '') return { blocks: undefined, fingerprint: '' }
    try {
      const cached = await readCached(contents, path, path, async () => {
        const parsed = JSON.parse(await readFileImpl(path, 'utf8'))
        return { blocks: Array.isArray(parsed) ? splitBlocks(parsed) : undefined }
      })
      let blocks = cached.blocks
      if ((blocks?.find(block => block.type === 'heading')?.sourceText?.length ?? 0) > 300) {
        const record = await readDocumentManifest(resolved, { validateArtifacts: false }) ?? resolved
        blocks = withDocumentTitle(blocks, record.title ?? record.metadata?.title)
      }
      return { blocks, fingerprint: `${cached.mtimeMs}:${cached.size}:${blocks?.find(block => block.displayTitle)?.displayTitle ?? ''}` }
    } catch { return { blocks: undefined, fingerprint: '' } }
  }

  /** Whether one paper may be injected: reads the Markdown for the outline and revision. */
  async function usableDocument(document, outlineBudgetBytes) {
    const resolved = hydrateDocument(document)
    try {
      const { blocks, fingerprint } = await contentListOf(resolved)
      const key = `${resolved.markdownPath}\u0000${outlineBudgetBytes}\u0000${fingerprint}`
      const cached = await readCached(markdowns, resolved.markdownPath, key,
        async () => {
          const markdown = await readFileImpl(resolved.markdownPath, 'utf8')
          if (markdown.trim() === '') throw new Error('Markdown 文件为空')
          const outline = buildOutline(markdown, outlineBudgetBytes, blocks)
          return {
            revision: createHash('sha256').update(markdown).digest('hex'),
            outlineText: outline.text,
            outlineTruncated: outline.truncated,
          }
        })
      return {
        ...resolved,
        outlineText: cached.outlineText,
        outlineTruncated: cached.outlineTruncated,
        markdownRevision: cached.revision,
      }
    } catch { return { ...document, unavailable: true } }
  }

  /** 记住一份读出来（或重建出来）的目录，并把当时的 mtime+size 一起记下。 */
  function rememberOutline(key, text, info) {
    const entry = { text, mtimeMs: info?.mtimeMs ?? 0, size: info?.size ?? 0, readAt: nowImpl() }
    outlines.set(key, entry)
    return entry
  }

  /**
   * 目录的**输入修订身份**：它是由哪一版 Markdown 与块列表渲染出来的。
   *
   * @param {{markdownPath?: string, contentPath?: string}} paths 论文的落点。
   * @returns {Promise<string>} 见 outline.js 的 outlineInputRevision；Markdown 不在时是空串。
   */
  async function revisionInputsOf(paths) {
    const markdownInfo = typeof paths?.markdownPath === 'string' && paths.markdownPath !== ''
      ? await statImpl(paths.markdownPath).catch(() => null)
      : null
    const contentInfo = typeof paths?.contentPath === 'string' && paths.contentPath !== ''
      ? await statImpl(paths.contentPath).catch(() => null)
      : null
    return { markdownInfo, contentInfo, revision: outlineInputRevision(markdownInfo, contentInfo) }
  }

  /**
   * 盘上这份目录是不是**当前输入**产出的。
   *
   * 两种判据，按产物有没有身份分：
   * - 头里有 `rev`（本版本写出的）→ 与当前输入身份**相等**才算数。这一条连「mtime 往回改」
   *   都能发现 —— 换回旧文件、从备份还原，时间戳变小但内容也变了；
   * - 头里没有 `rev`（迁移前的同版本文件、手工产物、夹具）→ 退回「目录不早于它的输入」：
   *   输入比目录新就重算。宁可多算一次，也不留一份对不上的目录。
   * - **身份算不出来**（Markdown 已不在）→ 认为盘上这份仍然有效：那是用户手里仅有的一份目录，
   *   删掉它比留一份可能过期的更糟。
   *
   * @param {{revision: string}} parsed 盘上目录的头。
   * @param {{markdownInfo: object|null, contentInfo: object|null, revision: string}} inputs 当前输入。
   * @param {{mtimeMs?: number}} info 目录文件本身的 stat。
   * @returns {boolean}
   */
  function outlineMatchesInputs(parsed, inputs, info) {
    if (inputs.revision === '') return true
    if (typeof parsed?.revision === 'string' && parsed.revision !== '') return parsed.revision === inputs.revision
    const newest = Math.max(inputs.markdownInfo?.mtimeMs ?? 0, inputs.contentInfo?.mtimeMs ?? 0)
    return (info?.mtimeMs ?? 0) >= newest
  }

  /** 按当前代码从 Markdown + 块列表重建目录，并回写文件（写不进去只意味着下次还要再算）。 */
  async function rebuildOutline(resolved, budget, revision) {
    const markdown = await readFileImpl(resolved.markdownPath, 'utf8')
    if (markdown.trim() === '') return { text: '', persisted: false }
    const { blocks } = await contentListOf(resolved)
    const fresh = buildOutline(markdown, budget, blocks)
    const temporary = resolved.outlinePath + '.' + randomUUID() + '.tmp'
    try {
      await writeFileImpl(temporary, outlineFileText(fresh, budget, revision), 'utf8')
      await replaceFileImpl(temporary, resolved.outlinePath)
      return { text: fresh.text, persisted: true }
    } catch { return { text: fresh.text, persisted: false } }
    finally { await rm(temporary, { force: true }).catch(() => {}) }
  }

  /**
   * 盘上的章节树，**版本或预算不符时按当前代码重建**。
   *
   * 🔴 章节树在解析时落盘，之后一直照着旧文件读 —— 只改 `buildOutline` 不会让任何一篇
   * 变样。所以文件头记着 OUTLINE_VERSION 与产出时的字节预算；不符就重建并覆盖，
   * 启动迁移覆盖全库；后续读取也核对版本和预算，失败后仍可重试。
   *
   * 文件**不存在**时不算过期信号：没有目录就是没有（读端降级成空串），不凭空造一份。
   */
  async function outlineOf(resolved, budget) {
    const content = await contentListOf(resolved)
    const key = `${resolved.outlinePath}\u0000${budget}\u0000${content.fingerprint}`
    const cached = outlines.get(key)
    let info
    try { info = await statImpl(resolved.outlinePath) } catch { return { text: resolved.outlineText ?? '' } }
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size
      && nowImpl() - cached.readAt <= REVISION_TRUST_MS) return cached
    const raw = await readFileImpl(resolved.outlinePath, 'utf8').catch(() => '')
    const parsed = parseOutlineFile(raw)
    const root = content.blocks?.find(block => block.type === 'heading')
    const rootPrefix = (root?.sourceText?.length ?? 0) > 300 ? '- ' + headingTitle(root) + ' [b:' + root.id + ' .. ' : undefined
    const inputs = await revisionInputsOf(resolved)
    if (parsed.version === OUTLINE_VERSION && parsed.budget === budget
      && (!rootPrefix || parsed.text.split('\n')[0].startsWith(rootPrefix))
      && outlineMatchesInputs(parsed, inputs, info)) {
      return rememberOutline(key, parsed.text, info)
    }
    const rebuilt = await rebuildOutline(resolved, budget, inputs.revision)
    if (!rebuilt.persisted) return rebuilt
    return rememberOutline(key, rebuilt.text, await statImpl(resolved.outlinePath).catch(() => null))
  }

  async function ensureOutline(document, budget = DEFAULT_OUTLINE_BUDGET_BYTES) {
    const resolved = hydrateDocument(document)
    const key = `${resolved.outlinePath}\0${budget}`
    if (pendingOutlines.has(key)) return pendingOutlines.get(key)
    const operation = outlineOf(resolved, budget)
    pendingOutlines.set(key, operation)
    try { return await operation } finally { pendingOutlines.delete(key) }
  }

  /** Reconcile the whole library once at activation; failures retain the previous complete file. */
  async function migrateOutlines(documents, budget = DEFAULT_OUTLINE_BUDGET_BYTES) {
    const report = { changed: 0, failures: [] }
    for (let start = 0; start < documents.length; start += 4) {
      await Promise.all(documents.slice(start, start + 4).map(async document => {
        try {
          const resolved = hydrateDocument(document)
          if (!resolved.outlinePath || !resolved.markdownPath) return
          const raw = await readFileImpl(resolved.outlinePath, 'utf8').catch(error => {
            if (error.code === 'ENOENT') return undefined
            throw error
          })
          if (raw === undefined) return
          const old = parseOutlineFile(raw)
          // 同版本也可能已经过期（输入的块列表换过），所以还要核对输入身份。
          const info = await statImpl(resolved.outlinePath).catch(() => null)
          if (old.version === OUTLINE_VERSION && old.budget === budget
            && outlineMatchesInputs(old, await revisionInputsOf(resolved), info)) return
          const result = await ensureOutline(resolved, budget)
          if (result.persisted === false) report.failures.push({ id: document.id, error: '目录无法保存，原文件已保留。' })
          else report.changed++
        } catch (error) { report.failures.push({ id: document.id, error: String(error.message ?? error) }) }
      }))
    }
    return report
  }

  /** The `/state` view: the body is only stat-ed, and the outline text comes from cache. */
  async function documentView(document, outlineBudgetBytes = DEFAULT_OUTLINE_BUDGET_BYTES) {
    try {
      const resolved = hydrateDocument(document)
      const info = await statImpl(resolved.markdownPath)
      const outline = await ensureOutline(resolved, outlineBudgetBytes)
      return { ...resolved, outlineText: outline.text.trimEnd(), available: info.isFile() && info.size > 0 }
    } catch { return { ...document, available: false } }
  }

  return {
    usableDocument,
    documentView,
    ensureOutline,
    migrateOutlines,
    cachedFiles: () => markdowns.size() + outlines.size() + contents.size(),
  }
}

/** 论文落点上的目录输入身份（工具侧重建目录时用；口径与 {@link createDocumentReader} 内部一致）。 */
export async function outlineRevisionAt(paths, { statImpl = stat } = {}) {
  const markdownInfo = typeof paths?.markdownPath === 'string' && paths.markdownPath !== ''
    ? await statImpl(paths.markdownPath).catch(() => null)
    : null
  const contentInfo = typeof paths?.contentPath === 'string' && paths.contentPath !== ''
    ? await statImpl(paths.contentPath).catch(() => null)
    : null
  return outlineInputRevision(markdownInfo, contentInfo)
}

/**
 * 给盘上目录补上**输入修订身份**（发布之后用）。
 *
 * 发布是一次事务按 markdown → outline → content 的顺序提交的（见 portable.writeAnalysisBundle）：
 * 目录写出时后两者的最终 mtime 还不存在，而身份正是从这些 mtime 算的。所以在整批提交完成、
 * manifest 也写完之后再补一次头（只改第一行）。
 *
 * 🔴 只在**这次发布确实写/重算了目录**时调用。目录是旧输入产出的、只是块列表换了，补一个
 * 新身份等于给过期目录盖章 —— 那正是 F38 要消灭的东西，所以调用方要为「写了目录」负责。
 * 写不进去不算失败：下次读取发现身份不符会重建一次，结果一样，只是多算一遍。
 *
 * @param {{markdownPath?: string, outlinePath?: string, contentPath?: string}} resolved 论文落点。
 * @returns {Promise<boolean>} 是否真的改写了文件。
 */
export async function stampOutlineRevision(resolved, { statImpl = stat, writeFileImpl = writeFile, replaceFileImpl, shouldCommit } = {}) {
  const outlinePath = typeof resolved?.outlinePath === 'string' ? resolved.outlinePath : ''
  if (outlinePath === '') return false
  const revision = await outlineRevisionAt(resolved, { statImpl })
  if (revision === '') return false
  const raw = await readFile(outlinePath, 'utf8').catch(() => '')
  if (raw === '') return false
  const parsed = parseOutlineFile(raw)
  if (parsed.version !== OUTLINE_VERSION || parsed.revision === revision) return false
  if (shouldCommit && !shouldCommit()) return false
  const temporary = outlinePath + '.' + randomUUID() + '.tmp'
  try {
    if (shouldCommit && !shouldCommit()) return false
    await writeFileImpl(temporary, outlineFileText({ text: parsed.text }, parsed.budget, revision), 'utf8')
    if (shouldCommit && !shouldCommit()) return false
    if (replaceFileImpl) await replaceFileImpl(temporary, outlinePath)
    else await replaceStateFile(temporary, outlinePath, undefined, [], { shouldCommit })
    return true
  } catch { return false } finally { await rm(temporary, { force: true }).catch(() => {}) }
}
