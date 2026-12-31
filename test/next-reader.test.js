import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openStore, restoreStore } from '../lib/next-store.js'
import { openPack, writePack } from '../lib/next-pack.js'
import { readerSource, readSource } from '../lib/next-document.js'
import { layoutSample, longPaper, markLegacy, measureReader, withTools } from '../scripts/bench-reader.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'reader-test-'))
}

test('medium flat papers share a bounded search frame without changing rows or legacy writes', () => {
  const root = fresh(), legacy = fresh()
  markLegacy(legacy, 3)
  const input = longPaper(16)
  input.markdown = '前言\r\n' + input.markdown.replaceAll('\n', '\r\n') + '  '
  assert(input.markdown.length > 8192 && input.markdown.length < 32768)
  let baseline
  for (const dir of [legacy, root]) {
    const store = openStore(dir)
    try {
      const ref = store.add(input)
      const path = join(dir, 'packs', ref.pack + '.pack')
      const file = fs.readFileSync(path)
      assert.equal(file.readUInt32LE(file.length - 8), dir === root ? 1 : 2)
      const pack = openPack(dir, ref.pack)
      try {
        assert.equal(pack.length, ref.count + 1)
        const rows = Array.from({ length: pack.length }, (_, i) => pack.read(i))
        baseline ??= rows
        assert.deepEqual(rows, baseline)
      } finally { pack.close() }
      const data = store.read(ref.id)
      for (const key of ['markdown', 'content', 'translation']) assert.deepEqual(data[key], input[key])
      assert.equal(store.verify().documents, 1)
    } finally { store.close() }
  }
  const store = openStore(fresh())
  try {
    const large = longPaper(44)
    const ref = store.add(large)
    const file = fs.readFileSync(join(store.root, 'packs', ref.pack + '.pack'))
    assert.equal(file.readUInt32LE(file.length - 8), 2, 'over-budget tail must stay separate')
    assert.equal(store.read(ref.id).markdown, large.markdown)
  } finally { store.close() }
})

test('irregular Markdown shares exact bodies, keeps original gaps, and verifies with one frame pass', t => {
  const root = fresh(), store = openStore(root), input = longPaper(512)
  t.after(() => store.close())
  input.markdown = '前言📘\r\n' + input.markdown.replaceAll('\n\n', '   \r\n\n') + '  \r\n'
  const ref = store.add(input)
  const bytes = fs.statSync(join(root, 'packs', ref.pack + '.pack')).size
  assert.equal(store.markdownAssets(ref.id).markdown, input.markdown)
  assert.equal(store.withReader(ref.id, r => r.markdown), input.markdown)
  assert.deepEqual(store.read(ref.id).content, input.content)
  const read = fs.readSync
  let seen = 0
  t.mock.method(fs, 'readSync', (...args) => { const n = read(...args); seen += n; return n })
  assert.equal(store.verify().documents, 1)
  assert.equal(seen, bytes + input.pdf.length)
  const pack = openPack(root, ref.pack)
  try {
    const rows = Array.from({ length: pack.length }, (_, i) => pack.read(i))
    assert.equal(rows.at(-1).gaps.length, ref.count + 1)
    rows.at(-1).gaps.pop()
    const bad = writePack(root, rows).id
    assert.throws(() => readSource(root, { ...ref, pack: bad }), /Markdown gaps/)
  } finally { pack.close() }
})

