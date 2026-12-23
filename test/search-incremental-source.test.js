/**
 * 增量同步对源文件缺失的容忍，以及「只有变了才重建」。
 *
 * 为什么关心缺失：论文重新解析、文件夹被移动、外部工具正在改写的那一瞬间，Markdown
 * 会短暂读不到。若同步把 ENOENT 抛出去，那一刻整个检索面都不可用 —— 一篇缺文件
 * 不该打死全库。
 *
 * 这里不声称「没变的篇一次文件读取都不发生」：那需要给生产代码插桩才能证明，
 * 而插桩测的是实现细节。读放大是否降到可接受，由 10k 基准按真实耗时给证据。
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { join } from 'node:path'

import { readDoc, readManifest, readPostings, rebuildIndex, syncIndex } from '../lib/search-index.js'
import { tempRoot } from './helpers.mjs'

const marked = (title, body) => '# ' + title + '\n\n<!-- b:p1-p1 -->\n' + body + '\n'

/** 三篇真实落在磁盘上的 Markdown；返回可直接喂给索引的 document 列表。 */
async function corpus(root) {
  const dir = join(root, 'assets')
  await mkdir(dir, { recursive: true })
  const rows = [
    { documentId: 'a'.repeat(64), name: 'alpha', body: 'LoCoMo 上做评测，temporal reasoning 的召回。' },
    { documentId: 'b'.repeat(64), name: 'beta', body: 'entropy 与 mutual information 的关系。' },
    { documentId: 'c'.repeat(64), name: 'gamma', body: 'retrieval augmented generation 的代价。' },
  ]
  const documents = []
  for (const row of rows) {
    const markdownPath = join(dir, row.name + '.md')
    await writeFile(markdownPath, marked(row.name, row.body))
    documents.push({ documentId: row.documentId, markdownPath })
  }
  return { dir, documents }
}

test('源文件缺失不打死整次同步：倒排与块长度表原样留着，代次不推进', async t => {
  const root = tempRoot(t, 'dsh-paper-incremental-source-')
  const { documents } = await corpus(root)
  const first = await rebuildIndex({ root, documents })
  const betaDocNo = first.docs[documents[1].documentId].docNo

  await rm(documents[1].markdownPath, { force: true })

  const synced = await syncIndex({ root, documents })
  assert.equal(synced.generation, first.generation, '没有可用的变化就不该推进代次')
  assert.deepEqual(synced.docs, first.docs, 'docNo / 哈希 / 块数都不该动')
  assert.notEqual(await readDoc(root, betaDocNo), null, '这一篇的块长度表要留着，否则查询会以为它坏了')
  assert.ok(await readPostings({ root, terms: ['entropy'] }), '这一篇的倒排也要留着，检索不能当场变空')
  assert.deepEqual(await readManifest(root), first, '盘上的 manifest 也不该被改写')
})

test('真的变了才重建：替换正文后照样能同步，且只影响那一篇', async t => {
  const root = tempRoot(t, 'dsh-paper-incremental-change-')
  const { documents } = await corpus(root)
  const first = await rebuildIndex({ root, documents })

  await writeFile(documents[2].markdownPath, marked('gamma', '换成完全不同的一段 entropy 讨论。'))
  const synced = await syncIndex({ root, documents })

  assert.equal(synced.docs[documents[0].documentId].docNo, first.docs[documents[0].documentId].docNo, '没变的篇 docNo 不动')
  assert.notEqual(synced.docs[documents[2].documentId].contentHash, first.docs[documents[2].documentId].contentHash, '变了的篇要写回新哈希')
  // 代次是 randomUUID（见 search-index.js 的 stampVersions），只能比「换没换」，不能比大小。
  // 查询侧正是按「盘上的代次 === 这次携带的代次」判断分页缓存还能不能复用。
  assert.notEqual(synced.generation, first.generation, '有变化就必须换一个代次，旧的分页缓存才会失效')
})

test('重建时源文件缺失只跳过那一篇，其余照常建索引', async t => {
  const root = tempRoot(t, 'dsh-paper-rebuild-source-')
  const { documents } = await corpus(root)
  await rm(documents[0].markdownPath, { force: true })

  const manifest = await rebuildIndex({ root, documents })
  assert.equal(Object.keys(manifest.docs).length, 2, '缺文件的那篇不入索引，另外两篇照常')
  assert.ok(manifest.docs[documents[1].documentId] !== undefined)
  assert.ok(manifest.docs[documents[2].documentId] !== undefined)
})
