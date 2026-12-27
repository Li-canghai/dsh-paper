import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { readActivation } from '../lib/next-activation.js'

// Activation owns persistent records. Keep each synthetic library in a separate workspace batch.
function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  mkdirSync(tmp, { recursive: true })
  assert(lstatSync(tmp).isDirectory() && realpathSync.native(tmp) === tmp)
  return mkdtempSync(join(tmp, 'activation-route-'))
}

function host(config, editor) {
  const routes = new Map()
  apply({ logger: { info() {}, warn() {}, error() {} }, get: name => name === 'configEditor' ? editor : undefined,
    fiber: { entry: { name: 'dsh-paper' } }, on() {}, inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    } }, config)
  const call = async (method, path, body) => {
    const response = await routes.get(API_BASE + path).fetch(new Request('http://localhost' + API_BASE + path, {
      method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body), routes }
}

test('activation HTTP reports state, blocks excluded settings and non-fresh target before ConfigEditor', async t => {
  const root = fresh()
  const runtime = join(root, 'runtime'), target = join(root, 'new')
  await mkdir(runtime)
  await writeFile(join(runtime, 'state.json'), JSON.stringify({ version: 3, documents: {}, jobs: {}, selections: {}, settings: { translationPages: 501 } }))
  let edits = 0
  const api = host({ runtimeDir: runtime }, { async edit() { edits++ } })
  assert.equal((await api.post('/storage-activation/start', { retryOnly: true, targetRoot: target })).status, 409)
  assert.equal(readActivation(runtime).state, 'legacy')
  assert.equal((await api.get('/storage-activation')).body.state, 'legacy')
  const rejected = await api.post('/storage-activation/start', { targetRoot: target })
  assert.equal(rejected.status, 409)
  assert.equal(rejected.body.code, 'UNSUPPORTED_LEGACY_DATA')
  assert.ok(rejected.body.reasons.includes('state.settings'))
  assert.equal(edits, 0)
})

test('missing ConfigEditor is rejected before any irreversible activation attempt', async t => {
  const root = fresh()
  const runtime = join(root, 'runtime')
  await mkdir(runtime)
  let api = host({ runtimeDir: runtime }, undefined)
  const response = await api.post('/storage-activation/start', { targetRoot: join(root, 'new') })
  assert.equal(response.status, 409)
  assert.equal(response.body.code, 'ACTIVATION_CONFIG_EDITOR_UNAVAILABLE')
  assert.equal(readActivation(runtime).state, 'legacy')
  assert.equal((await new PaperRepository(runtime).snapshot()).version, 3)
})

test('successful activation verifies the new library before requesting the one-way full-mode ConfigEditor change', async t => {
  const root = fresh()
  const runtime = join(root, 'runtime'), target = join(root, 'new')
  await mkdir(runtime)
  let edited
  const editor = { async edit(entry, transform) {
    assert.deepEqual(entry, { name: 'dsh-paper' })
    edited = transform({ unrelatedLegacyOption: true })
    return edited
  } }
  const api = host({ runtimeDir: runtime }, editor)
  const response = await api.post('/storage-activation/start', { targetRoot: target })
  assert.equal(response.status, 200, JSON.stringify(response.body))
  assert.equal(response.body.state, 'active')
  assert.equal(response.body.targetRoot, target)
  assert.deepEqual(edited, { unrelatedLegacyOption: true, storageNextDir: target, storageNextFull: true })
  assert.equal(readActivation(runtime).state, 'active')
  assert.equal((await api.get('/storage-activation')).body.state, 'active')
})

test('automatic activation in the default runtime requires an exact active binding for full mode', async t => {
  const root = fresh()
  const runtime = join(root, 'runtime')
  await mkdir(runtime)
  await writeFile(join(runtime, 'state.json'), JSON.stringify({ version: 3, documents: {} }))
  const activeTarget = join(runtime, 'storage-next')
  const config = { runtimeDir: runtime, storageNextDir: activeTarget, storageNextFull: true }
  await assert.rejects(apply({}, config), /分离|绑定/)
  let saved
  const api = host({ runtimeDir: runtime }, { async edit(_, change) { saved = change({ storageNextReader: false, keep: true }) } })
  const start = body => api.post('/storage-activation/start', body)
  assert.equal((await start({})).status, 400)
  assert.equal((await start({ autoTarget: true, targetRoot: activeTarget })).status, 400)
  assert.equal((await start({ targetRoot: activeTarget })).status, 409)
  const result = await start({ autoTarget: true })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  assert.equal(saved.storageNextDir, activeTarget)
  assert.equal(saved.storageNextFull, true)
  assert.notEqual(saved.storageNextReader, false)
  assert.equal(saved.keep, true)
  assert.equal(readActivation(runtime).state, 'active')
  const legacyAttempt = host({ runtimeDir: runtime })
  assert.equal(legacyAttempt.routes.has(API_BASE + '/state'), false)
  assert.equal(legacyAttempt.routes.has(API_BASE + '/storage-activation'), true)
  assert.equal(legacyAttempt.routes.has(API_BASE + '/storage-activation/start'), true)
  await assert.rejects(apply({ logger: { info() {}, warn() {}, error() {} }, inject() {} }, { runtimeDir: runtime, storageNextDir: activeTarget }), /storageNextFull=true/i)
  await assert.rejects(apply({ logger: { info() {}, warn() {}, error() {} }, inject() {} }, { runtimeDir: runtime, storageNextDir: join(root, 'wrong-target'), storageNextFull: true }), /绑定/)
  let edits = 0, dispose
  const editor = { async edit() { edits++ } }
  const routes = new Map()
  await apply({ logger: { info() {}, warn() {}, error() {} }, get: name => name === 'configEditor' ? editor : undefined,
    fiber: { entry: {} }, effect: setup => { dispose = setup() }, on() {}, inject(names, callback) {
    if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
    if (names.includes('tools')) callback({ tools: { register() {} } })
  } }, { runtimeDir: runtime, ...saved, sdkParse: async () => { throw new Error('must not parse') } })
  t.after(() => dispose())
  const path = API_BASE + '/storage-activation', base = 'http://localhost' + path
  const status = await routes.get(path).fetch(new Request(base))
  assert.equal(status.status, 200)
  assert.equal((await status.json()).configPending, false)
  const retry = routes.get(path + '/start')
  assert.deepEqual(retry.methods, ['POST'])
  const post = origin => retry.fetch(new Request(base + '/start', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ targetRoot: join(root, 'ignore') }) }))
  assert.equal((await post('https://elsewhere.test')).status, 403)
  assert.equal((await post('http://localhost')).status, 200)
  assert.equal(edits, 0, 'already running on the bound library: do not restart it')
  assert.equal((await legacyAttempt.get('/storage-activation')).body.configPending, true)
})

