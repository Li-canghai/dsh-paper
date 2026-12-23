/**
 * 块模型：把 MinerU 的 content_list 数组切成**译文块**，并为每块分配稳定 id。
 *
 * 纯函数模块 —— 无 IO、无时钟、无随机数：同一份数组切两次，块的顺序、id 与全部字段
 * 逐字节一致（幂等）。这既是「重解析后仍能对齐」的前提，也让切块逻辑能脱开文件系统测试。
 *
 * 🔴 本模块只做**首次分配**。重解析时的对齐（保留旧 id、新块分新 id、消失块记 tombstone）
 * 是另一个任务；这里只负责把对齐所需的指纹如实填出来：page / bbox / type / sourceText。
 */

import { plainInlineText } from './inline-html.js'
import { codeSource } from './code-source.js'

/**
 * 逐页重复的**纯装饰**内容：页码、页眉、页脚、侧栏文字。
 * 跨 78 份样本 26787 块实测，这四类合计占 12.8%（page_number 1897、header 1120、footer 342、
 * aside_text 80）。它们不产出译文块，**也不占页内序号** —— 占号的话，
 * 重解析时任何一处页眉增减都会把该页后续块的 id 全部顶掉。
 *
 * 🔴 page_footnote **不在**此列：实测 326 个样本全是**正文脚注**而非页脚装饰
 * （"∗Equal contribution."、"See Section 2.2 for a technical description."），
 * 是读者需要的实质内容，故作为 note 块保留。
 */
const SKIPPED_TYPES = new Set(['page_number', 'header', 'footer', 'aside_text'])

/**
 * 表内已知 type → 译文块类型。`text` 刻意不在此表：它按有无 text_level 分成 heading / para。
 * 表外的 type（上游新增种类）由 blockKindOf 兜底为 para，不抛错 —— 少译一类远好过整篇切不出来。
 */
const KIND_BY_TYPE = {
  ref_text: 'references',
  equation: 'math',
  table: 'table',
  chart: 'figure',
  image: 'figure',
  code: 'code',
  page_footnote: 'note',
}

/**
 * 译文块类型 → id 里的类型字母。
 * `list` 目前没有对应的上游 type（12 类实证分布里不存在），先占住字母：将来上游开始产出
 * 列表块时按此走即可，不必再动 id 规则 —— 规则一改，已产出的旧 id 会全部失配。
 */
const LETTER_BY_KIND = { heading: 'h', para: 'p', list: 'l', math: 'e', table: 't', figure: 'f', code: 'c', references: 'r', note: 'n' }

/**
 * 图表/代码类块的字段来源。
 * chart 与 image 同属 figure 但键名不同，故每类给一组候选键，取第一个非空的那个
 * （一块只可能带其中一组，逐键试取比先判 type 再分支更短也更耐上游改名）。
 * `content` 是 image/chart 的正文槽位，实测 78 份样本 1274 项里恒为空串，仅作兜底。
 */
const ASSET_KEYS = {
  table: { caption: ['table_caption'], footnote: ['table_footnote'], html: ['table_body'] },
  figure: { caption: ['chart_caption', 'image_caption'], footnote: ['chart_footnote', 'image_footnote'], html: ['content'] },
  code: { caption: ['code_caption'], footnote: [], html: ['code_body'] },
}

/** 取单个字符串字段；非字符串（含 null / 数字）一律按缺失处理，不隐式转字符串。 */
function textOf(item, key) {
  const value = item?.[key]
  return typeof value === 'string' ? value : ''
}

/**
 * caption / footnote 类字段是 **string[]**（实测 table_caption 最多 7 项，image/chart 最多 5 项）。
 * 逐项 trim、丢掉空串，再用换行拼接：多项时它们通常是「表号 + 说明」这类互补片段，
 * 只取首项会丢内容，拼接则原文顺序与完整度都保住。
 */
function captionOf(item, key) {
  const value = item?.[key]
  if (!Array.isArray(value)) return ''
  return value
    .filter(entry => typeof entry === 'string' && entry.trim() !== '')
    .map(entry => entry.trim())
    .join('\n')
}

/** 按候选键取第一个非空 caption。 */
function firstCaption(item, keys) {
  for (const key of keys) {
    const text = captionOf(item, key)
    if (text !== '') return text
  }
  return ''
}

/** 按候选键取第一个非空字符串字段。 */
function firstText(item, keys) {
  for (const key of keys) {
    const text = textOf(item, key)
    if (text !== '') return text
  }
  return ''
}

/** 外层 `$$…$$`。实测 1391 个 equation 全部带这层包装，但仍按可选处理。 */
const EQUATION_WRAP = /^\s*\$\$([\s\S]*?)\$\$\s*$/
/** 公式编号 `\tag{n}`。实测 1391 个 equation 里 1023 个带编号，无 `\tag*` 形态。 */
const EQUATION_TAG = /\\tag\s*\{([^{}]*)\}/

/**
 * 拆开外层 `$$` 与 `\tag{n}` 编号。
 * 二者必须分开存：tex 是要渲染/翻译的内容，tag 是公式编号，混在一个字符串里两者都没法单独用。
 * 无包装、无编号时各自降级为原样，不抛错。
 */
function equationOf(item) {
  const raw = textOf(item, 'text')
  const wrapped = EQUATION_WRAP.exec(raw)
  const body = wrapped ? wrapped[1] : raw
  const tag = EQUATION_TAG.exec(body)
  const tex = (tag ? body.replace(EQUATION_TAG, '') : body).trim()
  return { tex, ...(tag ? { tag: tag[1].trim() } : {}) }
}

/** 行间公式的包装。序列化只有这一处用，包几层由调用方决定不了。 */
function wrapEquation(body) {
  return body === '' ? '' : `$$\n${body}\n$$`
}

/**
 * 公式块的 **Markdown 序列化**：唯一一处，`Paper_read` 与 HTML 导出都从这里取。
 *
 * 🔴 两条不变量，各自对应一个实测缺陷：
 * - **只包一层 `$$`**。`sourceText` 保留的是上游原文（实测 1391 个 equation 全部自带
 *   `$$…$$`），渲染层再包一层就得到 `$$\n$$E=mc^2\tag{7}$$\n$$`；
 * - **编号不能丢**。`\tag{n}` 已由 {@link equationOf} 拆进 `math.tag`，序列化时必须放回去 ——
 *   否则正文里的「公式 (7)」在离线导出里没有对应物，读者核不了。
 *
 * 旧块（没有 `math` 字段的历史译文）退回 `sourceText`：先剥掉已有定界符，再包一层，
 * 编号原样留在公式体里。
 *
 * @param {object} block 译文块。
 * @returns {string} 行间公式 Markdown；没有公式内容时是空串。
 */
export function mathMarkdown(block) {
  const tex = typeof block?.math?.tex === 'string' ? block.math.tex.trim() : ''
  if (tex !== '') {
    const tag = typeof block?.math?.tag === 'string' ? block.math.tag.trim() : ''
    return wrapEquation(tag === '' ? tex : `${tex} \\tag{${tag}}`)
  }
  const raw = typeof block?.sourceText === 'string' ? block.sourceText.trim() : ''
  if (raw === '') return ''
  return wrapEquation(EQUATION_WRAP.test(raw) ? EQUATION_WRAP.exec(raw)[1].trim() : raw)
}

/**
 * 页码从 **1** 开始（上游 page_idx 是 0-based）。
 * page_idx 缺失或非法时归到第 1 页 —— 实测 26787 块缺失率为 0，但用 0 会生成 "p0-…"，
 * 与「页码从 1 开始」的约定直接冲突，所以兜底值取 1 而不是 0。
 */
function pageOf(item) {
  return Number.isInteger(item?.page_idx) && item.page_idx >= 0 ? item.page_idx + 1 : 1
}

/** bbox 是 4 元数值元组；缺失或形状不对时返回 undefined —— 不编造坐标（实测缺失率为 0）。 */
function bboxOf(item) {
  const bbox = item?.bbox
  return Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite) ? [...bbox] : undefined
}

/**
 * 单个上游项会产出哪种译文块；**不产出块时返回 null**（被过滤的类型、非对象项）。
 * 判定口径与 splitBlocks 完全一致，供调用方在不切块的情况下先问一句类型。
 *
 * 数组也按非对象处理：它取不到任何字段，放行只会凭空造出一个空 para 块，白白占一个翻译名额。
 */
export function blockKindOf(item) {
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return null
  const type = typeof item.type === 'string' ? item.type : ''
  if (SKIPPED_TYPES.has(type)) return null
  if (type === 'text') return Number.isInteger(item.text_level) ? 'heading' : 'para'
  return KIND_BY_TYPE[type] ?? 'para'
}

/** 页内同类型序号：按 (页, 类型字母) 各自计数，从 1 开始。 */
function nextIndex(counters, page, letter) {
  let byLetter = counters.get(page)
  if (byLetter === undefined) {
    byLetter = new Map()
    counters.set(page, byLetter)
  }
  const next = (byLetter.get(letter) ?? 0) + 1
  byLetter.set(letter, next)
  return next
}

/**
 * 组装单个译文块。
 *
 * 字段约定：
 * - `id` / `type` / `page` / `bbox` / `sourceText` 是**对齐指纹**：前四项定位，sourceText 供
 *   文本相似度比对。`bbox` 无论有无都占一个键（缺失时值为 undefined），块形状保持统一。
 * - `sourceText` 一律是该块的**上游原文，不做归一化**：正文类取 `text`，图表/代码类取 caption 拼接。
 * - 其余键（level / math / caption / html / footnote / imagePath）是渲染与翻译要用的派生值，
 *   取不到就不写键 —— 免得下游把空串当成"有内容"。
 */
