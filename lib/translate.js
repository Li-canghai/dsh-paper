// lib/translate.js —— 翻译引擎：分批、调用模型、解析回复、写回译文。
//
// 块是**身份单位**，批次是**上下文单位**：默认一个请求携带多个相邻块（含公式前后文），
// 模型逐 id 返回译文。例外是 `plain` 协议（D139）：专用 MT 模型的回复里没有任何标记可对，
// 于是退化成"一块一请求"，对齐由插件自己保证。
//
// 本模块只做"把一批块翻出来"与"把一篇排出来"，顺序执行；并发、暂停、取消、失败重试
// 是上层（T12）的事。页面图渲染通过 deps.renderPages **注入**，本模块不直接依赖渲染器。

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { replaceStateFile } from './storage.js'
import { plainInlineText } from './inline-html.js'
import { buildBatchPrompt, documentReferenceOf, parseBatchReply, parsePlainReply, pendingBlocksOf } from './translate-prompts.js'
import { sameTableShape } from './table-gfm.js'
import { tableBodyOf, translatableTextOf } from './translatable-text.js'

/** 每批最多几页。 */
export const DEFAULT_BATCH_PAGES = 2

/** The local translation provider owns automatic grouping and admission. */
export function isLocalTranslation(model) {
  return model?.provider === 'local-model'
}

/** 每批最多几个块 —— 单页块数可以很多（参考文献页尤其），页数限制挡不住它。 */
export const DEFAULT_MAX_BLOCKS_PER_BATCH = 40
/** 单请求最多几张图。vision token 成本随图数线性上升，不是字节上限的问题。 */
export const DEFAULT_IMAGES_PER_BATCH = 4
/** 页面图交给模型的宽度变体（UI 取 1200 的高清变体，见 page-image.js）。 */
export const DEFAULT_PAGE_IMAGE_WIDTH = 896
/** 畸形回复的重试次数（不含首次）。0 = 不重试，只试一次。 */
export const DEFAULT_RETRIES = 2
/** 译文文件的 schemaVersion（dsh-paper 自有的持久 JSON 都带，见 D39/D48）。 */
export const TRANSLATION_SCHEMA_VERSION = 1

/** 块原文的 sha256 —— 译文是否过期靠它判，不靠时间戳。纯函数，入参不改。 */
export function sourceHashOf(block) {
  // 🔴 哈希的是**送出去的文本**（`translatableTextOf`），不是 sourceText：
  // 表格块的正文在 html 里，只哈希 caption 的话「表体改了」判不出来，旧译文会永远留着。
  return createHash('sha256').update(translatableTextOf(block), 'utf8').digest('hex')
}

function positiveInt(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`翻译的 ${name} 必须是正整数`)
  return number
}

/**
 * 允许 0 的整数。`retries: 0` 是"不重试，只试一次"，`imagesPerBatch: 0` 是"这一批不要图" ——
 * 两者都是合法配置，用正整数校验会把它们误判成错误输入。
 */
function nonNegativeInt(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`翻译的 ${name} 必须是非负整数`)
  return number
}

/**
 * 有界并发地跑一串任务，结果与输入**同序**。
 *
 * 🔴 整篇翻译的批次必须是并发的：队列的并发数是**跨文档**的（taskId 是 documentId），
 * 一篇论文只占一个队列位 —— 串行跑 20 个批次就是 20 倍等待（实测单批 22–35 秒）。
 * 首个抛错让整次调用 reject（与串行时的语义一致）；已经在跑的批次自然跑完，由调用方 abort。
 *
 * @param {unknown[]} items
 * @param {number} limit 并发上限（≥1）
 * @param {(item: unknown, index: number) => Promise<unknown>} worker
 * @returns {Promise<unknown[]>} 与 items 同序的结果
 */
