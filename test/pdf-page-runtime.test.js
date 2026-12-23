import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { PaperRepository } from '../lib/storage.js'
import { pageImageCacheDirOf } from '../lib/store-paths.js'
import { seedStoredDocument, tempRoot } from './helpers.mjs'
import { textPdf } from './fixtures/text-pdf.mjs'

const require = createRequire(import.meta.url)
const host = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
const load = name => import(pathToFileURL(host.resolve(name)))

test('Loader PDF 路由按原生文字校验标注，OCR 差异不影响保存、笔记或重读', async t => {
  const cleanup = []
  const root = tempRoot({ after: hook => cleanup.push(hook) }, 'dsh-paper-native-')
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    for (const dispose of cleanup) await dispose()
  })
  const runtime = join(root, 'runtime')
  const fixture = await seedStoredDocument(root, {
    pdfName: 'Native.pdf', pdfBytes: textPdf([{ text: 'Native PDF words.', y: 900 }]),
    markdown: 'OCR has different words.\n',
    contentList: [{ type: 'text', text: 'OCR has different words.', page_idx: 0, bbox: [90, 90, 500, 150] }],
  })
  await copyFile(fixture.pdf, join(fixture.assetsDir, 'Native.pdf'))
  const repository = new PaperRepository(runtime)
  await repository.writeArchivedDocument((await repository.snapshot()).documents[fixture.documentId])
  // The native extractor is the expensive boundary; the shipping routes, block mapping and store stay real.
  const nativeDir = join(pageImageCacheDirOf(runtime, fixture.documentId), 'text')
  await mkdir(nativeDir, { recursive: true })
  await writeFile(join(nativeDir, '1.text.json'), JSON.stringify({
    schemaVersion: 3, page: 1, pageCount: 1, width: 1000, height: 1000,
    words: [{ text: 'Native', bbox: [100, 100, 150, 120] }, { text: 'PDF', bbox: [160, 100, 200, 120] }, { text: 'words.', bbox: [210, 100, 270, 120] }]
      .map(word => ({ ...word, chars: [{ text: word.text, bbox: word.bbox }] })),
  }))
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: Loader } = await load('@deepseek-ai/cordis-plugin-loader')
  const { default: Include } = await load('@deepseek-ai/cordis-plugin-include')
  ctx = new Context()
  await ctx.plugin(Loader)
  ctx.get('loader').builtins.include = Include
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, JSON.stringify([
    { id: 'boundaries', name: new URL('./fixtures/paper-host-services.mjs', import.meta.url).href },
    { id: 'paper', name: process.env.DSH_PAPER_ARTIFACT_ENTRY ? pathToFileURL(process.env.DSH_PAPER_ARTIFACT_ENTRY).href : new URL('../lib/index.js', import.meta.url).href, config: { runtimeDir: runtime } },
  ]))
  await ctx.get('loader').create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.get('loader').await()
  const routes = ctx.get('paperTestRoutes')
  const get = (path, query = '') => routes.get('/api/dsh-paper' + path).fetch(new Request('http://127.0.0.1/api/dsh-paper' + path + '?' + query))
  const post = body => routes.get('/api/dsh-paper/marks').fetch(new Request('http://127.0.0.1/api/dsh-paper/marks', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ documentId: fixture.documentId, ...body }),
  }))
  assert.ok(routes.has('/api/dsh-paper/pdf-page'))
  const page = await get('/pdf-page', 'documentId=' + fixture.documentId + '&page=1')
  assert.equal(page.status, 200)
  const native = await page.json()
  assert.equal(native.pageCount, 1)
  assert.equal(native.hasText, true)
  const [group] = native.groups
  assert.equal(group.text, 'Native PDF words.')
  assert.equal((await get('/pdf-page', 'documentId=../bad&page=1')).status, 400)
  assert.equal((await get('/pdf-page', 'documentId=' + fixture.documentId + '&page=0')).status, 400)
  assert.equal((await get('/pdf-page', 'documentId=' + 'a'.repeat(64) + '&page=1')).status, 404)
  const input = { blockId: group.id, quote: 'Native PDF', sourceLanguage: 'source', pdfPage: 1, color: 'yellow' }
  const added = await post(input)
  assert.equal(added.status, 200)
  const result = await added.json()
  const [mark] = result.marks
  assert.equal(mark.anchor, 'exact')
  assert.equal(mark.pdfPage, 1)
  for (const invalid of [{ quote: 'words not in PDF' }, { blockId: 'missing' }, { sourceLanguage: 'translation' }, { pdfPage: 0 }, { pdfPage: 1.5 }]) {
    assert.equal((await post({ ...input, ...invalid })).status, 400)
  }
  assert.equal((await post({ action: 'update', id: mark.id, color: 'yellow', note: '原页笔记' })).status, 200)
  const response = await get('/reader', 'sessionId=native-reader&documentId=' + fixture.documentId)
  assert.equal(response.status, 200)
  const reopened = await response.json()
  assert.equal(reopened.marks.length, 1)
  assert.equal(reopened.marks[0].pdfPage, 1)
  assert.equal(reopened.marks[0].anchor, 'exact')
  assert.equal(reopened.marks[0].note, '原页笔记')
  const saved = JSON.parse(await readFile(join(fixture.assetsDir, 'Native.reader.json'), 'utf8'))
  assert.equal(saved.marks[0].quote, 'Native PDF')
  assert.equal(saved.marks[0].pdfPage, 1)
  await ctx.fiber.dispose()
  assert.equal(routes.has('/api/dsh-paper/pdf-page'), false, '热换代撤销旧路由')
})
