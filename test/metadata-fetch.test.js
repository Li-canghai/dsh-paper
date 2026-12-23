import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect, createServer as createTcpServer } from 'node:net'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createMetadataFetch } from '../lib/metadata-fetch.js'
import { bypassProxy } from '../lib/metadata-node.js'
import { NO_SUBPROCESS, canSpawnChildProcess, tempRoot } from './helpers.mjs'

async function network(t, { auth = false, handler } = {}) {
  const sockets = new Set(), records = []
  const origin = createServer(handler ?? ((request, response) => response.end(JSON.stringify({ path: request.url, proxyAuth: request.headers['proxy-authorization'] ?? null }))))
  const proxy = createServer((request, response) => response.writeHead(405).end())
  const observe = socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) }
  for (const server of [origin, proxy]) server.on('connection', observe)
  proxy.on('connect', (request, downstream, head) => {
    records.push({ target: request.url, auth: request.headers['proxy-authorization'] })
    if (auth && request.headers['proxy-authorization'] !== 'Basic ' + Buffer.from('fixture-user:fixture-password').toString('base64')) {
      downstream.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); return
    }
    assert.ok(['127.0.0.1:' + origin.address().port, 'paper.invalid:' + origin.address().port].includes(request.url))
    const upstream = connect(origin.address().port, '127.0.0.1')
    observe(upstream)
    upstream.on('error', () => downstream.destroy())
    downstream.on('error', () => upstream.destroy())
    upstream.on('connect', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(downstream).pipe(upstream)
    })
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await Promise.all([origin, proxy].map(server => new Promise(resolve => server.close(resolve))))
  })
  await Promise.all([origin, proxy].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))))
  return { origin, proxy, records, target: 'http://127.0.0.1:' + origin.address().port + '/metadata',
    proxyUrl: 'http://127.0.0.1:' + proxy.address().port }
}

test('Node transport uses the configured proxy and honors NO_PROXY and direct routing', async t => {
  const f = await network(t)
  const env = { HTTP_PROXY: f.proxyUrl }
  const transport = createMetadataFetch({ env })
  t.after(() => transport.dispose())
  assert.equal((await (await transport.fetch(f.target)).json()).path, '/metadata')
  assert.equal(f.records.length, 1)
  env.NO_PROXY = '127.0.0.1'
  await transport.fetch(f.target)
  assert.equal(f.records.length, 1)
  delete env.HTTP_PROXY
  env.NO_PROXY = '*'
  await transport.fetch(f.target)
  assert.equal(f.records.length, 1)
})

test('proxy Basic authentication is accepted only by the proxy and never forwarded to the origin', async t => {
  const f = await network(t, { auth: true })
  const env = { HTTP_PROXY: f.proxyUrl.replace('http://', 'http://fixture-user:fixture-password@') }
  const transport = createMetadataFetch({ env })
  t.after(() => transport.dispose())
  assert.equal((await (await transport.fetch(f.target)).json()).proxyAuth, null)
  assert.equal(f.records.length, 1)
  delete env.HTTP_PROXY
  env.HTTP_PROXY = f.proxyUrl
  await assert.rejects(() => transport.fetch(f.target), /代理要求认证/)
  assert.equal(f.records.length, 2)
})

test('NO_PROXY matches host boundaries, ports, IPv6 and CIDR without guessing suffixes', () => {
  for (const [target, rules, expected] of [
    ['https://api.example.test', '.example.test', true],
    ['https://notexample.test', 'example.test', false],
    ['https://api.example.test:8443', 'api.example.test:443', false],
    ['https://api.example.test:8443', 'api.example.test:8443', true],
    ['http://127.0.0.1', '127.0.0.0/8', true],
    ['http://10.0.0.1', '127.0.0.0/8', false],
    ['http://[::1]:8080', '[::1]:8080', true],
    ['http://[::1]', '::1/128', true],
    ['https://example.test', '*', true],
  ]) assert.equal(bypassProxy(new URL(target), rules), expected, target)
})

test('manual redirects are returned without following them and partial or oversized bodies are rejected', async t => {
  const f = await network(t, { handler(request, response) {
    if (request.url === '/redirect') { response.writeHead(302, { location: 'https://unrequested.invalid/' }).end(); return }
    if (request.url === '/large') { response.end('x'.repeat(1024 * 1024 + 1)); return }
    response.writeHead(200, { 'content-length': 999 })
    response.end('incomplete')
  } })
  const transport = createMetadataFetch({ env: { NO_PROXY: '*' } })
  t.after(() => transport.dispose())
  const base = f.target.replace('/metadata', '')
  const response = await transport.fetch(base + '/redirect')
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('location'), 'https://unrequested.invalid/')
  await assert.rejects(() => transport.fetch(base + '/large'), /过大/)
  await assert.rejects(() => transport.fetch(base + '/partial'))
})

