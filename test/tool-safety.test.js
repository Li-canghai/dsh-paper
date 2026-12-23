import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createAnnotateTool } from '../lib/annotate-tool.js'
import { createBlockReader } from '../lib/block-cache.js'
import { createConcurrencyGate } from '../lib/concurrency-gate.js'
import { answerThread, appendThread, deleteThread, readDiscussionForWrite, writeDiscussion } from '../lib/discussion.js'
import { effectiveMetadata, updateMetadata } from '../lib/paper-metadata.js'
import { readDocumentManifest } from '../lib/portable.js'
import { createReadTool } from '../lib/read-tool.js'
import { sectionStats } from '../lib/section-audit.js'
import { addressedRange, findSection, slicePage, sliceText } from '../lib/slicing.js'
import { createLibraryTool, findCollection } from '../lib/library-tool.js'
import { publicPaperTool } from '../lib/tool-contract.js'
import { PaperRepository } from '../lib/storage.js'
import { identifyDocument } from '../lib/tool-identity.js'
import { publishedRuntimeDocument, tempRoot } from './helpers.mjs'

test('Unicode pagination covers the exact range and returns only intersecting block and page metadata', () => {
  const blocks = [
    { id: 'a', page: 1, type: 'para', sourceText: '😀中'.repeat(20000) },
    { id: 'b', page: 9, type: 'para', sourceText: 'tail' },
  ]
  let result = ''
  let offset = 0
  const first = slicePage(blocks, 0, 2)
  assert.deepEqual(first.blockIds, ['a'])
  assert.equal(first.pageTo, 1)
  for (;;) {
    const page = slicePage(blocks, 0, 2, offset)
    assert.equal(page.ok, true)
    result += page.text
    if (!page.truncated) break
    assert.ok(page.nextOffset > offset)
    offset = page.nextOffset
  }
  assert.equal(result, sliceText(blocks, 0, 2))
  assert.equal(slicePage(blocks, 0, 2, 1).code, 'INVALID_OFFSET')
  assert.equal(slicePage(blocks, 0, 2, -1).code, 'INVALID_OFFSET')
})

test('page bounds reflect the pages actually returned even when source blocks are out of page order', () => {
  const page = slicePage([{ id: 'a', type: 'para', sourceText: 'later', page: 7 },
    { id: 'b', type: 'para', sourceText: 'earlier', page: 2 }], 0, 2)
  assert.equal(page.pageFrom, 2)
  assert.equal(page.pageTo, 7)
})

test('notes preserve the orphan flag returned by the current reader', async () => {
  const tool = createReadTool({ papers: async () => [{ id: 'a'.repeat(64), pdfName: 'A.pdf' }],
    read: async () => ({ ok: true, threads: [{ id: 'thread', blockId: 'missing', question: 'old note', orphan: true }] }),
  })
  const result = await tool.execute({ action: 'notes', paper: 'A.pdf' })
  assert.equal(result.threads[0].orphan, true)
})

test('section title matching folds width, spaces and dash variants; ambiguous ids never pick one paper', () => {
  const blocks = [{ id: 'h', type: 'heading', level: 1, sourceText: 'A\u00a0Section – Full Width', page: 1 }]
  assert.equal(findSection(blocks, 'Ａ Section - Full Width').index, 0)
  const one = { id: 'abcabcab' + '1'.repeat(56), title: 'One' }
  const two = { id: 'abcabcab' + '2'.repeat(56), title: 'Two' }
  assert.equal(identifyDocument([one], 'abcabcab').document.id, one.id)
  assert.equal(identifyDocument([one, two], 'abcabcab').code, 'AMBIGUOUS_PAPER')
})

test('invalid block locators and mixed single-paper requests never silently choose a larger range or first paper', async () => {
  const blocks = [{ id: 'b', type: 'para', sourceText: 'one' }]
  assert.equal(addressedRange(blocks, { blockId: '' }).code, 'BLOCK_REQUIRED')
  assert.equal(addressedRange(blocks, { from: 'b' }).code, 'INVALID_RANGE')
  assert.equal(addressedRange(blocks, { blockId: 'b', from: 1 }).code, 'INVALID_RANGE')
  let writes = 0
  const tool = createLibraryTool({ view: async () => ({ items: [
    { documentId: 'a'.repeat(64), pdfName: 'A.pdf' }, { documentId: 'b'.repeat(64), pdfName: 'B.pdf' },
  ] }), run: async () => { writes += 1; return { ok: true } } })
  const result = await tool.execute({ action: 'rename', paper: 'A.pdf', papers: ['B.pdf'], name: 'changed' })
  assert.equal(result.ok, false)
  assert.equal(writes, 0)
  const unresolved = await tool.execute({ action: 'rename', paper: 'A.pdf', papers: ['Unknown.pdf'], name: 'changed' })
  assert.equal(unresolved.ok, false)
  assert.equal(writes, 0, 'a single-paper mutation must not run after only part of its addresses resolved')
})

