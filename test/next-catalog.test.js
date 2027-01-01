import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { openStore, restoreStore } from '../lib/next-store.js'
import { openJournal } from '../lib/next-journal.js'
import { schema } from '../lib/next-state.js'
import { CATALOG_TABLES, catalogFacets } from '../lib/library-catalog.js'
import { libraryMutation } from '../lib/next-library.js'
import { references } from '../scripts/next-references.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'catalog-'))
}
const paper = name => ({ pdf: Buffer.from('PDF ' + name), pdfName: name + '.pdf',
  content: [{ type: 'text', page_idx: 0, text: '1 Orchard', text_level: 1 }],
  markdown: '<!-- b:p1-h1 -->\n# 1 Orchard', outline: 'outdated' })

test('v6 saved counts survive lazy upgrade, compaction and replay of a later edit', () => {
  const root = fresh(), id = 'b'.repeat(64)
  openJournal(join(root, 'db'), schema).close()
  fs.writeFileSync(join(root, 'storage-format'), 'dsh-paper-next/6', { flag: 'wx' })
  const old = openStore(root)
  try {
    old.addBibliography({ id, kind: 'bibliography', pdfName: 'Book', title: 'Moon' })
    old.setLibrary({ savedSearches: [
      { id: 's', name: 'Title', match: 'all', conditions: [{ field: 'title', op: 'is', value: 'moon' }] },
    ] })
    old.snapshot()
  } finally { old.close() }
  const copy = restoreStore(root, join(fresh(), 'current'))
  const db = new DatabaseSync(join(copy.root, 'db/main.sqlite'), { readOnly: true })
  const count = store => store.catalogPage({}).scopes['search:s']
  try {
    assert.equal(count(copy), 1)
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='facet_revision'").get(), undefined)
    const version = copy.item([id], { action: 'pin' })
    assert.equal(db.prepare('SELECT covered FROM facet_revision').get().covered, version)
    assert.equal(count(copy), 1)
    copy.snapshot(true)
    copy.updateCatalog({ rows: [{ id, expected: version, changes: { title: 'Sun' } }] })
    assert.equal(count(copy), 0)
  } finally { db.close(); copy.close() }
  const again = restoreStore(copy.root, join(fresh(), 'again'))
  try { assert.equal(count(again), 0) } finally { again.close() }
})

test('old v7 clocks upgrade on write and a missed writer cannot leave hot counts stale', () => {
  const root = fresh(), writer = openStore(root), id = 'f'.repeat(64)
  const db = new DatabaseSync(join(root, 'db/main.sqlite'))
  const reader = openStore(root)
  try {
    writer.addBibliography({ id, kind: 'bibliography', pdfName: 'Book', title: 'Moon' })
    writer.setLibrary({ savedSearches: [
      { id: 's', name: 'Moon', match: 'all', conditions: [{ field: 'title', op: 'is', value: 'moon' }] },
    ] })
    // Model the original v7 singleton in this isolated fixture, before the first new write.
    db.exec(`ALTER TABLE facet_revision RENAME TO initial_clocks;
      CREATE TABLE facet_revision AS SELECT views,tags,members FROM initial_clocks`)
    const clocks = () => db.prepare('SELECT * FROM facet_revision').get()
    const count = () => reader.catalogPage({}).scopes['search:s']
    assert.equal(count(), 1)
    assert.equal(clocks().covered, undefined)
    const pin = () => writer.item([id], { action: 'pin' })
    const version = pin()
    assert.equal(clocks().covered, version)
    assert.equal(count(), 1)
    // An older build writes a real catalog edit but leaves these new columns untouched.
    const oldEdit = title => {
      const before = clocks()
      writer.updateCatalog({ rows: [{ id, expected: writer.get(id).version, changes: { title } }] })
      db.prepare('UPDATE facet_revision SET metadata=?,covered=?').run(before.metadata, before.covered)
    }
    oldEdit('Sun')
    assert.equal(count(), 0)
    pin()
    assert.equal(count(), 0)
    oldEdit('Moon')
    pin() // No intervening read: a new writer must notice the gap too.
    assert.equal(count(), 1)
  } finally { reader.close(); db.close(); writer.close() }
})

