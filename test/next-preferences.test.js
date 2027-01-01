import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { API_BASE, apply } from '../lib/index.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { openJournal } from '../lib/next-journal.js'
import { schema } from '../lib/next-state.js'
import { DEFAULT_SETTINGS } from '../lib/storage.js'

function fixture() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert.equal(fs.realpathSync.native(tmp), tmp)
  const dir = fs.mkdtempSync(join(tmp, 'preferences-'))
  const root = join(dir, 'store'), legacy = join(dir, 'legacy')
  const store = openStore(root)
  const { id } = store.add({ pdfName: 'one.pdf', pdf: Buffer.from('PDF 1'), markdown: '<!-- b:p1-p1 -->\nHello',
    content: [{ type: 'text', page_idx: 0, text: 'Hello', bbox: [180, 190, 320, 250] }], outline: 'Introduction' })
  store.close()
  return { dir, root, legacy, id }
}

async function host({ root, legacy }, renderPageImages, readPdfMetadata) {
  const routes = new Map(), hooks = new Map()
  let close
  await apply({ effect(fn) { close = fn() }, on: (name, fn) => hooks.set(name, fn), get() {},
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register(route) {
      assert.ok(!routes.has(route.path)); routes.set(route.path, route)
    } } } }) } }, { storageNextDir: root, storageNextFull: true, runtimeDir: legacy, metadataResolver: {}, renderPageImages, readPdfMetadata })
  async function call(path, body, status = 200, headers = {}) {
    const url = new URL(API_BASE + path, 'http://localhost')
    const route = routes.get(url.pathname), method = body === undefined ? 'GET' : 'POST'
    assert.ok(route?.methods.includes(method), method + ' ' + path)
    const res = await route.fetch(new Request(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }))
    assert.equal(res.status, status, path)
    return res.json()
  }
  const fetch = path => routes.get(API_BASE + path.split('?')[0]).fetch(new Request('http://localhost' + API_BASE + path))
  return { call, hooks, close, fetch }
}

test('full settings use shared validation, isolated credentials, glossary and durable replay', async () => {
  const f = fixture(), { call, close } = await host(f)
  const settings = { parseOcr: true, parseLanguage: 'en', translationPages: 42, readerMultipleTabs: false,
    translationModel: { provider: 'offline', model: 'test', reasoningEffort: 'low' } }
  try {
    assert.deepEqual((await call('/settings')).settings, DEFAULT_SETTINGS)
    await call('/settings', settings, 403, { origin: 'https://other.invalid' })
    await call('/settings', settings, 415, { 'Content-Type': 'text/plain' })
    await call('/settings', { translationModel: { ...settings.translationModel, unknown: true } }, 400)
    await call('/settings', { parseOcr: true, translationPages: 0 }, 400)
    assert.deepEqual((await call('/settings')).settings, DEFAULT_SETTINGS)
    assert.deepEqual((await call('/settings', settings)).settings, { ...DEFAULT_SETTINGS, ...settings })
    assert.ok((await call('/translate-models')).languages.length)
    await call('/glossary', { source: 'a', target: '' }, 400)
    await Promise.all(['One', 'Two'].map(source => call('/glossary', { source, target: '术语' })))
    assert.equal((await call('/glossary')).entries.length, 2)
    await call('/glossary', { action: 'remove', source: 'two' })
    assert.equal((await call('/mineru-key')).configured, false)
    await call('/mineru-key', {}, 400)
    assert.equal((await call('/mineru-key', { key: '' })).configured, false)
    assert.deepEqual(fs.readdirSync(f.legacy), ['mineru.json'])
    assert.ok(!fs.existsSync(join(f.root, 'mineru.json')))
  } finally { await close() }
  const s = openStore(f.root), other = openStore(f.root)
  try {
    const v = other.preference('settings').version
    s.snapshot()
    s.setPreference('settings', { ...s.preference('settings').value, translationPages: 50 }, v)
    assert.throws(() => other.setPreference('settings', DEFAULT_SETTINGS, v), /conflict/)
    assert.throws(() => s.setPreference('credentials', {}, 0))
    assert.throws(() => s.setPreference('settings', { extra: 'unexpected' }, s.preference('settings').version))
  } finally { s.close(); other.close() }
  const copy = restoreStore(f.root, join(f.dir, 'copy'))
  try {
    assert.deepEqual(copy.preference('settings').value, { ...DEFAULT_SETTINGS, ...settings, translationPages: 50 })
    assert.deepEqual(copy.preference('glossary').value.entries.map(e => e.source), ['One'])
  } finally { copy.close() }
})

