import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tempRoot } from './helpers.mjs'
import {
  DISCUSSION_SUFFIX,
  THREAD_ANSWERED,
  THREAD_PENDING,
  answerThread,
  appendThread,
  discussionPathOf,
  readDiscussion,
  resolveThreads,
  writeDiscussion,
} from '../lib/discussion.js'

const block = (id, sourceText = '') => ({ id, sourceText })
const para = (id, page, sourceText) => ({ id, page, type: 'para', sourceText })

/** 一条已经落盘的线程（绕过 appendThread，用来单独测读侧的口径）。 */
const stored = (overrides = {}) => ({
  id: 'thread-1',
  blockId: 'p1-p1',
  quote: '原话',
  question: '为什么？',
  answer: '',
  status: THREAD_PENDING,
  createdAt: '2026-01-01T00:00:00.000Z',
  answeredAt: '',
  ...overrides,
})

test('discussionPathOf：与 Markdown 同目录同主名，缺路径时为空串', () => {
  assert.equal(DISCUSSION_SUFFIX, '.discussion.json')
  assert.equal(
    discussionPathOf({ markdownPath: join('a', 'analysis', 'foo.md') }),
    join('a', 'analysis', 'foo.discussion.json'),
  )
  // 主名本身含点时只剥最后一个扩展名 —— "my.paper.md" 的主名是 "my.paper"。
  assert.equal(discussionPathOf({ markdownPath: join('a', 'my.paper.md') }), join('a', 'my.paper.discussion.json'))
  assert.equal(discussionPathOf({}), '')
  assert.equal(discussionPathOf(null), '')
})

test('discussionPathOf：sidecar 相对路径必须先 hydrate 才推得出路径', () => {
  const root = tempRoot({ after: () => {} }, 'dsh-paper-discussion-path-')
  // state.documents 里存的是相对形态：artifact 记录 analysis/ 下的文件名，绝对路径由 pdfPath 推出。
  const document = {
    id: 'x',
    pdfPath: join(root, 'paper.pdf'),
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: 'analysis/paper.md',
      outlinePath: 'analysis/paper.outline.md',
      manifestPath: 'analysis/paper.dsh-paper.json',
    },
  }
  assert.equal(discussionPathOf(document), join(root, 'analysis', 'paper.discussion.json'))
})

// ---- 幂等（验收 1）----

