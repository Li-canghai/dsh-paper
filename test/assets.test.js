import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'

import { hashFile } from '../lib/documents.js'
import { copyMarkdownImages } from '../lib/markdown-assets.js'
import { materializeMineruResult } from '../lib/mineru.js'
import { hydrateDocument } from '../lib/portable.js'
import { requestedFilesFromZip } from '../lib/result-archive.js'
import { libraryAssetsDir, makeResolver, makeWorkspace, tempRoot } from './helpers.mjs'

// `lib/result-archive.js` 会校验条目 CRC，所以这里的 ZIP 必须是真的 deflate +
// CRC32，而不是随手拼出来的字节：写入器保真度本身就是被测行为。
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function deflatedZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name)
    const data = Buffer.from(content)
    const compressed = deflateRawSync(data)
    const checksum = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    localParts.push(local, nameBytes, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }
  const centralDirectory = Buffer.concat(centralParts)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralDirectory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralDirectory, end])
}

test('published MinerU Markdown keeps referenced images after runtime scratch cleanup', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-assets-', pdfBytes: '%PDF-1.7 image bundle bytes' })
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    await mkdir(join(input.output_dir, 'images'), { recursive: true })
    await writeFile(join(input.output_dir, 'images', 'figure.jpg'), 'image bytes')
    await writeFile(join(input.output_dir, 'full.md'), '# Parsed\n![](images/figure.jpg)\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
  })

  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const document = hydrateDocument(Object.values(state.documents).at(-1))
  assert.equal(await readFile(document.markdownPath, 'utf8'), '# Parsed\n![](images/figure.jpg)\n')
  assert.equal(await readFile(join(libraryAssetsDir(root, document.id), 'images', 'figure.jpg'), 'utf8'), 'image bytes')
  await assert.rejects(stat(join(root, 'runtime', 'documents', document.id)))
})

test('adding a document again reuses the stored record instead of calling MinerU', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-assets-repair-', pdfBytes: '%PDF-1.7 repair image bundle bytes' })
  const documentId = await hashFile(pdf)
  // D127：已入库的论文资产在 runtime library/<id>/。种一条 sidecar 记录指向那里。
  const assetsDir = libraryAssetsDir(root, documentId)
  await mkdir(assetsDir, { recursive: true })
  await mkdir(join(assetsDir, 'images'), { recursive: true })
  await writeFile(join(assetsDir, 'images', 'figure.jpg'), 'stored image bytes')
  await writeFile(join(assetsDir, 'paper.md'), '# Stored\n![](images/figure.jpg)\n')
  await repository.update(state => {
    state.documents[documentId] = {
      id: documentId,
      pdfName: 'paper.pdf',
      pdfPath: join(assetsDir, 'paper.pdf'),
      hidden: false,
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
    }
  })
  let calls = 0
  const resolver = makeResolver(repository, async () => { calls += 1 })

  const result = await resolver.add(pdf, 'session-1')

  // 同一哈希命中 runtime 里的记录：复用，不重新解析、不调 MinerU。
  assert.equal(calls, 0)
  assert.notEqual(result.document, undefined)
  assert.equal(result.document.id, documentId)
})

test('materializing an external MinerU result localizes its referenced images', async t => {
  const root = tempRoot(t, 'dsh-paper-assets-localize-')
  const external = join(root, 'external')
  const output = join(root, 'output')
  await mkdir(join(external, 'images'), { recursive: true })
  await writeFile(join(external, 'full.md'), '# External\n![](images/external.jpg)\n')
  await writeFile(join(external, 'images', 'external.jpg'), 'external image bytes')

  const markdownPath = await materializeMineruResult({ output_path: join(external, 'full.md') }, output)

  assert.equal(markdownPath, join(output, 'full.md'))
  assert.equal(await readFile(markdownPath, 'utf8'), '# External\n![](images/external.jpg)\n')
  assert.equal(await readFile(join(output, 'images', 'external.jpg'), 'utf8'), 'external image bytes')
})

