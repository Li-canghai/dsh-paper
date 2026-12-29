import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { markedSegments } from '../lib/blocks.js'
import { initSearch, querySearch, replaceSearch, searchWrite, searchWriter } from '../lib/next-search.js'
import { pageOf, scanMatches } from '../lib/search-scan.js'

function paper(id, pdfName, texts) {
  const markdown = texts.map((text, i) => {
    const kind = ['p', 'p', 'h', 't', 'r'][i % 5]
    return `<!-- b:p1-${kind}${i + 1} -->\n${text}\n`
  }).join('\n')
  // scanMatches accepts inline Markdown when a source path is declared; no files needed.
  return { id, pdfName, markdown, markdownPath: 'in-memory.md' }
}

function fixture(t, records) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  initSearch(db)
  const rows = new Map(), reads = []
  db.exec('BEGIN IMMEDIATE')
  for (const { id, pdfName, markdown } of records) {
    const segments = markedSegments(markdown, { preserveIndent: true })
    rows.set(id, segments)
    replaceSearch(db, id, segments, pdfName)
  }
  db.exec('COMMIT')
  const readBlock = (id, index) => {
    reads.push([id, index])
    return rows.get(id)[index]
  }
  const search = (query, options) => querySearch(db, { query, readBlock, ...options })
  return { db, rows, reads, search }
}

const papers = [
  paper('z', 'alpha.pdf', [
    'memory memory decay 忘记与记忆 模型GPT-4版本', 'memories of temporal decay 神经网络',
    'Lar<sub>g</sub>e Lan<sup>g</sup>uage models 记 忆', 'memory decay GPT-3 4',
    'memory decay GPT-4 大模型 记忆', '哈哈哈 哈哈哈哈 𠀀忆 한글 かな αβ α café',
    'a.b C++ and C# 3.14 time-\nseries', '神经与经网脑网络 decay memory',
  ]),
  paper('a', 'zeta.pdf', [
    'memory decay 忘记与记忆 模型GPT-4版本', 'memory new decay', 'temporal forgetful memory',
    'memory decay'.repeat(5), 'memory', 'decay', '测试 记忆力 网络', 'a b 3.141 caféine',
  ]),
  paper('b', 'alpha.pdf', ['memory', 'decay', '记忆力', 'forgetfulness', 'GPT-4', '3.14', 'a.b']),
]

test('the legacy scan and paged search agree on ranking, normalization, df, filters and partial matches', async t => {
  const { search } = fixture(t, papers)
  const queries = [
    '', '!!!', '" "', 'memory memories', 'forgetting', 'time-series', 'timeseries', 'memory decay',
    'memory decay absent', 'memory decay GPT-5', 'memory decay GPT-4 absent', 'memory decay "absent phrase"',
    'temporal "memory decay" extra', '"memory decay"', 'memory "memory"', 'memory "memori"',
    'Large language models', '"large language"', 'ＧＰＴ-４', '3.14', '"3.14"', '"a.b"', 'C++', 'C#',
    '记', '记忆', '记忆力', '记忆 "记忆"', '哈哈', '𠀀忆', 'かな', '한글', 'α', 'αβ', 'café', 'cafe',
    '神经网络', '模型GPT-4版本', '记忆 memory', '记忆 decay never', '记忆 "memory decay"', '"."',
  ]
  for (const documentIds of [undefined, new Set(['b', 'z']), ['b', 'b', 'missing'], []]) {
    const records = papers.filter(doc => !documentIds || new Set(documentIds).has(doc.id))
    for (const [i, query] of queries.entries()) {
      const order = i % 2 ? 'paper' : 'score'
      const page = { limit: 3, offset: i % 4 === 1 ? 1 : 0, snippetChars: 14 }
      const expected = await scanMatches({ records, query, order })
      const actual = search(query, { ...page, documentIds, order })
      const label = `${query} with ${records.length} papers`
      assert.deepEqual(actual.hits, pageOf({ rows: expected.rows, ...page }), label)
      for (const key of ['matched', 'scanned', 'degraded', 'totalUnits']) assert.equal(actual[key], expected[key], label)
    }
  }
})