async function mapLimit(items, limit, worker) {
  const list = Array.isArray(items) ? items : []
  const results = new Array(list.length)
  if (list.length === 0) return results
  let next = 0
  const size = Math.max(1, Math.min(limit, list.length))
  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= list.length) return
      results[index] = await worker(list[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * 一批原文的**字符预算**。
 *
 * 提示词装不下就会被硬截断（translate-prompts 的 USER_LIMIT = 60000，其中还有 id 标签与
 * 拼接开销），而被截断的请求等于只译了一半原文 —— 模型照样给出一份看起来完整的译文。
 * 排批阶段先按这个预算切，正常论文根本走不到截断那条兜底路径；单个块本身就超预算时它会
 * 独占一批，由 attemptBatch 明确拒绝（不能只译半段）。
 */
export const MAX_BATCH_CHARS = 48000

/**
 * 排批：按页聚簇，每批不超过 `batchPages` 页、不超过 `maxBlocksPerBatch` 个块，
 * 且原文合计不超过 `maxChars` 字符。
 *
 * 没有 `page` 的块（content_list 降级、或上游给不出页码）**归入一个 pages: [] 的特殊批次**，
 * 不丢 —— 它们照样是读者要看的内容。空 sourceText 的块不进批（没东西可译）。
 *
 * 纯函数：幂等、不修改入参。
 *
 * @param {unknown} blocks
 * @param {{batchPages?: number, maxBlocksPerBatch?: number, maxChars?: number, splitTables?: boolean}} [options]
 * @returns {Array<{pages: number[], blockIds: string[]}>}
 */
export function planBatches(blocks, options = {}) {
  const batchPages = positiveInt(options.batchPages, DEFAULT_BATCH_PAGES, 'batchPages')
  const maxBlocksPerBatch = positiveInt(options.maxBlocksPerBatch, DEFAULT_MAX_BLOCKS_PER_BATCH, 'maxBlocksPerBatch')
  const maxChars = positiveInt(options.maxChars, MAX_BATCH_CHARS, 'maxChars')
  const batches = []
  if (!Array.isArray(blocks)) return batches

  // 只保留"有 id 且 sourceText 非空"的块，并保持输入顺序。
  const paginated = []
  const unpaginated = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (typeof block.id !== 'string' || block.id === '') continue
    if (translatableTextOf(block).trim() === '') continue
    if (Number.isSafeInteger(block.page) && block.page > 0) paginated.push(block)
    else unpaginated.push(block)
  }

  const byPage = new Map()
  for (const block of paginated) {
    if (!byPage.has(block.page)) byPage.set(block.page, [])
    byPage.get(block.page).push(block)
  }
  const pages = [...byPage.keys()].sort((left, right) => left - right)
  for (let index = 0; index < pages.length; index += batchPages) {
    // 一个页组里的块可能超过上限（单页几十个参考文献条目），再按块数切。
    const group = pages.slice(index, index + batchPages).flatMap(page => byPage.get(page))
    for (const counted of withinCharBudget(group, maxBlocksPerBatch, maxChars, options.splitTables)) {
      batches.push({
        pages: [...new Set(counted.map(block => block.page))].sort((left, right) => left - right),
        blockIds: counted.map(block => block.id),
      })
    }
  }
  for (const counted of withinCharBudget(unpaginated, maxBlocksPerBatch, maxChars, options.splitTables)) {
    batches.push({ pages: [], blockIds: counted.map(block => block.id) })
  }
  return batches
}

/**
 * 按**块数**与**字符预算**两条上限切一批块。
 *
 * 单块自己就超预算时让它独占一批（不丢、不拆）—— 拆块的代价是译文要在片段边界上重组，
 * 那属于另一层的能力；这里只保证「发出去的原文就是整块」，装不下由调用方明确拒绝。
 *
 * @param {object[]} blocks 已过滤过的块（有 id、原文非空）。
 * @param {number} maxBlocks 一批最多几个块。
 * @param {number} maxChars 一批原文合计最多多少字符。
 * @param {boolean} [splitTables] 表格单独翻译，避免多行正文混进逐行协议。
 * @returns {object[][]}
 */
function withinCharBudget(blocks, maxBlocks, maxChars, splitTables = false) {
  const groups = []
  let current = []
  let size = 0
  for (const block of blocks) {
    // 与 buildUser 同一口径：送出去的是折掉行内标签的纯文本，长度按它算才准。
    if (splitTables && tableBodyOf(block)) {
      if (current.length) groups.push(current)
      groups.push([block])
      current = []
      size = 0
      continue
    }
    const cost = sourceTextOf(block).length + 1
    if (current.length > 0 && (current.length >= maxBlocks || size + cost > maxChars)) {
      groups.push(current)
      current = []
      size = 0
    }
    current.push(block)
    size += cost
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/**
 * 翻译范围选择：从一篇块里挑出**这一轮要处理**的那部分，其余带上跳过原因。
 *
 * 与排批（{@link planBatches}）分工不同：这里决定"译不译"，排批决定"怎么分批"。
 * 三种模式：`all`（整篇）、`body`（只译正文，剔参考文献与附录）、`pages`（只译指定页区间）。
 */

/** 附录起始标题的三种写法（大小写不敏感）：`Appendix A` / `附录 A` / `A. Appendix`。 */
const APPENDIX_PATTERNS = [
  /^\s*(appendix|appendices)\b/i,
  /^\s*(附\s*录)/,
  /^\s*[A-D]\.\s*(appendix|附加|附录)/i,
]

/** 认得的范围模式；给别的值（含缺省）一律按 `all` 处理 —— 宁可多译，也别让一个拼错的值把整篇译空。 */
const SCOPE_MODES = ['all', 'body', 'pages']

function isObject(value) {
  return value !== null && typeof value === 'object'
}

/** 块的非空 id，取不到就是空串（调用方据此判"缺 id"）。 */
function blockIdOf(block) {
  return isObject(block) && typeof block.id === 'string' && block.id !== '' ? block.id : ''
}

/** 送去翻译的文本：与提示词、待译判定、源哈希**同一口径**（含表格正文）。 */
function sourceTextOf(block) {
  return translatableTextOf(block)
}

/** 允许缺省的正整数：缺省、非数字、非正数一律 null，调用方据此退回"不过滤"。不抛错。 */
function positiveIntOrNull(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

/**
 * 这个块是不是**附录的起始标题**。只认 heading —— 参考文献块（type 是 references）
 * 里出现 "Appendix" 不算，正文段落里提到附录也不算。非法入参返回 false，不抛错。
 *
 * @param {unknown} block
 * @returns {boolean}
 */
export function isAppendixHeading(block) {
  if (!isObject(block) || block.type !== 'heading') return false
  const text = sourceTextOf(block)
  return APPENDIX_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * 挑出本轮要翻译的块。规则**顺序执行**，每个块只归入一边；`selected` 与 `skipped`
 * 都保持输入顺序，且**不改入参**（纯函数、幂等）。
 *
 * `pages` 模式：`pageFrom` / `pageTo` 任缺省或非正整数时**不按页过滤**（视为全选），
 * 但没有 `page` 的块仍要记一条 `块没有页码` —— 不能静默吞掉。范围成立时没有 `page` 的块
 * 一般圈不进来，按 `不在页码范围 N-M 内` 跳过。
 *
 * `all` 模式（含 mode 缺省或给了不认识的值）：除了缺 id 与空原文，其余全进 `selected`。
 *
 * `body` 模式：`references` 块，以及第一个附录标题（含它自己）之后的所有块，都不算正文。
 *
 * @param {unknown} blocks
 * @param {{mode?: string, pageFrom?: number, pageTo?: number}} [options]
 * @returns {{selected: object[], skipped: Array<{id: string, reason: string}>}}
 */
export function selectScope(blocks, options = {}) {
  const result = { selected: [], skipped: [] }
  if (!Array.isArray(blocks)) return result

  const requested = isObject(options) ? options.mode : undefined
  const mode = SCOPE_MODES.includes(requested) ? requested : 'all'
  const pageFrom = positiveIntOrNull(isObject(options) ? options.pageFrom : undefined)
  const pageTo = positiveIntOrNull(isObject(options) ? options.pageTo : undefined)
  const hasPageRange = pageFrom !== null && pageTo !== null
  // 附录起点只找一次；找到之后（含起点自己）的块都随它一起被剔出正文。
  const appendixAt = mode === 'body' ? blocks.findIndex(block => isAppendixHeading(block)) : -1

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]
    if (blockIdOf(block) === '') {
      result.skipped.push({ id: '', reason: '块缺少 id' })
      continue
    }
    if (sourceTextOf(block).trim() === '') {
      result.skipped.push({ id: block.id, reason: '译文块没有原文' })
      continue
    }
    if (mode === 'pages') {
      const page = block.page
      if (hasPageRange) {
        if (!(Number.isSafeInteger(page) && page >= pageFrom && page <= pageTo)) {
          result.skipped.push({ id: block.id, reason: `不在页码范围 ${pageFrom}-${pageTo} 内` })
          continue
        }
      } else if (!(Number.isSafeInteger(page) && page > 0)) {
        // 范围不成立时不按页过滤，但"这块没有页码"必须记下来
        result.skipped.push({ id: block.id, reason: '块没有页码' })
        continue
      }
      result.selected.push(block)
      continue
    }
    if (mode === 'body') {
      if (block.type === 'references') {
        result.skipped.push({ id: block.id, reason: '参考文献不计入正文' })
        continue
      }
      if (appendixAt >= 0 && index >= appendixAt) {
        result.skipped.push({ id: block.id, reason: '附录不计入正文' })
        continue
      }
      result.selected.push(block)
      continue
    }
    result.selected.push(block)
  }
  return result
}

/**
 * 增量模式要译哪些块（返回 id，保持输入顺序）。
 *
 * 口径**比 {@link translateDocument} 默认的 sourceHash 更保守**：只要 `existing[id].zh`
 * 是非空字符串就不再重译，**哪怕原文已经变了**。它换来的是"只补没译过的块"这种快而稳的补译，
 * 代价是原文改动过、译文已过期的那部分不会被它刷新（那要走全译）。
 *
 * 纯函数：不改入参、幂等；`existing` 不是对象、`blocks` 不是数组都按"还没有译文"处理，不抛错。
 *
 * @param {unknown} blocks
 * @param {unknown} existing
 * @returns {string[]}
 */
/** 表格块连续结构不符后的终态原因：保留原文，不再自动重排（用户裁定 2026-10-26）。 */
export const TABLE_SKIPPED_REASON = '表格结构与原文不一致，保留原文表格'

export function pendingForIncremental(blocks, existing) {
  const pending = []
  if (!Array.isArray(blocks)) return pending
  const lookup = isObject(existing) ? existing : {}
  for (const block of blocks) {
    const id = blockIdOf(block)
    if (id === '') continue
    if (sourceTextOf(block).trim() === '') continue
    const previous = lookup[id]
    if (isObject(previous) && typeof previous.zh === 'string' && previous.zh !== '') continue
    // 表格块已判终态（结构对不上、保留原文）：不再自动重排 —— 否则每次「一键翻译」或
    // 「重试失败」都会再撞同一张表，用户看到的就是"点了没反应"。整篇重译（translateAll）
    // 不走这里，换了更强的模型仍可覆盖。
    if (isObject(previous) && previous.status === 'skipped' && previous.error === TABLE_SKIPPED_REASON) continue
    // 旧记录可能**没有 error 字段**（漏写 error 那条缺陷留下的，实测 Gemma 2 / DeepSeek-V2 各有一两条）。
    // 只认严格相等的话这些块会永远重排、永远撞同一张表 —— 正是用户看到的「总有块反复出现」。
    // 「是表格 + 原文没变过」足以确认它就是当初被判掉的那一块：结构校验是确定性的，
    // 同一张表重试必然同样失败；换了表会换 sourceHash，那时确实该重新试。
    if (isObject(previous) && previous.status === 'skipped' && previous.error === undefined
      && isObject(block) && block.type === 'table' && previous.sourceHash === sourceHashOf(block)) continue
    pending.push(id)
  }
  return pending
}

/** 从 batch / deps 里取本批的块对象。 */
function blocksOfBatch(batch, deps) {
  if (Array.isArray(batch?.blocks)) return batch.blocks
  const lookup = deps?.blocksById
  if (lookup === undefined || lookup === null) return []
  const get = typeof lookup.get === 'function' ? id => lookup.get(id) : id => lookup[id]
  return (Array.isArray(batch?.blockIds) ? batch.blockIds : []).map(get).filter(block => block !== undefined && block !== null)
}

function warn(logger, message) {
  logger?.warn?.(message)
}

/**
 * 渲染本批的页面图。任何失败都只记一行警告并退回纯文本 —— 没有页面图是降级，
 * 让整篇翻译失败才是事故。
 */
async function renderImages(batch, deps) {
  const pages = Array.isArray(batch?.pages) ? batch.pages : []
  if (typeof deps?.renderPages !== 'function' || pages.length === 0) return []
  try {
    const result = await deps.renderPages({ pages, width: deps.pageImageWidth })
    return (Array.isArray(result?.images) ? result.images : []).filter(image => image && image.data instanceof Uint8Array)
  } catch (error) {
    warn(deps?.logger, `dsh-paper translate: 第 ${pages.join(',')} 页页面图渲染失败，本批退回纯文本：${error?.message ?? error}`)
    return []
  }
}

/**
 * 把模型的原始回复折成一行诊断，附在失败原因后面。
 *
 * 🔴 只说「解析不出数组」等于什么都没说：用户看到的是一次「点一下就完成」，
 * 下次要能一眼分出**模型什么都没返回**、**返回的不是 JSON**、**被输出上限截断**三种情况 ——
 * 它们的修法完全不同（换模型 / 改提示词契约 / 抬 maxTokens）。
 *
 * @param {unknown} raw 本次尝试收到的全部文本增量。
 * @param {string} finish 终止原因 kind（stop / max-tokens / …），未知时为空串。
 * @returns {string} 单行诊断，绝不进译文。
 */
function replyDigest(raw, finish) {
  const text = typeof raw === 'string' ? raw : ''
  const trimmed = text.trim()
  const head = trimmed === '' ? '模型没有返回任何文本' : `模型返回 ${text.length} 字符`
  const reason = finish === '' || finish === 'stop' ? '' : `，终止原因 ${finish}`
  const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 120)
  return snippet === '' ? `${head}${reason}` : `${head}${reason}：${snippet}`
}

// 只在短锁下发起操作，不等待模型响应。
// prepareCall 和 stream（含迭代器的第一次 next）都在每次重试时重新校验。
async function startOwned(deps, operation) {
  if (!deps.lease) {
    await deps.assertOwned?.()
    return operation()
  }
  // 在启动操作之前就观察它的结果。模型请求与短锁释放各自有错误通道；
  // 不能把网络等待带入短锁，也不能在解锁期间丢失一个立即拒绝的请求。
  const response = Promise.withResolvers()
  const [, value] = await Promise.all([
    deps.lease.withOwnership(() => { response.resolve(operation()) }),
    response.promise,
  ])
  return value
}

/**
 * 发一次请求并解析回复。`preparedCall` 每次都要重新准备 —— 宿主的一次性句柄二次派发会抛
 * INVALID_PREPARED_CALL，所以重试路径不能复用它。
 *
 * @returns {{translations: Array<{id: string, zh: string}>, detail: string, malformed: boolean, missing: string[]}|null}
 */
async function attemptBatch(batch, deps, acquireImages, messages) {
  const model = deps.model ?? {}
  // 推理强度（D216）：设置里钉了档位才带 —— 不带时宿主把模型自己声明的默认档并进
  // prepared.config，与这次改动之前逐字节一致。
  const reasoningEffort = typeof model.reasoningEffort === 'string' && model.reasoningEffort !== '' ? model.reasoningEffort : undefined
  const prepared = await startOwned(deps, () => deps.llm.prepareCall({
    provider: model.provider,
    model: model.model,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    maxTokens: deps.maxTokens,
    temperature: deps.temperature,
  }, deps.signal))
  if (!prepared.config) throw new TypeError('dsh-paper: missing prepared.config')
  // 会话 id 只有线路用得着（opencode-go 用它发 `x-opencode-session`，网关据此选路与复用
  // prompt 缓存），但它不属于 LlmCallConfig，所以不参与下面的逐字段比较。
  const sessionId = typeof deps.sessionId === 'string' ? deps.sessionId : ''

  // 🔴 只有模型**明确声明**接受图像时才附图。inputModalities 为 undefined 是"能力未知"，
  // 乐观假设会在运行期换来一次必然失败的请求；保守假设只损失一次图像上下文（决策 D66）。
  const supportsImages = Array.isArray(prepared.inputModalities) && prepared.inputModalities.includes('image')
  // glossary 是**用户维护的术语表片段**（glossary.js 的 buildGlossaryBlock 产物）。
  // 缺省 undefined 时 buildBatchPrompt 产出的 system 与加这个功能之前逐字节一致。
  const text = buildBatchPrompt({ blocks: messages.blocks, targetLanguage: deps.targetLanguage, glossary: deps.glossary, protocol: deps.protocol, previousContext: deps.previousContext, compact: deps.compact })
  // 🔴 提示词被截断 = 原文没有全部发送。这种请求**根本不发**：模型会照收到的前半段给一份
  // 看起来完整的译文，而 sourceHash 是按完整原块算的 —— 于是半段译文被当成完整且未过期存下来，
  // 后半段永远没人译（实测 61000 字符的块，模型只收到前 60012 字符，末尾标记收不到）。
  // 明确失败交给上层：重试（同样的输入还是会超，除非换了模型/上限）与「保留旧完整译文」都已有路径。
  if (text.truncated === true) {
    const sizes = messages.blocks.map(block => ({ id: block?.id ?? '', size: sourceTextOf(block).length }))
    const biggest = sizes.slice().sort((left, right) => right.size - left.size)[0]
    return {
      translations: [],
      detail: `本批原文超出单次请求上限（${
        sizes.reduce((sum, item) => sum + item.size, 0)} 字符，最大一块 ${biggest.id} 有 ${biggest.size} 字符），已拒绝发送：只译半段会被当成完整译文存下来`,
      malformed: true,
      missing: [...batch.blockIds],
      usage: undefined,
    }
  }
  const content = [{ type: 'text', text: text.user }]
  // 图**在这之后**才去取：能力不支持视觉时连附件都不该写（渲染与落盘都是有代价的副作用）。
  const imageRefs = supportsImages ? await acquireImages() : []
  for (const ref of imageRefs) content.push({ type: 'image', attachment: ref })
  // 派发沿用宿主补齐默认档位和输出上限的原始配置，满足 callConfigEquals 的逐字段比较。
  const request = {
    ...prepared.config,
    messages: [{ role: 'user', content }],
    system: text.system,
    signal: deps.signal,
    ...(sessionId === '' ? {} : { sessionId }),
  }

  let raw = ''
  // 终止原因要留住：`max-tokens` 意味着回复被输出上限截断（推理型模型可能把额度全花在推理上、
  // 一个 text-delta 都不发），这与「模型答非所问」是两种故障，修法也不同。
  let finish = ''
  // 宿主在终止 finish 之前发一次 { type: 'usage', usage }（packages/llm/llm/src/types.ts:458）。
  // 以前这里直接把它丢掉，于是翻译的 token 用量全库无从统计（T24）。只收不发，不改变任何控制流：
  // 没有 usage 的适配器照常跑，failed / malformed 分支也照常返回（用量随返回值一起带走）。
  let usage
  const failure = await startOwned(deps, async () => {
    for await (const chunk of prepared.stream(request)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
      else if (chunk?.type === 'usage') {
        if (usage === undefined && chunk.usage) deps.onMeter?.(chunk.usage)
        usage = chunk.usage
      }
      else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        return { translations: [], detail: chunk.reason.failure?.message ?? '模型调用失败', malformed: true, missing: [...batch.blockIds], usage }
      } else if (chunk?.type === 'finish') finish = typeof chunk.reason?.kind === 'string' ? chunk.reason.kind : ''
    }
  })
  if (failure) return failure
  // 🔴 先判**完整性**，再接受内容：`max-tokens` 意味着回复被输出上限截断。plain 档下它照样
  // 是一个合法字符串，lines / json 也常常解析得出来 —— 于是半截译文被当成完整译文存下来
  // （实测：终止原因明确是 max-tokens、正文只有半句，结果仍是 translated:1 / status:ok）。
  // 终止原因为空（适配器不发 finish）时不作判断，保持与加这条规则之前一致。
  if (finish !== '' && finish !== 'stop') {
    // max-tokens 与其余终止原因分开说：这一条几乎总是**模型没在答**（或块太长），
    // 而不是网络或额度问题 —— 实测（本地 Hy-MT3，6000 字符的单块）它会把预算全花在
    // 续写与复述上，吐回 28 770 字符（原文的 4.8 倍）后才被截断，这一个块空跑 65 秒。
    // 用户看到「终止原因 length」不知道下一步做什么，这里直接把可操作的两条写出来。
    const hint = finish === 'length' || finish === 'max-tokens'
      ? '；模型把输出预算用光了：多半是它在复述或续写而不是作答。把设置页的「范围」改成「前 N 页」缩小单批原文，或换一个更守格式的模型'
      : ''
    return {
      translations: [],
      detail: `回复没有正常结束（终止原因 ${finish}），不收取被截断的译文${hint}；${replyDigest(raw, finish)}`,
      malformed: true,
      missing: [...batch.blockIds],
      usage,
    }
  }
  // 协议决定解析器：plain 的回复就是译文本身（没有 id 可对），lines / json 都走带 id 的那条。
  const parsed = deps.protocol === 'plain' ? parsePlainReply(raw, batch.blockIds) : parseBatchReply(raw, batch.blockIds)
  if (parsed.malformed) parsed.detail = `${parsed.detail}；${replyDigest(raw, finish)}`
  return { ...parsed, imagesAttached: imageRefs.length, usage }
}

/**
 * 翻译一批。返回的 `translations` 只含**确实解析出来且 id 在期望列表里**的项 ——
 * 畸形回复一律重试，重试仍失败就报错，**绝不写入半截或猜测的译文**。
 *
 * 并发/暂停/取消由上层驱动；这里是一次同步的批次执行。
 *
 * @param {{pages?: number[], blockIds: string[], blocks?: object[]}} batch
 * @param {object} deps
 * @returns {Promise<{translations: Array<{id: string, zh: string}>, images: number, attempts: number, error?: string}>}
 */
/** 默认的等待实现；测试用 `deps.wait` 注入，避免真的睡几秒。 */
const defaultWait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 限流退避的起点与上限（毫秒）。第一次 4s、第二次 8s，最多 30s。 */
const RATE_LIMIT_BASE_MS = 4000
const RATE_LIMIT_MAX_MS = 30000

/**
 * 这个错误是不是**限流**（429 / RPM / too many requests / 频控）。
 *
 * 宿主适配器给的错误没有结构化 code，只能看文本 —— 实测样本：
 * `429: {"message":"The request rate exceeds the current model RPM limit 60. Please reduce the request frequency…"}`。
 * 识别它的意义不在分类，而在**决定要不要等**：见 translateBatch 里的退避。
 */
function isRateLimited(error) {
  const text = String(error?.message ?? error ?? '')
  return /\b429\b|rate[ _-]?limit|RPM limit|too many requests|reduce the request frequency/i.test(text)
}

/**
 * 这个错误是不是**账户级**的（额度耗尽 / 未授权 / 无权访问）—— 重发多少次都是同一个结果。
 *
 * 与限流的分工：限流（429）等一等有用；账户级错误只能换模型或充值，等多久都一样。
 * 实测样本（腾讯 hy-mt2-pro 免费额度耗尽，2026-11-01）：同一批 46 篇、每篇每批重试 3 次，
 * 撞的全是同一个 `402: {"type":"permission_error","code":"401008",…}`，界面上就是「0/46 不动」。
 */
function isAccountError(error) {
  const text = String(error?.message ?? error ?? '')
  if (/\b(401|402|403)\b/.test(text)) return true
  return /permission_error|insufficient_quota|unauthorized|invalid[ _-]?api[ _-]?key|insufficient[ _-]?balance/i.test(text)
}

/**
 * 限流后该等多久：优先用错误自带的 `retryAfterMs`（有的适配器会带），否则按次数指数退避。
 *
 * 为什么必须等：服务端按**分钟窗口**计 RPM，立刻重发的请求必然还在同一个窗口里 ——
 * 实测三次重试全部撞在同一个 60 RPM 窗口上，于是 14 篇论文直接进了「需手动重试」。
 */
function rateLimitDelayMs(attempt, error) {
  const hinted = Number(error?.retryAfterMs)
  if (Number.isFinite(hinted) && hinted > 0) return Math.min(Math.round(hinted), RATE_LIMIT_MAX_MS)
  return Math.min(RATE_LIMIT_BASE_MS * 2 ** Math.max(0, attempt - 1), RATE_LIMIT_MAX_MS)
}

export async function translateBatch(batch, deps = {}) {
  const blocks = blocksOfBatch(batch, deps)
  const retries = nonNegativeInt(deps.retries, DEFAULT_RETRIES, 'retries')
  const imagesPerBatch = nonNegativeInt(deps.imagesPerBatch, DEFAULT_IMAGES_PER_BATCH, 'imagesPerBatch')
  const pageImageWidth = positiveInt(deps.pageImageWidth, DEFAULT_PAGE_IMAGE_WIDTH, 'pageImageWidth')

  // 页面图是**惰性**的：只有模型确实要图时才渲染并写附件存储。渲染与落盘都是有代价的
  // 副作用，模型看不到图时不该付。整段只做一次（重试复用同一批 ref），失败只降级不抛。
  let imagesAcquired = false
  let imageRefs = []
  const acquireImages = async () => {
    if (imagesAcquired) return imageRefs
    imagesAcquired = true
    const rendered = await renderImages(batch, { ...deps, pageImageWidth })
    const picked = rendered.slice(0, imagesPerBatch)
    if (rendered.length > picked.length) {
      warn(deps.logger, `dsh-paper translate: 本批渲染了 ${rendered.length} 页，单请求上限 ${imagesPerBatch} 张，只带前 ${picked.length} 张`)
    }
    if (picked.length === 0) return imageRefs
    if (typeof deps.attachments?.saveImages !== 'function') {
      warn(deps.logger, 'dsh-paper translate: 没有附件服务，本批退回纯文本')
      return imageRefs
    }
    try {
      imageRefs = await deps.attachments.saveImages(picked.map(image => ({
        data: image.data,
        mediaType: 'image/webp',
        name: `page-${image.page}.webp`,
      })))
    } catch (error) {
      warn(deps.logger, `dsh-paper translate: 页面图存附件失败，本批退回纯文本：${error?.message ?? error}`)
      imageRefs = []
    }
    return imageRefs
  }

  const all = blocks.length > 0 ? blocks : (Array.isArray(batch?.blockIds) ? batch.blockIds.map(id => ({ id, sourceText: id })) : [])
  const order = all.map(block => block.id)
  const byId = new Map(all.map(block => [block.id, block]))
  // 🔴 **只重发还缺的那些块**，而不是整批重发。实测（本地 hy-mt2 1.8B，40 块/批、4 并发）里
  // 局部缺行的批次占多数：整批重发一次要 ~70 秒、还要再赌一次 40 行全对；而缺的那几行单独发
  // 只要 1–3 秒、命中率也高得多（输出越短越不容易跑偏）。契约不变：一次 translateBatch 要么
  // 交出**全部**块的译文，要么报错 —— 中途收到的译文先存在这里，最后一次性交付。
  const pending = new Map(byId)
  const collected = new Map()
  /** 译文结构对不上原文的表格块（重试仍不行就进错误信息，便于定位是哪一张表）。 */
  const tableMismatch = new Set()
  let attempts = 0
  let lastDetail = ''
  let lastMissing = [...order]
  let images = 0
  // 一次批次最多 retry 次，每次都真的发了请求 —— 用量按**调用次数**累加，
  // 只留最后一次会把重试花的 token 从账本里抹掉（那正是最该看见的部分）。
  // 🔴 用加法而不是覆盖：这里统计的是"这个批次一共花了多少"，不是"最后一次花了多少"。
  let usage
  while (attempts <= retries && pending.size > 0) {
    attempts += 1
    const target = [...pending.values()]
    const single = target.length === 1 && isLocalTranslation(deps.model)
    const compact = single && !tableBodyOf(target[0]) && attempts === 1
    // Only shorten the first output reservation for English-to-Chinese prose. A retry
    // uses the full instructions and the engine's normal output ceiling.
    const source = compact ? sourceTextOf(target[0]) : ''
    const short = compact && retries > 0 && (deps.targetLanguage ?? 'zh') === 'zh' && source.length < 768
      && /[a-z]/i.test(source) && !/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(source)
    const maxTokens = deps.maxTokens ?? (short ? Math.max(128, Math.ceil(source.length * 0.65)) : undefined)
    const request = { blocks: target }
    let parsed = null
    try {
      // 🔴 全局并发闸门（D157）：一次 attemptBatch = **一次模型请求**，许可在这里取、请求结束
      // 就还。闸门**不在更外层**（整批 / 整篇 / 队列）——那样一来重试这类额外请求就逃出了计数，
      // 而它们同样打给模型提供方。
      //
      // 为什么需要它：队列的并发按 documentId 分流（一篇占一个位），单篇内又各有自己的批次并发。
      // 两层相乘 = 并发数 × 论文数，与本设置"同时几个请求"的含义不符，也正是本地推理服务
      // 被压垮、回复被截断成畸形 JSON 的直接原因。
      const send = () => attemptBatch({ ...batch, blockIds: target.map(block => block.id), blocks: target },
        { ...deps, pageImageWidth, compact, maxTokens, protocol: single ? 'plain' : deps.protocol }, acquireImages, request)
      parsed = deps.gate === undefined ? await send() : await deps.gate.run(send)
    } catch (error) {
      if (deps.signal?.aborted || error?.code === 'LEASE_LOST') throw error
      lastDetail = String(error?.message ?? error)
      // 🔴 账户级错误**不重试**：额度耗尽 / 未授权时，重发几次都是同一个 402，只会让整批任务
      // 在界面上停在「0/N」，用户等到最后才知道全都没可能成功。原因里直接给下一步。
      if (!isRateLimited(error) && isAccountError(error)) {
        lastDetail += '；这是模型账户的额度或权限问题，重试不会成功：请在设置页换一个模型，或为该模型开通额度'
        break
      }
      // 🔴 限流必须**等**再重试（见 rateLimitDelayMs 的实测说明）。等待期间用户取消就直接收手，
      // 不能在取消后又发一次请求 —— 那笔钱不该花。
      if (attempts <= retries && isRateLimited(error)) {
        const waitMs = rateLimitDelayMs(attempts, error)
        warn(deps.logger, `dsh-paper translate: 触发限流，${waitMs} ms 后重试（第 ${attempts} 次）`)
        await (typeof deps.wait === 'function' ? deps.wait : defaultWait)(waitMs)
        if (deps.signal?.aborted) throw error
      }
      continue
    }
    if (parsed === null) continue
    usage = addUsage(usage, parsed.usage)
    images = Math.max(images, parsed.imagesAttached ?? 0)
    for (const item of parsed.translations) {
      if (!pending.has(item.id)) continue
      // 🔴 表格译文的**结构校验**：行列数、每行格数、数字多重集必须与原文一致。
      // 表格可以翻，数值不可以变 —— 而模型把 0.8 写成 0.9、把一整行吞掉时，除了这里
      // 没有任何别的信号能发现（论文表格的价值全在这些数与对应关系上）。
      // 对不上就当这块没译好：留在 pending 里重试，重试完仍不行就整批报失败，绝不入库。
      const body = tableBodyOf(byId.get(item.id))
      if (body !== '' && !sameTableShape(body, item.zh)) {
        tableMismatch.add(item.id)
        continue
      }
      collected.set(item.id, item.zh)
      pending.delete(item.id)
    }
    if (pending.size === 0) {
      return { translations: order.filter(id => collected.has(id)).map(id => ({ id, zh: collected.get(id) })), images, attempts, usage }
    }
    lastDetail = tableMismatch.size > 0
      ? `表格结构与原文不一致（行列数或数值被改动）：${[...tableMismatch].join(', ')}`
      : parsed.malformed ? parsed.detail : `缺少 id：${[...pending.keys()].join(', ')}`
    lastMissing = [...pending.keys()]
  }
  // 表格块连续对不上：不再重试，也不再让整批失败 —— 保留原文表格，记 skipped + 原因。
  // 依据（用户裁定 2026-10-26）：版面框与几十个数字的大表模型基本过不去，卡在这里等于整篇
  // 永远翻不完；"不写不合格译文"这条不受影响（skipped 的 zh 仍然不写新值）。
  const tableSkipped = order.filter(id => tableMismatch.has(id) && !collected.has(id))
  if (tableSkipped.length > 0) {
    return {
      translations: order.filter(id => collected.has(id)).map(id => ({ id, zh: collected.get(id) })),
      skipped: tableSkipped.map(id => ({ id, reason: TABLE_SKIPPED_REASON })),
      images,
      attempts,
      usage,
    }
  }
  return {
    translations: [],
    images,
    attempts,
    usage,
    // 限流失败要给**可操作**的下一步：光说「429」用户不知道该怎么办。
    error: `翻译批次失败（尝试 ${attempts} 次）：${lastDetail || '未知原因'}${lastMissing.length > 0 ? `；仍缺 ${lastMissing.length} 个块` : ''}${isRateLimited(lastDetail) ? '；这是模型提供方的限流（RPM），稍后点「重试失败」或把设置页的并发调低再试' : ''}`,
  }
}

/**
 * 把两次调用的用量相加。**只用于同一批次的多次尝试之间**，不是账本口径 ——
 * 账本的幂等键是 jobId（见 lib/usage.js 的 mergeUsage），它按"同一次调用只记一次"去重；
 * 而这里要的恰恰是"这个批次一共发了 N 次请求、合起来花了多少"。
 *
 * 字段口径与宿主 TokenUsage 一致（不相交计数）：totalTokens 缺一个就按各项之和补，
 * 两边都缺则退回 input + output（绝不让一个 undefined 传染成 NaN）。
 * 任一入参不是对象就返回另一个 —— 没有 usage 的适配器（返回 undefined）不会把账算成 NaN。
 */
export function addUsage(left, right) {
  const a = left && typeof left === 'object' ? left : null
  const b = right && typeof right === 'object' ? right : null
  if (a === null) return b ?? undefined
  if (b === null) return a
  const sum = (x, y) => (Number.isFinite(x) ? x : 0) + (Number.isFinite(y) ? y : 0)
  const inputTokens = sum(a.inputTokens, b.inputTokens)
  const outputTokens = sum(a.outputTokens, b.outputTokens)
  const cacheReadTokens = sum(a.cacheReadTokens, b.cacheReadTokens)
  const cacheWriteTokens = sum(a.cacheWriteTokens, b.cacheWriteTokens)
  const reasoningTokens = sum(a.reasoningTokens, b.reasoningTokens)
  const declared = sum(a.totalTokens, b.totalTokens)
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: declared > 0 ? declared : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  }
}

