/**
 * 模型侧「指认一篇论文」的解析器。
 *
 * 🔴 为什么需要它：注入上下文里**没有** documentId —— `<dsh-paper-reference>` 只给
 * `pdf-name`、`markdown-path` 与章节树。工具若坚持要 64 位 id，模型只能从路径里抠，
 * 或者干脆编一个；`Paper_annotate` 原来的描述写「从注入的论文上下文里取」其实取不到。
 * 所以对模型统一只暴露一个字符串 `paper`，由本模块折成唯一的文档记录。
 *
 * 纯函数、无 IO：调用方先取 snapshot，再把 `documents` 传进来。
 */

/** 文档 id 是 PDF 内容的 sha256 十六进制串。 */
export const DOCUMENT_ID_PATTERN = /^[0-9a-f]{64}$/i

/** 一次最多列几个候选：够模型认出来即可，不必把整库倒出来。 */
export const MAX_CANDIDATES = 5

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

const lower = value => textOf(value).trim().toLowerCase()
const canonical = value => lower(value).normalize('NFC')

/**
 * 去掉成对引号与首尾空白。
 *
 * 与 `documents.js` 的 `inspectPdf` 同口径：资源管理器「复制文件地址」给的就是带引号的串，
 * 模型转述路径时也常顺手加引号。只有两端成对才剥，单边引号属畸形输入，原样留给匹配去失败。
 *
 * @param {unknown} value 模型给的原始值
 * @returns {string} 归一化后的引用
 */
