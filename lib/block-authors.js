/**
 * 从 MinerU 的**块列表**里取论文标题与作者行。
 *
 * 🔴 为什么不能用 `titleFromBlocks` 那一套：它只认 `type === 'heading'` 的块。而这个库
 * **73/73 篇一个 heading 都没有** —— 实测块类型分布是 text 13055 / ref_text 4128 /
 * page_number 1441 / header 721 / table 671 / … 没有 heading。所以「找标题」在这里
 * 必须按**位置**而不是按类型：块 0 就是标题、块 1 就是作者行，实测 6 篇抽样全部命中。
 *
 * 作者行有三种真实形状（都实测到过）：
 *   1. 逗号分隔，末位带 and —— `Prateek Chhikara, Dev Khant, and Deshraj Yadav`
 *   2. 带脚注编号 —— `Hanxiang Chao<sup>1</sup>, Yihan Bai<sup>1</sup>, …`
 *   3. **没有分隔符、靠空格并排** —— `Adyasha Maharana1 Dong-Ho Lee2 Sergey Tulyakov3`
 *   4. 名字后面直接跟单位 —— `Mofasshara Rafique Independent Researcher Switzerland`
 *
 * 第 3、4 种**无法可靠拆开**（"Dong-Ho Lee" 本身含空格），所以这里的原则是：
 * **能干净拆开就拆，拆不干净就只取第一个可信名字 + 标 etal**，
 * 绝不把一整串单位和邮箱当成一个作者名，也绝不断言这是单作者论文。
 */

/** 块列表里前几个内容块的类型（作者行与标题都是普通 text）。 */
const TEXT_BLOCK = 'text'
/**
 * 一眼就是**署名行 / 单位行**的块 —— 它们出现在标题该在的位置，但不能当标题用。
 *
 * 🔴 三条判据都要求**结构标记**，不靠词表猜标题语义：普通论文标题（哪怕全是专有名词）
 * 不会被这三条里的任何一条命中；而署名行与单位行几乎必然命中①或②。
 * 宁可漏判（保留上游原值），也不要把一个真标题误杀成空串。
 */
const AUTHOR_LINE_TITLE = new RegExp([
  // ① 残留上标/脚注星号：`Chen1∗`、`Chao1†`。
  // ⚠️ 只认**星号/剑号/号**，不认上标数字 —— 数字在真标题里太常见（`The Compaction Cliff`），
  // 而 SubtleMemory 那种其实**有**真标题的块正是被数字规则误杀过一次（实测）。
  /[\u2217*\u2020\u2021]/.source,
  // ② 单位机构名（与 NOT_AUTHOR_SEGMENT 同一张词表，避免两处判定分叉）。
  /\b(?:University|Universit\w*|Institute|College|School|Department|Laborator\w*)\b/.source,
  // ③ `1 机构 2 机构` 编号单位串：行首就是编号、且本块很短（真正的单位行不会长）。
  // 长度限制在这里，是因为长块里行首编号可能只是版式残留。
  /^\d+\s+\S/.source,
].join('|'), 'i')
/**
 * 作者名里**绝不会**出现的机构词。用来否掉「名字 + 单位」整串被当成作者名。
 * 与 `NOT_AUTHOR_SEGMENT` 的机构词表同源，只是这里判的是「**含**」而不是「以…开头」。
 */
const INSTITUTION_NAME = /\b(?:University|Universit\w*|Institute|College|School|Department|Laborator\w*|Research\w*|Corp\w*|DeepMind|Carnegie|Stanford|Harvard|Berkeley)\b/i
/** 只在前若干块里找：标题与作者必然在开头。 */
const HEAD_BLOCKS = 6

/**
 * 剥掉脚注标记：`Hanxiang Chao1` / `Hanxiang Chao1∗` / `Dev Khant2*†` → 只剩名字。
 *
 * MinerU 把 `<sup>1∗</sup>` 折成纯文本后，编号与星号会**直接粘在姓后面**，
 * 于是 `splitAuthors` 拆出来的是 `Rui Sheng3` 这种东西 —— 看着像名字，其实是名字+脚注。
 * 星号/剑号/编号都要认，而且要在**拆段之前**就把它们去掉。
 */
