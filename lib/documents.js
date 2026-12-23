import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, resolve } from 'node:path'

export async function hashFile(path) {
  const hash = createHash('sha256')
  await new Promise((resolveStream, reject) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolveStream)
  })
  return hash.digest('hex')
}

// PDF 规范允许文件头不在第 0 字节：头 1024 字节内出现 `%PDF-` 都算有效（PDF 1.7 §7.5.2）。
// 只认 startsWith 会把扫描仪、部分排版工具导出的正常文件判成「不是 PDF」——本机恰好没遇到，
// 换台机器、换批文件就会撞上，所以按规范的窗口检查。
const PDF_HEADER_WINDOW = 1024

/**
 * 去掉粘贴时带上的成对引号。
 *
 * Windows 资源管理器的「复制文件地址」给的是 `"C:\\papers\\a.pdf"`（带引号），粘进「添加并解析」
 * 是再自然不过的操作；带引号的路径不是绝对路径，会当场被判成「PDF 路径必须是绝对路径」。
 * 只在**两端引号成对、且剥完仍是绝对路径**时才剥，避免误伤文件名里本来就有的 `'`。
 */
function unquotePath(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    if ((first === '"' || first === "'") && trimmed[trimmed.length - 1] === first) {
      const inner = trimmed.slice(1, -1).trim()
      if (inner !== '' && isAbsolute(inner)) return inner
    }
  }
  return trimmed
}

export async function inspectPdf(path) {
  if (typeof path !== 'string' || path.trim() === '') throw new Error('请输入 PDF 的绝对路径')
  // 🔴 校验与 resolve 必须用**同一个**值：早先拿 path.trim() 判绝对路径、却拿原始 path 去 resolve，
  // 尾随空格/换行能通过校验，然后去打开一个不存在的文件名（Linux 上空格还是合法字符，
  // 更隐蔽）。
  const candidate = unquotePath(path)
  if (!isAbsolute(candidate)) throw new Error('PDF 路径必须是绝对路径')
  const absolutePath = resolve(candidate)
  if (extname(absolutePath).toLowerCase() !== '.pdf') throw new Error('只能添加 PDF 文件')
  const info = await stat(absolutePath)
  if (!info.isFile()) throw new Error('所选路径不是文件')
  const header = await new Promise((resolveHeader, reject) => {
    const chunks = []
    const stream = createReadStream(absolutePath, { start: 0, end: PDF_HEADER_WINDOW - 1 })
    stream.on('data', chunk => chunks.push(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolveHeader(Buffer.concat(chunks).toString('latin1')))
  })
  if (!header.includes('%PDF-')) throw new Error('文件内容不是有效 PDF')
  return {
    path: absolutePath,
    name: basename(absolutePath),
    size: info.size,
    mtimeMs: info.mtimeMs,
    hash: await hashFile(absolutePath),
  }
}
