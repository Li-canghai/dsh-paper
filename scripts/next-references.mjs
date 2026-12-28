import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { readAssets } from '../lib/next-document.js'
import { inspectJournal } from '../lib/next-journal.js'
import { blobPath, packPath, verifyBlob, verifyPack } from '../lib/next-pack.js'
import { hasPurges, schema } from '../lib/next-state.js'
import { stagedPdfs } from '../lib/next-batches.js'
import { artifactRefs } from '../lib/next-artifacts.js'
import { capacity } from './next-capacity.mjs'

// Only aggregate counts leave this module. No paths, paper titles, IDs or task owners.
function inventory(root) {
  const files = new Map()
  const totals = capacity(root, (path, key, info) => {
    files.set(path, { key, size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs, ino: info.ino })
  })
  return { files, totals }
}

function projection(db) {
  const papers = db.prepare(`SELECT id, pack, count, trashed, json_extract(value,'$.kind') AS kind,json_extract(value,'$.pdfDigest') AS pdfDigest FROM sources
    JOIN papers ON document_id=id ORDER BY id`).all()
  if (db.prepare('SELECT count(*) AS n FROM sources').get().n !== papers.length ||
      db.prepare('SELECT count(*) AS n FROM papers').get().n !== papers.length) throw new Error('Incomplete catalog')
  const tasks = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='parse_tasks'").get()
    ? db.prepare('SELECT task,document,status FROM parse_tasks ORDER BY task').all() : []
  const purged = hasPurges(db) ? db.prepare('SELECT id,seq,stamp FROM purged ORDER BY id').all() : []
  const retired = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='retired_objects'").get()
    ? db.prepare('SELECT document,digest,count FROM retired_objects ORDER BY document,digest,count').all() : []
  return { papers, tasks, retired, staged: [...stagedPdfs(db)], purged, artifacts: artifactRefs(db) }
}

