/**
 * 旁挂导出：把一次解析的结果额外复制到**用户自己的 PDF 目录**旁边。
 *
 * 与 runtime 里那份的分工：runtime 那份是插件的正本（记录、阅读器、翻译、导出都认它），
 * 这里只往外再放一份**副本**——同名 Markdown + 它引用到的图片，供个人脱离插件直接使用。
 * 用户原话：「这个额外的操作不用记录回 dsh-paper，只是为了方便个人使用」。
 *
 * 三个入口共用 {@link mirrorMarkdown}：
 *   - 文献库右键「存一份到论文文件夹」→ {@link mirrorParseResult}（`/mirror` 路由），
 *     目标目录取该篇记录上的 `sourceDir`；
 *   - 右栏「解析」Tab → 直接调 {@link mirrorMarkdown}，目标目录就是它手里那个 PDF 的所在目录；
 *   - `Paper_analysis` 的 `library=false` → 同「解析」Tab，走 parse-export。
 *
 * 🔴 **入库不再旁挂**（用户 2026-10-23 裁定）：从前 `resolver.add` 那条会在每次进文献库时
 * 自动写一份到用户自己的项目目录，等于替用户往他的仓库里塞派生文件。现在只有人点了才写。
 *
 * 🔴 三条硬约束（旁挂是"顺手多给一份"，任何情况下都不能反过来伤害什么）：
 *   1. 只写两种目标：`<目标目录>\<主名>.md` 与正文引用的相对路径（MinerU 一律是 `images/…`），
 *      且两者都必须落在目标目录之内；**永不删除目录、永不删文件**；图片只增不改（同名即跳过）；
 *   2. 覆盖同名 Markdown 之前先把它改名备份为 `<主名>.bak-<时间戳>.md`，内容逐字节相同时连备份都不做；
 *   3. 只在解析**成功之后**调用；这里抛出的任何错误都由调用方降级成一行日志
 *      （解析已经落地，旁挂失败不该把一篇成功的解析报成失败）。
 *
 * 🔴 文献库那条路的目录从记录上的 `sourceDir` 取：入库时 PDF 已被复制进 runtime（D128），
 * 原路径就地消失，`sourceDir` 是「这篇当初在用户工作区哪个文件夹」的唯一记录。空则不写，不猜。
 */

import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { localMarkdownImagePaths } from './markdown-assets.js'
import { stemOf } from './store-paths.js'

/** 备份文件名里的标记。 */
export const BACKUP_MARKER = '.bak-'


/**
 * child 是否在 root 之内（root 自身算在内）。与 store/portable 各处的越界判据同形。
 *
 * 导出是为了让"这条路径能不能当用户目录记下来"（resolver.publishDocument）与
 * "能不能往这里旁挂"共用同一个判据 —— 两处规则必须是同一个，否则记下来的目录
 * 恰好就是旁挂会拒绝的那个。
 */
