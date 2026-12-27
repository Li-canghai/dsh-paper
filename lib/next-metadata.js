// Catalog-only metadata, folder binding and source-location edits for storage-next.
// User folders are read-only inputs here. Every persistent change goes through
// one store.updateCatalog call with the versions observed for each affected row.
import { realpath, stat as statDirectory } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { METADATA_FACT_FIELDS, effectiveBibliography, metadataSourcesOf } from './bibliography.js'
import { inspectPdf as inspectPdfFile } from './documents.js'
import { createMetadataResolver } from './metadata-enrichment.js'
import { scanPdfFolder } from './pdf-scan.js'

export const METADATA_ACTIONS = Object.freeze(['metadata', 'bind', 'rebind', 'unbind'])

const SPECIAL_FIELDS = new Set(['title', 'authors', 'year'])
const text = value => typeof value === 'string' ? value.trim() : ''
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const messageOf = error => String(error?.message ?? error).slice(0, 500)

function timestamp(options) {
  const value = typeof options.now === 'function' ? options.now() : new Date()
  return value instanceof Date ? value.toISOString() : String(value)
}

/** Same field contract as Paper_library metadata (empty values clear, [] clears authors). */
function validateFields(fields) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length === 0) {
    throw new Error('fields 必须包含要修改的书目字段。')
  }
  for (const [key, value] of Object.entries(fields)) {
    if (!METADATA_FACT_FIELDS.includes(key)) throw new Error('不支持的元数据字段：' + key)
    if (key === 'authors') {
      if (!Array.isArray(value) || value.length > 500
          || value.some(author => typeof author !== 'string' || author.trim() === '' || author.length > 1000)) {
        throw new Error('authors 必须是非空作者名的数组（最多 500 位）。')
      }
    } else if (typeof value !== 'string' || value.length > 65536) {
      throw new Error(key + ' 必须是字符串且不超过 65536 字符。')
    }
  }
  return fields
}

function keptOf(row) {
  return plainObject(row?.keptMetadata) ? { ...row.keptMetadata } : {}
}

function metadataOf(row) {
  const metadata = {
    clearedMetadata: Array.isArray(row.clearedMetadata) ? [...row.clearedMetadata] : [],
    bibliography: effectiveBibliography(row),
    metadataSources: metadataSourcesOf(row.metadataSources),
  }
  if (typeof row.title === 'string') metadata.title = row.title
  if (Array.isArray(row.authors)) metadata.authors = [...row.authors]
  if (typeof row.year === 'string') metadata.year = row.year
  if (row.etal === true) metadata.etal = true
  return metadata
}

function manualChanges(row, fields, checkedAt) {
  validateFields(fields)
  const bibliography = effectiveBibliography(row)
  const cleared = new Set(Array.isArray(row.clearedMetadata) ? row.clearedMetadata : [])
  const kept = keptOf(row)
  const sources = metadataSourcesOf(row.metadataSources)
  const changes = {}
  for (const [key, value] of Object.entries(fields)) {
    // Editing a field invalidates an earlier "keep this source value" decision.
    delete kept[key]
    if (SPECIAL_FIELDS.has(key)) {
      changes[key] = Array.isArray(value) ? value.map(author => author.trim()) : value.trim()
    } else {
      bibliography[key] = value.trim()
      // canonical non-special facts live in bibliography; remove a stale flat copy if any.
      if (Object.hasOwn(row, key)) changes[key] = null
    }
    sources[key] = { provider: 'manual', checkedAt }
    if ((Array.isArray(value) ? value.length : value.trim().length) === 0) cleared.add(key)
    else cleared.delete(key)
  }
  bibliography.modifiedAt = checkedAt
  changes.bibliography = bibliography
  changes.clearedMetadata = [...cleared]
  changes.metadataSources = sources
  changes.keptMetadata = kept
  return changes
}

function sameFact(left, right) {
  const key = value => Array.isArray(value)
    ? JSON.stringify(value.map(item => String(item ?? '').replace(/\s+/gu, ' ').trim()))
    : String(value ?? '').replace(/\s+/gu, ' ').trim()
  return key(left) === key(right)
}

