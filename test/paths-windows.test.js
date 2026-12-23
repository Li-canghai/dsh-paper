/**
 * 全链路核对：Windows 上真实会遇到的路径形态。
 *
 * 用户目录里出现空格、中文、括号、以及 `#` `%` 这类在 Markdown 链接里有特殊含义的字符，
 * 都是常态。旁挂把 md 落到那里、并把正文里 `![](images/…)` 引用的图复制过去 —— 这条用例
 * 走的是**真盘**，断言的是"能读能写"，不是字符串相等。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { mirrorParseResult } from '../lib/mirror-export.js'
import { tempRoot } from './helpers.mjs'

const IMAGE_NAME = 'fig-1.jpg'

/** 一棵"runtime 正本"树，正文里带一张相对路径的图。 */
async function seedSource(root) {
  const sourceDir = join(root, 'runtime', 'library', 'hash-x')
  await mkdir(join(sourceDir, 'images'), { recursive: true })
  const markdown = `# 标题\n\n![图](images/${IMAGE_NAME})\n`
  await writeFile(join(sourceDir, 'paper.md'), markdown)
  await writeFile(join(sourceDir, 'images', IMAGE_NAME), 'IMG-BYTES')
  return { markdownPath: join(sourceDir, 'paper.md'), markdown }
}

test('用户目录带空格 / 中文 / 括号：md 与图照样落到位', async t => {
  const root = tempRoot(t, 'dsh-paper-paths-')
  const { markdownPath, markdown } = await seedSource(root)
  const weird = join(root, '我的论文 (2024) 第一批')
  await mkdir(weird, { recursive: true })

  const result = await mirrorParseResult({
    markdownPath,
    sourceName: 'Attention Is All You Need (v7).pdf',
    sourceDir: weird,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, true, '这些字符不该让它放弃')
  assert.equal(await readFile(join(weird, 'Attention Is All You Need (v7).md'), 'utf8'), markdown)
  assert.equal(await readFile(join(weird, 'images', IMAGE_NAME), 'utf8'), 'IMG-BYTES')
  assert.deepEqual(result.images, [`images/${IMAGE_NAME}`])
})

test('文件名里的 # 与 % 不影响落盘（正文里的相对引用本就不带它们）', async t => {
  const root = tempRoot(t, 'dsh-paper-paths-')
  const { markdownPath } = await seedSource(root)
  const weird = join(root, 'C# 与 100% 论文')
  await mkdir(weird, { recursive: true })

  const result = await mirrorParseResult({
    markdownPath,
    sourceName: 'C# notes 100%.pdf',
    sourceDir: weird,
    runtimeRoot: join(root, 'runtime'),
  })

  assert.equal(result.mirrored, true)
  assert.equal(await readFile(join(weird, 'C# notes 100%.md'), 'utf8'), await readFile(markdownPath, 'utf8'))
})

test('解析 Tab 那条路也一样（同名 PDF 与 md 并排，中文目录）', async t => {
  const root = tempRoot(t, 'dsh-paper-paths-')
  const { markdownPath, markdown } = await seedSource(root)
  const { mirrorMarkdown } = await import('../lib/mirror-export.js')
  const papers = join(root, '我的论文')
  await mkdir(papers, { recursive: true })
  const pdfPath = join(papers, '注意力就是一切.pdf')
  await writeFile(pdfPath, '%PDF-1.7 x')

  const result = await mirrorMarkdown({ markdownPath, targetRoot: papers, stem: '注意力就是一切' })
  assert.equal(result.markdown, join(papers, '注意力就是一切.md'))
  assert.equal(await readFile(result.markdown, 'utf8'), markdown)
})
