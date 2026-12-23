/**
 * 获取层：编号规范化、tar 解析、解包、下载与缓存。
 *
 * 这一层的失败方式最难在生产里复现 —— 目录穿越、坏 checksum、gzip 炸弹、缓存把 v1 的
 * 字节冒充 v2 —— 所以用例按「攻击者能构造什么」来写，而不是按「正常包长什么样」。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'

import { REMOVE_OPTIONS } from './helpers.mjs'

import {
  DEGRADE_REASON,
  eprintCachePath,
  eprintUrl,
  fetchEprint,
  normalizeArxivId,
  pruneEprintCache,
  readTar,
  sanitizeEntryName,
  unpackEprint,
} from '../lib/tex-fetch.js'

/** 一份最小的 TeX 源码内容。 */
const TEX_BODY = '\\documentclass{article}\n\\begin{document}hi\\end{document}'

/** 八进制字段：宽度减一补零，末位 NUL。tar 的规范写法。 */
function octal(value, width) {
  return value.toString(8).padStart(width - 1, '0') + '\0'
}

/** 造一个合法 tar 头（checksum 按规范算：先占位 8 个空格再求和）。 */
function tarHeader(name, size, typeflag = '0') {
  const header = Buffer.alloc(512)
  header.write(name.slice(0, 100), 0, 'latin1')
  header.write(octal(0o644, 8), 100, 8, 'latin1')
  header.write(octal(0, 8), 108, 8, 'latin1')
  header.write(octal(0, 8), 116, 8, 'latin1')
  header.write(octal(size, 12), 124, 12, 'latin1')
  header.write(octal(0, 12), 136, 12, 'latin1')
  header.write('        ', 148, 8, 'latin1')
  header.write(typeflag, 156, 1, 'latin1')
  header.write('ustar', 257, 5, 'latin1')
  header.write('00', 263, 2, 'latin1')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1')
  return header
}

/** 数据块补齐到 512 的整数倍。 */
function padBlock(buffer) {
  const remainder = buffer.length % 512
  if (remainder === 0) return buffer
  return Buffer.concat([buffer, Buffer.alloc(512 - remainder)])
}

/** pax 扩展记录：长度前缀，且长度包含它自己（固定点迭代两位就够）。 */
function paxRecord(key, value) {
  const body = ' ' + key + '=' + value + '\n'
  let length = body.length + 2
  for (let index = 0; index < 4; index += 1) length = body.length + String(length).length
  return String(length) + body
}

