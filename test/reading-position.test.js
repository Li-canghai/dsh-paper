/**
 * 阅读位置（D163）：读到哪一段、下次打开回到哪，以及**滚动不能卡**。
 *
 * 四处风险，所以纯函数与真实组件渲染都跑：
 *   1. **判据**：正在读的那一段必须是「视口上沿之下第一个块」；量不出来时宁可判不出来，
 *      也不能编一个位置 —— 编出来的位置会把用户读到一半的地方覆盖成错的；
 *   2. **测量成本**：滚动事件每秒几十次，逐块量 rect 就是每帧几百次布局查询（用户实测报的
 *      卡顿）。所以是二分，次数必须钉在对数级；
 *   3. **落盘频率**：跨过一段边界就写一次盘是白花的钱（还要和 /open、重命名抢 item.json），
 *      去抖之后一次滑动只落一次；
 *   4. **续读**：块 id 还在就回到那一段（页码与 bbox 一并送给主栏原页）；块 id 不在了按旧格式的
 *      ratio 退回页码，**不硬跳**到一个不存在的块上。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient, mountPaperPanel, seedPaper, stubClientFetch } from './helpers.mjs'

const A = 'a'.repeat(64)
const settle = () => new Promise(resolve => setTimeout(resolve, 0))
/** 阅读位置是**去抖**落盘的（停下之后才写）。断言"写了"一律轮询等，别用固定 sleep 赌时序。 */
const waitForWrites = async (progressWrites, base, count, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs
  while (progressWrites().length - base < count && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
/** 断言"没写"时要等满一个去抖窗口：等不到只能说明还没轮到我等的那一下。 */
const settleProgress = () => new Promise(resolve => setTimeout(resolve, 700))

/** 递归收集树上满足条件的节点。 */
const findNodes = (node, predicate, found = []) => {
  if (node === null || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  for (const child of Array.isArray(node.children) ? node.children : []) findNodes(child, predicate, found)
  return found
}
/** 主结点的直接子结点里找类名（props.className 全等）。 */
const childOf = (tree, className) => tree.children.filter(Boolean).find(child => child?.props?.className === className)
const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
const readerSection = tree => main(tree).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')
const layoutOf = tree => childOf(readerSection(tree), 'paper-reader-layout')

/**
 * 一个假滚动容器：top 是容器上沿，rows 是 [blockId, bottom]（bottom 为屏幕坐标），
 * 文档顺序且**单调不减** —— 二分的前提，真实单列排布就是这个形状。
 *
 * counted 收每一次测量：钉「不是逐块量」要靠它。
 */
const scrollAreaOf = (rows, top = 0, counted = null) => ({
  getBoundingClientRect: () => ({ top }),
  querySelectorAll: () => rows.map(([id, bottom]) => ({
    getAttribute: () => id,
    getBoundingClientRect: () => {
      if (counted !== null) counted.calls += 1
      return { bottom }
    },
  })),
})

const para = (id, extra = {}) => ({ id, type: 'para', page: 1, sourceText: id + ' source', zh: id + ' 译文', ...extra })

/** 挂面板 → 走真实表单链路过一篇 → 用主栏「打开论文」的同一个动作进入阅读页。 */
async function openPaper(t, { blocks = [para('b1', { page: 1 }), para('b2', { page: 2 }), para('b3', { page: 3 })], progress = null } = {}) {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client } = loadClient(React, primitives)
  const calls = stubClientFetch(t, {
    '/state': () => ({
      documents: [{ id: A, pdfName: 'ax.pdf', pdfPath: 'C:\\p\\ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md', available: true }],
      jobs: [],
      selection: { documentIds: [A], desired: [], delivered: [], deliveredUnavailable: [] },
      progress: { total: 1, finished: 1, running: 0, pending: 0, blocked: 0, percent: 100 },
      queue: { pending: 0, running: 0 },
      mineru: { configured: true },
    }),
    '/library': () => ({
      library: { schemaVersion: 1, categories: [], sort: 'added' },
      items: [{ documentId: A, pdfName: 'ax.pdf', pdfPath: 'C:\\p\\ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md', available: true, item: { schemaVersion: 1, starred: false, pinned: false, status: 'reading', tags: [], added: '', lastOpened: null, progress, trashed: false, trashedAt: null } }],
      readStatuses: ['unread', 'reading', 'read'],
      sortModes: ['added'],
      maxCategories: 50,
    }),
    '/reader': () => ({
      document: { id: A, pdfName: 'ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md' },
      blocks,
      progress,
      marks: [],
      threads: [],
      usage: null,
      outlineText: '- 摘要',
      stats: { requested: blocks.length, translated: blocks.length, skipped: 0, failed: 0, batches: 1, images: 0 },
      notice: '',
    }),
    '/open': () => ({ opened: true, translation: {} }),
    '/selection': () => ({ selection: { documentIds: [A], desired: [], delivered: [] }, updated: 0, unchanged: 0, skipped: 0, failures: [] }),
    '/add': () => ({ document: { id: A } }),
  })
  const { render } = mountPaperPanel(client, React)
  await seedPaper(render, 'C:\\p\\seed.pdf')
  await settle()
  client.openPaperInPanel(A)
  await settle()
  const progressWrites = () => calls.filter(call => call.path === '/library' && call.body?.action === 'progress')
  return { client, render, calls, primitives, progressWrites }
}

// ---------- 纯函数：量（二分） ----------

test('topBlockOf：二分量出视口上沿那一段，次数是对数级不是逐块', () => {
  const { client } = loadClient(createReactStub())
  const counted = { calls: 0 }
  const rows = []
  for (let i = 0; i < 400; i += 1) rows.push(['b' + i, (i - 300) * 20 + 20])
  assert.equal(client.topBlockOf(scrollAreaOf(rows, 0, counted)), 'b300')
  // 🔴 逐块量 = 每帧 400 次布局查询（用户实测报的卡顿）；二分是 log2(400) ≈ 9 次。
  assert.ok(counted.calls <= 24, '一次定位只该做十几次测量，实测 ' + counted.calls)
  // 容器上沿不在 0：块的 bottom 是屏幕坐标，扣掉上沿之后 b1 已滚过去（80 < 100）、b2 跨过上沿。
  assert.equal(client.topBlockOf(scrollAreaOf([['b1', 80], ['b2', 180], ['b3', 500]], 100)), 'b2')
  // 判不出来（空渲染区 / 没有 DOM / 整块都在上沿之上）→ 空串，不编一个位置。
  assert.equal(client.topBlockOf(scrollAreaOf([], 0)), '')
  assert.equal(client.topBlockOf(scrollAreaOf([['b1', -5]], 0)), '')
  assert.equal(client.topBlockOf({}), '')
  assert.equal(client.topBlockOf(null), '')
  assert.equal(client.topBlockOf({ querySelectorAll: () => [{ getAttribute: () => 'b1' }] }), '', '节点量不出坐标')
})

// ---------- 纯函数：游标与进度 ----------

test('readingCursorOf：块 id + 渲染行 → 游标（带它所在的页）', () => {
  const { client } = loadClient(createReactStub())
  const rows = [{ id: 'b1', page: 1 }, { id: 'b2', page: 2 }, { id: 'b3', page: 3 }]
  assert.deepEqual(client.readingCursorOf('b2', rows), { block: 'b2', page: 2 })
  // 没有页码的块：游标照样记下（页码 null，progressOf 会退回主栏当前页）。
  assert.deepEqual(client.readingCursorOf('b9', [{ id: 'b9' }]), { block: 'b9', page: null })
  assert.deepEqual(client.readingCursorOf('b1', [{ id: 'b1', page: 'x' }]), { block: 'b1', page: null })
  // 判不出来：空 id / 不在这一篇里 / 空列表 / 坏数据 —— 一律 null，不抛。
  assert.equal(client.readingCursorOf('', rows), null)
  assert.equal(client.readingCursorOf('gone', rows), null)
  assert.equal(client.readingCursorOf('b1', []), null)
  assert.equal(client.readingCursorOf(null, rows), null)
  assert.equal(client.readingCursorOf('b1', null), null)
})

test('progressOf：有游标时按游标所在页，没有游标时退回主栏当前页', () => {
  const { client } = loadClient(createReactStub())
  // 游标在第 3 段、第 4 页（共 10 页）：比例说的是**同一处**。
  assert.deepEqual(client.progressOf({ block: 'b3', page: 4 }, 1, 10), { ratio: 0.4, block: 'b3' })
  // 没有游标：按主栏当前页（用户只在翻原页、还没在正文里读）。
  assert.deepEqual(client.progressOf(null, 3, 10), { ratio: 0.3, block: '' })
  // 游标没有页码 → 退回当前页，但 block 照记（段落比页码可靠）。
  assert.deepEqual(client.progressOf({ block: 'b3', page: null }, 3, 10), { ratio: 0.3, block: 'b3' })
  // 判定不出来 → null（这次不写），绝不编一个比例。
  assert.equal(client.progressOf(null, 0, 10), null)
  assert.equal(client.progressOf(null, 3, 0), null)
  assert.equal(client.progressOf(null, 'x', 10), null)
  assert.equal(client.progressOf({ block: 'b3', page: 4 }, 3, 'x'), null)
  // 页码越界封顶到 1。
  assert.deepEqual(client.progressOf(null, 12, 10), { ratio: 1, block: '' })
})

// ---------- 纯函数：续读 ----------

test('readerResumeOf：块 id 还在就回到那一段，页码与 bbox 一并带出去', () => {
  const { client } = loadClient(createReactStub())
  const blocks = [para('b1'), para('b2', { page: 2, bbox: [0, 10, 20, 30] }), para('b3', { page: 3 })]
  assert.deepEqual(
    client.readerResumeOf({ ratio: 0.4, block: 'b2' }, blocks),
    { blockId: 'b2', page: 2, bbox: [0, 10, 20, 30] },
  )
  // bbox 是**拷贝**：续读不该与原块共享同一个数组（主栏画框时改它不会污染块数据）。
  const source = [para('b9', { page: 1, bbox: [1, 2, 3, 4] })]
  const resumed = client.readerResumeOf({ ratio: 0.1, block: 'b9' }, source)
  assert.notEqual(resumed.bbox, source[0].bbox)
  // 块没有页码：位置照回到那一段，只是主栏不翻页（不编造页码）。
  assert.deepEqual(client.readerResumeOf({ ratio: 0.1, block: 'b1' }, [{ id: 'b1', type: 'para' }]), { blockId: 'b1', page: null, bbox: null })
})

test('readerResumeOf：块 id 对不上时退回按页码续读，而不是硬跳', () => {
  const { client } = loadClient(createReactStub())
  const blocks = [para('b1', { page: 1 }), para('b2', { page: 2 }), para('b3', { page: 4 })]
  // 重新解析换过一批 id：旧写侧存的就是 currentPage / last，四舍五入是它的逆运算。
  assert.deepEqual(client.readerResumeOf({ ratio: 0.25, block: 'gone' }, blocks), { blockId: '', page: 1, bbox: null })
  assert.deepEqual(client.readerResumeOf({ ratio: 0.5, block: 'gone' }, blocks), { blockId: '', page: 2, bbox: null })
  assert.deepEqual(client.readerResumeOf({ ratio: 1, block: 'gone' }, blocks), { blockId: '', page: 4, bbox: null })
  // 旧格式（只有 ratio、block 为空）走同一条。
  assert.deepEqual(client.readerResumeOf({ ratio: 0.5, block: '' }, blocks), { blockId: '', page: 2, bbox: null })
  // 页码越界（块列表变小了）收口到最后一页，不是回到第 0 页。
  assert.deepEqual(client.readerResumeOf({ ratio: 1, block: '' }, [para('b1', { page: 2 })]), { blockId: '', page: 2, bbox: null })
  // 判不出来：没读过、坏数据、块列表没有页码 —— 一律 null（回开头），不抛错。
  assert.equal(client.readerResumeOf(null, blocks), null)
  assert.equal(client.readerResumeOf('reading', blocks), null)
  assert.equal(client.readerResumeOf({ ratio: 0, block: '' }, blocks), null)
  assert.equal(client.readerResumeOf({ ratio: 'half', block: '' }, blocks), null)
  assert.equal(client.readerResumeOf({ ratio: 0.5, block: '' }, []), null)
  assert.equal(client.readerResumeOf({ ratio: 0.5, block: 'gone' }, [{ id: 'b1', type: 'para' }]), null)
  // 块在、但 ratio 是坏的：仍然回到那一段（块 id 比比例可靠）。
  assert.deepEqual(client.readerResumeOf({ ratio: 'x', block: 'b2' }, blocks), { blockId: 'b2', page: 2, bbox: null })
})

// ---------- 面板：打开时续读 ----------

test('打开一篇：按存下的阅读位置回到那一段，并把页码与 bbox 送给主栏原页', async t => {
  const { client, render, progressWrites } = await openPaper(t, {
    blocks: [para('b1', { page: 1 }), para('b2', { page: 2, bbox: [171, 99, 718, 138] }), para('b3', { page: 2 })],
    progress: { ratio: 0.5, block: 'b2', at: '2026-10-01T00:00:00.000Z' },
  })
  assert.deepEqual(client.bridgeSnapshot(), { documentId: A, page: 2, mode: 'reader', blockId: 'b2', bbox: [171, 99, 718, 138] })
  // 那一段同时是「当前段」：顶栏那排操作按钮一进来就指着它。
  const current = findNodes(readerSection(render()), node => node?.props?.['data-current'] === 'true')
  assert.deepEqual(current.map(node => node.props['data-block-id']), ['b2'])
  // 🔴 续读不能被「已打开」那条记账覆盖掉 —— 旧版无条件写比例、block 为空，
  // 那正是「下次打开又回到开头、进度也回退」的根因。
  assert.deepEqual(progressWrites(), [], '有续读位置时不写「已打开」')
})

test('打开一篇：只有旧格式的 ratio 时按页码续读', async t => {
  const { client, progressWrites } = await openPaper(t, {
    blocks: [para('b1', { page: 1 }), para('b2', { page: 2 }), para('b3', { page: 4 })],
    progress: { ratio: 0.5, block: '', at: '2026-10-01T00:00:00.000Z' },
  })
  assert.deepEqual(client.bridgeSnapshot(), { documentId: A, page: 2, mode: 'reader', blockId: '', bbox: null })
  assert.deepEqual(progressWrites(), [], '旧格式的续读同样不写「已打开」')
})

test('打开一篇：真没读过的新篇才记「已打开」，不编阅读位置', async t => {
  const { render, progressWrites } = await openPaper(t, {
    blocks: [para('b1', { page: 1 }), para('b2', { page: 3 })],
    progress: null,
  })
  assert.equal(progressWrites().length, 1)
  const written = progressWrites()[0].body
  assert.equal(written.documentId, A)
  // 页码口径保持原样（D118）：1 / 最后一页，block 空。
  assert.ok(Math.abs(written.ratio - 1 / 3) < 1e-9)
  assert.equal(written.block, '')
  const current = findNodes(readerSection(render()), node => node?.props?.['data-current'] === 'true')
  assert.deepEqual(current, [], '没读过就没有「当前段」')
})

// ---------- 面板：滚动时落库 ----------

test('进度落盘不经过 libraryAction：那条路会整块重渲染（滚动卡顿的根因）', () => {
  // 🔴 替身看不见"重渲染了多少"（它不跑 effect、也没有性能计数器），性能这类不变量只能按
  // client-css.test.js 的办法钉**源码**：进度必须直接打路由，绝不在那个会写面板状态的封装里。
  // libraryAction 会把宿主回执的条目 setLibrary 回去 → 阅读器那一半每次渲染都要把全篇再折一遍。
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const start = source.indexOf('const writeProgress = (documentId, payload) => {')
  assert.notEqual(start, -1, '找不到 writeProgress')
  const end = source.indexOf('const scheduleProgress', start)
  assert.notEqual(end, -1, '找不到 scheduleProgress')
  const body = source.slice(start, end)
  assert.match(body, /api\('\/library'/, '进度直接 POST /library')
  assert.ok(!body.includes('libraryAction'), '不得走 libraryAction —— 它会 setLibrary 整块重渲染阅读器')
})

test('正文滚动：停下之后把游标与页码写进 progress', async t => {
  const { render, progressWrites } = await openPaper(t)
  const layout = layoutOf(render())
  const base = progressWrites().length
  assert.equal(typeof layout.props.onScroll, 'function', '滚动区挂着阅读位置探针')
  assert.equal(typeof layout.props.ref, 'function', '滚动区同一个节点还兼着宽度探针')
  // b1 滚过去了、b2 跨过上沿（它在第 2 页，共 3 页）。
  layout.props.onScroll({ currentTarget: scrollAreaOf([['b1', -120], ['b2', 40], ['b3', 380]], 0) })
  assert.equal(progressWrites().length - base, 0, '滚动过程中不写盘（去抖）')
  await waitForWrites(progressWrites, base, 1)
  const writes = progressWrites().slice(base)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].body.block, 'b2')
  assert.ok(Math.abs(writes[0].body.ratio - 2 / 3) < 1e-9, '比例说的是**游标所在页**，不是滚动量')
})

test('正文滚动：一次滑动只落一次盘，写的是最后停下的那一段', async t => {
  const { render, progressWrites } = await openPaper(t)
  const layout = layoutOf(render())
  const base = progressWrites().length
  // 三帧跨了三段（真实的快速滑动就是这样），都发生在去抖窗口之内。
  layout.props.onScroll({ currentTarget: scrollAreaOf([['b1', -120], ['b2', 40], ['b3', 380]], 0) })
  layout.props.onScroll({ currentTarget: scrollAreaOf([['b1', -400], ['b2', -220], ['b3', 90]], 0) })
  layout.props.onScroll({ currentTarget: scrollAreaOf([['b1', -600], ['b2', -400], ['b3', -90]], 0) })
  await waitForWrites(progressWrites, base, 1)
  const writes = progressWrites().slice(base)
  assert.equal(writes.length, 1, '跨了三段也只写一次')
  assert.equal(writes[0].body.block, 'b3', '写的是最后那一段')
  assert.ok(Math.abs(writes[0].body.ratio - 1) < 1e-9)
})

test('正文滚动：同一段里滚来滚去不重复写盘', async t => {
  const { render, progressWrites } = await openPaper(t)
  const layout = layoutOf(render())
  const base = progressWrites().length
  const area = () => scrollAreaOf([['b1', -120], ['b2', 40], ['b3', 380]], 0)
  for (let i = 0; i < 5; i += 1) layout.props.onScroll({ currentTarget: area() })
  await waitForWrites(progressWrites, base, 1)
  assert.equal(progressWrites().length - base, 1)
  // 再滚一次同样的位置：**连定时器都不开**（键相同）。
  layout.props.onScroll({ currentTarget: area() })
  await settleProgress()
  assert.equal(progressWrites().length - base, 1, '位置没变就不再写')
})

test('正文滚动：量不出来时什么都不写（不编 0%）', async t => {
  const { render, progressWrites } = await openPaper(t)
  const layout = layoutOf(render())
  const base = progressWrites().length
  // 笔记档下正文被 CSS 收起 → 所有块都在上沿之上；空元素 / 没有 DOM 的替身同理。
  layout.props.onScroll({ currentTarget: scrollAreaOf([['b1', -10], ['b2', -10]], 0) })
  layout.props.onScroll({ currentTarget: { querySelectorAll: () => [] } })
  layout.props.onScroll({ currentTarget: { getBoundingClientRect: () => ({ top: 0 }) } })
  layout.props.onScroll({})
  layout.props.onScroll(undefined)
  await settleProgress()
  assert.deepEqual(progressWrites().slice(base), [])
})

test('正文滚动：以容器上沿为基准，滚过去的块是负数', async t => {
  const { render, progressWrites } = await openPaper(t)
  const layout = layoutOf(render())
  const base = progressWrites().length
  // 容器上沿在屏幕 300px 处：块的 bottom 是屏幕坐标，扣掉上沿之后只有 b2 跨过上沿。
  layout.props.onScroll({ currentTarget: scrollAreaOf([['b1', 280], ['b2', 340], ['b3', 700]], 300) })
  await waitForWrites(progressWrites, base, 1)
  assert.equal(progressWrites().length - base, 1)
  assert.equal(progressWrites()[base].body.block, 'b2')
})
