import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openStore, restoreStore } from '../lib/next-store.js'
import { createNextBibliography } from '../lib/next-bibliography.js'
import { sourceHashOf } from '../lib/translate.js'

const BATCH = fileURLToPath(new URL('../.tmp/next-bibliography', import.meta.url))
const READER_BLOCK_KEYS = ['math', 'caption', 'html', 'footnote', 'imagePath', 'bbox', 'displayTitle']

function temp() {
  for (const dir of [dirname(BATCH), BATCH]) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info) assert.ok(info.isDirectory() && !info.isSymbolicLink())
    else mkdirSync(dir, { recursive: true })
    assert.equal(realpathSync(dir), dir)
  }
  return mkdtempSync(join(BATCH, 'run-'))
}

// Mirrors the production reader merge injected by index.js. The service never reads files.
function merge(blocks, translation) {
  const byId = new Map()
  for (const row of Array.isArray(translation?.blocks) ? translation.blocks : []) {
    if (row && typeof row === 'object' && typeof row.id === 'string' && !byId.has(row.id)) byId.set(row.id, row)
  }
  return (Array.isArray(blocks) ? blocks : []).map(block => {
    const row = byId.get(block.id)
    const stale = typeof row?.sourceHash === 'string' && row.sourceHash !== sourceHashOf(block)
    const view = { id: block.id, type: block.type, page: block.page, sourceText: block.sourceText,
      zh: !stale && typeof row?.zh === 'string' ? row.zh : '' }
    if (stale) view.translationStale = true
    if (block.level !== undefined) view.level = block.level
    for (const key of READER_BLOCK_KEYS) if (block[key] !== undefined) view[key] = block[key]
    return view
  })
}

function fixture(name, withImage = false) {
  const text = 'Retrieval with memory. 中文检索。'
  const markdown = '<!-- b:p1-h1 -->\n# 1 Methods\n\n<!-- b:p1-p1 -->\n' + text + (withImage ? '\n\n<!-- b:p1-f1 -->\n![Chart](images/a.jpg)' : '')
  const input = {
    pdfName: name + '.pdf', pdf: Buffer.from('%PDF-1.6 ' + name),
    metadata: { title: 'Paper ' + name, authors: ['Ada Lovelace'], year: 2020 },
    content: [{ type: 'text', page_idx: 0, text_level: 1, text: '1 Methods' }, { type: 'text', page_idx: 0, text }],
    markdown,
    translation: { blocks: [{ id: 'p1-p1', zh: '译文：记忆与检索' }] },
    marks: [{ id: 'mark', blockId: 'p1-p1', quote: 'memory', note: 'keep this note' }],
    threads: [{ id: 'saved', blockId: 'p1-p1', question: 'why remember?', answer: 'because retrieval' }],
  }
  if (withImage) {
    input.content.push({ type: 'image', img_path: './images/a.jpg', image_caption: ['Chart'], page_idx: 0 })
    input.images = [{ name: 'images/a.jpg', bytes: Buffer.from([255, 216, 255, 42]) }]
  }
  return input
}

const bib = '@string{journalname = {Journal of Examples}}\n@article{doe2026, author={Doe, Jane and {Research Institute}}, title={An {XML} study}, year={2026}, journal=journalname, doi={10.1234/example}, pages={10--20}}'
const freshBib = '@article{new2025, author={Roe, Richard}, title={A new record}, year={2025}, journal={New Journal}, doi={10.5555/new}}'
const thirdBib = '@article{third2024, author={Lin, Mei}, title={Filed record}, year={2024}, journal={Third Journal}, doi={10.5555/third}}'
const xml = (id, title, body = '<citation><layout><text variable="title"/></layout></citation><bibliography><layout><text variable="title" prefix="CUSTOM: "/></layout></bibliography>') =>
  '<?xml version="1.0"?><style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text"><info><title>' + title + '</title><id>' + id + '</id></info>' + body + '</style>'

const service = store => createNextBibliography(store, { base: '/api/dsh-paper', merge })
const get = (url, init) => new Request('http://localhost' + url, init)

