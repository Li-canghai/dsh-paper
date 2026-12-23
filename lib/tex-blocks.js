/**
 * 切块层：把展开后的 LaTeX 正文切成**与 MinerU content_list 同构**的块数组。
 *
 * 同构是这一层唯一的硬约束。上游 splitBlocks 只认这几样东西：
 *   type（text / equation / table / image / chart / code / ref_text）
 *   text + text_level（text_level 是整数就是标题）
 *   table_body / img_path / caption 类字段
 * 产出与它对齐之后，切块、对齐、翻译、搜索、导出全都不用改一行。
 *
 * 第 1 批只产三类块：**标题、段落、公式**。表格、图、代码、参考文献先识别并跳过（计入
 * stats.skipped），让 MinerU 那份原样留下 —— 这一层少产一块，合并时那一块就还是 MinerU 的，
 * 不会变差；而把表格内容当正文吐出去才是真变差。
 *
 * 纯函数：无 IO、无时钟、无随机数。
 */
import { readCommandName, readGroup, readOptional, skipSpaces } from './tex-prepare.js'

const BACKSLASH = '\\'

/** 块级公式环境。math 是行内环境（\begin{math}），不产块。 */
const MATH_ENVIRONMENTS = new Set([
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'multline', 'multline*',
  'eqnarray', 'eqnarray*', 'displaymath', 'flalign', 'flalign*',
])

/**
 * 整块跳过的环境。
 *
 * 跳过的判据不是「难解析」而是「这层产不出比 MinerU 更好的东西」：表格的 HTML、图的位图、
 * 参考文献的条目在后续批次里单独做，第 1 批先让 MinerU 那份留着。
 */
const SKIP_ENVIRONMENTS = new Set([
  'verbatim', 'verbatim*', 'lstlisting', 'minted', 'alltt', 'comment',
  'algorithm', 'algorithm*', 'algorithm2e', 'algorithmic', 'tikzpicture',
  'subfigure', 'subtable', 'filecontents', 'filecontents*',
])

/** 图容器：这一层只把 includegraphics 找出来，落盘与转码在 tex-figures 里做。 */
const FIGURE_CONTAINERS = new Set(['figure', 'figure*', 'wrapfigure', 'sidewaysfigure'])

/** 表格外层容器：caption 在这里，表格本体在里面的 tabular。 */
const TABLE_CONTAINERS = new Set(['table', 'table*', 'wraptable', 'sidewaystable'])

/** 表格本体：拿到它就能转 HTML。 */
const TABULAR_ENVIRONMENTS = new Set(['tabular', 'tabular*', 'tabularx', 'longtable'])

/** 列表环境：内容照常产出，但每个 \item 起一个新段落。 */
/** 参考文献环境：逐条 \bibitem 产 ref_text 块（与 MinerU 的参考文献块同构）。 */
const REFERENCE_ENVIRONMENTS = new Set(['thebibliography'])

const LIST_ENVIRONMENTS = new Set(['itemize', 'enumerate', 'description'])

/**
 * 标题命令 → 块层级。
 *
 * 只给两级：块模型与渲染层都只有两级（实测 MinerU 也只产 1 级 91 个、2 级 2713 个）。
 * paragraph / subparagraph 记 0：它们是**段首粗体小标题**，单独立块会切碎正文，所以并进段首。
 */
const HEADING_LEVELS = { section: 1, subsection: 2, subsubsection: 2, paragraph: 0, subparagraph: 0 }

/** 透明容器里要跳过几个必选参数（\begin{minipage}{0.5\textwidth} 的宽度不能进正文）。 */
const TRANSPARENT_ARGUMENTS = { minipage: 1, multicols: 1, array: 1 }

/** 去掉环境名的星号后缀，用来做分类。 */
function baseEnvironment(env) {
  return env.replace(/\*$/, '')
}

/**
 * 读 \begin{env} 或 \end{env}，返回环境名与结束位置。
 *
 * 用 indexOf + 手工解析而不是先把环境名拼进正则：环境名来自文档，拼正则要转义，
 * 漏一处就是一个可被源码控制的注入点。
 */
