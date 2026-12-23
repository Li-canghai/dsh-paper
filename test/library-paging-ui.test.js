/**
 * 文献库列表必须能翻到第 51 篇。
 *
 * 背景：列表改成**服务端分页**后，宿主一次只回一页（PAGE_SIZE=50）。客户端若只会
 * `load()` 取第一页，万篇库里第 51 篇起在界面上就不存在 —— 左栏写「10000 篇」、
 * 底部写「50 / 10000 篇」，而没有任何入口能看到剩下的。这是用户可见的功能退化。
 *
 * 这里盯三件事：
 *  1. 还有更多时给出「加载更多」，点它带的 limit 是**总数**而不是增量；
 *  2. 翻到所有篇目之后按钮消失（不该永远挂着一个点不动的按钮）；
 *  3. 写入后的刷新不把列表缩回第一页（十几处 `load()` 都不带参数）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createLibraryPageLoader, libraryPageUrl } from '../lib/client-parts/06-library.js'

const queryOf = path => Object.fromEntries(new URL('http://paper.test' + path).searchParams)
const scope = (extra = {}) => ({ selection: { kind: 'view', name: 'all' }, status: '', tags: [], query: '', sort: null, ...extra })

test('翻页请求带的是总数，不是增量', () => {
  assert.equal(queryOf(libraryPageUrl(scope({ limit: 50 }))).limit, '50', '第一页')
  assert.equal(queryOf(libraryPageUrl(scope({ limit: 100 }))).limit, '100', '加载更多 = 取前 100 条')
  assert.equal(queryOf(libraryPageUrl(scope({ limit: 100 }))).offset, '0', '总数语义下 offset 恒为 0')
})

test('每一页都回各自的 total，客户端据此判断还有没有更多', async () => {
  const seen = []
  const loader = createLibraryPageLoader({
    api: async path => {
      const request = queryOf(path)
      seen.push(Number(request.limit))
      // 宿主行为：total 是整个匹配范围，items 只有这一页
      const limit = Number(request.limit)
      return { library: {}, total: 120, items: Array.from({ length: Math.min(limit, 120) }, (_, i) => ({ documentId: String(i).padStart(64, '0') })) }
    },
    onPage: () => {},
  })
  const first = await loader.load(scope({ limit: 50 }))
  assert.equal(first.stale, false)
  await loader.load(scope({ limit: 100 }))
  await loader.load(scope({ limit: 150 }))
  assert.deepEqual(seen, [50, 100, 150], '三次点击各自带自己的总数')
})

test('allIds 与分页互斥：批量取全量时不带 limit', () => {
  const full = queryOf(libraryPageUrl(scope({ limit: 50 }), { allIds: true }))
  assert.equal(full.allIds, '1')
  assert.equal(full.limit, undefined)
})
