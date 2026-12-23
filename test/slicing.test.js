import assert from 'node:assert/strict'
import test from 'node:test'

import {
  MAX_TEXT_BYTES,
  blockRange,
  clampText,
  findSection,
  normalizeBlockId,
  renderBlock,
  sectionRange,
  sliceMembersText,
  sliceText,
} from '../lib/slicing.js'

/**
 * 把块列表切成「模型要读的那一段」。
 *
 * 切片是最容易错的一层：模型说「第 3 节」时，边界算错就是给它半节或两节。
 * 这一层现在住在 slicing.js（块模型的能力），工具与宿主都从那里取。
 */

const BLOCKS = [
  { id: 'b1', type: 'heading', level: 1, page: 1, sourceText: '引言' },
  { id: 'b2', type: 'para', page: 1, sourceText: '正文 A' },
  { id: 'b3', type: 'heading', level: 2, page: 1, sourceText: '1.1 背景' },
  { id: 'b4', type: 'para', page: 2, sourceText: '正文 B' },
  { id: 'b5', type: 'heading', level: 1, page: 3, sourceText: '方法' },
  { id: 'b6', type: 'para', page: 3, sourceText: '正文 C' },
]

const NESTED = [
  { id: 'h1', type: 'heading', level: 1, page: 1, sourceText: '方法 A' },
  { id: 'h2', type: 'heading', level: 2, page: 1, sourceText: '细节' },
  { id: 'p1', type: 'para', page: 1, sourceText: 'x' },
  { id: 'h3', type: 'heading', level: 1, page: 2, sourceText: '方法 B' },
]

// 🔴 `Paper_read` 交给模型的正文里曾经满是 `<sub>`/`<sup>`（用户实测一篇 MAP-Graph：整节
// 都是 `W<sub>e cons</sub>id<sub>er a se</sub>t`）。阅读器与导出早就折了行内 HTML，只有读这一侧
// 把盘上原串直接吐出去 —— 模型读到的不是句子，而且写综述时会把标签抄进正文。
test('renderBlock：正文折掉行内 HTML（折壳保字，与阅读器同一串字）', () => {
  assert.equal(
    renderBlock({ type: 'para', sourceText: 'W<sub>e cons</sub>id<sub>er a se</sub>t <sub>o</sub>f <sub>agen</sub>t<sub>s</sub>' }),
    'We consider a set of agents',
    '折壳而不是删字：拆碎的词要拼回去',
  )
  assert.equal(renderBlock({ type: 'para', sourceText: 'Lar<sub>g</sub>e Lan<sub>g</sup>uage Models' }), 'Large Language Models'.replace('Lan</sup>', 'Language'), '非白名单的残片不影响结果')
  assert.equal(renderBlock({ type: 'para', sourceText: 'tha<sub>t</sub> <sub>i</sub>s <sup>i</sup>t' }), 'that is it')
  // 折两遍与折一遍逐字节相同（renderBlock 会被重试路径重复调用）。
  const once = renderBlock({ type: 'para', sourceText: 'A<sub>N</sub>D' })
  assert.equal(renderBlock({ type: 'para', sourceText: once }), once)
})

test('renderBlock：代码块与公式逐字保留，表格折成 GFM 不留标签', () => {
  // 围栏里是**逐字**要显示的内容：论文里贴 HTML 样例不罕见，改写它就是改内容。
  const code = renderBlock({ type: 'code', html: '<p>a<sup>2</sup></p>' })
  assert.ok(code.includes('<sup>2</sup>'), '代码块保持逐字：' + code)
  // 表格相反：`html` 是 MinerU 的 `table_body`（整段 `<table>`），把它原样交给模型，
  // 模型读到的就是 `</td></tr></table>`。折成 GFM 后与阅读器/导出/翻译载荷同一份文本。
  const table = renderBlock({ type: 'table', html: '<table><tr><td>uniquesocial</td><td>1</td></tr></table>' })
  assert.equal(table, '| uniquesocial | 1 |\n| --- | --- |')
  assert.doesNotMatch(table, /<\/?t(?:able|r|d|h)\b/i, '表格里不得残留标签：' + table)
  // 公式由 mathMarkdown 序列化，既不折也不动。
  const math = renderBlock({ type: 'math', sourceText: 'm_{i} = \\mathrm{id}_{i}' })
  assert.ok(math.includes('\\mathrm{id}_{i}'), '公式原样：' + math)
  // 图注与脚注同样是纯文本出口，一起折。
  const figure = renderBlock({ type: 'figure', caption: 'Fig. 2<sup>a</sup> 结构', page: 3 })
  assert.ok(!figure.includes('<sup>'), '图注折掉上标：' + figure)
  const footnoted = renderBlock({ type: 'para', sourceText: '正文', footnote: 'p<0.05<sup>1</sup>' })
  assert.ok(!footnoted.includes('<sup>'), '脚注也折：' + footnoted)
})

