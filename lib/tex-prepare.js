/**
 * 预处理层：把一份 arXiv 源码包变成「干净的、宏已展开的正文」。
 *
 * 输入是 {@link fetchEprint} 的文件表，输出是**一段可以直接切块的文本**加上一串统计。
 * 这一层做完，切块层就只需要认 LaTeX 语法，不用再关心 include、注释、自定义宏。
 *
 * 五件事，顺序不能换：
 *   1. 找主文件（含 \documentclass 的那份）；
 *   2. 递归展开 \input / \include（子文件里还有注释和宏，必须并进来才算完整）；
 *   3. 去注释（**先于**宏收集：定义里的 \% 会吞掉后面的花括号）；
 *   4. 收集并删除宏定义（删除是为了不让定义本身进正文——GPT-4 的 278 条定义全留在正文里
 *      会变成一堆看不懂的符号）；
 *   5. 展开宏调用（多轮，直到不再变化）。
 *
 * 纯函数：文件表由调用方读好传进来，这一层不碰磁盘、不碰网络、不看时钟。
 */
import { DEGRADE_REASON } from './tex-fetch.js'

/** 正文低于这个长度就判 pdf-only：正常论文正文远大于此，Adam 那篇（只有 \includepdf）是 44 字符。 */
const MIN_BODY_CHARS = 200
/** include 递归深度上限：超过就是环或病态包。 */
const MAX_INCLUDE_DEPTH = 16
/** 宏展开轮数上限：链式定义（a 用 b、b 用 c）实测最多 4 轮收敛。 */
const MAX_EXPAND_ROUNDS = 12
/** 宏展开的嵌套深度上限：防自引用炸栈。 */
const MAX_EXPAND_DEPTH = 24
/**
 * 展开产物的大小上限。
 *
 * 🔴 轮数与深度限的是**层数**，限不住**宽度**。`\def\a{\a\a}` 在深度用尽后每层原地复制
 * 两支，输出严格按 4·2^depth 增长：实测 maxDepth=22 时单趟就产出 16.7 MB，
 * 默认参数（12 轮 / 24 深）直接 OOM（退出码 134，V8 "Ineffective mark-compacts"）。
 * 经 `prepareDocument` 的生产入口同样复现 —— 不是只有测试够得着。
 *
 * 所以判据不能只是"别递归太深"，还要问"这一趟到底允许多大"。
 * 4 MiB 的依据是**实测放大比**：正常论文（链式宏 + 带参宏）展开后 / 展开前 = 1.02，
 * 即使正文 281 KB 也只有 287 KB。4 MiB 留了约 14 倍余量，而病态包在 depth=12 就已经
 * 远超它 —— 余量与判据之间没有重叠区。上限再放大没有意义：越界判据只是为了**及时停下**，
 * 32 MiB 时要跑 6.5 秒才停得下来，4 MiB 是毫秒级。
 */
const MAX_EXPAND_BYTES = 4 * 1024 * 1024
/**
 * 未知命令占比上限。
 *
 * 这道门问的是「这份包我们是不是基本看不懂」，不是「有没有个别命令没覆盖」。实测库里
 * 58 篇能拿到源码的论文，在补完标准宏包白名单、并把绘图环境排除出统计口径之后，
 * 最大 4.29%、p90 2.60%、中位数 0.62% —— 取 8% 留约两倍余量。
 *
 * 之前定 5% 是拿「未知命令 = 危险」当假设。实测下来它主要拦的不是野生宏（那些本来
 * 就由 collectMacros 收走），而是模板自带的元数据命令与绘图命令；把标准命令算成
 * 「不认识」，后果是本该用源码的论文被整篇退回 OCR。
 */
const MAX_UNKNOWN_RATIO = 0.08

/** 反斜杠字符本身。 */
const BACKSLASH = '\\'

/**
 * 已知命令表。
 *
 * 这份表**不是**要穷举 LaTeX，而是回答一个具体问题：展开完宏之后，剩下的命令里有多少是
 * 「标准 LaTeX 中我们认识、但暂时不渲染」的，有多少是「我们压根不认识的」。只有后者占比高
 * 才说明源码里有我们没处理的东西，才值得降级。
 *
 * 单字符命令（\,、\%、\\ 这些）一律按已知处理，不进这张表 —— 它们是转义或间距，没有语义。
 */
