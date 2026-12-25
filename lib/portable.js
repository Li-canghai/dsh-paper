import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import nativePath, { dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { readMarkdownBundle } from './markdown-assets.js'
import { storePathsOf } from './store-paths.js'
import { BIBLIOGRAPHIC_FIELDS, METADATA_FACT_FIELDS, bibliographyOf, metadataSourcesOf } from './bibliography.js'

const MANIFEST_SUFFIX = '.dsh-paper.json'
let portableTemporarySequence = 0

/**
 * 清单里保留的**字符串字段**。
 *
 * 🔴 title / authors / year 必须在这里，否则冷归档时会被丢掉：sidecar 记录的
 * `writeArchivedRecord` **只留 `{id, pdfPath, artifact}`**，所以标题/作者能挺过归档的唯一
 * 途径就是这个 manifest。丢了它的后果是"论文被 compact 驱逐一次，改名依据就没了"。
 *
 * renamedBy / renamedAt 同理：粘性（用户手动改过名就不再自动改名）必须跟着记录走。
 */
const MANIFEST_STRING_KEYS = ['readyAt', 'lastUsedAt', 'title', 'year', 'renamedBy', 'renamedAt', 'sourceDir', 'sourcePdfPath', ...BIBLIOGRAPHIC_FIELDS]

/**
 * 用户（或 agent）裁定「这条冲突保持原样」的记录：`{ [字段]: { value, provider, identifier, keptAt } }`。
 *
 * 🔴 归一在写与读两侧都做：只留合法书目字段，字段值只当**去重键**用（与下次来源值比相等），
 * 所以形状坏掉就整条丢，不猜。
 */
function keptMetadataOf(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const kept = {}
  for (const [key, row] of Object.entries(value)) {
    if (!METADATA_FACT_FIELDS.includes(key)) continue
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
    const entry = {}
    if (row.value !== undefined) entry.value = row.value
    for (const name of ['provider', 'identifier', 'keptAt']) {
      if (typeof row[name] === 'string' && row[name] !== '') entry[name] = row[name]
    }
    if (Object.keys(entry).length === 0) continue
    kept[key] = entry
  }
  return kept
}

function manifestMetadataOf(document) {
  const metadata = {}
  const bibliography = bibliographyOf(document?.bibliography, document?.metadata, document)
  if (Object.values(bibliography).some(Boolean)) metadata.bibliography = bibliography
  if (Number.isFinite(document?.pdfSize) && document.pdfSize >= 0) metadata.pdfSize = document.pdfSize
  if (Number.isFinite(document?.pdfMtimeMs) && document.pdfMtimeMs >= 0) metadata.pdfMtimeMs = document.pdfMtimeMs
  if (typeof document?.outlineTruncated === 'boolean') metadata.outlineTruncated = document.outlineTruncated
  if (Array.isArray(document?.authors)) {
    const authors = document.authors.filter(author => typeof author === 'string' && author.trim() !== '')
    metadata.authors = authors
  }
  if (Array.isArray(document?.clearedMetadata)) metadata.clearedMetadata = document.clearedMetadata.filter(key => METADATA_FACT_FIELDS.includes(key))
  // 🔴 写侧看**有没有这个键**，不看它是不是空的：manifest 是合并语义
  // （`{...previous.metadata, ...manifestMetadataOf(document)}`），空的 keptMetadata 必须能
  // 覆盖掉旧值 —— 否则「手动改了这个字段 → 保留记录该失效」那条永远删不掉。
  // 反过来，别的写入路径（发布、改名）的记录上没有这个键，就不碰它，保留记录不会丢。
  if (Object.hasOwn(document ?? {}, 'keptMetadata')) metadata.keptMetadata = keptMetadataOf(document.keptMetadata)
  if (document?.metadataSources) metadata.metadataSources = metadataSourcesOf(document.metadataSources)
  if (document?.csl && typeof document.csl === 'object' && !Array.isArray(document.csl)) metadata.csl = document.csl
  for (const key of MANIFEST_STRING_KEYS) {
    if (typeof document?.[key] === 'string') metadata[key] = document[key]
  }
  return metadata
}

function readManifestMetadata(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const metadata = {}
  const bibliography = bibliographyOf(value.bibliography, value)
  if (Object.values(bibliography).some(Boolean)) metadata.bibliography = bibliography
  if (Number.isFinite(value.pdfSize) && value.pdfSize >= 0) metadata.pdfSize = value.pdfSize
  if (Number.isFinite(value.pdfMtimeMs) && value.pdfMtimeMs >= 0) metadata.pdfMtimeMs = value.pdfMtimeMs
  if (typeof value.outlineTruncated === 'boolean') metadata.outlineTruncated = value.outlineTruncated
  if (Array.isArray(value.authors)) {
    const authors = value.authors.filter(author => typeof author === 'string' && author.trim() !== '')
    metadata.authors = authors
  }
  if (Array.isArray(value.clearedMetadata)) metadata.clearedMetadata = value.clearedMetadata.filter(key => METADATA_FACT_FIELDS.includes(key))
  if (Object.keys(keptMetadataOf(value.keptMetadata)).length > 0) metadata.keptMetadata = keptMetadataOf(value.keptMetadata)
  if (value.metadataSources) metadata.metadataSources = metadataSourcesOf(value.metadataSources)
  if (value.csl && typeof value.csl === 'object' && !Array.isArray(value.csl)) metadata.csl = value.csl
  for (const key of MANIFEST_STRING_KEYS) {
    if (typeof value[key] === 'string') metadata[key] = value[key]
  }
  return metadata
}

/**
 * 一篇论文的解析产物落点（D127）：runtime 里 `library/<documentId>/`，不再是 PDF 旁的 `analysis/`。
 * 输入 runtimeRoot 与 {hash, name}（入库时已算好哈希与冻结文件名）。
 */
export function analysisPathsOf(runtimeRoot, pdf) {
  const paths = storePathsOf(runtimeRoot, { id: pdf.hash, pdfName: pdf.name })
  return {
    dir: paths.dir,
    markdown: paths.markdown,
    outline: paths.outline,
    content: paths.content,
    manifest: paths.manifest,
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// 与 lib/storage.js 的 replaceStateFile 同源：Windows 上"写临时文件再 rename 覆盖"会被杀软扫描
// 或并发读取短暂挡住，报 EPERM/EBUSY/EACCES，重试即可。这里不直接 import 那个模块 ——
// storage.js 已经 import 本模块，反向引用会形成循环依赖。
const REPLACE_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const REPLACE_ATTEMPTS = 10

function closedError() {
  return Object.assign(new Error('解析实例已关闭，拒绝写入'), { code: 'RESOLVER_CLOSED' })
}

async function replaceFile(temporary, path, renameFile = rename, shouldCommit) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      if (shouldCommit && !shouldCommit()) throw closedError()
      await renameFile(temporary, path)
      return
    } catch (error) {
      if (!REPLACE_RETRY_CODES.has(error?.code) || attempt >= REPLACE_ATTEMPTS - 1) throw error
      await wait(20 * (attempt + 1))
    }
  }
}

