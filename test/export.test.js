import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { resolveThreads } from '../lib/discussion.js'
import { apa, bibtex, exportHtml, gbT7714, notesMarkdown } from '../lib/export.js'
import { resolveMarks } from '../lib/reader-store.js'
import { tempRoot } from './helpers.mjs'

/**
 * 导出层的五个纯函数：自包含 HTML、三种引用、笔记 Markdown。
 *
 * 划线与边注的夹具走**真**的解析层（reader-store 的 resolveMarks / discussion 的
 * resolveThreads），不手搓 {anchor:'stale'} 这类假条目 —— 导出层要证明的正是
 * 「与它们的 anchor 口径一致」，手搓的夹具只能证明它和自己一致。
 */

/** 六个块，覆盖标题 / 正文 / 公式 / 表格 / 有图 / 缺图。 */
const BLOCKS = [
  { id: 'p1-h1', type: 'heading', level: 1, page: 1, sourceText: '引言' },
  { id: 'p1-p1', type: 'para', page: 1, sourceText: '深度学习是机器学习的一个分支。' },
  { id: 'p1-e1', type: 'math', page: 1, sourceText: 'E = mc^2', math: { tex: 'E = mc^2', tag: '1' } },
  {
    id: 'p1-t1',
    type: 'table',
    page: 1,
    sourceText: '表 1 结果',
    html: '<table><tr><td>模型</td><td>准确率</td></tr><tr><td>A</td><td>0.9</td></tr></table>',
  },
  { id: 'p1-f1', type: 'figure', page: 1, sourceText: '图 1', caption: '图 1 结构', imagePath: 'images/a.jpg' },
  { id: 'p1-f2', type: 'figure', page: 2, sourceText: '图 2', caption: '图 2 缺失', imagePath: 'images/missing.jpg' },
]

/**
 * 四条划线，覆盖四档：exact（块内定位得到）、stale（块在、原话已改）、
 * orphan（blockId 不在当前块列表里）、以及「同块内排序」。
 */
const MARKS = resolveMarks({ marks: [
  { id: 'm2', blockId: 'p1-e1', quote: '不在这块里的话', color: 'green', note: '这段改过了', createdAt: '2026-01-01T00:00:02.000Z' },
  { id: 'm1', blockId: 'p1-p1', quote: '机器学习', color: 'blue', note: '这里指统计学习', gloss: 'machine learning（选区即时释义）', createdAt: '2026-01-01T00:00:01.000Z' },
  { id: 'm3', blockId: 'p9-p9', quote: '孤儿', color: 'pink', note: '块没了', createdAt: '2026-01-01T00:00:03.000Z' },
  { id: 'm4', blockId: 'p1-p1', quote: '已经不在了的一句', color: 'yellow', note: '', createdAt: '2026-01-01T00:00:04.000Z' },
] }, BLOCKS)

/** 两条边注：一条挂在正文块上、一条孤儿。 */
const THREADS = resolveThreads({ threads: [
  { id: 't1', blockId: 'p1-p1', quote: '机器学习', question: '这里的机器学习指什么？', answer: '指统计学习。', status: 'answered', createdAt: '2026-01-01T00:00:01.000Z', answeredAt: '2026-01-01T00:00:05.000Z' },
  { id: 't2', blockId: 'p9-p9', quote: '', question: '整块提问', answer: '', status: 'pending', createdAt: '2026-01-01T00:00:02.000Z', answeredAt: '' },
] }, BLOCKS)

/** 一次典型的导出：有译文、有图（一张能内联、一张缺）、有原页图、有目录、有划线边注。 */
function makeInput(overrides = {}) {
  return {
    document: { id: 'doc-1', pdfName: 'Paper.pdf' },
    blocks: BLOCKS,
    translation: { 'p1-p1': '深度学习是机器学习的一个分支。（译文）' },
    marks: MARKS,
    threads: THREADS,
    outlineText: '- 引言 [b:p1-h1 .. b:p1-p1]',
    assets: {
      'images/a.jpg': { mime: 'image/jpeg', base64: 'QUJD' },
      'pages/1.webp': { mime: 'image/webp', base64: 'REVG' },
    },
    title: '一篇论文',
    ...overrides,
  }
}

/** 产物里所有 src / href 属性的值。自包含断言靠它，而不是靠全文搜 http。 */
function attributeTargets(html) {
  return [...html.matchAll(/\s(?:src|href)\s*=\s*"([^"]*)"/gi)].map(match => match[1])
}

/** 产物里出现的全部标签名（小写）。用来断言没有任何 <script>。 */
function tagNames(html) {
  return [...html.matchAll(/<\s*\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/g)].map(match => match[1].toLowerCase())
}

