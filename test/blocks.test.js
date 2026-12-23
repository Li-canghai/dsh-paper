import assert from 'node:assert/strict'
import test from 'node:test'

import { blockKindOf, markBlocks, markedSegments, splitBlocks } from '../lib/blocks.js'

test('markedSegments：标记行归到它后面那一块，首个标记之前的正文不冒充块', () => {
  const markdown = [
    '# 论文标题',            // 首个标记之前：不属于任何块
    '',
    '<!-- b:p1-h1 -->',
    '# 引言',
    '',
    '<!-- b:p2-p1 -->',
    '正文第一段。',
    '',
    '另一行。',
    '',
    '<!-- b:p2-p2 -->',
    '   ',
  ].join('\n')
  assert.deepEqual(markedSegments(markdown), [
    { blockId: 'p1-h1', text: '# 引言' },
    { blockId: 'p2-p1', text: '正文第一段。\n\n另一行。' },
  ], '空块不产出段落（它没有可检索的正文），标题区不被认成块')
})

test('markedSegments：没有标记就返回空 —— 不拿行号冒充块 id', () => {
  assert.deepEqual(markedSegments('# 纯正文\n\n没有任何标记'), [])
  assert.deepEqual(markedSegments(''), [])
  assert.deepEqual(markedSegments(undefined), [])
})

test('markedSegments 与 markBlocks 互逆：打标之后能原样切回块', () => {
  const blocks = splitBlocks([
    item('text', { text: 'Alpha paragraph' }),
    item('text', { text: 'Beta paragraph' }),
  ])
  // 只对能定位到正文的块打标，再切回来应得到同一批 id。
  const marked = markBlocks('Alpha paragraph\n\nBeta paragraph', blocks)
  assert.deepEqual(markedSegments(marked.markdown).map(row => row.blockId), marked.marked)
})

/** 形状贴近真实 MinerU 产物：page_idx 是 0-based，bbox 是 4 元数值元组。 */
const item = (type, extra = {}, page = 0) => ({ type, bbox: [10, 20, 30, 40], page_idx: page, ...extra })

test('切块是幂等的：同一份输入两次得到逐字节相同的结果', () => {
  const contentList = [
    item('text', { text: 'Title', text_level: 1 }),
    item('text', { text: 'Body' }),
    item('page_number', { text: '1' }),
    item('equation', { text: '$$\nE = mc^2\\tag{1}\n$$', text_format: 'latex' }),
    item('text', { text: 'Second page body' }, 1),
    item('header', { text: 'Running head' }, 1),
  ]

  const first = splitBlocks(contentList)
  const second = splitBlocks(contentList)
  assert.deepEqual(first, second)
  // deepEqual 不看键顺序，这里补一刀：序列化后也必须一致（id 顺序含在内）。
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  // 纯函数不得修改入参。
  assert.equal(contentList[3].text, '$$\nE = mc^2\\tag{1}\n$$')
})

test('12 种已知 type 各有正确归属', () => {
  const cases = [
    ['text（无 text_level）', item('text', { text: 'Body' }), 'para'],
    ['text（有 text_level）', item('text', { text: 'Title', text_level: 1 }), 'heading'],
    ['ref_text', item('ref_text', { text: 'Smith, J. (2020).' }), 'references'],
    ['equation', item('equation', { text: '$$x$$', text_format: 'latex' }), 'math'],
    ['chart', item('chart', { chart_caption: ['Figure 1'], chart_footnote: [], content: '' }), 'figure'],
    ['table', item('table', { table_body: '<table></table>', table_caption: ['Table 1'], table_footnote: [] }), 'table'],
    ['image', item('image', { image_caption: ['Figure 2'], image_footnote: [], content: '' }), 'figure'],
    ['code', item('code', { code_body: 'print(1)', code_caption: [], sub_type: 'code' }), 'code'],
    ['page_number', item('page_number', { text: '1' }), null],
    ['header', item('header', { text: 'Under review' }), null],
    ['footer', item('footer', { text: 'CC-BY 4.0' }), null],
    ['page_footnote', item('page_footnote', { text: 'Equally major contributors' }), 'note'],
    ['aside_text', item('aside_text', { text: 'arXiv:1701.06538v1' }), null],
  ]

  for (const [label, entry, expected] of cases) {
    assert.equal(blockKindOf(entry), expected, label)
    const blocks = splitBlocks([entry])
    assert.equal(blocks.length, expected === null ? 0 : 1, label)
    if (expected !== null) assert.equal(blocks[0].type, expected, label)
  }
})

