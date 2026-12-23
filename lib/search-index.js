/** Rebuildable SQLite inverted index. Tokenization and ranking are shared with the scan fallback. */

import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { sourceFingerprintOf, sourceFingerprintsOf } from './search-fast-sync.js'
import { databaseRead, databaseWrite } from './search-database.js'

import { markedSegments } from './blocks.js'
import { createConcurrencyGate } from './concurrency-gate.js'
import { readSearchMarkdown, searchContentFingerprint } from './search-source.js'
import {
  degradedMinHits, hasCjk, isPlainWord, isRequiredWord, kindWeightOfLetter, meetsThreshold, parseQuery, SCORING_VERSION,
  scoreOfBlock, scoreSegment, snippetOf, stemOf, termFrequencies, TOKENIZER_VERSION, tokenizeBlock,
  withPartialHitBoost,
} from './search-terms.js'

/** Indexed data format and tokenizer versions invalidate derived rows; scoring changes do not. */
export const INDEX_SCHEMA_VERSION = 4

const writeGate = createConcurrencyGate(1)

/** A short-lived pagination cache, checked against the committed database generation. */
let lastSync = null

/** Document metadata rejected by a query is rebuilt on the next alignment; keys include the library root. */
const brokenDocNos = new Set()

/** Initial-character grouping for diagnostic compatibility; production lookups query exact terms. */
export function shardKeyOf(term) {
  const first = String(term).slice(0, 1)
  return /^[a-z0-9]$/.test(first) ? first : '_'
}

/** Markdown 字节的 SHA-256 —— 失效判据是**内容**，不是时间戳。 */
export function hashMarkdown(markdown) {
  return createHash('sha256').update(String(markdown), 'utf8').digest('hex')
}

/**
 * 一个块列表 → 该篇的倒排与块长度。
 *
 * 切词走 `tokenizeBlock`（与扫描打分同一个函数），所以同一段文字在两条路径上切出的词
 * 必然相同 —— 这是等价性测试能成立的前提。
 *
 * @param {unknown} markdown 已打块标记的 Markdown。
 * @returns {{postings: Map<string, number[]>, lens: number[], kinds: string[], blockCount: number,
 *   tokens: number, cjk: boolean}}
 */
export function buildDocument(markdown) {
  const segments = markedSegments(markdown, { preserveIndent: true })
  const postings = new Map()
  const lens = []
  const kinds = []
  let tokens = 0
  // 正文里有没有 CJK 字符：含中文的查询据此跳过整篇（见 `hasCjk`）。
  let cjk = false
  for (let index = 0; index < segments.length; index += 1) {
    const { flat, tokens: list } = tokenizeBlock(segments[index].text)
    if (!cjk && hasCjk(flat)) cjk = true
    lens.push(list.length)
    tokens += list.length
    // 块种类字母（`p3-t2` 的 `t`）：打分要按种类降权，而倒排里只有块序号。
    const letter = /^p\d+-([a-z])\d+$/.exec(segments[index].blockId)?.[1] ?? 'p'
    kinds.push(letter)
    for (const [stem, count] of termFrequencies(list)) {
      let flat = postings.get(stem)
      if (flat === undefined) { flat = []; postings.set(stem, flat) }
      flat.push(index, count)
    }
  }
  return { postings, lens, kinds, blockCount: segments.length, tokens, cjk }
}

function compatibleManifest(parsed) {
  if (parsed?.schemaVersion !== INDEX_SCHEMA_VERSION || parsed.tokenizerVersion !== TOKENIZER_VERSION
    || !parsed.docs || typeof parsed.docs !== 'object' || Array.isArray(parsed.docs)) return null
  return parsed
}

/**
 * 读 manifest；读不懂、版本对不上、形状不对，一律 `null`（调用方据此重建或走扫描）。
 *
 * 🔴 **不抛**：索引是可选的，一句「这文件是半份」不该让一次检索失败。
 */
export async function readManifest(root) {
  try {
    return await databaseRead(root, (_db, prepare) => {
      const row = prepare("SELECT value FROM metadata WHERE key='manifest'").get()
      if (!row) return null
      return compatibleManifest(JSON.parse(row.value))
    })
  } catch { return null }
}

function stampVersions(manifest) {
  return Object.assign(manifest, { schemaVersion: INDEX_SCHEMA_VERSION, tokenizerVersion: TOKENIZER_VERSION,
    scoringVersion: SCORING_VERSION, builtAt: new Date().toISOString(), generation: randomUUID() })
}

export async function writeManifest(root, manifest) {
  return databaseWrite(root, (_db, prepare) => {
    prepare("INSERT OR REPLACE INTO metadata(key, value) VALUES ('manifest', ?)").run(JSON.stringify(stampVersions(manifest)))
  })
}

