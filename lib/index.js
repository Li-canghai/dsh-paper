import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { visibleHeadingIndexes } from './blocks.js'
import { normalizeBlockId } from './slicing.js'
import { buildContextMessage, deliveredPaperState, isProducerSource } from './context.js'
import { comparablePath, scanPdfFolder, scanRiskOf } from './pdf-scan.js'
import { pickFolder, pickPdfFiles } from './picker.js'
import { inspectPdf } from './documents.js'
import { documentPaths, hydrateDocument, readDocumentManifest } from './portable.js'
import { createDocumentReader } from './revisions.js'
import { PaperResolver, RETRYABLE_JOB_STATUSES } from './resolver.js'
import { mineruSdkConfig, parseWithConfiguredMineruSdk } from './mineru-sdk.js'
import { isWithin, mirrorMarkdown, mirrorParseResult } from './mirror-export.js'
import { createReaderPageRenderer, renderPageImages } from './page-image.js'
import { cropPdfGroups, pdfBlockText, pdfPageGroups, pdfQuoteInText, readPdfPage } from './pdf-page.js'
import { probeRenderer } from './renderer-status.js'
import { installDependency } from './install-dependency.js'
import { createAssetRoutes } from './asset-routes.js'
import { DEFAULT_LOCK_STALE_MS } from './file-lock.js'
import { createTranslateQueue } from './translate-queue.js'
import { createConcurrencyGate } from './concurrency-gate.js'
import { mergeUsage, readUsage, summarizeUsage, usagePathOf, writeUsage } from './usage.js'
import { planTranslation, translateDocumentToDisk, translationPathOf } from './translate-task.js'
import { isLocalTranslation, pendingForIncremental, readTranslation, sourceHashOf } from './translate.js'
import { MAX_MINERU_KEY_LENGTH, maskMineruKey, mineruKeyPath, readMineruKey, readMineruKeySync, writeMineruKey } from './mineru-config.js'
import { attachDocument, attachedDocumentIds, DEFAULT_SETTINGS, jobKindOf, PaperRepository, pruneStaleSelections, sessionDocumentIds, TRANSLATION_PROTOCOLS, TRANSLATION_SCOPES } from './storage.js'
import { plainInlineText } from './inline-html.js'
import { documentReferenceOf, titleFromBlocks, TRANSLATION_LANGUAGES } from './translate-prompts.js'
import { glossUsageKey, translateSelection } from './gloss.js'
import { buildGlossaryBlock, glossaryPathOf, MAX_GLOSSARY_ENTRIES, readGlossary, readGlossaryForWrite, removeEntry, upsertEntry, writeGlossary } from './glossary.js'
import { settingsError, translationScopeOf, validId } from './paper-preferences.js'
export { CONTEXT_BUDGET_MIN_BYTES, CONTEXT_BUDGET_MAX_BYTES } from './paper-preferences.js'
import { makeMark, readReaderStore, readReaderStoreForWrite, readerPathOf, READER_COLORS, resolveMarks, summarizeNotes, writeReaderStore } from './reader-store.js'
import { appendThread, answerThread, deleteThread, discussionPathOf, readDiscussion, readDiscussionForWrite, resolveThreads, writeDiscussion } from './discussion.js'
import { createBlockReader } from './block-cache.js'
import { createSerialTail } from './serial-tail.js'
import { effectiveMetadata, enrichMetadata } from './paper-metadata.js'
import { createMetadataResolver } from './metadata-enrichment.js'
import { paperOutput, publicPaperTool } from './tool-contract.js'
import { MAX_STEM_CHARS } from './rename.js'
import { buildMetadataConflictMessage, buildSelectionMessage } from './selection-message.js'
import { canPurge, DEFAULT_SORT, itemPathOf, libraryPathOf, MAX_CATEGORIES, moveCategory, normalizeItem, readItem, readLibrary, READ_STATUSES, removeCategory, renameCategory, setCategoryHidden, setCategoryPinned, setTrashed, setViewHidden, setViewPinned, onLibraryWrite, SORT_MODES, upsertCategory, VIEW_KEYS, writeItem, writeLibrary } from './library.js'
import { purgeDocument } from './purge.js'
import { readPdfMetadata } from './pdf-metadata.js'
import { bibliographyOf } from './bibliography.js'
import { createLibraryService } from './library-service.js'
import { renameAfterParse, renameDocument } from './rename-document.js'
import { articleName, typedName } from './next-rename.js'
import { pageImageCacheRoot, stemOf } from './store-paths.js'
import { parseOutlineFile } from './outline.js'
import { resolvePdfSource } from './source-resolver.js'
import { createParseExport } from './parse-export.js'
import { createTaskStore, summarizeTask } from './tasks.js'
import { parseJob } from './next-batches.js'
import { createJobFacade } from './job-facade.js'
import { createPdfAnalysisTool } from './pdf-analysis-tool.js'
import { createAnnotateTool } from './annotate-tool.js'
import { createLibraryTool } from './library-tool.js'
import { createReadTool } from './read-tool.js'
import { identifyDocument, identityRecordOf } from './tool-identity.js'
import { applyItemAction } from './item-ops.js'
import { SKIP_ITEM_WRITE, updateItemWithDocLock } from './item-write.js'
import { settleOrphanItems } from './item-settle.js'
import { createToolHost } from './tool-host.js'
import { createBibliographyService } from './bibliography-service.js'
import { createLibraryCatalog } from './library-catalog.js'
import { ActivationError, assertLegacyAllowed, boundRuntimeStore, readActivation, startActivation } from './next-activation.js'

export { pruneStaleSelections }

/**
 * 插件内部标识。**不要跟着 npm 包名改。**
 *
 * 🔴 它是 `runtimeRoot()` 的末段：数据落在 `$DSH_HOME/runtime/<这个值>/`。npm 包名是
 * `@li-canghai/dsh-paper`，而这个值保持 `dsh-paper` —— 改了它，插件就会去读一个不存在的新目录，
 * 用户既有的文献库、划线、译文、MinerU Key 全部`看不见`（旧目录还在，但没有任何代码去读）。
 * Cordis 只把它当 fiber 诊断与 logger 名用（`Plugin.name` 的注释），不参与模块解析，
 * 所以与包名不一致是合法的；已发布的 `dsh-archived-conversation` 就是同一种拆法。
 */
export const name = 'dsh-paper'
export const inject = ['sessionPersistence']
export const API_BASE = '/api/dsh-paper'

// Keep historical host fields available while exposing the guarded storage switch.
export const Config = z.object({
  storageNextDir: z.string().description('独立的新论文库目录；仅接受已初始化的 storage-next/7 库。'),
  storageNextFull: z.boolean().default(false).description('启用新库的完整 Paper_library、Paper_read、Paper_annotate、Paper_analysis 接线。仅在准备好独立 storageNextDir 后开启。'),
}).loose()
/** /usage 的明细条数上限：面板只画最近几条，全量返回会让批量翻译回一份几千条的 JSON。 */
const MAX_USAGE_RECORDS = 50
/** 单张导出图片的字节上限：一张几 MB 的原页图内联进 HTML 会让产物大到打不开。 */
const MAX_EXPORT_ASSET_BYTES = 2 * 1024 * 1024
/** 单篇导出最多内联几页原页图。50 页的论文全内联能到十几 MB，这里按页序取前若干页。 */
const MAX_EXPORT_PAGES = 12
/** 导出的原页图取 UI 那一档宽度（与阅读器同一渲染链，见 D49）。 */
const DEFAULT_PAGE_WIDTH = 1200

/** 扩展名 → MIME。导出内联用；认不出的一律当二进制流（浏览器仍会按内容嗅探）。 */
const EXPORT_IMAGE_TYPES = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.bmp', 'image/bmp'], ['.svg', 'image/svg+xml'],
])

function mimeOfPath(path) {
  return EXPORT_IMAGE_TYPES.get(extname(path).toLowerCase()) ?? 'application/octet-stream'
}

function runtimeRoot(config = {}) {
  if (typeof config.runtimeDir === 'string' && config.runtimeDir !== '') return config.runtimeDir
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'runtime', name)
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  })
}

function errorText(error) {
  return String(error?.message ?? error).slice(0, 500)
}

/**
 * 「整篇一块都没译出来」时的任务错误文案。
 *
 * 🔴 必须带**模型路由**与**块级的真实原因**。只说一句「翻译失败」，用户能做的只有再点一次
 * 同一个按钮；而看到「模型 minimax-code/X 没有返回任何文本」时，他知道该换模型。
 * 原因取自块上那条 error（translate.js 的批次失败文案 + 模型原始回复摘要）。
 *
 * @param {{stats?: object, blocks?: object[]}} outcome translateDocumentToDisk 的产物。
 * @param {{model?: {provider?: string, model?: string}}} [batch] 本次入队的批次。
 * @returns {string}
 */
export function translationFailureText(outcome, batch = {}) {
  const stats = outcome?.stats ?? {}
  const blocks = Array.isArray(outcome?.blocks) ? outcome.blocks : []
  const failed = Number.isInteger(stats.failed) ? stats.failed : blocks.filter(block => block?.status === 'failed').length
  const skipped = Number.isInteger(stats.skipped) ? stats.skipped : blocks.filter(block => block?.status === 'skipped').length
  const route = typeof batch?.model?.provider === 'string' && typeof batch?.model?.model === 'string'
    ? `${batch.model.provider}/${batch.model.model}`
    : '未指定模型'
  // 一个块都没译出来有两条路：全是 failed，或全是 skipped（表格结构校验不通过是主因）。
  // 后者 failed 是 0，照 failed 报会得到「0 个块全部翻译失败」这种自相矛盾的句子。
  if (failed === 0 && skipped > 0) {
    const skippedFirst = blocks.find(block => block?.status === 'skipped' && typeof block?.error === 'string' && block.error !== '')
    const head = `${skipped} 个块都跳过了，没有译出内容（模型 ${route}）`
    return skippedFirst === undefined ? head : `${head}：${skippedFirst.error}`
  }
  const first = blocks.find(block => block?.status === 'failed' && typeof block?.error === 'string' && block.error !== '')
  const head = `${failed} 个块全部翻译失败（模型 ${route}）`
  return first === undefined ? head : `${head}：${first.error}`
}

// 侧栏进度条口径:同一个文档会留下多条任务记录(重试把旧记录标成 retried,再建一条
// queued),所以只按 createdAt 取每个文档最新的一条来算。status 之外的取值(interrupted /
// retried)一律计入 blocked,由"全部重试"处理。
// readyDocumentIds 用来兜住批量导入的另一个坑:compact 会把终态任务裁到 MAX_TERMINAL_JOBS,
// 几百篇里先完成的那批已经没有任务记录可数,只按 jobs 算就会把"共 N"算少、百分比虚高。
// 会话仍关联且存在论文记录(解析完成才会产生)的，就按已完成补一条;已有任务记录的文档不重复计。
//
// kind 是后加的过滤维度,默认值让老调用点的口径一字不变。解析与翻译任务共用一个 documentId
// 命名空间,不过滤就会把翻译任务的 running 算进解析进度条——而两类任务的并发位是分开的,
// 数字叠加后两边都对不上。⚠️ readyDocumentIds 是解析侧的兜底(有论文记录即已完成),只在
// kind === "parse" 时展开;翻译任务另算,由调用方自己准备那一侧的兜底集合。
export function summarizeProgress(jobs = [], { readyDocumentIds = [], kind = 'parse' } = {}) {
  const newest = new Map()
  for (const job of [...jobs]
    .filter(job => jobKindOf(job) === kind)
    .sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))) {
    const key = job.documentId ?? job.id
    if (!newest.has(key)) newest.set(key, job)
  }
  if (kind === 'parse') {
    for (const documentId of readyDocumentIds) {
      if (!newest.has(documentId)) newest.set(documentId, { status: 'ready' })
    }
  }
  const counts = { finished: 0, running: 0, pending: 0, blocked: 0 }
  for (const job of newest.values()) {
    if (job.status === 'ready') counts.finished += 1
    else if (job.status === 'running') counts.running += 1
    else if (job.status === 'queued') counts.pending += 1
    else counts.blocked += 1
  }
  const total = newest.size
  return { total, ...counts, percent: total === 0 ? 0 : Math.round((counts.finished / total) * 100) }
}

const SELECTION_SWEEP_MIN_INTERVAL_MS = 10 * 60 * 1000
// 右栏「解析」Tab 一次能加多少篇:与批量注入同一个量级,再大就该分批点。
const MAX_PARSE_ADD = 500
// 批量重试(MCP 一样按量计费):一个文档只重排最新的一次,且限制单次请求的规模。
// 可重排的终态取自 resolver.js 的 RETRYABLE_JOB_STATUSES,与 retry() 的接受面同源。
const MAX_BATCH_RETRY = 200
const BATCH_RETRY_CONCURRENCY = 4
// 扫描文件夹后的逐篇入队:与批量重试同一口径——这一段只做哈希、analysis/便携结果探测和排队,
// 真正的解析由宿主级 worker 池(默认 4 路并发)按并发位跑,所以这里的并发只影响响应快慢。
const SCAN_ADD_CONCURRENCY = 4
// 失败清单只回传前若干条:整目录扫描可能上百篇,侧栏要的是"哪几篇没进去",不是全量转储。
const MAX_SCAN_FAILURES = 10
// 扫描授权的有效期与在库数量:够用户在选完目录后从容地点一次「开始解析」或一次「仍要扫描」，
// 又不会让一枚泄漏的凭据长期有效。
const SCAN_GRANT_TTL_MS = 15 * 60 * 1000
const MAX_SCAN_GRANTS = 32
// 批量注入/删除的单次上界:侧栏整目录扫描能留下几百张卡片,一次请求要把整批做完(只写一次
// 状态),但入参规模仍要有界——请求体 1 MiB 装得下,真正的代价是逐篇读 Markdown。
const MAX_BATCH_DOCUMENTS = 500
// 批量注入前的可注入性判定并发:每篇都要读一遍 Markdown 才知道能不能注入(与单篇时代同一口径)。
const BATCH_CHECK_CONCURRENCY = 8
// 失败明细只回传前若干条:整批可能几百篇,侧栏要的是"哪几篇没动",不是全量转储。
const MAX_BATCH_FAILURES = 10
// 一键翻译（D177）逐篇判定"这一篇还有没有待译的块"的并发。判定要读块列表与译文两份文件，
// 串行跑几百篇会让按钮按下去之后卡住不动；真正的翻译由队列按全局闸门放行，与这里无关。
const BATCH_TRANSLATE_CONCURRENCY = 4
// 记住的会话工作目录条数:只用于给系统选择窗口定初始位置,最旧的会话先丢,重开窗口不影响任何功能。
export const MAX_SESSION_CWDS = 64

/**
 * 把 `/selection` 与 `/delete` 的入参归一成去重后的 documentIds 数组。
 *
 * 单篇写法 `documentId` 保留:老侧栏与手工排障都还在用它;两种写法同时给出时宁可拒绝也不猜。
 */
function batchDocumentIds(body) {
  if (body.documentIds !== undefined && body.documentId !== undefined) return { error: 'documentId 与 documentIds 不能同时给出' }
  if (body.documentIds === undefined && body.documentId === undefined) return { error: '未选择论文' }
  const raw = body.documentIds !== undefined ? body.documentIds : [body.documentId]
  if (!Array.isArray(raw) || raw.length === 0) return { error: '未选择论文' }
  if (raw.length > MAX_BATCH_DOCUMENTS) return { error: `一次最多处理 ${MAX_BATCH_DOCUMENTS} 篇论文` }
  if (raw.some(id => !/^[a-f0-9]{64}$/.test(String(id ?? '')))) return { error: '论文 ID 无效' }
  return { ids: [...new Set(raw)] }
}

async function bodyOf(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') ?? '')) {
    const error = new Error('请求必须使用 application/json')
    error.status = 415
    throw error
  }
  const text = await request.text()
  const path = new URL(request.url).pathname
  const limit = path === API_BASE + '/bibliography-import' ? 16 * 1024 * 1024
    : path === API_BASE + '/citation-styles' ? 4 * 1024 * 1024 : 1024 * 1024
  if (text.length > limit) {
    const error = new Error('请求体过大')
    error.status = 413
    throw error
  }
  let value
  try { value = JSON.parse(text || '{}') } catch {
    const error = new Error('JSON 请求体无效')
    error.status = 400
    throw error
  }
  // 只收 JSON 对象：数组、字符串、null 会一路穿透到 `body.sessionId` 这类属性读取，抛 TypeError
  // 变成 500 并把整栈写进宿主日志——那是请求方能给宿主制造噪声的最短路径。
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    const error = new Error('请求体必须是 JSON 对象')
    error.status = 400
    throw error
  }
  return value
}

function sameOrigin(request) {
  const origin = request.headers.get('origin')
  if (!origin) return true
  try {
    // Connection uses dsh.internal for the URL after validating the original Host/Origin.
    const host = request.headers.get('host')
    const target = host ? new URL(`http://${host}`) : new URL(request.url)
    return new URL(origin).host === target.host
  } catch { return false }
}

function selectionView(state, sessionId) {
  const entry = state.selections[sessionId] ?? { desired: [], delivered: [] }
  return {
    documentIds: sessionDocumentIds(state, sessionId),
    desired: entry.desired ?? [],
    delivered: entry.delivered ?? [],
    deliveredUnavailable: entry.deliveredUnavailable ?? [],
  }
}

/**
 * A session id → working directory map with a bound.
 *
 * The dialogs open at the session's directory; entries only ever grow with the number of
 * distinct sessions this host has seen, so the oldest are dropped past the cap.
 */
function createSessionCwdStore(limit = MAX_SESSION_CWDS) {
  const cwds = new Map()
  return {
    remember(sessionId, cwd) {
      // Re-remembering refreshes the entry's position, so eviction drops the least
      // recently seen session rather than the least recently first-seen one.
      if (cwds.has(sessionId)) cwds.delete(sessionId)
      else if (cwds.size >= limit) cwds.delete(cwds.keys().next().value)
      cwds.set(sessionId, cwd)
    },
    get: sessionId => cwds.get(sessionId),
    size: () => cwds.size,
  }
}

/**
 * 以固定并发跑完一批条目,单个条目失败不影响其余,返回值按输入顺序给出
 * `{ ok: true, value }` / `{ ok: false, error }`。批量重试与批量扫描共用这一份,
 * 免得两处各自维护游标 + 补位逻辑。
 */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length)
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      try { results[index] = { ok: true, value: await worker(items[index]) } }
      catch (error) { results[index] = { ok: false, error: errorText(error) } }
    }
  }))
  return results
}

function createSweepScheduler({ minimumIntervalMs, ready, run, onError }) {
  let lastRunAt = 0
  let running = false
  return () => {
    if (running || Date.now() - lastRunAt < minimumIntervalMs) return
    lastRunAt = Date.now()
    running = true
    void (async () => {
      try {
        await ready
        await run()
      } catch (error) {
        onError(error)
      } finally {
        running = false
      }
    })()
  }
}

/**
 * 阅读器块里**按存在带上**的派生键。取值来自 splitBlocks，这里只是过一道白名单 ——
 * 基础五字段（id / type / page / sourceText / zh）在上面显式构造，其余按这张表放行。
 * 🔴 与 blocks.js 的 blockOf 成对：那边产出什么键，这边就得放行什么键，漏一个就是静默丢字段。
 * 🔴 `bbox` 必须在列（P21）：主栏原页的高亮框按它换算百分比。它一度不在这张表里 ——
 * 症状是「高亮一条都不显示」：客户端拿到 row.bbox 恒为 undefined，pageHighlights 恒为空数组，
 * 界面上不报任何错（CSS 补得再全也没有框可画）。漏字段这种错只有真机看得出来。
 */
const READER_BLOCK_KEYS = ['math', 'caption', 'html', 'footnote', 'imagePath', 'bbox', 'displayTitle']

/**
 * 一条笔记的长度上限（字符）。
 *
 * 笔记与划线同文件、同一次读写：一条失控的长笔记会把整个文件撑大，而 resolveMarks 每次
 * /reader 都要读它。10000 字符远超"一段批注"的实际需要，正常使用碰不到这条边界。
 */
const MAX_NOTE_LENGTH = 10000

/**
 * 读并切一篇论文的块列表。
 *
 * 读不到（老产物没有 contentPath、文件被删）、JSON 坏、顶层不是数组，一律按「这篇没有块列表」
 * 返回 —— 与 translate-task.js 的 blocksOfDocument 同一口径，不把一次坏读变成整篇打不开。
 *
 * @param {string} contentPath portable.js 的 documentPaths 给出的绝对路径。
 * @returns {Promise<{blocks: object[], notice: string}>} notice 非空即"为什么没有块"。
 */
const readerBlocksOf = createBlockReader()

/**
 * 把译文合并进块：**块顺序与字段一律以块列表为准**，译文只贡献一个 `zh`。
 *
 * 译文的键集与块列表不是包含关系：增量翻译只写这一次翻的块，块列表变过之后还会留下
 * 旧 id 的条目。所以只按键取译文，取不到就是空串 —— 不因为译文里有块列表没有的 id
 * 就凭空多出一个块（那会让阅读器渲染出正文里不存在的段落）。
 *
 * @param {object[]} blocks splitBlocks 的产物。
 * @param {object|null} translation readTranslation 的结果（可能为 null）。
 * @returns {object[]} 阅读器要的块，顺序与入参一致。
 */
function mergeReaderBlocks(blocks, translation) {
  // 块 id 由「页码 + 页内同类型序号」派生，低页在前；跨页重复 id 在原理上不可能，兜底取先出现的那条。
  const translationsById = new Map()
  for (const entry of Array.isArray(translation?.blocks) ? translation.blocks : []) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.id !== 'string' || translationsById.has(entry.id)) continue
    translationsById.set(entry.id, entry)
  }
  return (Array.isArray(blocks) ? blocks : []).map(block => {
    const translation = translationsById.get(block.id)
    const stale = typeof translation?.sourceHash === 'string' && translation.sourceHash !== sourceHashOf(block)
    const view = { id: block.id, type: block.type, page: block.page, sourceText: block.sourceText,
      zh: !stale && typeof translation?.zh === 'string' ? translation.zh : '' }
    if (stale) view.translationStale = true
    if (block.level !== undefined) view.level = block.level
    for (const key of READER_BLOCK_KEYS) {
      if (block[key] !== undefined) view[key] = block[key]
    }
    return view
  })
}

/**
 * 两侧**折掉空白后**逐字相等。
 *
 * 只服务「整段选区」这一个判断：PDF 原页的 group.text 在行与行之间补了空格，而选区那侧
 * （或 DOM 的 textContent）一个分隔符都没有，同一个覆盖范围在两侧差着几个空格。
 */
function sameIgnoringSpace(left, right) {
  const squeeze = value => String(value ?? '').replace(/[\s\u00ad\u200b\u200c\u200d\ufeff]+/gu, '')
  const a = squeeze(left)
  return a !== '' && a === squeeze(right)
}

/** 日志里的文档 id 截断：state 记录可能来自手工改过的文件，不能拿它拼无上限的日志行。 */
function truncateForLog(value, max = 64) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function registerPaperTools(ctx, tools, root, legacy = false, runLegacyOperation = operation => operation()) {
  const paperTools = tools.map(tool => {
    const value = publicPaperTool(tool, root)
    if (!legacy) return value
    const execute = value.execute
    value.execute = async function (args, exec) {
      return runLegacyOperation(async () => {
        assertLegacyAllowed(root)
        return execute.call(this, args, exec)
      })
    }
    return value
  })
  ctx.inject(['tools'], toolsCtx => {
    const disposers = []
    try {
      for (const tool of paperTools) disposers.push(toolsCtx.tools.register(tool))
    } catch (error) {
      for (const dispose of disposers.reverse()) if (typeof dispose === 'function') dispose()
      throw error
    }
  })
}

// A durable binding retires the old store, but does not prove the new Host was loaded.
function activationStatus(root) {
  const binding = readActivation(root)
  return json(binding.state === 'active' ? { ...binding, configPending: true } : binding)
}

async function reconcileActivation(ctx, binding) {
  try {
    const editor = ctx.get('configEditor'), entry = ctx.fiber?.entry
    if (entry === undefined || typeof editor?.edit !== 'function') throw new Error('Configuration unavailable')
    await editor.edit(entry, current => ({ ...current, storageNextDir: binding.targetRoot, storageNextFull: true,
      ...(current.storageNextReader === false && { storageNextReader: true }),
      ...(current.storageNextAnalysis === false && { storageNextAnalysis: true }),
    }))
    return json(binding)
  } catch {
    return json({ error: '新库迁移已提交；配置重载未完成。请刷新或重试启用新库，旧库已永久停止。',
      code: 'ACTIVATION_CONFIG_RECONCILE_FAILED', state: 'active', committed: true, targetRoot: binding.targetRoot }, 503)
  }
}

function registerActivationStatus(ctx, root, binding, loaded) {
  function currentBinding() {
    const current = readActivation(root)
    if (current.state !== 'active' || current.targetRoot !== binding.targetRoot || current.attempt.id !== binding.attempt.id) {
      throw Object.assign(new Error('迁移绑定已改变，请重新加载。'), { code: 'ACTIVATION_BINDING_CHANGED' })
    }
    return current
  }
  ctx.inject(['connection'], scope => {
    scope.connection.fetch.register({ path: API_BASE + '/storage-activation', methods: ['GET'], requestBody: 'buffered',
      fetch(request) {
        if (!sameOrigin(request)) return json({ error: '拒绝跨源请求', code: 'CROSS_ORIGIN' }, 403)
        // An independently configured store must never offer to migrate another library.
        if (binding.state !== 'active') return json({ state: 'standalone' })
        try { return json({ ...currentBinding(), configPending: !loaded }) }
        catch (error) { return json({ error: errorText(error), code: error.code ?? 'ACTIVATION_STATUS_FAILED' }, 409) }
      } })
    if (binding.state !== 'active') return
    scope.connection.fetch.register({ path: API_BASE + '/storage-activation/start', methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        if (request.method !== 'POST') return json({}, 405)
        if (!sameOrigin(request)) return json({ error: '拒绝跨源请求', code: 'CROSS_ORIGIN' }, 403)
        try {
          const current = currentBinding()
          // A retry may reach the already reloaded instance. Never restart it or import again.
          return loaded ? json(current) : reconcileActivation(ctx, current)
        } catch (error) { return json({ error: errorText(error), code: error.code ?? 'ACTIVATION_STATUS_FAILED' }, 409) }
      } })
  })
}

function configuredSdk(config) {
  return mineruSdkConfig({
    // 路径要拼到文件本身:readMineruKeySync 收的是 mineru.json,不是 runtime 目录。
    secret: readMineruKeySync(mineruKeyPath(runtimeRoot(config))),
    command: config.mineruCommand,
  })
}

/**
 * 供插件详情页的模型选择器用（D72 / D216）。
 *
 * 🔴 客户端半碰不到 `ctx.llm`，所以「有哪些 provider、哪些模型、各自有几档推理强度」
 * 只能由宿主这边列。形状对齐宿主客户端模型选择器读的目录快照：provider 带显示名，
 * 模型带自己的力度档位 —— 那个组件**只在模型真的声明了档位时**才画「推理强度」那一格，
 * 所以档位必须现取（`resolveModelInfo`），不能糊一个空表。
 *
 * 取不到 llm 服务时返回空目录 + default:null，前端按「没有可选模型」渲染，不报错。
 */
async function translationModelsView(ctx) {
  const providers = []
  const failures = []
  let llm
  try { llm = ctx.get('llm') } catch { /* 组合里没有 llm：下面按空目录收口 */ }
  const listed = typeof llm?.listProviders === 'function' ? (llm.listProviders() ?? []) : []
  for (const provider of listed) {
    const id = typeof provider === 'string' ? provider : provider?.id
    if (typeof id !== 'string' || id === '') continue
    const name = typeof provider?.name === 'string' && provider.name !== '' ? provider.name : id
    let owned
    try {
      owned = typeof llm?.listModels === 'function' ? (await llm.listModels(id)) ?? [] : []
    } catch (error) {
      // 一家 provider 列不出来不拖垮整张表：选择器会把失败行摆出来并给重试。
      failures.push({ id, name, message: errorText(error) })
      continue
    }
    const models = []
    const entries = []
    const seen = new Set()
    for (const model of Array.isArray(owned) ? owned : []) {
      const modelId = typeof model?.id === 'string' ? model.id : ''
      if (modelId === '' || seen.has(modelId)) continue
      seen.add(modelId)
      entries.push({ id: modelId, name: typeof model?.name === 'string' && model.name !== '' ? model.name : modelId })
    }
    const ladders = await Promise.all(entries.map(entry => reasoningLadderOf(llm, id, entry.id)))
    entries.forEach((entry, index) => {
      const ladder = ladders[index]
      models.push(ladder === undefined ? entry : { ...entry, reasoning: ladder })
    })
    if (models.length > 0) providers.push({ id, name, models })
  }
  let fallback = null
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection !== null && typeof selection === 'object' && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      fallback = { provider: selection.provider, model: selection.model }
    }
  } catch { /* 取不到就只给空目录 */ }
  // 目标语言选项也在这里下发：客户端不抄一份白名单，免得两边漂移（D140）。
  return { providers, failures, default: fallback, languages: TRANSLATION_LANGUAGES }
}

/**
 * 一个模型声明的推理档位（D216）。
 *
 * 🔴 只有适配器**明确给出**档位时才返回；取不到（适配器
 * 抛错、模型不声明）一律 undefined —— 让选择器干脆不画那一格，而不是画一个空列表让人
 * 点了发现没得选。空列表与「没有力度这回事」在界面上必须是同一件事。
 */
async function reasoningLadderOf(llm, provider, model) {
  try {
    const reasoning = (await llm.resolveModelInfo(provider, model))?.reasoning
    const efforts = (Array.isArray(reasoning?.efforts) ? reasoning.efforts : [])
      .filter(effort => typeof effort?.id === 'string' && effort.id !== '')
      .map(effort => ({ id: effort.id, name: typeof effort?.name === 'string' && effort.name !== '' ? effort.name : effort.id }))
    if (efforts.length === 0) return undefined
    return {
      efforts,
      ...(typeof reasoning?.defaultEffort === 'string' && reasoning.defaultEffort !== ''
        ? { defaultEffort: reasoning.defaultEffort }
        : {}),
    }
  } catch { return undefined }
}

