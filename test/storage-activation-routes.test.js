import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { readActivation, startActivation } from '../lib/next-activation.js'
import { tempRoot } from './helpers.mjs'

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
  const root = tempRoot(t, 'dsh-activation-route-')
  const runtime = join(root, 'runtime'), target = join(root, 'new')
  await mkdir(runtime)
  await writeFile(join(runtime, 'state.json'), JSON.stringify({ version: 3, documents: {}, jobs: {}, selections: {}, settings: { translationPages: 501 } }))
  let edits = 0
  const api = host({ runtimeDir: runtime }, { async edit() { edits++ } })
  assert.equal((await api.get('/storage-activation')).body.state, 'legacy')
  const rejected = await api.post('/storage-activation/start', { targetRoot: target })
  assert.equal(rejected.status, 409)
  assert.equal(rejected.body.code, 'UNSUPPORTED_LEGACY_DATA')
  assert.ok(rejected.body.reasons.includes('state.settings'))
  assert.equal(edits, 0)
})

test('missing ConfigEditor is rejected before any irreversible activation attempt', async t => {
  const root = tempRoot(t, 'dsh-activation-route-')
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
  const root = tempRoot(t, 'dsh-activation-route-')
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

test('an active binding refuses legacy mode and a mismatched or non-full new mode', async t => {
  const root = tempRoot(t, 'dsh-activation-route-')
  const runtime = join(root, 'runtime')
  await mkdir(runtime)
  await writeFile(join(runtime, 'state.json'), JSON.stringify({ version: 3, documents: {} }))
  const activeTarget = join(root, 'active-target')
  await startActivation({ legacyRoot: runtime, targetRoot: activeTarget, freezeLegacy: () => () => {} })
  assert.equal(readActivation(runtime).state, 'active')
  const legacyAttempt = host({ runtimeDir: runtime })
  assert.equal(legacyAttempt.routes.has(API_BASE + '/state'), false)
  assert.equal(legacyAttempt.routes.has(API_BASE + '/storage-activation'), true)
  assert.equal(legacyAttempt.routes.has(API_BASE + '/storage-activation/start'), true)
  await assert.rejects(apply({ logger: { info() {}, warn() {}, error() {} }, inject() {} }, { runtimeDir: runtime, storageNextDir: activeTarget }), /storageNextFull=true/i)
  await assert.rejects(apply({ logger: { info() {}, warn() {}, error() {} }, inject() {} }, { runtimeDir: runtime, storageNextDir: join(root, 'wrong-target'), storageNextFull: true }), /绑定/)
  const routes = new Map()
  apply({ logger: { info() {}, warn() {}, error() {} }, get() {}, effect: setup => setup(), on() {}, inject(names, callback) {
    if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
    if (names.includes('tools')) callback({ tools: { register() {} } })
  } }, { runtimeDir: runtime, storageNextDir: activeTarget, storageNextFull: true, sdkParse: async () => { throw new Error('must not parse') } })
  const stateRoute = routes.get(API_BASE + '/storage-activation')
  assert.equal((await stateRoute.fetch(new Request('http://localhost' + API_BASE + '/storage-activation'))).status, 200)
})

test('retry after a committed binding changes only ConfigEditor and never runs the importer again', async t => {
  const root = tempRoot(t, 'dsh-activation-route-')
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

  let saved
  const retry = host({ runtimeDir: runtime }, { async edit(_entry, transform) { calls++; saved = transform({ keep: true }) } })
  const response = await retry.post('/storage-activation/start', { targetRoot: join(root, 'ignored-new-target') })
  assert.equal(response.status, 200)
  assert.equal(response.body.targetRoot, target)
  assert.deepEqual(saved, { keep: true, storageNextDir: target, storageNextFull: true })
  assert.equal(calls, 2)
  assert.equal(readActivation(runtime).targetRoot, target)
})
