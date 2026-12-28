import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { ACTIVATION_DIR, ActivationError, STATES, assertLegacyAllowed, readActivation, startActivation } from '../lib/next-activation.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { createNextBibliography } from '../lib/next-bibliography.js'
import { references } from '../scripts/next-references.mjs'
import { storePathsOf } from '../lib/store-paths.js'
import { PaperRepository } from '../lib/storage.js'

const digest = data => createHash('sha256').update(data).digest('hex')
function exitedPid() {
  for (let pid = 1000000; pid < 1100000; pid++) {
    try { process.kill(pid, 0) } catch (cause) { if (cause.code === 'ESRCH') return pid }
  }
  throw new Error('Could not find an unused synthetic PID')
}
function caseDirectory() {
  const base = join(import.meta.dirname, '..')
  const scratch = join(base, '.tmp', 'activation')
  for (const dir of [dirname(scratch), scratch]) {
    mkdirSync(dir, { recursive: true })
    assert.equal(realpathSync.native(dir), dir)
    assert.ok(lstatSync(dir).isDirectory() && lstatSync(dir).dev === lstatSync(base).dev)
  }
  const batch = mkdtempSync(join(scratch, 'case-'))
  const source = join(batch, 'old')
  mkdirSync(source)
  return { batch, source, target: join(batch, 'new') }
}
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data), { flag: 'wx' })
}
function paper(source, n) {
  const pdf = Buffer.from('%PDF-1.6\nactivation fixture ' + n)
  const id = digest(pdf), pdfName = 'fixture.' + n + '.pdf'
  const paths = storePathsOf(source, { id, pdfName })
  const files = { markdown: basename(paths.markdown), outline: basename(paths.outline) }
  const metadata = { title: 'Fixture ' + n, authors: ['Tester'], year: '2026', bibliography: { abstract: 'fixture' }, csl: { type: 'article-journal' }, pdfSize: pdf.length }
  put(paths.pdf, pdf)
  put(paths.markdown, '<!-- b:p1-p1 -->\nFixture searchable 原文.\n')
  put(paths.outline, '- Fixture chapter\n')
  put(paths.manifest, { schemaVersion: 2, documentId: id, pdfNameAtParse: pdfName, files, metadata })
  const record = { id, pdfName, pdfPath: paths.pdf, ...metadata,
    artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: files.markdown, outlinePath: files.outline, manifestPath: basename(paths.manifest) } }
  return { id, pdf, pdfName, paths, record, metadata }
}
function writeState(source, documents, extra = {}) {
  const path = join(source, 'state.json')
  const value = { version: 3, documents: Object.fromEntries(documents.map(p => [p.id, p.record])), ...extra }
  if (existsSync(path)) writeFileSync(path, JSON.stringify(value))
  else put(path, value)
  return path
}
function validFixture(options = {}) {
  const dirs = caseDirectory()
  const documents = Array.from({ length: options.count ?? 1 }, (_, index) => paper(dirs.source, index + 1))
  const doc = documents[0]
  if (options.unexcludedEmpty) {
    writeState(dirs.source, documents, { jobs: {}, selections: {}, settings: {}, purgeTombstones: {} })
  } else writeState(dirs.source, documents)
  if (options.annotations !== false) {
    put(doc.paths.reader, { schemaVersion: 1, marks: [{ id: 'm1', blockId: 'p1-p1', note: 'keep me' }] })
    put(doc.paths.discussion, { schemaVersion: 1, threads: [{ id: 't1', blockId: 'p1-p1', question: 'q', answer: 'a' }] })
    put(doc.paths.translation, { schemaVersion: 1, blocks: [{ id: 'p1-p1', zh: '译文', status: 'done', revision: 1 }] })
    put(dirs.source + '/library.json', { schemaVersion: 2, collections: [{ id: 'c1', name: 'Group', parentId: null, documentIds: [doc.id] }] })
  }
  return { ...dirs, doc, documents }
}

test('automatic activation cannot adopt an empty directory claimed during freeze', async () => {
  const { source } = validFixture()
  const target = join(source, 'storage-next')
  await assert.rejects(startActivation({ legacyRoot: source, autoTarget: true, freezeLegacy() {
    mkdirSync(target)
    return () => {}
  } }), { code: 'ACTIVATION_IMPORT_FAILED' })
  assert.deepEqual(readdirSync(target), [])
  assert.equal(readActivation(source).legacyAllowed, true)
})

test('automatic activation reserves fresh runtime children, keeps old files and never adopts occupied targets', async () => {
  const { source, doc } = validFixture()
  const keep = join(source, 'storage-next', 'existing')
  put(keep, 'untouched')
  const originals = [keep, join(source, 'state.json'), doc.paths.pdf, doc.paths.markdown, doc.paths.reader, doc.paths.translation, doc.paths.discussion]
  const before = originals.map(path => digest(readFileSync(path)))
  const options = { legacyRoot: source, autoTarget: true, freezeLegacy: () => () => {} }
  await assert.rejects(startActivation({ ...options, targetRoot: join(source, 'library') }), { code: 'ACTIVATION_INPUT_INVALID' })
  await assert.rejects(startActivation({ ...options, freezeLegacy() { throw new Error('busy') } }), /busy/)
  const failed = readActivation(source)
  assert.equal(failed.targetRoot, join(source, 'storage-next-2'))
  assert.equal(failed.legacyAllowed, true)
  const active = await startActivation(options)
  assert.equal(active.targetRoot, join(source, 'storage-next-3'))
  assert.deepEqual(originals.map(path => digest(readFileSync(path))), before)
  const store = openStore(active.targetRoot, { requireCurrent: true })
  try {
    assert.equal(store.search({ query: 'searchable' }).matched, 1)
    const paper = store.read(doc.id)
    assert.equal(paper.marks[0].note, 'keep me')
    assert.equal(paper.threads[0].answer, 'a')
    assert.equal(paper.translation.blocks[0].zh, '译文')
    assert.equal(paper.markdown, readFileSync(doc.paths.markdown, 'utf8'))
    assert.deepEqual(readFileSync(store.get(doc.id).pdfPath), doc.pdf)
    assert.equal(store.list({ collection: 'c1' }).total, 1)
  } finally { store.close() }
})

