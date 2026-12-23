/**
 * 一个块**送进翻译管线**的文本 —— 载荷、待译判定、源哈希三条路共用这一份口径。
 *
 * 🔴 存在的理由（实测反馈）：翻译载荷过去只取 `block.sourceText`，而**表格块的 sourceText 只是
 * caption**，正文在 `html`（MinerU 的 `table_body`）里。于是表格正文从来没有进过管线：
 * 它既不会被翻译，还会被 `pendingBlocksOf` 当成「空块」跳过 —— 用户看到的是一整张原文表。
 *
 * 表格的可翻译文本 = `caption + GFM 表格`：
 *   - 只给 GFM、不给 `<table>` 原串：模型对 HTML 表格的改写不可控，而 GFM 是它的自然方言；
 *   - caption 照旧在最前面（它本来就要翻，不能因为加了表体而丢掉）；
 *   - 转不出 GFM（没有 `<tr>`、宽度为 0）时退回 caption —— 宁可只翻题注，也不给一张错列的表。
 *
 * 代码块**不**走这条：代码里的标识符不该被翻译，它只翻 caption（与之前一致）。
 */

import { plainInlineText } from './inline-html.js'
import { tableToGfm } from './table-gfm.js'

/** 块对象的判据：数组、null、字符串都不算。 */
function isBlock(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 送进翻译管线的文本（已折行内标签、已含表格正文）。非块入参返回空串。
 *
 * @param {unknown} block 译文块
 * @returns {string}
 */
export function translatableTextOf(block) {
  if (!isBlock(block)) return ''
  const caption = typeof block.sourceText === 'string' ? plainInlineText(block.sourceText).trim() : ''
  if (block.type !== 'table') return caption
  const gfm = tableToGfm(block.html)
  if (gfm === '') return caption
  return caption === '' ? gfm : caption + '\n\n' + gfm
}

/** 这个块有没有可翻译的内容（口径与 {@link translatableTextOf} 完全一致）。 */
export function hasTranslatableBlock(block) {
  return translatableTextOf(block).trim() !== ''
}

/** 块的表格正文（GFM）。不是表格、或转不出来时为空串 —— 译文的结构校验要它。 */
export function tableBodyOf(block) {
  if (!isBlock(block) || block.type !== 'table') return ''
  return tableToGfm(block.html)
}
