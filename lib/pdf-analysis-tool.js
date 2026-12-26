/**
 * Paper_analysis 工具：把用户给出的论文来源变成「直接可读的结果」或「可追踪的解析任务」。
 *
 * 不 import 任何同目录协作者（source-resolver / tasks / job-facade）与宿主的 defineTool：它们全部经 deps 注入。
 * 并行的另一条分支同时在写这些文件，加载期 import 会把「对方还没写完」变成「本工具加载失败」。宿主
 * register() 消费的就是返回的对象字面量。
 */

import { basename, dirname, resolve } from 'node:path'
import { toolContract } from './tool-contract.js'

/** 轮询上限：一篇永远排不上队的论文不能让后台任务一直挂着等下去。 */
export const MAX_POLL_ROUNDS = 600

/** 轮询间隔默认值；测试用 deps.pollMs 压到 1–5ms，免得一条用例跑十分钟。 */
export const DEFAULT_POLL_MS = 1000

/** wait_ms 的上限。再长就该交给 job_output，而不是让一次工具调用占住整轮。 */
export const MAX_WAIT_MS = 120 * 1000

/** 工具自身的超时预算：比 MAX_WAIT_MS 宽 30 秒，留给排队、快照与返回序列化。 */
export const TOOL_TIMEOUT_MS = MAX_WAIT_MS + 30 * 1000

/** 终态集合与 storage.js 的 TERMINAL_JOB_STATUSES 对齐：只有这四种算「这篇有结论了」。 */
const TERMINAL_JOB_STATUSES = new Set(['ready', 'failed', 'interrupted', 'retried'])

/** 文档 id 是 PDF 内容的 sha256 十六进制串。用来挡住把任意字符串当 id 传给 repository 的调用。 */
const DOCUMENT_ID_PATTERN = /^[0-9a-f]{64}$/i

/** 大纲预算兜底值：与 storage.js 的 DEFAULT_SETTINGS.outlineBudgetBytes 同值，只处理「调用方没传」。
 *  真实部署应由外部把配置值经 deps.outlineBudgetBytes 传进来，别让这里成为第二处默认值来源。 */
const FALLBACK_OUTLINE_BUDGET_BYTES = 32 * 1024

const TOOL_DESCRIPTION = [
  '把论文解析成 Markdown 全文与章节树。source 每行一个，可一次传多篇：本地 PDF 绝对路径、',
  '装 PDF 的文件夹、http(s) 直链、arXiv 编号（1706.03762）、DOI。',
  'library 默认 true，解析结果入库并长期可取；library=false 走独立解析，不写文献库、',
  '只把 Markdown 放到 PDF 旁边（只接受本地 PDF 路径）。',
  '有结果时给出每篇的篇名、documentId 与章节树（outlineText），用 Paper_read 继续读正文；还没解析过就先回 jobId。',
  '第一次解析要跑远端流水线（分钟级）：想一次拿到结果就把 wait_ms 设大（上限 120000），',
  '等不到再用 job_output 继续等。解析结果已存在的论文直接同步返回。',
  '在 run_code 中调用时，外层预算也须覆盖等待时间。调用中断不撤销已入队解析；按中断回执的 jobId 查询，避免重复提交。',
].join('\n')

const SOURCE_DESCRIPTION = [
  '论文来源，一行一个（可混用）：本地 PDF 绝对路径（C:\\papers\\a.pdf）、装 PDF 的文件夹（D:\\papers）、',
  'http(s) 直链（https://arxiv.org/pdf/1706.03762）、arXiv 编号（1706.03762）、DOI（10.1038/s41586-023-06600-9）。',
  '已入库论文可传完整的 64 位 documentId（大小写均可）；路径和编号可带成对引号。',
  'library=false 时只接受本地 PDF 绝对路径。',
].join('\n')

/** schema 里声明的顶层字段与 papers 元素字段；测试照它逐字段核对 execute 的返回值。
 *  这是**裸 JSON Schema**：宿主 register() 直接把它交给 assertSupportedJsonSchema，必填只能写成对象级
 *  字符串数组。defineTool 那套「逐属性 required: true」的参数 DSL 在这里会被拒
 *  （required is not supported on type "boolean"），整个插件随之加载失败。 */
