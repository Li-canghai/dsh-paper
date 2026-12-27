import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { executeOne } from './fixtures/execute-one.mjs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.js'
import { materializeMineruResult } from '../lib/mineru.js'
import { deflatedZip } from './fixtures/deflated-zip.mjs'
import { openStore, restoreStore } from '../lib/next-store.js'
import { markLegacy } from '../scripts/bench-reader.mjs'

function fresh() {
  const root = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(root, { recursive: true })
  assert(fs.lstatSync(root).isDirectory() && !relative(root, fs.realpathSync.native(root)))
  return fs.mkdtempSync(join(root, 'next-host-'))
}

const pdf = Buffer.from('%PDF-1.7 synthetic')
const result = text => ({ markdown: text, contentList: [{ type: 'text', text, page_idx: 0 }] })

test('one active task per document; publication and ready replay together, including over an old snapshot', async () => {
  const base = fresh(), old = join(base, 'old')
  markLegacy(old, 4)
  const legacy = openStore(old)
  let id, expected
  try {
    assert.equal(legacy.parseTasks, undefined)
    const ref = await legacy.parse({ pdf, pdfName: 'old.pdf' }, () => result('initial'))
    id = ref.id; expected = ref.version
    legacy.snapshot()
  } finally { legacy.close() }
  const a = restoreStore(old, join(base, 'new')), b = openStore(a.root)
  const spec = { id, expected, name: 'old.pdf', owner: 'home', source: 'library' }
  try {
    const task = a.parseTasks.begin(spec)
    assert.throws(() => b.parseTasks.begin({ ...spec, owner: 'other' }), /active/)
    assert.equal(b.parseTasks.get(task, 'other'), undefined)
    assert.throws(() => a.parseTasks.move(task, 'ready'), /commit/)
    await assert.rejects(a.parse({ id, expected }, () => result('invalid'), { task }), /conflict/)
    assert.equal(a.get(id).version, expected)
    a.parseTasks.move(task, 'running')
    const isolated = restoreStore(a.root, join(base, 'interrupted'))
    try {
      assert.equal(isolated.parseTasks.get(task, 'home').status, 'interrupted')
      assert.equal(isolated.get(id).version, expected)
    } finally { isolated.close() }
    assert.equal(b.parseTasks.get(task, 'home').status, 'running')
    const done = await a.parse({ id, expected }, () => result('replacement'), { task })
    assert.throws(() => b.parseTasks.move(task, 'failed'), /Inactive/)
    const recovered = restoreStore(a.root, join(base, 'finished'))
    try {
      const row = recovered.parseTasks.get(task, 'home')
      assert.equal(row.status, 'ready')
      assert.equal(row.version, done.version)
      assert.equal(recovered.get(id).version, done.version)
      assert.equal(recovered.search({ query: 'replacement' }).matched, 1)
    } finally { recovered.close() }
  } finally { a.close(); b.close() }
})

async function host(base, sdkParse, options = {}) {
  const tools = new Map(), jobs = new Map(), progress = []
  const runtimeDir = join(base, 'unused'), storageNextDir = join(base, 'store')
  let dispose
  const ctx = {
    effect(setup) { dispose = setup() },
    inject(names, setup) {
      assert.deepEqual(names, ['tools'])
      setup({ tools: { register(tool) {
        if (tool.name === 'Paper_analysis') {
          assertSupportedJsonSchema(tool.parameters)
          assertSupportedJsonSchema(tool.output.schema)
        }
        assert(!tools.has(tool.name))
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      } } })
    },
    get(key) {
      assert.equal(key, 'jobs')
      if (options.noJobs) return undefined
      return { start(spec) {
        if (options.deny) throw new Error('not admitted')
        assert.equal(spec.owner, 'home')
        const id = spec.kind + '-' + jobs.size
        const hooks = spec.run({ id, updateProgress: line => progress.push(line) })
        jobs.set(id, hooks)
        return id
      } }
    },
  }
  await apply(ctx, { runtimeDir, storageNextDir, storageNextAnalysis: true, sdkParse, parseConcurrency: 1,
    fetch: options.fetch ?? (() => { throw new Error('offline') }) })
  assert.deepEqual([...tools.keys()].sort(), ['Paper_analysis', 'Paper_annotate', 'Paper_library', 'Paper_read'])
  const call = (args, other = {}, name = 'analysis') => tools.get('Paper_' + name).execute(args, {
    agent: { session: { id: 'home' } }, ...other,
  })
  return { call, jobs, progress, close: dispose, root: storageNextDir }
}

