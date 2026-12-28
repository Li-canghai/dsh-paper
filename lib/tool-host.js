/**
 * 工具的执行侧：把模型侧工具归一化后的请求，落到与界面同一套宿主能力上。
 *
 * 这四个函数曾经直接住在 index.js 的 apply 里，和 1200 行的 HTTP 分发挤在同一个文件；
 * 现在它们有独立的落点，index.js 只负责把宿主能力作为 deps 递进来。
 *
 * 依赖一律经 deps 注入（与 pdf-analysis-tool / library-tool 同一分工）：
 * 这里不 new 仓库、不读配置、不持有状态，只把「一次工具调用」翻译成已有的写路径与读路径。
 *
 * - `exportFor`        导出（html / citation / notes）：`/export` 路由与 Paper_library 共用
 * - `runLibraryRequest` 文献库写入：与 `/item`、`libraryService.handle`、`renameDocument` 同源
 * - `attachPageImage`  原页图 → 附件引用（模型收图时用）
 * - `readPdf`          按结构读一篇：切章节 / 块区间 / 笔记 / 译文 / 原页图
 * - `searchPapers`     跨篇全文检索：命中段落带 blockId，能直接接 blocks / Paper_annotate
 */

import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { headingEntries, headingTitle, visibleHeadingIndexes, withDocumentTitle } from './blocks.js'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'

import { exportHtml, notesMarkdown } from './export.js'
import { applyItemAction } from './item-ops.js'
import { itemPathOf, READ_STATUSES, readItem, readLibrary, setCategoryHidden, setCategoryPinned, setViewHidden, setViewPinned, writeItem, writeLibrary } from './library.js'
import { createLibraryModel } from './library-model.js'
import { renderPageImages } from './page-image.js'
import { documentPaths, hydrateDocument, readDocumentManifest } from './portable.js'
import { MAX_STEM_CHARS } from './rename.js'
import { renameDocument } from './rename-document.js'
import { readManifest, rebuildIndex, runIndexedSearch, syncIndex } from './search-index.js'
import { pageOf, scanMatches } from './search-scan.js'
import {
  clampSearchLimit, clampSearchOffset, clampSnippetChars, degradedMinHits, hasCjk, isPlainWord, parseQuery,
} from './search-terms.js'
import { addressedRange, findSection, renderBlock, sectionRange, sliceMembersPage, slicePage, validateReadRequest } from './slicing.js'
import { blockOwners, sectionBlocks } from './reading-order.js'
import { effectiveMetadata, updateMetadata, enrichMetadata, keepMetadata, metadataSourceRows } from './paper-metadata.js'
import { createBibliographyService } from './bibliography-service.js'
import { createMetadataResolver } from './metadata-enrichment.js'
import { buildOutline, outlineFileText, parseOutlineFile } from './outline.js'
import { outlineRevisionAt } from './revisions.js'
import { replaceStateFile } from './storage.js'
import { sectionStats, auditSections, contentKinds, previousSectionEvidence } from './section-audit.js'
import { readTranslation } from './translate.js'
import { translationPathOf } from './translate-task.js'

/**
 * `blocks` 的区间跨进了别的章节时给一句提示。
 *
 * 返回空串表示没跨节（区间内除起点外没有可见标题），调用方据此决定要不要带 notice。
 * 只报**第一处**越界：区间跨了 5 节时列 5 行没有意义，读者需要知道的是「你越界了」
 * 与「越到哪儿」，剩下的用 outline 看。
 *
 * @param {object[]} blocks 块列表。
 * @param {number} from 起始块下标（含）。
 * @param {number} to 结束块下标（不含）。
 * @returns {string}
 */
function crossSections(blocks, from, to) {
  const listed = new Set(visibleHeadingIndexes(blocks))
  for (let index = from + 1; index < to; index += 1) {
    if (!listed.has(index)) continue
    const title = headingTitle(blocks[index])
    return '这个区间在块 ' + blocks[index].id + ' 处跨进了下一节「' + title
      + '」，后面的内容不属于起始块所在的节。只读本节请用 action="section" 并给出 section；'
      + '确实要按块号读就用 action="blocks" 继续（提示不裁剪内容）。'
  }
  return ''
}

/**
 * 一节的 `notice`：说清「这一节的内容是什么形态」。
 *
 * 🔴 过去只有两个分支 —— 含图 / 没有正文。正文是表格（`5f937bc5 5.2`、`afbb0b96 B.2`）
 * 或代码的节因此既没有「没有正文」的报错、也没有任何提示，读出来只有一行 caption，
 * 读者无法判断是解析丢了内容还是内容本来就不在文字里。
 *
 * 现在按 `contentKinds` 的实际构成给话。🔴 **只有真有图时才提 `readPages`** ——
 * 那个字段由调用方按 `figures.length > 0` 决定带不带，表格 / 代码 / 公式节没有它，
 * 文案里指向一个不存在的字段会让调用方去读 `undefined`。
 *
 * @param {{kinds: string[], hasText: boolean}} kinds 见 section-audit.contentKinds。
 * @returns {string} 不需要提示时返回空串。
 */
function sectionNotice({ kinds, hasText }) {
  const label = { table: '表格', code: '代码', figure: '图像', math: '公式' }
  const assets = kinds.filter(kind => kind !== 'text').map(kind => label[kind] ?? kind)
  const hasFigure = assets.includes('图像')
  const toPage = hasFigure ? '按 readPages 查看原页。' : '用 action="page" 按页核对。'
  if (!hasText) {
    if (assets.length === 0) return ''
    // 只有图时内容本来就在图里；表格与代码的正文由解析给出，这里只是提醒它不是散文。
    const tail = hasFigure ? '图内内容不在下面的文字里；' : ''
    return '这一节只有' + assets.join('、') + '，没有正文段落；' + tail + toPage
  }
  if (hasFigure) {
    return '这一节含图像，下面的文字不包含图内内容；请用 Paper_read action="page"，paper 保持不变，按 readPages 查看。'
  }
  return ''
}

/** 错误折成一行给人看的话。与 index.js 的同名实现同口径（那边还要服务 HTTP 层）。 */
function errorText(error) {
  return String(error?.message ?? error).slice(0, 500)
}

/**
 * 原页工具与独立库原页共用的执行面：渲染、转附件都只在这里实现一次。
 *
 * `ctx` 仍由调用方注入；附件只在服务存在、路由解析得出来且模型明确声明收图时返回。
 * 独立库可传自己的 `pageImageCacheDir`，这里的渲染器只接收调用方已定位的原件路径，
 * 不读取旧库状态。`renderPageImages` 是测试与宿主注入的接缝，缺省使用随包渲染器。
 *
 * @param {object} [deps]
 * @param {object} [deps.ctx] 插件上下文（惰性读取 attachments / llm，logger 记降级）
 * @param {string} [deps.pageImageCacheDir] 页面图缓存根目录
 * @param {string} [deps.mineruCommand] 原页渲染命令
 * @param {Function} [deps.renderPageImages] 渲染器覆盖，签名同 lib/page-image.js
 * @returns {{attachPageImage: Function, renderPage: Function, readPage: Function}}
 */
