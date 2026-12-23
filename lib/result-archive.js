import { inflateRawSync } from 'node:zlib'

export const MAX_RESULT_ARCHIVE_BYTES = 256 * 1024 * 1024
const MAX_RESULT_FILES = 10_000
const MAX_IMAGE_BYTES = 64 * 1024 * 1024
const MAX_TOTAL_IMAGE_BYTES = 256 * 1024 * 1024
const END_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const CRC32_TABLE = new Uint32Array(256)
for (let index = 0; index < CRC32_TABLE.length; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ (0xedb88320 & -(value & 1))
  CRC32_TABLE[index] = value >>> 0
}

function requireRange(buffer, offset, length, subject) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > buffer.length) {
    throw new Error(`MinerU 结果 ZIP 的 ${subject} 越界`)
  }
}

function endRecordOffset(buffer) {
  const minimum = Math.max(0, buffer.length - 65_557)
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== END_SIGNATURE) continue
    const commentLength = buffer.readUInt16LE(offset + 20)
    if (offset + 22 + commentLength === buffer.length) return offset
  }
  throw new Error('MinerU 结果不是有效 ZIP')
}

function safeEntryName(buffer) {
  const name = buffer.toString('utf8').replaceAll('\\', '/')
  const segments = name.split('/')
  if (name.includes('\0') || name.startsWith('/') || /^[a-z]:/i.test(name) || segments.includes('..')) return undefined
  return segments.filter(segment => segment !== '' && segment !== '.').join('/')
}

function requestedPathFor(entryName, requestedPaths) {
  let match
  for (const requestedPath of requestedPaths) {
    if (entryName === requestedPath) return requestedPath
    if (entryName.endsWith(`/${requestedPath}`)) {
      if (match !== undefined) throw new Error(`MinerU 结果 ZIP 图片路径歧义：${entryName}`)
      match = requestedPath
    }
  }
  return match
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

function entryData(archive, entry) {
  requireRange(archive, entry.localOffset, 30, '本地文件头')
  if (archive.readUInt32LE(entry.localOffset) !== LOCAL_SIGNATURE) throw new Error('MinerU 结果 ZIP 的本地文件头无效')
  if (archive.readUInt16LE(entry.localOffset + 8) !== entry.method) throw new Error('MinerU 结果 ZIP 的压缩方式不一致')
  const nameLength = archive.readUInt16LE(entry.localOffset + 26)
  const extraLength = archive.readUInt16LE(entry.localOffset + 28)
  const dataOffset = entry.localOffset + 30 + nameLength + extraLength
  requireRange(archive, dataOffset, entry.compressedSize, '图片数据')
  if (dataOffset + entry.compressedSize > entry.centralOffset) throw new Error('MinerU 结果 ZIP 图片数据与中央目录重叠')
  const compressed = archive.subarray(dataOffset, dataOffset + entry.compressedSize)
  let data
  if (entry.method === 0) data = Buffer.from(compressed)
  else if (entry.method === 8) data = inflateRawSync(compressed, { maxOutputLength: entry.uncompressedSize })
  else throw new Error(`MinerU 结果 ZIP 使用不支持的压缩方式：${entry.method}`)
  if (data.length !== entry.uncompressedSize) throw new Error('MinerU 结果 ZIP 图片解压大小不匹配')
  if (crc32(data) !== entry.checksum) throw new Error('MinerU 结果 ZIP 图片校验失败')
  return data
}

/**
 * 走一遍中央目录，把每个非目录条目交给 `visit`。
 *
 * 这是本模块**唯一**读中央目录的地方：`requestedFilesFromZip` 按名字取数据，
 * `zipEntryNames` 只列名字，两者共用同一套边界校验（分卷 / ZIP64 / 条目数上限）。
 *
 * @param {Buffer} archive 结果 ZIP 的字节。
 * @param {(entry: {entryName: string, flags: number, method: number, checksum: number, compressedSize: number, uncompressedSize: number, localOffset: number, centralOffset: number}) => void} visit 逐条回调。
 */
function walkEntries(archive, visit) {
  const endOffset = endRecordOffset(archive)
  requireRange(archive, endOffset, 22, '目录结束记录')
  const disk = archive.readUInt16LE(endOffset + 4)
  const centralDisk = archive.readUInt16LE(endOffset + 6)
  const diskEntries = archive.readUInt16LE(endOffset + 8)
  const totalEntries = archive.readUInt16LE(endOffset + 10)
  const centralSize = archive.readUInt32LE(endOffset + 12)
  const centralOffset = archive.readUInt32LE(endOffset + 16)
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries) throw new Error('不支持分卷 MinerU 结果 ZIP')
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) throw new Error('不支持 ZIP64 MinerU 结果 ZIP')
  if (totalEntries > MAX_RESULT_FILES) throw new Error(`MinerU 结果 ZIP 文件数超过 ${MAX_RESULT_FILES}`)
  requireRange(archive, centralOffset, centralSize, '中央目录')
  if (centralOffset + centralSize > endOffset) throw new Error('MinerU 结果 ZIP 中央目录与结束记录重叠')
  let cursor = centralOffset
  for (let index = 0; index < totalEntries; index += 1) {
    requireRange(archive, cursor, 46, '中央目录项')
    if (archive.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) throw new Error('MinerU 结果 ZIP 中央目录项无效')
    const flags = archive.readUInt16LE(cursor + 8)
    const method = archive.readUInt16LE(cursor + 10)
    const checksum = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const uncompressedSize = archive.readUInt32LE(cursor + 24)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) throw new Error('不支持 ZIP64 MinerU 结果 ZIP')
    requireRange(archive, cursor + 46, nameLength + extraLength + commentLength, '中央目录名称')
    const entryName = safeEntryName(archive.subarray(cursor + 46, cursor + 46 + nameLength))
    cursor += 46 + nameLength + extraLength + commentLength
    if (entryName === undefined || entryName.endsWith('/')) continue
    visit({ entryName, flags, method, checksum, compressedSize, uncompressedSize, localOffset, centralOffset })
  }
}