// Kept in step with the existing Paper_library enrich planner. This function is
// pure: all persistence and optimistic checks stay in runEnrich below.
function planEnrichment(row, lookup, dryRun) {
  const bibliography = effectiveBibliography(row)
  const cleared = new Set(Array.isArray(row.clearedMetadata) ? row.clearedMetadata : [])
  const kept = keptOf(row)
  const sources = metadataSourcesOf(row.metadataSources)
  const fields = {}, conflicts = [], protectedFields = []
  const incoming = plainObject(lookup.fields) ? lookup.fields : {}
  const previewText = value => {
    const string = Array.isArray(value) ? value.join('; ') : String(value)
    return string.length > 1000 ? string.slice(0, 1000) + '…' : string
  }
  for (const [key, value] of Object.entries(incoming)) {
    if (!METADATA_FACT_FIELDS.includes(key)) continue
    if (cleared.has(key)) { protectedFields.push(key); continue }
    // A kept value only suppresses the same source value; a changed source value still reports.
    const keptRow = kept[key]
    if (keptRow !== undefined && sameFact(keptRow?.value, value)) continue
    const current = SPECIAL_FIELDS.has(key) ? row[key] : bibliography[key]
    const populated = Array.isArray(current) ? current.length > 0
      : current !== undefined && current !== null && String(current).trim() !== ''
    if (populated) {
      if (!sameFact(current, value)) conflicts.push({ field: key,
        current: previewText(current), proposed: previewText(value) })
    } else if (sources[key]?.provider !== 'manual') fields[key] = value
    else protectedFields.push(key)
  }
  const currentPreprint = bibliography.itemType === 'preprint' || /^arxiv\b/i.test(bibliography.publicationTitle)
  const incomingPreprint = incoming.itemType === 'preprint'
  const keptMatches = key => {
    const keptRow = kept[key]
    return keptRow !== undefined && incoming[key] !== undefined && sameFact(keptRow?.value, incoming[key])
  }
  const versionJudged = keptMatches('itemType') || keptMatches('publicationTitle')
  const versionConflict = ((incoming.itemType && (bibliography.itemType || currentPreprint || bibliography.publicationTitle)
    && currentPreprint !== incomingPreprint) || conflicts.some(item => ['year', 'itemType'].includes(item.field))) && !versionJudged
  const warnings = Array.isArray(lookup.warnings) && lookup.warnings.length > 0 ? lookup.warnings : undefined
  return { dryRun, status: versionConflict ? 'version-conflict' : Array.isArray(lookup.candidates) ? 'candidates'
    : Object.keys(fields).length ? 'ready' : 'unchanged', fields: versionConflict ? {} : fields, conflicts,
    protected: protectedFields, sources: Array.isArray(lookup.sources) ? lookup.sources : [],
    ...(plainObject(lookup.identifier) ? { queryIdentifier: lookup.identifier.id, queryIdentifierType: lookup.identifier.type } : {}),
    ...(versionConflict || conflicts.length ? { proposed: { ...incoming } } : {}),
    ...(Array.isArray(lookup.candidates) ? { candidates: lookup.candidates } : {}),
    ...(lookup.auto ? { auto: true } : {}),
    ...(lookup.matchedBy ? { matchedBy: lookup.matchedBy } : {}),
    ...(warnings ? { warnings } : {}) }
}

function safeLookup(lookup) {
  if (!plainObject(lookup)) throw new TypeError('metadata resolver returned an invalid lookup')
  const fields = plainObject(lookup.fields) ? lookup.fields : {}
  const safeFields = {}, skipped = []
  for (const [key, value] of Object.entries(fields)) {
    try { validateFields({ [key]: value }); safeFields[key] = value } catch { skipped.push(key) }
  }
  return { lookup: { ...lookup, fields: safeFields }, skipped }
}

