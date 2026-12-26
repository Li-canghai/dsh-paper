// lib/library.js —— 全局文献库的数据层：库级 `runtime/dsh-paper/library.json` 与
// 篇级 `<PDF 所在目录>/analysis/<主名>.item.json`。
//
// 🔴 两份都是**用户数据**，绝不进 `state.json`：那个文件会被 `compact()` 重写、把不活跃的
// 文档驱逐到 archive/（storage.js:372），星标/标签/回收站放进去等于让一次缓存清理吃掉用户的
// 东西（D37/D38）。
//
// 分工（D37）：
//   - 库级 `library.json`：分类定义 + 列表排序偏好 —— 换会话看到的是同一份库；
//   - 篇级 `item.json`  ：starred / pinned / status / tags / added / lastOpened / 回收站。
//
// 🔴 这里**刻意不存"全局索引"**（库里到底有哪几篇）：热记录在 `state.documents`、冷记录在
// `archive/`，再存第三份就是两个真相源 —— 不一致时没有谁是权威，也没有收敛路径（与 tasks.js
// 开头对"进度数字"的判据同源）。库列表由调用方把两边合起来，逐篇问 `itemPathOf` 现算。

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { assertReplaceableFile, isPlainObject } from './json-store.js'
import { documentPaths, hydrateDocument } from './portable.js'
import { storePathsOf } from './store-paths.js'
import { replaceStateFile } from './storage.js'

/** 库级文件的文件名（`<runtimeRoot>/library.json`）。 */
export const LIBRARY_FILE_NAME = 'library.json'

/**
 * 永久删除的记账文件（`<runtimeRoot>/trash-log.json`）。
 *
 * 🔴 **永久删除不可恢复**，所以每次真删都要留一条：删了哪篇、删了哪个目录、什么时候。
 * 它不是「回收站」，是**操作留痕** —— 用户事后问「我那篇什么时候没的」，这里答得出来。
 * 读不出来 / 写坏一律当空账本，**绝不让记账失败挡住删除本身**。
 */
export const TRASH_LOG_FILE_NAME = 'trash-log.json'

/** 账本最多留多少条（超出丢最旧的）。只用于留痕，不参与任何判定。 */
export const MAX_TRASH_LOG_ENTRIES = 500

/** 篇级文件后缀：与 portable.js 的 analysis/ 布局同目录、同主名。 */
export const ITEM_SUFFIX = '.item.json'

/** 两份文件的 schemaVersion（dsh-paper 自有的持久 JSON 都带，见 D39/D48）。 */
export const LIBRARY_SCHEMA_VERSION = 2
export const ITEM_SCHEMA_VERSION = 1

/**
 * 阅读状态。取值就是落盘的值；认不出的值一律读作 `'unread'`（见 {@link normalizeItem}）。
 * 刻意不做"读到不认识就报错"：状态是用户手边的东西，坏一个不该让整篇条目读不出来。
 */
export const READ_STATUSES = Object.freeze(['unread', 'reading', 'read'])

/** 一篇最多挂几个标签。超出的**整条丢弃**（见 {@link normalizeTags}），不截半条。 */
export const MAX_TAGS_PER_ITEM = 20

/** 单个标签的最大长度，按 `String.length`（UTF-16 码元）计。超长标签整条丢弃，不截断。 */
export const MAX_TAG_LENGTH = 32

/** 库里最多几个分类。 */
export const MAX_CATEGORIES = 50

/**
 * 内置视图桶的键。与 easyread 的 BUILTIN / AUTO 同名单（sidebar.js:134-136）。
 *
 * 🔴 桶**不落盘**：成员由条目字段现算（`status` / `starred` / `trashed`）。落盘的只有
 * `hidden` / `pinned` 里对这些键的引用 —— 所以这里是**键空间**的定义，不是数据。
 */
export const VIEW_KEYS = Object.freeze(['all', 'reading', 'unread', 'read', 'starred'])

/**
 * 分类项在 `hidden` / `pinned` 里的键前缀（与 easyread 同款）。
 *
 * 🔴 三种键的写法**不对称是刻意的**，照抄参考实现：隐藏视图桶写裸键（`reading`），
 * 置顶视图桶写 `v:reading`，分类两种都写 `c:<名>`。自造一套对称写法会让从 easyread
 * 迁过来的偏好对不上。
 */
export const CATEGORY_KEY_PREFIX = 'c:'
export const VIEW_PIN_PREFIX = 'v:'

/** `hidden` / `pinned` 各自的规模上限。 */
export const MAX_SIDEBAR_KEYS = 200

/** 侧栏键的最大长度。比分类名多两个字符，刚好容得下前缀。 */
export const MAX_SIDEBAR_KEY_LENGTH = MAX_TAG_LENGTH + 2

/** 一条阅读进度里 `block` 的最大长度。 */
export const MAX_PROGRESS_BLOCK_LENGTH = 64

/**
 * 库列表的排序偏好。取值就是落盘的值，认不出的落回 {@link DEFAULT_SORT}。
 *
 * 🔴 方向**并进模式名**（`year-desc` / `year-asc`），不是单独一个字段：排序键存在
 * `library.sort` 里（一次写入、处处读同一格），再加一个方向字段就等于把「一个新值 + 一条
 * 必须与它同时成立的不变量」拆到两处，任何一处单独被改都会留下「年份 + 升序」配着
 * 「added」这种自相矛盾的落盘值。界面上仍然只有**一项**「年份」，方向由重复点它切换
 * （见面板的排序下拉）。
 */
