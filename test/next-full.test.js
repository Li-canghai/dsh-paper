import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { addressKey } from '../lib/next-address.js'
import { join, relative } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { executeOne } from './fixtures/execute-one.mjs'
import { apply, API_BASE, Config } from '../lib/index.js'
import { ACTIONS as libraryActions } from '../lib/library-tool.js'
import { ACTIONS as readActions } from '../lib/read-tool.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { references } from '../scripts/next-references.mjs'
import { orchardPdf } from '../scripts/next-orchard.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'next-full-'))
}

test('host Config exposes safe storage defaults and preserves legacy fields', () => {
  assert.equal(Config({}).storageNextFull, false)
  assert.deepEqual(Config({ customLegacyOption: true, storageNextDir: 'C:/papers', storageNextFull: true }),
    { customLegacyOption: true, storageNextDir: 'C:/papers', storageNextFull: true })
  assert.throws(() => apply({ effect: setup => setup() }, { storageNextFull: 'yes' }), /storageNextFull/)
})

test('invalid or partial activation cannot create an empty store or start the old repository', async () => {
  const dir = fresh(), config = { runtimeDir: join(dir, 'old'), storageNextDir: join(dir, 'typo'), storageNextFull: true }
  const ctx = { effect: setup => setup() }
  assert.throws(() => apply(ctx, { storageNextFull: true }), /storageNextDir/)
  await assert.rejects(apply(ctx, { ...config, storageNextReader: false }), /storageNextFull/)
  await assert.rejects(apply(ctx, config), /initialized/)
  assert.deepEqual(fs.readdirSync(dir), [])
})

