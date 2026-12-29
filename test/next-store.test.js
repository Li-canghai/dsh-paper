import test from 'node:test'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore, restoreStore } from '../lib/next-store.js'
import { openJournal } from '../lib/next-journal.js'
import { schema, transaction } from '../lib/next-state.js'
import { manage } from '../scripts/storage-next.mjs'
import { references } from '../scripts/next-references.mjs'
import { scanMatches, pageOf } from '../lib/search-scan.js'

const base = fileURLToPath(new URL('../.tmp/', import.meta.url))
mkdirSync(base, { recursive: true })
const temp = () => mkdtempSync(join(base, 'next-store-'))
function paper(n) {
  const text = n % 2 ? 'Structured memory retrieval, 神经网络与注意力。' : 'Long memory model for networks. 记忆模型。'
  return { pdf: Buffer.from('%PDF-1.6\n' + n), pdfName: n + '.pdf', metadata: { title: 'Paper ' + n, year: 2000 + n },
    content: [{ type: 'text', page_idx: 0, text }], markdown: '<!-- b:p1-p1 -->\n' + text,
    item: { tags: ['tag' + n] }, images: [{ name: 'images/x.png', bytes: Buffer.from([255,216,255,1]) }],
    translation: { blocks: [{ id: 'p1-p1', zh: '旧译文' }] } }
}

test('short and compressed translation edits coexist across failure, replay, window reads and snapshots', () => {
  const root = temp(), store = openStore(root)
  const { id, version } = store.add(paper(11))
  const first = { id: 'p1-p1', zh: '译文 📘\r\n'.repeat(500), extra: true }
  const other = { id: 'orphan', zh: 'short' }
  try {
    const next = store.edit(id, version, { translations: [first, other] })
    store.edit(id, next, { translations: [{ id: first.id, status: 'failed' }] })
    assert.deepEqual(store.withReader(id, r => r.translation(r.blocks)).blocks, [first])
    const db = new DatabaseSync(join(root, 'db/main.sqlite'), { readOnly: true })
    try {
      const get = db.prepare('SELECT typeof(value) AS kind,length(value) AS n FROM translation_edits WHERE block=?')
      assert.equal(get.get(first.id).kind, 'blob')
      assert(get.get(first.id).n < 512)
      assert.equal(get.get(other.id).kind, 'text')
    } finally { db.close() }
  } finally { store.close() }
  assert.equal(references(root).documents, 1)
  const copy = restoreStore(root, join(temp(), 'replay'))
  try {
    assert.deepEqual(copy.read(id).translation.blocks, [first, other])
    copy.snapshot(true)
  } finally { copy.close() }
  const restored = restoreStore(copy.root, join(temp(), 'snapshot'))
  try { assert.deepEqual(restored.read(id).translation.blocks, [first, other]) } finally { restored.close() }
})

test('bad compressed translations never replace recoverable history with a snapshot', () => {
  const root = temp(), store = openStore(root)
  const { id, version } = store.add(paper(3))
  const block = { id: 'p1-p1', zh: 'important text'.repeat(500) }
  try {
    store.edit(id, version, { translations: [block] })
    const db = new DatabaseSync(join(root, 'db/main.sqlite'))
    try {
      const { value } = db.prepare('SELECT value FROM translation_edits').get()
      const damaged = Buffer.from(value)
      damaged.writeUInt32LE(0xffffffff)
      const update = db.prepare('UPDATE translation_edits SET value=?')
      update.run(damaged)
      assert.throws(() => store.read(id), /Invalid compact JSON length/)
      assert.throws(() => store.verify(), /Invalid compact JSON length/)
      const corrupt = Buffer.from(value)
      corrupt[corrupt.length - 1] ^= 1
      update.run(corrupt)
      assert.throws(() => store.read(id))
      assert.throws(() => store.snapshot(true))
    } finally { db.close() }
  } finally { store.close() }
  const copy = restoreStore(root, join(temp(), 'replay'))
  try { assert.deepEqual(copy.read(id).translation.blocks, [block]) } finally { copy.close() }
})