test('activation migrates task, job, usage and deletion history without replaying requests', async () => {
  const { source, target, doc, documents } = validFixture()
  const job = { id: 'j1', sessionId: 's', status: 'queued', documentId: doc.id, kind: 'translate' }
  writeState(source, documents, { jobs: { j1: job } })
  put(join(source,'usage.json'), { version: 1, records: { j1: { documentId: doc.id, usage: { inputTokens: 8, outputTokens: 7 } } } })
  put(join(source,'tasks.json'), { schemaVersion: 1, tasks: [{ id: 't1', sessionId: 's', items: [{ documentId: doc.id, jobId: 'j1' }] }] })
  put(join(source,'trash-log.json'), { schemaVersion: 1, entries: [{ documentId: doc.id, files: 2 }] })
  put(join(source,'parse-export.json'), { schemaVersion: 1, items: [{ id: 'e1', status: 'ready', pdfName: 'sample.pdf' }] })
  await startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} })
  const restored = restoreStore(target, join(dirname(target), 'restored'))
  try {
    assert.equal(restored.history('job','s','j1')[0].status, 'interrupted')
    assert.equal(restored.history('task','other','t1').length, 0)
    assert.equal(restored.history('task','s','t1')[0].items[0].jobId, 'j1')
    assert.equal(restored.history('trash','s')[0].files, 2)
    assert.equal(restored.history('export','s')[0].status, 'ready')
    assert.equal(restored.translations.usage(doc.id).summary.totalTokens, 15)
    assert.equal(restored.translations.usage('').summary.calls, 1)
    assert.equal(restored.translations.panel('s').jobs.length, 0)
  } finally { restored.close() }
})

test('activation migrates CSL, exact downloads and known caches without copying cache bytes; replay retains replacements', async () => {
  const { batch, source, target, doc, documents } = validFixture()
  const id = 'https://example.org/style/one', style = 'custom-' + digest(id).slice(0, 24)
  const xml = '<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0" class="in-text"><info><title>Custom</title><id>' + id +
    '</id></info><citation><layout><text variable="title"/></layout></citation><bibliography><layout><text variable="title" prefix="CUSTOM: "/></layout></bibliography></style>'
  put(join(source, 'csl', 'styles', style + '.csl'), xml)
  writeState(source, documents, { settings: { citationStyle: style, citationLocale: 'en-US', parseOcr: true } })
  const name = doc.id + '.notes.md', bytes = Buffer.from('old notes\r\n')
  put(join(source, 'exports', name), bytes)
  put(join(source, 'exports', doc.id + '.html'), '<p>Legacy</p>'.repeat(12000))
  for (let n = 0; n < 129; n++) put(join(source, 'exports', digest(String(n)) + '.bib'), bytes)
  for (const path of ['index/catalog.sqlite', 'index/search.sqlite-wal', 'cache/dsh-paper-dialog-0123456789ab.dll',
    'page-images/pages/' + doc.id + '/1@1200-p-cotton-dark-crop.webp', 'page-images/pages/' + doc.id + '/text/1.text.json']) {
    put(join(source, path), 'unused cache')
  }
  const result = await startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} })
  assert.equal(result.manifest.styles, 1)
  assert.equal(result.manifest.exports, 131)
  for (const dir of ['page-images','cache','index','csl','exports']) assert.equal(existsSync(join(target, dir)), false)
  const store = openStore(target)
  const api = s => createNextBibliography(s, { merge: blocks => blocks })
  try {
    assert.equal(store.preference('settings').value.parseOcr, true)
    assert.deepEqual(store.artifacts.get(name), bytes)
    store.snapshot()
    const version = store.artifacts.put(name, Buffer.from('new notes'))
    assert.equal(store.artifacts.put(name, Buffer.from('new notes')), version)
    assert.throws(() => store.artifacts.put(name, bytes, 0), /version conflict/)
    assert.throws(() => store.artifacts.get('../' + name), /Invalid/)
    await api(store).run({ action: 'style-install', data: xml.replace('CUSTOM:', 'UPDATED:') })
  } finally { store.close() }
  const report = references(target)
  assert.equal(report.groups.unresolved.files, 0)
  assert.equal(report.groups.historyOnly.files, 1)
  const copy = restoreStore(target, join(batch, 'recovered'))
  try {
    const bib = api(copy)
    assert.equal((await bib.run({ action: 'styles' })).styleCatalog.selected, style)
    assert.match((await bib.run({ action: 'citation', documentId: doc.id, format: 'csl' })).citation, /UPDATED:/)
    const read = async query => (await bib.download(new Request('http://localhost/export?' + query))).text()
    assert.equal(await read('file=' + digest('128') + '.bib'), bytes.toString())
    assert.equal(await read('documentId=' + doc.id + '&action=notes'), 'new notes')
    assert.equal(await read('documentId=' + doc.id + '&action=html'), '<p>Legacy</p>'.repeat(12000))
    assert.equal(copy.preference('citation').value.citationLocale, 'en-US')
  } finally { copy.close() }
  assert.deepEqual(readFileSync(join(source, 'exports', name)), bytes)
})

test('activation rejects unknown files, missing style dependencies and mismatched CSL identity', async () => {
  for (const kind of ['export', 'identity', 'missing', 'parent']) {
    const { source, target, documents } = validFixture()
    const id = 'https://example.org/missing', style = 'custom-' + digest(id).slice(0, 24)
    if (kind === 'export') put(join(source, 'exports', 'personal.txt'), 'unknown')
    else if (kind === 'missing') writeState(source, documents, { settings: { citationStyle: style } })
    else put(join(source, 'csl', 'styles', style + '.csl'), '<style xmlns="http://purl.org/net/xbiblio/csl"><info><title>T</title><id>' +
      (kind === 'identity' ? 'different' : id) + '</id><link rel="independent-parent" href="unavailable"/></info></style>')
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} }), /unknown export|missing selected|mismatched CSL|父样式/)
    assert.equal(existsSync(join(target, 'storage-format')), false)
    assert.equal(readActivation(source).legacyAllowed, true)
  }
})