test('copying a bundle with missing image sources keeps existing images and strips broken references', async t => {
  const root = tempRoot(t, 'dsh-paper-assets-strip-')
  const source = join(root, 'src', 'paper.md')
  const destination = join(root, 'dest', 'paper.md')
  await mkdir(join(root, 'src', 'images'), { recursive: true })
  await writeFile(join(root, 'src', 'images', 'kept.jpg'), 'kept bytes')
  const markdown = '# Title\n\n![lost](images/lost.jpg)\n\n![kept](images/kept.jpg)\n'

  const result = await copyMarkdownImages(markdown, source, destination)

  assert.deepEqual(result.missingImages, ['images/lost.jpg'])
  assert.equal(result.markdown, '# Title\n\n\n\n![kept](images/kept.jpg)\n')
  await mkdir(dirname(destination), { recursive: true })
  await writeFile(destination, result.markdown, 'utf8')
  assert.equal(await readFile(join(root, 'dest', 'images', 'kept.jpg'), 'utf8'), 'kept bytes')
  await assert.rejects(stat(join(root, 'dest', 'images', 'lost.jpg')))
})

test('publishing succeeds when MinerU writes Markdown without the images it references', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-assets-missing-', pdfBytes: '%PDF-1.7 missing image bytes' })
  const warnings = []
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    // 没有结果 ZIP 时仍保留兼容路径：发布正文，但去掉无法兑现的图片引用。
    await writeFile(join(input.output_dir, 'full.md'), '# Parsed\n![](images/lost.jpg)\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
  }, { logger: { info() {}, warn: message => warnings.push(message), error() {} } })

  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const job = Object.values(state.jobs).at(-1)
  assert.equal(job.status, 'ready')
  assert.equal(warnings.length, 1)
  const document = hydrateDocument(Object.values(state.documents).at(-1))
  assert.equal(await readFile(document.markdownPath, 'utf8'), '# Parsed\n\n')
  await assert.rejects(stat(join(root, 'runtime', 'documents', document.id)))
})

test('materializing a MinerU response restores referenced images from its result zip', async t => {
  const root = tempRoot(t, 'dsh-paper-assets-zip-')
  const output = join(root, 'output')
  const markdown = '# Parsed\n![](images/figure.jpg)\n'
  const archive = deflatedZip([
    ['paper/vlm/paper.md', markdown],
    ['paper/vlm/images/figure.jpg', 'zip image bytes'],
  ])
  const result = {
    content: [{
      type: 'text',
      text: JSON.stringify({ filename: 'paper.pdf', status: 'success', content: markdown, zip_url: 'https://example.test/result.zip' }),
    }],
  }

  const markdownPath = await materializeMineruResult(result, output, {
    fetch: async () => new Response(archive, { headers: { 'Content-Type': 'application/zip' } }),
  })

  assert.equal(markdownPath, join(output, 'full.md'))
  assert.equal(await readFile(markdownPath, 'utf8'), markdown)
  assert.equal(await readFile(join(output, 'images', 'figure.jpg'), 'utf8'), 'zip image bytes')
})

test('result zip entries cannot satisfy image references through parent traversal', () => {
  const archive = deflatedZip([['../images/figure.jpg', 'outside bytes']])

  const files = requestedFilesFromZip(archive, ['images/figure.jpg'])

  assert.equal(files.size, 0)
})

test('resolver publishes and explicitly reparses MinerU result zip images into the portable analysis bundle', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-assets-resolver-zip-', pdfBytes: '%PDF-1.7 result zip image bytes' })
  const markdown = '# Parsed\n![](images/figure.jpg)\n'
  let imageBytes = 'portable image bytes'
  let calls = 0
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    calls += 1
    const markdownPath = join(input.output_dir, 'paper.md')
    await writeFile(markdownPath, markdown)
    return { content: [{ type: 'text', text: JSON.stringify({ extract_path: markdownPath, content: markdown, zip_url: 'https://example.test/result.zip' }) }] }
  }, {
    fetch: async () => new Response(deflatedZip([['paper/vlm/images/figure.jpg', imageBytes]]), { headers: { 'Content-Type': 'application/zip' } }),
  })

  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const document = hydrateDocument(Object.values(state.documents).at(-1))
  assert.equal(await readFile(document.markdownPath, 'utf8'), markdown)
  assert.equal(await readFile(join(libraryAssetsDir(root, document.id), 'images', 'figure.jpg'), 'utf8'), 'portable image bytes')

  imageBytes = 'reparsed image bytes'
  const reparsed = await resolver.reparse(document.id, 'session-1')
  assert.equal(reparsed.job.status, 'queued')
  await resolver.queue

  assert.equal(calls, 2)
  assert.equal(await readFile(join(libraryAssetsDir(root, document.id), 'images', 'figure.jpg'), 'utf8'), 'reparsed image bytes')
})