function skippedWarnings(keys) {
  return keys.map(key => key === 'authors'
    ? '来源作者人数超过 500 人上限（合作组超大型名单），为避免截断错误书目事实，本次未自动填充 authors 字段；如需可手工核对添加'
    : '来源字段 ' + key + ' 校验未通过，为避免写入错误书目事实，本次未自动填充该字段')
}

function withSkips(plan, skips) {
  if (skips.length === 0) return plan
  return { ...plan, protected: [...new Set([...(plan.protected ?? []), ...skips.map(row => row.key)])],
    warnings: [...(plan.warnings ?? []), ...skips.map(row => row.message)] }
}

function resolverOf(options) {
  const resolver = options.metadataResolver ?? options.resolver
  if (resolver !== undefined) {
    if (!resolver || typeof resolver.resolve !== 'function') throw new TypeError('metadataResolver.resolve must be a function')
    return resolver
  }
  return createMetadataResolver()
}

function enrichNotice(enrichment) {
  const count = Object.keys(enrichment.fields).length
  const warned = Array.isArray(enrichment.warnings) && enrichment.warnings.length > 0
    ? '；注意：' + enrichment.warnings.join('；') : ''
  return (enrichment.status === 'candidates' ? '尚未确定论文标识。请核对 candidates，再用 identifier 预览；本次未写入。'
    : enrichment.status === 'version-conflict' ? '出版年份或版本冲突，未自动合并；请核对 conflicts。'
      : enrichment.dryRun ? '预览：可补全 ' + count + ' 个字段；已有值和显式清空的字段保留。传 dryRun=false 保存。'
        : '已补全 ' + count + ' 个字段；已有值和显式清空的字段保留。') + warned
}

function skippedRows(skipped) {
  const messages = skippedWarnings(skipped)
  return skipped.map((key, index) => ({ key, message: messages[index] }))
}

async function runEnrich(store, request, row, options) {
  if (request.fields !== undefined) throw new Error('enrich 与 fields 不可同时使用。')
  if (request.keep !== undefined) throw new Error('enrich 与 keep 不可同时使用。')
  const original = row
  const dryRun = request.dryRun !== false
  const resolver = resolverOf(options)
  const lookup = await resolver.resolve(original, { identifier: request.identifier, search: request.search !== false })
  const checked = safeLookup(lookup)
  const usable = checked.lookup, skips = skippedRows(checked.skipped)
  if (dryRun) {
    const enrichment = withSkips(planEnrichment(original, usable, true), skips)
    return { ok: true, enrichment, notice: enrichNotice(enrichment) }
  }
  const fresh = store.get(original.id)
  if (!fresh) throw new Error('论文不存在。')
  if (fresh.version !== original.version) throw new Error('查询期间论文元数据已改变，请重新预览。')
  const enrichment = withSkips(planEnrichment(fresh, usable, false), skips)
  if (enrichment.status !== 'ready') {
    return { ok: true, enrichment, notice: enrichNotice(enrichment), metadata: metadataOf(fresh) }
  }
  const checkedAt = timestamp(options)
  const bibliography = effectiveBibliography(fresh)
  const sources = metadataSourcesOf(fresh.metadataSources)
  const changes = {}
  for (const [key, value] of Object.entries(enrichment.fields)) {
    if (SPECIAL_FIELDS.has(key)) changes[key] = value
    else {
      bibliography[key] = value
      // A canonical bibliographic update must not leave an older flat value visible.
      if (Object.hasOwn(fresh, key)) changes[key] = null
    }
    const source = ['repository', 'archiveId'].includes(key)
      ? enrichment.sources.find(item => item?.provider === 'arxiv') ?? enrichment.sources[0]
      : enrichment.sources[0]
    sources[key] = { ...(source ?? {}), checkedAt }
  }
  bibliography.modifiedAt = checkedAt
  changes.bibliography = bibliography
  changes.metadataSources = metadataSourcesOf(sources)
  store.updateCatalog({ rows: [{ id: original.id, expected: fresh.version, changes }] })
  const saved = store.get(original.id)
  if (!saved) throw new Error('论文不存在。')
  return { ok: true, enrichment, notice: enrichNotice(enrichment), metadata: metadataOf(saved) }
}

