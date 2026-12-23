/**
 * 重解析时的块对齐：尽量保留旧块 id，让挂在其上的笔记与划线不错位。
 *
 * 为什么需要它：块 id 由「页码 + 页内同类型序号」派生（见 blocks.js）。重解析后只要
 * 某页多出或少了**任何一个同类型块**，该块之后的同类块序号全部平移 —— 实测一次插入
 * 会让 92% 的 id 变化（样本 329：274 块 → 275 块，253 个 id 变化）。笔记锚在 id 上，
 * 不做事后对齐就等于每次重解析都把笔记甩到别处。
 *
 * 旧 id 从哪来：旧 Markdown 里的 `<!-- b:id -->` 标记（见 markBlocks）。不落盘块列表。
 * 标记只能恢复 id 与文本；但 **id 自带 page 与 type**（`p1-h1` → 第 1 页的 heading），
 * 所以「page + type + 文本」三要素齐全，**唯独 bbox 恢复不了** —— 算法因此不依赖几何匹配。
 *
 * 纯函数模块：无 IO、无时钟、无随机。同一对输入两次调用结果逐字节一致。
 *
 * @module dsh-paper/blocks-reconcile
 */
import { stripBlockMarkers } from './blocks.js'

/** 标记行本身；与 blocks.js 的 markBlocks 同格式。 */
const MARKER_LINE = /^<!-- b:(\S+) -->$/

/**
 * id 里的类型字母 → 块类型名。
 * 必须与 blocks.js 的 LETTER_BY_KIND 互为逆映射：锚点的 type 从 id 字母解出，
 * 而新块的 type 是完整类型名，两边不归一就永远匹配不上（首版的实际缺陷）。
 */
const KIND_BY_LETTER = { h: 'heading', p: 'para', l: 'list', e: 'math', t: 'table', f: 'figure', c: 'code', r: 'references', n: 'note' }

/**
 * 匹配判定的最小归一化长度：太短的文本（作者名、页码、`Fig. 3`、`Table 2`、`(a)`）
 * 靠前缀没有区分度 —— 它们几乎是一切长文本的前缀。
 */
const MIN_SIMILARITY_TEXT = 24

/** 前缀匹配允许的长度倍差：`"1"` 与 `"1Introduction"` 差 13 倍，不是同一段。 */
const PREFIX_LENGTH_RATIO = 2

/** 顺序约束下允许向前回看的窗口（块数）。重解析的漂移通常只影响局部。 */
const LOOKBACK = 8

/**
 * 页码差在匹配代价里的权重。
 *
 * 取得比任何可能的游标距离都大，于是「同页」永远压过「靠得近」：只有当同页确实没有
 * 候选时（整篇页码平移），第二项才起作用，此时的语义是「选漂移最近的那份」。
 */
const PAGE_DISTANCE_WEIGHT = 1e6

/** Markdown 标题前缀（`#`/`##`…）。heading 块在 Markdown 里带它，而块的 sourceText 不带。 */
const HEADING_PREFIX = /^#{1,6}\s+/

/**
 * 归一化文本：剥掉 Markdown 标题前缀、折叠空白、去首尾。
 *
 * 剥前缀是必需的：Markdown 里标题写作 `## Abstract`，而 MinerU 给的块 sourceText 是
 * `Abstract`。不剥就永远匹配不上 —— 实测会让**全部 heading** 落进 tombstones
 * （样本 329：47 个未认领里 44 个是 heading）。
 */
function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().replace(HEADING_PREFIX, '').trim()
}

/**
 * 从一份带标记的 Markdown 反解出旧锚点。
 *
 * 每个锚点带 id、page、type 与它标记的那段文本。id 形如 `p3-p4`：`p` 后面是页码，
 * 连字符后是类型字母与页内序号 —— page 与 type 因此无需额外存储。
 *
 * 解析不出页码/类型（手工改过标记、旧格式）的条目**跳过**：拿不准的锚点不参与对齐，
 * 比让它错配到一个无辜的块上好。
 *
 * @param {string} markdown 带 `<!-- b:id -->` 标记的 Markdown。
 * @returns {Array<{id: string, page: number, type: string, text: string}>} 按文档顺序的锚点。
 */
