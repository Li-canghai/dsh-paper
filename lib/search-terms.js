/**
 * 检索的词法与评分：**只有这一份**。
 *
 * 跨篇检索有两条路径（扫描一份 Markdown、查倒排索引），两条必须给出**同一个**答案 ——
 * 同一段文字切出的词、同一份词干化规则、同一个打分公式。各写一份看着像两处小重复，
 * 实际是两条越走越远的路：改了一边忘了另一边，结果是「同一个查询换个入口就换一批命中」，
 * 而且这种分叉只在真实语料上才显形，单测很难抓到。
 *
 * 所以词干化、分词、打分、查询解析全部收在这里，宿主侧（tool-host）与索引侧都从这里取。
 *
 * 🔴 改动这里的**词法**（`stemOf` / `searchableText` / `tokensOf` / `parseQuery`）必须
 * 同时 +1 `TOKENIZER_VERSION`，否则已建好的索引会继续用旧词法作答 —— 版本对不上就整库重建，
 * 这是「索引是可选的加速层」能成立的前提。
 *
 * 改动**打分**（`scoreSegment` / `scoreOfBlock` / `kindWeightOf`）同样要 +1
 * `SCORING_VERSION`，但**不重建**：索引里没有分数，换公式只是换一次折算。
 *
 * 纯函数，无 IO、无时钟：同一输入两次调用结果逐字节相同。
 */

import { mapMarkdownProse } from './markdown-literals.js'

/**
 * 词法版本：切词 / 词干化 / 查询解析的口径。改这些函数就必须 +1。
 *
 * 共享文本归一化、保守词形与查询单元规则；已有索引的版本不同时重新构建。
 */
export const TOKENIZER_VERSION = 7

/**
 * 评分版本：命中如何累加成分数。
 *
 * - `1`：`出现次数 × 块种类权重`（旧口径，保留只为对照）
 * - `2`（现行）：`Σ BM25(每词) × 块种类权重`
 *
 * 🔴 换评分**不需要重建索引**：索引里存的是词 → 块指针、块长、块种类，一个分数都没有。
 * manifest 里的 `scoringVersion` 只作审计。这与 `TOKENIZER_VERSION` 相反 —— 词法变了
 * 倒排就失效，必须整库重建。
 *
 * 切到 2 之后排序确实会动，而且动得看得见：`temporal` 的 top-20 在 b=0.75 下从
 * 「19 段正文 + 1 标题」变成「5 段 + 7 标题」；b=0.5 下回到「20 段正文 + 0 标题」。
 */
export const SCORING_VERSION = 2

/** 支持的评分版本。给测试用：两条路径必须在**同一个版本**下给出同一个答案。 */
export const SCORING_VERSIONS = Object.freeze([1, 2])

/** BM25 的两个常数（`k1` 取 Robertson 的默认值）。 */
export const BM25_K1 = 1.2
/**
 * 长度归一化的强度。
 *
 * **0.75 会把短标题块顶到正文前面**：真实库上 `temporal` 的 top-20 里标题从 0 条涨到 9 条，
 * 而用户要的是「哪一段在讲这件事」，不是「哪一节的标题里有这个词」。0.5 下 top-20 是
 * 20 段正文 + 0 标题。这个值是五种组合（v1 / 0.75 / 0.75+minNorm / 0.5 / 0.5+minNorm）
 * 在同一批 556 个候选块上量出来的，不是拍的。
 */
export const BM25_B = 0.5

/**
 * 单个词的 BM25 贡献。
 *
 * @param {{termFrequency: number, documentFrequency: number, blockCount: number,
 *   blockLength: number, averageLength: number}} input
 */
export function bm25Of({ termFrequency, documentFrequency, blockCount, blockLength, averageLength }) {
  if (!(termFrequency > 0) || blockCount <= 0) return 0
  const idf = Math.log(1 + (blockCount - documentFrequency + 0.5) / (documentFrequency + 0.5))
  const ratio = averageLength > 0 ? blockLength / averageLength : 0
  const norm = 1 - BM25_B + BM25_B * ratio
  return (idf * (termFrequency * (BM25_K1 + 1))) / (termFrequency + BM25_K1 * norm)
}

