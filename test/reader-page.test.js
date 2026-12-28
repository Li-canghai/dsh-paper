/**
 * 原页与代码块兜底(T18)。
 *
 * 两件事必须钉住:
 *   1. code 块的正文不一定带围栏 —— blocks.js 的 ASSET_KEYS.code.html 取的是 MinerU 的
 *      code_body,跨 78 篇实测 251 个 code 块里 42 个(16.7%)是带 HTML 外壳的原文。不补
 *      围栏,内容里的 ## 会被 GFM 当标题、| 被当表格、* 被当强调。
 *   2. bbox 是 0–1000 归一化坐标(纵轴最大值 983,PDF 点的 A4 页高只有 842pt,到不了),
 *      换算成百分比后与图片渲染宽度无关。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReactStub, loadClient } from './helpers.mjs'

const client = () => loadClient(createReactStub()).client

/** 实测样本:MinerU 的 mineru-algorithm 外壳 + 会被 GFM 误吃的正文。 */
const RAW_ALGORITHM = [
  '<div class="mineru-algorithm" style="white-space: pre-wrap; font-family:monospace;">',
  'Algorithm 1: Two-phase computation for block n',
  'Input: a batch of blocks',
  'a &gt; 1 and b &lt; 2',
  '## Response',
  '| a | b |',
  '</div>',
].join('\n')

test('codeSource:已是围栏的原样返回,不套第二层', () => {
  const { codeSource } = client()
  const fenced = '```js\nlet x = 1\n```'
  assert.equal(codeSource(fenced), fenced, '原样返回' )
  assert.equal(codeSource(fenced.split('\n')[0] + '\n'), fenced.split('\n')[0] + '\n', '开头就是围栏的行也原样')
  // 行首(最多三个空格)三个及以上反引号才算围栏;行内反引号不是围栏,要兜底。
  assert.equal(codeSource('  ```js\nx\n```'), '  ```js\nx\n```', '行首三个空格内的围栏算围栏')
  // trim 之后行首空格就没了,所以缩进围栏也算围栏 —— 这不是 bug,是"原样返回"的同一个口径。
  assert.equal(codeSource('    ```js\nx\n```'), '    ```js\nx\n```', 'trim 后缩进围栏同样算围栏')
  assert.notEqual(codeSource('use ``` inline'), 'use ``` inline', '行内反引号不是围栏')
  assert.equal(codeSource('~~~\nx\n~~~'), '~~~\nx\n~~~', '波浪号围栏同样是围栏')
})

test('codeSource:真实样本剥壳后 ## Response 落在围栏内部', () => {
  const out = client().codeSource(RAW_ALGORITHM)
  assert.ok(out.startsWith('```'), '补了围栏')
  assert.ok(out.endsWith('```'), '围栏闭合')
  assert.ok(out.includes('## Response'), '内容没被吃掉')
  // ## Response 必须在围栏内部:它在围栏之后、闭围栏之前。
  const openAt = out.indexOf('```')
  const closeAt = out.lastIndexOf('```')
  assert.ok(out.indexOf('## Response') > openAt && out.indexOf('## Response') < closeAt,
    '## Response 落在围栏内部,不会被 GFM 当成 h2')
  assert.ok(out.includes('Algorithm 1: Two-phase computation'), '外壳剥掉了')
  assert.ok(!out.includes('<div'), 'HTML 外壳不残留')
  assert.ok(!out.includes('</div>'), '闭外壳不残留')
})

test('codeSource:HTML 实体还原(a &gt; 1 不能显示成 a &gt; 1)', () => {
  const out = client().codeSource(RAW_ALGORITHM)
  assert.ok(out.includes('a > 1 and b < 2'), '实体还原成字符')
  assert.ok(!out.includes('&gt;'), '&gt; 不残留')
  assert.ok(!out.includes('&lt;'), '&lt; 不残留')
  // 逐个实体的口径(与 tableCellText 同一套):都放在外壳里,剥壳时才还原。
  for (const [input, expected] of [
    ['&amp;', '&'], ['&quot;', '"'], ['&#39;', "'"], ['&apos;', "'"], ['&nbsp;', ' '],
    ['&lt;', '<'], ['&gt;', '>'],
    // &nbsp; 还原成空格后被 trim 掉,所以单独看是空串 —— 代码块只有一个空格确实不值得围。
  ]) {
    const out = client().codeSource('<div>' + input + '</div>')
    const want = expected.trim() === '' ? '' : '```txt\n' + expected + '\n```'
    assert.equal(out, want, input)
  }
  // 没有外壳也可能带实体:MinerU 会把它输出的正文整体 HTML 转义。所以实体还原不要求
  // 先有外壳 —— 已围栏的正文是另一条路(原样返回,不解)。
  assert.equal(client().codeSource('a &amp; b'), '```txt\na & b\n```', '裸文本也还原实体')
  assert.equal(client().codeSource('```txt\na &amp; b\n```'), '```txt\na &amp; b\n```', '已围栏的原样返回,不解实体')})

