// lib/export.js —— 导出层：把一篇论文的块、译文、划线与边注变成**自包含**的离线产物。
//
// 五个纯函数，零 IO、零路由：调用方负责把图片读成 `assets` 映射、把划线与边注解析成
// resolveMarks / resolveThreads 的产物，本模块只负责拼字符串。这样导出逻辑能脱开文件系统
// 测试，也不会把「读图失败」伪装成「导出成功」。
//
// 🔴 自包含是硬约束：产物里不允许出现指向外部的 src/href。正文里本来就有的 http(s) 链接
// 原样保留（那是用户的内容，不是我们引入的依赖），除此之外图片一律内联成 data: URI。
//
// 🔴 转义是安全边界：标题、正文、笔记、引用元数据全部来自用户或第三方 PDF，
// 一律经 {@link escapeHtml} / {@link escapeMarkdownText} 出门，绝不让 <script> 落地成标记。
//
// 🔴 表格**原样保留 Markdown 源**；公式渲染成 **MathML**（KaTeX 的 `output: 'mathml'`）。
// 这条路径同时满足「真单文件」（不需要 KaTeX 的 CSS 与字体）与「公式真的排出来」——
// 浏览器原生支持 MathML。取不到 katex 时退回「公式源码原样保留」的旧形态，不抛错。
// 本模块不实现 Markdown 解析器：表格仍交给阅读端自己渲染，两边口径不会分叉。

import { createRequire } from 'node:module'
import { codeSource } from './code-source.js'
import { plainInlineText } from './inline-html.js'
import { tableShapeOf, tableToGfm } from './table-gfm.js'
import { headingTitle, mathMarkdown } from './blocks.js'

/**
 * 缺图时的占位句。导出**绝不**因为少一张图就失败 —— 缺图退化成一句可见的说明，
 * 而不是一个指向外部（或指向调用方机器）的破链。
 */
const MISSING_IMAGE_LABEL = '图片缺失'

/**
 * 公式渲染用的 KaTeX，**取不到就是 null**。
 *
 * 🔴 用 `output: 'mathml'`：产出是纯 MathML，浏览器原生排版，**不需要 KaTeX 的 CSS 与字体**。
 * 这正是「真单文件、不发外部资源」与「公式好看」能同时成立的那条路 —— 换成 KaTeX 的 HTML
 * 输出就要连字体一起内联（数 MB），而那份取舍此前已经明确选了单文件。
 *
 * 取不到（宿主没有这个包、或加载抛错）时返回 null，导出退回「公式源码原样保留」的旧形态：
 * 少一次排版不该让整份导出失败。
 */
let katexModule = null
let katexResolved = false
function katex() {
  if (katexResolved) return katexModule
  katexResolved = true
  try {
    katexModule = createRequire(import.meta.url)('katex')
  } catch {
    katexModule = null
  }
  return katexModule
}

/** 公式渲染的公共选项：失败不抛（KaTeX 会给出带错误标注的 span），不让单条公式毁掉导出。 */
const KATEX_OPTIONS = { output: 'mathml', throwOnError: false, strict: 'ignore' }

/**
 * 一段 TeX → MathML 的 HTML 片段；渲染不了时返回空串（调用方据此退回源码）。
 *
 * @param {string} tex 公式源码，不含定界符
 * @param {boolean} display 是否行间公式
 * @returns {string}
 */
function mathHtml(tex, display) {
  const source = stringOf(tex).trim()
  if (source === '') return ''
  const katexLib = katex()
  if (katexLib === null || typeof katexLib.renderToString !== 'function') return ''
  try {
    return katexLib.renderToString(source, { ...KATEX_OPTIONS, displayMode: display === true })
  } catch {
    return ''
  }
}

/**
 * 正文里的行内公式（`$…$` / `\\(…\\)`）就地渲染成 MathML，其余文字照旧转义。
 *
 * 🔴 先切公式再转义**文字段**：整串先 escapeHtml 会把公式里的 `<` 变成实体，KaTeX 就读不懂了；
 * 反过来先渲染公式再整体转义，又会把 KaTeX 产出的标签转成文字。所以两侧各走各的出口。
 *
 * @param {unknown} value 已折过行内标签的正文
 * @returns {string} 可直接进 HTML 的片段
 */
function inlineMathHtml(value) {
  const text = stringOf(value)
  if (text === '') return escapeHtml(text)
  // 🔴 两条边界都是必需的，缺一条就会把货币当公式（实测 `It costs $5 and $10.`）：
  //   · 开 `$` 后禁空白 —— 排除 Markdown 里「$ 5」这种写法；
  //   · 闭 `$` 前禁空白 —— 这一条是货币的真正闸门：`$5 and $` 的闭标记前是空格，
  //     而真公式 `$x + 1$` 的闭标记前是公式字符。KaTeX 的 auto-render 用的就是这两条。
  // 行间公式（`$$`）不受影响：它本来就允许跨行与空格。
  const pattern = /(?<!\\)(?:\$\$([\s\S]*?)(?<!\\)\$\$|\$(?![\s$])([^$\n]*?[^\\\s$])(?<!\\)\$(?!\d))/g
  let output = ''
  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const katexLib = katex()
    if (katexLib === null) return escapeHtml(text)
    output += escapeHtml(text.slice(cursor, match.index))
    const tex = match[1] !== undefined ? match[1] : match[2]
    const display = match[1] !== undefined
    output += mathHtml(tex, display) || escapeHtml(match[0])
    cursor = match.index + match[0].length
  }
  return output + escapeHtml(text.slice(cursor))
}

/** 扩展名 → MIME。assets 条目没给合法 mime 时按它兜底。 */
const MIME_BY_EXTENSION = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  avif: 'image/avif',
  tif: 'image/tiff',
  tiff: 'image/tiff',
}

/** 合法的 `type/subtype`；不匹配就走扩展名表，再兜底成二进制流。 */
const MIME_PATTERN = /^[a-z]+\/[a-z0-9.+-]+$/i

/** 从路径尾部取扩展名；没有扩展名时返回空串。 */
const EXTENSION = /\.([a-z0-9]+)$/i

/** 划线锚点的两个「对不上」档，与 reader-store.js 的 anchor 口径逐字一致。 */
const STALE_ANCHOR = 'stale'
const ORPHAN_ANCHOR = 'orphan'

/**
 * 导出页的内联样式。
 *
 * 🔴 **不引任何外部资源**：没有 <link>、没有 CDN 的 KaTeX、没有网络字体。公式因此只以
 * Markdown 源的形式呈现（`$$…$$` / `$…$`），能不能渲染成数学排版由阅读端决定 ——
 * 这是「真单文件」与「公式好看」之间必须做的一次取舍，用户裁定选了前者。
 * 但样式本身**不依赖网络**：字体只用系统栈。
 */
