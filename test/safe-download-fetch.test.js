import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'

import { createBoundedDownloader, createPinnedHttpFetch, isBlockedIp, isPdfContentType, readBoundedBody } from '../lib/safe-download-fetch.js'
import { resolvePdfSource } from '../lib/source-resolver.js'
import { tempRoot, withTimeout } from './helpers.mjs'

async function listenServer(t, handler) {
  const server = http.createServer(handler)
  const sockets = new Set()
  server.on('connection', sock => { sockets.add(sock); sock.on('close', () => sockets.delete(sock)) })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    for (const sock of sockets) { try { sock.destroy() } catch {} }
    await new Promise(resolve => server.close(resolve))
  })
  const port = server.address().port
  return { server, port, sockets, origin: 'http://127.0.0.1:' + port }
}

test('CR-09 isBlockedIp 覆盖环回/私网/CGNAT/链路本地/保留段与 IPv4-mapped IPv6，公网放行', { timeout: 20000 }, () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.9', '192.168.1.5', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '192.0.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '2002:7f00:1::', '64:ff9b::7f00:1', '2001::1', '2001:db8::1', 'ff00::1']) {
    assert.equal(isBlockedIp(ip), true, '应拒绝: ' + ip)
  }
  for (const ip of ['93.184.216.34', '2606:4700::1111']) assert.equal(isBlockedIp(ip), false, '应放行: ' + ip)
})

test('CR-09 真 http.request lookup ABI 双分支 + 固定 pinnedAddress + 原 Host 头 + lookupImpl 只查一次', { timeout: 20000 }, async t => {
  let hostHeader = ''
  const srv = await listenServer(t, (req, res) => { hostHeader = req.headers.host; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok-body') })
  const origRequest = http.request
  let capturedLookup = null
  const m = t.mock.method(http, 'request', (opts, cb) => { capturedLookup = opts.lookup; return origRequest(opts, cb) })
  syncBuiltinESMExports()
  t.after(() => { m.mock.restore(); syncBuiltinESMExports() })

  let lookupCalls = 0
  const lookupImpl = async hostname => { lookupCalls += 1; assert.equal(hostname, 'example.test'); return [{ address: '127.0.0.1', family: 4 }] }
  const pinned = createPinnedHttpFetch({ lookupImpl, allowPrivateHosts: ['example.test'] })
  const url = 'http://example.test:' + srv.port + '/hello?q=token123'
  const res = await withTimeout(pinned(url, { signal: new AbortController().signal }), 3000, 'pinned http request')
  assert.equal(res.status, 200)
  assert.equal(await res.text(), 'ok-body')
  assert.equal(lookupCalls, 1, 'lookupImpl 只调用 1 次')
  assert.equal(hostHeader, 'example.test:' + srv.port, 'Host 头保留原域名含端口')
  assert.equal(typeof capturedLookup, 'function')
  const allRes = await new Promise((resolve, reject) => capturedLookup('example.test', { all: true }, (err, v) => err ? reject(err) : resolve(v)))
  assert.deepEqual(allRes, [{ address: '127.0.0.1', family: 4 }], 'opts.all=true 返回 {address,family} 数组')
  const single = await new Promise((resolve, reject) => capturedLookup('example.test', { all: false }, (...args) => { if (args[0]) reject(args[0]); else resolve(args.slice(1)) }))
  assert.deepEqual(single, ['127.0.0.1', 4], 'opts.all=false 回三参回调')
  assert.equal(lookupCalls, 1, '直调 lookup 不触发任何二次 DNS')
})

test('CR-09 私网字面量、私网 DNS、公私混合 DNS 一律 fail-closed 拒绝且不发 HTTP 请求', { timeout: 20000 }, async () => {
  let requests = 0
  const pinnedPrivate = createPinnedHttpFetch({ lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }], allowPrivateHosts: [] })
  await assert.rejects(pinnedPrivate('http://10.0.0.5/a.pdf'), /私网|保留/)
  await assert.rejects(pinnedPrivate('http://mixed.test/a.pdf'), /私网|保留/)
  const mixed = createPinnedHttpFetch({ lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }] })
  await assert.rejects(mixed('http://mixed.test/a.pdf'), /私网|保留/)
  const bounded = createBoundedDownloader({ fetchImpl: async () => { requests += 1; return new Response('x') } })
  await assert.rejects(bounded('http://127.0.0.1/private.pdf', { maxBytes: 100 }), /私网|保留/)
  assert.equal(requests, 0, '私网目标不发任何请求')
})

