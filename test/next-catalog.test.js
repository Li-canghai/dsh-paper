import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openStore, restoreStore } from '../lib/next-store.js'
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
