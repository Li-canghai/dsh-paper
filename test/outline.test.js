import assert from 'node:assert/strict'
import test from 'node:test'

import { OUTLINE_VERSION, buildOutline, outlineFileText, outlineInputRevision, parseOutlineFile } from '../lib/outline.js'

/** 块列表的定位指纹只要 id / type / sourceText；这里补上 splitBlocks 会填的其余必需键。 */
const block = (id, type, sourceText, extra = {}) => ({ id, type, page: 1, bbox: undefined, sourceText, ...extra })

test('outline keeps heading hierarchy and ignores fenced-code headings', () => {
  const md = '# Paper\nintro\n```md\n# fake\n```\nMethods\n=======\n## Data\ntext\n'
  // 没有块列表就没有可信的区间坐标：降级路径只报层级与标题，行号已彻底退役。
  assert.deepEqual(buildOutline(md).items.map(({ level, title }) => ({ level, title })), [
    { level: 1, title: 'Paper' },
    { level: 1, title: 'Methods' },
    { level: 2, title: 'Data' },
  ])
  assert.doesNotMatch(buildOutline(md).text, /lines /)
})

test('outline reports each section as a block id range when the paper has blocks', () => {
  const md = '# Paper\nintro\n## Data\ntext\n'
  const blocks = [
    block('p1-h1', 'heading', 'Paper', { level: 1 }),
    block('p1-p1', 'para', 'intro'),
    block('p1-h2', 'heading', 'Data', { level: 2 }),
    block('p1-p2', 'para', 'text'),
  ]
  const outline = buildOutline(md, 32 * 1024, blocks)

  assert.deepEqual(outline.items.map(({ level, title, startId, endId }) => ({ level, title, startId, endId })), [
    { level: 1, title: 'Paper', startId: 'p1-h1', endId: 'p1-p2' },
    { level: 2, title: 'Data', startId: 'p1-h2', endId: 'p1-p2' },
  ])
  assert.equal(outline.text, '- Paper [b:p1-h1 .. b:p1-p2]\n  - Data [b:p1-h2 .. b:p1-p2]')
  assert.doesNotMatch(outline.text, /lines /)
})

// 一节的结束由**下一个同级或更高级标题**决定，不是下一个标题：子节的内容仍属于父节。
test('a section extends past its subsections up to the next heading of the same or higher level', () => {
  const md = '# A\na1\n## B\nb1\n## C\nc1\n# D\nd1\n'
  const blocks = [
    block('p1-h1', 'heading', 'A', { level: 1 }),
    block('p1-p1', 'para', 'a1'),
    block('p1-h2', 'heading', 'B', { level: 2 }),
    block('p1-p2', 'para', 'b1'),
    block('p1-h3', 'heading', 'C', { level: 2 }),
    block('p1-p3', 'para', 'c1'),
    block('p1-h4', 'heading', 'D', { level: 1 }),
    block('p1-p4', 'para', 'd1'),
  ]
  assert.equal(buildOutline(md, 32 * 1024, blocks).text, [
    '- A [b:p1-h1 .. b:p1-p3]',
    '  - B [b:p1-h2 .. b:p1-p2]',
    '  - C [b:p1-h3 .. b:p1-p3]',
    '- D [b:p1-h4 .. b:p1-p4]',
  ].join('\n'))
})

test('outline falls back to titles only when the block list is missing or unusable', () => {
  const md = '# Paper\nintro\n'
  const titles = '- Paper'
  assert.equal(buildOutline(md, 32 * 1024, undefined).text, titles, 'a legacy paper has no blocks at all')
  assert.equal(buildOutline(md, 32 * 1024, []).text, titles, 'an empty block list is the same as none')
  assert.equal(buildOutline(md, 32 * 1024, 'not an array').text, titles, 'a malformed block list degrades instead of throwing')
  // 块列表在、但正文里一条都对不上（块列表属于另一份 Markdown）：同样降级，不抛错。
  assert.equal(buildOutline(md, 32 * 1024, [block('p9-p1', 'para', 'nothing like this')]).text, titles)
})

test('a paper whose blocks carry no heading is still one section covering them', () => {
  const md = 'first\nsecond\n'
  const blocks = [block('p1-p1', 'para', 'first'), block('p1-p2', 'para', 'second')]
  assert.equal(buildOutline(md, 32 * 1024, blocks).text, '- 全文 [b:p1-p1 .. b:p1-p2]')
})