test('new collections use two trees and keep order, uniqueness and reverse membership through replay', () => {
  const root = fresh(), store = openStore(root)
  const ids = ['b', 'c', 'a'].map(c => c.repeat(64))
  try {
    for (const id of ids) store.addBibliography({ id, kind: 'bibliography', pdfName: id[0] })
    store.setLibrary({ collections: ['y', 'a'].map(id => ({ id, name: id, parentId: null, documentIds: ids })) })
    const db = new DatabaseSync(join(root, 'db/main.sqlite'), { readOnly: true })
    try {
      const names = db.prepare("PRAGMA index_list('collection_members')").all()
      assert.deepEqual(names.filter(row => row.origin !== 'pk').map(row => row.name), ['member_order'])
      const pk = db.prepare("PRAGMA table_info('collection_members')").all().map(row => [row.name, row.pk])
      assert.deepEqual(pk, [['collection_id', 2], ['document_id', 1], ['slot', 0]])
    } finally { db.close() }
    assert.deepEqual(store.catalogPage({}).items.map(r => r.collectionIds), ids.map(() => ['a', 'y']))
    const next = store.library()
    next.collections[0].documentIds = [ids[2], ids[0], ids[2]]
    store.setLibrary(next)
    store.attach('owner', [ids[0], ids[1]], 'y')
    assert.deepEqual(store.library().collections[0].documentIds, [ids[2], ids[0], ids[1]])
  } finally { store.close() }
  const copy = restoreStore(root, join(fresh(), 'copy'))
  try {
    assert.deepEqual(copy.library().collections.map(c => c.documentIds), [[ids[2], ids[0], ids[1]], ids])
    assert.equal(copy.list({ collection: 'y' }).total, 3)
  } finally { copy.close() }
})

test('UI and tool edits invalidate only affected counts and leave unchanged tag rows alone', async () => {
  const root = fresh(), reader = openStore(root), writer = openStore(root)
  const db = new DatabaseSync(join(root, 'db/main.sqlite'))
  const [a, b] = ['a'.repeat(64), 'b'.repeat(64)]
  const page = () => reader.catalogPage({})
  const edit = (action, changes = {}) => libraryMutation(writer, new Map(), { documentId: a, action, ...changes })
  const keys = () => db.prepare('SELECT * FROM facet_revision').get()
  try {
    for (const id of [a, b]) writer.addBibliography({ id, kind: 'bibliography', pdfName: id[0], item: { tags: ['Old'] } })
    writer.setLibrary({ collections: [{ id: 'one', name: 'Group', parentId: null, documentIds: [a] }],
      savedSearches: [{ id: 's', name: 'Starred', match: 'all', conditions: [{ field: 'starred', op: 'is', value: true }] }] })
    db.exec(`CREATE TABLE touched(tag TEXT); CREATE TRIGGER tags_removed AFTER DELETE ON tags BEGIN
      INSERT INTO touched VALUES(old.tag); END`)
    const initial = page(), clocks = keys()
    await edit('pin', { pinned: true })
    assert.deepEqual({ ...keys() }, { ...clocks, covered: page().revision })
    assert.throws(() => reader.catalogPage({ revision: initial.revision }), /conflict/)
    assert.equal(page().items[0].item.pinned, true)
    await edit('star', { starred: true })
    const star = page()
    assert.equal(star.tags, initial.tags)
    assert.equal(star.counts.starred, 1)
    assert.equal(star.scopes['search:s'], 1)
    assert.equal(keys().members, clocks.members)
    await edit('opened', { advanceStatus: true })
    const opened = page()
    assert.equal(opened.counts.reading, 1)
    assert.equal(opened.recent[0].id, a)
    await edit('opened', { advanceStatus: true })
    assert.equal(page().counts, opened.counts)
    writer.item([a, b], { action: 'status', status: 'read' })
    assert.equal(page().counts.read, 2)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM touched').get().n, 0)
    const before = page()
    await edit('tag', { tag: 'New' })
    assert.equal(page().counts, before.counts)
    assert.equal(page().tags.find(t => t.tag === 'new').count, 1)
    assert.equal(keys().members, clocks.members)
    await edit('trash')
    assert.equal(page().scopes['collection:one'], 0)
    assert.equal(page().scopes['search:s'], 0)
    assert.equal(page().counts.trashed, 1)
    assert.deepEqual(page().tags.map(t => [t.tag, t.count]), [['old', 1]])
  } finally { db.close(); reader.close(); writer.close() }
})

