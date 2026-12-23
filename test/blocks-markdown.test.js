/**
 * 正文回填层：把块的源码正文写回 Markdown 的对应段落。
 *
 * 这一层最容易出的错是「改坏结构」而不是「没改到」：段落之间的空行、标题的 # 数量、
 * 公式的 $$ 包裹、以及图与表格所在的那一段，任何一处改错都会让导出的文档结构崩掉。
 * 用例按这些坏结果写。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { splitBlocks } from '../lib/blocks.js'
import { rewriteMarkdownBody } from '../lib/blocks-markdown.js'

const NL = String.fromCharCode(10)
const CR = String.fromCharCode(13)

/** 造一份已打标记的 Markdown：pairs 是 [块 id, 正文] 的数组。 */
function marked(pairs) {
  const out = []
  for (const [id, body] of pairs) {
    out.push('<!-- b:' + id + ' -->')
    out.push(body)
    out.push('')
  }
  return out.join(NL) + NL
}

test('rewriteMarkdownBody：段落换成源码正文，前后段与空行都不动', () => {
  const markdown = marked([
    ['p1-p1', 'the ocr text of the first paragraph'],
    ['p1-p2', 'the ocr text of the second paragraph'],
  ])
  const blocks = splitBlocks([
    { type: 'text', text: 'the ocr text of the first paragraph', page_idx: 0, bbox: [0, 0, 1, 1] },
    { type: 'text', text: 'the source text of the second paragraph', mineru_source: 'the ocr text of the second paragraph', page_idx: 0, bbox: [0, 0, 1, 1] },
  ])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 1)
  assert.ok(result.markdown.includes('the source text of the second paragraph'))
  assert.ok(!result.markdown.includes('the ocr text of the second paragraph'))
  assert.ok(result.markdown.includes('the ocr text of the first paragraph'))
  assert.equal(result.markdown.split(NL).filter(line => line === '').length, 3)
})

test('rewriteMarkdownBody：标题按层级补回 # 前缀', () => {
  const markdown = marked([
    ['p1-h1', '# The ocr title'],
    ['p1-h2', '## 1. Introduction'],
  ])
  const blocks = splitBlocks([
    { type: 'text', text: 'The source title', text_level: 1, mineru_source: 'The ocr title', page_idx: 0, bbox: [0, 0, 1, 1] },
    { type: 'text', text: '1. Introduction', text_level: 2, mineru_source: '1. Introduction', page_idx: 0, bbox: [0, 0, 1, 1] },
  ])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 2)
  assert.ok(result.markdown.includes('# The source title'))
  assert.ok(result.markdown.includes('## 1. Introduction'))
})

test('rewriteMarkdownBody：标题回填时把章节编号从原行捡回来', () => {
  const markdown = marked([
    ['p1-h1', '# 1. Introduction'],
    ['p1-h2', '## 2.1 The ocr subsection'],
    ['p1-h3', '## Appendix'],
  ])
  const blocks = splitBlocks([
    { type: 'text', text: 'Introduction', text_level: 1, mineru_source: '1. Introduction', page_idx: 0, bbox: [0, 0, 1, 1] },
    { type: 'text', text: 'The source subsection', text_level: 2, mineru_source: '2.1 The ocr subsection', page_idx: 0, bbox: [0, 0, 2, 1] },
    { type: 'text', text: 'Appendix', text_level: 2, mineru_source: 'Appendix', page_idx: 0, bbox: [0, 0, 3, 1] },
  ])
  const result = rewriteMarkdownBody(markdown, blocks)
  // 编号在 LaTeX 里是自动生成的，源码标题文本里没有，必须从原行捡回。
  assert.ok(result.markdown.includes('# 1. Introduction'))
  assert.ok(result.markdown.includes('## 2.1 The source subsection'))
  assert.ok(result.markdown.includes('## Appendix'))
})

test('rewriteMarkdownBody：公式段用 $$ 包裹，编号写回', () => {
  const markdown = marked([
    ['p2-e1', '$$' + NL + 'x = 1' + NL + '$$'],
  ])
  const blocks = splitBlocks([
    { type: 'equation', text: '$$' + NL + 'x = 1 \\tag{7}' + NL + '$$', mineru_source: 'x = 1. (7)', page_idx: 1, bbox: [0, 0, 1, 1] },
  ])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 1)
  assert.ok(result.markdown.includes('\\tag{7}'))
})