test('read rejects selectors belonging to another action before reading a paper', async () => {
  let reads = 0
  const tool = createReadTool({ papers: async () => [{ id: 'a'.repeat(64), pdfName: 'Paper' }],
    read: async () => { reads += 1; return { ok: true, text: 'full paper' } },
  })
  for (const args of [
    { action: 'section', from: 100, to: 200 },
    { action: 'section', blockId: 'p1-h1' },
    { action: 'translation', fromBlock: 'p1-h1' },
    { action: 'outline', span: 2 },
    { action: 'blocks', section: 'Introduction' },
    { action: 'blocks', scope: 'self' },
    { action: 'notes', section: 'Introduction' },
    { action: 'section', papers: ['Another Paper'] },
    { action: 'section', scope: 'self' },
    { action: 'translation', scope: 'self' },
  ]) {
    const result = await tool.execute({ paper: 'Paper', ...args })
    assert.equal(result.ok, false, JSON.stringify(args))
    assert.equal(result.code, 'INVALID_ARGUMENTS')
  }
  assert.equal(reads, 0)
  assert.equal(addressedRange([], { span: 2 }).code, 'INVALID_RANGE')
  assert.equal(addressedRange([], { fromBlock: 'x', span: 2 }).code, 'INVALID_RANGE')
})

test('misspelled selectors cannot silently expand a request to the full paper', async () => {
  let reads = 0
  const tool = createReadTool({ papers: async () => [{ id: 'a'.repeat(64), pdfName: 'Paper' }],
    read: async () => { reads++; return { ok: true, text: 'full paper' } },
  })
  const result = await tool.execute({ action: 'section', paper: 'Paper', sectionTitle: 'Methods' })
  assert.equal(result.code, 'INVALID_ARGUMENTS')
  assert.equal(reads, 0)
})

test('outline sections are independent of optional character counts', () => {
  const blocks = [
    { id: 'title', type: 'heading', level: 1, sourceText: 'Paper' },
    { id: 'intro', type: 'heading', level: 2, sourceText: '1 Introduction' },
    { id: 'body', type: 'para', sourceText: '正文 😀' },
  ]
  const counted = sectionStats(blocks)
  const compact = sectionStats(blocks, { chars: false })
  assert.deepEqual(compact, counted.map(({ chars, ...section }) => section))
  // 🔴 `chars` 与 `section` 必须同口径：都从**标题之后**算，且都按阅读顺序切。
  // 这里没有 bbox，阅读顺序 = 数组顺序，于是 `chars` 就等于渲染标题之后那段正文的长度。
  assert.equal(counted[1].chars, sliceText(blocks, 1, 3).length)
  assert.equal(Object.hasOwn(compact[1], 'chars'), false)
})

test('duplicate section candidates accept bare ids and the displayed bracketed anchors', () => {
  const blocks = [
    { id: 'root', type: 'heading', level: 1, sourceText: 'Paper' },
    { id: 'first', type: 'heading', level: 2, sourceText: 'Shared Results' },
    { id: 'body-a', type: 'para', sourceText: 'First result.' },
    { id: 'between', type: 'heading', level: 2, sourceText: 'Other Example' },
    { id: 'body-between', type: 'para', sourceText: 'Another result.' },
    { id: 'second', type: 'heading', level: 2, sourceText: 'Shared Results' },
    { id: 'body-b', type: 'para', sourceText: 'Second result.' },
    { id: 'collision', type: 'heading', level: 2, sourceText: 'first' },
    { id: 'body-collision', type: 'para', sourceText: 'A title resembling another block id.' },
  ]
  const ambiguous = findSection(blocks, 'Shared Results')
  assert.equal(ambiguous.code, 'AMBIGUOUS_SECTION')
  assert.equal(ambiguous.candidates.length, 2)
  for (const candidate of ambiguous.candidates) {
    for (const reference of [candidate.blockId, 'b:' + candidate.blockId, '[b:' + candidate.blockId + ']',
      '[b:' + candidate.blockId + ' .. b:body-b]', '#' + candidate.ordinal]) {
      const range = findSection(blocks, reference)
      assert.equal(blocks[range.index]?.id, candidate.blockId, reference)
    }
  }
})

test('same-named collections require a full path instead of selecting the first one', () => {
  const library = { collections: [
    { id: 'left', name: 'Left', parentId: null }, { id: 'right', name: 'Right', parentId: null },
    { id: 'a', name: 'Common', parentId: 'left' }, { id: 'b', name: 'Common', parentId: 'right' },
  ] }
  assert.equal(findCollection(library, 'Common'), undefined)
  assert.equal(findCollection(library, 'Left / Common').id, 'a')
})