function sourceFile(base, name = 'sample.pdf') {
  const path = join(base, name)
  fs.writeFileSync(path, Buffer.concat([pdf, Buffer.from(name)]), { flag: 'wx' })
  return path
}

function sdkResult({ outputDir }, text = 'Sample paragraph') {
  const extract_path = join(outputDir, 'full.md'), content_list_path = join(outputDir, 'content_list.json')
  fs.writeFileSync(extract_path, text, { flag: 'wx' })
  fs.writeFileSync(content_list_path, JSON.stringify(result(text).contentList), { flag: 'wx' })
  return { status: 'success', extract_path, content_list_path }
}

test('apply → job → SDK ZIP → read/search/annotate → reparse from immutable PDF → reopen', async () => {
  const base = fresh(), source = sourceFile(base, '示例.pdf')
  const image = Buffer.from([255, 216, 255, 13]), calls = []
  const fake = async (input, options) => {
    assert.equal(options.config, undefined)
    assert.equal(input.model, 'vlm')
    assert.deepEqual(fs.readFileSync(input.pdfPath), fs.readFileSync(source))
    assert.notEqual(input.pdfPath, source)
    calls.push({ ...input, pdfBytes: fs.readFileSync(input.pdfPath) })
    if (calls.length > 1) return sdkResult(input, 'Replacement paragraph')
    const archive_path = join(input.outputDir, 'result.zip')
    const rows = [{ type: 'text', text_level: 1, text: '1 Methods', page_idx: 0 },
      { type: 'text', text: 'Retrieval paragraph', page_idx: 0 }, { type: 'image', img_path: 'images/a.jpg', page_idx: 0 }]
    fs.writeFileSync(archive_path, deflatedZip([['full.md', '# 1 Methods\n\nRetrieval paragraph\n\n![](images/a.jpg)'],
      ['task_content_list.json', JSON.stringify(rows)], ['images/a.jpg', image]]), { flag: 'wx' })
    return { status: 'success', archive_path }
  }
  const h = await host(base, fake)
  let taskId, id
  try {
    const answer = await h.call({ source: '"' + source + '"', wait_ms: 5000 })
    assert.equal(answer.mode, 'result')
    assert.equal(answer.ok, true, answer.notice)
    assert.match(answer.papers[0].outlineText, /Methods/)
    assert.equal(JSON.stringify(answer).includes('sdk-output'), false)
    assert.equal(answer.papers[0].pdfPath, undefined)
    id = answer.papers[0].documentId
    assert.equal((await h.call({ source })).papers[0].documentId, id)
    assert.equal((await h.call({ source: id.toUpperCase() })).ok, true)
    assert.equal(calls.length, 1)
    const observer = openStore(h.root)
    try {
      assert.deepEqual(observer.image(id, 'images/a.jpg').bytes, image)
      assert.equal(observer.parseTasks.get(answer.taskId, 'home').version, observer.get(id).version)
    } finally { observer.close() }
    const hit = (await h.call({ action: 'search', query: 'Retrieval' }, {}, 'read')).hits[0]
    assert.equal(hit.documentId, id)
    assert.equal((await h.call({ paper: id, blockId: hit.blockId, text: 'saved' }, {}, 'annotate')).ok, true)
    const again = await h.call({ source: id, reparse: true })
    assert.equal(again.mode, 'queued')
    taskId = again.taskId
    const end = await h.jobs.get(again.jobId).done
    assert.equal(end.status, 'completed')
    assert.deepEqual(JSON.parse(end.result), { taskId, documentId: id })
    assert.notEqual(calls[1].pdfPath, calls[0].pdfPath)
    assert.deepEqual(calls[1].pdfBytes, calls[0].pdfBytes)
    assert.notEqual(calls[1].outputDir, calls[0].outputDir)
    assert.equal(h.progress.length, 2)
    assert.equal((await h.call({ action: 'search', query: 'Retrieval' }, {}, 'read')).total, 0)
    assert.equal((await h.call({ action: 'search', query: 'Replacement' }, {}, 'read')).total, 1)
    assert.equal((await h.call({ action: 'notes', paper: id }, {}, 'read')).threads.length, 1)
  } finally { await h.close() }
  const reopened = await host(base, fake)
  try {
    const status = await reopened.call({ taskId })
    assert.equal(status.papers[0].status, 'ready')
    assert.equal(status.jobId, undefined)
    assert.equal((await reopened.call({ taskId }, { agent: { session: { id: 'foreign' } } })).code, 'TASK_NOT_FOUND')
    assert.equal(calls.length, 2)
    assert.equal(fs.existsSync(join(base, 'unused')), false)
  } finally { await reopened.close() }
})

