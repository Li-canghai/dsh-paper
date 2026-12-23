/**
 * 手动「存一份到论文文件夹」的路由（`/mirror`）。
 *
 * 入库时的自动旁挂已按用户裁定删除（2026-10-23），这条路由是**唯一**还会往用户目录
 * 写文件的入口。所以这里主要钉它的**拒绝分支** —— 成功写一份没什么可错的，
 * 写错地方才是代价：在别处凭空造出一个目录、或者对一篇根本没有源目录的论文回一句"已复制"。
 */
import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

const exists = async path => { try { await access(path); return true } catch { return false } }

/** 最小宿主：一张精确路由表 + 一个不碰真 uvx 的解析桩。 */
function harness(root) {
  const routes = new Map()
  const ctx = {
    logger: { warn() {}, error() {}, info() {} },
    get() { return undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }
  apply(ctx, {
    runtimeDir: join(root, 'runtime'),
    pick: async () => [],
    // Keep this route test offline: do not launch uvx to read a synthetic PDF.
    readPdfMetadata: async () => ({ title: '', author: '', created: '', available: true }),
    metadataAutoFill: false,
    sdkParse: async ({ outputDir }) => {
      await mkdir(join(outputDir, 'images'), { recursive: true })
      const markdownPath = join(outputDir, 'full.md')
      await writeFile(markdownPath, '# 正文\n\n![f](images/f.png)\n')
      await writeFile(join(outputDir, 'images', 'f.png'), 'PNG')
      return { extract_path: markdownPath }
    },
  })
  const post = (path, body) => routes.get(API_BASE + path).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
    body: JSON.stringify(body),
  }))
  // 路由表按**精确路径**注册，查询串不进 key，所以分开传。
  const get = (path, query = '') => routes.get(API_BASE + path).fetch(new Request(`http://dsh.internal${API_BASE}${path}${query}`, {
    headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' },
  }))
  /** 加一篇并等到它在状态里出现（解析是桩，完成得快，但仍然是一轮异步）。 */
  const addPaper = async pdfPath => {
    const response = await post('/add', { path: pdfPath, sessionId: 'session-1' })
    const added = await response.json()
    // /add 回 202 + 任务（真正的发布在 worker 里），所以 id 从任务记录取、完成与否看 /state。
    const id = added.job?.documentId ?? added.document?.id
    if (!id) throw new Error('add 失败 ' + response.status + '：' + JSON.stringify(added))
    for (let attempt = 0; attempt < 150; attempt++) {
      // /state 的 documents / jobs 是**数组**（与 repository.snapshot() 的对象形状不同）。
      const state = await (await get('/state', '?sessionId=session-1')).json()
      const document = (state.documents ?? []).find(entry => entry.id === id)
      const parseJobs = (state.jobs ?? []).filter(job => (job.kind ?? 'parse') === 'parse' && job.documentId === id)
      if (document && parseJobs.length > 0 && parseJobs.every(job => ['ready', 'failed', 'interrupted'].includes(job.status))) {
        if (parseJobs.every(job => job.status !== 'ready')) throw new Error('解析失败：' + JSON.stringify(parseJobs))
        return document
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw new Error('解析没有在预期时间内完成：' + id)
  }
  return { post, get, addPaper }
}

test('/mirror：有源目录就真写一份 md 与它引用的图片', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-route-')
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const { post, addPaper } = harness(root)
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'attention.pdf')
  await writeFile(pdfPath, '%PDF-1.7 attention')
  const document = await addPaper(pdfPath)

  const result = await (await post('/mirror', { documentId: document.id })).json()
  assert.equal(result.mirrored, true)
  assert.equal(result.sourceDir, userDir)
  assert.equal(await readFile(join(userDir, 'attention.md'), 'utf8'), '# 正文\n\n![f](images/f.png)\n')
  assert.equal(await readFile(join(userDir, 'images', 'f.png'), 'utf8'), 'PNG')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('/mirror：源文件夹已经不在了 → 报错，且不按记录凭空重建出来', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-gone-')
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const { post, addPaper } = harness(root)
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'attention.pdf')
  await writeFile(pdfPath, '%PDF-1.7 attention')
  const document = await addPaper(pdfPath)

  // 用户把整个文件夹挪走了。
  await rm(userDir, { recursive: true, force: true })
  const response = await post('/mirror', { documentId: document.id })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /源文件夹已不在了/)
  assert.equal(await exists(userDir), false, '不能在记录里的路径上凭空造一个目录')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('/mirror：没有源目录的论文（PDF 就在 runtime 里）→ 400，且不往 runtime 写 md', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-nodir-')
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const { post, addPaper } = harness(root)
  // 直接放进 runtime：`publishDocument` 拒绝把 runtime 内部的目录记成 sourceDir。
  const inbox = join(root, 'runtime', 'inbox')
  await mkdir(inbox, { recursive: true })
  const pdfPath = join(inbox, 'inside.pdf')
  await writeFile(pdfPath, '%PDF-1.7 inside')
  const document = await addPaper(pdfPath)
  assert.equal(document.sourceDir ?? '', '', 'runtime 内的目录不该被记成源目录')

  const response = await post('/mirror', { documentId: document.id })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error, /没有源文件夹/)
  // 拒绝之后 runtime 里那一篇仍然只有正本，没有多出一份"旁挂"。
  const assets = await readdir(join(root, 'runtime', 'library', document.id))
  assert.equal(assets.filter(name => name.endsWith('.md')).sort().join(','), 'inside.md,inside.outline.md')
  await waitForQuietRuntime(join(root, 'runtime'))
})
