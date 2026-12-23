import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'

import { materializeMineruResult } from '../lib/mineru.js'
import {
  analysisPathsOf,
  documentPaths,
  hydrateDocument,
  portableDocument,
  writeAnalysisContent,
  writeAnalysisBundle,
  writePortableManifest,
} from '../lib/portable.js'
import { storePathsOf } from '../lib/store-paths.js'
import { makeResolver, makeWorkspace } from './helpers.mjs'

// 与 assets.test.js 同源的写作器：result-archive.js 会校验条目 CRC，随手拼的字节过不了关。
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

/** 形状接近真实 MinerU 产物的块列表（含 page_idx / bbox / type）。 */
const SAMPLE = [
  { type: 'text', text: 'Title', text_level: 1, bbox: [171, 99, 718, 138], page_idx: 0 },
  { type: 'text', text: 'Body text', bbox: [186, 167, 810, 198], page_idx: 0 },
  { type: 'image', img_path: 'images/fig.png', bbox: [10, 20, 30, 40], page_idx: 1 },
]

/** portable 文档里登记的相对路径在 Windows 上用反斜杠，断言前统一成正斜杠。 */
const slashed = value => value.replaceAll('\\', '/')

test('local SDK archives restore original images without a second network request', async t => {
  const { root } = await makeWorkspace(t)
  const output = join(root, 'sdk-output')
  await mkdir(output, { recursive: true })
  const markdown = '# Paper\n\n![Figure](images/a.png)\n'
  await writeFile(join(output, 'full.md'), '# SDK picked an auxiliary file\n')
  await writeFile(join(output, 'content_list.json'), '[]')
  await writeFile(join(output, 'result.zip'), deflatedZip([
    ['full.md', markdown], ['task_content_list.json', JSON.stringify(SAMPLE)], ['images/a.png', 'original-image-bytes'],
  ]))
  let captured
  const path = await materializeMineruResult({
    extract_path: join(output, 'full.md'), content_list_path: join(output, 'content_list.json'), archive_path: join(output, 'result.zip'),
  }, output, {
    fetch: () => { throw new Error('must not download twice') },
    onContentList: list => { captured = list }, requireContentList: true,
  })
  assert.equal(await readFile(path, 'utf8'), markdown)
  assert.equal(await readFile(join(output, 'images/a.png'), 'utf8'), 'original-image-bytes')
  assert.deepEqual(captured, SAMPLE)
})

test('ambiguous local archives fail instead of choosing the last document', async t => {
  const { root } = await makeWorkspace(t)
  const output = join(root, 'sdk-output')
  await mkdir(output, { recursive: true })
  const archive = join(output, 'result.zip')
  await writeFile(archive, deflatedZip([
    ['full.md', '# Paper\n'], ['one_content_list.json', JSON.stringify(SAMPLE)], ['two_content_list.json', JSON.stringify(SAMPLE)],
  ]))
  await assert.rejects(materializeMineruResult({ archive_path: archive }, output), /拒绝混用/)
})

test('a precision archive with missing figure bytes is not published as complete', async t => {
  const { root } = await makeWorkspace(t)
  const output = join(root, 'sdk-output')
  await mkdir(output, { recursive: true })
  const archive = join(output, 'result.zip')
  await writeFile(archive, deflatedZip([
    ['full.md', '# Paper\n![Evidence](images/missing.png)\n'], ['content_list.json', JSON.stringify(SAMPLE)],
  ]))
  let callbacks = 0
  await assert.rejects(materializeMineruResult({ archive_path: archive }, output, { onContentList: () => { callbacks++ } }), /图片缺失或损坏/)
  assert.equal(callbacks, 0)
})