test('interrupted wait keeps a receipt; queued cancellation bypasses a busy gate; late SDK data cannot commit', async () => {
  const base = fresh(), started = Promise.withResolvers(), release = Promise.withResolvers()
  const a = sourceFile(base), b = sourceFile(base, 'second.pdf')
  const control = new AbortController(), notes = []
  let calls = 0
  const parser = async input => {
    calls++
    started.resolve(input)
    await release.promise
    return sdkResult(input)
  }
  const h = await host(base, parser), other = await host(base, parser)
  try {
    const waiting = h.call({ source: a, wait_ms: 5000 }, { signal: control.signal, deferContext: data => notes.push(data) })
    const input = await started.promise
    control.abort()
    const first = await waiting
    assert.equal(first.papers[0].status, 'running')
    assert.equal(input.signal.aborted, false)
    assert(notes[0].content[0].text.includes(first.jobId))
    assert.equal((await other.call({ source: a })).code, 'NOT_SUBMITTED')
    assert.equal((await other.call({ taskId: first.taskId })).papers[0].status, 'running')
    const second = await h.call({ source: b })
    assert.equal(second.papers[0].status, 'queued')
    const queued = h.jobs.get(second.jobId)
    queued.cancel()
    assert.equal((await queued.done).status, 'killed')
    assert.equal((await h.call({ taskId: second.taskId })).code, 'PARSE_CANCELLED')
    const active = h.jobs.get(first.jobId)
    active.cancel()
    assert(input.signal.aborted)
    release.resolve()
    assert.equal((await active.done).status, 'killed')
    assert.equal((await h.call({ taskId: first.taskId })).code, 'PARSE_CANCELLED')
    assert.equal((await other.call({ action: 'list' }, {}, 'library')).total, 0)
    assert.equal(calls, 1)
    assert.equal((await other.call({ source: a, wait_ms: 5000 })).ok, true)
    assert.equal(calls, 2)
  } finally { release.resolve(); await h.close(); await other.close() }
})

test('closing the plugin cancels work and drains the job before closing SQLite', async () => {
  const base = fresh(), started = Promise.withResolvers()
  const h = await host(base, async input => {
    started.resolve()
    await new Promise(resolve => input.signal.addEventListener('abort', resolve, { once: true }))
    return sdkResult(input)
  })
  const queued = await h.call({ source: sourceFile(base) })
  await started.promise
  await h.close()
  assert.equal((await h.jobs.get(queued.jobId).done).status, 'killed')
  const store = openStore(h.root)
  try {
    assert.equal(store.parseTasks.get(queued.taskId, 'home').status, 'cancelled')
    assert.equal(store.list().total, 0)
  } finally { store.close() }
})

test('no legacy fallback, no dispatch without admission, no automatic upgrade and no hidden network sources', async () => {
  assert.throws(() => apply({}, { storageNextAnalysis: true }), /storageNextDir/)
  const base = fresh(), source = sourceFile(base)
  let calls = 0
  const parser = input => { calls++; return sdkResult(input) }
  for (const options of [{ noJobs: true }, { deny: true }, {}]) {
    const h = await host(base, parser, options)
    try {
      for (const args of [{ source, library: false }, { source, reparse: true }, { source: base },
        { source: 'https://example.invalid/a.pdf' }, { source: source + '\n' + source }, { source, taskId: 'mixed' },
        { source: 'a'.repeat(64), reparse: true }, { source, unknown: true }]) {
        assert.equal((await h.call(args)).ok, false)
      }
      if (options.noJobs || options.deny) assert.equal((await h.call({ source })).code, 'NO_JOB')
      assert.equal(h.jobs.size, 0)
      assert.equal(calls, 0)
    } finally { await h.close() }
  }
  const old = fresh()
  markLegacy(join(old, 'store'), 4)
  await assert.rejects(host(old, parser), /storage-next\/5/)
  assert.equal(fs.readFileSync(join(old, 'store', 'storage-format'), 'utf8'), 'dsh-paper-next/4')
  assert(!fs.existsSync(join(old, 'unused')))
})

