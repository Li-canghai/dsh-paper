import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { markBlocks, splitBlocks } from './blocks.js'
import { anchorsOf, reconcileBlocks } from './blocks-reconcile.js'
import { inspectPdf } from './documents.js'
import { planMarkdownImages, readMarkdownBundle } from './markdown-assets.js'
import { materializeMineruResult } from './mineru.js'
import { parseWithConfiguredMineruSdk } from './mineru-sdk.js'
import { isWithin } from './mirror-export.js'
import { buildOutline, outlineFileText } from './outline.js'
import { analysisPathsOf, hydrateDocument, portableDocument, readDocumentManifest, writeAnalysisBundle, writeAnalysisContent, writeFileAtomicGuarded, writePortableManifest } from './portable.js'
import { cleanRenameMetadata } from './rename.js'
import { bibliographyOf } from './bibliography.js'
import { stampOutlineRevision } from './revisions.js'
import { repairDocumentStem } from './stem-repair.js'
import { jobKindOf, replaceStateFile } from './storage.js'
import { createConcurrencyGate } from './concurrency-gate.js'
import { scratchJobDir, scratchRoot, storePathsOf, storePdfCopy } from './store-paths.js'
import { extractPageLines, extractPdfLines } from './pdf-text.js'
import { arxivIdOf } from './arxiv-id.js'
import { buildTexContentList } from './tex-pipeline.js'
import { rewriteMarkdownBody } from './blocks-markdown.js'

// MinerU 官网"接口限流策略":提交任务接口 50 文件/分钟(单文件解析、批量上传、urls 批量共用
// 同一频控)、单用户 5000 文件/天;获取任务结果 1000 次/分钟。提交额度留约 10% 余量,边界抖动时
// 宁可慢一拍也别吃 429。轮询远在额度之内(SDK 侧 2s 起步、退避到 30s 封顶,拿满 1000 次/分都要
// 几十路并发才碰得到),不需要自己再设一层。
export const JOB_ENTRY_RE = /^job-[A-Za-z0-9._-]{1,80}$/
export const EXPORT_ENTRY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const DEFAULT_SUBMISSIONS_PER_MINUTE = 45
export const SUBMISSION_WINDOW_MS = 60 * 1000
// 真吃了 429 之后的全局冷却:SDK(mineru-open-sdk)对 HTTP 429 **零重试**——`raise_for_status()`
// 直接抛,错误文本带着 "Too Many Requests" 或 `429`。此时滑动窗口多半还热着,四路并发里的
// 兜底 pipeline 重试会紧跟着再撞一次;让**所有**排队中的提交一起凉一拍,比逐个撞墙便宜。
export const RATE_LIMIT_COOLDOWN_MS = 30 * 1000
// e-print 下载超时:实测 export.arxiv.org 的响应在 83–235s 之间,30s 的默认值会把它们
// 全判成 network 降级。这个等待落在一次本来就以分钟计的 MinerU 解析里,不额外拉长
// 用户感知的完成时间;真拿不到时仍然按 network 退回 MinerU。
export const TEX_EPRINT_TIMEOUT_MS = 180 * 1000

// Both stores use the same source identification and alignment thresholds.
export async function texForPdf({ pdfPath, declared, contentList, signal, pageLines = extractPageLines,
  documentLines = extractPdfLines, ...options }) {
  signal?.throwIfAborted()
  const arxivId = declared || arxivIdOf(await pageLines(pdfPath, 1))
  if (!arxivId) return null
  signal?.throwIfAborted()
  const pdfLines = await documentLines(pdfPath)
  signal?.throwIfAborted()
  if (!pdfLines.length) return { state: 'degraded', reason: '没有可用的 PDF 文本层' }
  const timeout = AbortSignal.timeout(TEX_EPRINT_TIMEOUT_MS)
  return buildTexContentList({ ...options, mineruList: contentList, arxivId, pdfLines,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    options: { fetchTimeoutMs: TEX_EPRINT_TIMEOUT_MS } })
}

/**
 * 判定一次远端调用失败是不是限流(429)。
 *
 * SDK 的 HTTP 层用 `raise_for_status()`,429 会以 "Client error '429 Too Many Requests'"
 * 形状出现在错误文本里;业务码限流(-60018/-60019)则落在 `QuotaExceededError` 的
 * "[-60018] ..." 文本里,语义同样是"这一分钟/这一天不给提交",一并按限流收。
 * 刻意只认窄特征:测试桩常见的"远端拒绝"/"远端 500"都不得命中。
 */
export function isRateLimitError(error) {
  const text = String(error?.message ?? error)
  return /\b429\b|Too Many Requests|rate limit|过于频繁|\[-6001[89]\]/i.test(text)
}
// 宿主内同时解析的论文数。串行解析让一批 PDF 排成几小时;4 路并行足够,同时把结果 ZIP 下载与
// 图片恢复的内存/磁盘峰值控制在可接受范围。
export const DEFAULT_PARSE_CONCURRENCY = 4

/** Terminal job states {@link PaperResolver#retry} accepts, and `/retry-all` selects on. */
export const RETRYABLE_JOB_STATUSES = ['failed', 'interrupted']

/**
 * 关闭时等解析池收尾的上限。
 *
 * 一次真实解析是"VLM 失败再退 pipeline"，分钟级；关闭（HMR / 禁用插件）不能等那么久。
 * 超时就丢弃在飞的结果并进入关闭状态（{@link PaperResolver#stop}），已经付过的远端调用
 * 不等于白花 —— 但下次启动会重新解析，这一点在日志里说清楚，不粉饰。
 */
export const STOP_GRACE_MS = 10 * 1000

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * 提交额度闸门:滑动窗口内最多放行 limit 次提交。计数单位是"提交"而不是"任务"——VLM 失败后
 * 自动重试 pipeline 是第二次提交,同样占额度,所以额度在每次远端调用前才取。
 *
 * 上面还叠了一层**限流冷却**({@link SubmissionLimiter#penalize}):任何一路真的吃了 429,
 * 后续所有提交(文献库与解析 Tab 共用同一个实例)先等冷却走完再排窗口——冷却与窗口是两种
 * 等待,冷却未过时窗口内明明有余额也不放行。
 */
function closedError() {
  return Object.assign(new Error('解析实例已关闭，拒绝发布'), { code: 'RESOLVER_CLOSED' })
}

function jobGoneError(message) {
  return Object.assign(new Error(message), { code: 'JOB_GONE' })
}

function assertPublishAllowed(state, pdf, options = {}) {
  if (state.purgeTombstones?.[pdf.hash]) throw jobGoneError('论文已被永久删除或正在永久删除')
  if (typeof options.jobId === 'string' && options.jobId !== '') {
    const job = state.jobs?.[options.jobId]
    const tokenOk = options.claimToken !== undefined ? job?.claimToken === options.claimToken : true
    if (!job || job.documentId !== pdf.hash || jobKindOf(job) !== 'parse' || job.status !== 'running' || !tokenOk) {
      throw jobGoneError('解析任务已不存在、非运行中或已被新任务替代')
    }
  }
}

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('操作已中止'), { name: 'AbortError' })
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) return Promise.reject(abortReason(signal))
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    // acquire 正在等待的定时器必须保持 ref（不能 unref，否则唯一等待者会被进程提前退出判为未结算）；resolve/abort 均 clearTimeout
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const onAbort = () => { cleanup(); reject(abortReason(signal)) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function capturePublishSnapshot(repository, pdf, markdownPath) {
  const analysis = analysisPathsOf(repository.root, pdf)
  const selfPublished = resolve(markdownPath) === resolve(analysis.markdown)
  const markdown = await readFile(markdownPath, 'utf8')
  const imagePlan = selfPublished ? null : await planMarkdownImages(markdown, markdownPath, analysis.markdown)
  const targets = [...new Set([
    analysis.markdown, analysis.outline, analysis.content, analysis.manifest,
    repository.archivePath(pdf.hash),
    ...(imagePlan?.copies ?? []).map(copy => resolve(copy.destination)),
  ].filter(path => typeof path === 'string' && path !== ''))]
  const files = []
  for (const path of targets) {
    try { files.push({ path, bytes: await readFile(path) }) } catch (error) {
      if (error?.code === 'ENOENT') files.push({ path, bytes: undefined })
      else throw error
    }
  }
  const state = await repository.snapshot()
  const prevDoc = state.documents?.[pdf.hash] ? structuredClone(state.documents[pdf.hash]) : undefined
  return { files, prevDoc, imagePlan }
}

async function restorePublishSnapshot({ repository, documentId, files, prevDoc }) {
  const failures = []
  for (const item of files) {
    try {
      if (item.bytes === undefined) {
        await rm(item.path, { force: true })
      } else {
        await mkdir(dirname(item.path), { recursive: true })
        const temporary = join(dirname(item.path), `.rollback-${randomUUID()}.tmp`)
        await writeFile(temporary, item.bytes, { flag: 'wx', mode: 0o600 })
        await replaceStateFile(temporary, item.path, undefined, [], {})
      }
    } catch (error) {
      failures.push({ path: item.path, error, evidence: item.path + '（原 .rollback/.backup 证据保留在同目录）' })
    }
  }
  try {
    const nowState = await repository.snapshot()
    const currentDoc = nowState.documents?.[documentId]
    const same = prevDoc !== undefined && currentDoc !== undefined
      ? JSON.stringify(currentDoc) === JSON.stringify(prevDoc)
      : prevDoc === currentDoc
    if (!same) {
      await repository.update(state => {
        if (prevDoc === undefined) delete state.documents[documentId]
        else state.documents[documentId] = structuredClone(prevDoc)
      })
    }
  } catch (error) {
    failures.push({ path: 'state.documents[' + documentId + ']', error })
  }
  return failures
}

export class SubmissionLimiter {
  constructor(limit = DEFAULT_SUBMISSIONS_PER_MINUTE, windowMs = SUBMISSION_WINDOW_MS) {
    this.limit = positiveInt(limit, DEFAULT_SUBMISSIONS_PER_MINUTE)
    this.windowMs = positiveInt(windowMs, SUBMISSION_WINDOW_MS)
    this.stamps = []
    /** 当前冷却的截止时刻（epoch ms）；0 表示没有冷却。penalize 只会把它推得更远。 */
    this.cooldownUntil = 0
  }

  /** 窗口内的提交上限（每分钟）。只读：面板据此显示"共用的一份额度有多大"。 */
  get rate() { return this.limit }

  /**
   * 吃到限流后让**所有**提交一起凉一拍。重复命中时取"现在 + 冷却"与已有截止的较大者,
   * 多路并发接连撞墙只会把冷却顺延,不会叠加成分钟级。
   */
  penalize(ms = RATE_LIMIT_COOLDOWN_MS) {
    const until = Date.now() + Math.max(0, Number(ms) || 0)
    if (until > this.cooldownUntil) this.cooldownUntil = until
  }

  /** 等到冷却走完且窗口内腾出额度再占用;返回时调用方已持有一次提交额度。 */
  async acquire(signal) {
    for (;;) {
      signal?.throwIfAborted?.()
      const now = Date.now()
      if (now < this.cooldownUntil) {
        await sleepWithSignal(this.cooldownUntil - now + 10, signal)
        continue
      }
      while (this.stamps.length > 0 && now - this.stamps[0] >= this.windowMs) this.stamps.shift()
      if (this.stamps.length < this.limit) {
        signal?.throwIfAborted?.()
        this.stamps.push(now)
        return
      }
      await sleepWithSignal(this.windowMs - (now - this.stamps[0]) + 10, signal)
    }
  }
}

async function hasMarkdownBundle(path) {
  try { await readMarkdownBundle(path); return true } catch { return false }
}

async function isReadable(path) {
  try { await readFile(path); return true } catch { return false }
}

/**
 * 读目标目录里已有的块列表。读不到、不是数组、JSON 坏了都返回 undefined。
 *
 * 复用/重新发布场景（重新添加隐藏源、PDF 搬迁后按 analysis 恢复）走这条路：本次没有新解析
 * 结果，但目录里可能已经躺着上一轮写下的 content.json。
 */
async function readAnalysisContent(path) {
  if (typeof path !== 'string' || path === '') return undefined
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return Array.isArray(parsed) && parsed.length > 0 ? parsed : undefined
  } catch { return undefined }
}