test('disposal cancels an active body read, joins it and rejects further requests', async t => {
  let entered
  const ready = new Promise(resolve => { entered = resolve })
  const f = await network(t, { handler(request, response) { response.writeHead(200); response.write('waiting'); entered() } })
  const transport = createMetadataFetch({ env: { NO_PROXY: '*' } })
  const request = transport.fetch(f.target)
  const rejected = assert.rejects(request, error => error.name === 'AbortError' || error.code === 'ABORT_ERR')
  await ready
  await transport.dispose()
  await rejected
  await assert.rejects(() => transport.fetch(f.target), /已停止/)
})

test('the host fetch mode stays injectable and invalid proxies fail before a request starts', async t => {
  const direct = createMetadataFetch({ mode: 'direct', baseFetch: async () => new Response('fixture') })
  t.after(() => direct.dispose())
  assert.equal(await (await direct.fetch('https://unused.invalid')).text(), 'fixture')
  const invalid = createMetadataFetch({ env: { HTTPS_PROXY: 'file:///invalid' } })
  t.after(() => invalid.dispose())
  await assert.rejects(() => invalid.fetch('https://unused.invalid'), /代理地址或协议无效/)
  await assert.rejects(() => invalid.fetch('https://unused.invalid', { method: 'POST' }), /只读查询/)
})

test('Windows system proxy discovery caches by full URL and explicit environment routes bypass discovery', async t => {
  const f = await network(t)
  let time = 0, calls = 0
  const env = {}
  const transport = createMetadataFetch({ platform: 'win32', env, now: () => time, spawnImpl(command, args, options) {
    calls++
    assert.equal(options.windowsHide, true)
    assert.ok(args.includes('-NoProfile'))
    const child = new EventEmitter()
    child.stdin = new PassThrough(); child.stdout = new PassThrough()
    child.kill = () => { queueMicrotask(() => child.emit('close', null, 'SIGTERM')); return true }
    child.stdin.on('finish', () => {
      assert.match(JSON.parse(child.stdin.read().toString()).url, /^http:\/\/127\.0\.0\.1:/)
      child.stdout.end(JSON.stringify({ proxy: f.proxyUrl }))
      queueMicrotask(() => child.emit('close', 0, null))
    })
    return child
  } })
  t.after(() => transport.dispose())
  await transport.fetch(f.target)
  await transport.fetch(f.target)
  assert.equal(calls, 1)
  await transport.fetch(f.target + '?second')
  assert.equal(calls, 2)
  time = 5001
  await transport.fetch(f.target)
  assert.equal(calls, 3)
  env.HTTP_PROXY = f.proxyUrl
  await transport.fetch(f.target)
  env.NO_PROXY = '*'
  await transport.fetch(f.target)
  assert.equal(calls, 3)
  assert.equal(f.records.length, 5)
})

test('disposal interrupts system proxy discovery and waits for helper exit', async () => {
  let child, killed = false
  const transport = createMetadataFetch({ platform: 'win32', env: {}, spawnImpl() {
    child = new EventEmitter()
    child.stdin = new PassThrough(); child.stdout = new PassThrough()
    child.kill = () => { killed = true; return true }
    return child
  } })
  const request = assert.rejects(transport.fetch('https://unrequested.invalid/'), error => error.name === 'AbortError')
  let disposed = false
  const dispose = transport.dispose().then(() => { disposed = true })
  assert.equal(killed, true)
  await Promise.resolve()
  assert.equal(disposed, false)
  child.emit('close', null, 'SIGTERM')
  await Promise.all([request, dispose])
  assert.equal(disposed, true)
})

for (const scheme of ['http', 'socks5h']) test(scheme + ' proxy cancellation closes a stalled handshake', { timeout: 5000 }, async t => {
  let accepted
  const ready = new Promise(resolve => { accepted = resolve })
  const sockets = new Set()
  const proxy = createTcpServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('data', () => accepted(socket))
    socket.on('close', () => sockets.delete(socket))
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => proxy.close(resolve))
  })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  const transport = createMetadataFetch({ env: { HTTP_PROXY: scheme + '://127.0.0.1:' + proxy.address().port } })
  const pending = assert.rejects(transport.fetch('http://paper.invalid/'), error => error.name === 'AbortError' || error.code === 'ABORT_ERR')
  const socket = await ready
  const closed = once(socket, 'close')
  await transport.dispose()
  await pending
  await closed
})