test('reader decodes each directory once and shares only requested layered blocks with translations', () => {
  const short = { content: [], translation: {} }
  let reads = 0
  const tail = readerSource({ length: 1, read() { reads++; return short } }, 0)
  assert.deepEqual(tail.blocks, [])
  assert.equal(reads, 1)

  const text = 'shared text '.repeat(12)
  const rows = [{ layoutVersion: 2, raw: 4, keys: ['p2-p1'], layout: [
    [1, 'p1', 'para', null, 0], { id: 'p2-h1', type: 'heading', page: 2, at: 2, sourceText: 'Title' },
    [2, 'p1', 'para', null, 1],
  ] }, null, null, null, [{ type: 'text', page_idx: 1, text }],
    [{ id: 'p2-p1', zh: null }, 2, [0, text.length, '', '']], null]
  const seen = []
  const pack = { length: rows.length, read(i) { seen.push(i); return structuredClone(rows[i]) } }
  const source = readerSource(pack, 0)
  assert.equal(source.length, 3)
  assert.equal(source.firstHeading, 1)
  const selected = source.slice(2, 26)
  assert.equal(selected.length, 1)
  assert.deepEqual(seen, [0])
  assert.equal(source.baseline(new Set(['p2-p1'])).blocks[0].zh, text)
  assert.equal(selected[0].sourceText, text)
  assert.equal(source.blocks[2], selected[0])
  assert.deepEqual(seen, [0, 5, 4])
  rows[0].layout[2][4] = 2
  assert.throws(() => readerSource(pack, 0), /Invalid reader offset/)
})

test('flat snapshots materialize only visited block headers, even for overlapping windows', () => {
  const visited = []
  const layout = Array.from({ length: 100 }, (_, i) => ({
    id: `p${i + 1}-p1`, type: 'para', page: i + 1, at: i,
    get bbox() { visited.push(i); return [0, 0, 10, 10] },
  }))
  const source = readerSource({ length: 102, read(i) {
    assert.equal(i, 0)
    return { layoutVersion: 1, layout, raw: 100, keys: null }
  } }, 0)
  assert.equal(source.length, 100)
  assert.deepEqual(visited, [])
  const a = source.slice(95, 98), b = source.slice(97, 110)
  assert.equal(a[2], b[0])
  assert.deepEqual(visited, [95, 96, 97, 98, 99])
  assert.equal(source.blocks[95], a[0])
  assert.equal(visited.length, 100)
})

test('a collected navigation entry reloads without discarding the active snapshot', t => {
  let live = true, reads = 0
  const original = WeakRef.prototype.deref
  const pack = { cacheKey: 'collectible-navigation', length: 5, read(i) {
    if (i === 0) return { layoutVersion: 3, size: 1, raw: 1, base: 2, firstHeading: -1, special: [] }
    assert.equal(i, 3)
    reads++
    return { ids: ['p1-p1'], pages: [[1, [0]]], starts: { 1: 'p1-p1' }, lastPage: 1, headings: [] }
  } }
  const first = readerSource(pack, 0)
  assert.equal(first.indexOf('p1-p1'), 0)
  assert.equal(readerSource(pack, 0).pages().lastPage, 1)
  assert.equal(reads, 1)
  t.mock.method(WeakRef.prototype, 'deref', function () {
    const index = original.call(this)
    return !live && index?.starts?.[1] === 'p1-p1' ? undefined : index
  })
  live = false
  assert.equal(first.pages().starts[1], 'p1-p1')
  assert.equal(reads, 1)
  assert.equal(readerSource(pack, 0).indexOf('p1-p1'), 0)
  assert.equal(reads, 2)
  live = true
  assert.equal(readerSource(pack, 0).indexOf('p1-p1'), 0)
  assert.equal(reads, 2)
})

test('segmented navigation builds only requested lookups and reuses uncached directories within a snapshot', () => {
  let reads = 0, ids = 0, pages = 0
  const pack = { length: 6, read(i) {
    if (i === 0) return { layoutVersion: 3, size: 2, raw: 2, base: 3, firstHeading: -1, special: [] }
    if (i === 3) return [[[1, 'p1', 'para', null, 0]], [[2, 'p1', 'para', null, 0]]]
    assert.equal(i, 4)
    reads++
    return { starts: { 1: 'p1-p1', 2: 'p2-p1' }, lastPage: 2, headings: [],
      ids: Object.defineProperty(['', 'p2-p1'], 0, { get() { ids++; return 'p1-p1' } }),
      pages: Object.defineProperty([null, [2, [1]]], 0, { get() { pages++; return [1, [0]] } }) }
  } }
  const reader = readerSource(pack, 0)
  reader.pages().starts[1] = 'changed'
  assert.equal(reader.pages().starts[1], 'p1-p1')
  assert.deepEqual(reader.headings(), [])
  assert.deepEqual([reads, ids, pages], [1, 0, 0])
  assert.equal(reader.indexOf('p1-p1'), 0)
  assert.equal(reader.indexOf('missing'), -1)
  assert.deepEqual([reads, ids, pages], [1, 1, 0])
  assert.equal(reader.byPage(2)[0].id, 'p2-p1')
  assert.deepEqual(reader.pageRange(1, 2).map(b => b.id), ['p1-p1', 'p2-p1'])
  assert.deepEqual([reads, ids, pages], [1, 1, 1])
})