export function createPageImageTool(deps = {}) {
  const { ctx } = deps
  const renderPages = typeof deps.renderPageImages === 'function' ? deps.renderPageImages : renderPageImages

  /**
   * 把落盘的原页图变成附件引用，供工具以图片块返回。
   *
   * 三道门都要过，任何一道不过就返回 undefined（工具退回「只给路径」）：
   * 附件服务在、模型路由解析得出来、该路由**明确声明**了 image 输入。
   * 最后一条不是保守，而是前提 —— 模型不收图时把图片塞进结果，只会在下一次请求里被提供商拒掉。
   *
   * @param {string} imagePath renderPageImages 落盘的 WebP 绝对路径
   * @param {object} [agent] 调用方的 agent（用来解析本次请求实际走的路由）
   * @returns {Promise<object|undefined>} 可直接放进工具结果的图片引用
   */
  async function attachPageImage(imagePath, agent) {
    const attachments = ctx?.get?.('attachments')
    const llm = ctx?.get?.('llm')
    if (attachments === undefined || typeof attachments.saveImage !== 'function') return undefined
    if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return undefined

    const routed = typeof agent?.session?.requestHeader === 'function' ? agent.session.requestHeader()?.config : undefined
    const provider = routed?.provider ?? agent?.options?.provider
    const model = routed?.model ?? agent?.options?.model
    if (provider === undefined || model === undefined) return undefined
    const info = await llm.resolveModelInfo(provider, model)
    if (!Array.isArray(info?.inputModalities) || !info.inputModalities.includes('image')) return undefined

    const limits = attachments.imageLimits ?? {}
    if (Array.isArray(limits.mediaTypes) && !limits.mediaTypes.includes('image/webp')) return undefined

    const data = await readFile(imagePath)
    const ref = await attachments.saveImage({ data, mediaType: 'image/webp', name: basename(imagePath) })
    if (ref === undefined || ref === null || ref.attachmentId === undefined) return undefined
    return {
      attachmentId: String(ref.attachmentId),
      mediaType: String(ref.mediaType ?? 'image/webp'),
      bytes: Number.isFinite(ref.bytes) ? ref.bytes : data.byteLength,
      width: Number.isFinite(ref.width) ? ref.width : 0,
      height: Number.isFinite(ref.height) ? ref.height : 0,
    }
  }

  /**
   * 渲染单页并保留渲染器返回的图片字节；失败折成工具可返回的一句话。
   * 文档定位与原件校验由调用方负责，这里只接收已经选定的 documentId / pdfPath。
   */
  async function renderPage(request, { documentId, pdfPath }) {
    const page = Number.isFinite(request.page) ? Math.floor(request.page) : 1
    if (page < 1) return { ok: false, notice: '页码从 1 开始。' }
    const width = Number.isFinite(request.width) ? Math.floor(request.width) : 1200
    try {
      const rendered = await renderPages(
        // documentId 必须传：不传时渲染器会退回把整份 PDF 读进来算 sha256 当缓存键。
        { documentId, pdfPath, pages: [page], width: Math.min(Math.max(width, 200), 4096) },
        // 命令取注入值，不引用宿主作用域的 config；缺省时渲染器自行回落。
        { ...(deps.pageCacheMaxBytes !== undefined && { pageCacheMaxBytes: deps.pageCacheMaxBytes }), cacheDir: deps.pageImageCacheDir, command: deps.mineruCommand },
      )
      const image = Array.isArray(rendered?.images) ? rendered.images[0] : undefined
      if (image === undefined) return { ok: false, notice: '第 ' + page + ' 页渲染不出来（可能超出页数）。' }
      return { ok: true, image }
    } catch (error) {
      return { ok: false, notice: '原页渲染失败：' + errorText(error) }
    }
  }

  /**
   * Paper_read 的 page 结果：渲染成功后尝试转附件，任何附件问题都退回只给路径。
   */
  async function readPage(request, document) {
    const rendered = await renderPage(request, document)
    if (!rendered.ok) return rendered
    const { image } = rendered
    // 收图的模型直接看页面；任何一步不满足就只回路径 —— 塞进去只会被提供商在下一次请求里拒掉。
    let attached
    try {
      attached = await attachPageImage(image.path, request.agent)
    } catch (error) {
      ctx?.logger?.warn?.('dsh-paper read: 原页图未能转成附件，按路径返回：' + errorText(error))
    }
    return attached === undefined
      ? { ok: true, path: image.path, notice: '' }
      : { ok: true, path: image.path, image: attached, notice: '' }
  }

  return { attachPageImage, renderPage, readPage }
}

/**
 * 翻页复用对齐结果的时间窗。
 *
 * **只对翻页生效**（`offset > 0`）：一次翻页与上一页是同一批结果，没必要再把全库哈希对一遍。
 * 首页永不复用 —— 「改完一篇正文马上再搜」必须立刻看到新结果，那是最常见的动作，
 * 不能用「最多晚 2 秒」去换 20 ms。
 *
 * 窗口内索引只可能「旧」、不会「错」：命中逐块按当前正文重新校验，对不上就整次退回扫描。
 */
const SYNC_REUSE_MS = 2000

/**
 * @param {object} deps 宿主能力
 * @param {object} deps.ctx 插件上下文（`ctx.get('attachments')` / `ctx.get('llm')` / logger）
 * @param {string} deps.root 插件 runtime 根（`runtimeRoot(config)`）
 * @param {object} deps.repository PaperRepository
 * @param {object} deps.libraryService createLibraryService 的产物
 * @param {(operation: Function) => Promise<unknown>} deps.serializeLibrary 库级写锁
 * @param {string} deps.libraryFile library.json 的绝对路径
 * @param {(id: string) => Promise<object|null>} deps.libraryDocumentOf 按 id 取原始记录
 * @param {(sessionId: string, ids: string[]) => Promise<void>} deps.attachDocumentsToSession 把论文挂到会话
 * @param {(state: object, id: string) => Promise<object|undefined>} deps.readerDocumentOf 热优先、冷兜底
 * @param {(contentPath: string) => Promise<{blocks: object[], notice: string}>} deps.readerBlocksOf 块列表
 * @param {(document: object, blocks: object[]) => Promise<object[]>} deps.readerMarksOf 划线视图
 * @param {(document: object, blocks: object[]) => Promise<object[]>} deps.readerThreadsOf 边注视图
 * @param {(document: object) => Promise<string>} deps.outlineTextOf 章节树文本
 * @param {(document: object, blocks: object[]) => Promise<object>} deps.exportAssetsOf 导出用资源
 * @param {(blocks: object[], translation: object|null) => object[]} deps.mergeReaderBlocks 合并译文
 * @param {string} deps.pageImageCacheDir 原页图缓存根
 * @param {string} [deps.mineruCommand] 原页渲染命令（缺省走渲染器内置）
 * @param {(dirText: string) => Promise<object>} [deps.bindSourceDirs] 目录 → 记录的绑定（见 index.js）
 * @param {(documentId: string, dir: string) => Promise<object>} [deps.setSourceDir] 记录 → 目录的显式改写（见 index.js）
 * @param {() => Promise<object[]>} [deps.allDocuments] 热记录 + 冷归档（跨篇检索的候选池）
 * @returns {{exportFor: Function, writeExportFile: Function, runLibraryRequest: Function, attachPageImage: Function, readPdf: Function}} 工具执行面
 */
