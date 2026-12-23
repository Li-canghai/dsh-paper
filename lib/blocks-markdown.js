/**
 * 正文回填层：把块的（源码）正文写回 Markdown 的对应段落。
 *
 * 为什么需要它：阅读器渲染的是 content.json 的块（源码正文），而导出 HTML、注入会话给
 * 模型、检索索引读的都是 .md。MinerU 的 .md 正文实测是碎片化的（大量 sub/sup 标签），
 * 于是同一篇论文在屏幕上是干净的源码、在模型上下文里是碎的 OCR —— 同一篇两种文本。
 *
 * 定位靠块标记：markBlocks 已经把 `<!-- b:id -->` 插到每块之前（它用块的 captureText，
 * 即 MinerU 原文，所以正文换成源码之后仍然找得到位置）。这一层只替换标记之后、下一个
 * 标记之前的那段正文。
 *
 * 只替换正文类块（heading / para / references / math）。表格、图、代码段的 Markdown 表示
 * 与块字段不是一对一（图片行在标记之前、表格是 HTML、代码有围栏），盲改会破坏结构 ——
 * 这些段原样保留，宁可少改也不要改坏。
 */
import { mathMarkdown } from './blocks.js'

/** 允许回填的块类型：它们的 Markdown 表示与块正文一一对应。 */
const REPLACEABLE = new Set(['heading', 'para', 'references', 'math'])

/** 段内出现这些片段就跳过：图、围栏代码、表格行、内嵌 HTML。 */
const STRUCTURED = ['![', '`'.repeat(3), '|', '<table', '<img']

/** 块标记的形状（与 blocks.js 的 markBlocks 同一口径）。 */
const MARKER_PREFIX = '<!-- b:'
const MARKER_SUFFIX = ' -->'
const MARKER_ID = /^[A-Za-z0-9_.-]+$/

/** 换行符本体（模块级：切段与编号提取都要用）。 */
const LF = String.fromCharCode(10)

/** 这一行是块标记时返回块 id，否则返回 null。 */
function markerIdOf(line) {
  const text = line.trim()
  if (!text.startsWith(MARKER_PREFIX) || !text.endsWith(MARKER_SUFFIX)) return null
  const id = text.slice(MARKER_PREFIX.length, text.length - MARKER_SUFFIX.length)
  return MARKER_ID.test(id) ? id : null
}

/**
 * 标题里的章节编号（1. / 2.1 / A. 这类）。
 *
 * 编号是 LaTeX 渲染时自动生成的，源码侧 section{Introduction} 里并没有它，所以回填标题时
 * 必须从 Markdown 原来那一行把它捡回来 —— 否则正文里的「见第 2.1 节」会找不到对应标题。
 * 取不到就返回空串。
 */
function headingNumber(text) {
  const first = String(text ?? '').split(LF)[0].trim()
  let at = 0
  while (at < first.length && first[at] === '#') at += 1
  const rest = first.slice(at).trim()
  const match = /^((?:[0-9]+(?:[.][0-9]+)*|[A-Z](?:[.][0-9]+)*)[.)]?)[ \t]+/.exec(rest)
  return match === null ? '' : match[1]
}

/**
 * 这一块能回填成什么 Markdown；不能回填时返回 null。
 *
 * 判据是 captureText：只有「内容被换过」的块才有它。没有它说明正文就是 MinerU 原文，
 * 回填没有意义（而且会白白改动文件）。
 */
function bodyOf(block, original) {
  if (typeof block?.captureText !== 'string' || block.captureText === '') return null
  if (!REPLACEABLE.has(block.type)) return null
  const text = typeof block.sourceText === 'string' ? block.sourceText.trim() : ''
  if (text === '') return null
  // 标题的正文不带 # 前缀（splitBlocks 已剥掉），回填时按层级补回去；编号从原行捡回。
  if (block.type === 'heading') {
    const number = headingNumber(original)
    const head = '#'.repeat(block.level === 1 ? 1 : 2) + ' '
    return number === '' || text.startsWith(number) ? head + text : head + number + ' ' + text
  }
  if (block.type === 'math') return mathMarkdown(block)
  return text
}