/**
 * 把一个块的命中折成分数 —— **两条路径唯一的分叉点，也是唯一的收敛点**。
 *
 * @param {{occurrences: number, weight: number, termFrequencies?: Map<string, number>,
 *   documentFrequencies?: Map<string, number>, blockCount?: number, blockLength?: number,
 *   averageLength?: number, scoringVersion?: number}} input
 */
export function scoreOfBlock(input) {
  const weight = Number.isFinite(input.weight) ? input.weight : 1
  if ((input.scoringVersion ?? SCORING_VERSION) !== 2) return input.occurrences * weight
  const counts = input.termFrequencies
  const df = input.documentFrequencies
  if (!(counts instanceof Map) || !(df instanceof Map)) return input.occurrences * weight
  let total = 0
  for (const [stem, termFrequency] of counts) {
    total += bm25Of({
      termFrequency,
      documentFrequency: df.get(stem) ?? 0,
      blockCount: input.blockCount ?? 0,
      blockLength: input.blockLength ?? 0,
      averageLength: input.averageLength ?? 0,
    })
  }
  return total * weight
}

/**
 * 退化检索里「命中词数」的加权：命中的单元数乘一个大于任何单块 BM25 的量级，
 * 保证**命中更多的块一定排在命中更少的块前面**，再在同等命中数内按 BM25 排。
 *
 * 覆盖率达标后，仍优先保留命中更多单元的块，再按 BM25 区分相同覆盖率的结果。
 *
 * 只在 `hitUnits < totalUnits`（即真的发生了退化）时才生效：全部命中的查询，
 * 所有候选的命中数相同，加不加这一项都不改变相对顺序 —— 但会让分数数字变化，
 * 所以**只在缺词时加**，齐全时保持原有分数不动。
 */
export const PARTIAL_HIT_WEIGHT = 1000

/**
 * 把命中数折进分数（只在缺词时）。
 *
 * @param {number} score 原始 BM25 分数
 * @param {{hitUnits?: number, totalUnits?: number}} [input]
 * @returns {number}
 */
export function withPartialHitBoost(score, input = {}) {
  const hit = Number.isFinite(input.hitUnits) ? input.hitUnits : 0
  const total = Number.isFinite(input.totalUnits) ? input.totalUnits : 0
  if (total <= 0 || hit >= total || hit <= 0) return score
  return hit * PARTIAL_HIT_WEIGHT + score
}

/** 一次检索默认回多少条、上限多少；跨篇时每篇最多回几条。 */
export const SEARCH_DEFAULT_LIMIT = 20
export const SEARCH_MAX_LIMIT = 50
/** 片段默认宽度（字符）与可调上限：写综述时常常要整段，而不是「片段 + blockId 再取一次」。 */
export const SNIPPET_DEFAULT_CHARS = 90
export const SNIPPET_MAX_CHARS = 2000

export function clampSearchLimit(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : SEARCH_DEFAULT_LIMIT
  if (number < 1) return 1
  return Math.min(number, SEARCH_MAX_LIMIT)
}

/** 翻页偏移。负数与非法值一律当 0 —— 翻页出错不该让整次检索失败。 */
export function clampSearchOffset(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

export function clampSnippetChars(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return SNIPPET_DEFAULT_CHARS
  return Math.min(Math.floor(value), SNIPPET_MAX_CHARS)
}

/** 命中片段：只留第一次命中附近那一截，两端用省略号标出还有更多。 */
export function snippetOf(flat, at, width = SNIPPET_DEFAULT_CHARS) {
  if (at < 0) return flat.slice(0, width)
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(flat.length, start + width)
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '')
}

/**
 * 行内标签：只影响字形，**不切断单词**。
 *
 * 🔴 MinerU 常把单词里的字母判成上/下标（`Lar<sub>g</sub>e Lan<sup>g</sup>uage Models`）。
 * 一律当分隔的话，可见的 `Large` 在检索侧变成 `Lar g e` —— 扫描与倒排共用这一份归一化，
 * 于是两条路径都 matched=0（实测）。剥壳保留连续文字，与阅读器「折掉行内 HTML」的表示对齐。
 */