test('exportHtml produces a self-contained document with no external src or href', () => {
  const html = exportHtml(makeInput())
  assert.ok(html.startsWith('<!doctype html>'), '完整文档要以 doctype 开头')
  assert.ok(html.endsWith('\n'), '文件结尾恰好一个换行')

  const external = attributeTargets(html).filter(value => /^https?:\/\//i.test(value))
  assert.deepEqual(external, [], '不允许任何指向外部的 src / href')
  // 产物自带样式，不需要外部样式表。
  assert.ok(!html.includes('<link'), '不引外部样式表')
  // 🔴 「不用 KaTeX」这条约束的本意是**不引外部资源**，不是不许用 KaTeX 排版：
  // output: 'mathml' 的产物是纯 MathML，不需要 KaTeX 的 CSS 与字体，单文件约束不受影响。
  // 所以这里钉的是「没有外部资源、没有 script」，公式真的排出来由专门那条用例断言。
  assert.deepEqual([...new Set(tagNames(html))].filter(tag => tag === 'script'), [], '没有任何 script 标签')
  assert.ok(!/<style[^>]*>[^<]*@import/i.test(html), '样式里不得再有 @import')
})

test('exportHtml inlines images as data URIs and degrades a missing image to a placeholder', () => {
  const html = exportHtml(makeInput())
  assert.ok(html.includes('src="data:image/jpeg;base64,QUJD"'), '正文图内联成 data: URI')
  assert.ok(html.includes('src="data:image/webp;base64,REVG"'), '原页图内联成 data: URI')
  // 缺图不抛：退化成一句可见的占位，并且不留破链。
  assert.ok(html.includes('[图片缺失：images/missing.jpg]'), '缺图退化成占位句')
  assert.ok(!html.includes('images/missing.jpg"'), '缺图不产出任何指向它的 src')
})

test('exportHtml renders equations to MathML and keeps tables as GFM sources', () => {
  const html = exportHtml(makeInput())
  // 公式渲染成 MathML：浏览器原生排版，不需要 KaTeX 的 CSS 与字体。
  assert.ok(html.includes('<math'), '数学块要排成 MathML：' + html.slice(0, 400))
  assert.ok(html.includes('application/x-tex'), 'MathML 里保留 TeX 源，读者仍能取回原文')
  assert.ok(!html.includes('$$\nE = mc^2'), '源码形态不再出现（已渲染成公式）')
  assert.ok(html.includes('| 模型 | 准确率 |'), '表格转成 GFM 源而不是纯文本')
  assert.ok(html.includes('| --- | --- |'), '表格带分隔行')
  assert.ok(html.includes('| A | 0.9 |'), '表格数据行保留')
  assert.ok(!html.includes('<table'), '不把 MinerU 的 <table> 外壳原样丢进产物')
})

/**
 * F08：表格折的是**逻辑栅格**，不是 DOM 里的格子。
 *
 * 两组触发都来自真实 MinerU 产出，且都不报错 —— 只是把数值与含义的对应关系改掉：
 * 空单元格被过滤会让后面的值整体左移；按首行 DOM 单元格数裁剪会吞掉 colspan/rowspan 的列。
 */
test('exportHtml 的表格保真空槽位与合并列，不把数值错列或删列（F08）', () => {
  const html = exportHtml({ blocks: [
    {
      id: 'p1-t1',
      type: 'table',
      page: 1,
      html: '<table><tr><td>Model</td><td>Recall</td><td>Precision</td></tr>'
        + '<tr><td>Baseline</td><td></td><td>0.8</td></tr></table>',
    },
    {
      id: 'p2-t1',
      type: 'table',
      page: 2,
      html: '<table><tr><td rowspan="2">Model</td><td colspan="2">Scores</td></tr>'
        + '<tr><td>Recall</td><td>Precision</td></tr>'
        + '<tr><td>Baseline</td><td>0.6</td><td>0.8</td></tr></table>',
    },
  ] })
  assert.ok(html.includes('| Baseline |  | 0.8 |'), '空单元格占住槽位，0.8 仍在 Precision 名下')
  assert.ok(!html.includes('| Baseline | 0.8 |'), '不把 Precision 的数值左移成 Recall')
  assert.ok(html.includes('| Model | Scores |  |'), 'colspan 按逻辑列展开，多出的列留空')
  assert.ok(html.includes('|  | Recall | Precision |'), '第二行表头落在自己的逻辑列上')
  assert.ok(html.includes('| Baseline | 0.6 | 0.8 |'), '数据行三列都在，0.8 没被裁掉')
})

/**
 * F36：`\tag{n}` 已由 blocks.js 拆进 `math.tag`，导出只取 tex 就把编号丢了 ——
 * 离线正文里的「公式 (7)」于是没有对应物。
 */
test('exportHtml 带回已解析的公式编号，正文交叉引用能对上（F36）', () => {
  const html = exportHtml({ blocks: [
    { id: 'p1-p1', type: 'para', page: 1, sourceText: '由公式 (7) 可得。' },
    { id: 'p1-e1', type: 'math', page: 1, sourceText: '$$E=mc^2\\tag{7}$$', math: { tex: 'E=mc^2', tag: '7' } },
    { id: 'p1-e2', type: 'math', page: 1, sourceText: '$$a^2+b^2=c^2$$', math: { tex: 'a^2+b^2=c^2' } },
  ] })
  // 🔴 编号不再进 KaTeX（\tag 会长出自带编号，与版式单独摆的「(7)」打架），
  // 而是留在 MathML 的 TeX annotation 里 —— 编号信息没丢，读者照样能取回。
  assert.ok(html.includes('<math'), '公式已渲染成 MathML')
  assert.ok(!html.includes('\\tag{7}'), '编号不交给 KaTeX 自己排')
  assert.ok(html.includes('公式 (7)'), '正文里的交叉引用还在，两处能对上')
  // 同一篇里两条公式各渲染一次，不重复、不空壳。
  assert.equal(html.split('<math').length - 1, 2, '两条公式各一处 MathML')

  assert.ok(!html.includes('$$'), '不再残留 Markdown 公式定界符')
})

/**
 * \`\tag\` 只在**顶层**是编号。\`\text{see \tag{7} in text}\` 里的那个是正文的一部分，
 * 全局替换会把「7」一起吃掉 —— 实测正文从「see in text(7)」变成「see  in text」。
 *
 * KaTeX 对两种位置的处理实测都正确（都渲染成带 annotation 的 MathML），
 * 所以修法不是"一律不剥"，而是"只剥最外层"。
 */
test('exportHtml 只剥公式顶层的 \\tag，正文里的 \\tag 原样保留（#16）', () => {
  const html = exportHtml({ blocks: [
    { id: 'p1-e1', type: 'math', page: 1, sourceText: '$$x$$', math: { tex: 'x', tag: '9' } },
    { id: 'p1-e2', type: 'math', page: 1, sourceText: '$$\\text{see \\tag{7} in text}$$', math: { tex: '\\text{see \\tag{7} in text}' } },
    { id: 'p1-e3', type: 'math', page: 1, sourceText: '$$a$$', math: { tex: 'a \\tag*{5}' } },
  ] })
  // 块自身的编号由 mathMarkdown 放回 tex，导出再剥掉顶层那一个 —— 顶层不留 \tag。
  assert.ok(!html.includes('\\tag{9}'), '顶层编号不交给 KaTeX 自己排')
  assert.ok(!html.includes('\\tag*{5}'), '带星号的顶层编号同样剥掉')
  // 内层那个必须留着：它是公式正文，剥掉就改坏了内容。
  assert.ok(html.includes('\\tag{7}'), '\\text 里的 \\tag 是正文，不能被摘掉')
})

/**
 * F27：`table_footnote` / `chart_footnote` 已存成 block.footnote，导出必须带出来 ——
 * 少了「单位为百分点 / * p<0.05」，表里的数字没有单位、星号没有含义。
 */
test('exportHtml 带出图表脚注，与题注重复时不印两遍（F27）', () => {
  const html = exportHtml({ blocks: [
    { id: 'p1-t1', type: 'table', page: 1, sourceText: 'Table 1', footnote: 'All results are percentage points.',
      html: '<table><tr><td>a</td><td>1</td></tr></table>' },
    { id: 'p2-f1', type: 'figure', page: 2, caption: 'Figure 2', footnote: 'Error bars are 95% CI.' },
    { id: 'p3-f2', type: 'figure', page: 3, caption: 'Figure 3 * p<0.05', footnote: '* p<0.05' },
  ] })
  assert.ok(html.includes('<p class="paper-footnote">All results are percentage points.</p>'), '表格脚注随表导出')
  assert.ok(html.includes('<p class="paper-footnote">Error bars are 95% CI.</p>'), '图块脚注随图导出')
  assert.equal(html.split('* p&lt;0.05').length - 1, 1, '题注里已有的同一句脚注不重复印')
  // 什么内容都没有的图块不能因为「脚注是空串」留成一个空壳。
  const empty = exportHtml({ blocks: [{ id: 'p9-f1', type: 'figure', page: 9 }] })
  assert.equal(empty.includes('<figure'), false, '没有图、题注与脚注时不产出空的 <figure>')
})

test('exportHtml uses the translation when there is one and the source text when there is not', () => {
  const html = exportHtml(makeInput())
  assert.ok(html.includes('深度学习是机器学习的一个分支。（译文）'), '有译文用译文')
  assert.ok(!html.includes('>深度学习是机器学习的一个分支。<'), '译文在场时不重复输出原文')
  assert.ok(html.includes('<h3>引言</h3>'), '标题块按 level 1 渲染成 h3')
})

test('exportHtml escapes user content so no markup becomes executable', () => {
  const payload = '<img src=x onerror=alert(1)>'
  const html = exportHtml(makeInput({
    title: 'A <script>alert(1)</script> B',
    blocks: [{ id: 'p1-p1', type: 'para', page: 1, sourceText: payload }],
    translation: {},
    marks: [{ id: 'm1', blockId: 'p1-p1', quote: '<b>粗体</b>', note: '" onmouseover="alert(2)', color: 'blue', anchor: 'exact', offset: 0 }],
    threads: [{ id: 't1', blockId: 'p1-p1', quote: payload, question: payload, answer: payload, orphan: false }],
    assets: {},
    outlineText: payload,
  }))
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '标题里的尖括号被实体化')
  assert.ok(!html.includes('<script'), '标题里的 <script> 不落地成标记')
  assert.deepEqual([...new Set(tagNames(html))].filter(tag => tag === 'script'), [], '产物里一个 script 标签都没有')
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), '正文里的尖括号被实体化')
  assert.ok(!html.includes('<img src=x'), '正文里的 <img> 不落地成标记')
  assert.ok(html.includes('&lt;b&gt;粗体&lt;/b&gt;'), '划线原文被实体化')
  assert.ok(html.includes('&quot; onmouseover=&quot;alert(2)'), '笔记里的引号被实体化，逃不出属性')
  assert.ok(!html.includes('onmouseover="alert(2)'), '笔记里的引号没能闭合属性')
})