test('malformed SDK results and conflicting edits retain the last committed source and do not leak diagnostics', async () => {
  const base = fresh(), source = sourceFile(base)
  let mode = 'ok', other, id
  const h = await host(base, input => {
    if (mode === 'throw') throw new Error('private diagnostic')
    if (mode === 'wrong path') return { status: 'success', archive_path: source }
    if (mode === 'edit') other.edit(id, other.get(id).version, { threads: [{ id: 'later' }] })
    if (mode === 'missing image' || mode === 'ambiguous') {
      const archive_path = join(input.outputDir, 'result.zip')
      const rows = result('Other').contentList
      rows.push({ type: 'image', img_path: 'images/only-in-list.jpg' })
      const entries = [['full.md', 'Other'], ['content_list.json', JSON.stringify(rows)]]
      if (mode === 'ambiguous') entries.push(['second_content_list.json', JSON.stringify(rows)])
      fs.writeFileSync(archive_path, deflatedZip(entries), { flag: 'wx' })
      return { status: 'success', archive_path }
    }
    return sdkResult(input, mode === 'ok' ? 'Original' : 'Other')
  })
  try {
    other = openStore(h.root)
    const initial = await h.call({ source, wait_ms: 5000 })
    id = initial.papers[0].documentId
    for (mode of ['throw', 'wrong path', 'missing image', 'ambiguous', 'edit']) {
      const failed = await h.call({ source: id, reparse: true, wait_ms: 5000 })
      assert.equal(failed.code, 'PARSE_FAILED')
      assert.equal(failed.papers[0].status, 'failed')
      assert(!JSON.stringify(failed).includes('private diagnostic'))
      assert.equal(other.search({ query: 'Original' }).matched, 1)
      assert.equal(other.search({ query: 'Other' }).matched, 0)
    }
    assert.equal(other.read(id).threads[0].id, 'later')
    assert.equal(h.jobs.size, 6)
  } finally { await h.close(); other?.close() }
})

test('SDK path-only fallback restores content-list-only images from one bounded archive request', async () => {
  const base = fresh(), image = Buffer.from([255, 216, 255, 7])
  let calls = 0
  const h = await host(base, input => {
    const extract_path = join(input.outputDir, 'full.md'), content_list_path = join(input.outputDir, 'content_list.json')
    const rows = result('Sample').contentList
    rows.push({ type: 'image', img_path: './fig/a.jpg', page_idx: 1 })
    fs.writeFileSync(extract_path, 'Sample', { flag: 'wx' })
    fs.writeFileSync(content_list_path, JSON.stringify(rows), { flag: 'wx' })
    return { status: 'success', extract_path, content_list_path, zip_url: 'https://example.invalid/file' }
  }, { fetch: async (url, options) => {
    calls++
    assert.equal(url.hostname, 'example.invalid')
    assert.equal(options.redirect, 'manual')
    assert(options.signal instanceof AbortSignal)
    return new Response(deflatedZip([['fig/a.jpg', image]]))
  } })
  try {
    const r = await h.call({ source: sourceFile(base), wait_ms: 5000 })
    assert(r.ok, r.notice)
    assert.equal(calls, 1)
    const store = openStore(h.root)
    try { assert.deepEqual(store.image(r.papers[0].documentId, 'fig/a.jpg').bytes, image) } finally { store.close() }
  } finally { await h.close() }
})