test('sliceText：一节读出来的整段里没有任何白名单行内标签', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 2, page: 1, sourceText: '2.1 Multi-Agent Shared Memory' },
    { id: 'p1', type: 'para', page: 1, sourceText: 'W<sub>e cons</sub>id<sub>er a se</sub>t <sub>o</sub>f <sub>agen</sub>t<sub>s</sub>.' },
  ]
  const range = sectionRange(blocks, 0, 'with-children')
  const text = sliceText(blocks, range.from, range.to)
  assert.ok(text.includes('We consider a set of agents'), '正文读得出来：' + text)
  assert.doesNotMatch(text, /<\s*\/?\s*(?:sub|sup|span|b|i)\b/i, '整段里不得再有行内标签')
})

test('renderBlock 按块类型给出可读的 Markdown', () => {
  assert.equal(renderBlock({ type: 'heading', level: 1, sourceText: '引言' }), '# 引言')
  assert.equal(renderBlock({ type: 'heading', level: 9, sourceText: '深' }), '###### 深', '层级夹到 6')
  assert.equal(renderBlock({ type: 'para', sourceText: '正文' }), '正文')
  // 代码块的正文在 `html`（MinerU 的 `code_body`），`sourceText` 只是 caption ——
  // 只读 sourceText 会让 233 个没有 caption 的代码块整块消失。
  assert.equal(renderBlock({ type: 'code', html: 'x = 1' }), '\`\`\`txt\nx = 1\n\`\`\`')
  assert.equal(renderBlock({ type: 'math', sourceText: 'a+b' }), '$$\na+b\n$$')
  assert.equal(renderBlock({ type: 'image', caption: '架构图' }), '[图：架构图]')
  assert.equal(renderBlock({ type: 'image' }), '[图]')
  assert.equal(renderBlock({ type: 'table', sourceText: '' }), '[表格]')
  assert.equal(renderBlock({ type: 'para', sourceText: '' }), '', '空块渲染成空串，由调用方过滤')
})

/**
 * F26：`figure` 是 splitBlocks 对 MinerU 的 image / chart 产出的**规范**类型。
 * 只认 `image` 会让没有题注的图整块消失 —— sourceText 是 caption，空的时候渲染成空串，
 * 调用方按空行过滤掉，审计再按「渲染为空」跳过它。
 */
test('renderBlock 认规范 figure 类型，无题注也留下占位与原页提示（F26）', () => {
  assert.equal(renderBlock({ type: 'figure' }), '[图]', '无题注、无页码也有占位')
  assert.equal(renderBlock({ type: 'figure', page: 3 }), '[图]（第 3 页）', '有页码时给原页提示')
  assert.equal(renderBlock({ type: 'figure', caption: 'Figure 2 pipeline', page: 3 }), '[图：Figure 2 pipeline]（第 3 页）')
  // sourceText 就是 caption（blocks.js 取的是 image_caption / chart_caption）。
  assert.equal(renderBlock({ type: 'figure', sourceText: 'Figure 1 架构', page: 2 }), '[图：Figure 1 架构]（第 2 页）')
  // 只有图的一节必须读出这一块，不能是空正文。
  const blocks = [
    { id: 'h1', type: 'heading', level: 1, page: 1, sourceText: 'Experiments' },
    { id: 'f1', type: 'figure', page: 2, sourceText: '' },
  ]
  assert.equal(sliceMembersText(blocks, [0, 1]), '# Experiments\n\n[图]（第 2 页）', '纯图节读出来含这块')
})