const KNOWN_COMMANDS = new Set([
  'documentclass', 'documentstyle', 'usepackage', 'RequirePackage', 'begin', 'end', 'input', 'include',
  'subfile', 'includeonly', 'makeatletter', 'makeatother', 'ProvidesPackage', 'DeclareOption',
  'ExecuteOptions', 'ProcessOptions', 'NeedsTeXFormat', 'LoadClass',
  'part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph',
  'title', 'author', 'date', 'thanks', 'and', 'maketitle', 'abstract', 'appendix',
  'bibliography', 'bibliographystyle', 'cite', 'citep', 'citet', 'nocite', 'ref', 'eqref', 'pageref',
  'autoref', 'cref', 'Cref', 'label', 'footnote', 'footnotetext', 'footnotemark',
  'item', 'caption', 'centering', 'raggedright', 'raggedleft', 'newline', 'linebreak', 'pagebreak',
  'clearpage', 'cleardoublepage', 'noindent', 'indent', 'par', 'relax', 'protect', 'nobreak',
  'allowbreak', 'hfill', 'vfill', 'hspace', 'vspace', 'smallskip', 'medskip', 'bigskip',
  'textbf', 'textit', 'emph', 'texttt', 'textrm', 'textsf', 'textsc', 'textsl', 'textup',
  'textnormal', 'underline', 'sout', 'url', 'href', 'hyperref', 'hypersetup', 'textcolor',
  'color', 'colorbox', 'fcolorbox', 'definecolor', 'today',
  'includegraphics', 'includepdf', 'graphicspath', 'rotatebox', 'scalebox', 'resizebox',
  'tabular', 'tabularx', 'longtable', 'table', 'figure', 'subfigure', 'subfloat', 'wrapfigure',
  'multicols', 'minipage', 'center', 'flushleft', 'flushright', 'quote', 'quotation', 'verse',
  'verbatim', 'lstlisting', 'minted', 'alltt',
  'itemize', 'enumerate', 'description', 'thebibliography', 'bibitem',
  'hline', 'cline', 'toprule', 'midrule', 'bottomrule', 'multicolumn', 'multirow',
  'arraystretch', 'tabcolsep', 'rule', 'setlength', 'addtolength', 'setcounter', 'addtocounter',
  'newcommand', 'renewcommand', 'providecommand', 'def', 'let', 'newenvironment', 'renewenvironment',
  'DeclareMathOperator', 'newtheorem', 'theoremstyle', 'numberwithin',
  'equation', 'align', 'gather', 'multline', 'eqnarray', 'split', 'aligned', 'cases', 'array',
  'matrix', 'pmatrix', 'bmatrix', 'vmatrix', 'Vmatrix', 'smallmatrix', 'displaymath', 'math',
  'tag', 'notag', 'nonumber', 'intertext', 'shortintertext',
  'frac', 'dfrac', 'tfrac', 'cfrac', 'sqrt', 'binom', 'choose', 'atop', 'over', 'above',
  'sum', 'prod', 'coprod', 'int', 'iint', 'iiint', 'oint', 'lim', 'limsup', 'liminf',
  'log', 'ln', 'lg', 'exp', 'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos',
  'arctan', 'sinh', 'cosh', 'tanh', 'coth', 'min', 'max', 'arg', 'det', 'dim', 'ker',
  'deg', 'gcd', 'hom', 'sup', 'inf', 'Pr', 'mod', 'bmod', 'pmod',
  'mathbb', 'mathcal', 'mathbf', 'mathit', 'mathrm', 'mathsf', 'mathtt', 'mathnormal',
  'boldsymbol', 'bm', 'text', 'operatorname', 'displaystyle', 'textstyle', 'scriptstyle',
  'scriptscriptstyle', 'limits', 'nolimits', 'substack',
  'left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr',
  'biggl', 'biggr', 'Biggl', 'Biggr', 'middle',
  'cdot', 'cdots', 'ldots', 'dots', 'vdots', 'ddots', 'iddots', 'times', 'div', 'pm', 'mp',
  'ast', 'star', 'circ', 'bullet', 'oplus', 'ominus', 'otimes', 'oslash', 'odot',
  'leq', 'le', 'geq', 'ge', 'neq', 'ne', 'approx', 'sim', 'simeq', 'cong', 'equiv', 'propto',
  'll', 'gg', 'prec', 'succ', 'preceq', 'succeq', 'asymp', 'doteq',
  'in', 'notin', 'ni', 'subset', 'subseteq', 'supset', 'supseteq', 'sqsubset', 'sqsubseteq',
  'cup', 'cap', 'bigcup', 'bigcap', 'setminus', 'emptyset', 'varnothing', 'complement',
  'forall', 'exists', 'nexists', 'neg', 'lnot', 'land', 'lor', 'wedge', 'vee', 'implies',
  'iff', 'therefore', 'because',
  'to', 'rightarrow', 'leftarrow', 'Rightarrow', 'Leftarrow', 'leftrightarrow',
  'Leftrightarrow', 'mapsto', 'longmapsto', 'longrightarrow', 'longleftarrow',
  'Longrightarrow', 'hookrightarrow', 'hookleftarrow', 'uparrow', 'downarrow', 'updownarrow',
  'nearrow', 'searrow', 'swarrow', 'nwarrow', 'rightleftharpoons',
  'infty', 'partial', 'nabla', 'ell', 'hbar', 'hslash', 'Re', 'Im', 'aleph', 'wp',
  'hat', 'widehat', 'bar', 'overline', 'vec', 'overrightarrow', 'dot', 'ddot', 'tilde',
  'widetilde', 'underbrace', 'overbrace', 'underset', 'overset', 'stackrel',
  'langle', 'rangle', 'lceil', 'rceil', 'lfloor', 'rfloor', 'lbrace', 'rbrace', 'vert',
  'Vert', 'lvert', 'rvert', 'lVert', 'rVert', 'backslash', 'prime', 'angle', 'triangle',
  'quad', 'qquad', 'enspace', 'thinspace', 'negthinspace', 'colon', 'textellipsis',
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'theta',
  'vartheta', 'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'omicron', 'pi', 'varpi', 'rho',
  'varrho', 'sigma', 'varsigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi', 'psi', 'omega',
  'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Upsilon', 'Phi', 'Psi', 'Omega',
  'copyright', 'textbackslash', 'textasciitilde', 'textasciicircum', 'textbar', 'textless',
  'textgreater', 'textendash', 'textemdash', 'dotsb', 'dotsc',
  'affiliation', 'inst', 'etal', 'eg', 'ie',
  // 宏包命令：实测一篇 NeurIPS 论文里 xspace 出现 99 次、newblock 75 次、cellcolor 52 次，
  // 全是标准宏包给的，把它们算成「不认识」会让整篇被误判降级（12.45% vs 实际自定义 2.3%）。
  'xspace', 'newblock', 'cellcolor', 'rowcolor', 'columncolor', 'cmidrule', 'addlinespace',
  'shortstack', 'makecell', 'tnote', 'tablenotes', 'mathbbm', 'mid', 'nameref', 'citealt',
  'citeyearpar', 'SI', 'si', 'num', 'unit', 'ang', 'qty', 'todo', 'kw', 'etal', 'etal',
  // algorithm2e / algorithmic 的控制流命令：它们只在算法块里出现，不属于「不认识」。
  'State', 'For', 'EndFor', 'While', 'EndWhile', 'If', 'EndIf', 'Else', 'Return',
  'Require', 'Ensure', 'Procedure', 'EndProcedure', 'KwIn', 'KwOut', 'KwData', 'KwResult',
  'newsavebox', 'sbox', 'parbox', 'adjustbox', 'raisebox',
  // 长度与尺寸：极常见，且从来不产出内容（@@textwidth 这类写在 includegraphics 的选项里）。
  'textwidth', 'linewidth', 'columnwidth', 'textheight', 'paperwidth', 'paperheight',
  'baselineskip', 'baselinestretch', 'parindent', 'parskip', 'fboxsep', 'fboxrule',
  'arrayrulewidth', 'unitlength', 'columnsep', 'abovecaptionskip', 'belowcaptionskip',
  // 盒子与字号声明：渲染层不还原样式，但它们在正文里很常见，不该算「不认识」。
  'fbox', 'hbox', 'vbox', 'makebox', 'framebox', 'parbox', 'raisebox', 'strut', 'vline',
  'hrulefill', 'dotfill', 'hrule', 'small', 'footnotesize', 'scriptsize', 'tiny', 'large',
  'Large', 'LARGE', 'huge', 'Huge', 'normalsize', 'bfseries', 'itshape', 'ttfamily',
  'rmfamily', 'sffamily', 'mdseries', 'upshape', 'slshape', 'scshape', 'em', 'bf', 'it', 'tt',
  // 算法宏包（algorithmicx / algpseudocode / algorithm2e）：它们的命令只出现在算法块里，
  // 一条 \Comment 就是一句自然语言批注，把它们算「不认识」等于按算法条数扣分。
  'Comment', 'gets', 'ElseIf', 'Function', 'EndFunction', 'Repeat', 'Until', 'Loop', 'EndLoop',
  'SetKw', 'SetKwInOut', 'SetKwFunction', 'SetKwData', 'SetKwInput', 'SetAlgoLined',
  'DontPrintSemicolon', 'BlankLine', 'tcp', 'tcc', 'nl', 'Indp', 'Indm',
  'Precondition', 'Postcondition', 'KwTo', 'KwRet', 'Break', 'Continue', 'EndIf', 'EndFor',
  // 出版模板的元数据命令（ACM / Elsevier / IEEE）：值落在 \author 与 CCS 块里，
  // 本来就该被 preamble 截掉，正文里见到也不该算「不认识」。
  'ccsdesc', 'ccsdesc', 'institution', 'country', 'email', 'keywords', 'city', 'postcode',
  'streetaddress', 'orcid', 'conferenceInfo', 'setcopyright', 'acmDOI', 'acmISBN', 'acmYear',
  'acmConference', 'acmBooktitle', 'acmPrice', 'CopyrightYear', 'CopyrightText', 'Price',
  'received', 'documentclass', 'institute', 'affil', 'affiliationmark', 'corref', 'fnmark',
  // amssymb / 常用数学符号：它们本来就在数学区里，出现在正文也不算「不认识」。
  'triangleq', 'checkmark', 'leavevmode', 'textbullet', 'square', 'blacksquare', 'Box',
  'Diamond', 'bigstar', 'blacktriangleright', 'blacktriangleleft', 'vartriangle', 'eqsim',
  // booktabs 与表格宏包。
  'specialrule', 'thead', 'hhline', 'diagbox', 'arraybackslash', 'tabularnewline', 'Xhline',
  'rowfont', 'tabu', 'cmark', 'addlinespace', 'midrule', 'cmidrule', 'toprule', 'bottomrule',
  // TeX 原语：只在样式与条件判断里出现。
  'unskip', 'ignorespaces', 'expandafter', 'csname', 'endcsname', 'ifnextchar', 'noalign',
  'hfil', 'vfil', 'hss', 'vss', 'kern', 'mkern', 'mskip', 'hskip', 'vskip', 'penalty',
  // natbib 与 NATBib 的 .bst 生成的排版命令：实测一篇 NeurIPS 风格的论文里
  // showarticletitle 出现 77 次、tempurl 72 次、urldef 36 次，全是参考文献条目里的样板。
  'showarticletitle', 'tempurl', 'urldef', 'showDOI', 'showeprint', 'doilink', 'eprint',
  'urlprefix', 'natexlab', 'bibfont', 'citenumfont', 'bibpunct', 'bibsep', 'bibhang',
  'showISBNx', 'showISBNxiii', 'showISSN', 'showCODEN', 'showLCCN', 'shownote', 'showURL',
  'texttrademark', 'mbox', 'protected@write', 'undefined',
  // LaTeX2e 的 NFSS（字体选择）：\fontfamily{...}\selectfont 这类调用分布在每个字体切换点。
  'fontfamily', 'selectfont', 'fontsize', 'fontshape', 'fontseries', 'usefont', 'fontencoding',
  'fontseriesdefault', 'normalfont', 'emrmdefault',
  // TeX 条件原语与盒子：只控制排版分支，不产出正文。
  'ifx', 'ifnum', 'ifdim', 'ifcase', 'ifdefined', 'ifcsname', 'else', 'fi', 'or', 'expandafter',
  'noexpand', 'smash', 'vphantom', 'hphantom', 'mathrlap', 'mathllap', 'rlap', 'llap', 'clap',
  'ensuremath', 'raisebox', 'rule', 'hrule', 'vrule', 'copy', 'box',
  // 图与标题的补充命令。
  'captionof', 'subcaption', 'subcaptionbox', 'captionsetup', 'captionstyle', 'floatstyle',
  'restylefloat', 'usepackage', 'RequirePackage',
  // 无障碍与标签（tagpdf / LaTeX 2022+）。
  'Description', 'tagstructbegin', 'tagstructend', 'tagmcbegin', 'tagmcend', 'pdfstringdef',
  // 常见说明性命令：作者在草稿里留的批注，删掉即可。
  'todo', 'todonotes', 'missingfigure', 'listoftodos',
  // algorithm2e 的大写变体与其余宏包命令。
  'STATE', 'IF', 'ENDIF', 'ELSIF', 'BEGIN', 'END', 'ForAll', 'Call', 'CallLine',
  // LaTeX / e-TeX 原语。
  'textsuperscript', 'textsubscript', 'begingroup', 'endgroup', 'dimexpr', 'char',
  'linenumbers', 'nolinenumbers', 'ifcolsubmission', 'ifcolfinal',
  // pifont 的 dingbat 与列表标记。
  'ding', 'LEFTcircle', 'RIGHTcircle', 'CIRCLE', 'Square', 'XSolidBrush', 'Checkmark',
  // longtable 的表头表尾钩子。
  'endfirsthead', 'endhead', 'endfoot', 'endlastfoot', 'lastfoot', 'extracolsep', 'extrarowheight',
  // 长度与段落参数（只影响排版）。
  'hsize', 'vsize', 'leftskip', 'rightskip', 'fill', 'phantomsection', 'addtocontents',
  'newpage', 'phantom', 'texorpdfstring',
  // amsmath / amssymb 的常用关系与箭头。
  'dagger', 'ddagger', 'lesssim', 'gtrsim', 'dag', 'xrightarrow', 'xleftarrow',
  // natbib 的编号命令（.bst 生成）。
  'citenum',
])

