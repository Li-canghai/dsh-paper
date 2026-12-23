import { lstat, readdir, stat } from 'node:fs/promises'
import { homedir, platform } from 'node:os'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'

// 侧栏「选文件夹」的扫描深度:所选文件夹自身算 0 层,向下再走两层子目录。
// 论文目录的典型布局是 `Papers/<会议>/*.pdf` 或 `Papers/<年份>/<主题>/*.pdf`,两层足够;
// 更深就等于全盘递归——一次误选盘根会把解析队列和 MinerU 提交额度(45 次/分钟)整批打爆。
export const MAX_SCAN_DEPTH = 2

const PDF_NAME = /\.pdf$/i

function errorText(error) {
  return String(error?.message ?? error).slice(0, 200)
}

function scanError(message, status) {
  const error = new Error(message)
  error.status = status
  return error
}

/**
 * 收集 `dir` 及其下至多 `maxDepth` 层子目录里的全部 PDF,按 UTF-16 码元序返回。
 *
 * 只统计真实文件条目:`readdir(..., { withFileTypes: true })` 走 lstat,所以符号链接与
 * Windows 目录联结点(junction)都是 `isSymbolicLink()`——既不向下递归(防环、防跨盘),
 * 也不作为结果收下(同一份 PDF 经多个链接会被重复排队)。`$` 开头的目录是 Windows 系统
 * 共享(如回收站 `$RECYCLE.BIN`),既读不到也不会有论文,直接跳过。
 * 子目录读不动(权限、被占用)不中断整次扫描:记进 `unreadable` 交给调用方提示。
 *
 * @param {string} dir 用户显式选择的文件夹绝对路径
 * @param {{maxDepth?: number, readdirImpl?: typeof readdir}} [options]
 * @returns {Promise<{root: string, pdfs: string[], unreadable: Array<{path: string, error: string}>}>}
 */
/**
 * 一条 dirent 的真实类型。
 *
 * 🔴 `readdir(..., { withFileTypes: true })` 在**类型不明**的文件系统上会把 `isFile()` /
 * `isDirectory()` 同时判成 false —— 网络盘、部分云盘占位符、个别 FUSE 挂载都会这样。
 * 照旧只认这两个谓词的话，整个目录会被当成「没有 PDF」：用户看到的是「扫了但一篇都没有」，
 * 而本机（NTFS）永远不复现。类型不明时用 lstat 补一次判定，lstat 也失败就跳过这一条。
 *
 * @param {{isFile: Function, isDirectory: Function, isSymbolicLink: Function}} entry
 * @param {string} path
 * @param {Function} lstatImpl
 * @returns {Promise<'file'|'dir'|'link'|'other'>}
 */
async function kindOfEntry(entry, path, lstatImpl) {
  if (entry.isFile()) return 'file'
  if (entry.isDirectory()) return 'dir'
  try {
    const info = await lstatImpl(path)
    if (info.isSymbolicLink()) return 'link'
    if (info.isDirectory()) return 'dir'
    if (info.isFile()) return 'file'
  } catch { /* 读不动就跳过这一条，与"子目录读不动"同口径：不中断整次扫描 */ }
  return 'other'
}

export async function scanPdfFolder(dir, { maxDepth = MAX_SCAN_DEPTH, readdirImpl = readdir, lstatImpl = lstat } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') throw scanError('请选择要扫描的文件夹', 400)
  if (!isAbsolute(dir)) throw scanError('文件夹路径必须是绝对路径', 400)
  const root = resolve(dir)
  let rootInfo
  try {
    rootInfo = await stat(root)
  } catch (error) {
    throw scanError(`无法打开文件夹：${errorText(error)}`, error?.code === 'ENOENT' ? 404 : 403)
  }
  if (!rootInfo.isDirectory()) throw scanError('所选路径不是文件夹', 400)

  const pdfs = []
  const unreadable = []
  const queue = [{ path: root, depth: 0 }]
  while (queue.length > 0) {
    const current = queue.shift()
    let entries
    try {
      entries = await readdirImpl(current.path, { withFileTypes: true })
    } catch (error) {
      // 所选目录自身读不动必须报错:否则侧栏只会说"里没有 PDF",把权限问题说成空目录。
      if (current.depth === 0) throw scanError(`无法读取所选文件夹：${errorText(error)}`, 403)
      unreadable.push({ path: current.path, error: errorText(error) })
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const path = join(current.path, entry.name)
      const kind = await kindOfEntry(entry, path, lstatImpl)
      if (kind === 'file' && PDF_NAME.test(entry.name)) pdfs.push(path)
      else if (kind === 'dir' && current.depth < maxDepth && !entry.name.startsWith('$')) {
        queue.push({ path, depth: current.depth + 1 })
      }
    }
  }
  // 按 UTF-16 码元序(Array.sort 默认)而非 localeCompare:结果顺序要跨进程、跨 ICU 版本都一致,
  // 队列里先解析哪篇才可复现。代价是大写名会排在小写名之前,不按人的字典习惯。
  pdfs.sort()
  return { root, pdfs, unreadable }
}

/** 归一化成可比较形式:Windows 上大小写与尾部分隔符都不该影响"是不是同一个位置"。 */
export function comparablePath(path, os = platform()) {
  const absolute = resolve(path)
  const trimmed = os === 'win32' ? absolute.replace(/[\\/]+$/, '') : absolute.replace(/\/+$/, '')
  const normalized = os === 'win32' ? trimmed.toLowerCase() : trimmed
  return normalized === '' ? trimmed : normalized
}

/**
 * 判断所选目录是不是"大范围位置"。深度 2 并不是真正的护栏:`C:\` 往下两层照样命中成千上万个
 * 目录,一次点击就能把整台机器的 PDF 推给按量计费的 MinerU,所以要单独判高危并要调用方确认。
 * 拦住的是磁盘/网络位置根、UNC 共享根、用户主目录、主目录的父目录(如 `C:\Users`),以及调用方
 * 补进来的数据目录(如 DSH home —— 里面有会话与凭据)。安全时返回 null。
 *
 * @param {string} dir 已解析过的绝对路径
 * @param {{os?: string, home?: string, extra?: Array<{path: string, label: string}>}} [options]
 * @returns {string|null} 高危原因文案,可直接给用户看
 */
export function scanRiskOf(dir, { os = platform(), home = homedir(), extra = [] } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '' || !isAbsolute(dir)) return null
  const target = comparablePath(dir, os)
  const absoluteRoot = parse(dir).root
  const comparableRoot = comparablePath(absoluteRoot, os)
  const below = target.slice(comparableRoot.length).split(os === 'win32' ? /[\\/]+/ : /\/+/).filter(Boolean)
  if (below.length === 0) return absoluteRoot.startsWith('\\\\') ? '网络位置的服务器根目录' : '磁盘根目录'
  if (os === 'win32' && absoluteRoot.startsWith('\\\\') && below.length === 1) return '网络共享的根目录'
  const absoluteHome = resolve(home)
  const guarded = [[absoluteHome, '当前用户的主目录'], [dirname(absoluteHome), '用户目录的父目录'], ...extra.map(entry => [entry.path, entry.label])]
  for (const [path, label] of guarded) {
    if (typeof path === 'string' && path.trim() !== '' && comparablePath(path, os) === target) return label
  }
  return null
}