export const SORT_MODES = Object.freeze(['added', 'title', 'opened', 'year-desc', 'year-asc'])

/** 排序偏好的兜底值。 */
export const DEFAULT_SORT = 'added'

/**
 * 出版年份 → 排序用的整数；认不出返回 `null`（= 排最后，与「时间缺失排在最后」同口径）。
 *
 * 🔴 不能直接 `Number(year)` 也不该拿原文比较：库里存的是**书目字段原文**（`2017` / `2017-06` /
 * `2017年` 都见过），纯文本比较会把 `9` 排在 `10` 后面。取第一段四位数字，剩下的一律当「没有年份」。
 * 宿主三处（catalog 的写入与内存排序、模型侧 `list` 的排序）共用这一个解析，客户端那份排序
 * 规则是镜像（`librarySort`），由 `test/library-tool.test.js` 对齐两边的次序。
 */
export function yearOf(value) {
  const found = /(\d{4})/.exec(String(value ?? ''))
  return found === null ? null : Number(found[1])
}

/** 取字符串字段；非字符串（含 null / 数字 / undefined）一律按空串处理，不隐式转换。 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 时间戳收口：能解析成时间的字符串原样保留，其余一律空串。
 *
 * 不强制 ISO-8601 的毫秒精度 —— 这里要的是"能不能拿来排序"，不是格式洁癖；
 * 用户手改成 `2024-01-01` 也照样排得对。
 */
function isoOf(value) {
  return typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value)) ? value : ''
}

/** 主名规则与 portable.js 的 analysisPathsOf 逐字相同：剥掉 `.pdf`（大小写不敏感），空则 `'document'`。 */
function stemOf(name) {
  return name.replace(/\.pdf$/i, '') || 'document'
}

/**
 * 标签收口：逐条 trim、丢空、丢超长、大小写不敏感去重，最多留 {@link MAX_TAGS_PER_ITEM} 条。
 *
 * 🔴 超限一律**整条丢弃**，绝不截半条：
 * - 超长的标签不截断 —— 截出来的半截标签与用户写的那个不是同一个东西，去重也会跟着失准；
 * - 第 21 个标签直接不要 —— 先到先得，落盘顺序就是优先级。
 *
 * 去重保留**第一次出现**的写法（`'AI'` 与 `'ai'` 只留 `'AI'`），而不是折叠成小写：
 * 用户敲进去的大小写是他的选择，我们只负责别把同一件事记两遍。
 */
function normalizeTags(value) {
  const list = Array.isArray(value) ? value : []
  const tags = []
  const seen = new Set()
  for (const entry of list) {
    const tag = stringOf(entry).trim()
    if (tag === '' || tag.length > MAX_TAG_LENGTH) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
    if (tags.length >= MAX_TAGS_PER_ITEM) break
  }
  return tags
}

/**
 * 分类表收口。与 {@link normalizeTags} 同规则（去重大小写不敏感、超长丢、上限
 * {@link MAX_CATEGORIES}），只多一条：分类名与标签同名同规则 —— 一个长到任何条目都挂不上的
 * 分类名是死条目，留着只会让用户在列表里看见一个永远用不了的东西。
 */
function normalizeCategories(value) {
  const list = Array.isArray(value) ? value : []
  const categories = []
  const seen = new Set()
  for (const entry of list) {
    const name = stringOf(entry).trim()
    if (name === '' || name.length > MAX_TAG_LENGTH) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    categories.push(name)
    if (categories.length >= MAX_CATEGORIES) break
  }
  return categories
}

/**
 * 侧栏键列表收口（`hidden` / `pinned` 共用）。规则与 {@link normalizeTags} 同源：
 * trim、丢空、丢超长、大小写不敏感去重、先到先得。
 */
function normalizeKeys(value) {
  const list = Array.isArray(value) ? value : []
  const keys = []
  const seen = new Set()
  for (const entry of list) {
    const key = stringOf(entry).trim()
    if (key === '' || key.length > MAX_SIDEBAR_KEY_LENGTH) continue
    const lower = key.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    keys.push(key)
    if (keys.length >= MAX_SIDEBAR_KEYS) break
  }
  return keys
}

/**
 * 任意输入 → 合法库视图。纯函数、幂等、不看时钟。
 *
 * 分类表在这里同时承担"降级读"：手改坏的文件里混进非字符串、空串、超长名、重复名，逐条剔除
 * 而不是让整份库读不出来。
 */
export function normalizeLibrary(value) {
  const source = isPlainObject(value) ? value : {}
  for (const field of ['collections', 'savedSearches', 'tagColors']) {
    if (source[field] !== undefined && !Array.isArray(source[field])) throw new Error(`文献库 ${field} 损坏，已停止读写`)
  }
  const collections = source.collections ?? []
  const byId = new Map()
  for (const row of collections) {
    if (!isPlainObject(row) || typeof row.id !== 'string' || !row.id || typeof row.name !== 'string' || !row.name.trim()
      || (row.parentId !== null && typeof row.parentId !== 'string') || !Array.isArray(row.documentIds)
      || row.documentIds.some(id => typeof id !== 'string') || byId.has(row.id)) throw new Error('文献库集合结构损坏，已停止读写')
    byId.set(row.id, row)
  }
  for (const row of collections) {
    const seen = new Set([row.id])
    let parent = row.parentId
    while (parent !== null) {
      if (!byId.has(parent) || seen.has(parent)) throw new Error('文献库集合父级损坏，已停止读写')
      seen.add(parent)
      parent = byId.get(parent).parentId
    }
  }
  if ((source.savedSearches ?? []).some(row => !isPlainObject(row) || typeof row.id !== 'string' || typeof row.name !== 'string' || !Array.isArray(row.conditions))) throw new Error('文献库保存搜索损坏，已停止读写')
  if ((source.tagColors ?? []).some(row => !isPlainObject(row) || typeof row.tag !== 'string' || typeof row.color !== 'string' || !Number.isInteger(row.slot))) throw new Error('文献库标签配置损坏，已停止读写')
  return {
    schemaVersion: LIBRARY_SCHEMA_VERSION,
    categories: normalizeCategories(source.categories),
    hidden: normalizeKeys(source.hidden),
    pinned: normalizeKeys(source.pinned),
    sort: SORT_MODES.includes(source.sort) ? source.sort : DEFAULT_SORT,
    collections: Array.isArray(source.collections) ? source.collections : [],
    savedSearches: Array.isArray(source.savedSearches) ? source.savedSearches : [],
    tagColors: Array.isArray(source.tagColors) ? source.tagColors : [],
    showSubcollections: source.showSubcollections === true,
    collectionsMigrated: source.collectionsMigrated === true,
  }
}

