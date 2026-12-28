import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, API_BASE } from '../lib/index.js'
import { openStore } from '../lib/next-store.js'
import { openJournal } from '../lib/next-journal.js'
import { schema } from '../lib/next-state.js'
import { packPath } from '../lib/next-pack.js'

export function longPaper(count = 1024) {
  const content = [], lines = [], blocks = []
  for (let i = 0; i < count; i++) {
    const page = i + 1
    if (i % 16 === 0) {
      const title = `${i / 16 + 1} Methods ${page}`
      content.push({ type: 'text', page_idx: i, text_level: 1, text: title })
      lines.push(`<!-- b:p${page}-h1 -->\n# ${title}`)
    }
    const text = 'Retrieval 记忆 ' + Array.from({ length: 10 }, (_, j) =>
      createHash('sha256').update(`${i}.${j}`).digest('hex')).join(' ')
    content.push({ type: 'text', page_idx: i, text, bbox: [10, 60, 300, 90] })
    lines.push(`<!-- b:p${page}-p1 -->\n${text}`)
    blocks.push({ id: `p${page}-p1`, zh: '翻译 ' + text.slice(12, 340) })
  }
  return { pdf: Buffer.from('%PDF-1.6 long'), pdfName: 'Long.pdf', content, markdown: lines.join('\n\n'),
    translation: { blocks, schemaVersion: 1 }, marks: [{ id: 'm', blockId: 'p2-p1', quote: 'Retrieval' }] }
}

export async function withTools(root, visit) {
  const tools = new Map(), dispose = []
  await apply({ effect(fn) { dispose.push(fn()) }, inject(_, setup) {
    setup({ tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } } })
  } }, { storageNextDir: root, runtimeDir: join(root, '..', 'unused') })
  try { return await visit((args, name = 'read') => tools.get('Paper_' + name).execute(args)) }
  finally { for (const close of dispose.reverse()) close() }
}

export function markLegacy(root, version = 1) {
  assert([1, 2, 3, 4].includes(version))
  openJournal(join(root, 'db'), schema).close()
  fs.writeFileSync(join(root, 'storage-format'), `dsh-paper-next/${version}`, { flag: 'wx' })
}

export function layoutSample(name, count = 512) {
  const paper = longPaper(count)
  if (name.startsWith('missing')) paper.markdown = ''
  if (name === 'weak') paper.markdown = paper.markdown.replaceAll('Retrieval', 'Retrieved')
  if (name === 'weak' || name === 'missing-repeated') {
    paper.translation.blocks.forEach((b, i) => { b.zh = '译文'.repeat(150) + i })
  } else if (name === 'missing-independent') {
    paper.translation.blocks.forEach((b, i) => {
      b.zh = Array.from({ length: 5 }, (_, j) => createHash('sha256').update(`zh${i}..${j}`).digest('hex')).join(' ')
    })
  } else if (name === 'missing-none') paper.translation = {}
  else if (!['normal', 'missing'].includes(name)) throw new Error('Unknown fixture')
  return paper
}

export async function compareLayouts(count = 512) {
  const results = {}
  for (const name of ['normal', 'missing', 'missing-independent', 'missing-repeated', 'missing-none', 'weak']) {
    const compare = new Map(), paper = layoutSample(name, count)
    results[name] = {}
    for (const version of [1, 2, 3]) {
      results[name][version] = await measureReader(count, version, compare, paper)
    }
  }
  return results
}