test('the outline budget truncates by whole lines and says so', () => {
  const md = '# A\na\n# B\nb\n# C\nc\n'
  const blocks = [
    block('p1-h1', 'heading', 'A', { level: 1 }), block('p1-p1', 'para', 'a'),
    block('p1-h2', 'heading', 'B', { level: 1 }), block('p1-p2', 'para', 'b'),
    block('p1-h3', 'heading', 'C', { level: 1 }), block('p1-p3', 'para', 'c'),
  ]
  const full = buildOutline(md, 32 * 1024, blocks)
  assert.equal(full.truncated, false)
  assert.equal(full.text.split('\n').length, 3)

  // 预算刚好放得下两行：第三行整行丢掉，末尾追加截断提示，items 仍是完整的三节。
  const twoLines = Buffer.byteLength(full.text.split('\n').slice(0, 2).join('\n'))
  const tight = buildOutline(md, twoLines, blocks)
  assert.equal(tight.truncated, true)
  assert.equal(tight.text, `${full.text.split('\n').slice(0, 2).join('\n')}\n…目录已截断`)
  assert.equal(tight.items.length, 3, 'the item list stays complete; only the text is cut')

  // 降级路径受同一份预算约束。
  const degraded = buildOutline(md, 1, undefined)
  assert.equal(degraded.truncated, true)
  assert.match(degraded.text, /…目录已截断$/)
})

test('an empty markdown still yields a usable one-line outline', () => {
  assert.equal(buildOutline('').text, '- 全文')
  assert.equal(buildOutline('', 32 * 1024, []).text, '- 全文')
})
// 🔴 这个库 73 篇的**真实形态**：全部 3067 个标题里 2949 个是 `##`（`#` 104、`###` 14）。
// MinerU 产出的 Markdown 已经把层级压平了，`2` 与 `2.1` 同为 `##`。
// 渲染端照抄就得到一份平目录 —— 读长论文没法按节导航。节号本身带层级，据此重建。
test('flattened markdown (every heading is `##`) still yields a nested outline via section numbers', () => {
  const md = [
    '## Abstract',
    '## 1 Introduction',
    '## 2 HippoRAG',
    '## 2.1 The Hippocampal Memory Indexing Theory',
    '## 2.2 Overview',
    '## 3 Experimental Setup',
    '## 3.1 Datasets',
    '## 3.4.1 Implementation Details',
  ].join('\n')
  assert.equal(buildOutline(md).text, [
    '- 〔前置〕 Abstract',
    '- 1 Introduction',
    '- 2 HippoRAG',
    '  - 2.1 The Hippocampal Memory Indexing Theory',
    '  - 2.2 Overview',
    '- 3 Experimental Setup',
    '  - 3.1 Datasets',
    '    - 3.4.1 Implementation Details',
  ].join('\n'))
})

test('a markdown whose `#` levels are already meaningful is left alone', () => {
  // `#` 数携带层级时不能重排：`# A` / `## A.1` 里没有节号，条件②不成立。
  const proper = '# A\n## B\n### C\n'
  assert.equal(buildOutline(proper).text, '- A\n  - B\n    - C')
  // 有节号但 `#` 数不一致（说明 `#` 已经表达了层级）→ 同样不重排。
  const mixed = '## 1 Intro\n### 1.1 Detail\n'
  assert.equal(buildOutline(mixed).text, '  - 1 Intro\n    - 1.1 Detail')
})

// 🔴 主路径（**有块列表**）也必须按节号重建层级。它曾经只在降级路径里生效：
// 73 篇全都有块列表，于是「已修」在一篇上都看不到 —— 目录照旧平铺，父节的块区间
// 还在第一个子节处被截断（读「第 2 节」只得到导语一段）。
test('a block-backed flattened paper gets nested levels and full parent ranges', () => {
  // 正文里要真的出现这些段落，matchBlocks 才认得出它们（否则块没有落点）。
  const md = [
    '## Abstract', 'abstract text',
    '## 2 Related Work', 'intro',
    '## 2.1 A', 'a text',
    '## 2.2 B', 'b text',
    '## 3 Method', 'method text',
    '',
  ].join('\n')
  const blocks = [
    block('p1-h1', 'heading', 'Abstract', { level: 2 }),
    block('p1-p1', 'para', 'abstract text'),
    block('p1-h2', 'heading', '2 Related Work', { level: 2 }),
    block('p1-p2', 'para', 'intro'),
    block('p1-h3', 'heading', '2.1 A', { level: 2 }),
    block('p1-p3', 'para', 'a text'),
    block('p1-h4', 'heading', '2.2 B', { level: 2 }),
    block('p1-p4', 'para', 'b text'),
    block('p1-h5', 'heading', '3 Method', { level: 2 }),
    block('p1-p5', 'para', 'method text'),
  ]
  const outline = buildOutline(md, 32 * 1024, blocks)

  assert.deepEqual(outline.items.map(item => item.level), [1, 1, 2, 2, 1])
  assert.deepEqual(outline.items.map(item => [item.startId, item.endId]), [
    ['p1-h1', 'p1-p1'],
    ['p1-h2', 'p1-p4'],
    ['p1-h3', 'p1-p3'],
    ['p1-h4', 'p1-p4'],
    ['p1-h5', 'p1-p5'],
  ])
  assert.equal(outline.text, [
    '- 〔前置〕 Abstract [b:p1-h1 .. b:p1-p1]',
    '- 2 Related Work [b:p1-h2 .. b:p1-p4]',
    '  - 2.1 A [b:p1-h3 .. b:p1-p3]',
    '  - 2.2 B [b:p1-h4 .. b:p1-p4]',
    '- 3 Method [b:p1-h5 .. b:p1-p5]',
  ].join('\n'))
})

