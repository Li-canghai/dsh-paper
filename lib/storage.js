import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { acquireFileLock } from './file-lock.js'
import { readDocumentManifest, writeDocumentManifest } from './portable.js'
import { repairSplitStems } from './stem-repair.js'

export const MAX_HIDDEN_DOCUMENTS = 200
export const MAX_TERMINAL_JOBS = 200

const TERMINAL_JOB_STATUSES = new Set(['ready', 'failed', 'interrupted', 'retried'])

/**
 * 状态文件的**签名**：文件不存在时是 `missing`。
 *
 * 用 mtime + ctime + size 三者一起判：落盘是「临时文件 + rename」，每次写换的是 inode，
 * 三个值里至少 ctime 与 mtime 会变；只看 size 会漏掉「同一长度、内容不同」的写，只看 mtime
 * 在 NTFS 十几毫秒的精度下会漏掉紧挨着的两次写。
 */
async function stateSignature(path) {
  try {
    const info = await stat(path)
    return `${info.mtimeMs}:${info.ctimeMs}:${info.size}`
  } catch {
    return 'missing'
  }
}

/**
 * 深冻结一份快照。
 *
 * 只冻结普通对象与数组（JSON 解析出来的东西不会带 Map / Set / Date），遇到已经冻结过的
 * 就直接返回 —— 环状结构在 JSON 里不存在，不必另做 visited 集合。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

const DEFAULT_SETTINGS = Object.freeze({
  // ---- arXiv 源码优先（默认关：关闭时解析路径与接入前逐字节一致）----
  // 开启后，arXiv 来源会在 MinerU 之外再跑一遍作者源码包并按块择优；任何一环不成立就整篇退回 MinerU。
  texSourceEnabled: false,
  parseTimeoutMs: 15 * 60 * 1000,
  parseLanguage: 'ch',
  // 用户有没有在下拉里明确选过文档语言。false 时界面按 DSH 界面语言取默认值。
  parseLanguageChosen: false,
  parseOcr: false,
  outlineBudgetBytes: 32 * 1024,
  // Byte cap for one injected message. A folder scan can attach hundreds of papers at
  // once: however small each outline is, the count multiplies it into a library shipped
  // inside a single request. Over the cap, papers degrade to path-only lines.
  contextBudgetBytes: 96 * 1024,
  // ---- 翻译（D67–D72）----
  // 解析完成后是否自动开始翻译（D15：默认开）。
  translationAuto: true,
  readerMultipleTabs: true,
  // all = 整篇；body = 只译正文（排除参考文献与附录）；pages = 前 N 页。
  // 🔴 没有全局固定的 pageFrom/pageTo —— 那个语义 per-paper 不成立（D68）。
  translationScope: 'pages',
  // 「前 N 页」的 N。20 覆盖摘要/引言/方法/结论通常所在的范围；monograph 主动改「整篇」。
  translationPages: 20,
  // 翻译用的模型路由；null = 跟随宿主默认 agent 模型（D42）。
  translationModel: null,
  // 并发翻译的批次上限（D136，用户裁定：默认 4，设置页可调 1–8）。
  translateConcurrency: 4,
  // 输出协议（D138 / D139）：json = 通用模型要 JSON 数组；lines = 专用模型的逐行方言（批量）；
  // plain = 专用模型的纯文本（逐块，一次一块，插件的请求数 = 块数）。
  translationProtocol: 'json',
  // 目标语言（D140）。白名单在 translate-prompts.js 的 TRANSLATION_LANGUAGES。
  translationLanguage: 'zh',
})

/** 翻译范围的合法取值。放进 storage 是因为 /settings 与插件详情页都要照它校验。 */
export const TRANSLATION_SCOPES = Object.freeze(['all', 'body', 'pages'])

/** 翻译输出协议的合法取值（D138 / D139）。与 translate-prompts.js 的 OUTPUT_PROTOCOLS 同集合，
 * 放在 storage 是因为 /settings 与插件详情页都要照它校验。
 */
export const TRANSLATION_PROTOCOLS = Object.freeze(['json', 'lines', 'plain'])

/**
 * 已退役的设置键。读状态时显式剔除,不靠"下次写入自然消失":
 * readState 用 `...(value.settings ?? {})` 展开旧文件,未知键会被原样带回,
 * 于是退役的设置会永远留在 state.json 里。这里显式丢掉,下一次写入就不再落盘。
 *
 * - summaryCleanup:论文总结清理策略,连同它的自动删除路径一起退役
 * - zoteroDataDir:Zotero 缓存复用的数据目录,随整个 Zotero 集成退役
 *
 * 🔴 退役一个设置键时**必须**同时把它加进这张表 —— 只是从 DEFAULT_SETTINGS 里删掉
 * 不够:展开旧文件会把它原样带回,而它已经没有消费者了。
 *
 * 只删设置里的键,不碰 documents / jobs / selections 与任何文档记录。
 */