export const ANALYSIS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: '是否至少有一篇论文进入了处理流程或拿到了结果。' },
    mode: { type: 'string', enum: ['result', 'queued'], description: 'result 表示结果已给出；queued 表示在后台解析。' },
    notice: { type: 'string', description: '一句话说明这次调用发生了什么。' },
    taskId: { type: 'string', description: '后台解析任务的编号。' },
    jobId: { type: 'string', description: '宿主后台任务的编号，用 job_output 查询。' },
    jobUnavailableReason: { type: 'string', description: '没有 jobId 的原因；进度需要自行重试查询。' },
    papers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pdfName: { type: 'string' },
          pdfPath: { type: 'string' },
          sourceType: { type: 'string' },
          status: { type: 'string', enum: ['ready', 'queued', 'running', 'failed'] },
          documentId: { type: 'string' },
          markdownPath: { type: 'string' },
          sourceDir: { type: 'string' },
          outlineText: { type: 'string' },
          title: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['pdfName', 'pdfPath', 'sourceType', 'status'],
      },
    },
    failures: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'mode', 'notice', 'papers'],
}

function readText(value) {
  return typeof value === 'string' ? value : ''
}

/** 失败项既可能是 Error、给人看的字符串，也可能是 source-resolver 的 { input, error }。
 *  一律折成非空的一句话：对普通对象直接 String() 只会得到 [object Object]。 */
function messageOf(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = readText(error)
  if (text !== '') return text
  if (error !== null && typeof error === 'object') {
    for (const field of ['error', 'message', 'input']) {
      const value = error[field]
      if (value instanceof Error && value.message !== '') return value.message
      const nested = readText(value)
      if (nested !== '') return nested
    }
  } else if (error !== undefined && error !== null) {
    const rendered = String(error)
    if (rendered !== '') return rendered
  }
  return '未知错误'
}

/** 丢掉值为 undefined 的键：宿主按 additionalProperties: false 校验输出，写明 undefined 的键同样是多余字段。 */
function definedFields(source) {
  const result = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

/** 把 state.jobs 里的原始状态折成 schema 允许的四种之一。 */
function normalizeStatus(raw) {
  if (raw === 'ready' || raw === 'running' || raw === 'queued') return raw
  // interrupted / retried / 未知值对模型而言都是「这一篇没有可用结果」，按 failed 报。
  return 'failed'
}

/** 独立解析（parse-export）的条目状态 → 输出 schema 允许的四种之一。 */
const STANDALONE_STATUS = new Map([
  ['pending', 'queued'], ['queued', 'queued'], ['running', 'running'],
  ['failed', 'failed'], ['interrupted', 'failed'],
])

/** 独立解析里「这一篇已有结论」的两种状态。 */
const SETTLED_STANDALONE = new Set(['ready', 'failed'])

/**
 * `wait_ms` 收口：非数字、负数一律当 0（模型偶尔写成字符串，报参数错不如按 0 走），
 * 超过 {@link MAX_WAIT_MS} 按上限算 —— 再长就该交给 `job_output`，别让一次调用占住整轮。
 *
 * @param {unknown} value 原始参数
 * @returns {number} 实际等待毫秒数
 */
export function readWaitMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.min(Math.floor(value), MAX_WAIT_MS)
}

/** state.jobs 的原始状态 → 写进任务输出行的中文。未知状态原样带出，别把它伪装成已知值。 */
const JOB_STATUS_TEXT = new Map([
  ['ready', '已完成'], ['running', '解析中'], ['queued', '排队中'],
  ['failed', '解析失败'], ['interrupted', '已中断'], ['retried', '已重试'],
])

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms) })

/** 在 state.jobs 里找某一篇论文最新的解析任务。readyResult 写下的记录不带 kind（「结果已存在、直接复用」的
 *  命中），这里把 kind 缺失也当成候选：只认 kind === 'parse' 的话那类记录永远匹配不到，轮询会一路拖到上限。 */
function findLatestParseJob(jobs, documentId) {
  let latest
  for (const job of Object.values(jobs ?? {})) {
    if (job === null || typeof job !== 'object') continue
    if (job.documentId !== documentId) continue
    if (job.kind !== undefined && job.kind !== 'parse') continue
    if (latest === undefined || String(job.createdAt ?? '') > String(latest.createdAt ?? '')) latest = job
  }
  return latest
}

