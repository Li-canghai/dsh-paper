import { compactJson, parseJson } from './next-codec.js'
// Disposable, standalone search database. The caller owns transactions and the pack snapshot.
import { createHash } from 'node:crypto'
import { pageOf } from './search-scan.js'
import {
  SEARCH_MAX_LIMIT, clampSearchLimit, clampSearchOffset, degradedMinHits, hasCjk, isPlainWord, isRequiredWord,
  kindWeightOf, meetsThreshold, parseQuery, scoreOfBlock, scoreSegment, searchableText, stemOf,
  substringCount, termFrequencies, tokenizeBlock, tokensOf, TOKENIZER_VERSION, withPartialHitBoost,
} from './search-terms.js'

const legacyVersion = `2:${TOKENIZER_VERSION}`
const version = `3:${TOKENIZER_VERSION}`

function checkVersion(db) {
  const meta = db.prepare('SELECT * FROM search_meta').get()
  if (meta?.version !== version && meta?.version !== legacyVersion) {
    throw new Error('Incompatible paper search index; rebuild required')
  }
  return meta
}

// FTS5 can leave an internal 64-bit last_insert_rowid on the connection even
// after DELETE. Node 26 converts it for every run(), including the next UPDATE.
// Only write metadata needs bigint; scoring and document ordinals stay numbers.
export function searchWrite(db, sql) {
  const statement = db.prepare(sql)
  statement.setReadBigInts(true)
  return statement
}

export function initSearch(db) {
  const existing = db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('search_meta','search_terms')").get()
  db.exec(`CREATE TABLE IF NOT EXISTS search_meta (
      version TEXT NOT NULL, scanned INTEGER NOT NULL, blocks INTEGER NOT NULL, tokens INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS search_docs (
      first INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, paper TEXT NOT NULL,
      blocks INTEGER NOT NULL, tokens INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS search_layout (first INTEGER PRIMARY KEY, layout TEXT NOT NULL);
    CREATE VIRTUAL TABLE IF NOT EXISTS search_terms USING fts5(
      keys, content='', contentless_delete=1, detail=none, tokenize="ascii tokenchars '_'"
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS search_vocab USING fts5vocab(search_terms, 'instance');`)
  if (!existing) searchWrite(db, 'INSERT INTO search_meta VALUES (?,0,0,0)').run(version)
  else if (db.prepare('SELECT count(*) AS n FROM search_meta').get().n !== 1) {
    throw new Error('Invalid search metadata; rebuild required')
  }
  checkVersion(db)
  if (!db.prepare("SELECT 1 FROM pragma_table_info('search_docs') WHERE name='active'").get()) {
    db.exec(`ALTER TABLE search_docs ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE search_active AS SELECT scanned,blocks,tokens FROM search_meta;
      CREATE TRIGGER active_add AFTER INSERT ON search_docs WHEN new.active BEGIN
        UPDATE search_active SET scanned=scanned+1,blocks=blocks+new.blocks,tokens=tokens+new.tokens; END;
      CREATE TRIGGER active_drop AFTER DELETE ON search_docs WHEN old.active BEGIN
        UPDATE search_active SET scanned=scanned-1,blocks=blocks-old.blocks,tokens=tokens-old.tokens; END;
      CREATE TRIGGER active_move AFTER UPDATE OF active ON search_docs WHEN new.active<>old.active BEGIN
        UPDATE search_active SET scanned=scanned+new.active-old.active,blocks=blocks+(new.active-old.active)*new.blocks,
          tokens=tokens+(new.active-old.active)*new.tokens; END;`)
  }
  if (db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name IN ('active_add','active_drop','active_move')").get().n !== 3 ||
      db.prepare('SELECT count(*) AS n FROM search_active').get().n !== 1) throw new Error('Incomplete active search statistics; rebuild offline')
}