test('compact and legacy keys agree with scans across widths, frequencies and literal anchors', async t => {
  const hex = '0000abcd'.repeat(8), decimal = '00000001'
  const boundary = 'a'.repeat(998) + '1', long = boundary + 'b'
  const records = [paper('z', 'ids.pdf', [
    `prefix ${hex} ${hex} ${decimal} 研究研究`, `prefix ${hex.slice(1)} 0${decimal} 研究`,
    `${hex}x ${decimal}2 0000001`, `${boundary} ${long}`, `prefix ${hex} ${decimal}`,
    '12345678 abcdef12 12345678 记忆', '123456789 abcdef123 记忆力',
  ])]
  for (const legacy of [false, true]) {
    const { db, rows, search } = fixture(t, [])
    if (legacy) db.exec("UPDATE search_meta SET version='2:' || substr(version, 3)")
    const segments = markedSegments(records[0].markdown, { preserveIndent: true })
    rows.set('z', segments)
    replaceSearch(db, 'z', segments, 'ids.pdf')
    initSearch(db)
    const keys = db.prepare('SELECT term FROM search_vocab WHERE doc=1').all().map(r => r.term)
    assert(keys.includes(legacy ? 'wprefix_1' : 'wprefix_'))
    assert(keys.includes('h研究_2'))
    if (legacy) assert(keys.includes(`w${hex}_2`))
    else assert(keys.some(key => /^b[0-9a-v]+_2$/.test(key) && key.length < hex.length))
    for (const query of [hex, hex.slice(1), hex.toUpperCase(), decimal, `0${decimal}`, '0000001',
      '0000000011', '12345678', 'abcdef12', boundary, long, `"${long}"`, `"prefix ${hex}"`,
      `"${decimal}"`, '研究', '记忆', '研究 prefix', `${hex} prefix other`]) {
      const scan = await scanMatches({ records, query })
      const actual = search(query, { documentIds: ['z'], limit: 10 })
      assert.equal(actual.matched, scan.matched, query)
      assert.deepEqual(actual.hits, pageOf({ rows: scan.rows, offset: 0, limit: 10 }), query)
    }
    assert.equal(search(hex, { limit: 1 }).candidates, 1)
    rows.set('z', [segments[1]])
    replaceSearch(db, 'z', rows.get('z'), 'ids.pdf')
    assert.equal(search(hex).matched, 0)
    assert.equal(search(hex.slice(1)).matched, 1)
  }
})

test('scoped postings preserve gaps, merged ranges and the scattered fallback before counting df', async t => {
  const records = Array.from({ length: 12 }, (_, i) => paper('d' + i, i + '.pdf', [
    'memory '.repeat(i + 1) + 'retrieval 记忆', 'memory unrelated', '记忆记忆',
  ]))
  const { db, search, reads } = fixture(t, records)
  replaceSearch(db, 'd3', [])
  db.exec("UPDATE search_docs SET active=0 WHERE id='d4'")
  for (const ids of [[10, 0, 1, 2, 4, 6, 10], [0, 2, 4, 6, 8, 10]]) {
    const documentIds = [...ids.map(i => 'd' + i), 'd3', 'missing']
    const scoped = records.filter((_, i) => ids.includes(i))
    for (const query of ['memory', '记忆', '"memory retrieval"', 'memory retrieval absent']) {
      const scan = await scanMatches({ records: scoped, query })
      const page = { limit: 5, offset: 1 }
      const actual = search(query, { documentIds, ...page })
      assert.equal(actual.scanned, scoped.length)
      assert.equal(actual.matched, scan.matched)
      assert.deepEqual(actual.hits, pageOf({ rows: scan.rows, ...page }))
      assert(reads.splice(0).every(([id]) => documentIds.includes(id)))
    }
  }
  assert.deepEqual(search('memory', { activeOnly: true }),
    search('memory', { documentIds: records.filter((_, i) => i !== 3 && i !== 4).map(d => d.id) }))
})

