import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createReaderPageRenderer, isPageImageUnavailable, renderPageImages } from '../lib/page-image.js'
import { createAssetRoutes } from '../lib/asset-routes.js'

// 全部用例都不真的跑 uvx:子进程通过 options.runHelper 注入,由它把假 WEBP 写到
// helper 本该写的位置,并回报与真实 helper 同形的结果。

const roots = []

async function makeWorkspace() {
  // 缓存归属校验要求规范化路径；Windows 8.3 临时路径别名不能让它误拒。
  const root = await mkdtemp(join(realpathSync.native(tmpdir()), 'dsh-paper-page-image-'))
  roots.push(root)
  const pdfPath = join(root, 'doc.pdf')
  // 内容只影响缓存键(sha256),不必是真 PDF —— 没有用例会让它进到读取阶段。
  await writeFile(pdfPath, 'fake-pdf-bytes')
  return { root, pdfPath, cacheDir: join(root, 'cache') }
}

after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

const PAGE_WIDTH = 900
const PAGE_HEIGHT = 1200

/** 造一个合法的最小 VP8 (有损) WEBP,让 Node 侧的尺寸读取算得出宽高。 */
function fakeWebp(width = PAGE_WIDTH, height = PAGE_HEIGHT) {
  const buffer = Buffer.alloc(30)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(22, 4)
  buffer.write('WEBP', 8, 'ascii')
  buffer.write('VP8 ', 12, 'ascii')
  buffer.writeUInt32LE(10, 16)
  // 帧标签(3 字节,全 0 即可)+ 起始码 0x9d 0x01 0x2a + 14 位宽高。
  buffer[23] = 0x9d
  buffer[24] = 0x01
  buffer[25] = 0x2a
  buffer.writeUInt16LE(width, 26)
  buffer.writeUInt16LE(height, 28)
  return buffer
}

/** 与真实 helper 同形的裁边画布:左切 10%、右切 12%、上切 5%、下切 7%。 */
const FAKE_CANVAS = Object.freeze({ left: 0.1, top: 0.05, right: 0.12, bottom: 0.07 })

/** 与真实 helper 同形的注入实现:不 spawn,直接把图片字节写到 payload.outputDir。 */
function fakeHelper() {
  const state = { calls: 0, launches: [] }
  const run = async (_launch, payload) => {
    state.calls += 1
    state.launches.push(payload)
    await mkdir(payload.outputDir, { recursive: true })
    const images = []
    const skipped = []
    for (const page of payload.pages) {
      // 与 helper 同款:超出文档页数(这里固定 3 页)只记 skipped。
      if (page > 3) {
        skipped.push({ page, reason: `页码超出文档范围 1-3` })
        continue
      }
      // 与 helper 同款:文件名后缀由 payload.fileSuffix 决定(渲染器才是缓存身份的拥有者)。
      const path = join(payload.outputDir, `${page}@${payload.width}${payload.fileSuffix ?? ''}.${payload.format}`)
      const data = fakeWebp()
      await writeFile(path, data)
      images.push({ page, path, width: PAGE_WIDTH, height: PAGE_HEIGHT, bytes: data.length })
    }
    // 与 helper 同款:画布落盘 —— 缓存命中时不起子进程，画布只能从这个文件读回来。
    if (payload.cropPages) await writeFile(join(payload.outputDir, 'canvas.json'), JSON.stringify(FAKE_CANVAS))
    return { pageCount: 3, canvas: payload.cropPages ? FAKE_CANVAS : null, images, skipped }
  }
  return { run, state }
}

test('阅读器并发取裁边页图与坐标只渲染一次，后续文字层不生成白底副本', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const reader = createReaderPageRenderer({ cacheDir, runHelper: helper.run })
  const input = { pdfPath, documentId: 'paper', pages: [1], width: 1200, crop: true,
    paper: { sheet: 'cotton', appearance: 'light', color: '#fffcee' } }
  const [image, canvas, duplicate] = await Promise.all([
    reader.image(input), reader.canvas(input, 1), reader.image(input),
  ])
  assert.deepEqual(canvas, FAKE_CANVAS)
  assert.deepEqual(duplicate.images[0].data, image.images[0].data)
  assert.deepEqual(await reader.canvas(input, 2), FAKE_CANVAS)
  assert.equal(helper.state.calls, 1)
  assert.match(helper.state.launches[0].fileSuffix, /cotton-light-crop/)
  const plain = await reader.image({ ...input, paper: null })
  assert.notEqual(plain.images[0].path, image.images[0].path)
  assert.equal(helper.state.calls, 2)
})