/**
 * 旧版本 → 迁移函数（D39 的 "old 迁移" 分派点）。
 *
 * 库升级到 2；分类归属迁移由 library-service 在汇总热记录与冷归档后原子发布。
 * 篇级条目仍为版本 1，迁移分类不改写条目资产。
 */
const LIBRARY_MIGRATIONS = Object.freeze({ 1: raw => ({ ...raw, schemaVersion: 2 }) })
const ITEM_MIGRATIONS = Object.freeze({})

const LIBRARY_SPEC = Object.freeze({ label: 'dsh-paper 文献库文件', version: LIBRARY_SCHEMA_VERSION, migrations: LIBRARY_MIGRATIONS })
const ITEM_SPEC = Object.freeze({ label: 'dsh-paper 条目文件', version: ITEM_SCHEMA_VERSION, migrations: ITEM_MIGRATIONS })

/**
 * D39 的加载规则，读侧与写侧共用同一个入口：
 *
 * - **current 直读**：schemaVersion 等于当前值，原样返回；
 * - **old 迁移**：整数且落在 `[1, current)` 时交给该 spec 的迁移表；查不到迁移函数，严格模式下
 *   抛错（宁可停下也不猜怎么迁）；
 * - **future 拒绝**：比当前值新的整数版本，严格模式下一律抛错 —— 那是更新版本的插件写的，
 *   里面可能有不认识的用户数据，静默当成空库再写回去就是**丢数据**；
 * - **没版本 / 版本不是正整数**：按当前版本读（glossary.js:91 同口径）。手工建的 `{}` 或早期
 *   不带版本的文件都落在这里，字段还是我们的字段，读得出来就认。
 *
 * @param {object} raw 已解析的顶层对象
 * @param {{label: string, version: number, migrations: object}} spec
 * @param {string} path 出错信息里要指出的文件
 * @param {boolean} [strict] true（默认）= 读不懂的版本抛错；false = 只做迁移分派，读不懂的原样
 *   交回调用方（条目文件的读侧用，见 {@link readItem} 的注释）。
 */
function loadEnvelope(raw, spec, path, strict = true) {
  const version = raw.schemaVersion
  if (version === spec.version) return raw
  if (Number.isInteger(version) && version >= 1 && version < spec.version) {
    const migrate = spec.migrations[version]
    if (typeof migrate === 'function') return migrate(raw)
    if (strict) throw new Error(`${spec.label}的 schemaVersion ${version} 没有迁移路径，已停止写入以保留原文件：${path}`)
    return raw
  }
  if (strict && Number.isInteger(version) && version > spec.version) {
    throw new Error(`${spec.label}的 schemaVersion 比本插件认识的更新（${version} > ${spec.version}），已停止写入以保留原文件：${path}`)
  }
  return raw
}

/**
 * 写之前先看目标文件能不能被替换（D39 的 "future 拒绝写" 与 "corrupt 不覆盖"）。
 *
 * 🔴 这两条是**用户数据**的保护，不是洁癖：
 * - 损坏（不是 JSON / 顶层不是对象）时若照写不误，用户那份读不出来的库就被一次无心的写入抹掉了；
 * - 未来版本同理，而且更隐蔽 —— 我们读不懂它，写回去就是拿旧结构覆盖新结构。
 *
 * 空文件（0 字节 / 全空白）**不算损坏**，按"还没有这个文件"放行：它与读侧的"读作空库"必须
 * 同口径，否则同一个文件在读侧是空库、在写侧是"损坏不许覆盖"，两边自相矛盾。
 */
async function assertReplaceable(path, spec) {
  await assertReplaceableFile(path, {
    label: spec.label,
    accept: raw => {
      if (!isPlainObject(raw)) {
        throw new Error(`${spec.label}的顶层不是对象，已停止写入以保留原文件：${path}`)
      }
      // 返回值用不上：这一步只为在"未来版本"上抛错，拦住会覆盖用户数据的写入。
      loadEnvelope(raw, spec, path)
      if (spec === LIBRARY_SPEC) normalizeLibrary(raw)
    },
  })
}

export async function assertItemReplaceable(path) {
  return assertReplaceable(path, ITEM_SPEC)
}

/**
 * 临时文件名里的**进程内序号**。
 *
 * 🔴 只用 pid + 毫秒是不够的：同一毫秒内对**同一个文件**的两次并发写会算出**完全相同**的临时名，
 * 于是第一次 rename 把临时文件搬走、第二次 rename 拿到 ENOENT（真浏览器实测报出来的那条）。
 * 序号让每次写都拿到独占的名字 —— glossary.js / usage.js / mineru-config.js 早就这么做了，
 * library / reader-store / translate 这三处当时漏了。
 */
