import assert from 'node:assert/strict'
import test from 'node:test'

import { createLibraryPageLoader, libraryPageUrl, libraryPrefetchPlan, libraryWindowTrim, libraryScrollTopAfterPrepend } from '../lib/client-parts/06-library.js'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
const paper = (id, extra = {}) => ({ documentId: id, pdfName: `${id[0]}.pdf`, item: { trashed: false, status: 'unread', ...extra } })
const queryOf = path => Object.fromEntries(new URL('http://paper.test' + path).searchParams)
const settle = () => new Promise(resolve => setImmediate(resolve))
const scope = (extra = {}) => ({
  selection: { kind: 'view', name: 'all' }, status: '', tags: [], query: '', sort: null, ...extra,
})

const FACETS = {
  counts: { all: 91, unread: 40, reading: 30, read: 20, starred: 8, trashed: 3 },
  recent: [paper(B, { lastOpened: '2026-10-05T00:00:00.000Z' })],
  tags: [{ tag: '统计', count: 19 }],
}

test('page=1 requests only the current scope and keeps host page/facets distinct', async () => {
  const calls = []
  const pages = []
  const source = scope({ selection: { kind: 'collection', name: '统计' }, status: 'reading', tags: ['机器学习', '待读'], query: ' language model ', sort: 'title' })
  const loader = createLibraryPageLoader({
    sessionId: 'session-1',
    api: async path => {
      calls.push(path)
      return { library: { sort: 'added' }, items: [paper(A)], total: 91, ...FACETS, injectedIds: [A] }
    },
    onPage: result => pages.push(result),
  })
  const outcome = await loader.load(source)
  const request = queryOf(calls[0])
  assert.equal(request.page, '1')
  assert.equal(request.sessionId, 'session-1')
  assert.deepEqual(JSON.parse(request.selection), source.selection)
  assert.equal(request.status, 'reading')
  assert.deepEqual(JSON.parse(request.tags), source.tags)
  assert.equal(request.query, ' language model ')
  assert.equal(request.sort, 'title')
  assert.equal(request.limit, '50')
  assert.equal(request.offset, '0')
  assert.equal(request.allIds, undefined)
  assert.equal(outcome.stale, false)
  assert.equal(pages.length, 1)
  assert.deepEqual(pages[0].snapshot.items.map(row => row.documentId), [A], 'the page is the only list response')
  assert.equal(pages[0].snapshot.total, 91, 'the whole matching total is not the page length')
  assert.deepEqual(pages[0].snapshot.counts, FACETS.counts, 'left-side facets do not count this one row')
  assert.deepEqual(pages[0].snapshot.recent.map(row => row.documentId), [B], 'recent is not derived from the page')
  assert.deepEqual(pages[0].snapshot.tags, FACETS.tags, 'tag choices are the host facets')
  assert.deepEqual(pages[0].injectedIds, [A], 'session inject ids follow the same response')
})

test('library sort stays implicit when the scope has no override', () => {
  const request = queryOf(libraryPageUrl(scope(), { sessionId: '' }))
  assert.equal('sort' in request, false)
  assert.equal('sessionId' in request, false)
  assert.equal(request.page, '1')
  assert.deepEqual(JSON.parse(request.selection), { kind: 'view', name: 'all' })
})

test('allIds=1 returns the complete matching batch scope, without page bounds', async () => {
  const paths = []
  const loader = createLibraryPageLoader({
    sessionId: 'session-1',
    api: async path => {
      paths.push(path)
      return { library: {}, items: [paper(A), paper(B), paper(C)], total: 3, injectedIds: [] }
    },
  })
  const filters = scope({ selection: { kind: 'search', name: 'saved-1' }, status: 'read', tags: ['统计'], query: 'matching', sort: 'opened', limit: 1, offset: 1 })
  const full = await loader.loadBatch(filters)
  assert.deepEqual(full.items.map(row => row.documentId), [A, B, C], 'batch work sees papers beyond the current one-row page')
  const request = queryOf(paths[0])
  assert.equal(request.allIds, '1')
  assert.equal(request.page, undefined)
  assert.equal(request.limit, undefined, 'allIds is not bounded by the visible page limit')
  assert.equal(request.offset, undefined)
  assert.deepEqual(JSON.parse(request.selection), filters.selection)
  assert.equal(request.status, 'read')
  assert.deepEqual(JSON.parse(request.tags), filters.tags)
  assert.equal(request.query, 'matching')
  assert.equal(request.sort, 'opened')
  await loader.loadBatch(filters)
  assert.equal(paths.length, 1, 'the exact same batch scope uses the in-memory cache')
  await loader.loadBatch({ ...filters, query: 'another scope' })
  assert.equal(paths.length, 2, 'cache cannot mix two filters')
  await loader.loadBatch(filters)
  assert.equal(paths.length, 2)
  loader.invalidateBatch()
  await loader.loadBatch(filters)
  assert.equal(paths.length, 3, 'mutations can force a fresh full matching scope')
})