export function isWithin(root, child) {
  const path = relative(root, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
}

async function isFile(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}

/**
 * 备份用的时间戳：**不能含 `:`**（Windows 文件名禁用字符），所以自己拼而不是直接 ISO。
 *
 * @param {Date} date
 * @returns {string} `YYYYMMDD-HHmmss`
 */
export function mirrorStamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * 同名 Markdown 的备份路径。
 *
 * @param {string} markdownPath 目标 Markdown 的绝对路径
 * @param {string} stamp {@link mirrorStamp} 的产物
 */
export function backupPathOf(markdownPath, stamp) {
  const name = basename(markdownPath)
  return join(dirname(markdownPath), `${name.replace(/\.md$/i, '')}${BACKUP_MARKER}${stamp}.md`)
}

/** 原子落盘：先写同目录临时文件再改名，避免中途失败留下半份 Markdown。 */
async function writeAtomic(path, text) {
  const temporary = `${path}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx' })
  await rename(temporary, path)
}

/**
 * 把一个 Markdown 正文与它引用到的本地图片复制到目标目录。
 *
 * 图片引用按 **Markdown 所在目录**解析（MinerU 产物里是 `images/xxx.jpg`），落到目标目录里的
 * **同一相对路径**，所以复制出去的正文不需要改写任何一行。图片缺失**不改正文** —— 个人副本里
 * 一份少了引用的正文比一张缺图更坏。
 *
 * @param {object} options
 * @param {string} options.markdownPath 源 Markdown 的绝对路径
 * @param {string} options.targetRoot 目标目录（用户 PDF 所在目录）
 * @param {string} options.stem 目标文件名主名（不含 `.md`）
 * @param {Date} [options.now] 供测试注入的时钟
 * @returns {Promise<{markdown: string, backup: string, images: string[], missing: string[]}>}
 */
export async function mirrorMarkdown(options) {
  // 同一个目标文件上的导出串行化：跨进程靠备份名占位（见 reserveBackup），进程内这一层
  // 只是让同一宿主里的两次点击不去抢同一份临时状态。
  return serializeTarget(resolve(options.targetRoot), () => mirrorMarkdownOnce(options))
}

/**
 * 备份名的**排他占位**。
 *
 * 🔴 旧写法是"先查这个名字不存在、再 rename 过去"，两步之间没有互斥：同一秒内的两次导出
 * 都会选中同一个名字，第二次 rename 把第一次刚备份出来的用户正文覆盖掉 —— 最终目标与备份
 * 里都没有用户原文，而两次都报成功。`wx` 是原子的"我要占这个名字"，占不到就换后缀。
 *
 * @param {string} target 目标 Markdown 的绝对路径
 * @param {Date} now 时间戳来源（测试可注入）
 * @returns {Promise<string>} 已占住的备份路径（内容是空文件，rename 会把它覆盖）
 */
async function reserveBackup(target, now) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const stamp = attempt === 0 ? mirrorStamp(now) : `${mirrorStamp(now)}-${attempt}`
    const candidate = backupPathOf(target, stamp)
    try {
      await writeFile(candidate, '', { flag: 'wx' })
      return candidate
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  throw new Error('备份文件名已用尽（同一目标上试了 1000 次），已停止导出以免覆盖已有备份')
}

/** 每个目标文件一条导出链。键是解析后的目标目录，值是该目录上最后一次导出的 promise。 */
const targetTails = new Map()

function serializeTarget(key, operation) {
  const tail = targetTails.get(key) ?? Promise.resolve()
  const result = tail.then(operation)
  const settled = result.catch(() => {})
  targetTails.set(key, settled)
  settled.then(() => { if (targetTails.get(key) === settled) targetTails.delete(key) })
  return result
}

// In-memory results are untrusted. Only publish referenced raster assets under images/;
// never follow a link or silently bind the new Markdown to someone else's image.
async function regular(path) {
  let info
  try { info = await lstat(path) } catch (error) { if (error.code === 'ENOENT') return null; throw error }
  if (!info.isFile() || info.nlink !== 1 || relative(path, await realpath(path))) throw new Error('Unsafe export target')
  return info
}

async function bundleImages(root, markdown, image, insideStorage) {
  const images = []
  for (const raw of localMarkdownImagePaths(markdown)) {
    const name = raw.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
    const parts = name.split('/')
    if (parts[0] !== 'images' || parts.length < 2 || parts.length > 12 || !/\.(?:png|jpe?g|webp|gif|bmp|tiff?)$/i.test(name) ||
        parts.some(part => !part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) {
      throw new Error('Unsafe image destination')
    }
    const bytes = image(name)
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('Missing export image')
    let parent = root
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part)
      if (insideStorage(parent)) throw new Error('Protected image directory')
      try { await mkdir(parent) } catch (error) { if (error.code !== 'EEXIST') throw error }
      if (!(await lstat(parent)).isDirectory() || relative(parent, await realpath(parent))) throw new Error('Unsafe image directory')
    }
    const path = join(parent, parts.at(-1))
    try { await writeFile(path, bytes, { flag: 'wx' }); images.push(name) } catch (error) {
      if (error.code !== 'EEXIST' || (await regular(path))?.size !== bytes.length || !(await readFile(path)).equals(bytes)) throw error
    }
  }
  return images
}

async function mirrorMarkdownOnce({ markdownPath, targetRoot, stem, now = new Date(), bundle }) {
  const root = resolve(targetRoot)
  const target = join(root, `${stem}.md`)
  const markdown = bundle ? bundle.markdown : await readFile(markdownPath, 'utf8')
  if (typeof markdown !== 'string' || markdown.trim() === '') throw new Error('Markdown 是空的')
  let published
  if (bundle) {
    if (bundle.insideStorage(target) || dirname(target) !== root || relative(root, await realpath(root))) throw new Error('Unsafe export directory')
    await bundle.claim()
    await regular(target)
    published = await bundleImages(root, markdown, bundle.image, bundle.insideStorage)
  }

  let backup = ''
  let unchanged = false
  if (await isFile(target)) {
    const previous = bundle && (await regular(target))?.size !== Buffer.byteLength(markdown) ? null : await readFile(target, 'utf8').catch(() => null)
    // 逐字节相同就不重写、也不备份（省一次写，也让「重复解析同一篇」不堆备份）。
    // 🔴 **但后面的图片补齐照跑**：用户把 `images` 删了、或上次有几张没带过来时，
    // 「跳过整段」会让那些图永远补不回来 —— 而"正文旁边有图"正是这件事的意义。
    unchanged = previous === markdown
  }
  if (!unchanged) {
    // 占住备份名再搬。目标在这两步之间被别人搬走时（rename 报 ENOENT），退回占位再试：
    // 那份空占位不是备份，留着只会让目录里多一个 0 字节的 .bak。
    for (let attempt = 0; ; attempt += 1) {
      if (!await isFile(target)) break
      const candidate = await reserveBackup(target, now)
      try {
        await rename(target, candidate)
        backup = candidate
        break
      } catch (error) {
        await rm(candidate, { force: true }).catch(() => {})
        if (error?.code !== 'ENOENT' || attempt >= 4) throw error
      }
    }
  }
  if (!unchanged) await writeAtomic(target, markdown)
  if (bundle) return { markdown: target, backup, images: published, missing: [], unchanged }
  const sourceRoot = dirname(resolve(markdownPath))

  const images = []
  const missing = []
  for (const imagePath of localMarkdownImagePaths(markdown)) {
    const source = resolve(sourceRoot, imagePath)
    const destination = resolve(root, imagePath)
    // 越界（`..` 或绝对路径）不写；目标已在就跳过 —— 图片按内容哈希命名，换了名就是另一张。
    if (!isWithin(sourceRoot, source) || !isWithin(root, destination)) continue
    if (!await isFile(source)) { missing.push(imagePath); continue }
    if (await isFile(destination)) continue
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(source, destination)
    images.push(imagePath)
  }
  return { markdown: target, backup, images, missing, unchanged }
}

/**
 * 文献库解析路径的入口：目标目录来自任务记录里的 `sourceDir`。
 *
 * `sourceName` 是 **PDF 在磁盘上的原始文件名**（`basename(pdfPath)`），不是记录里的 `pdfName` ——
 * D156 的改名会把记录里的主名换成「作者 - 年份 - 标题」，而用户磁盘上的 PDF 永远不动，
 * 按记录取名会让旁边的 md 与 PDF 对不上（用户裁定用磁盘原名）。
 *
 * @param {object} options
 * @param {string} options.markdownPath runtime 里那份 Markdown 的绝对路径
 * @param {string} options.sourceName PDF 在磁盘上的原始文件名
 * @param {string} options.sourceDir 用户当初选的那个 PDF 所在目录（绝对路径）
 * @param {string} [options.runtimeRoot] 插件 runtime 根；用来拒绝"往自己的运行时目录里旁挂"
 * @param {{warn?: Function}} [options.logger]
 * @param {Date} [options.now] 供测试注入的时钟
 * @returns {Promise<{mirrored: boolean, reason?: string, markdown?: string, backup?: string,
 *   images?: string[], missing?: string[]}>}
 */
export async function mirrorParseResult({ markdownPath, sourceName, sourceDir, runtimeRoot, logger, now = new Date() } = {}) {
  const dir = typeof sourceDir === 'string' ? sourceDir.trim() : ''
  const source = typeof markdownPath === 'string' ? markdownPath : ''
  const name = typeof sourceName === 'string' ? sourceName.trim() : ''
  // 🔴 三种缺法各报各的，不糊成一个 incomplete：它们的**原因不同、该修的地方也不同**
  // （记录里的目录坏了 / 解析还没产出 / 记录里缺原件名），糊在一起时界面只能说一句
  // 「产物不完整」，而那句话对其中两种都是误导。
  if (dir === '' || !isAbsolute(dir)) return { mirrored: false, reason: 'invalid-source-dir' }
  if (source === '') return { mirrored: false, reason: 'no-markdown' }
  if (name === '') return { mirrored: false, reason: 'no-source-name' }
  // Paper_analysis 工具把 URL/arXiv/DOI 下载件放进 runtime 自己的缓存目录：那些 PDF 的"所在目录"
  // 是插件内部路径，往里旁挂只会在运行时目录里凭空长出一份 md。一律不写。
  if (typeof runtimeRoot === 'string' && runtimeRoot !== '' && isWithin(resolve(runtimeRoot), resolve(dir))) {
    return { mirrored: false, reason: 'inside-runtime' }
  }
  if (!await isFile(source)) return { mirrored: false, reason: 'no-markdown' }
  const result = await mirrorMarkdown({ markdownPath: source, targetRoot: dir, stem: stemOf(name), now })
  if (result.missing.length > 0) {
    logger?.warn?.(`dsh-paper mirror: ${result.missing.length} 张图片在 runtime 里缺失，未旁挂：${result.missing.slice(0, 3).join('、')}`)
  }
  // `mirrored` 说的是「这次有没有动过那个目录」：正文逐字节相同、图也都在时它为 false，
  // 但**上报的内容照旧完整**（补没补图、缺没缺图都要能看见）。
  const changed = !result.unchanged || result.images.length > 0
  return {
    mirrored: changed,
    reason: changed ? undefined : 'unchanged',
    markdown: result.markdown,
    backup: result.backup,
    images: result.images,
    missing: result.missing,
  }
}
