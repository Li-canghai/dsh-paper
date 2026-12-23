/**
 * 对齐层：把源码块放回 PDF 的页码与坐标上。
 *
 * 为什么需要这一层：内容以源码为准，但**位置只有 PDF 有**（页码、bbox、页图、阅读游标
 * 全都依赖它）。源码里没有页码概念，所以必须靠文本把两边对上。
 *
 * 做法分三步，每一步都为一条实测失败设计的：
 *   1. 词级锚点：把块文本切成词元，在 PDF 文本行序列上找覆盖率最高的连续行窗口。
 *      不用「精确子串」—— 实测精确匹配在同一种排版下从 71.4% 掉到 21.2%（PDF 文本层会
 *      在公式周围插空格、把连字符断词写成两个词）。
 *   2. 单调约束：锚点位置只增不减。正文里同一句话出现多次是常态（摘要与正文、正文与附录），
 *      不约束就会把后出现的块配到前一个位置上，产生逆序。
 *   3. 区间插值：没锚到的块（公式、表格这类没有可比文本的）落在前后锚点之间按比例分配，
 *      保证每块都有页码。实测这一步把页码覆盖率从 69% 补到 100%。
 *
 * 纯函数：PDF 文本层由调用方解析好传进来（{@link parseBboxLayout}），这一层不碰磁盘。
 */
import { tokenize } from './text-similarity.js'

const BACKSLASH = '\\'

/**
 * 覆盖率门槛：块的**权重**有多大比例必须出现在窗口里。
 *
 * 权重而不是词数 —— 这是这套对齐最关键的一处口径。按词数算，the / of / and 这些词让任意
 * 英文段落都能刷到 50% 以上，于是「配到哪儿」由运气决定；实测一篇真实论文里，一个 31 词元
 * 的段落拿到了 score 0.968 的「最佳匹配」，而那个窗口有 31 行、词元数是段落本身的 7 倍，
 * 配的是完全无关的另一节。按 IDF 加权后，通用词的贡献趋近于零，只有内容词说了算。
 */
const MIN_COVERAGE = 0.5
/** 窗口行数下限：短标题（"Introduction"）也要能和它所在那一行比。 */
const MIN_WINDOW = 4
/**
 * 窗口行数上限。
 *
 * 固定 14 行是另一个系统性失配源：一个 300 词元的段落在 12 词/行的排版里要 25 行以上才
 * 装得下，窗口不够时覆盖率天然上不去，长段落成片失配。90 行是按最粗的切块粒度定的 ——
 * 实测一篇 218 块 / 4334 行的论文，单块平均 20 行正文，600 词元的块要 70 行以上。
 */
const MAX_WINDOW = 90
/** 每个块最多往后扫多少行找锚点。正常文档里块是顺序的，120 行足够跨过一个图或一张表。 */
// 实测：140 行窗口在一篇 1868 行的论文上会把直连率打到 14.6% —— 正文块被一大段
// 表格数字与图注隔开时，窗口够不到下一段正文，而 cursor 只在命中时前进，于是永久失配。
const MAX_SCAN = 400
/** 命中到这个分数就不再往后扫（已经足够确定，继续扫只会更慢且更容易配到重复段落）。 */
const EARLY_EXIT = 0.88
/**
 * 窗口词元数允许比块文本多出的比例。
 *
 * 超出就是「把相邻段落一起框进来了」：这种窗口靠通用词就能拿到高覆盖，但位置没有意义。
 * 实测那类假匹配的比值在 7 倍以上，而正确窗口通常在 0.8–1.6 之间。
 */
const MAX_WINDOW_RATIO = 2.5
/** 超出比例的绝对余量：短块（3–5 词元的标题）旁边多出几个行首编号是常态。 */
const WINDOW_SLACK = 8
/**
 * 推进游标所需的最小词元数。
 *
 * 一两个词元的块（"Mem0"、"Dataset"、"Introduction"）没有定位能力：同一个词在页眉、
 * 图注、正文里反复出现，任何一处都能拿到 score 1。允许它们**定锚**，但不允许它们
 * **推动游标** —— 一次误配把游标推到文末，后面几十个正文块会一起落在扫描区间之外。
 */
