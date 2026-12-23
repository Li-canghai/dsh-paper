import { createHash } from 'node:crypto'

import { headingEntries, matchBlocks, sectionLevelItems } from './blocks.js'
import { readingPositions, sectionBlocks } from './reading-order.js'

const ATX = /^( {0,3})(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/
const SETEXT = /^( {0,3})(=+|-+)[ \t]*$/
const FENCE = /^( {0,3})(\`{3,}|~{3,})/

/** 目录字节预算的默认值。与 storage.js 的 DEFAULT_SETTINGS.outlineBudgetBytes 同值。 */
export const DEFAULT_OUTLINE_BUDGET_BYTES = 32 * 1024

/**
 * 章节树文件的**格式版本**。算法一改（层级规则、行格式、节号解析）就必须递增：
 * 读端（revisions.documentView）据此判断盘上那份是不是旧算法产出的，是就按当前代码重建。
 *
 * 🔴 没有这一步，改完 `buildOutline` 只是改了一份**没人再执行**的代码：`.outline.md`
 * 在解析时落盘，之后一直照着旧文件读，73 篇一篇都不会变 —— 这正是「层级已修」被误判的原因。
 *
 * v2：标题层级改由节号重建（MinerU 把 `2` 与 `2.1` 都压成 `##`）。
 * v3：节标签扩到罗马数字 / 大写字母 / `1)` / `a)`，并把「罗马节之间的裸标题」
 *     按子节算（IEEE 风格那两篇的字母前缀被上游丢了）。
 * v4：单字母标签按序列位置区分罗马数字与字母；补 `A.1` / `C.1.1` 形态；
 *     裸标题按「前一条有标签标题的下一层」归位；前置/后置页标 `〔前置〕`/`〔后置〕`。
 * v5：声明类尾节（`Limitations` / `Ethics Statement` …）算后置页；附录区独立分区，
 *     不再挂在 `References` 之下；裸重复标题与非标题正文（prompt 字段名）不进目录；
 *     同族相邻标题按兄弟处理（不再产生隔层）。
 * v6：附录里的裸标题挂到字母顶层之下；正文形无编号标题（冒号/破折号收尾）不进目录。
 * v7：附录子节按自己的标签段数定深度（`A.1.1` 不再与 `A.1` 同层）；自己带起一族编号的
 *     裸标题（`NeurIPS Paper Checklist` + `1. Claims`）仍是顶层。
 * v8：文档首个标题（论文标题）不再被判成噪声，章节树第一行有根；目录页（`Contents`）
 *     不进目录、不能按标题取到；模板占位符收尾的题注行（`Record for {attack query}`）不进目录。
 * v9：附录里紧跟编号标题的裸标题按它的子节算（`1. Hallucination` + 题注不再互切）；
 *     纯附录页（`Appendix`）包住它下面的字母节，自己不再是一个空节。
 * v10：块路径共用标题表；用版式证据修复容器与脱离正文的重复节点，同名章节带上下文定位。
 * v11：节末块（`endId`）按**阅读顺序**取，不再按块数组顺序 —— MinerU 把表格 / 代码块排到
 *     正文之前时，按数组算会让目录写着「这一节只有一个标题块」，而 `section` 能读出正文。
 * v12：头里记**输入修订身份**（`rev`）。版本号只覆盖「算法变了」，覆盖不了「输入变了」：
 *     同版本下换掉 content.json 的标题，旧目录会被当成有效，页面与导出留着旧标题、工具却按
 *     当前块重算，两边分叉。
 */
export const OUTLINE_VERSION = 12

/** 文件头一行：`<!-- dsh-paper:outline v12 bytes=32768 rev=9f3c1d2e3b4a5c6d -->`。 */
const OUTLINE_HEADER = /^<!-- dsh-paper:outline v(\d+) bytes=(\d+)(?: rev=([0-9a-f]+))? -->\n/

/**
 * 目录项渲染成一行：缩进按层级、标题，有块时再缀上块 id 区间。
 *
 * 区间是**有块才写**的：降级路径（没有块列表）拿不到任何块 id，写 `[b:undefined .. b:undefined]`
 * 只会既撒谎又白占每行约 35 字节的预算 —— 600 个标题就多出 21 KiB，足以把一份本来放得下的
 * 目录顶到截断。
 */
function outlineLine(item) {
  const indent = '  '.repeat(Math.max(0, item.level - 1))
  const range = item.startId === undefined ? '' : ` [b:${item.startId} .. b:${item.endId}]`
  // 前置/后置页缀在标题**前面**而不是后面：读者要一眼看出「这不是第 7 节」。
  // `section()` 认这两个标记（slicing.normalizeSectionReference），照抄能直接命中。
  const mark = item.kind === 'front-matter' ? '〔前置〕' : item.kind === 'back-matter' ? '〔后置〕' : ''
  return `${indent}- ${mark === '' ? '' : mark + ' '}${item.title}${range}`
}

/**
 * 按**块序列**切章节树，产出「章节 + 每节的块 id 区间」。
 *
 * 起止由块序决定：heading 块开新节，该节一直延伸到下一个**同级或更高级** heading 之前
 * —— 中间出现的任何块（含更深层的 heading）都把它的 endId 往后推。行号在这里彻底退役：
 * 它算不出「这一节到哪个块为止」，而块 id 是翻译层真正要用的坐标。
 *
 * 无块可用时返回 undefined，交给 {@link buildOutline} 的纯标题降级路径。
 *
 * @param {string} markdown Markdown 正文。
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {Array<object>|undefined}
 */
function blockOutline(markdown, blocks) {
  const list = Array.isArray(blocks) ? blocks : []
  if (list.length === 0) return undefined
  // 匹配只用来回答「块列表是不是这一份 Markdown 的」：一条都对不上就降级成标题路径。
  if (matchBlocks(markdown, list).length === 0) return undefined

  // 🔴 建树按**块顺序**遍历全部块，而不是按「匹配上的那些块」。
  // `matchBlocks` 有顺序约束（cursor 只增不减），短针在正文里撞上巧合重复时会把游标
  // 推过头，后面的标题就再也匹配不上 —— 实测 THEANINE 那篇因此少了 3 行目录
  // （`3.2 Baselines` / `3.3 Models` / `4 Evaluation Scheme 1`），而 `section("#10")`
  // 仍按全部 heading 数，于是第 10 行之后整段错位 26 行。
  // 块顺序本来就是文档顺序，用它建树既不会漏，也和 `headingLevels` 用的是同一份集合。
  const levelled = headingEntries(list)
  // 🔴 被上游误标成标题的正文（prompt 字段名、整段模板）不进目录：实测 190 处，
  // 全在 prompt 附录里，留在目录里就是让读者以为论文有一节叫 `Role:`。
  // 它们仍占块位，只是**不建节点** —— 后面的正文因此落进所属那一节的区间，
  // 切片不会因此断成半截。
  // 目录页（`Contents`）与噪声标题都不进目录，但两者在建树时地位相反：
  // 噪声在某一节**里面**（不关节），目录页是版面分界（关节）。见下面的 `toc` 分支。
  const visible = levelled.map(item => item.noise !== true && item.toc !== true)

  const roots = []
  const open = []
  let cursor = 0
  for (const block of list) {
    if (block?.type !== 'heading') {
      for (const node of open) node.endId = block.id
      continue
    }
    const level = levelled[cursor].level
    const shown = visible[cursor]
    cursor += 1
    // 噪声标题与目录页都不建节点，也不参与建树：它们既不关掉任何节，也不新开一节，
    // 只把当前开着的节的 endId 往前推。目录页的页码清单确实是它所在那一节的版面内容 ——
    // MemHarness 的 `Appendix` 之下先是页码清单、再是 `A Implementation Details`，
    // 把目录页当边界，`Appendix` 就只剩 11 字符的标题行。
    if (!shown) {
      for (const node of open) node.endId = block.id
      continue
    }
    // 同级或更高级的标题关掉当前路径上所有还开着的节；更深层的则成为它的子节。
    while (open.length > 0 && open.at(-1).level >= level) open.pop()
    for (const node of open) node.endId = block.id
    const source = levelled[cursor - 1]
    const node = { level, title: source.title, startId: block.id, endId: block.id, children: [] }
    // 前置/后置页的结构标记跟着节点走：目录行要印出来，读端也能据此区分「编号节」。
    if (source.kind !== undefined) node.kind = source.kind
    const parent = open.at(-1)
    if (parent === undefined) roots.push(node)
    else parent.children.push(node)
    open.push(node)
  }

  const flat = []
  const walk = nodes => {
    for (const node of nodes) {
      flat.push(node)
      walk(node.children)
    }
  }
  walk(roots)
  // 🔴 `endId` 是「这一节读到哪个块为止」，必须与 `section` 的实际切片同口径。
  // 上面的遍历按**块数组顺序**推进（那是 Markdown 的顺序，建树必须用它），但 MinerU 会把
  // 表格 / 代码块排到正文之前：`6110086c` 的 `Social values` 在数组里紧跟标题就结束了，
  // 而它的正文表 `p17-t1` 排在更前面。按数组顺序算 endId，目录会写成「这一节只有一个
  // 标题块」，与 `section` 读出来的内容互相矛盾。
  // 只取**阅读顺序上更靠后**的那个成员：倒序形态（正文排在标题之前）保留数组口径，
  // 否则 endId 会落到 startId 前面，目录行印出来是反的。
  const positions = readingPositions(list)
  for (const node of flat) {
    const index = list.findIndex(block => block.id === node.startId)
    if (index < 0) continue
    const members = sectionBlocks(list, index)
    if (members.length === 0) continue
    const last = members[members.length - 1]
    if ((positions[last] ?? 0) > (positions[index] ?? 0)) node.endId = list[last].id
  }

  // 有块却一个 heading 都没有：整篇当一节，区间取首末两个块。
  if (flat.length === 0) {
    return [{ level: 1, title: '全文', startId: list[0].id, endId: list.at(-1).id }]
  }
  return flat
}

/**
 * 行号降级路径：老产物、MinerU 降级或块列表缺失时扫标题行。
 *
 * 输出里**不再有行号** —— 没有块就没有可信的区间坐标，只报标题层级与标题本身，
 * 比报一个模型无从使用的行号区间诚实。
 *
 * @param {string} markdown Markdown 正文。
 * @returns {Array<object>}
 */
function lineOutline(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const items = []
  let fence
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[2][0]
      if (fence === undefined) fence = marker
      else if (fence === marker) fence = undefined
      continue
    }
    if (fence !== undefined) continue
    const atx = ATX.exec(line)
    if (atx) {
      items.push({ level: atx[2].length, title: atx[3].trim() })
      continue
    }
    // 🔴 **不要**要求 `index > 0`：Markdown 的第一行本来就可能是 Setext 标题
    // （`Paper title` + `===========`）。去掉这个前置条件之后，没有块列表的降级目录
    // 才认得出篇名 —— 否则整个目录只剩一行 `全文`。代码围栏与普通分隔线在上面已各自处理
    // （围栏整段跳过；`---` 单独成行且上一行是空行时不会走进这里）。
    if (line.trim() !== '' && SETEXT.test(lines[index + 1] ?? '')) {
      const underline = SETEXT.exec(lines[index + 1])
      items.push({ level: underline[2][0] === '=' ? 1 : 2, title: line.trim() })
      index += 1
    }
  }
  if (items.length === 0) items.push({ level: 1, title: '全文' })
  // 与块路径同一口径：被上游误标成标题的正文、以及目录页（`Contents`）都不进目录。
  return sectionLevelItems(items).filter(item => item.noise !== true && item.toc !== true)
}

