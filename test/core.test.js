import assert from 'node:assert/strict'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { buildContextMessage, deliveredDocumentIds } from '../lib/context.js'
import { PaperRepository, pruneStaleSelections, replaceStateFile } from '../lib/storage.js'
import { PaperResolver } from '../lib/resolver.js'
import { hydrateDocument } from '../lib/portable.js'
import { makeResolver, makeWorkspace, outlineBodyOf, tempRoot } from './helpers.mjs'

test('context message reports additions and removals and carries a durable baseline', () => {
  const documents = new Map([
    ['a', { id: 'a', pdfName: 'A.pdf', markdownPath: 'C:\\papers\\A.md', outlineText: '- A [b:p1-h1 .. b:p1-p8]' }],
    ['b', { id: 'b', pdfName: 'B.pdf', markdownPath: 'C:\\papers\\B.md', outlineText: '- B <unsafe> [b:p1-h1 .. b:p1-p3]', outlineTruncated: true, outlinePath: 'C:\\papers\\B-outline.md', markdownRevision: 'rev-2' }],
  ])
  const message = buildContextMessage({ desiredIds: ['b'], deliveredIds: ['a'], documents, id: 'message-1' })
  assert.match(message.content[0].text, /取消注入.*A\.pdf/s)
  assert.match(message.content[0].text, /新增或更新注入.*B\.pdf/s)
  assert.match(message.content[0].text, /B &lt;unsafe&gt;/)
  // 目录被截断时给「用 Paper_read 取」的指引，而不是磁盘路径（路径会把模型引去读盘）。
  assert.match(message.content[0].text, /<outline-truncated>/)
  assert.doesNotMatch(message.content[0].text, /C:\\papers/, '注入消息不带任何磁盘路径')
  assert.match(message.content[0].text, /Paper_read/, '并且明确引导调用工具')
  assert.deepEqual(deliveredDocumentIds({ snapshotEvents: () => [{ type: 'user/message', data: message }] }), ['b'])
  const updated = buildContextMessage({
    desiredIds: ['b'], deliveredState: { active: ['b'], unavailable: [], revisions: { b: 'rev-1' } }, documents, id: 'message-2',
  })
  assert.match(updated.content[0].text, /新增或更新注入/)
  documents.set('b', { ...documents.get('b'), unavailable: true })
  const unavailable = buildContextMessage({
    desiredIds: ['b'], deliveredState: { active: ['b'], unavailable: [], revisions: { b: 'rev-2' } }, documents, id: 'message-3',
  })
  assert.match(unavailable.content[0].text, /当前不可用/)
})

test('resolver falls back from VLM to pipeline', async t => {
  const { pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-fallback-', pdfBytes: '%PDF-1.7 fallback bytes' })
  const models = []
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    models.push(input.model)
    if (input.model === 'vlm') return { content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'VLM failed' }) }] }
    return { content: [{ type: 'text', text: '# Pipeline result\n' }] }
  })
  const { job } = await resolver.add(pdf, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  assert.deepEqual(models, ['vlm', 'pipeline'])
  assert.equal(state.jobs[job.id].status, 'ready')
  assert.equal(state.jobs[job.id].attempts[0].status, 'failed')
  assert.equal(state.jobs[job.id].attempts[1].status, 'ready')
})

