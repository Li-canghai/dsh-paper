/**
 * P6 阅读页：顶栏、正文排版、段操作条、jumpback 与引用跳转。
 *
 * 🔴 这一批全部来自对照 EasyRead 实物后写下的差距清单（docs/easyread-migration-tasks.md 的 P6 段）。
 * 风险集中在两处，所以纯函数与真实渲染都跑：
 *   1. **可见性**：目录抽屉 / 原页面板 / 字号面板 / 段操作条都是条件渲染的开关，
 *      默认都不出现 —— 一个默认展开的面板会把整个窄侧栏吃掉；
 *   2. **引用**：只认真实存在的编号。点了跳不到东西的链接比没有链接更坏。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient } from './helpers.mjs'

const A = 'a'.repeat(64)

const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')

const block = (id, extra = {}) => ({ id, type: 'para', page: 1, sourceText: 'See [12] and [7].', zh: '见 [12] 与 [7]。', ...extra })

test('referenceIndex:只收真的定义了编号的块,参考文献与公式各归各', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const index = client.referenceIndex([
    { id: 'r1', type: 'references', sourceText: '[12] Some Reference. Foo et al.' },
    { id: 'r2', type: 'references', sourceText: '[7] Another Reference.' },
    { id: 'm1', type: 'math', sourceText: 'x = y', math: { tex: 'x = y', tag: '4' } },
    { id: 'p1', type: 'para', sourceText: '正文里出现的 [99] 不是编号定义' },
  ])
  assert.equal(index.get('12').blockId, 'r1')
  assert.equal(index.get('12').kind, 'ref')
  assert.equal(index.get('7').blockId, 'r2')
  assert.equal(index.get('4').blockId, 'm1')
  assert.equal(index.get('4').kind, 'eq')
  // 🔴 正文段落里的 [99] **不建条目** —— 它不是编号定义，只是方括号。
  assert.equal(index.has('99'), false)
})

test('citedNumbersOf:去重、保序,且过滤掉全文没有的编号', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const index = client.referenceIndex([
    { id: 'r1', type: 'references', sourceText: '[12] ref' },
    { id: 'r2', type: 'references', sourceText: '[7] ref' },
  ])
  assert.deepEqual(client.citedNumbersOf(block('b1'), index), ['12', '7'])
  // 同一编号出现两次只算一次。
  assert.deepEqual(client.citedNumbersOf({ sourceText: '[12] [12] [7]', zh: '' }, index), ['12', '7'])
  // [99] 全文没有 → 不出现（点了跳不到东西）。
  assert.deepEqual(client.citedNumbersOf({ sourceText: 'See [99] only', zh: '' }, index), [])
  // 译文里也扫：用户读的是译文。
  assert.deepEqual(client.citedNumbersOf({ sourceText: '', zh: '见 [7]。' }, index), ['7'])
  // 坏入参不抛。
  assert.deepEqual(client.citedNumbersOf(null, index), [])
  assert.deepEqual(client.citedNumbersOf(block('b1'), null), [])
})

/** 挂载面板并进入阅读页（走库 → 详情 → 开始阅读三段）。 */
async function openReader(t, blocks, extra = {}) {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client } = loadClient(React, primitives)
  const { mountPaperPanel, stubClientFetch, seedPaper } = await import('./helpers.mjs')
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
      items: [{ documentId: A, pdfName: 'ax.pdf', pdfPath: 'C:\\p\\ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md', available: true, item: { schemaVersion: 1, starred: false, pinned: false, status: 'unread', tags: [], added: '', lastOpened: null, trashed: false, trashedAt: null } }],
      readStatuses: ['unread', 'reading', 'read'],
      sortModes: ['added'],
      maxCategories: 50,
    }),
    '/reader': () => ({
      document: { id: A, pdfName: 'ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md' },
      blocks,
      marks: extra.marks ?? [],
      threads: extra.threads ?? [],
      usage: null,
      outlineText: extra.outlineText ?? '- 摘要\n- 引言',
      stats: { requested: blocks.length, translated: 1, skipped: 0, failed: 0, batches: 1, images: 0 },
      notice: '',
    }),
    '/open': () => ({ opened: true, translation: {} }),
    // D176：注入 / 取消注入的应答可用 extra.selection 覆盖 —— 那条「结果有没有落到阅读页上」的用例靠它。
    // ⚠️ 展开顺序：`extra.selection` 里的 __status 是 stubClientFetch 的约定（见它的注释），
    // `...` 先展开、`__status` 后写回，后者才不会被展开出来的键盖掉。
    '/selection': () => ({ ...(extra.selection ?? { selection: { documentIds: [A], desired: [], delivered: [] }, updated: 0, unchanged: 0, skipped: 0, failures: [] }), ...(extra.selection?.__status === undefined ? {} : { __status: extra.selection.__status }) }),
    '/add': () => ({ document: { id: A } }),
  })
  const { render } = mountPaperPanel(client, React)
  await seedPaper(render, 'C:\\p\\seed.pdf')
  await new Promise(resolve => setImmediate(resolve))
  // 🔴 P7：文献库搬去主栏（D111）之后，面板里那条「库 → 详情 → 开始阅读」的路没了。
  // 改走主栏「打开论文」用的**同一个**动作 openPaperInPanel —— 测试不再绕一条生产已经删掉的路径。
  client.openPaperInPanel(A)
  await new Promise(resolve => setImmediate(resolve))
  const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
  const find = (tree, predicate) => {
    const found = []
    const walk = node => {
      if (node === null || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (predicate(node)) found.push(node)
      ;(node.children ?? []).forEach(walk)
    }
    walk(tree)
    return found
  }
  return { client, primitives, render, find, main, calls }
}

// ⚠️ 必须在 main 的**子节点**里找：main 自己也有 data-view（library/detail/reader），
// 直接对根找会命中 main 本身，于是拿到的「阅读器」其实是整个滚动区。
const readerSection = tree => main(tree).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')

test('顶栏按顺序显示目录、原文、译文、双语、笔记和唯一注入按钮', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  const head = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  const buttons = find(head, node => node?.type === 'button')
  // D183：档位是 PDF / 原文 / 译文 / 双语 / 笔记。
  // D196：三个排版按钮紧跟在档位之后、「并排」之前（读者裁定「放在笔记和并排之间」）。
  // 排版按钮的首个子节点是那个 Aa 字形（一个 span），其余按钮首子节点是纯文字。
  const label = node => (node.children[0] !== null && typeof node.children[0] === 'object' ? node.children[0].children[0] : node.children[0])
  assert.deepEqual(buttons.map(label),
    ['☰', 'PDF', '原文', '译文', '双语', '笔记', 'Aa', 'Aa', 'Aa', '并排', '注入'])
  assert.deepEqual(buttons.filter(node => node.props['aria-selected']).map(node => node.children[0]), ['译文'])
  // 并排是**动作**不是档位：它不该带 aria-selected，否则读者会以为当前就在那一档。
  assert.equal(buttons.filter(node => node.children[0] === '并排' && node.props['aria-selected']).length, 0)
  assert.equal(buttons.filter(node => node.props['aria-label'] === '目录').length, 1)
})
test('进度落盘:读到第几页就按页数记一次(D118)', async t => {
  const { render, calls } = await openReader(t, [block('b1', { page: 1 }), block('b2', { page: 4 })])
  // 打开一篇就已经落在了第 1 页：这次也算一次进度（不是"从没读过"）。
  const progress = calls.filter(call => call.path === '/library' && call.body?.action === 'progress')
  assert.equal(progress.length >= 1, true, '打开后要落一次进度')
  assert.deepEqual(progress[0].body, { documentId: A, action: 'progress', ratio: 0.25, block: '' }, '第 1 页 / 共 4 页')
  // 🔴 没有页码的块**不写**进度：编一个百分比会让「最近阅读」显示一个假的数。
  // 注意 block() 默认带 page:1，这里要显式抹掉才是"无页码"那一档。
  const blank = await openReader(t, [block('b1', { page: undefined })])
  assert.equal(blank.calls.filter(call => call.path === '/library' && call.body?.action === 'progress').length, 0, '无页码不写进度')
})

