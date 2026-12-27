import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { METADATA_ACTIONS, runMetadata } from '../lib/next-metadata.js'

const base = fileURLToPath(new URL('../.tmp/', import.meta.url))
mkdirSync(base, { recursive: true })
const temp = () => mkdtempSync(join(base, 'next-metadata-'))
const now = '2026-12-26T10:00:00.000Z'
const source = { provider: 'crossref', identifier: '10.1234/ref', url: 'https://api.crossref.org/works/10.1234/ref' }
const forbidden = new Set(['id', 'documentId', 'pdfName', 'pdfPath', 'markdownPath', 'outlinePath', 'contentPath',
  'manifestPath', 'artifact', 'available', 'readable', 'version', '__proto__', 'constructor', 'prototype'])

// Deliberately small in-memory store with the same optimistic catalog contract as next-store.
// It also enforces reserved-field rules and stages all row edits before publishing any of them.
class CatalogStore {
  constructor(rows, { root = join(base, 'metadata-mock-root') } = {}) {
    this.root = root
    this.rows = new Map(rows.map(row => [row.id, structuredClone(row)]))
    this.state = { version: 20, sort: 'added', collections: [] }
    this.calls = []
    this.seq = 100
    this.onUpdate = null
  }
  library() { return structuredClone(this.state) }
  get(id) { const row = this.rows.get(id); return row ? structuredClone(row) : undefined }
  all() { return [...this.rows.values()].map(row => structuredClone(row)) }
  updateCatalog(request) {
    this.calls.push(structuredClone(request))
    if (this.onUpdate) this.onUpdate(request)
    if (!Array.isArray(request.rows) || request.rows.length === 0) throw new Error('Invalid empty catalog update')
    const seq = ++this.seq, staged = new Map()
    for (const { id, expected, changes } of request.rows) {
      const row = this.rows.get(id)
      if (!row) throw new Error('Unknown row: ' + id)
      if (row.version !== expected) throw new Error('Storage version conflict; reload')
      const next = staged.get(id) ?? structuredClone(row)
      for (const [key, value] of Object.entries(changes ?? {})) {
        if (forbidden.has(key)) throw new Error('Reserved catalog field: ' + key)
        if (key === 'item') next.item = value
        else if (value === null) delete next[key]
        else next[key] = structuredClone(value)
      }
      next.version = seq
      staged.set(id, next)
    }
    for (const [id, row] of staged) this.rows.set(id, row)
    return seq
  }
}

const ID_A = 'a'.repeat(64)
const ID_B = 'b'.repeat(64)
const ID_C = 'c'.repeat(64)
function row(id = ID_A, extra = {}) {
  return { id, documentId: id, pdfName: 'paper.pdf', version: 4,
    title: 'Original Title', authors: ['Original Author'], year: '2020',
    bibliography: { itemType: 'article-journal', publicationTitle: 'Journal', volume: '1' },
    item: { tags: ['keep-tag'], status: 'unread' }, metadataSources: {}, clearedMetadata: [], keptMetadata: {},
    ...extra }
}

