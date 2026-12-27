/**
 * 面板上那几个按钮**真的能按**（这是全链路最后一段）。
 *
 * 前面所有用例都只渲染过树、从没驱动 onClick —— 树上"有一个按钮"与"按下去会发对请求"
 * 是两件事。用户原话要的是"像文献库一样多选论文解析 + 单独进度"，入口那一排按不动就等于没有。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReactStub, loadClient } from './helpers.mjs'

/** 深度优先找**精确**文案匹配的按钮（与界面无关的通用走法，不去树里挖 class）。 */
function buttonByText(tree, label) {
  let found = null
  const walk = node => {
    if (found !== null || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    const children = Array.isArray(node.children) ? node.children : []
    if (node.type === 'button') {
      const text = children.map(child => (typeof child === 'string' ? child : '')).join('')
      if (text === label) { found = node; return }
    }
    children.forEach(walk)
  }
  walk(tree)
  return found
}

/** 按前缀找按钮（「开始解析（1）」这种带计数的文案）。 */
function buttonStartingWith(tree, prefix) {
  let found = null
  const walk = node => {
    if (found !== null || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    const children = Array.isArray(node.children) ? node.children : []
    if (node.type === 'button') {
      const text = children.map(child => (typeof child === 'string' ? child : '')).join('')
      if (text.startsWith(prefix)) { found = node; return }
    }
    children.forEach(walk)
  }
  walk(tree)
  return found
}

/** 最后一次**带请求体**的调用（GET /parse-list 没有 body，不该被拿去断言）。 */
function lastPost(calls) {
  return [...calls].reverse().find(call => call.body !== null)
}

/** 挂一个解析面板 + 记录所有请求。 */
function mountParsePanel(React, handlers) {
  const { client } = loadClient(React)
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const path = String(url).slice('/api/dsh-paper'.length).split('?')[0]
    const body = options?.body ? JSON.parse(options.body) : null
    calls.push({ path, body })
    const value = { ...(handlers[path] ? handlers[path](body, new URL(url, 'http://localhost').searchParams.get('sessionId')) : {}) }
    const status = value.__status ?? 200
    delete value.__status
    return { ok: status < 400, status, json: async () => value }
  }
  const panels = new Map()
  client.apply({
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
  const Panel = panels.get('dsh-paper-parse')
  return { client, Panel, calls, restore: () => { globalThis.fetch = real } }
}

const LIST = {
  items: [{ id: 'i1', pdfPath: 'D:\\p\\a.pdf', pdfName: 'a.pdf', status: 'pending', error: '', markdown: '' }],
  done: [],
  limits: { concurrency: 4, submissionsPerMinute: 45 },
}

test('新库只启动复核过的条目，切换会话后清单和取消操作都携带新会话', async t => {
  const React = createReactStub()
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': (_, owner) => ({ storageNext: true, items: owner === 'first'
      ? [{ ...LIST.items[0], version: 7 }] : [{ id: 'next', version: 9, pdfName: 'other.pdf', status: 'running', cancellable: true }] }),
    '/parse-start': () => ({ items: [], storageNext: true }),
    '/parse-remove': () => ({ items: [], storageNext: true }),
  })
  t.after(restore)
  const render = sessionId => React.render(Panel, { sessionId })
  render('first')
  await new Promise(resolve => setImmediate(resolve))
  await buttonStartingWith(render('first'), '开始解析').props.onClick()
  assert.deepEqual(lastPost(calls).body, { sessionId: 'first', targets: [{ id: 'i1', version: 7 }] })
  render('second')
  await new Promise(resolve => setImmediate(resolve))
  await buttonByText(render('second'), '取消解析').props.onClick()
  assert.deepEqual(lastPost(calls).body, { id: 'next', version: 9, sessionId: 'second' })
})

test('「开始解析」真的发 POST /parse-start（有待办时才出现）', async t => {
  const React = createReactStub()
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': () => LIST,
    '/parse-start': () => ({ started: 1, ...LIST, items: [] }),
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  const tree = React.render(Panel, {})
  const start = buttonStartingWith(tree, '开始解析')
  assert.ok(start, '有待办时「开始解析」必须出现')
  assert.match(JSON.stringify(start.children), /开始解析（1）/, '按钮上要写清楚这一批有几篇')
  await start.props.onClick()
  assert.deepEqual(calls.map(call => call.path), ['/parse-list', '/parse-start'], '按下去就该发那一条点火请求')
  assert.deepEqual(lastPost(calls).body, {}, '缺 id = 开全部待办')
  // 点火成功后待办清空，按钮随之消失。
  assert.equal(buttonByText(React.render(Panel, {}), '开始解析'), null)
})

