/**
 * Paper_library 工具：文献库的读取与管理。
 *
 * 分工与 pdf-analysis-tool.js 一致 —— 这里是**模型的入口**（schema、校验、可执行的中文回执），
 * 真正的库操作经 deps.run 交回 index.js：那条路已经拥有写锁（serializeLibrary）、条目文件、
 * 集合校验与回收站语义，工具另起一套只会造出第二个真相源。
 *
 * 查询与筛选是纯函数，留在这个模块里是为了能直接测：它们决定模型能不能在几十上百篇里
 * 找到目标，属于本工具的行为，不是执行细节。
 */

import { identifyDocument, identityRecordOf } from './tool-identity.js'
import { createLibraryModel } from './library-model.js'
import { yearOf } from './library.js'
import { citationMetadataWithDisk } from './citation-metadata.js'
import { BIBLIOGRAPHY_SCHEMA, METADATA_FIELDS, METADATA_SOURCES_SCHEMA, ENRICHMENT_SCHEMA, metadataSourceRows, validateMetadata } from './paper-metadata.js'
import { toolContract } from './tool-contract.js'

/** 一页最多返回多少篇。再多人也读不完，而且会一次性吃满上下文。 */
export const MAX_LIMIT = 100

/** list 的默认页大小。 */
export const DEFAULT_LIMIT = 20

/** 阅读状态的合法取值，与 library.js 的 READ_STATUSES 同值。 */
export const STATUSES = Object.freeze(['unread', 'reading', 'read'])

/**
 * 引用格式。三份实现都在 export.js 里，工具只负责选一种。
 *
 * 🔴 **拼写必须与宿主侧一致**（`tool-host.js` 的 `exportFor`、`/export` 路由的缺省值、
 * 客户端按钮传的值都是 `gb-t-7714`）。这里曾写成 `gb7714`，于是两个值都取不到结果：
 * 传 `gb7714` 被工具层放行、到宿主层被判「引用格式必须是 gb-t-7714」；
 * 传 `gb-t-7714` 又被工具层的 enum 先拒掉 —— **一个能用的值都没有**。
 * 工具层的 enum 是模型唯一看得到的说明书，它以什么拼写出现，模型就会以什么拼写调用。
 */
export const CITATION_FORMATS = Object.freeze(['bibtex', 'ris', 'csl-json', 'csl', 'apa', 'gb-t-7714'])

/**
 * 排序方式，与 library.js 的 SORT_MODES **同值**（两处各写一份，改一处必须改两处）。
 * 年份的方向并进模式名：`year-desc` 新 → 旧，`year-asc` 旧 → 新。
 */
export const SORT_MODES = Object.freeze(['added', 'title', 'opened', 'year-desc', 'year-asc'])

const NEEDS_COLLECTION = new Set(['collection-rename', 'collection-move', 'collection-remove', 'file', 'unfile', 'collection-merge', 'collection-move-items'])
const NEEDS_NAME = new Set(['rename', 'collection-add', 'collection-rename'])
const NEEDS_TAG = new Set(['tag', 'untag'])
const GROUP_ACTIONS = new Set(['group-hide', 'group-pin'])

export const ACTIONS = Object.freeze([
  'list', 'get', 'metadata', 'rebuild', 'collections', 'citation', 'notes', 'html',
  'star', 'pin', 'status', 'tag', 'untag',
  'collection-add', 'collection-rename', 'collection-move', 'collection-remove', 'file', 'unfile',
  'rename', 'trash', 'restore', 'inject', 'uninject',
  'sort', 'group-hide', 'group-pin',
  'bind', 'rebind', 'unbind',
  'tags', 'tag-rename',
  'collection-merge', 'collection-move-items',
  'import', 'export', 'styles', 'style-install', 'style-select',
])

/** 动作 → 一句话用途。给模型看，也用来拼「动作不认识」的提示。 */
const ACTION_TEXT = Object.freeze({
  list: '列出/筛选库里的论文',
  get: '看一篇的完整记录',
  metadata: '手工修改 fields，或 enrich=true 查询补全书目（默认预览）',
  rebuild: '重建章节树或检索索引；默认 dryRun=true 只预览，不重新解析 PDF',
  collections: '看集合树与各集合的篇数',
  citation: '导出单篇书目或 CSL 引用（bibtex / ris / csl-json / csl / apa / gb-t-7714）',
  import: '导入 data 中的 BibTeX/RIS/CSL-JSON；默认预览，dryRun=false 保存，可无 PDF',
  export: '批量导出 papers 的书目文件或 CSL 参考文献表，返回下载地址',
  styles: '列出内置与已安装的 CSL 样式、默认样式和语言',
  'style-install': '安装 data 中的本地 CSL XML；父样式须已安装，不联网下载',
  'style-select': '按 style 键选择默认 CSL 样式，可指定 locale',
  notes: '导出这批论文的笔记 Markdown',
  html: '把论文导出成 HTML 文件',
  star: '加/取消星标',
  pin: '置顶/取消置顶',
  status: '改阅读状态（unread / reading / read）',
  tag: '加标签',
  untag: '移除标签',
  'collection-add': '建集合（可指定父集合）',
  'collection-rename': '集合改名',
  'collection-move': '把集合移到另一个父集合下',
  'collection-remove': '删集合（只删集合，不动论文本体）',
  file: '把论文归入集合',
  unfile: '把论文移出集合',
  rename: '重命名论文（改 PDF 文件名与全部派生文件）',
  trash: '移入回收站（可还原）',
  restore: '从回收站还原',
  inject: '把论文推进当前会话上下文，提供论文 id 与目录；正文通过 Paper_read 继续读取',
  uninject: '取消注入',
  sort: '改文献库排序方式',
  'group-hide': '显示/隐藏侧栏的某个分组',
  'group-pin': '置顶/取消置顶侧栏的某个分组',
  bind: '把工作区文件夹绑到库记录上（扫目录、按内容匹配、记下 sourceDir；不解析也不动你的文件）',
  rebind: '把某条记录的源目录显式指到一个文件夹（PDF 换过版本、哈希对不上时用这个）',
  unbind: '解绑某条记录的源目录（划线与笔记都保留）',
  tags: '列出全库所有标签 + 每个标签多少篇（找分叉、决定归并）',
  'tag-rename': '全库把一个标签改成另一个（改名即合并：撞上同名标签时两拨自动收拢）',
  'collection-merge': '把一个集合的全部成员并入另一个集合，然后删掉来源集合（并集，不搬走）',
  'collection-move-items': '把来源集合里的成员整体移到目标集合（keepInSource=true 则只加入不移动）',
})

/**
 * 回执动词：宿主没给 notice 时的兜底。
 *
 * 🔴 不能用 ACTION_TEXT —— 那是给 enum 看的一句话说明，拼进「…完成。」会变成
 * 「删集合（只删集合，不动论文本体）完成。」。这里只放动词。
 */
const ACTION_VERB = Object.freeze({
  'collection-remove': '删集合',
  'collection-merge': '合并集合',
  'collection-move-items': '整组移动',
  'collection-add': '建集合',
  'collection-rename': '集合改名',
  'collection-move': '移动集合',
  file: '归入集合',
  unfile: '移出集合',
  rename: '改名',
  'tag-rename': '改名标签',
})

