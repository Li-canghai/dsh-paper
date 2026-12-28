import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { markedSegments } from '../lib/blocks.js'
import { initSearch, querySearch, replaceSearch, searchWrite } from '../lib/next-search.js'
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
