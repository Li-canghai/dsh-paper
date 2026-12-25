/**
 * 库记录 ↔ 工作区目录的绑定。
 *
 * D128 之后 PDF 本体只在 runtime，用户工作区里那个文件夹是「配套 .md / Source/ /
 * Thought.md 该放哪」的唯一答案。这组用例钉住：
 *   - 入库时把它记进**记录**（过去只记进任务，任务被 compact 掉就没了）；
 *   - 重解析不把它抹掉；
 *   - runtime 之内的路径一律不进记录（那是副本位置，不是用户目录）；
 *   - bind 只按内容哈希补绑，且一个字节都不往用户目录里写。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { createToolHost } from '../lib/tool-host.js'
import { PaperRepository } from '../lib/storage.js'
import { storePathsOf } from '../lib/store-paths.js'
import { effectiveMetadata, updateMetadata } from '../lib/paper-metadata.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** 一次假的 MinerU 解析：写出 Markdown，回 MCP 风格的结果。 */
function fakeParse(markdown = '# Parsed\n') {
  return async input => {
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'full.md'), markdown)
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
}

/** 与 parse-routes.test.js 同形的宿主夹具：只接 connection / tools 两条注入。 */
function host(config) {
  const routes = new Map()
  const tools = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register(definition) { tools.set(definition.name, definition) } } })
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
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body), routes, tools }
}

/** 一个用户论文目录 + 已入库好的那篇；返回记录 id 与两个根。 */
async function seed(t, prefix) {
  const root = tempRoot(t, prefix)
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'attention.pdf')
  await writeFile(pdfPath, '%PDF-1.7 attention')
  const repository = new PaperRepository(runtime)
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  await resolver.add(pdfPath, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  const id = Object.keys(state.documents)[0]
  assert.equal(typeof id, 'string', '这篇必须先入库成功')
  return { root, runtime, userDir, pdfPath, repository, resolver, id }
}

test('入库时把用户目录记进记录（不是只记进任务）', async t => {
  const { userDir, repository, id, runtime } = await seed(t, 'dsh-paper-bind-record-')
  const state = await repository.snapshot()
  assert.equal(state.documents[id].sourceDir, userDir)
  await waitForQuietRuntime(runtime)
})

test('workspace PDF identity survives renaming, cold archival and tool lookup', async t => {
  const { repository, id, runtime, userDir, pdfPath } = await seed(t, 'dsh-paper-source-identity-')
  const original = await readFile(pdfPath)
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, document => { document.pdfName = 'Renamed in library.pdf'; document.hidden = true }))
  await repository.compact({ hiddenLimit: 0 })
  const cold = await repository.archivedDocument(id)
  assert.equal(cold.sourceDir, userDir)
  assert.equal(cold.sourcePdfPath, pdfPath)
  const api = host({ runtimeDir: runtime })
  await api.get('/state?sessionId=session-1')
  const get = await api.tools.get('Paper_library').execute({ action: 'get', paper: pdfPath })
  assert.equal(get.ok, true, get.notice)
  assert.equal(get.papers[0].documentId, id)
  assert.equal(get.papers[0].sourcePdfPath, pdfPath)
  const meta = await api.tools.get('Paper_read').execute({ action: 'meta', paper: pdfPath })
  assert.equal(meta.ok, true, meta.notice)
  assert.equal(meta.paper.sourceDir, userDir)
  assert.equal(meta.paper.sourcePdfPath, pdfPath)
  const unbound = await api.tools.get('Paper_library').execute({ action: 'unbind', paper: id })
  assert.equal(unbound.ok, true, unbound.notice)
  assert.equal(unbound.papers[0].sourcePdfPath, undefined)
  const after = await repository.archivedDocument(id)
  assert.equal(after.sourceDir, undefined)
  assert.equal(after.sourcePdfPath, undefined)
  assert.deepEqual(await readFile(pdfPath), original)
  assert.equal(await waitForQuietRuntime(runtime), true)
})

