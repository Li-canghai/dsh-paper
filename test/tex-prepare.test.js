/**
 * 预处理层：注释、主文件、include、宏定义与展开、正文切分、统计。
 *
 * 用例集中在「会把内容改错」的地方：注释里藏的定义、带参宏的嵌套花括号、
 * include 环、带默认值的宏（明知不支持，必须**原样保留**而不是错位替换）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { DEGRADE_REASON } from '../lib/tex-fetch.js'
import {
  collectMacros,
  documentClassOf,
  documentStats,
  expandIncludes,
  expandMacros,
  inlineBibliography,
  extractBody,
  findMainFile,
  prepareDocument,
  removeSpans,
  stripComments,
} from '../lib/tex-prepare.js'

/** 反斜杠字符本身。断言里要出现字面反斜杠时用它拼，比数转义层数可靠。 */
const B = String.fromCharCode(92)

function fileList(entries) {
  return Object.entries(entries).map(([name, text]) => ({ name, bytes: Buffer.from(text, 'utf8') }))
}

test('stripComments：剥到行尾，转义与 verbatim 都保留', () => {
  assert.equal(stripComments('a % 注释\nb'), 'a \nb')
  assert.equal(stripComments('90' + B + '% 是百分号'), '90' + B + '% 是百分号')
  assert.equal(stripComments('x' + B + B + '% 注释\ny'), 'x' + B + B + '\ny')
  assert.equal(stripComments('\% 整行注释\n正文'), '\n正文')
  const verb = '\\begin{verbatim}\nrate = 5%  // 保留\n\\end{verbatim}\n后文 % 注释'
  const kept = stripComments(verb)
  assert.ok(kept.includes('rate = 5%  // 保留'))
  assert.ok(!kept.includes('后文 % 注释'))
})

test('findMainFile：多份含 documentclass 时取最长的那份，注释掉的不算', () => {
  const files = fileList({
    'draft.tex': '\\documentclass{article}\n短稿',
    'main.tex': '\\documentclass{article}\n' + 'x'.repeat(500),
    'commented.tex': '\% 被注释掉的稿子\n\% \\documentclass{article}',
    'notes.txt': '\\documentclass{article}',
  })
  assert.equal(findMainFile(files).name, 'main.tex')
  assert.equal(findMainFile(fileList({ 'a.tex': '没有文档类' })), null)
  assert.equal(findMainFile(fileList({ 'old.tex': '\\documentstyle[lingmacros]{article}' })).name, 'old.tex')
})

test('expandIncludes：逐层展开，缺失的原样保留，环断开', () => {
  const fileMap = new Map([
    ['main.tex', '\\input{sections/a}\n尾部'],
    ['sections/a.tex', 'A内容\\input{sections/b}'],
    ['sections/b.tex', 'B内容'],
  ])
  const result = expandIncludes({ name: 'main.tex', text: fileMap.get('main.tex') }, fileMap)
  assert.equal(result.text, 'A内容B内容\n尾部')
  assert.equal(result.includes.found, 2)

  const missing = expandIncludes(
    { name: 'main.tex', text: '\\input{nope}\n正文' },
    new Map([['main.tex', '\\input{nope}\n正文']]),
  )
  assert.equal(missing.text, '\\input{nope}\n正文')
  assert.deepEqual(missing.includes.missing, ['nope'])

  const cycle = new Map([['main.tex', 'X\\input{main}Y']])
  assert.doesNotThrow(() => expandIncludes({ name: 'main.tex', text: cycle.get('main.tex') }, cycle))
})

test('collectMacros + expandMacros：零参、带参、嵌套花括号、链式都展开', () => {
  const source = [
    '\\newcommand{\\R}{\\mathbb{R}}',
    '\\newcommand{\\note}[1]{\\textit{#1}}',
    '\\newcommand{\\chain}{\\R^2}',
  ].join('\n')
  const { macros, spans } = collectMacros(source)
  assert.equal(macros.size, 3)
  assert.equal(removeSpans(source, spans).trim(), '')

  const expanded = expandMacros('定义域是 \\R，注 \\note{重要 {嵌套}}，链 \\chain。', macros)
  assert.equal(
    expanded.text,
    '定义域是 ' + B + 'mathbb{R}，注 ' + B + 'textit{重要 {嵌套}}，链 ' + B + 'mathbb{R}^2。',
  )
  assert.ok(expanded.expanded >= 3)
})