async function socksProxy(t, originPort, { auth = false } = {}) {
  const sockets = new Set(), destinations = []
  const observe = socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {}) }
  const proxy = createTcpServer(socket => {
    observe(socket)
    let buffered = Buffer.alloc(0), stage = 'greeting'
    const tunnel = (host, port, version) => {
      assert.equal(port, originPort)
      destinations.push(host)
      stage = 'tunnel'; socket.off('data', data)
      const upstream = connect(originPort, '127.0.0.1'); observe(upstream)
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
      upstream.on('connect', () => {
        socket.write(Buffer.from(version === 4 ? [0, 90, 0, 0, 0, 0, 0, 0] : [5, 0, 0, 1, 127, 0, 0, 1, 0, 0]))
        if (buffered.length) upstream.write(buffered)
        upstream.pipe(socket).pipe(upstream)
      })
    }
    const data = chunk => {
      buffered = Buffer.concat([buffered, chunk])
      if (stage === 'greeting') {
        if (buffered[0] === 4) {
          if (buffered.length < 9) return
          const userEnd = buffered.indexOf(0, 8)
          if (userEnd < 0) return
          let end = userEnd + 1, host = [...buffered.subarray(4, 8)].join('.')
          if (host.startsWith('0.0.0.')) {
            const hostEnd = buffered.indexOf(0, end)
            if (hostEnd < 0) return
            host = buffered.subarray(end, hostEnd).toString(); end = hostEnd + 1
          }
          const port = buffered.readUInt16BE(2)
          buffered = buffered.subarray(end); tunnel(host, port, 4); return
        }
        if (buffered.length < 2 || buffered.length < 2 + buffered[1]) return
        assert.equal(buffered[0], 5)
        buffered = buffered.subarray(2 + buffered[1])
        socket.write(Buffer.from([5, auth ? 2 : 0])); stage = auth ? 'auth' : 'destination'
      }
      if (stage === 'auth') {
        if (buffered.length < 2) return
        const userEnd = 2 + buffered[1]
        if (buffered.length < userEnd + 1 || buffered.length < userEnd + 1 + buffered[userEnd]) return
        assert.equal(buffered.subarray(2, userEnd).toString(), 'fixture-user')
        const end = userEnd + 1 + buffered[userEnd]
        assert.equal(buffered.subarray(userEnd + 1, end).toString(), 'fixture-password')
        buffered = buffered.subarray(end); socket.write(Buffer.from([1, 0])); stage = 'destination'
      }
      if (stage === 'destination') {
        if (buffered.length < 5) return
        const domain = buffered[3] === 3, ipv6 = buffered[3] === 4
        const size = domain ? buffered[4] : ipv6 ? 16 : 4, start = domain ? 5 : 4
        if (buffered.length < start + size + 2) return
        const host = domain ? buffered.subarray(start, start + size).toString() : ipv6
          ? Array.from({ length: 8 }, (_, index) => buffered.readUInt16BE(start + index * 2).toString(16)).join(':')
          : [...buffered.subarray(start, start + size)].join('.')
        const port = buffered.readUInt16BE(start + size)
        buffered = buffered.subarray(start + size + 2); tunnel(host, port, 5)
      }
    }
    socket.on('data', data)
  })
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => proxy.close(resolve)) })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  return { port: proxy.address().port, destinations }
}

for (const scheme of ['socks', 'socks4', 'socks4a', 'socks5', 'socks5h']) test(scheme + ' proxy negotiates and preserves its DNS routing', async t => {
  const f = await network(t)
  const remoteDns = scheme === 'socks' || scheme.endsWith('a') || scheme.endsWith('h')
  const proxy = await socksProxy(t, f.origin.address().port, { auth: scheme === 'socks5h' })
  const credentials = scheme === 'socks5h' ? 'fixture-user:fixture-password@' : ''
  const transport = createMetadataFetch({ env: { HTTP_PROXY: scheme + '://' + credentials + '127.0.0.1:' + proxy.port } })
  t.after(() => transport.dispose())
  const target = f.target.replace('127.0.0.1', remoteDns ? 'paper.invalid' : 'localhost')
  assert.equal((await (await transport.fetch(target)).json()).path, '/metadata')
  assert.ok(remoteDns ? proxy.destinations[0] === 'paper.invalid' : ['127.0.0.1', '0:0:0:0:0:0:0:1'].includes(proxy.destinations[0]))
})