function revisionFor(previous, translated) {
  const base = Number.isSafeInteger(previous?.revision) && previous.revision > 0 ? previous.revision : 0
  return translated ? base + 1 : (base > 0 ? base : 1)
}

/**
 * 跳过分支要**原样搬走**的只有 error 一个字段。
 *
 * 🔴 它是**状态**不是附注：{@link pendingForIncremental} 靠 `previous.error === TABLE_SKIPPED_REASON`
 * 认出「这张表已判终态、别再试了」。跳过分支重写记录时漏掉它，下一轮就认不出终态，
 * 重新排上、撞同一张表、再花一次模型请求 —— 每次「一键翻译」转一圈，永远不会停。
 *
 * 值必须在场才写入：undefined / 非字符串一律不产出键，免得凭空给记录添一个空 error。
 */
function previousErrorOf(previous) {
  return isObject(previous) && typeof previous.error === 'string' && previous.error !== '' ? { error: previous.error } : {}
}

/**
 * 翻译一整篇。**增量**：`existing` 里 sourceHash 与当前块一致的译文直接跳过，不重发请求；
 * `translateAll` 为真时全部重译。
 *
 * `incremental`（默认 false）是**另一档更保守的增量**：只处理 {@link pendingForIncremental}
 * 挑出来的块（没 id、没原文、或已有非空译文都不译），**哪怕原文变了也不重译**。
 * 🔴 它给不出"译文是否过期"的答案，要刷新过期译文仍得走全译。
 *
 * 🔴 `incremental` 与 `translateAll` 同时为真时**以 `translateAll` 为准**（全译）——
 * "全译"是二者的并集，这条优先级让"删掉 incremental 就能强制重译"始终成立。
 *
 * 🔴 结果与输入块**一一对应、无孤儿**：id 集合与顺序都跟 `input.blocks` 一致，
 * 空 sourceText 的块与跳过/失败的块同样出现在结果里（带各自的 status）。
 *
 * @param {{blocks?: object[], targetLanguage?: string, existing?: object, batchPages?: number, maxBlocksPerBatch?: number, translateAll?: boolean, incremental?: boolean, protocol?: 'json'|'lines'}} input
 * @param {object} deps 见 {@link translateBatch}
 * @returns {Promise<{blocks: object[], stats: object}>}
 */
