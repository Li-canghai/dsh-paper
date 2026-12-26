import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { createAnnotateTool } from '../lib/annotate-tool.js'
import { appendThread, answerThread, readDiscussion, readDiscussionForWrite, writeDiscussion } from '../lib/discussion.js'
import { enrichMetadata, effectiveMetadata, validateMetadata } from '../lib/paper-metadata.js'
import { analysisPathsOf, writeAnalysisContent, writePortableManifest } from '../lib/portable.js'
import { PaperRepository } from '../lib/storage.js'
import { publishedRuntimeDocument, tempRoot, withTimeout } from './helpers.mjs'

test('CR-10 20 路并发 writeAnalysisContent / writePortableManifest 写同一路径零 reject、JSON 合法、目录零 .tmp 残留', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr10-atomic-')
  const dir = join(root, 'lib')
  await mkdir(dir, { recursive: true })
  const hash = 'a'.repeat(64)
  const pdf = { hash, name: 'p.pdf' }
  const paths = analysisPathsOf(join(root, 'runtime'), pdf)
  await Promise.all(Array.from({ length: 20 }, (_, i) => withTimeout(
    writeAnalysisContent(paths, [{ type: 'text', text: 'body ' + i }]), 8000, 'concurrent content ' + i)))
  const writtenContent = JSON.parse(await readFile(paths.content, 'utf8'))
  assert.equal(Array.isArray(writtenContent), true)
  assert.match(writtenContent[0].text, /^body \d+$/)

  await Promise.all(Array.from({ length: 20 }, (_, i) => withTimeout(
    writePortableManifest(pdf, paths, { id: hash, title: 'Title ' + i }), 8000, 'concurrent manifest ' + i)))
  const manifest = JSON.parse(await readFile(paths.manifest, 'utf8'))
  assert.equal(manifest.documentId, hash)
  assert.ok((await readdir(paths.dir)).every(name => !name.endsWith('.tmp')), '目录无 .tmp 残留')
})

test('CR-10/CR-15 writeDiscussion：schemaVersion 2 拒绝覆盖且原字节不动；replace 失败删本次临时文件；并发写零残留', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr10-disc-')
  const file = join(root, 'a.discussion.json')
  const future = JSON.stringify({ schemaVersion: 2, threads: [{ id: 'keep', blockId: 'b', question: 'q' }] }) + '\n'
  await writeFile(file, future)
  await assert.rejects(withTimeout(writeDiscussion(file, { threads: [] }), 3000, 'schema2 write'), /schemaVersion/)
  assert.equal(await readFile(file, 'utf8'), future, '未来版本原字节不变')

  await writeFile(file, JSON.stringify({ schemaVersion: 1, threads: [] }))
  await assert.rejects(withTimeout(writeDiscussion(file, { threads: [] }, {
    replace: async () => { throw new Error('simulated replace failure') },
  }), 3000, 'replace fail'), /simulated replace failure/)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).schemaVersion, 1)
  assert.ok((await readdir(root)).every(name => !name.endsWith('.tmp')), '失败清理零 .tmp')

  await Promise.all(Array.from({ length: 20 }, (_, i) => withTimeout(
    writeDiscussion(file, { threads: [{ id: 't' + i, blockId: 'b', question: 'q' + i }] }), 8000, 'conc disc ' + i)))
  const final = await readDiscussion(file)
  assert.equal(final.schemaVersion, 1)
  assert.equal(Array.isArray(final.threads), true)
  assert.ok((await readdir(root)).every(name => !name.endsWith('.tmp')))
})

test('CR-15 {schemaVersion:1} 缺 threads 的边注文件经 Paper_annotate 真实写链路添加成功落盘', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr15-disc-')
  const file = join(root, 'bare.discussion.json')
  await writeFile(file, JSON.stringify({ schemaVersion: 1 }))
  const bare = await readDiscussionForWrite(file)
  assert.deepEqual(bare.threads, [])
  const tool = createAnnotateTool({
    findPaper: async () => ({ documentId: 'a'.repeat(64), document: { id: 'a'.repeat(64), pdfName: 'a.pdf' } }),
    pathOf: () => file,
    readPayload: p => readDiscussionForWrite(p),
    writePayload: (p, payload) => writeDiscussion(p, payload),
    appendThread,
    answerThread,
  })
  const res = await withTimeout(tool.execute({ paper: 'a.pdf', blockId: 'b1', text: '第一句边注' }), 5000, 'Paper_annotate')
  assert.notEqual(res?.isError, true, '工具不报错: ' + JSON.stringify(res))
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(saved.schemaVersion, 1)
  assert.equal(saved.threads.length, 1)
  assert.ok((await readdir(root)).every(name => !name.endsWith('.tmp')))
})

test('CR-15 enrichMetadata 对 501 位作者整字段跳过：dryRun 与实写均不截断冒充完整，year 正常写入，validateMetadata 原限制不变', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr15-meta-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const published = await publishedRuntimeDocument(root, repository, { pdfName: 'big.pdf', markdown: '# Big Collab\n\nText.\n' })
  const id = published.documentId
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, record => { record.bibliography = { doi: '10.1234/big' } }))
  const bigAuthors = Array.from({ length: 501 }, (_, i) => 'Author ' + (i + 1))
  assert.throws(() => validateMetadata({ authors: bigAuthors }), /500/)
  const resolver = {
    resolve: async () => ({
      fields: { authors: bigAuthors, year: '2025' },
      sources: [{ provider: 'crossref', identifier: '10.1234/big', url: '', checkedAt: '' }],
      identifier: { type: 'doi', id: '10.1234/big' },
    }),
  }
  const preview = await withTimeout(enrichMetadata(repository, id, resolver, { dryRun: true }), 8000, '501 dryRun')
  assert.equal(preview.status, 'ready')
  assert.equal(preview.fields.authors, undefined)
  assert.equal(preview.fields.year, '2025')
  assert.ok(preview.protected.includes('authors'))
  assert.ok(preview.warnings.some(w => w.includes('500') && w.includes('authors')))

  const applied = await withTimeout(enrichMetadata(repository, id, resolver, { dryRun: false }), 8000, '501 apply')
  assert.equal(applied.fields.year, '2025')
  assert.ok(applied.protected.includes('authors'))
  const current = (await repository.snapshot()).documents[id]
  const facts = await effectiveMetadata(current)
  assert.equal(facts.year, '2025')
  assert.ok(!Array.isArray(facts.authors) || facts.authors.length < 500, 'authors 未被写成前 500 位作者')
})
