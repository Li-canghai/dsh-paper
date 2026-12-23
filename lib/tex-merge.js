/**
 * 合并层：把源码块与 MinerU 块逐块择优，产出一份新的 content_list。
 *
 * 三条规则，都来自实测：
 *   - 相似度 ≥ 0.85：两边是同一块，**内容用源码**（源码是作者写的，MinerU 是 OCR 结果）；
 *   - 0.5 ≤ 相似度 < 0.85：仍用源码，但标 medium —— 交给调用方记进旁挂 JSON，
 *     将来出问题能查；
 *   - < 0.5：**保留 MinerU**。这条是「不接受变差」的兜底：配不上就说明我们对不上，
 *     此时换成源码等于拿不确定的内容替换已经能读的内容。
 *
 * 🔴 位置永远来自 PDF：page_idx 与 bbox **一律保留 MinerU 那一份**。源码里没有页码，
 * 对齐层给的是推算值；MinerU 的 page_idx 是上游服务按真实页面给的。
 *
 * 纯函数：无 IO、无时钟。
 */
import { plainInlineText } from './inline-html.js'
import { similarity, tokenize } from './text-similarity.js'

/** 高置信阈值：内容直接采用。 */
const HIGH_SIMILARITY = 0.85
/** 低置信阈值：低于此值保留 MinerU。 */
const MEDIUM_SIMILARITY = 0.5
/** 每块最多往后找多少个 MinerU 块。块序基本一致，200 条足够跨过一张表或一节参考文献。 */
const MATCH_WINDOW = 220
/** 只有这三类允许「源码有、MinerU 没有」时插入（有明确的环境边界，插错位置也不会误导读）。 */
// 图也允许插入：MinerU 把图识别成 chart 或干脆漏掉都有实测，而漏掉的图用户无法恢复；
// 重复的图看得见、删得掉。
const INSERTABLE_KINDS = new Set(['math', 'table', 'code', 'figure'])
/**
 * medium 档（0.5 ≤ 相似度 < 0.85）额外要求的词元长度比区间。
 *
 * 只在 high 档之外加这一道，是因为实测 medium 档里混着两类明确的错误替换：
 *   ① MinerU 把相邻两三段并成一个块 —— 「A+B」整块被换成「B」，A 的内容静默消失；
 *   ② 根本配错段 —— 实测相似度 0.59 的两段（「Recent advancements in LLMs…」与
 *      「These agents typically employ an LLM…」）被当成同一段替换掉了。
 * 两类都有一个共同的可测特征：两边的词元数差得多（实测 45/74、61/80、113/183）。
 * 同一段的两个版本不会差这么多，所以 medium 档要求长度比落在 [0.8, 1.25]。
 * high 档不加：那时两边已经逐字相近，再卡长度只会误伤公式与引用编号造成的偏差。
 */
const MIN_MEDIUM_RATIO = 0.8
const MAX_MEDIUM_RATIO = 1.25

/** 块类型判定：与 blocks.js 的 blockKindOf 同口径，保证两边数的是同一种块。 */
function kindOf(item) {
  const type = typeof item?.type === 'string' ? item.type : ''
  if (type === 'text') return Number.isInteger(item.text_level) ? 'heading' : 'para'
  if (type === 'equation') return 'math'
  if (type === 'table') return 'table'
  if (type === 'image' || type === 'chart') return 'figure'
  if (type === 'code') return 'code'
  if (type === 'ref_text') return 'references'
  return 'para'
}

/** 数学区的占位词元：两边公式的形态差异很大，让它参与比较只会稀释正文的相似度。 */
const MATH_TOKEN = ' mathtoken '
/** 标题编号：`2.1. Mem0` 里的 `2.1.` 是排版产物，作者写的是 `\\section{Mem0}`。 */
const HEADING_NUMBER = /^\s*(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)*)\.?\s+/

/**
 * 比较用的文本：正文取 text，图表取 caption（与对齐层同口径）。
 *
 * 🔴 **比较前必须折掉 MinerU 写进正文的行内标签。** 块的对齐指纹（{@link fingerprintOf}）
 * 要留原文，但「两块是不是同一段」问的是读者看到的字：实测 Mem0 的 MinerU 版是
 * `Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models`，源码版是 `Large Language Models`，
 * 词元交集为 0 —— 同一段的两版被判成不相似，全篇相似度中位数只有 0.082、高置信匹配仅 1 块。
 * 折掉标签后中位数 0.500、高置信 45 块。
 *
 * 公式同样归一成一个占位词元：MinerU 的 `$\\left( m _ { t - 1 } , m _ { t } \\right)$` 与源码的
 * `$(m_{t-1}, m_t)$` 词元形态差得远，参与比较会把整段拉到阈值以下。
 *
 * 标题去掉编号再比：源码 `Mem0` 对 MinerU `2.1. Mem0` 的 Jaccard 只有 0.33，够不到 medium。
 */