test('mixed catalog edits merge count changes and roll back every row on a final conflict', () => {
  const root = fresh(), reader = openStore(root), writer = openStore(root)
  const db = new DatabaseSync(join(root, 'db/main.sqlite'), { readOnly: true })
  const keys = () => db.prepare('SELECT * FROM facet_revision').get()
  const ids = ['a', 'b', 'c'].map(c => c.repeat(64))
  try {
    for (const id of ids) writer.addBibliography({ id, kind: 'bibliography', pdfName: id[0], item: { tags: ['Old'] } })
    const patches = [{ tags: ['New', 'new'] }, { status: 'read' }, { pinned: true }]
    const rows = ids.map((id, i) => {
      const { version, item } = writer.get(id)
      return { id, expected: version, changes: { item: { ...item, ...patches[i] } } }
    })
    reader.item([ids[2]], { action: 'star' })
    const before = reader.catalogPage({}), initial = keys()
    assert.throws(() => writer.updateCatalog({ rows }), /conflict/)
    assert.deepEqual(reader.catalogPage({}), before)
    assert.deepEqual(keys(), initial)
    assert.equal(reader.list({ tag: 'new' }).total, 0)
    const last = writer.get(ids[2])
    rows[2].expected = last.version
    rows[2].changes.item = { ...last.item, pinned: true }
    const seq = writer.updateCatalog({ rows })
    const page = reader.catalogPage({})
    assert.deepEqual({ ...keys() }, { ...initial, views: seq, tags: seq, covered: seq })
    assert.equal(page.counts.read, 1)
    assert.equal(page.counts.starred, 1)
    assert.deepEqual(page.tags.map(t => [t.tag, t.count]), [['new', 1], ['old', 2]])
    assert.equal(page.items[0].id, ids[2])
    assert(page.items.every(row => row.version === seq))
    const reopened = openStore(root)
    try { assert.deepEqual(reopened.catalogPage({}), page) } finally { reopened.close() }
  } finally { db.close(); reader.close(); writer.close() }
})

test('text search counts share folded fields across batches without changing matches', t => {
  const store = openStore(fresh())
  try {
    const docs = [
      { title: '  Café 茶\n100%_  ', authors: ['Ada', 'Li'] },
      { title: '', authors: [] },
      { title: 'A', authors: [' É ', 'Li'] },
      { title: 'hidden', authors: ['Ada', 'Li'], item: { trashed: true } },
    ]
    for (const [i, doc] of docs.entries()) store.addBibliography({ id: String(i).repeat(64),
      kind: 'bibliography', pdfName: 'Fallback ' + i, ...doc })
    const row = (field, op, value) => ({ field, op, value })
    const cases = [
      [row('title', 'is', 'CAFÉ 茶\n100%_')], [row('authors', 'contains', 'DA L')],
      [row('title', 'not-contains', 'Fallback')], [row('title', 'contains', '100%_')],
      [row('authors', 'is-not', 'ada li')], [row('authors', 'is', 'é  li')],
      [row('title', 'contains', '茶'), row('authors', 'is', 'ada li')],
      [row('title', 'is', 'A'), row('authors', 'is', 'ada li')],
    ]
    const savedSearches = Array.from({ length: 69 }, (_, i) => ({ id: 's' + i, name: 'S' + i,
      match: i % 2 ? 'any' : 'all', conditions: cases[i % cases.length] }))
    savedSearches.splice(1, 0, { id: 'other', name: 'Other', match: 'all', conditions: [row('starred', 'is', false)] })
    savedSearches.push({ id: 'invalid', name: 'Invalid', match: 'all', conditions: [row('title', 'is', '')] })
    store.setLibrary({ savedSearches })
    const prepare = DatabaseSync.prototype.prepare
    let scans = 0
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (sql.includes('catalog_fold') && sql.includes('COUNT(*)')) scans++
      return prepare.call(this, sql)
    })
    const { scopes } = store.catalogPage({})
    assert.deepEqual(cases.map((_, i) => scopes['search:s' + i]), [1, 1, 2, 1, 2, 1, 1, 2])
    assert.equal(scopes['search:invalid'], 0)
    assert.equal(scopes['search:other'], 3)
    assert.ok(scans > 1 && scans < 10, 'expected bounded text batches, got ' + scans)
    for (const { id } of savedSearches) {
      const selection = { kind: 'search', name: id }
      assert.equal(scopes['search:' + id], store.list({ selection }).total)
    }
  } finally { store.close() }
})