test('顶栏注入始终可用，整篇注入不依赖点击段落', async t => {
  const { render, find, calls } = await openReader(t, [block('b1')])
  const inject = find(readerSection(render()), node => node?.props?.className?.includes('paper-reader-inject'))[0]
  assert.ok(inject)
  await inject.props.onClick()
  const posted = calls.filter(call => call.path === '/selection')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].body.sessionId, 'session-1')
  assert.deepEqual(posted[0].body.documentIds, [A])
  assert.equal(posted[0].body.selected, true)
  assert.equal(calls.filter(call => call.path === '/select-ask').length, 0)
})
test('注入的结果落在阅读页自己的提示行里，不是被藏掉的文献库那一组（D176）', async t => {
  const { render, find } = await openReader(t, [block('b1')], {
    selection: { selection: { documentIds: [A], desired: [A], delivered: [] }, updated: 1, unchanged: 0, skipped: 0, failures: [] },
  })
  find(readerSection(render()), node => node?.props?.['data-block-id'] === 'b1')[0].props.onClick()
  const bar = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  const inject = bar.children.filter(Boolean).find(child => String(child.children?.[0]) === '注入')
  await inject.props.onClick()
  // 🔴 onClick 是 `() => void toggle()`：它当场返回 undefined，真正的请求还在微任务里飞。
  // 不等这一拍，setReaderNotice 还没跑，断言会看到一片空。
  await new Promise(resolve => setImmediate(resolve))
  // 🔴 用户报的「注入按钮点击无反应」有一半在这里:.paper-scroll 按 data-view 只留一组兄弟,
  // 阅读视图下文献库那一段整体 display:none。提示写在那里,点按钮的人一个字都看不到。
  // 🔴 按 role=status 认，不按类名：阅读页里笔记页也有一句无 role 的 .paper-notice（「还没有划线…」）。
  const notice = find(readerSection(render()), node => node?.props?.className === 'paper-notice' && node?.props?.role === 'status')
  assert.equal(notice.length, 1, '阅读页里要有且只有一条提示行')
  assert.equal(notice[0].props.role, 'status')
  assert.match(String(notice[0].children[0]), /已把 1 篇论文的章节目录排进下一轮/)
})

test('注入被宿主拒掉时，原因也落在阅读页的提示行里（D176）', async t => {
  const { render, find } = await openReader(t, [block('b1')], {
    selection: { selection: { documentIds: [A], desired: [], delivered: [] }, updated: 0, unchanged: 0, skipped: 1, failures: [{ documentId: A, pdfName: 'ax.pdf', error: 'Markdown 不存在或为空，不能注入' }] },
  })
  find(readerSection(render()), node => node?.props?.['data-block-id'] === 'b1')[0].props.onClick()
  const bar = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  await bar.children.filter(Boolean).find(child => String(child.children?.[0]) === '注入').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  // 🔴 按 role=status 认，不按类名：阅读页里笔记页也有一句无 role 的 .paper-notice（「还没有划线…」）。
  const notice = find(readerSection(render()), node => node?.props?.className === 'paper-notice' && node?.props?.role === 'status')
  assert.equal(notice.length, 1)
  assert.match(String(notice[0].children[0]), /没能注入的论文/)
  assert.match(String(notice[0].children[0]), /Markdown 不存在或为空/)
})

test('请求本身失败时，阅读页的提示行显示的是失败原因（D176）', async t => {
  const { render, find } = await openReader(t, [block('b1')], {
    selection: { __status: 500, error: '内部错误' },
  })
  find(readerSection(render()), node => node?.props?.['data-block-id'] === 'b1')[0].props.onClick()
  const bar = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  await bar.children.filter(Boolean).find(child => String(child.children?.[0]) === '注入').props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  // 🔴 按 role=status 认，不按类名：阅读页里笔记页也有一句无 role 的 .paper-notice（「还没有划线…」）。
  const notice = find(readerSection(render()), node => node?.props?.className === 'paper-notice' && node?.props?.role === 'status')
  assert.equal(notice.length, 1)
  assert.match(String(notice[0].children[0]), /内部错误/)
})


test('点正文段落不会增加顶栏操作或逐段原文', async t => {
  const { render, find } = await openReader(t, [block('b1'), block('b2')])
  find(readerSection(render()), node => node?.props?.['data-block-id'] === 'b2')[0].props.onClick()
  const head = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  const label = node => (node.children[0] !== null && typeof node.children[0] === 'object' ? node.children[0].children[0] : node.children[0])
  assert.deepEqual(find(head, node => node?.type === 'button').map(label),
    ['☰', 'PDF', '原文', '译文', '双语', '笔记', 'Aa', 'Aa', 'Aa', '并排', '注入'])
  assert.equal(find(readerSection(render()), node => node?.props?.['data-raw-for']).length, 0)
})

test('笔记面板点原话跳回正文并闪一下;orphan 的跳不了', async t => {
  // 🔴 EasyRead 的 jumpback（design.md:12）：「点批注跳回页面位置……点击跳回并闪一下」。
  const { render, find } = await openReader(t, [block('b1'), block('b2')], {
    marks: [
      { id: 'm1', blockId: 'b2', quote: '第二段的原话', color: 'yellow', note: '', anchor: 'exact', stale: false, orphan: false, offset: 0 },
      { id: 'm2', blockId: 'gone', quote: '找不到的原话', color: 'blue', note: '', anchor: 'orphan', stale: false, orphan: true, offset: -1 },
    ],
  })
  const panel = find(readerSection(render()), node => node?.props?.className === 'paper-notes')[0]
  // D135：笔记是顶栏三档之一，面板常驻展开 —— 不再有折叠头可点。
  const quotes = find(readerSection(render()), node => String(node?.props?.className ?? '').startsWith('paper-note-quote'))
  assert.equal(quotes.length, 2, '两条都列出来（orphan 也不丢）')
  const exact = quotes.find(node => node.props.disabled !== true)
  const orphan = quotes.find(node => node.props.disabled === true)
  assert.ok(exact, '对得上的那条可点')
  assert.ok(orphan, 'orphan 的那条不可点 —— 跳不到东西的按钮比没有按钮更坏')
  assert.match(String(orphan.props.title), /无法跳回/)
  exact.props.onClick()
  const flashed = find(readerSection(render()), node => node?.props?.['data-flash'] === 'true')
  assert.equal(flashed.length, 1, '跳过去并让它闪一下')
  assert.equal(flashed[0].props['data-block-id'], 'b2')
})

