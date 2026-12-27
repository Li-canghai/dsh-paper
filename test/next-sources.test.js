import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { createNextAnalysis } from '../lib/next-analysis.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { blobPath } from '../lib/next-pack.js'
import { summarizeProgress } from '../lib/index.js'
import { createNextSources, splitSourceLines } from '../lib/next-sources.js'

function fresh() {
  const root = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(root, { recursive: true })
  assert(fs.lstatSync(root).isDirectory() && fs.realpathSync.native(root) === root)
  return fs.mkdtempSync(join(root, 'next-sources-'))
}

function pdfBytes(label) { return Buffer.from('%PDF-1.7 ' + label + ' payload') }

function pdfFile(dir, name, label = name) {
  fs.mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  const bytes = pdfBytes(label)
  fs.writeFileSync(path, bytes, { flag: 'wx' })
  return { path, bytes, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function parsedResult(pdf) {
  const text = pdf.toString('utf8').replace(/[^\x20-\x7e]+/g, ' ').trim()
  return { markdown: text, contentList: [{ type: 'text', text, page_idx: 0 }] }
}

async function service(base, { parser = async input => parsedResult(input.pdf), full = true,
  parseConcurrency = 1, fetch, tmpRoot, resolveSource } = {}) {
  const store = openStore(join(base, 'store'))
  const jobs = new Map(), labels = [], progress = []
  let nextJob = 0
  const manager = {
    start(spec) {
      const id = 'job-' + (++nextJob)
      const hooks = spec.run({ id, updateProgress(line) { progress.push({ id, line }) } })
      jobs.set(id, { ...hooks, spec })
      labels.push(spec.label)
      return id
    },
  }
  let analysis
  try {
    analysis = createNextAnalysis(store, { parser, jobs: () => manager, legacy: join(base, 'legacy'),
      parseConcurrency, full, fetch, tmpRoot: tmpRoot ?? join(base, 'downloads'), resolveSource })
  } catch (error) { store.close(); throw error }
  let closed = false
  return {
    store, analysis, jobs, labels, progress,
    call(args, options = {}) {
      const signal = options.signal
      return analysis.tool.execute(args, { agent: { session: { id: options.session ?? 'home' } }, signal })
    },
    async close() {
      if (closed) return
      closed = true
      try { await analysis.close() } finally { store.close() }
    },
  }
}

function response(body, { contentType = 'application/pdf', url = 'https://example.test/', status = 200 } = {}) {
  const bytes = Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(String(body))
  return {
    ok: status >= 200 && status < 300, status, url,
    headers: { get: name => name.toLowerCase() === 'content-type' ? contentType : null },
    text: async () => bytes.toString('utf8'),
    json: async () => JSON.parse(bytes.toString('utf8')),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

function fakeFetch(routes) {
  const calls = []
  const impl = async url => {
    const target = String(url)
    calls.push(target)
    if (!Object.hasOwn(routes, target)) throw new Error('offline fetch has no route: ' + target)
    return routes[target]
  }
  impl.calls = calls
  return impl
}

function gateParser(gates, calls) {
  return async ({ pdf, pdfName, signal }) => {
    calls.push(pdfName)
    const gate = gates.get(pdfName)
    if (gate) {
      gate.started.resolve()
      await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason ?? new Error('aborted'))
        if (signal.aborted) return abort()
        signal.addEventListener('abort', abort, { once: true })
        gate.release.promise.then(() => { signal.removeEventListener('abort', abort); resolve() }, reject)
      })
    }
    return parsedResult(pdf)
  }
}

test('source adapter keeps library ids local, chunks external lines and splits only line breaks', async () => {
  const calls = []
  const id = 'b'.repeat(64)
  const store = { get(value) { return value === id ? { pdfName: 'Known.pdf', pdfPath: 'internal-known' } : undefined } }
  const adapter = createNextSources({ resolve: async (raw, options) => {
    calls.push({ raw, cwd: options.cwd })
    return { items: raw.split('\n').map(value => ({ sourceType: 'url', pdfPath: 'cache-' + value })), failures: [{ input: raw, error: 'bad remote' }] }
  } })
  assert.deepEqual(splitSourceLines('a\r\nb\rc\n\n d '), ['a', 'b', 'c', 'd'])
  const first = 'https://example.test/one,with-space'
  const answer = await adapter.resolve(first + '\r\n"' + id.toUpperCase() + '"\r\nhttps://example.test/two\nhttps://example.test/three', { store })
  assert.deepEqual(calls.map(call => call.raw), [first, 'https://example.test/two\nhttps://example.test/three'])
  assert(calls.every(call => call.cwd.includes('dsh-paper-no-session-cwd-')))
  assert.deepEqual(answer.items.map(item => item.sourceType), ['url', 'library', 'url', 'url'])
  assert.equal(answer.items[1].documentId, id)
  assert.equal(answer.failures.length, 2)
  assert(answer.failures.every(failure => failure.error === 'bad remote'))
})

test('source adapter rejects relative paths without a trusted cwd and protected storage inputs before resolution', async () => {
  const base = fresh(), protectedRoot = join(base, 'store'), protectedFile = join(protectedRoot, 'blobs', 'hidden.pdf')
  const calls = []
  const adapter = createNextSources({ protectedPaths: [protectedRoot], resolve: async raw => {
    calls.push(raw)
    return { items: [], failures: [] }
  } })
  const answer = await adapter.resolve(['relative.pdf', protectedFile, protectedRoot, 'https://example.test/ok.pdf'].join('\n'), { store: {} })
  assert.deepEqual(calls, ['https://example.test/ok.pdf'])
  assert.equal(answer.failures.length, 3)
  for (const failure of answer.failures) {
    assert.match(failure.error, /相对路径|存储目录/)
    assert.equal(failure.error.includes(base), false)
    assert.equal(failure.error.includes('hidden.pdf'), false)
  }
})

test('full schema is accepted by the host, adds title and per-paper receipt fields, and protected inputs fail closed without paths', async t => {
  const base = fresh()
  const full = await service(base)
  t.after(() => full.close())
  assertSupportedJsonSchema(full.analysis.tool.parameters)
  assertSupportedJsonSchema(full.analysis.tool.output.schema)
  assert.equal(full.analysis.tool.parameters.properties.title.type, 'string')
  const paperProps = full.analysis.tool.output.schema.properties.papers.items.properties
  assert.equal(paperProps.taskId.type, 'string')
  assert.equal(paperProps.jobId.type, 'string')
  assert.equal(paperProps.code.type, 'string')
  const denied = await full.call({ source: [join(full.store.root, 'blobs', 'hidden.pdf'), full.store.root,
    join(base, 'legacy'), 'relative.pdf'].join('\n') })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'NO_PAPERS')
  assert.deepEqual(denied.papers, [])
  assert.equal(denied.failures.length, 4)
  for (const failure of denied.failures) {
    assert.equal(failure.includes(base), false)
    assert.equal(/hidden|blobs|legacy/.test(failure), false)
  }
  assert.equal(full.jobs.size, 0)

  const def = await service(fresh(), { full: false })
  t.after(() => def.close())
  assertSupportedJsonSchema(def.analysis.tool.parameters)
  assert.equal(Object.hasOwn(def.analysis.tool.parameters.properties, 'title'), false)
  assert.equal(Object.hasOwn(def.analysis.tool.output.schema.properties.papers.items.properties, 'taskId'), false)
})