/** 按条目表造 tar；解包侧只该看见普通文件。 */
function makeTar(entries) {
  const blocks = []
  for (const entry of entries) {
    const data = Buffer.from(entry.content ?? '', 'utf8')
    if (entry.paxName) {
      const pax = Buffer.from(paxRecord('path', entry.paxName), 'utf8')
      blocks.push(tarHeader('././@PaxHeader', pax.length, 'x'), padBlock(pax))
    }
    if (entry.longName) {
      const name = Buffer.from(entry.longName + '\0', 'utf8')
      blocks.push(tarHeader('././@LongLink', name.length, 'L'), padBlock(name))
    }
    blocks.push(tarHeader(entry.name ?? '', data.length, entry.typeflag ?? '0'), padBlock(data))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-tex-fetch-'))
  // 🔴 清理必须带重试。Windows 上 Defender/索引器会短暂占住刚建的目录，不带 maxRetries 时
  // rm 抛 EBUSY/EPERM、t.after rejected、整个文件被判失败 —— 已实测踩过一次：字面量留在
  // 临时区一个空目录，而闸门报的是「测试失败」，看不出是句柄抖动。
  t.after(() => rm(dir, REMOVE_OPTIONS))
  return dir
}

test('normalizeArxivId：裸编号、带版本、abs/pdf 链接、老式编号都认', () => {
  assert.deepEqual(normalizeArxivId('2401.04088'), { id: '2401.04088', version: '' })
  assert.deepEqual(normalizeArxivId('2401.04088v2'), { id: '2401.04088', version: 'v2' })
  assert.deepEqual(normalizeArxivId(' 1706.03762 '), { id: '1706.03762', version: '' })
  assert.deepEqual(normalizeArxivId('https://arxiv.org/abs/1706.03762'), { id: '1706.03762', version: '' })
  assert.deepEqual(normalizeArxivId('https://arxiv.org/pdf/1706.03762v5'), { id: '1706.03762', version: 'v5' })
  assert.deepEqual(normalizeArxivId('https://arxiv.org/pdf/1706.03762v5.pdf'), { id: '1706.03762', version: 'v5' })
  // 老式编号：2015 年前的论文全是这种，库里有 1994 年的条目。
  assert.deepEqual(normalizeArxivId('hep-th/9901001'), { id: 'hep-th/9901001', version: '' })
  assert.deepEqual(normalizeArxivId('math.GT/0309136v1'), { id: 'math.GT/0309136', version: 'v1' })
  assert.equal(normalizeArxivId('not-an-id'), null)
  assert.equal(normalizeArxivId(''), null)
  assert.equal(normalizeArxivId(undefined), null)
})

test('eprintUrl：带版本下的是那一版，不带版本下最新版', () => {
  assert.equal(eprintUrl('2401.04088'), 'https://arxiv.org/e-print/2401.04088')
  assert.equal(eprintUrl('2401.04088', 'v2'), 'https://arxiv.org/e-print/2401.04088v2')
})

test('sanitizeEntryName：绝对路径、盘符、任何双点段、控制字符一律拒绝', () => {
  assert.equal(sanitizeEntryName('main.tex'), 'main.tex')
  assert.equal(sanitizeEntryName('sections/intro.tex'), 'sections/intro.tex')
  assert.equal(sanitizeEntryName('./main.tex'), 'main.tex')
  assert.equal(sanitizeEntryName('w\\evil.tex'), 'w/evil.tex')
  assert.equal(sanitizeEntryName('..' + '/' + 'evil.tex'), null)
  assert.equal(sanitizeEntryName('a/../..' + '/' + 'evil.tex'), null)
  assert.equal(sanitizeEntryName('/etc/passwd'), null)
  assert.equal(sanitizeEntryName('C:/windows/evil.tex'), null)
  assert.equal(sanitizeEntryName('a/\u0000b.tex'), null)
  assert.equal(sanitizeEntryName(''), null)
  assert.equal(sanitizeEntryName('.'), null)
})

test('readTar：普通文件按顺序解出，目录与链接跳过', () => {
  const tar = makeTar([
    { name: 'main.tex', content: TEX_BODY },
    { name: 'sections/', typeflag: '5' },
    { name: 'sections/a.tex', content: 'A' },
    { name: 'link.tex', typeflag: '2' },
  ])
  const files = readTar(tar)
  assert.deepEqual(files.map(file => file.name), ['main.tex', 'sections/a.tex'])
  assert.equal(files[0].bytes.toString('utf8'), TEX_BODY)
})

test('readTar：pax 与 GNU 长名都能还原出完整路径', () => {
  const longName = 'sections/very-long-directory-name-that-exceeds-one-hundred-characters/chapter-' + 'x'.repeat(60) + '.tex'
  assert.ok(longName.length > 100)
  const pax = readTar(makeTar([{ name: 'short.tex', content: 'P', paxName: longName }]))
  assert.equal(pax[0].name, longName)
  const gnu = readTar(makeTar([{ name: 'short.tex', content: 'G', longName: 'gnu/' + 'y'.repeat(120) + '.tex' }]))
  assert.ok(gnu[0].name.startsWith('gnu/'))
  assert.ok(gnu[0].name.endsWith('.tex'))
})

test('readTar：头 checksum 不对、数据块越界都报错', () => {
  const good = makeTar([{ name: 'main.tex', content: TEX_BODY }])
  const corrupt = Buffer.from(good)
  corrupt[0] = 'X'.charCodeAt(0)
  assert.throws(() => readTar(corrupt), /tar 头校验失败/)
  // 声明 4096 字节却只给 512：必须报错，而不是把后面的块当成内容读。
  const oversized = Buffer.concat([tarHeader('big.tex', 4096), Buffer.alloc(512)])
  assert.throws(() => readTar(oversized), /tar 条目越界/)
})

test('unpackEprint：gzip(tar)、裸 tar、裸单 tex 三种形态都认', () => {
  const tar = makeTar([{ name: 'main.tex', content: TEX_BODY }])
  assert.equal(unpackEprint(gzipSync(tar)).length, 1)
  assert.equal(unpackEprint(tar).length, 1)
  const bare = unpackEprint(Buffer.from(TEX_BODY, 'utf8'))
  assert.equal(bare.length, 1)
  assert.equal(bare[0].name, 'main.tex')
})

test('unpackEprint：空包、坏 gzip、HTML 错误页都返回空数组（上层据此判 no-tex）', () => {
  assert.deepEqual(unpackEprint(Buffer.alloc(0)), [])
  assert.deepEqual(unpackEprint(gzipSync(Buffer.from('<html>oops</html>'))), [])
  assert.deepEqual(unpackEprint(Buffer.from('<html><body>404</body></html>')), [])
})

test('fetchEprint：成功时返回文件表，并把字节写进缓存', async t => {
  const cacheDir = await tempDir(t)
  const body = gzipSync(makeTar([{ name: 'main.tex', content: TEX_BODY }]))
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return { ok: true, status: 200, arrayBuffer: async () => body }
  }
  const first = await fetchEprint({ id: '2401.04088', version: 'v2', fetchImpl, cacheDir })
  assert.equal(first.state, 'ready')
  assert.equal(first.source, 'network')
  assert.equal(first.files.length, 1)
  assert.equal(calls, 1)

  // 第二次同编号同版本必须走缓存，一次网络都不发。
  const second = await fetchEprint({ id: '2401.04088', version: 'v2', fetchImpl, cacheDir })
  assert.equal(second.state, 'ready')
  assert.equal(second.source, 'cache')
  assert.equal(calls, 1)
})