export async function translateDocument(input = {}, deps = {}) {
  const source = Array.isArray(input.blocks) ? input.blocks : []
  const existing = input.existing !== null && typeof input.existing === 'object' ? input.existing : {}
  const translateAll = input.translateAll === true
  const incremental = input.incremental === true
  const model = deps.model ?? {}
  // incremental 与 translateAll 同时为真 → translateAll 赢（见上面的注释）：
  // 让 incremental 只在"不打算全译"时收窄范围，两种意图不打架。
  const pendingIds = incremental && !translateAll
    ? new Set(pendingForIncremental(source, input.existing))
    : null

  const results = new Map()
  const toTranslate = []
  for (const block of source) {
    if (block === null || typeof block !== 'object' || typeof block.id !== 'string' || block.id === '') continue
    const sourceHash = sourceHashOf(block)
    const previous = existing[block.id]
    const empty = translatableTextOf(block).trim() === ''
    if (pendingIds !== null && !pendingIds.has(block.id)) {
      // 🔴 error 必须跟着走：表格块的终态判据是 previous.error === TABLE_SKIPPED_REASON
      // （见 pendingForIncremental）。这里把它丢了，下一轮就认不出终态、重新排上，
      // 于是每次「一键翻译」都撞同一张表、再花一次模型请求，永远转圈（实测的死循环）。
      results.set(block.id, { id: block.id, zh: typeof previous?.zh === 'string' ? previous.zh : '', sourceHash: previous?.sourceHash, model: previous?.model ?? model, revision: revisionFor(previous, false), status: 'skipped', ...previousErrorOf(previous) })
      continue
    }
    if (!empty && !translateAll && previous?.sourceHash === sourceHash && typeof previous.zh === 'string' && previous.zh !== '') {
      results.set(block.id, { id: block.id, zh: previous.zh, sourceHash, model: previous.model ?? model, revision: revisionFor(previous, false), status: 'skipped' })
      continue
    }
    if (empty) {
      results.set(block.id, { id: block.id, zh: typeof previous?.zh === 'string' ? previous.zh : '', sourceHash: previous?.sourceHash ?? sourceHash, model: previous?.model ?? model, revision: revisionFor(previous, false), status: 'skipped', ...previousErrorOf(previous) })
      continue
    }
    toTranslate.push(block)
  }

  const local = isLocalTranslation(model)
  // A distinct task signal scopes slot reuse to this invocation, even if the caller
  // shares a cancellation signal across documents. No model names enter routing.
  const signal = local ? AbortSignal.any(deps.signal ? [deps.signal] : []) : deps.signal
  const plan = planBatches(toTranslate, {
    batchPages: input.batchPages,
    maxBlocksPerBatch: local || input.protocol === 'plain' ? 1 : input.maxBlocksPerBatch,
  })
  const byId = new Map(toTranslate.map(block => [block.id, block]))
  // 整篇的标题与摘要：模型每批只看得到一小段，给一份背景能稳住术语与文体（D140）。
  const reference = documentReferenceOf(source)
  let images = 0
  // 各批次的 token 用量累加成整篇的一次调用记账（T24）。onUsage 由上层注入（见 translate-task.js）：
  // 本模块不认识账本，也不碰磁盘 —— 与页面图渲染走 deps.renderPages 注入是同一分工。
  // 返回的批次携带的是**这一批全部尝试之和**，这里只需逐批相加。
  let usage
  // This bounds the local submission window. The engine admits work by actual KV cost.
  function collect(batch, outcome) {
    images += outcome.images
    const translated = new Map(outcome.translations.map(item => [item.id, item.zh]))
    for (const id of batch.blockIds) {
      const block = byId.get(id)
      const sourceHash = sourceHashOf(block)
      const previous = existing[id]
      const zh = translated.get(id)
      if (typeof zh === 'string') {
        results.set(id, { id, zh, sourceHash, model, revision: revisionFor(previous, true), status: 'ok' })
        continue
      }
      const tableSkip = (Array.isArray(outcome.skipped) ? outcome.skipped : [])
        .find(item => item !== null && typeof item === 'object' && item.id === id)
      if (tableSkip !== undefined) {
        // 表格块保留原文：zh 沿用旧值（没有旧值就是空串），整篇照常算完成。
        results.set(id, {
          id,
          zh: typeof previous?.zh === 'string' ? previous.zh : '',
          sourceHash: typeof previous?.zh === 'string' && previous.zh !== '' ? previous.sourceHash : sourceHash,
          model: previous?.model ?? model,
          revision: revisionFor(previous, false),
          status: 'skipped',
          error: typeof tableSkip.reason === 'string' && tableSkip.reason !== '' ? tableSkip.reason : TABLE_SKIPPED_REASON,
        })
        continue
      }
      results.set(id, {
        id,
        zh: typeof previous?.zh === 'string' ? previous.zh : '',
        sourceHash: typeof previous?.zh === 'string' && previous.zh !== '' ? previous.sourceHash : sourceHash,
        model: previous?.model ?? model,
        revision: revisionFor(previous, false),
        status: 'failed',
        error: outcome.error ?? '本批没有返回该块的译文',
      })
    }
  }
  let failure
  try {
    await mapLimit(plan, local && !deps.onBatch ? 32 : positiveInt(deps.concurrency, 1, 'concurrency'), async (batch, index) => {
      // Drain already dispatched workers before the durable job releases its store.
      if (failure) return
      try {
        const outcome = await translateBatch(
          { ...batch, blocks: batch.blockIds.map(id => byId.get(id)).filter(Boolean) },
          {
            ...deps,
            blocksById: byId,
            targetLanguage: input.targetLanguage,
            glossary: input.glossary,
            signal,
            protocol: local ? 'plain' : input.protocol,
            // The local engine accounts for both slots and tokens across all papers.
            gate: local && !deps.onBatch ? undefined : deps.gate,
            // 参考段（标题 + 摘要）只给模型当背景，明确不翻译（D140）。一次算好、每个批次都用同一份。
            previousContext: reference,
          },
        )
        // 🔴 用量**每批回来就累加**，不等到全部跑完再汇总。
        // `mapLimit` 在任一 worker 抛出时整个 Promise 立刻 reject，末尾那段汇总根本不会执行 ——
        // 而此刻已经发出（甚至已经计费）的批次就一笔都记不上。实测：3 次请求、前两次各带
        // 1500 token，账本记 0，用户看到的是「花掉的钱没记上」。
        // 这里不会交错：JS 单线程，`await` 的续体之间没有真正的并行。
        usage = addUsage(usage, outcome.usage)
        collect(batch, outcome)
        if (deps.onBatch) await deps.onBatch(batch.blockIds.map(id => results.get(id)), index, outcome.attempts)
      } catch (error) {
        if (!deps.onBatch) throw error
        failure ??= error
        deps.onStop?.()
      }
    })
  } finally {
    // 成功、取消、抛错三条路都要记账 —— 记的是已经花掉的量。
    if (usage !== undefined && typeof deps.onUsage === 'function') {
      // 记账是**副作用**，绝不让它影响翻译结果：账本写不进去（磁盘满、被占用、权限）时
      // 整篇翻译照常返回，只记一行警告 —— 用户要的是译文，账是附属品。
      // 放在 finally 里同理：记账失败不能把真正的翻译异常替换掉。
      try {
        await deps.onUsage(usage, { batches: plan.length, model })
      } catch (error) {
        warn(deps.logger, `dsh-paper translate: 用量记账失败，本篇译文不受影响：${error?.message ?? error}`)
      }
    }
  }
  if (failure) throw failure

  // 结果按输入顺序输出，保证与 input.blocks 一一对应；没有进 any 批的块（空 sourceText 之外
  // 只可能是入参本身不合法）也要占位，绝不静默丢掉一个块。
  const out = []
  const counts = { requested: source.length, translated: 0, skipped: 0, failed: 0 }
  for (const block of source) {
    const id = block !== null && typeof block === 'object' ? block.id : undefined
    const entry = typeof id === 'string' ? results.get(id) : undefined
    if (entry === undefined) {
      out.push({ id: typeof id === 'string' ? id : '', zh: '', sourceHash: sourceHashOf(block), model, revision: 1, status: 'skipped', ...previousErrorOf(existing[typeof id === 'string' ? id : '']) })
      counts.skipped += 1
      continue
    }
    if (entry.status === 'ok') counts.translated += 1
    else if (entry.status === 'failed') counts.failed += 1
    else counts.skipped += 1
    out.push(entry)
  }
  return { blocks: out, stats: { ...counts, batches: plan.length, images } }
}