const CURSOR_MIN_TOKENS = 4
/** 推进游标所需的最小分数：位置不确定的命中不该把后面的块锁进错误区间。 */
const CURSOR_MIN_SCORE = 0.75
/**
 * 单次推进允许跨过的「块篇幅」倍数。
 *
 * 一个块正常只比前一个块往后几行到几十行。一次跳过相当于十几个块的篇幅，要么中间
 * 隔着大图大表，要么就是配错了 —— 实测一篇 532 块的论文里，第 190 块被配到第 2531 行
 * （文末），游标从此锁死，其后 283 个块全部失配；而这些块在 PDF 里的覆盖率是 1.0，
 * 根本不存在「文本对不上」的问题。
 */
const MAX_JUMP_BLOCKS = 12
/** 跨越幅度超过 jumpLimit 时，必须达到这个分数才允许推进游标。 */
const CURSOR_STRICT_SCORE = 0.97
/** 第二遍（区间重搜）与第四遍（反扫）用的宽松门槛。 */
const SEARCH_LOOSE = 0.7
/** 反扫时允许收窄搜索上界的锚点分数：低分锚点不该决定「后面还有多远」。 */
const REVERSE_TRUST_SCORE = 0.9
/**
 * 「块里有、PDF 里根本没出现过」的词元权重。
 *
 * 公式源码（\$m_{t-1}\$）、命令名、编号都属于这一类：它们既不能证实也不能否证位置，
 * 按未验证词处理、只给很小的权重，免得含公式的段落被自己的公式拖低分数。
 */
const UNSEEN_WEIGHT = 0.1

/** 解析 XML 属性（只认双引号：pdftotext 输出恒为双引号）。
 * 不用 new RegExp 拼名字：字符串里的反斜杠转义层数容易写错，而这里只需要「前面是空白」。
 */
function attrOf(tag, name) {
  const pattern = name + '="'
  let index = tag.indexOf(pattern)
  while (index !== -1) {
    const before = index === 0 ? ' ' : tag[index - 1]
    if (/[ \t\n\r]/.test(before)) break
    index = tag.indexOf(pattern, index + 1)
  }
  if (index === -1) return null
  const start = index + pattern.length
  const end = tag.indexOf('"', start)
  return end === -1 ? null : tag.slice(start, end)
}

/**
 * 解析 {pdftotext -bbox-layout} 的输出，返回逐行文本。
 *
 * 为什么要行而不是词：锚点按「连续若干行」合成一个窗口，行是天然的最小单元；按词会把
 * 同一行拆成多个节点，窗口边界就不再对应排版上的行。
 *
 * 每行带 page（**1 起**）、text、bbox（[x0, y0, x1, y1]）与 height（用于标题识别）。
 * 解析是防御式的：缺属性、空行、嵌套结构异常都只是跳过，不抛错 —— 文本层拿不全时
 * 应该降级对齐，而不是让整篇解析失败。
 */
export function parseBboxLayout(xml) {
  const source = typeof xml === 'string' ? xml : ''
  const lines = []
  let page = 0
  const pagePattern = /<page\b[^>]*>/g
  let pageMatch
  // 先切页，再在每页里切行：<line> 不跨页，但页属性要跟着走。
  while ((pageMatch = pagePattern.exec(source)) !== null) {
    page += 1
    const pageStart = pageMatch.index + pageMatch[0].length
    const pageEnd = source.indexOf('</page>', pageStart)
    const body = source.slice(pageStart, pageEnd === -1 ? source.length : pageEnd)
    const linePattern = /<line\b[^>]*>([\s\S]*?)<\/line>/g
    let lineMatch
    while ((lineMatch = linePattern.exec(body)) !== null) {
      const tag = lineMatch[0].slice(0, lineMatch[0].indexOf('>') + 1)
      const x0 = Number(attrOf(tag, 'xMin'))
      const y0 = Number(attrOf(tag, 'yMin'))
      const x1 = Number(attrOf(tag, 'xMax'))
      const y1 = Number(attrOf(tag, 'yMax'))
      const words = [...lineMatch[1].matchAll(/<word[^>]*>([\s\S]*?)<\/word>/g)].map(word => decodeXml(word[1]))
      const text = words.join(' ').replace(/\s+/g, ' ').trim()
      if (text === '') continue
      lines.push({
        page,
        text,
        bbox: [Number.isFinite(x0) ? x0 : 0, Number.isFinite(y0) ? y0 : 0, Number.isFinite(x1) ? x1 : 0, Number.isFinite(y1) ? y1 : 0],
        height: Number.isFinite(y1) && Number.isFinite(y0) ? y1 - y0 : 0,
      })
    }
  }
  return lines
}