test('retry after a committed binding changes only ConfigEditor and never runs the importer again', async t => {
  const root = fresh()
  const runtime = join(root, 'runtime'), target = join(root, 'new')
  await mkdir(runtime)
  let calls = 0
  const first = host({ runtimeDir: runtime }, { async edit() { calls++; throw new Error('synthetic reconcile failure') } })
  const failedResponse = await first.post('/storage-activation/start', { targetRoot: target })
  assert.equal(failedResponse.status, 503)
  assert.equal(failedResponse.body.code, 'ACTIVATION_CONFIG_RECONCILE_FAILED')
  assert.equal(failedResponse.body.committed, true)
  assert.equal(readActivation(runtime).state, 'active')
  assert.equal(calls, 1)
  assert.equal((await first.get('/storage-activation')).body.configPending, true)
  const stale = await first.post('/storage-activation/start', { retryOnly: true })
  assert.equal(stale.status, 503)
  assert.equal(stale.body.committed, true)

  let saved
  const retry = host({ runtimeDir: runtime }, { async edit(_entry, transform) { calls++; saved = transform({ keep: true }) } })
  const response = await retry.post('/storage-activation/start', { targetRoot: join(root, 'ignored-new-target') })
  assert.equal(response.status, 200)
  assert.equal(response.body.targetRoot, target)
  assert.deepEqual(saved, { keep: true, storageNextDir: target, storageNextFull: true })
  assert.equal(calls, 3)
  assert.equal(readActivation(runtime).targetRoot, target)
})
