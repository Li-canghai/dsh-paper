import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import fs from 'node:fs'
import { publishBlob } from '../lib/next-pack.js'
import { createNextPage, verifyOriginal } from '../lib/next-page.js'
import { openStore } from '../lib/next-store.js'
import { renderPageImages } from '../lib/page-image.js'

// 独立一次性目录留在工作区 .tmp 下；按约定不递归删除，也不与其他测试共享。
function temp() {
  const batch = fileURLToPath(new URL('../.tmp/next-page', import.meta.url))
  for (const dir of [fileURLToPath(new URL('../.tmp', import.meta.url)), batch]) {
    const info = lstatSync(dir, { throwIfNoEntry: false })
    if (info) assert.ok(info.isDirectory() && !info.isSymbolicLink())
    else mkdirSync(dir, { recursive: true })
    assert.equal(realpathSync(dir), dir)
  }
  return mkdtempSync(join(batch, 'run-'))
}

function fixture(name = 'page') {
  return {
    pdf: Buffer.from('%PDF-1.6\nnext-page fixture ' + name),
    pdfName: name + '.pdf',
    metadata: { title: 'Page ' + name },
    content: [{ type: 'text', page_idx: 0, text: 'Original page text.' }],
    markdown: '<!-- b:p1-p1 -->\nOriginal page text.',
    translation: { blocks: [] },
  }
}

function setup() {
  const root = join(temp(), 'store')
  const store = openStore(root)
  try {
    const { id } = store.add(fixture())
    return { root, store, id, cache: join(root, 'page-images') }
  } catch (error) { store.close(); throw error }
}

/** 合法的最小 VP8 WEBP；真 renderPageImages 会解析它的头并核对字节数。 */
function fakeWebp(width = 900, height = 1200) {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(22, 4)
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8 ', 12, 'ascii')
  buffer.writeUInt32LE(10, 16)
  buffer[23] = 0x9d
  buffer[24] = 0x01
  buffer[25] = 0x2a
  buffer.writeUInt16LE(width, 26)
  buffer.writeUInt16LE(height, 28)
  return buffer
}

/** 真 renderPageImages，只把起 Python 子进程那一步换成写同形状的假 WebP。 */
function renderer(calls) {
  return async (input, options) => renderPageImages(input, {
    ...options,
    runHelper: async (launch, payload) => {
      calls.push({ launch, payload })
      await mkdir(payload.outputDir, { recursive: true })
      const images = []
      for (const page of payload.pages) {
        const path = join(payload.outputDir, `${page}@${payload.width}.${payload.format}`)
        const data = fakeWebp()
        await writeFile(path, data)
        images.push({ page, path, width: 900, height: 1200, bytes: data.length })
      }
      return { pageCount: 20, images, skipped: [] }
    },
  })
}

test('viewer checks once per stable PDF and rejects a changed file or stale URL', async t => {
  const f = setup(), calls = []
  t.after(() => f.store.close())
  const row = f.store.get(f.id)
  const stream = t.mock.method(fs.ReadStream.prototype, '_read')
  const pair = await Promise.all([verifyOriginal(row), verifyOriginal(row)])
  assert(pair.every(result => result.ok))
  assert.equal((await verifyOriginal(row)).ok, true)
  const streams = new Set(stream.mock.calls.map(call => call.this))
  assert.equal(streams.size, 1)
  assert.equal([...streams][0].bytesRead, readFileSync(row.pdfPath).length)
  stream.mock.restore()
  const digest = publishBlob(f.root, Buffer.from('%PDF-new'), 'pdf')
  f.store.revisePdf(f.id, row.version, digest)
  const page = createNextPage(f.store, { pageImageCacheDir: f.cache, renderPageImages: renderer(calls) })
  const get = suffix => page.respond(new Request('http://localhost/page-image?page=1&documentId=' + f.id + suffix))
  assert.equal((await get('&pdfVersion=' + f.id)).status, 409)
  assert.equal((await get('&pdfVersion=' + digest)).status, 200)
  assert.equal((await get('')).headers.get('cache-control'), 'no-store')
  assert.equal(basename(calls[0].payload.outputDir), digest)
  writeFileSync(row.pdfPath, 'corrupt')
  assert.equal((await verifyOriginal(row)).ok, false)
})