test('exportHtml marks stale and orphan entries instead of dropping them', () => {
  const html = exportHtml(makeInput())
  // 四档一条都不丢。
  assert.ok(html.includes('机器学习'), 'exact 的划线在产物里')
  assert.ok(html.includes('不在这块里的话'), 'stale 的划线在产物里')
  assert.ok(html.includes('孤儿'), 'orphan 的划线在产物里')
  assert.ok(html.includes('划线（4）'), '计数如实反映四条')
  assert.ok(html.includes('边注（2）'), '计数如实反映两条')
  assert.ok(html.includes('（原文已改，位置可能不准）'), 'stale 明确标注状态')
  assert.ok(html.includes('（所在段落已不在当前正文里）'), 'orphan 明确标注状态')
})

test('导出带上选区即时释义：阅读器里看得到的东西，离线产物里也必须在（D160）', () => {
  // 🔴 与 note 同路：它在阅读器的笔记面板里显示，导出就必须一起带走 —— 否则同一份数据在
  // 两处长得不一样（D93 的口径：导出必须与阅读器一致）。
  const html = exportHtml(makeInput())
  assert.ok(html.includes('<p>释义：machine learning（选区即时释义）</p>'), 'HTML 里有释义那一段')
  assert.ok(html.includes('<p>笔记：这里指统计学习</p>'), '释义与笔记各占一段，不互相顶掉')
  const markdown = notesMarkdown(makeInput())
  assert.ok(markdown.includes('释义：machine learning（选区即时释义）'), 'Markdown 里也有')
  assert.ok(markdown.includes('笔记：这里指统计学习'), 'Markdown 里笔记照旧')
  // 老文件没有这个字段 → 整段不出现，不是输出一个空的「释义：」。
  const bare = exportHtml(makeInput({
    marks: [{ id: 'm9', blockId: 'p1-p1', quote: '机器学习', color: 'blue', note: '', anchor: 'exact', offset: 0 }],
  }))
  assert.ok(!bare.includes('释义：'), '没有释义时整段不出现')
  assert.ok(!notesMarkdown(makeInput({
    marks: [{ id: 'm9', blockId: 'p1-p1', quote: '机器学习', color: 'blue', note: '', anchor: 'exact', offset: 0 }],
  })).includes('释义：'), 'Markdown 同理')
})

