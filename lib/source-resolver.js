/**
 * 获取层：把用户或模型给的一串「来源」解析成本地可读的 PDF。
 *
 * 这一层只回答一个问题——每条输入对应磁盘上的哪个文件。解析队列、去重、发布都不归它管，
 * 下游永远从 items[].pdfPath 拿结果。三条贯穿全文件的原则：
 *   1. 单条失败不中断整批：每条输入各自 try/catch，坏的那条进 failures，其余照常。
 *   2. 能降级就不失败：arXiv 元数据只是锦上添花，拿不到照样得给 pdfPath。
 *   3. 绝不信任远端：本地文件名由 URL 的 sha256 决定，内容必须过 %PDF- 头。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'

import { inspectPdf } from './documents.js'
import { scanPdfFolder } from './pdf-scan.js'
import { normalizeReference } from './tool-identity.js'
import { createBoundedDownloader, createPinnedHttpFetch, isPdfContentType } from './safe-download-fetch.js'

const ARXIV_PREFIX = /^arxiv:/i
// 版本号后缀可省：同一篇 2401.12345v2 仍指向同一个 abs 页。
const ARXIV_ID = /^\d{4}\.\d{4,5}(v\d+)?$/
/** 老式 arXiv 编号（`hep-th/9901001`、`math.GT/0309136`）：带类别前缀与斜杠，2015 年前的基本都是这种。 */
const ARXIV_OLD_ID = /^[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7}(v\d+)?$/
// 元数据端点固定 HTTPS：明文 HTTP 下中间人可以改写标题/作者/年份，而这些值会直接进库。
const ARXIV_API = 'https://export.arxiv.org/api/query?id_list='
const DOI_PREFIX = /^doi:/i
// DOI 注册者前缀固定是 10.+4~9 位数字；后缀按规范几乎可含任意字符，只排除空白。
const DOI_BODY = /^10\.\d{4,9}\/\S+$/
const HTTP_URL = /^https?:\/\//i
const LIBRARY_ID = /^[0-9a-f]{64}$/i
// 「看起来像路径」：含路径分隔符，或明写了 .pdf 后缀（不分大小写）。
// 只用来决定"找不到"时报哪一种错，不决定要不要去 stat —— 见 classifySource 末尾。
const PATH_LIKE = /[\\/]|\.pdf$/i
export const PDF_MAX_BYTES = 256 * 1024 * 1024
const HTML_MAX_BYTES = 5 * 1024 * 1024
const ATOM_MAX_BYTES = 4 * 1024 * 1024
const CROSSREF_MAX_BYTES = 16 * 1024 * 1024
const PDF_TIMEOUT_MS = 120_000
const HTML_TIMEOUT_MS = 30_000
const META_TIMEOUT_MS = 20_000
// 报错文案里的 URL 去掉 query，避免把签名 URL 的 token 写进日志或回执。
const safeUrlText = url => { try { const u = new URL(url); return u.origin + u.pathname } catch { return String(url) } }

/**
 * 判别失败时列出的全部合法写法。集中成常量而不是内联进错误串，
 * 是为了将来新增来源时只有一处会漏改。
 */
export const SUPPORTED_FORMS = [
  'arxiv:<arXiv id> 或裸编号（1706.03762 / 1706.03762v2）',
  '10.<4-9 位数字>/<后缀> 或 doi:<DOI>',
  'http:// 或 https:// 开头的 URL',
  'PDF 文件或文件夹的路径',
  '64 位十六进制 documentId（大小写均可）',
]

/**
 * 错误串把「支持的写法」放在最前、把用户输入放到最后。
 *
 * 因为 errorText() 会把错误截到 200 字符，而输入长度不可控：固定文案在前，
 * 截断就只会砍掉回声的输入，不会砍掉唯一能指导用户怎么改的那一半。
 */
