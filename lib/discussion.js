// lib/discussion.js —— AI 边注的存储与锚点层：读写在 analysis/<主名>.discussion.json。
//
// 只做三件事：把一条「针对某块的提问」原子地落到论文目录旁、把 agent 的回答写回同一条、
// 以及把存好的提问与**当前**块列表对起来。**不碰 UI、不碰 state.json、不碰 manifest** ——
// 用户内容一旦进宿主状态，"把论文目录拷走"就会丢掉全部边注（D21）。
//
// 🔴 锚点是 blockId（定段，由 blocks.js 的稳定规则给出），**不是字符下标**：重译只换译文，
// 块 id 不变，所以边注照旧挂在同一段上；块真的没了也只是标 orphan，绝不删。
//
// 🔴 提问本身**不在这里**：HTTP 面没有写入口，读者把选区与问题经 /select-ask 送进会话，
// 回答由 agent 调 Paper_annotate 写回（P6）。本模块只负责那份边注文件的读、写与锚点对齐。

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { assertReplaceableFile } from './json-store.js'
import { documentPaths, hydrateDocument } from './portable.js'
import { replaceStateFile } from './storage.js'

/** 边注文件后缀：与 portable.js 的 analysis/ 布局同目录、同主名。 */
export const DISCUSSION_SUFFIX = '.discussion.json'

/** 边注文件的 schemaVersion（dsh-paper 自有的持久 JSON 都带，见 D48）。 */
export const DISCUSSION_SCHEMA_VERSION = 1

/** 线程状态。取值就是落盘的值，见 {@link statusOf} 的兜底口径。 */
export const THREAD_PENDING = 'pending'
export const THREAD_ANSWERED = 'answered'

/** 取字符串字段；非字符串（含 null / 数字 / undefined）一律按空串处理，不隐式转换。 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * 幂等键的归一化口径：**去掉首尾空白 + 大小写折叠**。
 *
 * - 首尾空白不影响身份：'  为什么？ ' 与 '为什么？' 是同一条；
 * - 大小写不影响身份：'Why?' 与 'why?' 是同一条（用不依赖 locale 的 toLowerCase）；
 * - 中间空白、标点、换行**不折叠** —— 那属于"用户问了另一个问题"，合并会把两条不同的
 *   提问压成一条，比多出一条更难挽回。
 *
 * 空问题（对整块提问）归一化后是空串，同样参与幂等判定。
 */
function normalizeKey(text) {
  return text.trim().toLowerCase()
}

/** 幂等键：块 + 归一化后的问题。用 NUL 分隔，避免 blockId 里含冒号时与问题串粘连。 */
function threadKey(blockId, question) {
  return stringOf(blockId) + '\u0000' + normalizeKey(stringOf(question))
}

/**
 * 从顶层对象里取出线程数组；不是对象、threads 不是数组，一律当空；数组里的非对象条目跳过。
 * 读侧与写侧共用同一份口径，免得两边对"空文件"的理解分叉。
 */
function threadsOf(payload) {
  const list = Array.isArray(payload?.threads) ? payload.threads : []
  return list.filter(thread => thread !== null && typeof thread === 'object' && !Array.isArray(thread))
}

/** 落盘信封：顶层只留 schemaVersion 与 threads。 */
function envelope(payload) {
  return { schemaVersion: DISCUSSION_SCHEMA_VERSION, threads: threadsOf(payload) }
}

/** blockId → 块在文档里的下标。同一 id 出现两次时认第一个（文档顺序才是块的真实先后）。 */
function blockPositions(blocks) {
  const positions = new Map()
  const list = Array.isArray(blocks) ? blocks : []
  list.forEach((block, position) => {
    const id = stringOf(block?.id)
    if (id !== '' && !positions.has(id)) positions.set(id, position)
  })
  return positions
}

/**
 * 状态收口：落盘值认识就用它，不认识按「有没有回答」推导。
 *
 * 为什么不是"不认识就当 pending"：外部（手改过的文件、更早的版本）只写了 answer 而没写
 * status 时，把一条已回答的线程显示成"待回答"会让用户重复提问，比显示一个能自洽推导的状态更糟。
 */
function statusOf(stored, answer) {
  if (stored === THREAD_PENDING || stored === THREAD_ANSWERED) return stored
  return answer === '' ? THREAD_PENDING : THREAD_ANSWERED
}

/**
 * 一条线程的读取视图：字段收口 + 补 `orphan`。
 *
 * 纯函数的三个出口（{@link appendThread} 命中、{@link answerThread} 写回、
 * {@link resolveThreads} 全量）都经这里，所以"调用方拿到的字段集"不随入口而变。
 *
 * @param {unknown} thread 落盘形态的线程
 * @param {boolean} orphan 锚点是否已不在当前块列表里
 * @returns {object}
 */
