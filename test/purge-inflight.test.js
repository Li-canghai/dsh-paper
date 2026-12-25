import assert from 'node:assert/strict'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { inspectPdf } from '../lib/documents.js'
import { analysisPathsOf } from '../lib/portable.js'
import { purgeDocument } from '../lib/purge.js'
import { PaperResolver } from '../lib/resolver.js'
import { PaperRepository } from '../lib/storage.js'
import { storePathsOf, scratchDocumentDir, pageImageCacheDirOf, scratchJobRoot } from '../lib/store-paths.js'
import { writeTranslation } from '../lib/translate.js'
import { TRASH_LOG_FILE_NAME } from '../lib/library.js'
import { splitBlocks } from '../lib/blocks.js'
import { apply, API_BASE } from '../lib/index.js'
import { tempRoot, waitForQuietRuntime, withTimeout } from './helpers.mjs'

const exists = async p => { try { await access(p); return true } catch { return false } }
const IDS = ['a', 'b', 'c', 'd'].map(c => c.repeat(64))
const wait = ms => new Promise(r => setTimeout(r, ms))

async function seedRecord(t, { id = IDS[0], pdfName = 'paper.pdf' } = {}) {
  const root = tempRoot(t, 'dsh-paper-cr05-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const paths = storePathsOf(runtimeRoot, { id, pdfName })
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.pdf, '%PDF-1.7 purge inflight bytes ' + id.slice(0, 8))
  await writeFile(paths.markdown, '# Paper\n')
  await writeFile(paths.item, '{}')
  await repository.update(s => {
    s.documents[id] = { id, pdfName, pdfPath: paths.pdf, hidden: false }
    s.jobs['job-p'] = { id: 'job-p', documentId: id, status: 'ready', kind: 'parse' }
    s.jobs['job-t'] = { id: 'job-t', documentId: id, status: 'ready', kind: 'translate' }
    s.jobs['job-keep'] = { id: 'job-keep', documentId: IDS[3], status: 'ready', kind: 'parse' }
    s.selections.s1 = { documentIds: [id, IDS[3]], desired: [id], delivered: [id], deliveredUnavailable: [id] }
  })
  await mkdir(join(runtimeRoot, 'archive', id.slice(0, 2)), { recursive: true })
  await writeFile(repository.archivePath(id), JSON.stringify({ id, pdfPath: paths.pdf, oldCold: true }))
  const cacheDir = pageImageCacheDirOf(runtimeRoot, id)
  const scratchDir = scratchDocumentDir(runtimeRoot, id)
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, '1.webp'), 'cache')
  await mkdir(join(scratchDir, 'job-p'), { recursive: true })
  await writeFile(join(scratchDir, 'job-p', 'x.md'), 'scratch')
  return { root, runtimeRoot, repository, paths, cacheDir, scratchDir, id }
}

test('CR-05 storage 默认 purgeTombstones：旧 state.json 缺字段读出 {} 并持久保留', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-state-')
  const repository = new PaperRepository(join(root, 'runtime'))
  assert.deepEqual((await repository.snapshot()).purgeTombstones, {})
  await repository.update(s => { s.purgeTombstones[IDS[0]] = { at: '2026-01-01T00:00:00.000Z', pdfName: 'a.pdf' } })
  await repository.compact()
  assert.equal((await repository.snapshot()).purgeTombstones[IDS[0]].pdfName, 'a.pdf')
  const fresh = new PaperRepository(join(root, 'runtime'))
  assert.equal((await fresh.snapshot()).purgeTombstones[IDS[0]].pdfName, 'a.pdf')
})