test('codeSource:正向非空 —— 不静默退化成空串', () => {
  // T17a 的 tableToGfm 第一版闭标签写错,对所有输入都静默返回空串也不抛错。
  // 这类函数没有正向断言根本发现不了,所以这里逐条钉非空。
  const { codeSource } = client()
  for (const [name, value] of [
    ['真实样本', RAW_ALGORITHM],
    ['裸外壳', '<div>\nplain\n</div>'],
    ['pre 外壳', '<pre>\nx = 1\n</pre>'],
    ['裸正文', 'let x = 1'],
    ['已围栏', '```txt\nlet x = 1\n```'],
    ['波浪号围栏', '~~~\nlet x = 1\n~~~'],
  ]) {
    assert.notEqual(codeSource(value).length, 0, `${name} 不该是空串`)
  }
  assert.equal(codeSource('let x = 1'), '```txt\nlet x = 1\n```', '裸正文补三反引号 + txt')
})

test('codeSource:内容里的反引号串更长时,围栏必须比它长', () => {
  // CommonMark:闭围栏不比开围栏长就会被提前闭合,后面的内容整段漏出代码块。
  const inner = 'let a = 1\nlet b = 2'
  const three = client().codeSource('```' + '\n' + inner + '\n' + '```')
  assert.equal(three.split('\n')[0], '```', '三反引号原样')
  const four = client().codeSource('````\n' + inner + '\n````')
  assert.equal(four.split('\n')[0], '````', '四反引号原样')
  // 未围栏但内容里有反引号串:补出来的围栏要长过它。
  const nested = client().codeSource('<div>let x = ```a```</div>')
  assert.ok(nested.split('\n')[0].length > 3, '围栏长过内容里的三反引号')
  assert.ok(nested.includes('let x = ```a```'), '内容完整')
  // 五反引号的内容要配更长的围栏。
  const five = client().codeSource('`````\n' + inner + '\n`````')
  assert.equal(five.split('\n')[0], '`````', '五反引号同样原样返回')
})

test('codeSource:非字符串 / 空串 / 剥完壳什么都没有 → 空串,不抛错', () => {
  const { codeSource } = client()
  for (const value of [undefined, null, 42, {}, [], true, '', '   ', '\n\t \n']) {
    assert.equal(codeSource(value), '', `${String(value)} 是空串`)
  }
  assert.equal(codeSource('<div></div>'), '', '剥完壳是空的')
  assert.equal(codeSource('<div>   </div>'), '', '剥完壳只有空白')
  // 只有开外壳、没有闭外壳:不是外壳,按正文兜底(总比把整段吃掉好)。
  assert.equal(codeSource('<div class="x">'), '```txt\n<div class="x">\n```', '开外壳不配闭外壳不剥')
  assert.equal(codeSource('</div>\nx'), '```txt\n</div>\nx\n```', '闭外壳不配开外壳不剥')
  assert.equal(codeSource('text</div>'), '```txt\ntext</div>\n```', '只有闭外壳不剥,按正文兜底')
})

test('codeSource:readerRows 把 code 块的正文过一遍,围栏坏的表也不会漏出代码块', () => {
  const { readerRows } = client()
  const [row] = readerRows([{ id: 'c1', type: 'code', page: 1, sourceText: 'Listing 1', html: RAW_ALGORITHM }], { render: true })
  assert.equal(row.payload.markdown, true, 'code 块的正文按 Markdown 走')
  assert.ok(row.payload.markdownText.startsWith('```'), '载荷是围栏后的 Markdown')
  assert.ok(row.payload.markdownText.includes('## Response'), '## Response 在围栏里')
  // 围栏坏到补不出来时才退化成段落口径,不渲染半个代码块。
  const [fallback] = readerRows([{ id: 'c2', type: 'code', page: 1, sourceText: 'Listing 2', html: '<div></div>' }], { render: true })
  assert.equal(fallback.payload.markdown, false, '补不出围栏退回非 Markdown')
  assert.equal(fallback.payload.text, 'Listing 2', '退回块的显示文本')
})