export function normalizeReference(value) {
  const raw = textOf(value).trim()
  if (raw.length >= 2) {
    const first = raw[0]
    const last = raw[raw.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return raw.slice(1, -1).trim()
  }
  return raw
}

/**
 * 取文件名部分。
 *
 * 不 import `node:path`：POSIX 的 `basename` 会把 `C:\\papers\\a.pdf` 整个当成一个名字，
 * 而这个插件的路径全部来自 Windows。两种分隔符都认，跨平台测试也给同一个答案。
 *
 * @param {unknown} value 路径或文件名
 * @returns {string} 最后一段
 */
export function baseName(value) {
  const text = textOf(value)
  const cut = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'))
  return cut === -1 ? text : text.slice(cut + 1)
}

/**
 * 去扩展名的主名。`.pdf` 与 `.md` 都剥：模型的两种常见写法都要能命中同一条记录。
 *
 * @param {unknown} value 路径或文件名
 * @returns {string} 主名
 */
export function stemOf(value) {
  const base = baseName(value)
  return base.replace(/\.(?:pdf|md)$/i, '')
}

/**
 * 标点归一：保留字母、字形标记、数字与技术符号，其他连续段折成单个空格。
 *
 * 🔴 为什么匹配不能只做 `toLowerCase`：用户与模型写的**文件夹名**里，冒号、连字符、全角字符
 * 会各写各的 —— 磁盘上是 `2023 - Generative Agents- Interactive Simulacra`（冒号被规范化成
 * 连字符），模型照论文标题写成 `Generative Agents: Interactive Simulacra`。
 * 只比小写就得报「找不到」（实测：按文件夹名寻址一直失败）。
 * 归一之后 `:` / `-` / `—` / 全角变体都等价，词序不变；C++ 与 C# 等名字仍有区别。
 */
export function normalizePunctuation(value) {
  return textOf(value).normalize('NFKC').toLowerCase().replace(/[<>|*]|[^\p{L}\p{M}\p{N}\p{S}#]+/gu, ' ').replace(/\s+/g, ' ').trim()
}

/** 一条记录的全部「可被指认的名字」；记录内部去重，避免同一串被数两次。 */
function keysOf(document, normalize = lower) {
  const keys = new Set()
  const push = value => {
    const text = normalize(value)
    if (text !== '') keys.add(text)
  }
  push(document?.id)
  push(document?.pdfName)
  push(stemOf(document?.pdfName))
  push(document?.pdfPath)
  push(document?.markdownPath)
  push(stemOf(document?.markdownPath))
  push(document?.title)
  push(document?.sourcePdfPath)
  push(baseName(document?.sourcePdfPath))
  push(stemOf(document?.sourcePdfPath))
  // 🔴 论文在用户工作区里的**文件夹名**（`<分类>/2023 - 标题/`）也必须能用来指认 ——
  // 用户看的是资源管理器里的目录名，那是最自然的写法。取 sourceDir 的最后一段。
  push(baseName(document?.sourceDir))
  push(document?.sourceDir)
  return keys
}

/**
 * 把「一条论文」折成 {@link identifyDocument} 认的记录形状。**调用方不必自己拼。**
 *
 * 🔴 为什么要收成一个函数：判据里每多一个可匹配的名字（`sourceDir` 的文件夹名尤其），
 * 就必须在**每一处**构造记录的地方同步加一行。实测漏过两次 —— `Paper_library` 与
 * `Paper_read` 各自手拼一份，只补了一处，于是「按文件夹名找不到」在一个工具上好了、
 * 在另一个上照旧。收成一处之后，加字段只有这一个落点。
 *
 * 接受三种来源（state 记录 / 库视图行 / 读工具的条目）：同名字段含义一致，
 * id 两种键名都认（记录用 `id`，库行用 `documentId`）。
 *
 * @param {unknown} entry 任意一条论文来源。
 * @returns {object | null} 记录形状；不是对象时返回 null（调用方自行过滤）。
 */
export function identityRecordOf(entry) {
  if (entry === null || typeof entry !== 'object') return null
  return {
    id: entry.id ?? entry.documentId,
    pdfName: entry.pdfName,
    pdfPath: entry.pdfPath,
    markdownPath: entry.markdownPath,
    ...(Array.isArray(entry.addressAliases) ? { addressAliases: entry.addressAliases } : {}),
    title: entry.title,
    sourceDir: typeof entry.sourceDir === 'string' ? entry.sourceDir : '',
    sourcePdfPath: typeof entry.sourcePdfPath === 'string' ? entry.sourcePdfPath : '',
  }
}

/** 候选的一句话形式：篇名在前（模型一眼能认），id 在后（下一轮可直接用它）。 */
export function describeCandidate(document) {
  const id = textOf(document?.id)
  const name = textOf(document?.pdfName) || textOf(document?.title)
  if (name === '') return id
  return id === '' ? name : `${name} — ${id}`
}

function listOf(candidates) {
  return candidates.slice(0, MAX_CANDIDATES).map(document => `- ${describeCandidate(document)}`).join('\n')
}

const EMPTY_REFERENCE = '没有给出论文：paper 可以是 64 位 id、PDF 文件名（可省 .pdf）或 Markdown 绝对路径。'

/**
 * 把模型给的引用折成唯一的一篇文档。
 *
 * 两轮匹配：
 * 1. **精确**——id / 文件名 / 主名 / PDF 路径 / Markdown 路径 / 标题，全部大小写不敏感；
 * 2. **包含**——精确全落空时，用主名与标题做子串匹配（模型常写标题的前半截，或把年份作者省了）。
 *
 * 两轮都只接受唯一命中：多于一篇时**不猜**，把候选交回去让模型自己挑；一篇都没有时说明
 * 它可以写什么。子串轮必然更容易多命中，所以它的候选提示比精确轮更重要。
 *
 * @param {ReadonlyArray<object>} documents 文献库里的文档记录
 * @param {unknown} reference 模型给的 paper 值
 * @returns {{ document: object } | { error: string, candidates?: object[] }}
 */
export function identifyDocument(documents, reference) {
  const needle = lower(normalizeReference(reference))
  const list = Array.isArray(documents) ? documents.filter(row => row !== null && typeof row === 'object') : []
  if (needle === '') return { code: 'PAPER_REQUIRED', error: EMPTY_REFERENCE }

  // Literal names precede canonical Unicode and punctuation aliases in each matching tier.
  const canonicalNeedle = canonical(needle)
  const foldedNeedle = normalizePunctuation(reference)
  const idAddress = /^[0-9a-f]{8,64}$/i.test(needle)
  const pathAddress = /^(?:[a-z]:[\\/]|[\\/]|\.{1,2}[\\/])/i.test(needle)
  const pathKey = value => lower(value).replaceAll('\\', '/').replace(/\/{2,}/g, '/')
  let exact = list.filter(document => {
    if (idAddress) return DOCUMENT_ID_PATTERN.test(document.id) && lower(document.id).startsWith(needle)
    if (pathAddress) return [document.pdfPath, document.markdownPath, document.sourcePdfPath, document.sourceDir,
      ...(Array.isArray(document.addressAliases) ? document.addressAliases : [])]
      .some(path => typeof path === 'string' && pathKey(path) === pathKey(needle))
    return keysOf(document).has(needle)
  })
  if (exact.length === 0 && !idAddress && !pathAddress) {
    exact = list.filter(document => keysOf(document, canonical).has(canonicalNeedle))
  }
  if (exact.length === 0 && !idAddress && !pathAddress && foldedNeedle !== '') {
    exact = list.filter(document => keysOf(document, normalizePunctuation).has(foldedNeedle))
  }
  if (exact.length === 1) return { document: exact[0] }
  if (exact.length > 1) {
    return { code: 'AMBIGUOUS_PAPER', error: `「${needle}」匹配到 ${exact.length} 篇论文，请写得更具体（或用 Paper_library 查）：\n${listOf(exact)}`, candidates: exact }
  }

  // Explicit addresses never fall back to a title belonging to a different paper.
  let partial = idAddress || pathAddress ? [] : list.filter(document => {
    const stem = lower(stemOf(document?.pdfName))
    const title = lower(document?.title)
    const folder = lower(baseName(document?.sourceDir))
    return [stem, title, folder].some(value => value !== '' && value.includes(needle))
  })
  if (partial.length === 0 && !idAddress && !pathAddress) {
    partial = list.filter(document => [stemOf(document?.pdfName), document?.title, baseName(document?.sourceDir)]
      .some(value => canonical(value).includes(canonicalNeedle)))
  }
  if (partial.length === 0 && !idAddress && !pathAddress && foldedNeedle !== '') {
    partial = list.filter(document => [document?.pdfName, document?.title, baseName(document?.sourceDir)]
      .some(value => {
        const folded = normalizePunctuation(value)
        return folded !== '' && folded.includes(foldedNeedle)
      }))
  }
  if (partial.length === 1) return { document: partial[0] }
  if (partial.length > 1) {
    return { code: 'AMBIGUOUS_PAPER', error: `「${needle}」匹配到 ${partial.length} 篇论文，请写得更具体（或用 Paper_library 查）：\n${listOf(partial)}`, candidates: partial }
  }

  return { code: 'PAPER_NOT_FOUND', error: `文献库里找不到「${needle}」。paper 可以写 64 位 id、PDF 文件名（可省 .pdf）、Markdown 绝对路径或标题片段；先用 Paper_library 查一下也行。` }
}