function unrecognizedError(input) {
  return new Error(`无法识别输入的来源。\n支持的写法（多条用换行分隔）：${SUPPORTED_FORMS.join('、')}\n实际收到：${input}`)
}

/**
 * 写法合法、只是这个路径上确实没有东西时的报错。
 *
 * 和 unrecognizedError 分开是有意的：那条说的是「写法不合法」，这条说的是「写法合法、
 * 路径指错了」。两者该触发的下一步动作相反——前者去改写法，后者去改路径拼写。
 * 把只是打错一个字母的路径也报成「无法识别」，等于让调用方去修一个根本没坏的东西。
 *
 * 只有 ENOENT 才算「不存在」；EACCES/EPERM 这类是「文件在那儿但读不了」，那是另一条修法。
 */
function pathError(absolute, error) {
  return new Error(error?.code === 'ENOENT'
    ? `文件不存在：${absolute}`
    : `无法读取文件：${errorText(error)}`)
}

/** 上限 200：只说清"哪里坏了"，不要把上游的整段 HTML 或堆栈灌进 failures。 */
function errorText(error) {
  return String(error?.message ?? error).slice(0, 200)
}

/**
 * stat 的两态包装：拿到给 `{info}`，没拿到给 `{error}`。
 *
 * 保留错误对象本身、而不只回 null，是因为调用方要区分 ENOENT（路径写错了）与
 * EACCES/EPERM（文件在那儿但读不了）——那是两种不同的修复方向。
 */
async function tryStat(path) {
  try {
    return { info: await stat(path), error: null }
  } catch (error) {
    return { info: null, error }
  }
}

/**
 * 把 raw 切成逐条输入。
 *
 * 只按换行切，**不按逗号切**：Windows 路径与带查询串的 URL 都可能含逗号，
 * 按逗号切会把一条合法输入劈成两条无法识别的碎片。
 */
function splitInput(raw) {
  const source = Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
  return source.split(/\r\n|\r|\n/).map(line => line.trim()).filter(line => line !== '')
}

/**
 * 判别单个输入的来源类型（固定顺序，先中先返回）。
 *
 * 判别在这里抛错、由 resolvePdfSource 逐条收进 failures —— 拆成两步是为了让「哪一条坏了」
 * 与「整批怎么办」各自独立：分类器只认形式，批处理才决定要不要继续。
 *
 * @param {string} raw 单条输入（调用方已 trim 过）
 * @param {{cwd?: string}} [options]
 * @returns {Promise<{sourceType: string} & Record<string, string>>}
 */