test('bboxStyle:0–1000 归一化坐标 → 百分比,逐字段一致', () => {
  const { bboxStyle } = client()
  assert.deepEqual(bboxStyle([171, 99, 718, 138]), { left: '17.1%', top: '9.9%', width: '54.7%', height: '3.9%' })
  assert.deepEqual(bboxStyle([0, 0, 1000, 1000]), { left: '0%', top: '0%', width: '100%', height: '100%' })
  // 归一化坐标与渲染宽度无关:同一份 bbox 对任何 width variant 都成立。
  const style = bboxStyle([100, 200, 300, 400])
  assert.deepEqual(style, { left: '10%', top: '20%', width: '20%', height: '20%' })
})

test('bboxStyle:认不出的一律 null,不编造坐标', () => {
  const { bboxStyle } = client()
  for (const value of [undefined, null, 42, {}, 'x', [1, 2], [1, 2, 3], [1, 2, 3, 4, 5], [],
    [1, 2, '3', 4], [null, 2, 3, 4], [1, 2, NaN, 4], [1, 2, Infinity, 4]]) {
    assert.equal(bboxStyle(value), null, `${JSON.stringify(value)} 是 null`)
  }
  assert.equal(bboxStyle([30, 40, 10, 20]), null, '左上右下反了不猜,直接不画')
})

