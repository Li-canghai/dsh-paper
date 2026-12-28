// In-memory FTS block bytes, not database file sizes. Timings are descriptive, not a speed gate.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { initSearch, querySearch, replaceSearch } from '../lib/next-search.js'

const size = 2048
const hex = i => createHash('sha256').update(String(i)).digest('hex')
const number = i => String(123456789 + i * 7919).padStart(12, '0')
const language = (i, start, radix) => Array.from({ length: 4 }, (_, j) =>
  String.fromCodePoint(start + Math.floor(i / radix ** j) % radix)).join('')

function measure(name, token, common) {
  const rows = Array.from({ length: size }, (_, i) => ({
    blockId: `p${i + 1}-p1`,
    text: common + ' ' + Array.from({ length: 10 }, (_, j) => token(i * 10 + j)).join(' '),
  }))
  for (const legacy of [true, false]) compareEncoding(name, rows, token(12345), common, legacy)
}

function compareEncoding(name, rows, rare, common, legacy) {
  const db = new DatabaseSync(':memory:')
  try {
    initSearch(db)
    // Select the previous encoding only on an empty fixture, never on populated postings.
    if (legacy) db.exec("UPDATE search_meta SET version='2:' || substr(version, 3)")
    const start = performance.now()
    db.exec('BEGIN')
    replaceSearch(db, 'sample', rows)
    db.exec('COMMIT')
    const indexMs = performance.now() - start
    const { bytes } = db.prepare('SELECT sum(length(block)) AS bytes FROM search_terms_data').get()
    const { version } = db.prepare('SELECT version FROM search_meta').get()
    function sample(query, matched) {
      const times = []
      let reads
      const readBlock = (_, n) => { reads++; return rows[n] }
      for (let i = 0; i < 33; i++) {
        reads = 0
        const begin = performance.now()
        const result = querySearch(db, { query, limit: 5, readBlock })
        if (i >= 2) times.push(performance.now() - begin)
        assert.equal(result.matched, matched)
        assert.equal(result.candidates, Math.min(matched, 5))
        assert.equal(reads, Math.min(matched, 5))
      }
      times.sort((a, b) => a - b)
      return { reads, p50Ms: +times[15].toFixed(3), p95Ms: +times[29].toFixed(3) }
    }
    console.log(JSON.stringify({ name, version, ftsBytes: bytes, indexMs: +indexMs.toFixed(2),
      rare: sample(rare, 1), common: sample(common, size) }))
  } finally { db.close() }
}

console.log(process.version)
measure('ascii', i => 'term' + language(i, 97, 26) + 'x', 'retrieval')
measure('cjk', i => language(i, 0x4e00, 150).slice(0, 2), '检索')
measure('decimal', number, 'identifier')
measure('hex', hex, 'identifier')