/**
 * 装一个内存版 localStorage。Node 里默认没有它，客户端半那三层兜底（不存在 / 不是 JSON /
 * 写不进去）只有真把它摆上才验得到。
 */
function withLocalStorage(t, seed = {}) {
  const store = new Map(Object.entries(seed))
  const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, String(value)) },
    },
  })
  t.after(() => {
    if (real === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', real)
  })
  return store
}

const TYPE_KEY = 'dsh-paper:reader-type'

/** 视图档位的存储键（D152）。 */
const PANE_KEY = 'dsh-paper:reader-pane'

/** 右栏正文那一层的内联排版变量（字号与行距就是从这儿下发到 CSS 的）。 */
const typeStyle = (render, find) => find(readerSection(render()),
  node => String(node?.props?.className ?? '').includes('paper-reader-layout'))[0].props.style


test('排版:旧格式 {size,height} 读成译文那套，原文那套用默认（D195 升级不丢）', async t => {
  // 拆包前存的就是这个形状。整块丢弃等于把读者调了半天的字号悄悄重置掉。
  withLocalStorage(t, { [TYPE_KEY]: JSON.stringify({ size: 22, height: 21 }) })
  const { render, find } = await openReader(t, [block('b1')])
  assert.equal(typeStyle(render, find)['--reader-zh-font-size'], '22px', '旧字段落在译文那套')
  assert.equal(typeStyle(render, find)['--reader-zh-line-height'], '2.1', '行距同理')
  assert.equal(typeStyle(render, find)['--reader-src-font-size'], '18px', '原文那套回到默认')
  assert.equal(typeStyle(render, find)['--reader-src-line-height'], '1.7', '行距同理')
})

test('排版:两套各自独立，新的分组格式读得出来（D195）', async t => {
  withLocalStorage(t, {
    [TYPE_KEY]: JSON.stringify({
      src: { size: 16, height: 15, family: 'sans' },
      zh: { size: 23, height: 22, family: 'kai' },
    }),
  })
  const { render, find } = await openReader(t, [block('b1')])
  const style = typeStyle(render, find)
  assert.equal(style['--reader-src-font-size'], '16px')
  assert.equal(style['--reader-zh-font-size'], '23px')
  assert.match(style['--reader-src-font-family'], /sans-serif/, '黑体那档落到无衬线栈')
  assert.match(style['--reader-zh-font-family'], /Kaiti|STKaiti|KaiTi/, '楷体那档落到楷体栈')
})

test('排版:存坏了的值退回默认,超界的夹回区间（D149）', async t => {
  // 不是数字 → 退回默认；超界 → 夹回区间（手改过的 localStorage 不该让正文变成 200px）。
  withLocalStorage(t, { [TYPE_KEY]: JSON.stringify({ size: 200, height: 'x' }) })
  const { render, find } = await openReader(t, [block('b1')])
  assert.equal(typeStyle(render, find)['--reader-zh-font-size'], '24px', '超过上限夹回 24')
  assert.equal(typeStyle(render, find)['--reader-zh-line-height'], '1.7', '不是数字退回默认')
})

test('排版:localStorage 里根本不是 JSON 也不该崩（D149）', async t => {
  withLocalStorage(t, { [TYPE_KEY]: '{ 不是 JSON' })
  const { render, find } = await openReader(t, [block('b1')])
  assert.equal(typeStyle(render, find)['--reader-zh-font-size'], '18px', '解析不了就退回默认')
  assert.equal(typeStyle(render, find)['--reader-src-font-size'], '18px', '两边都退回默认')
})

/** 顶栏里按 accessible name 取一个排版按钮。 */
const typeTrigger = (render, find, name) => find(readerSection(render()),
  node => String(node?.props?.className ?? '').includes('paper-type-trigger')
    && node?.props?.['aria-label'] === name)[0]

test('排版:默认三个按钮都关着，点开只开自己那个（D195 互斥）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  for (const name of ['字号', '行距', '字体']) {
    const trigger = typeTrigger(render, find, name)
    assert.ok(trigger, '要有「' + name + '」按钮')
    assert.equal(trigger.props['aria-expanded'], false, '默认都不展开')
  }
  // 默认一个弹层都没有：一个默认展开的面板会把窄侧栏吃掉。
  assert.equal(find(readerSection(render()), node => String(node?.props?.className ?? '').includes('paper-type-pop')).length, 0)
  typeTrigger(render, find, '字号').props.onClick()
  const opened = find(readerSection(render()), node => String(node?.props?.className ?? '').includes('paper-type-pop'))
  assert.equal(opened.length, 1, '点开之后有且只有一个弹层')
  assert.equal(typeTrigger(render, find, '字号').props['aria-expanded'], true)
  // 点另一个：换过去，不同时开两个。
  typeTrigger(render, find, '行距').props.onClick()
  assert.equal(find(readerSection(render()), node => String(node?.props?.className ?? '').includes('paper-type-pop')).length, 1,
    '互斥：点另一个要换过去，不是叠一层')
  assert.equal(typeTrigger(render, find, '字号').props['aria-expanded'], false, '前一个要收起来')
})

test('排版:改字号同时更新正文变量与 localStorage（D195）', async t => {
  const store = withLocalStorage(t, {})
  const { render, find } = await openReader(t, [block('b1')])
  typeTrigger(render, find, '字号').props.onClick()
  const range = find(readerSection(render()), node => node?.props?.type === 'range')[0]
  assert.ok(range, '字号弹层里要有一条滑杆')
  range.props.onChange({ target: { value: '21' } })
  assert.equal(typeStyle(render, find)['--reader-zh-font-size'], '21px', '正文变量要立刻跟着变')
  const saved = JSON.parse(store.get(TYPE_KEY))
  assert.equal(saved.zh.size, 21, '要落盘，否则刷新就丢')
  assert.ok(saved.src, '写的时候要把另一套一起写回去，不能把它抹掉')
})

test('排版:双语档多一个「原 / 译」切换，切了按钮改的是另一套（D195）', async t => {
  const store = withLocalStorage(t, {})
  const { render, find } = await openReader(t, [block('b1')])
  // 先切到双语档。
  find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === '双语')[0].props.onClick()
  const side = name => find(readerSection(render()),
    node => node?.props?.['aria-label'] === '改' + name + '那套排版')[0]
  assert.ok(side('原文'), '双语档要给出「原」这一侧')
  assert.ok(side('译文'), '双语档要给出「译」这一侧')
  side('原文').props.onClick()
  typeTrigger(render, find, '字号').props.onClick()
  find(readerSection(render()), node => node?.props?.type === 'range')[0].props.onChange({ target: { value: '20' } })
  assert.equal(typeStyle(render, find)['--reader-src-font-size'], '20px', '改的是原文那套')
  assert.equal(typeStyle(render, find)['--reader-zh-font-size'], '18px', '译文那套不受影响')
  assert.equal(JSON.parse(store.get(TYPE_KEY)).src.size, 20)
})