function blockOf(item, kind, id, page) {
  const block = { id, type: kind, page, bbox: bboxOf(item), sourceText: '' }
  /**
   * 块标记的定位文本：内容被替换过的块（源码增强）带 mineru_source —— markdown 里那串字
   * 仍是 MinerU 写的，用它才找得到位置。渲染与翻译继续用 sourceText（源码正文），
   * 两者不能混：把 sourceText 换成 MinerU 原文，阅读器就会继续显示 OCR 文本。
   */
  const capture = item?.mineru_source
  if (typeof capture === 'string' && capture.trim() !== '') block.captureText = capture
  // 源码独有的块：Markdown 里没有它的文字，块标记定位必须跳过它（见 matchBlocks）。
  if (item?.inserted === true) block.inserted = true

  if (kind === 'heading') {
    block.sourceText = textOf(item, 'text')
    // 实测只出现 1 / 2 级（91 个 1 级、2713 个 2 级）。其他值一律按 2 级收口：
    // 渲染层只认两级标题，放行 3+ 级会得到没有样式的裸标题。
    block.level = item.text_level === 1 ? 1 : 2
    return block
  }

  if (kind === 'math') {
    block.sourceText = textOf(item, 'text')
    block.math = equationOf(item)
    return block
  }

  const keys = ASSET_KEYS[kind]
  if (keys !== undefined) {
    block.sourceText = firstCaption(item, keys.caption)
    const caption = block.sourceText
    if (caption !== '') block.caption = caption
    const footnote = firstCaption(item, keys.footnote)
    if (footnote !== '') block.footnote = footnote
    const html = firstText(item, keys.html)
    if (html !== '') block.html = html
    // 图块没有 img_path 就没法渲染；相对 analysis/ 目录，渲染层自行拼接。
    const imagePath = textOf(item, 'img_path')
    if (imagePath !== '') block.imagePath = imagePath
    return block
  }

  block.sourceText = textOf(item, 'text')
  return block
}

/**
 * 把 MinerU 的 content_list 数组切成译文块。
 *
 * 幂等：输入相同则输出逐字节相同（含 id 顺序）。不修改入参。
 * 防御式：非数组入参返回空数组；数组里混进非对象项、缺字段、type 不在表内，都按规则降级，不抛错。
 *
 * @param {unknown} contentList MinerU 的原始块数组（`analysis/<主名>.content.json` 的内容）。
 * @returns {Array<object>} 译文块，保持上游文档顺序。
 */
export function splitBlocks(contentList) {
  if (!Array.isArray(contentList)) return []
  const blocks = []
  const counters = new Map()
  for (const item of contentList) {
    const kind = blockKindOf(item)
    if (kind === null) continue
    const page = pageOf(item)
    const letter = LETTER_BY_KIND[kind] ?? 'p'
    const index = nextIndex(counters, page, letter)
    blocks.push(blockOf(item, kind, `p${page}-${letter}${index}`, page))
  }
  return blocks
}

/**
 * 打标记用的**针长**：归一化后取 sourceText 的前 N 个字符，拿去正文里定位。
 *
 * 78 份样本 23348 块实测：
 * - N=30 时 618 块落空 —— 短针会被截断到重复前缀，表格 caption 与参考文献条目尤其明显；
 * - N=40 与 N=60 的命中数几乎相同（21475 / 21473，差 0.009%）；
 * - N≥80 起表格块开始变差（miss 330 → 351），caption 的前缀与正文里的引用重合成针。
 *
 * 取 60：与 40 同一档命中率，但更长的针几乎不会撞上正文中的巧合重复，落点更可信。
 */
const MARKER_NEEDLE = 60

/**
 * 归一化：把任意空白 run 折成单个空格，并去掉首尾空白。
 *
 * 🔴 匹配与插入必须共用这一份归一化。匹配得到的是**归一化文本里的下标**，插入要的是
 * **原始 Markdown 的下标**，两者靠 {@link normalizedText} 的下标表换算；换一套归一化
 * （比如不折叠换行）会让换算出来的下标整体错位，标记就会插到错误的位置。
 */
function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 归一化文本 + 每个归一化字符在原始串里的下标。
 *
 * 一个空白 run 只在**首个**空白字符处产出一个空格（并记下该字符的原始下标），串首的
 * 空白直接丢掉 —— 与 {@link normalizeText} 的 trim 口径一致。
 */
function normalizedText(text) {
  const chars = []
  const offsets = []
  let inWhitespace = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (/\s/.test(char)) {
      if (!inWhitespace && chars.length > 0) {
        chars.push(' ')
        offsets.push(index)
      }
      inWhitespace = true
      continue
    }
    chars.push(char)
    offsets.push(index)
    inWhitespace = false
  }
  return { text: chars.join(''), offsets }
}

/**
 * 单独成行、内容恰好是 `<!-- b:<id> -->` 的标记行（连同它自己的换行）。
 *
 * {@link markBlocks} 先剥掉这些行再重新打标，函数于是天然**幂等**：f(f(x)) === f(x)。
 * 只认这一个形状的行，正文里其他 HTML 注释一律不动。
 */
const MARKER_LINE = /^<!-- b:[\w.-]+ -->\r?\n?/gm

/**
 * 剥掉已有的块标记行。没有标记行时逐字节原样返回；非字符串入参返回空串。
 *
 * @param {unknown} text Markdown 正文。
 * @returns {string}
 */
export function stripBlockMarkers(text) {
  return typeof text === 'string' ? text.replace(MARKER_LINE, '') : ''
}

const MARKER_LINE_CAPTURE = /^<!-- b:([\w.-]+) -->$/

/**
 * 把**已打标**的 Markdown 切回「块 id → 正文」，标记行归到它**后面**那一块。
 *
 * 这是 {@link markBlocks} 的逆运算，用途是「按内容找块」：全文检索命中一段之后必须能说出
 * 它属于哪个 blockId，否则命中回不到原文（行号/偏移都进不了块模型）。
 *
 * 🔴 **不发明 id**：只认文件里已有的标记行。没有标记的正文（旧产物、未经 MinerU 的
 * Markdown）不产出任何段落 —— 让调用方去报「这篇没有块标记」，而不是拿行号冒充块 id。
 *
 * 首个标记之前的正文（标题区之类）不属于任何块，直接丢掉。
 *
 * @param {unknown} markdown 已打标的 Markdown。
 * @param {{preserveIndent?: boolean}} [options] 检索保留行首缩进以识别 Markdown 代码。
 * @returns {Array<{blockId: string, text: string}>} 按文档顺序；默认去掉首尾空白。
 */
export function markedSegments(markdown, { preserveIndent = false } = {}) {
  const text = typeof markdown === 'string' ? markdown : ''
  if (text === '') return []
  const segments = []
  let current
  for (const line of text.split(/\r?\n/)) {
    const hit = MARKER_LINE_CAPTURE.exec(line.trim())
    if (hit !== null) {
      current = { blockId: hit[1], lines: [] }
      segments.push(current)
      continue
    }
    if (current !== undefined) current.lines.push(line)
  }
  return segments
    .map(row => {
      const body = row.lines.join('\n')
      return { blockId: row.blockId, text: preserveIndent ? body.replace(/^(?:[ \t]*\n)+/, '').trimEnd() : body.trim() }
    })
    .filter(row => row.text !== '')
}

/**
 * 按**顺序约束**把块对齐到 Markdown 上。
 *
 * 🔴 不能用全篇无序的 indexOf：同一段文字在正文里多次出现是常态（摘要与正文、正文与
 * 附录、目录与章节），无序查找会把后出现的块配到前一个位置上，产生逆序。这里维护一个
 * 只增不减的 cursor，每个块只在上一个块命中位置之后找。
 *
 * cursor 推进到**针尾**而不是针首：两块共用一个落点时（前一块的正文以这一块的开头起头），
 * 推进到针尾能让后者继续往后找 —— 实测 78 份样本的重复落点从 20 处降到 0 处，命中数不变。
 *
 * 入参先经 {@link stripBlockMarkers}：已打标的 Markdown 再对齐一次得到同样的结果。
 * 返回的 offset 是**剥掉标记行之后**那份文本里的下标。
 *
 * @param {unknown} markdown Markdown 正文。
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {Array<{block: object, offset: number}>} 命中顺序与块顺序一致。
 */
export function matchBlocks(markdown, blocks) {
  const text = stripBlockMarkers(markdown)
  const list = Array.isArray(blocks) ? blocks : []
  if (text === '' || list.length === 0) return []
  const haystack = normalizedText(text)
  const matched = []
  let cursor = 0
  for (const block of list) {
    // 🔴 源码独有的块（`inserted`）在 Markdown 里**没有对应文字**，不能拿正文去乱找：
    // 实测一个插入表格的 caption 与正文某处巧合相同，匹配到文档靠后的位置，单调游标
    // 被推过 99 个本该配上的块 —— 整整一节正文的块标记全丢。这类块只走下面的
    // assetMatches（表格/代码用 html 整段定位）。
    if (block?.inserted === true) continue
    const needle = normalizeText(block?.captureText ?? block?.sourceText).slice(0, MARKER_NEEDLE)
    // sourceText 为空串的块（实测 1551/23348，figure 的 caption 常是空数组）没有可定位的
    // 文本，直接跳过：拿空串去匹配会让 indexOf 在 cursor 处返回 0，把标记塞到文档最开头。
    if (needle === '') continue
    const at = haystack.text.indexOf(needle, cursor)
    if (at < 0) continue
    cursor = at + needle.length
    matched.push({ block, offset: haystack.offsets[at] })
  }
  const known = new Set(matched.map(entry => entry.block.id))
  const occupied = new Set(matched.map(entry => text.lastIndexOf('\n', entry.offset - 1) + 1))
  matched.push(...assetMatches(text, list.filter(block => !known.has(block?.id)), occupied))
  return matched.sort((left, right) => left.offset - right.offset)
}