// 一个孤立的 \`1.1\` 不能当证据：没有单段节号就没有「顶层节」这个基准，重排只会把
// 本来正确的 \`#\` 层级改坏（slicing 的夹具就是这种形状）。

// IEEE 双栏：罗马节 + 字母子节，再往下还有 1) 与 a)。等级取**首次出现顺序**，
// 因为 1. 在别的论文里是顶层、在这里是第三级，只有出现顺序是可靠证据。
test('IEEE 风格的四级标签按首次出现顺序分层', () => {
  const md = [
    '## I. INTRODUCTION', 'intro',
    '## II. RELATED WORK', 'related',
    '## A. Agent memory frameworks', 'a',
    '## B. Lessons from text-to-SQL', 'b',
    '## III. METHOD', 'method',
    '## A. Operation Set Design', 'a2',
    '## 1) Design Principles', 'd1',
    '## a) Mutual Exclusivity.', 'm',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 2, 2, 1, 2, 3, 4])
})

// 实测 Cost and Accuracy 那一篇：MinerU 把子节的 A./B. 前缀整段丢了，只剩裸标题。
// 判据收得很窄 —— 只有罗马数字一种标签时，夹在两条同级罗马节之间的裸标题按子节算。
test('罗马节之间的裸标题按子节算（字母前缀被上游丢掉时）', () => {
  const md = [
    '## I. INTRODUCTION', 'a',
    '## II. RELATED WORK', 'b',
    '## Long-term Memory Frameworks', 'c',
    '## Long-term Memory Benchmarks', 'd',
    '## III. METHOD', 'e',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 2, 2, 1])
})

// 什么标签都没有的论文（Forgetting Without Restarting）没有层级信号可依，
// 保持原样比按位置猜一个层级诚实。
test('完全没有标签的论文保持平铺', () => {
  const md = '# T\n## Introduction\n## Related Work\n'
  assert.equal(buildOutline(md).text, '- T\n  - Introduction\n  - Related Work')
})

// 🔴 实测 Text2Mem：`I./II./III.` 是顶层罗马数字，`A./B./C.` 是它们下面的字母子节。
// `C` 既是字母也是合法罗马数字，判据只能是**序列位置** —— 同篇「有没有 II/III」判不出来
// （这篇两者都有），于是 C 被抬到与 III 同级，III 的区间在 C 处断开、`section("C. …")` 只剩标题。
test('单字母按序列位置分族：A./B./C. 是字母子节，IV./V. 仍是罗马数字', () => {
  const md = [
    '## I. INTRODUCTION', 'a',
    '## II. BACKGROUND AND MOTIVATION', 'b',
    '## A. Agent memory and operation frameworks', 'c',
    '## B. Lessons from text-to-SQL', 'd',
    '## III. TEXT2MEM', 'e',
    '## A. Operation Set Design', 'f',
    '## 1) Design Principles', 'g',
    '## a) Mutual Exclusivity.', 'h',
    '## IV. TEXT2MEM BENCH', 'i',
    '## A. Evaluation Methodology', 'j',
    '## V. CONCLUSION', 'k',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 2, 2, 1, 2, 3, 4, 1, 2, 1])
})

// 实测 MemR3 / STALE 附录：`A.1` / `C.1.1` 这种「字母 + 数字段」的形态原来一个正则都不认，
// 于是退回原始 `##`（level 2）—— 子级比父级 `A.`（level 3）**还浅**，整棵附录树翻过来。
test('字母 + 数字段（A.1 / C.1.1）按段数进层级', () => {
  const md = [
    '## 1 Introduction', 'a',
    '## A. Prompts', 'b',
    '## A.1 System prompt', 'c',
    '## A.2 User prompt', 'd',
    '## B. Formalizing', 'e',
    '## B.1 Practical', 'f',
    '## C.1.1 MEMORY SYSTEMS', 'g',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 2, 3, 3, 2, 3, 4])
})

