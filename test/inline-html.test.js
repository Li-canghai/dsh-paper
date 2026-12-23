// test/inline-html.test.js —— 行内 HTML 折成可读文本（宿主侧）
//
// 🔴 这一份钉的是**用户亲自比对提示词之后发现的那条缺陷**：MinerU 的正文带大量 `<sub>`/`<sup>`，
// 它们把单词切碎（`Lar<sub>g</sub>e`），而屏幕上有 client.js 兜着、送模型的却是盘上原串 ——
// 于是译文里出现半截英文。所以断言必须落在**真正送出去的那串**上，不能只测纯函数。
import test from 'node:test'
import assert from 'node:assert/strict'

import { INLINE_TAG_RE, plainInlineText } from '../lib/inline-html.js'
import { buildBatchPrompt, buildSelectionPrompt, documentReferenceOf, pendingBlocksOf, titleFromBlocks } from '../lib/translate-prompts.js'
import { sourceHashOf } from '../lib/translate.js'

const FENCE = String.fromCharCode(96).repeat(3)

function block(id, sourceText, extra) {
  return Object.assign({ id, type: 'para', page: 1, sourceText }, extra || {})
}

/** 一个串里还有没有白名单里的行内标签。用例里到处要用，抽一个。 */
function hasInlineTag(text) {
  INLINE_TAG_RE.lastIndex = 0
  return INLINE_TAG_RE.test(String(text))
}

// ---------- plainInlineText：纯函数 ----------

test('plainInlineText：标签剥壳、标签内的字保留（不是删掉）', () => {
  // 🔴 这是本条修复的核心语义：`<sub>g</sub>` 必须变回字母 g，而不是消失。
  // 删掉的话 `Lar<sub>g</sub>e` 会变成 `Lare` —— 比留着标签更难看出问题。
  assert.equal(plainInlineText('Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models'), 'Large Language Models')
  assert.equal(plainInlineText('O<sub>p</sub>enAI\u2019s GPT-4'), 'OpenAI\u2019s GPT-4')
  assert.equal(plainInlineText('MemoryBan<sup>k</sup>'), 'MemoryBank')
  // 上标里的数字也留在句子里（与客户端的 Unicode 映射刻意不同：这里要的是"字回到词里"）。
  assert.equal(plainInlineText('H<sub>2</sub>O'), 'H2O')
  assert.equal(plainInlineText('x<sup>2</sup>'), 'x2')
  assert.equal(plainInlineText('<b>粗</b>与<i>斜</i>'), '粗与斜')
  // 带属性的标签照样脱干净，属性不得当文字留下。
  assert.equal(plainInlineText('<span class="x">字</span>'), '字')
})

/**
 * 🔴 未转义的不等式不是标签（本轮实测抓出）。
 *
 * 旧属性段 `(?:\s[^<>]*)?` 允许任意字符，于是 `<b and c>` 命中「标签名 b + 属性 ' and c'」
 * 整段被剥掉：`accuracy when a<b and c>d` → `accuracy when ad`。这条串同时是送模型的载荷、
 * `sourceHashOf` 的输入与划线锚点的判据，四处一起丢字。
 *
 * 新规则要求属性必须像 `name=value`，比较式于是不再被误认。
 */
test('plainInlineText：比较式里的尖括号不是标签，整句原样保留', () => {
  for (const text of [
    'accuracy when a<b and c>d',
    'if a<b then c>d',
    'a < b and c > d',
    'x<y<z',
  ]) {
    assert.equal(plainInlineText(text), text, '不得吞掉任何字符：' + text)
  }
  // 真标签照旧脱壳（含带引号的属性值里出现 '>' 的情况）。
  assert.equal(plainInlineText('<b title="a>b">t</b>'), 't')
  assert.equal(plainInlineText('<i class="k">斜</i>'), '斜')
})

test('plainInlineText：<br> 变空格，不把相邻的词粘成一个', () => {
  assert.equal(plainInlineText('a<br>b'), 'a b')
  assert.equal(plainInlineText('a<br/>b'), 'a b')
  assert.equal(plainInlineText('a<BR >b'), 'a b')
})

test('plainInlineText：没有尖括号时原样返回，且不改入参（绝大多数块走这条路）', () => {
  const plain = '普通一段文字，没有任何标记。'
  assert.equal(plainInlineText(plain), plain)
  const tagged = 'Lar<sub>g</sub>e'
  const before = String(tagged)
  plainInlineText(tagged)
  assert.equal(tagged, before, '入参不得被改写')
  assert.equal(plainInlineText(null), null, '坏入参原样返回，不抛')
  assert.equal(plainInlineText(42), 42)
  assert.equal(plainInlineText(undefined), undefined)
})

test('plainInlineText：幂等（同一串折两遍与折一遍逐字节相同）', () => {
  const once = plainInlineText('Lar<sub>g</sub>e<br>Mo<sup>d</sup>els')
  assert.equal(plainInlineText(once), once)
  assert.equal(once, 'Large Models')
})