/**
 * 读译文文件。文件不存在、不是 JSON、顶层不是对象，一律返回 null —— 调用方据此按"还没翻译"
 * 处理，而不是把一次坏读变成整篇不可用。
 *
 * @param {string} path
 * @returns {Promise<{schemaVersion?: number, blocks?: object[], stats?: object}|null>}
 */
export async function readTranslation(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/**
 * 原子写译文文件：临时文件 + {@link replaceStateFile}（已处理 Windows 上 rename 被占用句柄的
 * 退避重试）。临时名带 pid 与时间戳，并发写不会互相覆盖。
 *
 * @param {string} path
 * @param {object} payload
 */
/** 见 library.js 的 temporarySequence：同毫秒并发的写必须有**独占的**临时名，否则 rename ENOENT。 */
let translateTemporarySequence = 0

export async function writeTranslation(path, payload, lease) {
  const body = { schemaVersion: TRANSLATION_SCHEMA_VERSION, ...payload }
  // 不再 mkdir：目录若已被 purge 删除，writeFile 直接 ENOENT，绝不重建已删论文的目录
  // 序号见 library.js 的 temporarySequence：只用 pid + 毫秒会让同毫秒的并发写撞名 → rename ENOENT。
  translateTemporarySequence += 1
  const temporary = `${path}.${process.pid}.${Date.now()}.${translateTemporarySequence}.tmp`
  await writeFile(temporary, JSON.stringify(body, null, 2), 'utf8')
  await replaceStateFile(temporary, path, undefined, [lease])
  return body
}