async function runKeep(store, request, row, options) {
  if (request.fields !== undefined) throw new Error('keep 与 fields 不可同时使用。')
  const keys = Array.isArray(request.keep) ? [...new Set(request.keep)] : []
  if (keys.length === 0 || keys.some(key => typeof key !== 'string' || !METADATA_FACT_FIELDS.includes(key))) {
    throw new Error('keep 必须是非空的书目字段名数组。')
  }
  const resolver = resolverOf(options)
  const lookup = await resolver.resolve(row, { identifier: request.identifier })
  if (!plainObject(lookup)) throw new TypeError('metadata resolver returned an invalid lookup')
  const source = Array.isArray(lookup.sources) ? lookup.sources[0] ?? {} : {}
  const fresh = store.get(row.id)
  if (!fresh) throw new Error('论文不存在。')
  const keptAt = timestamp(options)
  const kept = {}, recorded = []
  for (const key of keys) {
    const value = lookup.fields?.[key]
    if (value === undefined || value === null || String(value).trim() === '') continue
    kept[key] = { value, provider: source?.provider ?? '', identifier: lookup.identifier?.id ?? '', keptAt }
    recorded.push(key)
  }
  if (recorded.length > 0) {
    store.updateCatalog({ rows: [{ id: row.id, expected: fresh.version, changes: { keptMetadata: { ...keptOf(fresh), ...kept } } }] })
  }
  const notice = recorded.length > 0
    ? '已记下保留 ' + recorded.join('、') + '；来源记录不变时，这些字段不再出现在补全冲突里。'
    : '来源记录这次没有给出这些字段的值，没有可对照的「保留」可记。'
  return { ok: recorded.length > 0, kept: recorded, notice }
}

async function runMetadataAction(store, request, options) {
  const id = singleDocumentId(request)
  const row = store.get(id)
  if (!row) throw new Error('论文不存在。')
  if (request.enrich === true) return runEnrich(store, request, row, options)
  if (request.keep !== undefined) return runKeep(store, request, row, options)
  if (request.identifier !== undefined) throw new Error('identifier 需要 enrich=true。')
  const changes = manualChanges(row, request.fields, timestamp(options))
  store.updateCatalog({ rows: [{ id, expected: row.version, changes }] })
  const saved = store.get(id)
  if (!saved) throw new Error('论文不存在。')
  const metadata = metadataOf(saved)
  return { ok: true, notice: '书目元数据已保存。', bibliography: metadata.bibliography, metadata }
}

function singleDocumentId(request) {
  if (request.documentIds !== undefined && !Array.isArray(request.documentIds)) throw new Error('这个动作一次处理一篇论文。')
  const ids = new Set(request.documentIds ?? [])
  if (typeof request.documentId === 'string' && request.documentId !== '') ids.add(request.documentId)
  if (ids.size !== 1 || [...ids][0] === '') throw new Error('这个动作一次处理一篇论文。')
  return [...ids][0]
}

function unboundCountOf(store) {
  if (typeof store.all !== 'function') return undefined
  return store.all().filter(row => typeof row?.sourceDir !== 'string' || row.sourceDir === '').length
}

