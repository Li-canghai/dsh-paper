import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient, mountPaperPanel } from './helpers.mjs'

const nodesOf = tree => [tree, ...(Array.isArray(tree?.children) ? tree.children.flatMap(nodesOf) : [])]
  .filter(node => node !== null && typeof node === 'object')
const hasClass = (node, name) => typeof node?.props?.className === 'string' && node.props.className.split(' ').includes(name)
const byClass = (tree, name) => nodesOf(tree).filter(node => hasClass(node, name))
const textOf = tree => JSON.stringify(tree)
const buttonNamed = (tree, label) => nodesOf(tree).find(node => node.type === 'button'
  && node.children.filter(Boolean).join('') === label)
const textInput = tree => nodesOf(tree).find(node => node.type === 'input' && node.props.type === 'text')
const toggle = tree => nodesOf(tree).find(node => node.props?.role === 'switch')
async function prepare(React) {
  await waitFor(() => toggle(React.tree())?.props.disabled === false, '旧库可打开确认')
  const button = toggle(React.tree())
  assert.equal(button.props['aria-checked'], 'false')
  assert.equal(button.props['aria-label'], '新版存储引擎[Beta：功能测试中]')
  assert.ok(hasClass(button, 'paper-switch'))
  assert.equal(textInput(React.tree()), undefined)
  button.props.onClick()
  await waitFor(() => buttonNamed(React.tree(), '确认开始迁移')?.props.disabled === false, '确认框出现')
}
const settle = async (ms = 0) => {
  if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms))
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}
const waitFor = async (predicate, message, timeoutMs = 1200) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail(message)
}
const deferred = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** Minimal hooks runtime for this card only: it runs effects and cleanup so polling and fetch-on-mount are real. */
function createLiveReact() {
  let root = null
  let current = null
  let queued = false
  const nextSlot = () => {
    const slot = current.cursor++
    if (slot >= current.hooks.length) current.hooks.push({})
    return current.hooks[slot]
  }
  const schedule = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (root !== null) renderNow()
    })
  }
  const changed = (slot, deps) => !Object.hasOwn(slot, 'deps') || deps === undefined || slot.deps === undefined
    || deps.length !== slot.deps.length || deps.some((value, index) => !Object.is(value, slot.deps[index]))
  function renderNow() {
    if (root === null) return null
    const instance = root
    instance.cursor = 0
    instance.pending = []
    current = instance
    let tree
    try { tree = instance.component(instance.props) } finally { current = null }
    instance.tree = tree
    const pending = instance.pending
    instance.pending = []
    for (const item of pending) {
      if (typeof item.slot.cleanup === 'function') item.slot.cleanup()
      item.slot.cleanup = undefined
      const cleanup = item.effect()
      if (typeof cleanup === 'function') item.slot.cleanup = cleanup
    }
    return tree
  }
  return {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) }
    },
    useState(initial) {
      const slot = nextSlot()
      if (!Object.hasOwn(slot, 'state')) slot.state = typeof initial === 'function' ? initial() : initial
      return [slot.state, update => {
        if (root === null) return
        const next = typeof update === 'function' ? update(slot.state) : update
        if (Object.is(slot.state, next)) return
        slot.state = next
        schedule()
      }]
    },
    useRef(initial) {
      const slot = nextSlot()
      if (!Object.hasOwn(slot, 'ref')) slot.ref = { current: initial }
      return slot.ref
    },
    useCallback(fn, deps) {
      const slot = nextSlot()
      if (!Object.hasOwn(slot, 'fn') || changed(slot, deps)) {
        slot.fn = fn
        slot.deps = deps
      }
      return slot.fn
    },
    useEffect(effect, deps) {
      const slot = nextSlot()
      if (!Object.hasOwn(slot, 'effect') || changed(slot, deps)) {
        slot.effect = effect
        slot.deps = deps
        current.pending.push({ slot, effect })
      }
    },
    mount(component, props) {
      if (root !== null) this.unmount()
      root = { component, props, hooks: [], cursor: 0, pending: [], tree: null }
      return renderNow()
    },
    unmount() {
      if (root === null) return
      for (const slot of root.hooks) {
        if (typeof slot.cleanup === 'function') slot.cleanup()
      }
      root = null
    },
    tree() { return root === null ? null : root.tree },
  }
}

