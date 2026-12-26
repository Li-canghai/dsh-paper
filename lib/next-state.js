import { CATALOG_TABLES, storeCatalogRow } from './library-catalog.js'
import { normalizeItem, normalizeLibrary } from './library.js'
import { applyItemAction } from './item-ops.js'

// All clocks, identifiers and object digests are part of the durable event. Replay never reads files.
function init(db) {
  db.exec(`${CATALOG_TABLES}
    DROP INDEX papers_added;
    CREATE INDEX next_page ON papers(trashed,pinned DESC,added DESC,document_id);
    CREATE TABLE library_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT, version INTEGER NOT NULL);
    INSERT INTO library_state VALUES (1,NULL,0);
    CREATE TABLE sources (id TEXT PRIMARY KEY, pack TEXT NOT NULL, count INTEGER NOT NULL,
      version INTEGER NOT NULL, indexed_at INTEGER NOT NULL, change_id TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX sources_changed ON sources(indexed_at);
    CREATE INDEX sources_unmarked ON sources(id) WHERE count=0;
    CREATE TABLE annotations (id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id,kind)) WITHOUT ROWID;
    CREATE TABLE translation_edits (id TEXT NOT NULL, block TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id,block)) WITHOUT ROWID;`)
}

export function libraryOf(db) {
  const { body, version } = db.prepare('SELECT body,version FROM library_state').get()
  return { ...(body ? JSON.parse(body) : normalizeLibrary(null)), version }
}

export function rowOf(db, id) {
  const row = db.prepare('SELECT value FROM papers WHERE document_id=?').get(id)
  if (!row) throw new Error('Unknown paper')
  return JSON.parse(row.value)
}

export function refOf(db, id) {
  const row = db.prepare('SELECT * FROM sources WHERE id=?').get(id)
  if (!row) throw new Error('Unknown document source')
  return row
}

function expect(actual, expected) {
  if (actual !== expected) throw new Error('Storage version conflict; reload before writing')
}

function annotations(db, id, changes) {
  for (const kind of ['marks', 'threads']) {
    if (changes[kind] === undefined) continue
    if (!Array.isArray(changes[kind])) throw new TypeError('Invalid annotation list')
    db.prepare('INSERT OR REPLACE INTO annotations VALUES (?,?,?)').run(id, kind, JSON.stringify(changes[kind]))
  }
}

// Older snapshots may not contain this table. Only a v5 task event creates it,
// including during replay; opening an old library never changes its schema.
function startParse(db, e) {
  db.exec(`CREATE TABLE IF NOT EXISTS parse_tasks (
    task TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, document TEXT NOT NULL,
    name TEXT NOT NULL, source TEXT NOT NULL, expected INTEGER, status TEXT NOT NULL, version INTEGER
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS parse_active ON parse_tasks(document) WHERE status IN ('queued','running')`)
  const current = db.prepare('SELECT version FROM sources WHERE id=?').get(e.id)
  expect(current?.version, e.expected)
  db.prepare(`INSERT INTO parse_tasks VALUES(?,?,?,?,?,?,?,'queued',NULL)`)
    .run(e.task, e.owner, e.pid, e.id, e.name, e.source, e.expected ?? null)
}

function moveParse(db, task, status, seq, id, expected) {
  const row = db.prepare('SELECT document,status,expected FROM parse_tasks WHERE task=?').get(task)
  if (!row || !['queued','running'].includes(row.status)) throw new Error('Inactive parse task')
  if (status === 'ready') {
    expect(row.status, 'running')
    expect(row.document, id)
    expect(row.expected, expected ?? null)
  } else if (status === 'running') expect(row.status, 'queued')
  else if (!['failed','cancelled','interrupted'].includes(status)) throw new Error('Invalid parse status')
  db.prepare('UPDATE parse_tasks SET status=?,version=? WHERE task=?').run(status, seq, task)
}

function apply(db, e, seq) {
  if (e.format !== 1) throw new Error('Unsupported storage event')
  if (e.type === 'parse-start') return startParse(db, e)
  if (e.type === 'parse-progress') {
    if (e.status === 'ready') throw new Error('Ready requires a parse commit')
    return moveParse(db, e.task, e.status, seq)
  }
  if (e.type === 'add') {
    if (e.task) moveParse(db, e.task, 'ready', seq, e.docs[0].ref.id)
    for (const { ref, row, marks, threads } of e.docs) {
      db.prepare('INSERT INTO sources VALUES (?,?,?,?,?,?)').run(ref.id, ref.pack, ref.count, seq, seq, e.changeId)
      storeCatalogRow(db, row, '', '')
      annotations(db, ref.id, { marks, threads })
    }
  } else if (e.type === 'library') {
    expect(libraryOf(db).version, e.expected)
    const library = normalizeLibrary(e.library)
    db.prepare('UPDATE library_state SET body=?,version=?').run(JSON.stringify(library), seq)
    db.exec('DELETE FROM collection_members')
    const insert = db.prepare('INSERT OR IGNORE INTO collection_members VALUES (?,?)')
    for (const row of library.collections) for (const id of row.documentIds) insert.run(row.id, id)
  } else if (e.type === 'item') {
    for (const id of e.ids) {
      const row = rowOf(db, id)
      row.item = normalizeItem(applyItemAction(row.item, e.request, e.now))
      storeCatalogRow(db, row, '', '')
      db.prepare('UPDATE sources SET version=? WHERE id=?').run(seq, id)
    }
  } else {
    const { id } = e
    expect(refOf(db, id).version, e.expected)
    if (e.type === 'edit') {
      annotations(db, id, e.changes)
      const upsert = db.prepare('INSERT OR REPLACE INTO translation_edits VALUES (?,?,?)')
      for (const block of e.changes.translations ?? []) {
        if (typeof block?.id !== 'string' || !block.id) throw new Error('Missing translation block id')
        if (block.status === 'failed') {
          const previous = db.prepare('SELECT value FROM translation_edits WHERE id=? AND block=?').get(id, block.id)
          if (previous && JSON.parse(previous.value).zh) continue
        }
        upsert.run(id, block.id, JSON.stringify(block))
      }
      db.prepare('UPDATE sources SET version=? WHERE id=?').run(seq, id)
    } else if (e.type === 'reparse') {
      if (e.task) moveParse(db, e.task, 'ready', seq, id, e.expected)
      // The immutable baseline changes. Keep annotation and translation edits in place.
      storeCatalogRow(db, { ...rowOf(db, id), readable: true }, '', '')
      db.prepare('UPDATE sources SET pack=?,count=?,version=?,indexed_at=?,change_id=? WHERE id=?')
        .run(e.pack, e.count, seq, seq, e.changeId, id)
    } else if (e.type === 'rename') {
      storeCatalogRow(db, { ...rowOf(db, id), pdfName: e.pdfName }, '', '')
      db.prepare('UPDATE sources SET version=?,indexed_at=?,change_id=? WHERE id=?').run(seq, seq, e.changeId, id)
    } else throw new Error('Unknown storage event')
  }
}

export const schema = { init, apply }

export function transaction(db, fn, write = false) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