const RETIRED_SETTINGS = ['summaryCleanup', 'zoteroDataDir']

/**
 * 已退役的文档字段。与 RETIRED_SETTINGS 同因：readState 用 `...value` 展开旧文件，
 * 未知键会被原样带回，于是 source（曾经记着解析结果从哪来）会永远留在 state.json 里。
 *
 * 冷记录走 rawArchivedDocuments() 直读 JSON，不经过 readState，所以两处都要剔。
 * 只读时剔除，不主动重写用户的文件 —— 记录下次被写回时自然干净。
 */
const RETIRED_DOCUMENT_KEYS = ['source']

function dropRetiredDocumentKeys(document) {
  if (!document || typeof document !== 'object') return document
  for (const key of RETIRED_DOCUMENT_KEYS) delete document[key]
  return document
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * 同一进程内临时文件名的序号。
 *
 * 🔴 `pid + Date.now()` 不足以区分同一毫秒内的两次写：两次算出的临时名相同，
 * 后一次覆盖前一次的内容、两次 rename 又把同一个（已是后一次内容的）文件搬走 ——
 * 结果不是报错，而是**第一次的修改静默消失**。序号把这一毫秒内的事件强行排开。
 * 跨进程由 pid 区分，同毫秒内的顺序由序号区分，两维都要有。
 */
let stateTemporarySequence = 0

/**
 * 取下一个临时文件序号。
 *
 * @returns {number} 从 1 起、进程内单调递增
 */
function temporarySequence() {
  stateTemporarySequence += 1
  return stateTemporarySequence
}

// Windows 上"写临时文件再 rename 覆盖"会被杀软扫描或并发读取短暂挡住,报 EPERM/EBUSY/EACCES
// (POSIX 上不会)。这不是状态损坏,重试即可;不重试的话一次抖动就会让 update 抛错、任务卡住。
const REPLACE_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const REPLACE_ATTEMPTS = 10

function closedError() {
  return Object.assign(new Error('解析实例已关闭，拒绝写入'), { code: 'RESOLVER_CLOSED' })
}

export async function replaceStateFile(temporary, path, renameFile = rename, leases = [], options = {}) {
  // 先写完临时文件，再将身份复验和这一次 rename 放在与接管相同的短锁下。
  // Windows 退避不占短锁；每次重试都重新认主，绝不沿用上一次的判定。
  const owners = [...new Set(leases.filter(Boolean))]
  const shouldCommit = options?.shouldCommit
  const publish = owners.reduceRight((next, owner) => () => owner.withOwnership(next), () => {
    if (shouldCommit && !shouldCommit()) throw closedError()
    return renameFile(temporary, path)
  })
  for (let attempt = 0; ; attempt += 1) {
    try {
      await publish()
      return
    } catch (error) {
      if (error?.code === 'LEASE_LOST') await rm(temporary, { force: true })
      if (!REPLACE_RETRY_CODES.has(error?.code) || attempt >= REPLACE_ATTEMPTS - 1) throw error
      await wait(20 * (attempt + 1))
    }
  }
}

/**
 * 任务类别。解析与翻译共用 state.jobs，靠这一条分流。
 *
 * 🔴 用户磁盘上已有真实旧记录（写它们的时候还没有 kind 字段）。缺字段、给了 null、给了不认识
 * 的值，一律读作 "parse" —— 不能当异常，也不能让翻译语义悄悄接管旧数据。
 */
export function jobKindOf(job) {
  return job?.kind === 'translate' ? 'translate' : 'parse'
}

/**
 * 宿主退出标记按 kind 各记各的：解析沿用既有前缀（一字未改），翻译用自己的。
 *
 * 🔴 判定必须**同类才认**（见 {@link hostExitMarkerOf}）。两个前缀互不为前缀，拿解析的前缀去判
 * 翻译任务，会让"宿主在翻译中途退出"既不被自己认出来、又被当成解析中断自动重排；反过来同理。
 */
export const HOST_EXIT_ERROR = '宿主在解析完成前退出'
export const HOST_EXIT_ERROR_TRANSLATE = '宿主在翻译完成前退出'

const HOST_EXIT_MARKER_BY_KIND = Object.freeze({ parse: HOST_EXIT_ERROR, translate: HOST_EXIT_ERROR_TRANSLATE })

/** 这一类任务自己的宿主退出前缀：写入方与判别方共用，免得两边各写一份字面量而悄悄分叉。 */
function hostExitMarkerOf(job) {
  return HOST_EXIT_MARKER_BY_KIND[jobKindOf(job)]
}

/** Whether a job ever reached its first parse attempt (the attempt is recorded right before the remote call). */
function neverStarted(job) {
  return !Array.isArray(job?.attempts) || job.attempts.length === 0
}

function interruptedByHostExit(job) {
  return typeof job?.error === 'string' && job.error.startsWith(hostExitMarkerOf(job))
}

/**
 * 当前 state.json 的 schema 版本。
 *
 * 🔴 这个数字**必须**有人读。此前它只是个写着玩的字段：readState 无条件把它覆盖成 3，
 * 全仓没有一处读过原值 —— 于是「未来版本的 state.json」与「我们的 state.json」在代码眼里
 * 没有区别，升级回退一次就是拿旧结构覆盖新结构。库文件那边（library.js 的 loadEnvelope）
 * 早就有完整的迁移与拒写守卫，两个持久文件不该两套规范。
 */
const STATE_SCHEMA_VERSION = 3

/** 从旧版本迁到当前版本的迁移函数表。此刻还没有需要迁移的结构，占位是为了下次加字段时不用改读侧。 */
const STATE_MIGRATIONS = Object.freeze({})

function emptyState(initialSettings = {}) {
  return { version: STATE_SCHEMA_VERSION, documents: {}, jobs: {}, selections: {}, settings: { ...DEFAULT_SETTINGS, ...initialSettings }, purgeTombstones: {} }
}

/**
 * 读出状态文件的版本号并按需分派迁移。
 *
 * 🔴 三种情形分开处理，混在一起就必然出错：
 * - **等于当前版本**：原样用；
 * - **比当前旧**：有迁移函数就迁，没有就抛错停下写 —— 拿新结构写旧文件同样是覆盖用户数据；
 * - **比当前新**（用户装过更新的版本又退回来）：抛错停下写。读得懂不等于写得对，
 *   我们认识的字段只是它的一部分，写回去会把它多出来的字段一起抹掉。
 *
 * 缺 version 的老文件按「还没有版本号的时代」处理：那是当前版本之前的形态，字段都还认得，
 * 直接当作当前版本读 —— 这条兼容是必需的，用户的 state.json 里就可能留着这种历史数据。
 *
 * @param {unknown} raw 已解析的顶层对象
 * @param {string} path 出错信息里要指出的文件
 * @returns {number} 应当使用的版本号
 */
function resolveStateVersion(raw, path) {
  const version = raw?.version
  if (version === undefined || version === null) return STATE_SCHEMA_VERSION
  if (!Number.isInteger(version) || version < 1) {
    throw new Error('dsh-paper 状态文件的 version 不是正整数（' + JSON.stringify(version) + '），已停止写入以保留原文件：' + path)
  }
  if (version === STATE_SCHEMA_VERSION) return STATE_SCHEMA_VERSION
  if (version < STATE_SCHEMA_VERSION) {
    const migrate = STATE_MIGRATIONS[version]
    if (typeof migrate === 'function') return migrate(raw)
    throw new Error('dsh-paper 状态文件的版本 ' + version + ' 没有迁移路径，已停止写入以保留原文件：' + path)
  }
  throw new Error('dsh-paper 状态文件的版本比本插件认识的更新（' + version + ' > ' + STATE_SCHEMA_VERSION + '），已停止写入以保留原文件：' + path)
}

async function readState(path, initialSettings) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    const version = resolveStateVersion(value, path)
    // 退役设置键在这里剔除:展开旧 settings 会把未知键原样带回,下一次写入就会把它再落盘。
    const settings = { ...DEFAULT_SETTINGS, ...initialSettings, ...(value.settings ?? {}) }
    for (const key of RETIRED_SETTINGS) delete settings[key]
    const documents = value.documents && typeof value.documents === 'object' ? value.documents : {}
    for (const document of Object.values(documents)) dropRetiredDocumentKeys(document)
    return {
      ...emptyState(initialSettings),
      ...value,
      version,
      documents,
      jobs: value.jobs && typeof value.jobs === 'object' ? value.jobs : {},
      selections: value.selections && typeof value.selections === 'object' ? value.selections : {},
      purgeTombstones: value.purgeTombstones && typeof value.purgeTombstones === 'object' && !Array.isArray(value.purgeTombstones) ? value.purgeTombstones : {},
      settings,
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState(initialSettings)
    if (error instanceof SyntaxError) throw new Error(`dsh-paper 状态文件损坏，已停止写入以保留原文件：${path}`, { cause: error })
    throw error
  }
}