// The key stays at its original runtime path, outside both databases and the journal.
function preferenceRoutes(ctx, config, backend) {
  const mineruKeyFile = mineruKeyPath(runtimeRoot(config))
  const mineruKeyView = async () => {
    const key = await readMineruKey(mineruKeyFile)
    return { configured: key !== '', maskedKey: maskMineruKey(key) }
  }
  const glossaryView = payload => ({ entries: payload.entries, limit: MAX_GLOSSARY_ENTRIES })
  const probe = typeof config.probeRenderer === 'function' ? config.probeRenderer : probeRenderer
  return async function handle(request, url, rest, body) {
    if (request.method === 'GET') {
      if (rest === '/settings') return json({ settings: await backend.settings() })
      if (rest === '/mineru-key') return json(await mineruKeyView())
      if (rest === '/renderer-status') return json(await probe({ command: config.mineruCommand }))
      if (rest === '/glossary') return json(glossaryView(await backend.glossary()))
      if (rest === '/translate-models') return json(await translationModelsView(ctx))
      return
    }
    // 一键装依赖（见 docs/DECISIONS.md D33 后续修订）。**这是本插件唯一会执行安装的地方**，只认服务端白名单 id：
    // 走统一 bodyOf（JSON 对象、1 MiB 上限、Content-Type 校验），不再自行 request.json()。已启动的安装不被 dispose 中止。
    if (request.method === 'POST' && rest === '/install-dependency') {
      const id = typeof body?.id === 'string' ? body.id : ''
      const runInstall = typeof config.installDependency === 'function' ? config.installDependency : installDependency
      const outcome = await runInstall({ id })
      const status = await probe({ command: config.mineruCommand })
      return json({ ...outcome, status })
    }
    if (request.method === 'POST' && rest === '/mineru-key') {
      // 空串是"清除"而不是缺省:清除与没带 key 必须区分得开。
      if (typeof body.key !== 'string') return json({ error: 'key 必须是字符串' }, 400)
      if (body.key.length > MAX_MINERU_KEY_LENGTH) return json({ error: `key 长度不能超过 ${MAX_MINERU_KEY_LENGTH}` }, 400)
      await writeMineruKey(mineruKeyFile, body.key)
      return json(await mineruKeyView())
    }
    if (request.method === 'POST' && rest === '/settings') {
      const error = settingsError(body)
      if (error) return json({ error }, 400)
      return json({ settings: await backend.updateSettings(body) })
    }
    if (request.method === 'POST' && rest === '/glossary') {
      return backend.editGlossary((current, save) => {
        if (body.action === 'remove') {
          if (typeof body.source !== 'string' || body.source.trim() === '') return json({ error: '要删除的术语不能为空' }, 400)
          return save(removeEntry(current, body.source), glossaryView)
        }
        if (body.action !== undefined && body.action !== 'upsert') return json({ error: '术语表操作必须是 upsert 或 remove' }, 400)
        if (typeof body.source !== 'string' || body.source.trim() === '') return json({ error: '原词不能为空' }, 400)
        if (typeof body.target !== 'string' || body.target.trim() === '') return json({ error: '指定译法不能为空' }, 400)
        // 条目数上限在 upsertEntry 里按**是否新增**判定：已经满了但改的是既有条目仍然放行，
        // 否则用户会陷入"表满了，连改一个错别字都改不了"的死结。
        const next = upsertEntry(current, { source: body.source, target: body.target })
        if (current.entries.length >= MAX_GLOSSARY_ENTRIES && !current.entries.some(entry =>
          entry.source.toLowerCase() === body.source.replace(/\s+/g, ' ').trim().toLowerCase())) {
          return json({ error: `术语表最多 ${MAX_GLOSSARY_ENTRIES} 条，请先删除不用的条目` }, 400)
        }
        return save(next, glossaryView)
      })
    }
  }
}

async function editMarks(body, current, pageFor, save) {
  const marks = [...current]
  // 一组划线 = 一次跨块选择（D46）。组上的动作作用于**整组**：用户看到的是一次选择，
  // 不是 N 条碎片，所以删除/改笔记都不该留下半截。
  const groupIdsOf = id => {
    const mark = marks.find(mark => mark?.id === id)
    const groupId = typeof mark?.groupId === 'string' ? mark.groupId : ''
    if (groupId === '') return [id]
    return marks.filter(mark => mark?.groupId === groupId).map(mark => mark?.id)
  }
  if (body.action === 'remove') {
    if (typeof body.id !== 'string' || body.id === '') return json({ error: '要删除的划线 ID 无效' }, 400)
    const doomed = new Set(groupIdsOf(body.id))
    const kept = marks.filter(mark => !doomed.has(mark?.id))
    if (kept.length === marks.length) return json({ error: '划线不存在' }, 404)
    const saved = await save(kept)
    return json({ ...saved })
  }
  if (body.action === 'update') {
    if (typeof body.id !== 'string' || body.id === '') return json({ error: '划线 ID 无效' }, 400)
    if (!READER_COLORS.includes(body.color) || typeof body.note !== 'string') return json({ error: '划线颜色或笔记无效' }, 400)
    const targets = new Set(groupIdsOf(body.id))
    const found = marks.some(mark => targets.has(mark?.id))
    if (!found) return json({ error: '划线不存在' }, 404)
    for (let index = 0; index < marks.length; index += 1) {
      if (!targets.has(marks[index]?.id)) continue
      marks[index] = { ...marks[index], color: body.color, note: body.note.slice(0, MAX_NOTE_LENGTH) }
    }
    const saved = await save(marks)
    return json({ ...saved })
  }
  if (body.action === 'note') {
    if (typeof body.id !== 'string' || body.id === '') return json({ error: '划线 ID 无效' }, 400)
    if (typeof body.note !== 'string') return json({ error: '笔记必须是字符串' }, 400)
    const targets = new Set(groupIdsOf(body.id))
    const found = marks.some(mark => targets.has(mark?.id))
    if (!found) return json({ error: '划线不存在' }, 404)
    // 只换 note，其余字段（含锚点）一律原样 —— 改笔记绝不能让划线换位置。
    // 组上一处笔记就是整组那一份（面板合并显示），所以整组一起换。
    for (let index = 0; index < marks.length; index += 1) {
      if (!targets.has(marks[index]?.id)) continue
      marks[index] = { ...marks[index], note: body.note.slice(0, MAX_NOTE_LENGTH) }
    }
    const saved = await save(marks)
    return json({ ...saved })
  }
  if (body.action !== undefined && body.action !== 'add') return json({ error: '划线操作必须是 add / remove / note / update' }, 400)
  // 🔴 一次跨块拖选 = **一组**划线（D46）：同一次写入里逐段落盘，共用 uid。
  // 不拆成 N 次请求 —— 拆开至少要处理「前两条成了、第三条失败」这种半截状态，
  // 而这里本来就在同一把论文写锁里。
  const segments = Array.isArray(body.segments)
    ? body.segments.filter(segment => segment !== null && typeof segment === 'object'
      && typeof segment.blockId === 'string' && segment.blockId !== ''
      && typeof segment.quote === 'string' && segment.quote.trim() !== '')
    : []
  if (segments.length > 0) {
    if (typeof body.sourceLanguage !== 'undefined' && !['source', 'translation'].includes(body.sourceLanguage)) return json({ error: 'PDF 标注语言无效' }, 400)
    if (body.pdfPage !== undefined && (!Number.isSafeInteger(body.pdfPage) || body.pdfPage < 1)) return json({ error: 'PDF 页码无效' }, 400)
    const native = body.pdfPage !== undefined ? await pageFor(body.pdfPage) : null
    for (const segment of segments) {
      // 与单段同一条校验：PDF 标注必须确实存在于原页那一段的文字里。
      if (native === null) continue
      if (!pdfQuoteInText(pdfBlockText(native.groups, segment.blockId), segment.quote)) return json({ error: '选区与 PDF 原页文字不符，请重新选择' }, 400)
    }
    const groupId = randomUUID()
    const created = segments.map(segment => makeMark({
      blockId: segment.blockId,
      quote: segment.quote,
      prefix: segment.prefix,
      suffix: segment.suffix,
      color: body.color,
      // 笔记挂在组上：每段各存一份，面板按组合并后只显示一次（改一处即改全组）。
      note: body.note,
      // 逐段译文：每段各存自己那段（D46）。
      gloss: segment.gloss,
      sourceLanguage: body.sourceLanguage,
      pdfPage: body.pdfPage,
      groupId,
    }))
    marks.push(...created)
    const saved = await save(marks)
    return json({ ...saved, added: created[0]?.id, groupId })
  }
  if (typeof body.blockId !== 'string' || body.blockId === '') return json({ error: '划线的段落 ID 无效' }, 400)
  if (body.pdfPage !== undefined) {
    if (!Number.isSafeInteger(body.pdfPage) || body.pdfPage < 1 || body.sourceLanguage !== 'source') return json({ error: 'PDF 标注页码或语言无效' }, 400)
    const native = await pageFor(body.pdfPage)
    if (typeof body.quote !== 'string' || !body.quote.trim() || !pdfQuoteInText(pdfBlockText(native.groups, body.blockId), body.quote)) return json({ error: '选区与 PDF 原页文字不符，请重新选择' }, 400)
  }
  const mark = makeMark({
    blockId: body.blockId,
    quote: body.quote,
    prefix: body.prefix,
    suffix: body.suffix,
    color: body.color,
    note: body.note,
    // 选区即时释义（D160）：条上那一行译文随这条划线一起落盘。客户端不给就是空串
    // （老版本、或用户没等它译出来就划了），readResolve 一律降级成"这条没有释义"。
    gloss: body.gloss,
    sourceLanguage: body.sourceLanguage,
    pdfPage: body.pdfPage,
  })
  marks.push(mark)
  const saved = await save(marks)
  return json({ ...saved, added: mark.id })
}

/**
 * 随包自带的中文字体分片目录（D207）。
 *
 * `lib/fonts/` 与 `lib/index.js` 是**同一个发布包里的兄弟目录**，所以用
 * `import.meta.url` 反推而不是 `process.cwd()` —— 后者是宿主进程的工作目录，
 * 与插件包在哪毫无关系。桌面端把插件装在 `~/.dsh/profiles/<面>/local-plugins/<名>/`，
 * 开发目录则指向仓库里那份，两种部署都靠这条相对关系找到字体。
 */
function bundledFontDir() {
  try {
    return fileURLToPath(new URL('./fonts', import.meta.url))
  } catch {
    // 拿不到自身 URL 的打包形态（罕见）：返回空串，路由回 503。
    // 字体缺席只会让正文落到系统字体，绝不阻塞阅读。
    return ''
  }
}

/**
 * 一页的「原页数据」：文字层 + 段落归属，附带裁边后的画布。
 *
 * 🔴 画布**必须与页面图同源**。两者各自去问 helper 会撞上先后顺序的问题（图先到、画布还没
 * 算出来，那一帧的选字层就按满页铺，等画布回来再跳一下）。这里先取画布（渲染器命中缓存时
 * 只读盘上的 canvas.json），再据此平移坐标 —— 一次请求里两件事用同一份画布。
 */
async function nativePage(document, page, crop, readerPages, options, group) {
  const native = await readPdfPage({ documentId: document.id, pdfPath: document.pdfPath, page }, options)
  let canvas = null
  if (crop === true) {
    try {
      canvas = await readerPages.canvas({ documentId: document.id, pdfPath: document.pdfPath }, page)
    } catch {
      // 渲染不可用（uvx 缺失 / 超时）不该让文字层也读不出来：退回满页坐标，
      // 与页面图那条 503 降级是同一口径 —— 少一层裁边，不少一次阅读。
      canvas = null
    }
  }
  // 段落归属按满页口径算，再把结果整体换算到画布上（顺序反了匹配判据会失真）。
  const base = { page: native.page, pageCount: native.pageCount, width: native.width, height: native.height }
  const positioned = cropPdfGroups(base, await group(native), canvas)
  return { ...base, width: positioned.width, height: positioned.height,
    hasText: native.words.length > 0, canvas: positioned.canvas, groups: positioned.groups }
}

async function pdfInfo(config, path, signal) {
  const read = typeof config.readPdfMetadata === 'function' ? config.readPdfMetadata : readPdfMetadata
  try { return await read(path, { signal }) } catch (error) {
    signal?.throwIfAborted()
    return null // Optional Info dictionary: the first suitable heading is still usable.
  }
}