const LEGACY = {
  state: 'legacy', active: false, legacyAllowed: true, sourceRoot: 'C:/OldLibrary',
}
const RUNNING = {
  state: 'importing', active: false, legacyAllowed: false, sourceRoot: 'C:/OldLibrary',
  attempt: { number: 1, id: 'attempt-1', startedAt: '2026-12-26T12:00:00.000Z', targetRoot: 'C:/NewLibrary' },
  targetRoot: 'C:/NewLibrary', status: 'running', retry: { allowed: false, requiresNewTarget: true },
}
const ACTIVE = {
  state: 'active', configPending: false, active: true, legacyAllowed: false, sourceRoot: 'C:/OldLibrary', targetRoot: 'C:/NewLibrary',
  committedAt: '2026-12-26T12:00:05.000Z', attempt: { number: 1, id: 'attempt-1' }, identity: {},
  manifest: { documents: 2, bibliographyOnly: 0, marks: 1, threads: 1, translations: 3, images: 4, emptyMetadata: 0, collections: 1, library: true },
  verification: { documents: 2, indexUpdated: 0, catalogDocuments: 2 },
}

test('阅读签的存储开关由宿主自动确定目标，不提交路径', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const { cards } = mountPaperPanel(client, React)
  const section = cards.find(card => card.registration?.name === 'settings.section')
  const tree = React.render(section.component, {})
  const page = nodesOf(tree).find(node => hasClass(node, 'paper-settings-rows'))
  const card = page.children.find(child => child?.props?.key === 'storage-migration')
  assert.ok(card, '默认阅读签要能直接找到存储迁移卡')
  assert.equal(typeof card.props.api.status, 'function')
  assert.equal(typeof card.props.api.start, 'function')
  assert.equal(typeof card.props.api.retry, 'function')

  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(source.includes("status: () => api('/storage-activation'),"))
  assert.ok(source.includes("start: () => api('/storage-activation/start', { method: 'POST', body: JSON.stringify({ autoTarget: true }) }),"))
  assert.ok(!source.includes('.paper-migration-card'))
  assert.equal(client.ACTIVATION_POLL_MS, 1500)
  assert.equal(client.activationReasonText('state.settings'), '旧设置格式或取值不受支持（state.settings）')
  assert.equal(client.activationReasonText('cached-by-backend'), 'cached-by-backend')
})

test('已提交但未加载时只能向前重试配置，完成仍由 GET 确认', async t => {
  const React = createLiveReact(), { client } = loadClient(React, createPrimitivesStub())
  let loaded = false, attempts = 0
  const api = { status: async () => ({ ...ACTIVE, configPending: !loaded }),
    start: () => assert.fail('不能重新导入'),
    retry: async () => {
      attempts++
      if (attempts === 1) throw new Error('配置保存失败')
      loaded = true
    } }
  React.mount(client.StorageMigrationCard, { view: 'page', api })
  t.after(() => React.unmount())
  await settle()
  assert.doesNotMatch(textOf(React.tree()), /当前已启用新库/)
  assert.equal(textInput(React.tree()), undefined)
  const retry = () => buttonNamed(React.tree(), '重试启用新库')
  const button = retry()
  button.props.onClick(); button.props.onClick()
  await settle()
  assert.equal(attempts, 1)
  assert.match(textOf(React.tree()), /配置保存失败/)
  retry().props.onClick()
  await settle()
  assert.equal(attempts, 2)
  assert.equal(retry(), undefined)
  assert.match(textOf(React.tree()), /当前已启用新库/)
})

test('等待宿主加载时只轮询，不重试写入或提前打开开关', async t => {
  const React = createLiveReact(), { client } = loadClient(React, createPrimitivesStub())
  let loaded = false, writes = 0
  const api = { status: async () => ({ ...ACTIVE, configPending: !loaded }), retry: async () => { writes++ } }
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await settle()
  assert.equal(toggle(React.tree()).props['aria-checked'], 'false')
  assert.equal(toggle(React.tree()).props.disabled, true)
  loaded = true
  await waitFor(() => toggle(React.tree()).props['aria-checked'] === 'true', '延迟完成也应自动确认')
  assert.equal(writes, 0)
})