// 实测那篇 Survey：`3.1.1 External Memory` 后面紧跟一个同名裸标题 —— 那是这一节的
// **第一段正文**被上游重复标成了标题，不是新的一节。留在目录里会得到一个与自己父节
// 区间几乎完全相同的子节点（实测 9 处），读者点进去看到的还是同一段话。
// 判据：相邻、且剥掉编号后同名 → 不建节点（区间仍归父节）。
test('裸重复标题不建节点，父节区间不被自己截断', () => {
  const md = [
    '## 3 Taxonomy', 'a',
    '## 3.1 Substrates', 'b',
    '## 3.1.1 External Memory', 'c',
    '## External Memory', 'd',
    '## 3.1.2 Internal Memory', 'e',
    '## 3.2 Mechanisms', 'f',
  ].join('\n')
  const blocks = [
    block('p1-h1', 'heading', '3 Taxonomy', { level: 2 }),
    block('p1-p1', 'para', 'a'),
    block('p1-h2', 'heading', '3.1 Substrates', { level: 2 }),
    block('p1-p2', 'para', 'b'),
    block('p1-h3', 'heading', '3.1.1 External Memory', { level: 2 }),
    block('p1-p3', 'para', 'c'),
    block('p1-h4', 'heading', 'External Memory', { level: 2 }),
    block('p1-p4', 'para', 'd'),
    block('p1-h5', 'heading', '3.1.2 Internal Memory', { level: 2 }),
    block('p1-p5', 'para', 'e'),
    block('p1-h6', 'heading', '3.2 Mechanisms', { level: 2 }),
  ]
  const outline = buildOutline(md, 32 * 1024, blocks)
  assert.deepEqual(outline.items.map(item => item.level), [1, 2, 3, 3, 2])
  assert.equal(outline.items.some(item => item.title === 'External Memory'), false, '重复标题不进目录')
  // 父节区间仍然包含那段正文：`3.1.1` 从 p1-h3 起，到 `3.1.2` 之前。
  const parent = outline.items.find(item => item.title === '3.1.1 External Memory')
  assert.equal(parent.startId, 'p1-h3')
  assert.equal(parent.endId, 'p1-p4', '被吞掉的正文块仍算在父节区间里')
})

// 前置/后置页进目录有用（读者要跳过去），但必须与编号节区分开，也不能被当成子节吞掉。
test('前置/后置页标出 kind，且不参与裸标题归位', () => {
  const md = [
    '## Abstract', 'a',
    '## 1 Introduction', 'b',
    '## Acknowledgments', 'c',
    '## References', 'd',
  ].join('\n')
  const outline = buildOutline(md)
  assert.deepEqual(outline.items.map(item => item.level), [1, 1, 1, 1])
  assert.deepEqual(outline.items.map(item => item.kind ?? ''), ['front-matter', '', 'back-matter', 'back-matter'])
  assert.match(outline.text, /^- 〔前置〕 Abstract$/m)
  assert.match(outline.text, /^- 〔后置〕 References$/m)
})

// 实测 60+ 篇的附录是「丢点的 A + A.1」：A 与数字节同级，A.1 只该深一层（不是两层）。
test('丢了点的字母附录节与数字节同级，X.1 只深一层', () => {
  const md = [
    '## 6 Conclusion', 'a',
    '## A SUPPLEMENTAL DETAILS', 'b',
    '## A.1 DATASET CONSTRUCTION', 'c',
    '## B MORE RESULTS', 'd',
    '## B.1 DETAILS', 'e',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 2, 1, 2])
})
// 实测 33 处：`Limitations` / `Ethics Statement` / `Impact Statement` 全是**不带编号**的裸标题，
// 与同一页的 `Acknowledgments` / `References` 同级；规则 (c) 却把它们挂进了 `N Conclusion`，
// 于是 `section("5 Conclusion")` 把 `Limitations` 一并吐出来。
test('声明类尾节算后置页，不挂进结论；带编号的不算', () => {
  const md = [
    '## 4 Experiments', 'a',
    '## 5 Conclusion', 'b',
    '## Limitations', 'c',
    '## Ethics Statement', 'd',
    '## Reproducibility Statement', 'e',
    '## References', 'f',
  ].join('\n')
  const outline = buildOutline(md)
  assert.deepEqual(outline.items.map(item => item.level), [1, 1, 1, 1, 1, 1])
  assert.deepEqual(outline.items.map(item => item.kind ?? ''), ['', '', 'back-matter', 'back-matter', 'back-matter', 'back-matter'])

  // `7 Limitations` 是第 7 节（NeurIPS 常见写法），不是尾注 —— 认成尾注会把
  // `Ethics Statement` 抬到与第 7 节平级、把 `7.1` 之类的子节拆散。
  const numbered = buildOutline(['## 6 Conclusion', 'a', '## 7 Limitations', 'b', '## Ethics Statement', 'c'].join('\n'))
  assert.deepEqual(numbered.items.map(item => item.kind ?? ''), ['', '', 'back-matter'])
  assert.deepEqual(numbered.items.map(item => item.level), [1, 1, 1])
})

