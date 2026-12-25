/**
 * 右栏「解析」Tab 的宿主侧：一条**独立**的 PDF → Markdown + images 通路。
 *
 * 用户原话：「一条独立的 PDF 解析路径，这里解析只回写到 PDF 所在路径里 Markdown 和 images，
 * 不执行其他记录和论文库添加」「解析并发等本身要和文献库的解析共用」。
 *
 * 与文献库那条路的差别（刻意，逐条对应用户的裁定）：
 *   - **不复制 PDF**：始终拿磁盘原件解析，所以目标目录就是它的所在目录，不需要任何溯源字段；
 *   - **不建文档记录**：不进 state.json 的 documents、不写 item.json、不改文献库清单；
 *   - **进度自己存**：{@link RECORD_FILE} 一份独立的运行清单，成功即删该条、失败留着可重试；
 *   - **临时产物仍在 runtime 里**：MinerU 解析必须先落盘（`documents/<哈希>/<任务>/<模型>/`），
 *     搬完就删 —— 那是解析中途的工作区，不是缓存。
 *
 * 🔴 并发与额度**与文献库共用**：抢位走 `slots.runSlot`（同一本 `active/maxConcurrent` 账），
 * 提交前走同一个 `slots.limiter`。两处各数各的等于上限翻倍，那正是要避免的事。
 *
 * 🔴 命中库里已有结果时**直接搬运、不重新调 MinerU**（用户裁定）：省一次真金白银的解析。
 * 只在文档记录的 Markdown 真的可读时才算命中；读不到就当没命中，老老实实解析。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rmdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

import { inspectPdf } from './documents.js'
import { materializeMineruResult } from './mineru.js'
import { mirrorMarkdown } from './mirror-export.js'
import { hydrateDocument } from './portable.js'
import { isRateLimitError, RATE_LIMIT_COOLDOWN_MS } from './resolver.js'
import { DEFAULT_SETTINGS } from './storage.js'
import { scratchDocumentDir, scratchJobDir, scratchJobRoot, stemOf } from './store-paths.js'

/**
 * 关闭时等在跑条目收尾的上限（与 `resolver.js` 的 `STOP_GRACE_MS` 同值、同一理由：
 * 关闭不能被一次分钟级的远端解析卡住）。
 */
export const STOP_GRACE_MS = 10 * 1000

/** 运行清单的文件名（放在插件 runtime 根下）。 */
export const RECORD_FILE = 'parse-export.json'
/** 清单 schema 版本：与 state.json 无关，删掉这份文件不损失任何论文。 */
export const RECORD_SCHEMA_VERSION = 1
/** 单批上限：一次点几百个 PDF 既超出现实，也让清单文件无谓地大。 */
export const MAX_ITEMS = 500
/** 界面上最多回看多少条「已导出」。它是内存里的展示窗，不是记录。 */
export const MAX_DONE = 50
/**
 * 清单条目的状态。
 *
 * `pending` 与 `queued` 是**两件事**（用户裁定：面板顶部两个选择按钮 + 一个「开始解析」）：
 *   - `pending`：已加进清单、**还没开跑** —— 用户还有机会在花钱之前复核这一批；
 *   - `queued`：已下令解析，等并发位；
 *   - `running`：正在占位跑；`failed` / `interrupted` 是留在清单里等重试的两种终态。`ready`（成功）**不在这个枚举里**：成功的那条立刻从清单删掉，只进内存态的 `done`（见 {@link MAX_DONE}），不是"落进文件的第六种状态"。少这一项，就在结构上排除了"成功记录被当普通条目写回文件、下次读回来又停在那里"的形态。
 */
export const ITEM_STATUSES = Object.freeze(['pending', 'queued', 'running', 'failed', 'interrupted'])
/** 解析尝试顺序：与文献库那条路同序（vlm 的 Markdown 更好看，pipeline 兜底）。 */
export const PARSE_MODELS = Object.freeze(['vlm', 'pipeline'])
/**
 * 解析超时兜底。**不是第二处默认值**：直接取 storage.js 导出的那份设置默认值，
 * 那边改了就跟着变（与 index.js 传 `DEFAULT_SETTINGS.outlineBudgetBytes` 同一个做法）。
 */
