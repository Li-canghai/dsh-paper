/**
 * P8 验收（D127/D128）：存储根搬到 runtime，PDF 也复制一份进去。
 *
 * 这一组用例是**用户逐条可验**的那几条的机器版：
 *   1. 用户论文目录里不再多出 `analysis/`；
 *   2. runtime 的 `library/<哈希>/` 里有 PDF 与全部资产；
 *   3. 把原 PDF 移走 / 改名 / 删掉 → 已入库那一篇照常打开、照常拿得到页面图；
 *   4. 同一篇重复入库 → 不重复拷贝、不新增条目；
 *   5. 旧位置遗留的 `analysis/` 不再被识别（D127 的裁定，不是 bug）。
 */
import assert from 'node:assert/strict'
import { access, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { hashFile } from '../lib/documents.js'
import { hydrateDocument } from '../lib/portable.js'
import { isSafeSegment, pageImageCacheDirOf, scratchDocumentDir, storePathsOf } from '../lib/store-paths.js'
import { makeResolver, makeWorkspace, tempRoot } from './helpers.mjs'

const exists = async path => access(path).then(() => true, () => false)

/** 一次成功的解析：桩在 output_dir 写 Markdown（+ 可选块列表）。 */
function parsedStub({ markdown = '# Parsed\nbody\n', contentList } = {}) {
  return async ({ arguments: input }) => {
    await mkdir(join(input.output_dir, 'images'), { recursive: true })
    await writeFile(join(input.output_dir, 'full.md'), markdown)
    if (!Array.isArray(contentList)) return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
    const contentPath = join(input.output_dir, 'paper_content_list.json')
    await writeFile(contentPath, JSON.stringify(contentList))
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir, content_list_path: contentPath }) }] }
  }
}

test('a parse writes everything into the runtime and never creates analysis/ beside the PDF', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-p8-root-', pdfBytes: '%PDF-1.7 p8 root bytes' })
  const resolver = makeResolver(repository, parsedStub())
  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const documentId = Object.keys(state.documents)[0]
  const paths = storePathsOf(repository.root, { id: documentId, pdfName: 'paper.pdf' })

  // 验收 3：runtime 的 library/<哈希>/ 里有 PDF 与全部资产。
  for (const [label, path] of [['PDF 副本', paths.pdf], ['Markdown', paths.markdown], ['目录', paths.outline], ['manifest', paths.manifest]]) {
    assert.equal(await exists(path), true, `${label} 应当落在 runtime 里：${path}`)
  }
  assert.equal(await readFile(paths.markdown, 'utf8'), '# Parsed\nbody\n')
  assert.equal((await stat(paths.pdf)).size > 0, true)

  // 验收 1：用户论文目录里不再多出 analysis/。
  assert.equal(await exists(join(root, 'analysis')), false, '论文目录里不该再出现 analysis/')

  // 记录指向 runtime 副本（D128），产物与其同目录。
  const stored = state.documents[documentId]
  assert.equal(stored.pdfPath, paths.pdf)
  assert.equal(hydrateDocument(stored).markdownPath, paths.markdown)
  // artifact 相对 pdfPath 所在目录存 ⇒ 纯文件名。
  assert.equal(stored.artifact.markdownPath, 'paper.md')
  assert.equal(stored.artifact.contentPath, undefined, '没有块列表就不登记 contentPath')
})

test('re-adding the same PDF copies nothing new and creates no second record', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-p8-idem-', pdfBytes: '%PDF-1.7 p8 idempotent bytes' })
  let calls = 0
  const resolver = makeResolver(repository, async input => { calls += 1; return parsedStub()(input) })
  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const documentId = Object.keys(state.documents)[0]
  const paths = storePathsOf(repository.root, { id: documentId, pdfName: 'paper.pdf' })
  const before = await stat(paths.pdf)
  const filesBefore = (await readdir(paths.dir)).sort()

  // 验收 4：同一篇重复入库 → 走复用链，不调 MinerU、不重复拷贝（Q2-A 幂等）。
  const again = await resolver.add(pdf, 'session-1')
  assert.equal(calls, 1, '同一内容重复入库不得再调一次解析')
  assert.equal(again.document.id, documentId)
  const after = await stat(paths.pdf)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs, '副本没有被重写（mtime 不变即证明没重拷）')
  assert.deepEqual((await readdir(paths.dir)).sort(), filesBefore)
  assert.equal(Object.keys((await repository.snapshot()).documents).length, 1, '不新增条目')
})

