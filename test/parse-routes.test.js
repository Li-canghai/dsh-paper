/**
 * 右栏「解析」Tab 的**宿主路由**接线（不是服务层）。
 *
 * 服务层已在 parse-export.test.js 逐条钉过；这里只证明路由确实把它接上了、入参校验在
 * 路由这一层生效、以及这一族路由**不碰文献库**（state.json 的 documents / selections 都不动）。
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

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
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body), routes }
}

test('六条解析路由都注册了，/parse-add 挑出不是 PDF 的输入，/parse-start 才是点火那一下', async t => {
  const root = tempRoot(t, 'dsh-paper-parse-routes-')
  const runtime = join(root, 'runtime')
  await mkdir(join(runtime), { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const api = host({
    runtimeDir: runtime,
    sdkParse: async input => {
      await mkdir(join(input.outputDir, 'images'), { recursive: true })
      await writeFile(join(input.outputDir, 'full.md'), '# Routed\n\n![f](images/f.jpg)\n')
      await writeFile(join(input.outputDir, 'images', 'f.jpg'), 'IMG')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
    },
  })
  for (const path of ['/parse-list', '/parse-add', '/parse-scan', '/parse-start', '/parse-remove', '/parse-retry']) {
    assert.ok(api.routes.has(`${API_BASE}${path}`), `${path} 必须注册`)
  }
  // 空清单：一片空白也是合法响应，不是 500。
  const empty = await api.get('/parse-list')
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body.items, [])
  assert.equal(empty.body.limits.concurrency > 0, true, '并发上限来自文献库那份 resolver')

  // 取一个真 PDF 加进去；另一个路径不存在 —— 它必须进 failures 而不是让整批失败。
  const dir = join(root, 'papers')
  await mkdir(dir, { recursive: true })
  const pdf = join(dir, 'ok.pdf')
  await writeFile(pdf, '%PDF-1.7 routed')
  const added = await api.post('/parse-add', { paths: [pdf, join(dir, 'missing.pdf'), ''] })
  assert.equal(added.status, 200)
  assert.equal(added.body.added.length, 1)
  assert.equal(added.body.failures.length, 1, '不存在的路径要单独报出来')
  assert.equal(added.body.failures[0].path, join(dir, 'missing.pdf'))
  // 🔴 加进来只是**排进待办**：不点「开始解析」一个 MinerU 调用都不发（那要花钱）。
  assert.equal(added.body.items.length, 1)
  assert.equal(added.body.items[0].status, 'pending')
  const { readFile: readBefore } = await import('node:fs/promises')
  assert.equal(await readBefore(join(dir, 'ok.md'), 'utf8').catch(() => null), null, '还没开始，不该有产物')

  const started = await api.post('/parse-start', {})
  assert.equal(started.status, 200)
  assert.equal(started.body.started, 1)

  // 解析在后台跑：等它落地（面板就是 2 秒一拍看这个清单）。
  const deadline = Date.now() + 10000
  let items = started.body.items
  while (items.length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25))
    items = (await api.get('/parse-list')).body.items
  }
  assert.deepEqual(items, [], '解析成功后清单里不该再留着它')
  const { readFile } = await import('node:fs/promises')
  assert.equal(await readFile(join(dir, 'ok.md'), 'utf8'), '# Routed\n\n![f](images/f.jpg)\n')

  // 🔴 这一族路由不碰文献库：document 与 selection 都没动过。
  const repository = new PaperRepository(runtime)
  const state = await repository.snapshot()
  assert.deepEqual(Object.keys(state.documents), [])
  assert.deepEqual(state.selections, {})
  await waitForQuietRuntime(runtime)
})

test('/parse-add 的入参校验：没有路径 / 超上限都当场拒绝', async t => {
  const root = tempRoot(t, 'dsh-paper-parse-routes-')
  const runtime = join(root, 'runtime')
  await mkdir(runtime, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const api = host({ runtimeDir: runtime })
  assert.equal((await api.post('/parse-add', {})).status, 400)
  assert.equal((await api.post('/parse-add', { paths: [] })).status, 400)
  assert.equal((await api.post('/parse-add', { paths: new Array(501).fill('D:\\x.pdf') })).status, 400)
  // 移除一个不存在的条目：不是 500，如实回 removed:false。
  const removed = await api.post('/parse-remove', { id: 'nope' })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.removed, false)
  await waitForQuietRuntime(runtime)
})