test('automatic naming publishes with the parse and never overrides a later manual label on reparse', async t => {
  const base = fresh(), pdf = pdfFile(base, 'original.pdf', 'original')
  const h = await service(base, { parser: async () => ({ markdown: '# Actual title',
    contentList: [{ type: 'text', page_idx: 0, text: 'Actual title', text_level: 1 }] }) })
  t.after(() => h.close())
  const first = await h.call({ source: pdf.path, wait_ms: 5000 })
  assert.equal(first.papers[0].pdfName, 'Actual title.pdf')
  const row = h.store.get(pdf.sha256)
  assert.equal(row.renamedBy, 'auto')
  assert.equal(row.version, h.store.parseTasks.get(first.taskId, 'home').version)
  h.store.rename(pdf.sha256, 'My label.pdf', row.version)
  const second = await h.call({ source: pdf.sha256, reparse: true, wait_ms: 5000 })
  assert.equal(second.ok, true, second.notice)
  assert.equal(second.papers[0].pdfName, 'My label.pdf')
  assert.equal((await h.call({ taskId: first.taskId })).papers[0].pdfName, 'My label.pdf')
  assert.equal(h.store.get(pdf.sha256).title, 'Actual title')
  assert.equal(h.store.get(pdf.sha256).renamedBy, 'manual')
})

test('full single-source path reuses ready data without a second parse or blind metadata rewrite', async t => {
  const base = fresh(), first = pdfFile(base, 'Attention, Paper.pdf', 'attention'), named = pdfFile(base, 'Second.pdf', 'second')
  const calls = []
  const h = await service(base, { parser: async input => { calls.push(input.pdfName); return parsedResult(input.pdf) } })
  t.after(() => h.close())
  const ready = await h.call({ source: first.path, wait_ms: 5000 })
  assert.equal(ready.ok, true, ready.notice)
  assert.equal(ready.mode, 'result')
  assert.equal(ready.papers.length, 1)
  assert.equal(ready.papers[0].status, 'ready')
  assert.equal(ready.papers[0].documentId, first.sha256)
  assert.equal(ready.papers[0].sourceType, 'local')
  assert.equal(ready.papers[0].sourceDir, base)
  assert.equal(ready.papers[0].pdfName, 'Attention, Paper.pdf')
  assert.equal(calls.length, 1)
  assert.deepEqual(h.labels, ['解析 Attention, Paper.pdf'])
  assert.equal(h.store.get(first.sha256).sourceType, 'local')
  assert.equal(h.store.get(first.sha256).sourceDir, base)
  assert.equal(h.store.get(first.sha256).title, undefined)
  const version = h.store.get(first.sha256).version
  const reused = await h.call({ source: first.path, title: '不创建新作业', wait_ms: 5000 })
  assert.equal(reused.ok, true)
  assert.equal(reused.mode, 'result')
  assert.equal(reused.taskId, undefined)
  assert.equal(reused.papers[0].documentId, first.sha256)
  assert.equal(calls.length, 1)
  assert.equal(h.jobs.size, 1)
  assert.equal(h.store.get(first.sha256).version, version)
  assert.equal((await h.call({ taskId: ready.taskId })).papers[0].status, 'ready')
  assert.equal((await h.call({ taskId: ready.taskId }, { session: 'foreign' })).code, 'TASK_NOT_FOUND')
  const titled = await h.call({ source: named.path, title: 'Transformer 系列', wait_ms: 5000 })
  assert.equal(titled.ok, true, titled.notice)
  assert.equal(titled.papers[0].status, 'ready')
  assert.equal(h.labels.at(-1), 'Transformer 系列')
  assert.equal(calls.length, 2)
})