/** Diagnostic view for inspecting a term's initial-character group. Search reads exact terms. */
export async function readShard(root, key) {
  try {
    return await databaseRead(root, (_db, prepare) => {
      const byTerm = new Map()
      for (const row of prepare('SELECT term, doc_no, block_index, tf FROM postings ORDER BY term, doc_no, block_index').iterate()) {
        if (shardKeyOf(row.term) !== key) continue
        if (!byTerm.has(row.term)) byTerm.set(row.term, [])
        byTerm.get(row.term).push(row.doc_no, row.block_index, row.tf)
      }
      return byTerm.size > 0 ? [...byTerm] : null
    })
  } catch { return null }
}

/**
 * 一次读出全库的块长度元数据。
 *
 * 对齐循环要按 docNo 逐篇比对来源指纹；每篇单独查一次会为每一篇开一次数据库连接，
 * 万篇量级下这条开销比比对本身大得多。读不懂的行直接跳过 —— 与 readDoc 返回 null 同义。
 */
async function readDocMetaMany(root) {
  const result = new Map()
  try {
    await databaseRead(root, (_db, prepare) => {
      for (const row of prepare('SELECT doc_no, value FROM documents').iterate()) {
        try {
          const parsed = JSON.parse(row.value)
          if (Array.isArray(parsed?.lens) && Array.isArray(parsed?.kinds) && parsed.kinds.length === parsed.lens.length) {
            result.set(row.doc_no, parsed)
          }
        } catch { /* 读不懂的行当作没有元数据，与 readDoc 一致 */ }
      }
    })
  } catch { /* 表不存在等情形一律当作没有元数据 */ }
  return result
}

export async function readDoc(root, docNo) {
  try {
    return await databaseRead(root, (_db, prepare) => {
      const row = prepare('SELECT value FROM documents WHERE doc_no=?').get(docNo)
      if (!row) return null
      const parsed = JSON.parse(row.value)
      if (!Array.isArray(parsed?.lens) || !Array.isArray(parsed.kinds) || parsed.kinds.length !== parsed.lens.length) return null
      return parsed
    })
  } catch { return null }
}

/** Clear derived rows atomically; preserve the library and legacy index files. */
export async function clearIndex(root) {
  lastSync = null
  for (const key of brokenDocNos) if (key.startsWith(root + '\0')) brokenDocNos.delete(key)
  return databaseWrite(root, db => db.exec('DELETE FROM postings; DELETE FROM documents; DELETE FROM metadata;'))
}

export async function writeDocumentPostings({ root, docNo, postings }) {
  return databaseWrite(root, (_db, prepare) => {
    prepare('DELETE FROM postings WHERE doc_no=?').run(docNo)
    const insert = prepare('INSERT INTO postings(term, doc_no, block_index, tf) VALUES (?, ?, ?, ?)')
    for (const [term, flat] of postings) {
      for (let index = 0; index < flat.length; index += 2) insert.run(term, docNo, flat[index], flat[index + 1])
    }
    return { shardKeys: [...new Set([...postings.keys()].map(shardKeyOf))].sort() }
  })
}

export async function dropDocumentPostings({ root, docNo }) {
  return databaseWrite(root, (_db, prepare) => prepare('DELETE FROM postings WHERE doc_no=?').run(docNo))
}

export async function writeDocMeta({ root, docNo, ...meta }) {
  return databaseWrite(root, (_db, prepare) => prepare('INSERT OR REPLACE INTO documents(doc_no, value) VALUES (?, ?)')
    .run(docNo, JSON.stringify({ ...meta, builtAt: new Date().toISOString() })))
}

export async function writeDocument({ root, docNo, documentId, markdown, contentHash, sourceFingerprint = null }) {
  return databaseWrite(root, async () => {
    const built = buildDocument(markdown)
    const { shardKeys } = await writeDocumentPostings({ root, docNo, postings: built.postings })
    await writeDocMeta({ root, docNo, documentId, contentHash, sourceFingerprint,
      lens: built.lens, kinds: built.kinds, tokens: built.tokens, blockCount: built.blockCount, shardKeys })
    return { docNo, blockCount: built.blockCount, tokens: built.tokens, cjk: built.cjk, shardKeys }
  })
}

export async function dropDocument({ root, docNo }) {
  return databaseWrite(root, async (_db, prepare) => {
    await dropDocumentPostings({ root, docNo })
    prepare('DELETE FROM documents WHERE doc_no=?').run(docNo)
  })
}

function emptyManifest() {
  return { nextDocNo: 1, totalBlocks: 0, totalTokens: 0, docs: {} }
}

