/**
 * 块渲染器(T17a):9 类块的渲染载荷、公式 / 表格转换、译文-对照开关与内联跳转。
 *
 * 这一层全是纯函数,所以绝大多数用例直接调函数断言;只有"正文真的交给宿主自带的
 * MarkdownText"这一条必须看装载结果 —— 它是本任务换掉自绘渲染器的全部理由。
 *
 * 风险点:
 *   1. `table` / `code` 块的 `html` 是 MinerU 的原始产物(table_body 是整段 <table>),
 *      不转换就会被 GFM 原样输出成源码 —— 转换失败必须是空串,不是半张表;
 *   2. 公式编号 `\\tag{n}` 一旦漏进送给 MarkdownText 的串里,KaTeX 会长出自带编号,
 *      与版式上独立成行的 (n) 打架;
 *   3. 「译文 / 对照」开关必须与并排布局正交 —— 并排列里再叠一份原文是纯重复;
 *   4. 缺译文的段落两种模式、两种布局下都得显原文(T16b 既有口径,回归必须保住);
 *   5. 内联跳转只认本篇真实存在的编号 —— 猜一个编号出来会把读者送到不存在的位置。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient, mountPaperPanel, seedPaper, stubClientFetch } from './helpers.mjs'

const bundle = () => loadClient(createReactStub())
const client = () => bundle().client
/** 富渲染载荷只在 `{ render: true }` 下给出:缺省仍是 T16b 的六字段形状。 */
const richRows = blocks => client().readerRows(blocks, { render: true })

const TABLE_HTML = '<table><tr><td>rule</td><td> $\\theta_{n}^{t}$ </td></tr>'
  + '<tr><td>O-Insert</td><td>describes the insert operation</td></tr></table>'

/** 9 类块各一条,外加一条表外的未知 type。 */
const BLOCKS = [
  { id: 'h1', type: 'heading', level: 1, page: 1, sourceText: 'Introduction', zh: '引言' },
  { id: 'p1', type: 'para', page: 1, sourceText: 'See [7] and Eq. (4).', zh: '见 [7] 与式 (4)。' },
  { id: 'e1', type: 'math', page: 1, sourceText: '$$a^2+b^2=c^2 \\tag{4}$$', zh: '', math: { tex: 'a^2+b^2=c^2', tag: '4' } },
  { id: 't1', type: 'table', page: 2, sourceText: 'Table 1', zh: '表 1', caption: 'Table 1', html: TABLE_HTML },
  { id: 'f1', type: 'figure', page: 2, sourceText: 'Figure 1', zh: '图 1', caption: 'Figure 1', imagePath: 'images/abc.jpg' },
  { id: 'c1', type: 'code', page: 3, sourceText: 'Listing 1', zh: '清单 1', html: '```txt\nlet x = 1\n```' },
  { id: 'r1', type: 'references', page: 4, sourceText: '[7] Vaswani et al. Attention is all you need. 2017.', zh: '[7] Vaswani 等. 注意力即一切. 2017.' },
  { id: 'n1', type: 'note', page: 1, sourceText: 'Equal contribution.', zh: '同等贡献。' },
  { id: 'x1', type: 'spreadsheet', page: 5, sourceText: 'Unknown block', zh: '未知块' },
]

test('readerRows 覆盖 9 类块,表外的 type 退化成段落且不丢块不空行', () => {
  const rows = richRows(BLOCKS)
  assert.equal(rows.length, BLOCKS.length, '一块一行,不丢块')
  assert.deepEqual(rows.map(row => row.kind),
    ['heading', 'para', 'math', 'table', 'figure', 'code', 'references', 'note', 'para'])
  assert.deepEqual(rows.map(row => row.key), BLOCKS.map(block => block.id))
  // 每行 key 唯一,渲染层的 React key 才不会撞。
  assert.equal(new Set(rows.map(row => row.key)).size, rows.length)
  // 缺省调用仍是 T16b 的六字段形状 —— 视图区之外按字段全等的既有断言靠这一条保住。
  assert.deepEqual(Object.keys(client().readerRows(BLOCKS)[0]),
    ['key', 'id', 'tag', 'text', 'raw', 'sourceText'])
  assert.deepEqual(client().readerRows(null), [])
  assert.deepEqual(client().readerRows('nope'), [])
  assert.deepEqual(richRows(null), [])
})

test('readerRows 保留 T16b 的六个字段与语义:标题分层、缺译文退回原文并标记', () => {
  const rows = richRows([
    { id: 'h1', type: 'heading', level: 1, sourceText: 'Introduction', zh: '引言' },
    { id: 'h2', type: 'heading', level: 2, sourceText: 'Method', zh: '' },
    { id: 'p1', type: 'para', sourceText: 'Hello', zh: '你好' },
    { id: 'p2', type: 'para', sourceText: 'Raw text', zh: '   ' },
  ])
  assert.deepEqual(rows.map(row => [row.key, row.id, row.tag, row.text, row.raw, row.sourceText]), [
    ['h1', 'h1', 'h3', '引言', false, 'Introduction'],
    ['h2', 'h2', 'h4', 'Method', true, 'Method'],
    ['p1', 'p1', null, '你好', false, 'Hello'],
    ['p2', 'p2', null, 'Raw text', true, 'Raw text'],
  ])
  // 缺 id 的块退回行号当 key,不出现 undefined。
  const [orphan] = richRows([{ type: 'para', sourceText: 'abc', zh: '' }])
  assert.equal(orphan.key, 'block-0')
  assert.equal(orphan.id, 'block-0')
})