export const DEFAULT_PARSE_TIMEOUT_MS = DEFAULT_SETTINGS.parseTimeoutMs

/** host 退出标记：与 storage.js 的解析任务同款口径（"已开始但未完成，请手动重试"）。 */
const HOST_EXIT_MARKER = '宿主已退出'

function errorText(error) {
  return String(error?.message ?? error).slice(0, 300)
}

function abortError(reason) {
  const err = new Error('独立解析队列已取消')
  err.name = 'AbortError'
  err.code = 'ABORT_ERR'
  if (reason !== undefined) err.cause = reason
  return err
}

async function isFile(path) {
  try { return (await stat(path)).isFile() } catch { return false }
}

function readText(value) {
  return typeof value === 'string' ? value : ''
}

/** 清单条目收口：文件可能被手改过，形状不作保证。坏条目整条丢掉，不留半条。 */
function normalizeItem(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const id = readText(value.id)
  const pdfPath = readText(value.pdfPath)
  if (id === '' || pdfPath === '') return null
  return {
    id,
    pdfPath,
    pdfName: readText(value.pdfName) || basename(pdfPath),
    hash: typeof value.hash === 'string' && /^[a-f0-9]{64}$/.test(value.hash) ? value.hash : '',
    // 坏状态不在这里定性：替坏数据选状态是策略，由调用方（load）决定它算终态还是算待办。
    status: ITEM_STATUSES.includes(value.status) ? value.status : undefined,
    error: readText(value.error),
    markdown: readText(value.markdown),
    createdAt: readText(value.createdAt),
    updatedAt: readText(value.updatedAt),
  }
}

/**
 * 建一个独立解析服务。
 *
 * @param {object} deps
 * @param {string} deps.root 插件 runtime 根
 * @param {object} deps.repository `PaperRepository`（只用来查"库里有没有这篇的结果"）
 * @param {object} deps.slots `PaperResolver`（提供 `runSlot` / `limiter` / `sdkParse` / `sdkConfig` / `maxConcurrent`）
 * @param {{info?: Function, warn?: Function, error?: Function}} [deps.logger]
 * @param {Function} [deps.fetch] 透传给 materializeMineruResult（结果 ZIP 下载）
 * @param {Function} [deps.now] 供测试注入的时钟
 */
