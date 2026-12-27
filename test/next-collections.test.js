import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openStore } from '../lib/next-store.js'
import { COLLECTION_ACTIONS, runCollection } from '../lib/next-collections.js'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'collections-'))
}

function openRoot() {
  const dir = fresh()
  const root = join(dir, 'store')
  return { dir, root, store: openStore(root) }
}

function paper(name, item = {}) {
  return { pdf: Buffer.from('PDF ' + name), pdfName: name + '.pdf',
    content: [{ type: 'text', page_idx: 0, text: 'Body ' + name }],
    markdown: '<!-- b:p1-p1 -->\nBody ' + name, outline: '- Body', metadata: { title: 'Title ' + name }, item }
}

const addCollection = (store, name, parentId) => runCollection(store, { action: 'collection-add', name, parentId }).collectionId
const collection = (library, id) => library.collections.find(row => row.id === id)
const collectionNames = library => library.collections.map(row => row.name).sort()
const sorted = values => [...values].sort()

test('collections: exported action set is explicit and unknown actions do not write', () => {
  const { store } = openRoot()
  try {
    assert.ok(Array.isArray(COLLECTION_ACTIONS) && Object.isFrozen(COLLECTION_ACTIONS))
    assert.deepEqual([...COLLECTION_ACTIONS], ['collection-add', 'collection-rename', 'collection-move',
      'collection-remove', 'file', 'unfile', 'sort', 'group-hide', 'group-pin', 'tag-rename',
      'collection-merge', 'collection-move-items'])
    assert.equal(new Set(COLLECTION_ACTIONS).size, COLLECTION_ACTIONS.length)
    const before = store.library()
    for (const action of ['collections', 'list', 'collection-update', 'tags-rename', undefined]) {
      assert.throws(() => runCollection(store, action === undefined ? undefined : { action }), /文献库操作无效/)
    }
    assert.deepEqual(store.library(), before)
  } finally { store.close() }
})

