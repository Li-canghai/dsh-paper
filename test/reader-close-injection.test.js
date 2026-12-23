import assert from 'node:assert/strict'
import test from 'node:test'
import { createReactStub, loadClient, stubClientFetch } from './helpers.mjs'

const A = 'a'.repeat(64), B = 'b'.repeat(64)
const address = id => 'dsh-resource://paper/' + id
const settle = () => new Promise(resolve => setImmediate(resolve))
const find = (node, predicate) => !node || typeof node !== 'object' ? []
  : [...(predicate(node) ? [node] : []), ...(node.children ?? []).flatMap(child => find(child, predicate))]

function mount({ tabDomain } = {}) {
  const React = createReactStub(), alerts = [], closeHandlers = new Map(), disposers = []
  const { client } = loadClient(React, undefined, { alert: message => alerts.push(message) })
  let View, face
  client.apply({
    effect(setup) { const dispose = setup(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: {
      tabDomain,
      registerCloseHandler(kind, handler) {
        assert.equal(closeHandlers.has(kind), false)
        closeHandlers.set(kind, handler)
        return () => closeHandlers.delete(kind)
      },
    },
    slots: {
      inject(_, setup) { return setup() },
      register(definition, component) {
        if (definition.name === 'conversation.view') { View = component; face = definition.inject('session-1') }
        return () => {}
      },
    },
  })
  return { client, alerts, closeHandlers, dispose: () => disposers.reverse().forEach(dispose => dispose()),
    render: () => React.render(View, { ...face, useSessions: selector => selector({ byId: {} }) }) }
}

test('关闭论文标签只取消对应会话的该篇注入；卸载注册不改变选择', async t => {
  const selected = new Set([A, B])
  const calls = stubClientFetch(t, { '/selection': body => {
    body.documentIds.forEach(id => selected.delete(id))
    return { failures: [] }
  } })
  const { closeHandlers, dispose, alerts } = mount()
  assert.deepEqual([...closeHandlers.keys()], ['dsh-paper'])
  assert.equal(calls.length, 0)
  closeHandlers.get('dsh-paper')('background-session', { id: 'paper-a', contentId: address(A) })
  await settle()
  assert.deepEqual(calls[0].body, { sessionId: 'background-session', documentIds: [A], selected: false })
  assert.deepEqual([...selected], [B])
  dispose()
  assert.equal(closeHandlers.size, 0)
  assert.equal(calls.length, 1, '卸载不是关闭标签，不能发送取消注入')
  assert.deepEqual(alerts, [])
})

test('单标签模式从宿主的当前导航参数取论文，不使用其他标签的桥接状态', async t => {
  const calls = stubClientFetch(t, { '/selection': () => ({ failures: [] }) })
  const { client, closeHandlers } = mount({ tabDomain: {
    occurrence(sessionId, tab) {
      assert.equal(sessionId, 'single-session')
      assert.equal(tab.id, 'single-tab')
      return { navigation: { getSnapshot: () => ({ params: { documentId: B } }) } }
    },
  } })
  client.bridgeSet({ documentId: A, mode: 'reader' })
  assert.equal(calls.length, 0, '切换阅读器不会取消注入')
  closeHandlers.get('dsh-paper')('single-session', { id: 'single-tab', contentId: 'dsh-page://dsh-paper' })
  await settle()
  assert.deepEqual(calls[0].body, { sessionId: 'single-session', documentIds: [B], selected: false })
})

for (const failure of ['HTTP', 'partial']) test(`关闭后的取消失败给出可见提示：${failure}`, async t => {
  stubClientFetch(t, { '/selection': () => failure === 'HTTP'
    ? { __status: 503, error: '状态写入失败' } : { failures: [{ documentId: A, error: '状态写入失败' }] } })
  const { closeHandlers, alerts } = mount()
  closeHandlers.get('dsh-paper')('s', { contentId: address(A) })
  await settle()
  assert.equal(alerts.length, 1)
  assert.match(alerts[0], /自动取消注入失败.*状态写入失败/)
})

for (const injectFails of [false, true]) test(`注入尚未返回就关闭时，取消排在它之后；注入失败=${injectFails}`, async t => {
  let releaseInjection
  const gate = new Promise(resolve => { releaseInjection = resolve })
  const selections = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const path = String(url).split('?')[0]
    if (path.endsWith('/selection')) {
      const body = JSON.parse(options.body)
      selections.push(body)
      if (body.selected) {
        await gate
        if (injectFails) return new Response(JSON.stringify({ error: '注入失败' }), { status: 503 })
      }
      return new Response(JSON.stringify({ failures: [], updated: 1 }))
    }
    if (path.endsWith('/library')) return new Response(JSON.stringify({ library: { collections: [], savedSearches: [], tagColors: [] },
      items: [{ documentId: A, title: 'Paper A', item: { status: 'unread', tags: [] } }] }))
    return new Response('{}')
  }
  t.after(() => { releaseInjection(); globalThis.fetch = originalFetch })
  const { client, render, closeHandlers, alerts } = mount()
  render(); await client.loadLibraryView()
  find(render(), node => node.props?.className?.split(' ').includes('paper-lib-row'))[0].props.onClick({ ctrlKey: true })
  find(render(), node => node.type === 'button' && node.children?.[0] === '注入所选')[0].props.onClick()
  await settle()
  assert.deepEqual(selections.map(row => row.selected), [true])
  closeHandlers.get('dsh-paper')('session-1', { contentId: address(A) })
  await settle()
  assert.equal(selections.length, 1, '取消不能越过还在提交的注入')
  releaseInjection()
  await settle(); await settle()
  assert.deepEqual(selections, [
    { sessionId: 'session-1', documentIds: [A], selected: true },
    { sessionId: 'session-1', documentIds: [A], selected: false },
  ])
  assert.deepEqual(alerts, [])
})
