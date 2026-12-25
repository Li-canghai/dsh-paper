/**
 * 永久删除（P8 之后的新形态：一篇的全部资产都在 runtime 的一个目录里）。
 *
 * 这一组钉的是**不可恢复操作的安全边界**：
 *   1. 只有回收站里的能删（canPurge，fail closed）；
 *   2. 删的是 runtime 的 `library/<id>/`，**用户论文目录一个字节都不动**；
 *   3. 状态里的文档记录、job 记录、各会话选择里的引用一起清掉；
 *   4. 每次真删都留一条账（trash-log.json），且**记账失败不让删除失败**；
 *   5. 重复删、删不存在的目录都当成功（幂等）。
 */
import assert from 'node:assert/strict'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { appendTrashLog, canPurge, MAX_TRASH_LOG_ENTRIES, setTrashed, TRASH_LOG_FILE_NAME } from '../lib/library.js'
import { purgeDocument } from '../lib/purge.js'
import { PaperRepository } from '../lib/storage.js'
import { pageImageCacheDirOf, scratchDocumentDir, storePathsOf } from '../lib/store-paths.js'
import { createTaskStore } from '../lib/tasks.js'
import { usagePathOf } from '../lib/usage.js'
import { tempRoot } from './helpers.mjs'

const exists = async path => access(path).then(() => true, () => false)
const DOC_ID = 'a'.repeat(64)

// 这条钉的是**越界删除**：documentId 直接来自请求面（`/library` 的 purge 分支只做 validId），
// 而 validId 放行 '.'，所以 '..' 能走到这里。storePathsOf 必须自己把它判掉，
// 否则 `rm(join(runtimeRoot, 'library', '..'))` 就是删掉整个 runtime。
test('purge 拒绝会把 rm 带出 runtime 的 documentId，且不碰任何东西', async t => {
  const root = tempRoot(t, 'dsh-paper-purge-badid-')
  const runtimeRoot = join(root, 'runtime')
  await mkdir(runtimeRoot, { recursive: true })
  const sentinel = join(root, 'keep.txt')
  await writeFile(sentinel, 'keep')
  const repository = new PaperRepository(runtimeRoot)

  await assert.rejects(
    () => purgeDocument({ runtimeRoot, repository, documentId: '..', pdfName: 'x.pdf' }),
    /论文 ID 无效/,
  )
  assert.equal(await exists(sentinel), true, 'runtime 的上一级必须原样还在')
  assert.equal(await exists(join(root, 'x.md')), false)
  assert.equal(await exists(join(runtimeRoot, 'x.json')), false)
})

