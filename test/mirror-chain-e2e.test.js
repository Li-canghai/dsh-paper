/**
 * 入库**不再**往用户的 PDF 目录写任何东西（用户 2026-10-23 裁定）。
 *
 * 从前 `resolver.add` 会在解析成功后旁挂一份同名 Markdown + 它引用的 `images/`，
 * 本意是"脱离插件也能读"。代价是每进一次文献库，用户自己的项目目录里就多出派生文件，
 * 而那些文件的唯一正本始终躺在 runtime 的 `library/<documentId>/` 里。
 *
 * 现在只有文献库右键「存一份到论文文件夹」才写（`/mirror` 路由，见 mirror-route.test.js）。
 *
 * 🔴 三条路各自钉一遍：单篇、重解析、批量并发 —— 任何一条漏了，用户目录里就会悄悄多出文件，
 * 而这件事**只有看盘才看得见**（宿主不会报错，客户端也不会提示）。
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** 每次解析产出不同的正文，好区分"这一版"与"上一版"。 */
function rotatedParse(counter) {
  return async input => {
    counter.n += 1
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'full.md'), `# 第 ${counter.n} 篇\n\n![i](images/i.jpg)\n`)
    await writeFile(join(input.outputDir, 'images', 'i.jpg'), 'IMG')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
}

test('同一路径换成另一份内容再添加：用户目录原样不动，runtime 里存成两篇', async t => {
  const root = tempRoot(t, 'dsh-paper-clash-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const counter = { n: 0 }
  const resolver = makeResolver(repository, {}, { sdkParse: rotatedParse(counter) })
  const papers = join(root, 'papers')
  await mkdir(papers, { recursive: true })
  const pdf = join(papers, 'attention.pdf')
  await writeFile(pdf, '%PDF-1.7 version one')
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  assert.deepEqual(await readdir(papers), ['attention.pdf'], '入库不该在用户目录里留 Markdown')

  // 用户把同一路径换成另一份内容（改名不改位置是常态）。
  await writeFile(pdf, '%PDF-1.7 version two')
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  assert.deepEqual(await readdir(papers), ['attention.pdf'], '第二次入库同样一个文件都不多')
  // 两份内容 = 两篇论文（sha256 不同），各自在 runtime 里有一份正本。
  const documents = Object.values((await repository.snapshot()).documents)
  assert.equal(documents.length, 2)
  for (const document of documents) {
    const assets = join(root, 'runtime', 'library', document.id)
    const body = await readFile(join(assets, 'attention.md'), 'utf8')
    assert.match(body, /^# 第 \d 篇\n/, 'runtime 里那两份各自是完整正文')
  }
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('重解析不写回用户目录（用户裁定），但 runtime 里那份照常更新', async t => {
  const root = tempRoot(t, 'dsh-paper-reparse-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const counter = { n: 0 }
  const resolver = makeResolver(repository, {}, { sdkParse: rotatedParse(counter) })
  const papers = join(root, 'papers')
  await mkdir(papers, { recursive: true })
  const pdf = join(papers, 'paper.pdf')
  await writeFile(pdf, '%PDF-1.7 x')
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  assert.deepEqual(await readdir(papers), ['paper.pdf'])

  const id = Object.keys((await repository.snapshot()).documents)[0]
  await resolver.reparse(id, 'session-1')
  await resolver.queue

  assert.deepEqual(await readdir(papers), ['paper.pdf'], '重解析不该往用户目录写任何东西')
  const assets = join(root, 'runtime', 'library', id)
  assert.equal(await readFile(join(assets, 'paper.md'), 'utf8'), '# 第 2 篇\n\n![i](images/i.jpg)\n', 'runtime 正本照常更新')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('批量添加：每一篇都只写自己的 runtime 目录，用户目录一个文件都不多', async t => {
  const root = tempRoot(t, 'dsh-paper-batch-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const counter = { n: 0 }
  const resolver = makeResolver(repository, {}, { sdkParse: rotatedParse(counter), maxConcurrent: 4 })
  const dirs = ['a', 'b', 'c'].map(name => join(root, 'batch', name))
  const paths = []
  for (const [index, dir] of dirs.entries()) {
    await mkdir(dir, { recursive: true })
    const path = join(dir, `paper-${index}.pdf`)
    await writeFile(path, `%PDF-1.7 paper-${index}`)
    paths.push(path)
  }
  // 与 /scan 同一条路：并发入队 + 批末统一 compact。
  await Promise.all(paths.map(path => resolver.add(path, 'session-1', { deferCompaction: true })))
  await resolver.queue
  for (const [index, dir] of dirs.entries()) {
    assert.deepEqual(await readdir(dir), [`paper-${index}.pdf`], `${dir} 里只该有 PDF 自己`)
  }
  assert.equal(Object.keys((await repository.snapshot()).documents).length, 3)
  await waitForQuietRuntime(join(root, 'runtime'))
})