test('batch adds insert complete source clocks once and roll back every row on conflict', () => {
  const db = new DatabaseSync(':memory:')
  try {
    schema.init(db)
    const docs = ['a', 'b', 'c'].map((id, i) => ({ ref: { id, pack: id, count: i },
      row: { id, documentId: id, pdfName: id + '.pdf', item: { tags: i ? ['T', 't', id] : [] } },
      marks: [{ id: 'm' + id }], threads: [] }))
    const add = (docs, seq) => transaction(db, () => schema.apply(db, { format: 2, type: 'add', docs, changeId: 'batch' }, seq), true)
    db.exec(`CREATE TABLE changed(id TEXT); CREATE TRIGGER track AFTER UPDATE ON sources BEGIN
      INSERT INTO changed VALUES(new.id); END`)
    add(docs.slice(0, 2), 1)
    assert.equal(db.prepare('SELECT count(*) n FROM changed').get().n, 0)
    assert.throws(() => add([docs[2], docs[1]], 2), /UNIQUE/)
    for (const table of ['papers', 'sources', 'note_rows', 'tags']) {
      assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 2)
    }
    add([docs[2]], 2)
    const rows = db.prepare('SELECT * FROM sources ORDER BY id').all()
    for (const [i, row] of rows.entries()) {
      const seq = i === 2 ? 2 : 1
      assert.deepEqual({ ...row }, { id: docs[i].ref.id, pack: docs[i].ref.pack, count: i, version: seq,
        indexed_at: seq, text_at: seq, change_id: 'batch', index_stamp: 'batch' })
    }
    assert.deepEqual(db.prepare('SELECT tag FROM tags WHERE document_id=? ORDER BY tag').all('c').map(r => r.tag), ['c', 't'])
  } finally { db.close() }
})

test('active corpus equals the explicit oracle; metadata-only sync never opens a pack', t => {
  const root = temp(), store = openStore(root)
  t.after(() => store.close())
  const ids = store.addMany([paper(1), paper(2), paper(3)]).map(r => r.id)
  store.sync()
  const opening = t.mock.method(fs, 'openSync')
  store.item([ids[1]], { action: 'star' })
  assert.equal(store.sync(), 0)
  store.rename(ids[0], 'new.pdf', store.get(ids[0]).version)
  store.item([ids[1]], { action: 'trash' })
  assert.equal(store.sync(), 2)
  assert(!opening.mock.calls.some(c => String(c.arguments[0]).endsWith('.pack')))
  opening.mock.restore()
  const large = Array.from({ length: 50000 }, (_, i) => i === 123 ? ids[0] : 'unknown-' + i)
  assert.deepEqual(store.search({ query: 'memory', documentIds: large }), store.search({ query: 'memory', documentIds: [ids[0]] }))
  for (const query of ['memory', '神经', 'memory model', 'networks']) {
    assert.deepEqual(store.search({ query, trashed: false }), store.search({ query, documentIds: [ids[0], ids[2]] }))
  }
  store.item(ids, { action: 'trash' })
  assert.equal(store.search({ query: 'memory', trashed: false }).matched, 0)
  store.item(ids, { action: 'restore' })
  store.rebuildIndex()
  assert.deepEqual(store.search({ query: 'memory', trashed: false }), store.search({ query: 'memory' }))
})