test('filter changes refetch, serialized results cannot overwrite the latest page', async () => {
  const calls = []
  const releases = []
  const pages = []
  const loads = []
  const errors = []
  const loader = createLibraryPageLoader({
    api: path => {
      calls.push(path)
      return new Promise(resolve => releases.push(resolve))
    },
    onPage: result => pages.push(result.snapshot.items[0].documentId),
    onLoading: value => loads.push(value),
    onError: value => errors.push(value),
  })
  const first = loader.load(scope())
  const older = loader.load(scope({ status: 'reading' }))
  const latest = loader.load(scope({ status: 'read', query: 'latest' }))
  await Promise.resolve()
  assert.equal(calls.length, 1, 'requests are serialized')
  releases[0]({ items: [paper(A)], total: 2 })
  await settle()
  assert.equal(calls.length, 2, 'the latest queued filter starts after the in-flight request')
  assert.equal(queryOf(calls[1]).status, 'read')
  assert.equal(queryOf(calls[1]).query, 'latest')
  const oldOutcome = await older
  assert.deepEqual(oldOutcome, { stale: true }, 'a superseded queued request never publishes')
  releases[1]({ items: [paper(B)], total: 1 })
  const latestOutcome = await latest
  assert.deepEqual(latestOutcome, { stale: false })
  assert.deepEqual(await first, { stale: true }, 'an older response cannot replace the requested filter')
  assert.deepEqual(pages, [B], 'the list is never restored to an outdated result')
  assert.deepEqual(loads, [true, false])
  assert.deepEqual(errors, [])
})

test('dispose settles every caller and cannot publish an obsolete response', async () => {
  let release
  const pages = []
  const loads = []
  const loader = createLibraryPageLoader({
    api: () => new Promise(resolve => { release = resolve }),
    onPage: row => pages.push(row),
    onLoading: value => loads.push(value),
  })
  const page = loader.load(scope())
  const next = loader.load(scope({ status: 'reading' }))
  loader.dispose()
  assert.deepEqual(await page, { stale: true })
  assert.deepEqual(await next, { stale: true })
  release({ items: [paper(A)] })
  await settle()
  assert.equal(pages.length, 0, 'unmount cannot publish a late response')
  assert.equal(loads.at(-1), false)
})

test('a failed latest page is reported without publishing or clearing previous data', async () => {
  const errors = []
  const pages = []
  const loader = createLibraryPageLoader({
    api: async () => { throw new Error('read failed') },
    onPage: result => pages.push(result),
    onError: reason => errors.push(reason.message),
  })
  await loader.load(scope())
  assert.deepEqual(errors, ['read failed'])
  assert.equal(pages.length, 0)
})

test('adjacent prefetch fills the whole runway in one request and computes each side from the latest viewport', () => {
  const down = libraryPrefetchPlan({ offset: 0, count: 50, total: 400, top: 2000, viewH: 500, direction: 1 })
  assert.deepEqual(down, { direction: 1, offset: 50, limit: 100 }, 'need two pages of runway -> one offset=50, limit=100 request')
  assert.equal(libraryPrefetchPlan({ offset: 0, count: 100, total: 400, top: 0, viewH: 500, direction: 1 }), null, 'enough runway does not fetch')
  const up = libraryPrefetchPlan({ offset: 200, count: 50, total: 400, top: 5000, viewH: 500, direction: -1 })
  assert.deepEqual(up, { direction: -1, offset: 100, limit: 100 }, 'reverse direction asks for the previous runway instead of the next page')
  assert.equal(libraryPrefetchPlan({ offset: 0, count: 50, total: 400, top: 5000, viewH: 500, direction: -1 }), null, 'no page before zero')
  assert.equal(libraryPrefetchPlan({ offset: 50, count: 50, total: 80, top: 2800, viewH: 500, direction: 1 }), null, 'never ask beyond total')
  assert.equal(libraryPrefetchPlan({ offset: 0, count: 50, total: 1000, top: 20000, viewH: 500, direction: 1 }).limit, 400, 'a far jump uses the server page cap in one request instead of many small round trips')
})

test('window trimming only recycles the side behind motion and never reclaims the downward runway', () => {
  const pausedDown = libraryWindowTrim({ offset: 0, count: 150, top: 700, viewH: 500, direction: 1 })
  assert.deepEqual(pausedDown, { offset: 0, count: 150, droppedHead: 0, droppedTail: 0 },
    'pausing while moving down must keep every prefetched row below the viewport')
  const deepDown = libraryWindowTrim({ offset: 0, count: 200, top: 3000, viewH: 500, direction: 1 })
  assert.deepEqual(deepDown, { offset: 50, count: 150, droppedHead: 50, droppedTail: 0 },
    'downward trimming only removes whole pages above the viewport')
  const bounded = libraryWindowTrim({ offset: 0, count: 100, top: 50000, viewH: 500, direction: 1 })
  assert.deepEqual(bounded, { offset: 50, count: 50, droppedHead: 50, droppedTail: 0 }, 'one page always stays mounted')
  const pausedUp = libraryWindowTrim({ offset: 0, count: 150, top: 700, viewH: 500, direction: -1 })
  assert.deepEqual(pausedUp, { offset: 0, count: 100, droppedHead: 0, droppedTail: 50 })
  assert.ok(pausedUp.count - Math.ceil((700 + 500) / 28) >= 50, 'still at least 50 rows of upward runway after trimming')
})

test('prepending a page keeps mounted rows under the viewport without overcompensating inside the leading spacer', () => {
  assert.equal(libraryScrollTopAfterPrepend({ scrollTop: 1700, previousOffset: 40, nextOffset: 0 }), 2820,
    'viewport on mounted rows -> add the inserted 1120px so the same row stays in place')
  assert.equal(libraryScrollTopAfterPrepend({ scrollTop: 500, previousOffset: 40, nextOffset: 0 }), 500,
    'viewport already in the blank leading spacer -> let the arriving page fill it')
  assert.equal(libraryScrollTopAfterPrepend({ scrollTop: 1700, previousOffset: 40, nextOffset: 40 }), 1700,
    'no net prepend -> scroll position unchanged')
})
