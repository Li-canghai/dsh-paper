import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { copyMarkdownImages, missingMarkdownImagePaths, restoreMarkdownImagesFromZip } from './markdown-assets.js'
import { MAX_RESULT_ARCHIVE_BYTES, requestedFilesFromZip, zipEntryNames } from './result-archive.js'

function textBlocks(result) {
  return Array.isArray(result?.content)
    ? result.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)
    : []
}

function collectCandidates(value, paths, markdown, archives, errors, contentLists, filenames) {
  if (typeof value === 'string') return
  if (Array.isArray(value)) return value.forEach(item => collectCandidates(item, paths, markdown, archives, errors, contentLists, filenames))
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && ['extract_path', 'markdown_path', 'output_path'].includes(key)) paths.push(item)
    if (typeof item === 'string' && ['content', 'markdown'].includes(key) && item.trim() !== '') markdown.push(item)
    if (typeof item === 'string' && key === 'zip_url' && item.trim() !== '') archives.push(item)
    if (typeof item === 'string' && key === 'error' && item.trim() !== '') errors.push(item)
    // 块列表路径由本地 SDK 桥接器回传（helper 把它落盘后只交回路径）；MCP 路径不产出该键。
    if (typeof item === 'string' && key === 'content_list_path' && item.trim() !== '') contentLists.push(item)
    if (typeof item === 'string' && key === 'filename' && item.trim() !== '') filenames.push(item)
    collectCandidates(item, paths, markdown, archives, errors, contentLists, filenames)
  }
}

/**
 * 读取块列表文件的原始 JSON，失败一律当"没有块列表"。
 *
 * 上游产物可能有三种坏法：文件不存在（旧产物/降级）、不是合法 JSON（写到一半被中断）、
 * 顶层不是数组（上游改结构）。三种都属于该论文没有块列表，不该让整次解析失败。
 *
 * @returns 数组，或 undefined 表示本次没有可用的块列表。
 */
async function readContentList(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    return Array.isArray(parsed) ? parsed : undefined
  } catch { return undefined }
}

/**
 * ZIP 里块列表条目的候选名：MinerU 用 "<主名>_content_list.json"，也存在裸名。
 *
 * 主名必须来自结果内部上报的 filename（外层 MCP 响应对象上没有这个字段）；
 * 一个都没有时只剩裸名兜底。
 */
function contentListEntryNames(filenames) {
  const names = []
  for (const filename of filenames) {
    const stem = filename.replace(/\.[^.]*$/, '')
    if (stem !== '') names.push(`${stem}_content_list.json`)
  }
  names.push('content_list.json')
  return [...new Set(names)]
}

/**
 * 下载 MinerU 结果 ZIP 并取出其中的块列表。
 *
 * 本地 SDK 桥接器已经把块列表落盘了，正常情况下用不上这条路；它是给"helper 落盘失败、
 * 但 ZIP 仍可下载"留的补取通道。取不到（条目名不同、ZIP 不可用）就返回 undefined 降级。
 */
async function restoreArchiveContentList(filenames, archives, loadArchive, logger) {
  const names = contentListEntryNames(filenames)
  for (const archiveUrl of archives) {
    try {
      const archive = await loadArchive(archiveUrl)
      // 🔴 云端把块列表命名为 `<任务UUID>_content_list.json`（D134 实测：vlm 与 pipeline 都这样），
      // 主名既不是文件名也不是裸的 content_list —— 只按文件名猜**永远**取不到。所以先列出 ZIP 里的
      // 全部条目，把所有 `*_content_list.json` 一起纳入候选；文件名猜测仍排在最前（自托管/旧版命名）。
      const inZip = zipEntryNames(archive).filter(name => name.endsWith('_content_list.json'))
      const candidates = [...names, ...inZip.filter(name => !names.includes(name))]
      const files = requestedFilesFromZip(archive, candidates)
      for (const name of candidates) {
        const bytes = files.get(name)
        if (bytes === undefined) continue
        const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
        if (Array.isArray(parsed)) return parsed
      }
    } catch (error) {
      logger?.warn(`dsh-paper: 无法从 MinerU 结果 ZIP 读取块列表：${String(error?.message ?? error).slice(0, 500)}`)
    }
  }
  return undefined
}

async function markdownFiles(root) {
  const found = []
  async function visit(path) {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const child = join(path, entry.name)
      if (entry.isDirectory()) await visit(child)
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(child)
    }
  }
  await visit(root)
  return found
}