const EXPORT_STYLE = `
:root { color-scheme: light }
* { box-sizing: border-box }
body { margin: 0; padding: 32px 20px; background: #f6f7f8; color: #1b1d20;
  font: 15px/1.75 -apple-system, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif }
.paper-page { max-width: 820px; margin: 0 auto; padding: 32px 36px; background: #fff;
  border: 1px solid #dfe3e8; border-radius: 12px }
.paper-title { margin: 0 0 6px; font-size: 24px; line-height: 1.35 }
.paper-meta { margin: 0 0 22px; color: #747b86; font-size: 13px; word-break: break-all }
.paper-block { margin: 0 0 14px }
.paper-block h3, .paper-block h4 { line-height: 1.4 }
.paper-source { margin: 6px 0 0; padding: 8px 12px; border-left: 3px solid #dfe3e8;
  background: #fafbfc; color: #4a5058; font-size: 14px; white-space: pre-wrap }
.paper-math { overflow-x: auto; text-align: center }
/* 公式是浏览器原生排的 MathML，KaTeX 的 CSS / 字体一概不需要（见 mathHtml 的说明）。
   行内的让它跟基线走，行间的居中并允许横向滚动，长公式不会把整页撑破。 */
.katex { font-size: 1em }
.katex math { font-family: "Latin Modern Math", "STIX Two Math", "Cambria Math", serif }
.paper-math .katex { display: block }
.katex-error { color: #b42318; font-family: ui-monospace, monospace; font-size: 0.9em; }
.paper-figure { margin: 0 0 16px; text-align: center }
.paper-figure img { max-width: 100% }
.paper-figure figcaption { margin-top: 6px; color: #747b86; font-size: 13px }
.paper-missing { margin: 0; padding: 6px 10px; border: 1px dashed #dfe3e8; border-radius: 8px;
  color: #747b86; font-size: 13px }
.paper-footnote { margin: 6px 0 0; color: #747b86; font-size: 13px }
.paper-section { margin-top: 34px; padding-top: 18px; border-top: 1px solid #dfe3e8 }
.paper-section h3 { margin: 0 0 12px; font-size: 17px }
.paper-pages img { display: block; max-width: 100%; margin: 0 auto }
.paper-outline { margin: 0; padding: 12px 14px; background: #fafbfc; border: 1px solid #dfe3e8;
  border-radius: 8px; font-size: 13px; line-height: 1.6; white-space: pre-wrap }
.paper-note { margin: 0 0 16px; padding: 10px 14px; background: #fafbfc;
  border: 1px solid #dfe3e8; border-radius: 8px }
.paper-note h4 { margin: 0 0 6px; font-size: 14px }
.paper-note blockquote { margin: 6px 0; padding-left: 10px; border-left: 3px solid #dfe3e8;
  color: #4a5058 }
.paper-note p { margin: 6px 0 }
.paper-flag { color: #d92d20; font-size: 12px }
.paper-foot { margin-top: 28px; padding-top: 12px; border-top: 1px solid #dfe3e8;
  color: #747b86; font-size: 12px }
`

/** 取字符串字段；非字符串（含 null / 数字 / undefined）一律按空串处理，不隐式转换。 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

/** 折成单行：标题、文件名进的是标题行，换行会把一行劈成两行。 */
function singleLine(value) {
  return stringOf(value).replace(/\s+/g, ' ').trim()
}

/**
 * HTML 文本/属性转义。五个字符都要转：
 * - `&` 必须**先**转，否则后面转出来的实体里的 `&` 会被再转一次；
 * - `<` / `>` 挡住标签注入（<script> 这类）；
 * - `"` / `'` 挡住属性逃逸（alt 里回填用户文本时）。
 */