let temporarySequence = 0

/**
 * 库级 / 篇级文件**写成功之后**的通知。
 *
 * 🔴 存在的理由：`index/catalog.sqlite` 是可重建投影，它的失效原来**只靠文件监听**，
 * 而监听的是 `library.json`、`state.json`、`archive/` 三个顶层路径。篇级条目实际落在
 * `library/<documentId>/<主名>.item.json`（见 store-paths.js），**一个都不在被监听的范围里**。
 * 于是星标 / 阅读状态 / 标签 / 回收站改完，投影纹丝不动：列表还显示旧值、左栏计数不动，
 * 而且不报任何错。实测复现：改完 `.item.json` 再 view，读到的一直是 false / 0。
 *
 * 监听一万篇的逐篇目录不可行（一万个 watcher），所以改为在**唯一写入口**发出通知 ——
 * `writeAtomic` 是 `writeLibrary` 与 `writeItem` 的共同落点，覆盖全部 8 个条目写入调用方。
 *
 * 只通知**成功之后**：替换失败时目标文件仍是上一次的完整内容，不该让投影作废。
 */
const writeListeners = new Set()

/**
 * 订阅「库数据已写入」。返回取消订阅函数。
 *
 * 监听器拿到的是一次成功写入 —— 调用方据此推进自己的代数，不必再 stat 一遍。
 *
 * @param {(path: string) => void} listener
 * @returns {() => void}
 */
export function onLibraryWrite(listener) {
  if (typeof listener !== 'function') return () => {}
  writeListeners.add(listener)
  return () => writeListeners.delete(listener)
}

function notifyWrite(path) {
  for (const listener of writeListeners) {
    // 一个监听器坏掉不该让用户的写入报失败 —— 它是在写**成功之后**才被调用的。
    try { listener(path) } catch {}
  }
}

/**
 * 临时文件 + 原子替换。临时名带 pid、时间戳与序号；替换走
 * {@link replaceStateFile}（已处理 Windows 上 rename 被占用句柄的 EPERM/EBUSY/EACCES 退避重试）。
 *
 * 🔴 替换失败时**先删掉临时文件再抛** —— 留下半截 `.tmp` 会在用户的 analysis/ 里越积越多；
 * 此时目标文件仍是上一次的完整内容，没有被改坏（与 reader-store.js 同口径）。
 */
