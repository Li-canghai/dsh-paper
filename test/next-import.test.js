import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { importLegacy, importLegacyBatched } from '../lib/next-import.js'
import { initializeStore, openStore, restoreStore } from '../lib/next-store.js'
import { createNextTools } from '../lib/next-tools.js'
import { manage } from '../scripts/storage-next.mjs'
import { normalizeItem, normalizeLibrary } from '../lib/library.js'
import { storePathsOf } from '../lib/store-paths.js'
import { PaperRepository } from '../lib/storage.js'

const digest = data => createHash('sha256').update(data).digest('hex')
function fixture() {
  const base = join(import.meta.dirname, '..')
  const scratch = join(base, '.tmp', 'convert')
  for (const dir of [dirname(scratch), scratch]) {
    mkdirSync(dir, { recursive: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.ok(lstatSync(dir).isDirectory() && lstatSync(dir).dev === lstatSync(base).dev)
  }
  const batch = mkdtempSync(join(scratch, 'case-'))
  const source = join(batch, 'old')
  const target = join(batch, 'new')
  mkdirSync(source)
  mkdirSync(target)
  return { source, target }
}

function put(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data), { flag: 'wx' })
}

function paper(source, n, options = {}) {
  const pdf = Buffer.from(`%PDF-1.6\n${options.body ?? n}`)
  const id = digest(pdf), pdfName = `论文.${n}.PDF`
  const paths = storePathsOf(source, { id, pdfName })
  const files = { markdown: basename(paths.markdown), outline: basename(paths.outline) }
  const metadata = { title: `Title ${n}`, authors: ['王'], year: '2025', bibliography: { abstract: '摘要' },
    csl: { type: 'article-journal' }, sourcePdfPath: 'unused/original.pdf', pdfSize: pdf.length }
  const markdown = options.markdown ?? '<!-- b:p1-p1 -->\r\nOriginal 原文。\r\n'
  const outline = '- 第一章\n'
  if (!options.missingPdf) put(paths.pdf, options.pdf ?? pdf)
  put(paths.markdown, markdown)
  put(paths.outline, outline)
  if (options.content !== undefined) {
    put(paths.content, options.content)
    files.content = basename(paths.content)
  }
  const manifest = { schemaVersion: 2, documentId: id, pdfNameAtParse: pdfName, files, metadata, ...options.manifest }
  if (!options.repository) put(paths.manifest, manifest)
  const artifact = { kind: 'sidecar', base: 'pdf-directory', markdownPath: files.markdown, outlinePath: files.outline,
    manifestPath: basename(paths.manifest), ...(files.content && { contentPath: files.content }) }
  const record = { id, pdfName, pdfPath: paths.pdf, artifact, ...metadata }
  return { id, pdf, pdfName, paths, record, markdown, outline }
}

function state(source, papers, fields = {}) {
  put(join(source, 'state.json'), { version: 3, documents: Object.fromEntries(papers.map(p => [p.id, p.record])), ...fields })
}

function snapshot(root) {
  return readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name)
    const stat = lstatSync(path, { bigint: true })
    return [name, stat.mtimeNs, stat.ctimeNs, stat.isFile() && digest(readFileSync(path))]
  })
}

