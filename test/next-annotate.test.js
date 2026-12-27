import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { HEAD_ANCHOR, MAX_ANNOTATION_BYTES, MAX_TARGETS } from '../lib/annotate-tool.js'
import { apply } from '../lib/index.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { createNextTools } from '../lib/next-tools.js'

// Every case owns a fresh directory below the verified workspace .tmp; the evidence is kept.
function temp() {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  const info = fs.lstatSync(tmp)
  assert.ok(info.isDirectory() && !info.isSymbolicLink())
  assert.equal(relative(tmp, fs.realpathSync.native(tmp)), '')
  return fs.mkdtempSync(join(tmp, 'next-annotate-'))
}

function byId(threads) {
  return new Map(threads.map(thread => [thread.id, thread]))
}

// Public notes view intentionally omits internal mark ids and empty optional fields.
function assertKeptMark(mark, label = '') {
  assert.equal(mark.blockId, 'p1-p1', label)
  assert.equal(mark.quote, 'memory', label)
  assert.equal(mark.note, 'keep this user mark', label)
  assert.equal(mark.anchor, 'exact', label)
}

// Four blocks, two visible sections, a kept mark and pre-existing threads with extension fields.
function fixture(name, { sourceDir, metadata: extraMetadata, ...over } = {}) {
  const metadata = { title: 'Insight ' + name, authors: ['A'], year: 2024 }
  if (sourceDir !== undefined) metadata.sourceDir = sourceDir
  const text1 = name + ' finds memory in retrieval. 中文检索。'
  const text2 = name + ' results confirm the finding.'
  return {
    pdfName: name + '.pdf',
    pdf: Buffer.from('%PDF-1.6 annotate fixture ' + name),
    metadata: { ...metadata, ...(extraMetadata ?? {}) },
    content: [
      { type: 'text', page_idx: 0, text_level: 1, text: '1 Methods' },
      { type: 'text', page_idx: 0, text: text1 },
      { type: 'text', page_idx: 1, text_level: 1, text: '2 Results' },
      { type: 'text', page_idx: 1, text: text2 },
    ],
    markdown: [
      '<!-- b:p1-h1 -->\n# 1 Methods',
      '<!-- b:p1-p1 -->\n' + text1,
      '<!-- b:p2-h1 -->\n# 2 Results',
      '<!-- b:p2-p1 -->\n' + text2,
    ].join('\n\n'),
    translation: { schemaVersion: 1, blocks: [{ id: 'p1-p1', zh: '第一段译文' }] },
    marks: [{ id: name + '-mark', blockId: 'p1-p1', quote: 'memory', note: 'keep this user mark' }],
    threads: [
      { id: name + '-saved', blockId: 'p1-p1', quote: 'memory', question: 'What was saved?',
        answer: 'Keep this answer.', status: 'answered', createdAt: '2025-01-01T00:00:00.000Z',
        answeredAt: '2025-01-02T00:00:00.000Z', extra: { untouched: true } },
      { id: name + '-orphan', blockId: 'old-p9', question: 'Old question?', extra: { keep: [1, 2] } },
    ],
    ...over,
  }
}

