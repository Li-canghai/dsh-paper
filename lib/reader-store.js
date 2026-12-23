// lib/reader-store.js —— 划线与笔记的存储层：读写在 analysis/<主名>.reader.json。
//
// 只做两件事：把用户划的线与写的笔记原子地落到论文目录旁，以及把它们与**当前**块列表对起来。
// **不碰 UI、不碰 state.json、不碰 manifest** —— 用户内容一旦进宿主状态，"把论文目录拷走"
// 就会丢掉全部笔记（D21）。
//
// 🔴 锚点是 blockId（定段）+ quote/prefix/suffix（定块内位置），**不是字符下标**：重译只换译文，
// 块 id 由 blocks.js 的稳定规则给出，所以重译后划线照旧挂在同一段上。

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { plainInlineText } from './inline-html.js'
import { assertReplaceableFile, isPlainObject } from './json-store.js'
import { documentPaths, hydrateDocument } from './portable.js'
import { replaceStateFile } from './storage.js'

/** 划线与笔记文件后缀：与正文同目录、同主名（布局的唯一所有者是 store-paths.js）。 */
export const READER_SUFFIX = '.reader.json'

/** 划线文件的 schemaVersion（dsh-paper 自有的持久 JSON 都带，见 D39/D48）。 */
export const READER_SCHEMA_VERSION = 1

/**
 * 四种划线颜色。**取值就是落盘的值**，改一个会让旧文件里的该色落到兜底色上；
 * 真加第五色不会让旧版本读不出来 —— {@link colorOf} 的兜底分支接得住。
 */
export const READER_COLORS = Object.freeze(['yellow', 'green', 'blue', 'pink'])

/** 颜色缺失或不认识时的兜底色。 */
export const DEFAULT_READER_COLOR = 'yellow'

/**
 * 从文档记录算出划线文件路径。
 *
 * 🔴 与 `<主名>.md` **同目录同主名**（D127 后该目录是 runtime 的 `library/<documentId>/`），
 * 也与 `<主名>.translation.json` 并排 —— 不需要额外记录"笔记在哪"。文档没有 Markdown 路径时
 * 返回 `''`（调用方据此报"这篇还没有可标注的正文"）。
 *
 * 🔴 必须先 hydrate：state.documents 里的记录是相对形态（路径按 PDF 目录相对存），
 * 直接读 document.markdownPath 只会拿到 undefined，会把一篇明明解析好的论文误判成没有 Markdown。
 *
 * @param {{markdownPath?: string}} document 已 hydrate 或待 hydrate 的文档记录
 * @returns {string}
 */
export function readerPathOf(document) {
  const paths = documentPaths(hydrateDocument(document))
  const markdownPath = typeof paths?.markdownPath === 'string' ? paths.markdownPath : ''
  if (markdownPath === '') return ''
  const stem = markdownPath.replace(/\.[^./\\]+$/, '')
  return `${stem}${READER_SUFFIX}`
}

/** 取字符串字段；非字符串（含 null / 数字 / undefined）一律按空串处理，不隐式转换。 */
function stringOf(value) {
  return typeof value === 'string' ? value : ''
}

/** 颜色收口到 {@link READER_COLORS} 之内；认不出的值降级到兜底色而不是让 UI 拿到 undefined。 */
function colorOf(value) {
  return READER_COLORS.includes(value) ? value : DEFAULT_READER_COLOR
}

/**
 * 从顶层对象里取出划线数组；不是对象、`marks` 不是数组，一律当空。
 * 读侧与写侧共用同一份口径，免得两边对"空文件"的理解分叉。
 */