export function sessionDocumentIds(state, sessionId) {
  const entry = state.selections[sessionId]
  if (Array.isArray(entry?.documentIds)) return [...new Set(entry.documentIds)]
  if (!entry) return []
  const inferred = new Set([
    ...(entry.desired ?? []),
    ...(entry.delivered ?? []),
    ...(entry.deliveredUnavailable ?? []),
  ])
  for (const job of Object.values(state.jobs ?? {})) {
    if (job?.sessionId === sessionId && typeof job.documentId === 'string') inferred.add(job.documentId)
  }
  return [...inferred]
}

export function documentIsAttached(state, documentId) {
  return Object.keys(state.selections).some(sessionId => sessionDocumentIds(state, sessionId).includes(documentId))
}

/**
 * 所有仍与会话关联的论文 id。compact 这类要逐个文档判断"是否还挂着"的场合必须先算一次：
 * {@link documentIsAttached} 每次调用都要重扫 selections 并对每个会话展开 jobs，
 * 批量导入留下几百条隐藏记录时整次 compact 会退化成 O(文档数 × 任务数)。
 */
export function attachedDocumentIds(state) {
  const attached = new Set()
  for (const sessionId of Object.keys(state.selections ?? {})) {
    for (const documentId of sessionDocumentIds(state, sessionId)) attached.add(documentId)
  }
  return attached
}

