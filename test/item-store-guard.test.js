/**
 * 「这篇的标记写到哪儿」缺失时必须报错，而不是静默成功。
 *
 * D127 之前入库的记录没有 `artifact`，`itemPathOf` 对它们返回 `''`（D101：绝不抛）。
 * 条目文件是星标/状态/标签/回收站的唯一落点，定位不到就意味着这次写入一定不会发生 ——
 * 旧口径回 200 + 默认条目，于是「移入回收站」报成功、回收站里却看不到它。
 *
 * 唯一的例外是 `opened` / `progress`：阅读时的被动记账，仍然降级成 `stored: false`。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { createToolHost } from '../lib/tool-host.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot } from './helpers.mjs'

const A = 'a'.repeat(64)

/** 宿主替身：只挂精确路由（与 open-status.test.js 同法）。 */
function host(config) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const call = async (method, path, body) => {
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { post: (path, body) => call('POST', path, body) }
}

/** 种一条 D127 之前的非 sidecar 记录：没有 `artifact`，于是没有条目位置。 */
async function seedLegacy(t) {
  const root = tempRoot(t, 'dsh-paper-item-store-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  await repository.update(state => {
    state.documents[A] = {
      id: A,
      pdfName: 'legacy.pdf',
      pdfPath: join(root, 'papers', 'legacy.pdf'),
      readyAt: '2026-01-01T00:00:00.000Z',
      lastUsedAt: '2026-01-01T00:00:00.000Z',
      hidden: false,
    }
  })
  return { root, runtime, api: host({ runtimeDir: runtime }) }
}

test('非 sidecar 记录上的写操作一律 409，并按动作说清「无法做什么」', async t => {
  const { api } = await seedLegacy(t)
  const cases = [
    ['trash', /无法移入回收站/],
    ['restore', /无法从回收站还原/],
    ['star', /无法修改星标/],
    ['pin', /无法修改置顶/],
    ['status', /无法修改阅读状态/],
    ['tag', /无法添加标签/],
    ['untag', /无法移除标签/],
  ]
  for (const [action, pattern] of cases) {
    const result = await api.post('/library', { documentId: A, action, tag: 'x', status: 'read' })
    assert.equal(result.status, 409, action + ' 必须失败，不许报成功')
    assert.match(result.body.error, /没有条目位置/)
    assert.match(result.body.error, pattern)
    assert.equal(result.body.reason, 'no-item-store')
  }
})

test('被动记账仍然降级：opened / progress 回 200 + stored:false，不把阅读页变成错误', async t => {
  const { api } = await seedLegacy(t)
  for (const body of [{ action: 'opened' }, { action: 'progress', ratio: 0.5 }]) {
    const result = await api.post('/library', { documentId: A, ...body })
    assert.equal(result.status, 200, body.action + ' 不该报错')
    assert.equal(result.body.stored, false)
    assert.equal(result.body.item.trashed, false)
  }
})

test('清空回收站跳过这类记录而不是崩：它们本来就不在回收站', async t => {
  const { api } = await seedLegacy(t)
  const result = await api.post('/library', { action: 'empty-trash' })
  assert.equal(result.status, 200)
  assert.equal(result.body.purged, 0)
  assert.deepEqual(result.body.failures, [])
})

test('模型侧同一件事：trash 不报成功，原因写进 failures', async t => {
  const root = tempRoot(t, 'dsh-paper-item-store-tool-')
  const repository = new PaperRepository(root)
  await repository.update(state => {
    state.documents[A] = { id: A, pdfName: 'legacy.pdf', pdfPath: join(root, 'papers', 'legacy.pdf') }
  })
  const { updateItemWithDocLock } = await import('../lib/item-write.js')
  const host = createToolHost({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    root,
    repository,
    updateItem: (id, fn) => updateItemWithDocLock(repository, id, fn),
    serializeLibrary: operation => operation(),
    libraryDocumentOf: async () => ({ id: A, pdfName: 'legacy.pdf', pdfPath: join(root, 'papers', 'legacy.pdf') }),
  })
  const result = await host.runLibraryRequest({ action: 'trash', documentIds: [A] })
  assert.equal(result.ok, false, 'ok 必须是 false')
  assert.match(result.notice, /0 篇移入了回收站/)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0], /没有条目位置/)
  assert.match(result.failures[0], /无法移入回收站/)
})