/** 造一篇「已入库」的论文：runtime 有资产、状态有记录、会话选择里有引用。 */
async function seeded(t, { documentId = DOC_ID, pdfName = 'paper.pdf' } = {}) {
  const root = tempRoot(t, 'dsh-paper-purge-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const paths = storePathsOf(runtimeRoot, { id: documentId, pdfName })
  await mkdir(join(paths.dir, 'pages'), { recursive: true })
  await writeFile(paths.pdf, '%PDF-1.7 purge bytes')
  await writeFile(paths.markdown, '# Purge\n')
  await writeFile(paths.item, '{}')
  await writeFile(join(paths.dir, 'pages', '1@1200.webp'), 'page bytes')
  await repository.update(state => {
    state.documents[documentId] = {
      id: documentId, pdfName, pdfPath: paths.pdf, hidden: false,
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
    }
    state.jobs['job-parse'] = { id: 'job-parse', documentId, status: 'ready', kind: 'parse' }
    state.jobs['job-translate'] = { id: 'job-translate', documentId, status: 'ready', kind: 'translate' }
    state.jobs['job-other'] = { id: 'job-other', documentId: 'b'.repeat(64), status: 'ready', kind: 'parse' }
    // 🔴 deliveredUnavailable 也要种上：它是第四个字段，purge 曾经只摘前三个，
    // 留下已删论文的 id（前端据此判「待取消」）。不种，就测不出这个漏。
    state.selections['session-1'] = {
      documentIds: [documentId, 'b'.repeat(64)],
      desired: [documentId],
      delivered: [documentId],
      deliveredUnavailable: [documentId, 'b'.repeat(64)],
    }
  })
  // 用户论文目录：一个与 runtime 无关的目录，里面有个旧版本遗留的 analysis/。
  const paperDir = join(root, 'papers')
  await mkdir(join(paperDir, 'analysis'), { recursive: true })
  await writeFile(join(paperDir, 'analysis', 'paper.md'), '# Legacy\n')
  await writeFile(join(paperDir, pdfName), '%PDF-1.7 purge bytes')
  return { root, runtimeRoot, repository, paths, paperDir }
}

/**
 * 造出「**不在** `library/<id>/` 里的那些残留面」：页面图缓存、解析 scratch、用量账本、任务清单。
 *
 * 它们才是永久删除真正会漏掉的部分 —— 正文资产在一个目录里，这四样各在别处。
 * 同时给另一篇（otherId）种一份同类资产：清理必须**按篇**，不能把整个缓存目录端掉。
 */
async function seedResidue(runtimeRoot, documentId, { otherId = 'b'.repeat(64) } = {}) {
  const cacheDir = pageImageCacheDirOf(runtimeRoot, documentId)
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, '1@1200.webp'), 'cached page')
  const scratch = scratchDocumentDir(runtimeRoot, documentId)
  await mkdir(join(scratch, 'job-parse'), { recursive: true })
  await writeFile(join(scratch, 'job-parse', 'out.md'), '# scratch')
  const otherCache = pageImageCacheDirOf(runtimeRoot, otherId)
  await mkdir(otherCache, { recursive: true })
  await writeFile(join(otherCache, '1@1200.webp'), 'other page')
  const otherScratch = scratchDocumentDir(runtimeRoot, otherId)
  await mkdir(otherScratch, { recursive: true })
  await writeFile(join(otherScratch, 'keep.md'), '# keep')
  const usageFile = usagePathOf(runtimeRoot)
  await writeFile(usageFile, `${JSON.stringify({
    version: 1,
    records: {
      'job-parse': { jobId: 'job-parse', documentId, provider: 'p', model: 'm', usage: { inputTokens: 11, outputTokens: 22, totalTokens: 33 }, at: '2026-10-01T00:00:00.000Z' },
      'job-other': { jobId: 'job-other', documentId: otherId, provider: 'p', model: 'm', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, at: '2026-10-01T00:00:00.000Z' },
    },
  }, null, 2)}\n`)
  const tasksFile = join(runtimeRoot, 'tasks.json')
  await writeFile(tasksFile, `${JSON.stringify({
    schemaVersion: 1,
    tasks: [
      { id: 'task-a', kind: 'pdf-analysis', sessionId: 's', label: '混着两篇', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', items: [{ key: documentId, documentId }, { key: otherId, documentId: otherId }] },
      { id: 'task-b', kind: 'pdf-analysis', sessionId: 's', label: '只有这一篇', createdAt: '2026-10-01T00:01:00.000Z', updatedAt: '2026-10-01T00:01:00.000Z', items: [{ key: documentId, documentId }] },
    ],
  }, null, 2)}\n`)
  return { cacheDir, scratch, otherCache, otherScratch, usageFile, tasksFile }
}

test('canPurge refuses anything that is not in the recycle bin', () => {
  // fail closed：判定不出来就不删。
  for (const value of [null, undefined, 42, 'text', [], true]) {
    assert.equal(canPurge(value).ok, false, JSON.stringify(value))
  }
  assert.equal(canPurge({ trashed: false }).ok, false)
  assert.equal(canPurge({}).ok, false, '缺 trashed 字段按未删除处理')
  assert.equal(canPurge({ trashed: 'yes' }).ok, false, '严格 === true，字符串不算')
  assert.equal(canPurge({ trashed: 1 }).ok, false)
  assert.equal(canPurge({ trashed: true }).ok, true)
  // 恢复之后就不再可删：{ trashed: false, trashedAt: null } 是 setTrashed 的产物。
  assert.equal(canPurge(setTrashed({ trashed: true }, false)).ok, false)
})

