import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply, MAX_SESSION_CWDS } from '../lib/index.js'
import { seedStoredDocument, tempRoot } from './helpers.mjs'

/** Mount the host half over an empty runtime and record every log line by level. */
function startHost(root, seams = {}, workingDirectory = undefined, registryAvailable = true) {
  const routes = new Map()
  const listeners = new Map()
  const logs = { info: [], warn: [], error: [] }
  apply({
    logger: {
      info(message) { logs.info.push(String(message)) },
      warn(message) { logs.warn.push(String(message)) },
      error(message) { logs.error.push(String(message)) },
    },
    get(service) { return service === 'workingDirectory' ? workingDirectory : undefined },
    on(name, handler, options) { listeners.set(name, { handler, options }); return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) {
        const connection = {
          get fetch() {
            return registryAvailable ? { register(route) { routes.set(route.path, route); return async () => {} } } : undefined
          },
          registerFetchRoute() { throw new Error('private route registration is not a public service') },
        }
        callback({ connection })
      }
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }, { runtimeDir: join(root, 'runtime'), ...seams })
  const post = async (path, body) => {
    const response = await routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080' },
      body: JSON.stringify(body),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { post, logs, listeners, routes }
}

/** Lay down a state file before the host boots, standing in for a trimmed job history. */
async function seedJobs(root, jobs) {
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'state.json'), `${JSON.stringify({
    version: 3, documents: {}, jobs, selections: {}, settings: {},
  }, null, 2)}\n`)
}

test('a Connection without either route registry fails explicitly', async t => {
  const root = tempRoot(t, 'dsh-paper-no-registry-')
  assert.throws(() => startHost(root, {}, undefined, false), /no exact Fetch-route registry/)
})

const base = {
  documentId: 'a'.repeat(64),
  pdfPath: 'C:\\papers\\paper.pdf',
  pdfName: 'paper.pdf',
  sessionId: 'session-1',
  error: '远端失败',
  createdAt: '2026-09-28T00:00:00.000Z',
  updatedAt: '2026-09-28T00:00:00.000Z',
}

// The sidebar lists the last 200 terminal jobs while `compact()` trims the state file to
// that window: a job id it still shows can already be gone, and a card click must read as
// "no such job" rather than as a host failure that writes a stack into the log.
test('retrying a job that is gone answers 404, and one that cannot retry answers 409', async t => {
  const root = tempRoot(t, 'dsh-paper-retry-status-')
  await seedJobs(root, {
    'job-ready': { ...base, id: 'job-ready', status: 'ready', error: '' },
    'job-retried': { ...base, id: 'job-retried', status: 'retried' },
  })
  const { post, logs } = startHost(root)

  const missing = await post('/retry', { jobId: 'job-compacted-away' })
  assert.equal(missing.status, 404, 'a job id outside the retained window is a 404')
  assert.match(missing.body.error, /任务不存在/)

  const ready = await post('/retry', { jobId: 'job-ready' })
  assert.equal(ready.status, 409, 'a finished job is not retryable')
  const superseded = await post('/retry', { jobId: 'job-retried' })
  assert.equal(superseded.status, 409, 'a job a later retry already replaced is not retryable either')
  assert.equal((await post('/retry', { jobId: '../escape' })).status, 400, 'a malformed id stays a 400')

  // The API's own 4xx rule: a caller's bad request is one warn line, never a stack trace —
  // otherwise any same-origin script could flush the host log.
  assert.deepEqual(logs.error, [], 'nothing was logged as a 5xx')
  assert.ok(logs.warn.some(line => /404/.test(line)))
  assert.ok(logs.warn.every(line => !/at .*\.js:\d+/.test(line)), 'the warn lines carry no stack')
})

// A retry that is accepted still runs the whole add path, so it needs a real PDF: a published
// analysis result beside it makes the add settle without any MinerU call.
test('an accepted retry is scheduled and reported as 202', async t => {
  const root = tempRoot(t, 'dsh-paper-retry-ok-')
  // D127：提前把「已入库」的论文种进 runtime —— host 启动后 /add 的复用链就能命中，
  // 不必调 MinerU（这条用例要的是「重试被受理」，不是解析本身）。
  const { pdf, documentId } = await seedStoredDocument(root, {
    pdfBytes: '%PDF-1.7 accepted retry',
    markdown: '# Retry\n',
  })
  const { post, logs } = startHost(root)
  const added = await post('/add', { path: pdf, sessionId: 'session-1' })
  assert.equal(added.status, 202)
  // Turn the freshly reused paper into a failed attempt on disk, which is what a card's
  // 「重新解析」 button then points at.
  const statePath = join(root, 'runtime', 'state.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  state.jobs['job-failed'] = {
    id: 'job-failed',
    documentId: added.body.document.id,
    pdfPath: pdf,
    pdfName: 'paper.pdf',
    sessionId: 'session-1',
    status: 'failed',
    error: '远端失败',
    createdAt: '2026-09-28T00:00:00.000Z',
    updatedAt: '2026-09-28T00:00:00.000Z',
  }
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)

  const retried = await post('/retry', { jobId: 'job-failed' })
  assert.equal(retried.status, 202)
  assert.equal(retried.body.job.status, 'ready')
  assert.notEqual(retried.body.job.id, 'job-failed')
  assert.deepEqual(logs.error, [])
  assert.equal(documentId.length, 64)
})

