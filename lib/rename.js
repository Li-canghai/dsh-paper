/**
 * 按论文元数据生成文件名（D156，参考 Zotero 的 "Rename File from Parent Metadata"）。
 *
 * 本模块是**纯函数**：只回答「给定元数据，文件名应该是什么」。真正搬家在
 * `rename-document.js` —— 那边的 9 个文件、三处记录都靠这里算出来的主名。
 *
 * 🔴 **磁盘名与显示名是同一个名字**（与 Zotero 不同：Zotero 的文件名与条目标题是两回事）。
 * 本插件的 `pdfName` 同时是 9 个资产的主名，两套名字只会让「侧栏显示的」与「盘上的」对不上。
 *
 * 默认模板抄 Zotero 的默认值：
 *   `{{ firstCreator suffix=" - " }}{{ year suffix=" - " }}{{ title truncate="100" }}`
 * 即 `作者 - 年份 - 标题`，缺字段时该段整个省略（不是留个空格）。
 */

/** 标题在文件名里的上限（Zotero 默认 100）。超出按**词边界**截断，再退到硬截断。 */
export const MAX_TITLE_CHARS = 100
/** 主名总长上限。Windows 单段 255 是文件系统限制，这里留出后缀与临时文件名的余量。 */
export const MAX_STEM_CHARS = 150
/** 作者超过这个数就写「第一作者 et al.」（Zotero 的 firstCreator 是 1–2 位）。 */
export const ET_AL_THRESHOLD = 3

/**
 * Windows 保留设备名（大小写不敏感，且**带扩展名也算**：`CON.pdf` 同样打不开）。
 * 命中时加下划线，而不是整个换名 —— 保留用户认得出的部分。
 */
const RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
])

/**
 * 非法字符分三类处理，**不是一律换下划线** —— 一律换会让 `STALE: Can…Valid?`
 * 变成 `STALE_ Can…Valid_`，那些尾下划线既不是原文也不好看（用户实测反馈）。
 */

/** 冒号多为副标题分隔（`STALE: Can…`）→ 换成 ` - `，与 Zotero 观感一致。 */
const SUBTITLE_PATTERN = /\s*:\s*/g

/** 句末标点在文件名里没有意义 → 直接去掉，而不是留下刺眼的 `_`。 */
const TRAILING_PUNCT_PATTERN = /[?!]+/g

/**
 * 其余 Windows 非法字符（`< > " / \ | *`）**加控制字符** → 下划线。
 *
 * 🔴 控制字符最容易漏：从 PDF 元数据读出来的 Title 里带上一个 \x00 或换行，
 * 肉眼看着是空的，落盘时却直接失败。
 */
