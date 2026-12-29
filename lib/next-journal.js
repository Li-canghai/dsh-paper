import { compactJson, parseJson } from './next-codec.js'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const MAIN = 'main.sqlite'
const LOG = 'recovery.sqlite'
const hash = text => createHash('sha256').update(text).digest('hex')
const digest = (previous, seq, payload) => hash(`${previous}:${seq}:${payload}`)
const validHash = value => /^[0-9a-f]{64}$/.test(value)

function check(condition, message) {
  if (!condition) throw new Error(`Journal: ${message}`)
}

function regular(file) {
  const info = lstatSync(file)
  check(info.isFile() && info.size > 0, `missing or invalid file: ${file}`)
}

function fileDigest(file, flush = false) {
  regular(file)
  const fd = openSync(file, flush ? 'r+' : 'r')
  try {
    if (flush) fsyncSync(fd)
    const sha = createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let n
    while ((n = readSync(fd, buffer, 0, buffer.length, null))) sha.update(buffer.subarray(0, n))
    return sha.digest('hex')
  } finally { closeSync(fd) }
}

function connect(file, create = false) {
  if (!create) regular(file)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout=10000')
    const mode = db.prepare(create ? 'PRAGMA journal_mode=WAL' : 'PRAGMA journal_mode').get()
    check(mode.journal_mode === 'wal', 'WAL required')
    db.exec('PRAGMA synchronous=FULL; PRAGMA secure_delete=ON')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* SQLite may already have rolled back on IO failure. */ }
    throw error
  }
}

function initializeLog(log) {
  const origin = randomUUID()
  log.exec(`CREATE TABLE journal_v1 (id INTEGER PRIMARY KEY CHECK(id=1), origin TEXT NOT NULL,
    seq INTEGER NOT NULL, digest TEXT NOT NULL, snapshot TEXT, checksum TEXT NOT NULL) STRICT;
    CREATE TABLE events(seq INTEGER PRIMARY KEY CHECK(seq>0), payload TEXT NOT NULL, digest TEXT NOT NULL) STRICT`)
  writeHead(log, { origin, seq: 0, digest: hash(origin), snapshot: null })
}

function writeHead(log, { origin, seq, digest, snapshot }) {
  const values = [origin, seq, digest, snapshot]
  log.prepare('INSERT OR REPLACE INTO journal_v1 VALUES (1,?,?,?,?,?)').run(...values, hash(JSON.stringify(values)))
}

function initializeMain(db, origin, init) {
  db.exec(`CREATE TABLE journal_cursor_v1 (id INTEGER PRIMARY KEY CHECK(id=1),
    origin TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL) STRICT`)
  db.prepare('INSERT INTO journal_cursor_v1 VALUES (1,?,0,?)').run(origin, hash(origin))
  check(!init(db)?.then, 'init must be synchronous')
}

function cursor(db) {
  const row = db.prepare('SELECT * FROM journal_cursor_v1 WHERE id=1').get()
  check(row && Number.isSafeInteger(row.seq) && row.seq >= 0, 'invalid main cursor')
  return row
}

function digestAt(log, origin, seq) {
  if (seq === 0) return hash(origin)
  const row = log.prepare('SELECT digest FROM events WHERE seq=?').get(seq)
  check(row && validHash(row.digest), `missing or invalid event ${seq}`)
  return row.digest
}

function checkPosition(log, head, position) {
  const expected = position.seq === head.seq ? head.digest : digestAt(log, head.origin, position.seq)
  check(position.origin === head.origin && position.seq <= head.seq &&
    expected === position.digest, 'main and recovery positions disagree')
}

// Indexed probes only. Full historical validation belongs to verify/restore, not the write path.
function readHead(log) {
  const head = log.prepare('SELECT * FROM journal_v1 WHERE id=1').get()
  check(head && Number.isSafeInteger(head.seq) && head.seq >= 0, 'missing or invalid journal head')
  const { origin, seq, digest, snapshot, checksum } = head
  check(hash(JSON.stringify([origin, seq, digest, snapshot])) === checksum, 'journal head checksum mismatch')
  const last = log.prepare('SELECT seq FROM events ORDER BY seq DESC LIMIT 1').get()
  check((last?.seq ?? 0) === seq && digestAt(log, origin, seq) === digest, 'journal tail mismatch')
  return head
}

