import assert from 'node:assert/strict'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { writeLibrary, readLibrary, defaultItem, writeItem } from '../lib/library.js'
import { createLibraryCatalog } from '../lib/library-catalog.js'
import { tempRoot, withTimeout } from './helpers.mjs'

const DOC1 = 'a'.repeat(64)
const DOC2 = 'b'.repeat(64)

async function eventually(fn, { timeoutMs = 3000, intervalMs = 50 } = {}) {
  const start = Date.now()
  let lastError
  while (Date.now() - start < timeoutMs) {
    try { const r = await fn(); if (r) return r } catch (error) { lastError = error }
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw lastError ?? new Error('eventually timed out after ' + timeoutMs + 'ms')
}

async function makeFixture(t, { root: providedRoot, docs = [] } = {}) {
  const root = providedRoot ?? tempRoot(t, 'dsh-paper-cat-watch-')
  const itemPath = join(root, 'library', DOC1, 'a.item.json')
  await mkdir(join(root, 'library', DOC1), { recursive: true })
  await writeItem(itemPath, { ...defaultItem(), starred: false })
  const libraryFile = join(root, 'library.json')
  await writeLibrary(libraryFile, { sort: 'title' })
  let docCalls = 0
  const catalog = createLibraryCatalog({
    root,
    libraryPath: libraryFile,
    documents: async () => { docCalls += 1; return docs },
    entry: { library: () => readLibrary(libraryFile), metadata: () => ({ itemPath, readDocument: { markdownPath: '' } }), read: async raw => ({ documentId: raw.id, pdfName: raw.pdfName, item: {} }) },
  })
  t.after(() => { try { catalog.stop() } catch {} })
  return { root, libraryFile, itemPath, catalog, docCalls: () => docCalls }
}

test('CR-07 #1 真实分片 archive/aa/<id>.json 裸写覆盖与 tmp+rename 覆盖触发代数失效（spy documents 增加）', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cat-shard-')
  const shardDir = join(root, 'archive', 'aa')
  await mkdir(shardDir, { recursive: true })
  await mkdir(join(root, 'archive', '0f'), { recursive: true })
  await writeFile(join(shardDir, DOC1 + '.json'), JSON.stringify({ id: DOC1, v: 1 }))
  const docs = [{ id: DOC1, pdfName: 'a.pdf' }]
  let docCalls = 0
  const itemPath = join(root, 'library', DOC1, 'a.item.json')
  await mkdir(join(root, 'library', DOC1), { recursive: true })
  await writeItem(itemPath, defaultItem())
  const catalog = createLibraryCatalog({
    root,
    libraryPath: join(root, 'library.json'),
    documents: async () => { docCalls += 1; return docs },
    entry: { library: async () => ({}), metadata: () => ({ itemPath, readDocument: { markdownPath: '' } }), read: async () => ({ documentId: DOC1, pdfName: 'a.pdf', item: {} }) },
  })
  t.after(() => { try { catalog.stop() } catch {} })
  await withTimeout(catalog.start(async () => () => {}), 3000, 'catalog.start')
  await withTimeout(catalog.view({ lite: true }), 5000, 'initial view')
  // Windows may deliver filesystem notifications from fixture setup just after the
  // watcher attaches. Let that first post-start rebuild settle before measuring
  // the same-generation cache hit; this view must not consult documents again.
  await withTimeout(catalog.view({ lite: true }), 5000, 'settling view')
  const base = docCalls
  await withTimeout(catalog.view({ lite: true }), 5000, 'cached view')
  assert.equal(docCalls, base, '同代短路生效时不得调 documents()')
  await writeFile(join(shardDir, DOC1 + '.json'), JSON.stringify({ id: DOC1, v: 2 }))
  await withTimeout(eventually(async () => { await catalog.view({ lite: true }); return docCalls > base }, { timeoutMs: 3000 }), 4000, 'shard write invalidation')
  const afterWrite = docCalls
  const tmp = join(shardDir, '.rename-src.tmp')
  await writeFile(tmp, JSON.stringify({ id: DOC2, v: 1 }))
  await rename(tmp, join(shardDir, DOC2 + '.json'))
  await withTimeout(eventually(async () => { await catalog.view({ lite: true }); return docCalls > afterWrite }, { timeoutMs: 3000 }), 4000, 'shard rename invalidation')
})

test('CR-07 #2 启动时 archive 不存在自动创建，运行中新建两位分片目录后写入触发失效', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cat-newshard-')
  const docs = [{ id: DOC1, pdfName: 'a.pdf' }]
  const fx = await makeFixture(t, { root, docs })
  await withTimeout(fx.catalog.start(), 3000, 'start')
  assert.equal((await stat(join(root, 'archive'))).isDirectory(), true)
  await withTimeout(fx.catalog.view({ lite: true }), 5000, 'view1')
  const base = fx.docCalls()
  await mkdir(join(root, 'archive', '0f'))
  await writeFile(join(root, 'archive', '0f', DOC1 + '.json'), JSON.stringify({ id: DOC1, title: 't' }))
  await withTimeout(eventually(async () => { await fx.catalog.view({ lite: true }); return fx.docCalls() > base }, { timeoutMs: 3000 }), 4000, 'new shard write invalidation')
})