test('next page: real store blob reaches the shared renderer with original defaults, clamps and cache hits', async () => {
  const f = setup()
  try {
    const calls = []
    const command = process.platform === 'win32' ? 'C:\\tools\\uvx.exe' : '/tools/uvx'
    const readPage = createNextPage(f.store, { pageImageCacheDir: f.cache, mineruCommand: command, renderPageImages: renderer(calls) })
    const value = await readPage({ action: 'page', documentId: f.id, page: 3 })
    assert.deepEqual(value, { ok: true, path: join(f.cache, 'pages', f.id, '3@1200.webp'), notice: '' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].launch.command, command)
    assert.equal(calls[0].payload.width, 1200)
    assert.deepEqual(calls[0].payload.pages, [3])
    assert.equal(calls[0].payload.pdfPath, f.store.get(f.id).pdfPath)
    assert.deepEqual(readFileSync(value.path), fakeWebp(), '落盘与返回的是渲染出的原页字节')

    const cached = await readPage({ action: 'page', documentId: f.id, page: 3 })
    assert.deepEqual(cached, value)
    assert.equal(calls.length, 1, '第二页命中同一缓存，不重复起渲染器')

    const narrow = await readPage({ action: 'page', documentId: f.id, page: 2, width: 10 })
    assert.equal(narrow.ok, true)
    assert.equal(calls.at(-1).payload.width, 200)
    assert.equal(narrow.path, join(f.cache, 'pages', f.id, '2@200.webp'))
    const wide = await readPage({ action: 'page', documentId: f.id, page: 4, width: 9999 })
    assert.equal(wide.ok, true)
    assert.equal(calls.at(-1).payload.width, 4096)

    const before = calls.length
    assert.deepEqual(await readPage({ action: 'page', documentId: f.id, page: 0 }), { ok: false, notice: '页码从 1 开始。' })
    assert.deepEqual(await readPage({ action: 'page', documentId: '0'.repeat(64), page: 1 }), { ok: false, notice: '找不到这篇论文。' })
    assert.equal(calls.length, before, '非法页码与找不到的论文都不起渲染器')
  } finally { f.store.close() }
})

test('next page: original attachment capability turns the rendered WebP into an image only when route accepts it', async () => {
  const f = setup()
  try {
    const calls = [], saved = [], routed = [], warnings = []
    let modalities = ['text', 'image']
    let saveFailure = false
    const attachments = {
      imageLimits: { mediaTypes: ['image/webp'] },
      async saveImage(input) {
        saved.push(input)
        if (saveFailure) throw new Error('attachment storage offline')
        return { attachmentId: 'att-page', mediaType: 'image/webp', bytes: input.data.byteLength, width: 900, height: 1200 }
      },
    }
    const llm = { async resolveModelInfo(provider, model) { routed.push([provider, model]); return { inputModalities: modalities } } }
    const ctx = {
      get(name) { return name === 'attachments' ? attachments : name === 'llm' ? llm : undefined },
      logger: { warn(message) { warnings.push(message) } },
    }
    const readPage = createNextPage(f.store, { ctx, pageImageCacheDir: f.cache, renderPageImages: renderer(calls) })
    const agent = { session: { requestHeader: () => ({ config: { provider: 'session-provider', model: 'session-model' } }) } }

    const attached = await readPage({ action: 'page', documentId: f.id, page: 2, width: 640, agent })
    assert.equal(attached.ok, true)
    assert.equal(attached.notice, '')
    assert.equal(attached.path, join(f.cache, 'pages', f.id, '2@640.webp'))
    assert.deepEqual(attached.image, { attachmentId: 'att-page', mediaType: 'image/webp', bytes: 30, width: 900, height: 1200 })
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0].data, fakeWebp())
    assert.equal(saved[0].mediaType, 'image/webp')
    assert.equal(saved[0].name, basename(attached.path))
    assert.deepEqual(routed, [['session-provider', 'session-model']])

    modalities = ['text']
    const plain = await readPage({ action: 'page', documentId: f.id, page: 3, agent })
    assert.equal(plain.ok, true)
    assert.equal('image' in plain, false, '模型不声明收图时只回路径')
    assert.equal(saved.length, 1)
    assert.deepEqual(routed.at(-1), ['session-provider', 'session-model'])

    modalities = ['image']
    saveFailure = true
    const degraded = await readPage({ action: 'page', documentId: f.id, page: 4, agent })
    assert.equal(degraded.ok, true, '附件保存失败不把已渲染的原页判成读取失败')
    assert.equal('image' in degraded, false)
    assert.match(degraded.path, /4@1200\.webp$/)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /原页图未能转成附件，按路径返回.*attachment storage offline/)

    attachments.imageLimits.mediaTypes = ['image/png']
    saveFailure = false
    const disallowed = await readPage({ action: 'page', documentId: f.id, page: 5, agent })
    assert.equal(disallowed.ok, true)
    assert.equal('image' in disallowed, false)
    assert.equal(saved.length, 2, '只接受 image/png 的宿主不会拿到 WebP 附件')
  } finally { f.store.close() }
})

