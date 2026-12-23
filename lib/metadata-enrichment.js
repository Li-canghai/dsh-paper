import { arxivEntryMatches, doiMatches, parseArxivEntry } from './source-resolver.js'
import { plainInlineText } from './inline-html.js'
import { splitAuthors } from './rename.js'
import { createConcurrencyGate } from './concurrency-gate.js'
import { createMetadataFetch } from './metadata-fetch.js'

const text = value => typeof value === 'string' ? value.trim() : ''
const first = value => text(Array.isArray(value) ? value[0] : value)
const titleKey = value => plainInlineText(text(value)).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const DOI = /^10\.\d{4,9}\/\S+$/i
const ARXIV = /^(?:\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?$/i
const TYPES = { 'journal-article': 'article', 'article-journal': 'article', 'proceedings-article': 'conference',
  'paper-conference': 'conference', book: 'book', 'book-chapter': 'chapter', chapter: 'chapter',
  dissertation: 'thesis', report: 'report', 'posted-content': 'preprint' }
// 🔴 `doi.or.kr` 是必需的：doi.org 对**韩国 KISTI 注册的 DOI**（前缀 `10.24225` 等）不做内容协商，
// 而是 302 到 `https://doi.or.kr/data/<doi>` 才返回 CSL-JSON。少了这一条，这类 DOI 的
// Crossref 是 404、转到 doi.or.kr 又撞白名单，整篇永远报「书目来源地址不受支持」
// （实测 HEMA / Korean Journal of Artificial Intelligence）。
// 它与 doi.org、data.crosscite.org 是同一角色的注册机构协商端点，不是任意落地页。
const PROVIDER_HOSTS = new Set(['api.crossref.org', 'doi.org', 'doi.or.kr', 'data.crosscite.org', 'api.datacite.org', 'aclanthology.org', 'export.arxiv.org'])
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH',
  'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'])
const CERTIFICATE_CODES = new Set(['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID'])
/**
 * 自动采纳的题名门槛：归一化后短于这个长度就不认。
 * 「A Paper」「Memory」这类短题名撞名概率太高，只作提示、不自动写入。
 */
const AUTO_TITLE_MINIMUM = 20
/**
 * 记录里的作者名常带注记：单位脚注（`(1)`）、邮箱、`†`/`*` 上标、`<sup>` 残留。
 * 比较前剥掉 —— 否则「Olaf Ronneberger (olaf@example.org)」与登记记录的
 * 「Olaf Ronneberger」会被判成两个不同的人，连正确的标识都用不了（实测 U-Net 那篇）。
 * 只剥**注记**，不碰姓名本身：姓氏与名字仍然逐字比较，绑错论文的防线不动。
 */
function plainAuthorName(value) {
  return text(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\u2020\u2021*\u2217]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function sameAuthor(left, right) {
  const parts = value => plainInlineText(text(value)).normalize('NFKD').toLowerCase()
    .replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu) ?? []
  const a = parts(left), b = parts(right)
  if (a.join(' ') === b.join(' ')) return a.length > 0
  if (a.length < 2 || b.length < 2 || a.at(-1) !== b.at(-1)) return false
  // Initials may abbreviate a given name; two different full names never match on surname alone.
  return a.slice(0, -1).length === b.slice(0, -1).length
    && a.slice(0, -1).every((name, index) => name === b[index]
      || (name.length === 1 || b[index].length === 1) && name[0] === b[index][0])
}

/** Crossref 与 arXiv 两路候选的先后：exact 排最前，similar 次之，其余保持来源顺序。 */
/**
 * arXiv 短语检索的退路：PDF 抽取的题名常带全大写与排版断词（`ASSIST-ANTS`），
 * 完整题名作为短语查询会落空，而冒号前的主标题通常还能命中。
 * 命中与否仍由 titleMatchOf 严格判定 —— 放宽的只是检索，不是采纳。
 */
function searchPrefixOf(title) {
  const head = text(title).split(/[:：]/)[0].trim()
  if (head === '' || head === text(title)) return ''
  return titleKey(head).length >= 6 ? head : ''
}
const MATCH_ORDER = { exact: 0, similar: 1, '': 2 }
const sortTitleMatches = rows => [...rows].sort((left, right) =>
  (MATCH_ORDER[left.match] ?? 2) - (MATCH_ORDER[right.match] ?? 2))