test('重解析不抹掉绑定：reparse 不带 sourceDir，只能靠继承', async t => {
  const { repository, resolver, id, userDir, runtime } = await seed(t, 'dsh-paper-bind-reparse-')
  await resolver.reparse(id, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  assert.equal(state.documents[id].sourceDir, userDir, 'reparse 之后绑定必须还在')
  await waitForQuietRuntime(runtime)
})

for (const cold of [false, true]) {
  test(`reparse retains manual bibliography, clear markers and provenance (cold=${cold})`, async t => {
    const { repository, resolver, id, runtime } = await seed(t, 'dsh-paper-bibliography-reparse-')
    await updateMetadata(repository, id, { publisher: '', volume: 'Manual Volume', year: '2017' })
    if (cold) {
      await repository.withDocumentWrite(id, () => repository.updateDocument(id, record => { record.hidden = true }))
      await repository.compact({ hiddenLimit: 0 })
    }
    await resolver.reparse(id, 'session-1')
    await resolver.queue
    const raw = (await repository.snapshot()).documents[id]
    const metadata = await effectiveMetadata(raw)
    assert.equal(metadata.bibliography.volume, 'Manual Volume')
    assert.equal(metadata.bibliography.publisher, '')
    assert.equal(metadata.year, '2017')
    assert.equal(metadata.metadataSources.volume.provider, 'manual')
    assert.ok(metadata.clearedMetadata.includes('publisher'))
    await waitForQuietRuntime(runtime)
  })
}
test('冷归档论文重解析仍保留工作文件夹绑定（继承必须看冷记录）', async t => {
  const { repository, resolver, id, userDir, pdfPath, runtime } = await seed(t, 'dsh-paper-bind-cold-')
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, document => { document.hidden = true }))
  await repository.compact({ hiddenLimit: 0 })
  assert.equal((await repository.snapshot()).documents[id], undefined, '夹具：这篇已被挪进冷归档')
  // 绑定在冷记录里（sidecar 的 writeArchivedRecord 只留定位字段，元数据靠 manifest 活下来）。
  const cold = await repository.archivedDocument(id)
  assert.equal(cold.sourceDir, userDir)
  assert.equal(cold.sourcePdfPath, pdfPath)

  await resolver.reparse(id, 'session-1')
  await resolver.queue

  // 🔴 发布时只从 state.documents 继承的话，这一篇的绑定就没了 —— 而重解析不带 sourceDir，
  // 事后没有任何办法推回「这篇论文在用户工作区的哪个文件夹」。
  const after = (await repository.snapshot()).documents[id]
  assert.equal(after.sourceDir, userDir, '重解析后绑定必须还在')
  assert.equal(after.sourcePdfPath, pdfPath)
  await waitForQuietRuntime(runtime)
})

test('runtime 之内的路径不进记录：那是副本位置，不是用户目录', async t => {
  const { repository, resolver, id, runtime } = await seed(t, 'dsh-paper-bind-guard-')
  // 先抹掉绑定，模拟「旧版本入库、没有绑定」的那批。
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, document => { delete document.sourceDir }))
  const record = (await repository.snapshot()).documents[id]
  const copy = storePathsOf(runtime, { id, pdfName: record.pdfName }).pdf
  // 直接拿 runtime 副本再 add 一次：fallback 算出来的目录就在 runtime 里。
  await resolver.add(copy, 'session-1')
  await resolver.queue
  const after = (await repository.snapshot()).documents[id]
  assert.equal(after.sourceDir, undefined, 'runtime 内的目录不得冒充用户目录')
  await waitForQuietRuntime(runtime)
})

