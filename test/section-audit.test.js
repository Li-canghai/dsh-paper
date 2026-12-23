import assert from 'node:assert/strict'
import test from 'node:test'

import { auditSections, contentKinds, previousSectionEvidence, sectionStats, sectionText } from '../lib/section-audit.js'
import { sectionBlocks } from '../lib/reading-order.js'

/**
 * 章节统计与审计：`outline` 的 `chars`、`section` 的正文、`audit` 的判空必须是**同一个口径**。
 *
 * 这一层曾经三处各算一套：`outline` 从标题块算起（含 `## 标题`）、`section` 与空节判定从
 * `index + 1` 算起，于是同一节 `outline` 报 16 字符、`section` 报空，两个结论互相矛盾。
 */

const BLOCKS = [
  { id: 'h1', type: 'heading', level: 1, page: 1, sourceText: 'Paper' },
  { id: 'h2', type: 'heading', level: 2, page: 1, sourceText: '1 Introduction' },
  { id: 'p1', type: 'para', page: 1, sourceText: '正文' },
  { id: 'h3', type: 'heading', level: 2, page: 1, sourceText: '2 Tables Only' },
  { id: 't1', type: 'table', page: 2, sourceText: 'Table 1: caption', html: '<table><tr><td>x</td></tr></table>' },
  { id: 'h4', type: 'heading', level: 2, page: 2, sourceText: '3 Code Only' },
  { id: 'c1', type: 'code', page: 2, sourceText: '', html: '```txt\nbody\n```' },
  { id: 'h5', type: 'heading', level: 2, page: 3, sourceText: '4 Empty' },
]

test('outline 的 chars 与 section 的正文逐字节同口径', () => {
  const stats = sectionStats(BLOCKS)
  for (const entry of stats) {
    const index = BLOCKS.findIndex(block => block.id === entry.blockId)
    // 🔴 空节的 `chars` 是 **0**，不是标题行的长度：`section` 对空节返回
    // `SECTION_TEXT_UNAVAILABLE`、一个字符都不给，`chars` 必须与它同口径。
    const expected = contentKinds(BLOCKS, sectionBlocks(BLOCKS, index)).kinds.length === 0
      ? 0
      : sectionText(BLOCKS, index).length
    assert.equal(entry.chars, expected, entry.blockId)
  }
  assert.equal(stats.find(entry => entry.blockId === 'h5').chars, 0, '只有标题的节报 0')
})

test('contentKinds 分类型报内容，标题块不算内容', () => {
  assert.deepEqual(contentKinds(BLOCKS, sectionBlocks(BLOCKS, 1)).kinds, ['text'])
  assert.deepEqual(contentKinds(BLOCKS, sectionBlocks(BLOCKS, 3)).kinds, ['table'])
  assert.deepEqual(contentKinds(BLOCKS, sectionBlocks(BLOCKS, 5)).kinds, ['code'])
  assert.deepEqual(contentKinds(BLOCKS, sectionBlocks(BLOCKS, 7)).kinds, [], '只有标题的节没有任何内容')
  assert.equal(contentKinds(BLOCKS, sectionBlocks(BLOCKS, 1)).hasText, true)
  assert.equal(contentKinds(BLOCKS, sectionBlocks(BLOCKS, 3)).hasText, false)
})

/**
 * F26：无题注的 `figure` 块必须算本节内容。
 *
 * 判空用的是「renderBlock 出来是不是空串」，过去 figure 不在渲染表里，于是纯图节被判成
 * EMPTY_SECTION、`section` 回 SECTION_TEXT_UNAVAILABLE，模型由此认为这一节没有内容 ——
 * 图还在解析结果里，只是没人说。
 */
test('无题注图块算本节内容，纯图节不是空节（F26）', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 2, page: 1, sourceText: '1 Figures' },
    { id: 'f1', type: 'figure', page: 2, sourceText: '' },
    { id: 'p1', type: 'para', page: 2, sourceText: '正文' },
    { id: 'h2', type: 'heading', level: 2, page: 3, sourceText: '2 Figure Only' },
    { id: 'f2', type: 'figure', page: 3, sourceText: '' },
  ]
  assert.deepEqual(contentKinds(blocks, sectionBlocks(blocks, 0)).kinds, ['text', 'figure'], '混合节两类都在')
  assert.equal(contentKinds(blocks, sectionBlocks(blocks, 3)).hasText, false, '纯图节没有文字')
  assert.deepEqual(contentKinds(blocks, sectionBlocks(blocks, 3)).kinds, ['figure'], '但它是图，不是空')
  assert.deepEqual(auditSections(blocks).filter(issue => issue.code === 'EMPTY_SECTION'), [], '无题注图块不被判成空节')
})

test('audit 的 EMPTY_SECTION 与 section 的判空一致：只有标题才算空', () => {
  const issues = auditSections(BLOCKS)
  const empty = issues.filter(issue => issue.code === 'EMPTY_SECTION').map(issue => issue.blockId)
  assert.deepEqual(empty, ['h5'], '只有 4 Empty 是空节；表格节与代码节都有内容')
})

