/**
 * 重试链路**同样不写**用户目录（用户 2026-10-23 裁定）。
 *
 * 这里原来钉的是相反的事：重试那次照样要把 md + images 旁挂到用户目录，所以 retry 必须把
 * `job.sourceDir` 原样带下去（`job.pdfPath` 早已是 runtime 里的副本，照它现算会算到 runtime 内）。
 * 现在自动旁挂整个删掉了，于是**这条继承也不再需要验证写入** ——
 * 但 `sourceDir` 本身还得继承：它是手动「存一份到论文文件夹」的目标目录。
 *
 * 所以这里改成两条：重试成功后用户目录一个文件不多；老记录（没有 sourceDir）重试照常成功。
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

test('第一次失败 → 重试成功：用户目录不动，runtime 里落下正本', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-retry-')
  const repository = new PaperRepository(join(root, 'runtime'))
  let attempt = 0
  const resolver = makeResolver(repository, {}, {
    sdkParse: async input => {
      attempt += 1
      // 头两次是 vlm + pipeline，都失败；重试的第一次（第 3 次调用）才成功。
      if (attempt <= 2) throw new Error('远端就挂了')
      await mkdir(join(input.outputDir, 'images'), { recursive: true })
      await writeFile(join(input.outputDir, 'images', 'fig.jpg'), 'IMG')
      await writeFile(join(input.outputDir, 'full.md'), '# Retried\n\n![f](images/fig.jpg)\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
    },
  })
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'retry.pdf')
  await writeFile(pdfPath, '%PDF-1.7 retry')

  const { job } = await resolver.add(pdfPath, 'session-1')
  await resolver.queue
  assert.equal((await repository.snapshot()).jobs[job.id].status, 'failed')
  assert.deepEqual(await readdir(userDir), ['retry.pdf'], '解析失败时用户目录里什么都不该多出来')

  await resolver.retry(job.id)
  await resolver.queue
  const state = await repository.snapshot()
  const retried = Object.values(state.jobs).find(entry => entry.id !== job.id)
  assert.equal(retried.status, 'ready', '重试该成功')

  assert.deepEqual(await readdir(userDir), ['retry.pdf'], '重试成功也不往用户目录写')
  // runtime 里只有正常资产。
  const assets = join(root, 'runtime', 'library', retried.documentId)
  const names = (await readdir(assets)).filter(name => name.endsWith('.md')).sort()
  assert.deepEqual(names, ['retry.md', 'retry.outline.md'], `runtime 里只该有这两种 md，实际：${names.join(', ')}`)
  // sourceDir 仍要继承 —— 手动「存一份到论文文件夹」的目标目录靠它。
  const document = Object.values(state.documents).find(entry => entry.id === retried.documentId)
  assert.equal(document?.sourceDir, userDir, '源目录记录必须跨重试保留')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('老任务记录没有 sourceDir：重试照常解析（不报错）', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-retry-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = makeResolver(repository, {}, {
    sdkParse: async input => {
      await mkdir(input.outputDir, { recursive: true })
      await writeFile(join(input.outputDir, 'full.md'), '# Old\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
    },
  })
  const userDir = join(root, 'my-papers')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'legacy.pdf')
  await writeFile(pdfPath, '%PDF-1.7 legacy')

  await resolver.add(pdfPath, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  const job = Object.values(state.jobs).find(entry => entry.status === 'ready')
  assert.ok(job, '第一次该成功（这条只管重试的写法）')
  // 手工把那条已成功的任务改成"可重试"，并抹掉 sourceDir —— 模拟 D128/D156 之前留下的老记录。
  await repository.update(current => {
    const entry = current.jobs[job.id]
    entry.status = 'failed'
    entry.error = '老记录'
    delete entry.sourceDir
  })

  await resolver.retry(job.id)
  await resolver.queue
  const retried = Object.values((await repository.snapshot()).jobs).find(entry => entry.id !== job.id)
  assert.equal(retried.status, 'ready')
  assert.deepEqual(await readdir(userDir), ['legacy.pdf'], '没有源目录也照常，且不写用户目录')
  await waitForQuietRuntime(join(root, 'runtime'))
})