test('a saved page reuses only the exact live scope at its current revision', t => {
  const root = fresh(), store = openStore(root), peer = openStore(root)
  const ids = ['a', 'b', 'c'].map(x => x.repeat(64))
  const selection = { kind: 'search', name: 's' }
  try {
    for (const [i, id] of ids.entries()) peer.addBibliography({ id, kind: 'bibliography', pdfName: 'Book' + i,
      title: 'Moon ' + i, item: { tags: ['tag' + i], trashed: i === 2 } })
    const search = { id: 's', name: 'S', match: 'all', conditions: [{ field: 'title', op: 'contains', value: 'moon' }] }
    peer.setLibrary({ savedSearches: [search] })
    const prepare = DatabaseSync.prototype.prepare
    let counts = 0
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (sql.includes('COUNT(*) AS n FROM papers') && sql.includes('catalog_fold')) counts++
      return prepare.call(this, sql)
    })
    const read = options => store.catalogPage({ selection, limit: 1, ...options })
    const first = read({ offset: 99 })
    assert.equal(first.total, 2)
    assert.equal(first.offset, 1)
    first.scopes['search:s'] = 999 // The response must not be a handle to internal totals.
    assert.equal(read({ lite: true, offset: 2 }).items.length, 0)
    assert.equal(read({}).total, 2)
    assert.equal(counts, 0)
    assert.equal(read({ tags: ['tag0'] }).total, 1)
    assert.equal(read({ tag: 'tag0', query: 'moon', status: 'unread' }).total, 1)
    assert.equal(read({ tags: ['tag0', 'tag1'] }).total, 0)
    assert.equal(read({ tags: ['tag2'], includeTrashed: true }).total, 1)
    assert.equal(read({ tags: ['tag0'], documentIds: [ids[1]] }).total, 0)
    assert.equal(read({ tag: 'tag2', trashed: true, order: 'year-asc' }).items[0].id, ids[2])
    assert.equal(read({ query: 'missing' }).total, 0)
    assert.equal(read({ documentIds: [] }).total, 0)
    assert.equal(read({ trashed: true }).total, 1)
    assert.equal(read({ includeTrashed: true }).total, 3)
    peer.updateCatalog({ rows: [{ id: ids[1], expected: peer.get(ids[1]).version, changes: { title: 'Sun' } }] })
    assert.equal(read({ lite: true }).total, 1)
    assert.equal(read({}).total, 1)
    // Legacy duplicate IDs: selection uses the first definition, scopes the last.
    peer.setLibrary({ savedSearches: [search, { ...search, conditions: [{ field: 'title', op: 'is', value: 'none' }] }] }, peer.library().version)
    const duplicate = read({})
    assert.equal(duplicate.total, 1)
    assert.equal(duplicate.scopes['search:s'], 0)
    peer.setLibrary({ savedSearches: [search] }, peer.library().version)
    assert.equal(read({}).total, 1)
  } finally { peer.close(); store.close() }
})

test('a relative search page evaluates the current instant even within one sidebar bucket', t => {
  const store = openStore(fresh())
  let clock = Date.parse('2026-03-02T00:00:00Z')
  t.mock.method(Date, 'now', () => clock)
  try {
    store.addBibliography({ id: 'e'.repeat(64), kind: 'bibliography', pdfName: 'Book',
      item: { added: '2026-03-01T00:00:05Z' } })
    store.setLibrary({ savedSearches: [{ id: 's', name: 'S', match: 'all', conditions: [
      { field: 'title', op: 'contains', value: 'book' }, { field: 'added', op: 'last-days', value: 1 },
    ] }] })
    const read = () => store.catalogPage({ selection: { kind: 'search', name: 's' } })
    assert.equal(read().total, 1)
    clock += 6000
    const page = read()
    assert.equal(page.scopes['search:s'], 1)
    assert.equal(page.total, 0)
    assert.equal(page.items.length, 0)
  } finally { store.close() }
})

test('unfiltered pages share the live count across a bucket, never across a peer edit', t => {
  const root = fresh(), store = openStore(root), peer = openStore(root)
  const id = 'a'.repeat(64)
  let clock = Date.parse('2026-03-01T00:00:01Z')
  t.mock.method(Date, 'now', () => clock)
  try {
    peer.addBibliography({ id, kind: 'bibliography', pdfName: 'Book' })
    let counts = 0
    const prepare = DatabaseSync.prototype.prepare
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (sql === 'SELECT COUNT(*) AS n FROM papers WHERE trashed=?') counts++
      return prepare.call(this, sql)
    })
    const first = store.catalogPage({})
    assert.equal(first.total, 1)
    const shared = first.counts
    const sameBucket = store.catalogPage({})
    assert.equal(sameBucket.total, 1)
    assert.equal(sameBucket.counts.all, 1)
    assert.equal(sameBucket.counts, shared)
    shared.all = 999
    const repaired = store.catalogPage({})
    assert.equal(repaired.total, 1)
    assert.equal(repaired.counts.all, 1)
    clock += 30000
    const next = store.catalogPage({})
    assert.equal(next.total, 1)
    assert.equal(next.counts.all, 1)
    assert.equal(store.catalogPage({ lite: true }).total, 1)
    assert.equal(counts, 0)
    assert.equal(store.catalogPage({ query: 'missing' }).total, 0)
    peer.item([id], { action: 'trash' })
    assert.equal(store.catalogPage({ lite: true }).total, 0)
    assert.equal(store.catalogPage({}).total, 0)
    assert.equal(repaired.counts.all, 1) // A later request must not rewrite the earlier page.
    assert.equal(store.catalogPage({ trashed: true }).total, 1)
  } finally { peer.close(); store.close() }
})