function compareTextOf(item) {
  let raw = ''
  if (typeof item?.text === 'string' && item.text !== '') raw = item.text
  else if (typeof item?.caption === 'string' && item.caption !== '') raw = item.caption
  if (raw === '') return ''
  const kind = kindOf(item)
  let text = plainInlineText(raw)
  // 🔴 **公式块不能做公式归一**：归一之后任何两个公式都只剩同一个占位词元，相似度恒为 1，
  // 于是每一对不同的公式都被判成 high，cursor 一路推进到错误的位置，后面的块全部错位。
  // 正文块归一，公式块按原样比（公式本来就该靠符号决出胜负，见 text-similarity 的注释）。
  if (kind !== 'math') text = text.replace(/\$\$[\s\S]*?\$\$/g, MATH_TOKEN).replace(/\$[^$\n]*\$/g, MATH_TOKEN)
  if (kind === 'heading') text = text.replace(HEADING_NUMBER, '')
  return text
}

/**
 * 对齐指纹用的原文：MinerU 那一份 text（没有就取 caption 拼接）。
 *
 * 必须单独留下来：markdown 里那串字是 MinerU 写的，块的 text 一旦换成源码，
 * 用源码文本去 markdown 里找位置必然找不到 —— 实测一篇论文因此从 352 个块标记
 * 掉到 213 个，牵连划线笔记挂载、大纲的块 id 区间，以及下次重解析保留旧 id 的依据。
 */
function fingerprintOf(item) {
  if (typeof item?.text === 'string' && item.text.trim() !== '') return item.text
  for (const key of ['table_caption', 'image_caption', 'chart_caption', 'code_caption']) {
    const value = item?.[key]
    if (!Array.isArray(value)) continue
    const joined = value.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim()).join('\n')
    if (joined !== '') return joined
  }
  return ''
}

/** 把源码块的内容字段搬到 MinerU 块上，位置字段不动。 */
function applyContent(target, source) {
  const next = { ...target }
  const original = fingerprintOf(target)
  if (original !== '') next.mineru_source = original
  if (typeof source.text === 'string' && source.text !== '') next.text = source.text
  if (typeof source.table_body === 'string' && source.table_body !== '') next.table_body = source.table_body
  if (typeof source.img_path === 'string' && source.img_path !== '') next.img_path = source.img_path
  if (typeof source.code_body === 'string' && source.code_body !== '') next.code_body = source.code_body
  return next
}

/** 插入位置：按页码与 y 坐标找第一个「排在它后面」的 MinerU 块。 */
function insertionIndex(list, item) {
  const page = Number.isInteger(item?.page_idx) ? item.page_idx : 0
  const top = Array.isArray(item?.bbox) ? item.bbox[1] : Number.POSITIVE_INFINITY
  for (let index = 0; index < list.length; index += 1) {
    const other = list[index]
    const otherPage = Number.isInteger(other?.page_idx) ? other.page_idx : 0
    if (otherPage > page) return index
    if (otherPage < page) continue
    const otherTop = Array.isArray(other?.bbox) ? other.bbox[1] : Number.POSITIVE_INFINITY
    if (otherTop > top) return index
  }
  return list.length
}

/**
 * 逐块择优。
 *
 * @param {Array<object>} mineruList MinerU 的原始 content_list
 * @param {Array<object>} texItems 源码块（已过对齐层，带 page_idx/bbox）
 * @param {{high?: number, medium?: number, window?: number}} [options]
 * @returns {{list: Array<object>, stats: {total: number, matched: number, high: number,
 *            medium: number, kept: number, inserted: number},
 *            applied: Array<{kind: string, confidence: string, similarity: number}>}}
 */

/** 图表/算法的编号：`Table 4`、`Figure 2`、`Algorithm 1`。 */
const REF_NUMBER = /\b(Table|Figure|Fig\.|Algorithm)\s*(\d+(?:\.\d+)*)/g

/**
 * 块级的交叉引用校验：源码这一段里的编号，与 MinerU 那一份（PDF 上印的）是否完全一致。
 *
 * 篇级自检（tex-pipeline 的 crossRefTrust）只能挡住「整体偏移」的论文；实测还有个别论文
 * 整体差异很小、个别块却偏了（Mem0 的 `Figure 2` 被算成 `Figure 1`）。配对成功之后再做一次
 * 逐块比对，偏了就放弃这一块 —— 方向始终是「宁可保留 MinerU」，不会反过来。
 *
 * 两边任一侧没有编号时判为一致：没有比对依据就不该否定。
 */
