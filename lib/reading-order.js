/**
 * 阅读顺序：块数组顺序 ≠ 阅读顺序时的**可证修正**。
 *
 * MinerU 的 `content.json` 里，图表 / 代码 / 公式块在数组中的位置并不总等于阅读顺序。
 * 实测 73 篇 2201 个资产块，有 198 个在数组里排在「几何上更靠上」的正文块之前；
 * 典型形态是 `6110086c` 第 17 页：表格 `p17-t1`（bbox.y=530）排在 y=90 的正文段落之前，
 * 而它真正的位置在 `Social values`（y=510）之后 —— 于是按数组下标切出来的 `C.1` 多吞了
 * 一张属于 `C.2` 的表，而 `C.2` 的 `Social values` 读出来是空节。
 *
 * 🔴 **不重排块数组**。块 id 由「页码 + 页内同类型序号」派生，重排会改变 id；`markBlocks`
 * 又用单调游标在 Markdown 里顺序查找，块序一变就有 17 篇丢块标记（实测丢 20 个），
 * 笔记与划线立刻变成孤儿。所以这里只产出**阅读顺序的下标序列**，块数组与 id 一律不动。
 *
 * 🔴 **只在可证页上生效**。几何能证明阅读顺序的前提是单栏、且正文块的 y 单调不减：
 * 实测 1796 页里 979 页满足（正文块 y 违例 0），其余 817 页是双栏或混排 —— 那里没有可证的
 * 几何，一律退回数组顺序。猜一次就可能把正文划错节，比不修更糟。
 *
 * 纯函数：只依赖块列表。
 */

import { headingLevels, visibleHeadingIndexes } from './blocks.js'

/** 正文类块：它们的数组顺序在可证页上就等于阅读顺序，用来判定「这页能不能用几何」。 */
const TEXT_TYPES = new Set(['heading', 'para', 'note', 'references'])

/** y 坐标容差（PDF 点）。同一视觉行内的块 y 差通常小于 3。 */
const Y_TOLERANCE = 3

/** 双栏判据里「间隙占页宽的比例」下限。实测单栏页的块左边界最大间隙不到页宽的 2%。 */
const COLUMN_GAP_RATIO = 0.05

/** y 坐标分桶：同一桶内的块视为同一视觉行，保持原数组顺序。 */
function bucketOf(y) {
  return Math.floor(y / Y_TOLERANCE)
}

function bboxOf(block) {
  const bbox = block?.bbox
  return Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite) ? bbox : undefined
}

/**
 * 页内是否存在真正的双栏：一对块横向不相交（间隙超过页宽 5%），纵向重叠超过较矮者一半高度。
 *
 * 只判「同一视觉行上并排」这一种形态：左右两栏的段落各自纵跨大半页，横向互不相交，
 * 而 y 区间大面积重叠。单栏页里窄公式居中、表格跨栏都不满足这条 —— 它们的 y 与邻块
 * 不重叠或横向包含邻块。
 */
function twoColumn(boxes) {
  if (boxes.length < 2) return false
  let left = Infinity
  let right = -Infinity
  for (const box of boxes) {
    if (box[0] < left) left = box[0]
    if (box[2] > right) right = box[2]
  }
  const width = right - left
  if (!(width > 0)) return false
  for (let i = 0; i < boxes.length; i += 1) {
    for (let k = i + 1; k < boxes.length; k += 1) {
      const a = boxes[i]
      const b = boxes[k]
      if (Math.max(a[0], b[0]) - Math.min(a[2], b[2]) <= width * COLUMN_GAP_RATIO) continue
      const overlap = Math.min(a[3], b[3]) - Math.max(a[1], b[1])
      const shorter = Math.min(a[3] - a[1], b[3] - b[1])
      if (overlap > shorter * 0.5 && overlap > 8) return true
    }
  }
  return false
}

/**
 * 这一页能不能用几何判定阅读顺序。
 *
 * 三个条件缺一不可：每个块都带 bbox、不是双栏、正文块的 y 单调不减。
 * 缺 bbox 就没得比；双栏页里 y 小不等于先读；正文块 y 非单调说明版面本身混排，
 * 那时几何与数组顺序谁对谁错无法判定。
 */
function geometricPage(pageBlocks, boxes) {
  if (pageBlocks.some((_, index) => boxes[index] === undefined)) return false
  if (twoColumn(boxes)) return false
  const ys = []
  for (let index = 0; index < pageBlocks.length; index += 1) {
    if (TEXT_TYPES.has(pageBlocks[index].type)) ys.push(boxes[index][1])
  }
  if (ys.length < 2) return false
  for (let index = 1; index < ys.length; index += 1) {
    if (ys[index] < ys[index - 1] - Y_TOLERANCE) return false
  }
  return true
}