// Rebuild the business tables independently, without loading or repairing the source.
// A valid journal cursor alone does not establish that sources still matches the log.
function replay(root) {
  const memory = new DatabaseSync(':memory:')
  const history = new Map(), earlier = new Set(), originals = new Set()
  try {
    memory.exec('PRAGMA temp_store=MEMORY; BEGIN')
    schema.init(memory)
    let frozen, latest
    const remember = ({ pack, count }) => {
      if (history.has(pack) && history.get(pack) !== count) throw new Error('Inconsistent pack offsets')
      history.set(pack, count)
    }
    const info = inspectJournal(join(root, 'db'), {
      start(seq, baseline) {
        if (baseline) {
          memory.exec('ROLLBACK')
          memory.prepare('ATTACH DATABASE ? AS frozen').run(pathToFileURL(baseline).href + '?immutable=1')
          const tables = memory.prepare("SELECT name,sql FROM frozen.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
          for (const { name, sql } of tables) {
            if (!/^[a-zA-Z0-9_]+$/.test(name)) throw new Error('Invalid baseline table')
            memory.exec(sql)
            memory.exec(`INSERT INTO main.${name} SELECT * FROM frozen.${name}`)
          }
          for (const { sql } of memory.prepare("SELECT sql FROM frozen.sqlite_schema WHERE type='index' AND sql IS NOT NULL").all()) memory.exec(sql)
          memory.exec('DETACH DATABASE frozen; BEGIN')
          frozen = projection(memory)
        } else if (seq === 0) frozen = projection(memory)
      },
      event(e, seq, snapshotSeq) {
        schema.apply(memory, e, seq)
        if (e.type === 'preference' && e.name.startsWith('file:')) earlier.add(e.value)
        if (e.type === 'attachments') for (const ref of e.refs) earlier.add(ref.value)
        if (e.type === 'add') for (const doc of e.docs) { remember(doc.ref); originals.add(doc.ref.id) }
        if (e.type === 'reparse' || e.type === 'outline') remember(e)
        if (seq === snapshotSeq) frozen = projection(memory)
      },
      snapshot(db) {
        if (!isDeepStrictEqual(frozen, projection(db))) throw new Error('Snapshot references disagree with recovery history')
      },
      current(db) {
        latest = projection(db)
        if (!isDeepStrictEqual(latest, projection(memory))) throw new Error('Current references disagree with recovery history')
      },
    })
    // Compaction can retire the original add/reparse events. The main and replayed
    // ownership ledgers must agree before classifying historical files.
    for (const { digest, count } of latest.retired) {
      if (count === -1) originals.add(digest)
      else remember({ pack: digest, count })
    }
    return { ...latest, history, earlier, originals, seq: info.seq, snapshot: info.snapshot }
  } finally { memory.close() }
}

function tally() { return { files: 0, bytes: 0 } }
function add(row, file) { row.files++; row.bytes += file.size }

// The latest recovery copies the final source set only. Earlier references are evidence
// of history, not proof that a file is required for forward recovery or safe to remove.
export function references(root) {
  const { files, totals } = inventory(root)
  const { papers, tasks, staged, artifacts, earlier, originals, history, seq, snapshot } = replay(root)
  const groups = { live: tally(), trashOnly: tally(), activeTaskOnly: tally(), priorTaskOnly: tally(),
    historyOnly: tally(), unresolved: tally(), sdk: tally(), snapshot: tally(), olderSnapshots: tally(),
    recovery: tally(), main: tally(), search: tally(), sidecars: tally(), marker: tally(), other: tally() }
  const required = new Map(), historical = new Set(), active = new Set(), prior = new Set()
  const packs = new Map(), verified = new Set()
  function check(path, id) {
    if (verified.has(path)) return
    if (!files.has(path)) throw new Error('Missing referenced object')
    verifyBlob(path, id)
    verified.add(path)
  }
  function assets(pack, count) {
    if (!packs.has(pack)) {
      verifyPack(packPath(root, pack), pack)
      packs.set(pack, readAssets(root, { pack, count }))
    }
    return packs.get(pack)
  }
  let trashed = 0, sharedObjects = 0, activeTasks = 0, missingHistoricalPacks = 0
  const missingHistoricalImages = new Set()
  for (const row of papers) {
    if (row.trashed) trashed++
    if (row.kind === 'bibliography' && row.pack === '' && row.count === 0) continue
    const pdf = blobPath(root, row.id, 'pdf')
    check(pdf, row.id)
    const owned = new Set([pdf, packPath(root, row.pack)])
    if (row.pdfDigest && row.pdfDigest !== row.id) {
      const revision = blobPath(root, row.pdfDigest, 'pdf')
      check(revision, row.pdfDigest); owned.add(revision)
    }
    for (const image of assets(row.pack, row.count)) {
      const path = blobPath(root, image.id, image.format)
      check(path, image.id)
      owned.add(path)
    }
    for (const path of owned) {
      const entry = required.get(path) ?? { owners: 0, live: false }
      if (++entry.owners === 2) sharedObjects++
      if (!row.trashed) entry.live = true
      required.set(path, entry)
    }
  }
  for (const { id } of artifacts) {
    const path = blobPath(root, id, 'attachment')
    check(path, id)
    required.set(path, { live: true })
  }
  for (const id of originals) {
    const path = blobPath(root, id, 'pdf')
    if (files.has(path) && !required.has(path)) { check(path, id); historical.add(path) }
  }
  for (const id of earlier) {
    const path = blobPath(root, id, 'attachment')
    if (files.has(path) && !required.has(path)) { check(path, id); historical.add(path) }
  }
  for (const { id } of staged) check(blobPath(root, id, 'pdf'), id)
  for (const { document, status } of tasks) {
    const pending = status === 'queued' || status === 'running'
    if (pending) activeTasks++
    const path = blobPath(root, document, 'pdf')
    // A task can be registered before its PDF is staged. Never follow its source path.
    if (!files.has(path)) continue
    check(path, document)
    ;(pending ? active : prior).add(path)
  }
  for (const [pack, count] of history) {
    const path = packPath(root, pack)
    if (required.has(path)) continue
    if (!files.has(path)) { missingHistoricalPacks++; continue }
    historical.add(path)
    for (const image of assets(pack, count)) {
      const file = blobPath(root, image.id, image.format)
      if (!files.has(file)) { missingHistoricalImages.add(file); continue }
      check(file, image.id)
      historical.add(file)
    }
  }
  function groupOf(path, key) {
    const now = required.get(path)
    if (now) return now.live ? 'live' : 'trashOnly'
    if (active.has(path)) return 'activeTaskOnly'
    if (prior.has(path)) return 'priorTaskOnly'
    if (historical.has(path)) return 'historyOnly'
    if (key.startsWith('sdk')) return 'sdk'
    if (key === 'snapshots') return snapshot?.file === path ? 'snapshot' : 'olderSnapshots'
    if (['images','pdf','packs','attachments'].includes(key)) return 'unresolved'
    return key
  }
  for (const [path, file] of files) add(groups[groupOf(path, file.key)], file)
  if (!isDeepStrictEqual(files, inventory(root).files)) throw new Error('Storage changed during inspection')
  return { seq, snapshotSeq: snapshot?.seq ?? null, documents: papers.length, trashed, sharedObjects,
    activeTasks, missingHistoricalPacks, missingHistoricalImages: missingHistoricalImages.size,
    files: totals.files, bytes: totals.bytes, groups }
}
