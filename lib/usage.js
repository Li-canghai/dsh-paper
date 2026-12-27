// lib/usage.js —— 模型调用的 token 用量账本：落盘、幂等并入与汇总
//
// 只做数据层的三件事：
//   1. 把每一次调用的用量记进 <runtimeDir>/usage.json（临时文件 + 原子替换）；
//   2. 并入时按 jobId 幂等 —— 同一次调用被并入两次只算一次；
//   3. 按文档与时间汇总。
//
// 🔴 计数口径完全照搬宿主 TokenUsage 的**不相交**约定（见 toUsage 的注释）：缺 totalTokens 时
// 的推导是 input + output + cacheRead + cacheWrite，不是 input + output。
//
// 采集点在翻译管线里（translate.js 消费宿主 stream 的 usage chunk），所以本模块**不认识宿主类型**，
// 只收普通对象，也不 import 任何 @deepseek-ai/* 包 —— 这样它能在宿主之外单独跑测试。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { replaceStateFile } from './storage.js'

/** 账本文件名。所在目录由调用方注入（见 usagePathOf），本模块不读环境变量猜路径。 */
export const USAGE_FILE_NAME = 'usage.json'

/** 账本 schema 版本。 */
export const USAGE_SCHEMA_VERSION = 1

/**
 * 缺 jobId 时的兜底幂等键前缀。
 *
 * jobId 是这次调用的身份，正常管线里不会缺；真缺了也不能把记录丢掉（那是漏记），
 * 于是退一步用**记录内容的指纹**当键 —— 逐字段相同的两条匿名记录极可能是一次重放。
 * 代价写在明处：两次真正独立、又恰好逐字段同值的匿名调用会被合成一条。
 */
const ANONYMOUS_PREFIX = 'anon:'

// 同一毫秒内的两次写入会撞出同一个临时文件名：第一个 rename 已经把临时文件搬走，
// 第二个就会以 ENOENT 失败。计数器让进程内永远撞不上 —— 与 glossary.js / mineru-config.js 同一处取舍。
let temporarySequence = 0

/**
 * 合法计数：有限且为正的数字。负数、-0、NaN、±Infinity、字符串数字、null、undefined、对象
 * 一律读作 0 —— 账本是统计用途，一条坏记录不该让整条记录（乃至整次写入）失败。
 */
function countOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** 可用的文本字段：非空字符串原样保留，其余（含纯空白）读作空串。 */
function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : ''
}

/**
 * 时间戳归一化：可解析的 ISO 串 / 毫秒数 / Date → 毫秒数；其余返回 undefined。
 *
 * 只用来比较（summarizeUsage 的 since），不决定落盘形状 —— 落盘的是 toTimestampText 的 ISO 串。
 */
function timestampOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  if (value instanceof Date) {
    const parsed = value.getTime()
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** 落盘用的时间文本：一律规范成 UTC ISO 串（number / Date 也接受），不可解析则空串。 */
function toTimestampText(value) {
  const parsed = timestampOf(value)
  return parsed === undefined ? '' : new Date(parsed).toISOString()
}

/**
 * 把一次调用的 usage 归一化成落盘形状（六个字段，缺一不可）。
 *
 * 🔴 计数字段**不相交**（宿主 TokenUsage 的 JSDoc 原文：inputTokens 是未命中缓存的输入，
 * 缓存输入另记在 cacheReadTokens / cacheWriteTokens，计费输入 = 三者之和）。所以缺 totalTokens
 * 时的推导是 input + output + cacheRead + cacheWrite —— 写成 input + output 会系统性少算缓存命中的
 * 那一大块，而长文翻译里缓存命中恰恰是输入的大头。
 *
 * reasoningTokens 不参与推导：它属于输出侧的子集，加进去就是双计。
 *
 * 显式给了正数 totalTokens 就以它为准，不校验它与各项之和是否相等 —— 那是 provider 自己的口径，
 * 账本只负责如实记录（也因此"推导"只在它缺失/不可用时兜底）。
 */
export function toUsage(value) {
  const usage = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const inputTokens = countOf(usage.inputTokens)
  const outputTokens = countOf(usage.outputTokens)
  const cacheReadTokens = countOf(usage.cacheReadTokens)
  const cacheWriteTokens = countOf(usage.cacheWriteTokens)
  const reasoningTokens = countOf(usage.reasoningTokens)
  const declared = countOf(usage.totalTokens)
  const totalTokens = declared > 0 ? declared : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
  return { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }
}

/**
 * 一条记录归一化；返回 null 表示它连身份都取不到（非对象）。
 *
 * fallbackId 是它在 records 表里的键：手工编辑过的文件可能把身份写在键上而没写进值，
 * 那种情况下认键不认空值。
 */
function toRecord(value, fallbackId = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return {
    jobId: textOf(value.jobId) || textOf(fallbackId),
    documentId: textOf(value.documentId),
    provider: textOf(value.provider),
    model: textOf(value.model),
    usage: toUsage(value.usage),
    at: toTimestampText(value.at),
  }
}

/**
 * 记录在 records 表里的键。有 jobId 就用它（幂等键），没有才退回内容指纹。
 *
 * 指纹取归一化后的 documentId / provider / model / usage —— 形状由 toUsage 的字面量固定，
 * 因此同一条记录每次算出来的指纹逐字节一致。
 */
function keyOf(record) {
  if (record.jobId !== '') return record.jobId
  return ANONYMOUS_PREFIX + JSON.stringify([record.documentId, record.provider, record.model, record.usage])
}

/** 账本归一化。非对象入参（null / 数组 / 字符串 / undefined）一律当空账本。 */
function normalizeStore(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const version = Number.isInteger(source.version) && source.version > 0 ? source.version : USAGE_SCHEMA_VERSION
  const raw = source.records && typeof source.records === 'object' && !Array.isArray(source.records) ? source.records : {}
  const records = {}
  for (const [key, entry] of Object.entries(raw)) {
    const record = toRecord(entry, key)
    if (record) records[keyOf(record)] = record
  }
  return { version, records }
}

/** 空账本。读盘降级与坏入参共用同一份形状，调用方不必再判 undefined。 */
export function emptyUsage() {
  return { version: USAGE_SCHEMA_VERSION, records: {} }
}

/** 账本文件的位置。runtimeRoot 由调用方注入（测试里指到临时目录）。 */
export function usagePathOf(runtimeRoot) {
  return join(runtimeRoot, USAGE_FILE_NAME)
}

/**
 * 读回账本；任何"读不出来"的情形都当作空账本返回，绝不抛错。
 *
 * 调用方是每次翻译都要跑的路径，而文件在用户手边（可能被删、被同步工具写坏、被手工编辑成
 * 数组或字符串）。这里抛错就是整篇翻译挂掉，而不是"这次没有账"。读出来的记录同样过一遍归一化：
 * 坏条目丢掉、计数归零、身份从键上补齐。
 *
 * @param {string} path
 * @returns {Promise<{version: number, records: Record<string, object>}>}
 */
export async function readUsage(path) {
  let value
  try {
    value = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    // ENOENT（还没记过账）、权限、非法 JSON、把目录当文件读（EISDIR）走同一条路：空账本。
    return emptyUsage()
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return emptyUsage()
  return normalizeStore(value)
}

/**
 * 写账本：临时文件 + replaceStateFile（与 lib/storage.js 的 state.json 同一口径，含 Windows 上
 * rename 被占用句柄时的 EPERM/EBUSY/EACCES 退避重试）。临时名带 pid、时间戳与进程内序号，
 * 并发写不会互相覆盖。
 *
 * 落盘前过一遍归一化：文件里永远只有合法记录，一条坏记录不会被每一次读盘带进汇总。
 *
 * @param {string} path
 * @param {unknown} value
 * @returns {Promise<{version: number, records: Record<string, object>}>} 实际落盘的内容
 */
export async function writeUsage(path, value, leases = []) {
  const body = normalizeStore(value)
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  temporarySequence += 1
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + temporarySequence + '.tmp'
  await writeFile(temporary, JSON.stringify(body, null, 2) + '\n', 'utf8')
  await replaceStateFile(temporary, path, undefined, leases)
  return body
}

/**
 * 把一次调用的用量并入账本，返回**新**账本（纯函数：不改入参，也不碰磁盘）。
 *
 * 🔴 jobId 是幂等键，同一个 jobId 只留一条记录、**不累加**：
 * 采集点重试（写盘失败重跑、事件重放）会把同一条记录并入两次，累加就会把一次调用记成两次；
 * 覆盖天然幂等，重放多少次结果都一样。若同一 jobId 真的带来了两次不同的计量，那是同一次调用
 * 路径上更晚的一次观测，取后到的 —— 把它俩相加才是真正的双计（"同一次调用被观测两遍"）。
 * 真正独立的两次调用在采集点就有不同的 jobId，因此不靠这里区分。
 *
 * 缺 jobId 时退回内容指纹（见 keyOf 的注释）。
 *
 * at 缺省取当前时间：账本要按时间过滤，而 record 的冻结形状里没有时间字段，只能由这里补。
 * 显式传 at（测试、补录历史）时不碰时钟。
 *
 * @param {unknown} store
 * @param {unknown} record {{jobId, documentId, provider, model, usage, at?}}
 */
export function mergeUsage(store, record) {
  const current = normalizeStore(store)
  const merged = toRecord(record)
  if (!merged) return current
  const entry = merged.at === '' ? { ...merged, at: new Date().toISOString() } : merged
  return { ...current, records: { ...current.records, [keyOf(entry)]: entry } }
}

/**
 * 删掉某篇论文的全部用量记录，返回**新**账本（纯函数：不改入参，也不碰磁盘）。
 *
 * 🔴 **永久删除要连账本一起清**：记录里带着 documentId，留着就是对一篇已经不存在的论文的
 * 残留引用 —— 而且没有任何会清理它的路径（账本按 jobId 键控、无上限）。用户从回收站
 * 彻底删除一篇后，「这一篇还花了多少 token」就不该再答得出来。
 *
 * 返回 `{ store, removed }`：removed 是删掉的记录条数，供调用方记账。
 *
 * @param {unknown} store
 * @param {unknown} documentId
 */
export function dropUsageForDocument(store, documentId) {
  const current = normalizeStore(store)
  const id = textOf(documentId)
  if (id === '') return { store: current, removed: 0 }
  const records = {}
  let removed = 0
  for (const [key, record] of Object.entries(current.records)) {
    if (record.documentId === id) { removed += 1; continue }
    records[key] = record
  }
  return { store: { ...current, records }, removed }
}

/**
 * 汇总账本。filter 可选：{ documentId?, since? }。
 *
 * - documentId：只算该文档的记录（严格相等；给了空串/非字符串等于没给）；
 * - since：时间下界，**闭区间**（at >= since），接受 ISO 串、毫秒数或 Date；
 * - 两者可同时给。
 *
 * 给了 since 却解析不出来时当作没给 —— 账本是统计用途，宁可多报，也不要因为一个坏参数
 * 静默把记录全筛没。反过来，**记录自己的 at 坏掉**时按"太早"处理（不冒充当期数据），
 * 只有带 since 的汇总会这样；不带 since 时它照常计入。
 *
 * 只返回四个字段。cache / reasoning 已经折进 totalTokens（见 toUsage），不单独拆出：
 * 宿主 TokenUsage 的原始明细仍然逐条留在 records 里，需要时直接读记录。
 *
 * @param {unknown} store
 * @param {{documentId?: unknown, since?: unknown}} [filter]
 * @returns {{inputTokens: number, outputTokens: number, totalTokens: number, calls: number}}
 */
export function summarizeUsage(store, filter) {
  const current = normalizeStore(store)
  const options = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {}
  const documentId = textOf(options.documentId)
  const since = timestampOf(options.since)
  const summary = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 }
  for (const record of Object.values(current.records)) {
    if (documentId !== '' && record.documentId !== documentId) continue
    if (since !== undefined) {
      const at = timestampOf(record.at)
      if (at === undefined || at < since) continue
    }
    summary.inputTokens += record.usage.inputTokens
    summary.outputTokens += record.usage.outputTokens
    summary.totalTokens += record.usage.totalTokens
    summary.calls += 1
  }
  return summary
}