async function host(dir, root, metadataResolver, options = {}) {
  const load = name => import(pathToFileURL(createRequire(import.meta.url).resolve(name)))
  const { Context } = await load('@deepseek-ai/cordis')
  const ctx = new Context()
  await ctx.plugin((await load('@deepseek-ai/dsh-session-data')).SessionDataService)
  for (const name of ['session-projection', 'system-prompt', 'tools']) await ctx.plugin((await load('@deepseek-ai/dsh-' + name)).default)
  await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native'))
  const api = new Map(), hooks = new Map(), routes = new Map()
  let calls = 0, invoked = 0, jobs = 0
  const completions = new Map()
  const jobsService = { start(spec) {
    const id = 'native-' + (++jobs)
    completions.set(id, spec.run({ id, updateProgress() {} }).done)
    return id
  } }
  await ctx.plugin(async scope => {
    await apply({ effect: setup => scope.effect(setup),
      on: (name, fn) => hooks.set(name, fn),
      inject(names, setup) {
        if (names[0] === 'connection') return setup({ connection: { fetch: { register(route) { routes.set(route.path, route.fetch) } } } })
        scope.inject(names, plug => setup({ tools: { register(tool) {
          assertSupportedJsonSchema(tool.parameters)
          assertSupportedJsonSchema(tool.output.schema)
          api.set(tool.name, tool)
          return plug.tools.register(tool)
        } } }))
      },
      get: key => key === 'jobs' ? jobsService : key === 'agents' && options.agents ? options.agents : scope.get(key),
    }, { runtimeDir: join(dir, 'legacy'), storageNextDir: root, storageNextFull: true,
      ...options,
      metadataResolver, readPdfMetadata: async (path, options) => options?.verifyDigest ? { verified: true } : ({ title: 'Orchard measurements', author: 'Ada Lee' }),
      fetch: async () => { throw new Error('No network') },
      renderPageImages: async (req, config) => ({ images: [{ path: join(config.cacheDir, 'page.webp'), data: Buffer.from('page') }] }),
      async sdkParse({ outputDir, language, ocr, timeoutMs }) {
        calls++
        await options.beforeParse?.(calls)
        assert.deepEqual([language, ocr, timeoutMs], ['en', true, 60000])
        const extract_path = join(outputDir, 'full.md'), content_list_path = join(outputDir, 'content_list.json')
        fs.writeFileSync(extract_path, '# Methods\n\nOrchard measurements', { flag: 'wx' })
        fs.writeFileSync(content_list_path, JSON.stringify([{ type: 'text', page_idx: 0, text: 'Methods', text_level: 1 },
          { type: 'text', page_idx: 0, text: 'Orchard measurements' }]), { flag: 'wx' })
        return { status: 'success', extract_path, content_list_path }
      } })
  })
  const session = { id: 'full-session' }
  const seen = new Map()
  async function call(kind, args, owner = session.id) {
    const name = 'Paper_' + kind
    const answer = await executeOne(ctx.get('tools'), { name, arguments: args, callId: 'native-' + (++invoked),
      signal: new AbortController().signal, agent: { session: { id: owner } } })
    const raw = answer.content[0].text, label = kind + ' ' + args.action + ': ' + raw.slice(0, 360)
    assert(!answer.isError, label)
    const value = JSON.parse(raw)
    assert(value.ok, label)
    assert(!raw.includes(JSON.stringify(root).slice(1,-1)))
    if (!seen.has(kind)) seen.set(kind, new Set())
    seen.get(kind).add(args.action ?? 'add')
    return value
  }
  const get = (path, headers) => {
    const url = new URL(path, 'http://localhost')
    return routes.get(url.pathname)(new Request(url, { headers }))
  }
  const post = (path, body) => routes.get(API_BASE + path)(new Request('http://localhost' + API_BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
  const step = () => hooks.get('agent/pre-step')({ agent: { session }, step: 1 }, async () => ({ kind: 'accept', messages: [] }))
  return { api, call, get, post, finish: id => completions.get(id), seen, session, step, calls: () => calls, close: () => ctx.fiber.dispose() }
}

const freshBib = '@article{new2025, author={Roe, Richard}, title={A new record}, year={2025}, journal={New Journal}, doi={10.5555/new}}'
const xml = (id, title, body = '<citation><layout><text variable="title"/></layout></citation><bibliography><layout><text variable="title" prefix="CUSTOM: "/></layout></bibliography>') =>
  '<?xml version="1.0"?><style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text"><info><title>' + title + '</title><id>' + id + '</id></info>' + body + '</style>'

async function translationFixture(t, send, settings = {}) {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  const model = { provider: 'offline', model: 'sample', reasoningEffort: 'low' }
  store.setPreference('settings', { translationProtocol: 'plain', translationModel: model, translateConcurrency: 1, ...settings }, 0)
  store.setPreference('glossary', { version: 1, entries: [{ source: 'tree', target: '果树', createdAt: '' }] }, 0)
  function add(name) {
    const content = [0,1,2].map(page_idx => ({ type: 'text', text: name + ' tree ' + page_idx, page_idx }))
    return store.add({ pdfName: name + '.pdf', pdf: Buffer.from('%PDF-1.7 ' + name), markdown: name, content }).id
  }
  const id = add('First'), other = add('Second'), calls = []
  const h = await host(dir, root, {}, { translateHost: () => ({ llm: { async prepareCall(config) {
    return { config, async *stream(request) {
      calls.push(request)
      yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 1 } }
      const text = await send(calls.length, request)
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } } }) })
  let disposed = false
  async function close() { if (!disposed) { disposed = true; await h.close() } }
  t.after(async () => { await close(); store.close() })
  const sessionId = h.session.id
  async function response(r, status) {
    const data = await r.json()
    assert.equal(r.status, status, JSON.stringify(data).slice(0,500))
    return data
  }
  const post = async (path, body = {}, status = 200) => response(await h.post(path, { sessionId, ...body }), status)
  const get = async (path, status = 200) => response(await h.get(API_BASE + path), status)
  const job = async task => (await get('/job?sessionId=' + sessionId + '&id=' + task)).job
  const panel = () => get('/state?sessionId=' + sessionId)
  return { dir, store, sessionId, post, get, job, panel, id, other, calls, close }
}

test('full reader sends selection and metadata conflicts to the current session without editing facts', async () => {
  const dir = fresh(), root = join(dir,'store'), store = openStore(root)
  const { id } = store.add({ pdfName: 'a.pdf', pdf: orchardPdf(true), markdown: 'sample', metadata: { year: '2022' },
    content: [{ type: 'text', page_idx: 0, text: 'sample' }] })
  const sent = []
  const h = await host(dir, root, { resolve: async () => ({ fields: { year: '2024' }, sources: [] }) }, {
    agents: { get: session => session === 's' ? { followup: message => sent.push(message) } : null },
  })
  try {
    const body = { sessionId: 's', documentId: id }
    assert.equal((await (await h.post('/select-ask', { ...body, quote: 'sample', question: 'why?', blockId: 'p1-p1' })).json()).delivered, true)
    const result = await (await h.post('/metadata-conflict-ask', body)).json()
    assert.equal(result.delivered, true, JSON.stringify(result))
    assert.equal(sent.length, 2)
    for (const message of sent) assert.ok(JSON.stringify(message).includes(id))
    assert.equal(store.get(id).year, '2022')
  } finally { await h.close(); store.close() }
})

test('full reader: annotations, matching, glossary usage, injection, mirror and position survive replay', async t => {
  const { post, get, dir, store, sessionId, id } = await translationFixture(t, () => '树')
  const folder = join(dir, 'mirror')
  fs.mkdirSync(folder)
  const expected = store.get(id).version
  const version = store.updateCatalog({ rows: [{ id, expected, changes: { sourceDir: folder } }] })
  const path = '/reader-info?sessionId=' + sessionId + '&documentId=' + id
  assert.equal((await get(path)).injected, false)
  await post('/selection', { documentIds: [id], selected: true })
  assert.equal((await get(path)).injected, true)
  const { blocks } = await get('/next-window?id=' + id)
  const blockId = blocks[0].id, quote = blocks[0].sourceText
  await post('/library', { action: 'progress', autosave: true, documentId: id, version, block: blockId, ratio: 0.3 })
  assert.equal(store.get(id).version, version)
  const base = { documentId: id, blockId, quote, sourceLanguage: 'source' }
  const added = await post('/marks', { ...base, version, note: 'sample', color: 'yellow' })
  const panel = await get('/reader?sessionId=' + sessionId + '&documentId=' + id)
  assert.equal(panel.blocks[0].id, blockId)
  assert.equal(panel.document.id, id)
  assert.equal(panel.version, added.version)
  const context = await get(path + '&context=1&version=' + panel.version)
  assert.equal(context.marks[0].note, 'sample')
  assert.ok(Array.isArray(context.references))
  const notes = await get(path + '&context=annotations&version=' + panel.version)
  assert.equal(notes.marks[0].note, 'sample')
  assert.equal(notes.references, undefined)
  const refs = await get(path + '&context=references&version=' + panel.version)
  assert.deepEqual(refs.references, context.references)
  assert.equal(refs.marks, undefined)
  assert.equal((await get('/next-window?id=' + id)).pdfVersion, id)
  await get('/pdf-page?documentId=' + id + '&page=1&pdfVersion=stale', 409)
  await get(path + '&context=1&version=' + version, 409)
  const v = store.edit(id, added.version, { translations: [{ id: blockId, zh: '树' }] })
  await post('/marks', { ...base, action: 'remove', id: added.added, version }, 409)
  const aligned = await post('/gloss', { ...base, version: v, markId: added.added, align: true })
  assert.equal(aligned.parallelQuote, '树')
  assert.equal((await get(path + '&notes=1')).notes[0].parallelQuote, '树')
  const gloss = await post('/gloss', { ...base, quote: 'tree' })
  assert.ok(gloss.zh, JSON.stringify(gloss))
  assert.equal((await post('/select-ask', { ...base, question: 'why?' })).delivered, false)
  const out = await post('/mirror', base)
  assert.equal(out.mirrored, true)
  assert.equal(fs.readFileSync(out.markdown, 'utf8'), 'First')
  assert.equal((await post('/mirror', base)).reason, 'unchanged')
  await post('/marks', { ...base, action: 'update', id: added.added, note: 'edited', color: 'blue' })
  const restored = restoreStore(store.root, join(dir, 'replay'))
  try {
    assert.equal(restored.get(id).item.progress.block, blockId)
    assert.equal(restored.read(id).marks[0].note, 'edited')
    assert.equal(restored.translations.usage(id).summary.reports, 1)
  } finally { restored.close() }
  await post('/marks', { ...base, action: 'remove', id: added.added })
  assert.equal((await get(path + '&notes=1')).total, 0)
})

test('queue-only state omits session payload and counts attached, retried and foreign papers exactly once', async t => {
  const { id, other, store, panel, sessionId, get, post } = await translationFixture(t, async () => '未调用')
  const slim = (owner = sessionId) => get('/state?queueOnly=1&sessionId=' + owner)
  async function compare() {
    const { documents, selection, ...expected } = await panel()
    const actual = await slim()
    assert.deepEqual(actual, expected)
    assert.equal('documents' in actual || 'selection' in actual, false)
    return actual
  }
  assert.equal((await compare()).progress.total, 0)
  store.attach(sessionId, [id, other])
  store.select(sessionId, [{ id, expected: store.get(id).version }], true)
  assert.equal((await compare()).progress.finished, 2)
  assert.equal((await slim('different')).progress.total, 0)
  const batch = store.parseTasks.beginBatch(sessionId, 'test', [
    { id, source: 'library', expected: store.get(id).version, name: 'first.pdf' },
    { id: 'd'.repeat(64), source: 'local', name: 'new.pdf' },
  ])
  const [a, b] = batch.items
  store.parseTasks.move(a.task, 'running')
  assert.deepEqual((await compare()).progress, { total: 3, finished: 1, running: 1, pending: 1, blocked: 0, percent: 33 })
  store.parseTasks.move(a.task, 'failed')
  store.parseTasks.move(b.task, 'cancelled')
  await post('/translate-pause')
  await post('/translate', { documentId: other })
  const snapshot = await compare()
  assert.equal(snapshot.progress.blocked, 1)
  assert.equal(snapshot.translationQueue.pending, 1)
  assert.equal(snapshot.jobs.length, 2)
  assert.equal((await slim('different')).jobs.length, 0)
  assert.equal((await slim('')).progress.total, 0)
  await post('/translate-cancel')
})

test('translation HTTP: pause, ordered batch, incremental receipts, metering and independent recovery', async t => {
  const f = await translationFixture(t, async n => '果树' + n, { translationPages: 2 })
  const { post, get, job, panel, store, id, other, sessionId, calls, dir } = f
  const revision = store.catalogPage({}).revision
  await post('/translate-pause')
  await post('/translate', { documentId: id, scope: { mode: 'pages', pageFrom: 3, pageTo: 1 } }, 400)
  await post('/translate', { documentId: id, version: 0 }, 409)
  await post('/translate-batch', { documentIds: Array(501).fill(id) }, 400)
  const receipt = await post('/translate-batch', { documentIds: [other,id,id,'f'.repeat(64)] }, 202)
  assert.deepEqual([receipt.queued, receipt.blocks, receipt.failures.length], [2,4,1])
  assert.equal((await post('/translate', { documentId: id })).reason, 'already-queued')
  const detail = () => get('/task?sessionId=' + sessionId + '&id=' + receipt.taskId)
  const [a,b] = (await detail()).task.items
  assert.deepEqual([a.documentId,b.documentId], [other,id])
  await get('/job?sessionId=foreign&id=' + a.jobId, 404)
  await post('/translate-cancel', { sessionId: 'foreign', documentId: id }, 409)
  assert.equal((await panel()).translationQueue.pending, 2)
  assert.equal(calls.length, 0)
  await post('/translate-pause', { documentId: id })
  await post('/translate-resume')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await job(a.jobId)).status, 'ready')
  assert.equal((await job(b.jobId)).paused, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].sessionId, sessionId)
  assert.equal(calls[0].reasoningEffort, 'low')
  assert.match(JSON.stringify(calls[0].system), /tree → 果树/)
  await post('/translate-resume', { documentId: id })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await detail()).progress.done, true)
  assert.equal((await panel()).translationProgress.finished, 2)
  assert.equal((await job(b.jobId)).blocks.processed, 2)
  assert.equal((await post('/translate-batch', { documentIds: [id,other] }, 202)).unchanged, 2)
  assert.equal(store.catalogPage({}).revision, revision)
  const usage = await get('/usage')
  assert.deepEqual(usage.summary, { inputTokens: 20, outputTokens: 8, totalTokens: 32, calls: 2, reports: 4 })
  assert.equal((await get('/usage?documentId=' + id)).summary.totalTokens, 16)
  assert.equal(usage.recent[0].model, 'sample')
  store.snapshot()
  const full = await post('/translate', { documentId: id, translateAll: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await job(full.job)).status, 'ready')
  assert.equal(calls.length, 7)
  const copy = restoreStore(store.root, join(dir, 'copy'))
  try {
    assert.equal(copy.translations.usage('').summary.totalTokens, 56)
    assert.equal(copy.translations.lookup(sessionId, receipt.taskId)[1].status, 'ready')
    assert.deepEqual(copy.read(id).translation.blocks.map(row => row.revision).sort(), [1,2,2])
  } finally { copy.close() }
})