// Batch events can hold thousands of documents. Do not fetch payloads merely to open.
function baseOf(head) {
  const snapshot = head.snapshot && JSON.parse(head.snapshot)
  return snapshot?.compacted ? snapshot.seq : 0
}

function checkBoundaries(log, head) {
  if (head.seq === 0) return
  const start = baseOf(head) || 1
  digestAt(log, head.origin, start)
  if (head.seq > start + 1) digestAt(log, head.origin, head.seq - 1)
}

function replay(log, head, from, apply) {
  let { seq, digest: previous } = from
  const rows = log.prepare('SELECT seq, payload, digest FROM events WHERE seq>? ORDER BY seq').iterate(seq)
  for (const row of rows) {
    check(row.seq === ++seq, `gap at event ${seq}`)
    check(row.digest === digest(previous, seq, row.payload), `checksum mismatch at event ${seq}`)
    const event = parseJson(row.payload)
    if (apply) apply(event, seq)
    previous = row.digest
  }
  check(seq === head.seq && previous === head.digest, 'incomplete recovery chain')
}

function snapshotInfo(root, log, head, full, inspection) {
  if (head.snapshot === null) return null
  const { seq, sha256, name } = JSON.parse(head.snapshot)
  check(Number.isSafeInteger(seq) && seq >= 0 && seq <= head.seq && validHash(sha256) &&
    /^snapshot-[a-f0-9-]{36}\.sqlite$/.test(name), 'invalid snapshot metadata')
  const file = join(root, name)
  regular(file)
  if (full) {
    check(fileDigest(file) === sha256, 'snapshot checksum mismatch')
    const frozen = inspection ? offlineDatabase(file) : new DatabaseSync(file, { readOnly: true })
    try {
      const position = cursor(frozen)
      check(position.seq === seq, 'snapshot position mismatch')
      checkPosition(log, head, position)
      inspection?.snapshot(frozen, seq)
    } finally { frozen.close() }
  }
  return { seq, file, sha256 }
}

function quickCheck(db) {
  check(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', 'SQLite integrity check failed')
}

function verifyLog(root, log, head, inspection) {
  quickCheck(log)
  const at = inspection && head.snapshot !== null ? JSON.parse(head.snapshot).seq : null
  if (baseOf(head)) {
    const snapshot = snapshotInfo(root, log, head, true)
    const from = { seq: snapshot.seq, digest: digestAt(log, head.origin, snapshot.seq) }
    const anchor = log.prepare('SELECT payload FROM events WHERE seq=?').get(from.seq)
    check(anchor.payload === 'null', 'invalid compacted checkpoint')
    inspection?.start(at, snapshot.file)
    replay(log, head, from, inspection && ((event, seq) => inspection.event(event, seq, at)))
    return snapshot
  }
  inspection?.start(at)
  replay(log, head, { seq: 0, digest: hash(head.origin) }, inspection && ((event, seq) => inspection.event(event, seq, at)))
  return snapshotInfo(root, log, head, true, inspection)
}

// Offline only. immutable=1 prevents SQLite from creating or touching WAL/SHM files.
// A nonempty WAL may contain committed state, so never ignore it or a hot journal.
function offlineDatabase(file) {
  regular(file)
  for (const suffix of ['-wal', '-journal']) {
    const side = lstatSync(file + suffix, { throwIfNoEntry: false })
    check(!side || (side.isFile() && !side.size), 'close the library and checkpoint before offline inspection')
  }
  return new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true })
}

function verifyPair(root, db, log, inspection) {
  const head = readHead(log)
  const snapshot = verifyLog(root, log, head, inspection)
  quickCheck(db)
  const position = cursor(db)
  checkPosition(log, head, position)
  check(position.seq === head.seq, 'unapplied recovery tail')
  return { seq: head.seq, snapshot }
}

// Callers must inspect a quiescent library. No reconciliation, schema upgrades or locks.
export function inspectJournal(root, { start, event, snapshot, current }) {
  const db = offlineDatabase(join(root, MAIN))
  try {
    const log = offlineDatabase(join(root, LOG))
    try {
      const info = verifyPair(root, db, log, { start, event, snapshot })
      current(db)
      return info
    } finally { log.close() }
  } finally { db.close() }
}

// A cursor and its business rows always commit in one transaction. A durable event
// with no matching cursor is a decided write, not an aborted one: finish it once.
function catchUp(db, log, head, apply) {
  const from = cursor(db)
  checkPosition(log, head, from)
  if (from.seq === head.seq) return false
  replay(log, head, from, (event, seq) => runApply(db, apply, event, seq))
  advance(db, head)
  return true
}

