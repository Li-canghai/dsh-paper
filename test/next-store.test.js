import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore, restoreStore } from '../lib/next-store.js'
import { manage } from '../scripts/storage-next.mjs'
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

test('maintenance commands refuse overlap and incomplete imports, snapshot and restore into a fresh root', () => {
  const dir = temp(), source = join(dir, 'old'), next = join(dir, 'next'), target = join(dir, 'copy')
  mkdirSync(join(source, 'library'), { recursive: true })
  assert.throws(() => manage(['import', source, join(source, 'child')]), /inside/)
  const broken = join(dir, 'broken')
  assert.throws(() => manage(['import', source, broken]), /inventory/)
  assert.throws(() => openStore(broken), /complete/)
  writeFileSync(join(source, 'state.json'), JSON.stringify({ version: 3, documents: {} }), { flag: 'wx' })
  assert.equal(manage(['import', source, next]).documents, 0)
  assert.throws(() => manage(['import', source, next]))
  const db = openStore(next)
  try { db.add(paper(1)) } finally { db.close() }
  assert.equal(manage(['verify', next]).documents, 1)
  assert.equal(manage(['snapshot', next]).seq, 1)
  assert.equal(manage(['sync', next]), 1)
  assert.deepEqual(manage(['restore', next, target]), { documents: 1, indexed: 1 })
})
