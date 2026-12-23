/**
 * 悬停引用预览（T25b）：编号制多标号、编号→原文映射、作者-年份制。
 *
 * 这一层全是纯函数，直接调函数断言；不挂 DOM。
 *
 * 风险点：
 *   1. 多标号必须**正文原样保留**（`[42, 43]` 不能拆成两段），否则正文排版变了；
 *   2. 单编号的片段形状必须与旧版逐字段相同 —— 既有 37 条断言全靠这一条；
 *   3. 认不出的编号、越界编号、`.5` 这类小数，一律不能产生标记；
 *   4. 作者-年份制「姓氏+年份」不唯一，命中几条就列几条，不能挑一条赌。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReactStub, loadClient } from './helpers.mjs'

const client = () => loadClient(createReactStub()).client

const REFS = [
  { id: 'r42', type: 'references', sourceText: '[42] Alpha, A. Something. 2001.' },
  { id: 'r43', type: 'references', sourceText: '[43] Beta, B. Another. 2002.' },
  { id: 'r7', type: 'references', sourceText: '[7] Gamma, C. Third. 2003.' },
  { id: 'p1', type: 'para', sourceText: 'See [42, 43] and [7].' },
]

test('refItemsOf:逗号并列、连字符区间都摊成单个编号', () => {
  const { refItemsOf } = client()
  assert.deepEqual(refItemsOf('42, 43'), ['42', '43'])
  assert.deepEqual(refItemsOf('42,43'), ['42', '43'])
  assert.deepEqual(refItemsOf('7'), ['7'])
  assert.deepEqual(refItemsOf('3–5'), ['3', '4', '5'])
  assert.deepEqual(refItemsOf('3-5'), ['3', '4', '5'])
  assert.deepEqual(refItemsOf('1, 3–5, 9'), ['1', '3', '4', '5', '9'])
})

test('refItemsOf:认不出的成分整段作废,不返回半截', () => {
  const { refItemsOf } = client()
  // 小数点不是编号分隔符
  assert.deepEqual(refItemsOf('.5, .95'), [])
  assert.deepEqual(refItemsOf('42, .95'), [])
  // 区间倒序 = 解析事故
  assert.deepEqual(refItemsOf('9–3'), [])
  // 正常区间要展开：真实论文里 1411 条文献，`1–99` 是完全合法的引用区间
  const ninetyNine = refItemsOf('1–99')
  assert.equal(ninetyNine.length, 99)
  assert.equal(ninetyNine[0], '1')
  assert.equal(ninetyNine.at(-1), '99')
  // 跨度过大（> REF_RANGE_MAX）才作废 —— 那是解析事故，不是引用区间
  assert.deepEqual(refItemsOf('1–5000'), [])
  assert.deepEqual(refItemsOf(''), [])
  assert.deepEqual(refItemsOf(null), [])
})

test('inlineRefs:多标号产出一个片段,正文原样保留', () => {
  const { inlineRefs } = client()
  const known = { refs: new Set(['42', '43', '7']), eqs: new Set() }
  const parts = inlineRefs('See [42, 43] and [7].', known)
  assert.deepEqual(parts, [
    { type: 'text', text: 'See ' },
    // raw 保留原始匹配文本：渲染时按它原样输出，不能把 `[42, 43]` 改成别的写法。
    { type: 'ref', value: '42,43', items: ['42', '43'], raw: '[42, 43]' },
    { type: 'text', text: ' and ' },
    { type: 'ref', value: '7' },
    { type: 'text', text: '.' },
  ])
})

test('inlineRefs:多标号里有一个编号不在本篇,整段按纯文本', () => {
  const { inlineRefs } = client()
  const known = { refs: new Set(['42']), eqs: new Set() }
  // 43 不存在 —— 只显示 42 会让读者以为那就是全部引用
  assert.deepEqual(inlineRefs('See [42, 43].', known), [{ type: 'text', text: 'See [42, 43].' }])
})

test('inlineRefs:单编号的片段形状与旧版逐字段相同', () => {
  const { inlineRefs } = client()
  const known = { refs: new Set(['7']), eqs: new Set() }
  const parts = inlineRefs('See [7] for details.', known)
  assert.deepEqual(parts, [
    { type: 'text', text: 'See ' },
    { type: 'ref', value: '7' },
    { type: 'text', text: ' for details.' },
  ])
  // 多出来的 items 字段绝不能出现在单编号上
  assert.equal('items' in parts[1], false)
})

test('inlineRefs:[.5, .95] 这类区间不产生引用标记', () => {
  const { inlineRefs } = client()
  const known = { refs: new Set(['5', '95']), eqs: new Set() }
  const text = 'Accuracy in [.5, .95], see also [7].'
  const parts = inlineRefs(text, { ...known, refs: new Set(['7']) })
  assert.deepEqual(parts, [
    { type: 'text', text: 'Accuracy in [.5, .95], see also ' },
    { type: 'ref', value: '7' },
    { type: 'text', text: '.' },
  ])
})

test('referenceTexts:编号 → 条目原文,去掉开头的 [n]', () => {
  const { referenceTexts } = client()
  const texts = client().referenceTexts(REFS)
  assert.equal(texts.get('42').text, 'Alpha, A. Something. 2001.')
  assert.equal(texts.get('42').blockId, 'r42')
  assert.equal(texts.get('7').text, 'Gamma, C. Third. 2003.')
  // 正文块不贡献编号
  assert.equal(texts.has('1'), false)
  assert.equal(texts.size, 3)
})

test('referenceTexts:非数组/空入参不抛错', () => {
  const { referenceTexts } = client()
  assert.equal(referenceTexts(null).size, 0)
  assert.equal(referenceTexts([]).size, 0)
})

const AUTHOR_REFS = [
  { id: 'a1', type: 'references', sourceText: 'Zhang, Y., and Li, M. First paper. 2020.' },
  { id: 'a2', type: 'references', sourceText: 'Zhang, Y. Second paper. 2020.' },
  { id: 'a3', type: 'references', sourceText: 'Wang, K. Other paper. 2019.' },
]

test('authorYearIndex:同姓同年建成一对多', () => {
  const { authorYearIndex } = client()
  const index = authorYearIndex(AUTHOR_REFS)
  assert.equal(index.get('zhang|2020').length, 2)
  assert.equal(index.get('wang|2019').length, 1)
  assert.deepEqual(index.get('zhang|2020').map(e => e.blockId), ['a1', 'a2'])
})

test('authorYearIndex:编排不出的条目跳过,不产生错配', () => {
  const { authorYearIndex } = client()
  const index = authorYearIndex([
    { id: 'x1', type: 'references', sourceText: 'no surname here 2020' },
    { id: 'x2', type: 'references', sourceText: 'Noyear, A. Missing year.' },
    { id: 'x3', type: 'para', sourceText: 'Smith, J. 2020.' },
  ])
  assert.equal(index.size, 0)
})

test('inlineAuthors:识别三种作者-年份形态', () => {
  const { inlineAuthors, authorYearIndex } = client()
  const index = authorYearIndex(AUTHOR_REFS)
  const etAl = inlineAuthors('As shown (Zhang et al., 2020).', index)
  assert.deepEqual(etAl, [
    { type: 'text', text: 'As shown ' },
    { type: 'author', value: '(Zhang et al., 2020)', surname: 'Zhang', year: '2020', ambiguous: true, count: 2 },
    { type: 'text', text: '.' },
  ])
  const two = inlineAuthors('see (Wang and Li, 2019)', index)
  assert.deepEqual(two[1], { type: 'author', value: '(Wang and Li, 2019)', surname: 'Wang', year: '2019' })
})

test('inlineAuthors:索引里没有的作者-年份原样留在文本', () => {
  const { inlineAuthors, authorYearIndex } = client()
  const index = authorYearIndex(AUTHOR_REFS)
  assert.deepEqual(inlineAuthors('see (Nobody et al., 1999)', index), [
    { type: 'text', text: 'see (Nobody et al., 1999)' },
  ])
})

test('inlineAuthors:空索引/非字符串入参不抛错', () => {
  const { inlineAuthors } = client()
  assert.deepEqual(inlineAuthors('see (Zhang et al., 2020)', new Map()), [])
  assert.deepEqual(inlineAuthors(null, new Map()), [])
  assert.deepEqual(inlineAuthors('x', null), [])
})

// ---- 回归:AAAI 式参考文献 + 分号并列 + 生产路径 ----
//
// 🔴 上面 4 条用例**直接调 `inlineAuthors`**,绕过了 `readerRows` 这一层。
// 而生产路径恰恰是 `readerRows(render:true) → row.inline.parts → citePartsOf → paintCiteSpans`。
// 实测后果:整条作者-年份链路在生产里从没接通过 —— 上面 4 条一直全绿,界面上却怎么点都没反应。
// 下面这几条**必须走 `readerRows`,不许再直接喂函数。

/** AAAI 式:`名 姓, 名 姓, …, and 名 姓. 年份.` —— 姓在后、年份在整串作者之后。 */
const AAAI_REFS = [
  { id: 'y1', type: 'references', sourceText: 'Parth Sarthi, Salman Abdullah, and Christopher D. Manning. 2024. RAPTOR. ICLR.' },
  { id: 'y2', type: 'references', sourceText: 'Zhuoshi Pan, Qianhui Wu, and H. V. Zhao. 2025. Some paper. arXiv.' },
  { id: 'y3', type: 'references', sourceText: 'Leonard Talmy. 1975. Semantics and syntax of motion. In Syntax and Semantics, pages 181-238.' },
  { id: 'y4', type: 'references', sourceText: 'Bernal Jiménez Gutiérrez, Yiheng Shu, and Yu Su. 2024. From RAG to memory. arXiv.' },
  { id: 'y5', type: 'references', sourceText: 'Ge Bai, Jie Liu, and Wanli Ouyang. 2024a. Long-context LLMs. arXiv.' },
]