// Dispatch only a host-resolved PDF path, never shell input. Windows file association
// handles spaces without cmd /c start's quote stripping.
function launchPdf(pdfPath) {
  return new Promise((resolve, reject) => {
    const child = spawn('rundll32', ['url.dll,FileProtocolHandler', pdfPath], { stdio: 'ignore', detached: true })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

/**
 * 把一条边注提问投递进当前会话。
 *
 * 🔴 **必须用 `followup`，不能用 `inject`。** 宿主 `packages/core/agent/README.md:47` 写得很清楚：
 * `inject` 是 "without waking the driver" —— 它把消息挂进下一步的上下文，但**不唤醒**驱动。
 * 用户提问之后如果没有下一条消息，这条提问就永远躺在收件箱里，agent 不会作答。
 * `followup` 排队一个独立的后续轮次并唤醒驱动，这才是"提问 → 得到回答"的语义。
 *
 * 拿不到 agent（会话没在跑、宿主没有 agents 服务）时**不抛错**：提问已经落盘，
 * 面板上看得见，返回一句原因让用户知道"这条还没送出去"。把它变成 500 会让用户
 * 以为提问丢了 —— 而它并没有。
 *
 * @param {string} sessionId 当前会话。
 * @param {object} message 注入消息（buildSelectionMessage / buildMetadataConflictMessage 的产物）。
 * @returns {{delivered: boolean, reason?: string}}
 */
function deliverToSession(ctx, sessionId, message) {
  // 与 llm / attachments 同口径：可选服务用 ctx.get 惰性取，不上 inject ——
  // 写进 inject 会让没有 agents 服务的宿主整个插件加载失败。
  const agents = ctx.get?.('agents')
  if (typeof agents?.get !== 'function') return { delivered: false, reason: '宿主没有 agents 服务，提问只留在面板里' }
  const agent = agents.get(sessionId)
  if (agent === undefined || agent === null) return { delivered: false, reason: '当前会话没有在跑的 agent，提问只留在面板里' }
  if (typeof agent.followup !== 'function') return { delivered: false, reason: '当前 agent 不接受后续消息，提问只留在面板里' }
  agent.followup(message)
  return { delivered: true }
}

function deliverConflict(ctx, body, document, enrichment) {
  // 三种「有东西要决定」都算：字段级冲突、版本级冲突（预印本 ↔ 正式出版，常常没有
  // 字段级 conflicts）、以及只有候选（没有一条题名完全一致，要判断哪条是同一篇）。
  const hasConflicts = Array.isArray(enrichment?.conflicts) && enrichment.conflicts.length > 0
  const hasCandidates = Array.isArray(enrichment?.candidates) && enrichment.candidates.length > 0
  if (!hasConflicts && enrichment?.status !== 'version-conflict' && !hasCandidates) {
    return json({ delivered: false, reason: '这篇论文当前没有书目冲突，无需交给 AI' })
  }
  const message = buildMetadataConflictMessage({
    document,
    conflicts: enrichment.conflicts,
    proposed: enrichment.proposed,
    candidates: enrichment.candidates,
    sources: enrichment.sources,
    queryIdentifier: enrichment.queryIdentifier,
  })
  const delivery = deliverToSession(ctx, body.sessionId, message)
  return json({ delivered: delivery.delivered, reason: delivery.reason,
    conflicts: Array.isArray(enrichment.conflicts) ? enrichment.conflicts.length : 0,
    candidates: hasCandidates ? enrichment.candidates.length : 0 })
}

async function glossSelection({ request, body, block, reference, nativeContext, marks, writeParallel,
  settings, model, llm, glossary, gate, record }) {
  const glossQuote = plainInlineText(body.quote), blockId = body.blockId
  let sourceContext = nativeContext || plainInlineText(block?.sourceText ?? '')
  let counterpart = ''
  // counterpart 属于哪一侧。对齐分支里由 fromSource 定；非对齐分支留空（那时没有 counterpart）。
  let counterpartKind
  let selectedContext = ''
  if (body.align === true) {
    const mark = marks.find(m => m.id === body.markId && m.blockId === blockId && plainInlineText(m.quote) === glossQuote)
    if (!mark) return json({reason:'no-match',error:'划线已删除或改变'})
    selectedContext = plainInlineText((mark.prefix ?? '') + mark.quote + (mark.suffix ?? ''))
    const source = nativeContext || plainInlineText(block?.sourceText ?? ''), translated = plainInlineText(block?.zh ?? '')
    if (!source || !translated || !glossQuote.trim()) return json({reason:'no-match'})
    // Anchor against the selected language; the model must copy from the other one.
    // 🔴 原页那侧（source 来自 group.text）与选中串的行接缝口径不同，必须走
    // pdfQuoteInText 的空白无关比较，理由与 /marks 的校验完全一样：group.text 在
    // 行与行之间补一个空格，而 DOM 的 textContent 一个分隔符都没有。用裸 includes
    // 时，PDF 原页上的跨行选区一律判 no-match —— 界面报「另一语言暂未定位」，
    // 而两侧的文字其实都在。译文那侧是同一份 plainInlineText 产物，照旧精确比较。
    const inSource = pdfQuoteInText(source, glossQuote), inTranslation = translated.includes(glossQuote)
    const fromSource = mark.sourceLanguage === 'source' ? true : mark.sourceLanguage === 'translation' ? false : inSource
    if (!mark.sourceLanguage && inSource && inTranslation) return json({reason:'already-matched'})
    if (fromSource ? !inSource : !inTranslation) return json({reason:'no-match'})
    sourceContext = fromSource ? source : translated
    counterpart = fromSource ? translated : source
    counterpartKind = fromSource ? 'translation' : 'source'
    if (Math.max(sourceContext.length,counterpart.length) > 60000) return json({reason:'no-match',error:'段落过长，未执行自动匹配'})
    // 🔴 **整段选区不需要模型**：模型那一档要它「从译文里挑最短的唯一连续子串」，而选区
    // 覆盖整段时正确答案就是**整段译文**，没有任何可挑的余地。实测 ResNet 第 2 页
    // p2-p2：用户在 PDF 原页上从头划到尾（693 字，折空白后与 group.text 的 589 字全等），
    // 模型被问了两次都只回 6–9 个 token（输出 NONE 一类），验收的 indexOf 必然落空，
    // 界面报「另一语言暂未定位」—— 两侧的文字其实都在，而且一一对应。
    // 判据用折空白后的相等：group.text 在行接缝补了空格，选区那侧没有。
    if (fromSource ? sameIgnoringSpace(source, glossQuote) : sameIgnoringSpace(translated, glossQuote)) {
      return writeParallel(counterpart, sourceContext, counterpart)
    }
  }
  // counterpart 是哪一侧这里**确定知道**（对齐分支按 fromSource 赋值），
  // 传下去就不必让 gloss.js 靠字符统计去猜 —— 猜错的代价见 counterpartLanguage 的说明。
  const outcome = await translateSelection({
    quote: glossQuote,
    context: sourceContext,
    counterpart,
    counterpartKind,
    selectedContext,
    reference,
    targetLanguage: settings?.translationLanguage,
  }, {
    llm, model, glossary, gate: isLocalTranslation(model) ? undefined : gate,
    signal: request.signal,
    // 与整篇翻译同一条透传：释义同样打给同一条线路，opencode-go 靠它发会话头。
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
  })
  if (outcome.usage !== undefined) record(outcome.usage)
  if (body.align === true && outcome.ok) return writeParallel(outcome.zh, sourceContext, counterpart)
  if (outcome.ok) return json({ zh: outcome.zh })
  // 失败一律 200 + 结构化 reason：条上那一行要显示「说明 + 重试」，而 HTTP 错误会被
  // 客户端渲染成红字 —— 释义失败不该让整篇正文顶着一条红色告警。
  return json({ reason: outcome.reason, error: outcome.error })
}

function nextPaperRoutes(store, host, config, ctx, legacy, gate, originals) {
  const viewer = createConcurrencyGate(1)
  return async (request, url, path, body) => {
    const id = body?.documentId ?? url.searchParams.get('documentId')
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) return json({ error: '论文 ID 无效' }, 400)
    const row = store.get(id)
    if (!row) return json({ error: '论文不存在' }, 404)
    if (path === '/item') return json({ documentId: id, item: row.item, version: row.version })
    const pageFor = async (page, crop = false) => {
      if (!Number.isSafeInteger(page) || page < 1) throw Object.assign(new Error('PDF 页码无效'), { status: 400 })
      if (row.kind === 'bibliography') throw Object.assign(new Error('没有 PDF 原件'), { status: 404 })
      const original = await host.verifyOriginal(row)
      if (!original.ok) throw Object.assign(new Error(original.reason), { status: 409 })
      return nativePage({ ...row, id: row.pdfDigest ?? row.id }, page, crop, host.page, { pageCacheMaxBytes: host.page.pageCacheMaxBytes, cacheDir: pageImageCacheRoot(store.root), command: config.mineruCommand },
        native => store.withReader(id, reader => {
          if (reader.version !== row.version) throw new Error('Storage version conflict')
          return pdfPageGroups(native, reader.byPage(page))
        }))
    }
    if (path === '/pdf-page') {
      const requested = url.searchParams.get('pdfVersion')
      if (requested !== null && requested !== (row.pdfDigest ?? row.id)) return json({ error: 'PDF 已变更' }, 409)
      try { return json({ ...await pageFor(Number(url.searchParams.get('page') ?? 1), url.searchParams.get('crop') === '1'), pdfVersion: row.pdfDigest ?? row.id }) }
      catch (error) {
        if (error.status || error.message?.includes('Storage version conflict')) throw error
        return json({ error: 'PDF 文字层暂不可用' }, 503)
      }
    }
    if (body?.version !== undefined && body.version !== row.version) return json({ error: '论文已变更，请刷新后再试。' }, 409)
    if (path === '/reader-info') {
      const owner = url.searchParams.get('sessionId')
      if (!validId(owner) || row.item.trashed) return json({ error: '论文或会话不可用' }, 400)
      const info = { injected: store.isSelected(owner, id), version: row.version }
      if (url.searchParams.has('context')) {
        const context = store.withReader(id, reader => {
          if (reader.version !== Number(url.searchParams.get('version'))) throw new Error('Storage version conflict')
          const mode = url.searchParams.get('context')
          const result = {}
          if (mode !== 'references') {
            const notes = reader.annotations()
            const ids = new Set([...notes.marks, ...notes.threads].map(note => note.blockId))
            const anchored = reader.anchored(ids)
            const merged = mergeReaderBlocks(anchored, reader.translation(anchored))
            result.marks = resolveMarks(notes, merged)
            result.threads = resolveThreads(notes, merged)
          }
          if (mode !== 'annotations') result.references = reader.specials().map(b =>
            b.type === 'references' ? { id: b.id, type: b.type, sourceText: b.sourceText } : { id: b.id, type: b.type, math: { tag: b.math?.tag } })
          return result
        })
        if (!context) return json({}, 404)
        Object.assign(info, context)
      }
      if (url.searchParams.has('notes')) {
        const offset = Number(url.searchParams.get('offset') ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0) return json({}, 400)
        Object.assign(info, store.withReader(id, reader => reader.notePage(offset)))
      }
      return json(info)
    }
    if (row.item.trashed && ['/gloss','/select-ask','/mirror','/metadata-conflict-ask'].includes(path)) return json({}, 404)
    if (path === '/mirror') {
      const targetRoot = row.sourceDir
      if (!targetRoot || !isAbsolute(targetRoot)) return json({ error: '请先绑定论文的源文件夹。' }, 400)
      const insideStorage = file => [store.root, legacy].some(root => isWithin(root, resolve(file)))
      if (insideStorage(targetRoot)) return json({ error: '不能写入运行目录' }, 400)
      const assets = store.markdownAssets(id)
      if (!assets) return json({ mirrored: false, reason: 'no-markdown' })
      const stem = stemOf(basename(row.sourcePdfPath || row.originalPdfName || row.pdfName))
      const result = await mirrorMarkdown({ targetRoot, stem, bundle: { ...assets, insideStorage, claim() {
        if (store.get(id)?.version !== row.version) throw new Error('Storage version conflict')
      } } })
      return json({ ...result, mirrored: !result.unchanged, reason: result.unchanged ? 'unchanged' : undefined, sourceDir: targetRoot })
    }
    if (path === '/metadata-conflict-ask') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      const { enrichment } = await host.handlers.get('metadata')(metadataRequest({ documentId: id, enrich: true, identifier: body.identifier || undefined }))
      if (store.get(id)?.version !== row.version) return json({ error: '书目已更新，请重新核对。' }, 409)
      return deliverConflict(ctx, body, row, enrichment)
    }
    if (path === '/gloss' || path === '/select-ask') {
      if (typeof body.quote !== 'string' || !body.quote.trim() || body.quote.length > 60000 || !validId(body.sessionId)) {
        return json({ error: '会话或选区无效' }, 400)
      }
      const data = store.withReader(id, reader => {
        const selected = reader.anchored(new Set([body.blockId]))
        const [block] = mergeReaderBlocks(selected, reader.translation(selected))
        return { block, marks: body.align ? reader.annotations().marks : [],
          reference: path === '/gloss' ? documentReferenceOf(reader.blocks) : '',
          outlineText: path === '/select-ask' ? parseOutlineFile(reader.outline).text : '' }
      })
      if (!data) return json({}, 404)
      const glossary = buildGlossaryBlock(store.preference('glossary').value.entries)
      if (path === '/select-ask') return json(deliverToSession(ctx, body.sessionId, buildSelectionMessage({
        document: row, outlineText: data.outlineText, glossaryBlock: glossary, quote: body.quote,
        question: typeof body.question === 'string' ? body.question : '', blockId: body.blockId,
        blockText: plainInlineText(data.block?.sourceText ?? ''), id: randomUUID(),
      })))
      const nativeContext = body.pdfPage ? pdfBlockText((await pageFor(body.pdfPage)).groups, body.blockId) : ''
      const settings = store.preference('settings').value, model = translationModelFor(ctx, settings)
      gate.setLimit(settings.translateConcurrency)
      return glossSelection({ request, body, ...data, settings, model, glossary, gate, nativeContext,
        llm: translationHost(ctx, config)()?.llm,
        record: usage => store.translations.report(id, model ?? {}, usage),
        writeParallel(parallelQuote) {
          const marks = data.marks.map(m => m.id === body.markId ? { ...m, parallelQuote } : m)
          return json({ markId: body.markId, parallelQuote, version: store.edit(id, row.version, { marks }) })
        },
      })
    }
    if (path === '/open-pdf') {
      if (row.kind === 'bibliography' || row.item.trashed) return json({ error: '没有可打开的 PDF 原件。' }, 404)
      return viewer.run(async () => {
        let copy
        try { copy = body.editable === true ? await originals.open(row) : await host.viewerCopy(store, row, request.signal) } catch {
          return json({ error: '原件或查看副本已变化或无法校验，未打开。' }, 409)
        }
        try { await (config.openPdf ?? launchPdf)(copy) } catch { return json({ error: '无法启动系统 PDF 阅读器。' }, 503) }
        return json({ ok: true })
      }, request.signal)
    }
    if (path === '/rename') {
      const plan = Object.hasOwn(body, 'name') ? typedName(body.name) : await articleName(row, {
        manual: true,
        readInfo: row.kind !== 'bibliography' && (async () => {
          const original = await host.verifyOriginal(row)
          if (!original.ok) throw Object.assign(new Error(original.reason), { status: 409 })
          return pdfInfo(config, row.pdfPath, request.signal)
        }),
        heading: () => store.withReader(id, reader => titleFromBlocks(reader.blocks)) || '',
      })
      return json(store.renamePaper(id, plan, row.version))
    }
    if (path === '/metadata') {
      try { return json(await host.handlers.get('metadata')(metadataRequest(body))) }
      catch (error) {
        if (error.code === 'JOURNAL_COMMIT_PENDING' || error.message?.includes('Storage version conflict')) throw error
        return json({ error: errorText(error) }, 400)
      }
    }
    if (row.kind === 'bibliography') return json({ error: '这篇论文没有可标注的正文' }, 400)
    const current = store.withReader(id, reader => reader.annotations().marks)
    const ids = new Set(current.map(mark => mark?.id))
    if (ids.size !== current.length || [...ids].some(key => typeof key !== 'string' || !key)) {
      return json({ error: '划线标识缺失或重复，已停止写入。' }, 409)
    }
    return editMarks(body, current, pageFor, marks => {
      // Only materialize blocks referenced by marks. Resolve before committing so a bad
      // source cannot produce a failure response after a successful write.
      const resolved = store.withReader(id, reader => {
        const anchors = new Set(marks.map(mark => mark.blockId))
        const selected = reader.anchored(anchors)
        return resolveMarks({ marks }, mergeReaderBlocks(selected, reader.translation(selected)))
      })
      return { marks: resolved, version: store.edit(id, row.version, { marks }) }
    })
  }
}

function metadataRequest(body) {
  return { action: 'metadata', documentIds: [body.documentId], enrich: body.enrich === true,
    identifier: body.identifier, fields: body.fields, keep: body.keep, dryRun: body.dryRun !== false }
}

function storePreferences(store) {
  return {
    settings: () => store.preference('settings').value,
    glossary: () => store.preference('glossary').value,
    updateSettings(patch) {
      const { value, version } = store.preference('settings')
      const settings = { ...value, ...patch }
      store.setPreference('settings', settings, version)
      return settings
    },
    editGlossary(edit) {
      const { value, version } = store.preference('glossary')
      return edit(value, (next, view) => {
        store.setPreference('glossary', next, version)
        return json(view(next))
      })
    },
  }
}

function createPaperPicker(config, cacheDir, sessionCwds = new Map()) {
  // 系统选择窗口同时只开一个:文件框与文件夹框各自去重(测试可注入 pick / pickFolder 实现)。
  const pickPdf = typeof config.pick === 'function' ? config.pick : pickPdfFiles
  const pickFolderDialog = typeof config.pickFolder === 'function' ? config.pickFolder : pickFolder
  const pickCacheDir = cacheDir
  let prepared
  const prepare = () => prepared ??= mkdir(pickCacheDir, { recursive: true }).catch(() => {})
  let pickInFlight = null
  let folderPickInFlight = null
  // 对话框的初始位置:调用方给的绝对路径优先,否则回落到该会话最近一轮的工作目录。
  const initialPickDir = body => (typeof body.dir === 'string' && isAbsolute(body.dir)
    ? body.dir
    : (validId(body.sessionId) ? sessionCwds.get(body.sessionId) : '') || '')
  // 扫描授权：/pick-folder 选定目录后签发一枚带 TTL 的凭据，/scan 必须用它换取一次扫描，
  // 且只能扫凭据绑定的那个目录。没有这层绑定，“只扫描用户显式选中的文件夹”就只是侧栏约定，
  // 任何能发同源请求的脚本都能拿任意绝对路径枚举 PDF 并整批推给按量计费的 MinerU。
  const scanGrants = new Map()
  // TTL 可用插件 config 覆盖（仅测试与排障用），非法值回落默认，不静默变成"永不过期"。
  const scanGrantTtlMs = Number.isInteger(config.scanGrantTtlMs) && config.scanGrantTtlMs > 0 ? config.scanGrantTtlMs : SCAN_GRANT_TTL_MS
  const mintScanGrant = dir => {
    const now = Date.now()
    for (const [token, grant] of scanGrants) if (grant.expiresAt <= now) scanGrants.delete(token)
    while (scanGrants.size >= MAX_SCAN_GRANTS) scanGrants.delete(scanGrants.keys().next().value)
    const token = randomUUID()
    scanGrants.set(token, { dir, expiresAt: now + scanGrantTtlMs })
    return token
  }
  // 用户主目录与磁盘根本身不该被整目录扫描（见 scanRiskOf）；DSH 数据目录里还有会话与凭据。
  // 额外高危前缀可由 config 补：测试用它把某个临时目录判成高危，不必拿真盘根做实验。
  const riskyScanRoots = [
    ...(Array.isArray(config.scanRiskRoots) ? config.scanRiskRoots : []),
    { path: process.env.DSH_HOME || join(homedir(), '.dsh'), label: 'DSH 数据目录' },
  ]
  async function files(body) {
    await prepare()
    const paths = await (pickInFlight ??= pickPdf({ initialDir: initialPickDir(body), cacheDir: pickCacheDir }).finally(() => { pickInFlight = null }))
    return paths
  }
  async function folder(body) {
    await prepare()
    // 授权在在飞 Promise 内签发:一次窗口结果只换一枚授权,并发请求共享同一枚;
    // 每个请求各签一枚会让"一次选择"在授权表里留下多份可复用凭据。
    const picked = await (folderPickInFlight ??= pickFolderDialog({ initialDir: initialPickDir(body), cacheDir: pickCacheDir })
      .then(dir => ({ dir, grant: dir ? mintScanGrant(dir) : '' }))
      .finally(() => { folderPickInFlight = null }))
    return picked
  }
  function authorize(body, consume = false) {
    // 扫描必须由刚才那次「选择文件夹」换来的授权背书，且只能扫授权绑定的目录：否则
    // "只扫描用户显式选中的文件夹"只是侧栏约定，任何同源请求都能拿任意路径枚举 PDF 并整批推给 MinerU。
    const grant = scanGrants.get(typeof body.grant === 'string' ? body.grant : '')
    if (!grant || grant.expiresAt <= Date.now()) return json({ error: '扫描授权无效或已过期，请先用「选择文件夹」选一次' }, 403)
    if (typeof body.dir !== 'string' || comparablePath(body.dir) !== comparablePath(grant.dir)) {
      return json({ error: '只能扫描刚才在窗口里选中的文件夹' }, 403)
    }
    // 盘根、用户主目录这类位置深度 2 也照样能命中成千上万个目录，要多确认一次才扫。
    const risk = scanRiskOf(grant.dir, { extra: riskyScanRoots })
    if (risk && body.confirm !== true) {
      return json({ error: `${risk}范围太大，确认后才扫描`, risky: true, reason: risk, dir: grant.dir, grant: body.grant }, 409)
    }
    if (consume) scanGrants.delete(body.grant)
    return null
  }
  return { files, folder, authorize }
}

function nextParseRoutes(store, analysis, config, legacy) {
  const picker = createPaperPicker(config, join(store.root, 'cache'))
  const scan = typeof config.scanFolder === 'function' ? config.scanFolder : scanPdfFolder
  const tasks = store.parseTasks
  function report(result) {
    if (result.code === 'PENDING') return json({ ...result, error: result.notice }, 503)
    if (!result.ok) return json({ ...result, error: result.papers?.[0]?.error ?? result.notice }, result.code === 'BATCH_LIMIT' ? 413 : 409)
    return json(result, 202)
  }
  return async (request, url, path, body) => {
    if (path === '/pick') return json({ paths: await picker.files(body), storageNext: true })
    if (path === '/pick-folder') return json(await picker.folder(body))
    const owner = request.method === 'GET' ? url.searchParams.get('sessionId') : body.sessionId
    if (!validId(owner)) return json({ error: '会话 ID 无效' }, 400)
    if (path === '/history') {
      const kind = url.searchParams.get('kind'), offset = Number(url.searchParams.get('offset') ?? 0)
      if (!['job','task','trash','export','usage'].includes(kind) || !Number.isSafeInteger(offset) || offset < 0) return json({}, 400)
      return json({ items: store.history(kind, owner, null, offset), offset })
    }
    const exports = analysis.standalone
    if (path === '/parse-list') return json(exports.list(owner))
    if (path === '/parse-start' || path === '/parse-retry' || path === '/parse-remove') {
      if ((path === '/parse-remove' || body.id !== undefined) && !validId(body.id)) return json({ error: '清单编号无效' }, 400)
      if (path === '/parse-remove') {
        const removed = exports.remove(owner, body.id, body.version)
        if (!removed) return json({ error: '清单已变化，请刷新后重试。' }, 409)
        return json({ removed, ...exports.list(owner) })
      }
      const result = exports.launch(owner, path === '/parse-retry', body)
      return result.error ? report(result.error) : json({ ...result, ...exports.list(owner) })
    }
    if (request.method === 'GET') {
      const id = url.searchParams.get('id')
      if (!validId(id)) return json({ error: '任务 ID 无效' }, 400)
      const batch = path === '/task' && tasks.batch(id, owner)
      const single = !batch && tasks.lookup(id, owner)
      if (!batch && !single) {
        const translations = store.translations.lookup(owner, id)
        if (translations.length) {
          if (path === '/job') return translations.length === 1 ? json({ job: translations[0] }) : json({ error: '请按单篇任务编号查询' }, 400)
          const task = { id, kind: 'translate', createdAt: translations[0].createdAt,
            items: translations.map(job => ({ key: job.id, documentId: job.documentId, label: job.pdfName, jobId: job.id })) }
          const counts = summarizeProgress(translations, { kind: 'translate' })
          return json({ task, progress: { ...counts, ready: counts.finished, done: counts.finished === counts.total } })
        }
        const rows = exports.lookup(owner, id)
        if (!rows.length) {
          if (path === '/job') {
            const [job] = store.history('job', owner, id)
            if (job) return json({ job })
          } else {
            const archived = store.historicalTask(owner, id)
            if (archived) return json({ task: archived.task, progress: summarizeTask(archived.task, [...archived.latest.values()]) })
          }
          return json({ error: '任务不存在' }, 404)
        }
        const jobs = rows.map(row => ({ id: row.task, taskId: row.batch, kind: 'parse', pdfName: row.name,
          status: row.status === 'publishing' ? 'running' : row.status, createdAt: row.started, error: row.error }))
        if (path === '/job') return jobs.length === 1 ? json({ job: jobs[0] }) : json({ error: '请按单篇任务编号查询' }, 400)
        const task = { id, kind: 'pdf-export', label: rows[0].label, createdAt: rows[0].started,
          items: jobs.map(job => ({ key: job.id, label: job.pdfName, jobId: job.id })) }
        const progress = summarizeTask({ items: jobs.map(job => ({ documentId: job.id })) },
          jobs.map(job => ({ ...job, documentId: job.id })))
        return json({ task, progress })
      }
      if (path === '/job') return json({ job: parseJob(single) })
      const rows = batch ? batch.items : [single]
      const task = { id, kind: 'pdf-analysis', label: (batch || single).label, createdAt: (batch || single).created,
        items: rows.map(row => ({ documentId: row.document, key: row.document, label: row.name, jobId: row.task })) }
      return json({ task, progress: summarizeTask(task, rows.map(parseJob)) })
    }
    if (path === '/dismiss-parse') {
      if (!validId(body.jobId)) return json({ error: '任务 ID 无效' }, 400)
      if (!tasks.dismiss(body.jobId, owner)) return json({ error: '只能移除本会话尚未重试的失败记录。' }, 409)
      return json({ ok: true })
    }
    if (path === '/retry' || path === '/retry-all') {
      if (path === '/retry' && !validId(body.jobId)) return json({ error: '任务 ID 无效' }, 400)
      return report(analysis.retry(owner, path === '/retry' ? body.jobId : undefined, MAX_BATCH_RETRY))
    }
    if (path === '/reparse') {
      if (typeof body.documentId !== 'string' || !/^[a-f0-9]{64}$/.test(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const row = store.get(body.documentId)
      if (!row) return json({ error: '论文不存在' }, 404)
      if (body.version !== undefined && body.version !== row.version) return json({ error: '论文已变更，请刷新。' }, 409)
      return report(analysis.reparse(owner, row))
    }
    const collectionId = body.collectionId || undefined
    if (collectionId && !store.library().collections.some(row => row.id === collectionId)) return json({ error: '目标集合不存在' }, 400)
    let paths = body.paths ?? [body.path], unreadable = 0
    if (path === '/scan' || path === '/parse-scan') {
      const denied = picker.authorize(body, true)
      if (denied) return denied
      const dir = await realpath(body.dir)
      if (comparablePath(dir) !== comparablePath(body.dir) || [store.root, legacy].some(root => isWithin(root, dir) || isWithin(dir, root))) {
        return json({ error: '不能扫描链接或插件存储目录及其上层目录。' }, 403)
      }
      const found = await scan(dir)
      paths = found.pdfs
      unreadable = found.unreadable.length
      if (path === '/scan' && !paths.length) return json({ found: 0, unreadable, failures: [] })
    }
    if (path === '/parse-add' || path === '/parse-scan') {
      if (!Array.isArray(paths) || (path === '/parse-add' && !paths.length)) return json({ error: '请选择 PDF' }, 400)
      const { added, skipped, failures } = await exports.add(owner, paths, request.signal)
      return json({ ...exports.list(owner), added: path === '/parse-add' ? added : added.length, skipped, failures, unreadable })
    }
    if (!Array.isArray(paths) || !paths.length || paths.some(p => typeof p !== 'string' || !p.trim())) return json({ error: '请选择 PDF' }, 400)
    const result = await analysis.addFiles(owner, paths, request.signal, collectionId, path === '/scan')
    if (!result.papers.length || result.code === 'PENDING') return report(result)
    const added = [], failures = []
    let queued = 0, reused = 0
    for (const paper of result.papers) {
      if (paper.status === 'failed') failures.push({ path: paper.pdfName, error: paper.error })
      else {
        added.push(paper.pdfName)
        if (paper.status === 'ready') reused++
        else queued++
      }
    }
    if (path === '/add' && !body.paths && !added.length) return report(result)
    return json({ taskId: result.taskId, jobId: result.jobId, found: paths.length, unreadable, added, queued,
      reused: reused + paths.length - result.papers.length, blocked: 0, failed: failures.length,
      failures: path === '/scan' ? failures.slice(0, MAX_SCAN_FAILURES) : failures }, 202)
  }
}

// 固化已解析的翻译意图，只存这几个字段；不能把整个 HTTP 请求或宿主配置写进任务。
function validateTranslation(body, settings) {
  const raw = body.scope === undefined ? { mode: 'all' } : body.scope
  const scope = { mode: raw?.mode }
  if (scope.mode === 'pages') {
    const page = value => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
    scope.pageFrom = page(raw.pageFrom)
    scope.pageTo = page(raw.pageTo)
    if (!Number.isSafeInteger(scope.pageFrom) || !Number.isSafeInteger(scope.pageTo) ||
        scope.pageFrom < 1 || scope.pageTo < scope.pageFrom) {
      return { error: '请指定有效的翻译起止页码' }
    }
  } else if (!TRANSLATION_SCOPES.includes(scope.mode)) {
    return { error: '请指定有效的翻译范围' }
  }
  const language = typeof body.targetLanguage === 'string' && body.targetLanguage.trim() !== ''
    ? body.targetLanguage : settings.translationLanguage
  if (typeof language !== 'string' || !language.trim()) return { error: '请指定翻译目标语言' }
  return { value: {
    scope,
    targetLanguage: language.trim(),
    incremental: body.incremental === true,
    translateAll: body.translateAll === true,
    ...(Number.isSafeInteger(body.batchPages) && body.batchPages > 0 ? { batchPages: body.batchPages } : {}),
  } }
}

function translationOptions(body, settings) {
  const parsed = validateTranslation(body, settings)
  if (parsed.error) throw Object.assign(new Error(parsed.error), { status: 400 })
  return parsed.value
}

/**
 * 翻译用的模型路由。设置里给了 provider/model（可带一档推理强度）就用它；否则跟随宿主的
 * 默认 agent 模型。
 *
 * 🔴 取不到时**不抛错**：返回 undefined，由 translateBatch 的 prepareCall 去报「模型不可用」——
 * 那一层离失败点更近，文案也更准（这里抛只会让用户看到一个没有上下文的 500）。
 * 🔴 跟随默认时**不带力度**：宿主会把模型自己声明的默认档并进请求（`prepared.config`），
 * 显式带一档等于把「模型默认」换成「用户对话里选的那一档」，那不是这里的语义。
 */
function translationModelFor(ctx, settings) {
  const configured = settings?.translationModel
  if (configured !== null && typeof configured === 'object') {
    const provider = typeof configured.provider === 'string' ? configured.provider : ''
    const model = typeof configured.model === 'string' ? configured.model : ''
    const effort = typeof configured.reasoningEffort === 'string' ? configured.reasoningEffort.trim() : ''
    if (provider !== '' && model !== '') return { provider, model, ...(effort === '' ? {} : { reasoningEffort: effort }) }
  }
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection !== null && typeof selection === 'object' && typeof selection.provider === 'string' && typeof selection.model === 'string') {
      return { provider: selection.provider, model: selection.model }
    }
  } catch (error) {
    ctx.logger?.warn('dsh-paper translate: 读取默认模型失败')
  }
  return undefined
}

function translationHost(ctx, config) {
  return typeof config.translateHost === 'function' ? config.translateHost
    : () => ({ llm: ctx.get('llm'), attachments: ctx.get('attachments') })
}

async function applyNext(ctx, config) {
  const root = config.storageNextDir
  if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('storageNextDir 必须是绝对路径。')
  const legacy = resolve(runtimeRoot(config))
  const binding = readActivation(legacy)
  if ((isWithin(legacy, root) || isWithin(root, legacy)) && !boundRuntimeStore(legacy, root, binding)) {
    throw new Error('storageNextDir 必须与原运行目录分离，除非已绑定自动创建的新库。')
  }
  if (binding.state === 'active' && resolve(binding.targetRoot) !== resolve(root)) {
    throw new Error('storageNextDir 与不可逆迁移绑定不一致；拒绝启动。')
  }
  if (binding.state === 'active' && config.storageNextFull !== true) {
    throw new Error('迁移已提交；必须以 storageNextFull=true 和绑定目录启动新库。')
  }
  const { openStore } = await import('./next-store.js')
  const { createNextTools } = await import('./next-tools.js')
  const full = config.storageNextFull === true
  if (full && (config.storageNextReader === false || config.storageNextAnalysis === false)) {
    throw new Error('storageNextFull 与关闭解析或阅读器的选项冲突。')
  }
  const services = full && await import('./next-host.js')
  const analysisModule = (full || config.storageNextAnalysis === true) && await import('./next-analysis.js')
  const view = (full || config.storageNextReader === true) && await import('./next-view.js')
  ctx.effect(() => {
    const store = openStore(root, { requireCurrent: full })
    let resolver
    try {
      if (full && !config.metadataResolver) resolver = createMetadataResolver({ networkMode: config.metadataNetworkMode ?? 'auto' })
      let closed = false
      async function pruneMissingSessions(candidates = () => store.sessionOwners()) {
        const persistence = ctx.sessionPersistence
        if (closed || !persistence?.stat) return
        for (const { owner, version } of candidates()) {
          if (closed) return
          let current
          try { current = await persistence.stat(owner) } catch { continue }
          if (closed || current !== undefined) continue
          // Never prune a selection that changed during the asynchronous existence check.
          try { store.pruneSession(owner, version) } catch (error) {
            if (!error.message?.includes('Storage version conflict')) throw error
          }
        }
      }
      const sweep = createSweepScheduler({
        minimumIntervalMs: SELECTION_SWEEP_MIN_INTERVAL_MS, run: pruneMissingSessions,
        onError: () => ctx.logger?.warn('dsh-paper: 无法完成旧会话核对。'),
      })
      const host = full && services.fullHost(ctx, store, { base: API_BASE, merge: mergeReaderBlocks, validId, legacy, fontDir: bundledFontDir(),
        sessions: { sweep, json, batchDocumentIds, maxFailures: MAX_BATCH_FAILURES, summarizeProgress, configured: () => !!configuredSdk(config) },
        metadataResolver: config.metadataResolver ?? resolver, mineruCommand: config.mineruCommand, renderPageImages: config.renderPageImages })
      const translations = full && services.translationService(store, { json, batchDocumentIds, translationOptions,
        modelOf: settings => translationModelFor(ctx, settings), provider: translationHost(ctx, config),
        warn: message => ctx.logger?.warn(message),
        render: row => async ({ pages, width }) => {
          if (!(await host.verifyOriginal(row)).ok) return { images: [] }
          return (config.renderPageImages ?? renderPageImages)({ documentId: row.pdfDigest ?? row.id, pdfPath: row.pdfPath, pages, width },
            { pageCacheMaxBytes: host.page.pageCacheMaxBytes, cacheDir: pageImageCacheRoot(store.root), command: config.mineruCommand })
        },
      })
      const tools = createNextTools(store, mergeReaderBlocks, host || undefined)
      let analysis
      if (analysisModule) {
        const injected = typeof config.sdkParse === 'function'
        const parser = analysisModule.createNextMineru(store.root, {
          sdkParse: injected ? config.sdkParse : parseWithConfiguredMineruSdk,
          sdkConfig: injected ? () => undefined : () => configuredSdk(config),
          submissionsPerMinute: config.submissionsPerMinute, fetch: config.fetch,
        })
        analysis = analysisModule.createNextAnalysis(store, { jobs: () => ctx.get?.('jobs'), parser, legacy,
          readInfo: (path, signal) => pdfInfo(config, path, signal),
          full, fetch: config.fetch, tmpRoot: join(store.root, 'downloads'),
          afterParse: full && config.autoTranslateOnParse === true ? translations.auto : undefined,
          parseConcurrency: config.parseConcurrency })
        tools.unshift(analysis.tool)
      }
      registerPaperTools(ctx, tools, store.root)
      const originals = full && services.editableOriginals(store, message => ctx.logger?.warn(message), config.readPdfMetadata)
      view && view.registerNextView(ctx, store, { base: API_BASE, json, sameOrigin, merge: mergeReaderBlocks, full,
        localGloss: () => isLocalTranslation(translationModelFor(ctx, store.preference('settings').value)), downloads: host?.downloads })
      if (full) {
        registerActivationStatus(ctx, legacy, binding, true)
        const preferences = preferenceRoutes(ctx, config, storePreferences(store))
        const papers = nextPaperRoutes(store, host, config, ctx, legacy, translations.gate, originals)
        const parses = nextParseRoutes(store, analysis, config, legacy)
        // The Workspace announces confirmed permanent deletions. Stop/archive
        // notifications are not deletion and must keep the reading choices.
        ctx.on('workspace/session-deleted', ({ sessionIds }) => pruneMissingSessions(() =>
          sessionIds.filter(validId).flatMap(owner => {
            const { value, version } = store.session(owner)
            return version || value.documentIds.length ? [{ owner, version }] : []
          })))
        sweep()
        view.registerFullRoutes(ctx, { base: API_BASE, json, sameOrigin, bodyOf }, [
          [['/library'], ['GET', 'POST'], async (request, url, path, body) => {
            if (request.method === 'GET') return json(view.fullCatalog(store, url.searchParams))
            try { return json(await host.libraryMutation(body)) } catch (error) {
              if (error.code || error.status || error.message?.includes('Storage version conflict')) throw error
              return json({ error: errorText(error) }, 400)
            }
          }],
          [['/settings', '/glossary', '/mineru-key'], ['GET', 'POST'], preferences],
          [['/renderer-status', '/translate-models'], ['GET'], preferences],
          [['/usage'], ['GET'], translations.http],
          [['/open', '/translate', '/translate-batch', '/translate-retry', '/translate-pause', '/translate-resume', '/translate-cancel'], ['POST'], translations.http],
          [['/install-dependency'], ['POST'], preferences],
          [['/selection', '/delete'], ['POST'], host.sessions],
          [['/state'], ['GET'], host.sessions],
          [['/job', '/task', '/history'], ['GET'], parses],
          [['/parse-list'], ['GET'], parses],
          [['/parse-add', '/parse-scan', '/parse-start', '/parse-remove', '/parse-retry'], ['POST'], parses],
          [['/pick', '/pick-folder', '/add', '/scan', '/retry', '/retry-all', '/dismiss-parse', '/reparse'], ['POST'], parses],
          [['/metadata', '/marks', '/rename', '/open-pdf', '/mirror', '/select-ask', '/gloss', '/metadata-conflict-ask'], ['POST'], papers],
          [['/item', '/pdf-page', '/reader-info'], ['GET'], papers],
          [['/export', '/citation-styles'], ['GET', 'POST'], host.bibliographyHttp],
          [['/bibliography-import', '/bibliography-export'], ['POST'], host.bibliographyHttp],
        ])
        originals.resume()
        translations.resume()
        analysis.resume()
      }
      if (!analysis) return () => store.close()
      return async () => {
        closed = true
        if (originals) await originals.close()
        try {
          const results = await Promise.allSettled([analysis.close(), translations && translations.close()])
          for (const result of results) if (result.status === 'rejected') throw result.reason
        } finally { store.close(); resolver?.dispose() }
      }
    } catch (error) {
      store.close()
      resolver?.dispose()
      throw error
    }
  })
}

export function apply(ctx, config = {}) {
  // Fail closed: never start the legacy repository, jobs or routes after selecting a separate library.
  if (config.storageNextFull !== undefined && typeof config.storageNextFull !== 'boolean') throw new Error('storageNextFull 必须是布尔值。')
  if (config.storageNextFull && config.storageNextDir === undefined) throw new Error('storageNextFull 必须指定 storageNextDir。')
  if (config.storageNextDir !== undefined) return applyNext(ctx, config)
  const legacyRoot = resolve(runtimeRoot(config))
  // The durable activation record is independent from editable Host config. A config rollback or
  // removed storageNextDir must never route a committed library back to legacy storage.
  const activation = readActivation(legacyRoot)
  if (activation.state === 'active') {
    registerActivationStatus(ctx, legacyRoot, activation, false)
    return
  }
  assertLegacyAllowed(legacyRoot)
  let legacyActivationFreeze = false
  let legacyActivationDrainResolve
  const legacyActivationOperations = new Set()
  const withLegacyActivationOperation = operation => {
    if (legacyActivationFreeze) throw new Error('Legacy writes are paused while storage migration runs.')
    const marker = Promise.resolve()
    legacyActivationOperations.add(marker)
    return Promise.resolve().then(operation).finally(() => {
      legacyActivationOperations.delete(marker)
      if (legacyActivationOperations.size === 0) legacyActivationDrainResolve?.()
    })
  }
  const waitLegacyActivationDrain = async () => {
    while (legacyActivationOperations.size > 0) {
      await new Promise(resolve => { legacyActivationDrainResolve = resolve })
      legacyActivationDrainResolve = undefined
    }
  }
  if (config.storageNextAnalysis === true) throw new Error('storageNextAnalysis 必须指定独立的 storageNextDir。')
  if (config.storageNextReader === true) throw new Error('storageNextReader 必须指定独立的 storageNextDir。')
  const repository = new PaperRepository(legacyRoot)
  const metadataResolver = config.metadataResolver ?? createMetadataResolver({ networkMode: config.metadataNetworkMode ?? 'auto' })
  if (!config.metadataResolver) ctx.effect?.(() => () => metadataResolver.dispose())
  const resolver = new PaperResolver(repository, {
    logger: ctx.logger,
    // Bookkeeping lookup failure must not fail an already published parse.
    // Translation on publication remains opt-in; opening a paper owns the default trigger.
    onPublished: async ({ document, sessionId }) => {
      if (config.metadataAutoFill !== false) {
        try {
          const stored = (await repository.snapshot()).documents[document.id] ?? await repository.archivedDocument(document.id)
          const current = stored ? await readDocumentManifest(stored) ?? stored : null
          // 有标识 → 精确查询；没有标识 → Crossref + arXiv 题名检索。两条路都只在
          // 「题名与登记记录完全一致（且首位作者不冲突）」时才写入，其余留空等人工确认。
          // 导入侧尤其需要它：本地 PDF 没有标识，以前永远补不上，作者和年份一直空着。
          if (current) await enrichMetadata(repository, document.id, metadataResolver, { dryRun: false })
        } catch (error) { ctx.logger.warn('dsh-paper metadata: ' + errorText(error)) }
      }
      if (config.autoTranslateOnParse === true) await autoTranslate(document, sessionId)
    },
    // D156：解析完成后按元数据改名（默认开，与自动翻译无关）。
    // 回退链：目录元数据（arXiv/DOI 采集）→ PDF Info dict → MinerU 正文首个 heading。
    // 三级都没有标题时安静跳过，保持原名。
    onRenamed: async ({ document, metadata }) => {
      // 第三级兜底：正文首个 heading。实测某篇 Mem0 论文 Info dict 里 Title/Author 全空，
      // 而正文首行就是 `# Mem0: Building Production-Ready AI Agents…` —— 有它才救得回来。
      // 读块列表失败不算错（老产物没有 content.json），那一级就自然缺席。
      let heading = ''
      try {
        const paths = documentPaths(document)
        heading = titleFromBlocks((await readerBlocksOf(paths.contentPath)).blocks)
      } catch (error) {
        ctx.logger.warn(`dsh-paper rename: 读取正文标题失败 ${errorText(error)}`)
      }
      return renameAfterParse({
        repository,
        document,
        metadata,
        heading,
        // 注入读 PDF 元数据的实现；测试里换替身，不真的起 uvx。
        readPdfMetadata: typeof config.readPdfMetadata === 'function' ? config.readPdfMetadata : readPdfMetadata,
        logger: ctx.logger,
      })
    },
    // 桥接本身可注入(测试与排障);不注入走真实 SDK 桥接。
    sdkParse: typeof config.sdkParse === 'function' ? config.sdkParse : parseWithConfiguredMineruSdk,
    // 桥接配置每次现算:用户在设置页存/清 Key 之后,下一个任务就该按新 Key 走,不必重启宿主。
    // 读不出来(文件被删、被写坏)一律当未配置,由 resolver 报「未配置」而不是 5xx。
    sdkConfig: () => configuredSdk(config),
    // 并发与提交额度可用插件 config 覆盖:一次批量添加几十篇时调大并发,或按 MinerU 套餐
    // 收紧提交频控(两者都不需要改代码)。非法值由 resolver 回落到默认。
    maxConcurrent: config.parseConcurrency,
    submissionsPerMinute: config.submissionsPerMinute,
  })
  // Session working directories and paper-file reads are both bounded caches now: the
  // former used to grow with every session this host touched, the latter used to re-read
  // every Markdown of every selected paper on every pre-step and every 2s sidebar poll.
  const sessionCwds = createSessionCwdStore()
  const documentReader = createDocumentReader()
  // ---- 翻译执行（宿主级共享，与解析池分开）----
  // 🔴 并发默认 2：翻译是远程模型调用，同时开太多会让限流与成本一起失控；两条并行已能
  // 盖住单篇 20 页的等待。可用插件 config 覆盖，非法值会被队列拒绝（不静默回落）。
  //
  // 队列的 taskId 用 documentId —— 同一个 documentId 只允许一个驱动，"重复点翻译"由队列
  // 自己拒绝。批次里带的是**这篇论文要翻什么**（scope / 增量 / 模型快照），不是块本身：
  // 块由 translate-task.js 在读盘时现取，免得把几百个块对象挂在队列记录上。
  // 并发翻译数（D136）：**设置页优先**，插件 config 次之，最后默认 4。
  // 每次入队现算（见 startTranslation）—— 用户在设置页改完立刻生效，不必重启宿主。
  const configConcurrency = Number.isInteger(config.translateConcurrency) && config.translateConcurrency > 0
    ? config.translateConcurrency
    : 4
  const concurrencyOf = settings => {
    const value = settings?.translateConcurrency
    return Number.isInteger(value) && value >= 1 && value <= 8 ? value : configConcurrency
  }
  // 🔴 全局并发闸门（D157）：设置页那个数 = **整个宿主同时在飞的模型请求数**。
  //
  // 在这之前它实际只管住"同时在翻几篇"（队列的 taskId 是 documentId，每篇只占一个队列位），
  // 而每篇内部又各有自己的批次并发（translate.js 的 mapLimit，用的是同一个数）——
  // 两层相乘 = 4 × N。10 篇同时进来就是 40 个请求打给模型提供方，本地推理服务被压垮后
  // 回复被截断成畸形 JSON，表现为「一批里只有几行有译文」。
  //
  // 闸门挂在**每一次模型请求**上（translate.js 的 attemptBatch 外层），所以重试也算数。
  // 上限在每次入队时按当前设置刷新 —— 用户在设置页改完立刻生效，不必重启宿主。
  const translationGate = createConcurrencyGate(configConcurrency)
  // 输出协议（D138）：`lines` 给专用机器翻译模型（本地 hy-mt2 这类），它们不吐 JSON 数组，
  // 只吐「每行一条 [id] 译文」的方言。默认 `json`，与加这个开关之前逐字节一致。
  // 与并发同一口径：**每次入队现算**，设置页改完下一个任务就按新的走。
  const protocolOf = settings => (TRANSLATION_PROTOCOLS.includes(settings?.translationProtocol) ? settings.translationProtocol : 'json')
  // 🔴 宿主能力用 `ctx.get()` 惰性取，**不上 inject** —— llm / attachments 是可选的：
  // 写进 inject 会让"没装这两个服务的宿主"整个插件加载失败，而翻译只是插件的一项能力，
  // 不该有这种否决权（宿主规范：可选服务用 ctx.get，保留 ctx.<name> 给已声明的注入）。
  //
  // 页面图渲染复用 T9 的 renderPageImages，缓存落在插件自己的 runtime 目录下 ——
  // 它按 (内容标识, 页码, 宽度) 分目录，与 UI 的高清变体互不干扰。
  const pageImageCacheDir = pageImageCacheRoot(runtimeRoot(config))
  const readerPages = createReaderPageRenderer({ cacheDir: pageImageCacheDir, command: config.mineruCommand })
  /**
   * 页面图渲染器：translate.js 只交出 `{ pages, width }`，所以 PDF 路径必须在**建批次时**
   * 就绑好（见 {@link makeTranslateBatch}）—— 渲染器本身是无状态的，同一篇的多个批次共用它。
   */
  const pageImagesFor = pdfPath => async ({ pages, width }) => renderPageImages(
    { pdfPath, pages, width },
    { cacheDir: pageImageCacheDir, command: config.mineruCommand },
  )

  /**
   * 阅读器资源路由的查表函数：**必须走 hydrateDocument**。
   *
   * state.documents[id] 里的 pdfPath / markdownPath 是**相对 portable artifact 的路径**，不 hydrate
   * 拿到的值既不能读也不能渲染（这不是防御式编程，是这两条路由唯一的正确取法）。
   * 查不到返回 null —— 与 /reader 的 404 同口径。
   */
  const assetDocumentFor = async documentId => {
    const raw = await readerDocumentOf(await repository.snapshot(), documentId)
    if (!raw) return null
    const document = hydrateDocument(raw)
    return { markdownPath: document.markdownPath, pdfPath: document.pdfPath }
  }
  // 与 tool 那一路同样**惰性构造**：apply 期 ctx.get('jobs') 之类还没注册，构造时做断言会污染日志。
  let assetRoutesInstance
  function assetRoutesFor() {
    assetRoutesInstance ??= createAssetRoutes({
      documentFor: assetDocumentFor,
      renderPageImages: readerPages.image,
      cacheDir: pageImageCacheDir,
      command: config.mineruCommand,
      fontDir: bundledFontDir(),
    })
    return assetRoutesInstance
  }

  /**
   * 两条字节路由不走下面那段 JSON dispatch：它们回的是原始字节，而 dispatch 的 json() 只发 JSON
   * （浏览器 <img> 不认），异常也要保持同样的响应类型而不是被收成 JSON 信封。
   */
  async function assetDispatch(request, name) {
    const url = new URL(request.url)
    try {
      await repositoryReady
      if (!sameOrigin(request)) return new Response('拒绝跨源请求\n', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
      return await assetRoutesFor()[name](request, url)
    } catch (error) {
      ctx.logger.error(`dsh-paper asset ${name}: ${error?.stack ?? error}`)
      return new Response('资源读取失败\n', { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    }
  }
  const translateHostOptions = translationHost(ctx, config)
  let stoppingTranslations = false
  const translationRetries = new Map()
  let translationRetryTimer
  const translationSettlements = new Set()
  function trackTranslationSettlement(operation) {
    const settled = operation.catch(error => ctx.logger.warn(`dsh-paper translate: 结算失败：${errorText(error)}`))
    translationSettlements.add(settled)
    void settled.then(() => translationSettlements.delete(settled))
    return settled
  }
  const translateQueue = createTranslateQueue({
    concurrency: configConcurrency,
    runBatch: async (batch, jobCtx) => {
      // 宿主能力（llm / attachments）取不到时报错而不是静默跳过 —— 否则用户点了翻译，
      // 界面一直"排队中"，日志里什么都没有。
      const host = translateHostOptions() ?? {}
      if (typeof host.llm?.prepareCall !== 'function') {
        return { ok: false, error: '宿主没有可用的 llm 服务，无法翻译' }
      }
      // 术语表片段在**每次批次执行时现取**：用户在设置里改完术语表，下一次翻译就按新的走，
      // 不必重启宿主（与 MinerU Key 的现算口径一致）。读取失败降级成空串 —— 术语是增强，
      // 一个坏掉的术语表文件不能让整篇论文翻不了。
      const glossary = await glossaryBlockFor()
      let outcome
      try {
        outcome = await translateDocumentToDisk(batch.document, {
        reader: documentReader,
        lease: batch.lease,
        llm: host.llm,
        attachments: host.attachments,
        glossary,
        // 渲染器绑到**这篇论文自己的 PDF**：一个批次只翻一篇，缓存键里也带内容标识，
        // 所以同一份 PDF 被替换后旧图不会被误命中。
        renderPages: host.renderPages ?? pageImagesFor(batch.document.pdfPath),
        model: batch.model,
        scope: batch.scope,
        incremental: batch.incremental,
        translateAll: batch.translateAll,
        batchPages: batch.batchPages,
        targetLanguage: batch.targetLanguage,
        // 请求身份（见 startTranslation 的说明）：线路侧用它发会话头，模型侧看不到。
        sessionId: batch.sessionId,
        // 输出协议（D138 / D139）：专用翻译模型用 lines / plain，通用模型用默认 json。
        protocol: batch.protocol,
        // 🔴 单篇内的**批次并发**（D139）：队列的并发数是跨文档的（taskId 是 documentId），
        // 一篇论文只占一个队列位 —— 不让批次并发的话，20 个批次要串行跑（实测单批 22–35 秒）。
        concurrency: batch.concurrency,
        // 🔴 全局闸门（D157）：它把"同时几个模型请求"真正收到设置页那个数上。
        // 批次并发（上面那个 concurrency）现在只是**单篇内最多排几个等待者**，
        // 实际放行由闸门统一决定 —— 两层不再相乘。
        gate: translationGate,
        signal: jobCtx?.signal,
        logger: ctx.logger,
        // 记账的幂等键是 **jobId**（一次「点翻译」= 一个 job），不是 documentId：
        // 同一篇重译两次是两笔开销，用 documentId 会让后一次覆盖前一次。
        // taskId 在这里正好就是 documentId（队列的约定），所以另取 jobCtx 之外的那个。
          onUsage: (usage, meta) => recordUsage(usage, {
            jobId: batch.jobId, documentId: batch.documentId, model: meta?.model,
          }, batch.lease),
          // CR-05：译文落盘与 purge 共用本篇 L2 并锁内查墓碑（锁内只读 snapshot + 写译文文件）
          commitTranslation: fn => repository.withDocumentWrite(batch.documentId, async () => {
            const s = await repository.snapshot()
            if (s.purgeTombstones?.[batch.documentId]) {
              throw Object.assign(new Error('论文已永久删除或正在删除，译文不再写入'), { code: 'PURGED' })
            }
            try {
              return await fn()
            } catch (error) {
              // purge 全成功（墓碑与文档记录都已删）后译文才轮到写：目录已删导致 ENOENT 时归一为 PURGED
              if (error?.code === 'ENOENT') {
                const latest = await repository.snapshot()
                if (!latest.documents?.[batch.documentId] && !(await repository.archivedDocument(batch.documentId))) {
                  throw Object.assign(new Error('论文已永久删除（PURGED）'), { code: 'PURGED' })
                }
              }
              throw error
            }
          }),
        })
      } catch (error) {
        if (error?.code === 'PURGED') {
          const queueTaskId = jobCtx?.taskId ?? batch.taskId ?? batch.documentId
          // 不 await cancel 的任务结算 promise（它在等当前 runBatch 返回，await 会自锁）；同步置 cancelled/abort 即生效
          try { void Promise.resolve(translateQueue.cancel(queueTaskId, '论文已永久删除')).catch(() => {}) } catch {}
          return { ok: false, error: '论文已永久删除' }
        }
        throw error
      }
      if (typeof batch.onDone === 'function') await batch.onDone(outcome)
      // 🔴 「批次跑完」不等于「译出来了」：模型回复解析不了时**每个块都是 status:'failed'**，
      // 而 translateDocument 自己不抛错。这里若一律回 ok:true，任务会以 ready 收尾 ——
      // 用户看到的是「点一下就说完成、译文一个字没变」，连一条失败记录都留不下（实测踩过：
      // 435 个块全失败的任务报到界面上是「翻译完成」）。零译出必须当场算失败，并把原因带出去。
      //
      // 🔴 判据是「**零译出**」，不是「零译出**且有失败**」。原来的 `failed > 0` 这个附加条件
      // 让另一条路漏了网：整篇都是表格块、且全部被结构校验判 skipped 时 `failed === 0`、
      // `translated === 0`，任务照样以 ready 收尾 —— 用户看到「翻译完成」，实际上一个字
      // 都没译出来，连 skipped 都不显眼。表格跳过是有意的设计（不写不合格译文），
      // 但「全部跳过」必须如实报成没译成，否则界面上就是一句假话。
      // `requested === 0` 是真没有可译内容，那种情况本来就不该有任务，不是这里的失败。
      const stats = outcome?.stats ?? {}
      if ((stats.translated ?? 0) === 0 && (stats.requested ?? 0) > 0) {
        return { ok: false, error: translationFailureText(outcome, batch) }
      }
      return { ok: true }
    },
  })
  // ---- Paper_analysis 工具（P4）----
  // 🔴 ctx.jobs 用 ctx.get() **惰性取**，不上 inject：后台任务服务在部分组合里根本没有，
  // 写进 inject 会让那些宿主上整个插件加载失败，而工具没它只是少一个进度查询入口。
  // 拿不到时 job-facade 返回 { jobId: null, reason }，工具如实告诉模型「无法跟踪进度」，
  // 不伪造一个查不到的 jobId（D80）。
  /**
   * 门面**惰性构造**，第一次真要起任务时才建。
   *
   * 两个原因都来自 apply 期的时序：
   * ① 宿主服务注册可能晚于插件加载，此刻 ctx.get('jobs') 拿到 undefined 是正常现象，
   *    不是「这个宿主没有后台任务」；早构造会把一次时序问题固化成永久不可用；
   * ② 门面构造函数在服务缺失时会写一行 warn，而 apply 期的这行 warn 会污染
   *    「本次请求只记了一行日志」这类既有断言。
   */
  let jobFacadeInstance
  const jobFacade = {
    get available() { return jobFacadeFor().available },
    start: spec => jobFacadeFor().start(spec),
  }
  function jobFacadeFor() {
    jobFacadeInstance ??= createJobFacade({ jobs: ctx.get('jobs'), logger: ctx.logger })
    return jobFacadeInstance
  }
  // 任务清单服务：工具用它登记任务，purge 用它摘掉已永久删除论文的条目 —— 同一个实例，
  // 否则两条路径各拿一份 store，摘除就会对着另一份锁写另一份文件。
  const taskStore = createTaskStore({ root: runtimeRoot(config), logger: ctx.logger })
  /**
   * 右栏「解析」Tab 的宿主服务：一条**不写文献库**的 PDF → md + images 通路。
   *
   * 它把 `resolver` 当 `slots` 传进去 —— 抢并发位（runSlot）、取提交额度（limiter）、
   * 调远端（sdkParse/sdkConfig）全部走文献库那**同一个**实例，这样「两处解析加起来不超过
   * parseConcurrency 路、submissionsPerMinute 次/分」是结构上的保证，不是两边各自守约。
   */
  const parseExport = createParseExport({
    root: runtimeRoot(config),
    repository,
    slots: resolver,
    logger: ctx.logger,
  })
  const pdfAnalysisTool = createPdfAnalysisTool({
    publicMessage: paperOutput(runtimeRoot(config)).message,
    repository,
    resolver,
    sessionCwds,
    reader: documentReader,
    resolveSource: (source, opts) => resolvePdfSource(source, { ...opts, allowPrivateHosts: config.sourceDownloadAllowPrivateHosts ?? [], fetch: typeof config.fetch === 'function' ? config.fetch : undefined }),
    tasks: taskStore,
    jobFacade,
    // library=false 走右栏「解析」那条独立通路：传同一个实例，所以与文献库共用并发位与提交额度。
    parseExport,
    // 独立解析只收本地 PDF 路径，要在排队前 stat 一次说清「这不是 PDF」。
    inspectPdf,
    // 下载落盘放在插件自己的 runtime 下：与页面图缓存同源，卸载时一起清。
    tmpRoot: runtimeRoot(config),
    // 章节树预算：与 DEFAULT_SETTINGS 同值，**不是第二处默认值**（那里导出什么这里传什么）。
    // ⚠️ 已知缺口：用户改过 outlineBudgetBytes 后，工具这一路仍按默认值走 ——
    // 该字段在工具构造时被读一次，要跟随运行期设置需把 deps 改成取值函数，留待有需求时再动。
    outlineBudgetBytes: DEFAULT_SETTINGS.outlineBudgetBytes,
    logger: ctx.logger,
  })
  /**
   * Paper_annotate：把 agent 的回答/笔记写回某一段旁边（D11 的「工具写回页边」）。
   *
   * 依赖全部经 deps 注入 —— 工具模块不 import 同目录协作者，与 Paper_analysis 同一分工。
   * `pathOf` 用 reader-store 的 `readerPathOf` 会写进划线文件，所以这里用边注自己的路径函数。
   */
  const annotateTool = createAnnotateTool({
    // 与 Paper_read / Paper_library 同一套指认：注入上下文里没有 documentId，只能按篇名/路径认。
    findPaper: async reference => {
      // 指认字段只从 identityRecordOf 取（与 Paper_read / Paper_library 同一份），
      // 这里只额外挂上已 hydrate 的 document 供写回时使用。
      const list = (await rawDocuments()).map(raw => {
        const document = hydrateDocument(raw)
        return { ...identityRecordOf({ ...raw, ...document, id: raw.id }), document }
      })
      const hit = identifyDocument(list, reference)
      if (hit.document === undefined) return { error: hit.error, code: hit.code }
      return { documentId: hit.document.id, document: hit.document.document }
    },
    pathOf: document => discussionPathOf(document),
    readPayload: path => readDiscussionForWrite(path),
    writePayload: (path, payload) => writeDiscussion(path, payload),
    /**
     * 边注写入在这篇论文的**文档写锁**里跑。
     *
     * 🔴 不能用进程内队列（曾经是 discussionGate）：边注与 Markdown 同目录同主名，改名会换主名，
     * 队列既挡不住第二个宿主，也挡不住同进程的改名 —— 那样写回的边注会留在旧主名文件里，
     * 面板上一条都看不到。/marks 的写锁注释记的是同一条实测伤害，这里按同一把锁办。
     *
     * 锁内重新取记录交给 pathOfFresh：改名后路径要按锁内那份算，不能沿用锁外的结论。
     */
    serialize: (documentId, operation) => repository.withDocumentWrite(documentId, async () => {
      // 🔴 readerDocumentOf 是 async 的（冷归档要读盘）：漏掉 await 会把它当成"记录存在"，
      // 于是 pathOfFresh 拿到一个 Promise 算出的空路径，写回直接报"无处写回"。
      const fresh = await readerDocumentOf(await repository.snapshot(), documentId)
      return await operation(fresh === undefined || fresh === null ? undefined : hydrateDocument(fresh))
    }),
    deleteThread,
    appendThread,
    answerThread,
    // 目录里印的是 [b:p2-h1 .. b:p4-p7] 这种区间写法，块 id 本身没有 b: 前缀 ——
    // 照目录抄下来的地址必须能直接用（否则 section 报找不到、annotate 写成孤儿）。
    normalizeBlockId,
    // 块 id 存在性校验：notice 非空时无法核实锚点，工具保留原文件并返回可重试失败。
    blockIdsOf: async document => {
      const { blocks, notice } = await readerBlocksOf(documentPaths(document).contentPath)
      if (notice !== '') return null
      return blocks.map(block => block.id)
    },
    // 目录里的 `#序号` 指第几节：按**同一份层级**（headingLevels 排序后的文档顺序）
    // 折成那一节的块 id。用原始块顺序会让序号与目录对不上 —— 两者必须同一口径。
    headingIdsOf: async document => {
      const { blocks, notice } = await readerBlocksOf(documentPaths(document).contentPath)
      if (notice !== '') return null
      // 与目录同一口径：被上游误标成标题的正文不进目录，也不占序号。
      return visibleHeadingIndexes(blocks).map(index => blocks[index].id)
    },
  })

  /**
   * Paper_library：模型侧的文献库入口。
   *
   * 读走 libraryView（与侧栏同一份视图，冷归档也算），写走 runLibraryRequest
   * （与 /library、/item、/rename、/export 同一套函数与写锁）—— 工具不留自己的状态。
   */
  /**
   * 一篇论文的引用元数据。
   *
   * 🔴 `Paper_library get` 与 `Paper_library citation` 必须走同一份实现：两条路径各拼一遍输入
   * 时，同一条论文在一边是 5 位作者、在另一边是「首作者 + 等」—— 审计看到的与导出的不是
   * 同一套值，而两边都「看起来正常」。
   *
   * 冷归档记录同样支持：`rawDocuments` 的口径是热记录 + archive/。
   */
  async function citationMetadataOf(documentId) {
    const raw = (await rawDocuments()).find(record => record?.id === documentId)
    if (raw === undefined) return undefined
    return await effectiveMetadata(raw)
  }

  const libraryTool = createLibraryTool({
    list: async ({ sessionId, ...list }) => {
      const state = sessionId ? await repository.snapshot() : null
      const injectedIds = state?.selections[sessionId]?.desired ?? []
      // 🔴 `injected` 是**服务端**过滤：`library-catalog` 的 compile 见到 request.injected
      // 就按 request.injectedIds 收窄，而它只能从这次请求里拿。只把 id 附在返回结果上、
      // 不传进去，SQL 侧拿到的就是空集合 —— 表现为「刚注入的论文，injected 查询一条都没有」。
      const view = await libraryView(list?.injected === true ? { ...list, injectedIds } : list)
      return { ...view, injectedIds }
    },
    paged: true,
    view: async ({ sessionId } = {}) => {
      const view = await libraryView()
      const state = sessionId ? await repository.snapshot() : null
      return { library: view.library, items: view.items, injectedIds: state?.selections[sessionId]?.desired ?? [] }
    },
    metadataOf: citationMetadataOf,
    run: request => toolHost.runLibraryRequest(request),
    // list 的 unbound 过滤要问「这个文件夹还在不在」。只在开着那一个过滤时才会逐条调用 ——
    // 每次库视图都 stat 一遍七十多条记录，是给侧栏轮询白付的钱。
    dirExists: async dir => {
      if (typeof dir !== 'string' || dir === '') return false
      try { return (await stat(dir)).isDirectory() } catch { return false }
    },
  })

  /**
   * Paper_read：模型侧的「按结构读一篇」。
   *
   * papers 用 rawDocuments（热记录 + 冷归档），与文献库列表同一口径 —— 模型不该因为某篇
   * 久未打开被驱逐进 archive/ 就「找不到」。冷记录的路径要先 hydrate。
   */
  const readTool = createReadTool({
    // 跨篇检索走执行侧的同一个函数：候选池、集合范围、块切分都在那边（工具侧零 IO）。
    search: request => toolHost.searchPapers(request),
    papers: async () => (await rawDocuments()).map(raw => {
      const document = hydrateDocument(raw)
      return {
        id: raw.id,
        pdfName: document.pdfName ?? raw.pdfName,
        pdfPath: document.pdfPath,
        markdownPath: document.markdownPath,
        // 与库视图同一口径：模型读到一篇时也该知道它的工作区文件夹在哪。
        sourceDir: typeof document.sourceDir === 'string' ? document.sourceDir : '',
        sourcePdfPath: typeof document.sourcePdfPath === 'string' ? document.sourcePdfPath : '',
        title: document.title ?? raw.title,
        authors: document.authors ?? raw.authors,
        year: document.year ?? raw.year,
      }
    }),
    read: request => toolHost.readPdf(request),
  })

  registerPaperTools(ctx, [pdfAnalysisTool, annotateTool, libraryTool, readTool], runtimeRoot(config), true, withLegacyActivationOperation)

  // 目录扫描器也留注入缝：与 pickFolder 同理，让 /scan 能测到"子目录读不动"这类真实分支
  // （os 层的不可读目录在 Windows 上要靠 ACL，测试里造不出来）。
  const scanFolder = typeof config.scanFolder === 'function' ? config.scanFolder : scanPdfFolder
  // ---- 术语表（T22）----
  // 🔴 存**插件 runtime**、全局生效（访谈结论）：术语是跨论文的稳定译法，一篇一份要重复维护。
  // 它不跟 PDF 走，所以也不能指望"拷贝论文目录"带走它 —— 这是与划线/笔记刻意相反的一处。
  const glossaryFile = glossaryPathOf(runtimeRoot(config))
  const adminWriteRoutes = preferenceRoutes(ctx, config, {
    settings: async () => (await repository.snapshot()).settings,
    updateSettings: patch => repository.update(state => Object.assign(state.settings, patch)),
    glossary: () => readGlossary(glossaryFile),
    // Keep strict read, edit and publish under the same cross-process lock.
    editGlossary: edit => repository.withNamedWrite('glossary', async () =>
      edit(await readGlossaryForWrite(glossaryFile), async (next, view) => json(view(await writeGlossary(glossaryFile, next))))),
  })
  /**
   * 术语表读取的**降级口径**：读不出来（文件被删、被写坏、权限问题）一律当空表，
   * 由调用方决定是"没有术语"还是报错。翻译路径必须用它 —— 一个坏掉的术语表文件
   * 绝不能让整篇论文翻不了（术语是增强，不是前置条件）。
   */
  const glossaryBlockFor = async () => {
    try {
      return buildGlossaryBlock((await readGlossary(glossaryFile)).entries)
    } catch (error) {
      ctx.logger.warn(`dsh-paper glossary: 术语表读取失败，本次翻译按无术语处理：${errorText(error)}`)
      return ''
    }
  }

  // ---- 导出（T23）----
  /**
   * 把一篇论文的图片读成 export.js 要的 `assets` 映射。
   *
   * 🔴 图片**必须由调用方读盘**：export.js 是纯函数、零 IO（它自己的注释就是这么写的）。
   * 两类图各按 export.js 认得的键组织：
   *   - 正文图：块里的 `imagePath` 是相对 `analysis/` 的相对路径 —— 原样当键；
   *   - 原页图：export.js 按 `pages/<页码>.<ext>` 与 `page-<页码>.<ext>` 试取，
   *     所以这里把渲染出来的页图按前一种键塞进去（见它自己那句"这是唯一一处猜"）。
   *
   * 读不出来的图**直接不进映射** —— export.js 对缺失的图会退化成占位句，不抛。
   * 单张图有上限：一篇 50 页的论文把全部页图内联进来能到十几 MB，导出的 HTML 会大到打不开。
   */
  async function exportAssetsOf(document, blocks) {
    const assets = {}
    const readInto = async (key, path) => {
      try {
        const data = await readFile(path)
        if (data.byteLength === 0 || data.byteLength > MAX_EXPORT_ASSET_BYTES) return
        assets[key] = { mime: mimeOfPath(path), base64: data.toString('base64') }
      } catch {
        // 缺图 / 读不动都只是"这张不进导出"，不影响其余内容。
      }
    }
    const paths = documentPaths(document)
    const base = dirname(paths.markdownPath)
    for (const block of Array.isArray(blocks) ? blocks : []) {
      const value = typeof block?.imagePath === 'string' ? block.imagePath : ''
      if (value === '') continue
      await readInto(value, resolve(base, value))
    }
    // 原页图：与阅读器同一条渲染链、同一个缓存族（D49），只是宽度取 UI 那一档。
    const pages = [...new Set((Array.isArray(blocks) ? blocks : [])
      .map(block => (Number.isInteger(block?.page) && block.page > 0 ? block.page : null))
      .filter(page => page !== null))].sort((a, b) => a - b).slice(0, MAX_EXPORT_PAGES)
    if (pages.length > 0 && typeof document.pdfPath === 'string' && document.pdfPath !== '') {
      try {
        const rendered = await renderPageImages(
          { pdfPath: document.pdfPath, pages, width: DEFAULT_PAGE_WIDTH, documentId: document.id },
          { cacheDir: pageImageCacheDir, command: config.mineruCommand },
        )
        for (const image of Array.isArray(rendered?.images) ? rendered.images : []) {
          if (!(image?.data instanceof Uint8Array) || image.data.byteLength === 0) continue
          if (image.data.byteLength > MAX_EXPORT_ASSET_BYTES) continue
          assets[`pages/${image.page}.webp`] = { mime: 'image/webp', base64: Buffer.from(image.data).toString('base64') }
        }
      } catch (error) {
        // 渲染器不可用（uvx 缺失 / 超时）不该让整篇导不出来 —— 正文、译文、笔记照常导出，
        // 只是没有原页图。与 /page-image 的 503 是同一条降级口径。
        ctx.logger.warn(`dsh-paper export: 原页图渲染失败，导出不含原页图：${errorText(error)}`)
      }
    }
    return assets
  }

  // ---- 全局文献库（T21）----
  // 🔴 库级数据存 runtime/dsh-paper/library.json，篇级标记存 <PDF目录>/analysis/<主名>.item.json。
  // 两者都是**用户数据**，绝不进 state.json —— 那个文件会被 compact() 重写（D21/D37）。
  const libraryFile = libraryPathOf(runtimeRoot(config))
  /**
   * 库视图：把热记录与冷归档合成一份全局列表，逐篇附上它的 item.json。
   *
   * 🔴 **两种记录都要收**：compact() 会把久未使用的论文驱逐到 archive/（storage.js:372），
   * 只读 state.documents 会让用户发现"我的文献少了"。冷记录同样可能是非 sidecar 形态，
   * 而 itemPathOf 对非 sidecar 返回 ''（不抛）—— 这正是 D101 那条：一篇冷记录不该让整库 500。
   *
   * 读盘一律走降级口径：库文件坏了当空库、某篇的条目坏了当默认条目。库列表是**只读视图**，
   * 任何一篇的坏数据都不该让整个列表打不开。
   */
  const rawDocuments = async () => {
    const state = await repository.snapshot()
    const hot = Object.values(state.documents).filter(document => document && typeof document.id === 'string')
    const hotIds = new Set(hot.map(document => document.id))
    // 🔴 先按 id 过滤，再只给**真正冷**的那几条读 manifest。
    //
    // `archivedDocuments()` 会给 archive 里每一条都读 manifest，而 manifest 读取要读整份
    // Markdown 并逐张校验图片 —— 实测 73 篇 103–126 ms。可热记录**同时**也躺在 archive 里
    // （compact 只是复制过去，热表并不因此少一条），所以先过滤之后一条都不剩：那 100 ms
    // 是纯白花的，而且它挂在每一次检索与每一次库列表上。
    //
    // 冷记录只在热表里没有它时才补进来；「先滤后读」与原口径等价，只是不再为被丢掉的那些付钱。
    // 热记录已有快照，连对应归档 JSON 也跳过；冷记录仍现读。
    const rawCold = (await repository.rawArchivedDocuments({ excludeIds: hotIds }))
      .filter(document => document && typeof document.id === 'string' && !hotIds.has(document.id))
    const cold = []
    for (const document of rawCold) {
      // 单条 manifest 读不出来不算错：退回原始定位记录，与 archivedDocuments() 同一口径。
      try { cold.push(await readDocumentManifest(document, { validateArtifacts: false }) ?? document) } catch { cold.push(document) }
    }
    return [...hot, ...cold]
  }
  /**
   * 「这篇能不能读」的判定缓存：`markdownPath` → { mtimeMs, size, marked }。
   *
   * 判据是「存在、非空、且带 `<!-- b:... -->` 块标记」—— 没有标记的正文虽然读得出来，
   * 但跨篇检索看不见它（`markedSegments` 找不到任何段），对调用方来说等于「读不了」。
   *
   * 🔴 为什么要缓存：判据要读全文（标记散落在正文里，取头部不算数），73 篇是 7.4 MB / 27 ms。
   * 库视图是显式刷新与切视图时拉的，每次都读一遍全文是白花的钱；用 mtime+size 当键，
   * 文件被重新解析（重写）时自然失效，不需要任何显式清理。
   */
  const readableCache = new Map()
  const readableOf = async document => {
    const markdownPath = typeof document.markdownPath === 'string' ? document.markdownPath : ''
    if (markdownPath === '') return false
    let info
    try {
      info = await stat(markdownPath)
    } catch {
      return false
    }
    if (!info.isFile() || info.size === 0) return false
    const cached = readableCache.get(markdownPath)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.marked
    let marked = false
    try {
      marked = (await readFile(markdownPath, 'utf8')).includes('<!-- b:')
    } catch {
      marked = false
    }
    readableCache.set(markdownPath, { mtimeMs: info.mtimeMs, size: info.size, marked })
    return marked
  }
  const libraryItems = async () => {
    const documents = await rawDocuments()
    const items = new Array(documents.length)
    let cursor = 0
    // 限定四路文件读取；按原索引回填，完成先后不改变列表顺序。
    const readItems = async () => {
      while (cursor < documents.length) {
        const index = cursor++
        const raw = documents[index]
        const document = hydrateDocument(raw)
        const path = itemPathOf(runtimeRoot(config), raw)
        const item = path === '' ? normalizeItem(null) : await readItem(path)
        items[index] = {
          documentId: raw.id,
          kind: raw.kind,
          pdfName: typeof raw.pdfName === 'string' ? raw.pdfName : '',
          pdfPath: typeof raw.pdfPath === 'string' ? raw.pdfPath : '',
          markdownPath: typeof document.markdownPath === 'string' ? document.markdownPath : '',
          // 热记录才有这些;冷记录读完 manifest 也会带上。
          available: document.available !== false,
          title: document.title || raw.title || raw.pdfName || '',
          authors: document.authors ?? raw.authors ?? [],
          year: document.year ?? raw.year ?? '',
          // 用户工作区里那篇论文的文件夹（D128 之后 PDF 本体只在 runtime，这是原件位置唯一的记录）。
          // 冷记录同样可能有：它随记录一起进了 archive/。缺就空串，由回读面决定要不要挂这个键。
          sourceDir: typeof document.sourceDir === 'string' ? document.sourceDir
            : (typeof raw.sourceDir === 'string' ? raw.sourceDir : ''),
          sourcePdfPath: document.sourcePdfPath ?? raw.sourcePdfPath ?? '',
          // 能不能读：Markdown 存在且非空。**现 stat**，不信记录上的字段 —— 文件可能被删、被搬。
          // 代价是每篇一次 stat；同一轮里本来就要 readItem 读一次条目文件，stat 比它便宜一个量级。
          readable: await readableOf(document),
          bibliography: bibliographyOf(document.bibliography, document.metadata, document, raw),
          clearedMetadata: Array.isArray(document.clearedMetadata) ? document.clearedMetadata : [],
          metadataSources: document.metadataSources && typeof document.metadataSources === 'object' ? document.metadataSources : {},
          item,
        }
      }
    }
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, documents.length) }, readItems))
    const failure = outcomes.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
    return items
  }
  const libraryCatalog = createLibraryCatalog({ root: runtimeRoot(config), documents: rawDocuments, libraryPath: libraryFile,
    entry: {
      library: async () => libraryService.load(),
      metadata: raw => ({ itemPath: itemPathOf(runtimeRoot(config), raw), readDocument: hydrateDocument(raw),
        identity: { id: raw.id, pdfName: raw.pdfName, pdfPath: raw.pdfPath, artifact: raw.artifact, title: raw.title,
          sourceDir: raw.sourceDir, manifest: raw.manifest ?? raw.manifestPath ?? raw.dshPaperPath,
          metadata: raw.metadata, bibliography: raw.bibliography, clearedMetadata: raw.clearedMetadata,
          metadataSources: raw.metadataSources, kind: raw.kind,
          available: raw.available, lastUsedAt: raw.lastUsedAt, outline: raw.outlineText } }),
      sourceExists: async path => {
        if (typeof path !== 'string' || path.trim() === '') return false
        try { return (await stat(path)).isDirectory() } catch { return false }
      },
      read: async (raw, meta) => {
        const document = hydrateDocument(raw)
        const path = itemPathOf(runtimeRoot(config), raw)
        const item = path === '' ? normalizeItem(null) : await readItem(path)
        return { documentId: raw.id, kind: raw.kind,
          pdfName: typeof raw.pdfName === 'string' ? raw.pdfName : '',
          pdfPath: typeof raw.pdfPath === 'string' ? raw.pdfPath : '',
          markdownPath: typeof document.markdownPath === 'string' ? document.markdownPath : '',
          available: document.available !== false,
          title: document.title || raw.title || raw.pdfName || '',
          authors: document.authors ?? raw.authors ?? [],
          year: document.year ?? raw.year ?? '',
          sourceDir: typeof document.sourceDir === 'string' ? document.sourceDir : (typeof raw.sourceDir === 'string' ? raw.sourceDir : ''),
          sourcePdfPath: document.sourcePdfPath ?? raw.sourcePdfPath ?? '',
          readable: await readableOf(document),
          bibliography: bibliographyOf(document.bibliography, document.metadata, document, raw),
          clearedMetadata: Array.isArray(document.clearedMetadata) ? document.clearedMetadata : [],
          metadataSources: document.metadataSources && typeof document.metadataSources === 'object' ? document.metadataSources : {}, item }
      },
    } })
  // 篇级 `.item.json` 落在 `library/<documentId>/` 子目录里，不在 start() 监听的那三个顶层路径内
  // （一万篇监一万个目录不可行）。条目与库级写入全部经过 `writeAtomic`，订阅那一处即可覆盖
  // 星标 / 状态 / 标签 / 回收站 / 阅读进度 / 标签改名 —— 少这一条，投影会一直显示旧值且不报错。
  // libraryCatalog.start 移到 apply 末尾路由注册全部通过后再启动（避免 apply 中途抛错留下无主的监听任务）。

  const libraryService = createLibraryService({ path: libraryFile, items: libraryItems,
    updateItemLocked: (id, transform) => updateItemWithDocLock(repository, id, transform),
    // 跨实例那一层：界面 /library、集合服务、工具偏好动作全部落在同一把「library」锁上。
    withWrite: operation => repository.withNamedWrite('library', operation),
    itemPath: async id => {
      const raw = await libraryDocumentOf(id)
      return raw ? itemPathOf(runtimeRoot(config), raw) : ''
    } })
  const serializeLibrary = createSerialTail()
  const bibliographyService = createBibliographyService({ repository, allDocuments: rawDocuments, libraryService })
  // Mark actions read and replace one store; serialize them across reader tabs.
  const serializeMarks = createSerialTail()
  const checkImportCollection = async id => {
    if (id === undefined || id === null || id === '') return
    if (!(await serializeLibrary(() => libraryService.load())).collections.some(row => row.id === id)) throw new Error('目标集合不存在')
  }
  /**
   * 库视图。两个分支**必须给同一份随附字段**（sortModes 等）。
   *
   * 🔴 分页分支曾经只回 libraryCatalog.view() 的形状，少了 sortModes，而面板读的正是
   * 分页那一份 —— 客户端的 library?.sortModes 拿不到就退回 ['added']，于是排序下拉里
   * 只有「最近加入」一项，「标题」「最近打开」再也没出现过，且**一条报错都没有**。
   * 加一种排序方式时，漏在这里就等于那种方式在界面上不存在。
   */
  const libraryView = async (list) => {
    const library = await libraryService.load()
    const attached = {
      readStatuses: READ_STATUSES,
      sortModes: SORT_MODES,
      maxCategories: MAX_CATEGORIES,
      // 内置视图桶的键。客户端左栏照它渲染固定分组，不自己编一套名单 ——
      // 名单只有一份（library.js 的 VIEW_KEYS），两边各写一份迟早对不上。
      viewKeys: VIEW_KEYS,
    }
    if (list) {
      const page = await libraryCatalog.view({ ...list, includeTrashed: list.includeTrashed === true,
        order: SORT_MODES.includes(list.order) ? list.order : library.sort })
      return { ...page, ...attached }
    }
    const items = await libraryItems()
    return { library, items, ...attached }
  }
  /** 找到一篇论文的**原始**记录（热优先、冷兜底），与 /reader 同一口径。 */
  const libraryDocumentOf = async documentId => {
    const state = await repository.snapshot()
    const raw = await readerDocumentOf(state, documentId)
    return raw === undefined || raw === null ? null : raw
  }

  // ---- token 用量账本（T24）----
  // 与 glossary 同位置、同口径：全局一份，不进 state.json（那个文件会被 compact() 重写）。
  // 采集点在 lib/translate.js（宿主每次调用发一个 usage chunk），这里只负责把它记进账本。
  const usageFile = usagePathOf(runtimeRoot(config))
  /**
   * 把一次整篇翻译的用量并入账本。
   *
   * 🔴 **读-改-写必须串行**：同一篇的两个批次、或两篇同时翻完时会并发调用，
   * 各自读到同一份旧账再各写一次，后写的那次会把前一次的记录整片抹掉（丢更新）。
   * 队列在结算时一次性回调，但这里不赌调用时序 —— 用一个 promise 链把写入排成一队。
   *
   * 记账失败**不影响翻译**：调用方（translate.js）已经把异常收成一行警告。
   *
   * 🔴 排队用 `createSerialTail`：尾链吞掉失败，返回的 promise 照旧 reject。
   * 两者混成一个（`tail = tail.then(...)`）时，一次写盘失败会让**后续每一次记账**都被跳过。
   */
  const enqueueUsage = createSerialTail()
  const recordUsage = (usage, meta, lease) => {
    const jobId = String(meta?.jobId ?? '')
    const documentId = String(meta?.documentId ?? '')
    const model = meta?.model ?? {}
    // 尾链只管本实例；全局账本还需跨宿主串行，落盘时同时验证账本与翻译租约。
    return enqueueUsage(() => repository.withNamedWrite('usage', async ledger => {
      await lease?.assertOwned()
      const store = await readUsage(usageFile)
      const next = mergeUsage(store, {
        jobId,
        documentId,
        provider: typeof model.provider === 'string' ? model.provider : '',
        model: typeof model.model === 'string' ? model.model : '',
        usage,
      })
      await writeUsage(usageFile, next, [ledger, lease])
    }, { passLease: true }))
  }

  const picker = createPaperPicker(config, join(runtimeRoot(config), 'cache'), sessionCwds)
  const repositoryReady = repository.recoverInterruptedJobs().then(async recovery => {
    const migration = await repository.migratePortableDocuments()
    for (const failure of migration.failures) {
      ctx.logger.warn(`dsh-paper manifest migration: 论文 ${failure.id} 迁移失败，保留原记录：${failure.error}`)
    }
    // D178：把"资产被劈成两套主名"的论文搬回记录那一套。必须在 compact 之前 —— 补上的
    // artifact.contentPath 要随记录一起落盘。自己吞掉异常：这是对账，不是启动前置条件，
    // 一次修不动不该把整个就绪链（续跑解析、解析清单）一起拖下水。
    try {
      await repository.repairSplitStems(ctx.logger)
    } catch (error) {
      ctx.logger.warn(`dsh-paper stem repair: ${errorText(error)}`)
    }
    try {
      await settleOrphanItems(repository, ctx.logger)
    } catch (error) {
      ctx.logger.warn(`dsh-paper item-settle: ${errorText(error)}`)
    }
    // CR-05 启动未完成墓碑清扫：在 compact 与恢复入队之前串行补完中断的永久删除
    try {
      const tombSnapshot = await repository.snapshot()
      for (const [documentId, tomb] of Object.entries(tombSnapshot.purgeTombstones ?? {})) {
        try {
          await purgeDocument({ runtimeRoot: runtimeRoot(config), repository, logger: ctx.logger, documentId, pdfName: typeof tomb?.pdfName === 'string' ? tomb.pdfName : '', tasks: taskStore })
        } catch (error) {
          ctx.logger.warn(`dsh-paper purge 启动墓碑清扫：论文 ${documentId} 补删失败（墓碑保留）：${errorText(error)}`)
        }
      }
    } catch (error) {
      ctx.logger.warn(`dsh-paper purge 启动墓碑清扫失败：${errorText(error)}`)
    }
    await repository.compact()
    const outlineState = await repository.snapshot()
    const outlineMigration = await documentReader.migrateOutlines(await rawDocuments(), outlineState.settings.outlineBudgetBytes)
    for (const failure of outlineMigration.failures) ctx.logger.warn(`dsh-paper outline migration: ${failure.id}: ${failure.error}`)
    // CR-16：先载入并对账 parse-export 清单、补齐持久 hash，再 prune —— 清单内待跑/中断条目的 scratch 全部保留。
    await parseExport.start()
    await parseExport.ensurePersistedHashes()
    const orphans = await resolver.pruneOrphanScratch({ extraKeepDirs: new Set(parseExport.scratchKeepDirs()) })
    if (orphans > 0) ctx.logger.info(`dsh-paper scratch prune: 回收了 ${orphans} 个没有任务记录的临时输出目录`)
    // queued 仅是候选：解析由 worker 认领，翻译还需取得独立的跨宿主租约。
    // resumable 是两种 kind 混在一起的 id,分流必须重新读一次记录 —— 只按 id 排队会把
    // 翻译任务塞进解析池,由解析 worker 去读一条它根本不认识的记录。
    const resumable = recovery?.resumable ?? []
    // 快照只读一次:整目录扫描留下的排队任务可能上百条,逐条 snapshot 会把 state.json 读上百遍。
    const resumableState = resumable.length > 0 ? await repository.snapshot() : undefined
    let resumedParses = 0
    for (const jobId of resumable) {
      const job = resumableState.jobs[jobId]
      if (job?.status !== 'queued') continue
      if (jobKindOf(job) === 'translate') {
        await trackTranslationSettlement(resumeTranslation(job, 'startup'))
        continue
      }
      resolver.enqueue(jobId)
      resumedParses += 1
    }
    // 只给启动时仍被占用的任务一次自动复查机会。崩溃前的最后一次心跳最迟此时过期。
    if (!stoppingTranslations && translationRetries.size > 0) {
      translationRetryTimer = setTimeout(() => {
        translationRetryTimer = undefined
        return trackTranslationSettlement(recheckTranslations())
      }, DEFAULT_LOCK_STALE_MS + 1000)
      translationRetryTimer.unref?.()
    }
    if (resumedParses > 0) ctx.logger.info(`dsh-paper recovery: 继续 ${resumedParses} 个排队中的解析任务`)
    // parseExport.start() 已在上方 prune 之前完成（同一幂等 promise，保证首次请求前就已完成对账）。
  }).catch(error => {
    ctx.logger.warn(`dsh-paper recovery: ${errorText(error)}`)
  })

  // Disposal joins the persisted settlement, including compaction after the terminal state write.
  ctx.effect?.(() => async () => {
    stoppingTranslations = true
    await repositoryReady
    clearTimeout(translationRetryTimer)
    translationRetries.clear()
    translateQueue.pauseAll()
    await Promise.allSettled(translateQueue.trackedIds().map(id => translateQueue.cancel(id, '论文插件已停止，翻译已取消')))
    while (translationSettlements.size > 0) await Promise.all([...translationSettlements])
    // 🔴 **解析也要接管**（HMR / 禁用插件）。过去这里只结算翻译：dispose 已经完成时解析任务仍
    // 是 running，等 SDK 边界放开后，已经被替换掉的旧实例继续发布并写成 ready —— 与新实例的
    // 启动恢复判断（running → 判中断）打架。两条队列各自停新提交、等在飞的收尾，之后旧实例
    // 的任何发布都不再写入（解析池会在超时后关闭；超时没跑完的结果丢弃，日志里说明）。
    try {
      const stopped = await resolver.stop()
      if (!stopped.drained) ctx.logger.warn(`dsh-paper stop: 解析池仍有 ${stopped.active} 个任务在飞，已进入关闭状态`)
    } catch (error) {
      ctx.logger.warn(`dsh-paper stop: 停止解析池失败：${errorText(error)}`)
    }
    try {
      await parseExport.stop()
    } catch (error) {
      ctx.logger.warn(`dsh-paper stop: 停止独立解析队列失败：${errorText(error)}`)
    }
    try { libraryCatalog.stop() } catch (error) { ctx.logger.warn(`dsh-paper catalog stop: ${errorText(error)}`) }
    await repository.tail
  })

  const scheduleSelectionSweep = createSweepScheduler({
    minimumIntervalMs: SELECTION_SWEEP_MIN_INTERVAL_MS,
    ready: repositoryReady,
    run: () => pruneStaleSelections(repository, ctx.sessionPersistence, ctx.logger),
    onError: error => ctx.logger.warn(`dsh-paper selection sweep: ${errorText(error)}`),
  })
  scheduleSelectionSweep()

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'user/message' || !isProducerSource(event.data?.source, name)) return
    const delivered = deliveredPaperState({ snapshotEvents: () => [event] })
    if (!event.data.source.sections?.some(section => section?.name === 'dsh-paper-state')) return
    void repository.update(state => {
      const current = state.selections[session.id] ?? { desired: [], delivered: [] }
      state.selections[session.id] = {
        ...current,
        delivered: delivered.active,
        deliveredUnavailable: delivered.unavailable,
      }
    }).catch(error => ctx.logger.warn(`dsh-paper delivery state: ${errorText(error)}`))
  })

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (decision === undefined || decision.kind === 'reject' || step !== 1 || signal?.aborted) return decision
    const session = agent?.session
    if (!session || !validId(String(session.id))) return decision
    const cwd = ctx.get('workingDirectory')?.get?.(session) ?? session.header?.cwd
    if (isAbsolute(cwd ?? '')) sessionCwds.remember(String(session.id), cwd)
    try {
      await repositoryReady
      const state = await repository.snapshot()
      const selection = selectionView(state, String(session.id))
      const deliveredState = deliveredPaperState(session)
      const documents = new Map()
      for (const id of new Set([...selection.desired, ...deliveredState.active, ...deliveredState.unavailable])) {
        const document = state.documents[id]
        documents.set(id, document
          ? await documentReader.usableDocument(document, state.settings.outlineBudgetBytes)
          : { id, pdfName: id, markdownPath: '', unavailable: true })
      }
      const message = buildContextMessage({
        desiredIds: selection.desired,
        deliveredState,
        documents,
        id: randomUUID(),
        contextBudgetBytes: state.settings.contextBudgetBytes,
      })
      if (!message) return decision
      return { ...decision, messages: [message, ...(decision.messages ?? [])] }
    } catch (error) {
      ctx.logger.warn(`dsh-paper context: ${errorText(error)}`)
      return decision
    }
  }, { prepend: true })

  /**
   * 把一批论文挂到会话侧栏：整批一次状态写入。
   *
   * 逐篇 attach 会在 state.json 最大的时候（任务已全部入队）多写 N 遍全量状态，实测 300 篇
   * 里约三分之一的时间花在这上面；关联动作本身没有单篇成败的差别，合成一次也就能一次失败，
   * 那时如实报"这批都没挂上"比逐篇伪造独立成败更准。
   */
  async function attachDocumentsToSession(sessionId, documentIds) {
    if (documentIds.length === 0) return
    await repository.update(state => {
      for (const documentId of documentIds) attachDocument(state, sessionId, documentId)
    })
  }

  /**
   * 添加一篇 PDF 并把结果挂到会话侧栏:`/add` 与 `/scan` 走同一对动作（解析/入队 → 关联会话）。
   *
   * 关联失败与解析/入队失败必须分开返回:走到关联这一步时任务已经入队、远端可能已经受理并按量
   * 计费,把它混进"没能添加"会让用户以为无事发生——而那篇论文在面板里既看不见,又因为
   * `hidden:false` 不会被 compact 回收。调用方拿到 `attachError` 要如实说"已入队但没显示"。
   */
  async function addPdfToSession(pdfPath, sessionId) {
    const result = await resolver.add(pdfPath, sessionId)
    const documentId = result.document?.id ?? result.job?.documentId
    if (typeof documentId !== 'string') return { result, attachError: '解析结果缺少论文 ID，未能挂到侧栏' }
    try {
      await attachDocumentsToSession(sessionId, [documentId])
    } catch (error) {
      return { result, attachError: errorText(error) }
    }
    return { result }
  }

  function sameQueuedTranslation(job, candidate) {
    return jobKindOf(job) === 'translate' && job.status === 'queued' && job.id === candidate.id &&
      job.documentId === candidate.documentId && job.createdAt === candidate.createdAt
  }

  // 暂停只管本宿主，不碰对端仍在续租的任务。定时器到期后只由用户主动「继续」再触发。
  async function recheckTranslations() {
    if (stoppingTranslations || translateQueue.isPaused() || !translationRetries.size) return
    const state = await repository.snapshot()
    for (const candidate of [...translationRetries.values()]) {
      if (stoppingTranslations || translateQueue.isPaused()) return
      if (!translationRetries.has(candidate.id)) continue
      if (!sameQueuedTranslation(state.jobs[candidate.id], candidate) || translateQueue.has(candidate.documentId)) {
        translationRetries.delete(candidate.id)
        continue
      }
      await trackTranslationSettlement(resumeTranslation(candidate, 'recheck'))
    }
  }

  async function resumeTranslation(candidate, reason) {
    if (stoppingTranslations) return
    const lease = await repository.claimTranslation(candidate.documentId)
    if (!lease) {
      if (reason === 'startup') translationRetries.set(candidate.id, candidate)
      if (reason === 'recheck') {
        ctx.logger.info(`dsh-paper recovery: 翻译任务 ${candidate.id} 的租约仍被占用，停止自动复查。若原宿主已退出，等租约过期后点击全局「暂停」再「继续」。`)
      }
      return { skipped: 'already-queued' }
    }
    translationRetries.delete(candidate.id)
    const reservation = { lease }
    return resumeClaimed(candidate, reservation).finally(() => reservation.lease?.release())
  }

  async function resumeClaimed(candidate, reservation) {
    // 取锁前的检查只用于跳过已完成的任务；真正派发仍以取锁后的快照为准。
    const { id: jobId, documentId } = candidate
    const state = await repository.snapshot()
    const job = state.jobs[jobId]
    if (!sameQueuedTranslation(job, candidate)) return { skipped: 'already-queued' }
    if (typeof config.resumeTranslate === 'function') return config.resumeTranslate(jobId)
    const raw = state.documents[documentId] ?? await repository.archivedDocument(documentId)
    const translation = resumeOptions(job)
    if (!raw || !translation) {
      const error = !raw ? '论文记录已不在，无法续跑' : missingTranslationOptions
      await settleTranslation(jobId, { status: 'failed', error, requiresSelection: !translation }, reservation.lease)
      return { skipped: error }
    }
    // 必须重新 hydrate：state.json 保存的是相对路径。只在原范围内增量补译。
    reservation.job = { ...job, translation }
    reservation.document = hydrateDocument(raw)
    const outcome = await enqueueReserved(reservation)
    if (outcome.error) throw outcome.error
    return outcome.result
  }

  // 旧任务没有这些字段时，不能沿用新请求的缺省值（全文、当前设置语言）。
  function resumeOptions(job) {
    const saved = job.translation
    if (!saved?.scope) return null
    return validateTranslation({ ...saved, incremental: true, translateAll: false }, {}).value ?? null
  }

  const missingTranslationOptions = '无法确认原翻译范围或目标语言，请重新选择范围和语言后发起翻译'

  /** 打开文献时按设置启动自动翻译。范围待确认的旧任务只能由用户重新发起。 */
  async function autoTranslate(document, sessionId) {
    const state = await repository.snapshot()
    if (state.settings?.translationAuto !== true) return { skipped: 'auto-off' }
    // 宿主没有可用的 llm 服务时同样整篇跳过，理由与上面那条一致：排进队列只会在下一次调度里
    // 被 runBatch 的开头判死，用户看到的是「已开始」紧跟一张失败卡片，中间什么都没发生过。
    // 响应里那声 reason 就是给这种情况用的。
    if (typeof (translateHostOptions() ?? {}).llm?.prepareCall !== 'function') return { skipped: 'no-llm' }
    if (translateQueue.has(document.id)) return { skipped: 'already-queued' }
    const latest = Object.values(state.jobs)
      .filter(job => jobKindOf(job) === 'translate' && job.documentId === document.id)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0]
    if (latest?.requiresSelection) return { skipped: missingTranslationOptions }
    // 对端在启动复查结束后才退出：重新打开仍续原任务，不用当前设置另建一份。
    if (latest?.status === 'queued') return resumeTranslation(latest, 'open')
    // 🔴 已经译完了就**不要再排一次**（D157）。文献库里每打开一篇都会走到这里，而增量翻一篇
    // 已译完的论文一个块都不需要翻 —— 排进去只会产出零译出的空任务，用户看到的是
    // 「都翻译完了为什么还有排队」。判据与真正翻译时**同一套**（planTranslation +
    // pendingForIncremental），所以这里说"没得翻"时，真跑一遍也确实是零个块。
    const scope = translationScopeOf(state.settings)
    const pending = await translationPendingOf(document, scope)
    if (pending.error === '' && pending.pending === 0) return { skipped: 'already-translated' }
    const translation = translationOptions({ scope, incremental: true }, state.settings)
    const outcome = await beginTranslation(document, sessionId, translation)
    return outcome.started ? outcome.result : { skipped: outcome.reason }
  }

  /**
   * 一篇论文在 scope 下**还有多少块没译、已经译了多少块**（D177 的一键翻译靠它决定哪几篇要排队）。
   *
   * 判据与 autoTranslate 的 already-translated 分支完全同源（planTranslation + pendingForIncremental），
   * 所以这里报 0 时真排一遍也确实是零个块、零笔开销。
   *
   * @returns {Promise<{pending: number, translated: number, total: number, error: string}>} error 非空 = 这篇现在翻不了（缺 Markdown / 缺块列表）。
   */
  async function translationPendingOf(document, scope) {
    const planned = await planTranslation({ document, scope })
    if (planned.error !== undefined) return { pending: 0, translated: 0, total: 0, error: planned.error }
    const pending = pendingForIncremental(planned.blocks, planned.existing)
    let translated = 0
    for (const block of planned.blocks) {
      const id = typeof block?.id === 'string' ? block.id : ''
      if (id === '') continue
      const zh = planned.existing?.[id]?.zh
      if (typeof zh === 'string' && zh.trim() !== '') translated += 1
    }
    return { pending: pending.length, translated, total: planned.blocks.length, error: '' }
  }

  /**
   * 重排**已经失败**的翻译（D179）。
   *
   * 🔴 为什么不是"重试那条记录"：一条翻译任务的失败**不会**让它所属的论文变成"没译完"——
   * pendingForIncremental 只看译文里有没有那一块，失败块照旧算没译。所以真正要做的事
   * 与一键翻译完全相同（把还没译的块排上），差别只在**范围**：只挑现在挂着 failed 记录的论文。
   * 另起一条重试通道会让"失败"与"重排"两套判据各说各话，最后总有一边对不上。
   *
   * 单篇用 documentId；不给就取范围里所有还挂着 failed 翻译记录的论文。
   */
  async function retryFailedTranslations(sessionId, documentId) {
    const snapshot = await repository.snapshot()
    const scope = translationScopeOf(snapshot.settings)
    let targets = []
    // 每篇最新的那条翻译记录：单篇形态从 snapshot 里找，会话形态顺手就在 latestJob 里。
    // 「其实已经译完」的失败记录要靠它结案（见下面 pending === 0 分支）。
    const latestJob = new Map()
    if (typeof documentId === 'string' && documentId !== '') {
      targets = [documentId]
      for (const job of Object.values(snapshot.jobs)) {
        if (jobKindOf(job) !== 'translate' || job.documentId !== documentId) continue
        const seen = latestJob.get(documentId)
        if (seen === undefined || String(job.createdAt ?? '') > String(seen.createdAt ?? '')) latestJob.set(documentId, job)
      }
    } else {
      const attached = new Set(selectionView(snapshot, sessionId).documentIds)
      for (const job of Object.values(snapshot.jobs)) {
        if (jobKindOf(job) !== 'translate') continue
        // 🔴 范围与 /state 里「需手动重试 N」的统计同源（sessionId 匹配 **或** 在侧栏）。
        // 曾经只认侧栏：统计把「带本会话 sessionId、但论文已被移出侧栏」的失败也数进去，
        // 动作却够不着它们 —— 实测 3 篇全军覆没，targets 空、queued=0，点按钮毫无反应。
        if (job.sessionId !== sessionId && !attached.has(job.documentId)) continue
        const seen = latestJob.get(job.documentId)
        if (seen === undefined || String(job.createdAt ?? '') > String(seen.createdAt ?? '')) latestJob.set(job.documentId, job)
      }
      targets = [...latestJob.values()].filter(job => RETRYABLE_JOB_STATUSES.includes(job.status)).map(job => job.documentId)
    }
    const failures = []
    const entries = await mapWithConcurrency(targets, BATCH_TRANSLATE_CONCURRENCY, async id => {
      const previous = latestJob.get(id)
      // 用户主动重试的历史失败记录仍按设置；恢复时已提示重选的记录不能被批量重试放宽。
      const translation = previous?.translation === undefined && !previous?.requiresSelection && previous?.status !== 'queued'
        ? translationOptions({ scope, incremental: true }, snapshot.settings)
        : resumeOptions(previous)
      if (!translation) throw new Error(missingTranslationOptions)
      return { ...await translationBatchEntry(snapshot, id, translation.scope), translation }
    })
    const probed = entries.map((result, index) => (result.ok ? result.value : { documentId: targets[index], pdfName: '', document: undefined, pending: 0, translated: 0, total: 0, error: result.error }))
    const planned = []
    const settled = []
    let unchanged = 0
    for (const entry of probed) {
      if (entry.error !== '') { failures.push({ documentId: entry.documentId, pdfName: entry.pdfName, error: entry.error }); continue }
      if (entry.pending === 0) {
        unchanged += 1
        // 「失败」只是那一次的结论：这篇现在没有待译块了（后来补齐了，或原文变了）。
        // 记录不结案的话，统计永远显示「需手动重试 N」，而按钮每次都判"已翻完" —— 死循环。
        const job = latestJob.get(entry.documentId)
        if (job && RETRYABLE_JOB_STATUSES.includes(job.status)) settled.push(job.id)
        continue
      }
      planned.push(entry)
    }
    const { queued, queuedBlocks, skipped } = await submitTranslationBatch(planned, sessionId, failures, settled)
    if (queued > 0) { try { await repository.compact() } catch { /* 整理失败不影响已排队的任务 */ } }
    return { scanned: targets.length, queued, blocks: queuedBlocks, unchanged, skipped, failures }
  }

  /**
   * 一键翻译（D177）的单篇探测：这一篇是谁、还有多少块没译、已译多少、翻不了的话为什么。
   *
   * 用 readerDocumentOf 而不是直接查 state.documents —— 冷论文（已归档、不在热表里）同样要能翻，
   * 而八条论文路由共用这一处查找（见 readerDocumentOf 的注释）。
   *
   * @returns {Promise<{documentId: string, pdfName: string, document: object|undefined, pending: number, translated: number, total: number, error: string}>}
   */
  async function translationBatchEntry(snapshot, documentId, scope) {
    const document = await readerDocumentOf(snapshot, documentId)
    if (!document) return { documentId, pdfName: '', document: undefined, pending: 0, translated: 0, total: 0, error: '论文已被移除' }
    const pdfName = typeof document.pdfName === 'string' ? document.pdfName : ''
    const counts = await translationPendingOf(document, scope)
    return { documentId, pdfName, document, pending: counts.pending, translated: counts.translated, total: counts.total, error: counts.error }
  }

  // 先按论文认领，再一次写入整批记录。租约独立于文档写锁和 state 锁，等模型时不阻塞其它读写。
  async function submitTranslations(entries, sessionId, settled = []) {
    const reserved = []
    return reserveAndSubmit(entries, sessionId, settled, reserved)
      .finally(() => Promise.all(reserved.map(({ lease }) => lease?.release())))
  }

  async function reserveAndSubmit(entries, sessionId, settled, reserved) {
    for (const entry of entries) {
      const document = hydrateDocument(entry.document)
      const lease = await repository.claimTranslation(document.id)
      if (!lease) continue
      const now = new Date().toISOString()
      const job = {
        id: `job-${randomUUID()}`, kind: 'translate', documentId: document.id, sessionId: sessionId ?? '',
        pdfPath: document.pdfPath, pdfName: document.pdfName, status: 'queued', error: '',
        translation: entry.translation, createdAt: now, updatedAt: now,
      }
      reserved.push({ entry, job, document, lease })
    }
    if (reserved.length || settled.length) {
      await repository.update(state => {
        // 用户另开任务时，旧宿主可能已经退出，留下同一篇的 queued。拿到租约后与新任务
        // 一起提交替换关系，避免旧定时器或下次重启把已替换的范围重新派出去。
        const replacements = new Map(reserved.map(({ job }) => [job.documentId, job]))
        for (const prior of Object.values(state.jobs)) {
          if (jobKindOf(prior) !== 'translate' || prior.status !== 'queued') continue
          const replacement = replacements.get(prior.documentId)
          if (!replacement) continue
          prior.status = 'retried'
          prior.replacementJobId = replacement.id
          prior.updatedAt = replacement.createdAt
        }
        for (const { job } of reserved) state.jobs[job.id] = job
        for (const id of settled) {
          const job = state.jobs[id]
          if (!job || !RETRYABLE_JOB_STATUSES.includes(job.status)) continue
          job.status = 'ready'
          job.error = ''
          job.updatedAt = new Date().toISOString()
        }
      }, reserved.map(({ lease }) => lease))
    }
    const outcomes = []
    for (const reservation of reserved) outcomes.push(await enqueueReserved(reservation))
    return outcomes
  }

  // 单篇、批量和恢复都使用同一处入队边界。入队前失败写明原因，原错误交给调用方。
  async function enqueueReserved(reservation) {
    const { entry, job, document, lease } = reservation
    try {
      const result = await startTranslation(job, document, lease)
      reservation.lease = null // 队列结算接管释放，包括取消和失败。
      return { entry, result }
    } catch (error) {
      if (!stoppingTranslations) await settleTranslation(job.id, { status: 'failed', error: errorText(error) }, lease)
      return { entry, error }
    }
  }

  async function beginTranslation(document, sessionId, translation) {
    const [outcome] = await submitTranslations([{ document, translation }], sessionId)
    if (!outcome) return { started: false, reason: 'already-queued' }
    if (outcome.error) throw outcome.error
    return { started: true, result: outcome.result }
  }

  async function submitTranslationBatch(entries, sessionId, failures, settled = []) {
    const outcomes = await submitTranslations(entries, sessionId, settled)
    let queued = 0
    let queuedBlocks = 0
    for (const { entry, error } of outcomes) {
      if (error) failures.push({ documentId: entry.documentId, pdfName: entry.pdfName, error: errorText(error) })
      else { queued += 1; queuedBlocks += entry.pending }
    }
    return { queued, queuedBlocks, skipped: entries.length - outcomes.length }
  }

  // 只等入队，不占着 HTTP 请求等整篇翻译。任务终态和租约交由同一个 promise 结算。
  async function startTranslation(job, document, lease) {
    // 并发数与输出协议都从**当前设置**现算（D136 / D138）：用户在设置页改完，下一个任务就按新的走。
    const settings = (await repository.snapshot()).settings
    // 🔴 全局闸门的上限也在每次入队时刷新（D157）。设置页那个数答的是"同时几个模型请求"，
    // 与这里现算的批次并发**是同一个数**；闸门是唯一真正限流的那一层。
    translationGate.setLimit(concurrencyOf(settings))
    const batch = {
      document,
      lease,
      // 记账要用它当幂等键（见 runBatch 的 onUsage）。队列只认 batches 数组的形状，
      // 多带两个自己的字段不影响它 —— 它从头到尾只把 batch 原样回调给 runBatch。
      jobId: job.id,
      documentId: document.id,
      // 🔴 会话 id 一路透传到模型请求：opencode-go 那条线路靠 `options.sessionId` 发
      // `x-opencode-session`（网关据此选路并复用 prompt 缓存），不带就只是"没有这个头"。
      // 它不是调用配置，不参与宿主的逐字段比较，所以单独一层往下传，不进 model 路由。
      sessionId: typeof job.sessionId === 'string' ? job.sessionId : '',
      model: resolveTranslationModel(settings),
      ...job.translation,
      protocol: protocolOf(settings),
      // 同一个「并发」数同时管两层：队列的跨文档并发（下面 enqueue 的 options）与
      // 单篇内的批次并发（runBatch → translateDocument）。用户在设置页调的就是"同时几个请求"。
      concurrency: concurrencyOf(settings),
    }
    await lease.assertOwned()
    if (stoppingTranslations) throw new Error('论文插件正在停止，翻译任务留待下次启动。')
    // 不 await 整篇翻译。原 enqueue 的 promise 也是 cancel 的 promise，按原 job.id 唯一结算。
    const queued = translateQueue.enqueue(document.id, [batch], { concurrency: concurrencyOf(settings) })
    trackTranslationSettlement(queued.then(
      summary => settleTranslation(job.id, summaryOutcome(summary), lease),
      error => settleTranslation(job.id, { status: 'failed', error: errorText(error) }, lease),
    ).finally(() => lease.release()))
    return { taskId: document.id, jobId: document.id, job: job.id, state: translateQueue.stats(document.id) }
  }

  /** 把队列的结算摘要折成任务记录的终态字段。 */
  function summaryOutcome(summary) {
    if (summary?.cancelled === true) return { status: 'interrupted', error: '翻译已取消' }
    const failed = summary?.results?.filter(entry => entry.status === 'failed') ?? []
    if (failed.length > 0 && (summary?.completed ?? 0) === 0) {
      return { status: 'failed', error: failed[0]?.error ?? '翻译失败' }
    }
    return { status: 'ready', error: '' }
  }

  /** 写回翻译任务的终态（status / error / 计数 / updatedAt），顺带整理一次状态文件。 */
  async function settleTranslation(jobId, outcome, lease) {
    await repository.update(state => {
      const current = state.jobs[jobId]
      if (!current || current.status !== 'queued') return
      current.status = outcome.status
      current.error = outcome.error ?? ''
      if (outcome.requiresSelection) current.requiresSelection = true
      current.updatedAt = new Date().toISOString()
      if (outcome.completed !== undefined) current.completed = outcome.completed
      if (outcome.failed !== undefined) current.failed = outcome.failed
    }, [lease])
    await repository.compact()
  }

  const resolveTranslationModel = settings => translationModelFor(ctx, settings)

  /**
   * 阅读器/打开动作要的那篇论文：先找热记录，再回冷归档。
   *
   * `/state` 只渲染热记录，所以侧栏里点得到的一定在热表里；一次宿主重启之外的进程
   * （或 compact 刚把它挪进 archive/）会留下"卡片还在、热记录没了"的窗口期。docs 的
   * 同一条路径（resumeTranslation）就是这么兜的，这里保持一致：能按 id 读回来的论文
   * 就不该报 404。
   *
   * @returns {Promise<object|undefined>} 原始（未 hydrate）的文档记录。
   */
  async function readerDocumentOf(state, documentId) {
    const hot = state.documents[documentId]
    if (hot !== undefined) return hot
    // 🔴 冷归档的路径是按 **64 位十六进制** 拼的，repository.archivedDocument 对别的形状直接抛
    // （archivePath 里的 ID 校验）。而 validId 只查字符集，'not-a-hash' 这类能过它 ——
    // 于是任何一条带非哈希 documentId 的请求都会变成 500。这里先按同一条形状收口：
    // 不是哈希就根本没有冷记录可找，直接当"不存在"，由调用方回 404。
    // 这一处是 /reader、/marks、/open、/export、/item、/library 共用的入口，
    // 所以修在这里等于八条路由一起修好。
    if (!/^[a-f0-9]{64}$/.test(String(documentId))) return undefined
    return await repository.archivedDocument(documentId) ?? undefined
  }

  /**
   * 一篇论文的章节树文本，**从磁盘上的 .outline.md 读**。
   *
   * 🔴 outlineText 是缓存字段，热记录里可能根本没有：它不进 state.json（storage 的
   * writeArchivedRecord 显式剔除、compact 也会 delete），冷归档读回来同样没有。所以
   * "记录上有就取、没有就当空" 会让目录抽屉对**每一篇**都显示「没有可用的章节树」——
   * 这正是用户截图报的那条。唯一正确的取法是走 documentView：它按 mtime+size 缓存读盘。
   *
   * 读不出来（没有 outlinePath、文件被删、内容为空）一律给空串，让调用方按"没有目录"降级，
   * 不让一次目录读取变成 500。
   *
   * @param {object} document 已 hydrate 的文档记录。
   * @returns {Promise<string>} 章节树文本；没有就是空串。
   */
  /**
   * 当前配置的目录字节预算。
   *
   * 读不到状态时退回默认值：一次状态读失败不该让目录变成空的 —— 那看起来像「这篇没有章节树」。
   */
  async function configuredOutlineBudget() {
    try {
      return (await repository.snapshot()).settings.outlineBudgetBytes
    } catch { return DEFAULT_SETTINGS.outlineBudgetBytes }
  }

  async function outlineTextOf(document, outlineBudgetBytes) {
    const budget = Number.isFinite(outlineBudgetBytes) ? outlineBudgetBytes : await configuredOutlineBudget()
    const view = await documentReader.documentView(document, budget)
    return typeof view.outlineText === 'string' ? view.outlineText : ''
  }

  /**
   * 一篇论文的划线视图：读盘 → 与**当前**块列表对齐 → 排好序。
   *
   * 🔴 两条路由共用它（/reader 与 /marks 的每次写入），所以"解析口径"只有一份：
   * 两处各写一遍必然漂移成"刚存的划线在响应里和刷新后不一样"。
   *
   * 读不出来（文件被删、被写坏）一律当"还没有划线" —— 用户内容缺失不该让正文打不开，
   * 也不该让一次写入变成 500。没有块列表时返回空数组：那种论文定位不了划线，
   * 把它们全标成 orphan 只会让面板显示一堆"找不到段落"。
   *
   * @param {object} document 已 hydrate 的文档记录。
   * @param {object[]} blocks 已合并译文的块列表。
   * @returns {Promise<object[]>} resolveMarks 的产物。
   */
  async function readerMarksOf(document, blocks) {
    if (!Array.isArray(blocks) || blocks.length === 0) return []
    try {
      const store = await readReaderStore(readerPathOf(document))
      return store === null ? [] : resolveMarks(store, blocks)
    } catch (error) {
      ctx.logger.warn(`dsh-paper marks: 划线读取失败，本篇按无划线处理：${errorText(error)}`)
      return []
    }
  }


  /**
   * 一篇论文的边注视图：读盘 → 与**当前**块列表对齐。
   *
   * 与 {@link readerMarksOf} 同口径（读不出来当空、没有块列表当空），两处行为一致：
   * 用户内容缺失永远只是"暂时看不到"，不会让阅读器打不开。
   *
   * @param {object} document 已 hydrate 的文档记录。
   * @param {object[]} blocks 已合并译文的块列表。
   * @returns {Promise<object[]>} resolveThreads 的产物。
   */
  async function readerThreadsOf(document, blocks) {
    if (!Array.isArray(blocks) || blocks.length === 0) return []
    try {
      const payload = await readDiscussion(discussionPathOf(document))
      return payload === null ? [] : resolveThreads(payload, blocks)
    } catch (error) {
      ctx.logger.warn(`dsh-paper discussion: 边注读取失败，本篇按无边注处理：${errorText(error)}`)
      return []
    }
  }

  /** pause / resume / cancel 三条路由的共用体：队列侧直接按 documentId 操作，结算侧要落到 job 记录上。 */
  async function translationControl(action, documentId, reason) {
    // 缺省 documentId = 全局刹车（D70）。
    if (documentId === undefined || documentId === null || documentId === '') {
      if (action === 'pause') translateQueue.pauseAll()
      else if (action === 'resume') {
        translateQueue.resumeAll()
        await recheckTranslations()
      } else {
        translationRetries.clear()
        for (const id of translateQueue.trackedIds()) void translateQueue.cancel(id, reason)
      }
      return { state: null, paused: translateQueue.isPaused(), running: translateQueue.runningCount() }
    }
    if (!validId(documentId)) {
      const error = new Error('论文 ID 无效')
      error.status = 400
      throw error
    }
    if (action === 'pause') translateQueue.pause(documentId)
    else if (action === 'resume') translateQueue.resume(documentId)
    else void translateQueue.cancel(documentId, reason)
    return { state: translateQueue.stats(documentId) }
  }

  /** 只读路由分组：每一项都能独立答完，返回 undefined 表示不是它的路径。 */
  async function readRoutes(request, url, rest) {
    if (request.method === 'GET' && rest === '/storage-activation') return activationStatus(legacyRoot)
    if (request.method === 'GET' && rest === '/citation-styles') {
      try { return json(await bibliographyService.styles.list()) }
      catch (error) { return json({ error: errorText(error) }, 400) }
    }
    if (request.method === 'GET' && rest === '/export') {
      const file = url.searchParams.get('file')
      if (file !== null) {
        if (!/^[a-f0-9]{64}\.(bib|ris|json|txt)$/.test(file)) return json({ error: '书目导出地址无效' }, 400)
        try {
          return new Response(await readFile(join(runtimeRoot(config), 'exports', file)), { headers: {
            'Content-Type': file.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="bibliography.' + file.split('.').at(-1) + '"',
            'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
          } })
        } catch (error) {
          if (error.code === 'ENOENT') return json({ error: '书目导出不存在，请重新导出。' }, 404)
          throw error
        }
      }
      const documentId = url.searchParams.get('documentId') ?? ''
      const action = url.searchParams.get('action') ?? ''
      if (!/^[0-9a-f]{64}$/.test(documentId) || !['html', 'notes'].includes(action)) return json({ error: '导出地址无效' }, 400)
      const suffix = action === 'html' ? '.html' : '.notes.md'
      try {
        const bytes = await readFile(join(runtimeRoot(config), 'exports', documentId + suffix))
        return new Response(bytes, { headers: {
          'Content-Type': action === 'html' ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="paper' + suffix + '"',
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        } })
      } catch (error) {
        if (error?.code === 'ENOENT') return json({ error: '导出不存在，请重新调用 Paper_library 导出。' }, 404)
        throw error
      }
    }
    for (const group of [adminReadRoutes, readerReadRoutes, libraryReadRoutes, parseReadRoutes]) {
      const response = await group(request, url, rest)
      if (response !== undefined) return response
    }
    return undefined
  }

  /** 写入路由分组：同上，多一个已解析的 body。 */
  async function writeRoutes(request, url, rest, body) {
    if (request.method === 'POST' && rest === '/storage-activation/start') {
      if (legacyActivationFreeze) return json({ error: '新库迁移正在准备中，请稍后查询状态。', code: 'ACTIVATION_ATTEMPT_IN_PROGRESS' }, 409)
      const existingBinding = readActivation(legacyRoot)
      if (existingBinding.state === 'active') return reconcileActivation(ctx, existingBinding)
      if (body.retryOnly === true) return json({ error: '没有已提交的迁移，不能重试启用。', code: 'ACTIVATION_NOT_COMMITTED' }, 409)
      const autoTarget = body.autoTarget === true
      if (autoTarget ? Object.hasOwn(body, 'targetRoot') : typeof body.targetRoot !== 'string' || !body.targetRoot.trim()) {
        return json({ error: '请选择自动建库或指定独立的绝对路径，不能同时使用。', code: 'ACTIVATION_INPUT_INVALID' }, 400)
      }
      if (typeof ctx.get?.('configEditor')?.edit !== 'function' || ctx.fiber?.entry === undefined) {
        return json({ error: '当前配置环境不支持安全保存插件配置；旧库仍保持启用。', code: 'ACTIVATION_CONFIG_EDITOR_UNAVAILABLE' }, 409)
      }
      try {
        if (autoTarget) await repositoryReady
        const active = await startActivation({
          legacyRoot, autoTarget, targetRoot: autoTarget ? undefined : body.targetRoot.trim(),
          // Local HTTP writes are stopped while import/verification runs. Other DSH processes and
          // legacy binaries do not share this in-memory barrier; UI must require them to be closed.
          freezeLegacy: async () => {
            if (legacyActivationFreeze) throw new Error('另一个旧库操作正在进行')
            legacyActivationFreeze = true
            try {
              await repositoryReady
              await waitLegacyActivationDrain()
              await repository.tail
            } catch (error) {
              legacyActivationFreeze = false
              throw error
            }
            return async () => { legacyActivationFreeze = false }
          },
        })
        // Persist the forward config only after the independent binding is durable. If ConfigEditor
        // reconciles back, apply() will still refuse legacy because active.json is authoritative.
        return reconcileActivation(ctx, active)
      } catch (error) {
        return json({ error: errorText(error), code: error.code ?? 'ACTIVATION_FAILED',
          ...(error.reasons ? { reasons: error.reasons } : {}), ...(error.state ? { state: error.state } : {}),
          ...(error.committed !== undefined ? { committed: error.committed } : {}) }, error instanceof ActivationError ? 409 : 500)
      }
    }
    for (const group of [parseWriteRoutes, translateWriteRoutes, libraryWriteRoutes, readerWriteRoutes, adminWriteRoutes]) {
      const response = await group(request, url, rest, body)
      if (response !== undefined) return response
    }
    return undefined
  }

  /** 只读路由（在解析 body 之前）：设置与运行状态。 */
  async function adminReadRoutes(request, url, rest) {
    if (request.method === 'GET' && rest === '/state') {
      scheduleSelectionSweep()
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const state = await repository.snapshot()
      const selection = validId(sessionId) ? selectionView(state, sessionId) : { documentIds: [], desired: [], delivered: [] }
      const documentIds = new Set(selection.documentIds)
      const jobs = Object.values(state.jobs).filter(job => job.sessionId === sessionId || documentIds.has(job.documentId)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      // 解析 worker 是宿主级共享的(默认 4 路并发):本会话之外排队的论文同样占着并发位,
      // 所以进度条用的 progress 只算本会话,queue 给全机口径(侧栏据此提示"还有多少待处理")。
      //
      // 解析与翻译两类任务的并发位是分开的,所以进度与队列都按 kind 各报一份 —— 合成一个
      // 数字会让"待处理"两边都对不上。口径的选择:
      //   progress / queue            —— 解析,字段名与今天完全一致(老侧栏不用改也能跑)
      //   translationProgress / translationQueue —— 翻译,T12 的翻译队列接这里
      // ⚠️ queue / translationQueue 保持"全机"口径:worker 池是宿主级共享的,别的会话排队的
      // 论文同样占着解析并发位,侧栏正靠这个差值提示"含其他会话"。
      //
      // jobs 仍然是本会话的全部任务(两种 kind 都在,每条都带着自己的 kind):侧栏要按 kind
      // 分成两组卡片,宿主只回一类就等于让另一类在面板上凭空消失。
      const allJobs = Object.values(state.jobs)
      const machineParses = summarizeProgress(allJobs)
      const machineTranslations = summarizeProgress(allJobs, { kind: 'translate' })
      // 任务编号回填：jobs 里没有 taskId 字段（任务清单是另一份派生状态），而模型回执里
      // 给的是任务编号 —— 侧栏要把它显示出来，就得在这里按 documentId 反查一次。
      // 清单读失败不影响 /state：它是派生 UI 状态，缺了只是少显示一行编号。
      const taskIdOfDocument = new Map()
      try {
        for (const task of await taskStore.listTasks({ limit: 100 })) {
          for (const item of Array.isArray(task?.items) ? task.items : []) {
            if (typeof item?.documentId === 'string' && item.documentId !== '' && typeof task?.id === 'string') {
              taskIdOfDocument.set(item.documentId, task.id)
            }
          }
        }
      } catch (error) {
        ctx.logger.warn('[dsh-paper] 读任务清单失败（不影响 /state）：' + errorText(error))
      }
      // 会话仍关联、未隐藏的论文：既是要渲染的卡片，也是进度口径的"已完成"兜底来源。
      const attachedDocuments = Object.values(state.documents).filter(document => documentIds.has(document.id) && !document.hidden)
      const readyDocumentIds = attachedDocuments.map(document => document.id)
      return json({
        documents: await Promise.all(attachedDocuments.map(document => documentReader.documentView(document, state.settings.outlineBudgetBytes))),
        // taskId 只在解析任务上有意义（翻译任务不进任务清单）。没有对应编号的记录保持原样，
        // 少一个字段好过给一个查不到的编号。
        jobs: jobs.map(job => {
          const taskId = taskIdOfDocument.get(job.documentId)
          return taskId === undefined ? job : { ...job, taskId }
        }),
        progress: summarizeProgress(jobs, { readyDocumentIds }),
        // 翻译任务的"已完成"兜底集合不能复用论文记录:翻译完成不改 documents 的 ready 语义。
        // T12 有翻译侧的持久证据时在这里补上 readyTranslationDocumentIds,现在只能按任务记录算。
        translationProgress: summarizeProgress(jobs, { kind: 'translate' }),
        queue: { pending: machineParses.pending, running: machineParses.running },
        // 全局刹车态（D70）：侧栏据此决定显示「暂停翻译」还是「继续翻译」。
        translationPaused: translateQueue.isPaused(),
        // 🔴 running 必须读队列，不能从 state.jobs 数：翻译任务的 status 只被写成 queued 与
        // 终态，从来不写 running（全库唯一写 running 的是 resolver.js 的解析任务）。按 jobs 数
        // 会恒得 0，而那些按 running 分支的客户端消费者就全都白写了。
        //
        // 也不要在真正开跑时补写 job.status='running'：storage.js 的 recoverInterruptedJobs
        // 会把 running 判成 interrupted，再用 neverStarted(job) 决定是否自动重排——而 attempts
        // 只有解析侧写，翻译任务恒为空数组，于是「跑到一半宿主退出」会变成自动重排、重复计费。
        // runningCount() 是队列既有的导出，测的是跨文档在飞批次的总数，正是这里该报的口径。
        translationQueue: { pending: machineTranslations.pending, running: translateQueue.runningCount() },
        selection,
        mineru: resolver.describeMineru(),
      })
    }

    if (request.method === 'GET' && rest === '/job') {
      const jobId = url.searchParams.get('id') ?? ''
      // 🔴 `state.jobs` 是 JSON.parse 出来的普通对象，它带 `Object.prototype`：
      // `?id=constructor` 取到的是构造函数本身（truthy），判真后就回 200 而不是 404。
      // 泄露不了数据（`JSON.stringify({job: Object})` 得到 `{}`），但契约是错的 ——
      // 「查不到」必须回 404。`validId` 的 PROTOTYPE_KEYS 正是为这一类读路径准备的。
      if (!validId(jobId)) return json({ error: '任务 ID 无效' }, 400)
      const state = await repository.snapshot()
      const job = state.jobs[jobId]
      return job ? json({ job }) : json({ error: '任务不存在' }, 404)
    }

    if (request.method === 'GET') return adminWriteRoutes(request, url, rest)
  }

  /** 只读路由（在解析 body 之前）：阅读器与批注。 */
  async function readerReadRoutes(request, url, rest) {
    if (request.method === 'GET' && rest === '/pdf-page') {
      const documentId = url.searchParams.get('documentId') ?? ''
      const page = Number(url.searchParams.get('page') ?? 1)
      if (!validId(documentId) || !Number.isSafeInteger(page) || page < 1) return json({ error: '论文 ID 或 PDF 页码无效' }, 400)
      const raw = await readerDocumentOf(await repository.snapshot(), documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      // 裁边开关由客户端按当前视图带下来（?crop=1）；缺省是不裁，与接入前逐字节一致。
      const crop = url.searchParams.get('crop') === '1'
      try { return json(await pdfPageFor(hydrateDocument(raw), page, undefined, crop)) }
      catch (error) { return json({ error: errorText(error) }, error.status ?? 503) }
    }
    // 阅读器数据面（D76）：打开时拉一次，不挂在每 2 秒轮询的 /state 上——把一篇论文的
    // 全文块塞进轮询会让侧栏一直拖着整篇正文。纯读：译文缺失、块列表缺失、JSON 损坏
    // 都在这里降级成"能看多少看多少"，没有一条会让阅读器打不开。
    if (request.method === 'GET' && rest === '/reader') {
      const sessionId = url.searchParams.get('sessionId') ?? ''
      const documentId = url.searchParams.get('documentId') ?? ''
      if (!validId(sessionId)) return json({ error: '会话 ID 无效' }, 400)
      if (!validId(documentId)) return json({ error: '论文 ID 无效' }, 400)
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      const document = hydrateDocument(raw)
      // 续读（D163）：这一篇存下的阅读位置随 /reader 一起下发，面板据此回到上次读到的**段落**。
      // 🔴 走 readItem 而不是直接读文件：条目缺失 / 写坏 / 比本插件更新的版本都降级成默认条目
      // （progress 为 null），与库列表同一口径 —— 读不出来只是"从开头读"，不能让 /reader 变成 500。
      const itemPath = itemPathOf(runtimeRoot(config), raw)
      const path = translationPathOf(document)
      const [item, { blocks, notice }, translation, usageStore, outlineText] = await Promise.all([
        itemPath === '' ? null : readItem(itemPath),
        readerBlocksOf(documentPaths(document).contentPath),
        path === '' ? null : readTranslation(path),
        readUsage(usageFile),
        outlineTextOf(document, state.settings.outlineBudgetBytes),
      ])
      const merged = mergeReaderBlocks(blocks, translation)
      const [marks, threads] = await Promise.all([readerMarksOf(document, merged), readerThreadsOf(document, merged)])
      const usage = summarizeUsage(usageStore, { documentId: document.id })
      return json({
        document: { id: document.id, pdfName: document.pdfName, markdownPath: document.markdownPath },
        localGloss: isLocalTranslation(resolveTranslationModel(state.settings)),
        blocks: merged,
        // 阅读位置（D163）：面板打开时用它回到上次读到的段落。没读过是 null（不是 0）。
        progress: item?.progress ?? null,
        marks,
        threads,
        usage,
        // 章节树（P6）跟着阅读器一起下发：阅读页的目录抽屉要用它。
        // 🔴 现读盘，**不是**读记录上的缓存字段 —— 那个字段不进 state.json，照抄它会让
        // 每一篇的抽屉都显示「没有可用的章节树」（用户截图报的正是这条）。
        outlineText,
        stats: translation?.stats ?? null,
        notice,
      })
    }

    // 单篇条目（T21）。与 /library 分开是因为面板改一个标签后只想回这一篇，
    // 不必重拉整库（一篇论文一个文件，整库读取是 N 次读盘）。
    if (request.method === 'GET' && rest === '/item') {
      const documentId = url.searchParams.get('documentId') ?? ''
      if (!validId(documentId)) return json({ error: '论文 ID 无效' }, 400)
      const raw = await libraryDocumentOf(documentId)
      if (raw === null) return json({ error: '论文不存在' }, 404)
      const path = itemPathOf(runtimeRoot(config), raw)
      return json({ documentId, item: path === '' ? normalizeItem(null) : await readItem(path) })
    }

    // token 用量（T24）。documentId 可选：不带就是全机口径，带上就是这一篇。
    // 读不出来一律空账本（readUsage 的降级），所以这条路由不会因为账本坏掉而 500。
    if (request.method === 'GET' && rest === '/usage') {
      const documentId = url.searchParams.get('documentId') ?? ''
      const store = await readUsage(usageFile)
      return json({
        summary: summarizeUsage(store, validId(documentId) ? { documentId } : {}),
        // 明细按时间倒序给最近若干条：面板要能说清"这些数字是哪几次调用攒出来的"。
        // 全量返回会让一次 200 篇的批量翻译回一份几千条的 JSON，而面板只画最近几条。
        recent: Object.values(store.records)
          .sort((left, right) => String(right.at).localeCompare(String(left.at)))
          .slice(0, MAX_USAGE_RECORDS)
          .map(record => ({ documentId: record.documentId, provider: record.provider, model: record.model, usage: record.usage, at: record.at })),
        total: Object.keys(store.records).length,
      })
    }

    return undefined
  }

  async function pdfPageFor(document, page, blocks, crop = false) {
    return nativePage(document, page, crop, readerPages, { cacheDir: pageImageCacheDir, command: config.mineruCommand },
      async native => pdfPageGroups(native, blocks ?? (await readerBlocksOf(documentPaths(document).contentPath)).blocks))
  }

  /** 只读路由（在解析 body 之前）：文献库。 */
  async function libraryReadRoutes(request, url, rest) {
    // 全局文献库（T21）。列表从「按会话」提升为「全局」——换会话看到同一份。
    // 会话维度只记「我关注哪几篇」（那是 state.selections 的事），这里给的是全部论文。
    if (request.method === 'GET' && rest === '/library') {
      let selection = {kind:'view', name:'all'}, tags = []
      try {
        const value = url.searchParams.get('selection')
        selection = value ? JSON.parse(value) : selection
        const rawTags = url.searchParams.get('tags')
        const parsedTags = rawTags ? JSON.parse(rawTags) : []
        if (Array.isArray(parsedTags)) tags = parsedTags.filter(row => typeof row === 'string').map(String)
      } catch (error) { return json({ error: '文献库筛选参数无效：' + errorText(error) }, 400) }
      if (!selection || typeof selection !== 'object' || typeof selection.kind !== 'string' || typeof selection.name !== 'string') {
        return json({error:'文献库视图参数无效'},400)
      }
      // ?allIds=1 = 取整个匹配范围（批量操作要用全量），否则只取一页（?page 仅用于缓存键）。
      const view = url.searchParams.get('allIds') === '1'
        ? await libraryView({ selection, status: url.searchParams.get('status') ?? '', tags,
          query: url.searchParams.get('query') ?? '', all: true,
          order: url.searchParams.get('sort') || url.searchParams.get('order') || undefined })
        : await libraryView({ selection, status: url.searchParams.get('status') ?? '', tags,
          // 客户端窗口刷新一次取整个挂载窗口（上限 300 条），limit 上限放宽到 400 避免刷新截断。
          query: url.searchParams.get('query') ?? '', limit: Math.max(1, Math.min(400, Number(url.searchParams.get('limit')) || 50)),
          lite: url.searchParams.get('lite') === '1',
          offset: Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0),
          order: url.searchParams.get('sort') || url.searchParams.get('order') || undefined })
      // 注入集合按会话给（?sessionId=）。库本身是全局的，只有「当前会话关注哪几篇」随会话
      // 变化 —— 主栏批量条的注入按钮要按它切换「注入所选 / 取消注入」两态。
      const sessionId = url.searchParams.get('sessionId') ?? ''
      if (sessionId === '') return json(view)
      const state = await repository.snapshot()
      return json({ ...view, injectedIds: state?.selections?.[sessionId]?.desired ?? [] })
    }

    return undefined
  }

  /** 只读路由（在解析 body 之前）：解析与导入。 */
  async function parseReadRoutes(request, url, rest) {
    // 右栏「解析」Tab 的清单（GET，无请求体）：与上面那批 GET 同一条规矩 —— 必须在
    // `bodyOf` 之前处理，否则一个不带 `Content-Type: application/json` 的调用方会拿到 415，
    // 而它根本没有请求体可讲。
    if (request.method === 'GET' && rest === '/parse-list') {
      await parseExport.start()
      return json(parseExport.list())
    }

    // 模型拿到的 taskId 必须有地方查回来：SPEC 承诺它是持久编号，而 jobId 只活一个
    // 宿主周期。没有这条路由时，回执里那个编号对调用方是纯装饰。
    if (request.method === 'GET' && rest === '/task') {
      const rawId = url.searchParams.get('id')
      const taskId = typeof rawId === 'string' ? rawId.trim() : ''
      if (taskId === '') return json({ error: '缺少 id：要查的任务编号。' }, 400)
      const task = await taskStore.getTask(taskId)
      if (task === undefined) return json({ error: '任务不存在：它可能已被永久删除，或来自另一台机器。' }, 404)
      const state = await repository.snapshot()
      // 任务的 items 只登记了 documentId，进度仍从 jobs 现算（tasks.js 的既定分工）。
      return json({ task, progress: summarizeTask(task, state.jobs) })
    }

    return undefined
  }

  /** 写入路由（需要 body）：解析与导入。 */
  async function parseWriteRoutes(request, url, rest, body) {
    if (request.method === 'POST' && rest === '/pick') {
      const paths = await picker.files(body)
      // 选择窗口到底回了几个路径，是「一篇还是一整批」的唯一事实来源 —— 侧栏拿到这个数组
      // 就逐篇 /add。用户报过「只选了一篇却像整目录都进来了」，没有这行日志就只能靠猜。
      ctx.logger.info(`dsh-paper pick: 系统窗口返回 ${paths.length} 个路径${paths.length === 0 ? '' : `，例如 ${paths.slice(0, 3).join('、')}${paths.length > 3 ? ` 等 ${paths.length} 个` : ''}`}`)
      return json({ paths })
    }

    // ---- 右栏「解析」Tab（独立通路，POST 部分）----
    //
    // 🔴 这一族路由**只**碰 `parse-export` 自己的那份清单：不建文档记录、不动 state.json 的
    // selections、不写 item.json。用户原话：「不执行其他记录和论文库添加」。
    //
    // 选文件复用 /pick（那条路本来就支持多选），只有"把它加进清单"是新的；
    // 文件夹扫描同样复用 /pick-folder + /scan 的授权与高危确认模型，只是不落库。
    // GET 那一条（/parse-list）与其它 GET 一样排在 `bodyOf` **之前**，见上面 `/usage` 那段。
    //
    // 🔴 **加进清单 ≠ 开始花钱**：`/parse-add` 与 `/parse-scan` 只把条目写成 `pending`，
    // 真正的提交在 `/parse-start`（面板上那一个「开始解析」）。用户要能在花钱前复核这一批。
    if (request.method === 'POST' && rest === '/parse-add') {
      const paths = Array.isArray(body.paths) ? body.paths.filter(path => typeof path === 'string' && path !== '') : []
      if (paths.length === 0) return json({ error: '没有可解析的 PDF 路径' }, 400)
      if (paths.length > MAX_PARSE_ADD) return json({ error: `一次最多添加 ${MAX_PARSE_ADD} 篇` }, 400)
      // 每个路径都先 stat 一次：不存在 / 不是 PDF 的输入要在这里说清，不能等到排队才发现。
      const accepted = []
      const failures = []
      for (const path of paths) {
        try {
          const inspected = await inspectPdf(path)
          accepted.push(path)
          void inspected
        } catch (error) {
          failures.push({ path, error: errorText(error) })
        }
      }
      const added = accepted.length === 0 ? { added: [], skipped: 0 } : await parseExport.add(accepted)
      return json({ ...parseExport.list(), added: added.added.map(item => item.id), skipped: added.skipped, failures })
    }

    // 文件夹扫描：与 /scan 同一套授权与高危确认，差别只在"扫出来的 PDF 进哪个清单"。
    // 共用一个授权表 —— 授权绑定的是"用户刚在窗口里选中的那个目录"，与去哪条通路无关。
    if (request.method === 'POST' && rest === '/parse-scan') {
      const denied = picker.authorize(body)
      if (denied) return denied
      const { pdfs, unreadable } = await scanFolder(body.dir)
      const added = await parseExport.add(pdfs)
      return json({ ...parseExport.list(), added: added.added.length, skipped: added.skipped, unreadable })
    }

    // 「开始解析」：把待办（pending）那批下令开跑。**这是唯一会花钱的那一下**
    // （用户裁定：加进来只是排进清单，先在面板上复核，再点火）。
    if (request.method === 'POST' && rest === '/parse-start') {
      const started = await parseExport.startRun(typeof body.id === 'string' ? body.id : '')
      return json({ ...started, ...parseExport.list() })
    }

    if (request.method === 'POST' && rest === '/parse-remove') {
      const removed = await parseExport.remove(body.id)
      return json({ ...removed, ...parseExport.list() })
    }

    if (request.method === 'POST' && rest === '/parse-retry') {
      const result = await parseExport.requeue(typeof body.id === 'string' ? body.id : '')
      // 回整份清单（含内存态的 done）：只回 items 会让刚导出那几行的灰字在界面上闪没。
      return json({ ...result, ...parseExport.list() })
    }

    if (request.method === 'POST' && rest === '/pick-folder') {
      return json(await picker.folder(body))
    }

    if (request.method === 'POST' && rest === '/scan') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      try { await checkImportCollection(body.collectionId) } catch (error) { return json({ error: errorText(error) }, 400) }
      const denied = picker.authorize(body)
      if (denied) return denied
      const { root, pdfs, unreadable } = await scanFolder(body.dir)
      // 逐篇走与 /add 相同的 resolver.add 路径(analysis/ 便携结果 → runtime 记录 → 排队):createQueuedJob
      // 只复用同一文档 queued/running 的任务,所以扫描时没解析完的论文不会重复提交远端;
      // 已失败/中断的那篇会按与单篇重试相同的语义再提交一次(与 README 的说明一致)。
      // 与 /add 的差别只有两处批量收口:关联会话合成一次写入、compact 留到批末。
      const results = await mapWithConcurrency(pdfs, SCAN_ADD_CONCURRENCY, path => resolver.add(path, body.sessionId, { deferCompaction: true }))
      const outcome = { reused: 0, queued: 0, blocked: 0 }
      const failures = []
      const associated = []
      results.forEach((result, index) => {
        if (!result.ok) {
          failures.push({ path: pdfs[index], error: result.error })
          return
        }
        const added = result.value
        const documentId = added.document?.id ?? added.job?.documentId
        if (typeof documentId === 'string') associated.push({ path: pdfs[index], documentId })
        const status = added.document ? 'reused' : ['queued', 'running'].includes(added.job?.status) ? 'queued' : 'blocked'
        outcome[status] += 1
      })
      // 整批一次关联（理由见 attachDocumentsToSession）。这一步失败不改上面四个桶的口径
      // （found 恒等于四桶之和），单独列 unattached：任务已入队、远端可能已受理计费，
      // 报成"没能添加"会让用户以为无事发生。
      const unattached = []
      const classificationFailures = []
      if (body.collectionId && associated.length) {
        try { await serializeLibrary(() => libraryService.attachImported(body.collectionId, associated.map(row => row.documentId))) }
        catch (error) { classificationFailures.push({ error: errorText(error) }) }
      }
      try {
        await attachDocumentsToSession(body.sessionId, associated.map(entry => entry.documentId))
      } catch (error) {
        const reason = errorText(error)
        for (const entry of associated) unattached.push({ path: entry.path, error: reason })
      }
      ctx.logger.info(`dsh-paper scan: ${root} 下找到 ${pdfs.length} 篇 PDF，排队 ${outcome.queued} 篇、复用 ${outcome.reused} 篇${failures.length > 0 ? `、失败 ${failures.length} 篇` : ''}`)
      if (unattached.length > 0) ctx.logger.warn(`dsh-paper scan: ${unattached.length} 篇已入队但没挂上会话侧栏，例如 ${unattached[0].path}：${unattached[0].error}`)
      if (unreadable.length > 0) {
        // 只回计数给侧栏:读不动的子目录可能成千上万,路径留在宿主日志里。
        ctx.logger.warn(`dsh-paper scan: ${unreadable.length} 个子目录无法读取，例如 ${unreadable.slice(0, MAX_SCAN_FAILURES).map(entry => entry.path).join('、')}`)
      }
      // 整批只在结束时统一整理一次：逐篇 compact 会把整份 state.json 重写 N 遍、逐篇抢跨进程
      // 状态锁。这一步失败只推迟回收（下一次 /state 的整理或下一批的 compact 会补上），
      // 不能把已经成功入队的批量报成失败。
      try { await repository.compact() } catch (error) { ctx.logger.warn(`dsh-paper scan: 批量整理失败，留待下次：${errorText(error)}`) }
      return json({
        dir: root,
        found: pdfs.length,
        ...outcome,
        failed: failures.length,
        failures: failures.slice(0, MAX_SCAN_FAILURES),
        unreadable: unreadable.length,
        unattached: unattached.length,
        unattachedDetail: unattached.slice(0, 3),
        classificationFailures,
      }, 202)
    }

    if (request.method === 'POST' && rest === '/add') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      try { await checkImportCollection(body.collectionId) } catch (error) { return json({ error: errorText(error) }, 400) }
      const { result, attachError } = await addPdfToSession(body.path, body.sessionId)
      if (body.collectionId) {
        const id = result.document?.id ?? result.job?.documentId
        if (id) {
          try { await serializeLibrary(() => libraryService.attachImported(body.collectionId, [id])) }
          catch (error) { return json({ ...result, classificationFailures: [{ documentId: id, error: errorText(error) }] }, 202) }
        }
      }
      if (attachError) {
        ctx.logger.warn(`dsh-paper add: ${attachError}（${body.path}）`)
        return json({ ...result, error: `论文已入队，但没能显示到侧栏（${attachError}）；再添加一次同一文件即可，不会重复解析` }, 500)
      }
      return json(result, 202)
    }

    if (request.method === 'POST' && rest === '/retry') {
      if (!validId(body.jobId)) return json({ error: '任务 ID 无效' }, 400)
      return json(await resolver.retry(body.jobId), 202)
    }

    if (request.method === 'POST' && rest === '/retry-all') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      const snapshot = await repository.snapshot()
      const attached = new Set(selectionView(snapshot, body.sessionId).documentIds)
      // 同一文档可能留下多条失败记录(重启后重试又被打断):只重排最新的一条,
      // 否则会为同一篇论文重复提交远端解析。
      const newestPerDocument = new Map()
      for (const job of Object.values(snapshot.jobs)
        // 🔴 只重排**解析**任务：解析与翻译共用 state.jobs，不过滤就会把翻译失败也送给
        // resolver.retry（那里只认解析任务），而"取最新一条"的规则还会让较新的翻译失败
        // 顶掉本该重试的解析记录。缺 kind 的老记录由 jobKindOf 读作 parse，兼容语义不变。
        .filter(job => jobKindOf(job) === 'parse' && RETRYABLE_JOB_STATUSES.includes(job.status))
        .filter(job => job.sessionId === body.sessionId || attached.has(job.documentId))
        .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))) {
        newestPerDocument.set(job.documentId, job)
      }
      const queue = [...newestPerDocument.values()].slice(0, MAX_BATCH_RETRY).map(job => job.id)
      const results = await mapWithConcurrency(queue, BATCH_RETRY_CONCURRENCY, jobId => resolver.retry(jobId))
      const failures = results.map((result, index) => (result.ok ? undefined : { id: queue[index], error: result.error })).filter(Boolean)
      const retried = results.length - failures.length
      ctx.logger.info(`dsh-paper retry-all: 会话 ${body.sessionId} 重新排队 ${retried} 个解析任务${failures.length > 0 ? `，${failures.length} 个无法重试` : ''}`)
      return json({ scheduled: results.length, retried, skipped: failures.length, failures }, 202)
    }

    if (request.method === 'POST' && rest === '/reparse') {
      if (!validId(body.sessionId) || !/^[a-f0-9]{64}$/.test(body.documentId ?? '')) return json({ error: '重新解析参数无效' }, 400)
      const snapshot = await repository.snapshot()
      // 🔴 冷归档也算「论文存在」：长期没用的论文会被 compact() 挪进 archive/，而 /library
      // 与 resolver.reparse 都认冷记录 —— 这里只查热层就会造出「列表里点得到、点下去 404
      // 论文不存在」的死角。判定与 reparse 内部同源（热优先、冷兜底）。
      const stored = snapshot.documents[body.documentId] ?? await repository.archivedDocument(body.documentId)
      if (!stored) return json({ error: '论文不存在' }, 404)
      // 🔴 不检查「是否在这个会话的侧栏里」（D133，用户裁定）：解析与翻译是针对**论文本身**的动作，
      // 产物落在论文自己的资产目录里，与哪个会话在看它无关；文献库本身就是跨会话的全集，拦在这里
      // 只会造出「列表里点得到、点下去被拒」的死角。侧栏归属只决定要不要把目录注入模型上下文。
      return json(await resolver.reparse(body.documentId, body.sessionId), 202)
    }

    return undefined
  }

  /** 写入路由（需要 body）：翻译。 */
  async function translateWriteRoutes(request, url, rest, body) {
    // ---- 一键翻译（D177）----
    // 用户裁定：文献库当前分类里**没有译文的块**，点一下全排上。
    //
    // 与单篇 /translate 的分工：这里只排**增量**，不改判据 —— 「这一篇还有没有块要翻」
    // 与 autoTranslate / translationPendingOf 是同一套判据（planTranslation + pendingForIncremental），
    // 所以「跳过 K 篇」不是猜的，真排一遍它们也确实是零个块。
    //
    // 逐篇先探测再入队，探测并发 BATCH_TRANSLATE_CONCURRENCY（读块列表 + 译文两份文件，
    // 串行跑几百篇会让按钮按下去之后长时间没有反应）；真正翻译由队列按全局闸门放行，与探测无关。
    if (request.method === 'POST' && rest === '/translate-batch') {
      const batch = batchDocumentIds(body)
      if (batch.error !== undefined) return json({ error: batch.error }, 400)
      // 与 /translate、/translate-retry 同一条口径：会话 id 要么是合法 id、要么索性没给。
      // 这条路由曾经只把 `body.sessionId ?? ''` 直接写进 job 记录，于是 `42`、`{...}`、`["a"]`
      // 都能原样落盘；下游每个消费者都得自己再收敛成字符串（beginTranslation 就是这么做才没出事）。
      // 一处入口挡掉，比每个消费者各挡一次可靠。
      if (body.sessionId !== undefined && body.sessionId !== '' && !validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      const snapshot = await repository.snapshot()
      const scope = translationScopeOf(snapshot.settings)
      const probed = await mapWithConcurrency(batch.ids, BATCH_TRANSLATE_CONCURRENCY, documentId => translationBatchEntry(snapshot, documentId, scope))
      const entries = probed.map((result, index) => (result.ok
        ? result.value
        : { documentId: batch.ids[index], pdfName: '', document: undefined, pending: 0, translated: 0, total: 0, error: result.error }))
      const failures = []
      const planned = []
      let unchanged = 0
      for (const entry of entries) {
        if (entry.error !== '') {
          failures.push({ documentId: entry.documentId, pdfName: entry.pdfName, error: entry.error })
          continue
        }
        if (entry.pending === 0) { unchanged += 1; continue }
        planned.push(entry)
      }
      const translation = translationOptions({ scope, incremental: true }, snapshot.settings)
      const entriesToQueue = planned.map(entry => ({ ...entry, translation }))
      const { queued, queuedBlocks, skipped } = await submitTranslationBatch(entriesToQueue, body.sessionId, failures)
      ctx.logger.info(`dsh-paper translate-batch: 会话 ${body.sessionId ?? ''} 排队 ${queued} 篇（${queuedBlocks} 个块）、已翻完 ${unchanged} 篇、已在队列 ${skipped} 篇、无法翻译 ${failures.length} 篇`)
      // 整批只在结束时统一整理一次（理由同 /scan）。失败只推迟回收，不能把已经入队的报成失败。
      if (queued > 0) {
        try { await repository.compact() } catch (error) { ctx.logger.warn(`dsh-paper translate-batch: 批量整理失败，留待下次：${errorText(error)}`) }
      }
      return json({ scanned: entries.length, queued, blocks: queuedBlocks, unchanged, skipped, failures }, 202)
    }

    // 重排**失败**的翻译（D179）。判据与 /translate-batch 同源（还差几块没译），
    // 差别只在范围：只挑现在挂着 failed / interrupted 记录的论文。
    // documentId 缺省 = 会话侧栏里所有还没译完的失败论文。
    if (request.method === 'POST' && rest === '/translate-retry') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      if (body.documentId !== undefined && !/^[a-f0-9]{64}$/.test(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const outcome = await retryFailedTranslations(body.sessionId, body.documentId)
      ctx.logger.info(`dsh-paper translate-retry: 会话 ${body.sessionId} 重排 ${outcome.queued} 篇（${outcome.blocks} 个块）、已翻完 ${outcome.unchanged} 篇、已在队列 ${outcome.skipped} 篇、无法翻译 ${outcome.failures.length} 篇`)
      return json(outcome, 202)
    }

    if (request.method === 'POST' && rest === '/translate') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const state = await repository.snapshot()
      const document = state.documents[body.documentId]
      if (!document) return json({ error: '论文不存在' }, 404)
      // 路径字段是相对的:必须 hydrate 才能拿到可用的 pdfPath / markdownPath。
      const hydrated = hydrateDocument(document)
      // 「自动」档（文献库右栏那一个「翻译」按钮）：**由服务端看译文现状决定怎么翻**，
      // 客户端不必先知道翻译过没有。判据是译文里**真的有已译块**，不是文件存在 ——
      // 一次只写了空壳的中断（`{ blocks: [] }`）仍算没译过，否则会拿整篇重译去覆盖它。
      // 译过 → 整篇重译（translateAll，覆盖旧译文、revision 递增）；没译过 → 增量（省额度）。
      // 🔴 必须在**拷贝**上改：`body` 是 `const`（1329 行），就地赋值会抛 TypeError。
      // 物化后的选项会随任务一起落盘。
      let request_ = { ...body }
      if (body.auto === true && body.incremental !== true && body.translateAll !== true) {
        const path = translationPathOf(hydrated)
        const translated = path === '' ? null : await readTranslation(path)
        const already = Array.isArray(translated?.blocks)
          && translated.blocks.some(block => typeof block?.zh === 'string' && block.zh.trim() !== '')
        request_ = { ...request_, ...(already ? { translateAll: true } : { incremental: true }) }
      }
      // 在落盘前按论文原子认领；同宿主连点和跨宿主冲突都回 already-queued。
      const outcome = await beginTranslation(hydrated, body.sessionId, translationOptions(request_, state.settings))
      if (!outcome.started) {
        return json({ started: false, reason: 'already-queued', state: translateQueue.stats(body.documentId) })
      }
      return json(outcome.result)
    }

    // 三条刹车路由：body.documentId **可选**。给了就是单篇，缺省就是全局（D70）——
    // 自动翻译默认开，一次文件夹扫描能留下几十个任务，单篇暂停不可用。
    if (request.method === 'POST' && rest === '/translate-pause') {
      return json(await translationControl('pause', body.documentId))
    }

    if (request.method === 'POST' && rest === '/translate-resume') {
      return json(await translationControl('resume', body.documentId))
    }

    if (request.method === 'POST' && rest === '/translate-cancel') {
      return json(await translationControl('cancel', body.documentId, body.reason))
    }

    return undefined
  }

  /** 写入路由（需要 body）：文献库。 */
  /**
   * 目录 → 记录：把用户工作区里的论文文件夹绑到库记录上。
   *
   * D128 之后 PDF 本体只在 runtime（`library/<sha256>/`），记录里的 pdfPath 指向那份副本。
   * 于是「这篇论文在用户工作区的哪个文件夹」不记下来就再也推不出来 —— 而配套的 .md、
   * Source/、Reproduction/、Thought.md 全按它定位。
   *
   * 这里**只读**用户目录、**只写**库记录：不解析、不旁挂、不改用户文件一个字节。
   * 按内容哈希匹配，所以文件夹改名、记录改名、PDF 改名都不影响命中；代价是 PDF 内容
   * 变过就匹配不上（那种情况应当重新入库，而不是绑一个错的目录）。
   *
   * 🔴 模型侧（Paper_library 的 bind）与界面侧（/library 的 bind）调的都是这一个函数。
   *
   * 🔴 反方向（记录 → 目录）见 setSourceDir：换版本之后哈希变了、这条路上永远匹配不上，
   * 那种情况要靠用户指认，而不是靠内容猜。
   *
   * @param {string} dirText 文件夹绝对路径，一行一个（可以是分类根目录）
   * @param {{dryRun?: boolean}} [options] dryRun 只报账不写记录（先看会绑成什么再决定）
   * @returns {Promise<{ok: boolean, dryRun?: boolean, scanned: number, already: number,
   *   bound: Array<{documentId: string, pdfName: string, sourceDir: string}>,
   *   unknown: string[], failures: string[], unboundCount?: number}>} 逐项报账，调用方决定怎么排版
   */
  async function bindSourceDirs(dirText, options = {}) {
    const dryRun = options.dryRun === true
    const dirs = (typeof dirText === 'string' ? dirText : '')
      .split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
    if (dirs.length === 0) {
      const error = new Error('需要 dir：要绑定的绝对文件夹路径')
      error.status = 400
      throw error
    }
    for (const dir of dirs) {
      if (!isAbsolute(dir)) {
        const error = new Error(`dir 必须是绝对路径：${dir}`)
        error.status = 400
        throw error
      }
    }
    const state = await repository.snapshot()
    const seen = new Set()
    const bound = []
    const unknown = []
    const failures = []
    let scanned = 0
    let already = 0
    for (const dir of dirs) {
      let result
      try {
        result = await scanFolder(dir)
      } catch (error) {
        failures.push(`${dir}：${errorText(error)}`)
        continue
      }
      for (const entry of result?.unreadable ?? []) {
        failures.push(`${entry.path}：无法读取子目录（${entry.error}）`)
      }
      for (const pdfPath of result?.pdfs ?? []) {
        scanned += 1
        let inspected
        try {
          inspected = await inspectPdf(pdfPath)
        } catch (error) {
          failures.push(`${pdfPath}：${errorText(error)}`)
          continue
        }
        // 同一篇可能从两层目录都扫到（用户把分类根和子目录一起给）：只认第一次。
        if (seen.has(inspected.hash)) continue
        seen.add(inspected.hash)
        const record = state.documents?.[inspected.hash] ?? await repository.archivedDocument(inspected.hash)
        if (record === undefined) {
          unknown.push(pdfPath)
          continue
        }
        const sourceDir = dirname(resolve(pdfPath))
        const resolvedPdf = resolve(pdfPath)
        if (record.sourceDir === sourceDir && record.sourcePdfPath === resolve(pdfPath)) {
          already += 1
          continue
        }
        // dryRun 只报「会绑成什么」：用户看到清单之前不该先被写进记录。
        if (!dryRun) {
          try { await applySourceDirLocked(inspected.hash, sourceDir, resolvedPdf) } catch (error) {
            if (error?.status === 404) { unknown.push(pdfPath); continue }
            throw error
          }
        }
        bound.push({ documentId: inspected.hash, pdfName: record.pdfName, sourceDir })
      }
    }
    // 「库里有、磁盘上没有」是这条路由自己看不见的那一半（它从磁盘出发找记录）。
    // 报个总数出去，免得又得去翻库文件才发现漏了一篇。
    const unboundCount = dryRun
      ? undefined
      : (await rawDocuments()).filter(document => typeof document.sourceDir !== 'string' || document.sourceDir === '').length
    return {
      ok: true,
      ...(dryRun ? { dryRun: true } : {}),
      scanned,
      already,
      bound,
      unknown,
      failures,
      ...(unboundCount === undefined ? {} : { unboundCount }),
    }
  }

  /**
   * 记录 → 目录：把某条记录的 sourceDir 显式指到一个文件夹，或清空（`dir` 为空）。
   *
   * 与 bindSourceDirs 方向相反，判据也不同：bind 按**内容哈希**认篇，PDF 换过版本就永远
   * 匹配不上；这里按**用户指认**认篇 —— 改的是「这条记录属于哪个文件夹」，不是「这个
   * 文件夹里的 PDF 是哪条记录」。于是换版之后旧记录（连同划线、笔记、译文）能继续用，
   * 不必删掉重入。
   *
   * 🔴 只改记录里的一个字段：不解析、不复制、不碰用户目录里的任何文件。
   * 落盘前过与 publishDocument 同一条 isWithin 判据 —— runtime 里的副本不能当用户目录记下来。
   *
   * @param {string} documentId 论文 id
   * @param {string} dir 文件夹绝对路径；空串表示解绑
   * @returns {Promise<{ok: boolean, notice: string, sourceDir?: string}>} 一句话回执
   */
  async function applySourceDirLocked(documentId, wanted, sourcePdfPath) {
    return repository.withDocumentWrite(documentId, async () => {
      const state = await repository.snapshot()
      if (state.purgeTombstones?.[documentId]) {
        throw Object.assign(new Error('论文正在永久删除，源目录未写入（PURGED）'), { code: 'PURGED' })
      }
      const stored = state.documents[documentId] ?? await repository.archivedDocument(documentId)
      if (!stored) throw Object.assign(new Error('找不到这篇论文。'), { status: 404 })
      const apply = document => {
        if (wanted === '') delete document.sourceDir
        else document.sourceDir = wanted
        if (sourcePdfPath === undefined) delete document.sourcePdfPath
        else document.sourcePdfPath = sourcePdfPath
      }
      if (state.documents[documentId] !== undefined) {
        await repository.updateDocument(documentId, apply)
      } else {
        const next = structuredClone(stored)
        apply(next)
        await repository.writeArchivedDocument(hydrateDocument(next))
      }
      return stored
    })
  }

  async function setSourceDir(documentId, dir) {
    const wanted = typeof dir === 'string' ? dir.trim() : ''
    const reject = (message, status) => {
      const error = new Error(message)
      error.status = status
      throw error
    }
    if (wanted !== '') {
      if (!isAbsolute(wanted)) reject('dir 必须是绝对路径：' + wanted, 400)
      if (isWithin(resolve(repository.root), resolve(wanted))) reject('这是插件自己的运行目录，不能记成论文的源目录', 400)
      let info
      try { info = await stat(wanted) } catch { info = null }
      if (info === null || !info.isDirectory()) reject('这个文件夹不存在或不是目录：' + wanted, 400)
    }
    await applySourceDirLocked(documentId, wanted, undefined)

    if (wanted === '') return { ok: true, notice: '已解绑这篇的源目录（划线与笔记都在，没有动）。' }

    // 指认的文件夹里有没有这篇的 PDF：一致时说明白，不一致时更要说明白 ——
    // 「换版本后指过去」正是这个动作最常见的用法，别让人以为记录里那份正文也跟着换了。
    let note = ''
    try {
      const scanned = await scanFolder(wanted)
      const pdfs = Array.isArray(scanned?.pdfs) ? scanned.pdfs : []
      if (pdfs.length === 0) {
        note = '（这个文件夹里没有 PDF）'
      } else {
        // 只试前几个：一份分类根目录下可能有几十篇，逐份算哈希会把一次改名拖成几十秒。
        const same = (await Promise.all(pdfs.slice(0, 5).map(path => inspectPdf(path).then(info => info.hash === documentId, () => false))))
          .some(Boolean)
        note = same
          ? '（内容与库记录一致）'
          : '（文件夹里的 PDF 与库记录内容不同：库里的仍是旧那份，要换正文得重新入库）'
      }
    } catch { /* 目录读不动不影响绑定本身 */ }
    return { ok: true, notice: '已把源目录指到 ' + wanted + note, sourceDir: wanted }
  }

  async function libraryWriteRoutes(request, url, rest, body) {
    if (request.method === 'POST' && ['/bibliography-import', '/bibliography-export', '/citation-styles'].includes(rest)) {
      try {
        if (rest === '/bibliography-import') return json(await bibliographyService.run({ ...body, action: 'import' }))
        if (rest === '/citation-styles') {
          if (!['install', 'select'].includes(body.action)) return json({ error: '样式操作必须是 install / select' }, 400)
          return json(await bibliographyService.run({ ...body, action: 'style-' + body.action }))
        }
        const result = await bibliographyService.exportRecords(body.documentIds, body.format, body)
        const file = await toolHost.writeExportFile(result.exportId, '.' + result.extension, result.text)
        return json({ ...result, url: API_BASE + '/export?file=' + encodeURIComponent(basename(file)) })
      } catch (error) { return json({ error: errorText(error) }, 400) }
    }
    if (request.method === 'POST' && rest === '/metadata') {
      if (!/^[a-f0-9]{64}$/.test(body.documentId ?? '')) return json({ error: '论文 ID 无效' }, 400)
      try {
        return json(await toolHost.runLibraryRequest(metadataRequest(body)))
      } catch (error) { return json({ error: errorText(error) }, 400) }
    }
    // D156：按文章名重命名（手动入口）。解析完成时已自动改过一次，这里是兜底 ——
    // 元数据当时没拿到、或用户之后想重来一次时用。
    if (request.method === 'POST' && rest === '/rename') {
      if (!/^[a-f0-9]{64}$/.test(body.documentId ?? '')) return json({ error: '重命名参数无效' }, 400)
      const snapshot = await repository.snapshot()
      const record = snapshot.documents[body.documentId] ?? await repository.archivedDocument(body.documentId)
      if (!record) return json({ error: '论文不存在' }, 404)
      const document = hydrateDocument(record)
      /**
       * 用户键入的名字（D181）。给了它就走**文件层改名**，与元数据那条路不共用推导：
       *   - 不读 PDF 元数据、不抢先补标题 —— 用户已经给出了唯一依据；
       *   - 不静默兜底（撞名/超长都拒绝），磁盘上的名字必须与打进去的一致。
       * 没给则维持下面的「按文章名重命名」，两条入口共用一个路由（旧面板没有任何改动）。
       */
      if (typeof body.name === 'string') {
        const typed = await renameDocument({
          repository,
          documentId: body.documentId,
          stem: body.name,
          logger: ctx.logger,
        })
        if (typed.reason === 'invalid-name' || typed.reason === 'no-name') {
          return json({ error: '名字不能为空，也不能只由文件名非法字符组成' }, 400)
        }
        if (typed.reason === 'name-too-long') {
          return json({ error: `名字太长了（上限 ${MAX_STEM_CHARS} 个字符），请缩短后再试` }, 400)
        }
        // 撞名是**可预期的拒绝**：409 让人自己换个名字，而不是替他加一串哈希。
        if (typed.reason === 'occupied') return json({ error: '这个名字已经被同目录的另一篇论文占用，请换一个' }, 409)
        // 记录在这两步之间被移除（另一个宿主 compact / 删除）：说清楚没改，别让面板以为成功了。
        if (typed.reason === 'not-found') return json({ error: '论文不存在' }, 404)
        if (typed.reason === 'invalid-id') return json({ error: '重命名参数无效' }, 400)
        // 🔴 回读一次：`renameDocument` 可能只改了显示名（文件名本来就对），这时
        // 光看 `renamed` 会让面板报"未变"。title 才是界面显示的那个字段。
        // 用 readerDocumentOf 而不是直接查 state.documents：冷归档的论文不在热表里，
        // 直接查会把刚写进去的显示名读成空串。
        const after = await repository.snapshot()
        const afterRecord = await readerDocumentOf(after, body.documentId)
        return json({
          documentId: body.documentId,
          renamed: typed.renamed === true,
          // 文件名不变但显示名改掉了，同样是**成功了**，必须让面板说人话。
          titleUpdated: typed.titleUpdated === true,
          pdfName: typed.renamed === true ? typed.to : document.pdfName,
          title: typeof afterRecord?.title === 'string' && afterRecord.title !== '' ? afterRecord.title : '',
          source: 'typed',
        })
      }
      // 与自动改名同一条回退链：记录里的元数据 → PDF Info dict → 正文首个 heading。
      let heading = ''
      try {
        heading = titleFromBlocks((await readerBlocksOf(documentPaths(document).contentPath)).blocks)
      } catch (error) {
        ctx.logger.warn(`dsh-paper rename: 读取正文标题失败 ${errorText(error)}`)
      }
      const outcome = await renameAfterParse({
        repository,
        document,
        metadata: { title: record.title, authors: record.authors, year: record.year },
        heading,
        readPdfMetadata: typeof config.readPdfMetadata === 'function' ? config.readPdfMetadata : readPdfMetadata,
        logger: ctx.logger,
        // 🔴 手动点击 = 明确的用户意图，所以覆盖粘性标记（与自动改名不同）。
        force: true,
      })
      // 没有标题是**可预期的拒绝**，不是服务器错误：409 让面板能显示一句人话。
      if (outcome.reason === 'no-title') return json({ error: '这篇论文没有可用的标题，无法按文章名重命名' }, 409)
      return json({
        documentId: body.documentId,
        renamed: outcome.renamed === true,
        pdfName: outcome.renamed === true ? outcome.to : document.pdfName,
        // 改名依据来自哪一级（catalog / pdf / heading）：面板据此提示"为什么改成了这个名字"。
        source: outcome.source ?? 'none',
      })
    }

    if (request.method === 'POST' && rest === '/selection') {
      if (!validId(body.sessionId) || typeof body.selected !== 'boolean') return json({ error: '选择参数无效' }, 400)
      const batch = batchDocumentIds(body)
      if (batch.error) return json({ error: batch.error }, 400)
      const snapshot = await repository.snapshot()
      // 判定阶段一篇都不写:任何一篇不合格都只进失败清单,不会留下半套 desired。注入前必须
      // 读一遍 Markdown 确认非空(与单篇同一口径),所以并发判完再一次性落状态。
      // D176：**论文有没有挂在本会话侧栏**不再算不合格。
      //
      // 阅读器可以从**全局**文献库打开任何一篇（/reader 是库级查找、不看会话归属），
      // 于是「打开 → 点注入」这条路上，用户面对的是一篇本来就不在本会话侧栏的论文。
      // 旧口径在这里回 409「论文不在当前会话侧栏」，而按钮没有任何反馈 —— 用户报的
      // 「注入按钮点击无反应」就是它。这也违反 D133 定下的口径（「拦在这里只会造出
      // 『列表里点得到、点下去被拒』的死角」）：这里改成**注入即关联**，与本会话挂上是
      // 这次动作的隐含结果（点「注入这个会话」本就是在说「把这篇挂到这个会话」）。
      //
      // 🔴 只放宽**本机库里已经有**的论文：库里没有的 id 仍然 409。区分靠 snapshot.documents，
      // 而不是靠 `attached` —— 后者会把这篇论文在别的会话里也一并放行。
      // 提示语也据此分开：库外是「论文不在本机文献库」，没挂到本会话不再是一种失败。
      const checked = await mapWithConcurrency(batch.ids, BATCH_CHECK_CONCURRENCY, async documentId => {
        const document = hydrateDocument(snapshot.documents[documentId])
        if (!document) return { documentId, error: '论文不在本机文献库', status: 409 }
        if (!body.selected) return { documentId }
        const markdown = await readFile(document.markdownPath, 'utf8').catch(() => '')
        if (markdown.trim() === '') return { documentId, pdfName: document.pdfName, error: 'Markdown 不存在或为空，不能注入', status: 409 }
        return { documentId }
      })
      const entries = checked.map((result, index) => (result.ok ? result.value : { documentId: batch.ids[index], error: result.error }))
      const accepted = entries.filter(entry => !entry.error).map(entry => entry.documentId)
      const failures = entries.filter(entry => entry.error)
      // 一篇都没接受时保持单篇时代的错误码语义:侧栏直接把这一行原因画出来。
      if (accepted.length === 0) return json({ error: failures[0]?.error ?? '没有可处理的论文' }, failures[0]?.status ?? 409)
      const { selection, updated, dropped } = await repository.update(state => {
        // 判定与写入之间另一个宿主可能删掉记录(两面共用同一份 runtime 状态),
        // 所以记录必须在锁内再核一次。
        //
        // 🔴 这里**不再**核会话归属(D176)：归属在这一次动作里被主动建立,不是前置条件。
        // 以前的第二道核对读的是 `sessionDocumentIds(state, sessionId)` —— 那是从
        // `desired ∪ delivered` 反推出来的,**在 desired 还没写进去的时候它算不出来**,
        // 于是第一道门一放宽、第二道门照样把每一篇都判掉。
        const current = state.selections[body.sessionId] ?? { desired: [], delivered: [] }
        const attachedNow = new Set(sessionDocumentIds(state, body.sessionId))
        const desired = new Set(current.desired ?? [])
        const updated = []
        const dropped = []
        const newlyAttached = []
        for (const documentId of accepted) {
          if (!state.documents[documentId]) dropped.push({ documentId, error: '论文已被移除' })
          else {
            // D176：注入即关联。取消注入**不**动关联 —— 那只是「下一轮别再带它」,
            // 不是「从侧栏拿掉」(拿掉有 /delete 那条路)。
            // 🔴 同时写进 attachedNow：下面那次写回用的就是它。只 push 不改，
            // documentIds 永远不含新挂的这几篇（实测：desired 有了、侧栏里却没有）。
            if (body.selected && !attachedNow.has(documentId)) { newlyAttached.push(documentId); attachedNow.add(documentId) }
            const before = desired.has(documentId)
            if (body.selected) desired.add(documentId); else desired.delete(documentId)
            if (before !== desired.has(documentId)) updated.push(documentId)
          }
        }
        state.selections[body.sessionId] = {
          ...current,
          documentIds: [...attachedNow],
          desired: [...desired],
          delivered: current.delivered ?? [],
        }
        // 与 attachDocument 同一条口径：新挂上来的那几篇顺带解开 hidden —— 否则会出现
        // 「已注入但侧栏里看不见」的半套状态。只碰这一次新挂的，不横扫已有归属。
        for (const documentId of newlyAttached) state.documents[documentId].hidden = false
        return { selection: state.selections[body.sessionId], updated, dropped }
      })
      const rejected = [...failures, ...dropped]
      return json({
        selection,
        updated: updated.length,
        unchanged: accepted.length - updated.length - dropped.length,
        skipped: rejected.length,
        failures: rejected.slice(0, MAX_BATCH_FAILURES),
      })
    }

    if (request.method === 'POST' && rest === '/delete') {
      if (!validId(body.sessionId)) return json({ error: '删除参数无效' }, 400)
      const batch = batchDocumentIds(body)
      if (batch.error) return json({ error: batch.error }, 400)
      const snapshot = await repository.snapshot()
      const attached = new Set(selectionView(snapshot, body.sessionId).documentIds)
      const entries = batch.ids.map(documentId => (!snapshot.documents[documentId]
        ? { documentId, error: '论文不存在' }
        : (!attached.has(documentId)
          ? { documentId, pdfName: snapshot.documents[documentId].pdfName, error: '论文不在当前会话侧栏' }
          : { documentId })))
      const accepted = entries.filter(entry => !entry.error).map(entry => entry.documentId)
      const rejected = entries.filter(entry => entry.error)
      // 与 /selection 同理:全批都没可摘的条目时回到单篇时代的 404,侧栏显示那一行原因。
      if (accepted.length === 0) return json({ error: rejected[0]?.error ?? '没有可处理的论文' }, 404)
      // 整批一次状态写入:摘关联与标 hidden 没有单篇成败的差别,逐篇 update 会把 state.json
      // 重写 N 遍、逐篇抢跨进程状态锁(与 /scan 的批量收口同一个理由)。
      const { removed, dropped } = await repository.update(state => {
        const drop = new Set(accepted)
        const current = state.selections[body.sessionId] ?? { desired: [], delivered: [] }
        state.selections[body.sessionId] = {
          ...current,
          documentIds: sessionDocumentIds(state, body.sessionId).filter(id => !drop.has(id)),
          desired: (current.desired ?? []).filter(id => !drop.has(id)),
          delivered: (current.delivered ?? []).filter(id => !drop.has(id)),
          deliveredUnavailable: (current.deliveredUnavailable ?? []).filter(id => !drop.has(id)),
        }
        // 关联已重写,所以此后还挂着的就是别的会话:整批算一次,逐篇 documentIsAttached
        // 会退化成 O(篇数 × 任务数) 的重扫(compact 当年踩过同一个坑)。
        const stillAttached = attachedDocumentIds(state)
        const removed = []
        const dropped = []
        for (const documentId of accepted) {
          const document = state.documents[documentId]
          if (!document) { dropped.push({ documentId, error: '论文已被移除' }); continue }
          document.hidden = !stillAttached.has(documentId)
          removed.push(documentId)
        }
        return { removed, dropped }
      })
      await repository.compact()
      return json({
        ok: true,
        removed: removed.length,
        skipped: rejected.length + dropped.length,
        failures: [...rejected, ...dropped].slice(0, MAX_BATCH_FAILURES),
      })
    }

    // 文献库与篇级标记的写入（T21）。动作分两类：
    //   - 库级（category-add / category-remove / sort）：改 runtime/dsh-paper/library.json；
    //   - 篇级（star / status / tag / untag / trash / restore / opened）：改该篇的 item.json。
    // 两类共用一条路由，因为校验与"找到这篇"完全一致；分成两条只会让客户端多一处分支。
    if (request.method === 'POST' && rest === '/library') {
      const action = typeof body.action === 'string' ? body.action : ''
      // 目录 → 记录（bind）：与 Paper_library 的 bind 同一份实现（见 bindSourceDirs）。
      if (action === 'bind') {
        try {
          return json(await bindSourceDirs(body.dir, { dryRun: body.dryRun === true }))
        } catch (error) {
          const purged = error?.code === 'PURGED'
          return json({ error: errorText(error), ...(purged ? { code: 'PURGED' } : {}) }, purged ? 409 : (error?.status === 400 ? 400 : 500))
        }
      }
      try {
        const result = await libraryService.handle(body)
        if (result !== null) return json(result)
      } catch (error) { return json({ error: errorText(error) }, 400) }
      if (['category-add', 'category-remove', 'category-rename', 'category-move', 'group-hide', 'group-pin', 'sort'].includes(action)) {
        // CR-11：外层 fetch 已唯一包一次 serializeLibrary（L0），此处只取跨进程 L1 具名锁，绝不内嵌 L0 或 handle。
        return await repository.withNamedWrite('library', async () => {
          const library = await readLibrary(libraryFile)
          if (action === 'sort') {
            if (!SORT_MODES.includes(body.sort)) return json({ error: '排序方式无效' }, 400)
            await writeLibrary(libraryFile, { ...library, sort: body.sort })
            return json({ library: await readLibrary(libraryFile) })
          }
          // 库级动作分两族：改分类清单（add / remove / rename / move）与改侧栏标记
          // （group-hide / group-pin，对象既可以是内置视图桶也可以是自建分类）。
          // 它们的校验与"找到这篇论文"无关，所以都在 validId 之前返回。
          const named = typeof body.category === 'string' && body.category.trim() !== ''
          let next
          try {
            if (action === 'group-hide' || action === 'group-pin') {
              const pin = action === 'group-pin'
              const flag = pin ? body.pinned !== false : body.hidden !== false
              const view = typeof body.view === 'string' ? body.view.trim() : ''
              if (view !== '') next = pin ? setViewPinned(library, view, flag) : setViewHidden(library, view, flag)
              else {
                if (!named) return json({ error: '分类名不能为空' }, 400)
                next = pin ? setCategoryPinned(library, body.category, flag) : setCategoryHidden(library, body.category, flag)
              }
            } else if (action === 'category-rename') {
              if (!named) return json({ error: '分类名不能为空' }, 400)
              if (typeof body.next !== 'string' || body.next.trim() === '') return json({ error: '新分类名不能为空' }, 400)
              next = renameCategory(library, body.category, body.next)
            } else if (action === 'category-move') {
              if (!named) return json({ error: '分类名不能为空' }, 400)
              next = moveCategory(library, body.category, Number.isInteger(body.delta) ? body.delta : 0)
            } else {
              if (!named) return json({ error: '分类名不能为空' }, 400)
              // 超上限由 upsertCategory 抛错(它知道"已满但改的是既有条目仍放行"这条细则),
              // 这里只把它收成 400,不让一次用户输入变成 500。
              next = action === 'category-add' ? upsertCategory(library, body.category) : removeCategory(library, body.category)
            }
          } catch (error) {
            return json({ error: errorText(error) }, 400)
          }
          await writeLibrary(libraryFile, next)
          if (action !== 'category-rename') return json({ library: await readLibrary(libraryFile) })
          // 🔴 改名还要把**每一篇的 tags**一起改。库级三处（清单 / hidden / pinned）由
          // renameCategory 负责，逐篇这一步只能落在这里 —— 纯函数不碰磁盘（D114）。
          const from = body.category.trim().toLowerCase()
          const to = body.next.trim()
          let renamed = 0
          const failures = []
          for (const raw of await rawDocuments()) {
            try {
              const res = await updateItemWithDocLock(repository, raw.id, current => {
                if (!current.tags.some(tag => tag.toLowerCase() === from)) return SKIP_ITEM_WRITE
                return { ...current, tags: current.tags.map(tag => tag.toLowerCase() === from ? to : tag) }
              }, { allowMissingStore: true })
              if (res.stored) renamed += 1
            } catch (error) {
              // 单篇写失败不回滚：清单已经改了。如实报出哪几篇没跟上，好过整次操作失败却说不清状态。
              failures.push({ documentId: raw.id, error: errorText(error) })
            }
          }
          return json({ library: await readLibrary(libraryFile), renamed, failures: failures.slice(0, MAX_BATCH_FAILURES) })
        })
      }
      // 清空回收站：逐篇按 purge 删 runtime 目录。一篇失败不影响其余，最后如实回报成败数。
      // 不放「超过 N 天自动清空」—— 插件的既有裁定是不做任何按天数的自动删除（P1/T5）。
      if (action === 'empty-trash') {
        const root = runtimeRoot(config)
        const purged = []
        const failures = []
        for (const raw of await rawDocuments()) {
          const itemPath = itemPathOf(root, raw)
          if (itemPath === '') continue
          const item = await readItem(itemPath)
          if (!canPurge(item).ok) continue
          try {
            const result = await purgeDocument({
              runtimeRoot: root,
              repository,
              logger: ctx.logger,
              documentId: raw.id,
              pdfName: typeof raw.pdfName === 'string' ? raw.pdfName : '',
              tasks: taskStore,
            })
            purged.push({ documentId: raw.id, files: result.files })
          } catch (error) {
            failures.push({ documentId: raw.id, error: errorText(error) })
          }
        }
        if (purged.length > 0) ctx.logger.info(`dsh-paper empty-trash: 永久删除 ${purged.length} 篇`)
        if (purged.length > 0) await libraryService.forget(purged.map(row => row.documentId))
        // 逐篇失败不吞：面板据 failures 如实显示，而不是回一句「已清空」。
        return json({ purged: purged.length, files: purged.reduce((sum, one) => sum + one.files, 0), failures: failures.slice(0, MAX_BATCH_FAILURES) })
      }
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const raw = await libraryDocumentOf(body.documentId)
      if (raw === null) return json({ error: '论文不存在' }, 404)
      const root = runtimeRoot(config)
      // 永久删除必须在 `path === ''` 那个兜底分支**之前**处理：单篇真删不依赖 item.json 的
      // 位置（非 sidecar 的冷记录同样有资产目录），落到下面那条分支就永远删不掉了。
      // 🔴 只有回收站里的能删（canPurge，fail closed）；删的是 runtime 里的目录，不碰论文目录。
      if (action === 'purge') {
        const itemPath = itemPathOf(root, raw)
        const item = itemPath === '' ? normalizeItem(null) : await readItem(itemPath)
        const allowed = canPurge(item)
        if (!allowed.ok) return json({ error: allowed.reason }, 409)
        try {
          const purged = await purgeDocument({
            runtimeRoot: root,
            repository,
            logger: ctx.logger,
            documentId: body.documentId,
            pdfName: typeof raw.pdfName === 'string' ? raw.pdfName : '',
            tasks: taskStore,
          })
          ctx.logger.info(`dsh-paper purge: 已永久删除 ${body.documentId}（${purged.files} 个文件、${purged.jobs} 条任务记录）`)
          await libraryService.forget([body.documentId])
          return json({ documentId: body.documentId, purged: true, files: purged.files, jobs: purged.jobs })
        } catch (error) {
          ctx.logger.warn(`dsh-paper purge: ${errorText(error)}`)
          return json({ error: `永久删除失败：${errorText(error)}` }, 500)
        }
      }
      // CR-06：条目 RMW 统一走外部变体 L2（锁内重解析路径）；opened/progress 允许无条目位置返回 stored:false。
      try {
        const res = await updateItemWithDocLock(repository, body.documentId, current => {
          try {
            return applyItemAction(current, {
              action,
              starred: body.starred,
              pinned: body.pinned,
              status: body.status,
              tag: body.tag,
              advanceStatus: body.advanceStatus,
              ratio: body.ratio,
              block: body.block,
            })
          } catch (error) {
            error.status = 400
            throw error
          }
        }, { allowMissingStore: body.action === 'opened' || body.action === 'progress' })
        return json({ documentId: body.documentId, item: res.item, stored: res.stored })
      } catch (error) {
        if (error?.code === 'NO_ITEM_STORE') {
          const verb = {
            trash: '移入回收站',
            restore: '从回收站还原',
            star: '修改星标',
            pin: '修改置顶',
            status: '修改阅读状态',
            tag: '添加标签',
            untag: '移除标签',
          }[body.action]
          return json({
            error: '这篇论文没有条目位置（D127 之前的非 sidecar 记录），无法' + (verb ?? '保存标记'),
            reason: 'no-item-store',
          }, 409)
        }
        return json({ error: errorText(error) }, error?.status === 400 ? 400 : 500)
      }
    }

    // 导出（T23）。三个动作：
    //   - html：离线单文件 HTML（含译文、公式、原页图、划线笔记），**双击可读、不需要插件**；
    //   - citation：三种引用格式之一；
    //   - notes：笔记 Markdown。
    // 三者都要读同一份块列表 / 译文 / 划线 / 边注，所以共用一条路由 —— 分三条会让同一套
    // 读取逻辑写三遍，而它们的失败口径完全相同。
    if (request.method === 'POST' && rest === '/export') {
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      // 实现收在 exportFor 里：Paper_library 的 citation / notes / html 走同一份，
      // 否则「界面导出的」和「模型导出的」迟早会在某一格式上分叉。
      try {
        return json(await toolHost.exportFor(
          body.documentId,
          typeof body.action === 'string' ? body.action : 'html',
          typeof body.format === 'string' ? body.format : 'gb-t-7714',
          { style: body.style, locale: body.locale, mode: body.mode },
        ))
      } catch (error) {
        const message = errorText(error)
        return json({ error: message }, message === '论文不存在' ? 404 : 400)
      }
    }

    // 把这篇的 Markdown 与正文引用的图片复制到它的**源文件夹**（文献库右键触发）。
    //
    // 🔴 这是全插件**唯一**会往用户目录写文件的入口：入库时的自动旁挂已按用户裁定删除
    // （见 resolver.publishDocument 的注释）。理由很直接 —— 用户的项目目录是他的仓库，
    // 派生文件该不该出现在那里，只有他自己点那一下才能决定。
    //
    // 🔴 源文件夹必须**已经在**：它可能被移动或删掉了，此时报错而不是替用户在那里
    // 新建一个同名目录 —— 「按记录里的路径凭空造出目录」比失败更难解释。
    if (request.method === 'POST' && rest === '/mirror') {
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, body.documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      const document = hydrateDocument(raw)
      const sourceDir = typeof document.sourceDir === 'string' ? document.sourceDir.trim() : ''
      if (sourceDir === '') {
        return json({ error: '这篇没有源文件夹：它来自链接 / arXiv 下载，或还没有绑定目录' }, 400)
      }
      try {
        if (!(await stat(resolve(sourceDir))).isDirectory()) throw new Error('not-a-directory')
      } catch {
        return json({ error: '源文件夹已不在了：' + sourceDir }, 400)
      }
      try {
        // 目标 md 的主名取**用户磁盘上的原件名**（`sourcePdfPath` 的 basename），不用记录里
        // 那个可能已被 D156 改名成「作者 - 年份 - 标题」的 `pdfName` —— 否则写出去的 md 与
        // 用户文件夹里那个 PDF 同名不上，一眼看不出是一对。
        const sourceName = basename(document.sourcePdfPath || document.pdfPath || '') || document.pdfName
        const result = await mirrorParseResult({
          markdownPath: document.markdownPath,
          sourceName,
          sourceDir,
          runtimeRoot: repository.root,
          logger: ctx.logger,
        })
        return json({ ...result, sourceDir })
      } catch (error) {
        return json({ error: errorText(error) }, 400)
      }
    }

    return undefined
  }

  /** 写入路由（需要 body）：阅读器与批注。 */
  async function readerWriteRoutes(request, url, rest, body) {
    // D73 的自动翻译触发点（D77 把它定在宿主侧，客户端只负责说一声"打开了这篇"）。
    // 🔴 **绝不因翻译失败而失败**：打开是主路径，翻译是副产物，副产物不能挡住主路径。
    // 设置关着、宿主没有 llm、队列重复入队、模型解析不到——全都在这里收成一句 reason。
    if (request.method === 'POST' && rest === '/open') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, body.documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      const translation = { started: false, reason: undefined }
      try {
        const outcome = await autoTranslate(raw, body.sessionId)
        translation.started = outcome?.skipped === undefined
        if (typeof outcome?.skipped === 'string') translation.reason = outcome.skipped
      } catch (error) {
        // 🔴 预检 already-queued 与**入队时**被拒是同一个状态，只是后者发生在两次调用之间的
        // 窗口里（两次 /open 并发，或 /open 撞上 /translate）。这里必须回同一个结构化 reason ——
        // 拼原始消息的话，客户端会把它渲染成红字「自动翻译没能排上队：任务 … 已在队列中」，
        // 而那恰恰是「都翻译完了为什么还有排队」那类误报的来源。
        const benignRace = error?.reason === 'already-queued'
        const reason = benignRace ? 'already-queued' : errorText(error)
        if (!benignRace) ctx.logger.warn(`dsh-paper open: 论文 ${truncateForLog(body.documentId)} 自动翻译未能开始：${reason}`)
        translation.reason = reason
      }
      return json({ opened: true, translation })
    }

    // 打开原 PDF（详情页与侧栏的「打开原 PDF」）。客户端页面跑在 http://127.0.0.1，
    // window.open('file:///…') 会被浏览器按 "Not allowed to load local resource" 静默拦掉，
    // 所以必须在宿主侧用系统默认程序打开。只认 documentId、路径从仓库记录里解析 ——
    // 不接受调用方递来的任意路径。
    if (request.method === 'POST' && rest === '/open-pdf') {
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      const state = await repository.snapshot()
      const record = state.documents[body.documentId] ?? await repository.archivedDocument(body.documentId)
      if (!record) return json({ error: '论文不存在' }, 404)
      const pdfPath = hydrateDocument(record).pdfPath
      if (typeof pdfPath !== 'string' || pdfPath === '') return json({ error: '这篇论文没有 PDF 路径' }, 404)
      try {
        await stat(pdfPath)
      } catch {
        return json({ error: `PDF 文件不在磁盘上：${pdfPath}` }, 404)
      }
      try { await launchPdf(pdfPath) } catch { return json({ error: '无法启动系统 PDF 阅读器。' }, 503) }
      return json({ ok: true })
    }

    // 选区即时释义（D160）。读者在正文里选中一小段，条上当场多出一行译文。
    //
    // 🔴 它**排进与整篇翻译同一道全局闸门**（D157）：那一档的上限就是"整个宿主同时在飞的
    // 模型请求数"，再开一条独立的并发路等于把用户刚裁定过的那个数又撕开一个口子。
    // 代价写在明处——长篇翻译正占满名额时这条短译要排队等，客户端显示「排队中…」。
    //
    // 🔴 一次请求**不重试**：结果是给读者"顺手看一眼"的，自动重试让最坏延迟翻倍，
    // 而畸形回复在界面上的表现只是多一次点击「重试」。
    if (request.method === 'POST' && rest === '/gloss') {
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      if (typeof body.quote !== 'string' || body.quote.trim() === '') return json({ error: '没有选中内容' }, 400)
      // 折掉行内标签**且只折一次**：提示词与记账键必须看到同一个串，否则同一个选区会记成两笔。
      const glossQuote = plainInlineText(body.quote)
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, body.documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      const document = hydrateDocument(raw)
      // 参考段分两半，来源不同：
      //   · 论文标题 + 摘要 —— 由**磁盘上的块列表**现算（与整篇翻译同一函数，D140）；
      //   · 选区所在整段 —— 按客户端给的块 id 取**磁盘上的 sourceText**，不信任客户端的正文
      //     （它可能被改过、也可能是另一篇的）。取不到就整段不带，不是错误。
      let blocks = (await readerBlocksOf(documentPaths(document).contentPath)).blocks
      const blockId = typeof body.blockId === 'string' ? body.blockId : ''
      let nativeContext = ''
      if (body.pdfPage !== undefined) {
        if (!Number.isSafeInteger(body.pdfPage) || body.pdfPage < 1) return json({ error: 'PDF 页码无效' }, 400)
        const native = await pdfPageFor(document, body.pdfPage, blocks)
        nativeContext = pdfBlockText(native.groups, blockId)
      }
      /**
       * 把「另一语言的范围」写回这条划线。
       *
       * 🔴 写回前**按最新块重校验**：align 是一次模型调用，期间正文可能被重译、译文可能被改。
       * 拿旧的两侧去写 parallelQuote 会把一个已经不存在的位置记进盘里，下次打开就画错地方。
       * 校验口径与调用方一致：两侧都必须仍然是「latestSource 或 latestTranslation」之一。
       */
      const writeParallel = (parallelQuote, sourceContext, counterpart) => serializeMarks(async () => {
        const path = readerPathOf(document)
        if (!path) return json({reason:'no-match'})
        // 写入路径必须用严格读：这里要基于文件内容改写，坏读降级成空表等于把整篇划线换掉。
        const store = await readReaderStoreForWrite(path)
        const marks = Array.isArray(store?.marks) ? [...store.marks] : []
        const index = marks.findIndex(mark => mark.id === body.markId && mark.blockId === blockId && plainInlineText(mark.quote) === glossQuote)
        if (index < 0) return json({reason:'no-match',error:'划线已删除或改变'})
        const latestBlocks = mergeReaderBlocks((await readerBlocksOf(documentPaths(document).contentPath)).blocks, await readTranslation(translationPathOf(document)))
        const latest = latestBlocks.find(row=>row.id===blockId)
        const latestNative = nativeContext ? pdfBlockText((await pdfPageFor(document, body.pdfPage, latestBlocks)).groups, blockId) : ''
        const latestSource = latestNative || plainInlineText(latest?.sourceText ?? ''), latestTranslation = plainInlineText(latest?.zh ?? '')
        if (!([latestSource,latestTranslation].includes(sourceContext) && [latestSource,latestTranslation].includes(counterpart))) return json({reason:'no-match',error:'正文或译文已更新，请重新匹配'})
        marks[index] = {...marks[index],parallelQuote}
        await writeReaderStore(path,{...store,marks})
        return json({markId:body.markId,parallelQuote})
      })
      const notes = body.align ? await readReaderStore(readerPathOf(document)) : null
      if (body.align) blocks = mergeReaderBlocks(blocks, await readTranslation(translationPathOf(document)))
      const settings = state.settings
      const model = resolveTranslationModel(settings)
      translationGate.setLimit(concurrencyOf(settings))
      return glossSelection({ request, body, block: blocks.find(b => b.id === blockId), nativeContext,
        reference: documentReferenceOf(blocks), marks: notes?.marks ?? [], writeParallel, settings, model,
        glossary: await glossaryBlockFor(), gate: translationGate, llm: translateHostOptions()?.llm,
        record: usage => { void recordUsage(usage, { jobId: glossUsageKey(body.documentId, glossQuote) + (body.align === true ? ':align' : ''), documentId: body.documentId, model }).catch(() => {}) },
      })
    }

    // 把「读者选中的那一部分」送进当前会话（P6）。
    //
    // 🔴 与 P5 的 /ask 的**语义差别**：那条是「插件自己的篇级问答」，用户裁定不要 ——
    // **对话一律走 DSH 官方对话框，插件不做自己的问答面板**。
    // 这条只做一件事：读者选中了一段内容时，把什么交给 agent。
    //
    // 两种范围（用户原话）：
    //   没选内容 → 客户端根本不调这里，走 /selection 注入（论文 id + 论文名 + 章节树）
    //   选中内容 → 这条：上面全部 **+ 块 id + 选中原话 + 该段所在段落**
    //
    // 🔴 与 /selection 同一条投递口径（D95）：必须用 followup 唤醒驱动，投递失败不算 HTTP 失败。
    if (request.method === 'POST' && rest === '/select-ask') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      if (typeof body.quote !== 'string' || body.quote.trim() === '') {
        return json({ error: '没有选中内容；就整篇提问请直接把论文注入会话' }, 400)
      }
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, body.documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      const document = hydrateDocument(raw)
      if (typeof document.markdownPath !== 'string' || document.markdownPath === '') {
        return json({ error: '这篇论文没有可用的 Markdown，无法送出选中内容' }, 400)
      }
      // 选中原话所在的那一段正文：客户端传来块 id，这里**从磁盘上的块列表取**它对应的
      // sourceText/zh —— 不信任客户端传来的正文（它可能被改过、也可能是另一篇的）。
      // 取不到就整段不带（消息里仍有块 id 与选中原话），不是错误。
      const blocks = (await readerBlocksOf(documentPaths(document).contentPath)).blocks
      const block = Array.isArray(blocks) ? blocks.find(item => item?.id === body.blockId) : undefined
      const message = buildSelectionMessage({
        document,
        // 🔴 章节树现读盘：记录上的 outlineText 是不落盘的缓存字段，照抄它等于每条
        // 选中消息都按"没有目录"降级。读不出来时仍可通过论文 id 调用 Paper_read。
        outlineText: await outlineTextOf(document),
        glossaryBlock: await glossaryBlockFor(),
        quote: body.quote,
        // 🔴 读者在确认条里敲的问题**必须原样带上**：它曾经在这里被丢掉 —— 客户端一路
        // 发到宿主，宿主却没读，于是界面显示「已送进会话」而问题根本没进上下文。
        question: typeof body.question === 'string' ? body.question : '',
        blockId: typeof body.blockId === 'string' ? body.blockId : '',
        blockText: plainInlineText(typeof block?.sourceText === 'string' ? block.sourceText : ''),
        id: randomUUID(),
      })
      const delivery = deliverToSession(ctx, body.sessionId, message)
      return json({ delivered: delivery.delivered, reason: delivery.reason })
    }

    // 书目冲突交给 AI 处理（用户裁定）：插件**不自己调模型**，把冲突表注入会话，
    // 由 agent 用自己的 Paper_library（action="metadata"）判断并写入 —— 每一步都留在
    // 对话里可追溯，也不需要在插件里再养一套结构化输出契约。
    //
    // 🔴 冲突以**服务端此刻重新预览的判定**为准，不采信客户端回传的那份：界面上那份
    // 可能已经过期（这期间论文被别的入口改过），注入一份旧冲突只会让 agent 写错。
    if (request.method === 'POST' && rest === '/metadata-conflict-ask') {
      if (!validId(body.sessionId)) return json({ error: '会话 ID 无效' }, 400)
      if (!/^[a-f0-9]{64}$/.test(body.documentId ?? '')) return json({ error: '论文 ID 无效' }, 400)
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, body.documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      let enrichment
      try {
        enrichment = await enrichMetadata(repository, body.documentId, metadataResolver, {
          dryRun: true,
          identifier: typeof body.identifier === 'string' && body.identifier !== '' ? body.identifier : undefined,
        })
      } catch (error) {
        return json({ error: '重新核对书目失败：' + errorText(error) }, 502)
      }
      return deliverConflict(ctx, body, hydrateDocument(raw), enrichment)
    }

    // 划线与笔记的写入（T19）。三条动作共用一条实现：它们都是"改这一篇的划线文件"，
    // 分三条只会让客户端多两处分支，而路径解析与文档存在性校验完全相同。
    //
    // 🔴 **定位、校验、读改写全部在这篇论文的写锁里**（与改名、发布、润色同一把锁）：
    // 进程内队列挡不住跨实例的并发读改写，也挡不住与改名的竞争 —— 实测的伤害是改名之后
    // 新划线写进**旧主名**文件，阅读器再也读不到它；两个实例各加一条时只留下一条。
    const writeMarksLocked = documentId => repository.withDocumentWrite(documentId, async () => {
      // 锁内重新取记录：改名会换掉 pdfName，路径必须按最新记录现算，不能沿用锁外的结论。
      const state = await repository.snapshot()
      const raw = await readerDocumentOf(state, documentId)
      if (!raw) return json({ error: '论文不存在' }, 404)
      const document = hydrateDocument(raw)
      const path = readerPathOf(document)
      if (path === '') return json({ error: '这篇论文没有可标注的正文' }, 400)
      // 🔴 严格读：坏文件必须整条失败，而不是被当成"还没有划线"再写回去。
      const store = (await readReaderStoreForWrite(path)) ?? { marks: [] }
      const marks = Array.isArray(store.marks) ? [...store.marks] : []
      // 响应里回**解析后**的划线（带 anchor / offset），与 /reader 同一口径：
      // 客户端不必为"刚存的这条"再走一遍不同的解析路径。
      const viewOf = async () => readerMarksOf(document, mergeReaderBlocks(
        (await readerBlocksOf(documentPaths(document).contentPath)).blocks,
        path === '' ? null : await readTranslation(translationPathOf(document)),
      ))
      return editMarks(body, marks, page => pdfPageFor(document, page), async next => {
        await writeReaderStore(path, { marks: next })
        return { marks: await viewOf() }
      })
    })

    if (request.method === 'POST' && rest === '/marks') {
      if (!validId(body.documentId)) return json({ error: '论文 ID 无效' }, 400)
      return await writeMarksLocked(body.documentId)
    }

    // 边注的写入不在 HTTP 面上：提问走 '/select-ask'（把选区与问题送进会话），
    // 回答由 agent 用 Paper_annotate 写回（P6，用户裁定）。读侧仍走 /reader 的 threads。

    return undefined
  }

  async function dispatchImpl(request) {
    const url = new URL(request.url)
    const rest = url.pathname.slice(API_BASE.length)
    try {
      if (legacyActivationFreeze && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && rest !== '/storage-activation/start') {
        return json({ error: 'Legacy writes are paused while storage migration runs.', code: 'ACTIVATION_ATTEMPT_IN_PROGRESS' }, 503)
      }
      await repositoryReady
      if (request.method !== 'GET' && !sameOrigin(request)) return json({ error: '拒绝跨源请求' }, 403)
      // GET requests never require a JSON request body.
      const early = await readRoutes(request, url, rest)
      if (early !== undefined) return early
      const body = await bodyOf(request)
      const late = await writeRoutes(request, url, rest, body)
      if (late !== undefined) return late
      return json({ error: '接口不存在' }, 404)
    } catch (error) {
      const status = typeof error?.status === 'number' ? error.status : 500
      // 4xx 是请求方的输入问题,只记一行原因、不带栈:否则任何同源脚本 POST 一段坏 JSON 就能
      // 把宿主日志刷满栈轨迹。真正意料之外的 5xx 才需要栈来定位。
      if (status >= 500) ctx.logger.error(`dsh-paper api: ${error?.stack ?? error}`)
      else if (error?.reason === undefined) ctx.logger.warn(`dsh-paper api: ${status} ${errorText(error)}`)
      // 🔴 带上机器可读的 reason（如果抛出方给了）。客户端不能靠正则去认那句中文，
      // 而「任务 … 已在队列中」这种**预期状态**必须能被它区分出来 —— 否则预检与入队之间的
      // 竞态窗口会把它渲染成红字（见 /open 与 /translate 各自的 already-queued 分支）。
      return json({ error: errorText(error), ...(typeof error?.reason === 'string' ? { reason: error.reason } : {}) }, status)
    }
  }

  function dispatch(request) {
    const rest = new URL(request.url).pathname.slice(API_BASE.length)
    if (rest === '/storage-activation' || rest === '/storage-activation/start') return dispatchImpl(request)
    try { assertLegacyAllowed(runtimeRoot(config)) }
    catch (error) { return json({ error: errorText(error), code: error.code ?? 'LEGACY_STORAGE_BLOCKED' }, 409) }
    return withLegacyActivationOperation(() => dispatchImpl(request))
  }

  /**
   * 工具的执行侧：导出 / 文献库写入 / 原页图 / 按结构读取。
   *
   * 四个函数由 tool-host.js 持有，这里只把宿主能力递进去 —— index.js 不再自己实现
   * 「一次工具调用要读什么、写哪里」。界面路由与工具因此共用同一批底层函数。
   */
  const toolHost = createToolHost({
    ctx,
    root: runtimeRoot(config),
    repository,
    metadataResolver,
    bibliographyService,
    libraryService,
    updateItem: (id, transform) => updateItemWithDocLock(repository, id, transform),
    serializeLibrary,
    libraryFile,
    libraryDocumentOf,
    attachDocumentsToSession,
    readerDocumentOf,
    readerBlocksOf,
    readerMarksOf,
    readerThreadsOf,
    outlineTextOf,
    exportAssetsOf,
    mergeReaderBlocks,
    pageImageCacheDir,
    mineruCommand: config.mineruCommand,
    bindSourceDirs,
    setSourceDir,
    allDocuments: rawDocuments,
  })

  const routes = [
    ['/state', ['GET']], ['/pick', ['POST']], ['/pick-folder', ['POST']], ['/scan', ['POST']], ['/add', ['POST']], ['/job', ['GET']],
    ['/selection', ['POST']], ['/retry', ['POST']], ['/retry-all', ['POST']], ['/reparse', ['POST']], ['/rename', ['POST']], ['/settings', ['GET', 'POST']], ['/delete', ['POST']],
    ['/mineru-key', ['GET', 'POST']], ['/glossary', ['GET', 'POST']], ['/marks', ['POST']],
    ['/renderer-status', ['GET']], ['/install-dependency', ['POST']],
    ['/translate', ['POST']], ['/translate-batch', ['POST']], ['/translate-retry', ['POST']], ['/translate-pause', ['POST']], ['/translate-resume', ['POST']], ['/translate-cancel', ['POST']], ['/translate-models', ['GET']],
    ['/open', ['POST']], ['/open-pdf', ['POST']], ['/reader', ['GET']], ['/pdf-page', ['GET']], ['/usage', ['GET']], ['/select-ask', ['POST']], ['/gloss', ['POST']],
    ['/library', ['GET', 'POST']], ['/metadata', ['POST']], ['/metadata-conflict-ask', ['POST']], ['/item', ['GET']], ['/export', ['GET', 'POST']], ['/mirror', ['POST']],
    ['/bibliography-import', ['POST']], ['/bibliography-export', ['POST']], ['/citation-styles', ['GET', 'POST']],
    // 右栏「解析」Tab（独立通路；见 /parse-add 那段注释）。
    ['/parse-list', ['GET']], ['/parse-add', ['POST']], ['/parse-scan', ['POST']],
    ['/parse-start', ['POST']], ['/parse-remove', ['POST']], ['/parse-retry', ['POST']],
    // 🔴 表格里漏一条 = 那条路径在宿主侧根本不存在：handler 写好了、回执也把地址发出去了，
    // 调用方拿到的却是 404「接口不存在」。spec 承诺 `Paper_analysis` 的 taskId 能查回来，
    // 兑现它的就是这一行。test/route-registry.test.js 逐条比对 handler 与这张表。
    ['/task', ['GET']],
    ['/storage-activation', ['GET']], ['/storage-activation/start', ['POST']],
  ]
  ctx.inject(['connection'], connectionCtx => {
    const registry = connectionCtx.connection.fetch
    if (typeof registry?.register !== 'function') throw new Error('dsh-paper: connection exposes no exact Fetch-route registry')
    for (const [path, methods] of routes) registry.register({
      path: API_BASE + path,
      methods,
      requestBody: 'buffered',
      fetch: path === '/library' ? request => serializeLibrary(() => dispatch(request))
        : path === '/marks' ? request => serializeMarks(() => dispatch(request)) : dispatch,
    })
    // 阅读器资源（字节响应，不经 JSON dispatch）。
    for (const [path, name] of [['/analysis-asset', 'analysis-asset'], ['/page-image', 'page-image'], ['/font-file', 'font-file']]) {
      registry.register({
        path: API_BASE + path,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: request => assetDispatch(request, name),
      })
    }
  })

  void libraryCatalog.start(onLibraryWrite)
}