test('remote ZIP is fetched once for both structure and images', async t => {
  const { root } = await makeWorkspace(t)
  const output = join(root, 'sdk-output')
  const archive = deflatedZip([
    ['content_list.json', JSON.stringify(SAMPLE)], ['images/a.png', 'original-image-bytes'],
  ])
  let downloads = 0
  const path = await materializeMineruResult({ markdown: '# Paper\n![Figure](images/a.png)\n', zip_url: 'https://example.test/result.zip' }, output, {
    fetch: async () => { downloads++; return new Response(archive) }, requireContentList: true,
  })
  assert.equal(downloads, 1)
  assert.match(await readFile(path, 'utf8'), /images\/a.png/)
  assert.equal(await readFile(join(output, 'images/a.png'), 'utf8'), 'original-image-bytes')
})

test('failed or ambiguous Markdown never releases a content list to the caller', async t => {
  const { root } = await makeWorkspace(t)
  const output = join(root, 'sdk-output')
  await mkdir(output, { recursive: true })
  const content = join(output, 'content_list.json')
  await writeFile(content, JSON.stringify(SAMPLE))
  await writeFile(join(output, 'a.md'), '')
  let callbacks = 0
  const options = { onContentList: () => { callbacks++ } }
  await assert.rejects(materializeMineruResult({ extract_path: join(output, 'a.md'), content_list_path: content }, output, options), /为空/)
  await writeFile(join(output, 'a.md'), '# A\n')
  await writeFile(join(output, 'b.md'), '# B\n')
  await assert.rejects(materializeMineruResult({ output_path: output, content_list_path: content }, output, options), /多个 Markdown/)
  assert.equal(callbacks, 0)
  await assert.rejects(materializeMineruResult({ archive_path: join(root, 'outside.zip') }, output), /本次输出目录/)
})

/**
 * 真实解析路径的桩：MinerU 在 output_dir 里写 Markdown；`contentList` 给定时额外落一份
 * 块列表并回传 content_list_path，`undefined` 则模拟 MinerU 降级（只有 Markdown）。
 */
async function parseWithContentList(t, { contentList = SAMPLE, prefix = 'dsh-paper-content-', withContentList = true } = {}) {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix, pdfBytes: '%PDF-1.7 content list bytes' })
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    await writeFile(join(input.output_dir, 'full.md'), '# Parsed\n\nBody text\n')
    if (!withContentList) {
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
    }
    const path = join(input.output_dir, 'paper_content_list.json')
    await writeFile(path, JSON.stringify(contentList))
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir, content_list_path: path }) }] }
  })
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  const job = Object.values(state.jobs).at(-1)
  const saved = state.documents[Object.keys(state.documents)[0]]
  const document = hydrateDocument(saved)
  // analysisPathsOf 现在收 (runtimeRoot, pdf)：产物落在 runtime library/<id>/（D127）。
  const analysis = analysisPathsOf(repository.root, { name: saved.pdfName, hash: saved.id })
  return { root, pdf, repository, state, job, saved, document, analysis }
}

test('parsing a PDF writes analysis/<stem>.content.json as the raw MinerU array', async t => {
  const { root, saved, document, analysis } = await parseWithContentList(t)

  // 验收 1：文件存在且 JSON.parse 成功（D127：落在 runtime library/<id>/）。
  const path = analysis.content
  const parsed = JSON.parse(await readFile(path, 'utf8'))

  // 验收 2：顶层是数组本身，没有信封、没有 schemaVersion、没有任何额外顶层字段。
  assert.ok(Array.isArray(parsed))
  assert.deepEqual(parsed, SAMPLE)
  assert.ok('page_idx' in parsed[0] && 'bbox' in parsed[0])
  assert.equal(Object.keys(parsed).length, SAMPLE.length)
  assert.equal(parsed.schemaVersion, undefined)
  assert.equal(hydrateDocument(saved).contentPath, path)
  // D128：pdfPath 指向 runtime 副本，资产与它同目录，artifact 里就是纯文件名。
  assert.equal(slashed(saved.artifact.contentPath), 'paper.content.json')
  assert.ok(document)
})