test('CR-05 关键删除两次失败（先 dir 后 scratch）保留墓碑且保留首个 at、state/jobs/archive 定位，第三次幂等清完', { timeout: 20000 }, async t => {
  const { runtimeRoot, repository, paths, cacheDir, scratchDir, id } = await seedRecord(t)
  let failDir = true
  await assert.rejects(purgeDocument({ runtimeRoot, repository, documentId: id, pdfName: 'paper.pdf', rmImpl: async (target, opts) => {
    if (failDir && target === paths.dir) throw Object.assign(new Error('dir locked'), { code: 'EPERM' })
    return rm(target, opts)
  } }), { code: 'EPERM' })
  let s = await repository.snapshot()
  assert.ok(s.purgeTombstones?.[id])
  const firstAt = s.purgeTombstones[id].at
  assert.ok(s.documents[id] && s.jobs['job-p'])
  assert.equal(await exists(repository.archivePath(id)), true)
  assert.equal(await exists(join(runtimeRoot, TRASH_LOG_FILE_NAME)), false)

  failDir = false
  await assert.rejects(purgeDocument({ runtimeRoot, repository, documentId: id, pdfName: 'paper.pdf', rmImpl: async (target, opts) => {
    if (target === scratchDir) throw Object.assign(new Error('scratch locked'), { code: 'EACCES' })
    return rm(target, opts)
  } }), { code: 'EACCES' })
  s = await repository.snapshot()
  assert.equal(s.purgeTombstones?.[id]?.at, firstAt, '重试保留首个墓碑 at')
  assert.equal(await exists(paths.dir), false, '第一次重试已删目录')
  assert.ok(s.documents[id], 'scratch 删失败时 state 记录仍保留')
  assert.equal(await exists(repository.archivePath(id)), true, '冷定位仍保留')

  await purgeDocument({ runtimeRoot, repository, documentId: id, pdfName: 'paper.pdf' })
  s = await repository.snapshot()
  assert.equal(s.purgeTombstones?.[id], undefined)
  assert.equal(s.documents[id], undefined)
  assert.equal(s.jobs['job-p'], undefined)
  assert.equal(s.jobs['job-t'], undefined)
  assert.ok(s.jobs['job-keep'])
  assert.deepEqual(s.selections.s1.documentIds, [IDS[3]])
  for (const k of ['desired', 'delivered', 'deliveredUnavailable']) assert.deepEqual(s.selections.s1[k], [])
  assert.equal(await exists(cacheDir), false)
  assert.equal(await exists(scratchDir), false)
  assert.equal(await exists(repository.archivePath(id)), false)
  const log = JSON.parse(await readFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), 'utf8'))
  assert.equal(log.entries.length, 1)
  assert.equal(log.entries[0].jobs, 2)
})

test('CR-05 页面图缓存删失败仅 warn 不阻断 purge 成功', { timeout: 20000 }, async t => {
  const { runtimeRoot, repository, paths, cacheDir, id } = await seedRecord(t)
  const warns = []
  await purgeDocument({ runtimeRoot, repository, documentId: id, pdfName: 'paper.pdf', logger: { warn: m => warns.push(String(m)) }, rmImpl: async (target, opts) => {
    if (target === cacheDir) throw new Error('cache busy')
    return rm(target, opts)
  } })
  assert.equal(await exists(paths.dir), false)
  assert.ok(warns.some(m => m.includes('页面图缓存')))
})

test('CR-05 tombstone 拒绝非 job 复用发布与 createQueuedJob / reparse 新建任务', { timeout: 20000 }, async t => {
  const { root, repository, id } = await seedRecord(t)
  const pdfFile = join(root, 'real.pdf')
  await writeFile(pdfFile, '%PDF-1.7 whitelist pdf bytes')
  const pdf = await inspectPdf(pdfFile)
  const resolver = new PaperResolver(repository, { logger: { info() {}, warn() {}, error() {} } })
  await repository.update(s => { s.purgeTombstones = { [id]: { at: '2026-01-01T00:00:00.000Z', pdfName: 'paper.pdf' }, [pdf.hash]: { at: '2026-01-01T00:00:00.000Z', pdfName: pdf.name } } })
  await assert.rejects(resolver.publishDocument({ hash: pdf.hash, name: pdf.name, path: pdf.path, size: pdf.size, mtimeMs: pdf.mtimeMs }, pdfFile, { metadata: {} }), err => err.code === 'JOB_GONE')
  await assert.rejects(resolver.createQueuedJob(pdf, 's1', {}), /正在永久删除/)
  await assert.rejects(resolver.reparse(id, 's1'), /正在永久删除/)
  assert.deepEqual(Object.keys((await repository.snapshot()).jobs).sort(), ['job-p', 'job-t', 'job-keep'].sort())
})

