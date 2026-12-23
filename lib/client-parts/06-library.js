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