test('collections: add rename move validate names, parents and cycles; results survive reopen', () => {
  const env = openRoot()
  let finalLibrary
  try {
    const store = env.store
    const [a, b, c] = store.addMany([paper('a'), paper('b'), paper('c')])
    const initialVersion = store.library().version
    const first = runCollection(store, { action: 'collection-add', name: '  Methods  ' })
    const methods = first.collectionId
    assert.equal(first.ok, true)
    assert.equal(first.notice, '已建集合。')
    assert.ok(first.library.version > initialVersion)
    assert.deepEqual(store.library(), first.library)
    assert.match(methods, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.deepEqual(collection(store.library(), methods), { id: methods, name: 'Methods', parentId: null, documentIds: [] })

    const stable = store.library()
    for (const request of [
      { action: 'collection-add', name: '   ' },
      { action: 'collection-add', name: 'x'.repeat(129) },
      { action: 'collection-add', name: 'Orphan', parentId: 'missing' },
      { action: 'collection-add', name: ' methods ' },
    ]) assert.throws(() => runCollection(store, request), /名称须为 1–128 个字符|父集合不存在|同级集合已存在此名称/)
    assert.deepEqual(store.library(), stable)

    const addedChild = runCollection(store, { action: 'collection-add', name: 'Child', parentId: methods })
    const child = addedChild.collectionId
    assert.equal(addedChild.library.version, stable.version + 1)
    assert.throws(() => runCollection(store, { action: 'collection-add', name: 'child', parentId: methods }), /同级集合已存在此名称/)
    const other = addCollection(store, 'Other')

    const renamed = runCollection(store, { action: 'collection-rename', collectionId: methods, name: '  Research  ' })
    assert.equal(renamed.notice, '集合已改名。')
    assert.equal(collection(renamed.library, methods).name, 'Research')
    assert.equal(collection(renamed.library, methods).parentId, null)
    assert.equal(collection(renamed.library, child).parentId, methods)
    assert.throws(() => runCollection(store, { action: 'collection-rename', collectionId: other, name: ' research ' }), /同级集合已存在此名称/)
    assert.throws(() => runCollection(store, { action: 'collection-rename', collectionId: 'missing', name: 'X' }), /集合不存在/)
    assert.throws(() => runCollection(store, { action: 'collection-rename', collectionId: methods, name: '' }), /名称须为 1–128 个字符/)

    const beforeCycle = store.library()
    assert.throws(() => runCollection(store, { action: 'collection-move', collectionId: methods, parentId: child }), /不能移动到自身或子集合/)
    assert.throws(() => runCollection(store, { action: 'collection-move', collectionId: methods, parentId: methods }), /不能移动到自身或子集合/)
    assert.throws(() => runCollection(store, { action: 'collection-move', collectionId: child, parentId: 'missing' }), /父集合不存在/)
    assert.deepEqual(store.library(), beforeCycle)

    const moved = runCollection(store, { action: 'collection-move', collectionId: child, parentId: other })
    assert.equal(moved.notice, '集合已移动。')
    assert.equal(collection(moved.library, child).parentId, other)
    assert.equal(collection(moved.library, child).name, 'Child')
    const rooted = runCollection(store, { action: 'collection-move', collectionId: child })
    assert.equal(collection(rooted.library, child).parentId, null)
    assert.equal(rooted.library.version, moved.library.version + 1)
    assert.deepEqual(collectionNames(rooted.library), ['Child', 'Other', 'Research'])
    assert.equal(collection(rooted.library, methods).id, methods)
    for (const ref of [a, b, c]) assert.equal(store.get(ref.id).version, ref.version)
    finalLibrary = store.library()
    assert.equal(finalLibrary.collections.length, 3)
  } finally { env.store.close() }
  const reopened = openStore(env.root)
  try { assert.deepEqual(reopened.library(), finalLibrary) } finally { reopened.close() }
})

test('collections: file, unfile and move-items update only intended direct members', () => {
  const { store } = openRoot()
  try {
    const [p1, p2, p3, p4] = store.addMany([paper('p1'), paper('p2'), paper('p3'), paper('p4')])
    const source = addCollection(store, 'Source')
    const target = addCollection(store, 'Target')
    const child = addCollection(store, 'Child', source)
    assert.equal(runCollection(store, { action: 'file', collectionId: source, documentIds: [p1.id, p2.id, p1.id] }).notice, '已归入集合：2 篇。')
    runCollection(store, { action: 'file', collectionId: child, documentIds: [p2.id, p3.id] })
    runCollection(store, { action: 'file', collectionId: target, documentIds: [p4.id] })
    runCollection(store, { action: 'file', collectionId: target, documentIds: [p2.id, p4.id] })
    const unfiled = runCollection(store, { action: 'unfile', collectionId: target, documentIds: [p4.id] })
    assert.equal(unfiled.notice, '已移出集合：1 篇。')
    assert.deepEqual(collection(unfiled.library, source).documentIds, [p1.id, p2.id])
    assert.deepEqual(collection(unfiled.library, child).documentIds, [p2.id, p3.id])
    assert.deepEqual(collection(unfiled.library, target).documentIds, [p2.id])

    const stable = store.library()
    assert.throws(() => runCollection(store, { action: 'file', collectionId: source, documentIds: ['f'.repeat(64)] }), /论文不存在/)
    assert.throws(() => runCollection(store, { action: 'unfile', collectionId: target, documentIds: [p1.id.toUpperCase()] }), /论文 ID 列表无效/)
    assert.throws(() => runCollection(store, { action: 'file', collectionId: source, documentIds: [] }), /论文 ID 列表无效/)
    assert.throws(() => runCollection(store, { action: 'file', collectionId: 'missing', documentIds: [p1.id] }), /集合不存在/)
    assert.throws(() => runCollection(store, { action: 'collection-move-items', collectionId: target, sourceCollectionId: 'missing', documentIds: [p1.id] }), /来源集合不存在/)
    assert.deepEqual(store.library(), stable)

    const moved = runCollection(store, { action: 'collection-move-items', collectionId: target, sourceCollectionId: source,
      documentIds: [p2.id, p3.id], keepInSource: false })
    assert.equal(moved.notice, '已整体移到目标集合（从来源移除）：2 篇。')
    assert.deepEqual(collection(moved.library, target).documentIds, [p2.id, p3.id])
    assert.deepEqual(collection(moved.library, source).documentIds, [p1.id])
    assert.deepEqual(collection(moved.library, child).documentIds, [p2.id, p3.id])

    const kept = runCollection(store, { action: 'collection-move-items', collectionId: target, sourceCollectionId: source,
      documentIds: [p1.id], keepInSource: true })
    assert.equal(kept.notice, '已加入目标集合（保留在来源集合）：1 篇。')
    assert.deepEqual(collection(kept.library, target).documentIds, [p2.id, p3.id, p1.id])
    assert.deepEqual(collection(kept.library, source).documentIds, [p1.id])

    const same = runCollection(store, { action: 'collection-move-items', collectionId: target, sourceCollectionId: target,
      documentIds: [p4.id] })
    assert.equal(same.notice, '已整体移到目标集合（从来源移除）：1 篇。')
    assert.deepEqual(collection(same.library, target).documentIds, [p2.id, p3.id, p1.id, p4.id])
    assert.equal(same.library.version, kept.library.version + 1)
    for (const ref of [p1, p2, p3, p4]) assert.equal(store.get(ref.id).version, ref.version)
  } finally { store.close() }
})

test('collections: merge takes the subtree union, counts only new members and rejects self or descendants', () => {
  const { store } = openRoot()
  try {
    const [p1, p2, p3, p4] = store.addMany([paper('p1'), paper('p2'), paper('p3'), paper('p4')])
    const source = addCollection(store, 'Source')
    const child = addCollection(store, 'Child', source)
    const target = addCollection(store, 'Target')
    const other = addCollection(store, 'Other')
    runCollection(store, { action: 'file', collectionId: child, documentIds: [p1.id, p2.id] })
    runCollection(store, { action: 'file', collectionId: source, documentIds: [p2.id] })
    runCollection(store, { action: 'file', collectionId: target, documentIds: [p1.id, p3.id] })
    const before = store.library()
    const merged = runCollection(store, { action: 'collection-merge', collectionId: target, sourceCollectionId: source, from: 'Source' })
    assert.equal(merged.ok, true)
    assert.equal(merged.notice, '已把「Source」并入目标集合：新增 1 篇，来源集合已删除。')
    assert.equal(merged.merged, 1)
    assert.equal(merged.library.version, before.version + 1)
    assert.deepEqual(merged.library.collections.map(row => row.id), [target, other])
    assert.deepEqual(collection(merged.library, target).documentIds, [p1.id, p3.id, p2.id])
    assert.equal(collection(merged.library, source), undefined)
    assert.equal(collection(merged.library, child), undefined)
    for (const ref of [p1, p2, p3, p4]) assert.equal(store.get(ref.id).version, ref.version)

    const stable = store.library()
    assert.throws(() => runCollection(store, { action: 'collection-merge', collectionId: target, sourceCollectionId: target }), /不能把集合并入它自己/)
    assert.throws(() => runCollection(store, { action: 'collection-merge', collectionId: target, sourceCollectionId: 'missing' }), /来源集合不存在/)
    assert.throws(() => runCollection(store, { action: 'collection-merge', collectionId: 'missing', sourceCollectionId: target }), /集合不存在/)
    assert.deepEqual(store.library(), stable)

    const parent = addCollection(store, 'Parent')
    const descendant = addCollection(store, 'Descendant', parent)
    const beforeCycle = store.library()
    assert.throws(() => runCollection(store, { action: 'collection-merge', collectionId: descendant, sourceCollectionId: parent }), /目标集合在来源集合的子树里/)
    assert.deepEqual(store.library(), beforeCycle)
  } finally { store.close() }
})

test('collections: remove deletes only the subtree; trashItems also archives recursive members atomically', () => {
  const { store } = openRoot()
  try {
    const originalTrash = '2024-01-02T03:04:05.000Z'
    const [p1, p2, p3, p4, p5] = store.addMany([
      paper('p1', { tags: ['keep'], status: 'reading', starred: true, added: '2025-01-01T00:00:00.000Z' }),
      paper('p2', { tags: ['two'], pinned: true }),
      paper('p3', { tags: ['three'], progress: { ratio: 0.5, block: 'p1-p1' } }),
      paper('p4', { tags: ['archived'], starred: true, trashed: true, trashedAt: originalTrash }),
      paper('p5'),
    ])
    const root = addCollection(store, 'Root')
    const child = addCollection(store, 'Child', root)
    const grandchild = addCollection(store, 'Grandchild', child)
    const drop = addCollection(store, 'Drop')
    const dropChild = addCollection(store, 'DropChild', drop)
    const keep = addCollection(store, 'Keep')
    runCollection(store, { action: 'file', collectionId: root, documentIds: [p1.id, p2.id] })
    runCollection(store, { action: 'file', collectionId: child, documentIds: [p2.id, p3.id] })
    runCollection(store, { action: 'file', collectionId: grandchild, documentIds: [p3.id, p4.id] })
    runCollection(store, { action: 'file', collectionId: dropChild, documentIds: [p5.id] })

    const beforeDrop = store.library()
    const p5Before = store.get(p5.id)
    const dropped = runCollection(store, { action: 'collection-remove', collectionId: drop })
    assert.equal(dropped.notice, '集合已删除（论文本体未动）。')
    assert.equal(dropped.library.version, beforeDrop.version + 1)
    assert.equal(collection(dropped.library, drop), undefined)
    assert.equal(collection(dropped.library, dropChild), undefined)
    assert.deepEqual(collectionNames(dropped.library), ['Child', 'Grandchild', 'Keep', 'Root'])
    assert.deepEqual(store.get(p5.id), p5Before)

    const before = store.library()
    const rowsBefore = new Map([p1, p2, p3, p4].map(ref => [ref.id, store.get(ref.id)]))
    assert.throws(() => runCollection(store, { action: 'collection-remove', collectionId: root, trashItems: true, confirm: false }), /需要确认/)
    assert.deepEqual(store.library(), before)
    for (const ref of [p1, p2, p3, p4]) assert.deepEqual(store.get(ref.id), rowsBefore.get(ref.id))

    const removed = runCollection(store, { action: 'collection-remove', collectionId: root, trashItems: true })
    assert.equal(removed.ok, true)
    assert.equal(removed.notice, '集合已删除，4 篇论文移入了回收站。')
    assert.equal(removed.library.version, before.version + 1)
    assert.deepEqual(collectionNames(removed.library), ['Keep'])
    assert.deepEqual(sorted(removed.succeeded), sorted([p1.id, p2.id, p3.id, p4.id]))
    for (const ref of [p1, p2, p3]) {
      const changed = store.get(ref.id)
      assert.equal(changed.item.trashed, true)
      assert.ok(Number.isFinite(Date.parse(changed.item.trashedAt)))
      assert.equal(changed.version, removed.library.version)
      const prior = rowsBefore.get(ref.id)
      assert.deepEqual(changed.item, { ...prior.item, trashed: true, trashedAt: changed.item.trashedAt })
    }
    const wasTrashed = store.get(p4.id)
    assert.deepEqual(wasTrashed.item, rowsBefore.get(p4.id).item)
    assert.equal(wasTrashed.item.trashedAt, originalTrash)
    assert.equal(wasTrashed.version, removed.library.version)
    assert.deepEqual(store.get(p5.id), p5Before)
    const stable = store.library()
    assert.throws(() => runCollection(store, { action: 'collection-remove', collectionId: root }), /集合不存在/)
    assert.deepEqual(store.library(), stable)
  } finally { store.close() }
})

test('collections: sort and sidebar pin/hide reuse allowed modes, key formats and validation', () => {
  const { store } = openRoot()
  try {
    const methods = addCollection(store, 'Methods')
    const other = addCollection(store, 'Other')
    for (const mode of ['added', 'title', 'opened', 'year-desc', 'year-asc']) {
      const before = store.library()
      const changed = runCollection(store, { action: 'sort', mode })
      assert.equal(changed.notice, '已把排序方式改为 ' + mode + '。')
      assert.equal(changed.library.sort, mode)
      assert.equal(changed.library.version, before.version + 1)
      assert.deepEqual(changed.library.collections, before.collections)
    }
    runCollection(store, { action: 'sort', mode: 'title' })
    const beforeInvalidSort = store.library()
    assert.throws(() => runCollection(store, { action: 'sort', mode: 'recent' }), /mode 只能是/)
    assert.deepEqual(store.library(), beforeInvalidSort)

    let changed = runCollection(store, { action: 'group-pin', group: ' all ' })
    assert.equal(changed.notice, '置顶设置已更新。')
    assert.deepEqual(changed.library.pinned, ['v:all'])
    assert.deepEqual(changed.library.hidden, [])
    changed = runCollection(store, { action: 'group-pin', group: 'reading', pinned: true })
    assert.deepEqual(changed.library.pinned, ['v:all', 'v:reading'])
    changed = runCollection(store, { action: 'group-pin', group: 'reading', pinned: false })
    assert.deepEqual(changed.library.pinned, ['v:all'])
    changed = runCollection(store, { action: 'group-pin', group: 'all', pinned: false })
    assert.deepEqual(changed.library.pinned, [])
    changed = runCollection(store, { action: 'group-pin', group: 'c:Methods' })
    assert.deepEqual(changed.library.pinned, ['c:Methods'])
    changed = runCollection(store, { action: 'group-pin', group: 'c:methods', pinned: false })
    assert.deepEqual(changed.library.pinned, [])
    changed = runCollection(store, { action: 'group-pin', group: 'starred' })
    assert.deepEqual(changed.library.pinned, ['v:starred'])

    changed = runCollection(store, { action: 'group-hide', group: 'reading' })
    assert.equal(changed.notice, '显示设置已更新。')
    assert.deepEqual(changed.library.hidden, ['reading'])
    assert.deepEqual(changed.library.pinned, ['v:starred'])
    changed = runCollection(store, { action: 'group-hide', group: 'c:Methods', hidden: true })
    assert.deepEqual(changed.library.hidden, ['reading', 'c:Methods'])
    changed = runCollection(store, { action: 'group-hide', group: 'c:Methods', hidden: true })
    assert.deepEqual(changed.library.hidden, ['reading', 'c:Methods'])
    changed = runCollection(store, { action: 'group-hide', group: 'reading', hidden: false })
    assert.deepEqual(changed.library.hidden, ['c:Methods'])
    changed = runCollection(store, { action: 'group-hide', group: 'c:methods', hidden: false })
    assert.deepEqual(changed.library.hidden, [])
    assert.deepEqual(changed.library.pinned, ['v:starred'])
    assert.equal(changed.library.sort, 'title')
    assert.deepEqual(changed.library.collections.map(row => row.id), [methods, other])

    const stable = store.library()
    assert.throws(() => runCollection(store, { action: 'group-pin' }), /需要 group/)
    assert.throws(() => runCollection(store, { action: 'group-hide', group: '   ' }), /需要 group/)
    assert.throws(() => runCollection(store, { action: 'group-hide', group: 'bogus' }), /视图桶无效/)
    assert.throws(() => runCollection(store, { action: 'group-pin', group: 'c:' }), /分类名不能为空/)
    assert.deepEqual(store.library(), stable)
  } finally { store.close() }
})

test('collections: tag rename updates tag rows and library references together and survives reopen', () => {
  const env = openRoot()
  let finalLibrary, finalItems
  try {
    const store = env.store
    const [p1, p2, p3, p4] = store.addMany([
      paper('one', { tags: ['ai', 'Keep', 'Reading'], starred: true, status: 'reading', added: '2025-05-01T00:00:00.000Z' }),
      paper('two', { tags: ['AI', 'other'], pinned: true }),
      paper('three', { tags: ['Other'] }),
      paper('four', { tags: ['ai'], trashed: true, trashedAt: '2025-02-03T04:05:06.000Z' }),
    ])
    store.setLibrary({ collections: [{ id: 'group', name: 'Group', parentId: null, documentIds: [p1.id, p3.id] }],
      hidden: ['reading'], pinned: ['v:all'], sort: 'title',
      savedSearches: [{ id: 's1', name: 'Tag search', match: 'all', conditions: [
        { field: 'tag', op: 'is', value: 'AI' }, { field: 'tag', op: 'is', value: 'Keep' },
        { field: 'title', op: 'contains', value: 'ai' },
      ] }],
      tagColors: [{ tag: 'ai', color: '#112233', slot: 1 }, { tag: 'Keep', color: '#445566', slot: 2 }] })
    const beforeLibrary = store.library()
    const before = new Map([p1, p2, p3, p4].map(ref => [ref.id, store.get(ref.id)]))
    const changed = runCollection(store, { action: 'tag-rename', tag: '  AI  ', next: '  方法  ' })
    assert.equal(changed.ok, true)
    assert.equal(changed.notice, '把「AI」改成「方法」：3 篇。')
    assert.deepEqual(sorted(changed.succeeded), sorted([p1.id, p2.id, p4.id]))
    assert.equal(changed.library.version, beforeLibrary.version + 1)
    assert.equal(store.get(p1.id).version, changed.library.version)
    assert.equal(store.get(p2.id).version, changed.library.version)
    assert.equal(store.get(p4.id).version, changed.library.version)
    assert.deepEqual(store.get(p1.id).item, { ...before.get(p1.id).item, tags: ['方法', 'Keep', 'Reading'] })
    assert.deepEqual(store.get(p2.id).item, { ...before.get(p2.id).item, tags: ['方法', 'other'] })
    assert.deepEqual(store.get(p4.id).item, { ...before.get(p4.id).item, tags: ['方法'] })
    assert.equal(store.get(p4.id).item.trashedAt, '2025-02-03T04:05:06.000Z')
    assert.deepEqual(store.get(p3.id), before.get(p3.id))

    assert.deepEqual(changed.library.collections, beforeLibrary.collections)
    assert.deepEqual(changed.library.hidden, ['reading'])
    assert.deepEqual(changed.library.pinned, ['v:all'])
    assert.equal(changed.library.sort, 'title')
    assert.deepEqual(changed.library.tagColors, [{ tag: '方法', color: '#112233', slot: 1 },
      { tag: 'Keep', color: '#445566', slot: 2 }])
    assert.deepEqual(changed.library.savedSearches[0].conditions.map(row => row.value), ['方法', 'Keep', 'ai'])
    assert.equal(changed.library.savedSearches[0].name, 'Tag search')
    assert.equal(changed.library.savedSearches[0].conditions[2].field, 'title')
    finalLibrary = store.library()
    finalItems = new Map([p1, p2, p3, p4].map(ref => [ref.id, store.get(ref.id)]))
  } finally { env.store.close() }
  const reopened = openStore(env.root)
  try {
    assert.deepEqual(reopened.library(), finalLibrary)
    for (const [id, row] of finalItems) assert.deepEqual(reopened.get(id), row)
  } finally { reopened.close() }
})

test('collections: tag rename merges duplicate tags, resolves color collisions and validates both tags before writes', () => {
  const { store } = openRoot()
  try {
    const [q1, q2, q3] = store.addMany([paper('q1', { tags: ['AI', 'ML', 'Keep'] }),
      paper('q2', { tags: ['ai'] }), paper('q3', { tags: ['Else'] })])
    store.setLibrary({ tagColors: [{ tag: 'AI', color: '#111111', slot: 1 }, { tag: 'ml', color: '#222222', slot: 2 }],
      savedSearches: [{ id: 's', name: 's', match: 'all', conditions: [
        { field: 'tag', op: 'is', value: 'ai' }, { field: 'tag', op: 'is', value: 'keep' },
      ] }] })
    const before = store.library()
    const q1Before = store.get(q1.id)
    const q2Before = store.get(q2.id)
    const changed = runCollection(store, { action: 'tag-rename', tag: 'ai', next: 'ml' })
    assert.equal(changed.notice, '把「ai」改成「ml」：2 篇。')
    assert.equal(changed.library.version, before.version + 1)
    assert.deepEqual(store.get(q1.id).item.tags, ['ml', 'Keep'])
    assert.deepEqual(store.get(q2.id).item.tags, ['ml'])
    assert.deepEqual(store.get(q1.id).item, { ...q1Before.item, tags: ['ml', 'Keep'] })
    assert.deepEqual(store.get(q2.id).item, { ...q2Before.item, tags: ['ml'] })
    assert.deepEqual(changed.library.tagColors, [{ tag: 'ml', color: '#222222', slot: 2 }])
    assert.deepEqual(changed.library.savedSearches[0].conditions.map(row => row.value), ['ml', 'keep'])

    const stable = store.library()
    const rows = [q1, q2, q3].map(ref => store.get(ref.id))
    for (const request of [
      { action: 'tag-rename', next: 'x' },
      { action: 'tag-rename', tag: '   ', next: 'x' },
      { action: 'tag-rename', tag: 'x'.repeat(33), next: 'y' },
      { action: 'tag-rename', tag: 'ai' },
      { action: 'tag-rename', tag: 'ai', next: 'x'.repeat(33) },
    ]) assert.throws(() => runCollection(store, request), /标签须为 1–32 个字符/)
    assert.deepEqual(store.library(), stable)
    for (const ref of [q1, q2, q3]) assert.deepEqual(store.get(ref.id), rows.find(row => row.id === ref.id))
  } finally { store.close() }
})

test('collections: stale library write is rejected and does not overwrite a competing preference', () => {
  const env = openRoot()
  let competitorVersion
    const store = env.store
    const other = openStore(env.root)
    try {
      runCollection(store, { action: 'collection-add', name: 'Original' })
      const before = store.library()
      const racing = { ...store, updateCatalog(event) {
        const current = store.library()
        competitorVersion = other.updateCatalog({ library: { ...current, sort: 'title' }, expectedLibrary: current.version })
        return store.updateCatalog(event)
      } }
      assert.throws(() => runCollection(racing, { action: 'collection-add', name: 'Racing' }), /conflict/i)
      assert.equal(store.library().version, competitorVersion)
      assert.equal(competitorVersion, before.version + 1)
      assert.equal(store.library().sort, 'title')
      assert.deepEqual(store.library(), other.library())
      assert.deepEqual(collectionNames(store.library()), ['Original'])
    } finally { other.close(); store.close() }
    const reopened = openStore(env.root)
    try {
      assert.equal(reopened.library().version, competitorVersion)
      assert.equal(reopened.library().sort, 'title')
      assert.deepEqual(collectionNames(reopened.library()), ['Original'])
    } finally { reopened.close() }
})

test('collections: tag rename rolls back library references and earlier rows when one item version conflicts', () => {
  const env = openRoot()
  let libraryBefore, aBefore, bBefore, cBefore, eventRows
    const store = env.store
    const other = openStore(env.root)
    let reopened
    try {
      const [a, b, c] = store.addMany([paper('a', { tags: ['AI', 'Keep'] }), paper('b', { tags: ['AI'] }), paper('c', { tags: ['Other'] })])
      store.setLibrary({ tagColors: [{ tag: 'AI', color: '#111111', slot: 1 }],
        savedSearches: [{ id: 's', name: 'AI', match: 'all', conditions: [{ field: 'tag', op: 'is', value: 'AI' }] }] })
      libraryBefore = store.library()
      aBefore = store.get(a.id)
      bBefore = store.get(b.id)
      cBefore = store.get(c.id)
      const racing = { ...store, updateCatalog(event) {
        assert.equal(event.expectedLibrary, libraryBefore.version)
        eventRows = event.rows.map(row => row.id)
        other.item([b.id], { action: 'tag', tag: '外部' })
        return store.updateCatalog(event)
      } }
      assert.throws(() => runCollection(racing, { action: 'tag-rename', tag: 'AI', next: '方法' }), /conflict/i)
      assert.deepEqual(sorted(eventRows), sorted([a.id, b.id]))
      assert.deepEqual(store.library(), libraryBefore)
      assert.deepEqual(store.get(a.id), aBefore)
      assert.deepEqual(store.get(c.id), cBefore)
      const bAfter = store.get(b.id)
      assert.deepEqual(bAfter.item, { ...bBefore.item, tags: ['AI', '外部'] })
      assert.ok(bAfter.version > bBefore.version)
      assert.equal(store.library().tagColors[0].tag, 'AI')
      assert.equal(store.library().savedSearches[0].conditions[0].value, 'AI')
    } finally { other.close(); store.close() }
    reopened = openStore(env.root)
    try {
      assert.deepEqual(reopened.library(), libraryBefore)
      assert.deepEqual(reopened.get(aBefore.id), aBefore)
      assert.deepEqual(reopened.get(cBefore.id), cBefore)
      assert.deepEqual(reopened.get(bBefore.id).item.tags, ['AI', '外部'])
    } finally { reopened.close() }
})

test('collections: collection removal rolls back membership deletion and earlier trashes on item conflict, then retry succeeds', () => {
  const env = openRoot()
  let libraryBefore, p1Before, p2Before
    const store = env.store
    const other = openStore(env.root)
    try {
      const [p1, p2] = store.addMany([paper('p1', { tags: ['one'], starred: true }), paper('p2', { tags: ['two'] })])
      const root = addCollection(store, 'Root')
      const child = addCollection(store, 'Child', root)
      runCollection(store, { action: 'file', collectionId: root, documentIds: [p1.id] })
      runCollection(store, { action: 'file', collectionId: child, documentIds: [p2.id] })
      libraryBefore = store.library()
      p1Before = store.get(p1.id)
      p2Before = store.get(p2.id)
      let calls = 0
      const racing = { ...store, updateCatalog(event) {
        calls += 1
        assert.equal(event.library.collections.length, 0)
        assert.equal(event.rows.length, 2)
        if (calls === 1) other.item([p2.id], { action: 'star', starred: true })
        return store.updateCatalog(event)
      } }
      assert.throws(() => runCollection(racing, { action: 'collection-remove', collectionId: root, trashItems: true }), /conflict/i)
      assert.equal(calls, 1)
      assert.deepEqual(store.library(), libraryBefore)
      assert.deepEqual(store.get(p1.id), p1Before)
      const p2AfterRace = store.get(p2.id)
      assert.equal(p2AfterRace.item.starred, true)
      assert.equal(p2AfterRace.item.trashed, false)
      assert.ok(p2AfterRace.version > p2Before.version)
      assert.equal(store.get(p1.id).item.trashed, false)

      const retried = runCollection(store, { action: 'collection-remove', collectionId: root, trashItems: true })
      assert.equal(retried.ok, true)
      assert.equal(retried.notice, '集合已删除，2 篇论文移入了回收站。')
      assert.equal(retried.library.collections.length, 0)
      assert.ok(retried.library.version > p2AfterRace.version)
      const p1After = store.get(p1.id), p2After = store.get(p2.id)
      assert.equal(p1After.item.trashed, true)
      assert.equal(p1After.item.starred, true)
      assert.deepEqual(p1After.item.tags, ['one'])
      assert.equal(p2After.item.trashed, true)
      assert.equal(p2After.item.starred, true)
      assert.deepEqual(p2After.item.tags, ['two'])
      assert.equal(p1After.version, retried.library.version)
      assert.equal(p2After.version, retried.library.version)
    } finally { other.close(); store.close() }
    const reopened = openStore(env.root)
    try {
      assert.equal(reopened.library().collections.length, 0)
      assert.equal(reopened.get(p1Before.id).item.trashed, true)
      assert.equal(reopened.get(p2Before.id).item.trashed, true)
    } finally { reopened.close() }
})
