import { indexSql, indexMetaText, setIndexMetaText, setIndexDocText, removeIndexDoc } from './index-fixture.mjs'
/**
 * 索引的存取层（`lib/search-index.js`）。
 *
 * 这一组只钉**结构**：分片能写能读、`syncIndex` 只动变了的篇、坏文件不会抛。
 * 「索引与扫描给同一个答案」由 `search-equivalence.test.js` 钉，两件事分开测才能一眼看出
 * 坏在哪一层。
 */
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildDocument, hashMarkdown, INDEX_SCHEMA_VERSION, readDoc, readManifest, readPostings, readShard,
  rebuildIndex, shardKeyOf, syncIndex, writeManifest,
} from '../lib/search-index.js'
import { SCORING_VERSION, TOKENIZER_VERSION } from '../lib/search-terms.js'
import { indexManifestPath, searchIndexRoot } from '../lib/store-paths.js'
import { tempRoot } from './helpers.mjs'

const MARKED_A = [
  '<!-- b:p1-h1 -->',
  '# 记忆衰减',
  '',
  '<!-- b:p2-p1 -->',
  '遗忘是渐进的，temporal decay 也是。',
  '',
  '<!-- b:p2-p2 -->',
  'LoCoMo 上做评测。',
].join('\n')

const MARKED_B = [
  '<!-- b:p1-h1 -->',
  '# 长程对话',
  '',
  '<!-- b:p2-p1 -->',
  '在 LoCoMo 上，遗忘是渐进的。',
].join('\n')

const docs = () => [
  { documentId: 'a'.repeat(64), markdown: MARKED_A },
  { documentId: 'b'.repeat(64), markdown: MARKED_B },
]

test('shardKeyOf：首字符分片，非字母数字归 _', () => {
  assert.equal(shardKeyOf('tempor'), 't')
  assert.equal(shardKeyOf('2025'), '2')
  assert.equal(shardKeyOf('记忆'), '_')
  assert.equal(shardKeyOf(''), '_')
})

test('buildDocument：块数、词数、词频都按 tokenizeBlock 的口径算', () => {
  const built = buildDocument(MARKED_A)
  assert.equal(built.blockCount, 3)
  assert.equal(built.lens.length, 3)
  // 第一块是标题「记忆衰减」：中文不进 [a-z0-9]+，所以 0 个词。
  assert.equal(built.lens[0], 0)
  assert.ok(built.tokens > 0)
  // temporal 保留派生词尾；decay 与复数 decays 归一到 decai。
  const temporal = built.postings.get('temporal')
  assert.ok(Array.isArray(temporal), 'temporal 必须按保守词形进入倒排')
  assert.deepEqual(temporal, [1, 1], '[blockIdx, tf]')
  assert.ok(built.postings.has('decai'))
})

test('rebuildIndex：manifest 分配 docNo，倒排能按词读回来', async t => {
  const root = tempRoot(t, 'dsh-paper-index-build-')
  const manifest = await rebuildIndex({ root, documents: docs() })

  assert.equal(manifest.schemaVersion, INDEX_SCHEMA_VERSION)
  assert.equal(Object.keys(manifest.docs).length, 2)
  assert.equal(manifest.totalBlocks, 5)
  const aDocNo = manifest.docs['a'.repeat(64)].docNo
  const bDocNo = manifest.docs['b'.repeat(64)].docNo
  assert.notEqual(aDocNo, bDocNo)
  // 读回 manifest 要一模一样（版本三元组由 writeManifest 补上）。
  const reread = await readManifest(root)
  assert.deepEqual(reread.docs, manifest.docs)

  const postings = await readPostings({ root, terms: ['temporal', 'locomo', 'nonexistent'] })
  assert.ok(postings.has('temporal'))
  assert.ok(postings.has('locomo'))
  assert.equal(postings.has('nonexistent'), false, '没有的词不回空数组')
  // temporal 只在 a 的第 2 块出现一次。
  assert.deepEqual(postings.get('temporal'), [aDocNo, 1, 1])
  // locomo 两篇各一次。
  const locomo = postings.get('locomo')
  assert.equal(locomo.length, 6)
  assert.deepEqual([...new Set([locomo[0], locomo[3]])].sort(), [aDocNo, bDocNo].sort())

  // 块长度表：b 只有 2 块。
  const bMeta = await readDoc(root, bDocNo)
  assert.equal(bMeta.lens.length, 2)
  assert.equal(bMeta.documentId, 'b'.repeat(64))
})

test('syncIndex：内容没变就一个字节都不写', async t => {
  const root = tempRoot(t, 'dsh-paper-index-noop-')
  const first = await rebuildIndex({ root, documents: docs() })
  const before = indexMetaText(root)
  const second = await syncIndex({ root, documents: docs() })
  const after = indexMetaText(root)
  assert.equal(after, before, '没变化时不该重写 manifest')
  assert.deepEqual(second.docs, first.docs)
})

test('syncIndex：只重建变了的篇，别的篇 docNo 不动', async t => {
  const root = tempRoot(t, 'dsh-paper-index-incremental-')
  const first = await rebuildIndex({ root, documents: docs() })
  const aDocNo = first.docs['a'.repeat(64)].docNo
  const bDocNo = first.docs['b'.repeat(64)].docNo

  const changedA = MARKED_A.replace('LoCoMo 上做评测。', '新增了一块 entropy 的说法。')
  const next = await syncIndex({
    root,
    documents: [
      { documentId: 'a'.repeat(64), markdown: changedA },
      { documentId: 'b'.repeat(64), markdown: MARKED_B },
    ],
  })
  assert.equal(next.docs['a'.repeat(64)].docNo, aDocNo, '同一篇重建后 docNo 保持不变')
  assert.equal(next.docs['b'.repeat(64)].docNo, bDocNo)

  const postings = await readPostings({ root, terms: ['locomo', 'entropi'] })
  // b 里还有 LoCoMo，所以这个词条仍在；要钉的是 **a 的旧条目已经被摘掉**。
  const locomoDocs = []
  const locomo = postings.get('locomo') ?? []
  for (let index = 0; index < locomo.length; index += 3) locomoDocs.push(locomo[index])
  assert.deepEqual(locomoDocs, [bDocNo], 'a 的 LoCoMo 条目必须被摘掉，只留 b 的')
  assert.ok(postings.has('entropi'), '新的词条必须写进去')
  assert.deepEqual(postings.get('entropi'), [aDocNo, 2, 1])
})

