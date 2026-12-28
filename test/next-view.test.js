import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, relative } from 'node:path'
import test from 'node:test'
import { apply, API_BASE } from '../lib/index.js'
import { openStore } from '../lib/next-store.js'
import { packPath } from '../lib/next-pack.js'
import { readSource } from '../lib/next-document.js'
import { longPaper } from '../scripts/bench-reader.mjs'
import { createNextNavigation } from '../lib/client-parts/07-next-view.js'

async function view(t) {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  fs.mkdirSync(tmp, { recursive: true })
  assert(fs.lstatSync(tmp).isDirectory() && !relative(tmp, fs.realpathSync.native(tmp)))
  const dir = fs.mkdtempSync(join(tmp, 'next-view-')), root = join(dir, 'store')
  const store = openStore(root), routes = new Map()
  t.after(() => store.close())
  await apply({
    effect(setup) { t.after(setup()) },
    inject([service], setup) {
      if (service === 'tools') return setup({ tools: { register() {} } })
      assert.equal(service, 'connection')
      setup({ connection: { fetch: { register(route) {
        assert.deepEqual(route.methods, ['GET'])
        routes.set(route.path, route.fetch)
      } } } })
    },
  }, { storageNextDir: root, storageNextReader: true, runtimeDir: join(dir, 'unused') })
  assert.equal(routes.size, 5)
  function get(path, options) {
    const request = new Request('http://localhost' + API_BASE + path, options)
    return routes.get(new URL(request.url).pathname)(request)
  }
  async function api(path) {
    const response = get(path), body = await response.json()
    if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), { body })
    return body
  }
  return { store, api, get }
}

test('read-only routes: bounded pages, no paths, no writes, no cross-origin or trash access', async t => {
  assert.throws(() => apply({}, { storageNextReader: true }), /storageNextDir/)
  const { store, get, api } = await view(t)
  const papers = Array.from({ length: 35 }, (_, i) => ({ pdfName: i + '.pdf', pdf: Buffer.from('sample' + i) }))
  const [{ id }] = store.addMany([...papers, longPaper(16)])
  const first = (await api('/library?page=1&offset=88&query=legacy')).nextPage
  assert.equal(first.total, 36)
  assert.equal(first.items.length, 32)
  assert.equal((await api('/next-list?offset=32')).items.length, 4)
  assert(!JSON.stringify(first).includes('pdfPath'))
  assert.equal(get('/library', { method: 'POST' }).status, 405)
  assert.equal(get('/library', { headers: { origin: 'https://other.test' } }).status, 403)
  assert.equal(get('/next-window?id=bad').status, 400)
  assert.equal(get('/next-window?id=' + id + '&limit=99').status, 404)
  const paper = (await api('/next-list?query=Retrieval')).items[0]
  assert.equal(paper.blockId, 'p1-p1')
  store.item([paper.documentId], { action: 'trash' })
  assert.equal((await api('/next-list?query=Retrieval')).total, 0)
  for (const path of ['window', 'version', 'image']) assert.equal(get('/next-' + path + '?id=' + paper.documentId).status, 404)
})

test('flat windows preserve title correction, page starts, translation and late jumps without building every body', async t => {
  const { store, api } = await view(t)
  const input = longPaper(96)
  input.metadata = { title: 'Trusted title' }
  input.content[0].text = 'Contaminated heading '.repeat(24).trim()
  const { id, version } = store.add(input)
  const url = '/next-window?id=' + id
  const first = await api(url)
  assert.equal(first.blocks[0].sourceText, input.content[0].text)
  assert.equal(first.blocks[0].displayTitle, input.metadata.title)
  assert.deepEqual(first.headings[0], { id: 'p1-h1', title: input.metadata.title })
  const late = await api(url + '&block=p81-h1&version=' + version)
  assert.equal(late.blocks[0].displayTitle, undefined)
  assert.equal(late.blocks[1].zh, input.translation.blocks[80].zh)
  assert.equal(late.offset + late.blocks.length, first.total)
  store.withReader(id, reader => {
    const { starts, lastPage } = reader.pages()
    assert.equal(lastPage, 96)
    assert.equal(starts[81], 'p81-h1')
    assert.equal(reader.slice(-1)[0], reader.blocks.at(-1))
    assert.deepEqual(reader.slice(0, 3), reader.blocks.slice(0, 3))
  })
})