test('citation and bibliography exports read only the new store and downloads are token-gated', async () => {
  const root = join(temp(), 'store'), store = openStore(root)
  try {
    const [alpha, beta] = store.addMany([fixture('Alpha'), fixture('Beta')])
    const api = service(store)
    assert.deepEqual(api.actions, ['citation', 'export', 'notes', 'html', 'styles', 'style-select', 'style-install', 'import'])
    const apa = await api.run({ action: 'citation', documentIds: [alpha.id], format: 'apa', locale: 'en-US' })
    assert.equal(apa.ok, true)
    assert.match(apa.citation, /Lovelace/)
    assert.match(apa.citation, /2020/)
    assert.match(apa.citation, /Paper Alpha/)
    const bibtex = await api.run({ action: 'citation', documentId: alpha.id, format: 'bibtex' })
    assert.match(bibtex.citation, /@article|@misc/)
    assert.match(bibtex.citation, /Alpha/)
    await assert.rejects(api.run({ action: 'citation', documentIds: [alpha.id, beta.id] }), /一次处理一篇/)
    await assert.rejects(api.run({ action: 'citation', documentIds: ['../escape'] }), /论文 ID 无效/)
    const exported = await api.run({ action: 'export', documentIds: [alpha.id, beta.id], format: 'bibtex' })
    assert.equal(exported.ok, true)
    assert.equal(exported.count, 2)
    assert.equal(exported.extension, 'bib')
    assert.match(exported.url, /^\/api\/dsh-paper\/export\?file=[a-f0-9]{64}\.bib$/)
    const response = await api.download(get(exported.url))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('Content-Type'), 'text/plain; charset=utf-8')
    assert.match(response.headers.get('Content-Disposition'), /bibliography\.bib"?$/)
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(await response.text(), exported.text)
    assert.match(exported.text, /Alpha/)
    assert.equal(exported.text.includes(root), false)
    const json = await api.run({ action: 'export', documentIds: [beta.id], format: 'csl-json' })
    const parsed = JSON.parse(json.text)
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].title, 'Paper Beta')
    const jsonResponse = await api.download(get(json.url))
    assert.equal(jsonResponse.headers.get('Content-Type'), 'application/json; charset=utf-8')
    assert.match(jsonResponse.headers.get('Content-Disposition'), /bibliography\.json"?$/)
    const ris = await api.run({ action: 'export', documentIds: [beta.id], format: 'ris' })
    assert.match((await api.download(get(ris.url))).headers.get('Content-Disposition'), /bibliography\.ris"?$/)
    for (const bad of [
      '/api/dsh-paper/export?file=../storage-format',
      '/api/dsh-paper/export?file=' + encodeURIComponent('../storage-format'),
      '/api/dsh-paper/export?file=' + 'a'.repeat(64) + '.pdf',
      '/api/dsh-paper/export?file=' + encodeURIComponent('..\\storage-format'),
      '/api/dsh-paper/export?documentId=' + encodeURIComponent('../x') + '&action=notes',
      '/api/dsh-paper/export?documentId=' + alpha.id + '&action=../../x',
      '/api/dsh-paper/export',
    ]) {
      const denied = await api.download(get(bad))
      assert.equal(denied.status, 400, bad)
      const message = await denied.text()
      assert.equal(message.includes(root), false)
      assert.equal(message.includes('storage-format'), false)
    }
    const missing = await api.download(get('/api/dsh-paper/export?file=' + 'f'.repeat(64) + '.bib'))
    assert.equal(missing.status, 404)
    assert.match(await missing.text(), /不存在/)
    const missingPaper = await api.download(get('/api/dsh-paper/export?documentId=' + alpha.id + '&action=html'))
    assert.equal(missingPaper.status, 404)
    assert.equal((await api.download(get(exported.url, { method: 'POST' }))).status, 405)
    await assert.rejects(api.run({ action: 'export', documentIds: ['f'.repeat(64)], format: 'bibtex' }), /书目不存在/)
    assert.equal((await store.get(alpha.id)).version, alpha.version)
  } finally { store.close() }
})

test('a pending export cannot publish across purge and re-import of the same source', async () => {
  const store = openStore(join(temp(), 'store'))
  try {
    const input = fixture('Concurrent', true), { id } = store.add(input)
    const api = service(store)
    store.item([id], { action: 'trash' })
    const pending = api.run({ action: 'notes', documentIds: [id] })
    store.purge(id)
    store.add(input)
    await assert.rejects(pending, /version conflict/)
    assert.equal(store.artifacts.get(id + '.notes.md'), undefined)
    const fresh = await api.run({ action: 'notes', documentIds: [id] })
    assert.equal((await api.download(get(fresh.url))).status, 200)
  } finally { store.close() }
})