test('parsed documents land in the runtime library directory and parse scratch is removed', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-analysis-', pdfBytes: '%PDF-1.7 analysis bytes' })
  let calls = 0
  const resolver = makeResolver(repository, async () => {
    calls += 1
    return { content: [{ type: 'text', text: '# Parsed\nbody\n' }] }
  })
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  const document = hydrateDocument(Object.values(state.documents).at(-1))
  // D127：解析产物落在 runtime 的 library/<documentId>/，不再是 PDF 旁的 analysis/。
  const assetsDir = join(root, 'runtime', 'library', document.id)
  const analysisMarkdown = join(assetsDir, 'paper.md')
  assert.equal(document.markdownPath, analysisMarkdown)
  assert.equal(document.outlinePath, join(assetsDir, 'paper.outline.md'))
  assert.equal(state.documents[document.id].outlineText, undefined)
  assert.equal(await readFile(analysisMarkdown, 'utf8'), '# Parsed\nbody\n')
  assert.match(await outlineBodyOf(document.outlinePath), /^- Parsed/)
  await assert.rejects(stat(join(root, 'runtime', 'documents', document.id)))
  await assert.rejects(stat(join(root, 'runtime', 'outlines', document.id)))

  await repository.update(current => {
    current.documents[document.id].hidden = true
    current.selections['session-1'] = { desired: [document.id], delivered: [document.id] }
  })
  // 复用隐藏源时不得重写 analysis 产物：预置的 outline 内容必须原样保留
  await writeFile(document.outlinePath, 'sentinel-outline')
  const reused = await resolver.add(pdf, 'session-1')
  await resolver.queue
  assert.equal(calls, 1)
  assert.equal(reused.document.id, document.id)
  assert.equal(reused.document.markdownPath, analysisMarkdown)
  assert.equal(await readFile(document.outlinePath, 'utf8'), 'sentinel-outline')
  const restored = await repository.snapshot()
  assert.equal(restored.documents[document.id].hidden, false)
  // outline 缺失时复用路径回填该文件，且仍不触发 MinerU
  await rm(document.outlinePath)
  await repository.update(current => { current.documents[document.id].hidden = true })
  const backfilled = await resolver.add(pdf, 'session-1')
  await resolver.queue
  assert.equal(calls, 1)
  assert.equal(backfilled.document.outlinePath, document.outlinePath)
  assert.match(await outlineBodyOf(document.outlinePath), /^- Parsed/)
})

test('retrying a failed parse reruns VLM then pipeline from scratch', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-retry-', pdfBytes: '%PDF-1.7 retry bytes' })
  const models = []
  let failAll = true
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    models.push(input.model)
    if (failAll) return { content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'boom' }) }] }
    return { content: [{ type: 'text', text: '# Retry parse\n' }] }
  })
  const { job } = await resolver.add(pdf, 'session-1')
  await resolver.queue
  const failed = (await repository.snapshot()).jobs[job.id]
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /vlm 失败/)
  // 残留一个看似有效的旧解析输出：重试必须无视它，从头重新解析
  const staleScratch = join(root, 'runtime', 'documents', failed.documentId, failed.id, 'vlm')
  await mkdir(staleScratch, { recursive: true })
  await writeFile(join(staleScratch, 'full.md'), '# Stale salvage\n')
  failAll = false
  const retried = await resolver.retry(job.id)
  await resolver.queue
  assert.deepEqual(models, ['vlm', 'pipeline', 'vlm'])
  assert.equal(retried.document, undefined)
  const state = await repository.snapshot()
  assert.equal(state.jobs[job.id].status, 'retried')
  assert.equal(state.jobs[job.id].replacementJobId, retried.job.id)
  assert.equal(state.jobs[retried.job.id].status, 'ready')
  const document = hydrateDocument(state.documents[retried.job.documentId])
  assert.equal(document.markdownPath, join(root, 'runtime', 'library', retried.job.documentId, 'paper.md'))
  assert.equal(await readFile(document.markdownPath, 'utf8'), '# Retry parse\n')
})

test('stale session selections are pruned while live sessions and stat failures are kept', async t => {
  const root = tempRoot(t, 'dsh-paper-sweep-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const analysis = join(root, 'analysis', 'deleted-session-paper.md')
  await mkdir(join(root, 'analysis'), { recursive: true })
  await writeFile(analysis, '# Persisted analysis\n')
  await repository.update(state => {
    state.documents['doc-a'] = { id: 'doc-a', hidden: false }
    state.documents['doc-b'] = { id: 'doc-b', hidden: false, markdownPath: analysis }
    state.documents['doc-shared'] = { id: 'doc-shared', hidden: false }
    state.selections['session-live'] = { documentIds: ['doc-a', 'doc-shared'], desired: ['doc-a'], delivered: ['doc-a'] }
    state.selections['session-deleted'] = { documentIds: ['doc-b', 'doc-shared'], desired: ['doc-b'], delivered: [] }
    state.selections['session-error'] = { documentIds: ['doc-a'], desired: ['doc-a'], delivered: [] }
  })
  const persistence = {
    async stat(id) {
      if (id === 'session-deleted') return undefined
      if (id === 'session-error') throw new Error('backend unavailable')
      return { header: { id }, revision: 'rev' }
    },
  }
  const warnings = []
  const logger = { info() {}, warn(message) { warnings.push(message) }, error() {} }
  const removed = await pruneStaleSelections(repository, persistence, logger)
  assert.equal(removed, 1)
  const state = await repository.snapshot()
  assert.deepEqual(Object.keys(state.selections).sort(), ['session-error', 'session-live'])
  assert.deepEqual(state.selections['session-live'].desired, ['doc-a'])
  assert.equal(state.documents['doc-b'].hidden, true)
  assert.equal(state.documents['doc-shared'].hidden, false)
  assert.equal(await readFile(analysis, 'utf8'), '# Persisted analysis\n')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /session-error/)
})

