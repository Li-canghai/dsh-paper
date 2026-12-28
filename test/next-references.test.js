import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { blobPath, packPath, publishBlob } from '../lib/next-pack.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { manage } from '../scripts/storage-next.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'ref #中文-'))
}
const paper = n => ({ pdfName: 'Private.pdf', pdf: Buffer.from('PDF ' + n) })
const parsed = n => ({ markdown: 'Version ' + n, contentList: [{ type: 'text', page_idx: 0, text: 'Version ' + n }],
  images: [{ name: 'images/one.jpg', bytes: Buffer.from([255, 216, 255, n]) }] })
const hash = data => createHash('sha256').update(data).digest('hex')
const scan = root => manage(['references', root])

// On Windows the WAL shared-memory file can briefly appear as -shm.tmp after close.
// Settle only the fixture, never retry an inventory or its before/after assertions.
async function waitForClosedDb(root) {
  if (process.platform !== 'win32') return
  const dir = join(root, 'db')
  let previous, stable = 0
  for (let i = 0; i < 80; i++) {
    const stamp = fs.statSync(dir, { bigint: true }).mtimeNs
    const pending = fs.readdirSync(dir).some(name => /-shm.tmp$/i.test(name))
    stable = !pending && stamp === previous ? stable + 1 : 0
    if (stable >= 2) return
    previous = pending ? undefined : stamp
    await delay(25)
  }
  assert.fail('SQLite fixture directory did not settle after close')
}

function state(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name), stat = fs.lstatSync(path)
    return [name, stat.mtimeMs, stat.isFile() && hash(fs.readFileSync(path))]
  })
}
function inspect(root) {
  const before = state(root), report = scan(root)
  assert.deepEqual(state(root), before)
  const totals = manage(['capacity', root])
  for (const k of ['files', 'bytes']) {
    assert.equal(Object.values(report.groups).reduce((sum, group) => sum + group[k], 0), totals[k])
    assert.equal(report[k], totals[k])
  }
  assert(!JSON.stringify(report).includes('Private'))
  return report
}

test('reparse after snapshot: history-only pack and image absent on a valid latest restore', async () => {
  const root = fresh(), store = openStore(root)
  try {
    store.snapshot()
    const doc = await store.parse(paper(1), () => parsed(1))
    store.snapshot()
    await store.parse({ id: doc.id, expected: doc.version }, () => parsed(2))
  } finally { store.close() }
  await waitForClosedDb(root)
  const report = inspect(root)
  assert.equal(report.seq, 2)
  assert.equal(report.snapshotSeq, 1)
  assert.equal(report.groups.snapshot.files, 1)
  assert.equal(report.groups.olderSnapshots.files, 1)
  assert.equal(report.groups.live.files, 3)
  assert.equal(report.groups.historyOnly.files, 2)
  assert.equal(report.missingHistoricalPacks, 0)
  const copy = join(fresh(), 'restored')
  restoreStore(root, copy).close()
  await waitForClosedDb(copy)
  const restored = inspect(copy)
  assert.deepEqual(restored.groups.live, report.groups.live)
  assert.equal(restored.missingHistoricalPacks, 1)
  assert.equal(restored.groups.historyOnly.files, 0)
  assert.equal(restored.groups.unresolved.files, 0)
})

test('current wins over older or trashed references, shared images counted once', async () => {
  const root = fresh(), store = openStore(root)
  try {
    const a = await store.parse(paper(1), () => parsed(1))
    const b = await store.parse(paper(2), () => ({ ...parsed(2), images: parsed(1).images }))
    store.item([b.id], { action: 'trash' })
    assert.notEqual(a.pack, b.pack)
  } finally { store.close() }
  await waitForClosedDb(root)
  const r = inspect(root)
  assert.equal(r.trashed, 1)
  assert.equal(r.sharedObjects, 1)
  assert.equal(r.groups.live.files, 3)
  assert.equal(r.groups.trashOnly.files, 2)
  assert.equal(r.groups.unresolved.files, 0)
})

