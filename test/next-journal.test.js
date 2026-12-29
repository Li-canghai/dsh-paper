import assert from 'node:assert/strict'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openJournal, restoreJournal } from '../lib/next-journal.js'

const scratch = fileURLToPath(new URL('../.tmp/journal', import.meta.url))
function fixture() {
  for (const dir of [dirname(scratch), scratch]) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info) assert.ok(info.isDirectory() && !info.isSymbolicLink())
    else mkdirSync(dir, { recursive: true })
    assert.equal(realpathSync(dir), dir)
  }
  return mkdtempSync(join(scratch, 'case-'))
}

const schema = {
  init(db) {
    db.exec('CREATE TABLE records(seq INTEGER PRIMARY KEY, payload TEXT NOT NULL)')
  },
  apply(db, event, seq) {
    db.prepare('INSERT INTO records VALUES(?,?)').run(seq, JSON.stringify(event))
    if (event?.conflict) throw new Error('conflict')
  },
}

function records(handle) {
  return handle.db.prepare('SELECT payload FROM records ORDER BY seq').all().map(row => JSON.parse(row.payload))
}

function corrupt(root, name) {
  const file = join(root, name)
  assert.equal(realpathSync(file), file)
  assert.ok(lstatSync(file).isFile())
  writeFileSync(file, 'damaged fixture')
}

test('two handles share confirmed writes; rejected changes leave no event or sequence gap', () => {
  const root = fixture()
  const a = openJournal(root, schema)
  const b = openJournal(root, schema)
  try {
    assert.equal(a.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    assert.equal(a.db.prepare('PRAGMA synchronous').get().synchronous, 2)
    const event = { title: '文本\u0000📘', nested: [null, 1, false] }
    assert.equal(a.commit(event), 1)
    assert.deepEqual(records(b), [event])
    assert.throws(() => b.commit({ conflict: true }), /conflict/)
    assert.deepEqual(records(a), [event])
    assert.equal(b.commit(null), 2)
    assert.deepEqual(records(a), [event, null])
    assert.equal(a.verify().seq, 2)
    const copy = restoreJournal(root, join(fixture(), 'copy'), schema)
    try { assert.deepEqual(records(copy), [event, null]) } finally { copy.close() }
  } finally { a.close(); b.close() }
})

// Fault injection exactly between the independent log COMMIT and main COMMIT.
function interruptMain(handle, event) {
  const { db } = handle
  const exec = db.exec
  db.exec = function (sql) {
    if (sql === 'COMMIT') throw new Error('interrupted main commit')
    return exec.call(this, sql)
  }
  try {
    assert.throws(() => handle.commit(event), error => {
      assert.equal(error.code, 'JOURNAL_COMMIT_PENDING')
      assert.ok(error.seq > 0)
      assert.match(error.cause.message, /interrupted main commit/)
      return true
    })
  } finally { db.exec = exec }
}

test('small format-2 adds compress repeated identities and recover after an interrupted commit', () => {
  const root = fixture(), handle = openJournal(root, schema)
  const log = new DatabaseSync(join(root, 'recovery.sqlite'), { readOnly: true })
  const id = '0123456789abcdef'.repeat(4)
  const event = { format: 2, type: 'add', docs: [{ ref: { id, pack: 'a'.repeat(64), count: 8 },
    row: { id, documentId: id, pdfName: '样本📘.pdf', title: 'memory '.repeat(25) } }] }
  const size = Buffer.byteLength(JSON.stringify(event))
  assert(size >= 512 && size < 1024)
  const edit = { ...event, type: 'edit' }, legacy = { ...event, format: 1 }
  try {
    handle.commit(legacy)
    handle.commit(edit)
    interruptMain(handle, event)
    const rows = log.prepare('SELECT payload FROM events ORDER BY seq').all()
    assert.deepEqual(rows.map(r => r.payload.startsWith('z1:')), [false, false, true])
    assert(rows[2].payload.length <= size * 0.875)
    handle.reconcile()
    assert.deepEqual(records(handle), [legacy, edit, event])
    const restored = restoreJournal(root, join(fixture(), 'copy'), schema)
    try { assert.deepEqual(records(restored), records(handle)) } finally { restored.close() }
  } finally { log.close(); handle.close() }
})

test('compressed decisions catch up once, replay across compaction and verify before decoding', () => {
  const root = fixture(), a = openJournal(root, schema), b = openJournal(root, schema)
  const log = new DatabaseSync(join(root, 'recovery.sqlite'))
  const legacy = { format: 1, body: 'plain'.repeat(500) }
  const event = { format: 2, body: '试验\u0000📘'.repeat(600) }
  try {
    a.commit(legacy)
    interruptMain(a, event)
    b.reconcile()
    assert.deepEqual(records(a), [legacy, event])
    const rows = log.prepare('SELECT payload FROM events ORDER BY seq').all()
    assert.deepEqual(JSON.parse(rows[0].payload), legacy)
    assert.match(rows[1].payload, /^z1:/)
    assert(rows[1].payload.length < 512)
    a.snapshot(true)
    b.commit(event)
    const restored = restoreJournal(root, join(fixture(), 'copy'), schema)
    try { assert.deepEqual(records(restored), [legacy, event, event]) } finally { restored.close() }
    log.exec("UPDATE events SET payload='z1:broken' WHERE seq=3")
    assert.throws(() => a.verify(), /checksum mismatch at event 3/)
    assert.throws(() => restoreJournal(root, join(fixture(), 'corrupt'), schema), /checksum mismatch/)
  } finally { log.close(); a.close(); b.close() }
})

test('reopen and already-open writers catch up a durable decision exactly once', () => {
  const root = fixture()
  const a = openJournal(root, schema)
  const b = openJournal(root, schema)
  try {
    interruptMain(a, 'pending')
    assert.deepEqual(records(b), [])
    assert.throws(() => b.commit({ conflict: true }), /conflict/)
    assert.deepEqual(records(a), ['pending'])
    assert.equal(b.commit('next'), 2)
    assert.deepEqual(records(a), ['pending', 'next'])
    interruptMain(b, 'final')
  } finally { a.close(); b.close() }
  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = openJournal(root, schema)
    try {
      assert.deepEqual(records(reopened), ['pending', 'next', 'final'])
      assert.equal(reopened.verify().seq, 3)
    } finally { reopened.close() }
  }
})