/** 重算 manifest 的两个总量（增量写之后要跟着更新，BM25 的 avgdl 用它）。 */
function refold(manifest) {
  let totalBlocks = 0
  let totalTokens = 0
  for (const entry of Object.values(manifest.docs)) {
    totalBlocks += Number.isFinite(entry?.blockCount) ? entry.blockCount : 0
    totalTokens += Number.isFinite(entry?.tokens) ? entry.tokens : 0
  }
  manifest.totalBlocks = totalBlocks
  manifest.totalTokens = totalTokens
  return manifest
}

/** Fingerprint both inputs; compute repaired views only for changed papers and returned snippets. */
async function markdownOf(document) {
  const bytes = typeof document.markdown === 'string' ? document.markdown : await readFile(document.markdownPath)
  const hash = createHash('sha256').update(bytes)
  const content = await searchContentFingerprint(document)
  if (content !== '') hash.update('\0').update(content)
  return {
    contentHash: hash.digest('hex'),
    text: async () => readSearchMarkdown(document, typeof bytes === 'string' ? bytes : bytes.toString('utf8')),
  }
}

export async function rebuildIndex(input) {
  return writeGate.run(() => databaseWrite(input.root, () => rebuildAligned(input)))
}

async function rebuildAligned({ root, documents }) {
  await clearIndex(root)
  const manifest = emptyManifest()
  for (const document of documents) {
    // 源文件读不到：跳过它，不让一篇缺文件把整次重建打死（见 alignIndex 同名判据）。
    const source = await markdownOf(document).catch(() => null)
    if (source === null) continue
    const docNo = manifest.nextDocNo++
    const built = await writeDocument({ root, docNo, documentId: document.documentId,
      markdown: await source.text(), contentHash: source.contentHash,
      sourceFingerprint: await sourceFingerprintOf(document) })
    manifest.docs[document.documentId] = { docNo, contentHash: source.contentHash,
      blockCount: built.blockCount, tokens: built.tokens, cjk: built.cjk }
  }
  await writeManifest(root, refold(manifest))
  return manifest
}

/** Plan outside the write transaction, then commit all changes atomically. A filtered query must still supply the full library here. */
export async function syncIndex({ root, documents, reuseMs = 0 }) {
  return writeGate.run(() => syncAligned({ root, documents, reuseMs }))
}

/** A pagination cache may be reused only while its committed database generation still exists. */
async function databaseMatches(root, manifest) {
  const actual = await readManifest(root)
  return actual !== null && actual.generation === manifest.generation
}

/** 整库对齐（`syncIndex` 的入口）：同样走「算在事务外、写进短事务」两段。 */
async function syncAligned({ root, documents, reuseMs }) {
  const key = root + '|' + documents.map(document => document.documentId).join(',')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const plan = await planAligned({ root, documents, reuseMs })
    if (plan.kind === 'reuse') {
      lastSync = { key, at: Date.now(), manifest: plan.manifest }
      return plan.manifest
    }
    const manifest = await applyAligned(plan)
    if (manifest === null) continue
    lastSync = { key, at: Date.now(), manifest }
    return manifest
  }
  throw new Error('Search index alignment kept being invalidated by concurrent writers')
}

/**
 * 对齐的**算**：只读文件、不碰数据库。
 *
 * 这里做的全是慢活（逐篇 stat、读 Markdown、切词、建倒排），放到事务外，
 * 写锁因此不再覆盖它们。返回的是「要写什么」，不是「已经写了」。
 */
async function planAligned({ root, documents, reuseMs }) {
  const key = root + '|' + documents.map(document => document.documentId).join(',')
  if (reuseMs > 0 && lastSync !== null && lastSync.key === key && Date.now() - lastSync.at < reuseMs) {
    if (await databaseMatches(root, lastSync.manifest)) return { kind: 'reuse', root, manifest: lastSync.manifest }
  }
  const existing = await readManifest(root)
  // 没有库就先建：重建本身就是「全量计划 + 一次落盘」，同样适用两段式。
  if (existing === null) {
    const manifest = emptyManifest()
    const writes = []
    for (const document of documents) {
      const source = await markdownOf(document).catch(() => null)
      if (source === null) continue
      const docNo = manifest.nextDocNo++
      const markdown = await source.text()
      const built = buildDocument(markdown)
      writes.push({ docNo, documentId: document.documentId, contentHash: source.contentHash,
        fingerprint: await sourceFingerprintOf(document), built })
      manifest.docs[document.documentId] = { docNo, contentHash: source.contentHash,
        blockCount: built.blockCount, tokens: built.tokens, cjk: built.cjk }
    }
    return { kind: 'rebuild', root, generation: null, manifest: refold(manifest), writes, removals: [] }
  }
  return { ...await alignPlan({ root, documents, manifest: existing }), root }
}

