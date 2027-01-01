import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { createAssetRoutes } from '../lib/asset-routes.js'
import { renderPageImages } from '../lib/page-image.js'

// 全部用例都不起真 uvx、不碰网络、不碰 `~/.dsh/runtime/dsh-paper/`：`deps` 四项
// （documentFor / renderPageImages / cacheDir / command）在这里被逐个替身，需要真渲染器的
// 两条用例也只注入 `runHelper`，由它把假 WEBP 写到 helper 本该写的位置。
//
// 每棵树都是自己 mkdtemp 出来的临时目录，没有一条用例读或写仓库外的状态。

const HOST = 'http://127.0.0.1'
const API = '/api/dsh-paper'
const DOCUMENT_ID = 'doc-0de223e0'

const roots = []

async function makeRoot(prefix) {
  // 页面图缓存归属校验要求规范化路径，TEMP 为 8.3 短名时也不能误拒。
  const root = await mkdtemp(join(realpathSync.native(tmpdir()), prefix))
  roots.push(root)
  return root
}

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 一篇"已就绪"论文的结果目录：Markdown 在 analysis/ 下，图片在它的 images/ 子目录里。 */
async function makeResultTree({ pdfBytes = 'fake-pdf-bytes' } = {}) {
  const root = await makeRoot('dsh-paper-asset-routes-')
  const resultDir = join(root, 'analysis')
  const imagesDir = join(resultDir, 'images')
  await mkdir(imagesDir, { recursive: true })
  const markdownPath = join(resultDir, 'paper.md')
  await writeFile(markdownPath, '# 论文\n')
  const pdfPath = join(root, 'paper.pdf')
  await writeFile(pdfPath, pdfBytes)
  // 结果目录**外面**也放一张同名图片：越界用例因此是"挡掉了真的能读到的东西"，而不是
  // "反正没这个文件"——没有守卫时它们会返回 200。
  await writeFile(join(root, 'outside.jpg'), Buffer.from('OUTSIDE-RESULT-DIR'))
  const files = {
    'images/figure.jpg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
    'images/figure.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]),
    'images/figure.webp': Buffer.from('RIFF....WEBPVP8 '),
    'images/figure.bin': Buffer.from('NOT-AN-IMAGE-EXTENSION'),
  }
  for (const [relative, bytes] of Object.entries(files)) await writeFile(join(resultDir, relative), bytes)
  return { root, resultDir, markdownPath, pdfPath, files }
}

/** 组装一次真实调用：宿主把 request 与 url 两样都交给 handler。 */
function callTo(routes, name, query = {}) {
  const url = new URL(API + '/' + name, HOST)
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
  return { request: new Request(url, { method: 'GET' }), url }
}

/** 按宿主的方式发起一次请求（request + url 两样都给）。 */
function invoke(routes, name, query = {}) {
  const { request, url } = callTo(routes, name, query)
  return routes[name](request, url)
}

/** 把所有依赖换成替身；用例只覆盖它关心的那一两项。 */
function routesFor(documents, overrides = {}) {
  return createAssetRoutes({
    documentFor: documentId => documents[documentId] ?? null,
    renderPageImages: async () => ({ images: [], rendered: 0, cached: 0, skipped: [] }),
    cacheDir: join(tmpdir(), 'dsh-paper-asset-routes-cache-that-is-never-used'),
    ...overrides,
  })
}

function bytesOf(response) {
  return response.arrayBuffer().then(buffer => new Uint8Array(buffer))
}

function assertSameBytes(actual, expected) {
  assert.deepEqual(actual, new Uint8Array(expected))
}

// ---------------------------------------------------------------- analysis-asset