function marksOf(store) {
  return Array.isArray(store?.marks) ? store.marks : []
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

/** 块原文（没译出来 / 还没译时屏幕上显示的就是它）。 */
function sourceTextOfBlock(block) {
  return stringOf(block?.sourceText)
}

/**
 * 在**用户当时看到的那段文字**里定位原话，返回下标；文本里没有这句原话时返回 `-1`。
 *
 * 唯一命中直接用；多处命中时逐处用 prefix/suffix 校验，取第一个上下文对得上的。
 * 都校验不上就退回第一处 —— 原话确实还在这一段里，{@link anchorInBlock} 因此仍判 exact。
 * 🔴 这一步**不参与 stale 判定**：只因为块内重复而消歧失败就报「译文已改」是在说谎，
 * 而且 T19 的高亮是**块级**的，块内精确到哪一处不影响用户看到的结论。
 * prefix / suffix 为空串表示该侧不约束。
 */
function locateQuoteInText(text, quote, prefix, suffix) {
  if (text === '' || quote === '') return -1
  const first = text.indexOf(quote)
  if (first < 0) return -1
  if (text.indexOf(quote, first + 1) < 0) return first
  for (let at = first; at >= 0; at = text.indexOf(quote, at + 1)) {
    const before = prefix === '' || (at >= prefix.length && text.slice(at - prefix.length, at) === prefix)
    const after = suffix === '' || text.slice(at + quote.length, at + quote.length + suffix.length) === suffix
    if (before && after) return at
  }
  return first
}

/**
 * Unicode 上/下标字形 → ASCII。判命中时两份文字必须先折到同一形态才能比：
 * 用户框选到的是**屏上渲染后**的字形（`atta\u2071ns`），盘上的 sourceText 是标签原串
 * （`atta<sup>i</sup>ns`），而 D165 之后屏上真正显示的又是 `attains` —— 三方各不同。
 * 折回是**等长**替换（一个码位换一个字符），所以折出来的下标仍能直接当屏上下标用。
 */
const SCRIPT_FOLD = Object.freeze({
  '\u2070': '0', '\u00b9': '1', '\u00b2': '2', '\u00b3': '3', '\u2074': '4', '\u2075': '5',
  '\u2076': '6', '\u2077': '7', '\u2078': '8', '\u2079': '9',
  '\u207a': '+', '\u207b': '-', '\u207c': '=', '\u207d': '(', '\u207e': ')', '\u207f': 'n', '\u2071': 'i',
  '\u2080': '0', '\u2081': '1', '\u2082': '2', '\u2083': '3', '\u2084': '4', '\u2085': '5',
  '\u2086': '6', '\u2087': '7', '\u2088': '8', '\u2089': '9',
  '\u208a': '+', '\u208b': '-', '\u208c': '=', '\u208d': '(', '\u208e': ')',
})

/** 上/下标折回 ASCII；长度不变，折出来的下标仍能直接当原文下标用。 */
function foldScript(value) {
  return Array.from(String(value), ch => SCRIPT_FOLD[ch] ?? ch).join('')
}

/**
 * Markdown 反斜杠转义还原：`lives\_in` → `lives_in`（渲染之后屏上就是这个）。
 * 只还原可打印的非字母数字：`**bold**` 这类标记里的反斜杠不在这条路上。
 */
function unescapeMarkdown(value) {
  return String(value).replace(/\\([!-/:-@[-`{-~])/g, '$1')
}

/**
 * **屏上那份文字**的近似形态：脱行内标签（与读取器渲染同口径）→ 还原 Markdown 转义
 * → 上/下标折回 ASCII。
 *
 * 🔴 判定划线的基准必须是它，而不是原始 sourceText：用户是在**渲染后的正文**上划的线。
 * 屏幕上的字与盘上的串在三处必然不同 —— 行内标签被脱壳、Markdown 转义被还原、上下标按
 * D165 折回字母。拿原串去比，`prowess` 这种纯英文词也会被判成「译文已改」（实测：
 * 一篇论文 13 条划线里 12 条假 stale，屏幕上一条线都画不出来）。
 */
function displayFormOf(value) {
  return foldScript(unescapeMarkdown(plainInlineText(value)))
}

/** 短于这个长度的原话不用括号法判（太短，首尾随便就对上一堆）。 */
const BRACKET_MIN_QUOTE = 32
/** 首尾两截各自至少要这么长。 */
const BRACKET_MIN_SIDE = 8
/** 首尾两截合起来至少要盖住原话的这个比例。 */
const BRACKET_MIN_COVERAGE = 0.6

/** quote 的最长后缀中仍出现在 text 里的那一段；一段都配不上返回空串。 */
function quoteTailInText(quote, text) {
  if (typeof quote !== 'string' || typeof text !== 'string' || quote === '' || text === '') return ''
  if (text.indexOf(quote) >= 0) return quote
  for (let keep = quote.length - 1; keep > 0; keep -= 1) {
    const tail = quote.slice(quote.length - keep)
    if (text.indexOf(tail) >= 0) return tail
  }
  return ''
}

/** quote 的最长前缀中仍出现在 text 里的那一段；一段都配不上返回空串。 */
function quoteHeadInText(quote, text) {
  if (typeof quote !== 'string' || typeof text !== 'string' || quote === '' || text === '') return ''
  if (text.indexOf(quote) >= 0) return quote
  for (let keep = quote.length - 1; keep > 0; keep -= 1) {
    const head = quote.slice(0, keep)
    if (text.indexOf(head) >= 0) return head
  }
  return ''
}

/**
 * 括号法：原话的**首尾两截**都在 text 里、合起来盖住原话的大部分，就判命中。
 *
 * 🔴 为什么必须有它：公式段在屏上是 KaTeX 渲染出来的，MathML 臂与 HTML 臂**都会留在**
 * textContent 里，用户框选到的是这两臂拼起来的串，而盘上只有 LaTeX 源码。逐字比对
 * 永远对不上，但句子首尾那两截大白话两边都有 —— 用它们夹出区间即可。
 *
 * 缺口必须**长得像渲染噪声**（含数学/标记字符）：否则就是在把两个被换掉的词硬桥过去，
 * 那正是「已改」的意思，不能算命中。
 */
function bracketSpan(text, quote) {
  if (text === '' || quote.length < BRACKET_MIN_QUOTE) return null
  const head = quoteHeadInText(quote, text)
  const tail = quoteTailInText(quote, text)
  if (head.length < BRACKET_MIN_SIDE || tail.length < BRACKET_MIN_SIDE) return null
  if (head.length + tail.length < Math.ceil(quote.length * BRACKET_MIN_COVERAGE)) return null
  const start = text.indexOf(head)
  const end = text.lastIndexOf(tail) + tail.length
  if (end <= start) return null
  const gap = text.slice(start + head.length, end - tail.length)
  if (gap.trim() !== '' && /[$\\{}^_]/.test(gap) === false) return null
  return { start, end, head, tail }
}

/**
 * 在块的**原文**里定位原话，返回下标；定位不到返回 `-1`。
 *
 * 🔴 只认 `sourceText`，不回退译文：返回的 offset 是**原文坐标**，译文里的下标对原文没有意义。
 * 顺带这也是「重译不散」的来源 —— 重译只换 zh，原文坐标纹丝不动。
 * 要不要把译文也算作命中，是 {@link anchorInBlock} 的事。
 */
function locateInBlock(block, quote, prefix, suffix) {
  return locateQuoteInText(sourceTextOfBlock(block), quote, prefix, suffix)
}

/**
 * 块存在时这条划线落在哪一档，恰好一个：
 *
 * - `'exact'` —— 原话**能在用户当时看到的那段文字里**定位到；
 * - `'stale'` —— 屏幕上那份文字里找不到它，原文或译文被改过了。调用方**照样返回条目**，
 *   绝不吞掉用户的划线。
 *
 * （第三档 `'orphan'` 是"块本身不在了"，在 {@link resolveMarks} 里判 —— 它要先查 id 表。）
 *
 * 🔴 **判据的关键是「用户看到的那份文字」**。这是四步，每一步都换基准、不换口径：
 *   1. 原始 sourceText —— 老路径，一字不改地留着（「重译不散」靠它）；
 *   2. **屏上那份原文**（{@link displayFormOf}）—— 脱行内标签、还原 Markdown 转义、
 *      上下标折回字母。用户是在渲染后的正文上划的线，拿原串比会把 `prowess` 判成已改；
 *   3. 译文（有译文时屏幕上显示的就是它）—— 模型换个词不该让划线变「已改」；
 *   4. {@link bracketSpan} 括号法 —— 公式段在屏上是 KaTeX 两条渲染臂拼出来的串，
 *      逐字永远对不上，但句子首尾两截大白话两边都有。
 */
function anchorInBlock(block, quote, prefix, suffix) {
  const source = sourceTextOfBlock(block)
  if (locateQuoteInText(source, quote, prefix, suffix) >= 0) return 'exact'
  const shown = displayFormOf(source)
  const foldedQuote = displayFormOf(quote)
  const foldedPrefix = displayFormOf(prefix)
  const foldedSuffix = displayFormOf(suffix)
  if (locateQuoteInText(shown, foldedQuote, foldedPrefix, foldedSuffix) >= 0) return 'exact'
  const zh = displayTextOf(block)
  if (zh !== source && locateQuoteInText(displayFormOf(zh), foldedQuote, foldedPrefix, foldedSuffix) >= 0) return 'exact'
  if (bracketSpan(shown, foldedQuote) !== null) return 'exact'
  return zh !== source && bracketSpan(displayFormOf(zh), foldedQuote) !== null ? 'exact' : 'stale'
}

/** 块在屏幕上显示的那段文字：有译文就是译文，没有就退回原文。 */
function displayTextOf(block) {
  const zh = stringOf(block?.zh)
  return zh !== '' ? zh : sourceTextOfBlock(block)
}

/** 解析划线文件的文本。读侧与写侧共用同一份"能不能解析"，判据只写一遍。 */
function parseStoreText(text, path) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`划线文件不是合法 JSON：${path}`, { cause: error })
  }
  if (!isPlainObject(raw)) throw new Error(`划线文件的顶层不是对象：${path}`)
  return raw
}

/**
 * 写侧的形状判定：读不懂的数据绝不能被覆盖。
 *
 * `marks` 缺失是合法的（空文件写过一次就是这样）；给了但不是数组、或 schemaVersion 不是本插件
 * 认得的那个，一律拒绝 —— 那是更新版本的插件或别的程序写的，写回去就是拿旧结构盖新结构。
 */
function assertWritableShape(raw, path) {
  if (!isPlainObject(raw)) throw new Error(`划线文件的顶层不是对象，已停止写入以保留原数据：${path}`)
  if (raw.marks !== undefined && !Array.isArray(raw.marks)) {
    throw new Error(`划线文件的 marks 不是数组，已停止写入以保留原数据：${path}`)
  }
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== READER_SCHEMA_VERSION) {
    throw new Error(`划线文件的 schemaVersion 不是当前版本（${raw.schemaVersion} ≠ ${READER_SCHEMA_VERSION}），已停止写入以保留原数据：${path}`)
  }
  return raw
}

/**
 * 读划线文件。文件不存在（ENOENT）、不是 JSON、顶层不是对象（含顶层是数组），一律返回 null
 * —— 与 `readTranslation` 同口径：调用方按"还没有划线"处理，一次坏读不该让整篇的笔记都取不到，
 * 更不该抛错。
 *
 * 返回的是**文件里的原样对象**；字段校验交给 {@link resolveMarks}（它容忍缺失与多余字段）。
 *
 * 🔴 **这条只给展示用。** 要基于文件内容改写的调用方必须用 {@link readReaderStoreForWrite}：
 * 这里把"坏了"和"还没有"都折成 null，拿它去算下一份内容就是把原文件抹成一条。
 *
 * @param {string} path
 * @returns {Promise<object|null>}
 */
export async function readReaderStore(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return null
  }
  if (text.trim() === '') return null
  try {
    return parseStoreText(text, path)
  } catch {
    return null
  }
}

/**
 * 划线文件的**写入侧**读法：三态，而不是"null 或对象"两态。
 *
 * 🔴 与 {@link readReaderStore} 的差别只有一个，但那一个正是丢数据的入口：展示用的读取把
 * "文件读不出来"降级成"还没有划线"，写入路径如果沿用这个降级结果，一次坏读就会把用户原有的
 * 划线全部换掉（实测：损坏的划线文件上新增一条，文件里只剩新那条，HTTP 仍返回 200）。
 *
 * - 不存在 / 空文件 → `null`：可以创建；
 * - 读得懂 → 文件里的原样对象；
 * - 读不懂 → 抛错，由调用方折算成一次明确的失败。
 *
 * @param {string} path
 * @returns {Promise<object|null>}
 */
export async function readReaderStoreForWrite(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new Error('划线文件无法读取，已停止写入以保留原数据。', { cause: error })
  }
  if (text.trim() === '') return null
  return assertWritableShape(parseStoreText(text, path), path)
}

/**
 * 原子写划线文件：临时文件 + {@link replaceStateFile}（已处理 Windows 上 rename 被占用句柄的
 * 退避重试）。临时名带 pid 与时间戳，并发写不会互相覆盖。
 *
 * 🔴 替换失败时**先删掉临时文件再抛** —— 留下半截 `.tmp` 会在用户的 analysis/ 里越积越多；
 * 此时目标文件仍是上一次的完整内容，没有被改坏。
 *
 * @param {string} path
 * @param {object} store 顶层对象（只取 `marks`；不是对象或 marks 不是数组时按空写）
 * @param {{replace?: (temporary: string, path: string) => Promise<void>}} [options] 替换实现，测试注入用
 * @returns {Promise<{schemaVersion: number, marks: object[]}>} 实际落盘的内容
 */
/** 见 library.js 的 temporarySequence：同毫秒并发的写必须有**独占的**临时名，否则 rename ENOENT。 */
let readerTemporarySequence = 0

export async function writeReaderStore(path, store, options = {}) {
  const replace = typeof options?.replace === 'function' ? options.replace : replaceStateFile
  // 责任放在写侧，而不是指望每个调用方都记得先严格读一次：这里再把关一次，
  // 任何一条漏掉的写入路径都不会把读完不出来的文件换成空内容。
  await assertReplaceableFile(path, { label: '划线文件', accept: raw => assertWritableShape(raw, path) })
  const body = { schemaVersion: READER_SCHEMA_VERSION, marks: marksOf(store) }
  await mkdir(dirname(path), { recursive: true })
  // 序号见 library.js 的 temporarySequence：只用 pid + 毫秒会让同毫秒的并发写撞名 → rename ENOENT。
  readerTemporarySequence += 1
  const temporary = `${path}.${process.pid}.${Date.now()}.${readerTemporarySequence}.tmp`
  await writeFile(temporary, JSON.stringify(body, null, 2), 'utf8')
  try {
    await replace(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  return body
}

/**
 * 造一条划线/笔记。id 与 createdAt 由这里给 —— 手写这两个字段迟早会漏一个。
 *
 * 不做校验、不抛错：本模块对坏数据的口径一贯是"降级读"（见 {@link resolveMarks}），
 * 写侧塞进来什么就存什么。
 *
 * `gloss` 是**选区即时释义**在划线那一刻留下的那一行译文（D160，用户裁定「划线后译文要留在
 * 段落旁边」）。它与 note 同路：随划线落盘、随划线导出、随论文删除一起消失。空串表示这条划线
 * 没有释义（老文件、或用户没等它译出来就划了）。
 *
 * @param {{blockId?: unknown, quote?: unknown, prefix?: unknown, suffix?: unknown, color?: unknown, note?: unknown, gloss?: unknown}} input
 * @returns {{id: string, blockId: string, quote: string, prefix: string, suffix: string, color: string, note: string, gloss: string, createdAt: string}}
 */
export function makeMark(input = {}) {
  return {
    id: randomUUID(),
    blockId: stringOf(input?.blockId),
    quote: stringOf(input?.quote),
    prefix: stringOf(input?.prefix),
    suffix: stringOf(input?.suffix),
    color: colorOf(input?.color),
    note: stringOf(input?.note),
    gloss: stringOf(input?.gloss),
    ...(stringOf(input?.parallelQuote) ? {parallelQuote:stringOf(input.parallelQuote)} : {}),
    ...(['source','translation'].includes(input?.sourceLanguage) ? {sourceLanguage:input.sourceLanguage} : {}),
    ...(Number.isSafeInteger(input.pdfPage) && input.pdfPage > 0 ? { pdfPage: input.pdfPage } : {}),
    // 一次跨块拖选落成的一组划线共用这个 id（D46）。**组只是标记，不是结构**：
    // 每条仍然是一个完整的划线条目，锚点/定位/高亮全都只看自己那一条。
    ...(stringOf(input?.groupId) ? { groupId: stringOf(input.groupId) } : {}),
    createdAt: new Date().toISOString(),
  }
}

/** 阅读顺序：先按块在文档里的先后，块内再按下标，最后按落盘顺序。不减法 —— 有序里带 Infinity。 */
function compareOrder(a, b) {
  if (a.position !== b.position) return a.position < b.position ? -1 : 1
  if (a.offset !== b.offset) return a.offset < b.offset ? -1 : 1
  return a.stored - b.stored
}

/**
 * 把存好的划线与**当前**块列表对起来。
 *
 * 纯函数：不碰磁盘、不改入参、不看时钟。每条返回都带解析结果：
 * - `anchor` —— `'exact'`（块还在且原话还在，见 {@link locateMark}）/ `'stale'`（块还在但
 *   原话已改）/ `'orphan'`（blockId 不在传入的块集合里）。后两档**照样返回条目**，绝不吞掉
 *   用户的划线；
 * - `stale` / `orphan` —— 上一条的两个布尔投影，给不方便比字符串的调用方（UI 与断言）；
 * - `offset` —— quote 在块**原文**里的下标；原文里定位不到时为 `-1`（译文命中、stale、orphan
 *   都是 -1，宁可说"对不上"也不给一个指向别处的错误位置）。
 *
 * 排序是阅读顺序：先按块在文档里的先后，块内按原文下标；同块内定位不到的排在定位得到的之后，
 * 位置完全相同的按落盘顺序（排序稳定）。
 *
 * 容错：顶层不是对象、`marks` 不是数组、条目不是对象，一律按"没有这条"处理；缺字段、多余字段、
 * 字段类型不对，全部降级到默认值而不是抛错 —— 坏一条不该让整篇的笔记都读不出来。
 *
 * @param {unknown} store {@link readReaderStore} 的产物
 * @param {unknown} blocks 当前块列表（blocks.js 的产物）
 * @returns {Array<object>} 每条划线/笔记 + `anchor` / `offset` / `stale` / `orphan`
 */
export function resolveMarks(store, blocks) {
  const blockList = Array.isArray(blocks) ? blocks : []
  const positions = blockPositions(blockList)
  const entries = []
  marksOf(store).forEach((mark, stored) => {
    if (mark === null || typeof mark !== 'object' || Array.isArray(mark)) return
    const blockId = stringOf(mark.blockId)
    const quote = stringOf(mark.quote)
    const prefix = stringOf(mark.prefix)
    const suffix = stringOf(mark.suffix)
    const position = positions.get(blockId)
    const orphan = position === undefined
    const pdfPage = Number.isSafeInteger(mark.pdfPage) && mark.pdfPage > 0 ? mark.pdfPage : null
    const anchor = orphan ? 'orphan' : pdfPage !== null && blockList[position].page === pdfPage ? 'exact' : anchorInBlock(blockList[position], quote, prefix, suffix)
    // 原文里的下标：原文命中就是它，命中不了（译文命中 / stale / orphan）一律 -1 ——
    // 让 UI 拿到一个"对不上原文"的 -1，而不是一个指向别处的错误位置。
    const offset = anchor === 'exact' ? locateInBlock(blockList[position], quote, prefix, suffix) : -1
    entries.push({
      position: orphan ? Number.POSITIVE_INFINITY : position,
      offset: offset < 0 ? Number.POSITIVE_INFINITY : offset,
      stored,
      entry: {
        id: stringOf(mark.id),
        blockId,
        quote,
        prefix,
        suffix,
        color: colorOf(mark.color),
        note: stringOf(mark.note),
        // 老文件没有这个字段 → 空串，面板与导出据此整行不出现（不是"显示一个空的行"）。
        gloss: stringOf(mark.gloss),
        ...(stringOf(mark.parallelQuote) ? {parallelQuote:stringOf(mark.parallelQuote)} : {}),
        ...(['source','translation'].includes(mark.sourceLanguage) ? {sourceLanguage:mark.sourceLanguage} : {}),
        ...(pdfPage !== null ? { pdfPage } : {}),
        // 跨块选区分组（D46）：老文件没有这个字段，下游据此按单条处理。
        ...(stringOf(mark.groupId) ? { groupId: stringOf(mark.groupId) } : {}),
        createdAt: stringOf(mark.createdAt),
        offset,
        anchor,
        stale: anchor === 'stale',
        orphan,
      },
    })
  })
  entries.sort(compareOrder)
  return entries.map(item => item.entry)
}

/**
 * 把解析结果摊成「笔记面板」要的线性列表：按**原文顺序**排列。
 *
 * 返回的就是 {@link resolveMarks} 的那些条目对象本身，只是换了顺序 —— 面板不必自己再排一次。
 * **不做过滤**：只划了线、没写笔记的条目同样是读者标过的位置，面板要能列出来。
 * 孤儿与 `stale` 条目（块内位置对不上）没有原文下标，统一排在各自块的最后。
 *
 * @param {unknown} resolved {@link resolveMarks} 的产物
 * @param {unknown} blocks 当前块列表
 * @returns {Array<object>} 同样这些条目，按原文顺序
 */
export function summarizeNotes(resolved, blocks) {
  const positions = blockPositions(blocks)
  const list = Array.isArray(resolved) ? resolved : []
  return list
    .map((mark, stored) => {
      const position = positions.get(stringOf(mark?.blockId))
      const offset = Number.isInteger(mark?.offset) && mark.offset >= 0 ? mark.offset : Number.POSITIVE_INFINITY
      return { position: position === undefined ? Number.POSITIVE_INFINITY : position, offset, stored, mark }
    })
    .sort(compareOrder)
    .map(item => item.mark)
}
