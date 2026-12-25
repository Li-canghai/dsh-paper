import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { defaultItem, itemPathOf, readItem, writeItem } from '../lib/library.js'
import { mergeOrphanItemRecords, settleOrphanItems } from '../lib/item-settle.js'
import { renameDocument } from '../lib/rename-document.js'
import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, withTimeout } from './helpers.mjs'

const ID = 'c'.repeat(64)
const PDF_NAME = 'LivePaper.pdf'

async function seed(runtime, liveBody, orphanBodies = {}) {
  const dir = join(runtime, 'library', ID)
  await mkdir(dir, { recursive: true })
  const repository = new PaperRepository(runtime)
  await repository.update(state => {
    state.documents[ID] = { id: ID, pdfName: PDF_NAME, pdfPath: join(dir, PDF_NAME), artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' }, hidden: false }
  })
  const liveName = 'LivePaper.item.json'
  if (liveBody !== undefined) await writeFile(join(dir, liveName), typeof liveBody === 'string' ? liveBody : JSON.stringify({ schemaVersion: 1, ...liveBody }, null, 2) + '\n')
  for (const [name, body] of Object.entries(orphanBodies)) {
    await writeFile(join(dir, name), JSON.stringify({ schemaVersion: 1, ...body }, null, 2) + '\n')
  }
  return { dir, repository, livePath: join(dir, liveName) }
}

test('mergeOrphanItemRecords 决策表：lastOpened 同刻取字典序最大、progress 同刻 live 优先、trashed=false 清 trashedAt', { timeout: 20000 }, async () => {
  const merged = mergeOrphanItemRecords(
    { starred: false, status: 'unread', lastOpened: '2024-01-01T00:00:00Z', progress: { ratio: 0.2, block: 'live', at: '2024-01-02T00:00:00Z' } },
    [
      { name: 'a.item.json', item: { lastOpened: '2024-01-01T08:00:00+08:00', progress: { ratio: 0.9, block: 'orphan', at: '2024-01-02T08:00:00+08:00' } } },
      { name: 'z.item.json', item: { trashed: false, trashedAt: '2020-01-01T00:00:00Z' } },
    ]
  )
  assert.equal(merged.item.lastOpened, '2024-01-01T08:00:00+08:00')
  assert.equal(merged.item.progress.block, 'live')
  assert.equal(merged.item.trashedAt, null)
})

test('CR-01 #3 混时区 trashedAt 按 Date.parse 数值取最早并保留原字符串', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-settle-tz-')
  const { repository, livePath } = await seed(join(root, 'runtime'), { trashed: true, trashedAt: '2023-12-31T23:00:00Z' }, {
    'OldA.item.json': { trashed: true, trashedAt: '2024-01-01T00:30:00+02:00' },
  })
  await withTimeout(settleOrphanItems(repository, { warn() {} }), 8000, 'settle')
  const live = await readItem(livePath)
  assert.equal(live.trashed, true)
  assert.equal(live.trashedAt, '2024-01-01T00:30:00+02:00')
})