test('after the original PDF is deleted, the paper still opens and still has its assets', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-p8-detach-', pdfBytes: '%PDF-1.7 p8 detach bytes' })
  const resolver = makeResolver(repository, parsedStub({
    contentList: [
      { type: 'text', text: 'Title', text_level: 1, page_idx: 0, bbox: [0, 0, 100, 20] },
      { type: 'text', text: 'Body text', page_idx: 0, bbox: [0, 30, 100, 60] },
      { type: 'image', img_path: 'images/fig.png', bbox: [10, 20, 30, 40], page_idx: 1 },
    ],
  }))
  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const documentId = Object.keys(state.documents)[0]
  const stored = hydrateDocument(state.documents[documentId])
  assert.equal(await exists(stored.markdownPath), true)
  assert.equal(await exists(stored.contentPath), true)

  // 验收 3：把原 PDF **删掉**（最狠的一种"原文件不在了"），库照常自包含。
  await rm(pdf)
  assert.equal(await exists(pdf), false)

  // 重解析读的是 runtime 副本 —— 原文件缺失不影响它。
  const reparsed = await resolver.reparse(documentId, 'session-1')
  assert.equal(reparsed.job.status, 'queued')
  await resolver.queue
  const afterReparse = await repository.snapshot()
  assert.equal(afterReparse.jobs[reparsed.job.id].status, 'ready', afterReparse.jobs[reparsed.job.id].error)
  assert.equal(afterReparse.jobs[reparsed.job.id].pdfPath.startsWith(join(root, 'runtime', 'library')), true,
    '任务记录里的 pdfPath 也应当是 runtime 副本')
  assert.equal(await readFile(stored.markdownPath, 'utf8'), '# Parsed\nbody\n')
})

test('a leftover analysis/ beside the PDF is ignored rather than reused', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-p8-legacy-', pdfBytes: '%PDF-1.7 p8 legacy bytes' })
  // 旧位置（PDF 旁）摆一份看着很完整的解析结果 —— D127 之后它**不再被识别**。
  const legacyDir = join(root, 'analysis')
  await mkdir(legacyDir, { recursive: true })
  await writeFile(join(legacyDir, 'paper.md'), '# Legacy result\n')
  await writeFile(join(legacyDir, 'paper.outline.md'), '- Legacy outline\n')
  const documentId = await hashFile(pdf)
  await writeFile(join(legacyDir, 'paper.dsh-paper.json'), JSON.stringify({
    schemaVersion: 2,
    documentId,
    pdfNameAtParse: 'paper.pdf',
    files: { markdown: 'paper.md', outline: 'paper.outline.md' },
    metadata: {},
    updatedAt: new Date().toISOString(),
  }, null, 2))

  let calls = 0
  const resolver = makeResolver(repository, async input => { calls += 1; return parsedStub()(input) })
  const result = await resolver.add(pdf, 'session-1')
  await resolver.queue

  // 验收 5：旧 analysis/ **不被复用**（插件重新解析），也不是报错；它原样留在用户目录里。
  assert.equal(calls, 1, '旧位置的 analysis/ 不该被当成已有结果复用')
  assert.equal(result.job !== undefined || result.document !== undefined, true)
  assert.equal(await readFile(join(legacyDir, 'paper.md'), 'utf8'), '# Legacy result\n', '插件不删旧产物')
  const state = await repository.snapshot()
  const stored = hydrateDocument(state.documents[Object.keys(state.documents)[0]])
  assert.equal(stored.markdownPath.startsWith(join(root, 'runtime', 'library')), true)
  assert.notEqual(stored.markdownPath, join(legacyDir, 'paper.md'))
})

test('a renamed PDF that moved elsewhere still resolves to the same paper and its runtime copy', async t => {
  const root = tempRoot(t, 'dsh-paper-p8-move-')
  const originalDir = join(root, 'original')
  await mkdir(originalDir, { recursive: true })
  const pdf = join(originalDir, 'paper.pdf')
  await writeFile(pdf, '%PDF-1.7 p8 move bytes')
  const repository = new (await import('../lib/storage.js')).PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, parsedStub({ markdown: '# Moved\n' }))
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const documentId = (await hashFile(pdf))

  // 原文件搬到别处并改名：内容哈希不变 ⇒ 还是同一篇；产物仍在原处的 runtime 目录里。
  const movedDir = join(root, 'moved')
  await mkdir(movedDir, { recursive: true })
  const renamed = join(movedDir, 'renamed.pdf')
  await rename(pdf, renamed)
  await rm(originalDir, { recursive: true, force: true })

  const again = await resolver.add(renamed, 'session-1')
  assert.equal(again.document.id, documentId, '内容相同就是同一篇（键是哈希）')
  const paths = storePathsOf(repository.root, { id: documentId, pdfName: 'paper.pdf' })
  assert.equal(await exists(paths.markdown), true)
  assert.equal(await readFile(paths.markdown, 'utf8'), '# Moved\n')
})