test('purgeDocument removes the runtime directory, the records and the session references', async t => {
  const { runtimeRoot, repository, paths, paperDir } = await seeded(t)
  const result = await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })

  assert.equal(result.removedDir, paths.dir)
  assert.equal(result.files, 4, 'PDF + Markdown + item + 一张页面图')
  assert.equal(result.jobs, 2, '解析任务与翻译任务都清掉')
  assert.equal(await exists(paths.dir), false, '整个资产目录没了')

  const state = await repository.snapshot()
  assert.equal(state.documents[DOC_ID], undefined, '文档记录清掉')
  assert.equal(state.jobs['job-parse'], undefined)
  assert.equal(state.jobs['job-translate'], undefined)
  assert.equal(state.jobs['job-other'] !== undefined, true, '别的篇的任务记录不动')
  assert.deepEqual(state.selections['session-1'].documentIds, ['b'.repeat(64)], '会话选择里的引用一并摘掉')
  assert.deepEqual(state.selections['session-1'].desired, [])
  assert.deepEqual(state.selections['session-1'].delivered, [])
  // 第四个字段同样要摘干净，且别的篇那一条留着。
  assert.deepEqual(state.selections['session-1'].deliveredUnavailable, ['b'.repeat(64)], 'deliveredUnavailable 里的引用一并摘掉')

  // 🔴 用户论文目录一个字节都不动，包括旧版本遗留的 analysis/。
  assert.equal(await exists(join(paperDir, 'analysis', 'paper.md')), true)
  assert.equal(await readFile(join(paperDir, 'analysis', 'paper.md'), 'utf8'), '# Legacy\n')
})

test('purgeDocument leaves a trace in the trash log', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })

  const log = JSON.parse(await readFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), 'utf8'))
  assert.equal(log.schemaVersion, 1)
  assert.equal(log.entries.length, 1)
  assert.equal(log.entries[0].documentId, DOC_ID)
  assert.equal(log.entries[0].pdfName, 'paper.pdf')
  assert.equal(log.entries[0].files, 4)
  assert.equal(typeof log.entries[0].at, 'string')
})

test('purging twice is idempotent, and a broken trash log never blocks the deletion', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  // 第二次：目录已不在，照样成功（force），只是文件数是 0。
  const again = await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  assert.equal(again.files, 0)

  // 账本被写坏：删除本身**不受影响**（记账是留痕，不是前置条件）。
  await writeFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), '{ not json')
  const other = 'c'.repeat(64)
  const paths = storePathsOf(runtimeRoot, { id: other, pdfName: 'other.pdf' })
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.markdown, '# Other\n')
  const third = await purgeDocument({ runtimeRoot, repository, documentId: other, pdfName: 'other.pdf' })
  assert.equal(third.files, 1, '坏账本不该影响删除')
  const repaired = JSON.parse(await readFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), 'utf8'))
  assert.equal(repaired.entries.length, 1, '坏账本当空账本重来')
  assert.equal(repaired.entries[0].documentId, other)
})

test('appendTrashLog keeps the ledger bounded and tolerates junk', () => {
  // 坏输入一律当空账本，不抛。
  for (const value of [null, undefined, 42, 'text', [], { entries: 'nope' }, { entries: [null, 3, 'x'] }]) {
    const next = appendTrashLog(value, { documentId: 'd1' })
    assert.equal(Array.isArray(next.entries), true)
    assert.equal(next.entries.length, 1, JSON.stringify(value))
  }
  // 上限：只留最新的 MAX_TRASH_LOG_ENTRIES 条。
  let log = {}
  for (let index = 0; index < MAX_TRASH_LOG_ENTRIES + 20; index += 1) {
    log = appendTrashLog(log, { documentId: `d${index}` })
  }
  assert.equal(log.entries.length, MAX_TRASH_LOG_ENTRIES)
  assert.equal(log.entries.at(-1).documentId, `d${MAX_TRASH_LOG_ENTRIES + 19}`, '留下的是最新的')
})