test('Node HTTPS verifies certificates for direct, HTTP, HTTPS and SOCKS proxy connections', { skip: !canSpawnChildProcess() ? NO_SUBPROCESS : (process.platform !== 'win32' && '证书夹具用 Windows 的 PFX 生成') }, async t => {
  const root = tempRoot(t, 'paper-proxy-tls-')
  const pfx = join(root, 'fixture.pfx'), ca = join(root, 'fixture-ca.pem')
  const script = `$ErrorActionPreference='Stop'
$paths=[Console]::In.ReadToEnd() | ConvertFrom-Json
$rsa=[System.Security.Cryptography.RSACng]::new(2048)
$request=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=localhost',$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$san=[System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddIpAddress([System.Net.IPAddress]::Loopback)
$request.CertificateExtensions.Add($san.Build())
$request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$false,0,$true))
$certificate=$request.CreateSelfSigned([DateTimeOffset]::Now.AddMinutes(-5),[DateTimeOffset]::Now.AddDays(1))
[IO.File]::WriteAllBytes($paths.pfx,$certificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,'fixture-only'))
$pem='-----BEGIN CERTIFICATE-----'+[Environment]::NewLine+[Convert]::ToBase64String($certificate.RawData,[Base64FormattingOptions]::InsertLineBreaks)+[Environment]::NewLine+'-----END CERTIFICATE-----'
[IO.File]::WriteAllText($paths.ca,$pem)
$certificate.Dispose()
$rsa.Dispose()`
  const generated = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    windowsHide: true, input: JSON.stringify({ pfx, ca }), encoding: 'utf8', timeout: 30000,
  })
  assert.equal(generated.error, undefined)
  assert.equal(generated.status, 0, generated.stderr)
  const sockets = new Set()
  let tunnels = 0
  const origin = createHttpsServer({ pfx: await readFile(pfx), passphrase: 'fixture-only' }, (request, response) => response.end('{"verified":true}'))
  origin.on('tlsClientError', () => {})
  const proxy = createServer()
  const tlsProxy = createHttpsServer({ pfx: await readFile(pfx), passphrase: 'fixture-only' })
  tlsProxy.on('tlsClientError', () => {})
  const servers = [origin, proxy, tlsProxy]
  for (const server of servers) server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const tunnel = (request, downstream, head) => {
    tunnels++
    assert.equal(request.url, '127.0.0.1:' + origin.address().port)
    const upstream = connect(origin.address().port, '127.0.0.1')
    sockets.add(upstream)
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => downstream.destroy())
    downstream.on('error', () => upstream.destroy())
    upstream.on('connect', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(downstream).pipe(upstream)
    })
  }
  proxy.on('connect', tunnel)
  tlsProxy.on('connect', tunnel)
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  })
  await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))))
  const env = { HTTPS_PROXY: 'http://127.0.0.1:' + proxy.address().port, CURL_CA_BUNDLE: ca }
  const transport = createMetadataFetch({ env })
  try {
    const response = await transport.fetch('https://127.0.0.1:' + origin.address().port, { signal: AbortSignal.timeout(15000) })
    assert.deepEqual(await response.json(), { verified: true })
    assert.equal(tunnels, 1)
    env.HTTPS_PROXY = 'https://127.0.0.1:' + tlsProxy.address().port
    assert.deepEqual(await (await transport.fetch('https://127.0.0.1:' + origin.address().port)).json(), { verified: true })
    assert.equal(tunnels, 2)
    const socks = await socksProxy(t, origin.address().port)
    env.HTTPS_PROXY = 'socks5h://127.0.0.1:' + socks.port
    assert.deepEqual(await (await transport.fetch('https://127.0.0.1:' + origin.address().port)).json(), { verified: true })
    env.NO_PROXY = '*'
    assert.deepEqual(await (await transport.fetch('https://127.0.0.1:' + origin.address().port)).json(), { verified: true })
    delete env.NO_PROXY
    delete env.CURL_CA_BUNDLE
    await assert.rejects(() => transport.fetch('https://127.0.0.1:' + origin.address().port), error => ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(error.code))
    env.HTTPS_PROXY = 'https://127.0.0.1:' + tlsProxy.address().port
    await assert.rejects(() => transport.fetch('https://127.0.0.1:' + origin.address().port), error => ['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'].includes(error.code))
  } finally { await transport.dispose() }
})