test('next page: corrupt or missing original fails before rendering even when page cache exists', async () => {
  const f = setup()
  try {
    const calls = []
    const readPage = createNextPage(f.store, { pageImageCacheDir: f.cache, renderPageImages: renderer(calls) })
    const first = await readPage({ action: 'page', documentId: f.id, page: 1 })
    assert.equal(first.ok, true)
    assert.equal(calls.length, 1)
    const originalPath = f.store.get(f.id).pdfPath
    writeFileSync(originalPath, '%PDF-1.7 tampered original')

    const corrupt = await readPage({ action: 'page', documentId: f.id, page: 1 })
    assert.equal(corrupt.ok, false)
    assert.equal('path' in corrupt, false)
    assert.equal(corrupt.notice, '原页渲染失败：原件校验失败（原件内容与文档身份不符）。')
    assert.equal(calls.length, 1, '缓存命中前先校验原件，不调用渲染器')
    const corruptResponse = await readPage.respond(new Request('http://localhost/api/dsh-paper/page-image?documentId=' + f.id + '&page=1'))
    assert.equal(corruptResponse.status, 503)
    assert.match(await corruptResponse.text(), /原件内容与文档身份不符/)
    assert.equal(calls.length, 1)

    renameSync(originalPath, originalPath + '.missing')
    const missing = await readPage({ action: 'page', documentId: f.id, page: 1 })
    assert.equal(missing.ok, false)
    assert.equal(missing.notice, '原页渲染失败：原件校验失败（原件缺失或无法读取）。')
    assert.equal(calls.length, 1)
    const missingResponse = await readPage.respond(new Request('http://localhost/api/dsh-paper/page-image?documentId=' + f.id + '&page=1'))
    assert.equal(missingResponse.status, 503)
    assert.match(await missingResponse.text(), /原件缺失或无法读取/)
  } finally { f.store.close() }
})

test('next page: respond serves the original WebP bytes without attachments and enforces request and renderer errors', async () => {
  const f = setup()
  try {
    const calls = [], lookups = []
    const ctx = { get(name) { lookups.push(name); return undefined } }
    const readPage = createNextPage(f.store, { ctx, pageImageCacheDir: f.cache, renderPageImages: renderer(calls) })
    const route = query => new Request('http://127.0.0.1/api/dsh-paper/page-image?' + query)

    const response = await readPage.respond(route('documentId=' + f.id + '&page=2'))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/webp')
    assert.equal(response.headers.get('content-length'), '30')
    assert.equal(response.headers.get('cache-control'), 'private, max-age=3600')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), fakeWebp())
    assert.equal(calls.length, 1)
    assert.equal(calls[0].payload.width, 1200)
    assert.equal(calls[0].payload.pdfPath, f.store.get(f.id).pdfPath)
    assert.deepEqual(lookups, [], '浏览器取图不触发 llm/attachments 或保存附件')

    const resized = await readPage.respond(route('documentId=' + f.id + '&page=3&width=640'))
    assert.equal(resized.status, 200)
    assert.deepEqual(Buffer.from(await resized.arrayBuffer()), fakeWebp())
    assert.equal(calls.length, 2)
    assert.equal(calls[1].payload.width, 640)

    for (const [query, status] of [
      ['', 400],
      ['documentId=..%2Fbad&page=1', 400],
      ['documentId=' + f.id + '&page=0', 400],
      ['documentId=' + f.id + '&page=1.5', 400],
      ['documentId=' + f.id + '&page=abc', 400],
      ['documentId=' + f.id + '&width=640', 400],
      ['documentId=' + f.id + '&page=1&width=0', 400],
      ['documentId=' + f.id + '&page=1&width=4097', 400],
      ['documentId=' + f.id + '&page=1&width=abc', 400],
      ['documentId=' + 'f'.repeat(64) + '&page=1', 404],
    ]) {
      const invalid = await readPage.respond(route(query))
      assert.equal(invalid.status, status, query)
      assert.match(invalid.headers.get('content-type'), /^text\/plain/)
      assert.equal(invalid.headers.get('cache-control'), 'no-store')
    }
    const post = await readPage.respond(new Request('http://127.0.0.1/api/dsh-paper/page-image?documentId=' + f.id + '&page=1', { method: 'POST' }))
    assert.equal(post.status, 405)
    assert.equal(calls.length, 2, '非法查询或不存在的论文不进入渲染')

    const unavailable = createNextPage(f.store, {
      pageImageCacheDir: f.cache,
      renderPageImages: async () => { throw new Error('uvx renderer unavailable') },
    })
    assert.deepEqual(await unavailable({ action: 'page', documentId: f.id, page: 1 }), { ok: false, notice: '原页渲染失败：uvx renderer unavailable' })
    const unavailableResponse = await unavailable.respond(route('documentId=' + f.id + '&page=1'))
    assert.equal(unavailableResponse.status, 503)
    assert.match(await unavailableResponse.text(), /页面图暂不可用：uvx renderer unavailable/)

    const outOfRange = createNextPage(f.store, {
      pageImageCacheDir: f.cache,
      renderPageImages: async () => ({ images: [], rendered: 0, cached: 0, skipped: [] }),
    })
    assert.deepEqual(await outOfRange({ action: 'page', documentId: f.id, page: 99 }), { ok: false, notice: '第 99 页渲染不出来（可能超出页数）。' })
    const emptyResponse = await outOfRange.respond(route('documentId=' + f.id + '&page=99'))
    assert.equal(emptyResponse.status, 404)
    assert.match(await emptyResponse.text(), /第 99 页没有页面图/)
  } finally { f.store.close() }
})