// One FTS row per block, no text, positions or per-term SQL rows. Encoding the frequency
// in the key lets fts5vocab(instance) supply exact BM25 inputs even with detail=none.
// Avoid FTS token truncation on unbroken identifiers (e.g. base64 in Markdown).
function wordKey(stem, compact) {
  if (stem.length >= 1000) {
    const digest = createHash('sha256').update(stem).digest('hex')
    return 'z' + (compact ? BigInt('0x' + digest).toString(32) : digest)
  }
  // Radix 32 survives the ASCII tokenizer without escaping or case folding.
  // A leading 1 preserves zeroes and length; namespaces separate decimal and hex.
  if (compact && stem.length >= 8) {
    if (/^[0-9]+$/.test(stem)) return 'n' + BigInt('1' + stem).toString(32)
    if (/^[0-9a-f]+$/.test(stem)) return 'b' + BigInt('0x1' + stem).toString(32)
  }
  return 'w' + stem
}

function* literalKeys(lower) {
  let previous = ''
  for (const char of lower) {
    if (hasCjk(char)) {
      yield 'h' + char
      if (previous) yield 'h' + previous + char
      previous = char
    } else {
      previous = ''
      if (!/[a-z0-9 ]/.test(char)) yield 'x' + char.codePointAt(0).toString(16)
    }
  }
}

function keysOf(lower, tokens, cache, compact) {
  const keys = []
  // Keep the delimiter even for singletons: literal prefix matching depends on it.
  const suffix = count => compact && count === 1 ? '_' : '_' + count
  for (const [stem, count] of termFrequencies(tokens, cache)) {
    if (isPlainWord(stem)) keys.push(wordKey(stem, compact) + suffix(count))
  }
  const counts = new Map()
  for (const key of literalKeys(lower)) counts.set(key, (counts.get(key) ?? 0) + 1)
  for (const [key, count] of counts) keys.push(key + suffix(count))
  // substringCount checks neighbours by UTF-16 code unit. An astral letter/number next
  // to an ASCII phrase may therefore be a boundary even though tokensOf joins it.
  if (/[\u{10000}-\u{10ffff}]/u.test(lower)) keys.push('astral')
  return keys.join(' ')
}

// Split the scoring directory at posting offsets, not file offsets. Old projections
// have a single JSON array keyed by the first posting, regardless of its length.
const STRIDE = 256

// Reuse statements only within one projection write transaction. Never carry an
// encoding, next rowid or corpus totals across syncs or rolled-back writes.
export function searchWriter(db) {
  const meta = checkVersion(db)
  const compact = meta.version === version
  // FTS5 can scan unrelated postings for rowid BETWEEN. Prefer point deletes
  // for small intervals; bound JS work even for an outsize or damaged directory.
  const pointLimit = Math.min(4096, Math.floor(meta.blocks / 16))
  const lookup = db.prepare('SELECT first, blocks, tokens FROM search_docs WHERE id=?')
  const totals = searchWrite(db, 'UPDATE search_meta SET scanned=scanned+?, blocks=blocks+?, tokens=tokens+?')
  let dropOne, dropTerms, dropLayout, dropDoc, next, insert, save, add
  return (docId, rows, pdfName = docId, active = 1, segmented = true) => {
    const previous = lookup.get(docId)
    if (previous) {
      dropLayout ??= searchWrite(db, 'DELETE FROM search_layout WHERE first BETWEEN ? AND ?')
      dropDoc ??= searchWrite(db, 'DELETE FROM search_docs WHERE first=?')
      const last = previous.first + previous.blocks - 1
      if (previous.blocks <= pointLimit) {
        dropOne ??= searchWrite(db, 'DELETE FROM search_terms WHERE rowid=?')
        for (let i = 0; i < previous.blocks; i++) dropOne.run(previous.first + i)
      } else {
        dropTerms ??= searchWrite(db, 'DELETE FROM search_terms WHERE rowid BETWEEN ? AND ?')
        dropTerms.run(previous.first, last)
      }
      dropLayout.run(previous.first, last)
      dropDoc.run(previous.first)
      totals.run(-1, -previous.blocks, -previous.tokens)
    }
    if (!rows.length) return
    next ??= db.prepare('SELECT first + blocks AS next FROM search_docs ORDER BY first DESC LIMIT 1')
    insert ??= searchWrite(db, 'INSERT INTO search_terms(rowid, keys) VALUES (?, ?)')
    save ??= searchWrite(db, 'INSERT INTO search_layout VALUES (?, ?)')
    add ??= searchWrite(db, 'INSERT INTO search_docs VALUES (?, ?, ?, ?, ?, ?)')
    const first = next.get()?.next ?? 1
    const total = indexRows(rows, first, insert, save, compact, segmented)
    add.run(first, docId, pdfName, rows.length, total, active)
    totals.run(1, rows.length, total)
  }
}