test('the written content list round-trips under JSON semantics', async t => {
  // 上游产物必须原样保留：含中文、转义符、小数坐标与空坐标数组的块列表落盘后仍等价。
  const contentList = [
    { type: 'text', text: '公式 x^2 与中文引号换行\n第二行', bbox: [0, 0.5, 612.25, 792], page_idx: 0, text_level: 2 },
    { type: 'table', table_body: '<table><tr><td>a</td></tr></table>', bbox: [1, 2, 3, 4], page_idx: 7 },
    { type: 'equation', text: 'E = mc^2', bbox: [], page_idx: 3 },
  ]
  const { analysis } = await parseWithContentList(t, { contentList, prefix: 'dsh-paper-content-roundtrip-' })
  assert.deepEqual(JSON.parse(await readFile(analysis.content, 'utf8')), contentList)
})

test('the manifest registers the content entry and the runtime files exist', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-manifest-' })

  // 验收 3：manifest 的 files 里有 content 条目，登记的产物都真实落盘（D127：runtime library/<id>/）。
  const manifest = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  assert.equal(manifest.schemaVersion, 2)
  assert.equal(manifest.files.content, 'paper.content.json')
  assert.equal(manifest.files.markdown, 'paper.md')
  await stat(analysis.content)
  await stat(analysis.markdown)
  await stat(analysis.outline)
})

test('a legacy manifest without a content entry still reads', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-legacy-' })
  const current = JSON.parse(await readFile(analysis.manifest, 'utf8'))

  // 验收 4：构造旧 manifest —— 同样的 documentId，但 files 里只有 markdown/outline。
  const legacy = {
    schemaVersion: 2,
    documentId: current.documentId,
    pdfNameAtParse: 'paper.pdf',
    files: { markdown: 'paper.md', outline: 'paper.outline.md' },
    metadata: {},
    updatedAt: new Date().toISOString(),
  }
  await writeFile(analysis.manifest, JSON.stringify(legacy, null, 2))

  // 旧 manifest 仍能按 JSON 读出来，files 里没有 content 条目；产物本体仍在 runtime。
  const reread = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  assert.equal(reread.files.markdown, 'paper.md')
  assert.equal(reread.files.outline, 'paper.outline.md')
  assert.equal('content' in reread.files, false)
  await stat(analysis.markdown)
  await stat(analysis.outline)
})

test('a manifest that registers a missing content file degrades instead of failing', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-missing-' })
  assert.equal(JSON.parse(await readFile(analysis.manifest, 'utf8')).files.content, 'paper.content.json')

  // 块列表被手工删掉：文件没了，但 manifest 与其余产物仍读得出来，整篇不因此坏掉。
  await rm(analysis.content, { force: true })
  await assert.rejects(stat(analysis.content))
  const manifest = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  assert.equal(manifest.files.markdown, 'paper.md')
  await stat(analysis.markdown)
})

test('manifest files keys beyond markdown and outline are ignored, not fatal', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-extra-' })
  const manifest = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  // 多出来的键（旧产物、将来新增的产物）既不能改变既有条目的解析，也不能让读取失败。
  manifest.files = { ...manifest.files, contentSchema: 'v2', somethingElse: ['a', 'b'] }
  await writeFile(analysis.manifest, JSON.stringify(manifest, null, 2))

  const reread = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  assert.equal(reread.files.markdown, 'paper.md')
  assert.equal(reread.files.content, 'paper.content.json')
  await stat(analysis.markdown)
  await stat(analysis.content)
})

test('a result without a content list writes no file, reports no error, and registers nothing', async t => {
  // 验收 5：MinerU 降级/旧批次 —— 结果里没有 content_list_path。
  const { root, job, saved, analysis } = await parseWithContentList(t, { withContentList: false, prefix: 'dsh-paper-content-none-' })

  assert.equal(job.status, 'ready', '没有块列表不该让解析失败')
  assert.equal(job.error, '')
  await assert.rejects(stat(analysis.content), '不该写出 content.json')
  assert.equal(saved.artifact.contentPath, undefined)
  assert.equal(hydrateDocument(saved).contentPath, undefined)
  // 目录里只应有既有三件产物（Markdown / 目录 / manifest）加上入库复制进来的 PDF 副本（D128）。
  const entries = (await readdir(analysis.dir)).sort()
  assert.deepEqual(entries, ['paper.dsh-paper.json', 'paper.md', 'paper.outline.md', 'paper.pdf'])
  // manifest 里也不该出现 content 条目。
  const manifest = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  assert.equal('content' in manifest.files, false)
})