test('default legacy state needs no record and invalid arguments are rejected before writes', async () => {
  const { batch, source, target } = validFixture()
  assert.deepEqual(STATES, ['legacy', 'importing', 'active'])
  assert.equal(readActivation(join(batch, 'never-created')).state, 'legacy')
  const view = readActivation(source)
  assert.deepEqual({ state: view.state, active: view.active, legacyAllowed: view.legacyAllowed }, { state: 'legacy', active: false, legacyAllowed: true })
  assert.equal(assertLegacyAllowed(source).state, 'legacy')
  assert.throws(() => readActivation('relative/legacy'), error => error instanceof ActivationError && error.code === 'ACTIVATION_INPUT_INVALID')
  let calls = 0
  const freezeLegacy = () => { calls++; return () => {} }
  for (const bad of [
    { legacyRoot: source, targetRoot: target },
    { legacyRoot: 'relative', targetRoot: target, freezeLegacy },
    { legacyRoot: source, targetRoot: 'relative', freezeLegacy },
    { legacyRoot: source, targetRoot: source, freezeLegacy },
    { legacyRoot: source, targetRoot: join(source, 'nested-new'), freezeLegacy },
    { legacyRoot: source, targetRoot: batch, freezeLegacy },
  ]) await assert.rejects(startActivation(bad), error => error.code === 'ACTIVATION_INPUT_INVALID' || error.code === 'ACTIVATION_TARGET_NOT_INDEPENDENT')
  assert.equal(calls, 0)
  assert.equal(readActivation(source).state, 'legacy')
  assert.equal(existsSync(join(source, ACTIVATION_DIR)), false)
  const occupied = join(batch, 'occupied')
  put(join(occupied, 'existing'), 'not empty')
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: occupied, freezeLegacy }), error => error.code === 'ACTIVATION_TARGET_NOT_FRESH')
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: join(occupied, 'existing'), freezeLegacy }), error => error.code === 'ACTIVATION_INPUT_INVALID')
  assert.equal(calls, 0)
})

test('insufficient target space fails before publishing any PDF or marker', async t => {
  const { source, target, doc } = validFixture()
  const original = readFileSync(doc.paths.pdf)
  const stat = t.mock.method(fs, 'statfsSync', () => ({ bsize: 4096n, bavail: 1n }))
  syncBuiltinESMExports()
  try {
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} }),
      e => e.code === 'ACTIVATION_IMPORT_FAILED' && /空间不足.*MiB/.test(e.message))
  } finally { stat.mock.restore(); syncBuiltinESMExports() }
  assert.equal(existsSync(join(target, 'storage-format')), false)
  assert.equal(existsSync(join(target, 'blobs')), false)
  assert.equal(existsSync(join(source, ACTIVATION_DIR, 'active.json')), false)
  assert.deepEqual(readFileSync(doc.paths.pdf), original)
})

test('successful activation imports, verifies and indexes, then atomically binds old runtime without touching legacy data', async () => {
  const { source, target, batch, doc } = validFixture()
  const before = new Map([doc.paths.pdf, doc.paths.manifest, join(source, 'state.json'), doc.paths.reader].map(path => [path, digest(readFileSync(path))]))
  const events = []
  const active = await startActivation({
    legacyRoot: source, targetRoot: target,
    async freezeLegacy(input) {
      events.push('freeze')
      assert.equal(input.sourceRoot, source)
      assert.equal(input.targetRoot, target)
      return () => {
        events.push('release')
        assert.equal(readActivation(source).state, 'active')
      }
    },
  })
  assert.deepEqual(events, ['freeze', 'release'])
  assert.equal(active.state, 'active')
  assert.equal(active.active, true)
  assert.equal(active.legacyAllowed, false)
  assert.equal(active.sourceRoot, source)
  assert.equal(active.targetRoot, target)
  assert.equal(active.attempt.number, 1)
  assert.match(active.attempt.id, /^[0-9a-f-]{36}$/)
  assert.match(active.committedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(active.identity.source.path, source)
  assert.equal(active.identity.target.path, target)
  for (const side of [active.identity.source, active.identity.target]) {
    assert.match(side.dev, /^[0-9]+$/)
    assert.match(side.ino, /^[0-9]+$/)
  }
  assert.deepEqual(active.manifest, { documents: 1, bibliographyOnly: 0, marks: 1, threads: 1, translations: 1, images: 0, emptyMetadata: 0, collections: 1, library: true })
  assert.equal(active.verification.documents, 1)
  assert.equal(active.verification.catalogDocuments, 1)
  assert.equal(active.verification.indexUpdated, 0)
  assert.deepEqual(readActivation(source), active)
  assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_RETIRED' && error.state === 'active')
  const activePath = join(source, ACTIVATION_DIR, 'active.json')
  const bytes = readFileSync(activePath)
  const stat = lstatSync(activePath, { bigint: true })
  assert.equal(stat.nlink, 1n, 'the temporary hard link is removed after publishing')
  assert.equal(bytes.toString('utf8'), JSON.stringify({ schemaVersion: 1, kind: 'activation', state: 'active', attempt: 1, attemptId: active.attempt.id,
    committedAt: active.committedAt, source: active.identity.source, target: active.identity.target, manifest: active.manifest,
    verification: active.verification, writeFreeze: 'caller-supplied' }) + '\n')
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: join(batch, 'other'), freezeLegacy() { throw new Error('must not freeze again') } }), error => error.code === 'ACTIVATION_ALREADY_ACTIVE')
  assert.deepEqual(readFileSync(activePath), bytes)
  assert.equal(lstatSync(activePath, { bigint: true }).ino, stat.ino)
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR)).sort(), ['active.json', 'attempts', 'failures'])
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'attempts')), ['000001.json'])
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'failures')), [])
  for (const [path, hash] of before) assert.equal(digest(readFileSync(path)), hash, 'legacy bytes changed: ' + basename(path))
  const store = openStore(target)
  try {
    assert.equal(store.verify().documents, 1)
    assert.equal(store.search({ query: 'searchable' }).matched, 1)
    assert.equal(store.read(doc.id).marks[0].note, 'keep me')
    assert.equal(store.get(doc.id).title, 'Fixture 1')
  } finally { store.close() }
})