async function isReadable(path) {
  if (typeof path !== 'string' || path === '') return false
  try { await readFile(path); return true } catch { return false }
}

/**
 * 把 MinerU 的原始块列表原样落盘到 `<主名>.content.json`。
 * 🔴 上游是数组，所以这里**只序列化数组本身**：不包信封、不加 `schemaVersion`。
 * 写入走临时文件 + rename，避免读者看到写了一半的 JSON。
 */
export async function writeAnalysisContent(paths, contentList, { shouldCommit } = {}) {
  if (!Array.isArray(contentList)) throw new Error('MinerU 块列表必须是数组')
  const path = resolve(paths.content)
  await mkdir(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.content.${process.pid}.${Date.now()}.${portableTemporarySequence += 1}.tmp`)
  try {
    if (shouldCommit && !shouldCommit()) throw closedError()
    await writeFile(temporary, `${JSON.stringify(contentList)}\n`, { encoding: 'utf8', mode: 0o600 })
    await replaceFile(temporary, path, rename, shouldCommit)
    return path
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

/** 目标路径上是否已有**文件**（目录/不存在都算没有；用来决定要不要先备份）。 */
async function isExistingFile(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}

/** 一个落点临时文件与备份的名字。与正文同目录，rename 才是同卷原子替换。 */
function stagedPathsOf(path) {
  const dir = dirname(path)
  return { temporary: join(dir, `.parse.${randomUUID()}.tmp`), backup: join(dir, `.parse.${randomUUID()}.backup`) }
}

/**
 * 把一次解析的产物（正文、目录、可选块列表，以及它们引用的图片）**整批**提交。
 *
 * 全部先写到同目录的临时文件（正文临时文件用 `wx` 独占创建，图片用 `copyFile` 拷到临时名），
 * 全部 stage 成功之后才逐个 rename 到正式路径；任何一步失败就把已提交的按相反顺序复原 ——
 * 有备份的 rename 回去，没有备份的删掉。
 *
 * 🔴 `copies` 必须在**同一个事务**里：它们与正文是同一份结果的两种载体（见
 * markdown-assets.planMarkdownImages 的说明）。图片单独先落盘，正文一失败就留下
 * 「旧正文 + 新图片」的错位，而那正是这条函数存在的理由。
 *
 * @param {object} paths 四个落点（markdown / outline / content / 其余忽略）。
 * @param {{markdown: string, outline: string, contentList?: unknown[]}} values 文本产物。
 * @param {{renameFile?: Function, copies?: Array<{source: string, destination: string}>}} [options]
 *   `copies` 是「从哪拷到哪」的图片清单，与文本产物同批提交。
 */
export async function writeAnalysisBundle(paths, { markdown, outline, contentList }, { renameFile = rename, copies = [], shouldCommit } = {}) {
  const values = [[paths.markdown, markdown], [paths.outline, outline]]
  if (Array.isArray(contentList) && contentList.length > 0) values.push([paths.content, `${JSON.stringify(contentList)}\n`])
  const files = []
  let complete = false
  try {
    for (const [path, data] of values) {
      await mkdir(dirname(path), { recursive: true })
      let previous
      try { previous = await readFile(path) } catch (error) { if (error?.code !== 'ENOENT') throw error }
      const { temporary, backup } = stagedPathsOf(path)
      const file = { path, temporary, backup: previous === undefined ? undefined : backup, committed: false }
      files.push(file)
      if (file.backup) await writeFile(file.backup, previous, { flag: 'wx', mode: 0o600 })
      await writeFile(temporary, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    }
    // 图片走 copyFile 而不是读写 Buffer：一篇论文的图可以是几十 MB，没必要整份读进内存。
    for (const copy of copies) {
      const path = resolve(copy.destination)
      await mkdir(dirname(path), { recursive: true })
      const { temporary, backup } = stagedPathsOf(path)
      const file = { path, temporary, backup: await isExistingFile(path) ? backup : undefined, committed: false }
      files.push(file)
      if (file.backup) await copyFile(path, file.backup)
      await copyFile(copy.source, temporary)
    }
    for (const file of files) {
      await replaceFile(file.temporary, file.path, renameFile, shouldCommit)
      file.committed = true
    }
    complete = true
  } catch (error) {
    const failures = []
    for (const file of [...files].reverse()) {
      if (!file.committed) continue
      try {
        if (file.backup) await replaceFile(file.backup, file.path)
        else await rm(file.path, { force: true })
      } catch (rollback) { failures.push(rollback) }
    }
    if (failures.length > 0) throw new AggregateError([error, ...failures], '解析产物写入失败且恢复未完成；备份已保留')
    complete = true
    throw error
  } finally {
    for (const file of files) {
      await rm(file.temporary, { force: true }).catch(() => {})
      if (complete && file.backup) await rm(file.backup, { force: true }).catch(() => {})
    }
  }
}

// 已保存的 Windows 文献库也要能在别的平台读取；不能把盘符当成本机的相对文件名。
function pathDialect(path) {
  return !isAbsolute(path) && win32.isAbsolute(path) ? win32 : nativePath
}

function paperDirectory(path) {
  const dialect = pathDialect(path)
  return dialect.dirname(dialect.resolve(path))
}

function resolveRelativePath(base, value, label) {
  if (typeof value !== 'string' || !value || isAbsolute(value) || win32.parse(value).root) {
    throw new Error(`${label} 必须是相对路径`)
  }
  const dialect = pathDialect(base)
  const path = dialect.resolve(base, value.replaceAll('\\', '/'))
  const child = dialect.relative(base, path)
  if (child === '..' || child.startsWith(`..${dialect.sep}`) || dialect.isAbsolute(child)) throw new Error(`${label} 越出论文目录`)
  return path
}

/**
 * 文档记录里的资产路径。artifact 存**相对 pdfPath 所在目录**的相对路径（D127 后该目录在
 * runtime 里），这里 resolve + 校验后交绝对路径；非 sidecar（老形状）回退到记录上的绝对字段。
 */
export function documentPaths(document) {
  if (document?.artifact?.kind !== 'sidecar') {
    return {
      markdownPath: document?.markdownPath,
      outlinePath: document?.outlinePath,
      manifestPath: document?.manifestPath,
    }
  }
  const base = paperDirectory(document.pdfPath)
  // contentPath 是后加的成员，老 portable 文档没有该键。缺它不算错（该论文就是没有块列表），
  // 但一旦存在就必须过路径校验；不返回 undefined 键，免得 hydrate 后平白多挂一个空字段。
  const content = typeof document.artifact.contentPath === 'string' && document.artifact.contentPath !== ''
    ? { contentPath: resolveRelativePath(base, document.artifact.contentPath, '块列表路径') }
    : {}
  return {
    markdownPath: resolveRelativePath(base, document.artifact.markdownPath, 'Markdown 路径'),
    outlinePath: resolveRelativePath(base, document.artifact.outlinePath, '目录路径'),
    manifestPath: resolveRelativePath(base, document.artifact.manifestPath, 'manifest 路径'),
    ...content,
  }
}

export function hydrateDocument(document) {
  return document ? { ...document, ...documentPaths(document) } : document
}

/**
 * 把各项资产相对 PDF 所在目录的位置收进 artifact。
 */
export function portableDocument(document, pdf, paths) {
  // 相对 pdfPath 所在目录存（D128 后 = runtime 里那篇的目录）：relative 保持纯文件名，
  // state.json 不锁死绝对路径，整个 runtime 搬家后仍能解出。校验沿用 relativePath 的越界拒绝。
  const base = paperDirectory(pdf.path)
  const { markdownPath: _m, outlinePath: _o, contentPath: _c, manifestPath: _f, ...metadata } = document
  return {
    ...metadata,
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: relativePath(base, paths.markdownPath, 'Markdown'),
      outlinePath: relativePath(base, paths.outlinePath, '目录'),
      manifestPath: relativePath(base, paths.manifestPath, 'manifest'),
      ...(typeof paths.contentPath === 'string' && paths.contentPath !== ''
        ? { contentPath: relativePath(base, paths.contentPath, '块列表') }
        : {}),
    },
  }
}

async function readManifest(manifestPath, documentId, { validateArtifacts = true } = {}) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  if (![1, 2].includes(manifest?.schemaVersion) || manifest.documentId !== documentId) return undefined
  const base = dirname(resolve(manifestPath))
  const markdownPath = resolveRelativePath(base, manifest.files?.markdown, 'manifest Markdown 路径')
  const outlinePath = resolveRelativePath(base, manifest.files?.outline, 'manifest 目录路径')
  if (validateArtifacts) await readMarkdownBundle(markdownPath)
  const contentPath = validateArtifacts ? await optionalContentPath(base, manifest.files?.content)
    : typeof manifest.files?.content === 'string' && manifest.files.content !== '' ? resolveRelativePath(base, manifest.files.content, 'manifest 块列表路径') : undefined
  return {
    dir: base,
    markdown: markdownPath,
    outline: outlinePath,
    ...(contentPath === undefined ? {} : { content: contentPath }),
    manifest: resolve(manifestPath),
    manifestReady: true,
    pdfNameAtParse: manifest.pdfNameAtParse,
    metadata: readManifestMetadata(manifest.metadata),
  }
}

async function optionalContentPath(base, value) {
  if (typeof value !== 'string' || value === '') return undefined
  const path = resolveRelativePath(base, value, 'manifest 块列表路径')
  return await isReadable(path) ? path : undefined
}

function relativePath(base, target, label) {
  const dialect = pathDialect(base)
  if (pathDialect(target) !== dialect) throw new Error(`${label} 不在论文目录内`)
  const value = dialect.relative(base, dialect.resolve(target))
  if (value === '' || value === '..' || value.startsWith(`..${dialect.sep}`) || dialect.isAbsolute(value)) throw new Error(`${label} 不在论文目录内`)
  return value
}

export async function writePortableManifest(pdf, paths, document = {}, { shouldCommit } = {}) {
  const manifestPath = resolve(paths.manifest)
  const base = dirname(manifestPath)
  let previous = {}
  try {
    previous = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (!previous || typeof previous !== 'object' || Array.isArray(previous) || previous.documentId !== pdf.hash || ![1, 2].includes(previous.schemaVersion)) throw new Error('manifest 身份或格式无效，拒绝覆盖')
  } catch (error) { if (error?.code !== 'ENOENT') throw error }
  const contentPath = await isReadable(paths.content) ? paths.content : undefined
  const metadata = { ...previous.metadata, ...manifestMetadataOf(document) }
  for (const key of ['sourceDir', 'sourcePdfPath']) if (!Object.hasOwn(document, key)) delete metadata[key]
  if (document.bibliography) {
    // Canonical bibliography replaces legacy duplicate keys, including explicitly cleared values.
    for (const key of BIBLIOGRAPHIC_FIELDS) delete metadata[key]
    metadata.bibliography = bibliographyOf(document.bibliography)
  }
  const manifest = {
    ...previous,
    schemaVersion: 2,
    documentId: pdf.hash,
    pdfNameAtParse: pdf.name,
    files: {
      markdown: relativePath(base, paths.markdown, 'Markdown'),
      outline: relativePath(base, paths.outline, '目录'),
      ...(contentPath === undefined ? {} : { content: relativePath(base, contentPath, '块列表') }),
    },
    metadata,
    updatedAt: new Date().toISOString(),
  }
  await mkdir(base, { recursive: true })
  const temporary = join(base, `.${pdf.hash}.${process.pid}.${Date.now()}.${portableTemporarySequence += 1}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await replaceFile(temporary, manifestPath, rename, shouldCommit)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return manifestPath
}

export async function writeDocumentManifest(document, options = {}) {
  if (document?.artifact?.kind !== 'sidecar') return undefined
  const paths = documentPaths(document)
  await readMarkdownBundle(paths.markdownPath)
  await readFile(paths.outlinePath, 'utf8')
  return writePortableManifest(
    { hash: document.id, name: document.pdfName, path: document.pdfPath },
    { markdown: paths.markdownPath, outline: paths.outlinePath, manifest: paths.manifestPath, content: paths.contentPath },
    document,
    options,
  )
}

export async function readDocumentManifest(document, options) {
  if (document?.artifact?.kind !== 'sidecar') return undefined
  const paths = documentPaths(document)
  const found = await readManifest(paths.manifestPath, document.id, options)
  if (!found) return undefined
  return {
    ...document,
    ...found.metadata,
    pdfName: typeof found.pdfNameAtParse === 'string' && found.pdfNameAtParse !== ''
      ? found.pdfNameAtParse
      : document.pdfName,
  }
}

/** 守卫式原子写文本文件：写临时前后与每次 rename 前都检查 shouldCommit，失败清理临时文件。 */
export async function writeFileAtomicGuarded(targetPath, data, { shouldCommit, renameFile = rename } = {}) {
  await mkdir(dirname(targetPath), { recursive: true })
  const temporary = join(dirname(targetPath), `.gwrite.${randomUUID()}.tmp`)
  try {
    if (shouldCommit && !shouldCommit()) throw closedError()
    await writeFile(temporary, data, { encoding: 'utf8', flag: 'wx' })
    if (shouldCommit && !shouldCommit()) throw closedError()
    await replaceFile(temporary, targetPath, renameFile, shouldCommit)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}