test('full selection keeps attachment, actual delivery and desired state distinct across replay', async () => {
  const f = fixture(), { call, hooks, close } = await host(f)
  const session = { id: 'one' }, sessionId = session.id, documentId = f.id
  const state = async () => (await call('/state?sessionId=one')).selection
  try {
    await call('/selection', { sessionId: 'constructor', selected: true, documentId }, 400)
    const result = await call('/selection', { sessionId, selected: true, documentIds: [documentId, documentId, 'f'.repeat(64)] })
    assert.deepEqual([result.updated, result.skipped], [1, 1])
    assert.deepEqual((await state()).delivered, [])
    assert.deepEqual((await call('/state?sessionId=two')).selection.documentIds, [])
    const step = () => hooks.get('agent/pre-step')({ agent: { session }, step: 1 }, async () => ({ kind: 'accept', messages: [] }))
    const event = { type: 'user/message', data: (await step()).messages[0] }
    session.snapshotEvents = () => [event]
    await hooks.get('session/event')(session, event)
    assert.deepEqual((await state()).delivered, [documentId])
    assert.deepEqual((await step()).messages, [])
    await call('/selection', { sessionId, selected: false, documentId })
    assert.deepEqual(await state(), { desired: [], delivered: [documentId], deliveredUnavailable: [], documentIds: [documentId] })
    await call('/selection', { sessionId: 'two', selected: true, documentId })
    assert.equal((await call('/delete', { sessionId, documentId })).removed, 1)
    assert.deepEqual((await state()).delivered, [])
    await call('/delete', { sessionId, documentId }, 404)
  } finally { await close() }
  const copy = restoreStore(f.root, join(f.dir, 'restored'))
  try {
    assert.deepEqual(copy.session('one').value.documentIds, [])
    assert.deepEqual(copy.selected('two'), [documentId])
    assert.ok(copy.get(documentId))
  } finally { copy.close() }
})

test('stale sweep cannot remove a concurrently modified session or a paper', () => {
  const { root, dir, id } = fixture(), store = openStore(root), other = openStore(root)
  try {
    store.attach('stale', [id])
    const [{ version }] = store.sessionOwners()
    other.select('stale', [{ id, expected: other.get(id).version }], true)
    assert.throws(() => store.pruneSession('stale', version), /conflict/)
    assert.deepEqual(store.selected('stale'), [id])
    store.snapshot()
    store.pruneSession('stale', store.session('stale').version)
    assert.deepEqual(store.sessionOwners(), [])
  } finally { other.close(); store.close() }
  const copy = restoreStore(root, join(dir, 'pruned'))
  try { assert.deepEqual(copy.sessionOwners(), []); assert.ok(copy.get(id)) } finally { copy.close() }
})