const PAPER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    paper: { type: 'string' },
    documentId: { type: 'string' },
    title: { type: 'string' },
    authors: { type: 'array', items: { type: 'string' } },
    authorsEtal: { type: 'boolean', description: '作者名单不完整（只拿到首位，后面还有人）：渲染引用时写「等 / et al.」。' },
    year: { type: 'string' },
    bibliography: BIBLIOGRAPHY_SCHEMA,
    metadataSources: METADATA_SOURCES_SCHEMA,
    status: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    starred: { type: 'boolean' },
    collections: { type: 'array', items: { type: 'string' } },
    markdownPath: { type: 'string' },
    sourceDir: { type: 'string', description: '这篇论文在用户工作文件夹中的来源目录，可关联配套资料。' },
    sourcePdfPath: { type: 'string', description: '导入时的工作文件夹 PDF；与 documentId 指向同一份论文内容，文件可能已被用户移动。' },
    readable: { type: 'boolean', description: 'Markdown 是否存在、非空且带块标记（false = 这篇现在读不了，跨篇检索也搜不到它）。' },
    bibliographicOnly: { type: 'boolean', description: 'true 表示仅有书目信息，尚无 PDF。' },
    trashed: { type: 'boolean' },
  },
  required: ['paper', 'documentId'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', description: '这次操作是否执行成功。' },
    action: { type: 'string', description: '执行的是哪个动作。' },
    notice: { type: 'string', description: '一句话说明发生了什么。' },
    papers: { type: 'array', items: PAPER_SCHEMA, description: '涉及或命中的论文。' },
    tags: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tag: { type: 'string' },
          count: { type: 'number', description: '有多少篇打了这个标签。' },
        },
        required: ['tag', 'count'],
      },
      description: 'tags 动作：全库标签清单，按篇数降序。',
    },
    collections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          path: { type: 'string' },
          parent: { type: 'string' },
          count: { type: 'number' },
        },
        required: ['name', 'path', 'count'],
      },
      description: '集合树（扁平前序列表，path 是「父 / 子」全路径）。',
    },
    total: { type: 'number', description: '符合筛选条件的总篇数（不受分页影响）。' },
    offset: { type: 'number' },
    limit: { type: 'number' },
    order: { type: 'string', description: 'list 实际使用的排序方式（order 参数，或全局设置）。' },
    citation: { type: 'string', description: 'citation 动作产出的引用文本。' },
    path: { type: 'string', description: '导出文件的绝对路径。' },
    url: { type: 'string', description: '导出结果的下载地址。' },
    bibliography: BIBLIOGRAPHY_SCHEMA,
    importReport: { type: 'object', additionalProperties: false, properties: {
      dryRun: { type: 'boolean' }, total: { type: 'number' }, imported: { type: 'number' }, updated: { type: 'number' }, unchanged: { type: 'number' },
    } },
    styleCatalog: { type: 'object', additionalProperties: false, properties: {
      selected: { type: 'string' }, locale: { type: 'string' }, locales: { type: 'array', items: { type: 'string' } }, warnings: { type: 'array', items: { type: 'string' } },
      styles: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        key: { type: 'string' }, id: { type: 'string' }, title: { type: 'string' }, parent: { type: 'string' }, builtin: { type: 'boolean' },
      } } },
    } },
    enrichment: ENRICHMENT_SCHEMA,
    maintenance: { type: 'object', additionalProperties: false, properties: {
      target: { type: 'string' }, dryRun: { type: 'boolean' }, count: { type: 'number' },
    } },
    failures: { type: 'array', items: { type: 'string' }, description: '逐篇失败的原因；其余照常执行。' },
  },
  required: ['ok', 'action', 'notice'],
}

function textOf(value) {
  return typeof value === 'string' ? value : ''
}

function messageOf(error) {
  if (error instanceof Error && error.message !== '') return error.message
  const text = textOf(error)
  return text === '' ? '未知错误' : text
}

/** 丢掉 undefined 的键：输出 schema 是 additionalProperties: false，写明的 undefined 同样是多余键。 */
function definedFields(source) {
  const result = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) result[key] = value
  }
  return result
}

const lower = value => textOf(value).trim().toLowerCase()

/** 一篇的摘要行：只放模型真正会用的字段。 */
export function summarizePaper(entry, collectionPaths = new Map()) {
  const item = entry.item ?? {}
  const collections = collectionPaths.get(entry.documentId) ?? []
  return definedFields({
    paper: textOf(entry.pdfName) || textOf(entry.documentId),
    documentId: textOf(entry.documentId),
    bibliographicOnly: entry.kind === 'bibliography' ? true : undefined,
    title: textOf(entry.title) || undefined,
    authors: Array.isArray(entry.authors) && entry.authors.length > 0 ? entry.authors.map(String) : undefined,
    year: textOf(entry.year) || undefined,
    status: textOf(item.status) || undefined,
    tags: Array.isArray(item.tags) && item.tags.length > 0 ? item.tags.map(String) : undefined,
    starred: item.starred === true ? true : undefined,
    collections: collections.length > 0 ? collections : undefined,
    markdownPath: textOf(entry.markdownPath) || undefined,
    // 用户工作区里那篇论文的文件夹：sibling 的 Source/、Reproduction/、Thought.md 都按它推。
    // 只有本地入库过的论文才有，缺一个不动手（arxiv/doi 直接入库的没有可选目录）。
    sourceDir: textOf(entry.sourceDir) || undefined,
    sourcePdfPath: textOf(entry.sourcePdfPath) || undefined,
    // 能不能读：Markdown 存在、非空、且带块标记（没有标记的正文检索看不见）。
    // 由库视图（index.js 的 libraryItems）算好带上来 —— 只给路径等于把这件事推给调用方，
    // 而模型没有 stat，更没有「文件里有没有块标记」这个知识。
    readable: entry.readable === false ? false : true,
    trashed: item.trashed === true ? true : undefined,
  })
}

/**
 * 年份比较：**缺年份恒排最后**，两个方向都一样（升序时把它顶到最前等于宣称「它最早」）。
 */
function compareYear(left, right, mode) {
  const a = yearOf(left.year)
  const b = yearOf(right.year)
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1
  return mode === 'year-asc' ? a - b : b - a
}

/**
 * 库列表的排序。与面板 `client.js` 的 `librarySort` **同一条规则**（两处各写一份会分叉）：
 * 置顶恒定在最前，同一档内再按所选方式排；时间缺失（还没落过 item.json）排在最后，
 * 它表达的是「还没登记」而不是「很久以前」。
 *
 * 年份两支的缺失口径相同：**没有出版年份的论文在两个方向下都排最后** —— 升序时把它顶到
 * 最前面等于宣称「它的年份最早」，而它根本没有年份。
 *
 * @param {object[]} entries 库视图的条目
 * @param {'added'|'title'|'opened'|'year-desc'|'year-asc'} mode 排序方式
 * @returns {object[]} 新数组（不改入参）
 */