export function createToolHost(deps = {}) {
  const {
    ctx, root, repository,
    libraryService, serializeLibrary, libraryFile, libraryDocumentOf, updateItem, attachDocumentsToSession,
    readerDocumentOf, readerBlocksOf, readerMarksOf, readerThreadsOf, outlineTextOf, exportAssetsOf,
    mergeReaderBlocks, pageImageCacheDir, mineruCommand, bindSourceDirs, setSourceDir, allDocuments,
  } = deps
  // 渲染器可注入（与 index.js 的 config.readPdfMetadata / config.sdkParse 同一手法）：
  // 不注入就用本模块 import 的那一个。**这条不只是为测试** —— 少了它，「deps 里的
  // mineruCommand 有没有真的走到子进程」这层接缝就只能靠真起 uvx 才验得到。
  const { attachPageImage, readPage } = createPageImageTool({
    ctx,
    renderPageImages: typeof deps.renderPageImages === 'function' ? deps.renderPageImages : renderPageImages,
    pageImageCacheDir,
    mineruCommand,
  })
  const metadataResolver = deps.metadataResolver ?? createMetadataResolver()
  let bibliographyService = deps.bibliographyService
  const getBibliographyService = () => bibliographyService ??= createBibliographyService({ repository, allDocuments: deps.allDocuments, libraryService: deps.libraryService })
  async function currentMetadata(id) {
    const raw = (await repository.snapshot()).documents[id] ?? await repository.archivedDocument(id)
    return raw ? effectiveMetadata(raw) : undefined
  }

  async function readBlocks(document) {
    const result = await readerBlocksOf(documentPaths(hydrateDocument(document)).contentPath)
    if ((result.blocks.find(block => block.type === 'heading')?.sourceText?.length ?? 0) <= 300) return result
    const metadata = await readDocumentManifest(document, { validateArtifacts: false }) ?? document
    return { ...result, blocks: withDocumentTitle(result.blocks, metadata.title ?? metadata.metadata?.title) }
  }

  /**
   * 导出（html / citation / notes）的唯一实现：/export 路由与 Paper_library 工具共用。
   *
   * 失败抛错，由两条调用方各自折算成自己的口径 —— 路由转 4xx，工具转 ok:false + 原因。
   * 书目导出不要求正文；HTML 与笔记需要解析产物，并共用阅读器的块、译文与标注。
   *
   * @param {string} documentId 论文 id
   * @param {string} action html / citation / notes
   * @param {string} format citation 的标准书目格式或 CSL 样式别名
   * @param {{style?: string, locale?: string, mode?: string}} options CSL 样式、语言与排版类型
   * @returns {Promise<{format: string, text: string}>} 导出结果
   */
  async function exportFor(documentId, action, format, options = {}) {
    if (action === 'citation') return getBibliographyService().exportRecords([documentId], format ?? 'bibtex', options)
    const state = await repository.snapshot()
    const stored = await readerDocumentOf(state, documentId)
    if (!stored) throw new Error('论文不存在')
    const raw = await readDocumentManifest(stored).catch(() => undefined) ?? stored
    const document = hydrateDocument(raw)
    if (typeof document.markdownPath !== 'string' || document.markdownPath === '') {
      throw new Error('这篇论文没有可用的 Markdown，无法导出')
    }
    const { blocks } = await readBlocks(document)
    const path = translationPathOf(document)
    const translation = path === '' ? null : await readTranslation(path)
    const merged = mergeReaderBlocks(blocks, translation)
    const title = typeof raw.pdfName === 'string' && raw.pdfName !== '' ? raw.pdfName : document.id.slice(0, 8)
    if (action === 'notes') {
      return {
        format: 'markdown',
        text: notesMarkdown({
          document: { id: document.id, pdfName: title },
          blocks: merged,
          marks: await readerMarksOf(document, merged),
          threads: await readerThreadsOf(document, merged),
          outlineText: await outlineTextOf(document),
          title,
        }),
      }
    }
    if (action !== 'html') throw new Error('导出操作必须是 html / citation / notes')
    return {
      format: 'html',
      text: exportHtml({
        document: { id: document.id, pdfName: title },
        blocks: merged,
        translation: merged,
        marks: await readerMarksOf(document, merged),
        threads: await readerThreadsOf(document, merged),
        outlineText: await outlineTextOf(document),
        assets: await exportAssetsOf(document, merged),
        title,
      }),
    }
  }

  /** Keep one export per paper and format; the public tool returns its download URL. */
  async function writeExportFile(documentId, suffix, text) {
    const dir = join(root, 'exports')
    await mkdir(dir, { recursive: true })
    const file = join(dir, documentId + suffix)
    const temporary = file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temporary, text, 'utf8')
      await replaceStateFile(temporary, file)
    } catch (error) { await rm(temporary, { force: true }); throw error }
    return file
  }

  /**
   * Paper_library 的执行侧：把工具整理好的请求落到与界面**同一套**写路径上。
   *
   * 每个动作都复用路由已经在用的函数（libraryService.handle / setTrashed / renameDocument /
   * attachDocumentsToSession / exportFor），所以工具与界面不可能对同一件事给出两种结果。
   *
   * @param {object} request 工具归一化后的请求
   * @returns {Promise<{ok: boolean, notice: string, citation?: string, path?: string, failures?: string[]}>} 执行结果
   */
  async function runLibraryRequest(request) {
    if (['import', 'styles', 'style-install', 'style-select'].includes(request.action)) return getBibliographyService().run(request)
    if (request.action === 'export') {
      const outcome = await getBibliographyService().exportRecords(request.documentIds, request.format, { style: request.style, locale: request.locale, mode: request.citationMode })
      const file = await writeExportFile(outcome.exportId, '.' + outcome.extension, outcome.text)
      return { ok: true, notice: '已导出 ' + outcome.count + ' 条书目。', url: '/api/dsh-paper/export?file=' + encodeURIComponent(file.split(/[\\/]/).at(-1)) }
    }
    const action = request.action
    const ids = Array.isArray(request.documentIds) ? request.documentIds : []
    const failures = []
    const sessionId = request.sessionId
    if (['metadata', 'rename', 'citation', 'html', 'notes', 'rebind', 'unbind'].includes(action) && ids.length !== 1) return { ok: false, code: 'ONE_PAPER_REQUIRED', notice: '这个动作一次处理一篇论文。' }

    if (action === 'metadata') {
      if (ids.length !== 1) return { ok: false, code: 'ONE_PAPER_REQUIRED', notice: 'metadata 一次修改一篇论文。' }
      if (request.enrich === true) {
        if (request.fields !== undefined) throw new Error('enrich 与 fields 不可同时使用。')
        const enrichment = await enrichMetadata(repository, ids[0], metadataResolver, request)
        const count = Object.keys(enrichment.fields).length
        // 显式标识与记录对不上时 resolve 只记 warnings、不拒绝：把这句带进回执，
        // 免得模型把"能预览"读成"完全一致"。
        const warned = Array.isArray(enrichment.warnings) && enrichment.warnings.length > 0
          ? '；注意：' + enrichment.warnings.join('；') : ''
        const notice = (enrichment.status === 'candidates' ? '尚未确定论文标识。请核对 candidates，再用 identifier 预览；本次未写入。'
          : enrichment.status === 'version-conflict' ? '出版年份或版本冲突，未自动合并；请核对 conflicts。'
            : enrichment.dryRun ? '预览：可补全 ' + count + ' 个字段；已有值和显式清空的字段保留。传 dryRun=false 保存。'
              : '已补全 ' + count + ' 个字段；已有值和显式清空的字段保留。') + warned
        return { ok: true, enrichment, notice, ...(!enrichment.dryRun ? { metadata: await currentMetadata(ids[0]) } : {}) }
      }
      // 「这条冲突保持原样」（keptMetadata）：记下本次来源值，下次补全在来源没变时不再报冲突。
      if (request.keep !== undefined) {
        if (!Array.isArray(request.keep)) throw new Error('keep 必须是书目字段名数组。')
        const result = await keepMetadata(repository, ids[0], request.keep, metadataResolver, { identifier: request.identifier })
        return { ok: result.kept.length > 0, kept: result.kept,
          notice: result.kept.length > 0
            ? '已记下保留 ' + result.kept.join('、') + '；来源记录不变时，这些字段不再出现在补全冲突里。'
            : '来源记录这次没有给出这些字段的值，没有可对照的「保留」可记。' }
      }
      if (request.identifier !== undefined) throw new Error('identifier 需要 enrich=true。')
      const result = await serializeLibrary(() => updateMetadata(repository, ids[0], request.fields))
      return { ok: true, notice: '书目元数据已保存。', bibliography: result.bibliography, metadata: await currentMetadata(ids[0]) }
    }

    if (action === 'rebuild') {
      if (!['outline', 'index'].includes(request.target)) return { ok: false, code: 'INVALID_TARGET', notice: 'target 必须是 outline / index。' }
      const records = await allDocuments()
      const selected = request.target === 'index' || ids.length === 0 ? records : records.filter(record => ids.includes(record.id))
      const documents = selected.map(raw => hydrateDocument(raw)).filter(document => document.markdownPath)
      const dryRun = request.dryRun !== false
      const maintenance = { target: request.target, dryRun, count: documents.length }
      if (dryRun) return { ok: true, notice: '预览：将重建 ' + documents.length + ' 篇论文的' + (request.target === 'index' ? '检索索引' : '章节树') + '；执行时传 dryRun=false。', maintenance }
      if (request.target === 'index') {
        await rebuildIndex({ root, documents: documents.map(document => ({ documentId: document.id,
          markdownPath: document.markdownPath, contentPath: documentPaths(document).contentPath })) })
      } else {
        const budget = (await repository.snapshot()).settings.outlineBudgetBytes
        for (const document of documents) {
          const paths = documentPaths(document)
          const temporary = paths.outlinePath + '.' + randomUUID() + '.tmp'
          try {
            const { blocks } = await readBlocks(document)
            const outline = buildOutline(await readFile(paths.markdownPath, 'utf8'), budget, blocks)
            // 重建出来的目录必须带**当前输入**的身份，否则它下次读起来还要再算一遍。
            const revision = await outlineRevisionAt(paths)
            await writeFile(temporary, outlineFileText(outline, budget, revision), 'utf8')
            await replaceStateFile(temporary, paths.outlinePath)
          } catch {
            await rm(temporary, { force: true })
            failures.push(document.id + '：章节树重建失败，原文件保留。')
          }
        }
      }
      return { ok: failures.length === 0, notice: '重建完成：' + (documents.length - failures.length) + ' 篇。', maintenance, failures }
    }

    // ---- 条目属性与回收站：读-改-写该篇的 item.json（与 /item 路由同一套） ----
    if (['star', 'pin', 'status', 'tag', 'untag', 'trash', 'restore'].includes(action)) {
      // 条目 RMW 只取 L2 文档写锁（不再包 L0 serializeLibrary，避免与 L1/L2 锁序交叉）
      const labels = { star: '改了星标', pin: '改了置顶', status: '改了阅读状态', tag: '加了标签', untag: '移除了标签', trash: '移入了回收站', restore: '从回收站还原了' }
      /** 失败回执里的动词：与上面的完成时文案分开，否则会拼出「无法移入了回收站」。 */
      const verbs = { star: '改星标', pin: '改置顶', status: '改阅读状态', tag: '加标签', untag: '移除标签', trash: '移入回收站', restore: '从回收站还原' }
      let applied = 0
      /** 执行后的条目原样带回：调用方（Paper_library）据此更新回执，不必再整库重读。 */
      const updated = []
      for (const documentId of ids) {
        try {
          const { item: stored } = await updateItem(documentId, current => applyItemAction(current, {
            action,
            starred: request.starred,
            pinned: request.pinned,
            status: request.status,
            tag: request.tag,
          }))
          updated.push({ documentId, item: stored })
          applied += 1
        } catch (error) {
          const name = error?.pdfName ?? documentId
          const detail = error?.code === 'NO_ITEM_STORE'
            ? name + '：没有条目位置（D127 之前的非 sidecar 记录），无法' + (verbs[action] ?? '保存标记')
            : error?.code === 'NOT_FOUND' ? name + '：论文不存在' : name + '：' + errorText(error)
          failures.push(detail)
        }
      }
      return {
        ok: failures.length === 0,
        notice: failures.length === 0
          ? '已为 ' + applied + ' 篇' + labels[action] + '。'
          : applied + ' 篇' + labels[action] + '，' + failures.length + ' 篇失败：' + failures[0],
        failures,
        items: updated,
      }
    }

    // ---- 集合：全部经 libraryService.handle，与界面共用校验与写锁 ----
    if (action.startsWith('collection-') || action === 'file' || action === 'unfile') {
      // 工具侧的动作名 → libraryService 的动作名与载荷。整组移动与合并各有自己的语义：
      //   - collection-merge      并集（来源成员加进目标，再删来源），不搬走；
      //   - collection-move-items 默认「搬走」（从来源移除），keepInSource=true 才是只加入。
      const collectionRequest = () => {
        if (action === 'collection-add') return { action: 'collection-create', name: request.name, parentId: request.parentId ?? null }
        if (action === 'collection-rename') return { action: 'collection-update', collectionId: request.collectionId, name: request.name }
        if (action === 'collection-move') return { action: 'collection-update', collectionId: request.collectionId, parentId: request.parentId ?? null }
        if (action === 'collection-remove') {
          // trashItems 是面板删集合对话框里那个「同时把论文移入回收站」；后端早就支持，
          // 只是工具侧一直没有把它透出去。要一并移入回收站时必须显式确认（服务侧会核 confirm）。
          return request.trashItems === true
            ? { action: 'collection-remove', collectionId: request.collectionId, trashItems: true, confirm: true }
            : { action: 'collection-remove', collectionId: request.collectionId }
        }
        if (action === 'collection-merge') return { action: 'collection-merge', collectionId: request.collectionId, sourceCollectionId: request.sourceCollectionId }
        if (action === 'collection-move-items') {
          return {
            action: 'collection-move-items',
            collectionId: request.collectionId,
            sourceCollectionId: request.sourceCollectionId,
            documentIds: ids,
            keepInSource: request.keepInSource === true,
          }
        }
        if (action === 'file') return { action: 'collection-add-items', collectionId: request.collectionId, documentIds: ids }
        return { action: 'collection-remove-items', collectionId: request.collectionId, documentIds: ids }
      }
      try {
        const result = await serializeLibrary(() => libraryService.handle(collectionRequest()))
        const moved = Array.isArray(result?.succeeded) ? result.succeeded.length : ids.length
        const trashed = Array.isArray(result?.succeeded) ? result.succeeded.length : 0
        const notice = action === 'collection-merge'
          ? '已把「' + (request.from ?? '') + '」并入目标集合：新增 ' + (Number(result?.merged) || 0) + ' 篇，来源集合已删除。'
          : action === 'collection-move-items'
            ? (request.keepInSource === true ? '已加入目标集合（保留在来源集合）：' : '已整体移到目标集合（从来源移除）：') + moved + ' 篇。'
            : action === 'collection-remove' && request.trashItems === true
              ? '集合已删除，' + trashed + ' 篇论文移入了回收站。'
              : (labelsOfCollection(action)) + (ids.length > 0 ? '：' + moved + ' 篇。' : '。')
        // 集合成员变了：把新的库视图一并带回，调用方不必再读一次 library.json。
        const failed = Array.isArray(result?.failures) ? result.failures.map(row => (typeof row === 'string' ? row : textOf(row?.documentId) + '：' + textOf(row?.error))) : []
        // keepInSource 原样带回：工具侧兜底文案要按它分「保留在来源」与「从来源移除」两种说法。
        return {
          ok: failed.length === 0,
          notice,
          failures: failed.length > 0 ? [...failures, ...failed] : failures,
          library: result?.library,
          keepInSource: request.keepInSource === true,
          merged: Number(result?.merged) || 0,
          succeeded: result?.succeeded,
        }
      } catch (error) {
        return { ok: false, notice: errorText(error), failures }
      }
    }

    // ---- 改名：与 /rename 的键入那条路同一个实现（撞名 409、超长 400 都收成一句话） ----
    //
    // 🔴 **每个 reason 都要有自己的回话**，不许落到一个默认分支说成功：改名是搬文件，
    // 没执行却说成功等于让用户以为盘上已经改了。实测踩过的是 `not-found` —— 冷归档论文
    // 在 state.documents 里没有条目，`renameDocument` 回 not-found，而这里只判了撞名/超长/
    // 非法名，于是返回 `ok:true`「已更新显示名」，实际文件名一个字节都没动。
    if (action === 'rename') {
      const outcome = await renameDocument({ repository, documentId: ids[0], stem: request.name, logger: ctx.logger })
      if (outcome.reason === 'occupied') return { ok: false, notice: '这个名字已经被同目录的另一篇论文占用，请换一个。', failures }
      if (outcome.reason === 'name-too-long') return { ok: false, notice: '名字太长了（上限 ' + MAX_STEM_CHARS + ' 个字符），请缩短后再试。', failures }
      if (outcome.reason === 'invalid-name') return { ok: false, notice: '名字不能为空，也不能只由文件名非法字符组成。', failures }
      if (outcome.reason === 'invalid-id') return { ok: false, notice: '论文标识无效，改名没有执行。', failures }
      if (outcome.reason === 'not-found') return { ok: false, notice: '这篇论文不在本机文献库里（记录可能已被移除），改名没有执行。', failures }
      if (outcome.reason === 'no-name') return { ok: false, notice: '这篇论文的记录里没有文件名，改名没有执行。', failures }
      if (outcome.reason === 'no-title') return { ok: false, notice: '没能从记录或 PDF 元数据里推出名字；请直接给出 name。', failures }
      if (outcome.reason === 'manual') return { ok: false, notice: '这篇论文被手动改过名，自动改名不会覆盖它；要改就直接给出 name。', failures }
      if (outcome.reason === 'no-files') return { ok: false, notice: '这篇论文的资产文件都不在磁盘上，改名没有执行。', failures }
      if (outcome.renamed === true) return { ok: true, notice: '已改名为「' + outcome.to + '」。', failures }
      // 剩下的就是 `same`：文件名本来就对。只有真的写了显示名才说「已更新」，否则如实说未改动。
      return { ok: true, notice: outcome.titleUpdated === true ? '文件名本来就是这个名字，已更新显示名。' : '文件名本来就是这个名字，未做改动。', failures }
    }

    // ---- 会话注入：复用 /selection 的判据（Markdown 必须非空）与 attachDocumentsToSession ----
    if (action === 'inject' || action === 'uninject') {
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false, notice: '没有会话上下文，无法注入。', failures }
      }
      const selected = action === 'inject'
      const snapshot = await repository.snapshot()
      const accepted = []
      const resolved = new Map()
      for (const documentId of ids) {
        const raw = await readerDocumentOf(snapshot, documentId)
        const document = raw ? hydrateDocument(raw) : null
        if (!document) { failures.push(documentId + '：论文不在本机文献库'); continue }
        if (selected) {
          const markdown = await readFile(document.markdownPath, 'utf8').catch(() => '')
          if (markdown.trim() === '') { failures.push(document.pdfName + '：Markdown 不存在或为空，不能注入'); continue }
        }
        accepted.push(documentId)
        if (selected) resolved.set(documentId, raw)
      }
      if (accepted.length === 0) return { ok: false, notice: failures[0] ?? '没有可处理的论文', failures }
      await repository.update(state => {
        const current = state.selections[sessionId] ?? { desired: [], delivered: [] }
        const desired = new Set(current.desired ?? [])
        for (const documentId of accepted) {
          if (selected && !state.documents[documentId]) state.documents[documentId] = resolved.get(documentId)
          if (selected) desired.add(documentId)
          else desired.delete(documentId)
        }
        state.selections[sessionId] = { ...current, desired: [...desired] }
      })
      if (selected) await attachDocumentsToSession(sessionId, accepted)
      return {
        ok: failures.length === 0,
        notice: selected ? '已推进会话上下文：' + accepted.length + ' 篇，下一轮生效。' : '已取消注入：' + accepted.length + ' 篇，下一轮生效。',
        failures,
      }
    }

    // ---- 导出：citation 直接回文本，notes / html 落盘回路径 ----
    if (action === 'citation' || action === 'notes' || action === 'html') {
      const documentId = ids[0]
      if (documentId === undefined) return { ok: false, notice: '需要 paper：一次导出一篇。', failures }
      try {
        const outcome = await exportFor(documentId, action, request.format, { style: request.style, locale: request.locale, mode: request.citationMode })
        if (action === 'citation') return { ok: true, notice: '已按 ' + outcome.format + ' 生成引用。', citation: outcome.text, failures }
        await writeExportFile(documentId, action === 'html' ? '.html' : '.notes.md', outcome.text)
        return { ok: true, notice: '已导出，可通过下载链接保存。', url: '/api/dsh-paper/export?documentId=' + encodeURIComponent(documentId) + '&action=' + action, failures }
      } catch (error) {
        return { ok: false, notice: errorText(error), failures }
      }
    }

    // ---- 全局标签改名 / 合并：与面板「改名 / 合并标签」走同一个 libraryService 实现 ----
    if (action === 'tag-rename') {
      try {
        const result = await serializeLibrary(() => libraryService.handle({ action: 'tags-rename', tag: request.tag, next: request.next }))
        const changed = Array.isArray(result?.succeeded) ? result.succeeded.length : 0
        const failed = Array.isArray(result?.failures) ? result.failures.map(row => (typeof row === 'string' ? row : textOf(row?.documentId) + '：' + textOf(row?.error))) : []
        return {
          ok: failed.length === 0,
          notice: '把「' + request.tag + '」改成「' + request.next + '」：' + changed + ' 篇' + (failed.length > 0 ? '，' + failed.length + ' 篇失败' : '') + '。',
          failures: failed.length > 0 ? [...failures, ...failed] : failures,
          succeeded: result?.succeeded,
          library: result?.library,
        }
      } catch (error) {
        return { ok: false, notice: errorText(error), failures }
      }
    }

    // ---- 目录 → 记录：把工作区文件夹绑回库记录 ----
    // 唯一实现由 index.js 持有（那里才有 scanFolder / inspectPdf / repository）；
    // 工具侧只把 dir 递过去，排版交给调用方。
    if (action === 'bind') {
      if (typeof bindSourceDirs !== 'function') return { ok: false, notice: '这个宿主没有提供目录绑定能力。', failures }
      try {
        return await bindSourceDirs(request.dir, { dryRun: request.dryRun === true })
      } catch (error) {
        return { ok: false, notice: errorText(error), failures }
      }
    }

    // ---- 记录 → 目录：把一条记录的 sourceDir 显式指向某个文件夹，或清空 ----
    // 内容哈希只在 bind 那条路上生效；PDF 换了版本（重新下载、出版社版换 arXiv 版）之后
    // 旧记录再也匹配不上，而它身上还有划线、笔记与译文 —— 删掉重入的代价正是这一条存在的原因。
    if (action === 'rebind' || action === 'unbind') {
      if (typeof setSourceDir !== 'function') return { ok: false, notice: '这个宿主没有提供源目录改写能力。', failures }
      const documentId = ids[0]
      if (documentId === undefined) return { ok: false, notice: '需要 paper：一次改一篇的源目录。', failures }
      try {
        const outcome = await setSourceDir(documentId, action === 'unbind' ? '' : String(request.dir ?? ''))
        return { ...outcome, failures }
      } catch (error) {
        return { ok: false, notice: errorText(error), failures }
      }
    }

    // ---- 界面偏好 ----
    //
    // 🔴 这三个动作改的是**同一个 library.json** —— 集合、保存搜索、标签颜色都住在里面。
    // 绕过库级串行器、拿锁外的旧库整体替换，就会顺手删掉刚建好的集合（实测：sort 之后
    // 集合数 1→0，两次都报成功）。所以它们与界面 /library、集合服务共用同一把锁。
    if (action === 'sort') {
      await serializeLibrary(() => repository.withNamedWrite('library', async () => {
        const library = await readLibrary(libraryFile)
        await writeLibrary(libraryFile, { ...library, sort: request.mode })
      }))
      return { ok: true, notice: '已把排序方式改为 ' + request.mode + '。' }
    }
    if (action === 'group-hide' || action === 'group-pin') {
      const pin = action === 'group-pin'
      const flag = pin ? request.pinned !== false : request.hidden !== false
      const group = request.group.trim()
      const isCategory = group.startsWith('c:')
      const key = isCategory ? group.slice(2) : group
      await serializeLibrary(() => repository.withNamedWrite('library', async () => {
        const library = await readLibrary(libraryFile)
        const next = pin
          ? (isCategory ? setCategoryPinned(library, key, flag) : setViewPinned(library, key, flag))
          : (isCategory ? setCategoryHidden(library, key, flag) : setViewHidden(library, key, flag))
        await writeLibrary(libraryFile, next)
      }))
      return { ok: true, notice: (pin ? '置顶' : '显示') + '设置已更新。' }
    }

    return { ok: false, notice: '不支持的动作：' + action, failures }
  }

  /** 集合动作的中文回执前缀。 */
  function labelsOfCollection(action) {
    return {
      'collection-add': '已建集合',
      'collection-rename': '集合已改名',
      'collection-move': '集合已移动',
      'collection-remove': '集合已删除（论文本体未动）',
      file: '已归入集合',
      unfile: '已移出集合',
      'collection-merge': '已合并集合',
      'collection-move-items': '已整组移动',
    }[action] ?? '集合操作已完成'
  }

  /**
   * Paper_read 的执行侧：按结构读一篇。切片逻辑在 read-tool.js（可单测），这里只负责取数据。
   *
   * @param {object} request { action, documentId, section, from, to, page, width }
   * @returns {Promise<object>} 工具要的中间结果；失败用 `ok:false` 交给工具折算成一句话
   */

  /**
   * 这批文档里不可能命中本次查询的那些（查询含 CJK，而这篇正文里一个 CJK 字符都没有）。
   *
   * 依据是构建索引时算好的 `cjk` 位，不需要读正文。三种情况一律不跳：索引还不存在或
   * 版本对不上（不为一次中文查询触发整库重建）、对齐失败、这篇没有这个位（更早的索引）。
   * 「宁可慢，不可漏」在这里是硬约束 —— 漏掉的命中不报错，只会悄悄少几处。
   */
  async function docsWithoutCjk({ root, documents, parsed }) {
    if (!parsed.words.concat(parsed.phrases).some(unit => hasCjk(unit))) return undefined
    const total = parsed.words.length + parsed.phrases.length
    const withoutCjk = parsed.words.concat(parsed.phrases).filter(unit => !hasCjk(unit)).length
    if (!parsed.phrases.some(hasCjk) && withoutCjk >= degradedMinHits(total)) return undefined
    if (documents.length === 0) return undefined
    if (await readManifest(root) === null) return undefined
    let manifest
    try {
      manifest = await syncIndex({ root, documents })
    } catch (error) {
      ctx.logger.warn('dsh-paper search: 对齐索引失败，本次不跳过任何篇：' + errorText(error))
      return undefined
    }
    const skip = new Set()
    for (const document of documents) {
      if (manifest.docs[document.documentId]?.cjk === false) skip.add(document.documentId)
    }
    return skip.size > 0 ? skip : undefined
  }

  /**
   * 跨篇全文检索。
   *
   * 扫的是**已打标的 Markdown**：命中段落的 id 直接取自文件里的 `<!-- b:... -->` 标记，
   * 所以结果能原样喂回 `Paper_read action=blocks` 与 `Paper_annotate` —— 行号/偏移做不到这件事，
   * 这也是它比 grep 多出来的那一点。
   *
   * 多词之间是 **AND**（同一段里都出现），不是 OR：问的是"哪几篇同时谈了这两件事"。
   * `"..."` 里的整段算一个词组（必须连着出现），其余单词走词形归一（forget ↔ forgetting）。
   * 没有块标记的论文不参与检索，单独计数报出去（不发明 id、也不假装搜过了）。
   *
   * 结果**按段落得分全局降序**排成一条序列（得分 = 出现次数 × 块种类权重，表格与参考文献降权），
   * 同分时论文相关度 paperRank 靠前的先出。翻页（`offset`）只有在这条全序上才有意义 ——
   * 过去按「论文轮着取」的排列 score 不单调，既会让人把第一条当最高分，也没法定义第 51 条是哪条。
   *
   * 结果里的 `engine` 写清这次是倒排（`index`）还是扫描（`scan`）回答的 —— 两者差 10 倍，
   * 只靠耗时猜会被机器负载骗过去。
   *
   * @param {{query?: string, documentIds?: string[], collection?: string, limit?: number}} request
   * @returns {Promise<{ok: boolean, notice: string, hits: object[], scanned?: number,
   *   matched?: number, offset?: number, nextOffset?: number, truncated?: boolean, failures?: string[]}>}
   */
  async function searchPapers(request = {}) {
    return searchWith(request, searchLegacy)
  }

  async function searchLegacy(request) {
    if (typeof allDocuments !== 'function') return { ok: false, notice: '这个宿主没有提供文献列表。', hits: [] }
    const { documentIds: explicit, tags: tagWanted, status: statusWanted, limit, offset, snippetChars: width, query } = request
    const records = await allDocuments()
    let scope = records
    if (explicit.length > 0) {
      const wanted = new Set(explicit)
      scope = records.filter(raw => wanted.has(raw.id))
    }
    if (typeof request.collection === 'string' && request.collection.trim() !== '') {
      const wanted = request.collection.trim()
      const model = createLibraryModel()
      const library = await readLibrary(libraryFile)
      const rows = model.collectionsOf(library)
      const exact = rows.filter(entry => model.path(library, entry.id) === wanted)
      const names = rows.filter(entry => entry.name === wanted)
      const row = exact.length === 1 ? exact[0] : names.length === 1 ? names[0] : undefined
      if (row === undefined) {
        return { ok: false, notice: '没有叫「' + wanted + '」的集合。用 Paper_library 的 collections 动作看现有集合。', hits: [] }
      }
      const ids = new Set(model.memberIds(library, row.id, true))
      scope = scope.filter(raw => ids.has(raw.id))
    }

    // 阅读状态与标签：与「范围」正交，所以是在范围**之后**再筛一层，不是二选一。
    // 最常问的是「还没读的论文里，哪些提到 X」—— 那决定下一篇读什么，只靠 papers/collection 答不了。
    const trashWanted = request.trashed === true
    // 三个筛选都给了才走这一层；trashed 显式给了也算（true = 只看回收站，false = 排除回收站）。
    if (statusWanted !== '' || tagWanted.length > 0 || typeof request.trashed === 'boolean') {
      const kept = []
      for (const raw of scope) {
        const path = itemPathOf(root, raw)
        // 没有条目位置的旧记录：标记无处可放，按「未读、无标签、不在回收站」处理 ——
        // 与库列表同一口径，不因为它没有 item.json 就从检索里消失。
        // readItem 对缺失/坏文件返回默认条目且不抛（见 library.js），所以这里不需要再兜一层。
        const item = path === '' ? null : await readItem(path)
        const status = typeof item?.status === 'string' && item.status !== '' ? item.status : 'unread'
        const tags = Array.isArray(item?.tags) ? item.tags.map(tag => String(tag).toLowerCase()) : []
        const trashed = item?.trashed === true
        if (statusWanted !== '' && status !== statusWanted) continue
        // 多个标签是 AND：问的是「同时打了这两个标签的那几篇」。
        if (tagWanted.length > 0 && !tagWanted.every(tag => tags.includes(tag.toLowerCase()))) continue
        // 给了筛选就默认排除回收站里的（它们是用户主动丢掉的，不该混进「我该读什么」）；
        // 显式 trashed:true 才只看回收站。什么都不给时保持原行为（全库，含回收站）。
        if (trashWanted !== trashed) continue
        kept.push(raw)
      }
      scope = kept
    }

    // ---- 两条路径，同一个形状：{hits, matched, offset, scanned, unmarked} ----
    // 索引是**可选的加速层**：它答不了（词组 / 中文子串 / 落后于库 / 块序号对不上）或者
    // 抛了任何错，都退回扫描。两条路径的打分与切词是同一份（search-terms.js），
    // 所以退回只会慢，不会改变答案。
    /** 一篇记录 → 索引与检索共用的 { documentId, markdownPath, pdfName }；没有正文的不参与。 */
    const documentOf = raw => {
      const document = hydrateDocument(raw)
      const markdownPath = typeof document.markdownPath === 'string' ? document.markdownPath : ''
      if (markdownPath === '') return null
      return {
        documentId: raw.id,
        markdownPath,
        contentPath: documentPaths(document).contentPath,
        pdfName: typeof document.pdfName === 'string' && document.pdfName !== '' ? document.pdfName : String(raw.id),
      }
    }
    // 索引镜像**整个库**，检索的范围只决定这次从结果里取哪些 —— 把范围当成「库里现在有这些」
    // 传下去，一次 papers / collection / 状态 / 标签筛过的检索就会把其余篇的倒排全摘掉，
    // 下一次全库检索得逐篇重写回来（实测约 9 s）。
    const library = records.map(documentOf).filter(Boolean)
    const inScope = new Set(scope.map(raw => raw.id))
    const documents = library.filter(document => inScope.has(document.documentId))

    // 只有「纯 ASCII 单词、没有词组」的查询才可能由倒排回答：词组要按原文子串校验，
    // 中文是子串语义 —— 两者都不是词干能表达的东西。
    const parsed = parseQuery(query)
    const indexable = parsed.words.length > 0 && parsed.phrases.length === 0 && parsed.words.every(isPlainWord)

    let result = null
    let engine = 'scan'
    if (indexable) {
      try {
        // 对齐与查询在**同一个临界区**里（见 runIndexedSearch）：并发检索会排队，换来读者
        // 永远看不到「新倒排 + 旧块长表」的中间态 —— 那个窗口里分数与命中数会悄悄不对。
        result = await runIndexedSearch({
          root, documents: library, scope: documents, query, limit, offset, snippetChars: width,
          reuseMs: offset > 0 ? SYNC_REUSE_MS : 0,
          order: request.order,
        })
        if (result !== null) engine = 'index'
      } catch (error) {
        // 索引是可选的：读不懂、写不成、分片坏了，都只记一条 warn，这一次走扫描。
        ctx.logger.warn('dsh-paper search: 索引不可用，本次退回扫描：' + errorText(error))
        result = null
      }
    }
    if (result === null) {
      const scanned = await scanMatches({
        records: scope, query, order: request.order,
        // 含 CJK 的查询是子串语义，倒排答不了；但 manifest 记着每篇正文里有没有 CJK 字符，
        // 据此把不可能的篇整篇跳过（真实库 73 篇里只有 1 篇含中文 → 省掉 72 篇的读盘与切词）。
        skipIds: await docsWithoutCjk({ root, documents: library, parsed }),
      })
      result = {
        hits: pageOf({ rows: scanned.rows, offset, limit, snippetChars: width }),
        matched: scanned.matched,
        offset,
        scanned: scanned.scanned,
        unmarked: scanned.unmarked,
        unreadable: scanned.unreadable,
        degraded: scanned.degraded,
        totalUnits: scanned.totalUnits,
      }
    }

    const { hits } = result
    const hitsByDocument = new Map()
    for (const hit of hits) {
      if (!hitsByDocument.has(hit.documentId)) hitsByDocument.set(hit.documentId, [])
      hitsByDocument.get(hit.documentId).push(hit)
    }
    for (const [documentId, paperHits] of hitsByDocument) {
      if (typeof readerBlocksOf !== 'function') continue
      const raw = records.find(record => record.id === documentId)
      if (!raw) continue
      const { blocks } = await readBlocks(raw)
      const headings = new Map(headingEntries(blocks).filter(entry => !entry.noise && !entry.toc).map(entry => [entry.index, entry.title]))
      // 🔴 归属按**阅读顺序**算，不按块数组顺序：MinerU 会把表格排到正文之前，
      // 数组顺序下 `p17-t1`（Social values 的正文表）会被算成上一节 C.1 的 —— 于是
      // 检索结果说「这条在 C.1 里」，读者去 C.1 找不到（它现在按阅读顺序切，不在 C.1），
      // 而它真正属于的 Social values 又搜不到。`section()` 与 `search()` 必须同口径。
      const owners = blockOwners(blocks)
      for (const hit of paperHits) {
        const index = blocks.findIndex(block => block.id === hit.blockId)
        if (index < 0) continue
        const owner = owners[index]
        if (owner < 0 || !headings.has(owner)) continue
        hit.section = { blockId: blocks[owner].id, title: headings.get(owner) }
      }
    }
    return { ...result, engine }
  }

  async function readPdf(request) {
    const invalid = validateReadRequest(request)
    if (invalid) return invalid
    const state = await repository.snapshot()
    const raw = await readerDocumentOf(state, request.documentId)
    if (!raw) return { ok: false, notice: '找不到这篇论文。' }
    const document = hydrateDocument(raw)
    const paths = documentPaths(document)

    if (request.action === 'page') {
      // 与独立库共用 createPageImageTool：同一渲染参数、错误口径与附件门控。
      return readPage(request, { documentId: request.documentId, pdfPath: document.pdfPath })
    }

    const { blocks, notice } = await readBlocks(document)

    if (request.action === 'meta') {
      if (typeof outlineTextOf === 'function') await outlineTextOf(document)
      const metadata = await effectiveMetadata(raw)
      const outline = await readFile(paths.outlinePath, 'utf8').then(parseOutlineFile).catch(() => ({ version: 0, budget: 0 }))
      const outlineInfo = await stat(paths.outlinePath).catch(() => null)
      const itemPath = itemPathOf(root, raw)
      const item = itemPath === '' ? {} : await readItem(itemPath)
      const cleared = Object.fromEntries(metadata.clearedMetadata.filter(field => ['title', 'authors', 'year'].includes(field)).map(field => [field, field === 'authors' ? [] : '']))
      return { ok: true, metadata: { ...(typeof metadata.title === 'string' ? { title: metadata.title } : {}),
        authors: metadata.authors, year: metadata.year, ...(metadata.etal === true ? { authorsEtal: true } : {}),
        ...cleared, bibliography: metadata.bibliography, blocks: blocks.length,
        ...(Object.keys(metadata.metadataSources).length ? { metadataSources: metadataSourceRows(metadata.metadataSources) } : {}),
        outline: { version: outline.version ?? 0, budget: outline.budget ?? 0, truncated: typeof outline.text === 'string' ? outline.text.includes('…目录已截断') : raw.outlineTruncated === true,
          ...(outlineInfo ? { updatedAt: outlineInfo.mtime.toISOString() } : {}) },
        tags: item.tags ?? [], starred: item.starred === true }, notice }
    }

    if (request.action === 'outline') {
      if (typeof outlineTextOf === 'function') await outlineTextOf(document)
      const text = blocks.length > 0
        ? buildOutline(await readFile(paths.markdownPath, 'utf8'), Number.MAX_SAFE_INTEGER, blocks).text
        : await outlineTextOf(document)
      return readStructured(request, { blocks, notice, text })
    }

    if (!['notes', 'translation'].includes(request.action)) return readStructured(request, { blocks, notice })

    // 笔记与译文都要与**当前**块列表对齐，所以共用这一份合并后的块。
    const translationPath = translationPathOf(document)
    const translation = translationPath === '' ? null : await readTranslation(translationPath)
    const merged = mergeReaderBlocks(blocks, translation)

    if (request.action === 'notes') {
      return {
        ok: true,
        marks: await readerMarksOf(document, merged),
        threads: await readerThreadsOf(document, merged),
        notice: '',
      }
    }

    return readStructured(request, { blocks, merged, notice })
  }

  return { exportFor, writeExportFile, runLibraryRequest, attachPageImage, readPdf, searchPapers }
}