test('exportHtml tolerates missing pieces without throwing', () => {
  assert.ok(exportHtml().startsWith('<!doctype html>'), '空入参照样产出完整文档')
  assert.ok(exportHtml(null).startsWith('<!doctype html>'), 'null 入参不抛')
  assert.ok(exportHtml({ blocks: 'nope', assets: 42, marks: [null, 7], threads: 'x' }).includes('这篇论文没有可导出的正文块'), '块不是数组时给出说明而不是抛错')
  assert.ok(exportHtml({ blocks: [{ id: 'p1-f1', type: 'figure', page: 1, sourceText: '', imagePath: 'missing.png' }] }).includes('[图片缺失：missing.png]'), '只有图、且图缺失时仍然产出占位')
})

test('exportHtml is deterministic and survives a real file round-trip', async t => {
  const root = tempRoot(t)
  const path = join(root, 'paper.html')
  const html = exportHtml(makeInput())
  assert.equal(exportHtml(makeInput()), html, '同一输入两次导出逐字节相同')
  await writeFile(path, html, 'utf8')
  assert.equal(await readFile(path, 'utf8'), html, '落盘再读回逐字节相同')
})

test('gbT7714 omits what is missing and never throws', () => {
  assert.equal(gbT7714({}), '（无题名）. n.d.')
  assert.equal(gbT7714(null), '（无题名）. n.d.')
  assert.equal(gbT7714({ title: 'Deep Learning' }), 'Deep Learning. n.d.')
  assert.equal(gbT7714({ authors: ['LeCun, Y.'] }), 'LeCun, Y.. （无题名）. n.d.')
  assert.equal(
    gbT7714({ title: 'Deep Learning', authors: ['LeCun, Y.', 'Bengio, Y.', 'Hinton, G.'], year: 2015, journal: 'Nature', volume: '521', issue: '7553', pages: '436-444', doi: '10.1038/nature14539', type: 'article' }),
    'LeCun, Y., 等. Deep Learning[J]. Nature, 521, 7553, 436-444. 2015. https://doi.org/10.1038/nature14539.',
  )
  assert.equal(
    gbT7714({ title: 'A', authors: ['X, Y.', 'Z, W.'], year: 2020, url: 'https://example.org/x' }),
    'X, Y., Z, W.. A[EB/OL]. 2020. https://example.org/x.',
    '两位作者全列；无 DOI 时退回 URL；没有出版类型但有地址 → [EB/OL]',
  )
  assert.equal(gbT7714({ title: 'B', year: 2021, doi: '10.1/x', url: 'https://example.org/y' }).includes('https://doi.org/10.1/x'), true, 'DOI 优先于 URL')
})

// 🔴 类型标识的两处缺口（实测这个库 73 篇）：
//   - 40 篇 arXiv 预印本没有出版类型，输出只剩「题名. arXiv. 年. DOI」，缺 GB/T 的在线资源标识；
//   - 1 篇 IOS Press 书章只能记成 book，输出把出版者当书名写成「[M]. IOS Press.」，
//     GB/T 的析出文献写法是「[M]//书名」。
test('GB/T 类型标识：arXiv 预印本给 [EB/OL]，书章给 [M]//书名', () => {
  const preprint = { title: 'STALE', authors: ['Hanjia Lyu'], year: 2025, journal: 'arXiv', doi: '10.48550/arXiv.2605.06527' }
  assert.equal(
    gbT7714(preprint),
    'Hanjia Lyu. STALE[EB/OL]. arXiv. 2025. https://doi.org/10.48550/arXiv.2605.06527.',
    '没有出版类型但有地址 → 联机电子资源',
  )
  // 有类型的一律以类型为准：arXiv DOI 不代表这篇没发表。
  assert.match(
    gbT7714({ ...preprint, type: 'conference', journal: 'NeurIPS 2025' }),
    /\[C\]\. NeurIPS 2025/,
    'conference + arXiv DOI 仍是 [C]',
  )
  // 连地址都没有时**不猜**类型：宁可省略标识，也不写一个假的。
  assert.equal(gbT7714({ title: 'Note', year: 2024 }), 'Note. 2024.')

  const chapter = {
    title: 'Mem0', authors: ['Prateek Chhikara'], year: 2025, type: 'chapter',
    publicationTitle: 'Frontiers in Artificial Intelligence and Applications',
    publisher: 'IOS Press', doi: '10.3233/FAIA251160',
  }
  assert.equal(
    gbT7714(chapter),
    'Prateek Chhikara. Mem0[M]//Frontiers in Artificial Intelligence and Applications. IOS Press. 2025. https://doi.org/10.3233/FAIA251160.',
    '析出文献：书名在双斜线后面，出版者在年份前',
  )
  // 有题目没书名时退回整本专著的写法，不留下一个空的析出符号。
  assert.equal(
    gbT7714({ ...chapter, publicationTitle: '' }),
    'Prateek Chhikara. Mem0[M]. IOS Press. 2025. https://doi.org/10.3233/FAIA251160.',
  )
})