/** 前面连续反斜杠个数为奇数，说明这个字符被转义了。 */
function isEscaped(text, index) {
  let count = 0
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === BACKSLASH; cursor -= 1) count += 1
  return count % 2 === 1
}

/**
 * 读一个命令名。text[index] 必须是反斜杠。
 *
 * 两种形态：字母串（\section、\alpha）与单个非字母字符（\%、\\、\,）。
 * 返回的 end 指向名字之后（不含）。
 */
export function readCommandName(text, index) {
  if (text[index] !== BACKSLASH) return null
  const next = text[index + 1]
  if (next === undefined) return null
  if (/[a-zA-Z@]/.test(next)) {
    let end = index + 1
    while (end < text.length && /[a-zA-Z@]/.test(text[end])) end += 1
    return { name: text.slice(index + 1, end), end }
  }
  return { name: next, end: index + 2 }
}

/** 跳过空白（含换行）。 */
export function skipSpaces(text, index) {
  let cursor = index
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
  return cursor
}

/**
 * 读一个花括号组。text[index] 必须是左花括号。
 *
 * 必须做平衡扫描而不是找第一个右花括号：宏体里嵌套花括号是常态
 * （\newcommand{\foo}{\frac{a}{b}}），按第一个右括号截断会把定义切成半截。
 * 转义花括号（\{ \}）不参与配对。
 */