test('appendThread：同一 (blockId, question) 重复写回不产生第二条', () => {
  const first = appendThread(null, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
  assert.equal(first.added, true)
  assert.equal(first.payload.threads.length, 1)
  const second = appendThread(first.payload, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
  assert.equal(second.added, false)
  assert.equal(second.payload.threads.length, 1)
  // 幂等命中时返回的 payload 就是入参本身（调用方据此判断"不必再写盘"）。
  assert.equal(second.payload, first.payload)
  assert.equal(second.thread.id, first.thread.id)
})

test('appendThread：命中与新建两条路径返回同一套字段，调用方不必分支', () => {
  const first = appendThread(null, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
  const second = appendThread(first.payload, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
  assert.deepEqual(Object.keys(second.thread).sort(), Object.keys(first.thread).sort())
  assert.deepEqual(second.thread, first.thread)
  // 幂等命中的返回也是收口过的视图：手改过的文件里多出来的字段不会漏给调用方。
  const messy = { threads: [{ ...stored(), extra: '不该漏出去' }] }
  assert.deepEqual(Object.keys(appendThread(messy, { blockId: 'p1-p1', question: '为什么？' }).thread).sort(),
    Object.keys(first.thread).sort())
})

test('appendThread：读盘 → 追加 → 写盘 → 再读盘，重复提问仍然只有一条', async t => {
  const root = tempRoot(t, 'dsh-paper-discussion-idempotent-')
  const path = join(root, 'analysis', 'paper.discussion.json')
  // 这是调用方真实会走的顺序：每次写回都从磁盘重新读，内存里不留上一轮的对象。
  for (let round = 0; round < 2; round += 1) {
    const current = await readDiscussion(path)
    const { payload, added } = appendThread(current, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
    if (added) await writeDiscussion(path, payload)
  }
  const stored = await readDiscussion(path)
  assert.equal(stored.threads.length, 1)
  assert.equal(stored.threads[0].question, '为什么？')
})

test('appendThread：归一化口径是 trim + 大小写折叠，中间空白不折叠', () => {
  const first = appendThread(null, { blockId: 'p1-p1', question: '  Why is it slow?  ' })
  // 首尾空白与大小写都不算不同的提问。
  assert.equal(appendThread(first.payload, { blockId: 'p1-p1', question: 'why is it slow?' }).added, false)
  assert.equal(appendThread(first.payload, { blockId: 'p1-p1', question: 'WHY IS IT SLOW?' }).added, false)
  // 中间空白算不同的提问 —— 合并两条不同的提问比多出一条更难挽回。
  assert.equal(appendThread(first.payload, { blockId: 'p1-p1', question: 'why  is it slow?' }).added, true)
  // 换个块就是另一条，哪怕问题一字不差。
  assert.equal(appendThread(first.payload, { blockId: 'p1-p2', question: 'why is it slow?' }).added, true)
})

test('appendThread：空问题（对整块提问）同样参与幂等判定', () => {
  const first = appendThread(null, { blockId: 'p1-p1', question: '' })
  assert.equal(first.added, true)
  assert.equal(first.thread.quote, '')
  assert.equal(appendThread(first.payload, { blockId: 'p1-p1' }).added, false)
})

test('appendThread：新线程带 pending / 空回答 / createdAt，落盘字段齐全', () => {
  const { thread } = appendThread(null, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
  assert.equal(thread.status, THREAD_PENDING)
  assert.equal(thread.answer, '')
  assert.equal(thread.answeredAt, '')
  assert.match(thread.createdAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(typeof thread.id, 'string')
  assert.ok(thread.id.length > 0)
})

test('appendThread：payload 为 null / 坏条目时不抛错，坏条目被跳过', () => {
  const messy = { schemaVersion: 1, threads: [null, 42, stored({ id: 'keep' })] }
  const { added, thread, payload } = appendThread(messy, { blockId: 'p2-p1', question: '新问题' })
  assert.equal(added, true)
  // 坏条目被跳过，留下的旧条目原样带上，新条目追加在末尾。
  assert.deepEqual(payload.threads.map(entry => entry.id), ['keep', thread.id])
  assert.equal(payload.schemaVersion, 1)
})

// ---- 回答写回 ----

test('answerThread：按 id 写回回答，状态转 answered 并记 answeredAt', () => {
  const appended = appendThread(null, { blockId: 'p1-p1', question: '为什么？' })
  const result = answerThread(appended.payload, { id: appended.thread.id, answer: '因为 X' })
  assert.equal(result.found, true)
  assert.equal(result.thread.answer, '因为 X')
  assert.equal(result.thread.status, THREAD_ANSWERED)
  assert.match(result.thread.answeredAt, /^\d{4}-\d{2}-\d{2}T/)
  // 其余字段原样保留，不被回答动作改掉。
  assert.equal(result.thread.blockId, 'p1-p1')
  assert.equal(result.thread.question, '为什么？')
  assert.equal(result.thread.createdAt, appended.thread.createdAt)
})

test('answerThread：找不到 id 时原样返回，不新建也不抛错', () => {
  const appended = appendThread(null, { blockId: 'p1-p1', question: '为什么？' })
  const result = answerThread(appended.payload, { id: 'not-there', answer: 'X' })
  assert.equal(result.found, false)
  assert.equal(result.thread, null)
  assert.equal(result.payload, appended.payload)
  assert.equal(answerThread(null, { id: 'x', answer: 'y' }).found, false)
})

test('answerThread：清空回答把状态打回 pending 并清掉 answeredAt', () => {
  const appended = appendThread(null, { blockId: 'p1-p1', question: '为什么？' })
  const answered = answerThread(appended.payload, { id: appended.thread.id, answer: '因为 X' })
  const cleared = answerThread(answered.payload, { id: appended.thread.id, answer: '' })
  assert.equal(cleared.thread.answer, '')
  assert.equal(cleared.thread.status, THREAD_PENDING)
  assert.equal(cleared.thread.answeredAt, '')
})

// ---- 锚点解析（验收 2）----

test('resolveThreads：按块顺序排序，同块内按写入顺序', () => {
  const payload = { threads: [
    stored({ id: 'c', blockId: 'p3-p1' }),
    stored({ id: 'a', blockId: 'p1-p1' }),
    stored({ id: 'b', blockId: 'p2-p1' }),
    stored({ id: 'a2', blockId: 'p1-p1' }),
  ] }
  const blocks = [para('p1-p1', 1, 'A'), para('p2-p1', 2, 'B'), para('p3-p1', 3, 'C')]
  assert.deepEqual(resolveThreads(payload, blocks).map(thread => thread.id), ['a', 'a2', 'b', 'c'])
})

test('resolveThreads：blockId 不在当前块列表里时不丢，标 orphan 并排在最后', () => {
  const payload = { threads: [
    stored({ id: 'gone', blockId: 'p9-p9' }),
    stored({ id: 'here', blockId: 'p1-p1' }),
  ] }
  const resolved = resolveThreads(payload, [para('p1-p1', 1, 'A')])
  assert.deepEqual(resolved.map(thread => thread.id), ['here', 'gone'])
  assert.equal(resolved[1].orphan, true)
  assert.equal(resolved[0].orphan, false)
  // 孤儿条目内容完整，只是位置未知 —— 用户的问题一个字都不能少。
  assert.equal(resolved[1].question, '为什么？')
  assert.equal(resolved[1].blockId, 'p9-p9')
})

test('resolveThreads：块列表为空 / 不是数组时全部是孤儿，而不是全部消失', () => {
  const payload = { threads: [stored({ id: 'a' }), stored({ id: 'b', blockId: 'p2-p1' })] }
  for (const blocks of [[], null, undefined, 'nope']) {
    const resolved = resolveThreads(payload, blocks)
    assert.equal(resolved.length, 2)
    assert.ok(resolved.every(thread => thread.orphan === true))
  }
})

test('resolveThreads：坏数据降级而不是抛错，字段类型不对退回默认值', () => {
  assert.deepEqual(resolveThreads(null, []), [])
  assert.deepEqual(resolveThreads({ threads: 'nope' }, []), [])
  assert.deepEqual(resolveThreads({ threads: [null, 42, 'x', []] }, []), [])
  const resolved = resolveThreads({ threads: [{ blockId: 7, question: null, answer: 3, status: 'wat' }] }, [])
  assert.deepEqual(resolved, [{
    id: '',
    blockId: '',
    quote: '',
    question: '',
    answer: '',
    status: THREAD_PENDING,
    createdAt: '',
    answeredAt: '',
    orphan: true,
  }])
})

test('resolveThreads：status 缺失时按有没有回答推导', () => {
  const payload = { threads: [
    stored({ id: 'answered', status: undefined, answer: '有' }),
    stored({ id: 'pending', status: undefined, answer: '' }),
    stored({ id: 'unknown-status', status: 'bogus', answer: '有' }),
  ] }
  const resolved = resolveThreads(payload, [para('p1-p1', 1, 'A')])
  assert.deepEqual(resolved.map(thread => thread.status), [THREAD_ANSWERED, THREAD_PENDING, THREAD_ANSWERED])
})

test('resolveThreads：是纯函数，不改入参', () => {
  const payload = { threads: [stored({ id: 'b', blockId: 'p2-p1' }), stored({ id: 'a', blockId: 'p1-p1' })] }
  const snapshot = JSON.stringify(payload)
  resolveThreads(payload, [para('p1-p1', 1, 'A'), para('p2-p1', 2, 'B')])
  assert.equal(JSON.stringify(payload), snapshot)
})

// ---- 读写与降级（验收 3）----

test('readDiscussion：文件缺失 / JSON 损坏 / 顶层不是对象，一律读作空且不抛错', async t => {
  const root = tempRoot(t, 'dsh-paper-discussion-read-')
  const missing = join(root, 'nope.discussion.json')
  assert.equal(await readDiscussion(missing), null)

  const broken = join(root, 'broken.discussion.json')
  await writeFile(broken, '{ 这不是 JSON', 'utf8')
  assert.equal(await readDiscussion(broken), null)

  // 顶层是数组 / 数字 / null / 空串：都不是"一个边注文件"，读作空。
  for (const [name, body] of [['array', '[1,2]'], ['number', '42'], ['null', 'null'], ['empty', '']]) {
    const file = join(root, name + '.discussion.json')
    await writeFile(file, body, 'utf8')
    assert.equal(await readDiscussion(file), null)
  }

  // 目录本身（EISDIR）同样降级。
  assert.equal(await readDiscussion(root), null)
})

test('readDiscussion：读回 writeDiscussion 落盘的内容，原样返回', async t => {
  const root = tempRoot(t, 'dsh-paper-discussion-roundtrip-')
  const path = join(root, 'analysis', 'paper.discussion.json')
  const appended = appendThread(null, { blockId: 'p1-p1', quote: '甲', question: '为什么？' })
  await writeDiscussion(path, appended.payload)
  const stored = await readDiscussion(path)
  assert.equal(stored.schemaVersion, 1)
  assert.equal(stored.threads.length, 1)
  assert.equal(stored.threads[0].id, appended.thread.id)
  assert.equal(stored.threads[0].status, THREAD_PENDING)
  // 落盘的是可读的缩进 JSON。
  assert.match(readFileSync(path, 'utf8'), /\n  "threads"/)
})

test('writeDiscussion：原子替换走 replaceStateFile，临时文件不留在论文目录里', async t => {
  const root = tempRoot(t, 'dsh-paper-discussion-atomic-')
  const dir = join(root, 'analysis')
  const path = join(dir, 'paper.discussion.json')
  const replaced = []
  const body = await writeDiscussion(path, { threads: [{ id: 'a', blockId: 'p1-p1', question: 'q' }] }, {
    replace: async (temporary, target) => {
      replaced.push({ temporary, target })
      // 替换前临时文件已经写全，目标文件还没出现 —— 这正是原子写要保证的次序。
      assert.match(readFileSync(temporary, 'utf8'), /"threads"/)
      assert.equal(target, path)
      await rm(temporary)
      await writeFile(path, '{"schemaVersion":1,"threads":[]}', 'utf8')
    },
  })
  assert.equal(replaced.length, 1)
  assert.equal(body.schemaVersion, 1)
  assert.deepEqual(await readdir(dir), ['paper.discussion.json'])
})

test('writeDiscussion：替换失败时清掉临时文件再抛，目标文件保持原样', async t => {
  const root = tempRoot(t, 'dsh-paper-discussion-failure-')
  const dir = join(root, 'analysis')
  const path = join(dir, 'paper.discussion.json')
  await mkdir(dir, { recursive: true })
  await writeFile(path, '{"schemaVersion":1,"threads":[{"id":"keep"}]}', 'utf8')
  await assert.rejects(
    () => writeDiscussion(path, { threads: [] }, { replace: async () => { throw new Error('EPERM 模拟') } }),
    /EPERM 模拟/,
  )
  assert.deepEqual(await readdir(dir), ['paper.discussion.json'])
  assert.equal((await readDiscussion(path)).threads[0].id, 'keep')
})

test('writeDiscussion：payload 不是对象 / threads 不是数组时按空写', async t => {
  const root = tempRoot(t, 'dsh-paper-discussion-empty-')
  const path = join(root, 'paper.discussion.json')
  assert.deepEqual((await writeDiscussion(path, null)).threads, [])
  assert.deepEqual((await writeDiscussion(path, { threads: 'nope' })).threads, [])
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { schemaVersion: 1, threads: [] })
})