test('排版:「原 / 译」切换的滑块位置跟着走，不是永远停在「原」上（D199）', async t => {
  withLocalStorage(t, {})
  const { render, find } = await openReader(t, [block('b1')])
  find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === '双语')[0].props.onClick()
  const seg = () => find(readerSection(render()),
    node => String(node?.props?.className ?? '') === 'paper-seg paper-type-side')[0]
  const side = name => find(readerSection(render()),
    node => node?.props?.['aria-label'] === '改' + name + '那套排版')[0]

  // 🔴 分段控件的白块位置**只**由这两个变量决定：
  //   .paper-seg::before{ width: calc(... / var(--paper-seg-count)); transform: translateX(... * var(--paper-seg-index)) }
  // 只给 count 不给 index 时 index 取默认 0，白块永远停在「原」上 ——
  // 而「译」的文字照样变深（那走 aria-selected 的 color/font-weight），
  // 于是症状是「颜色变了，块还在原字上」（用户实测报过）。
  assert.equal(seg().props.style['--paper-seg-count'], '2', '两档')
  assert.equal(seg().props.style['--paper-seg-index'], '1', '默认落在译文那套')

  side('原文').props.onClick()
  assert.equal(side('原文').props['aria-selected'], true, '「原」选中')
  assert.equal(seg().props.style['--paper-seg-index'], '0', '白块要挪回「原」')

  side('译文').props.onClick()
  assert.equal(side('译文').props['aria-selected'], true, '「译」选中')
  assert.equal(seg().props.style['--paper-seg-index'], '1', '白块要挪到「译」——这条就是原来的 bug')
})

test('排版:原文档与译文档不给「原 / 译」切换（归属是确定的）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  // 默认落在译文档。
  assert.equal(find(readerSection(render()), node => String(node?.props?.['aria-label'] ?? '').startsWith('改')).length, 0,
    '译文档只有一个归属，不该给第二个选择')
})

test('displayInlineHtml:作者与单位那两行的上标不再以标签形式露出（D150）', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  // 逐字取自真实论文（2f4c0b4f…）的作者块与单位块 —— 混的是 Unicode 的 † 与 ‡。
  assert.equal(
    client.displayInlineHtml('Jinghao Luo<sup>2†</sup>, Yuchen Tian<sup>1†‡</sup>, Chuxue Cao<sup>3</sup>,'),
    'Jinghao Luo²†, Yuchen Tian¹†‡, Chuxue Cao³,',
  )
  assert.equal(
    client.displayInlineHtml('<sup>1</sup>Hong Kong Baptist University <sup>2</sup>South China Normal University'),
    '¹Hong Kong Baptist University ²South China Normal University',
  )
  // 下标同理；其余行内标记只脱壳，里面的文字留下。
  assert.equal(client.displayInlineHtml('H<sub>2</sub>O and <b>bold</b> and <i>italic</i>'), 'H₂O and bold and italic')
  // 带属性的 span 也要脱干净，不能把属性当文字留下。
  assert.equal(client.displayInlineHtml('<span class="x">字</span>'), '字')
  // 没有尖括号就原样返回：绝大多数块走这条路。
  assert.equal(client.displayInlineHtml('普通一段文字'), '普通一段文字')
})

test('displayInlineHtml:代码围栏与自动链接一概不动（D150）', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  // 围栏里是**逐字**要显示的内容（论文里贴 HTML 样例不罕见），改它就是改内容。
  const fenced = '```html\n<p>a<sup>2</sup></p>\n```'
  assert.equal(client.displayInlineHtml(fenced), fenced)
  // markdown 的自动链接是尖括号包 URL —— 把尖括号一律当标签会把链接吃掉。
  assert.equal(client.displayInlineHtml('见 <https://example.com/a>'), '见 <https://example.com/a>')
  assert.equal(client.displayInlineHtml(null), null, '坏入参原样返回，不抛')
})

test('displayInlineHtml:上/下标里的字母与符号还给句子,只有数字映射（D165）', async t => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  // 逐字取自实测那篇论文的正文块：MinerU 把单词里的字母判成了上标。屏幕上坏掉的是 i ——
  // 它恰好有 Unicode 上标码位 ⁱ(U+2071),而正文那套字体没有这个字形,浏览器回退到别的字体。
  const noisy = 'LLM-<sup>b</sup>ase<sup>d</sup> extractors w<sup>i</sup>t<sup>h</sup> <sup>f</sup>unct<sup>i</sup>on'
    + ' ca<sup>lli</sup>ng capa<sup>bili</sup>t<sup>i</sup>es, embedd<sup>i</sup>ngs and r<sup>i</sup>chness'
  const clean = client.displayInlineHtml(noisy)
  assert.equal(clean.includes('\u2071'), false, '词中的 i 不得再变成 ⁱ —— 用户截图报的就是它')
  assert.equal(clean, 'LLM-based extractors with function calling capabilities, embeddings and richness')
  // 真标记一点不能动:脚注编号与化学式里的**数字**照旧映射。
  assert.equal(client.displayInlineHtml('Neo4j<sup>1</sup> as the underlying graph'), 'Neo4j¹ as the underlying graph')
  assert.equal(client.displayInlineHtml('H<sub>2</sub>O'), 'H₂O', '夹在词中间的**数字**必须照旧映射')
  // 同类的还有**符号**:实测 38 处纯符号上下标全是词里的连字符,映射成 ₋ 只是换个怪字形。
  assert.equal(
    client.displayInlineHtml('grap<sub>h</sub><sub>-</sub>b<sub>ase</sub>d and mu<sub>l</sub>ti<sub>-</sub>h<sub>op</sub>'),
    'graph-based and multi-hop',
  )
  // 上标里的字母**一律**还给句子:真指数 `x<sup>n</sup>` 也显示成 `xn`(实测 174 处字母上标全是
  // 噪声,不做上下文猜测 —— 要恢复 ⁿ 得按邻居判,不能把 n/i 放回映射表)。
  assert.equal(client.displayInlineHtml('x<sup>n</sup> 与 2<sup>n</sup>'), 'xn 与 2n')
  // 同一个串折两遍必须同结果:/g 正则的 lastIndex 不得跨调用残留。
  assert.equal(client.displayInlineHtml(noisy), clean)
  // 光纯函数不够 —— 真症状在**屏幕上**:挂上阅读器,看交给 MarkdownText 的串。
  const view = await openReader(t, [block('b1', { sourceText: noisy, zh: noisy })])
  const texts = view.find(view.render(), node => node?.type === view.primitives.MarkdownText)
    .map(node => String(node.props.text))
  assert.ok(texts.length > 0, '正文要交给 MarkdownText 渲染')
  assert.equal(texts.some(value => value.includes('\u2071')), false, '交到屏幕上的串里不得有 ⁱ')
  assert.equal(texts.some(value => value.includes('with function calling capabilities')), true, '切碎的词复原成词')
})