test('the document id is a content hash, so renaming the PDF keeps hitting the same record', async t => {
  const root = tempRoot(t, 'dsh-paper-rename-')
  const originalDir = join(root, 'original')
  const movedDir = join(root, 'moved')
  await mkdir(originalDir)
  const pdf = join(originalDir, 'paper.pdf')
  await writeFile(pdf, '%PDF-1.7 rename bytes')
  const repository = new PaperRepository(join(root, 'runtime'))
  let calls = 0
  const resolver = makeResolver(repository, async () => {
    calls += 1
    return { content: [{ type: 'text', text: '# Renamed\n' }] }
  })
  const first = await resolver.add(pdf, 'session-1')
  await resolver.queue
  // 解析成功后 documentId 以状态里的文档记录为准（job 记录与文档记录是两层）。
  const snapshot = await repository.snapshot()
  const documentId = Object.keys(snapshot.documents)[0]
  assert.equal(documentId, first.job.documentId, '文档 id 就是 PDF 内容哈希')
  const stored = hydrateDocument(snapshot.documents[documentId])
  // 产物在 runtime 的 library/<hash>/，与原始 PDF 在哪无关。
  assert.equal(stored.markdownPath, join(root, 'runtime', 'library', documentId, 'paper.md'))
  assert.equal(await readFile(stored.markdownPath, 'utf8'), '# Renamed\n')

  // 把 PDF 移走并改名：入库那一刻算出的哈希只取决于**内容**，所以还是同一篇。
  await rename(originalDir, movedDir)
  const renamed = join(movedDir, 'renamed.pdf')
  await rename(join(movedDir, 'paper.pdf'), renamed)
  const again = await resolver.add(renamed, 'session-1')
  assert.equal(calls, 1, '同一内容重新入库不得再次调 MinerU')
  assert.equal(again.document.id, documentId)
  // 原 PDF 改名后 pdfName 跟着更新，但**产物位置仍按冻结的主名**，文件没被搬走。
  assert.equal(await readFile(stored.markdownPath, 'utf8'), '# Renamed\n')
})

test('portable metadata migration upgrades a legacy manifest and writes the cold locator', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-manifest-migration-', pdfBytes: '%PDF-1.7 manifest migration bytes' })
  const resolver = makeResolver(repository, async () => ({ content: [{ type: 'text', text: '# Migrated\n' }] }))
  const first = await resolver.add(pdf, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  const document = state.documents[first.job.documentId]
  const manifestPath = hydrateDocument(document).manifestPath
  const legacyManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  legacyManifest.schemaVersion = 1
  delete legacyManifest.metadata
  await writeFile(manifestPath, `${JSON.stringify(legacyManifest, null, 2)}\n`)
  await writeFile(repository.archivePath(document.id), `${JSON.stringify(document, null, 2)}\n`)
  await repository.update(current => { current.documents[document.id] = document })

  const result = await repository.migratePortableDocuments()
  assert.equal(result.migrated, 1)
  assert.deepEqual(result.failures, [])
  const migratedManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(migratedManifest.schemaVersion, 2)
  assert.equal(migratedManifest.metadata.readyAt, document.readyAt)
  const locator = JSON.parse(await readFile(repository.archivePath(document.id), 'utf8'))
  assert.deepEqual(Object.keys(locator).sort(), ['artifact', 'id', 'pdfPath'])
})

test('portable metadata migration retains legacy records when the manifest is not writable', async t => {
  const root = tempRoot(t, 'dsh-paper-manifest-migration-failure-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const id = 'e'.repeat(64)
  const document = {
    id,
    pdfName: 'missing.pdf',
    pdfPath: join(root, 'missing', 'missing.pdf'),
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: join('analysis', 'missing.md'),
      outlinePath: join('analysis', 'missing.outline.md'),
      manifestPath: join('analysis', 'missing.dsh-paper.json'),
    },
  }
  const archiveDir = join(root, 'runtime', 'archive', id.slice(0, 2))
  await mkdir(archiveDir, { recursive: true })
  await writeFile(repository.archivePath(id), `${JSON.stringify(document, null, 2)}\n`)
  await repository.update(state => { state.documents[id] = document })

  const result = await repository.migratePortableDocuments()
  assert.equal(result.migrated, 0)
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].id, id)
  assert.equal(JSON.parse(await readFile(repository.archivePath(id), 'utf8')).pdfName, 'missing.pdf')
  assert.equal((await repository.snapshot()).documents[id].pdfName, 'missing.pdf')
})