test('analysis-asset：成功路径回的是磁盘上那份字节，带 Content-Type / Content-Length / Cache-Control', async () => {
  const tree = await makeResultTree()
  const routes = routesFor({ [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } })
  const { request, url } = callTo(routes, 'analysis-asset', { documentId: DOCUMENT_ID, path: 'images/figure.jpg' })
  const response = await routes['analysis-asset'](request, url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg')
  assert.equal(response.headers.get('Content-Length'), String(tree.files['images/figure.jpg'].length))
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=3600')
  const body = await bytesOf(response)
  assertSameBytes(body, tree.files['images/figure.jpg'])
  // 与磁盘上那份逐字节一致（不是"长度对了就算过"）。
  assertSameBytes(body, await readFile(join(tree.resultDir, 'images/figure.jpg')))
})

test('analysis-asset：Content-Type 由扩展名决定，未知后缀不猜（application/octet-stream）', async () => {
  const tree = await makeResultTree()
  const routes = routesFor({ [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } })
  const expected = [
    ['images/figure.jpg', 'image/jpeg'],
    ['images/figure.png', 'image/png'],
    ['images/figure.webp', 'image/webp'],
    ['images/figure.bin', 'application/octet-stream'],
  ]
  for (const [path, contentType] of expected) {
    const { request, url } = callTo(routes, 'analysis-asset', { documentId: DOCUMENT_ID, path })
    const response = await routes['analysis-asset'](request, url)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('Content-Type'), contentType, path)
    assertSameBytes(await bytesOf(response), tree.files[path])
  }
  // 大小写不同的扩展名按同一条口径（.JPG 不是"未知"）。
  const upper = join(tree.resultDir, 'images', 'SHOUT.JPG')
  await writeFile(upper, tree.files['images/figure.jpg'])
  const { request, url } = callTo(routes, 'analysis-asset', { documentId: DOCUMENT_ID, path: 'images/SHOUT.JPG' })
  assert.equal((await routes['analysis-asset'](request, url)).headers.get('Content-Type'), 'image/jpeg')
})

test('analysis-asset：越界三条（../ 、绝对路径、URL 编码的 ..）一律 400，且都没读到目录外那张图', async () => {
  const tree = await makeResultTree()
  const routes = routesFor({ [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } })
  const escapes = [
    '../outside.jpg',                 // 相对越界
    join(tree.root, 'outside.jpg'),   // 绝对路径（Windows 上是 C:\\…）
    '%2e%2e%2foutside.jpg',           // URL 编码的 ../
    '%2e%2e/outside.jpg',             // 只编码点、不编码斜杠
    'images/../../outside.jpg',       // 先深入再越出
  ]
  for (const path of escapes) {
    const { request, url } = callTo(routes, 'analysis-asset', { documentId: DOCUMENT_ID, path })
    const response = await routes['analysis-asset'](request, url)
    assert.equal(response.status, 400, path)
    assert.match(await response.text(), /越出结果目录|不接受绝对路径/)
  }
  // 反证：那张图在目录外真的存在，所以 400 只能来自守卫。
  assert.equal((await readFile(join(tree.root, 'outside.jpg'), 'utf8')), 'OUTSIDE-RESULT-DIR')
})

test('analysis-asset：缺参 / 空白参一律 400（不落到查表，也不落到读盘）', async () => {
  let lookups = 0
  const tree = await makeResultTree()
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
    { documentFor: documentId => { lookups += 1; return { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath, documentId } } },
  )
  const cases = [
    { path: 'images/figure.jpg' },                        // 缺 documentId
    { documentId: DOCUMENT_ID },                          // 缺 path
    { documentId: '', path: 'images/figure.jpg' },        // 空 documentId
    { documentId: DOCUMENT_ID, path: '   ' },             // 全空白 path
  ]
  for (const query of cases) {
    const { request, url } = callTo(routes, 'analysis-asset', query)
    const response = await routes['analysis-asset'](request, url)
    assert.equal(response.status, 400, JSON.stringify(query))
  }
  assert.equal(lookups, 0)
})

test('analysis-asset：论文查不到 / 还没有 Markdown 一律 404，文件不存在也是 404', async () => {
  const tree = await makeResultTree()
  const routes = routesFor({
    [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath },
    'doc-not-ready': { pdfPath: tree.pdfPath },
  })
  const missing = [
    { documentId: 'doc-unknown', path: 'images/figure.jpg' },
    { documentId: 'doc-not-ready', path: 'images/figure.jpg' },
    { documentId: DOCUMENT_ID, path: 'images/never-written.jpg' },
  ]
  for (const query of missing) {
    const { request, url } = callTo(routes, 'analysis-asset', query)
    const response = await routes['analysis-asset'](request, url)
    assert.equal(response.status, 404, JSON.stringify(query))
  }
  // 目录本身不是文件：同样是 404，不是 200 的空体。
  const { request, url } = callTo(routes, 'analysis-asset', { documentId: DOCUMENT_ID, path: 'images' })
  assert.equal((await routes['analysis-asset'](request, url)).status, 404)
})