const DANGLING_FOOTNOTE = /[\s\u00b9\u00b2\u00b3\u2070-\u2079]*[0-9\u00b9\u00b2\u00b3\u2070-\u2079\u2217*\u2020\u2021\u00a7\u00b6,#\\]+$/
/**
 * 一眼就不是作者的段：邮箱、单位、机构名，以及**结构标题**。
 *
 * 最后那一类容易漏：块列表里 `Abstract` 常常紧跟作者行（实测 ClawVM），而它既是
 * text 块、又短、还首字母大写 —— 会被当成一个作者名。
 */
const NOT_AUTHOR_SEGMENT = /^\s*(?:University|Universit\w*|Institute|College|School|Department|Laborator\w*|Research\w*|Inc\.?|Ltd\.?|Corp\w*|Google|Microsoft|Meta|OpenAI|Anthropic|DeepMind|Amazon|Apple|NVIDIA|Tencent|Alibaba|Baidu|ByteDance|Huawei|San\s+Diego|New\s+York|Los\s+Angeles|Boston|Seattle|London|Beijing|Shanghai|Hangzhou|Shenzhen|USA|UK|China)\b/i
/** 整段就是邮箱（`a@b.com`）—— 这种段不是作者名。 */
const EMAIL_ONLY = /^[^@\s]+@[^@\s]+$/
/**
 * 段**末尾**的单位尾巴：`Mofasshara Rafique Independent Researcher Switzerland` 里
 * 从 `Independent` 起就不是名字了。名字段本身不会包含这些词。
 */
const INSTITUTION_TAIL = /\s+(?:Independent|Researcher|University|Universit\w*|Institute|College|School|Department|Laborator\w*|Research\w*|Inc\.?|Ltd\.?|Corp\w*|Switzerland|China|USA|UK|Germany|France|Japan|Korea|Canada|San\s+Diego|New\s+York|Los\s+Angeles|Boston|Seattle|London|Beijing|Shanghai|Hangzhou|Shenzhen)\b.*$/i
/**
 * 邮箱 / 花括号占位符尾巴：`Julian McAuley University … {yuh127, yuw164}`。
 * 它与单位尾巴同理 —— 从邮箱起就不属于这个作者名了。
 */
const EMAIL_TAIL = /\s*(?:\{[^}]*\}?|[\w.+-]+@[\w.-]+).*$/
/** 结构标题 / 编号小节：它们出现在作者行之后，绝不能当作者名。 */
const STRUCTURAL_HEADING = /^(?:abstract|摘要|introduction|引言|keywords|关键词|ccs concepts|conclusion|references|acknowledg\w*|\d+(?:\.\d+)*\s+\S)/i
/** 像人名的段：至少两个「词」，且每个词首字母大写或含连字符/撇号。 */
const NAME_LIKE = /^[A-Z\u00c0-\u024f][\w\u00c0-\u024f'’.-]*(?:\s+[A-Z\u00c0-\u024f][\w\u00c0-\u024f'’.-]*){1,3}$/
/** 标题不像标题的判据：太长、含邮箱、含 `@`、纯数字。 */
const MAX_TITLE_CHARS = 300
/**
 * 作者行长度上限。作者行是**短块**：实测最长的一行（Momot 那类带单位与邮箱占位符的）
 * 也只有 140 字符上下；而摘要正文动辄上千。超过这个长度就说明已经进正文了。
 */
const MAX_AUTHOR_LINE_CHARS = 600
/**
 * 作者行的词数上限。署名行是「名字列表」，再长也就几十个词；
 * 摘要正文动辄上百词 —— 这个判据比字符数更稳（实测 ClawVM 摘要 1500+ 字符）。
 */
const MAX_AUTHOR_LINE_WORDS = 60

function blockText(block) {
  if (!block || typeof block !== 'object') return ''
  const value = typeof block.text === 'string' ? block.text : (typeof block.sourceText === 'string' ? block.sourceText : '')
  return value.replace(/\s+/g, ' ').trim()
}