export function createParseExport({ root, repository, slots, logger, fetch: fetchImpl, now = () => new Date(), rmImpl = rm } = {}) {
  const file = join(root, RECORD_FILE)
  /** @type {Map<string, object>} 内存里的正本；文件只是它的持久化投影。 */
  const items = new Map()
  /** 正在跑的任务 id。drain 不会被同一篇重复触发，靠它而不是靠状态字。 */
  const inFlight = new Set()
  /**
   * 本次运行里**已经导出成功**的那些（只在内存，不落清单文件）。
   *
   * 用户裁定：「合并成功即删条目」+「成功后保留一行灰字『已导出 → …』直到关窗」。两句合起来
   * 就是：**不留在清单文件里，但留在界面上一轮**。宿主重启即清空 —— 那正是"只在内存里"。
   * 上限只防它无限长（长期开着 → 导过几百篇）。
   */
  const done = []
  let writeChain = Promise.resolve()
  let ready = null
  const idleWaiters = []
  /** 停止中：不再开新条目（{@link stop}）。 */
  let stopping = false
  let closed = false
  /** id -> { controller: AbortController, granted: boolean } */
  const taskControllers = new Map()
  const cancelledIds = new Set()

  /**
   * 串行落盘：清单是"全量重写"的小文件，并发写会互相截断。
   *
   * 🔴 **本次调用方要拿到真实失败**。以前这里把 `writeChain.catch(...)` 直接当返回值，于是
   * `add()` / `remove()` 的 `await persist()` 等到的是一个**已经恢复**的 promise：磁盘写失败也
   * 照样回 `added=1`（实测注入 ENOSPC：接口说加好了，重启后清单是空的）。
   * 尾链本身仍然要能接上下一次写，所以吞掉的只是「尾链上的」那一个分支。
   *
   * @returns {Promise<void>} 写失败时 reject。
   */
  function persist() {
    const payload = JSON.stringify({
      schemaVersion: RECORD_SCHEMA_VERSION,
      items: [...items.values()],
    }, null, 2) + '\n'
    const attempt = writeChain.then(async () => {
      await mkdir(root, { recursive: true })
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(temporary, payload, 'utf8')
      await rename(temporary, file)
    })
    // 尾链吃掉这一笔失败：下一次写照常排队（清单是全量重写，下一笔成功就自愈了）。
    writeChain = attempt.catch(() => {})
    return attempt
  }

  /**
   * 写**用户意图**（加入 / 移除 / 开始 / 重试）。
   *
   * 写不进去就把内存改动还原再抛出去 —— 界面说「已加入」、重启后却是空的，比当场报错坏得多；
   * 而内存与磁盘一旦分叉，之后的每一次全量重写都会把这份分叉落盘。
   *
   * @param {() => void} restore 把这次的内存改动改回去。
   * @param {string} action 写进错误里给用户看。
   */
  async function persistIntent(restore, action) {
    try {
      await persist()
    } catch (error) {
      restore()
      throw new Error(`清单写入失败，${action}没有保存：${errorText(error)}`)
    }
  }

  /** 内部进度写：失败只记一行警告，绝不能把正在跑的解析带崩。 */
  async function persistProgress() {
    try {
      await persist()
    } catch (error) {
      logger?.warn?.(`dsh-paper parse-export: 清单写入失败 ${errorText(error)}`)
    }
  }

  async function load() {
    let parsed
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      // 文件不存在是常态（第一次用）；写得半截或坏了当空清单，不拦着人用。
      if (error?.code !== 'ENOENT') logger?.warn?.(`dsh-paper parse-export: 清单读不出来，按空清单处理 ${errorText(error)}`)
      return
    }
    for (const raw of Array.isArray(parsed?.items) ? parsed.items : []) {
      const item = normalizeItem(raw)
      // 认不出的状态一律按**终态**收：失败行里显示「要重试」，好过按 queued 收下之后在下次启动
      // 退回 pending —— 那会让用户以为还得再点一次火，实际什么都没发生。
      if (item !== null) items.set(item.id, { ...item, status: item.status ?? 'failed' })
    }
  }

  /**
   * 启动对账：上次退出时正在跑的那些既没有结论、也没有可续的现场 → 标中断等人工重试。
   *
   * 与文献库解析任务的差别：
   *   - `pending`（用户加进来还没下令开跑）**原样留着**，重启后仍停在待办 —— 那是用户的意图，
   *     不该替他做决定；
   *   - `queued`（已下令、还没拿到并发位）**也不会自动跑**：见下面的说明；
   *   - `running` 一律判中断 —— 它可能已经把这次的提交花掉了。
   *
   * 🔴 **为什么不自动续跑**：这个面板的每一次动都会**花钱**（提交给 MinerU 按量计费），
   * 而用户点「开始解析」那一下就是他对这一批的授权。宿主重启后替他自动重提，等于在
   * 他没点头时又花一次钱 —— 与"加进来先复核再点火"的形态自相矛盾。所以停下来等他再点一次。
   */
  function reconcile() {
    let changed = false
    // 🔴 这里的 running **只能**是"上个进程留下的"：load() 与 reconcile() 都只在 start() 里跑，
    // 而 start() 是幂等的、且 add()/requeue() 都会先 await 它 —— 所以走到这里时本进程
    // 一个任务都还没起来，不存在"误判正在跑的那条"的窗口（那是靠 add 先 start 消除的，
    // 不是靠这个循环里再加一层 inFlight 判断）。
    for (const item of items.values()) {
      if (item.status === 'queued') {
        // 已经下令但没拿到位的那批：退回待办，重启后由用户再点一次「开始解析」。
        item.status = 'pending'
        item.updatedAt = now().toISOString()
        changed = true
        continue
      }
      if (item.status !== 'running') continue
      item.status = 'interrupted'
      item.error = `${HOST_EXIT_MARKER}，该任务已开始但未完成，请重试`
      item.updatedAt = now().toISOString()
      changed = true
    }
    return changed
  }

  function itemOf(id) {
    return items.get(readText(id)) ?? null
  }

  /**
   * 下令开跑：把 `pending` 的条目改成 `queued` 并推进队列（用户裁定：面板上那一个「开始解析」）。
   *
   * `id` 给了就只开那一条（将来加"单篇开始"时的入口），缺省开全部待办。
   * **已 queued / running 的不动**：重复点开始不会重复提交远端。
   *
   * @param {string} [id]
   * @returns {Promise<{started: number}>}
   */
  async function startRun(id = '') {
    await start()
    if (closed || stopping) throw new Error('独立解析队列已停止')
    const targets = id === ''
      ? [...items.values()].filter(item => item.status === 'pending')
      : [itemOf(id)].filter(item => item !== null && item.status === 'pending')
    const previous = targets.map(item => ({ item, status: item.status, error: item.error, updatedAt: item.updatedAt }))
    for (const item of targets) {
      item.status = 'queued'
      item.error = ''
      item.updatedAt = now().toISOString()
    }
    if (targets.length > 0) {
      await persistIntent(() => {
        for (const entry of previous) {
          entry.item.status = entry.status
          entry.item.error = entry.error
          entry.item.updatedAt = entry.updatedAt
        }
      }, '这次开始')
    }
    drain()
    return { started: targets.length }
  }

  /** 界面要的全量视图。并发口径是**全机**的（与文献库共用同一个池），所以这里只报上限不报占用。 */
  function list() {
    const all = [...items.values()].sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
    return {
      items: all,
      // 本次运行里已经导出的（内存态；宿主重启即空）。界面拿它显示那行灰字。
      done: done.slice(0, MAX_DONE),
      // 🔴 **不再单列一份各状态计数**：`items` 已经把每条的 status 给全了，界面按它自己的
      // 口径去数（「待解析」与「排队」在面板上是两句不同的话）。同一件事实两份表达 = 两处会漂，
      // 而且不在这里的那份没人保证被更新。
      // 与文献库共用的两样资源上限。面板把它渲染成「与文献库共用：同时最多 4 路 · 每分钟
      // 最多 45 次提交」——用户裁定那句「解析并发本身要和文献库共用」的可见处。
      limits: {
        concurrency: Number.isInteger(slots?.maxConcurrent) ? slots.maxConcurrent : 0,
        submissionsPerMinute: Number.isInteger(slots?.limiter?.rate) ? slots.limiter.rate : 0,
      },
    }
  }

  /**
   * 把一个 PDF 加进清单。
   *
   * 同一路径重复添加只刷新名称、不新增行 —— 用户在对话框里手滑点两次不该得到两行。
   *
   * 🔴 **落盘必须 await**：这一条一旦进清单就是用户的意图（"我打算解析这几篇"），
   * 而 `POST /parse-add` 返回之后他随时可能关掉宿主。用 `void persist()` 放走这次写，
   * 关窗/崩溃就会把刚加的那批**静默丢掉** —— 实测复现过（加完立刻重启，清单是空的）。
   *
   * @param {string[]} paths
   * @returns {Promise<{added: object[], skipped: number}>}
   */
  async function add(paths) {
    const added = []
    const renamedItems = []
    let skipped = 0
    // 同一路径改名（同名不同目录）才需要回写；没有任何变化就不写盘。
    let renamed = false
    for (const raw of Array.isArray(paths) ? paths : []) {
      const pdfPath = readText(raw).trim()
      if (pdfPath === '' || !isAbsolute(pdfPath)) { skipped += 1; continue }
      const existing = [...items.values()].find(item => resolve(item.pdfPath) === resolve(pdfPath))
      if (existing !== undefined) {
        // 同路径 PDF 内容可能被覆盖换新版本：清旧 hash 下次重算并持久化（与 pdfName 刷新同一次写）。
        if (existing.pdfName !== basename(pdfPath) || existing.hash !== '') {
          renamedItems.push({ existing, pdfName: existing.pdfName, hash: existing.hash, updatedAt: existing.updatedAt })
          existing.pdfName = basename(pdfPath)
          existing.hash = ''
          existing.updatedAt = now().toISOString()
          renamed = true
        }
        skipped += 1
        continue
      }
      if (items.size >= MAX_ITEMS) { skipped += 1; continue }
      const stamp = now().toISOString()
      const item = {
        id: randomUUID(),
        pdfPath,
        pdfName: basename(pdfPath),
        hash: '',
        // 加进来只是「排进待办」：真开始跑要等用户点「开始解析」。
        status: 'pending',
        error: '',
        markdown: '',
        createdAt: stamp,
        updatedAt: stamp,
      }
      items.set(item.id, item)
      added.push(item)
    }
    if (added.length > 0 || renamed) {
      // 落盘失败就把内存改回原样：接口说「已加入」、重启后却是空的，比当场报错坏得多。
      await persistIntent(() => {
        for (const item of added) items.delete(item.id)
        for (const entry of renamedItems) {
          entry.existing.pdfName = entry.pdfName
          entry.existing.hash = entry.hash
          entry.existing.updatedAt = entry.updatedAt
        }
      }, '这次加入')
    }
    return { added, skipped }
  }

  /**
   * 从清单里移走一条。
   *
   * 与 {@link add} 同理：**落盘要 await**。"我把它撤了"也是用户意图，返回之后关窗就该是撤了的样子。
   */
  async function remove(id) {
    const item = itemOf(id)
    if (item === null) return { removed: false }
    const snapshotItem = structuredClone(item)
    const hashForClean = /^[a-f0-9]{64}$/.test(snapshotItem.hash)
      ? snapshotItem.hash
      : await inspectPdf(snapshotItem.pdfPath).then(i => i.hash).catch(() => '')
    cancelledIds.add(item.id)
    taskControllers.get(item.id)?.controller.abort(abortError('条目已被移除'))
    items.delete(item.id)
    // 先持久化清单删除：persistIntent 失败会回滚并抛错退出，绝不执行任何目录删除。
    await persistIntent(() => { items.set(item.id, item); cancelledIds.delete(item.id) }, '这次移除')
    if (snapshotItem.status !== 'running' && !inFlight.has(id) && hashForClean !== '') {
      await cleanScratch(item.id, hashForClean)
    }
    return { removed: true }
  }

  async function ensureItemHash(item, { persist = false } = {}) {
    if (/^[a-f0-9]{64}$/.test(item.hash)) return item.hash
    const info = await inspectPdf(item.pdfPath)
    item.hash = info.hash
    if (persist) await persistProgress()
    return info.hash
  }

  /** 启动 prune 前批量补齐清单内条目的持久 hash；整批最多写一次清单文件。 */
  async function ensurePersistedHashes() {
    let changed = false
    for (const item of items.values()) {
      if (/^[a-f0-9]{64}$/.test(item.hash)) continue
      const info = await inspectPdf(item.pdfPath).catch(() => null)
      if (info?.hash && item.status !== 'running') { item.hash = info.hash; changed = true }
    }
    if (changed) await persistProgress()
  }

  function scratchKeepDirs() {
    return [...items.values()]
      .filter(it => /^[a-f0-9]{64}$/.test(it.hash))
      .map(it => it.hash + '/' + it.id)
  }

  /** 清掉一次任务的临时目录。它属于本次运行的工作区，成功失败都不留。 */
  async function cleanScratch(itemId, hash) {
    if (typeof hash !== 'string' || hash === '') return
    // 🔴 用 `scratchJobRoot`（三参）而不是 `scratchJobDir`：后者第四参是模型名，
    // 不给就拿 `join(dir, undefined)` 抛 ERR_INVALID_ARG_TYPE —— 而这里要删的正是整层任务目录。
    // 传 runtime 根（不是 documents）：这两个函数内部自己拼 `documents`。
    const base = scratchJobRoot(root, hash, itemId)
    // 🔴 必须带重试：Windows 上刚写完的文件常被 Defender/索引器短暂占住，第一次 rm 会
    // EBUSY/EPERM。这里吞掉异常会留下一个永远没人回收的临时目录 —— 实测就是它让
    // 「解析完 runtime 里不留东西」这条承诺在真机上不成立（测试树的清理正是这么写的）。
    try { await rmImpl(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    // 顺带收掉空壳的哈希目录：只在自己那一层空了时 rmdir（非空会失败，也就不删）。
    // 🔴 **不能用 rm -r 收它**：同一个 PDF 可能正被文献库那条路解析，那一层里还有它的
    // `documents/<哈希>/<别的任务>/`，整个删掉会把对方正在写的输出端掉。
    try { await rmdir(scratchDocumentDir(root, hash)) } catch {}
  }

  /**
   * 库里已经有这一篇的可用结果吗？命中就直接搬运，不重新调 MinerU（用户裁定）。
   *
   * 判据与文献库注入那条路同一套：记录在（热或冷归档）→ hydrate → Markdown 真的可读。
   * 少任何一环都当"没命中"，因为搬运的前提就是那份文件真的在。
   */
  async function libraryResultOf(hash) {
    try {
      const state = await repository.snapshot()
      const raw = state.documents[hash] ?? await repository.archivedDocument(hash)
      if (!raw) return null
      const document = hydrateDocument(raw)
      const markdownPath = readText(document.markdownPath)
      if (markdownPath === '' || !await isFile(markdownPath)) return null
      return { markdownPath }
    } catch (error) {
      logger?.warn?.(`dsh-paper parse-export: 查库内已有结果失败，按未命中处理 ${errorText(error)}`)
      return null
    }
  }

  /** Read parsing options for each document, so saved settings take effect without restarting. */
  async function parseSettingsOf() {
    try {
      return { ...DEFAULT_SETTINGS, ...(await repository.snapshot())?.settings }
    } catch {
      return DEFAULT_SETTINGS
    }
  }

  /**
   * 远端解析一次（vlm 优先、pipeline 兜底），返回 scratch 里的 Markdown 路径。
   *
   * `settings.parseTimeoutMs` 必须给正数：桥接层把它直接交给子进程计时器，0 会让
   * `setTimeout(…, 0)` 立刻杀掉刚起来的 uvx —— 解析还没开始就报"调用超时"。
   * 这里用与文献库同源的设置值（调用方读 `settings.parseTimeoutMs` 传进来），
   * 拿不到就退回与 `DEFAULT_SETTINGS` 相同的 15 分钟。
   */
  async function parseToScratch(item, hash, sdkConfig, settings = DEFAULT_SETTINGS, signal) {
    let markdownPath = ''
    const failures = []
    for (const model of PARSE_MODELS) {
      if (signal?.aborted) throw abortError(signal.reason)
      const outputDir = scratchJobDir(root, hash, item.id, model)
      await mkdir(outputDir, { recursive: true })
      // 提交额度是"打给远端的次数"，与文献库共用同一份闸门（用户裁定）。
      await slots.limiter.acquire(signal)
      try {
        const result = await slots.sdkParse({
          pdfPath: item.pdfPath,
          outputDir,
          model,
          timeoutMs: Number.isInteger(settings.parseTimeoutMs) && settings.parseTimeoutMs > 0 ? settings.parseTimeoutMs : DEFAULT_PARSE_TIMEOUT_MS,
          language: settings.parseLanguage,
          ocr: settings.parseOcr,
          signal,
        }, { config: sdkConfig })
        markdownPath = await materializeMineruResult(result, outputDir, { logger, fetch: fetchImpl })
        break
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw (signal?.aborted ? abortError(signal.reason) : error)
        failures.push(`${model} 失败：${errorText(error)}`)
        // 真限流时让所有提交（含文献库那路）一起冷却，兜底 pipeline 才不会紧跟着撞同一堵墙。
        if (isRateLimitError(error)) {
          slots.limiter.penalize()
          logger?.warn?.(`dsh-paper parse-export: MinerU 限流（429），全部提交冷却 ${RATE_LIMIT_COOLDOWN_MS / 1000}s`)
        }
      }
    }
    if (markdownPath === '') throw new Error(failures.length === 0 ? '解析失败' : failures.join('；'))
    return markdownPath
  }

  /** 处理一篇：先保持 queued 等并发位；拿到位并过取消检查后才置 running。 */
  async function processItem(id) {
    const item = itemOf(id)
    if (item === null) return
    const record = { controller: new AbortController(), granted: false }
    taskControllers.set(id, record)
    let hash = ''
    try {
      const outcome = await slots.runSlot(async () => {
        record.granted = true
        const cur = itemOf(id)
        if (stopping || closed || record.controller.signal.aborted || cancelledIds.has(id) || !cur || cur.status !== 'queued') throw abortError(record.controller.signal.reason)
        // CR-16 强不变量：先算 hash 并与 status:'running' 同一次持久化，严格早于 parseToScratch 创建目录。
        hash = await ensureItemHash(cur, { persist: false })
        cur.status = 'running'
        cur.error = ''
        cur.updatedAt = now().toISOString()
        await persistProgress()
        const reusable = await libraryResultOf(hash)
        // Key 没录入时**不静默**、也不去起一个注定失败的 uvx（与解析 worker 同一句话）：
        // 否则用户看到的是桥接层内部那串看不懂的报错。命中了库内结果就根本不需要远端，
        // 所以这道检查只在真要解析时做。
        let markdownPath = ''
        if (reusable !== null) {
          markdownPath = reusable.markdownPath
        } else {
          const sdkConfig = slots.sdkConfig()
          if (sdkConfig === null) throw new Error('MinerU 未配置：请在「插件 → dsh-paper」详情页录入 MinerU API Key')
          markdownPath = await parseToScratch(cur, hash, sdkConfig, await parseSettingsOf(), record.controller.signal)
        }
        if (closed || record.controller.signal.aborted || cancelledIds.has(id)) throw abortError(record.controller.signal.reason)
        const mirrored = await mirrorMarkdown({
          markdownPath,
          targetRoot: dirname(resolve(cur.pdfPath)),
          stem: stemOf(cur.pdfName),
          now: now(),
        })
        return { completedNormally: true, reused: reusable !== null, markdown: mirrored.markdown }
      }, { signal: record.controller.signal })
      if (outcome?.completedNormally === true && !closed && !cancelledIds.has(id) && itemOf(id) !== null) {
        items.delete(id)
        await persistProgress()
        done.unshift({ id: item.id, pdfPath: item.pdfPath, pdfName: item.pdfName, markdown: outcome.markdown, at: now().toISOString() })
        if (done.length > MAX_DONE) done.length = MAX_DONE
        logger?.info?.(`dsh-paper parse-export: ${item.pdfName} → ${outcome.markdown}${outcome.reused ? '（复用库内结果）' : ''}`)
      }
    } catch (error) {
      const cancelled = closed || cancelledIds.has(id) || error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
      if (cancelled) {
        if (!record.granted && itemOf(id)) itemOf(id).status = 'queued' // 归回 queued 不写盘；磁盘仍是 startRun 持久化的 queued
      } else if (itemOf(id) !== null && !cancelledIds.has(id) && !closed) {
        item.status = 'failed'
        item.error = errorText(error)
        item.updatedAt = now().toISOString()
        await persistProgress()
      }
    } finally {
      // 只清任务局部句柄；inFlight 释放/drain 留在外层 .finally（在 cleanScratch 完整结束之后）
      taskControllers.delete(id)
      cancelledIds.delete(id)
      await cleanScratch(id, hash)
    }
  }

  /** 队列推进：把 queued 的排进并发位。占位的账记在 slots（即 PaperResolver）上。 */
  function drain() {
    // 停止后不再开新条目：保持 queued 留清单，重启由 reconcile 退 pending。
    if (stopping || closed) return
    for (const item of [...items.values()]) {
      if (item.status !== 'queued' || inFlight.has(item.id)) continue
      inFlight.add(item.id)
      void processItem(item.id).catch(error => {
        logger?.error?.(`dsh-paper parse-export: ${error?.stack ?? error}`)
      }).finally(() => {
        inFlight.delete(item.id)
        drain()
        settleIdle()
      })
    }
    settleIdle()
  }

  function settleIdle() {
    if (inFlight.size > 0) return
    const waiters = idleWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  /** 队列排空后才 resolve（测试与关闭流程用它，不用固定 sleep 猜时序）。 */
  function whenIdle() {
    if (inFlight.size === 0) return Promise.resolve()
    return new Promise(resolve => idleWaiters.push(resolve))
  }

  /** 同上，但**最多等 `timeoutMs`**：关闭不能因为一次远端解析把 HMR/禁用卡住。 */
  function idleWithin(timeoutMs) {
    if (inFlight.size === 0) return Promise.resolve(true)
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      timer.unref?.()
      idleWaiters.push(() => { clearTimeout(timer); resolve(true) })
    })
  }

  /**
   * 停止独立解析队列（HMR / 禁用插件时由 dispose 调用）。
   *
   * 与解析池同一套语义（见 `PaperResolver#stop`）：**停新提交 → 等在飞的收尾**。
   * 超时后只 abort 本队列尚未获位（granted=false）的槽位等待者，绝不误伤共享池其它任务；
   * 已获位项的后续 mirror 与清单写由 closed 挡住，未获位磁盘仍 queued 待重启退 pending。
   *
   * @param {{timeoutMs?: number}} [options]
   * @returns {Promise<{drained: boolean}>}
   */
  async function stop({ timeoutMs = STOP_GRACE_MS } = {}) {
    stopping = true
    const drained = await idleWithin(timeoutMs)
    closed = true
    for (const record of taskControllers.values()) {
      if (record.granted === false) record.controller.abort(abortError('独立解析队列已停止'))
    }
    if (!drained && inFlight.size > 0) {
      logger?.warn?.(`dsh-paper parse-export: 停止时还有 ${inFlight.size} 篇未结束，已取消未获位等待，其余进入关闭拦截`)
    }
    return { drained }
  }

  /** 启动：读清单 → 对账 → 续跑 queued。幂等。 */
  function start() {
    ready ??= (async () => {
      await load()
      if (reconcile()) await persistProgress()
      drain()
      return list()
    })()
    return ready
  }

  /** 能重试的两种状态：failed 与 interrupted。**正在跑的绝不能重排** —— 那等于重复提交远端。 */
  const RETRYABLE = new Set(['failed', 'interrupted'])

  /** 把 failed / interrupted 重新排进队列；`id` 缺省时全部重排（用户裁定：每行 + 全部重试）。 */
  async function requeue(id = '') {
    await start()
    if (closed || stopping) throw new Error('独立解析队列已停止')
    const targets = id === ''
      ? [...items.values()].filter(item => RETRYABLE.has(item.status))
      : [itemOf(id)].filter(item => item !== null && RETRYABLE.has(item.status))
    let queued = 0
    const previous = targets.map(item => ({ item, status: item.status, error: item.error, updatedAt: item.updatedAt }))
    for (const item of targets) {
      item.status = 'queued'
      item.error = ''
      item.updatedAt = now().toISOString()
      queued += 1
    }
    if (queued > 0) {
      await persistIntent(() => {
        for (const entry of previous) {
          entry.item.status = entry.status
          entry.item.error = entry.error
          entry.item.updatedAt = entry.updatedAt
        }
      }, '这次重试')
    }
    drain()
    return { queued }
  }

  return {
    start,
    stop,
    list,
    /**
     * 加 PDF。
     *
     * 🔴 **必须先 `await start()`**：清单文件是唯一的持久面，不先读进来就加，等于在"空清单"上
     * 叠加一批新条目 —— 而随后 `start()` 的 load() 会把文件里那批读进来，两边看到的东西不同步。
     * 调用方（路由）本来就该在这之前 start，这里再兜一层是为了让服务自己也是安全的。
     */
    add: async paths => {
      await start()
      // 🔴 **加进来不开跑**：用户要先在清单上复核这一批，再点「开始解析」（见 startRun）。
      return add(paths)
    },
    startRun,
    /** 移走一条（见 remove 的说明：落盘已 await）。 */
    remove: async id => {
      await start()
      return remove(id)
    },
    requeue,
    ensurePersistedHashes,
    scratchKeepDirs,
    whenIdle,
    /** 测试与排障：清单的内存视图。 */
    items,
  }
}
