import assert from 'node:assert/strict'
import test from 'node:test'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

import { optimizeImage } from '../lib/next-image.js'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')

function u32(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value)
  return bytes
}

function chunk(type, data = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.from(type), data])
  return Buffer.concat([u32(data.length), body, u32(crc32(body))])
}

function png({ width = 64, height = 16, depth = 8, color = 6, interlace = 0, before = [], after = [],
  scan = Buffer.alloc(16 * 257), stream = deflateSync(scan, { level: 0 }),
  chunks = [chunk('IDAT', stream)] } = {}) {
  return Buffer.concat([signature,
    chunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.from([depth, color, 0, 0, interlace])])),
    ...before, ...chunks, ...after, chunk('IEND'),
  ])
}

function unchanged(source, format) {
  const copy = Buffer.from(source)
  const result = optimizeImage(source)
  assert.equal(result.format, format)
  assert.equal(result.optimized, false)
  assert.equal(result.bytes, source)
  assert.deepEqual(source, copy)
}

test('TeX 位图可能都叫 .png：按字节签名识别，不重编码 JPEG、WebP 和未知格式', () => {
  unchanged(Buffer.from('ffd8ffe10008457869660000ffd9', 'hex'), 'jpeg')
  unchanged(Buffer.from('5249464612000000574542505650384c050000002f0000000000', 'hex'), 'webp')
  unchanged(Buffer.from('RIFF1234WAVE'), 'unknown')
  unchanged(Buffer.from('texfig-123.png'), 'unknown')
  unchanged(Buffer.alloc(0), 'unknown')
})

test('PNG：合并连续 IDAT；RGBA 透明像素、五种过滤器、色彩与尾部文本块均不变', () => {
  const scan = Buffer.alloc(16 * 257)
  for (let y = 0; y < 16; y++) {
    scan[y * 257] = y % 5
    scan[y * 257 + 1] = 255 // 首行首像素有非零 RGB，alpha 为 0
  }
  const stream = deflateSync(scan, { level: 0 })
  const before = [chunk('gAMA', u32(45455)), chunk('sRGB', Buffer.of(0))]
  const after = [chunk('tEXt', Buffer.from('Author\0paper'))]
  const chunks = [chunk('IDAT', stream.subarray(0, 1)), chunk('IDAT', stream.subarray(1))]
  const source = png({ before, after, chunks })
  const copy = Buffer.from(source)
  const { bytes, format, optimized } = optimizeImage(source)
  assert.equal(format, 'png')
  assert.ok(optimized && bytes.length < source.length)
  assert.deepEqual(source, copy)
  const start = bytes.indexOf('IDAT')
  const length = bytes.readUInt32BE(start - 4)
  const data = bytes.subarray(start + 4, start + 4 + length)
  assert.deepEqual(inflateSync(data, { maxOutputLength: scan.length }), scan)
  assert.deepEqual(bytes, png({ before, after, stream: data }))
  unchanged(bytes, 'png')
})

test('PNG：亚字节索引色的填充位、调色板与透明表保留', () => {
  const before = [chunk('PLTE', Buffer.of(255, 0, 0, 0, 255, 0)), chunk('tRNS', Buffer.of(0, 127))]
  const scan = Buffer.alloc(600, Buffer.of(0, 0x55, 0xfe))
  const options = { before, width: 9, height: 200, depth: 1, color: 3, scan }
  const source = png(options)
  const { bytes } = optimizeImage(source)
  assert.ok(bytes.length < source.length)
  assert.deepEqual(bytes, png({ ...options, stream: deflateSync(scan, { level: 9 }) }))
})

test('PNG：未知块、动画、交错或结构损坏时保留整份文件', () => {
  const corrupt = png()
  corrupt[corrupt.length - 1] ^= 1
  const stream = deflateSync(Buffer.alloc(16 * 257), { level: 0 })
  for (const source of [
    png({ before: [chunk('vpAg', Buffer.from('private'))] }),
    png({ after: [chunk('dSIG', Buffer.from('signature'))] }),
    png({ before: [chunk('acTL', Buffer.alloc(8))] }),
    png({ interlace: 1 }), png({ color: 3 }),
    png({ chunks: [chunk('IDAT', stream), chunk('tEXt'), chunk('IDAT')] }),
    png({ chunks: [chunk('IDAT', stream), u32(0xffffffff)] }),
    corrupt, png().subarray(0, -12), Buffer.concat([png(), Buffer.of(1)]),
  ]) unchanged(source, 'png')
})

test('PNG：按 IHDR 限制解压；尺寸失配、非法过滤器、截断或多余压缩数据均不改写', () => {
  const stream = deflateSync(Buffer.alloc(16 * 257), { level: 0 })
  for (const source of [
    png({ width: 0x7fffffff, height: 0x7fffffff }),
    png({ width: 1, height: 1, stream: deflateSync(Buffer.alloc(1024 * 1024)) }),
    png({ height: 17 }), png({ scan: Buffer.alloc(16 * 257, 5) }),
    png({ stream: Buffer.of(1, 2, 3) }), png({ stream: stream.subarray(0, -1) }),
    png({ stream: Buffer.concat([stream, Buffer.of(1, 2, 3)]) }),
  ]) unchanged(source, 'png')
})

test('PNG：有效也不越过扫描数据和块数预算', () => {
  const width = 4 * 1024 * 1024
  const stream = deflateSync(Buffer.alloc(1 + width * 4), { level: 1 })
  unchanged(png({ width, height: 1, stream }), 'png')
  const note = chunk('tEXt', Buffer.from('Note\0test'))
  unchanged(png({ before: Array(4096).fill(note) }), 'png')
})