export async function classifySource(raw, { cwd = process.cwd() } = {}) {
  const input = normalizeReference(String(raw))

  if (ARXIV_PREFIX.test(input)) {
    const id = input.replace(ARXIV_PREFIX, '').trim()
    // 前缀对但 id 不像 id：这里不猜，交回"无法识别"让合法写法列全。
    if (!ARXIV_ID.test(id) && !ARXIV_OLD_ID.test(id)) throw unrecognizedError(input)
    return { sourceType: 'arxiv', id }
  }

  if (DOI_PREFIX.test(input) || DOI_BODY.test(input)) {
    const doi = input.replace(DOI_PREFIX, '').trim()
    if (DOI_BODY.test(doi)) return { sourceType: 'doi', doi }
    throw unrecognizedError(input)
  }

  if (HTTP_URL.test(input)) return { sourceType: 'url', url: input }

  // 绝对路径先按 stat 定性：是文件夹就展开，是文件就单篇。
  // 都不是时它一定是路径问题（写成绝对路径本来就合法），所以报"文件不存在"而不是"无法识别"。
  if (isAbsolute(input)) {
    const absolute = resolve(input)
    const { info, error } = await tryStat(absolute)
    if (info?.isDirectory()) return { sourceType: 'folder', path: absolute }
    if (info?.isFile()) return { sourceType: 'local', path: absolute }
    throw pathError(absolute, error)
  }

  // 64 位十六进制排在相对路径解析之前：它就是 documentId，
  // 不该被当成 cwd 下一个恰好叫这个名字的文件去 stat。
  if (LIBRARY_ID.test(input)) return { sourceType: 'library', id: input.toLowerCase() }

  // 剩下的只可能是相对路径。本机工具不拦越界路径——模型给绝对路径是正常用法——
  // 但相对路径必须锚在 cwd 上，否则会跟着宿主进程的工作目录到处漂。
  const absolute = resolve(cwd, input)
  const { info, error } = await tryStat(absolute)
  if (info?.isDirectory()) return { sourceType: 'folder', path: absolute }
  if (info?.isFile()) return { sourceType: 'local', path: absolute }
  // 🔴 **裸 arXiv 编号**（`1706.03762`、`1706.03762v2`、老式 `hep-th/9901001`）：工具说明里
  // 一直这么示例，分类器却不认 —— 实测 `resolvePdfSource('1706.03762')` 直接 items=[]、
  // 「无法识别输入的来源」，连请求都没发。
  // 位置很关键：排在**相对路径之后**，cwd 里真有一个叫 `1706.03762` 的文件时路径优先。
  if (ARXIV_ID.test(input) || ARXIV_OLD_ID.test(input)) return { sourceType: 'arxiv', id: input }
  // 找不到才分岔：看着像路径的（nope/missing.pdf、打错的 typo.pdf）报"文件不存在"，
  // 让它去改路径；其余（foo bar 这种既无分隔符也无 .pdf 的）仍旧报"无法识别"，
  // 让它去改写法。两种错指向的动作不同，不能合并成一句。
  throw PATH_LIKE.test(input) ? pathError(absolute, error) : unrecognizedError(input)
}

/** 下载落盘根：插件自产的缓存统一放这里，不散落到调用方的工作目录。 */
function downloadsRoot(tmpRoot) {
  return join(tmpRoot || tmpdir(), 'pdf-analysis-downloads')
}

/**
 * rename 的瞬时冲突能用多久。
 *
 * Windows 上 rename 撞到的**不是**「目标已存在」而是「目标正被别的句柄占着」时，
 * 报的是 EPERM 而不是 EEXIST —— 那是安全软件、索引服务、或刚被另一个进程放下的句柄
 * 造成的几百毫秒抖动，重试一次就好。把它当永久失败，会让一次正常的下载莫名报错。
 */
const RENAME_RETRY_MS = [0, 10, 25, 50, 100]
const RENAME_TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY'])

const sleep = ms => (ms <= 0 ? Promise.resolve() : new Promise(resolve => { setTimeout(resolve, ms) }))

/**
 * 把校验过的临时文件搬到最终位置，返回是否搬成。
 *
 * 🔴 不能简单 `rename` 了事：同进程并发解析同一个 URL 时，几条路各自会把内容写到**自己**
 * 的临时名（UUID 各不相同），但最终目标名是按 URL 算的**同一个**。Windows 的 rename 不许
 * 覆盖已存在的文件，所以第二条路必定失败 —— 而它拿到的内容与第一条完全相同，报错纯属噪音。
 * 先到者胜：目标已经存在就直接用它的，内容由上面那步 `inspectPdf` 与本条同源的字节保证。
 */
async function commit(temp, target) {
  for (const delay of RENAME_RETRY_MS) {
    await sleep(delay)
    try {
      await rename(temp, target)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      if (!RENAME_TRANSIENT.has(error?.code)) throw error
    }
  }
  return false
}

/**
 * 造一个「按 URL 取本地 PDF」的函数，附带磁盘缓存。
 *
 * 缓存键取 sha256(url) 的前 16 位而不是远端文件名：远端给的 URL 尾段或
 * Content-Disposition 可以含 `..`、`/`、`\`，直接当文件名就是一个目录穿越。
 */