function viewOf(thread, orphan = false) {
  const answer = stringOf(thread?.answer)
  return {
    id: stringOf(thread?.id),
    blockId: stringOf(thread?.blockId),
    quote: stringOf(thread?.quote),
    question: stringOf(thread?.question),
    answer,
    status: statusOf(thread?.status, answer),
    createdAt: stringOf(thread?.createdAt),
    answeredAt: stringOf(thread?.answeredAt),
    orphan,
  }
}

/**
 * 从文档记录算出边注文件路径。
 *
 * 🔴 与 `<主名>.md` **同目录同主名**（D127 后该目录是 runtime 的 `library/<documentId>/`），
 * 也与 `<主名>.translation.json` / `<主名>.reader.json` 并排 —— 不需要额外记录
 * "边注在哪"。文档没有 Markdown 路径时返回 `''`（调用方据此报"这篇还不能提问"）。
 *
 * 🔴 必须先 hydrate：state.documents 里的记录是相对形态（路径按 PDF 目录相对存），
 * 直接读 document.markdownPath 只会拿到 undefined，会把一篇明明解析好的论文误判成没有正文。
 *
 * @param {{markdownPath?: string}} document 已 hydrate 或待 hydrate 的文档记录
 * @returns {string}
 */
export function discussionPathOf(document) {
  const paths = documentPaths(hydrateDocument(document))
  const markdownPath = typeof paths?.markdownPath === 'string' ? paths.markdownPath : ''
  if (markdownPath === '') return ''
  const stem = markdownPath.replace(/\.[^./\\]+$/, '')
  return stem + DISCUSSION_SUFFIX
}

/**
 * 读边注文件。文件不存在（ENOENT）、不是 JSON、顶层不是对象（含顶层是数组），一律返回 null
 * —— 与 `readTranslation` / `readReaderStore` 同口径：调用方按"还没有边注"处理，
 * 一次坏读不该让整篇的边注都取不到，更不该抛错。
 *
 * 返回的是**文件里的原样对象**；字段校验交给 {@link resolveThreads}（它容忍缺失与多余字段）。
 *
 * @param {string} path
 * @returns {Promise<object|null>}
 */