test('outline continuation progresses across a single emoji and page results expose a usable address without storage paths', async t => {
  const id = 'a'.repeat(64)
  const root = tempRoot(t)
  const tool = publicPaperTool(createReadTool({ papers: async () => [{ id, pdfName: 'Paper', markdownPath: join(root, 'paper.md') }],
    read: async request => request.action === 'outline' ? { ok: true, text: '😀X' } : { ok: true, path: join(root, 'page.webp') },
  }), root)
  const first = await tool.execute({ action: 'outline', paper: id, maxChars: 1 })
  assert.equal(first.text, '😀')
  assert.equal(first.nextOffset, 2)
  const second = await tool.execute({ action: 'outline', paper: id, maxChars: 1, offset: first.nextOffset })
  assert.equal(second.text, 'X')
  for (const offset of [1, 4]) {
    const invalid = await tool.execute({ action: 'outline', paper: id, offset })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.code, 'INVALID_OFFSET')
  }
  const page = await tool.execute({ action: 'page', paper: id })
  assert.equal(page.path, undefined)
  assert.match(page.url, /^\/api\/dsh-paper\/page-image\?documentId=/)
  assert.ok(!JSON.stringify(page).includes(root))
})

test('notes and translations paginate without hiding entries past the first 200', async () => {
  const id = 'a'.repeat(64)
  const threads = Array.from({ length: 503 }, (_, index) => ({ id: 't' + index, blockId: 'b' + index, question: 'Q' + index }))
  const translation = threads.map(thread => ({ blockId: thread.blockId, zh: thread.question }))
  const tool = createReadTool({ papers: async () => [{ id, pdfName: 'Paper' }], read: async () => ({ ok: true, threads, translation }) })
  for (const action of ['notes', 'translation']) {
    const all = []
    let offset = 0
    for (;;) {
      const page = await tool.execute({ action, paper: id, offset })
      all.push(...(page.threads ?? page.translation ?? []))
      assert.equal(page.total, 503)
      if (!page.truncated) break
      offset = page.nextOffset
    }
    assert.equal(all.length, 503)
    assert.equal(new Set(all.map(row => row.blockId)).size, 503)
  }
})

test('block cache invalidates changed content and never treats a broken read as successful', async t => {
  const root = tempRoot(t)
  const path = join(root, 'content.json')
  const reader = createBlockReader({ maxEntries: 1, maxBytes: 10000 })
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'before', page_idx: 0 }]))
  const first = await reader(path)
  assert.equal((await reader(path)).blocks, first.blocks)
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'after!', page_idx: 0 }]))
  assert.equal((await reader(path)).blocks[0].sourceText, 'after!')
  await writeFile(path, '{')
  assert.notEqual((await reader(path)).notice, '')
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'recovered', page_idx: 0 }]))
  assert.equal((await reader(path)).blocks[0].sourceText, 'recovered')
})

test('shared annotation lock protects overlapping writes and corrupted annotations are never overwritten', async t => {
  const root = tempRoot(t)
  const path = join(root, 'discussion.json')
  const gate = createConcurrencyGate(1)
  let release
  let enter
  const entered = new Promise(resolve => { enter = resolve })
  const blocked = new Promise(resolve => { release = resolve })
  let reads = 0
  const tool = createAnnotateTool({
    findPaper: async () => ({ documentId: 'a'.repeat(64), document: {} }),
    pathOf: () => path,
    // 签名是 (documentId, operation)：这条用例测的是「并发写被串行化」，与锁内重取记录无关，
    // 所以把 fresh 传成 undefined，走 pathOfFresh 的退回分支。
    serialize: (documentId, operation) => gate.run(() => operation(undefined)),
    readPayload: async path => {
      reads += 1
      if (reads === 1) { enter(); await blocked }
      return readDiscussionForWrite(path)
    },
    writePayload: writeDiscussion, appendThread, answerThread, deleteThread,
  })
  const first = tool.execute({ paper: 'paper', text: 'first' })
  await entered
  const second = tool.execute({ paper: 'paper', text: 'second' })
  assert.equal(reads, 1)
  release()
  const results = await Promise.all([first, second])
  assert.ok(results.every(result => result.ok))
  assert.equal((await readDiscussionForWrite(path)).threads.length, 2)
  assert.equal((await tool.execute({ action: 'delete', paper: 'paper', threadId: results[0].written[0].id })).ok, true)
  assert.equal((await readDiscussionForWrite(path)).threads[0].question, 'second')
  await writeFile(path, '{broken notes')
  const invalid = await tool.execute({ paper: 'paper', text: 'must not replace existing data' })
  assert.equal(invalid.ok, false)
  assert.equal(await readFile(path, 'utf8'), '{broken notes')
})