test('session deletion lookup reads only version rows and legacy indexed existence, preserving replay', t => {
  const { root, dir, id } = fixture(), store = openStore(root), journal = openJournal(join(root, 'db'), schema)
  t.after(() => { journal.close(); store.close() })
  const unknown = Array.from({ length: 64 }, (_, i) => 'unknown-' + i)
  assert.deepEqual(store.sessionVersions(unknown), [], 'before any session tables exist')
  journal.commit({ format: 1, type: 'selection', owner: 'legacy', selected: true, refs: [{ id, expected: store.get(id).version }] })
  assert.deepEqual(store.sessionVersions(['legacy', ...unknown]), [{ owner: 'legacy', version: 0 }])
  store.attach('current', [id])
  store.attach('empty', [id])
  store.detach('empty', [id], store.session('empty').version)
  assert.deepEqual(store.session('empty').value.documentIds, [])
  const version = store.session('current').version, emptyVersion = store.session('empty').version
  const prepare = DatabaseSync.prototype.prepare, queries = []
  const spy = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (/\bFROM (?:session_state|session_links|selections)\b/.test(sql)) queries.push(sql)
    return prepare.call(this, sql)
  })
  assert.deepEqual(store.sessionVersions(['legacy', 'current', 'current', ...unknown, 'empty']),
    [{ owner: 'legacy', version: 0 }, { owner: 'current', version }, { owner: 'empty', version: emptyVersion }])
  const pointReads = ['SELECT version FROM session_state WHERE owner=?', 'SELECT 1 FROM selections WHERE owner=? LIMIT 1']
  assert.deepEqual(queries, pointReads, 'prepare once per table, no link-list reads even for many misses')
  queries.length = 0
  assert.deepEqual(store.sessionVersions(unknown), [])
  assert.deepEqual(queries, pointReads, 'all-miss batch uses the same indexed lookup')
  spy.mock.restore()
  for (const sql of pointReads) assert.match(journal.db.prepare('EXPLAIN QUERY PLAN ' + sql).get('legacy').detail, /^SEARCH /)
  store.pruneSession('legacy', 0)
  assert.deepEqual(store.sessionVersions(['legacy', 'current']), [{ owner: 'current', version }])
  const copy = restoreStore(root, join(dir, 'legacy-prune-replay'))
  t.after(() => copy.close())
  assert.deepEqual(copy.sessionVersions(['legacy', 'current', 'empty']),
    [{ owner: 'current', version }, { owner: 'empty', version: emptyVersion }])
  assert.ok(copy.get(id))
})

test('HTTP metadata and grouped marks share store versions, keep anchors and recover without sidecars', async () => {
  const f = fixture(), { call, close } = await host(f), documentId = f.id
  try {
    const { version } = await call('/item?documentId=' + documentId)
    await call('/metadata', { documentId, version, fields: { title: 'Edited title' } })
    await call('/marks', { documentId, blockId: 'p1-p1', quote: 'Hello', version }, 409)
    await call('/marks', { documentId, blockId: 'p1-p1', pdfPage: 0 }, 400)
    const result = await call('/marks', { documentId, color: 'green', segments: [
      { blockId: 'p1-p1', quote: 'Hell' }, { blockId: 'p1-p1', quote: 'o' },
    ] })
    assert.ok(result.groupId)
    assert.deepEqual(result.marks.map(m => m.anchor), ['exact', 'exact'])
    const note = { documentId, id: result.added, action: 'note', note: 'Retained', version: result.version }
    assert.deepEqual((await call('/marks', note)).marks.map(m => m.note), ['Retained', 'Retained'])
    await call('/marks', note, 409)
    const update = await call('/marks', { ...note, version: undefined, action: 'update', color: 'pink' })
    assert.deepEqual(update.marks.map(m => m.color), ['pink', 'pink'])
    const single = await call('/marks', { documentId, blockId: 'p1-p1', quote: 'Hello' })
    assert.equal((await call('/marks', { documentId, action: 'remove', id: result.added })).marks[0].id, single.added)
    await call('/marks', { documentId, action: 'remove', id: result.added }, 404)
    assert.equal(fs.existsSync(f.legacy), false)
  } finally { await close() }
  const restored = restoreStore(f.root, join(f.dir, 'marks'))
  try {
    assert.equal(restored.get(documentId).title, 'Edited title')
    assert.deepEqual(restored.withReader(documentId, r => r.annotations().marks.map(m => m.quote)), ['Hello'])
  } finally { restored.close() }
})