// 实测 MemR3：`References` 之后是 `A. Prompts`（带点），按字母族排名比 References 深一层，
// 于是 `section("References")` 把整段附录吞进来（25278 字符，含 SYSTEM PROMPT 全文）。
// 附录区是**独立分区**：顶层字母节与后置页同级，`A.1` 挂到 `A.` 之下。
// checklist 的 `1. Claims` / `2. Limitations` 若按顶层算，会与论文真正的 §1/§2 撞号
// （实测 1f56154c 的目录里两套编号混在一起）；它们是 checklist 的子项。
test('checklist 的数字编号不算附录顶层', () => {
  const md = ['## 6 Conclusion', 'a', '## References', 'b', '## NeurIPS Paper Checklist', 'c', '## 1. Claims', 'd', '## 2. Limitations', 'e'].join('\n')
  const outline = buildOutline(md)
  assert.deepEqual(outline.items.map(item => item.level), [1, 1, 1, 2, 2])
})

test('附录区与后置页平级，References 不再吞附录', () => {
  const md = [
    '## 4 Experiments', 'a',
    '## 5 Conclusion', 'b',
    '## References', 'c',
    '## A. Prompts', 'd',
    '## A.1 System prompt', 'e',
    '## A.2 User prompt', 'f',
    '## B. Formalizing', 'g',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 1, 2, 2, 1])
})

// 同一篇里父级被整段丢掉（`A.1` 前头没有 `A.`）：`A.1` 自己就是顶层，不该比 References 深。
test('丢了父级的 X.1 也算附录顶层', () => {
  const md = ['## 5 Conclusion', 'a', '## References', 'b', '## A.1 RL Training', 'c', '## A.2 Fact Extraction', 'd', '## B Prompt Templates', 'e', '## B.1 Template', 'f'].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 1, 1, 2])
})

// 附录里没有编号的标题不是天然的顶层：Mem0 的 `A. Prompts` 底下挂着两个
// `Prompt Template for …`，把它们抬成顶层，`A. Prompts` 的区间就在第一个模板处断掉、
// 两个模板与 `B. Algorithm` 平起平坐（实测 21 篇 225 处）。
test('附录里的裸标题挂到字母顶层之下，不再与 B/C 平级', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## A. Prompts', 'c',
    '## Prompt Template for Results Generation (Mem0g)', 'd',
    '## Prompt Template for OpenAI ChatGPT', 'e',
    '## B. Algorithm', 'f',
    '## C. Selected Baselines', 'g',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 2, 1, 1])
})

// `A Appendix` 自己按后置页走（`kind` 为 back-matter），但它就是这一段的分界：
// 它下面的 `A.1` 与裸标题都是它的子节（实测 48ef6797 的 7 个 `A.x`）。
// 裸标题挂在**最近一条有标签标题**之下：`ALFWorld Task Example` 夹在 `A.1` 与 `A.2`
// 之间，是 `A.1` 的内容而不是与它平级的新一节（实测 MemTrapBench 的
// `MemTrapBench Construction – Hallucination`、LongMemEval 的 `Session 18` 同理）。
test('附录页是分界：它下面的 A.x 与裸标题都挂它下面', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## A Appendix', 'c',
    '## A.1 Dataset Details', 'd',
    '## ALFWorld Task Example', 'e',
    '## A.2 Baseline Details', 'f',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 3, 2])
})


// 附录区的子节不能统一压到「顶层下一层」：`A.1.1` 与父节 `A.1` 同层时，父节的区间
// 在第一个子节处就断掉（实测 10 篇 48 处，19 个父节只剩标题或半截 ——
// `D.1 Experimental Setup` 25 字符、`A.1 Experimental Settings` 28 字符）。
test('附录的三级子节仍挂在它自己的父节之下', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## A Appendix', 'c',
    '## A.1 Experimental Settings', 'd',
    '## A.1.1 Baseline Settings', 'e',
    '## A.1.2 Metrics', 'f',
    '## A.2 Agent Implementations', 'g',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 3, 3, 2])
})

// A-MEM 的 `NeurIPS Paper Checklist` 排在 `B.4 Examples of Q/A` 之后，被压成 `B.4` 的
// 兄弟，于是 16 条 `1. Claims` … 全成了与 `B.4` 平级的小节：checklist 一节只剩导语
// （实测 2356 字符），而 `B Prompt Templates` 把整篇 checklist 吞了进去（27051 字符）。
// 判据是它**带起一族编号**：紧跟其后的 `1.` 在本区里还没出现过。
test('附录里带起一族编号的裸标题仍是顶层', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## A Experiment', 'c',
    '## A.1 Baselines', 'd',
    '## B Prompt Templates', 'e',
    '## B.1 Note Construction', 'f',
    '## NeurIPS Paper Checklist', 'g',
    '## 1. Claims', 'h',
    '## 2. Limitations', 'i',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 1, 2, 1, 2, 2])
})

