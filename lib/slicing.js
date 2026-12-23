/**
 * 把论文的块列表切成「模型要读的那一段」。
 *
 * 独立成模块的理由是**归属**：切章节、按块取区间、按字节封顶，是块模型的能力，
 * 不是"模型侧工具"的能力。过去它们住在 read-tool.js 里，宿主反而反过来 import 工具模块 ——
 * 那是一次方向反了的依赖。现在两边都从这份实现取。
 *
 * 纯函数：只依赖块列表（blocks.js 的产物）与上限常量。
 */

import { headingEntries, headingLevels, headingTitle, mathMarkdown, visibleHeadingIndexes } from './blocks.js'
import { codeSource } from './code-source.js'
import { plainInlineText } from './inline-html.js'
import { tableToGfm } from './table-gfm.js'

/** 一次返回的正文上限。再长模型也读不完，而且会把上下文一次性吃满。 */
export const MAX_TEXT_BYTES = 32 * 1024

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 标题的**规范形**：先折掉行内 HTML，再折空白、转小写。
 *
 * 🔴 折标签绝不能少：MinerU 把不少标题切成了 `<sub>` 碎片（实测 26 处，
 * `3<sub>.</sub>4 Difi<sub>cu</sub>lt<sub>y</sub> …`）。目录里显示的是折过的
 * `3.4 Dificulty ladder …`，照抄回 `section()` 却匹配不上未折的原串 ——
 * 读者明明看见那一行，工具却说「没有叫「3.4 Dificulty ladder」的章节」。
 */