test('restore ignores damaged main and replays only the tail after a checked snapshot', () => {
  const root = fixture()
  const journal = openJournal(root, schema)
  let snapshot
  try {
    journal.commit(['first'])
    snapshot = journal.snapshot()
    assert.equal(snapshot.seq, 1)
    journal.commit(42)
  } finally { journal.close() }
  corrupt(root, 'main.sqlite')
  assert.throws(() => openJournal(root, schema))
  const calls = []
  const fresh = join(fixture(), 'restored')
  const copy = restoreJournal(root, fresh, {
    init() { assert.fail('must load the snapshot') },
    apply(db, event, seq) { calls.push(seq); schema.apply(db, event, seq) },
  })
  try {
    assert.deepEqual(calls, [2])
    assert.deepEqual(records(copy), [['first'], 42])
    assert.equal(copy.commit(false), 3)
    assert.equal(copy.verify().seq, 3)
    assert.throws(() => restoreJournal(root, fresh, schema), /EEXIST/)
  } finally { copy.close() }
  corrupt(root, basename(snapshot.file))
  assert.throws(() => restoreJournal(root, join(fixture(), 'bad'), schema), /snapshot checksum/)
  const independent = openJournal(fresh, schema)
  try { assert.equal(independent.verify().seq, 3) } finally { independent.close() }
})

test('a failed log write rolls back both stores and permits retry', () => {
  const root = fixture()
  const journal = openJournal(root, schema)
  const log = new DatabaseSync(join(root, 'recovery.sqlite'))
  try {
    log.exec("CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'log failure'); END")
    assert.throws(() => journal.commit('first'), /log failure/)
    assert.deepEqual(records(journal), [])
    assert.equal(journal.verify().seq, 0)
    log.exec('DROP TRIGGER reject_event')
    assert.equal(journal.commit('second'), 1)
    assert.deepEqual(records(journal), ['second'])
  } finally { log.close(); journal.close() }
})

test('full verification and restore reject an interior gap, truncated tail or valid-JSON substitution', () => {
  for (const sql of [
    'DELETE FROM events WHERE seq=1',
    'DELETE FROM events WHERE seq=2',
    'DELETE FROM events WHERE seq=3',
    "UPDATE events SET payload='99' WHERE seq=2",
  ]) {
    const root = fixture()
    const journal = openJournal(root, schema)
    try {
      for (const event of [1, 2, 3]) journal.commit(event)
      const log = new DatabaseSync(join(root, 'recovery.sqlite'))
      try { log.exec(sql) } finally { log.close() }
      assert.throws(() => journal.verify(), /gap|checksum|tail/)
    } finally { journal.close() }
    if (sql.startsWith('DELETE')) assert.throws(() => openJournal(root, schema), /missing|tail/)
    assert.throws(() => restoreJournal(root, join(fixture(), 'bad'), schema), /gap|checksum|tail/)
  }
})

test('incomplete pairs, corrupt logs and mixed histories never initialize silently', () => {
  const root = fixture()
  const source = openJournal(root, schema)
  try { source.commit(1) } finally { source.close() }
  const incomplete = fixture()
  copyFileSync(join(root, 'main.sqlite'), join(incomplete, 'main.sqlite'))
  assert.throws(() => openJournal(incomplete, schema))
  const other = fixture()
  const second = openJournal(other, schema)
  try { second.commit(1) } finally { second.close() }
  copyFileSync(join(other, 'recovery.sqlite'), join(incomplete, 'recovery.sqlite'))
  assert.throws(() => openJournal(incomplete, schema), /disagree/)
  corrupt(root, 'recovery.sqlite')
  assert.throws(() => openJournal(root, schema))
  assert.throws(() => restoreJournal(root, join(fixture(), 'bad'), schema))
})