function readEnvironmentAt(text, at) {
  const command = readCommandName(text, at)
  if (command === null) return null
  if (command.name !== 'begin' && command.name !== 'end') return null
  const group = readGroup(text, skipSpaces(text, command.end))
  if (group === null) return null
  return { kind: command.name, env: group.content.trim(), end: group.end }
}

/**
 * 找与 \begin{env} 配对的 \end{env}。
 *
 * 必须做深度计数而不是找第一个 \end：table 里嵌 tabular、figure 里嵌 subfigure 都会出现
 * 结束标记，按第一个截断会把后面的正文一起吞掉。
 */
function findEnvironmentEnd(text, from, env) {
  let depth = 1
  let cursor = from
  while (cursor < text.length) {
    const nextBegin = text.indexOf(BACKSLASH + 'begin', cursor)
    const nextEnd = text.indexOf(BACKSLASH + 'end', cursor)
    if (nextEnd === -1) return null
    if (nextBegin !== -1 && nextBegin < nextEnd) {
      const found = readEnvironmentAt(text, nextBegin)
      if (found !== null && found.env === env) depth += 1
      cursor = nextBegin + 6
      continue
    }
    const found = readEnvironmentAt(text, nextEnd)
    if (found !== null && found.env === env) {
      depth -= 1
      if (depth === 0) return { bodyEnd: nextEnd, end: found.end }
    }
    cursor = nextEnd + 4
  }
  return null
}

// 行内清理住在 tex-inline.js：切块层与表格层都要用它，放在本文件会形成循环依赖。
import { inlineText } from './tex-inline.js'
import { tabularToHtml } from './tex-tables.js'
import { figureOf } from './tex-figures.js'

export { inlineText }