/**
 * 对齐的**写**：短事务，只落盘。慢活（读文件、切词、建倒排）已经在 planAligned 里做完了。
 *
 * 🔴 **代次比对是这条拆分的正确性前提**：计划是照着算的时候那份 manifest 做的，
 * 若期间别处（另一个进程、另一次同步）推进了代次，这份计划就建立在过期视图上 ——
 * 此时把它的倒排写进去，会得到「新倒排 + 别的写者改过的块长表」这种自相矛盾的库。
 * 所以落盘前再读一次代次，不一致就返回 null，让调用方重算。
 *
 * 重建时也要确认没有别的写者先恢复有效索引，否则不能按过期计划清库。
 */
async function applyAligned(plan) {
  return databaseWrite(plan.root, (db, prepare) => {
    // 只把坏数据视为需要重建；读取失败必须中止事务。
    const row = prepare("SELECT value FROM metadata WHERE key='manifest' AND json_valid(value)").get()
    const current = row === undefined ? null : compatibleManifest(JSON.parse(row.value))
    if (plan.kind === 'rebuild') {
      if (current !== null) return null
      db.exec('DELETE FROM postings; DELETE FROM documents;')
    } else if (current === null || current.generation !== plan.generation) return null
    const insert = prepare('INSERT INTO postings(term, doc_no, block_index, tf) VALUES (?, ?, ?, ?)')
    for (const write of plan.writes) {
      prepare('DELETE FROM postings WHERE doc_no=?').run(write.docNo)
      for (const [term, flat] of write.built.postings) {
        for (let index = 0; index < flat.length; index += 2) insert.run(term, write.docNo, flat[index], flat[index + 1])
      }
      prepare('INSERT OR REPLACE INTO documents(doc_no, value) VALUES (?, ?)').run(write.docNo,
        JSON.stringify({ documentId: write.documentId, contentHash: write.contentHash,
          sourceFingerprint: write.fingerprint, lens: write.built.lens, kinds: write.built.kinds,
          tokens: write.built.tokens, blockCount: write.built.blockCount,
          shardKeys: [...new Set([...write.built.postings.keys()].map(key => /^[a-z0-9]$/.test(key[0]) ? key[0] : '_'))].sort(),
          builtAt: new Date().toISOString() }))
    }
    for (const removal of plan.removals ?? []) {
      prepare('DELETE FROM postings WHERE doc_no=?').run(removal.docNo)
      prepare('DELETE FROM documents WHERE doc_no=?').run(removal.docNo)
    }
    // 🔴 必须过 stampVersions：它负责发新代次（分页缓存据此失效）与写入 schema/tokenizer 版本
    // （旧库据此判定要不要整体重建）。直接序列化 plan.manifest 会漏掉这两件事。
    stampVersions(plan.manifest)
    prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run('manifest', JSON.stringify(plan.manifest))
    return plan.manifest
  })
}

async function alignPlan({ root, documents, manifest: existing }) {
  const manifest = existing
  let changed = false
  const writes = []
  const seen = new Set()
  // 元数据一次读完：逐篇 readDoc 会为每一篇开一次连接，万篇就是上万次。
  const storedMeta = await readDocMetaMany(root)
  // 指纹也一次取完：逐篇 await 是「每篇等两个 stat 的往返」，万篇实测 1325 ms，
  // 而它落在每次检索之前的同步里。并发取同一批是 78 ms（同机实测），口径逐字不变。
  const fingerprints = await sourceFingerprintsOf(documents)
  for (const document of documents) {
    seen.add(document.documentId)
    const entry = manifest.docs[document.documentId]
    const broken = entry !== undefined && brokenDocNos.has(root + '\0' + entry.docNo)
    const previousMeta = typeof document.markdown === 'string' ? undefined : storedMeta.get(entry?.docNo)
    const currentFingerprint = fingerprints.get(document.documentId)
    if (entry !== undefined && !broken && previousMeta?.sourceFingerprint === currentFingerprint && currentFingerprint !== undefined
      && previousMeta?.sourceFingerprint !== undefined) continue
    // 源文件暂时读不到（正在重解析、正在被移动）：保留上一次的倒排，不让整次同步失败。
    // 宁可这一篇短暂地陈旧，也不要整个检索面在那一刻全部失效。
    const source = await markdownOf(document).catch(() => null)
    if (source === null) continue
    const contentHash = source.contentHash
    // 哈希一致**且**没被查询记过「块长表坏了」= 这篇什么都不用做（连正文都不解）。
    if (entry !== undefined && entry.contentHash === contentHash && !broken) continue
    const docNo = entry !== undefined ? entry.docNo : manifest.nextDocNo
    if (entry === undefined) manifest.nextDocNo += 1
    // 🔴 这里**只算不写**：切词与倒排构建是最慢的一段，它必须留在事务外。
    const built = buildDocument(await source.text())
    writes.push({ docNo, documentId: document.documentId, contentHash, built,
      fingerprint: currentFingerprint ?? null })
    manifest.docs[document.documentId] = {
      docNo, contentHash, blockCount: built.blockCount, tokens: built.tokens, cjk: built.cjk,
    }
    changed = true
  }
  // 不在这一批里的篇 = 已经从库里删掉了（`documents` 是整库，见上面的说明）。
  const removals = []
  for (const documentId of Object.keys(manifest.docs)) {
    if (seen.has(documentId)) continue
    removals.push({ docNo: manifest.docs[documentId].docNo, documentId })
    delete manifest.docs[documentId]
    changed = true
  }
  if (!changed) return { kind: 'reuse', manifest }
  refold(manifest)
  return { kind: 'align', generation: existing.generation, manifest, writes, removals }
}