test('METADATA_ACTIONS and manual metadata preserve field, clearing and provenance semantics', async () => {
  assert.ok(Object.isFrozen(METADATA_ACTIONS))
  assert.deepEqual(METADATA_ACTIONS, ['metadata', 'bind', 'rebind', 'unbind'])
  const store = new CatalogStore([row(ID_A, {
    volume: 'stale-flat-value',
    clearedMetadata: ['volume'],
    metadataSources: { pages: { provider: 'crossref', identifier: 'pages-ref', checkedAt: 'old' } },
    keptMetadata: { pages: { value: '1-2', provider: 'crossref' }, year: { value: '2020', provider: 'crossref' } },
  })])
  const original = store.get(ID_A)
  const out = await runMetadata(store, { action: 'metadata', documentId: ID_A,
    fields: { title: '  New Title  ', authors: [' Ada Lovelace ', ' Grace Hopper '], year: '',
      doi: ' 10.1234/new ', publisher: '  Press ', abstract: '', volume: ' 2 ' } }, { now: () => now })
  assert.equal(out.ok, true)
  assert.equal(out.notice, '书目元数据已保存。')
  assert.equal(out.metadata.title, 'New Title')
  assert.deepEqual(out.metadata.authors, ['Ada Lovelace', 'Grace Hopper'])
  assert.equal(out.metadata.year, '')
  assert.equal(out.metadata.bibliography.doi, '10.1234/new')
  assert.equal(out.metadata.bibliography.publisher, 'Press')
  assert.equal(out.metadata.bibliography.abstract, '')
  assert.equal(out.metadata.bibliography.volume, '2')
  assert.equal(out.metadata.bibliography.modifiedAt, now)
  assert.deepEqual(out.bibliography, out.metadata.bibliography)
  assert.deepEqual(out.metadata.clearedMetadata, ['year', 'abstract'])
  assert.equal(out.metadata.metadataSources.title.provider, 'manual')
  assert.equal(out.metadata.metadataSources.year.checkedAt, now)
  assert.equal(out.metadata.metadataSources.pages.provider, 'crossref')
  assert.equal(store.calls.length, 1)
  const request = store.calls[0]
  assert.equal(request.rows.length, 1)
  assert.equal(request.rows[0].id, ID_A)
  assert.equal(request.rows[0].expected, 4)
  const changes = request.rows[0].changes
  assert.equal(changes.volume, null, 'stale flat bibliographic value is removed')
  assert.equal(changes.bibliography.volume, '2')
  assert.deepEqual(changes.keptMetadata, { pages: { value: '1-2', provider: 'crossref' } })
  for (const key of Object.keys(changes)) assert.equal(forbidden.has(key), false)
  const saved = store.get(ID_A)
  assert.equal(saved.version, store.seq)
  assert.equal(Object.hasOwn(saved, 'volume'), false)
  assert.deepEqual(saved.item, original.item)
  assert.equal(saved.metadataSources.pages.provider, 'crossref')
  assert.equal(saved.metadataSources.doi.checkedAt, now)
  // A second edit clears title/year and authors=[] while retaining the untouched item.
  const cleared = await runMetadata(store, { action: 'metadata', documentIds: [ID_A],
    fields: { title: '', authors: [], year: '' } }, { now: () => now })
  assert.equal(cleared.metadata.title, '')
  assert.deepEqual(cleared.metadata.authors, [])
  assert.equal(cleared.metadata.year, '')
  assert.deepEqual(new Set(cleared.metadata.clearedMetadata), new Set(['abstract', 'title', 'authors', 'year']))
  assert.deepEqual(store.get(ID_A).item, original.item)
  assert.equal(store.calls.length, 2)
  assert.equal(store.calls[1].rows[0].expected, store.get(ID_A).version - 1)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, fields: { id: 'x' } }), /不支持的元数据字段/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, fields: { authors: ['ok', ' '] } }), /authors/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, fields: { title: 'x' }, enrich: true }), /enrich 与 fields/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, fields: { title: 'x' }, identifier: '10.1234/x' }), /identifier 需要 enrich=true/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: 'f'.repeat(64), fields: { title: 'x' } }), /论文不存在/)
  await assert.rejects(() => runMetadata(store, { action: 'unknown' }), /不认识的元数据动作/)
  assert.equal(store.calls.length, 2)
})

test('enrich preview reports conflicts, protected values and kept facts without writing', async () => {
  const store = new CatalogStore([row(ID_A, {
    bibliography: { itemType: 'article-journal', publicationTitle: 'Original Journal', volume: '', doi: '10.1234/original' },
    metadataSources: { pages: { provider: 'crossref', identifier: 'pages-ref' }, volume: { provider: 'manual', checkedAt: 'manual-time' } },
    clearedMetadata: ['abstract'], keptMetadata: { pages: { value: '1-2', provider: 'crossref', keptAt: 'old' } },
  })])
  const calls = []
  const metadataResolver = {
    async resolve(record, query) {
      calls.push({ record, query })
      return { fields: { title: 'A Completely Different Title', publisher: 'New Press', volume: '9', abstract: 'Ignored',
        pages: '1-2', issue: '7' }, sources: [source], warnings: ['one note'], identifier: { type: 'doi', id: '10.1234/original' } }
    },
  }
  const out = await runMetadata(store, { action: 'metadata', documentId: ID_A, enrich: true, keep: undefined,
    identifier: '10.1234/unused' }, { metadataResolver })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].record.title, 'Original Title')
  assert.deepEqual(calls[0].query, { identifier: '10.1234/unused', search: true })
  assert.equal(store.calls.length, 0)
  assert.equal(Object.hasOwn(out, 'metadata'), false)
  assert.equal(out.ok, true)
  const plan = out.enrichment
  assert.equal(plan.dryRun, true)
  assert.equal(plan.status, 'ready')
  assert.deepEqual(plan.fields, { publisher: 'New Press', issue: '7' })
  assert.deepEqual(plan.conflicts, [{ field: 'title', current: 'Original Title', proposed: 'A Completely Different Title' }])
  assert.deepEqual(plan.protected, ['volume', 'abstract'])
  assert.deepEqual(plan.sources, [source])
  assert.deepEqual(plan.warnings, ['one note'])
  assert.deepEqual(plan.identifier, undefined)
  assert.equal(plan.queryIdentifier, '10.1234/original')
  assert.equal(plan.queryIdentifierType, 'doi')
  assert.equal(plan.proposed.publisher, 'New Press')
  assert.match(out.notice, /预览：可补全 2 个字段/)
  assert.match(out.notice, /one note/)
  assert.equal(store.get(ID_A).version, 4)
})