test('expandMacros：DeclareMathOperator 展开成 operatorname，零参 def 也认', () => {
  const source = '\\DeclareMathOperator*{\\argmax}{arg\\,\\,max}\n\\def\\eps{\\varepsilon}'
  const { macros } = collectMacros(source)
  const expanded = expandMacros('\\argmax_x \\eps', macros)
  assert.equal(expanded.text, B + 'operatorname{arg' + B + ',' + B + ',max}_x ' + B + 'varepsilon')
})

test('expandMacros：带默认值的宏不进宏表，参数不齐的调用原样保留', () => {
  const source = '\\newcommand{\\opt}[2][默认]{#1+#2}'
  const { macros, spans } = collectMacros(source)
  assert.equal(macros.size, 0)
  assert.equal(removeSpans(source, spans).trim(), '')

  const withArgs = collectMacros('\\newcommand{\\two}[2]{#1-#2}')
  const partial = expandMacros('\\two{a}', withArgs.macros)
  assert.equal(partial.text, '\\two{a}')
  assert.equal(partial.unresolved, 1)
})

test('expandMacros：宏体里的 ## 是字面井号', () => {
  const { macros } = collectMacros('\\newcommand{\\hash}[1]{##1=#1}')
  assert.equal(expandMacros('\\hash{x}', macros).text, '#1=x')
})

test('expandMacros：自引用宏不会无限递归（深度上限兜底）', () => {
  const { macros } = collectMacros('\\newcommand{\\loop}{\\loop x}')
  assert.doesNotThrow(() => expandMacros('\\loop', macros))
})

/**
 * 二分支自引用：`\\def\\a{\\a\\a}` 在深度用尽后**每层原地复制两支**，输出按 4·2^depth 增长。
 *
 * 🔴 上面那条用例用的是单分支 `\\loop → \\loop x`（线性增长、12 轮后 605 字符），
 * 所以「深度上限兜底」这个说法在二分支下不成立 —— 实测默认参数直接 OOM（exit 134）。
 * 上限管的是层数，管不住宽度，所以要有一道按**产物大小**的闸门。
 */
test('expandMacros：二分支自引用按产物大小兜底，不靠层数', () => {
  const { macros } = collectMacros('\\newcommand{\\branch}{\\branch\\branch}')
  const result = expandMacros('\\branch', macros)
  assert.equal(result.overflow, true, '越界必须被识别出来，不能静默返回半截正文')
  assert.ok(result.text.length <= 4 * 1024 * 1024, '返回的正文不越过预算，避免调用方拿到巨型字符串')
})

test('expandMacros：正常论文的放大比接近 1，预算不误伤', () => {
  const source = [
    '\\newcommand{\\R}{\\mathbb{R}}',
    '\\newcommand{\\note}[1]{\\textit{#1}}',
    '\\newcommand{\\chain}{\\R^2}',
  ].join('\n')
  const { macros } = collectMacros(source)
  const body = '定义域是 \\R，注 \\note{重要}，链 \\chain。' + '正文'.repeat(400)
  const result = expandMacros(body, macros)
  assert.equal(result.overflow, false)
  assert.ok(result.text.length < body.length * 2, '正常宏展开不会成倍放大')
})

test('prepareDocument：宏体系展开越界判 degraded/macros，不返回半截正文', () => {
  const main = [
    '\\documentclass{article}',
    '\\newcommand{\\branch}{\\branch\\branch}',
    '\\begin{document}',
    '\\branch',
    '\\end{document}',
  ].join('\n')
  const result = prepareDocument({ files: fileList({ 'main.tex': main }) })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.MACROS)
  assert.match(result.detail, /超出/)
  assert.equal(result.body, undefined, '降级时不给出正文，免得调用方误用半截内容')
})

test('extractBody：切出 preamble 与正文；没有 document 环境时全文当正文', () => {
  const parts = extractBody('\\documentclass{article}\n\\begin{document}正文\\end{document}\n尾巴')
  assert.equal(parts.hasDocumentEnv, true)
  assert.ok(parts.preamble.includes('documentclass'))
  assert.equal(parts.body, '正文')

  const bare = extractBody('只有正文')
  assert.equal(bare.hasDocumentEnv, false)
  assert.equal(bare.body, '只有正文')
})

test('documentStats：只把不认识的多字命令计为未知，单字符命令不算', () => {
  const stats = documentStats('\\section{X} \\textbf{Y} \\weird{Z} \\% \\,')
  assert.equal(stats.total, 5)
  assert.equal(stats.unknown, 1)
  assert.deepEqual(stats.top, [{ name: 'weird', count: 1 }])
  assert.equal(documentStats('').ratio, 0)
})