export function anchorsOf(markdown) {
  const text = stripBlockMarkers(markdown)
  const lines = String(markdown ?? '').split('\n')
  const anchors = []
  for (let index = 0; index < lines.length; index += 1) {
    const matched = MARKER_LINE.exec(lines[index].trim())
    if (matched === null) continue
    const id = matched[1]
    const parsed = /^p(\d+)-([a-z])(\d+)$/.exec(id)
    if (parsed === null) continue
    const type = KIND_BY_LETTER[parsed[2]]
    if (type === undefined) continue
    let body = ''
    for (let next = index + 1; next < lines.length; next += 1) {
      if (MARKER_LINE.test(lines[next].trim())) break
      body += `${lines[next]}\n`
    }
    anchors.push({ id, page: Number(parsed[1]), type, text: normalizeText(body) })
  }
  // text 参数只用于「这份 Markdown 确实不含标记时快速返回」；真正的文本取自 lines。
  if (text === '' && anchors.length === 0) return []
  return anchors
}

/** 两个归一化文本的相似度：前缀命中给满分，否则按最长公共前缀比例给分。 */
function similarity(left, right) {
  if (left === '' || right === '') return 0
  if (left === right) return 1
  if (left.startsWith(right) || right.startsWith(left)) {
    return Math.min(left.length, right.length) / Math.max(left.length, right.length)
  }
  const limit = Math.min(left.length, right.length)
  let shared = 0
  while (shared < limit && left[shared] === right[shared]) shared += 1
  return shared / Math.max(left.length, right.length)
}

/**
 * 为一个让路的新块找一个**同方案**的空闲 id：`p1-p2` 被占就试 `p1-p3`、`p1-p4`…
 *
 * 不能用 `p1-p2#2` 这类后缀 —— anchorsOf 的正则只认 `p<页>-<字母><序号>`，
 * 带后缀的 id 下一轮反解不出来，那个块会永远被当成新块（id 不稳定）。
 *
 * @param {string} id 原机械 id。 @param {Set<string>} taken 已被占用的 id。
 * @returns {string} 可用的同方案 id。
 */
function freeIdNear(id, taken) {
  const parsed = /^p(\d+)-([a-z])(\d+)$/.exec(id)
  if (parsed === null) {
    let suffix = 2
    while (taken.has(`${id}#${suffix}`)) suffix += 1
    return `${id}#${suffix}`
  }
  let index = Number(parsed[3]) + 1
  for (;;) {
    const candidate = `p${parsed[1]}-${parsed[2]}${index}`
    if (!taken.has(candidate)) return candidate
    index += 1
  }
}

/**
 * 相似度是否够格认作同一个块。
 *
 * 🔴 三种判定（精确 / 前缀 / 公共前缀比例）**都必须先过长度闸门**。守卫原本只挡第三种，
 * 于是前缀分支成了后门：`"Fig. 3"` 是 `"Fig. 3 shows the ablation…"` 的前缀，
 * `"1"` 是 `"1 Introduction"` 的前缀（归一化后连空格都没了），一个 5 字符的图注
 * 就能认领整段正文的 id，挂在原段上的笔记与划线随之搬到不相干的位置。
 *
 * 长度闸门看**短边**：短的一方至少要 MIN_SIMILARITY_TEXT 个字符才有区分度 ——
 * 判的是「短的那段够不够长到不像偶然前缀」，不是两段都要长。
 *
 * 精确相等不受闸门限制：正文一模一样就是同一个块，与长度无关。
 */
function isSameBlock(anchor, block) {
  const left = normalizeText(anchor.text)
  const right = normalizeText(block.sourceText)
  if (left === '' || right === '') return false
  if (left === right) return true
  const shorter = Math.min(left.length, right.length)
  const longer = Math.max(left.length, right.length)
  if (shorter < MIN_SIMILARITY_TEXT) return false
  if (left.startsWith(right) || right.startsWith(left)) return longer <= shorter * PREFIX_LENGTH_RATIO
  return similarity(left, right) >= 0.6
}

/**
 * 把新切出的块与旧锚点对齐，尽量沿用旧 id。
 *
 * 策略按优先级：
 * 1. 精确/前缀文本匹配 —— 最可靠，优先在 `page + type` 相同的候选里找；
 * 2. 顺序约束的相似度匹配 —— 在游标附近的窗口里取最佳，容忍局部重排；
 * 3. 未匹配的旧锚点记入 `tombstones`（只报告消失，不动数据）；
 * 4. 未匹配的新块保留 `splitBlocks` 给它的新 id。
 *
 * 一个旧 id 至多被认领一次；认领即定，不再因后续匹配而改（顺序扫描，一次决定）。
 *
 * @param {Array<object>} blocks 新切出的块（`splitBlocks` 的产物）。
 * @param {Array<object>} anchors 旧锚点（`anchorsOf` 的产物）。
 * @returns {{blocks: Array<object>, tombstones: string[], stats: object}} 对齐结果。
 */
