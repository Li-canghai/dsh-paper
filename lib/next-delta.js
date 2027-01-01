import { normalizeLibrary } from './library.js'

// Ordered, sparse keys keep deletes, appends and in-place changes local. Keys are part
// of the event: replay never depends on SQLite rowids or clocks.
function diff(before, after, encode) {
  const next = after.map(encode)
  const same = (i, j) => before[i].value === next[j]
  let start = 0, end = before.length, stop = next.length
  while (start < end && start < stop && same(start, start)) start++
  while (end > start && stop > start && same(end - 1, stop - 1)) { end--; stop-- }
  const drop = [], put = []
  let slot = before[start - 1]?.slot ?? 0
  const ceiling = before[end]?.slot ?? Number.MAX_SAFE_INTEGER
  if (stop - start >= ceiling - slot) { end = before.length; stop = next.length }
  const step = Math.min(1024, Math.floor(((before[end]?.slot ?? Number.MAX_SAFE_INTEGER) - slot) / (stop - start + 1)))
  if (!step) throw new Error('Ordered storage exhausted')
  for (let i = start; i < end; i++) {
    if (end - start === stop - start && same(i, i)) continue
    drop.push(before[i])
  }
  for (let i = start; i < stop; i++) {
    if (end === stop && same(i, i)) continue
    slot = end === stop ? before[i].slot : slot + step
    put.push([slot, after[i]])
  }
  return { drop, put }
}

const kinds = ['marks', 'threads']
export function ordered(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='note_rows' AND type='table'").get()
}

function saveNotes(db, id, kind, { drop, put }) {
  const remove = db.prepare('DELETE FROM note_rows WHERE id=? AND kind=? AND slot=?')
  const insert = db.prepare('INSERT INTO note_rows VALUES(?,?,?,?,?)')
  for (const slot of drop) if (!remove.run(id, kind, slot).changes) throw new Error('Missing annotation')
  for (const [slot, note] of put) {
    insert.run(id, kind, slot, typeof note?.blockId === 'string' ? note.blockId : null, JSON.stringify(note))
  }
}

// Only a v7 event upgrades a restored older snapshot, inside the main transaction.
export function ensureOrdered(db) {
  if (ordered(db)) return
  db.exec(`CREATE TABLE note_rows (id TEXT, kind TEXT, slot INTEGER, block TEXT, value TEXT NOT NULL,
    PRIMARY KEY(id,kind,slot)) WITHOUT ROWID;
    CREATE INDEX note_blocks ON note_rows(id,block);
    CREATE TABLE facet_revision (views INTEGER, tags INTEGER, members INTEGER, metadata INTEGER, dates INTEGER, covered INTEGER);
    INSERT INTO facet_revision VALUES(0,0,0,0,0,0);
    ALTER TABLE sources ADD COLUMN text_at INTEGER;
    ALTER TABLE sources ADD COLUMN index_stamp TEXT;
    UPDATE sources SET text_at=indexed_at,index_stamp=change_id;
    ALTER TABLE collection_members ADD COLUMN slot INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX member_order ON collection_members(collection_id,slot)`)
  for (const { id, kind, value } of db.prepare('SELECT * FROM annotations').iterate()) {
    saveNotes(db, id, kind, { drop: [], put: JSON.parse(value).map((v, i) => [(i+1)*1024, v]) })
  }
  db.exec('DELETE FROM annotations')
  const { body } = db.prepare('SELECT body FROM library_state').get()
  if (!body) return
  const library = JSON.parse(body)
  const set = db.prepare('UPDATE collection_members SET slot=? WHERE collection_id=? AND document_id=?')
  for (const row of library.collections) {
    row.documentIds.forEach((id, i) => set.run((i+1)*1024, row.id, id))
    row.documentIds = []
  }
  db.prepare('UPDATE library_state SET body=?').run(JSON.stringify(library))
}

export function noteChange(db, id, changes) {
  const notes = {}
  for (const kind of kinds) {
    if (changes[kind] === undefined) continue
    if (!Array.isArray(changes[kind])) throw new TypeError('Invalid annotation list')
    const before = db.prepare('SELECT slot,value FROM note_rows WHERE id=? AND kind=? ORDER BY slot').all(id, kind)
    const { drop, put } = diff(before, changes[kind], value => JSON.stringify(value))
    if (drop.length || put.length) notes[kind] = { drop: drop.map(r => r.slot), put }
  }
  return { notes, translations: changes.translations }
}

export function applyNotes(db, id, changes) {
  for (const kind of kinds) {
    if (changes.notes?.[kind]) saveNotes(db, id, kind, changes.notes[kind])
    else if (changes[kind] !== undefined) { // Initial import.
      saveNotes(db, id, kind, { drop: [], put: changes[kind].map((v, i) => [(i+1)*1024, v]) })
    }
  }
}

export function memberChange(db, input) {
  const library = normalizeLibrary(input)
  const current = new Map()
  for (const row of db.prepare('SELECT collection_id,slot,document_id AS value FROM collection_members ORDER BY collection_id,slot').iterate()) {
    if (!current.has(row.collection_id)) current.set(row.collection_id, [])
    current.get(row.collection_id).push(row)
  }
  const members = []
  library.collections = library.collections.map(({ documentIds, ...row }) => {
    const { drop, put } = diff(current.get(row.id) ?? [], [...new Set(documentIds)], id => id)
    if (drop.length || put.length) members.push({ id: row.id, drop: drop.map(r => r.value), put })
    current.delete(row.id)
    return { ...row, documentIds: [] }
  })
  for (const id of current.keys()) members.push({ id, clear: true })
  return { library, members }
}

export function applyMembers(db, changes) {
  const remove = db.prepare('DELETE FROM collection_members WHERE collection_id=? AND document_id=?')
  const add = db.prepare('INSERT INTO collection_members(collection_id,document_id,slot) VALUES(?,?,?)')
  for (const change of changes) {
    if (change.clear) db.prepare('DELETE FROM collection_members WHERE collection_id=?').run(change.id)
    else {
      for (const id of change.drop) remove.run(change.id, id)
      for (const [slot, id] of change.put) add.run(change.id, id, slot)
    }
  }
}