test('equationSource 剥离外层包装,编号不出现在返回串里', () => {
  const { equationSource } = client()
  assert.equal(equationSource({ tex: 'a^2+b^2=c^2', tag: '4' }), '$$\na^2+b^2=c^2\n$$')
  // 不带编号时是同一个串:tag 无论有无都不进返回串。
  assert.equal(equationSource({ tex: 'x=1' }), '$$\nx=1\n$$')
  assert.equal(equationSource({ tex: 'x=1', tag: '12' }), equationSource({ tex: 'x=1' }))
  assert.equal(equationSource({ tex: 'x=1', tag: '12' }).includes('tag'), false)
  // tex 缺失 / 非字符串 / 空白一律退化成空串。
  assert.equal(equationSource(undefined), '')
  assert.equal(equationSource({}), '')
  assert.equal(equationSource({ tex: 42 }), '')
  assert.equal(equationSource({ tex: '   ' }), '')
  // math 块的载荷用它,且送给 MarkdownText 的串里没有编号。
  const [row] = richRows([{ id: 'e1', type: 'math', sourceText: '$$x^2 \\tag{9}$$', zh: '', math: { tex: 'x^2', tag: '9' } }])
  assert.equal(row.kind, 'math')
  assert.equal(row.math.tex, 'x^2')
  assert.equal(row.math.tag, '9')
  assert.equal(row.payload.markdownText, '$$\nx^2\n$$')
  assert.equal(row.payload.markdownText.includes('9'), false)
})

test('tableToGfm 裁掉 <table> 外壳并产出表头 + 分隔行 + 数据行', () => {
  const gfm = client().tableToGfm(TABLE_HTML)
  const lines = gfm.split('\n')
  assert.equal(lines.length, 3)
  assert.equal(lines[0], '| rule | $\\theta_{n}^{t}$ |')
  assert.equal(lines[1], '| --- | --- |')
  assert.equal(lines[2], '| O-Insert | describes the insert operation |')
  assert.equal(/<table>|<\/table>|<tr>|<td>/.test(gfm), false, '外壳确实被裁掉')
  // 单元格里的行内 TeX 原样留着给 KaTeX。
  assert.match(gfm, /\$\\theta_/)
  // 单行表只出表头与分隔行,不硬造一条空数据行。
  assert.equal(client().tableToGfm('<table><tr><td>a</td><td>b</td></tr></table>'), '| a | b |\n| --- | --- |')
  // 缺 </table> 的畸形输入按行剪掉尾巴,不抛错。
  assert.equal(client().tableToGfm('<table><tr><td>a</td><td>b</td></tr>'), '| a | b |\n| --- | --- |')
})

/**
 * F08:阅读器与导出用同一个栅格口径 —— 空单元格占位、合并列按逻辑列展开。
 * 这两组输入在旧实现里会静默错列/删列(见 export.test.js 的同名回归)。
 */
test('tableToGfm 保真空槽位与合并列，不把数值错列或删列(F08)', () => {
  const { tableToGfm } = client()
  assert.equal(
    tableToGfm('<table><tr><td>Model</td><td>Recall</td><td>Precision</td></tr>'
      + '<tr><td>Baseline</td><td></td><td>0.8</td></tr></table>'),
    '| Model | Recall | Precision |\n| --- | --- | --- |\n| Baseline |  | 0.8 |',
    '空单元格占位:0.8 仍在 Precision 名下',
  )
  assert.equal(
    tableToGfm('<table><tr><td rowspan="2">Model</td><td colspan="2">Scores</td></tr>'
      + '<tr><td>Recall</td><td>Precision</td></tr>'
      + '<tr><td>Baseline</td><td>0.6</td><td>0.8</td></tr></table>'),
    '| Model | Scores |  |\n| --- | --- | --- |\n|  | Recall | Precision |\n| Baseline | 0.6 | 0.8 |',
    '合并表头按逻辑列展开,数据行三列都在',
  )
  // <thead> 不能被当成单元格开头(t+h+ead>),否则整张表会错位一格。
  assert.equal(
    tableToGfm('<table><thead><tr><td>a</td><td>b</td></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'),
    '| a | b |\n| --- | --- |\n| 1 | 2 |',
    'thead/tbody 外壳不参与取格',
  )
})

test('tableToGfm 安全退化:非字符串 / 空表 / 没有行一律空串,不抛错', () => {
  const { tableToGfm } = client()
  for (const value of [undefined, null, 42, {}, [], true, '', '   ', 'no markup at all', '<table></table>', '<p>only text</p>']) {
    assert.equal(tableToGfm(value), '', `${String(value)} 转不出来时是空串`)
  }
  // 转义与实体:竖线不破表,<br> 折成 GFM 的换行。
  assert.equal(client().tableToGfm('<table><tr><td>a|b</td></tr><tr><td>x<br>y</td></tr></table>'),
    '| a\\|b |\n| --- |\n| x<br>y |')
  assert.equal(client().tableToGfm('<table><tr><td>A&amp;B</td></tr></table>'), '| A&B |\n| --- |')
})

