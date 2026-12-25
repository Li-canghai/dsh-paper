import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bypassProxy, createMetadataNodeFetch } from './metadata-node.js'

const MAX_BODY = 1024 * 1024
const SYSTEM_PROXY_TTL_MS = 30_000
const SYSTEM_PROXY_CACHE_MAX = 128
const PROXY_SCHEMES = new Set(['http:', 'https:', 'socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:'])
const fail = message => Object.assign(new Error(message), { code: 'METADATA_NETWORK' })
const abortReasonOf = signal => signal?.reason ?? new DOMException('书目查询已取消。', 'AbortError')

function environmentValue(env, name) {
  return env[name.toLowerCase()] || env[name] || ''
}

function proxyAddress(value) {
  if (!value) return ''
  const input = String(value).trim()
  try {
    const url = new URL(input.includes('://') ? input : 'http://' + input)
    if (!PROXY_SCHEMES.has(url.protocol) || !url.hostname || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error()
    return url.href
  } catch { throw fail('代理地址或协议无效，请检查 HTTPS_PROXY、HTTP_PROXY、ALL_PROXY 或系统代理设置。') }
}

/** Proxy discovery is separate from the Node TLS transport. */
export function createMetadataFetch({ mode = 'auto', baseFetch = globalThis.fetch, platform = process.platform,
  env = process.env, spawnImpl = spawn, now = Date.now } = {}) {
  if (!['auto', 'direct'].includes(mode)) throw new Error('书目联网方式须为 auto 或 direct。')
  const systemRoot = env.SystemRoot || env.SYSTEMROOT || process.env.SystemRoot || 'C:\\Windows'
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const helper = fileURLToPath(new URL('./metadata-proxy.ps1', import.meta.url))
  const proxyCache = new Map()
  const proxyInflight = new Map()
  const controllers = new Set(), running = new Set()
  let stopped = false
  const nodeFetch = createMetadataNodeFetch({ env, platform, systemCertificates: async signal => {
    const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper],
      JSON.stringify({ task: 'certificates' }), signal, 8 * 1024 * 1024, 5000)
    let roots
    try { roots = JSON.parse(result.stdout.toString('utf8').replace(/^\uFEFF/, ''))?.certificates } catch {}
    if (result.code !== 0 || !Array.isArray(roots) || !roots.every(value => typeof value === 'string')) throw fail('无法读取系统信任证书，请检查系统证书设置。')
    return roots
  } })

  function run(command, args, input, signal, maximum, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return }
      let child
      try { child = spawnImpl(command, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }) }
      catch (error) { reject(Object.assign(fail('书目联网组件启动失败。'), { cause: { code: error?.code } })); return }
      const chunks = []
      let size = 0, failure = null
      const stop = error => { if (failure) return; failure = error; child.kill() }
      const abort = () => stop(signal.reason)
      const timer = timeoutMs ? setTimeout(() => stop(fail('系统网络设置读取超时，请检查系统代理与证书设置后重试。')), timeoutMs) : null
      signal.addEventListener('abort', abort, { once: true })
      child.on('error', error => { failure ??= Object.assign(fail('书目联网组件不可用。'), { cause: { code: error?.code } }) })
      child.stdin.on('error', () => stop(fail('书目联网组件未能接收请求。')))
      child.stdout.on('error', () => stop(fail('书目联网组件响应读取失败。')))
      child.stdout.on('data', chunk => {
        if (failure) return
        size += chunk.length
        if (size > maximum) { stop(new Error('书目响应过大，未使用该结果。')); return }
        chunks.push(chunk)
      })
      child.on('close', (code, terminated) => {
        if (timer) clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        if (failure) reject(failure)
        else if (terminated) reject(fail('书目联网请求已中止。'))
        else resolve({ code, stdout: Buffer.concat(chunks) })
      })
      child.stdin.end(input)
      if (signal.aborted) abort()
    })
  }

  async function discoverSystemProxy(url, signal) {
    const result = await run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper],
      JSON.stringify({ url }), signal, 16 * 1024, 5000)
    let record
    try { record = JSON.parse(result.stdout.toString('utf8').replace(/^\uFEFF/, '')) } catch { /* Report only the failed operation. */ }
    if (result.code !== 0 || !record || !(record.proxy === null || typeof record.proxy === 'string')) throw fail('无法读取系统代理设置，请检查系统代理或设置 HTTPS_PROXY。')
    return proxyAddress(record.proxy)
  }

  function cachedSystemProxy(url) {
    const cached = proxyCache.get(url)
    if (cached === undefined) return { hit: false }
    if (now() - cached.at >= SYSTEM_PROXY_TTL_MS) {
      proxyCache.delete(url)
      return { hit: false }
    }
    proxyCache.delete(url)
    proxyCache.set(url, cached)
    return { hit: true, proxy: cached.proxy }
  }

  function rememberSystemProxy(url, proxy) {
    if (proxyCache.has(url)) proxyCache.delete(url)
    while (proxyCache.size >= SYSTEM_PROXY_CACHE_MAX) proxyCache.delete(proxyCache.keys().next().value)
    proxyCache.set(url, { proxy, at: now() })
  }

  function waitForSystemProxy(record, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortReasonOf(signal)); return }
      const waiter = {}
      const cleanup = () => signal?.removeEventListener('abort', onAbort)
      const onAbort = () => {
        if (!record.waiters.delete(waiter)) return
        cleanup()
        if (record.waiters.size === 0) record.controller.abort(abortReasonOf(signal))
        reject(abortReasonOf(signal))
      }
      record.waiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      record.promise.then(
        value => {
          if (!record.waiters.delete(waiter)) return
          cleanup()
          resolve(value)
        },
        error => {
          if (!record.waiters.delete(waiter)) return
          cleanup()
          reject(error)
        }
      )
    })
  }

  async function systemProxy(url, signal) {
    if (signal?.aborted) throw abortReasonOf(signal)
    const cached = cachedSystemProxy(url)
    if (cached.hit) return cached.proxy
    const existing = proxyInflight.get(url)
    if (existing !== undefined && !existing.controller.signal.aborted) return waitForSystemProxy(existing, signal)
    const controller = new AbortController()
    const record = { controller, waiters: new Set(), promise: null }
    record.promise = (async () => {
      try {
        const proxy = await discoverSystemProxy(url, controller.signal)
        if (!stopped && !controller.signal.aborted) rememberSystemProxy(url, proxy)
        return proxy
      } finally {
        if (proxyInflight.get(url) === record) proxyInflight.delete(url)
      }
    })()
    proxyInflight.set(url, record)
    return waitForSystemProxy(record, signal)
  }

  async function direct(input, options, signal) {
    const response = await baseFetch(input, { ...options, signal })
    if (!response.body) return response
    const reader = response.body.getReader(), chunks = []
    let size = 0
    try {
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        size += next.value.byteLength
        if (size > MAX_BODY) throw new Error('书目响应过大，未使用该结果。')
        chunks.push(Buffer.from(next.value))
      }
    } catch (error) {
      try { await reader.cancel() } catch { /* Preserve the read failure. */ }
      throw error
    } finally { reader.releaseLock() }
    return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers })
  }

  async function perform(input, options, signal) {
    if (options.method && options.method.toUpperCase() !== 'GET') throw fail('书目联网仅支持只读查询。')
    if (mode === 'direct') return direct(input, options, signal)
    const url = new URL(String(input))
    if (!['http:', 'https:'].includes(url.protocol)) throw fail('书目联网只支持 HTTP 和 HTTPS 地址。')
    const bypassAll = bypassProxy(url, environmentValue(env, 'NO_PROXY'))
    const configured = url.protocol === 'https:' ? environmentValue(env, 'HTTPS_PROXY') || environmentValue(env, 'ALL_PROXY') || environmentValue(env, 'HTTP_PROXY')
      : environmentValue(env, 'HTTP_PROXY') || environmentValue(env, 'ALL_PROXY')
    const proxyUrl = new URL(url.href)
    proxyUrl.hash = ''
    const proxy = bypassAll ? '' : configured ? proxyAddress(configured) : platform === 'win32' ? await systemProxy(proxyUrl.href, signal) : ''
    return nodeFetch(url, { ...options, signal }, proxy)
  }

  async function fetch(input, options = {}) {
    if (stopped) throw fail('论文插件已停止，书目查询已取消。')
    const controller = new AbortController()
    const abort = () => controller.abort(options.signal.reason)
    if (options.signal?.aborted) abort()
    else options.signal?.addEventListener('abort', abort, { once: true })
    controllers.add(controller)
    const job = perform(input, options, controller.signal)
    running.add(job)
    try { return await job }
    finally {
      options.signal?.removeEventListener('abort', abort)
      controllers.delete(controller)
      running.delete(job)
    }
  }

  async function dispose() {
    stopped = true
    const stopReason = new DOMException('书目查询已取消。', 'AbortError')
    for (const controller of [...controllers]) controller.abort(stopReason)
    const shared = [...proxyInflight.values()].map(record => record.promise)
    for (const record of proxyInflight.values()) {
      if (!record.controller.signal.aborted) record.controller.abort(stopReason)
    }
    proxyInflight.clear()
    proxyCache.clear()
    await Promise.allSettled([...running, ...shared])
  }
  return { fetch, dispose }
}
