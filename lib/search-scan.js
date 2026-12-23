/**
 * 跨篇检索的**扫描实现** —— 索引出现之前的唯一实现，现在是**回退基准**。
 *
 * 它读全部候选篇的 Markdown、切块、逐段打分。慢（73 篇 ~340 ms），但不需要任何额外文件，
 * 所以它定义了「正确答案」：索引路径必须与它逐条相同（`search-equivalence.test.js` 钉住）。
 *
 * 打分与切词一律从 `search-terms.js` 取 —— 与索引路径共用同一份词干化与同一张种类权重表。
 */

import { markedSegments } from './blocks.js'
import { readSearchMarkdown } from './search-source.js'
import {
  clampSearchOffset, clampSnippetChars, degradedMinHits, isPlainWord, kindWeightOf, parseQuery,
  scoreOfBlock, scoreSegment, SCORING_VERSION, snippetOf, stemOf, withPartialHitBoost,
} from './search-terms.js'
import { hydrateDocument } from './portable.js'

/**
 * 扫一遍候选篇，给出**整条全序**（不切片、不截片段）。
 *
 * 全序的定序键与索引路径逐项相同：得分降序 → 论文相关度 → 篇 id → 篇内块序号。
 * 最后两项让同分时两条路径排出**同一条序列** —— 否则同一个 offset 在两边指向不同位置，
 * 翻页就不可复现。
 *
 * @param {{records: object[], query: string, limit?: number, offset?: number, snippetChars?: number,
 *   skipIds?: Set<string>}} input `skipIds` = 调用方已经证明不可能命中的篇（正文里没有查询
 *   所需的字符）。它们不读盘、不切词，但仍计入 `scanned`：那不是「没搜」，是「搜过、确定不命中」。
 * @returns {Promise<{rows: object[], matched: number, scanned: number, unmarked: string[]}>}
 */
export async function scanMatches(input) {
  // 两遍：先严格 AND，零命中时才放宽到多数单元命中。
  // 为什么不在同一遍里「先试全命中、不中再降级」：那会让 stats（块数/块长/df）在两次
  // 之间累积，BM25 的分母跟着翻倍，分数与索引路径就对不上了。重扫一遍是最不容易错的做法，
  // 而它只在「本来一条都搜不到」的时候发生 —— 那条路上本来就没什么可失去的。
  const strict = await scanOnce(input)
  if (strict.matched > 0) return strict
  const { words, phrases } = parseQuery(input.query ?? '')
  // 单词语查询不存在「部分命中」：退化与严格是同一件事，省一次全库重扫。
  if (words.length + phrases.length <= 1) return strict
  const minHits = degradedMinHits(words.length + phrases.length)
  if (minHits >= words.length + phrases.length) return strict
  const degraded = await scanOnce({ ...input, minHits })
  return degraded.matched > 0
    ? { ...degraded, degraded: true, totalUnits: words.length + phrases.length }
    : strict
}

/**
 * 一趟扫描。\`minHits\` 缺省 = 严格 AND（全部单元命中）。
 */