test('500 edits persist linear note deltas and preserve order across conflicts, compaction and replay', () => {
  const root = temp(), a = openStore(root), b = openStore(root)
  const { id, version } = a.add(paper(5))
  const marks = [], threads = []
  let seq = version
  try {
    for (let i = 0; i < 500; i++) {
      marks.push({ id: 'm' + i, blockId: 'p1-p1', quote: 'x'.repeat(150) })
      seq = a.edit(id, seq, { marks })
    }
    assert.throws(() => b.edit(id, version, { marks: [] }), /conflict/)
    const log = new DatabaseSync(join(root, 'db/recovery.sqlite'), { readOnly: true })
    try {
      const q = log.prepare('SELECT payload FROM events WHERE seq>? ORDER BY seq').all(version)
      assert.equal(q.length, 500)
      assert(q.reduce((n, r) => n + Buffer.byteLength(r.payload), 0) < 250000)
      q.forEach(({ payload }, i) => {
        const { changes } = JSON.parse(payload)
        assert.equal(changes.marks, undefined)
        assert.equal(changes.notes.marks.put.length, 1)
        assert.deepEqual(changes.notes.marks.put[0][1], marks[i])
      })
    } finally { log.close() }
    threads.push({ id: 'discussion', blockId: 'p1-p1', answer: 'before' })
    marks.splice(10, 1)
    seq = a.edit(id, seq, { marks, threads })
    marks.splice(5, 0, { id: 'middle', blockId: 'p1-p1' })
    seq = a.edit(id, seq, { marks })
    a.snapshot(true)
    marks.unshift({ id: 'first', blockId: 'p1-p1' })
    threads[0].answer = 'after'
    a.edit(id, seq, { marks, threads })
    assert.deepEqual(b.withReader(id, r => r.notePage(495)), { total: 502, notes: [...marks.slice(495), ...threads] })
  } finally { a.close(); b.close() }
  assert.equal(references(root).documents, 1)
  const copy = restoreStore(root, join(temp(), 'restored'))
  try {
    assert.deepEqual(copy.read(id).marks, marks)
    assert.deepEqual(copy.read(id).threads, threads)
    assert.equal(copy.verify().documents, 1)
  } finally { copy.close() }
})

test('v6 snapshot upgrades on first v7 mutation and replays members and notes together', () => {
  const root = temp()
  openJournal(join(root, 'db'), schema).close()
  writeFileSync(join(root, 'storage-format'), 'dsh-paper-next/6', { flag: 'wx' })
  const old = openStore(root)
  const { id } = old.add({ ...paper(1), marks: [{ id: 'first' }] })
  const other = old.add(paper(2)).id
  old.setLibrary({ collections: [{ id: 'c', name: 'A', parentId: null, documentIds: [id] }] })
  old.snapshot()
  old.close()
  const store = restoreStore(root, join(temp(), 'current'))
  try {
    const library = store.library()
    library.collections[0].documentIds.unshift(other)
    store.setLibrary(library)
    store.edit(id, store.get(id).version, { marks: [{ id: 'last' }] })
  } finally { store.close() }
  const copy = restoreStore(store.root, join(temp(), 'restored'))
  try {
    assert.deepEqual(copy.read(id).marks, [{ id: 'last' }])
    assert.deepEqual(copy.library().collections[0].documentIds, [other, id])
  } finally { copy.close() }
})

test('catalog groups stay current across independent edits and a compacted snapshot', () => {
  const root = temp(), a = openStore(root), b = openStore(root)
  try {
    const { id } = a.add(paper(8))
    const page = () => a.catalogPage({ selection: { kind: 'view', name: 'all' } })
    const original = page()
    b.item([id], { action: 'star' })
    const starred = page()
    assert.equal(starred.counts.starred, 1)
    assert.equal(starred.tags, original.tags)
    b.item([id], { action: 'tag', tag: 'new' })
    const tagged = page()
    assert.equal(tagged.counts, starred.counts)
    assert(tagged.tags.some(t => t.tag === 'new'))
    b.setLibrary({ collections: [{ id: 'c', name: 'C', parentId: null, documentIds: [] }] })
    assert.equal(page().scopes['collection:c'], 0)
    b.attach('s', [id], 'c')
    assert.equal(page().scopes['collection:c'], 1)
    b.item([id], { action: 'trash' })
    const trashed = page()
    assert.equal(trashed.scopes['collection:c'], 0)
    assert.equal(trashed.counts.starred, 0)
    assert.deepEqual(trashed.tags, [])
    b.snapshot(true)
  } finally { a.close(); b.close() }
  const copy = restoreStore(root, join(temp(), 'copy'))
  try { assert.equal(copy.catalogPage({}).counts.trashed, 1) } finally { copy.close() }
})

