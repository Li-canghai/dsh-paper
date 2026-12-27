import { setTimeout as delay } from 'node:timers/promises'
import { createConcurrencyGate } from './concurrency-gate.js'
import { translationScopeOf, validId } from './paper-preferences.js'
import { translationCount } from './next-translate.js'
import { TRANSLATION_LANGUAGES } from './translate-prompts.js'

const invalid = (message, status = 400) => { throw Object.assign(new Error(message), { status }) }
const isId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
const active = row => ['queued','running'].includes(row?.status)
const interrupted = '翻译已中断，已保存完成的批次。请核对后补译。'

// Only the admitting host holds dispatch rights. Neither opening a database nor
// restoring it reconstructs an executable queue from potentially billed requests.
export function translationService(store, { json, batchDocumentIds, translationOptions, modelOf, provider, render, warn }) {
  const tasks = store.translations, gate = createConcurrencyGate(4)
  const waiting = new Map(), running = new Map()
  let closed = false, wake, timer
  function resume() {
    for (const row of tasks.resume()) waiting.set(row.task, row)
    if (waiting.size) { gate.setLimit(store.preference('settings').value.translateConcurrency); schedule() }
  }
  tasks.recover()

  function stop(task, status, reason) {
    try {
      if (active(tasks.state(task))) tasks.end(task, status, reason)
    } catch { warn('翻译任务未能结算，请重新打开库核对。') }
  }

  async function run(row, controller) {
    const { signal } = controller, { task, id, owner, options } = row
    function check() {
      signal.throwIfAborted()
      const current = tasks.state(task)
      if (closed || current?.status !== 'running' || !current.valid) {
        controller.abort()
        signal.throwIfAborted()
      }
      return current.paused || current.stopped
    }
    async function proceed() {
      while (check()) await delay(150, undefined, { signal })
    }
    try {
      const host = provider() ?? {}
      if (typeof host.llm?.prepareCall !== 'function') return stop(task, 'failed', '未找到可用的翻译模型服务。')
      const item = store.get(id)
      // Do not hold a provider slot while this paper is paused behind another call.
      const admission = { async run(send) {
        for (;;) {
          await proceed()
          const release = await gate.acquire(signal)
          try { if (!check()) return await send() } finally { release() }
        }
      } }
      const result = await store.translate(id, { ...options, task: row, signal, sessionId: owner,
        llm: host.llm, attachments: host.attachments, renderPages: host.renderPages ?? render(item),
        concurrency: gate.limit, gate: admission, assertOwned: proceed, onStop: () => controller.abort(),
        wait: ms => delay(ms, undefined, { signal }),
        onMeter(usage) {
          // A failed ledger write must never look like a retryable provider error.
          try { tasks.meter(task, usage) } catch (error) { controller.abort(); throw error }
        },
      })
      if (result.stats.failed) stop(task, 'failed', `${result.stats.failed} 个块未译成功，请检查模型设置后补译。`)
      else stop(task, 'ready', '')
    } catch {
      stop(task, 'interrupted', interrupted)
    }
  }

  function pump() {
    if (closed) return
    clearTimeout(timer)
    try {
      let occupied = 0
      for (const [task, { controller }] of running) {
        const current = tasks.state(task)
        if (!active(current) || !current.valid) controller.abort()
        else if (!current.paused) occupied++
      }
      for (const [task, row] of waiting) {
        if (occupied >= gate.limit || running.size >= 8) break
        const current = tasks.state(task)
        if (!active(current)) { waiting.delete(task); continue }
        if (current.stopped) break
        if (current.paused) continue
        if (!current.valid) { waiting.delete(task); stop(task, 'interrupted', interrupted); continue }
        occupied++
        tasks.start(task)
        waiting.delete(task)
        const controller = new AbortController()
        const done = run(row, controller).finally(() => { running.delete(task); schedule() })
        running.set(task, { controller, done })
      }
    } catch { warn('未能核对翻译队列，暂不派发。') }
    // A peer can resume a paused queue or cancel a request. No idle library timer.
    if (waiting.size || running.size) timer = setTimeout(pump, 1000).unref()
  }
  function schedule() {
    if (!closed && !wake) wake = setImmediate(() => { wake = null; pump() })
  }

  async function enqueue(owner, body, mode, signal) {
    tasks.recover()
    const single = mode === 'single', retry = mode === 'retry'
    const { value: settings } = store.preference('settings')
    const defaults = translationOptions(single ? body : { scope: translationScopeOf(settings) }, settings)
    if (!TRANSLATION_LANGUAGES.some(entry => entry.code === defaults.targetLanguage)) invalid('翻译目标语言无效')
    const model = modelOf(settings) ?? {}, protocol = settings.translationProtocol
    const ids = retry ? tasks.retry(owner, body.documentId) : batchDocumentIds(body)
    if (ids.error) invalid(ids.error)
    const targets = retry ? ids : ids.ids.map(document => ({ document }))
    const items = [], failures = []
    let skipped = 0, unchanged = 0, blocks = 0, queued = 0
    for (const [index,target] of targets.entries()) {
      if (index) await new Promise(resolve => setImmediate(resolve))
      signal.throwIfAborted()
      if (closed) invalid('翻译服务已关闭', 409)
      const id = target.document
      if (!isId(id)) invalid('论文 ID 无效')
      if (active(store.parseTasks.checkOwner(id))) {
        if (single) invalid('论文正在解析，请稍后再翻译。', 409)
        skipped++; continue
      }
      const prior = tasks.latest(id)
      if (active(prior) || (retry && prior?.task !== target.task)) { skipped++; continue }
      const row = store.get(id)
      if (single && body.version !== undefined && body.version !== row?.version) invalid('论文已变更，请刷新。', 409)
      const saved = retry ? JSON.parse(target.options) : defaults
      const options = { scope: saved.scope, targetLanguage: saved.targetLanguage, batchPages: saved.batchPages,
        translateAll: single && saved.translateAll, incremental: true, model, protocol }
      let info
      if (row && !row.item.trashed && row.kind !== 'bibliography') {
        try {
          info = store.withReader(id, reader => ({ total: translationCount(reader, options),
            source: reader.sourceChange, expected: reader.version }))
        } catch { /* only return a stable, non-provider error */ }
      }
      if (!info || (retry && info.source !== target.source)) {
        const error = '论文不可读或原文已改变，请重新选择论文和翻译范围。'
        if (single) invalid(error, row ? 409 : 404)
        failures.push({ documentId: id, pdfName: row?.pdfName ?? '', error }); continue
      }
      if (!info.total) {
        unchanged++
        // Retire a stale failure without rewriting its original outcome.
        if (!retry) continue
      } else { blocks += info.total; queued++ }
      items.push({ id, ...info, options, previous: prior?.task })
    }
    let batch
    if (items.length) {
      signal.throwIfAborted()
      if (closed) invalid('翻译服务已关闭', 409)
      batch = tasks.begin(owner, items)
      gate.setLimit(settings.translateConcurrency)
      for (const row of batch.rows) if (row.total) waiting.set(row.task, { ...row, owner })
      schedule()
    }
    if (single) return batch ? { started: true, taskId: batch.task, jobId: batch.task, job: batch.task, blocks }
      : { started: false, reason: skipped ? 'already-queued' : 'already-translated' }
    return { scanned: targets.length, queued, blocks, unchanged, skipped, failures, taskId: batch?.task }
  }

  async function auto(owner, id, signal) {
    const skip = reason => ({ started: false, reason })
    try {
      if (closed || !validId(owner) || !isId(id)) return skip('unavailable')
      const settings = store.preference('settings').value
      if (!settings.translationAuto) return skip('auto-off')
      const prior = tasks.latest(id)
      if (active(prior)) return skip('already-queued')
      if (prior && prior.status !== 'ready') return skip('manual-retry')
      if (typeof provider()?.llm?.prepareCall !== 'function') return skip('no-llm')
      return await enqueue(owner, { documentId: id, scope: translationScopeOf(settings) }, 'single', signal)
    } catch { return skip('unavailable') }
  }

  async function http(request, url, path, body) {
    if (path === '/usage') {
      const id = url.searchParams.get('documentId') ?? ''
      if (id && !isId(id)) invalid('论文 ID 无效')
      return json(tasks.usage(id))
    }
    const { documentId, sessionId } = body
    if (!validId(sessionId)) invalid('会话 ID 无效')
    if (documentId !== undefined && !isId(documentId)) invalid('论文 ID 无效')
    if (path === '/open') {
      if (!documentId || !store.get(documentId)) invalid('论文不存在', 404)
      return json({ opened: true, translation: await auto(sessionId, documentId, request.signal) })
    }
    if (path === '/translate') {
      if (!documentId || body.documentIds !== undefined) invalid('请指定一篇论文')
      return json(await enqueue(sessionId, body, 'single', request.signal))
    }
    if (path === '/translate-batch' || path === '/translate-retry') {
      return json(await enqueue(sessionId, body, path === '/translate-retry' ? 'retry' : 'batch', request.signal), 202)
    }
    if (body.jobId !== undefined && (!documentId || !validId(body.jobId))) invalid('请指定翻译任务对应的论文')
    const command = path.slice('/translate-'.length)
    const task = tasks.control(command, documentId, sessionId, body.jobId)
    pump()
    const { translationPaused: paused, translationQueue } = tasks.panel(sessionId)
    return json({ state: task ? tasks.lookup(sessionId, task)[0] : null, paused, running: translationQueue.running })
  }
  async function close() {
    closed = true
    clearTimeout(timer); clearImmediate(wake)
    for (const task of waiting.keys()) {
      if (tasks.state(task)?.status === 'queued') tasks.transfer([task], process.pid, -1)
    }
    waiting.clear()
    for (const { controller } of running.values()) controller.abort()
    await Promise.all([...running.values()].map(item => item.done))
  }
  return { http, close, auto, gate, resume }
}
