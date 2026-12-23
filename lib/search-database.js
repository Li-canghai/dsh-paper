import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { indexDatabasePath } from './store-paths.js'

const active = new AsyncLocalStorage()
const DATABASE_VERSION = 1

/** Connections belong to one operation and close on every success, failure and HMR generation. */
export async function withIndexDatabase(root, operation, write = false) {
  const path = resolve(indexDatabasePath(root))
  const current = active.getStore()
  if (current?.path === path) {
    if (write && !current.write) throw new Error('Cannot write through a read-only search transaction')
    return operation(current.db, current.prepare)
  }
  // Optional at startup: a host without node:sqlite still registers all paper tools and scans.
  const { DatabaseSync } = await import('node:sqlite')
  if (write) await mkdir(dirname(path), { recursive: true })
  const db = new DatabaseSync(path, { readOnly: !write })
  const statements = new Map()
  const prepare = sql => {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql))
    return statements.get(sql)
  }
  let transaction = false
  try {
    db.exec('PRAGMA busy_timeout=1000')
    const version = db.prepare('PRAGMA user_version').get().user_version
    if (version !== 0 && version !== DATABASE_VERSION) throw new Error('Unsupported paper search database version')
    if (write) {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
      db.exec(`CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS documents (doc_no INTEGER PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS postings (
          term TEXT NOT NULL, doc_no INTEGER NOT NULL, block_index INTEGER NOT NULL CHECK(block_index >= 0),
          tf INTEGER NOT NULL CHECK(tf > 0), PRIMARY KEY(term, doc_no, block_index)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS postings_by_document ON postings(doc_no);
        PRAGMA user_version=1;`)
    }
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    transaction = true
    const value = await active.run({ path, db, prepare, write }, () => operation(db, prepare))
    db.exec('COMMIT')
    transaction = false
    return value
  } catch (error) {
    if (transaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.close()
  }
}

export function databaseRead(root, operation) {
  return withIndexDatabase(root, operation, false)
}

export function databaseWrite(root, operation) {
  return withIndexDatabase(root, operation, true)
}