test('compaction and purging another owner keep historical PDF revisions identifiable', () => {
  const root = temp(), store = openStore(root)
  const [a,b,c] = store.addMany([paper(1),paper(2),paper(3)])
  try {
    store.revisePdf(a.id, a.version, b.id)
    store.revisePdf(a.id, store.get(a.id).version, c.id)
    store.item([b.id], { action: 'trash' })
    const path = store.get(b.id).pdfPath
    store.purge(b.id, store.get(b.id).version)
    assert.deepEqual(readFileSync(path), paper(2).pdf)
    store.snapshot(true)
  } finally { store.close() }
  assert.equal(references(root).groups.historyOnly.files, 1)
  const copy = restoreStore(root, join(temp(), 'copy'))
  try {
    assert.equal(copy.get(a.id).pdfDigest, c.id)
    assert.equal(copy.get(b.id), null)
    assert.equal(copy.verify().documents, 2)
  } finally { copy.close() }
})

test('purge removes current references and postings, keeps shared objects and survives a pre-purge snapshot', () => {
  const root = temp(), a = openStore(root), b = openStore(root)
  const keep = a.add(paper(1)).id, id = a.add(paper(2)).id
  const file = id + '.html', notes = id + '.notes.md'
  try {
    a.setLibrary({ collections: [{ id: 'g', name: 'Group', parentId: null, documentIds: [id, keep] }] })
    const library = b.library()
    a.edit(id, a.get(id).version, { marks: [{ id: 'old' }], threads: [{ id: 'thread' }], translations: [{ id: 'p1-p1', zh: 'edited' }] })
    a.select('s', [id, keep].map(id => ({ id, expected: a.get(id).version })), true)
    a.delivered('s', [id, keep], [])
    const session = b.session('s')
    a.artifacts.put(file, Buffer.from('download'))
    mkdirSync(join(root, 'exports'))
    writeFileSync(join(root, 'exports', notes), 'earlier', { flag: 'wx' })
    assert.equal(a.artifacts.get(notes).toString(), 'earlier')
    assert.equal(b.search({ query: 'memory' }).matched, 2)
    a.item([id], { action: 'trash' })
    const earlier = a.snapshot(), latest = a.snapshot()
    const version = b.get(id).version
    const original = a.get(id).pdfPath
    const removed = a.purge(id, version)
    assert.equal(removed.cleanupPending, undefined)
    assert.equal(fs.existsSync(earlier.file), false)
    assert.equal(fs.existsSync(latest.file), false)
    assert.equal(removed.files, 3)
    assert.equal(fs.existsSync(original), false)
    assert.throws(() => b.setLibrary(library), /conflict/)
    assert.throws(() => b.detach('s', [keep], session.version), /conflict/)
    assert.deepEqual(b.session('s').value, { desired: [keep], documentIds: [keep], delivered: [keep], deliveredUnavailable: [] })
    assert.deepEqual(b.library().collections[0].documentIds, [keep])
    assert.equal(b.search({ query: 'memory' }).matched, 1)
    assert.equal(b.sync(), 0)
    assert.equal(b.search({ query: 'networks' }).matched, 0)
    assert.equal(b.artifacts.get(file), undefined)
    assert.equal(b.artifacts.get(notes), undefined)
    assert.equal(b.image(keep, 'images/x.png').format, 'jpeg')
    assert.equal(b.verify().documents, 1)
  } finally { a.close(); b.close() }
  const report = references(root)
  assert.equal(report.groups.historyOnly.files, 0)
  assert.equal(report.groups.unresolved.files, 0)
  const copy = restoreStore(root, join(temp(), 'copy'))
  try {
    assert.equal(copy.get(id), null)
    assert.equal(copy.artifacts.get(notes), undefined)
    assert.equal(copy.artifacts.get(file), undefined)
    assert.deepEqual(copy.selected('s'), [keep])
    assert.equal(copy.search({ query: 'memory' }).matched, 1)
    assert.equal(copy.image(keep, 'images/x.png').format, 'jpeg')
    copy.item([keep], { action: 'trash' })
    copy.purge(keep)
    assert.equal(copy.search({ query: 'memory' }).matched, 0)
    copy.add(paper(2))
    assert.equal(copy.read(id).translation.blocks[0].zh, '旧译文')
    assert.deepEqual(copy.read(id).marks, [])
    assert.deepEqual(copy.read(id).threads, [])
    assert.equal(copy.artifacts.get(notes), undefined)
    copy.item([id], { action: 'trash' })
    copy.purge(id)
    copy.add(paper(2))
    assert.equal(copy.search({ query: 'memory' }).matched, 1)
  } finally { copy.close() }
})