test('concurrent starts share one flight and one freeze lease', async () => {
  const { source, target } = validFixture()
  let enteredResolve, releaseResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  const hold = new Promise(resolve => { releaseResolve = resolve })
  let freezes = 0, releases = 0
  const freezeLegacy = async () => {
    freezes++
    // This runs before startActivation has returned its Promise to the caller,
    // so the durable owner lease, not only the in-process map, must be visible.
    const insideFreeze = readActivation(source)
    assert.equal(insideFreeze.state, 'importing')
    assert.equal(insideFreeze.status, 'running')
    assert.equal(insideFreeze.legacyAllowed, false)
    assert.deepEqual(insideFreeze.retry, { allowed: false, requiresNewTarget: true })
    assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_ACTIVATION_IN_PROGRESS')
    enteredResolve()
    await hold
    return () => { releases++ }
  }
  const first = startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy })
  await entered
  const second = startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy })
  assert.equal(first, second)
  assert.equal(freezes, 1)
  const running = readActivation(source)
  assert.equal(running.state, 'importing', 'the attempt is durable before freeze callback runs')
  assert.equal(running.status, 'running')
  assert.equal(running.legacyAllowed, false)
  assert.deepEqual(running.retry, { allowed: false, requiresNewTarget: true })
  const durableAttempt = JSON.parse(readFileSync(join(source, ACTIVATION_DIR, 'attempts', '000001.json'), 'utf8'))
  assert.equal(durableAttempt.ownerPid, process.pid)
  assert.equal(durableAttempt.attempt, 1)
  assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_ACTIVATION_IN_PROGRESS')
  releaseResolve()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b)
  assert.equal(freezes, 1)
  assert.equal(releases, 1)
  assert.equal(readActivation(source).state, 'active')
  assert.equal(a.attempt.number, 1)
})

test('a competing module flight is rejected by the live owner lease before it can call its freeze callback', async () => {
  const { source, target } = validFixture()
  const competitor = await import(pathToFileURL(join(import.meta.dirname, '../lib/next-activation.js')).href + '?cross-flight=1')
  assert.notEqual(competitor.startActivation, startActivation, 'two independent module instances stand in for two callers')
  let enteredResolve, releaseResolve
  const entered = new Promise(resolve => { enteredResolve = resolve })
  const hold = new Promise(resolve => { releaseResolve = resolve })
  let locked = false, releases = 0, calls = 0
  const freezeLegacy = async () => {
    calls++
    if (locked) { const error = new Error('legacy writers already frozen'); error.code = 'ELOCKED'; throw error }
    locked = true
    enteredResolve()
    await hold
    return () => { locked = false; releases++ }
  }
  const first = startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy })
  await entered
  await assert.rejects(competitor.startActivation({ legacyRoot: source, targetRoot: join(dirname(target), 'competitor-target'), freezeLegacy }), error => {
    assert.equal(error.code, 'ACTIVATION_ATTEMPT_RUNNING')
    assert.equal(error.state, 'importing')
    return true
  })
  assert.equal(locked, true, 'the losing caller must not release the winner lock')
  assert.equal(releases, 0)
  assert.equal(readActivation(source).status, 'running')
  assert.equal(existsSync(join(dirname(target), 'competitor-target')), false, 'rejected lock creates no target')
  releaseResolve()
  const active = await first
  assert.equal(active.state, 'active')
  assert.equal(calls, 1, 'the rejected contender cannot acquire or invoke the freeze callback')
  assert.equal(releases, 1)
  assert.equal(locked, false)
})

test('the durable live-owner lease alone stops a competing module flight even with a non-exclusive freeze stub', async () => {
  const { source, target, batch } = validFixture({ count: 3 })
  const competitor = await import(pathToFileURL(join(import.meta.dirname, '../lib/next-activation.js')).href + '?cross-flight=2')
  let releases = 0
  // Deliberately not an exclusive lock: ownership must already be exclusive from
  // the durable attempt, before caller-supplied freeze code can make a difference.
  const freezeLegacy = () => () => { releases++ }
  const otherTarget = join(batch, 'other-target')
  const results = await Promise.allSettled([
    startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy }),
    competitor.startActivation({ legacyRoot: source, targetRoot: otherTarget, freezeLegacy }),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  const fulfilled = results.find(result => result.status === 'fulfilled').value
  const rejected = results.find(result => result.status === 'rejected').reason
  assert.equal(rejected.code, 'ACTIVATION_ATTEMPT_RUNNING')
  const active = readActivation(source)
  assert.equal(active.state, 'active')
  assert.equal(active.attempt.number, fulfilled.attempt.number)
  assert.equal(active.attempt.number, 1)
  assert.equal(active.targetRoot, target)
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'attempts')), ['000001.json'])
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'failures')), [])
  assert.equal(releases, 1, 'only the winning caller acquired a lease to release')
  assert.equal(existsSync(otherTarget), false, 'the losing caller never starts an import against another target')
  const store = openStore(target)
  try { assert.equal(store.verify().documents, 3); assert.equal(store.search({ query: 'searchable' }).matched, 3) } finally { store.close() }
  const committed = openStore(active.targetRoot)
  try { assert.equal(committed.search({ query: 'searchable' }).matched, 3) } finally { committed.close() }
})

