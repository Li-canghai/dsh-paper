import { withTextBudget } from './next-page-budget.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnvironment } from './mineru-sdk.js'
import { normalizeCanvas, resolveCommand, runPageImageHelper } from './page-image.js'
import { PAGE_IMAGE_PAGES_DIR } from './store-paths.js'
import { plainInlineText } from './inline-html.js'

const HELPER = fileURLToPath(new URL('./page-image-helper.py', import.meta.url))

/**
 * Native word positions are cached per immutable PDF identity, independently of OCR revisions.
 *
 * 缓存一律按**满页口径**落：裁边只影响渲染，坐标由 {@link cropPdfGroups} 在读出后换算，
 * 于是开关来回切换不必重跑子进程。
 */
export async function readPdfPage(input, options = {}) {
  if (options.pageCacheMaxBytes !== undefined && Number.isSafeInteger(input.page) && input.page > 0) {
    return withTextBudget(options, input.documentId, input.page, () => readText(input, options))
  }
  return readText(input, options)
}

async function readText(input, { cacheDir, command, runHelper = runPageImageHelper, parentEnv = process.env } = {}) {
  const { documentId, pdfPath, page } = input
  if (!/^[A-Za-z0-9._-]+$/.test(documentId ?? '') || documentId === '.' || documentId === '..') throw new Error('论文 ID 无效')
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('PDF 页码必须是正整数')
  if (!cacheDir || !pdfPath) throw new Error('PDF 原页没有可用路径')
  const launcher = resolveCommand(command)
  const outputDir = join(cacheDir, PAGE_IMAGE_PAGES_DIR, documentId, 'text')
  const path = join(outputDir, page + '.text.json')
  const cached = async () => {
    try {
      const value = JSON.parse(await readFile(path, 'utf8'))
      return validPdfPage(value, page) ? value : null
    } catch { return null }
  }
  const previous = await cached()
  if (previous) return previous
  const result = await runHelper({
    command: launcher, args: ['--from', 'pypdfium2==5.13.0', '--with', 'pillow==12.3.0', 'python', HELPER],
    env: childEnvironment({}, parentEnv), timeoutMs: 120000,
  }, { pdfPath, pages: [page], outputDir, textOnly: true })
  if (page > result.pageCount) {
    const error = new Error('PDF 页码超出范围'); error.status = 404; throw error
  }
  const value = await cached()
  if (!value) throw new Error(result.skipped?.[0]?.reason || 'PDF 文字层读取失败')
  return value
}

/**
 * 把满页口径的段落与词坐标换算到裁边后的画布上。
 *
 * 🔴 **必须在 pdfPageGroups 之后做。** 那一步是靠词的物理位置去匹配段落框的，两边都用
 * 满页口径才比得起来；先把词挪到裁后坐标再匹配，距离判据立刻失真、段落归属整片错位。
 *
 * 坐标只有这一种线性换算：先按画布切掉四边，再把剩下的区域拉回 0–1000 —— 与页面图用的是
 * 同一份画布，所以选字框永远压在字上。
 *
 * 画布缺失或不合法时原样返回：宁可叠加层按满页对齐，也不编一套坐标。
 *
 * @param {{width: number, height: number, page: number, pageCount: number}} page 满页尺寸（PDF 点）。
 * @param {object[]} groups pdfPageGroups 的产物（满页 0–1000 坐标）。
 * @param {unknown} canvas 渲染器回传的裁边画布。
 * @returns {{width: number, height: number, canvas: object|null, groups: object[]}}
 */
export function cropPdfGroups(page, groups, canvas) {
  const box = normalizeCanvas(canvas)
  const visible = box === null ? null : {
    width: 1 - box.left - box.right,
    height: 1 - box.top - box.bottom,
  }
  if (visible === null || !(visible.width > 0) || !(visible.height > 0)) {
    return { width: page.width, height: page.height, canvas: null, groups }
  }
  const mapX = value => clamp1000((value / 1000 - box.left) / visible.width * 1000)
  const mapY = value => clamp1000((value / 1000 - box.top) / visible.height * 1000)
  const mapBox = bbox => [mapX(bbox[0]), mapY(bbox[1]), mapX(bbox[2]), mapY(bbox[3])]
  const rows = groups.map(group => ({
    ...group,
    bbox: Array.isArray(group.bbox) && group.bbox.length === 4 ? mapBox(group.bbox) : group.bbox,
    words: group.words.map(word => ({
      ...word,
      bbox: mapBox(word.bbox),
      // gap 是水平长度，不是坐标点：裁后 0–1000 画布缩窄 visible.width，
      // 因此长度必须除以同一个比例。客户端随后乘裁后页宽，物理像素间距才不变。
      gap: Number.isFinite(word.gap) ? word.gap / visible.width : word.gap,
      ...(Array.isArray(word.chars) ? { chars: word.chars.map(char => ({ ...char, bbox: mapBox(char.bbox) })) } : {}),
      line: Array.isArray(word.line) && word.line.length === 2
        ? [mapY(word.line[0]), mapY(word.line[1])]
        : word.line,
    })),
  }))
  return {
    // 尺寸也换成**可见区域**的：客户端拿它算叠加层缩放，换掉就不用改客户端的任何定位代码。
    width: page.width * visible.width,
    height: page.height * visible.height,
    canvas: box,
    groups: rows,
  }
}

function clamp1000(value) {
  return Math.min(1000, Math.max(0, value))
}

export function validPdfPage(value, page) {
  return value?.schemaVersion === 3 && value.page === page
    && Number.isSafeInteger(value.pageCount) && value.pageCount >= page
    && Number.isFinite(value.width) && value.width > 0 && Number.isFinite(value.height) && value.height > 0
    // v3 adds PDFium character positions. Also require complete text coverage:
    // older v3 caches omitted the native box for PDFium's U+FFFE line-end hyphen.
    // Reject them so readPdfPage rebuilds the cache with the complete glyph sequence.
    && Array.isArray(value.words) && value.words.every(word => typeof word?.text === 'string' && validBox(word.bbox)
      && Array.isArray(word.chars) && word.chars.every(char => typeof char?.text === 'string' && char.text.length > 0 && validBox(char.bbox))
      && word.chars.map(char => char.text).join('') === word.text)
}

function validBox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) && box[2] >= box[0] && box[3] >= box[1]
}

function sameLine(a, b) {
  return Math.min(a[3], b[3]) - Math.max(a[1], b[1]) > Math.min(a[3] - a[1], b[3] - b[1]) * 0.5 && b[0] >= a[0]
}