test('empty trash uses bounded batches and skips later trash or restored items', async () => {
  const store = openStore(temp())
  try {
    const ids = Array.from({ length: 131 }, (_, i) => i.toString(16).padStart(64, '0'))
    for (const id of ids) store.addBibliography({ id, kind: 'bibliography', pdfName: id })
    store.item(ids.slice(0, 130), { action: 'trash' })
    const done = store.emptyTrash()
    store.item([ids[129]], { action: 'restore' })
    store.item([ids[130]], { action: 'trash' })
    assert.equal((await done).purged, 129)
    assert.equal(store.get(ids[129]).item.trashed, false)
    assert.equal(store.get(ids[130]).item.trashed, true)
    assert.equal(store.verify().documents, 2)
  } finally { store.close() }
})

test('new store: interleaved readers, scoped search, item transaction, durable CAS and immutable rename', () => {
  const root = temp(), a = openStore(root), b = openStore(root)
  try {
    const [x,y] = a.addMany([paper(1), paper(2)])
    assert.equal(b.sync(), 2)
    assert.equal(a.sync(), 0)
    const old = b.get(x.id)
    a.item([x.id], { action: 'star' })
    assert.equal(b.list({ starred: true }).total, 1)
    assert.throws(() => b.edit(x.id, old.version, { threads: [] }), /conflict/)
    assert.throws(() => a.item([x.id,'missing'], { action: 'status', status: 'read' }), /Unknown/)
    assert.equal(b.get(x.id).item.status, 'unread')
    b.edit(x.id, b.get(x.id).version, { marks: [{ id: 'm' }], threads: [{ id: 't' }], translations: [{ id: 'p1-p1', zh: '新' }] })
    assert.equal(a.read(x.id).translation.blocks[0].zh, '新')
    a.edit(x.id, a.get(x.id).version, { translations: [{ id: 'p1-p1', status: 'failed' }] })
    assert.equal(b.read(x.id).translation.blocks[0].zh, '新')
    assert.deepEqual(a.read(x.id).marks, [{ id: 'm' }])
    assert.equal(a.image(x.id,'images/x.png').format, 'jpeg')
    assert.equal(a.search({ query: 'memory', tags: ['TAG2'] }).hits[0].documentId, y.id)
    assert.equal(a.search({ query: 'memory', tags: ['unknown'] }).matched, 0)
    a.setLibrary({ collections: [{ id: 'c', parentId: null, name: 'Top', documentIds: [x.id] }] })
    assert.equal(b.search({ query: 'memory', collection: 'Top' }).matched, 1)
    assert.equal(b.list({ unfiled: true }).items[0].id, y.id)
    assert.equal(a.sync(), 0)
    b.rename(x.id, 'changed.pdf', a.get(x.id).version)
    assert.equal(a.get(x.id).pdfPath, old.pdfPath)
    assert.equal(a.sync(), 1)
    assert.equal(a.search({ query: '神经' }).hits[0].paper, 'changed.pdf')
    assert.deepEqual(readFileSync(old.pdfPath), paper(1).pdf)
    assert.equal(a.block(x.id,0).blockId, 'p1-p1')
    assert.throws(() => a.block(x.id,1), RangeError)
    assert.throws(() => a.add(paper(1)))
    assert.equal(a.verify().documents, 2)
  } finally { a.close(); b.close() }
})

