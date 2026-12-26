import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'
import { openStore } from '../lib/next-store.js'
import { createNextTools } from '../lib/next-tools.js'

function temp() {
  const batch = fileURLToPath(new URL('../.tmp/adapter', import.meta.url))
  for (const dir of [dirname(batch), batch]) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info) assert.ok(info.isDirectory() && !info.isSymbolicLink())
    else mkdirSync(dir, { recursive: true })
    assert.equal(realpathSync(dir), dir)
  }
  return mkdtempSync(join(batch, 'tools-'))
}

function fixture(name) {
  const text = 'Retrieval with memory. 中文检索。'
  return { pdfName: name + '.pdf', pdf: Buffer.from('%PDF-1.6 ' + name),
    metadata: { title: 'Paper ' + name, authors: ['A'], year: 2020 },
    content: [{ type: 'text', page_idx: 0, text_level: 1, text: '1 Methods' }, { type: 'text', page_idx: 0, text }],
    markdown: '<!-- b:p1-h1 -->\n# 1 Methods\n\n<!-- b:p1-p1 -->\n' + text,
    translation: { blocks: [{ id: 'p1-p1', zh: '仅在译文' }] },
    marks: [{ id: 'mark', blockId: 'p1-p1', quote: 'memory', note: 'note' }],
    threads: [{ id: 'saved', blockId: 'p1-p1', question: 'why', extra: { untouched: true } }] }
}

function host() {
  const tools = new Map(), effects = []
  const ctx = {
    effect(setup) { effects.push(setup()) },
    inject(names, setup) {
      assert.deepEqual(names, ['tools'])
      setup({ tools: { register(tool) {
        assert.ok(!tools.has(tool.name))
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      } } })
    },
  }
  return { ctx, tools, close: () => effects.reverse().forEach(dispose => dispose()) }
}

test('next is explicit and absolute; invalid roots never start legacy services', async () => {
  const { ctx, tools } = host()
  const runtimeDir = join(temp(), 'legacy')
  for (const storageNextDir of [null, '', 'relative', runtimeDir, join(runtimeDir, 'nested')]) {
    await assert.rejects(apply(ctx, { runtimeDir, storageNextDir }), /storageNextDir/)
  }
  assert.equal(tools.size, 0)
  assert.equal(existsSync(runtimeDir), false)
})