export async function readDiscussion(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

/** Mutations must distinguish a missing file from unreadable or invalid user notes. */
export async function readDiscussionForWrite(path) {
  let parsed
  try { parsed = JSON.parse(await readFile(path, 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new Error('边注文件无法读取，已停止写入以保留原数据。', { cause: error })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (parsed.threads !== undefined && !Array.isArray(parsed.threads))
    || (parsed.schemaVersion !== undefined && parsed.schemaVersion !== DISCUSSION_SCHEMA_VERSION)
    || (parsed.threads ?? []).some(thread => !thread || typeof thread !== 'object' || typeof thread.id !== 'string')) {
    throw new Error('边注文件格式无效，已停止写入以保留原数据。')
  }
  return { ...parsed, threads: parsed.threads ?? [] }
}

/**
 * 原子写边注文件：临时文件 + {@link replaceStateFile}（已处理 Windows 上 rename 被占用句柄的
 * 退避重试）。临时名带 pid 与时间戳，并发写不会互相覆盖。
 *
 * 🔴 替换失败时**先删掉临时文件再抛** —— 留下半截 `.tmp` 会在用户的 analysis/ 里越积越多；
 * 此时目标文件仍是上一次的完整内容，没有被改坏。
 *
 * @param {string} path
 * @param {object} payload 顶层对象（只取 `threads`；不是对象或 threads 不是数组时按空写）
 * @param {{replace?: (temporary: string, path: string) => Promise<void>}} [options] 替换实现，测试注入用
 * @returns {Promise<{schemaVersion: number, threads: object[]}>} 实际落盘的内容
 */
let discussionTemporarySequence = 0

export async function writeDiscussion(path, payload, options = {}) {
  const replace = typeof options?.replace === 'function' ? options.replace : replaceStateFile
  const body = envelope(payload)
  await assertReplaceableFile(path, { label: '边注文件', accept: raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('边注文件顶层不是对象')
    if (raw.schemaVersion !== undefined && raw.schemaVersion !== DISCUSSION_SCHEMA_VERSION) throw new Error('边注文件 schemaVersion 不受支持，拒绝覆盖')
    if (raw.threads !== undefined && !Array.isArray(raw.threads)) throw new Error('边注文件 threads 不是数组')
  } })
  await mkdir(dirname(path), { recursive: true })
  discussionTemporarySequence += 1
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + discussionTemporarySequence + '.tmp'
  try {
    await writeFile(temporary, JSON.stringify(body, null, 2), 'utf8')
    await replace(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  return body
}

/**
 * 追加一条提问。**幂等**：同一 `(blockId, 归一化后的问题)` 已存在时原样返回，不产生第二条。
 *
 * 归一化口径见 {@link normalizeKey}（trim + 大小写折叠）。幂等判定只看块与问题，不看 quote ——
 * 同一段上选不同的话问同一个问题，仍然是同一个问题。
 *
 * 不做校验、不抛错：本模块对坏数据的口径一贯是"降级读"，写侧塞进来什么就存什么。
 *
 * @param {unknown} payload {@link readDiscussion} 的产物（可为 null）
 * @param {{blockId?: unknown, quote?: unknown, question?: unknown}} input
 * @returns {{payload: object, added: boolean, thread: object}} added=false 时 payload 是**入参本身**；
 *   两条路径的 thread 都经 {@link viewOf} 收口，字段集一致，调用方不必分支
 */
export function appendThread(payload, input = {}) {
  const blockId = stringOf(input?.blockId)
  const quote = stringOf(input?.quote)
  const question = stringOf(input?.question)
  const threads = threadsOf(payload)
  const key = threadKey(blockId, question)
  const index = threads.findIndex(thread => threadKey(thread.blockId, thread.question) === key)
  // 命中的那条也走同一个收口：调用方拿到的字段集不随"是否命中"而变。
  if (index >= 0) return { payload, added: false, thread: viewOf(threads[index]) }
  const thread = viewOf({
    id: randomUUID(),
    blockId,
    quote,
    question,
    answer: '',
    status: THREAD_PENDING,
    createdAt: new Date().toISOString(),
    answeredAt: '',
  })
  return { payload: { ...envelope(payload), threads: [...threads, thread] }, added: true, thread }
}

/**
 * 写回一条回答。找不到 id 时原样返回（`found: false`），不新建、不抛错。
 *
 * 空回答把状态打回 `pending` 并清掉 `answeredAt` —— 清空回答是"这条还没答"，
 * 不是"答了个空字符串"。
 *
 * @param {unknown} payload {@link readDiscussion} 的产物（可为 null）
 * @param {{id?: unknown, answer?: unknown}} input
 * @returns {{payload: object, found: boolean, thread: object|null}} found=false 时 payload 是**入参本身**
 */
export function answerThread(payload, input = {}) {
  const id = stringOf(input?.id)
  const answer = stringOf(input?.answer)
  const threads = threadsOf(payload)
  const index = threads.findIndex(thread => stringOf(thread.id) === id)
  if (index < 0) return { payload, found: false, thread: null }
  const answered = answer !== ''
  const thread = viewOf({
    ...threads[index],
    answer,
    status: answered ? THREAD_ANSWERED : THREAD_PENDING,
    answeredAt: answered ? new Date().toISOString() : '',
  })
  const next = [...threads]
  next[index] = thread
  return { payload: { ...envelope(payload), threads: next }, found: true, thread }
}

/** Remove exactly one thread by its durable id, preserving all other stored fields. */
export function deleteThread(payload, id) {
  const threads = threadsOf(payload)
  const found = threads.some(thread => thread.id === id)
  return { found, payload: found ? { ...payload, threads: threads.filter(thread => thread.id !== id) } : payload }
}

/** 阅读顺序：先按块在文档里的先后，同块内按写入顺序（落盘顺序）。孤儿排最后。不减法 —— 有序里带 Infinity。 */
function compareOrder(a, b) {
  if (a.position !== b.position) return a.position < b.position ? -1 : 1
  return a.stored - b.stored
}

/**
 * 把存好的线程与**当前**块列表对起来。
 *
 * 纯函数：不碰磁盘、不改入参、不看时钟。排序是**块顺序**（同块内按写入顺序），
 * `blockId` 不在传入块集合里的排最后并标 `orphan: true`。
 *
 * 🔴 孤儿**照样返回**：重解析换了一套块 id、或这篇的块列表没了，都不该让用户的问题消失。
 * 渲染成"这段已不在原文里"由 UI 决定，数据层只负责如实标出来。
 *
 * 容错：顶层不是对象、`threads` 不是数组、条目不是对象，一律按"没有这条"处理；
 * 缺字段、多余字段、字段类型不对，全部降级到默认值而不是抛错 —— 坏一条不该让整篇的边注都读不出来。
 *
 * @param {unknown} payload {@link readDiscussion} 的产物
 * @param {unknown} blocks 当前块列表（blocks.js 的产物）
 * @returns {Array<object>} 每条线程 + `orphan`
 */
export function resolveThreads(payload, blocks) {
  const positions = blockPositions(blocks)
  const entries = threadsOf(payload).map((thread, stored) => {
    const position = positions.get(stringOf(thread.blockId))
    return {
      position: position === undefined ? Number.POSITIVE_INFINITY : position,
      stored,
      entry: viewOf(thread, position === undefined),
    }
  })
  entries.sort(compareOrder)
  return entries.map(item => item.entry)
}
