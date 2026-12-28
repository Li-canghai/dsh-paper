import assert from 'node:assert/strict'
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createReaderPageRenderer, renderPageImages } from '../lib/page-image.js'
import { readPdfPage } from '../lib/pdf-page.js'

const scratch = fileURLToPath(new URL('../.tmp/pages', import.meta.url))
const webp = Buffer.from('524946461600000057454250565038200a0000000000009d012a07001500', 'hex')
const canvas = { left: 0.1, top: 0.05, right: 0.1, bottom: 0.05 }
const paper = { sheet: 'cotton', appearance: 'light', color: '#eee6d5' }

function fixture() {
  mkdirSync(scratch, { recursive: true })
  assert.equal(realpathSync(scratch), scratch)
  const root = mkdtempSync(join(scratch, 'case-'))
  const cacheDir = join(root, 'cache')
  const pdfPath = join(root, 'paper.pdf')
  writeFileSync(pdfPath, 'synthetic source')
  const calls = []
  async function helper(_launch, payload) {
    calls.push(payload)
    mkdirSync(payload.outputDir, { recursive: true })
    if (payload.cropPages) writeFileSync(join(payload.outputDir, 'canvas.json'), JSON.stringify(canvas))
    const pages = payload.pages ?? [1, 2, 3].filter(page => !payload.skipPages.includes(page))
    const images = pages.map(page => {
      const path = join(payload.outputDir, `${page}@${payload.width}${payload.fileSuffix}.webp`)
      writeFileSync(path, webp)
      return { page, path, width: 7, height: 21, bytes: webp.length }
    })
    return { images, pageCount: 80, canvas: payload.cropPages ? canvas : null }
  }
  const options = { cacheDir, runHelper: helper, parentEnv: {}, pageCacheMaxBytes: webp.length, pageCacheMinAgeMs: 0 }
  const render = (page, input = {}, config = {}) => renderPageImages({ documentId: 'doc', pdfPath,
    pages: [page], ...input }, { ...options, ...config })
  return { root, options, helper, calls, render, pdfPath, doc: join(cacheDir, 'pages', 'doc'),
    ledger: join(cacheDir, 'page-budget-v1.sqlite') }
}

function accounting(ledger) {
  const db = new DatabaseSync(ledger, { readOnly: true })
  try {
    const { bytes } = db.prepare('SELECT bytes FROM usage').get()
    assert.equal(bytes, db.prepare('SELECT coalesce(sum(bytes),0) AS n FROM pages').get().n)
    assert.equal(db.prepare('SELECT count(*) AS n FROM pins').get().n, 0)
    return bytes
  } finally { db.close() }
}

test('managed text and bitmaps evict each other without adopting earlier text', async () => {
  const { options, doc, render, ledger, pdfPath } = fixture()
  const words = join(doc, 'text', '1.text.json')
  const first = await render(1)
  await readPdfPage({ documentId: 'doc', pdfPath, page: 1 }, { ...options, async runHelper(_, input) {
    mkdirSync(input.outputDir, { recursive: true })
    writeFileSync(words, JSON.stringify({ schemaVersion: 3, page: 1, pageCount: 2, width: 10, height: 10, words: [] }))
    return { pageCount: 2 }
  } })
  assert.equal(existsSync(first.images[0].path), false)
  assert.equal(accounting(ledger), readFileSync(words).length)
  await render(2)
  assert.equal(existsSync(words), false)
  assert.equal(accounting(ledger), webp.length)
})

test('默认不启用；非法值或显式 0 不清缓存，环境变量能启用且不认领旧图', async () => {
  const { render, ledger, calls, doc } = fixture()
  const first = await render(1, {}, { pageCacheMaxBytes: undefined })
  assert.equal(calls[0].outputDir, doc)
  const parentEnv = { DSH_PAPER_PAGE_CACHE_MAX_BYTES: '30' }
  for (const pageCacheMaxBytes of [0, -1, '2.5', true]) {
    assert.equal((await render(1, {}, { pageCacheMaxBytes, parentEnv })).cached, 1)
    assert.equal(existsSync(ledger), false)
  }
  const config = { pageCacheMaxBytes: undefined, parentEnv }
  await render(1, {}, config)
  const second = await render(2, {}, config)
  await render(3, {}, config)
  assert.ok(existsSync(first.images[0].path))
  assert.equal(existsSync(second.images[0].path), false)
  assert.equal(accounting(ledger), webp.length)
})

test('跨文档 LRU 命中刷新；纸色、宽度和裁边档独立，画布与文字层不驱逐', async () => {
  const { render, options, ledger, doc, pdfPath } = fixture()
  options.pageCacheMaxBytes = 2 * webp.length
  const cropped = await render(1, { crop: true, paper })
  const plain = await render(1, { width: 900 })
  assert.equal(cropped.images[0].path, join(doc, '1@1200-p-cotton-light-crop.webp'))
  const hit = await render(1, { crop: true, paper })
  assert.equal(hit.cached, 1)
  assert.deepEqual(hit.canvas, canvas)
  mkdirSync(join(doc, 'text'))
  const words = join(doc, 'text', '1.text.json')
  writeFileSync(words, 'words')
  await render(1, { documentId: 'other' })
  assert.ok(existsSync(cropped.images[0].path))
  assert.equal(existsSync(plain.images[0].path), false)
  await render(1, { crop: true })
  assert.equal(existsSync(cropped.images[0].path), false)
  assert.equal(readFileSync(words, 'utf8'), 'words')
  assert.deepEqual(await createReaderPageRenderer(options).canvas({ documentId: 'doc', pdfPath }, 5), canvas)
  assert.equal(accounting(ledger), 2 * webp.length)
})