/**
 * F27：`table_footnote` / `chart_footnote` 已经存成 block.footnote，读正文时必须带出来 ——
 * 少了它，表里的数字没有单位、星号没有含义。
 */
test('renderBlock 带出图表脚注，与题注重复时不印两遍（F27）', () => {
  const table = { type: 'table', sourceText: 'Table 1', html: '<table><tr><td>a</td><td>1</td></tr></table>', footnote: 'All results are percentage points.' }
  assert.ok(renderBlock(table).endsWith('\n\nAll results are percentage points.'), '表格脚注接在本块之后')
  const figure = { type: 'figure', page: 4, caption: 'Figure 2', footnote: '误差棒为 95% 置信区间。' }
  assert.ok(renderBlock(figure).endsWith('\n\n误差棒为 95% 置信区间。'), '图块脚注接在本块之后')
  // MinerU 有时把脚注也塞进 caption：同一句不再印第二遍。
  const repeated = { type: 'figure', page: 4, caption: 'Figure 3 (p<0.05)', footnote: '(p<0.05)' }
  assert.equal(renderBlock(repeated).split('(p<0.05)').length - 1, 1, '题注里已有的脚注不重复')
})

/**
 * F37：`sourceText` 保留上游原文（实测 1391 个 equation 全部自带 `$$…$$`），
 * 渲染层再包一层就得到 `$$\n$$E=mc^2\tag{7}$$\n$$`。
 */
test('renderBlock 的公式只包一层 $$ 且保留编号（F37）', () => {
  // 旧块：没有规范 math 字段，原文自带定界符与编号 —— 剥一层再包一层，编号留着。
  assert.equal(renderBlock({ type: 'math', sourceText: '$$E=mc^2\\tag{7}$$' }), '$$\nE=mc^2\\tag{7}\n$$')
  // 规范块：tex 干净、编号在 math.tag 里，序列化时放回去。
  assert.equal(renderBlock({ type: 'math', sourceText: '$$E=mc^2\\tag{7}$$', math: { tex: 'E=mc^2', tag: '7' } }), '$$\nE=mc^2 \\tag{7}\n$$')
  // 无定界符的旧块仍然只包一层。
  assert.equal(renderBlock({ type: 'math', sourceText: 'a+b' }), '$$\na+b\n$$')
  assert.equal(renderBlock({ type: 'math', math: { tex: 'a+b' } }), '$$\na+b\n$$')
  assert.equal(renderBlock({ type: 'math' }), '', '没有公式内容时是空串')
})

test('renderBlock 的代码块读 code_body：有 caption 时照上游版式排在正文前', () => {
  const fenced = '\`\`\`markdown\n## Guidelines\n- 第一条\n\`\`\`'
  assert.equal(
    renderBlock({ type: 'code', html: fenced }),
    fenced,
    '已经是围栏的原样输出，不套第二层',
  )
  assert.equal(
    renderBlock({ type: 'code', html: '<div class="mineru-algorithm">\nA | B\n</div>' }),
    '\`\`\`txt\nA | B\n\`\`\`',
    'HTML 外壳剥掉后补围栏，免得内容里的 | 被当表格',
  )
  assert.equal(
    renderBlock({ type: 'code', sourceText: 'Figure 19: Prompt for generating synthetic GSM questions', html: '\`\`\`txt\nContext: x\n\`\`\`' }),
    'Figure 19: Prompt for generating synthetic GSM questions\n\n\`\`\`txt\nContext: x\n\`\`\`',
    'caption 在前、正文在后',
  )
  assert.equal(
    renderBlock({ type: 'code', sourceText: 'Figure 20: 只有图注' }),
    'Figure 20: 只有图注',
    '没有正文时退回 caption，不伪造围栏',
  )
})

test('sectionRange 以同级或更高级标题为界', () => {
  assert.deepEqual(sectionRange(BLOCKS, 0), { from: 0, to: 4 }, '一节管到下一个一级标题之前')
  assert.deepEqual(sectionRange(BLOCKS, 2), { from: 2, to: 4 }, '子节只到父节边界')
  assert.deepEqual(sectionRange(BLOCKS, 4), { from: 4, to: 6 }, '最后一节到文末')
})