test('registered tasks may precede staging; protect staged and failed copies without mutating tasks', async () => {
  const root = fresh(), store = openStore(root)
  try {
    store.snapshot()
    for (const n of [1, 2, 3]) {
      const input = paper(n), id = hash(input.pdf)
      const task = store.parseTasks.begin({ id, name: input.pdfName, owner: 'Private', source: 'local' })
      if (n === 1) continue
      store.parseTasks.move(task, 'running')
      await assert.rejects(store.parse(input, () => { throw new Error('test failure') }, { task }), /test failure/)
      if (n === 3) store.parseTasks.move(task, 'failed')
    }
    publishBlob(root, paper(4).pdf, 'pdf')
  } finally { store.close() }
  await waitForClosedDb(root)
  const r = inspect(root)
  assert.equal(r.snapshotSeq, 0)
  assert.equal(r.activeTasks, 2)
  assert.equal(r.groups.activeTaskOnly.files, 1)
  assert.equal(r.groups.priorTaskOnly.files, 1)
  assert.equal(r.groups.unresolved.files, 1)
  assert.equal(r.documents, 0)
})

// Build a new incomplete copy, never remove or overwrite any file from the source.
function variant(root, omit, substitute) {
  const copy = fresh()
  for (const name of fs.readdirSync(root, { recursive: true })) {
    const path = join(root, name), target = join(copy, name)
    if (!fs.lstatSync(path).isFile()) continue
    fs.mkdirSync(dirname(target), { recursive: true })
    if (path !== omit) fs.copyFileSync(path, target, fs.constants.COPYFILE_EXCL)
    else if (substitute) fs.writeFileSync(target, substitute, { flag: 'wx' })
  }
  return copy
}

test('missing current PDF and corrupt frame, image, snapshot or mismatched main prevent classification', async () => {
  const root = fresh(), store = openStore(root)
  let doc, image, snapshot
  try {
    doc = await store.parse(paper(1), () => parsed(1))
    image = store.read(doc.id).assets[0]
    snapshot = store.snapshot().file
  } finally { store.close() }
  await waitForClosedDb(root)
  const corrupt = Buffer.from('bad')
  assert.throws(() => scan(variant(root, blobPath(root, doc.id, 'pdf'))), /Missing referenced/)
  const pack = packPath(root, doc.pack), frame = fs.readFileSync(pack)
  frame[0] ^= 1
  assert.throws(() => scan(variant(root, pack, frame)), /checksum/)
  assert.throws(() => scan(variant(root, blobPath(root, image.id, image.format), corrupt)), /checksum/)
  assert.throws(() => scan(variant(root, snapshot, corrupt)), /snapshot checksum/)
  const changed = variant(root), db = new DatabaseSync(join(changed, 'db/main.sqlite'))
  try { db.prepare('UPDATE sources SET pack=?').run('0'.repeat(64)) } finally { db.close() }
  await waitForClosedDb(changed)
  assert.throws(() => scan(changed), /references disagree/)
})

test('nonempty WAL cannot be ignored, even when the last checkpoint looks valid', async () => {
  const root = fresh(), store = openStore(root)
  try {
    store.add(paper(1))
    assert.throws(() => scan(root), /checkpoint/)
  } finally { store.close() }
  await waitForClosedDb(root)
  assert.equal(inspect(root).documents, 1)
})

test('a stale main is rejected, never reconciled, even with an otherwise valid journal', async () => {
  const root = fresh(), main = join(root, 'db/main.sqlite')
  openStore(root).close()
  const old = fs.readFileSync(main), store = openStore(root)
  try { store.add(paper(7)) } finally { store.close() }
  await waitForClosedDb(root)
  const lagging = variant(root, main, old), before = state(lagging)
  assert.throws(() => scan(lagging), /unapplied recovery tail/)
  assert.deepEqual(state(lagging), before)
})

test('absent historical images are reported, not confused with missing live dependencies', async () => {
  const root = fresh(), store = openStore(root)
  let image
  try {
    const doc = await store.parse(paper(1), () => parsed(1))
    image = store.read(doc.id).assets[0]
    await store.parse({ id: doc.id, expected: doc.version }, () => parsed(2))
  } finally { store.close() }
  await waitForClosedDb(root)
  const r = inspect(variant(root, blobPath(root, image.id, image.format)))
  assert.equal(r.missingHistoricalImages, 1)
  assert.equal(r.groups.historyOnly.files, 1)
  assert.equal(r.groups.live.files, 3)
})

test('a file introduced after inventory aborts the scan instead of returning stale totals', async t => {
  const root = fresh(), store = openStore(root)
  let pdf
  try { pdf = blobPath(root, store.add(paper(1)).id, 'pdf') } finally { store.close() }
  await waitForClosedDb(root)
  const read = fs.openSync
  let injected = false
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === pdf && !injected) {
      injected = true
      fs.writeFileSync(join(root, 'new-file'), 'change', { flag: 'wx' })
    }
    return read(file, ...args)
  })
  assert.throws(() => scan(root), /changed during inspection/)
  assert(injected)
})