const INLINE_TAG = /^(?:sub|sup|b|i|em|strong|u|s|del|ins|mark|small|big|span|font|code|tt|kbd|var|abbr|cite|q)$/i

/**
 * 已知块级、表格与换行标签保留分隔；未知的单独占位符作为字面内容保留。
 * `<td>a</td><td>b</td>` 是两段内容，拼成 `ab` 会凭空造出一个词。
 */
const BLOCK_TAG = /^(?:a|address|area|article|aside|audio|base|bdi|bdo|blockquote|body|br|button|canvas|caption|center|col|colgroup|data|datalist|dd|details|dfn|dialog|div|dl|dt|embed|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hgroup|hr|html|iframe|img|input|label|legend|li|link|main|map|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|p|param|picture|pre|progress|rp|rt|ruby|script|search|section|select|slot|source|style|summary|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|ul|video|wbr)$/i

const MARKUP_TAG = /<\/?([a-z][a-z0-9_.-]*(?::[a-z][a-z0-9_.-]*)?)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi

/** Paired or attributed markup is structural; bare unknown placeholders remain literal. */
function stripSearchMarkup(text, pairedOnly = false) {
  if (!text.includes('<')) return text
  const open = new Map(), paired = new Set()
  for (const match of text.matchAll(MARKUP_TAG)) {
    const name = match[1].toLowerCase()
    if (match[0].startsWith('</')) {
      const start = open.get(name)?.pop()
      if (start !== undefined) { paired.add(start); paired.add(match.index) }
    } else if (!match[0].endsWith('/>')) {
      if (!open.has(name)) open.set(name, [])
      open.get(name).push(match.index)
    }
  }
  return text.replace(MARKUP_TAG, (tag, name, at) => {
    if (pairedOnly && !paired.has(at)) return tag
    if (INLINE_TAG.test(name)) return ''
    return paired.has(at) || BLOCK_TAG.test(name) || tag.endsWith('/>') || /\s+[a-z_:][-\w:.]*\s*=/i.test(tag) ? ' ' : tag
  })
}

/**
 * 命中判定与片段显示用的文本形态：去掉 MinerU 留下的 HTML 残渣（`<td>` `<sup>` …）、
 * 解掉几个常见实体、空白压平。
 *
 * 代码和有定界符的公式不剥标签；正文中的比较号与非 HTML 占位符保留。
 */