test('CR-09 重定向逐跳校验：相对 Location 按当前 URL 解析且下一跳 DNS 翻私网即拦、跳 169.254 即拦，第 2 跳均不发请求', { timeout: 20000 }, async () => {
  // 相对 Location：第 1 跳公网，第 2 跳同主机 DNS 变成 10.0.0.5（DNS rebinding）
  let dnsCalls = 0
  const seenHosts = []
  const lookupImpl = async host => {
    seenHosts.push(host)
    dnsCalls += 1
    return dnsCalls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '10.0.0.5', family: 4 }]
  }
  const fetched = []
  const relDownloader = createBoundedDownloader({
    fetchImpl: async u => { fetched.push(u); return new Response(null, { status: 302, headers: { location: '/internal.pdf' } }) },
    lookupImpl,
  })
  await assert.rejects(relDownloader('http://rebind.test/start', { maxBytes: 1024 }), /私网|保留/)
  assert.equal(fetched.length, 1, '第 2 跳未发请求')
  assert.deepEqual(seenHosts, ['rebind.test', 'rebind.test'], '每跳重新解析，第二跳主机名来自解析后的相对 URL')

  // 绝对跳转到云元数据 IP
  const fetched2 = []
  const absDownloader = createBoundedDownloader({
    fetchImpl: async u => { fetched2.push(u); return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }) },
  })
  await assert.rejects(absDownloader('http://public.test/start', { maxBytes: 1024 }), /私网|保留/)
  assert.equal(fetched2.length, 1)

  // 正常相对跳转 302 -> 200 PDF
  const okDl = createBoundedDownloader({ fetchImpl: async u => u.endsWith('/a/start')
    ? new Response(null, { status: 302, headers: { location: '../files/p.pdf' } })
    : new Response('%PDF-1.7 redirected', { status: 200 }) })
  const ok = await withTimeout(okDl('http://public.test/a/start', { maxBytes: 1024 }), 3000, 'redirect ok')
  assert.equal(ok.url, 'http://public.test/files/p.pdf', 'new URL(location, currentUrl) 正确解析相对路径')
  assert.equal(ok.bytes.toString(), '%PDF-1.7 redirected')
})

test('CR-09 流式超限调用 reader.cancel 销毁底层 Node 流；真 HTTP Content-Length 预检立即拒绝并关闭服务端 socket', { timeout: 20000 }, async t => {
  let destroyCalls = 0
  const nodeReadable = new Readable({
    read() { this.push(Buffer.alloc(1024 * 1024, 0x61)) },
  })
  const origDestroy = nodeReadable.destroy.bind(nodeReadable)
  nodeReadable.destroy = (...args) => { destroyCalls += 1; return origDestroy(...args) }
  t.after(() => { nodeReadable.destroy() })
  const dl = createBoundedDownloader({ fetchImpl: async () => new Response(Readable.toWeb(nodeReadable), { status: 200 }) })
  await assert.rejects(withTimeout(dl('https://cdn.example/infinite.pdf', { maxBytes: 3 * 1024 * 1024 }), 3000, 'stream cap'), /超过大小上限/)
  assert.equal(nodeReadable.destroyed, true, '底层 Node 流 destroyed=true')
  assert.ok(destroyCalls >= 1, 'cancel 触发了底层 destroy')

  let sawRequest = false
  const srv = await listenServer(t, (req, res) => {
    sawRequest = true
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': '999999999' })
    res.write(Buffer.alloc(1024))
  })
  let socketClosed = false
  srv.server.on('connection', sock => sock.once('close', () => { socketClosed = true }))
  const pinned = createPinnedHttpFetch({ allowPrivateHosts: ['127.0.0.1'] })
  const bounded = createBoundedDownloader({ fetchImpl: pinned, allowPrivateHosts: ['127.0.0.1'] })
  await assert.rejects(withTimeout(bounded(srv.origin + '/big.pdf', { maxBytes: 1024 }), 3000, 'content-length precheck'), /超过大小上限|Content-Length/)
  assert.equal(sawRequest, true)
  const closeDeadline = Date.now() + 3000
  while (!socketClosed && Date.now() < closeDeadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(socketClosed, true, 'Content-Length 预检取消流后服务端观测到 socket 关闭')
})

test('CR-09 慢头超时与外部 signal abort：连接及时销毁、Promise 快速 reject；无 body 旧测试桩正常下载落盘', { timeout: 20000 }, async t => {
  const srv = await listenServer(t, () => { /* 永不回 header */ })
  let serverSocketClosed = false
  srv.server.on('connection', sock => sock.once('close', () => { serverSocketClosed = true }))
  const pinned = createPinnedHttpFetch({ allowPrivateHosts: ['127.0.0.1'] })
  const bounded = createBoundedDownloader({ fetchImpl: pinned, allowPrivateHosts: ['127.0.0.1'] })
  await assert.rejects(withTimeout(bounded(srv.origin + '/slow', { maxBytes: 100, timeoutMs: 150 }), 3000, 'slow header timeout'))

  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('external abort')), 40).unref?.()
  const t0 = Date.now()
  await assert.rejects(withTimeout(bounded(srv.origin + '/abort', { maxBytes: 100, timeoutMs: 5000, signal: ac.signal }), 3000, 'external abort'))
  assert.ok(Date.now() - t0 < 1000, '外部 abort 迅速终止等待')
  const deadline = Date.now() + 2000
  while (!serverSocketClosed && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(serverSocketClosed, true, '超时/abort 后服务端 socket 被销毁关闭')

  const root = tempRoot(t, 'dsh-paper-cr09-legacy-')
  const pdfBytes = Buffer.from('%PDF-1.7 legacy arrayBuffer stub')
  const legacyFetch = async url => ({
    ok: true, status: 200, url,
    headers: { get: name => (String(name).toLowerCase() === 'content-type' ? 'application/pdf' : null) },
    arrayBuffer: async () => pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength),
    text: async () => pdfBytes.toString('utf8'),
  })
  const resolved = await withTimeout(resolvePdfSource('https://legacy.example/doc.pdf?sig=SECRET', { fetch: legacyFetch, tmpRoot: root }), 5000, 'legacy stub download')
  assert.equal(resolved.failures.length, 0, JSON.stringify(resolved.failures))
  assert.equal(resolved.items.length, 1)
  assert.deepEqual(await readFile(resolved.items[0].pdfPath), pdfBytes)
})