test('documentClassOf：取方括号选项之后的类名', () => {
  assert.equal(documentClassOf('\\documentclass[11pt,twocolumn]{article}'), 'article')
  assert.equal(documentClassOf('\\documentclass{IEEEtran}'), 'IEEEtran')
  assert.equal(documentClassOf('无类'), '')
})

test('prepareDocument：现代论文走 ready，宏已展开、定义已删除', () => {
  const body = [
    B + 'section{引言}',
    B + 'newcommand{' + B + 'R}{' + B + 'mathbb{R}}',
    '我们在 ' + B + 'R 上定义一个函数，它的取值覆盖整个实数轴，并且满足可测性、连续性以及一阶可导性。',
    '为了说明这一点，需要给出一个足够长的段落，使得正文长度超过判定阈值，从而进入切块流程。',
    '这一段刻意写长，因为判定用的是字符数而不是段落数。再多写几句，让正文稳定超过两百个字符的阈值。',
    '再补一段用于稳定长度：源码侧正文的判定只看字符数，不看段落数与行数，也不看行宽。',
  ].join('\n')
  const main = B + 'documentclass{article}' + '\n' + B + 'begin{document}' + '\n' + body + '\n' + B + 'end{document}' + '\n'
  const result = prepareDocument({ files: fileList({ 'main.tex': main }) })
  assert.equal(result.state, 'ready')
  assert.equal(result.documentClass, 'article')
  assert.equal(result.macros, 1)
  assert.ok(!result.body.includes('newcommand'))
  assert.ok(result.body.includes(B + 'mathbb{R}'))
  assert.ok(result.bodyChars > 200)
})

test('prepareDocument：没有主文件判 no-main', () => {
  const broken = prepareDocument({ files: fileList({ 'readme.txt': '没有源码' }) })
  assert.equal(broken.state, 'degraded')
  assert.equal(broken.reason, DEGRADE_REASON.NO_MAIN)
})

test('prepareDocument：正文过短或只有 includepdf 都判 pdf-only（Adam 那一篇）', () => {
  const short = prepareDocument({
    files: fileList({ 'main.tex': '\\documentclass{article}\n\\begin{document}短\\end{document}' }),
  })
  assert.equal(short.state, 'degraded')
  assert.equal(short.reason, DEGRADE_REASON.PDF_ONLY)

  const placeholder = '\\documentclass{article}\n\\begin{document}\n'
    + '\\includepdf[pages=1-]{paper.pdf}\n'
    + 'x'.repeat(300) + '\\n\\end{document}'
  const pdfOnly = prepareDocument({ files: fileList({ 'main.tex': placeholder }) })
  assert.equal(pdfOnly.state, 'degraded')
  assert.equal(pdfOnly.reason, DEGRADE_REASON.PDF_ONLY)
  assert.ok(pdfOnly.detail.includes('includepdf'))
})

test('prepareDocument：未知命令占比过高判 macros', () => {
  const junk = Array.from({ length: 40 }, (unused, index) => '\\unknowncmd' + index + '{x}').join(' ')
  const main = '\\documentclass{article}\n\\begin{document}\n' + junk + '\\n' + 'y'.repeat(300) + '\\n\\end{document}'
  const result = prepareDocument({ files: fileList({ 'main.tex': main }) })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.MACROS)
  assert.ok(result.stats.ratio > 0.05)
})

test('inlineBibliography：有 bbl 就内联，没有就记 missing 并删掉占位', () => {
  const bbl = ['\\begin{thebibliography}{1}', '\\bibitem{a} A reference entry.', '\\end{thebibliography}'].join('\n')
  const fileMap = new Map([['main.tex', 'x'], ['refs.bbl', bbl]])
  const found = inlineBibliography('\\bibliography{refs}', fileMap, { from: 'main.tex' })
  assert.equal(found.inlined, 1)
  assert.deepEqual(found.missing, [])
  assert.match(found.text, /thebibliography/)
  assert.match(found.text, /A reference entry/)

  const absent = inlineBibliography('\\bibliography{nope}', fileMap, { from: 'main.tex' })
  assert.equal(absent.inlined, 0)
  assert.deepEqual(absent.missing, ['nope'])
  // 找不到就整条删掉：\bibliography{nope} 留在正文里只会变成一个看不懂的命令。
  assert.equal(absent.text, '')
})