export function replaceSearch(db, ...args) {
  return searchWriter(db)(...args)
}

/** Accept an array or a pack-backed { length, read } to avoid holding the entire paper. */
function indexRows(rows, first, insert, save, compact, segmented) {
  const cache = new Map(), layout = []
  let total = 0
  for (let i = 0; i < rows.length; i++) {
    const row = Array.isArray(rows) ? rows[i] : rows.read(i)
    const { lower, tokens } = tokenizeBlock(row.text)
    insert.run(first + i, keysOf(lower, tokens, cache, compact))
    if (cache.size > 8192) cache.clear()
    layout.push([row.blockId, tokens.length])
    total += tokens.length
    if (i + 1 === rows.length || (segmented && layout.length === STRIDE)) {
      const json = JSON.stringify(layout)
      save.run(first + i + 1 - layout.length, segmented ? compactJson(json, false, 256) : json)
      layout.length = 0
    }
  }
  return total
}

// Each paper owns one contiguous rowid interval. Filtering intervals before counting df
// keeps the ranking corpus identical to a scoped scan, without a SQL join per posting.
function scopeOf(db, documentIds, activeOnly) {
  const all = checkVersion(db)
  const compact = all.version === version
  const meta = activeOnly ? db.prepare('SELECT * FROM search_active').get() : all
  const layout = db.prepare('SELECT layout FROM search_layout WHERE first=?')
  // Scoring visits postings in reading order. Keep one slice per query, not per paper.
  let cached
  function checked(entries, index) {
    const item = entries[index]
    if (!Array.isArray(item) || typeof item[0] !== 'string' || !Number.isSafeInteger(item[1]) || item[1] < 0) {
      throw new Error('Incomplete search layout; rebuild required')
    }
    return item
  }
  function entry(doc, id) {
    const ordinal = id - doc.first
    if (cached?.doc === doc && ordinal >= cached.start && ordinal < cached.start + cached.entries.length) {
      return checked(cached.entries, ordinal - cached.start)
    }
    let start = ordinal - ordinal % STRIDE
    let row = layout.get(doc.first + start)
    if (!row && start) { start = 0; row = layout.get(doc.first) }
    const entries = row && parseJson(row.layout)
    if (!Array.isArray(entries) || (entries.length !== Math.min(STRIDE, doc.blocks - start) &&
        !(start === 0 && entries.length === doc.blocks))) {
      throw new Error('Incomplete search layout; rebuild required')
    }
    cached = { doc, start, entries }
    return checked(entries, ordinal - start)
  }
  if (documentIds == null) {
    // A rare query shouldn't materialize the entire catalog. Resolve only blocks that
    // need scoring or verification, caching one owner per paper across TF variants.
    const lookup = db.prepare('SELECT * FROM search_docs WHERE first<=? ORDER BY first DESC LIMIT 1')
    const loaded = new Map()
    let last
    function owner(id) {
      if (last && id >= last.first && id < last.first + last.blocks) return last
      const doc = loaded.get(id) ?? lookup.get(id)
      if (!doc || id >= doc.first + doc.blocks) throw new Error('Orphan search posting; rebuild required')
      last = loaded.get(doc.first) ?? doc
      loaded.set(doc.first, last)
      return last
    }
    const visible = id => { const doc = owner(id); return doc.active ? doc : undefined }
    return { compact, owner: activeOnly ? visible : owner, filtered: activeOnly, entry, scanned: meta.scanned,
      blockCount: meta.blocks, totalBlocks: all.blocks, averageLength: meta.tokens / meta.blocks || 0 }
  }
  const lookup = db.prepare('SELECT * FROM search_docs WHERE id=?')
  const docs = []
  let blockCount = 0, tokenCount = 0
  for (const id of new Set(documentIds)) {
    const doc = lookup.get(id)
    if (!doc) continue
    docs.push(doc)
    blockCount += doc.blocks
    tokenCount += doc.tokens
  }
  docs.sort((a, b) => a.first - b.first)
  function owner(id) {
    let low = 0, high = docs.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (docs[mid].first <= id) low = mid + 1
      else high = mid
    }
    const doc = docs[low - 1]
    return doc && id < doc.first + doc.blocks ? doc : undefined
  }
  return { compact, owner, entry, filtered: true, scanned: docs.length, blockCount, totalBlocks: all.blocks,
    ranges: postingRanges(docs), averageLength: tokenCount / blockCount || 0 }
}