/** 前若干个 text 块（按正文顺序）。 */
function leadingTexts(blocks, limit = HEAD_BLOCKS) {
  const out = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue
    if (block.type !== TEXT_BLOCK) continue
    const text = blockText(block)
    if (text === '') continue
    out.push(text)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 从块列表里取论文标题。
 *
 * 按位置取第一个 text 块，但过三道否决：太长、含邮箱、或本身就是结构标题（Abstract 等）。
 * 被否决就继续看下一块；都不行返回空串（调用方据此保留原样，**绝不拿文件名冒充标题**）。
 *
 * @param {unknown[]} blocks 整篇的块（顺序即正文顺序）
 * @param {(text: string) => string} [flatten] 行内 HTML 折叠（生产用 plainInlineText）
 * @returns {string}
 */
export function titleFromBlockList(blocks, flatten) {
  const clean = typeof flatten === 'function' ? flatten : value => value
  for (const raw of leadingTexts(blocks)) {
    const text = clean(raw).replace(/\s+/g, ' ').trim()
    if (text === '' || text.length > MAX_TITLE_CHARS) continue
    if (text.includes('@')) continue
    if (/^\d+$/.test(text)) continue
    // 结构标题（Abstract / 摘要 / 1 Introduction）不是论文名。
    if (/^(?:abstract|摘要|introduction|引言|1\s+introduction)\b/i.test(text)) continue
    // 🔴 作者行/单位行冒充标题：这类块位置在首块，但它们**不是**论文名。
    // 实测 AgentPoison 的块 0 是 `Zhaorun Chen1∗, Zhen Xiang2, … 1University of Chicago, …`，
    // SubtleMemory 的块 0 是 `1 Harbin Institute of Technology 2 Shanghai AI Laboratory…`。
    // 放它们过去会让引用写出「Zhaorun Chen, 等. Zhaorun Chen1∗, Zhen Xiang2, …」——
    // 比「标题是文件名」更糟：文件名至少不会是一句错误断言。
    // 判据要**窄**（宁可漏判、交回上游保留原值），所以三条都要求结构标记，不是靠词表猜：
    //   ① 带残留 `<sup>`/上标数字或脚注星号 —— 论文标题里不会有；
    //   ② 出现单位机构名；
    //   ③ 形如 `1 机构 2 机构` 的编号单位串。
    if (AUTHOR_LINE_TITLE.test(text)) continue
    return text
  }
  return ''
}

/**
 * 从块列表里取作者。
 *
 * @param {unknown[]} blocks
 * @param {(text: string) => string} [flatten]
 * @returns {{authors: string[], etal: boolean, source: string}}
 *   `etal` 为真表示「还有没拿到的作者」—— 渲染器据此写「等 / et al.」。
 */
export function authorsFromBlockList(blocks, flatten) {
  const clean = typeof flatten === 'function' ? flatten : value => value
  const texts = leadingTexts(blocks)
  // 作者行一定在标题之后，所以从第 2 块开始找；每块都试，取第一个拆得出人名的。
  for (let index = 1; index < texts.length; index += 1) {
    const flat = clean(texts[index]).replace(/\s+/g, ' ').trim()
    if (flat === '') continue
    // 🔴 **作者行是短块**，但阈值不能太小：带单位与邮箱占位符的那行实测也有 300+ 字符
    // （`Mofasshara Rafique Independent Researcher Switzerland <sub>…</sub>…`）。
    // 摘要正文动辄上千，所以这条只用来拦正文，不用来拦作者行。
    if (flat.length > MAX_AUTHOR_LINE_CHARS) continue
    // 摘要正文还有一个更强的判据：**长句**。作者行没有句号、也没有上百个词。
    if (flat.split(' ').length > MAX_AUTHOR_LINE_WORDS) continue
    // 🔴 不能因为「含 @」就跳过整块：作者行常常**同时**带邮箱占位符
    // （实测 `Yuanzhe Hu, Yu Wang, Julian McAuley … {yuh127, yuw164, jmc…}`），
    // 跳过它就等于把这批论文的作者整段丢掉，然后下一块 `Datasets Source Code` 被当成作者。
    // 只在**整块就是个邮箱/网址**时才跳。
    if (STRUCTURAL_HEADING.test(flat)) continue
    const parsed = parseAuthorLine(flat)
    // 🔴 作者名里**不可能**含机构词：`Yu Gu The Ohio State University` 不是一个人。
    // 这类块（实测 HippoRAG 六位作者各占一块、每块自带单位；Generative Agents 同理；
    // Agent Workflow Memory 的姓名行与单位行分属两块）靠单块拆是拆不干净的 ——
    // 而「猜一个截断点」的代价已经实测过：`The Ohio` 会变成一个不存在的姓。
    // 所以这里**整块跳过**，一路走到最后返回空，让调用方落到下一层
    // （磁盘规范名 `Bernal Jiménez Gutiérrez et al.` / `Joon Sung Park et al.`），
    // 那层的首作者是改名前按出版信息生成的，本来就干净。
    // 🔴 不能「跳过这块、试下一块」：Generative Agents 六位作者六块、**每块都带单位**，
    // 那会一路跳到 `Carrie J. Cai Google`（第 6 块）——换了个错名字而已（实测踩过）。
    // 宁可少写一个作者，也不写出一个错作者（错引比漏引严重）。
    if (parsed.authors.length > 0) {
      if (parsed.authors.some(name => INSTITUTION_NAME.test(name))) return { authors: [], etal: false, source: '' }
      return { ...parsed, source: 'blocks' }
    }
  }
  return { authors: [], etal: false, source: '' }
}

/**
 * 长句不像署名：有逗号以外的连续小写词、或以句点收尾、或词数过多。
 *
 * 🔴 这条专门挡「摘要正文被当成署名」：作者行是**名字列表**，每个词都首字母大写，
 * 而且没有动词句。实测 ClawVM 的摘要以 `Stateful tool-using LLM agents treat the …` 起头，
 * 第一段恰好首字母大写，于是 fallback 把它当成了作者名（引用写出「Stateful, 等」）。
 */
function looksLikeProse(text) {
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length > MAX_AUTHOR_LINE_WORDS) return true
  // 句末标点：署名行不用句号结尾。
  if (/[.。!?！？]$/.test(text)) return true
  // 🔴 判据落在**第一段**上，而不是整行的分隔数量：句子内部也有逗号
  // （`… as working memory, and this sentence …`），按分隔数判会把它放过。
  // 署名行的第一段必然是一个完整的名字（2–4 个首字母大写的词），
  // 而正文的第一段是 `Stateful tool-using LLM agents treat the context window as working memory`。
  const firstPiece = (text.split(/[,;，；]/)[0] ?? '').trim()
  const wordsInFirst = firstPiece.split(/\s+/).filter(Boolean)
  if (wordsInFirst.length > 6) return true
  // 首段里有三个以上连续小写词 = 句子（人名最多 `van der Waals` 这类两个）。
  return /\s[a-z]{2,}\s+[a-z]{2,}\s+[a-z]{2,}/.test(firstPiece)
}

