// Offline logical file lengths after close, and synchronous JS reads (not physical disk traffic).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../lib/next-store.js'
import { capacity } from './next-capacity.mjs'
import { longPaper } from './bench-reader.mjs'

const tmp = join(import.meta.dirname, '..', '.tmp')
fs.mkdirSync(tmp, { recursive: true })
assert(fs.lstatSync(tmp).isDirectory() && fs.realpathSync.native(tmp) === tmp)
const batch = fs.mkdtempSync(join(tmp, 'bench-space-'))

function measure(fn) {
  const read = fs.readSync
  let bytes = 0
  fs.readSync = (...args) => { const n = read(...args); bytes += n; return n }
  const start = performance.now()
  try { fn(); return { bytes, ms: Math.round(performance.now() - start) } }
  finally { fs.readSync = read }
}

function run(name, paper, edits = []) {
  const root = join(batch, name), store = openStore(root)
  const result = { name, edits: edits.length }
  try {
    const ref = store.add(paper)
    result.blocks = ref.count
    let version = ref.version
    result.edit = measure(() => {
      for (let i = 0; i < edits.length; i += 20) {
        version = store.edit(ref.id, version, { translations: edits.slice(i, i + 20) })
      }
    })
    result.index = measure(() => assert.equal(store.sync(), 1))
    result.verify = measure(() => assert.equal(store.verify().documents, 1))
    let full
    result.full = measure(() => { full = store.read(ref.id) })
    assert.equal(full.markdown, paper.markdown)
    assert.deepEqual(full.content, paper.content)
    assert.deepEqual(full.translation.blocks, edits.length ? edits : paper.translation.blocks)
    const samples = []
    for (let i = 0; i < 33; i++) {
      const start = performance.now()
      const found = store.search({ query: 'singulartarget' })
      if (i >= 2) samples.push(performance.now() - start)
      assert.equal(found.matched, 1)
    }
    samples.sort((a,b) => a-b)
    result.searchP50 = +samples[15].toFixed(3)
    result.searchP95 = +samples[29].toFixed(3)
  } finally { store.close() }
  const { bytes, categories } = capacity(root)
  result.total = bytes
  for (const [key, data] of Object.entries(categories)) result[key] = data.bytes
  const db = new DatabaseSync(join(root, 'search.sqlite'), { readOnly: true })
  try {
    result.layoutBytes = db.prepare('SELECT sum(length(cast(layout AS blob))) AS bytes FROM search_layout').get().bytes
  } finally { db.close() }
  console.log(JSON.stringify(result))
}

function sample() {
  const paper = longPaper(2048)
  paper.markdown = paper.markdown.replace('Retrieval', 'singulartarget Retrieval')
  return paper
}
console.log(process.version)
run('standard', sample())
const mixed = sample()
mixed.markdown = 'Draft v2\n\n' + mixed.markdown.replaceAll('\n\n', '  \r\n\r\n') + '\n'
run('mixed', mixed)
const revised = sample()
const edits = revised.translation.blocks.map(({ id, zh }, i) => ({
  id, zh: '第' + i + '段：' + zh, status: 'ok', sourceHash: zh.slice(-64),
}))
run('translated', revised, edits)
