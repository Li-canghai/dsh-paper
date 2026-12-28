// Synthetic scoring workloads; SQLite logical lengths after close, not disk allocation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { initSearch, querySearch, replaceSearch } from '../lib/next-search.js'

const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const batch = fs.mkdtempSync(join(tmp, 'bench-ranking-'))

function measure(papers, blocks, variants, order = 'score', offset = 0) {
  const path = join(batch, `${papers}-${blocks}-${variants}-${order}-${offset}.sqlite`)
  const db = new DatabaseSync(path)
  const result = { papers, blocks, variants, order, offset }
  const rows = Array.from({ length: blocks }, (_, i) => ({
    blockId: `p${1 + Math.floor(i / 8)}-${i % 8 ? 'p' : 'h'}${1 + i % 8}`,
    text: 'memory '.repeat(1 + i % variants) + 'paper '.repeat(1 + i % 7) + 'retrieval',
  }))
  try {
    initSearch(db)
    db.exec('BEGIN')
    const start = performance.now()
    for (let i = 0; i < papers; i++) replaceSearch(db, 'doc' + i, rows)
    db.exec('COMMIT')
    result.indexMs = Math.round(performance.now() - start)
    result.layoutBytes = db.prepare('SELECT sum(length(CAST(layout AS BLOB))) AS n FROM search_layout').get().n
    function query() {
      return querySearch(db, { query: 'memory', activeOnly: true, order, offset, limit: 5, readBlock: (_, i) => rows[i] })
    }
    const expected = query()
    assert.equal(expected.matched, blocks * papers)
    assert.equal(expected.candidates, 5)
    result.page = createHash('sha256').update(JSON.stringify(expected)).digest('hex').slice(0, 16)
    const times = []
    for (let i = 0; i < 23; i++) {
      const before = performance.now()
      const page = query()
      if (i >= 2) times.push(performance.now() - before)
      assert.deepEqual(page, expected)
    }
    times.sort((a, b) => a - b)
    result.p50Ms = +times[10].toFixed(2)
    result.p95Ms = +times[19].toFixed(2)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally { db.close() }
  console.log(JSON.stringify({ ...result, searchBytes: fs.statSync(path).size }))
}

console.log(process.version)
measure(256, 128, 8)
measure(4, 8192, 8)
measure(4, 8192, 1)
for (const [papers, blocks] of [[4, 8192], [256, 128]]) {
  for (const order of ['paper', 'score']) {
    for (const offset of [50, order === 'paper' ? 16382 : 30000]) measure(papers, blocks, 8, order, offset)
  }
}