test('裁边失败不缓存拒绝结果；文字层单独请求仍能建立画布', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  let failed = false
  const reader = createReaderPageRenderer({ cacheDir, runHelper: (...args) => {
    if (!failed) { failed = true; throw new Error('offline') }
    return helper.run(...args)
  } })
  const input = { pdfPath, documentId: 'retry', pages: [1], width: 1200, crop: true }
  await assert.rejects(reader.image(input), isPageImageUnavailable)
  assert.deepEqual(await reader.canvas(input, 1), FAKE_CANVAS)
  assert.equal(helper.state.calls, 1)
})

test('一次子进程调用渲染多页:3 页只调 runHelper 一次', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const result = await renderPageImages({ pdfPath, pages: [1, 2, 3], width: 768, documentId: 'batch' }, { cacheDir, runHelper: helper.run })
  assert.equal(helper.state.calls, 1)
  assert.equal(helper.state.launches.length, 1)
  assert.deepEqual(helper.state.launches[0].pages, [1, 2, 3])
  assert.equal(result.rendered, 3)
  assert.equal(result.cached, 0)
  assert.deepEqual(result.images.map(image => image.page), [1, 2, 3])
  for (const image of result.images) {
    assert.ok(image.data instanceof Uint8Array)
    assert.equal(image.bytes, image.data.byteLength)
    assert.equal(image.width, PAGE_WIDTH)
    assert.equal(image.height, PAGE_HEIGHT)
    assert.ok(existsSync(image.path))
  }
})

test('缓存命中:同参数再跑一次只加 cached,不再起子进程', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const input = { pdfPath, pages: [1, 2, 3], width: 768, documentId: 'hit' }
  const first = await renderPageImages(input, { cacheDir, runHelper: helper.run })
  assert.equal(first.rendered, 3)
  assert.equal(first.cached, 0)
  const second = await renderPageImages(input, { cacheDir, runHelper: helper.run })
  assert.equal(helper.state.calls, 1)
  assert.equal(second.cached, 3)
  assert.equal(second.rendered, 0)
  assert.deepEqual(second.images.map(image => image.page), [1, 2, 3])
  // 缓存命中的宽高只能从文件头读出来,正是「读不动就当未命中」那条判据的另一半。
  for (const image of second.images) {
    assert.equal(image.width, PAGE_WIDTH)
    assert.equal(image.height, PAGE_HEIGHT)
    assert.equal(image.bytes, fakeWebp().length)
  }
})

test('0 字节缓存文件当未命中:重渲而不是抛错', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const input = { pdfPath, pages: [1], width: 768, documentId: 'zero' }
  const first = await renderPageImages(input, { cacheDir, runHelper: helper.run })
  assert.equal(first.rendered, 1)
  await writeFile(first.images[0].path, Buffer.alloc(0))
  const second = await renderPageImages(input, { cacheDir, runHelper: helper.run })
  assert.equal(helper.state.calls, 2)
  assert.equal(second.rendered, 1)
  assert.equal(second.cached, 0)
  assert.equal(second.images[0].bytes, fakeWebp().length)
})

test('非 uvx 启动器被拒:抛错且 isPageImageUnavailable 为真', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  await assert.rejects(
    renderPageImages({ pdfPath, pages: [1], width: 768 }, { cacheDir, runHelper: helper.run, command: 'python' }),
    error => isPageImageUnavailable(error) === true && error.code === 'PAGE_IMAGE_UNAVAILABLE',
  )
  assert.equal(helper.state.calls, 0)
})

test('越界页码进 skipped:不抛错,合法的页照常渲染', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const result = await renderPageImages({ pdfPath, pages: [99, 1], width: 768, documentId: 'range' }, { cacheDir, runHelper: helper.run })
  assert.equal(result.rendered, 1)
  assert.deepEqual(result.images.map(image => image.page), [1])
  assert.deepEqual(result.skipped, [{ page: 99, reason: '页码超出文档范围 1-3' }])
  assert.deepEqual(helper.state.launches[0].pages, [1, 99])
})

test('documentId 含非法字符被拒:不进入任何子进程调用', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  await assert.rejects(
    renderPageImages({ pdfPath, pages: [1], width: 768, documentId: '../x' }, { cacheDir, runHelper: helper.run }),
    /documentId/,
  )
  assert.equal(helper.state.calls, 0)
})
test('裁边档位另存一份缓存:同页裁与不裁互不覆盖,画布随结果回来', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const input = { pdfPath, pages: [1], width: 768, documentId: 'crop' }
  const full = await renderPageImages(input, { cacheDir, runHelper: helper.run })
  assert.equal(full.canvas, null)
  assert.equal(full.rendered, 1)
  const cropped = await renderPageImages({ ...input, crop: true }, { cacheDir, runHelper: helper.run })
  // 一份新档位：命中不了整页那份，得真渲。
  assert.equal(cropped.rendered, 1)
  assert.deepEqual(cropped.canvas, FAKE_CANVAS)
  assert.notEqual(cropped.images[0].path, full.images[0].path)
  // 再跑一次裁边档：这次命中缓存，画布从盘上读回来 —— 替身这时一次都不会被调。
  const again = await renderPageImages({ ...input, crop: true }, { cacheDir, runHelper: async () => { throw new Error('不应起子进程') } })
  assert.equal(again.cached, 1)
  assert.deepEqual(again.canvas, FAKE_CANVAS)
  // 整页那份也还在自己的文件名下，没被裁边覆盖。
  const fullAgain = await renderPageImages(input, { cacheDir, runHelper: async () => { throw new Error('不应起子进程') } })
  assert.equal(fullAgain.cached, 1)
  assert.equal(fullAgain.canvas, null)
})

