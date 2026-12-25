import { request as httpRequest, Agent as HttpAgent } from 'node:http'
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https'
import { createRequire } from 'node:module'
import { BlockList, isIP, connect } from 'node:net'
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import * as tls from 'node:tls'

let httpsProxyAgentClass
let socksClientClass
function httpsProxyAgent() {
  if (httpsProxyAgentClass === undefined) httpsProxyAgentClass = createRequire(import.meta.url)('https-proxy-agent').HttpsProxyAgent
  return httpsProxyAgentClass
}
function socksClient() {
  if (socksClientClass === undefined) socksClientClass = createRequire(import.meta.url)('socks').SocksClient
  return socksClientClass
}

const MAX_BODY = 1024 * 1024
const networkError = message => Object.assign(new Error(message), { code: 'METADATA_NETWORK' })

function socksAgent(address, secure, ca, signal) {
  const agent = secure ? new HttpsAgent() : new HttpAgent()
  const pending = new Set()
  const destroy = agent.destroy.bind(agent)
  agent.destroy = () => { for (const socket of pending) socket.destroy(); destroy() }
  agent.createConnection = (options, callback) => {
    let socket
    const establish = async () => {
      let host = options.host
      if (['socks4:', 'socks5:'].includes(address.protocol) && !isIP(host)) {
        host = (await lookup(host, address.protocol === 'socks4:' ? { family: 4 } : {})).address
      }
      signal.throwIfAborted()
      socket = connect({ host: address.hostname.replace(/^\[|\]$/g, ''), port: Number(address.port || 1080), signal })
      pending.add(socket)
      await once(socket, 'connect', { signal })
      // Own the socket before negotiation so cancellation also interrupts an incomplete SOCKS handshake.
      await socksClient().createConnection({
        command: 'connect', timeout: 20000, existing_socket: socket,
        proxy: { host: address.hostname.replace(/^\[|\]$/g, ''), port: Number(address.port || 1080),
          type: address.protocol.startsWith('socks4') ? 4 : 5,
          userId: decodeURIComponent(address.username), password: decodeURIComponent(address.password) },
        destination: { host, port: Number(options.port) },
      })
      signal.throwIfAborted()
      const connected = secure ? tls.connect({ ...options, host: undefined, port: undefined, socket, ca, rejectUnauthorized: true,
        servername: options.servername || (!isIP(options.host) ? options.host : undefined), signal }) : socket
      pending.delete(socket)
      callback(null, connected)
    }
    establish().catch(error => {
      if (socket) { pending.delete(socket); socket.destroy() }
      callback(signal.aborted ? signal.reason : Object.assign(networkError('SOCKS 代理连接失败，请检查代理地址、认证与网络。'), { cause: { code: error?.code } }))
    })
  }
  return agent
}

export function bypassProxy(url, rules = '') {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return rules.split(/[\s,]+/).filter(Boolean).some(raw => {
    if (raw === '*') return true
    if (raw.includes('/')) {
      const [address, bits] = raw.split('/')
      if (!isIP(address) || !isIP(host) || !/^\d+$/.test(bits ?? '')) return false
      try {
        const list = new BlockList(), family = isIP(address) === 6 ? 'ipv6' : 'ipv4'
        list.addSubnet(address, Number(bits), family)
        return list.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4')
      } catch { return false }
    }
    let entry = raw.toLowerCase(), entryPort = ''
    const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry)
    if (bracket) { entry = bracket[1]; entryPort = bracket[2] ?? '' }
    else if (!isIP(entry)) {
      const match = /^(.*):(\d+)$/.exec(entry)
      if (match) { entry = match[1]; entryPort = match[2] }
    }
    if (entryPort && entryPort !== port) return false
    entry = entry.replace(/^\*?\./, '')
    return host === entry || !isIP(host) && host.endsWith('.' + entry)
  })
}

/** Local agents keep proxy routing and certificate trust independent of process-global fetch. */
export function createMetadataNodeFetch({ env, platform, systemCertificates }) {
  let rootsPromise
  const value = name => env[name.toLowerCase()] || env[name] || ''
  async function certificates(signal) {
    if (!rootsPromise) rootsPromise = (async () => {
      const roots = [...(typeof tls.getCACertificates === 'function' ? tls.getCACertificates('default') : tls.rootCertificates)]
      if (platform === 'win32') roots.push(...(typeof tls.getCACertificates === 'function'
        ? tls.getCACertificates('system') : await systemCertificates(signal)))
      return [...new Set(roots)]
    })().catch(error => { rootsPromise = null; throw error })
    const roots = [...await rootsPromise]
    for (const path of new Set([value('CURL_CA_BUNDLE') || value('SSL_CERT_FILE'), value('NODE_EXTRA_CA_CERTS')].filter(Boolean))) {
      try { roots.push(await readFile(path, 'utf8')) }
      catch { throw Object.assign(new Error('书目查询的 CA 文件无法读取，请检查证书文件配置。'), { code: 'METADATA_TLS' }) }
    }
    return roots
  }

  return async function fetch(url, options, proxy) {
    const ca = await certificates(options.signal)
    options.signal?.throwIfAborted()
    let agent
    if (proxy) {
      const address = new URL(proxy)
      if (address.protocol.startsWith('socks')) {
        agent = socksAgent(address, url.protocol === 'https:', ca, options.signal)
      } else {
        const headers = {}
        if (address.username || address.password) {
          headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(address.username) + ':' + decodeURIComponent(address.password)).toString('base64')
          address.username = ''; address.password = ''
        }
        const HttpsProxyAgent = httpsProxyAgent()
        agent = new HttpsProxyAgent(address, { ca, headers, signal: options.signal, rejectUnauthorized: true })
      }
    }
    try {
      return await new Promise((resolve, reject) => {
        let result, failure, ended = false
        const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
          method: 'GET', headers: Object.fromEntries(new Headers(options.headers)),
          agent: agent ?? false, ca, signal: options.signal, rejectUnauthorized: true,
        }, incoming => {
          const chunks = []
          let size = 0
          incoming.on('data', chunk => {
            size += chunk.length
            if (size > MAX_BODY) { incoming.destroy(new Error('书目响应过大，未使用该结果。')); return }
            chunks.push(chunk)
          })
          incoming.on('error', error => { failure ??= error; request.destroy(error) })
          incoming.on('end', () => {
            ended = true
            const status = incoming.statusCode
            const headers = new Headers()
            for (const [name, value] of Object.entries(incoming.headers)) {
              if (Array.isArray(value)) value.forEach(item => headers.append(name, item))
              else if (value !== undefined) headers.set(name, value)
            }
            try { result = new Response([204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers }) }
            catch { failure = networkError('书目来源返回了无效的 HTTP 响应。') }
          })
        })
        request.on('proxyConnect', connect => {
          if (connect.statusCode !== 200) {
            failure = networkError(connect.statusCode === 407 ? '代理要求认证，请核对代理认证设置。' : '代理连接失败（HTTP ' + connect.statusCode + '）。')
            request.destroy(failure)
          }
        })
        request.on('error', error => { failure ??= error })
        request.on('close', () => {
          if (failure) reject(failure)
          else if (!ended || !result) reject(networkError('书目连接提前关闭，未使用不完整结果。'))
          else resolve(result)
        })
        request.end()
      })
    } finally { agent?.destroy() }
  }
}