/**
 * 阅读顺序的块下标序列。
 *
 * 逐页处理：可证页按 (y, x) 排，其余页保持数组顺序；页与页之间永远是页序
 * （实测 73 篇的块数组页序单调，0 违例，所以「同页连续」这个前提成立）。
 *
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {number[]} 阅读顺序的下标；未改动任何块。
 */
const orderCache = new WeakMap()

export function readingOrder(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const cached = orderCache.get(list)
  if (cached !== undefined) return cached
  const order = []
  let start = 0
  while (start < list.length) {
    const page = list[start]?.page
    let end = start + 1
    while (end < list.length && list[end]?.page === page) end += 1
    const indexes = []
    for (let index = start; index < end; index += 1) indexes.push(index)
    const pageBlocks = indexes.map(index => list[index])
    const boxes = pageBlocks.map(bboxOf)
    if (geometricPage(pageBlocks, boxes)) {
      // 🔴 只在 **y 差超过容差** 时才认为有先后：同一视觉行（或排版微差）的两个块
      // y 差常是 1–2 点，按精确 y 排会把原文顺序里先出现的段落挪到后面。实测
      // `5f937bc5` 第 10 页 `p10-p1`（y=85）与 `p10-p2`（y=84）就被这样换过位置 ——
      // 两者都是正文段落，换序没有任何依据。分桶 + 稳定排序让同桶保持原序。
      indexes.sort((a, b) => bucketOf(boxes[a - start][1]) - bucketOf(boxes[b - start][1]))
    }
    order.push(...indexes)
    start = end
  }
  // 只缓存冻结的块列表：与 blocks.js 的 headingTables 同一手法，避免缓存住调用方还会改的数组。
  if (Object.isFrozen(list)) orderCache.set(list, order)
  return order
}

/**
 * 每个块在阅读顺序里的位置（块下标 → 位置）。与 {@link readingOrder} 互为逆。
 *
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {Int32Array} 与块数组等长。
 */
const positionCache = new WeakMap()

export function readingPositions(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const cached = positionCache.get(list)
  if (cached !== undefined) return cached
  const positions = new Int32Array(list.length)
  readingOrder(list).forEach((index, position) => { positions[index] = position })
  if (Object.isFrozen(list)) positionCache.set(list, positions)
  return positions
}

/**
 * 每个块归属的**可见标题**下标；第一个标题之前返回 -1。
 *
 * 归属按**阅读顺序**数，不按块数组顺序：这正是「表被排到正文之前」不再算错归属的原因 ——
 * 阅读顺序里它在 `Social values` 之后，于是归属就是 `Social values`。标题块归属自己。
 *
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {Int32Array} 与块数组等长。
 */
const ownerCache = new WeakMap()

export function blockOwners(blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  const cached = ownerCache.get(list)
  if (cached !== undefined) return cached
  const listed = new Set(visibleHeadingIndexes(list))
  const owners = new Int32Array(list.length).fill(-1)
  let current = -1
  for (const index of readingOrder(list)) {
    if (listed.has(index)) current = index
    owners[index] = current
  }
  if (Object.isFrozen(list)) ownerCache.set(list, owners)
  return owners
}

/**
 * 一节的块下标，**按阅读顺序**排列。
 *
 * 与 `sectionRange` 的区别是坐标系统：那个给的是块数组的连续区间，这个给的是「读者会读到
 * 哪些块」。块数组顺序与阅读顺序不一致时两者不同 —— 实测全库 2728 节里有 73 节的正文
 * 归属会变，正是「表格被排在正文之前」那一类。
 *
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @param {number} index 该节标题的块下标。
 * @param {'with-children'|'self'} [scope] `self` = 只到下一个标题（不含子节）。
 * @returns {number[]} 块下标，顺序即阅读顺序；不是一节的标题返回空数组。
 */
export function sectionBlocks(blocks, index, scope = 'with-children') {
  const list = Array.isArray(blocks) ? blocks : []
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return []
  if (list[index]?.type !== 'heading') return []
  const order = readingOrder(list)
  const start = readingPositions(list)[index]
  if (start === undefined) return []
  const levels = headingLevels(list)
  const listed = new Set(visibleHeadingIndexes(list))
  const level = levels.get(index) ?? 2
  const members = []
  for (let position = start; position < order.length; position += 1) {
    const at = order[position]
    // 起点是自己，不能在这里判边界：`scope=self` 的边界就是「下一个标题」，与层级无关。
    if (position > start && listed.has(at) && (scope === 'self' || (levels.get(at) ?? 2) <= level)) break
    members.push(at)
  }
  return members
}