test('long window and image skip unrelated frames; selected notes, headings, version and stale translations agree', async t => {
  const { store, get, api } = await view(t)
  const input = longPaper(1024), bytes = Buffer.from([255, 216, 255, 42])
  input.images = [{ name: 'images/a.jpg', bytes }]
  input.content.push({ type: 'image', img_path: './images/a.jpg', page_idx: 1023 })
  input.threads = [{ id: 'here', blockId: 'p2-p1', question: 'Why?' }, { id: 'far', blockId: 'p700-p1', question: 'private' }]
  input.translation.blocks[2].sourceHash = 'obsolete'
  const { id, pack, version, count } = store.add(input)
  const size = fs.statSync(packPath(store.root, pack)).size
  const original = fs.readSync
  let read = 0
  t.mock.method(fs, 'readSync', (...args) => { const n = original(...args); read += n; return n })
  const url = '/next-window?id=' + id
  assert.equal((await api('/next-version?id=' + id)).version, version)
  await api('/library')
  assert.equal(read, 0)
  // Same document, same snapshot: the old image lookup materialized this whole source.
  assert.equal(readSource(store.root, { pack, count }).assets[0].name, 'images/a.jpg')
  const fullSourceBytes = read
  assert(fullSourceBytes >= size)
  read = 0
  const page = await api(url)
  const windowBytes = read
  assert(windowBytes > 0 && windowBytes < size / 4)
  assert.equal(page.blocks.length, 24)
  assert.equal(page.headings[1].id, 'p17-h1')
  assert.equal(page.blocks[2].zh, input.translation.blocks[1].zh)
  assert.equal(page.blocks[3].translationStale, true)
  assert.equal(page.blocks[3].zh, '')
  assert.deepEqual(page.threads.map(x => x.id), ['here'])
  assert.equal(page.marks[0].anchor, 'exact')
  assert(!JSON.stringify(page).includes('private'))
  read = 0
  const image = '/next-image?id=' + id + '&version=' + version + '&name=images%2Fa.jpg'
  const response = get(image)
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  assert(read > 0 && read < size / 4)
  t.diagnostic(JSON.stringify({ size, fullSourceBytes, windowBytes, imageDirectoryBytes: read, payload: Buffer.byteLength(JSON.stringify(page)) }))
  assert.equal(get(image + 'xxx').status, 404)
  assert.equal(get(url + '&limit=49').status, 400)
  assert.equal(get(url + '&offset=-1').status, 400)
  assert.equal((await api(url + '&offset=' + (page.total - 1))).blocks[0].imagePath, 'images/a.jpg')
  const next = await api(url + '&offset=24&version=' + version)
  assert.equal(next.headings, undefined)
  assert.equal(next.marks.length, 0)
  store.edit(id, version, { threads: [] })
  assert.equal(get(image).status, 409)
  assert.equal(get(url + '&offset=24&version=' + version).status, 409)
  assert.equal((await api(url + '&block=p2-p1')).threads.length, 0)
})