test('CR-05 publishDocumentLocked 白名单参数化：7 类不符全部 JOB_GONE 且零正式写入，合法 running 对照成功', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-wl-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const pdfFile = join(root, 'wl.pdf')
  await writeFile(pdfFile, '%PDF-1.7 whitelist matrix content')
  const info = await inspectPdf(pdfFile)
  const pdf = { hash: info.hash, name: info.name, path: info.path, size: info.size, mtimeMs: info.mtimeMs }
  const scratchMd = join(root, 'scratch.md')
  await writeFile(scratchMd, '# WhiteList Heading\n\nParagraph body content for publish tests.\n')
  const analysis = analysisPathsOf(runtimeRoot, pdf)
  const jobId = 'job-wl', claimToken = 'tok-1'
  let saveCalls = 0
  const origSave = repository.saveDocument.bind(repository)
  repository.saveDocument = async (...a) => { saveCalls += 1; return origSave(...a) }
  const resolver = new PaperResolver(repository, { logger: { info() {}, warn() {}, error() {} } })
  const baseJob = { id: jobId, documentId: pdf.hash, kind: 'parse', status: 'running', claimToken, pdfPath: pdf.path, pdfName: pdf.name }

  const cases = [
    ['job 不存在', {}, null, {}],
    ['documentId 不匹配', { [jobId]: { ...baseJob, documentId: IDS[2] } }, null, {}],
    ['kind 为 translate', { [jobId]: { ...baseJob, kind: 'translate' } }, null, {}],
    ['status ready', { [jobId]: { ...baseJob, status: 'ready' } }, null, {}],
    ['status queued', { [jobId]: { ...baseJob, status: 'queued' } }, null, {}],
    ['claimToken 过期', { [jobId]: { ...baseJob, claimToken: 'tok-old' } }, null, {}],
    ['墓碑存在（job 本身合法）', { [jobId]: baseJob }, { [pdf.hash]: { at: '2026-01-01T00:00:00.000Z', pdfName: pdf.name } }, {}],
  ]
  for (const [name, jobs, tombs, extraOpts] of cases) {
    await repository.update(s => { s.jobs = structuredClone(jobs); s.purgeTombstones = structuredClone(tombs ?? {}) })
    await assert.rejects(
      withTimeout(resolver.publishDocument(pdf, scratchMd, { jobId, claimToken, ...extraOpts }), 6000, 'publish rejected ' + name),
      err => err.code === 'JOB_GONE',
      name + ' 必须抛 JOB_GONE'
    )
    assert.equal(saveCalls, 0, name + ' 不得调用 saveDocument')
    for (const p of [analysis.markdown, analysis.outline, analysis.content, analysis.manifest]) assert.equal(await exists(p), false, name + ' 不得创建正式文件 ' + p)
  }
  await repository.update(s => { s.jobs = { [jobId]: structuredClone(baseJob) }; s.purgeTombstones = {} })
  const okDoc = await withTimeout(resolver.publishDocument(pdf, scratchMd, { jobId, claimToken, metadata: { title: 'WL' } }), 8000, 'whitelist control publish')
  assert.equal(okDoc.id, pdf.hash)
  assert.equal(saveCalls, 1, '合法 running + 同 claimToken 正常发布')
  assert.equal(await exists(analysis.markdown), true)
})

test('CR-05 解析与 purge 交错 (a)：sdkParse 卡住时 purge 先完成，放开后 JOB_GONE 不重建目录/记录/任务', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-ia-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const pdfFile = join(root, 'inter-a.pdf')
  await writeFile(pdfFile, '%PDF-1.7 interleave a pdf content')
  const info = await inspectPdf(pdfFile)
  const pdf = { hash: info.hash, name: info.name, path: info.path, size: info.size, mtimeMs: info.mtimeMs }
  const jobId = 'job-ia'
  await repository.update(s => { s.jobs[jobId] = { id: jobId, documentId: pdf.hash, pdfPath: pdf.path, pdfName: pdf.name, status: 'queued', kind: 'parse', error: '' } })
  let releaseParse, enteredResolve
  const gate = new Promise(r => { releaseParse = r })
  const entered = new Promise(r => { enteredResolve = r })
  t.after(() => { releaseParse() })
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'k' }),
    sdkParse: async ({ outputDir }) => {
      enteredResolve()
      await gate
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# Late Parse\n\nBody paragraph after purge finished.\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    },
  })
  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 12000, 'worker parse after purge')
  await withTimeout(entered, 5000, 'sdkParse entered')
  await withTimeout(purgeDocument({ runtimeRoot, repository, documentId: pdf.hash, pdfName: pdf.name }), 8000, 'purge while parse gated')
  releaseParse()
  await running
  await wait(50)
  const paths = storePathsOf(runtimeRoot, { id: pdf.hash, pdfName: pdf.name })
  assert.equal(await exists(paths.dir), false, '正式资产目录未被迟到的发布重建')
  const state = await repository.snapshot()
  assert.equal(state.documents[pdf.hash], undefined)
  assert.equal(state.jobs[jobId], undefined, 'job 未被复活为 failed/ready')
  assert.equal(state.purgeTombstones?.[pdf.hash], undefined)
  const log = JSON.parse(await readFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), 'utf8'))
  assert.equal(log.entries.length, 1)
})