test('visibleRows:zh 只出译文段,bi 逐段再附原文段', () => {
  const rows = richRows([
    { id: 'h1', type: 'heading', level: 1, sourceText: 'Introduction', zh: '引言' },
    { id: 'p1', type: 'para', sourceText: 'Hello', zh: '你好' },
  ])
  const { visibleRows } = client()
  assert.deepEqual(visibleRows(rows, 'zh', 'single').map(line => [line.column, line.text, line.tag]),
    [['zh', '引言', 'h3'], ['zh', '你好', null]])
  // 🔴 双语恒定原文在前（D135，用户裁定：不给顺序开关）。
  assert.deepEqual(visibleRows(rows, 'bi', 'single').map(line => [line.column, line.text]),
    [['src', 'Introduction'], ['zh', '引言'], ['src', 'Hello'], ['zh', '你好']])
  // 原文段不挂标,译文段才挂。
  const bilingual = visibleRows(rows, 'bi', 'single')
  assert.equal(bilingual[0].tag, null)
  assert.equal(bilingual[0].raw, true)
  assert.equal(bilingual[0].column, 'src')
  // 缺省与非法取值都按 zh。
  assert.equal(visibleRows(rows, undefined, 'single').length, 2)
  assert.equal(visibleRows(rows, 'en', 'single').length, 2)
  // 两段各自的 key 不撞。
  assert.equal(new Set(bilingual.map(line => line.key)).size, bilingual.length)
})

test('缺译文的段落两态下都显原文;split 布局下开关整体不生效', () => {
  const rows = richRows([
    { id: 'p1', type: 'para', sourceText: 'Untranslated text', zh: '' },
    { id: 'p2', type: 'para', sourceText: 'Hello', zh: '你好' },
  ])
  const { visibleRows } = client()
  // 缺译文:两种模式、两种布局下都出原文那一段,且标着 raw。
  for (const mode of ['zh', 'bi', undefined]) {
    for (const layout of ['single', 'split']) {
      const fallback = visibleRows(rows, mode, layout).find(line => line.id === 'p1')
      assert.equal(fallback.text, 'Untranslated text', `${mode}/${layout} 缺译文段落要显原文`)
      assert.equal(fallback.raw, true)
      assert.equal(fallback.column, 'src')
    }
  }
  // split:并排列已经逐段配好了对,本开关不生效 —— 两种取值结果逐字节一致。
  assert.deepEqual(visibleRows(rows, 'bi', 'split'), visibleRows(rows, 'zh', 'split'))
  assert.equal(visibleRows(rows, 'bi', 'split').length, 2)
  // single 下 bi 才多出原文段。
  assert.equal(visibleRows(rows, 'bi', 'single').length, 3)
  assert.deepEqual(client().visibleRows(null, 'bi', 'single'), [])
})

test('公式块不重复出两段:译文为空时它自己就是原文段', () => {
  const rows = richRows([
    { id: 'e1', type: 'math', sourceText: '$$x^2$$', zh: '', math: { tex: 'x^2' } },
    { id: 'e2', type: 'math', sourceText: '$$y^2 \\tag{2}$$', zh: 'y^2', math: { tex: 'y^2', tag: '2' } },
  ])
  const { visibleRows } = client()
  // 未译的公式:一段(原文),不是两段相同的 TeX。
  assert.deepEqual(visibleRows(rows, 'bi', 'single').filter(line => line.id === 'e1').map(line => [line.column, line.text]),
    [['src', 'x^2']])
  // 已译的公式:bi 下仍是两段,但 D135 起**原文在上**。
  assert.deepEqual(visibleRows(rows, 'bi', 'single').filter(line => line.id === 'e2').map(line => [line.column, line.text]),
    [['src', 'y^2'], ['zh', 'y^2']])
  assert.equal(visibleRows(rows, 'zh', 'single').length, 2)
})

test('inlineRefs 只对本篇真实存在的编号产出行内标记', () => {
  const { inlineRefs } = client()
  const known = { refs: new Set(['7']), eqs: new Set(['4']) }
  assert.deepEqual(inlineRefs('See [7] for details.', known), [
    { type: 'text', text: 'See ' },
    { type: 'ref', value: '7' },
    { type: 'text', text: ' for details.' },
  ])
  assert.deepEqual(inlineRefs('Eq. 4 holds.', known), [
    { type: 'eq', value: '4' },
    { type: 'text', text: ' holds.' },
  ])
  // 三种写法都认。
  for (const text of ['式 (4)', 'Equation (4)', 'Eq. 4', 'Equations 4', 'Eqs. (4)']) {
    assert.deepEqual(inlineRefs(text, known), [{ type: 'eq', value: '4' }], text)
  }
  // 编号不在集合里、或集合为空 → 全段纯文本,一个标记都不产出。
  const plain = 'See [9] and Eq. (99).'
  assert.deepEqual(inlineRefs(plain, known), [{ type: 'text', text: plain }])
  assert.deepEqual(inlineRefs(plain, { refs: new Set(), eqs: new Set() }), [{ type: 'text', text: plain }])
  assert.deepEqual(inlineRefs(plain, undefined), [{ type: 'text', text: plain }])
  assert.deepEqual(inlineRefs('', known), [])
  assert.deepEqual(inlineRefs(null, known), [])
  // 标记与文字混排的顺序保持原文顺序。
  assert.deepEqual(inlineRefs('[7] then Eq. 4 then [7]', known).map(part => part.type),
    ['ref', 'text', 'eq', 'text', 'ref'])
})