export function attachDocument(state, sessionId, documentId) {
  const current = state.selections[sessionId] ?? { desired: [], delivered: [] }
  const documentIds = new Set(sessionDocumentIds(state, sessionId))
  documentIds.add(documentId)
  state.selections[sessionId] = { ...current, documentIds: [...documentIds] }
  if (state.documents[documentId]) state.documents[documentId].hidden = false
}

function errorText(error) {
  return String(error?.message ?? error).slice(0, 500)
}

// sessionPersistence.stat(id) 返回 undefined 即会话已不存在；stat 报错时保守保留条目，绝不因校验失败丢数据。
export async function pruneStaleSelections(repository, persistence, logger) {
  const state = await repository.snapshot()
  const stale = []
  for (const id of Object.keys(state.selections)) {
    try {
      if (await persistence.stat(id) === undefined) stale.push(id)
    } catch (error) {
      logger.warn(`dsh-paper selection sweep: 会话 ${id} 存在性校验失败，保留其选择条目：${errorText(error)}`)
    }
  }
  if (stale.length === 0) return 0
  await repository.update(current => {
    const detached = new Set()
    for (const id of stale) {
      for (const documentId of sessionDocumentIds(current, id)) detached.add(documentId)
      delete current.selections[id]
    }
    for (const documentId of detached) {
      if (current.documents[documentId] && !documentIsAttached(current, documentId)) current.documents[documentId].hidden = true
    }
  })
  await repository.compact()
  logger.info(`dsh-paper selection sweep: 清理了 ${stale.length} 个已不存在会话的论文选择条目：${stale.slice(0, 8).join(', ')}${stale.length > 8 ? ' …' : ''}`)
  return stale.length
}

function documentRecency(document) {
  const timestamp = Date.parse(document?.lastUsedAt ?? document?.readyAt ?? '')
  return Number.isFinite(timestamp) ? timestamp : 0
}

function jobRecency(job) {
  const timestamp = Date.parse(job?.updatedAt ?? job?.createdAt ?? '')
  return Number.isFinite(timestamp) ? timestamp : 0
}

function isPortableLocator(document) {
  return document?.artifact?.kind === 'sidecar'
    && Object.keys(document).every(key => ['id', 'pdfPath', 'artifact'].includes(key))
}

/**
 * 当前调用栈持有的**文档锁**租约。{@link PaperRepository.update} 在写盘前要再自证一次：
 * 文档锁被判死、被别的实例接管之后，旧持有者手里的读改写序列必须整段作废 ——
 * 只校验状态锁是不够的，那把锁是它自己刚合法拿到的。
 */
const documentLease = new AsyncLocalStorage()
const documentWriteOwner = new AsyncLocalStorage()

export class PaperRepository {
  constructor(runtimeRoot, initialSettings = {}) {
    this.root = runtimeRoot
    this.path = join(runtimeRoot, 'state.json')
    this.lockPath = join(runtimeRoot, '.state.lock')
    this.initialSettings = initialSettings
    this.archiveRoot = join(runtimeRoot, 'archive')
    this.tail = Promise.resolve()
    // snapshot() 的签名缓存；undefined 表示还没有值。写完 state 立刻清空，见 snapshot 的注释。
    this.snapshotCache = undefined
  }

  archivePath(documentId) {
    if (!/^[a-f0-9]{64}$/.test(documentId)) throw new Error(`论文 ID 无效：${documentId}`)
    return join(this.archiveRoot, documentId.slice(0, 2), `${documentId}.json`)
  }