test('full multiline folder batch returns per-paper tasks, keeps title as labels and deduplicates submissions', async t => {
  const base = fresh(), folder = join(base, 'papers, set')
  const alpha = pdfFile(folder, 'Alpha one.pdf', 'alpha'), beta = pdfFile(folder, 'Beta two.pdf', 'beta')
  const calls = []
  const h = await service(base, { parser: async input => { calls.push(input.pdfName); return parsedResult(input.pdf) } })
  t.after(() => h.close())
  const source = ['"' + alpha.path + '"', folder, alpha.path].join('\r\n')
  const answer = await h.call({ source, title: 'Transformer 系列', wait_ms: 5000 })
  assert.equal(answer.ok, true, answer.notice)
  assert.equal(answer.mode, 'result')
  assert.match(answer.taskId, /^task-/)
  const reread = await h.call({ taskId: answer.taskId })
  assert.deepEqual(reread.papers, answer.papers)
  assert.equal((await h.call({ taskId: answer.taskId }, { session: 'other' })).code, 'TASK_NOT_FOUND')
  assert.equal(answer.papers.length, 2)
  const byName = new Map(answer.papers.map(paper => [paper.pdfName, paper]))
  for (const [file, pdfName, sourceType] of [[alpha, 'Alpha one.pdf', 'local'], [beta, 'Beta two.pdf', 'folder']]) {
    const paper = byName.get(pdfName)
    assert.equal(paper.status, 'ready')
    assert.equal(paper.documentId, file.sha256)
    assert.equal(paper.sourceType, sourceType)
    assert.equal(paper.sourceDir, folder)
    assert.equal(typeof paper.taskId, 'string')
    assert.equal(paper.jobId, undefined)
    const row = h.store.get(file.sha256)
    assert.equal(row.sourceDir, folder)
    assert.equal(row.sourceType, sourceType)
    assert.equal(row.pdfName, pdfName)
  }
  assert.equal(calls.length, 2)
  assert.equal(h.jobs.size, 1)
  assert.deepEqual(h.labels, ['Transformer 系列'])
  assert.equal(h.store.parseTasks.batch(answer.taskId, 'home').label, 'Transformer 系列')
  assert.equal(h.store.list({ limit: 10 }).total, 2)
  assert.equal((await h.call({ taskId: byName.get('Alpha one.pdf').taskId })).papers[0].documentId, alpha.sha256)
})

test('full mode resolves local, arXiv, URL and DOI offline, persists metadata on first parse and reuses cached results', async t => {
  const base = fresh(), local = pdfFile(base, 'local.pdf', 'local unique')
  const api = 'https://export.arxiv.org/api/query?id_list=2401.12345'
  const arxivPdf = 'https://arxiv.org/pdf/2401.12345v1'
  const urlPdf = 'https://example.test/direct.pdf'
  const crossref = 'https://api.crossref.org/works/10.1234/abc'
  const doiPdf = 'https://example.test/doi-paper.pdf'
  const xml = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2401.12345v1</id><published>2024-01-22T18:00:00Z</published><title type="text">A Very\n  Long Title</title><author><name>Author One</name></author><author><name>Author Two</name></author></entry></feed>'
  const crossrefBody = JSON.stringify({ message: { DOI: '10.1234/abc', title: ['A Published Paper'], author: [{ given: 'Author', family: 'Three' }], issued: { 'date-parts': [[2020, 3, 1]] }, link: [{ 'content-type': 'application/pdf', URL: doiPdf }] } })
  const fetch = fakeFetch({
    [api]: response(xml, { contentType: 'application/atom+xml', url: api }),
    [arxivPdf]: response(pdfBytes('arxiv remote'), { url: arxivPdf }),
    [crossref]: response(crossrefBody, { contentType: 'application/json', url: crossref }),
    [doiPdf]: response(pdfBytes('doi remote'), { url: doiPdf }),
    [urlPdf]: response(pdfBytes('url remote'), { url: urlPdf }),
  })
  const calls = []
  const h = await service(base, { fetch, parser: async input => {
    calls.push({ arxivId: input.arxivId, enabled: input.settings.texSourceEnabled })
    return parsedResult(input.pdf)
  } })
  t.after(() => h.close())
  h.store.setPreference('settings', { texSourceEnabled: true }, 0)
  const source = [local.path, '2401.12345', urlPdf, 'doi:10.1234/abc'].join('\n')
  const answer = await h.call({ source, wait_ms: 5000 })
  assert.equal(answer.ok, true, answer.notice)
  assert.equal(answer.mode, 'result')
  assert.equal(answer.papers.length, 4)
  assert.equal(calls.length, 4)
  assert.equal(h.jobs.size, 1)
  assert.deepEqual(fetch.calls, [api, arxivPdf, urlPdf, crossref, doiPdf])
  const byType = new Map(answer.papers.map(paper => [paper.sourceType, paper]))
  assert.deepEqual([...byType.keys()].sort(), ['arxiv', 'doi', 'local', 'url'])
  assert.equal(byType.get('local').documentId, local.sha256)
  assert.equal(byType.get('local').sourceDir, base)
  assert.equal(byType.get('arxiv').title, 'A Very Long Title')
  assert.equal(byType.get('doi').title, 'A Published Paper')
  assert.equal(byType.get('url').title, undefined)
  for (const type of ['arxiv', 'doi', 'url']) assert.equal(byType.get(type).sourceDir, undefined)
  const arxivRow = h.store.get(byType.get('arxiv').documentId)
  assert.equal(arxivRow.title, 'A Very Long Title')
  assert.deepEqual(arxivRow.authors, ['Author One', 'Author Two'])
  assert.equal(arxivRow.year, '2024')
  assert.equal(arxivRow.sourceType, 'arxiv')
  assert.equal(arxivRow.archiveId, '2401.12345v1')
  assert.equal(arxivRow.sourceUrl, undefined)
  assert.equal(arxivRow.sourceDir, undefined)
  const doiRow = h.store.get(byType.get('doi').documentId)
  assert.equal(doiRow.title, 'A Published Paper')
  assert.deepEqual(doiRow.authors, ['Author Three'])
  assert.equal(doiRow.year, '2020')
  assert.equal(doiRow.sourceType, 'doi')
  assert.equal(h.store.get(byType.get('url').documentId).sourceType, 'url')
  const versions = Object.fromEntries(answer.papers.map(paper => [paper.documentId, h.store.get(paper.documentId).version]))
  const again = await h.call({ source, wait_ms: 5000 })
  assert.equal(again.ok, true, again.notice)
  assert.equal(again.mode, 'result')
  assert.equal(again.papers.length, 4)
  assert(again.papers.every(paper => paper.status === 'ready'))
  assert.equal(calls.length, 4)
  assert.equal(h.jobs.size, 1)
  assert.deepEqual(fetch.calls.slice(5), [api, crossref])
  for (const [id, version] of Object.entries(versions)) assert.equal(h.store.get(id).version, version)
  assert.deepEqual(calls.filter(row => row.arxivId), [{ arxivId: '2401.12345v1', enabled: true }])
  const reparsed = await h.call({ source: arxivRow.id, reparse: true, wait_ms: 5000 })
  assert.equal(reparsed.ok, true, reparsed.notice)
  assert.deepEqual(calls.at(-1), { arxivId: '2401.12345v1', enabled: true })
  assert.equal(calls.length, 5)
})