test('CR-01 #2 overflow 防复活：>20 标签写前 20、源孤儿改 .item.overflow-<uuid>.bak，删标签后两次重启不复活', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-settle-overflow-')
  const tags18 = Array.from({ length: 18 }, (_, i) => 'L' + i)
  const orphanTags = ['L18', 'L19', 'L20-EXTRA']
  const orphanRaw = JSON.stringify({ schemaVersion: 1, ...defaultItem(), tags: orphanTags })
  const { dir, repository, livePath } = await seed(join(root, 'runtime'), { ...defaultItem(), tags: tags18 }, {
    'OldOverflow.item.json': { tags: orphanTags },
  })
  // 确保孤儿原始字节精确等于 orphanRaw（seed 展开顺序一致）
  await writeFile(join(dir, 'OldOverflow.item.json'), orphanRaw)
  const warns = []
  const logger = { warn: m => warns.push(String(m)) }
  const r1 = await withTimeout(settleOrphanItems(repository, logger), 8000, 'settle overflow 1')
  assert.deepEqual(r1.failures, [])
  assert.equal(r1.settled.length, 1)
  const itemFiles = (await readdir(dir)).filter(n => n.endsWith('.item.json'))
  assert.deepEqual(itemFiles, ['LivePaper.item.json'])
  const baks = (await readdir(dir)).filter(n => n.includes('.item.overflow-') && n.endsWith('.bak'))
  assert.equal(baks.length, 1)
  assert.ok((await readFile(join(dir, baks[0]), 'utf8')).includes('L20-EXTRA'), '备份保留第 21 个标签原字节')
  assert.equal(warns.length, 1, '首次 overflow 结算只 warn 一次')

  // 用户删掉来自孤儿的一个标签并落盘
  const cur = await readItem(livePath)
  await writeItem(livePath, { ...cur, tags: cur.tags.filter(t => t !== 'L19') })
  const afterDelete = { bytes: await readFile(livePath, 'utf8'), mtimeMs: (await stat(livePath)).mtimeMs }
  for (let boot = 1; boot <= 2; boot++) {
    await withTimeout(settleOrphanItems(repository, logger), 8000, 'reboot ' + boot)
  }
  assert.equal((await readItem(livePath)).tags.includes('L19'), false, '已删孤儿标签绝不复活')
  assert.deepEqual({ bytes: await readFile(livePath, 'utf8'), mtimeMs: (await stat(livePath)).mtimeMs }, afterDelete, '无孤儿时零写入 mtime 不变')
  assert.equal(warns.length, 1, '后续启动零新 overflow warn')

  await writeItem(livePath, { ...(await readItem(livePath)), tags: Array.from({ length: 19 }, (_, i) => 'M' + i) })
  await withTimeout(settleOrphanItems(repository, logger), 8000, 'reboot with 19 tags')
  assert.equal((await readItem(livePath)).tags.length, 19, '手工减到 19 不自动补回')
})

test('CR-01 #4 overflow 备份改名首次 EPERM：记入 failures、剩余源孤儿保留原名、恢复后重试幂等', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-settle-renfail-')
  const tags18 = Array.from({ length: 18 }, (_, i) => 'A' + i)
  const { dir, repository } = await seed(join(root, 'runtime'), { ...defaultItem(), tags: tags18 }, {
    'Orph1.item.json': { tags: ['A18', 'A19'] },
    'Orph2.item.json': { tags: ['A20'] },
  })
  let failOnce = true
  const flakyRename = async (from, to) => {
    if (failOnce) { failOnce = false; throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' }) }
    const { rename } = await import('node:fs/promises')
    return rename(from, to)
  }
  const warns = []
  const r1 = await withTimeout(settleOrphanItems(repository, { warn: m => warns.push(String(m)) }, { renameFile: flakyRename }), 8000, 'settle fail')
  assert.equal(r1.failures.length, 1, '改名失败必须记入 failures')
  const namesAfterFail = (await readdir(dir)).filter(n => n.endsWith('.item.json'))
  assert.equal(namesAfterFail.includes('Orph1.item.json') || namesAfterFail.includes('Orph2.item.json'), true, '至少剩余源孤儿原名保留在盘')
  assert.equal(warns.some(m => m.includes('未结算防复活')), true, '告警明确未声称防复活')
  const r2 = await withTimeout(settleOrphanItems(repository, { warn() {} }, { renameFile: flakyRename }), 8000, 'settle retry')
  assert.deepEqual(r2.failures, [])
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.item.json')), ['LivePaper.item.json'])
})

test('CR-01 #5 孤儿为未来 schemaVersion:99 时 assertItemReplaceable 拒绝：现役孤儿字节均不变；无 tags 普通 v1 正常合并', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-settle-future-')
  const { dir, repository, livePath } = await seed(join(root, 'runtime'), { tags: ['L'] }, {
    'Fut.item.json': { schemaVersion: 99, tags: ['F'] },
  })
  const futureRaw = JSON.stringify({ schemaVersion: 99, tags: ['F'] })
  await writeFile(join(dir, 'Fut.item.json'), futureRaw)
  const liveBefore = await readFile(livePath, 'utf8')
  const warns = []
  const res = await withTimeout(settleOrphanItems(repository, { warn: m => warns.push(String(m)) }), 8000, 'settle future')
  assert.equal(await readFile(livePath, 'utf8'), liveBefore)
  assert.equal(await readFile(join(dir, 'Fut.item.json'), 'utf8'), futureRaw)
  assert.equal(warns.length > 0, true)

  await writeFile(join(dir, 'Fut.item.json'), JSON.stringify({ schemaVersion: 1, starred: false }))
  await withTimeout(settleOrphanItems(repository, { warn() {} }), 8000, 'settle plain v1')
  assert.equal((await readItem(livePath)).tags[0], 'L')
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.item.json')), ['LivePaper.item.json'])
})