test('readerRows 把内联标记挂到该块上,编号只认本篇真实存在的那几个', () => {
  const rows = richRows(BLOCKS)
  const para = rows.find(row => row.id === 'p1')
  assert.deepEqual(para.inline.parts.map(part => part.type), ['text', 'ref', 'text', 'eq', 'text'])
  assert.deepEqual(para.inline.parts.filter(part => part.type !== 'text').map(part => part.value), ['7', '4'])
  // 表外的未知 type 走段落口径,不抛错。
  assert.equal(rows.find(row => row.id === 'x1').kind, 'para')
  assert.equal(rows.find(row => row.id === 'x1').text, '未知块')
  // 引用编号只来自参考文献块开头的 [n] —— 那一块自己不带标记位。
  const [reference] = richRows([{ id: 'r1', type: 'references', sourceText: '[7] Vaswani 2017.', zh: '' }])
  assert.deepEqual(reference.inline, { parts: [], source: '' })
})

test('渲染行带齐渲染载荷:表格转 GFM、代码原样、图块给图源与图注', () => {
  const rows = richRows(BLOCKS)
  const table = rows.find(row => row.id === 't1')
  assert.equal(table.payload.markdown, true)
  assert.match(table.payload.text, /^\| rule \| \$\\theta_/)
  assert.equal(table.payload.html, TABLE_HTML)

  const code = rows.find(row => row.id === 'c1')
  assert.equal(code.payload.text, '```txt\nlet x = 1\n```')

  const figure = rows.find(row => row.id === 'f1')
  assert.equal(figure.payload.raw, true, '图注是纯文本')
  assert.equal(figure.payload.imagePath, 'images/abc.jpg')
  assert.equal(figure.payload.src, '</api/dsh-paper/analysis-asset?documentId=f1&path=images/abc.jpg>')

  const heading = rows.find(row => row.id === 'h1')
  assert.equal(heading.payload.markdown, true)
  assert.equal(heading.payload.text, 'Introduction')
})

test('/reader 说到的每一种块都能渲染成一行,且每行的主文本非空', () => {
  const rows = richRows(BLOCKS)
  for (const row of rows) {
    const text = row.kind === 'figure' ? String(row.payload?.caption ?? row.sourceText) : String(row.text ?? '')
    assert.notEqual(String(text).length, 0, `${row.id} 渲染成空行了`)
  }
  // 空段落块不丢:它至少占住自己那一行(渲染层据此保住块标记的对齐)。
  const [empty] = richRows([{ id: 'p0', type: 'para', sourceText: '', zh: '' }])
  assert.equal(empty.key, 'p0')
  assert.equal(empty.text, '')
})

/**
 * 空块折叠（D153）：屏上什么也画不出来的行不进正文。
 *
 * 判据必须是「**任何一路渲染都出不来内容**」，不能只看 `text`。实测那篇 ACL 论文里
 * 31 个空 sourceText 的块中，有 2 个代码块（正文在 html 围栏里）与 1 个图块（正文是图片，
 * 图注为空数组）——**它们有内容**，只按 text 判会把它们一起折掉，卷面上直接少一段代码和一张图。
 */
test('blankReaderRow:只看 text 会误折有内容的代码块与图块（实测踩过）', () => {
  const { blankReaderRow } = client()
  // 空段落、空表格：任何一路都出不来内容 → 折。
  for (const block of [
    { id: 'p0', type: 'para', sourceText: '', zh: '' },
    { id: 't0', type: 'table', sourceText: '', zh: '', table_caption: [''] },
  ]) {
    assert.equal(blankReaderRow(richRows([block])[0]), true, `${block.id} 应当被折叠`)
  }
  // 代码块：sourceText 为空，但 payload.markdownText 是围栏代码 → **不能折**。
  const [code] = richRows([{ id: 'c0', type: 'code', sourceText: '', zh: '', html: '\`\`\`txt\nSummary & Ideas\n\`\`\`' }])
  assert.equal(code.text !== '' || code.payload?.markdownText !== '', true, '前置条件：代码块的渲染文本不为空')
  assert.equal(blankReaderRow(code), false, '有围栏代码的块不能被折叠')
  // 图块：sourceText 为空、图注也为空，但 imagePath 指向真实图片 → **不能折**。
  const [figure] = richRows([{ id: 'f0', type: 'figure', sourceText: '', zh: '', imagePath: 'images/a.jpg' }])
  assert.equal(figure.payload?.imagePath, 'images/a.jpg', '前置条件：图块带着图源')
  assert.equal(blankReaderRow(figure), false, '有图源的块不能被折叠')
  // 有文本的行照常不折；非对象/空值按"画不出东西"处理，不抛错。
  assert.equal(blankReaderRow(richRows([{ id: 'p1', type: 'para', sourceText: 'hi', zh: '你好' }])[0]), false)
  assert.equal(blankReaderRow(null), true)
  assert.equal(blankReaderRow(undefined), true)
})

