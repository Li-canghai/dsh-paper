import zlib from 'node:zlib'

// Existing rows are JSON text. New BLOBs carry the exact decoded byte length,
// followed by one checksummed Zstd frame. Skip large allocations and marginal wins.
const MAX = 16 * 1024 * 1024
const options = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1, [zlib.constants.ZSTD_c_compressionLevel]: 1 } }

export function compactJson(json, textOnly = false, minimum = 1024) {
  const size = Buffer.byteLength(json)
  if (size < minimum || size > MAX || !zlib.zstdCompressSync) return json
  const frame = zlib.zstdCompressSync(json, options)
  const bytes = frame.length + 4
  if ((textOnly ? 3 + 4 * Math.ceil(bytes / 3) : bytes) > size * 0.875) return json
  const data = Buffer.allocUnsafe(bytes)
  data.writeUInt32LE(size)
  frame.copy(data, 4)
  return textOnly ? 'z1:' + data.toString('base64') : data
}

export function parseJson(value) {
  if (typeof value === 'string') {
    if (!value.startsWith('z1:')) return JSON.parse(value)
    value = Buffer.from(value.slice(3), 'base64')
  }
  const data = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  const size = data.length > 4 && data.readUInt32LE(0)
  if (!size || size > MAX) throw new Error('Invalid compact JSON length')
  const raw = zlib.zstdDecompressSync(data.subarray(4), {
    chunkSize: Math.min(16384, Math.max(size, 1024)), maxOutputLength: size, params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 },
  })
  if (raw.length !== size) throw new Error('Invalid compact JSON length')
  return JSON.parse(raw.toString('utf8'))
}
