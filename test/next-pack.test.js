import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { blobPath, openPack, packPath, publicationBatch, publishBlob, writePack } from '../lib/next-pack.js'

function fixture() {
  const base = join(import.meta.dirname, '..')
  const batch = join(base, '.tmp', 'frames')
  for (const dir of [join(base, '.tmp'), batch]) {
    fs.mkdirSync(dir, { recursive: true })
    assert.ok(fs.lstatSync(dir).isDirectory() && fs.statSync(dir).dev === fs.statSync(base).dev)
  }
  return fs.mkdtempSync(join(batch, 'pack-'))
}

const supported = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
const packTest = supported ? test : test.skip

test('pack import is safe without native Zstd; calls fail explicitly', () => {
  const root = fixture()
  const original = zlib.zstdCompressSync
  try {
    zlib.zstdCompressSync = undefined
    assert.throws(() => writePack(root, []), /native Zstd/)
    assert.throws(() => openPack(root, '0'.repeat(64)), /native Zstd/)
    assert.deepEqual(fs.readdirSync(root), [])
  } finally {
    if (original === undefined) delete zlib.zstdCompressSync
    else zlib.zstdCompressSync = original
  }
})

packTest('byte boundaries, oversized rows, nested values, two independent windows and close', t => {
  const root = fixture()
  const first = { text: '中文🌍\n\r\0', links: [{ value: 'e\u0301' }, null, true] }
  const rows = [first, first, { text: '正文'.repeat(50000) }, [], null, false, 0, '', ['end']]
  const frameBytes = Buffer.byteLength(JSON.stringify(first)) * 2 + 1
  const pack = writePack(root, rows, { frameBytes })
  assert.equal(pack.frames, 3)
  assert.equal(writePack(root, rows, { frameBytes: frameBytes - 1 }).frames, 4)
  assert.equal(pack.length, rows.length)
  const a = openPack(root, pack.id)
  const b = openPack(root, pack.id)
  t.after(() => { a.close(); b.close() })
  assert.equal(a.length, rows.length)
  for (const i of [8, 1, 2, 0, 5, 6, 7, 4, 3]) assert.deepEqual(a.read(i), rows[i])
  b.read(0).links[0].value = 'changed'
  assert.deepEqual(b.read(0), first)
  for (const i of [-1, rows.length, 1.1, NaN]) assert.throws(() => a.read(i), RangeError)
  a.close()
  assert.throws(() => a.read(0), /closed/)
  assert.deepEqual(b.read(2), rows[2])
})

packTest('decompression sizes the first chunk to the checked frame, bounded even for oversized rows', t => {
  const root = fixture()
  const rows = ['中', 'a'.repeat(32766), 'b'.repeat(65534), 'c'.repeat(200000)]
  const pack = writePack(root, rows, { frameBytes: 1 })
  const limits = [], decode = zlib.zstdDecompressSync
  t.mock.method(zlib, 'zstdDecompressSync', (bytes, options) => {
    limits.push([options.maxOutputLength, options.chunkSize])
    return decode(bytes, options)
  })
  const reader = openPack(root, pack.id)
  try { assert.deepEqual(rows.map((_, i) => reader.read(i)), rows) } finally { reader.close() }
  assert.deepEqual(limits, [[5, 1024], [32768, 32769], [65536, 65537], [200002, 65537]])
})