test('客户端半从壳的模块表取 MarkdownText,而不是自带一份渲染实现', () => {
  const { required } = bundle()
  assert.deepEqual(required, ['react', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-model-selection/client'],
    '客户端半只该 require 这几个共享模块：第三个是「模型」那一格的宿主选择器（D216）')
})

test('纯函数:同输入同输出,不读全局、不看时钟、不改入参', () => {
  const blocks = [
    { id: 'p1', type: 'para', sourceText: 'See [7] and Eq. (4).', zh: '见 [7]。' },
    { id: 't1', type: 'table', sourceText: 'Table 1', zh: '', html: TABLE_HTML },
    { id: 'e1', type: 'math', sourceText: '$$x^2 \\tag{4}$$', zh: '', math: { tex: 'x^2', tag: '4' } },
  ]
  const snapshot = JSON.stringify(blocks)
  const first = richRows(blocks)
  assert.deepEqual(richRows(blocks), first, '同输入同输出')
  assert.equal(JSON.stringify(blocks), snapshot, '不改入参')
  const known = JSON.parse(JSON.stringify({ refs: ['7'], eqs: ['4'] }))
  assert.deepEqual(client().inlineRefs('See [7] and Eq. (4).', { refs: new Set(known.refs), eqs: new Set(known.eqs) }),
    client().inlineRefs('See [7] and Eq. (4).', { refs: new Set(known.refs), eqs: new Set(known.eqs) }))
  assert.equal(client().tableToGfm(TABLE_HTML), client().tableToGfm(TABLE_HTML))
  assert.equal(client().equationSource({ tex: 'x' }), client().equationSource({ tex: 'x' }))
  // 两次调用之间不共享可变状态:先跑一趟带编号的,再跑不带编号的,结果不受前一次影响。
  assert.deepEqual(client().inlineRefs('Eq. 4', { refs: new Set(), eqs: new Set(['4']) }), [{ type: 'eq', value: '4' }])
  assert.deepEqual(client().inlineRefs('Eq. 4', { refs: new Set(), eqs: new Set() }), [{ type: 'text', text: 'Eq. 4' }])
  assert.deepEqual(client().inlineRefs('Eq. 4', { refs: new Set(), eqs: new Set(['4']) }), [{ type: 'eq', value: '4' }])
})

// 🔴 这条钉的是**视图区**真的把行交给宿主自带的 MarkdownText,而不是自己画的 ——
// 它是本任务换掉自绘渲染器的全部理由。labels / variant 必须**按引用**传模块级常量
// (每次新建 identity 会丢掉 MarkdownText 自己的流式缓存),原文列也必须走 MarkdownText。
test('阅读器正文渲染成 MarkdownText,而不是自己画的', async t => {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client: loaded } = loadClient(React, primitives)
  const A = 'a'.repeat(64)
  // /state 喂一篇论文,/reader 喂两块:一块已译、一块没译(没译的那块走原文列)。
  const previousFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const path = String(url).slice('/api/dsh-paper'.length).split('?')[0]
    const body = path === '/reader'
      ? {
        document: { id: A, pdfName: 'ax.pdf' },
        blocks: [
          { id: 'h1', type: 'heading', level: 1, page: 1, sourceText: 'See [7] and Eq. (4).', zh: '见 [7] 与式 (4)。' },
          { id: 'p2', type: 'para', page: 1, sourceText: 'Raw body', zh: '' },
        ],
        stats: {},
      }
      : {
        documents: [{ id: A, pdfName: 'ax.pdf', pdfPath: 'C:\\p\\ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md', available: true, outlineText: '- x' }],
        jobs: [],
        selection: { desired: [], delivered: [], deliveredUnavailable: [] },
        progress: { total: 1, finished: 1, running: 0, pending: 0, blocked: 0, percent: 100 },
        queue: { pending: 0, running: 0 },
        mineru: { configured: true },
      }
    return { ok: true, status: 200, json: async () => body }
  }
  // 🔴 恢复原值而**不是**删掉：同进程跑别的测试文件时，删掉 fetch 会让需要网络门的用例
  // 在建服务那一步就抛 `fetch is not defined`（一次组合运行 14 条用例因此全红）。
  t.after(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  let Panel
  loaded.apply({
    effect(setup) { return setup() },
    sidebarRight: { registerCloseHandler() { return () => {} } },
    sidebarRightTabs: { register() { return () => {} } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        // 右栏有两个 tab 正文（译文 / 解析）：只认译文那个 key，否则会被后注册的顶掉。
        if (value.name === 'sidebar.right.pane.tab' && value.key === 'dsh-paper') Panel = component
        return () => {}
      },
    },
  })
  // Node 没有 ResizeObserver:量宽度这条路径靠替身跑(与 reader-view.test.js 同法)。
  class FakeResizeObserver {
    constructor(emit) { this.emit = emit; this.disconnected = false }
    observe(node) { this.node = node; return undefined }
    disconnect() { this.disconnected = true }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  t.after(() => { delete globalThis.ResizeObserver })
  const props = { sessionId: 'session-render', useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined), useTabInfo: () => ({ sidebar: { expanded: true } }) }
  const render = () => React.render(Panel, props)
  const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
  const cards = tree => main(tree).children.filter(Boolean).filter(child => child.props?.['data-paper-id'])
  // 走真实表单链路种进论文(addPdfThroughForm 的做法):onChange 之后再取一次按钮 —— 
  // 替身的闭包是每次渲染新建的,不重新取就还是空 path 的那一个。
  await seedPaper(render, 'C:\\p\\seed.pdf')
  const card = cards(render()).find(item => item.props['data-paper-id'] === A)
  await card.children[1].children.filter(Boolean).find(button => String(button.children[0]) === '阅读').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  const section = main(render()).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')
  // 量一个双栏宽度,让原文列也渲染出来(否则单栏下它不在树上)。
  const layoutNode = section.children.filter(Boolean).find(child => child?.props?.className === 'paper-reader-layout')
  layoutNode.props.ref({ getBoundingClientRect: () => ({ width: 1200 }) })
  const seen = []
  const walk = node => {
    if (node === null || typeof node !== 'object') return
    if (node.type === primitives.MarkdownText) seen.push(node.props)
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child)
  }
  walk(main(render()).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader'))
  assert.ok(seen.length > 0, '阅读器正文必须真的渲染成 MarkdownText,而不是自己画的')
  assert.ok(seen.map(prop => String(prop.text)).includes('见 [7] 与式 (4)。'), '译文走 MarkdownText')
  // D135：原文列（并排）退役 —— 原文在「双语」档里逐段出现（顺序断言见 reader-view 的双语用例）。
  assert.equal(seen[0].variant, 'body', 'variant 用模块级档位')
  assert.equal(seen[0].labels.code.copyLabel, '复制代码', 'labels 是模块级那份')
  // 🔴 labels 必须**按引用**传:每次新建 identity 会丢掉 MarkdownText 自己的流式缓存。
  assert.ok(seen.every(prop => prop.labels === loaded.MARKDOWN_LABELS), 'labels 按引用传模块级常量')
  assert.ok(seen.every(prop => prop.variant === loaded.MARKDOWN_VARIANT), 'variant 按引用传模块级常量')
  assert.equal(typeof seen[0].pathImages?.resolve, 'function', 'pathImages 带着图片重写')
  assert.equal(loaded.readerRows(BLOCKS)[0] && Object.keys(loaded.readerRows(BLOCKS)[0]).join(','), 'key,id,tag,text,raw,sourceText')
})