test('新库常态只显示已开启的只读开关，独立模式不提供迁移', async t => {
  const React = createLiveReact(), { client } = loadClient(React, createPrimitivesStub())
  t.after(() => React.unmount())
  for (const status of [ACTIVE, { state: 'standalone' }]) {
    React.mount(client.StorageMigrationCard, { view: 'page', api: { status: async () => status } })
    assert.equal(React.tree(), null)
    await settle()
    if (status.state === 'standalone') assert.equal(React.tree(), null)
    else {
      assert.equal(toggle(React.tree()).props['aria-checked'], 'true')
      assert.equal(toggle(React.tree()).props.disabled, true)
      assert.doesNotMatch(textOf(React.tree()), /迁移清单|新库目录/)
    }
  }
})

test('迁移确认披露不迁移的数据，必须显式确认且 POST 说了 active 仍要 GET 确认', async t => {
  const statusGate = deferred()
  let mode = 'legacy'
  let statusCalls = 0
  const starts = []
  const api = {
    status() {
      statusCalls += 1
      if (mode === 'legacy') return Promise.resolve(LEGACY)
      if (mode === 'gate') return statusGate.promise
      if (mode === 'running') return Promise.resolve(RUNNING)
      return Promise.resolve(ACTIVE)
    },
    start(...args) {
      starts.push(args)
      return Promise.resolve(ACTIVE)
    },
  }
  const React = createLiveReact()
  const { client } = loadClient(React, createPrimitivesStub())
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await settle()
  assert.equal(statusCalls, 1)
  assert.equal(byClass(React.tree(), 'paper-settings-row').length, 1)
  assert.ok(textOf(React.tree()).includes('确认后自动导入并保留旧库文件。全文检索速度约为旧版的 41 倍，综合加载耗时减少约 57%，库文件体积缩小约 58%，峰值内存占用降低约 44%。'))
  assert.doesNotMatch(textOf(React.tree()), /新库目录|迁移不可逆|确认开始迁移/)
  await prepare(React)
  buttonNamed(React.tree(), '取消').props.onClick()
  await settle()
  assert.equal(starts.length, 0)
  await prepare(React)
  const disclosure = textOf(React.tree())
  assert.match(disclosure, /迁移不可逆/)
  assert.match(disclosure, /不会删除旧库/)
  assert.match(disclosure, /关闭其他/)
  for (const item of ['任务', '解析导出', '术语表', '用量', '回收站记录', 'MinerU 凭据', '缓存', '解析临时产物', '页面图片缓存', '分析下载', '全文索引', '旧 state.json']) {
    assert.ok(disclosure.includes(item), '要披露迁移范围：' + item)
  }

  assert.match(disclosure, /会话关联与注入选择，以及术语表会随库迁移/)
  assert.match(disclosure, /CSL 样式和偏好、书目及 HTML\/笔记导出文件随库迁移/)
  assert.match(disclosure, /全文索引重新建立，页面图片缓存按需生成/)
  assert.match(disclosure, /MinerU 凭据保留在原运行目录/)

  mode = 'gate'
  const confirm = buttonNamed(React.tree(), '确认开始迁移')
  confirm.props.onClick()
  confirm.props.onClick()
  await waitFor(() => starts.length === 1 && statusCalls >= 2, '确认只 POST 一次并接一次 GET')
  await settle(10)
  assert.deepEqual(starts, [[]], '客户端不选路径')
  assert.equal(textOf(React.tree()).includes('迁移已完成'), false, 'POST 返回 active 也不能在 GET 确认前显示完成')
  assert.equal(toggle(React.tree()).props.disabled, true, '核对状态期间禁止重复提交')

  mode = 'running'
  statusGate.resolve(RUNNING)
  await waitFor(() => textOf(React.tree()).includes('迁移正在进行中'), 'GET 读到 running 才进入运行态')
  assert.equal(textOf(React.tree()).includes('迁移已完成'), false)
  assert.equal(textInput(React.tree()), undefined, '运行中不再提供重复开始入口')
  assert.equal(toggle(React.tree()).props.disabled, true)

  const beforeActive = statusCalls
  mode = 'active'
  await waitFor(() => textOf(React.tree()).includes('迁移已完成，当前已启用新库'), '只有后续 GET state=active 才完成')
  assert.ok(statusCalls > beforeActive, '完成来自新的 GET 读取')
  const doneText = textOf(React.tree())
  assert.ok(doneText.includes('C:/NewLibrary'))
  assert.ok(doneText.includes('2026-12-26T12:00:05.000Z'))
  assert.ok(doneText.includes('论文 2'))
  assert.equal(textInput(React.tree()), undefined)
  assert.equal(toggle(React.tree()).props.disabled, true)
  assert.equal(toggle(React.tree()).props['aria-checked'], 'true')
  assert.doesNotMatch(doneText, /回退|还原|撤销|revert|rollback/i, 'active 不显示回退控件或提示')
})

