import test from 'node:test'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore, restoreStore } from '../lib/next-store.js'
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