test('bind：按内容哈希补绑，重复跑是幂等的，且不往用户目录写任何东西', async t => {
  const { runtime, userDir, repository, id } = await seed(t, 'dsh-paper-bind-route-')
  // 抹掉绑定 —— 这批 73 篇的现状。
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, document => { delete document.sourceDir }))
  const before = (await readdir(userDir)).sort()

  const api = host({ runtimeDir: runtime })
  const first = await api.post('/library', { action: 'bind', dir: userDir })
  assert.equal(first.status, 200)
  assert.equal(first.body.ok, true)
  assert.equal(first.body.scanned, 1)
  assert.equal(first.body.bound.length, 1)
  assert.equal(first.body.bound[0].documentId, id)
  assert.equal(first.body.bound[0].sourceDir, userDir)
  assert.equal((await repository.snapshot()).documents[id].sourceDir, userDir)

  const again = await api.post('/library', { action: 'bind', dir: userDir })
  assert.equal(again.body.bound.length, 0, '已经绑好的不再写')
  assert.equal(again.body.already, 1)

  // 绑上不等于读得到：库视图是一份**白名单投影**，漏加字段时模型照样看不见
  // （实测就是这么漏过一次）。所以这里按模型真正走的那条路再验一遍。
  const view = await api.get('/library')
  assert.equal(view.status, 200)
  const row = view.body.items.find(entry => entry.documentId === id)
  assert.equal(row?.sourceDir, userDir, '库视图必须把 sourceDir 透出来')
  // 能不能读也在这条路上算：假解析写的 `# Parsed` 没有块标记，所以 readable 必须是 false。
  // （有标记但读不了的另一种情况由 readableOf 的缓存键覆盖，这里钉的是「没有标记 ≠ 能读」。）
  assert.equal(row?.readable, false, '没有块标记的正文算读不了：跨篇检索看不见它')

  assert.deepEqual((await readdir(userDir)).sort(), before, 'bind 不得改动用户目录')
  await waitForQuietRuntime(runtime)
})

test('bind：库里没有的 PDF 报成 unknown，而不是假装绑上了', async t => {
  const root = tempRoot(t, 'dsh-paper-bind-unknown-')
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'outside')
  await mkdir(userDir, { recursive: true })
  await writeFile(join(userDir, 'stranger.pdf'), '%PDF-1.7 never ingested')
  const api = host({ runtimeDir: runtime })
  const result = await api.post('/library', { action: 'bind', dir: userDir })
  assert.equal(result.status, 200)
  assert.equal(result.body.bound.length, 0)
  assert.equal(result.body.unknown.length, 1)
  assert.match(result.body.unknown[0], /stranger\.pdf$/)
})

test('模型侧也走同一个实现：runLibraryRequest 只把 dir 递下去，不自己再写一套', async () => {
  const seen = []
  const host = createToolHost({
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    root: 'C:\\nowhere',
    repository: {},
    bindSourceDirs: async dirText => {
      seen.push(dirText)
      return { ok: true, scanned: 2, already: 0, bound: [], unknown: [], failures: [] }
    },
  })
  const result = await host.runLibraryRequest({ action: 'bind', dir: 'C:\\papers\\a\nC:\\papers\\b' })
  assert.equal(result.ok, true)
  assert.equal(result.scanned, 2)
  assert.deepEqual(seen, ['C:\\papers\\a\nC:\\papers\\b'])

  // 宿主没给这个能力时说清楚，而不是静默什么都不做。
  const bare = createToolHost({ ctx: { logger: {} }, root: '', repository: {} })
  const refused = await bare.runLibraryRequest({ action: 'bind', dir: 'x' })
  assert.equal(refused.ok, false)
  assert.match(refused.notice, /没有提供目录绑定能力/)
})

test('bind：相对路径直接拒绝，不去猜工作目录', async t => {
  const root = tempRoot(t, 'dsh-paper-bind-relative-')
  const api = host({ runtimeDir: join(root, 'runtime') })
  const result = await api.post('/library', { action: 'bind', dir: 'relative/path' })
  assert.equal(result.status, 400)
  assert.match(result.body.error, /绝对路径/)
})


test('rebind：PDF 换了版本（哈希对不上）也能把旧记录指到新文件夹', async t => {
  const { root, repository, id, runtime } = await seed(t, 'dsh-paper-rebind-')
  // 模拟「重新下载了一版」：文件名相同、内容不同 → 哈希变了，bind 从磁盘出发永远认不出来。
  const v3 = join(root, 'oblivion-v3')
  await mkdir(v3, { recursive: true })
  await writeFile(join(v3, 'oblivion.pdf'), '%PDF-1.7 v3 different bytes')

  const api = host({ runtimeDir: runtime })
  const bind = await api.post('/library', { action: 'bind', dir: v3 })
  assert.equal(bind.body.bound.length, 0, '内容变了，bind 认不出来')
  assert.equal(bind.body.unknown.length, 1)

  const tool = api.tools.get('Paper_library')
  assert.ok(tool, 'Paper_library 必须注册')
  const value = await tool.execute({ action: 'rebind', paper: id, dir: v3 }, { agent: { session: { id: 's1' } } })
  assert.equal(value.ok, true)
  assert.equal(value.papers[0].sourceDir, v3)
  assert.match(value.notice, /内容不同/, '要说明库里的仍是旧那份，别让人以为正文也换了')
  assert.equal((await repository.snapshot()).documents[id].sourceDir, v3)
  await waitForQuietRuntime(runtime)
})