test('full batch isolates source failures and invalid PDFs while valid papers proceed', async t => {
  const base = fresh(), good = pdfFile(base, 'good.pdf', 'good'), bad = pdfFile(base, 'bad.pdf', 'bad')
  fs.writeFileSync(bad.path, 'not a pdf but exists', { flag: 'w' })
  const missing = 'https://example.test/missing.pdf'
  const fetch = fakeFetch({})
  const calls = []
  const h = await service(base, { fetch, parser: async input => { calls.push(input.pdfName); return parsedResult(input.pdf) } })
  t.after(() => h.close())
  const answer = await h.call({ source: [good.path, missing, bad.path].join('\n'), wait_ms: 5000 })
  assert.equal(answer.ok, true, answer.notice)
  assert.equal(answer.mode, 'result')
  assert.equal(answer.papers.length, 2)
  assert.equal(answer.failures.length, 1)
  assert.match(answer.failures[0], /offline fetch has no route/)
  const ready = answer.papers.find(paper => paper.status === 'ready')
  const failed = answer.papers.find(paper => paper.status === 'failed')
  assert.equal(ready.documentId, good.sha256)
  assert.equal(failed.pdfName, 'bad.pdf')
  assert.equal(failed.sourceType, 'local')
  assert.equal(failed.code, 'INVALID_PDF')
  assert.equal(typeof failed.error, 'string')
  assert.equal(calls.length, 1)
  assert.equal(h.jobs.size, 1)
  const none = await h.call({ source: missing })
  assert.equal(none.ok, false)
  assert.equal(none.code, 'NO_PAPERS')
  assert.deepEqual(none.papers, [])
  assert.equal(none.failures.length, 1)
  assert.equal(calls.length, 1)
})