test('D127 之前的旧记录重解析:先补 runtime 副本,产物落 runtime 并把记录迁移过去', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-p12-legacy-', pdfBytes: '%PDF-1.7 p12 legacy bytes' })
  const resolver = makeResolver(repository, parsedStub({ markdown: '# Reparsed\nbody\n' }))
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const documentId = Object.keys((await repository.snapshot()).documents)[0]
  const paths = storePathsOf(repository.root, { id: documentId, pdfName: 'paper.pdf' })

  // 把它改回 D127 之前的样子：pdfPath 指用户论文目录、artifact 相对那个目录。
  const legacyDir = join(dirname(pdf), 'analysis')
  await mkdir(legacyDir, { recursive: true })
  for (const file of ['paper.md', 'paper.outline.md', 'paper.dsh-paper.json']) await copyFile(join(paths.dir, file), join(legacyDir, file))
  const before = await repository.snapshot()
  await repository.saveDocument({
    ...before.documents[documentId],
    pdfPath: pdf,
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: 'analysis/paper.md',
      outlinePath: 'analysis/paper.outline.md',
      manifestPath: 'analysis/paper.dsh-paper.json',
    },
  })

  const reparsed = await resolver.reparse(documentId, 'session-1')
  await resolver.queue
  const after = await repository.snapshot()
  assert.equal(after.jobs[reparsed.job.id].status, 'ready', after.jobs[reparsed.job.id].error)
  assert.equal(after.jobs[reparsed.job.id].pdfPath.startsWith(join(root, 'runtime', 'library')), true, '重解析用 runtime 副本')
  assert.equal(after.documents[documentId].pdfPath.startsWith(join(root, 'runtime', 'library')), true, '旧记录迁到 runtime 布局')
  assert.equal(await exists(join(paths.dir, 'paper.md')), true, '产物落回 runtime')
})

// ---------------------------------------------------------------------------
// 路径所有者的自守：这些函数的返回值会直接喂给 readFile / rm。
// 调用方有没有校验是调用方的事，本模块必须自己拒绝「会越出目标目录」的段落。

const SAFE_ROOT = 'C:\\runtime'
const HASH = 'a'.repeat(64)

test('storePathsOf 拒绝会把 join 带出 library/ 的 id 与主名', () => {
  // 合法输入的输出一个字都不变。
  assert.equal(storePathsOf(SAFE_ROOT, { id: HASH, pdfName: 'paper.pdf' }).dir, join(SAFE_ROOT, 'library', HASH))

  for (const id of ['..', '.', 'a/../../etc', 'a\\..\\..\\etc', 'C:\\Windows', 'nul\u0000x', '']) {
    assert.equal(storePathsOf(SAFE_ROOT, { id, pdfName: 'paper.pdf' }), undefined, 'id ' + JSON.stringify(id) + ' 不该产出路径')
  }
  for (const pdfName of ['..\\..\\evil.pdf', 'a/b.pdf', 'C:\\evil.pdf']) {
    assert.equal(storePathsOf(SAFE_ROOT, { id: HASH, pdfName }), undefined, '主名 ' + JSON.stringify(pdfName) + ' 不该产出路径')
  }

  // 挡的是「越界」，不是「不像哈希」：旧记录里非哈希形状的 id 照旧可用。
  assert.equal(storePathsOf(SAFE_ROOT, { id: 'doc-cancel-1', pdfName: 'paper.pdf' }).dir, join(SAFE_ROOT, 'library', 'doc-cancel-1'))
  // 主名缺失沿用 'document' 兜底，不算非法。
  assert.equal(storePathsOf(SAFE_ROOT, { id: HASH }).pdf, join(SAFE_ROOT, 'library', HASH, 'document.pdf'))
})

test('页面图缓存与解析 scratch 用的是同一条判据', () => {
  assert.equal(pageImageCacheDirOf(SAFE_ROOT, HASH), join(SAFE_ROOT, 'page-images', 'pages', HASH))
  assert.equal(pageImageCacheDirOf(SAFE_ROOT, '..'), undefined)
  assert.equal(pageImageCacheDirOf(SAFE_ROOT, 'a/../..'), undefined)
  assert.equal(pageImageCacheDirOf(SAFE_ROOT, ''), undefined)
  assert.equal(scratchDocumentDir(SAFE_ROOT, HASH), join(SAFE_ROOT, 'documents', HASH))
  assert.equal(scratchDocumentDir(SAFE_ROOT, '..'), undefined)
  assert.equal(scratchDocumentDir(SAFE_ROOT, ''), undefined)
  // 真实论文主名必须照旧通过（空格、点、连字符、中文都在用）。
  assert.equal(isSafeSegment('Ashish Rana et al. - Memory. 2025'), true)
  assert.equal(isSafeSegment('注意力机制 - 2024'), true)
  assert.equal(isSafeSegment('..'), false)
})