test('bind 预演不动记录：dryRun 只报会绑成什么', async t => {
  const { repository, id, runtime, userDir } = await seed(t, 'dsh-paper-bind-dry-')
  // 先把绑定抹掉，再预演一遍。
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, document => { delete document.sourceDir }))
  const api = host({ runtimeDir: runtime })

  const dry = await api.post('/library', { action: 'bind', dir: userDir, dryRun: true })
  assert.equal(dry.status, 200)
  assert.equal(dry.body.dryRun, true)
  assert.equal(dry.body.bound.length, 1, '预演照样报会绑哪一篇')
  assert.equal('sourceDir' in (await repository.snapshot()).documents[id], false, '预演不许写记录')

  const real = await api.post('/library', { action: 'bind', dir: userDir })
  assert.equal(real.body.dryRun, undefined)
  assert.equal((await repository.snapshot()).documents[id].sourceDir, userDir)
  await waitForQuietRuntime(runtime)
})

test('unbind：清空源目录，其他字段一个都不动', async t => {
  const { repository, id, runtime, userDir } = await seed(t, 'dsh-paper-unbind-')
  const api = host({ runtimeDir: runtime })
  const tool = api.tools.get('Paper_library')
  const before = (await repository.snapshot()).documents[id]
  assert.equal(before.sourceDir, userDir)

  const value = await tool.execute({ action: 'unbind', paper: id }, {})
  assert.equal(value.ok, true)
  assert.equal('sourceDir' in value.papers[0], false, '解绑后不挂空键')
  const after = (await repository.snapshot()).documents[id]
  assert.equal('sourceDir' in after, false)
  assert.equal(after.pdfName, before.pdfName, '只动 sourceDir 一个字段')
  await waitForQuietRuntime(runtime)
})

test('rebind：不存在的目录、runtime 目录与相对路径都拒绝', async t => {
  const { id, runtime, userDir } = await seed(t, 'dsh-paper-rebind-reject-')
  const api = host({ runtimeDir: runtime })
  const tool = api.tools.get('Paper_library')

  const missing = await tool.execute({ action: 'rebind', paper: id, dir: join(userDir, 'nope') }, {})
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /不存在或不是目录/)

  const inner = await tool.execute({ action: 'rebind', paper: id, dir: join(runtime, 'library') }, {})
  assert.equal(inner.ok, false)
  assert.match(inner.notice, /运行目录/)

  const relative = await tool.execute({ action: 'rebind', paper: id, dir: 'papers/v3' }, {})
  assert.equal(relative.ok, false)
  assert.match(relative.notice, /绝对路径/)
  await waitForQuietRuntime(runtime)
})



function withTimeout(promise, ms, label = 'op') {
  let timer
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT ' + label)), ms); timer.unref?.() }),
  ])
}

test('CR-08: updateDocument 必须持 L2 且 withDocumentWrite 不可重入（立即失败不空等）', { timeout: 15000 }, async t => {
  const { repository, id, runtime } = await seed(t, 'dsh-paper-a1-lock-assert-')
  await assert.rejects(withTimeout(repository.updateDocument(id, d => { d.hidden = true }), 500), /updateDocument 必须在 withDocumentWrite/)
  await assert.rejects(withTimeout(repository.withDocumentWrite(id, () => repository.withDocumentWrite(id, () => {})), 500), /不可重入/)
  assert.equal(repository.holdsDocumentWrite(id), false)
  await repository.withDocumentWrite(id, () => { assert.equal(repository.holdsDocumentWrite(id), true) })
  assert.equal(await waitForQuietRuntime(runtime), true)
})

