/**
 * 从**已有的事实**里补齐引用的 authors / year。
 *
 * 🔴 为什么需要它（实测数据，73 篇真实库）：`state.json` 里 authors 有 47 条、year 只有 5 条。
 * 于是 68 篇的引用全是 `n.d.`、26 篇连 `author` 字段都不出现 —— 生成不出一份可用的参考文献表。
 * 而**渲染器本身没问题**（拿一篇 authors+year 齐全的论文试，bibtex / APA / GB-T 都正确），
 * 所以这不是 export.js 的 bug，是**元数据覆盖率**的问题。
 *
 * 三个来源都是现成事实，不需要联网、不需要调模型：
 *   1. 记录自己身上的 `authors` / `year`（有就直接用，本模块不覆盖已填值）；
 *   2. **文件名**：入库时按 `作者 - 年份 - 标题` 命名，磁盘上 73/73 都带 ` - YYYY - `；
 *   3. 正文首个 heading（有的论文 Info dict 全空，标题只在正文里）。
 *
 * ⚠️ 这里**只补空字段**，绝不改写已经有的值 —— 记录上的值来自出版方元数据，比文件名准。
 */

import { readFile, readdir } from 'node:fs/promises'

import { authorsFromBlockList, titleFromBlockList } from './block-authors.js'
import { plainInlineText } from './inline-html.js'
import { splitAuthors, yearSegment } from './rename.js'

/** 文件名里的 `—— 年份` 分隔段：`作者 - 2024 - 标题`。 */
const YEAR_SEGMENT = /\s-\s((?:19|20)\d{2})\s-\s/

/**
 * 段尾的 `et al.` / `等`。
 *
 * 🔴 它**既是噪声也是信息**，两头都不能丢：
 *   - 当名字的一部分是错的：`author = {Prateek Chhikara et al.}` 把「还有别人」
 *     当成了一个人的姓，必须剥掉；
 *   - 但它同时是**「这篇不止一位作者」的唯一证据**。只剥不留标记，引用就会断言
 *     这是一篇单作者论文 —— 实测 29 篇被这么写成单作者，而其中 22 篇正文是多人署名
 *     （Mem0 正文 5 人、LoCoMo 9 人）。**错作者比没作者更糟**：写进综述就是错引。
 *
 * 所以剥掉名字、**留下一个 etal 标记**，交给渲染器决定怎么表达
 * （GB/T 7714 写「首位, 等」、APA 写「首位, et al.」、bibtex 写 `and others`）。
 */
const TRAILING_ET_AL = /[\s,;]*\bet\s+al\.?\s*$|[\s,;]*等\s*$/i

/** 一个作者名段：去掉段尾的 et al. 与首尾空白。 */
function cleanAuthorName(value) {
  return String(value ?? '').replace(TRAILING_ET_AL, '').trim()
}

/** 名字段里有没有 et al. 的样子（剥之前判）。 */
function hasEtAl(value) {
  return TRAILING_ET_AL.test(String(value ?? ''))
}

/**
 * 把 `作者 - 年份 - 标题` 拆开。缺哪段就返回空，**不猜**。
 *
 * 年份是唯一可靠的分界：没有 ` - YYYY - ` 就整段放弃（返回 null），
 * 而不是把 "LONGMEMEVAL - BENCHMARKING…" 的第一段当作者 —— 那是标题的一部分。
 *
 * @param {unknown} pdfName 文件名或主名（可带 .pdf）
 * @returns {{authors: string[], year: string}|null}
 */
export function metadataFromFileName(pdfName) {
  const name = String(pdfName ?? '').replace(/\.pdf$/i, '').trim()
  if (name === '') return null
  const match = name.match(YEAR_SEGMENT)
  if (match === null) return null
  const year = match[1]
  const head = name.slice(0, match.index ?? 0).trim()
  // `作者` 段可能是 `Prateek Chhikara et al.`（3 位以上作者的写法）：
  // 剥掉尾部的 et al. 得到首作者，同时记住「还有别人」。
  const authors = head === '' ? [] : splitAuthors(head).map(cleanAuthorName).filter(name => name !== '')
  return { authors, year, etal: head !== '' && hasEtAl(head) }
}

/**
 * 合成引用的元数据：**已填的优先，缺的才补**。
 *
 * @param {{authors?: unknown, year?: unknown, pdfName?: unknown, title?: unknown}} record
 * @param {{headingAuthors?: unknown, headingYear?: unknown}} [extra] 正文首块里的线索（可选）
 * @returns {{authors: string[], year: string, filledAuthors: boolean, filledYear: boolean}}
 */
