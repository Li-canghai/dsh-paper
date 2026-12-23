/**
 * 资产被劈成两套主名时的对账与修复（D178）。
 *
 * 这组用例守护的是一条会**静默**出错的接线：`add()` 若跟着源文件名走，重复添加/重新扫描
 * 会把同一篇论文的资产落到另一套主名下 —— 记录指向的那套缺 `.content.json`，症状是
 * 「这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译」，而盘上其实什么都有。
 *
 * 三件事分开钉：
 *   1. 主名冻结 —— 源文件改名后重新入库，副本仍落在记录那个主名下；
 *   2. 修复判据 —— 恰好一个别的候选主名才动手，两个候选就只报告不猜；
 *   3. 正文安全 —— 去掉块标记后不是逐字相同，就一个字节都不动。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { hydrateDocument } from '../lib/portable.js'
import { PaperResolver } from '../lib/resolver.js'
import { donorStemOf, repairDocumentStem, repairSplitStems, withoutBlockMarkers, withoutOutlineRanges } from '../lib/stem-repair.js'
import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot } from './helpers.mjs'

const ID = 'a'.repeat(64)
const MARKED = '<!-- b:p1-h1 -->\n# Title\n\n<!-- b:p1-p1 -->\nBody text\n'
const PLAIN = '# Title\n\nBody text\n'

/** 造一篇 sidecar 论文：PDF 与 Markdown 都在 `library/<id>/` 下。 */
async function seed(t, { name = 'paper.pdf', markdown = '# Title\n\nBody text\n' } = {}) {
  const root = tempRoot(t, 'dsh-paper-stem-repair-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, async () => ({ content: [{ type: 'text', text: markdown }] }))
  const pdf = join(root, 'src', name)
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(pdf, '%PDF-1.7 stem repair bytes')
  const added = await resolver.add(pdf, 'session-1')
  await resolver.queue
  const snapshot = await repository.snapshot()
  const document = snapshot.documents[added.job.documentId]
  return { root, repository, resolver, pdf, id: document.id, document: hydrateDocument(document) }
}

test('重新入库时主名跟着记录走：源文件改名不会把副本落到另一套主名下（D178）', async t => {
  const root = tempRoot(t, 'dsh-paper-stem-freeze-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, async () => ({ content: [{ type: 'text', text: '# Title\n\nBody text\n' }] }))
  const first = join(root, 'src', 'original name.pdf')
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(first, '%PDF-1.7 stem freeze bytes')
  const added = await resolver.add(first, 'session-1')
  await resolver.queue
  const id = added.job.documentId
  const before = hydrateDocument((await repository.snapshot()).documents[id])
  assert.equal(before.markdownPath, join(root, 'runtime', 'library', id, 'original name.md'))
  // 同一份内容、换一个磁盘文件名重新入库：哈希不变，仍是同一篇。
  const renamed = join(root, 'src', 'renamed on disk.pdf')
  await writeFile(renamed, '%PDF-1.7 stem freeze bytes')
  const again = await resolver.add(renamed, 'session-1')
  const after = hydrateDocument((await repository.snapshot()).documents[id])
  assert.equal(again.document.id, id, '内容哈希相同仍是同一篇')
  assert.equal(after.pdfName, 'original name.pdf', '记录里的主名不被源文件名改写')
  assert.equal(after.markdownPath, before.markdownPath, '副本仍落在记录那个主名下')
  assert.deepEqual((await readdir(join(root, 'runtime', 'library', id))).sort(), ['original name.dsh-paper.json', 'original name.md', 'original name.outline.md', 'original name.pdf'])
})

test('add() 复用已有记录时用记录主名取块列表，不会把 contentPath 丢掉（D178）', async t => {
  const { root, repository, id } = await seed(t)
  const dir = join(root, 'runtime', 'library', id)
  // 另一套主名下的块列表：修复链与 add() 都该认出它属于同一篇。
  await writeFile(join(dir, 'old name.content.json'), JSON.stringify([{ type: 'text', text: 'Body text', page_idx: 0 }]))
  const before = hydrateDocument((await repository.snapshot()).documents[id])
  // 复用链要把源文件当成「用户目录里那份」重新入库：pdfPath 指向记录里那个 runtime 副本。
  const again = await makeResolver(repository, async () => ({ content: [{ type: 'text', text: '# Title\n\nBody text\n' }] }))
    .add(before.pdfPath, 'session-1')
  const after = hydrateDocument((await repository.snapshot()).documents[id])
  assert.equal(again.document.id, id)
  assert.equal(after.pdfName, 'paper.pdf')
  // 关键：记录这份没有 contentPath，复用链必须自己去另一套主名下把块列表找回来。
  assert.equal(after.artifact.contentPath, 'paper.content.json')
})

test('donorStemOf 只在恰好一个别的候选主名时给答案（D178）', () => {
  const names = ['paper.pdf', 'paper.md', 'old name.content.json', 'old name.translation.json']
  assert.equal(donorStemOf(names, 'paper'), 'old name')
  assert.equal(donorStemOf(names, 'old name'), 'paper')
  assert.equal(donorStemOf([...names, 'third.reader.json'], 'paper'), '', '两个候选不猜')
  assert.equal(donorStemOf(['paper.pdf', 'paper.md'], 'paper'), '', '没有候选')
  assert.equal(donorStemOf([], 'paper'), '', '空目录')
  assert.equal(donorStemOf(['paper.outline.md', 'other.outline.md'], 'paper'), 'other', '长后缀优先，主名不被截成 paper.outline')
})

test('repairDocumentStem 把另一套的块列表/译文/划线搬过来并交出 contentPath（D178）', async t => {
  const { root, id } = await seed(t)
  const dir = join(root, 'runtime', 'library', id)
  await writeFile(join(dir, 'old name.content.json'), '[{"type":"text"}]')
  await writeFile(join(dir, 'old name.translation.json'), '{"schemaVersion":1,"blocks":[]}')
  await writeFile(join(dir, 'old name.reader.json'), '{"marks":[]}')
  await writeFile(join(dir, 'old name.item.json'), '{"starred":true}')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const record = (await repository.snapshot()).documents[id]
  const result = await repairDocumentStem({ runtimeRoot, document: record })
  assert.equal(result.changed, true)
  assert.deepEqual(result.files.sort(), ['.content.json', '.item.json', '.reader.json', '.translation.json'])
  assert.equal(result.contentPath, 'paper.content.json')
  assert.deepEqual(result.swapped, [])
  assert.equal(await readFile(join(dir, 'paper.content.json'), 'utf8'), '[{"type":"text"}]')
  assert.equal(await readFile(join(dir, 'old name.content.json'), 'utf8'), '[{"type":"text"}]', '另一套原样留着，不删不移')
})

test('repairDocumentStem 只在去掉块标记后逐字相同时才换正文（D178）', async t => {
  const { root, id } = await seed(t, { markdown: PLAIN })
  const dir = join(root, 'runtime', 'library', id)
  await writeFile(join(dir, 'old name.md'), MARKED)
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const record = (await repository.snapshot()).documents[id]
  const swapped = await repairDocumentStem({ runtimeRoot, document: record })
  assert.deepEqual(swapped.swapped, ['.md'])
  assert.equal(await readFile(join(dir, 'paper.md'), 'utf8'), MARKED)

  const other = await seed(t, { markdown: PLAIN })
  const otherDir = join(other.root, 'runtime', 'library', other.id)
  await writeFile(join(otherDir, 'old name.md'), '<!-- b:p1-h1 -->\n# Completely different\n')
  const otherRepository = new PaperRepository(join(other.root, 'runtime'))
  const otherRecord = (await otherRepository.snapshot()).documents[other.id]
  const untouched = await repairDocumentStem({ runtimeRoot: join(other.root, 'runtime'), document: otherRecord })
  assert.deepEqual(untouched.swapped, [], '内容不同就不动正文')
  assert.equal(await readFile(join(otherDir, 'paper.md'), 'utf8'), PLAIN)
})

test('repairDocumentStem 顺带把目录换成带区间的那份（去区间后逐字相同）（D178）', async t => {
  const { root, id } = await seed(t)
  const dir = join(root, 'runtime', 'library', id)
  const plain = await readFile(join(dir, 'paper.outline.md'), 'utf8')
  await writeFile(join(dir, 'old name.outline.md'), plain.replace(/^(.*)$/m, '$1 [b:p1-h1 .. b:p1-p1]'))
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const record = (await repository.snapshot()).documents[id]
  const result = await repairDocumentStem({ runtimeRoot, document: record })
  assert.deepEqual(result.swapped, ['.outline.md'])
  assert.ok((await readFile(join(dir, 'paper.outline.md'), 'utf8')).includes('[b:p1-h1'))
})

test('repairSplitStems 一次写盘落所有记录，并补上缺失的 artifact.contentPath（D178）', async t => {
  const { root, repository, id } = await seed(t)
  const dir = join(root, 'runtime', 'library', id)
  await writeFile(join(dir, 'old name.content.json'), '[{"type":"text"}]')
  const before = hydrateDocument((await repository.snapshot()).documents[id])
  assert.equal(before.artifact.contentPath, undefined)
  const result = await repository.repairSplitStems()
  assert.equal(result.repaired.length, 1)
  assert.deepEqual(result.failures, [])
  const after = hydrateDocument((await repository.snapshot()).documents[id])
  assert.equal(after.artifact.contentPath, 'paper.content.json')
  // 冷记录（archive/<前两位>/<id>.json）也要跟着更新，否则下次冷启动又读回没有块列表的版本。
  const cold = JSON.parse(await readFile(repository.archivePath(id), 'utf8'))
  assert.equal(cold.artifact.contentPath, 'paper.content.json')
  const again = await repository.repairSplitStems()
  assert.equal(again.repaired.length, 0, '幂等：第二遍没有可改的')
})

test('repairSplitStems 在没有劈主名时什么都不做（D178）', async t => {
  const { repository } = await seed(t)
  const result = await repository.repairSplitStems()
  assert.deepEqual(result, { repaired: [], failures: [] })
})

test('withoutBlockMarkers / withoutOutlineRanges 只剔标记与区间（D178）', () => {
  assert.equal(withoutBlockMarkers(MARKED), PLAIN)
  assert.equal(withoutBlockMarkers('no markers here\n'), 'no markers here\n')
  assert.equal(withoutOutlineRanges('- A [b:p1-h1 .. b:p1-p1]\n'), '- A\n')
  assert.equal(withoutOutlineRanges('- A\n'), '- A\n')
})
