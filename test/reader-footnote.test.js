/**
 * 页尾脚注带（用户裁定，2026-12-02）：`page_footnote` → `note` 块不再和正文段落一样占位，
 * 而是收拢到该页最后一块之后，画成小字淡色的带子，首条之前出「本页脚注」带子头。
 *
 * 为什么要有这一层：块序是 MinerU 的阅读顺序，页底脚注常落在左栏末尾 —— 于是它正好夹在
 * 两段正文中间（实测 SCM4LLMs 第 1 页：脚注画在页底，块序里紧接「To address this limitation…」）。
 * 译文段被合并重排后，这条只剩 URL 的短行横在中间尤其扎眼。
 *
 * 风险点：
 *   1. 收拢必须**幂等**且不动没有页码的块 —— 旧产物、手工构造的块不能因此跑到别处；
 *   2. 双语档脚注只出一条（用户裁定），正文段仍是原文 + 译文两行 —— 别把两条规则写串；
 *   3. 带子头只该出现一次（一段连续脚注的第一条），否则每行脚注都顶一个「本页脚注」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient, seedPaper } from './helpers.mjs'

const bundle = () => loadClient(createReactStub())
const client = () => bundle().client
/** 富渲染载荷只在 `{ render: true }` 下给出：与视图区同一入口。 */
const richRows = blocks => client().readerRows(blocks, { render: true })

const BODY = [
  { id: 'p1', type: 'para', page: 1, sourceText: 'Before the footnote.', zh: '脚注之前。' },
  { id: 'n1', type: 'note', page: 1, sourceText: '1 https://example.com/paper', zh: '1 https://example.com/paper' },
  { id: 'p2', type: 'para', page: 1, sourceText: 'After the footnote.', zh: '脚注之后。' },
  { id: 'p3', type: 'para', page: 2, sourceText: 'Next page body.', zh: '下一页正文。' },
]

test('groupPageNotes 把脚注收拢到它所在页的最后一块之后', () => {
  const rows = richRows(BODY)
  assert.deepEqual(client().groupPageNotes(rows).map(row => row.id), ['p1', 'p2', 'n1', 'p3'],
    '第 1 页的脚注落到该页最后一块之后，第 2 页的块不被顶走')
  // 🔴 幂等：已经是页末的脚注再过一遍仍是页末 —— 三个视图入口都会各调一次。
  const once = client().groupPageNotes(rows)
  assert.deepEqual(client().groupPageNotes(once).map(row => row.id), once.map(row => row.id))
  // 不收拢会把脚注留在原位的形状也覆盖：页末脚注（真实数据的常见形状）不动。
  const atEnd = richRows([
    { id: 'a', type: 'para', page: 1, sourceText: 'A', zh: '甲' },
    { id: 'z', type: 'note', page: 1, sourceText: 'End of page note.', zh: '页末脚注。' },
  ])
  assert.deepEqual(client().groupPageNotes(atEnd).map(row => row.id), ['a', 'z'])
})

test('groupPageNotes 不猜页码：没有页码的脚注留在原位，非数组入参不抛错', () => {
  const rows = richRows([
    { id: 'x', type: 'para', page: 1, sourceText: 'X', zh: '叉' },
    { id: 'n', type: 'note', sourceText: 'No page on this note.', zh: '没有页码。' },
    { id: 'y', type: 'para', page: 1, sourceText: 'Y', zh: '歪' },
  ])
  assert.deepEqual(client().groupPageNotes(rows).map(row => row.id), ['x', 'n', 'y'],
    '没有页码就没有「哪一页的最后一块」，留在原位')
  assert.deepEqual(client().groupPageNotes(null), [])
  assert.deepEqual(client().groupPageNotes('nope'), [])
})

test('三档视图里脚注都只出一条，并带 note 标记；双语档不再原+译各一条', () => {
  const rows = richRows(BODY)
  const zh = client().visibleRows(rows, 'zh', 'single')
  assert.deepEqual(zh.filter(line => line.id === 'n1').map(line => [line.column, line.text]),
    [['zh', '1 https://example.com/paper']], '译文档：一条译文段')
  const src = client().visibleRows(rows, 'src', 'single')
  assert.deepEqual(src.filter(line => line.id === 'n1').map(line => [line.column, line.text]),
    [['src', '1 https://example.com/paper']], '正文档：一条原文段')
  const bi = client().visibleRows(rows, 'bi', 'single')
  assert.deepEqual(bi.filter(line => line.id === 'n1').map(line => [line.column, line.text]),
    [['zh', '1 https://example.com/paper']], '双语档：脚注只出一条（用户裁定）')
  // 正文块的 bilingual 口径没被带歪：仍是原文在上、译文在下。
  assert.deepEqual(bi.filter(line => line.id === 'p1').map(line => [line.column, line.text]),
    [['src', 'Before the footnote.'], ['zh', '脚注之前。']])
  // 标记只落在脚注行上 —— 非脚注行一个字段都不补（既有断言按字段全等）。
  for (const line of bi) {
    assert.equal(line.note === true, line.id === 'n1', line.id + ' 的 note 标记')
  }
})

test('缺译文的脚注在双语档退回原文，仍只出一条', () => {
  const rows = richRows([
    { id: 'p1', type: 'para', page: 1, sourceText: 'Body.', zh: '正文。' },
    { id: 'n1', type: 'note', page: 1, sourceText: 'Equal contribution.', zh: '' },
  ])
  const bi = client().visibleRows(rows, 'bi', 'single')
  assert.deepEqual(bi.filter(line => line.id === 'n1').map(line => [line.column, line.text, line.raw]),
    [['src', 'Equal contribution.', true]], '没有译文时退回原文，且只有一条')
  assert.equal(bi.find(line => line.id === 'n1').note, true)
})

