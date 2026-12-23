import { headingEntries, headingLevels, headingTitle, visibleHeadingIndexes } from './blocks.js'
import { blockOwners, readingOrder, sectionBlocks } from './reading-order.js'
import { sliceMembersText } from './slicing.js'

/**
 * 一节的正文长度（字符数）。**口径与 `section` 完全一致**：同一份块列表、同一套渲染。
 *
 * 🔴 这里曾经从标题块算起（含 `## 标题` 那一行），而 `section` 与空节判定从 `index + 1`
 * 算起 —— 于是 `outline` 报 16、`section` 报空，同一节两个数。现在三处共用
 * {@link sectionMembers}，`chars` 恒等于 `section` 返回的 `text.length`。
 */
function sectionMembers(blocks, index) {
  return sectionBlocks(blocks, index)
}

/**
 * 一节的渲染正文。与 `section` 返回的 `text` 逐字节相同（同样的块、同样的顺序、同样的渲染）。
 *
 * @param {object[]} blocks 块列表。
 * @param {number} index 标题块下标。
 * @returns {string}
 */
export function sectionText(blocks, index) {
  return sliceMembersText(blocks, sectionMembers(blocks, index))
}

/** Counts include descendants, matching section's default scope. Repeated titles are informational. */
export function sectionStats(blocks, { chars = true } = {}) {
  return headingEntries(blocks).filter(entry => !entry.noise && !entry.toc).map(({ index, title, path }) => {
    const section = { blockId: blocks[index].id, title }
    if (path?.length > 1 && title !== path.at(-1)) section.path = path.join(' / ')
    if (!chars) return section
    // 🔴 空节记 **0**，不是标题行的长度。`section` 对空节返回 `SECTION_TEXT_UNAVAILABLE`、
    // 不给任何正文；这里若报 `## 标题` 的 34 / 37 / 31，就是「目录说这一节有 34 字符、
    // 读出来却什么都没有」—— 同一节两个互相矛盾的结论。`chars` 的语义是「`section`
    // 能给你多少字符」，空节给的正是 0。
    if (contentKinds(blocks, sectionMembers(blocks, index)).kinds.length === 0) return { ...section, chars: 0 }
    return { ...section, chars: sectionText(blocks, index).length }
  })
}

/**
 * 正文里有没有「实质内容」—— 用来判空节与给 `notice` 分类。
 *
 * 返回按优先级排列的**内容类别**，取第一个非空项：
 * - `text`：普通正文段落 / 标题 / 参考文献 / 脚注；
 * - `table`：表格（`renderBlock` 只给 caption 与 HTML，正文不在里面）；
 * - `code`：代码块；
 * - `figure`：图表（只有 caption，图内内容读不到）；
 * - `math`：公式。
 *
 * 🔴 分类型而不是只回「空 / 非空」：`notice` 要能说清「这一节只有一张表」「这一节只有代码」——
 * 只报「没有正文」会让模型以为内容丢了，而它其实就在那里、只是不在文字里。
 *
 * @param {object[]} blocks 块列表。
 * @param {number[]} members 该节的块下标。
 * @returns {{kinds: string[], hasText: boolean}} `kinds` 按上述优先级排序。
 */
const KIND_ORDER = ['text', 'table', 'code', 'figure', 'math']
const TEXT_KINDS = new Set(['heading', 'para', 'note', 'references'])
const KIND_OF_TYPE = { table: 'table', code: 'code', figure: 'figure', math: 'math' }

export function contentKinds(blocks, members) {
  const seen = new Set()
  for (const index of Array.isArray(members) ? members : []) {
    const block = blocks[index]
    // 标题块本身不算内容：一节只有标题时它就是空的，这正是要报出来的那种情况。
    if (block?.type === 'heading') continue
    if (sliceMembersText(blocks, [index]).trim() === '') continue
    seen.add(TEXT_KINDS.has(block?.type) ? 'text' : KIND_OF_TYPE[block?.type] ?? 'text')
  }
  return { kinds: KIND_ORDER.filter(kind => seen.has(kind)), hasText: seen.has('text') }
}