function errorText(error) {
  return String(error?.message ?? error).slice(0, 500)
}

/**
 * 把本次切出的块对齐到上一次发布留下的锚点，尽量保留旧 id。
 *
 * 为什么要有这一步：块 id 由「页码 + 页内同类型序号」派生（见 blocks.js）。重解析后只要某页
 * 多出或少了一个同类型块，该块之后的同类块序号就整体平移 —— 实测一次插入会让 92% 的 id 变化
 * （样本 329：274 块 → 275 块，253 个 id 变化）。笔记与划线锚在 id 上，不做事后对齐就等于
 * 每次重解析都把笔记甩到别处。
 *
 * 旧 id 从**已发布的 Markdown** 反解（`<!-- b:id -->` 标记，见 blocks.js），不另存一份块列表：
 * 标记里已经带了 id，而 id 自带页码与类型字母，于是 page + type + 文本三要素齐全。
 *
 * 读不出来（首次解析、文件被删、路径指向目录）一律当"没有旧锚点"，**不报错** —— 那正是首次
 * 解析该走的路径，结果退化成 splitBlocks 给的机械 id，与接对齐之前逐字节一致。
 *
 * 🔴 调用方必须在**写** analysis.markdown **之前**调用它。selfPublished 为真时 markdownPath
 * 就是 analysis.markdown 本身：先写后读会读到刚打上新 id 的那一份，对齐变成自己对自己记账，
 * 旧 id 一个也留不下。publishDocument 因此把它放在 buildOutline 之前、任何写盘动作之前。
 *
 * @param {Array<object>} blocks 本次 splitBlocks 的产物。
 * @param {string} previousMarkdownPath 上一次发布的 Markdown 路径（可能并不存在）。
 * @param {string} pdfName 只用于日志的论文名。
 * @param {{warn: Function}} logger 日志口。
 * @returns {Promise<Array<object>>} 对齐后的块序列。
 */
async function alignToPublishedBlocks(blocks, previousMarkdownPath, pdfName, logger) {
  let previous = ''
  try { previous = await readFile(previousMarkdownPath, 'utf8') } catch { previous = '' }
  const reconciled = reconcileBlocks(blocks, anchorsOf(previous))
  const { kept, created, renamed, tombstones } = reconciled.stats
  // 只在真有块让路改名或消失时出声：正常重解析（保留 + 新建）是常态，不必每次刷日志。
  // 只报计数，不打印块正文 —— 日志里不该出现论文内容。
  if (tombstones > 0 || renamed > 0) {
    logger?.warn(`dsh-paper: 块对齐 ${pdfName}：保留 ${kept}、新建 ${created}、让路改名 ${renamed}、消失 ${tombstones}`)
  }
  return reconciled.blocks
}

export class PaperResolver {
  constructor(repository, options = {}) {
    this.repository = repository
    this.logger = options.logger ?? { info() {}, warn() {}, error() {} }
    /**
     * 一篇论文发布成功后的回调（D67：解析完成即自动翻译）。
     *
     * 🔴 **调用方必须自己做 fire-and-forget**：这里是解析 worker 里的一环，await 翻译开头
     * 会占住所剩无几的解析并发位。队列自己会按并发排队，不需要这里替它等。
     * 🔴 回调抛错不得影响发布 —— 解析已经成功落地，翻译起不来是另一件事。
     */
    this.onPublished = typeof options.onPublished === 'function' ? options.onPublished : null
    /**
     * 发布成功后的改名钩子（D156）。
     *
     * 与 onPublished 分开是因为它**默认必须接上**：改名不是可选功能，自动翻译才是。
     * 不注入时保持 null（测试与不需要改名的部署都走这条路，不会凭空改动文件名）。
     */
    this.onRenamed = typeof options.onRenamed === 'function' ? options.onRenamed : null
    // 桥接配置的来源:一个「读回插件自存 MinerU Key 并解析成启动配置」的函数,由 index.js
    // 注入。不注入时一律当作未配置 —— 测试与无 Key 的部署都走这条路,不会静默去起 uvx。
    this.sdkConfig = options.sdkConfig ?? (() => null)
    this.fetch = options.fetch ?? globalThis.fetch
    this.sdkParse = options.sdkParse
    this.maxConcurrent = positiveInt(options.maxConcurrent, DEFAULT_PARSE_CONCURRENCY)
    this.limiter = options.limiter ?? new SubmissionLimiter(options.submissionsPerMinute)
    this.pending = []
    this.active = 0
    this.draining = false
    this.idleWaiters = []
    /** 停止中：不再接受新任务（{@link PaperResolver#stop}）。 */
    this.stopping = false
    /** 已关闭：任何发布都不再写入 state（超时未收尾的旧任务靠它挡住）。 */
    this.closed = false
    this.commitGate = createConcurrencyGate(1)
    this.jobAbortControllers = new Map()
    this.hooks = options.hooks ?? {}
    /**
     * 独立解析（右栏「解析」Tab）的并发位等待者。
     *
     * 🔴 它与 {@link PaperResolver#pending} 抢的是**同一本账** `active/maxConcurrent`：
     * 用户裁定「解析并发本身要和文献库的解析共用」。两个队列各自去数自己的并发，等于
     * 上限翻倍，那正是要避免的事。
     */
    this.slotWaiters = []
  }

  /**
   * 解析池排空后才 resolve。测试与关闭流程用它等一批任务落地,不要用固定 sleep 猜时序:
   * 池里还有等待或运行中的任务时返回一个新的 Promise,完全空闲时立刻 resolve。
   */
  get queue() {
    if (this.pending.length === 0 && this.active === 0 && !this.draining) return Promise.resolve()
    return new Promise(resolve => { this.idleWaiters.push(resolve) })
  }

