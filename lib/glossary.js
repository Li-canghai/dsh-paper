// lib/glossary.js —— 翻译术语表的存储层与提示词片段
//
// 只做两件事：
//   1. 把用户指定的「原词 → 指定译法」存进 <runtimeDir>/glossary.json（原子写）；
//   2. 把词条渲染成一段可以直接拼进翻译 system 的文本（buildGlossaryBlock）。
//
// 不 import translate-prompts.js / translate.js：片段由调用方自己拼，这里只产文本，
// 免得与提示词模块形成循环依赖。runtime 目录一律由调用方注入（见 glossaryPathOf），
// 本模块不读环境变量猜路径。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assertReplaceableFile, isPlainObject } from './json-store.js'
import { replaceStateFile } from './storage.js'

/** 术语表文件的 schema 版本。 */
export const GLOSSARY_SCHEMA_VERSION = 1

/** 术语表文件名。所在目录由调用方注入（见 glossaryPathOf）。 */
export const GLOSSARY_FILE_NAME = 'glossary.json'

/**
 * 条目数上限。200 条足够覆盖一篇论文的全部专业词；再多的词表会把 system 撑得比正文还长，
 * 收益却是负的（模型开始把术语表当正文抄）。
 */
export const MAX_GLOSSARY_ENTRIES = 200

/**
 * 渲染片段的总字节上限（UTF-8）。8 KiB 与 storage.js 的 outlineBudgetBytes 同量级：
 * 片段要拼进每一批翻译的 system，它会乘以批次数。
 */
export const MAX_GLOSSARY_BYTES = 8 * 1024

/** 渲染片段的首行标题。空表不出这段标题（见 buildGlossaryBlock）。 */
export const GLOSSARY_HEADER = '术语表（下列词条必须使用指定译法，不得另译）：'

// 同一毫秒内的两次写入（连点两下保存）会撞出同一个临时文件名：第一个 rename 已经把临时文件
// 搬走，第二个就会以 ENOENT 失败。计数器让进程内永远撞不上 —— 与 mineru-config.js 同一处取舍。
let temporarySequence = 0

/**
 * 归一化口径（upsertEntry / removeEntry / readGlossary / buildGlossaryBlock 共用）：
 *
 * 1. 非字符串一律当空值；
 * 2. 所有空白（含换行、制表符）折叠成单个空格再去首尾 —— 换行会把片段拆成两行，
 *    破坏「一行一条」的结构；
 * 3. 判等用的 key 是归一化结果的小写（大小写不敏感去重），但落盘的 source 保留
 *    首次写入时的原始大小写：词条的显示形式不因为一次大小写不同的重写而变来变去。
 */
function normalizeText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/** 判等 key：归一化后的小写。空串表示「不是一条合法词条」。 */
function keyOf(value) {
  return normalizeText(value).toLowerCase()
}

// 单条词条归一化；source 或 target 空的一律不是词条（返回 null 由调用方丢弃）。
// createdAt 缺失时留空串而不是丢整条：一个没时间戳的词条仍然是可用的术语，
// 而这里不能补「现在」—— 读盘路径必须是确定性的、不碰时钟。
function normalizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const source = normalizeText(entry.source)
  const target = normalizeText(entry.target)
  if (source === '' || target === '') return null
  const createdAt = typeof entry.createdAt === 'string' && entry.createdAt !== '' ? entry.createdAt : ''
  return { source, target, createdAt }
}

// 列表归一化：丢坏条目、按 source 大小写不敏感去重（保留首条）、截到条目数上限。
// 读盘与渲染都过这里 —— 用户手工编辑过的 glossary.json 不该把垃圾带进提示词。
function normalizeEntries(value) {
  const entries = []
  const seen = new Set()
  if (!Array.isArray(value)) return entries
  for (const item of value) {
    const entry = normalizeEntry(item)
    if (!entry) continue
    const key = keyOf(entry.source)
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
    if (entries.length >= MAX_GLOSSARY_ENTRIES) break
  }
  return entries
}