export function citationMetadata(record = {}, extra = {}) {
  const cleared = new Set(Array.isArray(record?.clearedMetadata) ? record.clearedMetadata : [])
  const recorded = splitAuthors(record?.authors)
  const hasAuthors = recorded.length > 0
  const recordedYear = yearSegment(record?.year)
  const hasYear = recordedYear !== ''

  let authors = recorded
  let year = recordedYear
  // 记录自己有 ≥3 位作者时，渲染器已按「首位, 等」处理，不需要额外标记。
  let etal = false

  // ① 文件名：库里绝大多数记录只有它可用。
  if (!hasAuthors || !hasYear) {
    const fromName = metadataFromFileName(record?.pdfName)
    if (fromName !== null) {
      if (!hasAuthors && fromName.authors.length > 0) {
        authors = fromName.authors
        // 🔴 只有**从文件名补出来的**才需要 etal 标记：记录里那 47 条真实作者
        // 是完整名单（3 位以上渲染器自己会加「等」），不该被文件名压成一位。
        etal = fromName.etal
      }
      if (!hasYear) year = fromName.year
    }
  }

  // ② 正文里给的线索（调用方从首个 heading / 首块里取，仍只在缺的时候补）。
  if (authors.length === 0) {
    const fromHeading = splitAuthors(extra?.headingAuthors)
    if (fromHeading.length > 0) authors = fromHeading
  }
  if (year === '') {
    const fromHeading = yearSegment(extra?.headingYear)
    if (fromHeading !== '') year = fromHeading
  }

  return {
    authors: cleared.has('authors') ? [] : authors,
    year: cleared.has('year') ? '' : year,
    // 「还有更多作者，名单没拿到」：渲染器据此写「等 / et al. / and others」。
    // 与 authors.length >= 3 是两条独立的信号：这里是**名单不完整**，那里是**名单完整但太长**。
    etal: !cleared.has('authors') && etal,
    // 调用方据此知道哪些是补出来的（用于 notice / 诊断，不改变引用本身）。
    filledAuthors: !cleared.has('authors') && !hasAuthors && authors.length > 0,
    filledYear: !cleared.has('year') && !hasYear && year !== '',
  }
}

/**
 * 从块列表（`<主名>.content.json`）里取标题与作者。
 *
 * 🔴 这一层解决的是**「标题就是文件名」**那 14 条：它们从来没拿到过真标题，
 * 一直拿 `pdfName` 兜底，于是引用里出现
 * `Mofasshara Rafique, Laurent Bindschaedler. Mofasshara Rafique, Laurent Bindschaedlers - 2026 - ClawVM- ….pdf. 2026.`
 * —— 标题重复一遍文件名、还带 `.pdf`。
 *
 * 为什么不能复用 `titleFromBlocks`（translate-prompts.js）：它只认 `type === 'heading'` 的块，
 * 而**这个库 73/73 篇一个 heading 都没有**（块类型只有 text / ref_text / table / equation …）。
 * 所以这里按**位置**取：块列表里第 1 个 text 是标题、作者行紧随其后（见 block-authors.js）。
 *
 * 读不到块列表（老产物、MinerU 降级）就返回空 —— 调用方保留原值，绝不拿文件名冒充标题。
 *
 * @param {string} contentPath 块列表文件（`<主名>.content.json`）
 * @returns {Promise<{title: string, authors: string[], etal: boolean}>}
 */
export async function metadataFromBlocks(contentPath) {
  const path = typeof contentPath === 'string' ? contentPath.trim() : ''
  if (path === '') return { title: '', authors: [], etal: false }
  let blocks
  try {
    blocks = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { title: '', authors: [], etal: false }
  }
  if (!Array.isArray(blocks)) return { title: '', authors: [], etal: false }
  const title = titleFromBlockList(blocks, plainInlineText)
  const authored = authorsFromBlockList(blocks, plainInlineText)
  return { title, authors: authored.authors, etal: authored.etal }
}

/**
 * 一条文献记录 → 引用元数据。**所有读取路径共用这一个函数**。
 *
 * 🔴 为什么要收成一处（实测）：`Paper_library citation` 在工具侧拼输入，`Paper_library get`
 * 直接读记录 —— 同一条 Mem0，citation 拿到 5 位作者，get 只有首位并标「等」。
 * 差的不是数据，是两条路径各自拼了一遍输入。收成一个函数后**结构上不可能再漂**。
 *
 * 优先级（高 → 低），只补空字段、绝不覆盖已有值：
 *   ① 记录自己的值（来自出版方元数据，最准）；
 *   ② 块列表里的作者行（实测块 0 是标题、块 1 是完整作者行）；
 *   ③ 文件名 / `sourceDir` 里的磁盘规范名（只到「首作者 + et al.」的粒度）。
 *
 * ②必须在③之前：文件名只能给出首作者，块列表里有完整名单。
 *
 * @param {object} record 文献记录（authors / year / pdfName / sourceDir）。
 * @param {string} contentPath 块列表路径；没有就传空串。
 * @returns {Promise<object>} {@link citationMetadataWithDisk} 的产物，外加 `fromBlocks`，
 *   以及**相对记录**算的 `filledAuthors` / `filledYear`（调用方据此说「这是补出来的」）。
 */