test('enrich save re-reads version, records provenance and keeps explicit clears', async () => {
  const store = new CatalogStore([row(ID_A, {
    bibliography: { itemType: '', publicationTitle: '', volume: '', abstract: '' },
    metadataSources: { pages: { provider: 'crossref', identifier: 'pages-ref' } }, clearedMetadata: ['abstract'],
  })])
  const metadataResolver = {
    async resolve() {
      return { fields: { publisher: 'New Press', volume: '9', abstract: 'Ignored', itemType: 'article-journal',
        publicationTitle: 'New Journal', repository: 'arXiv', archiveId: '2401.12345' }, sources: [
        { provider: 'crossref', identifier: '10.1234/ref', url: 'https://api.crossref.org/works/10.1234/ref' },
        { provider: 'arxiv', identifier: '2401.12345', url: 'https://arxiv.org/abs/2401.12345' },
      ] }
    },
  }
  const out = await runMetadata(store, { action: 'metadata', documentId: ID_A, enrich: true, dryRun: false },
    { metadataResolver, now: () => now })
  const plan = out.enrichment
  assert.equal(plan.dryRun, false)
  assert.equal(plan.status, 'ready')
  assert.deepEqual(plan.protected, ['abstract'])
  assert.deepEqual(Object.keys(plan.fields).sort(), ['archiveId', 'itemType', 'publicationTitle', 'publisher', 'repository', 'volume'])
  assert.equal(store.calls.length, 1)
  const update = store.calls[0]
  assert.equal(update.rows[0].expected, 4)
  const saved = store.get(ID_A)
  assert.equal(saved.version, store.seq)
  assert.equal(saved.bibliography.publisher, 'New Press')
  assert.equal(saved.bibliography.volume, '9')
  assert.equal(saved.bibliography.abstract, '')
  assert.equal(saved.bibliography.publicationTitle, 'New Journal')
  assert.equal(saved.bibliography.modifiedAt, now)
  assert.deepEqual(saved.clearedMetadata, ['abstract'])
  assert.equal(saved.metadataSources.publisher.provider, 'crossref')
  assert.equal(saved.metadataSources.publisher.checkedAt, now)
  assert.equal(saved.metadataSources.repository.provider, 'arxiv')
  assert.equal(saved.metadataSources.repository.url, 'https://arxiv.org/abs/2401.12345')
  assert.equal(saved.metadataSources.archiveId.provider, 'arxiv')
  assert.equal(saved.metadataSources.pages.provider, 'crossref')
  assert.equal(out.metadata.bibliography.publisher, 'New Press')
  assert.equal(out.metadata.metadataSources.publisher.checkedAt, now)
  assert.match(out.notice, /已补全 6 个字段/)
  assert.deepEqual(saved.item, row(ID_A).item)
})