// 顶层归一化。非对象入参（null / 数组 / 字符串 / undefined）一律当空表。
export function normalizeGlossary(payload) {
  const value = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const version = Number.isInteger(value.version) && value.version > 0 ? value.version : GLOSSARY_SCHEMA_VERSION
  return { version, entries: normalizeEntries(value.entries) }
}

/** 空表。读盘降级与坏入参共用同一份形状，调用方不必再判 undefined。 */
export function emptyGlossary() {
  return { version: GLOSSARY_SCHEMA_VERSION, entries: [] }
}

/** 插件自己那份术语表的位置。runtimeDir 由调用方注入（测试里指到临时目录）。 */
export function glossaryPathOf(runtimeDir) {
  return join(runtimeDir, GLOSSARY_FILE_NAME)
}

/**
 * 读回术语表；任何「读不出来」的情形都当作空表返回，绝不抛错。
 *
 * 文件是用户手边的东西（可能被删、被同步工具写坏、被手工编辑成数组或字符串），
 * 而调用方是每次翻译都要跑的路径：这里抛错就是整篇翻译挂掉，而不是「这次没有术语表」。
 * 读出来的条目同样过一遍归一化：坏条目丢掉、重复 source 保留首条。
 *
 * @param {string} path
 * @returns {Promise<{version: number, entries: {source: string, target: string, createdAt: string}[]}>}
 */
export async function readGlossary(path) {
  let value
  try {
    value = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    // ENOENT（还没建过）、权限、非法 JSON 走同一条路：空表。
    return emptyGlossary()
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return emptyGlossary()
  return normalizeGlossary(value)
}

/**
 * 写侧的形状判定：读不懂的术语表绝不能被覆盖。
 *
 * `version` 缺失或等于当前版本才写；比当前版本新的文件是更新版本的插件写的，里面可能有
 * 本版本不认识的字段，写回去就是拿旧结构盖新结构。
 */
function assertWritableShape(raw, path) {
  if (!isPlainObject(raw)) throw new Error(`术语表的顶层不是对象，已停止写入以保留原数据：${path}`)
  if (raw.entries !== undefined && !Array.isArray(raw.entries)) {
    throw new Error(`术语表的 entries 不是数组，已停止写入以保留原数据：${path}`)
  }
  if (raw.version !== undefined
    && (!Number.isInteger(raw.version) || raw.version < 1 || raw.version > GLOSSARY_SCHEMA_VERSION)) {
    throw new Error(`术语表的 version 不是当前版本（${raw.version} ≠ ${GLOSSARY_SCHEMA_VERSION}），已停止写入以保留原数据：${path}`)
  }
  return raw
}

/**
 * 术语表的**写入侧**读法：三态，而不是"空表或内容"两态。
 *
 * 🔴 与 {@link readGlossary} 的差别只有一条，但它正是丢用户数据的入口：展示用的读取把
 * "文件坏了"降级成空表，写入路径沿用这个降级结果，一次坏读就会把用户维护的术语表换成刚写进去
 * 的那一条（实测：损坏的 JSON 上新增术语，文件里只剩新术语，HTTP 仍返回 200）。
 *
 * - 不存在 / 空文件 → 空表（可以创建）；
 * - 读得懂 → 归一化后的表；
 * - 读不懂 → 抛错。
 *
 * @param {string} path
 * @returns {Promise<{version: number, entries: {source: string, target: string, createdAt: string}[]}>}
 */
export async function readGlossaryForWrite(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyGlossary()
    throw new Error('术语表无法读取，已停止写入以保留原数据。', { cause: error })
  }
  if (text.trim() === '') return emptyGlossary()
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`术语表不是合法 JSON：${path}`, { cause: error })
  }
  return normalizeGlossary(assertWritableShape(raw, path))
}

/**
 * 写术语表：临时文件 + replaceStateFile（已处理 Windows 上 rename 被占用句柄的
 * EPERM/EBUSY/EACCES 退避重试）。临时名带 pid、时间戳与进程内序号，并发写不会互相覆盖。
 *
 * 落盘前过一遍归一化，保证文件里永远只有合法、去重、未超上限的条目 —— 否则一条坏记录
 * 会被每一次读盘带进提示词。
 *
 * @param {string} path
 * @param {unknown} payload
 */
