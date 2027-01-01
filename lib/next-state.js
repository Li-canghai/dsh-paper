import { compactJson, parseJson } from './next-codec.js'
import { ordered, ensureOrdered, applyNotes, applyMembers } from './next-delta.js'
import { PRIMARY_CATALOG_TABLES, catalogWriter, storeCatalogRow } from './library-catalog.js'
import { canPurge, normalizeItem, normalizeLibrary } from './library.js'
import { applyItemAction } from './item-ops.js'
import { recordBatch, forgetBatchMembers } from './next-batches.js'
import { applyExport } from './next-export-queue.js'
import { importHistory, forgetHistory } from './next-history.js'
import { applyTranslation, forgetTranslations } from './next-translation-tasks.js'

// All clocks, identifiers and object digests are part of the durable event. Replay never reads files.
function init(db) {
  db.exec(`${PRIMARY_CATALOG_TABLES}
    DROP INDEX papers_added;
    CREATE INDEX next_page ON papers(trashed,pinned DESC,added DESC,document_id);
    -- Cover the starred count without a second index or a lookup per visible paper.
    DROP INDEX papers_status;
    CREATE INDEX papers_status ON papers(trashed,status,starred);
    CREATE TABLE library_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), body TEXT, version INTEGER NOT NULL);
    INSERT INTO library_state VALUES (1,NULL,0);
    CREATE TABLE sources (id TEXT PRIMARY KEY, pack TEXT NOT NULL, count INTEGER NOT NULL,
      version INTEGER NOT NULL, indexed_at INTEGER NOT NULL, change_id TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX sources_changed ON sources(indexed_at);
    CREATE INDEX sources_unmarked ON sources(id) WHERE count=0 AND pack<>'';
    CREATE TABLE annotations (id TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id,kind)) WITHOUT ROWID;
    CREATE TABLE translation_edits (id TEXT NOT NULL, block TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id,block)) WITHOUT ROWID;`)
}