test('time buckets refresh relative searches, not fixed text counts, until a peer edit', t => {
  const root = fresh(), store = openStore(root), peer = openStore(root)
  const id = 'c'.repeat(64)
  let clock = Date.parse('2026-03-02T00:00:00Z')
  t.mock.method(Date, 'now', () => clock)
  try {
    peer.addBibliography({ id, kind: 'bibliography', pdfName: 'Example', title: 'Moon',
      item: { added: '2026-03-01T00:00:05Z' } })
    peer.setLibrary({ savedSearches: [
      { id: 'm', name: 'Moon', match: 'all', conditions: [{ field: 'title', op: 'contains', value: 'moon' }] },
      { id: 'd', name: 'Day', match: 'any', conditions: [{ field: 'added', op: 'last-days', value: 1 }] },
    ] })
    const prepare = DatabaseSync.prototype.prepare
    let textCounts = 0
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (sql.includes('catalog_fold') && sql.includes('COUNT(*)')) textCounts++
      return prepare.call(this, sql)
    })
    const read = () => { const { scopes } = store.catalogPage({}); return [scopes['search:m'], scopes['search:d']] }
    assert.deepEqual(read(), [1, 1])
    clock += 30000
    assert.deepEqual(read(), [1, 0])
    assert.equal(textCounts, 1)
    peer.updateCatalog({ rows: [{ id, expected: peer.get(id).version, changes: { title: 'Sun' } }] })
    assert.deepEqual(read(), [0, 0])
    assert.equal(textCounts, 2)
  } finally { peer.close(); store.close() }
})

test('saved counts follow their condition groups across connections', t => {
  const root = fresh(), reader = openStore(root), writer = openStore(root)
  const id = 'd'.repeat(64)
  try {
    writer.addBibliography({ id, kind: 'bibliography', pdfName: 'Moon', title: 'Moon', year: '2024',
      authors: ['Ada'], item: { tags: ['Old'], status: 'read', lastOpened: '2000-01-01T00:00:00Z' } })
    const conditions = {
      title: { field: 'title', op: 'contains', value: 'moon' },
      star: { field: 'starred', op: 'is', value: true },
      status: { field: 'status', op: 'is', value: 'read' },
      tag: { field: 'tag', op: 'is', value: 'old' },
      collection: { field: 'collection', op: 'is', value: 'papers' },
      opened: { field: 'lastOpened', op: 'between', value: ['1999-01-01', '2001-01-01'] },
    }
    const savedSearches = Object.entries(conditions).map(([id, condition]) => ({ id, name: id, match: 'all', conditions: [condition] }))
    savedSearches.push({ id: 'both', name: 'Both', match: 'all', conditions: [conditions.tag, conditions.title] })
    const setMembers = documentIds => writer.setLibrary({ savedSearches,
      collections: [{ id: 'papers', name: 'Papers', parentId: null, documentIds }] }, writer.library().version)
    setMembers([id])
    const prepare = DatabaseSync.prototype.prepare
    let counts = 0
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (sql.includes('SELECT COUNT(*) AS count FROM papers WHERE trashed=0 AND')) counts++
      if (sql.includes('COUNT(*) FILTER (WHERE')) counts += sql.split('COUNT(*) FILTER (WHERE').length - 1
      return prepare.call(this, sql)
    })
    const expected = { title: 1, star: 0, status: 1, tag: 1, collection: 1, opened: 1, both: 1 }
    const check = (queries, changes = {}) => {
      counts = 0
      const { scopes } = reader.catalogPage({})
      for (const [key, value] of Object.entries(Object.assign(expected, changes))) assert.equal(scopes['search:' + key], value, key)
      assert.equal(counts, queries)
    }
    check(7)
    const edit = changes => writer.updateCatalog({ rows: [{ id, expected: writer.get(id).version, changes }] })
    edit({ item: { ...writer.get(id).item, pinned: true } })
    check(0)
    writer.item([id], { action: 'star' })
    check(2, { star: 1 })
    writer.item([id], { action: 'status', status: 'unread' })
    check(2, { status: 0 })
    edit({ title: 'Sun' })
    check(2, { title: 0, both: 0 })
    writer.item([id], { action: 'untag', tag: 'old' })
    check(2, { tag: 0 })
    writer.item([id], { action: 'opened', advanceStatus: false })
    check(1, { opened: 0 })
    setMembers([])
    check(1, { collection: 0 })
    writer.attach('session', [id], 'papers')
    check(1, { collection: 1 })
    savedSearches[0] = { ...savedSearches[0], conditions: [{ ...conditions.title, value: 'sun' }] }
    setMembers([id])
    check(2, { title: 1 })
    writer.item([id], { action: 'trash' })
    check(7, { title: 0, star: 0, collection: 0 })
    writer.item([id], { action: 'restore' })
    check(7, { title: 1, star: 1, collection: 1 })
  } finally { writer.close(); reader.close() }
})

