import assert from 'node:assert/strict'
import test from 'node:test'
import { createReactStub, loadClient, mountPaperPanel } from './helpers.mjs'

// The standard stub deliberately recomputes every memo. This adapter gives a
// single mounted Panel dependency-aware memos so stale/repeated work is visible.
function memoReact() {
  const React = createReactStub()
  const render = React.render
  const memos = []
  let cursor = 0
  React.useMemo = (compute, deps) => {
    const i = cursor++
    const previous = memos[i]
    if (!previous || deps.length !== previous.deps.length || deps.some((value, index) => !Object.is(value, previous.deps[index]))) {
      memos[i] = { deps, value: compute() }
    }
    return memos[i].value
  }
  React.render = (component, props) => { cursor = 0; return render(component, props) }
  return React
}

function nodes(tree, predicate) {
  const result = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    if (predicate(node)) result.push(node)
    for (const child of node.children ?? []) visit(child)
  }
  visit(tree)
  return result
}
const blocksOf = tree => nodes(tree, node => node.props?.className?.split(' ').includes('paper-reader-block'))
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

async function panel(t, bodies, React = memoReact()) {
  const realFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const body = String(url).includes('/reader?') ? bodies.shift() : {}
    if (body instanceof Error) throw body
    return { ok: true, json: async () => body }
  }
  t.after(() => { globalThis.fetch = realFetch })
  const { client } = loadClient(React, undefined, { getSelection: () => ({ toString: () => '译文', rangeCount: 0 }) })
  const { render } = mountPaperPanel(client, React)
  const open = async id => { client.openPaperInPanel(id); await settle(); return render() }
  return { client, render, open }
}

test('全文与标注一起交给可中断渲染，续读与失败后重开仍正常', async t => {
  const React = memoReact()
  const state = React.useState
  let transitioning = false
  const scheduled = []
  React.useState = initial => {
    const [value, set] = state(initial)
    return [value, next => { if (transitioning) scheduled.push(next); set(next) }]
  }
  React.startTransition = update => {
    transitioning = true
    try { update() } finally { transitioning = false }
  }
  const first = {
    document: { id: 'a' },
    blocks: [{ id: 'b', type: 'para', sourceText: 'Source', zh: '译文', page: 4 }],
    progress: { block: 'b', ratio: 1 }, marks: [], threads: [],
  }
  const second = { document: { id: 'b' }, blocks: [{ id: 'other', type: 'para', zh: '另一篇译文' }] }
  const { open, client } = await panel(t, [first, new Error('Reader unavailable'), second], React)
  let tree = await open('a')
  assert.equal(blocksOf(tree).length, 1)
  assert.ok(scheduled.includes(first))
  assert.ok(scheduled.includes(first.marks))
  assert.ok(scheduled.includes(first.threads))
  assert.equal(client.bridgeSnapshot().blockId, 'b')
  assert.equal(client.bridgeSnapshot().page, 4)
  scheduled.length = 0
  tree = await open('failed')
  assert.equal(blocksOf(tree).length, 0)
  assert.match(JSON.stringify(tree), /Reader unavailable/)
  assert.equal(scheduled.length, 0, '错误提示应立即更新')
  tree = await open('b')
  assert.equal(blocksOf(tree).length, 1)
  assert.match(JSON.stringify(tree), /另一篇译文/)
  assert.doesNotMatch(JSON.stringify(tree), /Reader unavailable/)
})