  /**
   * 关闭用：等池子排空，但**最多等 `timeoutMs`**（超时返回 false，不 reject）。
   *
   * 与 {@link PaperResolver#queue} 同一个等待队列，只是加了上限 —— 关闭流程不能因为一次
   * 远端解析（最长 parseTimeoutMs = 15 分钟）把 HMR/禁用卡住。
   */
  idleWithin(timeoutMs) {
    if (this.pending.length === 0 && this.active === 0 && !this.draining) return Promise.resolve(true)
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
      this.idleWaiters.push(() => { clearTimeout(timer); resolve(true) })
    })
  }

  /**
   * 停止解析池：**停新提交 → 等在飞的收尾 → 关闭**。
   *
   * 🔴 为什么必须显式接管（HMR / 禁用插件）：过去 dispose 只结算翻译，解析池照旧跑 ——
   * 实测 dispose 已经完成、任务仍是 running，等 SDK 边界放开后**已经被替换掉的旧实例**继续
   * 发布并把它写成 ready，与新实例的启动恢复判断打架（后者看到 running 会判中断）。
   *
   * 语义：
   * - 停止后不再接新任务（`enqueue` 直接丢弃）：那些任务记录仍是 queued，下次启动按既有
   *   恢复链续跑，不会丢；
   * - 在飞的工作**等它收尾**（它们已经付过远端调用，把结果写完比丢掉更好），最多等
   *   `timeoutMs`；
   * - `closed` 之后任何发布都拒绝写入 —— 超时未收尾的那几个结果就此丢弃，但"旧实例还在写"
   *   这条被堵死了。
   *
   * @param {{timeoutMs?: number}} [options]
   * @returns {Promise<{drained: boolean, active: number}>}
   */
  async stop({ timeoutMs = STOP_GRACE_MS } = {}) {
    this.stopping = true
    this.pending.length = 0
    const drained = await this.idleWithin(timeoutMs)
    // 同一同步块置 closed 并 abort 全部在飞控制器（中途不插 await）
    this.closed = true
    for (const controller of this.jobAbortControllers.values()) controller.abort(closedError())
    if (!drained && this.active > 0) {
      this.logger.warn(`dsh-paper stop: 还有 ${this.active} 个解析任务在飞，已等待 ${timeoutMs}ms，现在关闭：这些结果不会再写入`)
    }
    return { drained, active: this.active }
  }

  /**
   * MinerU 桥接的就绪状态:`configured` 表示插件自存的 Key 已解出一份可用的启动配置,
   * 否则 `missing`。消费面只有三处(resolver 自己、index.js 的 `/state`、client.js 的侧栏
   * 状态文案),都只读 `configured` 与 `status` 两个字段。
   */
  /**
   * 复用一篇已有记录之前，先把"另一套主名"下的资产搬回来（D178）。
   *
   * 入库的主名一旦跟过源文件名，同一个 `library/<documentId>/` 目录里就会落下两套：记录指向的
   * 那套缺块列表/译文/划线，另一套有。这里只搬文件、不碰记录 —— 调用方紧接着的 publishDocument
   * 会拿搬回来的 `.content.json` 重新算出 `artifact.contentPath`。
   *
   * 整件事是**尽力而为**：对不上（多个候选主名、正文不一致）就原样返回，不让入库失败。
   */
  async repairStem(document) {
    try {
      return await this.repository.withDocumentWrite(document.id, async () => {
        const fresh = (await this.repository.snapshot()).documents?.[document.id] ?? await this.repository.archivedDocument(document.id) ?? document
        return repairDocumentStem({ runtimeRoot: this.repository.root, document: fresh })
      })
    } catch (error) {
      this.logger?.warn?.(`dsh-paper stem repair: ${String(error?.message ?? error)}`)
      return { changed: false, reason: 'error', files: [], swapped: [], contentPath: '' }
    }
  }

  describeMineru() {
    return this.sdkConfig() === null
      ? { configured: false, status: 'missing' }
      : { configured: true, status: 'configured' }
  }

  /**
   * 发布一次解析结果：Markdown、目录与可选的块列表都落在 runtime 的
   * `library/<documentId>/`（布局见 `store-paths.js`），并登记便携 manifest。
   *
   * 产物只落这一处：题录随 manifest 走，重装宿主或搬走整个 runtime 都还在。解析期的
   * scratch（`documents/<hash>/<job>`、`outlines/<hash>`）在这里一并回收。
   * 🔴 **不往用户目录写任何东西**（见本函数末尾的说明）。
   */
  /**
   * 试着用作者源码包增强这一次解析结果。
   *
   * 🔴 整段包在 try/catch 里：源码侧是**增强**，它失败不该让一次已经成功的 MinerU 解析失败。
   * 返回 null = 不做增强，调用方原样用 MinerU 的结果（这条路径与接入前逐字节一致）。
   */
  async applyTexSource({ job, contentList, pdf, signal } = {}) {
    // 编号有三条来源，按可信度排：任务里带下来的来源地址 → 记录里的 archiveId → PDF 首页的自我标识。
    // 前两条只在「导入时就带着 arXiv 链接」的条目上存在；库里的存量条目这两处**都是空的**
    // （实测 74 篇全部为空），所以第三条不是兜底而是主路 —— arXiv 排版的首页自带那行水印。
    const declared = typeof job?.sourceUrl === 'string' && job.sourceUrl !== ''
      ? job.sourceUrl
      : (job?.metadata?.archiveId ?? '')
    try {
      if (signal?.aborted || this.closed) throw closedError()
      const result = await texForPdf({ pdfPath: job.pdfPath, declared, contentList, signal,
        cacheDir: join(this.repository.root, 'tex-cache'), figureDir: analysisPathsOf(this.repository.root, pdf).dir,
        logger: this.logger })
      if (!result) {
        this.logger.info('dsh-paper tex: ' + pdf.name + ' 首页没有 arXiv 标识，保持 MinerU 结果')
        return null
      }
      if (result.state !== 'ready') {
        const detail = result.detail === undefined || result.detail === '' ? '' : '：' + result.detail
        this.logger.warn('dsh-paper tex: ' + pdf.name + ' 未采用源码（' + (result.reason ?? result.state) + detail + '）')
        return null
      }
      return { list: result.list, report: { ...result.report, idSource: declared === '' ? 'pdf' : 'meta' } }
    } catch (error) {
      if (signal?.aborted || this.closed) throw closedError()
      this.logger.warn('dsh-paper tex: ' + pdf.name + ' 源码增强失败，已退回 MinerU：' + errorText(error))
      return null
    }
  }

  async publishDocument(pdf, markdownPath, options = {}) {
    const shouldCommit = () => !this.closed
    return this.commitGate.run(() => {
      if (!shouldCommit()) throw closedError()
      return this.repository.withDocumentWrite(pdf.hash, async () => {
        // CR-05 B1：准入必须在 capturePublishSnapshot（读源 readFile）之前，墓碑/白名单拒绝直接 JOB_GONE
        assertPublishAllowed(await this.repository.snapshot(), pdf, options)
        const rollbackSnapshot = await capturePublishSnapshot(this.repository, pdf, markdownPath)
        try {
          return await this.publishDocumentLocked(pdf, markdownPath, options, shouldCommit, rollbackSnapshot)
        } catch (error) {
          if (error?.code === 'RESOLVER_CLOSED' || !shouldCommit() || error instanceof AggregateError) {
            const restoreErrors = await restorePublishSnapshot({ repository: this.repository, documentId: pdf.hash, files: rollbackSnapshot.files, prevDoc: rollbackSnapshot.prevDoc })
            if (restoreErrors.length > 0) {
              const agg = new AggregateError([error, ...restoreErrors.map(r => r.error)], '发布中断后整体快照恢复存在未完成项，.rollback/.backup 备份证据已保留在盘')
              agg.code = 'RESOLVER_CLOSED'
              agg.restoreErrors = restoreErrors
              throw agg
            }
            if (error instanceof AggregateError && error?.code !== 'RESOLVER_CLOSED' && shouldCommit()) throw error
            if (error instanceof AggregateError) error.code = 'RESOLVER_CLOSED'
            if (error?.code === 'RESOLVER_CLOSED' && !(error instanceof AggregateError)) throw error
            throw closedError()
          }
          throw error
        }
      })
    })
  }

  // Read publication facts only after acquiring the same lock used by metadata edits and renames.
  async publishDocumentLocked(pdf, markdownPath, options, shouldCommit = () => !this.closed, precomputed = null) {
    const state = await this.repository.snapshot()
    // CR-05 白名单准入纵深（与 publishDocument 入口共用同一函数）
    assertPublishAllowed(state, pdf, options)
    const markdown = await readFile(markdownPath, 'utf8')
    if (markdown.trim() === '') throw new Error('Markdown 文件为空')
    /**
     * 这次发布**之前**那条记录（热优先、冷兜底），下面要继承它的标题/作者/年份/粘性与源目录。
     *
     * 🔴 必须在任何写盘动作**之前**读。发布链里 `writePortableManifest(pdf, paths)` 会先重写
     * manifest，而它只按传进去的 document 合并元数据（见 portable.js 那段 `Object.hasOwn` 删除）——
     * 传空对象等于把 sourceDir / sourcePdfPath 从 manifest 上抹掉。热记录有 state.documents
     * 兜着看不出来，冷归档记录**只有** manifest 这一份元数据，晚读一步就继承不到任何东西
     * （实测：重解析一篇冷归档论文，绑定直接消失）。
     *
     * 🔴 冷兜底同样必要：`compact()` 会把长期没用的论文挪进 `archive/`，那之后 state.documents
     * 里就没有它了 —— 只看热表的话，重解析一次就把 title / 粘性 / sourceDir 一起抹掉，而
     * sourceDir 是 D128 之后「这篇论文在用户工作区哪个文件夹」的唯一记录（reparse 不传它）。
     */
    let previous = state.documents[pdf.hash] ?? await this.repository.archivedDocument(pdf.hash)
    if (previous) {
      try { previous = await readDocumentManifest(previous, { validateArtifacts: false }) ?? previous }
      catch (error) { if (error?.code !== 'ENOENT') throw error }
    }
    const inherited = {
      ...cleanRenameMetadata(previous ? { title: previous.title, authors: previous.authors, year: previous.year } : null),
      ...(typeof previous?.renamedBy === 'string' ? { renamedBy: previous.renamedBy } : {}),
      ...(typeof previous?.renamedAt === 'string' ? { renamedAt: previous.renamedAt } : {}),
      // 源目录同样必须继承：reparse / retry 都不带 sourceDir，不继承的话读一次正文就把
      // 「这篇论文在用户工作区的哪个文件夹」抹掉 —— 而那是 D128 之后原件位置唯一的记录。
      ...(typeof previous?.sourceDir === 'string' && previous.sourceDir !== '' ? { sourceDir: previous.sourceDir } : {}),
      ...(typeof previous?.sourcePdfPath === 'string' && previous.sourcePdfPath !== '' ? { sourcePdfPath: previous.sourcePdfPath } : {}),
      ...(previous?.bibliography ? { bibliography: previous.bibliography } : {}),
      ...(previous?.clearedMetadata ? { clearedMetadata: previous.clearedMetadata } : {}),
      ...(previous?.metadataSources ? { metadataSources: previous.metadataSources } : {}),
    }
    let finalMarkdownPath = markdownPath
    let outlinePath
    let manifestPath
    let outline
    let contentPath
    let manifestPaths
    // 这次发布有没有**用本次输入重写/重算**目录。只有这种情形才能在最后补输入身份：
    // 目录是旧输入产出的、只是块列表换了，补新身份等于给过期目录盖章（见 stampOutlineRevision）。
    let outlineWritten = false
    const analysis = options.portable ?? analysisPathsOf(this.repository.root, pdf)
    const selfPublished = resolve(markdownPath) === resolve(analysis.markdown)
    // 重新添加隐藏源时 markdown 已在 analysis 目录：不改全文，仅在目录缺失时回填；
    // saveDocument 随后更新 manifest 中的可移植元数据。
    try {
      // Refuse an unrelated or damaged manifest before replacing its parsed files.
      try {
        const manifest = JSON.parse(await readFile(analysis.manifest, 'utf8'))
        if (manifest?.documentId !== pdf.hash || ![1, 2].includes(manifest?.schemaVersion)) throw new Error('manifest 身份或格式无效，拒绝覆盖')
      } catch (error) { if (error?.code !== 'ENOENT') throw error }
      // 块列表优先用本次解析拿到的原始数组；没有就用目标目录里已有的那份（复用/重新发布场景）。
      // 都没有时 contentPath 保持 undefined，manifest 与 artifact 都不登记这个键。
      let contentList = options.contentList
      if (!(Array.isArray(contentList) && contentList.length > 0) && options.freshParse !== true) {
        contentList = await readAnalysisContent(analysis.content)
      }
      if (options.freshParse === true && !(Array.isArray(contentList) && contentList.length > 0)
        && await isReadable(analysis.content)) {
        throw new Error('本次重解析缺少新的块列表，已保留原有解析结果；请重试解析')
      }
      if (selfPublished && Array.isArray(contentList) && contentList.length > 0) {
        try { contentPath = await writeAnalysisContent(analysis, contentList, { shouldCommit }) } catch (error) {
          if (error?.code === 'RESOLVER_CLOSED' || !shouldCommit()) throw closedError()
          if (options.freshParse === true) throw error
          contentPath = undefined
          this.logger.warn(`dsh-paper: 块列表写入 ${analysis.dir} 失败，本次按无块列表处理：${errorText(error)}`)
        }
      }
      // 块列表决定两件事：正文里插不插块标记、目录按不按块 id 区间渲染。读不出来就两样
      // 都不做，回到只有 Markdown 的既有行为。
      // 🔴 对齐只能发生在**写盘之前**：selfPublished 为真时 analysis.markdown 就是本次要
      // 覆盖的那份文件，先写后读会读到刚打上新 id 的正文，旧 id 一个也留不下（见
      // alignToPublishedBlocks 的说明）。这里正好是最后一个既拿到 blocks、又还没写过
      // 任何文件的时刻，buildOutline 与 markBlocks 用的都是对齐后的 id。
      //
      // 没有块列表时**完全不进入**对齐：不读旧 Markdown、不记日志，行为与接对齐之前逐字节一致。
      const blocks = Array.isArray(contentList) && contentList.length > 0
        ? await alignToPublishedBlocks(splitBlocks(contentList), analysis.markdown, pdf.name, this.logger)
        : undefined
      const outlineBudgetBytes = state.settings.outlineBudgetBytes
      outline = buildOutline(markdown, outlineBudgetBytes, blocks)
      // 章节树文件带**版本头**：读端（revisions.documentView）据此判断盘上这份是不是
      // 当前算法产出的，不是就按当前代码重建并覆盖 —— 否则改了层级规则也不会有一篇变样。
      const outlineText = outlineFileText(outline, outlineBudgetBytes)
      if (!selfPublished) {
        await mkdir(analysis.dir, { recursive: true })
        // 🔴 图片**不在这里落盘**，只算出「源 → 目标」的计划，交给 writeAnalysisBundle 与正文
        // 一起提交 / 一起回滚。先直接覆盖图片再单独提交正文，正文一失败就留下「旧正文 +
        // 新图片」的错位：同名文件被换掉，读者看到上一版的文字配这一版的图，而任何记录都
        // 发现不了这件事（文件名、尺寸常常都一样）。
        const materialized = precomputed?.imagePlan ?? await planMarkdownImages(markdown, markdownPath, analysis.markdown)
        if (materialized.missingImages.length > 0) {
          this.logger.warn(`dsh-paper: 解析结果引用的 ${materialized.missingImages.length} 张本地图片缺失(MinerU 服务端未落盘),已从发布副本剔除引用`)
        }
        // 正文回填（见 blocks-markdown.js）：块的正文已经是源码，而 Markdown 里还是 MinerU
        // 那一版。导出、注入会话给模型、检索索引读的都是这份 Markdown —— 不回填就会出现
        // 「屏幕上源码、模型上下文里 OCR」两套文本。
        const marked = markBlocks(materialized.markdown, blocks)
        const rewritten = blocks === undefined
          ? { markdown: marked.markdown, replaced: 0, skipped: 0, unknown: 0 }
          : rewriteMarkdownBody(marked.markdown, blocks)
        if (rewritten.replaced > 0) {
          const kept = rewritten.skipped > 0 ? '（另有 ' + rewritten.skipped + ' 段含图表结构，按原样保留）' : ''
          this.logger.info('dsh-paper: ' + pdf.name + ' 用源码正文回填 Markdown ' + rewritten.replaced + ' 段' + kept)
        }
        // 事务按 stage → commit 两段走：图片与正文都在 stage 里，任何一步失败都不会把
        // 旧正文指到新图片上。
        await writeAnalysisBundle(analysis, {
          markdown: rewritten.markdown,
          outline: outlineText, contentList,
        }, { copies: materialized.copies, shouldCommit })
        outlineWritten = true
        if (Array.isArray(contentList) && contentList.length > 0) contentPath = analysis.content
      } else {
        await readMarkdownBundle(analysis.markdown)
      }
      if (selfPublished && !await isReadable(analysis.outline)) {
        await writeFileAtomicGuarded(analysis.outline, outlineText, { shouldCommit })
        outlineWritten = true
      }
      finalMarkdownPath = analysis.markdown
      outlinePath = analysis.outline
      manifestPath = analysis.manifest
      manifestPaths = { ...analysis, content: contentPath }
    } catch (error) {
      if (error?.code === 'RESOLVER_CLOSED') throw closedError()
      throw new Error(`无法把解析结果写入 ${analysis.dir}：${errorText(error)}`, { cause: error })
    }
    // 附带 `inherited`：这份 manifest 是冷归档记录**唯一**的元数据来源，写成空对象就等于把
    // sourceDir / sourcePdfPath 抹掉（见上面 previous 的说明）。这里写全，后面的
    // saveDocument 再写一遍也不会有第二个真相。
    await this.hooks.beforeManifest?.()
    if (!shouldCommit()) throw closedError()
    if (!selfPublished) {
      await writePortableManifest(pdf, manifestPaths, inherited, { shouldCommit })
    } else if (analysis.manifestReady !== true) {
      try { await writePortableManifest(pdf, manifestPaths, inherited, { shouldCommit }) } catch (error) {
        if (error?.code === 'RESOLVER_CLOSED' || !shouldCommit()) throw closedError()
        this.logger.warn(`dsh-paper: 复用结果可读但无法写入便携 manifest：${errorText(error)}`)
      }
    }
    // 🔴 目录头的输入身份只能在**所有输入都落定之后**补：身份取的是 Markdown 与块列表的
    // mtime+size，而上面三步（正文 / 目录 / 块列表，以及 manifest）是依次提交的。
    // 补不进去不算失败：下次读取发现身份不符会重建一次，结果一样。
    if (outlineWritten) {
      await this.hooks.beforeStamp?.()
      if (!shouldCommit()) throw closedError()
      try {
        await stampOutlineRevision({ markdownPath: finalMarkdownPath, outlinePath, contentPath }, { shouldCommit })
      } catch (error) {
        if (error?.code === 'RESOLVER_CLOSED' || !shouldCommit()) throw closedError()
        this.logger.warn(`dsh-paper: 目录头的输入身份没能写入 ${outlinePath}：${errorText(error)}`)
      }
    }
    const now = new Date().toISOString()
    let document = {
      ...options.portable?.metadata,
      ...inherited,
      // 目录元数据（arXiv/DOI 采集到的标题/作者/年份）：入库时收下来，
      // 供改名与引用导出使用。缺字段不挂，让「这条记录有哪些键」自己表达拿到了什么。
      ...cleanRenameMetadata(options.metadata),
      ...(options.metadata?.bibliography ? { bibliography: bibliographyOf(previous?.bibliography, options.metadata.bibliography) } : {}),
      id: pdf.hash,
      pdfName: pdf.name,
      pdfPath: pdf.path,
      pdfSize: pdf.size,
      pdfMtimeMs: pdf.mtimeMs,
      // 🔴 D128 之后 PDF 本体只在 runtime，原路径随即消失。用户工作区里那个文件夹是
      // "配套 .md / Source/ / Thought.md 该放哪"的唯一答案，不记就再也推不出来。
      //
      // 只收 runtime 之外的目录：没显式来源时 add() 退回 dirname(pdfPath)，而 retry 那条路
      // 上那已经是 runtime 副本 —— 把它记下来等于凭空造一个"用户目录"，比没有更糟。
      // 判据与旁挂共用 isWithin，两处规则必须是同一个。
      // 显式给了就覆盖继承的那个 —— 重新指一次文件夹等于重新绑定。
      ...(typeof options.sourceDir === 'string' && options.sourceDir !== ''
        && !isWithin(resolve(this.repository.root), resolve(options.sourceDir))
        ? { sourceDir: options.sourceDir }
        : {}),
      ...(typeof options.sourcePdfPath === 'string' && options.sourcePdfPath !== ''
        && !isWithin(resolve(this.repository.root), resolve(options.sourcePdfPath))
        ? { sourcePdfPath: options.sourcePdfPath } : {}),
      markdownPath: finalMarkdownPath,
      outlinePath,
      outlineTruncated: outline.truncated,
      readyAt: now,
      lastUsedAt: now,
      hidden: false,
    }
    for (const key of previous?.clearedMetadata ?? []) {
      if (['title', 'authors', 'year'].includes(key)) document[key] = key === 'authors' ? [] : ''
      else if (document.bibliography && Object.hasOwn(document.bibliography, key)) document.bibliography[key] = ''
    }
    for (const [key, source] of Object.entries(previous?.metadataSources ?? {})) {
      if (source?.provider !== 'manual') continue
      if (['title', 'authors', 'year'].includes(key) && Object.hasOwn(previous, key)) document[key] = previous[key]
      else if (previous.bibliography && Object.hasOwn(previous.bibliography, key)) {
        document.bibliography ??= {}
        document.bibliography[key] = previous.bibliography[key]
      }
    }
    document = portableDocument(document, pdf, { markdownPath: finalMarkdownPath, outlinePath, manifestPath, contentPath })
    await this.hooks.beforeStateRename?.()
    if (!shouldCommit()) throw closedError()
    const saved = await this.repository.saveDocument(document, { shouldCommit })
    // 只回收**这次发布那个任务**的 scratch（见 cleanScratch 的说明）；没有 jobId 的复用路径
    // 只做「空了自己收掉」，绝不整层删。
    await this.cleanScratch(pdf.hash, { outlines: true, jobId: options.jobId })
    const hydrated = hydrateDocument(saved)
    // 🔴 **入库不再往用户 PDF 目录写任何东西**（用户 2026-10-23 裁定）。
    // 从前这里会旁挂一份同名 Markdown + 它引用的 images/，本意是"脱离插件也能读"；
    // 代价是每次入库都在用户自己的项目目录里留下派生文件，而这些文件的唯一正本
    // 本来就躺在 `library/<documentId>/` 里。现在改为**手动**：文献库右键「存一份到论文文件夹」
    // 走 /mirror 路由，点一次才写一次。
    return hydrated
  }

  /**
   * 回收这次发布用过的 scratch。
   *
   * 🔴 **只删属于自己的那一层**：`documents/<hash>/<job>/` 是每个任务自己的工作目录，而同 hash
   * 的另一条通路（文献库解析 / 右栏独立解析）可能正在自己的 `<job>` 子目录里写 VLM 正文 ——
   * 按整层 `documents/<hash>` 删会把对方正在写的输出端掉（实测：同 PDF 双入口并行时，
   * 独立解析的 VLM 正文被删，恢复后不得不重跑，SDK 调用从 1 次变 2 次）。
   *
   * 所以规则是：给了 `jobId` 就只删那一个子目录；`documents/<hash>` 与 `outlines/<hash>`
   * 这两层只在**自己已经空了**的时候才 `rmdir`（非空会失败，也就不删）。共同并发池不等于
   * 可以删掉同 hash 别人的工作目录。
   *
   * @param {string} documentId 论文哈希。
   * @param {{outlines?: boolean, jobId?: string}} [options]
   */
  async cleanScratch(documentId, { outlines = false, jobId } = {}) {
    if (typeof jobId === 'string' && jobId !== '') await this.removeJobScratch(documentId, jobId)
    const targets = [join(this.repository.root, 'documents', documentId)]
    if (outlines) targets.push(join(this.repository.root, 'outlines', documentId))
    for (const target of targets) {
      try { await rmdir(target) } catch {}
    }
  }

  /**
   * One job's own scratch directory under `documents/<hash>/<job>/`.
   *
   * Both id parts come from `state.json`, which a user may have edited, so an unexpected
   * shape yields `undefined` instead of a path — no removal, no traversal.
   */
  jobScratchDir(documentId, jobId) {
    if (!/^[a-f0-9]{64}$/.test(String(documentId ?? ''))) return undefined
    if (!/^job-[A-Za-z0-9._-]{1,80}$/.test(String(jobId ?? ''))) return undefined
    return join(this.repository.root, 'documents', documentId, jobId)
  }

  /**
   * Drop the scratch of one failed or abandoned job.
   *
   * Only `publishDocument`'s success path used to clean, so every task that failed (or was
   * superseded by a retry) left its parse output on disk forever, under the plugin's
   * runtime directory.
   */
  async removeJobScratch(documentId, jobId) {
    if (this.jobScratchDir(documentId, jobId) === undefined) return false
    return this.removeScratchEntry(documentId, jobId)
  }

  /** CR-16 安全目录删除：严格 64hex 父目录 + job- 或小写 UUID 子目录名 + resolve/relative 越界复核。 */
  async removeScratchEntry(hashDir, entryDir) {
    if (typeof hashDir !== 'string' || !/^[a-f0-9]{64}$/.test(hashDir)) return false
    if (typeof entryDir !== 'string' || (!JOB_ENTRY_RE.test(entryDir) && !EXPORT_ENTRY_RE.test(entryDir))) return false
    const base = resolve(scratchRoot(this.repository.root))
    const target = resolve(base, hashDir, entryDir)
    const rel = relative(base, target)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false
    try {
      await rm(target, { recursive: true, force: true })
      return true
    } catch (error) {
      this.logger.warn(`dsh-paper job scratch cleanup: ${errorText(error)}`)
      return false
    }
  }

  /**
   * Reclaim scratch directories no job record backs anymore, and return how many went.
   *
   * `compact()` trims terminal jobs to the most recent `MAX_TERMINAL_JOBS`, so a failed
   * task older than that window loses the only record that named its scratch directory —
   * nothing else could ever find it again. The job records still in state protect their
   * directories, including the ones in flight (their record is written before parsing).
   */
  async pruneOrphanScratch({ extraKeepDirs = new Set() } = {}) {
    const state = await this.repository.snapshot()
    const keep = new Set(extraKeepDirs instanceof Set ? extraKeepDirs : [])
    for (const job of Object.values(state.jobs ?? {})) {
      if (typeof job?.id === 'string' && JOB_ENTRY_RE.test(job.id) && typeof job?.documentId === 'string' && /^[a-f0-9]{64}$/.test(job.documentId)) {
        keep.add(job.documentId + '/' + job.id)
      }
    }
    let removed = 0
    let hashes
    try {
      hashes = await readdir(join(this.repository.root, 'documents'), { withFileTypes: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') this.logger.warn(`dsh-paper scratch prune: ${errorText(error)}`)
      return 0
    }
    for (const hash of hashes) {
      if (!hash.isDirectory() || !/^[a-f0-9]{64}$/.test(hash.name)) continue
      for (const entry of await readdir(join(this.repository.root, 'documents', hash.name), { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory()) continue
        if (!JOB_ENTRY_RE.test(entry.name) && !EXPORT_ENTRY_RE.test(entry.name)) continue
        if (keep.has(hash.name + '/' + entry.name)) continue
        if (await this.removeScratchEntry(hash.name, entry.name)) removed += 1
      }
    }
    return removed
  }

  /**
   * 记录一条已就绪任务。`deferCompaction` 给批量路径用：整目录扫描时逐篇 compact 会把整份
   * state.json 重写 N 遍（并逐篇抢跨进程状态锁），改由调用方在批末统一整理一次。
   */
  async readyResult(pdf, document, sessionId, { deferCompaction = false } = {}) {
    const job = {
      id: `job-${randomUUID()}`,
      documentId: pdf.hash,
      pdfPath: pdf.path,
      status: 'ready',
      sessionId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    await this.repository.update(state => { state.jobs[job.id] = job })
    if (!deferCompaction) await this.repository.compact()
    return { job, document }
  }

  async add(pdfPath, sessionId, { deferCompaction = false, metadata, sourceDir: inheritedSourceDir, sourcePdfPath: inheritedSourcePdfPath } = {}) {
    // 🔴 **复制之前**取源目录：入库那一刻 PDF 就被复制进 runtime，此后记录里只剩副本路径，
    // 谁也不记得用户当初把原件放在哪。旁挂导出（mirror-export）需要的正是这个目录，
    // 而它只在"本次添加"这条链路上有意义 —— reparse 不传，所以重解析不写回（用户裁定）。
    //
    // 重试（{@link PaperResolver#retry}）**显式把它继承下来**：那条路的 pdfPath 已经是 runtime
    // 副本，现算 dirname 只会得到一个"在 runtime 之内"的目录，被旁挂规则挡掉。
    const sourceDir = typeof inheritedSourceDir === 'string' && inheritedSourceDir !== ''
      ? inheritedSourceDir
      : dirname(resolve(pdfPath))
    const sourcePdfPath = isWithin(resolve(this.repository.root), resolve(pdfPath)) ? inheritedSourcePdfPath : resolve(pdfPath)
    const batch = { deferCompaction, metadata, sourceDir, sourcePdfPath }
    // D128：入库那一刻把 PDF 复制进 runtime，之后解析/重解析/页面图/导出一律用副本 ——
    // 原文件被移走、改名、删除都不再影响这一篇。同哈希幂等，不重复拷贝（Q2-A）。
    const inspected = await inspectPdf(pdfPath)
    const state = await this.repository.snapshot()
    // 复用链只剩一步本地探测（D127）：runtime 里的文档记录。PDF 旁的 analysis/ 不再识别
    // （旧位置不管 —— 不读、不迁、不删），都没命中才排队解析。
    const existing = state.documents[inspected.hash] ?? await this.repository.archivedDocument(inspected.hash)
    // 🔴 **主名跟着记录走，不跟着源文件名走**（D178）。一篇论文 9 个资产共用一个主名，
    // 而记录里的 pdfName 是入库那一刻冻结的（reparse 也照抄它）。这里若用磁盘上的原名，
    // 重复添加/重新扫描时一旦两者不同，就会把 PDF、Markdown、manifest 落到**另一套主名**下 ——
    // 记录指向的那套于是缺块列表/译文/划线，症状是"这篇论文没有块列表，无法按块翻译"。
    // 用户的 PDF 目录本身一个字节都不动，这里只是决定 runtime 副本叫什么。
    const pdf = await storePdfCopy(this.repository.root, existing === undefined
      ? inspected
      : { ...inspected, name: existing.pdfName ?? inspected.name })
    const resolvedExisting = hydrateDocument(existing)
    if (resolvedExisting && await hasMarkdownBundle(resolvedExisting.markdownPath)) {
      // D178：复用之前先把"另一套主名"下的资产搬回来。这一篇的资产可能在更早一次
      // 跟着源文件名走的入库里劈开了（块列表/译文/划线落在另一个主名下），不搬回来的话
      // publishDocument 找不到块列表，记录里就永远没有 contentPath —— 症状正是
      // 「这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译」。
      // 只搬文件、不碰记录：紧接着的 publishDocument 会用这份记录重写 artifact。
      await this.repairStem(resolvedExisting)
      if (resolvedExisting && await hasMarkdownBundle(resolvedExisting.markdownPath)) {
        const document = await this.publishDocument(pdf, resolvedExisting.markdownPath, { metadata, sourceDir, sourcePdfPath })
        return this.readyResult(pdf, document, sessionId, batch)
      }
    }
    const { job, document: concurrentDocument, created } = await this.createQueuedJob(pdf, sessionId, metadata, sourceDir, sourcePdfPath)
    if (concurrentDocument) {
      const document = await this.publishDocument(pdf, concurrentDocument.markdownPath, { metadata, sourceDir, sourcePdfPath })
      return this.readyResult(pdf, document, sessionId, batch)
    }
    if (created) this.enqueue(job.id)
    return { job }
  }

  // 旁挂的调用方只剩文献库的手动动作（index.js 的 /mirror 路由）：入库不再写用户目录。
  async createQueuedJob(pdf, sessionId, metadata, sourceDir, sourcePdfPath) {
    const catalog = cleanRenameMetadata(metadata)
    const bibliography = bibliographyOf(metadata?.bibliography, metadata)
    if (Object.values(bibliography).some(Boolean)) catalog.bibliography = bibliography
    return this.repository.update(async state => {
      if (state.purgeTombstones?.[pdf.hash]) throw Object.assign(new Error('论文正在永久删除，请稍后再试'), { code: 'PURGED' })
      const document = hydrateDocument(state.documents[pdf.hash])
      if (document && await hasMarkdownBundle(document.markdownPath)) return { document, created: false }
      // 🔴 只认**解析**任务：解析与翻译共用 state.jobs，按 documentId 一抓就会抓到同篇的翻译任务，
      // 于是 add() 以为「已经有解析在跑」、直接把它当解析任务返回 —— 用户拿到一条翻译任务的回执，
      // 而解析队列里 pending=0，什么都没有真的开始（实测）。
      const active = Object.values(state.jobs).find(job =>
        job.documentId === pdf.hash && ['queued', 'running'].includes(job.status) && jobKindOf(job) === 'parse')
      if (active) return { job: active, created: false }
      const now = new Date().toISOString()
      const job = {
        id: `job-${randomUUID()}`,
        documentId: pdf.hash,
        pdfPath: pdf.path,
        pdfName: pdf.name,
        sessionId,
        status: 'queued',
        error: '',
        createdAt: now,
        updatedAt: now,
        // 🔴 元数据**必须挂在任务记录上**：发布发生在 worker 里（job 是那时唯一还在的东西），
        // add() 的局部变量到那时早就没了。空对象不挂，免得给每条任务记录平白加个空键。
        ...(Object.keys(catalog).length > 0 ? { metadata: catalog } : {}),
        // 同上：源目录也只有 add() 知道，发布时要用它决定"旁挂到哪"。空串不挂。
        ...(typeof sourceDir === 'string' && sourceDir !== '' ? { sourceDir } : {}),
        ...(typeof sourcePdfPath === 'string' && sourcePdfPath !== '' ? { sourcePdfPath } : {}),
      }
      state.jobs[job.id] = job
      return { job, created: true }
    })
  }

  async createJob(pdf, sessionId, status, error, { deferCompaction = false } = {}) {
    const now = new Date().toISOString()
    const job = {
      id: `job-${randomUUID()}`,
      documentId: pdf.hash,
      pdfPath: pdf.path,
      pdfName: pdf.name,
      sessionId,
      status,
      error,
      createdAt: now,
      updatedAt: now,
    }
    await this.repository.update(state => { state.jobs[job.id] = job })
    if (!deferCompaction) await this.repository.compact()
    return job
  }

  async reparse(documentId, sessionId) {
    const snapshot = await this.repository.snapshot()
    if (snapshot.purgeTombstones?.[documentId]) throw Object.assign(new Error('论文正在永久删除，请稍后再试'), { code: 'PURGED' })
    const document = hydrateDocument(snapshot.documents[documentId] ?? await this.repository.archivedDocument(documentId))
    if (!document) throw new Error('论文不存在')
    // D128：重解析读 runtime 里那份副本。入库时复制过的话它已经在位；**D127 之前的旧记录**
    // （pdfPath 还指用户论文目录、artifact 相对那个目录）没有副本，这里补一次入库拷贝 ——
    // 少了这一步，发布阶段算 artifact 相对路径会以用户目录为基准，落在 runtime 的目标被判越界
    // （「Markdown 不在论文目录内」），白跑一次 MinerU 才失败。补拷之后旧记录顺带迁到 runtime 布局。
    // 主名用记录里冻结的原始文件名，副本文件名与它同源，这里显式取用免得多绕一层。
    const inspected = await inspectPdf(document.pdfPath)
    if (inspected.hash !== documentId) throw new Error('PDF 内容已变化，请作为新论文添加')
    const pdf = await storePdfCopy(this.repository.root, { ...inspected, name: document.pdfName })
    const result = await this.repository.update(state => {
      if (state.purgeTombstones?.[documentId]) throw Object.assign(new Error('论文正在永久删除，请稍后再试'), { code: 'PURGED' })
      // 同上：同篇的翻译任务不算「解析已经在跑」。
      const active = Object.values(state.jobs).find(job =>
        job.documentId === documentId && ['queued', 'running'].includes(job.status) && jobKindOf(job) === 'parse')
      if (active) return { job: active, created: false }
      const now = new Date().toISOString()
      const job = {
        id: `job-${randomUUID()}`,
        documentId,
        pdfPath: pdf.path,
        pdfName: pdf.name,
        sessionId,
        status: 'queued',
        error: '',
        createdAt: now,
        updatedAt: now,
        // 🔴 **操作意图**必须留在任务记录上：重试那条路以前一律走 add()，而 add() 一看到
        // 旧 Markdown 可读就按「已就绪」复用 —— 用户要求重做一次失败的重解析，拿到的却是
        // 旧结果 + 一条成功回执。记录意图，重试才按原样再来一遍。
        intent: 'reparse',
      }
      state.jobs[job.id] = job
      return { job, created: true }
    })
    if (result.created) this.enqueue(result.job.id)
    return { job: result.job }
  }

  enqueue(jobId) {
    // 已经停止：不再接新任务。记录还留在 state 里（queued），下次启动的恢复链会接着跑。
    if (this.stopping) return
    this.pending.push(jobId)
    this.drain()
  }

  /**
   * 从队列里取出任务填满并发位。任务按入队顺序(FIFO)启动,单个任务失败不拖累其他任务。
   * 提交额度不在这里取:额度是"每次远端提交"的资源,由 {@link PaperResolver#process} 在调用
   * 远端之前逐个获取,否则一个任务算两次提交(VLM + pipeline)时会把限流算漏。
   */
  drain() {
    if (this.stopping || this.draining) return
    this.draining = true
    try {
      while (this.pending.length > 0 && this.active < this.maxConcurrent) {
        const jobId = this.pending.shift()
        this.active += 1
        this.process(jobId).catch(error => {
          this.logger.error(`dsh-paper queue: ${error?.stack ?? error}`)
        }).finally(() => {
          this.active -= 1
          // 独立解析与解析任务抢同一个并发位：先喂**已经等了更久的**那个队列。少了这一拍，
          // 只要任务队列一直有货，右栏「解析」Tab 那批就永远排不上。
          this.pumpSlots()
          this.drain()
          this.settleIdle()
        })
      }
    } finally {
      this.draining = false
      this.settleIdle()
    }
  }

  settleIdle() {
    if (this.draining || this.active > 0 || this.pending.length > 0 || this.slotWaiters.length > 0) return
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  /**
   * 取一个**解析并发位**并在它之下跑 `task`；独立解析（右栏「解析」Tab）用它。
   *
   * 🔴 与解析任务共用同一本账（`active` / `maxConcurrent`），不是另开一份计数：用户裁定
   * 「解析并发本身要和文献库的解析共用」。所以两处同时在飞的篇数之和永远不超过上限。
   * 额度（{@link SubmissionLimiter}）同理由调用方走 `this.limiter.acquire()` —— 那是
   * "打给 MinerU 的提交频次"，与并发位是两种资源，都要共用。
   *
   * 等待顺序是 FIFO：先到的先拿位，不插队。
   *
   * @template T
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  async runSlot(task, options = {}) {
    const signal = options.signal ?? null
    const abortError = reason => {
      const err = new Error('并发槽位等待已取消')
      err.name = 'AbortError'
      err.code = 'ABORT_ERR'
      if (reason !== undefined) err.cause = reason
      return err
    }
    if (signal?.aborted) throw abortError(signal.reason)
    const releaseSlot = () => {
      this.active -= 1
      this.pumpSlots()
      this.drain()
      this.settleIdle()
    }
    const runGranted = async () => {
      try { return await task() }
      finally { releaseSlot() }
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1
      return runGranted()
    }
    const entry = { granted: false, cancelled: false, cleaned: false, resolve: null, reject: null, signal, onAbort: null, cleanup: null }
    entry.cleanup = () => {
      if (entry.cleaned) return
      entry.cleaned = true
      if (entry.signal) entry.signal.removeEventListener('abort', entry.onAbort)
    }
    entry.onAbort = () => {
      if (entry.granted || entry.cancelled) return
      entry.cancelled = true
      const idx = this.slotWaiters.indexOf(entry)
      if (idx >= 0) this.slotWaiters.splice(idx, 1)
      entry.cleanup()
      entry.reject(abortError(entry.signal?.reason))
      this.settleIdle()
    }
    try {
      await new Promise((resolve, reject) => {
        entry.resolve = resolve
        entry.reject = reject
        this.slotWaiters.push(entry)
        if (entry.signal) {
          entry.signal.addEventListener('abort', entry.onAbort, { once: true })
          if (entry.signal.aborted) entry.onAbort()
        }
      })
      return await runGranted()
    } catch (error) {
      if (!entry.granted) entry.cleanup()
      throw error
    }
  }

  /**
   * 把等待中的独立解析放行到并发位满为止。与 {@link PaperResolver#drain} 同形：
   * 先置 granted 并摘监听、再加 active、最后唤醒等待者。
   */
  pumpSlots() {
    while (this.slotWaiters.length > 0 && this.active < this.maxConcurrent) {
      const entry = this.slotWaiters.shift()
      entry.granted = true
      entry.cleanup()
      this.active += 1
      entry.resolve()
    }
  }

  async process(jobId) {
    if (this.closed || this.stopping) return
    const claimToken = randomUUID()
    let job
    let claimed = false
    await this.repository.update(state => {
      if (this.closed || this.stopping) return
      job = state.jobs[jobId]
      if (!job || job.status !== 'queued') return
      job.status = 'running'
      job.claimToken = claimToken
      job.error = ''
      job.updatedAt = new Date().toISOString()
      claimed = true
    })
    if (!claimed || this.closed || this.stopping) return
    const controller = new AbortController()
    this.jobAbortControllers.set(jobId, controller)
    try {
      await this.processClaimed(jobId, job, claimToken, controller)
    } finally {
      this.jobAbortControllers.delete(jobId)
    }
  }

  async processClaimed(jobId, job, claimToken, controller) {
    if (!job) return
    const signal = controller.signal
    // An attempt's outcome travels with the next state write instead of taking one of its
    // own. A single task used to rewrite the whole `state.json` four times (running flip,
    // attempt record, attempt outcome, terminal state), and on a batch import that is the
    // dominant per-task cost. The attempt record itself is still written before the remote
    // call, so "took a submission slot but never submitted" keeps its crash semantics.
    let settledAttempt
    const settlePrevious = active => {
      if (settledAttempt === undefined) return
      const previous = active.attempts?.at(-1)
      if (previous) Object.assign(previous, settledAttempt)
      settledAttempt = undefined
    }
    try {
      const state = await this.repository.snapshot()
      // 解析只有一条路:插件自存 Key 驱动的本地 SDK 桥接。Key 没录入时**不静默**、也不去
      // 起一个注定失败的 uvx —— 直接失败并指向录入位置,任务记录里留得下这条原因。
      const sdkConfig = this.sdkConfig()
      if (sdkConfig === null) {
        throw new Error('MinerU 未配置：请在「插件 → dsh-paper」详情页录入 MinerU API Key')
      }
      let markdownPath
      let contentList
      const requireContentList = await isReadable(analysisPathsOf(this.repository.root, { hash: job.documentId, name: job.pdfName }).content)
      const failures = []
      // vlm 优先、pipeline 兜底（顺序不动）。D134 实测过：两种模型的云端结果 ZIP **都带块列表**
      // （`<任务UUID>_content_list.json`），所以顺序与能不能翻译无关；vlm 的 Markdown 更好看，留它在前。
      const MODELS = ['vlm', 'pipeline']
      for (const model of MODELS) {
        const outputDir = scratchJobDir(this.repository.root, job.documentId, job.id, model)
        await mkdir(outputDir, { recursive: true })
        // 提交额度先取后记账:等待额度期间还没有提交给远端,此时宿主退出,该任务没有 attempt
        // 记录,下次启动会按"从未开始"重新排队(见 recoverInterruptedJobs),不会重复计费。
        await this.limiter.acquire(signal)
      if (this.closed || signal.aborted) throw closedError()
        await this.repository.update(current => {
          const active = current.jobs[jobId]
          if (!active) return
          settlePrevious(active)
          active.model = model
          // 文案不带模型名（顺序会变）：说清"上一个失败了，正在换这个"即可。
          active.error = failures.length > 0 ? `解析失败，正在改试 ${model}：${failures[0]}`.slice(0, 500) : ''
          active.attempts ??= []
          active.attempts.push({ model, status: 'running', startedAt: new Date().toISOString() })
          active.updatedAt = new Date().toISOString()
        }, [], { shouldCommit: () => !this.closed })
        if (this.closed || signal.aborted) throw closedError()
        try {
          contentList = undefined
          const parse = this.sdkParse ?? parseWithConfiguredMineruSdk
          if (this.closed || signal.aborted) throw closedError()
          const result = await parse({
            pdfPath: job.pdfPath,
            outputDir,
            model,
            timeoutMs: state.settings.parseTimeoutMs,
            language: state.settings.parseLanguage,
            ocr: state.settings.parseOcr,
            signal,
          }, { config: sdkConfig })
          markdownPath = await materializeMineruResult(result, outputDir, {
            logger: this.logger,
            fetch: this.fetch,
            onContentList: list => { contentList = list },
            requireContentList,
          })
          settledAttempt = { status: 'ready', finishedAt: new Date().toISOString() }
          break
        } catch (error) {
          if (this.closed || signal.aborted || error?.code === 'RESOLVER_CLOSED') throw closedError()
          const text = String(error?.message ?? error)
          const message = (error?.code !== undefined && !text.includes(String(error.code)) ? `${text}（错误码 ${error.code}）` : text).slice(0, 500)
          failures.push(message)
          // 真限流时别让兜底的那一枪紧跟着撞上同一堵墙：先全局冷却，后面的提交（含别的任务）
          // 在 acquire() 里等冷却走完。冷却后本任务继续试下一个模型，无需人工重试。
          if (isRateLimitError(error)) {
            this.limiter.penalize()
            this.logger.warn(`dsh-paper: MinerU 限流（429），全部提交冷却 ${RATE_LIMIT_COOLDOWN_MS / 1000}s：${message.slice(0, 200)}`)
          }
          settledAttempt = { status: 'failed', error: message, finishedAt: new Date().toISOString() }
        }
      }
      if (!markdownPath) {
        // 逐条报出**试过哪几个模型、各自报什么错**，顺序变了也不会说反。
        const detail = MODELS.map((model, index) => `${model} 失败：${failures[index] ?? '未知错误'}`).join('；')
        throw new Error(detail)
      }
      // 解析成功但**没有块列表**：翻译会一直失败（「这篇论文没有块列表」）。留一行日志，

      const pdf = await inspectPdf(job.pdfPath)
      // sourceDir 随任务记录一起带下来（round-trip 里 `job.pdfPath` 已经是 runtime 副本，
      // 不顺着记录带下来，这篇就会永远失去「当初在用户工作区哪个文件夹」这条线索）。
      // 🔴 记下来 ≠ 写盘：publishDocument 只把这个值写进记录字段，一个字节都不写用户目录 ——
      // 往源文件夹放副本的只有文献库右键「存一份到论文文件夹」（/mirror）那一动作。
      // 🔴 收尾期间被关闭了：结果不写回（发布 = 往共享 state 写正文与记录，正是要挡的那一步）。
      if (this.closed || signal.aborted) throw closedError()
      // arXiv 源码优先（默认关）：只在开关打开且本次拿到了块列表时尝试。
      // 任何一环不成立，applyTexSource 返回 null，这里就还是原来那一份 contentList。
      let finalContentList = contentList
      let texReport = null
      if (state.settings.texSourceEnabled === true && Array.isArray(contentList) && contentList.length > 0) {
        const enhanced = await this.applyTexSource({ job, contentList, pdf, signal: controller.signal })
        if (enhanced !== null) {
          finalContentList = enhanced.list
          texReport = enhanced.report
        }
      }
      if (this.closed || signal.aborted) throw closedError()
      const document = await this.publishDocument(pdf, markdownPath, { contentList: finalContentList, freshParse: true, metadata: job.metadata, sourceDir: job.sourceDir, sourcePdfPath: job.sourcePdfPath, jobId: job.id, claimToken })
      // 旁挂源码分析：不进 content.json，只在同目录留一份「这次为什么用/没用源码」。
      // 写失败不影响解析结果 —— 它只是给人看的凭据。
      if (!this.closed && texReport !== null) {
        try {
          await this.hooks.beforeTexReport?.()
          if (this.closed || signal.aborted) throw closedError()
          const analysis = analysisPathsOf(this.repository.root, pdf)
          const reportPath = analysis.markdown.replace(/\.md$/, '.tex-analysis.json')
          await writeFileAtomicGuarded(reportPath, JSON.stringify({ analyzedAt: new Date().toISOString(), ...texReport }, null, 2), { shouldCommit: () => !this.closed })
        } catch (error) {
          if (error?.code === 'RESOLVER_CLOSED' || this.closed) throw closedError()
          this.logger.warn('dsh-paper tex: 写入源码分析旁挂失败：' + errorText(error))
        }
      }
      // D67：发布成功即触发自动翻译。fire-and-forget —— 上面构造里说过为什么不能在这里等。
      // 回调抛错只记一行：解析已经成功落地，翻译起不来不该把这篇论文报成解析失败。
      // D156：解析完成后按元数据改名。
      // 🔴 排在 onPublished **之外**：改名与自动翻译是两件独立的事，而自动翻译默认是关的
      // （config.autoTranslateOnParse 才开）。塞进 onPublished 会让"没开自动翻译"顺带把改名也关掉。
      // 回调抛错只记一行：解析已经成功落地，改名失败不该把这篇论文报成解析失败。
      if (!this.closed && this.onRenamed !== null) {
        try {
          await this.onRenamed({ document, pdf, sessionId: job.sessionId, job, metadata: job.metadata, signal })
        } catch (error) {
          this.logger.warn(`dsh-paper rename: ${errorText(error)}`)
        }
      }
      if (!this.closed && this.onPublished !== null) {
        try {
          await this.onPublished({ document, pdf, sessionId: job.sessionId, job })
        } catch (error) {
          this.logger.warn(`dsh-paper auto-translate: ${errorText(error)}`)
        }
      }
      if (this.closed || signal.aborted) throw closedError()
      await this.repository.update(current => {
        const active = current.jobs[jobId]
        if (!active || active.status !== 'running' || active.claimToken !== claimToken) return
        settlePrevious(active)
        // 成功就清掉 job.error:VLM 失败后 pipeline 成功的任务不该把失败文案留在
        // ready 记录上(逐次尝试的失败原因仍保留在 attempts 里)。
        Object.assign(active, { status: 'ready', documentId: document.id, error: '', updatedAt: new Date().toISOString() })
      }, [], { shouldCommit: () => !this.closed })
      if (!this.closed) await this.repository.compact()
    } catch (error) {
      // CR-05 JOB_GONE：墓碑拦截或任务已被替代——只清本任务 scratch，不写 failed、不更新 state。
      if (error?.code === 'JOB_GONE') {
        await this.removeJobScratch(job.documentId, job.id).catch(() => {})
        return
      }
      if (error?.restoreErrors?.length) {
        this.logger.error?.(`dsh-paper stop: 任务 ${jobId} 快照恢复存在未完成项（备份已保留）：` + error.restoreErrors.map(r => `${r.path}: ${errorText(r.error)}`).join('；'))
      }
      // 关闭之后连失败状态也不再写：那条记录留给下次启动的恢复链去判中断/重试。
      if (this.closed || error?.code === 'RESOLVER_CLOSED' || signal.aborted) {
        this.logger.warn(`dsh-paper stop: 任务 ${jobId} 在关闭后收尾，结果未写入（${errorText(error)}）`)
        return
      }
      await this.repository.update(state => {
        const current = state.jobs[jobId]
        if (!current) return
        settlePrevious(current)
        current.status = 'failed'
        current.error = String(error?.message ?? error).slice(0, 500)
        current.updatedAt = new Date().toISOString()
      })
      // The success path is not the only one that needs cleaning: a task that ends failed
      // — or that nobody ever retries — used to leave its parse output under
      // `documents/<hash>/<job>/` forever.
      await this.removeJobScratch(job.documentId, job.id)
      await this.repository.compact()
    }
  }

  async retry(jobId) {
    const state = await this.repository.snapshot()
    const job = state.jobs[jobId]
    // A job id the sidebar still shows may already have been trimmed out of the terminal
    // window by `compact()`; that is a 404 for the caller, not an unexpected 500 with a
    // stack in the host log (index.js only logs stacks for 5xx).
    if (!job) {
      const error = new Error('任务不存在或已超出任务记录保留窗口')
      error.status = 404
      throw error
    }
    if (!RETRYABLE_JOB_STATUSES.includes(job.status)) {
      const error = new Error('该任务当前不能重试')
      error.status = 409
      throw error
    }
    // 重试 = 当作从未解析过：清掉本任务自己的旧临时输出，重新走完整的 VLM → pipeline，
    // 不读取旧临时目录里的残留结果（只删本任务子目录，不影响同哈希其他进行中任务）。
    await this.removeJobScratch(job.documentId, job.id)
    // 🔴 **把源目录一起带下去**：job.sourceDir 记的是用户当初选的那个目录，而 job.pdfPath 早已
    // 是 runtime 副本 —— 照 `add(job.pdfPath)` 那样现算 dirname 只会得到 runtime 内部的路径，
    // 被 `isWithin` 判据挡掉，于是重试成功后这篇**永远失去源目录**（「存一份到论文文件夹」
    // 与源目录绑定都靠它）。老记录没有这个字段时留空，行为与加它之前逐字一致。
    const sourceDir = typeof job.sourceDir === 'string' && job.sourceDir !== '' ? job.sourceDir : undefined
    // 🔴 **按原意图重试**：这是一次强制重解析（reparse）留下的失败任务时，重试必须真的再解析
    // 一遍。走 add() 的话，只要旧正文还读得出来就会被判成「已就绪」直接复用 —— 用户点重试，
    // 拿到的是旧结果和一条成功回执（实测：SDK 调用数仍为 2，替代任务却立即 ready）。
    // 老记录没有 intent，一律按原来的 add() 走，行为与加这个字段之前逐字一致。
    const result = job.intent === 'reparse'
      ? await this.reparse(job.documentId, job.sessionId)
      : await this.add(job.pdfPath, job.sessionId, {
        ...(sourceDir === undefined ? {} : { sourceDir }),
        sourcePdfPath: job.sourcePdfPath,
        // 🔴 首次解析失败时，job.metadata 是**唯一**采集到的那份书目事实（题名/作者/年份/DOI）：
        // 不继承它，重试成功后这篇只能退回文件名或正文猜测。只在库里**还没有这条记录**时继承 ——
        // 记录已经在（可能是人工改过的）就以记录 / manifest 为准，别让旧任务的事实盖掉人工值。
        ...(job.metadata !== undefined && job.metadata !== null
          && state.documents[job.documentId] === undefined
          && await this.repository.archivedDocument(job.documentId) === undefined
          ? { metadata: job.metadata }
          : {}),
      })
    await this.repository.update(current => {
      const retried = current.jobs[jobId]
      if (!retried || result.job.id === jobId) return
      retried.status = 'retried'
      retried.replacementJobId = result.job.id
      retried.updatedAt = new Date().toISOString()
    })
    await this.repository.compact()
    return result
  }
}