test('enrich never writes version conflicts or candidate searches, even with dryRun=false', async () => {
  const rowConflict = row(ID_A, { bibliography: { itemType: 'article-journal', publicationTitle: 'Journal', volume: '' } })
  const store = new CatalogStore([rowConflict])
  let mode = 'version'
  const metadataResolver = {
    async resolve() {
      return mode === 'version'
        ? { fields: { itemType: 'preprint', publicationTitle: 'arXiv', volume: '9', year: '2024' }, sources: [source] }
        : { fields: {}, sources: [], candidates: [{ identifier: '10.1234/candidate', title: 'Candidate', source: 'crossref', match: 'similar' }] }
    },
  }
  const conflict = await runMetadata(store, { action: 'metadata', documentId: ID_A, enrich: true, dryRun: false }, { metadataResolver })
  assert.equal(conflict.enrichment.status, 'version-conflict')
  assert.equal(conflict.enrichment.dryRun, false)
  assert.deepEqual(conflict.enrichment.fields, {})
  assert.deepEqual(conflict.enrichment.conflicts.map(item => item.field), ['itemType', 'publicationTitle', 'year'])
  assert.match(conflict.notice, /出版年份或版本冲突/)
  assert.equal(conflict.metadata.title, 'Original Title')
  assert.equal(store.calls.length, 0)
  mode = 'candidates'
  const candidates = await runMetadata(store, { action: 'metadata', documentId: ID_A, enrich: true, dryRun: true }, { metadataResolver })
  assert.equal(candidates.enrichment.status, 'candidates')
  assert.deepEqual(candidates.enrichment.fields, {})
  assert.equal(candidates.enrichment.candidates[0].identifier, '10.1234/candidate')
  assert.match(candidates.notice, /尚未确定论文标识/)
  assert.equal(store.calls.length, 0)
  assert.equal(store.get(ID_A).version, 4)
})

test('enrich skips invalid source fields and reports warnings; stale lookup rejects save', async () => {
  const store = new CatalogStore([row(ID_A)])
  const tooManyAuthors = Array.from({ length: 501 }, (_, index) => 'Author ' + index)
  const badResolver = { async resolve() {
    return { fields: { authors: tooManyAuthors, title: 123, unknownField: 'ignored', publisher: 'Valid Press' }, sources: [source] }
  } }
  const preview = await runMetadata(store, { action: 'metadata', documentId: ID_A, enrich: true }, { metadataResolver: badResolver })
  assert.equal(preview.enrichment.status, 'ready')
  assert.deepEqual(preview.enrichment.fields, { publisher: 'Valid Press' })
  assert.deepEqual(preview.enrichment.protected, ['authors', 'title', 'unknownField'])
  assert.equal(preview.enrichment.warnings.length, 3)
  assert.match(preview.enrichment.warnings[0], /超过 500 人上限/)
  assert.match(preview.enrichment.warnings[1], /校验未通过/)
  assert.equal(store.calls.length, 0)
  const staleResolver = { async resolve() {
    store.rows.get(ID_A).version += 1
    return { fields: { publisher: 'Valid Press' }, sources: [source] }
  } }
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, enrich: true, dryRun: false },
    { metadataResolver: staleResolver }), /查询期间论文元数据已改变/)
  assert.equal(store.calls.length, 0)
  assert.equal(store.get(ID_A).bibliography.publisher, undefined)
})

test('keep records source-values with provenance, skips empty values and leaves conflicts untouched', async () => {
  const store = new CatalogStore([row(ID_A, { keptMetadata: { pages: { value: '1-2', provider: 'crossref' } } })])
  const queries = []
  const metadataResolver = { async resolve(record, query) {
    queries.push(query)
    return { fields: { year: '2024', publisher: 'Press', abstract: '' }, sources: [source],
      identifier: { type: 'doi', id: '10.1234/ref' } }
  } }
  const kept = await runMetadata(store, { action: 'metadata', documentId: ID_A, keep: ['year', 'publisher', 'abstract'],
    identifier: '10.1234/ref' }, { metadataResolver, now: () => now })
  assert.equal(kept.ok, true)
  assert.deepEqual(kept.kept, ['year', 'publisher'])
  assert.match(kept.notice, /已记下保留 year、publisher/)
  assert.deepEqual(queries, [{ identifier: '10.1234/ref' }])
  assert.equal(store.calls.length, 1)
  assert.equal(store.calls[0].rows[0].expected, 4)
  assert.deepEqual(store.calls[0].rows[0].changes, { keptMetadata: {
    pages: { value: '1-2', provider: 'crossref' },
    year: { value: '2024', provider: 'crossref', identifier: '10.1234/ref', keptAt: now },
    publisher: { value: 'Press', provider: 'crossref', identifier: '10.1234/ref', keptAt: now },
  } })
  const saved = store.get(ID_A)
  assert.equal(saved.year, '2020')
  assert.equal(saved.bibliography.publisher, undefined)
  assert.equal(saved.bibliography.modifiedAt, undefined)
  const emptyResolver = { async resolve() { return { fields: {}, sources: [], identifier: { type: 'doi', id: '10.1234/ref' } } } }
  const none = await runMetadata(store, { action: 'metadata', documentId: ID_A, keep: ['year'] }, { metadataResolver: emptyResolver })
  assert.equal(none.ok, false)
  assert.deepEqual(none.kept, [])
  assert.match(none.notice, /没有可对照的「保留」可记/)
  assert.equal(store.calls.length, 1)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, keep: [] }, { metadataResolver }), /keep 必须/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, keep: ['unknown'] }, { metadataResolver }), /keep 必须/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: ID_A, keep: ['year'], fields: { title: 'x' } }, { metadataResolver }), /keep 与 fields/)
  assert.equal(store.calls.length, 1)
})