function runApply(db, apply, event, seq) {
  const result = apply(db, event, seq)
  check(!result?.then, 'apply must be synchronous')
  return result
}

function advance(db, { seq, digest }) {
  check(db.prepare('UPDATE journal_cursor_v1 SET seq=?, digest=? WHERE id=1').run(seq, digest).changes === 1, 'lost cursor')
}

/**
 * Synchronous, deterministic callbacks only. init creates a fresh business schema;
 * apply may throw to reject an event. Neither may manage transactions, use deferred
 * constraints or make external changes. Use db for reads, commit for all writes.
 */
export function openJournal(root, { init, apply, checkPayloads }) {
  root = resolve(root)
  mkdirSync(root, { recursive: true })
  check(lstatSync(root).isDirectory(), 'expected a real journal directory')
  const mainFile = join(root, MAIN)
  const logFile = join(root, LOG)
  const fresh = readdirSync(root).length === 0
  const db = connect(mainFile, fresh)
  let log
  function close() {
    try { log?.close() } finally { db.close() }
  }
  try {
    transaction(db, () => {
      // A concurrent first opener may already have initialized the pair.
      const create = fresh && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()
      log = connect(logFile, create)
      transaction(log, () => {
        if (create) initializeLog(log)
        const head = readHead(log)
        checkBoundaries(log, head)
        if (create) initializeMain(db, head.origin, init)
        snapshotInfo(root, log, head, false)
        catchUp(db, log, head, apply)
      })
    })
  } catch (error) {
    close()
    throw error
  }

  // Hold the main writer lock across BOTH commits. If recovery is needed,
  // commit that tail separately: a conflict on the incoming event must not
  // roll back an earlier durable decision. Recheck after reacquiring the lock.
  function withCurrentMain(fn) {
    let caughtUp
    let result
    do {
      try {
        transaction(db, () => {
          const head = readHead(log)
          caughtUp = catchUp(db, log, head, apply)
          if (!caughtUp) result = transaction(log, () => fn(head))
        })
      } catch (error) {
        // The decision is durable. A blind retry could apply it twice.
        if (typeof result === 'number') {
          throw Object.assign(new Error(`Journal event ${result} persisted; reopen before retrying`, { cause: error }), {
            code: 'JOURNAL_COMMIT_PENDING', seq: result,
          })
        }
        throw error
      }
    } while (caughtUp)
    return result
  }

  // Report decisions made under the writer lock only after both commits succeed.
  function commitWithResult(event, decide) {
    let payload = decide ? undefined : JSON.stringify(event)
    if (!decide) check(payload !== undefined, 'expected a JSON event')
    let result
    const seq = withCurrentMain(head => {
      // Synchronous catalog-only decisions may depend on competing rows. Persist the
      // concrete result, not a rule to run again on recovery. A no-op costs no event.
      if (decide) {
        const decision = decide(db, event)
        if (decision === null) return
        payload = JSON.stringify(decision)
        check(payload !== undefined, 'expected a JSON event')
      }
      const seq = head.seq + 1
      check(Number.isSafeInteger(seq), 'sequence exhausted')
      const applied = JSON.parse(payload)
      result = runApply(db, apply, applied, seq)
      // STRICT TEXT: authenticate the stored envelope before decompressing on replay.
      // Single-paper adds repeat the document identity in the source and catalog row.
      if (applied?.format === 2) payload = compactJson(payload, true, applied.type === 'add' ? 512 : 1024)
      const next = { ...head, seq, digest: digest(head.digest, seq, payload) }
      advance(db, next)
      log.prepare('INSERT INTO events VALUES (?,?,?)').run(seq, payload, next.digest)
      writeHead(log, next)
      return seq
    })
    // Never turn an already durable decision into a retryable failure. Sample the
    // live SQLite page count (not the high-water file size) outside both commits.
    if (seq && seq % 256 === 0) {
      try {
        const used = log.prepare('PRAGMA page_count').get().page_count - log.prepare('PRAGMA freelist_count').get().freelist_count
        if (used * log.prepare('PRAGMA page_size').get().page_size >= 64 * 1024 * 1024) snapshot(true)
      } catch { process.emitWarning('恢复日志自动压实未完成，请检查空间并执行完整校验。', { code: 'DSH_PAPER_COMPACTION' }) }
    }
    return { seq, result }
  }

  function snapshot(compact = false) {
    let obsolete = []
    const result = withCurrentMain(head => {
      compact ||= !!baseOf(head)
      if (compact) verifyPair(root, db, log)
      checkPayloads?.(db)
      const name = `snapshot-${randomUUID()}.sqlite`
      const file = join(root, name)
      const reader = new DatabaseSync(mainFile, { readOnly: true })
      try { reader.prepare('VACUUM INTO ?').run(file) } finally { reader.close() }
      const sha256 = fileDigest(file, true)
      const seq = head.seq
      if (compact && seq) {
        const frozen = new DatabaseSync(file, { readOnly: true })
        try {
          quickCheck(frozen)
          const position = cursor(frozen)
          checkPosition(log, head, position)
          check(position.seq === seq, 'incomplete compacted snapshot')
        } finally { frozen.close() }
        // Keep the authenticated cursor of the VACUUM image as the anchor of the new tail.
        log.prepare('DELETE FROM events WHERE seq<?').run(seq)
        log.prepare("UPDATE events SET payload='null' WHERE seq=?").run(seq)
      }
      // Only retire snapshots whose exact names and checksums were recorded by this journal.
      const previous = head.snapshot ? JSON.parse(head.snapshot) : null
      const owned = previous ? [...(previous.older ?? []), { name: previous.name, sha256: previous.sha256 }] : []
      if (compact) obsolete = owned
      writeHead(log, { ...head, snapshot: JSON.stringify({ seq, name, sha256, ...(compact ? { compacted: true } : { older: owned }) }) })
      return { seq, file, sha256 }
    })
    for (const entry of obsolete) {
      check(/^snapshot-[a-f0-9-]{36}\.sqlite$/.test(entry.name) && validHash(entry.sha256), 'invalid obsolete snapshot')
      const path = join(root, entry.name)
      const info = lstatSync(path, { throwIfNoEntry: false })
      if (!info) continue
      check(info.isFile() && info.nlink === 1 && info.dev === lstatSync(root).dev && fileDigest(path) === entry.sha256, 'changed obsolete snapshot')
      unlinkSync(path)
    }
    return result
  }

  function verify() {
    return transaction(db, () => {
      const info = verifyPair(root, db, log)
      checkPayloads?.(db)
      return info
    })
  }

  // Replay only: no new event and no retry of the producer that made the decision.
  function reconcile() {
    // One probe per database: readHead's multi-statement checks require the writer lock.
    if (cursor(db).seq !== log.prepare('SELECT seq FROM journal_v1 WHERE id=1').get()?.seq) {
      withCurrentMain(() => {})
    }
  }
  return { db, withCurrentMain, commit: event => commitWithResult(event).seq, commitWithResult, snapshot, verify, close, reconcile }
}