test('正文交给渲染器之前已去掉行内 HTML（D150）', async t => {
  const { primitives, render, find } = await openReader(t, [
    block('b1', { sourceText: 'Jinghao Luo<sup>2†</sup>, Yuchen Tian<sup>1†‡</sup>', zh: '罗靖豪<sup>2†</sup>' }),
  ])
  const texts = find(render(), node => node?.type === primitives.MarkdownText).map(node => String(node.props.text))
  assert.ok(texts.length > 0, '正文要交给 MarkdownText 渲染')
  assert.equal(texts.some(value => value.includes('<sup>')), false, '交给渲染器的串里不能还有 sup 标签')
  assert.equal(texts.some(value => value.includes('罗靖豪²†')), true, '上标换成了可读字符')
})

/** 顶栏那个视图分段控件（译文 / 双语 / 笔记）：三项同排，当前档位由 aria-selected 表达。 */
const paneSelect = (render, find) => find(readerSection(render()), node => node?.props?.['aria-label'] === '阅读视图')[0]
const paneLabel = (render, find) => {
  const group = paneSelect(render, find)
  return String(find(group, node => node?.props?.['aria-selected'] === true)[0]?.children?.[0] ?? '')
}
/** 点那一档（分段控件，不再先展开下拉）。 */
const choosePane = (render, find, label) => {
  const group = paneSelect(render, find)
  find(group, node => node?.props?.role === 'tab' && String(node?.children?.[0] ?? '') === label)[0].props.onClick()
}

test('视图档位:选过就记住,重开按存着的档起（D152）', async t => {
  const store = withLocalStorage(t)
  const first = await openReader(t, [block('b1')])
  assert.equal(paneLabel(first.render, first.find), '译文', '默认是译文')
  choosePane(first.render, first.find, '双语')
  assert.deepEqual(JSON.parse(store.get(PANE_KEY)), { pane: 'bi' }, '选完立刻落盘')
  // 「换篇 / 重开」= 新的 React 替身 + 新的挂载，读的是同一份 localStorage。
  // 🔴 全局一份，不按论文分 —— 断言的就是这条。
  const again = await openReader(t, [block('b1')])
  assert.equal(paneLabel(again.render, again.find), '双语', '重开按存着的档起')
  choosePane(again.render, again.find, '原文')
  assert.deepEqual(JSON.parse(store.get(PANE_KEY)), { pane: 'src' })
  const source = await openReader(t, [block('b1')])
  assert.equal(paneLabel(source.render, source.find), '原文')
})

test('视图档位:存着认不出的档就退回译文（D152）', async t => {
  withLocalStorage(t, { PANE_KEY: JSON.stringify({ pane: 'nope' }) })
  const { render, find } = await openReader(t, [block('b1')])
  assert.equal(paneLabel(render, find), '译文', '认不出的档不能落进选择框（正文会按 zh 渲染、选择框却显示别的）')
})

test('目录抽屉:一行一个按钮,点它跳到那一节的块（T20）', async t => {
  const { render, find } = await openReader(t, [block('b1'), block('b2')], {
    outlineText: '- 摘要 [b:b1 .. b:b2]\n  - 引言 [b:b2 .. b:b2]',
  })
  find(readerSection(render()), node => node?.props?.['aria-label'] === '目录')[0].props.onClick()
  const items = () => find(readerSection(render()), node => String(node?.props?.className ?? '').startsWith('paper-drawer-item'))
  assert.equal(items().length, 2, '两条章节各出一行')
  assert.deepEqual(items().map(node => String(node.children?.[0])), ['摘要', '引言'])
  assert.equal(items()[0].props.type, 'button', '行本身就是按钮:键盘可达、有焦点环')
  assert.match(String(items()[0].props.title), /跳到 摘要/, '悬停要说明会跳到哪')
  // 层级只改缩进:二级那条往里收一档（6 + 1*12）。
  assert.equal(items()[0].props.style.paddingLeft, '6px')
  assert.equal(items()[1].props.style.paddingLeft, '18px')
  items()[1].props.onClick()
  const flashed = find(readerSection(render()), node => node?.props?.['data-flash'] === 'true')
  assert.equal(flashed.length, 1, '跳过去并闪一下')
  assert.equal(flashed[0].props['data-block-id'], 'b2', '落到行尾那个 startId 上,不是行首')
})

test('目录抽屉:没有块坐标的行画成文字,不长成按钮（T20）', async t => {
  // 降级路径（老产物 / 块列表缺失）的行没有 [b:…] 区间,点了跳不到任何地方 ——
  // 「跳不到东西的按钮比没有按钮更坏」,所以它们只能是文字。
  const { render, find } = await openReader(t, [block('b1')], {
    outlineText: '- 降级目录没有块坐标\n…目录已截断',
  })
  find(readerSection(render()), node => node?.props?.['aria-label'] === '目录')[0].props.onClick()
  assert.deepEqual(find(readerSection(render()), node => String(node?.props?.className ?? '').startsWith('paper-drawer-item')), [],
    '一行都不该是按钮')
  const notes = find(readerSection(render()), node => node?.props?.className === 'paper-drawer-note')
  assert.deepEqual(notes.map(node => String(node.children?.[0])), ['降级目录没有块坐标', '…目录已截断'])
})

test('目录抽屉:当前所在的那一节亮起来,别的节不亮（T20）', async t => {
  const { render, find } = await openReader(t, [block('b1'), block('b2')], {
    outlineText: '- 摘要 [b:b1 .. b:b1]\n- 引言 [b:b2 .. b:b2]',
  })
  find(readerSection(render()), node => node?.props?.['aria-label'] === '目录')[0].props.onClick()
  const items = () => find(readerSection(render()), node => String(node?.props?.className ?? '').startsWith('paper-drawer-item'))
  assert.deepEqual(items().map(node => node.props.className), ['paper-drawer-item', 'paper-drawer-item'],
    '还没进正文,没有哪一节算当前')
  items()[1].props.onClick()
  assert.equal(items()[1].props.className, 'paper-drawer-item active', '跳到的那一节亮起来')
  assert.equal(items()[0].props.className, 'paper-drawer-item', '别的节不亮 —— 高亮错一节比不亮更坏')
})

test('目录抽屉:这一篇没有章节树时给一句说明,不给空白（T20）', async t => {
  const { render, find } = await openReader(t, [block('b1')], { outlineText: '' })
  find(readerSection(render()), node => node?.props?.['aria-label'] === '目录')[0].props.onClick()
  const notes = find(readerSection(render()), node => node?.props?.className === 'paper-drawer-note')
  assert.deepEqual(notes.map(node => String(node.children?.[0])), ['（这一篇没有可用的章节树）'])
})