test('notes and self-contained HTML use fresh annotations, translations and verified-store images', async () => {
  const root = join(temp(), 'store'), store = openStore(root)
  try {
    const [paper] = store.addMany([fixture('Annotated', true)])
    const api = service(store)
    const notes = await api.run({ action: 'notes', documentIds: [paper.id] })
    assert.equal(notes.ok, true)
    assert.equal(notes.url, '/api/dsh-paper/export?documentId=' + paper.id + '&action=notes')
    const noteResponse = await api.download(get(notes.url))
    assert.equal(noteResponse.status, 200)
    assert.equal(noteResponse.headers.get('Content-Type'), 'text/markdown; charset=utf-8')
    assert.match(noteResponse.headers.get('Content-Disposition'), /paper\.notes\.md"?$/)
    const markdown = await noteResponse.text()
    assert.match(markdown, /# 论文笔记：Annotated\.pdf/)
    assert.match(markdown, /keep this note/)
    assert.match(markdown, /why remember\?/)
    assert.match(markdown, /because retrieval/)
    assert.match(markdown, /划线 1 条，边注 1 条/)
    assert.equal(markdown.includes(root), false)
    const html = await api.run({ action: 'html', documentIds: [paper.id] })
    assert.equal(html.ok, true)
    assert.equal(html.url, '/api/dsh-paper/export?documentId=' + paper.id + '&action=html')
    const htmlResponse = await api.download(get(html.url))
    assert.equal(htmlResponse.status, 200)
    assert.equal(htmlResponse.headers.get('Content-Type'), 'text/html; charset=utf-8')
    assert.match(htmlResponse.headers.get('Content-Disposition'), /paper\.html"?$/)
    const page = await htmlResponse.text()
    assert.match(page, /^<!doctype html>/)
    assert.match(page, /<h1 class="paper-title">Annotated\.pdf<\/h1>/)
    assert.match(page, /译文：记忆与检索/)
    assert.match(page, /data:image\/jpeg;base64,/)
    assert.match(page, /keep this note/)
    assert.equal(page.includes(root), false)
    await assert.rejects(api.run({ action: 'html', documentIds: ['f'.repeat(64)] }), /论文不存在/)
    await assert.rejects(api.run({ action: 'notes', documentIds: [] }), /一次处理一篇/)
    assert.equal((await api.download(get('/api/dsh-paper/export?documentId=' + paper.id + '&action=html', { method: 'POST' }))).status, 405)
  } finally { store.close() }
})

test('earlier v6 unmanaged files remain readable and are journaled on independent recovery', async () => {
  const batch = temp(), root = join(batch, 'store'), store = openStore(root)
  const id = 'https://example.org/styles/early', style = 'custom-' + createHash('sha256').update(id).digest('hex').slice(0, 24)
  const name = 'f'.repeat(64) + '.bib'
  try {
    mkdirSync(join(root, 'csl', 'styles'), { recursive: true })
    mkdirSync(join(root, 'exports'))
    const put = (path, data) => writeFileSync(join(root, path), data, { flag: 'wx' })
    put('exports/' + name, 'old download')
    put('csl/styles/' + style + '.csl', xml(id, 'Earlier'))
    put('bibliography-style.json', JSON.stringify({ settings: { citationStyle: style, citationLocale: 'de-DE' } }))
    assert.equal((await service(store).run({ action: 'styles' })).styleCatalog.selected, style)
    assert.equal(store.artifacts.get(name).toString(), 'old download')
  } finally { store.close() }
  const copy = restoreStore(root, join(batch, 'restored'))
  try {
    assert.equal(copy.preference('citation').value.citationStyle, style)
    assert.equal((await service(copy).run({ action: 'styles' })).styleCatalog.locale, 'de-DE')
    assert.equal(copy.artifacts.get(name).toString(), 'old download')
    assert.ok(!readdirSync(copy.root).includes('exports'))
  } finally { copy.close() }
})

test('CSL style actions use the new store root and survive a second service and store instance', async () => {
  const root = join(temp(), 'store'), store = openStore(root)
  let other
  try {
    const api = service(store)
    const listing = await api.run({ action: 'styles' })
    assert.equal(listing.ok, true)
    assert.equal(listing.styleCatalog.selected, 'gb-t-7714')
    assert.ok(listing.styleCatalog.styles.some(row => row.key === 'nature'))
    const imported = await api.run({ action: 'import', data: bib, format: 'bibtex', dryRun: false })
    assert.equal(imported.ok, true, imported.notice)
    const id = imported.importReport.rows[0].documentId
    const apa = await api.run({ action: 'citation', documentIds: [id], format: 'apa', locale: 'en-US' })
    assert.match(apa.citation, /Doe/)
    assert.match(apa.citation, /An XML study/)
    const selected = await api.run({ action: 'style-select', style: 'nature', locale: 'en-US' })
    assert.equal(selected.styleCatalog.selected, 'nature')
    assert.equal(selected.styleCatalog.locale, 'en-US')
    const parentId = 'https://example.org/styles/custom-next'
    const installed = await api.run({ action: 'style-install', data: xml(parentId, 'Custom next') })
    assert.equal(installed.ok, true)
    const key = installed.styleCatalog.installed.key
    assert.match(key, /^custom-[a-f0-9]{24}$/)
    assert.ok(installed.styleCatalog.styles.some(row => row.key === key && row.builtin === false))
    const custom = await api.run({ action: 'citation', documentIds: [id], format: 'csl', style: key, locale: 'en-US' })
    assert.ok(custom.citation.includes('CUSTOM: An XML study'), custom.citation)
    await assert.rejects(api.run({ action: 'style-select', style: 'not-installed' }), /尚未安装/)
    const second = service(store)
    const persisted = await second.run({ action: 'styles' })
    assert.equal(persisted.styleCatalog.selected, 'nature')
    assert.equal(persisted.styleCatalog.locale, 'en-US')
    assert.ok(persisted.styleCatalog.styles.some(row => row.key === key))
    other = openStore(root)
    const third = await service(other).run({ action: 'citation', documentIds: [id], format: 'csl', style: key, locale: 'en-US' })
    assert.ok(third.citation.startsWith('CUSTOM:'))
    assert.equal(JSON.stringify(persisted).includes(root), false)
  } finally { other?.close(); store.close() }
})

test('import previews without writes, creates real PDF-free records, enriches existing rows and never fabricates PDFs', async () => {
  const root = join(temp(), 'store'), store = openStore(root)
  try {
    const existingInput = fixture('Existing')
    existingInput.metadata = { title: 'Original title', bibliography: { doi: '10.1234/example' } }
    const [existing] = store.addMany([existingInput])
    store.setLibrary({ collections: [{ id: 'reading', name: 'Reading', parentId: null, documentIds: [] }] })
    const before = store.get(existing.id)
    const pdfBefore = readFileSync(before.pdfPath)
    const blobsBefore = readdirSync(join(root, 'blobs'), { recursive: true }).sort()
    const api = service(store)
    const previewUpdate = await api.run({ action: 'import', data: bib, format: 'bibtex' })
    assert.equal(previewUpdate.ok, true)
    assert.equal(previewUpdate.importReport.dryRun, true)
    assert.equal(previewUpdate.importReport.updated, 1)
    assert.equal(previewUpdate.importReport.imported, 0)
    assert.equal(store.get(existing.id).version, before.version)
    const newPreview = await api.run({ action: 'import', data: freshBib, format: 'bibtex' })
    assert.equal(newPreview.importReport.imported, 1)
    assert.equal(store.all().length, 1)
    const committedUpdate = await api.run({ action: 'import', data: bib, format: 'bibtex', dryRun: false })
    assert.equal(committedUpdate.ok, true, committedUpdate.notice)
    assert.equal(committedUpdate.importReport.updated, 1)
    assert.deepEqual(committedUpdate.importReport.failures, [])
    const enriched = store.get(existing.id)
    assert.ok(enriched.version > before.version)
    assert.equal(enriched.title, 'Original title')
    assert.deepEqual(enriched.authors, ['Jane Doe', 'Research Institute'])
    assert.equal(enriched.year, '2026')
    assert.equal(enriched.bibliography.publicationTitle, 'Journal of Examples')
    assert.equal(enriched.pdfPath, before.pdfPath)
    assert.deepEqual(readFileSync(enriched.pdfPath), pdfBefore)
    assert.equal(enriched.readable, true)
    const csl = JSON.parse((await api.run({ action: 'citation', documentIds: [existing.id], format: 'csl-json' })).citation)[0]
    assert.equal(csl.title, 'Original title')
    assert.equal(csl['container-title'], 'Journal of Examples')
    assert.equal(csl.DOI, '10.1234/example')
    assert.ok(csl.author.some(row => row.family === 'Doe'))
    const again = await api.run({ action: 'import', data: bib, format: 'bibtex', dryRun: false })
    assert.equal(again.importReport.unchanged, 1)
    assert.equal(again.importReport.updated, 0)
    assert.equal(store.get(existing.id).version, enriched.version)
    const current = store.get(existing.id)
    store.updateCatalog({ rows: [{ id: existing.id, expected: current.version, changes: {
      title: '', clearedMetadata: ['title'],
      metadataSources: { ...(current.metadataSources ?? {}), title: { provider: 'manual' } },
    } }] })
    const clearedBib = bib.replace('An {XML} study', 'Must not restore a cleared title')
    const protectedTitle = await api.run({ action: 'import', data: clearedBib, format: 'bibtex', dryRun: false })
    assert.equal(protectedTitle.importReport.unchanged, 1)
    assert.equal(store.get(existing.id).title, '')
    assert.deepEqual(store.get(existing.id).authors, ['Jane Doe', 'Research Institute'])
    const clearedCitation = JSON.parse((await api.run({ action: 'citation', documentIds: [existing.id], format: 'csl-json' })).citation)[0]
    assert.equal(clearedCitation.title, '')
    assert.equal(clearedCitation['container-title'], 'Journal of Examples')
    const committedNew = await api.run({ action: 'import', data: freshBib, format: 'bibtex', dryRun: false })
    assert.equal(committedNew.ok, true, committedNew.notice)
    assert.equal(committedNew.importReport.imported, 1)
    const pureId = committedNew.importReport.rows[0].documentId
    const pure = store.get(pureId)
    assert.equal(pure.kind, 'bibliography')
    assert.equal(pure.pdfPath, '')
    assert.equal(pure.readable, false)
    assert.equal(pure.available, false)
    assert.match(pure.pdfName, /^书目 - /)
    assert.deepEqual(readdirSync(join(root, 'blobs'), { recursive: true }).sort(), blobsBefore)
    assert.equal(store.all().length, 2)
    assert.equal(JSON.stringify(pure).includes(root), false)
    const pureCitation = JSON.parse((await api.run({ action: 'citation', documentIds: [pureId], format: 'csl-json' })).citation)[0]
    assert.equal(pureCitation.title, 'A new record')
    assert.equal(pureCitation['container-title'], 'New Journal')
    assert.equal(pureCitation.author[0].family, 'Roe')
    await assert.rejects(api.run({ action: 'notes', documentIds: [pureId] }), /没有可用的 Markdown/)
    await assert.rejects(api.run({ action: 'html', documentIds: [pureId] }), /没有可用的 Markdown/)
    const duplicate = await api.run({ action: 'import', data: freshBib, format: 'bibtex', dryRun: false })
    assert.equal(duplicate.importReport.unchanged, 1)
    assert.equal(store.all().length, 2)
    const filed = await api.run({ action: 'import', data: thirdBib, format: 'bibtex', dryRun: false, collectionId: 'reading' })
    assert.equal(filed.ok, true, filed.notice)
    assert.equal(filed.importReport.imported, 1)
    assert.deepEqual(store.library().collections[0].documentIds, [filed.importReport.rows[0].documentId])
    assert.equal(store.library().version, store.get(filed.importReport.rows[0].documentId).version)
    const refiled = await api.run({ action: 'import', data: freshBib, format: 'bibtex', dryRun: false, collectionId: 'reading' })
    assert.equal(refiled.importReport.unchanged, 1)
    assert(store.library().collections[0].documentIds.includes(pureId))
    await assert.rejects(api.run({ action: 'import', data: thirdBib, format: 'bibtex', dryRun: false, collectionId: 'missing' }), /目标集合不存在/)
    const ambiguous = fixture('AmbigA'), duplicateOfAmbig = fixture('AmbigB')
    ambiguous.metadata.bibliography = { doi: '10.9999/ambiguous' }
    duplicateOfAmbig.metadata.bibliography = { doi: '10.9999/ambiguous' }
    store.addMany([ambiguous, duplicateOfAmbig])
    const total = store.all().length
    const ambiguousBib = '@article{ambig, title={Ambiguous}, author={Nobody, Ada}, year={2020}, doi={10.9999/ambiguous}}'
    const rejected = await api.run({ action: 'import', data: ambiguousBib, format: 'bibtex', dryRun: false })
    assert.equal(rejected.ok, false)
    assert.match(rejected.importReport.failures[0].error, /多个已有条目/)
    assert.equal(store.all().length, total)
    await assert.rejects(api.run({ action: 'import', data: '{bad', format: 'bibtex', dryRun: false }), /没有找到 BibTeX 条目/)
  } finally { store.close() }
})