  translationLockPath(documentId) {
    const key = createHash('sha256').update(documentId).digest('hex')
    return join(this.root, `.translation.${key}.lock`)
  }

  /** 独立于文档写锁：翻译要跨越排队、暂停、模型请求及结算，不能锁住文献库。 */
  async claimTranslation(documentId) {
    await mkdir(this.root, { recursive: true })
    return acquireFileLock(this.translationLockPath(documentId), {
      skipBusy: true, message: '翻译任务已由其他宿主接管',
    })
  }

  /**
   * Serialize a paper's publication, rename and metadata writes across instances and hosts.
   * Acquire before reading records; retain through commit or rollback. Callers may
   * acquire the state lock inside this operation, never the reverse.
   */
  async withDocumentWrite(documentId, operation) {
    if (documentWriteOwner.getStore() === documentId) {
      throw new Error('withDocumentWrite 不可重入：同一篇文档写锁已在本调用链持有')
    }
    const key = createHash('sha256').update(documentId).digest('hex')
    await mkdir(this.root, { recursive: true })
    const lease = await acquireFileLock(join(this.root, `.document.${key}.lock`), {
      message: '这篇论文正被另一个操作或另一个宿主占用，请稍后重试',
    })
    try {
      await lease.assertOwned()
      return await documentLease.run(lease, () => documentWriteOwner.run(documentId, () => operation(lease)))
    } finally {
      await lease.release()
    }
  }

  holdsDocumentWrite(documentId) {
    return documentWriteOwner.getStore() === documentId
  }

  /**
   * 按**名字**串行化一件全局的读改写（术语表、库偏好这类不归属于某一篇论文的东西）。
   *
   * 与 {@link withDocumentWrite} 是同一把锁、同一套租约，只有键的来路不同：这类东西没有
   * documentId，硬拿一个哈希当目录名只会让排查时看不出它护着什么。
   *
   * 名字会进目录名，所以先收成「安全片段」再拼，避免 `../` 这类路径从调用方漏进来。
   */
  async withNamedWrite(name, operation, { passLease = false } = {}) {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('dsh-paper 具名写锁需要一个非空名字')
    await mkdir(this.root, { recursive: true })
    const digest = createHash('sha256').update(name).digest('hex').slice(0, 12)
    const slug = name.replace(/[^a-z0-9-]/gi, '').toLowerCase() || 'named'
    const lease = await acquireFileLock(join(this.root, `.${slug}.${digest}.lock`), {
      message: `dsh-paper 的「${name}」正被另一个操作或另一个宿主占用，请稍后重试`,
    })
    try {
      await lease.assertOwned()
      return await documentLease.run(lease, passLease ? () => operation(lease) : operation)
    } finally {
      await lease.release()
    }
  }

  /**
   * 删掉一篇的冷记录，并把**空掉的分片目录**一并收走。
   *
   * 🔴 只删文件会留下 `archive/11/`、`archive/f9/` 这种空壳 —— 分片目录本身是按
   * 「哈希前两位」派的，永久删除之后它再无内容，却不会有人来清。`rmdir` 只对空目录成功，
   * 所以同分片里还有别的论文时它自然失败，这里一律吞掉（非空 = 不该删）。
   */
  async removeArchivedDocument(documentId) {
    const path = this.archivePath(documentId)
    await rm(path, { force: true })
    try {
      await rmdir(dirname(path))
    } catch {}
  }

