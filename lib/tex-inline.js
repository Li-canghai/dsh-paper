/**
 * 行内文本清理：把 LaTeX 片段变成读者在 PDF 上看到的那串字。
 *
 * 单独成模块是为了避免循环依赖：切块层与表格层都要用它，而表格层又要被切块层引用。
 *
 * 目标是「读者看到的那串字」，所以：格式命令只留参数、引用命令变成方括号、转义字符还原、
 * 连字与波浪号按 LaTeX 语义展开。**数学区整段跳过** —— 里面的逗号间距、下划线、希腊字母
 * 都是 KaTeX 要看的语义，动了就渲染不出来。
 *
 * 收尾那一步（删掉所有剩余命令名）是这套转换的兜底：正文里出现 \Comment{record timestamp}
 * 这类原文是明确错误 —— 读者在 PDF 上看到的是批注文字，不是命令名。而绝大多数命令的参数
 * 本来就是正文内容，所以「删名留参」是这种情况下最接近原文的取法。
 */
const BACKSLASH = String.fromCharCode(92)

/** 行内数学的占位符：清理文本时不能碰 $...$ 里的内容。 */
const MATH_SLOT = String.fromCharCode(1)

/** 少数几个命令有确定的字面意义，删掉会丢信息。 */
const SYMBOLS = new Map([
  ['checkmark', '✓'],
  ['ldots', '…'],
  ['dots', '…'],
  ['textellipsis', '…'],
  ['textendash', '–'],
  ['textemdash', '—'],
  ['textbackslash', BACKSLASH],
])

