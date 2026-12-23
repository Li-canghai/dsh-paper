import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { PaperRepository } from '../lib/storage.js'
import { buildOutline, outlineFileText, OUTLINE_VERSION, parseOutlineFile } from '../lib/outline.js'
import { markBlocks, splitBlocks } from '../lib/blocks.js'
import { sliceText, MAX_TEXT_BYTES } from '../lib/slicing.js'
import { loadClient, seedStoredDocument, tempRoot } from './helpers.mjs'
import { executeOne } from './fixtures/execute-one.mjs'
import { textPdf } from './fixtures/text-pdf.mjs'
import { sourceHashOf } from '../lib/translate.js'
import { parseBibliography, creatorName } from '../lib/bibliography-formats.js'
import { tableToGfm } from '../lib/table-gfm.js'
import { plainInlineText } from '../lib/inline-html.js'

const require = createRequire(import.meta.url)
const host = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
const load = name => import(pathToFileURL(host.resolve(name)))

test('published tools through Loader: native results, continuations, persistence and reload', { timeout: 60000 }, async t => {
  const cleanup = []
  const root = tempRoot({ after: hook => cleanup.push(hook) }, 'dsh-paper-tools-')
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    for (const dispose of cleanup) await dispose()
  })
  const runtime = join(root, 'runtime')
  const contentList = [
    { type: 'text', text: 'Synthetic Paper: ' + 'mixed layout text '.repeat(30), text_level: 1, page_idx: 0 },
    { type: 'text', text: '1 Introduction', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Long unicode 😀 中文 '.repeat(8000), page_idx: 0 },
    { type: 'text', text: '1.1 Details', text_level: 1, page_idx: 1 },
    { type: 'text', text: 'Temporal decay improves memory.', page_idx: 1 },
    { type: 'text', text: '2 Conclusion', text_level: 1, page_idx: 2 },
    { type: 'text', text: 'Stable conclusions.', page_idx: 2 },
    { type: 'text', text: 'A Case Studies', text_level: 1, page_idx: 3 },
    { type: 'text', text: 'Shared Results', text_level: 1, page_idx: 3 },
    { type: 'text', text: 'First independent example.', page_idx: 3 },
    { type: 'text', text: 'Other Example', text_level: 1, page_idx: 3 },
    { type: 'text', text: 'Intervening example.', page_idx: 3 },
    { type: 'text', text: 'Shared Results', text_level: 1, page_idx: 4 },
    { type: 'text', text: 'Second independent example.', page_idx: 4 },
    { type: 'text', text: 'B Missing Text', text_level: 1, page_idx: 5, bbox: [100, 100, 400, 120] },
    { type: 'text', text: 'C Image Evidence', text_level: 1, page_idx: 6 },
    { type: 'image', image_caption: ['Figure: visual evidence.'], img_path: 'images/evidence.png', page_idx: 6 },
    { type: 'text', text: 'D Settings', text_level: 1, page_idx: 0, bbox: [100, 610, 600, 640] },
  ]
  const blocks = splitBlocks(contentList)
  const body = sliceText(blocks, 0, blocks.length)
  const markdown = markBlocks(body, blocks).markdown
  const pdfBytes = textPdf([{ text: 'Synthetic Paper', y: 900 }, { text: 'D Settings', y: 370 },
    { text: 'memory limit is 4096 tokens', y: 340 }])
  const fixture = await seedStoredDocument(root, { pdfName: 'Synthetic Paper.pdf', pdfBytes, markdown, contentList })
  await copyFile(fixture.pdf, join(fixture.assetsDir, 'Synthetic Paper.pdf'))
  const repository = new PaperRepository(runtime)
  const document = (await repository.snapshot()).documents[fixture.documentId]
  await repository.writeArchivedDocument({ ...document, title: 'Synthetic Paper', authors: ['Synthetic Author'], year: '2026' })
  const outlinePath = join(fixture.assetsDir, 'Synthetic Paper.outline.md')
  await writeFile(outlinePath, outlineFileText(buildOutline(markdown, 32768, blocks), 32768).replace(/outline v\d+/, 'outline v9'))
  const original = await Promise.all([fixture.pdf, fixture.markdownPath, fixture.contentPath].map(path => readFile(path)))

  const { Context } = await load('@deepseek-ai/cordis')
  const { default: Loader } = await load('@deepseek-ai/cordis-plugin-loader')
  const { default: Include } = await load('@deepseek-ai/cordis-plugin-include')
  ctx = new Context()
  await ctx.plugin((await load('@deepseek-ai/dsh-session-data')).SessionDataService)
  await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default)
  await ctx.plugin(Loader)
  ctx.get('loader').builtins.include = Include
  const pluginUrl = process.env.DSH_PAPER_ARTIFACT_ENTRY
    ? pathToFileURL(process.env.DSH_PAPER_ARTIFACT_ENTRY).href
    : new URL('../lib/index.js', import.meta.url).href
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, JSON.stringify([
    { id: 'system', name: pathToFileURL(host.resolve('@deepseek-ai/dsh-system-prompt')).href },
    { id: 'tools', name: pathToFileURL(host.resolve('@deepseek-ai/dsh-tools')).href },
    { id: 'native-executor', name: pathToFileURL(host.resolve('@deepseek-ai/dsh-tool-registry-native')).href },
    { id: 'boundaries', name: new URL('./fixtures/paper-host-services.mjs', import.meta.url).href },
    { id: 'paper', name: pluginUrl, config: { runtimeDir: runtime, mineruCommand: join(root, 'missing-renderer'), metadataNetworkMode: 'direct' } },
  ]))
  const originalFetch = globalThis.fetch
  let metadataRequests = 0
  globalThis.fetch = async (url, options) => {
    if (['https://api.crossref.org/works/10.0000%2Funreachable', 'https://doi.org/10.0000/unreachable'].includes(String(url))) {
      throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })
    }
    if (String(url) !== 'https://api.crossref.org/works/10.0000%2Fsynthetic') return originalFetch(url, options)
    metadataRequests++
    return new Response(JSON.stringify({ message: { DOI: '10.0000/synthetic', title: ['Synthetic Paper'],
      type: 'journal-article', author: [{ name: 'Synthetic Author' }], published: { 'date-parts': [[2026, 7]] },
      publisher: 'Synthetic Publisher', 'container-title': ['Synthetic Journal'], volume: '12', issue: '3', page: '20-30' } }))
  }
  try {
    await ctx.get('loader').create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await ctx.get('loader').await()
  } finally { globalThis.fetch = originalFetch }
  const routes = ctx.get('paperTestRoutes')
  assert.ok(routes?.has('/api/dsh-paper/state'), 'published entry must activate')
  const state = await routes.get('/api/dsh-paper/state').fetch(new Request('http://127.0.0.1/api/dsh-paper/state?sessionId=reader'))
  assert.equal(state.status, 200)
  assert.equal(parseOutlineFile(await readFile(outlinePath, 'utf8')).version, OUTLINE_VERSION,
    'activation upgrades a cold library paper before any PDF tool or selection is used')
  const names = ['Paper_analysis', 'Paper_annotate', 'Paper_library', 'Paper_read']
  let tools = ctx.get('tools')
  for (const name of names) assert.equal(tools.get(name.replace('Paper_', 'PDF_')), undefined, 'only the four Paper tools are published')
  for (const name of names) {
    const tool = tools.get(name)
    assert.ok(tool, name)
    assert.equal(tool.parameters.additionalProperties, false, 'published inputs must reject misspelled selectors')
    assert.ok(!JSON.stringify({ description: tool.description, parameters: tool.parameters, output: tool.output.schema }).toLowerCase().includes('runtime'))
  }
  const actionsDescription = tools.get('Paper_library').parameters.properties.action.description
  assert.match(actionsDescription, /正文通过 Paper_read 继续读取/)
  assert.ok(!actionsDescription.includes('目录与路径'))
  const records = []
  const assertPublic = value => {
    if (typeof value === 'string') assert.ok(!value.replaceAll('\\', '/').toLowerCase().includes(runtime.replaceAll('\\', '/').toLowerCase()))
    else if (value && typeof value === 'object') for (const item of Object.values(value)) assertPublic(item)
  }
  const agent = { session: { id: 'reader', header: { cwd: root }, snapshotEvents: () => [] } }
  let callNo = 0
  async function call(name, args, record = true) {
    const result = await executeOne(tools, { name, arguments: args, callId: 'call-' + ++callNo, signal: new AbortController().signal, agent })
    assert.equal(result.isError, false, JSON.stringify(result))
    const text = result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
    assert.ok(!text.includes(runtime), 'internal storage paths must not reach the model')
    assert.deepEqual(JSON.parse(text), result.value, 'native and structured callers must receive the same facts')
    assertPublic(result.value)
    if (record) records.push({ tool: name, args, value: result.value })
    return result.value
  }
  const paper = fixture.documentId.slice(0, 8)
  const invalidSelector = await executeOne(tools, { name: 'Paper_read', arguments: { action: 'section', paper, sectionTitle: 'Methods' },
    callId: 'invalid-selector', signal: new AbortController().signal, agent })
  assert.ok(invalidSelector.isError || invalidSelector.value?.ok === false)
  assert.ok(!JSON.stringify(invalidSelector).includes(runtime))
  const analysis = await call('Paper_analysis', { source: fixture.pdf })
  assert.equal(analysis.mode, 'result')
  assert.equal(analysis.papers[0].documentId, fixture.documentId)
  assert.equal(analysis.papers[0].sourceDir, root)
  const outline = await call('Paper_read', { action: 'outline', paper, chars: true })
  assert.match(outline.text, /1.1 Details/)
  for (const chars of [undefined, false]) {
    const compact = await call('Paper_read', { action: 'outline', paper, ...(chars === undefined ? {} : { chars }) })
    assert.deepEqual(compact.sections, outline.sections.map(({ chars, ...section }) => section))
    assert.ok(compact.sections.every(section => !Object.hasOwn(section, 'chars')))
  }
  let outlineText = ''
  const outlineIds = []
  for (let cursor = 0;;) {
    const page = await call('Paper_read', { action: 'outline', paper, maxChars: 17, offset: cursor }, false)
    outlineText += page.text
    outlineIds.push(...page.sections.map(section => section.blockId))
    if (!page.truncated) break
    assert.ok(page.nextOffset > cursor)
    cursor = page.nextOffset
  }
  assert.equal(outlineText, outline.text)
  assert.deepEqual(outlineIds, outline.sections.map(section => section.blockId))
  const duplicateBatch = await call('Paper_read', { action: 'outline', papers: [paper, fixture.documentId], maxChars: 17 }, false)
  assert.equal(duplicateBatch.ok, true, JSON.stringify(duplicateBatch))
  assert.equal(duplicateBatch.outlines, undefined, '同一篇写两遍折成一次读，仍走单篇回执')
  assert.ok(duplicateBatch.text.length > 0)
  const batchCursor = await call('Paper_read', { action: 'outline', papers: [paper], offset: 17 }, false)
  assert.equal(batchCursor.code, 'INVALID_OFFSET', '数组形式的请求不接受续读游标')
  const singleCursor = await call('Paper_read', { action: 'outline', paper, offset: 17 }, false)
  assert.equal(singleCursor.offset, 17, '单篇 paper 才是续读入口')
  const unknownBatch = await call('Paper_read', { action: 'outline', papers: [paper, 'no-such-paper'] }, false)
  assert.equal(unknownBatch.ok, false)
  assert.equal(unknownBatch.code, 'PAPER_NOT_FOUND')
  assert.equal(unknownBatch.failures.length, 1)
  assert.equal((await call('Paper_read', { action: 'section', paper, section: '1 Introduction', from: 100, to: 200 })).code, 'INVALID_ARGUMENTS')
  for (const action of ['section', 'translation']) {
    const ambiguous = await call('Paper_read', { action, paper, section: 'Shared Results' })
    assert.equal(ambiguous.code, 'AMBIGUOUS_SECTION')
    assert.equal(ambiguous.candidates.length, 2)
    if (action !== 'section') continue
    for (const [index, candidate] of ambiguous.candidates.entries()) {
      const selected = await call('Paper_read', { action: 'section', paper, section: '[b:' + candidate.blockId + ']', scope: 'self' })
      assert.ok(selected.text.includes(index === 0 ? 'First independent example.' : 'Second independent example.'))
      assert.ok(!selected.text.includes(index === 0 ? 'Second independent example.' : 'First independent example.'))
    }
  }
  let offset = 0
  let reconstructed = ''
  for (let count = 0; count < 100; count += 1) {
    const page = await call('Paper_read', { action: 'section', paper, section: blocks[1].id, offset }, false)
    assert.equal(page.ok, true)
    assert.ok(Buffer.byteLength(page.text) <= MAX_TEXT_BYTES)
    assert.ok(!page.text.includes('\uFFFD'))
    reconstructed += page.text
    if (!page.truncated) break
    assert.ok(page.nextOffset > offset)
    offset = page.nextOffset
  }
  assert.equal(reconstructed, sliceText(blocks, 1, 5))
  assert.equal((await call('Paper_library', { action: 'rebuild', target: 'outline', paper })).maintenance.dryRun, true)
  assert.equal((await call('Paper_library', { action: 'rebuild', target: 'outline', paper, dryRun: false })).ok, true)
  assert.equal((await call('Paper_library', { action: 'rebuild', target: 'index', dryRun: false })).ok, true)
  assert.equal((await call('Paper_read', { action: 'audit', paper })).ok, true)
  const searched = await call('Paper_read', { action: 'search', paper, query: 'temporal', order: 'paper' })
  assert.equal(searched.hits[0].blockId, blocks[4].id)
  assert.equal(searched.hits[0].section.blockId, blocks[3].id)
  const punctuatedSearch = await call('Paper_read', { action: 'search', paper, query: 'What is temporal, decay?' })
  assert.equal(punctuatedSearch.hits[0].blockId, blocks[4].id)
  const unrelatedSearch = await call('Paper_read', { action: 'search', paper, query: 'temporal absentkeyword' })
  assert.equal(unrelatedSearch.total, 0)
  const rootText = await call('Paper_read', { action: 'blocks', paper, blockId: blocks[0].id })
  assert.equal(rootText.text, '# Synthetic Paper')
  const selection = await routes.get('/api/dsh-paper/select-ask').fetch(new Request('http://127.0.0.1/api/dsh-paper/select-ask', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      sessionId: 'reader', documentId: fixture.documentId, blockId: blocks[4].id,
      quote: 'Temporal decay', question: 'Explain this passage.',
    }),
  }))
  assert.equal(selection.status, 200)
  assert.equal((await selection.json()).delivered, true)
  const selectionMessage = ctx.get('paperTestMessages').at(-1)
  assert.ok(!JSON.stringify(selectionMessage).includes(runtime))
  const selectionText = selectionMessage.content[0].text
  assert.match(selectionText, /Paper_read/)
  const selectedPaper = /论文 id：([a-f0-9]{64})/.exec(selectionText)?.[1]
  const selectedBlock = /所在段落：([^\n]+)/.exec(selectionText)?.[1]
  assert.equal(selectedPaper, fixture.documentId)
  assert.equal(selectedBlock, blocks[4].id)
  assert.equal((await call('Paper_read', { action: 'blocks', paper: selectedPaper, blockId: selectedBlock })).text, blocks[4].sourceText)
  records.push({ route: '/select-ask', message: selectionText })
  const missingText = await call('Paper_read', { action: 'section', paper, section: 'B Missing Text' })
  assert.equal(missingText.code, 'SECTION_TEXT_UNAVAILABLE')
  assert.deepEqual(missingText.readPages, [6])
  const visualText = await call('Paper_read', { action: 'section', paper, section: 'C Image Evidence' })
  assert.match(visualText.notice, /图内内容/)
  assert.deepEqual(visualText.readPages, [7])
  const firstSearchPage = await call('Paper_read', { action: 'search', paper, query: 'independent', limit: 1 })
  assert.equal(firstSearchPage.truncated, true)
  assert.equal(firstSearchPage.nextOffset, 1)
  const lastSearchPage = await call('Paper_read', { action: 'search', paper, query: 'independent', limit: 1, offset: firstSearchPage.nextOffset })
  assert.equal(lastSearchPage.nextOffset, undefined)
  assert.equal(lastSearchPage.truncated, undefined)
  assert.notEqual(firstSearchPage.hits[0].blockId, lastSearchPage.hits[0].blockId)
  assert.equal(firstSearchPage.total, firstSearchPage.hits.length + lastSearchPage.hits.length)
  const emptySearchPage = await call('Paper_read', { action: 'search', paper, query: 'nonexistent' })
  assert.equal(emptySearchPage.total, 0)
  assert.equal(emptySearchPage.nextOffset, undefined)
  const exampleBlocks = blocks.filter(block => /^(First|Second) independent example\.$/.test(block.sourceText))
  const exampleTranslations = exampleBlocks.map((block, index) => ({ id: block.id, zh: index === 0 ? '第一个独立示例。' : '第二个独立示例。' }))
  await writeFile(join(fixture.assetsDir, 'Synthetic Paper.translation.json'), JSON.stringify({ blocks: [
    { id: blocks[4].id, zh: '时间衰减有助于记忆。' }, ...exampleTranslations,
  ] }))
  const translated = await call('Paper_read', { action: 'translation', paper, section: blocks[3].id })
  assert.deepEqual(translated.translation, [{ blockId: blocks[4].id, zh: '时间衰减有助于记忆。' }])
  const ambiguousTranslation = await call('Paper_read', { action: 'translation', paper, section: 'Shared Results' }, false)
  for (const [index, candidate] of ambiguousTranslation.candidates.entries()) {
    const selected = await call('Paper_read', { action: 'translation', paper, section: '[b:' + candidate.blockId + ']', scope: 'self' })
    assert.deepEqual(selected.translation, [{ blockId: exampleBlocks[index].id, zh: exampleTranslations[index].zh }])
  }
  const translationPath = join(fixture.assetsDir, 'Synthetic Paper.translation.json')
  const staleData = JSON.stringify({ blocks: [
    { id: blocks[4].id, zh: 'STALE_TRANSLATION_DO_NOT_USE', sourceHash: sourceHashOf({ sourceText: 'previous text' }) },
    ...exampleTranslations,
  ] })
  await writeFile(translationPath, staleData)
  const stale = await call('Paper_read', { action: 'translation', paper, section: blocks[3].id })
  assert.equal(stale.translation, undefined)
  assert.equal(stale.staleTranslationCount, 1)
  assert.match(stale.notice, /过期/)
  const htmlExport = await call('Paper_library', { action: 'html', paper })
  assert.equal(htmlExport.ok, true)
  const htmlResponse = await routes.get('/api/dsh-paper/export').fetch(new Request('http://127.0.0.1' + htmlExport.url))
  assert.equal(htmlResponse.status, 200)
  const html = await htmlResponse.text()
  assert.ok(html.includes('第一个独立示例。'), 'the persisted translation envelope must reach the exported HTML')
  assert.ok(!html.includes('STALE_TRANSLATION_DO_NOT_USE'))
  assert.ok(!html.includes('mixed layout text'), 'the canonical title must survive the reader merge and export')
  assert.equal(await readFile(translationPath, 'utf8'), staleData, 'stale translations remain preserved on disk')
  const details = await call('Paper_read', { action: 'blocks', paper, blockId: blocks[4].id })
  assert.equal(details.text, blocks[4].sourceText)
  assert.deepEqual(details.blockIds, [blocks[4].id])
  assert.equal((await call('Paper_read', { action: 'section', paper, section: '' })).code, 'SECTION_REQUIRED')
  const bibliography = { publicationTitle: 'Synthetic Journal', volume: '12', issue: '3', pages: '20-30', doi: '10.0000/synthetic' }
  assert.equal((await call('Paper_library', { action: 'metadata', paper, fields: bibliography })).ok, true)
  const originalContent = await readFile(fixture.contentPath)
  try {
    await writeFile(fixture.contentPath, JSON.stringify([
      { type: 'text', text: 'Synthetic Paper', text_level: 1, page_idx: 0 },
      { type: 'text', text: 'Mofasshara Rafique Independent Researcher Switzerland', page_idx: 0 },
      { type: 'text', text: 'Abstract', text_level: 1, page_idx: 0 },
    ]))
    const authors = ['Mofasshara Rafique', 'Laurent Bindschaedler']
    await call('Paper_library', { action: 'metadata', paper, fields: { authors } })
    const complete = await call('Paper_library', { action: 'get', paper })
    assert.deepEqual(complete.papers[0].authors, authors)
    assert.notEqual(complete.papers[0].authorsEtal, true)
    const completeCitation = await call('Paper_library', { action: 'citation', paper, format: 'bibtex' })
    assert.deepEqual((await parseBibliography(completeCitation.citation, 'bibtex'))[0].author.map(creatorName), authors)
    assert.ok(!completeCitation.citation.includes('and others'))
    const namedAuthors = ['Research and Development, Inc.', 'John Doe, Jr.']
    await call('Paper_library', { action: 'metadata', paper, fields: { authors: namedAuthors } })
    const namedGet = await call('Paper_library', { action: 'get', paper })
    const namedMeta = await call('Paper_read', { action: 'meta', paper })
    assert.deepEqual(namedGet.papers[0].authors, namedAuthors)
    assert.deepEqual(namedMeta.paper.authors, namedAuthors)
    assert.notEqual(namedGet.papers[0].authorsEtal, true)
    const namedCitation = await call('Paper_library', { action: 'citation', paper, format: 'apa' })
    for (const author of namedAuthors) assert.ok(namedCitation.citation.includes(author))
    assert.ok(!namedCitation.citation.includes('et al.'))
  } finally {
    await writeFile(fixture.contentPath, originalContent)
    await call('Paper_library', { action: 'metadata', paper, fields: { authors: ['Synthetic Author'] } }, false)
  }
  const get = await call('Paper_library', { action: 'get', paper })
  const meta = await call('Paper_read', { action: 'meta', paper })
  assert.deepEqual(get.papers[0].bibliography, meta.paper.bibliography)
  assert.equal(get.papers[0].sourcePdfPath, fixture.pdf)
  assert.equal(meta.paper.sourcePdfPath, fixture.pdf)
  const manifestPath = join(fixture.assetsDir, 'Synthetic Paper.dsh-paper.json')
  const originalManifest = await readFile(manifestPath, 'utf8')
  const authoritative = JSON.parse(originalManifest)
  authoritative.metadata.title = 'Authoritative Title'
  authoritative.metadata.authors = ['Authoritative Author']
  authoritative.metadata.year = '2024'
  await writeFile(manifestPath, JSON.stringify(authoritative))
  const recoveredGet = await call('Paper_library', { action: 'get', paper }, false)
  const recoveredMeta = await call('Paper_read', { action: 'meta', paper }, false)
  assert.equal(recoveredGet.papers[0].title, 'Authoritative Title')
  assert.equal(recoveredMeta.paper.title, 'Authoritative Title')
  assert.deepEqual(recoveredMeta.paper.authors, ['Authoritative Author'])
  assert.equal(recoveredMeta.paper.year, '2024')
  await writeFile(manifestPath, originalManifest)
  assert.equal(meta.paper.sourceDir, root)
  assert.equal(meta.paper.blocks, blocks.length)
  const citation = await call('Paper_library', { action: 'citation', paper, format: 'bibtex' })
  assert.match(citation.citation, /Synthetic Journal/)
  assert.equal((await call('Paper_library', { action: 'metadata', paper, fields: { title: '', authors: [], year: '' } })).ok, true)
  const cleared = await call('Paper_library', { action: 'get', paper })
  assert.equal(cleared.papers[0].authors, undefined)
  assert.equal(cleared.papers[0].year, undefined)
  const clearedMeta = await call('Paper_read', { action: 'meta', paper })
  assert.deepEqual(clearedMeta.paper.authors, [])
  assert.equal(clearedMeta.paper.year, '')
  const clearedCitation = await call('Paper_library', { action: 'citation', paper, format: 'bibtex' })
  assert.ok(!clearedCitation.citation.includes('author ='))
  assert.doesNotMatch(clearedCitation.citation, /year\s*=/)
  assert.match(clearedCitation.citation, /title\s*=\s*\{\}/)
  await call('Paper_library', { action: 'metadata', paper, fields: { title: 'Synthetic Paper', authors: ['Synthetic Author'], year: '2026' } })
  const enrichmentPreview = await call('Paper_library', { action: 'metadata', paper, enrich: true })
  assert.equal(enrichmentPreview.enrichment.dryRun, true)
  assert.equal(enrichmentPreview.enrichment.fields.publisher, 'Synthetic Publisher')
  const enrichmentApplied = await call('Paper_library', { action: 'metadata', paper, enrich: true, dryRun: false })
  assert.equal(enrichmentApplied.enrichment.fields.publisher, 'Synthetic Publisher')
  const enrichedGet = await call('Paper_library', { action: 'get', paper })
  assert.equal(enrichedGet.papers[0].bibliography.publisher, 'Synthetic Publisher')
  assert.equal(enrichedGet.papers[0].metadataSources.find(row => row.field === 'publisher').provider, 'crossref')
  assert.equal(metadataRequests, 1, 'preview and apply share one provider lookup')
  await call('Paper_library', { action: 'metadata', paper, fields: { doi: '10.0000/unreachable' } }, false)
  const unreachableManifest = await readFile(manifestPath)
  try {
    const unreachable = await call('Paper_library', { action: 'metadata', paper, enrich: true })
    assert.equal(unreachable.ok, false)
    assert.equal(unreachable.code, 'METADATA_NETWORK')
    assert.match(unreachable.notice, /doi\.org.*网络或代理/)
    assert.deepEqual(await readFile(manifestPath), unreachableManifest)
  } finally {
    await call('Paper_library', { action: 'metadata', paper, fields: { doi: '10.0000/synthetic' } }, false)
  }
  const originalBindingRecord = (await repository.snapshot()).documents[fixture.documentId]
  try {
    await call('Paper_library', { action: 'metadata', paper, fields: { doi: '', url: '', authors: ['Other Author'] } }, false)
    const beforeConflictingBinding = await readFile(manifestPath)
    const refused = await call('Paper_library', { action: 'metadata', paper, enrich: true,
      identifier: '10.0000/synthetic', dryRun: false }, false)
    assert.equal(refused.ok, false)
    assert.match(refused.notice, /首位作者/)
    assert.deepEqual(await readFile(manifestPath), beforeConflictingBinding)
  } finally { await repository.saveDocument(originalBindingRecord) }
  const note = await call('Paper_annotate', { paper, blockId: blocks[4].id, text: 'A synthetic observation.' })
  assert.ok(note.written[0].id)
  const discussionPath = join(fixture.assetsDir, 'Synthetic Paper.discussion.json')
  const discussionBefore = await readFile(discussionPath)
  const contentBefore = await readFile(fixture.contentPath)
  try {
    await writeFile(fixture.contentPath, '{unreadable blocks')
    const rejected = await call('Paper_annotate', { paper, blockId: blocks[4].id, text: 'must not be written' })
    assert.equal(rejected.code, 'BLOCKS_UNAVAILABLE')
    assert.deepEqual(await readFile(discussionPath), discussionBefore)
  } finally { await writeFile(fixture.contentPath, contentBefore) }
  const notes = await call('Paper_read', { action: 'notes', paper })
  assert.equal(notes.threads[0].id, note.written[0].id)
  assert.equal((await call('Paper_annotate', { action: 'delete', paper, threadId: note.written[0].id })).ok, true)
  assert.equal((await call('Paper_read', { action: 'notes', paper })).threads, undefined)
  const exported = await call('Paper_library', { action: 'notes', paper })
  assert.ok(exported.url?.startsWith('/api/dsh-paper/export?'))
  const download = await routes.get('/api/dsh-paper/export').fetch(new Request('http://127.0.0.1' + exported.url))
  assert.equal(download.status, 200)
  assert.match(download.headers.get('content-disposition'), /^attachment/)
  assert.match(await download.text(), /Synthetic/)
  assert.equal((await call('Paper_library', { action: 'inject', paper })).ok, true)
  const selected = await call('Paper_library', { action: 'list', injected: true, compact: true })
  assert.deepEqual(selected.papers.map(paper => paper.documentId), [fixture.documentId])
  const injected = await ctx.waterfall('agent/pre-step', { agent, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  const injectedText = injected.messages[0].content[0].text
  assert.match(injectedText, /Synthetic Paper/)
  assert.ok(injectedText.includes('<paper-id>' + fixture.documentId + '</paper-id>'))
  assert.ok(!injectedText.includes(runtime))
  assert.equal((await call('Paper_read', { action: 'section', paper: 'Synthetic Paper', section: blocks[3].id })).ok, true)
  assert.equal((await call('Paper_library', { action: 'uninject', paper })).ok, true)
  agent.session.snapshotEvents = () => [{ type: 'user/message', data: injected.messages[0] }]
  const removed = await ctx.waterfall('agent/pre-step', { agent, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.match(removed.messages[0].content[0].text, /取消注入/)

  const selectedAgain = await routes.get('/api/dsh-paper/selection').fetch(new Request('http://127.0.0.1/api/dsh-paper/selection', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'reader', documentIds: [fixture.documentId], selected: true }),
  }))
  assert.equal(selectedAgain.status, 200)
  let closeReader
  const clientDisposers = []
  const { client } = loadClient()
  client.apply({
    effect(setup) { const dispose = setup(); if (typeof dispose === 'function') clientDisposers.push(dispose); return dispose },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: { registerCloseHandler(kind, handler) { assert.equal(kind, 'dsh-paper'); closeReader = handler; return () => { closeReader = undefined } } },
    slots: { inject(_, setup) { return setup() }, register() { return () => {} } },
  })
  const fetchBeforeClose = globalThis.fetch
  let closedRequest
  const closePosted = new Promise(resolve => { closedRequest = resolve })
  globalThis.fetch = (url, options) => {
    assert.equal(url, '/api/dsh-paper/selection')
    assert.deepEqual(JSON.parse(options.body), { sessionId: 'reader', documentIds: [fixture.documentId], selected: false })
    const response = routes.get(url).fetch(new Request('http://127.0.0.1' + url, options))
    closedRequest(response)
    return response
  }
  try {
    closeReader('reader', { contentId: 'dsh-resource://paper/' + fixture.documentId })
    assert.equal((await closePosted).status, 200)
    assert.deepEqual((await call('Paper_library', { action: 'list', injected: true, compact: true })).papers, [])
  } finally {
    globalThis.fetch = fetchBeforeClose
    clientDisposers.reverse().forEach(dispose => dispose())
  }

  const entry = [...ctx.get('loader').entries()].find(entry => entry.options.name === pluginUrl)
  assert.ok(entry)
  await entry.update({ disabled: true })
  await ctx.get('loader').await()
  for (const name of names) assert.equal(tools.get(name), undefined, 'dispose must remove ' + name)
  await entry.update({ disabled: false })
  await ctx.get('loader').await()
  for (const name of names) assert.ok(tools.get(name), 'reload must restore ' + name)
  await routes.get('/api/dsh-paper/state').fetch(new Request('http://127.0.0.1/api/dsh-paper/state?sessionId=reader'))
  const reloaded = await call('Paper_library', { action: 'get', paper })
  assert.equal(reloaded.papers[0].bibliography.volume, '12')
  assert.equal(reloaded.papers[0].sourcePdfPath, fixture.pdf)
  const toolsEntry = [...ctx.get('loader').entries()].find(entry => entry.options.name === pathToFileURL(host.resolve('@deepseek-ai/dsh-tools')).href)
  await toolsEntry.update({ disabled: true })
  await ctx.get('loader').await()
  assert.equal(ctx.get('tools'), undefined, 'disabled tools service must leave the scope')
  assert.throws(() => tools.get(names[0]), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
  await toolsEntry.update({ disabled: false })
  await ctx.get('loader').await()
  tools = ctx.get('tools')
  for (const name of names) assert.ok(tools.get(name), 'service recovery must restore ' + name)
  assert.equal((await call('Paper_read', { action: 'meta', paper })).ok, true)

  const table = '<table><tr><td>uniqueassetdescription and children 中文</td></tr></table>'
  const code = '```json\n{"uniqueassetconfiguration": true}\n```'
  const legacyMarkdown = '<!-- b:p1-h1 -->\n# Asset Paper\n\n' + table + '\n\n<!-- b:p2-h1 -->\n## Settings\n\n' + code + '\n'
  const assetFixture = await seedStoredDocument(join(root, 'asset-paper'), {
    pdfName: 'Asset Paper.pdf', pdfBytes: '%PDF-1.7 captionless asset fixture', markdown: legacyMarkdown,
    contentList: [
      { type: 'text', text: 'Asset Paper', text_level: 1 },
      { type: 'table', table_body: table },
      { type: 'code', code_body: code, page_idx: 1 },
      { type: 'text', text: 'Settings', text_level: 2, page_idx: 1 },
    ],
  })
  const assetRecord = Object.values(JSON.parse(await readFile(assetFixture.statePath, 'utf8')).documents)[0]
  const assetDir = join(runtime, 'library', assetFixture.documentId)
  await mkdir(assetDir, { recursive: true })
  for (const suffix of ['.md', '.content.json', '.outline.md']) {
    await copyFile(join(assetFixture.assetsDir, 'Asset Paper' + suffix), join(assetDir, 'Asset Paper' + suffix))
  }
  await copyFile(assetFixture.pdf, join(assetDir, 'Asset Paper.pdf'))
  assetRecord.pdfPath = join(assetDir, 'Asset Paper.pdf')
  assetFixture.assetsDir = assetDir
  assetFixture.markdownPath = join(assetDir, 'Asset Paper.md')
  assetFixture.contentPath = join(assetDir, 'Asset Paper.content.json')
  const assetContentBefore = await readFile(assetFixture.contentPath)
  await repository.saveDocument(assetRecord)
  const assetsPaper = assetFixture.documentId.slice(0, 8)
  for (const [query, blockId] of [['uniqueassetdescription', 'p1-t1'], ['uniqueassetconfiguration', 'p2-c1'], ['中文', 'p1-t1']]) {
    const found = await call('Paper_read', { action: 'search', paper: assetsPaper, query })
    assert.equal(found.engine, query === '中文' ? 'scan' : 'index')
    assert.deepEqual(found.hits.map(hit => hit.blockId), [blockId])
    const read = await call('Paper_read', { action: 'blocks', paper: assetsPaper, blockId })
    assert.ok(read.text.includes(query))
    assert.deepEqual(read.blockIds, [blockId])
  }
  const assetRebuild = await call('Paper_library', { action: 'rebuild', target: 'index', dryRun: false })
  assert.equal(assetRebuild.ok, true)
  assert.equal((await call('Paper_read', { action: 'search', paper: assetsPaper, query: 'uniqueassetconfiguration' }, false)).hits[0].blockId, 'p2-c1')
  const assetNote = await call('Paper_annotate', { paper: assetsPaper, blockId: 'p1-t1', quote: 'uniqueassetdescription', text: 'A note on the table body.' }, false)
  assert.equal(assetNote.ok, true)
  const assetNotes = await call('Paper_read', { action: 'notes', paper: assetsPaper }, false)
  assert.equal(assetNotes.threads[0].blockId, 'p1-t1')
  assert.notEqual(assetNotes.threads[0].orphan, true)
  const assetExport = await call('Paper_library', { action: 'html', paper: assetsPaper })
  const assetDownload = await routes.get('/api/dsh-paper/export').fetch(new Request('http://127.0.0.1' + assetExport.url))
  assert.equal(assetDownload.status, 200)
  const assetHtml = await assetDownload.text()
  assert.ok(assetHtml.includes('uniqueassetdescription'))
  assert.ok(assetHtml.includes('uniqueassetconfiguration'))
  assert.ok(assetHtml.includes('A note on the table body.'))
  assert.equal(await readFile(assetFixture.markdownPath, 'utf8'), legacyMarkdown, 'legacy Markdown is never rewritten')
  const assetDiscussion = await readFile(join(assetFixture.assetsDir, 'Asset Paper.discussion.json'))
  await entry.update({ disabled: true })
  await ctx.get('loader').await()
  await entry.update({ disabled: false })
  await ctx.get('loader').await()
  await routes.get('/api/dsh-paper/state').fetch(new Request('http://127.0.0.1/api/dsh-paper/state?sessionId=reader'))
  assert.equal((await call('Paper_read', { action: 'search', paper: assetsPaper, query: 'uniqueassetdescription' }, false)).hits[0].blockId, 'p1-t1')
  assert.deepEqual(await readFile(join(assetFixture.assetsDir, 'Asset Paper.discussion.json')), assetDiscussion)
  assert.equal(await readFile(assetFixture.markdownPath, 'utf8'), legacyMarkdown)
  assert.deepEqual(await readFile(assetFixture.contentPath), assetContentBefore)
  const after = await Promise.all([fixture.pdf, fixture.markdownPath, fixture.contentPath].map(path => readFile(path)))
  assert.deepEqual(after, original, 'PDF and parsed content must remain byte-identical')

  const importedData = '@article{imported2026, title={Imported Citation Example}, author={Doe, Jane}, year={2026}, doi={10.1234/imported-example}, journal={Import Journal}}'
  const previewImport = await call('Paper_library', { action: 'import', format: 'bibtex', data: importedData })
  assert.equal(previewImport.importReport.dryRun, true)
  assert.equal(previewImport.importReport.imported, 1)
  const imported = await call('Paper_library', { action: 'import', format: 'bibtex', data: importedData, dryRun: false })
  const importedId = imported.papers[0].documentId
  const importedInfo = await call('Paper_library', { action: 'get', paper: importedId })
  assert.equal(importedInfo.papers[0].bibliographicOnly, true)
  assert.equal(importedInfo.papers[0].readable, false)
  const ris = await call('Paper_library', { action: 'citation', paper: importedId, format: 'ris' })
  assert.match(ris.citation, /TY  - JOUR/)
  const styleCatalog = await call('Paper_library', { action: 'styles' })
  assert.ok(styleCatalog.styleCatalog.styles.some(style => style.key === 'nature'))
  await call('Paper_library', { action: 'style-select', style: 'nature', locale: 'en-US' })
  const formatted = await call('Paper_library', { action: 'citation', paper: importedId, format: 'csl' })
  assert.match(formatted.citation, /Imported Citation Example/)
  assert.match(formatted.citation, /Doe/)
  const bibliographyExport = await call('Paper_library', { action: 'export', papers: [importedId, fixture.documentId], format: 'csl-json' })
  const bibliographyDownload = await routes.get('/api/dsh-paper/export').fetch(new Request('http://127.0.0.1' + bibliographyExport.url))
  assert.equal(bibliographyDownload.status, 200)
  const downloadedBibliography = await bibliographyDownload.json()
  assert.equal(downloadedBibliography.length, 2)
  assert.equal(downloadedBibliography[0].author[0].family, 'Doe')
  assert.equal(downloadedBibliography[0].DOI, '10.1234/imported-example')

  const identifierContent = [...contentList,
    { type: 'text', text: 'GPT-3 and IL-10 were assessed in 4 experiments after 6 hours. The integer codes are 0 and 05.', page_idx: 7 },
    { type: 'text', text: 'GPT-4 and IL-6 meet the 0.05 threshold. Caféine remains a whole word.', page_idx: 7 },
  ]
  const identifierBlocks = splitBlocks(identifierContent)
  await writeFile(fixture.contentPath, JSON.stringify(identifierContent))
  await writeFile(fixture.markdownPath, markBlocks(sliceText(identifierBlocks, 0, identifierBlocks.length), identifierBlocks).markdown)
  for (const query of ['GPT-4', 'IL-6', '0.05', 'caféine']) {
    const result = await call('Paper_read', { action: 'search', paper, query })
    assert.deepEqual(result.hits.map(hit => hit.blockId), [identifierBlocks.at(-1).id])
  }
  assert.equal((await call('Paper_read', { action: 'search', paper, query: 'caf' })).total, 0)
  const identifierBody = await call('Paper_read', { action: 'blocks', paper, blockId: identifierBlocks.at(-1).id })
  assert.equal(identifierBody.text, identifierContent.at(-1).text)

  const mixedContent = [...identifierContent,
    { type: 'text', text: '3 Mixed content', text_level: 1, page_idx: 8 },
    { type: 'text', text: 'H<sub>y</sub>brid notations use `<span>`, <payload> and $a<b>c$.', page_idx: 8 },
    { type: 'code', code_body: '```cpp\nstd::vector<int> values;\nconst char* example = "<b>retrieval</b>";\n```', page_idx: 8 },
    { type: 'equation', text: '$$\na<b>c \\tag{3}\n$$', page_idx: 8 },
    { type: 'table', table_body: '<table><tr><th>Model</th><th>Score</th></tr><tr><td>Fusion</td><td>92.5</td></tr></table>', table_footnote: ['Scores are percentages.'], page_idx: 8 },
    { type: 'image', image_caption: ['Figure 3: credible intervals.'], page_idx: 8 },
    { type: 'ref_text', text: 'García et al. Bayesian measurement, 2026.', page_idx: 8 },
    { type: 'text', text: 'Neural <a data-source="attributeonlynoise">retrieval</a> costs $5 <b>per</b> item and $10 per bundle. <svg data-source="svghostnoise"><path d="pathonlynoise"/></svg>', page_idx: 8 },
  ]
  const mixedBlocks = splitBlocks(mixedContent)
  const mixedTable = mixedContent.find(item => item.type === 'table').table_body
  await writeFile(fixture.contentPath, JSON.stringify(mixedContent) + '\n')
  // Parser Markdown retains the formatting used to locate sourceText; model-facing rendering folds it.
  let mixedSource = sliceText(mixedBlocks, 0, mixedBlocks.length)
  for (const block of mixedBlocks.filter(block => block.page === 9 && block.type === 'para')) {
    mixedSource = mixedSource.replace(plainInlineText(block.sourceText), block.sourceText)
  }
  const mixedMarkdown = markBlocks(mixedSource.replace(tableToGfm(mixedTable), mixedTable), mixedBlocks).markdown
  await writeFile(fixture.markdownPath, mixedMarkdown)
  for (const [query, expected] of [['span', ['p9-p1']], ['int', ['p9-c1']], ['"a<b>c"', ['p9-p1', 'p9-e1']],
    ['Fusion 92.5', ['p9-t1']], ['credible intervals', ['p9-f1']], ['García', ['p9-r1']],
    ['"neural retrieval"', ['p9-p2']], ['"per item"', ['p9-p2']], ['H<sub>y</sub>brid notations', ['p9-p1']],
    ['"neural <i>retrieval</i>"', ['p9-p2']], ['"<a>neural retrieval</a>"', ['p9-p2']],
    ['"`<b>retrieval</b>`"', ['p9-c1']], ['attributeonlynoise', []], ['svghostnoise', []], ['pathonlynoise', []]]) {
    const found = await call('Paper_read', { action: 'search', paper, query })
    assert.deepEqual((found.hits ?? []).map(hit => hit.blockId).sort(), expected.sort())
  }
  const mixedSection = await call('Paper_read', { action: 'section', paper, section: '3 Mixed content' })
  assert.deepEqual(mixedSection.readPages, [9])
  for (const fragment of ['Hybrid notations', '`<span>`', '<payload>', '$a<b>c$', 'std::vector<int>', '\\tag{3}', '| Fusion | 92.5 |', 'Scores are percentages.', 'credible intervals', 'García', 'costs $5 per item and $10 per bundle.']) {
    assert.ok(mixedSection.text.includes(fragment), fragment)
  }
  const mixedCode = await call('Paper_read', { action: 'blocks', paper, blockId: 'p9-c1' })
  assert.equal(mixedCode.text, mixedContent.find(item => item.type === 'code').code_body)
  const mixedNote = await call('Paper_annotate', { paper, blockId: 'p9-c1', quote: 'std::vector<int>', text: 'Preserve the template parameter <int> when discussing this code.' })
  assert.equal(mixedNote.ok, true)
  const mixedNotes = await call('Paper_read', { action: 'notes', paper })
  assert.equal(mixedNotes.threads[0].quote, 'std::vector<int>')
  assert.notEqual(mixedNotes.threads[0].orphan, true)
  const mixedExport = await call('Paper_library', { action: 'html', paper })
  const mixedDownload = await routes.get('/api/dsh-paper/export').fetch(new Request('http://127.0.0.1' + mixedExport.url))
  assert.equal(mixedDownload.status, 200)
  assert.ok((await mixedDownload.text()).includes('std::vector&lt;int&gt;'))
  assert.equal(await readFile(fixture.markdownPath, 'utf8'), mixedMarkdown)

  const sourceBytes = await Promise.all([fixture.pdf, fixture.markdownPath, fixture.contentPath].map(path => readFile(path)))
  const addressedAnalysis = await call('Paper_analysis', { source: '"' + fixture.documentId.toUpperCase() + '"' })
  assert.equal(addressedAnalysis.mode, 'result')
  assert.equal(addressedAnalysis.papers[0].documentId, fixture.documentId)
  const rivalImport = await call('Paper_library', { action: 'import', format: 'csl-json', dryRun: false,
    data: JSON.stringify([{ id: 'sharp-reference', type: 'article-journal', title: 'C# Retrieval' }]) })
  const rivalId = rivalImport.papers[0].documentId
  assert.equal((await call('Paper_library', { action: 'metadata', paper, fields: { title: 'C++ Retrieval' } })).ok, true)
  const addressedPaper = await call('Paper_library', { action: 'get', paper: 'C++ Retrieval' })
  assert.equal(addressedPaper.papers[0].documentId, fixture.documentId)
  assert.equal((await call('Paper_library', { action: 'tag', paper: 'C++', tag: 'operator-sensitive' })).ok, true)
  assert.ok(!(await call('Paper_library', { action: 'get', paper: rivalId })).papers[0].tags?.includes('operator-sensitive'))
  const addressedCode = await call('Paper_read', { action: 'blocks', paper: 'C++ Retrieval', blockId: '<!-- b:p9-c1 -->' })
  assert.equal(addressedCode.text, mixedCode.text)
  assert.equal((await call('Paper_read', { action: 'blocks', paper: 'C++ Retrieval', blockId: '` `' })).ok, false)
  const inputNote = await call('Paper_annotate', { paper: 'C++ Retrieval', blockId: '`[b:p9-c1]`',
    text: 'Match the named paper before punctuation aliases.' })
  assert.equal(inputNote.ok, true)
  assert.equal(inputNote.documentId, fixture.documentId)
  assert.equal(inputNote.blockId, 'p9-c1')
  const addressedNotes = await call('Paper_read', { action: 'notes', paper: 'C++ Retrieval' })
  assert.ok(addressedNotes.threads.some(thread => thread.id === inputNote.written[0].id && thread.blockId === 'p9-c1'))
  assert.equal((await call('Paper_library', { action: 'metadata', paper, fields: { title: 'कला अध्ययन' } })).ok, true)
  assert.equal((await call('Paper_library', { action: 'get', paper: 'कल अध्ययन' })).ok, false)
  const notesBeforeRejected = await call('Paper_read', { action: 'notes', paper }, false)
  assert.equal((await call('Paper_annotate', { paper: 'कल अध्ययन', text: 'Must not be written to the other title.' })).ok, false)
  for (const blockId of ['b:', '`b:`']) {
    assert.equal((await call('Paper_annotate', { paper, blockId, text: 'Must not fall back to a whole-paper note.' })).ok, false)
  }
  assert.deepEqual((await call('Paper_read', { action: 'notes', paper }, false)).threads, notesBeforeRejected.threads)
  assert.deepEqual(await Promise.all([fixture.pdf, fixture.markdownPath, fixture.contentPath].map(path => readFile(path))), sourceBytes)

  const multilingualContent = [...mixedContent,
    { type: 'text', text: 'Измерение параметров', text_level: 1, page_idx: 9 },
    { type: 'text', text: 'Independent Cyrillic section body.', page_idx: 9 },
  ]
  const multilingualMarkdown = mixedMarkdown + '\n\n<!-- b:p10-h1 -->\n# Измерение параметров\n\n<!-- b:p10-p1 -->\nIndependent Cyrillic section body.'
  await writeFile(fixture.contentPath, JSON.stringify(multilingualContent))
  await writeFile(fixture.markdownPath, multilingualMarkdown)
  assert.equal((await call('Paper_read', { action: 'section', paper, section: 'мет' })).code, 'SECTION_NOT_FOUND')
  const multilingualSection = await call('Paper_read', { action: 'section', paper, section: 'параметров' })
  assert.deepEqual(multilingualSection.blockIds, ['p10-h1', 'p10-p1'])
  assert.ok(multilingualSection.text.includes('Independent Cyrillic section body.'))
  assert.equal(await readFile(fixture.markdownPath, 'utf8'), multilingualMarkdown)

  assert.equal((await call('Paper_library', { action: 'metadata', paper, fields: { title: 'H₂O Café' } })).ok, true)
  assert.equal((await call('Paper_library', { action: 'metadata', paper: rivalId, fields: { title: 'H2O Café' } })).ok, true)
  const canonicalReference = 'H₂O Cafe\u0301'
  const canonicalPaper = await call('Paper_library', { action: 'get', paper: canonicalReference })
  assert.equal(canonicalPaper.papers[0].documentId, fixture.documentId)
  const canonicalList = await call('Paper_library', { action: 'list', query: 'Cafe\u0301' })
  assert.deepEqual(canonicalList.papers.map(row => row.documentId).sort(), [fixture.documentId, rivalId].sort())
  assert.equal((await call('Paper_library', { action: 'tag', paper: canonicalReference, tag: 'canonical-symbols' })).ok, true)
  assert.ok(!(await call('Paper_library', { action: 'get', paper: rivalId })).papers[0].tags?.includes('canonical-symbols'))
  assert.equal((await call('Paper_read', { action: 'meta', paper: canonicalReference })).paper.documentId, fixture.documentId)
  const canonicalAnalysis = await call('Paper_analysis', { source: fixture.documentId + '\r' + '0'.repeat(64) })
  assert.equal(canonicalAnalysis.mode, 'result')
  assert.deepEqual(canonicalAnalysis.papers.map(row => row.documentId), [fixture.documentId])
  assert.equal(canonicalAnalysis.failures.length, 1)
  const canonicalNoteText = 'Preserve Cafe\u0301, α−β and H₂O as written.'
  const canonicalNote = await call('Paper_annotate', { paper: canonicalReference, blockId: 'p9-c1', text: canonicalNoteText, quote: 'Cafe\u0301' })
  assert.equal(canonicalNote.ok, true)
  assert.equal(canonicalNote.documentId, fixture.documentId)
  const canonicalNotes = await call('Paper_read', { action: 'notes', paper: canonicalReference })
  const persistedCanonicalNote = canonicalNotes.threads.find(thread => thread.id === canonicalNote.written[0].id)
  assert.equal(persistedCanonicalNote.question, canonicalNoteText)
  assert.equal(persistedCanonicalNote.quote, 'Cafe\u0301')
  assert.equal((await call('Paper_library', { action: 'get', paper: 'H₃O Cafe\u0301' })).ok, false)
  assert.equal((await call('Paper_annotate', { paper: 'H₃O Cafe\u0301', text: 'Must not annotate a different formula.' })).ok, false)
  assert.deepEqual((await call('Paper_read', { action: 'notes', paper }, false)).threads, canonicalNotes.threads)

  const technicalTitles = ['H₂O Café', 'H2O Café', 'α−β Models', 'α-β Models']
  const technicalContent = [...multilingualContent, ...technicalTitles.flatMap((title, index) => [
    { type: 'text', text: title, text_level: 1, page_idx: index + 10 },
    { type: 'text', text: 'Independent technical body ' + index + '.', page_idx: index + 10 },
  ])]
  const technicalMarkdown = multilingualMarkdown + technicalTitles.map((title, index) =>
    '\n\n<!-- b:p' + (index + 11) + '-h1 -->\n# ' + title + '\n\n<!-- b:p' + (index + 11) + '-p1 -->\nIndependent technical body ' + index + '.').join('')
  await writeFile(fixture.contentPath, JSON.stringify(technicalContent) + '\n')
  await writeFile(fixture.markdownPath, technicalMarkdown)
  const technicalBytes = await Promise.all([fixture.pdf, fixture.markdownPath, fixture.contentPath].map(path => readFile(path)))
  for (const [index, title] of technicalTitles.entries()) {
    const section = await call('Paper_read', { action: 'section', paper: canonicalReference, section: title.normalize('NFD') })
    assert.deepEqual(section.blockIds, ['p' + (index + 11) + '-h1', 'p' + (index + 11) + '-p1'])
    assert.ok(section.text.includes('Independent technical body ' + index + '.'))
    for (const other of technicalTitles.keys()) if (other !== index) assert.ok(!section.text.includes('Independent technical body ' + other + '.'))
  }
  for (const [index, title] of technicalTitles.entries()) {
    const section = await call('Paper_read', { action: 'section', paper: canonicalReference, section: title.split(' ')[0] })
    if (index === 0) {
      // The document's displayed title and its technical section both contain the literal H₂O.
      assert.equal(section.code, 'AMBIGUOUS_SECTION')
      assert.deepEqual(section.candidates.map(row => row.blockId).sort(), ['p1-h1', 'p11-h1'].sort())
    } else assert.deepEqual(section.blockIds, ['p' + (index + 11) + '-h1', 'p' + (index + 11) + '-p1'])
  }
  assert.equal((await call('Paper_read', { action: 'section', paper: canonicalReference, section: '<sub></sub>' })).code, 'SECTION_REQUIRED')
  assert.deepEqual(await Promise.all([fixture.pdf, fixture.markdownPath, fixture.contentPath].map(path => readFile(path))), technicalBytes)

  const normalize = value => {
    if (Array.isArray(value)) return value.map(normalize)
    if (!value || typeof value !== 'object') return typeof value === 'string' && value.startsWith(root)
      ? '<workspace>' + value.slice(root.length).replaceAll('\\', '/') : value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      ['modifiedAt', 'createdAt', 'answeredAt', 'updatedAt', 'checkedAt'].includes(key) ? '<timestamp>'
        : ['threadId', 'deletedId', 'id'].includes(key) && item === note.written[0].id ? '<thread-id>'
          : ['threadId', 'deletedId', 'id'].includes(key) && item === mixedNote.written[0].id ? '<mixed-thread-id>'
            : ['threadId', 'deletedId', 'id'].includes(key) && item === inputNote.written[0].id ? '<input-thread-id>'
              : ['threadId', 'deletedId', 'id'].includes(key) && item === canonicalNote.written[0].id ? '<canonical-thread-id>' : normalize(item),
    ]))
  }
  const snapshot = JSON.stringify(normalize(records), null, 2) + '\n'

  const snapshotPath = fileURLToPath(new URL('./fixtures/tool-runtime.snapshot.json', import.meta.url))
  if (process.env.DSH_PAPER_RECORD_SNAPSHOT === '1') await writeFile(snapshotPath, snapshot)
  assert.deepEqual(JSON.parse(snapshot), JSON.parse(await readFile(snapshotPath, 'utf8')))
})
