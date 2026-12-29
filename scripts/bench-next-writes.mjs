// Synthetic write costs, not a migration benchmark. Optional path: baseline lib/ directory.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { normalizeItem } from '../lib/library.js'

async function backend(dir) {
  const load = name => import(pathToFileURL(join(dir, `next-${name}.js`)).href)
  const { schema } = await load('state')
  const { openJournal, restoreJournal } = await load('journal')
  const { initSearch, querySearch, searchWriter, replaceSearch } = await load('search')
  return { schema, openJournal, restoreJournal, initSearch, querySearch,
    writer: searchWriter ?? (db => (...args) => replaceSearch(db, ...args)) }
}
const versions = [await backend(join(import.meta.dirname, '../lib'))]
if (process.argv[2]) versions.unshift(await backend(resolve(process.argv[2])))
const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const batch = fs.mkdtempSync(join(tmp, 'bench-writes-'))
const hash = value => createHash('sha256').update(String(value)).digest('hex')
const docs = Array.from({ length: 2048 }, (_, i) => {
  const id = hash(i)
  return { ref: { id, pack: hash('pack' + i), count: 12 }, marks: [], threads: [],
    row: { id, documentId: id, pdfName: `Paper-${i}.pdf`, title: `Title ${i}`, year: String(2000 + i % 25),
      available: true, readable: true, item: normalizeItem({ tags: ['tag' + i % 20], added: new Date(1700000000000 + i).toISOString() }) } }
})
const event = (i, count) => ({ format: 2, type: 'add', docs: docs.slice(i, i + count), changeId: hash('stamp' + i).slice(0, 36) })
const events = Array.from({ length: docs.length / 32 }, (_, i) => event(i * 32, 32))
const rows = Array.from({ length: 12 }, (_, i) => ({ blockId: `p${i + 1}-p1`, text: 'memory 记忆 retrieval ' + i }))
const replacement = [{ blockId: 'p1-p1', text: 'updated memory' }]
const median = a => +a.sort((x, y) => x - y)[a.length >> 1].toFixed(3)
function measure(fn) {
  const start = performance.now()
  fn()
  return performance.now() - start
}
function checksum(db, table, key) {
  return hash(JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all()))
}
function memory(api) {
  const db = new DatabaseSync(':memory:')
  try {
    api.schema.init(db)
    api.initSearch(db)
    const write = fn => measure(() => { db.exec('BEGIN'); fn(); db.exec('COMMIT') })
    const catalog = write(() => events.forEach((e, i) => api.schema.apply(db, e, i + 1)))
    const index = write(() => {
      const replace = api.writer(db)
      for (const { row } of docs) replace(row.id, rows, row.pdfName)
    })
    const update = write(() => {
      const replace = api.writer(db)
      for (let i = 0; i < docs.length; i += 4) {
        const { row } = docs[i]
        replace(row.id, replacement, row.pdfName, i % 8 ? 1 : 0)
      }
    })
    const page = api.querySearch(db, { query: 'updated', activeOnly: true, readBlock: () => replacement[0] })
    assert.equal(page.matched, 256)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    const checks = ['papers', 'sources', 'tags', 'search_docs', 'search_layout', 'search_meta', 'search_active']
      .map(table => checksum(db, table, '1,2'))
    return { ms: { catalog, index, update }, result: { checks, page } }
  } finally { db.close() }
}
function single(api, name) {
  const root = join(batch, name), journal = api.openJournal(root, api.schema)
  let write, check, replay
  try {
    write = measure(() => { for (let i = 0; i < 128; i++) journal.commit(event(i, 1)) })
    assert.equal(journal.verify().seq, 128)
    check = checksum(journal.db, 'papers', 'document_id')
  } finally { journal.close() }
  let restored
  replay = measure(() => { restored = api.restoreJournal(root, root + '-copy', api.schema) })
  try { assert.equal(checksum(restored.db, 'papers', 'document_id'), check) } finally { restored.close() }
  const log = join(root, 'recovery.sqlite'), db = new DatabaseSync(log, { readOnly: true })
  try {
    const { bytes } = db.prepare('SELECT sum(length(CAST(payload AS BLOB))) AS bytes FROM events').get()
    return { ms: { write, replay }, result: check, sizes: { payload: bytes, file: fs.statSync(log).size } }
  } finally { db.close() }
}
console.log(process.version, process.versions.sqlite)
for (const [run, rounds] of [[memory, 9], [single, 5]]) {
  const samples = versions.map(() => [])
  let expected
  for (let i = 0; i < rounds; i++) for (let j = 0; j < versions.length; j++) {
    const n = (i + j) % versions.length
    const { ms, result, sizes } = run(versions[n], `v${n}-${i}`)
    expected ??= result
    assert.deepEqual(result, expected)
    if (i >= 2) samples[n].push({ ...ms, ...sizes })
  }
  console.log(run.name, samples.map(values => Object.fromEntries(Object.keys(values[0]).map(k => [k, median(values.map(v => v[k]))]))))
}