export const ENTITY_TEXT = Object.freeze({ amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", '#39': "'", ndash: '-', mdash: '-', shy: '' })

export function searchableText(text) {
  const plain = mapMarkdownProse(String(text).normalize('NFKC'), prose => stripSearchMarkup(prose))
  return normalizeSearchText(plain)
}

/** Character and spacing normalization shared by queries and document text. */
function normalizeSearchText(text) {
  const normalized = text
    .replace(/&(amp|lt|gt|nbsp|quot|apos|#39|ndash|mdash|shy);/g, (_all, name) => ENTITY_TEXT[name])
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, value) => {
      const code = value[0].toLowerCase() === 'x' ? parseInt(value.slice(1), 16) : Number(value)
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity
    })
    .normalize('NFKC')
    .replace(/[\u00ad\u200b\ufeff]/g, '')
    .replace(/[\u2010\u2011]/g, '-')
  const joined = /-[ \t]*\r?\n/.test(normalized)
    ? mapMarkdownProse(normalized, prose => prose.replace(/(\p{L})-[ \t]*\r?\n[ \t]*(?=\p{L})/gu, '$1'))
    : normalized
  return joined.replace(/\s+/g, ' ').trim()
}

/**
 * 块 id → 种类权重。
 *
 * 表格与参考文献里一个词会被切进十几个单元格/条目，纯按出现次数排会让这类段落整片压过正文
 * （实测搜 temporal，前几条全是表格残渣）。这里按种类降权而不是把它们排除：只有表格里
 * 提过目标词时，它们仍然是唯一命中。id 形如 `p3-t2`，取中间那个字母（见 blocks.js 的
 * LETTER_BY_KIND）；不认识的形状按正文算，宁可不降权。
 */
export const KIND_WEIGHT = Object.freeze({ p: 1, h: 1, l: 0.9, n: 0.8, e: 0.6, c: 0.6, f: 0.5, t: 0.3, r: 0.2 })

/**
 * 块种类字母 → 权重。索引里只存字母（一个字符/块），打分时用这个函数取权重 ——
 * 与 `kindWeightOf` 是**同一张表**，不然两条路径的降权会不一致。
 */
export function kindWeightOfLetter(letter) {
  return KIND_WEIGHT[letter] ?? 1
}

export function kindWeightOf(blockId) {
  const match = /^p\d+-([a-z])\d+$/.exec(blockId)
  return match === null ? 1 : kindWeightOfLetter(match[1])
}

/**
 * 引号内保留词组；其余按文字与数字切分，去掉问句常词并合并重复词干。
 *
 * 词组解决「两个词挨在一起才算命中」；单词走下面的词形归一，所以 forget 与 forgetting
 * 互相搜得到 —— 子串匹配做不到这一半（搜 forgetting 时 forget 那几段是搜不到的）。
 */
const QUERY_STOP_WORDS = new Set('a an the and or of to in for on at by with from is are was were be been being how what which does do did can could would should why when where'.split(' '))

/** Strip matched formatting pairs, preserving unpaired comparisons/templates and Markdown literals. */
function stripQueryFormatting(text) {
  if (!text.includes('<')) return text
  return mapMarkdownProse(text, prose => stripSearchMarkup(prose, true))
}

export function parseQuery(query) {
  const phrases = []
  const normalized = normalizeSearchText(stripQueryFormatting(String(query).normalize('NFKC'))).replace(/[“”]/g, '"')
  const rest = normalized.replace(/"([^"]*)"/g, (_all, phrase) => {
    let flat = phrase.toLowerCase().trim()
    // Backticks inside a quoted snippet explicitly select literal paired HTML.
    const start = /^`+/.exec(flat)?.[0], end = /`+$/.exec(flat)?.[0]
    if (start && start === end && flat.length > start.length * 2) flat = flat.slice(start.length, -end.length).trim()
    if (flat !== '' && !phrases.includes(flat)) phrases.push(flat)
    return ' '
  })
  // Keep numeric compounds contiguous: GPT-4 must not match GPT-3 plus an unrelated 4.
  // Ordinary hyphenated words remain separate query units (long-term → long + term).
  const terms = [...rest.toLowerCase().matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:[.-][\p{L}\p{M}\p{N}]+)*(?:\+\+|#)?/gu)]
    .flatMap(match => /\p{N}/u.test(match[0]) ? [match[0]] : match[0].split(/[.-]/))
  const content = terms.filter(term => !QUERY_STOP_WORDS.has(term))
  const words = [], seen = new Set()
  for (const term of content.length > 0 ? content : terms) {
    const key = isPlainWord(term) ? stemOf(term) : term
    if (!seen.has(key)) { seen.add(key); words.push(term) }
  }
  return { words, phrases }
}

/**
 * 词尾归一：只切常见词尾，两边调同一个函数，所以只要落点一致就能互相命中。
 *
 * 不引词典、不引依赖；切完不足 4 个字符就放弃这条规则（timing 不该被切成 tim）。
 * 词尾双写回退一个（forgetting → forgett → forget），否则 forget 就搜不到它；
 * -ful 类派生也归一（forgetful / forgetfulness → forget）。
 * 不规则形（forgot）与 -able 类派生（unforgettable）不在能力范围内 —— 后者语义已经反过来。
 */
