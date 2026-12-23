import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { plainInlineText } from '../lib/inline-html.js'
import { renderBlock } from '../lib/slicing.js'
import { queryIndex, rebuildIndex } from '../lib/search-index.js'
import { pageOf, scanMatches } from '../lib/search-scan.js'
import { parseQuery, searchableText } from '../lib/search-terms.js'
import { tempRoot } from './helpers.mjs'
import { CONTENT_READER_CASES, CONTENT_SEARCH_CASES } from './fixtures/content-generality.mjs'

test('正文清理保留行内代码、公式和围栏内的内容，只清理外部排版标签', () => {
  for (const literal of ['`<span>`', '``<code>`value`</code>``', '$a<b>c$', '$$\na<b>c\n$$', '\\(a<b>c\\)', '\\[a<b>c\\]',
    '```html\n<span>literal markup</span>\n```', '~~~~html\n~~~\n<sub>literal</sub>\n~~~~', '```html\n<span>unclosed']) {
    const mixed = 'Lar<sub>g</sub>e models: ' + (literal.includes('\n') ? '\n' : '') + literal
    const expected = 'Large models: ' + (literal.includes('\n') ? '\n' : '') + literal
    assert.equal(plainInlineText(mixed), expected, literal)
    assert.equal(renderBlock({ type: 'para', sourceText: mixed }), expected, literal)
  }
  assert.equal(plainInlineText('Text \\`<b>bold</b>'), 'Text \\`bold')
  assert.equal(searchableText('The grammar uses <payload> placeholders.'), 'The grammar uses <payload> placeholders.')
  assert.equal(searchableText('```cpp\nstd::vector<int> values;\n```'), '```cpp std::vector<int> values; ```')
  assert.equal(searchableText('```python\nleft-\nright\n```'), '```python left- right ```')
})

test('扩展内容对照：格式标签与属性、金额、格式化查询和代码字面内容', async t => {
  const root = tempRoot(t)
  const documents = []
  for (const [index, item] of CONTENT_SEARCH_CASES.entries()) {
    const document = { documentId: String(index + 1).padStart(64, '0'), pdfName: item.name, markdownPath: join(root, index + '.md') }
    await writeFile(document.markdownPath, '<!-- b:' + (item.blockId ?? 'p1-p1') + ' -->\n' + item.text
      + '\n\n<!-- b:p1-p2 -->\nControl paragraph about unrelated gardening.')
    documents.push(document)
  }
  const manifest = await rebuildIndex({ root, documents })
  for (const [index, item] of CONTENT_SEARCH_CASES.entries()) {
    const document = documents[index]
    const scanned = await scanMatches({ records: [{ ...document, id: document.documentId }], query: item.query })
    assert.deepEqual(scanned.rows.map(row => row.blockId), item.expected ? [item.blockId ?? 'p1-p1'] : [], item.name)
    const indexed = await queryIndex({ root, manifest, documents: [document], query: item.query, offset: 0, limit: 50 })
    if (indexed !== null) assert.deepEqual(indexed.hits, pageOf({ rows: scanned.rows, offset: 0, limit: 50 }), item.name)
  }
  for (const item of CONTENT_READER_CASES) assert.equal(renderBlock({ type: 'para', sourceText: item.text }), item.expected, item.name)
})

test('成对排版标签兼容格式化查询，反引号保护显式代码片段', () => {
  assert.deepEqual(parseQuery('Lar<sub>g</sub>e models'), { words: ['large', 'models'], phrases: [] })
  assert.deepEqual(parseQuery('"inclusion <i>criteria</i>"'), { words: [], phrases: ['inclusion criteria'] })
  assert.deepEqual(parseQuery('"<b><i>neural</i> retrieval</b>"'), { words: [], phrases: ['neural retrieval'] })
  assert.deepEqual(parseQuery('"a<b>c" "std::vector<int>" "<span>"'), { words: [], phrases: ['a<b>c', 'std::vector<int>', '<span>'] })
  assert.deepEqual(parseQuery('"`<b>retrieval</b>`"'), { words: [], phrases: ['<b>retrieval</b>'] })
  assert.deepEqual(parseQuery('"`  `"'), { words: [], phrases: [] })
})

test('金额与公式混排时，清理金额旁的排版标签并保留公式和中文', () => {
  const source = 'Costs $5 <b>per</b> item and $10 <i>each</i>; use $a<b>c$表示界限。'
  const expected = 'Costs $5 per item and $10 each; use $a<b>c$表示界限。'
  assert.equal(plainInlineText(source), expected)
  assert.equal(searchableText(source), expected)
})

test('混合内容检索保留正确块锚点：代码、公式、表格、图注、引用和正文', async t => {
  const root = tempRoot(t)
  const markdownPath = join(root, 'mixed.md')
  const segments = [
    ['p1-p1', 'Lar<sub>g</sub>e models use `<span>` placeholders with $a<b>c$.'],
    ['p1-c1', '```cpp\nstd::vector<int> values;\n```'],
    ['p1-e1', '$$\na<b>c\n$$'],
    ['p1-t1', '<table><tr><th>Model</th><th>Score</th></tr><tr><td>Fusion</td><td>92.5</td></tr></table>'],
    ['p1-f1', 'Figure 2: multilingual uncertainty estimates.'],
    ['p1-r1', 'García et al. Bayesian measurement, 2026.'],
    ['p1-p2', 'A grammar uses <payload> placeholders.'],
    ['p1-c2', '~~~html\n<aside>literal syntax</aside>\n~~~'],
    ['p1-p3', 'Paragraphs support co-\noperation across languages.'],
    ['p1-c3', '```python\nleft-\nright\n```'],
    ['p1-c4', '```html\n<strong>retrieval</strong>\n```'],
    ['p1-p4', 'This plain retrieval paragraph is unrelated to the markup syntax.'],
  ]
  await writeFile(markdownPath, segments.map(([id, text]) => '<!-- b:' + id + ' -->\n' + text).join('\n\n'))
  const document = { documentId: 'e'.repeat(64), markdownPath, pdfName: 'mixed.pdf' }
  const records = [{ ...document, id: document.documentId }]
  const manifest = await rebuildIndex({ root, documents: [document] })
  for (const [query, expected] of [
    ['large', ['p1-p1']], ['span', ['p1-p1']], ['int', ['p1-c1']],
    ['"a<b>c"', ['p1-p1', 'p1-e1']], ['"std::vector<int>"', ['p1-c1']], ['"<span>"', ['p1-p1']], ['Fusion 92.5', ['p1-t1']],
    ['multilingual uncertainty', ['p1-f1']], ['García', ['p1-r1']],
    ['<payload>', ['p1-p2']], ['aside', ['p1-c2']], ['cooperation', ['p1-p3']], ['leftright', []], ['ac', []],
    ['"`<strong>retrieval</strong>`"', ['p1-c4']], ['"`<b>retrieval</b>`"', []],
  ]) {
    const scanned = await scanMatches({ records, query })
    assert.deepEqual(scanned.rows.map(row => row.blockId).sort(), expected.sort(), query)
    const indexed = await queryIndex({ root, manifest, documents: [document], query, offset: 0, limit: 50 })
    if (indexed !== null) assert.deepEqual(indexed.hits, pageOf({ rows: scanned.rows, offset: 0, limit: 50 }), query)
  }
})
