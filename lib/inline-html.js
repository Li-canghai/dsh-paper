// lib/inline-html.js —— 把正文里的行内 HTML 折成可读纯文本（宿主侧）
//
// 🔴 存在的理由（实测，本轮真踩过）：MinerU 解析出的正文里带**大量** `<sub>`/`<sup>`，
// 而它们不是排版标记，是 OCR 噪声 —— 标签把**单词切碎了**：
//
//     Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models
//     MemoryBank T<sup>h</sup>e MemoryBan<sup>k</sup> system
//     O<sub>p</sub>enAI's GPT-4
//
// 屏幕上有 client.js 的 displayInlineHtml 兜着，读者看到的是 "Large Language Models"；
// 但**送进提示词的是盘上的 sourceText 原串**，于是模型对着 "Lar<sub>g</sub>e …" 翻译 ——
// 译文里就出现了 "Lar<sub>g</sub>e Lan<sub>g</sub>ua<sub>g</sub>e Models (LLMs) 在生成…"
// 这种半截英文。用户亲自比对提示词之后发现的就是这一条。
//
// 实测那篇论文（Mem0，206 块）：80/206 块含标签，sourceText 共 140840 字符，其中 81774 个
// 是标签噪声（58%）。折掉之后 Large Language Models / their / MemoryBank / OpenAI /
// Anthropic / Google / three-part / human-AI 全部复原成词。
//
// 口径**刻意与 displayInlineHtml 不同**：那边是给眼睛看的，`<sup>2</sup>` 映射成 Unicode `²`；
// 这边是把字**还给句子** —— `<sub>g</sub>` 必须变回字母 `g` 才算一个词。同一个「白名单 +
// 保留标签内文字」的做法，落点不同，所以两边各有一份，不强行合并。
//
// 用白名单而不是「把尖括号一律当标签删掉」：Markdown 的自动链接写作 `<https://…>`，
// 一律当标签会把 URL 吃掉。

import { mapMarkdownProse } from './markdown-literals.js'

/**
 * 行内排版标签白名单。与 client.js 的 INLINE_TAG_RE **同一份名单**（改一处要改两处）。
 *
 * 只认这些名字：它们全是**行内**标记，剥掉外壳文字仍在句子里。表格 / 围栏这类块级结构
 * 不走这里（各自有 html / 转 GFM 的处理），所以不在名单里。
 */
export const INLINE_TAG_RE = /<\/?\s*(?:sup|sub|i|em|b|strong|u|s|del|ins|mark|small|big|tt|code|abbr|cite|q|span|font)(?:\s+[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))*\s*\/?>/gi

/**
 * 把一段正文里的行内 HTML 折成可读纯文本：`<br>` → 空格，白名单标签剥壳、**保留标签内的文字**。
 *
 * 纯函数、幂等、不改入参。非字符串原样返回（与 displayInlineHtml 同口径，不抛错）。
 * 没有 `<` 时**原样返回** —— 绝大多数块走这条快路径。
 *
 * 代码围栏、行内代码和有定界符的公式逐字保留；只清理这些区域以外的排版标签。
 *
 * ⚠️ 只在**送模型**与**导出**这两条路上用。`sourceText` 本身是块对齐指纹
 * （blocks.js 的 MARKER_NEEDLE 拿它去 Markdown 里定位），**不能**在解析期就地改写。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function plainInlineText(value) {
  if (typeof value !== 'string' || value.indexOf('<') === -1) return value
  return mapMarkdownProse(value, prose => prose.replace(/<\s*br\s*\/?\s*>/gi, ' ').replace(INLINE_TAG_RE, ''))
}