/**
 * 把块的正文回填进 Markdown。
 *
 * @param {unknown} markdown 已打好块标记的 Markdown。
 * @param {unknown} blocks {@link splitBlocks} 的产物。
 * @returns {{markdown: string, replaced: number, skipped: number, unknown: number}}
 *          replaced = 实际回填的段数；skipped = 有源码正文但段里含结构化内容、放弃回填的段数；
 *          unknown = 标记指向的块不在列表里（旧产物或标记残留）。
 */
export function rewriteMarkdownBody(markdown, blocks) {
  const source = typeof markdown === 'string' ? markdown : ''
  const list = Array.isArray(blocks) ? blocks : []
  if (source.trim() === '' || list.length === 0) return { markdown: source, replaced: 0, skipped: 0, unknown: 0 }
  const CRLF = String.fromCharCode(13) + LF
  // 行尾先统一成 LF 再切行：markBlocks 插入的标记行恒为 LF，与 CRLF 正文混在一起时
  // 按 CRLF 切会把标记行和下一行粘成一行，标记就认不出来了（实测因此一段都没回填）。
  const hadCrlf = source.indexOf(CRLF) !== -1
  const normalized = hadCrlf ? source.split(CRLF).join(LF) : source
  const byId = new Map()
  for (const block of list) if (typeof block?.id === 'string' && block.id !== '') byId.set(block.id, block)

  const lines = normalized.split(LF)
  const out = []
  let current = null
  let buffer = []
  let replaced = 0
  let skipped = 0
  let unknown = 0

  const flush = () => {
    if (current === null) {
      out.push(...buffer)
      buffer = []
      return
    }
    const block = byId.get(current)
    if (block === undefined) unknown += 1
    const body = block === undefined ? null : bodyOf(block, buffer.join(LF))
    // 段里含结构化内容（图、围栏代码、表格）时整段不动：这些形状的 Markdown 表示不由
    // 块字段单独决定，替换会丢东西。
    const structured = body !== null && buffer.some(line => STRUCTURED.some(need => line.includes(need)))
    if (body === null || structured) {
      if (structured) skipped += 1
      out.push(...buffer)
      buffer = []
      current = null
      return
    }
    // 段尾空行要留下：段落之间的分隔不能因为替换而消失。
    let tail = buffer.length
    while (tail > 0 && buffer[tail - 1].trim() === '') tail -= 1
    out.push(...body.split(LF))
    out.push(...buffer.slice(tail))
    replaced += 1
    buffer = []
    current = null
  }

  for (const line of lines) {
    const id = markerIdOf(line)
    if (id !== null) {
      flush()
      out.push(line)
      current = id
      continue
    }
    if (current === null) out.push(line)
    else buffer.push(line)
  }
  flush()

  const joined = out.join(LF)
  // 🔴 一个字符都没换过就**原样返回入参**，连行尾都不碰。
  // 未替换时下面那步行尾还原会把 markBlocks 插入的 LF 标记行一并转成 CRLF：内容不变、
  // 字节全变（实测 Mem0 的 .md 从 161056 涨到 161181），落盘会白白重写一遍文件，
  // 还会打乱目录头记的身份（mtime+size）而触发一次多余重建。源码增强默认关闭时恒走这里，
  // 这条路必须与没有本函数时逐字节一致。
  if (joined === normalized) return { markdown: source, replaced, skipped, unknown }
  // 行尾风格照原样保留：CRLF 文件回填后仍是 CRLF，免得整份文件看起来被重写。
  return { markdown: hadCrlf ? joined.split(LF).join(CRLF) : joined, replaced, skipped, unknown }
}