test('CR-05 解析与 purge 交错 (b)：发布持 L2 在 gate 内时 purge 等待 L2，发布后 purge 清干净全部产物与墓碑', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-ib-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const pdfFile = join(root, 'inter-b.pdf')
  await writeFile(pdfFile, '%PDF-1.7 interleave b pdf content')
  const info = await inspectPdf(pdfFile)
  const pdf = { hash: info.hash, name: info.name, path: info.path, size: info.size, mtimeMs: info.mtimeMs }
  const jobId = 'job-ib'
  await repository.update(s => { s.jobs[jobId] = { id: jobId, documentId: pdf.hash, pdfPath: pdf.path, pdfName: pdf.name, status: 'queued', kind: 'parse', error: '' } })
  let releaseHook, hookResolve
  const hookGate = new Promise(r => { releaseHook = r })
  const hookEntered = new Promise(r => { hookResolve = r })
  t.after(() => { releaseHook() })
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'k' }),
    hooks: { beforeManifest: async () => { hookResolve(); await hookGate } },
    sdkParse: async ({ outputDir }) => {
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# Interleave B\n\nBody text paragraph here.\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    },
  })
  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 12000, 'publish process')
  await withTimeout(hookEntered, 5000, 'publish L2 gate entered')
  let purgeSettled = false
  const purgeP = purgeDocument({ runtimeRoot, repository, documentId: pdf.hash, pdfName: pdf.name }).then(() => { purgeSettled = true })
  await wait(100)
  assert.equal(purgeSettled, false, 'purge 必须等待 publish 释放 L2 后才写墓碑/删除')
  releaseHook()
  await withTimeout(Promise.all([running, purgeP]), 15000, 'publish then purge both settle')
  const paths = storePathsOf(runtimeRoot, { id: pdf.hash, pdfName: pdf.name })
  assert.equal(await exists(paths.dir), false)
  const state = await repository.snapshot()
  assert.equal(state.documents[pdf.hash], undefined)
  assert.equal(state.jobs[jobId], undefined)
  assert.equal(state.purgeTombstones?.[pdf.hash], undefined)
})

test('CR-05 writeTranslation 去 mkdir：目录不存在时报 ENOENT 且绝不重建目录', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-wt-')
  const dir = join(root, 'library', IDS[1])
  const file = join(dir, 'gone.translation.json')
  await assert.rejects(writeTranslation(file, { blocks: [{ id: 'b1', zh: '文' }], stats: {} }), err => err.code === 'ENOENT')
  assert.equal(await exists(dir), false, 'writeTranslation 不得重建已被 purge 删除的目录')
})

function makeCommitTranslation(repository, documentId) {
  return fn => repository.withDocumentWrite(documentId, async () => {
    const s = await repository.snapshot()
    if (s.purgeTombstones?.[documentId]) throw Object.assign(new Error('论文已永久删除或正在删除，译文不再写入'), { code: 'PURGED' })
    return fn()
  })
}

test('CR-05 译文与 purge 交错 (a)：commit 持 L2 先写完译文，purge 等 L2 后删除整个目录且不复活', { timeout: 20000 }, async t => {
  const { runtimeRoot, repository, paths, id } = await seedRecord(t)
  const baseCommit = makeCommitTranslation(repository, id)
  const { createTranslateQueue } = await import('../lib/translate-queue.js')
  let releaseGate, enteredResolve
  const gate = new Promise(r => { releaseGate = r })
  const entered = new Promise(r => { enteredResolve = r })
  t.after(() => { releaseGate() })
  let writtenBeforePurge = false
  const queue = createTranslateQueue({
    concurrency: 1,
    runBatch: async () => {
      await repository.withDocumentWrite(id, async () => {
        enteredResolve()
        await gate
        if ((await repository.snapshot()).purgeTombstones?.[id]) throw Object.assign(new Error('PURGED'), { code: 'PURGED' })
        await writeTranslation(join(paths.dir, 'paper.translation.json'), { blocks: [{ id: 'b1', zh: '译文' }], stats: { translated: 1 } })
        writtenBeforePurge = true
      })
      return { ok: true }
    },
  })
  void baseCommit
  const taskP = queue.enqueue('tq-' + id, [{ k: 1 }])
  await withTimeout(entered, 5000, 'translation commit entered L2')
  let purgeDone = false
  const purgeP = purgeDocument({ runtimeRoot, repository, documentId: id, pdfName: 'paper.pdf' }).then(() => { purgeDone = true })
  await wait(80)
  assert.equal(purgeDone, false, 'purge 等待译文 commit 释放 L2')
  releaseGate()
  await withTimeout(taskP, 8000, 'translation task settle')
  await withTimeout(purgeP, 8000, 'purge settle')
  assert.equal(writtenBeforePurge, true, '译文先写入了目录')
  assert.equal(await exists(paths.dir), false, '随后 purge 删除整个目录且无重建')
  const st = queue.stats('tq-' + id)
  assert.equal(st.failed, 0)
  assert.equal(await exists(join(runtimeRoot, TRASH_LOG_FILE_NAME)), true)
})