test('outlineEntries:缩进折层级、行尾区间读成块坐标、解析不出的当说明文字', () => {
  const { client } = loadClient(createReactStub(), createPrimitivesStub())
  const entries = client.outlineEntries([
    '- 摘要 [b:p1-h1 .. b:p1-p9]',
    '  - 子节 [b:p2-h2 .. b:p2-p4]',
    '- 降级目录没有块坐标',
    '…目录已截断',
    '',
  ].join('\n'))
  assert.deepEqual(entries.map(entry => [entry.label, entry.blockId, entry.depth, entry.note]), [
    ['摘要', 'p1-h1', 0, false],
    ['子节', 'p2-h2', 1, false],
    ['降级目录没有块坐标', '', 0, false],
    ['…目录已截断', '', 0, true],
  ], '空行丢掉;区间只认行尾那一段,不吞标题里的方括号')
  // tab 与空格同口径（编辑器里粘出来的目录两种缩进都有）。
  assert.equal(client.outlineEntries('\t- 一节 [b:a .. b:b]')[0].depth, 1)
  // 缩进封顶 6 档:深到没边的目录不该把行推到屏幕外。
  assert.equal(client.outlineEntries(' '.repeat(40) + '- 深 [b:a .. b:b]')[0].depth, 6)
  // 坏入参一律空数组,不抛。
  for (const value of [undefined, null, 42, {}, '']) assert.deepEqual(client.outlineEntries(value), [])
})

test('markScrollTarget:登记待滚动目标,已经落在这一段上就不登记', () => {
  const { client } = loadClient(createReactStub(), createPrimitivesStub())
  const node = (id, current) => ({
    getAttribute: name => (name === 'data-block-id' ? id : name === 'data-current' ? current : null),
  })
  const container = nodes => ({
    nodes,
    setAttribute(name, value) { this.attrs = { ...(this.attrs ?? {}), [name]: value } },
    querySelectorAll() { return this.nodes },
  })
  const fresh = container([node('b1', 'true'), node('b2', 'false')])
  assert.equal(client.markScrollTarget(fresh, 'b2'), true, '别的段上 → 要滚')
  assert.equal(fresh.attrs['data-scroll-target'], 'b2', '目标落到 DOM 上,后面那条 effect 才接得到')
  assert.equal(client.markScrollTarget(fresh, 'b1'), false, '已经在这一段上 → 不滚,免得把读者往下拽半屏')
  // 目标块这一轮还没渲染出来（正文正在换页）也照样登记:目标不丢,下一轮落到它身上。
  const empty = container([])
  assert.equal(client.markScrollTarget(empty, 'b9'), true)
  // 容器还没挂上时**照样登记**:宁可让目标多待一轮,也不要因为一次拿不到容器就把这次
  // 跳转整个丢掉(目录按钮只长在阅读视图里,生产上走到这里时容器已经在了)。
  assert.equal(client.markScrollTarget(null, 'b1'), true)
  assert.equal(client.markScrollTarget(container([]), ''), false, '块 id 是空串就没得跳')
})


test('排版控件:PDF 与笔记档整体不渲染，不是置灰（D196）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  const trigger = () => find(readerSection(render()),
    node => String(node?.props?.className ?? '').includes('paper-type-trigger'))
  // 默认落在译文档 —— 有。
  assert.equal(trigger().length, 3, '译文档要有三个排版按钮')
  // PDF 档 —— 没有。位图上的字由 PDF 自己排版，我们的字号一个都不作用于它，
  // 摆在那里就是个点了没反应的假控件。
  find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === 'PDF')[0].props.onClick()
  assert.equal(trigger().length, 0, 'PDF 档不该渲染排版控件')
  // 笔记档 —— 也没有。它是批注面板，不是正文。
  find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === '笔记')[0].props.onClick()
  assert.equal(trigger().length, 0, '笔记档不该渲染排版控件')
  // 回到原文档 —— 又有了。
  find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === '原文')[0].props.onClick()
  assert.equal(trigger().length, 3, '原文档要恢复三个排版按钮')
})

test('排版控件:滑杆弹层在顶栏行里，字体浮层交给宿主的 Menu（D196 / D198）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  // 🔴 一次渲染一棵树，三种节点都从这棵树上取。每次 render() 都是一棵新树，
  // 跨树比节点身份恒为假 —— 那是测试写错，不是产品错。
  const tree = () => {
    const root = readerSection(render())
    const head = find(root, node => node?.props?.className === 'paper-reader-head')[0]
    const holder = head.children.find(child => String(child?.props?.className ?? '') === 'paper-type-row-holder')
    return { head, holder }
  }

  // 字号：自己画的那张滑杆卡，仍然挂在**顶栏这一行**上，不跟按钮走。
  // 🔴 挂在按钮上时，锚左沿则最右那个越界、锚右沿则最左那个越界（实测 300px 侧栏两难）。
  typeTrigger(render, find, '字号').props.onClick()
  const a = tree()
  assert.ok(a.holder, '按钮与弹层要包在 paper-type-row-holder 里')
  const pop = find(a.head, node => String(node?.props?.className ?? '').includes('paper-type-pop'))[0]
  assert.ok(pop, '滑杆卡要在顶栏里')
  assert.equal(find(a.holder, node => node === pop).length, 1, '滑杆卡要在这个 holder 里，跟着整行定位')

  // 字体：选项列表不是自己画的卡，交给宿主的 Menu（D198）。它 portal 到 document.body，
  // 于是侧栏多窄都裁不到 —— 这正是「都看不到了」那个溢出问题的根治。
  typeTrigger(render, find, '字体').props.onClick()
  const b = tree()
  assert.equal(find(b.head, node => String(node?.props?.className ?? '').includes('paper-type-pop')).length, 0,
    '字体档不该再出自绘的卡')
  const trigger = find(b.holder, node => node?.props?.['aria-label'] === '字体')[0]
  assert.equal(trigger.props['aria-expanded'], true, '字体按钮展开')
  const options = find(b.head, node => node?.props?.role === 'menuitem').map(node => node.children[0])
  // 译文那侧的中文清单。原文那侧是另一份，因为界面上这三个按钮改的是**当前档位**那一套，
  // 而英文段落用中文字体名没有意义。
  assert.deepEqual(options, ['系统默认', '宋体', '黑体', '楷体', '仿宋', '圆体', '行楷', '隶书'],
    '译文那侧的字体档位都在 Menu 的 items 里')
})

