import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'

// CR-09：拒绝环回/私网/链路本地/未指定/CGNAT 与 IPv4-mapped/IPv4-compatible IPv6 等保留段。
const IPV4_SUBNETS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]
const IPV6_SUBNETS = [
  ['::', 96], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96],
  ['2001::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10],
  ['ff00::', 8], ['2001:db8::', 32],
]

// 必须分两个 BlockList 实例：同一实例混加 ::ffff:0:0/96 等 IPv6 段会干扰内部 IPv4 映射判定（实测污染公网 IPv4）。
const blockListV4 = new BlockList()
const blockListV6 = new BlockList()
for (const [net, prefix] of IPV4_SUBNETS) blockListV4.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of IPV6_SUBNETS) blockListV6.addSubnet(net, prefix, 'ipv6')

export function isBlockedIp(address) {
  if (typeof address !== 'string') return true
  const family = isIP(address)
  if (family === 0) return true
  return family === 6 ? blockListV6.check(address, 'ipv6') : blockListV4.check(address, 'ipv4')
}

/** 与 source-resolver 原有口径一致的 PDF 判定（application/pdf，大小写不敏感）。 */
export function isPdfContentType(value) {
  return /application\/pdf/i.test(String(value ?? ''))
}

function bareHostname(value) {
  return String(value ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase()
}

function allowSetOf(allowPrivateHosts) {
  return new Set((Array.isArray(allowPrivateHosts) ? allowPrivateHosts : []).map(bareHostname).filter(Boolean))
}

function netError(prefix, error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? `（${error.code}）` : ''
  return Object.assign(new Error(`${prefix}${code}`), { code: error?.code })
}

function headersOf(nodeHeaders) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(nodeHeaders ?? {})) {
    if (value === undefined) continue
    if (Array.isArray(value)) { for (const item of value) headers.append(key, String(item)) }
    else headers.set(key, String(value))
  }
  return headers
}

/**
 * 生产单跳 fetch：DNS 只解析一次并固定连接 pinnedAddress（自定义 lookup 严格兼容 opts.all ABI），
 * Host 与 TLS SNI 保留原域名，证书校验开启，不走 keep-alive 连接池。
 */
export function createPinnedHttpFetch({ lookupImpl = dnsLookup, allowPrivateHosts = [] } = {}) {
  const allowSet = allowSetOf(allowPrivateHosts)
  return async function pinnedFetch(inputUrl, init = {}) {
    const url = inputUrl instanceof URL ? new URL(inputUrl.href) : new URL(String(inputUrl))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('下载被拒绝：仅支持 http/https')
    const bare = bareHostname(url.hostname)
    const allowed = allowSet.has(bare)
    const infos = await lookupImpl(bare, { all: true, verbatim: true }).catch(error => { throw netError('DNS 解析失败', error) })
    if (!Array.isArray(infos) || infos.length === 0) throw new Error('下载被拒绝：DNS 解析无结果')
    for (const entry of infos) {
      const addr = typeof entry === 'string' ? entry : entry?.address
      if (!allowed && isBlockedIp(addr)) throw new Error('下载被拒绝：DNS 返回私网或保留地址')
      if (isIP(addr) === 0) throw new Error('下载被拒绝：DNS 返回非法地址')
    }
    const pinnedAddress = typeof infos[0] === 'string' ? infos[0] : infos[0].address
    const family = isIP(pinnedAddress)
    const isHttps = url.protocol === 'https:'
    const reqFn = isHttps ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      let delivered = false
      const req = reqFn({
        protocol: url.protocol,
        hostname: bare,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: init.method || 'GET',
        headers: { Host: url.host, Accept: '*/*' },
        servername: isIP(bare) ? undefined : bare,
        rejectUnauthorized: true,
        agent: false,
        lookup: (_host, opts, cb) => {
          if (opts?.all === true) cb(null, [{ address: pinnedAddress, family }])
          else cb(null, pinnedAddress, family)
        },
        signal: init.signal,
      }, incoming => {
        delivered = true
        try {
          const status = incoming.statusCode ?? 502
          const body = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming)
          const response = new Response(body, { status, statusText: incoming.statusMessage || '', headers: headersOf(incoming.headers) })
          Object.defineProperty(response, 'url', { value: url.href, configurable: true })
          resolve(response)
        } catch (error) {
          try { incoming.destroy() } catch {}
          reject(netError('下载失败：响应构造失败', error))
        }
      })
      req.on('error', error => { if (!delivered) reject(netError('下载失败：连接或 TLS 错误', error)) })
      req.end()
    })
  }
}

/**
 * 限字节读取响应体。流式路径用 getReader 循环并在超限时 reader.cancel；
 * 非流回退仅供不实现 ReadableStream 的旧测试替身，生产传输恒为真流。
 */