test('full catalog pages share filters and facets without sending paths or collection membership lists', async () => {
  const f = fixture(), writer = openStore(f.root)
  const id = 'a'.repeat(64)
  writer.addBibliography({ id, pdfName: 'Alpha', kind: 'bibliography', title: '中文 Title', authors: ['Ada', 'B'], year: '2021',
    item: { tags: ['Tag'], starred: true, status: 'reading', lastOpened: '2026-01-01T04:00:00Z' } })
  writer.setLibrary({ collections: [{ id: 'a', name: 'Group', parentId: null, documentIds: [] },
    { id: 'b', name: 'Child', parentId: 'a', documentIds: [id] }], savedSearches: [
    { id: 's', name: 'Search', match: 'all', conditions: [
      { field: 'authors', op: 'contains', value: 'ada b' }, { field: 'title', op: 'contains', value: '中文' },
      { field: 'year', op: 'between', value: [2020, 2022] }, { field: 'starred', op: 'is', value: true },
      { field: 'collection', op: 'is', value: 'a', recursive: true }, { field: 'tag', op: 'is-not', value: 'other' },
      { field: 'lastOpened', op: 'between', value: ['2026-01-01', '2026-01-01'] },
    ] }] })
  writer.select('s', [{ id: f.id, expected: writer.get(f.id).version }], true)
  const { call, close } = await host(f)
  const url = options => '/library?' + new URLSearchParams({ page: 1, sessionId: 's', limit: 1, ...options })
  try {
    const first = await call(url({ sort: 'title' }))
    assert.equal(first.total, 2)
    assert.equal(first.items.length, 1)
    assert.equal(first.counts.starred, 1)
    assert.equal(first.scopes['collection:a'], 1)
    assert.equal(first.scopes['search:s'], 1)
    assert.equal(first.scopes['view:unfiled'], 1)
    assert.deepEqual(first.injectedIds, [f.id])
    assert.equal(first.recent[0].documentId, id)
    assert.equal(first.recent[0].version, writer.get(id).version)
    const clamped = await call(url({ sort: 'title', offset: 100 }))
    assert.equal(clamped.offset, 1)
    assert.equal(clamped.items[0].documentId, f.id)
    assert.equal((await call(url({ offset: 100, lite: 1 }))).items.length, 0)
    assert.equal((await call(url({ offset: 100, allIds: 1 }))).items.length, 0)
    assert.deepEqual(first.items[0].collectionIds, ['b'])
    assert.doesNotMatch(JSON.stringify(first), /pdfPath|sourceDir|documentIds/)
    const second = await call(url({ sort: 'title', offset: 1, lite: 1 }))
    assert.equal(second.items[0].documentId, f.id)
    assert.equal(second.counts, undefined)
    const selection = JSON.stringify({ kind: 'search', name: 's' })
    assert.equal((await call(url({ selection, tags: '["TAG"]', status: 'reading' }))).total, 1)
    assert.equal((await call(url({ selection, query: 'missing' }))).total, 0)
    await call(url({ tags: 'bad' }), undefined, 400)
    writer.item([id], { action: 'trash' })
    await call(url({ revision: first.revision }), undefined, 409)
    const changed = await call(url({ selection: JSON.stringify({ kind: 'trash', name: 'trash' }) }))
    assert.equal(changed.counts.trashed, 1)
    assert.equal(changed.scopes['search:s'], 0)
    assert.equal(changed.items[0].documentId, id)
  } finally { writer.close(); await close() }
})

test('library HTTP purge checks trash, version and active parse; empty-trash reports partial success', async () => {
  const f = fixture(), other = openStore(f.root)
  const { id } = other.addBibliography({ id: 'a'.repeat(64), pdfName: 'record', kind: 'bibliography' })
  const { call, close } = await host(f)
  const run = (action, documentId, status, version) => call('/library', { action, documentId, version }, status)
  try {
    await run('purge', '../bad', 400)
    await run('purge', '0'.repeat(64), 404)
    await run('purge', f.id, 409)
    const stale = other.get(f.id).version
    await run('trash', f.id)
    await run('purge', f.id, 409, stale)
    const task = other.parseTasks.begin({ id: f.id, expected: other.get(f.id).version, source: 'library', name: 'one.pdf', owner: 's' })
    await run('purge', f.id, 409)
    await run('trash', id)
    const result = await run('empty-trash')
    assert.equal(result.purged, 1)
    assert.equal(result.failed, 1)
    assert.equal(result.failures[0].documentId, f.id)
    assert.equal(other.get(id), null)
    assert.ok(other.get(f.id))
    other.parseTasks.move(task, 'cancelled')
    const original = other.get(f.id).pdfPath
    assert.deepEqual(await run('purge', f.id), { purged: true, documentId: f.id, jobs: 1, files: 2 })
    assert.equal(fs.existsSync(original), false)
    assert.ok(!other.parseTasks.get(task, 's'))
    await run('purge', f.id, 404)
    assert.equal((await run('empty-trash')).purged, 0)
    assert.equal(other.verify().documents, 0)
  } finally { other.close(); await close() }
})

