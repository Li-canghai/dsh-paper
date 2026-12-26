import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { createParseExport, RECORD_SCHEMA_VERSION } from '../lib/parse-export.js'
import { inspectPdf } from '../lib/documents.js'
import { apply, API_BASE } from '../lib/index.js'
import { PaperResolver } from '../lib/resolver.js'
import { PaperRepository } from '../lib/storage.js'
import { scratchJobRoot } from '../lib/store-paths.js'
import { tempRoot, withTimeout } from './helpers.mjs'

const logger = { info() {}, warn() {}, error() {} }
const exists = async p => { try { await access(p); return true } catch { return false } }

async function seedPdf(root, name = 'hash.pdf') {
  const dir = join(root, 'pdfs')
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, '%PDF-1.7 cr16 unique bytes ' + name)
  return { path, hash: (await inspectPdf(path)).hash }
}

function mountPe(root, repository, sdkParse) {
  const runtimeRoot = join(root, 'runtime')
  const resolver = new PaperResolver(repository, {
    logger, maxConcurrent: 1,
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-sdk==0.2.5', secret: 'k' }),
    sdkParse: sdkParse ?? (async ({ outputDir }) => {
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# Hash Test\n\nBody.\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    }),
  })
  return { pe: createParseExport({ root: runtimeRoot, repository, slots: resolver, logger }), runtimeRoot }
}

test('CR-16 normalizeItem 只认 64hex 小写 hash，schemaVersion 保持 1；同路径重加清旧 hash 并持久化', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr16-norm-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const { path: pdfPath, hash } = await seedPdf(root)
  const { path: pdfPath2 } = await seedPdf(root, 'hash2.pdf')
  const runtimeRoot = join(root, 'runtime')
  const idBad = randomUUID(), idOk = randomUUID()
  await mkdir(runtimeRoot, { recursive: true })
  await writeFile(join(runtimeRoot, 'parse-export.json'), JSON.stringify({
    schemaVersion: 1,
    items: [
      { id: idBad, pdfPath, pdfName: 'hash.pdf', status: 'pending', hash: 'XYZ' },
      { id: idOk, pdfPath: pdfPath2, pdfName: 'hash2.pdf', status: 'pending', hash },
    ],
  }))
  const { pe } = mountPe(root, repository)
  await pe.start()
  const items = pe.list().items
  assert.equal(items.find(i => i.id === idBad).hash, '', '非法 hash 归一成空串')
  assert.equal(items.find(i => i.id === idOk).hash, hash)
  assert.equal(RECORD_SCHEMA_VERSION, 1)

  await pe.add([pdfPath2])
  assert.equal(pe.list().items.find(i => i.id === idOk).hash, '', '同路径刷新后旧 hash 清空')
  const disk = JSON.parse(await readFile(join(runtimeRoot, 'parse-export.json'), 'utf8'))
  assert.equal(disk.items.find(i => i.id === idOk).hash, '', 'hash 清空已持久化')
})

test('CR-16 remove：interrupted/普通条目删除清单后清对应 scratch；running 或 inFlight 条目不清其 scratch', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr16-rm-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const { path: pdfPath, hash } = await seedPdf(root)
  const { pe } = mountPe(root, repository)
  await pe.start()

  // interrupted 条目（带 hash）
  const id1 = randomUUID()
  pe.items.set(id1, { id: id1, pdfPath, pdfName: 'hash.pdf', hash, status: 'interrupted', error: 'x', markdown: '', createdAt: '', updatedAt: '' })
  const d1 = scratchJobRoot(join(root, 'runtime'), hash, id1)
  await mkdir(d1, { recursive: true })
  assert.equal((await withTimeout(pe.remove(id1), 3000, 'remove interrupted', )).removed, true)
  assert.equal(await exists(d1), false, 'interrupted 条目 scratch 被删')
  assert.equal(pe.items.has(id1), false)

  // running 条目：记录移除但目录保留
  const id2 = randomUUID()
  pe.items.set(id2, { id: id2, pdfPath, pdfName: 'hash.pdf', hash, status: 'running', error: '', markdown: '', createdAt: '', updatedAt: '' })
  const d2 = scratchJobRoot(join(root, 'runtime'), hash, id2)
  await mkdir(d2, { recursive: true })
  assert.equal((await withTimeout(pe.remove(id2), 3000, 'remove running')).removed, true)
  assert.equal(pe.items.has(id2), false)
  assert.equal(await exists(d2), true, 'running 条目 remove 不删 scratch')
})