test('navigation stays contiguous and bounded in both directions; a second writer requires explicit reload', async t => {
  const { store, api } = await view(t)
  const { id, version } = store.add(longPaper(160))
  const nav = createNextNavigation(api, (await api('/library')).nextPage, () => {})
  const ids = () => nav.current().pages.flatMap(p => p.blocks.map(b => b.id))
  const all = store.withReader(id, r => r.blocks.map(b => b.id))
  await nav.list('记忆')
  assert.equal(nav.current().list.total, 160)
  const hit = nav.current().list.items[7]
  await nav.open(hit.documentId, hit.blockId)
  assert.equal(ids()[0], hit.blockId)
  await nav.open(id, nav.current().headings[1].id)
  assert.equal(ids()[0], 'p17-h1')
  for (const dir of [-1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1]) {
    await nav.extend(dir)
    const pages = nav.current().pages, start = pages[0].offset
    assert.equal(nav.current().error, 0)
    assert(pages.length <= 3 && ids().length <= 72)
    assert.deepEqual(ids(), all.slice(start, start + ids().length))
  }
  assert.equal(ids()[0], all[0])
  const prior = ids()
  const expected = store.edit(id, version, { threads: [{ id: 'n', blockId: all[1], question: 'new' }] })
  await nav.extend(1)
  assert.equal(nav.current().error, 409)
  assert.deepEqual(ids(), prior)
  await nav.open(id, all[1])
  assert.equal(nav.current().pages[0].threads[0].question, 'new')
  store.edit(id, expected, { threads: [] })
  await nav.check()
  assert(nav.current().changed)
  assert.equal(nav.extend(1), undefined)
  nav.back()
  assert.equal(nav.current().list.query, '记忆')
  assert.deepEqual(ids(), [])
})

test('search jumps by persisted ID after insertion; retired anchors do not silently move', async t => {
  const { store, api } = await view(t)
  const parse = texts => () => ({ markdown: texts.join('\n\n'), contentList: texts.map(text => ({ type: 'text', page_idx: 0, text })) })
  const { id, version } = await store.parse({ pdfName: 'One.pdf', pdf: Buffer.from('sample') }, parse(['Alpha retained', 'Beta retired']))
  await store.parse({ id, expected: version }, parse(['Delta inserted', 'Alpha retained']))
  const nav = createNextNavigation(api, null, () => {})
  await nav.list('Delta')
  const [hit] = nav.current().list.items
  assert.equal(hit.blockId, 'p1-p3')
  await nav.open(id, hit.blockId)
  assert.equal(nav.current().pages[0].blocks[0].sourceText, 'Delta inserted')
  await nav.open(id, 'p1-p1')
  assert.equal(nav.current().pages[0].offset, 1)
  await nav.open(id, 'p1-p2')
  assert.equal(nav.current().error, 416)
  assert.equal(nav.current().pages[0].blocks[0].id, 'p1-p1')
})

test('search returns to results with progress only for the current snapshot; late opens are ignored', async t => {
  const { store, api } = await view(t)
  const { id, version } = store.add(longPaper(100))
  const nav = createNextNavigation(api, {}, () => {})
  await nav.list('记忆')
  const hit = nav.current().list.items[3]
  const writes = [], save = (progress, back) => writes.push({ progress, back })
  await nav.select(hit, async (documentId, block) => {
    assert.equal(documentId, id)
    assert.equal(block, hit.blockId)
    return true
  })
  const page = nav.current().pages[0]
  nav.leave(page.blocks[1].id, true, save)
  assert.deepEqual(writes[0], { back: true, progress: { documentId: id, block: page.blocks[1].id, version, ratio: (page.offset + 2) / page.total } })
  assert.equal(nav.current().list.query, '记忆')
  assert.equal(nav.current().pages.length, 0)
  await nav.select(hit)
  store.edit(id, version, { marks: [] })
  await nav.check()
  nav.leave(hit.blockId, true, save)
  assert.equal(writes[1].progress, null)
  let finish
  const late = nav.select(hit, () => new Promise(resolve => { finish = resolve }))
  await nav.list('another')
  finish(true); await late
  assert.equal(nav.current().pages.length, 0)
  assert.equal(nav.current().list.query, 'another')
})

