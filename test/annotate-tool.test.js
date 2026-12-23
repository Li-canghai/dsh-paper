import assert from 'node:assert/strict'
import test from 'node:test'

import { ANNOTATION_KINDS, HEAD_ANCHOR, MAX_ANNOTATION_BYTES, MAX_TARGETS, createAnnotateTool, planTargets } from '../lib/annotate-tool.js'

/**
 * Paper_annotate 的行为测试。
 *
 * 两条不变量是这组用例的重点：
 *   1. **校验全做完再动盘**：多段写回是一次落盘，某段超长时不能已经写了一半；
 *   2. **一次调用只写一次**：多段之间不各自落盘，否则中途失败会留下半套旁注。
 */

const ID = 'a'.repeat(64)
const PATH = 'C:\\lib\\a.discussion.json'

function harness(over = {}) {
  const writes = []
  const tool = createAnnotateTool({
    findPaper: async () => ({ documentId: ID, document: { id: ID, pdfName: 'a.pdf' } }),
    pathOf: () => PATH,
    readPayload: async () => ({ threads: [] }),
    writePayload: async (path, payload) => { writes.push({ path, payload }) },
    appendThread: (current, input) => {
      const existing = current.threads.find(thread => thread.blockId === input.blockId && thread.question === input.question)
      if (existing !== undefined) return { payload: current, added: false, thread: existing }
      const thread = { id: 't' + (current.threads.length + 1), blockId: input.blockId, question: input.question, answer: '', quote: input.quote }
      return { payload: { threads: [...current.threads, thread] }, added: true, thread }
    },
    answerThread: (current, input) => ({
      payload: { threads: current.threads.map(thread => (thread.id === input.id ? { ...thread, answer: input.answer } : thread)) },
      found: true,
      thread: null,
    }),
    ...over,
  })
  return { tool, writes }
}

test('planTargets 单条：blockId 缺省 head、kind 缺省 note', () => {
  const plan = planTargets({ text: '一句话结论' })
  assert.deepEqual(plan.items, [{ blockId: HEAD_ANCHOR, text: '一句话结论', kind: 'note', question: '', quote: '' }])
  assert.deepEqual(planTargets({ text: '  ' }), { items: [] }, '空内容不算写回，交给调用方报')
})

test('planTargets 多段：逐段校验，kind 缺省沿用外层', () => {
  const plan = planTargets({ kind: 'answer', targets: [{ blockId: 'b1', text: '甲' }, { blockId: 'b2', text: '乙', kind: 'note' }] })
  assert.deepEqual(plan.items.map(item => [item.blockId, item.kind]), [['b1', 'answer'], ['b2', 'note']])
})

test('planTargets 拒绝非法输入，且一条都不放行', () => {
  assert.match(planTargets({ kind: 'summary', text: 'x' }).error, /answer 或 note/)
  assert.match(planTargets({ text: 'x'.repeat(MAX_ANNOTATION_BYTES + 1) }).error, /太长/)
  assert.match(planTargets({ targets: [{ blockId: 'b1', text: '' }] }).error, /第 1 段的 text 不能为空/)
  assert.match(planTargets({ targets: [{ blockId: 'b1', text: 'x', kind: 'nope' }] }).error, /第 1 段的 kind/)
  const many = Array.from({ length: MAX_TARGETS + 1 }, (_, index) => ({ blockId: 'b' + index, text: 'x' }))
  assert.match(planTargets({ targets: many }).error, /最多写/)
  assert.deepEqual(ANNOTATION_KINDS, ['answer', 'note'])
})

test('写回成功后带回工作区文件夹：紧接着要更新 Thought.md 时不用再查一次', async () => {
  const { tool } = harness({
    findPaper: async () => ({ documentId: ID, document: { id: ID, pdfName: 'a.pdf', sourceDir: 'C:\\papers\\attention' } }),
  })
  const value = await tool.execute({ paper: 'a.pdf', text: '一句话结论' })
  assert.equal(value.ok, true)
  assert.equal(value.sourceDir, 'C:\\papers\\attention')

  // 没有绑定过文件夹的论文（arxiv 直入、旧记录）就省略这个键，而不是挂空串。
  const bare = harness()
  const plain = await bare.tool.execute({ paper: 'a.pdf', text: '一句话结论' })
  assert.equal('sourceDir' in plain, false)
})

test('写一条笔记：落到 head 之外要按 blockId 挂，且只写一次盘', async () => {
  const { tool, writes } = harness()
  const value = await tool.execute({ paper: 'a.pdf', blockId: 'b7', text: '这段是核心' })
  assert.equal(value.ok, true)
  assert.equal(value.documentId, ID)
  assert.equal(value.blockId, 'b7')
  assert.equal(value.kind, 'note')
  assert.deepEqual(value.written, [{ id: 't1', added: true, blockId: 'b7', kind: 'note' }])
  assert.match(value.notice, /第 b7 段旁边/)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, PATH)
  assert.equal(writes[0].payload.threads[0].blockId, 'b7')
})

test('写一条回答：没给 question 时用它自己兜底，并当场补上 answer', async () => {
  const { tool, writes } = harness()
  const value = await tool.execute({ paper: 'a.pdf', blockId: 'b2', kind: 'answer', text: '这句话的意思是 X' })
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'answer')
  const thread = writes[0].payload.threads[0]
  assert.equal(thread.question, '这句话的意思是 X', '没给 question 时用正文兜底，读者至少能看到上下文')
  assert.equal(thread.answer, '这句话的意思是 X', '回答在同一个动作里写上，不留待回答的空条')
})