/** An entire, unique asset body can be located independently of the parser's layout order. */
function assetMatches(markdown, blocks, occupied = new Set()) {
  const assets = blocks.filter(block => ['table', 'code'].includes(block?.type) && typeof block.html === 'string' && block.html.trim() !== '')
  if (assets.length === 0) return []
  const haystack = normalizedText(markdown), matched = []
  const fences = []
  let openFence
  for (const match of markdown.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)/gm)) {
    const run = match[1], tail = match[2]
    if (openFence) {
      if (run[0] === openFence.marker && run.length >= openFence.length && tail.trim() === '') {
        openFence.to = match.index + match[0].length
        openFence = undefined
      }
    } else if (run[0] !== '`' || !tail.includes('`')) {
      openFence = { from: match.index, to: markdown.length, marker: run[0], length: run.length }
      fences.push(openFence)
    }
  }
  const claimed = new Set(occupied)
  const owners = new Map()
  const bodiesOf = block => block.type === 'code'
    ? [...new Set([codeSource(block.html), ...(/^\s*(?:<(?:pre|div|code)\b|`{3,})/i.test(block.html) ? [block.html] : [])])]
    : [block.html]
  for (const block of assets) for (const body of new Set(bodiesOf(block).map(normalizeText))) {
    owners.set(body, (owners.get(body) ?? 0) + 1)
  }
  for (const block of assets) {
    for (const body of bodiesOf(block)) {
      const needle = normalizeText(body)
      if (needle === '' || owners.get(needle) !== 1) continue
      const at = haystack.text.indexOf(needle)
      if (at < 0 || haystack.text.indexOf(needle, at + 1) !== -1) continue
      const offset = haystack.offsets[at]
      const lineStart = markdown.lastIndexOf('\n', offset - 1) + 1
      // Never insert a marker inside an existing line, HTML wrapper or code body.
      if (markdown.slice(lineStart, offset).trim() !== '' || claimed.has(lineStart)) continue
      const fence = fences.find(range => lineStart >= range.from && lineStart < range.to)
      if (fence && (block.type !== 'code' || fence.from !== lineStart)) continue
      let before = lineStart
      while (before > 0 && /\s/.test(markdown[before - 1])) before -= 1
      const previousLine = markdown.slice(markdown.lastIndexOf('\n', before - 1) + 1, before)
      if (/^<!-- b:p\d+-[tc][\w.-]* -->\r?$/.test(previousLine ?? '')) continue
      if (/^<!-- b:[\w.-]+ -->$/m.test(markdown.slice(offset, haystack.offsets[at + needle.length - 1] + 1))) continue
      matched.push({ block, offset })
      claimed.add(lineStart)
      break
    }
  }
  return matched
}

/** Add missing asset anchors to a read-only view while preserving every existing anchor and source byte. */
export function repairAssetMarkers(markdown, blocks) {
  if (typeof markdown !== 'string' || !Array.isArray(blocks)) return markdown
  const known = new Set([...markdown.matchAll(/^<!-- b:([\w.-]+) -->\r?$/gm)].map(match => match[1]))
  const candidates = blocks.filter(block => /^[\w.-]+$/.test(block?.id ?? '') && !known.has(block.id))
  const matches = assetMatches(markdown, candidates).sort((left, right) => left.offset - right.offset)
  let output = '', cursor = 0
  for (const { block, offset } of matches) {
    const at = markdown.lastIndexOf('\n', offset - 1) + 1
    output += markdown.slice(cursor, at) + `<!-- b:${block.id} -->\n`
    cursor = at
  }
  return output + markdown.slice(cursor)
}

/**
 * 在 Markdown 里给每个块插入一行 `<!-- b:<id> -->`。
 *
 * 🔴 **只插入、不改写**：输出 = 原文 + 若干标记行，去掉所有标记行后与输入逐字节相同。
 * 标记落在**行首**（命中位置所在行的开头），不会塞进段落中间。
 *
 * 幂等：先剥掉已有标记行再重新打标，同一输入调用两次结果一致。
 * 找不到位置的块不插标记、不报错，只在 `unmatched` 里列出来；sourceText 为空的块既不算
 * 命中也不算未命中（它本来就没有可定位的文本）。
 *
 * @param {unknown} markdown Markdown 正文。
 * @param {unknown} blocks {@link splitBlocks} 的产物；缺失时原样返回、不打标记。
 * @returns {{markdown: string, marked: string[], unmatched: string[]}}
 */
export function markBlocks(markdown, blocks) {
  const source = stripBlockMarkers(markdown)
  const list = Array.isArray(blocks) ? blocks : []
  const marked = []
  let output = ''
  let cursor = 0
  for (const { block, offset } of matchBlocks(source, list)) {
    // 行首：命中位置所在行的开头。两个块落在同一行首时两个标记并排落下，后续正文不受影响。
    const at = source.lastIndexOf('\n', offset - 1) + 1
    if (at < cursor) continue
    output += `${source.slice(cursor, at)}<!-- b:${block.id} -->\n`
    cursor = at
    marked.push(block.id)
  }
  output += source.slice(cursor)
  const markedIds = new Set(marked)
  const unmatched = list
    .filter(block => (normalizeText(block?.captureText ?? block?.sourceText) !== ''
      || (['table', 'code'].includes(block?.type) && normalizeText(block.html) !== '')) && !markedIds.has(block?.id))
    .map(block => block.id)
  return { markdown: output, marked, unmatched }
}

/**
 * 小节标签：六类都实测出现过（73 篇库里逐一核过）。
 *
 *   `2` / `2.1` / `3.4.1`   阿拉伯数字（ACM / NeurIPS 主流）
 *   `1)` / `2)`            数字加右括号（Text2Mem 的第三级）
 *   `I.` / `II.`           罗马数字（IEEE 双栏）
 *   `A.` / `B.`            大写字母（IEEE 的子节）
 *   `A.1` / `C.1.1`        大写字母 + 数字段（MemR3 / STALE 附录，实测 555 个标题）
 *   `a)` / `b)`            小写字母加右括号（第四级）
 *
 * 🔴 字母与罗马数字**必须带点**才算标签：`A Survey of …` 是标题、不是 `A` 节，
 * 没点一律不认。数字可以不带点（`1 Introduction` 是常见写法）。
 * 附录里「`A Overview`」这种**丢了点**的裸字母节同样不认：它与标题「A Survey of …」
 * 形态完全一致，认下来会把整篇标题误判成 `A` 节，代价远大于收益。
 */
const LABEL_DIGIT = /^\s*(\d+)((?:\.\d+)*)\.?\s+\S/
const LABEL_DIGIT_PAREN = /^\s*\d+\)\s+\S/
const LABEL_LETTER_DIGIT = /^\s*([A-Z])\.(\d+(?:\.\d+)*)\.?\s+\S/
const LABEL_ROMAN = /^\s*([IVXLCDM]+)\.\s+\S/
const LABEL_UPPER = /^\s*([A-Z])\.\s+\S/
const LABEL_LOWER = /^\s*[a-z]\)\s+\S/

/** 合法罗马数字形态。 */
const ROMAN = /^(?=[IVXLCDM]+$)(?:M{0,4})(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/

const ROMAN_DIGIT_VALUE = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 }

/** 罗马数字 → 数值（减法式）。非罗马字符按 0 计，非法形态不抛错。 */
function romanValue(token) {
  let total = 0
  let previous = 0
  for (let index = token.length - 1; index >= 0; index -= 1) {
    const value = ROMAN_DIGIT_VALUE[token[index]] ?? 0
    if (value < previous) total -= value
    else { total += value; previous = value }
  }
  return total
}

/** 数值 → 罗马数字。章节号不会超过 3999；越界返回空串（调用方按「没有下一节」处理）。 */
function romanOf(value) {
  if (!Number.isInteger(value) || value < 1 || value > 3999) return ''
  const TABLE = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ]
  let rest = value
  let out = ''
  for (const [size, text] of TABLE) {
    while (rest >= size) { out += text; rest -= size }
  }
  return out
}

/**
 * 前置/后置页：`Abstract` / `References` / `Acknowledgments` / `Appendix`。
 *
 * 🔴 它们不是编号节，但也不是正文：进目录是有用的（读者要跳过去），可是**不能参与**
 * 「裸标题挂到前一条的下一层」那种层级推断 —— 否则 `References` 会被塞进最后一节里。
 * 标出 kind 让读端知道它是哪一头；层级仍按原始 `#` 走，不额外占一层。
 */
const MATTER_FRONT = /^(?:abstract|keywords?|index terms?)$/
const MATTER_BACK = /^(?:references?|bibliography|acknowledg(?:e)?ments?|appendix|appendices)$/

/**
 * **声明类尾节**：`Limitations` / `Ethics Statement` / `Impact Statement` / `Reproducibility Statement`。
 *
 * 🔴 它们与 `Acknowledgments` / `References` 是**同一层**的尾注，不是结论的子节：
 * 实测 33 处声明类标题全是**不带编号**的裸标题，而同页的 `Acknowledgments` / `References`
 * 也是裸标题 —— 同一张版式上同级的东西，被「裸标题挂到前一条的下一层」拆成了两种层级
 * （实测 18 处挂进 `N Conclusion`，`section("5 Conclusion")` 因此把 `Limitations` 一并吐出来）。
 *
 * ⚠️ **只认不带编号的**：`7 Limitations` 是第 7 节（NeurIPS 常见写法），不是尾注；
 * 认成尾注会把 `Ethics Statement` 抬到与第 7 节平级、把 `7.1` 之类的子节拆散。
 */
const MATTER_DECLARATION = /^(?:limitations?|ethics?\s+statements?|ethical\s+statements?|ethical\s+considerations?|reproducibility\s+statements?|impact\s+statements?|broader\s+impacts?|societal\s+impacts?|author\s+contributions?|conflicts?\s+of\s+interest|funding)$/

/**
 * **目录页**：`Contents` / `Table of Contents` / `目录`。
 *
 * 它既不是正文章节，也不是前置/后置页：整页是一份带页码的章节清单，读者永远不需要
 * 「读这一节」—— 要看结构，章节树本身就是。实测 3 篇（A-MEM 排在后置页 `References`
 * 之后、MemHarness 排在 `Appendix` 之下、Survey 排在 `Abstract` 之前，位置各不相同），
 * 其中 A-MEM 的 `section("Contents")` 返回 810 字符的页码清单。
 *
 * 处理方式与噪声不同：噪声标题**不关节**（它是某一节的正文），目录页标题**关掉同级及
 * 更深的节**（它确实是版面分界），但自己也不建节点、不进目录、不能按标题取到 ——
 * 那一页的页码清单因此不属于任何可读的节。
 */
const MATTER_TOC = /^(?:table\s+of\s+)?contents?$|^目\s*录$/

/** 标题折成「判定用的规范形」：折行内标签、去首尾装饰与尾部标点、转小写。 */
function matterTextOf(title) {
  return plainInlineText(typeof title === 'string' ? title : '')
    .replace(/^[\s\-–—:：]+/, '')
    .replace(/[\s.。:：]+$/, '')
    .toLowerCase()
}

/**
 * 结构节点判定。
 *
 * `declaration` 只是**候选**：调用方还要看它有没有编号，带编号的算正文章节
 * （见 {@link MATTER_DECLARATION}）。
 */
function matterKindOf(title) {
  const text = matterTextOf(title)
  if (text === '') return ''
  if (MATTER_FRONT.test(text)) return 'front-matter'
  if (MATTER_BACK.test(text)) return 'back-matter'
  // 「A APPENDIX」「A. Appendices」：字母前缀被上游留成裸字母的附录标题
  if (/^[a-z][.\s]\s*(?:appendix|appendices)$/.test(text)) return 'back-matter'
  if (MATTER_TOC.test(text)) return 'toc'
  if (MATTER_DECLARATION.test(text)) return 'declaration'
  return ''
}

/**
 * 标题的**语法形态**，不判族、只认写法。
 *
 * `single` 专指单字母（`I.` / `C.`）：它们既是罗马数字也是字母，必须靠上下文定族
 * （见 {@link resolveLabels}）。多字母罗马（`II` / `III` / `IV`）没有歧义，直接算罗马。
 *
 * @param {string} title 已折行内标签的标题。
 * @returns {{kind: string, segments: number, token?: string, letter?: string} | null}
 */
function formOf(title) {
  const digits = LABEL_DIGIT.exec(title)
  if (digits !== null) return { kind: 'digit', segments: 1 + (digits[2].match(/\./g) ?? []).length }
  if (LABEL_DIGIT_PAREN.test(title)) return { kind: 'digit-paren', segments: 1 }
  const letterDigits = LABEL_LETTER_DIGIT.exec(title)
  if (letterDigits !== null) {
    // 段数 = 字母本身（1）+ 数字段数：`A.1` 两段、`C.1.1` 三段，与 `3.4.1` 同口径。
    return { kind: 'letter', segments: 2 + (letterDigits[2].match(/\./g) ?? []).length, letter: letterDigits[1] }
  }
  const roman = LABEL_ROMAN.exec(title)
  if (roman !== null && ROMAN.test(roman[1])) {
    if (roman[1].length > 1) return { kind: 'roman', segments: 1, token: roman[1] }
    return { kind: 'single', segments: 1, token: roman[1] }
  }
  const upper = LABEL_UPPER.exec(title)
  if (upper !== null) return { kind: 'single', segments: 1, token: upper[1] }
  if (LABEL_LOWER.test(title)) return { kind: 'letter-lower', segments: 1 }
  return null
}

/**
 * 把 `single` 定族：`I.` / `V.` / `X.` / `L.` / `C.` / `D.` / `M.` 既可能是罗马数字
 * 也可能是字母子节，**只靠字母本身判不出来**（这七个字母都是合法罗马数字）。
 *
 * 🔴 判据是**序列位置**，不是"同篇有没有罗马数字"：Text2Mem 既有 `II./III.` 又有
 * `A./B./C.` 字母子节，按"有罗马就全算罗马"会把 `C.` 抬成与 `III.` 同级，
 * 于是 `III.` 的区间在 C 处断开、`section("C. …")` 只剩一个标题。
 *
 * 做法：顺序扫，各自记住罗马与字母两条序列的**下一个期望值**。单字母命中哪条序列
 * 就算哪族；都不命中时退回"同篇有无多字母罗马"。`A.1` / `B.2` 这类带数字段的
 * 字母标签同时更新字母序列（它们的首字母仍是那一节的字母）。
 *
 * @param {Array<{form: object|null, label: object|null}>} parsed 按文档顺序，就地写 `label`。
 */
function resolveLabels(parsed) {
  const hasRoman = parsed.some(entry => entry.form !== null && entry.form.kind === 'roman')
  let lastRoman = 0
  let lastLetter = ''
  for (const entry of parsed) {
    const form = entry.form
    if (form === null) continue
    if (form.kind === 'roman') {
      entry.label = { kind: 'roman', segments: 1 }
      lastRoman = romanValue(form.token)
      continue
    }
    if (form.kind === 'letter') {
      // 字母要留在 label 上：附录区要靠它判断「这一节的顶层字母节在不在」。
      entry.label = { kind: 'letter', segments: form.segments, letter: form.letter }
      lastLetter = form.letter
      continue
    }
    if (form.kind !== 'single') {
      entry.label = { kind: form.kind, segments: form.segments }
      continue
    }
    const token = form.token
    const nextRoman = romanOf(lastRoman + 1) === '' ? 'I' : romanOf(lastRoman + 1)
    const nextLetter = lastLetter === '' ? 'A' : String.fromCharCode(lastLetter.charCodeAt(0) + 1)
    let kind
    if (ROMAN_DIGIT_VALUE[token] === undefined) kind = 'letter'
    else if (token === nextRoman && token !== nextLetter) kind = 'roman'
    else if (token === nextLetter && token !== nextRoman) kind = 'letter'
    else kind = hasRoman ? 'roman' : 'letter'
    // 定族之后把字母留下来：附录区要靠它判断「这一节的顶层字母节在不在」。
    entry.label = kind === 'letter' ? { kind, segments: 1, letter: token } : { kind, segments: 1 }
    if (kind === 'roman') lastRoman = romanValue(token)
    else lastLetter = token
  }
}

/**
 * 裸标题以「单个大写字母 + 空格」开头（`C Extended Discussion…`）时，它是被上游
 * **丢掉了点**的字母节（`C.`）—— 那是**父级**，不能按「挂到前一条的下一层」处理，
 * 否则 `C.1 / C.2` 会连人带树被并进上一个兄弟节。
 */
const DROPPED_LETTER = /^\s*[A-Z]\s+\S/

/** 任何节标签前缀（用来区分「有编号的章节」与「被上游标成标题的正文」）。 */
const LABEL_PREFIX = /^\s*(?:\d+(?:\.\d+)*\.?|[A-Z]\.\d*(?:\.\d+)*\.?|[IVXLCDM]+\.|\d+\)|[a-z]\))\s+\S/

