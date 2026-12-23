/**
 * 旁挂导出（mirror-export）的磁盘语义。
 *
 * 这一份只碰用户自己的目录，所以用例全部落在**真盘**上：临时树里放一份"runtime 正本"，
 * 再指一个"用户 PDF 目录"，逐条验证首次写入、逐字节相同跳过、覆盖前备份、越界拒绝、
 * 以及"源目录本身就是 runtime"时什么都不写。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { backupPathOf, mirrorMarkdown, mirrorParseResult, mirrorStamp } from '../lib/mirror-export.js'
import { tempRoot } from './helpers.mjs'

const MARKDOWN = '# Title\n\n![fig](images/abc.jpg)\n'

/** 一棵"runtime 正本"树：markdown + images/abc.jpg。 */
async function seedSource(root) {
  const sourceDir = join(root, 'runtime', 'library', 'hash-1')
  await mkdir(join(sourceDir, 'images'), { recursive: true })
  await writeFile(join(sourceDir, 'paper.md'), MARKDOWN)
  await writeFile(join(sourceDir, 'images', 'abc.jpg'), 'JPEG-BYTES')
  return { sourceDir, markdownPath: join(sourceDir, 'paper.md') }
}

// 🔴 F40：同一秒内的两次导出不能互相覆盖掉用户的**唯一备份**。
//
// 实测的伤害：两个请求都读到用户手写的 paper.md、都选中同一个备份名；第一个 rename 成功
// 之后，第二个要么把刚备份出来的用户原文覆盖掉，要么在 rename 上 ENOENT 抛错 ——
// 最终目标与备份里都没有用户原文，而请求报的是成功。
test('F40 同一秒内两次导出，用户原文仍留在一份备份里', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-race-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })
  const userText = '# 我自己写的笔记\n\n这一行只存在于用户目录里。\n'
  const targetPath = join(target, 'paper.md')
  await writeFile(targetPath, userText)

  const now = new Date('2026-10-25T10:00:00')
  const results = await Promise.all([
    mirrorMarkdown({ markdownPath, targetRoot: target, stem: 'paper', now }),
    mirrorMarkdown({ markdownPath, targetRoot: target, stem: 'paper', now }),
  ])
  assert.equal(results.length, 2, '两次导出都要成功（旧实现的第二次会在 rename 上 ENOENT）')

  const backups = (await readdir(target)).filter(name => name.includes('.bak-'))
  assert.ok(backups.length >= 1, '至少留下一份备份')
  let preserved = 0
  for (const name of backups) {
    if (await readFile(join(target, name), 'utf8') === userText) preserved += 1
  }
  assert.equal(preserved >= 1, true, '用户原文必须还留在一份备份里')
  assert.equal(await readFile(targetPath, 'utf8'), MARKDOWN, '目标文件是这次导出的正文')
})

test('首次旁挂：目标目录出现同名 md 与它引用的图片', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })

  const result = await mirrorParseResult({
    markdownPath, sourceName: 'attention.pdf',
    sourceDir: target,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, true)
  assert.equal(await readFile(join(target, 'attention.md'), 'utf8'), MARKDOWN)
  assert.equal(await readFile(join(target, 'images', 'abc.jpg'), 'utf8'), 'JPEG-BYTES')
  assert.deepEqual(result.images, ['images/abc.jpg'])
  assert.equal(result.backup, '', '首次写入没有可备份的旧文件')
})

test('内容逐字节相同时不写、也不留备份', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'attention.md'), MARKDOWN)
  await mkdir(join(target, 'images'), { recursive: true })
  await writeFile(join(target, 'images', 'abc.jpg'), 'JPEG-BYTES')

  const result = await mirrorParseResult({
    markdownPath, sourceName: 'attention.pdf',
    sourceDir: target,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, false)
  assert.equal(result.reason, 'unchanged')
  assert.deepEqual(result.images, [], '图都在，没有要补的')
  const names = await readdir(target)
  assert.deepEqual(names.sort(), ['attention.md', 'images'], '相同内容不该产生任何备份文件')
})

test('正文相同但图片被删掉了：照旧把图补回来（手工删过 images 是常态）', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })
  // 正文与 runtime 里那份逐字节相同，但目录里那张图没了。
  await writeFile(join(target, 'attention.md'), MARKDOWN)

  const result = await mirrorParseResult({
    markdownPath, sourceName: 'attention.pdf',
    sourceDir: target,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, true, '补了图就算动过这个目录')
  assert.deepEqual(result.images, ['images/abc.jpg'])
  assert.equal(await readFile(join(target, 'images', 'abc.jpg'), 'utf8'), 'JPEG-BYTES')
  assert.equal(result.backup, '', '正文没变，不该有备份')
  assert.equal(await readFile(join(target, 'attention.md'), 'utf8'), MARKDOWN)
})

test('内容不同：旧 md 先改名备份，再写新的', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, 'attention.md'), '# 旧正文\n')

  const now = new Date('2026-10-10T14:30:05')
  const result = await mirrorParseResult({
    markdownPath, sourceName: 'attention.pdf',
    sourceDir: target,
    runtimeRoot: join(root, 'runtime'),
    now,
  })

  assert.equal(result.mirrored, true)
  assert.equal(result.backup, join(target, 'attention.bak-20261010-143005.md'))
  assert.equal(await readFile(result.backup, 'utf8'), '# 旧正文\n')
  assert.equal(await readFile(join(target, 'attention.md'), 'utf8'), MARKDOWN)
})