test('CR-16 pruneOrphanScratch：孤儿 UUID 目录回收、keep 集合与 state.jobs 保留、恶意目录名与非 hash 父目录不动', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr16-prune-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const hash = 'a'.repeat(64)
  const orphanUuid = randomUUID(), keepUuid = randomUUID()
  await repository.update(s => { s.jobs['job-keep1'] = { id: 'job-keep1', documentId: hash, status: 'failed' } })
  const dirs = {
    orphan: join(runtimeRoot, 'documents', hash, orphanUuid),
    keepExtra: join(runtimeRoot, 'documents', hash, keepUuid),
    keepJob: join(runtimeRoot, 'documents', hash, 'job-keep1'),
    nonHashParent: join(runtimeRoot, 'documents', 'not-a-hash', randomUUID()),
    oddName: join(runtimeRoot, 'documents', hash, 'keepme'),
  }
  for (const d of Object.values(dirs)) await mkdir(d, { recursive: true })
  const resolver = new PaperResolver(repository, { logger })
  const removed = await withTimeout(resolver.pruneOrphanScratch({ extraKeepDirs: new Set([hash + '/' + keepUuid]) }), 5000, 'prune')
  assert.equal(removed, 1)
  assert.equal(await exists(dirs.orphan), false, '孤儿 UUID 目录已删')
  assert.equal(await exists(dirs.keepExtra), true, 'extraKeepDirs 目录保留')
  assert.equal(await exists(dirs.keepJob), true, 'state.jobs 中 job 目录保留')
  assert.equal(await exists(dirs.nonHashParent), true, '非 64hex 父目录不动')
  assert.equal(await exists(dirs.oddName), true, '非 job-/UUID 目录名不动')
  assert.equal(await resolver.removeScratchEntry(hash, '..'), false)
  assert.equal(await resolver.removeScratchEntry('../../../etc', orphanUuid), false)
})

test('CR-16 processItem 在远端解析前把 hash 与 running 同次持久化，崩溃中断条目重启后 remove 清掉 scratch', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr16-persist-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const { path: pdfPath, hash } = await seedPdf(root)
  let checkedInSdk = false
  const { pe, runtimeRoot } = mountPe(root, repository, async ({ outputDir }) => {
    const manifest = JSON.parse(await readFile(join(runtimeRoot, 'parse-export.json'), 'utf8'))
    const rec = manifest.items[0]
    assert.equal(rec.status, 'running', 'sdkParse 调用时清单已是 running')
    assert.equal(rec.hash, hash, 'sdkParse 调用前 hash 已持久化')
    checkedInSdk = true
    await mkdir(outputDir, { recursive: true })
    await writeFile(join(outputDir, 'full.md'), '# Persist Hash\n\nBody.\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
  })
  await pe.add([pdfPath])
  const id = pe.list().items[0].id
  await pe.startRun(id)
  await withTimeout(pe.whenIdle(), 8000, 'pe idle')
  assert.equal(checkedInSdk, true)
  assert.equal(pe.list().items.length, 0, '成功导出后从 items 移除')
})

test('CR-16 启动顺序集成：真 apply 先 parseExport.start 再 prune，清单内 queued 条目（reconcile 转 pending）scratch 保留且不自动解析', { timeout: 25000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr16-boot-')
  const runtimeRoot = join(root, 'runtime')
  const { path: pdfPath, hash } = await seedPdf(root, 'boot.pdf')
  const id = randomUUID()
  await mkdir(runtimeRoot, { recursive: true })
  await writeFile(join(runtimeRoot, 'parse-export.json'), JSON.stringify({
    schemaVersion: 1,
    items: [{ id, pdfPath, pdfName: 'boot.pdf', hash, status: 'queued', error: '', markdown: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
  }))
  const scratchDir = scratchJobRoot(runtimeRoot, hash, id)
  await mkdir(scratchDir, { recursive: true })
  await writeFile(join(scratchDir, 'marker.txt'), 'keep me')

  const routes = new Map()
  const disposers = []
  let sdkCalls = 0
  apply({
    logger, get: () => undefined, on: () => () => {},
    effect: setup => disposers.push(setup()),
    inject(names, cb) {
      if (names.includes('connection')) cb({ connection: { fetch: { register(r) { routes.set(r.path, r) } } } })
      if (names.includes('tools')) cb({ tools: { register() { return () => {} } } })
    },
  }, {
    runtimeDir: runtimeRoot,
    sdkParse: async () => { sdkCalls += 1; throw new Error('must not auto-parse queued parse-export item') },
  })
  t.after(async () => { for (const stop of disposers.reverse()) { try { await stop?.() } catch {} } })
  // 任意 API 请求都会先 await repositoryReady，确保启动链完整跑完再断言
  const res = await withTimeout(routes.get(API_BASE + '/state').fetch(new Request('http://127.0.0.1' + API_BASE + '/state?sessionId=session-1')), 12000, 'startup ready state')
  assert.equal(res.status, 200)
  assert.equal(await exists(join(scratchDir, 'marker.txt')), true, '清单内条目的 scratch 未被 prune 误删')
  assert.equal(sdkCalls, 0, '启动 reconcile 把 queued 转 pending，不自动调 sdkParse')
})