test('POST 断线进入未决态，不重发而靠 GET 轮询直到 active', async t => {
  let mode = 'legacy'
  let statusCalls = 0
  const statusGate = deferred()
  const starts = []
  const api = {
    status() {
      statusCalls += 1
      if (mode === 'legacy') return Promise.resolve(LEGACY)
      if (mode === 'gate') return statusGate.promise
      if (mode === 'running') return Promise.resolve(RUNNING)
      return Promise.resolve(ACTIVE)
    },
    start(...args) {
      starts.push(args)
      return Promise.reject(new TypeError('Failed to fetch'))
    },
  }
  const React = createLiveReact()
  const { client } = loadClient(React, createPrimitivesStub())
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await prepare(React)

  mode = 'gate'
  buttonNamed(React.tree(), '确认开始迁移').props.onClick()
  await waitFor(() => statusCalls >= 2 && textOf(React.tree()).includes('连接中断'), '断线后立刻读 GET 并显示未决')
  assert.deepEqual(starts, [[]])
  assert.equal(textOf(React.tree()).includes('迁移已完成'), false)
  assert.equal(toggle(React.tree()).props.disabled, true, '未决期间不能再发 POST')

  mode = 'running'
  statusGate.resolve(RUNNING)
  await waitFor(() => textOf(React.tree()).includes('迁移正在进行中'), 'GET 恢复后进入 running')
  assert.equal(starts.length, 1, '断线恢复不会自动重发 POST')
  assert.equal(textOf(React.tree()).includes('迁移已完成'), false)

  mode = 'active'
  await waitFor(() => textOf(React.tree()).includes('迁移已完成，当前已启用新库'), '轮询 GET 读到 active 才完成')
  assert.equal(starts.length, 1)
})

test('后端阻止原因逐条展示，重试仍需明确确认', async t => {
  let statusCalls = 0
  const starts = []
  const message = 'Legacy storage has excluded persistent data that cannot be migrated'
  const api = {
    status() {
      statusCalls += 1
      return Promise.resolve(LEGACY)
    },
    start(...args) {
      starts.push(args)
      return Promise.reject(Object.assign(new Error(message), {
        body: {
          error: message, code: 'UNSUPPORTED_LEGACY_DATA', state: 'legacy', committed: false,
          reasons: ['state.settings', 'tasks:tasks.json', 'caches:cache', 'backend-specific-reason'],
        },
      }))
    },
  }
  const React = createLiveReact()
  const { client } = loadClient(React, createPrimitivesStub())
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await prepare(React)
  buttonNamed(React.tree(), '确认开始迁移').props.onClick()
  await waitFor(() => textOf(React.tree()).includes('旧库中有不能迁移的数据'), '后端拒绝后展示阻止原因')
  await waitFor(() => statusCalls >= 2, '拒绝后同样用 GET 核对状态')
  const blockedText = textOf(React.tree())
  assert.ok(blockedText.includes('旧设置格式或取值不受支持（state.settings）'))
  assert.ok(blockedText.includes('任务记录（tasks:tasks.json）'))
  assert.ok(blockedText.includes('缓存（cache）'))
  assert.ok(blockedText.includes('backend-specific-reason'), '未知原因也必须原样展示')
  assert.ok(blockedText.includes('UNSUPPORTED_LEGACY_DATA'))
  assert.equal(blockedText.includes('迁移已完成'), false)
  assert.equal(starts.length, 1)
  assert.equal(buttonNamed(React.tree(), '确认开始迁移'), undefined)
  await prepare(React)
  assert.equal(starts.length, 1)
})

