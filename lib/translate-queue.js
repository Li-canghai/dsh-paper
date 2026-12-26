/**
 * 翻译队列引擎：按并发调度批次，支持暂停/继续/取消/失败重试与进度上报。
 *
 * 队列只管调度（并发上限、暂停、abort、重试、进度），真正的翻译动作由注入的
 * runBatch(batch, ctx) 回调完成 —— 因此本模块与 translate.js 解耦，可作为宿主级
 * 共享执行器复用。同一 taskId 同时只允许一个驱动。
 */

/** 批次状态取值 */
const PENDING = 'pending'
const RUNNING = 'running'
const COMPLETED = 'completed'
const FAILED = 'failed'
const CANCELLED = 'cancelled'

/** 正整数校验：非法值直接抛错，不静默回落 */
function assertPositiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(label + ' 必须是正整数，收到 ' + JSON.stringify(value))
  }
  return value
}

/** 把任意抛出物/失败值折成可读文案 */
function toErrorText(error) {
  if (error === undefined || error === null) return ''
  if (error instanceof Error) return error.message
  return String(error)
}

/** 手动可控的 promise（用于给调用方返回结算结果） */
function createDeferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

/**
 * 建一个翻译队列。
 * @param {object} options
 * @param {number} [options.concurrency=2] 并发上限（正整数）
 * @param {Function} options.runBatch 必填：(batch, ctx) => Promise<{ ok: boolean, error?: string }>
 * @param {Function} [options.onProgress] 每批结束时回调一次，抛错被忽略
 * @param {Function} [options.now] 可注入时钟，默认 Date.now
 */