/**
 * 空节时找「正文可能落在上一个节」的**具体证据**。
 *
 * MinerU 常把表格排在标题上方：`5f937bc5` 的 `5.2 Template suite` 读出来是空的，
 * 而 `Table 1: Template suite, seed=42` 那张表在几何上位于标题之上，于是按阅读顺序归给了
 * 上一节 `4 Adapter Protocol`；`afbb0b96` 的 `B.2 DeepSeek-V3.2` 同理（`Table 4: DeepSeek-V3.2
 * backbone` 归给 `B.1`）。这不是解析丢失，是归属问题 —— 但空节只报「没有正文」时，
 * 读者无从知道该去哪儿找。
 *
 * 🔴 **判据必须紧**，宁可漏报也不能乱指：
 * - 只认**非标题块**（标题词与标题词当然会重合，那不是证据）；
 * - 同页、且在**阅读顺序**上位于本节标题之前；
 * - 该块归属**别的节**；
 * - 与本节标题有实词重合，且至少一个重合词长度 ≥ 5（短词如 `table` / `data` 区分度太低）。
 *
 * 全库 3 个空节全部命中且指向正确；收紧前的宽口径会把标题块也算进来，反而失去指向性。
 *
 * @param {object[]} blocks 块列表。
 * @param {number} index 本节标题的块下标。
 * @returns {{blockId: string, sectionTitle: string, words: string[]}|undefined} 找不到证据时 undefined。
 */
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were', 'has', 'have', 'not', 'but',
  'all', 'any', 'can', 'its', 'our', 'their', 'which', 'when', 'where', 'into', 'than', 'then', 'them',
  'these', 'those', 'such', 'only', 'also', 'over', 'under', 'between', 'within', 'without', 'each', 'other',
  'more', 'most', 'some', 'both', 'because', 'while', 'about', 'after', 'before', 'during', 'using', 'used',
  'based', 'via', 'per', 'table', 'figure', 'section', 'case', 'cases', 'results', 'result', 'data', 'model',
  'models', 'shows', 'shown',
])

/** 资产块：归属由几何决定，最容易被 MinerU 排到标题另一侧。 */
const ASSET_TYPES = new Set(['table', 'code', 'figure', 'image', 'math'])

/** 题注行：`Table 4: …` / `Figure 2: …` / `Listing 1: …` —— 资产块的说明行，同样是版面证据。 */
const CAPTION_LINE = /^\s*(?:table|figure|listing|algorithm|scheme)\s*\d+\s*[:.]/i

/** 标题/正文里的实词集合：小写、长度 ≥ 4、去停用词、去纯数字。 */
function contentWords(text) {
  const words = String(text ?? '').toLowerCase().match(/[a-z][a-z0-9.-]{3,}/g) ?? []
  return new Set(words.filter(word => !STOP_WORDS.has(word) && !/^\d/.test(word)))
}

