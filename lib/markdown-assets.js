import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { requestedFilesFromZip } from './result-archive.js'

const MARKDOWN_IMAGE = /!\[[^\]\r\n]*\]\(\s*(?:<([^>\r\n]+)>|([^\s)\r\n]+))(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^\r\n)]*\)))?\s*\)/g
const URI_SCHEME = /^[a-z][a-z0-9+.-]*:/i

function decodedPath(value) {
  const withoutSuffix = value.split(/[?#]/, 1)[0]
  try { return decodeURIComponent(withoutSuffix) } catch { return withoutSuffix }
}

function isWithin(root, path) {
  const child = relative(root, path)
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
}

export function localMarkdownImagePaths(markdown) {
  const paths = new Set()
  for (const match of markdown.matchAll(MARKDOWN_IMAGE)) {
    const value = decodedPath(match[1] ?? match[2])
    if (!value || value.startsWith('#') || isAbsolute(value) || URI_SCHEME.test(value)) continue
    paths.add(value)
  }
  return [...paths]
}

function resolvedImagePath(markdownPath, imagePath) {
  const root = dirname(resolve(markdownPath))
  const path = resolve(root, imagePath)
  if (!isWithin(root, path)) throw new Error(`Markdown 图片路径越出结果目录：${imagePath}`)
  return path
}

async function requireImageFile(path, imagePath) {
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`Markdown 图片不是文件：${imagePath}`)
}

async function isFile(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}

export async function verifyMarkdownImages(markdown, markdownPath) {
  for (const imagePath of localMarkdownImagePaths(markdown)) {
    await requireImageFile(resolvedImagePath(markdownPath, imagePath), imagePath)
  }
}

export async function missingMarkdownImagePaths(markdown, markdownPath) {
  const missing = []
  for (const imagePath of localMarkdownImagePaths(markdown)) {
    if (!await isFile(resolvedImagePath(markdownPath, imagePath))) missing.push(imagePath)
  }
  return missing
}

export async function restoreMarkdownImagesFromZip(markdown, markdownPath, archive) {
  const missing = await missingMarkdownImagePaths(markdown, markdownPath)
  const files = requestedFilesFromZip(archive, missing)
  for (const [imagePath, content] of files) {
    const destination = resolvedImagePath(markdownPath, imagePath)
    await mkdir(dirname(destination), { recursive: true })
    await writeFile(destination, content)
    await requireImageFile(destination, imagePath)
  }
  return { restoredImages: [...files.keys()], missingImages: missing.filter(path => !files.has(path)) }
}

/**
 * 把 Markdown 引用到的本地图片解析成一份**搬移计划**，一个字节都不写。
 *
 * 🔴 发布路径必须走这里，不能走 {@link copyMarkdownImages}：正文与图片是同一份结果的两种
 * 载体，正文按事务写（`writeAnalysisBundle`：全部 stage 好才一起 rename，失败就回滚），而
 * 图片若在此之前就直接覆盖，正文一失败就留下**旧正文 + 新图片**的错位 —— 读者看到上一版的
 * 文字配这一版的图，且没有任何记录能发现这件事（文件名相同，宽度高度也常常相同）。
 * 计划交给 `writeAnalysisBundle` 的 `copies` 之后，两者同批提交、同批回滚。
 *
 * 目标目录里由 MinerU 结果 ZIP 恢复的图片同样算有效（源侧缺失时不判为断链）；
 * 两边都缺失才剔除引用，避免发布断链。
 *
 * @param {string} markdown 原文。
 * @param {string} sourceMarkdownPath 本次结果的 Markdown 路径（图片相对它解析）。
 * @param {string} destinationMarkdownPath 发布目标的 Markdown 路径。
 * @returns {Promise<{markdown: string, missingImages: string[], copies: Array<{source: string, destination: string, path: string}>}>}
 *   `markdown` 是剔除掉断链引用之后的正文；`copies` 里 `path` 是 Markdown 里写的那个相对路径（只用于日志与报错）。
 */
export async function planMarkdownImages(markdown, sourceMarkdownPath, destinationMarkdownPath) {
  const missing = new Set()
  const copies = []
  for (const imagePath of localMarkdownImagePaths(markdown)) {
    const source = resolvedImagePath(sourceMarkdownPath, imagePath)
    const destination = resolvedImagePath(destinationMarkdownPath, imagePath)
    if (!await isFile(source)) {
      if (!await isFile(destination)) missing.add(imagePath)
      continue
    }
    if (source !== destination) copies.push({ source, destination, path: imagePath })
  }
  return { markdown: stripImageReferences(markdown, missing), missingImages: [...missing], copies }
}

// 把 Markdown 引用到的本地图片按原相对路径从源目录复制到目标目录。
//
// 🔴 逐张直接写盘，**不能**用于发布路径（见 {@link planMarkdownImages} 的说明）：发布要把图片
// 交给正文那个事务一起提交。现在只剩两个调用方，两处都在**解析 scratch** 里：
// `mineru.materializeMineruResult` 把外部结果物化到 `documents/<hash>/<job>/`，
// 以及本模块的测试。scratch 里写坏了不影响已发布的资产。
export async function copyMarkdownImages(markdown, sourceMarkdownPath, destinationMarkdownPath) {
  const plan = await planMarkdownImages(markdown, sourceMarkdownPath, destinationMarkdownPath)
  for (const { source, destination, path } of plan.copies) {
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(source, destination)
    await requireImageFile(destination, path)
  }
  return { markdown: plan.markdown, missingImages: plan.missingImages }
}

function stripImageReferences(markdown, missing) {
  if (missing.size === 0) return markdown
  let stripped = ''
  let cursor = 0
  for (const match of markdown.matchAll(MARKDOWN_IMAGE)) {
    if (!missing.has(decodedPath(match[1] ?? match[2]))) continue
    stripped += markdown.slice(cursor, match.index)
    cursor = match.index + match[0].length
  }
  stripped += markdown.slice(cursor)
  // 全文只有图片引用且全部缺失时保留原文，避免把一篇文档清成空文件。
  return stripped.trim() === '' ? markdown : stripped
}

export async function readMarkdownBundle(markdownPath) {
  const markdown = await readFile(markdownPath, 'utf8')
  if (markdown.trim() === '') throw new Error('Markdown 文件为空')
  await verifyMarkdownImages(markdown, markdownPath)
  return markdown
}