export function createTranslateQueue(options = {}) {
  const runBatch = options.runBatch
  const onProgress = options.onProgress
  if (typeof runBatch !== 'function') {
    throw new TypeError('createTranslateQueue 需要 runBatch 回调')
  }
  if (onProgress !== undefined && typeof onProgress !== 'function') {
    throw new TypeError('onProgress 必须是函数')
  }
  const now = options.now === undefined ? () => Date.now() : options.now
  if (typeof now !== 'function') {
    throw new TypeError('now 必须是函数')
  }

  let concurrency = assertPositiveInteger(
    options.concurrency === undefined ? 2 : options.concurrency,
    'concurrency'
  )

  /** taskId -> 任务记录 */
  const tasks = new Map()
  /** 全局刹车（D70）：置上后不再发起任何新批次，在飞的正常收尾。 */
  let globalPaused = false
  /**
   * 已结算任务的轻量登记：只存计数/布尔标量，绝不保留完整 Task、deferred 或批次引用。
   * taskId 就是 documentId，可按已翻译过的文档数增长，但每条是固定小记录。
   */
  const settledMeta = new Map()

  function createTask(taskId, batches, taskOptions) {
    // 任务级并发覆盖：给了就校验，没给就用全局值
    const limit = taskOptions && taskOptions.concurrency !== undefined
      ? assertPositiveInteger(taskOptions.concurrency, 'concurrency')
      : null
    const timestamp = now()
    return {
      taskId,
      batches,
      limit,
      states: batches.map(() => PENDING),
      results: new Array(batches.length),
      attempts: batches.map(() => 0),
      running: new Set(),
      paused: false,
      cancelled: false,
      cancelReason: null,
      settled: false,
      deferred: createDeferred(),
      createdAt: timestamp,
      updatedAt: timestamp,
      controller: new AbortController()
    }
  }

  function taskNotFound(taskId, action) {
    return new Error('找不到任务 ' + taskId + '（' + action + '）')
  }

  function countState(task, state) {
    let total = 0
    for (const item of task.states) {
      if (item === state) total += 1
    }
    return total
  }

  function collectResults(task) {
    // 结果按下标放、取出时排一次序，保证与 batch 原始下标一致
    return task.results.filter(Boolean).sort((a, b) => a.index - b.index)
  }

  function summarize(task) {
    return {
      taskId: task.taskId,
      completed: countState(task, COMPLETED),
      failed: countState(task, FAILED),
      cancelled: task.cancelled,
      results: collectResults(task)
    }
  }

  function runningCount() {
    let total = 0
    for (const task of tasks.values()) {
      total += task.running.size
    }
    return total
  }

  function emitProgress(task, index, ok, error) {
    if (onProgress === undefined) return
    const event = {
      taskId: task.taskId,
      index,
      ok,
      completed: countState(task, COMPLETED),
      failed: countState(task, FAILED),
      total: task.batches.length
    }
    if (error !== undefined) event.error = error
    try {
      onProgress(event)
    } catch {
      // 进度回调抛错不得影响队列
    }
  }

  function finishBatch(task, index, result, aborted) {
    if (!task.running.has(index)) return
    task.running.delete(index)
    task.updatedAt = now()

    const ok = Boolean(result && result.ok === true)
    const message = toErrorText(result && result.error)
    let status
    let error
    if (ok) {
      // 只要回调说成功就算完成 —— 即便此刻已经 abort，成果也不丢
      status = COMPLETED
    } else if (aborted) {
      // 因 abort 收尾：记 cancelled，不污染失败清单
      status = CANCELLED
      error = message || task.cancelReason || '已取消'
    } else {
      status = FAILED
      error = message || '批次执行失败'
    }

    task.states[index] = status
    const entry = {
      index,
      batch: task.batches[index],
      ok: status === COMPLETED,
      status
    }
    if (status !== COMPLETED) entry.error = error
    task.results[index] = entry

    emitProgress(task, index, entry.ok, status === COMPLETED ? undefined : error)
    schedule()
    maybeSettle(task)
  }

  function startBatch(task, index) {
    const signal = task.controller.signal
    task.states[index] = RUNNING
    task.running.add(index)
    task.attempts[index] += 1
    task.updatedAt = now()

    const ctx = { taskId: task.taskId, index, signal, attempt: task.attempts[index] }
    let call
    try {
      call = runBatch(task.batches[index], ctx)
    } catch (error) {
      // 同步抛错等价于该批失败，走异步结算避免重入调度
      call = Promise.reject(error)
    }
    Promise.resolve(call).then(
      (result) => finishBatch(task, index, result, signal.aborted),
      (error) => finishBatch(task, index, { ok: false, error: toErrorText(error) }, signal.aborted)
    )
  }

  function takePending(task) {
    for (let i = 0; i < task.states.length; i += 1) {
      if (task.states[i] === PENDING) return i
    }
    return -1
  }

  /** 按当前并发放行待跑批次；暂停/取消的任务不参与调度 */
  function schedule() {
    for (;;) {
      let started = false
      // 🔴 全局刹车（D70）：置上之后一个批次都不再发起，在飞的照常收尾。
      // 自动翻译默认开 ⇒ 一次文件夹扫描能留下几十个任务，单篇暂停不可用。
      if (!globalPaused) {
        for (const task of tasks.values()) {
          if (task.cancelled || task.paused) continue
          const limit = task.limit === null ? concurrency : Math.min(task.limit, concurrency)
          while (task.running.size < limit && runningCount() < concurrency) {
            const index = takePending(task)
            if (index === -1) break
            startBatch(task, index)
            started = true
          }
        }
      }
      if (!started) return
    }
  }

  /**
   * 结算 + **终态释放**。
   *
   * 🔴 两件事必须分开：结算是「这一个任务的活干完了」，释放是「taskId 退出活动表」。
   * 合并在一起（只在 `!paused` 时释放）会留下一个死锁：暂停 → 最后一批自己跑完 →
   * 结算了但仍留在 `tasks` 里；再 resume 时 `maybeSettle` 一看 `settled` 就 return，
   * 于是那个 taskId 永远在活动表里，`has()` 恒为真，同一篇论文再点翻译直接被
   * 「已在队列中」挡住（实测：暂停收尾后无法重新入队）。
   */
  function maybeSettle(task) {
    if (!task.settled) {
      if (task.running.size > 0) return
      // 取消后不再等剩余批次；未取消时必须没有待跑批次才算跑完
      if (!task.cancelled && task.states.some((state) => state === PENDING)) return
      task.settled = true
      task.deferred.resolve(summarize(task))
    }
    release(task)
  }

  /**
   * 把任务从活动表里摘掉，只把标量计数登记到 settledMeta；不再保存 Task、deferred.promise
   * 或其 resolved 的 results/batches。taskId 就是 documentId，摘掉后同一篇才可重新入队。
   * 幂等：旧回调的重复 release 不得覆盖现有登记。
   */
  function release(task) {
    if (tasks.get(task.taskId) !== task) return
    const meta = {
      total: task.states.length,
      completed: countState(task, COMPLETED),
      failed: countState(task, FAILED),
      pending: countState(task, PENDING),
      running: 0,
      paused: task.paused,
      cancelled: task.cancelled,
      cancelReason: task.cancelReason
    }
    tasks.delete(task.taskId)
    settledMeta.set(task.taskId, meta)
  }

  function enqueue(taskId, batches, taskOptions) {
    if (tasks.has(taskId)) {
      throw new Error('任务 ' + taskId + ' 已在队列中，不能重复入队')
    }
    if (!Array.isArray(batches)) {
      throw new TypeError('batches 必须是数组')
    }
    const task = createTask(taskId, batches, taskOptions)
    tasks.set(taskId, task)
    schedule()
    maybeSettle(task)
    return task.deferred.promise
  }

  /** 暂停：不再发起新批次，已在飞的那批正常收尾（不 abort） */
  function pause(taskId) {
    const task = tasks.get(taskId)
    if (task !== undefined) {
      if (task.cancelled) throw new Error('任务 ' + taskId + ' 已取消，无法暂停')
      task.paused = true
      task.updatedAt = now()
      return
    }
    const meta = settledMeta.get(taskId)
    if (meta === undefined) throw taskNotFound(taskId, 'pause')
    if (meta.cancelled) throw new Error('任务 ' + taskId + ' 已取消，无法暂停')
    meta.paused = true
  }

  /** 继续：从断点接着跑未完成的批次 */
  function resume(taskId) {
    const task = tasks.get(taskId)
    if (task !== undefined) {
      if (task.cancelled) throw new Error('任务 ' + taskId + ' 已取消，无法继续')
      task.paused = false
      task.updatedAt = now()
      schedule()
      // 暂停期间最后一批自己跑完的那种任务已经结算，但还没退出活动表（见 maybeSettle）：
      // 这里补一次，让它真正释放，否则这个 documentId 再也入不了队。
      maybeSettle(task)
      return
    }
    const meta = settledMeta.get(taskId)
    if (meta === undefined) throw taskNotFound(taskId, 'resume')
    if (meta.cancelled) throw new Error('任务 ' + taskId + ' 已取消，无法继续')
    meta.paused = false
  }

  /** 取消：abort 在飞批次，未跑的批次立即记为 cancelled；返回该任务的结算 promise */
  function cancel(taskId, reason) {
    const task = tasks.get(taskId)
    if (task === undefined) {
      const meta = settledMeta.get(taskId)
      if (meta === undefined) throw taskNotFound(taskId, 'cancel')
      return Promise.resolve({
        taskId,
        total: meta.total,
        completed: meta.completed,
        failed: meta.failed,
        cancelled: meta.cancelled
      })
    }
    if (task.cancelled) return task.deferred.promise
    // 已经结算且没有在飞批次的，取消不再改变任何状态
    if (task.settled && task.running.size === 0) return task.deferred.promise

    task.cancelled = true
    task.cancelReason = reason === undefined || reason === null ? null : String(reason)
    for (let i = 0; i < task.states.length; i += 1) {
      if (task.states[i] !== PENDING) continue
      task.states[i] = CANCELLED
      task.results[i] = {
        index: i,
        batch: task.batches[i],
        ok: false,
        status: CANCELLED,
        error: task.cancelReason || '已取消'
      }
    }
    task.updatedAt = now()
    task.controller.abort(task.cancelReason ? new Error(task.cancelReason) : undefined)
    maybeSettle(task)
    return task.deferred.promise
  }

  function stats(taskId) {
    const task = tasks.get(taskId)
    if (task !== undefined) {
      let pending = 0
      for (const state of task.states) {
        if (state === PENDING) pending += 1
      }
      return {
        total: task.states.length,
        completed: countState(task, COMPLETED),
        failed: countState(task, FAILED),
        running: task.running.size,
        pending,
        paused: task.paused,
        cancelled: task.cancelled
      }
    }
    const meta = settledMeta.get(taskId)
    if (meta === undefined) return null
    return {
      total: meta.total,
      completed: meta.completed,
      failed: meta.failed,
      running: 0,
      pending: meta.pending,
      paused: meta.paused,
      cancelled: meta.cancelled
    }
  }

  return {
    enqueue,
    pause,
    resume,
    cancel,
    stats,
    runningCount,
    /** 全局刹车（D70）。不给 documentId 时侧栏与脚本都走这一条。 */
    pauseAll() { globalPaused = true },
    resumeAll() { globalPaused = false; schedule() },
    isPaused() { return globalPaused },
    /** 当前仍被队列跟踪的 taskId（全局取消要用；已结算摘掉的不在其中）。 */
    trackedIds() { return [...tasks.keys()] },
    /**
     * 这个 taskId 是不是**正在队列里**（含暂停中）。
     *
     * 🔴 与 enqueue 的重复检查**同一判据**（tasks 表），所以调用方据此预判就能避免
     * "先建任务记录、再被 enqueue 拒绝"——那条记录会以 failed 收场，把一篇正在正常翻译的
     * 论文在侧栏报成「需手动重试」（实测：同一篇留下 7 条这样的记录）。
     */
    has(taskId) { return tasks.has(taskId) },
  }
}