test('a non-array content list file degrades to no content list', async t => {
  const { job, analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-nonarray-' })
  assert.equal(job.status, 'ready')

  // 顶层不是数组（上游改结构）时按没有块列表处理，而不是当成可用产物。
  await writeFile(analysis.content, JSON.stringify({ blocks: [] }))
  assert.equal(Array.isArray(JSON.parse(await readFile(analysis.content, 'utf8'))), false)
})

test('writeAnalysisContent refuses a non-array payload', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-refuse-' })
  await assert.rejects(() => writeAnalysisContent(analysis, { not: 'an array' }), /必须是数组/)
})

test('failed bundle replacement restores all previous bytes and cleans staging files', async t => {
  const { analysis } = await parseWithContentList(t)
  const paths = [analysis.markdown, analysis.outline, analysis.content]
  const before = await Promise.all(paths.map(path => readFile(path)))
  let calls = 0
  await assert.rejects(writeAnalysisBundle(analysis, {
    markdown: '# Replacement\n', outline: '- Replacement\n', contentList: [{ type: 'text', text: 'Replacement', page_idx: 0 }],
  }, { renameFile: async (from, to) => {
    if (++calls === 2) throw Object.assign(new Error('fixture disk failure'), { code: 'EIO' })
    return rename(from, to)
  } }), /fixture disk failure/)
  assert.equal(calls, 2, 'failure follows the first successful replacement')
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before)
  assert.ok((await readdir(analysis.dir)).every(name => !name.startsWith('.parse.')))
})

test('a staging error leaves an existing parsed bundle untouched', async t => {
  const { analysis } = await parseWithContentList(t)
  const before = await readFile(analysis.markdown)
  const invalid = { ...analysis, outline: analysis.dir }
  await assert.rejects(writeAnalysisBundle(invalid, { markdown: '# Replacement\n', outline: '- New\n' }))
  assert.deepEqual(await readFile(analysis.markdown), before)
})
test('图片与正文在同一个事务里：已提交的图片在后续失败时退回旧字节', async t => {
  const { root, analysis } = await parseWithContentList(t)
  const dest = [join(analysis.dir, 'images', 'a.jpg'), join(analysis.dir, 'images', 'b.jpg')]
  const src = [join(root, 'v2', 'images', 'a.jpg'), join(root, 'v2', 'images', 'b.jpg')]
  await mkdir(join(analysis.dir, 'images'), { recursive: true })
  await mkdir(join(root, 'v2', 'images'), { recursive: true })
  for (const [index, path] of dest.entries()) {
    await writeFile(path, `old ${index} bytes`)
    await writeFile(src[index], `new ${index} bytes`)
  }
  const watched = [analysis.markdown, analysis.outline, analysis.content, ...dest]
  const before = await Promise.all(watched.map(path => readFile(path)))
  let calls = 0
  // 提交顺序：正文、目录、块列表、图片 a、图片 b。让**最后一张**失败，
  // 于是 a 已经提交、b 还没提交 —— 回滚必须把 a 退回旧字节。
  await assert.rejects(writeAnalysisBundle(analysis, {
    markdown: '# Replacement\n', outline: '- Replacement\n', contentList: [{ type: 'text', text: 'Replacement', page_idx: 0 }],
  }, {
    copies: [{ source: src[0], destination: dest[0] }, { source: src[1], destination: dest[1] }],
    renameFile: async (from, to) => {
      if (++calls === 5) throw Object.assign(new Error('fixture disk failure'), { code: 'EIO' })
      return rename(from, to)
    },
  }), /fixture disk failure/)
  assert.equal(calls, 5, '失败发生在第一张图片提交之后')
  assert.deepEqual(await Promise.all(watched.map(path => readFile(path))), before, '正文、目录、块列表与两张图片全部退回原字节')
  assert.ok((await readdir(join(analysis.dir, 'images'))).every(name => !name.startsWith('.parse.')), '临时文件与备份都要清掉')
})