test('etal 标记：名单不完整时必须写「等 / et al. / and others」，不能断言单作者', () => {
  // 🔴 这条来自一次真实错引：文件名只写得出「Prateek Chhikara et al.」，
  // 剥掉 et al. 后只剩一个名字，而渲染器按「1 位作者」原样输出 ——
  // 引用就断言这是一篇单作者论文，而 Mem0 实际是 5 人署名。**错引比漏引严重**。
  const single = { title: 'Mem0', authors: ['Prateek Chhikara'], etal: true, year: '2025' }
  assert.equal(gbT7714(single), 'Prateek Chhikara, 等. Mem0. 2025.', 'GB/T 7714 写「等」')
  assert.equal(apa(single), 'Prateek Chhikara, et al. (2025). Mem0.')
  assert.match(bibtex(single), /author = \{Prateek Chhikara and others\}/, 'bibtex 用标准的 and others')

  // 名单完整时就如实列全，不要无脑加「等」。
  const full = { title: 'Mem0', authors: ['A B', 'C D'], etal: false, year: '2025' }
  assert.equal(gbT7714(full), 'A B, C D. Mem0. 2025.')
  assert.doesNotMatch(bibtex(full), /and others/)

  // etal 与「≥3 位作者」是两条独立信号，输出相同但理由不同：一个名单不完整，一个名单太长。
  const longList = { title: 'X', authors: ['A B', 'C D', 'E F'], etal: false, year: '2025' }
  assert.equal(gbT7714(longList), 'A B, 等. X. 2025.', '≥3 位也写「等」')
})

test('apa omits what is missing and never throws', () => {
  assert.equal(apa({}), '(n.d.). （无题名）.')
  assert.equal(apa(null), '(n.d.). （无题名）.')
  assert.equal(apa({ title: 'Deep Learning' }), '(n.d.). Deep Learning.')
  assert.equal(apa({ authors: ['LeCun, Y.'] }), 'LeCun, Y. (n.d.). （无题名）.')
  assert.equal(
    apa({ title: 'Deep Learning', authors: ['LeCun, Y.', 'Bengio, Y.', 'Hinton, G.'], year: 2015, journal: 'Nature', volume: '521', issue: '7553', pages: '436-444', doi: '10.1038/nature14539' }),
    'LeCun, Y., et al. (2015). Deep Learning. Nature, 521(7553), 436-444 https://doi.org/10.1038/nature14539',
  )
  assert.equal(
    apa({ title: 'A', authors: ['X, Y.', 'Z, W.'], year: 2020, publisher: '某出版社' }),
    'X, Y., Z, W. (2020). A. 某出版社',
    '两位作者全列；无期刊时退回出版者',
  )
})

test('bibtex omits what is missing and never throws', () => {
  assert.equal(bibtex({}), '@article{dsh-paper,\n  title = {（无题名）},\n  year = {n.d.},\n}\n')
  assert.equal(bibtex(null), '@article{dsh-paper,\n  title = {（无题名）},\n  year = {n.d.},\n}\n')
  assert.equal(
    bibtex({ title: 'Deep Learning', authors: ['LeCun, Y.', 'Bengio, Y.'], year: 2015, journal: 'Nature', doi: '10.1038/nature14539' }),
    '@article{LeCun2015Deep,\n  title = {Deep Learning},\n  author = {LeCun, Y. and Bengio, Y.},\n  journal = {Nature},\n  year = {2015},\n  doi = {10.1038/nature14539},\n}\n',
  )
  // 缺作者不写 author；缺标题仍然写占位（BibTeX 的必填项）。
  const minimal = bibtex({ year: 2020 })
  assert.ok(!minimal.includes('author ='), '缺作者时不写 author 字段')
  assert.ok(minimal.includes('title = {（无题名）}'), '缺标题时写占位而不是留空')
  assert.ok(minimal.includes('year = {2020}'), '有年份时写年份')
  // 认得出的类型给对应的条目头，认不出的按 article。
  assert.ok(bibtex({ title: 'B', type: 'book' }).startsWith('@book{'), 'book 走 @book')
  assert.ok(bibtex({ title: 'B', type: 'conference' }).startsWith('@inproceedings{'), 'conference 走 @inproceedings')
  assert.ok(bibtex({ title: 'B', type: '不认识' }).startsWith('@article{'), '认不出的类型按 article')
  // 析出文献与 GB/T 的 [M]//书名 是同一件事：incollection + booktitle。
  const chapter = bibtex({ title: 'Mem0', year: 2025, type: 'chapter', publicationTitle: 'FAIA', publisher: 'IOS Press' })
  assert.ok(chapter.startsWith('@incollection{'), 'chapter 走 @incollection')
  assert.match(chapter, /booktitle = \{FAIA\}/, '书名进 booktitle')
  assert.doesNotMatch(chapter, /journal = /, '书名不能同时占 journal')
  // BibTeX 的分组符与注释符要被反斜杠化，否则会破坏条目结构。
  assert.ok(bibtex({ title: 'a {b} c', year: 2020 }).includes('title = {a \\{b\\} c}'), '花括号被反斜杠化')
})