test('translation HTTP: partial publication, explicit retry after restart and usage for failed attempts', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await translationFixture(t, async n => {
    if (n === 2) { started.resolve(); await release.promise }
    if (n >= 2 && n <= 4) throw new Error('internal-provider-detail')
    return '批次' + n
  })
  const { id, store, calls, dir, post, get, job, sessionId } = f
  const scope = { mode: 'pages', pageFrom: 1, pageTo: 2 }
  const result = await post('/translate', { documentId: id, scope, targetLanguage: 'ja' })
  try {
    await started.promise
    assert.equal(store.read(id).translation.blocks[0].zh, '批次1')
    assert.equal((await job(result.job)).blocks.processed, 1)
    const recovered = restoreStore(store.root, join(dir, 'partial'))
    try {
      assert.equal(recovered.translations.lookup(sessionId, result.job)[0].status, 'interrupted')
      assert.equal(recovered.read(id).translation.blocks.length, 1)
      assert.equal(recovered.translations.usage('').summary.reports, 2)
      assert.equal(recovered.translations.panel(sessionId).translationProgress.blocked, 1)
    } finally { recovered.close() }
    assert.equal((await job(result.job)).status, 'running')
    assert.equal(calls.length, 2)
  } finally { release.resolve() }
  await new Promise(resolve => setImmediate(resolve))
  const failed = await job(result.job)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.attempts, 4)
  assert.equal(failed.reports, 4)
  assert.equal(failed.blocks.failed, 1)
  assert(!JSON.stringify([failed,store.read(id).translation]).includes('internal-provider-detail'))
  await f.close()
  const second = await host(dir, store.root, {}, { translateHost: () => ({ llm: { async prepareCall() {
    return { config: {}, async *stream(request) {
      calls.push(request)
      yield { type: 'usage', usage: { totalTokens: 11 } }
      yield { type: 'text-delta', text: '補訳' }
    } }
  } } }) })
  try {
    assert.equal(calls.length, 4)
    const retry = await (await second.post('/translate-retry', { sessionId })).json()
    assert.equal(retry.blocks, 1)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 5)
    assert.equal(store.translations.lookup(sessionId, result.job)[0].status, 'failed')
    const next = store.translations.lookup(sessionId, retry.taskId)[0]
    assert.equal(next.previous, failed.id)
    assert.equal(next.status, 'ready')
    assert.equal(store.read(id).translation.blocks.length, 2)
    assert.equal(store.translations.usage('').summary.totalTokens, 43)
    assert.equal(store.translations.panel(sessionId).translationProgress.blocked, 0)
    const current = JSON.parse(store.translations.latest(id).options)
    assert.deepEqual(current.scope, scope)
    assert.equal(current.targetLanguage, 'ja')
  } finally { await second.close() }
})

test('translation HTTP: pause stops new requests, cancellation keeps published blocks and rejects stale controls', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await translationFixture(t, async n => {
    if (n === 1) { started.resolve(); await release.promise }
    return '完成' + n
  })
  const { id, store, calls, post, job, sessionId } = f
  const first = await post('/translate', { documentId: id, incremental: true })
  try {
    await started.promise
    await post('/translate-pause', { documentId: id, jobId: first.job })
  } finally { release.resolve() }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal((await job(first.job)).blocks.processed, 1)
  await post('/translate-cancel', { documentId: id, jobId: first.job })
  await post('/translate-pause')
  const next = await post('/translate', { documentId: id, incremental: true })
  assert.equal(next.blocks, 2)
  await post('/translate-cancel', { documentId: id, jobId: first.job }, 409)
  assert.equal((await job(first.job)).status, 'cancelled')
  await post('/translate-resume')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await job(next.job)).status, 'ready')
  assert.equal(store.read(id).translation.blocks.length, 3)
  assert.equal((await post('/translate', { documentId: id, incremental: true })).reason, 'already-translated')
  assert.equal(calls.length, 3)
  assert.equal(store.translations.panel(sessionId).translationProgress.total, 1)
})

test('translation HTTP: concurrent edits to later blocks survive, late replies cannot overwrite or revive a cancelled job', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await translationFixture(t, async n => {
    if (n === 1) { started.resolve(); await release.promise }
    return '自动' + n
  })
  const { id, store, post, job, calls } = f
  const first = await post('/translate', { documentId: id, translateAll: true })
  try {
    await started.promise
    const last = store.withReader(id, r => r.blocks[2].id)
    store.edit(id, store.get(id).version, { translations: [{ id: last, zh: '人工保留' }] })
  } finally { release.resolve() }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await job(first.job)).status, 'interrupted')
  assert.equal(calls.length, 3)
  assert.deepEqual(store.read(id).translation.blocks.map(r => r.zh).sort(), ['自动1','自动2','人工保留'].sort())
  const done = await post('/translate-retry', { documentId: id }, 202)
  assert.equal(done.unchanged, 1)
  assert.equal((await job(done.taskId)).status, 'ready')
  assert.equal(calls.length, 3)
})

