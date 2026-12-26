import { crc32, deflateSync, inflateSync } from 'node:zlib'

const PNG = Buffer.from('89504e470d0a1a0a', 'hex')
const MAX_PNG_BYTES = 16 * 1024 * 1024
const MAX_SCAN_BYTES = 16 * 1024 * 1024
const MAX_CHUNKS = 4096

// 只改静态 PNG。未知块可能绑定 IDAT 的原字节或位置（如签名），整张图不改。
const METADATA = new Set([
  'cHRM', 'gAMA', 'iCCP', 'sBIT', 'sRGB', 'cICP', 'mDCV', 'cLLI',
  'tRNS', 'bKGD', 'hIST', 'pHYs', 'sPLT', 'eXIf', 'tIME', 'iTXt', 'tEXt', 'zTXt',
])

function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return 'png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return 'unknown'
}

// 用 IHDR 精确限定解压输出，含每行开头的过滤器字节和亚字节像素的行尾填充。
function scanLayout(header) {
  const width = header.readUInt32BE(0)
  const height = header.readUInt32BE(4)
  const depth = header[8]
  const color = header[9]
  const channels = [1, 0, 3, 1, 2, 0, 4][color]
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth)) return null
  if ((depth < 8 && color !== 0 && color !== 3) || (color === 3 && depth === 16)) return null
  if (header[10] || header[11] || header[12]) return null // 不处理交错扫描
  const stride = 1 + Math.ceil(width * channels * depth / 8)
  const size = stride * height
  if (size > MAX_SCAN_BYTES) return null
  return { stride, size, color, depth }
}

function pngData(bytes) {
  if (bytes.length > MAX_PNG_BYTES) return null
  let layout
  let palette = false
  const parts = []
  let start, end
  let offset = PNG.length
  for (let n = 0; n < MAX_CHUNKS && offset + 12 <= bytes.length; n++) {
    const length = bytes.readUInt32BE(offset)
    const next = offset + 12 + length
    if (next > bytes.length) return null
    if (crc32(bytes.subarray(offset + 4, next - 4)) !== bytes.readUInt32BE(next - 4)) return null
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    const data = bytes.subarray(offset + 8, next - 4)
    if (n === 0) {
      if (type !== 'IHDR' || length !== 13) return null
      layout = scanLayout(data)
      if (!layout) return null
    } else if (type === 'PLTE') {
      if (palette || parts.length || layout.color === 0 || layout.color === 4) return null
      if (!length || length % 3 || length > 3 * Math.min(256, 2 ** layout.depth)) return null
      palette = true
    } else if (type === 'IDAT') {
      if (parts.length && offset !== end) return null
      if (layout.color === 3 && !palette) return null
      start ??= offset
      end = next
      parts.push(data)
    } else if (type === 'IEND') {
      if (length || next !== bytes.length || !parts.length) return null
      return { ...layout, start, end, stream: parts.length === 1 ? parts[0] : Buffer.concat(parts) }
    } else if (!METADATA.has(type)) {
      return null
    }
    offset = next
  }
  return null
}

function inflateExact(stream, size) {
  const { buffer, engine } = inflateSync(stream, { info: true, maxOutputLength: size })
  if (buffer.length !== size || engine.bytesWritten !== stream.length) return null
  return buffer
}

function recompress(bytes) {
  const png = pngData(bytes)
  if (!png) return bytes
  const { start, end, stream, size, stride } = png
  const scan = inflateExact(stream, size)
  if (!scan) return bytes
  for (let i = 0; i < size; i += stride) if (scan[i] > 4) return bytes

  const compressed = deflateSync(scan, { level: 9 })
  if (compressed.length + 12 >= end - start) return bytes
  // 连过滤器和填充位也逐字节一致，比只比较显示出来的 RGBA 更严格。
  if (!inflateExact(compressed, size)?.equals(scan)) return bytes

  const out = Buffer.alloc(start + compressed.length + 12 + bytes.length - end)
  bytes.copy(out, 0, 0, start)
  out.writeUInt32BE(compressed.length, start)
  out.write('IDAT', start + 4)
  compressed.copy(out, start + 8)
  const crcOffset = start + 8 + compressed.length
  out.writeUInt32BE(crc32(out.subarray(start + 4, crcOffset)), crcOffset)
  bytes.copy(out, crcOffset + 4, end)
  return out
}

/** 只按签名识别格式，不把文件名或签名当作可解码保证。未优化时原样返回输入 Buffer。 */
export function optimizeImage(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('optimizeImage requires a Buffer')
  const format = imageFormat(buffer)
  let bytes = buffer
  if (format === 'png') {
    try {
      bytes = recompress(buffer)
    } catch (error) {
      if (!['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT', 'ERR_BUFFER_TOO_LARGE'].includes(error.code)) throw error
    }
  }
  return { bytes, format, optimized: bytes !== buffer }
}