test('CR-01 #6 settleOrphanItems 与 renameDocument 并发交错：结果只落新主名 .item.json 且不丢标签', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-settle-rename-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, async () => ({ content: [{ type: 'text', text: '# Title\n\nBody\n' }] }))
  const pdf = join(root, 'src', 'BeforeRename.pdf')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(pdf, '%PDF-1.7 orphan settle rename bytes')
  const added = await resolver.add(pdf, 'session-1')
  await resolver.queue
  const id = added.job.documentId
  const doc = (await repository.snapshot()).documents[id]
  const livePath = itemPathOf(repository.root, doc)
  await writeItem(livePath, { ...defaultItem(), tags: ['LiveTag'] })
  const orphanPath = join(dirnamePath(livePath), 'OrphanPrevious.item.json')
  await writeFile(orphanPath, JSON.stringify({ ...defaultItem(), tags: ['OldTag'] }))
  await withTimeout(Promise.all([
    renameDocument({ repository, documentId: id, stem: 'AfterRename' }),
    settleOrphanItems(repository, { warn() {} }),
    settleOrphanItems(repository, { warn() {} }),
  ]), 15000, 'rename + settle interleave')
  const docAfter = (await repository.snapshot()).documents[id] ?? await repository.archivedDocument(id)
  const finalPath = itemPathOf(repository.root, docAfter)
  assert.equal(finalPath.endsWith('AfterRename.item.json'), true, '现役 item 路径为新主名：' + finalPath)
  const dir = dirnamePath(finalPath)
  const itemFiles = (await readdir(dir)).filter(n => n.endsWith('.item.json'))
  assert.deepEqual(itemFiles, ['AfterRename.item.json'])
  const tags = (await readItem(finalPath)).tags
  assert.equal(tags.includes('LiveTag') && tags.includes('OldTag'), true, '两个来源的标签均保留：' + JSON.stringify(tags))
  await resolver.stop()
})

function dirnamePath(p) { return p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))) }

test('B2 回归：mergeOrphanItemRecords 只用 normalizeItem 后的标签，非字符串丢弃且仅多输入总和 >20 才 overflow', { timeout: 20000 }, () => {
  const rLive = mergeOrphanItemRecords({ tags: Array.from({ length: 21 }, (_, i) => 'L' + i) }, [])
  assert.equal(rLive.item.tags.length, 20)
  assert.equal(rLive.union.length, 20)
  assert.equal(rLive.tagOverflow, false)

  const rOrphan = mergeOrphanItemRecords({ tags: [] }, [{ tags: Array.from({ length: 21 }, (_, i) => 'O' + i) }])
  assert.equal(rOrphan.item.tags.length, 20)
  assert.equal(rOrphan.union.length, 20)
  assert.equal(rOrphan.tagOverflow, false)

  const rMix = mergeOrphanItemRecords({ tags: [123, null, { a: 1 }, ['x'], true, {}, '', '  keep  ', 'Keep'] }, [{ tags: [42, null, 'Other'] }])
  assert.deepEqual(rMix.union, ['keep', 'Other'], '非字符串一律丢弃，不 String 强转，大小写去重保留首次写法')
  assert.deepEqual(rMix.item.tags, ['keep', 'Other'])

  const l15 = Array.from({ length: 15 }, (_, i) => 'A' + i)
  const o10 = Array.from({ length: 10 }, (_, i) => 'B' + i)
  const p10 = Array.from({ length: 10 }, (_, i) => 'C' + i)
  const rMulti = mergeOrphanItemRecords({ tags: l15 }, [{ tags: o10 }, { tags: p10 }])
  assert.equal(rMulti.union.length, 35)
  assert.equal(rMulti.tagOverflow, true)
  assert.equal(rMulti.item.tags.length, 20)
  assert.deepEqual(rMulti.item.tags, rMulti.union.slice(0, 20))
  assert.deepEqual(rMulti.item.tags.slice(0, 15), l15, '现役标签全在前不被挤掉')
})
