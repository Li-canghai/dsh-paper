/**
 * 索引的构建与查询耗时（手动跑的基准，不进 `npm test`）。
 *
 *   node test/search-index.perf.mjs [篇数]
 *
 * 造 N 篇合成论文（每篇 12 块、约 200 词）落到临时目录，量三件事：全量构建、无变化同步、
 * 一次单词查询（含出片段）。真实库的对照数字（73 篇 / 8.2 MB / 18,080 块）写在 README §7：
 * 构建 ~1.8 s、无变化同步 ~24 ms、查询 54–84 ms（改前扫描 460–643 ms）。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { queryIndex, rebuildIndex, syncIndex } from '../lib/search-index.js'
import { searchIndexRoot } from '../lib/store-paths.js'

const COUNT = Number(process.argv[2] ?? 200)
const WORDS = 'temporal decay memory entropy agent recall dialogue context retrieval'.split(' ')

function paperOf(index) {
  const lines = []
  for (let block = 0; block < 12; block += 1) {
    lines.push(`<!-- b:p${block + 1}-p1 -->`)
    const body = []
    for (let word = 0; word < 18; word += 1) body.push(WORDS[(index + block + word) % WORDS.length])
    lines.push(body.join(' ') + ' ' + index)
    lines.push('')
  }
  return lines.join('\n')
}

const base = mkdtempSync(join(tmpdir(), 'dsh-paper-index-perf-'))
try {
  const root = join(base, 'runtime')
  const papers = join(base, 'papers')
  mkdirSync(papers, { recursive: true })
  const sources = []
  for (let index = 0; index < COUNT; index += 1) {
    const documentId = String(index).padStart(64, '0')
    const markdownPath = join(papers, documentId + '.md')
    writeFileSync(markdownPath, paperOf(index))
    sources.push({ documentId, markdownPath, pdfName: documentId + '.pdf' })
  }

  let started = Date.now()
  const manifest = await rebuildIndex({ root, documents: sources })
  const buildMs = Date.now() - started

  started = Date.now()
  await syncIndex({ root, documents: sources })
  const syncMs = Date.now() - started

  const times = []
  let sampled = 0
  for (const query of ['tempor', 'memori', 'agent']) {
    for (let round = 0; round < 5; round += 1) {
      started = Date.now()
      const result = await queryIndex({ root, manifest, documents: sources, query, limit: 20, offset: 0, snippetChars: 90 })
      times.push(Date.now() - started)
      if (result !== null) sampled += 1
    }
  }
  times.sort((a, b) => a - b)
  console.log(`docs=${COUNT} blocks=${manifest.totalBlocks} tokens=${manifest.totalTokens}`)
  console.log(`rebuild=${buildMs}ms  sync(no change)=${syncMs}ms`)
  console.log(`query p50=${times[Math.floor(times.length / 2)]}ms p95=${times[Math.floor(times.length * 0.95)]}ms  answered=${sampled}/${times.length}`)
  let bytes = 0
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else bytes += statSync(path).size
    }
  }
  walk(searchIndexRoot(root))
  console.log(`index size=${(bytes / 1048576).toFixed(2)} MB`)
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