/** Fetch only the requested stems through the term primary key; values retain the shared flat triple format. */
export async function readPostings({ root, terms }) {
  return databaseRead(root, (_db, prepare) => {
    const result = new Map()
    const select = prepare('SELECT doc_no, block_index, tf FROM postings WHERE term=? ORDER BY doc_no, block_index')
    for (const term of new Set(terms)) {
      const flat = []
      for (const row of select.iterate(term)) flat.push(row.doc_no, row.block_index, row.tf)
      if (flat.length > 0) result.set(term, flat)
    }
    return result
  })
}

/** 本批文档里「有正文但没有块标记」的那些 —— 与扫描路径的 unmarked 同一口径。 */
function unmarkedOf(manifest, byId) {
  const unmarked = []
  for (const [documentId, record] of byId) {
    const entry = manifest.docs[documentId]
    if (entry !== undefined && entry.blockCount === 0) unmarked.push(record.pdfName ?? documentId)
  }
  return unmarked
}

/**
 * 用索引回答一次查询。**答不了就返回 null**，由调用方退回扫描。
 *
 * 答不了的情形都是「倒排里没有这个信息」而不是「出错了」：
 *   - 词组（`"temporal decay"`）：词组要按原文子串校验，倒排没有位置信息；
 *   - 非纯 ASCII 词（中文、带连字符）：那是子串语义，不是词干；
 *   - 范围内有某篇不在索引里：说明索引落后于库，宁可整次退回，也不给出少了几篇的结果；
 *   - 页面上的块 id 对不上：索引与正文已经不一致。
 *
 * 反过来，**范围外**的候选（筛过的检索、已删除篇留下的孤儿三元组）一律静默丢弃：
 * 那只是「分片里有、这次不关心」，不是「索引坏了」。
 *
 * 打分与扫描**逐项一致**：出现次数（各词 tf 求和）× 块种类权重。块 id 不出现在倒排里 ——
 * 只有当页确定之后才去读那几篇的正文，块 id 与片段都在那时才产生。
 *
 * @param {{root: string, manifest: object, documents: Array<{documentId: string, markdownPath: string, pdfName?: string}>,
 *   query: string, limit: number, offset: number, snippetChars: number}} input
 * @returns {Promise<null | {hits: object[], matched: number, offset: number, scanned: number, unmarked: string[]}>}
 */
export async function queryIndex(input) {
  try {
    return await databaseRead(input.root, async () => {
      const current = await readManifest(input.root)
      if (!current || current.generation !== input.manifest?.generation) return null
      return queryAligned(input)
    })
  } catch { return null }
}

async function queryAligned(input) {
  // 与扫描路径同一套两遍策略（必须一致，否则两条路径给出不同答案）：
  // 先严格 AND；零命中时只保留多数查询单元命中的候选。
  const strict = await queryIndexOnce(input)
  if (strict === null) return null
  if (strict.matched > 0) return strict
  const { words, phrases } = parseQuery(input.query ?? '')
  if (words.length + phrases.length <= 1) return strict
  const minHits = degradedMinHits(words.length + phrases.length)
  if (minHits >= words.length + phrases.length) return strict
  const degraded = await queryIndexOnce({ ...input, minHits })
  if (degraded === null) return null
  return degraded.matched > 0
    ? { ...degraded, degraded: true, totalUnits: words.length + phrases.length }
    : strict
}