test('legacy: actual hot + archive overlap and cold-only paper, original bytes and user data survive reopen', async () => {
  const { source, target } = fixture()
  const repo = new PaperRepository(source)
  const content = [{ type: 'text', page_idx: 0, text: 'Original 原文。' }, { type: 'image', img_path: 'fig/a b.jpg' }]
  const markdown = '<!-- b:p1-p1 -->\r\nOriginal 原文。\r\n![](fig/a%20b.jpg)'
  const hot = paper(source, 1, { repository: true, markdown, content })
  const cold = paper(source, 2, { repository: true })
  const image = Buffer.from([255, 216, 255, 1])
  put(join(hot.paths.dir, 'fig/a b.jpg'), image)
  await repo.saveDocument(hot.record)
  await repo.writeArchivedDocument(cold.record)
  const marks = [{ id: 'm', blockId: 'old', note: '孤立批注仍须保留', groupId: 'g' }]
  const threads = [{ id: 't', blockId: 'p1-p1', answer: '回答' }]
  const translation = { schemaVersion: 1, blocks: [{ id: 'p1-p1', zh: '仅在译文中', revision: 3 }], stats: { ok: 1 } }
  const item = normalizeItem({ starred: true, tags: ['tag'], status: 'reading', progress: { ratio: 0.25, block: 'p1-p1' } })
  put(hot.paths.reader, { schemaVersion: 1, marks })
  put(hot.paths.discussion, { schemaVersion: 1, threads })
  put(hot.paths.translation, translation)
  put(hot.paths.item, item)
  put(cold.paths.item, normalizeItem({ trashed: true }))
  const library = normalizeLibrary({ collections: [{ id: 'c', name: '论文', documentIds: [hot.id], parentId: null }],
    collectionsMigrated: true, savedSearches: [{ id: 's', name: '全部', conditions: [] }], tagColors: [{ tag: 'tag', color: 'red', slot: 1 }] })
  put(join(source, 'library.json'), library)
  const before = snapshot(source)
  const store = openStore(target)
  try {
    const report = importLegacy(source, store)
    assert.deepEqual([report.documents, report.marks, report.threads, report.translations, report.images, report.collections], [2,1,1,1,1,1])
    assert.throws(() => importLegacy(source, store), /empty/i)
  } finally { store.close() }
  const reopened = openStore(target)
  try {
    assert.equal(reopened.verify().documents, 2)
    assert.equal(reopened.list().total, 1)
    assert.equal(reopened.list({ collection: 'c' }).total, 1)
    const { version, ...prefs } = reopened.library()
    assert.deepEqual(prefs, library)
    const row = reopened.get(hot.id)
    assert.deepEqual(row.item, item)
    assert.notEqual(row.pdfPath, hot.paths.pdf)
    assert.deepEqual(readFileSync(row.pdfPath), hot.pdf)
    assert.equal(reopened.get(cold.id).bibliography.abstract, '摘要')
    assert.deepEqual(row.csl, hot.record.csl)
    const doc = reopened.read(hot.id)
    assert.deepEqual([doc.marks, doc.threads, doc.translation], [marks, threads, translation])
    assert.deepEqual([doc.content, doc.markdown, doc.outline], [content, markdown, hot.outline])
    assert.deepEqual(reopened.image(hot.id, 'fig/a b.jpg').bytes, image)
    assert.equal(reopened.search({ query: '仅在译文中' }).matched, 0)
    assert.equal(reopened.search({ query: '原文', collection: 'c' }).matched, 1)
    reopened.snapshot()
    reopened.rename(hot.id, '改过的名字.pdf', row.version)
    const copy = restoreStore(target, join(dirname(target), 'restored'))
    try {
      const tools = Object.fromEntries(createNextTools({ ...copy, all() { throw new Error('unexpected full scan') } }).map(t => [t.name, t]))
      const paper = hot.paths.markdown.replaceAll('\\', '/')
      const viaOld = await tools.Paper_read.execute({ action: 'meta', paper })
      assert.ok(viaOld.ok, viaOld.notice)
      assert.equal(viaOld.paper.documentId, hot.id)
      assert.equal(viaOld.paper.paper, '改过的名字.pdf')
      assert.equal(viaOld.paper.markdownPath, undefined)
      assert.equal((await tools.Paper_library.execute({ action: 'get', paper })).papers[0].documentId, hot.id)
      assert.equal((await tools.Paper_read.execute({ action: 'meta', paper: paper + '.wrong.md' })).ok, false)
      assert.equal(copy.catalogPage({}).items[0].legacyMarkdownKeys, undefined)
      const after = copy.read(hot.id)
      assert.deepEqual([after.markdown, after.translation, after.marks, after.threads], [markdown, translation, marks, threads])
      assert.deepEqual(copy.image(hot.id, 'fig/a b.jpg').bytes, image)
      assert.deepEqual(readFileSync(copy.get(hot.id).pdfPath), hot.pdf)
    } finally { copy.close() }
    assert.deepEqual(snapshot(source), before)
  } finally { reopened.close() }
})