test('library HTTP shares batch, collection and tag semantics and preserves item versions', async () => {
  const f = fixture(), { call, close } = await host(f), documentId = f.id, documentIds = [documentId]
  const update = (action, data, status) => call('/library', { action, ...data }, status)
  try {
    assert.equal((await call('/library')).nextPage.total, 1)
    const { version } = await update('star', { documentId })
    await update('status', { documentId, version, status: 'reading' })
    await update('pin', { documentId, version }, 409)
    const { collectionId } = await update('collection-create', { name: 'Group' })
    await update('collection-add-items', { documentIds, collectionId })
    const batch = await update('tags-add', { tag: 'Tag', documentIds: [documentId, 'f'.repeat(64)] })
    assert.deepEqual(batch.succeeded, documentIds)
    assert.equal(batch.failures.length, 1)
    await update('tags-color', { tag: 'Tag', color: '#112233', slot: 1 })
    const result = await update('tags-rename', { tag: 'TAG', next: 'Renamed' })
    assert.equal(result.library.tagColors[0].tag, 'Renamed')
    const item = async () => (await call('/item?documentId=' + documentId)).item
    assert.deepEqual((await item()).tags, ['Renamed'])
    await update('collection-remove', { collectionId, trashItems: true }, 400)
    assert.equal((await item()).trashed, false)
    await update('collection-remove', { collectionId, trashItems: true, confirm: true })
    assert.equal((await item()).trashed, true)
    await update('items-batch', { operation: 'restore', documentIds })
    assert.equal((await item()).trashed, false)
    await update('sort', { sort: 'title' })
    await update('library-preferences', { showSubcollections: true })
    await update('progress', { documentId, ratio: 0.5, block: 'p1-p1' })
  } finally { await close() }
  const copy = restoreStore(f.root, join(f.dir, 'catalog'))
  try {
    assert.equal(copy.library().sort, 'title')
    assert.equal(copy.library().showSubcollections, true)
    assert.equal(copy.get(documentId).item.progress.ratio, 0.5)
    assert.equal(copy.library().collections.length, 0)
  } finally { copy.close() }
})