test('Cordis native registry dispatches the published tool and returns a readable task receipt', async t => {
  const load = name => import(pathToFileURL(createRequire(import.meta.url).resolve(name)))
  const { Context } = await load('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin((await load('@deepseek-ai/dsh-session-data')).SessionDataService)
  await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default)
  await ctx.plugin((await load('@deepseek-ai/dsh-system-prompt')).default)
  await ctx.plugin((await load('@deepseek-ai/dsh-tools')).default)
  await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native'))
  const base = fresh(), source = sourceFile(base)
  const jobs = { start(spec) {
    const id = 'native-1'
    assert.equal(spec.owner, 'native-session')
    spec.run({ id, updateProgress() {} })
    return id
  } }
  await ctx.plugin(async scope => {
    await apply({ effect: setup => scope.effect(setup), inject: (names, setup) => scope.inject(names, setup),
      get: key => key === 'jobs' ? jobs : scope.get(key) }, {
      runtimeDir: join(base, 'legacy'), storageNextDir: join(base, 'store'), storageNextAnalysis: true,
      sdkParse: input => sdkResult(input),
    })
  })
  async function call(args, name = 'Paper_analysis') {
    const answer = await executeOne(ctx.get('tools'), { name, arguments: args, callId: 'test-' + name,
      signal: new AbortController().signal, agent: { session: { id: 'native-session' } } })
    assert(!answer.isError, answer.content[0].text)
    return JSON.parse(answer.content[0].text)
  }
  const answer = await call({ source, wait_ms: 5000 })
  assert.equal(answer.ok, true, answer.notice)
  assert.equal((await call({ taskId: answer.taskId })).papers[0].status, 'ready')
  assert.equal((await call({ action: 'search', query: 'Sample' }, 'Paper_read')).total, 1)
})

test('lost main acknowledgement for task admission, start or publication never resubmits the SDK', async t => {
  const original = DatabaseSync.prototype.exec
  let fault = 0, injected = 0, calls = 0
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (fault && sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='parse_tasks'").get()) {
      const seq = this.prepare('SELECT seq FROM journal_cursor_v1').get().seq
      if (seq === fault) { fault = 0; injected++; throw new Error('lost main commit') }
    }
    return original.call(this, sql)
  })
  for (const at of [1, 2, 3]) {
    const base = fresh(), h = await host(base, input => { calls++; return sdkResult(input) })
    try {
      fault = at
      const r = await h.call({ source: sourceFile(base), wait_ms: 5000 })
      assert.equal(injected, at)
      assert.equal(r.papers[0]?.status, 'ready', r.notice)
      assert.equal(calls, at)
      assert.equal((await h.call({ taskId: r.taskId })).papers[0].status, 'ready')
      const db = openStore(h.root)
      try {
        assert.equal(db.parseTasks.get(r.taskId, 'home').version, 3)
        assert.equal(db.verify().documents, 1)
      } finally { db.close() }
    } finally { await h.close() }
  }
})

test('sustained main commit failure reports uncertainty, never queued or failed publication, until recovery', async t => {
  const original = DatabaseSync.prototype.exec
  let fail = true, calls = 0
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (fail && sql === 'COMMIT' && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='parse_tasks'").get() &&
        this.prepare("SELECT 1 FROM parse_tasks WHERE status='ready'").get()) throw new Error('unavailable main')
    return original.call(this, sql)
  })
  const base = fresh(), h = await host(base, input => { calls++; return sdkResult(input) })
  let taskId
  try {
    const r = await h.call({ source: sourceFile(base), wait_ms: 5000 })
    taskId = r.taskId
    assert.ok(taskId)
    assert.equal(r.code, 'PENDING')
    assert.equal(r.ok, false)
    assert.equal((await h.call({ taskId })).code, 'PENDING')
  } finally { fail = false; await h.close() }
  const reopened = await host(base, () => { calls++; throw new Error('must not resubmit') })
  try {
    assert.equal((await reopened.call({ taskId })).papers[0].status, 'ready')
    assert.equal(calls, 1)
  } finally { await reopened.close() }
})

test('legacy materializer still uses the archive and refuses multiple document structures', async () => {
  const root = fresh(), archive_path = join(root, 'result.zip')
  const original = result('Legacy archive')
  const entries = [['full.md', original.markdown], ['doc_content_list.json', JSON.stringify(original.contentList)]]
  fs.writeFileSync(archive_path, deflatedZip(entries), { flag: 'wx' })
  let rows
  const path = await materializeMineruResult({ archive_path }, root, { requireContentList: true, onContentList: list => { rows = list } })
  assert.deepEqual(rows, original.contentList)
  assert.equal(fs.readFileSync(path, 'utf8'), original.markdown)
  const second = fresh(), bad = join(second, 'result.zip')
  fs.writeFileSync(bad, deflatedZip([...entries, ['other_content_list.json', '[]']]), { flag: 'wx' })
  await assert.rejects(materializeMineruResult({ archive_path: bad }, second), /拒绝混用/)
})