test('splitLines 两列各自带脚注标记，带子头只标一段连续脚注的第一条', () => {
  const rows = richRows([
    { id: 'p1', type: 'para', page: 1, sourceText: 'Body.', zh: '正文。' },
    { id: 'n1', type: 'note', page: 1, sourceText: 'First note.', zh: '第一条。' },
    { id: 'n2', type: 'note', page: 1, sourceText: 'Second note.', zh: '第二条。' },
  ])
  const { zh, src } = client().splitLines(rows)
  assert.deepEqual(zh.map(line => line.id), ['p1', 'n1', 'n2'], '两列都按同一块顺序对齐')
  assert.deepEqual(src.map(line => line.id), ['p1', 'n1', 'n2'])
  assert.deepEqual(zh.filter(line => line.note === true).map(line => line.id), ['n1', 'n2'])
  assert.deepEqual(zh.filter(line => line.band === true).map(line => line.id), ['n1'],
    '带子头只在第一条脚注之前插一次')
  assert.deepEqual(src.filter(line => line.band === true).map(line => line.id), ['n1'])
  assert.equal(zh.find(line => line.id === 'p1').note, undefined, '非脚注行不带标记')
})

test('CSS 里有脚注带的两条规则：块样式与带子头', () => {
  const css = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(css.includes('.paper-reader-block.paper-reader-note{'), '脚注块有自己的样式规则')
  assert.ok(/paper-reader-note\[data-footnote-band="start"\]::before\{/.test(css), '带子头挂在首条脚注上')
  assert.ok(css.includes("content:'本页脚注'"), '带子头写的是「本页脚注」')
})

// 🔴 真实挂载：断言视图区**真的**把脚注排到该页最后一块之后，并且挂上类名与 band 属性。
test('阅读器把脚注画在页末：DOM 顺序 + 类名 + 带子头属性', async t => {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client: loaded } = loadClient(React, primitives)
  const A = 'a'.repeat(64)
  const previousFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const path = String(url).slice('/api/dsh-paper'.length).split('?')[0]
    const body = path === '/reader'
      ? {
        document: { id: A, pdfName: 'ax.pdf' },
        // 🔴 脚注在块序里**排在正文之间**：这正是用户报的那个形状。
        blocks: [
          { id: 'p1', type: 'para', page: 1, sourceText: 'Before the footnote.', zh: '脚注之前。' },
          { id: 'n1', type: 'note', page: 1, sourceText: '1 https://example.com/paper', zh: '1 https://example.com/paper' },
          { id: 'p2', type: 'para', page: 1, sourceText: 'After the footnote.', zh: '脚注之后。' },
        ],
        stats: {},
      }
      : {
        documents: [{ id: A, pdfName: 'ax.pdf', pdfPath: 'C:\\p\\ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md', available: true, outlineText: '- x' }],
        jobs: [],
        selection: { desired: [], delivered: [], deliveredUnavailable: [] },
        progress: { total: 1, finished: 1, running: 0, pending: 0, blocked: 0, percent: 100 },
        queue: { pending: 0, running: 0 },
        mineru: { configured: true },
      }
    return { ok: true, status: 200, json: async () => body }
  }
  t.after(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  let Panel
  loaded.apply({
    effect(setup) { return setup() },
    sidebarRight: { registerCloseHandler() { return () => {} } },
    sidebarRightTabs: { register() { return () => {} } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        if (value.name === 'sidebar.right.pane.tab' && value.key === 'dsh-paper') Panel = component
        return () => {}
      },
    },
  })
  class FakeResizeObserver {
    constructor(emit) { this.emit = emit; this.disconnected = false }
    observe() { return undefined }
    disconnect() { this.disconnected = true }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  t.after(() => { delete globalThis.ResizeObserver })
  const props = { sessionId: 'session-footnote', useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined), useTabInfo: () => ({ sidebar: { expanded: false } }) }
  const render = () => React.render(Panel, props)
  const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
  const cards = tree => main(tree).children.filter(Boolean).filter(child => child.props?.['data-paper-id'])
  await seedPaper(render, 'C:\\p\\seed.pdf')
  const card = cards(render()).find(item => item.props['data-paper-id'] === A)
  await card.children[1].children.filter(Boolean).find(button => String(button.children[0]) === '阅读').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  const section = main(render()).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')
  const layoutNode = section.children.filter(Boolean).find(child => child?.props?.className === 'paper-reader-layout')
  layoutNode.props.ref({ getBoundingClientRect: () => ({ width: 1200 }) })
  const column = main(render()).children.filter(Boolean)
    .find(child => child?.props?.['data-view'] === 'reader')
    .children.filter(Boolean)
    .find(child => child?.props?.className === 'paper-reader-layout')
    .children.filter(Boolean)
    .find(child => String(child?.props?.className).includes('paper-reader-body-zh'))
  const blocks = column.children.filter(Boolean).filter(child => String(child?.props?.className).includes('paper-reader-block'))
  assert.deepEqual(blocks.map(node => node.props['data-block-id']), ['p1', 'p2', 'n1'],
    '脚注被画到该页最后一块之后，不再夹在两段正文中间')
  const note = blocks.find(node => node.props['data-block-id'] === 'n1')
  assert.ok(String(note.props.className).includes('paper-reader-note'), '脚注块带 paper-reader-note')
  assert.equal(note.props['data-footnote-band'], 'start', '首条脚注带带子头属性')
  assert.equal(blocks.find(node => node.props['data-block-id'] === 'p1').props['data-footnote-band'], undefined,
    '正文块不带带子头属性')
})