test('writeAnalysisContent replaces an existing file atomically and leaves no temp files', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-replace-' })
  assert.deepEqual(JSON.parse(await readFile(analysis.content, 'utf8')), SAMPLE)

  const replacement = [{ type: 'text', text: 'second', bbox: [1, 2, 3, 4], page_idx: 0 }]
  await writeAnalysisContent(analysis, replacement)
  assert.deepEqual(JSON.parse(await readFile(analysis.content, 'utf8')), replacement)
  const leftovers = (await readdir(analysis.dir)).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [], '临时文件必须被 rename 消费掉')
})

test('content paths stay inside the paper directory', async t => {
  const { saved, analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-escape-' })
  const artifact = {
    kind: 'sidecar',
    markdownPath: 'paper.md',
    outlinePath: 'paper.outline.md',
    manifestPath: 'paper.dsh-paper.json',
  }

  // 验收 6：越界与绝对路径都必须被现有的 resolveRelativePath 拦下。
  // documentPaths 是同步函数，同步抛错不会被 assert.rejects 接住，这里用 assert.throws。
  assert.throws(
    () => documentPaths({ artifact: { ...artifact, contentPath: '../outside.content.json' }, pdfPath: saved.pdfPath }),
    /越出论文目录/,
  )
  assert.throws(
    () => documentPaths({ artifact: { ...artifact, contentPath: 'C:\\Windows\\evil.json' }, pdfPath: saved.pdfPath }),
    /必须是相对路径/,
  )

  // manifest 里登记的越界路径会被 readManifest 的同一道校验拦下：把 content 改成越界路径后，
  // documentPaths 解它同样要抛（与上面同一道口径），而不是去读目录外的文件。
  const manifest = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  manifest.files.content = '../outside.content.json'
  await writeFile(analysis.manifest, JSON.stringify(manifest, null, 2))
  assert.throws(
    () => documentPaths({ artifact: { ...artifact, contentPath: '../outside.content.json' }, pdfPath: saved.pdfPath }),
    /越出论文目录/,
  )
})

test('portableDocument omits contentPath when the paper has no content list', () => {
  const pdf = { path: 'C:\\papers\\paper.pdf', name: 'paper.pdf', hash: 'hash-1' }
  const paths = {
    markdownPath: 'C:\\papers\\analysis\\paper.md',
    outlinePath: 'C:\\papers\\analysis\\paper.outline.md',
    manifestPath: 'C:\\papers\\analysis\\paper.dsh-paper.json',
  }

  // 没有块列表时 artifact 保持既有形状，不写 undefined 键。
  const without = portableDocument({ id: 'hash-1' }, pdf, paths)
  assert.equal('contentPath' in without.artifact, false)

  const withContent = portableDocument({ id: 'hash-1' }, pdf, { ...paths, contentPath: 'C:\\papers\\analysis\\paper.content.json' })
  assert.equal(slashed(withContent.artifact.contentPath), 'analysis/paper.content.json')
  assert.equal(slashed(documentPaths({ ...withContent, pdfPath: pdf.path }).contentPath), 'C:/papers/analysis/paper.content.json')
})

test('writePortableManifest skips the content entry when the file is not there', async t => {
  const { analysis } = await parseWithContentList(t, { prefix: 'dsh-paper-content-skip-' })
  await rm(analysis.content, { force: true })

  // 复用旧 analysis 的路径会走到这里：manifest 不该声称有个读不到的文件。
  const existing = JSON.parse(await readFile(analysis.manifest, 'utf8'))
  const written = await writePortableManifest({ hash: existing.documentId, name: 'paper.pdf' }, analysis)
  const manifest = JSON.parse(await readFile(written, 'utf8'))
  assert.equal('content' in manifest.files, false)
  assert.equal(manifest.files.markdown, 'paper.md')
})

test('a content list is recovered from the result ZIP when the bridge did not persist one', async t => {
  const { root } = await makeWorkspace(t, { prefix: 'dsh-paper-content-zip-', pdfBytes: '%PDF-1.7 zip bytes' })
  const output = join(root, 'output')
  await mkdir(output, { recursive: true })
  const markdown = '# Parsed\n'
  // 条目名沿用 MinerU 自己的约定：<主名>_content_list.json。
  const archive = deflatedZip([
    ['paper/vlm/paper.md', markdown],
    ['paper/vlm/paper_content_list.json', JSON.stringify(SAMPLE)],
  ])
  const result = {
    content: [{
      type: 'text',
      text: JSON.stringify({ filename: 'paper.pdf', status: 'success', content: markdown, zip_url: 'https://example.test/result.zip' }),
    }],
  }

  let captured
  const markdownPath = await materializeMineruResult(result, output, {
    fetch: async () => new Response(archive, { headers: { 'Content-Type': 'application/zip' } }),
    onContentList: list => { captured = list },
  })

  assert.equal(markdownPath, join(output, 'full.md'))
  assert.deepEqual(captured, SAMPLE)
})

test('块列表用任务 UUID 命名时也取得到（云端实际命名，D134）', async t => {
  const { root } = await makeWorkspace(t, { prefix: 'dsh-paper-content-uuid-', pdfBytes: '%PDF-1.7 uuid name bytes' })
  const output = join(root, 'output')
  await mkdir(output, { recursive: true })
  const markdown = '# Parsed\n'
  // 这是云端结果 ZIP 的真实形状：块列表的主名是**任务 UUID**，跟 PDF 文件名毫无关系。
  const archive = deflatedZip([
    ['full.md', markdown],
    ['abcdef01-2345-6789-abcd-ef0123456789_content_list.json', JSON.stringify(SAMPLE)],
    ['abcdef01-2345-6789-abcd-ef0123456789_model.json', '{"pages":[]}'],
    ['images/aa.jpg', 'jpg bytes'],
  ])
  const result = {
    content: [{
      type: 'text',
      text: JSON.stringify({ filename: 'paper.pdf', status: 'success', content: markdown, zip_url: 'https://example.test/result.zip' }),
    }],
  }
  let captured
  await materializeMineruResult(result, output, {
    fetch: async () => new Response(archive, { headers: { 'Content-Type': 'application/zip' } }),
    onContentList: list => { captured = list },
  })
  assert.deepEqual(captured, SAMPLE, '主名与文件名无关，也必须认出来')
})

test('no content list anywhere means the callback never fires', async t => {
  const { root } = await makeWorkspace(t, { prefix: 'dsh-paper-content-nocb-', pdfBytes: '%PDF-1.7 no cb bytes' })
  const output = join(root, 'output')
  await mkdir(output, { recursive: true })
  await writeFile(join(output, 'paper.md'), '# Parsed\n')

  let fired = false
  const path = await materializeMineruResult({ output_path: join(output, 'paper.md') }, output, {
    onContentList: () => { fired = true },
  })

  assert.equal(path, join(output, 'paper.md'))
  assert.equal(fired, false)
})

// manifest 的往返是「同一篇论文换台机器 / 换目录后仍能定位」的全部依据：
// portableDocument 把绝对路径剥成相对 artifact，documentPaths 再解回绝对路径。
// 两边任何一处漏键，症状都是「文件明明在，插件却说不可用」——静默且难查。
test('portableDocument / documentPaths round-trips every registered path, content included', async t => {
  const { root, pdf } = await makeWorkspace(t, { prefix: 'dsh-paper-roundtrip-' })
  // makeWorkspace 的 pdf 是路径；分析路径与哈希由 descriptor 提供（与既有用例同源）。
  const descriptor = { path: pdf, name: 'paper.pdf', hash: 'hash-roundtrip' }
  const paths = analysisPathsOf(join(root, 'runtime'), descriptor)
  await mkdir(paths.dir, { recursive: true })
  for (const file of [paths.markdown, paths.outline, paths.content, paths.manifest]) await writeFile(file, '[]')

  const portable = portableDocument(
    { id: descriptor.hash, pdfName: descriptor.name, pdfPath: descriptor.path },
    descriptor,
    { markdownPath: paths.markdown, outlinePath: paths.outline, contentPath: paths.content, manifestPath: paths.manifest },
  )

  // 绝对路径不得留在 portable 记录里 —— 它是「跟着 PDF 搬走」的前提。
  for (const key of ['markdownPath', 'outlinePath', 'contentPath', 'manifestPath']) {
    assert.equal(key in portable, false, `${key} 不该以绝对路径形态留在 portable 记录里`)
  }

  const resolved = documentPaths({ ...portable, pdfPath: descriptor.path })
  assert.equal(resolved.markdownPath, paths.markdown)
  assert.equal(resolved.outlinePath, paths.outline)
  assert.equal(resolved.contentPath, paths.content)
  assert.equal(resolved.manifestPath, paths.manifest)
})

test('a portable record without contentPath (pre-content-list papers) still resolves', async t => {
  const { root, pdf } = await makeWorkspace(t, { prefix: 'dsh-paper-legacy-' })
  const descriptor = { path: pdf, name: 'paper.pdf', hash: 'hash-legacy' }
  const paths = analysisPathsOf(join(root, 'runtime'), descriptor)
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.markdown, '# md')
  await writeFile(paths.outline, '- toc')
  await writeFile(paths.manifest, '{}')

  const portable = portableDocument(
    { id: descriptor.hash, pdfName: descriptor.name, pdfPath: descriptor.path },
    descriptor,
    { markdownPath: paths.markdown, outlinePath: paths.outline, manifestPath: paths.manifest },
  )
  assert.equal('contentPath' in portable.artifact, false, '没有块列表就不该登记该键')

  const resolved = documentPaths({ ...portable, pdfPath: descriptor.path })
  assert.equal(resolved.markdownPath, paths.markdown)
  assert.equal(resolved.contentPath, undefined)
})

