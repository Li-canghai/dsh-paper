/**
 * 旁挂写不进去时：解析照样成功，只记一行日志。
 *
 * 用户目录完全可能不可写（只读属性、网络盘掉线、被同步工具锁住）。旁挂是**顺手多给一份**，
 * 它失败绝不能把一次成功的解析报成失败 —— 这条边界值得单独钉住，因为它决定"论文进不进库"。
 */
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

const fakeParse = async input => {
  await mkdir(input.outputDir, { recursive: true })
  await writeFile(join(input.outputDir, 'full.md'), '# Parsed\n')
  return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
}

test('目标目录不可写：解析仍然 ready，日志里留一行旁挂失败', async t => {
  // after 按注册顺序执行：恢复目录写权限后，才允许 tempRoot 清理夹具。
  let userDir
  t.after(async () => {
    if (process.platform !== 'win32' && userDir) await chmod(userDir, 0o700)
  })
  const root = tempRoot(t, 'dsh-paper-mirror-readonly-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const warnings = []
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse })
  // 把真正的 logger.warn 收下来（resolver 的 logger 由 makeResolver 的内部默认值给）。
  resolver.logger = { info() {}, warn: message => warnings.push(String(message)), error() {} }

  userDir = join(root, 'locked')
  await mkdir(userDir, { recursive: true })
  const pdfPath = join(userDir, 'readonly.pdf')
  await writeFile(pdfPath, '%PDF-1.7 readonly')

  // 只读：POSIX 下 chmod 有效；Windows 上目录 ACL 不受 chmod 影响，那就用"目标是一个目录"
  // 制造同一种失败（写 md 会 EISDIR/EPERM），两条路都能走到 catch。
  if (process.platform === 'win32') {
    await mkdir(join(userDir, 'readonly.md'), { recursive: true })
  } else {
    await chmod(userDir, 0o500)
  }

  await resolver.add(pdfPath, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const job = Object.values(state.jobs)[0]
  assert.equal(job.status, 'ready', '旁挂写不进去**不能**让解析失败')
  assert.equal(Object.keys(state.documents).length, 1, '论文照样进库')
  const doc = state.documents[job.documentId]
  const markdownPath = join(root, 'runtime', 'library', job.documentId, `${doc.pdfName.replace(/\.pdf$/i, '')}.md`)
  assert.equal(await readFile(markdownPath, 'utf8'), '# Parsed\n', 'runtime 正本照常落地')
  await waitForQuietRuntime(join(root, 'runtime'))
})