test('translation HTTP: bounded concurrency, cancellation during provider call, safe purge and journal-only recovery', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const f = await translationFixture(t, async n => {
    if (n === 2) started.resolve()
    await release.promise
    return '迟到的回复'
  }, { translateConcurrency: 2 })
  const { id, other, dir, store, post, calls, sessionId } = f
  const batch = await post('/translate-batch', { documentIds: [id,other] }, 202)
  try {
    await started.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 2)
    await post('/library', { action: 'trash', documentId: id })
    await post('/library', { action: 'purge', documentId: id }, 409)
    await post('/translate-cancel')
  } finally { release.resolve() }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(store.translations.lookup(sessionId, batch.taskId).every(row => row.status === 'cancelled'), true)
  assert.equal(store.read(id).translation.blocks?.length ?? 0, 0)
  assert.equal(store.translations.usage('').summary.reports, 2)
  const kept = store.translations.usage(other).summary
  await post('/library', { action: 'purge', documentId: id })
  assert.equal(store.get(id), null)
  const restored = restoreStore(store.root, join(dir, 'purged'))
  try {
    assert.deepEqual(restored.translations.usage('').summary, kept)
    assert.equal(restored.translations.lookup(sessionId,batch.taskId).length, 1)
    assert.equal(restored.read(other).translation.blocks?.length ?? 0, 0)
  } finally { restored.close() }
})

test('translation HTTP: auto-open respects settings, never resubmits a cancellation and rebases only translation-only progress', async t => {
  const { store, id, other, calls, post, get, job } = await translationFixture(t, async n => '树' + n, { translationPages: 1 })
  const row = store.get(id)
  const open = documentId => post('/open', { documentId })
  const { translation } = await open(id)
  assert.equal(translation.started, true)
  assert.equal(translation.blocks, 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await job(translation.job)).status, 'ready')
  assert.equal((await open(id)).translation.reason, 'already-translated')
  const page = await get('/next-window?id=' + id)
  assert.equal(page.blocks[0].zh, '树1')
  assert.notEqual(page.version, row.version)
  const progress = { action: 'progress', documentId: id, block: page.blocks[0].id, ratio: 0.3, version: row.version }
  const probe = await get('/next-version?id=' + id + '&from=' + row.version)
  assert.equal(probe.translated, true)
  await post('/library', progress)
  assert.equal(store.get(id).item.progress.block, progress.block)
  assert.equal((await get('/next-version?id=' + id + '&from=' + row.version)).translated, undefined)
  await post('/library', progress, 409)
  await post('/translate-pause')
  const second = await open(other)
  await post('/translate-cancel', { documentId: other, jobId: second.translation.job })
  await post('/translate-resume')
  assert.equal((await open(other)).translation.reason, 'manual-retry')
  store.setPreference('settings', { translationAuto: false }, store.preference('settings').version)
  assert.equal((await open(id)).translation.reason, 'auto-off')
  assert.equal(calls.length, 1)
})

test('translation HTTP: disposal interrupts active and hands off queued work, restored copies require manual retry', async t => {
  const started = Promise.withResolvers()
  const f = await translationFixture(t, async (n, req) => {
    started.resolve()
    await new Promise(resolve => req.signal.addEventListener('abort', resolve, { once: true }))
    return '已经关闭'
  })
  const { id, other, post, store, sessionId, calls, dir } = f
  const batch = await post('/translate-batch', { documentIds: [id, other] }, 202)
  await started.promise
  await f.close()
  assert.deepEqual(store.translations.lookup(sessionId,batch.taskId).map(row => row.status), ['interrupted','queued'])
  assert.equal(calls.length, 1)
  const restored = restoreStore(store.root, join(dir, 'after-close'))
  try {
    assert.equal(restored.translations.panel(sessionId).translationProgress.blocked, 2)
    assert.equal(restored.translations.usage('').summary.reports, 1)
    assert.equal(restored.read(id).translation.blocks?.length ?? 0, 0)
  } finally { restored.close() }
  let sent = 0
  const h = await host(dir, store.root, {}, { translateHost: () => ({ llm: { async prepareCall(config) {
    return { config, async *stream() {
      sent++
      yield { type: 'text-delta', text: '已恢复' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } } }) })
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(store.translations.lookup(sessionId,batch.taskId).map(r => r.status), ['interrupted','ready'])
    assert.ok(sent > 0)
  } finally { await h.close() }
})

test('queued parse is reclaimed once under its existing id, not on an independent restore', async () => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  store.setPreference('settings', { parseLanguage: 'en', parseOcr: true, parseTimeoutMs: 60000 }, 0)
  const { id, version } = store.add({ pdfName: 'open.pdf', pdf: orchardPdf(true), markdown: 'test', content: [] })
  const owner = 'full-session'
  const { task } = store.parseTasks.beginBatch(owner, 'restart', [{ id, expected: version, source: 'library', name: 'open.pdf' }])
  store.parseTasks.transfer(task, process.pid, -1)
  const copy = restoreStore(root, join(dir, 'offline'))
  try { assert.equal(copy.parseTasks.get(task, owner).status, 'interrupted') } finally { copy.close() }
  const h = await host(dir, root, {})
  try {
    await h.finish('native-1')
    assert.equal(store.parseTasks.get(task, owner).status, 'ready')
    assert.equal(h.calls(), 1)
    assert.equal(store.parseTasks.resumable().length, 0)
  } finally { await h.close(); store.close() }
})

test('translation HTTP: automatic submission after parse requires both switches, explicit open reuses completion', async () => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  const settings = { parseLanguage: 'en', parseOcr: true, parseTimeoutMs: 60000, translationProtocol: 'plain', translateConcurrency: 1 }
  store.setPreference('settings', settings, 0)
  const calls = []
  const h = await host(dir, root, {}, { autoTranslateOnParse: true, translateHost: () => ({ llm: { prepareCall: async () => ({
    config: {}, async *stream(request) { calls.push(request.sessionId); yield { type: 'text-delta', text: '研究' } },
  }) } }) })
  async function parse(name) {
    const source = join(dir, name + '.pdf')
    fs.writeFileSync(source, '%PDF-1.7 ' + name, { flag: 'wx' })
    const parsed = await h.call('analysis', { source, wait_ms: 5000 })
    await new Promise(resolve => setImmediate(resolve))
    return parsed.papers[0].documentId
  }
  try {
    const id = await parse('yes')
    assert.deepEqual(calls, [h.session.id,h.session.id])
    const response = await h.post('/open', { documentId: id, sessionId: h.session.id })
    assert.equal((await response.json()).translation.reason, 'already-translated')
    store.setPreference('settings', { ...settings, translationAuto: false }, store.preference('settings').version)
    const other = await parse('no')
    assert.equal(store.translations.latest(other), undefined)
    assert.equal(calls.length, 2)
  } finally { await h.close(); store.close() }
})

test('translation HTTP: paused active paper yields capacity and peer cancellation prevents new dispatch', async t => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const { id, other, post, store, calls, job, sessionId } = await translationFixture(t, async n => {
    if (n === 1) { started.resolve(); await release.promise }
    return '树' + n
  })
  const first = await post('/translate', { documentId: id })
  let second
  try {
    await started.promise
    second = await post('/translate', { documentId: other })
    await post('/translate-pause', { documentId: id })
    assert.equal(calls.length, 1)
  } finally { release.resolve() }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await job(second.job)).status, 'ready')
  assert.equal((await job(first.job)).blocks.processed, 1)
  store.translations.control('cancel', id, sessionId, first.job)
  await post('/translate-resume')
  assert.equal(calls.length, 4)
  assert.equal((await job(first.job)).status, 'cancelled')
})