test('metadata preserves unknown manifest fields, explicit clears and manifest authority after restart', async t => {
  const root = tempRoot(t)
  const repository = new PaperRepository(join(root, 'runtime'))
  const fixture = await publishedRuntimeDocument(root, repository, { markdown: '# Paper\nText' })
  const stored = (await repository.snapshot()).documents[fixture.documentId]
  await repository.writeArchivedDocument(stored)
  const path = join(fixture.assetsDir, 'paper.dsh-paper.json')
  const manifest = JSON.parse(await readFile(path, 'utf8'))
  manifest.external = { preserve: true }
  manifest.metadata.unknownFact = 'keep'
  await writeFile(path, JSON.stringify(manifest))
  await updateMetadata(repository, fixture.documentId, { publicationTitle: 'Journal', volume: '42', doi: '10.0000/fake' })
  await updateMetadata(repository, fixture.documentId, { doi: '' })
  assert.equal((await effectiveMetadata((await repository.snapshot()).documents[fixture.documentId])).bibliography.doi, '')
  const saved = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(saved.external, { preserve: true })
  assert.equal(saved.metadata.unknownFact, 'keep')
  await repository.update(state => { state.documents[fixture.documentId].bibliography.volume = 'stale' })
  const restarted = new PaperRepository(join(root, 'runtime'))
  await restarted.migratePortableDocuments()
  const fresh = (await restarted.snapshot()).documents[fixture.documentId]
  assert.equal(fresh.bibliography.volume, '42')
  assert.equal((await readDocumentManifest(fresh)).bibliography.volume, '42')
  const before = await readFile(path)
  await assert.rejects(updateMetadata(repository, fixture.documentId, { unknownField: 'no' }))
  assert.deepEqual(await readFile(path), before)
  await writeFile(path, '{broken manifest')
  await assert.rejects(updateMetadata(repository, fixture.documentId, { volume: 'no' }))
  assert.equal(await readFile(path, 'utf8'), '{broken manifest')
})

test('explicit author and year clears survive filename fallback, cold records and restart', async t => {
  const root = tempRoot(t)
  const repository = new PaperRepository(join(root, 'runtime'))
  const fixture = await publishedRuntimeDocument(root, repository, { pdfName: 'Synthetic Author - 2025 - Paper.pdf' })
  const id = fixture.documentId
  await repository.writeArchivedDocument((await repository.snapshot()).documents[id])
  assert.deepEqual((await effectiveMetadata((await repository.snapshot()).documents[id])).authors, ['Synthetic Author'])
  await updateMetadata(repository, id, { authors: [], year: '' })
  const assertCleared = async record => {
    const metadata = await effectiveMetadata(record)
    assert.deepEqual(metadata.authors, [])
    assert.equal(metadata.year, '')
    assert.equal(metadata.etal, false)
  }
  await assertCleared((await repository.snapshot()).documents[id])
  const restarted = new PaperRepository(join(root, 'runtime'))
  await restarted.migratePortableDocuments()
  await assertCleared((await restarted.snapshot()).documents[id])
  await restarted.update(state => { state.documents[id].hidden = true })
  await restarted.compact({ hiddenLimit: 0 })
  await assertCleared(await restarted.archivedDocument(id))
  await updateMetadata(restarted, id, { authors: ['Correct Author'], year: '2026' })
  const restored = await effectiveMetadata(await restarted.archivedDocument(id))
  assert.deepEqual(restored.authors, ['Correct Author'])
  assert.equal(restored.year, '2026')
})

test('block cache 的指纹能区分同大小的内容改写', async t => {
  const root = tempRoot(t)
  const path = join(root, 'content.json')
  const reader = createBlockReader({ maxEntries: 4, maxBytes: 100000 })
  // 两段长度完全相同的内容：stat 的 size 分不开，mtime 在同一刻度内也可能相同。
  // 这正是真实缺陷的触发条件——指纹若只取 stat 字段，这里会返回旧块列表。
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'aaaaaa', page_idx: 0 }]))
  assert.equal((await reader(path)).blocks[0].sourceText, 'aaaaaa')
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'bbbbbb', page_idx: 0 }]))
  assert.equal((await reader(path)).blocks[0].sourceText, 'bbbbbb')
})

test('block cache 未变时复用同一个冻结对象，变了就重解析', async t => {
  const root = tempRoot(t)
  const path = join(root, 'content.json')
  const reader = createBlockReader({ maxEntries: 4, maxBytes: 100000 })
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'same', page_idx: 0 }]))
  const first = await reader(path)
  const again = await reader(path)
  assert.equal(again.blocks, first.blocks)
  await writeFile(path, JSON.stringify([{ type: 'text', text: 'diff', page_idx: 0 }]))
  const third = await reader(path)
  assert.equal(third.blocks[0].sourceText, 'diff')
  assert.notEqual(third.blocks, first.blocks)
})