test('逐页重复的四类纯装饰内容全部被过滤，且不占页内序号', () => {
  const contentList = [
    item('header', { text: 'Under review' }),
    item('text', { text: 'First paragraph' }),
    item('page_number', { text: '1' }),
    item('text', { text: 'Second paragraph' }),
    item('footer', { text: 'CC-BY 4.0' }),
    item('aside_text', { text: 'arXiv:1701.06538v1' }),
    item('text', { text: 'Third paragraph' }),
  ]

  const blocks = splitBlocks(contentList)
  assert.equal(blocks.length, 3)
  // 过滤项若不占号，序号就该是连续的 1/2/3；一旦占号，这里会出现 p1-p3、p1-p5 这类空洞。
  assert.deepEqual(blocks.map(block => block.id), ['p1-p1', 'p1-p2', 'p1-p3'])
  assert.deepEqual(blocks.map(block => block.sourceText), ['First paragraph', 'Second paragraph', 'Third paragraph'])
})

test('正文脚注作为 note 块保留，不与其他类型抢号', () => {
  // page_footnote 实测是正文脚注（作者标注、交叉引用），不是页脚装饰 —— 必须进译文。
  const contentList = [
    item('text', { text: 'Body one' }),
    item('page_footnote', { text: '∗Equal contribution.' }),
    item('text', { text: 'Body two' }),
    item('page_footnote', { text: 'See Section 2.2 for a technical description.' }),
  ]

  const blocks = splitBlocks(contentList)
  assert.deepEqual(blocks.map(block => block.type), ['para', 'note', 'para', 'note'])
  // note 用字母 n 独立计数，段落的 p 序号不受它影响。
  assert.deepEqual(blocks.map(block => block.id), ['p1-p1', 'p1-n1', 'p1-p2', 'p1-n2'])
  assert.deepEqual(blocks.map(block => block.sourceText), [
    'Body one', '∗Equal contribution.', 'Body two', 'See Section 2.2 for a technical description.',
  ])
})

test('页码从 1 开始；页内序号按同类型各自递增', () => {
  const contentList = [
    item('text', { text: 'H', text_level: 1 }, 0),
    item('text', { text: 'p1' }, 0),
    item('equation', { text: '$$a$$' }, 0),
    item('text', { text: 'p2' }, 0),
    item('equation', { text: '$$b$$' }, 0),
    item('table', { table_body: '<table></table>' }, 0),
    item('text', { text: 'H2', text_level: 2 }, 1),
    item('text', { text: 'p3' }, 1),
  ]

  assert.deepEqual(splitBlocks(contentList).map(block => block.id), [
    'p1-h1', 'p1-p1', 'p1-e1', 'p1-p2', 'p1-e2', 'p1-t1', 'p2-h1', 'p2-p1',
  ])
})

test('equation 剥掉外层 $$ 并把 TeX 与 \\tag 编号拆开', () => {
  const [withTag, withoutTag, bare] = splitBlocks([
    item('equation', { text: '$$\ny = \\sum_ {i = 1} ^ {n} G (x) _ {i} E _ {i} (x)\\tag{1}\n$$', text_format: 'latex' }),
    item('equation', { text: '$$\nR _ {t} = \\sum_ {k = 0} ^ {T - t} \\gamma^ {k} r _ {t + k}.\n$$', text_format: 'latex' }),
    item('equation', { text: 'E = mc^2', text_format: 'latex' }),
  ])

  assert.equal(withTag.math.tex, 'y = \\sum_ {i = 1} ^ {n} G (x) _ {i} E _ {i} (x)')
  assert.equal(withTag.math.tag, '1')
  // 无编号时不该凭空造一个 tag 键。
  assert.equal(withoutTag.math.tex, 'R _ {t} = \\sum_ {k = 0} ^ {T - t} \\gamma^ {k} r _ {t + k}.')
  assert.equal('tag' in withoutTag.math, false)
  // 没有 $$ 包装也照切，tex 保持原样。
  assert.equal(bare.math.tex, 'E = mc^2')
  // sourceText 保留上游原文（含 $$ 与 tag），供重解析对齐比对。
  assert.equal(withTag.sourceText, '$$\ny = \\sum_ {i = 1} ^ {n} G (x) _ {i} E _ {i} (x)\\tag{1}\n$$')
})

