/**
 * 表格层：LaTeX 的 tabular 家族 → HTML 表格。
 *
 * 为什么输出 HTML 而不是 GFM：抽样 48 张表里有 16 张超过 7 列，GFM 表格没有横向滚动，
 * 转过去就是一堆换行的乱码。HTML 表格在阅读器里能横向滚动，也能保留合并单元格 ——
 * 而合并单元格在 MinerU 那一侧正是最容易塌的东西（677 张表里 295 张含 rowspan/colspan）。
 *
 * 纯函数：无 IO、无时钟。
 */
import { readGroup, skipSpaces } from './tex-prepare.js'
import { inlineText } from './tex-inline.js'

const BACKSLASH = '\\'

/**
 * 列格式串 → 列数。
 *
 * 只数「产出列」的字母：l / c / r / X / p{..} / m{..} / b{..}。
 * 不数对齐修饰（竖线、at 表达式、大于小于号修饰）—— 它们不占列。
 * 星号重复写法（星号 + 个数 + 一个组）展开成对应列数。
 */
export function columnCountOf(spec) {
  const source = typeof spec === 'string' ? spec : ''
  let count = 0
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char === BACKSLASH) { index += 1; continue }
    if (/[lcrX]/.test(char)) { count += 1; index += 1; continue }
    if (/[pmb]/.test(char)) {
      const group = readGroup(source, skipSpaces(source, index + 1))
      if (group !== null) { count += 1; index = group.end; continue }
      index += 1
      continue
    }
    if (char === '*') {
      const countGroup = readGroup(source, skipSpaces(source, index + 1))
      if (countGroup === null) { index += 1; continue }
      const inner = readGroup(source, skipSpaces(source, countGroup.end))
      const times = Number.parseInt(countGroup.content, 10)
      if (inner !== null && Number.isInteger(times) && times > 0) {
        count += times * Math.max(1, columnCountOf(inner.content))
        index = inner.end
        continue
      }
      index = countGroup.end
      continue
    }
    index += 1
  }
  return count
}

/** 去掉纯排版命令：横线、间距、列宽设置。它们不产出内容，留着会变成正文里的碎片。 */
/** 去掉纯排版命令：横线、间距、列宽设置。它们不产出内容，留着会变成正文里的碎片。 */
function stripRules(body) {
  return String(body ?? '')
    .replace(/\\hline/g, ' ')
    .replace(/\\toprule/g, ' ')
    .replace(/\\midrule/g, ' ')
    .replace(/\\bottomrule/g, ' ')
    .replace(/\\cline\s*\{[^{}]*\}/g, ' ')
    .replace(/\\cmidrule(?:\([^)]*\))?\s*\{[^{}]*\}/g, ' ')
    .replace(/\\addlinespace(?:\[[^\]]*\])?/g, ' ')
    .replace(/\\rule\s*\{[^{}]*\}\s*\{[^{}]*\}/g, ' ')
    .replace(/\\specialrule\s*\{[^{}]*\}\s*\{[^{}]*\}\s*\{[^{}]*\}/g, ' ')
    .replace(/\\(?:hspace|vspace)\*?\s*\{[^{}]*\}/g, ' ')
}

/**
 * 按顶层分隔符切分。
 *
 * 必须跟踪花括号深度与反斜杠转义：单元格里常见「合并两列、内容里再带与号」的写法，
 * 朴素地按与号切会把一个单元格切成三个。
 */
function splitTopLevel(text, separator) {
  const source = typeof text === 'string' ? text : ''
  const parts = []
  let depth = 0
  let current = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (char === BACKSLASH) {
      const next = source[index + 1]
      if (depth === 0 && separator === BACKSLASH + BACKSLASH && next === BACKSLASH) {
        parts.push(current)
        current = ''
        index += 1
        // 跳过行尾的可选垂直间距与多余空白。
        let cursor = index + 1
        if (source[cursor] === '[') {
          while (cursor < source.length && source[cursor] !== ']') cursor += 1
          cursor += 1
        } else {
          while (source[cursor] === ' ') cursor += 1
        }
        index = cursor - 1
        continue
      }
      current += char
      if (next !== undefined) { current += next; index += 1 }
      continue
    }
    if (depth === 0 && separator === '&' && char === '&') {
      parts.push(current)
      current = ''
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') depth = Math.max(0, depth - 1)
    current += char
  }
  parts.push(current)
  return parts
}

