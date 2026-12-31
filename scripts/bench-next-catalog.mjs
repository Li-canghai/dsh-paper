// Offline, shared file, catalog queries only. Optional arguments: baseline lib directory, document count.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { normalizeItem } from '../lib/library.js'
import { openJournal } from '../lib/next-journal.js'
import { schema } from '../lib/next-state.js'
import { openStore } from '../lib/next-store.js'

const n = Number(process.argv[3] ?? 8192)
if (!Number.isSafeInteger(n) || n < 256 || n > 50000) throw new RangeError('Expected 256–50000 documents')
const versions = [openStore]
if (process.argv[2]) versions.unshift((await import(pathToFileURL(resolve(process.argv[2], 'next-store.js')).href)).openStore)
const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const root = fs.mkdtempSync(join(tmp, 'bench-catalog-'))
const hash = x => createHash('sha256').update(String(x)).digest('hex')
function sample(i) {
  const id = hash(i), item = normalizeItem({ status: ['read', 'unread', 'reading'][i % 3],
    pinned: i % 37 === 0, tags: ['tag' + i % 17], starred: i % 29 === 1,
    lastOpened: i % 9 ? null : new Date(1680000000000 + i).toISOString(),
    added: new Date(1700000000000 + i).toISOString() })
  return { ref: { id, pack: hash('pack' + i), count: 12 }, row: { id, documentId: id, item,
    title: '研究 Methods ' + i, year: i % 4 ? String(1990 + i % 29) : '', authors: ['Smith', '王五'],
    pdfName: `Paper ${(i * 7919) % 1024}.pdf`, readable: true, available: true } }
}
// The same synthetic references are visible to both readers. No PDF or pack is needed by catalogPage.
openStore(root).close()
const journal = openJournal(join(root, 'db'), schema)
try {
  for (let i = 0; i < n; i += 256) {
    const docs = Array.from({ length: Math.min(256, n - i) }, (_, j) => sample(i + j))
    journal.commit({ format: 2, type: 'add', changeId: hash('event' + i).slice(0, 36), docs })
  }
  assert.equal(journal.verify().seq, Math.ceil(n / 256))
} finally { journal.close() }

const cases = []
for (const order of ['added', 'title', 'opened', 'year-asc', 'year-desc']) {
  cases.push([order + '/first', { order }], [order + '/middle', { order, offset: Math.floor(n / 2) }],
    [order + '/last', { order, offset: n - 50 }], [order + '/partial', { order, offset: n - 7 }])
}
cases.push(['title/status', { order: 'title', status: 'read', offset: Math.ceil(n / 3) - 50 }],
  ['year/tag', { order: 'year-asc', tags: ['tag0'], offset: Math.max(0, Math.ceil(n / 17) - 50) }],
  ['opened/query', { order: 'opened', query: '研究', offset: n - 50 }])
console.log(process.version, process.versions.sqlite, n)
const readers = []
try {
  for (const open of versions) readers.push(open(root))
  for (const [name, options] of cases) {
    const request = { limit: 50, lite: true, ...options }
    const samples = readers.map(() => [])
    let expected
    for (let i = 0; i < 11; i++) for (let j = 0; j < readers.length; j++) {
      const k = (i + j) % readers.length
      const start = performance.now()
      const page = readers[k].catalogPage(request)
      const ms = performance.now() - start
      assert.equal(page.items.length, Math.min(50, page.total - page.offset))
      expected ??= page
      assert.deepEqual(page, expected)
      if (i >= 2) samples[k].push(ms)
    }
    console.log(name, samples.map(a => +a.sort((a, b) => a - b)[4].toFixed(3)))
  }
} finally { for (const store of readers) store.close() }