async function scanOnce({
  records, query, snippetChars, scoringVersion = SCORING_VERSION, skipIds, minHits, order = 'score',
}) {
  const { words, phrases } = parseQuery(query)
  const stemCache = new Map()
  const wantedWords = words.map(term => ({
    term,
    plain: isPlainWord(term),
    stem: isPlainWord(term) ? stemOf(term) : '',
  }))

  // BM25 的分母（块数、平均块长、每词出现在多少块）要在**判定之后**才有，
  // 所以先收集命中量与块长度，第二遍再折算成分数。两遍都在内存里，不额外读盘。

  const stats = { blocks: 0, length: 0, df: new Map() }
  const found = []
  const unmarked = []
  const unreadable = []
  let scanned = 0
  for (const raw of records) {
    const document = hydrateDocument(raw)
    const markdownPath = typeof document.markdownPath === 'string' ? document.markdownPath : ''
    if (markdownPath === '') { unreadable.push(document.pdfName ?? String(raw.id)); continue }
    if (skipIds !== undefined && skipIds.has(raw.id)) {
      scanned += 1
      continue
    }
    let markdown
    // 文件不见了就是这篇搜不到：一次检索不该因为一篇的磁盘问题整次失败。
    try { markdown = await readSearchMarkdown(document) } catch { unreadable.push(document.pdfName ?? String(raw.id)); continue }
    const segments = markedSegments(markdown, { preserveIndent: true })
    if (segments.length === 0) {
      unmarked.push(document.pdfName ?? String(raw.id))
      continue
    }
    scanned += 1
    const rows = []
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]
      const hit = scoreSegment(segment.text, wantedWords, phrases, stemCache, stats, minHits)
      if (hit === null) continue
      rows.push({
        blockId: segment.blockId,
        index,
        flat: hit.flat,
        firstAt: hit.firstAt,
        occurrences: hit.occurrences,
        counts: hit.counts,
        length: hit.length,
        weight: kindWeightOf(segment.blockId),
        // 命中几个查询单元 —— 退化检索靠它把「更全的块」排在前面。
        hitUnits: hit.hitUnits,
        totalUnits: hit.totalUnits,
      })
    }
    if (rows.length === 0) continue
    found.push({ paper: document.pdfName ?? String(raw.id), documentId: raw.id, rows })
  }

  // 第二遍：df / 平均块长都齐了，按选定的评分版本折算。v1 与索引路径的
  // 「出现次数 × 种类权重」逐字节相同；v2 是 Σ BM25 × 种类权重。
  const averageLength = stats.blocks > 0 ? stats.length / stats.blocks : 0
  for (const entry of found) {
    for (const row of entry.rows) {
      row.score = withPartialHitBoost(scoreOfBlock({
        occurrences: row.occurrences,
        weight: row.weight,
        termFrequencies: row.counts,
        documentFrequencies: stats.df,
        blockCount: stats.blocks,
        blockLength: row.length,
        averageLength,
        scoringVersion,
      }), row)
    }
    entry.rank = entry.rows.reduce((sum, row) => sum + row.score, 0)
  }

  // 论文之间按整篇得分排：paperRank 回答「哪几篇最相关」，与段落的 score 是两件事。
  // 篇级定序与索引路径逐项相同：整篇得分降序 → 篇名 → 篇 id。
  found.sort((a, b) => b.rank - a.rank
    || a.paper.localeCompare(b.paper)
    || a.documentId.localeCompare(b.documentId))
  const paperRankOf = new Map(found.map((entry, index) => [entry.documentId, index + 1]))

  const ordered = []
  for (const entry of found) {
    for (const row of entry.rows) {
      ordered.push({
        paper: entry.paper,
        documentId: entry.documentId,
        blockId: row.blockId,
        index: row.index,
        paperRank: paperRankOf.get(entry.documentId) ?? 1,
        score: row.score,
        flat: row.flat,
        firstAt: row.firstAt,
        hitUnits: row.hitUnits,
        totalUnits: row.totalUnits,
      })
    }
  }
  ordered.sort((a, b) => (order === 'paper' ? a.paperRank - b.paperRank : 0)
    || b.score - a.score
    || a.paperRank - b.paperRank
    || a.documentId.localeCompare(b.documentId)
    || a.index - b.index)

  return { rows: ordered, matched: ordered.length, scanned, unmarked, unreadable }
}

/**
 * 把一条全序切成这一页，并给每条补上片段。
 *
 * 片段只给这一页做：全量 556 条都截一遍是白花的钱。两条路径共用它，片段的截法才不会分叉。
 *
 * @param {{rows: object[], offset: number, limit: number, snippetChars: number}} input
 */
export function pageOf({ rows, offset, limit, snippetChars }) {
  const width = clampSnippetChars(snippetChars)
  return rows.slice(offset, offset + limit).map(row => ({
    paper: row.paper,
    documentId: row.documentId,
    blockId: row.blockId,
    paperRank: row.paperRank,
    score: Math.round(row.score * 100) / 100,
    snippet: snippetOf(row.flat, row.firstAt, width),
    // 只在部分命中时回：全词命中是常态，写出来只是噪声。
    ...(Number.isFinite(row.hitUnits) && Number.isFinite(row.totalUnits) && row.hitUnits < row.totalUnits
      ? { matched: row.hitUnits + '/' + row.totalUnits }
      : {}),
  }))
}

export { clampSearchOffset }