export function readGroup(text, index) {
  if (text[index] !== '{') return null
  let depth = 0
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor]
    if (char === BACKSLASH) { cursor += 1; continue }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return { content: text.slice(index + 1, cursor), start: index, end: cursor + 1 }
    }
  }
  return null
}

/** 读一个方括号可选参数。text[index] 必须是左方括号；里面的花括号不参与配对。 */
export function readOptional(text, index) {
  if (text[index] !== '[') return null
  let depth = 0
  for (let cursor = index; cursor < text.length; cursor += 1) {
    const char = text[cursor]
    if (char === BACKSLASH) { cursor += 1; continue }
    if (char === '{') depth += 1
    else if (char === '}') depth -= 1
    else if (char === ']' && depth === 0) return { content: text.slice(index + 1, cursor), start: index, end: cursor + 1 }
  }
  return null
}

/**
 * 去注释：\% 到行尾（不含换行），但转义后的 \% 与 verbatim 类环境里的 \% 都保留。
 *
 * 三条规则各自对应一个真实事故：
 * - **转义**：\% 在 LaTeX 里就是百分号字符，剥掉会把 90\% 变成 90；
 * - **verbatim**：代码块里的 \% 是注释符号本身，剥掉会改代码语义；
 * - **反斜杠个数**：判据是「前面连续反斜杠为奇数才算转义」，否则 \\% 会被误判。
 */
