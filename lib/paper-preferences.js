import { isDeepStrictEqual } from 'node:util'
import { isPlainObject } from './json-store.js'
import { DEFAULT_SETTINGS, TRANSLATION_PROTOCOLS, TRANSLATION_SCOPES, sessionDocumentIds } from './storage.js'
import { TRANSLATION_LANGUAGES } from './translate-prompts.js'
import { emptyGlossary, normalizeGlossary } from './glossary.js'
import { DOCUMENT_ID_PATTERN } from './tool-identity.js'
import { citationPreferences } from './citation-styles.js'

// 一条注入消息的字节帽可配置区间:下限保证放得下一篇完整目录,上限防把整本文库塞进一次请求。
export const CONTEXT_BUDGET_MIN_BYTES = 16 * 1024
export const CONTEXT_BUDGET_MAX_BYTES = 512 * 1024
const TRANSLATION_LANGUAGE_CODES = TRANSLATION_LANGUAGES.map(entry => entry.code)

/**
 * 论文 id 与会话 id 的字符集校验。
 *
 * 🔴 除了字符集，还要挡掉三个**对象原型键**：`__proto__` / `constructor` / `prototype`。
 * 它们能过正则（都是 `[A-Za-z0-9._:-]+`），而这个函数的产物会被当成
 * `state.selections[sessionId]`、`state.documents[documentId]` 这类普通对象的键：
 *
 * - `selections['__proto__'] = {...}` **不建自有属性**，写的是原型 ——
 *   `JSON.stringify` 里看不到（不落盘），但同一个进程里再读 `selections['__proto__']`
 *   会拿到那个对象，看起来"存住了"，于是本次写入静默丢失、原型被污染；
 * - `documents['__proto__']` 读回来是 `Object.prototype`（truthy），
 *   后续 `.id` / `.pdfName` 全是 undefined。
 *
 * 真实的论文 id 是 64 位十六进制哈希、会话 id 形如 `session-…`，
 * 这三个词一个都不可能是合法取值，挡掉不会误伤。
 */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && /^[A-Za-z0-9._:-]+$/.test(value) && !PROTOTYPE_KEYS.has(value)
}

// Shared by the settings card, activation preflight and the store write boundary.
export function settingsError(body) {
  if (!isPlainObject(body) || Object.keys(body).some(key => !Object.hasOwn(DEFAULT_SETTINGS, key))) return '包含未知设置'
  if (body.parseTimeoutMs !== undefined && (!Number.isInteger(body.parseTimeoutMs) || body.parseTimeoutMs < 60000 || body.parseTimeoutMs > 1800000)) return '解析超时必须为 60000–1800000 毫秒'
  if (body.parseLanguage !== undefined && (typeof body.parseLanguage !== 'string' || !/^[a-z][a-z_]{0,31}$/.test(body.parseLanguage))) return '解析语言须为 MinerU 语言代码，例如 ch、en、japan、latin'
  if (body.parseLanguageChosen !== undefined && typeof body.parseLanguageChosen !== 'boolean') return '文档语言是否已选必须是布尔值'
  if (body.parseOcr !== undefined && typeof body.parseOcr !== 'boolean') return '强制 OCR 必须是布尔值'
  if (body.outlineBudgetBytes !== undefined && (!Number.isInteger(body.outlineBudgetBytes) || body.outlineBudgetBytes < 4096 || body.outlineBudgetBytes > 131072)) return '目录预算必须为 4096–131072 字节'
  if (body.contextBudgetBytes !== undefined && (!Number.isInteger(body.contextBudgetBytes)
    || body.contextBudgetBytes < CONTEXT_BUDGET_MIN_BYTES || body.contextBudgetBytes > CONTEXT_BUDGET_MAX_BYTES)) {
    return `单条注入上限必须为 ${CONTEXT_BUDGET_MIN_BYTES}–${CONTEXT_BUDGET_MAX_BYTES} 字节`
  }
  // ---- 翻译（D67–D72）----
  // 每一项都按同一个原则：非法值拒绝并说清合法区间，不静默回落成另一种语义。
  if (body.texSourceEnabled !== undefined && typeof body.texSourceEnabled !== 'boolean') return '源码优先必须是布尔值'
  if (body.translationAuto !== undefined && typeof body.translationAuto !== 'boolean') return '自动翻译必须是布尔值'
  if (body.readerMultipleTabs !== undefined && typeof body.readerMultipleTabs !== 'boolean') return '阅读器多页签设置必须是布尔值'
  if (body.translationScope !== undefined && !TRANSLATION_SCOPES.includes(body.translationScope)) {
    return `翻译范围必须是 ${TRANSLATION_SCOPES.join(' / ')}`
  }
  if (body.translationPages !== undefined
    && (!Number.isInteger(body.translationPages) || body.translationPages < 1 || body.translationPages > 500)) {
    return '前 N 页的 N 必须是 1–500 的整数'
  }
  // D136：并发翻译数 1–8。上限收窄是有意的 —— 它是打给模型提供方的并发，
  // 开太大只会撞限流，不该让一个手滑的数字把整条链路拖垮。
  if (body.translateConcurrency !== undefined
    && (!Number.isInteger(body.translateConcurrency) || body.translateConcurrency < 1 || body.translateConcurrency > 8)) {
    return '并发翻译数必须是 1–8 的整数'
  }
  // D140：目标语言取白名单（唯一真相在 translate-prompts.js，客户端选项由 /translate-models 下发）。
  if (body.translationLanguage !== undefined && !TRANSLATION_LANGUAGE_CODES.includes(body.translationLanguage)) {
    return `目标语言必须是 ${TRANSLATION_LANGUAGE_CODES.join(' / ')}`
  }
  // D138：输出协议有三档（json / lines / plain）。专用机器翻译模型（本地 hy-mt2 这类）不吐
  // JSON 数组，只吐「每行一条 [id] 译文」的方言或纯文本 —— 给它 JSON 指令会整篇解析失败。
  if (body.translationProtocol !== undefined && !TRANSLATION_PROTOCOLS.includes(body.translationProtocol)) {
    return `翻译输出协议必须是 ${TRANSLATION_PROTOCOLS.join(' / ')}`
  }
  // D216：模型现在可以带一档推理强度（宿主的模型选择器把 provider / 模型 / 档位一起选）。
  // 形状照样逐字段收口：多出来的键一律拒，不静默丢弃 —— 一个拼错的键会让用户以为
  // 设置生效了，而翻译其实还按旧的那档在跑。
  if (body.translationModel !== undefined && body.translationModel !== null) {
    const value = body.translationModel
    const effort = typeof value === 'object' ? value.reasoningEffort : undefined
    if (typeof value !== 'object'
      || typeof value.provider !== 'string' || value.provider === ''
      || typeof value.model !== 'string' || value.model === ''
      || Object.keys(value).some(key => !['provider', 'model', 'reasoningEffort'].includes(key))
      || (effort !== undefined && (typeof effort !== 'string' || effort.trim() === ''))) {
      return '翻译模型必须是 { provider, model }（可选 reasoningEffort）或 null（跟随默认模型）'
    }
  }
}

