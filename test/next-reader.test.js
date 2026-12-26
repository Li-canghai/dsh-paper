import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { openStore, restoreStore } from '../lib/next-store.js'
import { openPack } from '../lib/next-pack.js'
import { longPaper, markLegacy, measureReader, withTools } from '../scripts/bench-reader.mjs'

function fresh() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  return fs.mkdtempSync(join(tmp, 'reader-test-'))
}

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