// The store only feeds a dialog's initial directory, but it used to keep an entry for every
// session the host ever touched, for the lifetime of the process.
test('remembered session directories stay bounded as sessions come and go', async t => {
  const root = tempRoot(t, 'dsh-paper-session-cwds-')
  const dirs = []
  const { post, listeners } = startHost(root, { pick: async ({ initialDir }) => { dirs.push(initialDir); return [] } })
  const preStep = listeners.get('agent/pre-step').handler

  for (let index = 0; index < MAX_SESSION_CWDS + 8; index += 1) {
    await preStep({
      agent: { session: { id: `session-${index}`, header: { cwd: `${root}\\w${index}` }, snapshotEvents: () => [] } },
      step: 1,
    }, async () => ({ kind: 'enter', messages: [] }))
  }

  await post('/pick', { sessionId: 'session-0' })
  assert.equal(dirs.at(-1), '', 'the oldest session falls out of the store')

  await post('/pick', { sessionId: `session-${MAX_SESSION_CWDS + 7}` })
  assert.equal(dirs.at(-1), `${root}\\w${MAX_SESSION_CWDS + 7}`, 'a recent session still opens where it works')
})
test('pre-step remembers the live working-directory service instead of the stale header', async t => {
  const root = tempRoot(t, 'dsh-paper-current-cwd-')
  const current = root + '\\current'
  const dirs = []
  const { post, listeners } = startHost(root, {
    pick: async ({ initialDir }) => { dirs.push(initialDir); return [] },
  }, {
    get(session) {
      assert.equal(session.id, 'session-live')
      return current
    },
  })
  await listeners.get('agent/pre-step').handler({
    agent: { session: { id: 'session-live', header: { cwd: root + '\\old' }, snapshotEvents: () => [] } },
    step: 1,
  }, async () => ({ kind: 'enter', messages: [] }))
  await post('/pick', { sessionId: 'session-live' })
  assert.equal(dirs.at(-1), current)
})

test('the modern Connection registers every API and asset route without the legacy method', async t => {
  const root = tempRoot(t, 'dsh-paper-modern-routes-')
  const { routes } = startHost(root)
  assert.ok(routes.size > 20)
  assert.equal(typeof routes.get(API_BASE + '/state')?.fetch, 'function')
  assert.equal(typeof routes.get(API_BASE + '/analysis-asset')?.fetch, 'function')
})

// D181：/rename 的两条入口共用一个路由 —— 带 name 走文件层改名，不带则维持「按文章名重命名」。
test('renaming with a typed name moves the files and keeps the old call shape working', async t => {
  const root = tempRoot(t, 'dsh-paper-rename-')
  const { pdf, documentId, assetsDir } = await seedStoredDocument(root, { pdfName: 'attention.pdf', markdown: '# Attention is all you need\n' })
  const { post, logs } = startHost(root)
  const added = await post('/add', { path: pdf, sessionId: 'session-1' })
  assert.equal(added.status, 202)

  const typed = await post('/rename', { documentId, name: 'My Own Name' })
  assert.equal(typed.status, 200)
  assert.equal(typed.body.renamed, true)
  assert.equal(typed.body.pdfName, 'My Own Name.pdf')
  assert.equal(typed.body.source, 'typed', 'the response says which path produced the name')

  // 🔴 The manifest is what hydrateDocument reads the name back from: a moved file without a
  // rewritten manifest makes the next load silently restore the old name.
  const manifest = JSON.parse(await readFile(join(assetsDir, 'My Own Name.dsh-paper.json'), 'utf8'))
  assert.equal(manifest.pdfNameAtParse, 'My Own Name.pdf')

  const empty = await post('/rename', { documentId, name: '   ' })
  assert.equal(empty.status, 400, 'a name that cleans to nothing is the caller\'s mistake')
  const tooLong = await post('/rename', { documentId, name: 'x'.repeat(151) })
  assert.equal(tooLong.status, 400)

  // The typed rename now also sets the display title, so the metadata path below has a title to
  // work with. That is the D181 behaviour: the library shows `title`, and a rename that only
  // moved files would look like a no-op in the UI.
  const statePath = join(root, 'runtime', 'state.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(state.documents[documentId].title, 'My Own Name', 'the display name follows the typed name')

  // The old shape stays routed: no `name` means "name it after the paper", never a malformed
  // typed name. With a title now in the record it resolves to the same stem and changes nothing.
  const auto = await post('/rename', { documentId })
  assert.equal(auto.status, 200)
  assert.notEqual(auto.body.source, 'typed', 'the metadata path, not the typed one')
  assert.equal(auto.body.renamed, false, 'the file name is already the paper name')
  assert.deepEqual(logs.error, [], 'nothing here is a 5xx')
})

test('a typed name already used by another paper is refused with 409', async t => {
  const root = tempRoot(t, 'dsh-paper-rename-taken-')
  const { pdf, documentId, assetsDir } = await seedStoredDocument(root, { pdfName: 'paper.pdf', markdown: '# Paper\n' })
  await writeFile(join(assetsDir, 'Taken.pdf'), '%PDF someone else')
  const { post } = startHost(root)
  await post('/add', { path: pdf, sessionId: 'session-1' })
  const taken = await post('/rename', { documentId, name: 'Taken' })
  assert.equal(taken.status, 409, 'the disk name must match what was typed — no silent hash suffix')
  assert.match(taken.body.error, /占用/)
  assert.equal(await readFile(join(assetsDir, 'Taken.pdf'), 'utf8'), '%PDF someone else', "the other paper's bytes are untouched")
})
