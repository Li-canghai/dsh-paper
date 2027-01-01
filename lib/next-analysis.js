import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { createConcurrencyGate } from './concurrency-gate.js'
import { inspectPdf } from './documents.js'
import { createJobFacade } from './job-facade.js'
import { isWithin } from './mirror-export.js'
import { createNextSources, splitSourceLines } from './next-sources.js'
import { MAX_PARSE_BATCH } from './next-batches.js'
import { standaloneAnalysis } from './next-standalone.js'
import { stagePdf } from './next-pack.js'
import { parseOutlineFile } from './outline.js'
import { validId } from './paper-preferences.js'
import { ANALYSIS_OUTPUT_SCHEMA, readWaitMs, TOOL_TIMEOUT_MS } from './pdf-analysis-tool.js'
import { cleanRenameMetadata } from './rename.js'
import { articleName } from './next-rename.js'
import { titleFromBlocks } from './translate-prompts.js'
import { DEFAULT_PARSE_CONCURRENCY } from './resolver.js'
import { normalizeArxivId } from './tex-fetch.js'
import { toolContract } from './tool-contract.js'
import { DOCUMENT_ID_PATTERN, normalizeReference } from './tool-identity.js'
export { createNextMineru } from './next-mineru.js'

const labels = { queued: '排队中', running: '解析中', ready: '已入库', failed: '解析失败',
  cancelled: '已取消', interrupted: '解析中断，未自动重提' }
const failure = (code, notice) => ({ ok: false, code, notice, mode: 'result', papers: [] })
const SOURCE_TYPES = new Set(['local', 'folder', 'arxiv', 'doi', 'url'])

function errorText(error) {
  const text = error instanceof Error ? error.message
    : typeof error === 'string' ? error
      : typeof error?.error === 'string' ? error.error
        : error?.error instanceof Error ? error.error.message
          : typeof error?.message === 'string' ? error.message : String(error ?? '')
  return text.replace(/\s+/g, ' ').trim().slice(0, 500) || '未知错误'
}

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