test('legacy: archives obsolete stems and TeX analysis sidecars without modifying source', async () => {
  const { source, target } = fixture()
  const doc = paper(source, 1)
  state(source, [doc])
  const oldStem = 'Old title'
  const activeTex = join(doc.paths.dir, basename(doc.paths.markdown).replace(/\.md$/, '.tex-analysis.json'))
  const archived = [
    [oldStem + '.md', 'old markdown'],
    [oldStem + '.pdf', doc.pdf],
    [oldStem + '.reader.json', JSON.stringify({ schemaVersion: 1, marks: [{ id: 'old', blockId: 'p1', note: '旧批注' }] })],
    [oldStem + '.translation.json', JSON.stringify({ schemaVersion: 1, blocks: [{ id: 'p1', zh: '旧译文' }] })],
    [oldStem + '.tex-analysis.json', JSON.stringify({ schemaVersion: 1, source: 'arxiv', old: true })],
    [basename(activeTex), JSON.stringify({ schemaVersion: 1, source: 'arxiv', active: true })],
  ]
  for (const [name, data] of archived) put(join(doc.paths.dir, name), data)
  const before = snapshot(source)
  const report = await initializeStore(target, store => importLegacyBatched(source, store))
  assert.equal(report.documents, 1)
  assert.equal(report.archived, archived.length)
  assert.deepEqual(snapshot(source), before)
  const store = openStore(target)
  try {
    assert.equal(store.verify().documents, 1)
    const imported = store.read(doc.id)
    assert.equal(imported.markdown, doc.markdown)
    assert.deepEqual(imported.marks, [])
    assert.deepEqual(imported.translation.blocks, [])
    assert.equal(store.search({ query: 'Original' }).matched, 1)
  } finally { store.close() }
  for (const [name, data] of archived) {
    const path = join(target, 'legacy-archive', doc.id, name)
    assert.deepEqual(readFileSync(path), Buffer.isBuffer(data) ? data : Buffer.from(data))
  }
})

test('legacy: records already-missing images without dropping references', async () => {
  const { source, target } = fixture()
  const content = [{ type: 'text', page_idx: 0, text: 'Original' }, { type: 'image', img_path: 'images/missing.jpg', page_idx: 0 }]
  const doc = paper(source, 1, { content })
  state(source, [doc])
  const report = await initializeStore(target, store => importLegacyBatched(source, store))
  assert.equal(report.documents, 1)
  assert.equal(report.archived, 0)
  assert.equal(report.missingImages, 1)
  const store = openStore(target)
  try {
    assert.equal(store.verify().documents, 1)
    assert.deepEqual(store.read(doc.id).content, content)
  } finally { store.close() }
  const missing = JSON.parse(readFileSync(join(target, 'legacy-archive', doc.id, 'missing-images.json'), 'utf8'))
  assert.deepEqual(missing, ['images/missing.jpg'])
})

test('cold bibliography without any PDF migrates and restores without a fake blob or search hit', async () => {
  const { source, target } = fixture()
  const id = digest('citation'), record = { id, kind: 'bibliography', pdfName: '书目 - ' + id.slice(0, 12),
    pdfPath: '', title: 'No PDF', csl: { type: 'book', title: 'No PDF' } }
  await new PaperRepository(source).writeArchivedDocument(record)
  put(storePathsOf(source, record).item, normalizeItem({ tags: ['reading'] }))
  put(join(source, 'library.json'), normalizeLibrary({ collections: [{ id: 'group', name: 'Group', parentId: null, documentIds: [id] }] }))
  const before = snapshot(source), report = await initializeStore(target, store => importLegacyBatched(source, store))
  assert.deepEqual(snapshot(source), before)
  assert.equal(report.bibliographyOnly, 1)
  assert.equal(manage(['references', target]).groups.live.files, 0)
  const copy = restoreStore(target, join(dirname(target), 'copy'))
  try {
    assert.equal(copy.get(id).pdfPath, '')
    assert.equal(copy.read(id), null)
    assert.equal(copy.list({ tag: 'reading', collection: 'Group' }).total, 1)
    assert.deepEqual(copy.get(id).csl, record.csl)
    assert.equal(copy.search({ query: 'No PDF' }).matched, 0)
    assert.equal(copy.verify().documents, 1)
  } finally { copy.close() }
})

