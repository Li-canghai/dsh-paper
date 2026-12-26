// Offline follow-up for a completed --submit-mixed batch only. Never submit a PDF.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, API_BASE } from '../lib/index.js'
import { stripBlockMarkers } from '../lib/blocks.js'
import { readMineruArchive } from '../lib/mineru.js'
import { requestedFilesFromZip } from '../lib/result-archive.js'
import { openStore, restoreStore } from '../lib/next-store.js'
import { blobPath } from '../lib/next-pack.js'
import { capacity } from './next-capacity.mjs'
import { references } from './next-references.mjs'
import { orchardPdf } from './next-orchard.mjs'

export function features(content) {
  const has = (page, type, fn) => content.some(row => row.page_idx === page - 1 && row.type === type && fn(row))
  const table = ['Plot Morning Evening', 'Cedar 14 19', 'Maple 27 31', 'Willow 36 42']
  return {
    chinese: has(1, 'text', r => r.text.includes('清晨观测记录显示，果园东侧的杏树花期较长。')),
    equation: has(1, 'equation', r => r.text.replace(/[\s$]/g, '') === 'y=3x+7'),
    detachedOneAsPage: has(1, 'page_number', r => r.text === '1'),
    table: has(2, 'table', r => {
      const rows = [...(r.table_body ?? '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
      return rows.length === table.length && rows.every((match, i) => {
        const cells = [...match[1].matchAll(/<t[hd]\b[^>]*>(.*?)<\/t[hd]>/gis)]
        return cells.length === 3 && cells.map(m => m[1].trim()).join(' ') === table[i]
      })
    }),
    chart: has(3, 'chart', r => !!r.img_path),
    tableNote: has(2, 'table', r => r.table_footnote?.includes('The evening count was higher in every plot.')),
    chartNote: has(3, 'chart', r => r.chart_footnote?.includes('The northern transect had the greatest coverage.')),
  }
}

async function readWindows(dir, root, id, expected, files) {
  const routes = new Map()
  let close
  await apply({
    effect(setup) { close = setup() },
    inject([name], setup) {
      if (name === 'tools') return setup({ tools: { register() {} } })
      setup({ connection: { fetch: { register(r) { routes.set(r.path, r.fetch) } } } })
    },
  }, { storageNextDir: root, runtimeDir: join(dir, 'unused'), storageNextReader: true })
  function get(path, args) {
    const url = API_BASE + path
    const response = routes.get(url)(new Request('http://localhost' + url + '?' + new URLSearchParams(args)))
    assert.equal(response.status, 200)
    return response
  }
  try {
    const queries = ['apricots', '果园东侧', '3 x + 7', 'Maple', 'evening count', 'Canopy', 'northern transect']
    for (const [i, query] of queries.entries()) {
      const result = await get('/next-list', { query }).json()
      const hit = result.items.find(x => x.documentId === id)
      assert(hit && !result.degraded)
      const page = await get('/next-window', { id, block: hit.blockId, limit: 1 }).json()
      const [b] = page.blocks
      assert.equal(b.id, hit.blockId)
      assert.equal(b.page, [1, 1, 1, 2, 2, 3, 3][i])
      assert([b.sourceText, b.html, b.footnote].some(text => text?.includes(query)))
    }
    const page = await get('/next-window', { id }).json()
    assert.deepEqual(page.blocks.map(b => b.id), expected.blocks.map(b => b.id))
    assert.equal(page.threads[0].question, 'After snapshot')
    assert.equal(page.blocks.find(b => b.id === page.threads[0].blockId).zh, '快照后的译文')
    const seen = new Set()
    for (const b of page.blocks) {
      if (!b.imagePath) continue
      const response = get('/next-image', { id, version: page.version, name: b.imagePath })
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), files.get(b.imagePath))
      seen.add(b.imagePath)
    }
    assert.equal(seen.size, files.size)
    return { queries: queries.length, images: seen.size }
  } finally { close() }
}