/** 公式体规范化：去掉编号标记与 label，把多行环境换成 KaTeX 认的形态。 */
function normalizeMath(env, body) {
  const base = baseEnvironment(env)
  let tex = body
    .replace(/\\(?:label)\s*\{[^{}]*\}/g, '')
    .replace(/\\(?:nonumber|notag)\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (base === 'align' || base === 'align*' || base === 'flalign' || base === 'flalign*' || base === 'eqnarray' || base === 'eqnarray*') {
    tex = BACKSLASH + 'begin{aligned} ' + tex + ' ' + BACKSLASH + 'end{aligned}'
  } else if (base === 'gather' || base === 'gather*' || base === 'multline' || base === 'multline*') {
    tex = BACKSLASH + 'begin{gathered} ' + tex + ' ' + BACKSLASH + 'end{gathered}'
  }
  return tex
}

/**
 * LaTeX 正文 → 块数组。
 *
 * @param {unknown} text 展开后的正文（prepareDocument 的 body）
 * @returns {{items: Array<object>, stats: {paragraphs: number, headings: number, equations: number,
 *            lists: number, skipped: Record<string, number>}}}
 *   items 与 MinerU content_list 同构；page_idx / bbox 留给对齐层填。
 */
/**
 * 拆 thebibliography 里的条目。
 *
 * 每条从 \bibitem 开始、到下一条或环境结束为止。编号优先用可选的方括号标签
 * （\bibitem[Vaswani et al.(2017)]{...} 这种写法在 ACL 模板里很常见），没有就按顺序编号，
 * 与 PDF 上看到的 [1] 对齐。
 */
function parseBibliography(body) {
  const pattern = /\\bibitem\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g
  const matches = [...body.matchAll(pattern)]
  const entries = []
  for (let index = 0; index < matches.length; index += 1) {
    const start = matches[index].index + matches[index][0].length
    const end = index + 1 < matches.length ? matches[index + 1].index : body.length
    const raw = body.slice(start, end).replace(/\\newblock\s*/g, ' ')
    const content = inlineText(raw)
    if (content === '') continue
    const label = matches[index][1]
    const prefix = label === undefined ? '[' + (index + 1) + '] ' : '[' + inlineText(label) + '] '
    entries.push(prefix + content)
  }
  return entries
}

/** 从表格容器里取 caption（可能是 \caption[short]{long}）。 */
function captionOf(text) {
  const at = text.indexOf(BACKSLASH + 'caption')
  if (at === -1) return ''
  let cursor = skipSpaces(text, at + 'caption'.length + 1)
  const short = readOptional(text, cursor)
  if (short !== null) cursor = skipSpaces(text, short.end)
  const group = readGroup(text, cursor)
  return group === null ? '' : inlineText(group.content)
}

/** 找容器里的第一个表格环境，返回列格式与本体。 */
function firstTabular(text) {
  const pattern = /\\begin\s*\{(tabular\*?|tabularx|array)\}/g
  const match = pattern.exec(text)
  if (match === null) return null
  const env = match[1]
  const afterBegin = match.index + match[0].length
  const spec = readGroup(text, skipSpaces(text, afterBegin))
  const bodyStart = spec === null ? afterBegin : spec.end
  const found = findEnvironmentEnd(text, bodyStart, env)
  if (found === null) return null
  return { env, columnSpec: spec === null ? '' : spec.content, body: text.slice(bodyStart, found.bodyEnd) }
}

/**
 * 把 `\\cite{key}` 换成读者在 PDF 上看到的编号。
 *
 * 编号来自 thebibliography 里 `\\bibitem` 的**出现顺序**：LaTeX 在不被 bst 重排时就是这个顺序，
 * 与 PDF 上的 `[1] [2]` 一致。ACL/EMNLP 模板常用的 `\\bibitem[Vaswani et al.(2017)]{key}` 带方括号
 * 标签，那就照抄标签 —— 那种模板 PDF 上印的本来就是作者年份。
 *
 * 🔴 查不到的键**整条删掉**。留键名（`[packer2023memgpt]`）是明确的垃圾：读者在 PDF 上看到的
 * 从来不是这个字符串。少一个编号只是少了点信息，把排版内部标识写进正文是另一回事。
 *
 * 纯函数、幂等：替换后的 `[1]` 不含 `\\cite`，再跑一次不会再变。
 */
function linkCitations(body) {
  const pattern = /\\bibitem\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g
  const table = new Map()
  let counter = 0
  for (const match of body.matchAll(pattern)) {
    counter += 1
    const key = String(match[2]).trim()
    if (key === '' || table.has(key)) continue
    const label = match[1] === undefined ? String(counter) : String(match[1]).trim()
    table.set(key, '[' + label + ']')
  }
  if (table.size === 0) return { body, resolved: false }
  return { body: body.replace(
    /\\(?:cite|citep|citet|citealp|citeauthor|citeyear|parencite|textcite|citealt|Cite|Parencite)\*?(?:\s*\[[^\]]*\])*\s*\{([^{}]*)\}/g,
    (whole, keys) => {
      const parts = String(keys)
        .split(',')
        .map((key) => table.get(key.trim()))
        .filter((value) => value !== undefined)
      if (parts.length === 0) return ''
      if (parts.every((value) => /^\[\d+\]$/.test(value))) {
        return '[' + parts.map((value) => value.slice(1, -1)).join(', ') + ']'
      }
      return parts.join('; ')
    },
  ), resolved: true }
}
/**
 * 行间公式的合理性判据。
 *
 * 🔴 实测必要性（PRISM）：正文里的 `2$K` 与相邻的行内公式拼出了一个假的 `$$`，于是 `$$`
 * 一直配到一万七千多字符之后，整段正文被切成一个 equation 块 —— 阅读器拿 KaTeX 渲染它必然崩，
 * 模型也会把这一大坨当公式读。两道判据都是「这段像不像公式」的最弱要求：
 *   - 长度上限：真公式不会有三万字；
 *   - 环境白名单：`\\begin{wrapfigure}` / `\\begin{figure}` 出现在「公式」里，说明配错了对。
 */
const MAX_DISPLAY_MATH = 3000
const MATH_INNER_ENVIRONMENTS = new Set([
  'matrix', 'pmatrix', 'bmatrix', 'Bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix', 'array', 'subarray',
  'aligned', 'align', 'align*', 'alignedat', 'cases', 'split', 'gathered', 'gather', 'gather*',
  'equation', 'equation*', 'eqnarray', 'eqnarray*', 'multline', 'multline*', 'displaymath', 'flalign', 'flalign*',
])
/**
 * 段落里的引用调用。源码包没给 `.bbl` 时（全库 49/58 篇如此），编号无从得知 ——
 * 这时这一段**整块不采用源码**，见下面 `unresolved` 的说明。
 */