export function stripComments(text) {
  const source = typeof text === 'string' ? text : ''
  let out = ''
  let index = 0
  let verbatim = null
  while (index < source.length) {
    const char = source[index]
    if (char === BACKSLASH) {
      const command = readCommandName(source, index)
      if (command === null) { out += char; index += 1; continue }
      if (command.name === 'begin' && verbatim === null) {
        const env = readGroup(source, skipSpaces(source, command.end))
        if (env !== null && /^(?:verbatim\*?|lstlisting|minted|alltt|comment)$/.test(env.content.trim())) {
          verbatim = env.content.trim()
        }
        const stop = env === null ? command.end : env.end
        out += source.slice(index, stop)
        index = stop
        continue
      }
      if (command.name === 'end' && verbatim !== null) {
        const env = readGroup(source, skipSpaces(source, command.end))
        const stop = env === null ? command.end : env.end
        if (env !== null && env.content.trim() === verbatim) verbatim = null
        out += source.slice(index, stop)
        index = stop
        continue
      }
      out += source.slice(index, command.end)
      index = command.end
      continue
    }
    if (char === '%' && verbatim === null && !isEscaped(source, index)) {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    out += char
    index += 1
  }
  return out
}

/**
 * 找主文件：含 \documentclass 或 \documentstyle 的 .tex。
 *
 * 为什么「最长的那份」：实测有的包同时带 main.tex 与一份 early draft / response letter，
 * 两份都有 \documentclass。正文最长的那份才是论文本体。
 * 注释掉的 \documentclass 不算（先去注释再判）。
 */
export function findMainFile(files) {
  const texFiles = (Array.isArray(files) ? files : [])
    .filter(file => file && typeof file.name === 'string' && /.tex$/i.test(file.name) && file.bytes)
  let best = null
  for (const file of texFiles) {
    const text = file.bytes.toString('utf8')
    const stripped = stripComments(text)
    if (!/\\(?:documentclass|documentstyle)/.test(stripped)) continue
    if (best === null || stripped.length > best.score) best = { name: file.name, text, score: stripped.length }
  }
  return best === null ? null : { name: best.name, text: best.text }
}

/** 把 include 目标解析成文件表里的键；找不到返回 null。 */
function resolveInclude(target, from, fileMap) {
  const clean = target.replace(/\\/g, '/').trim()
  if (clean === '') return null
  const directory = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : ''
  const candidates = []
  for (const base of [directory, '']) {
    const relative = base + clean
    candidates.push(relative, relative + '.tex')
  }
  for (const candidate of candidates) {
    const normalized = candidate.replace(/^\.\//, '')
    if (fileMap.has(normalized)) return normalized
  }
  return null
}

/**
 * 递归展开 \input / \include / \subfile。
 *
 * 找不到的目标**原样保留**：\input{missing} 留在正文里至少还能被统计到，
 * 换成空串就等于把「这里少了一节」这件事抹掉了。环按 visited 集合断开。
 */
export function expandIncludes(main, fileMap, { maxDepth = MAX_INCLUDE_DEPTH } = {}) {
  const missing = []
  let found = 0
  const visited = new Set([main.name])
  const pattern = /\\(?:input|include|subfile)\s*\{([^}]*)\}/g
  const expand = (name, text, depth) => {
    if (depth > maxDepth) return text
    return text.replace(pattern, (whole, target) => {
      const resolved = resolveInclude(target, name, fileMap)
      if (resolved === null) { missing.push(target.trim()); return whole }
      if (visited.has(resolved)) return ''
      visited.add(resolved)
      found += 1
      return expand(resolved, fileMap.get(resolved), depth + 1)
    })
  }
  return { name: main.name, text: expand(main.name, main.text, 0), includes: { found, missing } }
}

/**
 * 收集自定义宏与环境定义，并记下它们在文本里的区间（供 {@link removeSpans} 删除）。
 *
 * 只认四种声明：\newcommand / \renewcommand / \providecommand / \DeclareMathOperator，
 * 外加零参数的 \def 与 \newenvironment（后者只记名字，不展开）。
 *
 * 带默认值（\newcommand{\x}[2][d]{...}）的宏**不记进宏表**：它的参数个数依赖调用方，
 * 第 1 批不做这套语义 —— 记进去只会按错误的位置替换参数。
 */
/**
 * 把 \bibliography{name} 就地换成同目录下 name.bbl 的内容。
 *
 * 为什么值得做：.bbl 是 bibtex 已经排版好的参考文献（含条目顺序与编号），比我们从
 * \bibitem 硬啃 \bibliography 可靠得多；40 篇抽样里 8 篇带 bbl。没有 bbl 时不报错，
 * 只把缺的那个名字记进 missing —— 上层据此知道这篇的参考文献只能靠 MinerU。
 */
export function inlineBibliography(text, fileMap, { from = '' } = {}) {
  const source = typeof text === 'string' ? text : ''
  const missing = []
  let inlined = 0
  const pattern = /\\bibliography\s*\{([^}]*)\}/g
  const result = source.replace(pattern, (whole, names) => {
    const parts = []
    for (const name of String(names).split(',').map(value => value.trim()).filter(value => value !== '')) {
      const resolved = resolveInclude(name + '.bbl', from, fileMap) ?? resolveInclude(name, from, fileMap)
      if (resolved === null) { missing.push(name); continue }
      parts.push(fileMap.get(resolved))
      inlined += 1
    }
    return parts.length === 0 ? '' : parts.join('\n')
  })
  return { text: result, inlined, missing }
}

