import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import * as modelModule from '../lib/library-model.js'
import { createLibraryModel } from '../lib/library-model.js'

const model = createLibraryModel()

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

// Frozen transcriptions of the pre-PERF-08 fixed-point algorithm used only as test oracles.
function oldDescendants(library, id) {
  const ids = new Set([id])
  let changed = true
  while (changed) {
    changed = false
    for (const row of library.collections) {
      if (ids.has(row.parentId) && !ids.has(row.id)) { ids.add(row.id); changed = true }
    }
  }
  return [...ids]
}
function oldMemberIds(library, id, recursive = false) {
  const ids = new Set(recursive ? oldDescendants(library, id) : [id])
  return [...new Set(library.collections.filter(row => ids.has(row.id)).flatMap(row => row.documentIds ?? []))]
}
const sorted = values => [...new Set(values)].sort()

test('createLibraryModel 只导出工厂，memberIndex 是内部方法且镜像同样不残留顶层 export', () => {
  assert.deepEqual(Object.keys(modelModule), ['createLibraryModel'])
  assert.equal(typeof model.memberIndex, 'function')
  const client = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(client, /\n  function memberIndex\(library\) \{/)
  assert.doesNotMatch(client, /export\s+function\s+memberIndex/)
})

test('fuzz 240 组随机集合图：direct/recursive 逐集合等于旧 memberIds，含环/孤儿/共享/重复/空成员', () => {
  const stats = { groups: 0, roots: 0, selfLoops: 0, mutualPairs: 0, orphans: 0, duplicateRows: 0, duplicateIdGroups: 0, emptyRows: 0, omittedRows: 0, rowsWithDuplicateDocs: 0, unknownChecks: 0 }
  for (let group = 0; group < 240; group += 1) {
    const random = mulberry32(0xc0ffee ^ Math.imul(group + 1, 0x9e3779b1))
    const rand = n => Math.floor(random() * n)
    const pool = Array.from({ length: 24 }, (_, index) => 'doc-' + index).concat([''])
    const randomDocs = () => {
      const length = random() < 0.22 ? 0 : 1 + rand(5)
      const values = Array.from({ length }, () => pool[rand(pool.length)])
      if (values.length > 0 && random() < 0.35) values.push(values[0])
      if (random() < 0.3) values.push('doc-shared')
      if (values.length === 0) stats.emptyRows += 1
      if (new Set(values).size !== values.length) stats.rowsWithDuplicateDocs += 1
      return values
    }
    const rows = []
    const seenIds = new Set()
    const addRow = (id, parentId, documentIds, omit = false) => {
      const row = { id, name: id, parentId }
      if (omit) stats.omittedRows += 1
      else row.documentIds = documentIds
      if (seenIds.has(id)) stats.duplicateRows += 1
      seenIds.add(id)
      rows.push(row)
    }
    const attachCycle = random() < 0.45
    const chainLength = 3 + rand(17)
    for (let index = 0; index < chainLength; index += 1) {
      const parentId = index === 0 ? (attachCycle ? 'cycle-a' : random() < 0.2 ? 'missing-root-' + group : null) : 'c-' + (index - 1)
      addRow('c-' + index, parentId, randomDocs())
    }
    const branches = 1 + rand(4)
    for (let index = 0; index < branches; index += 1) addRow('branch-' + index, 'c-' + rand(chainLength), randomDocs())
    // 互指环（部分组把主链挂在环上，使其同时成为可达的共享 SCC）；自环另置。
    addRow('cycle-a', 'cycle-b', randomDocs().concat(['doc-shared']))
    addRow('cycle-b', 'cycle-a', randomDocs())
    stats.mutualPairs += 1
    for (let index = 0, count = 1 + rand(2); index < count; index += 1) {
      const id = 'self-' + group + '-' + index
      addRow(id, id, randomDocs())
      stats.selfLoops += 1
    }
    for (let index = 0, count = 1 + rand(3); index < count; index += 1) {
      addRow('orphan-' + group + '-' + index, 'missing-parent-' + group + '-' + index, randomDocs())
      stats.orphans += 1
    }
    for (let index = 0; index < 2; index += 1) {
      addRow('empty-' + group + '-' + index, index === 0 ? null : 'c-' + rand(chainLength), [], random() < 0.4)
    }
    if (group % 2 === 0 || random() < 0.35) {
      for (let count = 1 + rand(2), index = 0; index < count; index += 1) {
        const parentChoices = ['c-' + rand(chainLength), 'self-' + group + '-0', null, 'missing-dup-' + group]
        addRow('c-' + rand(chainLength), parentChoices[rand(parentChoices.length)], randomDocs())
      }
      stats.duplicateIdGroups += 1
    }
    const library = { collections: rows }
    const index = model.memberIndex(library)
    assert.ok(index.direct instanceof Map)
    assert.ok(index.recursive instanceof Map)
    const ids = [...seenIds]
    assert.deepEqual([...index.direct.keys()].sort(), [...ids].sort(), 'direct 每个集合 id 恰有一条')
    assert.deepEqual([...index.recursive.keys()].sort(), [...ids].sort(), 'recursive 每个集合 id 恰有一条')
    for (const id of ids) {
      assert.ok(index.direct.get(id) instanceof Set)
      assert.ok(index.recursive.get(id) instanceof Set)
      assert.deepEqual(sorted(index.direct.get(id)), sorted(model.memberIds(library, id, false)), 'direct ' + id + ' group ' + group)
      assert.deepEqual(sorted(index.recursive.get(id)), sorted(model.memberIds(library, id, true)), 'recursive ' + id + ' group ' + group)
      assert.deepEqual(sorted(model.memberIds(library, id, false)), sorted(oldMemberIds(library, id, false)), '旧 direct 口径未被改动 group ' + group)
      assert.deepEqual(sorted(model.memberIds(library, id, true)), sorted(oldMemberIds(library, id, true)), '旧 recursive 口径未被改动 group ' + group)
      stats.roots += 1
    }
    for (const unknown of ['unknown-' + group, 'never-referenced-' + group, 'c-' + chainLength]) {
      assert.equal(index.direct.get(unknown), undefined)
      assert.equal(index.recursive.get(unknown), undefined)
      assert.deepEqual(model.memberIds(library, unknown, true), [])
      stats.unknownChecks += 1
    }
    stats.groups += 1
  }
  assert.equal(stats.groups, 240)
  assert.ok(stats.roots > 2000)
  for (const key of ['selfLoops', 'mutualPairs', 'orphans', 'duplicateRows', 'duplicateIdGroups', 'emptyRows', 'omittedRows', 'rowsWithDuplicateDocs']) assert.ok(stats[key] > 0, key + ' 覆盖必须非零')
  assert.ok(stats.unknownChecks >= 720)
})

test('父 P/子 C 反例：direct 不继承子成员，recursive 才合并；空集合也保留条目', () => {
  const library = { collections: [
    { id: 'P', name: '父', parentId: null, documentIds: ['doc-p', 'doc-p'] },
    { id: 'C', name: '子', parentId: 'P', documentIds: ['doc-c'] },
    { id: 'Empty', name: '空', parentId: 'C', documentIds: [] },
  ] }
  const index = model.memberIndex(library)
  assert.deepEqual([...index.direct.get('P')], ['doc-p'], 'P direct 只有 doc-p，不能误含 doc-c')
  assert.deepEqual([...index.recursive.get('P')], ['doc-p', 'doc-c'], 'P recursive 同时包含 doc-p 与 doc-c')
  assert.deepEqual([...index.direct.get('C')], ['doc-c'])
  assert.deepEqual([...index.recursive.get('C')], ['doc-c'])
  assert.deepEqual(model.memberIds(library, 'P', false), ['doc-p'])
  assert.deepEqual(model.memberIds(library, 'P', true), ['doc-p', 'doc-c'])
  assert.ok(Array.isArray(model.memberIds(library, 'P', true)), '旧 API 仍返回数组')
  assert.ok(index.direct.get('Empty') instanceof Set && index.direct.get('Empty').size === 0)
  assert.ok(index.recursive.get('Empty') instanceof Set && index.recursive.get('Empty').size === 0)
  assert.equal(index.direct.get('unknown'), undefined)
  assert.equal(index.recursive.get('unknown'), undefined)
})

test('混合 recursive:true / false / 默认条件的 searchMatches 与 rows 带索引逐 entry 完全一致', () => {
  const now = Date.parse('2026-12-15T12:00:00.000Z')
  const library = {
    collections: [
      { id: 'P', name: '父', parentId: null, documentIds: ['doc-p', 'doc-both', 'doc-p'] },
      { id: 'C', name: '子', parentId: 'P', documentIds: ['doc-c', 'doc-both', 'doc-c'] },
      { id: 'G', name: '孙', parentId: 'C', documentIds: ['doc-g'] },
      { id: 'A', name: '互指甲', parentId: 'B', documentIds: ['doc-a'] },
      { id: 'B', name: '互指乙', parentId: 'A', documentIds: ['doc-b'] },
      { id: 'S', name: '自环', parentId: 'S', documentIds: ['doc-s'] },
      { id: 'O', name: '孤儿', parentId: 'missing', documentIds: ['doc-o'] },
      { id: 'Empty', name: '空', parentId: 'P', documentIds: [] },
    ],
  }
  const docIds = ['doc-p', 'doc-both', 'doc-c', 'doc-g', 'doc-a', 'doc-b', 'doc-s', 'doc-o', 'doc-unfiled', 'doc-empty']
  const paper = (documentId, index, extra = {}) => ({
    documentId, title: 'Title ' + index, pdfName: documentId + '.pdf', authors: index % 2 === 0 ? ['Alice'] : ['Bob'], year: String(2022 + (index % 5)),
    ...extra,
    item: { tags: index % 3 === 0 ? ['AI'] : index % 3 === 1 ? ['Other'] : [], status: index % 2 === 0 ? 'read' : 'unread', starred: index % 4 === 0, added: new Date(now - (index * 4 + 1) * 86400000).toISOString(), ...(extra.item ?? {}) },
  })
  const items = docIds.map((id, index) => paper(id, index))
  items.push(paper('doc-g', 10, { item: { status: 'read', tags: ['AI'], starred: true, added: new Date(now - 86400000).toISOString(), trashed: true } }))
  const conditions = {
    parentRecursive: { field: 'collection', op: 'is', value: 'P', recursive: true },
    parentFalse: { field: 'collection', op: 'is', value: 'P', recursive: false },
    parentDefault: { field: 'collection', op: 'is', value: 'P' },
    childNotDefault: { field: 'collection', op: 'is-not', value: 'C' },
    childRecursiveNot: { field: 'collection', op: 'is-not', value: 'C', recursive: true },
    cycleRecursive: { field: 'collection', op: 'is', value: 'A', recursive: true },
    orphanRecursive: { field: 'collection', op: 'is', value: 'O', recursive: true },
    selfFalse: { field: 'collection', op: 'is', value: 'S', recursive: false },
    emptyRecursive: { field: 'collection', op: 'is', value: 'Empty', recursive: true },
    tag: { field: 'tag', op: 'is', value: 'ai' },
    year: { field: 'year', op: 'between', value: ['2023', '2026'] },
    authors: { field: 'authors', op: 'contains', value: 'Alice' },
    starred: { field: 'starred', op: 'is', value: true },
    status: { field: 'status', op: 'is', value: 'read' },
    added: { field: 'added', op: 'last-days', value: 30 },
  }
  const c = conditions
  const sets = [
    [c.parentRecursive, c.parentFalse, c.parentDefault],
    [c.parentRecursive, c.childNotDefault, c.childRecursiveNot],
    [c.parentDefault, c.parentRecursive, c.cycleRecursive, c.orphanRecursive],
    [c.selfFalse, c.emptyRecursive, c.childNotDefault],
    [c.parentRecursive, c.parentFalse, c.childNotDefault, c.cycleRecursive, c.orphanRecursive, c.selfFalse, c.emptyRecursive],
    [c.parentRecursive, c.parentDefault, c.childRecursiveNot, c.cycleRecursive, c.orphanRecursive, c.tag, c.year, c.authors, c.starred, c.status, c.added],
  ]
  const searches = []
  for (const [index, list] of sets.entries()) {
    for (const match of ['all', 'any']) {
      searches.push(model.validateSearch({ id: 'mixed-' + index + '-' + match, name: '混合 ' + index + ' ' + match, match, conditions: list }, library))
    }
  }
  const recent = model.validateSearch({ id: 'recent', name: '近期', match: 'all', conditions: [c.added] }, library)
  const index = model.memberIndex(library)
  let hits = 0
  for (const search of [...searches, recent]) {
    if (search !== recent) assert.ok(search.conditions.some(row => row.field === 'collection' && row.recursive === true), '每个混合搜索至少有一条 recursive:true')
    for (const entry of items) {
      const expected = model.searchMatches(entry, search, library, now)
      const actual = model.searchMatches(entry, search, library, now, index)
      assert.equal(actual, expected, search.id + ' / ' + entry.documentId)
      if (actual) hits += 1
    }
  }
  assert.ok(hits > 0, '混合搜索至少应有实际命中，不能靠全部 false 假通过')
  assert.ok(searches.some(search => search.conditions.some(row => row.value === 'P' && row.recursive === false)), '必须覆盖显式/默认补齐的 recursive:false')
  const recentEntry = paper('doc-recent', 0, { item: { added: new Date(now - 2 * 86400000).toISOString() } })
  assert.equal(model.searchMatches(recentEntry, recent, library, now, index), model.searchMatches(recentEntry, recent, library, now), '第4参 now 未被索引顶掉')
  assert.equal(model.searchMatches(recentEntry, recent, library, now, index), true)
  assert.equal(model.searchMatches(recentEntry, recent, library, now + 40 * 86400000, index), false, '传索引时仍按显式 now 判断 last-days')

  const savedSearches = [...searches, recent]
  for (const show of [undefined, false, true]) {
    const view = { ...library, savedSearches, ...(show === undefined ? {} : { showSubcollections: show }) }
    const viewIndex = model.memberIndex(view)
    for (const id of [...library.collections.map(row => row.id), 'unknown']) {
      const selection = { kind: 'collection', name: id }
      const expected = model.rows(items, view, selection, now)
      const actual = model.rows(items, view, selection, now, viewIndex)
      assert.deepEqual(actual.map(entry => entry.documentId), expected.map(entry => entry.documentId), 'rows collection show=' + show + ' id=' + id)
    }
    for (const search of savedSearches) {
      const selection = { kind: 'search', name: search.id }
      const expected = model.rows(items, view, selection, now)
      const actual = model.rows(items, view, selection, now, viewIndex)
      assert.deepEqual(actual.map(entry => entry.documentId), expected.map(entry => entry.documentId), 'rows search show=' + show + ' ' + search.id)
    }
    for (const selection of [{ kind: 'trash' }, { kind: 'view', name: 'unfiled' }, { kind: 'view', name: 'starred' }, { kind: 'view', name: 'unread' }, { kind: 'view', name: 'reading' }, { kind: 'view', name: 'read' }, { kind: 'view', name: 'all' }]) {
      assert.deepEqual(model.rows(items, view, selection, now, viewIndex).map(entry => entry.documentId), model.rows(items, view, selection, now).map(entry => entry.documentId), 'rows ' + JSON.stringify(selection) + ' show=' + show)
    }
  }
  const directCount = model.rows(items, { ...library, savedSearches }, { kind: 'collection', name: 'P' }, now).length
  const recursiveCount = model.rows(items, { ...library, showSubcollections: true, savedSearches }, { kind: 'collection', name: 'P' }, now).length
  assert.ok(recursiveCount > directCount, 'showSubcollections true/false 必须真的选到不同集合，否则对比无效')
})

test('memberIndex 每次调用返回独立快照 Map/Set，不跨 view 复用旧索引', () => {
  const library = { collections: [{ id: 'P', name: '父', parentId: null, documentIds: ['doc-p'] }] }
  const first = model.memberIndex(library)
  const second = model.memberIndex(library)
  assert.notStrictEqual(first.direct, second.direct)
  assert.notStrictEqual(first.recursive, second.recursive)
  assert.notStrictEqual(first.direct.get('P'), second.direct.get('P'))
  assert.notStrictEqual(first.recursive.get('P'), second.recursive.get('P'))
  library.collections[0].documentIds.push('doc-new')
  assert.deepEqual([...first.direct.get('P')], ['doc-p'], '已构建索引不会神奇地动态变化')
  assert.deepEqual([...first.recursive.get('P')], ['doc-p'])
  assert.deepEqual([...model.memberIndex(library).direct.get('P')], ['doc-p', 'doc-new'], '新 view 重新构建能看到新增成员')
  assert.deepEqual([...model.memberIndex(library).recursive.get('P')], ['doc-p', 'doc-new'])
})
