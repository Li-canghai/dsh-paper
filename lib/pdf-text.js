/**
 * PDF 文本层：调 pdftotext 拿逐行文本与坐标。
 *
 * 为什么单独成一个模块：它是整条源码管线里**唯一需要外部命令**的一步。把它隔开之后，
 * 对齐、合并、判定树全部保持纯函数，测试不需要本机装 poppler。
 *
 * 失败一律返回空数组（不抛错）：没有文本层时上层判 align 降级、整篇退回 MinerU，
 * 那本来就是正确行为；抛错会让一次「拿不到坐标」看起来像「解析失败」。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { parseBboxLayout } from './tex-align.js'

const execFileAsync = promisify(execFile)

/** 默认执行器：pdftotext 把 XML 打到 stdout。 */
async function defaultRun(command, args) {
  try {
    const { stdout } = await execFileAsync(command, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    return { code: 0, stdout: String(stdout ?? ''), stderr: '' }
  } catch (error) {
    return { code: Number.isInteger(error?.code) ? error.code : 1, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? '') }
  }
}

/**
 * 取一篇 PDF 的文本行。
 *
 * @param {string} pdfPath
 * @param {{run?: (command: string, args: string[]) => Promise<{code?: number, stdout?: string}>}} [options]
 * @returns {Promise<Array<{page: number, text: string, bbox: number[], height: number}>>}
 */
export async function extractPdfLines(pdfPath, { run = defaultRun } = {}) {
  if (typeof pdfPath !== 'string' || pdfPath === '') return []
  if (typeof run !== 'function') return []
  try {
    const result = await run('pdftotext', ['-bbox-layout', pdfPath, '-'])
    if (result?.code !== 0 && result?.code !== undefined) return []
    return parseBboxLayout(String(result?.stdout ?? ''))
  } catch {
    return []
  }
}

/**
 * 取**某一页**的文本行（`-f n -l n`）。
 *
 * 存在的理由是先认来源、再取全文：出版版 PDF 首页没有 arXiv 水印，这一篇在首页就是
 * 决定性证据 —— 不必为它跑一遍全文档的 bbox 抽取。失败同样返回空数组。
 *
 * @param {string} pdfPath
 * @param {number} page 1 起；非正整数时取第一页
 * @param {{run?: (command: string, args: string[]) => Promise<{code?: number, stdout?: string}>}} [options]
 * @returns {Promise<Array<{page: number, text: string, bbox: number[], height: number}>>}
 */
export async function extractPageLines(pdfPath, page = 1, { run = defaultRun } = {}) {
  if (typeof pdfPath !== 'string' || pdfPath === '') return []
  if (typeof run !== 'function') return []
  const target = Number.isInteger(page) && page >= 1 ? page : 1
  try {
    const result = await run('pdftotext', ['-f', String(target), '-l', String(target), '-bbox-layout', pdfPath, '-'])
    if (result?.code !== 0 && result?.code !== undefined) return []
    return parseBboxLayout(String(result?.stdout ?? ''))
  } catch {
    return []
  }
}
