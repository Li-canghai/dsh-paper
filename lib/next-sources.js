// Full-mode source adapter: reuse the existing vetted resolver for external sources,
// and turn complete library ids into the same ordered item list. No legacy store is used.
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { isWithin } from './mirror-export.js'
import { resolvePdfSource } from './source-resolver.js'
import { DOCUMENT_ID_PATTERN, normalizeReference } from './tool-identity.js'

const LINE_BREAK = /\r\n|\r|\n/
const HTTP_URL = /^https?:\/\//i
const ARXIV_PREFIX = /^arxiv:/i
const ARXIV_ID = /^\d{4}\.\d{4,5}(v\d+)?$/
const ARXIV_OLD_ID = /^[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7}(v\d+)?$/
const DOI_PREFIX = /^doi:/i
const DOI_BODY = /^10\.\d{4,9}\/\S+$/

function remoteOrIdentifier(value) {
  return HTTP_URL.test(value) || ARXIV_PREFIX.test(value) || DOI_PREFIX.test(value) ||
    DOI_BODY.test(value) || ARXIV_ID.test(value) || ARXIV_OLD_ID.test(value)
}

export function splitSourceLines(raw) {
  if (typeof raw !== 'string') return []
  return raw.split(LINE_BREAK).map(line => line.trim()).filter(line => line !== '')
}

function failureOf(value) {
  if (value instanceof Error) return value.message || '未知错误'
  if (typeof value === 'string') return value || '未知错误'
  if (value && typeof value === 'object') {
    if (typeof value.error === 'string' && value.error) return value.error
    if (typeof value.message === 'string' && value.message) return value.message
  }
  return String(value ?? '未知错误')
}

function externalFailure(value) {
  if (typeof value === 'string') return { input: '', error: failureOf(value) }
  return {
    input: typeof value?.input === 'string' ? value.input : '',
    error: failureOf(value?.error ?? value?.message ?? value),
  }
}

/**
 * Resolve newline-separated sources. Contiguous external lines go through one
 * resolvePdfSource call so download cache and metadata checks stay in that layer.
 * Complete document ids stay local to the next store and never invoke a downloader.
 */
export function createNextSources({ tmpRoot, fetch, cwd, allowPrivateHosts = [], protectedPaths = [], resolve: resolver = resolvePdfSource } = {}) {
  if (typeof resolver !== 'function') throw new TypeError('next-sources requires a resolver function')
  const explicitCwd = typeof cwd === 'string' && cwd.trim() !== '' ? resolve(cwd) : undefined
  // Never let the host process cwd turn an unknown relative string into a local file.
  const resolverCwd = explicitCwd ?? join(tmpdir(), 'dsh-paper-no-session-cwd-' + randomUUID())
  const protectedRoots = (Array.isArray(protectedPaths) ? protectedPaths : [])
    .filter(root => typeof root === 'string' && root.trim() !== '').map(root => resolve(root))

  async function pathProblem(reference) {
    let absolute
    if (isAbsolute(reference)) absolute = resolve(reference)
    else if (explicitCwd) absolute = resolve(explicitCwd, reference)
    else return 'relative'
    let canonical
    try { canonical = await realpath(absolute) } catch { /* The resolver will report a missing path. */ }
    for (const candidate of canonical ? [absolute, canonical] : [absolute]) {
      for (const root of protectedRoots) {
        if (isWithin(root, candidate) || isWithin(candidate, root)) return 'protected'
      }
    }
    return null
  }

  return {
    async resolve(raw, { store, signal } = {}) {
      const items = [], failures = []
      let pending = []

      async function flush() {
        if (!pending.length) return
        const chunk = pending
        pending = []
        let result
        try {
          result = await resolver(chunk.join('\n'), { tmpRoot, fetch, cwd: resolverCwd, allowPrivateHosts, signal })
        } catch (error) {
          for (const line of chunk) failures.push({ input: line, error: failureOf(error) })
          return
        }
        if (Array.isArray(result?.items)) items.push(...result.items)
        if (Array.isArray(result?.failures)) failures.push(...result.failures.map(externalFailure))
      }

      for (const line of splitSourceLines(raw)) {
        const reference = normalizeReference(line)
        if (!DOCUMENT_ID_PATTERN.test(reference)) {
          if (!remoteOrIdentifier(reference)) {
            const problem = await pathProblem(reference)
            if (problem) {
              failures.push({ input: line, error: problem === 'relative'
                ? '相对路径没有可信会话目录，请使用绝对路径或远程标识。'
                : '来源不能指向或包含插件存储目录。' })
              continue
            }
          }
          pending.push(reference)
          continue
        }
        await flush()
        const documentId = reference.toLowerCase()
        let row
        try { row = store?.get?.(documentId) } catch { row = undefined }
        if (!row) {
          failures.push({ input: line, error: '库里没有这篇论文：' + documentId })
          continue
        }
        items.push({ sourceType: 'library', documentId, pdfPath: row.pdfPath, pdfName: row.pdfName })
      }
      await flush()
      return { items, failures }
    },
  }
}