export function libraryOf(db, includeMembers = true) {
  const { body, version } = db.prepare('SELECT body,version FROM library_state').get()
  const library = body ? JSON.parse(body) : normalizeLibrary(null)
  if (includeMembers && body && ordered(db)) {
    const members = db.prepare('SELECT document_id FROM collection_members WHERE collection_id=? ORDER BY slot')
    for (const row of library.collections) row.documentIds = members.all(row.id).map(r => r.document_id)
  }
  return { ...library, version }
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

function writeBlocks(db, id, blocks, seq) {
  const upsert = db.prepare('INSERT OR REPLACE INTO translation_edits VALUES (?,?,?)')
  const compact = blocks.length && ordered(db)
  for (const block of blocks) {
    if (typeof block?.id !== 'string' || !block.id) throw new Error('Missing translation block id')
    if (block.status === 'failed') {
      const previous = db.prepare('SELECT value FROM translation_edits WHERE id=? AND block=?').get(id, block.id)
      if (previous && parseJson(previous.value).zh) continue
    }
    const json = JSON.stringify(block)
    upsert.run(id, block.id, compact ? compactJson(json) : json)
  }
  db.prepare('UPDATE sources SET version=? WHERE id=?').run(seq, id)
}

// A format-2 event has already installed the two projection clocks. Initialize both
// in the insert, including during replay; old events still target the original columns.
function sourceWriter(db, event, seq) {
  const { changeId } = event
  if (event.format === 2) {
    const insert = db.prepare(`INSERT INTO sources(id,pack,count,version,indexed_at,change_id,text_at,index_stamp)
      VALUES (?,?,?,?,?,?,?,?)`)
    return (id, pack, count) => insert.run(id, pack, count, seq, seq, changeId, seq, changeId)
  }
  const insert = db.prepare('INSERT INTO sources(id,pack,count,version,indexed_at,change_id) VALUES (?,?,?,?,?,?)')
  return (id, pack, count) => insert.run(id, pack, count, seq, seq, changeId)
}

// Imports supply empty arrays even without sidecars. Only the ordered layout
// represents an empty list by the absence of rows. Invalid values must still fail.
const emptyNotes = rows => rows === undefined || (Array.isArray(rows) && rows.length === 0)

function annotations(db, id, changes) {
  if (ordered(db)) return applyNotes(db, id, changes)
  for (const kind of ['marks', 'threads']) {
    if (changes[kind] === undefined) continue
    if (!Array.isArray(changes[kind])) throw new TypeError('Invalid annotation list')
    db.prepare('INSERT OR REPLACE INTO annotations VALUES (?,?,?)').run(id, kind, JSON.stringify(changes[kind]))
  }
}

// Older snapshots may not contain this table. Only a v5 task event creates it,
// including during replay; opening an old library never changes its schema.
function ensureTasks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS parse_tasks (
    task TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL, document TEXT NOT NULL,
    name TEXT NOT NULL, source TEXT NOT NULL, expected INTEGER, status TEXT NOT NULL, version INTEGER
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX IF NOT EXISTS parse_active ON parse_tasks(document) WHERE status IN ('queued','running')`)
}

function startParse(db, e) {
  if (e.expected !== undefined && exists(db, 'translation_runs') && db.prepare(`SELECT 1 FROM translation_runs
    WHERE head=1 AND document=? AND status IN ('queued','running')`).get(e.id)) {
    throw new Error('Storage version conflict; translation active')
  }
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

function applyLibrary(db, e, seq) {
  expect(libraryOf(db, false).version, e.expected)
  const library = normalizeLibrary(e.library)
  db.prepare('UPDATE library_state SET body=?,version=?').run(JSON.stringify(library), seq)
  if (e.members) return applyMembers(db, e.members)
  db.exec('DELETE FROM collection_members')
  const insert = db.prepare('INSERT OR IGNORE INTO collection_members VALUES (?,?)')
  for (const row of library.collections) for (const id of row.documentIds) insert.run(row.id, id)
}

// v6: apply a collection edit and its affected item rows as one replayable decision.
function catalog(db, event, seq) {
  if (event.library !== undefined) {
    applyLibrary(db, { members: event.members, library: event.library, expected: event.expectedLibrary }, seq)
  }
  catalogChanges(db, event, seq)
}

// Both UI catalog changes (with CAS) and tool actions (under the writer lock) use
// the same before/after comparison. Aggregate clocks per event, not per paper.
function catalogChanges(db, event, seq) {
  const action = event.type === 'item'
  const targets = action ? event.ids : event.rows
  if (!targets.length) return
  const read = db.prepare('SELECT value FROM papers WHERE document_id=?')
  const version = !action && db.prepare('SELECT version FROM sources WHERE id=?')
  const save = catalogWriter(db)
  let bump, reindex, views = false, tags = false, metadata = false, dates = false, visibilityChanged = false
  for (const target of targets) {
    const id = action ? target : target.id
    if (!action) {
      const current = version.get(id)
      if (!current) throw new Error('Unknown document source')
      expect(current.version, target.expected)
    }
    const stored = read.get(id)
    if (!stored) throw new Error('Unknown paper')
    const row = JSON.parse(stored.value)
    const before = row.item
    const { title, year, authors } = row
    if (action) row.item = normalizeItem(applyItemAction(before, event.request, event.now))
    else patchCatalogRow(row, target.changes)
    const after = row.item
    const visibility = !!before.trashed !== !!after.trashed
    const changedTags = before.tags !== after.tags && (!Array.isArray(before.tags) || !Array.isArray(after.tags)
      || before.tags.length !== after.tags.length || before.tags.some((tag, i) => tag !== after.tags[i]))
    save(row, '', '', changedTags)
    if (visibility && event.stamp) {
      reindex ??= db.prepare('UPDATE sources SET version=?,indexed_at=?,index_stamp=? WHERE id=?')
      reindex.run(seq, seq, event.stamp, row.id)
    } else {
      bump ??= db.prepare('UPDATE sources SET version=? WHERE id=?')
      bump.run(seq, row.id)
    }
    visibilityChanged ||= visibility
    views ||= before.status !== after.status || before.starred !== after.starred
    tags ||= changedTags
    // Catalog patches replace fields, never mutate author lists or change pdfName.
    metadata ||= title !== row.title || year !== row.year || authors !== row.authors
    dates ||= before.added !== after.added || before.lastOpened !== after.lastOpened
  }
  if (event.format !== 2) return
  if (visibilityChanged) invalidateAllFacets(db, seq)
  else {
    if (views) db.prepare('UPDATE facet_revision SET views=?').run(seq)
    if (tags) db.prepare('UPDATE facet_revision SET tags=?').run(seq)
    if (metadata) db.prepare('UPDATE facet_revision SET metadata=?').run(seq)
    if (dates) db.prepare('UPDATE facet_revision SET dates=?').run(seq)
  }
}

function patchCatalogRow(row, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (['id','documentId','pdfName','pdfPath','markdownPath','outlinePath','contentPath','manifestPath',
      'pdfDigest','editablePdf','artifact','kind','available','readable','version','__proto__','constructor','prototype'].includes(key)) {
      throw new Error('Reserved catalog field')
    }
    if (key === 'item') row.item = normalizeItem(value)
    else if (value === null) delete row[key]
    else row[key] = value
  }
}

// Earlier v6 snapshots only have selections. Upgrade each owner on its first new event,
// without rewriting older snapshots or changing how legacy selection events replay.
function exists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
}

export function preferenceOf(db, name) {
  const row = exists(db, 'preferences') && db.prepare('SELECT body,version FROM preferences WHERE name=?').get(name)
  return row ? { value: JSON.parse(row.body), version: row.version } : { value: undefined, version: 0 }
}

const sessionFields = ['documentIds', 'desired', 'delivered', 'deliveredUnavailable']

export function sessionOwners(db) {
  const queries = []
  if (exists(db, 'session_state')) queries.push('SELECT owner, version FROM session_state')
  if (exists(db, 'selections')) queries.push('SELECT DISTINCT owner, 0 AS version FROM selections')
  return queries.length ? db.prepare(queries.join(' UNION ALL ')).all() : []
}

// Deletion receipts need only the owner and its selection version, never the links.
// Earlier selection events do not have a version row and retain version zero.
export function sessionOwnerVersions(db, owners) {
  if (!owners.length) return []
  const current = exists(db, 'session_state') && db.prepare('SELECT version FROM session_state WHERE owner=?')
  const legacy = exists(db, 'selections') && db.prepare('SELECT 1 FROM selections WHERE owner=? LIMIT 1')
  const versions = []
  for (const owner of new Set(owners)) {
    const row = current && current.get(owner)
    if (row) versions.push({ owner, version: row.version })
    else if (legacy && legacy.get(owner)) versions.push({ owner, version: 0 })
  }
  return versions
}

// The current link table supersedes the legacy desired-only table per session.
export function readSessionDocuments(db, owner, visit) {
  return transaction(db, () => {
    if (exists(db, 'session_state') && db.prepare('SELECT 1 FROM session_state WHERE owner=?').get(owner)) {
      return visit("SELECT document FROM session_links WHERE owner=? AND field='documentIds'", [owner])
    }
    if (exists(db, 'selections')) return visit('SELECT document FROM selections WHERE owner=?', [owner])
    return visit('SELECT NULL AS document WHERE 0', [])
  })
}

export function isSelected(db, owner, id) {
  return transaction(db, () => {
    if (exists(db, 'session_state') && db.prepare('SELECT 1 FROM session_state WHERE owner=?').get(owner)) {
      return !!db.prepare("SELECT 1 FROM session_links WHERE owner=? AND field='desired' AND document=?").get(owner, id)
    }
    return exists(db, 'selections') && !!db.prepare('SELECT 1 FROM selections WHERE owner=? AND document=?').get(owner, id)
  })
}

export function sessionOf(db, owner, desiredOnly = false) {
  const row = exists(db, 'session_state') && db.prepare('SELECT version FROM session_state WHERE owner=?').get(owner)
  const value = { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] }
  if (row) {
    const fields = desiredOnly ? ['desired'] : sessionFields
    const rows = db.prepare('SELECT document FROM session_links WHERE owner=? AND field=? ORDER BY rowid')
    for (const field of fields) value[field] = rows.all(owner, field).map(r => r.document)
  } else if (exists(db, 'selections')) {
    value.desired = db.prepare('SELECT document FROM selections WHERE owner=? ORDER BY rowid').all(owner).map(r => r.document)
    value.documentIds = [...value.desired]
  }
  return { value, version: row?.version ?? 0 }
}

// A target can disappear while the provider runs. Never recreate it or discard paid results.
function classify(db, collectionId, ids, seq, required = false) {
  if (!collectionId) return
  const { version, ...library } = libraryOf(db, false)
  const collection = library.collections.find(row => row.id === collectionId)
  if (!collection) {
    if (required) throw new Error('Storage version conflict; collection removed')
    return
  }
  if (ordered(db)) {
    const latest = db.prepare('SELECT max(slot) AS slot FROM collection_members WHERE collection_id=?').get(collectionId)
    let slot = latest.slot ?? 0
    const insert = db.prepare('INSERT OR IGNORE INTO collection_members VALUES (?,?,?)')
    let changed = false
    for (const id of ids) if (insert.run(collectionId, id, slot += 1024).changes) changed = true
    if (changed) db.prepare('UPDATE library_state SET version=?').run(seq)
    return
  }
  const add = db.prepare('INSERT OR IGNORE INTO collection_members VALUES (?,?)')
  let changed = false
  for (const id of ids) if (add.run(collectionId, id).changes) {
    collection.documentIds.push(id)
    changed = true
  }
  if (changed) db.prepare('UPDATE library_state SET body=?,version=?').run(JSON.stringify(library), seq)
}

function changeSession(db, e, seq) {
  // Append links in order, not a growing JSON array rewritten for every completed parse.
  db.exec(`CREATE TABLE IF NOT EXISTS session_state (owner TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS session_links (owner TEXT NOT NULL, field TEXT NOT NULL, document TEXT NOT NULL,
      UNIQUE(owner,field,document));
    CREATE INDEX IF NOT EXISTS session_order ON session_links(owner,field)`)
  const { owner } = e
  const row = db.prepare('SELECT version FROM session_state WHERE owner=?').get(owner)
  if (e.expected !== undefined) expect(row?.version ?? 0, e.expected)
  const add = db.prepare('INSERT OR IGNORE INTO session_links VALUES (?,?,?)')
  if (!row && exists(db, 'selections')) {
    for (const { document } of db.prepare('SELECT document FROM selections WHERE owner=? ORDER BY rowid').all(owner)) {
      add.run(owner, 'documentIds', document)
      add.run(owner, 'desired', document)
    }
    db.prepare('DELETE FROM selections WHERE owner=?').run(owner)
  }
  if (e.action === 'prune') {
    db.prepare('DELETE FROM session_links WHERE owner=?').run(owner)
    db.prepare('DELETE FROM session_state WHERE owner=?').run(owner)
    return
  }
  if (e.action === 'import') {
    for (const id of e.value.documentIds) refOf(db, id)
    for (const field of sessionFields) for (const id of e.value[field]) add.run(owner, field, id)
  } else if (e.action === 'delivery') {
    for (const field of ['delivered', 'deliveredUnavailable']) {
      db.prepare('DELETE FROM session_links WHERE owner=? AND field=?').run(owner, field)
      for (const id of e[field]) add.run(owner, field, id)
    }
  } else if (e.action === 'detach') {
    const remove = db.prepare('DELETE FROM session_links WHERE owner=? AND field=? AND document=?')
    for (const field of sessionFields) for (const id of e.ids) remove.run(owner, field, id)
  } else if (e.action === 'select' || e.action === 'attach') {
    const remove = db.prepare("DELETE FROM session_links WHERE owner=? AND field='desired' AND document=?")
    for (const { id, expected } of e.refs) {
      if (e.action === 'attach' || e.selected) {
        const current = refOf(db, id)
        if (e.action === 'select') expect(current.version, expected)
        add.run(owner, 'documentIds', id)
        if (e.selected) add.run(owner, 'desired', id)
      } else remove.run(owner, id)
    }
  } else throw new Error('Unknown session action')
  if (e.action === 'attach' && e.collectionId) classify(db, e.collectionId, e.refs.map(ref => ref.id), seq, true)
  db.prepare('INSERT OR REPLACE INTO session_state VALUES (?,?)').run(owner, seq)
}

// Original desired-only event, retained for deterministic recovery.
function selectPapers(db, e) {
  db.exec(`CREATE TABLE IF NOT EXISTS selections (owner TEXT NOT NULL, document TEXT NOT NULL,
    PRIMARY KEY(owner,document))`)
  const update = db.prepare(e.selected ? 'INSERT OR IGNORE INTO selections VALUES (?,?)'
    : 'DELETE FROM selections WHERE owner=? AND document=?')
  for (const { id, expected } of e.refs) {
    if (e.selected) expect(refOf(db, id).version, expected)
    update.run(e.owner, id)
  }
}

// Removal advances the content watermark even if it removes the last paper.
// Keep one fence per identity: older sidecars must stay hidden even after re-import.
export function hasPurges(db) { return exists(db, 'purged') }

function purge(db, e, seq) {
  const tasks = exists(db, 'parse_tasks')
  if (tasks) db.exec('CREATE INDEX IF NOT EXISTS parse_by_document ON parse_tasks(document)')
  const translating = exists(db, 'translation_runs') && db.prepare("SELECT 1 FROM translation_runs WHERE document=? AND head=1 AND status IN ('queued','running')")
  const active = tasks && db.prepare("SELECT 1 FROM parse_tasks WHERE document=? AND status IN ('queued','running')")
  const lookup = db.prepare(`SELECT trashed,version,json_extract(value,'$.item') AS item
    FROM papers JOIN sources ON id=document_id WHERE id=?`)
  const removed = new Set(), failures = []
  let failed = 0
  for (const { id, expected } of e.refs) {
    const row = lookup.get(id)
    let error
    if (!row) error = '论文不存在'
    else if (row.version !== expected) error = '数据已变更，请刷新后再试。'
    else {
      const allowed = canPurge(row.trashed ? JSON.parse(row.item) : null)
      if (!allowed.ok) error = allowed.reason
      else if (translating && translating.get(id)) error = '论文正在翻译，请先结束任务'
      else if (active && active.get(id)) error = '论文正在解析，请先结束任务'
    }
    if (!error) removed.add(id)
    else if (e.single) throw Object.assign(new Error(error), { status: row ? 409 : 404 })
    else {
      failed++
      if (failures.length < 10) failures.push({ documentId: id, error })
    }
  }
  if (!removed.size) return { purged: 0, files: 0, failures, failed }
  db.exec(`CREATE TABLE IF NOT EXISTS purged (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, stamp TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS purged_changed ON purged(seq)`)
  const fence = db.prepare('INSERT OR REPLACE INTO purged VALUES (?,?,?)')
  const deletes = ['papers','tags','collection_members'].map(table => `DELETE FROM ${table} WHERE document_id=?`)
  for (const table of ['annotations','translation_edits','sources']) deletes.push(`DELETE FROM ${table} WHERE id=?`)
  if (ordered(db)) deletes.push('DELETE FROM note_rows WHERE id=?')
  const dropExport = exists(db, 'preferences') && db.prepare('DELETE FROM preferences WHERE name IN (?,?)')
  if (exists(db, 'session_links')) {
    db.exec('CREATE INDEX IF NOT EXISTS links_by_document ON session_links(document,owner)')
    deletes.push(`UPDATE session_state SET version=${seq} WHERE owner IN (SELECT owner FROM session_links WHERE document=?)`,
      'DELETE FROM session_links WHERE document=?')
  }
  if (exists(db, 'selections')) {
    db.exec('CREATE INDEX IF NOT EXISTS selected_by_document ON selections(document)')
    deletes.push('DELETE FROM selections WHERE document=?')
  }
  const statements = deletes.map(sql => db.prepare(sql))
  const forget = tasks && db.prepare('DELETE FROM parse_tasks WHERE document=?')
  const forgetMembers = forgetBatchMembers(db)
  let jobs = 0
  for (const id of removed) {
    fence.run(id, seq, e.changeId)
    for (const statement of statements) statement.run(id)
    if (dropExport) dropExport.run('file:' + id + '.html', 'file:' + id + '.notes.md')
    if (forget) jobs += forget.run(id).changes
    if (exists(db, 'retired_objects')) db.prepare('DELETE FROM retired_objects WHERE document=?').run(id)
    forgetHistory(db, id)
    forgetTranslations(db, id)
    forgetMembers?.(id)
  }
  // Invalidate stale collection writes, including an in-flight add to an unrelated collection.
  if (ordered(db)) db.prepare('UPDATE library_state SET version=?').run(seq)
  else {
    const { version, ...library } = libraryOf(db)
    for (const row of library.collections) row.documentIds = row.documentIds.filter(id => !removed.has(id))
    db.prepare('UPDATE library_state SET body=?,version=?').run(JSON.stringify(library), seq)
  }
  return e.single ? { documentId: e.refs[0].id, purged: true, files: 0, jobs }
    : { purged: removed.size, files: 0, failures, failed }
}

// No object or sidecar is renamed. Only names owned by the catalog and its job projection change.
function namedRow(db, row, naming) {
  if (!naming) return row
  if (exists(db, 'parse_tasks')) {
    db.exec('CREATE INDEX IF NOT EXISTS parse_by_document ON parse_tasks(document)')
    db.prepare('UPDATE parse_tasks SET name=? WHERE document=? AND name<>?').run(naming.pdfName, row.id, naming.pdfName)
  }
  const next = { ...row, ...naming }
  if (!naming.displayTitle) delete next.displayTitle
  return next
}

// Progress events must not invalidate virtual scrolling, batch selections or facet caches.
// A pre-batch v6 database continues using its cursor until its first batch admission.
export function catalogRevision(db) {
  return exists(db, 'catalog_revision') ? db.prepare('SELECT seq FROM catalog_revision').get().seq
    : db.prepare('SELECT seq FROM journal_cursor_v1 WHERE id=1').get().seq
}

// A v7 writer predating the search clocks can still update the same primary.
// Detect gaps before advancing coverage, even if no reader saw the intervening edit.
function advanceFacets(db, event, seq, previous) {
  const { covered } = db.prepare('SELECT * FROM facet_revision').get()
  if (covered === undefined) {
    db.exec(`ALTER TABLE facet_revision ADD COLUMN metadata INTEGER;
      ALTER TABLE facet_revision ADD COLUMN dates INTEGER;
      ALTER TABLE facet_revision ADD COLUMN covered INTEGER`)
  }
  if (covered !== previous || ['add', 'bibliography', 'purge'].includes(event.type)) invalidateAllFacets(db, seq)
  else db.prepare('UPDATE facet_revision SET covered=?').run(seq)
}

function invalidateAllFacets(db, seq) {
  db.prepare('UPDATE facet_revision SET views=?,tags=?,members=?,metadata=?,dates=?,covered=?').run(seq, seq, seq, seq, seq, seq)
}

function apply(db, e, seq) {
  if (e.format === 2) ensureOrdered(db)
  else if (e.format !== 1) throw new Error('Unsupported storage event')
  if (['parse-batch','standalone','translation','reading-position','pdf-working'].includes(e.type) && !exists(db, 'catalog_revision')) {
    db.exec('CREATE TABLE catalog_revision(seq INTEGER NOT NULL)')
    db.prepare('INSERT INTO catalog_revision VALUES (?)').run(seq - 1)
  }
  if (e.type === 'history') return importHistory(db, e.entries, seq)
  if (e.type === 'translation') return applyTranslation(db, e, seq, writeBlocks)
  if (e.type === 'standalone') return applyExport(db, e, seq)
  if (!['reading-position','pdf-working','parse-progress','parse-dismiss','parse-start','parse-batch'].includes(e.type) || e.collectionId) {
    const separate = exists(db, 'catalog_revision')
    if (e.format === 2) advanceFacets(db, e, seq, separate ? db.prepare('SELECT seq FROM catalog_revision').get().seq : seq - 1)
    if (separate) db.prepare('UPDATE catalog_revision SET seq=?').run(seq)
  }
  if (e.type === 'parse-dismiss') {
    const removed = db.prepare(`DELETE FROM parse_heads WHERE task=? AND EXISTS (SELECT 1 FROM parse_tasks t
      WHERE t.task=parse_heads.task AND t.owner=? AND t.status IN ('failed','interrupted'))`).run(e.task, e.owner)
    if (!removed.changes) throw new Error('Storage version conflict; stale parse task')
    return
  }
  if (e.type === 'pdf-working') {
    expect(refOf(db, e.id).version, e.expected)
    const row = rowOf(db, e.id)
    if (row.item.trashed || row.kind === 'bibliography') throw new Error('Unavailable working PDF')
    db.prepare('UPDATE papers SET value=? WHERE document_id=?').run(JSON.stringify({ ...row, editablePdf: true }), e.id)
    return
  }
  if (e.type === 'reading-position') {
    expect(refOf(db, e.id).version, e.expected)
    const row = rowOf(db, e.id)
    row.item = normalizeItem(applyItemAction(row.item, e.request, e.now))
    db.prepare('UPDATE papers SET value=? WHERE document_id=?').run(JSON.stringify(row), e.id)
    return
  }
  if (e.type === 'purge') return purge(db, e, seq)
  if (e.type === 'preference' && e.document) expect(refOf(db, e.document.id).version, e.document.version)
  if (e.type === 'session') return changeSession(db, e, seq)
  if (e.type === 'preference' || e.type === 'attachments') {
    db.exec('CREATE TABLE IF NOT EXISTS preferences (name TEXT PRIMARY KEY, body TEXT NOT NULL, version INTEGER NOT NULL) WITHOUT ROWID')
    const write = db.prepare('INSERT OR REPLACE INTO preferences VALUES (?,?,?)')
    const current = db.prepare('SELECT version FROM preferences WHERE name=?')
    for (const ref of e.type === 'preference' ? [e] : e.refs) {
      expect(current.get(ref.name)?.version ?? 0, e.type === 'preference' ? e.expected : 0)
      write.run(ref.name, JSON.stringify(ref.value), seq)
    }
    return
  }
  if (e.type === 'bibliography') {
    sourceWriter(db, e, seq)(e.row.id, '', 0)
    storeCatalogRow(db, e.row, '', '')
    if (e.library !== undefined) catalog(db, { ...e, rows: [] }, seq)
    return
  }
  if (e.type === 'catalog') return catalog(db, e, seq)
  if (e.type === 'item') return catalogChanges(db, e, seq)
  if (e.type === 'selection') return selectPapers(db, e)
  if (e.type === 'parse-claim') {
    const result = db.prepare("UPDATE parse_tasks SET pid=? WHERE task=? AND status='queued' AND pid=?").run(e.pid,e.task,e.previous)
    expect(result.changes, 1)
    return
  }
  if (e.type === 'parse-start') { ensureTasks(db); return startParse(db, e) }
  if (e.type === 'parse-batch') {
    ensureTasks(db)
    recordBatch(db, e, seq, item => startParse(db, item))
    const refs = e.items.filter(item => item.reuse)
    if (refs.length) changeSession(db, { action: 'attach', owner: e.owner, refs }, seq)
    if (e.collectionId) classify(db, e.collectionId, refs.map(item => item.id), seq, true)
    return
  }
  if (e.type === 'parse-progress') {
    if (e.status === 'ready') throw new Error('Ready requires a parse commit')
    return moveParse(db, e.task, e.status, seq)
  }
  if (e.type === 'add') {
    if (e.task) moveParse(db, e.task, 'ready', seq, e.docs[0].ref.id)
    const insert = sourceWriter(db, e, seq), save = catalogWriter(db)
    for (const { ref, row, marks, threads } of e.docs) {
      insert(ref.id, ref.pack, ref.count)
      save(namedRow(db, row, e.naming), '', '')
      if (e.format === 2) {
        if (!emptyNotes(marks) || !emptyNotes(threads)) applyNotes(db, ref.id, { marks, threads })
      } else annotations(db, ref.id, { marks, threads })
    }
  } else if (e.type === 'library') {
    applyLibrary(db, e, seq)
  } else {
    const { id } = e
    expect(refOf(db, id).version, e.expected)
    if (['pdf-revision','reparse','outline'].includes(e.type)) {
      const prior = refOf(db,id)
      db.exec(`CREATE TABLE IF NOT EXISTS retired_objects(document TEXT, digest TEXT, count INTEGER, PRIMARY KEY(document,digest,count)) WITHOUT ROWID`)
      const retire = db.prepare('INSERT OR IGNORE INTO retired_objects VALUES(?,?,?)')
      if (e.type === 'pdf-revision') {
        const digest = rowOf(db,id).pdfDigest
        if (digest && digest !== id && digest !== e.digest) retire.run(id,digest,-1)
      } else if (prior.pack !== e.pack) retire.run(id,prior.pack,prior.count)
    }
    if (e.type === 'pdf-revision') {
      if (!/^[a-f0-9]{64}$/.test(e.digest)) throw new Error('Invalid PDF revision')
      const row = rowOf(db,id)
      storeCatalogRow(db, { ...row, pdfDigest: e.digest, editablePdf: true }, '', '')
      if (e.format === 2) db.prepare('UPDATE sources SET version=?,change_id=? WHERE id=?').run(seq, e.changeId, id)
      else db.prepare('UPDATE sources SET version=?,change_id=?,indexed_at=? WHERE id=?').run(seq,e.changeId,seq,id)
    } else if (e.type === 'edit') {
      annotations(db, id, e.changes)
      writeBlocks(db, id, e.changes.translations ?? [], seq)
    } else if (e.type === 'outline') {
      expect(refOf(db, id).count, e.count)
      if (e.format === 2) db.prepare('UPDATE sources SET pack=?,version=?,change_id=? WHERE id=?').run(e.pack, seq, e.changeId, id)
      else db.prepare('UPDATE sources SET pack=?,version=?,indexed_at=?,change_id=? WHERE id=?').run(e.pack, seq, seq, e.changeId, id)
    } else if (e.type === 'reparse') {
      if (e.format === 2 && e.naming) db.prepare('UPDATE facet_revision SET metadata=?').run(seq)
      if (e.task) moveParse(db, e.task, 'ready', seq, id, e.expected)
      // The immutable baseline changes. Keep annotation and translation edits in place.
      if (e.format === 2 && !e.naming && refOf(db, id).pack === e.pack) {
        // Fence earlier translation jobs even when no posting or display name changed.
        db.prepare('UPDATE sources SET version=?,change_id=? WHERE id=?').run(seq, e.changeId, id)
      } else {
        storeCatalogRow(db, namedRow(db, { ...rowOf(db, id), readable: true }, e.naming), '', '')
        if (e.format === 2) {
          db.prepare(`UPDATE sources SET text_at=CASE WHEN pack=? THEN text_at ELSE ? END,
            pack=?,count=?,version=?,indexed_at=?,change_id=?,index_stamp=? WHERE id=?`)
            .run(e.pack, seq, e.pack, e.count, seq, seq, e.changeId, e.changeId, id)
        } else db.prepare('UPDATE sources SET pack=?,count=?,version=?,indexed_at=?,change_id=? WHERE id=?')
          .run(e.pack, e.count, seq, seq, e.changeId, id)
      }
    } else if (e.type === 'rename') {
      if (e.format === 2) db.prepare('UPDATE facet_revision SET metadata=?').run(seq)
      storeCatalogRow(db, e.naming ? namedRow(db, rowOf(db, id), e.naming) : { ...rowOf(db, id), pdfName: e.pdfName }, '', '')
      db.prepare('UPDATE sources SET version=?,indexed_at=?,change_id=? WHERE id=?').run(seq, seq, e.changeId, id)
      if (e.format === 2) db.prepare('UPDATE sources SET index_stamp=? WHERE id=?').run(e.changeId, id)
    } else throw new Error('Unknown storage event')
  }
  if (e.attach && e.task && (e.type === 'add' || e.type === 'reparse')) {
    const { owner, document } = db.prepare('SELECT owner, document FROM parse_tasks WHERE task=?').get(e.task)
    changeSession(db, { action: 'attach', owner, refs: [{ id: document }] }, seq)
    if (exists(db, 'parse_members')) {
      const item = db.prepare('SELECT collection FROM parse_members WHERE task=?').get(e.task)
      if (item?.collection) classify(db, item.collection, [document], seq)
    }
  }
}

// SQLite quick_check does not decompress cells. Check them before a snapshot can
// become a recovery base, even when no reader requested the affected block.
function checkPayloads(db) {
  if (!ordered(db)) return
  for (const { block, value } of db.prepare("SELECT block,value FROM translation_edits WHERE typeof(value)='blob'").iterate()) {
    if (parseJson(value)?.id !== block) throw new Error('Compressed translation block mismatch')
  }
}

export const schema = { init, apply, checkPayloads }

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
