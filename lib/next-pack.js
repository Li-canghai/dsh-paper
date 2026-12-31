import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { dirname, join, relative } from 'node:path'
import zlib from 'node:zlib'

// v1: independent Zstd frames of UTF-8 JSON lines | directory | footer.
// Directory entries: u32le rows, stored bytes, raw bytes, then SHA-256 of stored bytes.
// The id hashes the directory + footer: it commits to every frame in order, but
// opening a reader only requires the footer and directory, never the full payload.
const MAGIC = Buffer.from('DSHPACK1')
const FOOTER = 16 // magic, u32le frame count and its complement
const ENTRY = 44
const digest = data => createHash('sha256').update(data).digest()

function requireZstd() {
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('Paper packs require native Zstd support in node:zlib (Node 22.15+ or 23.8+)')
  }
}

export function packPath(root, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new TypeError('Invalid pack id')
  return join(root, 'packs', `${id}.pack`)
}

function check(ok, reason) {
  if (!ok) throw new Error(`Corrupt paper pack: ${reason}`)
}

function readAt(fd, position, size) {
  const data = Buffer.allocUnsafe(size)
  let done = 0
  while (done < size) {
    const n = fs.readSync(fd, data, done, size - done, position + done)
    check(n > 0, 'unexpected EOF')
    done += n
  }
  return data
}

function readDirectory(fd, id) {
  const { size } = fs.fstatSync(fd)
  check(Number.isSafeInteger(size) && size >= FOOTER, 'truncated footer')
  const footer = readAt(fd, size - FOOTER, FOOTER)
  const count = footer.readUInt32LE(8)
  check(footer.subarray(0, 8).equals(MAGIC) && footer.readUInt32LE(12) === 0xffffffff - count, 'invalid footer')
  const payload = size - FOOTER - count * ENTRY
  check(payload >= count, 'invalid directory size')
  const table = readAt(fd, payload, count * ENTRY)
  check(createHash('sha256').update(table).update(footer).digest('hex') === id, 'directory checksum')
  const frames = []
  let offset = 0
  let length = 0
  for (let i = 0; i < table.length; i += ENTRY) {
    const rows = table.readUInt32LE(i)
    const bytes = table.readUInt32LE(i + 4)
    const raw = table.readUInt32LE(i + 8)
    check(rows > 0 && bytes > 0 && raw >= rows && offset + bytes <= payload, 'invalid frame bounds')
    frames.push({ first: length, offset, rows, bytes, raw, hash: table.subarray(i + 12, i + ENTRY) })
    offset += bytes
    length += rows
  }
  check(offset === payload && length <= 0xffffffff, 'invalid payload size or row count')
  return { frames, length }
}

function readFrame(fd, frame) {
  const data = readAt(fd, frame.offset, frame.bytes)
  check(digest(data).equals(frame.hash), 'frame checksum')
  return data
}