test('caption / footnote 是数组：逐项 trim 后换行拼接，空项丢弃', () => {
  const [single, multi, empty, malformed] = splitBlocks([
    item('table', { table_caption: ['Table 1: Summary'], table_footnote: [], table_body: '<table></table>' }),
    item('image', { image_caption: ['  Figure 11: Diagram  ', 'Stage 1 is equivalent to Switch routing.'], image_footnote: ['  a note  '] }),
    item('chart', { chart_caption: [], chart_footnote: [] }),
    // 上游把数组写成字符串（或别的类型）时按缺失处理，不抛错。
    item('table', { table_caption: 'Table 2: not an array', table_body: '<table></table>' }),
  ])

  assert.equal(single.caption, 'Table 1: Summary')
  assert.equal('footnote' in single, false)
  assert.equal(multi.caption, 'Figure 11: Diagram\nStage 1 is equivalent to Switch routing.')
  assert.equal(multi.footnote, 'a note')
  // 空数组 → 不写 caption 键；sourceText 也随之为空串。
  assert.equal('caption' in empty, false)
  assert.equal(empty.sourceText, '')
  assert.equal('caption' in malformed, false)
})

test('图表/代码块的正文与图路径按各自键名取到', () => {
  const [table, image, chart, code] = splitBlocks([
    item('table', { table_body: '<table><tr><td>a</td></tr></table>', table_caption: ['Table 1'] }),
    item('image', { img_path: 'images/fig.png', content: '', image_caption: ['Figure 2'] }),
    item('chart', { img_path: 'images/chart.jpg', content: '', chart_caption: ['Figure 3'] }),
    item('code', { code_body: '<div>Algorithm 1</div>', code_caption: ['Figure 2: pseudo code'], sub_type: 'algorithm' }),
  ])

  assert.equal(table.html, '<table><tr><td>a</td></tr></table>')
  assert.equal(image.imagePath, 'images/fig.png')
  assert.equal(chart.imagePath, 'images/chart.jpg')
  assert.equal(code.html, '<div>Algorithm 1</div>')
  assert.equal(code.caption, 'Figure 2: pseudo code')
  assert.equal(code.sourceText, 'Figure 2: pseudo code')
})

test('未知 type 兜底为 para 且不抛错', () => {
  assert.equal(blockKindOf({ type: 'video_clip' }), 'para')
  const blocks = splitBlocks([item('video_clip', { text: 'something new' })])
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'para')
  assert.equal(blocks[0].id, 'p1-p1')
  assert.equal(blocks[0].sourceText, 'something new')
})

test('缺字段不抛错：无 text_level / 无 table_body / 无 bbox / 无 text', () => {
  const blocks = splitBlocks([
    { type: 'text', page_idx: 0 },
    { type: 'table', page_idx: 0 },
    { type: 'image', page_idx: 1 },
    { type: 'equation', page_idx: 1 },
    { type: 'text', text: 'has text', page_idx: 1 },
  ])

  assert.deepEqual(blocks.map(block => block.id), ['p1-p1', 'p1-t1', 'p2-f1', 'p2-e1', 'p2-p1'])
  for (const block of blocks) {
    assert.equal(block.bbox, undefined, '无 bbox 时值为 undefined，但键必须在')
    assert.ok('bbox' in block)
    assert.equal(typeof block.sourceText, 'string')
  }
  assert.equal(blocks[0].sourceText, '')
  // 无 text_level 的 text 归为 para：既没有 level 键，也不会被当成 heading。
  assert.equal(blocks[0].type, 'para')
  assert.equal('level' in blocks[0], false)
  assert.equal(blocks[3].math.tex, '')
})

test('每块都带 page / bbox / type / sourceText 四个对齐指纹', () => {
  const blocks = splitBlocks([
    item('text', { text: 'Body', text_level: 2 }, 3),
    item('equation', { text: '$$x$$' }, 3),
    item('ref_text', { text: '[1] Smith' }, 4),
  ])

  for (const block of blocks) {
    for (const key of ['id', 'page', 'bbox', 'type', 'sourceText']) {
      assert.ok(key in block, `缺字段 ${key}`)
    }
    assert.ok(Number.isInteger(block.page) && block.page >= 1)
    assert.ok(Array.isArray(block.bbox) && block.bbox.length === 4)
    assert.equal(typeof block.type, 'string')
    assert.equal(typeof block.sourceText, 'string')
  }
  assert.deepEqual(blocks.map(block => block.page), [4, 4, 5])
  // bbox 是拷贝而非上游数组本身，改块不会回写上游。
  assert.notEqual(blocks[0].bbox, undefined)
})