test('segmented windows read only touched sections and reject invalid translation offsets', () => {
  const root = fresh(), store = openStore(root), paper = longPaper(1024)
  paper.translation.blocks.push({ id: 'p2-p1', zh: 'duplicate' })
  const ref = store.add(paper), pack = openPack(root, ref.pack)
  try {
    const data = pack.read(ref.count)
    assert.equal(data.layoutVersion, 3)
    const tailRows = pack.length - data.base - Math.ceil(data.size / 128)
    assert.equal(tailRows, 2)
    assert.equal(data.keys, undefined)
    assert.deepEqual(store.read(ref.id).translation, paper.translation)
    const reads = []
    const source = readerSource({ length: pack.length, read(i) { reads.push(i); return pack.read(i) } }, ref.count)
    const window = source.slice(1, 25)
    assert.equal(window.length, 24)
    assert.deepEqual(source.baseline(new Set(['p2-p1'])).blocks, [paper.translation.blocks[1], paper.translation.blocks.at(-1)])
    const rows = Array.from({ length: pack.length }, (_, i) => pack.read(i))
    const legacy = writePack(root, [...rows.slice(0, -1), paper.translation.blocks.map(row => row.id), rows.at(-1)], { frameBytes: 32 * 1024 })
    const oldPack = openPack(root, legacy.id)
    try {
      const oldSource = readerSource(oldPack, ref.count)
      assert.deepEqual(oldSource.baseline(new Set(['p2-p1'])).blocks, [paper.translation.blocks[1], paper.translation.blocks.at(-1)])
    } finally { oldPack.close() }
    assert.deepEqual(reads.filter(i => i >= data.base), [data.base])
    assert.equal(source.indexOf('p2-p1'), 2)
    assert.deepEqual(source.pageRange(2, 3).map(b => b.id), ['p2-p1','p3-p1'])
    assert.deepEqual(store.read(ref.id).translation, paper.translation)
    const broken = readerSource({ length: pack.length, read(i) {
      const row = pack.read(i)
      if (i === data.base) row[2][1] = [-1]
      return row
    } }, ref.count)
    assert.throws(() => broken.baseline(new Set(['p2-p1'])), /Invalid translation offset/)
  } finally { pack.close(); store.close() }
})

test('layered reader: short reads do not materialize unrelated source, translation or markdown frames', async () => {
  const { bytes, reads } = await measureReader(512)
  for (const n of Object.values(reads)) assert(n > 0 && n < bytes / 4)
  assert(reads.meta < reads.blocks && reads.blocks < reads.translation)
})