function createDownloader({ fetchBounded, signal, tmpRoot }) {
  const root = downloadsRoot(tmpRoot)
  let ready = null

  const ensureRoot = () => {
    if (!ready) {
      // 失败时清掉缓存的 promise：否则一次瞬时错误会让这个目录永远建不起来。
      ready = mkdir(root, { recursive: true }).catch(error => { ready = null; throw error })
    }
    return ready
  }

  const pathFor = url =>
    join(root, `${createHash('sha256').update(url).digest('hex').slice(0, 16)}.pdf`)

  async function cached(url) {
    const path = pathFor(url)
    const { info } = await tryStat(path)
    return info?.isFile() && info.size > 0 ? path : null
  }

  async function savePdfBytes(url, bytes) {
    const hit = await cached(url)
    if (hit !== null) return hit
    await ensureRoot()
    const target = pathFor(url)

    // 🔴 临时名必须**独占且唯一**：计数器是每个 downloader 实例自己的，而每次
    // `resolvePdfSource` 都会新建一个实例 —— 同一个进程里两次解析，第一次下载都会算出
    // `…-1.tmp.pdf`，两个写入踩同一个文件；其中一个 rename 时另一个已经把临时文件搬走，
    // 直接 ENOENT（实测 8 路并发里 4 路失败，具体数量随调度变）。用随机 UUID 命名，
    // 再以 `wx` 打开：万一还撞上，是当场失败，而不是两边交错写同一个文件。
    const temp = join(root, `${basename(target, '.pdf')}.${process.pid}-${randomUUID()}.tmp.pdf`)
    try {
      await writeFile(temp, bytes, { flag: 'wx' })
    } catch (error) {
      throw new Error(`无法写入下载文件：${errorText(error)}`)
    }
    try {
      // 有的站点回 200 + application/pdf，正文却是一个登录页 HTML；这里必须看真头。
      await inspectPdf(temp)
    } catch {
      await rm(temp, { force: true })
      throw new Error(`下载到的内容不是 PDF：${safeUrlText(url)}`)
    }
    if (await commit(temp, target)) return target
    await rm(temp, { force: true })
    const landed = await cached(url)
    if (landed !== null) return landed
    throw new Error(`无法写入下载文件：${safeUrlText(url)}`)
  }

  async function download(url) {
    const hit = await cached(url)
    if (hit !== null) return hit
    const res = await fetchBounded(url, { maxBytes: PDF_MAX_BYTES, timeoutMs: PDF_TIMEOUT_MS, signal })
    if (!res?.ok) throw new Error(`下载失败：HTTP ${res?.status}`)
    return savePdfBytes(url, res.bytes)
  }

  return { cached, download, savePdfBytes }
}

