// Server-side library pagination. This source module has no browser-only dependencies.
// The LibraryView socket is `scope`; null sort keeps the host library's persisted sort.

export function libraryPageUrl(scope = {}, { allIds = false, sessionId = '' } = {}) {
  const selection = scope.selection ?? { kind: 'view', name: 'all' }
  const status = scope.status ?? scope.statusFilter ?? ''
  const tags = scope.tags ?? scope.tagFilters ?? []
  const page = allIds ? { allIds: '1' } : {
    page: '1',
    limit: Number.isInteger(scope.limit) && scope.limit >= 0 ? scope.limit : 50,
    offset: Number.isInteger(scope.offset) && scope.offset >= 0 ? scope.offset : 0,
  }
  // URLSearchParams preserves the query verbatim, including intentional spaces.
  return '/library?' + new URLSearchParams({
    ...(sessionId ? { sessionId } : {}),
    ...page,
    selection: JSON.stringify(selection),
    status,
    tags: JSON.stringify(tags),
    query: scope.query ?? '',
    ...(scope.sort ? { sort: scope.sort } : {}),
  })
}

/**
 * Owns the page request queue and the unbounded matching-scope cache.
 *
 * `load` coalesces filter changes to the latest queued scope. An obsolete in-flight
 * response is never committed. `loadBatch` always fetches every match with allIds=1,
 * not a larger page; its exact-scope cache may be invalidated after a mutation.
 */
export function createLibraryPageLoader({
  api,
  sessionId = '',
  onPage = () => {},
  onLoading = () => {},
  onError = () => {},
} = {}) {
  const batchCache = new Map()
  let sequence = 0
  let committed = 0
  let running = null
  let pending = null
  let loading = false
  let stopped = false
  const settlements = new Map()

  function settle(ticket) {
    const resolve = settlements.get(ticket)
    if (resolve === undefined) return
    settlements.delete(ticket)
    resolve({ stale: ticket !== sequence || committed < ticket })
  }

  function request(scope, allIds) {
    return api(libraryPageUrl(scope, { allIds, sessionId }))
  }

  function publish(scope, result) {
    const { items = [], injectedIds, ...rest } = result ?? {}
    // Do not filter, sort, derive totals, or rebuild facets from the current page.
    const snapshot = { ...rest, items }
    onPage({ scope, snapshot, injectedIds: Array.isArray(injectedIds) ? injectedIds : [] })
  }

  function settleLoading() {
    const next = !stopped && (running !== null || pending !== null)
    if (next !== loading) {
      loading = next
      onLoading(loading)
    }
  }

  async function drain() {
    while (!stopped && pending !== null) {
      const { scope, ticket } = pending
      pending = null
      try {
        const result = await request(scope, false)
        if (!stopped && ticket === sequence) {
          committed = ticket
          publish(scope, result)
        }
      } catch (error) {
        if (!stopped && ticket === sequence) onError(error, scope)
      }
      settle(ticket)
    }
  }

  function drive() {
    if (stopped) return Promise.resolve()
    if (running === null) {
      running = (async () => {
        try {
          // 🔴 循环到**真的没有待办**为止。只跑一次 `drain()` 有窗口期：
          // drain 返回、`running = null` 之前，新的 `load()` 已经把 pending 设好并调了
          // drive() —— 那时 running 仍非 null，drive 直接返回旧 Promise，新的 pending
          // 就再也没人消费，那次 load 永远不 settle。
          // 实测：第二次 load() 起永久挂起（首次加载能过，所以只测一次发现不了）。
          for (;;) {
            await drain()
            if (stopped || pending === null) break
          }
        } finally {
          running = null
          settleLoading()
          // 收尾时若又攒下新的 pending（在 finally 前一刻到达），再驱动一轮。
          if (!stopped && pending !== null) void drive()
        }
      })()
      settleLoading()
    }
    return running
  }

  function load(scope) {
    if (stopped) return Promise.resolve({ stale: true })
    const ticket = ++sequence
    pending = { scope, ticket }
    const finished = new Promise(resolve => settlements.set(ticket, resolve))
    for (const older of settlements.keys()) {
      if (older < ticket) settle(older)
    }
    drive()
    return finished
  }

  async function loadBatch(scope, { refresh = false } = {}) {
    const key = JSON.stringify([scope, sessionId])
    if (refresh) batchCache.delete(key)
    if (batchCache.has(key)) return batchCache.get(key)
    const result = await request(scope, true)
    const { items = [], ...rest } = result ?? {}
    const snapshot = { ...rest, items }
    batchCache.set(key, snapshot)
    return snapshot
  }

  function invalidateBatch() {
    batchCache.clear()
  }

  function dispose() {
    stopped = true
    sequence += 1
    pending = null
    batchCache.clear()
    for (const ticket of [...settlements.keys()]) settle(ticket)
    settleLoading()
  }

  return { load, loadBatch, invalidateBatch, dispose }
}

/** Read the host-provided counts; page rows cannot supply unfiltered totals. */
export function libraryFacetCounts(snapshot) {
  const counts = snapshot?.counts ?? {}
  return {
    all: counts.all ?? 0,
    unread: counts.unread ?? 0,
    reading: counts.reading ?? 0,
    read: counts.read ?? 0,
    starred: counts.starred ?? 0,
    trashed: counts.trashed ?? 0,
  }
}