test('后端 retry.allowed=false 的失败态只允许刷新，不显示开始或重试入口', async t => {
  const failed = {
    state: 'importing', active: false, legacyAllowed: false, sourceRoot: 'C:/OldLibrary',
    attempt: { number: 1, id: 'attempt-1', startedAt: '2026-12-26T12:00:00.000Z', targetRoot: 'C:/NewLibrary' },
    targetRoot: 'C:/NewLibrary', status: 'failed',
    failure: { code: 'ACTIVATION_IMPORT_FAILED', message: 'Import failed safely', failedAt: '2026-12-26T12:00:01.000Z' },
    retry: { allowed: false, requiresNewTarget: true },
  }
  const api = {
    status: () => Promise.resolve(failed),
    start: () => { assert.fail('不允许重试时不能 POST') },
  }
  const React = createLiveReact()
  const { client } = loadClient(React, createPrimitivesStub())
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await waitFor(() => textOf(React.tree()).includes('迁移失败，当前未完成'), '失败态标注未完成')
  const content = textOf(React.tree())
  assert.ok(content.includes('Import failed safely'))
  assert.ok(content.includes('ACTIVATION_IMPORT_FAILED'))
  assert.ok(content.includes('后端未允许重试'))
  assert.equal(content.includes('迁移已完成'), false)
  assert.equal(textInput(React.tree()), undefined)
  assert.equal(toggle(React.tree()).props.disabled, true)
  assert.equal(buttonNamed(React.tree(), '确认开始迁移'), undefined)
  assert.ok(buttonNamed(React.tree(), '刷新状态'))
})

test('后端允许重试时自动换用新目录，需再次确认', async t => {
  const failedRetryable = {
    state: 'importing', active: false, legacyAllowed: false, sourceRoot: 'C:/OldLibrary',
    attempt: { number: 1, id: 'attempt-1', startedAt: '2026-12-26T12:00:00.000Z', targetRoot: 'C:/NewLibrary' },
    targetRoot: 'C:/NewLibrary', status: 'failed',
    failure: { code: 'ACTIVATION_IMPORT_FAILED', message: 'Import failed safely', failedAt: '2026-12-26T12:00:01.000Z' },
    retry: { allowed: true, requiresNewTarget: true },
  }
  const api = { status: () => Promise.resolve(failedRetryable), start: () => Promise.resolve(ACTIVE) }
  const React = createLiveReact()
  const { client } = loadClient(React, createPrimitivesStub())
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await prepare(React)
  assert.match(textOf(React.tree()), /自动.*新目录/)
})

test('迁移确认框用圆端描边 chevron 代替原生三角，展开收起由 details 控制', async t => {
  const React = createLiveReact(), { client } = loadClient(React, createPrimitivesStub())
  const api = { status: async () => LEGACY, start: async () => ACTIVE }
  React.mount(client.StorageMigrationCard, { view: 'page', api, pollMs: 5 })
  t.after(() => React.unmount())
  await settle()
  await prepare(React)
  const details = nodesOf(React.tree()).find(node => node.type === 'details')
  assert.ok(details, '迁移范围与保留项仍是 details，原生展开收起语义不变')
  assert.equal(details.props.open, undefined, '默认收起')
  assert.ok(hasClass(details, 'paper-migration-disclosure'))
  const summary = details.children.find(child => child?.type === 'summary')
  assert.ok(hasClass(summary, 'paper-migration-summary'))
  const chevron = byClass(summary, 'paper-migration-chevron')
  assert.equal(chevron.length, 1, 'summary 里有一个 chevron 容器')
  assert.equal(chevron[0].props['aria-hidden'], 'true', '图标只是装饰，读屏读文字')
  const svg = nodesOf(chevron[0]).find(node => node.type === 'svg')
  assert.ok(svg, 'chevron 是矢量描边，不是字符或伪元素')
  assert.equal(svg.props.viewBox, '0 0 16 16', '与 dsh-search 同款 16 视图盒')
  assert.equal(String(svg.props.width), '12', '复用 dsh-paper 的 chevronIcon 默认 12px，与全局 summary 图标同档')
  assert.equal(String(svg.props.height), '12')
  assert.equal(svg.props.fill, 'none')
  assert.equal(svg.props.stroke, 'currentColor')
  assert.equal(String(svg.props.strokeWidth), '1.6')
  assert.equal(svg.props.strokeLinecap, 'round', '圆端描边')
  assert.equal(svg.props.strokeLinejoin, 'round', '圆角')
  assert.equal(svg.props['aria-hidden'], 'true')
  const path = nodesOf(svg).find(node => node.type === 'path')
  assert.equal(path.props.d, 'M6 4l4 4-4 4', '收起时朝右，类似 >')
  const summaryText = summary.children.filter(child => typeof child === 'string').join('')
  assert.ok(summaryText.includes('迁移范围与保留项'), '文字仍在 summary 中')
  assert.ok(nodesOf(details).some(node => hasClass(node, 'paper-migration-omissions')), '披露正文仍作为 details 内容')
})