test('本批与最近返回的路径受保护；超额在后续请求收敛，禁用不再淘汰', async () => {
  const { render, ledger } = fixture()
  const batch = await render(1, { pages: [1, 2, 3] })
  assert.ok(batch.images.every(image => existsSync(image.path)))
  await render(4, {}, { pageCacheMinAgeMs: undefined })
  assert.equal(accounting(ledger), 4 * webp.length)
  await render(4, {}, { pageCacheMaxBytes: 0 })
  assert.equal(accounting(ledger), 4 * webp.length)
  assert.equal((await render(4)).cached, 1)
  assert.equal(accounting(ledger), webp.length)
})

test('在途读写不清；独立渲染器并行，失败释放 pin，后续可以回收', async () => {
  const { render, ledger, helper } = fixture()
  const first = await render(1)
  let notify, release
  const started = new Promise(resolve => { notify = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const pending = render(2, { pages: [1, 2] }, { runHelper: async (...args) => {
    const result = await helper(...args)
    notify()
    await gate
    return result
  } })
  await started
  try {
    await render(1, { documentId: 'other' })
    assert.ok(existsSync(first.images[0].path))
  } finally { release() }
  const result = await pending
  assert.equal(result.cached, 1)
  assert.ok(result.images.every(image => existsSync(image.path)))
  await assert.rejects(render(3, {}, { runHelper: () => { throw new Error('offline') } }), /offline/)
  await render(4, { documentId: 'other' })
  assert.equal(existsSync(first.images[0].path), false)
  assert.equal(accounting(ledger), webp.length)
})

test('同页并发未命中不误拒，独立渲染器只登记一份；省略 pages 不取第 51 页', async () => {
  const { render, ledger, calls } = fixture()
  const results = await Promise.all(Array.from({ length: 6 }, () => render(1)))
  for (const result of results) {
    assert.equal(result.cached + result.rendered, 1)
    assert.deepEqual(Buffer.from(result.images[0].data), webp)
  }
  assert.equal(accounting(ledger), webp.length)
  await render(51, {}, { pageCacheMaxBytes: 1024 })
  const all = await render(1, { pages: undefined }, { pageCacheMaxBytes: 1024 })
  assert.deepEqual(calls.at(-1).skipPages, [1])
  assert.deepEqual(all.images.map(image => image.page), [1, 2, 3])
  assert.equal(accounting(ledger), 4 * webp.length)
})

test('不按扩展名或文件名猜归属：同名替换、未登记图、原件、旁文件不删', async () => {
  const { render, doc, pdfPath, ledger } = fixture()
  const path = (await render(1)).images[0].path
  assert.ok(lstatSync(path).isFile() && realpathSync(path) === path)
  writeFileSync(path, 'my replacement')
  writeFileSync(join(doc, '8@1200.webp'), webp)
  writeFileSync(join(doc, 'extra.txt'), 'do not touch')
  await render(2)
  await render(3)
  assert.equal(readFileSync(path, 'utf8'), 'my replacement')
  assert.deepEqual(readFileSync(join(doc, '8@1200.webp')), webp)
  assert.equal(readFileSync(join(doc, 'extra.txt'), 'utf8'), 'do not touch')
  assert.equal(readFileSync(pdfPath, 'utf8'), 'synthetic source')
  await assert.rejects(render(1), /不覆盖/)
  await assert.rejects(render(1, {}, { pageCacheMaxBytes: 0 }), /不覆盖/)
  assert.equal(readFileSync(path, 'utf8'), 'my replacement')
  assert.equal(accounting(ledger), webp.length)
})

test('拒绝越界键、helper 回传越界、硬链接与目录链接，保护未知账本', async () => {
  const { render, root, options, doc, calls, pdfPath, ledger } = fixture()
  for (const documentId of ['.', '..', '../parent', 'NUL', 'doc.']) {
    await assert.rejects(render(1, { documentId }), /documentId/)
    await assert.rejects(createReaderPageRenderer(options).canvas({ documentId, pdfPath }, 1), /documentId/)
  }
  const external = join(root, 'outside.webp')
  writeFileSync(external, webp)
  mkdirSync(doc, { recursive: true })
  linkSync(external, join(doc, '1@1200.webp'))
  await assert.rejects(render(1), /缓存路径/)
  const outside = join(root, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(doc, '..', 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(render(2, { documentId: 'linked' }), /缓存路径/)
  assert.equal(existsSync(join(outside, '2@1200.webp')), false)
  const bad = await render(3, {}, { runHelper: () => ({ images: [{ page: 3, path: external }] }) })
  assert.equal(bad.images.length, 0)
  assert.match(bad.skipped[0].reason, /路径无效/)
  assert.deepEqual(readFileSync(external), webp)
  assert.equal(accounting(ledger), 0)
  assert.equal(calls.length, 0)
  const other = fixture()
  mkdirSync(other.options.cacheDir)
  writeFileSync(other.ledger, 'not a database')
  await assert.rejects(other.render(1))
  assert.equal(readFileSync(other.ledger, 'utf8'), 'not a database')
  assert.equal((await other.render(1, {}, { pageCacheMaxBytes: 0 })).rendered, 1)
  assert.equal(readFileSync(other.ledger, 'utf8'), 'not a database')
  const unknown = fixture()
  mkdirSync(unknown.options.cacheDir)
  const db = new DatabaseSync(unknown.ledger)
  try { db.exec('CREATE TABLE external_table(id INTEGER)') } finally { db.close() }
  const original = readFileSync(unknown.ledger)
  await assert.rejects(unknown.render(1), /缓存路径/)
  assert.deepEqual(readFileSync(unknown.ledger), original)
})