async function responseBuffer(response) {
  if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESULT_ARCHIVE_BYTES) throw new Error('结果 ZIP 超过 256 MiB 限制')
  if (!response.body) throw new Error('下载响应没有正文')
  const chunks = []
  let length = 0
  const reader = response.body.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.byteLength
    if (length > MAX_RESULT_ARCHIVE_BYTES) {
      await reader.cancel().catch(() => {})
      throw new Error('结果 ZIP 超过 256 MiB 限制')
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks, length)
}

export async function downloadArchive(value, fetchImpl, signal) {
  if (typeof fetchImpl !== 'function') throw new Error('当前 Node 环境不支持下载 MinerU 结果 ZIP')
  let url = new URL(value)
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (url.protocol !== 'https:') throw new Error(`只允许 HTTPS 结果地址：${url.protocol}`)
    const timeout = AbortSignal.timeout(120_000)
    const response = await fetchImpl(url, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (response.status < 300 || response.status >= 400) return responseBuffer(response)
    const location = response.headers.get('location')
    if (!location) throw new Error(`MinerU 结果 ZIP 重定向缺少地址：HTTP ${response.status}`)
    url = new URL(location, url)
  }
  throw new Error('MinerU 结果 ZIP 重定向次数过多')
}

export function readMineruArchive(archive) {
  const entries = zipEntryNames(archive)
  const structures = entries.filter(name => /(?:^|\/)(?:[^/]+_)?content_list\.json$/.test(name))
  const full = entries.filter(name => /(?:^|\/)full\.md$/i.test(name))
  const texts = full.length > 0 ? full : entries.filter(name => /\.md$/i.test(name))
  if (structures.length !== 1 || texts.length !== 1) throw new Error('MinerU 结果 ZIP 缺少唯一的正文和块列表，拒绝混用不同结果')
  const files = requestedFilesFromZip(archive, [structures[0], texts[0]])
  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const contentList = JSON.parse(decode(files.get(structures[0])))
  if (!Array.isArray(contentList) || contentList.length === 0) throw new Error('MinerU 结果 ZIP 的块列表为空或格式无效')
  const source = decode(files.get(texts[0]))
  if (source.trim() === '') throw new Error('MinerU 返回的 Markdown 为空')
  return { markdown: source, contentList }
}

async function restoreArchiveImages(markdown, markdownPath, archives, loadArchive, logger) {
  if (archives.length === 0 || (await missingMarkdownImagePaths(markdown, markdownPath)).length === 0) return
  for (const archiveUrl of archives) {
    try {
      const archive = await loadArchive(archiveUrl)
      const restored = await restoreMarkdownImagesFromZip(markdown, markdownPath, archive)
      if (restored.restoredImages.length > 0) logger?.info(`dsh-paper: 从 MinerU 结果 ZIP 恢复 ${restored.restoredImages.length} 张图片`)
      if (restored.missingImages.length === 0) return
    } catch (error) {
      logger?.warn(`dsh-paper: 无法恢复 MinerU 结果 ZIP 中的图片：${String(error?.message ?? error).slice(0, 500)}`)
    }
  }
}

/**
 * 把一次 MinerU 调用物化成磁盘上的 Markdown，顺带取出块列表。
 *
 * 返回值仍是 Markdown 路径（既有契约不变）；块列表经 `onContentList` 回调交出去，
 * 这样两个产物来自同一次解析，调用方不必再下一次结果 ZIP。回调只在**确实拿到**块列表时
 * 触发，并且只在正文成功物化后触发。兼容输入缺结构时允许只有 Markdown；
 * `requireContentList` 要求非空块列表，SDK 原始 ZIP 还必须包含唯一正文、块列表及引用图片。
 *
 * @returns 物化后的 Markdown 绝对路径。
 */