  async rawArchivedDocument(documentId) {
    try {
      // 与 rawArchivedDocuments() 同因：单条冷记录也是直读 JSON，退役字段在这里一并剔掉。
      const document = dropRetiredDocumentKeys(JSON.parse(await readFile(this.archivePath(documentId), 'utf8')))
      if (document?.id !== documentId) throw new Error(`论文冷记录 ID 不匹配：${documentId}`)
      return document
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
  }

  async archivedDocument(documentId) {
    const document = await this.rawArchivedDocument(documentId)
    if (!document) return undefined
    try { return await readDocumentManifest(document) ?? document } catch { return document }
  }

  // 只写 runtime 归档冷记录,不碰随 PDF 走的 analysis/*.json 便携清单。
  async writeArchivedRecord(document, options = {}) {
    const path = this.archivePath(document.id)
    const { outlineText: _outlineText, ...metadata } = document
    const archived = document?.artifact?.kind === 'sidecar'
      ? { id: document.id, pdfPath: document.pdfPath, artifact: document.artifact }
      : metadata
    await mkdir(dirname(path), { recursive: true })
    // 🔴 序号不能省（与 `update()` 的 `temporarySequence` 同一条理由）：`pid + Date.now()`
    // 区分不了同一毫秒内的两次写，于是两次算出的临时名相同 —— 后一次覆盖前一次的内容、
    // 两次 rename 又把同一个（已是后一次内容的）文件搬走。结果不是报错，而是**第一次的
    // 修改静默消失**。实测：冻结时钟后连写两次都返回 ok，落盘只剩第一次的内容；
    // 8 路并发 300 轮里 1094 次写被拒，其中 164 次 ENOENT —— 那正是临时文件已被对方的
    // rename 搬走。`writeArchivedRecord` 被 compact / renameDocument / updateMetadata /
    // purge 四条路径共用，同一篇上完全可能交错。
    const temporary = join(dirname(path), `.${document.id}.${process.pid}.${Date.now()}.${temporarySequence()}.tmp`)
    try {
      await writeFile(temporary, `${JSON.stringify(archived, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await replaceStateFile(temporary, path, rename, [], { shouldCommit: options?.shouldCommit })
    } catch (error) {
      // 写一半就失败（磁盘满、被占用）时把临时文件收走：`update()` 早就这么做，这里漏了。
      // 漏掉的话每次失败都在 archive 里留一份 `.xxx.tmp`，而 `rawArchivedDocuments` 只认
      // `.json` 后缀，它们不会被读到却也永远不会被清掉 —— 实测 5 次失败留 5 个。
      await rm(temporary, { force: true }).catch(() => {})
      throw error
    }
  }

  async writeArchivedDocument(document, options = {}) {
    await writeDocumentManifest(document, options)
    await this.writeArchivedRecord(document, options)
  }

  async saveDocument(document, options = {}) {
    await this.update(async state => {
      state.documents[document.id] = document
      await this.writeArchivedDocument(document, options)
    }, [], options)
    return document
  }

  async updateDocument(documentId, mutator) {
    if (!this.holdsDocumentWrite(documentId)) throw new Error('updateDocument 必须在 withDocumentWrite 内调用')
    return this.update(async state => {
      const document = state.documents[documentId]
      if (!document) throw new Error('论文已从当前状态移除')
      const result = await mutator(document)
      await this.writeArchivedDocument(document)
      return result
    })
  }

  async rawArchivedDocuments({ excludeIds } = {}) {
    let prefixes
    try { prefixes = await readdir(this.archiveRoot, { withFileTypes: true }) } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const documents = []
    for (const prefix of prefixes) {
      if (!prefix.isDirectory()) continue
      const dir = join(this.archiveRoot, prefix.name)
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        if (excludeIds?.has(entry.name.slice(0, -5))) continue
        // 一条坏记录不该炸掉整张列表。这里原来是一个裸 JSON.parse：任何一篇的冷记录
        // 被截断（写盘中途断电、磁盘满、外部工具改坏）就让 archivedDocuments() 整个抛出
        // 「Unterminated string」，其余几百篇好记录一条都列不出来 —— 表现为「文献库突然空了」。
        //
        // 冷记录是索引不是权威（权威是随 PDF 走的 analysis/*.json），所以读侧应当降级：
        // 读不出来的那一条跳过并记一行警告，其余照常。这与 readState 对坏 state.json 的处理同一条口径。
        // 写侧不受影响：assertReplaceableFile 仍然是「读不懂就拒绝替换」。
        const filePath = join(dir, entry.name)
        let raw
        try {
          raw = JSON.parse(await readFile(filePath, 'utf8'))
        } catch (error) {
          // 这里没有 logger：PaperRepository 不持有它（构造器只设 root/path/lockPath/…）。
          // 静默跳过是刻意的——读侧降级的目标是「其余记录照常可用」，不是把每一条坏文件都播报出去；
          // 真要追查，那个 .json 文件本身还在原处，而写侧的 assertReplaceableFile 会拒绝覆盖它。
          void error
          continue
        }
        // 冷记录不经过 readState，退役字段要在这里同样剔掉（见 RETIRED_DOCUMENT_KEYS）。
        const document = dropRetiredDocumentKeys(raw)
        if (document && typeof document.id === 'string') documents.push(document)
      }
    }
    return documents
  }

  async archivedDocuments() {
    const documents = []
    for (const document of await this.rawArchivedDocuments()) {
      try { documents.push(await readDocumentManifest(document) ?? document) } catch { documents.push(document) }
    }
    return documents
  }

  async migratePortableDocuments() {
    let migrated = 0
    const failures = []
    await this.update(async state => {
      const archived = new Map((await this.rawArchivedDocuments()).map(document => [document.id, document]))
      const ids = new Set([
        ...Object.values(state.documents).filter(document => document?.artifact?.kind === 'sidecar').map(document => document.id),
        ...[...archived.values()].filter(document => document?.artifact?.kind === 'sidecar' && !isPortableLocator(document)).map(document => document.id),
      ])
      for (const id of ids) {
        const hot = state.documents[id]
        const cold = archived.get(id)
        const base = hot ?? cold
        if (!base) continue
        try {
          let sidecar
          try { sidecar = await readDocumentManifest(base) } catch {}
          const document = { ...(cold ?? {}), ...(hot ?? {}), ...(sidecar ?? {}) }
          await this.writeArchivedDocument(document)
          if (hot) state.documents[id] = document
          migrated += 1
        } catch (error) {
          failures.push({ id, error: errorText(error) })
        }
      }
    })
    return { migrated, failures }
  }

  /**
   * 对账"资产被劈成两套主名"的论文（D178）。逻辑全在 stem-repair.js，这里只把它接到
   * repository 的读/写面上 —— 启动链与 migratePortableDocuments 并排调用，两者都不该抛。
   */
  async repairSplitStems(logger) {
    return repairSplitStems(this, logger)
  }

  async compact({ hiddenLimit = MAX_HIDDEN_DOCUMENTS, terminalJobLimit = MAX_TERMINAL_JOBS } = {}) {
    return this.update(async state => {
      const attached = attachedDocumentIds(state)
      const hidden = Object.values(state.documents)
        .filter(document => document?.hidden === true && !attached.has(document.id))
        .sort((left, right) => documentRecency(right) - documentRecency(left) || String(left.id).localeCompare(String(right.id)))
      for (const document of hidden) delete document.outlineText
      const evicted = hidden.slice(Math.max(0, hiddenLimit))
      // 🔴 一条坏 id 不能让整次整理失败。`archivePath` 对非 `[a-f0-9]{64}` 的值会抛错，
      // 而整理是启动链里的一环：一旦抛错，它后面的 outline 迁移、scratch 回收、续跑排队任务
      // **全部不执行**（外层只记一行 warn），而已经驱逐的记录也不会回滚。
      // 实测：一条 `legacy-document-1` 就让 204 条 hidden 记录一条都没驱逐。
      // 这里逐个跳过并计数，让其余记录照常整理 —— 坏 id 本来也不可能有归档记录。
      let skippedEvictions = 0
      for (const document of evicted) {
        // 🔴 整理只搬**定位索引**，不重写随 PDF 走的权威清单。
        //
        // 热记录可能是陈旧的：updateMetadata 先把新事实写进 manifest、再提交 state，
        // 提交那一步失败时热记录仍停在旧值。此时若用 writeArchivedDocument，就会拿那份陈旧
        // 记录把 manifest 重写回旧事实 —— 一次本可由权威记录恢复的索引写失败，被固化成事实回退。
        if (!/^[a-f0-9]{64}$/.test(String(document.id))) { skippedEvictions += 1; continue }
        await this.writeArchivedRecord(document)
        delete state.documents[document.id]
      }

      const terminalJobs = Object.values(state.jobs)
        .filter(job => TERMINAL_JOB_STATUSES.has(job?.status))
        .sort((left, right) => jobRecency(right) - jobRecency(left) || String(left.id).localeCompare(String(right.id)))
      for (const job of terminalJobs.slice(Math.max(0, terminalJobLimit))) delete state.jobs[job.id]
      return { archivedDocuments: evicted.length - skippedEvictions, skippedEvictions, removedJobs: Math.max(0, terminalJobs.length - Math.max(0, terminalJobLimit)) }
    })
  }

  /**
   * 读一份状态快照。
   *
   * 🔴 **按文件签名（mtime + ctime + size）缓存解析结果。** `/state` 每 2 秒被轮询一次，
   * 每次重读重解一份 1 MB 级的 state.json，等于把宿主的事件循环按在解析上：实测 203 篇 /
   * 200 条任务的库，readFile 3.5 ms + JSON.parse 2.7 ms，而这两项都随库线性增长。
   *
   * 三条不变量，改这个函数前先读：
   *  - **命中要求签名一致**：落盘走「临时文件 + rename」，每次写都是一个新 inode，mtime/ctime
   *    必然变化；外部宿主（runtime 与状态按 `$DSH_HOME` 共享）的写入同样被试出来。
   *  - **本进程写完立刻作废**：`update()` 成功后清空缓存，绝不靠签名去猜自己刚写的那次。
   *  - **返回的对象是共享的、深冻结的**：调用方只读。要改状态必须走 `update(mutator)`
   *    （它自己会在锁内重新读一份未冻结的副本）。冻结是为了让「顺手改一下快照」当场抛错，
   *    而不是把缓存悄悄改脏 —— 这类错误在别处只会表现成「某个字段一会儿对一会儿不对」。
   *
   * @returns {Promise<object>} 状态对象（只读）。
   */
  async snapshot() {
    await mkdir(this.root, { recursive: true })
    const signature = await stateSignature(this.path)
    if (this.snapshotCache !== undefined && this.snapshotCache.signature === signature) {
      return this.snapshotCache.state
    }
    const state = await readState(this.path, this.initialSettings)
    this.snapshotCache = { signature, state: deepFreeze(state) }
    return this.snapshotCache.state
  }

  async update(mutator, owners = [], options = {}) {
    const operation = this.tail.then(async () => {
      await mkdir(this.root, { recursive: true })
      const lease = await acquireFileLock(this.lockPath)
      try {
        const state = await readState(this.path, this.initialSettings)
        const result = await mutator(state)
        // 提交前自证：锁已经不是自己的时候一个字节都不写。
        // 文档锁先查 —— 它比状态锁活得久，被判死时整段读改写都该作废。
        await documentLease.getStore()?.assertOwned()
        await lease.assertOwned()
        const temporary = join(dirname(this.path), `.state.${process.pid}.${Date.now()}.${temporarySequence()}.tmp`)
        try {
          await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
          await replaceStateFile(temporary, this.path, rename, [lease, documentLease.getStore(), ...owners], { shouldCommit: options?.shouldCommit })
          // 自己刚写的那次不靠签名去猜：签名在 NTFS 上可能有同毫秒撞车的窗口。
          this.snapshotCache = undefined
        } catch (error) {
          // 🔴 写失败必须把临时文件收走：留着它既占空间，也会和下一次同毫秒的写撞同一个名字。
          // 清理本身失败不再抛 —— 原始错误比「清理没成」更值得让调用方看见。
          await rm(temporary, { force: true }).catch(() => {})
          throw error
        }
        return result
      } finally {
        await lease.release()
      }
    })
    this.tail = operation.catch(() => {})
    return operation
  }

  /**
   * Host-start reconciliation for jobs the previous process left behind.
   *
   * A `running` job may already have a parse submitted to MinerU, so it becomes
   * `interrupted` and waits for an explicit retry. A `queued` parse job was never
   * started, so nothing was submitted: it keeps its queue position and is
   * returned as `resumable` for the caller to re-enqueue. Without that, every
   * host restart in the middle of a batch destroys the whole remaining queue,
   * which is what leaves dozens of identical "宿主在解析完成前退出" cards behind.
   * A worker pool (4 in flight by default) plus the MinerU submission throttle
   * both flip `queued` → `running` before any remote call, so a picked-up job
   * that waits for a submission slot still has no attempt record and comes back
   * as `resumable` through the host-exit branch below.
   *
   * Re-enqueueing is idempotent across hosts: {@link PaperRepository} serializes
   * writes, but only the process that flips `queued` → `running` parses, and the
   * other host's attempt for the same id returns without doing anything.
   * 翻译的 queued 也可能正在执行：这里只列候选，调用方要先 claimTranslation，取得租约
   * 再复查状态才能续跑。
   * 解析与翻译任务共用这张表，判定按 {@link jobKindOf} 分开走各自的宿主退出前缀：
   * 两个前缀互不为前缀，所以跨类不会误判——拿解析的前缀去认翻译任务，只会让那条翻译
   * 记录既不被自动重排、又带着"解析中断"的错误文本留在面板上。
   *
   * @returns {Promise<{resumable: string[]}>} queued job ids the caller re-enqueues,
   *   解析与翻译混在一起——由调用方按 kind 各自接回自己的队列。
   */
  async recoverInterruptedJobs() {
    return this.update(state => {
      const resumable = []
      const now = new Date().toISOString()
      // 先结清上一次进程真正开始过的任务:它们可能已经把解析提交给 MinerU,
      // 只能人工重试,不能自动重提。
      for (const job of Object.values(state.jobs)) {
        if (job.status !== 'running') continue
        job.status = 'interrupted'
        job.error = `${hostExitMarkerOf(job)}，该任务已开始但未完成，请手动重试`
        job.updatedAt = now
      }
      for (const job of Object.values(state.jobs)) {
        if (job.status === 'queued') {
          resumable.push(job.id)
          continue
        }
        // 上次宿主退出时被标成中断、却一次都没开始的任务:同样没有提交给 MinerU,
        // 直接接着排队——否则批量添加后一次重启就会留下几十张要逐条点重试的卡片。
        // 带 attempts 的中断说明远端可能已受理,保持人工。
        if (job.status !== 'interrupted' || !interruptedByHostExit(job) || !neverStarted(job)) continue
        job.status = 'queued'
        job.error = ''
        job.updatedAt = now
        resumable.push(job.id)
      }
      return { resumable }
    })
  }
}

export { DEFAULT_SETTINGS }