async function writeAtomic(path, body, replace) {
  await mkdir(dirname(path), { recursive: true })
  temporarySequence += 1
  const temporary = `${path}.${process.pid}.${Date.now()}.${temporarySequence}.tmp`
  await writeFile(temporary, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
  try {
    await replace(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  notifyWrite(path)
  return body
}

/** 库级文件的位置。`runtimeRoot` 由 index.js 的 `runtimeRoot(config)` 给出。 */
export function libraryPathOf(runtimeRoot) {
  return join(runtimeRoot, LIBRARY_FILE_NAME)
}

/** 空库。每次返回**新对象** —— 调用方在它上面加分类时不该串到别人手里。 */
export function emptyLibrary() {
  return normalizeLibrary(null)
}

/**
 * 读库。缺失 / 空文件 / 坏 JSON / 顶层不是对象（含数组与 null）一律返回空库，**不抛**。
 *
 * 🔴 唯一的例外是**未来版本**：它照样抛错。区别在于前几种是"这里没有一份库"，而未来版本是
 * "有一份库，但里面的用户数据我读不懂" —— 静默返回空库会让用户以为库被清空了，接着做的每一次
 * 标记又都会被写侧的守卫拒绝，等于让他对着一个假的空库白忙。
 *
 * @param {string} path
 * @returns {Promise<{schemaVersion: number, categories: string[], hidden: string[], pinned: string[], sort: string}>}
 */
export async function readLibrary(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    // ENOENT（还没建库）、权限、目录不存在走同一条路：空库。
    return emptyLibrary()
  }
  if (text.trim() === '') return emptyLibrary()
  let raw
  try {
    raw = JSON.parse(text)
  } catch {
    return emptyLibrary()
  }
  if (!isPlainObject(raw)) return emptyLibrary()
  return normalizeLibrary(loadEnvelope(raw, LIBRARY_SPEC, path))
}

/**
 * 原子写库。写前先过 {@link assertReplaceable}：损坏或未来版本的原文件一律不覆盖。
 *
 * `options.replace` 只为测试注入（断言临时文件已写好、替换恰好发生一次）；不传就走真实的
 * {@link replaceStateFile}，与 reader-store.js 的 `writeReaderStore` 同形。
 *
 * @param {string} path
 * @param {unknown} value 任意库形状，落盘前一律经 `normalizeLibrary` 收口
 * @param {{replace?: (temporary: string, path: string) => Promise<void>}} [options]
 * @returns {Promise<{schemaVersion: number, categories: string[], hidden: string[], pinned: string[], sort: string}>} 实际落盘的内容
 */
export async function writeLibrary(path, value, options = {}) {
  const replace = typeof options?.replace === 'function' ? options.replace : replaceStateFile
  await assertReplaceable(path, LIBRARY_SPEC)
  return writeAtomic(path, normalizeLibrary(value), replace)
}

/**
 * 从文档记录算出该篇的条目文件路径；**定位不到就返回 `''`，绝不抛**。
 *
 * 🔴 非 sidecar 一律 `''`（D101）。库列表要同时覆盖热 `state.documents` 与冷 `archive/`
 * （`compact()` 会把不活跃的文档驱逐过去，storage.js:372），而冷记录可能是侧车重构之前的形状。
 * 这类记录没有 `artifact`，`documentPaths()` 对它们返回的是三个 `undefined`（**不是抛错** ——
 * 抛错只发生在"是 sidecar 但 artifact 里的路径非法"时），照着 `dirname(markdownPath)` 往下走
 * 就会踩 TypeError。一篇冷记录把整个库列表打成 500，是这里唯一不能接受的结果。
 *
 * 路径规则与 `analysisPathsOf` **同源**：主名取 `pdfName` 去掉 `.pdf`（大小写不敏感），
 * 空则退回 `basename(pdfPath)`，再空则退回 `'document'`。
 *
 * 🔴 必须先 hydrate：`state.documents` 里的 sidecar 记录把 Markdown 等路径按 PDF 目录**相对存**，
 * 直接读 `document.markdownPath` 只会拿到 `undefined`（与 reader-store.js 同因）。顺带这一步也是
 * 校验：artifact 里的路径越界 / 是绝对路径时 `documentPaths()` 会抛，这里接住并当作"没有条目位置"。
 *
 * @param {unknown} document 已 hydrate 或待 hydrate 的文档记录
 * @returns {string} 条目文件的绝对路径；定位不到时 `''`
 */
export function itemPathOf(runtimeRoot, document) {
  if (!isPlainObject(document)) return ''
  if (document.kind === 'bibliography') return storePathsOf(runtimeRoot, document)?.item ?? ''
  if (document.artifact?.kind !== 'sidecar') return ''
  try {
    documentPaths(hydrateDocument(document))
  } catch {
    return ''
  }
  // D127：条目文件与所有资产一起搬进 runtime 的 `library/<documentId>/`，用冻结的 pdfName 派生。
  // 不再从 pdfPath 现算主名 —— 原 PDF 改名/移走不影响条目位置。
  try {
    return storePathsOf(runtimeRoot, document)?.item ?? ''
  } catch {
    return ''
  }
}

/**
 * 一篇还没有任何标记时的条目。
 *
 * 🔴 每个字段都是**确定性**的：`added` 是空串而不是 `Date.now()`。这不是抠细节 ——
 * `readItem` 对"没有 item.json"的论文返回的就是它，如果它自带一个"现在"的时间戳，那么每次读
 * 都会刷新，按「最近加入」排序的库列表会把所有还没标记过的论文永远顶在最前面。空串的语义是
 * "还没有登记时间"，由 {@link writeItem} 在第一次真正落盘时盖章。
 */
export function defaultItem() {
  return normalizeItem(null)
}

/**
 * 阅读进度收口。`ratio` 必须是有限数才认（缺了就当"没读过"返回 `null`），并夹到 `[0, 1]`。
 *
 * 形状对齐参考实现（`store.py:152-157`）：`ratio` 读到哪儿、`block` 最后落在哪一段、
 * `at` 什么时候记的。`block` 只做长度护栏，不做存在性校验 —— 块 id 是那一篇自己的东西，
 * 重译换块之后旧 id 失效是正常的，读侧不该为此把整条进度丢掉（只是续读落回页首）。
 */
function normalizeProgress(value) {
  if (!isPlainObject(value)) return null
  const ratio = Number(value.ratio)
  if (!Number.isFinite(ratio)) return null
  return {
    ratio: Math.min(1, Math.max(0, ratio)),
    block: stringOf(value.block).slice(0, MAX_PROGRESS_BLOCK_LENGTH),
    at: isoOf(value.at),
  }
}

/**
 * 任意输入 → 合法条目视图。坏数据一律**降级**而不是抛错：条目挂在论文旁边，一次手改坏不该让
 * 整篇读不出来（与 reader-store.js 的"降级读"同口径）。
 *
 * 收口规则：
 * - `status` 不在 {@link READ_STATUSES} 里 → `'unread'`；
 * - `tags` 不是数组 → `[]`（数组里的坏条目逐条丢，见 {@link normalizeTags}）；
 * - `added` / `lastOpened` 不是可解析的时间 → `''` / `null`；
 * - `progress` 缺 `ratio` 或不是有限数 → `null`（"还没读过"，不是"读到 0%"）；
 * - `trashed` 严格按 `=== true` 判；`trashedAt` 只在 `trashed` 为真时才有值；
 * - `pinned` 与 `starred` / `trashed` 同口径，同样严格按 `=== true` 判，且**没有伴生时间戳**
 *   （置顶不参与任何"按时间清理"，见 {@link setPinned}）。
 *
 * 纯函数、幂等（`normalizeItem(normalizeItem(x))` 与一次的结果逐字段相同），且**不看时钟**。
 *
 * @param {unknown} value
 * @returns {{schemaVersion: number, starred: boolean, pinned: boolean, status: string, tags: string[],
 *   added: string, lastOpened: string|null, progress: {ratio: number, block: string, at: string}|null,
 *   trashed: boolean, trashedAt: string|null}}
 */
export function normalizeItem(value) {
  const source = isPlainObject(value) ? value : {}
  const trashed = source.trashed === true
  return {
    schemaVersion: ITEM_SCHEMA_VERSION,
    starred: source.starred === true,
    pinned: source.pinned === true,
    status: READ_STATUSES.includes(source.status) ? source.status : 'unread',
    tags: normalizeTags(source.tags),
    added: isoOf(source.added),
    lastOpened: isoOf(source.lastOpened) || null,
    progress: normalizeProgress(source.progress),
    trashed,
    trashedAt: trashed ? (isoOf(source.trashedAt) || null) : null,
  }
}

/**
 * 移入 / 移出回收站，返回**新条目**（不改入参）。
 *
 * `trashed` 与 `trashedAt` 必须一起动：只翻 `trashed` 会留下"已恢复却还记着删除时间"的条目，
 * 回收站按删除时间排序时就会把一篇正常论文排进去。重复移入保留**最早**那一次的时间。
 *
 * `trashedAt` 存在的理由：回收站要能按删除时间排序、将来要做"超过 N 天自动清空"，
 * 只靠一个布尔值这两件事都做不到。
 *
 * @param {unknown} item
 * @param {boolean} trashed
 * @param {string} [now] 供测试注入的时钟
 */
export function setTrashed(item, trashed, now = new Date().toISOString()) {
  const view = normalizeItem(item)
  if (trashed !== true) return { ...view, trashed: false, trashedAt: null }
  return { ...view, trashed: true, trashedAt: view.trashedAt ?? now }
}

/**
 * 置顶 / 取消置顶，返回**新条目**（不改入参），与 {@link setTrashed} 同形。
 *
 * 🔴 与回收站不同，置顶**不带伴生时间戳**：`trashedAt` 存在的理由是要按删除时间排序、将来做
 * "超过 N 天自动清空"，置顶两件事都不参与 —— 它只是一个"排在最前"的标记。加一个 `pinnedAt`
 * 就等于往条目里塞一个没有任何读侧消费者的字段，而落盘的每个字段都得被维护。
 *
 * 收口照走 {@link normalizeItem}：坏输入（`null` / 字符串 / 数字）先降级成默认条目再翻标记，不抛。
 * 与 `setTrashed` 一致地严格按 `=== true` 判 —— `'yes'` / `1` 都读作取消置顶。
 *
 * @param {unknown} item
 * @param {boolean} pinned
 */
export function setPinned(item, pinned) {
  return { ...normalizeItem(item), pinned: pinned === true }
}

/**
 * 这篇条目是否**允许永久删除**。纯函数，只看条目，不碰磁盘。
 *
 * 🔴 **只有回收站里的能删**（D5 的既有裁定，T5 起口径不变）：没进回收站的一律拒绝，
 * 免得一次误点的批量操作直接抹掉用户还没读的论文。恢复（`trashed: false`）之后同样拒绝。
 *
 * 坏输入（`null` / 字符串 / 数字）先经 {@link normalizeItem} 收口 —— 读不出来的条目按默认值
 * 判（`trashed: false`），于是**拒绝删除**。fail closed：判定不出来就不删。
 *
 * @param {unknown} item
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function canPurge(item) {
  const view = normalizeItem(item)
  return view.trashed === true
    ? { ok: true }
    : { ok: false, reason: '只有回收站里的论文可以永久删除，请先移入回收站' }
}

/**
 * 往账本里追加一条永久删除记录，返回**新的账本对象**（不改入参）。
 *
 * 账本形状 `{ schemaVersion, entries: [...] }`，每条
 * `{ at, documentId, pdfName, removedDir, files, jobs, usage, tasks }`。
 * 坏账本（非对象、`entries` 不是数组）当空账本重来 —— 留痕文件坏掉不该让删除失败。
 *
 * 后两项（usage / tasks）是随永久删除一起清掉的账本与任务条目数：它们与 files/jobs 同属
 * 「这次删掉了什么」的凭据。缺字段一律记 0，旧账本照常读得出来。
 *
 * @param {unknown} log
 * @param {{documentId?: string, pdfName?: string, removedDir?: string, files?: number, jobs?: number, usage?: number, tasks?: number, at?: string}} entry
 * @returns {{schemaVersion: number, entries: object[]}}
 */
export function appendTrashLog(log, entry) {
  const source = (typeof log === 'object' && log !== null && !Array.isArray(log)) ? log : {}
  const entries = Array.isArray(source.entries)
    ? source.entries.filter(item => typeof item === 'object' && item !== null && !Array.isArray(item))
    : []
  const next = {
    at: typeof entry?.at === 'string' && entry.at !== '' ? entry.at : new Date().toISOString(),
    documentId: typeof entry?.documentId === 'string' ? entry.documentId : '',
    pdfName: typeof entry?.pdfName === 'string' ? entry.pdfName : '',
    removedDir: typeof entry?.removedDir === 'string' ? entry.removedDir : '',
    files: Number.isFinite(entry?.files) ? entry.files : 0,
    jobs: Number.isFinite(entry?.jobs) ? entry.jobs : 0,
    usage: Number.isFinite(entry?.usage) ? entry.usage : 0,
    tasks: Number.isFinite(entry?.tasks) ? entry.tasks : 0,
  }
  return { schemaVersion: 1, entries: [...entries, next].slice(-MAX_TRASH_LOG_ENTRIES) }
}

/**
 * 记一次阅读进度，返回**新条目**（不改入参）。
 *
 * 🔴 `at` 在**这里**盖章（与 {@link writeItem} 给 `added` 盖章同一条理由）：{@link normalizeItem}
 * 必须不看时钟，否则每次读盘都会把时间刷新成"现在"，右栏的"上次打开/读到哪"就永远是刚刚。
 *
 * `ratio` 不是有限数时**抛错**而不是静默记 0 —— 调用方只有一个（阅读页滚动），传坏值说明
 * 上游算错了，静默写 0 会把用户读到一半的位置抹掉。
 *
 * @param {unknown} item
 * @param {unknown} value `{ratio, block?}`
 * @param {string} [now] 供测试注入的时钟
 */
export function setProgress(item, value, now = new Date().toISOString()) {
  const view = normalizeItem(item)
  const source = isPlainObject(value) ? value : {}
  const ratio = Number(source.ratio)
  if (!Number.isFinite(ratio)) throw new Error('dsh-paper 阅读进度必须是数字')
  return {
    ...view,
    progress: {
      ratio: Math.min(1, Math.max(0, ratio)),
      block: stringOf(source.block).slice(0, MAX_PROGRESS_BLOCK_LENGTH),
      at: now,
    },
  }
}

/**
 * 读一篇的条目；文件缺失 / 坏 JSON / 顶层不是对象，一律返回默认条目，**不抛**。
 *
 * 未来版本在这里**照样读**（按认得的字段收口），与 {@link readLibrary} 抛错不同：条目文件是
 * 逐篇的小信封，字段只增不减，读得出来的部分就该显示出来；真读不懂时 {@link normalizeItem}
 * 也已经把它收成默认条目。**写侧仍然拒绝**（见 {@link writeItem}），所以不会覆盖它。
 *
 * @param {string} path
 * @returns {Promise<object>} {@link normalizeItem} 的产物
 */
export async function readItem(path) {
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return defaultItem()
  }
  if (!isPlainObject(raw)) return defaultItem()
  // 非严格模式：迁移分派照走，读不懂的版本原样交回来收口，不抛。
  return normalizeItem(loadEnvelope(raw, ITEM_SPEC, path, false))
}

/**
 * 原子写一篇的条目。写前同样过 {@link assertReplaceable}：损坏或未来版本的原文件不覆盖。
 *
 * `added` 在**这里**盖章（空串 → 现在），因为这是"这篇论文正式进入库"的时刻：{@link readItem}
 * 必须保持确定性（见 {@link defaultItem} 的注释），所以时间戳只能由写侧发明。已经有 `added`
 * 的条目原样保留 —— 重复保存不会把入库时间越改越新。
 *
 * @param {string} path
 * @param {unknown} value
 * @param {{replace?: (temporary: string, path: string) => Promise<void>}} [options]
 * @returns {Promise<object>} 实际落盘的内容
 */
export async function writeItem(path, value, options = {}) {
  const replace = typeof options?.replace === 'function' ? options.replace : replaceStateFile
  await assertReplaceable(path, ITEM_SPEC)
  const item = normalizeItem(value)
  if (item.added === '') item.added = new Date().toISOString()
  return writeAtomic(path, item, replace)
}

/**
 * 加一个分类（已存在则原样保留，**不改大小写**），返回**新库**，不改入参。
 *
 * 🔴 超上限抛错而不是静默丢弃：`MAX_CATEGORIES` 是用户看得见的结构，悄悄不生效会让他在列表里
 * 找不到刚建的分类、再建一次、还是找不到。
 *
 * 分类名与标签同名同规则：去重大小写不敏感、上限 {@link MAX_TAG_LENGTH}。
 *
 * @param {unknown} library
 * @param {unknown} name
 */
export function upsertCategory(library, name) {
  const view = normalizeLibrary(library)
  const text = stringOf(name).trim()
  if (text === '') throw new Error('dsh-paper 分类名不能为空')
  if (text.length > MAX_TAG_LENGTH) {
    throw new Error(`dsh-paper 分类名超过 ${MAX_TAG_LENGTH} 个字符：${text.slice(0, 40)}`)
  }
  const key = text.toLowerCase()
  if (view.categories.some(existing => existing.toLowerCase() === key)) return view
  if (view.categories.length >= MAX_CATEGORIES) {
    throw new Error(`dsh-paper 分类数已达上限 ${MAX_CATEGORIES} 个`)
  }
  return { ...view, categories: [...view.categories, text] }
}

/**
 * 删一个分类（大小写不敏感），返回**新库**，不改入参。不存在时返回归一化后的原库，不抛 ——
 * 重复点删除是常事，不该报错。
 *
 * 🔴 **同时清掉 hidden / pinned 里的 `c:<名>`**（参考实现同款，sidebar.js:75-77）：只删清单会留下
 * 一个指向已不存在分类的孤儿键，它不显示、也永远删不掉，下次建同名分类时又会**意外复活**成隐藏态。
 *
 * 注意这一条**不动任何一篇的 tags** —— 分类名从清单里消失后，那些标签就只是普通标签了。
 * 真正要连论文一起改的是改名（见 {@link renameCategory} 的调用方）。
 *
 * @param {unknown} library
 * @param {unknown} name
 */
export function removeCategory(library, name) {
  const view = normalizeLibrary(library)
  const text = stringOf(name).trim()
  const key = text.toLowerCase()
  if (key === '') return view
  const orphan = categoryKeyOf(text).toLowerCase()
  return {
    ...view,
    categories: view.categories.filter(existing => existing.toLowerCase() !== key),
    hidden: view.hidden.filter(entry => entry.toLowerCase() !== orphan),
    pinned: view.pinned.filter(entry => entry.toLowerCase() !== orphan),
  }
}

/** 分类项在 `hidden` / `pinned` 里的键。 */
export function categoryKeyOf(name) {
  return `${CATEGORY_KEY_PREFIX}${stringOf(name).trim()}`
}

/** 视图桶在 `pinned` 里的键（hidden 用的是裸键，见 {@link CATEGORY_KEY_PREFIX} 的注释）。 */
export function viewPinKeyOf(view) {
  return `${VIEW_PIN_PREFIX}${stringOf(view).trim()}`
}

/** 按大小写不敏感的口径丢一个键。 */
function dropKey(keys, target) {
  const lower = target.toLowerCase()
  return keys.filter(key => key.toLowerCase() !== lower)
}

/** 按大小写不敏感的口径加 / 删一个键。超上限**抛错**而不是静默丢弃（与 {@link upsertCategory} 同口径）。 */
function withKey(keys, target, present) {
  if (present !== true) return dropKey(keys, target)
  if (keys.some(key => key.toLowerCase() === target.toLowerCase())) return keys
  if (keys.length >= MAX_SIDEBAR_KEYS) {
    throw new Error(`dsh-paper 侧栏固定项已达上限 ${MAX_SIDEBAR_KEYS} 个`)
  }
  return [...keys, target]
}

/**
 * 改一个分类的名字，返回**新库**，不改入参。
 *
 * 🔴 这里只改**库级三处**（清单、hidden、pinned）。**每一篇论文的 tags 由调用方去改** ——
 * 那需要遍历全部条目并逐篇写盘，是 index.js 的活，不该让一个纯函数去碰磁盘。
 * 三处与逐篇合起来才是"改名"的完整语义，少任何一处都会留下改不动的旧名字。
 *
 * 校验与 {@link upsertCategory} 同一套：空名、超长、与**别的**分类重名都抛错（与自己同名是幂等，放行）。
 *
 * @param {unknown} library
 * @param {unknown} name 旧名
 * @param {unknown} next 新名
 */
export function renameCategory(library, name, next) {
  const view = normalizeLibrary(library)
  const old = stringOf(name).trim()
  const text = stringOf(next).trim()
  const key = old.toLowerCase()
  if (key === '') throw new Error('dsh-paper 分类名不能为空')
  if (text === '') throw new Error('dsh-paper 分类名不能为空')
  if (text.length > MAX_TAG_LENGTH) {
    throw new Error(`dsh-paper 分类名超过 ${MAX_TAG_LENGTH} 个字符：${text.slice(0, 40)}`)
  }
  if (!view.categories.some(existing => existing.toLowerCase() === key)) {
    throw new Error(`dsh-paper 分类不存在：${old}`)
  }
  const target = text.toLowerCase()
  if (view.categories.some(existing => existing.toLowerCase() === target && existing.toLowerCase() !== key)) {
    throw new Error(`dsh-paper 已经有叫这个的分类：${text}`)
  }
  const before = categoryKeyOf(old).toLowerCase()
  const after = categoryKeyOf(text)
  const swap = keys => keys.map(entry => (entry.toLowerCase() === before ? after : entry))
  return {
    ...view,
    categories: view.categories.map(existing => (existing.toLowerCase() === key ? text : existing)),
    hidden: swap(view.hidden),
    pinned: swap(view.pinned),
  }
}

/**
 * 隐藏 / 显示一个内置视图桶，返回**新库**。桶名不在 {@link VIEW_KEYS} 里**抛错**：
 * 写进去的键没有任何读侧消费者，静默接受等于让用户以为隐藏生效了。
 */
export function setViewHidden(library, view, hidden) {
  const state = normalizeLibrary(library)
  const name = stringOf(view).trim()
  if (!VIEW_KEYS.includes(name)) throw new Error(`dsh-paper 视图桶无效：${name}`)
  return { ...state, hidden: withKey(state.hidden, name, hidden) }
}

/** 隐藏 / 显示一个自建分类。 */
export function setCategoryHidden(library, name, hidden) {
  const state = normalizeLibrary(library)
  const text = stringOf(name).trim()
  if (text === '') throw new Error('dsh-paper 分类名不能为空')
  return { ...state, hidden: withKey(state.hidden, categoryKeyOf(text), hidden) }
}

/** 置顶 / 取消置顶一个内置视图桶。 */
export function setViewPinned(library, view, pinned) {
  const state = normalizeLibrary(library)
  const name = stringOf(view).trim()
  if (!VIEW_KEYS.includes(name)) throw new Error(`dsh-paper 视图桶无效：${name}`)
  return { ...state, pinned: withKey(state.pinned, viewPinKeyOf(name), pinned) }
}

/** 置顶 / 取消置顶一个自建分类。 */
export function setCategoryPinned(library, name, pinned) {
  const state = normalizeLibrary(library)
  const text = stringOf(name).trim()
  if (text === '') throw new Error('dsh-paper 分类名不能为空')
  return { ...state, pinned: withKey(state.pinned, categoryKeyOf(text), pinned) }
}

/**
 * 把一个分类上移 / 下移 `delta` 位，返回**新库**。分类清单的**数组顺序就是显示顺序**
 * （与参考实现的 `L.side.cats` 同口径），所以排序就是重排这个数组。
 *
 * 越界一律夹到端点（不是环绕、也不是报错）：菜单里"上移"在第一位时本就该禁用，
 * 真被调到时夹住比抛错更符合"点了一下什么都没发生"的预期。
 */
export function moveCategory(library, name, delta) {
  const view = normalizeLibrary(library)
  const key = stringOf(name).trim().toLowerCase()
  const list = view.categories.slice()
  const from = list.findIndex(existing => existing.toLowerCase() === key)
  if (from < 0) return view
  const step = Number.isInteger(delta) ? delta : 0
  const to = Math.min(list.length - 1, Math.max(0, from + step))
  if (to === from) return view
  const [moved] = list.splice(from, 1)
  list.splice(to, 0, moved)
  return { ...view, categories: list }
}