test('同一秒内连备两次：第二份备份自动加序号，不覆盖第一份', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })
  const now = new Date('2026-10-10T14:30:05')

  await writeFile(join(target, 'attention.md'), '# 第一版\n')
  const first = await mirrorParseResult({ markdownPath, sourceName: 'attention.pdf', sourceDir: target, runtimeRoot: join(root, 'runtime'), now })
  // 第二次：把目标改回"不同内容"，同一个时钟再走一遍。
  await writeFile(join(target, 'attention.md'), '# 换过的手改版\n')
  const second = await mirrorParseResult({ markdownPath, sourceName: 'attention.pdf', sourceDir: target, runtimeRoot: join(root, 'runtime'), now })

  assert.notEqual(second.backup, first.backup)
  assert.equal(await readFile(first.backup, 'utf8'), '# 第一版\n')
  assert.equal(await readFile(second.backup, 'utf8'), '# 换过的手改版\n')
})

test('源目录在插件 runtime 之内：一律不写（工具下载件不该长出一份 md）', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const downloads = join(root, 'runtime', 'pdf-analysis-downloads')
  await mkdir(downloads, { recursive: true })

  const result = await mirrorParseResult({
    markdownPath, sourceName: 'downloads.pdf',
    sourceDir: downloads,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, false)
  assert.equal(result.reason, 'inside-runtime')
  assert.deepEqual(await readdir(downloads), [])
})

test('缺 sourceDir / 相对路径：静默跳过（不猜目录），原因单独报出来', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  for (const sourceDir of ['', '   ', 'papers', null, undefined]) {
    const result = await mirrorParseResult({ markdownPath, sourceName: 'attention.pdf', sourceDir, runtimeRoot: join(root, 'runtime') })
    assert.equal(result.mirrored, false)
    // 与「解析还没产出」「记录里缺原件名」分开：界面据此说不同的话，
    // 糊成一个 incomplete 时用户只会看到「产物不完整」—— 对这两种都是误导。
    assert.equal(result.reason, 'invalid-source-dir')
  }
})

test('缺原件名：报 no-source-name，不退回记录里的 pdfName 去猜', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const sourceDir = join(root, 'papers')
  await mkdir(sourceDir, { recursive: true })
  for (const sourceName of ['', '   ', null, undefined]) {
    const result = await mirrorParseResult({ markdownPath, sourceName, sourceDir, runtimeRoot: join(root, 'runtime') })
    assert.equal(result.mirrored, false)
    assert.equal(result.reason, 'no-source-name')
  }
  assert.deepEqual(await readdir(sourceDir), [], '一次都没写')
})

test('图片缺失：正文照原样给，缺的那张记进 missing，别的图照常带出去', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const sourceDir = join(root, 'runtime', 'library', 'hash-2')
  await mkdir(join(sourceDir, 'images'), { recursive: true })
  const markdown = '# T\n\n![a](images/a.jpg)\n\n![b](images/b.jpg)\n'
  await writeFile(join(sourceDir, 'paper.md'), markdown)
  await writeFile(join(sourceDir, 'images', 'b.jpg'), 'B')
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })

  const result = await mirrorParseResult({
    markdownPath: join(sourceDir, 'paper.md'), sourceName: 'p.pdf',
    sourceDir: target,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, true)
  assert.deepEqual(result.images, ['images/b.jpg'])
  assert.deepEqual(result.missing, ['images/a.jpg'])
  assert.equal(await readFile(join(target, 'p.md'), 'utf8'), markdown, '缺图不删引用')
})

test('目录穿越：images/../escape.jpg 不写出目标目录', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const sourceDir = join(root, 'runtime', 'library', 'hash-3')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(root, 'runtime', 'escape.jpg'), 'OUTSIDE')
  await writeFile(join(sourceDir, 'paper.md'), '# T\n\n![x](../escape.jpg)\n')
  const target = join(root, 'papers')
  await mkdir(target, { recursive: true })

  const result = await mirrorParseResult({
    markdownPath: join(sourceDir, 'paper.md'), sourceName: 'p.pdf',
    sourceDir: target,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.deepEqual(result.images, [])
  assert.deepEqual(await readdir(target), ['p.md'])
})

test('mirrorMarkdown 是两条路共用的落盘核心；mirrorStamp / backupPathOf 的形状可断言', async t => {
  const root = tempRoot(t, 'dsh-paper-mirror-')
  const { markdownPath } = await seedSource(root)
  const target = join(root, 'direct')
  await mkdir(target, { recursive: true })

  const result = await mirrorMarkdown({ markdownPath, targetRoot: target, stem: 'attention' })
  assert.equal(result.markdown, join(target, 'attention.md'))
  assert.equal(result.unchanged, false)
  assert.equal(mirrorStamp(new Date('2026-01-02T03:04:05')), '20260102-030405')
  assert.equal(backupPathOf(join(target, 'attention.md'), '20260102-030405'), join(target, 'attention.bak-20260102-030405.md'))
})