test('translation HTTP: cross-connection claim, reparse exclusion and global cancel leave no billable queue', async t => {
  const { store, calls, post, panel, id, sessionId } = await translationFixture(t, async () => '不可达')
  await post('/translate-pause')
  const { job } = await post('/translate', { documentId: id })
  const peer = openStore(store.root)
  try {
    const ref = peer.withReader(id, reader => ({ id, expected: reader.version, source: reader.sourceChange, total: 3, options: {} }))
    assert.throws(() => peer.translations.begin('foreign', [{ ...ref, previous: job }]), /version conflict/)
    assert.throws(() => peer.parseTasks.beginBatch(sessionId, 'retry', [{ id, source: 'library', name: 'test.pdf', expected: ref.expected }]), /version conflict/)
    assert.equal(peer.translations.panel('foreign').jobs.length, 0)
    await post('/translate-cancel', { jobId: job }, 400)
    assert.equal((await panel()).translationQueue.pending, 1)
    await post('/translate-cancel')
    await post('/translate-resume')
    assert.equal((await panel()).translationQueue.pending, 0)
    const batch = peer.parseTasks.beginBatch(sessionId, 'retry', [{ id, source: 'library', name: 'test.pdf', expected: ref.expected }])
    await post('/translate', { documentId: id }, 409)
    peer.parseTasks.move(batch.items[0].task, 'cancelled')
    assert.equal(calls.length, 0)
  } finally { peer.close() }
})

test('migrated task uses the latest visible parse per document, not a job id or history page', async () => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  const { historyRows } = await import('../lib/next-history.js')
  const sessionId = 'full-session', id = 'task-00000000-0000-4000-8000-000000000001', documentId = 'a'.repeat(64)
  const task = { id, sessionId, kind: 'pdf-analysis', items: [{ documentId, key: documentId, label: 'old.pdf', pdfPath: 'private.pdf' }] }
  const job = { documentId, sessionId, status: 'failed', createdAt: '2024' }
  store.importHistory([...historyRows('tasks.json', { schemaVersion: 1, tasks: [task] }), ...historyRows('jobs', {
    old: job, latest: { ...job, status: 'ready', createdAt: '2025' }, foreign: { ...job, sessionId: 'other', createdAt: '2026' },
    translation: { ...job, kind: 'translate', createdAt: '2027' },
    ...Object.fromEntries(Array.from({ length: 55 }, (_, i) => ['job' + i, { ...job, documentId: 'doc' + i }]))
  })])
  store.close()
  const h = await host(dir, root)
  try {
    const url = API_BASE + '/task?id=' + id + '&sessionId='
    assert.equal((await h.get(url + 'other')).status, 404)
    const result = await (await h.get(url + sessionId)).json()
    assert.equal(result.progress.percent, 100)
    const answer = await h.call('analysis', { taskId: id })
    assert.equal(answer.papers[0].status, 'ready')
    assert.equal(answer.papers[0].documentId, documentId)
    assert(!JSON.stringify(answer).includes('private.pdf'))
    assert.equal(h.calls(), 0)
  } finally { await h.close() }
})

test('full mode keeps old analysis links scoped to the paper and loads outlines only on read', async t => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  t.after(() => store.close())
  const name = 'images/图 #1.jpg', bytes = Buffer.from([255, 216, 255, 42])
  const { id, version } = store.add({ pdfName: 'diagram.pdf', pdf: orchardPdf(), markdown: 'Text',
    outline: 'Section one [b:p1-p1 .. b:p1-p1]\n', images: [{ name, bytes }],
    content: [{ type: 'image', img_path: './' + name, page_idx: 0 }] })
  const h = await host(dir, root, {})
  t.after(() => h.close())
  store.attach(h.session.id, [id])
  const get = (path, headers) => h.get(API_BASE + path, headers)
  const status = await (await get('/storage-activation')).json()
  assert.equal(status.state, 'standalone')
  const state = await (await get('/state?sessionId=' + h.session.id)).json()
  assert.equal(state.documents[0].id, id)
  assert.doesNotMatch(JSON.stringify(state), /pdfPath|markdownPath|outlineText|Section one/)
  const panel = await (await get('/reader?sessionId=' + h.session.id + '&documentId=' + id)).json()
  assert.equal(panel.outlineText, 'Section one [b:p1-p1 .. b:p1-p1]')
  assert.equal(panel.blocks[0].imagePath, name)
  const base = '/analysis-asset?documentId=' + id + '&path='
  const url = base + encodeURIComponent(name)
  const modern = '/next-image?id=' + id + '&name=' + encodeURIComponent(name)
  for (const path of [url, base + encodeURIComponent(encodeURIComponent(name)), base + encodeURIComponent('./' + name), modern + '&version=' + version]) {
    const result = await get(path)
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('content-type'), 'image/jpeg')
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff')
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes)
  }
  assert.equal((await get(modern)).status, 400)
  assert.equal((await get(url, { origin: 'https://other.test' })).status, 403)
  for (const bad of ['', '../file', 'C:/file', '/outside', 'images/%2e%2e/file']) assert.equal((await get(base + bad)).status, 400)
  assert.equal((await get(base + 'missing.png')).status, 404)
  assert.equal((await get(url + '&version=' + (version + 1))).status, 409)
  const other = store.add({ pdfName: 'other.pdf', pdf: orchardPdf(true), markdown: 'Other' })
  assert.equal((await get(url.replace(id, other.id))).status, 404)
  store.item([id], { action: 'trash' })
  assert.equal((await get(url)).status, 404)
})

test('full catalog and tool resolve exact old Markdown and sibling PDF paths without disclosing them', async t => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  t.after(() => store.close())
  const pdf = orchardPdf(), id = createHash('sha256').update(pdf).digest('hex')
  const path = 'D:/old/library/' + id + '/Before.md'
  store.add({ pdf, pdfName: 'Before.pdf', markdown: 'source', legacyMarkdownKeys: [addressKey(path)] })
  store.rename(id, 'After', store.get(id).version)
  const h = await host(dir, root, {})
  t.after(() => h.close())
  const list = async (query, extra = '') => (await h.get(API_BASE + '/library?page=1&query=' + encodeURIComponent(query) + extra)).json()
  for (const query of ['paper://' + id + '/source.md', 'paper://' + id + '/original.pdf', path, path.replace('.md', '.PDF').replaceAll('/', '\\')]) {
    const page = await list(query)
    assert.equal(page.items[0]?.documentId, id)
    assert.doesNotMatch(JSON.stringify(page), /legacyMarkdownKeys|old.library|pdfPath|markdownPath/)
    assert.equal((await h.call('library', { action: 'list', query })).total, 1)
    assert.equal((await list(query, '&allIds=1&status=read')).total, 0)
    assert.equal((await h.call('library', { action: 'list', query, injected: true })).total, 0)
  }
  assert.equal((await list('paper://' + id + '/other.md')).total, 0)
  assert.equal((await list(path.replace('Before', 'other'))).total, 0)
  assert.equal((await list('After')).total, 1)
})

test('autosave preserves catalog pagination even without a queue, real edits still invalidate it', () => {
  const store = openStore(join(fresh(), 'store'))
  try {
    const { id, version } = store.add({ pdfName: 'work.pdf', pdf: orchardPdf(), markdown: 'source', content: [] })
    const req = { selection: { kind: 'view', name: 'all' }, limit: 1, offset: 0 }
    const { revision } = store.catalogPage(req)
    store.savePosition(id, version, { ratio: 0.5, block: 'p1-p1' })
    assert.equal(store.catalogPage({ ...req, revision }).items[0].item.progress.ratio, 0.5)
    store.item([id], { action: 'star' })
    assert.throws(() => store.catalogPage({ ...req, revision }), /conflict/)
  } finally { store.close() }
})