test('原文与译文各用一份字体清单：英文段不出现中文字体名，并都有系统默认档（D205）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  /** 点开字体菜单，取这一侧当前列出的档位名。 */
  const optionsOf = paneLabel => {
    const tree = render()
    const tab = find(readerSection(tree), node => node?.props?.role === 'tab' && node?.children?.[0] === paneLabel)[0]
    if (tab) tab.props.onClick()
    // 🔴 上一轮取完档位时菜单是开着的，typePop 还停在 'family'。这里必须先把它关掉，
    // 否则下面这次 onClick 是"关菜单"，items 自然一个都取不到（第一次跑就栽在这）。
    const openNow = () => find(readerSection(render()), node => node?.props?.['aria-label'] === '字体')[0]
      ?.props?.['aria-expanded'] === true
    if (openNow()) typeTrigger(render, find, '字体').props.onClick()
    typeTrigger(render, find, '字体').props.onClick()
    const head = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
    return find(head, node => node?.props?.role === 'menuitem').map(node => node.children[0])
  }

  // 译文档：中文清单，宋体 / 黑体 / 楷体 / 仿宋 / 圆体 / 行楷 / 隶书都在。
  const zh = optionsOf('译文')
  assert.deepEqual(zh, ['系统默认', '宋体', '黑体', '楷体', '仿宋', '圆体', '行楷', '隶书'], '译文那侧是中文清单')

  // 原文档：英文清单，**不许**再出现中文字体名。
  const src = optionsOf('原文')
  assert.deepEqual(src, ['系统默认', '衬线', '古典', '书籍', '无衬线', '人文', '等宽', '手写'], '原文那侧是拉丁清单')
  for (const name of ['宋体', '黑体', '楷体', '仿宋', '圆体', '行楷', '隶书']) {
    assert.ok(!src.includes(name), '英文段落不该被「' + name + '」接管：中文字体没有拉丁字形，浏览器只能回退')
  }
  // 两侧都必须有系统默认档，且排在第一位 —— 它是没有选择时的落点。
  assert.equal(src[0], '系统默认')
  assert.equal(zh[0], '系统默认')
})

test('选「系统默认」时不下发字族变量，交给浏览器自己的默认字体（D205）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  const styleNow = () => {
    const layout = find(readerSection(render()), node => String(node?.props?.className ?? '') === 'paper-reader-layout')[0]
    return layout.props.style
  }
  // 打开字体菜单，选一项。
  const pick = name => {
    typeTrigger(render, find, '字体').props.onClick()
    const head = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
    find(head, node => node?.props?.role === 'menuitem' && node.children[0] === name)[0].props.onClick()
  }

  // 默认就是系统默认：这一侧的变量**根本不存在**，不是空串。
  // 空串会让 font-family:'' 成为无效值，语义不如"干脆不给"明确。
  assert.equal(styleNow()['--reader-zh-font-family'], undefined,
    '系统默认档不许下发字族变量，否则 CSS 里那几条分派规则会把兜底栈用上')

  // 换成宋体之后变量要出现，且是中文栈。
  pick('宋体')
  assert.match(styleNow()['--reader-zh-font-family'], /^SimSun,/, '宋体档要下发中文衬线栈，且 SimSun 打头')
  // 再换一款：仿宋（Windows 上 simfang.ttf，英文族名 FangSong）。
  pick('仿宋')
  assert.match(styleNow()['--reader-zh-font-family'], /^FangSong,/, '仿宋档要下发 FangSong 打头的栈')
})

test('字体栈跨平台可回落：每档都以通用族收尾，且没有任何档位只靠 Office 字体（D206）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  /** 读某一侧、某一档真正下发出去的 font-family 栈。 */
  const stackOf = (paneLabel, optionLabel) => {
    const tree = render()
    const tab = find(readerSection(tree), node => node?.props?.role === 'tab' && node?.children?.[0] === paneLabel)[0]
    if (tab) tab.props.onClick()
    const openNow = () => find(readerSection(render()), node => node?.props?.['aria-label'] === '字体')[0]
      ?.props?.['aria-expanded'] === true
    if (openNow()) typeTrigger(render, find, '字体').props.onClick()
    typeTrigger(render, find, '字体').props.onClick()
    const head = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
    const item = find(head, node => node?.props?.role === 'menuitem' && node.children[0] === optionLabel)[0]
    assert.ok(item, '选项「' + optionLabel + '」必须在菜单里')
    item.props.onClick()
    const layout = find(readerSection(render()), node => String(node?.props?.className ?? '') === 'paper-reader-layout')[0]
    return layout.props.style['--reader-' + (paneLabel === '原文' ? 'src' : 'zh') + '-font-family']
  }

  // 🔴 这条盯的是**用户明确要求的跨机器可用性**：换一台没装某款字体的电脑，
  // 浏览器会顺着 font-family 栈往下找。只要栈尾是 serif / sans-serif / monospace
  // 这类 CSS 通用族，最差也只是换成通用族那款，不会落到豆腐块。
  const GENERIC = /(?:^|,)\s*(serif|sans-serif|monospace|cursive)\s*$/
  const zhCases = ['宋体', '黑体', '楷体', '仿宋', '圆体', '行楷', '隶书']
  const srcCases = ['衬线', '古典', '书籍', '无衬线', '人文', '等宽', '手写']
  for (const name of zhCases) {
    const stack = stackOf('译文', name)
    assert.ok(typeof stack === 'string' && stack !== '', '「' + name + '」要真的下发一个栈')
    assert.match(stack, GENERIC, '「' + name + '」的栈必须以 CSS 通用族收尾，否则换台电脑就是豆腐块')
  }
  for (const name of srcCases) {
    const stack = stackOf('原文', name)
    assert.ok(typeof stack === 'string' && stack !== '', '「' + name + '」要真的下发一个栈')
    assert.match(stack, GENERIC, '「' + name + '」的栈必须以 CSS 通用族收尾')
  }

  // 🔴 中文前两档必须以**微软核心清单**里的字体打头：Windows 11 官方字体表里，
  // 简体中文只有 SimSun 与 Microsoft YaHei 是 Built-in，其余（SimHei / KaiTi / FangSong /
  // DengXian）都在「简中补充字体」段，属 OS optional。把可选字体放第一位，
  // 换成英文版 Windows 就会整档回退 —— 那正是这套清单要防的事。
  assert.match(stackOf('译文', '宋体'), /^SimSun,/, '宋体档以 SimSun 打头（Windows 核心清单）')
  assert.match(stackOf('译文', '黑体'), /^'Microsoft YaHei',/, '黑体档以微软雅黑打头（Windows 核心清单）')
})

test('字体菜单按组出小标题，同组只有一项时不出（D206）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  const menuOf = paneLabel => {
    const tab = find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === paneLabel)[0]
    if (tab) tab.props.onClick()
    const openNow = () => find(readerSection(render()), node => node?.props?.['aria-label'] === '字体')[0]
      ?.props?.['aria-expanded'] === true
    if (openNow()) typeTrigger(render, find, '字体').props.onClick()
    typeTrigger(render, find, '字体').props.onClick()
    return find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  }

  // 中文那侧「印刷体」五项、「书体」两项 —— 两组都够格出标题。
  const zhHead = menuOf('译文')
  const zhLabels = find(zhHead, node => node?.props?.['data-menu-label'] !== undefined).map(node => node.props['data-menu-label'])
  assert.deepEqual(zhLabels, ['印刷体', '书体'], '中文侧按印刷体 / 书体分组')

  // 英文那侧衬线组三项、无衬线组两项要出标题；等宽与手写各一项，**不出**标题。
  const srcHead = menuOf('原文')
  const srcLabels = find(srcHead, node => node?.props?.['data-menu-label'] !== undefined).map(node => node.props['data-menu-label'])
  assert.deepEqual(srcLabels, ['衬线体', '无衬线体'], '英文侧只在够两项的组上出标题')

  // 标题不是可选项：它们 role=presentation，点不动，也不该混进 menuitem 里。
  // 🔴 组名**必须与任何档位名错开**：两者撞名时菜单上会出现两个一模一样的字，
  // 一个点得动一个点不动。所以英文那侧组名是「衬线体 / 无衬线体」，档位是「衬线 / 无衬线」。
  const menuItems = find(srcHead, node => node?.props?.role === 'menuitem').map(node => node.children[0])
  for (const label of srcLabels) {
    assert.ok(!menuItems.includes(label), '分组标题「' + label + '」不该同时被当成一个字体档')
  }
})