test('background translations pin the probed version, preserve headings and ignore a moved anchor', async () => {
  const headings = [{ id: 'a', title: 'Methods' }]
  let version = 1, anchor = 'a', move = false, conflict = false
  const nav = createNextNavigation(async url => {
    if (url.startsWith('/next-version')) return { version: ++version, translated: true }
    const params = new URL(url, 'http://localhost').searchParams
    if (version > 1) assert.equal(params.get('version'), String(version))
    if (move) anchor = 'b'
    if (conflict) throw Object.assign(new Error(), { body: { status: 409 } })
    const id = params.get('block') || 'a'
    return { documentId: 'doc', version, blocks: [{ id }], total: 2, offset: Number(id === 'b'),
      ...(!params.has('version') && { headings }) }
  }, {}, () => {})
  await nav.open('doc')
  move = true
  await nav.check(() => anchor)
  assert.equal(nav.current().pages[0].version, 1)
  assert.equal(nav.current().busy, false)
  move = false
  await nav.check(() => anchor)
  assert.equal(nav.current().pages[0].version, 3)
  assert.equal(nav.current().pages[0].blocks[0].id, 'b')
  assert.equal(nav.current().background, true)
  assert.deepEqual(nav.current().headings, headings)
  conflict = true
  await nav.check(() => anchor)
  assert.equal(nav.current().pages[0].version, 3)
  assert.equal(nav.current().changed, true)
  assert.equal(nav.current().error, 409)
})

test('late search, version probes and completion after leaving a paper cannot replace newer state', async () => {
  const calls = []
  const nav = createNextNavigation((url, options) => new Promise(resolve => calls.push({ url, options, resolve })), {}, () => {})
  const old = nav.list('old'), recent = nav.list('new')
  assert(calls[0].options.signal.aborted)
  calls[1].resolve({ query: 'new' }); await recent
  calls[0].resolve({ query: 'old' }); await old
  const open = nav.open('a')
  calls[2].resolve({ documentId: 'a', version: 1, blocks: [{ id: 'x' }], total: 2, offset: 0 }); await open
  const check = nav.check()
  assert.equal(calls.length, 4)
  await nav.check()
  assert.equal(calls.length, 4)
  nav.stop()
  assert.equal(calls[3].options.signal.aborted, true)
  calls.pop().resolve({ version: 2, translated: true })
  await check
  const pending = nav.check(), scroll = nav.extend(1)
  assert.equal(calls[3].options.signal.aborted, true)
  nav.back()
  calls[3].resolve({ version: 2 }); await pending
  calls[4].resolve({ version: 2 }); await scroll
  assert.equal(nav.current().changed, false)
  assert.equal(nav.current().pages.length, 0)
  assert.equal(nav.current().list.query, 'new')
})

test('trash in another window can refresh back to a valid last page, including search results', async t => {
  const { store, api } = await view(t)
  const [paper] = store.addMany([longPaper(48), ...Array.from({ length: 32 }, (_, i) =>
    ({ pdfName: i + '.pdf', pdf: Buffer.from('example' + i) }))])
  const nav = createNextNavigation(api, null, () => {})
  await nav.list('', 32)
  assert.equal(nav.current().list.items.length, 1)
  await nav.open(paper.id)
  store.item([paper.id], { action: 'trash' })
  await nav.check()
  assert.equal(nav.current().error, 404)
  await nav.back()
  assert.equal(nav.current().list.total, 32)
  assert.equal(nav.current().list.offset, 0)
  await nav.list('Retrieval', 32)
  assert.equal(nav.current().list.offset, 0)
  assert.equal(nav.current().list.total, 0)
})

test('a transient version probe failure clears on recovery, but not a lost anchor', async t => {
  const { store, api } = await view(t)
  const { id } = store.add(longPaper(64))
  let online = false
  const nav = createNextNavigation(path => {
    if (!online && path.startsWith('/next-version')) throw new Error()
    return api(path)
  }, null, () => {})
  await nav.open(id)
  await nav.check()
  assert.equal(nav.current().error, 500)
  online = true
  await nav.check()
  assert.equal(nav.current().error, 0)
  await nav.open(id, 'retired')
  await nav.check()
  assert.equal(nav.current().error, 416)
})