test('grouped frequencies reject unsafe posting IDs and validate only visible frequencies', t => {
  const { db, search } = fixture(t, [paper('a', 'a.pdf', ['memory']), paper('b', 'b.pdf', ['memory'])])
  db.exec("UPDATE search_docs SET active=0 WHERE id='b'; DELETE FROM search_terms WHERE rowid=2")
  const insert = searchWrite(db, 'INSERT INTO search_terms(rowid,keys) VALUES (?,?)')
  insert.run(2, 'wmemori_01')
  assert.equal(search('memory', { activeOnly: true }).matched, 1)
  assert.equal(search('memory', { documentIds: ['a'] }).matched, 1)
  assert.throws(() => search('memory', { documentIds: ['b'] }), /Invalid search frequency/)
  insert.run(9007199254740993n, 'wrecal_')
  assert.throws(() => search('recall', { offset: 10 }), /Invalid search posting/)
})

test('large corpus streaming and grouped subsets use identical visible frequencies', t => {
  const { db, search } = fixture(t, papers)
  // Simulate an oversized inactive paper without allocating its irrelevant postings.
  searchWrite(db, 'INSERT INTO search_docs VALUES (1000,?,?,300000,0,0)').run('large', 'large.pdf')
  db.exec('UPDATE search_meta SET scanned=scanned+1,blocks=blocks+300000')
  for (const query of ['memory', '记忆', 'memory decay absent']) {
    const grouped = search(query, { documentIds: papers.map(d => d.id) })
    assert.deepEqual(search(query, { activeOnly: true }), grouped)
  }
})

test('sub-KiB scoring layouts compress without changing tiny or unsegmented layouts', t => {
  const { db, rows, search } = fixture(t, [paper('a', 'a.pdf', Array(32).fill('memory')), papers[2]])
  const layout = id => db.prepare('SELECT layout FROM search_layout JOIN search_docs USING(first) WHERE id=?').get(id).layout
  const compressed = layout('a')
  assert(compressed instanceof Uint8Array)
  assert.equal(typeof layout('b'), 'string')
  const expected = search('memory')
  replaceSearch(db, 'a', rows.get('a'), 'a.pdf', 1, false)
  const bytes = Buffer.byteLength(layout('a'))
  assert(bytes < 1024 && compressed.byteLength < bytes * 0.875)
  assert.deepEqual(search('memory'), expected)
})

test('invalid frequencies and ambiguous version records fail before ranking', t => {
  const { db, search } = fixture(t, [paper('z', 'z.pdf', ['memory'])])
  searchWrite(db, 'INSERT INTO search_terms(rowid, keys) VALUES (?, ?)').run(2, 'wmemori_0')
  assert.throws(() => search('memory', { offset: 10 }), /Invalid search frequency/)
  db.exec('INSERT INTO search_meta SELECT * FROM search_meta')
  assert.throws(() => initSearch(db), /Invalid search metadata/)
})

