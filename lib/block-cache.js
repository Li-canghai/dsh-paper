import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { splitBlocks } from './blocks.js'

/**
 * 块列表读取（带缓存）。只有完整成功的读取会进缓存。
 *
 * 🔴 **指纹必须来自内容，不能来自 stat。** 曾经用 `mtimeMs:ctimeMs:size` 判定「文件没变」，
 * 而这个判据在真实使用里会失效：Windows 上 mtime/ctime 的时间粒度粗，两次快速写入可能落在
 * 同一刻度；`ino` 在就地改写时根本不变（实测 100/100 不变）；当前 Node 也没有 `mtimeNs`。
 * 三者叠加的结果是——**同一篇论文重新解析、块数不变而内容变了时，阅读器继续显示旧正文**。
 * 实测压测 200 次里 17 次返回旧内容；单测里 `before` 与 `after!` 恰好都是 6 字节，正好撞上。
 *
 * 代价：命中时仍要读一次文件（约 0.14ms / 263KB）并哈希（约 0.18ms），省下的是 JSON.parse
 * 与 splitBlocks（合计约 0.57ms）。收益从「省掉整条链路」降到「省掉解析那半段」，但没有它
 * 这个缓存就是在拿正确性换速度。
 */
export function createBlockReader({ maxBytes = 32 * 1024 * 1024, maxEntries = 64 } = {}) {
  const entries = new Map()
  let bytes = 0
  return async function readerBlocksOf(path) {
    if (typeof path !== 'string' || path === '') return { blocks: [], notice: '这篇论文没有块列表（解析结果里没有 content.json），暂时只能看原文。' }
    let text
    try {
      text = await readFile(path, 'utf8')
    } catch {
      return { blocks: [], notice: '这篇论文的块列表读不到或格式已损坏，已按无块列表处理，暂时只能看原文。' }
    }
    const fingerprint = createHash('sha256').update(text).digest('base64')
    const cached = entries.get(path)
    if (cached !== undefined && cached.fingerprint === fingerprint) {
      entries.delete(path)
      entries.set(path, cached)
      return cached.value
    }
    if (cached !== undefined) { entries.delete(path); bytes -= cached.bytes }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      return { blocks: [], notice: '这篇论文的块列表读不到或格式已损坏，已按无块列表处理，暂时只能看原文。' }
    }
    if (!Array.isArray(parsed)) return { blocks: [], notice: '这篇论文的块列表不是数组，已按无块列表处理，暂时只能看原文。' }
    const blocks = splitBlocks(parsed)
    const value = { blocks: Object.freeze(blocks.map(block => Object.freeze(block))), notice: '' }
    const size = Buffer.byteLength(JSON.stringify(blocks), 'utf8')
    if (size <= maxBytes) {
      while (entries.size > 0 && (entries.size >= maxEntries || bytes + size > maxBytes)) {
        const key = entries.keys().next().value
        bytes -= entries.get(key).bytes
        entries.delete(key)
      }
      entries.set(path, { value, fingerprint, bytes: size })
      bytes += size
    }
    return value
  }
}