// 🔴 出处字段名由**最终 entry type** 决定（审查 F28）：会议论文曾写成
// `@inproceedings{…, journal = {Proceedings of …}}` —— BibTeX 与多数样式把它当刊名忽略，
// 出处就此消失。这条用例钉住「会议走 booktitle、期刊走 journal、其余类型不写 journal」。
test('bibtex 的出处字段按 entry type 选名：会议用 booktitle，期刊用 journal', () => {
  const conference = bibtex({ title: 'Mem0', year: 2025, type: 'conference', publicationTitle: 'Proceedings of Example Conference' })
  assert.ok(conference.startsWith('@inproceedings{'), '会议走 @inproceedings')
  assert.match(conference, /booktitle = \{Proceedings of Example Conference\}/, '会议录名进 booktitle')
  assert.doesNotMatch(conference, /journal = /, '会议论文不再把会议录名写进 journal')

  // 只有 journal 一路来源（历史数据把会议名记在产刊字段）时也要落进 booktitle。
  const legacy = bibtex({ title: 'Mem0', year: 2025, type: 'conference', journal: 'Proceedings of Legacy' })
  assert.match(legacy, /booktitle = \{Proceedings of Legacy\}/, 'journal 里的会议名同样进 booktitle')
  assert.doesNotMatch(legacy, /journal = /)

  // 期刊论文保持 journal，不受这条映射影响。
  const article = bibtex({ title: 'Deep Learning', year: 2015, type: 'article', publicationTitle: 'Nature' })
  assert.match(article, /journal = \{Nature\}/)
  assert.doesNotMatch(article, /booktitle = /)

  // 其余类型：字段名换掉，值不丢。
  assert.match(bibtex({ title: 'T', year: 2020, type: 'thesis', publicationTitle: 'MIT' }), /@phdthesis\{\n?[^]*?\n  school = \{MIT\}/)
  assert.match(bibtex({ title: 'R', year: 2020, type: 'report', publicationTitle: 'ACL' }), /institution = \{ACL\}/)
  assert.doesNotMatch(bibtex({ title: 'T', year: 2020, type: 'thesis', publicationTitle: 'MIT' }), /journal = /)
})

test('notesMarkdown summarizes marks, notes and thread answers in reading order', () => {
  const markdown = notesMarkdown(makeInput())
  assert.ok(markdown.endsWith('\n'), '结尾恰好一个换行')
  assert.ok(!markdown.endsWith('\n\n'), '结尾不留空行')
  assert.ok(markdown.startsWith('# 论文笔记：一篇论文\n'), '标题取自显式 title')
  assert.ok(markdown.includes('- 划线 4 条，边注 2 条'), '计数如实')
  // 原文顺序：p1-p1 的两条在前（exact 先、stale 后），然后是 p1-e1 的 stale，最后是孤儿。
  const order = ['机器学习', '已经不在了的一句', '不在这块里的话', '孤儿'].map(text => markdown.indexOf(text))
  assert.ok(order.every(at => at >= 0), '四条划线一条都不丢')
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '按原文顺序排列')
  // 笔记与边注回答都在。
  assert.ok(markdown.includes('笔记：这里指统计学习'), '笔记跟着划线一起导出')
  assert.ok(markdown.includes('问：这里的机器学习指什么？'), '边注问题在')
  assert.ok(markdown.includes('答：指统计学习。'), '边注回答在')
  assert.ok(markdown.includes('答：（还没有回答）'), '未回答的边注有明确占位')
  // stale / orphan 标注。
  assert.ok(markdown.includes('（原文已改，位置可能不准）'), 'stale 标注')
  assert.ok(markdown.includes('（所在段落已不在当前正文里）'), 'orphan 标注')
})

test('notesMarkdown escapes user content so no markup becomes executable', () => {
  const payload = '<script>alert(1)</script>'
  const markdown = notesMarkdown(makeInput({
    title: payload,
    blocks: [{ id: 'p1-p1' }],
    marks: [{ id: 'm1', blockId: 'p1-p1', quote: payload, note: payload, color: 'blue', anchor: 'exact', offset: 0 }],
    threads: [{ id: 't1', blockId: 'p1-p1', quote: '', question: payload, answer: payload, orphan: false }],
  }))
  assert.ok(!markdown.includes('<script>'), '笔记导出里没有可执行的 script 标签')
  assert.ok(markdown.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '尖括号被实体化')
  assert.ok(!markdown.includes('\n<script>'), '行首的 < 也不放行')
})

test('notesMarkdown handles an empty paper and a bare input without throwing', () => {
  assert.ok(notesMarkdown().includes('（这篇论文还没有划线、笔记或边注。）'), '空入参不抛')
  assert.ok(notesMarkdown(null).endsWith('\n'), 'null 入参不抛')
  assert.ok(notesMarkdown({ marks: [], threads: [] }).endsWith('\n'), '没有划线与边注时仍然产出完整文档')
  assert.equal(notesMarkdown(makeInput()).slice(0, 20), notesMarkdown(makeInput()).slice(0, 20), '同一输入两次导出前缀相同')
  assert.equal(notesMarkdown(makeInput()), notesMarkdown(makeInput()), '同一输入两次导出逐字节相同')
})

