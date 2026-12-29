// Paired runs on independent file-backed indexes. Optional baseline module must export the same search API.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import * as current from '../lib/next-search.js'

const versions = [current]
if (process.argv[2]) versions.unshift(await import(pathToFileURL(resolve(process.argv[2])).href))
const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const batch = fs.mkdtempSync(join(tmp, 'bench-scoped-'))
console.log(process.version, process.versions.sqlite)

function measure(papers, blocks) {
  const inputs = Array.from({ length: papers }, (_, n) => Array.from({ length: blocks }, (_, i) => ({
    blockId: `p${1 + Math.floor(i / 8)}-${i % 8 ? 'p' : 'h'}${1 + i % 8}`,
    text: 'memory '.repeat(1 + i % 8) + 'retrieval 记忆模型 ' + (n === papers - 1 && i === 0 ? 'singulartarget' : 'paper'),
  })))
  const readBlock = (id, i) => inputs[Number(id.slice(1))][i]
  const dbs = []
  const sizes = []
  try {
    for (const api of versions) {
      const path = join(batch, `${papers}-${blocks}-${dbs.length}.sqlite`)
      const db = new DatabaseSync(path)
      dbs.push(db)
      api.initSearch(db)
      const start = performance.now()
      db.exec('BEGIN')
      inputs.forEach((rows, n) => api.replaceSearch(db, 'p' + n, rows))
      db.exec('COMMIT')
      const indexMs = Math.round(performance.now() - start)
      const layoutBytes = db.prepare('SELECT sum(length(CAST(layout AS BLOB))) AS n FROM search_layout').get().n
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      sizes.push({ path, indexMs, layoutBytes })
      // Like openProjection.search, keep all statements of a query on one SQLite snapshot.
      db.exec('BEGIN')
    }
    function compare(query, documentIds, matched, offset = 0) {
      const options = { query, documentIds, activeOnly: !documentIds, limit: 5, offset, readBlock }
      const times = dbs.map(() => [])
      let expected
      for (let i = 0; i < 23; i++) {
        for (let j = 0; j < dbs.length; j++) {
          const n = (i + j) % dbs.length
          const start = performance.now()
          const page = versions[n].querySearch(dbs[n], options)
          if (i >= 2) times[n].push(performance.now() - start)
          assert.equal(page.matched, matched)
          expected ??= page
          assert.deepEqual(page, expected)
        }
      }
      console.log(JSON.stringify({ papers, blocks, query, scope: documentIds?.length ?? 'active', offset, matched,
        candidates: expected.candidates, ms: times.map(t => {
          t.sort((a, b) => a - b)
          return [t[10], t[19]].map(v => +v.toFixed(3))
        }) }))
    }
    const one = ['p' + (papers - 1)]
    compare('memory', one, blocks)
    compare('记忆', ['p0', ...one, 'p7', 'p12'], blocks * 4)
    compare('"memory retrieval"', one, blocks)
    compare('singulartarget', one, 1)
    compare('singulartarget', undefined, 1)
    compare('memory', undefined, blocks * papers)
    compare('memory retrieval', undefined, blocks * papers, 100)
  } finally { for (const db of dbs) db.close() }
  console.log(JSON.stringify({ papers, blocks, sizes: sizes.map(({ path, ...s }) => ({ ...s, bytes: fs.statSync(path).size })) }))
}

measure(512, 128)
measure(1024, 32)
measure(1024, 12)
