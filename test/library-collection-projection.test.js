import assert from 'node:assert/strict'
import test from 'node:test'
import { createLibraryCatalog } from '../lib/library-catalog.js'
import { tempRoot } from './helpers.mjs'

/**
 * 集合归属是**投影**，不是内存里摊出来的参数列表。
 *
 * 🔴 这条用例的存在理由是一次实测：SQLite 的绑定参数上限是 `MAX_VARIABLE_NUMBER=32766`，
 * 32767 个 `?` 直接抛 `too many SQL variables`。旧实现把集合成员摊成 `IN (?…)`，
 * 于是「一万篇全放一个集合」不是慢，是**查询直接失败**。
 *
 * 断言必须打在这一层：超过上限的集合仍能查出正确篇数，且子集合递归与未归档的
 * 口径与 `model.memberIds` 逐字一致 —— 只测 SQL 语句本身看不出这条接线有没有接上。
 */

const COUNT = 40000 // 刻意超过 32766

function id(number) { return number.toString(16).padStart(64, '0') }

async function fixture(t) {
  const root = tempRoot(t, 'dsh-paper-collection-')
  const docs = Array.from({ length: COUNT }, (_, number) => ({ id: id(number), pdfName: 'P' + number }))
  const library = {
    collections: [
      // 父集合**自己不装成员**，成员全在子集合里 —— 递归开关因此是唯一的判据。
      { id: 'parent', name: '父', parentId: null, documentIds: [] },
      { id: 'child', name: '子', parentId: 'parent', documentIds: docs.map(row => row.id) },
      { id: 'other', name: '另一个', parentId: null, documentIds: [docs[0].id] },
    ],
    showSubcollections: true,
    savedSearches: [],
  }
  const catalog = createLibraryCatalog({
    root,
    documents: async () => docs,
    entry: {
      library: async () => library,
      metadata: raw => ({ itemPath: '', readDocument: { markdownPath: '' }, identity: { pdfName: raw.pdfName } }),
      read: async raw => ({
        documentId: raw.id, pdfName: raw.pdfName, title: raw.pdfName, authors: [], year: '2024',
        markdownPath: '', readable: true, available: true, sourceDir: 'root', bibliography: {},
        item: { added: '2025-01-01', status: 'unread', tags: [] },
      }),
    },
    libraryPath: '',
  })
  t.after(() => catalog.stop())
  return { catalog, docs, library }
}

test('超过 SQLite 参数上限的集合仍能按成员筛选与计数', async t => {
  const { catalog } = await fixture(t)
  const page = await catalog.view({ selection: { kind: 'collection', name: 'child' }, limit: 20 })
  assert.equal(page.total, COUNT, '集合成员数不应受 SQLite 绑定参数上限影响')
  assert.equal(page.items.length, 20)
  assert.equal(page.scopes['collection:child'], COUNT, '左栏集合计数走同一份投影')
  assert.equal(page.scopes['collection:parent'], COUNT, '父集合计数要含子集合的成员')
})

test('未归档按投影算：没有进任何集合的篇数为零', async t => {
  const { catalog } = await fixture(t)
  const page = await catalog.view({ selection: { kind: 'view', name: 'unfiled' }, limit: 20 })
  assert.equal(page.total, 0, '全部论文都在集合里时，未归档必须为空')
  const all = await catalog.view({ selection: { kind: 'view', name: 'all' }, limit: 20 })
  assert.equal(all.total, COUNT)
})

test('集合成员变了，投影必须跟上（不能只看代数）', async t => {
  const { catalog, docs, library } = await fixture(t)
  const before = await catalog.view({ selection: { kind: 'collection', name: 'other' }, limit: 20 })
  assert.equal(before.total, 1)
  // 库级文件改：另一个集合也收走全员。写入路径会推进代数，投影必须重建成员表。
  library.collections[2].documentIds = docs.map(row => row.id)
  await catalog.invalidate()
  const after = await catalog.view({ selection: { kind: 'collection', name: 'other' }, limit: 20 })
  assert.equal(after.total, COUNT, '集合成员改动后投影没跟上 —— collection_members 没重写')
})

test('分页 limit 超过 100 不被截断，lite 模式省略 facets 且缓存不改变计数', async t => {
  const { catalog } = await fixture(t)
  const full = await catalog.view({ selection: { kind: 'view', name: 'all' }, limit: 200, offset: 0 })
  assert.equal(full.items.length, 200, '窗口刷新请求 200 条不应被内部 100 上限截断')
  assert.ok(full.counts && typeof full.counts.all === 'number', '非 lite 模式照旧带左栏计数')
  const lite = await catalog.view({ selection: { kind: 'view', name: 'all' }, limit: 50, offset: 50, lite: true })
  assert.equal(lite.items.length, 50)
  assert.equal(lite.total, COUNT)
  assert.equal(lite.counts, undefined, 'lite 模式不重算也不回传左栏 facets')
  assert.equal(lite.scopes, undefined)
  const cached = await catalog.view({ selection: { kind: 'view', name: 'all' }, limit: 20 })
  assert.deepEqual(cached.counts, full.counts, 'facets 缓存命中时计数与首次一致')
})