async function queryIndexOnce({ root, manifest, documents, query, limit, offset, snippetChars, scoringVersion = SCORING_VERSION, minHits, order = 'score' }) {
  const { words, phrases } = parseQuery(query)
  if (words.length === 0) return null
  if (phrases.length > 0) return null
  const wanted = words.map(term => ({ term, plain: isPlainWord(term), stem: isPlainWord(term) ? stemOf(term) : '' }))
  if (wanted.some(word => !word.plain)) return null

  const byId = new Map()
  for (const document of documents) byId.set(document.documentId, document)
  // 范围内的每一篇都必须在索引里：缺了就说明索引落后于库，宁可整次退回扫描，
  // 也不给出一份「少了几篇」的结果。
  const owned = new Set()
  for (const documentId of byId.keys()) {
    const entry = manifest.docs[documentId]
    if (entry === undefined) return null
    if (!Number.isSafeInteger(entry.blockCount) || entry.blockCount < 0 || !Number.isSafeInteger(entry.tokens) || entry.tokens < 0) {
      brokenDocNos.add(root + '\0' + entry.docNo)
      return null
    }
    owned.add(entry.docNo)
  }

  const stems = wanted.map(word => word.stem)
  const postings = await readPostings({ root, terms: stems })
  const unmarked = unmarkedOf(manifest, byId)
  const scanned = byId.size - unmarked.length
  // 🔴 没有倒排的词在**严格**那趟是零命中的充分条件（那个词全库都不出现），
  // 退化那趟则按多数词阈值判断；普通词可以缺失，数字标识仍须保留。
  // 所以这一趟按「缺词还能不能达标」决定：缺的超过容忍量，直接零命中；
  // 否则把缺的词从候选集里剔掉，只在剩下的词上取并集。
  const missingStems = stems.filter(stem => !postings.has(stem))
  const totalUnits = stems.length
  if (missingStems.length > 0) {
    const hitUnitsMax = totalUnits - missingStems.length
    if (!meetsThreshold(hitUnitsMax, totalUnits, minHits)) return { hits: [], matched: 0, offset, scanned, unmarked }
  }
  const liveStems = stems.filter(stem => postings.has(stem))
  if (liveStems.length === 0) return { hits: [], matched: 0, offset, scanned, unmarked }

  // 逐词一张 (docNo:blockIdx) → tf 表，然后取交：多词是「同一段里都出现」。
  // 🔴 缺倒排的词要落成**空表**，不能留 undefined：退化那趟允许缺词（上面只校验「缺的没超过
  // 容忍量」），于是这里必须按全部 stems 建表 —— 空表既不出候选（等于把缺词剔出并集，
  // 与上面的注释同一件事），也不进 counts（hitUnits 只数真实出现的词）。
  // 直接取 postings.get(stem) 而不兜底，下一次读 flat.length 就是 TypeError；
  // 实测「temporal + 库里不存在的词」这类查询会整次退回扫描（答案仍对，但慢一个数量级）。
  const tables = stems.map(stem => {
    const flat = postings.get(stem) ?? []
    const table = new Map()
    for (let index = 0; index < flat.length; index += 3) {
      if (owned.has(flat[index])) table.set(`${flat[index]}:${flat[index + 1]}`, flat[index + 2])
    }
    return table
  })
  // 🔴 候选集的取法随阈值走：
  //   严格（minHits 未给 / = 全部）：取交 —— 「同一段里都出现」。
  //   退化（minHits 较小）：取并，再按「这段命中了几个词」筛到达标的那些。
  // 两趟都只保留范围内的篇（见下面的 owned 过滤）。
  const strictAll = !Number.isFinite(minHits) || minHits >= tables.length
  let candidates
  if (strictAll) {
    candidates = [...tables[0].keys()]
    for (let index = 1; index < tables.length; index += 1) candidates = candidates.filter(key => tables[index].has(key))
  } else {
    const seen = new Set()
    candidates = []
    for (const table of tables) {
      for (const key of table.keys()) {
        if (seen.has(key)) continue
        seen.add(key)
        candidates.push(key)
      }
    }
    // 只留命中数达标的（表格里没有 = 这个词在这块没出现；表里只放命中的词）。
    candidates = candidates.filter(key => {
      let hit = 0
      for (const table of tables) if (table.has(key)) hit += 1
      return meetsThreshold(hit, totalUnits, minHits)
    })
  }
  // 只留**范围内的篇**：分片里还躺着别的篇（这次只查一部分 papers / collection / 阅读状态），
  // 也可能躺着孤儿三元组（manifest 里已经没有这个 docNo）。前者不过滤就会给出范围外的命中，
  // 后者不忽略就会让一条脏数据把**每次**检索都打回扫描。
  candidates = candidates.filter(key => owned.has(Number(key.slice(0, key.indexOf(':'))))
    && wanted.every((word, index) => !isRequiredWord(word.term) || tables[index].has(key)))

  const metaCache = new Map()
  const metaOf = async docNo => {
    if (!metaCache.has(docNo)) metaCache.set(docNo, await readDoc(root, docNo))
    return metaCache.get(docNo)
  }
  // BM25 的分母：块数、平均块长（manifest 的两个总量），以及每个查询词出现在多少块里
  // （倒排条数就是它 —— 不用额外存 df 表，天然不会与倒排脱节）。
  let blockCount = 0, tokenCount = 0
  for (const id of byId.keys()) {
    blockCount += manifest.docs[id].blockCount
    tokenCount += manifest.docs[id].tokens
  }
  const averageLength = blockCount > 0 ? tokenCount / blockCount : 0
  const documentFrequencies = new Map()
  for (let index = 0; index < stems.length; index += 1) {
    documentFrequencies.set(stems[index], tables[index].size)
  }

  const rows = []
  for (const key of candidates) {
    const split = key.indexOf(':')
    const docNo = Number(key.slice(0, split))
    const blockIndex = Number(key.slice(split + 1))
    const meta = await metaOf(docNo)
    if (meta === null) {
      // 记一笔让下一次对齐重建这篇；本次整次退回（宁可慢一次，也不给出少几处的结果）。
      brokenDocNos.add(root + '\0' + docNo)
      return null
    }
    // 🔴 块序号必须落在块长表里。越界说明倒排与块长表**不是同一批**：写一篇是先写分片、
    // 后写块长表（这样崩溃只会留下「新倒排 + 旧块长表」，而不是反过来），于是这个窗口里
    // 读者会撞上越界。按 0 长度兜底会算出失真的 BM25 分数与命中数，而且一处都不报错 ——
    // 宁可整次退回扫描（答案对，只是这一次慢）。
    if (!Number.isFinite(meta.lens[blockIndex])) return null
    let occurrences = 0
    let hitUnits = 0
    const counts = new Map()
    for (let index = 0; index < stems.length; index += 1) {
      const tf = tables[index].get(key) ?? 0
      occurrences += tf
      // 只把**真的出现**的词放进 counts：放 0 进去会让 BM25 的 df 查出一个不存在于本块的
      // 词的分布，且退化检索里「命中几个」必须按真实出现数算。
      if (tf > 0) { counts.set(stems[index], tf); hitUnits += 1 }
    }
    const weight = kindWeightOfLetter(meta.kinds[blockIndex])
    const blockLength = meta.lens[blockIndex]
    rows.push({
      docNo,
      blockIndex,
      // hitUnits / totalUnits 必须留在行上：给 hits 标「命中 2/3」时要读它们。
      // 只喂给 withPartialHitBoost（评分用）而不存下来，标注这一侧读到的就是 undefined，
      // 于是每一次部分命中都被当成全部命中（实测：p95 latency reduction 的 197 条全无标注）。
      hitUnits,
      totalUnits,
      score: withPartialHitBoost(scoreOfBlock({
        occurrences, weight,
        termFrequencies: counts,
        documentFrequencies,
        blockCount,
        blockLength,
        averageLength,
        scoringVersion,
      }), { hitUnits, totalUnits }),
    })
  }

  const documentIdOf = new Map()
  for (const [documentId, entry] of Object.entries(manifest.docs)) documentIdOf.set(entry.docNo, documentId)
  const paperOf = docNo => byId.get(documentIdOf.get(docNo))?.pdfName ?? documentIdOf.get(docNo) ?? ''

  // 篇级排名：整篇得分降序，同分按篇名 —— 与扫描路径同一口径（paperRank 的含义是「哪几篇最相关」）。
  const totals = new Map()
  for (const row of rows) totals.set(row.docNo, (totals.get(row.docNo) ?? 0) + row.score)
  const ranked = [...totals.keys()].sort((left, right) => (totals.get(right) - totals.get(left))
    || paperOf(left).localeCompare(paperOf(right))
    || String(documentIdOf.get(left)).localeCompare(String(documentIdOf.get(right))))
  const paperRank = new Map(ranked.map((docNo, index) => [docNo, index + 1]))

  // 一条平坦序列：score 降序，同分时论文相关度、篇 id、块序号 —— 两条路径用同一个全序，
  // 翻页才有意义（否则同一个 offset 在两处指的是不同的位置）。
  rows.sort((left, right) => (order === 'paper' ? paperRank.get(left.docNo) - paperRank.get(right.docNo) : 0)
    || (right.score - left.score)
    || (paperRank.get(left.docNo) - paperRank.get(right.docNo))
    || String(documentIdOf.get(left.docNo)).localeCompare(String(documentIdOf.get(right.docNo)))
    || (left.blockIndex - right.blockIndex))

  const matched = rows.length
  const page = rows.slice(offset, offset + limit)
  const segmentsCache = new Map()
  const hits = []
  for (const row of page) {
    const documentId = documentIdOf.get(row.docNo)
    const record = byId.get(documentId)
    if (record === undefined) return null
    let segments = segmentsCache.get(row.docNo)
    if (segments === undefined) {
      try {
        segments = markedSegments(await readSearchMarkdown(record), { preserveIndent: true })
      } catch {
        return null
      }
      segmentsCache.set(row.docNo, segments)
    }
    const segment = segments[row.blockIndex]
    // 块序号对不上 = 这篇的正文已经和索引不一致（重解析/手工改过）→ 整次退回扫描。
    if (segment === undefined) return null
    // 🔴 这里的 scoreSegment 只用来取 flat/firstAt 截片段，但它的**阈值必须与本次一致**：
    // 退化检索里这一块只命中部分词，用严格阈值会返回 null，从而把一次本来有效的结果
    // 整次退回扫描（表现为「索引说答不了，扫描却答得出来」）。
    const scored = scoreSegment(segment.text, wanted, [], new Map(), undefined, minHits)
    if (scored === null) return null
    // 部分命中的标注：与扫描路径同一口径（只在缺词时出现）。
    const partial = Number.isFinite(row.hitUnits) && Number.isFinite(totalUnits) && row.hitUnits < totalUnits
      ? { matched: row.hitUnits + '/' + totalUnits }
      : {}
    hits.push({
      paper: paperOf(row.docNo),
      documentId,
      blockId: segment.blockId,
      paperRank: paperRank.get(row.docNo),
      score: Math.round(row.score * 100) / 100,
      snippet: snippetOf(scored.flat, scored.firstAt, snippetChars),
      ...partial,
    })
  }
  return { hits, matched, offset, scanned, unmarked }
}
/**
 * 对齐 + 查询放进**同一个临界区**：一次检索要么看到写之前，要么看到写之后，不会看到中间态。
 *
 * 🔴 只锁 `syncIndex` 是不够的，这一点值得记下：写一篇是先写分片、后写块长表，
 * 中间那个毫秒级窗口里「倒排是新的、块长表是旧的」。查询若在窗口内跑，就会拿着新倒排
 * 里的块序号去查旧块长表 —— 越界、BM25 分母失真、命中数悄悄不对，全程不报错。
 * 把查询也放进闸门，窗口对读者就不存在了。
 *
 * 代价是并发检索排队（单次 25–60 ms，见 README 的基准）。这个代价是有意认的：读到的
 * 索引必须自洽，比两次并行检索早 20 ms 回来重要。
 *
 * `documents` 是**整库**（对齐用），`scope` 是这次检索的范围（查询用）。
 *
 * @param {{root: string, documents: object[], scope: object[], query: string, limit: number,
 *   offset: number, snippetChars: number, reuseMs?: number, scoringVersion?: number}} input
 * @returns {Promise<null | {hits: object[], matched: number, offset: number, scanned: number,
 *   unmarked: string[]}>} `null` = 索引答不了，调用方退回扫描
 */