test('an interrupted attempt leaves the old library startable and retries only against a brand-new target', async () => {
  const { source, target, batch, doc } = validFixture()
  const original = readFileSync(doc.paths.manifest)
  writeFileSync(doc.paths.manifest, '{broken synthetic manifest')
  let releases = 0
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => { releases++ } }), error => error.code === 'ACTIVATION_IMPORT_FAILED')
  writeFileSync(doc.paths.manifest, original)
  const failurePath = join(source, ACTIVATION_DIR, 'failures', '000001.json')
  unlinkSync(failurePath)
  // Simulate the owner process exiting without a terminal failure record. The
  // PID is genuinely unused on this host, as process exit would leave it.
  const attemptPath = join(source, ACTIVATION_DIR, 'attempts', '000001.json')
  const interruptedRecord = JSON.parse(readFileSync(attemptPath, 'utf8'))
  assert.equal(interruptedRecord.ownerPid, process.pid)
  interruptedRecord.ownerPid = exitedPid()
  writeFileSync(attemptPath, JSON.stringify(interruptedRecord) + '\n')
  const unfinished = readActivation(source)
  assert.equal(unfinished.state, 'importing')
  assert.equal(unfinished.status, 'unfinished')
  assert.equal(unfinished.active, false)
  assert.equal(unfinished.legacyAllowed, true)
  assert.deepEqual(unfinished.retry, { allowed: true, requiresNewTarget: true })
  const allowed = assertLegacyAllowed(source)
  assert.equal(allowed.status, 'unfinished')
  assert.equal(allowed.legacyAllowed, true)
  const legacy = new PaperRepository(source)
  assert.equal((await legacy.snapshot()).documents[doc.id].title, 'Fixture 1', 'legacy repository can still read the unchanged old library')
  let frozen = 0
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => { frozen++; return () => {} } }), error => error.code === 'ACTIVATION_TARGET_REUSED' && error.state === 'importing')
  assert.equal(frozen, 0, 'the interrupted target is burned before another freeze')
  const retried = await startActivation({ legacyRoot: source, targetRoot: join(batch, 'after-crash-new'), freezeLegacy: () => { frozen++; return () => { releases++ } } })
  assert.equal(retried.state, 'active')
  assert.equal(retried.attempt.number, 2)
  assert.equal(frozen, 1)
  assert.equal(releases, 2)
  assert.equal(existsSync(failurePath), false, 'a crash-interrupted attempt is retried, not rewritten as a recorded failure')
  assert.equal(readActivation(source).state, 'active')
})

test('a live attempt owned by another OS process rejects legacy until that PID exits; only then can a fresh target recover', async () => {
  const { source, batch, doc } = validFixture()
  const staleTarget = join(batch, 'owned-by-other')
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: staleTarget, freezeLegacy() {} }), error => error.code === 'ACTIVATION_FREEZE_FAILED')
  // Turn the durable fixture into a live attempt owned by this test runner's
  // actual parent OS process. That process is alive throughout the assertions.
  const liveOtherPid = process.ppid
  assert.notEqual(liveOtherPid, process.pid)
  process.kill(liveOtherPid, 0)
  const attemptPath = join(source, ACTIVATION_DIR, 'attempts', '000001.json')
  const attemptRecord = JSON.parse(readFileSync(attemptPath, 'utf8'))
  attemptRecord.ownerPid = liveOtherPid
  writeFileSync(attemptPath, JSON.stringify(attemptRecord) + '\n')
  unlinkSync(join(source, ACTIVATION_DIR, 'failures', '000001.json'))
  const live = readActivation(source)
  assert.equal(live.state, 'importing')
  assert.equal(live.status, 'running')
  assert.equal(live.active, false)
  assert.equal(live.legacyAllowed, false)
  assert.deepEqual(live.retry, { allowed: false, requiresNewTarget: true })
  assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_ACTIVATION_IN_PROGRESS' && error.state === 'importing')
  let freezeCalls = 0
  const rivalTarget = join(batch, 'live-rival-new')
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: rivalTarget, freezeLegacy: () => { freezeCalls++; return () => {} } }), error => error.code === 'ACTIVATION_ATTEMPT_RUNNING' && error.state === 'importing')
  assert.equal(freezeCalls, 0, 'another live owner blocks a competing flight before freeze')
  assert.equal(existsSync(rivalTarget), false)
  assert.equal(existsSync(staleTarget), false)
  // A real process exit makes the same durable attempt report a genuinely unused
  // PID (ESRCH). The old library becomes available without rewriting any data.
  attemptRecord.ownerPid = exitedPid()
  writeFileSync(attemptPath, JSON.stringify(attemptRecord) + '\n')
  const interrupted = readActivation(source)
  assert.equal(interrupted.state, 'importing')
  assert.equal(interrupted.status, 'unfinished')
  assert.equal(interrupted.active, false)
  assert.equal(interrupted.legacyAllowed, true)
  assert.deepEqual(interrupted.retry, { allowed: true, requiresNewTarget: true })
  assert.equal(interrupted.attempt.number, 1)
  const oldView = assertLegacyAllowed(source)
  assert.equal(oldView.status, 'unfinished')
  assert.equal(oldView.legacyAllowed, true)
  const legacy = new PaperRepository(source)
  assert.equal((await legacy.snapshot()).documents[doc.id].title, 'Fixture 1', 'the old library is readable after the owner PID exits')
  let retryFreezes = 0
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: staleTarget, freezeLegacy: () => { retryFreezes++; return () => {} } }), error => error.code === 'ACTIVATION_TARGET_REUSED')
  assert.equal(retryFreezes, 0, 'the dead owner target is still permanently burned')
  const freshTarget = join(batch, 'recovered-after-owner-exit')
  let releases = 0
  const active = await startActivation({ legacyRoot: source, targetRoot: freshTarget, freezeLegacy: () => { retryFreezes++; return () => { releases++ } } })
  assert.equal(active.state, 'active')
  assert.equal(active.attempt.number, 2)
  assert.equal(active.targetRoot, freshTarget)
  assert.equal(retryFreezes, 1)
  assert.equal(releases, 1)
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'attempts')), ['000001.json', '000002.json'])
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'failures')), [])
  assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_RETIRED')
  const recovered = openStore(freshTarget)
  try { assert.equal(recovered.verify().documents, 1) } finally { recovered.close() }
})