test('an existing projection cannot silently acquire a new encoding if its metadata is lost', t => {
  const { db } = fixture(t, papers)
  db.exec('DELETE FROM search_meta')
  assert.throws(() => initSearch(db), /rebuild/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM search_meta').get().n, 0)
})

test('long scoring layouts load by interval, support old whole rows and reject missing slices', async t => {
  const long = paper('z', 'z.pdf', Array.from({ length: 770 }, (_, i) =>
    i === 513 ? 'deepneedle memory' : i % 5 ? 'memory' : 'memory memory'))
  const records = [long, paper('b', 'b.pdf', ['memory adjacent'])]
  const { db, rows, search } = fixture(t, records)
  const layouts = () => db.prepare('SELECT first,typeof(layout) AS kind FROM search_layout ORDER BY first').all()
  assert.deepEqual(layouts().map(r => r.first), [1,257,513,769,771])
  assert.equal(layouts()[1].kind, 'blob')
  const scan = await scanMatches({ records, query: 'memory' })
  const page = { limit: 12, offset: 251 }
  assert.deepEqual(search('memory', page).hits, pageOf({ rows: scan.rows, ...page }))
  const needle = search('deepneedle')
  assert.equal(needle.matched, 1)
  db.exec('DELETE FROM search_layout WHERE first=257')
  assert.deepEqual(search('deepneedle'), needle)
  assert.throws(() => search('memory'), /Incomplete search layout/)
  replaceSearch(db, 'z', rows.get('z'), 'z.pdf', 1, false)
  assert.equal(layouts().length, 2)
  assert.deepEqual(search('deepneedle'), needle)
  replaceSearch(db, 'z', rows.get('z'), 'z.pdf')
  assert.equal(layouts().length, 5)
  replaceSearch(db, 'z', [])
  assert.deepEqual(layouts().map(r => r.first), [771])
  assert.equal(search('adjacent').matched, 1)
})

test('bounded ranking preserves paper totals, ties and pages across the cutoff', async t => {
  const texts = Array.from({ length: 520 }, (_, i) => 'memory '.repeat(1 + i % 8) + 'retrieval')
  const records = [paper('z', 'same.pdf', texts), paper('s', 'short.pdf', ['memory retrieval']),
    paper('a', 'same.pdf', texts), paper('b', 'b.pdf', texts.slice(0, 128))]
  const { search, reads } = fixture(t, records)
  for (const query of ['memory', 'memory retrieval absent']) {
    for (const order of ['paper', 'score']) {
      const scan = await scanMatches({ records, query, order })
      for (const [offset, limit] of [[0, 1], [4, 5], [0, 50], [43, 7], [44, 7], [515, 12], [1167, 5], [1169, 5]]) {
        const page = { offset, limit }
        const actual = search(query, { ...page, order, activeOnly: true })
        assert.equal(actual.matched, scan.matched)
        assert.equal(actual.degraded, scan.degraded)
        assert.deepEqual(actual.hits, pageOf({ rows: scan.rows, ...page }))
        assert.equal(reads.splice(0).length, actual.hits.length)
      }
    }
  }
})

test('deep pages use matched positions across sparse papers, ties and partial coverage', async t => {
  const records = Array.from({ length: 24 }, (_, i) => paper(`doc${23 - i}`, `p${i % 3}.pdf`,
    Array.from({ length: 19 }, (_, j) => j % 2 ? 'unrelated' : j % 4 ? 'memory decay retrieval' : 'memory decay retrieval recall')))
  const { search, reads } = fixture(t, records)
  const scoped = records.filter((_, i) => i % 3 !== 1)
  const documentIds = scoped.map(row => row.id).reverse()
  for (const query of ['memory', 'memory decay retrieval recall absent']) {
    for (const order of ['paper', 'score']) {
      const scan = await scanMatches({ records: scoped, query, order })
      assert.equal(scan.matched, 160)
      if (query !== 'memory') assert.deepEqual([...new Set(scan.rows.map(row => row.hitUnits))], [4, 3])
      for (const offset of [10, 50, 77, 150, 159, 160]) {
        const page = { offset, limit: 41 }
        const actual = search(query, { ...page, documentIds, order })
        assert.equal(actual.matched, scan.matched)
        assert.equal(actual.degraded, scan.degraded)
        assert.deepEqual(actual.hits, pageOf({ rows: scan.rows, ...page }))
        assert.equal(reads.splice(0).length, actual.hits.length)
      }
    }
  }
})

test('short scoring directories round-trip as compressed or legacy text and reject corruption', t => {
  const { db, rows, search } = fixture(t, [paper('d', 'd.pdf', Array(128).fill('memory'))])
  const layout = () => db.prepare('SELECT layout FROM search_layout').get().layout
  const expected = search('memory', { limit: 1 })
  const compressed = layout()
  assert(compressed instanceof Uint8Array)
  const update = searchWrite(db, 'UPDATE search_layout SET layout=?')
  update.run(compressed.subarray(0, -1))
  assert.throws(() => search('memory'), /zstd|decompress|unexpected end|compact JSON/i)
  replaceSearch(db, 'd', rows.get('d'), 'd.pdf', 1, false)
  assert.equal(typeof layout(), 'string')
  assert.deepEqual(search('memory', { limit: 1 }), expected)
  const entries = JSON.parse(layout())
  // A malformed cached entry must fail even when the page is already full.
  entries[127][1] = -1
  update.run(JSON.stringify(entries))
  assert.throws(() => search('memory', { limit: 1 }), /Incomplete search layout/)
  assert.throws(() => search('memory', { order: 'paper', offset: 50, limit: 1 }), /Incomplete search layout/)
  replaceSearch(db, 'd', [])
  replaceSearch(db, 'd', rows.get('d'), 'd.pdf')
  assert.deepEqual(search('memory', { limit: 1 }), expected)
})

test('only zero strict matches permit partial hits; numbers and quoted phrases remain mandatory', t => {
  const { search } = fixture(t, papers)
  const strict = search('memory decay GPT-4')
  assert.equal(strict.matched, 3)
  assert.equal(strict.degraded, undefined)
  assert.equal(search('memory decay GPT-4', { offset: 3 }).hits.length, 0)
  assert.equal(search('memory decay', { documentIds: ['b'] }).matched, 0)
  assert.equal(search('memory decay GPT-5').matched, 0)
  assert.equal(search('memory decay "never seen"').matched, 0)
  const partial = search('memory decay GPT-4 absent')
  assert.equal(partial.degraded, true)
  assert.deepEqual(partial.hits.map(hit => [hit.documentId, hit.blockId, hit.matched]), [
    ['z', 'p1-p1', '3/4'], ['a', 'p1-p1', '3/4'], ['z', 'p1-r5', '3/4'],
  ])
})

test('one projection batch replaces sparse ranges, reuses tail IDs and rolls back failed reads', t => {
  const { db, rows, search } = fixture(t, [])
  const short = [{ blockId: 'p1-p1', text: 'memory' }, { blockId: 'p1-p2', text: '' }]
  const large = Array.from({ length: 300 }, (_, i) => ({ blockId: `p${i + 1}-p1`, text: 'memory anchor' }))
  const updated = [{ blockId: 'p1-p1', text: 'memory updated' }]
  for (const [id, data] of [['first', short], ['long', large], ['last', short]]) {
    rows.set(id, data)
    replaceSearch(db, id, data)
  }
  const before = search('memory')
  db.exec('BEGIN IMMEDIATE')
  const fail = searchWriter(db)
  fail('first', [])
  assert.throws(() => fail('long', { length: 2, read(i) {
    if (i) throw new Error('broken frame')
    return updated[0]
  } }), /broken frame/)
  db.exec('ROLLBACK')
  assert.deepEqual(search('memory'), before)
  db.exec('BEGIN IMMEDIATE')
  const replace = searchWriter(db)
  replace('first', [])
  replace('last', updated, 'changed.pdf', 0)
  replace('long', updated)
  replace('first', short)
  db.exec('COMMIT')
  rows.set('last', updated)
  rows.set('long', updated)
  assert.equal(search('anchor').matched, 0)
  assert.equal(search('memory').matched, 3)
  assert.equal(search('updated', { activeOnly: true }).matched, 1)
  assert.equal(search('updated', { documentIds: ['last'] }).hits[0].paper, 'changed.pdf')
  assert.equal(db.prepare('SELECT count(*) n FROM search_terms').get().n, 4)
  assert.equal(db.prepare('SELECT count(*) n FROM search_layout').get().n, 3)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('incremental replacements, rename, delete, reinsert and rollback preserve scoped corpus statistics', async t => {
  const { db, rows, search } = fixture(t, papers)
  const before = search('memory')
  db.exec('BEGIN IMMEDIATE')
  replaceSearch(db, 'z', [])
  replaceSearch(db, 'a', [{ blockId: 'p1-p1', text: 'not in snapshot' }])
  db.exec('ROLLBACK')
  initSearch(db)
  assert.deepEqual(search('memory'), before)
  const next = paper('z', 'changed.pdf', ['memory uniquevalue 罕见', 'memory memory'])
  rows.set('z', markedSegments(next.markdown, { preserveIndent: true }))
  db.exec('BEGIN IMMEDIATE')
  replaceSearch(db, 'z', rows.get('z'), next.pdfName)
  replaceSearch(db, 'b', [])
  replaceSearch(db, 'missing', [])
  db.exec('COMMIT')
  assert.equal(search('哈哈').matched, 0)
  assert.equal(search('罕见').hits[0].paper, next.pdfName)
  const scan = await scanMatches({ records: [next, papers[1]], query: 'memory' })
  assert.deepEqual(search('memory').hits, pageOf({ rows: scan.rows, offset: 0, limit: 20 }))
  assert.equal(search('memory').scanned, 2)
  db.exec('BEGIN IMMEDIATE')
  replaceSearch(db, 'b', rows.get('b'))
  db.exec('COMMIT')
  assert.equal(search('forgetfulness', { documentIds: ['b'] }).hits[0].paper, 'b')
  assert.equal(search('memory').scanned, 3)
})

test('common stems and CJK need only page reads; phrase and long CJK candidates require literal verification', t => {
  const records = Array.from({ length: 64 }, (_, i) => paper(String(i), `n${i}.pdf`, [
    'retrieving 研究方法', i === 8 ? '神经网络 rare token' : i === 9 ? '神经与经网及网络 token rare' : 'ordinary',
  ]))
  const { db, rows, search, reads } = fixture(t, records)
  assert.equal(db.prepare('SELECT count(keys) AS n FROM search_terms').get().n, 0)
  for (const query of ['retrieving', '研', '研究']) {
    const page = search(query, { offset: 15, limit: 3 })
    assert.equal(page.matched, 64)
    assert.equal(page.candidates, 3)
    assert.equal(reads.splice(0).length, 3)
  }
  assert.equal(search('nonexistent').candidates, 0)
  const section = { blockId: 'p1-h1', title: 'Method' }
  rows.get('8')[1].section = section
  for (const query of ['神经网络', '"rare token"']) {
    const page = search(query)
    assert.equal(page.matched, 1)
    assert.equal(page.hits[0].documentId, '8')
    assert.deepEqual(page.hits[0].section, section)
    assert.deepEqual(new Set(reads.splice(0).map(([id]) => id)), new Set(['8', '9']))
  }
  assert.equal(search('研究', { documentIds: ['8'] }).matched, 1)
  assert.deepEqual(reads, [['8', 0]])
})

test('mismatched content, anchors and incompatible tokenizer versions fail closed', t => {
  const { db, search } = fixture(t, [paper('one', 'one.pdf', ['memory memory'])])
  for (const row of [undefined, { blockId: 'p2-p2', text: 'memory memory' }, { blockId: 'p1-p1', text: 'memory decay' }]) {
    assert.throws(() => search('memory', { readBlock: () => row }), /mismatch/)
  }
  db.exec("UPDATE search_meta SET version='old'")
  assert.throws(() => search('memory'), /rebuild/)
  assert.throws(() => replaceSearch(db, 'one', []), /rebuild/)
  assert.throws(() => initSearch(db), /rebuild/)
})

test('search updates tolerate a 64-bit SQLite connection rowid without hiding errors', t => {
  const { db, search } = fixture(t, papers)
  db.exec('CREATE TABLE other(id INTEGER PRIMARY KEY); INSERT INTO other VALUES (9007199254740993)')
  const write = searchWrite(db, 'UPDATE other SET id=id')
  assert.equal(write.run().lastInsertRowid, 9007199254740993n)
  assert.throws(() => searchWrite(db, 'INSERT INTO other SELECT * FROM other').run(), /UNIQUE/)
  db.exec('BEGIN IMMEDIATE')
  replaceSearch(db, 'z', [])
  db.exec('COMMIT')
  assert.equal(search('memory').scanned, 2)
  assert.equal(typeof search('memory').matched, 'number')
})