test('full batch abort ends only its wait; one job cancels queued and running members and concurrent duplicates never reach the parser', async t => {
  const base = fresh(), a = pdfFile(base, 'gate-a.pdf', 'gate a'), b = pdfFile(base, 'gate-b.pdf', 'gate b')
  const startA = Promise.withResolvers(), releaseA = Promise.withResolvers()
  const calls = [], gates = new Map([['gate-a.pdf', { started: startA, release: releaseA }]])
  const h = await service(base, { parser: gateParser(gates, calls) })
  t.after(() => h.close())
  const controller = new AbortController()
  const waiting = h.call({ source: [a.path, b.path].join('\n'), wait_ms: 5000 }, { signal: controller.signal })
  await startA.promise
  assert.equal(h.jobs.size, 1)
  controller.abort()
  const receipt = await waiting
  assert.equal(receipt.ok, true, receipt.notice)
  assert.equal(receipt.mode, 'queued')
  assert.equal(receipt.papers.length, 2)
  assert.deepEqual(receipt.papers.map(paper => paper.status).sort(), ['queued', 'running'])
  assert(receipt.papers.every(paper => typeof paper.taskId === 'string' && typeof paper.jobId === 'string'))
  assert.match(receipt.taskId, /^task-/)
  assert(receipt.papers.every(paper => paper.jobId === receipt.jobId))
  assert.deepEqual((await h.call({ taskId: receipt.taskId })).papers, receipt.papers)
  assert.equal(calls.length, 1)
  releaseA.resolve()
  for (const paper of receipt.papers) assert.equal((await h.jobs.get(paper.jobId).done).status, 'completed')
  assert.equal(calls.length, 2)
  for (const paper of receipt.papers) assert.equal((await h.call({ taskId: paper.taskId })).papers[0].status, 'ready')

  const base2 = fresh(), c = pdfFile(base2, 'gate-c.pdf', 'gate c'), d = pdfFile(base2, 'gate-d.pdf', 'gate d')
  const startC = Promise.withResolvers(), releaseC = Promise.withResolvers()
  const calls2 = [], gates2 = new Map([['gate-c.pdf', { started: startC, release: releaseC }]])
  const h2 = await service(base2, { parser: gateParser(gates2, calls2) })
  t.after(() => h2.close())
  const batch = await h2.call({ source: [c.path, d.path].join('\n') })
  await startC.promise
  const current = await h2.call({ taskId: batch.taskId })
  const running = current.papers.find(paper => paper.pdfName === 'gate-c.pdf')
  const queued = current.papers.find(paper => paper.pdfName === 'gate-d.pdf')
  assert.equal(running.status, 'running')
  assert.equal(queued.status, 'queued')
  assert.equal(queued.jobId, running.jobId)
  assert.equal(h2.jobs.size, 1)
  assert.equal((await h2.call({ taskId: running.taskId }, { session: 'foreign' })).code, 'TASK_NOT_FOUND')
  assert.equal(calls2.length, 1)
  const duplicate = await h2.call({ source: c.path })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.papers[0].code, 'NOT_SUBMITTED')
  assert.equal(calls2.length, 1)
  assert.equal(h2.jobs.size, 1)
  assert.equal(h2.jobs.get(batch.jobId).cancel(), undefined)
  assert.equal((await h2.jobs.get(batch.jobId).done).status, 'killed')
  for (const paper of batch.papers) assert.equal((await h2.call({ taskId: paper.taskId })).code, 'PARSE_CANCELLED')
  assert.equal(h2.store.get(c.sha256), null)
  assert.equal(calls2.length, 1)

  const startD = Promise.withResolvers(), releaseD = Promise.withResolvers()
  gates2.set('gate-d.pdf', { started: startD, release: releaseD })
  const retry = await h2.call({ source: d.path })
  await startD.promise
  assert.equal(retry.papers[0].status, 'queued')
  h2.jobs.get(retry.jobId).cancel()
  assert.equal((await h2.jobs.get(retry.jobId).done).status, 'killed')
  assert.equal((await h2.call({ taskId: retry.taskId })).code, 'PARSE_CANCELLED')
  assert.equal(h2.store.get(d.sha256), null)
  assert.equal(calls2.length, 2)
})

test('batch snapshot restores running and queued originals, replays completion and retries only failed attempts', async t => {
  const base = fresh(), a = pdfFile(base, 'a.pdf'), b = pdfFile(base, 'b.pdf'), c = pdfFile(base, 'c.pdf')
  const started = Promise.withResolvers(), release = Promise.withResolvers(), calls = []
  const h = await service(base, { parser: gateParser(new Map([['b.pdf', { started, release }]]), calls) })
  t.after(() => h.close())
  const queued = await h.call({ source: [a.path, b.path, c.path].join('\n'), title: 'Resume batch' })
  await started.promise
  const tasks = h.store.parseTasks, batch = tasks.batch(queued.taskId, 'home')
  assert.deepEqual(batch.items.map(x => x.status), ['ready','running','queued'])
  assert.deepEqual(tasks.queue(), { pending: 1, running: 1 })
  assert.equal(tasks.pending('other').length, 0)
  assert.equal(tasks.pending('home').length, 2)
  const panel = tasks.panel('home', [a.sha256, b.sha256], summarizeProgress, 1)
  assert.equal(panel.jobs.length, 1)
  assert.deepEqual(panel.progress, { total: 3, finished: 1, running: 1, pending: 1, blocked: 0, percent: 33 })
  h.store.snapshot()
  const target = fresh()
  restoreStore(h.store.root, join(target, 'store')).close()
  const retried = []
  const restored = await service(target, { parser: async ({ pdfName, pdf }) => { retried.push(pdfName); return parsedResult(pdf) } })
  t.after(() => restored.close())
  const before = await restored.call({ taskId: queued.taskId })
  assert.deepEqual(before.papers.map(x => x.code ?? x.status), ['ready','PARSE_INTERRUPTED','PARSE_INTERRUPTED'])
  assert.equal(before.jobId, undefined)
  assert.deepEqual(retried, [])
  const prior = before.papers[1].taskId
  assert.equal(restored.analysis.retry('other', prior).ok, false)
  assert.equal(restored.analysis.retry('home', before.papers[0].taskId).ok, false)
  const retry = restored.analysis.retry('home', undefined, 200)
  assert.equal(retry.retried, 2)
  assert.equal(restored.analysis.retry('home', prior).ok, false)
  assert.equal((await restored.jobs.get(retry.jobId).done).status, 'completed')
  assert.deepEqual(retried, ['b.pdf','c.pdf'])
  assert.equal(restored.store.parseTasks.pending('home').length, 0)
  assert.equal(restored.analysis.retry('home', undefined, 200).retried, 0)
  assert.equal(restored.store.parseTasks.batch(retry.taskId, 'home').items[0].previous, prior)
  assert.equal((await restored.call({ taskId: prior })).code, 'PARSE_INTERRUPTED')
  assert.equal(restored.store.verify().documents, 3)
  assert.deepEqual(calls, ['a.pdf','b.pdf'])
  release.resolve()
  assert.equal((await h.jobs.get(queued.jobId).done).status, 'completed')
  const copy = restoreStore(h.store.root, join(fresh(), 'replayed'))
  try { assert.deepEqual(copy.parseTasks.batch(queued.taskId, 'home').items.map(x => x.status), ['ready','ready','ready']) }
  finally { copy.close() }
})

