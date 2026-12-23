/**
 * 接缝：客户端「打开论文」发出的那一个请求，**原样喂给宿主路由**，看状态有没有真的变。
 *
 * 两半各自都有用例（client 断言请求体带 advanceStatus；host 断言带这个标志会推状态），
 * 但没有任何一条**把两半接起来** —— 名字对不上（`advanceStatus` vs `advance`）时两边都会是绿的。
 * 这条用例把客户端的请求体直接交给宿主路由，是这条链路上唯一能抓住这类错位的检查。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { createReactStub, loadClient, mountLibraryView, tempRoot } from './helpers.mjs'

const A = 'a'.repeat(64)

/** 宿主替身：精确路由（与 batch-api.test.js 同法）。 */
function host(runtimeDir) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, { runtimeDir })
  return async (path, body) => {
    const response = await routes.get(`${API_BASE}${path}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    }))
    return { status: response.status, body: await response.json() }
  }
}

/** sidecar 形态的一篇论文 + 一个状态已知的 item.json。 */
async function seed(t, status) {
  const root = tempRoot(t, 'dsh-paper-seam-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const dir = join(runtime, 'library', A)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'paper.md'), '# A\n正文\n')
  await writeFile(join(dir, 'paper.outline.md'), '- A\n')
  await writeFile(join(dir, 'paper.item.json'), JSON.stringify({
    schemaVersion: 1, starred: false, pinned: false, status, tags: [], added: '2026-10-01T00:00:00.000Z',
    lastOpened: null, progress: null, trashed: false, trashedAt: null,
  }))
  await repository.update(state => {
    state.documents[A] = {
      id: A,
      pdfName: 'paper.pdf',
      pdfPath: join(dir, 'paper.pdf'),
      readyAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      hidden: false,
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
    }
    state.selections['session-1'] = { documentIds: [A], desired: [], delivered: [], deliveredUnavailable: [] }
  })
  return { root, runtime, itemPath: join(dir, 'paper.item.json') }
}

test('接缝：主栏双击论文发出的请求，喂给宿主后状态真的从「未读」变成「在读」', async t => {
  const { runtime, itemPath } = await seed(t, 'unread')
  const post = host(runtime)
  const React = createReactStub()
  const { client } = loadClient(React)
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const path = String(url).slice(API_BASE.length).split('?')[0]
    const body = options?.body ? JSON.parse(options.body) : null
    calls.push({ path, body })
    const value = path === '/library' ? { library: { categories: [], sort: 'added' }, items: [{ documentId: A, pdfName: 'paper.pdf', pdfPath: 'C:\\p\\paper.pdf', markdownPath: 'C:\\p\\paper.md', available: true, item: { schemaVersion: 1, starred: false, pinned: false, status: 'unread', tags: [], added: '2026-10-01T00:00:00.000Z', lastOpened: null, progress: null, trashed: false, trashedAt: null } }], readStatuses: ['unread', 'reading', 'read'], sortModes: ['added', 'title', 'opened'], maxCategories: 12, viewKeys: ['all'] } : {}
    return { ok: true, status: 200, json: async () => value }
  }
  t.after(() => { globalThis.fetch = real })

  const { render } = mountLibraryView(client, React)
  await client.loadLibraryView()
  await new Promise(resolve => setTimeout(resolve, 0))
  const find = (tree, label) => {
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
  // 与生产同路：双击中栏论文行。
  const rows = (() => {
    const found = []
    const walk = node => {
      if (node === null || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.props?.className === 'paper-lib-row') found.push(node)
      ;(Array.isArray(node.children) ? node.children : []).forEach(walk)
    }
    walk(render())
    return found
  })()
  assert.equal(rows.length, 1, '中栏要有一行')
  rows[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(find(render(), '打开论文'), null, '详情不另放打开按钮')
  await rows[0].props.onDoubleClick()

  // 客户端发出去的那一条请求体，原样交给宿主。
  const opened = calls.filter(call => call.path === '/library' && call.body?.action === 'opened')
  assert.equal(opened.length, 1, '打开只发一次写请求')
  const echoed = await post('/library', opened[0].body)
  assert.equal(echoed.status, 200)
  assert.equal(echoed.body.item.status, 'reading', '客户端的请求体喂给宿主之后，状态必须真的变')
  // 磁盘上也真的变了 —— 不是只回了个好看的响应。
  assert.equal(JSON.parse(await readFile(itemPath, 'utf8')).status, 'reading')
})
