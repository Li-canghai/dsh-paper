/**
 * 冷归档论文的**正式入口**（审查报告 F34）。
 *
 * 长期没用的论文会被 `compact()` 挪进 `runtime/archive/`，之后 `state.documents` 里就没有它了。
 * 文献库列表（`/library`）与 `resolver.reparse` 本身都认冷记录 —— 但 `/reparse` 路由先在热层
 * 查了一遍，于是同一条论文「列表里点得到、点下去 404 论文不存在」。判断不能挡在支持冷记录的
 * 服务之前。
 */
import assert from 'node:assert/strict'
import { copyFile, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { seedStoredDocument, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** Host double：只收路由，与 outline-disk.test.js 那份同法。 */
function host(root) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, {
    runtimeDir: join(root, 'runtime'),
    // 这条用例不解析任何 PDF（MinerU 未配置，任务会立刻失败，不会去起 uvx），仍压住 D156 改名。
    readPdfMetadata: async () => ({ title: '', author: '', created: '', available: true }),
  })
  const call = (method, path, body) => routes.get(`${API_BASE}${path.split('?')[0]}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }))
  return { call, quiet: () => waitForQuietRuntime(join(root, 'runtime')) }
}

/** 入库一篇，然后把它的记录搬进冷归档（= compact() 之后的样子）。 */
async function coldPaper(t) {
  const root = tempRoot(t, 'dsh-paper-cold-')
  const seeded = await seedStoredDocument(root, {
    pdfName: 'cold.pdf',
    markdown: '# Cold paper\nbody\n',
    // 绑定 PDF 副本：reparse 读的是 runtime 里那份（seedStoredDocument 只把源 PDF 写在根目录）。
    state: {},
  })
  await copyFile(seeded.pdf, join(seeded.assetsDir, 'cold.pdf'))
  // 没有 MinerU Key：任务会以「MinerU 未配置」立刻收尾，不会 spawn 任何子进程。
  await rm(join(root, 'runtime', 'mineru.json'), { force: true })
  const stored = JSON.parse(await readFile(seeded.statePath, 'utf8'))
  const record = stored.documents[seeded.documentId]
  const archivePath = join(root, 'runtime', 'archive', seeded.documentId.slice(0, 2), `${seeded.documentId}.json`)
  await mkdir(join(root, 'runtime', 'archive', seeded.documentId.slice(0, 2)), { recursive: true })
  await writeFile(archivePath, `${JSON.stringify(record, null, 2)}\n`)
  delete stored.documents[seeded.documentId]
  await writeFile(seeded.statePath, JSON.stringify(stored, null, 2))
  return { root, ...seeded }
}

test('/reparse 认得冷归档里的论文（F34）', async t => {
  const { root, documentId } = await coldPaper(t)
  const { call, quiet } = host(root)
  const response = await call('POST', '/reparse', { sessionId: 'session-1', documentId })
  assert.equal(response.status, 202, '冷归档的论文不能被报成「论文不存在」')
  const body = await response.json()
  assert.equal(body.job.documentId, documentId)
  assert.equal(body.job.status, 'queued')
  assert.equal(await quiet(), true)
})

test('/reparse 对真正不存在的 id 仍然 404（F34）', async t => {
  const { root } = await coldPaper(t)
  const { call } = host(root)
  const response = await call('POST', '/reparse', { sessionId: 'session-1', documentId: 'f'.repeat(64) })
  assert.equal(response.status, 404)
  assert.match((await response.json()).error, /论文不存在/)
})