test('new primary covers view counts and indexes only PDFs that still need text', () => {
  const root = fresh(), store = openStore(root)
  const id = 'a'.repeat(64)
  try {
    store.addBibliography({ id, kind: 'bibliography', pdfName: 'No PDF', item: { starred: true } })
    const db = new DatabaseSync(join(root, 'db/main.sqlite'), { readOnly: true })
    try {
      const columns = db.prepare("PRAGMA index_info('papers_status')").all().map(row => row.name)
      assert.deepEqual(columns, ['trashed', 'status', 'starred'])
      const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE name='sources_unmarked'").get().sql
      assert.match(sql, /WHERE count=0 AND pack<>''/)
    } finally { db.close() }
    assert.deepEqual(store.search({ query: 'anything', trashed: false }).unmarked, [])
    const blank = store.add({ pdf: Buffer.from('%PDF-1.6 blank'), pdfName: 'blank.pdf' })
    assert.deepEqual(store.search({ query: 'anything', trashed: false }).unmarked, ['blank.pdf'])
    store.item([blank.id], { action: 'trash' })
    assert.deepEqual(store.search({ query: 'anything', trashed: false }).unmarked, [])
    assert.equal(store.catalogPage({}).counts.starred, 1)
  } finally { store.close() }
})

test('large catalog tags keep NOCASE order and visibility with or without the reverse index', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(CATALOG_TABLES)
    db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<25000)
      INSERT INTO papers(document_id,signature,identity,value,status,trashed,starred,pinned,pdf_name,search_text)
      SELECT printf('%064x',i),'','','{}','read',i%31=0,0,0,'','' FROM n`)
    const tag = db.prepare("INSERT INTO tags VALUES(printf('%064x',?),?)")
    for (const [i, name] of [[1, 'z'], [2, 'z'], [3, 'a'], [4, 'B'], [5, '中文'], [31, 'hidden'], [25001, 'orphan']]) {
      tag.run(i, name)
    }
    const check = () => {
      const { tags, counts } = catalogFacets(db, {}, 0)
      assert.equal(counts.all + counts.trashed, 25000)
      assert.deepEqual(tags.map(row => [row.tag, row.count]), [['a', 1], ['B', 1], ['z', 2], ['中文', 1]])
    }
    check()
    // A legacy projection need not have the reverse lookup index.
    db.exec('DROP INDEX tags_by_document')
    check()
  } finally { db.close() }
})

test('identical membership combinations add their full size once to each shared ancestor', () => {
  const store = openStore(fresh())
  try {
    const ids = ['a', 'b', 'c', 'd'].map(c => c.repeat(64))
    for (const id of ids) store.addBibliography({ id, kind: 'bibliography', pdfName: id[0] })
    store.setLibrary({ collections: [
      { id: 'parent', name: 'Root', parentId: null, documentIds: [] },
      { id: 'left', name: 'L', parentId: 'parent', documentIds: ids.slice(0, 3) },
      { id: 'right', name: 'R', parentId: 'parent', documentIds: ids.slice(0, 2) },
    ] })
    const counts = () => store.catalogPage({}).scopes
    assert.deepEqual(counts(), { 'collection:parent': 3, 'collection:left': 3, 'collection:right': 2, 'view:unfiled': 1 })
    store.item([ids[0]], { action: 'trash' })
    assert.deepEqual(counts(), { 'collection:parent': 2, 'collection:left': 2, 'collection:right': 1, 'view:unfiled': 1 })
  } finally { store.close() }
})

test('facets require a visible paper, count overlapping ancestors once and preserve unfiled semantics', () => {
  const root = fresh(), store = openStore(root)
  const db = new DatabaseSync(join(root, 'db/main.sqlite'))
  const [a, b, c, d, e, missing] = ['a', 'b', 'c', 'd', 'e', 'f'].map(s => s.repeat(64))
  try {
    for (const id of [a, b, c, d, e]) store.addBibliography({ id, kind: 'bibliography', pdfName: id[0],
      item: { tags: ['ALPHA', 'alpha', '中文'] } })
    const collections = [
      { id: 'parent', name: 'Root', parentId: null, documentIds: [a] },
      { id: 'child', name: 'Child', parentId: 'parent', documentIds: [a, b, missing] },
      { id: 'c,"尾', name: 'Leaf', parentId: 'child', documentIds: [a, b, e] },
      { id: 'sibling', name: 'Sibling', parentId: 'parent', documentIds: [b] },
      { id: 'other', name: 'Other', parentId: null, documentIds: [a] },
      { id: ' child ', name: 'Legacy', parentId: null, documentIds: [] },
    ]
    store.setLibrary({ collections })
    // A dangling tag is not a paper. An unknown collection still makes a paper filed.
    db.prepare('INSERT INTO tags VALUES(?,?),(?,?)').run(missing, 'alpha', missing, 'orphan')
    db.prepare('INSERT INTO collection_members(collection_id,document_id,slot) VALUES(?,?,?)').run('missing', c, 1024)
    db.prepare('UPDATE papers SET trashed=2 WHERE document_id=?').run(e)
    const check = () => {
      const page = store.catalogPage({ limit: 1 })
      for (const row of collections) {
        const selection = { kind: 'collection', name: row.id }
        assert.equal(page.scopes['collection:' + row.id], store.list({ selection }).total, row.id)
      }
      assert.equal(page.scopes['view:unfiled'], store.list({ unfiled: true }).total)
      const count = store.list({ tag: 'ALPHA' }).total
      assert.deepEqual(page.tags.map(t => [t.tag, t.count]), count ? [['alpha', count], ['中文', count]] : [])
      return page.scopes
    }
    const initial = check()
    assert.equal(initial['collection:parent'], 2)
    assert.equal(initial['collection: child '], 2)
    assert.equal(initial['view:unfiled'], 1)
    store.item([a, b, c], { action: 'trash' })
    assert.equal(check()['collection:parent'], 0)
    store.item([d], { action: 'trash' })
    assert.equal(check()['view:unfiled'], 0)
    store.item([a, b, c], { action: 'restore' })
    assert.equal(check()['collection:parent'], 2)
  } finally { db.close(); store.close() }
})

test('facet counts agree across nested and empty collections, orphan members, trash and peer changes', () => {
  const root = fresh(), store = openStore(root), peer = openStore(root)
  try {
    const ids = Array.from({ length: 10 }, (_, i) => String(i).repeat(64))
    const collections = Array.from({ length: 24 }, (_, i) => ({ id: 'group' + i, name: 'Group ' + i,
      parentId: i === 1 ? 'group0' : i > 1 && i < 10 ? 'group1' : null,
      documentIds: i < 10 ? [ids[i], ids[0], ids[9]] : [] }))
    peer.setLibrary({ collections })
    assert.equal(store.catalogPage({}).scopes['collection:group0'], 0)
    for (const [i, id] of ids.slice(0, 9).entries()) peer.addBibliography({ id, kind: 'bibliography',
      pdfName: 'Book' + i, item: { tags: i ? ['A', '中文'] : [], starred: i % 2 === 0 } })
    const check = () => {
      const page = store.catalogPage({})
      for (const { id } of collections) {
        assert.equal(page.scopes['collection:' + id], peer.list({ collection: id }).total, id)
      }
      for (const { tag, count } of page.tags) assert.equal(count, peer.list({ tag }).total)
      assert.equal(page.counts.starred, peer.list({ starred: true }).total)
      assert.equal(page.scopes['view:unfiled'], peer.list({ unfiled: true }).total)
      return page
    }
    const initial = check()
    assert.equal(initial.scopes['collection:group0'], 9)
    assert.deepEqual(initial.tags.map(row => [row.tag, row.count]), [['a', 8], ['中文', 8]])
    peer.item([ids[0], ids[4]], { action: 'trash' })
    assert.equal(check().scopes['collection:group1'], 7)
    peer.item([ids[1]], { action: 'star', starred: true })
    assert.equal(check().counts.starred, 4)
    peer.item(ids.slice(0, 9), { action: 'trash' })
    assert.deepEqual(check().tags, [])
    peer.setLibrary({ collections: [] }, peer.library().version)
    peer.item([ids[1]], { action: 'restore' })
    assert.equal(store.catalogPage({}).scopes['view:unfiled'], 1)
  } finally { peer.close(); store.close() }
})

test('catalog pages keep pinned, missing and tied keys ordered across filters and version changes', () => {
  const store = openStore(fresh())
  try {
    const ids = Array.from({ length: 18 }, (_, i) => (31 - i).toString(16).padStart(64, '0'))
    for (const [i, id] of ids.entries()) {
      store.addBibliography({ id, kind: 'bibliography', pdfName: ['Same', 'same', 'A', '书'][i % 4] + '.pdf',
        year: i % 5 ? String(2010 + i % 2) : '', title: '研究 ' + i,
        item: { pinned: i % 7 === 0, tags: i % 6 ? ['Test'] : [], status: i % 11 ? 'read' : 'unread',
          lastOpened: i % 3 ? null : '2021-06-01T00:00:00.000Z' } })
    }
    store.item([ids[13]], { action: 'trash' })
    store.item([ids[2]], { action: 'star', starred: true })
    const all = ids.map(id => store.get(id))
    for (const [order, key] of [['title', r => r.pdfName.toLowerCase()], ['opened', r => r.item.lastOpened ? 0 : 1],
      ['year-asc', r => r.year ? +r.year : Infinity], ['year-desc', r => r.year ? -r.year : Infinity], ['added', () => 0]]) {
      const matches = all.filter(r => r.item.status === 'read' && r.item.tags.includes('Test'))
        .sort((a, b) => b.item.pinned - a.item.pinned || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0) || a.id.localeCompare(b.id))
      const sorted = matches.filter(r => !r.item.trashed)
      const req = { order, query: '研究', status: 'read', tags: ['test'], documentIds: ids, limit: 3 }
      const page = store.catalogPage(req)
      assert.equal(page.total, sorted.length)
      for (let offset = 0; offset < sorted.length + 3; offset += 3) {
        const expected = sorted.slice(offset, offset + 3)
        assert.deepEqual(store.list({ ...req, offset }).items, expected)
        const lite = store.catalogPage({ ...req, revision: page.revision, offset, lite: true })
        assert.deepEqual(lite.items.map(r => [r.id, r.version]), expected.map(r => [r.id, r.version]))
      }
      assert.deepEqual(store.catalogPage({ ...req, offset: 99 }).items.map(r => r.id), sorted.slice(-3).map(r => r.id))
      assert.deepEqual(store.list({ ...req, includeTrashed: true, offset: matches.length - 2 }).items, matches.slice(-2))
      assert.deepEqual(store.list({ order, offset: all.length - 2, limit: 3 }).items, store.list({ order, limit: 50 }).items.slice(-1))
    }
  } finally { store.close() }
})

test('one catalog decision rolls back stale collection and item changes; replay restores session and version', () => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root), other = openStore(root)
  let a, b, version
  try {
    ;[a,b] = store.addMany([paper('one'),paper('two')])
    const library = { collections: [{ id: 'group', name: 'Group', parentId: null, documentIds: [a.id] }] }
    const rows = [a,b].map(({ id, version }) => ({ id, expected: version, changes: { title: 'Edited' } }))
    other.item([b.id], { action: 'star', starred: true })
    assert.throws(() => store.updateCatalog({ library, expectedLibrary: 0, rows }), /conflict/)
    assert.equal(store.library().version, 0)
    assert.equal(store.get(a.id).title, undefined)
    assert.throws(() => store.updateCatalog({ rows: [{ ...rows[0], changes: { pdfPath: 'no' } }] }), /Reserved/)
    store.snapshot()
    rows[1].expected = store.get(b.id).version
    version = store.updateCatalog({ library, expectedLibrary: 0, rows })
    assert.throws(() => store.select('one', rows, true), /conflict/)
    store.select('one', [{ id: a.id, expected: version }], true)
    assert.deepEqual(store.selected('two'), [])
    assert.equal(store.list({ query: 'Edited', collection: 'Group' }).total, 1)
  } finally { other.close(); store.close() }
  const copy = restoreStore(root, join(dir, 'copy'))
  try {
    assert.deepEqual(copy.selected('one'), [a.id])
    assert.equal(copy.library().version, version)
    assert.equal(copy.get(b.id).version, version)
    assert.equal(copy.get(b.id).item.starred, true)
    assert.equal(copy.get(a.id).title, 'Edited')
    copy.select('one', [{ id: a.id }], false)
    assert.deepEqual(copy.selected('one'), [])
  } finally { copy.close() }
})

test('local rebuild refreshes an outdated outline without losing user data or breaking search watermarks', () => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  let id, expected
  try {
    const ref = store.add(paper('old'))
    id = ref.id
    store.edit(id, ref.version, { translations: [{ id: 'p1-h1', zh: '果园' }], threads: [{ id: 'note' }] })
    assert.equal(store.sync(), 1)
    store.snapshot()
    const before = store.read(id)
    const version = store.rebuildOutline(id)
    expected = store.read(id)
    assert.match(expected.outline, /Orchard/)
    assert.deepEqual(expected, { ...before, outline: expected.outline, version })
    assert.equal(store.rebuildOutline(id), version)
    assert.equal(store.search({ query: 'orchard' }).matched, 1)
    assert.equal(store.rebuildIndex(), 1)
    assert.equal(store.sync(), 0)
    assert.equal(store.search({ query: 'orchard' }).matched, 1)
  } finally { store.close() }
  assert.equal(references(root).groups.historyOnly.files, 1)
  const copy = restoreStore(root, join(dir, 'copy'))
  try { assert.deepEqual(copy.read(id), expected) } finally { copy.close() }
})
