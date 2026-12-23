/**
 * 右栏「解析」Tab 的客户端语义（独立通路）。
 *
 * 这一份是**纯文案与纯函数** + 面板加载入口的接线：客户端替身不跑 effect（D97），
 * 所以首屏加载靠渲染期那一次发起，测试用 `loadParseView()` 驱动同一条路。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReactStub, loadClient } from './helpers.mjs'

test('parseProgressText：空清单 / 进行中 / 失败三种口径各说各的', () => {
  const { client } = loadClient()
  assert.equal(client.parseProgressText(null), '还没有 PDF')
  assert.equal(client.parseProgressText({ items: [] }), '还没有 PDF')
  assert.equal(client.parseProgressText({ items: [{ status: 'running' }, { status: 'queued' }] }), '共 2 篇 · 进行中 1（排队 1）')
  // 「待解析」与「排队中」分开报：前者还没点过火、还来得及撤。
  assert.equal(client.parseProgressText({ items: [{ status: 'pending' }, { status: 'queued' }] }), '共 2 篇 · 待解析 1 · 进行中 0（排队 1）')
  assert.equal(client.parseProgressText({ items: [{ status: 'ready' }, { status: 'failed' }, { status: 'interrupted' }] }), '共 3 篇 · 失败 2')
})

test('parseItemText：留得住的状态各有各的说法，不糊成一句「处理中」', () => {
  const { client } = loadClient()
  assert.equal(client.parseItemText({ status: 'pending' }), '待解析')
  assert.equal(client.parseItemText({ status: 'queued' }), '排队中')
  assert.equal(client.parseItemText({ status: 'running' }), '解析中…')
  assert.equal(client.parseItemText({ status: 'failed' }), '解析失败')
  assert.equal(client.parseItemText({ status: 'interrupted' }), '已中断')
  assert.equal(client.parseItemText({}), '待解析')
  // 🔴 成功那条**不在清单里**（宿主成功即删、只进内存态的 done）—— 这里没有「已导出」这一支，
  // 残留的 ready 也必须落回一个真实说法，而不是冒充一个走不到的分支。
  assert.equal(client.parseItemText({ status: 'ready' }), '待解析')
})

test('parseItemDetail：有错误就报错误，没有就退回状态文案；绝不留空行', () => {
  const { client } = loadClient()
  assert.equal(client.parseItemDetail({ status: 'failed', error: 'vlm 失败：远端 500' }), 'vlm 失败：远端 500')
  assert.equal(client.parseItemDetail({ status: 'pending', error: '   ' }), '待解析')
  assert.equal(client.parseItemDetail({ status: 'running', error: '' }), '解析中…')
})

test('parseLimitsText：把「和文献库共用」这件事说成用户看得懂的一句', () => {
  const { client } = loadClient()
  assert.equal(client.parseLimitsText({ limits: { concurrency: 4, submissionsPerMinute: 45 } }), '与文献库共用：同时最多 4 路 · 每分钟最多 45 次提交')
  // 宿主没给读数（旧版/替身）就整句不出现，不显示「最多 0 路」这种废话。
  assert.equal(client.parseLimitsText({}), '')
  assert.equal(client.parseLimitsText({ limits: { concurrency: 0, submissionsPerMinute: 0 } }), '')
})

test('解析 Tab 注册成第二个右栏 tab 类型，正文走独立的 key', () => {
  const React = createReactStub()
  const { client: loaded } = loadClient(React)
  const panels = new Map()
  const tabs = []
  loaded.apply({
    effect(setup) { return setup() },
    sidebarRightTabs: { register(definition) { tabs.push(definition); return () => {} } },
    layout: { openRightbar() {} },
    sidebarRight: { registerCloseHandler() { return () => {} }, openTab() {} },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        if (value.name === 'sidebar.right.pane.tab') panels.set(value.key, component)
        return () => {}
      },
    },
  })
  // 类型：两个 tab 都注册了；「解析」的 kind 与 id 同值，档位 extension（同「译文」那一档）。
  assert.deepEqual(tabs.map(tab => tab.id).sort(), ['dsh-paper', 'dsh-paper-parse'])
  const parseTab = tabs.find(tab => tab.id === 'dsh-paper-parse')
  assert.deepEqual({ id: parseTab.id, kind: parseTab.kind, priority: parseTab.priority, title: parseTab.title() },
    { id: 'dsh-paper-parse', kind: 'dsh-paper-parse', priority: 'extension', title: '解析' })
  // 正文：两个 key 各一个，互不顶替。
  assert.deepEqual([...panels.keys()].sort(), ['dsh-paper', 'dsh-paper-parse'])
  assert.equal(typeof panels.get('dsh-paper-parse'), 'function')
})

test('解析面板：渲染期发起 /parse-list，清单与进度都来自它（不读文献库）', async () => {
  const React = createReactStub()
  const { client: loaded } = loadClient(React)
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async url => {
    const path = String(url).slice('/api/dsh-paper'.length).split('?')[0]
    calls.push(path)
    const body = path === '/parse-list'
      ? {
        items: [{ id: 'i1', pdfPath: 'D:\\p\\a.pdf', pdfName: 'a.pdf', status: 'failed', error: 'boom', markdown: '' }],
        // 本次已完成的那条（内存态）：面板要显示成一行灰字「已导出 → …」。
        done: [{ id: 'd1', pdfPath: 'D:\\p\\b.pdf', pdfName: 'b.pdf', markdown: 'D:\\p\\b.md' }],
        limits: { concurrency: 4, submissionsPerMinute: 45 },
      }
      : {}
    return { ok: true, status: 200, json: async () => body }
  }
  try {
    const panels = new Map()
    loaded.apply({
      effect(setup) { return setup() },
      sidebarRightTabs: { register() { return () => {} } },
      layout: { openRightbar() {} },
      sidebarRight: { registerCloseHandler() { return () => {} }, openTab() {} },
      slots: {
        inject(name, callback) { return callback() },
        register(value, component) {
          if (value.name === 'sidebar.right.pane.tab') panels.set(value.key, component)
          return () => {}
        },
      },
    })
    const ParsePanel = panels.get('dsh-paper-parse')
    // 第一次渲染：渲染期就发过请求（不靠 effect）—— 替身不跑 effect，挂上去这条路径在测试里
    // 就永远走不到。请求落地后 setList 只改 hook，要**再渲染一次**才看得到清单。
    React.render(ParsePanel, {})
    await new Promise(resolve => setTimeout(resolve, 0))
    const text = JSON.stringify(React.render(ParsePanel, {}))
    assert.deepEqual(calls, ['/parse-list'], '只该读解析清单那一条路由')
    assert.match(text, /a\.pdf/, '清单里的 PDF 名要出现在树上')
    assert.match(text, /boom/, '失败原因要出现在树上')
    assert.match(text, /共 1 篇 · 失败 1/, '进度只说这份清单')
    assert.match(text, /已导出 → D:\\\\p\\\\b\.md/, '刚导出的那条要留一行灰字（关窗才清）')
    // 共用资源的读数要真的渲染出来（纯函数另有单测，这一句钉的是“面板确实用了它”）。
    assert.match(text, /与文献库共用：同时最多 4 路 · 每分钟最多 45 次提交/, 'limits 必须出现在树上')
  } finally {
    globalThis.fetch = real
  }
})