/**
 * 交叉引用的占位哨兵（U+0003，正文里不会出现的控制字符）。
 *
 * 编号算出来之后还要知道「这一段原本有没有交叉引用」—— 合并层要靠它决定这一段用不用源码，
 * 而替换成纯文本之后这个信息就没了。所以把编号包在哨兵里，切块时剥掉哨兵、记下有没有。
 */
const REF_MARK = String.fromCharCode(3)

const CITE_CALL = /\\(?:cite|citep|citet|citealp|citeauthor|citeyear|parencite|textcite|citealt|Cite|Parencite)\b/

/** 只出现在正文里的命令：它们出现在「公式」里就说明 `$$` 配错了对。 */
const PROSE_COMMANDS = /\\(?:cite|citep|citet|citealp|citeauthor|citeyear|parencite|textcite|ref|autoref|cref|Cref|eqref|footnote|paragraph|section|subsection|subsubsection|caption|item)\b/
function plausibleDisplayMath(tex) {
  if (tex.length > MAX_DISPLAY_MATH) return false
  // 正文命令出现在公式里，说明 `$$` 配错了对（实测：一段带 `\citep{…}` 的正文被吞成公式块，
  // 而公式内容不经过行内清理，于是引用键 `[auer2002finite,…]` 原样留在了模型读到的正文里）。
  if (PROSE_COMMANDS.test(tex)) return false
  for (const match of tex.matchAll(/\\(?:begin|end)\s*\{([^{}]*)\}/g)) {
    if (!MATH_INNER_ENVIRONMENTS.has(String(match[1]).trim())) return false
  }
  return true
}
/** `\appendix` 之后的章节编号用字母（A、B…），与 LaTeX 一致。 */
function letterOf(value) {
  let rest = value
  let text = ''
  do {
    text = String.fromCharCode(65 + ((rest - 1) % 26)) + text
    rest = Math.floor((rest - 1) / 26)
  } while (rest > 0)
  return text
}

/**
 * 扫一遍正文，建「`\label` 名 → 读者看到的编号」表。
 *
 * 为什么值得认真算：读者在 PDF 上看到的是 `Table 4`、`Figure 2`、`(7)`、`3.2`，而 `\ref{tab:data}`
 * 里的 `tab:data` 是排版内部标识。删掉它，句子就变成「as shown in Table」—— 比垃圾好，但信息是净损失
 * （全库 2602 处 `\ref`）。编号是确定的，算得出来就该算。
 *
 * 规则照 LaTeX：
 * - `\section` / `\subsection` / `\subsubsection` 分三级，编号 `1` / `1.1` / `1.1.1`，`\appendix` 之后用字母；
 * - `\caption` 在 figure 里递增图号、在 table 里递增表号（LaTeX 也是在 caption 处 `\refstepcounter`）；
 * - `equation` 环境各占一个编号。
 *
 * 🔴 两处**故意不给编号**，因为猜错比留空更糟：
 * - `align` / `gather` / `multline` / `eqnarray` 每一行都占一个编号，而编号行与 `\nonumber` 行交错，
 *   在本层没有可靠依据区分；
 * - 图/表里 `\caption` 之前写的 `\label`（LaTeX 允许）等 caption 出来再绑；整个环境都没有 caption 就放弃。
 */
