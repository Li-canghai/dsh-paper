import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { parseBibliography, serializeBibliography, cslOfRecord, creatorName } from '../lib/bibliography-formats.js'
import { createBibliographyImporter } from '../lib/bibliography-import.js'
import { createCitationStyles } from '../lib/citation-styles.js'
import { createLibraryService } from '../lib/library-service.js'
import { updateItemWithDocLock } from '../lib/item-write.js'
import { PaperRepository } from '../lib/storage.js'
import { itemPathOf, libraryPathOf, readItem } from '../lib/library.js'
import { updateMetadata } from '../lib/paper-metadata.js'
import { tempRoot } from './helpers.mjs'

const bib = '@string{journalname = {Journal of Examples}}\n@article{doe2026, author={Doe, Jane and {Research Institute}}, title={An {XML} study}, year={2026}, journal=journalname, doi={10.1234/example}, pages={10--20}}'
const xml = (id, title, body = '<citation><layout><text variable="title"/></layout></citation><bibliography><layout><text variable="title" prefix="CUSTOM: "/></layout></bibliography>') =>
  '<?xml version="1.0"?><style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text"><info><title>' + title + '</title><id>' + id + '</id></info>' + body + '</style>'

async function fixture(t) {
  const repository = new PaperRepository(tempRoot(t, 'paper-bibliography-'))
  const allDocuments = async () => {
    const hot = Object.values((await repository.snapshot()).documents)
    return [...hot, ...(await repository.archivedDocuments()).filter(row => !hot.some(item => item.id === row.id))]
  }
  const libraryService = createLibraryService({ path: libraryPathOf(repository.root),
    items: async () => (await allDocuments()).map(row => ({ documentId: row.id, item: {} })),
    itemPath: async id => itemPathOf(repository.root, (await allDocuments()).find(row => row.id === id)),
    withWrite: run => repository.withNamedWrite('library', run),
    updateItemLocked: (id, fn) => updateItemWithDocLock(repository, id, fn) })
  return { repository, allDocuments, libraryService, importer: createBibliographyImporter({ repository, allDocuments, libraryService }) }
}

test('BibTeX macros and structured names survive local BibTeX / RIS / CSL-JSON conversions', async () => {
  const [item] = await parseBibliography(bib, 'bibtex')
  assert.equal(item['container-title'], 'Journal of Examples')
  assert.equal(item.author[0].family, 'Doe')
  assert.equal(creatorName(item.author[1]), 'Research Institute')
  for (const format of ['bibtex', 'ris', 'csl-json']) {
    const output = await serializeBibliography([item], format)
    const [roundTrip] = await parseBibliography(output, format)
    assert.equal(roundTrip.DOI, '10.1234/example')
    assert.match(roundTrip.title, /XML/)
    assert.equal(roundTrip.author.length, 2)
    assert.equal(roundTrip.issued['date-parts'][0][0], 2026)
  }
})

test('malformed databases fail before importing any record', async t => {
  const { importer, repository } = await fixture(t)
  for (const [format, data] of [['csl-json', '{"title":"not an array"}'], ['ris', 'TY  - JOUR\nTI  - Missing end'], ['bibtex', 'not bibtex']]) {
    await assert.rejects(importer.run({ format, data, dryRun: false }))
    assert.deepEqual((await repository.snapshot()).documents, {})
  }
})

test('batch BibTeX export has distinct reproducible labels even when imported keys collide', async () => {
  const items = ['a', 'b'].map(id => ({ id, type: 'article-journal', title: 'Same title', 'citation-key': 'same-key' }))
  const output = await serializeBibliography(items, 'bibtex')
  const parsed = await parseBibliography(output, 'bibtex')
  assert.deepEqual(parsed.map(item => item['citation-key']), ['same-key', 'same-key_2'])
  assert.equal(await serializeBibliography(items, 'bibtex'), output)
})