export const STEM_RULES = Object.freeze([
  ['fulness', ''], ['fully', ''], ['ful', ''],
  ['ingly', ''], ['edly', ''], ['ness', ''],
  ['ities', ''], ['ity', ''], ['ings', ''], ['ing', ''],
  ['ies', 'i'], ['ied', 'i'], ['ed', ''], ['es', ''],
  ['ly', ''], ['s', ''],
  // 最后的 y → i：memory / memories 要停在同一个落点（memori）。
  // 🔴 必须放在 'ity' 之后 —— 先换掉 y 的话 temporality 会变成 temporaliti，
  // 'ity' 那条规则就再也匹配不上了，于是它与 temporal 分成两个落点。
  ['y', 'i'],
])

export function stemOf(word) {
  if (/[0-9]/.test(word)) return word
  let stem = word
  // 复合词尾需要多轮，例如 forgetfulness → forgetful → forget。
  // 每轮都严格变短，所以一定收敛；上限 3 轮只为不被极端长词拖住。
  for (let pass = 0; pass < 3; pass += 1) {
    let stripped = false
    for (const [suffix, replacement] of STEM_RULES) {
      if (!stem.endsWith(suffix) || stem.length - suffix.length + replacement.length < 4) continue
      stem = stem.slice(0, stem.length - suffix.length) + replacement
      stripped = true
      break
    }
    if (!stripped) break
  }
  if (stem.length > 4 && stem[stem.length - 1] === stem[stem.length - 2]) stem = stem.slice(0, -1)
  return stem
}

/** ASCII 单词走词形归一；其余由扫描校验，中文保留子串语义。 */
export function isPlainWord(term) {
  return /^[a-z0-9]+$/.test(term)
}

/** Numeric identifiers constrain the query even when other terms are relaxed. */
export function isRequiredWord(term) {
  return /\p{N}/u.test(term)
}

/**
 * CJK 字符：汉字（含扩展区）、平假名、片假名、谚文。
 *
 * 两处用它，方向相反：
 *   - 查**一块正文**有没有：索引构建时记进 manifest（`cjk`）；
 *   - 查**一个查询单元**有没有：有就说明它只能做子串命中，于是「正文里一个 CJK 字符都没有」
 *     的篇整篇不可能命中 —— 不必读它、也不必切词。
 *
 * 🔴 判据必须是 **CJK**，不能放宽成「任意非 ASCII」：真实库 73 篇里 96 个 Markdown 含
 * 破折号、乘号、希腊字母（α β μ）或全角标点，按「任意非 ASCII」算，73 篇全都算「有」——
 * 于是一个都跳不过去，这项优化等于没做（实测非 ASCII 版 `记忆` 仍是 348 ms）。按 CJK 算
 * 只有 2 篇，才是真正省下来的那一批。
 *
 * 判据是**块正文**（`searchableText` 之后），不是原始 Markdown：块切分与 HTML 剥离都在那之前
 * 发生，两处必须用同一份文本，否则会出现「索引说没有、扫描却搜得到」。
 */
export const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function hasCjk(text) {
  return CJK.test(String(text))
}

/** 词与位置：既要数出现次数（打分），也要知道第一次出现的位置（截片段）。 */
export function tokensOf(lowerText) {
  const tokens = []
  // Preserve whole Latin words so ASCII queries cannot match fragments of caféine or naïve.
  for (const match of lowerText.matchAll(/[\p{Script=Latin}\p{N}][\p{Script=Latin}\p{M}\p{N}]*/gu)) {
    tokens.push({ text: match[0], at: match.index })
  }
  return tokens
}

const LATIN_EDGE = /[\p{Script=Latin}\p{M}\p{N}]/u