packTest('default 64 KiB target, compression and measured read amplification', t => {
  const root = fixture()
  const rows = Array.from({ length: 2048 }, (_, i) => ({ i,
    hash: createHash('sha256').update(String(i)).digest('hex'),
    text: 'A synthetic paragraph. 中文检索。'.repeat(12) }))
  const pack = writePack(root, rows)
  assert.equal(pack.codec, 'zstd')
  assert.equal(pack.bytes, fs.statSync(packPath(root, pack.id)).size)
  assert.ok(pack.bytes < pack.rawBytes / 2)
  assert.equal(pack.frames, Math.ceil(rows.length / Math.floor(65536 / (Buffer.byteLength(JSON.stringify(rows.at(-1))) + 1))))
  let bytes = 0
  const read = fs.readSync
  t.mock.method(fs, 'readSync', (...args) => {
    const n = read(...args)
    bytes += n
    return n
  })
  t.mock.method(fs, 'readFileSync', () => assert.fail('whole-pack read'))
  const handle = openPack(root, pack.id)
  t.after(() => handle.close())
  const indexBytes = bytes
  assert.ok(indexBytes > 0 && indexBytes < pack.bytes / 10)
  assert.deepEqual(handle.read(0), rows[0])
  assert.ok(bytes > indexBytes && bytes < pack.bytes / 4)
  const firstRead = bytes
  assert.deepEqual(handle.read(1), rows[1])
  assert.equal(bytes, firstRead)
  for (let j = 0; j < 100; j++) {
    const i = (j * 739 + 53) % rows.length
    assert.deepEqual(handle.read(i), rows[i])
  }
  t.diagnostic(`synthetic: ${pack.rawBytes} raw bytes, ${pack.bytes} stored, ${pack.frames} frames, ${indexBytes} index bytes, ${firstRead} bytes through first read`)
})

packTest('empty pack, invalid id, bad options and serialization failure leave no partial publication', t => {
  const root = fixture()
  assert.throws(() => openPack(root, '../bad'), /Invalid pack id/)
  for (const frameBytes of [0, -1, 0.5, Infinity]) assert.throws(() => writePack(root, [], { frameBytes }), RangeError)
  const pack = writePack(root, [])
  const handle = openPack(root, pack.id)
  t.after(() => handle.close())
  assert.equal(handle.length, 0)
  assert.throws(() => handle.read(0), RangeError)
  assert.throws(() => writePack(root, [1, undefined], { frameBytes: 1 }), /JSON serializable/)
  assert.throws(() => writePack(root, [1, 2n], { frameBytes: 1 }), TypeError)
  assert.deepEqual(fs.readdirSync(join(root, 'packs')), [`${pack.id}.pack`])
})

packTest('publication racing an earlier writer never replaces its file', t => {
  const root = fixture()
  const rows = [{ text: 'first' }, { text: 'second' }]
  let winner, inode
  const racing = { get text() {
    winner = writePack(root, rows, { frameBytes: 1 })
    inode = fs.statSync(packPath(root, winner.id), { bigint: true }).ino
    return rows[1].text
  } }
  const later = writePack(root, [rows[0], racing], { frameBytes: 1 })
  assert.deepEqual(later, winner)
  assert.equal(fs.statSync(packPath(root, later.id), { bigint: true }).ino, inode)
  assert.deepEqual(fs.readdirSync(join(root, 'packs')), [`${winner.id}.pack`])
  const handle = openPack(root, winner.id)
  t.after(() => handle.close())
  assert.deepEqual(handle.read(1), rows[1])
  assert.notEqual(writePack(root, rows.toReversed(), { frameBytes: 1 }).id, winner.id)
})

packTest('bad directory, truncation and corrupt frame are detected; no silent repair or reuse', t => {
  const root = fixture()
  const rows = ['one', 'two', 'three']
  const { id } = writePack(root, rows, { frameBytes: 1 })
  const original = fs.readFileSync(packPath(root, id))
  function inject(bytes) {
    const copy = fixture()
    fs.mkdirSync(join(copy, 'packs'))
    fs.writeFileSync(packPath(copy, id), bytes, { flag: 'wx' })
    return copy
  }
  const directory = Buffer.from(original)
  directory[directory.length - 17] ^= 1
  assert.throws(() => openPack(inject(directory), id), /directory checksum/)
  assert.throws(() => openPack(inject(original.subarray(0, -1)), id), /Corrupt paper pack/)
  const damaged = Buffer.from(original)
  damaged[0] ^= 1
  const copy = inject(damaged)
  const handle = openPack(copy, id)
  t.after(() => handle.close())
  assert.equal(handle.read(2), rows[2])
  assert.throws(() => handle.read(0), /frame checksum/)
  assert.throws(() => writePack(copy, rows, { frameBytes: 1 }), /frame checksum/)
  assert.deepEqual(fs.readFileSync(packPath(copy, id)), damaged)
})