test('preview has no record writes; committing a PDF-free record persists, files into collections and is idempotent', async t => {
  const { importer, repository, libraryService, allDocuments } = await fixture(t)
  const collection = await libraryService.handle({ action: 'collection-create', name: 'Imported papers' })
  const preview = await importer.run({ data: bib, format: 'bibtex', collectionId: collection.collectionId })
  assert.equal(preview.imported, 1)
  assert.deepEqual((await repository.snapshot()).documents, {})
  const saved = await importer.run({ data: bib, format: 'bibtex', dryRun: false, collectionId: collection.collectionId })
  assert.equal(saved.imported, 1)
  assert.equal(saved.failures.length, 0)
  const [record] = await allDocuments()
  assert.equal(record.kind, 'bibliography')
  assert.equal(record.pdfPath, '')
  assert.ok((await readItem(itemPathOf(repository.root, record))).added)
  assert.deepEqual((await libraryService.load()).collections[0].documentIds, [record.id])
  assert.equal((await importer.run({ data: bib, format: 'bibtex', dryRun: false })).unchanged, 1)
  assert.equal((await allDocuments()).length, 1)
  await repository.compact({ hiddenLimit: 0 })
  assert.deepEqual((await repository.snapshot()).documents, {})
  const reloaded = await repository.archivedDocument(record.id)
  assert.equal(reloaded.csl.author[0].family, 'Doe')
  assert.equal((await cslOfRecord(reloaded))['container-title'], 'Journal of Examples')
  await assert.rejects(stat(join(repository.root, 'library', record.id, record.pdfName + '.pdf')), { code: 'ENOENT' })
})

test('imports fill missing facts by DOI and preserve manual edits and explicit clearing', async t => {
  const { importer, repository, allDocuments } = await fixture(t)
  await importer.run({ data: bib, format: 'bibtex', dryRun: false })
  const [record] = await allDocuments()
  await updateMetadata(repository, record.id, { title: 'Manually corrected title', authors: [], publicationTitle: '' })
  const result = await importer.run({ data: bib, format: 'bibtex', dryRun: false })
  assert.equal(result.unchanged, 1)
  const current = await repository.archivedDocument(record.id)
  const csl = await cslOfRecord(current)
  assert.equal(csl.title, 'Manually corrected title')
  assert.deepEqual(csl.author, [])
  assert.equal(csl['container-title'], undefined)
})

test('ambiguous DOI matches are reported and no record is changed', async t => {
  const { importer, repository } = await fixture(t)
  for (const id of ['a'.repeat(64), 'b'.repeat(64)]) await repository.saveDocument({ id, title: id, bibliography: { doi: '10.1234/example' } })
  const before = await readFile(repository.path, 'utf8')
  const result = await importer.run({ data: bib, format: 'bibtex', dryRun: false })
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].error, /多个已有条目/)
  assert.equal(await readFile(repository.path, 'utf8'), before)
})

test('real CSL engine formats bundled journal styles, citations and persistent style selection', async t => {
  const { repository } = await fixture(t)
  const manager = createCitationStyles(repository)
  const [item] = await parseBibliography(bib, 'bibtex')
  const apa = await manager.render([item], { style: 'apa', locale: 'en-US' })
  assert.match(apa.text, /Doe, J\./)
  assert.match(apa.text, /Research Institute/)
  assert.match((await manager.render([item], { style: 'nature' })).text, /2026/)
  assert.match((await manager.render([item], { style: 'ieee' })).text, /\[1\]/)
  assert.match((await manager.render([item], { style: 'gb-t-7714' })).text, /\[J\/OL\]/)
  assert.match((await manager.render([item], { style: 'apa', mode: 'citation', locale: 'en-US' })).text, /2026/)
  await manager.select('nature', 'en-US')
  const again = createCitationStyles(new PaperRepository(repository.root))
  assert.equal((await again.render([item])).style, 'nature')
})

test('custom and dependent CSL styles are validated before saving and resolve only installed parents', async t => {
  const { repository } = await fixture(t)
  const manager = createCitationStyles(repository)
  const parentId = 'https://example.org/styles/custom'
  const parent = await manager.install(xml(parentId, 'Custom journal'))
  const dependent = xml('https://example.org/styles/dependent', 'Dependent journal', '<link href="' + parentId + '" rel="independent-parent"/>')
    .replace('</info>', '<link href="' + parentId + '" rel="independent-parent"/></info>')
  const child = await manager.install(dependent)
  const output = await manager.render([{ id: 'a', type: 'article-journal', title: 'Example' }], { style: child.installed.key })
  assert.equal(output.text.trim(), 'CUSTOM: Example')
  const file = join(repository.root, 'csl', 'styles', parent.installed.key + '.csl')
  const before = await readFile(file, 'utf8')
  await assert.rejects(manager.install('<!DOCTYPE style [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + xml(parentId, 'Unsafe')), /DTD/)
  await assert.rejects(manager.install(xml(parentId, 'Broken', '<citation><layout><text macro="missing"/></layout></citation>')), /不存在的宏/)
  assert.equal(await readFile(file, 'utf8'), before)
  await assert.rejects(manager.install(xml('https://example.org/styles/missing', 'Missing parent', '').replace('</info>', '<link rel="independent-parent" href="https://example.org/absent"/></info>')), /先安装父样式/)
})
