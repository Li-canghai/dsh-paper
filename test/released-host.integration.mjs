// Run against each pinned DSH matrix row. Profile files and the library are isolated.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { evaluatePluginCompatibility, initProfile, mountRootInclude, PROFILE_PATCH_FILENAME, readProfilePatches } from '@deepseek-ai/dsh-app-boot'
import * as connectionPlugin from '@deepseek-ai/dsh-client-connection'
import ConfigEditor from '@deepseek-ai/dsh-config-editor'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import * as paper from '../lib/index.js'
import { createJobFacade } from '../lib/job-facade.js'
import { openStore } from '../lib/next-store.js'
import { tempRoot } from './helpers.mjs'

const require = createRequire(import.meta.url)
const version = require('@deepseek-ai/dsh-tools/package.json').version
const start = (ctx, component) => (ctx.use ?? ctx.plugin).call(ctx, component)

test('released host uses the bounded prerelease-aware dsh manifest range', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const actual = process.env.HOST_VERSION ?? version
  assert.equal(version, actual)
  assert.equal(evaluatePluginCompatibility(manifest, {}, actual), undefined)
  for (const admitted of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.1-alpha.1', '0.4.1-alpha.2', '0.4.2-alpha.1', '0.9.0-rc.1']) {
    assert.equal(evaluatePluginCompatibility(manifest, {}, admitted), undefined, admitted)
  }
  for (const rejected of ['0.3.0-rc.5', '0.4.0-alpha.3', '0.9.0-rc.2', '0.9.0']) {
    assert.deepEqual(evaluatePluginCompatibility(manifest, {}, rejected)?.requirements, { 'engines.dsh': manifest.engines.dsh }, rejected)
  }
})