export function collectMacros(text) {
  const source = typeof text === 'string' ? text : ''
  const macros = new Map()
  const environments = new Map()
  const spans = []

  const newCommand = /\\(?:(re)?newcommand|providecommand)\*?\s*/g
  let match
  while ((match = newCommand.exec(source)) !== null) {
    let cursor = match.index + match[0].length
    let name = ''
    if (source[cursor] === '{') {
      const group = readGroup(source, cursor)
      if (group === null) continue
      const command = readCommandName(group.content.trim(), 0)
      if (command === null) continue
      name = command.name
      cursor = group.end
    } else {
      const command = readCommandName(source, cursor)
      if (command === null) continue
      name = command.name
      cursor = command.end
    }
    cursor = skipSpaces(source, cursor)
    let argc = 0
    const argcGroup = readOptional(source, cursor)
    if (argcGroup !== null) {
      argc = Number.parseInt(argcGroup.content.trim(), 10)
      if (!Number.isInteger(argc) || argc < 0) argc = 0
      cursor = argcGroup.end
    }
    cursor = skipSpaces(source, cursor)
    const defaultGroup = argc > 0 ? readOptional(source, cursor) : null
    if (defaultGroup !== null) cursor = defaultGroup.end
    cursor = skipSpaces(source, cursor)
    const body = readGroup(source, cursor)
    if (body === null) continue
    spans.push({ start: match.index, end: body.end })
    // 带默认值的宏不进表（见注释）；仍要删定义，所以 span 已经记下。
    if (defaultGroup === null && !macros.has(name)) {
      macros.set(name, { argc, body: body.content })
    }
  }

  const mathOperator = /\\DeclareMathOperator\*?\s*/g
  while ((match = mathOperator.exec(source)) !== null) {
    let cursor = skipSpaces(source, match.index + match[0].length)
    const nameGroup = readGroup(source, cursor)
    if (nameGroup === null) continue
    const command = readCommandName(nameGroup.content.trim(), 0)
    cursor = skipSpaces(source, nameGroup.end)
    const body = readGroup(source, cursor)
    if (command === null || body === null) continue
    spans.push({ start: match.index, end: body.end })
    if (!macros.has(command.name)) {
      macros.set(command.name, { argc: 0, body: '\\operatorname{' + body.content + '}' })
    }
  }

  // 零参数 \def：\def\foo{...}。带参数的 \def 形态（\def\foo#1{...}）不认，
  // 定义与调用都原样留着 —— 不认识的东西宁可保留，也不要按错误位置替换。
  const plainDef = /\\def\s*\\([a-zA-Z@]+)\s*\{/g
  while ((match = plainDef.exec(source)) !== null) {
    const bodyStart = source.indexOf('{', match.index + match[0].length - 1)
    const body = readGroup(source, bodyStart)
    if (body === null) continue
    spans.push({ start: match.index, end: body.end })
    if (!macros.has(match[1])) macros.set(match[1], { argc: 0, body: body.content })
  }

  const newEnvironment = /\\(?:(re)?newenvironment)\*?\s*/g
  while ((match = newEnvironment.exec(source)) !== null) {
    let cursor = skipSpaces(source, match.index + match[0].length)
    const nameGroup = readGroup(source, cursor)
    if (nameGroup === null) continue
    cursor = skipSpaces(source, nameGroup.end)
    const argcGroup = readOptional(source, cursor)
    if (argcGroup !== null) cursor = skipSpaces(source, argcGroup.end)
    const defaultGroup = readOptional(source, cursor)
    if (defaultGroup !== null) cursor = skipSpaces(source, defaultGroup.end)
    const begin = readGroup(source, cursor)
    if (begin === null) continue
    const end = readGroup(source, skipSpaces(source, begin.end))
    if (end === null) continue
    spans.push({ start: match.index, end: end.end })
    if (!environments.has(nameGroup.content.trim())) {
      environments.set(nameGroup.content.trim(), { begin: begin.content, end: end.content })
    }
  }

  spans.sort((left, right) => left.start - right.start)
  return { macros, environments, spans }
}

/** 按区间删除文本（区间允许重叠：先到的赢）。 */
export function removeSpans(text, spans) {
  const source = typeof text === 'string' ? text : ''
  if (!Array.isArray(spans) || spans.length === 0) return source
  let out = ''
  let cursor = 0
  for (const span of spans) {
    if (!(span.end > span.start) || span.start < cursor) continue
    out += source.slice(cursor, span.start)
    cursor = span.end
  }
  return out + source.slice(cursor)
}

/** 把宏体里的 #1..#9 换成实参；## 是字面井号，先占位再还原。 */
function applyArguments(body, args) {
  const PLACEHOLDER = '\u0001'
  return body
    .split('##').join(PLACEHOLDER)
    .replace(/#([1-9])/g, (whole, digit) => {
      const value = args[Number(digit) - 1]
      return value === undefined ? whole : value
    })
    .split(PLACEHOLDER).join('#')
}

/**
 * 单趟展开：扫描全文，遇到宏调用就取参数、替换宏体、递归展开结果。
 *
 * 单趟而不是「每个宏做一次全文 replace」：实测 GPT-3 的包有 3713 条宏定义、正文 281KB，
 * 逐宏全量替换是 O(宏数 × 正文长度)，几千万次字符扫描；单趟是 O(正文长度 × 嵌套深度)。
 *
 * 🔴 `budget` 是**跨所有递归层共享的一个计量器**（`{ used }`），不是每层各记各的：
 * 宽度爆炸发生在同一趟里，分层各算各的预算等于没算 —— 每层都觉得自己还没超。
 * 一旦越过上限就立刻返回 `overflow: true`，调用方不再继续递归，也不再往 `out` 里追加。
 */