function pdfBytes(label) { return Buffer.from('%PDF-1.6\n' + label + '\n') }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }
function treeSnapshot(root) {
  const entries = []
  const visit = (dir, prefix = '') => {
    const items = readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    for (const entry of items) {
      const full = join(dir, entry.name), rel = (prefix === '' ? '' : prefix + '/') + entry.name
      const info = statSync(full)
      if (entry.isDirectory()) { entries.push({ path: rel, type: 'dir', mtimeMs: info.mtimeMs }); visit(full, rel) }
      else entries.push({ path: rel, type: entry.isFile() ? 'file' : 'other', mtimeMs: info.mtimeMs,
        ...(entry.isFile() ? { bytes: readFileSync(full).toString('base64') } : {}) })
    }
  }
  visit(root)
  return entries
}
const linkType = process.platform === 'win32' ? 'junction' : 'dir'

test('bind scans, previews, then binds once; originals and item data remain untouched', async () => {
  const work = temp(), papers = join(work, 'papers'), storeRoot = join(work, 'store-root')
  mkdirSync(join(papers, 'nested'), { recursive: true })
  mkdirSync(storeRoot)
  const one = pdfBytes('paper one'), two = pdfBytes('paper two'), unknownPdf = pdfBytes('not in library')
  const idOne = sha256(one), idTwo = sha256(two), idMissing = sha256(pdfBytes('record without disk file'))
  writeFileSync(join(papers, 'a.pdf'), one)
  writeFileSync(join(papers, 'b.PDF'), two)
  writeFileSync(join(papers, 'copy.pdf'), one)
  writeFileSync(join(papers, 'unknown.pdf'), unknownPdf)
  writeFileSync(join(papers, 'nested', 'd.pdf'), pdfBytes('nested unknown'))
  writeFileSync(join(papers, 'notes.txt'), 'not a PDF')
  const store = new CatalogStore([
    row(idOne, { pdfName: 'one.pdf', title: 'One' }),
    row(idTwo, { pdfName: 'two.PDF', title: 'Two' }),
    row(idMissing, { pdfName: 'three.pdf', title: 'Three' }),
  ], { root: storeRoot })
  const before = treeSnapshot(papers)
  const expectedBound = [
    { documentId: idOne, pdfName: 'one.pdf', sourceDir: resolve(papers) },
    { documentId: idTwo, pdfName: 'two.PDF', sourceDir: resolve(papers) },
  ]
  const expectedUnknown = [join(papers, 'nested', 'd.pdf'), join(papers, 'unknown.pdf')]
  const preview = await runMetadata(store, { action: 'bind', dir: papers, dryRun: true })
  assert.equal(preview.ok, true)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.scanned, 5)
  assert.equal(preview.already, 0)
  assert.deepEqual(preview.bound, expectedBound)
  assert.deepEqual(preview.unknown, expectedUnknown)
  assert.deepEqual(preview.failures, [])
  assert.equal(Object.hasOwn(preview, 'unboundCount'), false)
  assert.equal(store.calls.length, 0)
  assert.equal(store.get(idOne).version, 4)
  assert.deepEqual(treeSnapshot(papers), before)
  const actual = await runMetadata(store, { action: 'bind', dir: papers, dryRun: false })
  assert.equal(actual.ok, true)
  assert.equal(Object.hasOwn(actual, 'dryRun'), false)
  assert.equal(actual.scanned, 5)
  assert.deepEqual(actual.bound, expectedBound)
  assert.deepEqual(actual.unknown, expectedUnknown)
  assert.equal(actual.unboundCount, 1)
  assert.equal(store.calls.length, 1)
  const payload = store.calls[0]
  assert.equal(payload.rows.length, 2)
  assert.deepEqual(payload.rows.map(entry => [entry.id, entry.expected]), [[idOne, 4], [idTwo, 4]])
  assert.deepEqual(payload.rows[0].changes, { sourceDir: resolve(papers), sourcePdfPath: join(papers, 'a.pdf') })
  assert.deepEqual(payload.rows[1].changes, { sourceDir: resolve(papers), sourcePdfPath: join(papers, 'b.PDF') })
  for (const entry of payload.rows) for (const key of Object.keys(entry.changes)) assert.equal(forbidden.has(key), false)
  assert.equal(store.get(idOne).version, store.seq)
  assert.equal(store.get(idTwo).version, store.seq)
  assert.equal(store.get(idOne).sourceDir, resolve(papers))
  assert.equal(store.get(idOne).sourcePdfPath, join(papers, 'a.pdf'))
  assert.equal(store.get(idTwo).sourcePdfPath, join(papers, 'b.PDF'))
  assert.deepEqual(store.get(idOne).item, row(idOne).item)
  assert.equal(store.get(idMissing).sourceDir, undefined)
  assert.deepEqual(treeSnapshot(papers), before)
  const again = await runMetadata(store, { action: 'bind', dir: papers })
  assert.equal(again.already, 2)
  assert.equal(again.scanned, 5)
  assert.deepEqual(again.bound, [])
  assert.equal(again.unboundCount, 1)
  assert.equal(store.calls.length, 1)
  await assert.rejects(() => runMetadata(store, { action: 'bind', dir: 'relative/folder' }), /dir 必须是绝对路径/)
  await assert.rejects(() => runMetadata(store, { action: 'bind', dir: '  \n ' }), /需要 dir/)
  assert.equal(store.calls.length, 1)
})