test('hidden document compaction keeps 200 hot records and archives older metadata', async t => {
  const root = tempRoot(t, 'dsh-paper-compact-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const activeId = 'f'.repeat(64)
  const staleId = 'a'.repeat(64)
  await repository.update(state => {
    state.documents[activeId] = { id: activeId, hidden: false, readyAt: '2026-01-01T00:00:00.000Z' }
    state.documents[staleId] = { id: staleId, hidden: false, outlineText: 'large cached outline', readyAt: '2020-01-01T00:00:00.000Z' }
    state.selections.active = { documentIds: [activeId], desired: [], delivered: [] }
    for (let index = 0; index < 201; index += 1) {
      const id = index.toString(16).padStart(64, '0')
      state.documents[id] = {
        id,
        hidden: true,
        outlineText: 'large cached outline',
        readyAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      }
      state.jobs[`job-${index}`] = { id: `job-${index}`, status: 'ready', updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString() }
    }
    state.jobs.running = { id: 'running', status: 'running', updatedAt: '2025-01-01T00:00:00.000Z' }
  })

  const result = await repository.compact()
  const state = await repository.snapshot()
  const oldestId = '0'.repeat(64)
  assert.equal(result.archivedDocuments, 1)
  assert.equal(result.removedJobs, 1)
  assert.equal(Object.keys(state.documents).length, 202)
  assert.equal(Object.keys(state.jobs).length, 201)
  // 未隐藏文档既不被移出,也不被裁掉缓存字段。
  assert.equal(state.documents[staleId].hidden, false)
  assert.equal(state.documents[staleId].outlineText, 'large cached outline')
  assert.equal(state.jobs.running.status, 'running')
  assert.equal(state.documents[activeId].hidden, false)
  assert.equal(Object.values(state.documents).filter(document => document.hidden).some(document => document.outlineText !== undefined), false)
  assert.equal(state.documents[oldestId], undefined)
  assert.equal((await repository.archivedDocument(oldestId)).id, oldestId)
})

test('a retired settings key is dropped on read and stays gone after the next write', async t => {
  const root = tempRoot(t, 'dsh-paper-retired-settings-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const statePath = join(root, 'runtime', 'state.json')
  await mkdir(join(root, 'runtime'), { recursive: true })
  // 手写一份旧宿主留下的状态:settings 里还带着**两个**已退役的设置键。
  // 🔴 两个都要覆盖。zoteroDataDir 是后退役的那个 —— 当初只从 DEFAULT_SETTINGS 里删掉、
  // 忘了加进 RETIRED_SETTINGS,于是它一直留在状态文件里(对抗性检查实测抓到)。
  // 这条把「退役设置键必须进那张表」钉住,免得同一个漏法再犯第三次。
  await writeFile(statePath, `${JSON.stringify({
    version: 3,
    documents: {},
    jobs: {},
    selections: {},
    settings: { outlineBudgetBytes: 8192, summaryCleanup: { enabled: true, inactiveDays: 60 }, zoteroDataDir: 'C:/old/Zotero' },
  }, null, 2)}\n`)
  // 读出来就该没有它 —— 靠 readState 显式剔除,而不是"等下次写入碰巧抹掉"。
  const snapshot = await repository.snapshot()
  assert.equal('summaryCleanup' in snapshot.settings, false)
  assert.equal('zoteroDataDir' in snapshot.settings, false)
  assert.equal(snapshot.settings.outlineBudgetBytes, 8192)
  // 任何一次写入之后,磁盘上也不该再有它,其余设置原样保留。
  await repository.compact()
  const stored = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal('summaryCleanup' in stored.settings, false)
  assert.equal('zoteroDataDir' in stored.settings, false)
  assert.equal(stored.settings.outlineBudgetBytes, 8192)
})

/**
 * 版本守卫：`state.json` 的 version 此前写了没人读 —— 读侧无条件覆盖成 3，
 * 于是「未来版本」与「我们的版本」在代码眼里没有区别，退回到旧版本就是拿旧结构覆盖新结构。
 * 这条按 library.js 的 loadEnvelope 同一套口径钉住三种情形。
 */
test('state.json 的 version：未来版本拒写、缺省按当前版本读、非正整数拒写', async t => {
  const root = tempRoot(t, 'dsh-paper-state-version-')
  const statePath = join(root, 'runtime', 'state.json')
  await mkdir(join(root, 'runtime'), { recursive: true })

  // 1) 未来版本：读得懂也不许写，写回去会抹掉它多出来的字段。
  await writeFile(statePath, `${JSON.stringify({ version: 99, documents: {}, jobs: {}, selections: {}, settings: {} })}\n`)
  const future = new PaperRepository(join(root, 'runtime'))
  await assert.rejects(() => future.snapshot(), /比本插件认识的更新/)

  // 2) 缺 version 的历史文件：字段都还认得，按当前版本读。
  await writeFile(statePath, `${JSON.stringify({ documents: {}, jobs: {}, selections: {}, settings: { outlineBudgetBytes: 4096 } })}\n`)
  const legacy = new PaperRepository(join(root, 'runtime'))
  const snapshot = await legacy.snapshot()
  assert.equal(snapshot.version, 3, '缺 version 的老文件读作当前版本')
  assert.equal(snapshot.settings.outlineBudgetBytes, 4096, '老文件里的设置照样读得出来')

  // 3) 版本号不是正整数：停下而不是猜。
  await writeFile(statePath, `${JSON.stringify({ version: 'v3', documents: {}, jobs: {}, selections: {}, settings: {} })}\n`)
  const broken = new PaperRepository(join(root, 'runtime'))
  await assert.rejects(() => broken.snapshot(), /不是正整数/)
})

test('a retired document field is dropped from both hot and cold records on read', async t => {
  const root = tempRoot(t, 'dsh-paper-retired-document-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const hotId = 'a'.repeat(64)
  const coldId = 'b'.repeat(64)
  const statePath = join(root, 'runtime', 'state.json')
  await mkdir(join(root, 'runtime'), { recursive: true })
  // 手写一份旧宿主留下的状态：热记录与冷记录都还带着已退役的 source。
  await writeFile(statePath, `${JSON.stringify({
    version: 3,
    documents: { [hotId]: { id: hotId, pdfName: 'hot.pdf', source: 'zotero', hidden: false } },
    jobs: {},
    selections: {},
    settings: {},
  }, null, 2)}\n`)
  await mkdir(join(root, 'runtime', 'archive', coldId.slice(0, 2)), { recursive: true })
  await writeFile(repository.archivePath(coldId), `${JSON.stringify({ id: coldId, pdfName: 'cold.pdf', source: 'dsh-paper' }, null, 2)}\n`)

  // 热记录走 readState、冷记录走 rawArchivedDocuments 直读 JSON —— 两条路都要剔。
  const before = (await stat(statePath)).mtimeMs
  const snapshot = await repository.snapshot()
  assert.equal('source' in snapshot.documents[hotId], false, '热记录读出来不带 source')
  assert.equal('source' in (await repository.rawArchivedDocument(coldId)), false, '冷记录直读也不带 source')
  assert.equal('source' in (await repository.rawArchivedDocuments())[0], false)
  // 只读时剔除：读一次不该动用户的文件（那 148 份记录不该被这一版插件整体重写）。
  assert.equal((await stat(statePath)).mtimeMs, before, '读状态不重写磁盘')

  // 记录下次被写回时自然干净：不靠"等下次写入碰巧抹掉"，而是读时就已经没有它。
  await repository.compact()
  assert.equal('source' in JSON.parse(await readFile(statePath, 'utf8')).documents[hotId], false)
})

test('state writes retry the Windows rename race instead of failing the update', async () => {
  const attempts = []
  const flaky = async (from, to) => {
    attempts.push(from)
    if (attempts.length < 3) {
      const error = new Error('EPERM: operation not permitted, rename')
      error.code = 'EPERM'
      throw error
    }
  }
  await replaceStateFile('tmp-flaky', 'state.json', flaky)
  assert.equal(attempts.length, 3)

  const fatal = async () => {
    const error = new Error('ENOENT: no such file or directory')
    error.code = 'ENOENT'
    throw error
  }
  await assert.rejects(() => replaceStateFile('tmp-fatal', 'state.json', fatal), /ENOENT/)

  let exhausted = 0
  const always = async () => {
    exhausted += 1
    const error = new Error('EBUSY: resource busy or locked')
    error.code = 'EBUSY'
    throw error
  }
  await assert.rejects(() => replaceStateFile('tmp-busy', 'state.json', always), /EBUSY/)
  assert.equal(exhausted, 10)
})