// 工具函数烟测：确保直接 readBoundedBody 对超限也 cancel（覆盖导出接口自身）
test('CR-09 readBoundedBody 直接调用 Content-Length 超限先 cancel 再抛', { timeout: 20000 }, async () => {
  let cancelled = false
  const stream = new ReadableStream({ cancel() { cancelled = true } })
  const response = new Response(stream, { headers: { 'content-length': '99999' } })
  await assert.rejects(readBoundedBody(response, 10), /超过大小上限/)
  assert.equal(cancelled, true)
})

const MIB = 1024 * 1024

test('CR-09 修复 a/d：resolveUrl 对 12 MiB 真流 text/html 在约 5 MiB 处边读边拒并 cancel，错误文案不泄露 URL query', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr09-html-cap-')
  const TOTAL = 12 * MIB
  const CHUNK = MIB
  let pulledBytes = 0, cancels = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (pulledBytes >= TOTAL) { controller.close(); return }
      controller.enqueue(new Uint8Array(CHUNK).fill(0x61))
      pulledBytes += CHUNK
    },
    cancel() { cancels += 1 },
  }, { highWaterMark: 0 })
  const htmlFetch = async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  const resolved = await withTimeout(resolvePdfSource('https://landing.example/landing?token=SUPERSECRET_QUERY', { fetch: htmlFetch, tmpRoot: root }), 8000, '12MiB HTML cap')
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  const errText = resolved.failures[0].error
  assert.match(errText, /超过大小上限/)
  assert.ok(pulledBytes < TOTAL && pulledBytes <= 6 * MIB, '实际拉取远小于 12 MiB（约 5 MiB 边界即停），实拉 ' + pulledBytes)
  assert.ok(cancels >= 1, '超限处调用了 cancel（cancels=' + cancels + '），非读完再报错')
  assert.equal(errText.includes('SUPERSECRET_QUERY'), false)
  assert.equal(/token=/i.test(errText), false)
})

test('CR-09 修复 b/d：text/html 带 Content-Length > 5 MiB 在预检阶段 0 字节拉正文即 cancel，错误不含 query', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr09-html-cl-')
  let pulledBytes = 0, cancels = 0
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(MIB)); pulledBytes += MIB },
    cancel() { cancels += 1 },
  }, { highWaterMark: 0 })
  const clFetch = async () => new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/html', 'content-length': String(12 * MIB) },
  })
  const resolved = await withTimeout(resolvePdfSource('https://landing.example/page?access_token=LEAKME', { fetch: clFetch, tmpRoot: root }), 8000, 'HTML CL precheck')
  assert.equal(resolved.items.length, 0)
  assert.equal(resolved.failures.length, 1)
  assert.match(resolved.failures[0].error, /Content-Length|超过大小上限/)
  assert.equal(pulledBytes, 0, 'Content-Length 预检在拉正文前拒绝（pulledBytes=0）')
  assert.ok(cancels >= 1, '预检拒绝时取消了响应流')
  assert.equal(resolved.failures[0].error.includes('LEAKME'), false)
  assert.equal(/token=/i.test(resolved.failures[0].error), false)
})

