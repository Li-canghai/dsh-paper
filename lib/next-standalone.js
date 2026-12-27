import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { inspectPdf } from './documents.js'
import { mirrorMarkdown } from './mirror-export.js'
import { MAX_PARSE_BATCH } from './next-batches.js'
import { PDF_MAX_BYTES } from './source-resolver.js'
import { stemOf } from './store-paths.js'
import { normalizeReference } from './tool-identity.js'

const output = row => join(dirname(row.path), stemOf(row.name) + '.md')
const key = path => process.platform === 'win32' ? path.toLowerCase() : path
const state = row => row.status === 'publishing' ? 'running' : row.status
const active = row => ['queued','running'].includes(state(row))
const problem = (status, message) => Object.assign(new Error(message), { status })

// Hash during list admission, then verify the exact bytes handed to the provider.
// A replaced file cannot silently be billed or receive another PDF's output.
async function checkPath(path, insideStorage) {
  if (!isAbsolute(path) || insideStorage(path) || basename(path).includes(':') || !/\.pdf$/i.test(path) || relative(path, await realpath(path))) {
    throw new Error('Invalid standalone path')
  }
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size > PDF_MAX_BYTES) throw new Error('Invalid standalone PDF')
  return info
}

async function verifiedBytes(row, insideStorage, signal) {
  const info = await checkPath(row.path, insideStorage)
  const file = await open(row.path, 'r')
  try {
    const current = await file.stat()
    if (current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size) throw new Error('PDF changed')
    const bytes = Buffer.allocUnsafe(info.size)
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset))
      if (!bytesRead) throw new Error('Short PDF')
      offset += bytesRead
    }
    if (createHash('sha256').update(bytes).digest('hex') !== row.digest) throw new Error('PDF changed')
    return bytes
  } finally { await file.close() }
}