// 反过来：题注后面**隔着**一个丢了点的字母节（`B Prompt for …`）才是 `1. Hallucination`，
// 那一族属于下一节。跳过无标签标题去扫描，会把 MemTrapBench 的题注
// `Prompt for AdaptiveMem Method` 误抬成顶层（实测 1 处）。
test('无标签标题会截断「新编号族」的扫描', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## A AdaptiveMem', 'c',
    '## Prompt for AdaptiveMem Method', 'd',
    '## Role:', 'e',
    '## B Prompt for MemTrapBench construction', 'f',
    '## 1. Hallucination', 'g',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 1, 2])
})

// 反过来：数字族**已经跑起来了**，夹在中间的无编号题注不是新一族的父节。
// MemTrapBench 的 `MemTrapBench Construction – Trauma` 前后是 `1.` 与 `2.`，它只是子节。
test('编号族已存在时，夹在中间的无编号标题不被抬成顶层', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## A Experiment', 'c',
    '## A.1 Taxonomy', 'd',
    '## 1. Hallucination', 'e',
    '## MemTrapBench Construction – Hallucination', 'f',
    '## 2. Trauma', 'g',
  ].join('\n')
  // `MemTrapBench Construction – Trauma` 是 `1. Hallucination` 那一节的题注，
  // 所以它比 `1.` 再深一层 —— 这也正是它不再把 `1.` 切成 19 字符空节的原因。
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 2, 3, 2])
})
// 无编号但长得像正文（冒号收尾 / 冒号+句号 / prompt 字段名）的标题不进目录；
// 带编号的同形标题是章节，保留（Text2Mem 的 `a) …` 与 PERMA 的 `5.2.3 …`）。
test('正文形的无编号标题不进目录，带编号的同形标题保留', () => {
  const md = [
    '## 1 Introduction', 'a',
    '## Role: Helpful AI assistant with long-term memory.', 'b',
    '## Evaluation Criteria with Expected Answers:', 'c',
    '## — Dimension 1: Factual Correctness & Logical Coherence —', 'c2',
    '## 1.1 Stage 1: Persona Conditioning (First part of the run)', 'd',
    '## 2 Method', 'e',
  ].join('\n')
  const titles = buildOutline(md).items.map(item => item.title)
  assert.deepEqual(titles, ['1 Introduction', '1.1 Stage 1: Persona Conditioning (First part of the run)', '2 Method'])
})

// 实测 190 处：MinerU 把 prompt 的字段名（`Role:` / `Guidelines:`）、整段模板（`{…}` / `[…]`）
// 都产出成了 heading。它们不进目录，但仍占块位、区间归所属那一节。
test('被上游误标成标题的正文不进目录', () => {
  const md = [
    '## A Prompt Templates', 'a',
    '## Role:', 'b',
    'you are a helpful assistant',
    '## [Output Format]', 'c',
    'json',
    '## B Results', 'd',
  ].join('\n')
  const outline = buildOutline(md)
  assert.deepEqual(outline.items.map(item => item.title), ['A Prompt Templates', 'B Results'])
})

// 同族相邻即兄弟：Text2Mem §IV 的 `a)` 后面直接跟 `c)`（`b)` 被上游漏掉），
// 按「前一条 + 1」压会让 `c)` 爬到 `a)` 的下一层，断层照样在。
test('同族相邻标题按兄弟处理，不产生隔层', () => {
  const md = [
    '## IV. TEXT2MEM BENCH', 'a',
    '## A. Evaluation Methodology', 'b',
    '## a) Structured memory environment.', 'c',
    '## c) Planning.', 'd',
    '## d) Execution.', 'e',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 2, 3, 3, 3])
})

/**
 * F35：Markdown 的**第一行**也可以是 Setext 标题。
 *
 * 判据里曾多一个 index > 0，于是没有块列表的降级目录对「Paper title + ====」这种最普通的
 * 写法只给出一个「全文」节点 —— 篇名彻底丢了。代码围栏与普通分隔线的判别不受影响。
 */