test('editable originals resume slowly, accelerate on open, then fall back without losing late saves', async t => {
  const { editableOriginals } = await import('../lib/next-originals.js')
  const { syncBuiltinESMExports } = await import('node:module')
  const store = openStore(join(fresh(), 'store'))
  const { id } = store.add({ pdfName: 'work.pdf', pdf: orchardPdf(), markdown: 'source' })
  const editor = editableOriginals(store, assert.fail, async () => ({ verified: true }))
  const watch = t.mock.method(fs, 'watchFile', () => {})
  const unwatch = t.mock.method(fs, 'unwatchFile', () => {})
  syncBuiltinESMExports()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const path = await editor.open(store.get(id))
    const interval = () => watch.mock.calls.at(-1).arguments[1].interval
    assert.equal(interval(), 1500)
    t.mock.timers.tick(300000)
    assert.equal(interval(), 30000)
    await editor.close()
    editor.resume()
    assert.equal(interval(), 30000)
    await editor.open(store.get(id))
    assert.equal(interval(), 1500)
    t.mock.timers.tick(300000)
    const update = Buffer.from('%PDF-1.6 synthetic late save')
    fs.writeFileSync(path, update)
    watch.mock.calls.at(-1).arguments[2]()
    assert.equal(interval(), 1500)
    await editor.close()
    assert.deepEqual(fs.readFileSync(store.get(id).pdfPath), update)
  } finally {
    await editor.close(); store.close()
    watch.mock.restore(); unwatch.mock.restore(); syncBuiltinESMExports()
  }
})

test('editable copy registration preserves translation; invalid saves leave the last verified version intact', async () => {
  const store = openStore(join(fresh(), 'store')), warnings = []
  const { editableOriginals } = await import('../lib/next-originals.js')
  const editor = editableOriginals(store, warning => warnings.push(warning))
  try {
    const pdf = orchardPdf(), { id, version } = store.add({ pdfName: 'work.pdf', pdf, markdown: 'source', content: [] })
    const source = store.withReader(id, r => r.sourceChange)
    const { task } = store.translations.begin('s', [{ id, expected: version, source, total: 1, options: {} }])
    store.translations.start(task)
    const path = await editor.open(store.get(id))
    assert.equal(store.translations.state(task).valid, 1)
    assert.equal(store.get(id).version, version)
    store.translations.publish(task, version, { changes: [], count: 1, failed: 0, attempts: 1 })
    fs.writeFileSync(path, '%PDF-1.7\nnot a document\n%%EOF\n')
    await editor.close()
    assert(warnings.length)
    assert.deepEqual(fs.readFileSync(store.get(id).pdfPath), pdf)
    assert.match(fs.readFileSync(path, 'utf8'), /not a document/)
  } finally { await editor.close(); store.close() }
})

test('editing the working PDF publishes a durable revision without changing the shared import', async () => {
  const dir = fresh(), root = join(dir,'store'), store = openStore(root)
  const pdf = orchardPdf(true), updated = orchardPdf(false)
  const { id, version } = store.add({ pdfName: 'work.pdf', pdf, markdown: 'source', content: [] })
  const original = store.get(id).pdfPath
  let path
  const h = await host(dir, root, {}, { openPdf: async file => { path = file } })
  try {
    assert.equal((await h.post('/open-pdf', { documentId: id, version, editable: true })).status, 200)
    assert.notEqual(path, original)
    assert.deepEqual(fs.readFileSync(path), pdf)
    fs.writeFileSync(path, updated)
  } finally { await h.close() }
  try {
    assert.deepEqual(fs.readFileSync(original), pdf)
    assert.deepEqual(fs.readFileSync(store.get(id).pdfPath), updated)
    const restored = restoreStore(root, join(dir,'copy'))
    try { assert.deepEqual(fs.readFileSync(restored.get(id).pdfPath), updated) } finally { restored.close() }
  } finally { store.close() }
})

test('open-pdf dispatches only a verified viewer copy and never hands the original to the desktop', async () => {
  const dir = fresh(), root = join(dir, 'store'), store = openStore(root)
  const pdf = orchardPdf(true)
  const { id } = store.add({ pdfName: 'open.pdf', pdf, markdown: 'test', content: [] })
  const original = store.get(id)
  const bib = store.addBibliography({ id: 'b'.repeat(64), kind: 'bibliography', pdfName: 'bib.pdf' })
  store.close()
  const opened = []
  const h = await host(dir, root, {}, { openPdf: async path => { opened.push(path) } })
  const open = (body = {}) => h.post('/open-pdf', { documentId: id, version: original.version, ...body })
  try {
    assert.equal((await open({ version: 0 })).status, 409)
    assert.equal((await open({ documentId: bib.id, version: undefined })).status, 404)
    assert.equal((await open({ documentId: 'invalid' })).status, 400)
    assert.deepEqual(opened, [])
    const response = await open({ path: join(dir, 'ignored.pdf') })
    assert.deepEqual(await response.json(), { ok: true })
    const [copy] = opened
    assert.notEqual(copy, original.pdfPath)
    assert(!relative(join(root, 'cache', 'viewer'), copy).startsWith('..'))
    assert.equal(fs.statSync(copy).nlink, 1)
    assert.deepEqual(fs.readFileSync(copy), pdf)
    assert.equal((await open()).status, 200)
    assert.equal(opened[1], copy)
    fs.writeFileSync(copy, 'viewer edit')
    assert.deepEqual(fs.readFileSync(original.pdfPath), pdf)
    assert.equal((await open()).status, 409)
    assert.equal(fs.readFileSync(copy, 'utf8'), 'viewer edit')
    fs.writeFileSync(copy, pdf)
    fs.writeFileSync(original.pdfPath, 'damaged source')
    assert.equal((await open()).status, 409)
    assert.equal(opened.length, 2)
  } finally { await h.close() }
})

