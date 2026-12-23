// Manual local diagnostic: node --expose-gc test/reader-load.perf.mjs [index snapshot]
// Measures the registered /reader route through consumed JSON, excluding fixture creation,
// process startup, HTTP transport, browser rendering, PDF parsing, and model requests.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { splitBlocks } from '../lib/blocks.js'

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const scratch = join(workspace, '.runtime', 'paper-reader-perf')
await mkdir(scratch, { recursive: true })
const root = await mkdtemp(join(scratch, 'sample-'))
// Deliberately retained under .runtime for inspection; no user corpus is read.
const entry = process.argv[2] ? pathToFileURL(resolve(process.argv[2])).href : new URL('../lib/index.js', import.meta.url).href
const { apply, API_BASE } = await import(entry)
const documents = {}
for (const count of [350, 3500]) {
  const id = String(count).padStart(64, '0')
  const dir = join(root, 'library', id)
  await mkdir(dir, { recursive: true })
  const content = Array.from({ length: count }, (_, i) => i % 20 === 0
    ? { type: 'text', text_level: 1, text: `Section ${i / 20}`, page_idx: Math.floor(i / 12) }
    : i % 17 === 0 ? { type: 'equation', text: '$$S_t = \\sum_{i=1}^n x_i$$', page_idx: Math.floor(i / 12) }
    : { type: 'text', text: `Synthetic paragraph ${i}. ` + 'An observed state changes with new evidence and consistent context. '.repeat(7), page_idx: Math.floor(i / 12), bbox: [10, 20, 900, 200] })
  const blocks = splitBlocks(content)
  const doc = { id, pdfName: 'synthetic.pdf', pdfPath: join(dir, 'synthetic.pdf'), outlineText: '- Synthetic sections', artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'synthetic.md', outlinePath: 'synthetic.outline.md', manifestPath: 'synthetic.dsh-paper.json', contentPath: 'synthetic.content.json' } }
  documents[id] = doc
  const marks = blocks.filter((_, i) => i % 10 === 1).map((block, i) => ({ id: `mark-${i}`, blockId: block.id, quote: block.sourceText.slice(0, 30), note: `Synthetic note ${i}`, color: 'yellow' }))
  await writeFile(join(dir, 'synthetic.content.json'), JSON.stringify(content))
  await writeFile(join(dir, 'synthetic.translation.json'), JSON.stringify({ schemaVersion: 1, blocks: blocks.map(block => ({ id: block.id, zh: '合成译文。'.repeat(25), status: 'ok' })), stats: { completed: count } }))
  await writeFile(join(dir, 'synthetic.reader.json'), JSON.stringify({ schemaVersion: 1, marks }))
  await writeFile(join(dir, 'synthetic.discussion.json'), JSON.stringify({ schemaVersion: 1, threads: [] }))
  await writeFile(join(dir, 'synthetic.item.json'), JSON.stringify({ schemaVersion: 1, progress: { blockId: blocks[1].id, at: '2026-01-01T00:00:00Z' } }))
}
await writeFile(join(root, 'state.json'), JSON.stringify({ version: 3, documents, jobs: {}, selections: {}, settings: { translationAuto: false } }))
await writeFile(join(root, 'usage.json'), JSON.stringify({ schemaVersion: 1, records: {} }))
const routes = new Map()
apply({ logger: { info() {}, warn() {}, error() {} }, get() {}, on() { return () => {} }, inject(names, callback) {
  if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
  if (names.includes('tools')) callback({ tools: { register() {} } })
} }, { runtimeDir: root })
const results = []
for (const [id, doc] of Object.entries(documents)) {
  const count = Number(id)
  const call = async () => {
    const response = await routes.get(`${API_BASE}/reader`).fetch(new Request(`http://127.0.0.1${API_BASE}/reader?sessionId=perf&documentId=${id}`))
    assert.equal(response.status, 200)
    return response.json()
  }
  const firstStart = performance.now()
  let endpoint = await call()
  const firstOpenMs = Number((performance.now() - firstStart).toFixed(3))
  assert.equal(endpoint.blocks.length, count)
  assert.equal(endpoint.marks.length, count / 10)
  const expected = JSON.stringify(endpoint)
  const samples = []
  global.gc?.()
  const beforeHeap = process.memoryUsage().heapUsed
  for (let sample = 0; sample < 15; sample += 1) {
    const started = performance.now()
    endpoint = await call()
    samples.push(Number((performance.now() - started).toFixed(3)))
    assert.equal(JSON.stringify(endpoint), expected)
  }
  global.gc?.()
  const median = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]
  results.push({ count, sourceBytes: Buffer.byteLength(await readFile(join(dirname(doc.pdfPath), 'synthetic.content.json'))), responseBytes: Buffer.byteLength(expected), firstOpenMs, samplesMs: samples, medianMs: median, retainedHeapDeltaBytes: process.memoryUsage().heapUsed - beforeHeap })
}
const switchSamples = []
for (let sample = 0; sample < 10; sample += 1) {
  const start = performance.now()
  for (const id of Object.keys(documents)) {
    const response = await routes.get(`${API_BASE}/reader`).fetch(new Request(`http://127.0.0.1${API_BASE}/reader?sessionId=perf&documentId=${id}`))
    const body = await response.json()
    assert.equal(body.document.id, id)
    assert.equal(body.blocks.length, Number(id))
  }
  switchSamples.push(Number((performance.now() - start).toFixed(3)))
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, endpoint: 'GET /reader -> Response.json()', state: 'fresh process, files just created (OS cache warm), no product cache, first open then 15 reopens; endpoint retained', memory: 'post-GC heap delta after reopens; setup endpoint and serialized expectation already live; not peak/RSS or a budget', results, switchPairSamplesMs: switchSamples }, null, 2))