test('接回规则的属性挂在祖先链上，真的能匹配到正文块（D204）', async t => {
  // 🔴 真实事故：选择器写成 .paper-reader-layout[data-dsh-paper] —— 两个名字挨在同一条
  // 选择器里，可 data-dsh-paper 挂在最外层 div，.paper-reader-layout 是它的后代。
  // 结果特异性抬到 (0,3,0) 却没匹配到任何元素：字体按钮已经显示「楷体」，正文纹丝不动。
  // 只比对规则体的用例抓不到这种错，所以这里从**渲染出的树**反过来验：
  // 找到带 data-dsh-paper 的元素，确认它的后代里真的有 .paper-reader-layout。
  const { render, find } = await openReader(t, [block('b1')])
  const root = render()
  const marked = find(root, node => node?.props?.['data-dsh-paper'] === true)[0]
  assert.ok(marked, 'DOM 根要带 data-dsh-paper')
  const layoutsInside = find(marked, node => node?.props?.className === 'paper-reader-layout')
  assert.equal(layoutsInside.length, 1,
    'data-dsh-paper 必须是 .paper-reader-layout 的**祖先**，选择器 [data-dsh-paper] .paper-reader-layout 才匹配得到')
  // 反面：两个名字不能挂在同一个元素上 —— 那正是当初写错的样子。
  const sameNode = layoutsInside[0].props['data-dsh-paper']
  assert.equal(sameNode, undefined, '.paper-reader-layout 自己不带这个属性，所以不能写成复合选择器')
})

test('字体浮层不受「点外部关闭」监听管辖，否则菜单项点不到（D203）', () => {
  // 🔴 真实事故：文档级捕获阶段的 pointerdown 只放行 .paper-type-row-holder 里的元素，
  // 而宿主的 Menu 在 portal 模式下把浮层挂到 document.body —— 菜单项不在那个子树里，
  // 于是 pointerdown 先把 typePop 清空、菜单连同按钮当场卸载，后面的 click 没有目标，
  // onSelect 一次都没跑。用户实测：加探针后控制台「没有输出」，菜单却还开着。
  //
  // ⚠️ 这条只能对源码断言：测试替身的 useEffect 是空函数，监听根本不会被装上，
  // 渲染层的用例永远复现不出这个故障 —— 这就是它当初逃过全部测试的原因。
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const start = source.indexOf("const away = event => {")
  assert.ok(start > 0, '「点外部关闭」那段监听要在')
  // 往回找到它所属的 useEffect，检查它上方的那行守卫。
  const effectStart = source.lastIndexOf('React.useEffect(() => {', start)
  // 依赖数组在 away 定义之后，所以整段取到 useEffect 结束。
  const effectEnd = source.indexOf('}, [typePop])', start)
  assert.ok(effectEnd > start, '这段 useEffect 的依赖数组要在')
  const effect = source.slice(effectStart, effectEnd)
  assert.match(effect, /typePop === '' \|\| typePop === 'family'/,
    '字体档要早退：Menu 自己关它自己的浮层，这里再审一次就会误杀菜单项')
  assert.match(effect, /addEventListener\('pointerdown', away, true\)/,
    '字号 / 行距两档仍要在捕获阶段关闭')
})

test('排版控件:点「楷体」之后按钮与正文都跟着换，选中项不再是宋体（D202）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  /** 字体按钮现在显示的那个字体名。触发器结构是 [字形 'Aa', 当前值]。 */
  const familyLabel = () => {
    const head = (() => {
      const root = readerSection(render())
      return find(root, node => node?.props?.className === 'paper-reader-head')[0]
    })()
    const trigger = find(head, node => node?.props?.['aria-label'] === '字体')[0]
    return trigger.children[1]
  }
  // 默认落在系统默认（不下发字族，交给浏览器）。
  assert.equal(familyLabel(), '系统默认', '默认档是系统默认')

  // 打开字体菜单，点「楷体」。
  typeTrigger(render, find, '字体').props.onClick()
  const head = find(readerSection(render()), node => node?.props?.className === 'paper-reader-head')[0]
  const kai = find(head, node => node?.props?.role === 'menuitem' && node.children[0] === '楷体')[0]
  assert.ok(kai, '「楷体」这一项要在菜单里')
  kai.props.onClick()

  // 🔴 这是用户实测踩到的那条：点完楷体，触发器上**仍然写着「宋体」**，
  // 也就是 onSelect 没把值写进状态。只断言「三档都在菜单里」抓不到这种错。
  assert.equal(familyLabel(), '楷体', '点完楷体，按钮要显示楷体 —— 卡在宋体就是选择没生效')

  // 正文那套变量同时要跟着走，否则就是另一个毛病（状态变了、变量没下发）。
  const layout = find(readerSection(render()), node => String(node?.props?.className ?? '') === 'paper-reader-layout')[0]
  assert.match(layout.props.style['--reader-zh-font-family'], /Kaiti|STKaiti|KaiTi/,
    '楷体要落到楷体栈，不能还是宋体那条')
})

test('排版控件:撤掉遮罩后顶栏其它按钮仍可点（D196「原/译点击无反应」）', async t => {
  const { render, find } = await openReader(t, [block('b1')])
  // 先切到双语档，让「原 / 译」出现。
  find(readerSection(render()), node => node?.props?.role === 'tab' && node?.children?.[0] === '双语')[0].props.onClick()
  typeTrigger(render, find, '字号').props.onClick()
  // 🔴 第一版用了一个铺满视口的透明遮罩来接"点空白关闭"，它盖住了整条顶栏 ——
  // 弹层开着时「原 / 译」、并排、注入、五个档位统统点不动。这里钉死：遮罩不存在，
  // 且弹层开着的同一轮渲染里，原/译 按钮的 onClick 仍然接得上。
  assert.equal(find(readerSection(render()), node => String(node?.props?.className ?? '').includes('paper-type-backdrop')).length, 0,
    '不该再有铺满视口的遮罩')
  const side = find(readerSection(render()), node => node?.props?.['aria-label'] === '改原文那套排版')[0]
  assert.ok(side, '双语档下「原」按钮要在')
  assert.equal(typeof side.props.onClick, 'function', '弹层开着时它仍然可点')
})