test('standalone HTTP and tool share the approved list, not the library, and only explicitly retry failed exports', async () => {
  const dir = fresh(), root = join(dir, 'store'), folder = join(dir, 'input')
  fs.mkdirSync(folder)
  const paths = ['first','second','third'].map(name => join(folder, name + '.pdf'))
  for (const path of paths) fs.writeFileSync(path, '%PDF-1.7 ' + path, { flag: 'wx' })
  const store = openStore(root)
  store.setPreference('settings', { parseLanguage: 'en', parseOcr: true, parseTimeoutMs: 60000 }, 0)
  store.close()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const h = await host(dir, root, {}, { pickFolder: async () => folder, parseConcurrency: 1, submissionsPerMinute: 30,
    scanRiskRoots: [{ path: folder, label: 'Test' }], beforeParse: async n => {
      if (n === 2) throw new Error('private SDK detail')
      if (n === 4) { started.resolve(); await release.promise }
    } })
  const sessionId = h.session.id
  const post = async (path, body = {}, status = 200) => {
    const response = await h.post(path, { sessionId, ...body })
    assert.equal(response.status, status, path + ' ' + (response.status === status ? '' : await response.text()))
    return response.json()
  }
  const get = async path => (await h.get(API_BASE + path + 'sessionId=' + sessionId)).json()
  try {
    const grant = await post('/pick-folder')
    await post('/parse-scan', grant, 409)
    const scan = await post('/parse-scan', { ...grant, confirm: true })
    assert.equal(scan.added, 3)
    assert.deepEqual(scan.limits, { concurrency: 1, submissionsPerMinute: 30 })
    await post('/scan', { ...grant, confirm: true }, 403)
    const dup = await post('/parse-add', { paths: [paths[0], folder] })
    assert.deepEqual(dup.added, [])
    assert.equal(dup.failures.length, 1)
    assert.equal(h.calls(), 0)
    assert.equal((await h.get(API_BASE + '/parse-list')).status, 400)
    assert.deepEqual((await (await h.get(API_BASE + '/parse-list?sessionId=other')).json()).items, [])
    const initial = await h.call('analysis', { library: false, source: paths[0], wait_ms: 5000 })
    assert.equal(initial.papers[0].markdownPath, join(folder, 'first.md'))
    assert.equal(h.calls(), 1)
    const waiting = (await get('/parse-list?')).items
    assert.equal(waiting.length, 2)
    const targets = waiting.map(({ id, version }) => ({ id, version }))
    await post('/parse-start', { targets: scan.items }, 409)
    const run = await post('/parse-start', { targets: targets.slice(0,1) })
    assert.equal(run.started, 1)
    assert.equal((await h.finish(run.jobId)).status, 'failed')
    const failed = (await get('/parse-list?')).items.find(row => row.status === 'failed')
    assert(!failed.error.includes('private SDK'))
    assert.equal((await get('/task?id=' + run.taskId + '&')).progress.blocked, 1)
    assert.equal((await get('/job?id=' + run.taskId + '&')).job.status, 'failed')
    await post('/parse-remove', { id: failed.id, sessionId: 'other' }, 409)
    const retry = await post('/parse-retry')
    assert.equal(retry.queued, 1)
    assert.equal((await h.finish(retry.jobId)).status, 'completed')
    assert.equal((await get('/task?id=' + retry.taskId + '&')).progress.done, true)
    assert.equal((await get('/job?id=' + run.taskId + '&')).job.status, 'failed')
    const last = await post('/parse-start')
    await started.promise
    const [row] = (await get('/parse-list?')).items
    assert(row.cancellable)
    await post('/parse-remove', { id: row.id, version: row.version })
    release.resolve()
    assert.equal((await h.finish(last.jobId)).status, 'killed')
    assert.equal((await get('/parse-list?')).items.length, 0)
    assert.equal((await get('/parse-list?')).done.length, 2)
    assert.equal((await get('/state?')).documents.length, 0)
    assert.equal(h.calls(), 4)
    assert.deepEqual(fs.readdirSync(join(root,'sdk-output')), [])
  } finally { release.resolve(); await h.close() }
  const restored = restoreStore(root, join(dir, 'restored'))
  try {
    assert.equal(restored.exportQueue.recent(sessionId).length, 2)
    assert.equal(restored.all().length, 0)
  } finally { restored.close() }
})

test('full HTTP: one picker batch, scan confirmation, active state, retry, collection and task recovery', async () => {
  const dir = fresh(), root = join(dir, 'store'), folder = join(dir, 'input')
  fs.mkdirSync(folder)
  const paths = ['first','second'].map(name => join(folder, name + '.pdf'))
  for (const path of paths) fs.writeFileSync(path, '%PDF-1.7 ' + path, { flag: 'wx' })
  const store = openStore(root)
  store.setPreference('settings', { parseLanguage: 'en', parseOcr: true, parseTimeoutMs: 60000 }, 0)
  store.setLibrary({ ...store.library(), collections: [{ id: 'target', name: 'Target', parentId: null, documentIds: [] }] })
  store.close()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const h = await host(dir, root, {}, { pick: async () => paths, pickFolder: async () => folder, parseConcurrency: 1,
    scanRiskRoots: [{ path: folder, label: 'Test' }], beforeParse: async n => {
      if (n === 1) { started.resolve(); await release.promise; throw new Error('test failure') }
    } })
  const sessionId = h.session.id
  const post = async (path, body = {}, status = 202) => {
    const response = await h.post(path, { sessionId, ...body })
    assert.equal(response.status, status, path + ' ' + (response.status === status ? '' : await response.text()))
    return response.json()
  }
  const get = async path => (await h.get(API_BASE + path + 'sessionId=' + sessionId)).json()
  let taskId
  try {
    const pick = await post('/pick', {}, 200)
    assert.deepEqual(pick.paths, paths)
    assert.equal(pick.storageNext, true)
    const grant = await post('/pick-folder', {}, 200)
    await post('/scan', { ...grant, dir }, 403)
    await post('/scan', grant, 409)
    await post('/add', { path: paths[0], collectionId: 'absent' }, 400)
    await post('/add', { path: folder }, 409)
    await post('/add', { path: 'https://example.test/never.pdf' }, 409)
    assert.equal(h.calls(), 0)
    const scan = await post('/scan', { ...grant, confirm: true, collectionId: 'target' })
    await post('/scan', { ...grant, confirm: true }, 403)
    assert.equal(scan.queued, 2)
    taskId = scan.taskId
    await started.promise
    const state = await get('/state?')
    assert.deepEqual(state.queue, { pending: 1, running: 1 })
    assert.equal(state.jobs.length, 2)
    assert.equal(state.jobs[0].taskId, taskId)
    assert(!JSON.stringify(state).includes('sourceDir'))
    await post('/dismiss-parse', { jobId: state.jobs[0].id }, 409)
    const detail = await get('/task?id=' + taskId + '&')
    assert.equal(detail.progress.total, 2)
    assert.equal(detail.progress.running, 1)
    assert.equal((await h.get(API_BASE + '/task?id=' + taskId + '&sessionId=other')).status, 404)
    const jobId = state.jobs[0].id
    assert.equal((await get('/job?id=' + jobId + '&')).job.status, 'running')
    release.resolve()
    assert.equal((await h.finish(scan.jobId)).status, 'failed')
    assert.equal((await get('/state?')).progress.blocked, 1)
    await post('/retry', { jobId, sessionId: 'other' }, 409)
    const retry = await post('/retry', { jobId })
    assert.equal((await h.finish(retry.jobId)).status, 'completed')
    await post('/retry', { jobId }, 409)
    assert.equal((await post('/retry-all')).retried, 0)
    assert.equal((await get('/state?')).progress.finished, 2)
    const added = await post('/add', { paths, collectionId: 'target' })
    assert.equal(added.reused, 2)
    const documentId = state.jobs[0].documentId
    await post('/reparse', { documentId, version: 0 }, 409)
    const reparse = await post('/reparse', { documentId })
    assert.equal((await h.finish(reparse.jobId)).status, 'completed')
    assert.equal(h.calls(), 4)
  } finally { release.resolve(); await h.close() }
  const restored = restoreStore(root, join(dir, 'restored'))
  try {
    assert.equal(restored.library().collections[0].documentIds.length, 2)
    assert.equal(restored.parseTasks.batch(taskId, sessionId).items.length, 2)
    assert.equal(restored.parseTasks.pending(sessionId).length, 0)
  } finally { restored.close() }
})