export function createPdfAnalysisTool(deps) {
  const publicMessage = typeof deps.publicMessage === 'function' ? deps.publicMessage : value => value
  const pollMs = Number.isFinite(deps?.pollMs) && deps.pollMs >= 0 ? deps.pollMs : DEFAULT_POLL_MS
  const maxPollRounds = Number.isInteger(deps?.maxPollRounds) && deps.maxPollRounds > 0
    ? deps.maxPollRounds
    : MAX_POLL_ROUNDS
  const outlineBudgetBytes = Number.isFinite(deps?.outlineBudgetBytes)
    ? deps.outlineBudgetBytes
    : FALLBACK_OUTLINE_BUDGET_BYTES

  /**
   * 查一个已登记的解析任务。
   *
   * 🔴 这里刻意**不碰** `deps.tasks.getTask` 之外的任何服务：任务清单是派生 UI 状态
   * （tasks.js 的模块注释），查不到就是查不到，不该为了补一个进度去读整个 state。
   * 进度由宿主侧 `summarizeTask(task, jobs)` 现算 —— 那份实现与 summarizeProgress 同口径。
   *
   * @param {string} taskId 回执里给出的持久任务编号
   * @param {object} [exec] 宿主执行的上下文（当前没有用到的字段，保留是为了与其它分支同形）
   * @returns {Promise<object>} 与 generate() 同形的回执
   */
  async function describeTask(taskId, exec) {
    const lookup = deps?.tasks?.getTask
    if (typeof lookup !== 'function') {
      return {
        ok: false,
        mode: 'result',
        notice: '这个宿主没有任务清单，无法按任务编号查询。',
        papers: [],
        failures: ['任务清单不可用'],
      }
    }
    let task
    try {
      task = await lookup.call(deps.tasks, taskId)
    } catch (error) {
      return { ok: false, mode: 'result', notice: '查任务时出错：' + messageOf(error), papers: [], failures: [messageOf(error)] }
    }
    if (task === undefined || task === null) {
      return {
        ok: false,
        mode: 'result',
        notice: '没有任务 ' + taskId + '：它可能已被永久删除，或来自另一台机器。',
        papers: [],
        failures: ['任务不存在'],
      }
    }
    // summarizeTask 需要 jobs，而这一层拿不到宿主 state。工具的职责到「把登记项交回去」为止，
    // 逐篇进度由调用方（或 /task 路由）补齐 —— 编一份假进度比不报更糟。
    const items = Array.isArray(task.items) ? task.items : []
    // OUTPUT_SCHEMA 的 papers 元素要求 pdfName / pdfPath / sourceType / status 四个字段
    // 全在。任务登记项里没有 sourceType，这里按「已入库的解析任务」据实填 library ——
    // 独立解析（library:false）不产生 documentId，也就不会进任务清单。
    const papers = items.map(item => ({
      pdfName: readText(item?.label),
      pdfPath: readText(item?.pdfPath),
      sourceType: 'library',
      status: 'queued',
    }))
    const label = readText(task.label) === '' ? '（未命名）' : readText(task.label)
    return {
      ok: true,
      mode: 'result',
      notice: '任务 ' + taskId + '（' + label + '）登记了 ' + items.length + ' 篇。逐篇进度用宿主 GET /task?id=' + taskId + ' 查。',
      taskId,
      papers,
    }
  }

  function warn(message) {
    try {
      deps?.logger?.warn?.(message)
    } catch {
      // 日志通道坏掉不该让工具失败：这里已经是最外层的一行了。
    }
  }

  /** 按 64 位文档 id 找回 PDF 路径，供来源解析器把「用户直接写了文档 id」翻译成路径。
   *  查不到返回 undefined（由调用方决定怎么报），不抛：这里不是失败路径的判断者。
   *
   *  🔴 **热层查不到要问冷归档**：长期没用的论文会被 `compact()` 挪进 `archive/`，那之后
   *  `state.documents` 里就没有它了 —— 只查热层等于「文献库列表里点得到、按 id 调工具却说
   *  库里没有这篇」。`resolver.reparse` 本来就支持 `archivedDocument`，判断不能挡在它前面。
   *  仓储实现没有这个方法（测试替身、老装配）时照旧只查热层。 */
  async function lookupDocument(id) {
    const key = readText(id)
    if (!DOCUMENT_ID_PATTERN.test(key)) return undefined
    try {
      const state = await deps.repository.snapshot()
      const hot = state?.documents?.[key]
      const document = hot ?? await deps.repository?.archivedDocument?.(key)
      const pdfPath = readText(document?.pdfPath) || readText(document?.path)
      return pdfPath === '' ? undefined : { pdfPath }
    } catch (error) {
      warn(`[dsh-paper] 按文档 id 查询 PDF 路径失败：${messageOf(error)}`)
      return undefined
    }
  }

  /** 取章节树。reader 缺失、Markdown 被删、大纲构建失败都只说明「这篇没有大纲」，不该让整次调用失败
   *  ——模型拿到 markdownPath 仍然能自己读文件。 */
  async function readUsable(document, documentId) {
    if (typeof deps.reader?.usableDocument !== 'function') return undefined
    try {
      return await deps.reader.usableDocument(document ?? { id: documentId }, outlineBudgetBytes)
    } catch (error) {
      warn(`[dsh-paper] 读取章节树失败：${messageOf(error)}`)
      return undefined
    }
  }

  /** result 档：把每篇的 markdownPath 与章节树补进已经构造好的 papers 条目。 */
  async function fillResults(accepted) {
    for (const entry of accepted) {
      const usable = await readUsable(entry.document, entry.paper.documentId)
      const markdownPath = readText(usable?.markdownPath)
        || readText(entry.document?.markdownPath)
        || readText(entry.job?.markdownPath)
      if (markdownPath !== '') entry.paper.markdownPath = markdownPath
      // 复用已有记录时 sourceDir 来自记录本身（本次这条路可能是重指文件夹的回填，也可能只读）。
      const sourceDir = readText(entry.document?.sourceDir)
      if (sourceDir !== '') entry.paper.sourceDir = sourceDir
      const outlineText = readText(usable?.outlineText)
      if (outlineText !== '') entry.paper.outlineText = outlineText
    }
  }

  function summarize(papers) {
    const ready = papers.filter(paper => paper.status === 'ready')
    const lines = [`成功 ${ready.length} 篇，失败 ${papers.length - ready.length} 篇`]
    for (const paper of papers) {
      const tail = paper.status === 'ready'
        ? (paper.documentId ? '已就绪，可用 Paper_read 继续阅读' : (paper.markdownPath ?? '解析已完成'))
        : publicMessage(paper.error ?? '解析没有产出结果')
      lines.push(`- ${paper.pdfName} → ${tail}`)
    }
    return lines.join('\n')
  }

  function outcomeOf(papers) {
    const failed = papers.filter(paper => paper.status !== 'ready')
    if (failed.length === 0) {
      return { status: 'completed', detail: `已完成 ${papers.length} 篇解析`, result: summarize(papers) }
    }
    return { status: 'failed', detail: `${failed.length} 篇解析失败`, result: summarize(papers) }
  }

  /** 宿主契约：run 必须**同步**返回 hooks，所以这里先把轮询 Promise 起出来，再连同同步的 cancel 交出去。取消只置
   *  标志，不反向去停已经提交的解析——那些解析由 state.jobs 独立管理，别处的会话可能正依赖同一份结果。 */
  function createRun(jobHandle, tracked, papers) {
    let cancelled = false
    let cancelReason

    function callJob(method, payload) {
      const fn = jobHandle?.[method]
      if (typeof fn !== 'function') return
      try {
        fn.call(jobHandle, typeof payload === 'string' ? publicMessage(payload) : payload)
      } catch (error) {
        warn(`[dsh-paper] 写入后台任务进度失败：${messageOf(error)}`)
      }
    }

    const cancelledOutcome = () => ({ status: 'killed', detail: publicMessage(readText(cancelReason) || '已取消') })

    function reportProgress() {
      const ready = tracked.filter(entry => entry.paper.status === 'ready').length
      callJob('updateProgress', `已就绪 ${ready}/${tracked.length} 篇`)
    }

    /** 状态没变就不写行：轮询每轮都 append 同一句会把宿主任务的输出环刷成噪音。 */
    function applyState(state) {
      for (const entry of tracked) {
        const job = findLatestParseJob(state.jobs, entry.paper.documentId)
        if (job === undefined) continue
        const raw = readText(job.status) || 'queued'
        if (raw === entry.rawStatus) continue
        entry.rawStatus = raw
        entry.paper.status = normalizeStatus(raw)
        if (entry.paper.status === 'ready') {
          // 只从 state 取路径：reader 要读整篇 Markdown 才能建大纲，而这里只缺一个路径。
          const markdownPath = readText(state.documents?.[entry.paper.documentId]?.markdownPath)
          if (markdownPath !== '') entry.paper.markdownPath = markdownPath
        }
        callJob('append', `- ${entry.paper.pdfName}：${JOB_STATUS_TEXT.get(raw) ?? raw}`)
      }
    }

    const done = (async () => {
      let readFailureLogged = false
      for (let round = 1; round <= maxPollRounds; round += 1) {
        await sleep(pollMs)
        if (cancelled) return cancelledOutcome()

        let state
        try {
          state = await deps.repository.snapshot()
        } catch (error) {
          // 读不到状态不等于解析失败：记一行就够（每轮都记会把环刷满），下一轮再试，轮次上限照样兜底。
          if (!readFailureLogged) {
            readFailureLogged = true
            callJob('append', `读取解析状态失败：${messageOf(error)}`)
          }
        }
        if (state !== undefined) applyState(state)
        if (cancelled) return cancelledOutcome()

        reportProgress()
        if (tracked.every(entry => TERMINAL_JOB_STATUSES.has(entry.rawStatus))) {
          return outcomeOf(papers)
        }
      }
      // 到点还没结论：可能是排队排不上，也可能是状态被别处改写。报 failed 而不是无限等。
      return { status: 'failed', detail: '等待解析超时', result: summarize(papers) }
    })()

    return {
      cancel(reason) {
        // 同步且幂等：重复取消不改写已记录的理由，也不抛。
        if (cancelled) return
        cancelled = true
        if (readText(reason) !== '') cancelReason = reason
      },
      done,
    }
  }

  /**
   * 在调用内等一段时间：`step` 每次返回「是否已经全部有结论」。
   *
   * 到点就返回，不抛：等不到结果是常态（论文要跑分钟级流水线），调用方据此退回 queued。
   */
  async function waitUntil(step, deadline, signal) {
    for (;;) {
      if (signal?.aborted) return
      if (await step()) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      await sleep(Math.max(1, Math.min(pollMs, remaining)))
    }
  }

  /** 从 state 刷新每篇的状态与 Markdown 路径；读不到状态就什么都不动，让等待继续到点。 */
  async function refreshAccepted(accepted) {
    let state
    try {
      state = await deps.repository.snapshot()
    } catch (error) {
      warn(`[dsh-paper] 等待解析时读状态失败：${messageOf(error)}`)
      return
    }
    for (const entry of accepted) {
      const job = findLatestParseJob(state.jobs, entry.paper.documentId)
      const raw = readText(job?.status) || entry.rawStatus
      entry.rawStatus = raw
      entry.paper.status = normalizeStatus(raw)
      if (entry.paper.status === 'ready') {
        const markdownPath = readText(state.documents?.[entry.paper.documentId]?.markdownPath)
        if (markdownPath !== '') entry.paper.markdownPath = markdownPath
      }
    }
  }

  /** 独立解析的条目状态：清单里有就按条目报，已导出（从清单删掉、进了 done）就算 ready。 */
  function applyStandalone(traced) {
    const listed = typeof deps.parseExport?.list === 'function' ? deps.parseExport.list() : { items: [], done: [] }
    const live = new Map((Array.isArray(listed.items) ? listed.items : []).map(item => [item.id, item]))
    const finished = new Map((Array.isArray(listed.done) ? listed.done : []).map(entry => [entry.id, entry]))
    for (const entry of traced) {
      const done = finished.get(entry.id)
      if (done !== undefined) {
        entry.paper.status = 'ready'
        const markdownPath = readText(done.markdown)
        if (markdownPath !== '') entry.paper.markdownPath = markdownPath
        continue
      }
      const item = live.get(entry.id)
      if (item === undefined) {
        // 既不在清单也没有产物：条目被别处删掉了，这一篇没有结论。
        entry.paper.status = 'failed'
        if (entry.paper.error === undefined) entry.paper.error = '解析条目已从清单消失，且没有产物'
        continue
      }
      entry.paper.status = STANDALONE_STATUS.get(item.status) ?? 'queued'
      const markdownPath = readText(item.markdown)
      if (markdownPath !== '') entry.paper.markdownPath = markdownPath
      const error = readText(item.error)
      if (entry.paper.status === 'failed' && error !== '') entry.paper.error = error
    }
  }

  /** 独立解析的后台任务：存在的意义只是让 wait_ms 之后还能用 job_output 继续等。 */
  function createStandaloneRun(jobHandle, traced) {
    let cancelled = false
    let cancelReason

    function callJob(method, payload) {
      const fn = jobHandle?.[method]
      if (typeof fn !== 'function') return
      try {
        fn.call(jobHandle, typeof payload === 'string' ? publicMessage(payload) : payload)
      } catch (error) {
        warn(`[dsh-paper] 写入后台任务进度失败：${messageOf(error)}`)
      }
    }

    const settled = () => traced.every(entry => SETTLED_STANDALONE.has(entry.paper.status))

    const done = (async () => {
      for (let round = 1; round <= maxPollRounds; round += 1) {
        await sleep(pollMs)
        if (cancelled) return { status: 'killed', detail: publicMessage(readText(cancelReason) || '已取消') }
        applyStandalone(traced)
        const papers = traced.map(entry => entry.paper)
        callJob('updateProgress', `已就绪 ${papers.filter(paper => paper.status === 'ready').length}/${papers.length} 篇`)
        if (settled()) return outcomeOf(papers)
      }
      return { status: 'failed', detail: '等待解析超时', result: summarize(traced.map(entry => entry.paper)) }
    })()

    return {
      cancel(reason) {
        if (cancelled) return
        cancelled = true
        if (readText(reason) !== '') cancelReason = reason
      },
      done,
    }
  }

  /**
   * `library=false`：走右栏「解析」那条独立通路。
   *
   * 与文献库那条路的区别是结构性的：不产生 `documentId`、不写状态记录、不改文献库；
   * 产物是 PDF 旁边同名的 `.md`（parse-export 的 `mirrorMarkdown` 落地）。
   */
  async function runStandalone(args, { sessionId, requestedTitle, waitMs, signal }) {
    const service = deps.parseExport
    if (service === undefined || service === null) {
      return { ok: false, mode: 'queued', papers: [], notice: '这个宿主没有独立解析服务；把 library 设为 true 走文献库那条路。' }
    }
    if (typeof deps.inspectPdf !== 'function') {
      return { ok: false, mode: 'queued', papers: [], notice: '独立解析缺少 PDF 检查能力，无法校验路径。' }
    }

    const lines = readText(args?.source).split(/\r\n|\r|\n/).map(line => line.trim()).filter(line => line !== '')
    if (lines.length === 0) {
      return { ok: false, mode: 'queued', papers: [], notice: '没有给出 PDF 路径：library=false 时 source 只接受本地 PDF 绝对路径。' }
    }

    const failures = []
    const paths = []
    for (const line of lines) {
      try {
        paths.push((await deps.inspectPdf(line)).path)
      } catch (error) {
        failures.push(`${line}：${messageOf(error)}`)
      }
    }
    if (paths.length === 0) {
      return definedFields({
        ok: false,
        mode: 'queued',
        papers: [],
        failures,
        notice: `没有可解析的 PDF：${failures[0] ?? '路径无效'}。library=false 只接受本地 PDF 绝对路径。`,
      })
    }

    await service.start()
    await service.add(paths)
    // add 会跳过「已在清单里」的路径，所以清单才是条目的唯一可信来源：按路径回查。
    const items = service.items instanceof Map ? [...service.items.values()] : []
    const byPath = new Map(items.map(item => [readText(item.pdfPath).toLowerCase(), item]))
    const traced = []
    const papers = []
    for (const path of paths) {
      const item = byPath.get(path.toLowerCase())
      if (item === undefined) {
        failures.push(`${path}：没能排进解析清单`)
        continue
      }
      const paper = { pdfPath: item.pdfPath, pdfName: item.pdfName, sourceType: 'file', status: 'queued' }
      papers.push(paper)
      traced.push({ id: item.id, paper })
    }
    // 逐条点火：`startRun('')` 会连用户自己在面板上排着、还没点「开始解析」的那批一起烧掉。
    for (const entry of traced) {
      const item = byPath.get(readText(entry.paper.pdfPath).toLowerCase())
      if (item?.status === 'pending') await service.startRun(item.id)
    }
    if (traced.length === 0) {
      return definedFields({ ok: false, mode: 'queued', papers, failures, notice: '没有条目进入独立解析队列。' })
    }

    const settle = () => {
      applyStandalone(traced)
      return traced.every(entry => SETTLED_STANDALONE.has(entry.paper.status))
    }
    if (waitMs > 0) await waitUntil(settle, Date.now() + waitMs, signal)
    settle()

    if (papers.every(paper => paper.status === 'ready')) {
      return definedFields({
        ok: true,
        mode: 'result',
        papers,
        failures,
        notice: `这 ${papers.length} 篇已解析完成，Markdown 就在 PDF 旁边。`,
      })
    }

    let jobId
    let jobUnavailableReason
    const facade = deps.jobFacade
    const label = requestedTitle === '' ? `独立解析 ${papers.length} 篇` : requestedTitle
    if (facade !== undefined && facade !== null && facade.available !== false && typeof facade.start === 'function') {
      try {
        const started = await facade.start({ label, owner: sessionId, run: jobHandle => createStandaloneRun(jobHandle, traced) })
        if (started?.jobId !== undefined && started.jobId !== null) jobId = String(started.jobId)
        else jobUnavailableReason = readText(started?.reason) || '没有后台任务服务'
      } catch (error) {
        jobUnavailableReason = messageOf(error)
      }
    } else {
      jobUnavailableReason = '没有后台任务服务'
    }

    const parts = [`已提交 ${papers.length} 篇独立解析（不写文献库）`]
    if (jobId !== undefined) parts.push(`后台任务 ${jobId}，用 job_output 等结果`)
    else parts.push(`无法跟踪进度：${jobUnavailableReason ?? '未知原因'}；稍后用同一批路径再调一次即可接上`)
    return definedFields({ ok: true, mode: 'queued', papers, jobId, jobUnavailableReason, notice: `${parts.join('；')}。`, failures })
  }

  return toolContract({
    name: 'Paper_analysis',
    description: TOOL_DESCRIPTION,
    // parameters 是**编译后**的 JSON Schema（object 根），不是 defineTool 的参数 DSL：宿主把它原样
    // 交给模型与网关，写成 { source: {…} } 会被当成未知关键字 source 而拒掉。
    parameters: {
      type: 'object',
      properties: {
        // required 仍是 ['source']：那个数组本身是被测试钉住的契约（见 pdf-analysis-tool.test.js）。
        // 只查任务时传 taskId 即可、source 留空——execute 在读 source 之前就分叉，
        // 而 JSON Schema 的 required 是给模型的提示，宿主不会因此拒绝缺字段的调用。
        source: { type: 'string', description: SOURCE_DESCRIPTION },
        library: {
          type: 'boolean',
          description: '是否入库，默认 true。false = 独立解析：不写文献库、不产生 documentId，只把 Markdown 与图片放到 PDF 旁边。',
        },
        wait_ms: {
          type: 'number',
          description: '可选：最多等多久拿结果（毫秒，0–120000，默认 0 表示不等）。等到就返回可用结果，等不到返回 jobId。',
        },
        title: { type: 'string', description: '可选：给这批论文一个易读的名字。' },
        taskId: {
          type: 'string',
          description: '可选：查一个已提交解析任务的进度。传它时不需要 source——回执里的任务编号是持久编号，宿主重启后仍可查；jobId 只活当前宿主周期。',
        },
      },
      required: ['source'],
    },
    output: {
      schema: ANALYSIS_OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.notice }],
    },
    // wait_ms 上限 120s，工具预算要比它宽：宿主若按默认预算掐断，等满 120s 的那次调用会被判超时。
    timeoutMs: TOOL_TIMEOUT_MS,

    async execute(args, exec) {
      // 只传 taskId = 查一个已提交任务的进度。这条分支在读 source 之前就分叉：
      // 回执里的编号是给「稍后再看」用的，调用方手里没有、也不需要来源。
      const requestedTaskId = readText(args?.taskId).trim()
      if (requestedTaskId !== '' && readText(args?.source).trim() === '') {
        return await describeTask(requestedTaskId, exec)
      }
      const sessionId = exec?.agent?.session?.id
      // 没有会话就没有 cwd。这里不退回 process.cwd()：那是宿主的目录，不是用户的项目目录，
      // 相对路径按它解析会得到一个看似合理却错的答案；交给来源解析器按自己的默认处理。
      const cwd = sessionId === undefined ? undefined : deps.sessionCwds?.get?.(sessionId)
      const requestedTitle = readText(args?.title).trim()
      const waitMs = readWaitMs(args?.wait_ms)
      // 两条路的落点完全不同（写不写文献库、有没有 documentId），在解析 source 之前就分叉。
      if (args?.library === false) return await runStandalone(args, { sessionId, requestedTitle, waitMs, signal: exec?.signal })

      let items = []
      let failures = []
      try {
        const resolved = await deps.resolveSource(args?.source, { cwd, tmpRoot: deps.tmpRoot, lookupDocument, signal: exec?.signal })
        items = Array.isArray(resolved?.items) ? resolved.items : []
        failures = (Array.isArray(resolved?.failures) ? resolved.failures : []).map(messageOf)
      } catch (error) {
        // 认不出来的写法是输入问题，不是程序故障。异常冒到宿主只会换来一次工具崩溃，
        // 模型拿不到「换一种写法」这条能执行的提示。
        const reason = messageOf(error)
        return definedFields({
          ok: false,
          mode: 'queued',
          papers: [],
          notice: `没能识别 source：${reason}。可以写本地 PDF 绝对路径、文件夹、http(s) 链接、arXiv 编号或 DOI。`,
          failures: [reason],
        })
      }

      const papers = []
      /** 与 papers 里是同一批对象引用：后面在 result 档直接补字段，不再重建数组。 */
      const accepted = []
      for (const [index, item] of items.entries()) {
        const pdfPath = readText(item?.pdfPath)
        const sourceType = readText(item?.sourceType) || 'unknown'
        // 「原件在用户哪个目录」只有本地来源才有这个事实：arxiv/doi/url 的 pdfPath 是下载缓存，
        // library 是 runtime 副本 —— 拿它们的 dirname 当 sourceDir 等于伪造一个用户目录。
        const sourceDir = sourceType === 'folder' || sourceType === 'local' ? dirname(resolve(pdfPath)) : ''
        const paper = {
          pdfPath,
          pdfName: readText(item?.pdfName) || basename(pdfPath) || `第 ${index + 1} 篇`,
          sourceType,
          status: 'queued',
        }
        if (sourceDir !== '') paper.sourceDir = sourceDir
        const paperTitle = readText(item?.title)
        if (paperTitle !== '') paper.title = paperTitle

        if (pdfPath === '') {
          papers.push({ ...paper, status: 'failed', error: '来源没有给出可用的 PDF 路径' })
          continue
        }

        try {
          // 🔴 目录元数据（arXiv/DOI 的标题、作者、年份）在**这里**交给 resolver：
          // item 上本来就是 source-resolver 采好的，但过去没往下传，于是入库那一刻就丢了，
          // 改名只能退回去猜 PDF 自己的 Info dict —— 而 arXiv 的 LaTeX 产物那里是空的。
          const catalog = { ...item?.metadata, title: readText(item?.title), authors: item?.metadata?.authors, year: item?.metadata?.year }
          // 只有真拿到目录元数据时才挂这个键：空对象传下去会让任务记录平白多个空字段，
          // 也会让"这条记录有哪些键"不再能表达"拿到了什么"。
          const hasCatalog = catalog.title !== '' ||
            (Array.isArray(catalog.authors) && catalog.authors.length > 0) ||
            (typeof catalog.year === 'string' && catalog.year !== '')
          const added = await deps.resolver.add(pdfPath, sessionId, {
            deferCompaction: true,
            ...(hasCatalog ? { metadata: catalog } : {}),
          })
          const job = added?.job
          if (job?.documentId !== undefined && job.documentId !== null) paper.documentId = String(job.documentId)
          paper.status = normalizeStatus(job?.status)
          papers.push(paper)
          // 初始 rawStatus 取 add 当时的状态：轮询第一轮若还是同一个状态，就不该写一行重复的进度。
          accepted.push({ paper, job, document: added?.document, rawStatus: readText(job?.status) || 'queued' })
        } catch (error) {
          // 逐篇隔离：整目录扫描里一篇坏 PDF 不该让其余论文白扫一遍。
          papers.push({ ...paper, status: 'failed', error: messageOf(error) })
        }
      }

      // wait_ms > 0：先在调用内等一段，等到就按 result 直接给结果，等不到再退回 queued + jobId。
      if (waitMs > 0 && !papers.every(paper => paper.status === 'ready')) {
        await waitUntil(async () => {
          await refreshAccepted(accepted)
          return accepted.every(entry => TERMINAL_JOB_STATUSES.has(entry.rawStatus))
        }, Date.now() + waitMs, exec?.signal)
      }

      // D84：判据是「结果是否已存在」，不是「用户传了几篇」。第一次解析一篇也走 queued。
      const mode = papers.length > 0 && papers.every(paper => paper.status === 'ready') ? 'result' : 'queued'

      if (mode === 'result') {
        await fillResults(accepted)
        return definedFields({
          ok: true,
          mode: 'result',
          papers,
          notice: `这 ${papers.length} 篇论文已有解析结果，篇名、论文 id 与章节树见 papers；用 Paper_read 继续阅读。`,
          failures,
        })
      }

      const tracked = accepted.filter(entry => entry.paper.documentId !== undefined)
      if (tracked.length === 0) {
        const reason = failures[0]
          ?? papers.find(paper => paper.error !== undefined)?.error
          ?? '来源里没有可用的 PDF'
        return definedFields({
          ok: false,
          mode: 'queued',
          papers,
          notice: `没有论文进入解析队列：${reason}`,
          failures,
        })
      }

      const label = requestedTitle === '' ? `解析 ${papers.length} 篇论文` : requestedTitle
      const taskItems = tracked.map(entry => ({
        key: entry.paper.documentId,
        label: entry.paper.pdfName,
        documentId: entry.paper.documentId,
        pdfPath: entry.paper.pdfPath,
      }))

      let taskId
      let taskNote
      if (typeof deps.tasks?.createTask === 'function') {
        try {
          const task = await deps.tasks.createTask({ kind: 'pdf-analysis', sessionId, label, items: taskItems })
          if (task?.id !== undefined && task.id !== null) taskId = String(task.id)
        } catch (error) {
          taskNote = messageOf(error)
        }
      } else {
        // 任务清单只是给人看的登记簿，缺它不影响解析本身，所以不失败、只降级说明。
        taskNote = '宿主没有提供任务清单服务'
      }

      let jobId
      let jobUnavailableReason
      const facade = deps.jobFacade
      if (facade !== undefined && facade !== null && facade.available !== false && typeof facade.start === 'function') {
        try {
          const started = await facade.start({
            label,
            owner: sessionId,
            run: jobHandle => createRun(jobHandle, tracked, papers),
          })
          if (started?.jobId !== undefined && started.jobId !== null) jobId = String(started.jobId)
          else jobUnavailableReason = readText(started?.reason) || '没有后台任务服务'
        } catch (error) {
          jobUnavailableReason = messageOf(error)
        }
      } else {
        jobUnavailableReason = '没有后台任务服务'
      }

      const parts = [`已提交 ${tracked.length} 篇论文解析`]
      if (taskId !== undefined) parts.push(`任务编号 ${taskId}`)
      if (jobId !== undefined) parts.push(`后台任务 ${jobId}，进度与结果用 job_output 查询`)
      else if (jobUnavailableReason !== undefined) parts.push(`无法跟踪进度：${jobUnavailableReason}`)
      if (taskNote !== undefined) parts.push(`任务清单未登记：${taskNote}`)

      return definedFields({
        ok: true,
        mode: 'queued',
        papers,
        taskId,
        jobId,
        jobUnavailableReason,
        notice: `${parts.join('；')}。`,
        failures,
      })
    },
  })
}