// Exercise the real decoded ZIP, not the SDK, against an independent synthetic store.
async function repeatedParse(dir, pdf, markdown, contentList, files) {
  const root = join(dir, 'repeat'), target = join(dir, 'latest')
  const images = Array.from(files, ([name, bytes]) => ({ name, bytes }))
  const parser = () => ({ markdown, contentList, images })
  const phases = []
  let previous, ids
  for (let i = 0; i < 3; i++) {
    const store = openStore(root)
    try {
      const input = previous ? { id: previous.id, expected: previous.version } : { pdfName: 'orchard.pdf', pdf }
      const result = await store.parse(input, parser)
      const current = store.read(result.id).blocks.map(b => b.id)
      if (!previous) { ids = current; store.snapshot() }
      else { assert.deepEqual(current, ids); assert.equal(result.kept, ids.length); assert.equal(result.retired, 0) }
      if (i === 2) assert.equal(result.pack, previous.pack)
      previous = result
      store.sync()
    } finally { store.close() }
    const { groups } = references(root)
    assert.equal(groups.unresolved.files, 0)
    phases.push({ live: groups.live, history: groups.historyOnly })
  }
  const copy = restoreStore(root, target)
  try {
    assert.deepEqual(copy.read(previous.id).blocks.map(b => b.id), ids)
    copy.sync()
    assert.equal(copy.search({ query: 'Maple' }).hits[0].blockId, ids.find(id => id.startsWith('p2-t')))
  } finally { copy.close() }
  const final = references(target)
  assert.deepEqual(final.groups.live, phases.at(-1).live)
  assert.equal(final.groups.historyOnly.files, 0)
  return { phases, kept: ids.length, missingHistoricalPacks: final.missingHistoricalPacks }
}

export async function verifyOrchard(batch) {
  if (!/^next-live-[A-Za-z0-9_-]{6}$/.test(batch ?? '')) throw new Error('Expected synthetic batch name')
  const tmp = join(import.meta.dirname, '..', '.tmp'), base = join(tmp, batch), source = join(base, 'store')
  for (const dir of [tmp, base, source]) assert(fs.lstatSync(dir).isDirectory() && !relative(dir, fs.realpathSync.native(dir)))
  const pdf = orchardPdf(true), id = createHash('sha256').update(pdf).digest('hex')
  const original = join(base, 'orchard.pdf')
  assert(fs.lstatSync(original).isFile() && fs.readFileSync(original).equals(pdf))
  const before = capacity(source)
  const sdk = join(source, 'sdk-output'), runs = fs.readdirSync(sdk)
  assert.equal(runs.length, 1)
  const zip = fs.readFileSync(join(sdk, runs[0], 'result.zip'))
  const { contentList: raw, markdown } = readMineruArchive(zip)
  const observed = features(raw)
  // Layout classifications are observations, not hard requirements on future models.
  for (const key of ['chinese', 'equation', 'table', 'chart']) assert(observed[key], key)
  const dir = fs.mkdtempSync(join(tmp, 'orchard-check-'))
  const first = join(dir, 'copy'), second = join(dir, 'replayed')
  const store = restoreStore(source, first)
  let expected, files
  try {
    assert.equal(store.verify().documents, 1)
    const doc = store.read(id)
    assert.deepEqual(doc.content, raw)
    assert.equal(stripBlockMarkers(doc.markdown), markdown)
    assert(fs.readFileSync(blobPath(first, id, 'pdf')).equals(pdf))
    files = requestedFilesFromZip(zip, doc.assets.map(a => a.name))
    assert.equal(files.size, 2)
    for (const [name, bytes] of files) assert(store.image(id, name).bytes.equals(bytes))
    store.sync()
  } finally { store.close() }
  const restored = capacity(first)
  assert.equal(restored.sdkBytes, 0)
  const copy = openStore(first)
  try {
    const doc = copy.read(id), blockId = doc.blocks.find(b => b.sourceText.includes('apricots')).id
    copy.snapshot()
    copy.edit(id, doc.version, { threads: [{ id: 'check', blockId, question: 'After snapshot' }],
      translations: [{ id: blockId, zh: '快照后的译文' }] })
    expected = copy.read(id)
  } finally { copy.close() }
  const withTail = capacity(first)
  const replay = restoreStore(first, second)
  try {
    assert.deepEqual(replay.read(id), expected)
    assert(fs.readFileSync(blobPath(second, id, 'pdf')).equals(pdf))
    assert.equal(replay.verify().documents, 1)
  } finally { replay.close() }
  const windows = await readWindows(dir, second, id, expected, files)
  const replayed = capacity(second)
  assert.equal(replayed.sdkBytes, 0)
  // Opening a WAL database read-only during recovery can still create -shm / -wal.
  const sourceAfter = capacity(source)
  const repeated = await repeatedParse(dir, pdf, markdown, raw, files)
  return { rows: raw.length, blocks: expected.blocks.length, features: observed, windows,
    before, sourceAfter, restored, withTail, replayed, repeated }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await verifyOrchard(process.argv[2]))) }
  catch (error) {
    const line = error.stack?.match(/verify-orchard[.]mjs:(\d+):/)?.[1]
    console.error('Offline validation failed; do not resubmit. Check verifier line', line ?? 'unknown')
    process.exitCode = 1
  }
}