test('syncIndex：消失的篇连同倒排一起清掉', async t => {
  const root = tempRoot(t, 'dsh-paper-index-drop-')
  const first = await rebuildIndex({ root, documents: docs() })
  const bDocNo = first.docs['b'.repeat(64)].docNo
  const next = await syncIndex({ root, documents: [{ documentId: 'a'.repeat(64), markdown: MARKED_A }] })
  assert.equal(next.docs['b'.repeat(64)], undefined)
  assert.equal(await readDoc(root, bDocNo), null, '块长度表要删掉')
  const postings = await readPostings({ root, terms: ['locomo'] })
  // locomo 只剩 a 的那一条。
  assert.deepEqual([...new Set(postings.get('locomo').filter((_, i) => i % 3 === 0))], [next.docs['a'.repeat(64)].docNo])
})

test('坏文件一律降级：manifest / 分片 / 块长度表读不懂都返回 null', async t => {
  const root = tempRoot(t, 'dsh-paper-index-corrupt-')
  await rebuildIndex({ root, documents: docs() })
  setIndexMetaText(root, '{"schemaVersion": 99}\n')
  assert.equal(await readManifest(root), null, '版本不符当没建过')

  // 分片坏了（不是「不见了」）：写半份 JSON 进去。
  indexSql(root, 'DROP TABLE postings')
  assert.equal(await readShard(root, 'l'), null, '分片读不懂返回 null')

  // 半份 JSON 也不能抛。
  setIndexMetaText(root, '{"schemaVersion": 1, "docs":')
  assert.equal(await readManifest(root), null)
})

test('hashMarkdown：内容变一个字节哈希就变', () => {
  const a = hashMarkdown('abc')
  assert.equal(hashMarkdown('abc'), a)
  assert.notEqual(hashMarkdown('abd'), a)
})

test('writeManifest 会强制补上版本三元组', async t => {
  const root = tempRoot(t, 'dsh-paper-index-version-')
  await writeManifest(root, { docs: {}, nextDocNo: 1 })
  const parsed = JSON.parse(indexMetaText(root))
  assert.equal(parsed.schemaVersion, INDEX_SCHEMA_VERSION)
  assert.equal(typeof parsed.tokenizerVersion, 'number')
  assert.equal(typeof parsed.scoringVersion, 'number')
})
test('缺 kinds 的旧 docs 记录必须当读不懂（否则表格按正文权重算，且一处都不报错）', async t => {
  const root = tempRoot(t, 'dsh-paper-index-legacy-meta-')
  const manifest = await rebuildIndex({ root, documents: docs() })
  const docNo = manifest.docs['a'.repeat(64)].docNo
  const path = join(searchIndexRoot(root), 'docs', docNo + '.json')
  const meta = await readDoc(root, docNo)
  delete meta.kinds
  setIndexDocText(root, docNo, JSON.stringify(meta))

  assert.equal(await readDoc(root, docNo), null, '没有 kinds 的记录必须读不懂')
})

test('scoringVersion 只作审计：换了评分不重建、分片照读', async t => {
  const root = tempRoot(t, 'dsh-paper-index-scoring-')
  const manifest = await rebuildIndex({ root, documents: docs() })
  const stored = JSON.parse(indexMetaText(root))
  // 模拟「这份索引是用另一个评分版本建的」：只改审计字段，分片与 docs 记录一个字节不动。
  stored.scoringVersion = SCORING_VERSION + 99
  setIndexMetaText(root, JSON.stringify(stored) + '\n')

  const accepted = await readManifest(root)
  assert.notEqual(accepted, null, '评分版本对不上不该作废索引（索引里没有分数）')
  assert.equal(accepted.scoringVersion, SCORING_VERSION + 99, '审计字段原样读回')

  // 无变化同步：不该重写 manifest —— 重写就等于重建，而这次调参只换了折算。
  const before = indexMetaText(root)
  const synced = await syncIndex({ root, documents: docs() })
  assert.equal(indexMetaText(root), before, '评分版本不同不算「内容变了」')
  assert.deepEqual(synced.docs, manifest.docs)
  assert.ok((await readPostings({ root, terms: ['temporal'] })).has('temporal'), '分片照旧能读')
})

test('tokenizerVersion 对不上仍然重建：切词变了倒排就失效', async t => {
  const root = tempRoot(t, 'dsh-paper-index-tokenizer-')
  await rebuildIndex({ root, documents: docs() })
  const stored = JSON.parse(indexMetaText(root))
  stored.tokenizerVersion = TOKENIZER_VERSION + 99
  setIndexMetaText(root, JSON.stringify(stored) + '\n')

  assert.equal(await readManifest(root), null, '词法版本对不上必须当没建过')
  const rebuilt = await syncIndex({ root, documents: docs() })
  assert.equal(rebuilt.tokenizerVersion, TOKENIZER_VERSION, '重建后写回当前词法版本')
  assert.equal(rebuilt.totalBlocks, 5, '重建后内容完整')
})