// 🔴 双栏对齐:T18 曾用 visibleRows 的 column 筛两列,没译的段落只产出 'src' 一条,
// 于是译文列整段消失、其后全部相对原文上移。按块一一对应地产出两列才能对上。
test('splitLines 双栏按块一一对应,缺译文的段落在译文列退回原文', () => {
  const { zh, src } = client().splitLines(richRows([
    { id: 'b1', type: 'para', page: 1, sourceText: 'One', zh: '一' },
    { id: 'b2', type: 'para', page: 1, sourceText: 'Two', zh: '' },
  ]))
  assert.deepEqual(zh.map(line => line.id), ['b1', 'b2'], '译文列每块一条')
  assert.deepEqual(src.map(line => line.id), ['b1', 'b2'], '原文列每块一条')
  assert.equal(zh[1].text, 'Two', '缺译文的段在译文列退回原文')
  assert.equal(zh[1].raw, true)
  assert.equal(zh[1].column, 'zh')
  assert.equal(src[1].column, 'src')
  assert.deepEqual(client().splitLines(null), { zh: [], src: [] }, '非数组入参不抛错')
})

// 🔴 用户截图报过:单栏「双语」档里同一张图**上下各出现一次**。根因是图块在这一档里出
// **两条行**(原文段 + 译文段),两条都画图就是同一张图连着两份。图只跟着译文段走 ——
// 与「标挂在译文段上」同一口径。并排布局两列各画一份是**对的**(它们本来就左右对照)。
test('图块在单栏双语档里只画一次:原文段不画图,并排布局两列各画一份', () => {
  const rows = richRows([
    { id: 'f1', type: 'figure', page: 2, sourceText: 'Figure 1', zh: '图 1', caption: 'Figure 1', imagePath: 'images/abc.jpg' },
  ])
  const { visibleRows, splitLines } = client()
  // 双语:原文段在上、译文段在下,图只挂在**译文段**那一行上。
  assert.deepEqual(visibleRows(rows, 'bi', 'single').map(line => [line.column, line.text, line.drawFigure]),
    [['src', 'Figure 1', false], ['zh', '图 1', true]])
  // 译文档只出一条,它当然画图。
  assert.deepEqual(visibleRows(rows, 'zh', 'single').map(line => [line.column, line.drawFigure]),
    [['zh', true]])
  // 并排:两列是左右对照的两份,各画一份是对的 —— 两列都保持画图。
  const columns = splitLines(rows)
  assert.deepEqual([...columns.src, ...columns.zh].map(line => [line.column, line.drawFigure]),
    [['src', true], ['zh', true]])
  // 非图块的行照旧出两条、文字一条不少。drawFigure 在它们身上**没有作用面**（渲染层只在
  // payload.raw === true 的图块分支里读它），所以这里只钉住正文没被这条改动碰掉。
  const paras = richRows([{ id: 'p1', type: 'para', sourceText: 'Hello', zh: '你好' }])
  assert.deepEqual(visibleRows(paras, 'bi', 'single').map(line => [line.column, line.text]),
    [['src', 'Hello'], ['zh', '你好']])
})