export function libraryFacetRecent(snapshot) {
  return Array.isArray(snapshot?.recent) ? snapshot.recent.slice(0, 8) : []
}

export function libraryFacetTags(snapshot) {
  return Array.isArray(snapshot?.tags)
    ? snapshot.tags.filter(row => row && typeof row.tag === 'string' && Number.isFinite(row.count) && row.count >= 0)
    : []
}

/**
 * Decide the next adjacent page request from the latest viewport, not from the
 * direction a gesture started in. The caller re-runs this after every response,
 * so reversing during an in-flight request (or a slow first response) immediately
 * changes what is fetched next. A request may cover several 50-row pages at once,
 * which fills the prefetch runway without serialising one round-trip per page.
 */
export function libraryPrefetchPlan({
  offset = 0, count = 0, total = 0, top = 0, viewH = 0, direction = 1,
  rowHeight = 28, pageSize = 50, triggerPx = 1400, maxRequest = 400,
} = {}) {
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const loaded = Math.max(0, Math.floor(Number(count) || 0))
  const size = Math.max(1, Math.floor(Number(total) || 0))
  const scrollTop = Math.max(0, Number(top) || 0)
  const height = Math.max(0, Number(viewH) || 0)
  const row = Math.max(1, Number(rowHeight) || 28)
  const page = Math.max(1, Math.floor(Number(pageSize) || 50))
  const trigger = Math.max(0, Number(triggerPx) || 0)
  const cap = Math.max(page, Math.floor(Number(maxRequest) || 400))
  if (loaded === 0) return null
  if (direction >= 0) {
    if (start + loaded >= size) return null
    const gap = (start + loaded) * row - (scrollTop + height)
    if (gap > trigger) return null
    const missingRows = Math.ceil(Math.max(0, trigger - gap) / row)
    const wanted = Math.ceil(Math.max(page, missingRows) / page) * page
    const limit = Math.min(wanted, cap, size - (start + loaded))
    return limit > 0 ? { direction: 1, offset: start + loaded, limit } : null
  }
  if (start <= 0) return null
  const gap = scrollTop - start * row
  if (gap > trigger) return null
  const missingRows = Math.ceil(Math.max(0, trigger - gap) / row)
  const wanted = Math.ceil(Math.max(page, missingRows) / page) * page
  const limit = Math.min(wanted, cap, start)
  return limit > 0 ? { direction: -1, offset: start - limit, limit } : null
}

/**
 * Trim only whole pages far outside the viewport after scrolling settles.
 * Keeping the trigger runway on BOTH sides is deliberate: a quick flick back in
 * the opposite direction must not immediately discard the rows it is about to
 * need (and then fetch them again). One page always remains mounted.
 */
export function libraryWindowTrim({
  offset = 0, count = 0, top = 0, viewH = 0,
  rowHeight = 28, pageSize = 50, overscanItems = 50,
} = {}) {
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const loaded = Math.max(0, Math.floor(Number(count) || 0))
  const row = Math.max(1, Number(rowHeight) || 28)
  const page = Math.max(1, Math.floor(Number(pageSize) || 50))
  const keep = Math.max(0, Math.floor(Number(overscanItems) || 0))
  if (loaded <= page) return { offset: start, count: loaded, droppedHead: 0, droppedTail: 0 }
  const scrollTop = Math.max(0, Number(top) || 0)
  const firstVisible = Math.floor(scrollTop / row)
  const endVisible = Math.ceil((scrollTop + Math.max(0, Number(viewH) || 0)) / row)
  const headBudget = Math.floor((loaded - page) / page) * page
  const headWanted = Math.floor(Math.max(0, firstVisible - start - keep) / page) * page
  const droppedHead = Math.min(headBudget, headWanted)
  const newStart = start + droppedHead
  const afterHead = loaded - droppedHead
  const tailBudget = Math.floor((afterHead - page) / page) * page
  const tailWanted = Math.floor(Math.max(0, newStart + afterHead - endVisible - keep) / page) * page
  const droppedTail = Math.min(tailBudget, tailWanted)
  return { offset: newStart, count: afterHead - droppedTail, droppedHead, droppedTail }
}

/**
 * Keep the same mounted rows under the viewport when a previous page is inserted
 * above them (native scroll anchoring is disabled on the list). If the viewport
 * was already in the leading spacer, leave scrollTop alone so the arriving rows
 * fill that position instead of pushing the user further down.
 */
export function libraryScrollTopAfterPrepend({
  scrollTop = 0, previousOffset = 0, nextOffset = 0, rowHeight = 28,
} = {}) {
  const current = Math.max(0, Number(scrollTop) || 0)
  const before = Math.max(0, Math.floor(Number(previousOffset) || 0))
  const after = Math.max(0, Math.floor(Number(nextOffset) || 0))
  const inserted = before - after
  const row = Math.max(1, Number(rowHeight) || 28)
  if (inserted <= 0 || current < before * row) return current
  return current + inserted * row
}