/**
 * 这一段像不像一个**完整的名字**：2–4 个大写开头的词。
 * 用于区分「首段是名字」与「首段是句子开头」。
 */
function nameShaped(text) {
  const words = String(text ?? '').replace(DANGLING_FOOTNOTE, '').trim().split(/\s+/).filter(Boolean)
  if (words.length < 2 || words.length > 4) return false
  return words.every(word => /^[A-Z\u00c0-\u024f]/.test(word))
}

/**
 * 拆一行署名。返回的人名**只保留可信的那部分**。
 *
 * 判据：先按逗号 / 分号拆；拆出来的段逐个过「像人名」与「不是单位」两道筛。
 * 只要有一段不可信，就判定这一行**拆不干净**，此时只保留第一段里的首个可信名字并标 etal——
 * 因为把单位或邮箱拼进作者名，比少写几个作者糟得多（错引比漏引严重）。
 *
 * @param {string} line 已折叠的行内 HTML
 * @returns {{authors: string[], etal: boolean}}
 */
export function parseAuthorLine(line) {
  const text = String(line ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return { authors: [], etal: false }
  // 🔴 结构标题在这里也要挡一次：它既是 text 块、又短、还首字母大写，
  // 会从下面的「拆不开就取开头一个可信名字」那条路漏成作者名（实测 `Abstract`）。
  // 只挡**整行就是**结构标题 / 单位 / 邮箱的形状。
  //
  // 🔴 这里只测第一段，而且**不测 @**：作者行常常以邮箱收尾
  // （实测 `Mofasshara Rafique Independent Researcher Switzerland mofasshara@hotmail.com`），
  // 按「含 @ 就整行不成」判会把这条真实署名整段丢掉，然后落进摘要正文，
  // 把 `Stateful`（摘要的第一个词）当成作者名。邮箱由 EMAIL_TAIL 在段内剥掉。
  const firstPiece = text.split(/[,;，；]/)[0] ?? ''
  // 注意：**不在入口处用 looksLikeProse**。署名行里也可能有长首段
  // （`Adyasha Maharana1 Dong-Ho Lee2 …` 就是一段），入口就拦会误杀。
  // 它只在下面「整行拆不开、要走 fallback」那条路上生效。
  if (STRUCTURAL_HEADING.test(text) || NOT_AUTHOR_SEGMENT.test(firstPiece)) {
    return { authors: [], etal: false }
  }
  const pieces = text.split(/[,;，；]/).map(piece => piece.trim()).filter(piece => piece !== '')
  const names = []
  let dirty = false
  for (const piece of pieces) {
    // 先剥连接词与脚注，再判「像不像人名」：顺序反了会把 `Rui Sheng3` 判成不可信。
    const withoutTail = piece
      .replace(/^(?:and|&)\s+/i, '')
      .replace(DANGLING_FOOTNOTE, '')
      .trim()
    // 段尾带单位 = 这一行不止是名字，名单肯定不完整（`Mofasshara Rafique Independent Researcher …`）。
    if (INSTITUTION_TAIL.test(withoutTail) || EMAIL_TAIL.test(withoutTail)) dirty = true
    const candidate = withoutTail.replace(EMAIL_TAIL, '').replace(INSTITUTION_TAIL, '').trim()
    if (candidate === '') continue
    if (NOT_AUTHOR_SEGMENT.test(candidate) || EMAIL_ONLY.test(candidate) || !NAME_LIKE.test(candidate)) { dirty = true; continue }
    names.push(candidate)
  }
  if (names.length > 0) {
    // 有一段不可信 → 名单不完整，必须标 etal（否则引用会断言「就这几位作者」）。
    return { authors: names, etal: dirty }
  }
  // 整行拆不开（第 3、4 种形状）。两种处理：
  //   ① 若是「名字+脚注 名字+脚注」并排（LoCoMo 那种），按脚注边界重新切一遍；
  //   ② 否则只取开头一个可信名字，标 etal。
  // 两种都**不虚构**：拿不准就少写，绝不断言单作者。
  // 脚注编号后面**通常还有一个空格**：`Maharana1 Dong-Ho Lee2`。分隔符两种都要认。
  const byFootnote = text.split(/(?<=\d)\s*(?=[A-Z\u00c0-\u024f])/)
  if (byFootnote.length > 1) {
    const recovered = byFootnote
      .map(part => part.replace(DANGLING_FOOTNOTE, '').trim())
      .filter(part => part !== '' && !NOT_AUTHOR_SEGMENT.test(part) && NAME_LIKE.test(part))
    if (recovered.length > 1) return { authors: recovered, etal: false }
  }
  // 🔴 走 fallback 之前最后一道门：**散文不是署名**。
  // 实测 `Stateful tool-using LLM agents treat the context window as working memory…`
  // 从这条路上漏成了作者名（引用写出「Stateful, 等」）。
  if (looksLikeProse(text)) return { authors: [], etal: false }
  const first = text.replace(DANGLING_FOOTNOTE, '').trim()
  const fallback = (/^[A-Z\u00c0-\u024f][\w\u00c0-\u024f'’.-]*(?:\s+[A-Z\u00c0-\u024f][\w\u00c0-\u024f'’.-]*)*/.exec(first) ?? [''])[0].trim()
  if (fallback === '' || NOT_AUTHOR_SEGMENT.test(fallback)) return { authors: [], etal: false }
  return { authors: [fallback], etal: true }
}