export function substringCount(lowerText, term) {
  let count = 0
  let firstAt = -1
  let at = lowerText.indexOf(term)
  while (at >= 0) {
    // Latin words and quoted phrases must not match inside a larger word; CJK remains substring-based.
    const left = (LATIN_EDGE.test(term[0]) && at > 0 && LATIN_EDGE.test(lowerText[at - 1]))
      || (/\p{N}/u.test(term[0]) && lowerText[at - 1] === '.' && /\p{N}/u.test(lowerText[at - 2] ?? ''))
    const end = at + term.length
    const right = (LATIN_EDGE.test(term.at(-1)) && end < lowerText.length && LATIN_EDGE.test(lowerText[end]))
      || (/\p{N}/u.test(term.at(-1)) && lowerText[end] === '.' && /\p{N}/u.test(lowerText[end + 1] ?? ''))
    if (!left && !right) {
      if (firstAt < 0) firstAt = at
      count += 1
    }
    at = lowerText.indexOf(term, at + term.length)
  }
  return { count, firstAt }
}

/**
 * 一段正文对本次查询的命中：每个匹配单元各数出现次数，乘上该块的种类权重。
 *
 * 未全部命中返回 null —— 多个词是 AND，问的是「哪几段同时谈到了这几件事」。
 *
 * 🔴 **每个匹配单元都要进 `counts`**，包括词干化不了的（中文、带连字符的词）与词组。
 * `counts` 是 BM25 的输入；只把纯 ASCII 词放进去，v2 下词组与中文查询的每个命中都会
 * 算成 0 分、然后按篇名顺序排 —— 命中数一个不少，顺序全乱，而且不报错。
 * 非词干单元的键是它**原文**（含空格或中文，不可能与 `[a-z0-9]+` 切出的词干撞上）。
 */
export function scoreSegment(text, words, phrases, cache, stats, minHits) {
  const flat = searchableText(text)
  const lowerText = flat.toLowerCase()
  const tokens = tokensOf(lowerText)
  // 块长度与总块数是 BM25 的分母，**每个块都要计入**（不只是命中的那些），
  // 所以统计发生在判定之前 —— 与索引侧「manifest 的 totalBlocks/totalTokens」同一口径。
  if (stats !== undefined) {
    stats.blocks += 1
    stats.length += tokens.length
  }
  // 一次令牌遍历同时数出**所有**查询词的位置与词频。不能「第一个没命中就 return」：
  // BM25 的 df 必须数全库，提前返回会让排在后面的词少算 df，而且少算多少取决于查询词的
  // 书写顺序 —— 索引侧的 df 来自倒排条数（精确），两条路径就会给出不同的分数。
  const wanted = new Set()
  for (const word of words) if (word.plain) wanted.add(word.stem)
  const found = new Map()
  const at = new Map()
  for (const token of tokens) {
    let stem = cache.get(token.text)
    if (stem === undefined) {
      stem = stemOf(token.text)
      cache.set(token.text, stem)
    }
    if (!wanted.has(stem)) continue
    found.set(stem, (found.get(stem) ?? 0) + 1)
    if (!at.has(stem)) at.set(stem, token.at)
  }

  // 命中按**查询单元**判，记账按**唯一键**记 —— 两件事必须分开。
  // 🔴 `memory memories` 两个单元归一到同一个词干：df 与词频各自只能记一次，
  // 因为倒排侧的 df 是「每块每词干一条」。按单元记账会让扫描的 df 翻倍、idf 反而变小
  // （df 越大 idf 越小），于是同一份数据在两条路径上排序相反 —— 这正是重复词把结果打乱的路径。
  const matched = new Map()
  let hitUnits = 0
  let missingIdentifier = false
  const collect = (key, count, position) => {
    if (!(count > 0)) return
    hitUnits += 1
    const prev = matched.get(key)
    if (prev === undefined) matched.set(key, { count, position })
    else if (position >= 0 && (prev.position < 0 || position < prev.position)) prev.position = position
  }
  for (const word of words) {
    if (word.plain) {
      const count = found.get(word.stem) ?? 0
      if (isRequiredWord(word.term) && count === 0) missingIdentifier = true
      collect(word.stem, count, at.get(word.stem) ?? -1)
      continue
    }
    const sub = substringCount(lowerText, word.term)
    if (isRequiredWord(word.term) && sub.count === 0) missingIdentifier = true
    collect(word.term, sub.count, sub.firstAt)
  }
  // 词组按归一后的连续文本与词边界校验，不随部分命中阈值放宽。
  let missingPhrase = false
  for (const phrase of phrases) {
    const sub = substringCount(lowerText, phrase)
    if (sub.count === 0) missingPhrase = true
    collect(phrase, sub.count, sub.firstAt)
  }
  // 记账在**阈值判定之前**：df 数的是全库「含这个词干的块」，只命中部分单元的块也必须计入。
  // 提前 return 会让 df 少算，少算多少取决于这个词写在查询里的第几位 —— 索引侧不会少算。
  const counts = new Map()
  let occurrences = 0
  let firstAt = -1
  for (const [key, hit] of matched) {
    counts.set(key, hit.count)
    occurrences += hit.count
    if (stats !== undefined) stats.df.set(key, (stats.df.get(key) ?? 0) + 1)
    if (hit.position >= 0 && (firstAt < 0 || hit.position < firstAt)) firstAt = hit.position
  }
  if (missingIdentifier || missingPhrase || !meetsThreshold(hitUnits, words.length + phrases.length, minHits)) return null
  return { flat, firstAt, occurrences, counts, length: tokens.length, hitUnits, totalUnits: words.length + phrases.length }
}