test('helper 回的画布不合法时当没裁:不拿半套坐标去错位', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  let index = 0
  for (const canvas of [{ left: 0.5, top: 0, right: 0.6, bottom: 0 }, { left: -0.1, top: 0, right: 0.1, bottom: 0 }, { left: 'x' }]) {
    index += 1
    const run = async (_launch, payload) => {
      await mkdir(payload.outputDir, { recursive: true })
      const path = join(payload.outputDir, `${payload.pages[0]}@${payload.width}-crop.${payload.format}`)
      const data = fakeWebp()
      await writeFile(path, data)
      return { pageCount: 3, canvas, images: [{ page: payload.pages[0], path, width: PAGE_WIDTH, height: PAGE_HEIGHT, bytes: data.length }], skipped: [] }
    }
    const result = await renderPageImages(
      { pdfPath, pages: [1], width: 768, documentId: 'bad-canvas-' + index, crop: true },
      { cacheDir, runHelper: run },
    )
    assert.equal(result.canvas, null)
    assert.equal(result.images.length, 1)
  }
})

test('纸色进缓存键：不同 paper 落到不同文件，且各自透传 #rrggbb 给 helper', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const base = { pdfPath, pages: [1], width: 768, documentId: 'paper' }
  const cotton = await renderPageImages(
    { ...base, paper: { sheet: 'cotton', appearance: 'light', color: '#eee6d5' } },
    { cacheDir, runHelper: helper.run },
  )
  const parchment = await renderPageImages(
    { ...base, paper: { sheet: 'parchment', appearance: 'dark', color: '#2d2419' } },
    { cacheDir, runHelper: helper.run },
  )
  assert.equal(helper.state.calls, 2)
  assert.equal(cotton.rendered, 1)
  assert.equal(parchment.rendered, 1)
  assert.notEqual(cotton.images[0].path, parchment.images[0].path)
  assert.ok(cotton.images[0].path.endsWith('1@768-p-cotton-light.webp'))
  assert.ok(parchment.images[0].path.endsWith('1@768-p-parchment-dark.webp'))
  assert.equal(helper.state.launches[0].paperColor, '#eee6d5')
  assert.equal(helper.state.launches[1].paperColor, '#2d2419')
})

test('缺省路径不改像素：不带 paper 时 helper 不收 paperColor，文件名无纸色段', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const helper = fakeHelper()
  const result = await renderPageImages(
    { pdfPath, pages: [1], width: 768, documentId: 'plain' },
    { cacheDir, runHelper: helper.run },
  )
  assert.equal(result.rendered, 1)
  assert.equal(Object.hasOwn(helper.state.launches[0], 'paperColor'), false)
  assert.ok(result.images[0].path.endsWith('1@768.webp'))
})

test('page-image 路由：未知/非法 paper 返回 400，合法 paper 折成纸色交给渲染器', async () => {
  const { pdfPath, cacheDir } = await makeWorkspace()
  const seen = []
  const routes = createAssetRoutes({
    documentFor: id => (id === 'paperdoc' ? { markdownPath: 'unused.md', pdfPath } : null),
    renderPageImages: async input => { seen.push(input); return { images: [], rendered: 0, cached: 0, skipped: [] } },
    cacheDir,
  })
  for (const paper of ['cotton', 'cotton-bright', 'velvet-light', 'cotton-light-extra', '-', 'parchment/DARK']) {
    const request = new Request('http://127.0.0.1/page-image?documentId=paperdoc&page=1&paper=' + encodeURIComponent(paper))
    const response = await routes['page-image'](request)
    assert.equal(response.status, 400, JSON.stringify(paper))
    assert.match(await response.text(), /paper/)
  }
  assert.equal(seen.length, 0, '非法 paper 不落到渲染器')
  const ok = new Request('http://127.0.0.1/page-image?documentId=paperdoc&page=1&paper=cotton-light')
  await routes['page-image'](ok)
  assert.equal(seen.length, 1)
  assert.deepEqual(seen[0].paper, { sheet: 'cotton', appearance: 'light', color: '#eee6d5' })
})