test('rewriteMarkdownBody：没有 captureText 的块一律不动', () => {
  const markdown = marked([['p1-p1', 'plain text']])
  const blocks = splitBlocks([{ type: 'text', text: 'plain text', page_idx: 0, bbox: [0, 0, 1, 1] }])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 0)
  assert.equal(result.markdown, markdown)
})

test('rewriteMarkdownBody：图与表格所在的那一段原样保留', () => {
  const markdown = marked([
    ['p2-f1', '![](images/x.jpg)' + NL + 'Figure 1: the ocr caption'],
    ['p2-t1', '<table><tr><td>1</td></tr></table>'],
  ])
  const blocks = splitBlocks([
    { type: 'image', img_path: 'images/x.jpg', image_caption: ['Figure 1: the source caption'], mineru_source: 'Figure 1: the ocr caption', page_idx: 1, bbox: [0, 0, 1, 1] },
    { type: 'table', table_body: '<table><tr><td>2</td></tr></table>', table_caption: ['Table 1'], mineru_source: 'Table 1', page_idx: 1, bbox: [0, 0, 1, 1] },
  ])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 0)
  assert.equal(result.markdown, markdown)
})

test('rewriteMarkdownBody：正文段里混进了图片行时整段跳过，并计入 skipped', () => {
  const markdown = marked([
    ['p1-p1', 'a paragraph that carries an image' + NL + '![](images/y.jpg)'],
  ])
  const blocks = splitBlocks([
    { type: 'text', text: 'the source paragraph', mineru_source: 'a paragraph that carries an image', page_idx: 0, bbox: [0, 0, 1, 1] },
  ])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 0)
  assert.equal(result.skipped, 1)
  assert.equal(result.markdown, markdown)
})

test('rewriteMarkdownBody：标记指向不存在的块时计入 unknown，且不动正文', () => {
  const markdown = marked([['p9-p9', 'orphan body']])
  const blocks = splitBlocks([{ type: 'text', text: 'other', mineru_source: 'other ocr', page_idx: 0, bbox: [0, 0, 1, 1] }])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.unknown, 1)
  assert.equal(result.replaced, 0)
  assert.equal(result.markdown, markdown)
})

test('rewriteMarkdownBody：CRLF 文件回填后仍是 CRLF', () => {
  const markdown = ['<!-- b:p1-p1 -->', 'the ocr body', ''].join(CR + NL) + CR + NL
  const blocks = splitBlocks([{ type: 'text', text: 'the source body', mineru_source: 'the ocr body', page_idx: 0, bbox: [0, 0, 1, 1] }])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 1)
  assert.ok(result.markdown.includes(CR + NL))
  assert.ok(!result.markdown.includes(NL + NL))
})

test('rewriteMarkdownBody：混用行尾且没有块可换时逐字节返回原串', () => {
  // 真实形态：MinerU 的 .md 是 CRLF，markBlocks 插入的标记行却是 LF。
  // 一段都没换时必须连行尾一起原样返回 —— 否则每次发布都会白写一遍文件，
  // 连带把目录头记的 mtime+size 身份打乱、触发多余的重建。
  const markdown = '<!-- b:p1-p1 -->' + NL + 'the ocr body' + CR + NL + CR + NL + 'second' + NL
  const blocks = splitBlocks([{ type: 'text', text: 'the ocr body', page_idx: 0, bbox: [0, 0, 1, 1] }])
  const result = rewriteMarkdownBody(markdown, blocks)
  assert.equal(result.replaced, 0)
  assert.equal(result.markdown, markdown)
})

test('rewriteMarkdownBody：空输入与无块时原样返回', () => {
  assert.deepEqual(rewriteMarkdownBody('', []), { markdown: '', replaced: 0, skipped: 0, unknown: 0 })
  assert.equal(rewriteMarkdownBody('text', []).markdown, 'text')
  assert.equal(rewriteMarkdownBody(null, []).markdown, '')
})
