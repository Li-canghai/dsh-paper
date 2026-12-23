/**
 * 入库这条路**不碰**用户目录（用户 2026-10-23 裁定）。
 *
 * 从前 `resolver.add` 会在解析成功后把结果旁挂到用户的 PDF 目录旁边；现在那条自动写入
 * 已经删除，手动入口是文献库右键「存一份到论文文件夹」（`/mirror` 路由，见 mirror-route.test.js）。
 *
 * 这个文件钉住的是"入库确实一个字节都没往那儿写"，包括几条最容易漏的边路：
 * 走复用（第二次添加同一份 PDF）、以及用户目录里**恰好有一个同名目录**占着入口时
 * 也照样什么都不发生（旧行为下这里会触发旁挂失败 + 一行日志）。
 */
import assert from 'node:assert/strict'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** 一次假的 MinerU 解析：把 Markdown 与一张图写进输出目录，回 MCP 风格的结果。 */
function fakeParse(markdown = '# Parsed\n\n![fig](images/fig.jpg)\n') {
  return async input => {
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'images', 'fig.jpg'), 'IMAGE-BYTES')
    await writeFile(join(input.outputDir, 'full.md'), markdown)
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
}

async function seedUserDir(t, root) {
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'attention.pdf')
  await writeFile(pdfPath, '%PDF-1.7 attention')
  return { userDir, pdfPath }
}

test('add()：解析成功后用户目录原样不动，产物只在 runtime 里', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-resolver-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  const { userDir, pdfPath } = await seedUserDir(t, root)

  const result = await resolver.add(pdfPath, 'session-1')
  assert.equal(typeof result.job.id, 'string')
  await resolver.queue

  assert.deepEqual(await readdir(userDir), ['attention.pdf'], '入库不该在用户目录里生成 Markdown 或 images/')
  // 正本在 runtime：正文与图都在这一篇自己的目录里。
  const documentId = Object.keys((await repository.snapshot()).documents)[0]
  const assets = join(root, 'runtime', 'library', documentId)
  assert.equal(await readFile(join(assets, 'attention.md'), 'utf8'), '# Parsed\n\n![fig](images/fig.jpg)\n')
  assert.equal(await readFile(join(assets, 'images', 'fig.jpg'), 'utf8'), 'IMAGE-BYTES')

  // 任务记录里仍然留着源目录：它是「这篇当初在用户工作区哪个文件夹」的唯一记录，
  // 手动「存一份到论文文件夹」与源目录绑定都靠它，跟写不写盘是两件事。
  const state = await repository.snapshot()
  assert.equal(state.jobs[result.job.id].sourceDir, userDir)
  assert.equal(state.jobs[result.job.id].status, 'ready')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('复用已有结果（第二次添加同一份 PDF）：同样不写用户目录', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-reuse-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  const { userDir, pdfPath } = await seedUserDir(t, root)

  await resolver.add(pdfPath, 'session-1')
  await resolver.queue
  // 第二次添加：换一个目录放同一份内容，命中的是同一个 documentId（sha256），走复用分支。
  const otherDir = join(root, 'second-copy')
  await mkdir(otherDir, { recursive: true })
  const second = join(otherDir, 'attention.pdf')
  await copyFile(pdfPath, second)
  await resolver.add(second, 'session-1')
  await resolver.queue

  assert.deepEqual(await readdir(otherDir), ['attention.pdf'], '复用分支也不该写用户目录')
  assert.deepEqual(await readdir(userDir), ['attention.pdf'])
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('reparse 不写用户目录：重解析只覆盖 runtime 那份（用户裁定）', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-reparse-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  const { userDir, pdfPath } = await seedUserDir(t, root)

  await resolver.add(pdfPath, 'session-1')
  await resolver.queue
  const documentId = Object.keys((await repository.snapshot()).documents)[0]

  await resolver.reparse(documentId, 'session-1')
  await resolver.queue

  assert.deepEqual(await readdir(userDir), ['attention.pdf'], '重解析不该往用户目录写任何东西')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('用户目录里有个同名 attention.md 目录占着入口：入库照样成功，且不碰它', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-blocked-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  const warnings = []
  resolver.logger = { info() {}, warn: message => warnings.push(String(message)), error() {} }
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'attention.pdf')
  await writeFile(pdfPath, '%PDF-1.7 blocked')
  // 用户自己的目录里已经有一个**叫 attention.md 的目录**。旧行为下这里会撞上旁挂落点、
  // 写失败再记一行日志；现在入库根本不往这儿写，于是它必须原封不动地留着。
  await mkdir(join(userDir, 'attention.md'), { recursive: true })

  await resolver.add(pdfPath, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const job = Object.values(state.jobs)[0]
  assert.equal(job.status, 'ready')
  assert.equal(Object.keys(state.documents).length, 1, '论文照样进库')
  assert.deepEqual((await readdir(userDir)).sort(), ['attention.md', 'attention.pdf'], '用户目录一个字节都不该被改')
  assert.equal(warnings.filter(line => line.includes('旁挂')).length, 0, '不写就不该有旁挂日志')
  await waitForQuietRuntime(join(root, 'runtime'))
})