export async function readBoundedBody(response, maxBytes, signal) {
  const clRaw = response.headers?.get?.('content-length')
  const cl = clRaw === null || clRaw === undefined || clRaw === '' ? NaN : Number(clRaw)
  if (Number.isFinite(cl) && cl > maxBytes) {
    if (response.body && typeof response.body.cancel === 'function') await response.body.cancel(new Error('超过 Content-Length 上限')).catch(() => {})
    throw new Error('响应超过大小上限（Content-Length 预检）')
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let size = 0
    let onAbort = null
    const abortPromise = signal
      ? new Promise((_, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('下载已取消'))
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
      : null
    try {
      for (;;) {
        // signal abort 时立即取消底层 reader（销毁流/socket），即使自定义测试流本身不响应 signal 也不悬挂。
        const { done, value } = await (abortPromise ? Promise.race([reader.read(), abortPromise]) : reader.read())
        if (done) break
        if (signal?.aborted) throw (signal.reason ?? new Error('下载已取消'))
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value)
        size += buf.byteLength
        if (size > maxBytes) {
          await reader.cancel(new Error('响应过大')).catch(() => {})
          throw new Error('响应超过大小上限')
        }
        chunks.push(buf)
      }
    } catch (error) {
      if (signal?.aborted) await reader.cancel(error).catch(() => {})
      throw error
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      try { reader.releaseLock() } catch {}
    }
    return Buffer.concat(chunks, size)
  }
  let bytes
  if (typeof response.arrayBuffer === 'function') bytes = Buffer.from(await response.arrayBuffer())
  else if (typeof response.text === 'function') bytes = Buffer.from(await response.text(), 'utf8')
  else throw new Error('响应不支持读取')
  if (bytes.byteLength > maxBytes) throw new Error('响应超过大小上限')
  return bytes
}

export function createBoundedDownloader({ fetchImpl, maxRedirects = 3, timeoutMs = 60_000, lookupImpl, allowPrivateHosts = [] } = {}) {
  const allowSet = allowSetOf(allowPrivateHosts)
  const effectiveFetch = typeof fetchImpl === 'function' ? fetchImpl : createPinnedHttpFetch({ lookupImpl: lookupImpl ?? dnsLookup, allowPrivateHosts })
  return async function fetchBounded(inputUrl, { maxBytes = Infinity, maxBytesForResponse, timeoutMs: timeoutOption, timeoutMsPdf, signal } = {}) {
    const firstBudgetMs = Number.isFinite(timeoutOption) && timeoutOption > 0 ? timeoutOption : timeoutMs
    let currentUrl = inputUrl instanceof URL ? inputUrl.href : String(inputUrl)
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const parsed = new URL(currentUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('下载被拒绝：仅支持 http/https')
      const bare = bareHostname(parsed.hostname)
      // 字面 IP 每跳必查（纯本地无 DNS）；显式给了 lookupImpl 时对域名也做 DNS 地址预检。
      if (!allowSet.has(bare)) {
        if (isIP(bare) !== 0) { if (isBlockedIp(bare)) throw new Error('下载被拒绝：目标为私网或保留地址') }
        else if (typeof lookupImpl === 'function') {
          const infos = await lookupImpl(bare, { all: true, verbatim: true }).catch(error => { throw netError('DNS 解析失败', error) })
          if (!Array.isArray(infos) || infos.length === 0) throw new Error('下载被拒绝：DNS 解析无结果')
          for (const entry of infos) {
            const addr = typeof entry === 'string' ? entry : entry?.address
            if (isBlockedIp(addr)) throw new Error('下载被拒绝：DNS 返回私网或保留地址')
          }
        }
      }
      // 每跳独立受控计时：从发起请求（等响应头）开始计时；超时 abort 传入 request 的 signal 直接销毁 socket。
      const hopController = new AbortController()
      const combinedSignal = AbortSignal.any(signal ? [signal, hopController.signal] : [hopController.signal])
      const startedAt = Date.now()
      const armTimer = budgetMs => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          hopController.abort(Object.assign(new Error('下载超时（超过 ' + Math.round(budgetMs) + ' ms 预算）'), { code: 'DOWNLOAD_TIMEOUT' }))
        }, Math.max(1, budgetMs))
        timer.unref?.()
      }
      let timer = null
      armTimer(firstBudgetMs)
      try {
        const response = await effectiveFetch(parsed.href, { redirect: 'manual', signal: combinedSignal, method: 'GET' })
        const status = response?.status ?? 0
        if (status >= 300 && status < 400) {
          const location = response.headers?.get?.('location')
          if (response.body && typeof response.body.cancel === 'function') await response.body.cancel().catch(() => {})
          if (!location) throw new Error('重定向缺少 Location 头')
          if (hop >= maxRedirects) throw new Error('重定向次数超过上限')
          currentUrl = new URL(location, parsed.href).href
          continue
        }
        // 读正文之前按响应头确定实际上限（HTML 5 MiB / PDF 256 MiB）：Content-Length 预检与流式读取共用这个值。
        const limit = typeof maxBytesForResponse === 'function' ? maxBytesForResponse(response) : maxBytes
        // PDF 确认后把剩余预算切到 PDF 总预算（从发起请求起算 timeoutMsPdf，如 120s）；非 PDF 保留首预算（如 30s）直至正文读完。
        if (Number.isFinite(timeoutMsPdf) && timeoutMsPdf > 0 && isPdfContentType(response.headers?.get?.('content-type'))) {
          armTimer(timeoutMsPdf - (Date.now() - startedAt))
        }
        const bytes = await readBoundedBody(response, limit, combinedSignal)
        return { status, ok: response.ok ?? (status >= 200 && status < 300), headers: response.headers, url: currentUrl, bytes, text: bytes.toString('utf8') }
      } catch (error) {
        // 本跳计时器 abort 触发的底层 ABORT_ERR（如慢响应头阶段被 http.request 包装成连接错误）还原为明确超时原因。
        if (hopController.signal.aborted && hopController.signal.reason) throw hopController.signal.reason
        throw error
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    throw new Error('重定向次数超过上限')
  }
}
