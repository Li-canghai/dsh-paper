import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openStore, restoreStore } from '../lib/next-store.js'
import { createStoreTranslationQueue } from '../lib/next-translate.js'
import { markLegacy, withTools } from '../scripts/bench-reader.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'workflow-'))
}

const paper = { pdfName: 'Sample.pdf', pdf: Buffer.from('%PDF-1.6 Sample'), metadata: { title: 'Sample' } }
const result = (...texts) => ({ markdown: texts.join('\n\n'), contentList: texts.map(text => ({ type: 'text', page_idx: 0, text })) })
const first = () => result('Alpha retained', 'Beta removed', 'Gamma retained')

test('identical reparse reuses its first pack and leaves the FTS watermark alone', async () => {
  const root = fresh(), store = openStore(root)
  try {
    const initial = await store.parse(paper, first)
    assert.equal(store.sync(), 1)
    let expected = initial.version
    for (let i = 0; i < 5; i++) {
      const again = await store.parse({ id: initial.id, expected }, first)
      assert.equal(again.pack, initial.pack)
      assert.equal(store.sync(), 0)
      expected = again.version
    }
    assert.deepEqual(fs.readdirSync(join(root, 'packs')), [initial.pack + '.pack'])
    assert.equal(store.verify().documents, 1)
  } finally { store.close() }
})

test('parse, insert and retire: search, reader, edit rows and recovered snapshot agree', async () => {
  const root = fresh(), store = openStore(root)
  let id
  try {
    const initial = await store.parse(paper, ({ pdf }) => { pdf.fill(0); return first() })
    id = initial.id
    assert.equal(store.search({ query: 'Beta' }).hits[0].blockId, 'p1-p2')
    const expected = store.edit(id, initial.version, {
      marks: [{ id: 'm', blockId: 'p1-p1', quote: 'Alpha', extra: 42 }, { id: 'lost', blockId: 'p1-p2', quote: 'Beta' }],
      threads: [{ id: 'q', blockId: 'p1-p2', question: 'why' }],
      translations: [{ id: 'p1-p1', zh: '原译文' }, { id: 'p1-p2', zh: '已移除' }],
    })
    store.snapshot()
    const updated = await store.parse({ id, expected }, ({ pdf }) => {
      assert.deepEqual(pdf, paper.pdf)
      return result('Delta inserted', 'Alpha retained', 'Gamma retained')
    })
    assert.deepEqual([updated.kept, updated.retired], [2, 1])
    assert.equal(store.sync(), 1)
    assert.equal(store.search({ query: 'Beta' }).matched, 0)
    assert.equal(store.search({ query: 'Delta' }).hits[0].blockId, 'p1-p4')
    assert.equal(store.search({ query: 'Alpha' }).hits[0].blockId, 'p1-p1')
    assert.deepEqual(store.read(id).blocks.map(b => b.id), ['p1-p4', 'p1-p1', 'p1-p3'])
    assert.equal(store.read(id).marks[0].extra, 42)
    assert.equal(store.read(id).translation.blocks[1].zh, '已移除')
    assert.equal(store.get(id).title, 'Sample')
  } finally { store.close() }
  const target = join(fresh(), 'copy')
  restoreStore(root, target).close()
  for (const dir of [root, target]) {
    await withTools(dir, async call => {
      const notes = await call({ action: 'notes', paper: id })
      assert.equal(notes.marks[0].anchor, 'exact')
      assert.equal(notes.marks[1].anchor, 'orphan')
      assert.equal(notes.threads[0].orphan, true)
      const translated = await call({ action: 'translation', paper: id })
      assert.deepEqual(translated.translation, [{ blockId: 'p1-p1', zh: '原译文' }])
    })
    const reopened = openStore(dir)
    try {
      assert.equal(reopened.search({ query: 'Delta' }).hits[0].blockId, 'p1-p4')
      await reopened.parse({ id, expected: reopened.get(id).version }, () => result('Alpha retained'))
      await reopened.parse({ id, expected: reopened.get(id).version }, () => result('Beta removed', 'Alpha retained'))
      assert.deepEqual(reopened.read(id).blocks.map(b => b.id), ['p1-p5', 'p1-p1'])
      assert.equal(reopened.verify().documents, 1)
    } finally { reopened.close() }
  }
})