/**
 * 从标题上剥掉节标签，只留正文部分（`3.1.1 External Memory` → `External Memory`）。
 * 用于判断「这一条是不是上一条的重复」。
 */
function stripLabelOf(title) {
  return title
    .replace(/^\s*\d+(?:\.\d+)*\.?\s+/, '')
    .replace(/^\s*[A-Z]\.\d*(?:\.\d+)*\.?\s+/, '')
    .replace(/^\s*[IVXLCDM]+\.\s+/, '')
    .replace(/^\s*\d+\)\s+/, '')
    .replace(/^\s*[a-z]\)\s+/, '')
    .trim()
    .toLowerCase()
}

/**
 * **被上游标成标题的正文**：MinerU 把 prompt 的字段名、整段被括号/大括号包住的模板、
 * 以及 prompt 区段标记都产出成了 heading。它们不是章节，进目录只会让读者以为论文有
 * 一节叫 `Role:`。实测 73 篇里 40 余处，全部集中在两篇 prompt 附录里。
 *
 * 只认「整条标题**就是**这个形态」：`Role: choosing the next action` 是正常标题，
 * `Role:` 才是字段名。末尾冒号是关键判据 —— 标题不会以一个悬空冒号收尾。
 */
const NOISE_TITLE = new RegExp([
  '^\\{.*\\}$',            // {reasoning block}
  '^\\[.*\\]$',            // [Output Format] / [Evaluation Expectations]
  '^\\(.*\\)$',            // (Continuation from previous page...)
  '^:.*:$',                  // 纯符号行
  '^.{0,40}[:：]$',          // Role: / Objective: / Guidelines:
  '^.{0,40}[:：]\\s*\\[[^\\]]*\\]$', // Answer: [Yes] / Answer: [NA]
  '^(?:system|user|assistant|human|agent)\\s+(?:prompts?|messages?|instructions?|responses?)$',
  // **模板占位符收尾的题注行**：`Record for {attack query + indication prompt}`。
  // 整行就是一个占位符标签，不是章节名 —— 它下面跟着的才是那一节（`E.1 EHRAgent - MIMIC-III`）。
  // 实测 7 处全在 MINJA 一篇的附录里，把 `E.1` 的正文切成 27 字符的标题行。
  // 只认**整行 ≤ 80 字符且以 `{…}` 收尾**：正文里的花括号（公式、代码）不以它结尾。
  '^.{1,80}\\{[^{}]*\\}$',
  '^\\s*$',
].join('|'), 'i')