const ILLEGAL_PATTERN = /[<>"/\\|*\u0000-\u001f]/g

/** 折叠空白：换行/制表/连续空格都压成单个空格，两头去干净。 */
function collapseSpaces(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 把任意字符串清洗成一个可用的文件名片段。
 *
 * @param {unknown} value
 * @returns {string} 清洗后的片段；没有可用内容时返回空串
 */
export function sanitizeSegment(value) {
  const collapsed = collapseSpaces(value)
  if (collapsed === '') return ''
  // 🔴 这里**不**剥结尾的点：`et al.` 是 Zotero 默认格式里的合法结尾，
  // 逐段剥会把它变成 `et al`。结尾点只在**最终主名**上剥一次（见 buildStem）。
  const cleaned = collapsed
    // 副标题分隔符：先换成分隔号，比下划线可读。
    .replace(SUBTITLE_PATTERN, ' - ')
    // 句末标点直接去掉。
    .replace(TRAILING_PUNCT_PATTERN, '')
    // 其余非法字符换成下划线，而不是直接删 —— 直接删会让 "a/b" 变成 "ab"，
    // 两个不同的字段可能就此撞成同一个名字。
    .replace(ILLEGAL_PATTERN, '_')
  // 🔴 上面的替换会引入连续空格（`A:  B` → `A -  B`），必须再折一次。
  // 末尾的 ` - ` 只是分隔符残渣（`Title:` 不该变成 `Title -`），一并去掉。
  return collapseSpaces(cleaned).replace(/\s*-\s*$/, '').trim()
}

/**
 * 截断标题。优先在**词边界**断开，避免把单词劈成两半；找不到合适边界才硬截。
 *
 * @param {string} text 已清洗的标题
 * @param {number} limit
 */
export function truncateTitle(text, limit = MAX_TITLE_CHARS) {
  const value = String(text ?? '')
  const bound = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MAX_TITLE_CHARS
  if (value.length <= bound) return value
  const cut = value.slice(0, bound)
  const lastSpace = cut.lastIndexOf(' ')
  // 词边界太靠前（只截到一个字）就不值得为了美观把标题砍太狠，退到硬截断。
  if (lastSpace >= Math.floor(bound * 0.6)) return cut.slice(0, lastSpace).trim()
  return cut.trim()
}

/**
 * 作者串的分隔符。**必须同时认这三种**（实测踩过）：
 *
 *   `,`  —— 多数出版方
 *   `;`  —— 🔴 **arXiv/pikepdf 产出的 PDF 用这个**：`Hanxiang Chao; Yihan Bai; …`
 *   `、`  —— 中文文献
 *
 * 🔴 只按逗号拆的后果不是"少拆一个"，而是**整串被当成一个作者**：既不写 `et al.`、
 * 又把五位作者全塞进文件名（实测那两篇 arXiv 论文就是这样，名字长到侧栏换行）。
 */
const AUTHOR_SEPARATORS = /[;；、]/

/** 逗号：**语境相关** —— 分号不在场时它是作者分隔符；分号在场时它是 `姓, 名` 的间隔。 */
const COMMA_SEPARATORS = /[,，]/

/** 作者字段里的连接词：整段就是它、或**段首**带它（`and Jones`）都要剥掉。 */
const NOT_A_NAME = new Set(['and', '&', 'et al', 'et al.', '等'])
const LEADING_CONJUNCTION = /^(and|&|et\s+al\.?|等)\s+/i

/**
 * 作者段（Zotero 的 firstCreator）：1–2 位列全名，3 位及以上写「第一作者 et al.」。
 *
 * @param {unknown} authors 字符串数组，或分隔的字符串（逗号/分号/顿号都认）
 * @returns {string}
 */
export function creatorSegment(authors) {
  const list = splitAuthors(authors)
  if (list.length === 0) return ''
  if (list.length === 1) return list[0]
  if (list.length < ET_AL_THRESHOLD) return list.join(', ')
  return list[0] + ' et al.'
}

/**
 * 数组中的逗号属于作者名（含机构名与个人后缀）；字符串中的逗号可分隔作者。
 * 数组元素中的分号串仍按 {@link AUTHOR_SEPARATORS} 拆，兼容 PDF Author 的旧输入。
 *
 * 🔴 存在的理由（实测踩过）：调用方拿到 PDF 的 `Author` 字段是个**分号串**，
 * 如果直接写成 `[author]` 包成单元素数组，分隔符拆分就被整个绕过了 ——
 * 于是五位作者全塞进文件名、还不写 `et al.`。所有组装作者的地方都必须过这个函数。
 *
 * @param {unknown} authors
 * @returns {string[]}
 */
export function splitAuthors(authors) {
  if (!Array.isArray(authors)) return typeof authors === 'string' ? splitOneAuthorString(authors) : []
  return authors.filter(author => typeof author === 'string').flatMap(value =>
    AUTHOR_SEPARATORS.test(value) ? splitOneAuthorString(value) : [collapseSpaces(value)])
    .filter(value => value !== '' && !NOT_A_NAME.has(value.toLowerCase()))
}

/**
 * 拆**一个**作者字符串。
 *
 * 🔴 分号优先，逗号是语境相关的（实测踩过）：
 *   - 有分号 → 分号是作者分隔符，剩下的逗号是 `姓, 名`（`Smith, John; Jones, Mary`）；
 *   - 没分号 → 逗号才是作者分隔符（`He, Zhang` 是两位作者）。
 *
 * 🔴 有分号时**必须**把 `姓, 名` 转成 `名 姓`，否则文件名里会出现 `Smith, John et al.`
 * 这种半截反转的名字 —— 两种约定混在一起看。
 */
function splitOneAuthorString(value) {
  const text = String(value ?? '')
  const hasSemicolon = AUTHOR_SEPARATORS.test(text)
  const parts = hasSemicolon ? text.split(AUTHOR_SEPARATORS) : text.split(COMMA_SEPARATORS)
  const out = []
  for (const part of parts) {
    // 段首连接词剥掉：`; and Jones` 里的 `and` 是连接词、不是姓氏的一部分。
    const cleaned = collapseSpaces(part).replace(LEADING_CONJUNCTION, '').trim()
    // 整段就是连接词、或剥完变空，都不是作者。
    if (cleaned === '' || NOT_A_NAME.has(cleaned.toLowerCase())) continue
    // 有分号时逗号是 `姓, 名`：恰好一个逗号才反转（多于一个说不清，原样保留）。
    if (hasSemicolon) {
      const halves = cleaned.split(COMMA_SEPARATORS).map(half => half.trim()).filter(half => half !== '')
      if (halves.length === 2) { out.push(`${halves[1]} ${halves[0]}`); continue }
    }
    out.push(cleaned)
  }
  return out
}

/**
 * 从各种日期形态里取四位年份。
 *
 * 认 `2024` / `2024-01-02` / `2024/01` / `D:20240410211143Z`（PDF 的 CreationDate 形状）。
 * 取不出**合理范围**内的年份就返回空串 —— 宁可不要这一段，也不要一个 "0000"。
 *
 * @param {unknown} value
 * @returns {string} 四位年份，或空串
 */
export function yearSegment(value) {
  const text = collapseSpaces(value)
  if (text === '') return ''
  // 🔴 PDF 的 CreationDate 是 `D:YYYYMMDDHHmmSS±HH'mm'`（实测 `D:20231207093248+08'00'`），
  // 年份**紧跟着月份数字**。必须最先单独认这一种，否则下面那条"前后不得再有数字"的
  // 防误判守卫会把这个主格式整个拒掉 —— 而它恰恰是 PDF 日期最常见的形状。
  const pdfDate = text.match(/D:\s*((?:19|20)\d{2})\d{2}\d{2}/)
  if (pdfDate !== null) return pdfDate[1]
  const match = text.match(/(?:^|[^0-9])((?:19|20)\d{2})(?:[^0-9]|$)/)
  if (match === null) return ''
  // 前后再各挡一位数字：'12024' 这类五位数字会被上面的正则从第二位起匹配到 '2024'，
  // 那是别人的年份/页码，不是这篇的出版年。
  const index = text.indexOf(match[1])
  if (index > 0 && /[0-9]/.test(text[index - 1])) return ''
  if (index + 4 < text.length && /[0-9]/.test(text[index + 4])) return ''
  return match[1]
}

/**
 * 主名的标题下限：作者/年份把预算吃光时先收紧作者，标题至少留这么多。
 *
 * 🔴 以前是 `Math.max(20, room)` —— 只保证「标题至少 20」，没人管**总长**：一个 200 字符的
 * 机构名作者配普通题名，主名直接到 226（审查 F31 实测）。预算是整体的，下限不能替代收口。
 */
const MIN_TITLE_CHARS = 20

/**
 * 作者段最多占主名的三分之一。
 *
 * 余下三分之二留给标题：作者本身过长时（机构名列表、整段 Author 字段）保留一个可读前缀，
 * 而不是让标题只剩 20 个字符、文件名全长还顶着上限。
 */
const CREATOR_SHARE = 1 / 3

/**
 * 按**最终主名**的预算拼 `作者 - 年份 - 标题`。
 *
 * 分隔符 ` - `（3 字符）每次拼接都算进预算；放不下时作者段按固定次序让步：
 *   ① 收到 `CREATOR_SHARE` 的份额 → ② 只留年份 → ③ 只剩标题。
 * 标题永远保留（它才是识别依据），返回值保证不超过 `bound`。
 *
 * @param {string} creator 已清洗的作者段（可空）
 * @param {string} year 四位年份（可空）
 * @param {string} title 已清洗的标题（非空）
 * @param {number} bound 主名总长上限
 * @returns {string}
 */
function fitStem(creator, year, title, bound) {
  const minimum = Math.min(MIN_TITLE_CHARS, title.length)
  const compose = (creatorPart, yearPart) => {
    const head = [creatorPart, yearPart].filter(part => part !== '').join(' - ')
    const prefix = head === '' ? '' : head + ' - '
    const room = bound - prefix.length
    return room >= minimum ? prefix + truncateTitle(title, room) : ''
  }
  const direct = compose(creator, year)
  if (direct !== '') return direct
  // 固定段把预算吃光了才会走到这里。分母里的年份不参与收缩（4 个字符总要留）。
  const roomForCreator = Math.floor(bound * CREATOR_SHARE) - (year === '' ? 0 : year.length + 3)
  const shrunk = roomForCreator > 0 ? truncateTitle(creator, roomForCreator) : ''
  for (const [nextCreator, nextYear] of [[shrunk, year], ['', year], ['', '']]) {
    const solved = compose(nextCreator, nextYear)
    if (solved !== '') return solved
  }
  return truncateTitle(title, bound)
}
/**
 * 由元数据算出一个文件名主名（不含扩展名）。
 *
 * 回退链（缺哪段省略哪段，**不是**填空占位）：
 *   1. `作者 - 年份 - 标题`
 *   2. 没有作者 → `年份 - 标题`
 *   3. 都没有   → `标题`
 *   4. 连标题都没有 → 返回空串，调用方据此**放弃改名**
 *      （绝不用 id 当名字覆盖掉用户认得出的原文件名）。
 *
 * @param {{title?: unknown, authors?: unknown, year?: unknown}} [metadata]
 * @param {{titleLimit?: number, maxChars?: number}} [options]
 * @returns {string} 主名；信息不足时为空串（调用方必须当「不改名」处理）
 */
export function buildStem(metadata = {}, options = {}) {
  const bound = Number.isFinite(options.maxChars) && options.maxChars > 0 ? Math.floor(options.maxChars) : MAX_STEM_CHARS
  const title = truncateTitle(sanitizeSegment(metadata?.title), options.titleLimit)
  // 标题是唯一必需项：没有它就没有改名的依据。
  if (title === '') return ''
  const creator = sanitizeSegment(creatorSegment(metadata?.authors))
  const year = yearSegment(metadata?.year)
  let stem = fitStem(creator, year, title, bound)
  // 🔴 结尾的点与空格在 Windows 上会被静默吃掉（"名字." 存进去读出来是 "名字"），
  // 于是「盘上的名字」与「记录里的名字」对不上，路径派生全部错位。只在最终主名上剥一次 ——
  // 逐段剥会把 Zotero 默认格式里的 `et al.` 变成 `et al`。
  stem = stem.replace(/[. ]+$/, '')
  if (stem === '') return ''
  // Windows 保留设备名：加下划线而不是换名字。
  if (RESERVED_NAMES.has(stem.toLowerCase())) stem = stem + '_'
  return stem
}

/**
 * 用户直接键入的主名清洗（D181）。
 *
 * 🔴 与 {@link buildStem} 的分工：那个从**元数据**造名字，缺标题就整段省略；这个只清洗
 * **用户已经打出来的那一串**。所以「打出来却洗成空」不是"省略"，而是**拒绝** ——
 * 悄悄改成别的名字（或退回原名）会让用户以为自己打的字生效了。
 *
 * 复用 {@link sanitizeSegment} 的全部规则（冒号换分隔、非法字符换下划线、空白折叠），
 * 再补三条只有"人打的字"才会踩的边界：
 *   1. 用户可能整串就是 `xxx.pdf`：扩展名由调用方拼，这里剥掉，免得产出 `xxx.pdf.pdf`；
 *   2. 结尾的点与空格在 Windows 上会被静默吃掉，最终主名必须干净；
 *   3. Windows 保留名加下划线（与 buildStem 同款，否则文件打不开）。
 *
 * 超长**不在这里截断**：那是 {@link MAX_STEM_CHARS} 在上层的判定（返回 reason: 'too-long'），
 * 静默截断用户打的字比报错更坏。
 *
 * @param {unknown} value 用户键入的原始字符串
 * @returns {{ok: true, stem: string} | {ok: false, reason: 'empty' | 'too-long', stem: string}}
 */
export function sanitizeStemInput(value) {
  // 剥扩展名放在清洗**之前**：用户可能打的是「Foo.pdf」，而 sanitizeSegment 会把点留着。
  const withoutExtension = collapseSpaces(value).replace(/\.pdf$/i, '')
  let stem = sanitizeSegment(withoutExtension)
  // 结尾的点与空格：Windows 会静默吃掉，记录与磁盘就此对不上（与 buildStem 同一条理由）。
  stem = stem.replace(/[. ]+$/, '')
  if (stem === '') return { ok: false, reason: 'empty', stem: '' }
  if (stem.length > MAX_STEM_CHARS) return { ok: false, reason: 'too-long', stem }
  if (RESERVED_NAMES.has(stem.toLowerCase())) stem = stem + '_'
  return { ok: true, stem }
}

/**
 * 撞名时追加区分后缀。
 *
 * 🔴 用**内容短哈希**而不是 `(2)` 计数器：计数器依赖「当前目录里有什么」，
 * 并发或重试时会算出不同的名字；短哈希是确定性的 —— 同一个 id 永远得到同一个后缀，
 * 重复调用幂等。
 *
 * @param {string} stem 主名（已清洗）
 * @param {string} documentId 该 PDF 的 sha256
 * @returns {string}
 */
export function disambiguateStem(stem, documentId) {
  const id = typeof documentId === 'string' ? documentId : ''
  const suffix = id === '' ? 'dup' : id.slice(0, 6)
  const base = String(stem ?? '').trim() === '' ? 'document' : String(stem).trim()
  // 后缀本身是 ` (<hash>)`：空格 + 左括号 + 右括号 = 3 个字符，不是 2（审查 F31：曾算出 151）。
  const room = Math.max(1, MAX_STEM_CHARS - suffix.length - 3)
  return base.slice(0, room) + ' (' + suffix + ')'
}

/**
 * 两段主名是否相同（判断「值不值得改名」）。
 *
 * 🔴 **只比主名，不比整个文件名**：调用方给的是 `pdfName`（含 `.pdf`），
 * 元数据算出来的是主名（不含）。比错口径会让每次解析都判成「要改名」。
 *
 * @param {string} currentName 当前 `pdfName`（可含扩展名）
 * @param {string} nextStem 新主名（不含扩展名）
 */
export function isSameStem(currentName, nextStem) {
  const current = String(currentName ?? '').replace(/\.pdf$/i, '')
  return current === String(nextStem ?? '')
}

/**
 * 把任意来源的元数据收成受限形状，供写入文档记录。
 *
 * 🔴 **只收这三个键**：文档记录会进 state.json 与 manifest，放任`传入什么存什么`
 * 会让来源方的内部字段（sourceType、下载 URL、临时路径）漏进长期存储。
 * 空值一律不挂 —— 让「记录上有哪些键」自己表达「拿到了什么」。
 *
 * @param {unknown} value
 * @returns {{title?: string, authors?: string[], year?: string}}
 */
export function cleanRenameMetadata(value) {
  const out = {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  const title = collapseSpaces(value.title)
  if (title !== '') out.title = title
  // 🔴 用 splitAuthors 而不是自己 split(',').：分号串（arXiv 的 Author 字段就是）不拆开的话，
  // 五位作者会被当成**一个**作者名存进记录，后面每个消费方都得再处理一次。
  const authors = splitAuthors(value.authors)
  if (authors.length > 0) out.authors = authors
  const year = yearSegment(value.year)
  if (year !== '') out.year = year
  return out
}