test('rename: typed label, title-only change, conflict, CAS, active task and immutable recovery', async () => {
  const f = fixture(), other = openStore(f.root), documentId = f.id
  const second = other.add({ pdfName: 'École.pdf', pdf: Buffer.from('second'), markdown: 'Hi', content: [], outline: '' })
  const original = other.get(documentId)
  other.updateCatalog({ rows: [{ id: documentId, expected: original.version, changes: { title: 'Citable', authors: ['Ada Lee'], year: '2021' } }] })
  const { call, close } = await host(f, undefined, async () => { throw new Error('not needed') })
  const post = (body, status) => call('/rename', { documentId, ...body }, status)
  let result
  try {
    let version = other.get(documentId).version
    await post({ name: 'new', version: original.version }, 409)
    await post({ name: 'e\u0301COLE.pdf', version }, 409)
    for (const name of ['', 'a'.repeat(151), null]) await post({ name, version }, 400)
    await post({ documentId: 'f'.repeat(64), name: 'missing' }, 404)
    assert.equal(other.get(documentId).version, version)
    const task = other.parseTasks.begin({ id: documentId, name: 'one.pdf', owner: 's', source: 'library', expected: version })
    await post({ name: 'wait', version }, 409)
    other.parseTasks.move(task, 'cancelled')
    const same = await post({ name: 'one.pdf', version })
    assert.deepEqual([same.renamed, same.titleUpdated, same.title], [false, true, 'one'])
    assert.equal((await post({ name: 'one', version: same.version })).version, same.version)
    assert.equal((await call('/next-window?id=' + documentId)).title, 'one')
    const automatic = await post({ version: same.version })
    assert.equal(automatic.source, 'catalog')
    assert.match(automatic.pdfName, /Lee.*2021.*Citable[.]pdf$/)
    assert.equal((await call('/next-window?id=' + documentId)).title, 'Citable')
    other.snapshot()
    result = await post({ name: '新名字.PDF', version: automatic.version })
    assert.equal(other.parseTasks.get(task, 's').name, '新名字.pdf')
    assert.equal(other.get(documentId).pdfPath, original.pdfPath)
    assert.equal(other.get(documentId).title, 'Citable')
    assert.equal(other.get(second.id).pdfName, 'École.pdf')
    assert.equal(other.search({ query: 'Hello' }).hits[0].paper, '新名字.pdf')
    const page = await call('/library?page=1&query=' + encodeURIComponent('新名字'))
    assert.equal(page.items[0].displayTitle, '新名字')
    assert.equal(page.items[0].version, result.version)
    assert.match((await call('/export', { documentId, action: 'notes' })).text, /新名字[.]pdf/)
  } finally { other.close(); await close() }
  const restored = restoreStore(f.root, join(f.dir, 'restored'))
  try {
    const row = restored.get(documentId)
    assert.deepEqual([row.displayTitle, row.pdfName, row.title, row.version, row.renamedBy], ['新名字', '新名字.pdf', 'Citable', result.version, 'manual'])
    assert.equal(fs.readFileSync(row.pdfPath, 'utf8'), 'PDF 1')
  } finally { restored.close() }
})

test('rename: Info and heading fallback, deterministic collision, stale asynchronous lookup and no-title refusal', async () => {
  const f = fixture(), other = openStore(f.root), documentId = f.id
  const add = (name, title) => other.add({ pdfName: name + '.pdf', pdf: Buffer.from(name), markdown: '# ' + title, outline: '',
    content: [{ type: 'text', page_idx: 0, text: title, text_level: 1 }] })
  const heading = add('second', 'Useful Results'), empty = add('third', '1 Methods')
  add('Useful Results', 'Unrelated')
  let count = 0
  const { call, close } = await host(f, undefined, async path => {
    count++
    if (count === 1) { other.item([documentId], { action: 'star', starred: true }); return { title: 'Too Late' } }
    if (path === other.get(documentId).pdfPath) return { title: 'From Info', author: 'Ada Lee', year: '1997' }
    throw new Error('optional Info missing')
  })
  try {
    await call('/rename', { documentId }, 409)
    assert.equal(other.get(documentId).pdfName, 'one.pdf')
    const info = await call('/rename', { documentId })
    assert.equal(info.source, 'pdf')
    assert.match(info.pdfName, /Lee.*From Info[.]pdf$/)
    assert.equal(other.get(documentId).year, undefined)
    const result = await call('/rename', { documentId: heading.id })
    assert.equal(result.source, 'heading')
    assert.equal(result.pdfName, 'Useful Results (' + heading.id.slice(0, 6) + ').pdf')
    assert.equal(other.get(heading.id).title, 'Useful Results')
    await call('/rename', { documentId: empty.id }, 409)
    assert.equal(other.get(empty.id).version, empty.version)
  } finally { other.close(); await close() }
})

