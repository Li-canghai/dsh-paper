// Isolate the receipt lookup: in-memory SQLite, no provider, journal write or pruning.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { sessionOf, sessionOwnerVersions, transaction } from '../lib/next-state.js'

const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE session_state (owner TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE session_links (owner TEXT NOT NULL, field TEXT NOT NULL, document TEXT NOT NULL, UNIQUE(owner,field,document));
  CREATE INDEX session_order ON session_links(owner,field)`)
const filled = Array.from({ length: 20 }, (_, i) => 'owner-' + i)
const missing = Array.from({ length: filled.length }, (_, i) => 'missing-' + i)
const fields = ['documentIds','desired','delivered','deliveredUnavailable'], perField = 2500, rounds = 17
const state = db.prepare('INSERT INTO session_state VALUES (?,?)'), link = db.prepare('INSERT INTO session_links VALUES (?,?,?)')
transaction(db, () => {
  for (const [index, owner] of filled.entries()) {
    state.run(owner, index + 1)
    for (const field of fields) for (let i = 0; i < perField; i++) link.run(owner, field, 'document-' + i)
  }
}, true)
const variants = {
  full: owners => owners.flatMap(owner => {
    const { value, version } = transaction(db, () => sessionOf(db, owner))
    return version || value.documentIds.length ? [{ owner, version }] : []
  }),
  indexed: owners => transaction(db, () => sessionOwnerVersions(db, owners)),
}
const raw = []
for (const [scenario, owners] of [['hits', filled], ['misses', missing]]) {
  const expected = scenario === 'hits' ? owners.map((owner, i) => ({ owner, version: i + 1 })) : []
  for (let i = 0; i < rounds + 2; i++) {
    for (const name of (i % 2 === 0 ? ['full','indexed'] : ['indexed','full'])) {
      const t = performance.now(), result = variants[name](owners), ms = performance.now() - t
      assert.deepEqual(result, expected)
      if (i >= 2) raw.push({ scenario, round: i - 1, name, ms })
    }
  }
}
db.close()
console.log(JSON.stringify({ node: process.versions.node, sqlite: process.versions.sqlite, platform: process.platform,
  arch: process.arch, owners: filled.length, fields: fields.length, linksPerField: perField, rounds,
  raw }, null, 2))