/**
 * 章节树文件的内容：一行版本头 + 正文。
 *
 * 🔴 头里同时记 `bytes`（产出这份目录时的字节预算）：用户改过 `outlineBudgetBytes` 之后，
 * 预算不同的旧文件同样算过期 —— 否则「设置里写 64 KiB、抽屉里却只有 32 KiB 的目录」
 * 会被当成正常了。
 *
 * @param {{text: string}} outline {@link buildOutline} 的产物。
 * @param {number} budget 产出它的字节预算。
 * @param {string} [revision] 产出它时的输入修订身份（见 {@link outlineInputRevision}）；
 *   空串/缺省时不写这一段 —— 读端按「目录不早于它的输入」的旧判据处理。
 * @returns {string} 落盘内容（末尾带换行）。
 */
export function outlineFileText(outline, budget, revision) {
  const text = typeof outline?.text === 'string' ? outline.text : ''
  const stamp = typeof revision === 'string' && revision !== '' ? ` rev=${revision}` : ''
  return `<!-- dsh-paper:outline v${OUTLINE_VERSION} bytes=${budget}${stamp} -->\n${text}\n`
}

/**
 * 目录的**输入修订身份**：由能改变目录的输入算出来的短哈希。
 *
 * 🔴 目录由 Markdown + 块列表渲染（显示题名另由根标题前缀核对），这几样一变目录就该变。
 * 版本号只能回答「产出它的算法是不是当前这版」，回答不了「产出它的输入还是不是当前这份」——
 * 同版本下换掉 `content.json` 里的标题，盘上旧目录会被当成有效，页面与导出于是留着旧标题，
 * 而同一次读取里工具按当前块重算，两处对不上。
 *
 * 身份取 Markdown 与块列表的 stat（mtime + size），不取全文哈希：这一层最初就要避免
 * 「每次轮询都重读整篇 Markdown」（见 revisions.js 的说明）。判据与那边的 fast path 同一套，
 * 也包括同一个残留风险：把 mtime 与 size 一起保住的改写它看不见。
 *
 * @param {{mtimeMs?: number, size?: number}|null|undefined} markdownInfo Markdown 的 stat。
 * @param {{mtimeMs?: number, size?: number}|null|undefined} contentInfo 块列表的 stat。
 * @returns {string} 16 位十六进制；Markdown 的 stat 缺失（身份无从确定）时是空串。
 */
