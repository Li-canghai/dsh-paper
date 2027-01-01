// Offline comparison of full catalog pages. Optional: baseline lib directory, document count, 'edits' or 'saved-edits'.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { normalizeItem } from '../lib/library.js'

const n = Number(process.argv[3] ?? 8192)
if (!Number.isSafeInteger(n) || n < 256 || n > 50000) throw new RangeError('Expected 256–50000 documents')
const builds = [join(import.meta.dirname, '..', 'lib')]
if (process.argv[2]) builds.unshift(resolve(process.argv[2]))
const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const dir = fs.mkdtempSync(join(tmp, 'bench-facets-'))
const hash = i => createHash('sha256').update(String(i)).digest('hex')
const ids = Array.from({ length: n }, (_, i) => hash(i))
const libraries = []
for (const lib of builds) {
  const load = name => import(pathToFileURL(join(lib, name + '.js')).href)
  const { openStore } = await load('next-store')
  const { openJournal } = await load('next-journal')
  const { schema } = await load('next-state')
  const root = join(dir, String(libraries.length))
  openStore(root).close()
  const journal = openJournal(join(root, 'db'), schema)
  try {
    // Synthetic references only; no PDF bytes or FTS. Keep the primary and event histories comparable.
    for (let start = 0; start < n; start += 256) {
      const docs = ids.slice(start, start + 256).map((id, off) => {
        const i = start + off
        const item = normalizeItem({ status: ['unread', 'read', 'reading'][i % 3], starred: i % 23 === 0,
          pinned: i % 37 === 0, trashed: i % 29 === 0, tags: ['tag' + i % 17, '组' + i % 5],
          added: new Date(1700000000000 + i % 10000).toISOString(), lastOpened: i % 9 ? null : '2024-01-02T00:00:00Z' })
        return { ref: { id, pack: hash('pack' + i), count: 12 }, row: { id, documentId: id, item,
          pdfName: 'Paper ' + i + '.pdf', authors: ['王五', 'Smith'], title: '研究 Methods ' + i } }
      })
      journal.commit({ format: 2, type: 'add', changeId: hash('event' + start).slice(0, 36), docs })
    }
    assert.equal(journal.verify().seq, Math.ceil(n / 256))
  } finally { journal.close() }
  libraries.push({ root, openStore, lib })
}
const mainKiB = () => libraries.map(({ root }) => fs.statSync(join(root, 'db', 'main.sqlite')).size / 1024)
console.log(process.version, process.versions.sqlite, n, 'main KiB', mainKiB())

const dirs = Array.from({ length: 48 }, (_, i) => ({ id: 'c' + i, name: 'Group ' + i,
  parentId: i < 8 ? null : 'c' + i % 8, documentIds: [] }))
ids.forEach((id, i) => {
  if (i % 5) for (const k of [i % 48, (i + 8) % 48]) dirs[k].documentIds.push(id)
})
const saved = [{ id: 'fixed', name: 'Text', match: 'all', conditions: [{ field: 'title', op: 'contains', value: 'methods' }] },
  { id: 'day', name: 'Time', match: 'any', conditions: [{ field: 'added', op: 'last-days', value: 30 }] }]
const now = Date.now
// Every added timestamp is inside the 30-day window, then outside it 30 seconds later.
const boundary = 1700000000000 + 30 * 86400000 - 5000
let clock = boundary
try {
  Date.now = () => clock
  for (const [name, collections, savedSearches] of [['plain', [], []], ['nested', dirs, []], ['saved', dirs, saved]]) {
    for (const { openStore, root } of libraries) {
      const writer = openStore(root)
      try { writer.setLibrary({ collections, savedSearches }, writer.library().version) } finally { writer.close() }
    }
    const times = libraries.map(() => [[], [], []])
    for (let round = 0; round < 11; round++) {
      const expected = []
      for (let step = 0; step < libraries.length; step++) {
        const k = (round + step) % libraries.length
        const { openStore, root } = libraries[k]
        const store = openStore(root)
        try {
          for (let i = 0; i < 3; i++) {
            clock = boundary + (i === 2 ? 30000 : 0)
            const start = performance.now()
            const page = store.catalogPage({ limit: 50 })
            const ms = performance.now() - start
            assert.equal(page.counts.all, n - Math.ceil(n / 29))
            if (savedSearches.length) assert.equal(page.scopes['search:day'], i === 2 ? 0 : page.counts.all)
            expected[i] ??= page
            assert.deepEqual(page, expected[i])
            if (round >= 2) times[k][i].push(ms)
          }
        } finally { store.close() }
      }
    }
    for (const [i, mode] of ['first', 'repeat', 'next-bucket'].entries()) {
      console.log(name + '/' + mode, times.map(rows => +rows[i].sort((a, b) => a - b)[4].toFixed(3)))
    }
  }
} finally { Date.now = now }

// Optional write + refresh pass. Use the same non-time-dependent UI actions on each
// build so the full response, including versions and recent items, can be compared.
if (['edits', 'saved-edits'].includes(process.argv[4])) {
  const savedSearches = process.argv[4] === 'saved-edits' ? saved : []
  const stores = []
  try {
    for (const { root, openStore, lib } of libraries) {
      const { libraryMutation } = await import(pathToFileURL(join(lib, 'next-library.js')).href)
      const store = openStore(root)
      stores.push({ store, libraryMutation })
      store.setLibrary({ collections: dirs, savedSearches }, store.library().version)
      const page = store.catalogPage({ limit: 50 })
      if (savedSearches.length) assert.equal(page.scopes['search:fixed'], page.counts.all)
    }
    for (const action of ['pin', 'star', 'tag', 'status-256']) {
      const times = stores.map(() => [[], [], []])
      for (let round = 0; round < 11; round++) {
        const on = round % 2 === 0
        const body = { documentId: ids[3], action: action === 'tag' && !on ? 'untag' : action,
          pinned: on, starred: on, tag: 'extra' }
        let expected
        for (let step = 0; step < stores.length; step++) {
          const k = (round + step) % stores.length
          const { store, libraryMutation } = stores[k]
          const start = performance.now()
          if (action === 'status-256') store.item(ids.slice(0, 256), { action: 'status', status: on ? 'read' : 'unread' })
          else await libraryMutation(store, null, body)
          const written = performance.now()
          const page = store.catalogPage({ limit: 50 })
          const end = performance.now()
          expected ??= page
          assert.deepEqual(page, expected)
          if (round >= 2) {
            times[k][0].push(written - start)
            times[k][1].push(end - written)
            times[k][2].push(end - start)
          }
        }
      }
      for (const [i, mode] of ['write', 'refresh', 'combined'].entries()) {
        console.log(action + '/' + mode, times.map(rows => +rows[i].sort((a, b) => a - b)[4].toFixed(3)))
      }
    }
  } finally { for (const { store } of stores) store.close() }
  console.log('after edits main KiB', mainKiB())
}
