import assert from 'node:assert/strict'
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'

import { createBoundedDownloader, createPinnedHttpFetch, isBlockedIp, readBoundedBody } from '../lib/safe-download-fetch.js'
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