test('purgeDocument 清掉库目录之外的残留：页面图缓存、解析 scratch、用量账本、任务条目（D155）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  const residue = await seedResidue(runtimeRoot, DOC_ID)
  const taskStore = createTaskStore({ root: runtimeRoot })

  const result = await purgeDocument({
    runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf', tasks: taskStore,
  })

  // ① 页面图缓存：一篇读满几 MB，且再无其它回收路径
  assert.equal(await exists(residue.cacheDir), false, '这一篇的页面图缓存必须删掉')
  // ② 解析 scratch：不依赖启动期孤儿扫描
  assert.equal(await exists(residue.scratch), false, '这一篇的解析 scratch 必须删掉')
  // ③ 用量账本
  const usage = JSON.parse(await readFile(residue.usageFile, 'utf8'))
  assert.equal(Object.keys(usage.records).length, 1, '只留下别的篇那一条')
  assert.equal(usage.records['job-other'].documentId, 'b'.repeat(64))
  assert.equal(result.usage, 1, '回报删掉的用量条数')
  // ④ 任务清单：混着的摘掉一条，只剩这一篇的整条丢掉
  const tasks = JSON.parse(await readFile(residue.tasksFile, 'utf8'))
  assert.equal(tasks.tasks.length, 1, '只剩别的篇那一条任务')
  assert.equal(tasks.tasks[0].id, 'task-a')
  assert.deepEqual(tasks.tasks[0].items.map(item => item.documentId), ['b'.repeat(64)])
  assert.equal(result.tasks, 2, '回报改动过的任务数')
  // ⑤ 留痕把这两项也记上
  const log = JSON.parse(await readFile(join(runtimeRoot, TRASH_LOG_FILE_NAME), 'utf8'))
  assert.equal(log.entries[0].usage, 1)
  assert.equal(log.entries[0].tasks, 2)

  // 🔴 按篇清理：别的篇的同类资产一个字节都不能动
  assert.equal(await exists(residue.otherCache), true, '别的篇的页面图缓存不动')
  assert.equal(await exists(residue.otherScratch), true, '别的篇的 scratch 不动')
  assert.equal(await exists(paths.dir), false)
})

test('purgeDocument 幂等：残留面本来就不存在时照样成功，且不伪造计数（D155）', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  // 一遍都不种：页面图缓存/scratch/账本/任务清单都不存在。
  const first = await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  assert.equal(first.usage, 0, '没有账本可清 → 0')
  assert.equal(first.tasks, 0, '没有任务清单可清 → 0')
  // 再来一次：全都已不存在，仍然成功（force）。
  const again = await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  assert.equal(again.files, 0)
  assert.equal(again.usage, 0)
  assert.equal(again.tasks, 0)
})

test('purgeDocument cleans the cold archive locator too', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  await mkdir(join(runtimeRoot, 'archive', DOC_ID.slice(0, 2)), { recursive: true })
  await writeFile(repository.archivePath(DOC_ID), JSON.stringify({ id: DOC_ID, pdfPath: 'x', artifact: {} }))
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  assert.equal(await exists(repository.archivePath(DOC_ID)), false, '冷记录也要删掉')
  // 🔴 空掉的分片目录也要收走，否则留下 archive/aa/ 这种空壳（实测真实 runtime 里就有两个）。
  assert.equal(await exists(join(runtimeRoot, 'archive', DOC_ID.slice(0, 2))), false, '空分片目录一并收走')
})