test('authorYearIndex:AAAI 式条目(名在前姓在后)也建得出索引', () => {
  const { authorYearIndex } = client()
  const index = authorYearIndex(AAAI_REFS)
  // 🔴 回归:旧实现要求「姓 + 逗号」,这 5 条一条都进不了索引 —— 整篇没有任何作者-年份标记。
  assert.equal(index.has('sarthi|2024'), true, 'Sarthi 要能从「名 姓, …」里提取出来')
  assert.equal(index.has('pan|2025'), true)
  assert.equal(index.has('talmy|1975'), true, '单作者行尾的点号不能被当成姓名的一部分')
  assert.equal(index.has('gutiérrez|2024'), true, '带重音的姓要能过')
  assert.equal(index.has('bai|2024'), true, '年份后缀 2024a 要归一到 2024')
  // 年份之后是标题与期刊,里面的首字母大写词不能变成姓。
  assert.equal(index.has('raptor|2024'), false, '标题词不能当姓')
  assert.equal(index.has('syntax|1975'), false, '期刊词不能当姓')
})

test('inlineAuthors:一个括号里并列多条时整段一个标记,不拆', () => {
  const { inlineAuthors, authorYearIndex } = client()
  const index = authorYearIndex(AAAI_REFS)
  const parts = inlineAuthors('Memory (Sarthi et al., 2024; Pan et al., 2025) fails.', index)
  const author = parts.find(part => part.type === 'author')
  // 🔴 回归:旧 AUTHOR_YEAR 要求整个括号只有一条引用,分号并列的整段匹配不上。
  assert.equal(author.value, '(Sarthi et al., 2024; Pan et al., 2025)', '整个括号是一个标记')
  assert.deepEqual(author.items, ['sarthi|2024', 'pan|2025'])
  assert.equal(author.surname, undefined, '并列时没有单一姓氏,不能编一个')
})

