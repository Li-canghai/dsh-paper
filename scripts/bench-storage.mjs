// Offline, bounded, reproducible comparison. No access to DSH_HOME, no cleanup of other runs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { openStore } from '../lib/next-store.js'
import { createLibraryCatalog } from '../lib/library-catalog.js'
import { normalizeItem, writeItem } from '../lib/library.js'
import { runIndexedSearch, syncIndex } from '../lib/search-index.js'
import { scanMatches, pageOf } from '../lib/search-scan.js'

const now = () => performance.now()
const ms = n => Number(n.toFixed(2))
function bytes(dir) {
  return readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
    const path = join(dir, entry.name)
    return sum + (entry.isDirectory() ? bytes(path) : entry.isFile() ? statSync(path).size : 0)
  }, 0)
}

export function fixture(n) {
  const pdfName = 'Paper-' + n + '.pdf', pdf = Buffer.from('%PDF-1.6\nfixture ' + n)
  const id = createHash('sha256').update(pdf).digest('hex')
  const terms = 'temporal entropy agent recall dialogue context retrieval memory decay attention token latent'.split(' ')
  const content = Array.from({ length: 12 }, (_, i) => {
    const phrase = i === 3 && n % 97 === 0 ? 'cortex episodic 记忆' : i === 5 ? '模型学习' : ''
    const text = terms.slice(i, i + 4).join(' ') + ' ' + n + ' ' + phrase + ' ' + terms[(n + i) % terms.length]
    return { type: 'text', page_idx: i, text }
  })
  const markdown = content.map(({ text }, i) => `<!-- b:p${i+1}-p1 -->\n${text}`).join('\n\n')
  const item = normalizeItem({ tags: ['tag' + (n % 20)], status: ['unread','reading','read'][n%3], added: new Date(1700000000000 + n).toISOString() })
  return { id, pdfName, pdf, markdown, content, item, metadata: { title: pdfName, year: String(2000 + n % 25) } }
}

export async function benchmark(count = 10000, rounds = 5, report = () => {}) {
  if (![count, rounds].every(Number.isSafeInteger) || count < 1 || count > 10000 || rounds < 1 || rounds > 30) throw new RangeError('Bad benchmark size')
  const temp = fileURLToPath(new URL('../.tmp/', import.meta.url))
  mkdirSync(temp, { recursive: true })
  assert(lstatSync(temp).isDirectory())
  const base = mkdtempSync(join(temp, 'storage-comparison-'))
  const legacy = join(base, 'old'), next = join(base, 'new')
  const src = join(legacy, 'library')
  mkdirSync(src, { recursive: true })
  const records = [], documents = []
  const store = openStore(next)
  const catalog = createLibraryCatalog({ root: legacy, documents: async () => records,
    libraryPath: join(legacy, 'library.json'), entry: { library: async () => ({ collections: [] }),
      metadata: record => ({ identity: { id: record.id }, itemPath: record.itemPath, readDocument: record }),
      read: async record => ({ documentId: record.id, pdfName: record.pdfName, item: record.item, ...record.metadata }),
    } })
  const result = { count, blocks: count * 12, rounds, node: process.versions.node, sqlite: process.versions.sqlite, base, times: {}, queries: {} }
  const time = async (label, op) => {
    const start = now()
    const value = await op()
    ;(result.times[label] ??= []).push(ms(now() - start))
    return value
  }
  try {
    for (let first = 0; first < count; first += 100) {
      const inputs = Array.from({ length: Math.min(100, count - first) }, (_, i) => fixture(first + i))
      await time('oldSource', () => {
        for (const { id, pdfName, pdf, item, markdown, content, metadata } of inputs) {
          const path = join(src, id)
          const markdownPath = path + '.md', itemPath = path + '.item.json', contentPath = path + '.content.json'
          for (const [file, blob] of [[markdownPath, markdown],[path + '.pdf', pdf],[contentPath, JSON.stringify(content)],
            [itemPath, JSON.stringify(item, null, 2)], [path + '.dsh-paper.json', JSON.stringify({ documentId: id, metadata })]]) {
            writeFileSync(file, blob, { flag: 'wx' })
          }
          records.push({ id, pdfName, itemPath, markdownPath, item, metadata, pdfPath: path + '.pdf',
            artifact: { kind: 'sidecar', markdownPath: id + '.md', contentPath: id + '.content.json', outlinePath: id + '.outline.md', manifestPath: id + '.dsh-paper.json' } })
          documents.push({ documentId: id, markdownPath, contentPath, pdfName })
        }
      })
      await time('newSource', () => store.addBatch(inputs))
    }
    report('written')
    await time('oldCatalogBuild', () => catalog.synchronize())
    await time('oldSearchBuild', () => syncIndex({ root: legacy, documents }))
    assert.equal(await time('newSearchBuild', () => store.sync()), count)
    report('indexed')
    const page = { limit: 50, lite: true }
    const comparePage = async (label, request) => {
      const a = await time('old' + label, () => catalog.view(request))
      const b = await time('new' + label, () => store.list(request))
      assert.equal(a.total, b.total)
      assert.deepEqual(a.items.map(x => x.documentId), b.items.map(x => x.documentId))
    }
    for (let i = 0; i < rounds; i++) {
      await comparePage('Page', page)
      await comparePage('Filtered', { ...page, tag: 'tag2', status: 'read' })
      await comparePage('Deep', { ...page, offset: Math.floor(count / 2) })
      const rec = records[i % count]
      await time('oldStarPage', async () => {
        rec.item = await writeItem(rec.itemPath, { ...rec.item, starred: true })
        catalog.invalidate()
        await catalog.view(page)
      })
      await time('newStarPage', () => { store.item([rec.id], { action: 'star' }); store.list(page) })
      assert.equal(store.sync(), 0)
    }
    for (const [label, query, scan] of [['Word','cortex',false],['Frequent','attention',false],['CJK','记忆',true],['Phrase','"cortex episodic"',true]]) {
      const options = { query, offset: 0, limit: 20, snippetChars: 90 }
      for (let i = 0; i < rounds; i++) {
        const old = await time('old' + label, async () => {
          if (!scan) return runIndexedSearch({ root: legacy, documents, scope: documents, ...options })
          const raw = await scanMatches({ records, ...options })
          assert.equal(raw.unreadable.length, 0)
          return { hits: pageOf({ ...options, rows: raw.rows }), matched: raw.matched }
        })
        const fresh = await time('new' + label, () => store.search(options))
        assert(old && old.matched > 0)
        assert.equal(fresh.matched, old.matched)
        assert.deepEqual(fresh.hits, old.hits)
        result.queries[label] = { hits: fresh.matched, reads: fresh.candidates }
      }
      report(label)
    }
  } finally { store.close(); catalog.stop() }
  result.bytes = { legacy: bytes(legacy), next: bytes(next),
    oldSearch: statSync(join(legacy, 'index/search.sqlite')).size, newSearch: statSync(join(next,'search.sqlite')).size,
    main: statSync(join(next,'db/main.sqlite')).size, journal: statSync(join(next,'db/recovery.sqlite')).size,
    packs: bytes(join(next,'packs')) }
  for (const key of ['oldSource','newSource']) result.times[key] = [ms(result.times[key].reduce((a,b) => a+b, 0))]
  return result
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await benchmark(Number(process.argv[2] ?? 10000), Number(process.argv[3] ?? 5)), null, 2))
}