test('full HTTP uses inline exports and versioned store data, publishes only requested downloads', async () => {
  const f = fixture(), { call, fetch, close } = await host(f), documentId = f.id
  try {
    await call('/export', { documentId }, 403, { origin: 'https://other.invalid' })
    await call('/export', { documentId: 'a'.repeat(64) }, 404)
    await call('/export', { documentId, action: 'invalid' }, 400)
    await call('/metadata', { documentId, fields: { title: 'Orchard' } })
    await call('/marks', { documentId, blockId: 'p1-p1', quote: 'Hello', note: 'Margin' })
    for (const action of ['notes', 'html']) {
      const output = await call('/export', { documentId, action })
      assert.equal(output.format, action === 'html' ? action : 'markdown')
      assert.match(output.text, /Margin/)
      await call('/export?documentId=' + documentId + '&action=' + action, undefined, 404)
    }
    assert.ok((await call('/citation-styles')).styles.length)
    await call('/citation-styles', { action: 'delete' }, 400)
    const style = await call('/citation-styles', { action: 'select', style: 'nature', locale: 'en-US' })
    assert.equal(style.styleCatalog.selected, 'nature')
    const citation = await call('/export', { documentId, action: 'citation', format: 'csl', mode: 'citation' })
    assert.equal(citation.mode, 'citation')
    assert.equal(citation.style, 'nature')
    const preview = await call('/bibliography-import', { data: '@article{new2025,title={An orchard},year={2025}}', format: 'bibtex' })
    assert.equal(preview.importReport.dryRun, true)
    const batch = await call('/bibliography-export', { documentIds: [documentId], format: 'csl', mode: 'citation' })
    assert.equal(batch.text, citation.text)
    const download = await fetch(batch.url.slice(API_BASE.length))
    assert.match(download.headers.get('Content-Disposition'), /attachment;.*bibliography.txt/)
    assert.equal(await download.text(), batch.text)
    await call('/export?file=../state.json', undefined, 400)
    await call('/bibliography-export', { documentIds: [] }, 400)
  } finally { await close() }
})

test('full HTTP shares crop geometry, paper variants and page text with PDF marks', async () => {
  const f = fixture(), renders = [], canvas = { left: 0.1, right: 0.1, top: 0, bottom: 0 }
  const { call, fetch, close } = await host(f, async input => {
    renders.push(input)
    return { canvas, images: [{ page: 1, data: Buffer.from('webp') }] }
  })
  try {
    const text = join(f.root, 'page-images', 'pages', f.id, 'text')
    fs.mkdirSync(text, { recursive: true })
    const bbox = [200, 200, 300, 240]
    fs.writeFileSync(join(text, '1.text.json'), JSON.stringify({ schemaVersion: 3, page: 1, pageCount: 1, width: 600, height: 800,
      words: [{ text: 'Hello', bbox, chars: [{ text: 'Hello', bbox }] }] }), { flag: 'wx' })
    const query = '?documentId=' + f.id + '&page=1'
    await call('/pdf-page?documentId=' + f.id + '&page=0', undefined, 400)
    assert.equal((await fetch('/page-image' + query + '&paper=invalid')).status, 400)
    const normal = await call('/pdf-page' + query)
    assert.equal(normal.canvas, null)
    assert.equal(normal.groups[0].text, 'Hello')
    const mark = { documentId: f.id, blockId: normal.groups[0].id, pdfPage: 1, sourceLanguage: 'source', quote: 'Hello' }
    assert.ok((await call('/marks', mark)).added)
    await call('/marks', { ...mark, quote: 'not on page' }, 400)
    assert.equal(renders.length, 0)
    const layer = await call('/pdf-page' + query + '&crop=1')
    assert.deepEqual(layer.canvas, canvas)
    assert.equal(layer.width, 480)
    assert.equal(layer.groups[0].words[0].bbox[0], 125)
    const image = await fetch('/page-image' + query + '&crop=1&paper=cotton-dark')
    assert.equal(await image.text(), 'webp')
    assert.ok(renders.every(r => r.crop))
    assert.equal(renders.at(-1).paper.sheet, 'cotton')
    assert.equal(renders.at(-1).paper.appearance, 'dark')
    assert.equal((await fetch('/font-file?name=NotoSansSC-common.woff2')).status, 200)
    assert.equal((await fetch('/font-file?name=../x')).status, 400)
  } finally { await close() }
})