test('published ' + version + ': activate the new store through Loader, ConfigEditor and the mounted Fetch routes', async t => {
  const ctx = new Context()
  let store
  t.after(async () => { store?.close(); await ctx.fiber.dispose() })
  const home = tempRoot(t, 'paper-host-profile-')
  const dir = join(home, 'profile'), runtimeDir = join(home, 'paper-runtime')
  initProfile(dir, [])
  const profile = { name: 'test', startedBundles: [], runtimeVersion: version, dir, patchPath: join(dir, PROFILE_PATCH_FILENAME),
    installAnchor: join(home, 'package.json'), cwd: home, home, overlayPaths: [], telemetryDisabledEnv: undefined }
  const rows = [{ insert: [{ id: 'paper', name: 'cordis:paper', config: { runtimeDir } }] }]
  await writeFile(profile.installAnchor, '{"name":"paper-test-installation"}\n')
  await writeFile(profile.patchPath, JSON.stringify(rows) + '\n')
  const cordis = join(dir, 'cordis.yml')
  await writeFile(cordis, '[]\n')
  ctx.baseUrl = pathToFileURL(home).href + '/'
  ctx.provide('profileContext', profile)
  const missing = new Set(), statCalls = []
  const enteredStat = Promise.withResolvers(), releaseStat = Promise.withResolvers()
  ctx.provide('sessionPersistence', { async stat(id) {
    statCalls.push(id)
    if (id === 'changed-during-check') { enteredStat.resolve(); await releaseStat.promise }
    if (id === 'unreadable') throw new Error('persistence temporarily unavailable')
    return missing.has(id) ? undefined : { header: { id } }
  } })
  await start(ctx, Loader)
  ctx.get('loader').builtins.paper = paper
  await start(ctx, connectionPlugin)
  await start(ctx, ConfigEditor)
  await mountRootInclude(ctx, cordis, readProfilePatches('dsh', profile))
  await ctx.get('loader').await()
  const connection = ctx.get('connection')
  const fetch = connection.createSharedFetchHandler('/api').fetch
  const call = (route, body) => fetch(new Request('http://localhost' + paper.API_BASE + route, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), connection.browserPeer)
  const before = await call('/storage-activation')
  assert.equal(before.status, 200, JSON.stringify({ entries: [...ctx.get('loader').entries()].map(e => [e.id, e.fiber?.state, e.options.disabled]), logs: ctx.logger.buffer.map(e => e.args?.map(String)) }))
  assert.equal((await before.json()).state, 'legacy')
  const started = await call('/storage-activation/start', { autoTarget: true })
  const activation = await started.json()
  assert.equal(started.status, 200, JSON.stringify(activation))
  const target = join(runtimeDir, 'storage-next')
  assert.equal(activation.targetRoot, target)
  assert.equal(activation.state, 'active')
  const fresh = await call('/storage-activation')
  assert.equal(fresh.status, 200)
  assert.equal((await fresh.json()).configPending, false)
  assert.equal((await call('/library?limit=50')).status, 200)
  assert.match(await readFile(profile.patchPath, 'utf8'), /storageNextFull: true/)
  assert.equal(ctx.get('configEditor').entries().find(entry => entry.options.id === 'paper').options.config.storageNextDir, target)

  store = openStore(target, { requireCurrent: true })
  const ref = store.add({ pdf: Buffer.from('%PDF-1.6 synthetic'), pdfName: 'Paper.pdf', markdown: 'Study',
    content: [{ type: 'text', page_idx: 0, text: 'Study' }] })
  const attached = owner => store.session(owner).value.documentIds
  for (const owner of ['removed', 'removed-second', 'kept', 'unreadable', 'not-deleted', 'changed-during-check']) store.attach(owner, [ref.id])
  missing.add('removed'); missing.add('removed-second'); missing.add('changed-during-check')
  await ctx.parallel('workspace/session-stop', { sessionIds: ['removed'] })
  await ctx.parallel('api-session/removed', 'removed')
  assert.deepEqual(attached('removed'), [ref.id], 'stop and release must not prune')
  statCalls.length = 0
  const prepare = DatabaseSync.prototype.prepare
  const scans = [], linkReads = []
  let deleting = false
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (/SELECT (?:DISTINCT )?owner, (?:version|0 AS version) FROM/.test(sql)) scans.push(sql)
    if (deleting && /^SELECT\b[\s\S]*\bFROM session_links\b/.test(sql)) linkReads.push(sql)
    return prepare.call(this, sql)
  })
  const deleted = sessionIds => {
    deleting = true
    return ctx.parallel('workspace/session-deleted', { sessionIds }).finally(() => { deleting = false })
  }
  await deleted(['removed', 'removed-second', 'unreadable', 'not-deleted', 'unrelated'])
  assert.deepEqual(statCalls, ['removed', 'removed-second', 'unreadable', 'not-deleted'], 'check only owners with matching selections')
  for (const owner of ['removed', 'removed-second']) assert.deepEqual(attached(owner), [])
  for (const owner of ['kept', 'unreadable', 'not-deleted']) assert.deepEqual(attached(owner), [ref.id])
  assert.equal(store.read(ref.id).markdown, 'Study', 'keep shared paper assets')
  await deleted(['removed', ...Array.from({ length: 64 }, (_, i) => 'missing-' + i)])
  assert.deepEqual(statCalls, ['removed', 'removed-second', 'unreadable', 'not-deleted'], 'no repeated stat for consumed receipts')
  const pending = deleted(['changed-during-check'])
  await enteredStat.promise
  store.delivered('changed-during-check', [ref.id], [])
  releaseStat.resolve()
  await pending
  assert.deepEqual(store.session('changed-during-check').value.delivered, [ref.id], 'do not remove a newer selection')
  assert.deepEqual(scans, [], 'committed events must not issue a full session owner scan')
  assert.deepEqual(linkReads, [], 'receipt lookup must not materialize session links')
})

test('published ' + version + ': JobsLocal assigns distinct string receipts for a fixed pdf kind', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await start(ctx, LocalJobRegistry)
  const jobs = ctx.get('jobs')
  const spec = { label: 'Offline PDF job', run() { return {
    done: Promise.resolve({ status: 'completed', result: 'Offline parse complete' }), cancel() {},
  } } }
  const facade = createJobFacade({ jobs })
  assert.match(facade.start(spec).reason, /no job controller/)
  jobs.attachController('released-host fixture')
  const ids = [facade.start(spec).jobId, facade.start(spec).jobId]
  assert.notEqual(ids[0], ids[1])
  for (const id of ids) {
    assert.match(id, /^pdf-[a-f0-9]{16}$/)
    assert.equal((await jobs.wait(id, 1000)).status, 'completed')
  }
})