function buildLabelIndex(body) {
  const events = []
  const collect = (pattern, kindOf) => {
    for (const match of body.matchAll(pattern)) {
      const kind = kindOf(match)
      if (kind === '') continue
      events.push({ index: match.index, kind, key: String(match[1] ?? '').trim() })
    }
  }
  collect(/\\(section|subsection|subsubsection)(\*?)/g, (match) => (match[2] === '*' ? '' : 'sec:' + match[1]))
  collect(/\\(begin|end)\s*\{(figure|table|algorithm|equation|align|gather|multline|eqnarray)\*?\}/g, (match) => match[1] + ':' + match[2])
  collect(/\\caption\b/g, () => 'caption')
  collect(/\\label\s*\{([^{}]*)\}/g, (match) => 'label:' + String(match[1]).trim())
  collect(/\\appendix\b/g, () => 'appendix')
  events.sort((left, right) => left.index - right.index)

  const index = new Map()
  let sec = 0
  let sub = 0
  let subsub = 0
  let fig = 0
  let tab = 0
  let alg = 0
  let eq = 0
  let appendix = false
  const stack = []
  let current = null
  /** 最近的图/表/算法容器：`\caption` 可能写在更深一层的环境里（如 algorithmic 内）。 */
  const containerOf = () => {
    for (let at = stack.length - 1; at >= 0; at -= 1) {
      const env = stack[at].env
      if (env === 'figure' || env === 'table' || env === 'algorithm') return stack[at]
    }
    return undefined
  }
  const bind = (key) => { if (key !== '' && current !== null && !index.has(key)) index.set(key, current) }

  for (const event of events) {
    const kind = event.kind
    if (kind === 'appendix') { appendix = true; continue }
    if (kind.startsWith('sec:')) {
      const level = kind.slice(4)
      if (level === 'section') { sec += 1; sub = 0; subsub = 0 }
      else if (level === 'subsection') { sub += 1; subsub = 0 }
      else { subsub += 1 }
      const parts = [appendix ? letterOf(sec) : String(sec)]
      if (sub > 0) parts.push(String(sub))
      if (subsub > 0) parts.push(String(subsub))
      current = { text: parts.join('.'), type: 'Section' }
      continue
    }
    if (kind.startsWith('begin:')) {
      const env = kind.slice(6)
      stack.push({ env, captioned: false })
      if (env === 'equation') { eq += 1; current = { text: String(eq), type: 'Equation' } }
      else if (env === 'align' || env === 'gather' || env === 'multline' || env === 'eqnarray') current = null
      continue
    }
    if (kind.startsWith('end:')) {
      if (stack.length > 0) stack.pop()
      continue
    }
    if (kind === 'caption') {
      const top = containerOf()
      if (top === undefined) continue
      if (top.env === 'figure') { fig += 1; current = { text: String(fig), type: 'Figure' } }
      else if (top.env === 'algorithm') { alg += 1; current = { text: String(alg), type: 'Algorithm' } }
      else { tab += 1; current = { text: String(tab), type: 'Table' } }
      top.captioned = true
      // caption 之前就写下的 label，现在才拿得到编号。
      for (const key of Array.isArray(top.pending) ? top.pending : []) bind(key)
      top.pending = []
      continue
    }
    if (kind.startsWith('label:')) {
      const key = kind.slice(6)
      const top = containerOf()
      if (top !== undefined && !top.captioned) {
        // caption 还没出现：这个 label 属于本环境即将产生的编号，等 caption 出来再绑。
        if (top.pending === undefined) top.pending = []
        top.pending.push(key)
        continue
      }
      bind(key)
      continue
    }
  }
  return index
}

/**
 * 把 `\ref` / `\autoref` / `\eqref` 换成编号。算不出来就留空，绝不输出标签名。
 */
function linkLabels(body) {
  if (body.indexOf(BACKSLASH + 'label') === -1) return { body, resolved: false }
  const index = buildLabelIndex(body)
  if (index.size === 0) return { body, resolved: false }
  const replaced = body.replace(/\\eqref\s*\{([^{}]*)\}/g, (whole, key) => {
    const entry = index.get(String(key).trim())
    return entry === undefined ? '' : '(' + entry.text + ')'
  })
  const linked = replaced.replace(/\\(?:ref|autoref|cref|Cref|pageref|nameref)\s*\{([^{}]*)\}/g, (whole, key) => {
    const entry = index.get(String(key).trim())
    const withType = whole.indexOf('autoref') !== -1 || whole.indexOf('cref') !== -1 || whole.indexOf('Cref') !== -1
    const text = entry === undefined ? '' : (withType ? entry.type + ' ' + entry.text : entry.text)
    return REF_MARK + text + REF_MARK
  })
  return { body: linked, resolved: true }
}