test('fetchEprint：缓存按编号+版本键控，换版本必须重新下载', async t => {
  const cacheDir = await tempDir(t)
  const body = gzipSync(makeTar([{ name: 'main.tex', content: TEX_BODY }]))
  const urls = []
  const fetchImpl = async url => {
    urls.push(url)
    return { ok: true, status: 200, arrayBuffer: async () => body }
  }
  await fetchEprint({ id: '2401.04088', version: 'v1', fetchImpl, cacheDir })
  await fetchEprint({ id: '2401.04088', version: 'v2', fetchImpl, cacheDir })
  assert.deepEqual(urls, [
    'https://arxiv.org/e-print/2401.04088v1',
    'https://arxiv.org/e-print/2401.04088v2',
  ])
  assert.notEqual(eprintCachePath(cacheDir, '2401.04088', 'v1'), eprintCachePath(cacheDir, '2401.04088', 'v2'))
})

test('fetchEprint：404 判 network，包里没有源码判 no-tex，两者都不抛错', async t => {
  const cacheDir = await tempDir(t)
  const notFound = await fetchEprint({
    id: '1412.6980',
    fetchImpl: async () => ({ ok: false, status: 404 }),
    cacheDir,
  })
  assert.equal(notFound.state, 'degraded')
  assert.equal(notFound.reason, DEGRADE_REASON.NETWORK)

  // 200 + 一个 HTML 登录页：下载成功但里面没有源码，必须判 no-tex 而不是当成成功。
  const html = await fetchEprint({
    id: '1412.6980',
    fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => Buffer.from('<html>login</html>') }),
    cacheDir,
  })
  assert.equal(html.state, 'degraded')
  assert.equal(html.reason, DEGRADE_REASON.NO_TEX)
})