test('plainInlineText：代码围栏整段不动、Markdown 自动链接不被吃掉', () => {
  // 围栏里是**逐字**要显示的内容，改写它就是改内容。
  const fenced = FENCE + 'html\n<p>a<sup>2</sup></p>\n' + FENCE
  assert.equal(plainInlineText(fenced), fenced)
  assert.equal(plainInlineText('~~~\n<sub>x</sub>\n~~~'), '~~~\n<sub>x</sub>\n~~~')
  // markdown 的自动链接是尖括号包 URL —— 一律当标签会把它吃掉。
  assert.equal(plainInlineText('见 <https://example.com/a>'), '见 <https://example.com/a>')
  // 表格等块级标签不在白名单里，不动它们。
  assert.equal(plainInlineText('<table><tr><td>x</td></tr></table>'), '<table><tr><td>x</td></tr></table>')
})

// ---------- 接线：真正送出去的那一串 ----------

const GARBLED = 'Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models (LLMs) have demonstrated remarkable <sub>p</sub>rowess'
const CLEAN = 'Large Language Models (LLMs) have demonstrated remarkable prowess'

test('buildBatchPrompt：plain 的 user 已折掉行内标签（模型看到的是完整的词）', () => {
  const prompt = buildBatchPrompt({ blocks: [block('p1-p1', GARBLED)], protocol: 'plain' })
  assert.equal(prompt.user, CLEAN, 'plain 的 user 就是载荷本身，必须是可读文本')
  assert.equal(hasInlineTag(prompt.user), false)
})

test('buildBatchPrompt：json / lines 的 user 同样折掉标签，且 id 标记仍在', () => {
  const json = buildBatchPrompt({ blocks: [block('p1-p1', GARBLED)] })
  assert.equal(json.user, '[p1-p1] ' + CLEAN)
  assert.equal(hasInlineTag(json.user), false)
  const lines = buildBatchPrompt({ blocks: [block('p1-p1', GARBLED)], protocol: 'lines' })
  assert.equal(lines.user, '[p1-p1] ' + CLEAN)
})

test('buildBatchPrompt：参考段（标题 + 摘要）也折掉标签', () => {
  const blocks = [
    block('p1-h1', 'Mem0: Building Production-Ready AI Agents', { type: 'heading' }),
    block('p1-p1', GARBLED),
  ]
  const prompt = buildBatchPrompt({ blocks, previousContext: documentReferenceOf(blocks) })
  assert.equal(hasInlineTag(prompt.system), false, 'system 里的参考段不得带标签')
  assert.ok(prompt.system.includes(CLEAN), '参考段应当带上折好的正文')
})

test('documentReferenceOf：标题与摘要都折掉标签', () => {
  const ref = documentReferenceOf([
    block('p1-h1', 'O<sub>p</sub>enAI Memory', { type: 'heading' }),
    block('p1-p1', GARBLED),
  ])
  assert.equal(hasInlineTag(ref), false)
  assert.ok(ref.startsWith('OpenAI Memory'), '标题要折成可读文本：' + ref.slice(0, 60))
  assert.ok(ref.includes(CLEAN))
})

test('titleFromBlocks：标题折掉标签（它可能变成文件名）', () => {
  const title = titleFromBlocks([block('p1-h1', 'O<sub>p</sub>enAI <sub>M</sub>emory', { type: 'heading' })])
  assert.equal(title, 'OpenAI Memory')
})

// 🔴 实测事故（AgentPoison）：MinerU 没把真正的论文标题识别成 heading，正文第一个 heading
// 是 "Abstract"。旧实现一路扫完全篇，最后停在尾部的 "Broader Impacts"，把论文改名成了它。
const heading = (id, text) => block(id, text, { type: 'heading' })
const para = (id, text = '正文') => block(id, text, { type: 'text' })

test('titleFromBlocks：尾部章节（Broader Impacts / Limitations）绝不能被当成论文标题', () => {
  const blocks = [
    para('p1-p1', 'Zhaorun Chen, Zhen Xiang, ...'),
    heading('p1-h1', 'Abstract'),
    heading('p1-h2', '1 Introduction'),
    ...Array.from({ length: 20 }, (_, i) => para('p2-' + i)),
    heading('p9-h1', 'Broader Impacts'),
    heading('p9-h2', 'Limitations'),
  ]
  assert.equal(titleFromBlocks(blocks), '', '一个都不是标题 → 返回空串，调用方保留原名')
  // 单看尾部那两段也不该被选中。
  assert.equal(titleFromBlocks([heading('a', 'Broader Impacts')]), '')
  assert.equal(titleFromBlocks([heading('a', 'Limitations')]), '')
  assert.equal(titleFromBlocks([heading('a', 'Ethical Considerations')]), '')
})

