import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createConcurrencyGate } from './concurrency-gate.js'
import { inspectPdf } from './documents.js'
import { createJobFacade } from './job-facade.js'
import { isWithin } from './mirror-export.js'
import { parseOutlineFile } from './outline.js'
import { ANALYSIS_OUTPUT_SCHEMA, readWaitMs, TOOL_TIMEOUT_MS } from './pdf-analysis-tool.js'
import { DEFAULT_PARSE_CONCURRENCY } from './resolver.js'
import { toolContract } from './tool-contract.js'
import { DOCUMENT_ID_PATTERN, normalizeReference } from './tool-identity.js'
export { createNextMineru } from './next-mineru.js'

const labels = { queued: '排队中', running: '解析中', ready: '已入库', failed: '解析失败',
  cancelled: '已取消', interrupted: '解析中断，未自动重提' }
const failure = (code, notice) => ({ ok: false, code, notice, mode: 'result', papers: [] })

// Tool interruption ends only the wait. job_kill and plugin disposal own cancellation.
async function waitFor(done, ms, signal) {
  if (!ms || signal?.aborted) return
  let stop, timer
  const timeout = new Promise(resolve => { stop = resolve; timer = setTimeout(resolve, ms) })
  signal?.addEventListener('abort', stop, { once: true })
  try { await Promise.race([done, timeout]) } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

export function createNextAnalysis(store, { parser, jobs, legacy, parseConcurrency }) {
  const tasks = store.parseTasks
  if (!tasks) throw new Error('宿主解析需要 storage-next/5；旧实验库不会自动升级。')
  const gate = createConcurrencyGate(parseConcurrency ?? DEFAULT_PARSE_CONCURRENCY)
  const bootNonce = randomUUID().slice(0, 8)
  const live = new Map()
  const unsettled = new Map()
  let closed = false

  function receipt(row) {
    if (!row) return failure('TASK_NOT_FOUND', '本会话没有这项解析任务。')
    const { task, document: documentId, source: sourceType, name: pdfName, status } = row
    const pending = status === 'queued' || status === 'running'
    const ok = pending || status === 'ready'
    const paper = { pdfName, documentId, sourceType, status: ok ? status : 'failed' }
    let notice = labels[status]
    if (!ok) paper.error = notice
    if (status === 'ready') {
      const outline = store.withReader(documentId, r => parseOutlineFile(r.outline).text)
      if (outline) paper.outlineText = outline.slice(0, 32768)
      notice += '；用 Paper_read 阅读当前版本。'
    }
    const jobId = live.get(task)?.jobId
    if (pending) notice += jobId ? '；用 job_output 等待，或用 taskId 查询进度。' : '；用 taskId 查询进度。'
    return { ok, mode: pending ? 'queued' : 'result', notice, papers: [paper],
      ...(task ? { taskId: task } : {}), ...(jobId ? { jobId } : {}),
      ...(!ok ? { code: 'PARSE_' + status.toUpperCase() } : {}) }
  }

  function query(task, owner) {
    try {
      let row = tasks.get(task, owner)
      if (row && unsettled.has(task)) {
        if (row.status === 'queued' || row.status === 'running') {
          tasks.move(task, unsettled.get(task))
          row = tasks.get(task, owner)
        }
        unsettled.delete(task)
      }
      return receipt(row)
    } catch {
      return { ...failure('PENDING', '任务状态未确认，请重开库核对，勿重复提交。'), taskId: task }
    }
  }

  function run(job, spec, path) {
    const task = tasks.begin(spec)
    const controller = new AbortController()
    const { signal } = controller
    const { id, expected, name } = spec
    const done = gate.run(async () => {
      tasks.move(task, 'running')
      job.updateProgress('正在解析 ' + task)
      const input = path ? { id, pdfName: name, pdf: await readFile(path, { signal }) } : { id, expected }
      await store.parse(input, parser, { task, signal })
      return { status: 'completed', result: JSON.stringify({ taskId: task, documentId: id }) }
    }, signal).catch(error => {
      const cancelled = signal.aborted
      if (error?.code !== 'JOURNAL_COMMIT_PENDING') {
        try {
          tasks.move(task, cancelled ? 'cancelled' : 'failed')
          return { status: cancelled ? 'killed' : 'failed', detail: cancelled ? '已取消' : '解析失败，未替换原文。' }
        } catch { /* A durable decision may still be awaiting replay. */ }
      }
      unsettled.set(task, cancelled ? 'cancelled' : 'interrupted')
      return { status: 'failed', detail: '任务状态未确认，请重开库按任务编号核对，勿直接重提。' }
    }).finally(() => live.delete(task))
    const entry = { task, jobId: job.id, done, cancel: () => controller.abort() }
    live.set(task, entry)
    return entry
  }

  async function execute(args, exec) {
    const owner = exec?.agent?.session?.id
    if (closed || !owner) return failure('NO_SESSION', '解析需要有效会话。')
    const source = normalizeReference(args.source)
    if (args.taskId !== undefined) {
      if (typeof args.taskId !== 'string' || !/^task-[a-f0-9-]{36}$/.test(args.taskId) || source ||
          args.reparse !== undefined || args.library !== undefined || args.wait_ms !== undefined) {
        return failure('INVALID_ARGUMENTS', '查询只需 taskId。')
      }
      return query(args.taskId, owner)
    }
    if (!source || /[\r\n]/.test(source) || (args.library !== undefined && args.library !== true) ||
        (args.reparse !== undefined && typeof args.reparse !== 'boolean')) {
      return failure('INVALID_ARGUMENTS', '仅支持单篇本地 PDF 入库或完整 documentId。')
    }
    const fromLibrary = DOCUMENT_ID_PATTERN.test(source)
    if (args.reparse && !fromLibrary) return failure('INVALID_ARGUMENTS', '重解析须传完整 documentId。')
    let local
    if (!fromLibrary) {
      try {
        if (!isAbsolute(source)) throw new Error()
        const file = await realpath(source)
        if (isWithin(store.root, file) || isWithin(legacy, file)) throw new Error()
        local = await inspectPdf(file)
      } catch { return failure('INVALID_PDF', '请提供可读的本地 PDF 绝对路径；已入库论文请用完整编号。') }
    }
    if (closed || exec.signal?.aborted) return failure('NOT_SUBMITTED', '解析未提交。')
    const id = local?.hash ?? source.toLowerCase()
    const current = store.get(id)
    if (current?.item.trashed) return failure('TRASHED', '论文在回收站，请先还原。')
    if (fromLibrary && !current) return failure('NOT_FOUND', '未找到论文。')
    const spec = { owner, id, name: current?.pdfName ?? local.name, expected: current?.version,
      source: fromLibrary ? 'library' : 'local' }
    if (current && !args.reparse) {
      if (!current.readable) return failure('NOT_PARSED', '论文没有可读正文，请使用编号明确重解析。')
      return receipt({ ...spec, document: id, status: 'ready' })
    }
    const facade = createJobFacade({ jobs: jobs(), bootNonce })
    let entry, admission
    const started = facade.start({ owner, label: '解析 ' + spec.name, run(job) {
      try {
        entry = run(job, spec, local?.path)
        return { done: entry.done, cancel: entry.cancel }
      } catch (error) { admission = error; throw error }
    } })
    if (!started.jobId || !entry) {
      entry?.cancel()
      if (admission?.task) {
        unsettled.set(admission.task, 'interrupted')
        return query(admission.task, owner)
      }
      if (admission) return failure('NOT_SUBMITTED', '未能登记，请检查是否已有解析任务或论文版本已改变。')
      return failure('NO_JOB', '宿主未能登记后台作业，未提交解析。')
    }
    await waitFor(entry.done, readWaitMs(args.wait_ms), exec.signal)
    if (closed) return failure('CLOSED', '插件已关闭，请重开后查询任务 ' + entry.task)
    return query(entry.task, owner)
  }

  const tool = toolContract({
    name: 'Paper_analysis', timeoutMs: TOOL_TIMEOUT_MS,
    description: '独立库：解析一篇本地 PDF 并入库。新解析会向 MinerU 提交 PDF，可能计费。已入库默认直接返回。中断等待不取消解析；用 taskId 查进度，job_kill 取消当前作业。',
    parameters: { type: 'object', properties: {
      source: { type: 'string', description: '单个本地 PDF 绝对路径或完整 documentId。' },
      library: { type: 'boolean', description: '仅支持 true，默认入库。' },
      reparse: { type: 'boolean', description: '仅对 documentId，明确重新提交库内 PDF。' },
      taskId: { type: 'string', description: '只查本会话的持久任务，不传 source。' },
      wait_ms: { type: 'number', description: '提交后最多等待 0–120000 毫秒，默认不等。' },
    } },
    output: { schema: ANALYSIS_OUTPUT_SCHEMA }, execute,
  })
  return { tool, async close() {
    closed = true
    const entries = [...live.values()]
    for (const entry of entries) entry.cancel()
    await Promise.allSettled(entries.map(entry => entry.done))
  } }
}