function host() {
  const tools = new Map(), effects = []
  const ctx = {
    effect(setup) {
      const dispose = setup()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    inject(names, setup) {
      assert.deepEqual(names, ['tools'])
      setup({ tools: { register(tool) {
        assert.ok(!tools.has(tool.name))
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      } } })
    },
  }
  return {
    ctx, tools,
    async close() { for (const dispose of effects.splice(0).reverse()) await dispose() },
  }
}

test('apply: head and batched notes/answers round-trip through Paper_read, delete and survive reopen/recovery', async () => {
  const batch = temp(), root = join(batch, 'library'), runtimeDir = join(batch, 'legacy'), recoveredRoot = join(batch, 'recovered')
  let control = openStore(root), live = null, reopened = null, recovered = null
  try {
    const [alpha, beta] = control.addMany([
      fixture('Alpha', { sourceDir: 'C:/papers/alpha-folder' }),
      fixture('Beta'),
    ])
    const initialAlphaVersion = control.get(alpha.id).version
    const betaBefore = control.get(beta.id).version
    const initialAlphaThreads = control.read(alpha.id).threads
    const initialAlphaMarks = control.read(alpha.id).marks
    assert.equal(control.get(alpha.id).readable, true)
    assert.equal(initialAlphaThreads.length, 2)
    assert.deepEqual(initialAlphaThreads.map(t => t.id), ['Alpha-saved', 'Alpha-orphan'])

    live = host()
    await apply(live.ctx, { storageNextDir: root, runtimeDir })
    const annotate = args => live.tools.get('Paper_annotate').execute(args)
    const read = args => live.tools.get('Paper_read').execute(args)

    // Whole-paper head anchor, addressed by PDF stem; the workspace folder is returned on success.
    const head = await annotate({ paper: 'Alpha', text: 'Whole-paper synthesis.', quote: 'memory' })
    assert.equal(head.ok, true, head.notice)
    assert.equal(head.documentId, alpha.id)
    assert.equal(head.blockId, HEAD_ANCHOR)
    assert.equal(head.kind, 'note')
    assert.equal(head.sourceDir, 'C:/papers/alpha-folder')
    assert.deepEqual(head.written.map(({ added, blockId, kind }) => ({ added, blockId, kind })),
      [{ added: true, blockId: HEAD_ANCHOR, kind: 'note' }])
    assert.equal(typeof head.written[0].id, 'string')
    assert.ok(head.written[0].id.length > 0)
    assert.match(head.notice, /已把笔记写回第 head 段旁边/)
    assert.ok(control.get(alpha.id).version > initialAlphaVersion)
    assert.equal(control.get(beta.id).version, betaBefore)

    let notes = await read({ action: 'notes', paper: alpha.id })
    assert.equal(notes.ok, true, notes.notice)
    assert.equal(byId(notes.threads).size, 3)
    assert.equal(byId(notes.threads).get(head.written[0].id).blockId, HEAD_ANCHOR)
    assert.equal(byId(notes.threads).get(head.written[0].id).question, 'Whole-paper synthesis.')
    // Paper_read uses its compact read projection: empty optional fields are omitted, not null.
    assert.equal(byId(notes.threads).get(head.written[0].id).answer ?? '', '')
    assert.equal(byId(notes.threads).get(head.written[0].id).quote, 'memory')
    assert.equal(byId(notes.threads).get(head.written[0].id).status, 'pending')
    assert.equal(notes.marks.length, 1)
    assertKeptMark(notes.marks[0])

    // Title reference for another paper: no folder is injected when the stored value is empty.
    const betaHead = await annotate({ paper: 'Insight Beta', text: 'Beta synthesis.' })
    assert.equal(betaHead.ok, true, betaHead.notice)
    assert.equal(betaHead.documentId, beta.id)
    assert.equal(Object.hasOwn(betaHead, 'sourceDir'), false)
    assert.match(betaHead.notice, /已把笔记写回第 head 段旁边/)
    assert.equal(byId((await read({ action: 'notes', paper: beta.id })).threads).size, 3)
    assert.equal(byId((await read({ action: 'notes', paper: alpha.id })).threads).size, 3)

    // One mixed batch: section ordinal, b: prefix, fenced bracket form, full marker and default head.
    const mixed = await annotate({
      paper: '  ' + alpha.id.toUpperCase() + '  ', kind: 'answer',
      blockId: 'p9-p9', text: 'Outer blockId and text must be ignored when targets is present.',
      targets: [
        { blockId: '#1', kind: 'note', text: 'Section takeaway.', quote: 'Methods' },
        { blockId: 'b:p1-p1', question: 'Why memory?', text: 'Because retrieval.', quote: 'memory' },
        { blockId: '`[b:p2-h1]`', kind: 'note', text: 'Results takeaway.' },
        { blockId: '<!-- b:p2-p1 -->', kind: 'answer', text: 'A standalone answer.' },
        { text: 'Batch whole-paper answer.' },
      ],
    })
    assert.equal(mixed.ok, true, mixed.notice)
    assert.equal(mixed.documentId, alpha.id)
    assert.equal(mixed.blockId, 'p1-h1')
    assert.equal(mixed.kind, 'note')
    assert.deepEqual(mixed.written.map(row => row.blockId), ['p1-h1', 'p1-p1', 'p2-h1', 'p2-p1', 'head'])
    assert.deepEqual(mixed.written.map(row => row.kind), ['note', 'answer', 'note', 'answer', 'answer'])
    assert.ok(mixed.written.every(row => row.added === true))
    assert.equal(new Set(mixed.written.map(row => row.id)).size, 5)
    assert.match(mixed.notice, /已把笔记写回5 段旁边/)

    let raw = control.read(alpha.id)
    let stored = byId(raw.threads)
    assert.equal(raw.threads.length, 8)
    assert.deepEqual(raw.threads.slice(0, 2), initialAlphaThreads, 'existing threads and extension fields stay byte-equivalent')
    const section = stored.get(mixed.written[0].id)
    assert.equal(section.blockId, 'p1-h1')
    assert.equal(section.question, 'Section takeaway.')
    assert.equal(section.quote, 'Methods')
    assert.equal(section.answer, '')
    assert.equal(section.status, 'pending')
    assert.ok(section.createdAt.length > 0)
    const answer = stored.get(mixed.written[1].id)
    assert.equal(answer.blockId, 'p1-p1')
    assert.equal(answer.question, 'Why memory?')
    assert.equal(answer.answer, 'Because retrieval.')
    assert.equal(answer.quote, 'memory')
    assert.equal(answer.status, 'answered')
    assert.ok(answer.answeredAt.length > 0)
    const standalone = stored.get(mixed.written[3].id)
    assert.equal(standalone.question, 'A standalone answer.', 'an answer without question falls back to its own text')
    assert.equal(standalone.answer, 'A standalone answer.')
    assert.equal(standalone.status, 'answered')
    const whole = stored.get(mixed.written[4].id)
    assert.equal(whole.blockId, HEAD_ANCHOR)
    assert.equal(whole.question, 'Batch whole-paper answer.')
    assert.equal(whole.answer, 'Batch whole-paper answer.')
    assert.equal(whole.status, 'answered')

    notes = await read({ action: 'notes', paper: alpha.id })
    let projected = byId(notes.threads)
    assert.equal(projected.size, 8)
    assert.equal(projected.get(section.id).orphan ?? false, false)
    assert.equal(projected.get(answer.id).orphan ?? false, false)
    assert.equal(projected.get(answer.id).answer, 'Because retrieval.')
    assert.equal(projected.get(whole.id).blockId, HEAD_ANCHOR)
    assertKeptMark(notes.marks[0])

    // Same question after trim/case folding updates the existing answer; it does not add another thread.
    const follow = await annotate({ paper: 'Alpha', blockId: '[b:p1-p1]', kind: 'answer',
      question: '  why memory?  ', text: 'Because retrieval and recurrence.' })
    assert.equal(follow.ok, true, follow.notice)
    assert.equal(follow.blockId, 'p1-p1')
    assert.equal(follow.kind, 'answer')
    assert.deepEqual(follow.written.map(row => [row.id, row.added]), [[answer.id, false]])
    raw = control.read(alpha.id)
    assert.equal(raw.threads.length, 8)
    assert.deepEqual(raw.threads.slice(0, 2), initialAlphaThreads)
    const updated = byId(raw.threads).get(answer.id)
    assert.equal(updated.question, 'Why memory?')
    assert.equal(updated.answer, 'Because retrieval and recurrence.')
    assert.equal(updated.quote, 'memory')
    assert.equal(updated.status, 'answered')
    assert.ok(updated.answeredAt.length > 0)

    // The same note on the same block is idempotent too; an existing note's quote is not overwritten.
    const duplicate = await annotate({ paper: alpha.id, blockId: '#1', text: 'Section takeaway.', quote: 'Different quote.' })
    assert.equal(duplicate.ok, true, duplicate.notice)
    assert.equal(duplicate.blockId, 'p1-h1')
    assert.deepEqual(duplicate.written.map(row => [row.id, row.added, row.kind]), [[section.id, false, 'note']])
    raw = control.read(alpha.id)
    assert.equal(raw.threads.length, 8)
    assert.equal(byId(raw.threads).get(section.id).question, 'Section takeaway.')
    assert.equal(byId(raw.threads).get(section.id).quote, 'Methods')
    assert.deepEqual(raw.threads.slice(0, 2), initialAlphaThreads)

    // Delete one thread by trimmed id; every other thread, extension field and mark stays intact.
    const deletedId = mixed.written[2].id
    const beforeDelete = control.get(alpha.id).version
    const removed = await annotate({ action: 'delete', paper: 'Alpha.pdf', threadId: '  ' + deletedId + '  ' })
    assert.equal(removed.ok, true, removed.notice)
    assert.equal(removed.notice, '已删除这条边注。')
    assert.equal(removed.deletedId, deletedId)
    assert.equal(removed.documentId, alpha.id)
    assert.equal(removed.blockId, HEAD_ANCHOR)
    assert.equal(removed.kind, 'note')
    assert.ok(control.get(alpha.id).version > beforeDelete)
    raw = control.read(alpha.id)
    assert.equal(raw.threads.length, 7)
    assert.equal(byId(raw.threads).has(deletedId), false)
    assert.deepEqual(raw.threads.slice(0, 2), initialAlphaThreads)
    assert.deepEqual(raw.marks, initialAlphaMarks)
    const afterDeleteThreads = raw.threads
    const afterDeleteVersion = control.get(alpha.id).version
    notes = await read({ action: 'notes', paper: alpha.id })
    projected = byId(notes.threads)
    assert.equal(projected.size, 7)
    assert.equal(projected.has(deletedId), false)
    assert.equal(projected.get(head.written[0].id).question, 'Whole-paper synthesis.')
    assert.equal(projected.get(follow.written[0].id).answer, 'Because retrieval and recurrence.')
    assert.equal(notes.marks.length, 1)
    assertKeptMark(notes.marks[0])

    // Deleting an already absent id is an idempotent success and does not write a new version.
    const repeated = await annotate({ action: 'delete', paper: alpha.id, threadId: deletedId })
    assert.equal(repeated.ok, true, repeated.notice)
    assert.equal(repeated.notice, '这条边注已不存在。')
    assert.equal(repeated.deletedId, deletedId)
    assert.equal(control.get(alpha.id).version, afterDeleteVersion)
    assert.deepEqual(control.read(alpha.id).threads, afterDeleteThreads)

    await live.close()
    live = null
    const expectedAlphaThreads = control.read(alpha.id).threads
    const expectedAlphaMarks = control.read(alpha.id).marks
    const expectedBetaThreads = control.read(beta.id).threads
    assert.equal(expectedAlphaThreads.length, 7)
    assert.equal(expectedBetaThreads.length, 3)
    control.snapshot()
    control.close()
    control = null

    reopened = openStore(root)
    assert.deepEqual(reopened.read(alpha.id).threads, expectedAlphaThreads)
    assert.deepEqual(reopened.read(alpha.id).marks, expectedAlphaMarks)
    assert.deepEqual(reopened.read(beta.id).threads, expectedBetaThreads)
    assert.equal(reopened.verify().documents, 2)
    reopened.close()
    reopened = null

    recovered = restoreStore(root, recoveredRoot)
    assert.deepEqual(recovered.read(alpha.id).threads, expectedAlphaThreads)
    assert.deepEqual(recovered.read(alpha.id).marks, expectedAlphaMarks)
    assert.deepEqual(recovered.read(beta.id).threads, expectedBetaThreads)
    recovered.close()
    recovered = null

    // The real plugin entry reads the same live projection after reopening and after independent recovery.
    for (const [dir, label] of [[root, 'reopened'], [recoveredRoot, 'recovered']]) {
      const view = host()
      try {
        await apply(view.ctx, { storageNextDir: dir, runtimeDir })
        const annotateAgain = args => view.tools.get('Paper_annotate').execute(args)
        const reader = args => view.tools.get('Paper_read').execute(args)
        const alphaNotes = await reader({ action: 'notes', paper: alpha.id })
        assert.equal(alphaNotes.ok, true, label + ': ' + alphaNotes.notice)
        const seen = byId(alphaNotes.threads)
        assert.deepEqual([...seen.keys()].sort(), expectedAlphaThreads.map(thread => thread.id).sort(), label)
        assert.equal(seen.has(deletedId), false, label)
        assert.equal(seen.get(section.id).question, 'Section takeaway.', label)
        assert.equal(seen.get(answer.id).answer, 'Because retrieval and recurrence.', label)
        assert.equal(seen.get(head.written[0].id).blockId, HEAD_ANCHOR, label)
        assert.equal(alphaNotes.marks.length, 1, label)
        assertKeptMark(alphaNotes.marks[0], label)
        const betaNotes = await reader({ action: 'notes', paper: beta.id })
        assert.equal(betaNotes.ok, true, label + ': ' + betaNotes.notice)
        assert.deepEqual([...byId(betaNotes.threads).keys()].sort(), expectedBetaThreads.map(thread => thread.id).sort(), label)
        const after = await annotateAgain({ paper: 'Alpha', blockId: 'p2-h1', text: 'Written after ' + label + '.' })
        assert.equal(after.ok, true, label + ': ' + after.notice)
        assert.equal(after.written[0].added, true, label)
        assert.equal(byId((await reader({ action: 'notes', paper: alpha.id })).threads).get(after.written[0].id).question,
          'Written after ' + label + '.', label)
      } finally { await view.close() }
    }
  } finally {
    if (live) await live.close()
    for (const client of [control, reopened, recovered]) { try { client?.close() } catch {} }
  }
})

test('invalid input, wrong anchors and ambiguous references never partially write', async () => {
  const batch = temp(), root = join(batch, 'library'), runtimeDir = join(batch, 'legacy')
  const store = openStore(root)
  let live = null
  try {
    const [alpha, beta] = store.addMany([fixture('Alpha'), fixture('Beta')])
    assert.equal(store.get(beta.id).title, 'Insight Beta')
    live = host()
    await apply(live.ctx, { storageNextDir: root, runtimeDir })
    const annotate = args => live.tools.get('Paper_annotate').execute(args)
    const unchanged = () => {
      const raw = store.read(alpha.id)
      return { version: store.get(alpha.id).version, threads: structuredClone(raw.threads), marks: structuredClone(raw.marks) }
    }
    const baseline = unchanged()
    async function reject(args, pattern, code) {
      const before = structuredClone(baseline)
      const result = await annotate(args)
      assert.equal(result.ok, false, 'expected rejection: ' + JSON.stringify(args).slice(0, 140))
      if (pattern !== undefined) assert.match(result.notice, pattern)
      if (code !== undefined) assert.equal(result.code, code)
      assert.deepEqual(unchanged(), before)
      return result
    }

    await reject({ text: 'x' }, /需要 paper/)
    await reject({ paper: '   ', text: 'x' }, /需要 paper/)
    await reject({ paper: alpha.id, action: 'edit', text: 'x' }, /action 必须是 add .* delete/, 'INVALID_ACTION')
    await reject({ paper: alpha.id, kind: 'summary', text: 'x' }, /answer 或 note/)
    await reject({ paper: alpha.id, text: ' \n\t ' }, /没有要写回的内容/)
    await reject({ paper: alpha.id, targets: [], text: 'outer text must not be used as a fallback' }, /targets 必须是非空数组/)

    const tooMany = Array.from({ length: MAX_TARGETS + 1 }, (_, index) => ({ blockId: 'p1-p1', text: 'item ' + index }))
    await reject({ paper: alpha.id, targets: tooMany }, new RegExp('一次最多写 ' + MAX_TARGETS + ' 段'))
    const typo = await reject({ paper: alpha.id, targets: [{ blockID: 'p1-p1', text: 'must not land on head' }] },
      /第 1 段不支持 blockID/)
    assert.match(typo.notice, /可用键：blockId/)
    await reject({ paper: alpha.id, targets: [{ blockId: 'p1-p1', text: 'valid first item' },
      { blockId: 'p1-p1', text: '   ' }] }, /第 2 段的 text 不能为空/)
    await reject({ paper: alpha.id, kind: 'note', targets: [{ blockId: 'p1-p1', text: 'valid first item' },
      { blockId: 'p1-p1', kind: 'summary', text: 'bad kind' }] }, /第 2 段的 kind 只能是 answer 或 note/)

    // UTF-8 bytes, not JS string length, enforce the per-field cap; equality is allowed below.
    const multibyteTooLong = '界'.repeat(Math.floor(MAX_ANNOTATION_BYTES / 3) + 1)
    assert.ok(multibyteTooLong.length < MAX_ANNOTATION_BYTES)
    await reject({ paper: alpha.id, text: multibyteTooLong }, /text 太长了/)
    await reject({ paper: alpha.id, targets: [{ blockId: 'p1-p1', text: 'x'.repeat(MAX_ANNOTATION_BYTES + 1) }] },
      /第 1 段太长了/)
    await reject({ paper: alpha.id, text: 'ok', quote: 'q'.repeat(MAX_ANNOTATION_BYTES + 1) }, /quote 太长了/)
    await reject({ paper: alpha.id, targets: [{ blockId: 'p1-p1', text: 'ok', question: 'q'.repeat(MAX_ANNOTATION_BYTES + 1) }] },
      /第 1 段的 question 太长了/)

    const missing = await reject({ paper: alpha.id, blockId: ' p9-p9 ', text: 'nowhere' }, /没有叫「p9-p9」的段落/)
    assert.equal(missing.documentId, alpha.id)
    assert.equal(missing.blockId, 'p9-p9')
    assert.equal(missing.kind, 'note')
    assert.match(missing.notice, /blockId="head"/)
    const prefixed = await reject({ paper: alpha.id, blockId: 'b:p8-p8', text: 'nowhere' }, /没有叫「p8-p8」的段落/)
    assert.equal(prefixed.documentId, alpha.id)
    assert.equal(prefixed.blockId, 'p8-p8')
    const partial = await reject({ paper: alpha.id, targets: [
      { blockId: 'p1-p1', text: 'would be valid' },
      { blockId: 'p9-p9', text: 'missing anchor' },
      { blockId: 'p8-p8', text: 'another missing anchor' },
      { text: 'head also must not be written' },
    ] }, /没有叫「p9-p9」的段落（另有 1 个同样不存在）/)
    assert.equal(partial.documentId, alpha.id)
    assert.equal(partial.blockId, 'p9-p9')
    assert.equal(partial.kind, 'note')
    const ordinal = await reject({ paper: alpha.id, blockId: '#3', text: 'bad ordinal' }, /总共只有 2 节，没有第 3 节/)
    assert.equal(ordinal.documentId, alpha.id)
    assert.equal(ordinal.blockId, '#3')
    assert.match(ordinal.notice, /Paper_read outline/)

    await reject({ action: 'delete', paper: alpha.id }, /delete 需要 threadId/, 'THREAD_REQUIRED')
    const ambiguous = await reject({ paper: 'Insight', text: 'x' }, /匹配到 2 篇论文/, 'AMBIGUOUS_PAPER')
    assert.equal(ambiguous.documentId, '')
    assert.equal(ambiguous.blockId, HEAD_ANCHOR)
    const unknown = await reject({ paper: 'No Such Paper', text: 'x' }, /找不到/, 'PAPER_NOT_FOUND')
    assert.equal(unknown.documentId, '')
    assert.equal(unknown.blockId, HEAD_ANCHOR)
    assert.equal(unknown.kind, 'note')
    assert.deepEqual(unchanged(), baseline)

    // Exact limits are accepted; only values above the limit are rejected.
    const exact = await annotate({ paper: alpha.id, blockId: 'p1-p1', kind: 'answer',
      question: 'q'.repeat(MAX_ANNOTATION_BYTES), quote: 'r'.repeat(MAX_ANNOTATION_BYTES), text: 'a'.repeat(MAX_ANNOTATION_BYTES) })
    assert.equal(exact.ok, true, exact.notice)
    const saved = byId(store.read(alpha.id).threads).get(exact.written[0].id)
    assert.equal(saved.question.length, MAX_ANNOTATION_BYTES)
    assert.equal(saved.quote.length, MAX_ANNOTATION_BYTES)
    assert.equal(saved.answer.length, MAX_ANNOTATION_BYTES)
    assert.equal(saved.status, 'answered')

    const betaBefore = store.read(beta.id).threads.length
    const twenty = await annotate({ paper: beta.id, targets: Array.from({ length: MAX_TARGETS }, (_, index) => ({ text: 'batch item ' + index })) })
    assert.equal(twenty.ok, true, twenty.notice)
    assert.equal(twenty.written.length, MAX_TARGETS)
    assert.ok(twenty.written.every(row => row.added === true && row.blockId === HEAD_ANCHOR && row.kind === 'note'))
    assert.match(twenty.notice, new RegExp(MAX_TARGETS + ' 段旁边'))
    assert.equal(store.read(beta.id).threads.length, betaBefore + MAX_TARGETS)
  } finally {
    if (live) await live.close()
    try { store.close() } catch {}
  }
})

test('a paper without readable content refuses whole-paper adds and deletes like the original tool', async () => {
  const batch = temp(), root = join(batch, 'library'), runtimeDir = join(batch, 'legacy')
  const store = openStore(root)
  let live = null
  try {
    const blank = store.add({ pdfName: 'Blank.pdf', pdf: Buffer.from('%PDF-1.6 blank annotate fixture'),
      metadata: { title: 'Blank Paper' }, content: [], markdown: '', translation: {} })
    assert.equal(store.get(blank.id).readable, false)
    const before = store.get(blank.id).version
    live = host()
    await apply(live.ctx, { storageNextDir: root, runtimeDir })
    const annotate = args => live.tools.get('Paper_annotate').execute(args)
    const added = await annotate({ paper: blank.id, text: 'cannot attach to unreadable paper' })
    assert.equal(added.ok, false)
    assert.match(added.notice, /没有可读的正文|没有可写.*位置|无处写回/)
    assert.equal(added.documentId, blank.id)
    const removed = await annotate({ action: 'delete', paper: blank.id, threadId: 'not-there' })
    assert.equal(removed.ok, false)
    assert.equal(removed.code, 'NO_CONTENT')
    assert.match(removed.notice, /没有可读的正文|没有可写.*位置|无处写回/)
    assert.equal(removed.documentId, blank.id)
    assert.equal(store.get(blank.id).version, before)
    assert.deepEqual(store.read(blank.id).threads, [])
    assert.deepEqual(store.read(blank.id).marks, [])
  } finally {
    if (live) await live.close()
    try { store.close() } catch {}
  }
})

test('duplicate or missing stored thread ids reject adds without replacing the stored payload', async () => {
  const batch = temp(), root = join(batch, 'library'), runtimeDir = join(batch, 'legacy')
  const store = openStore(root)
  let live = null
  try {
    const duplicate = store.add(fixture('Duplicate', { threads: [
      { id: 'same-id', blockId: 'p1-p1', question: 'first kept value', extra: { keep: 1 } },
      { id: 'same-id', blockId: 'p1-p1', question: 'second kept value', extra: { keep: 2 } },
    ] }))
    const missing = store.add(fixture('Missing', { threads: [
      { id: 'kept-id', blockId: 'p1-p1', question: 'valid sibling', extra: { keep: 3 } },
      { blockId: 'p1-p1', question: 'missing id value', extra: { keep: 4 } },
    ] }))
    const before = [duplicate.id, missing.id].map(id => ({
      id, version: store.get(id).version, threads: structuredClone(store.read(id).threads), marks: structuredClone(store.read(id).marks),
    }))
    live = host()
    await apply(live.ctx, { storageNextDir: root, runtimeDir })
    const annotate = args => live.tools.get('Paper_annotate').execute(args)
    for (const entry of before) {
      assert.equal(store.read(entry.id).threads.length, 2)
      const result = await annotate({ paper: entry.id, blockId: 'p1-p1', text: 'must not replace malformed threads' })
      assert.equal(result.ok, false)
      assert.match(result.notice, /写回失败/)
      assert.match(result.notice, /边注标识缺失或重复/)
      assert.equal(result.documentId, entry.id)
      assert.equal(store.get(entry.id).version, entry.version)
      assert.deepEqual(store.read(entry.id).threads, entry.threads)
      assert.deepEqual(store.read(entry.id).marks, entry.marks)
    }
  } finally {
    if (live) await live.close()
    try { store.close() } catch {}
  }
})

// Arm a write race without sleeping: the other connection commits after the tool's snapshot and before its write.
function racing(store, beforeWrite) {
  let armed = true
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === 'edit' || property === 'updateCatalog') {
        return (...args) => {
          if (armed) {
            armed = false
            beforeWrite()
          }
          return target[property](...args)
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function toolMap(store) {
  return Object.fromEntries(createNextTools(store, blocks => blocks).map(tool => [tool.name, tool]))
}

test('concurrent writers make stale adds and deletes fail, preserving both sides for a fresh retry', async () => {
  const root = join(temp(), 'library')
  const control = openStore(root), other = openStore(root)
  try {
    const { id } = control.add(fixture('Alpha'))
    const initial = control.read(id).threads
    assert.deepEqual(initial.map(t => t.id), ['Alpha-saved', 'Alpha-orphan'])

    const concurrent = { id: 'concurrent-answer', blockId: 'p1-p1', quote: 'memory', question: 'Another writer',
      answer: 'Preserve this answer.', status: 'answered', createdAt: '2026-01-01T00:00:00.000Z',
      answeredAt: '2026-01-01T00:00:01.000Z', extra: { writer: 'other' } }
    let injected = false, racedVersion
    const guarded = racing(control, () => {
      injected = true
      const current = other.read(id)
      other.edit(id, other.get(id).version, { threads: [...current.threads, concurrent] })
      racedVersion = other.get(id).version
    })
    const tools = toolMap(guarded)
    const stale = await tools.Paper_annotate.execute({ paper: id, blockId: 'p1-p1', text: 'Stale annotation must not persist.' })
    assert.equal(injected, true)
    assert.equal(stale.ok, false)
    assert.match(stale.notice, /写回失败/)
    assert.match(stale.notice, /conflict|冲突|版本/i)
    let raw = control.read(id).threads
    assert.equal(raw.length, initial.length + 1)
    assert.deepEqual(raw.slice(0, initial.length), initial)
    assert.deepEqual(raw.at(-1), concurrent)
    assert.equal(control.get(id).version, racedVersion)
    assert.equal(raw.some(thread => thread.question === 'Stale annotation must not persist.'), false)

    const retry = await tools.Paper_annotate.execute({ paper: id, blockId: 'p1-p1', kind: 'answer',
      question: 'Retry after conflict?', text: 'Fresh answer.' })
    assert.equal(retry.ok, true, retry.notice)
    assert.equal(retry.written.length, 1)
    assert.equal(retry.written[0].added, true)
    const retryId = retry.written[0].id
    raw = control.read(id).threads
    assert.equal(raw.length, initial.length + 2)
    assert.deepEqual(raw.slice(0, -1), [...initial, concurrent])
    assert.equal(raw.at(-1).id, retryId)
    assert.equal(raw.at(-1).blockId, 'p1-p1')
    assert.equal(raw.at(-1).question, 'Retry after conflict?')
    assert.equal(raw.at(-1).answer, 'Fresh answer.')
    assert.equal(raw.at(-1).status, 'answered')

    const beforeDelete = raw
    const deletionCompetitor = { id: 'concurrent-during-delete', blockId: 'p1-p1', quote: 'retrieval', question: 'Keep this too',
      answer: 'Still here.', status: 'answered', createdAt: '2026-02-01T00:00:00.000Z',
      answeredAt: '2026-02-01T00:00:01.000Z', extra: { writer: 'third' } }
    let armedDeletion = false, racedDeleteVersion
    const guardedDelete = racing(control, () => {
      armedDeletion = true
      const current = other.read(id)
      other.edit(id, other.get(id).version, { threads: [...current.threads, deletionCompetitor] })
      racedDeleteVersion = other.get(id).version
    })
    const deleteTools = toolMap(guardedDelete)
    let rejected = false
    try {
      const removed = await deleteTools.Paper_annotate.execute({ action: 'delete', paper: id, threadId: retryId })
      if (removed.ok === false) {
        rejected = true
        assert.match(removed.notice, /conflict|冲突|版本|写回失败/i)
      } else {
        assert.fail('a stale delete must not report success or overwrite the concurrent writer')
      }
    } catch (error) {
      rejected = true
      assert.match(String(error?.message ?? error), /conflict|冲突|版本/i)
    }
    assert.equal(armedDeletion, true)
    assert.equal(rejected, true)
    const finalThreads = control.read(id).threads
    assert.equal(finalThreads.length, beforeDelete.length + 1)
    assert.deepEqual(finalThreads.slice(0, -1), beforeDelete)
    assert.deepEqual(finalThreads.at(-1), deletionCompetitor)
    assert.equal(finalThreads.some(thread => thread.id === retryId), true)
    assert.equal(finalThreads.some(thread => thread.id === concurrent.id), true)
    assert.equal(control.get(id).version, racedDeleteVersion)
    assert.deepEqual(other.read(id).threads, finalThreads)
  } finally {
    try { other.close() } catch {}
    try { control.close() } catch {}
  }
})