test('analysis-asset：url 第二参省略时按 request.url 解析（宿主将来只传一个也能用）', async () => {
  const tree = await makeResultTree()
  const routes = routesFor({ [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } })
  const { request } = callTo(routes, 'analysis-asset', { documentId: DOCUMENT_ID, path: 'images/figure.png' })
  const response = await routes['analysis-asset'](request)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/png')
})

// ---------------------------------------------------------------- page-image

/** 造一个合法的最小 VP8 (有损) WEBP —— page-image.js 从文件头读尺寸，头不合法会被当成未命中。 */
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

/** 与真 helper 同形的注入实现：不 spawn，直接把图片写进 payload.outputDir。 */
function fakeHelper({ pageCount = 3 } = {}) {
  const state = { calls: 0, launches: [] }
  const run = async (_launch, payload) => {
    state.calls += 1
    state.launches.push(payload)
    await mkdir(payload.outputDir, { recursive: true })
    const images = []
    const skipped = []
    for (const page of payload.pages) {
      if (page > pageCount) {
        skipped.push({ page, reason: `页码超出文档范围 1-${pageCount}` })
        continue
      }
      const data = fakeWebp()
      const path = join(payload.outputDir, `${page}@${payload.width}.${payload.format}`)
      await writeFile(path, data)
      images.push({ page, path, width: 900, height: 1200, bytes: data.length })
    }
    return { pageCount, images, skipped }
  }
  return { run, state }
}

/** 注入真 renderPageImages（只换掉 runHelper），并把它的返回值留档供断言。 */
function realRenderer(cacheDir, helper, results) {
  return async (input, options) => {
    const result = await renderPageImages(input, { ...options, cacheDir, runHelper: helper.run })
    results.push(result)
    return result
  }
}

test('page-image：200 回 webp 字节，width 缺省 1200，documentId 原样交给渲染器', async () => {
  const tree = await makeResultTree()
  const helper = fakeHelper()
  const results = []
  const cacheDir = join(await makeRoot('dsh-paper-asset-cache-'), 'page-images')
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
    { renderPageImages: realRenderer(cacheDir, helper, results) },
  )
  const { request, url } = callTo(routes, 'page-image', { documentId: DOCUMENT_ID, page: 1 })
  const response = await routes['page-image'](request, url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Content-Type'), 'image/webp')
  assert.equal(response.headers.get('Cache-Control'), 'private, max-age=3600')
  const bytes = await bytesOf(response)
  assert.equal(response.headers.get('Content-Length'), String(bytes.byteLength))
  assert.equal(bytes.byteLength, fakeWebp().length)
  // 缓存键用调用方给的 documentId：否则 renderPageImages 会退回去读整个 PDF 算 sha256。
  assert.equal(helper.state.launches[0].outputDir, join(cacheDir, 'pages', DOCUMENT_ID))
  assert.equal(helper.state.launches[0].width, 1200)
  assert.equal(results[0].rendered, 1)
})