function withDirectory(path, id) {
  check(fs.lstatSync(path).isFile(), 'not a regular file')
  const fd = fs.openSync(path, 'r')
  try {
    return { fd, ...readDirectory(fd, id) }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

/** Keep two small frames for alternating structured records and referenced text. */
export function openPack(root, id) {
  requireZstd()
  const { fd, frames, length } = withDirectory(packPath(root, id), id)
  let closed = false
  let cached, previous
  const contains = (frame, i) => frame && i >= frame.first && i < frame.first + frame.lines.length
  return {
    length, cacheKey: id,
    read(index) {
      if (closed) throw new Error('Paper pack is closed')
      if (!Number.isInteger(index) || index < 0 || index >= length) throw new RangeError('Pack index out of range')
      if (contains(previous, index)) [cached, previous] = [previous, cached]
      if (!contains(cached, index)) {
        let lo = 0
        let hi = frames.length
        while (lo + 1 < hi) {
          const mid = Math.floor((lo + hi) / 2)
          if (frames[mid].first <= index) lo = mid
          else hi = mid
        }
        const frame = frames[lo]
        // Avoid concatenating 16 KiB chunks. Leave one byte for end-of-frame
        // detection, but never size the initial allocation to an oversized row.
        const raw = zlib.zstdDecompressSync(readFrame(fd, frame), {
          chunkSize: Math.min(65537, Math.max(1024, frame.raw + 1)), maxOutputLength: frame.raw,
        })
        const lines = raw.toString('utf8').split('\n')
        check(raw.length === frame.raw && lines.length === frame.rows, 'decoded frame size')
        previous = cached?.raw <= 65536 && frame.raw <= 65536 ? cached : undefined
        cached = { first: frame.first, lines, raw: frame.raw }
      }
      // Never expose mutable cached objects to a caller.
      return JSON.parse(cached.lines[index - cached.first])
    },
    close() {
      if (closed) return
      closed = true
      cached = undefined
      previous = undefined
      fs.closeSync(fd)
    }
  }
}

function encode(write, rows, frameBytes, splitAt) {
  const entries = []
  let bytes = 0
  let rawBytes = 0
  let size = 0
  let lines = []
  function flush() {
    if (!lines.length) return
    const data = zlib.zstdCompressSync(lines.join('\n'), {
      params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 }
    })
    const entry = Buffer.alloc(ENTRY)
    entry.writeUInt32LE(lines.length)
    entry.writeUInt32LE(data.length, 4)
    entry.writeUInt32LE(size, 8)
    digest(data).copy(entry, 12)
    entries.push(entry)
    write(data)
    bytes += data.length
    rawBytes += size
    size = 0
    lines = []
  }
  let ordinal = 0
  for (const row of rows) {
    if (splitAt instanceof Set ? splitAt.has(ordinal) : ordinal === splitAt) flush()
    ordinal++
    const line = JSON.stringify(row)
    if (line === undefined) throw new TypeError('Pack row must be JSON serializable')
    const n = Buffer.byteLength(line)
    if (size && size + 1 + n > frameBytes) flush()
    size += n + (lines.length ? 1 : 0)
    lines.push(line)
    if (size >= frameBytes) flush() // Oversized rows own a frame; never split a row.
  }
  flush()
  const footer = Buffer.alloc(FOOTER)
  MAGIC.copy(footer)
  footer.writeUInt32LE(entries.length, 8)
  footer.writeUInt32LE(0xffffffff - entries.length, 12)
  const directory = Buffer.concat([...entries, footer])
  write(directory)
  return {
    id: digest(directory).toString('hex'), bytes: bytes + directory.length, rawBytes,
    length: rows.length, frames: entries.length, codec: 'zstd'
  }
}

// A batch owns all queued bytes until completion. Bound retained data as well as file
// count: oversize objects use the synchronous path instead of another full-size copy.
const MAX_PENDING_BYTES = 16 * 1024 * 1024
export function publicationBatch() {
  const pending = [], published = new Set()
  let bytes = 0
  return {
    published,
    canQueue(size) { return pending.length < 16 && bytes + size <= MAX_PENDING_BYTES },
    get full() { return pending.length >= 16 || bytes >= MAX_PENDING_BYTES },
    enqueue(task, size) {
      bytes += size
      pending.push(task)
    },
    async drain() {
      const results = await Promise.allSettled(pending.splice(0))
      bytes = 0
      const failure = results.find(r => r.status === 'rejected')
      if (failure) throw failure.reason
    },
  }
}

function checkCollision(error, target, verify, id) {
  if (error.code !== 'EEXIST') throw error
  verify(target, id)
}

async function publishAsync(temporary, target, data, verify, id) {
  const file = await fs.promises.open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(data)
      await file.sync()
    } finally { await file.close() }
    try { await fs.promises.link(temporary, target) } catch (error) {
      checkCollision(error, target, verify, id)
    }
  } finally { await fs.promises.unlink(temporary) }
}