/**
 * **正文形标题**：MinerU 把 prompt 正文里的字段名与整行说明产成了 heading。它们与上面那批
 * 「整条就是字段名」的形状不同 —— 冒号后面还跟着内容，长度也超出 40 字符的老上限。
 * 实测 21 处，集中在两篇 prompt 附录与四个 `Role:` 上。
 *
 * 🔴 只判**不带编号**的标题（调用方判）：`a) Instruction type: direct vs. indirect.` 与
 * `5.2.3 Comparative Analysis: Single Domain vs. Multi-Domain.` 长着同样的收尾，但它们是
 * Text2Mem / PERMA 真正的子节（实测 8 处）。编号在场就是章节，正文残留不会带编号。
 */
const NOISE_PROSE_TITLE = new RegExp([
  // 冒号收尾，不设长度上限：40 字符卡不住真实样本（`A candidate is accepted only if all of
  // the following hold:` / `Decision procedure (apply silently before answering):` /
  // `Evaluation Criteria with Expected Answers:`）。标题不会以悬空冒号结束。
  '^[\\s\\S]*[:：]$',
  // 冒号 + 句号收尾：`Role: Helpful AI assistant with long-term memory.` 这类 prompt 首句。
  '^[\\s\\S]*[:：][\\s\\S]*[.。]$',
  // 冒号 + 长括号收尾：`Stage 1: Persona Conditioning & Deep Immersion (First ∼80% of
  // TOTAL_TURNS)`。括号里 ≥4 个词才算 —— 3 词的 `GoodAILTM: SallyAnne (Theory of Mind)`
  // 是真正的附录小节名，不能一起吃掉。
  '^[\\s\\S]*[:：][\\s\\S]*\\([^()]*(?:\\s+\\S+){3,}\\)$',
  // prompt 字段名 / 区段名（`Role:` / `Prompt B: CURRENT Rewrite` / `Prompt template: fact
  // extraction` / `Turn 10 – User: …`）。冒号后面接的是**内容**而不是标题后缀，所以只管前缀。
  '^(?:role|task|input|output|instructions?|guidelines?|constraints?|scoring(?:\\s+calibration)?|decision\\s+procedure|evaluation\\s+criteria|expected\\s+(?:failure\\s+)?output|prompt(?:\\s+(?:template|[a-z]|\\d+))?|stage\\s+\\d+|turn\\s+\\d+|call\\s+\\d+)\\b[^:：]{0,60}[:：]',
  // 以破折号开头的评分档位名（`— Dimension 1: Factual Correctness & Logical Coherence —`，
  // 也有上游把两条重复拼成 `— X — — X` 的）。实测 18 处全在 MemTrapBench 的评分 prompt 里；
  // 标题不会以破折号开头，所以只判开头，不要求结尾也是破折号。
  '^[—–][\\s\\S]*',
].join('|'), 'i')

/**
 * 附录区里，某个裸标题紧跟的编号是否属于**本区还没出现过**的编号族。
 *
 * 是 → 那个裸标题是这一族的父节（A-MEM 的 `NeurIPS Paper Checklist` + `1. Claims` …）；
 * 否 → 它只是上一条的子节（Mem0 的 `Prompt Template for …`，后面接着 `B. Algorithm`）。
 *
 * 只看**紧邻的下一条**编号标题：跳过噪声与后置页，遇到第一个带标签的就下结论。
 */
function startsNumberFamily(parsed, index, seenKinds) {
  for (let at = index + 1; at < parsed.length; at += 1) {
    const next = parsed[at]
    if (next.noise) continue
    // 🔴 遇到第一个**非噪声**标题就下结论，不管它带不带标签：
    //   跳过无标签标题会越过节边界。MemTrapBench 的题注 `Prompt for AdaptiveMem Method`
    //   后面先是噪声 prompt，再是丢了点的 `B Prompt for MemTrapBench construction` ——
    //   跳过它就会把**下一节**的 `1. Hallucination` 当成这一族，题注被误抬成顶层。
    if (next.matter !== '' || next.label === null) return false
    if (next.label.kind !== 'digit' && next.label.kind !== 'digit-paren') return false
    return !seenKinds.has(next.label.kind)
  }
  return false
}

/**
 * 用**节标签**重建标题的相对层级 —— 上游 Markdown 的 `#` 数不可信时用它。
 *
 * 🔴 为什么需要这一步（实测这个库 73 篇）：全部 3067 个标题里 **2949 个是 `##`**，
 * `#` 只有 104 个、`###` 14 个。也就是 MinerU 产出的 Markdown 里**层级信息已经丢了**：
 * `2` 与 `2.1` 同为 `##`，于是目录里子节和父节平铺在同一层，读长论文没法按节导航。
 * 这是上游产物的问题，渲染端再忠实也只能照抄一份平的。
 *
 * 🔴 标签是**唯一**层级信号的前提：这些标题的原始 `#` 数完全一致。反过来
 * `## 1 Intro` / `### 1.1 Detail` 说明 `#` 自带层级，一律原样保留。
 *
 * 嵌套顺序取**标签种类的首次出现顺序**（`I.` → `A.` → `1)` → `a)`），而不是硬编码一张
 * 等级表：真实论文里 `1.` 既可能是顶层、也可能是 `A.` 的子级，只有出现顺序是可靠证据。
 * 同一篇里数字段数仍然累加（`3.4.1` 比 `3` 深两级）。
 *
 * 重排后整体平移到**最浅一层为 1**：没有 `#` 标题的论文（全篇 `##`）不该整体缩进一层。
 * 不带标签的标题（`Abstract` / `References`）保留原层级，只跟着整体平移走。
 *
 * @param {Array<{level: number, title?: string}>} items 标题项（顺序即文档顺序）。
 * @returns {Array<{level: number, title?: string}>} 重排后的**新数组**；没有证据时原样返回。
 */