const normalize = value => plainInlineText(textOf(value)).normalize('NFKC').replace(/[‐‑‒–—−]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase()
const literal = value => plainInlineText(textOf(value)).replace(/\s+/g, ' ').trim().toLowerCase()
const canonical = value => literal(value).normalize('NFC')

/**
 * 图表脚注（`table_footnote` / `chart_footnote` / `image_footnote` → `block.footnote`）接在本块之后。
 *
 * caption 与 footnote 是两种东西：caption 是「表 1 各模型的准确率」，footnote 是
 * 「单位为百分点 / * p<0.05」—— 少了它，表里的数字没有单位、星号没有含义。
 * 同一句已经出现在本块渲染结果里就不重复印：MinerU 有时把脚注也塞进 caption。
 *
 * @param {string} rendered 本块已经渲染出的正文。
 * @param {object} block 译文块。
 * @returns {string} 带脚注的正文。
 */
function withFootnote(rendered, block) {
  const footnote = plainInlineText(textOf(block?.footnote)).trim()
  if (footnote === '' || rendered.includes(footnote)) return rendered
  return rendered + '\n\n' + footnote
}

/**
 * 一个块渲染成 Markdown 的那一行/那一段。空块返回空串（调用方按行过滤掉）。
 *
 * @param {object} block 译文块。
 * @param {{noise?: boolean}} [options] `noise` = 这个 heading 块是**被上游误标成标题的正文**：
 *   不再印成 `## …`（那会让读者以为正文里还有一节叫 `Question:`），改成引用块 ——
 *   内容照旧可读，只是不再冒充章节标题。
 */
export function renderBlock(block, options) {
  // 🔴 正文也要折掉行内 HTML（审查 F24 的同一根因，落在**读**这一侧）：MinerU 把大量字母
  // 标成上/下标，`We consider a set` 在盘上是 `W<sub>e cons</sub>id<sub>er a se</sub>t`。
  // 阅读器与导出早就折了（inline-html.js / export.js），只有 `Paper_read` 把原串交给模型 ——
  // 于是模型读到满屏标签，写综述时还会把它们抄进正文。折壳不删字（`<sub>g</sub>` → `g`），
  // 代码围栏整段跳过；表格的块级标签不在这里折，由下面 table 分支的 tableToGfm 折成 GFM。
  const text = plainInlineText(textOf(block?.sourceText))
  const type = textOf(block?.type)
  if (type === 'heading') {
    // 🔴 标题也要折掉行内 HTML：MinerU 把不少标题切成了 `<sub>` 碎片，
    // 照原样印出来就是一串 `3<sub>.</sub>4 Difi<sub>cu</sub>lt…`。
    const title = headingTitle(block)
    if (title === '') return ''
    if (options?.noise === true) return '> ' + title
    const level = Number.isInteger(block?.level) ? Math.min(Math.max(block.level, 1), 6) : 2
    return '#'.repeat(level) + ' ' + title
  }
  // 代码块的正文在 `block.html`（MinerU 的 `code_body`），`sourceText` 只是 caption ——
  // 只读 sourceText 会让 233 个没有 caption 的代码块整块消失（见 code-source.js）。
  // caption 存在时照上游版式排在正文之前：它多半是 `Figure 19: Prompt for …` 这种说明行。
  if (type === 'code') {
    const body = codeSource(block?.html)
    if (body === '') return text
    return text === '' ? body : text + '\n\n' + body
  }
  // 公式的序列化只有一处（blocks.js 的 mathMarkdown）：只包一层 $$、编号要留下。
  if (type === 'math') return mathMarkdown(block)
  // 🔴 `figure` 才是 splitBlocks 对 MinerU 的 image / chart 产出的**规范**类型，`image` 只出现在
  // 手工构造的块与历史数据里。只认后者会让没有题注的图整块消失（sourceText 是 caption，空的），
  // 审计再按「渲染为空」跳过它 —— 于是这一节里的图像证据既不在正文里、也不在「为什么空」里。
  // 占位与页码都不依赖 caption：有没有题注是解析的运气，图在不在是本节的**事实**。
  if (type === 'figure' || type === 'image') {
    const caption = plainInlineText(textOf(block?.caption)).trim() || text
    const page = Number.isSafeInteger(block?.page) && block.page >= 1 ? '（第 ' + block.page + ' 页）' : ''
    return withFootnote((caption === '' ? '[图]' : '[图：' + caption + ']') + page, block)
  }
  if (type === 'table') {
    // 🔴 `html` 是 MinerU 的 `table_body`，整段 `<table>…</table>`，不是可读文本。直接拼进正文
    // 就是把 `</td></tr></table>` 灌进模型读的那一段（实测：读一节返回的正是这些标签）。
    // GFM 才进得了正文，口径与阅读器（client.js 的 tableToGfm）、导出（export.js）、
    // 翻译载荷（translatable-text.js）一致 —— 同一张表四处必须给出同一份文本。
    // 转不出来（没有 <tr>、栅格宽 0）时退回 caption：宁可少一张表，不把标签当正文。
    const gfm = tableToGfm(block?.html)
    return withFootnote([text, gfm].filter(value => value !== '').join('\n\n') || '[表格]', block)
  }
  return text
}

/**
 * 章节树里某一节的边界：从该标题起，到下一个同级或更高级标题之前。
 *
 * 🔴 边界的比较基准必须是**有效层级**（blocks.headingLevels），不能直接读 `block.level`：
 * MinerU 把 `2` 与 `2.1` 都压成 `##`，照原始 `#` 数比较就会认为 `2.1` 与 `2` 同级，
 * 于是读「第 2 节」只返回导语那一段、后面的 2.1–2.3 全被切掉 —— 而且不报错，静默半节。
 * 目录（outline.js）与切片（这里）必须同一套层级，否则「目录里有子节、读出来没有」。
 */
export function sectionRange(blocks, index, scope = 'with-children') {
  const levels = headingLevels(blocks)
  const level = levels.get(index) ?? 2
  // 🔴 噪声标题（被上游标成标题的正文）**不能**当边界：它本来就在这一节里面，
  // 层级是按「比前一条深一层」给的，拿来比较会把父节截成半截。实测 MemR3：
  // `A.1 System prompt of the generate node` 的正文之后紧跟一个被标成标题的
  // `SYSTEM PROMPT`，区间就断在它前面 —— 1723 字符的 prompt 正文与后面的 `A.2`
  // 一起被切掉，读「A.1」只拿到 918 字符的导语。
  // 边界集合与目录同口径：目录页（`Contents`）的页码清单属于它所在那一节的版面内容，
  // 当边界会把 MemHarness 的 `Appendix` 切成 11 字符的标题行。
  const boundary = new Set(visibleHeadingIndexes(blocks))
  let end = blocks.length
  for (let cursor = index + 1; cursor < blocks.length; cursor += 1) {
    if (textOf(blocks[cursor]?.type) !== 'heading') continue
    if (!boundary.has(cursor)) continue
    if (scope === 'self' || (levels.get(cursor) ?? 2) <= level) { end = cursor; break }
  }
  return { from: index, to: end }
}

/**
 * 块 id 的**规范形**：去掉一个前导 `b:`。
 *
 * 目录里印的是 `[b:p2-h1 .. b:p4-p7]`（那是**标记行**的写法），块 id 本身是裸的
 * `p2-h1`。照目录抄来的地址不归一化，`section("b:p9-h1")` 会回「没有这一节」；
 * `Paper_annotate` 更糟 —— 它照样返回 ok，笔记落成一条挂在没人读的 id 上的孤儿边注。
 *
 * @param {unknown} value 裸 id、`b:` 前缀、方括号或完整块标记，可带反引号；不完整包装原样保留。
 * @returns {string}
 */
export function normalizeBlockId(value) {
  let text = textOf(value).trim()
  const code = /^(`+)([^`\r\n]+)\1$/.exec(text)
  if (code) text = code[2].trim()
  const marker = /^<!--\s*b:([^\s<>]+)\s*-->$/.exec(text)
  if (marker) return marker[1]
  const bracketed = /^\[b:([^\s\[\]]+)\]$/.exec(text)
  const id = bracketed ? bracketed[1] : text.startsWith('b:') ? text.slice(2).trim() : text
  return id === '' ? textOf(value).trim() : id
}