/** Scan folders, hash PDFs and bind matching records in one catalog transaction. */
async function bindSourceDirs(store, request, options) {
  const dirs = (typeof request.dir === 'string' ? request.dir : '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (dirs.length === 0) throw new Error('需要 dir：要绑定的绝对文件夹路径')
  for (const dir of dirs) if (!isAbsolute(dir)) throw new Error('dir 必须是绝对路径：' + dir)
  const scanFolder = options.scanFolder ?? scanPdfFolder
  const inspectPdf = options.inspectPdf ?? inspectPdfFile
  if (typeof scanFolder !== 'function' || typeof inspectPdf !== 'function') throw new TypeError('scanFolder and inspectPdf must be functions')
  const dryRun = request.dryRun === true
  const seen = new Set(), bound = [], unknown = [], failures = [], updates = []
  let scanned = 0, already = 0
  const guards = await sourceRoots(store, options)
  for (const dir of dirs) {
    const blockedDir = await sourceLocationProblem(guards, dir)
    if (blockedDir !== '') { failures.push(dir + '：' + blockedDir); continue }
    let result
    try { result = await scanFolder(dir) } catch (error) { failures.push(dir + '：' + messageOf(error)); continue }
    for (const entry of result?.unreadable ?? []) failures.push(entry.path + '：无法读取子目录（' + entry.error + '）')
    for (const pdfPath of result?.pdfs ?? []) {
      scanned++
      // Re-check every scanner result (including injected/symlinked paths) before reading it.
      const blockedPdf = await sourceLocationProblem(guards, pdfPath)
      if (blockedPdf !== '') { failures.push(pdfPath + '：' + blockedPdf); continue }
      let inspected
      try { inspected = await inspectPdf(pdfPath) } catch (error) { failures.push(pdfPath + '：' + messageOf(error)); continue }
      const id = inspected?.hash
      if (seen.has(id)) continue
      seen.add(id)
      const record = store.get(id)
      if (!record) { unknown.push(pdfPath); continue }
      const sourceDir = dirname(resolve(pdfPath)), sourcePdfPath = resolve(pdfPath)
      if (record.sourceDir === sourceDir && record.sourcePdfPath === sourcePdfPath) { already++; continue }
      updates.push({ id, expected: record.version, changes: { sourceDir, sourcePdfPath } })
      bound.push({ documentId: id, pdfName: record.pdfName, sourceDir })
    }
  }
  // One atomic call: a stale version rejects the whole batch instead of half-binding it.
  if (!dryRun && updates.length > 0) store.updateCatalog({ rows: updates })
  const unboundCount = dryRun ? undefined : unboundCountOf(store)
  return { ok: true, ...(dryRun ? { dryRun: true } : {}), scanned, already, bound, unknown, failures,
    ...(unboundCount === undefined ? {} : { unboundCount }) }
}

function isWithin(root, child) {
  const path = relative(root, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

const RUNTIME_SOURCE_MESSAGE = '这是插件自己的运行目录，不能记成论文的源目录'
const LEGACY_SOURCE_MESSAGE = '这是旧文献库目录，不能记成论文的源目录'

async function sourceRoots(store, options) {
  const configured = [[store.root, RUNTIME_SOURCE_MESSAGE], [options.legacy, LEGACY_SOURCE_MESSAGE]]
  const roots = []
  for (const [value, message] of configured) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const absolute = resolve(value)
    const real = await realpath(absolute).catch(() => absolute)
    roots.push({ absolute, real, message })
  }
  return roots
}

// Compare both the named path and its real target with both forms of each forbidden root.
// This catches direct paths, symlinks/junctions into storage, and aliases of storage itself.
async function sourceLocationProblem(roots, target) {
  if (typeof target !== 'string' || target.trim() === '') return '无效的源路径'
  const absolute = resolve(target)
  const canonical = await realpath(absolute).catch(() => undefined)
  for (const root of roots) {
    if ([absolute, canonical].some(path => path !== undefined
      && (isWithin(root.absolute, path) || isWithin(root.real, path)))) return root.message
  }
  return ''
}

function invalidDirectory(message) {
  return Object.assign(new Error(message), { status: 400 })
}

async function contentNote(folder, documentId, scanFolder, inspectPdf, guards) {
  try {
    const scanned = await scanFolder(folder)
    const pdfs = Array.isArray(scanned?.pdfs) ? scanned.pdfs : []
    if (pdfs.length === 0) return '（这个文件夹里没有 PDF）'
    const allowed = []
    for (const path of pdfs) {
      if (allowed.length >= 5) break
      if (await sourceLocationProblem(guards, path) === '') allowed.push(path)
    }
    if (allowed.length === 0) return ''
    const same = (await Promise.all(allowed.map(path =>
      Promise.resolve().then(() => inspectPdf(path)).then(info => info?.hash === documentId, () => false)))).some(Boolean)
    return same ? '（内容与库记录一致）'
      : '（文件夹里的 PDF 与库记录内容不同：库里的仍是旧那份，要换正文得重新入库）'
  } catch { return '' }
}

async function changeSourceDir(store, request, options) {
  if (request.action === 'rebind') {
    const wanted = text(request.dir)
    if (wanted === '') throw invalidDirectory('rebind 需要 dir：这篇论文所在文件夹的绝对路径。')
    if (!isAbsolute(wanted)) throw invalidDirectory('dir 必须是绝对路径：' + wanted)
    const target = resolve(wanted)
    const guards = await sourceRoots(store, options)
    const blocked = await sourceLocationProblem(guards, target)
    if (blocked !== '') throw invalidDirectory(blocked)
    let info
    try { info = await statDirectory(target) } catch { info = null }
    if (info === null || !info.isDirectory()) throw invalidDirectory('这个文件夹不存在或不是目录：' + wanted)
    const id = singleDocumentId(request)
    const current = store.get(id)
    if (!current) throw new Error('找不到这篇论文。')
    const dryRun = request.dryRun === true
    if (!dryRun) {
      store.updateCatalog({ rows: [{ id, expected: current.version,
        changes: { sourceDir: wanted, sourcePdfPath: null } }] })
    }
    const scanFolder = options.scanFolder ?? scanPdfFolder
    const inspectPdf = options.inspectPdf ?? inspectPdfFile
    if (typeof scanFolder !== 'function' || typeof inspectPdf !== 'function') throw new TypeError('scanFolder and inspectPdf must be functions')
    const note = await contentNote(wanted, id, scanFolder, inspectPdf, guards)
    const notice = dryRun ? '（预演，未写记录）将把源目录指到 ' + wanted + note
      : '已把源目录指到 ' + wanted + note
    return { ok: true, ...(dryRun ? { dryRun: true } : {}), notice, sourceDir: wanted }
  }
  const id = singleDocumentId(request)
  const current = store.get(id)
  if (!current) throw new Error('找不到这篇论文。')
  const dryRun = request.dryRun === true
  if (!dryRun) {
    store.updateCatalog({ rows: [{ id, expected: current.version, changes: { sourceDir: null, sourcePdfPath: null } }] })
  }
  return { ok: true, ...(dryRun ? { dryRun: true } : {}),
    notice: dryRun ? '（预演，未写记录）将解绑这篇的源目录（划线与笔记都在，不会改动文件）。'
      : '已解绑这篇的源目录（划线与笔记都在，没有动）。' }
}

/**
 * Run Paper_library metadata / bind / rebind / unbind against the storage-next catalog.
 * options.metadataResolver (alias resolver): { resolve(record, {identifier, search}) };
 *   defaults to createMetadataResolver() only when metadata enrichment/keep needs it.
 * options.scanFolder / options.inspectPdf: injectable read-only folder scanner and PDF inspector;
 *   default to the existing scanPdfFolder and inspectPdf implementations.
 * options.legacy: legacy-library directory; bind inputs/results and rebind targets inside it
 *   (including via real links) are rejected just like those inside store.root.
 * options.now: optional () => Date | ISO string for deterministic provenance timestamps.
 */
export async function runMetadata(store, request, options = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.updateCatalog !== 'function') {
    throw new TypeError('runMetadata requires a storage-next store with get/updateCatalog')
  }
  if (!request || typeof request !== 'object' || !METADATA_ACTIONS.includes(request.action)) {
    throw new Error('不认识的元数据动作。可用的是：' + METADATA_ACTIONS.join('、') + '。')
  }
  if (request.dryRun !== undefined && typeof request.dryRun !== 'boolean') throw new TypeError('dryRun 必须是布尔值。')
  if (request.enrich !== undefined && typeof request.enrich !== 'boolean') throw new TypeError('enrich 必须是布尔值。')
  const settings = options ?? {}
  if (request.action === 'metadata') return runMetadataAction(store, request, settings)
  if (request.action === 'bind') return bindSourceDirs(store, request, settings)
  return changeSourceDir(store, request, settings)
}
