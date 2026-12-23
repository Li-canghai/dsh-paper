import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { queryIndex, rebuildIndex } from '../lib/search-index.js'
import { scanMatches, pageOf } from '../lib/search-scan.js'
import { parseQuery, searchableText, stemOf, substringCount } from '../lib/search-terms.js'
import { tempRoot } from './helpers.mjs'
import { RELEVANCE_CORPUS, RELEVANCE_QUERIES } from './fixtures/search-relevance.mjs'

test('不同领域的通用查询：召回目标并拒绝干扰段落；索引与扫描一致', async t => {
  const root = tempRoot(t)
  const documents = []
  for (const [index, paper] of RELEVANCE_CORPUS.entries()) {
    const markdownPath = join(root, paper.id + '.md')
    await writeFile(markdownPath, '<!-- b:p1-p1 -->\n' + paper.text)
    documents.push({ documentId: String(index).padStart(64, '0'), pdfName: paper.id, markdownPath })
  }
  const records = documents.map(document => ({ ...document, id: document.documentId }))
  const manifest = await rebuildIndex({ root, documents })
  for (const { query, expected } of RELEVANCE_QUERIES) {
    const scanned = await scanMatches({ records, query })
    assert.deepEqual(scanned.rows.map(row => row.paper).sort(), [...expected].sort(), query)
    const indexed = await queryIndex({ root, manifest, documents, query, offset: 0, limit: 50, snippetChars: 90 })
    if (indexed !== null) assert.deepEqual(indexed.hits,
      pageOf({ rows: scanned.rows, offset: 0, limit: 50, snippetChars: 90 }), query + ': engines disagree')
  }
})

test('归一化不改变块边界或技术标识，词组不会命中较长单词内部', () => {
  assert.equal(searchableText('co&#xAD;operation ﬁlter ＢＭ２５'), 'cooperation filter BM25')
  assert.equal(searchableText('inclu-\nsion criteria'), 'inclusion criteria')
  assert.equal(searchableText('A&amp;B<br/>C'), 'A&B C')
  assert.deepEqual(parseQuery('memory memories MEMORY'), { words: ['memory'], phrases: [] })
  assert.deepEqual(parseQuery('"the model" C++ GPT-4'), { words: ['c++', 'gpt-4'], phrases: ['the model'] })
  assert.equal(substringCount('catalyst cat concatenate', 'cat').count, 1)
  assert.notEqual(stemOf('general'), stemOf('generative'))
  assert.equal(stemOf('temporal'), stemOf('temporality'))
  assert.equal(stemOf('forget'), stemOf('forgetfulness'))
  assert.notEqual(stemOf('rx100s'), stemOf('rx100'), '型号按字面匹配，不剥词尾')
})

test('数字术语保持连续，拉丁词不能从带重音的较长词内部切出', () => {
  assert.deepEqual(parseQuery('IL-6, GPT-4 v2.1.2 0.05'), { words: ['il-6', 'gpt-4', 'v2.1.2', '0.05'], phrases: [] })
  assert.deepEqual(parseQuery('long-term state.of.the.art'), { words: ['long', 'term', 'state', 'art'], phrases: [] })
  assert.equal(substringCount('v2.1.2 v2.1', 'v2.1').count, 1)
  assert.equal(substringCount('2.0.05 0.05', '0.05').count, 1)
  assert.deepEqual(parseQuery('q\u0301factor'), { words: ['q\u0301factor'], phrases: [] })
  assert.equal(substringCount('q\u0301factor', 'q').count, 0)
})

test('引号词组不能跨块拼接，新增论文无需特殊配置即可被索引', async t => {
  const root = tempRoot(t), markdownPath = join(root, 'fresh.md')
  const document = { documentId: 'f'.repeat(64), pdfName: 'fresh', markdownPath }
  await writeFile(markdownPath, '<!-- b:p1-p1 -->\ninclusion\n<!-- b:p1-p2 -->\ncriteria')
  const records = [{ ...document, id: document.documentId }]
  assert.equal((await scanMatches({ records, query: '"inclusion criteria"' })).matched, 0)
  await writeFile(markdownPath, '<!-- b:p1-p1 -->\nA new uncertainty-aware calibration method.')
  const manifest = await rebuildIndex({ root, documents: [document] })
  const result = await queryIndex({ root, manifest, documents: [document], query: 'uncertainty, calibration?', offset: 0, limit: 10 })
  assert.deepEqual(result.hits.map(hit => hit.blockId), ['p1-p1'])
})