test('legacy and layered tools agree across skipped rows, assets, sections, stale translations, notes and recovery', async () => {
  const input = longPaper(96)
  input.markdown = 'Unmarked prefix\r\n' + input.markdown.replaceAll('\n', '\r\n') + '  \r\n'
  input.content.splice(2, 0, { type: 'header', text: 'skip' },
    { type: 'table', table_caption: ['Table 1'], table_body: '<table><tr><td>value</td></tr></table>' },
    { type: 'image', image_caption: ['Chart'], image_footnote: ['details'] },
    { type: 'equation', text: '$$a+b$$' }, { type: 'code', code_body: 'print(1)' })
  input.content[1].mineru_source = input.content[1].text
  input.content[1].text = 'Enhanced source'
  input.translation.blocks[2].sourceHash = 'obsolete'
  input.marks.push({ id: 'm2', blockId: 'missing', quote: 'orphan' },
    { id: 'm3', blockId: 'p1-p1', quote: 'Enhanced' }, { id: 'm4', blockId: 'p2-p1', quote: '翻译' })
  input.threads = [{ id: 'q1', blockId: 'p6-p1', question: 'why' }, { id: 'q2', blockId: 'lost' }]
  const legacy = fresh(), root = fresh()
  markLegacy(legacy)
  let id
  for (const dir of [legacy, root]) {
    const store = openStore(dir)
    try {
      const [ref] = await store.addBatch([input])
      id = ref.id
      const pack = openPack(dir, ref.pack)
      try { assert.equal(pack.length === ref.count + 1, dir === legacy) } finally { pack.close() }
      const full = store.read(id)
      for (const key of ['content', 'markdown', 'translation', 'marks', 'threads']) assert.deepEqual(full[key], input[key])
      store.snapshot()
      store.edit(id, ref.version, { translations: [{ id: 'p2-p1', status: 'failed' }, { id: 'p4-p1', zh: '修订' }] })
    } finally { store.close() }
  }
  assert.equal(fs.readFileSync(join(legacy, 'storage-format'), 'utf8'), 'dsh-paper-next/1')
  const requests = [{ action: 'meta' }, { action: 'blocks', blockId: 'p1-p1', span: 8 },
    { action: 'blocks', fromBlock: 'p1-t1', toBlock: 'p3-p1' }, { action: 'blocks', blockId: 'missing' },
    { action: 'outline', chars: true }, { action: 'section', section: '#1' }, { action: 'section', section: '#2', offset: 45 },
    { action: 'section', section: '#42' }, { action: 'audit' }, { action: 'translation', section: '#1' },
    { action: 'translation', offset: 5, limit: 3 }, { action: 'notes' }, { action: 'search', query: '记忆' }]
  const run = dir => withTools(dir, async call => {
    const results = []
    for (const request of requests) results.push(await call({ paper: id, ...request }))
    return results
  })
  const expected = await run(legacy)
  assert.equal(expected[9].staleTranslationCount, 1)
  assert.equal(expected[9].translation.find(b => b.blockId === 'p4-p1').zh, '修订')
  assert.equal(expected[11].total, 6)
  assert.deepEqual(await run(root), expected)
  const copy = join(fresh(), 'copy')
  restoreStore(root, copy).close()
  assert.deepEqual(await run(copy), expected)
  await withTools(copy, async call => assert.equal((await call({ paper: id, blockId: '#2', text: 'note' }, 'annotate')).ok, true))
  const saved = openStore(copy)
  try { assert.equal(saved.read(id).threads.at(-1).blockId, 'p17-h1') } finally { saved.close() }
})

test('exact text reuse preserves Markdown, unmarked rows, extras and repeated same-page block IDs', () => {
  const store = openStore(fresh())
  try {
    const input = longPaper(64)
    const first = store.add(input)
    assert.equal(store.read(first.id).markdown, input.markdown)
    assert.deepEqual(store.read(first.id).content, input.content)
    const windows = { ...input, pdf: Buffer.from('%PDF-1.6 crlf'), markdown: input.markdown.replaceAll('\n', '\r\n') + '\r\n' }
    assert.equal(store.read(store.add(windows).id).markdown, windows.markdown)
    input.pdf = Buffer.from('%PDF-1.6 second')
    input.content.push({ type: 'text', page_idx: 0, text: 'special', extra: { k: 7 } })
    input.markdown = ''
    input.translation = { schemaVersion: 1 }
    const second = store.add(input)
    const data = store.read(second.id)
    assert.deepEqual(data.content, input.content)
    assert.deepEqual(data.translation, input.translation)
    assert.equal(data.markdown, '')
    store.withReader(second.id, ({ blocks }) => {
      assert.equal(blocks.at(-1).id, 'p1-p2')
      assert.equal(blocks.at(-1).sourceText, 'special')
    })
    assert.equal(store.verify().documents, 3)
  } finally { store.close() }
})