export function createNextAnalysis(store, { parser, jobs, legacy, parseConcurrency, full = false,
  fetch, tmpRoot, allowPrivateHosts, cwd, resolveSource, sources, readInfo, afterParse } = {}) {
  const tasks = store.parseTasks
  if (!tasks) throw new Error('宿主解析需要 storage-next/5；旧实验库不会自动升级。')
  const gate = createConcurrencyGate(parseConcurrency ?? DEFAULT_PARSE_CONCURRENCY)
  const bootNonce = randomUUID().slice(0, 8)
  const live = new Map()
  const unsettled = new Map()
  let closed = false
  const standalone = full && standaloneAnalysis(store, { gate, parser, live, insideStorage, waitFor, failure, combine,
    submit: submitJob, closed: () => closed, facade: () => createJobFacade({ jobs: jobs(), bootNonce }) })
  const sourceService = full ? (sources ?? createNextSources({ tmpRoot: tmpRoot ?? store.root,
    fetch, allowPrivateHosts, cwd, resolve: resolveSource,
    protectedPaths: [store.root, ...(typeof legacy === 'string' ? [legacy] : [])] })) : undefined

  function receipt(row, detail = false, outlineRequested = true) {
    if (!row) return failure('TASK_NOT_FOUND', '本会话没有这项解析任务。')
    const { task, document: documentId, source: taskSource, name: pdfName, status } = row
    const pending = status === 'queued' || status === 'running'
    const ok = pending || status === 'ready'
    const liveEntry = task ? live.get(task) : undefined
    const current = detail && documentId ? row.catalog ?? store.get(documentId) : undefined
    const sourceType = detail && taskSource !== 'library'
      ? row.metadata?.sourceType ?? current?.sourceType ?? taskSource : taskSource
    const paper = { pdfName, documentId, sourceType, status: ok ? status : 'failed' }
    if (detail) {
      const title = status === 'ready' ? current?.title : row.metadata?.title ?? current?.title
      if (typeof title === 'string' && title !== '') paper.title = title
      if (taskSource === 'local' && (sourceType === 'local' || sourceType === 'folder')) {
        const sourceDir = row.metadata?.sourceDir ?? current?.sourceDir
        if (typeof sourceDir === 'string' && sourceDir !== '') paper.sourceDir = sourceDir
      }
    }
    let notice = labels[status]
    if (!ok) paper.error = notice
    if (status === 'ready' && outlineRequested) {
      const outline = store.withReader(documentId, r => parseOutlineFile(r.outline).text)
      if (outline) paper.outlineText = outline.slice(0, 32768)
      notice += '；用 Paper_read 阅读当前版本。'
    }
    const jobId = liveEntry?.jobId
    if (pending) notice += jobId ? '；用 job_output 等待，或用 taskId 查询进度。' : '；用 taskId 查询进度。'
    return { ok, mode: pending ? 'queued' : 'result', notice, papers: [paper],
      ...(task ? { taskId: task } : {}), ...(jobId ? { jobId } : {}),
      ...(!ok ? { code: 'PARSE_' + status.toUpperCase() } : {}) }
  }

  function query(task, owner, detail = false, outlineRequested = true) {
    try {
      let row = (detail && tasks.lookup(task, owner)) || tasks.get(task, owner)
      if (row && unsettled.has(task)) {
        if (row.status === 'queued' || row.status === 'running') {
          tasks.move(task, unsettled.get(task))
          row = tasks.get(task, owner)
        }
        unsettled.delete(task)
      }
      return receipt(row, detail, outlineRequested)
    } catch {
      return { ...failure('PENDING', '任务状态未确认，请重开库核对，勿重复提交。'), taskId: task }
    }
  }

  function run(job, spec, path) {
    const task = spec.task ?? tasks.begin(spec)
    const controller = new AbortController()
    const { signal } = controller
    const { id, expected, name, metadata } = spec
    const done = gate.run(async () => {
      tasks.move(task, 'running')
      try { job.updateProgress('正在解析 ' + task) } catch { /* Reporting cannot fail a durable task. */ }
      const input = spec.task && spec.source === 'local' ? { id, pdfName: name, staged: true, metadata }
        : path ? { id, pdfName: name, pdf: await readFile(path, { signal }) } : { id, expected }
      const settings = full ? store.preference('settings').value : undefined
      const origin = metadata ?? (full && settings.texSourceEnabled ? store.get(id) : undefined)
      const arxivId = arxivSource(origin)
      const autoName = full ? (row, path, blocks) => articleName(row, {
        readInfo: readInfo && (() => readInfo(path, signal)), heading: () => titleFromBlocks(blocks),
      }) : undefined
      await store.parse(input, request => parser({ ...request, settings, arxivId }), {
        task, signal, attach: full, outlineBudgetBytes: settings?.outlineBudgetBytes, autoName,
      })
      if (!closed && afterParse) await afterParse(spec.owner, id, signal)
      return { status: 'completed', result: JSON.stringify({ taskId: task, documentId: id }) }
    }, signal).catch(error => {
      if (process.env.DSH_PAPER_DEBUG_PARSE_ERRORS === '1') {
        console.error('[dsh-paper] parse job failed:', error)
      }
      const cancelled = signal.aborted
      if (error?.code !== 'JOURNAL_COMMIT_PENDING') {
        try {
          if (closed && full && spec.task && tasks.active(id)?.status === 'queued') {
            tasks.transfer(task, process.pid, -1)
            return { status: 'killed', detail: '下次启动继续排队' }
          }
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
    if (current?.kind === 'bibliography') return failure('BIBLIOGRAPHY_ONLY', '这条记录只有书目信息，没有 PDF，不能解析。')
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

  function insideStorage(path) {
    try {
      const absolute = resolve(path)
      return isWithin(store.root, absolute) || (typeof legacy === 'string' && isWithin(resolve(legacy), absolute))
    } catch { return false }
  }

  function failedPaper(paper, code, notice) {
    return { ...paper, status: 'failed', error: notice, code }
  }

  function arxivSource(item) {
    for (const value of [item?.sourceUrl, item?.archiveId, item?.metadata?.archiveId]) {
      if (typeof value !== 'string') continue
      const parsed = normalizeArxivId(value)
      if (parsed) return parsed.id + parsed.version
    }
  }

  function storedMetadata(item, sourceDir, sourceType) {
    const source = item?.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata) ? item.metadata : {}
    const metadata = cleanRenameMetadata({ title: item?.title, authors: source.authors, year: source.year })
    if (sourceDir) metadata.sourceDir = sourceDir
    const archiveId = arxivSource(item)
    if (archiveId) metadata.archiveId = archiveId
    metadata.sourceType = sourceType
    return metadata
  }

  // One host job owns the batch. The gate only loads PDF bytes for admitted entries.
  // Nothing can reach the provider until the entire ordered manifest is durable.
  function submitBatch(facade, owner, specs, label, collectionId) {
    return submitJob(facade, owner, label, () => tasks.beginBatch(owner, label, specs, collectionId), (job, item) => run(job, { ...item, owner }))
  }

  function submitJob(facade, owner, label, begin, launch, uncertain) {
    let batch, admission, handles, done
    const cancel = () => { for (const handle of handles ?? []) handle.cancel() }
    const started = facade.start({ owner, label, run(job) {
      try { batch = begin() } catch (error) { admission = error; throw error }
      const work = batch.items.filter(item => item.task)
      let completed = 0, failed = 0, killed = 0
      handles = work.map(item => launch(job, item))
      done = Promise.all(handles.map(async handle => {
        const result = await handle.done
        if (result.status === 'completed') completed++
        else if (result.status === 'killed') killed++
        else failed++
        if (work.length > 1) {
          try { job.updateProgress(`${completed + failed + killed}/${work.length}，成功 ${completed}，失败 ${failed}，取消 ${killed}`) } catch {}
        }
        return result
      })).then(results => {
        if (results.length === 1 && batch.items.length === 1) return results[0]
        const summary = JSON.stringify({ taskId: batch.task, completed, failed, killed })
        if (killed) return { status: 'killed', detail: summary }
        if (failed) return { status: 'failed', detail: summary }
        return { status: 'completed', result: summary }
      })
      return { cancel, done }
    } })
    if (started.jobId && batch) return { ...batch, jobId: started.jobId, done }
    cancel()
    if (admission?.task) {
      for (const item of admission.items) if (item.task) {
        if (uncertain) uncertain.add(item.task)
        else unsettled.set(item.task, 'interrupted')
      }
      return { error: { ...failure('PENDING', '任务已登记，状态未确认，请按任务编号核对，勿重复提交。'), taskId: admission.task } }
    }
    return { error: admission ? failure('NOT_SUBMITTED', '未能登记，请检查是否已有解析任务或论文版本已改变。')
      : failure('NO_JOB', '宿主未能登记后台作业，未提交解析。') }
  }

  function queryFull(task, owner) {
    try {
      const batch = tasks.batch(task, owner)
      if (!batch) {
        const result = standalone.query(owner, task) ?? query(task, owner, true)
        if (result.code !== 'TASK_NOT_FOUND') return result
        const archived = store.historicalTask(owner, task)
        if (!archived) return result
        const papers = archived.task.items.map(({ documentId, label }) => ({ documentId, pdfName: label ?? '',
          sourceType: 'library', status: archived.latest.get(documentId)?.status === 'ready' ? 'ready' : 'failed' }))
        return { ok: true, mode: 'result', taskId: task, papers, notice: '历史任务，未重新提交；逐篇进度见任务详情。' }
      }
      const records = batch.items.map(row => ({ receipt: unsettled.has(row.task)
        ? query(row.task, owner, true) : receipt(row, true, batch.items.length === 1) }))
      return combine(records, [], batch.batch)
    } catch { return { ...failure('PENDING', '任务状态未确认，请重开库核对，勿重复提交。'), taskId: task } }
  }

  function retry(owner, task, limit) {
    if (closed || !validId(owner)) return failure('NO_SESSION', '解析需要有效会话。')
    const candidates = task ? [tasks.retryable(task, owner)].filter(Boolean) : tasks.pending(owner, true, limit)
    const specs = []
    for (const row of candidates) {
      const current = store.get(row.document)
      if (current?.item?.trashed || current?.kind === 'bibliography' || (row.source === 'local' ? current : !current)) continue
      specs.push({ id: row.document, name: current?.pdfName ?? row.name, expected: current?.version,
        source: row.source, metadata: row.metadata, previous: row.task, collection: row.collection })
    }
    if (!specs.length && task) return failure('NOT_RETRYABLE', '任务不可重试，请刷新状态。')
    const counts = { scheduled: candidates.length, retried: specs.length, skipped: candidates.length - specs.length }
    if (!specs.length) return { ok: true, ...counts }
    const batch = submitBatch(createJobFacade({ jobs: jobs(), bootNonce }), owner, specs, '重试解析 ' + specs.length + ' 篇')
    return batch.error ?? { ok: true, ...counts, taskId: batch.task, jobId: batch.jobId }
  }

  function addFiles(owner, paths, signal, collectionId, folder) {
    // HTTP file selection never expands into a directory or fetches a network locator.
    const items = paths.map(path => ({ sourceType: folder ? 'folder' : 'local', pdfPath: normalizeReference(path) }))
    return executeFull({ source: 'files' }, { agent: { session: { id: owner } }, signal }, { items, collectionId })
  }

  function reparse(owner, row) {
    if (closed || row.kind === 'bibliography' || row.item.trashed) return failure('UNAVAILABLE', '当前论文不可解析。')
    const spec = { id: row.id, name: row.pdfName, expected: row.version, source: 'library' }
    const result = submitBatch(createJobFacade({ jobs: jobs(), bootNonce }), owner, [spec], '解析 ' + row.pdfName)
    return result.error ?? { ok: true, taskId: result.task, jobId: result.jobId }
  }

  async function executeFull(args, exec, files) {
    const owner = exec?.agent?.session?.id
    if (closed || !validId(owner)) return failure('NO_SESSION', '解析需要有效会话。')
    if (args.taskId !== undefined) {
      if (typeof args.taskId !== 'string' || !/^task-[a-f0-9-]{36}$/.test(args.taskId) || args.source ||
          args.reparse !== undefined || args.library !== undefined || args.wait_ms !== undefined || args.title !== undefined) {
        return failure('INVALID_ARGUMENTS', '查询只需 taskId。')
      }
      return queryFull(args.taskId, owner)
    }
    if ((args.library !== undefined && typeof args.library !== 'boolean') ||
        (args.reparse !== undefined && typeof args.reparse !== 'boolean') || (args.library === false && args.reparse) ||
        (args.title !== undefined && typeof args.title !== 'string') || typeof args.source !== 'string') {
      return failure('INVALID_ARGUMENTS', 'source、title 须为字符串，library 和 reparse 须为布尔值，独立解析不支持 reparse。')
    }
    const lines = splitSourceLines(args.source)
    if (lines.length > MAX_PARSE_BATCH) return failure('BATCH_LIMIT', '来源过多，请分批提交，每批最多 ' + MAX_PARSE_BATCH + ' 条。')
    if (!lines.length) return failure('INVALID_ARGUMENTS', '请提供至少一条来源。')
    if (args.reparse === true) {
      if (lines.length !== 1 || !DOCUMENT_ID_PATTERN.test(normalizeReference(lines[0]))) {
        return failure('INVALID_ARGUMENTS', '重解析须只给一个完整 documentId。')
      }
    }
    const requestedTitle = typeof args.title === 'string' ? args.title.trim().slice(0, 256) : ''
    const waitMs = readWaitMs(args.wait_ms)
    const facade = createJobFacade({ jobs: jobs(), bootNonce })
    if (!facade.available) return failure('NO_JOB', '宿主未能登记后台作业，未提交解析。')
    if (args.library === false) return standalone.execute(owner, lines, requestedTitle, waitMs, exec.signal)

    let resolved
    try {
      resolved = files ?? await sourceService.resolve(args.source, { store, signal: exec.signal })
    } catch {
      return failure('INVALID_SOURCE', '没能识别来源。请检查来源写法，或稍后重试。')
    }
    if (closed || exec.signal?.aborted) return failure('NOT_SUBMITTED', '解析未提交。')
    const items = Array.isArray(resolved?.items) ? resolved.items : []
    const extraFailures = (Array.isArray(resolved?.failures) ? resolved.failures : [])
      .map(value => errorText(value?.error ?? value)).filter(Boolean)
    if (!items.length) {
      return { ok: false, mode: 'result', papers: [], failures: extraFailures,
        notice: '没有可解析的论文：' + (extraFailures[0] ?? '来源里没有可用的 PDF') + '。', code: 'NO_PAPERS' }
    }

    if (items.length > MAX_PARSE_BATCH) return failure('BATCH_LIMIT', '请拆分来源，每批最多 ' + MAX_PARSE_BATCH + ' 篇。')
    const records = [], seen = new Set()
    for (let index = 0; index < items.length; index += 1) {
      if (closed || exec.signal?.aborted) return failure('NOT_SUBMITTED', '解析未提交。')
      const item = items[index]
      const sourceType = typeof item?.sourceType === 'string' ? item.sourceType : ''
      if (sourceType === 'library') {
        const id = typeof item.documentId === 'string' ? item.documentId.toLowerCase() : ''
        if (!DOCUMENT_ID_PATTERN.test(id)) { extraFailures.push('来源的论文编号无效。'); continue }
        if (seen.has(id)) continue
        seen.add(id)
        const current = store.get(id)
        if (!current) { extraFailures.push('库里没有这篇论文：' + id); continue }
        const base = { pdfName: current.pdfName ?? item.pdfName, documentId: id, sourceType: 'library' }
        if (current.title) base.title = current.title
        if (current.kind === 'bibliography') {
          records.push({ paper: failedPaper(base, 'BIBLIOGRAPHY_ONLY', '这条记录只有书目信息，没有 PDF，不能解析。') })
          continue
        }
        if (current.item?.trashed) {
          records.push({ paper: failedPaper(base, 'TRASHED', '论文在回收站，请先还原。') })
          continue
        }
        if (!args.reparse) {
          if (!current.readable) {
            records.push({ paper: failedPaper(base, 'NOT_PARSED', '论文没有可读正文，请使用编号明确重解析。') })
            continue
          }
          records.push({ spec: { id, reuse: true, expected: current.version },
            receipt: receipt({ document: id, source: 'library', name: current.pdfName, status: 'ready' }, true, items.length === 1) })
          continue
        }
        records.push({ spec: { id, name: current.pdfName, expected: current.version, source: 'library' } })
        continue
      }
      if (!SOURCE_TYPES.has(sourceType)) { extraFailures.push('不支持的来源类型：' + (sourceType || '未知')); continue }
      const rawPath = typeof item.pdfPath === 'string' ? item.pdfPath : ''
      if (rawPath === '') { extraFailures.push('来源没有给出可用的 PDF 路径。'); continue }
      let inspected, pathForRead
      try {
        if (sourceType === 'local' || sourceType === 'folder') {
          if (!isAbsolute(rawPath)) throw new Error('需要绝对路径')
          const absolute = resolve(rawPath)
          const canonical = await realpath(absolute)
          if (insideStorage(absolute) || insideStorage(canonical)) throw new Error('不能把库内部文件当作本地 PDF')
          pathForRead = canonical
          inspected = await inspectPdf(canonical)
        } else {
          pathForRead = rawPath
          inspected = await inspectPdf(rawPath)
        }
      } catch (error) {
        const name = typeof item.pdfName === 'string' && item.pdfName !== ''
          ? item.pdfName : rawPath !== '' ? basename(rawPath) : '第 ' + (index + 1) + ' 篇'
        records.push({ paper: failedPaper({ pdfName: name, sourceType }, 'INVALID_PDF', '无法读取 PDF：' + errorText(error)) })
        continue
      }
      if (closed || exec.signal?.aborted) return failure('NOT_SUBMITTED', '解析未提交。')
      const id = inspected.hash
      if (seen.has(id)) continue
      seen.add(id)
      const current = store.get(id)
      if (current?.kind === 'bibliography') {
        records.push({ paper: failedPaper({ pdfName: current.pdfName ?? inspected.name, documentId: id, sourceType },
          'BIBLIOGRAPHY_ONLY', '这条记录只有书目信息，没有 PDF，不能解析。') })
        continue
      }
      if (current?.item?.trashed) {
        records.push({ paper: failedPaper({ pdfName: current.pdfName ?? inspected.name, documentId: id, sourceType },
          'TRASHED', '论文在回收站，请先还原。') })
        continue
      }
      if (current) {
        if (!current.readable) {
          records.push({ paper: failedPaper({ pdfName: current.pdfName ?? inspected.name, documentId: id, sourceType },
            'NOT_PARSED', '论文没有可读正文，请使用编号明确重解析。') })
          continue
        }
        records.push({ spec: { id, reuse: true, expected: current.version },
          receipt: receipt({ document: id, source: 'local', name: current.pdfName, status: 'ready' }, true, !files && items.length === 1) })
        continue
      }
      const sourceDir = sourceType === 'local' || sourceType === 'folder' ? dirname(resolve(rawPath)) : undefined
      const metadata = storedMetadata(item, sourceDir, sourceType)
      const name = inspected.name
      if (sourceDir) metadata.originalPdfName = basename(rawPath)
      const base = { pdfName: name, documentId: id, sourceType }
      try {
        const existing = tasks.checkOwner(id)
        if (existing && ['queued','running'].includes(existing.status)) {
          records.push({ paper: failedPaper(base, 'NOT_SUBMITTED', '已有解析任务，请等待完成。') })
          continue
        }
        stagePdf(store.root, pathForRead, id)
        records.push({ spec: { id, name, source: 'local', metadata } })
      } catch { records.push({ paper: failedPaper(base, 'INVALID_PDF', '原件已改变或无法保存。') }) }
    }
    if (closed || exec.signal?.aborted) return failure('NOT_SUBMITTED', '解析未提交。')
    const tracked = records.filter(record => record.spec)
    if (!tracked.some(record => !record.spec.reuse)) {
      if (tracked.length) store.attach(owner, tracked.map(record => record.spec.id), files?.collectionId)
      return combine(records, extraFailures)
    }
    const label = requestedTitle || (tracked.length === 1 ? '解析 ' + tracked[0].spec.name : `解析 ${tracked.length} 篇论文`)
    const batch = submitBatch(facade, owner, tracked.map(record => record.spec), label, files?.collectionId)
    if (batch.error) {
      if (batch.error.code === 'PENDING') return batch.error
      for (const record of tracked) {
        const { id: documentId, name: pdfName, source: sourceType } = record.spec
        record.paper = failedPaper({ documentId, pdfName, sourceType }, batch.error.code, batch.error.notice)
        delete record.receipt
      }
      return combine(records, extraFailures)
    }
    if (waitMs > 0) await waitFor(batch.done, waitMs, exec.signal)
    if (closed) return failure('CLOSED', '插件已关闭，请重开后查询任务 ' + batch.task)
    // One ordered lookup for the batch, not a cursor probe and a separate query per PDF.
    try {
      const rows = tasks.batch(batch.task, owner)?.items
      if (!rows || rows.length !== tracked.length) return queryFull(batch.task, owner)
      for (const [index, row] of rows.entries()) {
        if (!row.task) continue
        tracked[index].receipt = unsettled.has(row.task) ? query(row.task, owner, true)
          : receipt(row, true, !files && tracked.length === 1)
      }
    } catch { return { ...failure('PENDING', '请按任务编号核对，勿重复提交。'), taskId: batch.task } }
    return combine(records, extraFailures, batch.task)
  }

  function combine(records, extraFailures, taskId, exporting = false) {
    const receipts = records.flatMap(record => record.receipt ? [record.receipt] : [])
    if (receipts.some(row => row.code === 'PENDING')) {
      return { ...failure('PENDING', '任务状态未确认，请按任务编号核对，勿重复提交。'), taskId }
    }
    if (!records.length) return { ...failure('NO_PAPERS', '没有可解析的论文。'), failures: extraFailures }
    if (receipts.length === 1 && records.length === 1) {
      const answer = { ...receipts[0] }
      if (taskId) answer.taskId = taskId
      if (extraFailures.length) answer.failures = extraFailures
      return answer
    }

    const papers = []
    for (const record of records) {
      if (record.receipt) {
        for (const sourcePaper of record.receipt.papers ?? []) {
          const paper = { ...sourcePaper }
          if (record.receipt.taskId !== undefined) paper.taskId = record.receipt.taskId
          if (record.receipt.jobId !== undefined) paper.jobId = record.receipt.jobId
          if (paper.status === 'failed' && paper.code === undefined && record.receipt.code !== undefined) paper.code = record.receipt.code
          papers.push(paper)
        }
      } else if (record.paper) papers.push({ ...record.paper })
    }
    const ready = papers.filter(paper => paper.status === 'ready').length
    const pending = papers.filter(paper => paper.status === 'queued' || paper.status === 'running').length
    const failed = papers.filter(paper => paper.status === 'failed').length
    const waiting = pending > 0 || receipts.some(value => value.mode === 'queued' || value.code === 'PENDING')
    const ok = receipts.some(value => value.ok === true)
    const parts = ['批量解析：' + ready + ' 篇已就绪，' + pending + ' 篇处理中，' + failed + ' 篇失败']
    if (extraFailures.length > 0) parts.push(extraFailures.length + ' 条来源或登记失败')
    let notice = parts.join('；') + '。'
    if (waiting && exporting && !taskId) notice += '涉及不同作业，按每篇的 taskId 查询，job_kill 会取消其所属作业。'
    else if (waiting) notice += '用 taskId 查询整批或单篇；job_output 等待、job_kill 取消整批。'
    if (exporting) notice += '独立解析不入库，按篇查看 PDF 旁的输出和任务编号。'
    else if (ready) notice += '用 Paper_read 按编号读取目录或正文。'
    const answer = { ok, mode: waiting ? 'queued' : 'result', notice, papers }
    if (taskId) answer.taskId = taskId
    const jobId = receipts.find(value => value.jobId)?.jobId
    if (jobId && (!exporting || taskId)) answer.jobId = jobId
    if (extraFailures.length > 0) answer.failures = extraFailures
    if (!ok) answer.code = papers.find(paper => paper.code)?.code ?? receipts.find(value => value.code)?.code ?? 'NO_PAPERS'
    return answer
  }

  const schema = structuredClone(ANALYSIS_OUTPUT_SCHEMA)
  const properties = {
    source: { type: 'string', description: full
      ? '论文来源，每行一个：本地 PDF 绝对路径、文件夹、http(s) 链接、arXiv 编号或 DOI；也可传完整 documentId。' : '单个本地 PDF 绝对路径或完整 documentId。' },
    library: { type: 'boolean', description: full ? '默认入库。false 只接受本地 PDF 绝对路径，将 Markdown 和图片写到 PDF 旁，不入库。' : '仅支持 true，默认入库。' },
    reparse: { type: 'boolean', description: '仅对 documentId，明确重新提交库内 PDF。' },
    taskId: { type: 'string', description: '只查本会话的持久任务，不传 source。' },
    wait_ms: { type: 'number', description: '提交后最多等待 0–120000 毫秒，默认不等。' },
  }
  if (full) {
    properties.title = { type: 'string', description: '可选：给这批解析任务和后台作业的易读名称。' }
    Object.assign(schema.properties.papers.items.properties, {
      taskId: { type: 'string', description: '这一篇的持久解析任务编号。' },
      jobId: { type: 'string', description: '这一篇在当前宿主周期内的后台作业编号。' },
      code: { type: 'string', description: '这一篇失败时的机器可读原因。' },
    })
  }
  const tool = toolContract({
    name: 'Paper_analysis', timeoutMs: TOOL_TIMEOUT_MS,
    description: full
      ? '独立库：解析一篇或多篇论文并入库。source 可按行混用本地 PDF、文件夹、http(s)、arXiv 编号、DOI 与完整 documentId；已入库直接复用。新解析会向 MinerU 提交 PDF，可能计费。每批至多 500 篇，共用一个 jobId；整批和单篇均可按 taskId 查询。中断等待不取消后台解析，用 taskId 查进度、job_kill 取消对应作业。library=false 仅对点名的本地 PDF 绝对路径独立解析，写同目录 Markdown 与图片，不入库；不同的旧正文会备份。'
      : '独立库：解析一篇本地 PDF 并入库。新解析会向 MinerU 提交 PDF，可能计费。已入库默认返回。中断等待不取消解析；用 taskId 查进度，job_kill 取消当前作业。',
    parameters: { type: 'object', properties },
    output: { schema }, execute: full ? (args, exec) => executeFull(args, exec) : execute,
  })
  function resume() {
    if (!full || closed) return
    const facade = createJobFacade({ jobs: jobs(), bootNonce })
    if (!facade.available) return
    for (const row of tasks.resumable()) {
      const { owner, label, task, document: id, pid } = row
      submitJob(facade, owner, label, () => {
        tasks.transfer(task, pid, process.pid)
        return { task: row.batch, items: [{ ...row, id, expected: row.expected ?? undefined }] }
      }, (job, item) => run(job, item))
    }
  }
  return { tool, resume, standalone, retry, addFiles, reparse, async close() {
    closed = true
    const entries = [...live.values()]
    for (const entry of entries) entry.cancel()
    await Promise.allSettled(entries.map(entry => entry.done))
  } }
}