test('new store: restore snapshot plus tail without source primary, rebuild projection from immutable packs', () => {
  const base = temp(), root = join(base, 'source'), target = join(base, 'restored')
  const a = openStore(root)
  let id
  try {
    id = a.add(paper(3)).id
    a.snapshot()
    a.item([id], { action: 'tag', tag: 'pending' })
    a.edit(id, a.get(id).version, { threads: [{ id: 'tail', answer: 'yes' }] })
    a.add(paper(4))
    a.sync()
  } finally { a.close() }
  renameSync(join(root, 'db/main.sqlite'), join(root, 'db/not-active.sqlite'))
  assert.throws(() => openStore(root))
  const b = restoreStore(root, target)
  try {
    assert.equal(b.read(id).threads[0].answer, 'yes')
    assert.equal(b.list({ tag: 'pending' }).total, 1)
    assert.equal(b.search({ query: 'memory' }).matched, 2)
    assert.deepEqual(readFileSync(b.get(id).pdfPath), paper(3).pdf)
    assert.equal(b.verify().documents, 2)
    assert.throws(() => restoreStore(root, target))
  } finally { b.close() }
})

test('new store: indexed results match scan over normalized original text, order, scope and offsets', async () => {
  const root = temp(), store = openStore(root)
  try {
    const records = []
    for (let n = 0; n < 7; n++) {
      const source = paper(n)
      const { id } = store.add(source)
      const markdownPath = join(root, n + '.md')
      writeFileSync(markdownPath, source.markdown, { flag: 'wx' })
      records.push({ id, pdfName: source.pdfName, markdownPath })
    }
    for (const query of ['记', '神经', '记忆模型', 'memory', 'memory 记忆', '"memory model"', 'memory retrieval missing', 'missing']) {
      for (const order of ['paper', 'score']) {
        const request = { query, order, offset: 1, limit: 3, snippetChars: 50 }
        const result = store.search(request)
        const oracle = await scanMatches({ ...request, records })
        assert.equal(result.matched, oracle.matched, query)
        assert.deepEqual(result.hits, pageOf({ ...request, rows: oracle.rows }), query)
      }
    }
  } finally { store.close() }
})

test('new store: reject unrelated roots, mismatched identities and unsafe resource names', () => {
  const root = temp()
  writeFileSync(join(root, 'state.json'), '{}', { flag: 'wx' })
  assert.throws(() => openStore(root))
  const store = openStore(temp())
  try {
    assert.throws(() => store.add({ ...paper(1), id: 'wrong' }), /identity/)
    assert.throws(() => store.add({ ...paper(1), images: [{ name: '../x', bytes: Buffer.alloc(1) }] }), /reference/)
    store.assertEmpty()
  } finally { store.close() }
})

test('batch flush barrier and damaged projection fail closed, user data remain accessible', async () => {
  const root = temp(), store = openStore(root)
  try {
    await assert.rejects(store.addBatch([paper(1), { ...paper(2), id: 'mismatch' }]), /identity/)
    store.assertEmpty()
    const added = await store.addBatch(Array.from({ length: 20 }, (_, i) => paper(i)))
    assert.equal(new Set(added.map(x => x.version)).size, 1)
    assert.equal(store.list({ includeTrashed: true }).total, 20)
    assert.equal(store.search({ query: 'memory', documentIds: [added[2].id] }).matched, 1)
  } finally { store.close() }
  const index = new DatabaseSync(join(root, 'search.sqlite'))
  try { index.exec('DROP TABLE search_layout') } finally { index.close() }
  const reopened = openStore(root)
  try {
    assert.throws(() => reopened.search({ query: 'memory' }), /Incomplete/)
    assert.equal(reopened.verify().documents, 20)
  } finally { reopened.close() }
})