// Bound SQL size and predicate cost for scattered scopes. Fall back to owner()
// rather than building a giant OR or scanning the vocabulary once per paper.
function postingRanges(docs) {
  const ranges = []
  for (const { first, blocks } of docs) {
    const last = first + blocks - 1
    if (ranges.at(-1) === first - 1) ranges[ranges.length - 1] = last
    else if (ranges.length === 8) return
    else ranges.push(first, last)
  }
  return ranges
}

function exactKey(term) {
  const chars = [...term]
  // Doubled characters can overlap (哈哈哈); substringCount counts non-overlapping hits.
  if (chars.length <= 2 && chars.every(hasCjk) && chars[0] !== chars[1] && !/[\p{M}\p{N}]/u.test(term)) {
    return 'h' + term
  }
}

// Literal anchors are necessary, not sufficient. Intersect a bounded subset; FTS never
// interprets user syntax. Word order, punctuation and Latin edges are checked on the pack.
function literalMatch(term, compact) {
  const keys = new Set()
  for (const key of literalKeys(term)) {
    keys.add(key)
    if (keys.size >= 16) break
  }
  const words = tokensOf(term).filter(token => isPlainWord(token.text)).slice(0, 16)
  const prefix = key => '"' + key + '_"*'
  const parts = [...keys].map(prefix)
  if (words.length) {
    const ascii = words.map(token => prefix(wordKey(stemOf(token.text), compact)))
    parts.push('((' + ascii.join(' AND ') + ') OR astral)')
  }
  return parts.join(' AND ')
}

// The vocabulary is ordered by term, so GROUP BY needs no temporary sort.
// Cap the transient JSON at 256 Ki postings per frequency (at most ~4.25 MiB
// for safe integer rowids). Large corpora use the streaming path instead.
const MAX_GROUP_POSTINGS = 256 * 1024

function exactPostings(db, key, scope) {
  const table = new Map()
  const bounds = scope.ranges ?? []
  const where = bounds.length ? ' AND (' + Array(bounds.length / 2).fill('doc BETWEEN ? AND ?').join(' OR ') + ')' : ''
  const args = [key + '_', key + '`', ...bounds]
  const from = `FROM search_vocab WHERE term>=? AND term<?${where}`
  let previous, count
  function add(term, id) {
    if (scope.filtered && !scope.owner(id)) return
    if (term !== previous) {
      const suffix = term.slice(key.length + 1)
      count = scope.compact && suffix === '' ? 1 : Number(suffix)
      if (!Number.isSafeInteger(count) || count < 1 || (suffix && String(count) !== suffix)) {
        throw new Error('Invalid search frequency; rebuild required')
      }
      previous = term
    }
    table.set(id, count)
  }
  if ((bounds.length ? scope.blockCount : scope.totalBlocks) <= MAX_GROUP_POSTINGS) {
    const range = db.prepare(`SELECT term, json_group_array(doc) AS ids ${from} GROUP BY term`)
    for (const { term, ids } of range.iterate(...args)) {
      for (const id of JSON.parse(ids)) {
        if (!Number.isSafeInteger(id)) throw new Error('Invalid search posting; rebuild required')
        add(term, id)
      }
    }
  } else {
    const range = db.prepare(`SELECT term, doc ${from}`)
    if (range.setReturnArrays) {
      range.setReturnArrays(true)
      for (const row of range.iterate(...args)) add(row[0], row[1])
    } else {
      for (const { term, doc } of range.iterate(...args)) add(term, doc)
    }
  }
  return table
}