test('active becomes visible atomically only after the complete multi-batch import and verification', async () => {
  const { source, target, batch } = validFixture({ count: 34 })
  let releaseCalls = 0
  const starting = startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => { releaseCalls++ } })
  let settled = false
  starting.then(() => { settled = true }, () => { settled = true })
  let observations = 0, sawImporting = false
  while (!settled) {
    const view = readActivation(source)
    observations++
    if (view.state === 'active') assert.fail('active became visible before the promise completed')
    if (view.state === 'importing') {
      sawImporting = true
      assert.equal(view.active, false)
      assert.equal(view.status, 'running')
      assert.equal(view.legacyAllowed, false)
      assert.equal(view.retry.allowed, false)
      assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_ACTIVATION_IN_PROGRESS' && error.state === 'importing')
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  const active = await starting
  assert.equal(active.state, 'active')
  assert.equal(active.manifest.documents, 34)
  assert.equal(active.verification.documents, 34)
  assert.equal(active.verification.catalogDocuments, 34)
  assert.ok(observations > 0)
  assert.equal(sawImporting, true, 'polling must observe the non-active importing state during the multi-batch import')
  assert.equal(releaseCalls, 1)
  const sentinel = join(source, ACTIVATION_DIR)
  assert.deepEqual(readdirSync(sentinel).sort(), ['active.json', 'attempts', 'failures'])
  assert.deepEqual(readdirSync(join(sentinel, 'attempts')), ['000001.json'])
  assert.deepEqual(readdirSync(join(sentinel, 'failures')), [])
  assert.deepEqual(readdirSync(batch).sort(), ['new', 'old'])
})

test('empty excluded-state placeholders and an existing empty target are supported', async () => {
  const { source, target } = validFixture({ unexcludedEmpty: true, annotations: false })
  mkdirSync(target)
  let release = 0
  const active = await startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => { release++ } })
  assert.equal(active.state, 'active')
  assert.equal(release, 1)
  assert.deepEqual(active.manifest, { documents: 1, bibliographyOnly: 0, marks: 0, threads: 0, translations: 0, images: 0, emptyMetadata: 0, collections: 0, library: false })
})

test('activation preserves validated preferences and session projections without copying runtime credentials', async () => {
  const { source, target, documents, doc } = validFixture({ count: 2 })
  const session = { documentIds: [documents[1].id, doc.id], desired: [doc.id], delivered: [documents[1].id], deliveredUnavailable: [] }
  const settings = { translationPages: 42, parseOcr: true, parseLanguage: 'en', translationLanguage: 'en' }
  writeState(source, documents, { settings, selections: { first: session, second: { desired: [documents[1].id] } } })
  const glossary = { version: 1, entries: [{ source: 'RNA', target: '核糖核酸', createdAt: '2026-01-01' }] }
  put(join(source, 'glossary.json'), glossary)
  put(join(source, 'mineru.json'), '')
  const active = await startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} })
  assert.equal(active.state, 'active')
  assert.equal(existsSync(join(target, 'mineru.json')), false)
  assert.equal(existsSync(join(source, 'mineru.json')), true)
  const imported = openStore(target)
  try {
    assert.deepEqual(imported.preference('glossary').value, glossary)
    for (const [key, value] of Object.entries(settings)) assert.equal(imported.preference('settings').value[key], value)
    assert.deepEqual(imported.session('first').value, session)
    assert.deepEqual(imported.selected('second'), [documents[1].id])
    assert.deepEqual(imported.session('second').value.documentIds, [documents[1].id])
  } finally { imported.close() }
})

test('unsafe credential location, missing session references and lossy glossary never publish a binding', async () => {
  for (const change of [
    ({ source }) => mkdirSync(join(source, 'mineru.json')),
    ({ source, documents }) => writeState(source, documents, { selections: { test: { desired: ['f'.repeat(64)] } } }),
    ({ source }) => put(join(source, 'glossary.json'), { version: 1, entries: ['A','a'].map(source => ({ source, target: '甲', createdAt: '' })) }),
  ]) {
    const f = validFixture()
    change(f)
    await assert.rejects(startActivation({ legacyRoot: f.source, targetRoot: f.target, freezeLegacy: () => () => {} }))
    assert.equal(readActivation(f.source).active, false)
    assert.ok(!existsSync(join(f.target, 'storage-format')))
  }
})

test('a complete legacy default settings snapshot is accepted while invalid settings remain blocked', async () => {
  const { source, target, doc } = validFixture()
  const statePath = join(source, 'state.json')
  const snapshot = JSON.parse(readFileSync(statePath, 'utf8'))
  snapshot.settings = {
    texSourceEnabled: false, parseTimeoutMs: 900000, parseLanguage: 'ch', parseLanguageChosen: false,
    parseOcr: false, outlineBudgetBytes: 32768, contextBudgetBytes: 98304, translationAuto: true,
    readerMultipleTabs: true, translationScope: 'pages', translationPages: 20, translationModel: null,
    translateConcurrency: 4, translationProtocol: 'json', translationLanguage: 'zh',
  }
  writeFileSync(statePath, JSON.stringify(snapshot))
  const active = await startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} })
  assert.equal(active.state, 'active')
  assert.equal(active.manifest.documents, 1)
  const imported = openStore(target)
  try { assert.equal(doc.id, imported.all()[0].id) } finally { imported.close() }

  const blocked = validFixture()
  const state = JSON.parse(readFileSync(join(blocked.source, 'state.json'), 'utf8'))
  state.settings = { ...snapshot.settings, translationPages: 501 }
  writeFileSync(join(blocked.source, 'state.json'), JSON.stringify(state))
  await assert.rejects(startActivation({ legacyRoot: blocked.source, targetRoot: blocked.target, freezeLegacy: () => () => {} }),
    error => error.code === 'UNSUPPORTED_LEGACY_DATA' && error.reasons.includes('state.settings'))
})