test('legacy: reject corruption and ambiguity before first add, including a bad last paper', () => {
  const { target } = fixture()
  const store = openStore(target)
  try {
    for (const [pattern, options, mutate] of [
      [/missing pdf/, { missingPdf: true }],
      [/SHA-256/, { pdf: 'changed' }],
      [/metadata/, { manifest: { metadata: null } }],
      [/unsupported manifest/, { manifest: { unknown: true } }],
      [/conflicting metadata/, { manifest: { metadata: { title: 'other' } } }],
      [/schemaVersion/, { manifest: { schemaVersion: 3 } }],
      [/invalid content/, { content: {} }],
      [/unsafe image/, { markdown: '![](../bad.png)' }],
      [/unsafe image/, { content: [{ img_path: '../escape.jpg' }] }],
      [/multiple manifests/, {}, p => put(join(p.dir, 'other.dsh-paper.json'), {})],
      [/multiple stems/, {}, p => put(join(p.dir, 'other.reader.json'), {})],
      [/unsupported asset/, {}, p => put(join(p.dir, basename(p.dir)), 'unknown')],
      [/ambiguous legacy root/, {}, (_, root) => put(join(root, 'LIBRARY.JSON'), { schemaVersion: 2 })],
      [/unsupported PDF location/, {}, (p, root) => {
        const id = basename(p.dir)
        put(join(root, 'archive', id.slice(0, 2), `${id}.json`), { id, pdfPath: join(root, basename(p.pdf)),
          artifact: { kind: 'sidecar', base: 'pdf-directory' } })
      }],
      [/invalid JSON/i, {}, p => put(p.reader, '{')],
      [/UTF-8/, {}, p => put(p.reader, Buffer.from([255]))],
      [/unsupported number/, {}, p => put(p.reader, '{"schemaVersion":1,"marks":[{"id":"m","x":1e999}]}')],
      [/invalid threads/, {}, p => put(p.discussion, { schemaVersion: 1, threads: {} })],
      [/duplicate blocks/, {}, p => put(p.translation, { schemaVersion: 1, blocks: [{ id: 'm' }, { id: 'm' }] })],
      [/lossy item/, {}, p => put(p.item, { schemaVersion: 1, tags: [1] })],
      [/duplicate JSON key/, {}, p => put(p.item, '{"schemaVersion":1,"tags":[],"t\\u0061gs":[]}')],
      [/link/, {}, p => linkSync(p.pdf, join(p.dir, 'hard.jpg'))],
      [/link|unsupported asset/, {}, (p, root) => symlinkSync(join(dirname(root), 'new'), join(p.dir, 'jump'), 'junction')],
      [/orphan asset/, {}, (_, root) => mkdirSync(join(root, 'library', 'a'.repeat(64)))],
      [/version 3/, {}, (_, root) => state(root, [], { version: 2 })],
      [/pending purge/, {}, (_, root) => state(root, [], { purgeTombstones: { id: {} } })],
      [/orphan collection/, {}, (_, root) => put(join(root, 'library.json'), { schemaVersion: 2,
        collections: [{ id: 'c', name: 'c', parentId: null, documentIds: ['missing'] }] })],
    ]) {
      const { source } = fixture()
      const first = paper(source, 1)
      const last = paper(source, 2, options)
      mutate?.(last.paths, source)
      if (!readdirSync(source).includes('state.json')) state(source, [first, last])
      assert.throws(() => importLegacy(source, store), pattern)
      store.assertEmpty()
    }
  } finally { store.close() }
})

test('legacy: report failures, reject overlap, nonempty preferences and writes lost at the target', () => {
  const { source, target } = fixture()
  const doc = paper(source, 1, { manifest: { schemaVersion: 1 } })
  state(source, [doc])
  put(join(source, 'library.json'), { schemaVersion: 1, categories: ['legacy'] })
  const store = openStore(target)
  try {
    assert.throws(() => importLegacy(source, { ...store, root: doc.paths.dir }), /overlap/)
    assert.throws(() => importLegacy(source, { ...store, root: dirname(source) }), /overlap/)
    const alias = join(dirname(source), 'via')
    symlinkSync(source, alias, 'junction')
    assert.throws(() => importLegacy(alias, store), /linked/)
    assert.throws(() => importLegacy(source, { ...store, add() { throw new Error('device full') } }), /incomplete.*device full/)
    assert.throws(() => importLegacy(source, { ...store, add() {}, setLibrary() {} }), /count mismatch/)
    assert.equal(importLegacy(source, store).documents, 1)
    assert.deepEqual(store.library().categories, ['legacy'])
  } finally { store.close() }
  const used = openStore(fixture().target)
  try {
    used.setLibrary({})
    assert.throws(() => importLegacy(source, used), /empty/i)
  } finally { used.close() }
})