/** 把设置里的范围三档折成 selectScope 认识的 options（D68）。 */
export function translationScopeOf(settings) {
  const mode = TRANSLATION_SCOPES.includes(settings?.translationScope) ? settings.translationScope : 'pages'
  if (mode !== 'pages') return { mode }
  const pages = Number.isInteger(settings?.translationPages) && settings.translationPages > 0 ? settings.translationPages : 20
  return { mode: 'pages', pageFrom: 1, pageTo: pages }
}

// CSL is written via its own validated route, not via /settings.
export function legacyPreferences(raw) {
  if (!isPlainObject(raw)) throw new Error('Invalid settings')
  const settings = { ...raw }, citation = {}
  for (const key of ['citationStyle', 'citationLocale']) if (Object.hasOwn(settings, key)) {
    citation[key] = settings[key]
    delete settings[key]
  }
  return { settings: preferenceValue('settings', settings), citation: citationPreferences(citation) }
}

export function preferenceValue(name, raw) {
  if (name === 'citation') return citationPreferences(raw)
  if (name === 'settings') {
    const error = settingsError(raw)
    if (error) throw new Error(error)
    return { ...DEFAULT_SETTINGS, ...raw }
  }
  if (name !== 'glossary' || !isPlainObject(raw)) throw new Error('Unsupported preference')
  const value = normalizeGlossary(raw)
  // Display tolerates corrupt entries. Migration may never discard, truncate or merge one.
  if (value.version !== emptyGlossary().version || !isDeepStrictEqual({ ...emptyGlossary(), ...raw }, value)) {
    throw new Error('Invalid or lossy glossary')
  }
  return value
}

export function legacySessions(selections) {
  if (!isPlainObject(selections)) throw new Error('Invalid selections')
  const fields = ['documentIds', 'desired', 'delivered', 'deliveredUnavailable']
  return Object.entries(selections).map(([owner, entry]) => {
    if (!validId(owner) || !isPlainObject(entry) || Object.entries(entry).some(([name, ids]) =>
      !fields.includes(name) || !Array.isArray(ids) || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !DOCUMENT_ID_PATTERN.test(id)))) throw new Error('Invalid session selection')
    const documentIds = sessionDocumentIds({ selections }, owner)
    const attached = new Set(documentIds)
    const value = { documentIds, desired: entry.desired ?? [], delivered: entry.delivered ?? [], deliveredUnavailable: entry.deliveredUnavailable ?? [] }
    if (value.desired.some(id => !attached.has(id))) throw new Error('Unattached selection')
    return { owner, value }
  })
}