export async function writeGlossary(path, payload) {
  const body = normalizeGlossary(payload)
  // 责任放在写侧：目标文件读不懂就一个字节都不写，而不是指望调用方先严格读一次。
  await assertReplaceableFile(path, { label: '术语表', accept: raw => assertWritableShape(raw, path) })
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  temporarySequence += 1
  const temporary = path + '.' + process.pid + '.' + Date.now() + '.' + temporarySequence + '.tmp'
  await writeFile(temporary, JSON.stringify(body, null, 2) + '\n', 'utf8')
  await replaceStateFile(temporary, path)
  return body
}

/**
 * 新增或更新一条词条，返回新的 payload（不改入参）。
 *
 * - source / target 归一化后为空 → 坏输入，原样返回归一化后的副本（不抛错）；
 * - source 命中已有条目（大小写不敏感）→ 只改 target，保留原 source 大小写与 createdAt；
 * - 否则追加一条新词条，createdAt 默认取当前时间（可显式传入固定值，测试用）；
 * - 已达 MAX_GLOSSARY_ENTRIES 时不再新增（更新已有条目不受限）。
 *
 * @param {unknown} payload
 * @param {{source?: unknown, target?: unknown, createdAt?: unknown}} [input]
 */
export function upsertEntry(payload, input = {}) {
  const current = normalizeGlossary(payload)
  const options = input && typeof input === 'object' ? input : {}
  const source = normalizeText(options.source)
  const target = normalizeText(options.target)
  if (source === '' || target === '') return current

  const key = source.toLowerCase()
  const index = current.entries.findIndex(entry => keyOf(entry.source) === key)
  if (index >= 0) {
    const entries = current.entries.slice()
    entries[index] = { ...entries[index], target }
    return { ...current, entries }
  }
  if (current.entries.length >= MAX_GLOSSARY_ENTRIES) return current

  const createdAt = typeof options.createdAt === 'string' && options.createdAt !== ''
    ? options.createdAt
    : new Date().toISOString()
  return { ...current, entries: [...current.entries, { source, target, createdAt }] }
}

/**
 * 删除一条词条（source 大小写不敏感），返回新的 payload（不改入参）。
 * 没命中或 source 为空时返回归一化后的副本。
 *
 * @param {unknown} payload
 * @param {unknown} source
 */
export function removeEntry(payload, source) {
  const current = normalizeGlossary(payload)
  const key = keyOf(source)
  if (key === '') return current
  const entries = current.entries.filter(entry => keyOf(entry.source) !== key)
  if (entries.length === current.entries.length) return current
  return { ...current, entries }
}

/**
 * 把词条渲染成可拼进翻译 system 的文本片段。纯函数，不改入参。
 *
 * 形状：
 *   术语表（下列词条必须使用指定译法，不得另译）：
 *   - Neural Network → 神经网络
 *
 * 空表返回空串：调用方直接 [system, block].filter(Boolean).join('\n') 即可，
 * 不必判空 —— 一段只有标题没有词条的文本只会白占提示词。
 *
 * 上限两条都在这道边界上生效（读盘来的条目也可能是被手工编辑过的）：
 * 条目数取前 MAX_GLOSSARY_ENTRIES 条；总字节超 MAX_GLOSSARY_BYTES 时
 * 整条丢弃（不截半条），并在第一条放不下处停止 —— 保证片段永远是词条列表的一个前缀，
 * 两次渲染的差异只会出现在尾部。
 *
 * @param {unknown} entries
 * @returns {string}
 */
export function buildGlossaryBlock(entries) {
  const list = normalizeEntries(entries)
  if (list.length === 0) return ''
  let text = GLOSSARY_HEADER
  for (const entry of list) {
    const line = '\n- ' + entry.source + ' → ' + entry.target
    if (Buffer.byteLength(text + line, 'utf8') > MAX_GLOSSARY_BYTES) break
    text += line
  }
  // 一条都放不下时不能只回标题：那是「空表返回空串」的漏网情形。
  return text === GLOSSARY_HEADER ? '' : text
}
