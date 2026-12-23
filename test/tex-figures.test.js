/**
 * 图表资源层：路径提取、类型判别、矢量转位图。
 *
 * 用例覆盖两条失败路径：转换命令失败、命令成功但没产出文件 —— 两者都必须返回 null，
 * 让调用方不产这一块，而不是留下一个指向不存在文件的 img_path。
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { figureOf, imageKindOf, materializeFigure } from '../lib/tex-figures.js'

import { REMOVE_OPTIONS } from './helpers.mjs'

const B = String.fromCharCode(92)
const NL = String.fromCharCode(10)

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-tex-figure-'))
  // 清理带重试：见 helpers.mjs 的 REMOVE_OPTIONS。
  t.after(() => rm(dir, REMOVE_OPTIONS))
  return dir
}

test('imageKindOf：位图、矢量与不可转换的后缀', () => {
  assert.equal(imageKindOf('fig/arch.png'), 'raster')
  assert.equal(imageKindOf('fig/arch.JPG'), 'raster')
  assert.equal(imageKindOf('fig/arch.pdf'), 'vector')
  // EPS 需要 ghostscript，本机没有，按不可用处理。
  assert.equal(imageKindOf('fig/arch.eps'), null)
  assert.equal(imageKindOf('fig/arch'), null)
  assert.equal(imageKindOf(''), null)
})

test('figureOf：取第一个 includegraphics 与 caption', () => {
  const body = [
    B + 'centering',
    B + 'includegraphics[width=0.8' + B + 'textwidth]{figures/arch.pdf}',
    B + 'caption{系统结构}',
    B + 'label{fig:arch}',
  ].join(NL)
  const figure = figureOf(body)
  assert.equal(figure.path, 'figures/arch.pdf')
  assert.equal(figure.caption, '系统结构')
  assert.equal(figure.width, '0.8' + B + 'textwidth')
})

test('figureOf：没有 includegraphics（TikZ 图）返回 null', () => {
  assert.equal(figureOf(B + 'begin{tikzpicture}' + B + 'draw (0,0) -- (1,1);' + B + 'end{tikzpicture}'), null)
  assert.equal(figureOf(''), null)
})

test('materializeFigure：位图直接落盘', async t => {
  const dir = await tempDir(t)
  const result = await materializeFigure({
    name: 'figures/arch.png',
    bytes: Buffer.from('not-really-a-png'),
    targetDir: dir,
    targetName: 'arch.png',
    runner: async () => ({ code: 0 }),
  })
  assert.deepEqual(result, { path: 'arch.png', kind: 'raster' })
  assert.equal((await readFile(join(dir, 'arch.png'))).toString(), 'not-really-a-png')
})

test('materializeFigure：矢量图走转换命令，产出 PNG 才算成功', async t => {
  const dir = await tempDir(t)
  const calls = []
  const result = await materializeFigure({
    name: 'figures/arch.pdf',
    bytes: Buffer.from('%PDF-1.4 fake'),
    targetDir: dir,
    targetName: 'arch.png',
    runner: async (command, args) => {
      calls.push([command, args])
      // 模拟 pdftocairo 的产出：最后一个参数是输出前缀，追加 .png。
      await writeFile(args[args.length - 1] + '.png', Buffer.from('png-bytes'))
      return { code: 0 }
    },
  })
  assert.deepEqual(result, { path: 'arch.png', kind: 'vector' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], 'pdftocairo')
  assert.equal((await readFile(join(dir, 'arch.png'))).toString(), 'png-bytes')
})

test('materializeFigure：命令失败或没产出文件都返回 null', async t => {
  const dir = await tempDir(t)
  const failed = await materializeFigure({
    name: 'figures/a.pdf',
    bytes: Buffer.from('%PDF'),
    targetDir: dir,
    targetName: 'a.png',
    runner: async () => ({ code: 1 }),
  })
  assert.equal(failed, null)

  const silent = await materializeFigure({
    name: 'figures/b.pdf',
    bytes: Buffer.from('%PDF'),
    targetDir: dir,
    targetName: 'b.png',
    runner: async () => ({ code: 0 }),
  })
  assert.equal(silent, null)
})

test('materializeFigure：不可转换的类型与空字节都返回 null', async t => {
  const dir = await tempDir(t)
  assert.equal(await materializeFigure({ name: 'a.eps', bytes: Buffer.from('x'), targetDir: dir, targetName: 'a.png', runner: async () => ({ code: 0 }) }), null)
  assert.equal(await materializeFigure({ name: 'a.png', bytes: Buffer.alloc(0), targetDir: dir, targetName: 'a.png', runner: async () => ({ code: 0 }) }), null)
  assert.equal(await materializeFigure({ name: 'a.png', bytes: Buffer.from('x'), targetDir: '', targetName: 'a.png', runner: async () => ({ code: 0 }) }), null)
})