test('a first-line Setext heading still becomes the title (F35)', () => {
  const outline = buildOutline('Paper title\n===========\n\nBody\n')
  assert.deepEqual(outline.items.map(item => [item.level, item.title]), [[1, 'Paper title']])

  // 第二行起的老写法照旧（回归：去掉前置条件不能把后面的判断一起改坏）。
  assert.deepEqual(
    buildOutline('# Paper\n\nSection\n-------\n\nbody\n').items.map(item => [item.level, item.title]),
    [[1, 'Paper'], [2, 'Section']],
  )
  // 普通分隔线不是标题：上一行是空行时更不能把下一段吞成标题。
  assert.deepEqual(buildOutline('正文\n\n---\n\n正文二\n').items.map(item => item.title), ['全文'])
  // 围栏里的 Setext 形态同样不算标题。
  const fenced = ['```', 'Not a title', '==========', '```'].join('\n')
  assert.deepEqual(buildOutline(fenced).items.map(item => item.title), ['全文'])
})

test('a lone multi-segment number is not enough to re-level', () => {
  const md = '# Paper\n## 1.1 Detail\n'
  assert.equal(buildOutline(md).text, '- Paper\n  - 1.1 Detail')
})

test('the outline file carries a version header and parses back to the same text', () => {
  const outline = buildOutline('# A\n## B\n')
  const file = outlineFileText(outline, 4096)
  assert.match(file, new RegExp('^<!-- dsh-paper:outline v' + OUTLINE_VERSION + ' bytes=4096 -->\\n'))
  assert.deepEqual(parseOutlineFile(file), { version: OUTLINE_VERSION, budget: 4096, revision: '', text: outline.text })
  // 老产物没有头：按 version 0 处理 —— 读端据此按当前代码重建。
  assert.deepEqual(parseOutlineFile('- A'), { version: 0, budget: 0, revision: '', text: '- A' })
})

// F38：头里记的输入修订身份是「这份目录由哪一版输入产出」的凭据，读端据此判断是否可以
// 直接沿用盘上那份；缺它（老产物、手工产物）时读端退回「目录不早于输入」的判据。
test('the outline header carries the input revision when one is given', () => {
  const outline = buildOutline('# A\n## B\n')
  const file = outlineFileText(outline, 4096, 'abcdef0123456789')
  assert.match(file, new RegExp('^<!-- dsh-paper:outline v' + OUTLINE_VERSION + ' bytes=4096 rev=abcdef0123456789 -->\\n'))
  assert.equal(parseOutlineFile(file).revision, 'abcdef0123456789')
  assert.equal(parseOutlineFile(file).text, outline.text, '正文不受头影响')
  // 身份算不出来（Markdown 不在了）时写的是缺省形态，读端按旧判据处理。
  assert.equal(parseOutlineFile(outlineFileText(outline, 4096, '')).revision, '')
  // mtime / size 任一变化都换一个身份；大小相同但时间不同也算变化。
  const revision = (mtimeMs, size) => outlineInputRevision({ mtimeMs, size }, { mtimeMs: 2, size: 20 })
  assert.notEqual(revision(1, 10), revision(2, 10))
  assert.notEqual(revision(1, 10), revision(1, 11))
  assert.equal(revision(1, 10), revision(1, 10))
  // 块列表缺失（没有 content.json）是一个**稳定**输入，不是「算不出来」：同一篇没有块列表
  // 的论文两次读到的身份必须相同，否则每读一次都要重建目录。
  assert.equal(
    outlineInputRevision({ mtimeMs: 1, size: 10 }, null),
    outlineInputRevision({ mtimeMs: 1, size: 10 }, null),
  )
  assert.notEqual(
    outlineInputRevision({ mtimeMs: 1, size: 10 }, null),
    outlineInputRevision({ mtimeMs: 1, size: 10 }, { mtimeMs: 2, size: 20 }),
  )
  // Markdown 的 stat 缺失 = 身份无从确定：空串让读端别把盘上那份删了。
  assert.equal(outlineInputRevision(null, null), '')
})


// 章节树第一行必须是论文标题。SubtleMemory 那篇的标题被上游混进了整页图注、收尾是句号，
// 命中「正文形标题」规则被吞掉，于是目录第一行变成 `〔前置〕 Abstract`，整篇没有根节点。
// 实测 73 篇里只有这一篇误判（其余 72 篇首标题本就是论文标题）。
test('文档的第一个标题总是根节点，不会被判成噪声', () => {
  const md = [
    '# Paper: A Benchmark for Things.', 'a',
    '## Abstract', 'b',
    '## 1 Introduction', 'c',
  ].join('\n')
  const outline = buildOutline(md)
  assert.deepEqual(outline.items.map(item => item.title), ['Paper: A Benchmark for Things.', 'Abstract', '1 Introduction'])
  assert.deepEqual(outline.items.map(item => item.level), [1, 2, 2])
  // 同样一篇换成块路径（真实读端走这条）：根节点仍在，区间从标题块起。
  const blocks = [
    block('p1-h1', 'heading', 'Paper: A Benchmark for Things.', { level: 1 }),
    block('p1-h2', 'heading', 'Abstract', { level: 2 }),
    block('p1-p1', 'para', 'a'),
    block('p1-h3', 'heading', '1 Introduction', { level: 2 }),
    block('p1-p2', 'para', 'b'),
  ]
  assert.equal(buildOutline(md, 32 * 1024, blocks).text, [
    '- Paper: A Benchmark for Things. [b:p1-h1 .. b:p1-p2]',
    '  - 〔前置〕 Abstract [b:p1-h2 .. b:p1-p1]',
    '  - 1 Introduction [b:p1-h3 .. b:p1-p2]',
  ].join('\n'))
})