function escapeHtml(value) {
  return stringOf(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Markdown 文本转义：反斜杠化 `\`，把 `<` / `>` 转成 HTML 实体，再把**每行行首**的
 * Markdown 标记字符转义掉。
 *
 * 🔴 `<` / `>` 走实体而不是反斜杠：`&lt;` 在任何 Markdown 渲染器里都渲染回 `<`，
 * 所以「a < b」照旧读得通，而 `<script>` 这类原始 HTML 再也不会被允许原始 HTML 的渲染器执行。
 * 这是「可读」与「不可执行」两条要求同时满足的唯一写法。
 *
 * 行首的 `#` / `>` / `-` / ````` ` 若不转义，读端会把它当成结构而不是内容。
 * `&` 不转：单独转 `<` 不会破坏已有实体（`&amp;` 转完还是 `&amp;`）。
 */
function escapeMarkdownText(value) {
  return stringOf(value)
    .replace(/\\/g, '\\\\')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .split('\n')
    .map(line => line.replace(/^(\s*)([#>+\-*`~|])/, '$1\\$2'))
    .join('\n')
}

/** 论文标题：显式 title → PDF 主名 → 文档 id 前 8 位 → 兜底文案。永远不返回空串。 */
function titleOf(input) {
  const explicit = singleLine(input?.title)
  if (explicit !== '') return explicit
  const pdfName = singleLine(input?.document?.pdfName)
  if (pdfName !== '') return pdfName.replace(/\.pdf$/i, '') || pdfName
  const id = stringOf(input?.document?.id)
  return id === '' ? '论文导出' : id.slice(0, 8)
}

// ---- 资源内联 ----

/** 按扩展名兜底 MIME；assets 给了合法 mime 就用它。 */
function mimeOf(mime, path) {
  const declared = stringOf(mime).trim()
  if (MIME_PATTERN.test(declared)) return declared
  const extension = EXTENSION.exec(stringOf(path))
  return extension === null ? 'application/octet-stream' : (MIME_BY_EXTENSION[extension[1].toLowerCase()] ?? 'application/octet-stream')
}

/**
 * assets 的候选键。
 *
 * 🔴 键的形状**由调用方决定**，这里只做归一：块里的 `imagePath` 是相对 `analysis/` 的
 * 相对路径（实测含 `images/xxx.jpg` 与反斜杠两种写法），而调用方可能按
 * 「文档 id / 相对路径」组织映射。逐个候选试取，取不到就返回空 —— 缺图不抛，退化成占位句。
 */
function assetKeyCandidates(relativePath, documentId) {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '')
  const keys = [relativePath, normalized]
  if (documentId !== '') keys.push(`${documentId}/${normalized}`)
  return [...new Set(keys)]
}

/** 取 assets 条目；形状不对（没有非空 base64）一律当缺失。 */
function assetEntryFor(relativePath, assets, documentId) {
  if (assets === null || typeof assets !== 'object' || Array.isArray(assets)) return null
  for (const key of assetKeyCandidates(relativePath, documentId)) {
    const entry = assets[key]
    if (entry !== null && typeof entry === 'object' && stringOf(entry.base64) !== '') return entry
  }
  return null
}

/**
 * base64 只认 base64 字符。
 *
 * 🔴 它最终被拼进 `<img src="data:...;base64,XXX">` 的**属性值**里，而属性是用双引号包的：
 * 一个 `"` 就能闭合属性、再写任意属性（实测 `base64: 'AAAA" onerror="alert(1)'` 直接落进
 * HTML）。`mimeOf` 早有 `MIME_PATTERN` 白名单挡住的正是同一类逃逸，base64 这一半漏了。
 *
 * 正常路径的 base64 由调用方从磁盘字节生成、用户不可控，所以这是**纵深防御**缺口而不是
 * 可利用的 XSS；但导出是个纯函数，任何调用方塞进来的字符串都该被当成不可信。
 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/

/** 相对路径 → `data:` URI；缺图或 base64 不是 base64 时返回空串（调用方据此退化成占位句）。 */
function dataUriFor(relativePath, context) {
  const entry = assetEntryFor(relativePath, context.assets, context.documentId)
  if (entry === null) return ''
  const base64 = stringOf(entry.base64).trim()
  // 去掉换行只是为了宽容分行的 base64（MIME 换行是合法的），换行本身不能进属性。
  const compact = base64.replace(/\s+/g, '')
  if (!BASE64_PATTERN.test(compact)) return ''
  return `data:${mimeOf(entry.mime, relativePath)};base64,${compact}`
}

/**
 * 原页图的候选键。
 *
 * 🔴 **这是本模块唯一一处「猜」**：page-image.js 把原页图渲染到 `<cacheDir>/pages/<内容标识>/
 * <页码>@<宽度>.<格式>`，那是**磁盘缓存路径**，不是资产相对路径；而 input 的冻结接口里只有
 * `assets` 这一个图片入口，没有单独的原页图字段。所以这里按最自然的相对键试取
 * （`pages/<页码>.<ext>` 与 `page-<页码>.<ext>`），取不到就整节不出现 —— 不抛、不编造。
 * 调用方若要保证原页图内联，把 assets 的键做成这两类即可。
 */
const PAGE_IMAGE_KEYS = [page => `pages/${page}`, page => `page-${page}`]
const PAGE_IMAGE_EXTENSIONS = ['webp', 'png', 'jpg', 'jpeg', 'gif']

function pageImageUri(page, context) {
  for (const keyOf of PAGE_IMAGE_KEYS) {
    for (const extension of PAGE_IMAGE_EXTENSIONS) {
      const uri = dataUriFor(`${keyOf(page)}.${extension}`, context)
      if (uri !== '') return uri
    }
  }
  return ''
}

// ---- 块 → HTML ----

/**
 * 表格 `<table>` → GFM：实现在 `table-gfm.js`。
 *
 * 抽出去的理由是它现在有**三个**调用方 —— 导出（这里）、阅读器（客户端另有一份独立实现，
 * 靠用例逐条对照）、以及**翻译载荷**（表格正文以前根本没进过管线，只送了 caption）。
 * 三处必须折成同一份文本，否则同一张表在三个地方长得不一样。
 */


/**
 * 译文映射里取一块的译文。
 *
 * 两种形状都认：块数组（`{id, zh}`，与 `<主名>.translation.json` 的 `blocks` 同形）与
 * id → 译文 的普通映射（值可以是字符串，也可以是 `{zh}`）。取不到一律返回空串 ——
 * 没译出来的段落退回原文，不是错误。
 */
function translationTextOf(translation, blockId) {
  if (blockId === '' || translation === null || translation === undefined) return ''
  if (Array.isArray(translation)) {
    for (const entry of translation) {
      if (entry !== null && typeof entry === 'object' && stringOf(entry.id) === blockId) {
        return (stringOf(entry.zh) || stringOf(entry.text)).trim()
      }
    }
    return ''
  }
  if (typeof translation !== 'object') return ''
  const value = translation[blockId]
  if (typeof value === 'string') return value.trim()
  if (value !== null && typeof value === 'object') return (stringOf(value.zh) || stringOf(value.text)).trim()
  return ''
}

/**
 * 一块的正文：要放进 HTML 的 Markdown 源 + 它该怎么被包。
 *
 * - `math` —— 本体是 `math.tex`（blocks.js 已剥掉外层 `$$` 与 `\\tag`），这里重新包回 `$$`，
 *   交出去的是**公式源**而不是渲染结果；tex 缺失（只可能是手工构造的块）退回原文；
 * - `table` —— `html` 转 GFM；转不出来退回原文，**不把 <table> 标签当正文**；
 * - `code` —— `html` 补围栏；补不出来退回原文；
 * - 其余 —— 译文非空用译文，否则原文。
 *
 * @returns {{markdown: string, raw: boolean, math: boolean}} `raw` 为真表示这一串**不是**
 *   Markdown（原文、图注），要按纯文本放进 <pre>；否则原样（已转义）放进元素体。
 */
function bodyMarkdownOf(block, zh) {
  const type = stringOf(block?.type)
  if (type === 'heading' && typeof block?.displayTitle === 'string') return { markdown: headingTitle(block), raw: false, math: false }
  const sourceText = plainInlineText(stringOf(block?.sourceText)).trim()
  if (type === 'math') {
    // 序列化只有一处（blocks.js 的 mathMarkdown）：只包一层 $$、编号 \tag{n} 要放回去。
    const markdown = mathMarkdown(block)
    return markdown === '' ? { markdown: sourceText, raw: true, math: false } : { markdown, raw: false, math: true }
  }
  if (type === 'table') {
    // 🔴 表格译文要用译文，不是永远用原文。
    //
    // `bodyMarkdownOf` 的其余分支都认 `zh`（段落那句 `zh !== '' ? zh : sourceText`），
    // 只有 table / code 两支绕过了它 —— 而表格译文里装的是**整张 GFM 表**（表头 + 表体，
    // 由 `tableToGfm` 产出、`translatable-text.js` 的 `tableBodyOf` 校验过的同一份），
    // 不是空字符串。实测：`zh = "Table 1: Results\n\n| 模型 | 召回率 |…"`，导出产物仍是 `"| Model | Recall |…"`。
    //
    // 后果是「阅读器里看得到译文、导出 HTML 里只有原文」，与 D93 的「导出与阅读器同一口径」相悖。
    // 只有 `zh` 里确实是一张表时才采信：译文缺失或形状不对时退回原文，
    // 宁可导出原文表格，也不把一段半成品当表格塞进去。
    // `zh` 已经是 GFM（不是 HTML），所以判形状要用 `tableShapeOf`，
    // 不能再走 `tableToGfm`（它只认 HTML，喂 GFM 会得到空串）。
    const translated = stringOf(zh).trim()
    // 🔴 题注不能丢：`sourceText` 对表格而言就是题注（`blocks.js` 的 `table_caption`），
    // 而表格的编号与标题全在里面。只回表体时，导出里每张表都没有「Table 1: …」，
    // 与正文里「见表 1」的引用对不上 —— 实测这条在真实链路上成立，不是构造入参。
    //
    // 🔴 但**不能无条件再拼一次题注**：`translatable-text.js` 送译的载荷本来就是
    // 「题注 + 空行 + GFM 表」，所以 `zh` 里已经带了题注（而且是**译过的**题注）。
    // 再拼一次 `sourceText` 会得到「Table 1: Ablation」+「表 1：消融实验」两行题注同屏。
    // 判据：`zh` 里有表结构就整段采信（题注已在其中），否则退回原文表体 + 原文题注。
    const translatedUsable = translated !== '' && tableShapeOf(translated) !== null
    const parts = []
    if (!translatedUsable && sourceText !== '') parts.push(sourceText)
    if (translatedUsable) parts.push(translated)
    else {
      const gfm = tableToGfm(block?.html)
      if (gfm !== '') parts.push(gfm)
      else if (sourceText === '') return { markdown: '', raw: true, math: false }
    }
    // 🔴 footnote **不在这里拼**：blockHtml 末尾已经统一印一次（footnoteOf(block, [body.markdown])），
    // 这里再拼就会印两遍。
    return { markdown: parts.join('\n\n'), raw: false, math: false }
  }
  if (type === 'code') {
    const fenced = codeSource(block?.html)
    // 🔴 `noMath`：代码块里的 `$5 and $10` 是字面文本，不是公式。整块送进 inlineMathHtml
    // 会被当成行内公式渲染成 MathML，代码内容当场被改写 —— 那是比不渲染更坏的错。
    return fenced === '' ? { markdown: sourceText, raw: true, math: false, noMath: true } : { markdown: fenced, raw: false, math: false, noMath: true }
  }
  return { markdown: (zh !== '' ? zh : sourceText).trim(), raw: false, math: false }
}

/**
 * 从 {@link mathMarkdown} 的 `$$…$$` 包装里取回纯 TeX。
 *
 * 工具链只有一处序列化（blocks.js 的 mathMarkdown），所以这里剥的也就只有它包的那一层：
 * 行间公式的定界符与 `\tag{n}` 编号都不该进 KaTeX —— 编号由版式单独摆，`\tag` 会让
 * KaTeX 长出自带的右侧编号，与正文里的「式 (n)」对不上。
 *
 * @param {string} markdown mathMarkdown 的产物
 * @returns {string} 可直接喂 KaTeX 的 TeX
 */
function mathTexOf(markdown) {
  const body = stringOf(markdown)
    .replace(/^\s*\$\$/, '')
    .replace(/\$\$\s*$/, '')
    .trim()
  return stripOuterTag(body)
}

/**
 * 剥掉**公式顶层**的 \`\tag{…}\`，内层的原样保留。
 *
 * 🔴 编号由版式单独摆，\`\tag\` 会让 KaTeX 长出自带的右侧编号，与正文里的「式 (n)」对不上
 * —— 所以要剥。但**只该剥最外层那一个**：\`\text{see \tag{7} in text}\` 里的
 * \`\tag\` 是正文的一部分，KaTeX 会把它正常渲染成「see in text(7)」（实测）。
 * 按正则全局替换会把它一起吃掉，正文变成「see  in text」—— 那是把公式内容改坏了，比多一个编号更糟。
 *
 * 判据是**花括号深度**：深度为 0 时遇到的 \`\tag\` 才算顶层；\`\text{\` 会把深度抬到 1，
 * 里面的 \`\tag\` 因此不会被摘掉。
 *
 * @param {string} tex 已去掉 \`$$\` 定界符的公式体
 * @returns {string} 顶层的编号已摘掉的 TeX
 */
function stripOuterTag(tex) {
  let depth = 0
  for (let index = 0; index < tex.length; index += 1) {
    const char = tex[index]
    if (char === '{') { depth += 1; continue }
    if (char === '}') { depth = Math.max(0, depth - 1); continue }
    // 转义花括号 \`\\{\` / \`\\}\` 是字面符号，不参与深度计数。
    if (char === '\\' && (tex[index + 1] === '{' || tex[index + 1] === '}')) { index += 1; continue }
    if (depth !== 0 || char !== '\\') continue
    if (tex.startsWith('\\tag', index) !== true) continue
    const afterTag = index + 4
    const star = tex[afterTag] === '*' ? 1 : 0
    const open = afterTag + star
    // \`\tag\` 后面必须紧跟（可选的 \`*\` 与）左花括号，否则它不是编号。
    if (tex[open] !== '{') continue
    const close = matchingBrace(tex, open)
    if (close === -1) continue
    return stripOuterTag(tex.slice(0, index) + tex.slice(close + 1))
  }
  return tex
}

/**
 * \`open\` 处的 \`{\` 对应的 \`}\` 下标；不配对时返回 -1。
 *
 * @param {string} tex
 * @param {number} open 左花括号下标
 * @returns {number}
 */
function matchingBrace(tex, open) {
  let depth = 0
  for (let index = open; index < tex.length; index += 1) {
    if (tex[index] === '\\') { index += 1; continue }
    if (tex[index] === '{') depth += 1
    else if (tex[index] === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/** 图块：图内联成 data: URI，缺图退化成一句占位；图注里的行内公式同样渲染，其余文字保持纯文本。 */
function figureHtml(block, context) {
  // 图注同样要先折行内标签：图块里也有 `<sup>`（实测 "Fig. 2<sup>a</sup>"），
  // 直接 escapeHtml 会把标签当**文字**印在导出的产物里。
  const caption = plainInlineText(stringOf(block?.caption).trim()) || plainInlineText(stringOf(block?.sourceText).trim())
  const imagePath = stringOf(block?.imagePath).trim()
  const parts = []
  if (imagePath !== '') {
    const uri = dataUriFor(imagePath, context)
    if (uri === '') parts.push(`<p class="paper-missing">[${MISSING_IMAGE_LABEL}：${escapeHtml(imagePath)}]</p>`)
    else parts.push(`<img src="${uri}" alt="${escapeHtml(caption === '' ? '论文插图' : caption)}">`)
  }
  // 🔴 图注不是 Markdown（星号、下划线保持字面），但里面的 `$…$` 是真公式：
  // 实测 STITCH 的 Figure 2 图注写着 `Thematic Scope $( \sigma _ { t } ) .$`，
  // 整段转义出来读者看到的就是一屏 LaTeX 源码。所以只把公式段换成 MathML。
  if (caption !== '') parts.push(`<figcaption>${inlineMathHtml(caption)}</figcaption>`)
  parts.push(footnoteHtml(footnoteOf(block, [caption])))
  // 空的脚注是空串，不能因此把「什么都没有」的图块留成一个空壳。
  const content = parts.filter(part => part !== '')
  if (content.length === 0) return ''
  return `<figure class="paper-block paper-figure">${content.join('')}</figure>`
}

/**
 * 图表脚注（`table_footnote` / `chart_footnote` / `image_footnote` → `block.footnote`）。
 *
 * caption 与 footnote 是两种东西：caption 是「表 1 各模型的准确率」，footnote 是
 * 「单位为百分点 / * p<0.05」—— 少了它，表里的数字没有单位、星号没有含义。
 * 同一句已经出现在本块正文或题注里就不重复印（MinerU 有时把脚注也塞进 caption）。
 *
 * @param {object} block 块。
 * @param {string[]} shown 本块已经印出去的文字。
 * @returns {string} 要印的脚注；不要印时是空串。
 */
function footnoteOf(block, shown) {
  const footnote = stringOf(block?.footnote).trim()
  if (footnote === '') return ''
  return shown.some(text => text.includes(footnote)) ? '' : footnote
}

/** 脚注段落（转义后放进本块，不再自己判断有没有内容）。 */
function footnoteHtml(footnote) {
  return footnote === '' ? '' : `<p class="paper-footnote">${escapeHtml(footnote)}</p>`
}

/** 单块 → HTML。没有可显示内容的块返回空串（不占位、不留空壳）。 */
function blockHtml(block, zh, context) {
  if (stringOf(block?.type) === 'figure') return figureHtml(block, context)
  const body = bodyMarkdownOf(block, zh)
  if (body.markdown === '') return ''
  const source = escapeHtml(body.markdown)
  if (stringOf(block?.type) === 'heading') {
    // 与阅读器同一套 level 口径：text_level 1 是 h3，其余是 h4（见 outline.js）。
    const tag = block?.level === 1 ? 'h3' : 'h4'
    return `<section class="paper-block"><${tag}>${source}</${tag}></section>`
  }
  const className = body.math ? 'paper-block paper-math' : 'paper-block'
  // 🔴 公式与正文的出口不同：
  //   - 数学块整块是 TeX —— 交给 KaTeX 出 MathML（渲染不了才退回 <pre> 源码）；
  //   - 正文里的 `$…$` 是**行内**公式 —— 由 inlineMathHtml 就地换成 MathML，其余文字照常转义。
  // 两条都必须先切公式再转义，见 inlineMathHtml 的说明。
  if (body.math) {
    const rendered = mathHtml(mathTexOf(body.markdown), true)
    if (rendered !== '') return `<section class="${className}">${rendered}${footnoteHtml(footnoteOf(block, [body.markdown]))}</section>`
  }
  const inner = body.raw
    ? `<pre class="paper-source">${source}</pre>`
    // noMath 的块（代码）只转义、不找公式：里面的 $ 是字面量。
    : (body.math || body.noMath ? source : inlineMathHtml(body.markdown))
  return `<section class="${className}">${inner}${footnoteHtml(footnoteOf(block, [body.markdown]))}</section>`
}

// ---- 划线与边注 ----

/** blockId → 块下标。同一 id 出现两次时认第一个（文档顺序才是块的真实先后）。 */
function blockPositions(blocks) {
  const positions = new Map()
  const list = Array.isArray(blocks) ? blocks : []
  list.forEach((block, position) => {
    const id = stringOf(block?.id)
    if (id !== '' && !positions.has(id)) positions.set(id, position)
  })
  return positions
}

/** 阅读顺序：先按块在文档里的先后，块内按下标，最后按落盘顺序。不减法 —— 有序里带 Infinity。 */
function compareOrder(a, b) {
  if (a.position !== b.position) return a.position < b.position ? -1 : 1
  if (a.offset !== b.offset) return a.offset < b.offset ? -1 : 1
  return a.stored - b.stored
}

/**
 * 划线按**原文顺序**排好。
 *
 * 与 reader-store.js 的 `summarizeNotes` 同一口径：块内位置对不上的（`offset === -1`）与
 * 块已不在的（orphan）统一排在各自块的最后 —— 宁可说「对不上」，也不给一个指向别处的错误位置。
 * 非对象条目直接丢掉（坏一条不该让整篇的笔记都导不出来）。
 */
function orderedMarks(input) {
  const positions = blockPositions(input?.blocks)
  const list = Array.isArray(input?.marks) ? input.marks : []
  return list
    .filter(mark => mark !== null && typeof mark === 'object' && !Array.isArray(mark))
    .map((mark, stored) => {
      const position = positions.get(stringOf(mark?.blockId))
      const offset = Number.isInteger(mark?.offset) && mark.offset >= 0 ? mark.offset : Number.POSITIVE_INFINITY
      return { position: position === undefined ? Number.POSITIVE_INFINITY : position, offset, stored, mark }
    })
    .sort(compareOrder)
    .map(item => item.mark)
}

/** 边注按块顺序排好（同块内按写入顺序）；口径与 discussion.js 的 `resolveThreads` 一致。 */
function orderedThreads(input) {
  const positions = blockPositions(input?.blocks)
  const list = Array.isArray(input?.threads) ? input.threads : []
  return list
    .filter(thread => thread !== null && typeof thread === 'object' && !Array.isArray(thread))
    .map((thread, stored) => {
      const position = positions.get(stringOf(thread?.blockId))
      return { position: position === undefined ? Number.POSITIVE_INFINITY : position, offset: 0, stored, thread }
    })
    .sort(compareOrder)
    .map(item => item.thread)
}

/** 块 id 里的页码（`p<页>-<字母><序>`）；认不出返回 0。 */
function pageOfBlockId(blockId) {
  const match = /^p(\d+)-/.exec(stringOf(blockId))
  return match === null ? 0 : Number(match[1])
}

/** 页码标签；拿不到页码时说「页码未知」，不编一个 1 出来。 */
function pageLabel(page) {
  return page >= 1 ? `第 ${page} 页` : '页码未知'
}

/**
 * 锚点状态的说明文案。
 *
 * 🔴 stale / orphan **不丢**，但必须明说：读的人得知道这条划线现在对不上原文了。
 * 空串表示 anchor 是 `exact`（或有值但认不出），此时不加任何标注。
 */
function anchorLabelOf(anchor) {
  if (anchor === STALE_ANCHOR) return '原文已改，位置可能不准'
  if (anchor === ORPHAN_ANCHOR) return '所在段落已不在当前正文里'
  return ''
}

/** 划线的颜色；认不出的颜色按黄色 —— 与 reader-store.js 的 DEFAULT_READER_COLOR 同口径。 */
function colorOf(value) {
  const color = stringOf(value)
  return ['yellow', 'green', 'blue', 'pink'].includes(color) ? color : 'yellow'
}

// ---- 导出 HTML ----

/** 正文里出现过的页码，升序去重。没有合法 page 的块不参与（不编造页码）。 */
function pageNumbersOf(blocks) {
  const pages = new Set()
  for (const block of blocks) {
    if (Number.isInteger(block?.page) && block.page >= 1) pages.add(block.page)
  }
  return [...pages].sort((left, right) => left - right)
}

/** 原页图一节；一张都内联不上就整节不出现（见 {@link PAGE_IMAGE_KEYS} 的取舍说明）。 */
function pageImagesHtml(pages, context) {
  const figures = []
  for (const page of pages) {
    const uri = pageImageUri(page, context)
    if (uri === '') continue
    figures.push(`<figure><img src="${uri}" alt="${escapeHtml(pageLabel(page) + '原页图')}"></figure>`)
  }
  if (figures.length === 0) return ''
  return `<section class="paper-section paper-pages"><h3>原页图</h3>${figures.join('')}</section>`
}

/** 章节树一节。outlineText 本身就是 Markdown 列表文本，原样放进 <pre> —— 不自己解析它。 */
function outlineHtml(outlineText) {
  const text = stringOf(outlineText).trim()
  if (text === '') return ''
  return `<section class="paper-section"><h3>章节目录</h3><pre class="paper-outline">${escapeHtml(text)}</pre></section>`
}

/** 划线与边注一节。与 {@link notesMarkdown} 共用 {@link orderedMarks} / {@link orderedThreads} 的排序。 */
function notesSectionHtml(input) {
  const marks = orderedMarks(input)
  const threads = orderedThreads(input)
  if (marks.length === 0 && threads.length === 0) return ''
  const parts = []
  if (marks.length > 0) {
    const items = marks.map((mark, index) => {
      const label = anchorLabelOf(mark?.anchor)
      const flag = label === '' ? '' : ` <span class="paper-flag">（${escapeHtml(label)}）</span>`
      const quote = stringOf(mark?.quote)
      const note = stringOf(mark?.note).trim()
      const gloss = stringOf(mark?.gloss).trim()
      const body = []
      if (quote !== '') body.push(`<blockquote>${escapeHtml(quote)}</blockquote>`)
      // 选区释义与笔记同路：它在阅读器面板里显示，导出就必须一起带走 —— 否则同一份数据
      // 在两处长得不一样（D93 的口径：导出必须与阅读器一致）。
      if (gloss !== '') body.push(`<p>释义：${escapeHtml(gloss)}</p>`)
      if (note !== '') body.push(`<p>笔记：${escapeHtml(note)}</p>`)
      const head = `${index + 1}. ${pageLabel(pageOfBlockId(mark?.blockId))} · ${colorOf(mark?.color)}`
      return `<div class="paper-note"><h4>${escapeHtml(head)}${flag}</h4>${body.join('')}</div>`
    })
    parts.push(`<h3>划线（${marks.length}）</h3>${items.join('')}`)
  }
  if (threads.length > 0) {
    const items = threads.map((thread, index) => {
      const label = thread?.orphan === true ? '所在段落已不在当前正文里' : ''
      const flag = label === '' ? '' : ` <span class="paper-flag">（${label}）</span>`
      const quote = stringOf(thread?.quote)
      const question = stringOf(thread?.question).trim()
      const answer = stringOf(thread?.answer).trim()
      const body = []
      if (quote !== '') body.push(`<blockquote>${escapeHtml(quote)}</blockquote>`)
      body.push(`<p>问：${escapeHtml(question === '' ? '（对整块提问）' : question)}</p>`)
      body.push(`<p>答：${answer === '' ? '（还没有回答）' : escapeHtml(answer)}</p>`)
      const head = `${index + 1}. ${pageLabel(pageOfBlockId(thread?.blockId))}`
      return `<div class="paper-note"><h4>${escapeHtml(head)}${flag}</h4>${body.join('')}</div>`
    })
    parts.push(`<h3>边注（${threads.length}）</h3>${items.join('')}`)
  }
  return `<section class="paper-section"><h3>划线与边注</h3>${parts.join('')}</section>`
}

/**
 * 导出成一份**自包含**的离线 HTML：双击即读，不需要插件、不需要网络。
 *
 * 🔴 单文件是硬约束，所以：
 * - 正文图与原页图一律内联成 `data:` URI（缺图退化成占位句，**不抛**）；
 * - 样式是内联的 `<style>`，不引外部样式表；
 * - 公式用 KaTeX 渲染成 **MathML**（`output: 'mathml'`）：MathML 由浏览器原生排版，
 *   **不需要** KaTeX 的 CSS 或字体，所以单文件约束不受影响；表格仍以 Markdown 源保留。
 *
 * 唯一允许留在产物里的 http(s) 是**用户正文里本来就有的链接**：那是论文内容，不是导出引入的依赖。
 *
 * @param {{document?: object, blocks?: object[], translation?: object|object[], marks?: object[],
 *   threads?: object[], outlineText?: string, assets?: object, title?: string}} input
 * @returns {string} 完整 HTML（以 `<!doctype html>` 开头，以一个换行结尾）
 */
export function exportHtml(input = {}) {
  const source = input === null || typeof input !== 'object' ? {} : input
  const blocks = (Array.isArray(source.blocks) ? source.blocks : [])
    .filter(block => block !== null && typeof block === 'object' && !Array.isArray(block))
  const context = { assets: source.assets, documentId: stringOf(source.document?.id) }
  const title = titleOf(source)
  const body = []
  for (const block of blocks) {
    const html = blockHtml(block, translationTextOf(source.translation, stringOf(block?.id)), context)
    if (html !== '') body.push(html)
  }
  const pdfName = singleLine(source.document?.pdfName)
  const meta = pdfName === '' ? '' : `<p class="paper-meta">${escapeHtml(pdfName)}</p>`
  const sections = [
    outlineHtml(source.outlineText),
    body.length === 0 ? '<p class="paper-missing">[这篇论文没有可导出的正文块]</p>' : body.join('\n'),
    pageImagesHtml(pageNumbersOf(blocks), context),
    notesSectionHtml(source),
  ].filter(section => section !== '')
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${EXPORT_STYLE}</style>`,
    '</head>',
    '<body>',
    '<main class="paper-page">',
    `<h1 class="paper-title">${escapeHtml(title)}</h1>`,
    meta,
    sections.join('\n'),
    '<footer class="paper-foot">由 dsh-paper 导出的离线单文件，双击即可阅读。</footer>',
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

// ---- 引用格式 ----

/** 引用用的字段视图：缺失一律是空串 / 空数组，绝不 undefined —— 三种格式都靠它拿数据。 */
function citationFields(item) {
  const source = item === null || typeof item !== 'object' ? {} : item
  const authors = Array.isArray(source.authors) ? source.authors.map(singleLine).filter(name => name !== '') : []
  // 🔴 「名单不完整」与「名单完整但太长」是两件事，输出相同、理由不同：
  //   - `etal: true`：只知道首作者，其余没拿到（文件名只写了 `Prateek Chhikara et al.`）——
  //     不写「等」就会断言这是单作者论文，而 Mem0 实际 5 人署名。**错作者比没作者更糟**。
  //   - `authors.length >= 3`：名单是完整的，只是引用里不列全。
  // 两者任一成立就写 et al.，但**绝不虚构**缺失的那些名字。
  const etal = source.etal === true
  const rawYear = source.year
  const year = String(rawYear ?? '').trim() === '' || !Number.isFinite(Number(rawYear)) ? '' : String(Math.trunc(Number(rawYear)))
  return {
    authors,
    etal,
    title: singleLine(source.title),
    year,
    url: stringOf(source.url).trim(),
    doi: stringOf(source.doi).trim(),
    journal: singleLine(source.journal),
    volume: singleLine(source.volume),
    issue: singleLine(source.issue),
    pages: singleLine(source.pages),
    publisher: singleLine(source.publisher),
    // 析出文献的**宿主文献**（书名 / 会议录名）：Zotero 那一侧叫 `publicationTitle`。
    // 期刊论文里它同时也是刊名，所以两种写法都收。
    container: singleLine(source.container ?? source.publicationTitle),
    type: stringOf(source.type).trim().toLowerCase(),
  }
}

/**
 * 「析出文献」的类型：整体是一本书 / 一部会议录，这一条只是其中一章。
 *
 * 认 CSL 的 `chapter` 与 Zotero 的 `bookSection`，以及 BibTeX 的 `incollection`：
 * 数据从哪一侧进来都可能，三种写法指的是一件事。
 */
const CHAPTER_TYPES = new Set(['chapter', 'booksection', 'book-chapter', 'incollection', 'part'])

/** 缺年份时的占位。三种格式都必须能出一行字，而不是抛错或留一个空括号。 */
const NO_YEAR = 'n.d.'

/** 缺题名时的占位。三种格式都必须能出一行字。 */
const NO_TITLE = '（无题名）'

/**
 * GB/T 7714 的文献类型标识：认得出就给，认不出省略（不写一个假的 [J]）。
 *
 * 🔴 没有类型但有在线地址（arXiv 预印本，实测 40 篇）时给 `[EB/OL]`：
 * 出版类型标不出来，但「这是一份联机电子资源」是确定的 —— 地址就在 DOI 里。
 * 有类型的一律以类型为准（`conference` + arXiv DOI 仍是 `[C]`，那是已发表版本）。
 *
 * `chapter` 这类析出文献整体仍属专著，标识是 `[M]`，书目位置靠 `//` 标（见 gbT7714）。
 */
function gbTypeMark(type, fields) {
  if (type === 'article' || type === 'journal') return '[J]'
  if (type === 'book') return '[M]'
  if (CHAPTER_TYPES.has(type)) return '[M]'
  if (type === 'conference' || type === 'paper') return '[C]'
  if (type === 'thesis') return '[D]'
  if (type === 'report') return '[R]'
  if (type === '' && fields !== undefined && (fields.doi !== '' || fields.url !== '')) return '[EB/OL]'
  return ''
}

/** DOI 优先于 URL：DOI 是稳定标识，URL 会烂。两者都没有就返回空串。 */
function linkOf(fields) {
  if (fields.doi !== '') return `https://doi.org/${fields.doi}`
  return fields.url
}

/**
 * GB/T 7714 风格的引用串。
 *
 * 字段缺失逐项省略，**任何组合都不抛**：
 * - 缺作者 → 从题名起头；
 * - 缺年份 → `n.d.`；
 * - 缺题名 → `（无题名）`；
 * - 作者 ≥3 位 → 「首位, 等」（三位以上全列会让引用行长到读不下去）；
 * - DOI 优先于 URL。
 *
 * @param {object} item `{title, authors, year, url, doi, journal, volume, issue, pages, publisher, type}`，字段可缺
 * @returns {string}
 */
export function gbT7714(item) {
  const fields = citationFields(item)
  const parts = []
  if (fields.authors.length > 0) {
    // 名单不完整（etal）或本来就 ≥3 位 → 只列首作者加「等」。
    const truncated = fields.etal || fields.authors.length >= 3
    parts.push(truncated ? `${fields.authors[0]}, 等` : fields.authors.join(', '))
  }
  // 🔴 析出文献（书章）的书名写在 `//` 后面，不占「刊名」那个位置：
  //   著者. 析出题名[M]//书名. 出版者, 年.
  // 不这么写就会输出 `…[M]. IOS Press. 2025.`（Mem0 实测），把出版者当成了书名。
  const analytic = CHAPTER_TYPES.has(fields.type) && fields.container !== ''
  const mark = gbTypeMark(fields.type, fields)
  parts.push(`${fields.title === '' ? NO_TITLE : fields.title}${mark}${analytic ? '//' + fields.container : ''}`)
  // 析出文献的书名已经写进 `//` 了，不能再当成刊名重复一次。
  const journal = analytic && fields.journal === fields.container ? '' : fields.journal
  const source = [journal, fields.volume, fields.issue, fields.pages].filter(part => part !== '')
  if (source.length > 0) parts.push(source.join(', '))
  else if (fields.publisher !== '') parts.push(fields.publisher)
  parts.push(fields.year === '' ? NO_YEAR : fields.year)
  const link = linkOf(fields)
  if (link !== '') parts.push(link)
  // 末尾句点：末段是 `n.d.` 这类自带句点的占位时不再补一个，免得写出 `n.d..`。
  const tail = parts.join('. ')
  return tail.endsWith('.') ? tail : `${tail}.`
}

/**
 * APA 第 7 版风格的引用串。
 *
 * 字段缺失逐项省略，**任何组合都不抛**：
 * - 缺作者 → 从年份起头；
 * - 缺年份 → `(n.d.).`；
 * - 缺题名 → `（无题名）`；
 * - 作者 ≥3 位 → 「首位, et al.」（APA 7 正文内引用的口径）；
 * - DOI 优先于 URL。
 *
 * @param {object} item 同 {@link gbT7714}
 * @returns {string}
 */
export function apa(item) {
  const fields = citationFields(item)
  const parts = []
  if (fields.authors.length > 0) {
    const truncated = fields.etal || fields.authors.length >= 3
    parts.push(truncated ? `${fields.authors[0]}, et al.` : fields.authors.join(', '))
  }
  parts.push(`(${fields.year === '' ? NO_YEAR : fields.year}).`)
  parts.push(`${fields.title === '' ? NO_TITLE : fields.title}.`)
  const volume = fields.volume === '' ? '' : `${fields.volume}${fields.issue === '' ? '' : `(${fields.issue})`}`
  const source = [fields.journal, volume, fields.pages].filter(part => part !== '')
  if (source.length > 0) parts.push(source.join(', '))
  else if (fields.publisher !== '') parts.push(fields.publisher)
  const link = linkOf(fields)
  if (link !== '') parts.push(link)
  return parts.join(' ')
}

/**
 * 出处字段名：BibTeX 里「发表在哪儿」在不同 entry type 下**叫不同名字**。
 *
 * 🔴 会议论文写成 `@inproceedings{…, journal = {Proceedings of …}}` 时，BibTeX 与多数样式
 * 会把 `journal` 当刊名而忽略掉 —— 出处就此消失（审查 F28 实测）。同理学位论文的学校是
 * `school`、技术报告的机构是 `institution`，都不认 `journal`。
 */
const VENUE_FIELD_BY_TYPE = {
  article: 'journal',
  inproceedings: 'booktitle',
  incollection: 'booktitle',
  book: 'series',
  phdthesis: 'school',
  techreport: 'institution',
}

/** BibTeX 条目类型：认得出给认得出的，认不出的按 article —— 论文导出里最常见的一类。 */
const BIBTEX_TYPE_BY_KIND = {
  article: 'article',
  journal: 'article',
  book: 'book',
  // 析出文献：BibTeX 就是 `incollection` + `booktitle`，与 GB/T 的 `[M]//` 是同一件事。
  chapter: 'incollection',
  booksection: 'incollection',
  'book-chapter': 'incollection',
  incollection: 'incollection',
  part: 'incollection',
  conference: 'inproceedings',
  paper: 'inproceedings',
  thesis: 'phdthesis',
  report: 'techreport',
}

/**
 * BibTeX 字段值的转义：`{` / `}` 是分组符，`\` 是转义引导符，`%` 会让 bibtex 把整行当注释
 * —— 四个都反斜杠化。空白 run 折成单空格（字段值不能跨行）。
 */
function bibtexValue(value) {
  return stringOf(value).replace(/\s+/g, ' ').trim().replace(/([\\{}%])/g, '\\$1')
}

/** 条目键：取首作者名的第一个 ASCII 词 + 年份 + 题名首词；全空时退回 `dsh-paper`。 */
function bibtexKey(fields) {
  const surname = (/[A-Za-z0-9]+/.exec(fields.authors[0] ?? '') ?? [''])[0]
  const word = (/[A-Za-z0-9]+/.exec(fields.title) ?? [''])[0]
  const key = `${surname}${fields.year === '' ? '' : fields.year}${word}`
  return key === '' ? 'dsh-paper' : key
}

/**
 * BibTeX 条目。
 *
 * 字段缺失逐项省略，**任何组合都不抛**：
 * - 缺作者 → 不写 `author`（BibTeX 允许）；
 * - 缺年份 → `year = {n.d.}`（写占位而不是留空 —— 留空会让样式文件渲染出一个空年份）；
 * - 缺题名 → `title = {（无题名）}`（BibTeX 的必填项，不能没有）；
 * - 缺 URL / DOI → 该字段整条不出现。
 *
 * @param {object} item 同 {@link gbT7714}
 * @returns {string} 带 `@article{…}` 头的多行条目，以一个换行结尾
 */
export function bibtex(item) {
  const fields = citationFields(item)
  const type = BIBTEX_TYPE_BY_KIND[fields.type] ?? 'article'
  // 会议录 / 书名两种来源都收：析出文献看 `container`，会议条目历史上把会议名记在 `journal` 里。
  const container = fields.container !== '' ? fields.container : fields.journal
  const venueField = VENUE_FIELD_BY_TYPE[type] ?? ''
  // 期刊的刊名两种写法都收（`publicationTitle` 在期刊论文里就是刊名）；其余类型的出处一律取
  // container —— 会议录名可能只记在 `journal` 里（老数据），也可能只在 `publicationTitle` 里。
  const venue = venueField === ''
    ? ''
    : venueField === 'journal' ? (fields.journal !== '' ? fields.journal : container) : container
  const entries = [
    ['title', fields.title === '' ? NO_TITLE : fields.title],
    // bibtex 的 `and others` 是「还有更多作者」的标准写法，比丢掉信号好。
    ['author', fields.authors.length === 0 ? '' : (fields.etal ? `${fields.authors.join(' and ')} and others` : fields.authors.join(' and '))],
    // 出处：字段名按最终 entry type 定（见 VENUE_FIELD_BY_TYPE），不认识类型就不写 ——
    // 写一个空名字的字段比不写更坏（BibTeX 会整条语法错误）。
    [venueField, venue],
    ['volume', fields.volume],
    ['number', fields.issue],
    ['pages', fields.pages],
    ['publisher', fields.publisher],
    ['year', fields.year === '' ? NO_YEAR : fields.year],
    ['doi', fields.doi],
    ['url', fields.doi === '' ? fields.url : ''],
  ]
  const lines = entries.filter(([, value]) => value !== '').map(([name, value]) => `  ${name} = {${bibtexValue(value)}},`)
  return [`@${type}{${bibtexKey(fields)},`, ...lines, '}', ''].join('\n')
}

// ---- 笔记 Markdown ----

/** 引用块：逐行加 `> `，空行也加（空行不加会让引用在空行处断成两块）。 */
function quoteLines(text) {
  return stringOf(text).split('\n').map(line => `> ${line}`).join('\n')
}

/**
 * 把划线、笔记与边注按**原文顺序**汇总成一份 Markdown。
 *
 * 顺序口径与 {@link notesSectionHtml} 完全一致（共用 orderedMarks / orderedThreads），
 * 所以同一份 input 导出的 .md 与 .html 里，条目先后不会打架。
 *
 * 🔴 stale / orphan **不丢**，在标题行上明确标注状态（与 reader-store.js 的 anchor 口径一致）：
 * 读的人得知道这条划线现在对不上原文了。
 *
 * @param {{document?: object, blocks?: object[], marks?: object[], threads?: object[], title?: string}} input
 * @returns {string} Markdown（以一个换行结尾）
 */
export function notesMarkdown(input = {}) {
  const source = input === null || typeof input !== 'object' ? {} : input
  const marks = orderedMarks(source)
  const threads = orderedThreads(source)
  const pdfName = singleLine(source.document?.pdfName)
  const lines = [`# 论文笔记：${escapeMarkdownText(singleLine(titleOf(source)))}`, '']
  if (pdfName !== '') lines.push(`- 论文文件：${escapeMarkdownText(pdfName)}`)
  lines.push(`- 划线 ${marks.length} 条，边注 ${threads.length} 条`, '')
  if (marks.length === 0 && threads.length === 0) {
    lines.push('（这篇论文还没有划线、笔记或边注。）')
    return `${lines.join('\n')}\n`
  }
  if (marks.length > 0) {
    lines.push('## 划线', '')
    marks.forEach((mark, index) => {
      const label = anchorLabelOf(mark?.anchor)
      const suffix = label === '' ? '' : ` · （${label}）`
      lines.push(`### ${index + 1}. ${pageLabel(pageOfBlockId(mark?.blockId))} · ${colorOf(mark?.color)}${suffix}`, '')
      const quote = stringOf(mark?.quote)
      if (quote !== '') lines.push(quoteLines(escapeMarkdownText(quote)), '')
      const gloss = stringOf(mark?.gloss).trim()
      if (gloss !== '') lines.push(`释义：${escapeMarkdownText(gloss)}`, '')
      const note = stringOf(mark?.note).trim()
      if (note !== '') lines.push(`笔记：${escapeMarkdownText(note)}`, '')
    })
  }
  if (threads.length > 0) {
    lines.push('## 边注', '')
    threads.forEach((thread, index) => {
      const suffix = thread?.orphan === true ? ' · （所在段落已不在当前正文里）' : ''
      lines.push(`### ${index + 1}. ${pageLabel(pageOfBlockId(thread?.blockId))}${suffix}`, '')
      const quote = stringOf(thread?.quote)
      if (quote !== '') lines.push(quoteLines(escapeMarkdownText(quote)), '')
      const question = stringOf(thread?.question).trim()
      lines.push(`问：${escapeMarkdownText(question === '' ? '（对整块提问）' : question)}`, '')
      const answer = stringOf(thread?.answer).trim()
      lines.push(`答：${answer === '' ? '（还没有回答）' : escapeMarkdownText(answer)}`, '')
    })
  }
  // 结尾恰好一个换行：中间每段都自己带了一个空行，末尾的空行在这里统一收口。
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}