test('CR-05 译文与 purge 交错 (b)：墓碑存在时 commit 抛 PURGED，translateQueue 落 cancelled 非 failed 且不重建目录', { timeout: 20000 }, async t => {
  const { runtimeRoot, repository, paths, id } = await seedRecord(t)
  await repository.update(s => { s.purgeTombstones = { [id]: { at: '2026-01-01T00:00:00.000Z', pdfName: 'paper.pdf' } } })
  await rm(paths.dir, { recursive: true, force: true })
  const commitTranslation = makeCommitTranslation(repository, id)
  const { createTranslateQueue } = await import('../lib/translate-queue.js')
  const queue = createTranslateQueue({
    concurrency: 1,
    runBatch: async (batch, jobCtx) => {
      try {
        await commitTranslation(() => writeTranslation(join(paths.dir, 'paper.translation.json'), { blocks: [{ id: 'b1', zh: 'x' }], stats: {} }))
        return { ok: true }
      } catch (error) {
        if (error?.code === 'PURGED') {
          try { void Promise.resolve(queue.cancel(jobCtx.taskId, '论文已永久删除')).catch(() => {}) } catch {}
          return { ok: false, error: '论文已永久删除' }
        }
        throw error
      }
    },
  })
  const taskId = 'tq-purged-' + id
  await withTimeout(queue.enqueue(taskId, [{ k: 1 }]), 8000, 'purged translation task')
  await wait(50)
  const st = queue.stats(taskId)
  assert.equal(st.cancelled, true, '队列任务 cancelled: ' + JSON.stringify(st))
  assert.equal(st.failed, 0, '不记 failed: ' + JSON.stringify(st))
  assert.equal(st.completed, 0)
  assert.equal(await exists(paths.dir), false, '目录未被译文重建')
})

test('CR-10 trash-log 具名锁：并发 purge 两篇不同论文后 trash-log.json 两条记录齐全且无 .tmp 残留', { timeout: 20000 }, async t => {
  const a = await seedRecord(t, { id: IDS[0] })
  const runtimeRoot = a.runtimeRoot, repository = a.repository
  const dirB = join(runtimeRoot, 'library', IDS[1])
  await mkdir(dirB, { recursive: true })
  await writeFile(join(dirB, 'b.pdf'), '%PDF second')
  await repository.update(s => { s.documents[IDS[1]] = { id: IDS[1], pdfName: 'b.pdf', pdfPath: join(dirB, 'b.pdf') } })
  await Promise.all([
    purgeDocument({ runtimeRoot, repository, documentId: IDS[0], pdfName: 'paper.pdf' }),
    purgeDocument({ runtimeRoot, repository, documentId: IDS[1], pdfName: 'b.pdf' }),
  ])
  const log = JSON.parse(await readFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), 'utf8'))
  assert.equal(log.entries.length, 2, JSON.stringify(log))
  assert.deepEqual(log.entries.map(e => e.documentId).sort(), [IDS[0], IDS[1]].sort())
  const { readdir } = await import('node:fs/promises')
  const tmpLeft = (await readdir(a.runtimeRoot)).filter(n => n.includes('trash-log.json') && n.endsWith('.tmp'))
  assert.deepEqual(tmpLeft, [])
})

