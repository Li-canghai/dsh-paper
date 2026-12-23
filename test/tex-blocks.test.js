/**
 * 切块层：文本清理、标题/段落/公式三类块的产出、参考文献、跳过环境的边界。
 *
 * 重点在「不会把内容搞错」：数学区不能被清理动到、表格不能被当成正文、
 * 嵌套环境不能提前结束（提前结束会把后面的正文一起吞掉）、列表层级不能丢。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { blocksOfDocument, inlineText } from '../lib/tex-blocks.js'
import { splitBlocks } from '../lib/blocks.js'

const B = String.fromCharCode(92)
const NL = '\n'

test('inlineText：格式命令只留参数，转义字符还原', () => {
  assert.equal(inlineText('\\textbf{粗体} 与 \\emph{斜体}'), '粗体 与 斜体')
  assert.equal(inlineText('\\textbf{\\emph{里外}}'), '里外')
  assert.equal(inlineText('90\\% 的样本'), '90% 的样本')
  assert.equal(inlineText('a\\&b'), 'a&b')
  assert.equal(inlineText('下划线 a\\_b'), '下划线 a_b')
  assert.equal(inlineText('\\ldots 与 --- 与 --'), '… 与 — 与 –')
})

test('inlineText：环境名后面的可选参数不进正文', () => {
  assert.equal(inlineText('\\begin{tcolorbox}[colback=blue!5!white,title=Note]正文\\end{tcolorbox}'), '正文')
  assert.equal(inlineText('\\begin{itemize}[leftmargin=*]条目\\end{itemize}'), '条目')
  // 环境名与可选参数之间允许空白，`\begin {X} [a]` 同样是语法。
  assert.equal(inlineText('\\begin {figure} [!ht]图注\\end {figure}'), '图注')
})

test('inlineText：引用与交叉引用不把标签名当正文', () => {
  // 没有 bibitem 表时整条消失：读者在 PDF 上看到的是 `[24]`，键名从来不是正文。
  assert.equal(inlineText('见 \\cite{vaswani2017,devlin2019}'), '见')
  // 有编号表就照编号写（顺序来自 \\bibitem 的出现次序）。
  const citeIndex = new Map([['vaswani2017', 3], ['devlin2019', 7]])
  assert.equal(inlineText('见 \\cite{vaswani2017,devlin2019}', { citeIndex }), '见 [3, 7]')
  // 带可选参数的写法（\\citep[Lemma 2.2]{key}）也要认出来，否则键名会漏进正文。
  assert.equal(inlineText('见 \\citep[Lemma 2.2]{vaswani2017}', { citeIndex }), '见 [3]')
  // 交叉引用同理：没有编号就留空，绝不吐 `sec:intro`。
  assert.equal(inlineText('第 \\ref{sec:intro} 节'), '第 节')
  assert.equal(inlineText('第 \\ref{sec:intro} 节', { labelIndex: new Map([['sec:intro', '2']]) }), '第 2 节')
  assert.equal(inlineText('式 \\eqref{eq:1}'), '式 (eq:1)')
  assert.equal(inlineText('文本\\label{eq:1}继续'), '文本继续')
  assert.equal(inlineText('结论\\footnote{脚注内容}完'), '结论 （注：脚注内容）完')
})

test('inlineText：波浪号做空格、LaTeX 引号变引号、图片与环境定界符整条删除', () => {
  // `~` 是 LaTeX 的不间断空格：读者看到 `Mem0 achieves`（实测 Mem0 一篇里有 79 处）。
  assert.equal(inlineText('Mem0~achieves 26%'), 'Mem0 achieves 26%')
  assert.equal(inlineText('the ``reset" case'), 'the \u201creset" case')
  // 图片命令的路径与 [width=…] 选项都不是正文。
  assert.equal(inlineText('\\includegraphics[width=0.4cm]{fig/a.png} 图'), '图')
  // 环境定界符不能留成裸词：否则 `\\begin{center}` 会变成正文里的一个 `center`。
  assert.equal(inlineText('\\begin{center}居中\\end{center}'), '居中')
  // 转义美元符号是价格，不是公式定界符。
  assert.equal(inlineText('花了 \\$5'), '花了 $5')
})

test('inlineText：数学区整段不动（那里的反斜杠是 KaTeX 语义）', () => {
  assert.equal(inlineText('数学 $a' + B + ',b$ 保留'), '数学 $a' + B + ',b$ 保留')
  assert.equal(inlineText('$\\alpha + \\beta$'), '$' + B + 'alpha + ' + B + 'beta$')
})

test('blocksOfDocument：标题按层级成块，段落按空行切', () => {
  const doc = [
    '\\section{引言}',
    '第一段内容。',
    '',
    '第二段内容。',
    '\\subsection{方法}',
    '\\subsubsection{细节}',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.deepEqual(items.map(item => item.type), ['text', 'text', 'text', 'text', 'text'])
  assert.equal(items[0].text, '引言')
  assert.equal(items[0].text_level, 1)
  assert.equal(items[1].text, '第一段内容。')
  assert.equal(items[2].text, '第二段内容。')
  assert.equal(items[3].text_level, 2)
  assert.equal(items[4].text_level, 2)
  assert.equal(stats.headings, 3)
  assert.equal(stats.paragraphs, 2)
})

test('blocksOfDocument：paragraph 级标题并进段首，不单独成块', () => {
  const doc = ['\\paragraph{术语}', '它的解释。'].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.equal(items.length, 1)
  assert.equal(items[0].type, 'text')
  assert.ok(items[0].text.startsWith('术语'))
  assert.equal(stats.headings, 0)
})

test('blocksOfDocument：公式环境产出 equation 块，align 折成 aligned', () => {
  const doc = [
    '\\begin{equation}',
    'E = mc^2 \\tag{1}',
    '\\end{equation}',
    '\\begin{align}',
    'a &= b \\nonumber',
    '\\end{align}',
    '\\begin{equation}',
    'y = x',
    '\\end{equation}',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.equal(stats.equations, 3)
  assert.equal(items[0].type, 'equation')
  assert.equal(items[0].text, '$$' + NL + 'E = mc^2 ' + B + 'tag{1}' + NL + '$$')
  assert.match(items[1].text, new RegExp(B + B + 'begin' + B + '{aligned' + B + '}'))
  assert.doesNotMatch(items[1].text, /nonumber/)
  assert.equal(items[2].text, '$$' + NL + 'y = x' + NL + '$$')
})

test('blocksOfDocument：行间公式 $$...$$ 也成块', () => {
  const doc = '前面。' + NL + NL + '$$' + NL + 'x^2 + y^2 = z^2' + NL + '$$' + NL + NL + '后面。'
  const { items } = blocksOfDocument(doc)
  assert.deepEqual(items.map(item => item.type), ['text', 'equation', 'text'])
  assert.equal(items[1].text, '$$' + NL + 'x^2 + y^2 = z^2' + NL + '$$')
})

test('blocksOfDocument：表格、图、verbatim 整块跳过并计数', () => {
  const doc = [
    '\\begin{table}',
    '\\begin{tabular}{ll}a & b\\end{tabular}',
    '\\caption{表一}',
    '\\end{table}',
    '表后正文。',
    '\\begin{figure}',
    '\\includegraphics{x.pdf}',
    '\\end{figure}',
    '\\begin{verbatim}',
    'code()',
    '\\end{verbatim}',
    '末尾。',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  const texts = items.filter(item => item.type === 'text').map(item => item.text)
  assert.deepEqual(texts, ['表后正文。', '末尾。'])
  // 表格现在会产出自己的块，不再算跳过。
  assert.equal(items.filter(item => item.type === 'table').length, 1)
  // 图不再整块跳过：它被收集到 figures 里，交给 pipeline 落盘后插块。
  assert.equal(stats.figures, 1)
  assert.equal(stats.skipped.verbatim, 1)
})

test('blocksOfDocument：嵌套的 tabular 不会提前结束 table（后面的正文不能被吞）', () => {
  const doc = [
    '\\begin{table}',
    '\\begin{tabular}{l}',
    'x',
    '\\end{tabular}',
    '\\begin{tabular}{l}',
    'y',
    '\\end{tabular}',
    '\\end{table}',
    '表格之后必须还在。',
  ].join(NL)
  const { items } = blocksOfDocument(doc)
  const texts = items.filter(item => item.type === 'text').map(item => item.text)
  assert.deepEqual(texts, ['表格之后必须还在。'])
  assert.equal(items.filter(item => item.type === 'table').length, 1)
})

test('blocksOfDocument：列表每项一段，description 用术语作前缀', () => {
  const doc = [
    '\\begin{itemize}',
    '\\item 甲',
    '\\item 乙',
    '\\end{itemize}',
    '\\begin{description}',
    '\\item[术语] 解释',
    '\\end{description}',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.equal(stats.lists, 2)
  const texts = items.map(item => item.text)
  assert.ok(texts.includes('- 甲'))
  assert.ok(texts.includes('- 乙'))
  assert.ok(texts.includes('术语：解释'))
})

test('blocksOfDocument：嵌套列表按层级缩进', () => {
  const doc = [
    '\\begin{itemize}',
    '\\item 外层一',
    '\\begin{itemize}',
    '\\item 内层一',
    '\\end{itemize}',
    '\\item 外层二',
    '\\end{itemize}',
  ].join(NL)
  const { items } = blocksOfDocument(doc)
  const texts = items.map(item => item.text)
  assert.ok(texts.includes('- 外层一'))
  // 🔴 缩进必须在 inlineText 之后再加：inlineText 会 trim，写进 buffer 的前导空格会被吃掉。
  assert.ok(texts.includes('  - 内层一'))
  assert.ok(texts.includes('- 外层二'))
})

test('blocksOfDocument：透明容器（abstract / center）里的正文照常产出', () => {
  const doc = [
    '\\begin{abstract}',
    '摘要正文。',
    '\\end{abstract}',
    '\\begin{minipage}{0.5\\textwidth}',
    '小页正文。',
    '\\end{minipage}',
  ].join(NL)
  const { items } = blocksOfDocument(doc)
  const texts = items.map(item => item.text)
  assert.ok(texts.includes('摘要正文。'))
  assert.ok(texts.includes('小页正文。'))
  assert.ok(!texts.some(text => text.includes('0.5')))
})

test('blocksOfDocument：thebibliography 逐条产出 ref_text 块', () => {
  const doc = [
    '\\begin{thebibliography}{99}',
    '\\bibitem{vaswani2017} Vaswani et al. Attention is all you need. NeurIPS, 2017.',
    '\\bibitem[Devlin et al.(2019)]{devlin2019} Devlin et al. BERT. NAACL, 2019.',
    '\\newblock In Proceedings of NAACL.',
    '\\end{thebibliography}',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.equal(stats.references, 2)
  assert.deepEqual(items.map(item => item.type), ['ref_text', 'ref_text'])
  assert.match(items[0].text, /^\[1\] Vaswani/)
  assert.ok(items[1].text.startsWith('[Devlin et al.(2019)]'))
  assert.match(items[1].text, /In Proceedings of NAACL/)
  assert.doesNotMatch(items[1].text, /newblock/)
})

test('blocksOfDocument：产出能被 splitBlocks 直接吃下（同构契约）', () => {
  const doc = [
    '\\section{引言}',
    '正文一段。',
    '\\begin{equation}',
    'a = b \\tag{7}',
    '\\end{equation}',
  ].join(NL)
  const { items } = blocksOfDocument(doc)
  const blocks = splitBlocks(items)
  assert.deepEqual(blocks.map(block => block.type), ['heading', 'para', 'math'])
  assert.equal(blocks[0].level, 1)
  assert.equal(blocks[2].math.tex, 'a = b')
  assert.equal(blocks[2].math.tag, '7')
  assert.deepEqual(blocks.map(block => block.id), ['p1-h1', 'p1-p1', 'p1-e1'])
})

test('blocksOfDocument：table 容器产出 HTML 表格块并带上 caption', () => {
  const ROW = B + B
  const doc = [
    '\\begin{table}',
    '\\caption{实验结果}',
    '\\begin{tabular}{lcr}',
    '\\toprule',
    'model & acc & time ' + ROW,
    '\\midrule',
    'ours & 95.2 & 3.1 ' + ROW,
    '\\bottomrule',
    '\\end{tabular}',
    '\\end{table}',
    '表后正文。',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.equal(stats.tables, 1)
  const table = items.find(item => item.type === 'table')
  assert.ok(table !== undefined)
  assert.match(table.table_body, /^<table><tr><td>model<\/td>/)
  assert.ok(!table.table_body.includes('toprule'))
  assert.deepEqual(table.table_caption, ['实验结果'])
  assert.ok(items.some(item => item.text === '表后正文。'))
})

test('blocksOfDocument：裸 tabular 也产表块，没有 caption 就不带这个键', () => {
  const ROW = B + B
  const doc = '前文。' + NL + NL + '\\begin{tabular}{ll}' + NL + 'a & b ' + ROW + NL + '\\end{tabular}'
  const { items } = blocksOfDocument(doc)
  const table = items.find(item => item.type === 'table')
  assert.ok(table !== undefined)
  assert.equal(table.table_caption, undefined)
  assert.match(table.table_body, /<td>a<\/td>/)
})

test('blocksOfDocument：空表格退回跳过并计数，不产出空表块', () => {
  const doc = [
    '\\begin{table}',
    '\\begin{tabular}{ll}',
    '\\hline',
    '\\end{tabular}',
    '\\end{table}',
    '后面。',
  ].join(NL)
  const { items, stats } = blocksOfDocument(doc)
  assert.ok(!items.some(item => item.type === 'table'))
  assert.equal(stats.skipped.table, 1)
  assert.ok(items.some(item => item.text === '后面。'))
})

test('blocksOfDocument：表格块能被 splitBlocks 认成 table 并带上 html', () => {
  const ROW = B + B
  const doc = '\\begin{tabular}{ll}' + NL + 'memory & 4096 ' + ROW + NL + '\\end{tabular}'
  const { items } = blocksOfDocument(doc)
  const blocks = splitBlocks(items)
  assert.equal(blocks[0].type, 'table')
  assert.match(blocks[0].html, /<td>memory<\/td>/)
})