export async function measureReader(count = 1024, version = 3, compare = new Map(), input) {
  assert(Number.isSafeInteger(count) && count >= 64 && count <= 4096)
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  const root = fs.mkdtempSync(join(tmp, 'reader-'))
  if (version !== 5) markLegacy(root, version)
  const store = openStore(root)
  let ref
  try {
    const paper = input ?? longPaper(count)
    ref = store.add(paper)
    const full = store.read(ref.id)
    for (const key of ['content', 'markdown', 'translation']) assert.deepEqual(full[key], paper[key])
  } finally { store.close() }
  const bytes = fs.statSync(packPath(root, ref.pack)).size
  const reads = {}, milliseconds = {}
  await withTools(root, async call => {
    for (const request of [{ action: 'blocks', blockId: 'p2-p1' }, { action: 'section', section: '#1' },
      { action: 'translation', section: '#1' }, { action: 'notes' }, { action: 'meta' }]) {
      const args = { ...request, paper: ref.id }
      const original = fs.readSync
      let total = 0
      fs.readSync = (...args) => { const n = original(...args); total += n; return n }
      let result
      try { result = await call(args) } finally { fs.readSync = original }
      assert.equal(result.ok, true, result.notice)
      reads[request.action] = total
      if (compare.has(request.action)) assert.deepEqual(result, compare.get(request.action))
      else compare.set(request.action, result)
      const samples = []
      for (let i = 0; i < 9; i++) {
        const start = performance.now()
        const reply = await call(args)
        samples.push(Number((performance.now() - start).toFixed(3)))
        assert.deepEqual(reply, result)
      }
      milliseconds[request.action] = samples.sort((a, b) => a - b)[4]
    }
  })
  return { count, bytes, reads, milliseconds }
}

export async function compareReader(count = 1024) {
  const compare = new Map()
  return { legacy: await measureReader(count, 1, compare), layered: await measureReader(count, 3, compare) }
}

// Time the synchronous route through JSON response creation, not browser rendering.
async function measureWindows(count, version) {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  const batch = fs.mkdtempSync(join(tmp, 'reader-windows-'))
  const root = join(batch, 'store')
  fs.mkdirSync(root)
  if (version < 7) markLegacy(root, version)
  const store = openStore(root)
  let ref
  try { ref = store.add(longPaper(count)) } finally { store.close() }
  const dispose = []
  let fetchWindow
  try {
    await apply({
      effect(fn) { dispose.push(fn()) },
      inject([service], setup) {
        if (service === 'tools') return setup({ tools: { register() {} } })
        assert.equal(service, 'connection')
        setup({ connection: { fetch: { register(route) {
          if (route.path === API_BASE + '/next-window') fetchWindow = route.fetch
        } } } })
      },
    }, { storageNextDir: root, storageNextReader: true, runtimeDir: join(batch, 'unused') })
    const url = `http://localhost${API_BASE}/next-window?id=${ref.id}`
    const result = { count, version }
    const groups = { first: [url], jump: [url + `&block=p12-p1&version=${ref.version}`] }
    if (count >= 80) groups.scroll = [24, 48, 72].map(i => url + `&offset=${i}&version=${ref.version}`)
    for (const [name, paths] of Object.entries(groups)) {
      const requests = paths.map(p => new Request(p))
      const times = []
      let expected
      for (let i = 0; i < 45; i++) {
        const start = performance.now()
        const replies = requests.map(request => fetchWindow(request))
        if (i >= 4) times.push(performance.now() - start)
        const pages = await Promise.all(replies.map(reply => { assert.equal(reply.status, 200); return reply.text() }))
        expected ??= pages
        assert.deepEqual(pages, expected)
      }
      times.sort((a, b) => a - b)
      result[name] = { p50Ms: +times[20].toFixed(3), p95Ms: +times[38].toFixed(3),
        digest: createHash('sha256').update(expected.join('\n')).digest('hex').slice(0, 16) }
    }
    return result
  } finally { for (const close of dispose.reverse()) close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === '--windows') {
    for (const [count, version] of [[16, 7], [80, 7], [224, 7], [1024, 7], [128, 2], [1024, 3]]) {
      console.log(JSON.stringify(await measureWindows(count, version)))
    }
  } else {
    const layouts = process.argv[2] === '--layouts'
    console.log(JSON.stringify(layouts ? await compareLayouts(Number(process.argv[3] ?? 512))
      : await compareReader(Number(process.argv[2] ?? 1024))))
  }
}