export function blocksOfDocument(text, { depth = 0 } = {}) {
  const citation = typeof text === 'string' ? linkCitations(text) : { body: '', resolved: true }
  const labels = linkLabels(citation.body)
  const source = labels.body
  const items = []
  const stats = { paragraphs: 0, headings: 0, equations: 0, lists: 0, references: 0, tables: 0, figures: 0, skipped: {} }
  // 图块不直接进 items：它的 img_path 要等资源落盘后才有效，所以先攒着，交给 pipeline。
  const figures = []
  let buffer = ''
  // 列表项的缩进前缀不能写进 buffer：inlineText 会 trim，前导空格会被吃掉。
  let pendingPrefix = ''
  let index = 0

  const flush = () => {
    // 🔴 没有 bibitem 表时，这一段里的引用编号无从得知。删掉标记是「信息净损失」
    // （原文 `as shown in [24]` 会变成 `as shown in`），所以整块标成 unresolved，
    // 交给合并层放弃采用源码、保留 MinerU 那一份（那边已经有编号）。
    const unresolved = citation.resolved === false && CITE_CALL.test(buffer)
    const hasRef = buffer.indexOf(REF_MARK) !== -1
    const value = inlineText(buffer.split(REF_MARK).join(''))
    const prefix = pendingPrefix
    buffer = ''
    pendingPrefix = ''
    if (value === '') return
    const item = { type: 'text', text: prefix + value }
    if (unresolved) item.unresolved = 'cite'
    else if (hasRef) item.codeRef = labels.resolved
    items.push(item)
    stats.paragraphs += 1
  }

  const countSkip = env => {
    stats.skipped[env] = (stats.skipped[env] ?? 0) + 1
  }

  while (index < source.length) {
    const char = source[index]

    if (char === BACKSLASH) {
      const command = readCommandName(source, index)
      if (command === null) { buffer += char; index += 1; continue }

      if (command.name === 'begin') {
        const group = readGroup(source, skipSpaces(source, command.end))
        if (group === null) { buffer += source.slice(index, command.end); index = command.end; continue }
        const env = group.content.trim()
        const base = baseEnvironment(env)
        const found = findEnvironmentEnd(source, group.end, env)
        const bodyEnd = found === null ? source.length : found.bodyEnd
        const after = found === null ? source.length : found.end
        const body = source.slice(group.end, bodyEnd)

        if (MATH_ENVIRONMENTS.has(base)) {
          flush()
          const tex = normalizeMath(env, body)
          if (tex !== '') {
            items.push({ type: 'equation', text: '$$\n' + tex + '\n$$' })
            stats.equations += 1
          }
          index = after
          continue
        }
        if (SKIP_ENVIRONMENTS.has(base)) {
          flush()
          countSkip(base)
          index = after
          continue
        }
        if (FIGURE_CONTAINERS.has(base)) {
          flush()
          const figure = figureOf(body)
          if (figure === null) { countSkip(base); index = after; continue }
          figures.push({ ...figure, afterIndex: items.length })
          stats.figures += 1
          index = after
          continue
        }
        if (TABLE_CONTAINERS.has(base)) {
          flush()
          const caption = captionOf(body)
          const tabular = firstTabular(body)
          if (tabular === null) { countSkip('table'); index = after; continue }
          const converted = tabularToHtml(tabular.body, { columnSpec: tabular.columnSpec })
          if (converted.html === '') { countSkip('table'); index = after; continue }
          const table = {
            type: 'table',
            table_body: converted.html,
            ...(caption === '' ? {} : { table_caption: [caption] }),
          }
          // 单元格里的引用同样无从编号：整块标 unresolved，交给合并层保留 MinerU。
          if (citation.resolved === false && CITE_CALL.test(body)) table.unresolved = 'cite'
          items.push(table)
          stats.tables += 1
          index = after
          continue
        }
        if (TABULAR_ENVIRONMENTS.has(base)) {
          flush()
          const spec = readGroup(source, skipSpaces(source, group.end))
          const bodyStart = spec === null ? group.end : spec.end
          const converted = tabularToHtml(source.slice(bodyStart, bodyEnd), {
            columnSpec: spec === null ? '' : spec.content,
          })
          if (converted.html === '') { countSkip(base); index = after; continue }
          const bare = { type: 'table', table_body: converted.html }
          if (citation.resolved === false && CITE_CALL.test(source.slice(bodyStart, bodyEnd))) bare.unresolved = 'cite'
          items.push(bare)
          stats.tables += 1
          index = after
          continue
        }
        if (REFERENCE_ENVIRONMENTS.has(base)) {
          flush()
          for (const entry of parseBibliography(body)) {
            items.push({ type: 'ref_text', text: entry })
            stats.references += 1
          }
          index = after
          continue
        }
        if (LIST_ENVIRONMENTS.has(base)) {
          flush()
          stats.lists += 1
          const inner = blocksOfDocument(body, { depth: depth + 1 })
          for (const item of inner.items) items.push(item)
          stats.paragraphs += inner.stats.paragraphs
          stats.headings += inner.stats.headings
          stats.equations += inner.stats.equations
          for (const [key, value] of Object.entries(inner.stats.skipped)) countSkip(key)
          index = after
          continue
        }
        // 透明容器：跳过 begin、它的**可选参数**与必选参数，内部文本照常进 buffer。
        // 🔴 可选参数必须一起跳：`\begin{tcolorbox}[colback=blue!5!white, title=…]` 的方括号
        // 若留在 buffer 里，下一段正文就以 `[colback=blue!5!white, …]` 开头 —— 实测
        // Learning to Remember 有 5 段正文带着这串键值对，读者与模型都把它当内容读。
        let cursor = group.end
        const optional = readOptional(source, skipSpaces(source, cursor))
        if (optional !== null) cursor = skipSpaces(source, optional.end)
        const argumentCount = TRANSPARENT_ARGUMENTS[base] ?? 0
        for (let position = 0; position < argumentCount; position += 1) {
          const argument = readGroup(source, skipSpaces(source, cursor))
          if (argument === null) break
          cursor = argument.end
        }
        flush()
        index = cursor
        continue
      }

      if (command.name === 'end') {
        const group = readGroup(source, skipSpaces(source, command.end))
        flush()
        index = group === null ? command.end : group.end
        continue
      }

      if (command.name in HEADING_LEVELS) {
        let cursor = skipSpaces(source, command.end)
        if (source[cursor] === '*') cursor += 1
        const short = readOptional(source, cursor)
        if (short !== null) cursor = skipSpaces(source, short.end)
        const group = readGroup(source, cursor)
        if (group !== null) {
          const title = inlineText(group.content)
          const level = HEADING_LEVELS[command.name]
          if (title !== '') {
            if (level > 0) {
              flush()
              items.push({ type: 'text', text: title, text_level: level })
              stats.headings += 1
            } else {
              buffer += title + '。'
            }
          }
          index = group.end
          continue
        }
      }

      if (command.name === 'item') {
        flush()
        const optional = readOptional(source, skipSpaces(source, command.end))
        if (optional !== null) {
          pendingPrefix = '  '.repeat(Math.max(0, depth - 1))
          buffer += inlineText(optional.content) + '：'
          let after = optional.end
          while (source[after] === ' ') after += 1
          index = after
          continue
        }
        pendingPrefix = '  '.repeat(Math.max(0, depth - 1)) + '- '
        index = command.end
        continue
      }

      buffer += source.slice(index, command.end)
      index = command.end
      continue
    }

    // 前一字符是反斜杠时，`\$` 是**字面美元符号**（价格、正则），不是公式定界符。
    if (char === '$' && source[index - 1] !== '\\') {
      // 行间公式 \$\$：包成 equation 块（display math）。
      if (source[index + 1] === '$') {
        const close = source.indexOf('$$', index + 2)
        if (close !== -1) {
          const tex = source.slice(index + 2, close).replace(/\s+/g, ' ').trim()
          if (tex !== '' && plausibleDisplayMath(tex)) {
            flush()
            items.push({ type: 'equation', text: '$$\n' + tex + '\n$$' })
            stats.equations += 1
            index = close + 2
            continue
          }
        }
      }
      buffer += char
      index += 1
      continue
    }

    if (char === '\n') {
      // 空行 = 段落边界；单个换行在 LaTeX 里只是空格。
      let cursor = index + 1
      while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t' || source[cursor] === '\r')) cursor += 1
      if (source[cursor] === '\n') {
        flush()
        index = cursor + 1
        continue
      }
      buffer += ' '
      index += 1
      continue
    }

    buffer += char
    index += 1
  }

  flush()
  return { items, stats, figures }
}