/** Shared request normalization and reply semantics; each backend owns scope, ranking and section attribution. */
export async function searchWith(request, search) {
  if (request.order !== undefined && !['score', 'paper'].includes(request.order)) return { ok: false, code: 'INVALID_ORDER', notice: 'order 必须是 score / paper。', hits: [] }
  const { words, phrases } = parseQuery(request.query ?? '')
  if (words.length === 0 && phrases.length === 0) {
    return { ok: false, notice: '需要 query：要搜的词或 "词组"；多个词之间是「同一段里都出现」。', hits: [] }
  }
  const limit = clampSearchLimit(request.limit)
  const explicit = Array.isArray(request.documentIds)
    ? request.documentIds.filter(id => typeof id === 'string' && id !== '')
    : []
  const statusWanted = typeof request.status === 'string' ? request.status.trim() : ''
  const tagWanted = Array.isArray(request.tags)
    ? request.tags.map(tag => String(tag).trim()).filter(tag => tag !== '')
    : []
  if (statusWanted !== '' && !READ_STATUSES.includes(statusWanted)) {
    return { ok: false, notice: 'status 只能是 ' + READ_STATUSES.join(' / ') + '。', hits: [] }
  }
  const offset = clampSearchOffset(request.offset)
  const width = clampSnippetChars(request.snippetChars)
  const narrowed = explicit.length > 0 || (typeof request.collection === 'string' && request.collection.trim() !== '')
    || statusWanted !== '' || tagWanted.length > 0 || typeof request.trashed === 'boolean'
  const filterLabel = '状态「' + (statusWanted || '不限') + '」'
    + (tagWanted.length > 0 ? '、标签「' + tagWanted.join(' + ') + '」' : '')
  const query = String(request.query ?? '')
  const result = await search({ ...request, query, limit, offset, snippetChars: width,
    documentIds: explicit, status: statusWanted, tags: tagWanted })
  if (result.ok === false) return result
  const { engine = 'index', hits, matched, scanned, unmarked, unreadable = [], degraded, totalUnits } = result
  const failures = [...unmarked, ...unreadable.map(name => name + '：正文无法读取，未参与检索。')]
  const tail = (unmarked.length > 0 ? ' ' + unmarked.length + ' 篇没有块标记，未参与检索。' : '')
    + (unreadable.length > 0 ? ' ' + unreadable.length + ' 篇正文无法读取，未参与检索；未检索的论文不能视为零命中。' : '')
  // 退化检索的提示：必须说清「这不是全词命中」，否则模型会把部分命中当成「论文就是这么写的」。
  const degradedNote = degraded === true && Number.isFinite(totalUnits) && totalUnits > 1
    ? '⚠️ 这几个词没有任何一段**同时**全部出现，下面是保留多数关键词、引号词组与数字标识的**部分命中**（按命中词数多的先出，'
      + '每条标注 matched 命中数/' + totalUnits + '）—— 要精确命中请减少词数或改写措辞。'
    : ''
  if (scanned === 0) {
    // 「范围被筛空了」与「范围内的论文都读不了」是两件事，处置也不同：
    // 前者换个筛选条件就有结果，后者得先重新解析。别让前者显示成后者。
    return {
      ok: false,
      hits: [],
      engine,
      failures: failures.slice(0, 5),
      notice: unreadable.length > 0 ? '范围内正文无法读取，未完成检索。请用 Paper_library get 核对论文状态。'
        : narrowed && unmarked.length === 0
        ? '这个筛选条件下没有可检索的论文（' + filterLabel + '）—— 换个条件试试，或用 Paper_library 的 list 看现在有哪些篇。'
        : '范围内没有可检索的论文（没有块标记的 ' + unmarked.length + ' 篇需要先重新解析）。',
    }
  }
  // 🔴 offset=0 时「已经越过」是句假话：0 就是从头开始，0 命中只说「没找到」。
  // 只有 offset > 0 才谈得上「翻过头了」。
  const shown = matched === 0
    ? '没有命中'
    : offset >= matched
      ? 'offset ' + offset + ' 已经越过全部 ' + matched + ' 处命中'
      : '返回第 ' + (offset + 1) + '–' + (offset + hits.length) + ' 条（共 ' + matched + ' 处）'
  return {
    ok: true,
    hits,
    engine,
    scanned,
    matched,
    offset,
    // truncated 只表示「这一页之后还有」：模型据此决定要不要翻页，不必自己算 offset+limit。
    truncated: offset + hits.length < matched ? true : undefined,
    nextOffset: offset + hits.length < matched ? offset + hits.length : undefined,
    failures: failures.length > 0 ? failures.slice(0, 5) : undefined,
    notice: (degradedNote === '' ? '' : degradedNote + ' ')
      + '在 ' + scanned + ' 篇里找到 ' + matched + ' 处，' + shown
      + (matched === 0 ? '；查询词未命中已解析正文，不代表原文没有讨论相关概念。可换关键词，或用 outline / section 阅读相关章节' : request.order === 'paper' ? '；按论文相关度分组' : '；按 score 降序（同分时论文相关度 paperRank 靠前的先出）')
      + (offset + hits.length < matched
        ? '；还有更多：用 offset=' + (offset + hits.length) + ' 接着取'
        : '')
      + (matched === 0 ? '' : '。') + tail,
  }
}

