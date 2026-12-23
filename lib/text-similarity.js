/**
 * 文本相似度：对齐与合并两处共用的一套口径。
 *
 * 为什么单独成模块而不是各写一份：对齐拿它判断「源码这一块是不是落在这一段 PDF 文本上」，
 * 合并拿它判断「源码这一块和 MinerU 那一块是不是同一块」。两处若用不同口径，会出现
 * 「对齐说匹配、合并说不是」的自相矛盾，而阈值就是按这一套口径试出来的。
 *
 * 纯函数，无 IO 无时钟。
 */

/**
 * 词元化。
 *
 * 三条口径，各有实测理由：
 * - **小写折叠**：LaTeX 源码与 PDF 文本层的大小写差异只来自排版（首字母大写、小型大写），
 *   不是内容差异。
 * - **拉丁词按空白与标点切**：PDF 文本层会把连字符断词写成两个词、把公式周围插进空格，
 *   逐字符比较会被这些噪声淹没。
 * - **CJK 按字符二元组**：中文没有空格分词，按单字切会让「的」「是」这类高频字主导相似度；
 *   二元组既保留了局部顺序，又不需要词典。
 *
 * 数学符号（\alpha、_、^）留在词元里：公式块与正文块的相似度本就该由这些符号决出。
 */
export function tokenize(text) {
  const source = typeof text === 'string' ? text : ''
  if (source === '') return []
  const tokens = []
  const lower = source.toLowerCase()
  // CJK 段单独扫：拉丁词元正则的 \w 不含汉字，混在一次扫描里会把中英混排的段落切碎。
  const cjk = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
  const rest = lower.replace(cjk, match => {
    // 二元组；单字段（长度 1）退化成单字，否则整段中文会一个词元都不产。
    for (let index = 0; index < match.length; index += 1) {
      tokens.push(match.length === 1 ? match[index] : match.slice(index, index + 2))
    }
    return ' '
  })
  for (const word of rest.split(/[^a-z0-9\\$_{}^]+/)) {
    if (word !== '') tokens.push(word)
  }
  return tokens
}

/**
 * 词元集合的 Jaccard 相似度：交集 / 并集。空集对空集记 1（两块都没内容，形式相同）。
 *
 * 用集合而不是多重集：PDF 文本层把同一句话说两遍的情况极少，而重复词元（the）在多重集里
 * 会被放大，反而让两块无关正文因为共享虚词而显得相似。
 */
export function similarity(left, right) {
  const a = left instanceof Set ? left : new Set(tokenize(left))
  const b = right instanceof Set ? right : new Set(tokenize(right))
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  const [small, large] = a.size <= b.size ? [a, b] : [b, a]
  for (const token of small) if (large.has(token)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * 单向覆盖率：left 的词元有多大比例出现在 right 里。
 *
 * 与 Jaccard 分工：Jaccard 对长度差异敏感（一句标题对一整段正文约 0.2），而**对齐**要问的
 * 恰恰是「这段源码是不是被这段 PDF 文本完整覆盖」，短的被长的包含就该算命中。
 * **合并**仍用 Jaccard，因为那里要的正是「两边说的是不是同一件事」，长度差异是有效信号。
 */
export function coverage(left, right) {
  const a = left instanceof Set ? left : new Set(tokenize(left))
  const b = right instanceof Set ? right : new Set(tokenize(right))
  if (a.size === 0) return b.size === 0 ? 1 : 0
  let shared = 0
  for (const token of a) if (b.has(token)) shared += 1
  return shared / a.size
}