export function reconcileBlocks(blocks, anchors) {
  const list = Array.isArray(blocks) ? blocks : []
  const old = Array.isArray(anchors) ? anchors : []
  if (list.length === 0) return { blocks: [], tombstones: old.map(anchor => anchor.id), stats: emptyStats(old.length, 0) }
  if (old.length === 0) return { blocks: list.map(block => ({ ...block })), tombstones: [], stats: emptyStats(0, list.length) }

  const claimed = new Set()
  const resolved = []
  let cursor = 0

  for (const block of list) {
    const page = block.page
    const type = block.type
    let match = null

    // 🔴 `page` 是**提示**不是身份：它由解析器给（page_idx + 1），换解析器、换分页模型、
    // 前面多一页，整篇都会平移一位 —— 而块文本一个字都没变。把它当硬过滤条件时，
    // 实测页码一平移就是 kept:0 / tombstones:N，挂在这些块上的划线、边注、译文全部失锚，
    // 用户看到的表现是「重新解析了一下，我标注的东西全没了」。
    //
    // 🔴 但也不能干脆不管页码：正文里逐字重复的句子是常态（节首提要、跨页续表、样板段），
    // 一旦「跨页随便认领」，第 3 页那段就可能认领到第 1 页的同一个句子，笔记跟着搬走。
    // 实测这是第一版两轮兜底引入的**回归**：样板段在第 3 页，笔记锚 `p3-p2` 被认到第 1 页那份。
    //
    // 所以改成**按代价择优**，而不是「先同页后跨页」：
    //   代价 = 页码差 × `PAGE_DISTANCE_WEIGHT` + 与游标的距离
    // 页码差主导，因此同页永远优先；只有同页确实没有候选（页码整体平移）时，
    // 才由第二项决定选谁 —— 平移到最近的那份，而不是扫描顺序上的第一份。
    // `type` 仍然硬性：段落与标题是不同的东西，文本碰巧相同也不该互相认领。
    let bestScore = Number.POSITIVE_INFINITY
    for (let index = Math.max(0, cursor - LOOKBACK); index < old.length; index += 1) {
      const anchor = old[index]
      if (claimed.has(anchor.id)) continue
      if (anchor.type !== type) continue
      if (!isSameBlock(anchor, block)) continue
      const pageDistance = Math.abs(Number(anchor.page ?? 0) - Number(page ?? 0))
      const positionDistance = index >= cursor ? index - cursor : cursor - index
      const score = pageDistance * PAGE_DISTANCE_WEIGHT + positionDistance
      if (score >= bestScore) continue
      bestScore = score
      match = anchor
    }

    if (match !== null) {
      claimed.add(match.id)
      resolved.push({ ...block, id: match.id, reconciled: 'kept', mechanicalId: block.id })
      const position = old.indexOf(match)
      if (position >= cursor) cursor = position + 1
      continue
    }
    resolved.push({ ...block, reconciled: 'new', mechanicalId: block.id })
  }

  // 认领的旧 id 可能与某个新块的机械 id 撞车（旧块消失、新块恰好被分到同名 id）。
  // 让路的是**新块**，不是认领者 —— 认领者身上挂着笔记，改名等于把笔记甩到别处。
  const taken = new Set(resolved.filter(block => block.reconciled === 'kept').map(block => block.id))
  for (const block of resolved) {
    if (block.reconciled === 'kept') continue
    if (!taken.has(block.id)) { taken.add(block.id); continue }
    block.id = freeIdNear(block.mechanicalId, taken)
    block.reconciled = 'renamed'
    taken.add(block.id)
  }

  const tombstones = old.filter(anchor => !claimed.has(anchor.id)).map(anchor => anchor.id)
  return {
    blocks: resolved,
    tombstones,
    stats: {
      anchors: old.length,
      blocks: list.length,
      kept: resolved.filter(block => block.reconciled === 'kept').length,
      created: resolved.filter(block => block.reconciled === 'new').length,
      renamed: resolved.filter(block => block.reconciled === 'renamed').length,
      tombstones: tombstones.length,
    },
  }
}

function emptyStats(anchors, blocks) {
  return { anchors, blocks, kept: 0, created: blocks, renamed: 0, tombstones: anchors }
}