/** XML 实体还原（pdftotext 只用基本的五个）。 */
function decodeXml(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 块的比较文本：正文取 text，图表类取 caption。取不到给空串。 */
function compareTextOf(item) {
  // 公式的 tex 里全是 a、b、x 这种单字母，拿去正文里匹配必然误中（实测把公式配到任意一行）。
  // 公式的位置由相邻块插值决定。
  if (item?.type === 'equation') return ''
  if (typeof item?.text === 'string' && item.text !== '') return item.text
  if (typeof item?.caption === 'string' && item.caption !== '') return item.caption
  return ''
}

/** 两行是否在同页且垂直邻近（用来判断联合 bbox 是否跨页）。 */
function unionBbox(rows) {
  if (rows.length === 0) return undefined
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  for (const row of rows) {
    const [left, top, right, bottom] = row.bbox
    if (left < x0) x0 = left
    if (top < y0) y0 = top
    if (right > x1) x1 = right
    if (bottom > y1) y1 = bottom
  }
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) return undefined
  return [x0, y0, x1, y1]
}

/**
 * 在 PDF 行序列上给每个源码块找位置。
 *
 * @param {Array<object>} items 源码块（blocksOfDocument 的产出）
 * @param {Array<{page: number, text: string, bbox: number[], height: number}>} lines PDF 文本行
 * @param {{minCoverage?: number, maxWindow?: number, maxScan?: number}} [options]
 * @returns {{items: Array<object>, stats: {total: number, direct: number, interpolated: number,
 *            directRatio: number, coverage: number}}}
 */
