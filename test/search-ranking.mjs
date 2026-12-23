/**
 * 一次查询的**排序构成**报告（手动诊断工具，不进 npm test）。
 *
 *     node test/search-ranking.mjs                      # 真实库 + 默认查询
 *     node test/search-ranking.mjs temporal memory      # 换查询
 *     node test/search-ranking.mjs --root=C:\\path\\to\\runtime LoCoMo
 *
 * 为什么要有它：评分参数（`SCORING_VERSION` / `BM25_B` / `BM25_K1` / `KIND_WEIGHT`）没有绝对对错，
 * 只有「换了一组值，排序变成什么样」。改之前跑一遍、改完再跑一遍，diff 就是那次改动的全部后果 ——
 * 否则每次调参都只能临时写脚本，跑完就丢，下次还是从零开始。
 *
 * 走的是扫描路径（它定义正确答案；索引必须与它逐条相同，见 search-equivalence.test.js）。
 * 想看两者是否一致，用 `--compare`：同时跑一遍索引，不一致就报出来。
 * 想看「换回旧评分会怎样」，用 `--scoring=1`（现行是 2）。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

import { hydrateDocument } from '../lib/portable.js'
import { PaperRepository } from '../lib/storage.js'
import { queryIndex, syncIndex } from '../lib/search-index.js'
import { scanMatches } from '../lib/search-scan.js'
import { SCORING_VERSION, snippetOf } from '../lib/search-terms.js'

const args = process.argv.slice(2)
let root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'runtime', 'dsh-paper')
let top = 20
let compare = false
let scoringVersion = SCORING_VERSION
const queries = []
for (const arg of args) {
  if (arg.startsWith('--root=')) root = arg.slice('--root='.length)
  else if (arg.startsWith('--top=')) top = Number(arg.slice('--top='.length)) || 20
  else if (arg.startsWith('--scoring=')) scoringVersion = Number(arg.slice('--scoring='.length))
  else if (arg === '--compare') compare = true
  else queries.push(arg)
}
if (queries.length === 0) queries.push('temporal', 'memory')

const KIND = { h: '标题', p: '正文', l: '列表', e: '公式', t: '表格', f: '图注', c: '代码', r: '参考文献', n: '注' }
const labelOf = blockId => KIND[/^p\d+-([a-z])\d+$/.exec(blockId)?.[1]] ?? '未知?'

const repository = new PaperRepository(root)
const state = await repository.snapshot()
const records = Object.values(state.documents).filter(record => record && typeof record.id === 'string')
if (records.length === 0) {
  console.error('这个 runtime 里没有论文：' + root)
  process.exit(1)
}

const documents = []
for (const record of records) {
  const document = hydrateDocument(record)
  if (typeof document.markdownPath !== 'string' || document.markdownPath === '') continue
  documents.push({ documentId: record.id, markdownPath: document.markdownPath, pdfName: document.pdfName })
}

for (const query of queries) {
  const started = Date.now()
  const scanned = await scanMatches({ records, query, scoringVersion })
  const elapsed = Date.now() - started
  console.log('')
  console.log('== ' + JSON.stringify(query) + '（评分 v' + scoringVersion + '）：' + scanned.matched
    + ' 处命中 / ' + scanned.scanned + ' 篇，扫描 ' + elapsed + ' ms')
  if (scanned.matched === 0) continue
  const kinds = new Map()
  for (const row of scanned.rows.slice(0, top)) {
    const label = labelOf(row.blockId)
    kinds.set(label, (kinds.get(label) ?? 0) + 1)
  }
  for (const [index, row] of scanned.rows.slice(0, top).entries()) {
    const snippet = snippetOf(row.flat, row.firstAt, 60).replace(/\s+/g, ' ')
    console.log(
      String(index + 1).padStart(2) + '. ' + row.score.toFixed(2).padStart(6)
      + '  ' + labelOf(row.blockId).padEnd(4) + '  ' + row.paper + ':' + row.blockId
      + '  ' + snippet,
    )
  }
  console.log('   top-' + Math.min(top, scanned.matched) + ' 构成：'
    + [...kinds].map(([label, count]) => label + ' ' + count).join(' / '))

  if (!compare) continue
  const manifest = await syncIndex({ root, documents })
  const indexed = await queryIndex({
    root, manifest, documents, query, limit: top, offset: 0, snippetChars: 60, scoringVersion,
  })
  if (indexed === null) {
    console.log('   索引：答不了这次查询（词组 / 非 ASCII / 落后于库），只能走扫描')
    continue
  }
  const same = indexed.hits.length === scanned.rows.slice(0, top).length
    && indexed.hits.every((hit, index) => hit.blockId === scanned.rows[index].blockId
      && hit.documentId === scanned.rows[index].documentId)
  console.log('   索引：' + (same ? '与扫描逐条相同' : '⚠️ 与扫描不一致（这是 bug，不是参数问题）'))
}
