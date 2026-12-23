import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { tempRoot } from './helpers.mjs'
import { executeOne } from './fixtures/execute-one.mjs'
import { PaperRepository } from '../lib/storage.js'
import { hydrateDocument } from '../lib/portable.js'

const require = createRequire(import.meta.url)
const host = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
const load = name => import(pathToFileURL(host.resolve(name)))

test('published parser through Loader preserves reading, search and notes across a rejected reparse', { timeout: 60000 }, async t => {
  const cleanup = []
  const root = tempRoot({ after: hook => cleanup.push(hook) }, 'dsh-paper-parse-entry-')
  const runtime = join(root, 'private-store')
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: Loader } = await load('@deepseek-ai/cordis-plugin-loader')
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); for (const hook of cleanup) await hook() })
  await ctx.plugin((await load('@deepseek-ai/dsh-session-data')).SessionDataService)
  await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default)
  await ctx.plugin(Loader)
  const loader = ctx.get('loader')
  for (const name of ['@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tool-registry-native']) {
    await loader.create({ name: pathToFileURL(host.resolve(name)).href })
  }
  await loader.create({ name: new URL('./fixtures/paper-host-services.mjs', import.meta.url).href })
  await mkdir(runtime, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'fixture-only-key' }))
  const pdf = join(root, 'Paper.pdf')
  await writeFile(pdf, '%PDF-1.7 isolated parser fixture')
  const content = [
    { type: 'text', text: 'Paper', text_level: 1, page_idx: 0 },
    { type: 'text', text: '1 Results', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Distinctive parser evidence survives model fallback.', page_idx: 0 },
  ]
  let incomplete = false
  const inputs = []
  await loader.create({ name: new URL('../lib/index.js', import.meta.url).href, config: {
    runtimeDir: runtime, readPdfMetadata: async () => ({ title: '', author: '', available: true }),
    sdkParse: async input => {
      inputs.push({ model: input.model, language: input.language, ocr: input.ocr })
      if (input.model === 'vlm') throw new Error('fixture VLM failure')
      const path = join(input.outputDir, 'full.md')
      await writeFile(path, '# Paper\n\n# 1 Results\n\nDistinctive parser evidence survives model fallback.\n')
      if (incomplete) return { extract_path: path }
      const structure = join(input.outputDir, 'content_list.json')
      await writeFile(structure, JSON.stringify(content))
      return { extract_path: path, content_list_path: structure }
    },
  } })
  await loader.await()
  const routes = ctx.get('paperTestRoutes')
  const post = (path, body) => routes.get('/api/dsh-paper' + path).fetch(new Request('http://127.0.0.1/api/dsh-paper' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
  assert.equal((await post('/settings', { parseLanguage: 'en', parseOcr: true })).status, 200)
  const added = await (await post('/add', { path: pdf, sessionId: 'reader' })).json()
  const repository = new PaperRepository(runtime)
  const settled = async jobId => {
    const deadline = Date.now() + 20000
    while (true) {
      const state = await repository.snapshot()
      const job = state.jobs[jobId]
      if (job && ['ready', 'failed', 'interrupted'].includes(job.status)) return { state, job }
      if (Date.now() >= deadline) throw new Error('parser did not settle')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  const initial = await settled(added.job.id)
  assert.equal(initial.job.status, 'ready', initial.job.error)
  const document = hydrateDocument(initial.state.documents[initial.job.documentId])
  const tools = ctx.get('tools')
  const agent = { session: { id: 'reader', header: { cwd: root }, snapshotEvents: () => [] } }
  const records = []
  let callId = 0
  const call = async (name, args) => {
    const result = await executeOne(tools, { name, arguments: args, callId: 'parse-call-' + ++callId, signal: new AbortController().signal, agent })
    assert.equal(result.isError, false, JSON.stringify(result))
    assert.ok(!JSON.stringify(result).includes(runtime))
    records.push({ name, args, value: result.value })
    return result.value
  }
  const paper = document.id.slice(0, 8)
  const search = await call('Paper_read', { action: 'search', paper, query: 'Distinctive parser evidence' })
  assert.equal(search.hits[0].blockId, 'p1-p1')
  const section = await call('Paper_read', { action: 'section', paper, section: '1 Results' })
  assert.match(section.text, /Distinctive parser evidence/)
  const annotation = await call('Paper_annotate', { paper, blockId: search.hits[0].blockId, text: 'Verified after parsing.' })
  assert.equal(annotation.ok, true)
  assert.equal((await call('Paper_read', { action: 'notes', paper })).threads.length, 1)
  const paths = [document.markdownPath, document.contentPath, document.outlinePath, document.manifestPath,
    join(runtime, 'library', document.id, 'Paper.discussion.json')]
  const before = await Promise.all(paths.map(path => readFile(path)))
  incomplete = true
  const retry = await (await post('/reparse', { documentId: document.id, sessionId: 'reader' })).json()
  const rejected = await settled(retry.job.id)
  assert.equal(rejected.job.status, 'failed')
  assert.match(rejected.job.error, /缺少新的块列表/)
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before)
  assert.equal((await call('Paper_read', { action: 'search', paper, query: 'Distinctive parser evidence' })).hits[0].blockId, 'p1-p1')
  assert.equal((await call('Paper_read', { action: 'notes', paper })).threads.length, 1)
  assert.deepEqual(inputs, [
    { model: 'vlm', language: 'en', ocr: true }, { model: 'pipeline', language: 'en', ocr: true },
    { model: 'vlm', language: 'en', ocr: true }, { model: 'pipeline', language: 'en', ocr: true },
  ])
  const normalize = value => {
    if (Array.isArray(value)) return value.map(normalize)
    if (!value || typeof value !== 'object') return typeof value === 'string' && value.startsWith(root)
      ? '<workspace>' + value.slice(root.length).replaceAll('\\', '/') : value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
      ['createdAt', 'modifiedAt', 'updatedAt', 'answeredAt'].includes(key) ? '<timestamp>'
        : item === annotation.written[0].id ? '<thread-id>' : normalize(item)]))
  }
  const snapshot = normalize({ inputs, calls: records })
  const snapshotPath = new URL('./fixtures/mineru-entry.snapshot.json', import.meta.url)
  if (process.env.DSH_PAPER_RECORD_SNAPSHOT === '1') await writeFile(snapshotPath, JSON.stringify(snapshot, null, 2) + '\n')
  assert.deepEqual(snapshot, JSON.parse(await readFile(snapshotPath, 'utf8')))
})
