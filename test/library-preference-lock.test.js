/**
 * F13：library.json 是**一份文件**，所有替换它的动作必须落在同一个读改写事务里。
 *
 * 报告实测的伤害：`Paper_library` 的 sort 读到旧库 → 界面那边刚建好一个集合 →
 * sort 用旧库整体替换 → 集合数从 1 变 0，而两次调用都返回 ok:true。
 * 偏好动作改的是"排序方式"，覆盖范围却是整份库（集合、保存搜索、标签颜色都在里面）。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { createSerialTail } from '../lib/serial-tail.js'
import { defaultItem, itemPathOf, libraryPathOf, readItem, readLibrary, writeItem, writeLibrary } from '../lib/library.js'
import { updateItemWithDocLock } from '../lib/item-write.js'
import { tempRoot as helpersRoot, withTimeout } from './helpers.mjs'
import { mkdir, stat } from 'node:fs/promises'
import { PaperRepository } from '../lib/storage.js'
import { createToolHost } from '../lib/tool-host.js'
import { tempRoot } from './helpers.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('F13 偏好动作与集合动作共用同一把库文件锁', async t => {
  const runtime = join(tempRoot(t, 'dsh-paper-library-lock-'), 'runtime')
  const libraryFile = join(runtime, 'library.json')
  const repository = new PaperRepository(runtime)
  await writeLibrary(libraryFile, {
    collections: [{ id: 'c1', name: '既有集合', parentId: null, documentIds: [] }],
  })
  const host = createToolHost({
    repository,
    root: runtime,
    libraryFile,
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    serializeLibrary: operation => operation(),
    libraryService: { handle: async () => ({}), load: async () => readLibrary(libraryFile) },
  })

  // 1) 确定性面：别人持着「library」这把锁时，偏好写入必须排队 —— 这就是"读到旧快照"的入口。
  const peer = new PaperRepository(runtime)
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const holding = peer.withNamedWrite('library', () => {
    entered()
    return new Promise(resolve => { release = resolve })
  })
  await started
  let settled = false
  const pending = host.runLibraryRequest({ action: 'sort', mode: 'title' })
    .then(result => { settled = true; return result })
  await wait(250)
  assert.equal(settled, false, '别人持锁时偏好写入必须排队')
  release()
  await holding
  assert.equal((await pending).ok, true)

  // 2) 集合没被偏好写入的旧快照抹掉，偏好本身也确实落盘了。
  const library = await readLibrary(libraryFile)
  assert.deepEqual(library.collections.map(row => row.id), ['c1'], '偏好写入不得连带删掉集合')
  assert.equal(library.sort, 'title')
})

function httpHost(config) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }, config)
  return {
    post: async body => {
      const response = await routes.get(`${API_BASE}/library`).fetch(new Request(`http://127.0.0.1${API_BASE}/library`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }))
      return { status: response.status, body: await response.json() }
    },
  }
}

test('CR-11 他人持 L1 300ms 时 POST /library sort 在 2.5s 内 200 返回且无 serializeLibrary 自死锁', { timeout: 10000 }, async t => {
  const runtime = join(tempRoot(t, 'dsh-paper-cr11-l1-'), 'runtime')
  const libraryFile = join(runtime, 'library.json')
  await writeLibrary(libraryFile, { collections: [{ id: 'keep-c', name: '保留集合', parentId: null, documentIds: [] }] })
  const peer = new PaperRepository(runtime)
  const api = httpHost({ runtimeDir: runtime })
  let release, enteredResolve
  const entered = new Promise(r => { enteredResolve = r })
  const holding = peer.withNamedWrite('library', async () => { enteredResolve(); await new Promise(r => { release = r }); await writeLibrary(libraryFile, { ...(await readLibrary(libraryFile)), hidden: ['starred'] }) })
  await entered
  const req = withTimeout(api.post({ action: 'sort', sort: 'title' }), 2500, 'POST sort under L1')
  await wait(300)
  release()
  await holding
  const res = await req
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const lib = await readLibrary(libraryFile)
  assert.equal(lib.sort, 'title')
  assert.equal(lib.collections.some(c => c.id === 'keep-c'), true, '并发写入与 sort 集合均不得丢')
  assert.equal(lib.hidden.includes('starred'), true, '锁内基于最新快照写而非旧快照回抹')
})

test('CR-11 20 轮并发 sort / group-pin / category-add 与 tool-host sort 混合不回抹集合', { timeout: 20000 }, async t => {
  const runtime = join(tempRoot(t, 'dsh-paper-cr11-mix-'), 'runtime')
  const libraryFile = libraryPathOf(runtime)
  await writeLibrary(libraryFile, { categories: ['C0'] })
  const repoA = new PaperRepository(runtime), repoB = new PaperRepository(runtime)
  const api = httpHost({ runtimeDir: runtime })
  const toolHost = createToolHost({
    repository: repoB, root: runtime, libraryFile,
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    serializeLibrary: createSerialTail(),
    libraryService: { handle: async () => null, load: async () => readLibrary(libraryFile) },
  })
  for (let i = 0; i < 20; i++) {
    const batch = await withTimeout(Promise.all([
      api.post({ action: 'sort', sort: i % 2 === 0 ? 'title' : 'added' }),
      api.post({ action: 'group-pin', category: 'C0', pinned: i % 2 === 0 }),
      api.post({ action: 'category-add', category: 'Extra' + i }),
      toolHost.runLibraryRequest({ action: 'sort', mode: i % 2 === 0 ? 'status' : 'title' }),
    ]), 8000, 'mixed round ' + i)
    for (const r of batch) assert.equal(r.ok === undefined ? r.status : (r.ok ? 200 : 500), 200, JSON.stringify(r))
  }
  const lib = await readLibrary(libraryFile)
  assert.equal(lib.categories.includes('C0'), true)
  assert.equal(lib.categories.includes('Extra19'), true)
  assert.equal(['title', 'added', 'status'].includes(lib.sort), true, 'sort 值来自完整某次写入: ' + lib.sort)
  await Promise.all([repoA.snapshot(), repoB.snapshot()])
})

test('CR-11 category-rename 与并发 tag 写交错 20 轮：无锁超时、非匹配四态不动', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr11-rename-tag-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const ids = ['a', 'b', 'c', 'd'].map(c => c.repeat(64))
  const pdfNames = ['RMatch.pdf', 'RNoFile.pdf', 'RDefault.pdf', 'RFuture.pdf']
  const paths = []
  for (let i = 0; i < 4; i++) {
    const dir = join(runtime, 'library', ids[i])
    await mkdir(dir, { recursive: true })
    await repository.update(state => { state.documents[ids[i]] = { id: ids[i], pdfName: pdfNames[i], pdfPath: join(dir, pdfNames[i]), artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' }, hidden: false } })
    paths.push(itemPathOf(runtime, (await repository.snapshot()).documents[ids[i]]))
  }
  await writeItem(paths[0], { ...defaultItem(), tags: ['OrigCat'] })
  await writeItem(paths[2], { ...defaultItem(), tags: ['other'], added: '' })
  await writeFileRaw(paths[3], JSON.stringify({ ...defaultItem(), tags: [], added: '', schemaVersion: 99 }, null, 2))
  const before2 = (await stat(paths[2])).mtimeMs, bytes2 = await readItem(paths[2])
  const api = httpHost({ runtimeDir: runtime })
  await api.post({ action: 'category-add', category: 'OrigCat' })
  for (let round = 0; round < 20; round++) {
    const from = round === 0 ? 'OrigCat' : 'Next' + (round - 1)
    const to = 'Next' + round
    const [ren, tagRes] = await withTimeout(Promise.all([
      api.post({ action: 'category-rename', category: from, next: to }),
      api.post({ action: 'tag', documentId: ids[0], tag: 'T' + (round % 10) }),
    ]), 8000, 'rename+tag round ' + round)
    assert.equal(ren.status, 200, JSON.stringify(ren.body))
    assert.deepEqual(ren.body.failures, [])
    assert.equal(tagRes.status, 200, JSON.stringify(tagRes.body))
  }
  const finalItem = await readItem(paths[0])
  assert.equal(finalItem.tags.includes('Next19'), true)
  for (let k = 0; k < 10; k++) assert.equal(finalItem.tags.includes('T' + k), true, '丢失并发 tag T' + k)
  const { readFile } = await import('node:fs/promises')
  assert.equal((await readdirCheck(paths[1])), false, '无 item 文件者不得新建')
  assert.equal((await stat(paths[2])).mtimeMs, before2, '非匹配项 mtime 不变')
  assert.deepEqual(await readItem(paths[2]), bytes2)
  assert.equal(JSON.parse(await readFile(paths[3], 'utf8')).schemaVersion, 99)
})

async function writeFileRaw(p, content) { const { writeFile } = await import('node:fs/promises'); await writeFile(p, content) }
async function readdirCheck(p) { const { access } = await import('node:fs/promises'); try { await access(p); return true } catch { return false } }