export function sortEntries(entries, mode) {
  const list = [...(Array.isArray(entries) ? entries : [])]
  const timeOf = value => (typeof value === 'string' && value !== '' ? Date.parse(value) : NaN)
  const compare = (left, right) => {
    if (mode === 'title') return String(left.pdfName ?? '').localeCompare(String(right.pdfName ?? ''), 'zh')
    if (mode === 'year-desc' || mode === 'year-asc') return compareYear(left, right, mode)
    const field = mode === 'opened' ? 'lastOpened' : 'added'
    const a = timeOf(left.item?.[field])
    const b = timeOf(right.item?.[field])
    if (Number.isNaN(a) && Number.isNaN(b)) return 0
    if (Number.isNaN(a)) return 1
    if (Number.isNaN(b)) return -1
    return b - a
  }
  return list.sort((left, right) => {
    const pin = (right.item?.pinned === true ? 1 : 0) - (left.item?.pinned === true ? 1 : 0)
    return pin !== 0 ? pin : compare(left, right)
  })
}

/**
 * compact 模式的摘要行：拿全库 id 去批量操作时用的最小集合。
 *
 * 73 篇全量 `summarizePaper` 会带上标题、作者、路径、可读性…… 一次几万字符；
 * 而「把全库 id 收集起来打标签」这类操作只要 id + 名字 + 所属集合。
 *
 * 🔴 但**状态字段必须留着**（status / tags / starred）：它们正是「批量操作」要参考的东西 ——
 * 没有它们，模型拿到的是一张 id 列表，仍然不知道哪些还没读、哪些打了标、哪些星标过，
 * 只能再来一次完整 list（那 compact 就白省了）。这三个都是短值，73 篇合计几 KB。
 * 路径与可读性才是不该进 compact 的部分，它们贵且批量操作不需要。
 */
export function compactPaper(entry, collectionPaths = new Map()) {
  const item = entry.item ?? {}
  const collections = collectionPaths.get(entry.documentId) ?? []
  return definedFields({
    paper: textOf(entry.pdfName) || textOf(entry.documentId),
    documentId: textOf(entry.documentId),
    status: textOf(item.status) || undefined,
    tags: Array.isArray(item.tags) && item.tags.length > 0 ? item.tags.map(String) : undefined,
    starred: item.starred === true ? true : undefined,
    collections: collections.length > 0 ? collections : undefined,
  })
}

/** documentId → 它所在的集合全路径列表。集合是树，模型看全路径才认得出「综述 / Transformer」。 */
export function collectionPathsOf(library) {
  const model = createLibraryModel()
  const paths = new Map()
  for (const row of model.collectionsOf(library)) {
    const full = model.path(library, row.id)
    for (const documentId of row.documentIds ?? []) {
      const list = paths.get(documentId) ?? []
      list.push(full)
      paths.set(documentId, list)
    }
  }
  return paths
}

/**
 * 筛选 + 分页。纯函数。
 *
 * query 只做子串匹配（篇名/标题/作者/年份/路径/标签），**不是**界面的条件搜索 DSL：
 * 模型说得出「按标题找」，却说不清 12 个字段的操作符表；把那条 DSL 搬进 schema 只会增加选错的机会。
 */
export function selectPapers(items, { query = '', status = '', tag = '', collectionId = '', starred = false, trashed = false, includeTrashed = false, library = {} } = {}) {
  const model = createLibraryModel()
  const needle = lower(query)
  const canonicalNeedle = needle.normalize('NFC')
  const members = collectionId === '' ? null : new Set(model.memberIds(library, collectionId, true))
  return items.filter(entry => {
    const item = entry.item ?? {}
    if (!includeTrashed && (item.trashed === true) !== trashed) return false
    if (status !== '' && item.status !== status) return false
    if (tag !== '' && !(item.tags ?? []).some(value => lower(value) === lower(tag))) return false
    if (starred && item.starred !== true) return false
    if (members !== null && !members.has(entry.documentId)) return false
    if (needle === '') return true
    const haystack = [entry.pdfName, entry.title, entry.year, entry.pdfPath, entry.markdownPath, ...(entry.authors ?? []), ...(item.tags ?? [])]
    return haystack.some(value => {
      const text = lower(value)
      return text.includes(needle) || text.normalize('NFC').includes(canonicalNeedle)
    })
  })
}

export function clampLimit(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_LIMIT
  return Math.min(Math.max(Math.floor(value), 1), MAX_LIMIT)
}