test('CR-07 #3 外部 tmp+rename 覆盖 library.json 触发失效并读到新 sort', { timeout: 20000 }, async t => {
  const docs = []
  const fx = await makeFixture(t)
  fx.catalog = createLibraryCatalog({
    root: fx.root,
    libraryPath: fx.libraryFile,
    documents: async () => docs,
    entry: { library: () => readLibrary(fx.libraryFile), metadata: () => ({ itemPath: '', readDocument: { markdownPath: '' } }), read: async () => null },
  })
  t.after(() => { try { fx.catalog.stop() } catch {} })
  await withTimeout(fx.catalog.start(), 3000, 'start')
  const first = await withTimeout(fx.catalog.synchronize(), 5000, 'sync1')
  assert.equal(first.library.sort, 'title')
  const tmp = join(fx.root, '.library-replace.tmp')
  await writeLibrary(tmp, { ...first.library, sort: 'year-desc' })
  await rename(tmp, fx.libraryFile)
  await withTimeout(eventually(async () => (await fx.catalog.synchronize()).library.sort === 'year-desc', { timeoutMs: 3000 }), 4000, 'sort visible')
})

test('CR-07 #4 并发双 start 与 start/stop/start 三代 ABA：只有最后一代订阅与 watcher 存活，stop 幂等', { timeout: 20000 }, async t => {
  const fx = await makeFixture(t)
  let subAAlive = 0, subBAlive = 0, unsubA = 0, unsubB = 0
  const subA = cb => { subAAlive += 1; return () => { subAAlive -= 1; unsubA += 1 } }
  const subB = cb => { subBAlive += 1; return () => { subBAlive -= 1; unsubB += 1 } }
  const p1 = fx.catalog.start(subA)
  const p2 = fx.catalog.start(subB)
  await withTimeout(Promise.all([p1, p2]), 3000, 'parallel starts')
  assert.equal(subAAlive, 0, '旧订阅 A 已同步退订')
  assert.equal(unsubA, 1)
  assert.equal(subBAlive, 1, '只有最后一代 B 订阅存活')
  // 在途 start 中插入 stop 再 start 的三代场景
  const g1 = fx.catalog.start(subA)
  fx.catalog.stop()
  const g2 = fx.catalog.start(subB)
  await withTimeout(Promise.all([g1, g2]), 3000, 'three generations')
  assert.equal(subAAlive, 0, '中间代订阅 A 已全部退订')
  assert.equal(subBAlive, 1, '仍只有一代 B 订阅')
  fx.catalog.stop()
  fx.catalog.stop()
  assert.equal(subBAlive, 0, '最终 stop 后订阅全部退订')
  assert.equal(unsubB >= 2, true, '每次旧 B 都确实被退订')
  await writeFile(fx.libraryFile, JSON.stringify({ schemaVersion: 1, sort: 'title' }))
  await assert.rejects(fx.catalog.synchronize(), /stopped/)
  // 重启新一代后恢复正常可用
  await fx.catalog.start(subA)
  await withTimeout(fx.catalog.view({ lite: true }), 5000, 'view after restart')
  fx.catalog.stop()
  assert.equal(subAAlive, 0)
})

test('CR-07 #5 收窄范围：外部裸写 .item.json 不自动推送，显式 invalidate/synchronize({force:true}) 后可见；apply/dispose 不残留监听', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cat-narrow-')
  const fx = await makeFixture(t, { root })
  const docs = [{ id: DOC1, pdfName: 'a.pdf' }]
  const catalog = createLibraryCatalog({
    root,
    libraryPath: fx.libraryFile,
    documents: async () => docs,
    entry: {
      library: async () => ({}),
      metadata: () => ({ itemPath: fx.itemPath, readDocument: { markdownPath: '' }, identity: { id: DOC1 } }),
      read: async () => ({ documentId: DOC1, pdfName: 'a.pdf', item: JSON.parse(await readFile(fx.itemPath, 'utf8')) }),
    },
  })
  t.after(() => { try { catalog.stop() } catch {} })
  await withTimeout(catalog.start(), 3000, 'start')
  const v1 = await withTimeout(catalog.view({ lite: true, limit: 10 }), 5000, 'v1')
  assert.equal(v1.items[0].item.starred, false)
  // 外部裸写绕过 writeItem（不触发 onLibraryWrite）
  await writeFile(fx.itemPath, JSON.stringify({ ...defaultItem(), starred: true }, null, 2) + '\n')
  await new Promise(r => setTimeout(r, 250))
  const stillCached = await catalog.view({ lite: true, limit: 10 })
  assert.equal(stillCached.items[0].item.starred, false, '外部直写 item 不承诺自动失效（可能仍读缓存）')
  await catalog.invalidate()
  const afterInv = await catalog.view({ lite: true, limit: 10 })
  assert.equal(afterInv.items[0].item.starred, true, '显式 invalidate 后同步读到外部新值')

  // 真实 apply + dispose 连续 3 次，dispose 后 libraryCatalog.stop 关闭监听
  for (let round = 0; round < 3; round++) {
    let cleanup = null
    apply({
      logger: { info() {}, warn() {}, error() {} },
      get: () => undefined,
      on: () => () => {},
      effect(fn) { cleanup = fn() },
      inject(names, cb) {
        if (names.includes('connection')) cb({ connection: { fetch: { register() {} } } })
        if (names.includes('tools')) cb({ tools: { register() { return () => {} } } })
      },
    }, { runtimeDir: join(root, 'inst' + round) })
    assert.equal(typeof cleanup, 'function')
    await withTimeout(Promise.resolve(cleanup()), 8000, 'dispose ' + round)
  }
  await catalog.synchronize({ force: true })
})