test('preflight rejects every known excluded persistent artifact without parsing or altering it', async () => {
  const cases = [
    ['state jobs', ({ source }) => { const s = JSON.parse(readFileSync(join(source, 'state.json'))); s.jobs = { j1: { id: 'j1' } }; writeFileSync(join(source, 'state.json'), JSON.stringify(s)) }, 'state.jobs'],
    ['state selections', ({ source }) => { const s = JSON.parse(readFileSync(join(source, 'state.json'))); s.selections = { session: { documentIds: ['x'] } }; writeFileSync(join(source, 'state.json'), JSON.stringify(s)) }, 'state.selections'],
    ['state settings', ({ source }) => { const s = JSON.parse(readFileSync(join(source, 'state.json'))); s.settings = { translationLanguage: 'unsupported' }; writeFileSync(join(source, 'state.json'), JSON.stringify(s)) }, 'state.settings'],
    ['state unknown field', ({ source }) => { const s = JSON.parse(readFileSync(join(source, 'state.json'))); s.custom = [1]; writeFileSync(join(source, 'state.json'), JSON.stringify(s)) }, 'state:custom'],
    ['pending purge tombstone', ({ source }) => { const s = JSON.parse(readFileSync(join(source, 'state.json'))); s.purgeTombstones = { x: {} }; writeFileSync(join(source, 'state.json'), JSON.stringify(s)) }, 'state.purgeTombstones'],
  ]
  const files = ['tasks.json', 'parse-export.json', 'glossary.json', 'usage.json', 'trash-log.json']
  for (const name of files) {
    const marker = 'fixture-only-not-for-reading-' + digest(name).slice(0, 8)
    cases.push([name, ({ source }) => put(join(source, name), marker), ({ 'tasks.json': 'tasks:tasks.json', 'parse-export.json': 'parse-export:parse-export.json', 'glossary.json': 'glossary:glossary.json', 'usage.json': 'usage:usage.json', 'trash-log.json': 'trash-log:trash-log.json' })[name], marker])
  }
  for (const [name, category] of Object.entries({ cache: 'caches', documents: 'parse scratch', outlines: 'parse scratch', 'page-images': 'caches', 'pdf-analysis-downloads': 'downloads', index: 'caches' })) {
    cases.push(['nonempty ' + name + '/', ({ source }) => put(join(source, name, 'leftover'), 'synthetic leftover'), category + ':' + name])
  }
  for (const [label, mutate, reason, marker] of cases) {
    const { source, target, doc } = validFixture()
    mutate({ source, target, doc })
    const evidencePath = marker === undefined ? null : join(source, label)
    const original = evidencePath && readFileSync(evidencePath)
    let releases = 0, calls = 0
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy() { calls++; return () => { releases++ } } }), error => {
      assert.equal(error.code, 'UNSUPPORTED_LEGACY_DATA', label)
      assert.ok(error.reasons.includes(reason), label + ': ' + error.reasons)
      if (marker) assert.equal(error.message.includes(marker), false, 'credential/artifact bytes must not enter the error')
      return true
    })
    assert.equal(calls, 1)
    assert.equal(releases, 1)
    const failed = readActivation(source)
    assert.equal(failed.state, 'importing', label)
    assert.equal(failed.status, 'failed', label)
    assert.equal(failed.active, false, label)
    assert.equal(failed.legacyAllowed, true, label)
    assert.equal(failed.failure.code, 'UNSUPPORTED_LEGACY_DATA', label)
    assert.deepEqual(failed.retry, { allowed: true, requiresNewTarget: true }, label)
    assert.equal(assertLegacyAllowed(source).legacyAllowed, true, label + ' must leave the old library startable')
    assert.equal(existsSync(join(source, ACTIVATION_DIR, 'active.json')), false, label + ' must not publish active')
    assert.equal(existsSync(target), false, label + ' must not create the target')
    assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'attempts')), ['000001.json'], label)
    assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'failures')), ['000001.json'], label)
    if (original) assert.deepEqual(readFileSync(evidencePath), original)
  }
})

test('malformed or ambiguous legacy state is refused during preflight', async () => {
  for (const raw of [
    '{"version":3,"documents":{},"jobs":{},"jobs":{"hidden":1}}',
    '{"version":3,"documents":{},"settings":[]}',
    '{"version":3,"documents":{},"settings":"changed"}',
    '{not json',
    '{"version":2,"documents":{}}',
  ]) {
    const { source, target } = validFixture()
    writeFileSync(join(source, 'state.json'), raw)
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} }), error => error.code === 'UNSUPPORTED_LEGACY_DATA' && error.reasons.some(reason => reason === 'state.json' || reason === 'state.settings'))
    const failed = readActivation(source)
    assert.equal(failed.state, 'importing')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.legacyAllowed, true)
    assert.equal(failed.failure.code, 'UNSUPPORTED_LEGACY_DATA')
    assert.equal(assertLegacyAllowed(source).status, 'failed')
    assert.equal(existsSync(target), false)
  }
})