test('native registry traverses every library/read/annotation action in one v6 store, then recovers', async () => {
  const dir = fresh(), root = join(dir, 'store'), folder = join(dir, 'input')
  fs.mkdirSync(folder)
  const source = join(folder, 'orchard.pdf')
  fs.writeFileSync(source, orchardPdf(true), { flag: 'wx' })
  const store = openStore(root)
  store.setPreference('settings', { parseLanguage: 'en', parseOcr: true, parseTimeoutMs: 60000 }, 0)
  store.snapshot(); store.close()
  let lookups = 0
  const metadataResolver = { async resolve() { lookups++; return { fields: { publisher: 'Offline Press' }, sources: [
    { provider: 'crossref', identifier: '10.5555/orchard', url: 'https://api.crossref.org/works/10.5555/orchard' }] } } }
  const h = await host(dir, root, metadataResolver)
  let paper, taskId
  try {
    assert.deepEqual([...h.api.keys()].sort(), ['Paper_analysis','Paper_annotate','Paper_library','Paper_read'])
    const parsed = await h.call('analysis', { source, wait_ms: 5000 })
    assert.match(parsed.papers[0].pdfName, /Lee.*Orchard measurements[.]pdf$/)
    paper = parsed.papers[0].documentId; taskId = parsed.taskId
    assert.equal(parsed.papers[0].status, 'ready')
    const readSelection = async owner => (await (await h.get(API_BASE + '/state?sessionId=' + owner)).json()).selection
    assert.deepEqual((await readSelection(h.session.id)).documentIds, [paper])
    assert.deepEqual((await readSelection(h.session.id)).desired, [])
    await h.call('analysis', { source: paper }, 'reuse-session')
    assert.deepEqual((await readSelection('reuse-session')).documentIds, [paper])
    const parsedSourceDir = parsed.papers[0].sourceDir
    assert.equal((await h.call('analysis', { taskId })).papers[0].documentId, paper)
    assert.equal((await h.call('library', { action: 'list', unbound: true })).total, 0)
    const lib = (action, opts = {}) => h.call('library', { action, ...opts })
    const read = (action, opts = {}) => h.call('read', { action, paper, ...opts })
    await lib('metadata', { paper, fields: { title: 'Orchard paper', authors: ['Ada Lee'], year: '2025' } })
    const enrichment = await lib('metadata', { paper, enrich: true })
    assert.match(enrichment.enrichment.notice ?? enrichment.notice, /可补全|已补全/)
    assert.deepEqual(enrichment.enrichment.fields, { publisher: 'Offline Press' })
    const saved = await lib('metadata', { paper, enrich: true, dryRun: false })
    assert.equal(saved.papers[0].bibliography.publisher, 'Offline Press')
    assert.equal(saved.papers[0].metadataSources.find(row => row.field === 'publisher').provider, 'crossref')
    assert.equal((await lib('get', { paper })).papers[0].title, 'Orchard paper')
    await lib('rename', { paper, name: 'Report' })
    assert.equal((await h.call('analysis', { taskId })).papers[0].pdfName, 'Report.pdf')
    await lib('star', { paper }); await lib('pin', { paper }); await lib('status', { paper, status: 'reading' })
    await lib('tag', { paper, tag: 'green' }); await lib('tag-rename', { from: 'green', to: 'orange' })
    assert.equal((await lib('tags')).tags[0].count, 1)
    await lib('untag', { paper, tag: 'orange' })
    await lib('sort', { mode: 'title' }); await lib('group-pin', { group: 'reading' }); await lib('group-hide', { group: 'unread' })
    await lib('collection-add', { name: 'A' }); await lib('collection-add', { name: 'B' })
    await lib('collection-rename', { collection: 'B', name: 'C' })
    await lib('collection-move', { collection: 'C', parent: 'A' })
    await lib('file', { paper, collection: 'C' })
    assert.equal((await lib('list', { collection: 'A' })).total, 1)
    await lib('collection-move-items', { paper, from: 'C', collection: 'A' })
    await lib('unfile', { paper, collection: 'A' })
    await lib('collection-merge', { from: 'C', collection: 'A' })
    assert.equal((await lib('collections')).collections.length, 1)
    await lib('collection-remove', { collection: 'A' })
    await lib('unbind', { paper, dryRun: false }); assert.equal((await lib('list', { unbound: true })).total, 1)
    const sourceDir = parsedSourceDir
    await lib('bind', { dir: sourceDir, dryRun: false }); await lib('rebind', { paper, dir: sourceDir })
    await lib('trash', { paper }); await lib('restore', { paper })
    await lib('rebuild', { target: 'outline', dryRun: false }); await lib('rebuild', { target: 'index', dryRun: false })
    await lib('inject', { paper }); assert.equal((await lib('list', { injected: true })).total, 1)
    assert.equal((await h.call('library', { action: 'list', injected: true }, 'different')).total, 0)
    const message = (await h.step()).messages[0]
    assert.match(message.content[0].text, /Report.pdf/)
    assert.match((await h.call('read', { action: 'outline', paper: 'Report.pdf' })).text, /Methods/)
    h.session.snapshotEvents = () => [{ type: 'user/message', data: message }]
    assert.equal((await h.step()).messages.length, 0)
    await lib('uninject', { paper }); assert.match((await h.step()).messages[0].content[0].text, /取消注入/)
    await lib('inject', { paper })
    const hit = (await h.call('read', { action: 'search', query: 'Orchard' })).hits[0]
    assert.equal(hit.documentId, paper)
    await read('meta'); await read('outline'); await read('audit'); await read('translation')
    await read('blocks', { blockId: hit.blockId }); await read('section', { section: '#1' })
    const page = await read('page', { page: 1 })
    assert.equal(await (await h.get(page.url)).text(), 'page')
    assert.equal((await h.get(page.url, { origin: 'https://other.invalid' })).status, 403)
    const note = await h.call('annotate', { paper, action: 'add', blockId: hit.blockId, text: 'Margin' })
    assert.equal((await read('notes')).total, 1)
    for (const action of ['notes','html','export']) {
      const output = await lib(action, { paper })
      const response = await h.get(output.url)
      assert.equal(response.status, 200)
      if (action !== 'export') assert.match(response.headers.get('Content-Disposition'), /filename[*]=UTF-8''Report[.]/)
      assert.match(await response.text(), action === 'export' ? /Orchard/ : /Margin/)
    }
    await h.call('annotate', { action: 'delete', paper, threadId: note.written[0].id })
    await h.call('annotate', { paper, text: 'Retained', blockId: hit.blockId })
    await lib('styles'); await lib('style-select', { style: 'nature' })
    await lib('style-install', { data: xml('https://example.invalid/style/orchard', 'Orchard') })
    const imported = await lib('import', { format: 'bibtex', data: freshBib, dryRun: false })
    assert.equal(imported.importReport.imported, 1)
    assert.match((await lib('citation', { paper: imported.papers[0].documentId, format: 'bibtex' })).citation, /new record/i)
    assert.deepEqual(h.seen.get('library'), new Set(libraryActions))
    assert.deepEqual(h.seen.get('read'), new Set(readActions))
    assert.deepEqual(h.seen.get('annotate'), new Set(['add','delete']))
    assert.equal(h.calls(), 1)
  } finally { await h.close() }
  assert.equal(references(root).documents, 2)
  const target = join(dir, 'recovered')
  restoreStore(root, target).close()
  const recovered = await host(dir, target, { resolve: async () => ({ fields: {}, sources: [] }) })
  try {
    assert.equal((await recovered.call('analysis', { taskId })).papers[0].documentId, paper)
    assert.equal((await recovered.call('analysis', { taskId })).papers[0].pdfName, 'Report.pdf')
    assert.equal((await recovered.call('library', { action: 'list', injected: true })).papers[0].title, 'Orchard paper')
    assert.equal((await recovered.call('read', { paper, action: 'notes' })).total, 1)
    const window = await (await recovered.get(API_BASE + '/next-window?id=' + paper)).json()
    assert.equal(window.threads.length, 1)
    assert.equal(recovered.calls(), 0)
    assert(!fs.existsSync(join(dir, 'legacy')))
  } finally { await recovered.close() }
})