test('maintenance commands refuse overlap and incomplete imports, snapshot and restore into a fresh root', async () => {
  const dir = temp(), source = join(dir, 'old'), next = join(dir, 'next'), target = join(dir, 'copy')
  mkdirSync(join(source, 'library'), { recursive: true })
  assert.throws(() => manage(['import', source, join(source, 'child')]), /inside/)
  const broken = join(dir, 'broken')
  await assert.rejects(manage(['import', source, broken]), /inventory/)
  assert.throws(() => openStore(broken), /complete/)
  writeFileSync(join(source, 'state.json'), JSON.stringify({ version: 3, documents: {} }), { flag: 'wx' })
  assert.equal((await manage(['import', source, next])).documents, 0)
  assert.throws(() => manage(['import', source, next]))
  const db = openStore(next)
  try { db.add(paper(1)) } finally { db.close() }
  assert.equal(manage(['verify', next]).documents, 1)
  assert.equal(manage(['snapshot', next]).seq, 1)
  assert.equal(manage(['sync', next]), 1)
  assert.deepEqual(manage(['restore', next, target]), { documents: 1, indexed: 1 })
})

test('batch waits for every close after a flush failure, publishes no rows and safely retries', async t => {
  const root = temp(), store = openStore(root)
  t.after(() => store.close())
  const open = fs.promises.open
  let opened = 0, closed = 0, flushed = 0
  const mock = t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args)
    const fail = opened++ === 0
    return {
      writeFile: data => handle.writeFile(data),
      async sync() {
        if (fail) throw new Error('injected flush failure')
        await handle.sync()
        flushed++
      },
      async close() { await handle.close(); closed++ },
    }
  })
  const inputs = [paper(1), paper(2)]
  await assert.rejects(store.addBatch(inputs), /injected flush failure/)
  assert.equal(opened, 5) // two originals, two packs, one shared image
  assert.equal(closed, opened)
  assert.equal(flushed, opened - 1)
  store.assertEmpty()
  assert.ok(!fs.readdirSync(root, { recursive: true }).some(name => name.endsWith('.tmp')))
  mock.mock.restore()
  const rows = await store.addBatch(inputs)
  assert.equal(rows[0].version, 1)
  assert.equal(store.verify().documents, 2)
})

test('batch snapshots buffers, preserves object IDs and refuses a damaged collision', async t => {
  const a = openStore(temp()), b = openStore(temp())
  t.after(() => { a.close(); b.close() })
  const input = paper(3)
  const writing = a.addBatch([input])
  input.pdf.fill(0)
  input.images[0].bytes.fill(0)
  const [ref] = await writing
  assert.deepEqual(ref, b.add(paper(3)))
  assert.deepEqual(readFileSync(a.get(ref.id).pdfPath), paper(3).pdf)
  assert.deepEqual(a.image(ref.id, 'images/x.png').bytes, paper(3).images[0].bytes)
  const other = openStore(temp())
  t.after(() => other.close())
  const dir = join(other.root, 'blobs', ref.id.slice(0, 2))
  mkdirSync(dir, { recursive: true })
  const path = join(dir, ref.id + '.pdf')
  writeFileSync(path, 'bad', { flag: 'wx' })
  await assert.rejects(other.addBatch([paper(3)]), /checksum mismatch/)
  other.assertEmpty()
  assert.equal(readFileSync(path, 'utf8'), 'bad')
})

test('independent stores racing to publish shared objects preserve both commits and reject duplicate rows', async t => {
  const root = temp(), a = openStore(root), b = openStore(root)
  t.after(() => { a.close(); b.close() })
  // Same content and image, distinct PDFs: both publishers must converge on one valid pack.
  const [left, right] = await Promise.all([a.addBatch([paper(1)]), b.addBatch([paper(3)])])
  assert.equal(left[0].pack, right[0].pack)
  assert.notEqual(left[0].version, right[0].version)
  const race = await Promise.allSettled([a.addBatch([paper(5)]), b.addBatch([paper(5)])])
  assert.equal(race.filter(x => x.status === 'fulfilled').length, 1)
  assert.match(race.find(x => x.status === 'rejected').reason.message, /UNIQUE/)
  assert.equal(a.verify().documents, 3)
  assert.equal(b.search({ query: 'memory' }).matched, 3)
  assert.ok(!fs.readdirSync(root, { recursive: true }).some(name => name.endsWith('.tmp')))
})