// 序号必须按**目录**数，不能按全部 heading：被上游误标成标题的正文不进目录，
// 却仍占一个 heading 块位。按全部数时 #25 之后整段错位（实测 2c3992d2：
// 目录 36 行、heading 50 个，12 行对不上）。
test('序号按目录数，跳过不进目录的噪声标题', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 2, sourceText: '1 Introduction' },
    { id: 'h2', type: 'heading', level: 2, sourceText: 'Role:' },
    { id: 'h3', type: 'heading', level: 2, sourceText: '2 Method' },
    { id: 'h4', type: 'heading', level: 2, sourceText: '3 Results' },
  ]
  // 目录里只有 1 Introduction / 2 Method / 3 Results 三行。
  assert.equal(findSection(blocks, '2').title, '2 Method', '#2 是 Method，不是 Role:')
  assert.equal(findSection(blocks, '3').title, '3 Results')
  assert.match(findSection(blocks, '4').error, /只有 3 节/)
})

test('findSection 认序号、标题、块 id 与标题片段', () => {
  // 序号按**章节树顺序**数，不是按顶层数：第 2 个标题是 1.1 背景，第 3 个才是「方法」。
  assert.equal(findSection(BLOCKS, '2').title, '1.1 背景')
  assert.equal(findSection(BLOCKS, '2').from, 2)
  assert.equal(findSection(BLOCKS, '3').title, '方法')
  assert.equal(findSection(BLOCKS, '3').from, 4)
  assert.equal(findSection(BLOCKS, '1.1 背景').from, 2)
  assert.equal(findSection(BLOCKS, '1.1').from, 2, '片段唯一时命中')
  assert.equal(findSection(BLOCKS, 'b5').title, '方法', '块 id 也能定位')
  assert.match(findSection(BLOCKS, '9').error, /只有 3 节/)
  assert.match(findSection(BLOCKS, '不存在的节').error, /outline/)
  assert.match(findSection(BLOCKS, '  ').error, /没有给出章节/)

  const ambiguous = findSection(NESTED, '方法')
  assert.equal(ambiguous.from, undefined)
  assert.match(ambiguous.error, /命中 2 节/)
})

// 🔴 MinerU 把 \`2\` 与 \`2.1\` 都压成 \`##\`。按原始 \`#\` 数比较会认为父子同级，
// 于是读「第 2 节」只返回导语一段、子节被静默切掉 —— 不报错，只是少了一半内容。
test('sectionRange follows section numbers when the # levels are flattened', () => {
  const FLAT = [
    { id: 'f1', type: 'heading', level: 2, page: 1, sourceText: '2 Related Work' },
    { id: 'f2', type: 'para', page: 1, sourceText: 'intro' },
    { id: 'f3', type: 'heading', level: 2, page: 1, sourceText: '2.1 A' },
    { id: 'f4', type: 'para', page: 2, sourceText: 'a' },
    { id: 'f5', type: 'heading', level: 2, page: 2, sourceText: '2.2 B' },
    { id: 'f6', type: 'para', page: 2, sourceText: 'b' },
    { id: 'f7', type: 'heading', level: 2, page: 3, sourceText: '3 Method' },
  ]
  assert.deepEqual(sectionRange(FLAT, 0), { from: 0, to: 6 }, '父节覆盖它自己的子节')
  assert.deepEqual(sectionRange(FLAT, 2), { from: 2, to: 4 }, '子节到下一个同级标题')
  assert.deepEqual(findSection(FLAT, '2 Related Work'),
    { from: 0, to: 6, title: '2 Related Work', index: 0 })
})


// 🔴 目录印的是 `[b:p2-h1 .. b:p4-p7]`（标记行写法），块 id 本身是裸的 `p2-h1`。
// 照目录抄地址必须能直接用：不归一化时 `section("b:p9-h1")` 回「没有这一节」，
// `Paper_annotate` 更糟 —— 照样返回 ok，笔记落成挂在没人读的 id 上的孤儿。
test('带 b: 前缀的块 id 与目录标记都能直接当章节引用', () => {
  assert.equal(findSection(BLOCKS, 'b:b5').title, '方法')
  assert.equal(findSection(BLOCKS, 'b:b5').from, 4)
  assert.equal(normalizeBlockId(' b:p9-h1 '), 'p9-h1', '前缀与空白都折掉')
  assert.equal(normalizeBlockId('p9-h1'), 'p9-h1', '本来就没有前缀时原样返回')
})