/**
 * 一条候选与当前记录的关系。**只有 exact 允许自动采纳**。
 *
 * 题名先归一化（NFKC + 去非字母数字），这一步同时吸收掉 PDF 抽取的两种常见污染：
 * 全大写，以及排版断词留下的连字符（`ASSIST-ANTS` 归一化后就是 `assistants`）。
 * 作者只用来反驳：已知的首位作者对不上时，再相等的题名也不采纳（同名论文是真实存在的）。
 */
function titleMatchOf(record, row) {
  const mine = titleKey(record.title)
  const theirs = titleKey(row.title)
  if (mine === '' || theirs === '') return ''
  if (mine === theirs) {
    if (mine.length < AUTO_TITLE_MINIMUM) return 'similar'
    const known = splitAuthors(record.authors)[0]
    const found = text(row.authors?.[0])
    if (!known || !found) return 'exact'
    return sameAuthor(known, found) ? 'exact' : ''
  }
  return mine.startsWith(theirs) || theirs.startsWith(mine) ? 'similar' : ''
}

function canTryAnotherSource(error) {
  return ['METADATA_TIMEOUT', 'METADATA_NETWORK'].includes(error?.code)
    || [404, 408, 429].includes(error?.status) || error?.status >= 500
}

export function metadataIdentifier(value) {
  let input = text(value)
  if (!input || input.length > 2048) return null
  // 🔴 前缀要在解析 URL **之前**剥掉。
  //
  // `doi:10.1234/x` 是个合法的 URI —— `new URL()` 会接受它并把 `protocol` 认成 `'doi:'`、
  // `hostname` 认成空串。于是它既不是 doi.org、也不是 aclanthology、也不是 arxiv.org，
  // 走进最后的 `else return null` —— 后面那句剥前缀的代码**永远执行不到**。
  // 实测：模型按提示写 `doi:10.1234/test` 或 `arxiv:2101.00001` 一律 null，
  // 而裸写同样的值能过，用户收到的却是一句「标识无效」。
  input = input.replace(/^doi:\s*/i, '').replace(/^arxiv:\s*/i, '').trim()
  try {
    const url = new URL(input)
    if (url.username || url.password || url.port) return null
    if (['doi.org', 'dx.doi.org'].includes(url.hostname)) input = decodeURIComponent(url.pathname.slice(1))
    else if (url.hostname === 'aclanthology.org') {
      const id = url.pathname.replace(/^\/|\/$/g, '').replace(/\.(?:pdf|bib)$/, '')
      if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(id)) return null
      input = '10.18653/v1/' + id
    } else if (['arxiv.org', 'export.arxiv.org', 'www.arxiv.org'].includes(url.hostname)) {
      input = url.pathname.replace(/^\/(?:abs|pdf)\//, '').replace(/\.pdf$/, '')
    } else return null
  } catch { /* Bare identifiers have no URL scheme. */ }
  if (DOI.test(input) && !/[<>"\\]/.test(input)) return { type: 'doi', id: input.toLowerCase() }
  if (ARXIV.test(input)) return { type: 'arxiv', id: input }
  return null
}

export function recordIdentifier(record) {
  for (const value of [record?.bibliography?.doi, record?.doi, record?.bibliography?.archiveId,
    record?.bibliography?.url, record?.bibliography?.sourceUrl, record?.sourceUrl]) {
    const identifier = metadataIdentifier(value)
    if (identifier) return identifier
  }
  return null
}

function publicationDate(parts) {
  if (!Array.isArray(parts) || !Number.isInteger(parts[0]) || parts[0] < 1500 || parts[0] > 2200) return {}
  const [year, month, day] = parts
  if (parts.length > 1 && (!Number.isInteger(month) || month < 1 || month > 12)) return {}
  if (parts.length > 2 && (!Number.isInteger(day) || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate())) return {}
  return { year: String(year), date: [year, ...(month ? [String(month).padStart(2, '0')] : []), ...(day ? [String(day).padStart(2, '0')] : [])].join('-') }
}

function fieldsOf(value) {
  const entries = Object.entries(value).filter(([key, item]) => Array.isArray(item)
    ? item.length > 0 && item.length <= 500 && item.every(name => typeof name === 'string' && name.length <= 1000)
    : typeof item === 'string' && item !== '' && item.length <= (key === 'abstract' ? 8192 : 2048))
  const fields = {}
  for (const [key, item] of entries) {
    if (Buffer.byteLength(JSON.stringify({ ...fields, [key]: item })) <= 16 * 1024) fields[key] = item
  }
  return fields
}

export function crossrefMetadata(value, expectedDoi) {
  const doi = metadataIdentifier(value?.DOI)
  // 与导入链路共用同一个判定：DOI 名称不区分大小写，但除此之外必须精确相同。
  if (doi?.type !== 'doi' || !doiMatches(doi.id, expectedDoi)) throw new Error('登记记录的 DOI 与请求不一致，未使用该结果。')
  const authors = (Array.isArray(value.author) ? value.author : []).map(row => text(row?.name) || [text(row?.given), text(row?.family)].filter(Boolean).join(' ')).filter(Boolean)
  const date = [value['published-print'], value['published-online'], value.published, value.issued]
    .map(row => publicationDate(row?.['date-parts']?.[0])).find(row => row.year) ?? {}
  let title = plainInlineText(first(value.title))
  const subtitle = plainInlineText(first(value.subtitle))
  if (title && subtitle && !titleKey(title).endsWith(titleKey(subtitle))) title += ': ' + subtitle
  return fieldsOf({ title, authors,
    ...date, itemType: TYPES[value.type] ?? '',
    publicationTitle: plainInlineText(first(value['container-title'])), publisher: text(value.publisher),
    volume: text(value.volume), issue: text(value.issue), pages: text(value.page),
    place: text(value['publisher-location']), language: text(value.language),
    doi: doi.id, url: 'https://doi.org/' + doi.id, abstract: plainInlineText(text(value.abstract)) })
}

export function cslMetadata(value, expectedDoi) {
  return crossrefMetadata({ ...value, type: value?.type, title: [value?.title],
    author: Array.isArray(value?.author) ? value.author.map(row => ({ ...row, name: row?.literal })) : [],
    'container-title': [value?.['container-title']], page: value?.page, 'publisher-location': value?.['publisher-place'],
    published: value?.issued, DOI: value?.DOI }, expectedDoi)
}

/** Read one BibTeX entry without evaluating macros or executable TeX. */
export function aclMetadata(bib, expectedDoi) {
  const head = /^\s*@(\w+)\s*\{\s*([^,\s]+)\s*,/.exec(bib)
  if (!head) throw new Error('出版方没有返回有效书目。')
  let index = head[0].length
  const fields = {}
  while (index < bib.length) {
    while (/[\s,]/.test(bib[index] ?? '') && index < bib.length) index++
    if (index >= bib.length) break
    if (bib[index] === '}') break
    const key = /^(\w+)\s*=\s*/.exec(bib.slice(index))
    if (!key) throw new Error('出版方书目字段格式无效。')
    index += key[0].length
    let value = ''
    const opening = bib[index]
    if (opening === '"' || opening === '{') {
      index++
      let depth = 0, closed = false
      for (; index < bib.length; index++) {
        const char = bib[index]
        if (char === '\\') { value += char + (bib[++index] ?? ''); continue }
        if (char === (opening === '"' ? '"' : '}') && depth === 0) { index++; closed = true; break }
        if (char === '{') depth++
        if (char === '}') depth--
        if (depth < 0) throw new Error('出版方书目括号不匹配。')
        value += char
      }
      if (!closed || depth !== 0) throw new Error('出版方书目未完整返回。')
    } else {
      const token = /^[^,\s}]+/.exec(bib.slice(index))
      if (!token) throw new Error('出版方书目值无效。')
      value = token[0]; index += value.length
    }
    if (Object.hasOwn(fields, key[1].toLowerCase())) throw new Error('出版方书目字段重复。')
    fields[key[1].toLowerCase()] = value
  }
  if (bib[index] !== '}' || bib.slice(index + 1).trim() !== '') throw new Error('出版方书目不是一个完整的独立条目。')
  // Remove BibTeX case-protection groups while retaining TeX math and command arguments.
  // 🔴 大小写保护括号要**剥到底**，不能只剥前面不是字母的那些：ACL 的题名普遍写成
  // `{P}er{LTQA}`、`{LLM}`，旧的 `(?<![A-Za-z\\])` 守卫会把 `{LTQA}`（前面是 `r`）留下来，
  // 于是补全永远报一条「题名冲突」—— 两边肉眼一模一样，差别只是花括号（实测 PerLTQA）。
  // 守卫本来是为了保住 TeX：改成**先保住 \$...\$ 数学段**（上面的 split 已经隔开），
  // 循环到不再变化为止即可。剥不干净的只会是真正的嵌套命令参数，那种交给下一行处理。
  const stripGroups = part => {
    let current = part, previous
    do { previous = current; current = current.replace(/\{([^{}]*)\}/g, '$1') } while (current !== previous)
    return current
  }
  const clean = value => text(value).split(/(\$\$[\s\S]*?\$\$|\$[^$]*?\$)/g).map((part, index) => index % 2 ? part
    : stripGroups(part).replace(/\\([&_#$%])/g, '$1')).join('').replace(/\s+/g, ' ')
  // 🔴 **部分 ACL 卷的 BibTeX 不带 `doi` 字段**（实测 SIGHAN 各年 2021–2025 都没有；
  // EMNLP / ACL / Findings / WNUT / SemEval 等都有 —— 是**按卷**而非按年份的差异）。
  // 以前这里无条件比对，空值自然对不上，于是「题名、作者、页码全对」的论文一律被判成
  // 「出版方书目的 DOI 与请求不一致」—— 而它不是网络错误，不会退到 Crossref
  // （那里登记得好好的），整篇就永远补不了书目（实测 PerLTQA、SIGHAN 2024）。
  // 身份仍由**取书目的 URL 本身**确定：它就是从 requested DOI 拼出来的，不是从 bib 里读的。
  // 所以只有 bib **主动声明**了另一个 DOI 才算指错论文，没声明就照常采纳它的事实。
  const declaredDoi = metadataIdentifier(clean(fields.doi))?.id
  if (declaredDoi !== undefined && !doiMatches(declaredDoi, expectedDoi)) throw new Error('出版方书目的 DOI 与请求不一致。')
  const authorParts = []
  let author = '', depth = 0
  const raw = text(fields.author)
  for (let offset = 0; offset < raw.length; offset++) {
    if (depth === 0 && /^\s+and\s+/i.test(raw.slice(offset))) {
      authorParts.push(author); author = ''
      offset += /^\s+and\s+/i.exec(raw.slice(offset))[0].length - 1
    } else {
      if (raw[offset] === '{') depth++
      if (raw[offset] === '}') depth--
      author += raw[offset]
    }
  }
  if (author) authorParts.push(author)
  // BibTeX uses "family, given" even for a single author.
  const normalizedAuthors = authorParts.map(name => {
    const cleaned = clean(name)
    return /^\{.*\}$/.test(text(name)) ? cleaned : splitAuthors(cleaned.includes(',') ? cleaned + ';' : cleaned).join(', ')
  }).filter(Boolean)
  const monthName = text(fields.month).toLowerCase()
  const month = /^\d{1,2}$/.test(monthName) ? Number(monthName) : ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(monthName.slice(0, 3)) + 1
  const year = /^\d{4}$/.test(clean(fields.year)) ? Number(clean(fields.year)) : NaN
  return fieldsOf({ title: clean(fields.title), authors: normalizedAuthors,
    ...publicationDate([year, ...(month ? [month] : [])]), itemType: head[1].toLowerCase() === 'inproceedings' ? 'conference' : '',
    citationKey: head[2], publicationTitle: clean(fields.booktitle || fields.journal), publisher: clean(fields.publisher),
    pages: clean(fields.pages).replace(/--/g, '-'), place: clean(fields.address), volume: clean(fields.volume), issue: clean(fields.number),
    doi: expectedDoi.toLowerCase(), url: `https://aclanthology.org/${expectedDoi.slice('10.18653/v1/'.length)}/` })
}

/** Public providers only; neither local PDF paths nor PDF bytes are sent. */
export function createMetadataResolver({ fetchImpl, networkMode = 'auto', timeoutMs = 20000, cacheMs = 30 * 60 * 1000, minArxivIntervalMs = 3000 } = {}) {
  const transport = fetchImpl ? null : createMetadataFetch({ mode: networkMode })
  const fetch = fetchImpl ?? transport.fetch
  const cache = new Map(), pending = new Map()
  const gate = createConcurrencyGate(2)
  let arxivTail = Promise.resolve(), nextArxiv = 0
  const request = (url, accept = 'application/json') => gate.run(async () => {
    if (new URL(url).hostname === 'export.arxiv.org') {
      const slot = arxivTail.then(async () => {
        const delay = Math.max(0, nextArxiv - Date.now())
        if (delay) await new Promise(resolve => setTimeout(resolve, delay))
        nextArxiv = Date.now() + minArxivIntervalMs
      })
      arxivTail = slot.catch(() => {})
      await slot
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      for (let redirects = 0; redirects < 4; redirects++) {
        const target = new URL(url)
        if (target.protocol !== 'https:' || !PROVIDER_HOSTS.has(target.hostname) || target.username || target.password || target.port) throw new Error('书目来源地址不受支持。')
        const response = await fetch(url, { headers: { Accept: accept }, signal: controller.signal, redirect: 'manual' })
        if ([301,302,303,307,308].includes(response.status)) {
          try { await response.body?.cancel() } catch { /* The next request owns no part of this response. */ }
          url = new URL(response.headers.get('location'), url).href
          continue
        }
        if (!response.ok) {
          try { await response.body?.cancel() } catch { /* Preserve the HTTP failure. */ }
          throw Object.assign(new Error('书目来源 ' + target.hostname + ' 请求失败（HTTP ' + response.status + '）。'), { status: response.status })
        }
        const maximum = 1024 * 1024
        let body = ''
        if (response.body?.getReader) {
          const reader = response.body.getReader(), chunks = []
          let size = 0
          try {
            for (;;) {
              const next = await reader.read()
              if (next.done) break
              size += next.value.byteLength
              if (size > maximum) { await reader.cancel(); throw new Error('书目响应过大，未使用该结果。') }
              chunks.push(Buffer.from(next.value))
            }
          } finally { reader.releaseLock() }
          body = Buffer.concat(chunks).toString('utf8')
        } else body = await response.text()
        if (Buffer.byteLength(body) > maximum) throw new Error('书目响应过大，未使用该结果。')
        return body
      }
      throw new Error('书目来源重定向过多。')
    } catch (error) {
      const timedOut = controller.signal.aborted
      controller.abort()
      const host = new URL(url).hostname
      if (timedOut) throw Object.assign(new Error('书目来源 ' + host + ' 查询超时（' + timeoutMs / 1000 + ' 秒），请检查网络或稍后重试。'), { code: 'METADATA_TIMEOUT' })
      const code = error?.cause?.code ?? error?.code
      if (CERTIFICATE_CODES.has(code)) throw Object.assign(new Error('书目来源 ' + host + ' 的 HTTPS 证书校验失败，请检查系统时间、代理与受信任证书。'), { code: 'METADATA_TLS' })
      if (NETWORK_CODES.has(code) || error?.name === 'TypeError' && /fetch failed|terminated/i.test(error.message)) {
        throw Object.assign(new Error('无法连接书目来源 ' + host + '，请检查网络或代理设置后重试。'), { code: 'METADATA_NETWORK' })
      }
      if (['AbortError', 'TimeoutError'].includes(error?.name)) throw Object.assign(new Error('书目来源 ' + host + ' 的请求被中止，请重试。'), { code: 'METADATA_NETWORK' })
      throw error
    } finally { clearTimeout(timer) }
  })
  async function lookupDoi(id) {
    const url = 'https://api.crossref.org/works/' + encodeURIComponent(id)
    try {
      const body = JSON.parse(await request(url))
      return { fields: crossrefMetadata(body.message, id), sources: [{ provider: 'crossref', identifier: id, url }] }
    } catch (error) {
      if (!canTryAnotherSource(error)) throw error
      const doiUrl = 'https://doi.org/' + id.split('/').map(encodeURIComponent).join('/')
      return { fields: cslMetadata(JSON.parse(await request(doiUrl, 'application/vnd.citationstyles.csl+json')), id), sources: [{ provider: 'doi', identifier: id, url: doiUrl }] }
    }
  }
  async function cachedLookup(key, load) {
    const cached = cache.get(key)
    if (cached && cached.expires > Date.now()) return structuredClone(cached.value)
    if (pending.has(key)) return structuredClone(await pending.get(key))
    const task = Promise.resolve().then(load)
    pending.set(key, task)
    try {
      const value = await task
      if (cache.size >= 128) cache.delete(cache.keys().next().value)
      cache.set(key, { expires: Date.now() + cacheMs, value })
      return structuredClone(value)
    } finally { pending.delete(key) }
  }
  function lookup(identifier) {
    return cachedLookup(identifier.type + ':' + identifier.id, async () => {
      const { id, type } = identifier
      if (type === 'arxiv') {
        const url = 'https://export.arxiv.org/api/query?id_list=' + encodeURIComponent(id)
        const xml = await request(url, 'application/atom+xml')
        const entry = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i.exec(xml)?.[1] ?? ''
        // 与导入链路共用同一个判定：这套版本规则写两遍，正是两条路会漂移的原因。
        if (!arxivEntryMatches(xml, id)) throw new Error('arXiv 返回了不同论文或版本，未使用该结果。')
        const parsed = parseArxivEntry(xml)
        const published = /<published>\s*(\d{4})-(\d{2})-(\d{2})/.exec(entry)
        const linked = /<(?:arxiv:)?doi\b[^>]*>([^<]+)<\//i.exec(entry)?.[1]
        const doi = metadataIdentifier(linked)
        /** arXiv 条目自己的字段。声明了正式 DOI 时优先取正式版的，那条路失败才退回这里。 */
        const ownFields = () => fieldsOf({ title: parsed.title, authors: parsed.authors,
          ...publicationDate(published ? published.slice(1).map(Number) : []), itemType: 'preprint', publicationTitle: 'arXiv',
          repository: 'arXiv', archiveId: id, url: 'https://arxiv.org/abs/' + id })
        const arxivSource = { provider: 'arxiv', identifier: id, url: 'https://arxiv.org/abs/' + id }
        if (doi?.type === 'doi') {
          try {
            const formal = await lookup(doi)
            return { ...formal, fields: { ...formal.fields, repository: 'arXiv', archiveId: id }, sources: [...formal.sources, arxivSource] }
          } catch (error) {
            // 🔴 **arXiv 声明的 DOI 可能还没注册**：会议/期刊刚出版时作者已经把 DOI 填在 arXiv 页上，
            // 而注册机构尚未收录 —— handle 返回 responseCode 100、Crossref 与 DataCite 都是 404
            // （实测 CIKM 2026 那篇）。这时整条查询不该失败：arXiv 自己那份字段仍然可用，
            // 那个 DOI 也是真的，只是暂时取不到登记元数据，原样留下供人核对。
            if (!canTryAnotherSource(error)) throw error
            return { fields: { ...ownFields(), doi: doi.id }, sources: [arxivSource],
              warnings: ['arXiv 记录声明的 DOI ' + doi.id + ' 暂时取不到登记元数据（会议或期刊刚出版时常见），已改用 arXiv 自身字段。'] }
          }
        }
        return { fields: ownFields(), sources: [arxivSource] }
      }
      if (/^10\.18653\/v1\/[a-z0-9.-]+$/i.test(id)) {
        const url = `https://aclanthology.org/${id.slice('10.18653/v1/'.length)}.bib`
        let body
        try { body = await request(url, 'application/x-bibtex') }
        catch (error) { if (canTryAnotherSource(error)) return lookupDoi(id); throw error }
        return { fields: aclMetadata(body, id), sources: [{ provider: 'acl', identifier: id, url }] }
      }
      return lookupDoi(id)
    })
  }
  async function searchCrossrefTitle(title) {
    const url = 'https://api.crossref.org/works?rows=5&query.title=' + encodeURIComponent(title)
    const rows = JSON.parse(await request(url))?.message?.items ?? []
    return rows.slice(0, 5).flatMap(row => {
      const id = metadataIdentifier(row.DOI)
      if (!id) return []
      const fields = crossrefMetadata(row, id.id)
      return [{ identifier: id.id, title: fields.title ?? '', authors: (fields.authors ?? []).slice(0, 5),
        year: fields.year ?? '', url: 'https://doi.org/' + id.id, source: 'crossref' }]
    })
  }
  /**
   * arXiv 原本只支持按 id 精确查询 —— 而 AI 预印本只有 arXiv 有，Crossref 是空白区
   * （实测 LongMemEval / MemoryAgentBench / HippoRAG 2 / MEM1 在 Crossref 里都查不到）。
   * 这里补一条按题名搜索的路，同样的 `<entry>` 解析，但不接受任何未经校验的结果。
   */
  async function searchArxivTitle(title) {
    const url = 'https://export.arxiv.org/api/query?search_query=ti:%22' + encodeURIComponent(title) + '%22&max_results=5'
    const xml = await request(url, 'application/atom+xml')
    const entries = [...xml.matchAll(/<entry(?:\s[^>]*)?>[\s\S]*?<\/entry>/gi)].slice(0, 5)
    return entries.flatMap(entry => {
      const returned = /<id>\s*https?:\/\/arxiv.org\/abs\/([^<\s]+)\s*<\/id>/i.exec(entry[0])?.[1]
      const identifier = metadataIdentifier(returned)
      if (identifier?.type !== 'arxiv') return []
      let parsed
      try { parsed = parseArxivEntry(entry[0]) } catch { return [] }
      if (text(parsed.title) === '') return []
      return [{ identifier: identifier.id, title: parsed.title, authors: parsed.authors.slice(0, 5),
        year: parsed.year ?? '', url: 'https://arxiv.org/abs/' + identifier.id, source: 'arxiv' }]
    })
  }
  async function resolve(record, { identifier: supplied, search = true } = {}) {
    const bound = recordIdentifier(record)
    const identifier = supplied ? metadataIdentifier(supplied) : bound
    if (supplied && !identifier) throw new Error('identifier 须为 DOI、arXiv 编号或其官方页面地址。')
    if (identifier) {
      // 判定要等 lookup 之后（见下），所以这里得自己接住失败：否则一条 404 会把
      // 「你指的其实是另一篇」这个真正的原因盖掉。
      const result = await lookup(identifier).catch(error => {
        if (bound && supplied && (bound.type !== identifier.type || bound.id !== identifier.id))
          throw Object.assign(new Error('指定标识与论文已有标识不同，且该标识取不到元数据（' + error.message + '）；请先核对版本，未改动记录。'), { status: error.status, code: error.code })
        throw error
      })
      // 🔴 **两个标识不同不等于指错了论文**：同一篇论文的 arXiv 版与正式版 DOI 天然不同，
      // 而来源记录常常自己声明了另一个标识（arXiv 条目的 `<arxiv:doi>`、Crossref 的 archiveId）。
      // 声明与记录上那个一致就是同一篇，放行；对不上仍然拒绝 —— 那才是「绑错论文」的信号。
      // 实测（CIKM 2026 那篇）：记录里已有 ACM DOI，改用它的 arXiv 编号补全会被标识不同这条挡住，
      // 而那个 DOI 当时还没注册，两条路都走不通，整篇只能靠手写。
      if (bound && supplied && (bound.type !== identifier.type || bound.id !== identifier.id)) {
        const linked = recordIdentifier({ bibliography: result.fields })
        if (!linked || linked.type !== bound.type || linked.id !== bound.id) throw new Error('指定标识与论文已有标识不同；请先核对版本，未改动记录。')
      }
      // lookup 自己带回来的说明（如 arXiv 声明的 DOI 还没注册）要跟着走，不能在这里丢掉。
      const warnings = [...(result.warnings ?? [])]
      // 🔴 显式给出的标识是**明确的意图**，题名/首位作者对不上不足以否定它：
      //
      // 正式发表时改标题是常态（arXiv 「Swish: a Self-Gated Activation Function」→ 后来的
      // 「Searching for Activation Functions」；DeepSeek-R1 进 Nature 后标题整句重写），
      // 而记录里的题名常常本身就有脏值（全大写、OCR 断词、少一个字母、被截断）。
      // 过去这里一律拒绝，结果是**越是需要修的论文越修不了自己** —— 实测连着三篇
      // （U-Net 作者带邮箱、Switch Transformers 的 Eficient、DeepSeek-R1 改了标题）
      // 都只能用标识取不到数据，最后全靠手写。
      //
      // 改成：两个信号**同时**相反才拒绝（那更像指错了论文），只有一个对不上就放行，
      // 但把差异记进 warnings 带出去，让预览和工具回执都能看见、由人来核对。
      if (supplied && !bound) {
        const sameTitle = !titleKey(record.title) || titleKey(record.title) === titleKey(result.fields.title)
        // 🔴 作者仍然**严判**：它是"绑错论文"的最强信号（同姓不同名都要拦，见
        // test 里 different full given names 那条）。但比较前先剥掉记录里的注记
        // （邮箱、单位脚注、† 上标）—— 那不改变姓名本身，只是把脏数据还原成名字。
        const known = plainAuthorName(splitAuthors(record.authors)[0])
        const found = plainAuthorName(result.fields.authors?.[0])
        if (known && found && !sameAuthor(known, found)) throw new Error('指定标识的首位作者与当前论文不一致，未改动记录。')
        if (!sameTitle) warnings.push('题名与当前记录不同（正式发表改名很常见）')
      }
      return { ...result, identifier, ...(warnings.length > 0 ? { warnings } : {}) }
    }
    const title = text(record.title)
    if (!search || !title || /^[a-z]:[\\/]|^\/|\.pdf$/i.test(title)) return { fields: {}, sources: [], candidates: [] }
    // Crossref 先查：它有登记的就别浪费 arXiv 的 3 秒限速配额。任一路失败都不阻断另一路。
    const failures = []
    let rows = []
    try { rows = await cachedLookup('title:crossref:' + title, () => searchCrossrefTitle(title)) } catch (error) { failures.push(error) }
    const hasExact = () => rows.some(row => titleMatchOf(record, row) === 'exact')
    if (!hasExact()) {
      try { rows = rows.concat(await cachedLookup('title:arxiv:' + title, () => searchArxivTitle(title))) } catch (error) { failures.push(error) }
    }
    // 完整题名落空时再试一次冒号前的主标题（断词/全大写污染下它往往还能命中）。
    const prefix = searchPrefixOf(title)
    if (!hasExact() && prefix !== '') {
      try { rows = rows.concat(await cachedLookup('title:arxiv:' + prefix, () => searchArxivTitle(prefix))) } catch (error) { failures.push(error) }
    }
    const seen = new Set()
    rows = rows.filter(row => {
      const key = row.source + ':' + row.identifier
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (rows.length === 0) {
      if (failures.length > 0) throw failures[0]
      return { fields: {}, sources: [], candidates: [] }
    }
    const marked = rows.map(row => ({ ...row, match: titleMatchOf(record, row) }))
    // 只有「题名完全相等且唯一」才自动采纳 —— 相似度只用于排序与提示，绝不用来写入。
    const exact = marked.filter(row => row.match === 'exact')
    if (exact.length === 1) {
      const found = metadataIdentifier(exact[0].identifier)
      if (found) {
        const result = await lookup(found)
        // The exact record must independently pass the same title and author checks as the search hit.
        if (titleMatchOf(record, result.fields) === 'exact') {
          return { ...result, identifier: found, auto: true, matchedBy: exact[0].source }
        }
      }
    }
    return { fields: {}, sources: [], candidates: sortTitleMatches(marked) }
  }
  return { resolve, dispose: () => transport?.dispose() }
}
