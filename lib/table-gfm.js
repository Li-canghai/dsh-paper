/**
 * MinerU 的 `table_body`（整段 `<table>`）→ GFM 表格，以及「同一张表转出来长得一样吗」的判据。
 *
 * 口径**逐行照搬** client.js 的 `tableToGfm`：导出侧、阅读侧、以及现在**翻译载荷**三处对同一张表
 * 必须给出同一份文本（客户端那份是独立实现，客户端不 import 宿主模块，两处靠用例对照）。
 *
 * 🔴 折的单位是**逻辑栅格**，不是 DOM 里的格子：
 * - 空单元格（`<td></td>`）必须占住自己的槽位。丢掉它们会让同一行后面的值整体左移 ——
 *   表头 `Model | Recall | Precision`、数据行 `Baseline | 空 | 0.8` 折成
 *   `Baseline | 0.8 | 空`，Precision 的数值被印在 Recall 名下；
 * - `rowspan` / `colspan` 改变的是**逻辑列数**。按首行的 DOM 单元格数裁剪会删掉整列。
 *
 * 保不住的部分**明说**、不硬拼：GFM 没有 rowspan，被上方格盖住的槽位留空串；一行里连一个
 * `<td>/<th>` 都没有就整行丢掉。整串里没有 `<tr>`、或栅格宽度是 0 时返回空串 —— 宁可少一张表，
 * 不给一张错列的表。
 */

/** 非字符串一律当空串（与 export.js 的 stringOf 同口径，不抛错）。 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

const TABLE_ROW = /<tr(?:\s[^>]*)?>([\s\S]*?)(?=<\/tr\s*>|<tr(?:\s[^>]*)?>|<\/table\s*>|<\/thead\s*>|<\/tbody\s*>|<\/tfoot\s*>|$)/gi
const TABLE_CELL = /<t([hd])((?:\s[^>]*)?)>([\s\S]*?)(?=<\/t[hd]\s*>|<t[hd](?:\s[^>]*)?>|$)/gi
/** 合并跨度只认 2..MAX 的整数：缺失、0、1、畸形、离谱大值一律当 1。 */
const TABLE_SPAN = /\b(rowspan|colspan)\s*=\s*(?:"\s*(\d{1,2})\s*"|'\s*(\d{1,2})\s*'|(\d{1,2}))/gi
const TABLE_SPAN_MAX = 64
const GFM_LINE_BREAK = /\s*\n\s*/g

