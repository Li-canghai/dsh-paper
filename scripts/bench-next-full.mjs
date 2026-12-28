// Offline full-mode route benchmark. No network, parser, live profile, or browser.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply, API_BASE } from '../lib/index.js'
import { openStore } from '../lib/next-store.js'
import { longPaper } from './bench-reader.mjs'

const count = Number(process.argv[2] ?? 10000)
assert([100, 10000, 50000].includes(count), 'Choose 100 (smoke), 10000 or 50000')
const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const batch = fs.mkdtempSync(join(tmp, 'bench-full-')), root = join(batch, 'store')
const store = openStore(root), routes = new Map(), dispose = []
const output = { node: process.version, count }
async function request(path, body) {
  const url = new URL(API_BASE + path, 'http://localhost')
  const res = await routes.get(url.pathname)(new Request(url, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
  assert.equal(res.status, 200, path)
  return res.json()
}
async function latency(fn) {
  const samples = []
  for (let i = 0; i < 33; i++) {
    const start = performance.now()
    await fn()
    if (i >= 2) samples.push(performance.now() - start)
  }
  samples.sort((a,b) => a-b)
  return { p50: +samples[15].toFixed(3), p95: +samples[29].toFixed(3) }
}
try {
  const ids = []
  for (let start = 0; start < count; start += 100) {
    const docs = Array.from({ length: 100 }, (_, j) => {
      const i = start + j
      const text = i ? 'common example' : 'singulartarget example'
      return { pdf: Buffer.from('%PDF-1.6 synthetic ' + i), pdfName: i + '.pdf',
        markdown: '<!-- b:p1-p1 -->\n' + text, content: [{ type: 'text', page_idx: 0, text }] }
    })
    ids.push(...(await store.addBatch(docs)).map(r => r.id))
  }
  store.sync()
  await apply({ on() {}, get() {}, effect(setup) { dispose.push(setup()) },
    inject([name], setup) { if (name === 'connection') setup({ connection: { fetch: {
      register(route) { routes.set(route.path, route.fetch) }
    } } }) }
  }, { runtimeDir: join(batch, 'unused'), storageNextDir: root, storageNextFull: true,
    metadataResolver: {}, fetch() { throw new Error('No network') } })
  const list = async offset => {
    const result = await request('/library?page=1&limit=50&offset=' + offset)
    assert.equal(result.total, count)
    assert.equal(result.items.length, 50)
  }
  output.firstMs = await latency(() => list(0))
  output.deepMs = await latency(() => list(count - 50))
  const query = 'singulartarget'
  output.searchMs = await latency(async () => {
    const answer = await request('/next-list?query=' + query)
    assert.equal(answer.total, 1)
    assert.equal(answer.items[0].documentId, ids[0])
  })
  // Isolate scope overhead separately from the full HTTP request.
  assert.deepEqual(store.search({ query, trashed: false }), store.search({ query, documentIds: ids }))
  output.activeMs = await latency(() => store.search({ query, trashed: false }))
  output.explicitMs = await latency(() => store.search({ query, documentIds: ids }))
  const ref = store.add(longPaper(9411))
  const path = '/next-window?id=' + ref.id + '&offset=5000&version=' + ref.version
  const read = fs.readSync
  let bytes = 0
  fs.readSync = (...args) => { const n = read(...args); bytes += n; return n }
  try {
    const result = await request(path)
    assert.equal(result.blocks.length, 24)
    output.window = { blocks: result.total, returned: result.blocks.length, bytes }
  } finally { fs.readSync = read }
  output.windowMs = await latency(() => request(path))
  const documentId = ids[0]
  let version = store.get(documentId).version
  const log = new DatabaseSync(join(root, 'db/recovery.sqlite'), { readOnly: true })
  try {
    const size = log.prepare('SELECT coalesce(sum(length(cast(payload AS blob))),0) AS n FROM events WHERE seq>?')
    const from = ref.version
    output.noteBytes = {}
    for (let i = 1; i <= 500; i++) {
      const reply = await request('/marks', { documentId, version, blockId: 'p1-p1', quote: query,
        sourceLanguage: 'source', color: 'yellow', note: String(i) })
      version = reply.version
      assert.equal(reply.marks.length, i)
      if ([50,100,200,500].includes(i)) output.noteBytes[i] = size.get(from).n
    }
    assert(output.noteBytes[500] < output.noteBytes[100] * 6)
  } finally { log.close() }
  console.log(JSON.stringify(output))
} finally {
  for (const close of dispose.reverse()) await close?.()
  store.close()
}