test('originals use byte identity, allowlisted extensions and verified immutable reuse', () => {
  const root = fixture()
  const bytes = Buffer.alloc(150000, 0x9b)
  const id = createHash('sha256').update(bytes).digest('hex')
  for (const ext of ['pdf', 'png', 'jpeg', 'webp', 'unknown']) {
    const target = blobPath(root, id, ext)
    assert.equal(target, join(root, 'blobs', id.slice(0, 2), `${id}.${ext}`))
    assert.equal(publishBlob(root, bytes, ext), id)
    const inode = fs.statSync(target, { bigint: true }).ino
    assert.equal(publishBlob(root, new Uint8Array(bytes), ext), id)
    assert.equal(fs.statSync(target, { bigint: true }).ino, inode)
    assert.deepEqual(fs.readFileSync(target), bytes)
  }
  assert.throws(() => blobPath(root, '../a', 'pdf'), /Invalid blob id/)
  for (const ext of ['PDF', '.png', 'jpg', 'pdf/../file', ['png'], null]) {
    assert.throws(() => publishBlob(root, bytes, ext), /Invalid blob extension/)
  }
})

test('same-size corrupt original is never overwritten or reused', () => {
  const root = fixture()
  const bytes = Buffer.from('original')
  const id = createHash('sha256').update(bytes).digest('hex')
  const dir = join(root, 'blobs', id.slice(0, 2))
  const target = blobPath(root, id, 'pdf')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(target, 'damaged!', { flag: 'wx' })
  assert.throws(() => publishBlob(root, bytes, 'pdf'), /checksum mismatch/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'damaged!')
  assert.deepEqual(fs.readdirSync(dir), [`${id}.pdf`])
})

packTest('queued pack spills mid-frame sequence without changing byte identity; oversized blob stays synchronous', async () => {
  const root = fixture(), serial = fixture()
  const batch = publicationBatch()
  const rows = [1, 2, 3, 4]
  const expected = writePack(serial, rows, { frameBytes: 1 })
  // Leave room for one compressed frame, not the next frame or the directory.
  const fill = Buffer.alloc(16 * 1024 * 1024 - 15, 7)
  const id = publishBlob(root, fill, 'pdf', batch)
  const actual = writePack(root, rows, { frameBytes: 1, pending: batch })
  assert.deepEqual(actual, expected)
  assert.deepEqual(fs.readFileSync(packPath(root, actual.id)), fs.readFileSync(packPath(serial, expected.id)))
  await batch.drain()
  assert.deepEqual(fs.readFileSync(blobPath(root, id, 'pdf')), fill)
  const big = Buffer.alloc(16 * 1024 * 1024 + 1, 8)
  const blob = publishBlob(root, big, 'pdf', batch)
  assert.equal(fs.statSync(blobPath(root, blob, 'pdf')).size, big.length)
  await batch.drain()
})

test('verified cross-batch figure reuse never stages or trusts a damaged target', async t => {
  const root = fixture(), bytes = Buffer.from('asset')
  const id = publishBlob(root, bytes, 'png')
  const target = blobPath(root, id, 'png')
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    assert.notEqual(flags, 'wx')
    return open(path, flags, ...args)
  })
  t.mock.method(fs.promises, 'open', () => assert.fail('unexpected staging'))
  const batch = publicationBatch()
  assert.equal(publishBlob(root, bytes, 'png', batch), id)
  await batch.drain()
  fs.writeFileSync(target, 'ERROR')
  assert.throws(() => publishBlob(root, bytes, 'png', publicationBatch()), /checksum mismatch/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'ERROR')
})