/** 目录行给前置/后置页打的标记（`〔前置〕` / `〔后置〕`）。 */
const MATTER_MARK = /^〔(?:前置|后置)〕\s*/

/**
 * 章节引用的规范形：剥掉目录里的装饰（前置/后置页标记、块 id 前缀、`#序号` 的井号）。
 * 读者/模型是**照着目录抄**地址的，抄来的东西必须能直接用。
 */
export function normalizeSectionReference(value) {
  let text = textOf(value).trim()
  if (MATTER_MARK.test(text)) text = text.replace(MATTER_MARK, '').trim()
  const interval = /^\[b:([^\s\[\]]+)\s+\.\.\s+b:[^\s\[\]]+\]$/.exec(text)
  if (interval) text = interval[1]
  text = normalizeBlockId(text)
  const ordinal = /^#(\d+)$/.exec(text)
  return ordinal === null ? text : ordinal[1]
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把模型给的「第几节 / 哪一节」折成一个块区间。
 *
 * 三种写法：1 起的章节序号、标题原文（空白与大小写不敏感）、或一个块 id；标题也可以
 * 只写片段。找不到 / 命中多节时**不猜**，把候选交回去 —— 候选要带**能用来区分的东西**
 * （序号 + 块 id），否则「命中 2 节」下面两行一模一样，等于什么都没说。
 */
export function findSection(blocks, reference, scope = 'with-children') {
  const raw = normalizeSectionReference(reference)
  if (normalize(raw) === '') return { code: 'SECTION_REQUIRED', error: '没有给出章节：可以写标题、1 起的章节序号，或该节的块 id。' }
  // 🔴 可定位的标题只取**进目录**的那些：目录页（`Contents`）与噪声标题都不在里面。
  // 前者按标题取到只会回一页页码清单，后者回的是正文里的伪标题 —— 两者都让调用方
  // 以为「这一节读到了」。实测 A-MEM 的 `section("Contents")` 回 ok=true + 810 字符。
  const listed = visibleHeadingIndexes(blocks)
  const listedSet = new Set(listed)
  const headings = listed.filter(index => textOf(blocks[index]?.type) === 'heading')
  const entries = headingEntries(blocks)
  const titles = new Map(entries.map(entry => [entry.index, entry.title]))

  const ordinal = Number(raw)
  if (Number.isInteger(ordinal) && String(ordinal) === raw && ordinal >= 1) {
    // 🔴 序号按**目录**数，不按全部 heading：被上游误标成标题的正文不进目录，
    // 却仍占一个 heading 块位。按全部数会让 `#25` 之后整段错位
    // （实测 2c3992d2：目录 36 行、heading 50 个，12 行对不上）。
    if (ordinal > headings.length) return { code: 'SECTION_NOT_FOUND', error: '总共只有 ' + headings.length + ' 节，没有第 ' + ordinal + ' 节。先用 outline 看一眼章节树。' }
    const index = headings[ordinal - 1]
    return { ...sectionRange(blocks, index, scope), title: textOf(blocks[index]?.sourceText), index }
  }

  // 块 id 是**显式地址**，照给；但它可能是目录页或伪标题 —— 那种位置没有可读的正文可切，
  // 如实说清楚比回一段页码清单或一句 caption 好。
  const byId = blocks.findIndex(block => textOf(block?.id) === raw)
  if (byId !== -1 && textOf(blocks[byId]?.type) === 'heading') {
    if (!listedSet.has(byId)) {
      return { code: 'NOT_A_SECTION', error: '块 ' + raw + ' 是「' + textOf(blocks[byId]?.sourceText)
        + '」——这个标题不是章节（目录页或被上游误标成标题的正文），没有可读的正文可切。先用 outline 看一眼章节树。' }
    }
    return { ...sectionRange(blocks, byId, scope), title: textOf(blocks[byId]?.sourceText), index: byId }
  }

  // Preserve literal titles and paths before trying canonical text and compatibility aliases.
  let exact = [], pathMatches = []
  for (const form of [literal, canonical, normalize]) {
    const key = form(raw)
    const displayed = headings.filter(index => form(titles.get(index)) === key)
    exact = displayed.length ? displayed : headings.filter(index => form(blocks[index]?.sourceText) === key)
    pathMatches = entries.filter(entry => listedSet.has(entry.index) && entry.path?.some((_, start) => form(entry.path.slice(start).join(' / ')) === key))
    if (exact.length > 0 || pathMatches.length > 0) break
  }
  if (exact.length === 1) return { ...sectionRange(blocks, exact[0], scope), title: textOf(blocks[exact[0]]?.sourceText), index: exact[0] }
  if (pathMatches.length === 1) {
    const index = pathMatches[0].index
    return { ...sectionRange(blocks, index, scope), title: titles.get(index), index }
  }

  // 🔴 片段必须落在**词首且不切词**：裸 `includes` 会让 `section("IV")` 命中
  // "sensitiv**ity**"（实测 MemConflict 因此回了 12216 字符的 4.4 节）—— 那篇根本没有
  // 罗马数字章节，IV 没有合法含义，却拿到 ok=true 的错内容。
  const cjk = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]'
  const delimiter = '[^\\p{L}\\p{M}\\p{N}]'
  let partial = pathMatches.length > 1 ? pathMatches.map(entry => entry.index) : []
  if (partial.length === 0) {
    for (const form of [literal, canonical, normalize]) {
      const wanted = form(raw)
      const boundary = new RegExp('(?:^|' + delimiter + '|(?<=' + cjk + '))' + escapeRegExp(wanted) + '(?=$|' + delimiter + '|' + cjk + ')', 'u')
      partial = headings.filter(index => boundary.test(form(titles.get(index))) || boundary.test(form(blocks[index]?.sourceText)))
      if (partial.length > 0) break
    }
  }
  if (partial.length === 1) return { ...sectionRange(blocks, partial[0], scope), title: textOf(blocks[partial[0]]?.sourceText), index: partial[0] }
  const candidates = (exact.length > 1 ? exact : partial)
  if (candidates.length > 1) {
    const shown = candidates.slice(0, 8)
    // 候选里的 `#序号` 必须与目录同口径 —— 否则照抄候选行反而定位到别的一节。
    const list = shown.map(index => {
      const ordinalOf = listed.indexOf(index) + 1
      const id = textOf(blocks[index]?.id)
      return '- #' + ordinalOf + (id === '' ? '' : ' [b:' + id + ']') + ' ' + titles.get(index)
    }).join('\n')
    return {
      code: 'AMBIGUOUS_SECTION',
      candidates: candidates.map(index => ({ blockId: blocks[index].id, title: titles.get(index), ordinal: listed.indexOf(index) + 1 })),
      error: '「' + raw + '」命中 ' + candidates.length + ' 节，请写全标题、#序号或块 id：\n' + list
        + (candidates.length > shown.length ? '\n（只列前 ' + shown.length + ' 条）' : ''),
    }
  }
  return { code: 'SECTION_NOT_FOUND', error: '没有叫「' + raw + '」的章节。先用 outline 看一眼章节树（也可以用 1 起的章节序号）。' }
}