function postings(db, unit, scope, read) {
  if (unit.exact) return exactPostings(db, unit.exact, scope)
  const table = new Map()
  const match = literalMatch(unit.term, scope.compact)
  if (!match) throw new Error('Missing literal search anchor')
  const bounds = scope.ranges ? [scope.ranges[0], scope.ranges.at(-1)] : []
  const select = db.prepare('SELECT rowid FROM search_terms WHERE search_terms MATCH ?' +
    (bounds.length ? ' AND rowid BETWEEN ? AND ?' : ''))
  for (const { rowid } of select.iterate(match, ...bounds)) {
    const doc = scope.owner(rowid)
    if (!doc) continue
    const lower = searchableText(read(doc, rowid).text).toLowerCase()
    const { count } = substringCount(lower, unit.term)
    if (count) table.set(rowid, count)
  }
  return table
}

function rankPapers(totals) {
  const papers = [...totals.keys()].sort((a, b) => totals.get(b) - totals.get(a)
    || a.paper.localeCompare(b.paper) || a.id.localeCompare(b.id))
  papers.forEach((doc, i) => { doc.rank = i + 1 })
  return papers
}

// Hits for a paper are contiguous in the sorted posting list, even with gaps in rowids.
// Visit papers in rank order so a stable score sort breaks ties by paper, then rowid.
function deepPage(papers, scores, order, offset, end) {
  const byScore = (a, b) => scores[b] - scores[a]
  const positions = []
  let base = 0
  for (const doc of papers) {
    if (order !== 'paper') {
      for (let i = doc.start; i < doc.stop; i++) positions.push(i)
      continue
    }
    const next = base + (doc.stop - doc.start)
    if (next > offset) {
      const local = []
      for (let i = doc.start; i < doc.stop; i++) local.push(i)
      local.sort(byScore)
      positions.push(...local.slice(Math.max(0, offset - base), end - base))
    }
    if (next >= end) break
    base = next
  }
  return order === 'paper' ? positions : positions.sort(byScore).slice(offset, end)
}