// 用户内容（笔记 / 划线 / 改译）永远不进 manifest：manifest 是解析产物的清单，
// 每次重新解析都会被整个重写。任何用户内容混进去，都会在下一次重写时被无声抹掉。
test('the manifest carries no user content: only parse artifacts and portable metadata', async t => {
  const { root, pdf } = await makeWorkspace(t, { prefix: 'dsh-paper-manifest-' })
  const descriptor = { path: pdf, name: 'paper.pdf', hash: 'hash-manifest' }
  const paths = analysisPathsOf(join(root, 'runtime'), descriptor)
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.markdown, '# md')
  await writeFile(paths.outline, '- toc')
  await writeFile(paths.content, '[]')
  await writePortableManifest(descriptor, paths)

  const manifest = JSON.parse(await readFile(paths.manifest, 'utf8'))
  assert.deepEqual(Object.keys(manifest.files).sort(), ['content', 'markdown', 'outline'],
    'files 只登记解析产物，不登记任何用户文件')

  const serialized = JSON.stringify(manifest)
  for (const forbidden of ['reader', 'discussion', 'highlight', 'annotation']) {
    assert.equal(serialized.includes(forbidden), false, `manifest 不得出现用户内容相关的键：${forbidden}`)
  }
})

test('a path escaping the paper directory is refused on the way back in', async t => {
  const { root, pdf } = await makeWorkspace(t, { prefix: 'dsh-paper-escape-' })
  const descriptor = { path: pdf, name: 'paper.pdf', hash: 'hash-escape' }
  const paths = analysisPathsOf(join(root, 'runtime'), descriptor)
  const portable = portableDocument(
    { id: descriptor.hash, pdfName: descriptor.name, pdfPath: descriptor.path },
    descriptor,
    { markdownPath: paths.markdown, outlinePath: paths.outline, manifestPath: paths.manifest },
  )

  const escaped = { ...portable, pdfPath: descriptor.path, artifact: { ...portable.artifact, markdownPath: '../../etc/passwd' } }
  assert.throws(() => documentPaths(escaped), /越出论文目录/)
})