function refsAgree(sourceText, targetText) {
  const mine = new Map()
  for (const match of String(sourceText ?? '').matchAll(REF_NUMBER)) {
    const kind = match[1] === 'Fig.' ? 'Figure' : match[1]
    if (!mine.has(kind)) mine.set(kind, new Set())
    mine.get(kind).add(match[2])
  }
  if (mine.size === 0) return true
  const truth = new Map()
  for (const match of plainInlineText(String(targetText ?? '')).matchAll(REF_NUMBER)) {
    const kind = match[1] === 'Fig.' ? 'Figure' : match[1]
    if (!truth.has(kind)) truth.set(kind, new Set())
    truth.get(kind).add(match[2])
  }
  if (truth.size === 0) return true
  for (const [kind, set] of mine) {
    const other = truth.get(kind)
    if (other === undefined) return false
    if (set.size !== other.size) return false
    for (const value of set) if (!other.has(value)) return false
  }
  return true
}
export function mergeContentList(mineruList, texItems, options = {}) {
  const base = Array.isArray(mineruList) ? mineruList : []
  const source = Array.isArray(texItems) ? texItems : []
  const high = Number.isFinite(options.high) ? options.high : HIGH_SIMILARITY
  const medium = Number.isFinite(options.medium) ? options.medium : MEDIUM_SIMILARITY
  const window = Number.isFinite(options.window) ? options.window : MATCH_WINDOW

  const list = base.map(item => ({ ...item }))
  const stats = { total: list.length, matched: 0, high: 0, medium: 0, kept: 0, inserted: 0, granularity: 0, unresolved: 0 }
  const applied = []
  const consumed = new Set()
  let cursor = 0
  const pending = []

  for (const item of source) {
    // 切块层标了 unresolved 的块（引用编号无从得知，见 tex-blocks 的 CITE_CALL）：
    // 采用它就等于把原文里的 `[24]` 丢掉，宁可保留 MinerU 那一份。
    if (item?.unresolved !== undefined) {
      stats.kept += 1
      stats.unresolved += 1
      continue
    }
    // 交叉引用编号与 PDF 对不上（或压根算不出来）时，带引用的段落同样退回 MinerU。
    if (item?.codeRef === true && options.refTrust === false) {
      stats.kept += 1
      stats.unresolved += 1
      continue
    }
    const kind = kindOf(item)
    const needle = new Set(tokenize(compareTextOf(item)))
    if (needle.size === 0) {
      // 没有可比文本的块（图就是这种）不参与匹配，但可插入的类型仍要进队列 ——
      // 直接跳过会让源码侧好不容易转出来的图白丢。
      if (INSERTABLE_KINDS.has(kind)) pending.push(item)
      continue
    }
    const limit = Math.min(list.length, cursor + window)
    let best = null
    for (let index = cursor; index < limit; index += 1) {
      if (consumed.has(index)) continue
      if (kindOf(list[index]) !== kind) continue
      const score = similarity(needle, new Set(tokenize(compareTextOf(list[index]))))
      if (best === null || score > best.score) best = { index, score }
    }
    if (best === null || best.score < medium) {
      // 配不上：源码这一块不采用。可插入的类型先排队，等全部匹配完再定位置。
      if (INSERTABLE_KINDS.has(kind)) pending.push(item)
      stats.kept += 1
      continue
    }
    // medium 档再加一道长度比（见 MIN_MEDIUM_RATIO）：相似度够不代表两边说的是同一段。
    const sourceTokens = needle.size
    const targetTokens = new Set(tokenize(compareTextOf(list[best.index]))).size
    const confidence = best.score >= high ? 'high' : 'medium'
    if (confidence === 'medium' && targetTokens > 0) {
      const ratio = sourceTokens / targetTokens
      if (ratio < MIN_MEDIUM_RATIO || ratio > MAX_MEDIUM_RATIO) {
        if (INSERTABLE_KINDS.has(kind)) pending.push(item)
        stats.kept += 1
        stats.granularity += 1
        continue
      }
    }
    // 块级交叉引用校验：编号对不上就保留 MinerU 那一份（那边有 PDF 上印的编号）。
    if (item?.codeRef === true && options.refTrust !== false && !refsAgree(item.text, list[best.index]?.text)) {
      if (INSERTABLE_KINDS.has(kind)) pending.push(item)
      stats.kept += 1
      stats.unresolved += 1
      continue
    }
    consumed.add(best.index)
    cursor = best.index
    list[best.index] = applyContent(list[best.index], item)
    stats.matched += 1
    if (confidence === 'high') stats.high += 1
    else stats.medium += 1
    applied.push({ kind, confidence, similarity: Number(best.score.toFixed(4)) })
  }

  // 源码独有的公式/表格/代码：按页码与纵坐标插进列表，插完立刻重算，保持顺序稳定。
  for (const item of pending) {
    const at = insertionIndex(list, item)
    // 🔴 打上 inserted：源码独有的块在 Markdown 里**没有对应文字**（那串字是 MinerU 从没写过
    // 的内容），拿它的正文去定位只会误配 —— 实测一个插入表格的 caption 落在 Markdown 靠后
    // 的位置，把单调游标推过 99 个本该配上的块，整节正文的块标记全丢。
    const inserted = { ...item, inserted: true }
    // 位置来自对齐层；对齐层没给就用插入点前一块的位置，至少页码不跳。
    if (!Number.isInteger(inserted.page_idx)) {
      inserted.page_idx = Number.isInteger(list[at - 1]?.page_idx) ? list[at - 1].page_idx : 0
    }
    list.splice(at, 0, inserted)
    stats.inserted += 1
    stats.total += 1
  }

  return { list, stats, applied }
}

/** 导出阈值，供测试与调参引用。 */