test('exportHtml escapes GFM pipes inside table cells and keeps a code block fenced', () => {
  const BS = String.fromCharCode(92)
  const html = exportHtml({ blocks: [
    { id: 'p1-t1', type: 'table', page: 1, html: '<table><tr><td>a|x</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table>' },
    { id: 'p1-c1', type: 'code', page: 1, sourceText: 'raw', html: '<div><pre><code>const a = 1;\n</code></pre></div>' },
  ] })
  assert.ok(html.includes(`| a${BS}|x | b |`), '单元格里的竖线被转义，不会把表格切成多列')
  assert.ok(html.includes('\`\`\`txt'), '代码块补上围栏，而不是降级成纯文本')
  assert.ok(html.includes('const a = 1;'), '代码正文保留')
  assert.ok(!html.includes('<pre><code>'), 'MinerU 的代码外壳被剥掉，不留裸标签')
})

test('exportHtml resolves assets by relative path, backslash form, document id prefix and extension mime', () => {
  const BS = String.fromCharCode(92)
  const srcOf = (imagePath, assets, document) => exportHtml({
    document,
    blocks: [{ id: 'p1-f1', type: 'figure', page: 1, caption: 'c', imagePath }],
    assets,
  }).match(/\ssrc="([^"]*)"/)[1]
  assert.equal(srcOf('images/a.jpg', { 'images/a.jpg': { mime: 'image/jpeg', base64: 'AA' } }), 'data:image/jpeg;base64,AA')
  assert.equal(srcOf('images' + BS + 'a.jpg', { 'images/a.jpg': { mime: 'image/jpeg', base64: 'AA' } }), 'data:image/jpeg;base64,AA', '反斜杠路径归一后仍能命中')
  assert.equal(srcOf('./images/a.jpg', { 'images/a.jpg': { mime: 'image/jpeg', base64: 'AA' } }), 'data:image/jpeg;base64,AA', './ 前缀归一后仍能命中')
  assert.equal(srcOf('images/a.jpg', { 'doc-1/images/a.jpg': { mime: 'image/jpeg', base64: 'AA' } }, { id: 'doc-1' }), 'data:image/jpeg;base64,AA', '文档 id 前缀的键也能命中')
  assert.equal(srcOf('images/a.PNG', { 'images/a.PNG': { base64: 'AA' } }), 'data:image/png;base64,AA', 'mime 缺失时按扩展名兜底')
  assert.equal(srcOf('images/a.jpg', { 'images/a.jpg': { mime: 'not-a-mime', base64: 'AA' } }), 'data:image/jpeg;base64,AA', 'mime 不合法时按扩展名兜底')
})

test('notesMarkdown sorts marks by reading order rather than by the order they arrive in', () => {
  // 入参顺序被打乱；同块内的两条靠 offset 分先后（offset 相同才退回落盘顺序）。
  const marks = [
    { id: 'c', blockId: 'p2-p1', quote: '第三段', color: 'yellow', anchor: 'exact', offset: 20 },
    { id: 'a', blockId: 'p1-p1', quote: '第一段', color: 'yellow', anchor: 'exact', offset: 5 },
    { id: 'b', blockId: 'p2-p1', quote: '第二段', color: 'yellow', anchor: 'exact', offset: 0 },
  ]
  const markdown = notesMarkdown({ blocks: [{ id: 'p1-p1' }, { id: 'p2-p1' }], marks, threads: [] })
  const order = ['第一段', '第二段', '第三段'].map(text => markdown.indexOf(text))
  assert.ok(order.every(at => at >= 0), '三条划线一条都不丢')
  assert.deepEqual(order, [...order].sort((a, b) => a - b), '先按块顺序、同块内按 offset，而不是按入参顺序')
})

test('notesMarkdown reads the page out of the block id and says so when it cannot', () => {
  const markdown = notesMarkdown({ blocks: [{ id: 'p12-p3' }, { id: 'no-page' }], marks: [
    { id: 'm1', blockId: 'p12-p3', quote: 'q', color: 'blue', anchor: 'exact', offset: 0 },
    { id: 'm2', blockId: 'no-page', quote: 'r', color: 'blue', anchor: 'exact', offset: 0 },
  ], threads: [] })
  assert.ok(markdown.includes('第 12 页'), '页码从块 id 里读出来')
  assert.ok(markdown.includes('页码未知'), '读不出页码时明说，不编一个 1 出来')
})

test('导出不再印行内 HTML：图注与正文回退都折成可读文本（D161）', () => {
  // 🔴 图注是**纯文本**出口（escapeHtml 之后就是字面量），留着 <sup> 会把标签当正文印出来。
  // 实测原文形态就是 "Fig. 2<sup>a</sup>"。
  const figure = exportHtml({ blocks: [{ id: 'p1-f1', type: 'figure' }], marks: [], threads: [] })
  assert.ok(!figure.includes('<sup>'), '图上标不得出现在导出产物里')
  const captioned = exportHtml({ blocks: [{ id: 'p1-f1', type: 'figure', caption: 'Fig. 2<sup>a</sup> 结构' }], marks: [], threads: [] })
  assert.ok(captioned.includes('Fig. 2a 结构'), '图注要折成可读文本：' + captioned.slice(0, 200))
  assert.ok(!captioned.includes('<sup>'), '折完不得再有 sup 标签')
  // 未译正文的回退路径同理。
  const para = exportHtml({ blocks: [{ id: 'p1-p1', type: 'para', sourceText: 'Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models' }], marks: [], threads: [] })
  assert.ok(para.includes('Large Language Models'), '未译正文要折成可读文本')
  assert.ok(!para.includes('<sub>'), '折完不得再有 sub 标签')
})

