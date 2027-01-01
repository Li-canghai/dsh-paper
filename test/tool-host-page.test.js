import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { createToolHost } from '../lib/tool-host.js'
import { hashFile } from '../lib/documents.js'
import { PaperRepository } from '../lib/storage.js'

/**
 * Paper_read 的 `page` 那一层**接线**。
 *
 * 🔴 这个文件存在的唯一理由（真实缺陷，已踩过）：
 *   `lib/tool-host.js` 的 page 分支里写过 `command: config.mineruCommand` ——
 *   而 `config` 在这个文件里根本不存在（那是 index.js apply 作用域的东西）。
 *   它抛 ReferenceError，被 catch 收成「原页渲染失败：config is not defined」，
 *   于是**每一次**读页都失败。
 *
 *   为什么两层测试都是绿的：`test/read-tool.test.js` 用替身把 host 函数整个换掉
 *   （只测工具外壳的信封与图片块），`test/page-image.test.js` / `asset-routes.test.js`
 *   直接测渲染器。两边各自都对，**中间这段拼接没人跑** —— 典型的接缝盲区。
 *
 *   所以这里不替身 host、不替身 renderPageImages 的缓存/归一逻辑：真 createToolHost、
 *   真 renderPageImages（只换掉最外层起子进程的那一步），断言的就是
 *   「deps 里的 mineruCommand 真的走到了子进程启动参数」。
 */

const roots = []
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/** 合法的最小 VP8 WEBP（page-image.js 从文件头读尺寸，头不合法会被当成未命中重渲）。 */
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

/**
 * 起一个真 tool-host。`renderCalls` 记每次子进程的启动参数 —— 那就是断言现场。
 *
 * `createToolHost` 会解构一长串 deps，本用例只走 `readPdf` 的 page 分支，
 * 所以其余几个给它够用的占位实现即可（它们不该被调用）。
 */
async function makeHost({ mineruCommand, runPageHelper } = {}) {
  // 页面图缓存拒绝未规范化的 8.3 别名；像生产根目录一样先规范化 TEMP。
  const root = await mkdtemp(join(realpathSync.native(tmpdir()), 'dsh-paper-toolhost-page-'))
  roots.push(root)
  const pdfPath = join(root, 'paper.pdf')
  await writeFile(pdfPath, '%PDF-1.7 tool-host page bytes')
  const documentId = await hashFile(pdfPath)
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    state.documents[documentId] = { id: documentId, pdfName: 'paper.pdf', pdfPath, hidden: false }
  })
  const renderCalls = []
  const host = createToolHost({
    ctx: {
      logger: { info() {}, warn() {}, error() {} },
      // 收图那一路需要 attachments / llm；这里一律「没有」，于是工具只回路径。
      get: () => undefined,
    },
    root: join(root, 'runtime'),
    repository,
    pageImageCacheDir: join(root, 'runtime', 'page-images'),
    mineruCommand,
    // 热优先、冷兜底：本用例的文档都在热表里。
    readerDocumentOf: async (state, id) => state.documents[id],
    readerBlocksOf: async () => ({ blocks: [] }),
    readerMarksOf: async () => ({ marks: [], threads: [] }),
    outlineTextOf: async () => '',
    exportAssetsOf: async () => ({}),
    mergeReaderBlocks: blocks => blocks,
    // 注入渲染器：只把「起子进程」那一步换成记账替身，缓存键/页号归一/文件读回全走真实现。
    renderPageImages: async (input, options) => {
      const { renderPageImages: real } = await import('../lib/page-image.js')
      return real(input, {
        ...options,
        runHelper: async (launch, payload) => {
          renderCalls.push({ launch, payload })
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
    },
  })
  return { host, documentId, renderCalls, root }
}

test('page：deps 的 mineruCommand 真的传到了渲染子进程（config 漏改那次的回归）', async () => {
  const mineruCommand = process.platform === 'win32' ? 'C:\\tools\\uvx.exe' : '/tools/uvx'
  const { host, documentId, renderCalls } = await makeHost({ mineruCommand })
  const value = await host.readPdf({ action: 'page', documentId, page: 3 })
  assert.equal(value.ok, true, `读页不该失败，收到：${JSON.stringify(value)}`)
  assert.equal(renderCalls.length, 1, '真起了渲染器')
  // 🔴 这一条就是那个 bug 的判据：写过 config.mineruCommand 时根本到不了这里
  // （ReferenceError 先被 catch 成 ok:false），所以它同时守住「能读页」与「命令对」。
  assert.equal(renderCalls[0].launch.command, mineruCommand)
  assert.deepEqual(renderCalls[0].payload.pages, [3])
  assert.equal(renderCalls[0].payload.width, 1200, '缺省宽 1200')
  assert.match(value.path, /3@1200\.webp$/)
})

test('page：未配置命令时回落到渲染器默认（不把 undefined 传进去）', async () => {
  const { host, documentId, renderCalls } = await makeHost({ mineruCommand: undefined })
  const value = await host.readPdf({ action: 'page', documentId, page: 1 })
  assert.equal(value.ok, true)
  assert.equal(renderCalls.length, 1)
  // renderPageImages 的 resolveCommand：空值 → 默认 'uvx'。传 undefined 与不传等价。
  assert.equal(renderCalls[0].launch.command, 'uvx')
})

test('page：不兼容的启动器把原因说清楚，不吞成一句渲染失败', async () => {
  const { host, documentId, renderCalls } = await makeHost({ mineruCommand: 'python' })
  const value = await host.readPdf({ action: 'page', documentId, page: 1 })
  assert.equal(value.ok, false)
  // 非 uvx 在 resolveCommand 阶段就被拒，不会起子进程 —— 错误里必须点明是启动器的问题。
  assert.equal(renderCalls.length, 0, '不成立的启动器不起子进程')
  assert.match(value.notice, /不是 uvx/)
})