/** Reject selectors for another action instead of silently expanding the requested content. */
export function validateReadRequest(request) {
  const blockKeys = ['from', 'to', 'blockId', 'span', 'fromBlock', 'toBlock']
  const invalid = [
    ...(request.action === 'blocks' ? [] : blockKeys),
    ...(['section', 'translation'].includes(request.action) ? [] : ['section', 'scope']),
    ...(['outline', 'search'].includes(request.action) ? [] : ['papers']),
  ].filter(key => request[key] !== undefined)
  if (invalid.length > 0) return { ok: false, code: 'INVALID_ARGUMENTS',
    notice: request.action + ' 不支持参数 ' + invalid.join(' / ') + '。' + (invalid.includes('papers')
      ? '单篇动作请只传 paper；多篇请使用 outline 或 search。'
      : '块区间请使用 action="blocks"；章节请使用 action="section" 和 section；续读请使用返回的 nextOffset 作为 offset。') }
  if (request.scope !== undefined && !['self', 'with-children'].includes(request.scope)) {
    return { ok: false, code: 'INVALID_SCOPE', notice: 'scope 必须是 self / with-children。' }
  }
  if (request.scope === 'self' && request.section === undefined) return { ok: false, code: 'INVALID_ARGUMENTS', notice: 'scope="self" 需要 section：请指定当前标题的名称或块 id。读取全文请省略 scope。' }
}