export function clampOffset(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

/** 在集合树里按「名字」或「父 / 子 全路径」找到那个集合。 */
export function findCollection(library, reference) {
  const model = createLibraryModel()
  const wanted = textOf(reference).trim()
  if (wanted === '') return undefined
  const rows = model.collectionsOf(library)
  const exact = rows.filter(row => model.path(library, row.id) === wanted)
  if (exact.length === 1) return exact[0]
  const names = rows.filter(row => row.name === wanted)
  return names.length === 1 ? names[0] : undefined
}

export function createLibraryTool(deps = {}) {
  const model = createLibraryModel()

  async function view(sessionId, list, args) {
    if (!list && typeof deps.viewFor === 'function') return deps.viewFor(args)
    if (list && typeof deps.list === 'function') return deps.list({ sessionId, ...list })
    if (typeof deps.view !== 'function') throw new Error('文献库服务不可用')
    return await deps.view({ sessionId })
  }

  /** 把模型给的引用折成文档 id；把「找不到 / 重名」原样变成可执行的提示。 */
  function resolveIds(reference, items) {
    const references = (Array.isArray(reference) ? reference : [reference]).filter(value => typeof value === 'string' && value.trim() !== '')
    const ids = []
    const failures = []
    // 🔴 不在这里手拼字段：与 Paper_read / Paper_annotate 共用 identityRecordOf，
    // 否则「按文件夹名找不到」会在补了一处之后继续留在另一处（实测发生过）。
    const records = items.map(identityRecordOf).filter(record => record !== null)
    for (const value of references) {
      const hit = identifyDocument(records, value)
      if (hit.document !== undefined) ids.push(hit.document.id)
      else failures.push(hit.error)
    }
    return { ids: [...new Set(ids)], failures }
  }

  const fail = (action, notice) => definedFields({ ok: false, action, notice })

  /**
   * 宿主没给回执时的一句话。
   *
   * 集合与标签那几个动作的「做了什么」只有工具侧知道（trashItems、合并了几篇），
   * 所以这里按动作补，而不是一律「…完成。」—— 那句话对「删集合并移入回收站」等于没说。
   */
  function fallbackNotice(action, { ids, papers, result, keepInSource = false }) {
    const succeeded = Array.isArray(result.succeeded) ? result.succeeded.length : 0
    if (action === 'collection-remove') {
      return succeeded > 0
        ? '集合已删除，' + succeeded + ' 篇论文移入了回收站。'
        : '已删集合（论文本体未动）。'
    }
    if (action === 'collection-merge') {
      const merged = Number(result.merged)
      return '已合并集合' + (Number.isFinite(merged) ? '：目标集合新增 ' + merged + ' 篇，来源集合已删除。' : '。')
    }
    if (action === 'collection-move-items') {
      // keepInSource 是这次调用的参数，只有工具侧知道；宿主回的篇数不带这层语义。
      return (keepInSource ? '已加入目标集合（保留在来源集合）：' : '已整体移到目标集合（从来源移除）：')
        + (succeeded || ids.length) + ' 篇。'
    }
    return ids.length > 0
      ? ACTION_VERB[action] + '：' + (papers?.length ?? 0) + ' 篇。'
      : (ACTION_VERB[action] ?? ACTION_TEXT[action]) + '完成。'
  }

  /**
   * 「没有可用源目录」的筛选：未绑定（记录里没有 sourceDir），或绑过的目录已经不在磁盘上。
   *
   * 只在开了这个过滤时逐条问磁盘 —— 它的用处是找漏，不是日常视图。
   * 宿主没给 dirExists 时（单测）只按「有没有 sourceDir」判，不假装知道磁盘。
   */
  async function missingSourceDirs(rows) {
    const kept = []
    for (const entry of rows) {
      const dir = textOf(entry.sourceDir).trim()
      if (dir === '') { kept.push(entry); continue }
      if (typeof deps.dirExists !== 'function') continue
      if (!(await deps.dirExists(dir))) kept.push(entry)
    }
    return kept
  }

  return toolContract({
    name: 'Paper_library',
    description: [
      '文献库的读取与管理：按关键词/状态/标签/集合/星标找论文，改条目属性、集合、名字与回收站，',
      '导入/导出 BibTeX、RIS、CSL-JSON，安装和选择 CSL 期刊样式，生成引用与参考文献表；也可将论文推进当前会话上下文。',
      'paper / papers 都接受 64 位 id、PDF 文件名（可省 .pdf）、Markdown 路径或标题片段；重名时列候选而不是猜。',
      'sourceDir 是论文在用户工作区的位置。bind 按 PDF 内容哈希「磁盘 → 库」，' +
        'rebind / unbind 按指认「库 → 磁盘」—— PDF 换过版本、哈希对不上时用后者，不必删掉重入。',
      '只能移入回收站与还原，永久删除不在模型权限内。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...ACTIONS],
          description: ACTIONS.map(name => name + '（' + ACTION_TEXT[name] + '）').join('；'),
        },
        paper: { type: 'string', description: '单篇：id、PDF 文件名、Markdown 路径或标题片段。' },
        papers: { type: 'array', items: { type: 'string' }, description: '多篇：写法同 paper，一次批量处理。' },
        query: { type: 'string', description: 'list 的关键词：篇名/标题/作者/年份/路径/标签的子串。' },
        status: { type: 'string', enum: [...STATUSES], description: 'list 按阅读状态筛；status 动作则以它作为要设的值。' },
        tag: { type: 'string', description: 'list 按标签筛；tag / untag 动作则以它作为要加/删的标签。' },
        collection: { type: 'string', description: '集合名或「父 / 子」全路径。list 按集合筛；file / unfile / collection-* 指定目标集合。' },
        parent: { type: 'string', description: 'collection-add / collection-move 的父集合名；省略表示放到顶层。' },
        name: { type: 'string', description: 'rename 的新名字（不含 .pdf）；collection-add / collection-rename 的集合名。' },
        starred: { type: 'boolean', description: 'list 只看星标；star 动作里表示设为星标（默认 true）。' },
        pinned: { type: 'boolean', description: 'pin / group-pin 是否置顶（默认 true）。' },
        hidden: { type: 'boolean', description: 'group-hide 是否隐藏（默认 true）。' },
        mode: { type: 'string', enum: [...SORT_MODES], description: 'sort 的排序方式（改全局偏好）。list 想临时换排序用 order，不动全局设置。' },
        order: { type: 'string', enum: [...SORT_MODES], description: 'list 的排序方式，只影响这一次：added 按加入时间（新在前）、title 按篇名、opened 按最后打开时间、year-desc 按出版年份新→旧、year-asc 旧→新（没年份的恒排最后）。省略则用全局设置。' },
        format: { type: 'string', enum: [...CITATION_FORMATS], description: 'import 的来源格式或 citation/export 的输出格式；csl 使用所选样式，citation 默认 bibtex。' },
        data: { type: 'string', description: 'import 的完整书目文本，或 style-install 的完整 CSL XML；不读取其中的附件路径、不自动下载 PDF。' },
        style: { type: 'string', description: 'CSL 样式键，先用 styles 获取；省略使用默认样式。style-select 必填。' },
        locale: { type: 'string', description: 'CSL 语言，取 styles 的 locales。' },
        citationMode: { type: 'string', enum: ['bibliography', 'citation'], description: 'CSL 输出参考文献表（默认）或文内引用。' },
        fields: { type: 'object', additionalProperties: false, properties: Object.fromEntries(METADATA_FIELDS.map(key => [key,
          key === 'authors' ? { type: 'array', items: { type: 'string' } } : { type: 'string' },
        ])), description: 'metadata：只填写要修改的事实；空字符串清空字段，authors=[] 清空作者。未知信息留空，不推测。' },
        enrich: { type: 'boolean', description: 'metadata：true 按 DOI/arXiv/出版方补全空缺书目；默认预览，dryRun=false 才保存。不可与 fields 同用。' },
        keep: { type: 'array', items: { type: 'string' }, description: 'metadata：这些字段判定为「保持原样」—— 记下来源值，来源记录不变时下次补全不再报冲突（不是永久忽略：来源值变了会重新报）。与 fields / enrich 互斥。' },
        identifier: { type: 'string', description: 'metadata enrich：可指定核对过的 DOI、arXiv 编号或官方页面；省略使用已有标识，无标识时仅列题名检索候选。' },
        injected: { type: 'boolean', description: 'list：只看当前会话选中注入的论文，支持 offset / limit 查询完整清单。' },
        target: { type: 'string', enum: ['outline', 'index'], description: 'rebuild：重建 outline 或 index；index 始终覆盖整个库。' },
        group: { type: 'string', description: 'group-hide / group-pin 的分组键：视图名（all/reading/unread/read/starred/unfiled）或 c:<集合名>。' },
        trashed: { type: 'boolean', description: 'list 时 true 表示列回收站里的论文。' },
        dir: { type: 'string', description: 'bind 的目标：论文所在文件夹的绝对路径，一行一个（可以是分类根目录，会往下扫）。rebind 则是要指过去的那一个文件夹。' },
        from: { type: 'string', description: 'tag-rename 的旧标签；collection-merge / collection-move-items 的来源集合（短名或「父 / 子」全路径）。' },
        to: { type: 'string', description: 'tag-rename 的新标签。' },
        sourceCollection: { type: 'string', description: 'collection-merge / collection-move-items 的来源集合；与 from 二选一。' },
        keepInSource: { type: 'boolean', description: 'collection-move-items：true = 只加入目标集合、不从来源移除（默认 false = 搬走）。' },
        unfiled: { type: 'boolean', description: 'list 筛选：只看不属于任何集合的论文。' },
        compact: { type: 'boolean', description: 'list 时只回 documentId / paper / status / tags / starred / collections（拿全库 id 去批量操作时用）。' },
        trashItems: { type: 'boolean', description: 'collection-remove 时把集合里的论文一并移入回收站（默认 false = 只删集合，论文留着）。' },
        dryRun: { type: 'boolean', description: 'bind：true 只预览；import、rebuild 与 metadata enrich：默认 true 只预览，false 执行。' },
        unbound: { type: 'boolean', description: 'list 筛选：只看「没有可用源目录」的记录（未绑定，或绑过的目录已经不在磁盘上）。' },
        limit: { type: 'number', description: 'list 每页篇数，默认 ' + DEFAULT_LIMIT + '，上限 ' + MAX_LIMIT + '。' },
        offset: { type: 'number', description: 'list 的翻页偏移。' },
      },
      required: ['action'],
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.notice }],
    },

    async execute(args, exec) {
      const action = textOf(args?.action).trim()
      if (!ACTIONS.includes(action)) {
        return fail(action, '不认识的 action。可用的是：' + ACTIONS.join('、') + '。')
      }
      if (action !== 'metadata' && (args?.enrich !== undefined || args?.identifier !== undefined)) return fail(action, 'enrich / identifier 只用于 metadata。')

      let data
      try {
        data = await view(exec?.agent?.session?.id, action === 'list' ? {
          query: args?.query, status: args?.status, tag: args?.tag,
          collection: args?.collection,
          collectionId: args?.collection,
          starred: args?.starred === true,
          trashed: args?.trashed === true, injected: args?.injected === true,
          includeTrashed: args?.injected === true && args?.trashed === undefined,
          unbound: args?.unbound === true, unfiled: args?.unfiled === true,
          limit: clampLimit(args?.limit), offset: clampOffset(args?.offset), order: textOf(args?.order),
        } : undefined, args)
      } catch (error) {
        return fail(action, '读不到文献库：' + messageOf(error))
      }
      const items = Array.isArray(data?.items) ? data.items : []

      const library = data?.library ?? {}

      if (['import', 'styles', 'style-install', 'style-select'].includes(action)) {
        if (typeof deps.run !== 'function') return fail(action, '这个宿主没有提供书目管理能力。')
        const collection = args?.collection ? findCollection(library, args.collection) : undefined
        if (args?.collection && !collection) return fail(action, '目标集合不存在或名称不唯一。')
        try {
          const result = await deps.run({ action, data: args?.data, format: args?.format, dryRun: args?.dryRun !== false,
            style: args?.style, locale: args?.locale, collectionId: collection?.id })
          const report = result.importReport
          const catalog = result.styleCatalog ? { ...result.styleCatalog } : undefined
          if (catalog) delete catalog.installed
          return definedFields({ ok: result.ok !== false, action, notice: result.notice,
            styleCatalog: catalog,
            importReport: report ? { dryRun: report.dryRun, total: report.total, imported: report.imported, updated: report.updated, unchanged: report.unchanged } : undefined,
            papers: report?.rows.slice(0, MAX_LIMIT).map(row => ({ paper: row.title || row.documentId, documentId: row.documentId, title: row.title })),
            total: report?.total, failures: report?.failures.length ? report.failures.map(row => '第 ' + row.index + ' 条：' + row.error) : undefined })
        } catch (error) { return fail(action, '书目操作失败：' + messageOf(error)) }
      }

      /**
       * 回执里的「这次筛了什么」。**两条 list 分支共用同一份**：
       * 分页改造后 list 走的是服务端那次（`data.paged === true`），它一度自己拼了句
       * 「共 N 篇，本页 M 篇」而不带筛选条件 —— 筛对了、篇数对了，却把「为什么是这些」丢了。
       * 文案只有一份，才不会因为走了哪条路径而说不同的话。
       */
      const scopeTextOf = ({ unbound = false, unfiled = false } = {}) => {
        const filters = [
          textOf(args?.query) === '' ? '' : '关键词「' + textOf(args?.query) + '」',
          textOf(args?.tag) === '' ? '' : '标签「' + textOf(args?.tag) + '」',
          textOf(args?.status) === '' ? '' : '状态 ' + textOf(args?.status),
          textOf(args?.collection) === '' ? '' : '集合「' + textOf(args?.collection) + '」',
          args?.starred === true ? '只看星标' : '',
          args?.trashed === true ? '回收站' : '',
          unbound ? '只看没有可用源目录的' : '',
          unfiled ? '只看不属于任何集合的' : '',
          // 只有显式给了 order 才提排序：默认排序是全局设置，每次回执都念一遍是噪声。
          textOf(args?.order) === '' ? '' : '按 ' + textOf(args?.order) + ' 排',
        ].filter(Boolean).join('、')
        return filters === '' ? '' : '（' + filters + '）'
      }

      // ---- 读：不经过写路径 ----
      if (action === 'list' && data.paged === true) {
        const listed = data
        const limit = clampLimit(args?.limit), offset = clampOffset(args?.offset)
        const order = SORT_MODES.includes(listed.order) ? listed.order : SORT_MODES[0]
        const paths = collectionPathsOf(library)
        const rows = listed.items.map(entry => args?.compact === true ? compactPaper(entry, paths) : summarizePaper(entry, paths))
        const total = Number(listed.total) || 0
        const page = rows
        const scope = scopeTextOf({ unbound: args?.unbound === true, unfiled: args?.unfiled === true })
        return definedFields({ ok: true, action,
          notice: total === 0 ? '没有符合条件的论文' + scope + '。' : `共 ${total} 篇` + scope + `，本页 ${page.length} 篇`
            + (offset + page.length < total ? '，还有更多（用 offset 翻页）。' : '。'),
          papers: page, total, offset, limit, order })
      }
      if (action === 'list') {
        if (args?.injected === true && !exec?.agent?.session?.id) return fail(action, '查询注入清单需要当前会话。')
        const query = textOf(args?.query)
        const status = textOf(args?.status)
        if (status !== '' && !STATUSES.includes(status)) return fail(action, 'status 只能是 ' + STATUSES.join(' / ') + '。')
        const collectionText = textOf(args?.collection)
        const collection = collectionText === '' ? undefined : findCollection(library, collectionText)
        if (collectionText !== '' && collection === undefined) {
          return fail(action, '没有叫「' + collectionText + '」的集合。用 collections 动作看现有集合。')
        }
        const rows = selectPapers(items, {
          query,
          status,
          tag: textOf(args?.tag),
          collectionId: collection?.id ?? '',
          starred: args?.starred === true,
          trashed: args?.trashed === true,
          includeTrashed: args?.injected === true && args?.trashed === undefined,
          library,
        })
        // 反方向找漏：库里有、磁盘上没有。bind 从磁盘出发，看不见这一半。
        const unbound = args?.unbound === true
        const unfiled = args?.unfiled === true
        // 未归档 = 不属于任何集合（与面板 unfiled 视图同一条判据：collectionsOf 的并集里没有它）。
        const filed = unfiled ? new Set(model.collectionsOf(library).flatMap(row => row.documentIds ?? [])) : null
        let shown = filed === null ? rows : rows.filter(entry => !filed.has(entry.documentId))
        if (args?.injected === true) {
          const selected = new Set(data?.injectedIds ?? [])
          shown = shown.filter(entry => selected.has(entry.documentId))
        }
        if (unbound) shown = await missingSourceDirs(shown)
        // 排序：默认用全局设置（面板上那个下拉），order 只在这一次调用里覆盖它。
        // 置顶恒定在最前，与排序方式无关 —— 与面板的 librarySort 同一条规则。
        const orderText = textOf(args?.order)
        if (orderText !== '' && !SORT_MODES.includes(orderText)) {
          return fail(action, 'order 只能是 ' + SORT_MODES.join(' / ') + '。')
        }
        const order = orderText !== '' ? orderText : (SORT_MODES.includes(library.sort) ? library.sort : SORT_MODES[0])
        const ordered = sortEntries(shown, order)
        const limit = clampLimit(args?.limit)
        const offset = clampOffset(args?.offset)
        const paths = collectionPathsOf(library)
        const compact = args?.compact === true
        const page = ordered.slice(offset, offset + limit).map(entry => compact
          ? compactPaper(entry, paths)
          : summarizePaper(entry, paths))
        // 与 paged 那条分支共用同一份文案（见 scopeTextOf）：两条路径说不同的话是这次改造
        // 最容易留下的坑。
        const scope = scopeTextOf({ unbound, unfiled })
        // 缺源目录分两种：从没绑过（不知道在哪）与绑过的目录已经不在磁盘上（可能被删/改名）。
        // 归在一起看待时处置不同，所以两个数都要报。
        const noDir = unbound ? shown.filter(entry => textOf(entry.sourceDir).trim() === '').length : 0
        const staleDir = unbound ? shown.length - noDir : 0
        return definedFields({
          ok: true,
          action,
          notice: shown.length === 0
            ? (unbound ? '每一条记录都有可用的源目录' + scope + '。'
              : unfiled ? '每一条记录都归了集合' + scope + '。'
                : '没有符合条件的论文' + scope + '。')
            : '共 ' + shown.length + ' 篇' + scope
              + (unbound ? '（未绑定 ' + noDir + ' 篇，目录已不存在 ' + staleDir + ' 篇）' : '')
              + '，本页 ' + page.length + ' 篇' + (offset + page.length < shown.length ? '，还有更多（用 offset 翻页）。' : '。'),
          papers: page,
          total: shown.length,
          offset,
          limit,
          order,
        })
      }

      // ---- 全局标签视图：全库所有标签 + 每个标签多少篇 ----
      // 纯读，不经过写路径。标签分叉（事实 / Fact / 事实类）只有这里能看见。
      if (action === 'tags') {
        const counts = new Map()
        for (const entry of items) {
          if ((entry.item ?? {}).trashed === true) continue
          for (const tag of Array.isArray(entry.item?.tags) ? entry.item.tags : []) {
            const name = textOf(tag).trim()
            if (name === '') continue
            // 大小写不敏感地合并计数（与 tag 的去重口径一致），但显示保留首次写法。
            const key = name.toLowerCase()
            const row = counts.get(key)
            if (row === undefined) counts.set(key, { tag: name, count: 1 })
            else row.count += 1
          }
        }
        const rows = [...counts.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
        return definedFields({
          ok: true,
          action,
          notice: rows.length === 0
            ? '全库还没有任何标签。'
            : '共 ' + rows.length + ' 个标签，覆盖 ' + rows.reduce((sum, row) => sum + row.count, 0) + ' 次标注。'
              + (rows.some(row => row.count === 1) ? ' 只出现一次的标签最容易分叉，改名/合并前先看一眼。' : ''),
          tags: rows.length > 0 ? rows : undefined,
        })
      }

      // ---- 全库改名 / 合并标签：宿主侧走 libraryService 的 tags-rename（与面板同一个实现）----
      if (action === 'tag-rename') {
        const from = textOf(args?.from).trim() || textOf(args?.tag).trim()
        const to = textOf(args?.to).trim() || textOf(args?.name).trim()
        if (from === '') return fail(action, 'tag-rename 需要 from：要改掉的旧标签。')
        if (to === '') return fail(action, 'tag-rename 需要 to：改成什么。')
        if (typeof deps.run !== 'function') return fail(action, '这个宿主没有提供文献库写入能力。')
        let outcome
        try {
          outcome = await deps.run({ action, sessionId: exec?.agent?.session?.id, tag: from, next: to })
        } catch (error) {
          return fail(action, '改名失败：' + messageOf(error))
        }
        const result = outcome ?? {}
        const changed = Array.isArray(result.succeeded) ? result.succeeded.length : 0
        const bad = Array.isArray(result.failures) ? result.failures.map(row => (typeof row === 'string' ? row : textOf(row?.documentId) + '：' + textOf(row?.error))) : []
        // 宿主已经把「已把 X 改成 Y：N 篇」写好了；工具侧不重拼一遍，免得两处口径分叉。
        return definedFields({
          ok: result.ok !== false && bad.length === 0,
          action,
          notice: '把「' + from + '」改成「' + to + '」：' + changed + ' 篇'
            + (bad.length > 0 ? '，' + bad.length + ' 篇失败' : '') + '。',
          failures: bad.length > 0 ? bad : undefined,
        })
      }

      if (action === 'collections') {
        const rows = model.tree(library).map(row => definedFields({
          name: row.name,
          path: model.path(library, row.id),
          parent: row.parentId === null || row.parentId === undefined
            ? undefined
            : (model.collectionsOf(library).find(parent => parent.id === row.parentId)?.name ?? ''),
          count: (row.documentIds ?? []).length,
        }))
        const total = model.collectionsOf(library).length
        return definedFields({
          ok: true,
          action,
          notice: total === 0 ? '还没有任何集合。' : '共 ' + total + ' 个集合。',
          collections: rows,
        })
      }

      // ---- 目录 → 记录：把工作区里的论文文件夹绑回库记录 ----
      // 反方向（记录 → 目录）由 summarizePaper 的 sourceDir 承担。这个动作只读用户目录、
      // 只写库记录：不解析、不旁挂、不改用户文件里的任何一个字节。
      if (action === 'bind') {
        const dir = textOf(args?.dir).trim()
        if (dir === '') return fail(action, 'bind 需要 dir：要绑定的绝对文件夹路径，一行一个。')
        if (typeof deps.run !== 'function') return fail(action, '这个宿主没有提供文献库写入能力。')
        const dryRun = args?.dryRun === true
        let outcome
        try {
          outcome = await deps.run({ action: 'bind', sessionId: exec?.agent?.session?.id, dir, dryRun })
        } catch (error) {
          return fail(action, '绑定失败：' + messageOf(error))
        }
        const result = outcome ?? {}
        const bound = (Array.isArray(result.bound) ? result.bound : []).map(row => definedFields({
          paper: textOf(row?.pdfName) || textOf(row?.documentId),
          documentId: textOf(row?.documentId),
          sourceDir: textOf(row?.sourceDir) || undefined,
        })).filter(row => row.documentId !== '')
        const unknown = (Array.isArray(result.unknown) ? result.unknown : []).map(String)
        const extra = (Array.isArray(result.failures) ? result.failures : []).map(String)
        const already = Number(result.already) || 0
        const scanned = Number(result.scanned) || 0
        const unboundCount = Number(result.unboundCount)
        // 绑完再报一次「还剩多少条没有源目录」：这一句是 bind 唯一能看见反方向的地方。
        const unboundNote = !dryRun && Number.isFinite(unboundCount) && unboundCount > 0
          ? '另有 ' + unboundCount + ' 条记录没有源目录（list 加 unbound: true 看是哪几条）。'
          : ''
        return definedFields({
          ok: result.ok !== false,
          action,
          notice: (dryRun ? '（预演，未写记录）' : '')
            + '扫描 ' + scanned + ' 个 PDF：' + (dryRun ? '会绑定 ' : '新绑定 ') + bound.length + ' 篇'
            + (already > 0 ? '，已是最新 ' + already + ' 篇' : '')
            + (unknown.length > 0 ? '，库里没有 ' + unknown.length + ' 个（先入库再绑）' : '')
            + '。' + unboundNote,
          papers: bound.length > 0 ? bound : undefined,
          failures: [...unknown, ...extra].length > 0 ? [...unknown, ...extra] : undefined,
        })
      }

      // ---- 以下动作要先定位到论文 ----
      const single = textOf(args?.paper)
      const multiple = Array.isArray(args?.papers) ? args.papers : []
      const wantsPapers = single !== '' || multiple.length > 0
      const NEEDS_PAPERS = new Set(['get', 'metadata', 'file', 'unfile', 'star', 'pin', 'status', 'tag', 'untag',
        'trash', 'restore', 'inject', 'uninject', 'citation', 'notes', 'html', 'rename',
        'rebind', 'unbind', 'export'])
      if (NEEDS_PAPERS.has(action) && !wantsPapers) {
        return fail(action, action + ' 需要 paper 或 papers：写 64 位 id、PDF 文件名、Markdown 路径或标题片段都行。')
      }
      if (NEEDS_COLLECTION.has(action) && textOf(args?.collection) === '') {
        return fail(action, action + ' 需要 collection（集合名或「父 / 子」全路径）。')
      }
      if (NEEDS_NAME.has(action) && textOf(args?.name) === '') {
        return fail(action, '需要 name。')
      }
      if (NEEDS_TAG.has(action) && textOf(args?.tag) === '') {
        return fail(action, action + ' 需要 tag：要加/删的那个标签名。')
      }

      let ids = []
      const failures = []
      if (wantsPapers) {
        const resolved = resolveIds([...multiple, single], items)
        ids = resolved.ids
        failures.push(...resolved.failures)
        if (ids.length === 0) {
          return definedFields({ ok: false, action, notice: failures[0] ?? '没有找到要操作的论文。', failures })
        }
        if (['get', 'metadata', 'rename', 'rebind', 'unbind', 'citation', 'html', 'notes'].includes(action)
          && (ids.length !== 1 || failures.length > 0)) return fail(action, '这个动作一次处理一篇论文，所有引用都必须成功指向同一篇。请唯一指定 paper。' + (failures[0] ?? ''))
      }

      // `get` 是纯读：直接回摘要，不经过宿主写路径（也就不需要 `run`）。
      if (action === 'rebuild' && !['outline', 'index'].includes(args?.target)) return fail(action, 'rebuild 需要 target=outline / index。')
      if (action === 'metadata') {
        if (ids.length !== 1 || failures.length > 0) return fail(action, 'metadata 必须唯一指定一篇论文。')
        if (args?.enrich === true) {
          if (args.fields !== undefined) return fail(action, 'enrich 与 fields 不可同时使用。')
          if (args?.keep !== undefined) return fail(action, 'enrich 与 keep 不可同时使用。')
        } else if (args?.keep !== undefined) {
          if (args.fields !== undefined) return fail(action, 'keep 与 fields 不可同时使用。')
          if (!Array.isArray(args.keep) || args.keep.length === 0 || args.keep.some(key => typeof key !== 'string' || key === '')) {
            return fail(action, 'keep 必须是非空的书目字段名数组。')
          }
          if (args.keep.some(key => !METADATA_FIELDS.includes(key))) return fail(action, 'keep 里有不支持的书目字段名。')
        } else {
          if (args?.identifier !== undefined) return fail(action, 'identifier 需要 enrich=true。')
          try { validateMetadata(args?.fields) } catch (error) { return fail(action, messageOf(error)) }
        }
      }
      if (action === 'get') {
        const entry = items.find(row => row.documentId === ids[0])
        if (entry === undefined) return fail(action, '这篇论文已经不在文献库里了。')
        const paper = summarizePaper(entry, collectionPathsOf(library))
        // 🔴 get 与 citation 必须是**同一套**值。citation 会从文件名 / 正文 / 磁盘上的规范名
        // 补齐作者与年份，而 get 只回 state.json 里存的那两个键 —— 于是同一篇论文，
        // 审计看到「无作者」，导出却写着作者。差的不是数据，是两条读取路径各算了一遍。
        // 宿主给了 metadataOf 就用它 —— 那与 citation 是**同一个函数**，两边不可能再漂。
        // 没给（单测直接构造工具）时退回「记录 + 文件名」的较弱降级。
        const derived = typeof deps.metadataOf === 'function'
          ? await deps.metadataOf(entry.documentId)
          : await citationMetadataWithDisk(entry)
        if (derived !== undefined && derived !== null) {
          if (typeof derived.title === 'string') paper.title = derived.title
          if (Array.isArray(derived.authors) && derived.authors.length > 0) paper.authors = derived.authors.map(String)
          if (derived.year !== '') paper.year = derived.year
          // 名单不完整时必须说清：只报首位而不写「等」，等于断言这是单作者论文（比没有更糟）。
          if (derived.etal === true) paper.authorsEtal = true
          if (derived.bibliography) paper.bibliography = derived.bibliography
          if (Object.keys(derived.metadataSources ?? {}).length) paper.metadataSources = metadataSourceRows(derived.metadataSources)
          for (const field of derived.clearedMetadata ?? []) delete paper[field]
        }
        // 回收站里的记录也查得到（它是用户数据，不该藏起来），但要说清自己在看什么 ——
        // 否则「list 里没有、get 里有」看起来像两处不一致。
        const trashed = (entry.item ?? {}).trashed === true
        const filled = []
        if (derived?.filledAuthors) filled.push('作者')
        if (derived?.filledYear) filled.push('年份')
        const base = trashed ? '论文信息如下。这篇在回收站里（可还原）。' : '论文信息如下。'
        const suffix = filled.length === 0 ? '' : `（${filled.join('、')}是按文件名或正文补出来的，与 citation 一致。）`
        return definedFields({
          ok: true,
          action,
          notice: base + suffix,
          papers: [paper],
          failures: failures.length > 0 ? failures : undefined,
        })
      }

      // 源目录的显式改写：只动记录上的一个字段。回执必须按**这次的结果**给 sourceDir ——
      // items 是这次调用开始时的快照，改写之后它还带着旧值。
      if (action === 'rebind' || action === 'unbind') {
        const dir = textOf(args?.dir).trim()
        if (action === 'rebind' && dir === '') return fail(action, 'rebind 需要 dir：这篇论文所在文件夹的绝对路径。')
        if (typeof deps.run !== 'function') return fail(action, '这个宿主没有提供文献库写入能力。')
        let outcome
        try {
          outcome = await deps.run({ action, sessionId: exec?.agent?.session?.id, documentIds: ids, documentId: ids[0], dir, dryRun: args?.dryRun === true })
        } catch (error) {
          return fail(action, (action === 'rebind' ? '改指向失败：' : '解绑失败：') + messageOf(error))
        }
        const result = outcome ?? {}
        const entry = items.find(row => row.documentId === ids[0]) ?? { documentId: ids[0] }
        // 解绑就是清空；rebind 失败时保留原值（宿主没回 sourceDir 不代表它被清掉了）。
        const nextDir = action === 'unbind' ? '' : (textOf(result.sourceDir) || textOf(entry.sourceDir))
        const paper = summarizePaper({ ...entry, sourceDir: nextDir, sourcePdfPath: textOf(result.sourcePdfPath) }, collectionPathsOf(library))
        const all = [...failures, ...(Array.isArray(result.failures) ? result.failures.map(String) : [])]
        return definedFields({
          ok: result.ok !== false,
          action,
          notice: textOf(result.notice) || (action === 'rebind' ? '已改指向。' : '已解绑。'),
          papers: [paper],
          failures: all.length > 0 ? all : undefined,
        })
      }

      if (GROUP_ACTIONS.has(action) && textOf(args?.group) === '') {
        return fail(action, '需要 group：视图名（all/reading/unread/read/starred/unfiled）或 c:<集合名>。')
      }
      if (action === 'sort' && !SORT_MODES.includes(textOf(args?.mode))) {
        return fail(action, 'mode 只能是 ' + SORT_MODES.join(' / ') + '。')
      }
      if (action === 'status' && !STATUSES.includes(textOf(args?.status))) {
        return fail(action, 'status 只能是 ' + STATUSES.join(' / ') + '。')
      }
      if (action === 'citation' && !CITATION_FORMATS.includes(textOf(args?.format) || 'bibtex')) {
        return fail(action, 'format 只能是 bibtex / apa / gb-t-7714 / ris / csl-json / csl。')
      }

      // 集合相关的动作在这里就把名字折成 id：宿主侧只认 id，不必再解析一遍名字。
      let collectionId
      let parentId
      let sourceCollectionId
      /** 来源集合的**名字**（不是 id）：宿主侧回执要原样印出来，见下面 request.from。 */
      let sourceCollectionName = ''
      if (action === 'collection-merge' || action === 'collection-move-items') {
        const from = textOf(args?.from) !== '' ? textOf(args?.from) : textOf(args?.sourceCollection)
        if (from.trim() === '') return fail(action, action + ' 需要 from（或 sourceCollection）：来源集合名。')
        sourceCollectionName = from.trim()
        const row = findCollection(library, from)
        if (row === undefined) return fail(action, '没有叫「' + from + '」的集合。用 collections 动作看现有集合。')
        sourceCollectionId = row.id
      }
      if (NEEDS_COLLECTION.has(action) || action === 'collection-add') {
        if (textOf(args?.collection) !== '') {
          const row = findCollection(library, textOf(args?.collection))
          if (row === undefined) return fail(action, '没有叫「' + textOf(args?.collection) + '」的集合。用 collections 动作看现有集合。')
          collectionId = row.id
        }
        if (typeof args?.parent === 'string' && args.parent.trim() !== '') {
          const parent = findCollection(library, args.parent)
          if (parent === undefined) return fail(action, '没有叫「' + args.parent + '」的父集合。')
          parentId = parent.id
        }
      }

      const request = {
        action,
        ...(action === 'rename' && deps.viewFor ? { expectedVersion: items.find(row => row.documentId === ids[0])?.version } : {}),
        sessionId: exec?.agent?.session?.id,
        collectionId,
        parentId,
        sourceCollectionId: sourceCollectionId,
        // 来源集合的名字要一路带到宿主侧：collection-merge 的回执要印「已把「X」并入」，
        // 只传 id 的话那句话永远是空引号（宿主读 request.from，见 tool-host.js）。
        from: sourceCollectionName,
        keepInSource: args?.keepInSource === true,
        trashItems: args?.trashItems === true,
        documentIds: ids,
        documentId: ids[0],
        name: textOf(args?.name),
        collection: textOf(args?.collection),
        parent: typeof args?.parent === 'string' ? args.parent : undefined,
        status: textOf(args?.status),
        tag: textOf(args?.tag),
        starred: args?.starred !== false,
        pinned: args?.pinned !== false,
        hidden: args?.hidden !== false,
        mode: textOf(args?.mode),
        format: textOf(args?.format) || 'bibtex',
        style: args?.style,
        locale: args?.locale,
        citationMode: args?.citationMode,
        fields: args?.fields,
        enrich: args?.enrich === true,
        keep: args?.keep,
        identifier: args?.identifier,
        target: args?.target,
        dryRun: args?.dryRun !== false,
        group: textOf(args?.group),
        dir: textOf(args?.dir),
        trashed: args?.trashed === true,
      }

      if (typeof deps.run !== 'function') return fail(action, '这个宿主没有提供文献库写入能力。')
      let outcome
      try {
        outcome = await deps.run(request)
      } catch (error) {
        const code = action === 'metadata' && ['METADATA_TIMEOUT', 'METADATA_NETWORK', 'METADATA_TLS'].includes(error?.code) ? error.code : undefined
        return definedFields({ ok: false, action, code, notice: ACTION_TEXT[action] + '失败：' + messageOf(error), failures: failures.length > 0 ? failures : undefined })
      }

      const result = outcome ?? {}
      const extra = Array.isArray(result.failures) ? result.failures : []
      const all = [...failures, ...extra]
      // 宿主把「执行之后的那几条」直接带回来，就不再整库重读一遍
      // （过去每次写操作读两次全库：写前 view + 写后回读）。
      const updated = Array.isArray(result.items) ? result.items : []
      const finalLibrary = result.library !== null && typeof result.library === 'object' ? result.library : library
      let finalItems = items
      if (updated.length > 0) {
        const byId = new Map(items.map(entry => [entry.documentId, entry]))
        for (const row of updated) {
          const id = textOf(row?.documentId)
          if (id === '') continue
          byId.set(id, { ...(byId.get(id) ?? { documentId: id }), item: row.item, ...(row.pdfName ? { pdfName: row.pdfName } : {}) })
        }
        finalItems = [...byId.values()]
      }
      let papers
      if (ids.length > 0) {
        const byId = new Map(finalItems.map(entry => [entry.documentId, entry]))
        const paths = collectionPathsOf(finalLibrary)
        papers = ids.map(id => byId.get(id)).filter(Boolean).map(entry => summarizePaper(entry, paths))
      }
      if (action === 'metadata' && papers?.length === 1 && result.metadata) {
        const metadata = result.metadata
        for (const field of ['title', 'authors', 'year', 'bibliography']) if (metadata[field] !== undefined) papers[0][field] = metadata[field]
        if (metadata.etal) papers[0].authorsEtal = true
        else delete papers[0].authorsEtal
        for (const field of metadata.clearedMetadata ?? []) if (['title', 'authors', 'year'].includes(field)) delete papers[0][field]
        if (Object.keys(metadata.metadataSources ?? {}).length) papers[0].metadataSources = metadataSourceRows(metadata.metadataSources)
      }
      return definedFields({
        ok: result.ok !== false && all.length === 0,
        action,
        notice: textOf(result.notice) || fallbackNotice(action, { ids, papers, result, keepInSource: args?.keepInSource === true }),
        papers: papers !== undefined && papers.length > 0 ? papers : undefined,
        citation: textOf(result.citation) || undefined,
        path: textOf(result.path) || undefined,
        url: textOf(result.url) || undefined,
        bibliography: result.bibliography,
        enrichment: result.enrichment,
        maintenance: result.maintenance,
        code: result.code,
        failures: all.length > 0 ? all : undefined,
      })
    },
  })
}