/** Read under the same snapshot as readBlock(documentId, zeroBasedOrdinal). */
export function querySearch(db, { query, limit, offset, documentIds, activeOnly, order, snippetChars, readBlock }) {
  const scope = scopeOf(db, documentIds, activeOnly)
  const result = { hits: [], matched: 0, offset: clampSearchOffset(offset), scanned: scope.scanned,
    unmarked: [], unreadable: [], candidates: 0 }
  const { words, phrases } = parseQuery(query ?? '')
  const wanted = words.map(term => ({ term, plain: isPlainWord(term), stem: isPlainWord(term) ? stemOf(term) : '' }))
  const units = [
    ...wanted.map(({ term, plain, stem }) => ({ term, key: plain ? stem : term, required: isRequiredWord(term),
      exact: plain ? wordKey(stem, scope.compact) : exactKey(term) })),
    ...phrases.map(term => ({ term, key: term, required: true, exact: exactKey(term) })),
  ]
  if (!units.length || !scope.scanned) return result
  function read(doc, id) {
    const row = readBlock(doc.id, id - doc.first)
    result.candidates++
    if (!row || typeof row.text !== 'string' || row.blockId !== scope.entry(doc, id)[0]) {
      throw new Error('Paper search block mismatch; rebuild required')
    }
    return row
  }

  const df = new Map(), groups = new Map()
  for (const unit of units) {
    unit.table = postings(db, unit, scope, read)
    if (!unit.table.size && unit.required) return result
    // A quoted literal can share a key with a stem. scoreSegment counts the unit twice,
    // but uses the first matching TF and counts each block just once towards df.
    if (groups.has(unit.key)) {
      const owners = new Set(groups.get(unit.key).keys())
      for (const id of unit.table.keys()) owners.add(id)
      df.set(unit.key, owners.size)
    } else {
      groups.set(unit.key, unit.table)
      df.set(unit.key, unit.table.size)
    }
  }
  const smallest = units.reduce((a, b) => a.table.size <= b.table.size ? a : b)
  let ids = [...smallest.table.keys()]
  if (units.length > 1) ids = ids.filter(id => units.every(unit => unit.table.has(id)))
  const minHits = degradedMinHits(units.length)
  if (!ids.length && minHits < units.length) {
    const union = new Set()
    for (const unit of units) for (const id of unit.table.keys()) union.add(id)
    ids = [...union].filter(id => units.every(unit => !unit.required || unit.table.has(id))
      && meetsThreshold(units.filter(unit => unit.table.has(id)).length, units.length, minHits))
    if (ids.length) { result.degraded = true; result.totalUnits = units.length }
  }
  result.matched = ids.length
  if (ids.length <= result.offset) return result
  // FTS groups hits by frequency. Sort before decoding so each slice is scored once
  // and paper totals still accumulate in exactly the same order as scanMatches.
  ids.sort((a, b) => a - b)
  const end = result.offset + clampSearchLimit(limit)
  const rows = [], totals = new Map()
  const scores = end > SEARCH_MAX_LIMIT ? new Float64Array(ids.length) : null
  let first = 0, previous
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    const doc = scope.owner(id)
    const [blockId, length] = scope.entry(doc, id)
    const counts = new Map()
    let hitUnits = 0, occurrences = 0
    for (const unit of units) {
      const count = unit.table.get(id)
      if (!count) continue
      hitUnits++
      if (counts.has(unit.key)) continue
      counts.set(unit.key, count)
      occurrences += count
    }
    const score = withPartialHitBoost(scoreOfBlock({ occurrences, weight: kindWeightOf(blockId),
      termFrequencies: counts, documentFrequencies: df, blockCount: scope.blockCount,
      blockLength: length, averageLength: scope.averageLength }), { hitUnits, totalUnits: units.length })
    totals.set(doc, (totals.get(doc) ?? 0) + score)
    if (scores) {
      scores[i] = score
      if (previous !== doc) { previous = doc; doc.start = i }
      doc.stop = i + 1
      continue
    }
    // Both orders rank blocks within one paper by score, then id. Only the first
    // offset + limit can reach this page.
    if (doc.blocks <= end) {
      rows.push({ id, doc, score })
      continue
    }
    if (previous !== doc) { previous = doc; first = rows.length }
    if (rows.length === first + end) {
      if (score <= rows.at(-1).score) continue
      rows.pop()
    }
    // Equal scores keep reading order.
    let pos = rows.length
    while (pos > first && rows[pos - 1].score < score) pos--
    rows.splice(pos, 0, { id, doc, score })
  }
  const papers = rankPapers(totals)
  let selected
  if (scores) {
    selected = deepPage(papers, scores, order, result.offset, end).map(i => ({
      id: ids[i], doc: scope.owner(ids[i]), score: scores[i],
    }))
  } else {
    rows.sort((a, b) => (order === 'paper' ? a.doc.rank - b.doc.rank : 0)
      || b.score - a.score || a.doc.rank - b.doc.rank || a.id - b.id)
    selected = rows.slice(result.offset, end)
  }
  const cache = new Map()
  const page = selected.map(({ id, doc, score }) => {
    const row = read(doc, id)
    const hitUnits = result.degraded ? units.filter(unit => unit.table.has(id)).length : units.length
    const hit = scoreSegment(row.text, wanted, phrases, cache, undefined, result.degraded ? minHits : undefined)
    if (!hit || hit.hitUnits !== hitUnits || hit.length !== scope.entry(doc, id)[1]
      || [...hit.counts].some(([key, count]) => count !== units.find(unit => unit.key === key && unit.table.has(id))?.table.get(id))) {
      throw new Error('Paper search content mismatch; rebuild required')
    }
    return { ...hit, score, paper: doc.paper, paperRank: doc.rank, documentId: doc.id,
      blockId: row.blockId, section: row.section }
  })
  result.hits = pageOf({ rows: page, offset: 0, limit: page.length, snippetChars })
  page.forEach(({ section }, i) => { if (section != null) result.hits[i].section = section })
  return result
}
