import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { initSearch, searchWriter, querySearch, searchWrite } from './next-search.js'
import { openPack } from './next-pack.js'
import { hasPurges, refOf, transaction } from './next-state.js'
import { ordered } from './next-delta.js'

// The highest content-changing commit is the projection watermark. User edits never move it.
function head(db) {
  const stamp = ordered(db) ? 'index_stamp' : 'change_id'
  const source = db.prepare(`SELECT indexed_at AS seq,${stamp} AS stamp FROM sources ORDER BY indexed_at DESC LIMIT 1`).get()
    ?? { seq: 0, stamp: '' }
  const deletion = hasPurges(db) && db.prepare('SELECT seq,stamp FROM purged ORDER BY seq DESC LIMIT 1').get()
  return deletion?.seq > source.seq ? deletion : source
}

export function openProjection(root, main) {
  const db = new DatabaseSync(join(root, 'search.sqlite'))
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
    transaction(db, () => {
      const tables = new Set(db.prepare('SELECT name FROM sqlite_schema').all().map(row => row.name))
      if (tables.size && ['watermark','search_meta','search_docs','search_layout','search_terms','search_vocab'].some(t => !tables.has(t))) {
        throw new Error('Incomplete search database; rebuild offline')
      }
      initSearch(db)
      if (!tables.size) db.exec(`CREATE TABLE watermark (singleton INTEGER PRIMARY KEY,seq INTEGER,stamp TEXT);
        INSERT INTO watermark VALUES(1,0,'');`)
      if (!db.prepare('SELECT 1 FROM watermark WHERE singleton=1').get()) throw new Error('Missing index watermark')
    }, true)
  } catch (error) { db.close(); throw error }
  const watermark = () => db.prepare('SELECT seq,stamp FROM watermark WHERE singleton=1').get()
  function sync(rebuild = false) {
    // Acquire the projection writer before pinning the primary snapshot. Never roll back a newer index.
    return transaction(db, () => transaction(main, () => {
      const start = watermark()
      const end = head(main)
      if (start.seq > end.seq || (start.seq === end.seq && start.stamp !== end.stamp)) {
        throw new Error('Divergent search projection; rebuild into a fresh root')
      }
      if (!rebuild && start.seq === end.seq) return 0
      // Metadata-only syncs do not need the FTS write statements.
      let replace
      let changed = 0
      if (rebuild) {
        // Clear only the disposable projection inside this transaction. A bad pack rolls it all back.
        db.exec(`DELETE FROM search_terms; DELETE FROM search_layout; DELETE FROM search_docs;
          UPDATE search_meta SET scanned=0,blocks=0,tokens=0`)
      }
      // Remove stale postings first: a newer add of the same PDF wins below.
      if (!rebuild && hasPurges(main)) {
        for (const { id } of main.prepare('SELECT id FROM purged WHERE seq>?').iterate(start.seq)) {
          replace ??= searchWriter(db)
          replace(id, [])
          changed++
        }
      }
      const segmented = ordered(main)
      const textAt = segmented ? 's.text_at' : 's.indexed_at'
      const pending = main.prepare(`SELECT s.pack,s.count,p.pdf_name,s.id,p.trashed,${textAt} AS text_at FROM sources s
        JOIN papers p ON p.document_id=s.id WHERE s.indexed_at>? AND s.pack<>'' ORDER BY s.indexed_at`)
      const metadata = searchWrite(db, 'UPDATE search_docs SET paper=?,active=? WHERE id=?')
      for (const row of pending.iterate(rebuild ? 0 : start.seq)) {
        if (!rebuild && row.text_at <= start.seq && metadata.run(row.pdf_name, 1 - row.trashed, row.id).changes) {
          changed++
          continue
        }
        const reader = openPack(root, row.pack)
        try {
          const segments = { length: row.count, read: reader.read }
          replace ??= searchWriter(db)
          replace(row.id, segments, row.pdf_name, 1 - row.trashed, segmented)
          changed++
        } finally { reader.close() }
      }
      searchWrite(db, 'UPDATE watermark SET seq=?,stamp=? WHERE singleton=1').run(end.seq, end.stamp)
      return changed
    }), true)
  }

  function search(options, scope) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = transaction(main, () => transaction(db, () => {
        const a = head(main), b = watermark()
        if (a.seq !== b.seq || a.stamp !== b.stamp) return null
        // Bounded per-request descriptors. Each reader retains at most two frames.
        const readers = new Map()
        function readBlock(id, ordinal) {
          let reader = readers.get(id)
          if (!reader) {
            if (readers.size === 32) {
              const oldest = readers.keys().next().value
              readers.get(oldest).pack.close()
              readers.delete(oldest)
            }
            const ref = refOf(main, id)
            reader = { pack: openPack(root, ref.pack), count: ref.count }
            readers.set(id, reader)
          }
          if (ordinal >= reader.count) throw new RangeError('Bad search offset')
          return reader.pack.read(ordinal)
        }
        try {
          const { ids, unmarked, activeOnly } = scope()
          const answer = querySearch(db, { ...options, documentIds: ids, activeOnly, readBlock })
          return { ...answer, unmarked, unreadable: answer.unreadable ?? [] }
        } finally { for (const { pack } of readers.values()) pack.close() }
      }))
      if (result !== null) return result
      sync()
    }
    throw new Error('Concurrent content changes; retry search')
  }
  return { sync, search, close: () => db.close() }
}