test('没有待办时不出现「开始解析」（避免误点、也避免误导"还能再点"）', async t => {
  const React = createReactStub()
  const { Panel, restore } = mountParsePanel(React, {
    '/parse-list': () => ({ ...LIST, items: [{ ...LIST.items[0], status: 'running' }] }),
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(buttonByText(React.render(Panel, {}), '开始解析'), null)
})

test('「选择 PDF（可多选）」发 /pick 再把结果交给 /parse-add', async t => {
  const React = createReactStub()
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': () => ({ ...LIST, items: [] }),
    '/pick': () => ({ paths: ['D:\\p\\a.pdf', 'D:\\p\\b.pdf'] }),
    '/parse-add': () => ({ ...LIST, added: ['i1', 'i2'], skipped: 0, failures: [] }),
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  const pick = buttonByText(React.render(Panel, {}), '选择 PDF（可多选）')
  assert.ok(pick, '「选择 PDF（可多选）」必须在')
  await pick.props.onClick()
  assert.deepEqual(calls.map(call => call.path), ['/parse-list', '/pick', '/parse-add', '/parse-list'])
  assert.deepEqual(calls[2].body, { paths: ['D:\\p\\a.pdf', 'D:\\p\\b.pdf'] }, '多选的两个路径一起进去')
})

test('「选择文件夹」走 pick-folder → parse-scan；大范围位置要先确认再扫', async t => {
  const React = createReactStub()
  let scanned = 0
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': () => ({ ...LIST, items: [] }),
    '/pick-folder': () => ({ dir: 'D:\\papers', grant: 'g1' }),
    '/parse-scan': body => {
      scanned += 1
      if (body.confirm !== true) return { error: '范围太大，确认后才扫描', risky: true, reason: '盘根', dir: 'D:\\papers', grant: 'g1', __status: 409 }
      return { ...LIST, added: 3, skipped: 0, unreadable: [] }
    },
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  const folder = buttonByText(React.render(Panel, {}), '选择文件夹')
  assert.ok(folder)
  await folder.props.onClick()
  // 第一次扫被 409 打回：界面要出现「仍要扫描」，而不是一句红字。
  const confirm = buttonByText(React.render(Panel, {}), '仍要扫描')
  assert.ok(confirm, '大范围位置的确认按钮必须出现（与文献库 /scan 同一套协议）')
  await confirm.props.onClick()
  assert.equal(scanned, 2)
  assert.equal(calls.filter(call => call.path === '/parse-scan').length, 2)
  assert.equal(lastPost(calls).body.confirm, true, '第二枪要带 confirm')
})

test('失败那行的「重试」只重排这一条（带 id）', async t => {
  const React = createReactStub()
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': () => ({
      ...LIST,
      items: [{ id: 'bad-1', pdfPath: 'D:\\p\\bad.pdf', pdfName: 'bad.pdf', status: 'failed', error: '远端 500', markdown: '' }],
    }),
    '/parse-retry': () => ({ queued: 1, ...LIST }),
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  const retry = buttonByText(React.render(Panel, {}), '重试')
  assert.ok(retry, '失败行要有「重试」')
  await retry.props.onClick()
  assert.equal(lastPost(calls).path, '/parse-retry')
  assert.deepEqual(lastPost(calls).body, { id: 'bad-1' }, '单篇重试必须带 id')
})

test('顶部的「全部重试（N）」发不带 id 的 /parse-retry（受影响的条数写在按钮上）', async t => {
  const React = createReactStub()
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': () => ({
      ...LIST,
      items: [
        { id: 'bad-1', pdfPath: 'D:\\p\\a.pdf', pdfName: 'a.pdf', status: 'failed', error: 'x', markdown: '' },
        { id: 'bad-2', pdfPath: 'D:\\p\\b.pdf', pdfName: 'b.pdf', status: 'interrupted', error: 'y', markdown: '' },
      ],
    }),
    '/parse-retry': () => ({ queued: 2, ...LIST }),
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  const all = buttonStartingWith(React.render(Panel, {}), '全部重试')
  assert.ok(all, '有失败/中断时顶部要有「全部重试」')
  assert.match(JSON.stringify(all.children), /全部重试（2）/, '数量要如实写在按钮上')
  await all.props.onClick()
  assert.equal(lastPost(calls).path, '/parse-retry')
  assert.deepEqual(lastPost(calls).body, {}, '不带 id = 全部重排（宿主那边只挑可重试的两种状态）')
})

test('「移除」把这一条撤出清单，待办行的移除也要在', async t => {
  const React = createReactStub()
  const { Panel, calls, restore } = mountParsePanel(React, {
    '/parse-list': () => LIST,
    '/parse-remove': () => ({ removed: true, ...LIST, items: [] }),
  })
  t.after(restore)
  React.render(Panel, {})
  await new Promise(resolve => setTimeout(resolve, 0))
  const remove = buttonByText(React.render(Panel, {}), '移除')
  assert.ok(remove, '待解析那行也要能移除（还没花钱，撤了最省事）')
  await remove.props.onClick()
  assert.equal(lastPost(calls).path, '/parse-remove')
  assert.deepEqual(lastPost(calls).body, { id: 'i1' })
})