/** 取一个合并命令的跨度与内容，返回 { span, content } 或 null。 */
function spanCommandOf(cell, command) {
  const at = cell.indexOf(BACKSLASH + command)
  if (at === -1) return null
  let cursor = at + command.length + 1
  const countGroup = readGroup(cell, skipSpaces(cell, cursor))
  if (countGroup === null) return null
  cursor = countGroup.end
  const specGroup = readGroup(cell, skipSpaces(cell, cursor))
  if (specGroup === null) return null
  cursor = specGroup.end
  const body = readGroup(cell, skipSpaces(cell, cursor))
  if (body === null) return null
  const span = Number.parseInt(countGroup.content, 10)
  return { span: Number.isInteger(span) && span > 0 ? span : 1, content: body.content }
}

/** HTML 转义：inlineText 产出的是纯文本，放进标签里必须转义。 */
function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 兜底：单元格里残留的颜色表达式与裸尺寸。
 *
 * 实测 `gray!600.5pt1pt1ptblack Evaluation Granularity` —— `\cellcolor{gray!60}` 与一串
 * `\rule` 尺寸没被命令层吃掉（有的藏在 `>{\columncolor{…}}` 这类列修饰里，切分时就已成碎片）。
 * 颜色语法 `word!数字` 在正文里没有别的含义；裸尺寸只在表格里清 —— 正文里 `≤0.5pt` 是
 * 真实读数，不能碰。
 */
function stripTypesetting(text) {
  return String(text ?? '')
    .replace(/[a-z]+!\d+(?:![a-z]+)?/gi, ' ')
    .replace(/\b\d+(?:\.\d+)?(?:pt|em|ex|bp)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 解析单个单元格：合并与内容。 */
function cellOf(raw) {
  let text = String(raw ?? '')
  let colspan = 1
  let rowspan = 1
  const multi = spanCommandOf(text, 'multicolumn')
  if (multi !== null) { colspan = multi.span; text = multi.content }
  const row = spanCommandOf(text, 'multirow')
  if (row !== null) { rowspan = row.span; text = row.content }
  return { text: stripTypesetting(inlineText(text)), colspan, rowspan }
}

/**
 * tabular 家族 → HTML。
 *
 * @param {unknown} body tabular 环境内部的文本（不含环境起止标记）
 * @param {{columnSpec?: string}} [options] 列格式串（用来定列数；缺省按最宽的一行算）
 * @returns {{html: string, rows: number, columns: number}}
 */
export function tabularToHtml(body, options = {}) {
  const source = stripRules(body)
  const rowTexts = splitTopLevel(source, BACKSLASH + BACKSLASH)
    .map(row => row.trim())
    .filter(row => row !== '')
  const rows = []
  let widest = 0
  for (const rowText of rowTexts) {
    const cells = splitTopLevel(rowText, '&').map(cellOf)
    let width = 0
    for (const cell of cells) width += cell.colspan
    if (width > widest) widest = width
    rows.push(cells)
  }
  const declared = columnCountOf(options.columnSpec)
  const columns = declared > 0 ? declared : widest
  if (rows.length === 0 || columns === 0) return { html: '', rows: 0, columns: 0 }

  const html = ['<table>']
  for (const cells of rows) {
    html.push('<tr>')
    for (const cell of cells) {
      const attrs = [
        cell.colspan > 1 ? ' colspan="' + cell.colspan + '"' : '',
        cell.rowspan > 1 ? ' rowspan="' + cell.rowspan + '"' : '',
      ].join('')
      html.push('<td' + attrs + '>' + escapeHtml(cell.text) + '</td>')
    }
    html.push('</tr>')
  }
  html.push('</table>')
  return { html: html.join(''), rows: rows.length, columns }
}