test('resolver prefers the configured SDK bridge so the stripped MCP zip URL is not needed', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-assets-sdk-', pdfBytes: '%PDF-1.7 SDK bridge image bytes' })
  const markdown = '# Parsed\n![](images/figure.jpg)\n'
  let mcpCalls = 0
  let sdkCalls = 0
  const resolver = makeResolver(repository, async () => { mcpCalls += 1 }, {
    fetch: async () => new Response(deflatedZip([['paper/vlm/images/figure.jpg', 'sdk image bytes']]), { headers: { 'Content-Type': 'application/zip' } }),
    sdkParse: async ({ outputDir }) => {
      sdkCalls += 1
      const markdownPath = join(outputDir, 'paper.md')
      await writeFile(markdownPath, markdown)
      return { extract_path: markdownPath, zip_url: 'https://example.test/result.zip' }
    },
  })

  await resolver.add(pdf, 'session-1')
  await resolver.queue

  assert.equal(sdkCalls, 1)
  assert.equal(mcpCalls, 0)
  const document = hydrateDocument(Object.values(await repository.snapshot().then(s => s.documents)).at(-1))
  assert.equal(await readFile(join(libraryAssetsDir(root, document.id), 'paper.md'), 'utf8'), markdown)
  assert.equal(await readFile(join(libraryAssetsDir(root, document.id), 'images', 'figure.jpg'), 'utf8'), 'sdk image bytes')
})
test('发布失败时旧正文引用的同名图片不被替换（图片与正文必须在同一个事务里）', async t => {
  const { pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-assets-atomic-', pdfBytes: '%PDF-1.7 atomic image bytes' })
  let imageVersion = 'first'
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    await mkdir(join(input.output_dir, 'images'), { recursive: true })
    await writeFile(join(input.output_dir, 'full.md'), '# Parsed\n\n![](images/figure.jpg)\n')
    await writeFile(join(input.output_dir, 'images', 'figure.jpg'), `${imageVersion} image bytes`)
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
  })

  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const first = hydrateDocument(Object.values((await repository.snapshot()).documents).at(-1))
  const imagePath = join(dirname(first.markdownPath), 'images', 'figure.jpg')
  const markdownBefore = await readFile(first.markdownPath, 'utf8')
  assert.equal(await readFile(imagePath, 'utf8'), 'first image bytes', '夹具：第一版的图片必须在发布目录里')

  // 第二版：同名图片换了字节，同时让**目录文件**那个落点写不进去（用目录占住它）。
  // 这会在 stage 阶段就失败 —— 图片先落盘的旧实现此时已经把同名图片换成第二版了，
  // 旧正文引用的于是变成新图片：读者看到上一版的文字配这一版的图，且没有任何记录能发现。
  imageVersion = 'second'
  await rm(first.outlinePath, { force: true })
  await mkdir(first.outlinePath, { recursive: true })
  await resolver.reparse(first.id, 'session-1')
  await resolver.queue

  const failed = Object.values((await repository.snapshot()).jobs).filter(job => job.documentId === first.id).at(-1)
  assert.equal(failed.status, 'failed', '这次重解析必须真的失败，否则这条用例什么也没验到')
  assert.equal(await readFile(first.markdownPath, 'utf8'), markdownBefore, '正文没被换')
  assert.equal(await readFile(imagePath, 'utf8'), 'first image bytes', '同名图片也没被换：两者要么一起成功，要么一起不动')
})