/** Resolve the requested section before asking an optional reader to merge its translations. */
export function readStructured(request, { blocks, notice = '', text, merged, merge }) {
  if (request.action === 'outline') {
    return { ok: true, text, notice, truncated: text.includes('…目录已截断'),
      sections: sectionStats(blocks, { chars: request.chars === true }) }
  }

  if (request.action === 'audit') return { ok: true, issues: auditSections(blocks), notice,
    sections: sectionStats(blocks) }

  if (request.action === 'section' || request.action === 'blocks') {
    if (blocks.length === 0) return { ok: false, notice: notice === '' ? '这篇没有块列表。' : notice }
    const range = request.action === 'section'
      ? (request.section === undefined ? { from: 0, to: blocks.length } : findSection(blocks, request.section, request.scope))
      : addressedRange(blocks, request)
    if (range.error) return { ok: false, code: range.code, notice: range.error, candidates: range.candidates }
    // 🔴 章节按**阅读顺序**切（sectionBlocks），块区间按**数组顺序**切（slicePage）：
    // 两者是不同的坐标系，不是同一件事的两种写法。MinerU 会把表格 / 代码块排到正文之前，
    // 数组顺序切出来的「C.1」于是多吞一张属于 C.2 的表，而 C.2 的正文读出来是空节
    // （实测 6110086c：C.1 3337 字符里含 Social values 的表格正文）。
    // 阅读顺序只在**可证页**上改序（见 reading-order.js），其余页两者逐块相同。
    const members = request.action === 'section' && range.index !== undefined
      ? sectionBlocks(blocks, range.index, request.scope)
      : null
    if (members !== null) {
      const kinds = contentKinds(blocks, members)
      const pages = [...new Set(members.map(index => blocks[index].page))].filter(Number.isSafeInteger)
      const pageFrom = pages.length > 0 ? Math.min(...pages) : blocks[range.from].page
      const pageTo = pages.length > 0 ? Math.max(...pages) : pageFrom
      // 一条内容都没有：如实说「没有正文」，并把能看原页的页码给出去。
      // 🔴 提示必须**同时**说清三件事：这是解析结果里没有内容（不是工具读不到）、
      // 原页可能真有内容、以及**去哪儿找**。前两条过去已经有了，第三条是本轮补的：
      // MinerU 常把表格排在标题上方，于是正文按阅读顺序归给了上一节 —— 只说「没有正文」
      // 或只说「可能是解析归错了」，读者仍然不知道该查哪一节。
      // 证据由 `previousSectionEvidence` 给：同页、阅读顺序上紧邻、归属别节、
      // 且与本节标题有区分度足够的实词重合。没有证据时退回笼统说法，不瞎指。
      if (kinds.kinds.length === 0) {
        const evidence = previousSectionEvidence(blocks, range.index)
        const where = evidence === undefined
          ? '也可能是解析把正文归到了相邻标题下，可用 outline 核对。'
          : '这一节的正文可能在上一节「' + evidence.sectionTitle + '」里：块 ' + evidence.blockId
            + ' 的文字与本节标题重合（' + evidence.words.join(' / ') + '），按阅读顺序归到了那一节。'
            + '用 Paper_read action="section" 并给出该节标题即可读到；确认属于本节的话，可用 blocks 按块 id 定位。'
        return { ok: false, code: 'SECTION_TEXT_UNAVAILABLE', readPages: pages, pageFrom, pageTo,
          ...(evidence === undefined ? {} : { evidence }),
          notice: '现有解析结果中这一节没有正文（这一节只有标题块）。可用 Paper_read action="page"，paper 保持不变，page='
            + (pages[0] ?? pageFrom) + ' 查看原页。' + where }
      }
      const page = sliceMembersPage(blocks, members, request.offset)
      const noticeOf = sectionNotice(kinds)
      if (noticeOf === '') return page
      const figures = [...new Set(members.filter(index => ['figure', 'image'].includes(blocks[index].type)).map(index => blocks[index].page))].filter(Number.isSafeInteger)
      return { ...page, notice: noticeOf, ...(figures.length > 0 ? { readPages: figures } : {}) }
    }
    const page = slicePage(blocks, range.from, range.to, request.offset)
    // 🔴 `blocks` 是**块级随机访问**，不是章节读取：`blockId + span` 会静默跨进下一节。
    // 调用方拿它当「读这一节」用时，跨节内容会被误当成本节内容（实测 `p17-h2 span 5`
    // 直接返回了 p18 的标题与正文）。这里只**如实提示**越界，不裁剪 —— 块级读取的语义
    // 就是「从这块起 N 块」，擅自截断会让按块号翻页的调用方算错偏移。
    const crossed = crossSections(blocks, range.from, range.to)
    if (crossed === '') return page
    return { ...page, notice: crossed }
  }

  if (request.action === 'translation') {
    let selected = merge ? blocks : merged
    if (request.section !== undefined) {
      const range = findSection(blocks, request.section, request.scope)
      if (range.error) return { ok: false, code: range.code, notice: range.error, candidates: range.candidates }
      // 🔴 与 `section` 同口径：按**阅读顺序**取块，不按块数组区间。
      // 两者不一致时（表格被排到正文之前那类），按数组取会把上一节的块算进本节，
      // 于是同一节「读原文」和「读译文」给出的块集合不同 —— 读者对不上号。
      const members = sectionBlocks(blocks, range.index, request.scope)
      selected = members.map(index => selected[index]).filter(Boolean)
    }
    if (merge) selected = merge(selected)
    const staleTranslationCount = selected.filter(block => block.translationStale === true).length
    return {
      ok: true,
      translation: selected.map(block => ({ blockId: block.id, zh: typeof block.zh === 'string' ? block.zh : '' })),
      ...(staleTranslationCount > 0 ? { staleTranslationCount } : {}),
      notice: staleTranslationCount > 0 ? staleTranslationCount + ' 块译文与当前原文指纹不一致，已按过期处理；请用 section / blocks 阅读当前原文，旧译文文件保留。' : '',
    }
  }

  return { ok: false, notice: '不支持的动作：' + request.action }
}