test('CR-08: 冷归档记录支持 unbind/rebind 与 bind 补绑且不复活进热表', { timeout: 20000 }, async t => {
  const { repository, id, runtime, userDir, root } = await seed(t, 'dsh-paper-a1-cold-bind-')
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, d => { d.hidden = true }))
  await repository.compact({ hiddenLimit: 0 })
  assert.equal((await repository.snapshot()).documents[id], undefined)
  const api = host({ runtimeDir: runtime })
  await new Promise(r => setTimeout(r, 400))
  await waitForQuietRuntime(runtime)
  const tool = api.tools.get('Paper_library')

  const unb = await tool.execute({ action: 'unbind', paper: id }, {})
  assert.equal(unb.ok, true, unb.notice)
  assert.equal((await repository.archivedDocument(id)).sourceDir, undefined)

  const v2dir = join(root, 'rebind-cold')
  await mkdir(v2dir, { recursive: true })
  const reb = await tool.execute({ action: 'rebind', paper: id, dir: v2dir }, {})
  assert.equal(reb.ok, true, reb.notice)
  assert.equal((await repository.archivedDocument(id)).sourceDir, v2dir)
  assert.equal((await repository.snapshot()).documents[id], undefined, '冷记录绑定后仍留在冷表')

  await tool.execute({ action: 'unbind', paper: id }, {})
  const { copyFile } = await import('node:fs/promises')
  const cp = join(v2dir, 'dup.pdf')
  await copyFile(join(userDir, 'attention.pdf'), cp)
  const b = await api.post('/library', { action: 'bind', dir: v2dir })
  assert.equal(b.status, 200)
  assert.equal(b.body.bound.length, 1, JSON.stringify(b.body))
  const cold = await repository.archivedDocument(id)
  assert.equal(cold.sourceDir, v2dir)
  assert.equal(cold.sourcePdfPath, cp)
  assert.equal((await repository.snapshot()).documents[id], undefined)
  await waitForQuietRuntime(runtime)
})

test('CR-08: rename 与并发 rebind 交错不产生不一致 sourceDir', { timeout: 25000 }, async t => {
  const { repository, id, runtime, root, userDir } = await seed(t, 'dsh-paper-a1-rename-rebind-')
  const { renameDocument } = await import('../lib/rename-document.js')
  const api = host({ runtimeDir: runtime })
  await new Promise(r => setTimeout(r, 400))
  await waitForQuietRuntime(runtime)
  const dirs = [userDir]
  for (let i = 1; i <= 4; i++) { const d = join(root, 'bind-dir-' + i); await mkdir(d); dirs.push(d) }
  for (let round = 0; round < 6; round++) {
    const target = dirs[round % dirs.length]
    const [ren, val] = await Promise.all([
      withTimeout(renameDocument({ repository, documentId: id, stem: 'A1 Rename ' + round }), 15000, 'rename'),
      withTimeout(api.tools.get('Paper_library').execute({ action: 'rebind', paper: id, dir: target }, {}), 15000, 'rebind'),
    ])
    assert.equal(ren.renamed, true)
    assert.equal(val.ok, true, JSON.stringify(val))
    const rec = await repository.archivedDocument(id)
    assert.equal(rec.sourceDir, target, 'round ' + round + ' manifest sourceDir 与并发 rebind 结果一致')
  }
  await waitForQuietRuntime(runtime)
})