test('CR-09 修复 c：HTML 慢正文/慢响应头超时中止并销毁流/socket；PDF 切到 PDF 预算且 6 MiB PDF 正常通过', { timeout: 20000 }, async t => {
  // 1) 内存 HTML 慢正文：注入短 timeoutMs=60（HTML 预算），timeoutMsPdf=2000 证明非 PDF 不会切到 PDF 预算
  let nodeDestroyed = false, cancels = 0
  const nodeStream = new Readable({ read() {} })
  const origDestroy = nodeStream.destroy.bind(nodeStream)
  nodeStream.destroy = (...a) => { nodeDestroyed = true; cancels += 1; return origDestroy(...a) }
  nodeStream.push(Buffer.alloc(1024, 1))
  t.after(() => { nodeStream.destroy() })
  const dl = createBoundedDownloader({
    fetchImpl: async () => new Response(Readable.toWeb(nodeStream), { status: 200, headers: { 'content-type': 'text/html' } }),
  })
  await assert.rejects(
    withTimeout(dl('https://slow.example/never-body?k=SECRET', {
      maxBytes: 5 * MIB, timeoutMs: 60, timeoutMsPdf: 2000,
      maxBytesForResponse: r => (isPdfContentType(r.headers?.get('content-type')) ? 256 * MIB : 5 * MIB),
    }), 2000, 'HTML slow body short timeout'),
    err => { assert.match(err.message, /超时/); assert.equal(err.message.includes('SECRET'), false); return true }
  )
  assert.equal(nodeDestroyed, true, '超时取消底层 Node 流销毁')
  assert.ok(cancels >= 1)

  // 2) PDF 响应头确认后切换预算：HTML 预算 60ms 不够用，PDF 150ms 后首字节仍在 PDF 预算内成功
  const pdfStream = new ReadableStream({
    start(controller) { setTimeout(() => { controller.enqueue(new Uint8Array(Buffer.from('%PDF-1.7 delayed pdf'))); controller.close() }, 150).unref?.() },
  }, { highWaterMark: 0 })
  const pdfDl = createBoundedDownloader({
    fetchImpl: async () => new Response(pdfStream, { status: 200, headers: { 'content-type': 'application/pdf' } }),
  })
  const pdfRes = await withTimeout(pdfDl('https://cdn.example/ok.pdf', {
    maxBytes: 5 * MIB, timeoutMs: 60, timeoutMsPdf: 5000,
    maxBytesForResponse: r => (isPdfContentType(r.headers?.get('content-type')) ? 256 * MIB : 5 * MIB),
  }), 3000, 'PDF switched budget')
  assert.equal(pdfRes.bytes.toString(), '%PDF-1.7 delayed pdf')

  // 3) 真本地 server 慢响应头（永不回 header）：短 timeoutMs 触发 request abort 并关闭服务端 socket
  const srv = await listenServer(t, () => { /* hang headers */ })
  let headerSockClosed = false
  srv.server.on('connection', sock => sock.once('close', () => { headerSockClosed = true }))
  const boundedSrv = createBoundedDownloader({
    fetchImpl: createPinnedHttpFetch({ allowPrivateHosts: ['127.0.0.1'] }),
    allowPrivateHosts: ['127.0.0.1'],
  })
  await assert.rejects(withTimeout(boundedSrv(srv.origin + '/hang-headers', { maxBytes: 1024, timeoutMs: 80 }), 3000, 'slow header timeout'), /超时/)
  const deadline = Date.now() + 2000
  while (!headerSockClosed && Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
  assert.equal(headerSockClosed, true, '慢头超时销毁底层 socket')

  // 4) 6 MiB application/pdf 经 resolvePdfSource 首跳正常下载（不受 HTML 5 MiB 误杀）
  const root = tempRoot(t, 'dsh-paper-cr09-pdf6m-')
  const bigPdf = Buffer.alloc(6 * MIB, 0x62)
  Buffer.from('%PDF-1.7\n').copy(bigPdf, 0)
  const pdfFetch = async () => new Response(new Uint8Array(bigPdf), { status: 200, headers: { 'content-type': 'application/pdf' } })
  const okResolved = await withTimeout(resolvePdfSource('https://cdn.example/six-mib.pdf', { fetch: pdfFetch, tmpRoot: root }), 10000, '6 MiB PDF download')
  assert.equal(okResolved.failures.length, 0, JSON.stringify(okResolved.failures))
  assert.equal(okResolved.items.length, 1)
  assert.equal((await readFile(okResolved.items[0].pdfPath)).byteLength, 6 * MIB)
})