/** 单元格纯文本：剥标签、解实体、转义竖线、折空白。 */
function tableCellText(cell) {
  return String(cell ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .trim()
    // 竖线必须**逐根**转义：`([^\\])\\|` 漏掉行首与连续竖线里的后几根，
    // 漏一根就在 GFM 里多切一列 —— 与「空槽位被丢」同一类错列。
    .replace(/\\\|/g, '|')
    .replace(/\|/g, '\\|')
    .replace(GFM_LINE_BREAK, '<br>')
}

/** 一个单元格的合并跨度。 */
function tableSpans(attributes) {
  const spans = { rowspan: 1, colspan: 1 }
  for (const match of String(attributes ?? '').matchAll(TABLE_SPAN)) {
    const value = Number.parseInt(match[2] ?? match[3] ?? match[4] ?? '', 10)
    if (Number.isInteger(value) && value > 1 && value <= TABLE_SPAN_MAX) spans[match[1].toLowerCase()] = value
  }
  return spans
}

/** 一行的 DOM 单元格（含合并跨度）；空单元格照样占位。 */
function tableRowCells(content) {
  const cells = []
  for (const match of String(content ?? '').matchAll(TABLE_CELL)) {
    cells.push({ text: tableCellText(match[3]), ...tableSpans(match[2]) })
  }
  return cells
}

/**
 * 按合并关系铺成逻辑栅格：字符串二维数组，每行等宽。
 *
 * 被上方 rowspan 盖住的槽位留空串 —— GFM 没有 rowspan，把父格文字重复到被盖住的格会
 * 伪造出「本行的值」。
 */
function tableGrid(rows) {
  const grid = []
  const covered = new Set()
  let width = 0
  for (let index = 0; index < rows.length; index += 1) {
    const line = []
    let column = 0
    for (const cell of rows[index]) {
      while (covered.has(`${index}:${column}`)) {
        line.push('')
        column += 1
      }
      line.push(cell.text)
      for (let extra = 1; extra < cell.colspan; extra += 1) line.push('')
      for (let row = index + 1; row < Math.min(index + cell.rowspan, rows.length); row += 1) {
        for (let extra = 0; extra < cell.colspan; extra += 1) covered.add(`${row}:${column + extra}`)
      }
      column += cell.colspan
    }
    while (covered.has(`${index}:${column}`)) {
      line.push('')
      column += 1
    }
    width = Math.max(width, line.length)
    grid.push(line)
  }
  for (const line of grid) while (line.length < width) line.push('')
  return grid
}

/**
 * `<table>` → GFM 表格。转不出来时返回空串（调用方退回原文或 caption）。
 *
 * @param {unknown} html MinerU 的 `table_body`
 * @returns {string}
 */
export function tableToGfm(html) {
  if (typeof html !== 'string' || html.trim() === '') return ''
  const rows = []
  for (const match of html.matchAll(TABLE_ROW)) {
    const cells = tableRowCells(match[1])
    if (cells.length === 0) continue
    rows.push(cells)
  }
  if (rows.length === 0) return ''
  const grid = tableGrid(rows)
  const width = grid[0].length
  if (width === 0) return ''
  // 只有一行时不硬造一条空数据行：GFM 允许表体只有分隔行，凭空补一行的字比不补更难查。
  const lines = [`| ${grid[0].join(' | ')} |`, `| ${grid[0].map(() => '---').join(' | ')} |`]
  for (const row of grid.slice(1)) lines.push(`| ${row.join(' | ')} |`)
  return lines.join('\n')
}

/** GFM 表格的一行：开竖线、若干单元格、闭竖线。单元格里的 `\|` 是转义，不算分隔。 */
function rowCellsOf(line) {
  const text = line.trim()
  if (!text.startsWith('|')) return null
  const cells = []
  let current = ''
  for (let index = 1; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '\\' && text[index + 1] === '|') { current += '|'; index += 1; continue }
    if (ch === '|') { cells.push(current.trim()); current = ''; continue }
    current += ch
  }
  // 行尾没有闭竖线的写法也收：把最后一段当成末格。
  if (current.trim() !== '') cells.push(current.trim())
  return cells.length === 0 ? null : cells
}

/** GFM 分隔行（`| --- | :--: |`）。 */
function isDelimiterRow(cells) {
  return cells.length > 0 && cells.every(cell => /^:?-{1,}:?$/.test(cell.trim()))
}

/**
 * 数字归一：`1,000` / `1 000` 与 `1000` 视为同一个值，`0.80` 与 `0.8` 也相同。
 *
 * 排版减号（− – — －）先归一成 ASCII 连字符：它们是同一个负号的四种写法，
 * 不归一就会在多重集比较里被当成不同的值（见 {@link NUMBER_TOKEN}）。
 */
function normalizeNumber(token) {
  const ascii = String(token).replace(/[\u2212\u2013\u2014\uFF0D]/g, '-')
  const value = Number(ascii.replace(/[,\s]/g, ''))
  return Number.isFinite(value) ? String(Number(value.toPrecision(12))) : String(token)
}

/**
 * 抽取单元格里的数字 token。
 *
 * 🔴 **负号只在一条数字的起点才算负号**。用 `/-?\d+…/` 全局扫会把 `2019-2020` 切成
 * `2019` 与 `-2020`：原文记成 `-2020`，而模型把区间改写成 `2019 年至 2020 年` 后
 * 记成 `2020` —— 两边对不上，一块本来正确的译文被拒收，重试两次后整块 skipped。
 * 反过来更糟：原文 `-5` 被模型改写成 `1-5` 时，前者是 `-5`、后者是 `1` 与 `-5`，
 * 多重集包含照样通过 —— **数值被改写了却判合格**，而守数值是这套校验存在的唯一理由。
 *
 * 所以判定改成「前面紧邻的是数字或小数点才算连字符」：连字符夹在两个数字之间是区间，
 * 不是负号；真正的负数（行首、空格后、括号内、运算符后）照旧带号。
 */