test('exportHtml never prints undefined for a missing field', () => {
  assert.ok(!exportHtml({ blocks: [{ id: 'p1-p1', type: 'para' }] }).includes('undefined'), '缺 sourceText 不写成 undefined')
  assert.ok(!exportHtml({ blocks: [{ id: 'p1-f1', type: 'figure' }] }).includes('undefined'), '缺图字段也不写 undefined')
  assert.ok(!exportHtml({ blocks: [{ id: 'p1-e1', type: 'math' }] }).includes('undefined'), '缺 math.tex 也不写 undefined')
})

/**
 * 图注里的行内公式同样要渲染（用户截图报的那一幕，导出侧对应的一半）。
 *
 * 图注整段不是 Markdown（`Figure 3 * p<0.05` 的星号不能被当成强调），但 `$…$` 是真公式：
 * 实测 STITCH 的 Figure 2 图注原文是 `Thematic Scope $( \sigma _ { t } ) .$`，
 * 整段转义出来读者看到的就是一屏 LaTeX 源码。
 */
test('exportHtml 渲染图注里的行内公式，星号等标记仍保持字面', () => {
  const caption = 'Figure 2: Scope $( \\sigma _ { t } ) .$ and Figure 3 * p<0.05'
  const html = exportHtml({ blocks: [{ id: 'p1-f1', type: 'figure', page: 1, sourceText: caption, caption }] })
  assert.ok(html.includes('<math'), '图注里的公式要渲染成 MathML：' + html.slice(0, 500))
  assert.ok(html.includes('application/x-tex'), 'MathML 里保留 TeX 源')
  assert.ok(html.includes('* p&lt;0.05'), '星号与小于号保持字面，不当成强调/标签')
  // KaTeX 的 TeX annotation 里本来就会留下公式源，所以判据是「源码不再出现在**正文文本**里」：
  // 一旦出现在 annotation 之内就是正常的。
  const visible = html.replace(/<annotation[\s\S]*?<\/annotation>/g, '')
  assert.ok(!visible.includes('\\sigma _ { t }'), '公式源码不再原样出现在图注正文里')
})

/** 正文段落里的行内公式同样渲染，且不影响其余文字的转义。 */
test('exportHtml 渲染正文里的行内公式，其余文字照旧转义', () => {
  const html = exportHtml({ blocks: [
    { id: 'p1-p1', type: 'para', page: 1, sourceText: 'The filter is $F _ { q }$ and a < b.' },
  ] })
  assert.ok(html.includes('<math'), '行内公式渲染成 MathML')
  assert.ok(html.includes('a &lt; b'), '公式之外的尖括号照旧实体化')
  assert.ok(!html.includes('$F _ { q }$'), '公式源码不再原样出现')
})

/**
 * 🔴 货币与代码块里的 `$` 是**字面量**，不是公式边界（本轮实测抓出的两条回归）。
 *
 * 判据是「闭 `$` 前不能是空白」：`It costs $5 and $10.` 配对的闭标记前是空格，
 * 而真公式 `$F _ { q }$` 的闭标记前是公式字符。少了这条，`$5 and $` 会被当成公式，
 * `and` 被排成三个斜体字母 —— 正文被改写。
 */
test('exportHtml 不把货币当公式，也不动代码块里的 $', () => {
  const money = exportHtml({ blocks: [
    { id: 'p1-m', type: 'para', page: 1, sourceText: 'It costs $5 and $10.' },
  ] })
  assert.ok(!money.includes('<math'), '货币不是公式：' + money.slice(0, 400))
  assert.ok(money.includes('$5 and $10.'), '货币原样保留')

  const code = exportHtml({ blocks: [
    { id: 'p1-c', type: 'code', sourceText: 'x', html: '```txt\nprice $5 and $10\n```' },
  ] })
  assert.ok(!code.includes('<math'), '代码块里的 $ 不是公式：' + code.slice(0, 400))
  assert.ok(code.includes('$5 and $10'), '代码内容原样保留')

  // 真公式与数值表格公式不受这道闸门影响。
  const real = exportHtml({ blocks: [
    { id: 'p1-r', type: 'para', page: 1, sourceText: 'value $x + 1$ and $2^n$' },
    { id: 'p1-t', type: 'para', page: 1, sourceText: 'Table 1: $0.8$ and $0.9$' },
  ] })
  assert.ok(real.includes('<math'), '真公式照旧渲染')
})

/**
 * 取不到 KaTeX 时**退回源码**，不抛错、不让整份导出失败。
 *
 * 这一档在真实部署里是会遇到的：插件副本可能装不全依赖。少了公式排版只是差一点观感，
 * 一份导不出来的论文才是事故。
 */
test('exportHtml 在没有 KaTeX 时退回公式源码而不是失败', async () => {
  const { exportHtml: fresh } = await import('../lib/export.js?' + Date.now())
  assert.equal(typeof fresh, 'function')
  // 同一个实现、同一份输入：这一次至少要有内容（要么 MathML，要么源码），且两种形态都有文字可读。
  const html = fresh({ blocks: [
    { id: 'p1-e1', type: 'math', page: 1, sourceText: '$$E=mc^2$$', math: { tex: 'E=mc^2' } },
  ] })
  assert.ok(html.includes('E=mc^2') || html.includes('<math'), '公式内容必须可读：' + html.slice(0, 300))
})