test('failed or late parsing never overwrites a newer edit, indexes no partial result and rejects old formats', async () => {
  const root = fresh(), a = openStore(root), b = openStore(root)
  try {
    const { id, version: expected } = await a.parse(paper, first)
    await assert.rejects(a.parse(paper, first), /already exists/)
    for (const fail of [() => result(), () => ({ ...first(), markdown: 'unrelated' }),
      () => ({ ...first(), markdown: 'Alpha retained\n![x](missing.png)' }), () => { throw new Error('test parse failure') }]) {
      await assert.rejects(a.parse({ id, expected }, fail), /Incomplete|searchable|missing or unsafe|test parse/)
      assert.equal(a.get(id).version, expected)
    }
    await assert.rejects(a.parse({ id, expected }, () => {
      b.edit(id, expected, { threads: [{ id: 'late', blockId: 'p1-p1' }] })
      return result('new content')
    }), /version conflict/)
    assert.equal(a.read(id).threads[0].id, 'late')
    assert.equal(a.search({ query: 'Beta' }).matched, 1)
    assert.equal(a.search({ query: 'new' }).matched, 0)
  } finally { a.close(); b.close() }
  const dir = fresh()
  markLegacy(dir, 3)
  const old = openStore(dir)
  try { await assert.rejects(old.parse(paper, first), /requires storage-next/) } finally { old.close() }
})