async function fetchText(fetchBounded, url, signal) {
  const res = await fetchBounded(url, { maxBytes: ATOM_MAX_BYTES, timeoutMs: META_TIMEOUT_MS, signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text
}

/**
 * XML 文本里的字符实体。
 *
 * 🔴 与 HTML 属性那条（{@link decodeAttribute}）**共用同一张表**：两边各写一份，迟早一边
 * 崩在非法码点上 —— 这里原来直接用 `String.fromCodePoint`，遇到 `&#99999999;` 会抛
 * RangeError，而一条元数据里的坏实体不该让整条来源失败。
 */
function decodeXml(text) {
  return decodeAttribute(text)
}

/**
 * 取标签文本。标签可能带属性（`<title type="text">`），所以属性段要整体吃掉。
 * 标签不存在时给空串，不抛错——Atom 少一个字段不该让整条来源失败。
 */
function tagText(xml, tag) {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)
  return match ? decodeXml(match[1]).replace(/\s+/g, ' ').trim() : ''
}

/**
 * 手写 Atom 解析：只认 arXiv 这一个端点会吐的形状，够用就行，
 * 不为它引第三方 XML 依赖（依赖越少，宿主升版时越没什么可坏的）。
 */
export function parseArxivEntry(xml) {
  // 必须先收窄到 <entry>：feed 自己也有 <title>（"ArXiv Query: ..."），
  // 在全篇抓第一个 <title> 会拿到它而不是论文标题。
  const entry = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i.exec(xml)
  if (!entry) throw new Error('arXiv 元数据里没有 <entry>')
  const body = entry[1]
  const authors = [...body.matchAll(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/gi)]
    .map(match => decodeXml(match[1]).replace(/\s+/g, ' ').trim())
    .filter(name => name !== '')
  const published = tagText(body, 'published')
  return {
    title: tagText(body, 'title'),
    authors,
    // arXiv 的 <published> 是完整时间戳，取前四位年份即可，不必引入时区换算的歧义。
    year: published === '' ? null : published.slice(0, 4),
  }
}

/**
 * arXiv 元数据响应的身份校验：`<entry>` 里的 `<id>` 必须指向请求的那一篇。
 *
 * 没有这道校验，响应里的题名/作者/年份可以来自任何一篇论文，而它们会直接进库。
 * 版本规则：请求没带版本时接受 arXiv 回的最新版，请求带了版本就必须精确相等 ——
 * 否则拿到的是另一个版本的事实。富化链路复用这同一个判定，避免两条路各写一套再次漂移。
 */
export function arxivEntryMatches(xml, id) {
  const returned = arxivEntryId(xml)
  if (returned === '') return false
  return returned.replace(/v\d+$/, '') === id.replace(/v\d+$/, '') && (!/v\d+$/.test(id) || returned === id)
}

/** Atom `<entry>` 里的 `<id>`（abs 链接里的标识，**带版本**）。取不到返回空串。 */
export function arxivEntryId(xml) {
  const entry = /<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/i.exec(String(xml ?? ''))?.[1] ?? ''
  return /<id>\s*https?:\/\/arxiv\.org\/abs\/([^<\s]+)\s*<\/id>/i.exec(entry)?.[1] ?? ''
}

/**
 * 响应里的 DOI 必须就是请求的那一篇。
 *
 * 只比标识：DOI 名称本身不区分大小写（ISO 26324），所以大小写差异仍是同一篇；
 * 除此之外任何差异都说明拿到的是别的论文。富化链路调用同一个函数——这套判定
 * 写两遍正是两条路会漂移的原因（arXiv 那边已经漂过一次）。
 */
export function doiMatches(returned, requested) {
  const normalize = value => (typeof value === 'string' ? value.trim().toLowerCase() : '')
  const actual = normalize(returned)
  return actual !== '' && DOI_BODY.test(actual) && actual === normalize(requested)
}

function encodeDoiPath(doi) {
  // Crossref 的路径就是 DOI 本身。`/` 是路径分隔符不能转成 %2F，但空格、`#`、`?` 必须转义，
  // 否则这些字符会被当成 URL 结构而不是 DOI 的一部分。
  return encodeURI(doi).replace(/#/g, '%23').replace(/\?/g, '%3F')
}

/**
 * HTML **属性值**里的字符实体。
 *
 * 🔴 只解提取出来的属性值，不对整页文本做替换：整页替换会改掉链接之间的边界（`&lt;a` 这类
 * 写法一解就变成真的标签），而这里要的只是「浏览器看到的那串地址」。落地页的下载链接常写成
 * `?download=1&amp;token=abc`，不解实体就会去请求带 `amp;token` 的地址（实测 403），
 * 而正确的 `&token` 路由从未被尝试。
 */
function decodeAttribute(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (whole, hex) => codePointOf(Number.parseInt(hex, 16), whole))
    .replace(/&#(\d+);/g, (whole, dec) => codePointOf(Number.parseInt(dec, 10), whole))
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    // &amp; 放最后：先解会把 "&amp;lt;" 变成 "&lt;"，再被上一条误伤成 "<"。
    .replace(/&amp;/gi, '&')
}

/** 码点非法的实体原样留着（不猜、也不抛）。 */
function codePointOf(code, whole) {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
}

function attrValue(tag, name) {
  // 左边界用 (?:^|\s) 而不是 \b：\b 在 "data-name=" 上也会命中，会把自定义属性误当成 name。
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)
  return match ? decodeAttribute(match[1] ?? match[2] ?? match[3] ?? '') : ''
}

function toAbsolute(href, baseUrl) {
  try {
    return new URL(href, baseUrl).href
  } catch {
    return ''
  }
}

/**
 * 在页面里找 PDF 链接：先认 citation_pdf_url，再退到第一个指向 .pdf 的 <a href>。
 *
 * 属性顺序不可控（`<meta content="..." name="...">` 同样合法），所以不是拿一条整标签正则去套，
 * 而是先切出标签、再逐个属性取值。
 */
export function findPdfLink(html, baseUrl) {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = attrValue(tag, 'name') || attrValue(tag, 'property')
    if (key.toLowerCase() !== 'citation_pdf_url') continue
    const content = attrValue(tag, 'content')
    const absolute = content === '' ? '' : toAbsolute(content, baseUrl)
    if (absolute !== '') return absolute
  }
  for (const tag of html.match(/<a\b[^>]*>/gi) ?? []) {
    const href = attrValue(tag, 'href')
    if (href === '') continue
    const absolute = toAbsolute(href, baseUrl)
    if (absolute === '') continue
    // 去掉 query/hash 再判后缀：下载链接常长成 `/paper.pdf?token=...`，带 query 一起判会漏。
    if (/\.pdf$/i.test(absolute.split(/[?#]/)[0])) return absolute
  }
  return null
}

function itemFor(pdfPath, sourceType, extra = {}) {
  const item = { pdfPath, pdfName: basename(pdfPath), sourceType }
  // 可选字段只在真有值时挂上：让 items 的键集合本身就能表达"这条拿到了什么"。
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null) item[key] = value
  }
  return item
}

async function resolveArxiv({ id }, ctx) {
  // 要下载的**具体版本**：先按请求的写法，拿到 Atom 之后再换成 arXiv 回的版本。
  let versioned = id
  let title = id
  let metadata = { authors: [], year: null, repository: 'arXiv', archiveId: id }
  try {
    const xml = await fetchText(ctx.fetchBounded, ARXIV_API + encodeURIComponent(id), ctx.signal)
    // 拿到的元数据必须确实是这一篇：对不上就宁可退化成 id 当标题，
    // 也不能把另一篇（或另一个版本）的年份、作者写进这条记录。
    if (!arxivEntryMatches(xml, id)) throw new Error('arXiv 返回了不同论文或版本，未使用该结果。')
    const parsed = parseArxivEntry(xml)
    title = parsed.title === '' ? id : parsed.title
    // 身份仍是不带版本的 id（版本会变，标识不该跟着变），但 **PDF 一律按带版本地址取**：
    // `/pdf/<id>` 是可变地址，而下载缓存按 URL 永久命中 —— 用不带版本的地址，第二次导入
    // 拿到的还是 v1 的字节，元数据却是 v2 的事实（实测：调用记录只有 API/PDF/API，没有第二次 PDF）。
    const returned = arxivEntryId(xml)
    if (/v\d+$/.test(returned)) versioned = returned
    metadata = { authors: parsed.authors, year: parsed.year, repository: 'arXiv', archiveId: id }
  } catch {
    // 元数据拿不到不是错误，是降级：这一条的成败只取决于 PDF 能不能下下来。
    // 这时也拿不到版本，只能沿用不带版本的地址（缓存可能给旧字节 —— 没有元数据就没有版本可依）。
  }
  const pdfUrl = `https://arxiv.org/pdf/${versioned}`
  const pdfPath = await ctx.download(pdfUrl)
  return [itemFor(pdfPath, 'arxiv', { sourceUrl: pdfUrl, title, metadata })]
}

async function resolveDoi({ doi }, ctx) {
  const response = await ctx.fetchBounded(`https://api.crossref.org/works/${encodeDoiPath(doi)}`, { maxBytes: CROSSREF_MAX_BYTES, timeoutMs: META_TIMEOUT_MS, signal: ctx.signal })
  if (!response.ok) throw new Error(`Crossref 请求失败：HTTP ${response.status}`)
  const message = JSON.parse(response.text)?.message ?? {}
  // 这里的 PDF 链接完全由响应给出，请求侧没有可锚定的地址，所以拿错了只能整条失败：
  // 降级成"只下 PDF"等于把另一篇的字节存进这一篇的记录。
  if (!doiMatches(message.DOI, doi)) {
    throw new Error(`Crossref 返回的 DOI 与请求不一致，未使用该结果（请求的是 ${doi}）`)
  }
  const title = Array.isArray(message.title) ? String(message.title[0] ?? '').replace(/\s+/g, ' ').trim() : ''
  const authors = (Array.isArray(message.author) ? message.author : [])
    .map(author => author?.name || [author?.given, author?.family].filter(value => typeof value === 'string' && value !== '').join(' ')).filter(Boolean)
  const issuedYear = message.issued?.['date-parts']?.[0]?.[0]
  // 只认声明了 application/pdf 的那条：同一条 message.link 里通常还挂着落地页（text/html）。
  const pdfLink = (Array.isArray(message.link) ? message.link : [])
    .find(link => String(link?.['content-type'] ?? '').toLowerCase() === 'application/pdf')
  if (!pdfLink?.URL) {
    throw new Error(`DOI 已解析到元数据，但发布方未提供可下载的 PDF 链接（${doi}）`)
  }
  const pdfPath = await ctx.download(pdfLink.URL)
  return [itemFor(pdfPath, 'doi', {
    sourceUrl: pdfLink.URL,
    title: title === '' ? doi : title,
    metadata: { authors, year: issuedYear === undefined ? null : String(issuedYear), doi },
  })]
}

async function resolveUrl({ url }, ctx) {
  // 先查缓存再发请求。这一步必须在这里、而不是只在 download 里：直链 PDF 的 URL 在抓之前
  // 就已经是最终下载地址了，等 download 去查等于已经白发一次请求。
  // 只认"这个 URL 曾直接下到过 PDF"；页面转链仍要抓页面才知道链接指向哪儿。
  const hit = await ctx.cachedDownload(url)
  if (hit !== null) return [itemFor(hit, 'url', { sourceUrl: url })]

  // 首跳落地页：读正文前按响应头选预算（application/pdf 用 PDF 256 MiB，其余 HTML 用 5 MiB）；
  // 超时从发起请求起算 HTML 30s，响应头确认为 PDF 后切换为 PDF 120s 总预算。
  const response = await ctx.fetchBounded(url, {
    maxBytesForResponse: res => (isPdfContentType(res.headers?.get?.('content-type')) ? PDF_MAX_BYTES : HTML_MAX_BYTES),
    timeoutMs: HTML_TIMEOUT_MS,
    timeoutMsPdf: PDF_TIMEOUT_MS,
    signal: ctx.signal,
  })
  if (!response.ok) throw new Error(`打开页面失败：HTTP ${response.status}`)
  const contentType = String(response.headers?.get?.('content-type') ?? '')
  // 相对 href 要按响应 URL 解析：页面可能 302 到了更深一层目录。
  const responseUrl = response.url || url

  // sourceUrl 一律记「字节从哪个 URL 来」，所以页面转链的情况记的是 PDF 链接而不是落地页。
  // 直链 PDF 的 bytes 已由本次 bounded 请求拉取并校验，不再二次下载。
  if (isPdfContentType(contentType)) {
    return [itemFor(await ctx.savePdfBytes(url, response.bytes), 'url', { sourceUrl: url })]
  }

  const html = response.text
  const pdfUrl = findPdfLink(html, responseUrl)
  if (pdfUrl === null) throw new Error('页面里没有找到 PDF 链接')
  return [itemFor(await ctx.download(pdfUrl), 'url', { sourceUrl: pdfUrl })]
}

async function resolveFolder({ path }, ctx) {
  // 不传 maxDepth：跟着 scanPdfFolder 的默认值走，深度策略只该在那个模块里定义一次。
  const { root, pdfs, unreadable } = await scanPdfFolder(path)
  const items = pdfs.map(pdf => itemFor(pdf, 'folder'))
  // 读不动的子目录不妨碍已经找到的 PDF 入库；只有"一个都没找到"才配当这条输入的失败。
  for (const entry of unreadable) {
    ctx.failures.push({ input: entry.path, error: `无法读取子目录：${entry.error}` })
  }
  if (items.length === 0) ctx.failures.push({ input: root, error: `文件夹里没有找到 PDF：${root}` })
  return items
}

async function resolveLibrary({ id }, ctx) {
  const found = typeof ctx.lookupDocument === 'function' ? await ctx.lookupDocument(id) : undefined
  const pdfPath = found?.pdfPath
  if (typeof pdfPath !== 'string' || pdfPath === '') throw new Error(`库里没有这篇论文：${id}`)
  return [itemFor(pdfPath, 'library', {
    sourceUrl: found.sourceUrl,
    title: found.title,
    metadata: found.metadata,
  })]
}

async function resolveOne(input, ctx) {
  const classified = await classifySource(input, { cwd: ctx.cwd })
  switch (classified.sourceType) {
    case 'arxiv': return resolveArxiv(classified, ctx)
    case 'doi': return resolveDoi(classified, ctx)
    case 'url': return resolveUrl(classified, ctx)
    case 'folder': return resolveFolder(classified, ctx)
    case 'library': return resolveLibrary(classified, ctx)
    default: return [itemFor(classified.path, 'local')]
  }
}

/**
 * 把一串来源解析成本地 PDF 路径。
 *
 * @param {string|string[]} raw 一条或多条来源，多条用换行分隔
 * @param {{cwd?: string, fetch?: typeof fetch, tmpRoot?: string,
 *          lookupDocument?: (id: string) => Promise<{pdfPath: string} | undefined>}} [options]
 * @returns {Promise<{items: Array<Record<string, unknown>>, failures: Array<{input: string, error: string}>}>}
 */
export async function resolvePdfSource(raw, options = {}) {
  const {
    cwd = process.cwd(),
    fetch: customFetch,
    tmpRoot,
    lookupDocument,
    signal,
    allowPrivateHosts = [],
    lookupImpl,
  } = options
  // 生产未传自定义 fetch 时恒用固定已验证 IP 的 pinnedFetch；显式传入的测试替身受控，不做 socket 绑定。
  const useCustomFetch = typeof customFetch === 'function'
  const transport = useCustomFetch
    ? customFetch
    : createPinnedHttpFetch({ lookupImpl: lookupImpl ?? undefined, allowPrivateHosts })
  const fetchBounded = createBoundedDownloader({
    fetchImpl: transport,
    lookupImpl: lookupImpl ?? undefined,
    allowPrivateHosts,
  })
  const downloader = createDownloader({ fetchBounded, signal, tmpRoot })
  const ctx = {
    cwd,
    signal,
    fetchBounded,
    savePdfBytes: downloader.savePdfBytes,
    download: downloader.download,
    cachedDownload: downloader.cached,
    lookupDocument,
    failures: [],
  }
  const items = []
  for (const input of splitInput(raw)) {
    try {
      items.push(...await resolveOne(input, ctx))
    } catch (error) {
      // 坏的那条只代表它自己：其余输入必须照常走完。
      ctx.failures.push({ input, error: errorText(error) })
    }
  }
  return { items, failures: ctx.failures }
}