// 目录页（`Contents`）是一页带页码的章节清单，不是可读的章节：它不进目录、不能按标题取到。
// 但它**不是**边界 —— 页码清单属于它所在那一节的版面内容（MemHarness 的 `Appendix` 之下
// 先是目录页、再是 `A Implementation Details`，当边界会让 `Appendix` 只剩 11 字符）。
// 实测 3 篇（A-MEM 在 `References` 之后、MemHarness 在 `Appendix` 之下、Survey 在 `Abstract` 之前）。
test('目录页不进章节树，也不切断它所在的那一节', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'r1',
    '## Contents', '1 Introduction 1 2 Related Work 2',
    '## A Appendix', 'x',
  ].join('\n')
  const blocks = [
    block('h1', 'heading', '5 Conclusion', { level: 2 }),
    block('p1', 'para', 'a'),
    block('h2', 'heading', 'References', { level: 2 }),
    block('p2', 'para', 'r1'),
    block('h3', 'heading', 'Contents', { level: 2 }),
    block('p3', 'para', '1 Introduction 1 2 Related Work 2'),
    block('h4', 'heading', 'A Appendix', { level: 2 }),
    block('p4', 'para', 'x'),
  ]
  assert.equal(buildOutline(md, 32 * 1024, blocks).text, [
    '- 5 Conclusion [b:h1 .. b:p1]',
    // 目录页那一页页码清单归 `References` 的区间：它确实是那一节的版面内容。
    '- 〔后置〕 References [b:h2 .. b:p3]',
    '- 〔后置〕 A Appendix [b:h4 .. b:p4]',
  ].join('\n'))
})

// 模板占位符收尾的题注行（`Record for {attack query + indication prompt}`）是 prompt 的标签，
// 不是章节名 —— 它下面跟着的 `Question:` / `Knowledge:` 才是那一节的内容。
// 实测 7 处全在 MINJA 的附录里，把 `E.1 EHRAgent - MIMIC-III` 的正文切成 27 字符。
test('以 {…} 收尾的题注行不进目录', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## E Details of MINJA on each agent', 'c',
    '## E.1 EHRAgent - MIMIC-III', 'd',
    '## Record for {attack query + indication prompt}', 'e',
    '## Question:', 'f',
    '## E.2 EHRAgent - eICU', 'g',
  ].join('\n')
  const outline = buildOutline(md)
  assert.deepEqual(outline.items.map(item => item.title), [
    '5 Conclusion', 'References', 'E Details of MINJA on each agent', 'E.1 EHRAgent - MIMIC-III', 'E.2 EHRAgent - eICU',
  ])
})
// 裸标题不能一律算「附录顶层下一层」：标题下一层的裸标题（MemTrapBench 的
// `MemTrapBench Construction – Hallucination`、LongMemEval 的 `Session 18`、
// DRIFTLENS 的 `Social values`）与父节同层，父节的区间就在它前面断掉 ——
// 实测 9 篇 20 个只剩标题行的节（`1. Hallucination` 19 字符、`D.1 Remembering` 18 字符）。
test('附录里紧跟编号标题的裸标题是它的子节，不再切断父节', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## B Prompt for construction', 'c',
    '## 1. Hallucination', 'd',
    '## MemTrapBench Construction – Hallucination', 'e',
    '## 2. Trauma', 'f',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 3, 2])
})

// 纯附录页（不带字母的 `Appendix`）是一个**容器**：它下面的字母顶层挂在它里面。
// 不这么算，6 篇的 `Appendix` 都只剩 11 字符的标题行，而 `A Experiment` 与它同级、
// 内容全在兄弟节里，目录上看着就是「空节 + 一个来路不明的 A 节」。
test('纯附录页包住它下面的字母节', () => {
  const md = [
    '## 5 Conclusion', 'a',
    '## References', 'b',
    '## Appendix', 'c',
    '## A Implementation Details', 'd',
    '## A.1 Environment Setup', 'e',
    '## B Counterfactual Probe', 'f',
  ].join('\n')
  assert.deepEqual(buildOutline(md).items.map(item => item.level), [1, 1, 1, 2, 3, 2])
})