test('bind rejects the whole catalog batch when any observed row version is stale', async () => {
  const work = temp(), papers = join(work, 'papers'), storeRoot = join(work, 'store-root')
  mkdirSync(papers, { recursive: true }); mkdirSync(storeRoot)
  const one = pdfBytes('one'), two = pdfBytes('two'), idOne = sha256(one), idTwo = sha256(two)
  writeFileSync(join(papers, 'one.pdf'), one); writeFileSync(join(papers, 'two.pdf'), two)
  const store = new CatalogStore([row(idOne), row(idTwo)], { root: storeRoot })
  const before = treeSnapshot(papers)
  store.onUpdate = () => { store.rows.get(idTwo).version += 1 }
  await assert.rejects(() => runMetadata(store, { action: 'bind', dir: papers, dryRun: false }), /Storage version conflict/)
  assert.equal(store.calls.length, 1)
  assert.equal(store.calls[0].rows.length, 2)
  assert.equal(store.get(idOne).version, 4)
  assert.equal(store.get(idOne).sourceDir, undefined)
  assert.equal(store.get(idTwo).version, 5)
  assert.equal(store.get(idTwo).sourceDir, undefined)
  assert.deepEqual(treeSnapshot(papers), before)
})

test('bind and rebind guard store.root and options.legacy before scanning and for every result, including real junctions', async () => {
  const work = temp(), storeRoot = join(work, 'store-real'), legacy = join(work, 'legacy-real'), allowed = join(work, 'allowed')
  for (const dir of [storeRoot, legacy, allowed]) mkdirSync(dir, { recursive: true })
  const secret = pdfBytes('runtime private file'), old = pdfBytes('legacy private file'), allowedPdf = pdfBytes('allowed pdf')
  writeFileSync(join(storeRoot, 'private.pdf'), secret)
  writeFileSync(join(legacy, 'old.pdf'), old)
  writeFileSync(join(allowed, 'good.pdf'), allowedPdf)
  const viaStore = join(work, 'via-store'), viaLegacy = join(work, 'via-legacy')
  symlinkSync(storeRoot, viaStore, linkType)
  symlinkSync(legacy, viaLegacy, linkType)
  const idAllowed = sha256(allowedPdf), store = new CatalogStore([row(sha256(secret)), row(sha256(old)), row(idAllowed, { pdfName: 'good.pdf' })], { root: storeRoot })
  const forbiddenDirs = [storeRoot, legacy, viaStore, viaLegacy]
  let scanCalls = 0, inspectCalls = 0
  const readOnlyStubs = {
    async scanFolder() { scanCalls++; throw new Error('forbidden directory must not be scanned') },
    async inspectPdf() { inspectCalls++; throw new Error('forbidden path must not be inspected') },
  }
  for (const dir of forbiddenDirs) {
    const result = await runMetadata(store, { action: 'bind', dir }, { ...readOnlyStubs, legacy })
    assert.equal(result.ok, true)
    assert.deepEqual(result.bound, [])
    assert.equal(result.failures.length, 1)
    assert.match(result.failures[0], /不能记成论文的源目录/)
  }
  assert.equal(scanCalls, 0)
  assert.equal(inspectCalls, 0)
  assert.equal(store.calls.length, 0)
  const allowedPath = join(allowed, 'good.pdf')
  const returned = [join(storeRoot, 'private.pdf'), join(legacy, 'old.pdf'), join(viaStore, 'private.pdf'), join(viaLegacy, 'old.pdf'), allowedPath]
  const inspected = []
  const scanned = []
  const result = await runMetadata(store, { action: 'bind', dir: allowed }, { legacy,
    async scanFolder(dir) { scanned.push(dir); return { pdfs: returned, unreadable: [] } },
    async inspectPdf(path) { inspected.push(path); if (path !== allowedPath) throw new Error('forbidden path inspected'); return { hash: idAllowed } },
  })
  assert.equal(result.scanned, 5)
  assert.deepEqual(scanned, [allowed])
  assert.deepEqual(inspected, [allowedPath])
  assert.equal(result.failures.length, 4)
  assert.ok(result.failures.every(message => /不能记成论文的源目录/.test(message)))
  assert.deepEqual(result.bound, [{ documentId: idAllowed, pdfName: 'good.pdf', sourceDir: resolve(allowed) }])
  assert.equal(store.calls.length, 1)
  assert.deepEqual(store.calls[0].rows.map(entry => entry.id), [idAllowed])
  assert.equal(store.get(idAllowed).sourceDir, resolve(allowed))
  assert.equal(store.get(sha256(secret)).sourceDir, undefined)
  assert.equal(store.get(sha256(old)).sourceDir, undefined)
  for (const dir of forbiddenDirs) {
    await assert.rejects(() => runMetadata(store, { action: 'rebind', documentId: idAllowed, dir, dryRun: true },
      { ...readOnlyStubs, legacy }), /不能记成论文的源目录/)
  }
  assert.equal(scanCalls, 0)
  assert.equal(inspectCalls, 0)
  assert.equal(store.calls.length, 1)
  const rebindTarget = join(work, 'rebind-target')
  mkdirSync(rebindTarget)
  const probed = []
  const probe = await runMetadata(store, { action: 'rebind', documentId: idAllowed, dir: rebindTarget, dryRun: true }, { legacy,
    async scanFolder(dir) { assert.equal(dir, rebindTarget); return { pdfs: [join(viaStore, 'private.pdf'), join(viaLegacy, 'old.pdf'), allowedPath] } },
    async inspectPdf(path) { probed.push(path); return { hash: idAllowed } },
  })
  assert.deepEqual(probed, [allowedPath], 'rebind content probe never reads a scanner result under a guarded root')
  assert.match(probe.notice, /内容与库记录一致/)
  assert.equal(probe.dryRun, true)
  assert.equal(store.calls.length, 1)
})