test('batch budget, mixed reuse and partial failures never require bulk outline reads or silent resubmission', async t => {
  const base = fresh(), a = pdfFile(base, 'a.pdf'), b = pdfFile(base, 'b.pdf'), calls = []
  const h = await service(base, { parser: async ({ pdf, pdfName }) => {
    calls.push(pdfName)
    if (pdfName === 'b.pdf' && calls.length === 2) throw new Error('simulated outage')
    return parsedResult(pdf)
  } })
  t.after(() => h.close())
  assert.equal((await h.call({ source: Array(501).fill(a.path).join('\n') })).code, 'BATCH_LIMIT')
  await h.call({ source: a.path, wait_ms: 5000 })
  h.store.withReader = () => { throw new Error('unexpected body load') }
  const answer = await h.call({ source: a.sha256 + '\n' + b.path, wait_ms: 5000 })
  assert.deepEqual(answer.papers.map(x => x.status), ['ready','failed'])
  assert.deepEqual((await h.call({ taskId: answer.taskId })).papers, answer.papers)
  const failed = answer.papers[1].taskId
  assert.equal(h.store.parseTasks.pending('home')[0].task, failed)
  const retry = h.analysis.retry('home', failed)
  assert.equal((await h.jobs.get(retry.jobId).done).status, 'completed')
  assert.equal(h.analysis.retry('home', failed).ok, false)
  assert.deepEqual(calls, ['a.pdf','b.pdf','b.pdf'])
  assert.equal(h.store.get(b.sha256).sourceDir, base)
})

test('batch progress and dismissal keep pagination stable, drop retry references and preserve durable history', async t => {
  const base = fresh(), a = pdfFile(base, 'a.pdf'), b = pdfFile(base, 'b.pdf')
  const h = await service(base, { parser: async () => { throw new Error('test failure') } })
  t.after(() => h.close())
  const revision = h.store.catalogPage({}).revision
  const answer = await h.call({ source: [a.path, b.path].join('\n'), wait_ms: 5000 })
  const task = answer.papers[0].taskId, tasks = h.store.parseTasks
  assert.equal(tasks.dismiss(task, 'other'), false)
  assert.equal(tasks.dismiss(task, 'home'), true)
  assert.equal(tasks.dismiss(task, 'home'), false)
  assert.equal(h.analysis.retry('home', task).ok, false)
  assert.equal(h.store.catalogPage({ revision }).revision, revision)
  const copy = restoreStore(h.store.root, join(fresh(), 'restored'))
  try {
    assert.equal(copy.parseTasks.batch(answer.taskId, 'home').items.length, 2)
    assert.equal(copy.parseTasks.pending('home').length, 1)
    assert.equal(fs.existsSync(blobPath(copy.root, a.sha256, 'pdf')), false)
    assert.deepEqual(fs.readFileSync(blobPath(copy.root, b.sha256, 'pdf')), b.bytes)
    copy.add({ pdfName: 'other.pdf', pdf: Buffer.from('other'), markdown: 'Hi', content: [], outline: '' })
    assert.throws(() => copy.catalogPage({ revision }), /version conflict/)
  } finally { copy.close() }
})

test('batch purge forgets only removed members, including reused references, and drops an empty manifest', async t => {
  const base = fresh(), a = pdfFile(base, 'a.pdf'), b = pdfFile(base, 'b.pdf')
  const h = await service(base)
  t.after(() => h.close())
  const first = await h.call({ source: a.path, wait_ms: 5000 })
  const answer = await h.call({ source: a.sha256 + '\n' + b.path, wait_ms: 5000 })
  const purge = id => { h.store.item([id], { action: 'trash' }); h.store.purge(id) }
  purge(a.sha256)
  assert.equal((await h.call({ taskId: first.taskId })).code, 'TASK_NOT_FOUND')
  assert.deepEqual((await h.call({ taskId: answer.taskId })).papers.map(p => p.documentId), [b.sha256])
  purge(b.sha256)
  assert.equal((await h.call({ taskId: answer.taskId })).code, 'TASK_NOT_FOUND')
  const copy = restoreStore(h.store.root, join(fresh(), 'restored'))
  try { assert.equal(copy.parseTasks.batch(answer.taskId, 'home'), undefined) } finally { copy.close() }
})