test('一次写多段：所有段合并成一次落盘', async () => {
  const { tool, writes } = harness()
  const value = await tool.execute({
    paper: 'a.pdf',
    targets: [
      { blockId: 'b1', text: '结论一' },
      { blockId: 'b2', text: '结论二' },
      { blockId: HEAD_ANCHOR, text: '整篇小结' },
    ],
  })
  assert.equal(value.ok, true)
  assert.equal(writes.length, 1, '多段也只写一次盘')
  assert.equal(writes[0].payload.threads.length, 3)
  assert.deepEqual(value.written.map(row => row.blockId), ['b1', 'b2', HEAD_ANCHOR])
  assert.match(value.notice, /3 段旁边/)
})

test('定位失败、参数缺失、无正文都不写盘', async () => {
  const missing = harness({ findPaper: async () => ({ error: '「x」匹配到 2 篇论文' }) })
  const notFound = await missing.tool.execute({ paper: 'x', text: 'y' })
  assert.equal(notFound.ok, false)
  assert.match(notFound.notice, /匹配到 2 篇/)
  assert.equal(missing.writes.length, 0)

  const noPath = harness({ pathOf: () => '' })
  const nowhere = await noPath.tool.execute({ paper: 'a.pdf', text: 'y' })
  assert.equal(nowhere.ok, false)
  assert.match(nowhere.notice, /无处写回/)
  assert.equal(noPath.writes.length, 0)

  const idle = harness()
  const noPaper = await idle.tool.execute({ text: 'y' })
  assert.equal(noPaper.ok, false)
  assert.match(noPaper.notice, /需要 paper/)
  const noContent = await idle.tool.execute({ paper: 'a.pdf' })
  assert.equal(noContent.ok, false)
  assert.match(noContent.notice, /没有要写回的内容/)
  assert.equal(idle.writes.length, 0)
})


// 🔴 目录里印的是 `[b:p9-h1 .. …]`，照抄进 blockId 时必须折成裸 id —— 否则笔记挂在
// `b:p9-h1` 上，而正文标记只有 `<!-- b:p9-h1 -->`，这条边注永远不会被读到。
test('blockId 归一化：宿主注入的 b: 前缀会被折掉', async () => {
  const { tool, writes } = harness({ normalizeBlockId: value => String(value ?? '').trim().replace(/^b:/, '') })
  const value = await tool.execute({ paper: 'a.pdf', blockId: ' b:p9-h1 ', text: '这段是核心' })
  assert.equal(value.ok, true)
  assert.equal(value.blockId, 'p9-h1')
  assert.equal(writes[0].payload.threads[0].blockId, 'p9-h1')
})

// 不存在的块 id 以前照样落盘：笔记挂在没有标记的 id 上，正文与边注面板都看不到它。
test('块 id 不存在时拒绝写盘，head 仍然可用', async () => {
  const { tool, writes } = harness({ blockIdsOf: async () => ['b1', 'b2'] })
  const missing = await tool.execute({ paper: 'a.pdf', blockId: 'p9-h1', text: 'x' })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /没有叫「p9-h1」的段落/)
  assert.match(missing.notice, /blockId="head"/)
  assert.equal(writes.length, 0, '一条都不写')

  const good = await tool.execute({ paper: 'a.pdf', blockId: 'b2', text: 'x' })
  assert.equal(good.ok, true)
  const head = await tool.execute({ paper: 'a.pdf', text: '整篇小结' })
  assert.equal(head.ok, true, '整篇锚点不是块 id，不能被存在性校验拦掉')
})

test('an unavailable block list rejects anchored writes while whole-paper notes remain available', async () => {
  const { tool, writes } = harness({ blockIdsOf: async () => null })
  const value = await tool.execute({ paper: 'a.pdf', blockId: 'p1-h1', text: 'x' })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'BLOCKS_UNAVAILABLE')
  assert.equal(writes.length, 0)
  assert.equal((await tool.execute({ paper: 'a.pdf', text: 'whole paper note' })).ok, true)
  assert.equal(writes.length, 1)
})

test('an explicitly empty targets array cannot fall back to writing the outer text', async () => {
  const { tool, writes } = harness()
  const result = await tool.execute({ paper: 'a.pdf', targets: [], text: 'outer text' })
  assert.equal(result.ok, false)
  assert.equal(writes.length, 0)
})
// 目录里抄来的 `#序号` 指的是**第几节**，不是块 id。`section` 认这个写法，
// `annotate` 却一路把它当块 id 校验，于是照着目录抄反而回「没有叫「#8」的段落」。
test('#序号 折成那一节的块 id；越界如实报错', async () => {
  const { tool, writes } = harness({
    blockIdsOf: async () => ['p1-h1', 'p2-h1', 'p3-h1'],
    headingIdsOf: async () => ['p1-h1', 'p2-h1', 'p3-h1'],
  })
  const second = await tool.execute({ paper: 'a.pdf', blockId: '#2', text: '这一节的结论' })
  assert.equal(second.ok, true)
  assert.equal(second.blockId, 'p2-h1')
  assert.equal(writes[0].payload.threads[0].blockId, 'p2-h1')

  const over = await tool.execute({ paper: 'a.pdf', blockId: '#9', text: 'x' })
  assert.equal(over.ok, false)
  assert.match(over.notice, /总共只有 3 节/)
})

test('落盘失败如实回报，不伪装成成功', async () => {
  const { tool } = harness({ writePayload: async () => { throw new Error('EACCES') } })
  const value = await tool.execute({ paper: 'a.pdf', text: 'y' })
  assert.equal(value.ok, false)
  assert.match(value.notice, /写回失败/)
  assert.match(value.notice, /EACCES/)
})