export function alignBlocks(items, lines, options = {}) {
  const list = Array.isArray(items) ? items : []
  const rows = Array.isArray(lines) ? lines : []
  const minCoverage = Number.isFinite(options.minCoverage) ? options.minCoverage : MIN_COVERAGE
  const maxWindow = Number.isFinite(options.maxWindow) ? options.maxWindow : MAX_WINDOW
  const maxScan = Number.isFinite(options.maxScan) ? options.maxScan : MAX_SCAN
  const diagnostics = options.diagnose === true ? [] : null
  if (list.length === 0) return { items: [], stats: { total: 0, direct: 0, interpolated: 0, directRatio: 0, coverage: 0 } }
  if (rows.length === 0) {
    // 没有文本层：所有块都放第 1 页、无坐标。页码仍是有效信息（MinerU 的 page 从 1 起）。
    return {
      items: list.map(item => ({ ...item, page_idx: 0, bbox: undefined })),
      stats: { total: list.length, direct: 0, interpolated: list.length, directRatio: 0, coverage: 0 },
    }
  }

  const prepared = rows.map((row, index) => {
    const tokens = new Set(tokenize(row.text))
    const text = row.text.trim()
    // 行尾连字符重连：学术 PDF 是双栏窄行，断词遍布正文，不重连的话
    // applications 与 applica-/tions 永远对不上。
    if (text.endsWith('-') && index + 1 < rows.length) {
      const head = rows[index + 1].text.trim().split(/\s+/)[0] ?? ''
      if (head !== '') for (const token of tokenize(text.slice(0, -1) + head)) tokens.add(token)
    }
    return { ...row, tokens }
  })
  /**
   * 词元的文档频率与权重。
   *
   * 用 IDF 而不是词数：一篇论文里 the / of / and 占正文词元的三成以上，按词数算覆盖率
   * 等价于「这段话里有多少个常见词」，任何两段英文都能互相匹配。IDF 让稀有词主导分数，
   * 「配到哪儿」才由内容决定。
   */
  const total = prepared.length
  const frequency = new Map()
  for (const row of prepared) {
    for (const token of row.tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1)
  }
  const weightOf = token => {
    const count = frequency.get(token)
    if (count === undefined) return UNSEEN_WEIGHT
    return Math.log((total + 1) / (count + 1)) + 0.15
  }
  const needles = list.map(item => {
    const weights = new Map()
    let sum = 0
    for (const token of tokenize(compareTextOf(item))) {
      if (weights.has(token)) continue
      const weight = weightOf(token)
      weights.set(token, weight)
      sum += weight
    }
    return { weights, sum, size: weights.size }
  })

  /** 每行平均多少词元：窗口行数按它从块大小换算出来。 */
  const perLine = prepared.length === 0
    ? 10
    : prepared.reduce((sum, row) => sum + row.tokens.size, 0) / prepared.length

  /** 在 [from, to) 区间里给第 index 块找最佳窗口。 */
  const search = (index, from, to) => {
    const needle = needles[index]
    if (needle.size === 0) return null
    // 窗口按块大小自适应：短块 4 行，300 词元的段落要 30 行上下才装得下。
    const wanted = Math.ceil(needle.size / Math.max(4, perLine)) + 3
    const span = Math.max(MIN_WINDOW, Math.min(maxWindow, wanted))
    // 词元数超过这个数的窗口一律不算候选（见 MAX_WINDOW_RATIO）。
    const ceiling = needle.size * MAX_WINDOW_RATIO + WINDOW_SLACK
    let best = null
    const limit = Math.min(prepared.length, to)
    const counts = new Map()
    for (let start = Math.max(0, from); start < limit; start += 1) {
      counts.clear()
      let weightSum = 0
      let unionSize = 0
      for (let width = 1; width <= span && start + width <= prepared.length; width += 1) {
        for (const token of prepared[start + width - 1].tokens) {
          const seen = counts.get(token)
          if (seen !== undefined) { counts.set(token, seen + 1); continue }
          counts.set(token, 1)
          unionSize += 1
          const weight = needle.weights.get(token)
          if (weight !== undefined) weightSum += weight
        }
        // 窗口已经比块本身宽太多：继续加行只会更宽，换下一个起点。
        if (unionSize > ceiling) break
        const score = weightSum / needle.sum
        if (score < minCoverage) continue
        const ratio = unionSize / needle.size
        const better = best === null || score > best.score + 1e-9
          || (Math.abs(score - best.score) <= 1e-9 && ratio < best.ratio)
        if (better) best = { start, end: start + width - 1, value: score, score, ratio }
        if (score >= EARLY_EXIT && ratio <= 1.25) break
      }
      if (best !== null && best.score >= EARLY_EXIT && best.ratio <= 1.25) break
    }
    return best
  }

  const anchors = new Array(list.length).fill(null)
  /** 块与行的比例：判断一次推进是不是跳过了不合常理的篇幅。 */
  const perBlockLines = prepared.length / Math.max(1, list.length)
  const jumpLimit = Math.max(40, perBlockLines * MAX_JUMP_BLOCKS)
  let cursor = 0
  for (let index = 0; index < list.length; index += 1) {
    const best = search(index, cursor, cursor + maxScan)
    anchors[index] = best
    if (best === null) {
      // 失配时游标缓慢前进：原地不动会让后面全部连锁失配（实测一篇 1868 行的论文里
      // 一次卡死就把直连率从 47% 打到 9%）。
      cursor = Math.min(cursor + 2, Math.max(0, prepared.length - 1))
      continue
    }
    // 只有可信命中才推进游标（理由见 CURSOR_MIN_TOKENS）：实测一篇 142 块的论文里，
    // 一个 1 词元的 "Mem0" 小节标题把游标从第 109 行推到第 469 行，其后 30 多个
    // 正文块连锁失配，直连率只剩 13.7%。
    if (best.score >= CURSOR_MIN_SCORE && needles[index].size >= CURSOR_MIN_TOKENS) {
      const jump = best.start - cursor
      // 跨越幅度不合常理时只有「几乎确定」才放行；不放行也不影响这一块自己的锚点，
      // 只是不让它把后面的块一起拖走。
      if (jump <= jumpLimit || best.score >= CURSOR_STRICT_SCORE) {
        cursor = Math.max(cursor, best.start)
      }
    }
  }

  /**
   * 第二遍：在「前后已命中块之间的空档」里重新搜。
   *
   * 单调游标一旦被一段表格数字或图注隔开，后面的块就永远落在 maxScan 之外。这一遍用两侧
   * 锚点把搜索区间夹住：既不受 maxScan 限制，也不会跨到别的小节去。分数不够就保持 null，
   * 交给插值 —— 宁可按比例分，也不要配错位置。
   */
  const known = []
  for (let index = 0; index < list.length; index += 1) if (anchors[index] !== null) known.push(index)
  /**
   * 重扫用的边界只取**高置信**锚点。
   *
   * 这是实测出来的关键差别：混用低分锚点会把文档切成很多碎区间，一个「凑巧 0.8 分」
   * 的误配就夹出一段只有几十行的区间，真正的块永远进不去。只认高置信锚点时，区间变大、
   * 碎块消失 —— 实测一篇 345 块的论文里，失配块中有 164 块在全文里能拿到 0.9 以上，
   * 它们全都是被这些碎区间挡住的。
   */
  /** 重扫边界：高置信锚点优先，太少时退回全部锚点。 */
  const trustedBounds = () => {
    const edges = []
    for (let index = 0; index < list.length; index += 1) {
      if (anchors[index] === null) continue
      if (anchors[index].score >= REVERSE_TRUST_SCORE && needles[index].size >= CURSOR_MIN_TOKENS) edges.push(index)
    }
    return edges.length >= 2 ? edges : known.slice()
  }

  /**
   * 第二遍：在「高置信锚点之间」的空档里重新搜。返回这一轮补上的块数。
   *
   * 单调游标一旦被一段表格数字或图注隔开，后面的块就永远落在 maxScan 之外。这一遍用两侧
   * 锚点把搜索区间夹住：既不受 maxScan 限制，也不会跨到别的小节去。
   *
   * 包成函数并按轮调用：一轮补上的锚点会重新切分区间，把上一轮被碎区间挡住的块放进来。
   */
  const rescanGaps = () => {
    const bounds = trustedBounds()
    let added = 0
    for (let slot = 0; slot < bounds.length - 1; slot += 1) {
      const left = bounds[slot]
      const right = bounds[slot + 1]
      if (right - left <= 1) continue // 相邻两个命中之间没有空档
      const from = anchors[left].start
      const to = anchors[right].end + 1
      for (let index = left + 1; index < right; index += 1) {
        if (anchors[index] !== null) continue
        const best = search(index, from, to)
        // 判据比第一遍松一点：区间已经被两侧锚点夹住，错配的空间很小；实测真实论文里
        // 大量正确块的分数在 0.7–0.85（公式、引用编号会拉低分数），用 0.88 卡会全丢掉。
        if (best !== null && best.score >= SEARCH_LOOSE) { anchors[index] = best; added += 1 }
      }
    }
    return added
  }
  for (let round = 0; round < 3; round += 1) if (rescanGaps() === 0) break

  // 头部与尾部：第一遍最多只覆盖到「最后一个能扫到的命中」，尾部那一大段全落在窗口外。
  // 这两段各自从已知锚点往外单向扫描，命中一个就把下界推进一格。
  const headBounds = trustedBounds()
  if (headBounds.length > 0) {
    const head = headBounds[0]
    for (let index = 0; index < head; index += 1) {
      const best = search(index, 0, anchors[head].start + 1)
      if (best !== null && best.score >= SEARCH_LOOSE) anchors[index] = best
    }
    let from = anchors[headBounds[headBounds.length - 1]].end
    for (let index = headBounds[headBounds.length - 1] + 1; index < list.length; index += 1) {
      const best = search(index, from, prepared.length)
      if (best !== null && best.score >= SEARCH_LOOSE) {
        anchors[index] = best
        from = best.end
      }
    }
  }

  /**
   * 第四遍：反向补扫。
   *
   * 前两遍都是「从前往后」，这带来一个结构性弱点：只要某个块被配到了靠后的位置，它后面
   * 的块就再没有机会回头 —— 而那些块在 PDF 里是**存在且可匹配**的（实测覆盖率 1.0）。
   * 这一遍从文末往前扫，一个块定位成功就把上界往前挪一格，把被游标甩掉的尾部块锚回来。
   *
   * 只补前几遍没锚上的块，门槛也更严（0.75）：反扫是在「顺序未知」的区域里工作，
   * 宁可留给插值，也不要为了填满直连率而配错位置。
   */
  let upper = prepared.length - 1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (anchors[index] !== null) {
      // 只有高置信锚点才能收窄上界：零星的低分锚点会把上界拖到文档开头，
      // 于是「覆盖率 1.0」的块也搜不到（实测一篇附录里 score 1.0 的小节标题因此 MISS）。
      if (anchors[index].score >= REVERSE_TRUST_SCORE && anchors[index].start - 1 < upper) {
        upper = anchors[index].start - 1
      }
      continue
    }
    if (upper < 0) break
    const best = search(index, 0, upper + 1)
    if (best !== null && best.score >= SEARCH_LOOSE && best.end <= upper) {
      anchors[index] = best
      upper = best.start - 1
    }
  }
  // 反扫补上的锚点同样会切出新区间：再补几轮，把新区间里的块放进来。
  for (let round = 0; round < 2; round += 1) if (rescanGaps() === 0) break
  // 反扫新增了锚点，插值用的边界列表要按最新的重算。
  known.length = 0
  for (let index = 0; index < list.length; index += 1) if (anchors[index] !== null) known.push(index)

  /** 把行区间换算成块的位置字段。 */
  const place = (start, end) => {
    const from = Math.max(0, Math.min(start, prepared.length - 1))
    const to = Math.max(from, Math.min(end, prepared.length - 1))
    const window = prepared.slice(from, to + 1)
    const pageIdx = prepared[from].page - 1
    return { page_idx: pageIdx >= 0 ? pageIdx : 0, bbox: unionBbox(window) }
  }

  const marks = new Array(list.length).fill(null)
  for (let index = 0; index < list.length; index += 1) {
    if (anchors[index] !== null) marks[index] = place(anchors[index].start, anchors[index].end)
  }

  /**
   * 插值：没锚到的块落在前后已定位块之间，按「块序号比例」分配行号。
   *
   * 按比例而不是按词数：这一段的准确位置本来就未知，按块数均分至少保证**顺序正确**，
   * 而顺序错会让阅读器把「第 3 节的公式」显示在第 2 节里。
   */
  if (known.length === 0) {
    for (let index = 0; index < list.length; index += 1) {
      const from = Math.floor((index / list.length) * prepared.length)
      const to = Math.max(from, Math.floor(((index + 1) / list.length) * prepared.length) - 1)
      marks[index] = place(from, to)
    }
  } else {
    const first = known[0]
    for (let index = 0; index < first; index += 1) marks[index] = marks[first]
    for (let slot = 0; slot < known.length - 1; slot += 1) {
      const leftIndex = known[slot]
      const rightIndex = known[slot + 1]
      const gap = rightIndex - leftIndex - 1
      if (gap <= 0) continue
      const startLine = (anchors[leftIndex]?.end ?? 0) + 1
      const endLine = (anchors[rightIndex]?.start ?? prepared.length) - 1
      for (let step = 0; step < gap; step += 1) {
        const position = startLine + Math.floor((step / gap) * (endLine - startLine + 1))
        marks[leftIndex + 1 + step] = place(Math.max(0, position), Math.max(0, position))
      }
    }
    const last = known[known.length - 1]
    for (let index = last + 1; index < list.length; index += 1) marks[index] = marks[last]
  }

  const output = list.map((item, index) => {
    const mark = marks[index] ?? { page_idx: 0, bbox: undefined }
    return { ...item, page_idx: mark.page_idx, bbox: mark.bbox }
  })
  if (diagnostics !== null) {
    for (let index = 0; index < list.length; index += 1) {
      diagnostics.push({
        index, kind: list[index].type, needle: needles[index].size,
        start: anchors[index] === null ? -1 : anchors[index].start,
        score: anchors[index] === null ? 0 : Number(anchors[index].score.toFixed(3)),
        ratio: anchors[index] === null ? 0 : Number(anchors[index].ratio.toFixed(2)),
      })
    }
  }
  const direct = anchors.filter(anchor => anchor !== null).length
  // 🔴 分母只算「有可比文本的块」：公式与表格没有可比文本（needle 为空），
  // 它们本来就只能靠插值定位，算进分母会让直连率永远上不去（实测一篇真实论文里
  // 43 个公式/表格块把 53.4% 压到 47.6%，于是整篇被误判降级）。
  const alignable = needles.filter(needle => needle.size > 0).length
  return {
    items: output,
    stats: {
      total: list.length,
      direct,
      interpolated: list.length - direct,
      alignable,
      directRatio: alignable === 0 ? 0 : direct / alignable,
      coverage: 1,
      ...(diagnostics === null ? {} : { diagnostics }),
    },
  }
}