// 🔴 数字里的负号不止 U+002D 一种：论文与模型输出里常见 U+2212（数学减号 −）、
// U+2013（短破折号 –）、U+2014（长破折号 —）与全角 U+FF0D（－）。只认 ASCII 连字符时，
// 原文的 `−0.3` 与译文照抄的 `−0.3` 各自解析成两个不同的 token（`0.3` 与一段不是数字的东西），
// 多重集对不上，一块本来正确的译文被判「数值被改写」，重试两次后永久 skipped。
// 所以先把这几种写法归一成 ASCII 连字符再切分 —— 归一的是**符号写法**，不是数值。
const NUMBER_TOKEN = /(?<![\d.])[-\u2212\u2013\u2014\uFF0D]?\d+(?:[.,]\d+)*/g

/** 一段文本里所有数字 token 的归一化列表。 */
function numberTokensOf(text) {
  const out = []
  for (const match of stringOf(text).matchAll(NUMBER_TOKEN)) out.push(normalizeNumber(match[0]))
  return out
}

/**
 * 一张 GFM 表格的骨架：有几行、每行几格、出现过的数字（归一后）。
 *
 * 用来判「模型返回的译文还是不是同一张表」。翻译只该改自然语言单元格 —— 行列数变了说明它
 * 丢了一行、合并了两列；数字少了一个说明某个数值被改写或吞掉。两种都必须拒收。
 *
 * @param {unknown} text 任意文本（表前后的说明文字不影响结果）
 * @returns {{rows: number, cells: number[], numbers: string[]} | null} 没有表格时 null
 */
export function tableShapeOf(text) {
  const rows = []
  for (const line of stringOf(text).split('\n')) {
    const cells = rowCellsOf(line)
    if (cells === null) continue
    if (isDelimiterRow(cells)) { rows.push(null); continue }
    rows.push(cells)
  }
  const dataRows = rows.filter(cells => cells !== null)
  if (dataRows.length === 0) return null
  const numbers = []
  for (const cells of dataRows) {
    for (const cell of cells) numbers.push(...numberTokensOf(cell))
  }
  return { rows: dataRows.length, cells: dataRows.map(cells => cells.length), numbers: numbers.sort() }
}

/**
 * 译文里的表格与原文是不是**同一张表**。
 *
 * 判据只有两条（都只看结构，不看文字，因为文字正是要变的）：
 *   1. 行数、每行格数与原文**逐个相同**；
 *   2. 原文里出现的每个数字都在译文里出现（归一后多重集比较）。
 *
 * 🔴 第二条是「表格可以翻译、数值不可以变」这条要求的**唯一**强制点：模型把 0.8 写成 0.9
 * 或把 1,000 写成 1000 之外的数，都没有任何别的信号能发现，而论文表格的价值全在这些数上。
 *
 * @param {string} sourceGfm 原文表格（{@link tableToGfm} 的产出）
 * @param {string} replyGfm 译文
 * @returns {boolean}
 */
/** 任意文本里出现过的数字（归一后、升序）：没有表格结构可比时用它守数值。 */
function numbersIn(text) {
  return numberTokensOf(text).sort()
}

/** 多重集包含：source 的每个数字都能在 reply 里找到对应的一份。 */
function containsAll(sourceNumbers, replyNumbers) {
  const counts = new Map()
  for (const value of replyNumbers) counts.set(value, (counts.get(value) ?? 0) + 1)
  for (const value of sourceNumbers) {
    const left = counts.get(value) ?? 0
    if (left === 0) return false
    counts.set(value, left - 1)
  }
  return true
}

export function sameTableShape(sourceGfm, replyGfm) {
  const source = tableShapeOf(sourceGfm)
  const reply = tableShapeOf(replyGfm)
  if (source === null) return reply !== null
  // 🔴 单列表格是**版面框**，不是数据表：论文把整段案例 / 代码提示塞进一个 <td>，
  // 解析出来就是 N 行 1 格。它没有"行列对应关系"可言，译者把一段长文分成几行是正常的 ——
  // 按多列表格的行数逐行比对会把它判死：整批失败，重试再撞同一堵墙，永远过不去。
  // 这类只守数值（数字不变就行），结构随它；多列表格的行列校验照旧。
  if (source.cells.every(cells => cells === 1)) {
    return containsAll(source.numbers, reply === null ? numbersIn(replyGfm) : reply.numbers)
  }
  if (reply === null) return false
  if (source.rows !== reply.rows) return false
  if (source.cells.length !== reply.cells.length) return false
  for (let index = 0; index < source.cells.length; index += 1) {
    if (source.cells[index] !== reply.cells[index]) return false
  }
  // 数字按多重集比较：原文里出现两次 0.8，译文里也必须有两次。
  return containsAll(source.numbers, reply.numbers)
}