export async function materializeMineruResult(result, outputDir, { logger, fetch: fetchImpl = globalThis.fetch, onContentList, requireContentList = false } = {}) {
  if (result?.isError === true) throw new Error(textBlocks(result).join('\n') || 'MinerU 解析失败')
  await mkdir(outputDir, { recursive: true })
  const paths = []
  const markdown = []
  const archives = []
  const errors = []
  const contentLists = []
  const filenames = []
  collectCandidates(result, paths, markdown, archives, errors, contentLists, filenames)
  for (const text of textBlocks(result)) {
    try { collectCandidates(JSON.parse(text), paths, markdown, archives, errors, contentLists, filenames) } catch {
      if (/^#{1,6}\s|\n#{1,6}\s/m.test(text)) markdown.push(text)
    }
  }
  const root = resolve(outputDir)
  const archiveCache = new Map()
  const localArchive = typeof result?.archive_path === 'string' ? resolve(result.archive_path) : undefined
  if (localArchive) {
    const child = relative(root, localArchive)
    if (child === '' || child === '..' || child.startsWith('..') || isAbsolute(child)) throw new Error('MinerU 结果 ZIP 必须在本次输出目录内')
    archives.unshift(localArchive)
  }
  const loadArchive = key => {
    if (!archiveCache.has(key)) archiveCache.set(key, (async () => {
      if (key !== localArchive) return downloadArchive(key, fetchImpl)
      const info = await stat(key)
      if (!info.isFile() || info.size > MAX_RESULT_ARCHIVE_BYTES) throw new Error('MinerU 结果 ZIP 无效或超过 256 MiB 限制')
      return readFile(key)
    })())
    return archiveCache.get(key)
  }
  let contentList
  if (localArchive) {
    // Select one document from the original ZIP instead of the SDK's last .md/.json entry.
    const archive = await loadArchive(localArchive)
    const document = readMineruArchive(archive)
    contentList = document.contentList
    const source = document.markdown
    const path = join(root, 'full.md')
    await writeFile(path, source, 'utf8')
    paths.unshift(path)
  }
  const completed = path => {
    if (contentList !== undefined) onContentList?.(contentList)
    return path
  }
  const localize = async path => {
    const resolvedPath = resolve(path)
    const localPath = relative(root, resolvedPath)
    const destination = join(root, 'full.md')
    const content = await readFile(resolvedPath, 'utf8')
    if (content.trim() === '') throw new Error('MinerU 返回的 Markdown 为空')
    const local = localPath === '' || (!localPath.startsWith('..') && !isAbsolute(localPath))
    await restoreArchiveImages(content, local ? resolvedPath : destination, archives, loadArchive, logger)
    if (localArchive && (await missingMarkdownImagePaths(content, local ? resolvedPath : destination)).length > 0) {
      throw new Error('MinerU 结果 ZIP 中的正文图片缺失或损坏，无法完整保存本次解析')
    }
    if (local) return resolvedPath
    const materialized = await copyMarkdownImages(content, resolvedPath, destination)
    if (materialized.missingImages.length > 0) {
      logger?.warn(`dsh-paper: MinerU 外部结果引用的 ${materialized.missingImages.length} 张本地图片缺失,已从物化副本剔除引用`)
    }
    await writeFile(destination, materialized.markdown, 'utf8')
    return destination
  }
  // 块列表先于 Markdown 定位解析：helper 已经把它落到 outputDir，读文件远比下载结果 ZIP 便宜。
  for (const candidate of contentList === undefined ? contentLists : []) {
    const path = isAbsolute(candidate) ? resolve(candidate) : resolve(outputDir, candidate)
    contentList = await readContentList(path)
    if (contentList !== undefined) break
  }
  if (contentList === undefined) contentList = await restoreArchiveContentList(filenames, archives, loadArchive, logger)
  if (requireContentList && (!Array.isArray(contentList) || contentList.length === 0)) {
    throw new Error('本次解析缺少新的块列表，不能替换原有结构化结果')
  }
  for (const candidate of paths) {
    const path = isAbsolute(candidate) ? resolve(candidate) : resolve(outputDir, candidate)
    try {
      const info = await stat(path)
      if (info.isFile() && path.toLowerCase().endsWith('.md')) return completed(await localize(path))
      if (info.isDirectory()) {
        const files = await markdownFiles(path)
        if (files.length === 1) return completed(await localize(files[0]))
        if (files.length > 1) throw new Error('MinerU 返回多个 Markdown，无法确定本次正文')
      }
    } catch (error) { if (error?.code !== 'ENOENT') throw error }
  }
  const generated = await markdownFiles(outputDir)
  if (generated.length === 1) return completed(await localize(generated[0]))
  if (generated.length > 1) throw new Error('MinerU 返回多个 Markdown，无法确定本次正文')
  if (markdown.length > 0) {
    if (markdown[0].trim() === '') throw new Error('MinerU 返回的 Markdown 为空')
    const path = join(outputDir, 'full.md')
    await writeFile(path, markdown[0], 'utf8')
    await restoreArchiveImages(markdown[0], path, archives, loadArchive, logger)
    return completed(path)
  }
  throw new Error(errors.join('; ') || 'MinerU 返回中没有可用 Markdown')
}