export async function citationMetadataOfRecord(record, contentPath) {
  const fromBlocks = await metadataFromBlocks(contentPath)
  const recordedAuthors = Array.isArray(record?.authors) && record.authors.length > 0
  const recordedYear = yearSegment(record?.year) !== ''
  const blockAuthors = fromBlocks.authors
  const nameAuthors = metadataFromFileName(record?.pdfName)?.authors ?? []
  // 🔴 块列表**承认自己没拿全**（etal）而文件名给了更长的名单时，用文件名的。
  // 实测 ClawVM：两位作者分处两个文本块，块解析只拿到首位并标了 etal，而文件名
  // （来自出版方元数据）有完整两位 —— 此时优先块列表会把两人论文写成一人。
  // 只在这一种形状下换源：文件名名单更长，且块列表自己说了不完整。
  const preferFileName = blockAuthors.length > 0 && fromBlocks.etal === true && nameAuthors.length > blockAuthors.length
  const useBlockAuthors = !recordedAuthors && !preferFileName && blockAuthors.length > 0
  const citation = await citationMetadataWithDisk({
    authors: recordedAuthors
      ? record.authors
      : (useBlockAuthors ? blockAuthors : undefined),
    year: record?.year,
    pdfName: record?.pdfName,
    sourceDir: record?.sourceDir,
    sourcePdfPath: record?.sourcePdfPath,
    clearedMetadata: record?.clearedMetadata,
  })
  return {
    ...citation,
    // Completeness belongs to the selected author list, not a lower-priority source.
    etal: !record?.clearedMetadata?.includes('authors') && (useBlockAuthors ? fromBlocks.etal : citation.etal === true),
    // 「这个值不是记录里存的」—— 与 citationMetadataWithDisk 的 filled* 不同：
    // 后者只看它自己那一层，而这里要说清「相对原始记录补没补」。
    filledAuthors: !recordedAuthors && citation.authors.length > 0,
    filledYear: !recordedYear && citation.year !== '',
    fromBlocks,
  }
}

/**
 * 从 `sourceDir` 读**磁盘上的规范文件名**，再合成一次元数据。
 *
 * 🔴 为什么需要第二层（实测数据）：`state.json` 里的 `pdfName` 是**入库那一刻**的旧名，
 * 73 篇里只有 9 篇带 ` - YYYY - `；而同一批论文**磁盘上的**文件名 73/73 都带 ——
 * 那是改名功能上线后规范化的结果，只是没回写进记录（`bind` 按内容哈希比对，
 * 明确回「已是最新」，本来就不会刷新显示名）。
 *
 * 实测代价：73 篇顺序 `readdir` 共 **6 ms**（并行 1 ms），所以走读时合成而不是一次性脚本 ——
 * 以后新增的论文也自动受益，不需要再跑一次迁移。
 *
 * 磁盘名拿不到（目录被删、没绑 sourceDir、没有 PDF）时**原样退回**上一层的结果，不报错：
 * 引用少一个年份不该让导出失败。
 *
 * @param {{authors?: unknown, year?: unknown, pdfName?: unknown, sourceDir?: unknown}} record
 * @param {{headingAuthors?: unknown, headingYear?: unknown}} [extra]
 * @returns {Promise<{authors: string[], year: string, filledAuthors: boolean, filledYear: boolean, fromDiskName: string}>}
 */
export async function citationMetadataWithDisk(record = {}, extra = {}) {
  const base = citationMetadata(record, extra)
  // 两样都齐了就不碰磁盘 —— 这是绝大多数「元数据完整」的论文的路径。
  if (base.authors.length > 0 && base.year !== '') return { ...base, fromDiskName: '' }
  const dir = typeof record?.sourceDir === 'string' ? record.sourceDir.trim() : ''
  if (dir === '') return { ...base, fromDiskName: '' }
  let diskName = ''
  try {
    const entries = await readdir(dir)
    const pdfs = entries.filter(name => name.toLowerCase().endsWith('.pdf'))
    const sourceName = typeof record?.sourcePdfPath === 'string' ? record.sourcePdfPath.split(/[\\/]/).at(-1) : ''
    const expected = sourceName || record?.pdfName
    const matching = typeof expected === 'string' ? pdfs.find(name => name.toLowerCase() === expected.toLowerCase()) : undefined
    // A known source takes priority. Ambiguous neighbouring PDFs cannot supply publication facts.
    const candidate = matching ?? (!sourceName && pdfs.length === 1 ? pdfs[0] : '')
    diskName = YEAR_SEGMENT.test(candidate) ? candidate : ''
  } catch {
    return { ...base, fromDiskName: '' }
  }
  if (diskName === '') return { ...base, fromDiskName: '' }
  const merged = citationMetadata({ ...record, pdfName: diskName }, extra)
  return {
    ...merged,
    // 后一层可能只是把同一个值重新算出来，filled* 以「原始记录缺不缺」为准。
    filledAuthors: base.filledAuthors || merged.filledAuthors,
    filledYear: base.filledYear || merged.filledYear,
    etal: base.etal || merged.etal,
    fromDiskName: diskName,
  }
}