export async function runIndexedSearch({
  root, documents, scope, query, limit, offset, snippetChars, reuseMs = 0, scoringVersion, order,
}) {
  return writeGate.run(async () => {
    // 🔴 对齐拆成两段：**算**在事务外，**写**进短事务。
    //
    // 原先是 `databaseWrite(root, () => syncAligned() + queryIndex())`，整段（含逐篇读 Markdown、
    // 切词、建倒排）都在 `BEGIN IMMEDIATE` 里。万篇时那是秒级的写锁，别的检索排队、
    // 另一个进程可能撞上 `busy_timeout=1000` 后整次退回扫描。
    //
    // 现在：planAligned 只读文件、不碰数据库；applyAligned 在短事务里只做落盘。
    // 代价是「算」与「写」之间别处的同步可能插进来 —— applyAligned 用代次比对识别这件事，
    // 撞上就整次重来（罕见路径），而不是写出一份与新倒排不一致的块长表。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const plan = await planAligned({ root, documents, reuseMs })
      if (plan.kind === 'reuse') {
        return queryIndex({
          root, manifest: plan.manifest, documents: scope, query, limit, offset, snippetChars, scoringVersion, order,
        })
      }
      // 🔴 这里**不能**再包一层 writeGate.run：外层已经持有许可，而闸门上限是 1，
      // 内层会永远等不到 —— 表现为整次检索永久挂起（不是报错，是挂住）。
      // applyAligned 自己只需要 databaseWrite（它没有闸门），短事务由它开。
      const manifest = await applyAligned(plan)
      if (manifest === null) continue
      const answer = await queryIndex({
        root, manifest, documents: scope, query, limit, offset, snippetChars, scoringVersion, order,
      })
      return answer
    }
    throw new Error('Search index alignment kept being invalidated by concurrent writers')
  })
}