test('legacy: drift after preflight is never reported as a successful import', () => {
  const { source, target } = fixture()
  const doc = paper(source, 1)
  state(source, [doc])
  const store = openStore(target)
  try {
    const result = () => importLegacy(source, { ...store, add(input) {
      store.add(input)
      put(doc.paths.reader, { schemaVersion: 1, marks: [] })
    } })
    assert.throws(result, /incomplete.*source changed/)
    assert.throws(() => importLegacy(source, store), /empty/i)
  } finally { store.close() }
})

test('streamed PDF import measures bytes, retains no PDF buffer and rejects a changed receipt', async () => {
  const { source, target } = fixture()
  const doc = paper(source, 33, { body: 'x'.repeat(200000) })
  state(source, [doc])
  const receipt = {}
  const report = await initializeStore(target, store => importLegacyBatched(source, {
    ...store, async addBatch(inputs) {
      assert.equal(Buffer.isBuffer(inputs[0].pdf), false)
      await store.addBatch(inputs)
    }
  }), receipt)
  assert.equal(report.capacity.pdfBytes, doc.pdf.length)
  assert(report.capacity.inputBytes > doc.pdf.length)
  assert(report.capacity.estimatedBytes > report.capacity.inputBytes)
  const store = openStore(target)
  try {
    const path = store.get(doc.id).pdfPath
    assert.deepEqual(readFileSync(path), doc.pdf)
    writeFileSync(path, 'changed')
    assert.throws(() => store.verify(receipt), /checksum mismatch/)
    assert.deepEqual(readFileSync(doc.paths.pdf), doc.pdf)
  } finally { store.close() }
})

test('batched management import: wait for activation, preserve bytes and replay multiple batches', async () => {
  const { source } = fixture()
  const target = join(dirname(source), 'destination')
  const docs = Array.from({ length: 33 }, (_, i) => paper(source, i))
  state(source, docs)
  const before = snapshot(source)
  const writing = manage(['import', source, target])
  assert.throws(() => openStore(target), /complete/)
  assert.equal((await writing).documents, 33)
  assert.deepEqual(snapshot(source), before)
  const store = openStore(target)
  try {
    assert.equal(store.get(docs[31].id).version, 1)
    assert.equal(store.get(docs[32].id).version, 2)
    assert.equal(store.sync(), 0)
    assert.equal(store.search({ query: 'Original' }).matched, 33)
  } finally { store.close() }
  const recovered = restoreStore(target, join(dirname(source), 'recovered'))
  try {
    assert.equal(recovered.verify().documents, 33)
    for (const doc of docs) assert.deepEqual(readFileSync(recovered.get(doc.id).pdfPath), doc.pdf)
  } finally { recovered.close() }
})

test('batched import reports only durable batches, rejects changed sources and hides partial targets', async () => {
  const { source, target } = fixture()
  const docs = Array.from({ length: 33 }, (_, i) => paper(source, i))
  state(source, docs)
  let calls = 0
  await assert.rejects(initializeStore(target, s => importLegacyBatched(source, {
    ...s, async addBatch(batch) {
      if (++calls === 2) throw new Error('device full')
      await s.addBatch(batch)
    },
  })), /32[/]33 acknowledged.*device full/)
  assert.throws(() => openStore(target), /complete/)
  const changed = join(dirname(source), 'changed')
  await assert.rejects(initializeStore(changed, s => importLegacyBatched(source, {
    ...s, async addBatch(batch) {
      await s.addBatch(batch)
      if (batch.length === 1) put(docs[0].paths.reader, { schemaVersion: 1, marks: [] })
    },
  })), /source changed/)
  assert.throws(() => openStore(changed), /complete/)
})

test('batched import uses measured source bytes before loading the next paper', async () => {
  const { source, target } = fixture()
  const docs = [paper(source, 1), paper(source, 2), paper(source, 3)]
  put(join(docs[1].paths.dir, 'large.jpg'), Buffer.alloc(16 * 1024 * 1024))
  state(source, docs)
  const store = openStore(target)
  const sizes = []
  try {
    const report = await importLegacyBatched(source, { ...store, async addBatch(inputs) {
      sizes.push(inputs.length)
      await store.addBatch(inputs)
    } })
    assert.deepEqual(sizes, [1, 1, 1])
    assert.equal(report.images, 1)
    assert.equal(store.verify().documents, 3)
  } finally { store.close() }
})