/** Stable block addresses are inclusive. Unknown addresses never fall back to the whole paper. */
export function addressedRange(blocks, request) {
  if (request.span !== undefined && request.blockId === undefined) return { code: 'INVALID_RANGE', error: 'span 必须与 blockId 一起使用。' }
  const addressed = ['blockId', 'fromBlock', 'toBlock'].filter(key => request[key] !== undefined)
  if (addressed.some(key => typeof request[key] !== 'string' || request[key].trim() === '')) return { code: 'BLOCK_REQUIRED', error: '块 id 不能为空。' }
  if ((request.blockId !== undefined && (request.fromBlock !== undefined || request.toBlock !== undefined))
    || (addressed.length > 0 && (request.from !== undefined || request.to !== undefined))) return { code: 'INVALID_RANGE', error: '请使用块 id 或块序号中的一种区间写法。' }
  if (['from', 'to'].some(key => request[key] !== undefined && !Number.isFinite(request[key]))) return { code: 'INVALID_RANGE', error: 'from / to 必须是块序号；块 id 请传 blockId 或 fromBlock / toBlock。' }
  const startId = normalizeBlockId(request.fromBlock ?? request.blockId)
  const endId = normalizeBlockId(request.toBlock)
  if (startId === '' && endId === '') {
    if (request.from !== undefined && request.to !== undefined && request.to < request.from) return { code: 'INVALID_RANGE', error: 'to 不能小于 from。' }
    return blockRange(blocks, request.from, request.to)
  }
  const from = startId === '' ? 0 : blocks.findIndex(block => block.id === startId)
  const last = endId === '' ? undefined : blocks.findIndex(block => block.id === endId)
  if (from < 0 || last === -1) return { code: 'BLOCK_NOT_FOUND', error: '块 id 不存在，请使用原始块 id。' }
  const span = request.span ?? 1
  if (!Number.isSafeInteger(span) || span < 1) return { code: 'INVALID_RANGE', error: 'span 必须是正整数。' }
  const to = last === undefined ? Math.min(blocks.length, from + (request.blockId === undefined ? blocks.length : span)) : last + 1
  if (to <= from) return { code: 'INVALID_RANGE', error: '结束块必须在起始块之后或与它相同。' }
  return { from, to }
}

/**
 * 把一串块下标渲染成一段正文，并记下每个块在正文里的字符区间。
 *
 * 抽出来是为了让「数组区间」与「阅读顺序的块列表」两条入口共用同一套渲染与分页逻辑 ——
 * 两处各写一遍必然漂移（噪声标题的降级、代码块取 html 正文这些只在其中一处生效）。
 *
 * @param {object[]} blocks 块列表。
 * @param {number[]} indexes 要渲染的块下标，顺序即输出顺序。
 * @returns {{text: string, spans: Array<{block: object, from: number, to: number}>, total: number}}
 */
function renderParts(blocks, indexes) {
  const visible = new Set(visibleHeadingIndexes(blocks))
  const spans = []
  const parts = []
  let total = 0
  for (const index of indexes) {
    const block = blocks[index]
    const text = renderBlock(block, { noise: block?.type === 'heading' && !visible.has(index) })
    if (text === '') continue
    if (parts.length > 0) { parts.push('\n\n'); total += 2 }
    spans.push({ block, from: total, to: total + text.length })
    parts.push(text)
    total += text.length
  }
  return { text: parts.join(''), spans, total }
}