for (const cold of [false, true]) {
  test('B1 CR-08 墓碑拒绝源目录写入（' + (cold ? '冷记录' : '热记录') + '：rebind/unbind 与 /library bind 全拒绝且字节不变，去墓碑后正常）', { timeout: 25000 }, async t => {
    const { repository, id, runtime, root, pdfPath } = await seed(t, cold ? 'dsh-paper-b1-cold-' : 'dsh-paper-b1-hot-')
    const { copyFile } = await import('node:fs/promises')
    if (cold) {
      await repository.withDocumentWrite(id, () => repository.updateDocument(id, d => { d.hidden = true }))
      await repository.compact({ hiddenLimit: 0 })
      assert.equal((await repository.snapshot()).documents[id], undefined)
      assert.ok(await repository.archivedDocument(id))
    }
    const bindDir = join(root, 'bind-tomb-dir')
    const rebindDir = join(root, 'rebind-tomb-dir')
    await mkdir(bindDir, { recursive: true })
    await mkdir(rebindDir, { recursive: true })
    const copiedPdf = join(bindDir, 'copy.pdf')
    await copyFile(pdfPath, copiedPdf)
    const api = host({ runtimeDir: runtime })
    await new Promise(r => setTimeout(r, 400))
    assert.equal(await waitForQuietRuntime(runtime), true)

    await repository.update(s => { s.purgeTombstones = { ...(s.purgeTombstones ?? {}), [id]: { at: '2026-12-25T12:00:00.000Z', pdfName: 'attention.pdf' } } })
    assert.ok((await repository.snapshot()).purgeTombstones?.[id], '墓碑已写入 state')

    const { documentPaths } = await import('../lib/portable.js')
    const { hydrateDocument } = await import('../lib/portable.js')
    const recBefore = structuredClone(cold ? await repository.archivedDocument(id) : (await repository.snapshot()).documents[id])
    const statePath = join(runtime, 'state.json')
    const stateBefore = await readFile(statePath)
    const manifestPath = documentPaths(hydrateDocument(recBefore)).manifestPath
    const manifestBefore = await readFile(manifestPath)
    const archivePath = repository.archivePath(id)
    let archiveBefore = null
    try { archiveBefore = await readFile(archivePath) } catch {}

    const tool = api.tools.get('Paper_library')
    const u = await withTimeout(tool.execute({ action: 'unbind', paper: id }, {}), 8000, 'tomb unbind')
    assert.equal(u.ok, false, JSON.stringify(u))
    assert.match(String(u.notice ?? ''), /PURGED|正在永久删除/, 'unbind 拒绝须含 PURGED 语义：' + JSON.stringify(u))

    const rb = await withTimeout(tool.execute({ action: 'rebind', paper: id, dir: rebindDir }, {}), 8000, 'tomb rebind')
    assert.equal(rb.ok, false, JSON.stringify(rb))
    assert.match(String(rb.notice ?? ''), /PURGED|正在永久删除/, 'rebind 拒绝须含 PURGED 语义：' + JSON.stringify(rb))

    const b = await withTimeout(api.post('/library', { action: 'bind', dir: bindDir }), 8000, 'tomb route bind')
    assert.equal(b.status, 409, JSON.stringify(b.body))
    assert.equal(b.body.code, 'PURGED')
    assert.match(b.body.error, /PURGED/)
    assert.equal(b.body.bound, undefined, '拒绝时不返回成功 bound 列表')

    assert.deepEqual(await readFile(statePath), stateBefore, 'state.json 字节不得改变')
    assert.deepEqual(await readFile(manifestPath), manifestBefore, 'manifest 字节不得改变')
    if (archiveBefore !== null) assert.deepEqual(await readFile(archivePath), archiveBefore, 'archive 字节不得改变')
    const recAfter = cold ? await repository.archivedDocument(id) : (await repository.snapshot()).documents[id]
    assert.equal(recAfter.sourceDir, recBefore.sourceDir)
    assert.equal(recAfter.sourcePdfPath, recBefore.sourcePdfPath)

    // 无墓碑对照：清除墓碑后解绑与补绑照常成功
    await repository.update(s => { delete s.purgeTombstones[id] })
    assert.equal(await waitForQuietRuntime(runtime), true)
    const uOk = await withTimeout(tool.execute({ action: 'unbind', paper: id }, {}), 8000, 'control unbind')
    assert.equal(uOk.ok, true, JSON.stringify(uOk))
    const bOk = await withTimeout(api.post('/library', { action: 'bind', dir: bindDir }), 8000, 'control bind')
    assert.equal(bOk.status, 200, JSON.stringify(bOk.body))
    assert.equal(bOk.body.bound.length, 1)
    const recOk = cold ? await repository.archivedDocument(id) : (await repository.snapshot()).documents[id]
    assert.equal(recOk.sourceDir, bindDir)
    assert.equal(recOk.sourcePdfPath, copiedPdf)
    assert.equal(await waitForQuietRuntime(runtime), true)
  })
}