/** Recover into an absent directory. Never open or repair the source main database. */
export function restoreJournal(root, freshRoot, { init, apply, checkPayloads }) {
  root = resolve(root)
  freshRoot = resolve(freshRoot)
  const source = join(root, LOG)
  const mainFile = join(freshRoot, MAIN)
  const logFile = join(freshRoot, LOG)
  regular(source)
  const reader = new DatabaseSync(source, { readOnly: true })
  try {
    quickCheck(reader)
    mkdirSync(dirname(freshRoot), { recursive: true })
    mkdirSync(freshRoot)
    // Includes committed WAL pages and captures one coherent point in time.
    reader.prepare('VACUUM INTO ?').run(logFile)
  } finally { reader.close() }

  const log = connect(logFile, true)
  try {
    const head = readHead(log)
    const snapshot = verifyLog(root, log, head)
    if (snapshot) {
      const copy = join(freshRoot, JSON.parse(head.snapshot).name)
      copyFileSync(snapshot.file, copy, constants.COPYFILE_EXCL)
      check(fileDigest(copy, true) === snapshot.sha256, 'snapshot copy mismatch')
      copyFileSync(copy, mainFile, constants.COPYFILE_EXCL)
    }
    const db = connect(mainFile, true)
    try {
      transaction(db, () => {
        if (!snapshot) initializeMain(db, head.origin, init)
        catchUp(db, log, head, apply)
        quickCheck(db)
      })
    } finally { db.close() }
  } finally { log.close() }
  return openJournal(freshRoot, { init, apply, checkPayloads })
}
