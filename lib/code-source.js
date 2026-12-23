// lib/code-source.js —— 代码块正文的唯一实现：把 MinerU 的 `code_body` 变成可读的
// Markdown 围栏代码块。
//
// 🔴 为什么需要它（实测这个库 73 篇）：`blocks.js` 把 `code_body` 收进 `block.html`，
// 而 `sourceText` 只放 `code_caption`。多数代码块没有 caption，于是 `sourceText` 是空串 ——
// 正文切片 `renderBlock` 过去只读 `sourceText`，整块就等于不存在：262 个代码块里 233 个
// （41 篇、正文 181799 字符）读出来是空白，Mem0 的 `A. Prompts` 只剩 233 字符、
// 后面 5 个 prompt 模板一个字都不出现。
//
// 三个消费方共用这一份口径：导出（export.js）、正文切片（slicing.js）、浏览器渲染
// （client.js 里的孪生实现 —— 那个模块在浏览器 factory 内，import 不进宿主模块，
// 两边必须一起改）。

/** 行首（最多三个空格）三个及以上反引号**或波浪号** = 已经是围栏，不能再套一层。 */
const CODE_FENCE_LINE = /^ {0,3}(?:`{3,}|~{3,})/

/** MinerU 的 `code_body` 外层容器：div / pre / code，可带属性。 */
const CODE_SHELL_OPEN = /^\s*<(div|pre|code)\b[^>]*>/i

/** 实体还原。`&amp;` 必须最后还原，否则 `&amp;lt;` 会被解成 `<`。 */
const CODE_ENTITIES = [
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&quot;/gi, '"'],
  [/&#0*39;|&apos;/gi, "'"],
  [/&nbsp;/gi, ' '],
  [/&amp;/gi, '&'],
]

/**
 * 代码块正文 → 一定能按代码渲染的 Markdown。
 *
 * 三件事：已是围栏的原样返回（再套一层会让代码块里出现第二个代码块）；带外层 HTML 容器
 * 时剥壳并还原实体（实测 262 个代码块里 35 个是 `<div class="mineru-algorithm">` 这种
 * 形状，直接当正文渲染会把内容里的 `##` 变成标题、`|` 变成表格）；其余自己补围栏，
 * 且围栏长过内容里最长的反引号串（CommonMark 规则，否则被提前闭合）。
 *
 * 非字符串、空串、剥完壳什么都没有，一律返回空串（不抛错）—— 调用方据此退回纯 caption，
 * 好过把一个孤寡围栏当正文渲染出来。
 *
 * @param {unknown} html 块的 `html` 字段（MinerU 的 `code_body`）。
 * @returns {string} 已围栏的原样返回；其余是补齐围栏后的 Markdown；转不出来是空串。
 */
export function codeSource(html) {
  if (typeof html !== 'string') return ''
  if (html.trim() === '') return ''
  if (CODE_FENCE_LINE.test(html.trim())) return html
  let text = html
  // 外壳最多剥三层（div > pre > code），再多就不是 MinerU 的形状；上限同时保证这个循环
  // 不会被畸形串拖成不结束。
  for (let depth = 0; depth < 3; depth += 1) {
    const open = CODE_SHELL_OPEN.exec(text)
    if (open === null) break
    const close = new RegExp('</' + open[1].toLowerCase() + '\\s*>\\s*$', 'i').exec(text)
    if (close === null) break
    text = text.slice(open[0].length, text.length - close[0].length)
  }
  let body = text
  for (const [pattern, replacement] of CODE_ENTITIES) body = body.replace(pattern, replacement)
  body = body.trim()
  if (body === '') return ''
  // 剥完壳发现里面本身就是围栏（MinerU 偶尔把已围栏的 code 再包一层 div）。
  if (CODE_FENCE_LINE.test(body)) return body
  let longest = 0
  for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return fence + 'txt\n' + body + '\n' + fence
}
