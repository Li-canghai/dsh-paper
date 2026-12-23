/**
 * 来源识别层：从 PDF 首页文本里认出这篇论文**自己**的 arXiv 编号。
 *
 * 为什么需要这一层：库里的条目只有「这篇论文叫什么」，没有「它来自哪个 arXiv 编号」——
 * 实测存量 74 篇的 archiveId / url / sourceUrl / doi 全为空。没有编号就拿不到源码包，
 * 于是「按作者源码解析」这条链路对存量论文永远不会触发。arXiv 排版的 PDF 首页自带
 * 那行水印（\code{arXiv:2407.12784v1 [cs.CL] 14 Jul 2024}\），它是本文最可靠的自我标识。
 *
 * 三条判定原则：
 *   1. **只认第一页**。水印是首页版式的一部分；第二页起开始出现「引用别人的 arXiv 编号」，
 *      在那里匹配等于把参考文献当自述。实测 74 篇里 60 篇的编号全部落在首页。
 *   2. **歧义即放弃**。首页出现两个以上不同编号时返回 null，不猜。宁可这一篇退回 MinerU，
 *      也不拿别人的源码包替换这篇的正文。
 *   3. **拿不到就是拿不到**。返回 null 而不是抛错：出版版（ICLR / EMNLP 等）的 PDF 没有
 *      这行水印，那是版式差异而不是故障。
 *
 * 编号格式沿用 tex-fetch 的两种：新式 \code{2407.12784}\，旧式 \code{hep-th/9901001}\。
 */

/** 新式编号：后四位是 YYMM，允许点号与版本号周围有空白（pdftotext 会在换行处断开）。 */
const MODERN = /arxiv\s*:\s*(\d{4})\s*\.\s*(\d{4,5})\s*(?:v\s*(\d+))?/gi
/** 旧式编号：\code{hep-th/9901001}\ 这类 2007 年以前的写法，分类名后可带 \code{.PH}\ 后缀。 */
const LEGACY = /arxiv\s*:\s*([a-z][a-z-]*(?:\.[A-Z]{2})?)\s*\/\s*(\d{7})\s*(?:v\s*(\d+))?/gi

/**
 * 现代编号的月份必须是 01-12。
 *
 * 挡掉的是「数字看起来像编号」这一类误配：\code{2019.05}\ 这种年份.月份的组合在正文里
 * 很常见，而 YYMM 里 \code{19}\ 月不存在。
 */
function plausibleModern(yymm) {
  const month = Number.parseInt(yymm.slice(2), 10)
  return Number.isInteger(month) && month >= 1 && month <= 12
}

/**
 * 从文本行里认出 arXiv 编号。
 *
 * @param {Array<{page?: number, text?: string}>} lines 逐行文本（\code{pdf-text.js}\ 的产出一致）
 * @returns {{id: string, version: string, idWithVersion: string, raw: string} | null}
 */
export function arxivIdFromLines(lines) {
  if (!Array.isArray(lines)) return null
  const first = lines.filter((line) => (line?.page ?? 1) === 1)
  if (first.length === 0) return null
  // 页内整体拼接：水印行可能被 pdftotext 切成多行，逐行匹配会漏。
  const text = first.map((line) => String(line?.text ?? '')).join(' ')
  const found = []
  for (const re of [MODERN, LEGACY]) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(text)) !== null) {
      const isModern = re === MODERN
      const id = isModern ? match[1] + '.' + match[2] : match[1] + '/' + match[2]
      if (isModern && !plausibleModern(match[1])) continue
      const version = match[3] === undefined ? '' : 'v' + match[3]
      found.push({ id, version, idWithVersion: id + version, raw: match[0] })
    }
  }
  if (found.length === 0) return null
  const distinct = new Set(found.map((item) => item.idWithVersion))
  if (distinct.size > 1) return null
  return found[0]
}

/**
 * 带版本的完整编号，给 \code{fetchEprint}\ 直接用。
 *
 * @param {Array<{page?: number, text?: string}>} lines
 * @returns {string} 识别不出来时是空串（不是 null）——调用方据此「这一篇没有源码可走」
 */
export function arxivIdOf(lines) {
  return arxivIdFromLines(lines)?.idWithVersion ?? ''
}