/**
 * 命中单元的判定阈值 —— **两条路径共用这一条**。
 *
 * 默认是**全部命中**（严格 AND：多词问的是「哪几段同时谈到了这几件事」）。
 * 全词零命中时，调用方可按 {@link degradedMinHits} 保留多数单元命中的结果。
 *
 * @param {number} hitUnits 这一段命中了几个查询单元
 * @param {number} totalUnits 这次查询一共几个单元
 * @param {number} [minHits] 阈值；缺省 = 全部
 * @returns {boolean}
 */
export function meetsThreshold(hitUnits, totalUnits, minHits) {
  if (totalUnits <= 0) return false
  if (hitUnits <= 0) return false
  const needed = Number.isFinite(minHits) && minHits > 0 ? Math.min(Math.floor(minHits), totalUnits) : totalUnits
  return hitUnits >= needed
}

/**
 * 降级仍须命中至少两个单元且覆盖六成；单词或双词查询保持全部命中。
 *
 * @param {number} totalUnits 去重后的查询单元数。
 * @returns {number}
 */
export function degradedMinHits(totalUnits) {
  return Math.min(totalUnits, Math.max(2, Math.ceil(totalUnits * 0.6)))
}
/**
 * 一个块切出的词与归一化文本 —— **索引构建与扫描打分必须走这一条**。
 *
 * 两处各自写一遍「先剥 HTML 再转小写再按 [a-z0-9]+ 切」看着无害，但只要有一处顺序不同
 * （比如先切再剥），同一个块就会切出不同的词，索引与扫描从此给出不同答案。
 *
 * @param {unknown} text 块正文（`markedSegments` 的 text）。
 * @returns {{flat: string, lower: string, tokens: Array<{text: string, at: number}>}}
 */
export function tokenizeBlock(text) {
  const flat = searchableText(text)
  const lower = flat.toLowerCase()
  return { flat, lower, tokens: tokensOf(lower) }
}

/**
 * 块内词干词频：`Map<stem, count>`。索引存的就是它，扫描对照的也是它。
 *
 * `cache` 是可选的词形缓存：一次检索里几千个词反复出现，不缓存就是反复切词尾。
 * 缓存不跨调用 —— 词表只增不减，留着等于给进程塞一份永不回收的字典。
 * 构建索引时传同一份也行 —— 缓存只影响速度，不影响结果。
 *
 * @param {Array<{text: string}>} tokens `tokenizeBlock` 的 tokens。
 * @param {Map<string, string>} [cache]
 * @returns {Map<string, number>}
 */
export function termFrequencies(tokens, cache) {
  const counts = new Map()
  for (const token of tokens) {
    let stem = cache?.get(token.text)
    if (stem === undefined) {
      stem = stemOf(token.text)
      cache?.set(token.text, stem)
    }
    counts.set(stem, (counts.get(stem) ?? 0) + 1)
  }
  return counts
}