function provider(reply, page = 1) {
  return { scope: { mode: 'pages', pageFrom: page, pageTo: page }, retries: 0, protocol: 'plain',
    model: { provider: 'fake', model: 'offline', extra: 'not persisted' },
    llm: { prepareCall: async () => ({ config: {}, async *stream() {
      yield { type: 'text-delta', text: await reply() }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }) } }
}

function pages() {
  const data = result('First paragraph.', 'Second paragraph.')
  data.contentList[1].page_idx = 1
  return data
}

test('saved scope, glossary, protocol and model reach the real translation planner', async () => {
  const store = openStore(fresh())
  try {
    const { id } = await store.parse(paper, pages)
    const model = { provider: 'offline', model: 'basic', reasoningEffort: 'low' }
    store.setPreference('settings', { translationPages: 1, translationProtocol: 'plain', translationModel: model }, 0)
    store.setPreference('glossary', { version: 1, entries: [{ source: 'paragraph', target: '自然段', createdAt: '' }] }, 0)
    const calls = []
    const outcome = await store.translate(id, { retries: 0, llm: { prepareCall: async config => ({ config, async *stream(request) {
      calls.push({ config, request })
      yield { type: 'text-delta', text: '第一自然段。' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }) } })
    assert.equal(outcome.written, 1)
    assert.equal(calls.length, 1)
    for (const [k,v] of Object.entries(model)) assert.equal(calls[0].config[k], v)
    assert.match(JSON.stringify(calls[0].request.system), /paragraph → 自然段/)
    assert.equal(store.read(id).translation.blocks[0].id, 'p1-p1')
  } finally { store.close() }
})

test('translate through real batch planning: page scope, stale retry, no-op, failures, recovery', async () => {
  const root = fresh(), store = openStore(root)
  let id
  try {
    const ref = await store.parse(paper, pages)
    id = ref.id
    store.edit(id, ref.version, { translations: [{ id: 'p1-p1', sourceHash: 'old', zh: '旧译', revision: 4 }] })
    store.snapshot()
    const fail = provider(() => { throw new Error('test model failure') })
    const failed = await store.translate(id, fail)
    assert.equal(failed.stats.failed, 1)
    assert.equal(failed.written, 0)
    assert.equal(store.read(id).translation.blocks[0].zh, '旧译')
    const done = await store.translate(id, provider(() => '第一段。'))
    assert.equal(done.stats.translated, 1)
    const skipped = await store.translate(id, fail)
    assert.equal(skipped.stats.batches, 0)
    assert.equal(skipped.version, done.version)
    const [row] = store.read(id).translation.blocks
    assert.deepEqual([row.zh, row.revision, row.model.extra], ['第一段。', 5, undefined])
    await assert.rejects(store.translate(id, { ...fail, scope: { mode: 'pages', pageFrom: 1 } }), /scope/)
    const queue = createStoreTranslationQueue(store, provider(() => '第二段。'))
    const receipt = await queue.enqueue('two', [{ id, scope: { mode: 'pages', pageFrom: 2, pageTo: 2 } }])
    assert.equal(receipt.completed, 1)
    assert.equal(store.search({ query: '第二段' }).matched, 0)
  } finally { store.close() }
  const copy = restoreStore(root, join(fresh(), 'copy'))
  try { assert.deepEqual(copy.read(id).translation.blocks.map(b => b.zh).sort(), ['第一段。', '第二段。'].sort()) } finally { copy.close() }
})

test('two writers merge different blocks, reject late conflicting results and never commit after cancel', async () => {
  const root = fresh(), a = openStore(root), b = openStore(root)
  try {
    const { id } = await a.parse(paper, pages)
    const result = await a.translate(id, provider(async () => {
      await b.translate(id, provider(() => '来自第二个窗口。', 2))
      return '来自第一个窗口。'
    }))
    assert.equal(result.written, 1)
    assert.equal(a.read(id).translation.blocks.length, 2)
    const redo = reply => a.translate(id, { ...provider(reply), translateAll: true })
    await assert.rejects(redo(async () => {
      await b.translate(id, { ...provider(() => '新译。'), translateAll: true })
      return '迟到的旧译。'
    }), /version conflict/)
    await assert.rejects(redo(async () => {
      await b.parse({ id, expected: b.get(id).version }, pages)
      return '迟到的旧译。'
    }), /Parse changed/)
    // The pack can be byte-identical across two consecutive reparses.
    await assert.rejects(redo(async () => {
      await b.parse({ id, expected: b.get(id).version }, pages)
      return '同内容旧任务。'
    }), /Parse changed/)
    const controller = new AbortController()
    const before = a.get(id).version
    await assert.rejects(a.translate(id, { ...provider(() => { controller.abort(); return '取消。' }),
      translateAll: true, signal: controller.signal }), /abort/i)
    assert.equal(a.get(id).version, before)
    assert.equal(a.read(id).translation.blocks.find(b => b.id === 'p1-p1').zh, '新译。')
  } finally { a.close(); b.close() }
})

test('identical repeats survive a no-op; ambiguous duplicates and changed figures do not inherit annotations', async () => {
  const store = openStore(fresh())
  const input = (byte, insert = false) => {
    const data = result(...(insert ? ['new'] : []), 'duplicate', 'duplicate', 'unchanged')
    data.contentList.push({ type: 'image', img_path: 'fig/a.jpg', image_caption: ['Figure 1'] })
    data.markdown += '\n\n![x](fig/a.jpg)\nFigure 1'
    data.images = [{ name: 'fig/a.jpg', bytes: Buffer.from([255, 216, 255, byte]) }]
    return data
  }
  try {
    const { id, version } = await store.parse(paper, () => input(1))
    const expected = store.edit(id, version, { threads: [{ id: 'a', blockId: 'p1-p1' }, { id: 'b', blockId: 'p1-f1' }] })
    const same = await store.parse({ id, expected }, () => input(1))
    assert.equal(same.kept, 4)
    const changed = await store.parse({ id, expected: same.version }, () => input(2, true))
    assert.equal(changed.kept, 1)
    const current = store.read(id)
    assert.equal(current.threads.length, 2)
    assert(!current.blocks.some(b => current.threads.some(t => b.id === t.blockId)))
    assert.equal(store.image(id, 'fig/a.jpg').bytes.at(-1), 2)
  } finally { store.close() }
})

test('reparsing a layered paper preserves baseline translations, retired IDs and overlay independently', async () => {
  const store = openStore(fresh())
  const texts = Array.from({ length: 90 }, (_, i) => `paragraph ${i} ` + 'x'.repeat(140))
  try {
    const initial = result(...texts)
    const ref = store.add({ ...paper, content: initial.contentList, markdown: '', translation: { blocks: [
      { id: 'p1-p1', zh: texts[0] }, { id: 'p1-p2', zh: '旧基线' }, { id: 'p1-p91', zh: '孤立' },
    ] } })
    const expected = store.edit(ref.id, ref.version, { translations: [{ id: 'p1-p2', zh: '已编辑' }] })
    await store.parse({ id: ref.id, expected }, () => result('new', ...texts))
    const full = store.read(ref.id)
    assert.equal(full.blocks[0].id, 'p1-p92')
    assert.equal(full.blocks[1].id, 'p1-p1')
    store.withReader(ref.id, reader => {
      assert.deepEqual(reader.blocks.map(b => b.id), full.blocks.map(b => b.id))
      assert.deepEqual(reader.translation(reader.blocks.slice(0, 3)).blocks.map(b => b.zh), [texts[0], '已编辑'])
    })
    assert.equal(store.verify().documents, 1)
  } finally { store.close() }
})