test('apply connects only the three independent tools; search → blocks → notes survives reopen', async () => {
  const batch = temp(), root = join(batch, 'new'), runtimeDir = join(batch, 'old')
  const store = openStore(root)
  const { ctx, tools, close } = host()
  const call = (name, args) => tools.get('Paper_' + name).execute(args)
  const read = args => call('read', args)
  const library = args => call('library', args)
  const annotate = args => call('annotate', args)
  let id
  try {
    const [a, b] = store.addMany([fixture('Alpha'), fixture('Beta')])
    id = a.id
    store.setLibrary({ collections: [{ id: 'root', name: 'Group', parentId: null, documentIds: [id] }] })
    await apply(ctx, { storageNextDir: root, runtimeDir })
    assert.deepEqual([...tools.keys()].sort(), ['Paper_annotate', 'Paper_library', 'Paper_read'])
    assert.equal(existsSync(runtimeDir), false)
    for (const args of [{ action: 'list', unbound: true }, { action: 'list', injected: true },
      { action: 'list', pinned: true }, { action: 'list', paper: id },
      { action: 'inject', paper: id }, { action: 'metadata', paper: id }, { action: 'import' }]) {
      assert.equal((await library(args)).code, 'UNSUPPORTED_CAPABILITY')
    }
    assert.equal((await read({ action: 'page', paper: id })).code, 'UNSUPPORTED_CAPABILITY')
    const page = await library({ action: 'list', limit: 1, offset: 1, order: 'title' })
    assert.equal(page.total, 2)
    assert.equal(page.papers[0].documentId, b.id)
    assert.equal(page.papers[0].year, '2020')
    assert.equal((await library({ action: 'collections' })).collections[0].count, 1)
    const tag = await library({ action: 'tag', papers: [id, b.id, id], tag: 'ReadNext' })
    assert.deepEqual(tag.papers.map(row => row.tags), [['ReadNext'], ['ReadNext']])
    assert.equal((await library({ action: 'tags' })).tags[0].count, 2)
    assert.equal((await library({ action: 'star', paper: id })).papers[0].starred, true)
    assert.equal((await library({ action: 'list', starred: true })).total, 1)
    const matches = await read({ action: 'search', query: '检索', tags: ['readnext'], collection: 'Group' })
    assert.equal(matches.total, 1)
    assert.equal(matches.engine, 'index')
    const hit = matches.hits[0]
    assert.equal(hit.documentId, id)
    assert.equal(hit.section.blockId, 'p1-h1')
    assert.equal((await read({ action: 'search', query: '仅在译文' })).total, 0)
    const first = await read({ action: 'search', query: 'memory', limit: 1 })
    assert.equal(first.nextOffset, 1)
    assert.equal((await read({ action: 'search', query: 'memory', order: 'invalid' })).code, 'INVALID_ORDER')
    assert.equal((await read({ action: 'search', query: 'memory', paper: 'missing' })).ok, false)
    const got = await read({ action: 'blocks', paper: id.toUpperCase(), blockId: hit.blockId })
    assert.match(got.text, /中文检索/)
    assert.equal(JSON.stringify(got).includes(JSON.stringify(root).slice(1, -1)), false)
    assert.match((await read({ action: 'outline', paper: 'Alpha' })).text, /Methods/)
    assert.match((await read({ action: 'section', section: '#1', paper: id })).text, /memory/)
    assert.equal((await read({ action: 'translation', paper: id })).translation[0].zh, '仅在译文')
    assert.equal((await read({ action: 'meta', paper: id })).paper.blocks, 2)
    assert.equal((await annotate({ paper: id, blockId: 'not-a-block', text: 'no' })).ok, false)
    const added = await annotate({ paper: id, targets: [{ blockId: '#1', text: 'important' },
      { blockId: '[b:p1-p1]', kind: 'answer', question: 'why', text: 'because' }] })
    assert.equal(added.ok, true, added.notice)
    assert.equal(added.written[0].blockId, 'p1-h1')
    const notes = await read({ action: 'notes', paper: id })
    assert.equal(notes.total, 3)
    assert.equal(notes.marks[0].anchor, 'exact')
    assert.equal(notes.threads.find(t => t.id === 'saved').answer, 'because')
    assert.equal((await annotate({ action: 'delete', paper: id, threadId: added.written[0].id })).ok, true)
    const before = store.get(id).pdfPath
    const renamed = await library({ action: 'rename', paper: id, name: 'New.pdf' })
    assert.equal(renamed.papers[0].paper, 'New.pdf')
    assert.equal(store.get(id).pdfPath, before)
    assert.equal((await library({ action: 'get', paper: 'New' })).papers[0].documentId, id)
    assert.equal((await library({ action: 'get', paper: 'Paper' })).ok, false)
    assert.equal((await library({ action: 'trash', paper: id })).papers[0].trashed, true)
    assert.equal((await library({ action: 'list' })).total, 1)
    assert.equal((await library({ action: 'restore', paper: id })).ok, true)
  } finally { close(); store.close() }
  assert.equal((await library({ action: 'list' })).ok, false)
  const reopened = openStore(root)
  try {
    const data = reopened.read(id)
    assert.equal(data.threads.length, 1)
    assert.equal(data.threads[0].extra.untouched, true)
    assert.equal(data.threads[0].answer, 'because')
    assert.equal(data.marks[0].note, 'note')
  } finally { reopened.close() }
})

test('full IDs bypass all(), and a concurrent edit rejects stale thread replacement', async () => {
  const root = temp(), store = openStore(root), other = openStore(root)
  try {
    const { id } = store.add(fixture('Only'))
    const guarded = { ...store, all() { throw new Error('full scan') },
      edit(key, expected, changes) {
        other.edit(key, expected, { threads: [{ id: 'concurrent', question: 'saved' }] })
        return store.edit(key, expected, changes)
      } }
    const tools = Object.fromEntries(createNextTools(guarded).map(t => [t.name, t]))
    for (const args of [{ action: 'blocks', paper: id, blockId: 'p1-p1' },
      { action: 'search', query: 'memory', papers: [id] }, { action: 'outline', papers: [id] }]) {
      const result = await tools.Paper_read.execute(args)
      assert.equal(result.ok, true, result.notice)
    }
    for (const action of ['list', 'get', 'star']) {
      const result = await tools.Paper_library.execute(action === 'list' ? { action } : { action, paper: id })
      assert.equal(result.ok, true, result.notice)
    }
    const conflict = await tools.Paper_annotate.execute({ paper: id, text: 'do not overwrite', blockId: 'p1-p1' })
    assert.equal(conflict.ok, false)
    assert.match(conflict.notice, /conflict/)
    assert.deepEqual(store.read(id).threads, [{ id: 'concurrent', question: 'saved' }])
  } finally { other.close(); store.close() }
})

test('get does not emit undefined years or unrecognized bibliography fields', async () => {
  const id = 'c'.repeat(64)
  const row = { id, documentId: id, pdfName: 'No year.pdf', item: {},
    bibliography: { doi: '10.1234/fixture', unsupported: 'omit' } }
  const library = createNextTools({ get: () => row, library: () => ({}) }).find(t => t.name === 'Paper_library')
  const result = await library.execute({ action: 'get', paper: id })
  assert.equal(result.ok, true, result.notice)
  assert.equal(Object.hasOwn(result.papers[0], 'year'), false)
  assert.equal(result.papers[0].bibliography.doi, row.bibliography.doi)
  assert.equal(Object.hasOwn(result.papers[0].bibliography, 'unsupported'), false)
})