export function requestedFilesFromZip(value, requestedPaths) {
  const archive = Buffer.isBuffer(value) ? value : Buffer.from(value)
  if (archive.length > MAX_RESULT_ARCHIVE_BYTES) throw new Error('MinerU 结果 ZIP 超过 256 MiB 限制')
  const requested = new Set(requestedPaths.map(path => path.replaceAll('\\', '/')))
  if (requested.size === 0) return new Map()
  const found = new Map()
  let totalBytes = 0
  walkEntries(archive, entry => {
    const requestedPath = requestedPathFor(entry.entryName, requested)
    if (requestedPath === undefined) return
    if (found.has(requestedPath)) throw new Error(`MinerU 结果 ZIP 图片重复：${requestedPath}`)
    if ((entry.flags & 1) !== 0) throw new Error(`MinerU 结果 ZIP 图片已加密：${requestedPath}`)
    if (entry.uncompressedSize > MAX_IMAGE_BYTES) throw new Error(`MinerU 图片超过 64 MiB 限制：${requestedPath}`)
    totalBytes += entry.uncompressedSize
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) throw new Error('MinerU 图片解压总量超过 256 MiB 限制')
    found.set(requestedPath, entryData(archive, entry))
  })
  return found
}

/**
 * 只列出结果 ZIP 里的条目名（不读数据）。
 *
 * 给「按名字找块列表」用：云端把块列表命名为 `<任务UUID>_content_list.json`（D134 实测），
 * 主名不是文件名，光靠猜文件名永远猜不中 —— 得先知道 ZIP 里到底有哪些条目。
 *
 * @param {Buffer|Uint8Array} value 结果 ZIP 的字节。
 * @returns {string[]} 安全化后的条目名（跳过目录项）。
 */
export function zipEntryNames(value) {
  const archive = Buffer.isBuffer(value) ? value : Buffer.from(value)
  if (archive.length > MAX_RESULT_ARCHIVE_BYTES) throw new Error('MinerU 结果 ZIP 超过 256 MiB 限制')
  const names = []
  walkEntries(archive, entry => names.push(entry.entryName))
  return names
}