export function previousSectionEvidence(blocks, index) {
  const head = blocks?.[index]
  if (head?.type !== 'heading') return undefined
  const wanted = contentWords(headingTitle(head))
  if (wanted.size === 0) return undefined
  const order = readingOrder(blocks)
  const owners = blockOwners(blocks)
  const titles = new Map(headingEntries(blocks).map(entry => [entry.index, entry.title]))
  const at = order.indexOf(index)
  if (at < 0) return undefined
  for (let position = at - 1; position >= 0; position -= 1) {
    const cursor = order[position]
    const block = blocks[cursor]
    // 同页才算版面邻居：跨页的「上一个块」与本节标题没有版面关系。
    if (block?.page !== head.page) break
    if (block?.type === 'heading') continue
    const owner = owners[cursor]
    if (owner === index) continue
    const common = [...wanted].filter(word => contentWords(block.sourceText).has(word))
    if (!common.some(word => word.length >= 5)) continue
    // 🔴 只认**版面证据**：这一块要么本身就是资产块（表格 / 代码 / 图 / 公式 —— 归属由几何
    // 决定，最容易被排错），要么是资产块的题注行（`Table 4: DeepSeek-V3.2 backbone`）。
    // 普通正文段落与标题的词重合**不算证据**：实测 `6110086c` 的 `GSM8K` 空节，往前
    // 第一个词重合的块是 `I.3 Inference details.` 里一句 `For MMLU/GSM8K, we provide…`，
    // 那只是正文顺带提到，把读者引过去反而误导。宁可不给提示，也不给错提示。
    const asset = ASSET_TYPES.has(block.type)
    const caption = CAPTION_LINE.test(String(block.sourceText ?? ''))
    if (!asset && !caption) continue
    return { blockId: block.id, sectionTitle: String(titles.get(owner) ?? ''), words: common }
  }
  return undefined
}
export function auditSections(blocks) {
  const issues = []
  const ids = new Set()
  for (const block of blocks) {
    if (!block.id || ids.has(block.id)) issues.push({ code: 'DUPLICATE_OR_EMPTY_BLOCK_ID', blockId: block.id ?? '', title: '' })
    ids.add(block.id)
  }
  const titles = new Set()
  const entries = new Map(headingEntries(blocks).map(entry => [entry.index, entry]))
  const levels = headingLevels(blocks)
  const visible = visibleHeadingIndexes(blocks)
  for (const index of visible) {
    const title = entries.get(index).title
    const key = title.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase()
    const members = sectionMembers(blocks, index)
    // 🔴 判空必须**排除标题块自己**：`sliceMembersText` 会把 `## 标题` 渲染出来，
    // 于是「只有标题、没有正文」的节永远判不空。口径与 `section` 的 notice 共用
    // contentKinds —— 那里同样跳过标题块，两边不可能给出互相矛盾的结论。
    if (contentKinds(blocks, members).kinds.length === 0) {
      issues.push({ code: 'EMPTY_SECTION', blockId: blocks[index].id, title })
    }
    if (titles.has(key)) issues.push({ code: 'REPEATED_TITLE', blockId: blocks[index].id, title })
    if (title.length > 300) issues.push({ code: 'LONG_HEADING', blockId: blocks[index].id, title: title.slice(0, 300) })
    titles.add(key)
    // 正文块（非标题）在**块数组**里落在本节的连续区间内、但在阅读顺序里属于别的节 ——
    // 这正是「表被排到正文之前，于是被上一节吞掉」的形态。`section` 现在按阅读顺序切，
    // 所以读出来的正文是对的；这条检查用来暴露「解析结果本身的块序与阅读顺序不一致」，
    // 让读者知道这一篇的块序有版面问题，而不是默默纠正。
    const stray = strayBlocks(blocks, index, members, levels, visible)
    if (stray.length > 0) issues.push({ code: 'DISPLACED_BLOCKS', blockId: blocks[index].id, title, blocks: stray })
  }
  return issues
}

/**
 * 数组区间里、阅读顺序上却不属于本节的块。
 *
 * 只报**非标题**块：标题的归属由层级决定，把它们算进来只会把每个父节都报一遍。
 *
 * 🔴 区间取「到**下一个任意层级的可见标题**为止」，不是「下一个同级或更高级标题」。
 * 后者会让父节把整棵子树的数组区间都算进来，于是同一批块在父节与子节上各报一次 ——
 * 实测 `3c09a211` 的 `C Data Construction`(p14) 与 `C.7`(p26) 都报 `p38-t1/t2`，
 * 而这两个块真正只属于 `D Experiments`。取最近标题后，每个块只在**离它最近的那个
 * 不拥有它的标题**下报一次，父子不重复。
 */
function strayBlocks(blocks, index, members, levels, visible) {
  const own = new Set(members)
  const listed = new Set(visible)
  const strays = []
  let end = blocks.length
  for (let cursor = index + 1; cursor < blocks.length; cursor += 1) {
    if (blocks[cursor]?.type === 'heading' && listed.has(cursor)) { end = cursor; break }
  }
  for (let cursor = index + 1; cursor < end; cursor += 1) {
    if (own.has(cursor)) continue
    if (blocks[cursor]?.type === 'heading') continue
    if (sliceMembersText(blocks, [cursor]).trim() === '') continue
    strays.push(blocks[cursor].id)
  }
  return strays.slice(0, 8)
}