/**
 * 视图区那一层的回归:上面那条只钉住 visibleRows 给出的 drawFigure 字段,真正决定画不画图的
 * 是 readerBlockNode 里那个判断。把整棵树渲染出来数图 —— 一条断言同时覆盖「字段传对了」与
 * 「渲染层真的照着它做了」,拆掉任何一半都会红。
 */
test('单栏双语档渲染出来只有一张图(渲染层真的照着 drawFigure 做)', async t => {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client: loaded } = loadClient(React, primitives)
  const A = 'a'.repeat(64)
  // 视图档位从 localStorage 读:置成「双语」才会让图块出两条行 —— 缺省是「译文」,那条路本来就不重复。
  const store = new Map([['dsh-paper:reader-pane', JSON.stringify({ pane: 'bi' })]])
  const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: key => (store.has(key) ? store.get(key) : null), setItem: (key, value) => { store.set(key, String(value)) } },
  })
  t.after(() => {
    if (real === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', real)
  })
  const previousFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const path = String(url).slice('/api/dsh-paper'.length).split('?')[0]
    const body = path === '/reader'
      ? {
        document: { id: A, pdfName: 'ax.pdf' },
        blocks: [
          { id: 'f1', type: 'figure', page: 2, sourceText: 'Figure 1: Pipeline.', zh: '图 1:流程。', caption: 'Figure 1: Pipeline.', imagePath: 'images/abc.jpg' },
          { id: 'p2', type: 'para', page: 2, sourceText: 'Raw body', zh: '正文' },
        ],
        stats: {},
      }
      : {
        documents: [{ id: A, pdfName: 'ax.pdf', pdfPath: 'C:\\p\\ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md', available: true, outlineText: '- x' }],
        jobs: [],
        selection: { desired: [], delivered: [], deliveredUnavailable: [] },
        progress: { total: 1, finished: 1, running: 0, pending: 0, blocked: 0, percent: 100 },
        queue: { pending: 0, running: 0 },
        mineru: { configured: true },
      }
    return { ok: true, status: 200, json: async () => body }
  }
  // 🔴 恢复原值而**不是**删掉：同进程跑别的测试文件时，删掉 fetch 会让需要网络门的用例
  // 在建服务那一步就抛 `fetch is not defined`（一次组合运行 14 条用例因此全红）。
  t.after(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  let Panel
  loaded.apply({
    effect(setup) { return setup() },
    sidebarRight: { registerCloseHandler() { return () => {} } },
    sidebarRightTabs: { register() { return () => {} } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        if (value.name === 'sidebar.right.pane.tab' && value.key === 'dsh-paper') Panel = component
        return () => {}
      },
    },
  })
  class FakeResizeObserver {
    constructor(emit) { this.emit = emit; this.disconnected = false }
    observe(node) { this.node = node; return undefined }
    disconnect() { this.disconnected = true }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  t.after(() => { delete globalThis.ResizeObserver })
  const props = { sessionId: 'session-figure', useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined), useTabInfo: () => ({ sidebar: { expanded: true } }) }
  const render = () => React.render(Panel, props)
  const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
  const cards = tree => main(tree).children.filter(Boolean).filter(child => child.props?.['data-paper-id'])
  await seedPaper(render, 'C:\\p\\seed-figure.pdf')
  const card = cards(render()).find(item => item.props['data-paper-id'] === A)
  await card.children[1].children.filter(Boolean).find(button => String(button.children[0]) === '阅读').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  // 🔴 **不**去量宽度:缺省宽度 0 → readerLayout 给 single,正是用户截图里那一档。
  const section = main(render()).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')
  assert.ok(section, '阅读页要打开')
  const images = []
  const texts = []
  const walk = node => {
    if (node === null || typeof node !== 'object') return
    if (node.props?.className === 'paper-reader-figure-image') images.push(node.props)
    if (node.type === primitives.MarkdownText) texts.push(String(node.props?.text ?? ''))
    // 图块走的是 raw 分支:图注是**纯文本子节点**,不经过 MarkdownText,得单独收。
    for (const child of Array.isArray(node.children) ? node.children : []) {
      if (typeof child === 'string') texts.push(child)
      walk(child)
    }
  }
  walk(section)
  assert.equal(images.length, 1, '同一张图只画一次 —— 两条行各画一份就是用户报的重复')
  assert.equal(images[0].src, '/api/dsh-paper/analysis-asset?documentId=' + A + '&path=images/abc.jpg')
  // 图少画一张,但两段文字一段都不能少。
  assert.ok(texts.includes('Figure 1: Pipeline.'), '原文段还在')
  assert.ok(texts.includes('图 1:流程。'), '译文段还在')
})

/**
 * 图注里的行内公式必须真的交给渲染器（用户截图报「LaTeX 不渲染」）。
 *
 * 图注是**纯文本块**：整段过 Markdown 会让 `Figure 3 * p<0.05` 的星号变成斜体、
 * 下划线变成强调。但图注里确实夹着公式 —— 实测 STITCH 的 Figure 2 图注原文是
 * `Thematic Scope $( \sigma _ { t } ) .$`，整段字面显示出来就是一屏 LaTeX 源码。
 * 修法是按公式边界切开：公式段送进 MarkdownText，文字段照旧纯文本。
 */