test('assetImageUrl / pageImageUrl:查询串逐段 encode,documentId 跟着本篇走', () => {
  const { assetImageUrl, pageImageUrl } = client()
  assert.equal(assetImageUrl('doc-1', 'images/a.jpg'), '/api/dsh-paper/analysis-asset?documentId=doc-1&path=images/a.jpg')
  assert.equal(assetImageUrl('doc-1', ''), '', '没有图就是空串,不拼半个请求')
  assert.equal(assetImageUrl('doc-1', 42), '', '非字符串不猜')
  // 结果目录内的相对路径可能是子目录 / 带空格:逐段 encode,斜杠不编码。
  assert.equal(assetImageUrl('doc 1', 'images/sub dir/a b.jpg'), '/api/dsh-paper/analysis-asset?documentId=doc%201&path=images/sub%20dir/a%20b.jpg')
  // 只认结果目录内的相对路径:带协议 / 盘符 / 反斜杠 / 越出目录的一律空串。
  for (const bad of ['http://example.com/x.png', 'https://e/x.png', 'file:///c/x.png', 'data:image/png;base64,xx',
    'C:\\p\\a.jpg', '\\\\srv\\a.jpg', '/abs/a.jpg', '../a.jpg', 'images/../../a.jpg', './a.jpg', ' ']) {
    assert.equal(assetImageUrl('doc-1', bad), '', `${bad} 认不出来`)
  }
  assert.equal(pageImageUrl('doc-1', 3), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200')
  assert.equal(pageImageUrl('doc-1', 3, 896), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=896')
  // 裁边档靠 crop=1 区分:它与 /pdf-page 的 crop 参数必须同开同关,否则图与坐标错位。
  assert.equal(pageImageUrl('doc-1', 3, 1200, true), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200&crop=1')
  assert.equal(pageImageUrl('doc-1', 3, 1200, false), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200')
  assert.equal(pageImageUrl('doc-1', 3, 1200, true, 'rev 2'), '/api/dsh-paper/page-image?documentId=doc-1&page=3&width=1200&crop=1&pdfVersion=rev%202')
})

/**
 * PDF 原页页栈（连续滚动）的纯函数。
 *
 * 🔴 这条链路的核心风险不是"算错"，而是**性能闸门失效**：一页文字层约 4,300 个 DOM 节点
 * （逐字符对齐的代价），窗口一旦算大，滚动与重涂都会被拖死，而界面上看不出错 ——
 * 只是卡。所以窗口函数单独钉死。
 */
test('pdfStackKey:裁边档是页身份的一部分，不同档不能互相顶替', () => {
  const api = client()
  assert.equal(api.pdfStackKey('d1', 3, true), 'd1|3|1')
  assert.equal(api.pdfStackKey('d1', 3, false), 'd1|3|0')
  assert.notEqual(api.pdfStackKey('d1', 3, true), api.pdfStackKey('d1', 3, false),
    '裁边与整页的坐标不是一套，键必须不同，否则选字框会整片偏出页面')
  // 换页、换篇都要换键。
  assert.notEqual(api.pdfStackKey('d1', 3, true), api.pdfStackKey('d1', 4, true))
  assert.notEqual(api.pdfStackKey('d1', 3, true), api.pdfStackKey('d2', 3, true))
  // 不成立的参数给空串，**不编一个键**。
  assert.equal(api.pdfStackKey('', 3, true), '')
  assert.equal(api.pdfStackKey('d1', 0, true), '')
  assert.equal(api.pdfStackKey('d1', 1.5, true), '')
  assert.equal(api.pdfStackKey(null, 3, true), '')
})

test('pdfPageWindow:窗口夹在真实页数里，绝不越界', () => {
  const api = client()
  // 中间页：前后各一页。这是滑动手感的下限 —— 滚到页底时下一页必须已在 DOM 里。
  assert.deepEqual(api.pdfPageWindow(5, 12, 1), [4, 5, 6])
  // 首页与末页：少了的那一侧直接不出现，**不补一圈假的**。
  assert.deepEqual(api.pdfPageWindow(1, 12, 1), [1, 2])
  assert.deepEqual(api.pdfPageWindow(12, 12, 1), [11, 12])
  // 单页文档。
  assert.deepEqual(api.pdfPageWindow(1, 1, 1), [1])
  // radius 可以放大，但依然夹住。
  assert.deepEqual(api.pdfPageWindow(1, 3, 5), [1, 2, 3])
  assert.deepEqual(api.pdfPageWindow(2, 12, 0), [2])
  // 参数不成立 → 空数组（不挂任何页，而不是挂一个默认页）。
  assert.deepEqual(api.pdfPageWindow(0, 12, 1), [])
  assert.deepEqual(api.pdfPageWindow(5, 0, 1), [])
  assert.deepEqual(api.pdfPageWindow(null, 12, 1), [])
})

test('pdfPageAspectOf:口径是 CSS 的**宽 / 高**，不是高 / 宽', () => {
  const api = client()
  // A4 竖版 595 × 842：宽/高 ≈ 0.707。给反了就变成 1.414 —— 竖版页会被排成横版，
  // 整篇高度差 100%，而界面上看着"有点像但还是不对"，最难查。
  const a4 = api.pdfPageAspectOf(595, 842)
  assert.ok(Math.abs(a4 - 0.7067) < 0.001, 'A4 应当是 0.707，实际 ' + a4)
  assert.ok(a4 < 1, '竖版页的宽/高必然小于 1')
  // 横版页反过来大于 1。
  assert.ok(api.pdfPageAspectOf(842, 595) > 1)
  // 方形正好 1。
  assert.equal(api.pdfPageAspectOf(500, 500), 1)
  // 换算不出正数时是 null，调用方据此退回"按图片自然尺寸"，不编比例。
  assert.equal(api.pdfPageAspectOf(0, 100), null)
  assert.equal(api.pdfPageAspectOf(100, 0), null)
  assert.equal(api.pdfPageAspectOf(-1, 100), null)
  assert.equal(api.pdfPageAspectOf('x', 100), null)
})

test('pdfPageAt:用页顶坐标反推页码，两页交界处不来回跳', () => {
  const api = client()
  const tops = [0, 900, 1800]
  const pages = [1, 2, 3]
  // 页顶之上 → 还是上一页；到达页顶才算下一页。
  assert.equal(api.pdfPageAt(tops, pages, 0), 1)
  assert.equal(api.pdfPageAt(tops, pages, 897), 1)
  assert.equal(api.pdfPageAt(tops, pages, 901), 2)
  assert.equal(api.pdfPageAt(tops, pages, 1797), 2)
  assert.equal(api.pdfPageAt(tops, pages, 1801), 3)
  // 🔴 2px 容差**必须偏向"早判"**，不能偏向"晚判"。方向反了会卡页码：
  // scrollTo 的落点是 blockScrollTopOf 算出来的小数（如 900.2），浏览器把 scrollTop
  // 取整成 899；此时按精确比较会判成"还在上一页"，可用户明明已经滚到下一页开头了。
  // 早 2px 判定只是把页码提前两像素（一页 900px，肉眼看不出来），晚判则是页码卡死不动。
  assert.equal(api.pdfPageAt(tops, pages, 899), 2, '差 1px 就该算已经到下页，否则页码会卡住')
  assert.equal(api.pdfPageAt(tops, pages, 899.5), 2, '差半像素同理')
  // 滚到底之后仍然是最后一页。
  assert.equal(api.pdfPageAt(tops, pages, 99999), 3)
  // 参数不成立 → null（不改当前页，而不是跳回第一页）。
  assert.equal(api.pdfPageAt([], [], 100), null)
  assert.equal(api.pdfPageAt([0, 1], [1], 100), null, '长度不一致说明调用方拼错了，不猜')
  assert.equal(api.pdfPageAt(tops, pages, NaN), null)
})

/**
 * 字形宽度缓存（连续滚动的性能关键）。
 *
 * 实测数据：一篇 9 页的论文逐字符对齐需要 **16,491 次 measureText**（每页一万六千次），
 * 而不同字符只有 85 个、字号量化到 0.1px 后只有二十来档 —— 去重后上界约 2,000 次。
 * 连续滚动下窗口里同时挂三页，不缓存就是近五万次**同步**测量，主线程会直接卡住。
 *
 * 🔴 这条用例锁的是"缓存不会失真"，而不是"缓存有没有生效"：命中率靠这条断言：
 * 同一个字号 + 同一字串必须只量一次，不同字号必须分开量。
 */
test('glyphWidthOf:缓存按字号量化去重，同一字号同一字串只量一次', () => {
  const api = client()
  api.glyphWidthCache.clear()
  let calls = 0
  const fakeContext = {
    font: '',
    measureText: text => { calls += 1; return { width: text.length * 7.5 } },
  }
  // 同一字号同一字串：第二次必须命中缓存，不再调 measureText。
  assert.equal(api.glyphWidthOf(fakeContext, 12, 'abc'), 22.5)
  assert.equal(calls, 1)
  assert.equal(api.glyphWidthOf(fakeContext, 12, 'abc'), 22.5)
  assert.equal(calls, 1, '同一字号同一字串必须命中缓存，第二次不能再量')
  // 不同字串要分开量。
  assert.equal(api.glyphWidthOf(fakeContext, 12, 'ab'), 15)
  assert.equal(calls, 2)
  // 🔴 字号量化到 0.1px：12.04 与 12.0 是同一档（不量化则每个词的 key 都不同，缓存等于没有）。
  assert.equal(api.glyphWidthOf(fakeContext, 12.04, 'abc'), 22.5)
  assert.equal(calls, 2, '12.04 与 12.0 同档，必须命中')
  // 差得超过 0.1px 就是另一档，必须分开量。
  assert.equal(api.glyphWidthOf(fakeContext, 12.5, 'abc'), 22.5)
  assert.equal(calls, 3, '12.5 是另一档，必须分开量')
})

test('glyphWidthOf:上下文不可用或字号非法时返回 null，绝不编一个宽度', () => {
  const api = client()
  api.glyphWidthCache.clear()
  const fakeContext = { font: '', measureText: () => ({ width: 10 }) }
  // 没有上下文 → null（调用方据此跳过对齐，而不是拿 0 去算 letter-spacing，
  // 那会让整行字糊在一起）。
  assert.equal(api.glyphWidthOf(null, 12, 'abc'), null)
  assert.equal(api.glyphWidthOf(undefined, 12, 'abc'), null)
  // 字号非法 → null。
  assert.equal(api.glyphWidthOf(fakeContext, 0, 'abc'), null)
  assert.equal(api.glyphWidthOf(fakeContext, -1, 'abc'), null)
  assert.equal(api.glyphWidthOf(fakeContext, NaN, 'abc'), null)
  // measureText 返回非法宽度 → null，且**不把 null 写进缓存**（否则之后会一直拿到 null）。
  const broken = { font: '', measureText: () => ({ width: NaN }) }
  assert.equal(api.glyphWidthOf(broken, 12, 'x'), null)
  const good = { font: '', measureText: () => ({ width: 5 }) }
  assert.equal(api.glyphWidthOf(good, 12, 'x'), 5, '坏结果不能污染缓存')
})

test('glyphWidthOf:缓存有上界，满了整片清掉而不是无限增长', () => {
  const api = client()
  api.glyphWidthCache.clear()
  const fakeContext = { font: '', measureText: text => ({ width: text.length }) }
  // 填到上限：用不同字串把缓存撑满。
  for (let i = 0; i < api.GLYPH_CACHE_LIMIT; i++) api.glyphWidthOf(fakeContext, 12, 'w' + i)
  assert.equal(api.glyphWidthCache.size, api.GLYPH_CACHE_LIMIT)
  // 再塞一个就整片清掉 —— 一篇论文的字符集是稳定的，清掉后下一轮命中率依然高，
  // 而逐条淘汰在这种量级上没有意义。
  api.glyphWidthOf(fakeContext, 12, 'overflow')
  assert.ok(api.glyphWidthCache.size < api.GLYPH_CACHE_LIMIT, '满了必须清，不能无限增长')
})

/**
 * 🔴 回归：**页位不许自己撑高度**（用户截图报「裁边档上下的边没有裁」）。
 *
 * 症状：裁边后页面图按裁后比例（这篇论文实测 0.9601）本该更矮，但页位下面露出一大片
 * 纸色空白 —— 看着像"上下没裁"，其实是容器比图高。
 *
 * 根因：页位写的是 `minHeight: calc(100% * aspect)`。百分比是相对**容器高度**解析的，
 * 而容器高度又由子元素加起来 —— 自引用。裁后比例 0.96 与满页 0.77 差 24%，那一截就是空白。
 *
 * 正确做法：页位不设高度，高度全由带 `aspect-ratio` 的页图撑开。位图没到时页图仍有
 * 正确高度（CSS 的 aspect-ratio 在图片未加载时也生效），所以页位不需要再撑一遍。
 */
test('页位不许用百分比撑高度：容器高度必须完全由页图的 aspect-ratio 决定', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  const stackAt = source.indexOf('const pdfPageView = React.useMemo')
  assert.notEqual(stackAt, -1, '找不到页栈容器')
  const stackEnd = source.indexOf('\n      }, [pdfWindow, pdfPages', stackAt)
  assert.notEqual(stackEnd, -1, '找不到页栈的依赖数组')
  const stack = source.slice(stackAt, stackEnd)
  // 🔴 先剥掉注释再断言：这个坑的说明本身就要提到 minHeight，
  // 直接对源码文本正则会把解释也匹配进去（本用例第一版就是这么误报的）。
  const code = stack.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  // 🔴 页位里绝不能出现 minHeight / height 之类的自撑高度。
  assert.doesNotMatch(code, /minHeight/, '页位不许设 minHeight：百分比相对容器高度解析，会自引用')
  assert.doesNotMatch(code, /style:\s*\{[^}]*\bheight\s*:/, '页位不许设 height：高度必须由页图撑开')

  // 页图那一侧必须仍然带 aspect-ratio（它是唯一的高度来源）。
  const nodeAt = source.indexOf('const pdfPageNode = ')
  assert.notEqual(nodeAt, -1, '找不到单页渲染函数')
  const nodeEnd = source.indexOf('const pdfPageView = ', nodeAt)
  const node = source.slice(nodeAt, nodeEnd)
  assert.match(node, /aspectRatio:/, '页图必须带 aspect-ratio —— 页位不撑高度之后它是唯一的高度来源')
})

/**
 * 🔴 回归：宽高比必须走**裁边后**的尺寸，不能是满页尺寸。
 *
 * 宿主 /pdf-page 返回的 width/height 在裁边档里已经是裁后值（实测 504.7 × 680.2，
 * 满页是 612 × 792）。页栈若拿满页比例去排，裁边档就会多出一截高度 ——
 * 与上一条是同一个症状的两种成因。
 */
test('页栈的宽高比取样必须来自页面自己的文字层，而不是写死的满页尺寸', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const stackAt = source.indexOf('const pdfPageView = React.useMemo')
  const stackEnd = source.indexOf('\n      }, [pdfWindow, pdfPages', stackAt)
  const stack = source.slice(stackAt, stackEnd)

  // 版本、论文、页码和裁边档都必须进入同一个页栈键。
  assert.ok(source.includes("const pageKey = (id, page, crop) => pdfStackKey(pdfVersion ? id + ':' + pdfVersion : id, page, crop)"))
  assert.match(stack, /pdfPages\[pageKey\(readerId, page, pdfCrop\)\]/, '宽高比样本必须按页键取自页栈数据')
  assert.match(stack, /pdfPageAspectOf\(sample\.width, sample\.height\)/, '宽高比必须由该页的 width/height 算出')
  // 裁边档必须参与取样：pdfCrop 变了要换一份样本（裁后比例与满页差 24%）。
  assert.match(stack, /pageKey\(readerId, page, pdfCrop\)/, '取样时必须带上裁边档 —— 裁后与满页比例不同')
})