function expandOnce(text, macros, depth, budget) {
  if (budget.used > budget.limit) return { text: '', count: 0, unresolved: 0, overflow: true }
  let out = ''
  let index = 0
  let count = 0
  let unresolved = 0
  while (index < text.length) {
    if (text[index] !== BACKSLASH) {
      // 普通字符是绝大多数：整段切片而不是逐字符追加（逐字符在几十 MB 的中间产物上
      // 会把一次展开拖到秒级），预算也按这一段的长度一次记清。
      // 只要一个可判定的上界，不必精确到字节：Buffer.byteLength 会把 O(n) 扫描变成 O(n) 次编码。
      const next = text.indexOf(BACKSLASH, index)
      const end = next === -1 ? text.length : next
      budget.used += end - index
      out += text.slice(index, end)
      index = end
      continue
    }
    const command = readCommandName(text, index)
    if (command === null) {
      budget.used += 1
      out += text[index]
      index += 1
      continue
    }
    const macro = macros.get(command.name)
    if (macro === undefined) {
      const piece = text.slice(index, command.end)
      budget.used += piece.length
      out += piece
      index = command.end
      continue
    }
    let cursor = command.end
    const args = []
    let complete = true
    for (let position = 0; position < macro.argc; position += 1) {
      cursor = skipSpaces(text, cursor)
      const group = readGroup(text, cursor)
      if (group === null) { complete = false; break }
      args.push(group.content)
      cursor = group.end
    }
    if (!complete) {
      // 参数不齐：原样保留调用，计入 unresolved。宁可留着让人看见，也不要替换成半截内容。
      unresolved += 1
      const piece = text.slice(index, command.end)
      budget.used += piece.length
      out += piece
      index = command.end
      continue
    }
    const body = applyArguments(macro.body, args)
    count += 1
    if (depth > 0) {
      const nested = expandOnce(body, macros, depth - 1, budget)
      // 内层已经越界：把结论原样往上传，本层不再继续扫。
      if (nested.overflow) return { text: '', count, unresolved, overflow: true }
      out += nested.text
    } else {
      // 深度用尽：直接取宏体 —— 宽度就是在这里放大的，所以这一笔也要记账。
      budget.used += body.length
      out += body
    }
    index = cursor
  }
  return { text: out, count, unresolved, overflow: budget.used > budget.limit }
}

/**
 * 展开宏调用，多轮直到不再变化。
 *
 * 多轮是必要的：\newcommand{\a}{\b} 与 \newcommand{\b}{x} 的收集顺序不定，
 * 一轮下来 \a 可能展开成 \b 而不是 x。
 */
export function expandMacros(text, macros, { maxRounds = MAX_EXPAND_ROUNDS, maxDepth = MAX_EXPAND_DEPTH, maxBytes = MAX_EXPAND_BYTES } = {}) {
  const source = typeof text === 'string' ? text : ''
  if (!(macros instanceof Map) || macros.size === 0) return { text: source, expanded: 0, unresolved: 0, overflow: false }
  let current = source
  let expanded = 0
  let unresolved = 0
  // 预算按**整次展开**计，不是每轮清零：12 轮各涨一点与一轮涨满，读者看到的是同一个结果。
  const budget = { used: 0, limit: maxBytes }
  for (let round = 0; round < maxRounds; round += 1) {
    const result = expandOnce(current, macros, maxDepth, budget)
    expanded += result.count
    unresolved = result.unresolved
    if (result.overflow) return { text: current, expanded, unresolved, overflow: true }
    if (result.count === 0) { current = result.text; break }
    current = result.text
  }
  return { text: current, expanded, unresolved, overflow: budget.used > budget.limit }
}

/**
 * 切出 document 环境内的正文与 preamble。
 *
 * 没有 \begin{document} 时（老式 \documentstyle 写法仍会有它；真没有说明包不完整）
 * 全文都当正文 —— 少切一刀比切错一刀安全。
 */
export function extractBody(text) {
  const source = typeof text === 'string' ? text : ''
  const begin = /\\begin\s*\{document\}/.exec(source)
  if (begin === null) return { preamble: source, body: source, hasDocumentEnv: false }
  const start = begin.index + begin[0].length
  const end = /\\end\s*\{document\}/.exec(source.slice(start))
  const stop = end === null ? source.length : start + end.index
  return { preamble: source.slice(0, begin.index), body: source.slice(start, stop), hasDocumentEnv: true }
}

/**
 * 绘图类环境（TikZ / pgfplots / pstricks）整段剥掉，**只为统计口径服务**。
 *
 * 这些环境里的内容本来就不进正文（切块层把它们整体跳过），但 \node、\draw、
 * \pgfmathtruncatemacro 会按绘图点数计进「不认识的命令」—— 实测一篇论文里
 * mix 出现 228 次、node 224 次，把 16.06% 的未知率全算在正文头上，而正文里一个都没有。
 * 这种污染会让本该通过的论文被判 macros 降级。
 */
const DRAWING_ENVIRONMENTS = ['tikzpicture', 'pgfpicture', 'pspicture', 'axis', 'tikzcd', 'circuitikz', 'pgfonlayer']

function stripDrawingEnvironments(text) {
  let output = text
  for (const name of DRAWING_ENVIRONMENTS) {
    const pattern = new RegExp('\\\\begin\\{' + name + '\\}[\\s\\S]*?\\\\end\\{' + name + '\\}', 'g')
    // 同名环境嵌套：反复剥到不再变化。
    for (let round = 0; round < 4; round += 1) {
      const next = output.replace(pattern, ' ')
      if (next === output) break
      output = next
    }
  }
  return output
}