test('非数组输入与数组里的异常项都降级，不抛错', () => {
  for (const bad of [undefined, null, {}, 'not an array', 42, { blocks: [] }]) {
    assert.deepEqual(splitBlocks(bad), [], String(bad))
  }
  // 混进非对象项 / 缺 type 的项：跳过或兜底为 para，绝不中断整篇切块。
  const blocks = splitBlocks([
    null,
    undefined,
    'string entry',
    42,
    [],
    ['nested', 'array'],
    { text: 'no type here' },
    item('text', { text: 'real' }),
  ])
  assert.deepEqual(blocks.map(block => block.id), ['p1-p1', 'p1-p2'])
  // 缺 type 的项按未知类型兜底为 para（保住内容），非对象项与数组则整条跳过。
  assert.deepEqual(blocks.map(block => block.type), ['para', 'para'])
  assert.equal(blocks[0].sourceText, 'no type here')
})

test('heading 级别只认 1 与 2，越界值收口到 2', () => {
  const blocks = splitBlocks([
    item('text', { text: 'H1', text_level: 1 }),
    item('text', { text: 'H2', text_level: 2 }),
    item('text', { text: 'H3', text_level: 3 }),
    item('text', { text: 'H0', text_level: 0 }),
    item('text', { text: 'Hstr', text_level: '2' }),
  ])

  assert.equal(blocks.length, 5)
  assert.deepEqual(blocks.slice(0, 4).map(block => block.level), [1, 2, 2, 2])
  // text_level 是字符串时不算整数 → 归 para，而不是 heading。
  assert.equal(blocks[4].type, 'para')
  assert.equal('level' in blocks[4], false)
})

test('page_idx 非法时归到第 1 页，不产生 p0-…', () => {
  const blocks = splitBlocks([
    { type: 'text', text: 'no page_idx' },
    { type: 'text', text: 'negative', page_idx: -1 },
    { type: 'text', text: 'float', page_idx: 1.5 },
    { type: 'text', text: 'ok', page_idx: 0 },
  ])

  assert.deepEqual(blocks.map(block => block.id), ['p1-p1', 'p1-p2', 'p1-p3', 'p1-p4'])
})

test('空数组与全过滤输入都返回空数组', () => {
  assert.deepEqual(splitBlocks([]), [])
  assert.deepEqual(splitBlocks([item('header', { text: 'h' }), item('footer', { text: 'f' })]), [])
})
test('splitBlocks：带 mineru_source 的块，正文用源码、块标记定位用 MinerU 原文', () => {
  // 源码增强会把 text 换成作者原文，但 markdown 里那串字仍是 MinerU 写的。
  // 两者不能混：sourceText 是渲染与翻译读的正文，captureText 只给块标记定位用。
  const blocks = splitBlocks([
    { type: 'text', text: 'source prose', mineru_source: 'ocr prose', page_idx: 0, bbox: [0, 0, 1, 1] },
    { type: 'equation', text: '$$' + String.fromCharCode(10) + 'x=1' + String.fromCharCode(10) + '$$', mineru_source: 'x = 1. (1)', page_idx: 1, bbox: [0, 0, 1, 1] },
  ])
  assert.equal(blocks[0].sourceText, 'source prose')
  assert.equal(blocks[0].captureText, 'ocr prose')
  assert.equal(blocks[1].sourceText, '$$' + String.fromCharCode(10) + 'x=1' + String.fromCharCode(10) + '$$')
  assert.equal(blocks[1].captureText, 'x = 1. (1)')
  // 原始字段不外泄：渲染层只认 sourceText。
  assert.equal(blocks[0].mineru_source, undefined)
})

test('markBlocks：有 captureText 的块用 MinerU 原文在 Markdown 里定位', () => {
  // 真实场景：块的正文已经换成源码，而 markdown 里还是 OCR 那一版。
  const nl = String.fromCharCode(10)
  const markdown = 'the ocr prose of this paragraph' + nl
  const blocks = splitBlocks([{ type: 'text', text: 'the source prose of this paragraph', mineru_source: 'the ocr prose of this paragraph', page_idx: 0, bbox: [0, 0, 1, 1] }])
  const marked = markBlocks(markdown, blocks)
  assert.equal(marked.marked.length, 1)
  assert.deepEqual(marked.unmatched, [])
  // 备用对照：没有 captureText 时同一段文字照样能定位。
  const plain = splitBlocks([{ type: 'text', text: 'the ocr prose of this paragraph', page_idx: 0, bbox: [0, 0, 1, 1] }])
  assert.equal(markBlocks(markdown, plain).marked.length, 1)
})

test('splitBlocks：没有 mineru_source 时指纹仍取 text 本身（不开关时行为不变）', () => {
  const blocks = splitBlocks([{ type: 'text', text: 'plain ocr text', page_idx: 0, bbox: [0, 0, 1, 1] }])
  assert.equal(blocks[0].sourceText, 'plain ocr text')
})