test('CR-05 启动 repositoryReady 链自动清扫遗留墓碑（用 tombstone.pdfName 定位冷记录补删）', { timeout: 20000 }, async t => {
  const { runtimeRoot, repository, id } = await seedRecord(t)
  // 模拟上次崩在 Phase 1 之后、Hot state 已不在但冷 archive 与目录仍在的现场
  await repository.update(s => {
    delete s.documents[id]
    s.purgeTombstones = { [id]: { at: '2026-01-01T00:00:00.000Z', pdfName: 'paper.pdf' } }
  })
  const { apply } = await import('../lib/index.js')
  apply({
    logger: { info() {}, warn() {}, error() {} }, get: () => undefined, on: () => () => {},
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register() {} } } }); if (names.includes('tools')) cb({ tools: { register() { return () => {} } } }) },
  }, { runtimeDir: runtimeRoot })
  const check = new PaperRepository(runtimeRoot)
  const deadline = Date.now() + 8000
  for (;;) {
    const s = await check.snapshot()
    if (!s.purgeTombstones?.[id]) {
      assert.equal(await exists(repository.archivePath(id)), false)
      assert.equal(await exists(join(runtimeRoot, 'library', id)), false)
      break
    }
    if (Date.now() > deadline) throw new Error('启动墓碑清扫 8s 未完成')
    await wait(60)
  }
})

test('CR-05 B1 源 markdown 与 library/<id> 均已删 + 墓碑存在 + running job 合法：正式 publishDocument 在快照前抛 JOB_GONE 而非 ENOENT', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-b1a-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const pdfFile = join(root, 'src-b1a.pdf')
  await writeFile(pdfFile, '%PDF-1.7 b1 source missing ' + Date.now())
  const info = await inspectPdf(pdfFile)
  const pdf = { hash: info.hash, name: info.name, path: info.path, size: info.size, mtimeMs: info.mtimeMs }
  const paths = storePathsOf(runtimeRoot, { id: pdf.hash, pdfName: pdf.name })
  const jobId = 'job-b1a', claimToken = 'tok-b1a'
  await repository.update(s => {
    s.jobs[jobId] = { id: jobId, documentId: pdf.hash, kind: 'parse', status: 'running', claimToken, pdfPath: pdf.path, pdfName: pdf.name }
    s.purgeTombstones[pdf.hash] = { at: new Date().toISOString(), pdfName: pdf.name }
  })
  const analysis = analysisPathsOf(runtimeRoot, pdf)
  let saveCalls = 0
  const origSave = repository.saveDocument.bind(repository)
  repository.saveDocument = async (...args) => { saveCalls += 1; return origSave(...args) }
  t.after(() => { repository.saveDocument = origSave })
  const resolver = new PaperResolver(repository, { logger: { info() {}, warn() {}, error() {} } })
  await assert.rejects(
    withTimeout(resolver.publishDocument(pdf, paths.markdown, { jobId, claimToken }), 6000, 'b1a publish'),
    err => { assert.equal(err.code, 'JOB_GONE', '必须是 JOB_GONE 而非 ENOENT: ' + err?.code + ' ' + err?.message); return true }
  )
  assert.equal(saveCalls, 0)
  assert.equal(resolver.active, 0)
  assert.equal(await exists(paths.dir), false, 'library/<id> 未被创建')
  for (const p of [analysis.markdown, analysis.outline, analysis.content, analysis.manifest]) assert.equal(await exists(p), false, '正式文件零创建: ' + p)
  assert.equal((await repository.snapshot()).jobs[jobId].status, 'running')
})

