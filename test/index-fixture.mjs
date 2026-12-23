import { DatabaseSync } from 'node:sqlite'
import { indexDatabasePath } from '../lib/store-paths.js'

/** Fault injection uses the real SQLite storage without production-only test hooks. */
export function indexSql(root, sql, ...values) {
  const db = new DatabaseSync(indexDatabasePath(root))
  try { return db.prepare(sql).all(...values) } finally { db.close() }
}

export function indexMetaText(root) {
  return indexSql(root, "SELECT value FROM metadata WHERE key='manifest'")[0]?.value
}

export function setIndexMetaText(root, text) {
  indexSql(root, "INSERT OR REPLACE INTO metadata(key,value) VALUES ('manifest',?)", text)
}

export function setIndexDocText(root, docNo, text) {
  indexSql(root, 'UPDATE documents SET value=? WHERE doc_no=?', text, docNo)
}

export function removeIndexDoc(root, docNo) {
  indexSql(root, 'DELETE FROM documents WHERE doc_no=?', docNo)
}