test('page-image：第二次命中缓存不重渲（rendered === 0），896 与 1200 两档互不干扰', async () => {
  const tree = await makeResultTree()
  const helper = fakeHelper()
  const results = []
  const cacheDir = join(await makeRoot('dsh-paper-asset-cache-'), 'page-images')
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
    { renderPageImages: realRenderer(cacheDir, helper, results) },
  )
  const first = await invoke(routes, 'page-image', { documentId: DOCUMENT_ID, page: 2 })
  assert.equal(first.status, 200)
  assert.equal(helper.state.calls, 1)

  const cached = await invoke(routes, 'page-image', { documentId: DOCUMENT_ID, page: 2 })
  assert.equal(cached.status, 200)
  assert.equal(helper.state.calls, 1, '第二次不该再起子进程')
  assert.equal(results[1].rendered, 0)
  assert.equal(results[1].cached, 1)
  assertSameBytes(await bytesOf(cached), await readFile(join(cacheDir, 'pages', DOCUMENT_ID, '2@1200.webp')))

  // 翻译侧的窄变体是另一条缓存键（D49）：它要真渲一次，而 1200 那档仍然命中缓存。
  const narrow = await invoke(routes, 'page-image', { documentId: DOCUMENT_ID, page: 2, width: 896 })
  assert.equal(narrow.status, 200)
  assert.equal(helper.state.calls, 2)
  assert.deepEqual(helper.state.launches[1].pages, [2])
  assert.equal(helper.state.launches[1].width, 896)
  assert.equal(results[2].rendered, 1)
  assert.equal(results[2].cached, 0)
  const again = await invoke(routes, 'page-image', { documentId: DOCUMENT_ID, page: 2 })
  assert.equal(again.status, 200)
  assert.equal(results[3].rendered, 0)
  assert.equal(results[3].cached, 1)
})

test('page-image：缺 page / page 非正整数 / width 非正整数一律 400', async () => {
  const tree = await makeResultTree()
  let lookups = 0
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
    {
      documentFor: documentId => { lookups += 1; return { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath, documentId } },
      renderPageImages: async () => { throw new Error('不该渲染') },
    },
  )
  const bad = [
    { documentId: DOCUMENT_ID },
    { documentId: DOCUMENT_ID, page: 0 },
    { documentId: DOCUMENT_ID, page: -3 },
    { documentId: DOCUMENT_ID, page: '1.5' },
    { documentId: DOCUMENT_ID, page: 'abc' },
    { page: 1 },
    { documentId: 'doc with space', page: 1 },
    { documentId: '../escape', page: 1 },
    { documentId: DOCUMENT_ID, page: 1, width: 0 },
    { documentId: DOCUMENT_ID, page: 1, width: '1200.5' },
    { documentId: DOCUMENT_ID, page: 1, width: 100000 },
  ]
  for (const query of bad) {
    const { request, url } = callTo(routes, 'page-image', query)
    const response = await routes['page-image'](request, url)
    assert.equal(response.status, 400, JSON.stringify(query))
  }
  assert.equal(lookups, 0)
})

test('page-image：页码越界（落在 skipped 里）→ 404，不是 500 也不是空白图', async () => {
  const tree = await makeResultTree()
  const helper = fakeHelper({ pageCount: 3 })
  const results = []
  const cacheDir = join(await makeRoot('dsh-paper-asset-cache-'), 'page-images')
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
    { renderPageImages: realRenderer(cacheDir, helper, results) },
  )
  const { request, url } = callTo(routes, 'page-image', { documentId: DOCUMENT_ID, page: 9 })
  const response = await routes['page-image'](request, url)
  assert.equal(response.status, 404)
  assert.equal(response.headers.get('Content-Type'), 'text/plain; charset=utf-8')
  assert.match(await response.text(), /第 9 页/)
  assert.deepEqual(results[0].skipped, [{ page: 9, reason: '页码超出文档范围 1-3' }])
})

test('page-image：渲染不可用（真 renderPageImages 抛 PAGE_IMAGE_UNAVAILABLE）→ 503 + 一句可读原因', async () => {
  const tree = await makeResultTree()
  const cacheDir = join(await makeRoot('dsh-paper-asset-cache-'), 'page-images')
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
    {
      renderPageImages: (input, options) => renderPageImages(input, {
        ...options,
        cacheDir,
        runHelper: async () => { throw new Error('uvx 不在 PATH:spawn uvx ENOENT') },
      }),
    },
  )
  const { request, url } = callTo(routes, 'page-image', { documentId: DOCUMENT_ID, page: 1 })
  const response = await routes['page-image'](request, url)
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('Content-Type'), 'text/plain; charset=utf-8')
  const body = await response.text()
  assert.match(body, /页面图暂不可用：/)
  assert.match(body, /uvx 不在 PATH/)
  assert.equal(response.headers.get('Content-Length'), null)
})