test('inlineAuthors:e.g. 前缀与多条并列', () => {
  const { inlineAuthors, authorYearIndex } = client()
  const index = authorYearIndex(AAAI_REFS)
  const parts = inlineAuthors('Works (e.g., Pan et al., 2025; Sarthi et al., 2024) abound.', index)
  const author = parts.find(part => part.type === 'author')
  assert.deepEqual(author.items, ['pan|2025', 'sarthi|2024'], 'e.g., 前缀要剥掉')
})

test('inlineAuthors:并列里有一条查不到就整段作废', () => {
  const { inlineAuthors, authorYearIndex } = client()
  const index = authorYearIndex(AAAI_REFS)
  // 与编号制同一口径:只标认得的一半,读者会以为括号里只有那一半。
  assert.deepEqual(inlineAuthors('see (Sarthi et al., 2024; Nobody et al., 1999)', index), [
    { type: 'text', text: 'see (Sarthi et al., 2024; Nobody et al., 1999)' },
  ])
})

test('纯年份括号(2025)不产生标记', () => {
  const { inlineAuthors, authorYearIndex } = client()
  const index = authorYearIndex(AAAI_REFS)
  assert.deepEqual(inlineAuthors('as of (2025) it holds', index), [{ type: 'text', text: 'as of (2025) it holds' }])
})

test('端到端:无编号论文的作者-年份标记能穿过 readerRows 与 citePartsOf（回归：链路曾整段断开）', () => {
  const api = client()
  const blocks = [
    {
      id: 'p1', type: 'para', page: 1, bbox: [0, 0, 1, 1],
      sourceText: 'Memory (Sarthi et al., 2024; Pan et al., 2025) is compressed.',
    },
    ...AAAI_REFS,
  ]
  const rows = api.readerRows(blocks, { render: true })
  const rowsById = new Map(rows.map(row => [row.id, row]))
  const parts = api.citePartsOf(rowsById, blocks, null)
  const tags = parts.get('p1')
  // 🔴 回归:readerRowOf 只调 inlineRefs,而 inlineRefs 对无编号段落返回 [{type:'text'}] ——
  // 数组非空但零标记,citePartsOf 于是判定"已有片段"、永远不走作者-年份兜底。
  assert.ok(Array.isArray(tags) && tags.length === 1, '生产路径上必须产出一个作者-年份标记')
  assert.equal(tags[0].type, 'author')
  assert.deepEqual(tags[0].items, ['sarthi|2024', 'pan|2025'])
})

test('端到端:inlinePart 必须透传 surname/year（回归：丢了就只有标记没内容）', () => {
  const api = client()
  const blocks = [
    { id: 'p1', type: 'para', page: 1, bbox: [0, 0, 1, 1], sourceText: 'As shown (Talmy, 1975).' },
    AAAI_REFS[2],
  ]
  const rows = api.readerRows(blocks, { render: true })
  const rowsById = new Map(rows.map(row => [row.id, row]))
  const tags = api.citePartsOf(rowsById, blocks, null).get('p1')
  // 🔴 回归:inlinePart 只复制 key/type/value/text + raw/items,surname 与 year 被静默丢掉,
  // paintCiteSpans 于是写不出 data-cite-surname / data-cite-year,悬停查不到任何条目。
  assert.equal(tags[0].surname, 'Talmy', 'surname 必须穿过 inlinePart')
  assert.equal(tags[0].year, '1975', 'year 必须穿过 inlinePart')
})