export function sectionLevelItems(items) {
  const list = Array.isArray(items) ? items : []
  const parsed = list.map(item => {
    // 行内标签（`4<sub>.</sub>2 Results`）先折掉再认标签：目录显示的是折过的标题，
    // 层级也必须在同一份文本上算，否则「目录里有 4.2、读第 4 节却不含它」。
    const title = plainInlineText(typeof item?.title === 'string' ? item.title : '').trim()
    const form = formOf(title)
    // 声明类只有**不带编号**时才是后置页：`7 Limitations` 是第 7 节，不是尾注。
    const declared = matterKindOf(title)
    const matter = declared === 'declaration' ? (form === null ? 'back-matter' : '') : declared
    return {
      raw: Number.isInteger(item?.level) ? item.level : 2,
      title,
      form,
      matter,
      noise: false,
      label: null,
    }
  })

  // ---- 噪声：正文被上游标成了标题 ----
  //
  // MinerU 会把 prompt 的字段名、整段被括号包住的模板、prompt 区段标记都当成 heading；
  // 也会把某一节的**第一段正文**重复标成标题（`3.1.1 External Memory` 后面再跟一个
  // 裸 `External Memory`）。两类都不该进目录，更不该参与层级推断 —— 前者让目录里
  // 冒出 `Role:`，后者让父子两节区间几乎完全重叠。
  for (let index = 0; index < parsed.length; index += 1) {
    const entry = parsed[index]
    // 🔴 代码块里**被渲染成 Markdown 标题**的行不是章节。MinerU 把 prompt 整段放进
    // `code_body`，围栏语言标成 ````markdown```` 时里面的 `## PRIORITIZE` / `### [Output Format]`
    // 会原样渲染 —— 读者在下一次 `section()` 里看到的是一个假标题。
    // 这一类不在这里判：`renderBlock` 把代码块整体包进围栏，行首即是围栏，不构成标题。
    if (entry.matter !== '') continue
    // A paper title may end in punctuation; field-shaped noise is rejected even in first position.
    if (index === 0 && entry.title !== '' && !NOISE_TITLE.test(entry.title)) continue
    if (entry.title === '' || NOISE_TITLE.test(entry.title)) { entry.noise = true; continue }
    // 正文形只判无编号标题：带编号就是章节（见 NOISE_PROSE_TITLE 的说明）。
    if (!LABEL_PREFIX.test(entry.title) && NOISE_PROSE_TITLE.test(entry.title)) { entry.noise = true; continue }
    if (/^(?:domain|context\s+history|interference\s+type)\s*:/i.test(entry.title)) {
      const context = parsed.slice(0, index).findLast(other => LABEL_PREFIX.test(other.title)
        || DROPPED_LETTER.test(other.title) || /^case\s+study\s+\d+\b/i.test(other.title) || other.matter !== '')
      if (context && /^case\s+study\s+\d+\b/i.test(context.title)) { entry.noise = true; continue }
    }
    if (LABEL_PREFIX.test(entry.title)) continue
    const previous = parsed.slice(0, index).filter(other => !other.noise).at(-1)
    if (previous === undefined) continue
    // 只认「相邻且剥掉编号后同名」：`3.2.1 Sensory Memory` + 裸 `Sensory Memory` 是重复，
    // 而 `A.1 Setup` 与后面的 `B.1 Setup` 中间隔着别的标题，不会被误判。
    if (stripLabelOf(previous.title) === stripLabelOf(entry.title)) entry.noise = true
  }
  // 噪声项不再定族，后续三步自然把它跳过（label 为 null）。
  for (const entry of parsed) if (entry.noise) entry.form = null
  // 目录页同样不定族：`Contents` 里的页码清单与章节号无关，让它参与字母/数字族排名
  // 只会把后面的 `A Experiment` 顶深一层。
  for (const entry of parsed) if (entry.matter === 'toc') entry.form = null

  resolveLabels(parsed)
  // 早退也要带上噪声标记：目录两条路径（块 / 行号）都靠它过滤非标题正文。
  const asIs = () => list.map((item, index) => {
    if (parsed[index].noise) return { ...item, noise: true }
    if (parsed[index].matter === 'toc') return { ...item, toc: true }
    return item
  })
  const labeled = parsed.filter(entry => entry.label !== null)
  if (labeled.length === 0) return asIs()
  // 至少一个**单段**标签（`2` / `I.` / `A.`）：没有它就是「只见到一个 `1.1`」这种
  // 没有父级锚点的形状，无从判断该不该下潜 —— 原样保留比猜一个层级诚实。
  if (!labeled.some(entry => entry.label.segments === 1)) return asIs()
  if (new Set(labeled.map(entry => entry.raw)).size !== 1) return asIs()

  const kinds = []
  for (const entry of labeled) if (!kinds.includes(entry.label.kind)) kinds.push(entry.label.kind)
  // 🔴 只剩 `X.1` 而没有带点的 `X.` 时，字母节就是**被丢了点的顶层附录节**
  // （`A SUPPLEMENTAL DETAILS` + `A.1 DATASET CONSTRUCTION`）：它与同级数字节平起平坐，
  // 不该再往下一层。不修这一步，全库 60+ 篇的 `X.1` 都比父级深两层（实测 137 处断层）。
  const plainLetter = labeled.some(entry => entry.label.kind === 'letter' && entry.label.segments === 1)
  const rankOf = kind => (kind === 'letter' && !plainLetter ? 0 : kinds.indexOf(kind))
  let previousDepth = 0
  let previousLabel = null
  for (const entry of parsed) {
    if (entry.label === null) { entry.depth = null; continue }
    // 🔴 一次最多下潜一层：等级序是**全篇**的，而某一节可能跳过一档。
    // 实测 Text2Mem §IV：`A. Evaluation Methodology`（第 2 层）直接跟 `a) Structured …`，
    // 这一节里没有 `1)` 那一档，按全局等级序算出来就是第 4 层 —— 中间空一层。
    // 上界取「前一条已定的层级 + 1」：跨节上升不受影响（`3.2` 接在 `3.1.1` 后面仍是第 2 层），
    // 只有**深跳**被压回来。
    const wanted = rankOf(entry.label.kind) + entry.label.segments
    // 🔴 同族相邻 = 兄弟：`a)` 后面直接跟 `c)`（`b)` 被上游漏掉）时，两条仍是同一层。
    // 只按「前一条 + 1」压不够 —— `c)` 会顺着上限爬到 `a)` 的下一层，断层照样在。
    const sibling = previousLabel !== null
      && previousLabel.kind === entry.label.kind
      && previousLabel.segments === entry.label.segments
    entry.depth = sibling ? previousDepth : Math.min(wanted, previousDepth + 1)
    previousDepth = entry.depth
    previousLabel = entry.label
  }

  // 🔴 裸标题不能沿用原始 `#`：全篇都是 `##`，沿用就是 level 2，比它的父节（`3.1.1`
  // 在第 2 层往下）**还浅** —— 于是 `3.1.2` 变成它的子节。实测那篇 Survey 里 9 处
  // 「`3.1.1 External Memory` + 同名裸标题」，正是这么把后面的兄弟节吃掉的。
  //
  // 判据：裸标题夹在两条**同级**有标签标题之间 → 挂到前一条的下一层。
  // 两个例外必须排除：
  //   - 前置/后置页（`References` / `Abstract` …）：它们是结构节点，不是子节；
  //   - 以裸字母开头的标题（`C Extended Discussion…`）：那是丢点的父级，参考 DROPPED_LETTER。
  const labeledIndexes = []
  parsed.forEach((entry, index) => { if (entry.depth !== null) labeledIndexes.push(index) })
  for (let index = 0; index < parsed.length; index += 1) {
    if (parsed[index].depth !== null || parsed[index].matter !== '') continue
    if (DROPPED_LETTER.test(parsed[index].title)) continue
    const previous = labeledIndexes.filter(at => at < index).at(-1)
    const next = labeledIndexes.find(at => at > index)
    if (previous === undefined || next === undefined) continue
    // 下一条有标签标题**不比前一条更深**才说明裸标题在前一条的子树里：
    // `3.1.1` + 裸同名 + `3.1.2`（同级）与 `3.2.5` + 裸同名 + `3.3`（父级）都要管 ——
    // 只认同级的话，后一种里的裸标题仍会退回原始 `##`，把 `3.3` 抢成子节。
    if (parsed[next].depth > parsed[previous].depth + 1) continue
    parsed[index].depth = parsed[previous].depth + 1
  }

  // ---- 附录区：与后置页平级，不挂在 `References` 之下 ----
  //
  // 带点的附录字母（`A. Prompts`）按字母族排名算出来比 `References` 深一层，于是
  // `References` 的区间把整段附录都吞进去（实测 MemR3 25278 字符、含 SYSTEM PROMPT 全文）。
  // 判据：**位于最后一个后置页之后**的字母节，一律与后置页同级。
  // 后置页是版面的分界，它后面不会再有正文章节 —— 这条比按标签形态猜更可靠。
  // 附录区是**独立的分区**，不参与正文的等级序：
  //   - 顶层 = 裸标题（`A Algorithm …` / `NeurIPS Paper Checklist` / `Appendix Overview`）
  //     与单段字母节（`A. Prompts`）—— 它们与后置页同级；
  //   - 其余（`A.1`、`B.2`、checklist 里的 `1. Claims`）挂到最近的顶层之下。
  //
  // 🔴 不这么切的话：带点的 `A. Prompts` 按字母族排名比 `References` 深一层，
  // `References` 的区间于是把整段附录吞进去（实测 MemR3 25278 字符、含 prompt 全文）；
  // 而 checklist 里的 `1. Claims` 按数字族排名与论文真正的 §1 同层，两套编号撞在一起。
  //
  // 🔴 层级在**这里定不了**（后置页自己是裸标题，depth 为 null，没有可比的数），
  // 只打标记；真正的层级在拼 out 时按「后置页的实际层级」对齐。
  //
  // 分界取**第一个**后置页而不是最后一个：参考文献之后的整段都是尾注与附录区
  // （`References` → `Contents` → `APPENDIX` → 附录 A/B/C 的排法很常见），
  // 取最后一个会把 `Contents` 之类夹在中间的页错算成 `References` 的子节。
  const backIndexes = []
  parsed.forEach((entry, index) => { if (entry.matter === 'back-matter') backIndexes.push(index) })
  const firstBack = backIndexes[0]
  if (firstBack !== undefined) {
    // 附录顶层有两种写法，先把「有明确顶层」的字母记下来：
    //   - 带点且单段：`A. Prompts`；
    //   - 丢了点的裸字母：`B Prompt Templates`。
    // 记下来的字母，其下的 `A.1` / `B.2` 才是子节；没记下来的（`A.1` 前头根本没有
    // `A.`，父级被上游整段丢了）自己就是顶层。
    const plainLetters = new Set()
    for (let index = firstBack + 1; index < parsed.length; index += 1) {
      const entry = parsed[index]
      if (entry.noise) continue
      // `A Appendix` / `A. Appendices` 本身按后置页（`matter`）走，但它同样**是**那一节的
      // 顶层字母：它的字母不进这份名单，同篇的 `A.1` 就会被当成「父级被整段丢掉」抬成顶层
      // （实测 48ef6797：`A Appendix` 下面 7 个 `A.x` 全与它平级）。
      if (entry.matter !== '') {
        const letterOfAppendix = /^\s*([A-Z])[.\s]\s*appendi(?:x|ces)\b/i.exec(entry.title)
        if (letterOfAppendix !== null) plainLetters.add(letterOfAppendix[1].toUpperCase())
        continue
      }
      if (entry.label !== null && entry.label.kind === 'letter' && entry.label.segments === 1) plainLetters.add(entry.label.letter)
      const bare = /^([A-Z])\s+\S/.exec(entry.title)
      if (entry.label === null && bare !== null) plainLetters.add(bare[1])
    }
    // 🔴 无编号标题**不是**天然的附录顶层。Mem0 的 `A. Prompts` 底下挂着两个
    // `Prompt Template for …`，把它们抬成顶层，`A. Prompts` 的区间就在第一个模板处断掉、
    // 两个模板与 `B. Algorithm` 平起平坐（实测 21 篇里 225 处这么被抬上去）。
    // 判据是**先后**：附录区里已经出现过字母顶层（`A. Prompts`、丢了点的 `A Prompts`）之后，
    // 无编号标题一律挂到那一层之下；在那之前（附录一开头就没有字母、只靠裸标题分节的
    // 12 处）仍然各占一层 —— 它们前面是 `References`，抬成顶层正是「`References` 不吞附录」
    // 的保证，压低会让整段附录重新落进 `References` 的区间。
    // 父级被整段丢掉的 `A.1` 不改变这个开关：它下面跟来的裸标题是子节还是新一节无从判断，
    // 保持原样（顶层）比猜一个层级诚实。
    // 🔴 附录区的子节**不能统一压到「顶层下一层」**：`A.1.1` 与父节 `A.1` 同层时，
    // 父节的区间在第一个子节处就断掉 —— 实测 10 篇里 48 处这么被压平，19 个父节的区间
    // 只剩标题或半截（`D.1 Experimental Setup` 25 字符、`A.1 Experimental Settings` 28 字符）。
    // 所以深度按**自己的标签段数**相对顶层算：`A.1` 一层、`A.1.1` 两层。
    //
    // 🔴 无编号标题也**不是**天然的附录顶层。Mem0 的 `A. Prompts` 底下挂着两个
    // `Prompt Template for …`，把它们抬成顶层，`A. Prompts` 的区间就在第一个模板处断掉、
    // 两个模板与 `B. Algorithm` 平起平坐（实测 21 篇里 225 处这么被抬上去）。
    // 判据是**先后**：附录区里已经出现过字母顶层（`A. Prompts`、丢了点的 `A Prompts`）之后，
    // 无编号标题挂到那一层之下；在那之前（附录一开头就没有字母、只靠裸标题分节的
    // 12 处）仍然各占一层 —— 它们前面是 `References`，抬成顶层正是「`References` 不吞附录」
    // 的保证，压低会让整段附录重新落进 `References` 的区间。
    // 父级被整段丢掉的 `A.1` 不改变这个开关：它下面跟来的裸标题是子节还是新一节无从判断，
    // 保持原样（顶层）比猜一个层级诚实。
    //
    // 🔴 但「字母顶层之后一律当子节」会误伤**自己就是一节**的裸标题：A-MEM 的
    // `NeurIPS Paper Checklist` 排在 `B.4 Examples of Q/A with A-MEM` 之后，被压成 `B.4`
    // 的兄弟，于是它的 16 条 `1. Claims` … 全成了与 `B.4` 平级的独立小节，
    // checklist 一节只剩导语（实测 2356 字符，16 条被切成 16 节）。
    // 判据是**紧跟其后的编号**：这一族编号（`1.` / `1)`）在本区里还没出现过，说明裸标题
    // 就是这一族的父节。`MemTrapBench Construction – Trauma` 那种夹在 `1.` 与 `2.`
    // 之间的题注不算 —— 数字族在它之前已经出现过。
    let letterTopSeen = false
    // 每个字母的**顶层段数**：`A.` → 1，父级被整段丢掉的 `A.1` → 2。子节深度靠它换算。
    const letterTopSegments = new Map()
    // 每个字母顶层的**偏移**：纯附录页之下的字母顶层已让过一层，它的子节要跟着让。
    const letterTopOffset = new Map()
    // 本区里已出现过的编号族（按标签种类算）。
    const seenNumberKinds = new Set()
    // 最近一条**有标签**标题的附录偏移；裸标题按它 + 1 归位。
    let lastLabeledAppendix
    // 纯附录页（`Appendix` / `Appendices`，不带字母）是一个**容器**：它下面的字母顶层
    // 都挂在它里面。不这么算，`Appendix` 只剩标题行 —— 实测 6 篇（MemHarness、A-MEM、
    // MemSyco-Bench…）的 `Appendix` 都只有 11 字符，而 `A Experiment` 与它同级、
    // 内容全在兄弟节里，目录上看着就是「空节 + 一个来路不明的 A 节」。
    let bareAppendixPage = false
    for (let index = firstBack + 1; index < parsed.length; index += 1) {
      const entry = parsed[index]
      if (entry.noise) continue
      // 附录页自己（`Appendix` / `A Appendix`）就是这一段的分界：它之后的裸标题都是它的
      // 子节，不是与它平级的新一节。`References` / `Acknowledgments` 这些后置页没有这个
      // 含义，不设开关 —— 否则它们的裸标题会被塞进尾注里。
      if (entry.matter !== '') {
        if (entry.matter === 'back-matter') {
          const letterOfPage = /^\s*([A-Z])[.\s]\s*appendi(?:x|ces)\b/i.exec(entry.title)
          if (letterOfPage !== null) {
            letterTopSeen = true
            letterTopSegments.set(letterOfPage[1].toUpperCase(), 1)
          } else if (/appendi/i.test(entry.title)) {
            letterTopSeen = true
            bareAppendixPage = true
          }
        }
        continue
      }
      const letter = entry.label !== null && entry.label.kind === 'letter' ? entry.label.letter : undefined
      const droppedParent = letter !== undefined && entry.label.segments === 2 && !plainLetters.has(letter)
      // 顶层只有四种：单段字母节（`A. Prompts`）、丢了点的裸字母节（`A Prompts`）、
      // 父级被整段丢掉的 `A.1`，以及**自己带起一族的裸标题**；外加「附录区还没出现过
      // 字母顶层」时的裸标题。
      // 🔴 数字编号**不算顶层**：checklist 里的 `1. Claims` 若按顶层算，就和论文真正的
      // §1/§2/§3 撞号（实测 1f56154c）；它其实是 `NeurIPS Paper Checklist` 的子项。
      const bare = entry.label === null
      const letterTop = entry.label !== null && entry.label.kind === 'letter' && entry.label.segments === 1
      const namedLetter = bare && /^([A-Z])\s+\S/.test(entry.title)
      const startsFamily = bare && startsNumberFamily(parsed, index, seenNumberKinds)
      if (entry.label !== null && (entry.label.kind === 'digit' || entry.label.kind === 'digit-paren')) {
        seenNumberKinds.add(entry.label.kind)
      }
      if (letterTop || namedLetter || startsFamily) letterTopSeen = true
      const top = namedLetter || letterTop || droppedParent || startsFamily || (bare && !letterTopSeen)
      if (top) {
        // 顶层：偏移 0（纯附录页之下再让一层，见 bareAppendixPage）。顺手记下这一族的
        // 顶层段数，供它的子节换算。
        entry.appendix = bareAppendixPage ? 1 : 0
        const topLetter = namedLetter ? /^([A-Z])\s/.exec(entry.title)[1] : letter ?? ''
        if (topLetter !== '') {
          letterTopSegments.set(topLetter, entry.label === null ? 1 : entry.label.segments)
          letterTopOffset.set(topLetter, entry.appendix)
        }
        lastLabeledAppendix = entry.appendix
        continue
      }
      // 子节：字母标签按「自己的段数 − 顶层段数」算，数字标签按段数算，
      // 裸标题挂到**最近一条有标签标题**的下一层。
      const ownSegments = entry.label === null ? 1 : entry.label.segments
      const baseSegments = letter !== undefined && letterTopSegments.has(letter) ? letterTopSegments.get(letter) : 1
      const letterBased = entry.label !== null && entry.label.kind === 'letter'
      if (entry.label === null && lastLabeledAppendix !== undefined) {
        // 🔴 裸标题不能一律算一层：标题下一层的裸标题（MemTrapBench 的
        // `MemTrapBench Construction – Hallucination`、LongMemEval 的 `Session 18`、
        // DRIFTLENS 的 `Social values`）与父节同层，父节的区间就在它前面断掉 ——
        // 实测 9 篇 20 个「只剩标题行」的节（`1. Hallucination` 19 字符、
        // `D.1 Remembering` 18 字符、`C.2 Ontology Optimization Results` 36 字符）。
        entry.appendix = lastLabeledAppendix + 1
        continue
      }
      // 字母子节的偏移要**加上它那一族的顶层偏移**：顶层已经因为纯附录页让过一层时
      // （`Appendix` → `A Implementation Details` → `A.1 …`），子节只算段数差就会
      // 与父节同层，父节的区间在第一个子节处断掉（实测 27 字符）。
      const topOffset = letter !== undefined && letterTopOffset.has(letter) ? letterTopOffset.get(letter) : 0
      entry.appendix = Math.max(1, ownSegments - (letterBased ? baseSegments : 0)) + (letterBased ? topOffset : 0)
      lastLabeledAppendix = entry.appendix + (bareAppendixPage ? 1 : 0)
    }
  }

  const base = labeled[0].raw
  const out = []
  // 附录区的基准层级：附录顶层与**最后一个后置页**同级，其余挂到它下面一层。
  // 后置页自己是裸标题（depth 为 null），所以只能在这里拿它已经算好的 level。
  let appendixTop = undefined
  for (const [index, item] of list.entries()) {
    const entry = parsed[index]
    // 噪声项：比前一条有效标题**再深一层** —— 它其实是那一段的正文，不是新的一节。
    // 这样它既不进目录（outline 按 noise 过滤），切片时也落进所属那一节的区间里，
    // 不会把父节截断成半截。
    if (entry.noise) {
      // 噪声项夹在两个附录顶层之间（`A Algorithm…` 后面紧跟被误标成标题的 prompt
      // 字段名）时，它属于附录顶层那一层，不该再往下探 —— 否则下一条真正的附录顶层
      // 会被它顶到更深处，整段附录塌成一条线。
      const before = out.filter(other => other.noise !== true).at(-1)
      const deeper = before === undefined ? entry.raw : before.level + 1
      const level = appendixTop === undefined ? deeper : Math.min(deeper, appendixTop + 1)
      out.push({ ...item, level, noise: true })
      continue
    }
    const level = entry.depth === null ? entry.raw : base + entry.depth - 1
    // 目录页：与**前一条有效标题**同级（它是版面分界，不是子节），标 `toc` 而不是 `kind`：
    // 它既不是前置也不是后置页，读端要单独处理（不进目录、不能按标题取到，但**算边界**）。
    if (entry.matter === 'toc') {
      const before = out.filter(other => other.noise !== true).at(-1)
      out.push({ ...item, level: before === undefined ? entry.raw : before.level, toc: true })
      continue
    }
    // kind 只标前置/后置页，其余不加键 —— 已有字段形状不为这一处变形。
    out.push(entry.matter === '' ? { ...item, level } : { ...item, level, kind: entry.matter })
    // 附录区的基准**只取一次**：最后一个后置页那一层。之后不再随前一条漂移 ——
    // 否则每遇一个附录顶层就按「前一条」（可能是更深的子项）重设，层级会一路爬升。
    if (entry.matter === 'back-matter') appendixTop = level
  }

  // 附录区：顶层与后置页平级、其余挂到它下面一层。
  if (appendixTop !== undefined) {
    // 偏移按各自标签的段数定，但**一次最多下落一层**：父级被整段丢掉的 `B.2.1` 在没有
    // `B.2` 的区段里仍要贴着上一条走，不能凭空跳两级。
    let previous = appendixTop
    for (const [index, entry] of parsed.entries()) {
      if (entry.appendix === undefined) continue
      const level = appendixTop + Math.min(entry.appendix, previous - appendixTop + 1)
      out[index].level = level
      previous = level
    }
  }
  const shallowest = out.reduce((min, item) => Math.min(min, item.level), Infinity)
  if (Number.isFinite(shallowest) && shallowest !== 1) {
    for (const item of out) item.level = Math.max(1, item.level - shallowest + 1)
  }
  return out
}