export function inlineText(raw, options) {
  let text = typeof raw === 'string' ? raw : ''
  if (text === '') return ''
  const slots = []
  // 行内公式占位。允许跨行（源码里一个公式写成两三行很常见），但**限长 200 字符**：
  // 不设上限时，一个未闭合的 `$` 会一路配到下一个 `$`，把大段正文当成公式跳过清理 ——
  // 实测那种残片会在正文里留下 `\ \mathrm { 4 } \ : ( 3 \mathrm { = }`。
  text = text.replace(/\$[^$]{0,200}\$/g, match => {
    slots.push(match)
    return MATH_SLOT + (slots.length - 1) + MATH_SLOT
  })

  // 声明式字体命令（{\em xxx} 这种）：去掉命令本身，花括号里的内容留下。
  text = text.replace(/\{\\(?:em|bf|it|sc|sl|tt|rm|sf|normalfont|small)\s+/g, '{')
  text = text.replace(/\\(?:em|bf|it|sc|sl|tt|rm|sf|normalfont|small)\s+/g, '')
  // 零参命令：删掉即可（xspace 是「按需加空格」，maketitle 在切块层已经当块边界处理）。
  text = text.replace(/\\(?:xspace|relax|protect|noindent|indent|maketitle|hfill|vfill|centering|copyright)\s*/g, '')
  // 带参命令：整条删掉（它们的参数不该进正文）。
  text = text.replace(/\\(?:label|index|vspace\*?|hspace\*?|phantom|protect|zref|nocite|arrayrulecolor)\s*\{[^{}]*\}/g, '')
  // 带**两组**参数的长度设置：只删一组会留下 `{0.5pt}` → 花括号再删就成了正文里的 `0.5pt`
  // （实测表格单元格 `0.5pt1pt1ptblack Evaluation Granularity`）。
  text = text.replace(/\\(?:setlength|addtolength|renewcommand|newcommand)\s*\{[^{}]*\}\s*\{[^{}]*\}/g, '')
  // 🔴 颜色与线宽也不是正文。兜底那一步只删命令名，`\\cellcolor{gray!60}` 会留下 `gray!60` ——
  // 实测表格单元格因此变成 `gray!600.5pt1pt1ptblack Evaluation Granularity`，段落里也有
  // `blue!55!blackblue!6 -2-2 Overall:`。读者与模型都会把颜色名当内容读。
  // 带内容参数的先只留内容，其余整条删。
  text = text.replace(/\\(?:textcolor|colorbox)\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, '$1')
  text = text.replace(/\\(?:cellcolor|rowcolor|columncolor|color|pagecolor)\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}/g, '')
  // 兜底：漏出来的颜色表达式 `blue!55!black`（宏展开或列修饰里已成碎片）。
  // 颜色语法 `word!数字` 在正文里没有别的含义。
  text = text.replace(/\b[a-z]+!\d+(?:![a-z]+)?/g, ' ')
  // `\\rule{宽}{高}` 只是画线；两段参数都要吃掉，否则会留下 `0.5pt1pt`。
  text = text.replace(/\\rule\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}\s*\{[^{}]*\}/g, '')
  text = text.replace(/\\specialrule\s*\{[^{}]*\}\s*\{[^{}]*\}\s*\{[^{}]*\}/g, '')
  // 🔴 图片命令整条删掉：路径与 `[width=…]` 选项都不是正文。图本身由 tex-figures 单独落盘，
  // 漏在正文里就是 `-0.1[width=0.4cm]latex/0_abstract/hg_logo.png`（实测 DRIFTLENS 首页拼图）。
  text = text.replace(/\\(?:includegraphics|includesvg)\*?\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}/g, '')
  // 🔴 环境定界符也要整条删。兜底那一步只删命令名，`\\begin{center}` 会留下 `{center}`，
  // 再删花括号就变成正文里的一个 `center` —— 这才是「杂音」里最容易被忽略的一类。
  // 🔴 环境名后面的**可选参数**不是正文：`\begin{tcolorbox}[colback=blue!5!white, title=…]`
  // 漏进去的话，读者与模型都会把 `colback=blue!5!white` 当正文读。实测全库 34 处 blue、
  // 16 处 colback/colframe、16 处 title、13 处 darkgray —— 都是这类环境的键值对。
  // 紧跟在 `\begin{X}` / `\end{X}` 之后的 `[...]` 在正文里没有别的含义，一并吃掉。
  text = text.replace(/\\(?:begin|end)\s*\{[^{}]*\}\s*(?:\[[^\[\]]*\])?/g, ' ')
  // 链接：读者看到的是链接文字，不是地址参数。
  text = text.replace(/\\href\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, '$1')
  text = text.replace(/\\url\s*\{([^{}]*)\}/g, '$1')
  // 格式命令：只留参数。跑三遍以吃掉嵌套（\textbf{\emph{x}}）。
  for (let round = 0; round < 3; round += 1) {
    const before = text
    text = text.replace(
      /\\(?:textbf|textit|emph|texttt|textrm|textsf|textsc|textsl|textup|textnormal|underline|mbox|text|mathrm|textsuperscript|textsubscript)\s*\{([^{}]*)\}/g,
      '$1',
    )
    if (text === before) break
  }
  // 引用与交叉引用。
  // 🔴 **不能把引用键当正文**：`\cite{packer2023memgpt}` 原样输出会得到 `[packer2023memgpt]`，
  // 而读者在 PDF 上看到的是 `[24]`。有 bibitem 编号映射时用编号，没有就整条删掉 ——
  // 少一个编号只是少了点信息，留一个键名是把排版垃圾写进正文。
  text = text.replace(/\\(?:cite|citep|citet|citealp|citeauthor|citeyear|parencite|textcite|citealt|citeyearpar|Cite|Parencite)\*?(?:\s*\[[^\]]*\])*\s*\{([^{}]*)\}/g,
    (whole, keys) => citeLabel(keys, options),
  )
  text = text.replace(/\\eqref\s*\{([^{}]*)\}/g, '($1)')
  // 交叉引用同理：`tab:data` 是标签名，读者看到的是 `Table 4`。
  text = text.replace(/\\(?:ref|autoref|cref|Cref|pageref|nameref)\s*\{([^{}]*)\}/g, (whole, key) => refLabel(key, options))
  // 脚注内联展开：内容不丢，位置仍在原句后面。
  text = text.replace(/\\footnote\s*\{([^{}]*)\}/g, ' （注：$1）')

  // 有确定字面意义的命令先换成字符（必须在「删名留参」之前）。
  for (const [name, glyph] of SYMBOLS) {
    text = text.split(BACKSLASH + name).join(glyph)
  }

  // `\\` 是 LaTeX 的强制换行（表格行分隔也是它），读者看到的是空格。必须在删命令名之前处理：
  // 否则两个反斜杠里只会有一个被吃掉，剩下的 `\\` 会和后面的词粘成 `\Ayesha` 这种假命令。
  text = text.replace(/\\\\(?:\s*\[[^\]]*\])?/g, ' ')
  // 兜底：仍然剩下的命令名只删名字，参数里的内容留下。
  text = text.replace(/\\[a-zA-Z@]+\s*/g, '')
  // 非字母的短命令（\, \; \: \! 与反斜杠空格）都是间距，没有正文意义。
  text = text.replace(/\\(?:[,;:!]|\s)/g, '')
  // 参数分组用的花括号不是正文；被转义的字面花括号（\{）要留着，交给下面还原。
  text = text.replace(/(?<![\\])[{}]/g, '')

  // 转义与排版符号。
  text = text
    // `\\~n` / `\\~{n}` 是重音符，读者看到的是字母本身（要在「不间断空格」之前处理）。
    .replace(/\\~\{?([a-zA-Z])\}?/g, '$1')
    // 🔴 波浪号是 LaTeX 的不间断空格，读者看到的是空格：`Mem0~achieves` 应收成
    // `Mem0 achieves`（实测 Mem0 一篇里有 79 处）。原先只折连续的 `~~~~`，单个 `~` 全部漏网。
    .replace(/~/g, ' ')
    // LaTeX 引号：`` 是左引号、'' 是右引号。
    .replace(/``/g, '\u201c')
    .replace(/''/g, '\u201d')
    .replace(/\\(?:%|&|_|#|\$|\{|\})/g, match => match.slice(1))
    .replace(/~~~~~~~~~~~~~~~~~~~~/g, '~~')
    .replace(/---/g, '—')
    .replace(/--/g, '–')
    .replace(/~~/g, ' ')
    .replace(/\s+/g, ' ')
    // 控制字符一律清掉：切块层用 U+0003 给交叉引用做占位哨兵（见 tex-blocks 的 REF_MARK），
    // 段落那条路会自己剥掉，但标题与表格单元格是直接调 inlineText 的，需要一个统一的兜底。
    // 🔴 必须跳过 U+0001（MATH_SLOT）：那是行内公式的占位符，清掉它公式就再也插回不来了。
    .replace(/[\u0000\u0002-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    // 段首孤零零的尺寸（`\hspace*{-1.5pt}` 之类被删后留下的 `-1.5pt`）：只清段首，
    // 句中 `≤0.5pt` 是真实读数，一律不动。
    .replace(/^[-+]?\d+(?:\.\d+)?(?:pt|em|ex|bp)\s+/i, '')
    .trim()

  return text.replace(new RegExp(MATH_SLOT + '([0-9]+)' + MATH_SLOT, 'g'), (whole, index) => slots[Number(index)] ?? whole)
}

/**
 * 引用键 → 读者看到的方括号编号。
 *
 * `options.citeIndex` 是切块层扫 `\\bibitem{key}` 得到的 key → 序号表（从 1 起）。
 * 查不到映射时返回空串：**宁可少一个编号，也不要把键名写进正文** —— 读者在 PDF 上看到的是
 * `[24]`，`[packer2023memgpt]` 是排版垃圾。
 */
function citeLabel(keys, options) {
  const table = options?.citeIndex
  if (!(table instanceof Map)) return ''
  const numbers = String(keys)
    .split(',')
    .map(key => table.get(key.trim()))
    .filter(value => Number.isInteger(value))
  if (numbers.length === 0) return ''
  return '[' + numbers.join(', ') + ']'
}

/** 交叉引用 → 编号；没有编号映射时返回空串（取舍同 {@link citeLabel}）。 */
function refLabel(key, options) {
  const table = options?.labelIndex
  if (!(table instanceof Map)) return ''
  const value = table.get(String(key).trim())
  return typeof value === 'string' ? value : ''
}