test('CR-05 B1 完整 worker process：墓碑+running job 且 library/<id> 已删时迟到发布走 JOB_GONE 收口，不写 failed/ready、清 scratch、释放 active', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-b1b-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const pdfFile = join(root, 'src-b1b.pdf')
  await writeFile(pdfFile, '%PDF-1.7 b1 worker path ' + Date.now())
  const info = await inspectPdf(pdfFile)
  const pdf = { hash: info.hash, name: info.name, path: info.path, size: info.size, mtimeMs: info.mtimeMs }
  const paths = storePathsOf(runtimeRoot, { id: pdf.hash, pdfName: pdf.name })
  const jobId = 'job-b1b'
  await repository.update(s => {
    s.jobs[jobId] = { id: jobId, documentId: pdf.hash, pdfPath: pdf.path, pdfName: pdf.name, status: 'queued', kind: 'parse', error: '' }
  })
  let releaseParse, enteredResolve
  const gate = new Promise(r => { releaseParse = r })
  const entered = new Promise(r => { enteredResolve = r })
  t.after(() => { releaseParse() })
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-api', secret: 'k' }),
    sdkParse: async ({ outputDir }) => {
      enteredResolve()
      await gate
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# Late B1 Worker\n\nScratch source exists and should still be blocked by tombstone.\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    },
  })
  let saveCalls = 0
  const origSave = repository.saveDocument.bind(repository)
  repository.saveDocument = async (...args) => { saveCalls += 1; return origSave(...args) }
  t.after(() => { repository.saveDocument = origSave })
  let failedWrites = 0
  const origUpdate = repository.update.bind(repository)
  repository.update = async (fn, ...rest) => {
    let afterStatus
    await origUpdate(s => { fn(s); afterStatus = s.jobs[jobId]?.status }, ...rest)
    if (afterStatus === 'failed' || afterStatus === 'ready') failedWrites += 1
  }
  t.after(() => { repository.update = origUpdate })

  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 12000, 'b1b worker process')
  await withTimeout(entered, 5000, 'b1b sdkParse entered')
  // 模拟 purge phase2 已删 library/<id>、phase3 失败：墓碑与 running job 均留存
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.markdown, '# Old asset\n')
  await rm(paths.dir, { recursive: true, force: true })
  await repository.update(s => { s.purgeTombstones[pdf.hash] = { at: new Date().toISOString(), pdfName: pdf.name } })
  releaseParse()
  await running
  await wait(50)
  const state = await repository.snapshot()
  assert.equal(failedWrites, 0, 'process 未对 job 写 failed 或 ready')
  assert.equal(state.jobs[jobId]?.status, 'running', 'job 保持 running 未被改写')
  assert.equal(saveCalls, 0)
  assert.equal(state.documents[pdf.hash], undefined)
  assert.equal(await exists(paths.dir), false, 'library/<id> 未重建')
  assert.equal(await exists(scratchJobRoot(runtimeRoot, pdf.hash, jobId)), false, '本任务 scratch 已清理')
  assert.equal(resolver.active, 0)
})

const B2_CONTENT = [
  { type: 'text', text: 'Abstract', text_level: 1, page_idx: 0, bbox: [0, 0, 100, 20] },
  { type: 'text', text: 'We study translation races against purge.', page_idx: 0, bbox: [0, 30, 100, 60] },
]

async function seedSidecarInLibrary(root, runtimeRoot, repository, { id, stem }) {
  const pdfName = stem + '.pdf'
  const paths = storePathsOf(runtimeRoot, { id, pdfName })
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.pdf, '%PDF-1.7 b2 ' + stem)
  await writeFile(join(paths.dir, stem + '.md'), '# Doc ' + stem + '\n\nWe study translation races against purge.\n')
  await writeFile(join(paths.dir, stem + '.outline.md'), '- Doc ' + stem + '\n')
  await writeFile(join(paths.dir, stem + '.dsh-paper.json'), JSON.stringify({ schemaVersion: 2 }))
  await writeFile(join(paths.dir, stem + '.content.json'), JSON.stringify(B2_CONTENT))
  const document = {
    id, pdfName, pdfPath: paths.pdf, outlineTruncated: false,
    readyAt: '2026-09-21T00:00:00.000Z', lastUsedAt: '2026-09-21T00:00:00.000Z', hidden: false,
    artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: stem + '.md', outlinePath: stem + '.outline.md', manifestPath: stem + '.dsh-paper.json', contentPath: stem + '.content.json' },
  }
  await repository.update(s => { s.documents[id] = document })
  return { document, paths, translationFile: join(paths.dir, stem + '.translation.json') }
}

function mountTranslateHost(t, runtimeRoot, llm) {
  const routes = new Map()
  const disposers = []
  let disposal
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined, on: () => () => {},
    effect: setup => disposers.push(setup()),
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }, { runtimeDir: runtimeRoot, translateHost: () => ({ llm }) })
  const post = async (path, body) => {
    const response = await routes.get(API_BASE + path).fetch(new Request('http://127.0.0.1' + API_BASE + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }))
    return { status: response.status, body: await response.json() }
  }
  t.after(async () => { if (!disposal) { disposal = true; for (const stop of disposers.reverse()) { try { await stop?.() } catch {} } } })
  return { post }
}

const okStream = async function* (request) {
  const prompt = String(request.messages[0].content[0].text)
  const ids = [...prompt.matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
  yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: '译文-' + id }))) }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