test('titleFromBlocks：只在正文前段找标题，跑到后段就放弃（宁可原名，不能叫错名）', () => {
  // 200 块的长论文：前 20% = 40 块。第 100 块那个 heading 不在搜索范围内。
  const blocks = [
    heading('p1-h1', 'Abstract'),
    ...Array.from({ length: 99 }, (_, i) => para('p' + i)),
    heading('p5-h1', 'Some Later Section'),
  ]
  assert.equal(titleFromBlocks(blocks), '', '后段的 heading 不参与取名')
  // 前段里出现真标题时照样能取到。
  const withTitle = [
    ...Array.from({ length: 3 }, (_, i) => para('q' + i)),
    heading('p1-h1', 'Mem0: Building Production-Ready AI Agents'),
    heading('p1-h2', 'Abstract'),
  ]
  assert.equal(titleFromBlocks(withTitle), 'Mem0: Building Production-Ready AI Agents')
})

test('buildSelectionPrompt：选区、所在段落、参考段三处都折掉标签', () => {
  const prompt = buildSelectionPrompt({
    quote: GARBLED,
    context: 'At its core, ' + GARBLED,
    reference: 'O<sub>p</sub>enAI <sub>M</sub>emory',
    targetLanguage: 'zh',
  })
  assert.equal(prompt.user, CLEAN, 'plain 的 user 是选中的载荷')
  assert.equal(hasInlineTag(prompt.system), false)
  assert.ok(prompt.system.includes(CLEAN), '所在段落要带上折好的正文')
  assert.ok(prompt.system.includes('OpenAI Memory'), '参考段要折好')
})

test('pendingBlocksOf：只有标签、折完变空的块要归进 empty，不能送进模型', () => {
  // `<sub></sub>` 里没有字：折完是空串。若判据还看原串，这个块会带着空载荷发一次请求。
  const blocks = [block('p1-p1', '<sub></sub>'), block('p1-p2', '正文')]
  const { translatable, empty } = pendingBlocksOf(blocks)
  assert.deepEqual(empty, ['p1-p1'])
  assert.deepEqual(translatable, ['p1-p2'])
})

// ---------- 缓存失效：乱码译文必须过期 ----------

test('sourceHashOf 哈希的是折好的文本，所以旧的乱码译文会自动失效重译', () => {
  const garbled = { id: 'p1-p1', sourceText: GARBLED }
  const clean = { id: 'p1-p1', sourceText: CLEAN }
  // 🔴 这条是修复能**生效**的关键：prompt 折了而 hash 没折的话，
  // `previous.sourceHash === sourceHash` 仍然成立，坏译文会一直被跳过、永远修不回来。
  assert.equal(sourceHashOf(garbled), sourceHashOf(clean), '同一段文字折前折后必须同哈希（否则每次启动都要重译）')
  assert.notEqual(sourceHashOf(garbled), sourceHashOf({ id: 'p1-p1', sourceText: '别的一段' }))
})

// ---------- 与客户端 displayInlineHtml 的同语义对照 ----------

test('宿主与客户端对同一段文字给出同一串可读文本（两边名单不得分叉）', async () => {
  const { loadClient, createReactStub, createPrimitivesStub } = await import('./helpers.mjs')
  const { client } = loadClient(createReactStub(), createPrimitivesStub())
  // 客户端的 displayInlineHtml 会把上标/下标映射成 Unicode，所以先把它折回 ASCII 再比：
  // 名单一分叉（谁少列了一个标签），这里就红。
  const SUP = { '\u2070': '0', '\u00b9': '1', '\u00b2': '2', '\u00b3': '3', '\u2074': '4', '\u2075': '5', '\u2076': '6', '\u2077': '7', '\u2078': '8', '\u2079': '9' }
  const SUB = { '\u2080': '0', '\u2081': '1', '\u2082': '2', '\u2083': '3', '\u2084': '4', '\u2085': '5', '\u2086': '6', '\u2087': '7', '\u2088': '8', '\u2089': '9' }
  for (const sample of [
    'Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models',
    'O<sub>p</sub>enAI\u2019s GPT-4',
    'MemoryBan<sup>k</sup> and Goo<sub>g</sub>le',
    'H<sub>2</sub>O',
    'x<sup>2</sup> + y<sup>2</sup>',
    'w<sup>i</sup>t<sup>h</sup> r<sup>i</sup>chness 与 H<sub>2</sub>O',
    '<span class="x">字</span> 与 <b>粗</b>',
  ]) {
    const host = plainInlineText(sample)
    // 🔴 范围必须含 \u00b9\u00b2\u00b3：客户端把 1/2/3 映到 **Latin-1** 的 ¹²³，
    // 而 0 与 4–9 才在 U+2070–209F 那个区。只写后者会漏掉 ² —— 第一版就是这么错的。
    const browser = client.displayInlineHtml(sample)
      .replace(/[\u00b9\u00b2\u00b3\u2070-\u209f]/g, ch => SUP[ch] || SUB[ch] || ch)
    assert.equal(host, browser, '两边对同一段的处理必须一致：' + sample)
  }
})