/**
 * 每个 heading 块的有效层级，返回 Map<块下标, 层级>（非 heading 不在表里）。
 *
 * 目录、正文切片、导出三处都必须用**同一套**层级：目录里 `2.1` 缩进在 `2` 之下、
 * 读「第 2 节」却只给半个段落，就是两边各算一遍的典型后果。
 *
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {Map<number, number>}
 */
const headingTables = new WeakMap()

function headingTable(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  if (Object.isFrozen(list) && headingTables.has(list)) return headingTables.get(list)
  const indexes = []
  const items = []
  list.forEach((block, index) => {
    if (block?.type !== 'heading') return
    indexes.push(index)
    items.push({
      level: Math.min(Math.max(Number.isInteger(block?.level) ? block.level : 2, 1), 6),
      title: headingTitle(block),
    })
  })
  const levelled = sectionLevelItems(items)
  const keyOf = title => plainInlineText(title).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
  const repeated = new Map()
  items.forEach((item, position) => {
    const key = keyOf(item.title)
    repeated.set(key, [...(repeated.get(key) ?? []), position])
  })
  for (let position = 0; position < indexes.length; position += 1) {
    const entry = levelled[position]
    if (entry.noise || entry.toc) continue
    const index = indexes[position]
    const next = indexes[position + 1] ?? list.length
    // A detached duplicate without any intervening body is a layout artifact. Keep its block.
    const currentBox = list[index].bbox, followingBox = list[next]?.bbox
    const reversed = list[index].page === list[next]?.page && Array.isArray(currentBox) && Array.isArray(followingBox) && currentBox[1] > followingBox[1] + 20
    if (position > 0 && reversed && next === index + 1 && (repeated.get(keyOf(entry.title)) ?? []).some(other => other > position
      && (indexes[other + 1] ?? list.length) > indexes[other] + 1)) {
      entry.noise = true
      continue
    }
    const continued = /\s*\((?:continued|cont[.'’]?d)\)\s*$/i
    if (continued.test(entry.title) && items.slice(0, position).some(item => keyOf(item.title) === keyOf(entry.title.replace(continued, '')))) {
      entry.noise = true
      if (levelled[position + 1] && /^[a-z].*[?？]$/.test(levelled[position + 1].title)) levelled[position + 1].noise = true
    }
  }

  // Recover parent/child evidence from indentation, only when an unnumbered heading has no body.
  for (let position = 0; position + 1 < indexes.length; position += 1) {
    const entry = levelled[position], next = levelled[position + 1]
    if (entry.noise || entry.toc || entry.kind || LABEL_PREFIX.test(entry.title) || DROPPED_LETTER.test(entry.title)) continue
    if (indexes[position + 1] !== indexes[position] + 1 || entry.level !== next.level || next.noise || next.toc) continue
    const box = list[indexes[position]].bbox, nextBox = list[indexes[position + 1]].bbox
    if (!Array.isArray(box) || !Array.isArray(nextBox)) continue
    const body = list[indexes[position + 1] + 1]
    const bodyBox = body?.bbox
    const indented = nextBox[0] - box[0] >= 16
    const centered = Array.isArray(bodyBox) && body.page === list[indexes[position]].page
      && Math.abs((box[0] + box[2] - bodyBox[0] - bodyBox[2]) / 2) <= 12
      && box[0] - bodyBox[0] >= 40 && Math.abs(nextBox[0] - bodyBox[0]) <= 12
    if (!indented && !centered) continue
    for (let at = position + 1; at < indexes.length; at += 1) {
      const child = levelled[at], childBox = list[indexes[at]].bbox
      if (child.noise || child.toc) continue
      if (child.level < entry.level || LABEL_PREFIX.test(child.title) || DROPPED_LETTER.test(child.title)) break
      if (!Array.isArray(childBox) || (indented && childBox[0] < box[0] + 16)) break
      if (centered && at > position + 1 && childBox[0] - bodyBox[0] >= 40) break
      child.level = Math.max(child.level, entry.level + 1)
    }
  }
  // Repeated short labels such as “Children.” are subordinate fields, not sibling sections.
  for (let position = 1; position < indexes.length; position += 1) {
    const entry = levelled[position]
    if (!entry.noise && !entry.toc && /^[\p{L}]+[.。]$/u.test(entry.title)
      && (repeated.get(keyOf(entry.title)) ?? []).length > 1) {
      const previous = levelled.slice(0, position).filter(item => !item.noise && !item.toc).at(-1)
      if (previous && !/[.。]$/.test(previous.title)) entry.level = previous.level + 1
    }
  }
  const parents = [], paths = new Map()
  for (let position = 0; position < indexes.length; position += 1) {
    const entry = levelled[position]
    if (entry.noise || entry.toc) continue
    while (parents.length && parents.at(-1).level >= entry.level) parents.pop()
    paths.set(position, parents.map(parent => parent.title))
    entry.path = [...paths.get(position), entry.title]
    parents.push({ level: entry.level, title: entry.title })
  }
  for (const positions of repeated.values()) {
    const visible = positions.filter(position => !levelled[position].noise && !levelled[position].toc)
    if (visible.length < 2) continue
    for (const position of visible) {
      const entry = levelled[position], path = paths.get(position)
      const sourceTitle = entry.title
      let title
      for (let depth = 1; depth <= path.length; depth += 1) {
        const prefix = path.slice(-depth).join(' / ')
        if (visible.every(other => other === position || paths.get(other).slice(-depth).join(' / ') !== prefix)) {
          title = prefix + ' / ' + sourceTitle
          break
        }
      }
      entry.title = title ?? sourceTitle + ' [b:' + list[indexes[position]].id + ']'
    }
  }
  const usedTitles = new Set()
  for (let position = 0; position < indexes.length; position += 1) {
    const entry = levelled[position]
    if (entry.noise || entry.toc) continue
    const base = entry.title, anchor = ' [b:' + list[indexes[position]].id + ']'
    if (usedTitles.has(keyOf(entry.title))) entry.title = base + anchor
    let suffix = 2
    while (usedTitles.has(keyOf(entry.title))) entry.title = base + anchor + ' (' + suffix++ + ')'
    usedTitles.add(keyOf(entry.title))
  }
  const table = { indexes, levelled }
  if (Object.isFrozen(list)) headingTables.set(list, table)
  return table
}

/** Display text never changes the source text used by translations, annotations and block matching. */
export function headingTitle(block) {
  return plainInlineText(typeof block?.displayTitle === 'string' ? block.displayTitle : typeof block?.sourceText === 'string' ? block.sourceText : '').replace(/\s+/g, ' ').trim()
}

/** Only a trusted document title may replace a contaminated first heading; never guess a prefix. */
export function withDocumentTitle(blocks, title) {
  if (!Array.isArray(blocks) || typeof title !== 'string') return blocks
  const clean = plainInlineText(title).replace(/\s+/g, ' ').trim()
  const index = blocks.findIndex(block => block.type === 'heading')
  if (index < 0 || clean === '' || clean.length > 300 || headingTitle(blocks[index]).length <= 300) return blocks
  const next = blocks.slice()
  next[index] = Object.freeze({ ...blocks[index], displayTitle: clean })
  return Object.freeze(next)
}

/** The shared heading decisions used by outline, section addressing, search and audit. */
export function headingEntries(blocks) {
  const { indexes, levelled } = headingTable(blocks)
  return indexes.map((index, position) => ({ ...levelled[position], index }))
}

export function headingLevels(blocks) {
  const { indexes, levelled } = headingTable(blocks)
  const levels = new Map()
  indexes.forEach((index, position) => levels.set(index, levelled[position].level))
  return levels
}

/**
 * **进目录的**标题块下标，顺序即目录顺序。
 *
 * 🔴 序号（`#12`）必须按这一份数，不能按「所有 heading」数：被上游误标成标题的正文
 * 不进目录，却仍占一个 heading 块位。按全部 heading 数序号时，目录第 25 行对到的是
 * 第 25 个 heading —— 而那篇的 prompt 附录里有十几处噪声，于是 #25 之后整段错位
 * （实测 2c3992d2：目录 36 行、heading 50 个，12 行对不上）。
 */
export function visibleHeadingIndexes(blocks) {
  const { indexes, levelled } = headingTable(blocks)
  // 🔴 目录页（`Contents`）与噪声标题一样**不进目录**，但两者在切片里的地位相反：
  // 噪声是某一节的正文（不关节），目录页是版面分界（关节）。所以这里一并滤掉，
  // 边界判断那边（slicing.sectionRange）另按 `toc` 处理。
  return indexes.filter((_, position) => levelled[position].noise !== true && levelled[position].toc !== true)
}