test('CR-05 B2 真生产接线：模型流挂起时 purge 完整成功（墓碑已清），放行后写译文 ENOENT 经 commitTranslation/runBatch 落队列 cancelled 非 failed 且不重建目录', { timeout: 25000 }, async t => {
  let releaseGate
  const gate = new Promise(r => { releaseGate = r })
  t.after(() => { releaseGate() })
  const root = tempRoot(t, 'dsh-paper-cr05-b2-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const id = IDS[0]
  const seeded = await seedSidecarInLibrary(root, runtimeRoot, repository, { id, stem: 'alpha' })
  let startedResolve
  const started = new Promise(r => { startedResolve = r })
  const llm = {
    prepareCall: async config => ({ config, inputModalities: ['text'], stream: async function* (request) {
      startedResolve()
      await gate
      yield* okStream(request)
    } }),
  }
  const api = mountTranslateHost(t, runtimeRoot, llm)
  await waitForQuietRuntime(runtimeRoot)
  const enq = await api.post('/translate', { sessionId: 'session-1', documentId: id })
  assert.equal(enq.status, 200, '入队 200: ' + JSON.stringify(enq.body))
  await withTimeout(started, 5000, 'B2 model stream gated')

  await withTimeout(purgeDocument({ runtimeRoot, repository, documentId: id, pdfName: seeded.document.pdfName }), 8000, 'B2 full purge')
  let s = await repository.snapshot()
  assert.equal(seeded && await exists(seeded.paths.dir), false, 'purge 已删目录')
  assert.equal(s.purgeTombstones?.[id], undefined, 'purge 完整成功：墓碑已清')
  assert.equal(s.documents[id], undefined, 'purge 完整成功：热记录已删')

  releaseGate()
  let cancelledObserved = false, lastProbe = null
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const probe = await api.post('/translate-resume', { documentId: id })
    lastProbe = probe
    if (probe.status === 200) {
      const st = probe.body?.state ?? {}
      if ((st.failed ?? 0) > 0 || (st.completed ?? 0) > 0) {
        assert.fail('任务落成了非 cancelled（failed/completed 非零）: ' + JSON.stringify(probe))
      }
    } else {
      assert.match(String(probe.body?.error ?? ''), /已取消/, '队列终态应为 cancelled（resume 对已取消任务拒绝），实际: ' + JSON.stringify(probe))
      cancelledObserved = true
      break
    }
    await wait(60)
  }
  assert.equal(cancelledObserved, true, '10s 内队列未观测到 cancelled: ' + JSON.stringify(lastProbe))
  await wait(200)
  assert.equal(await exists(seeded.paths.dir), false, '已删目录未重建')
  assert.equal(await exists(seeded.translationFile), false, '无译文文件')
  assert.equal(await exists(seeded.translationFile + '.tmp'), false)
  assert.equal((await repository.snapshot()).documents[id], undefined, '热记录未复活')
})

test('CR-05 B2 对拍：不执行 purge 时同配置合法首次翻译正常成功写译文、队列 completed=1 failed=0', { timeout: 25000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr05-b2ok-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const id = IDS[1]
  const seeded = await seedSidecarInLibrary(root, runtimeRoot, repository, { id, stem: 'beta' })
  const llm = { prepareCall: async config => ({ config, inputModalities: ['text'], stream: okStream }) }
  const api = mountTranslateHost(t, runtimeRoot, llm)
  await waitForQuietRuntime(runtimeRoot)
  const enq = await api.post('/translate', { sessionId: 'session-1', documentId: id })
  assert.equal(enq.status, 200, '入队 200: ' + JSON.stringify(enq.body))
  let doneState = null
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const probe = await api.post('/translate-resume', { documentId: id })
    if (probe.status === 200 && ((probe.body?.state?.completed ?? 0) > 0 || (probe.body?.state?.failed ?? 0) > 0)) { doneState = probe.body.state; break }
    if (probe.status !== 200) assert.fail('控制组不应取消: ' + JSON.stringify(probe))
    await wait(60)
  }
  assert.ok(doneState, '控制组 10s 内完成')
  assert.equal(doneState.completed, 1)
  assert.equal(doneState.failed, 0)
  assert.equal(doneState.cancelled, false)
  const written = JSON.parse(await readFile(seeded.translationFile, 'utf8'))
  assert.ok(written.blocks.some(b => typeof b.zh === 'string' && b.zh.length > 0), '译文非空且落盘')
})



