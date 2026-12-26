// lib/translate-task.js —— 把「一篇论文」变成一串可排队的翻译批次，并把结果落盘。
//
// T11b/T12b 的接线层：它把 translate.js（批与解析）、translate-queue.js（并发与取消）、
// page-image.js（页面图）三者缝在一起，供 lib/index.js 调用。**本身不做 HTTP、不碰 state.json**
// —— 任务记录的增删仍由 resolver 与 index 负责，这里只回答"这篇怎么翻、翻到哪了"。
//
// 拆出来的理由：index.js 已经 44 KB，把批次规划与进度计算塞进去会让它既难读又难测；
// 这里的每一步都是纯函数或可注入的副作用，单测不需要起 HTTP 面。

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { splitBlocks } from './blocks.js'
import { documentPaths, hydrateDocument } from './portable.js'
import { selectScope, readTranslation, translateDocument, writeTranslation } from './translate.js'

/** 译文文件后缀：与正文同目录、同主名（D127 后即在 runtime 的 library/<documentId>/）。 */
export const TRANSLATION_SUFFIX = '.translation.json'

/**
 * 从文档记录算出译文文件路径。
 *
 * 🔴 与 `analysis/<主名>.md` **同目录同主名** —— 用户把整个论文目录拷走时，译文跟着走，
 * 不需要额外记录"译文在哪"。文档没有 Markdown 路径时返回 `''`（调用方据此报"这篇还不能翻"）。
 *
 * @param {{markdownPath?: string}} document 已 hydrate 的文档记录
 * @returns {string}
 */
export function translationPathOf(document) {
  // 必须先 hydrate：state.documents 里的记录是相对形态（路径按 PDF 目录相对存），
  // 直接读 document.markdownPath 只会拿到 undefined，于是这篇没有 Markdown 会把
  // 一篇明明解析好的论文误判成不可翻译。
  const paths = documentPaths(hydrateDocument(document))
  const markdownPath = typeof paths?.markdownPath === 'string' ? paths.markdownPath : ''
  if (markdownPath === '') return ''
  const stem = markdownPath.replace(/\.[^./\\]+$/, '')
  return `${stem}${TRANSLATION_SUFFIX}`
}

/**
 * 按范围选项裁出要翻的块。
 *
 * @param {object[]} blocks
 * @param {{mode?: string, pageFrom?: number, pageTo?: number}} [scope]
 * @returns {{selected: object[], skipped: Array<{id: string, reason: string}>}}
 */
export function blocksForScope(blocks, scope = {}) {
  return selectScope(blocks, { mode: scope?.mode ?? 'all', pageFrom: scope?.pageFrom, pageTo: scope?.pageTo })
}

/**
 * 读一篇论文的块列表与已有译文，算出"这次要翻什么"。
 *
 * 🔴 **纯读**：不写任何文件。返回结构直接喂给 {@link import('./translate.js').translateDocument}。
 *
 * @param {{document: object, reader: object, scope?: object, existing?: object|null}} input
 * @returns {Promise<{path: string, blocks: object[], existing: object, scopeSkipped: object[], error?: string}>}
 */
/**
 * 读一篇论文的块列表。
 *
 * 🔴 **不能复用 revisions.js 的 `usableDocument`**：它只把块列表用于内部建目录，返回里没有
 * `blocks` 字段（实测踩过）。所以这里自己按 artifact 里的相对路径取。
 * 文件缺失 / JSON 坏 / 顶层不是数组，一律按「这篇没有块列表」处理 —— 旧产物与 MinerU 降级
 * 都走这条路，不该让整篇变得不可翻译（只是退化成没有块结构）。
 */