/** 中位数；空集返回 NaN（调用方据此走回退分支）。不改入参。 */
function median(values) {
  if (values.length === 0) return NaN
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/**
 * 一行文字的**行带**（满页 0–1000 坐标里的上下沿）。
 *
 * 🔴 高度与中心各取一次中位数，两样都不取 min/max：
 *  · 高度用 min/max 时，行内一个超高字形会把整行撑大（见 pdfPageGroups 里的实测说明）；
 *  · 中心用 min/max 时，上标 / 下标会把整行往上或往下拽。
 * 逐**字符**框取中位数而不是逐词：一个词里只要有一个字特别高（`(x)` 的括号），那个词框就
 * 整块变高，逐词中位数还是会被它带偏；逐字符时多数派才是真正的中位数。
 *
 * 字框全都不可用时退回词框的 min/max —— 宁可准确度差一点,也不能没有行带。
 *
 * @param {object[]} words 同一物理行的词（每个词可能带 chars）。
 * @returns {{top: number, bottom: number}} 满页坐标里的行带上、下沿。
 */
function lineBandOf(words) {
  const heights = []
  const centers = []
  for (const word of words) {
    const boxes = Array.isArray(word.chars) && word.chars.length > 0 ? word.chars : [word]
    for (const box of boxes) {
      const height = box.bbox[3] - box.bbox[1]
      if (Number.isFinite(height) && height > 0) heights.push(height)
      centers.push((box.bbox[1] + box.bbox[3]) / 2)
    }
  }
  const height = median(heights)
  const center = median(centers)
  if (!Number.isFinite(height) || !Number.isFinite(center)) {
    return {
      top: Math.min(...words.map(word => word.bbox[1])),
      bottom: Math.max(...words.map(word => word.bbox[3])),
    }
  }
  return { top: center - height / 2, bottom: center + height / 2 }
}

const matchingText = value => plainInlineText(value).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/**
 * 一段**屏上选中的原话**是不是确实出自这一页的原生文字。
 *
 * 🔴 比较必须**忽略空白**，因为两侧的行接缝本来就不同源：
 *  · {@link pdfPageGroups} 拼的 `group.text` 在行与行之间补一个空格（"…problem by introducing…"）；
 *  · 客户端拿的是 DOM 的 `textContent`，而每一行是 `display:block` 的绝对定位 span，
 *    行与行之间**一个分隔符都没有**（"…problem byintroducing…"）。
 *
 * 于是跨行选区在旧的 `text.includes(quote)` 下**必然**失败，报「选区与 PDF 原页文字不符」——
 * 而用户并没有选错：他选的就是屏上那几行。实测 ResNet 第 2 页 14 个段落里 12 个都受影响，
 * 只有不跨行的选区才能存下来。
 *
 * 归一范围只到空白：连字符断词两侧本来就一致（`pdfPageGroups` 已把 `high-` + `way` 拼成
 * `highway`，DOM 里两段拼起来也是 `highway`），软连字符与零宽字符一并去掉即可。
 *
 * @param {string} text 这一块在原生文字层里的全文（{@link pdfPageGroups} 的 `text`）。
 * @param {string} quote 浏览器选中的那一段。
 * @returns {boolean}
 */
export function pdfQuoteInText(text, quote) {
  const left = String(text ?? '')
  const right = String(quote ?? '')
  if (right.trim() === '') return false
  if (left.includes(right)) return true
  const squeeze = value => value.replace(/[\s\u00ad\u200b\u200c\u200d\ufeff]+/gu, '')
  const squeezedLeft = squeeze(left)
  return squeezedLeft !== '' && squeezedLeft.includes(squeeze(right))
}

/**
 * **结构性块**：文字在 caption 里，PDF 文字层的正文词永远不该归给它们。
 *
 * 🔴 判据必须是块类型而不是"有没有 sourceText"：text 块里有 5.8% 是跨页续文的尾部
 * （sourceText 为空但文字层有词），按"有没有字"判会把它们一起改坏。
 * 实测全库：table / image / chart / code 四类 100% 无 sourceText，而 text 只 5.8%。
 */
const STRUCTURAL_KINDS = new Set(['image', 'figure', 'table', 'chart', 'code'])

/**
 * **页边材料**：页眉、页脚、脚注、页码、侧栏批注 —— 它们不在正文流程里。
 *
 * 🔴 排到**整页正文之后**，不参与正文的阅读顺序。理由是这个功能的直接用途：
 * 用户框选一段正文时，浏览器取的是 DOM 里两端点之间的全部节点，所以夹在正文流程
 * 中间的脚注会被一并涂蓝。用户实测报的就是这个（「框选正文时下面的小字说明也被框进来了」）。
 *
 * 判据用块类型，不用几何位置：脚注在物理上位于页面底部，但按「左栏从上到下、
 * 再右栏从上到下」的顺序，它正好落在左栏正文之后、右栏之前 —— 用户从摘要一路往下拖到
 * 右栏就跨过了它。几何位置算不出「它不属于正文」这件事，块类型可以。
 *
 * 🔴 **口径是译文块类型（`splitBlocks` 的产出），不是 MinerU 的原始 type。**
 * 这一层拿到的 `blocks` 已经过归一：`page_footnote` → `note`，而 `aside_text` /
 * `header` / `footer` / `page_number` 在切块阶段就被整类跳过、根本不存在对应块
 * （见 blocks.js 的 `SKIPPED_TYPES`，它们不占页内序号）。所以真正会走到这里的页边
 * 材料只有 `note` 一种。
 *
 * 曾经在这里写的是 MinerU 原名（`page_footnote` 等），结果一个都匹配不上、整段空转：
 * 实测 GrainGrasp 第 1 页脚注仍排在左栏正文之后、右栏之前，拖选正文照样把它涂蓝。
 * 旧用例之所以是绿的，是因为夹具直接喂了原名，绕过了 `splitBlocks` 这一层归一。
 *
 * 原始名一并留着：这一层是导出的纯函数，调用方未必都走切块（测试、离线工具）。
 *
 * 🔴 `ref_text` → `references` **不在此列**：它是参考文献条目，属于正文流程
 * （用户读综述时会框它）。
 */
const MARGIN_KINDS = new Set(['note', 'page_footnote', 'aside_text', 'header', 'footer', 'page_number'])

/**
 * 这一行是不是**竖排文字**（旋转 90° 的 arXiv 侧栏章、书脊、侧边水印）。
 *
 * 🔴 为什么必须单独判：这类文字在 PDF 里是「一整串字符沿 y 推进、每个字符自己只占
 * 一个字宽」，抽出来的词只有一个、bbox 却是一根瘦高的长条（实测 GrainGrasp 第 1 页
 * `arXiv:2405.09310v2`：x=23–59、y=497–707，宽 36 高 210）。它离它下面那段正文的
 * 距离只有 20 出头，**几何上就是"紧挨着"**，于是被兜底分支吸进最近的正文块 ——
 * 那个块因此被拆成上下两段（摘要 p1-p2 → 印章段 + 摘要段），DOM 顺序里凭空多出一个
 * 跨了半页的容器：用户从摘要首字拖下去，印章跟着涂蓝，而中间那段正文则被拆散。
 *
 * 判据落在**字符推进方向**上，不落在外框长宽比：公式里的分式、表格里的竖排表头
 * 同样是瘦高外框，但它们的字符仍沿 x 推进。只看 bbox 比例会误伤。
 *
 * @param {object[]} words 同一物理行的词
 * @returns {boolean} 字符主要沿 y 推进，且这一行明显是竖的
 */
function rotatedWord(word) {
  const chars = Array.isArray(word.chars) ? word.chars : []
  if (chars.length < 2) return false
  let down = 0, across = 0
  for (let i = 1; i < chars.length; i += 1) {
    const previous = chars[i - 1].bbox
    const current = chars[i].bbox
    down += Math.abs((current[1] + current[3]) / 2 - (previous[1] + previous[3]) / 2)
    across += Math.abs((current[0] + current[2]) / 2 - (previous[0] + previous[2]) / 2)
  }
  // 只认推进方向，**不看外框长宽比**：同一串竖排文字里，单个词的外框可能是宽的
  // （实测 `16` 两字符：宽 36、高 25，仍是沿 y 推进）。用长宽比筛会把这类词漏掉，
  // 于是同一道竖排章里几个词分到两边 —— 一部分当页边材料、一部分留在正文，
  // 那一段正文照样被拆成两截。
  return down > across * 3
}

/** 一行是不是竖排：这一行里**全部**可判定的词都沿 y 推进。 */
function rotatedLine(words) {
  let measured = 0
  for (const word of words) {
    if (!Array.isArray(word.chars) || word.chars.length < 2) continue
    measured += 1
    if (!rotatedWord(word)) return false
  }
  return measured > 0
}

/**
 * 一行文字离段落块的最大允许距离（0–1000 归一化坐标）。
 *
 * 实测口径：正常归属的行离自己的块为 0；跨栏续接的段落会把对侧栏的行拉进来，
 * 那批行离块 211–602。取 50 既容得下块框与实际排版之间的常规偏差（实测最大 38），
 * 也挡得住跨栏的那一批。
 */
const MAX_BLOCK_DISTANCE = 50

/**
 * 内容匹配命中时仍允许的最大距离。比 {@link MAX_BLOCK_DISTANCE} 宽，因为图注、
 * 续行这类同栏文字离块框可以很远（实测回归用例里图注离图框 120）。
 *
 * 上限来自实测：图内标注文字离它被误配的块 596，而真正的图注续行 ≤ 120。
 * 取 200 落在两者中间，两头都分得开。
 */
const MAX_MATCHED_DISTANCE = 200

/**
 * 三个**版面尺度**，全部以行高为单位。
 *
 * 🔴 绝对值在这里没有普适性：8pt 的双栏会议模板与 12pt 的单栏讲义，栏间空隙、行距、段距
 * 全都不同；行高是唯一随版面一起缩放的单位，所以阈值只能用它的倍数表达。
 *
 * · {@link COLUMN_GUTTER_UNITS} —— 一道竖向空白至少这么宽才可能是栏间沟；
 * · {@link ROW_GUTTER_UNITS} —— 一道横向空白至少这么高才值得当成上下两段版面；
 * · {@link GUTTER_TOLERANCE} —— 沟里被别的行压住的比例上限。通栏标题、满宽图注会横穿
 *   栏间沟；只按「完全为空」判，带通栏标题的双栏页就再也找不到栏了。
 */
/**
 * 兜底档的栏间沟门槛。
 *
 * 🔴 1.6 这个门槛把**真实存在的窄沟**挡在门外：全库 53 页实测，最窄的一道真实栏间沟
 * 只有 1.03 个行高（IEEE 1981 双栏，左栏右沿 484、右栏左沿 498，沟宽 14.1，行高 14.13）。
 * 那种页面上一道沟都切不出来，阅读顺序退化成一维 y 序，DOM 里左右两栏逐行交替 ——
 * 用户从左栏往下拖，右栏几十行跟着涂蓝。
 *
 * 兜底档只在严格档一道栏都切不出来时启用，且**不进递归**（见 orderRegion）。
 */
const COLUMN_GUTTER_UNITS = 1.6
const RELAXED_GUTTER_UNITS = 0.9
const ROW_GUTTER_UNITS = 0.55
const GUTTER_TOLERANCE = 0.12

/** 拼正文用的两个字面量。写成常量只为让下面那一行不受模板串转义影响。 */
const SPACE = ' '
const EMPTY = ''

/** y 序比较器：递归切不动时的兜底，也是同一段内从左到右的次序。 */
const readingTop = (a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]

/**
 * 把一组物理行按**视觉阅读顺序**排好 —— 递归 XY 切分。
 *
 * 🔴 为什么要重排：浏览器画原生选区只认 DOM 顺序，不看物理位置。两个视觉上相邻、DOM 上
 * 却隔着一整个右栏的块，用户从左栏一路往下拖就会把中间那些行一起涂蓝。
 *
 * 判据只有一条：**先找栏，找不到栏再分段，都没有就按 y 排**。
 *  · 栏：投影覆盖为空的那条竖向空白（允许 {@link GUTTER_TOLERANCE} 的例外，见上）；
 *  · 段：横向空白，判据同理；
 *  · 两级都切不动时，这个局部版面就真的是单栏单段，y 序即阅读序。
 *
 * 🔴 不用「通栏行宽度 ≥ 页宽 55%」那个口径：它要求先知道页宽，而页宽会被页边竖排水印、
 * arXiv 章这类边角元素撑大 —— 于是真正的通栏标题反而算不上通栏。实测 GrainGrasp 第 1 页：
 * 左侧 arXiv 章把页宽撑到 889，标题只有 728（不到 55%），整页因此退化成左右交替。
 * 投影覆盖只问「这一条竖线上有没有字」，与页宽无关，也就没有这个失效模式。
 *
 * 递归必然终止：每层把行切成 ≥2 个非空组，组内行数严格减少。
 *
 * @param {Array<{groupId: string, box: number[]}>} lines 物理行
 * @returns {Array<object>} 同一批行，按阅读顺序
 */
function lineReadingOrder(lines) {
  if (lines.length <= 1) return lines
  const heights = lines.map(line => line.box[3] - line.box[1]).filter(height => height > 0).sort((a, b) => a - b)
  const unit = heights.length > 0 ? heights[heights.length >> 1] : 0
  return unit > 0 ? orderRegion(lines, unit, true) : [...lines].sort(readingTop)
}

/** 一个局部版面的递归切分：能切栏就切栏，否则切段，否则按 y。 */
function orderRegion(lines, unit, allowRelaxed = false) {
  if (lines.length <= 1) return lines
  // 🔴 **严格优先，放宽兜底，且放宽只给顶层。**
  //
  // 放宽档把居中元素（标题折行、作者行、ISSN 页脚）排除出遮挡，于是窄沟也能成立；
  // 但它同样会在**已经切好的一栏内部**凭空切出假栏 —— 全库实测，无条件放宽时
  // 5 页改善、7 页变差，其中把 L:1 R:1 的干净页面切成 L:2 R:3。
  // 所以：先按原门槛严格切；切不出来才退到放宽档，且**栏内不再放宽**。
  const strict = splitAxis(lines, unit, 0, COLUMN_GUTTER_UNITS, false)
  if (strict !== null) return columnOrder(lines, strict, unit, false)
  const relaxed = allowRelaxed ? splitAxis(lines, unit, 0, RELAXED_GUTTER_UNITS, true) : null
  if (relaxed !== null) return columnOrder(lines, relaxed, unit, true)
  const rows = splitAxis(lines, unit, 1, ROW_GUTTER_UNITS, false)
  if (rows !== null) return sliceByCuts(lines, 1, rows.map(gap => (gap.from + gap.to) / 2)).flatMap(row => orderRegion(row, unit))
  return [...lines].sort(readingTop)
}

/** 按切割中线把行分到各区（按中心点），丢弃空区，保持顺序。 */
function sliceByCuts(lines, axis, cuts) {
  const groups = cuts.map(() => [])
  groups.push([])
  for (const line of lines) {
    const center = (line.box[axis] + line.box[axis + 2]) / 2
    let index = 0
    while (index < cuts.length && center >= cuts[index]) index += 1
    groups[index].push(line)
  }
  return groups.filter(group => group.length > 0)
}

/**
 * 切出栏之后的排序：**跨栏的行自成一条分隔带**，先把页面分成上下几截，每截内再按栏读。
 *
 * 🔴 这是 XY 切分里最容易被漏掉的一步。只按「中心落在哪一栏」分配是不够的：通栏标题
 * （实测 GrainGrasp 第 1 页 x=136–864、栏间沟在 495）中心落在右栏，于是标题被排到了脚注
 * 之后 —— 用户从摘要拖到 INTRODUCTION 时，选区就把整个右栏一并扫了进去。
 *
 * 分隔带的位置由**行自己的 y** 决定：一条跨栏行把它上方的行与下方的行隔开。于是通栏标题
 * 回到顶部、右栏图注留在右栏该在的高度，左右两栏各自成段，DOM 顺序与视觉顺序一致。
 *
 * 带内的行一律**整行**落在某一侧（跨栏的已经全被抽走），所以这里按左沿分栏不会出错。
 *
 * @param {object[]} lines 同一局部版面的行
 * @param {number[]} cuts 栏间沟的中线（升序）
 * @param {number} unit 行高
 * @returns {object[]} 按阅读顺序
 */
function columnOrder(lines, gaps, unit, relaxed = false) {
  // 🔴 **跨栏**的意思是"横穿整道沟"，不是"碰到沟"。只按切割中线判会把**探进沟里**但没
  // 穿过去的那一行也算成跨栏 —— 实测夹具里左栏段落右沿到 420、沟是 300–514，它只是
  // 探进沟里 120，却被当成跨栏行抽走，于是整页顺序错位。判据必须是两端都在沟外。
  const spanning = new Set(lines.filter(line => gaps.some(gap => line.box[0] < gap.from && line.box[2] > gap.to)))
  const separators = [...spanning].sort(readingTop)
  const bands = separators.map(() => [])
  bands.push([])
  for (const line of lines) {
    if (spanning.has(line)) continue
    const center = (line.box[1] + line.box[3]) / 2
    let index = 0
    while (index < separators.length && (separators[index].box[1] + separators[index].box[3]) / 2 < center) index += 1
    bands[index].push(line)
  }
  const cuts = gaps.map(gap => (gap.from + gap.to) / 2)
  const ordered = []
  for (let i = 0; i < bands.length; i += 1) {
    for (const column of sliceByCuts(bands[i], 0, cuts)) ordered.push(...orderRegion(column, unit))
    if (i < separators.length) ordered.push(separators[i])
  }
  return ordered
}

/**
 * 沿 axis 找出可切的空档并合并，返回切割中线（升序）；切不开时返回 null。
 *
 * 两侧都得有整行才算切开 —— 横跨过去的那一行本来就不属于任何一侧，不能凭它判定沟成立。
 * 单栏页上由此得到的"沟"两侧必有一侧没有整行（正文横跨整页），于是被这条判据挡掉，
 * 不会把单栏页切成两半。
 */
function splitAxis(lines, unit, axis, units, relaxed = false) {
  const gaps = freeIntervals(lines, axis, unit, relaxed)
    .filter(([from, to]) => to - from >= unit * units)
    .filter(([from, to]) => {
      // 严格档沿用原判据（两侧各至少一行）：**改造前的行为要逐字节保留**，
      // 否则放宽一档的收益会被严格档的收紧抵消掉（全库实测：收紧后 2 页改善、5 页变差）。
      // 兜底档才要求两侧都有足够的行 —— 那一档的门槛低得多，一个落单的词就能切出假栏。
      const need = relaxed ? Math.max(3, Math.ceil(lines.length * 0.15)) : 1
      const left = lines.filter(line => line.box[axis + 2] <= from)
      const right = lines.filter(line => line.box[axis] >= to)
      if (left.length < need || right.length < need) return false
      // 🔴 兜底档还要求两侧各有**真正的正文行**，不能只是孤字。
      // 实测（4aeb3d6f 第 1 页）：x=484–492 处挂着一个孤字 "1"（宽 8、高 11），
      // 它一侧的行数达标，可那一侧其实只有一个字符 —— 于是切出一道假沟，
      // 把一个完整的右栏劈成两段，DOM 段数 0 → 1。
      //
      // 判据用**行的宽度**而不是高度合计：宽度直接说明"这一侧排着正文"，
      // 高度合计会被一列落单词堆出来，也容易被孤零零的一行撑够。
      // 门槛取中位行宽的 40%：真正的栏里至少有一行排到这个宽度，孤字永远到不了。
      if (!relaxed) return true
      const widthsOf = side => side.map(line => line.box[axis + 2] - line.box[axis]).filter(width => width > 0).sort((a, b) => a - b)
      const allWidths = widthsOf(lines)
      const typicalWidth = allWidths.length > 0 ? allWidths[allWidths.length >> 1] : 0
      if (!(typicalWidth > 0)) return false
      const hasBody = side => side.some(line => line.box[axis + 2] - line.box[axis] >= typicalWidth * 0.4)
      return hasBody(left) && hasBody(right)
    })
    // 🔴 每层只切**一道**最宽的沟。递归会在每一栏内部继续找下一道，所以多栏页面照样
    // 切得出来；但同一层切好几刀时，一道被落单的字劈开的沟会被当成两道，中间凭空多出
    // 一栏（只装那一个字），两侧正文反而落到更远的栏里。
    .map(([from, to]) => ({ from, to, width: to - from }))
    .sort((a, b) => b.width - a.width)
    .slice(0, 1)
  return gaps.length > 0 ? gaps : null
}
/**
 * 局部版面里**被字压得足够少**的区间：axis=0 得到栏间沟，axis=1 得到段间带。
 *
 * 覆盖按**另一根轴**的长度加权：一条行在 x 上占的那一格，挡住的是它自己那么高的一条竖线。
 * 于是"这条竖线上一共有多少高度被字压着"才是判据，行宽不参与运算 —— 通栏标题压过栏间沟
 * 时也只贡献它自己那一行的高度，不会像"找最宽空隙"那样把整条沟一票否决。
 *
 * 🔴 两端必须显式入表（`bump(from, 0)` / `bump(to, 0)`）。投影只在**词框边界**上取值，
 * 而一道沟的右沿往往没有词从那里开始（右侧栏的文字从更右边才起头），那个位置就永远
 * 不会成为扫描点，沟的右半截也就丢掉了 —— 实测 GrainGrasp 第 3 页的栏间沟因此只剩左半。
 *
 * 相邻的空档间隔不到半个行高时合并：它们视觉上是同一道沟，被某个落单的字切开而已。
 * 不合并就会在同一道沟里切出两刀，中间凭空多出一栏，那一栏里的行又会变成跨栏行。
 *
 * @param {object[]} lines 同一局部的行
 * @param {0|1} axis 0 = 找竖向空白（栏），1 = 找横向空白（段）
 * @param {number} unit 行高
 * @returns {Array<[number, number]>} 按位置升序的空白区间
 */
function freeIntervals(lines, axis, unit, relaxed = false) {
  const across = axis === 0 ? 1 : 0
  const from = Math.min(...lines.map(line => line.box[axis]))
  const to = Math.max(...lines.map(line => line.box[axis + 2]))
  const total = Math.max(...lines.map(line => line.box[across + 2])) - Math.min(...lines.map(line => line.box[across]))
  if (!(to > from) || !(total > 0)) return []
  // 🔴 **判据是「有没有字」，但阈值不能取字面的 0。**
  //
  // 曾经用「被压住的长度 ≤ 页面高度的 12%」当**语义**容差，两处都出错：一列只有 6 行、
  // 却纵向铺开小半页的边缘元素（arXiv 印章）比值很低，于是那一列被判成空白，印章被并进
  // 正文；反过来行数很少的页面上，几行正文的高度占比就能超过 12%，栏间沟又判不出来。
  // 语义容差确实只会引入这两种相反的失效 —— 那部分结论仍然成立。
  //
  // 但阈值也不能是**字面的 0**：depth 是浮点累加量，一道真正空着的沟算出来可能不是 0。
  // 实测（Grounding Agent Memory p2，双栏 A4）：沟宽 25.7，depth 停在 2.84e-14 ——
  // 正的，于是 `depth > 0` 把整条沟跳过，freeIntervals 返回空，splitAxis 判本页无栏，
  // 阅读顺序退化成一维 y 序，DOM 里左右两栏逐行交替。用户从左栏往下拖，浏览器按 DOM
  // 线性区间铺选区，右栏几十行跟着涂蓝。
  //
  // 残差从哪来：同一行的 weight 加进去又减出来，两次累加的**顺序不同**（进入按 x 排序、
  // 离开按另一处顺序），IEEE 754 加法不满足结合律，误差就留下了。
  //
  // 所以容差必须是**量纲化的**：取 total（本区另一根轴上字的总跨度）的 1e-9。它远大于
  // 任何浮点残差（上例 total≈836，容差 8.4e-7，是残差的 3000 万倍），又远小于任何一个
  // 真实字形的高度（最小也是 1 单位量级）—— 真有一行压在这条竖线上，depth 至少是它的
  // 高度，不可能被这个容差吃掉。两个方向都留了足够的安全边界。
  //
  // 落单的字横穿沟不吃紧：它只盖住沟的一小截，剩下的仍然够宽；真被劈成两半时，下面
  // 按半个行高合并的那一步会把它们并回去。
  const epsilon = total * 1e-9
  const deltas = new Map()
  const bump = (key, value) => deltas.set(key, (deltas.get(key) ?? 0) + value)
  bump(from, 0)
  bump(to, 0)
  // 🔴 **通栏行不算挡路**：标题、满宽图注、跨栏表格横穿栏间沟都是正常排版。把它们也
  // 算进覆盖，带一个通栏标题的双栏页就再也找不到栏了。
  //
  // 判据取「宽度 ≥ 本区中位行宽的 1.5 倍」，不按整页宽度算。按整页宽度算会在**子区**里
  // 失效：切出左栏之后再找左栏内部的沟时，正文行本身就占了该区八成宽，于是被当成通栏行
  // 豁免掉，左侧竖排章（arXiv 印章）反而切不出来 —— 实测 GrainGrasp 第 1 页的竖排章
  // 因此与摘要交替排布，摘要被拆成 5 段。中位数随区域缩放，没有这个失效模式。
  //
  // 🔴 **中位数只统计正文行，不统计结构性块（图片 / 图表 / 表格 / 代码）里的字。**
  // 这是同一个"判据的输入被它要判的对象污染"的失效，只是绕了一层：
  //
  // 实测（Grounding Agent Memory 第 4 页）：页面顶部一张横跨两栏的大图，图内小字 79 行，
  // 行宽中位数 77.6；正文段落 54 行，行宽中位数 366.5。**全部行**的中位数被图内碎字拉到
  // 154.5，通栏门槛于是变成 231.8 —— 正文行（366.5）个个超标，全被当成通栏豁免掉，
  // 图内碎字反倒成了唯一的遮挡源。栏间沟因此找不到，整页 DOM 又退回左右交替。
  //
  // 图里的字不是**正文流**，它不构成版面网格，拿它估计正文的行宽尺度必然失真。按块类型
  // 剔除之后，这一页的 typical 回到 366.5、门槛 549.8，正文行不再被误判。
  //
  // 整页都是结构性块时（纯图页）没有正文可估，退回全部行 —— 那时的"正文尺度"就是它自己。
  const widthsOf = filter => lines.filter(filter).map(line => line.box[axis + 2] - line.box[axis]).filter(width => width > 0).sort((a, b) => a - b)
  const textWidths = widthsOf(line => line.structural !== true)
  const widths = textWidths.length > 0 ? textWidths : widthsOf(() => true)
  const typical = widths.length > 0 ? widths[widths.length >> 1] : 0
  const spanning = line => typical > 0 && line.box[axis + 2] - line.box[axis] >= typical * 1.5
  // 🔴 **居中元素不算挡路**（兜底档才有）。
  //
  // 实测（Robert G. Keys 1981 第 1 页）：标题折行 "Processing"、作者 "ROBERT G. KEYS"、
  // 页脚 ISSN 号三行横跨栏间沟，合起来在沟上盖了 58.8 高 —— 正好等于沟上全部覆盖量。
  // 它们既不属于左栏也不属于右栏，可又都**不够宽**，逃不过通栏豁免（中位行宽 410、
  // 门槛 615，它们只有 174 / 129 / 317），于是整道沟被判死。
  //
  // 判据：宽度不到通栏、且中点贴近版面中线。两条都要，缺一条就会把**贴着中线起排的
  // 正文行**也算进来 —— 那会真的把沟让开，属于放行过多。
  const midway = (from + to) / 2
  const centred = line => {
    const width = line.box[axis + 2] - line.box[axis]
    // 🔴 **下界不能省**：一个落在页面中线上的孤字（实测宽度 8，中位行宽 191）也会满足
    // "贴近中线 + 不够通栏"两条，被豁免掉之后反而在它身上切出一道假沟，把一个本来
    // 干净的页面切成两栏。真正的居中元素（标题、作者行）至少占正文宽度的一大截。
    // 上界：够宽就已经是通栏行了，不需要这条豁免。
    if (!(typical > 0) || !(width >= typical * 0.3) || !(width < typical * 1.5)) return false
    return Math.abs((line.box[axis] + line.box[axis + 2]) / 2 - midway) <= typical * 0.35
  }
  for (const line of lines) {
    const start = line.box[axis]
    const end = line.box[axis + 2]
    const weight = line.box[across + 2] - line.box[across]
    if (!(end > start) || !(weight > 0) || spanning(line)) continue
    bump(start, weight)
    bump(end, -weight)
  }
  // 🔴 兜底档另算一条**只累加正文行**的投影：居中元素排除在外。
  // 严格档直接用上面那条原有投影，行为与改造前逐字节一致 —— 放宽只在真的切不出栏时发生。
  const relaxedDeltas = new Map()
  if (relaxed) {
    const relaxedBump = (key, value) => relaxedDeltas.set(key, (relaxedDeltas.get(key) ?? 0) + value)
    relaxedBump(from, 0)
    relaxedBump(to, 0)
    for (const line of lines) {
      const start = line.box[axis]
      const end = line.box[axis + 2]
      const weight = line.box[across + 2] - line.box[across]
      if (!(end > start) || !(weight > 0) || spanning(line) || centred(line)) continue
      relaxedBump(start, weight)
      relaxedBump(end, -weight)
    }
  }
  const positions = relaxed
    ? [...new Set([...deltas.keys(), ...relaxedDeltas.keys()])].sort((a, b) => a - b)
    : [...deltas.keys()].sort((a, b) => a - b)
  const raw = []
  let depth = 0
  let relaxedDepth = 0
  for (let i = 0; i < positions.length - 1; i += 1) {
    depth += deltas.get(positions[i]) ?? 0
    if (relaxed) relaxedDepth += relaxedDeltas.get(positions[i]) ?? 0
    // 容差而不是 0：depth 是浮点累加量，见上面 epsilon 的说明。
    // 兜底档看**排除居中元素之后**的覆盖：那才是真正的正文遮挡。
    if ((relaxed ? relaxedDepth : depth) > epsilon) continue
    const start = positions[i]
    const end = positions[i + 1]
    if (end > start) raw.push([start, end])
  }
  const merged = []
  for (const gap of raw) {
    const last = merged.at(-1)
    if (last !== undefined && gap[0] - last[1] < unit * 0.5) last[1] = gap[1]
    else merged.push([gap[0], gap[1]])
  }
  return merged
}

/**
 * 一个块在某一页上的**完整正文**（所有 part 合起来）。
 *
 * 块可能被拆成多段 DOM（见 splitRuns），但划线校验、高亮定位、对齐都按**整块**做 ——
 * 只取第一段会漏掉被图或公式隔开的另一半。
 *
 * @param {object[]} groups pdfPageGroups 的产物
 * @param {string} blockId 块 id
 * @returns {string} 整块正文；这一页没有这个块时返回空串
 */
export function pdfBlockText(groups, blockId) {
  const parts = (Array.isArray(groups) ? groups : []).filter(group => group?.id === blockId)
  if (parts.length === 0) return ''
  return parts[0].fullText ?? parts.map(part => part.text).join(' ')
}

export function pdfPageGroups(page, blocks) {
  const rows = (Array.isArray(blocks) ? blocks : []).filter(block => block.page === page.page && validBox(block.bbox))
  const texts = new Map(rows.map(row => [row.id, matchingText(row.sourceText ?? '')]))
  // 块类型：结构性块不参与正文词归属（见 STRUCTURAL_KINDS）。
  const styles = new Map(rows.map(row => [row.id, String(row.type ?? '')]))
  // 🔴 切行时**竖排词单独成行**：竖排文字沿 y 推进，同一串字的每个词在 bbox 上纵向
  // 紧挨着、横向完全重合，而横向排版的行是按 x 排的 —— 用 `sameLine` 判会让竖排章被
  // 反复切断或与旁边的正文行合并。先按推进方向决定「能不能接在同一条行上」，
  // 竖排词只接竖排词，横排词只接横排词。
  const lines = []
  for (const word of page.words) {
    const previous = lines.at(-1)?.words.at(-1)
    const gap = previous ? (word.bbox[0] - previous.bbox[2]) * page.width : 0
    const height = (word.bbox[3] - word.bbox[1]) * page.height
    const sameOrientation = previous !== undefined && rotatedWord(previous) === rotatedWord(word)
    if (!previous || !sameOrientation || !sameLine(previous.bbox, word.bbox) || gap > height * 3) lines.push({ words: [] })
    lines.at(-1).words.push(word)
  }
  // 🔴 竖排文字（侧栏 arXiv 章、水印、书脊）**不参与归属**：它离下面那段正文几何上紧挨着，
  // 兜底分支必然把它吸进最近的正文档，那块因此被拆成"印章段 + 正文段"两截，DOM 里凭空
  // 多出一个跨半页的容器 —— 用户从那段正文首字拖下去就把印章一起涂蓝。
  // 直接丢掉而不是另立一段：这类文字是版面装饰，不该成为标注锚点，而块 id 由上游给定，
  // 这里凭空造一个会和重解析对齐规则冲突。
  //
  // 🔴 整页多数行都竖着时**不这么判**：那是扫描件整页旋转（页面本身横过来了），
  // 全部丢弃会让这一页一个字都选不中。此时按普通版面处理，交给 XY 切分去排。
  for (const line of lines) line.rotated = rotatedLine(line.words)
  if (lines.filter(line => line.rotated).length * 2 > lines.length) {
    for (const line of lines) line.rotated = false
  }
  const grouped = new Map()
  for (const line of lines) {
    if (line.rotated) continue
    const text = matchingText(line.words.map(word => word.text).join(' '))
    const matches = text.length >= 12 ? rows.filter(row => texts.get(row.id).includes(text)) : []
    const x = (line.words[0].bbox[0] + line.words.at(-1).bbox[2]) / 2
    const y = line.words.reduce((sum, word) => sum + (word.bbox[1] + word.bbox[3]) / 2, 0) / line.words.length
    // 🔴 **结构性块（图片 / 图表 / 表格 / 代码）只在它压着正文时才退让**，其余情形照旧。
    //
    // 背景：图片 / 图表的 bbox 常常压在正文段落上。兜底分支按 score 挑最近的块时，第二项
    // 是包含框面积，面积更小的那一方胜出 —— 于是图片块把正文行抢走。后果远不止少一行字：
    // 同一段文字被拆进**两个 DOM 容器**，渲染顺序随块顺序断开，浏览器按 DOM 顺序铺开原生
    // 选区，用户从段首拖到中间就整段涂蓝（实测 ResNet 第 2 页首段：image 块 blk-24 面积
    // 39163 < 正文块 blk-23 的 77815，抢走 3 行含行内公式的文字，复制出来的顺序因此呈现
    // "公式那几行跑到末尾"）。
    //
    // 🔴 那一行**为什么匹配不上正文块**：blk-23 的 sourceText 是 LaTeX
    // （`$\mathcal{H}(\mathbf{x})$`），经 matchingText 后是 `mathcalhmathbfx`，而 PDF 文字层
    // 抽出来的是排版后的 `H(x)` —— 两者永远对不上，所以这批行必然走兜底分支。
    // 也就是说，靠"内容匹配"挡不住它，判据必须落在几何上。
    const scoreOf = row => {
      const [left, top, right, bottom] = row.bbox
      const dx = Math.max(left - x, 0, x - right), dy = Math.max(top - y, 0, y - bottom)
      return { distance: Math.hypot(dx, dy), score: Math.hypot(dx, dy) * 1000000 + (right - left) * (bottom - top) }
    }
    /**
     * 这一行抢不抢得走：结构性块（图片/图表）只有在**不与任何文字块重叠**时才配拿词。
     *
     * 🔴 判据必须是「几何重叠」而不是「有没有 sourceText」也不是「无条件惩罚」——
     * 两者都被实测否掉了：
     *  · 按 sourceText 判：text 块有 5.8% 是跨页续文尾部（sourceText 空但有词），会误伤；
     *  · 无条件惩罚：表格自己格子里的字（ResNet p7 blk-119 的 "output map size 32×32…"
     *    夹在 blk-116 与 blk-120 之间、不与任何文字块重叠）会被整批赶走。
     * 而图片块 blk-24 与正文块 blk-23 重叠 69% —— 它罩住的词本来就是正文的。
     */
    const overlapsText = row => rows.some(other => other !== row
      && !STRUCTURAL_KINDS.has(styles.get(other.id))
      && row.bbox[0] < other.bbox[2] && other.bbox[0] < row.bbox[2]
      && row.bbox[1] < other.bbox[3] && other.bbox[1] < row.bbox[3])
    /**
     * 在候选里挑最近的块。
     *
     * 🔴 几何闸门**所有轮次都生效**，内容匹配也不例外。原因是一次实测：
     * 「跨栏续接的段落」MinerU 给的 bbox 只有它起头那一栏的一小截，sourceText 却是整段。
     * 右栏中部的行能在它的 sourceText 里找到，于是内容匹配命中、几何被完全忽略 ——
     * 实测 ResNet 风格的双栏页上，一个 bbox 在左栏底部的块收走了右栏中部 12 行
     * （最远距离 436）。这些行进了同一个 DOM 容器，浏览器按 DOM 顺序铺原生选区，
     * 用户从左栏往下拖就把右栏整片涂蓝（本机第 4 页实测：选区横跨 32 个 DOM 节点，
     * 其中 28 行是右栏）。
     *
     * 闸门只在**最后一轮**放开：三轮都够不着时按纯距离取最近块，
     * 宁可把一行安置到远处，也不能让它掉出分组（掉词会让这一行永远选不中）。
     */
    /**
     * 内容匹配命中时，这一行还算不算这个块的。两条都要满足：
     *
     * ① **同一栏**（横向重叠 ≥ 较窄者宽度的 25%）。只按距离判断会漏掉跨栏续接的段落：
     *    bbox 在左栏、sourceText 却是整段，右栏中部那些行内容全对得上而横向完全不沾边
     *    （实测第 4 页：x 507–881 对 x 112–489，中间隔着栏间空隙）—— 收进来就让 DOM
     *    跨栏，选区整片涂蓝。图注续行与图框几乎完全重叠，跨栏的两侧重叠为负，这个判据
     *    两头都分得开。
     * ② **不算隔得太远**（{@link MAX_MATCHED_DISTANCE}）。同栏也会出问题：实测第 4 页
     *    图内两行 `Coreference Resolution via / Structural Alignment` 在图框里（y≈266），
     *    而 blk-38 的 sourceText 正是以这句开头，于是被内容匹配抓走（距离 596）——
     *    这个块因此纵跨 y=266~921，按首行位置排序就跑到页面中段去了。
     */
    const lineLeft = line.words[0].bbox[0]
    const lineRight = line.words.at(-1).bbox[2]
    const sameColumn = row => {
      const overlap = Math.min(lineRight, row.bbox[2]) - Math.max(lineLeft, row.bbox[0])
      const narrower = Math.min(lineRight - lineLeft, row.bbox[2] - row.bbox[0])
      return narrower > 0 && overlap >= narrower * 0.25
    }
    /**
     * 在候选里挑最近的块。
     *
     * 闸门分两档：
     *  · `matched` —— 这一行的内容在候选块里找得到，或用整页块兜底时，只要求**同栏**；
     *  · 其余情况（纯几何归属）仍用 {@link MAX_BLOCK_DISTANCE}。
     */
    const pick = (candidates, { column = false } = {}) => {
      let chosenRow = null, bestScore = Infinity
      for (const row of candidates) {
        const { distance, score } = scoreOf(row)
        if (column ? (!sameColumn(row) || distance > MAX_MATCHED_DISTANCE) : distance > MAX_BLOCK_DISTANCE) continue
        if (score < bestScore) { bestScore = score; chosenRow = row }
      }
      return chosenRow
    }
    const pool = matches.length ? matches : rows
    // 第一轮：内容匹配里有没有文字块 —— 有就直接在那些里挑（公式行的 matches 为空，走第二轮）。
    // 这一轮用**同栏**闸门而不是距离：图注类文字离图框可以很远，但它与图框横向重合。
    const textMatched = matches.filter(row => !STRUCTURAL_KINDS.has(styles.get(row.id)))
    let chosen = textMatched.length > 0 ? pick(textMatched, { column: true }) : null
    // 第二轮：在**不与文字块重叠**的候选里挑。文字块永远在内，结构性块看它是否压着正文。
    // 内容匹配过但不同栏（跨栏续接的段落）会在这一轮落到几何上真正罩着它的块。
    if (chosen === null) chosen = pick(pool.filter(row => !STRUCTURAL_KINDS.has(styles.get(row.id)) || !overlapsText(row)), { column: matches.length > 0 })
    // 第三轮：整页候选里挑，闸门口径同上一轮。
    //
    // 🔴 够不着时**宁可丢掉这一行**，不放开闸门。远处的词是页眉、水印、页码一类的版面噪声：
    // 把它们硬塞进某个正文块，会让那个块的 DOM 里混进一批视觉上在别处的节点，选区照样跨栏
    // （这也是回归用例「远处水印不归入正文」钉住的行为）。
    if (chosen === null) chosen = pick(rows, { column: matches.length > 0 })
    if (!chosen) continue
    if (!grouped.has(chosen.id)) grouped.set(chosen.id, { id: chosen.id, words: [] })
    for (const word of line.words) {
      const text = word.text.normalize('NFKC').replace(/\u00ad/g, '')
      if (text) grouped.get(chosen.id).words.push({
        text, bbox: word.bbox,
        // Preserve native boxes through paragraph grouping. The browser only
        // uses them when the full normalized string matches one-to-one.
        ...(Array.isArray(word.chars) ? { chars: word.chars.map(char => ({
          text: char.text.normalize('NFKC').replace(/\u00ad/g, ''), bbox: char.bbox,
        })) } : {}),
      })
    }
  }
  const shaped = [...grouped.values()].filter(group => group.words.length > 0).map(group => {
    // 先把词按物理行归堆，再给**每一行**算一个统一的行带。
    //
    // 🔴 行带的高度**不能**取这一行所有词框的 min/max：行内只要有一个比正文高得多的字形
    // （公式的括号、上标、根号），整行就被撑成它的高度。实测 ResNet 第 2 页 "…mapping as
    // H(x), we let…"：正文词框 8.9pt 高，`H(x)` 的括号 21.9pt，min/max 得到 17.3px 行带，
    // 而这一页的真实行距只有 15px —— 客户端拿行带高当 font-size 与行高，浏览器再把选区块
    // 画成约 1.45×font-size 的文字矩形（25.1px），于是上下各压掉相邻行一截：用户看到的就是
    // 「蓝色块互相重叠」。纯文字行没被撑大,所以症状是**部分重叠、部分正常**。
    // 中位数对单个超高字形免疫：8.9pt 的正文词占多数，行带就还是 8.9pt。
    const lines = []
    for (const word of group.words) {
      const previous = lines.at(-1)
      if (!previous || !sameLine(previous.last, word.bbox)) lines.push({ last: word.bbox, words: [] })
      lines.at(-1).last = word.bbox
      lines.at(-1).words.push(word)
    }
    for (const line of lines) {
      const band = lineBandOf(line.words)
      for (const word of line.words) word.line = band
    }
    // 每个词后面那个词是不是**同一行**的续词、以及是不是断词连写（gen- / erated）。
    // 两条都要留到拼正文那一步用，所以先算一遍存下来。
    const joins = []
    const words = group.words.map((word, i) => {
      const next = group.words[i + 1]
      const joined = next && /[A-Za-z]-$/.test(word.text) && /^[a-z]/.test(next.text)
        && next.bbox[1] > word.bbox[1] + (word.bbox[3] - word.bbox[1]) * 0.4
      joins.push(joined === true)
      // 🔴 空白只在**同一行**的后继词之前才算数(PITFALLS 98)。按「后面还有词」补，行尾那个词也会
      // 带一个空格，而它的 gap 是 0（空格跨了换行）—— 客户端把词盒宽度取成字框宽，字距却按
      // 「含空格的字串」等分，负字距被算大、整词的字被压窄；行末空格又被浏览器悬挂/裁掉，
      // 选区右沿于是止于倒数一个字形，末字右边那一格永远盖不住。
      const sameLine = next !== undefined && next.line === word.line
      const nativeChars = Array.isArray(word.chars) ? word.chars : null
      const trimmedHyphen = joined && nativeChars?.at(-1)?.text === '-'
      const chars = trimmedHyphen ? nativeChars.slice(0, -1) : nativeChars
      // When the normalized paragraph joins a line-end hyphen to the next
      // line, remove it from text, glyphs, and the visible word edge together.
      // A page-final hyphen is not joined and keeps its own native glyph box.
      const bbox = trimmedHyphen && chars.length
        ? [word.bbox[0], word.bbox[1], Math.max(...chars.map(char => char.bbox[2])), word.bbox[3]]
        : word.bbox
      return { text: (joined ? word.text.slice(0, -1) : word.text) + (sameLine && !joined ? ' ' : ''), bbox,
        ...(chars ? { chars } : {}),
        // 断词连写：与该词前一个词之间不补任何分隔符。跨 DOM 段重拼正文时要用它
        // （splitRuns 只按行接缝补空格，缺了这条会把 gen- 与 erated 拆成两个词）。
        continuation: joined === true,
        line: [word.line.top, word.line.bottom], gap: sameLine ? Math.max(0, next.bbox[0] - word.bbox[2]) : 0 }
    })
    const bbox = words.reduce((box, word) => [Math.min(box[0], word.bbox[0]), Math.min(box[1], word.line[0]), Math.max(box[2], word.bbox[2]), Math.max(box[3], word.line[1])], [Infinity, Infinity, -Infinity, -Infinity])
    // 逐行拼正文：行内直接连（词自己带着尾空格），行与行之间补一个空格 ——
    // 行尾词不再带空格之后，段落正文仍然词之间有分隔；断词连写（gen- / erated）两段直接接，
    // 连字符已在上面被去掉。
    const text = words.reduce((acc, word, i) => {
      if (i === 0) return word.text
      if (joins[i - 1]) return acc + word.text
      const prev = words[i - 1]
      const sameLine = prev.line[0] === word.line[0] && prev.line[1] === word.line[1]
      return acc + (sameLine || acc.endsWith(' ') ? '' : ' ') + word.text
    }, '')
    return { ...group, bbox, words, text }
  })
  // 🔴 **DOM 顺序必须是视觉阅读顺序**，不能照抄 MinerU 的数组顺序。
  //
  // 浏览器画原生选区只认 DOM 顺序，不看物理位置：两个视觉上相邻、DOM 上隔着一整个
  // 右栏的块，用户从左栏一路往下拖就会把中间那些行一起涂蓝。实测第 4 页的跨栏续接
  // 段落正是这种形状（bbox 在左栏底部，数组位置却在左栏其余段落之前）。
  //
  // 块的位置取它**第一行的阅读顺序位置**。为什么不逐行重排：块是标注的锚点单位
  // （blockId 决定划线落到哪一段），一个块的各行必须留在同一个容器里；而归属修好之后
  // 每个块的行基本已经连续，取首个位置就够准。
  //
  // 用**实际词框**算，不是 MinerU 给的原框：归属修正后两者已经不同，DOM 里真正的落点
  // 由词框决定。
  // 页边材料（页眉 / 页脚 / 脚注 / 页码 / 侧栏批注）单独排到整页正文之后，不参与正文的
  // 阅读顺序。理由见 MARGIN_KINDS：夹在正文中间的脚注会被框选一并涂蓝。
  const isMargin = id => MARGIN_KINDS.has(styles.get(id))
  // 逐行铺开：同一块的同一条物理行归一行，并记下这一行**是不是页边材料**。
  // 判据只有块类型一条 —— 竖排文字在上面的归属阶段就已经被丢掉了，走不到这里。
  const physical = []
  for (const group of shaped) {
    const marginBlock = isMargin(group.id)
    // 🔴 结构性块（图片 / 图表 / 表格 / 代码）里的字不是正文流：它们不构成版面网格，
    // 拿它们估计"正文行宽的中位数"会把通栏判据整体带偏（见 freeIntervals 里的实测）。
    const structuralBlock = STRUCTURAL_KINDS.has(styles.get(group.id))
    for (const word of group.words) {
      const top = word.line?.[0]
      const last = physical.at(-1)
      if (last !== undefined && last.groupId === group.id && last.top === top) {
        last.words.push(word)
        last.box[0] = Math.min(last.box[0], word.bbox[0])
        last.box[2] = Math.max(last.box[2], word.bbox[2])
      } else {
        physical.push({ groupId: group.id, top, margin: marginBlock, structural: structuralBlock,
          box: [word.bbox[0], word.line[0], word.bbox[2], word.line[1]], words: [word] })
      }
    }
  }
  // 正文按阅读顺序铺开；页边材料自己按 y 排（同一块内从上到下），整段接在正文之后。
  return splitRuns(shaped, [
    ...lineReadingOrder(physical.filter(line => !line.margin)),
    ...lineReadingOrder(physical.filter(line => line.margin)),
  ])
}


/**
 * 把「块」按阅读顺序重新打包成若干**连续的 DOM 段**。
 *
 * 🔴 这是整个问题的根：浏览器画原生选区只认 DOM 顺序。只要一个块的行在阅读顺序里不是
 * 连续的，它的容器就必须同时罩住中间那些别的块 —— 用户拖选时被夹在中间的内容跟着涂蓝。
 * 光把块排序修好只能保证**块与块之间**不串栏；块内部被拆散（跨栏续接的图注、被公式或
 * 图表隔断的段落）照样会串。
 *
 * 做法：按阅读顺序铺开所有物理行，同一块的行**连续出现**就归一段，断开就另起一段。
 * 于是 DOM 里任何一段连续节点都对应阅读顺序里连续的一段，也就是视觉上连续的一片。
 * 这是排版无关的：单栏、双栏、三栏、横排表格、图文混排一视同仁，因为它只做一件事 ——
 * 让 DOM 顺序就是阅读顺序。
 *
 * 段共用同一个 id（就是 blockId，标注的锚点单位不变），用 part 区分先后。
 * 一个块没被拆散时只产出一段，part 恒为 0，字节形状与拆分前一致。
 *
 * @param {object[]} shaped 每块一组的词
 * @param {object[]} ordered 所有物理行，按视觉阅读顺序
 * @returns {object[]} 按 DOM 顺序排列的段落
 */
function splitRuns(shaped, ordered) {
  const runs = []
  for (const line of ordered) {
    const last = runs.at(-1)
    if (last !== undefined && last.id === line.groupId) last.words.push(...line.words)
    else runs.push({ id: line.groupId, words: [...line.words] })
  }
  const sources = new Map(shaped.map(group => [group.id, group]))
  const seen = new Map()
  return runs.filter(run => run.words.length > 0).map(run => {
    const part = seen.get(run.id) ?? 0
    seen.set(run.id, part + 1)
    const source = sources.get(run.id) ?? {}
    const words = run.words
    const bbox = words.reduce((box, word) => [
      Math.min(box[0], word.bbox[0]), Math.min(box[1], word.line[0]),
      Math.max(box[2], word.bbox[2]), Math.max(box[3], word.line[1]),
    ], [Infinity, Infinity, -Infinity, -Infinity])
    const text = words.reduce((acc, word, i) => {
      if (i === 0) return word.text
      const previous = words[i - 1]
      // 断词连写（gen- / erated）：前一个词带 continuation，两段直接接，不补空格。
      if (previous.continuation === true) return acc + word.text
      const sameLine = previous.line[0] === word.line[0] && previous.line[1] === word.line[1]
      return acc + (sameLine || acc.endsWith(SPACE) ? EMPTY : SPACE) + word.text
    }, String())
    // fullText 是**整块**正文（所有 part 合起来）：划线校验、高亮定位、对齐都对整块做，
    // 不能只看某个 part 的那一截。shaped 里那份 text 本来就是按整块拼好的，直接沿用。
    return { ...source, id: run.id, part, words, bbox, text, fullText: source.text ?? text }
  })
}