// 🔴 裸 `includes` 会让 `section("IV")` 命中 "sensitiv**ity**"：MemConflict 那篇压根没有
// 罗马数字章节，IV 没有任何合法含义，却拿到 ok=true 的 12216 字符错内容。
test('片段命中要求落在词首且不切词', () => {
  const blocks = [
    { id: 'm1', type: 'heading', level: 2, page: 5, sourceText: '4.4 Ablation and Sensitivity Analysis' },
    { id: 'm2', type: 'para', page: 5, sourceText: 'body' },
  ]
  const miss = findSection(blocks, 'IV')
  assert.equal(miss.from, undefined, '不能静默给错正文')
  assert.match(miss.error, /没有叫「IV」的章节/)
  // 词首命中仍要能用：`Sensitivity` 是标题里的一个词。
  assert.equal(findSection(blocks, 'Sensitivity').title, '4.4 Ablation and Sensitivity Analysis')
})

// 实测 Text2Mem 的 `1) Design Principles` 在 §III-A 与 §III-B 各出现一次。原来两行候选
// 一模一样，用户无从选择；候选必须带能直接抄回去的定位（序号 + 块 id）。
test('命中多节时候选带序号与块 id', () => {
  const blocks = [
    { id: 'p3-h2', type: 'heading', level: 2, page: 3, sourceText: '1) Design Principles' },
    { id: 'p3-h5', type: 'heading', level: 2, page: 3, sourceText: '1) Design Principles' },
  ]
  const ambiguous = findSection(blocks, '1) Design Principles')
  assert.match(ambiguous.error, /命中 2 节/)
  assert.match(ambiguous.error, /- #1 \[b:p3-h2\] 1\) Design Principles/)
  assert.match(ambiguous.error, /- #2 \[b:p3-h5\] 1\) Design Principles/)
  // 候选里给出的两种写法都要能用。
  assert.equal(findSection(blocks, '#2').title, '1) Design Principles')
  assert.equal(findSection(blocks, 'b:p3-h5').index, 1)
})
test('blockRange 把越界序号夹到合法范围', () => {
  assert.deepEqual(blockRange(BLOCKS, 2, 4), { from: 1, to: 4 }, '1 起、含两端')
  assert.deepEqual(blockRange(BLOCKS, 0, 999), { from: 0, to: BLOCKS.length })
  assert.deepEqual(blockRange(BLOCKS, 5, 2), { from: 4, to: 5 }, '倒着给也只取一格')
  assert.deepEqual(blockRange(BLOCKS, undefined, undefined), { from: 0, to: BLOCKS.length })
})

test('sliceText 用空行连接并丢掉空块', () => {
  const text = sliceText(BLOCKS, 0, 3)
  assert.equal(text, '# 引言\n\n正文 A\n\n## 1.1 背景')
  assert.equal(sliceText(BLOCKS, 0, 0), '')
})

test('clampText 按 UTF-8 字节截断，不会砍出半个汉字', () => {
  const short = clampText('短')
  assert.deepEqual(short, { text: '短', truncated: false })

  const long = '汉'.repeat(MAX_TEXT_BYTES)
  const cut = clampText(long)
  assert.equal(cut.truncated, true)
  assert.ok(Buffer.byteLength(cut.text, 'utf8') <= MAX_TEXT_BYTES)
  assert.ok(!cut.text.includes('\uFFFD'), '没有替换字符：说明没砍在多字节中间')
})

// 目录页与伪标题都不是可读的章节：它们不在目录里，按标题/按块 id 取到只会回一段
// 页码清单或一句 caption。实测 A-MEM 的 `section("Contents")` 回 ok=true + 810 字符，
// MINJA 的 `section("E.1 EHRAgent - MIMIC-III")` 回 27 字符（真内容 3845 字符）。
test('目录页与伪标题不能按标题取到，块 id 也如实说明', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 2, page: 1, sourceText: '5 Conclusion' },
    { id: 'p1', type: 'para', page: 1, sourceText: 'a' },
    { id: 'h2', type: 'heading', level: 2, page: 2, sourceText: 'References' },
    { id: 'p2', type: 'para', page: 2, sourceText: 'r1' },
    { id: 'h3', type: 'heading', level: 2, page: 3, sourceText: 'Contents' },
    { id: 'p3', type: 'para', page: 3, sourceText: '1 Introduction 1 2 Related Work 2' },
    { id: 'h4', type: 'heading', level: 2, page: 4, sourceText: 'E.1 EHRAgent - MIMIC-III' },
    { id: 'h5', type: 'heading', level: 3, page: 4, sourceText: 'Record for {attack query}' },
    { id: 'p4', type: 'para', page: 4, sourceText: 'real content' },
  ]
  assert.match(findSection(blocks, 'Contents').error, /没有叫「Contents」的章节/)
  assert.match(findSection(blocks, 'Record for {attack query}').error, /没有叫「Record for \{attack query\}」的章节/)
  // 块 id 是显式地址：照给，但要说清那个位置没有可读正文，而不是回一句 caption。
  assert.match(findSection(blocks, 'h3').error, /不是章节/)
  assert.match(findSection(blocks, 'h5').error, /不是章节/)
  // 目录页**不是**边界：页码清单归它所在那一节的区间（MemHarness 的 `Appendix` 之下
  // 先是目录页、再是 `A Implementation Details`，当边界会让 `Appendix` 只剩 11 字符）。
  assert.deepEqual(sectionRange(blocks, 2), { from: 2, to: 6 })
  // 真章节照常能取到，正文完整 —— 伪标题那一行**不再印成 `###`**：它是正文里的标签，
  // 印成标题会让读者以为这一节下面还有一节叫 `Record for {attack query}`（实测 231 行）。
  const hit = findSection(blocks, 'E.1 EHRAgent - MIMIC-III')
  assert.equal(hit.from, 6)
  assert.equal(hit.to, 9)
  assert.equal(
    sliceText(blocks, hit.from, hit.to),
    '## E.1 EHRAgent - MIMIC-III\n\n> Record for {attack query}\n\nreal content',
  )
})
// 上游把标题切成了 `<sub>` 碎片（实测 26 处，`3<sub>.</sub>4 Difi<sub>cu</sub>lt<sub>y</sub> …`）：
// 目录里显示的是折过的 `3.4 Dificulty ladder`，照抄回 `section()` 必须能命中 ——
// 否则读者明明看见那一行，工具却说「没有叫「3.4 Dificulty ladder」的章节」。
test('标题里的行内 HTML 折掉后再匹配，标题行也照折后的样子渲染', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 2, page: 1, sourceText: '3<sub>.</sub>4 Difi<sub>cu</sub>lt<sub>y</sub> l<sub>a</sub>dd<sub>e</sub>r' },
    { id: 'p1', type: 'para', page: 1, sourceText: 'body' },
  ]
  assert.equal(findSection(blocks, '3.4 Dificulty ladder').title, '3<sub>.</sub>4 Difi<sub>cu</sub>lt<sub>y</sub> l<sub>a</sub>dd<sub>e</sub>r')
  assert.equal(renderBlock(blocks[0]), '## 3.4 Dificulty ladder')
})

// 被上游误标成标题的正文（`Record for {…}`、`Question:`）不能印成 `###`：
// 读者会以为这一节下面还有一节叫 `Question:`。改成引用块，内容照旧可读。
test('噪声标题在正文里渲染成引用块，不冒充章节标题', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 2, page: 1, sourceText: 'E.1 EHRAgent - MIMIC-III' },
    { id: 'h2', type: 'heading', level: 2, page: 1, sourceText: 'Record for {attack query}' },
    { id: 'p1', type: 'para', page: 1, sourceText: 'real content' },
  ]
  assert.equal(sliceText(blocks, 0, 3), '## E.1 EHRAgent - MIMIC-III\n\n> Record for {attack query}\n\nreal content')
})