/** 数组区间 → 块下标列表。 */
function indexesOf(from, to) {
  const indexes = []
  for (let index = from; index < to; index += 1) indexes.push(index)
  return indexes
}

/** Offset counts UTF-16 characters in the rendered range; every page ends on a Unicode boundary. */
export function slicePage(blocks, from, to, offset = 0) {
  return pageOfParts(renderParts(blocks, indexesOf(from, to)), offset)
}

/**
 * 按**阅读顺序**的块列表切一页正文。与 {@link slicePage} 同口径，坐标换成阅读顺序。
 *
 * @param {object[]} blocks 块列表。
 * @param {number[]} members 该节的块下标（来自 reading-order.sectionBlocks）。
 * @param {number} [offset] 字符偏移。
 */
export function sliceMembersPage(blocks, members, offset = 0) {
  return pageOfParts(renderParts(blocks, Array.isArray(members) ? members : []), offset)
}

/** 渲染结果 → 一页（offset / 截断 / blockIds / 页码）。两条入口共用。 */
function pageOfParts({ text: full, spans, total }, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, code: 'INVALID_OFFSET', notice: 'offset 必须是从 0 起的整数。' }
  if (offset > total || (offset > 0 && /[\uDC00-\uDFFF]/.test(full[offset] ?? '') && /[\uD800-\uDBFF]/.test(full[offset - 1]))) {
    return { ok: false, code: 'INVALID_OFFSET', notice: 'offset 超出正文或落在 Unicode 字符中间，请使用上次的 nextOffset。' }
  }
  let used = 0
  let end = offset
  for (const char of full.slice(offset)) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > MAX_TEXT_BYTES) break
    used += size
    end += char.length
  }
  const covered = spans.filter(span => span.to > offset && span.from < end).map(span => span.block)
  const pages = covered.map(block => block.page).filter(page => Number.isSafeInteger(page) && page > 0)
  return {
    ok: true, text: full.slice(offset, end), offset, totalChars: total,
    truncated: end < total,
    ...(end < total ? { nextOffset: end } : {}),
    blockIds: covered.map(block => block.id),
    pageFrom: pages.length > 0 ? Math.min(...pages) : undefined,
    pageTo: pages.length > 0 ? Math.max(...pages) : undefined,
    notice: '',
  }
}

/** 按块序号（1 起、含两端）取区间，越界自动夹到合法范围。 */
export function blockRange(blocks, from, to) {
  const total = blocks.length
  const start = Number.isFinite(from) ? Math.min(Math.max(Math.floor(from), 1), total) : 1
  const end = Number.isFinite(to) ? Math.min(Math.max(Math.floor(to), start), total) : total
  return { from: start - 1, to: end }
}

/** 块下标列表 → 正文。块之间空一行，块 id 不外露（模型要 id 时用 blockIds 字段）。 */
export function sliceMembersText(blocks, members) {
  // 噪声集合按**整个文档**算（层级与噪声都是全文性质），只对切出来的块生效。
  const visible = new Set(visibleHeadingIndexes(blocks))
  const out = []
  for (const index of Array.isArray(members) ? members : []) {
    const block = blocks[index]
    const noise = block?.type === 'heading' && !visible.has(index)
    const line = renderBlock(block, { noise })
    if (line !== '') out.push(line)
  }
  return out.join('\n\n')
}

/** 区间 → 正文。{@link sliceMembersText} 的数组区间版。 */
export function sliceText(blocks, from, to) {
  return sliceMembersText(blocks, indexesOf(from, to))
}

/** 按 UTF-8 字节上限截断，并如实标记截断。 */
export function clampText(text) {
  if (Buffer.byteLength(text, 'utf8') <= MAX_TEXT_BYTES) return { text, truncated: false }
  // 按字符退，退到装得下为止；避免把一个多字节字符砍成两半。
  let cut = 0
  let bytes = 0
  for (const char of text) {
    bytes += Buffer.byteLength(char, 'utf8')
    if (bytes > MAX_TEXT_BYTES) break
    cut += char.length
  }
  return { text: text.slice(0, cut), truncated: true }
}