test('removeArchivedDocument 失败：墓碑与冷定位/state 记录保留可幂等重试，重试后彻底清理（CR-05）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  await repository.writeArchivedRecord((await repository.snapshot()).documents[DOC_ID])
  const remove = repository.removeArchivedDocument.bind(repository)
  repository.removeArchivedDocument = async () => { throw Object.assign(new Error('fixture: locked archive'), { code: 'EACCES' }) }
  await assert.rejects(() => purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' }), { code: 'EACCES' })
  const s1 = JSON.parse(await readFile(repository.path, 'utf8'))
  assert.ok(s1.purgeTombstones?.[DOC_ID], '冷定位删失败时墓碑保留')
  assert.ok(s1.documents[DOC_ID], '失败时 state.documents 记录保留供重试')
  assert.equal(s1.jobs['job-parse'] !== undefined, true, '失败时 jobs 保留')
  assert.equal(await exists(repository.archivePath(DOC_ID)), true, '冷定位未删')
  assert.equal(await exists(paths.dir), false, '目录在第 2 阶段已先删（第 3 阶段删冷定位失败）')
  assert.equal(await exists(join(runtimeRoot, TRASH_LOG_FILE_NAME)), false, '失败时不写成功 trash-log')
  repository.removeArchivedDocument = remove
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  const s2 = await repository.snapshot()
  assert.equal(s2.purgeTombstones?.[DOC_ID], undefined)
  assert.equal(s2.documents[DOC_ID], undefined)
  assert.equal(await exists(paths.dir), false)
  assert.equal(await exists(repository.archivePath(DOC_ID)), false)
})

test('最终 state 清理失败：冷定位已删但墓碑与记录保留、锁已释放，重试补完清理', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  await repository.writeArchivedRecord((await repository.snapshot()).documents[DOC_ID])
  const update = repository.update.bind(repository)
  let calls = 0
  repository.update = async (...args) => {
    calls += 1
    if (calls >= 2) throw new Error('fixture: state write failed')
    return update(...args)
  }
  await assert.rejects(() => purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' }), /state write failed/)
  assert.equal(await exists(paths.dir), false)
  const sDisk = JSON.parse(await readFile(repository.path, 'utf8'))
  assert.ok(sDisk.purgeTombstones?.[DOC_ID], '最终 state 更新失败时持久墓碑仍在')
  assert.ok(sDisk.documents[DOC_ID], 'state 记录仍在供重试')
  assert.equal(await exists(repository.archivePath(DOC_ID)), false, '第 3 阶段先删了冷定位但墓碑是持久重试定位')
  repository.update = update
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  const s2 = await repository.snapshot()
  assert.equal(s2.purgeTombstones?.[DOC_ID], undefined)
  assert.equal(s2.documents[DOC_ID], undefined)
  assert.equal(await exists(repository.archivePath(DOC_ID)), false)
})

test('cold-only cleanup keeps a durable state locator before removing the archive', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  await repository.writeArchivedRecord((await repository.snapshot()).documents[DOC_ID])
  await repository.update(state => { delete state.documents[DOC_ID] })
  const remove = repository.removeArchivedDocument.bind(repository)
  repository.removeArchivedDocument = async id => {
    // v3 不再把冷记录复制进热表；持久墓碑本身就是可重试定位（tombstone.pdfName + id）
    const disk = JSON.parse(await readFile(repository.path, 'utf8'))
    assert.ok(disk.purgeTombstones?.[id]?.pdfName, 'interruption cannot orphan remaining cleanup without a tombstone')
    return remove(id)
  }
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  assert.equal(await exists(paths.dir), false)
  assert.equal((await repository.snapshot()).documents[DOC_ID], undefined)
})