async function blocksOfDocument(document) {
  const paths = documentPaths(hydrateDocument(document))
  if (typeof paths.contentPath !== 'string' || paths.contentPath === '') return []
  try {
    const parsed = JSON.parse(await readFile(paths.contentPath, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return splitBlocks(parsed)
  } catch {
    return []
  }
}

export async function planTranslation(input) {
  const document = input?.document
  const path = translationPathOf(document)
  if (path === '') return { path: '', blocks: [], existing: {}, scopeSkipped: [], error: '这篇论文没有可用的 Markdown，无法翻译' }
  const blocks = await blocksOfDocument(document)
  if (blocks.length === 0) return { path, blocks: [], existing: {}, scopeSkipped: [], error: '这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译' }
  // 已有译文来自磁盘；读不出来（首次翻译、文件被删）就当空 —— 不是错误。
  const stored = input.existing !== undefined && input.existing !== null
    ? input.existing
    : (await readTranslation(path))?.blocks ?? null
  const existing = {}
  for (const entry of Array.isArray(stored) ? stored : []) {
    if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') existing[entry.id] = entry
  }
  const scoped = blocksForScope(blocks, input.scope)
  return { path, blocks: scoped.selected, existing, scopeSkipped: scoped.skipped }
}

/**
 * 把一次翻译的结果合并回磁盘上的译文文件。
 *
 * 🔴 合并而非覆盖：既有的块（这次没在范围内的、或这次失败的）保持原样，
 * 否则"只译第 3 页"会把第 1、2 页已译好的内容抹掉。
 *
 * @returns {Promise<{path: string, total: number, translated: number}>}
 */
export async function saveTranslation(path, incoming, previous, stats, lease) {
  const merged = new Map()
  for (const entry of Array.isArray(previous) ? previous : []) {
    if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string') merged.set(entry.id, entry)
  }
  let translated = 0
  for (const entry of Array.isArray(incoming) ? incoming : []) {
    if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string') continue
    if (entry.status === 'ok') translated += 1
    // 失败的块**不覆盖有译文的旧条目**：旧的至少是完整的，用半截结果换掉它是净损失。
    // 旧条目自己也没有译文时（同样是失败留下的空壳）必须覆盖 —— 否则这份文件永远记着
    // **最早那次**失败的原因：用户换了模型、再点一次，看到的还是几天前那句话，无从诊断。
    const previous = merged.get(entry.id)
    if (entry.status === 'failed' && typeof previous?.zh === 'string' && previous.zh !== '') continue
    merged.set(entry.id, entry)
  }
  const blocks = [...merged.values()]
  await writeTranslation(path, { blocks, stats }, lease)
  return { path, total: blocks.length, translated }
}

/**
 * 翻译一篇论文（供队列的 `runBatch` 或直接调用）。
 *
 * `deps` 需含：`{ reader, llm, model, scope?, incremental?, translateAll?, batchPages?, protocol?,
 * concurrency?, renderPages?, attachments?, logger? }`。
 *
 * @returns {Promise<{path: string, blocks: object[], stats: object, merged: object}>}
 */
export async function translateDocumentToDisk(document, deps = {}) {
  const planned = await planTranslation({ document, reader: deps.reader, scope: deps.scope })
  if (planned.error !== undefined) {
    const error = new Error(planned.error)
    error.code = 'TRANSLATION_UNSUPPORTED'
    throw error
  }
  const outcome = await translateDocument({
    blocks: planned.blocks,
    existing: planned.existing,
    targetLanguage: deps.targetLanguage,
    batchPages: deps.batchPages,
    maxBlocksPerBatch: deps.maxBlocksPerBatch,
    incremental: deps.incremental,
    translateAll: deps.translateAll,
    glossary: deps.glossary,
    // 输出协议：专用翻译模型（lines）走逐行方言，其余走默认 JSON 数组。
    protocol: deps.protocol,
  }, deps)   // deps 原样透传：sessionId 等"跟着请求走"的字段由 translateBatch 消费
  // 合并要基于**磁盘上读到的**旧译文，而不是这次参与翻译的那部分 —— 范围之外的块也得留下。
  const runCommit = async () => {
    const previous = (await readTranslation(planned.path))?.blocks ?? null
    return saveTranslation(planned.path, outcome.blocks, previous, outcome.stats, deps.lease)
  }
  const merged = await (typeof deps.commitTranslation === 'function' ? deps.commitTranslation(runCommit) : runCommit())
  return { ...outcome, path: planned.path, merged }
}

export { documentPaths, hydrateDocument }