test('rebind and unbind honor dryRun, validate folders and never alter user files', async () => {
  const work = temp(), storeRoot = join(work, 'store-root'), oldDir = join(work, 'old'), different = join(work, 'different'), same = join(work, 'same'), empty = join(work, 'empty')
  for (const dir of [storeRoot, oldDir, different, same, empty]) mkdirSync(dir, { recursive: true })
  mkdirSync(join(storeRoot, 'nested'))
  const original = pdfBytes('original version'), replacement = pdfBytes('published replacement')
  const id = sha256(original)
  writeFileSync(join(oldDir, 'original.pdf'), original)
  writeFileSync(join(different, 'replacement.pdf'), replacement)
  writeFileSync(join(same, 'renamed.pdf'), original)
  const store = new CatalogStore([row(id, { sourceDir: oldDir, sourcePdfPath: join(oldDir, 'original.pdf'),
    bibliography: { publicationTitle: 'Journal', volume: '1' } })], { root: storeRoot })
  const snapshots = [oldDir, different, same, empty].map(dir => [dir, treeSnapshot(dir)])
  const originalRow = store.get(id)
  const preview = await runMetadata(store, { action: 'rebind', documentId: id, dir: different, dryRun: true })
  assert.equal(preview.ok, true)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.sourceDir, different)
  assert.match(preview.notice, /预演，未写记录.*将把源目录指到/)
  assert.match(preview.notice, /与库记录内容不同/)
  assert.equal(store.calls.length, 0)
  assert.deepEqual(store.get(id), originalRow)
  assert.deepEqual(treeSnapshot(different), snapshots[1][1])
  const changed = await runMetadata(store, { action: 'rebind', documentId: id, dir: different, dryRun: false })
  assert.equal(changed.ok, true)
  assert.equal(Object.hasOwn(changed, 'dryRun'), false)
  assert.equal(changed.sourceDir, different)
  assert.match(changed.notice, /^已把源目录指到 /)
  assert.match(changed.notice, /与库记录内容不同/)
  assert.equal(store.calls.length, 1)
  assert.equal(store.calls[0].rows[0].expected, 4)
  assert.deepEqual(store.calls[0].rows[0].changes, { sourceDir: different, sourcePdfPath: null })
  let saved = store.get(id)
  assert.equal(saved.sourceDir, different)
  assert.equal(Object.hasOwn(saved, 'sourcePdfPath'), false)
  assert.deepEqual(saved.item, originalRow.item)
  assert.equal(saved.bibliography.publicationTitle, 'Journal')
  assert.equal(saved.version, store.seq)
  const matching = await runMetadata(store, { action: 'rebind', documentId: id, dir: same, dryRun: false })
  assert.equal(matching.ok, true)
  assert.equal(matching.sourceDir, same)
  assert.match(matching.notice, /^已把源目录指到 /)
  assert.match(matching.notice, /内容与库记录一致/)
  assert.equal(store.calls.length, 2)
  assert.equal(store.calls[1].rows[0].expected, saved.version)
  saved = store.get(id)
  assert.equal(saved.sourceDir, same)
  const emptyPreview = await runMetadata(store, { action: 'rebind', documentId: id, dir: empty, dryRun: true })
  assert.match(emptyPreview.notice, /没有 PDF/)
  assert.equal(emptyPreview.dryRun, true)
  assert.equal(store.calls.length, 2)
  await assert.rejects(() => runMetadata(store, { action: 'rebind', documentId: id, dir: 'relative' }), /必须是绝对路径/)
  await assert.rejects(() => runMetadata(store, { action: 'rebind', documentId: id, dir: join(work, 'missing') }), /不存在或不是目录/)
  await assert.rejects(() => runMetadata(store, { action: 'rebind', documentId: id, dir: join(different, 'replacement.pdf') }), /不存在或不是目录/)
  await assert.rejects(() => runMetadata(store, { action: 'rebind', documentId: id, dir: storeRoot }), /不能记成论文的源目录/)
  await assert.rejects(() => runMetadata(store, { action: 'rebind', documentId: id, dir: join(storeRoot, 'nested') }), /不能记成论文的源目录/)
  assert.equal(store.calls.length, 2)
  const unbindPreview = await runMetadata(store, { action: 'unbind', documentId: id, dryRun: true })
  assert.equal(unbindPreview.dryRun, true)
  assert.match(unbindPreview.notice, /预演，未写记录.*将解绑/)
  assert.equal(store.calls.length, 2)
  assert.equal(store.get(id).sourceDir, same)
  const unbound = await runMetadata(store, { action: 'unbind', documentId: id, dryRun: false })
  assert.equal(unbound.ok, true)
  assert.equal(Object.hasOwn(unbound, 'sourceDir'), false)
  assert.match(unbound.notice, /^已解绑这篇的源目录/)
  assert.equal(store.calls.length, 3)
  assert.deepEqual(store.calls[2].rows[0].changes, { sourceDir: null, sourcePdfPath: null })
  saved = store.get(id)
  assert.equal(Object.hasOwn(saved, 'sourceDir'), false)
  assert.equal(Object.hasOwn(saved, 'sourcePdfPath'), false)
  assert.deepEqual(saved.item, originalRow.item)
  assert.equal(saved.bibliography.publicationTitle, 'Journal')
  assert.equal(saved.version, store.seq)
  await assert.rejects(() => runMetadata(store, { action: 'unbind', documentId: 'f'.repeat(64), dryRun: false }), /找不到这篇论文/)
  await assert.rejects(() => runMetadata(store, { action: 'metadata', documentId: id, dryRun: 'yes', fields: { title: 'x' } }), /dryRun 必须是布尔值/)
  assert.equal(store.calls.length, 3)
  for (const [dir, before] of snapshots) assert.deepEqual(treeSnapshot(dir), before)
})