test('page-image：论文查不到 / 没有 pdfPath → 404（渲染器一次都不调）', async () => {
  const tree = await makeResultTree()
  let renders = 0
  const routes = routesFor(
    { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath }, 'doc-no-pdf': { markdownPath: tree.markdownPath } },
    { renderPageImages: async () => { renders += 1; return { images: [], rendered: 0, cached: 0, skipped: [] } } },
  )
  for (const documentId of ['doc-unknown', 'doc-no-pdf']) {
    const { request, url } = callTo(routes, 'page-image', { documentId, page: 1 })
    assert.equal((await routes['page-image'](request, url)).status, 404, documentId)
  }
  assert.equal(renders, 0)
})

test('page-image：渲染器返回的图片不是该页 / 是空字节 → 404（不拿别的页或空图冒充）', async () => {
  const tree = await makeResultTree()
  const odd = join(tmpdir(), 'dsh-paper-asset-odd-page.webp')
  await writeFile(odd, fakeWebp())
  const cases = [
    { images: [{ page: 1, data: new Uint8Array(0), path: odd }], rendered: 1, cached: 0, skipped: [] },
    { images: [], rendered: 0, cached: 0, skipped: [{ page: 1, reason: '读不动' }] },
  ]
  for (const result of cases) {
    const routes = routesFor(
      { [DOCUMENT_ID]: { markdownPath: tree.markdownPath, pdfPath: tree.pdfPath } },
      { renderPageImages: async () => result },
    )
    const { request, url } = callTo(routes, 'page-image', { documentId: DOCUMENT_ID, page: 1 })
    assert.equal((await routes['page-image'](request, url)).status, 404)
  }
})

test('createAssetRoutes：三条路由都在，且缺接线时降级成 503 而不是崩', async () => {
  const bare = createAssetRoutes()
  assert.deepEqual(Object.keys(bare).sort(), ['analysis-asset', 'font-file', 'page-image'])
  const asset = callTo(bare, 'analysis-asset', { documentId: DOCUMENT_ID, path: 'a.jpg' })
  assert.equal((await bare['analysis-asset'](asset.request, asset.url)).status, 503)
  const page = callTo(bare, 'page-image', { documentId: DOCUMENT_ID, page: 1 })
  assert.equal((await bare['page-image'](page.request, page.url)).status, 503)
  const font = callTo(bare, 'font-file', { name: 'NotoSerifSC-common.woff2' })
  assert.equal((await bare['font-file'](font.request, font.url)).status, 503)
})

test('字体路由：白名单挡住路径穿越，缺文件回 404 而不是 500', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-fonts-'))
  try {
    await writeFile(join(dir, 'NotoSerifSC-common.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]))
    const routes = createAssetRoutes({ fontDir: dir })

    // 正常一片：回字节，且是长缓存（文件名即内容标识）。
    const ok = callTo(routes, 'font-file', { name: 'NotoSerifSC-common.woff2' })
    const res = await routes['font-file'](ok.request, ok.url)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'font/woff2')
    assert.match(res.headers.get('cache-control'), /immutable/)
    assert.equal((await res.arrayBuffer()).byteLength, 4)

    // 🔴 路径穿越必须被白名单挡在**正则**这一层，而不是靠 relative() 事后判定：
    // 白名单是闭集，漏一种写法的可能性比黑名单小得多。
    for (const name of ['../secret.woff2', '..%2Fsecret.woff2', '/etc/passwd', 'C:/Windows/Fonts/simsun.ttc', 'NotoSerifSC-common.woff2.bak', '']) {
      const bad = callTo(routes, 'font-file', { name })
      const status = (await routes['font-file'](bad.request, bad.url)).status
      assert.ok(status === 400 || status === 404, '「' + name + '」该被挡掉，实际 ' + status)
    }

    // 不存在的分片回 404：客户端据此静默跳过，不该在控制台留 500 的红字。
    const missing = callTo(routes, 'font-file', { name: 'NotoSansSC-common.woff2' })
    assert.equal((await routes['font-file'](missing.request, missing.url)).status, 404)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