test('audit 报出 DISPLACED_BLOCKS：数组顺序里在本节、阅读顺序上却属于别的节', () => {
  // 单栏页，几何顺序：C.1(80) → para(120) → C.2(474) → Social values(510) → table(530)。
  // 数组顺序把表格排到了最前面（MinerU 的常见形态），于是按数组切 C.1 会吞掉那张表。
  const blocks = [
    { id: 'p1-h1', type: 'heading', level: 1, page: 1, bbox: [100, 80, 500, 100], sourceText: 'C.1 Prompt' },
    { id: 'p1-t1', type: 'table', page: 1, bbox: [100, 530, 900, 890], sourceText: 'Table body' },
    { id: 'p1-p1', type: 'para', page: 1, bbox: [100, 120, 500, 200], sourceText: 'prompt text' },
    { id: 'p1-h2', type: 'heading', level: 1, page: 1, bbox: [100, 474, 400, 492], sourceText: 'C.2 Results' },
    { id: 'p1-h3', type: 'heading', level: 2, page: 1, bbox: [100, 510, 400, 528], sourceText: 'Social values' },
  ]
  const issues = auditSections(blocks)
  const displaced = issues.find(issue => issue.code === 'DISPLACED_BLOCKS')
  assert.ok(displaced, '应报出块序错位')
  assert.equal(displaced.blockId, 'p1-h1')
  assert.deepEqual(displaced.blocks, ['p1-t1'])
})

test('DISPLACED_BLOCKS 不在父子节上重复报同一组块', () => {
  // 复现 `3c09a211` 的形态：`C Data Construction`(p14) 与 `C.7`(p26) 是父与子，
  // 而 `p38-t1` 在数组里排在 `D Experiments` 之前、几何上却在它之后（归属 D）。
  // 旧口径（区间取到「下一个同级标题」）让父节 C 一路吃到 p38，于是父子各报一次；
  // 新口径（区间取到「下一个任意可见标题」）让父节在第一个子节处就收住，只报一次。
  const blocks = [
    { id: 'p14-h1', type: 'heading', level: 1, page: 14, bbox: [100, 100, 400, 120], sourceText: 'C Data Construction' },
    { id: 'p14-p1', type: 'para', page: 14, bbox: [100, 150, 900, 200], sourceText: 'body' },
    { id: 'p26-h4', type: 'heading', level: 2, page: 26, bbox: [100, 100, 400, 120], sourceText: 'C.7 Licenses' },
    { id: 'p26-p1', type: 'para', page: 26, bbox: [100, 150, 900, 200], sourceText: 'licenses body' },
    { id: 'p38-t1', type: 'table', page: 38, bbox: [100, 200, 900, 600], sourceText: 'Table 7: data' },
    { id: 'p38-h1', type: 'heading', level: 1, page: 38, bbox: [100, 100, 400, 120], sourceText: 'D Experiments' },
    { id: 'p38-p1', type: 'para', page: 38, bbox: [100, 300, 900, 400], sourceText: 'exp body' },
  ]
  const displaced = auditSections(blocks).filter(issue => issue.code === 'DISPLACED_BLOCKS')
  assert.equal(displaced.length, 1, '同一块只报一次')
  assert.equal(displaced[0].blockId, 'p26-h4', '报在离它最近的那个不拥有它的标题下')
  assert.deepEqual(displaced[0].blocks, ['p38-t1'])
})

test('previousSectionEvidence 只认版面证据：资产块或题注行', () => {
  // 标题在 y=657，上方 y=559 是一行题注（`Table 4: …`），归属上一节 B.1。
  const caption = [
    { id: 'p1-h1', type: 'heading', level: 2, page: 1, bbox: [100, 80, 400, 100], sourceText: 'B.1 Claude Sonnet-4' },
    { id: 'p1-p1', type: 'para', page: 1, bbox: [100, 559, 900, 600], sourceText: 'Table 4: DeepSeek-V3.2 backbone. Same benchmark.' },
    { id: 'p1-h2', type: 'heading', level: 2, page: 1, bbox: [100, 657, 400, 680], sourceText: 'B.2 DeepSeek-V3.2 (S/A only)' },
  ]
  const found = previousSectionEvidence(caption, 2)
  assert.equal(found?.blockId, 'p1-p1')
  assert.equal(found?.sectionTitle, 'B.1 Claude Sonnet-4')
  assert.deepEqual(found?.words, ['deepseek-v3.2'])

  // 同样的版面位置，但那一块只是普通正文顺带提到本节标题词 —— 不算证据。
  const prose = [
    { id: 'p2-h1', type: 'heading', level: 2, page: 1, bbox: [100, 80, 400, 100], sourceText: 'I.3 Inference details' },
    { id: 'p2-p1', type: 'para', page: 1, bbox: [100, 559, 900, 600], sourceText: 'For MMLU/GSM8K, we provide the correct answer to an additional judge.' },
    { id: 'p2-h2', type: 'heading', level: 2, page: 1, bbox: [100, 657, 400, 680], sourceText: 'GSM8K Answer Equivalence Evaluator' },
  ]
  assert.equal(previousSectionEvidence(prose, 2), undefined, '普通正文的词重合不是版面证据')
})

test('审计不因空块或坏入参抛错', () => {
  assert.deepEqual(auditSections([]), [])
  assert.deepEqual(sectionStats([]), [])
  assert.equal(sectionText([], 0), '')
  assert.deepEqual(contentKinds([], []).kinds, [])
  assert.equal(previousSectionEvidence([], 0), undefined)
})