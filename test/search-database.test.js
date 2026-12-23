import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { rebuildIndex, syncIndex, readManifest, readPostings, queryIndex } from '../lib/search-index.js'
import { databaseRead } from '../lib/search-database.js'
import { indexDatabasePath } from '../lib/store-paths.js'
import { tempRoot } from './helpers.mjs'

const document = (number, text = 'temporal memory') => ({ documentId: number.toString(16).padStart(64, '0'), markdown: '<!-- b:p1-p1 -->\n' + text })

test('database indexes thousands of papers, uses a term index, and preserves legacy files', async t => {
  const root = tempRoot(t)
  await mkdir(join(root, 'index'), { recursive: true })
  const legacy = join(root, 'index', 'manifest.json')
  await writeFile(legacy, 'legacy cache is retained')
  const corpus = Array.from({ length: 2000 }, (_, index) => document(index + 1, 'temporal memory unique' + index))
  const manifest = await rebuildIndex({ root, documents: corpus })
  assert.equal(Object.keys(manifest.docs).length, 2000)
  const postings = await readPostings({ root, terms: ['temporal'] })
  assert.equal(postings.get('temporal').length / 3, 2000)
  const plan = await databaseRead(root, db => db.prepare('EXPLAIN QUERY PLAN SELECT * FROM postings WHERE term=?').all('temporal'))
  assert.ok(plan.some(row => /SEARCH.*PRIMARY KEY/.test(row.detail)))
  assert.equal(await readFile(legacy, 'utf8'), 'legacy cache is retained')
  assert.equal((await readFile(indexDatabasePath(root))).subarray(0, 15).toString(), 'SQLite format 3')
})

test('a failed alignment rolls back postings, documents and manifest together', async t => {
  const root = tempRoot(t)
  const before = await rebuildIndex({ root, documents: [document(1)] })
  const broken = { documentId: 'b'.repeat(64), get markdown() { throw new Error('interrupted source') } }
  await assert.rejects(syncIndex({ root, documents: [document(1, 'changedword'), broken] }), /interrupted source/)
  assert.deepEqual(await readManifest(root), before)
  const terms = await readPostings({ root, terms: ['temporal', 'changedword'] })
  assert.ok(terms.has('temporal'))
  assert.equal(terms.has('changedword'), false)
})

test('an interrupted writer process leaves the committed index intact', async t => {
  const root = tempRoot(t)
  const before = await rebuildIndex({ root, documents: [document(1)] })
  const script = "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE; DELETE FROM postings; DELETE FROM documents; DELETE FROM metadata;'); process.exit(9)"
  const child = spawn(process.execPath, ['-e', script, indexDatabasePath(root)], { stdio: 'ignore' })
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  assert.equal(code, 9)
  assert.deepEqual(await readManifest(root), before)
  assert.ok((await readPostings({ root, terms: ['temporal'] })).has('temporal'))
})

test('a corrupt database cannot produce a false empty search result', async t => {
  const root = tempRoot(t)
  const manifest = await rebuildIndex({ root, documents: [document(1)] })
  await writeFile(indexDatabasePath(root), 'not a SQLite database')
  assert.equal(await readManifest(root), null)
  assert.equal(await queryIndex({ root, manifest, documents: [document(1)], query: 'temporal', limit: 20, offset: 0 }), null)
})

test('rebuilding an invalid manifest removes stale terms and document rows', async t => {
  const root = tempRoot(t)
  await rebuildIndex({ root, documents: [document(1), document(2, 'obsolete')] })
  const { DatabaseSync } = await import('node:sqlite')
  const other = new DatabaseSync(indexDatabasePath(root))
  other.exec("UPDATE metadata SET value='{}' WHERE key='manifest'")
  other.close()
  await syncIndex({ root, documents: [document(1)] })
  assert.equal((await readPostings({ root, terms: ['obsolete'] })).size, 0)
  assert.equal(await databaseRead(root, db => db.prepare('SELECT COUNT(*) AS n FROM documents').get().n), 1)
})

test('rebuild retries if a competing writer restores the manifest during planning', async t => {
  // After hooks run in registration order. Close the SQLite handle before tempRoot removes the WAL files.
  let other
  t.after(() => other?.close())
  const root = tempRoot(t)
  const initial = await rebuildIndex({ root, documents: [document(1)] })
  const { DatabaseSync } = await import('node:sqlite')
  other = new DatabaseSync(indexDatabasePath(root))
  other.exec("DELETE FROM metadata WHERE key='manifest'")
  const source = document(1)
  let restored = false
  const competing = {
    documentId: source.documentId,
    get markdown() {
      if (!restored) {
        other.prepare("INSERT INTO metadata(key,value) VALUES ('manifest',?)").run(JSON.stringify(initial))
        restored = true
      }
      return source.markdown
    },
  }
  const manifest = await syncIndex({ root, documents: [competing] })
  assert.equal(restored, true)
  assert.equal(manifest.generation, initial.generation)
  assert.deepEqual(await readManifest(root), initial)
})