function publish(dir, write, pathFor, verify, batch) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  if (relative(dir, fs.realpathSync.native(dir))) throw new Error('Linked object directory')
  const temporary = join(dir, `.${randomUUID()}.tmp`)
  const chunks = []
  let fd, size = 0
  // The compressed size is unknown until encoding. Spill at the first chunk
  // that would exceed the queue budget, without re-encoding earlier frames.
  function stage(chunk) {
    size += chunk.length
    if (fd === undefined && batch?.canQueue(size)) {
      chunks.push(chunk)
      return
    }
    if (fd === undefined) {
      fd = fs.openSync(temporary, 'wx', 0o600)
      for (const previous of chunks) fs.writeFileSync(fd, previous)
      chunks.length = 0
    }
    fs.writeFileSync(fd, chunk)
  }
  try {
    let result
    try {
      result = write(stage)
      if (fd !== undefined) fs.fsyncSync(fd)
    } finally { if (fd !== undefined) fs.closeSync(fd) }
    const target = pathFor(result.id)
    if (batch?.published.has(target)) return result
    if (fd === undefined) {
      // Own a snapshot even when the caller supplied a mutable PDF or image buffer.
      const data = Buffer.concat(chunks, size)
      batch.enqueue(publishAsync(temporary, target, data, verify, result.id), size)
    } else {
      try { fs.linkSync(temporary, target) } catch (error) {
        checkCollision(error, target, verify, result.id)
      }
    }
    batch?.published.add(target)
    return result
  } finally { if (fd !== undefined) fs.unlinkSync(temporary) }
}

export function verifyPack(path, id) {
  const { fd, frames } = withDirectory(path, id)
  try {
    for (const frame of frames) readFrame(fd, frame)
  } finally {
    fs.closeSync(fd)
  }
}

/** frameBytes targets uncompressed UTF-8 bytes, including intra-frame separators. */
export function writePack(root, rows, { frameBytes = 64 * 1024, pending, splitAt } = {}) {
  requireZstd()
  if (!Array.isArray(rows)) throw new TypeError('Pack rows must be an array')
  if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0) throw new RangeError('Invalid frameBytes')
  return publish(join(root, 'packs'), write => encode(write, rows, frameBytes, splitAt), id => packPath(root, id), verifyPack, pending)
}

const EXTENSIONS = new Set(['pdf', 'png', 'jpeg', 'webp', 'unknown', 'attachment'])

export function blobPath(root, id, extension) {
  if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new TypeError('Invalid blob id')
  if (!EXTENSIONS.has(extension)) throw new TypeError('Invalid blob extension')
  return join(root, 'blobs', id.slice(0, 2), `${id}.${extension}`)
}

export function hashFile(path, write) {
  if (!fs.lstatSync(path).isFile()) throw new Error('Not a regular blob file')
  const fd = fs.openSync(path, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!n) break
      const chunk = buffer.subarray(0, n)
      hash.update(chunk)
      write?.(chunk)
    }
    return hash.digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

export function verifyBlob(path, id) {
  if (hashFile(path) !== id) throw new Error('Corrupt blob: checksum mismatch')
}

// File imports use the same atomic publication protocol with fixed-size reads, even for large HTML.
export function publishAttachment(root, path) {
  return publishFile(root, path, 'attachment', hashFile(path))
}

// The inspector has already computed the identity. Check it again while staging;
// no mutable path is retained by a queued task, even across a restart.
export function stagePdf(root, path, id) {
  return publishFile(root, path, 'pdf', id)
}

function publishFile(root, path, extension, id) {
  const target = blobPath(root, id, extension)
  if (fs.existsSync(target)) {
    if (relative(target, fs.realpathSync.native(target))) throw new Error('Linked object path')
    verifyBlob(target, id)
  } else {
    publish(dirname(target), write => {
      if (!fs.statSync(path).size) write(Buffer.alloc(0))
      if (hashFile(path, write) !== id) throw new Error('Source file changed during import')
      return { id }
    }, () => target, verifyBlob)
  }
  return id
}

export function publishBlob(root, bytes, extension, pending, expected) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('Blob bytes must be a Uint8Array')
  const id = digest(bytes).toString('hex')
  if (expected !== undefined && expected !== id) throw new Error('PDF identity mismatch')
  const target = blobPath(root, id, extension)
  if (pending?.published.has(target)) return id
  // Across batches a repeated figure can skip staging entirely, but an existing
  // name alone is not evidence that the object is intact. Races still use link().
  if (extension !== 'pdf' && fs.existsSync(target)) {
    if (relative(target, fs.realpathSync.native(target))) throw new Error('Linked object path')
    verifyBlob(target, id)
    pending?.published.add(target)
    return id
  }
  publish(dirname(target), write => {
    write(bytes)
    return { id }
  }, () => target, verifyBlob, pending)
  return id
}