test('a failed freeze records a retryable failed attempt without touching the target and keeps the old library startable', async () => {
  {
    const { source, target } = validFixture()
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy() {} }), error => error.code === 'ACTIVATION_FREEZE_FAILED' && error.stage === 'freeze')
    const failed = readActivation(source)
    assert.equal(failed.state, 'importing')
    assert.equal(failed.status, 'failed')
    assert.equal(failed.active, false)
    assert.equal(failed.legacyAllowed, true)
    assert.equal(failed.failure.code, 'ACTIVATION_FREEZE_FAILED')
    assert.deepEqual(failed.retry, { allowed: true, requiresNewTarget: true })
    assert.equal(assertLegacyAllowed(source).status, 'failed')
    assert.equal(existsSync(join(source, ACTIVATION_DIR, 'active.json')), false)
    assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'attempts')), ['000001.json'])
    assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'failures')), ['000001.json'])
    assert.equal(existsSync(target), false)
  }
  {
    const { source, target } = validFixture()
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy() {
      const contention = new Error('legacy lock already held by another owner'); contention.code = 'ELOCKED'; throw contention
    } }), error => error.code === 'ACTIVATION_FREEZE_FAILED' && error.stage === 'freeze' && error.cause?.code === 'ELOCKED')
    const failed = readActivation(source)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.legacyAllowed, true)
    assert.equal(failed.failure.code, 'ACTIVATION_FREEZE_FAILED')
    assert.equal(assertLegacyAllowed(source).legacyAllowed, true)
    assert.equal(existsSync(target), false)
  }
})

test('import failure becomes retryable importing without active and burns the partial target', async () => {
  const { source, target, batch, doc } = validFixture()
  const original = readFileSync(doc.paths.manifest)
  let corrupt = true, freezeCalls = 0, releases = 0
  const freezeLegacy = () => {
    freezeCalls++
    if (corrupt) {
      corrupt = false
      writeFileSync(doc.paths.manifest, '{broken synthetic manifest')
    }
    return () => { releases++ }
  }
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy }), error => {
    assert.ok(error instanceof ActivationError)
    assert.equal(error.code, 'ACTIVATION_IMPORT_FAILED')
    assert.equal(error.stage, 'import')
    assert.match(error.message, /Invalid JSON|incomplete/)
    return true
  })
  assert.equal(freezeCalls, 1)
  assert.equal(releases, 1)
  assert.ok(existsSync(target), 'failed import can leave a partial target')
  assert.equal(existsSync(join(target, 'storage-format')), false, 'failed import must not publish the new-library marker')
  assert.equal(existsSync(join(source, ACTIVATION_DIR, 'active.json')), false)
  const failed = readActivation(source)
  assert.equal(failed.state, 'importing')
  assert.equal(failed.active, false)
  assert.equal(failed.legacyAllowed, true)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.attempt.number, 1)
  assert.equal(failed.failure.code, 'ACTIVATION_IMPORT_FAILED')
  assert.deepEqual(failed.retry, { allowed: true, requiresNewTarget: true })
  writeFileSync(doc.paths.manifest, original)
  const allowedFailed = assertLegacyAllowed(source)
  assert.equal(allowedFailed.status, 'failed')
  assert.equal(allowedFailed.legacyAllowed, true)
  const legacy = new PaperRepository(source)
  assert.equal((await legacy.snapshot()).documents[doc.id].title, 'Fixture 1', 'a failure before active leaves the old library startable')
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy }), error => error.code === 'ACTIVATION_TARGET_REUSED' && error.state === 'importing')
  assert.equal(freezeCalls, 1, 'a reused target is refused before calling freeze')
  assert.equal(readActivation(source).attempt.number, 1)
  assert.equal(readActivation(source).legacyAllowed, true, 'failed work never retires the old library before active')
  const freshTarget = join(batch, 'retry-new')
  const retried = await startActivation({ legacyRoot: source, targetRoot: freshTarget, freezeLegacy })
  assert.equal(retried.state, 'active')
  assert.equal(retried.attempt.number, 2)
  assert.equal(retried.targetRoot, freshTarget)
  assert.equal(freezeCalls, 2)
  assert.equal(releases, 2)
  assert.equal(readActivation(source).state, 'active')
  const recovered = openStore(freshTarget)
  try { assert.equal(recovered.verify().documents, 1) } finally { recovered.close() }
})

test('a release failure cannot roll back or hide an already committed active record', async () => {
  const { source, target } = validFixture()
  let duringRelease
  await assert.rejects(startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy() {
    return async () => {
      duringRelease = readActivation(source)
      throw new Error('release lease failed')
    }
  } }), error => error.code === 'ACTIVATION_RELEASE_FAILED' && error.committed === true && error.state === 'active')
  assert.equal(duringRelease.state, 'active')
  const active = readActivation(source)
  assert.equal(active.state, 'active')
  assert.equal(active.targetRoot, target)
  assert.deepEqual(readdirSync(join(source, ACTIVATION_DIR, 'failures')), [])
  assert.equal(existsSync(join(source, ACTIVATION_DIR, 'active.json')), true)
  assert.throws(() => assertLegacyAllowed(source), error => error.code === 'LEGACY_STORAGE_RETIRED')
})

test('corrupt or unknown activation records fail closed and never fall back to legacy', async () => {
  const { source, target, batch } = validFixture()
  const active = await startActivation({ legacyRoot: source, targetRoot: target, freezeLegacy: () => () => {} })
  assert.equal(active.state, 'active')
  const activePath = join(source, ACTIVATION_DIR, 'active.json')
  for (const damage of [() => writeFileSync(activePath, '{'), () => writeFileSync(activePath, JSON.stringify({ schemaVersion: 1, kind: 'activation', state: 'active' })), () => writeFileSync(join(source, ACTIVATION_DIR, 'mystery.json'), '{}')]) {
    const original = readFileSync(activePath)
    damage()
    assert.throws(() => readActivation(source), error => error.code === 'ACTIVATION_RECORD_INVALID')
    assert.throws(() => assertLegacyAllowed(source), error => error.code === 'ACTIVATION_RECORD_INVALID')
    await assert.rejects(startActivation({ legacyRoot: source, targetRoot: join(batch, 'another'), freezeLegacy: () => () => {} }), error => error.code === 'ACTIVATION_RECORD_INVALID')
    writeFileSync(activePath, original)
    try { unlinkSync(join(source, ACTIVATION_DIR, 'mystery.json')) } catch {}
  }
  assert.equal(readActivation(source).state, 'active')
})