test('captionPieces：图注按公式边界切开，没有公式时整段一片', () => {
  const pieces = client().captionPieces('Thematic Scope $( \\sigma _ { t } ) .$ guides it.')
  assert.equal(pieces.length, 3, '公式两侧各一段文字')
  assert.equal(pieces[0].math, false)
  assert.equal(pieces[1].math, true)
  assert.equal(pieces[1].text, '$( \\sigma _ { t } ) .$', '公式段要原样交给渲染器，不能改写')
  assert.equal(pieces[2].text, ' guides it.')
  // 没有任何公式时只有一片，且是纯文本 —— 图注的强调解析口径不变。
  assert.deepEqual(client().captionPieces('Figure 3 * p<0.05'), [{ text: 'Figure 3 * p<0.05', math: false }])
  // 非字符串按空串处理，不抛错。
  assert.deepEqual(client().captionPieces(null), [{ text: '', math: false }])
})

/**
 * 端到端一条：图注里的公式真的以 MarkdownText 节点出现，而不是字面文本（用户截图报的那一幕）。
 *
 * 与上面那条共用同一套挂载骨架，只是图注换成**真实论文的原文**：STITCH 的 Figure 2
 * 图注写着 `Thematic Scope $( \sigma _ { t } ) .$`，星号段落也一并放进去，确认
 * 「公式进渲染器」与「图注不做强调解析」两件事同时成立。
 */
test('图注里的公式进 MarkdownText，星号仍按纯文本显示（端到端）', async t => {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client: loaded } = loadClient(React, primitives)
  const A = 'b'.repeat(64)
  const CAPTION = 'Figure 2: Overview of STITCH. Thematic Scope $( \\sigma _ { t } ) .$ and Figure 3 * p<0.05'
  const previousFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const path = String(url).slice('/api/dsh-paper'.length).split('?')[0]
    const body = path === '/reader'
      ? {
        document: { id: A, pdfName: 'stitch.pdf' },
        blocks: [{ id: 'f1', type: 'figure', page: 4, sourceText: CAPTION, zh: '', caption: CAPTION, imagePath: 'images/fig2.jpg' }],
        stats: {},
      }
      : {
        documents: [{ id: A, pdfName: 'stitch.pdf', pdfPath: 'C:\\p\\stitch.pdf', markdownPath: 'C:\\p\\analysis\\stitch.md', available: true, outlineText: '- x' }],
        jobs: [],
        selection: { desired: [], delivered: [], deliveredUnavailable: [] },
        progress: { total: 1, finished: 1, running: 0, pending: 0, blocked: 0, percent: 100 },
        queue: { pending: 0, running: 0 },
        mineru: { configured: true },
      }
    return { ok: true, status: 200, json: async () => body }
  }
  // 🔴 恢复原值而**不是**删掉：同进程跑别的测试文件时，删掉 fetch 会让需要网络门的用例
  // 在建服务那一步就抛 `fetch is not defined`（一次组合运行 14 条用例因此全红）。
  t.after(() => {
    if (previousFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = previousFetch
  })
  let Panel
  loaded.apply({
    effect(setup) { return setup() },
    sidebarRight: { registerCloseHandler() { return () => {} } },
    sidebarRightTabs: { register() { return () => {} } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        if (value.name === 'sidebar.right.pane.tab' && value.key === 'dsh-paper') Panel = component
        return () => {}
      },
    },
  })
  globalThis.ResizeObserver = class { observe() { return undefined } disconnect() {} }
  t.after(() => { delete globalThis.ResizeObserver })
  const props = { sessionId: 'session-caption-math', useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined), useTabInfo: () => ({ sidebar: { expanded: true } }) }
  const render = () => React.render(Panel, props)
  const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
  const cards = tree => main(tree).children.filter(Boolean).filter(child => child.props?.['data-paper-id'])
  await seedPaper(render, 'C:\\p\\seed-stitch.pdf')
  const card = cards(render()).find(item => item.props['data-paper-id'] === A)
  await card.children[1].children.filter(Boolean).find(button => String(button.children[0]) === '阅读').props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  const section = main(render()).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')
  assert.ok(section, '阅读页要打开')
  const rendered = []
  const literals = []
  const walk = node => {
    if (node === null || typeof node !== 'object') return
    if (node.type === primitives.MarkdownText) rendered.push(String(node.props?.text ?? ''))
    for (const child of Array.isArray(node.children) ? node.children : []) {
      if (typeof child === 'string') literals.push(child)
      walk(child)
    }
  }
  walk(section)
  assert.ok(rendered.some(text => text.includes('\\sigma _ { t }')), '公式段必须进渲染器：' + JSON.stringify(rendered))
  assert.ok(!rendered.some(text => text.includes('p<0.05')), '星号那段不得整体丢进渲染器：' + JSON.stringify(rendered))
  assert.ok(literals.some(text => text.includes('p<0.05')), '星号那段按纯文本显示：' + JSON.stringify(literals))
})