test('standalone exports only named files, reuses library assets and preserves unrelated pending work and user edits', async t => {
  const base = fresh(), a = pdfFile(base, 'first.pdf'), b = pdfFile(base, 'second.pdf'), c = pdfFile(base, 'pending.pdf')
  const calls = [], image = Buffer.from('mock raster')
  const h = await service(base, { parser: async ({ pdfName, pdf }) => {
    calls.push(pdfName)
    assert.deepEqual(pdf, b.bytes)
    return { markdown: '# Second\n![chart](images/chart.png)', images: [{ name: 'images/chart.png', bytes: image }] }
  } })
  t.after(() => h.close())
  h.store.add({ pdfName: 'archived.pdf', pdf: a.bytes, markdown: '# First\n![](images/first.jpg)', content: [],
    images: [{ name: 'images/first.jpg', bytes: image }] })
  const revision = h.store.catalogPage({}).revision
  const service0 = h.analysis.standalone
  const result = await service0.add('home', [a.path, c.path, c.path])
  assert.equal(result.added.length, 2)
  assert.equal(result.skipped, 1)
  assert.equal(h.jobs.size, 0)
  assert.equal(service0.list('other').items.length, 0)
  fs.writeFileSync(join(base, 'first.md'), 'personal', { flag: 'wx' })
  const answer = await h.call({ library: false, source: [b.path, a.path, a.path, base, 'https://example.test/no'].join('\n'), wait_ms: 5000 })
  assert.equal(answer.mode, 'result', JSON.stringify(answer))
  assert.deepEqual(answer.papers.map(p => [p.pdfName, p.status, p.documentId]), [['second.pdf','ready',undefined],['first.pdf','ready',undefined]])
  assert.equal(answer.failures.length, 2)
  assert.deepEqual(calls, ['second.pdf'])
  assert.deepEqual(fs.readFileSync(join(base, 'images', 'first.jpg')), image)
  assert.deepEqual(fs.readFileSync(join(base, 'images', 'chart.png')), image)
  assert.equal(fs.readFileSync(join(base, fs.readdirSync(base).find(n => n.startsWith('first.bak-'))), 'utf8'), 'personal')
  assert.equal(fs.readFileSync(answer.papers[0].markdownPath, 'utf8'), '# Second\n![chart](images/chart.png)')
  assert.equal(h.store.get(b.sha256), null)
  assert.equal(fs.existsSync(blobPath(h.store.root, b.sha256, 'pdf')), false)
  assert.equal(h.store.catalogPage({ revision }).revision, revision)
  assert.deepEqual(h.store.session('home').value.documentIds, [])
  assert.deepEqual(service0.list('home').items.map(row => row.pdfName), ['pending.pdf'])
  assert.equal(service0.list('home').done.length, 2)
  assert.equal((await h.call({ taskId: answer.taskId }, { session: 'other' })).code, 'TASK_NOT_FOUND')
  assert.equal((await h.call({ taskId: answer.papers[0].taskId })).papers[0].markdownPath, join(base, 'second.md'))
  const copy = restoreStore(h.store.root, join(fresh(), 'copy'))
  try {
    assert.equal(copy.exportQueue.recent('home').length, 2)
    assert.equal(copy.exportQueue.list('home')[0].status, 'pending')
    assert.equal(copy.exportQueue.lookup('home', answer.taskId).length, 2)
    assert.equal(copy.exportQueue.lookup('other', answer.taskId).length, 0)
  } finally { copy.close() }
})

test('standalone and ingest share a gate; restore interrupts active work without charging and cancellation is durable', async t => {
  const base = fresh(), a = pdfFile(base, 'a.pdf'), b = pdfFile(base, 'b.pdf'), c = pdfFile(base, 'c.pdf')
  const started = Promise.withResolvers(), release = Promise.withResolvers(), calls = []
  const h = await service(base, { parser: gateParser(new Map([['a.pdf', { started, release }]]), calls) })
  t.after(() => h.close())
  const ctl = new AbortController()
  const waiting = h.call({ source: a.path + '\n' + b.path, library: false, wait_ms: 5000 }, { signal: ctl.signal })
  await started.promise
  ctl.abort()
  const answer = await waiting
  assert.equal(answer.mode, 'queued')
  const ingest = await h.call({ source: c.path })
  assert.deepEqual(calls, ['a.pdf'])
  assert.deepEqual(h.analysis.standalone.list('home').items.map(row => row.status), ['running','queued'])
  assert.equal((await h.call({ source: a.path, library: false })).taskId, answer.papers[0].taskId)
  assert.equal(h.jobs.size, 2)
  h.store.snapshot()
  const copy = restoreStore(h.store.root, join(fresh(), 'copy'))
  try {
    assert.deepEqual(copy.exportQueue.list('home').map(row => row.status), ['interrupted','pending'])
    assert.deepEqual(copy.exportQueue.lookup('home', answer.taskId).map(row => row.status), ['interrupted','interrupted'])
  } finally { copy.close() }
  assert.deepEqual(calls, ['a.pdf'])
  const job = h.jobs.get(answer.jobId)
  job.cancel()
  assert.equal((await job.done).status, 'killed')
  assert.equal((await h.jobs.get(ingest.jobId).done).status, 'completed')
  assert.deepEqual(calls, ['a.pdf','c.pdf'])
  assert.equal(h.analysis.standalone.list('home').items.length, 0)
  assert.deepEqual((await h.call({ taskId: answer.taskId })).papers.map(row => row.code), ['PARSE_CANCELLED','PARSE_CANCELLED'])
  assert.equal(fs.existsSync(join(base, 'a.md')), false)
})

test('standalone refuses changed originals, storage paths, unsafe asset destinations and conflicting writers', async t => {
  const base = fresh(), a = pdfFile(base, 'a.pdf'), b = pdfFile(base, 'b.pdf'), c = pdfFile(base, 'c.pdf')
  const calls = []
  const h = await service(base, { parser: async ({ pdfName }) => {
    calls.push(pdfName)
    const name = pdfName === 'b.pdf' ? 'images/../outside.png' : 'images/existing.png'
    return { markdown: '![](' + name + ')', images: [{ name, bytes: Buffer.from('other') }] }
  } })
  t.after(() => h.close())
  const svc = h.analysis.standalone
  const internal = pdfFile(h.store.root, 'internal.pdf'), old = pdfFile(join(base,'legacy'), 'old.pdf')
  const result = await svc.add('home', [a.path, b.path, c.path, internal.path, old.path])
  assert.equal(result.failures.length, 2)
  fs.writeFileSync(a.path, '%PDF-1.7 replacement')
  fs.mkdirSync(join(base, 'images'))
  const existing = join(base, 'images', 'existing.png')
  fs.writeFileSync(existing, 'mine', { flag: 'wx' })
  const job = svc.launch('home', false, {})
  assert.equal((await h.jobs.get(job.jobId).done).status, 'failed')
  assert.deepEqual(calls, ['b.pdf','c.pdf'])
  assert.equal(fs.readFileSync(existing, 'utf8'), 'mine')
  assert.equal(fs.existsSync(join(base, 'outside.png')), false)
  assert.equal(fs.existsSync(join(base, 'c.md')), false)
  assert.equal(svc.list('home').items.every(row => row.status === 'failed'), true)
  assert.equal((await h.call({ source: b.path, library: false })).ok, false)
  assert.equal(h.jobs.size, 1)
  const first = h.store.exportQueue.list('home')[0]
  await svc.add('other', [a.path])
  const competing = h.store.exportQueue.list('other')
  const winner = h.store.exportQueue.begin('home', 'one', [first])
  assert.throws(() => h.store.exportQueue.begin('other', 'two', competing), /version conflict/)
  assert.equal(svc.list('other').items[0].status, 'pending')
  assert.equal(svc.remove('other', first.id), false)
  assert.equal(svc.remove('home', first.id, first.seq), false)
  assert.equal(svc.remove('home', first.id), true)
  assert.throws(() => h.store.exportQueue.move(winner.task, 'running'), /version conflict/)
})