export function outlineInputRevision(markdownInfo, contentInfo) {
  if (markdownInfo === null || markdownInfo === undefined) return ''
  const partOf = info => info === null || info === undefined ? '-' : `${info.mtimeMs}:${info.size}`
  return createHash('sha256')
    .update(`${partOf(markdownInfo)}\u0000${partOf(contentInfo)}`)
    .digest('hex')
    .slice(0, 16)
}

/**
 * 解析盘上的章节树文件。
 *
 * 无头（老产物）一律按 `version: 0` 处理 —— 读端据此重建，这正是升级后第一次读取
 * 会重写 73 份文件的原因。`bytes` 缺失同样算 0（不可能与配置相等）。
 *
 * @param {unknown} raw 文件内容。
 * @returns {{version: number, budget: number, revision: string, text: string}}
 */
export function parseOutlineFile(raw) {
  const text = typeof raw === 'string' ? raw : ''
  const match = OUTLINE_HEADER.exec(text)
  if (match === null) return { version: 0, budget: 0, revision: '', text: text.trimEnd() }
  return {
    version: Number(match[1]),
    budget: Number(match[2]),
    revision: typeof match[3] === 'string' ? match[3] : '',
    text: text.slice(match[0].length).trimEnd(),
  }
}

/**
 * 论文目录。
 *
 * 有块列表时是「章节树 + 每节的块 id 区间」；没有时降级为纯标题层级。两条路径都受
 * `maxBytes` 约束，超出预算就按行截断并追加「…目录已截断」。
 *
 * @param {unknown} markdown Markdown 正文。
 * @param {number} maxBytes 目录文本的字节预算。
 * @param {unknown} blocks 可选的 {@link splitBlocks} 产物；缺失即走降级路径。
 * @returns {{items: Array<object>, text: string, truncated: boolean}}
 */
export function buildOutline(markdown, maxBytes = DEFAULT_OUTLINE_BUDGET_BYTES, blocks) {
  const text = typeof markdown === 'string' ? markdown : String(markdown ?? '')
  const items = blockOutline(text, blocks) ?? lineOutline(text)
  const fullText = items.map(outlineLine).join('\n')
  const bytes = Buffer.byteLength(fullText)
  if (bytes <= maxBytes) return { items, text: fullText, truncated: false }
  let used = 0
  const kept = []
  for (const line of fullText.split('\n')) {
    const next = Buffer.byteLength(line) + (kept.length === 0 ? 0 : 1)
    if (used + next > maxBytes) break
    kept.push(line)
    used += next
  }
  return { items, text: `${kept.join('\n')}\n…目录已截断`, truncated: true }
}