/**
 * 统计命令总数与「不认识」的数量。
 *
 * 只统计**展开之后**还剩下的命令：展开掉的宏不算未知。这个比值是 macros 这条判定唯一的输入。
 */
export function documentStats(text) {
  const source = stripDrawingEnvironments(typeof text === 'string' ? text : '')
  const top = new Map()
  let total = 0
  let unknown = 0
  let index = 0
  while (index < source.length) {
    if (source[index] !== BACKSLASH) { index += 1; continue }
    const command = readCommandName(source, index)
    if (command === null) { index += 1; continue }
    total += 1
    // 单字符命令（\%、\\、\,）一律算认识：它们是转义或间距，没有语义可判。
    const known = command.name.length === 1 || KNOWN_COMMANDS.has(command.name)
    if (!known) {
      unknown += 1
      top.set(command.name, (top.get(command.name) ?? 0) + 1)
    }
    index = command.end
  }
  return {
    total,
    unknown,
    ratio: total === 0 ? 0 : unknown / total,
    top: [...top.entries()].sort((left, right) => right[1] - left[1]).slice(0, 10).map(([name, count]) => ({ name, count })),
  }
}

/** 从主文件里读 documentclass 名（article / IEEEtran / 自研类）。取不到给空串。 */
export function documentClassOf(text) {
  const match = /\\(?:documentclass|documentstyle)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/.exec(String(text ?? ''))
  return match === null ? '' : match[1].trim()
}

/**
 * 预处理一份源码包，给出「能不能用」的结论。
 *
 * 判定顺序与原因码一一对应，**任何一条不通过都返回 degraded**，调用方据此整篇退回 MinerU：
 *   no-main   没有含 \documentclass 的主文件（1990 年代 LaTeX 2.09 的包、残缺包）
 *   pdf-only  正文不足 200 字符，或通篇只有 \includepdf（Adam 那篇）
 *   macros    展开后仍有超过 8% 的命令不认识
 *
 * @param {{files: Array<{name: string, bytes: Buffer}>}} input
 */
export function prepareDocument({ files } = {}) {
  const list = Array.isArray(files) ? files : []
  const main = findMainFile(list)
  if (main === null) {
    return { state: 'degraded', reason: DEGRADE_REASON.NO_MAIN, detail: '源码包里没有含 documentclass 的主文件' }
  }
  const fileMap = new Map()
  for (const file of list) {
    if (file && typeof file.name === 'string' && file.bytes) fileMap.set(file.name, file.bytes.toString('utf8'))
  }
  fileMap.set(main.name, main.text)

  const included = expandIncludes(main, fileMap)
  const bibliography = inlineBibliography(included.text, fileMap, { from: main.name })
  const uncommented = stripComments(bibliography.text)
  const collected = collectMacros(uncommented)
  const withoutDefinitions = removeSpans(uncommented, collected.spans)
  const expanded = expandMacros(withoutDefinitions, collected.macros)
  // 🔴 展开越界就整篇退回 OCR，不拿半截正文继续跑：
  // 越界意味着这个包的宏体系不是线性展开的，继续下去只会产出被截断的正文，
  // 而截断点可能落在 \begin{equation} 中间，下游块对齐会把它拼成畸形块。
  if (expanded.overflow) {
    return {
      state: 'degraded',
      reason: DEGRADE_REASON.MACROS,
      detail: `宏展开超出 ${MAX_EXPAND_BYTES} 字节上限，这个包的宏体系无法安全展开`,
      mainFile: main.name,
      macros: collected.macros.size,
    }
  }
  const parts = extractBody(expanded.text)
  const stats = documentStats(parts.body)
  const documentClass = documentClassOf(parts.preamble)

  if (parts.body.length < MIN_BODY_CHARS) {
    return {
      state: 'degraded', reason: DEGRADE_REASON.PDF_ONLY,
      detail: '源码正文不足 ' + MIN_BODY_CHARS + ' 字符',
      mainFile: main.name, bodyChars: parts.body.length, documentClass, stats,
    }
  }
  if (/\\includepdf/.test(expanded.text)) {
    return {
      state: 'degraded', reason: DEGRADE_REASON.PDF_ONLY,
      detail: '源码用 includepdf 拼页，正文不在源码里',
      mainFile: main.name, bodyChars: parts.body.length, documentClass, stats,
    }
  }
  if (stats.ratio > MAX_UNKNOWN_RATIO) {
    return {
      state: 'degraded', reason: DEGRADE_REASON.MACROS,
      detail: '未知命令占 ' + (stats.ratio * 100).toFixed(1) + '%（上限 ' + (MAX_UNKNOWN_RATIO * 100) + '%）',
      mainFile: main.name, bodyChars: parts.body.length, documentClass, stats,
    }
  }

  return {
    state: 'ready',
    mainFile: main.name,
    documentClass,
    hasDocumentEnv: parts.hasDocumentEnv,
    preamble: parts.preamble,
    body: parts.body,
    text: expanded.text,
    bodyChars: parts.body.length,
    macros: collected.macros.size,
    environments: collected.environments.size,
    includes: included.includes,
    bibliography: { inlined: bibliography.inlined, missing: bibliography.missing },
    stats,
    expandedCalls: expanded.expanded,
    unresolvedCalls: expanded.unresolved,
  }
}

/** 导出阈值，供测试与文档引用（避免测试里抄死字面量）。 */
