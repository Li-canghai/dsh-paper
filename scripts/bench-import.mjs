// Offline A/B: same source snapshot, durability and activation checks. Never use a real library.
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { importLegacy } from '../lib/next-import.js'
import { openStore } from '../lib/next-store.js'
import { storePathsOf } from '../lib/store-paths.js'
import { fixture } from './bench-storage.mjs'
import { manage } from './storage-next.mjs'

function createSource(source, count) {
  const documents = {}
  const put = (path, data) => writeFileSync(path, data, { flag: 'wx' })
  for (let i = 0; i < count; i++) {
    const { id, pdfName, pdf, markdown, content, metadata, item } = fixture(i)
    const p = storePathsOf(source, { id, pdfName })
    mkdirSync(p.dir, { recursive: true })
    put(p.pdf, pdf)
    put(p.markdown, markdown)
    put(p.outline, '')
    put(p.content, JSON.stringify(content))
    put(p.item, JSON.stringify(item))
    const files = { markdown: basename(p.markdown), content: basename(p.content), outline: basename(p.outline) }
    put(p.manifest, JSON.stringify({ schemaVersion: 2, documentId: id, pdfNameAtParse: pdfName, metadata, files }))
    documents[id] = { id, pdfName, pdfPath: p.pdf, artifact: { kind: 'sidecar', base: 'pdf-directory',
      markdownPath: files.markdown, outlinePath: files.outline, contentPath: files.content, manifestPath: basename(p.manifest) } }
  }
  put(join(source, 'state.json'), JSON.stringify({ version: 3, documents }))
}

function serial(source, target) {
  let report
  const store = openStore(target, { initialize(s) { report = importLegacy(source, s) } })
  store.close()
  return report
}

export async function compareImport(count = 100, rounds = 4) {
  assert(Number.isSafeInteger(count) && count >= 1 && count <= 10000)
  assert(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 10)
  const tmp = join(import.meta.dirname, '..', '.tmp')
  mkdirSync(tmp, { recursive: true })
  assert(lstatSync(tmp).isDirectory() && !relative(tmp, realpathSync.native(tmp)))
  const base = mkdtempSync(join(tmp, 'import-comparison-'))
  const source = join(base, 'source')
  createSource(source, count)
  const times = { serial: [], batched: [] }
  let reference
  for (let i = 0; i < rounds; i++) {
    for (const mode of i % 2 ? ['batched','serial'] : ['serial','batched']) {
      const target = join(base, mode + i)
      const start = performance.now()
      const report = mode === 'serial' ? serial(source, target) : await manage(['import', source, target])
      times[mode].push(Number((performance.now() - start).toFixed(2)))
      assert.equal(report.documents, count)
      const store = openStore(target)
      try {
        assert.equal(store.sync(), 0)
        const rows = []
        for (let offset = 0; offset < count; offset += 400) {
          const page = store.list({ offset, limit: 400 })
          assert.equal(page.total, count)
          rows.push(...page.items.map(({ id, item, pdfName }) => ({ id, item, pdfName })))
        }
        const hits = store.search({ query: '记忆', limit: 20 }).hits
        assert.equal(rows.length, count)
        assert(hits.length > 0)
        reference ??= { report, rows, hits }
        assert.deepEqual({ report, rows, hits }, reference)
      } finally { store.close() }
    }
  }
  return { base, count, rounds, node: process.versions.node, sqlite: process.versions.sqlite, times }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await compareImport(Number(process.argv[2] ?? 100), Number(process.argv[3] ?? 4))))
}