test('standalone export list stays bounded, panel removal persists, and a peer cancellation wins before submission', async t => {
  const base = fresh(), a = pdfFile(base, 'pause.pdf')
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  let submissions = 0
  const h = await service(base, { parser: async ({ beforeSubmit, pdf }) => {
    started.resolve()
    await release.promise
    beforeSubmit()
    submissions++
    return parsedResult(pdf)
  } })
  t.after(async () => { release.resolve(); await h.close() })
  const revision = h.store.catalogPage({}).revision
  const queued = await h.call({ source: a.path, library: false })
  await started.promise
  const peer = openStore(h.store.root)
  try {
    const [item] = peer.exportQueue.list('home')
    assert.equal(item.status, 'running')
    peer.exportQueue.move(item.task, 'cancelled', '已移除')
  } finally { peer.close() }
  release.resolve()
  assert.equal((await h.jobs.get(queued.jobId).done).status, 'killed')
  assert.equal(submissions, 0)
  assert.equal(fs.existsSync(join(base, 'pause.md')), false)
  const svc = h.analysis.standalone, queue = h.store.exportQueue
  await assert.rejects(svc.add('home', Array(501).fill(a.path)), { status: 413 })
  const inputs = Array.from({ length: 501 }, (_, index) => ({ digest: a.sha256, name: index + '.pdf',
    path: join(base, index + '.pdf'), target: join(base, index + '.md') }))
  const full = queue.add('home', inputs.slice(0, 500))
  assert.equal(full.added.length, 500)
  assert.equal(queue.add('home', inputs.slice(500)).failures.length, 1)
  const [row] = svc.list('home').items
  assert(svc.remove('home', row.id, row.version))
  assert.equal(queue.add('home', inputs.slice(500)).added.length, 1)
  assert.equal(h.store.catalogPage({ revision }).revision, revision)
  const restored = restoreStore(h.store.root, join(fresh(), 'restore'))
  try {
    const rows = restored.exportQueue.list('home')
    assert.equal(rows.length, 500)
    assert(!rows.some(item => item.id === row.id))
    assert.equal(restored.exportQueue.lookup('home', queued.taskId)[0].status, 'cancelled')
    assert.equal(restored.all().length, 0)
  } finally { restored.close() }
})

test('bibliography-only records reject ingest and independent exports reject remote inputs without work', async t => {
  const base = fresh(), local = pdfFile(base, 'bib-local.pdf', 'bibliography record bytes')
  const h = await service(base, { parser: async () => { throw new Error('parser must not run') } })
  t.after(() => h.close())
  const added = h.store.addBibliography({ id: local.sha256, kind: 'bibliography', pdfName: 'bib.pdf', title: 'Only bibliography' })
  const id = added.id
  for (const args of [{ source: id }, { source: id, reparse: true }, { source: local.path }]) {
    const answer = await h.call({ source: args.source, ...(args.reparse ? { reparse: true } : {}), wait_ms: 5000 })
    assert.equal(answer.ok, false, JSON.stringify(args))
    assert.equal(answer.papers[0].code, 'BIBLIOGRAPHY_ONLY')
  }
  assert.equal(h.jobs.size, 0)
  let fetched = 0
  const offline = async () => { fetched += 1; throw new Error('must not fetch') }
  const closed = await service(fresh(), { fetch: offline, parser: async () => { throw new Error('parser must not run') } })
  t.after(() => closed.close())
  const rejected = await closed.call({ source: 'https://example.test/paper.pdf', library: false, title: '不应提交' })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'UNSUPPORTED')
  assert.equal(fetched, 0)
  assert.equal(closed.jobs.size, 0)
  const defaultBase = fresh(), def = await service(defaultBase, { full: false, parser: async () => { throw new Error('parser must not run') } })
  t.after(() => def.close())
  for (const args of [{ source: local.path + '\n' + local.path }, { source: local.path, title: '旧模式不收' }, { source: base }, { source: local.path, library: false }]) {
    assert.equal((await def.call(args)).ok, false)
  }
  const record = def.store.addBibliography({ id: local.sha256, kind: 'bibliography', pdfName: 'bib-default.pdf', title: 'Only bibliography' })
  assert.equal((await def.call({ source: record.id })).code, 'BIBLIOGRAPHY_ONLY')
  assert.equal((await def.call({ source: record.id, reparse: true })).code, 'BIBLIOGRAPHY_ONLY')
  assert.equal(def.jobs.size, 0)
})