test('冷记录分片非空时不被误删：同分片还有别的论文（D155）', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  // 同前两位、不同 id 的另一篇冷记录：分片不是空目录，purge 不得把它端掉。
  const sibling = 'aa' + 'b'.repeat(62)
  await mkdir(repository.archivePath(sibling).replace(/[\\/][^\\/]+$/, ''), { recursive: true })
  await writeFile(repository.archivePath(sibling), JSON.stringify({ id: sibling, pdfPath: 'y', artifact: {} }))
  await writeFile(repository.archivePath(DOC_ID), JSON.stringify({ id: DOC_ID, pdfPath: 'x', artifact: {} }))
  await purgeDocument({ runtimeRoot, repository, documentId: DOC_ID, pdfName: 'paper.pdf' })
  assert.equal(await exists(repository.archivePath(DOC_ID)), false)
  assert.equal(await exists(repository.archivePath(sibling)), true, '同分片别的论文必须留着')
  assert.equal(await exists(join(runtimeRoot, 'archive', DOC_ID.slice(0, 2))), true, '分片非空 → 保留')
})
// ---------------------------------------------------------------------------
// 路由层：/library 的 purge 与 empty-trash

/** 起一个真 host（connection 面），返回 POST 助手。 */
function startHost(root, config = {}) {
  const routes = new Map()
  const logs = []
  apply({
    logger: { info: message => logs.push(String(message)), warn: message => logs.push(String(message)), error: message => logs.push(String(message)) },
    get() { return undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }, { runtimeDir: join(root, 'runtime'), ...config })
  const post = async (path, body) => {
    const response = await routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080' }, body: JSON.stringify(body),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { post, logs }
}

/** 起 host 前把「已入库 + 已进回收站」的一篇种进 runtime 与状态。 */
async function seedTrashed(root, { documentId = DOC_ID, pdfName = 'paper.pdf', trashed = true } = {}) {
  const seededOne = await seedInto(root, { documentId, pdfName })
  if (trashed) await writeFile(seededOne.paths.item, `${JSON.stringify({ schemaVersion: 1, starred: false, pinned: false, status: 'unread', tags: [], added: '', lastOpened: null, progress: null, trashed: true, trashedAt: '2026-10-01T00:00:00.000Z' })}\n`)
  return seededOne
}

/** 只造资产与状态记录（不写 item.json），供 seedTrashed 复用。 */
async function seedInto(root, { documentId = DOC_ID, pdfName = 'paper.pdf' } = {}) {
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const paths = storePathsOf(runtimeRoot, { id: documentId, pdfName })
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.pdf, '%PDF-1.7 route purge bytes')
  await writeFile(paths.markdown, '# Route\n')
  await repository.update(state => {
    state.documents[documentId] = {
      id: documentId, pdfName, pdfPath: paths.pdf, hidden: false,
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
    }
  })
  return { paths, runtimeRoot, repository }
}

test('POST /library purge refuses a paper that is not in the recycle bin (409)', async t => {
  const root = tempRoot(t, 'dsh-paper-route-purge-')
  await seedTrashed(root, { trashed: false })
  const { post } = startHost(root)
  const refused = await post('/library', { documentId: DOC_ID, action: 'purge' })
  assert.equal(refused.status, 409, '不在回收站里的一律拒绝')
  assert.match(refused.body.error, /回收站/)
  // 拒绝之后资产必须还在 —— 这条断言才是「没删」的证明。
  assert.equal(await exists(storePathsOf(join(root, 'runtime'), { id: DOC_ID, pdfName: 'paper.pdf' }).dir), true)
})

test('POST /library purge deletes a trashed paper and reports what it removed', async t => {
  const root = tempRoot(t, 'dsh-paper-route-purge-ok-')
  const { paths } = await seedTrashed(root)
  const { post } = startHost(root)
  const done = await post('/library', { documentId: DOC_ID, action: 'purge' })
  assert.equal(done.status, 200)
  assert.equal(done.body.purged, true)
  assert.equal(done.body.files, 3, 'PDF + Markdown + item.json')
  assert.equal(await exists(paths.dir), false)
})

test('POST /library purge answers 400 for an unusable id and 404 for an unknown paper', async t => {
  const root = tempRoot(t, 'dsh-paper-route-purge-bad-')
  const { post } = startHost(root)
  // validId 只查字符集与长度；字符集不合法（含斜杠、空串）才回 400。
  assert.equal((await post('/library', { documentId: '', action: 'purge' })).status, 400)
  assert.equal((await post('/library', { documentId: '../escape', action: 'purge' })).status, 400)
  // 合法形状但库里没有这篇 → 404。这在语义上比 400 更准确：这篇论文确实不存在。
  assert.equal((await post('/library', { documentId: 'nope', action: 'purge' })).status, 404)
  assert.equal((await post('/library', { documentId: 'f'.repeat(64), action: 'purge' })).status, 404)
})

test('POST /library empty-trash purges exactly the trashed papers', async t => {
  const root = tempRoot(t, 'dsh-paper-route-empty-')
  const trashed = await seedTrashed(root)
  const keptId = 'b'.repeat(64)
  const kept = await seedInto(root, { documentId: keptId, pdfName: 'kept.pdf' })
  // kept 那篇**没进回收站** → 清空回收站不得动它。
  await writeFile(kept.paths.item, `${JSON.stringify({ schemaVersion: 1, tags: [], trashed: false })}\n`)
  const { post } = startHost(root)
  const report = await post('/library', { action: 'empty-trash' })
  assert.equal(report.status, 200)
  assert.equal(report.body.purged, 1)
  assert.deepEqual(report.body.failures, [])
  assert.equal(await exists(trashed.paths.dir), false, '回收站里的删掉')
  assert.equal(await exists(kept.paths.dir), true, '没进回收站的一篇不动')
})

test('POST /library 的 purge 与 empty-trash 走的是接了 taskStore 的那条路（D155）', async t => {
  const root = tempRoot(t, 'dsh-paper-route-residue-')
  const { paths, runtimeRoot } = await seedTrashed(root)
  // 路由层这一路必须把任务清单一起清 —— 这正是 index.js 里 taskStore 接线的覆盖点。
  const tasksFile = join(runtimeRoot, 'tasks.json')
  await writeFile(tasksFile, `${JSON.stringify({
    schemaVersion: 1,
    tasks: [{ id: 'task-a', kind: 'pdf-analysis', sessionId: 's', label: 'x', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', items: [{ key: DOC_ID, documentId: DOC_ID }] }],
  }, null, 2)}\n`)
  const cacheDir = pageImageCacheDirOf(runtimeRoot, DOC_ID)
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, '1@1200.webp'), 'cached')

  const { post } = startHost(root)
  const done = await post('/library', { documentId: DOC_ID, action: 'purge' })
  assert.equal(done.status, 200)
  assert.equal(await exists(cacheDir), false, '路由层也清页面图缓存')
  assert.equal(await exists(paths.dir), false)
  const tasks = JSON.parse(await readFile(tasksFile, 'utf8'))
  assert.deepEqual(tasks.tasks, [], '任务清单里这一篇的条目也清掉')

  // empty-trash 走的是另一处调用点，同样要接上 tasks。
  const second = await seedTrashed(root, { documentId: 'c'.repeat(64), pdfName: 'second.pdf' })
  await writeFile(join(second.paths.dir, 'x'), 'bytes')
  const secondTasks = join(runtimeRoot, 'tasks.json')
  await writeFile(secondTasks, `${JSON.stringify({
    schemaVersion: 1,
    tasks: [{ id: 'task-c', kind: 'pdf-analysis', sessionId: 's', label: 'y', createdAt: '2026-10-02T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z', items: [{ key: 'c'.repeat(64), documentId: 'c'.repeat(64) }] }],
  }, null, 2)}\n`)
  const cleared = await post('/library', { action: 'empty-trash' })
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.purged, 1)
  const afterEmpty = JSON.parse(await readFile(secondTasks, 'utf8'))
  assert.deepEqual(afterEmpty.tasks, [], 'empty-trash 那条路也清任务清单')
})

test('empty-trash on an empty recycle bin is a no-op success', async t => {
  const root = tempRoot(t, 'dsh-paper-route-empty-none-')
  const { post } = startHost(root)
  const report = await post('/library', { action: 'empty-trash' })
  assert.equal(report.status, 200)
  assert.equal(report.body.purged, 0)
  assert.deepEqual(report.body.failures, [])
})