test('fetchEprint：网络抛错时按退避重试，三次都失败才降级', async t => {
  const cacheDir = await tempDir(t)
  let calls = 0
  const waits = []
  const result = await fetchEprint({
    id: '2401.04088',
    cacheDir,
    fetchImpl: async () => {
      calls += 1
      throw new Error('ECONNRESET')
    },
    sleep: async ms => { waits.push(ms) },
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.NETWORK)
  assert.equal(calls, 3)
  // 两次重试各等一次，且第二次比第一次久（指数退避）。
  assert.equal(waits.length, 2)
  assert.ok(waits[1] > waits[0], '第二次退避应长于第一次：' + JSON.stringify(waits))
  assert.match(result.detail, /下载源码失败/)
})

test('fetchEprint：一次抖动之后重试成功，结果是 ready 而不是降级', async t => {
  // 真实场景：一次性跑 60 篇里有 11 篇报 "fetch failed"，隔一会儿单独重试全部成功。
  const cacheDir = await tempDir(t)
  const body = gzipSync(makeTar([{ name: 'main.tex', content: TEX_BODY }]))
  let calls = 0
  const result = await fetchEprint({
    id: '2401.04088',
    cacheDir,
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) throw new Error('fetch failed')
      return { ok: true, status: 200, arrayBuffer: async () => body }
    },
    sleep: async () => {},
  })
  assert.equal(result.state, 'ready')
  assert.equal(result.source, 'network')
  assert.equal(calls, 2)
})

test('fetchEprint：404 一次就放弃；429 按 Retry-After 等待后重试；5xx 也重试', async t => {
  const cacheDir = await tempDir(t)
  const body = gzipSync(makeTar([{ name: 'main.tex', content: TEX_BODY }]))

  let notFoundCalls = 0
  const notFound = await fetchEprint({
    id: '1412.6980',
    cacheDir,
    fetchImpl: async () => { notFoundCalls += 1; return { ok: false, status: 404 } },
    sleep: async () => {},
  })
  assert.equal(notFound.state, 'degraded')
  assert.equal(notFoundCalls, 1)

  const waits = []
  let limitedCalls = 0
  const limited = await fetchEprint({
    id: '1412.6980',
    cacheDir,
    fetchImpl: async () => {
      limitedCalls += 1
      if (limitedCalls === 1) {
        return { ok: false, status: 429, headers: { get: name => (name === 'retry-after' ? '2' : null) } }
      }
      return { ok: true, status: 200, arrayBuffer: async () => body }
    },
    sleep: async ms => { waits.push(ms) },
  })
  assert.equal(limited.state, 'ready')
  assert.deepEqual(waits, [2000])

  let serverCalls = 0
  const serverWaits = []
  // 换一个编号：上一步已经把 1412.6980 写进缓存，同编号会直接命中缓存而不发请求。
  const serverError = await fetchEprint({
    id: '2501.00001',
    cacheDir,
    fetchImpl: async () => { serverCalls += 1; return { ok: false, status: 503 } },
    sleep: async ms => { serverWaits.push(ms) },
  })
  assert.equal(serverError.state, 'degraded')
  assert.equal(serverCalls, 3)
  assert.equal(serverWaits.length, 2)
})

test('fetchEprint：编号不合法时直接降级，不发请求', async t => {
  const cacheDir = await tempDir(t)
  let calls = 0
  const result = await fetchEprint({ id: 'nope', cacheDir, fetchImpl: async () => { calls += 1; throw new Error('no') } })
  assert.equal(result.state, 'degraded')
  assert.equal(calls, 0)
})

test('pruneEprintCache：超上限按 mtime 删最旧的，未超限时不动任何文件', async t => {
  const cacheDir = await tempDir(t)
  const names = ['old.bin', 'mid.bin', 'new.bin']
  for (const [index, name] of names.entries()) {
    await writeFile(join(cacheDir, name), Buffer.alloc(1000))
    const when = new Date(Date.now() - (names.length - index) * 60_000)
    await utimes(join(cacheDir, name), when, when)
  }
  // 总量 3000，上限 2000：必须删掉最旧的一份。
  const result = await pruneEprintCache(cacheDir, 2000)
  assert.equal(result.removed, 1)
  assert.ok(result.bytes <= 2000)

  const under = await pruneEprintCache(cacheDir, 10_000_000)
  assert.equal(under.removed, 0)
})
