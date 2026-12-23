import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { queryIndex, rebuildIndex } from '../lib/search-index.js'
import { pageOf, scanMatches } from '../lib/search-scan.js'
import { parseQuery, scoreSegment, searchableText, stemOf } from '../lib/search-terms.js'
import { tempRoot } from './helpers.mjs'

// 检索词归一与记账的**纯函数**契约。两条检索路径（倒排 / 扫描）都从这里取归一化，
// 所以这一组不依赖索引文件，直接钉住「文本怎么切成词」与「df 怎么记」。

test('行内标签只剥壳不切断单词，块级标签仍然是分隔', () => {
  // 🔴 MinerU 会把单词里的字母判成上/下标（实测语料里就有）。一律换空格的话，
  // 页面上可见的 Large 在检索侧变成 Lar g e —— 扫描与倒排共用这份归一化，两条路径同时搜不到。
  assert.equal(searchableText('Lar<sub>g</sub>e Lan<sup>g</sup>uage Models'), 'Large Language Models')
  assert.equal(searchableText('<b>Large</b> <i>Models</i>'), 'Large Models')
  assert.equal(searchableText('Lar<span style="x">g</span>e'), 'Large')
  // 块级标签必须保留分隔：拼成 LargeModels 会凭空造出一个不存在的词。
  assert.equal(searchableText('<td>Large</td><td>Models</td>'), 'Large Models')
  assert.equal(searchableText('Large<br/>Models'), 'Large Models')
  // 实体照旧解开（剥壳不能顺带把实体表的处理吃掉）。
  assert.equal(searchableText('A&amp;B'), 'A&B')
  // 数学里的比较号不是标签（`<` 后面必须紧跟字母才算）。
  assert.equal(searchableText('a < b'), 'a < b')
})

test('同一词干被多个查询单元问到：df 每块只记一次，词频不翻倍', () => {
  const { words, phrases } = parseQuery('memory memories')
  const wanted = words.map(term => ({ term, plain: true, stem: stemOf(term) }))
  assert.equal(wanted.length, 1, '同一词干在查询解析时合为一个单元')
  const once = { blocks: 0, length: 0, df: new Map() }
  const twice = { blocks: 0, length: 0, df: new Map() }
  const texts = ['memory decay', 'memories of the past', 'unrelated text']
  const single = parseQuery('memory').words.map(term => ({ term, plain: true, stem: stemOf(term) }))
  for (const text of texts) {
    scoreSegment(text, wanted, phrases, new Map(), twice)
    scoreSegment(text, single, phrases, new Map(), once)
  }
  // df 是「含该词干的块数」，与查询里写了几遍这个词无关；倒排侧就是这个口径（倒排条数）。
  assert.equal(twice.df.get(wanted[0].stem), once.df.get(wanted[0].stem))
  assert.equal(twice.df.get(wanted[0].stem), 2, '只有前两段含这个词干')
  assert.ok(twice.df.get(wanted[0].stem) <= twice.blocks, 'df 不得超过块总数 —— 否则 idf 反而变小')
  // 词频同理：重复单元不得把 occurrences 累加两遍。
  const repeated = scoreSegment('memory memory memories', wanted, phrases, new Map(), { blocks: 0, length: 0, df: new Map() })
  const plain = scoreSegment('memory memory memories', single, phrases, new Map(), { blocks: 0, length: 0, df: new Map() })
  assert.deepEqual([...repeated.counts], [...plain.counts])
  assert.equal(repeated.occurrences, plain.occurrences)
  assert.equal(repeated.hitUnits, 1, '重复写法不能提高覆盖率或降低缺词阈值')
})

test('重复的词组也只记一次 df', () => {
  const { words, phrases } = parseQuery('"temporal decay" "temporal decay"')
  const stats = { blocks: 0, length: 0, df: new Map() }
  scoreSegment('temporal decay is gradual', words, phrases, new Map(), stats)
  assert.equal(stats.df.get('temporal decay'), 1)
  assert.equal(phrases.length, 1)
})

/** 一篇带块标记的 Markdown；索引与扫描读的是同一份文件。 */
async function corpus(t, texts) {
  const root = tempRoot(t, 'dsh-paper-search-terms-')
  const documents = []
  for (let index = 0; index < texts.length; index += 1) {
    const id = String(index + 1).padStart(64, '0')
    const markdownPath = join(root, id + '.md')
    const lines = []
    texts[index].forEach((text, position) => {
      lines.push('<!-- b:p1-p' + (position + 1) + ' -->', text, '')
    })
    await writeFile(markdownPath, lines.join('\n'))
    documents.push({ documentId: id, markdownPath, pdfName: id.slice(-4) + '.pdf' })
  }
  const manifest = await rebuildIndex({ root, documents })
  const records = documents.map(document => ({ ...document, id: document.documentId }))
  const both = async query => {
    const indexed = await queryIndex({ root, manifest, documents, query, limit: 20, offset: 0, snippetChars: 90 })
    assert.ok(indexed !== null, '查询「' + query + '」不该被索引侧推给扫描')
    const scanned = await scanMatches({ records, query })
    assert.deepEqual(indexed.hits, pageOf({ rows: scanned.rows, limit: 20, offset: 0, snippetChars: 90 }),
      '查询「' + query + '」两条路径必须一致')
    return indexed.hits
  }
  return { both, where: hits => hits.map(hit => hit.paper + ' ' + hit.blockId) }
}

test('行内标签拆碎的单词在索引与扫描两条路径上都能命中', async t => {
  const { both, where } = await corpus(t, [
    ['Lar<sub>g</sub>e Lan<sup>g</sup>uage Models are here'],
    ['nothing to see'],
  ])
  const hits = await both('Large')
  assert.deepEqual(where(hits), ['0001.pdf p1-p1'], '可见的 Large 必须搜得到')
  assert.equal(hits[0].score > 0, true)
  assert.match(hits[0].snippet, /Large Language Models/)
})

test('重复词干查询不再把 df 记两遍：索引与扫描分数相同且降序', async t => {
  const { both, where } = await corpus(t, [
    ['memory memory memory decay in the model'],
    ['memories of the past are vague'],
    ['a sentence about something else entirely'],
  ])
  const hits = await both('memory memories')
  assert.deepEqual(where(hits), ['0001.pdf p1-p1', '0002.pdf p1-p1'], '提到更多的块排前面')
  assert.equal(hits[0].score > hits[1].score, true, 'idf 被重复记账压低时这一序会反过来')
})