test('absent Markdown: shared translation spans shrink without giving up short reads', async () => {
  const paper = layoutSample('missing')
  const compare = new Map()
  const old = await measureReader(512, 2, compare, paper)
  const now = await measureReader(512, 3, compare, paper)
  assert(now.bytes < old.bytes * 0.8, `${now.bytes} vs ${old.bytes}`)
  for (const n of Object.values(now.reads)) assert(n > 0 && n < now.bytes / 4)
})

test('near matches: source, translation and unmarked extras survive edits, recovery and legacy writes', async () => {
  const paper = longPaper(96)
  const quote = 'A😀B\r\n'.repeat(65) + '尾部'
  paper.content[1].text = 'prefix' + quote + '原文'
  paper.content.splice(1, 0, { type: 'footer', text: 'skip' })
  paper.markdown = paper.markdown.replaceAll('Retrieval', 'Retrieved')
  const translations = paper.translation.blocks
  translations[0].zh = '不重复' + quote + '翻译'
  translations[1].zh += '\n后缀'
  translations.push({ id: 'orphan', zh: quote }, { id: 'p1-p1', zh: '原文' })
  const original = structuredClone({ content: paper.content, translation: paper.translation, markdown: paper.markdown })
  for (const version of [2, 3]) {
    const root = fresh()
    markLegacy(root, version)
    let store = openStore(root), ref
    try {
      ref = (await store.addBatch([paper]))[0]
      const pack = openPack(root, ref.pack)
      try { assert.equal(pack.read(ref.count).layoutVersion, version - 1) } finally { pack.close() }
      store.snapshot()
    } finally { store.close() }
    assert.equal(fs.readFileSync(join(root, 'storage-format'), 'utf8'), `dsh-paper-next/${version}`)
    store = restoreStore(root, join(fresh(), 'copy'))
    try {
      const full = store.read(ref.id)
      for (const [key, value] of Object.entries(original)) {
        assert.deepEqual(full[key], value)
        assert.deepEqual(paper[key], value)
      }
      store.withReader(ref.id, reader => {
        const selected = reader.blocks.slice(1, 3)
        assert.equal(selected[1].sourceText, paper.content[3].text)
        assert.deepEqual(reader.translation(selected).blocks, [translations[0], translations[1], translations.at(-1)])
      })
      store.edit(ref.id, ref.version, { translations: [{ id: 'p2-p1', status: 'failed' }] })
      assert.deepEqual(store.read(ref.id).translation.blocks[1], translations[1])
    } finally { store.close() }
  }
})

test('layered references reject out-of-range spans, wrong sources and invalid reader offsets', () => {
  const root = fresh(), store = openStore(root)
  let ref
  try { ref = store.add(longPaper(64)) } finally { store.close() }
  const pack = openPack(root, ref.pack)
  let rows
  try { rows = Array.from({ length: pack.length }, (_, i) => pack.read(i)) } finally { pack.close() }
  const first = ref.count + 1, translations = first + rows[ref.count].raw
  assert.equal(rows[translations].length, 3)
  function invalid(change, reason) {
    const copy = structuredClone(rows)
    change(copy)
    const id = writePack(root, copy).id
    assert.throws(() => readSource(root, { ...ref, pack: id }), reason)
    const input = openPack(root, id)
    try {
      assert.throws(() => {
        const view = readerSource(input, ref.count)
        view.baseline(new Set(['p1-p1']))
      }, reason)
    } finally { input.close() }
  }
  invalid(r => { r[translations][2][1] = 100000 }, /Invalid shared text range/)
  invalid(r => { r[translations][1] = 2 }, /Invalid translation reference/)
  invalid(r => { r[translations][0].id = 'unknown' }, /translation mismatch/)
  invalid(r => { r[ref.count].layout[1][4] = -1 }, /Invalid reader header/)
  invalid(r => { r[first + 1][2] = [-1, 120, '', ''] }, /Invalid shared text range/)
})