export function standaloneAnalysis(store, { gate, parser, live, insideStorage, submit, facade, closed, waitFor, failure, combine }) {
  const queue = store.exportQueue
  const limits = { concurrency: gate.limit, submissionsPerMinute: parser?.submissionsPerMinute ?? 0 }
  const uncertain = new Set()
  function reconcile(rows) {
    let changed = false
    for (const row of rows) if (uncertain.has(row.task)) {
      if (active(row)) {
        queue.move(row.task, 'interrupted', '上次执行状态未确认，请核对输出后再重试。')
        changed = true
      }
      uncertain.delete(row.task)
    }
    return changed
  }
  function current(owner) {
    const rows = queue.list(owner)
    return reconcile(rows) ? queue.list(owner) : rows
  }
  function list(owner) {
    const items = current(owner).map(row => ({ id: row.id, pdfName: row.name, pdfPath: row.path,
      status: state(row), error: row.status === 'pending' ? '' : row.error ?? '', createdAt: row.created,
      updatedAt: row.updated, version: row.seq, taskId: row.task, cancellable: active(row) && row.status !== 'publishing' }))
    const done = queue.recent(owner).map(row => ({ id: row.id, pdfName: row.name, pdfPath: row.path, markdown: output(row), at: row.updated }))
    return { storageNext: true, items, done, limits }
  }
  async function add(owner, paths, signal) {
    if (paths.length > MAX_PARSE_BATCH) throw problem(413, '每批最多 500 篇。')
    const inputs = [], invalid = []
    for (const raw of paths) {
      if (closed() || signal?.aborted) throw problem(409, '本次未加入清单。')
      try {
        const name = normalizeReference(raw)
        if (!isAbsolute(name)) throw new Error('Absolute path required')
        const path = resolve(name)
        await checkPath(path, insideStorage)
        const file = await inspectPdf(path)
        inputs.push({ path, name: file.name, digest: file.hash, target: key(output({ path, name: file.name })) })
      } catch { invalid.push(`第 ${inputs.length + invalid.length + 1} 项：只接受存储目录外、无链接的本地 PDF 绝对路径（最多 256 MiB）。`) }
    }
    if (closed() || signal?.aborted) throw problem(409, '本次未加入清单。')
    const result = queue.add(owner, inputs)
    result.failures.push(...invalid)
    return result
  }

  function run(job, row) {
    const { task } = row
    const controller = new AbortController(), { signal } = controller
    let publishing = false, message = 'PDF 已改变或不可读，请移除后重新选择。'
    const done = gate.run(async () => {
      queue.move(task, 'running')
      message = '无法读取已有解析结果，未重新提交。'
      let bundle = store.markdownAssets(row.digest)
      if (!bundle) {
        message = 'PDF 已改变或不可读，请移除后重新选择。'
        const pdf = await verifiedBytes(row, insideStorage, signal)
        const beforeSubmit = () => {
          signal.throwIfAborted()
          if (!queue.running(task)) throw new Error('Export stopped')
        }
        beforeSubmit()
        message = '解析失败，请检查 MinerU 配置和网络。未自动重提。'
        const result = await parser({ pdf, pdfName: row.name, signal, beforeSubmit, settings: store.preference('settings').value,
          scratchRoot: join(store.root, 'sdk-output') })
        const images = new Map((result.images ?? []).map(image => [image.name, image.bytes]))
        bundle = { markdown: result.markdown, image: name => images.get(name) }
      }
      signal.throwIfAborted()
      message = '导出失败，请检查 PDF 是否变化、同名图片冲突和目录权限；重试前请核对输出。'
      await mirrorMarkdown({ targetRoot: dirname(row.path), stem: stemOf(row.name), bundle: { ...bundle, insideStorage, async claim() {
        await checkPath(row.path, insideStorage)
        if ((await inspectPdf(row.path)).hash !== row.digest) throw new Error('PDF changed')
        signal.throwIfAborted()
        // Only this transition authorizes external publication. Cancellation cannot
        // win after it; a crash here is reported as interrupted, never auto-replayed.
        queue.move(task, 'publishing')
        publishing = true
      } } })
      queue.move(task, 'ready')
      return { status: 'completed', result: JSON.stringify({ taskId: task, markdownPath: output(row) }) }
    }, signal).catch(error => {
      try {
        const [attempt] = queue.lookup(row.owner, task)
        if (attempt?.status === 'ready') return { status: 'completed', result: JSON.stringify({ taskId: task, markdownPath: output(row) }) }
        const cancelled = attempt?.status === 'cancelled' || (signal.aborted && !publishing && !closed())
        if (attempt && active(attempt)) {
          const interrupted = closed() || error?.code === 'JOURNAL_COMMIT_PENDING'
          queue.move(task, cancelled ? 'cancelled' : interrupted ? 'interrupted' : 'failed',
            cancelled ? '已取消' : interrupted ? '执行中断，未自动重提。' : message)
        }
        return { status: cancelled ? 'killed' : 'failed', detail: cancelled ? '已取消' : message }
      } catch {
        uncertain.add(task)
        return { status: 'failed', detail: '状态未确认，请按任务编号核对，勿重复提交。' }
      }
    }).finally(() => live.delete(task))
    const entry = { task, jobId: job.id, done, cancel: () => { if (!publishing) controller.abort() } }
    live.set(task, entry)
    return entry
  }
  function start(owner, rows, title) {
    const label = title || `独立解析 ${rows.length} 篇`
    return submit(facade(), owner, label, () => queue.begin(owner, label, rows), run, uncertain)
  }
  function remove(owner, id, version) {
    const row = current(owner).find(row => row.id === id)
    if (!row || (version !== undefined && version !== row.seq)) return false
    if (row.status === 'publishing') throw problem(409, '已开始写入文件，不能移除。')
    if (active(row)) {
      queue.move(row.task, 'cancelled', '已移除')
      live.get(row.task)?.cancel()
    } else queue.remove(owner, row)
    return true
  }
  function launch(owner, retry, { id, targets }) {
    let rows = current(owner).filter(row => retry ? ['failed','interrupted'].includes(row.status) : row.status === 'pending')
    if (id !== undefined) rows = rows.filter(row => row.id === id)
    if (targets !== undefined) {
      if (!Array.isArray(targets) || !targets.length || targets.length > MAX_PARSE_BATCH) throw problem(400, '清单目标无效。')
      const requested = new Map(targets.map(item => [item?.id, item?.version]))
      rows = rows.filter(row => requested.get(row.id) === row.seq)
      if (rows.length !== targets.length) throw problem(409, '清单已变化，请刷新后再试。')
    }
    const counts = retry ? { queued: rows.length } : { started: rows.length }
    if (!rows.length) return counts
    const batch = start(owner, rows)
    return batch.error ? { error: batch.error } : { ...counts, taskId: batch.task, jobId: batch.jobId }
  }
  function receipt(row) {
    const pending = active(row), ok = pending || row.status === 'ready'
    const paper = { pdfName: row.name, pdfPath: row.path, sourceType: 'file', status: ok ? state(row) : 'failed' }
    if (row.status === 'ready') paper.markdownPath = output(row)
    if (!ok) paper.error = row.error || '独立解析未完成。'
    const jobId = pending && live.get(row.task)?.jobId
    return { ok, papers: [paper], taskId: row.task, mode: pending ? 'queued' : 'result',
      notice: pending ? '独立解析处理中，按 taskId 查询。' : ok ? '已导出到 PDF 旁，未入库。' : paper.error,
      ...(jobId && { jobId }), ...(!ok && { code: 'PARSE_' + row.status.toUpperCase() }) }
  }
  function lookup(owner, task) {
    const rows = queue.lookup(owner, task)
    return reconcile(rows) ? queue.lookup(owner, task) : rows
  }
  function query(owner, task) {
    const rows = lookup(owner, task)
    if (rows.length) return combine(rows.map(row => ({ receipt: receipt(row) })), [], task, true)
  }
  async function execute(owner, lines, title, wait, signal) {
    let result
    try { result = await add(owner, lines, signal) } catch (error) {
      return failure(error?.code === 'JOURNAL_COMMIT_PENDING' ? 'PENDING' : 'NOT_SUBMITTED', '未开始解析，请核对独立清单。')
    }
    const { selected, failures } = result
    if (!selected.length) return { ...failure('UNSUPPORTED', '没有可独立解析的本地 PDF。'), failures }
    const pending = selected.filter(row => row.status === 'pending')
    const batch = pending.length ? start(owner, pending, title) : null
    if (batch?.error) return batch.error
    const byId = new Map(batch?.items.map(item => [item.id, item.task]))
    const tasks = selected.map(row => byId.get(row.id) ?? row.task)
    if (wait) await waitFor(Promise.all(tasks.map(task => live.get(task)?.done)), wait, signal)
    if (closed()) return { ...failure('CLOSED', '重开库后按任务编号核对。'), taskId: batch?.task ?? tasks[0] }
    try {
      let rows = queue.byTasks(owner, tasks)
      if (reconcile(rows)) rows = queue.byTasks(owner, tasks)
      const records = rows.map(row => ({ receipt: receipt(row) }))
      const sameBatch = rows.every(row => row.batch === rows[0].batch)
      return combine(records, failures, sameBatch ? batch?.task : undefined, true)
    } catch { return { ...failure('PENDING', '请按任务编号核对，勿重复提交。'), taskId: batch?.task ?? tasks[0] } }
  }
  return { list, add, remove, launch, execute, query, lookup }
}