test('笔记输入复用全文派生量；关闭 memo 的负对照仍会读取原文', async t => {
  for (const cached of [true, false]) {
    await t.test(cached ? '依赖缓存' : '关闭缓存的负对照', async t => {
      let sourceReads = 0
      const blocks = Array.from({ length: 120 }, (_, i) => ({
        id: 'b' + i, type: 'para', page: 1,
        get sourceText() { sourceReads++; return 'Synthetic source ' + i },
        zh: '译文 ' + i,
      }))
      const { render, open } = await panel(t, [{ document: { id: 'a' }, blocks }], cached ? memoReact() : createReactStub())
      let tree = await open('a')
      blocksOf(tree)[0].props.onMouseUp({ currentTarget: { getAttribute: () => 'b0', textContent: '译文 0' } })
      tree = render()
      nodes(tree, node => node.type === 'button' && node.children?.includes('笔记'))
        .find(node => node.props.role !== 'tab').props.onClick()
      tree = render()
      const input = nodes(tree, node => node.type === 'textarea' && node.props['aria-label'] === '选中内容的文本')[0]
      assert.ok(input)
      sourceReads = 0
      input.props.onChange({ target: { value: '笔记内容' } })
      tree = render()
      assert.equal(blocksOf(tree).length, blocks.length)
      assert.equal(nodes(tree, node => node.type === 'textarea' && node.props.value === '笔记内容').length, 1)
      if (cached) assert.equal(sourceReads, 0, '输入内容不应重新读取整篇正文')
      else assert.ok(sourceReads >= blocks.length, '负对照应暴露重复全文计算')
    })
  }
})

test('切双语与重新打开更新后的正文不会复用陈旧行', async t => {
  const { open, render } = await panel(t, [
    { document: { id: 'a' }, blocks: [{ id: 'b', type: 'para', sourceText: 'First source', zh: '第一版译文' }] },
    { document: { id: 'a' }, blocks: [{ id: 'b', type: 'para', sourceText: 'Revised source', zh: '修订译文' }] },
    { document: { id: 'b' }, blocks: [{ id: 'other', type: 'para', sourceText: 'Other source', zh: '另一篇译文' }] },
  ])
  let tree = await open('a')
  assert.equal(blocksOf(tree).length, 1)
  const picker = nodes(tree, node => node?.props?.['aria-label'] === '阅读视图')[0]
  assert.ok(picker)
  // 分段控件（U4）：直接点「双语」那一档，不再先展开下拉。
  nodes(picker, node => node?.props?.role === 'tab' && String(node?.children?.[0] ?? '') === '双语')[0].props.onClick()
  tree = render()
  assert.equal(blocksOf(tree).length, 2)
  assert.match(JSON.stringify(tree), /First source/)
  tree = await open('a')
  assert.match(JSON.stringify(tree), /Revised source/)
  assert.doesNotMatch(JSON.stringify(tree), /First source/)
  tree = await open('b')
  assert.match(JSON.stringify(tree), /另一篇译文/)
  assert.doesNotMatch(JSON.stringify(tree), /修订译文/)
})

test('重复块 id 的索引仍使用首条定位信息', async t => {
  const { open, client } = await panel(t, [{ document: { id: 'a' }, blocks: [
    { id: 'duplicate', type: 'para', sourceText: 'First', zh: '首段', page: 1 },
    { id: 'duplicate', type: 'para', sourceText: 'Second', zh: '次段', page: 9 },
  ] }])
  const tree = await open('a')
  const blocks = blocksOf(tree)
  assert.equal(blocks.length, 2)
  blocks[1].props.onClick()
  assert.equal(client.bridgeSnapshot().page, 1)
})

test('右栏默认挂载及打开论文不重复加载主栏文献库', async t => {
  const React = memoReact()
  const effects = []
  const disposers = []
  React.useEffect = setup => { effects.push(setup) }
  t.after(() => { for (const dispose of disposers.reverse()) dispose() })
  const calls = []
  const oldFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const path = new URL(String(url), 'http://localhost').pathname
    calls.push(path)
    return { ok: true, json: async () => path.endsWith('/reader') ? {
      document: { id: 'a' }, blocks: [{ id: 'b', type: 'para', sourceText: 'Synthetic source', zh: '译文' }],
    } : {} }
  }
  t.after(() => { globalThis.fetch = oldFetch })
  const { client } = loadClient(React)
  const { render } = mountPaperPanel(client, React)
  for (const setup of effects.splice(0)) {
    const dispose = setup()
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  await settle()
  client.openPaperInPanel('a')
  await settle()
  const tree = render()
  assert.equal(blocksOf(tree).length, 1)
  assert.ok(calls.includes('/api/dsh-paper/state'), '挂载副作用必须实际执行')
  assert.ok(calls.includes('/api/dsh-paper/reader'))
  assert.ok(calls.includes('/api/dsh-paper/open'))
  assert.equal(calls.filter(path => path === '/api/dsh-paper/library').length, 0)
})
