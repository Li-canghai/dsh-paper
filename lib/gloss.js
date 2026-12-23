// lib/gloss.js —— 选区即时释义：把读者选中的一小段文字当场翻成目标语言
//
// 与整篇翻译（translate.js）的分工是**单发 vs 批处理**：那边按页分批、带 id 对齐、写回译文文件；
// 这边一次只问一个选区，本地可分句并行，结果合齐后直接返回，**不落盘**（要不要留下由读者
// 点「划线」决定，那一步才写 reader.json）。
// 提供 counterpart 时改为从已有译文提取对应短语；回复必须唯一命中该正文，不能重新翻译。
//
// 两者共用同一套提示词素材与解析口径（translate-prompts.js）、同一个模型路由（设置页那一档）
// 与同一份术语表 —— 所以同一个术语在「条上那一行」和「正文译文」里译法一致。
//
// 🔴 协议**固定 plain**，不跟设置页那一档。实测（本地 hy-mt2-1.8b，一个块的请求，各 8 例）：
//   plain 8/8 全是干净单行；
//   lines 有 1 例吐出一个**不存在的 id**（\`[b2]\`），无参考段时 4 例里 3 例把整行又包了一层 JSON 串；
//   json  有 2 例根本不是 JSON（回的是 \`[b1] 上下文窗口\`）。
// id 一旦编错、格式一旦跑偏，解析层就判「缺行」→ 重试 → 白等一轮。plain 没有 id 可编错，
// 而这一档的正确性只取决于「这次问的是谁」。

import { createHash } from 'node:crypto'
import { plainInlineText } from './inline-html.js'
import { buildSelectionPrompt, languageNameOf, parsePlainReply } from './translate-prompts.js'
import { addUsage, isLocalTranslation } from './translate.js'

/**
 * 选中原话的上限（字符）。
 *
 * 🔴 用户裁定（D46）**输入侧不设上限**：本档模型的上下文窗还剩 97% 的时候用 1000 字符卡住
 * 多段选区，卡的是我们自己的常量而不是模型的能力。这里只留一个**防御性**的极大值 ——
 * 它挡的是畸形请求（整篇正文被当成 quote 递进来），不是正常的多段选区。真正会先撞墙的是
 * 输出上限与上下文窗，两者都不预判，失败就把模型的原始报错显示出来。
 */
export const MAX_GLOSS_QUOTE_LENGTH = 60000

/** 所在段落的字符上限。它是**只读背景**，不进待翻译清单。 */
export const GLOSS_CONTEXT_LIMIT = 1200

/** 参考段（论文标题摘要 + 所在段落）的字符上限。整篇那边是 800，这边要装下整段。 */
export const GLOSS_REFERENCE_LIMIT = 2400

/**
 * 一次释义的输出上限。
 *
 * 🔴 512 → 2048（D46，用户裁定）：释义改成**按段各发一次**之后，一段正文的完整译文在 512 上
 * 很容易撞满，而撞满按现有规则是**判失败**（不收回半句）。用户明确选择「抬常量、不做预判」：
 * 超窗与被截断都原样显示模型的报错，由用户自己缩小范围。
 */
export const GLOSS_MAX_TOKENS = 2048

/**
 * 对齐这一档要译成什么语言 —— **由 counterpart 决定**。
 *
 * 🔴 这一档两个方向都要能用：划线在原文栏（英文）时要译为中文，划线在译文栏（中文）
 * 时要译为英文。此前按「设置里的目标语言」写死，反方向必定失败：模型把中文又译成中文，
 * 而 counterpart 是英文，验收的 `indexOf` 落空（实测 2026-11-19：译文栏划线报
 * 「模型回的串不在译文里：1) 我们极深的残差网络易于优化…」）。
 *
 * 判据只看字符集，不做语言识别：汉字占多数就是中文，否则英文。这一档的两列本来就只能是
 * 「论文原文」与「设置里那种语言」，多一种语言没有对应物。
 *
 * @param {string} counterpart 另一列的全文
 * @returns {string} 提示词里的语言名
 */
function counterpartLanguage(counterpart, kind) {
  // 🔴 **优先用调用方给的确定性信息**（2026-11-20 真实数据回归抓出）。
  //
  // 真实链路里 counterpart 是 source 还是 translated 是**已知的**（index.js 的 fromSource），
  // 不需要靠内容猜。猜的代价很实在：整篇论文 182 个中文块里有 **62 个（34%）** 被旧的
  // 「汉字数 vs 拉丁字母数」判成英文 —— 译文里夹着 COCO / ILSVRC / ImageNet / http 链接，
  // 拉丁字母数轻松反超汉字。误判之后它要求模型「抄中文」，而另一列正是中文，整条链路作废。
  if (kind === 'translation') return '简体中文'
  if (kind === 'source') return 'English'
  // 兜底（直接调用本函数、没有 kind 时）：按**拉丁词数**比而不是字母数。
  // 实测同一批数据：字母数判据误判 34.1%，词数判据 12.1%，且英文侧 0 误判。
  const text = String(counterpart ?? '')
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length
  const words = (text.match(/[A-Za-z]+/gu) ?? []).length
  return han > words ? '简体中文' : 'English'
}

/**
 * 提示词里要用的**英文语言名**——给「去另一列里抄什么语言」的那一侧。
 *
 * 🔴 不能直接拿 {@link counterpartLanguage} 的返回值拼进句子：它给的是给人看的中文名
 * （`简体中文`），拼出来是 `Output the 简体中文 text`，既不是通顺英文、也不是模型
 * 实测能听懂的说法（实测有效的措辞是 `Output the English text … Copy it exactly.`）。
 *
 * @param {string} counterpart 另一列的全文
 * @returns {'Chinese'|'English'} 要在它里面抄的那种语言
 */
function otherLanguageName(counterpart, kind) {
  // counterpart 是英文 → 它本身就是 English，选区那侧是中文。
  return counterpartLanguage(counterpart, kind) === 'English' ? 'English' : 'Chinese'
}

/** 选区自己的语言名，与 {@link otherLanguageName} 互为反面。 */
function quoteLanguageName(counterpart, kind) {
  return counterpartLanguage(counterpart, kind) === 'English' ? 'Chinese' : 'English'
}

/**
 * 拿模型的回复去 `text` 里**定位对应片段**，返回 `text` 自己的那一段原文。
 *
 * 🔴 这一档要的是**位置**，不是逐字复制（用户裁定，2026-11-20）。
 *
 * 模型在做的是「找到另一列里对应的内容」，顺带改一两个字很正常（实测译文写
 * 「我们极深…训练误差；」，它回「我们**的**极深…训练误差**。**」）。要求逐字相等会把
 * **正确但有小出入**的结果整条拒掉，用户只看到「暂未定位」。
 *
 * 返回的一定是 `text` 的切片：下游按它高亮，必须真实存在于文本里，否则 `indexOf` 落空。
 *
 * ## 为什么只有一步
 *
 * 先走完全命中快路径（最常见，且无歧义）。否则用**最长公共子串**定锚点，再以锚点为中心
 * 按模型回复的长度向两侧展开一次。锚点由**连续命中**决定，所以模型改掉开头一个「的」
 * 不会把位置带偏；而「找哪一段」和「取多长」由同一个窗口决定，不会出现两道判据互相打架。
 *
 * 早期版本穷举所有窗口逐一算 LCS，复杂度 O(n²m)：600 字段落 42ms、12 000 字要 1.4s。
 * 这段代码跑在宿主进程里，会直接卡住界面。现在一次 O(nm) 扫描。
 *
 * @param {string} text 另一列全文
 * @param {string} candidate 模型给出的串
 * @returns {string|null} `text` 里的原文片段；找不到可信位置返回 null
 */
function locateBySimilarity(text, candidate) {
  const haystack = typeof text === 'string' ? text : ''
  const needle = typeof candidate === 'string' ? candidate.trim() : ''
  if (haystack === '' || needle === '' || needle === 'NONE') return null
  // 快路径：完全命中即最可信。但**必须唯一** —— 同一个词出现两次时无从判断是哪一处，
  // 挑一个猜就是把线画到别的地方（实测：选区 `mechanisms`、另一列写「一种机制与另一种机制」，
  // 模型回「机制」）。返回 null 交给调用方报「没能定位」。
  const exact = haystack.indexOf(needle)
  if (exact >= 0) {
    if (haystack.indexOf(needle, exact + 1) >= 0) return null
    return needle
  }
  // 归一化：只留字母数字。中英标点、空白差异一律不计 —— 那正是模型最容易「顺手改」的部分。
  const map = []
  let folded = ''
  for (let at = 0; at < haystack.length; at += 1) {
    const ch = haystack[at]
    if (!/[\p{L}\p{N}]/u.test(ch)) continue
    folded += ch
    map.push(at)
  }
  const target = foldLetters(needle)
  if (folded === '' || target.length < 4) return null
  // 归一化后整段命中：直接按原长度换回两端（标点被模型改了的那类差异走这里）。
  const whole = folded.indexOf(target)
  if (whole >= 0) return haystack.slice(map[whole], map[whole + target.length - 1] + 1)
  // 差几个字：**允许跳过模型多写的字**，让对齐自己给出区间两端。
  //
  // 🔴 这里不能靠「相似度最高」来选：多带一个无关字符和精确命中**得分完全相等**
  // （实测 13 字的正确答案与 14 字的「现我们极深…」得分都是 0.9286 —— 分母取较长那段，
  // 多一个字不扣分）。而按模型给的长度开窗，必然把那个多余字符带进来。
  //
  // 换判据：模型多写的字在真实文本里不存在，那就让它「跳过」——沿正文走，目标侧允许
  // 跳过至多 `allowedSkips` 个字符。命中的连续区间就是答案，两端由对齐自然决定。
  // 允许跳过几个字：模型多写的量通常不超过一两个字符；给到 3 已足够宽容，
  // 再多会让「不相干的句子」也凑出命中。
  const aligned = alignLocal(folded, target)
  if (!aligned) return null
  const [start, end] = aligned
  return haystack.slice(map[start], map[end - 1] + 1)
}
/**
 * 沿 `hay` 找出与 `target` 对应的那段**连续区间**，两侧都允许跳过少量字符。
 *
 * 🔴 为什么必须**双向**（2026-11-20 逐字对拍得出）。模型的回复不是复制，而是**局部改写**：
 *
 * ```text
 * 正文：我们 极 深 的 残差网络…
 * 回复：我们 的 极 深 残差网络…
 * ```
 *
 * 这不是「多写一个字」也不是「少写一个字」，是语序被换了。单向跳过（只跳回复侧或只跳正文侧）
 * 都会卡在 `残差` 那里再也走不动 —— 两种都试过，都返回 null。
 *
 * 双向跳过后，不匹配时先试探哪一侧跳过能让下一个字对上，就跳哪一侧；正文那侧因此始终是
 * 连续的一段切片，正是下游高亮需要的。
 *
 * 为什么不用「相似度最高」：多带一个无关字符与精确命中得分**完全相等**（分母取较长那段，
 * 实测 13 字与 14 字都是 0.9286），相似度分不出对错。
 *
 * @param {string} hay 已归一化的正文
 * @param {string} target 已归一化的模型回复
 * @returns {[number, number]|null} `hay` 里的 `[start, end)`；不够可信返回 null
 */
function alignLocal(hay, target) {
  if (hay === '' || target === '') return null
  // 命中数下限：太短的命中在长文里到处都有，不能算找到。
  const leastMatch = Math.max(4, Math.ceil(target.length * 0.5))
  // 跳过总数的上限：改写幅度再大也不该到三分之一，超过就是另一段话了。
  const maxGaps = Math.max(4, Math.ceil(target.length * 0.35))
  let best = null
  let bestScore = -Infinity
  for (let start = 0; start < hay.length; start += 1) {
    // 起点首字必须对得上，否则绝大多数位置都能被白白扫一遍。
    if (hay[start] !== target[0]) continue
    let hi = start
    let ti = 0
    let matched = 0
    let gaps = 0
    while (hi < hay.length && ti < target.length) {
      if (hay[hi] === target[ti]) { hi += 1; ti += 1; matched += 1; continue }
      // 试探哪一侧跳一下能让下一个字对上：能对上的那一侧才值得跳。
      const skipHay = hay[hi + 1] === target[ti]
      const skipTarget = hay[hi] === target[ti + 1]
      if (skipHay && skipTarget) { hi += 1; ti += 1 }
      else if (skipHay) hi += 1
      else ti += 1
      gaps += 1
      if (gaps > maxGaps) break
    }
    if (matched < leastMatch) continue
    // 命中越多越好，跳得越少越好；同分时取更短的区间。
    const score = matched - gaps * 0.5
    if (score > bestScore) { bestScore = score; best = [start, hi] }
  }
  return best
}

/**
 * 这段文字**不适合按句对齐**——公式块、邮箱行、图注这类。
 *
 * 🔴 真实数据回归中发现（2026-11-20）：整篇论文里混着这几种块，它们的英中结构根本不对应，
 * 逐句映射的前提不成立。实测失败集中在它们身上：
 *
 * - `p1-p5` 作者邮箱行 `kahe, v-xiangz, v-shren, jiansun @microsoft.com`（英文侧无变化）
 * - `p3-e1`/`p3-e2` 公式块 `$$…$$`（不是自然语言）
 * - `p1-f3` 图注 `图1.`（极短，且与正文句式不同）
 *
 * 判据只留一条：**公式占了块的大半**（> 0.6）。命中时不走结构跨度，直接交给模型定位
 * （{@link snapToSentence}）。阈值是拿整篇论文校准的，理由见函数体内的注释。
 *
 * @param {string} text
 * @returns {boolean}
 */
function looksNonProse(text) {
  const value = String(text ?? '')
  if (value.trim() === '') return true
  const formulas = value.match(/\$\$[\s\S]*?\$\$|\$[^$]*\$/g) ?? []
  const formulaChars = formulas.reduce((sum, f) => sum + f.length, 0)
  // 🔴 阈值 0.6，不是 0.15（2026-11-20 真实数据校准）。
  //
  // 按 0.15 判时，整篇论文 191 个块里有 8 个被拦下 —— 其中 **6 个是正常段落**：数学论文的
  // 正文本来就夹着大量行内公式（p2-p2 15.3%、p3-p2 19.4%、p3-p11 21.3%、p3-p6 36.6%、
  // p4-p9 62.6%），它们英中逐句对应得好好的，被拦下等于白白降级到不可靠的那一档。
  // 真正的公式块是 100%（p3-e2、p3-e3）—— 两者之间有很宽的空隙，取 0.6 落在这条空隙里。
  // 🔴 「字母占比」这条删掉了：实测 191 个块里命中 0 个，提供不了任何区分度，
  // 留着只是让人误以为判据更严。
  return formulaChars / value.length > 0.6
}

/**
 * 把一段文字切成**句读单元**：每处 `。！？；` / `.!?;` 之后为一个单元边界。
 *
 * 🔴 不用 `Intl.Segmenter`（2026-11-20 实测）：它在中文上把 `；2)` 并进同一句，而英文侧同样
 * 位置却切开了，两侧边界对不上（实测拿到 44 而不是 101）。规则切法在实测这两个块上给出
 * **英文 3 段、中文 3 段且一一对应**，正是要的性质。
 *
 * 英文那侧排掉三种不是句末的点：小数点（`3.5`）、紧贴字母的（`U.S.`）与常见缩写
 * （`Fig.` `e.g.` `et al.`）。宁可少切一刀 —— 少切一刀只是单元粗一点，切错会把句号吞进区间。
 *
 * @param {string} text
 * @returns {{start: number, end: number}[]} 覆盖全文的连续单元
 */
function sentenceUnits(text, options = {}) {
  const value = String(text ?? '')
  if (value.trim() === '') return []
  const units = []
  let from = 0
  for (let at = 0; at < value.length; at += 1) {
    const ch = value[at]
    if (!'。！？；.!?;'.includes(ch)) continue
    if (!'。！？；'.includes(ch)) {
      const next = value[at + 1]
      if (next !== undefined && /[0-9]/.test(next)) continue
      if (next !== undefined && /[A-Za-z]/.test(next)) continue
      if (ch === '.' && SENTENCE_ABBREVIATION.test(value.slice(Math.max(0, at - 12), at))) continue
    }
    let end = at + 1
    while (end < value.length && /\s/.test(value[end])) end += 1
    units.push({ start: from, end })
    from = end
  }
  if (from < value.length) units.push({ start: from, end: value.length })
  // 🔴 **丢掉只有标点的空句**（2026-11-20 实测）。
  //
  // PDF 转文本会留下孤立的 `.`、`$` 单元；它们不是句子，却会抬高那一侧的句数。
  // 全库句数不等的块里 **29.22% 含这种空句**（空句占全部单元的 6.82%），而**过滤后 9.55% 的块
  // 直接变成两侧句数相等** —— 那些块可以走精确档（实测位置准确率 98.41%），而不是靠比例尺猜。
  //
  // 典型：源 3 句 / 译 5 句，译的第 4、5 句都是单个 `.`；比例尺算 round(1 × 5/3) = 2 句，
  // 而正确答案是 1 句。过滤后 3/3，逐句对应。
  //
  // 默认**不过滤**：选区覆盖面统计需要完整切分，少一个单元会让下标与原文对不上。
  // 只有 decided 走「逐句对应」的地方才传 dropEmpty。
  if (options.dropEmpty !== true) return units
  return units.filter(unit => /[\p{L}\p{N}]/u.test(value.slice(unit.start, unit.end)))
}

/** 句末前的缩写白名单（只用于排掉 `Fig.` 一类，见 {@link sentenceUnits}）。 */
const SENTENCE_ABBREVIATION = /(?:Fig|Figs|Eq|Eqs|Sec|Tab|Ref|Refs|No|et|al|vs|cf|e\.g|i\.e|etc|approx|resp)$/i

/** 数字／百分比：`3.57%`、`2024`、`[36]` 里的 36。 */
const ANCHOR_NUMBER = /\d+(?:\.\d+)?%?/g
/** 全大写缩略词：`LLM`、`COCO`、`BERT`。 */
const ANCHOR_ACRONYM = /\b[A-Z]{2,}[0-9]*\b/g
/** 驼峰专名：`ImageNet`、`ResNet`、`PyTorch`。 */
const ANCHOR_CAMEL = /\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g
/** 字母+数字型号：`ResNet-50`、`GPT-4`。 */
const ANCHOR_MODEL = /\b[A-Za-z]+-[0-9]+[A-Za-z0-9]*\b/g


/** 一条 HTML `<table>`。 */
const HTML_TABLE = /<table[\s\S]*?<\/table>/gi
/** markdown 表格：连续的行，每行以 `|` 开头。 */
const MARKDOWN_TABLE = /(?:^|\n)(?:[ \t]*\|[^\n]*(?:\n|$))+/g

/**
 * 从一段文字里切出**表格所占的区间**。
 *
 * 中英两侧的表格**形态不同**，这是实测出来的（全库 195 篇）：源 PDF 解析成 HTML
 * `<table>`（1163 块），译文从来不写 HTML（**0 块**），而是 markdown 表格（504 处）。
 * 所以两侧要用两套拆法，不能共用一条正则。
 *
 * 两侧共同的**行**才是判据：实测「源 `<tr>` 数 = 译文 md 行数」在 370/386 块上成立（95.9%）。
 *
 * @param {string} text
 * @returns {{start: number, end: number, rows: number, kind: 'html'|'markdown'}[]}
 */
function tableSpans(text) {
  const value = String(text ?? '')
  const out = []
  for (const m of value.matchAll(HTML_TABLE)) {
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      rows: (m[0].match(/<tr[\s>]/gi) ?? []).length,
      kind: 'html',
    })
  }
  MARKDOWN_TABLE.lastIndex = 0
  for (const m of value.matchAll(MARKDOWN_TABLE)) {
    const body = m[0].replace(/^\n/, '')
    const offset = m.index + (m[0].length - body.length)
    // 只把「看起来像表格」的算进来：至少两行、且含分隔行或竖线分列。
    const lines = body.split(/\n/).filter(line => /^[ \t]*\|/.test(line))
    if (lines.length < 2) continue
    const hasRule = lines.some(line => /^[ \t]*\|[\s:|-]+\|[ \t]*$/.test(line))
    if (!hasRule) continue
    out.push({
      start: offset,
      end: offset + body.length,
      rows: lines.filter(line => !/^[ \t]*\|[\s:|-]+\|[ \t]*$/.test(line)).length,
      kind: 'markdown',
    })
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * 两侧表格按**行**对应时的跨度。
 *
 * 实测「两侧都有表格」的 386 块里 **370 块行数一致（95.9%）**，行级对应是可靠粒度；
 * 单元格级只有 72%（rowspan 被合并的单元格在源行里不出现，markdown 却补齐了），不可用。
 *
 * 行数不一致时返回 null，由调用方退回句子逻辑；译文整块没有表格时返回 `{veto}`。
 *
 * @param {string} source 源段全文
 * @param {{start: number, end: number}} located 选区在源段里的区间
 * @param {string} other 目标段全文
 * @returns {{start: number, end: number, text: string}|null|{veto: string}}
 */
function tableRowSpan(source, located, other) {
  const here = tableSpans(source)
  const there = tableSpans(other)
  if (here.length === 0) return null
  // 选区落在哪一个源表格里
  const owning = here.find(span => located.start >= span.start && located.start < span.end)
  // 🔴 **源在表格里、译文整块没有表格** —— 表格数据没有被翻译（实测 777 块，占表格块 60%）。
  // 此时源段长度往往是译段的十几倍（5337 字 vs 298 字），任何映射都会把表格数据指到 caption 上。
  // 「全覆盖」在这里是**错误引导**：读者会以为那段 caption 在讲他划的那个数字。
  if (owning && there.length === 0) {
    return { veto: '这段表格内容在译文里没有对应：译文只翻了表注' }
  }
  if (!owning || there.length === 0) return null
  // 只有一个表格、且行数一致时才按行映射。
  if (here.length !== 1 || there.length !== 1) return null
  if (owning.rows === 0 || owning.rows !== there[0].rows) return null
  // 选区覆盖了源表格的第几行（0 起）
  const relStart = located.start - owning.start
  const relEnd = located.end - owning.start
  const spans = []
  const raw = String(source).slice(owning.start, owning.end)
  const marks = [...raw.matchAll(/<tr[\s>]/gi)].map(m => m.index)
  for (let i = 0; i < marks.length; i += 1) spans.push({ start: marks[i], end: i + 1 < marks.length ? marks[i + 1] : raw.length })
  const touched = []
  for (let i = 0; i < spans.length; i += 1) {
    if (spans[i].end <= relStart) continue
    if (spans[i].start >= relEnd) break
    touched.push(i)
  }
  if (touched.length === 0) return null
  // 译文侧同样按行切
  const targetRaw = String(other).slice(there[0].start, there[0].end)
  const targetLines = []
  let cursor = 0
  for (const line of targetRaw.split(/\n/)) {
    const isRule = /^[ \t]*\|[\s:|-]+\|[ \t]*$/.test(line)
    if (/^[ \t]*\|/.test(line) && !isRule) targetLines.push({ start: there[0].start + cursor, end: there[0].start + cursor + line.length })
    cursor += line.length + 1
  }
  if (targetLines.length !== spans.length) return null
  const first = touched[0]
  const last = touched[touched.length - 1]
  return {
    start: targetLines[first].start,
    end: targetLines[last].end,
    text: String(other).slice(targetLines[first].start, targetLines[last].end).trim(),
  }
}

/** 这段文字里有没有表格（任一侧出现都算结构化内容）。 */
function looksTable(text) {
  return tableSpans(text).length > 0
}

/**
 * 取一段文字里的**硬锚点** —— 会在译文里原样保留、因而不依赖翻译语义的位置信号。
 *
 * 这是全项目唯一的「跨语言真值」来源：`3.57%` 译成中文仍是 `3.57%`，
 * `ImageNet` 仍是 `ImageNet`，`[36]` 的编号仍是 36。人名与普通大写词**不算** ——
 * 前者音译（`Zhaorun` → 「陈朝润」），后者被翻译（`Recent` → 「近期」），
 * 拿它们当锚点会把「词被翻译掉了」误算成「位置错了」。
 *
 * 复数折成一个形（`LLMs` 与 `LLM` 视为同一个），因为译文里常只用单数。
 *
 * @param {string} text
 * @returns {Set<string>} 带类型前缀的锚点集合
 */
function hardAnchors(text) {
  const value = String(text ?? '')
  const out = new Set()
  const singular = word => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word)
  for (const m of value.matchAll(ANCHOR_NUMBER)) out.add('n:' + m[0])
  for (const m of value.matchAll(ANCHOR_ACRONYM)) out.add('a:' + singular(m[0].toLowerCase()))
  for (const m of value.matchAll(ANCHOR_CAMEL)) out.add('c:' + singular(m[0].toLowerCase()))
  for (const m of value.matchAll(ANCHOR_MODEL)) out.add('m:' + singular(m[0].toLowerCase()))
  return out
}

/**
 * 两侧句数**不等**时，用硬锚点把源段的 **[firstSource, lastSource] 句区间**映射到译文。
 *
 * 留一法实测（4166 样本）：锚点线性插值完全命中 73.3%、平均误差 0.43 句，
 * 而比例尺是 60.1% / 0.58 句。
 *
 * 三种情形：
 *   1. 选区自己的锚点在译文里唯一命中 → 直接就是那一句（最强信号）；
 *   2. 前后各有可定位的锚点 → 按源句序位线性插值；
 *   3. 只有一侧有 → 从那一侧按剩余句数等比外推。
 *
 * 判不出时返回 null，调用方退回「用模型定位起点」的那一档。
 *
 * @param {string} source 源段全文
 * @param {{start: number, end: number}[]} here 源段句读单元
 * @param {string} other 目标段全文
 * @param {{start: number, end: number}[]} there 目标段句读单元
 * @param {number} firstSource 选区覆盖的第一个源句序号
 * @param {number} lastSource 选区覆盖的最后一个源句序号
 * @returns {{start: number, end: number, text: string}|null}
 */
function anchoredSpan(source, here, other, there, firstSource, lastSource) {
  const n = here.length
  const m = there.length
  if (n === 0 || m === 0) return null
  // 🔴 **整块选整块**：选区覆盖了整个源块时，答案就是整个目标块，没有任何可挑的余地。
  // 这一条必须先判 —— 源块只有一句、译文拆成两句时，锚点会把唯一的源句钉到其中一句上，
  // 于是整块选中反而只亮起半块。（真实场景：英文一句话被中文译成两句。）
  if (firstSource <= 0 && lastSource >= n - 1) {
    return { start: 0, end: other.length, text: other.replace(/^\s+|\s+$/g, '') }
  }
  const targetAnchors = there.map(unit => hardAnchors(other.slice(unit.start, unit.end)))

  // 逐个源句求它在译文里的唯一落点。多候选取命中数最高且唯一的那个。
  const located = []
  for (let k = 0; k < n; k += 1) {
    const anchors = hardAnchors(source.slice(here[k].start, here[k].end))
    if (anchors.size === 0) continue
    const candidates = []
    for (let j = 0; j < m; j += 1) {
      let hit = 0
      for (const anchor of anchors) if (targetAnchors[j].has(anchor)) hit += 1
      if (hit > 0) candidates.push({ j, hit })
    }
    if (candidates.length === 1) { located.push({ k, j: candidates[0].j }); continue }
    if (candidates.length === 0) continue
    const best = Math.max(...candidates.map(c => c.hit))
    const top = candidates.filter(c => c.hit === best)
    if (top.length === 1) located.push({ k, j: top[0].j })
  }
  if (located.length === 0) return null

  const mapTo = sourceIndex => {
    // 先看该源句自己有没有唯一落点（最强信号）
    const own = located.find(row => row.k === sourceIndex)
    if (own) return own.j
    const before = located.filter(row => row.k < sourceIndex).sort((a, b) => b.k - a.k)[0]
    const after = located.filter(row => row.k > sourceIndex).sort((a, b) => a.k - b.k)[0]
    if (before && after) {
      const ratio = (sourceIndex - before.k) / (after.k - before.k)
      return Math.round(before.j + ratio * (after.j - before.j))
    }
    if (before) {
      const span = Math.max(1, n - 1 - before.k)
      return Math.round(before.j + (sourceIndex - before.k) * (m - 1 - before.j) / span)
    }
    if (after) {
      return Math.round(after.j - (after.k - sourceIndex) * after.j / Math.max(1, after.k))
    }
    return -1
  }

  const from = mapTo(firstSource)
  const to = mapTo(lastSource)
  if (from < 0 || to < 0) return null
  const lo = Math.max(0, Math.min(m - 1, Math.min(from, to)))
  const hi = Math.max(0, Math.min(m - 1, Math.max(from, to)))
  return {
    start: there[lo].start,
    end: there[hi].end,
    text: other.slice(there[lo].start, there[hi].end).replace(/^\s+|\s+$/g, ''),
  }
}

/**
 * **按句子结构算出对应跨度** —— 这一档真正决定「取多长」的判据。
 *
 * 🔴 为什么不能依据模型回复的长度（2026-11-20，连续两轮实测各撞一头）：
 *
 * - 不设终点：模型从正确那句起头，一路抄到 max_tokens（整段 449 字）；
 * - 设了终点：抄一句就停（该有的两句只剩 44 字）；
 * - 改成「抄整个跨度」：又抄过头，整块三句全给（149 字，该 101）。
 *
 * 同一段文字、同一个模型，三轮三个长度。**回复长度本身就是抖的，拿它当跨度没有依据。**
 *
 * 结构不抖：选区在自己那段里覆盖到哪一句、占多大比例，是确定的；把这份比例搬到另一段，
 * 再吸附到句读单元边界，就得到跨度。模型只用来**确认位置**（见调用处），不再决定长度。
 *
 * 映射用**句读单元的序位**，不用字符比例（2026-11-20 实测判据）：
 *
 * - 字符比例在「英文 3 句 → 中文合成 1 句」「英文 1 句 → 中文拆成 2 句」「中英句长畸形」
 *   这几类上都会漂 —— 落点算进哪个单元全看两侧字数分布，而两侧字数本来就不成比例；
 * - 序位只看「选区占了自己那段的前几个单元」，对单个句子的长短完全免疫。
 *
 * 两侧单元数不同时（翻译合句/拆句）自动退化：合句 → 取整块；拆句 → 取全部对应单元。
 * 这样永远不会切出一个半句，最坏情况是「多给一点」，而多给的一点仍落在同一段里。
 *
 * @param {unknown} context 选区**所在那一段**的全文（与选区同一语言）
 * @param {string} quote 选区原文
 * @param {unknown} counterpart 另一列全文
 * @returns {{start: number, end: number, text: string}|null} 对应跨度；判不出返回 null
 */
function structuralSpan(context, quote, counterpart) {
  const source = String(context ?? '')
  const pick = String(quote ?? '')
  const other = String(counterpart ?? '')
  if (source === '' || pick === '' || other === '') return null
  // 🔴 定位要**忽略空白**（2026-11-20 复核 PDF 原页路径时发现的缺口）。
  //
  // 原页那侧的 context 取自 PDF 的 group.text，它在行接缝补一个空格；而选区来自 DOM 的
  // textContent，跨行处一个分隔符都没有。裸 indexOf 在这条路径上一律落空，于是每次都退回
  // 逐字定位 —— 结构判据等于没启用，用户看到的还是那句被截短的高亮。
  //
  // 与 index.js 的 pdfQuoteInText / sameIgnoringSpace 同一口径：折掉空白再找，
  // 拿到折叠后的下标再换回原文下标。
  const located = locateIgnoringSpace(source, pick)
  // 选区必须真的在这段里。**这一条要排在公式分支之前**：否则拿一个根本不属于这一块的
  // 选区去问，公式分支照样会回整块 —— 那就成了「随便指哪都算对」。
  if (!located) return null
  const at = located.start
  const spanned = located.end - located.start
  // 🔴 **公式块整块处理**（用户裁定的原子规则：公式碰到就整块上色）。
  //
  // 纯公式块的正文只有一个 `$$…$$`，里面是 `\mathbf{y}=\mathcal{F}(…)+\mathbf{x}` ——
  // 不存在「第几句对应第几句」这回事。实测按逐句对齐去衡量这类块只有 83.3%，而那不是
  // 判据不够好，是**判据用错了**：它的正确跨度就是整块。
  if (looksNonProse(other)) {
    // 选区确认在这一块里，那么对应范围就是整块。
    return { start: 0, end: other.length, text: other.replace(/^\s+|\s+$/g, '') }
  }
  // 🔴 **表格走自己的规则，不套公式那条原子规则**（2026-11-20 全库普查）。
  //
  // 表格和公式的差别在于：公式块两侧都没有可拆的结构，整块就是唯一答案；表格两侧
  // **都有结构**，而且能对上。实测 195 篇论文里表格块 1281 个（3.22%），分两种情形：
  //
  // ```text
  // 源 HTML 表 + 译 md 表        386 块   行数一致 370 块（95.9%）→ 按行映射
  // 源 HTML 表 + 译文只有 caption 777 块   表格数据根本没翻     → 划表格数据时拒绝
  // 译含 HTML 表                    0 块   译文从不用 HTML
  // ```
  //
  // 第二条不能用「整块」兜底：源 5337 字（caption + 整张表）、译文 298 字（只有 caption），
  // 让用户划一个数字就点亮整段 caption，读者会以为那段话在讲他划的那个数据点。
  // 那不是覆盖不足，是错误引导。
  const tableSpan = tableRowSpan(source, located, other)
  if (tableSpan) {
    // 🔴 veto 必须**带出去**，不能只回 null（2026-11-20 实测抓出）。
    //
    // `null` 在这条链路上有两个含义：「判不出，交给模型」与「确定没有对应内容，拒绝」。
    // 混在一起时，译文只有 caption 的 777 个表格块会走到模型那一步 —— 模型照着 caption 抄一段，
    // 于是用户划表格里的 `80.0`，界面亮起一整段表注。那正是这里要防的误导。
    if (tableSpan.veto) return { veto: tableSpan.veto }
    return tableSpan
  }
  const here = sentenceUnits(source)
  const there = sentenceUnits(other)
  if (here.length === 0 || there.length === 0) return null
  // 🔴 **只有「按句选中」才按句扩展**（2026-11-20 测试抓出）。
  //
  // 选区是一个词时（`mechanisms` 落在 `Attention mechanisms degrade.` 里），按句映射会把它
  // 整句吞进来 —— 用户划一个术语、另一列亮起一整句，那不是他要的。
  //
  // 🔴 判据是「选区占它**落到的整句**多少」，不是「占重叠部分多少」：后者恒等于 1，
  // 因为重叠部分就是选区本身 —— 第一版写成那样，三个用例全都放行了。
  const pickSize = pick.replace(/\s+/g, '').length
  // 🔴 计数要**与 pickSize 同口径**（2026-11-20 跨论文实测抓出）。
  //
  // pickSize 折掉了空白（`pick.replace(/\s+/g, '')`），而这里原来累加的是单元含空白的原始长度。
  // 普通正文里空白占比低，两种口径几乎相等，所以一直没显形；可字距标题
  // （`## A R T I C L E I N F O`）里空白占近一半，比值被腰斩：
  //
  // ```text
  // pickSize 13 / touched 24 = 0.54 < 0.6   ← 判成「不是按句选中」
  // 折空白后  13 / 13 = 1.00                 ← 本来就是一个整单元
  // ```
  //
  // 误判的代价不是多给一点：它会**掉出结构档**，落到模型定长度的降级档上。
  let touched = 0
  for (const unit of here) {
    if (unit.end <= at) continue
    if (unit.start >= at + spanned) break
    touched += (source.slice(unit.start, unit.end).match(/\S/g) ?? []).length
  }
  if (touched === 0) return null
  if (pickSize / touched < STRUCTURAL_ALIGN_RATIO) return null
  // 🔴 **覆盖率还不够**（2026-11-20 回归抓出）：上下文只有一句时，划一个词也占这句的
  // 100%（「mechanisms」落在「Attention mechanisms degrade.」里，覆盖率就是满的），
  // 于是被判成「按句选中」，另一列亮起整句。用户划一个术语不该得到一整句。
  //
  // 补一条：**结束处必须落在句子边界上**。整句/整段选中时选区带句末标点；
  // 划一个词时通常停在句子中间。取「选区结束到它所在单元的 end 之间还剩什么」——
  // 只剩空白或什么都没有，才算句对齐。
  // 🔴 **末句没有句号时也要认**（2026-11-20 跨论文实测）。
  //
  // 原判据要求「选区结束到所在单元末尾只剩空白」。末位单元不以句号收尾时（全库 79,662 个
  // 末位单元里 29,447 个如此），选到整段末尾的结束点正好等于 `unit.end`，
  // 前一个条件 `at + spanned > unit.end` 为 false 就把它挡在外面，于是**整段选中反而
  // 判成「不是按句选中」**，掉进模型定长度的降级档。
  //
  // 末位单元没有下界，「停在末尾」就是停在句边界，不需要再证明。
  const endsAtBlock = here.length > 0 && at + spanned >= here[here.length - 1].end
  const stopsAtSentenceEnd = endsAtBlock || here.some(unit => {
    if (at + spanned <= unit.start) return false
    if (at + spanned > unit.end) return false
    return source.slice(at + spanned, unit.end).trim() === ''
  })
  if (!stopsAtSentenceEnd) return null
  // 选区覆盖了 `here` 里的哪几个句读单元 —— 两档都要用。
  const covered = []
  for (let index = 0; index < here.length; index += 1) {
    if (here[index].end <= at) continue
    if (here[index].start >= at + spanned) break
    covered.push(index)
  }
  if (covered.length === 0) return null
  // 🔴 **先滤掉只有标点的空句再比句数**（2026-11-20 全库实测）。
  //
  // PDF 转文本会留下孤立的 `.` / `$` 单元。它们不是句子，却会抬高那一侧的句数，
  // 把一个本来**逐句对得上**的块推进「句数不等」那一档。实测句数不等的 5455 个块里
  // **29.22% 含这种空句，其中 521 块（9.55%）过滤后直接变成两侧相等**。
  //
  // 典型：源 3 句 / 译 5 句，译的第 4、5 句各是一个 `.`；比例尺算 round(1 × 5/3) = 2，
  // 而正确答案是 1 句 —— 「多亮一句」正是这么来的。
  //
  // `covered` 是按未过滤单元的下标算的，所以要按**区间**在过滤后的单元上重算，
  // 不能直接沿用旧下标。
  // 🔴 **只有「滤完更相等」才用过滤结果**（2026-11-20 回归抓出）。
  //
  // 上面那条规则只对「原本不等、滤完相等」的块有用。可空句也会出现在**本来就已经相等**
  // 的块里 —— 实测 DeepSeek-V2 的 p1-p3：源 9 句 / 译 9 句，源的第 7 句是单个 `!`、
  // 第 8 句是图片链接。这时如果照样过滤，会变成 9→7 对 9，把一个逐句对得上的块推进不等档。
  //
  // 判据取「滤完的差距不比原来大」：原本相等就别动，原本不等才允许靠过滤追平。
  const hereClean = sentenceUnits(source, { dropEmpty: true })
  const thereClean = sentenceUnits(other, { dropEmpty: true })
  let here2 = here
  let there2 = there
  let covered2 = covered
  const gapBefore = Math.abs(here.length - there.length)
  const gapAfter = Math.abs(hereClean.length - thereClean.length)
  if (hereClean.length > 0 && thereClean.length > 0 && gapAfter < gapBefore) {
    covered2 = []
    for (let index = 0; index < hereClean.length; index += 1) {
      if (hereClean[index].end <= at) continue
      if (hereClean[index].start >= at + spanned) break
      covered2.push(index)
    }
    if (covered2.length > 0) {
      here2 = hereClean
      there2 = thereClean
    } else {
      // 选区整个落在被滤掉的空句里 —— 保持原样。
      covered2 = covered
    }
  }
  // 🔴 **分档**（2026-11-20 用整篇论文的 157 个块实测后定的判据）：
  //
  // 两侧句数**相等**时逐句对应是**精确**的 —— 实测拿英文第 k 句当选区、验证它映射到
  // 中文第 k 句，384 次全部一字不差。这一档占真实块的 70%。
  //
  // 两侧句数**不等**时（实测占 30%），没有任何可靠的比例依据：句数比例有 18/47 与期望不符、
  // 字符长度比离散度 3.2 倍（极端差 70 倍）、数字锚点句级只覆盖 50%。那种情况下按比例猜
  // 出来的边界**不如模型抄出来的边界**（模型懂语义，只是长度抖）。
  //
  // 所以不等时不在这里硬算 —— 返回 null，交给调用方用模型定位的边界吸附句末。
  //
  // 🔴 **但纯比例尺不是唯一出路**（2026-11-20 留一法实测）：还有一类**硬锚点**可用 ——
  // 数字、全大写缩略词、驼峰专名、型号，它们在译文里原样保留（`ImageNet [36]`、`GPT-4`、
  // `3.57%`），是**与翻译语义无关**的位置信号。留一法（藏起一个锚点、用其余锚点预测它、
  // 再比预测与真值差几句）在 4166 个留一样本上量出：
  //
  // ```text
  // 比例尺（下面这段原逻辑）  完全命中 60.1%  平均误差 0.58 句
  // 锚点线性插值              完全命中 73.3%  平均误差 0.43 句
  // 取最近锚点                完全命中 24.2%  平均误差 1.31 句
  // ```
  //
  // 而且这还是保守值：留一把该句**自己的**锚点也藏了起来，实际用到时选区若自带锚点就是直中。
  // （比例尺与锚点定位只有 51.16% 一致，印证了比例尺确实弱。）
  if (here2.length !== there2.length) {
    const anchored = anchoredSpan(source, here2, other, there2, covered2[0], covered2[covered2.length - 1])
    if (anchored) return anchored
    return null
  }
  // 🔴 **原来的「未收尾单元」闸已删除**（2026-11-20 全库普查）。
  //
  // 曾经这里有一道 `hasUnterminatedUnit`：只要两侧出现「没以句末标点收尾」的句读单元，
  // 就不走精确档，理由是「少一个句号会把两句并成一句，序号本身可能错位」。
  //
  // 但它是一条**从来没有起过作用的判据**。`sentenceUnits` 只在终止符处切分，
  // 所以非末位单元**必然**以终止符收尾 —— 195 篇论文的 193550 个非末位单元里，
  // 未收尾的是 **0 个**；全部 29447 个都落在末位。于是那道闸等价的只是「末位未收尾就拒」，
  // 而末位未收尾根本不影响序号：它映射到另一段的末位，后面没有句子可错位。
  //
  // 代价却极高：全库只有 **49.9%** 的块能进精确档（ResNet 一篇上是 96.1%）。
  // 剩下的一半不是不能对齐，只是末句没带标点。用跨语言锚点（数字、专有名词在译文里
  // 原样保留，与翻译语义无关）验句级同位率：末位未收尾组 **98.05%**、
  // 全部收尾组 **98.92%** —— 没有区别；末句自身 **99.72%**，比非末句的 98.30% 还准。
  //
  // 所以这里不再有任何边界闸门。真正需要的保护在别处：`stopsAtSentenceEnd` 保证选区
  // 停在句边界上，`hasUnterminatedUnit` 想防的「两句并一句」在 `sentenceUnits` 里
  // 就不会发生。
  const first = covered2[0]
  const last = covered2[covered2.length - 1]
  const start = there2[first].start
  const end = there2[last].end
  // 单元之间的接缝：单元边界已经把尾随空白吃掉了，所以中段不会有残留 —— 真正的接缝只在
  // **跨单元**时出现（上一个单元的尾随空白 + 下一个单元的开头）。按单元拼再收缝最稳。
  // 句读单元两端的接缝会带进空白（中文那侧拼出「。 第21句」）。只收**接缝**，不动内部 ——
  // 内部空格是原文的一部分（「该值是 3.5 倍」里的那个空格不能去）。
  return { start, end, text: other.slice(start, end).replace(/^\s+|\s+$/g, '') }
}

/**
 * 在 `text` 里找 `quote`，**忽略空白**，返回原文里的下标区间。
 *
 * 存在的理由：PDF 原页那侧的 context 来自 group.text（行接缝补空格），选区来自 DOM 的
 * textContent（跨行没有分隔符）。两侧只在空白上不同，裸 indexOf 必然落空。
 *
 * 做法：两边都折掉空白后比较，命中起点后再按「消耗了多少非空白字符」走回原文下标。
 *
 * @param {string} text 主文
 * @param {string} quote 要找的串
 * @returns {{start: number, end: number}|null} 原文里的区间；找不到返回 null
 */
function locateIgnoringSpace(text, quote) {
  const hay = String(text ?? '')
  const pick = String(quote ?? '')
  if (hay === '' || pick === '') return null
  // 快路径：空白完全一致时不必折。
  const direct = hay.indexOf(pick)
  if (direct >= 0) return { start: direct, end: direct + pick.length }
  const folded = pick.replace(/\s+/g, '')
  if (folded === '') return null
  // 折后的正文 + 每个字符在原文的下标。
  let flat = ''
  const map = []
  for (let at = 0; at < hay.length; at += 1) {
    if (/\s/.test(hay[at])) continue
    flat += hay[at]
    map.push(at)
  }
  const whole = flat.indexOf(folded)
  if (whole < 0) return null
  return { start: map[whole], end: map[whole + folded.length - 1] + 1 }
}

/**
 * 选区是不是**整句（或整段）选中的**。
 *
 * 🔴 与 {@link structuralSpan} 里那两道判据同一个口径，抽出来是因为降级档也要用：
 * 「吸附到句末」只对按句选中的情况成立，划一个词时吸成整句就是替用户扩大范围。
 *
 * 判据两条：选区占它落到的那些句读单元够多（`STRUCTURAL_ALIGN_RATIO`），
 * 且**结束处落在句子边界上**（整句选中会带句末标点，划一个词通常停在句子中间）。
 *
 * @param {unknown} context 选区所在那一段的全文
 * @param {string} quote 选区原文
 * @returns {boolean}
 */
function selectsWholeSentence(context, quote) {
  const source = String(context ?? '')
  const pick = String(quote ?? '')
  if (source === '' || pick === '') return false
  const located = locateIgnoringSpace(source, pick)
  if (!located) return false
  const at = located.start
  const spanned = located.end - located.start
  const units = sentenceUnits(source)
  if (units.length === 0) return false
  // 与 pickSize 同口径（折掉空白），理由见 structuralSpan 里的实测说明。
  let touched = 0
  for (const unit of units) {
    if (unit.end <= at) continue
    if (unit.start >= at + spanned) break
    touched += (source.slice(unit.start, unit.end).match(/\S/g) ?? []).length
  }
  if (touched === 0) return false
  if (pick.replace(/\s+/g, '').length / touched < STRUCTURAL_ALIGN_RATIO) return false
  // 与 {@link structuralSpan} 同口径：末位单元没有下界，停在末尾就是停在句边界。
  if (at + spanned >= units[units.length - 1].end) return true
  return units.some(unit => {
    if (at + spanned <= unit.start) return false
    if (at + spanned > unit.end) return false
    return source.slice(at + spanned, unit.end).trim() === ''
  })
}

/**
 * 把一段定位结果的**两端吸附到句读单元边界**。
 *
 * 🔴 用在「两侧句数不等」的降级档（2026-11-20 实测：这种块占真实论文的 30%）。
 *
 * 那一档没有可靠的比例依据 —— 句数比、字符长度比、数字锚点三条判据实测都不够稳
 * （详见 {@link structuralSpan} 的说明）。但模型有一个性质是稳的：**它抄出来的内容整句整句的**
 * （语言生成停在句末），只是抄几句不定。所以取它的**边界**、丢它的**长度**：
 * 起点所在单元的开头到终点所在单元的结尾。
 *
 * @param {string} counterpart 另一列全文
 * @param {string} located 模型定位到的片段（必须是 counterpart 的切片）
 * @returns {{start: number, end: number, text: string}|null} 吸附后的区间；判不出返回 null
 */
function snapToSentence(context, quote, counterpart, located) {
  const source = String(context ?? '')
  const pick = String(quote ?? '')
  const hay = String(counterpart ?? '')
  const got = String(located ?? '')
  if (hay === '' || got === '') return null
  const at = hay.indexOf(got)
  if (at < 0) return null
  // 同一片段出现两次时无从判断是哪一处 —— 宁可不给，也不要画错地方。
  if (hay.indexOf(got, at + 1) >= 0) return null
  const there = sentenceUnits(hay)
  if (there.length === 0) return null
  const startUnit = there.find(u => at < u.end)
  if (!startUnit) return null
  const first = there.indexOf(startUnit)
  // 🔴 **长度不能取模型给的边界**（2026-11-20 三分类基准实测）。
  //
  // 早先的写法是「起点所在单元的开头 → 终点所在单元的结尾」，也就是模型给多长就用多长。
  // 而模型抄多一句是常态（实测它会在正确答案后面再接一句），于是跨度也跟着多一句 ——
  // 整篇论文 978 次测试里 **223 次（22.8%）静默给出错误位置**，远超「拒绝」的数量。
  //
  // 这与整个设计的核心原则冲突：**长度由结构决定，模型只定位置**。结构档是这么做的，
  // 这一档也必须一致。
  //
  // 所以这里只用模型**定位起点**，长度改由「选区覆盖了源段几个句读单元」换算：
  // 两侧句数不等时按比例取，至少 1 个单元，且不超过剩余单元数。
  const here = sentenceUnits(source)
  let spanCount = 1
  if (here.length > 0 && pick !== '') {
    const selAt = locateIgnoringSpace(source, pick)
    if (selAt) {
      const covered = []
      for (let index = 0; index < here.length; index += 1) {
        if (here[index].end <= selAt.start) continue
        if (here[index].start >= selAt.end) break
        covered.push(index)
      }
      if (covered.length > 0) {
        const srcSpan = covered[covered.length - 1] - covered[0] + 1
        // 比例尺取目标段/源段的单元数之比，四舍五入；至少 1。
        spanCount = Math.max(1, Math.round(srcSpan * (there.length / here.length)))
      }
    }
  }
  const end = there[Math.min(there.length, first + spanCount) - 1]
  return { start: startUnit.start, end: end.end, text: hay.slice(startUnit.start, end.end).replace(/^\s+|\s+$/g, '') }
}

/**
 * 选区要覆盖它所在句读单元的多少比例，才算「用户是按句选的」。
 *
 * 0.6 的取舍：整句/整段选中是 1.0；划一个词通常不到 0.4（实测 `mechanisms` 在 28 字句子里占
 * 0.36）。中间地带（划了半句）判成「不是按句选的」更安全 —— 它会退回逐字定位，给出用户真正
 * 划中的那一小段，而不是替他扩成整句。
 */
const STRUCTURAL_ALIGN_RATIO = 0.6

/** 只留字母与数字，用于「忽略标点」的比较。 */
function foldLetters(value) {
  return String(value ?? '').replace(/[^\p{L}\p{N}]/gu, '')
}

/** 记账键前缀：账本里一眼分得出「这是选区释义，不是整篇翻译」。 */
const USAGE_PREFIX = 'gloss:'

/** 回复解析用的合成 id：plain 档要求恰好一个期望 id，它只用于把译文取出来。 */
const REPLY_ID = 'selection'

/**
 * 可翻译文字的判据：至少要有一个 Unicode 字母或数字。
 *
 * 🔴 这条不是防御式编程，是**实测出来的**。参考段里带着论文标题与摘要时，选中一个纯符号
 * （破折号 \`—\`）会让 1.8B 无视选区、直接把**论文标题**翻出来当答案（3/3 次，而参考段只放
 * 整段或只放标题时各 0/3）。那个结果看着像一条正常译文，却与选区毫无关系，而「跑偏」没有
 * 可靠信号能与正常译文分开 —— 所以挡在**发请求之前**：零成本、零延迟，且不依赖模型行为。
 *
 * 纯标点、纯空白、纯符号都过不了；\`[1]\`、\`图 1\`、\`e.g.,\` 这类带字母数字的照常发（实测
 * 这几种都没跑偏）。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasTranslatableText(text) {
  return typeof text === 'string' && TRANSLATABLE_TEXT.test(text)
}

const TRANSLATABLE_TEXT = /[\p{L}\p{N}]/u

/**
 * 一次释义在账本里的幂等键。
 *
 * 🔴 必须是**确定性**的：账本按 jobId 幂等合并（usage.js 的 mergeUsage），同一个键只留一条、
 * 不累加。用随机 id 会让同一个词翻两次记成两笔 —— 而这里本来就分辨不出那到底是两次真实
 * 调用还是同一次被观测两遍。取（文档 + 原话）的哈希：同一篇里同一个词重复请求合成一条，
 * 不同篇的同一个词仍然是两条。
 *
 * @param {unknown} documentId
 * @param {unknown} quote
 * @returns {string}
 */
export function glossUsageKey(documentId, quote) {
  const id = typeof documentId === 'string' ? documentId : ''
  const text = typeof quote === 'string' ? quote : ''
  return USAGE_PREFIX + createHash('sha256').update(id + '\n' + text, 'utf8').digest('hex').slice(0, 32)
}

// 只在完整的英文句界并行，保留缩写、小数和尾部残句；疑似结构化内容沿用完整提示。
function localProse(quote, targetLanguage) {
  return (targetLanguage ?? 'zh') === 'zh' && /[a-z]/i.test(quote)
    && !/[\r\n|`$<>\\]|[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(quote)
}

function selectionParts(quote) {
  if (quote.length < 80) return [quote]
  const parts = []
  let start = 0
  for (const { end } of sentenceUnits(quote)) {
    if (end === quote.length || !/[A-Z]/.test(quote[end]) || !/[.!?]\s+$/.test(quote.slice(Math.max(start, end - 4), end))) continue
    const part = quote.slice(start, end).trim()
    if (part.length < 24 || /\b(?:[A-Z]|Dr|Mr|Mrs|Prof|St|Vol|pp|p)[.]$/.test(part)) continue
    if (quote.length - end < 18 || parts.length === 7) break
    parts.push(part)
    start = end
  }
  parts.push(quote.slice(start))
  return parts
}

/**
 * 翻译一个选区。
 *
 * **不落盘、不重试**：结果直接回给调用方，重试由条上那个按钮发起 —— 这一档的定位是
 * 「顺手看一眼」，自动重试会让最坏延迟翻倍，而一次畸形回复在界面上的表现只是多一次点击。
 *
 * @param {{quote?: unknown, context?: unknown, reference?: unknown, targetLanguage?: unknown, counterpart?: unknown, selectedContext?: unknown}} [input]
 *   context 是选区**所在整段**的原文（只读背景），reference 是论文标题与摘要。
 * @param {{llm?: object, model?: object, glossary?: string, gate?: object, logger?: object, signal?: AbortSignal}} [deps]
 *   gate 是全局并发闸门（D157）：传了就走它，许可覆盖这一次模型请求。
 * @returns {Promise<{ok: boolean, zh?: string, usage?: unknown, reason?: 'no-text'|'no-llm'|'no-match'|'error', error?: string}>}
 */
export async function translateSelection(input = {}, deps = {}) {
  const quote = typeof input?.quote === 'string'
    ? plainInlineText(input.quote).trim().slice(0, MAX_GLOSS_QUOTE_LENGTH)
    : ''
  if (!hasTranslatableText(quote)) return { ok: false, reason: 'no-text' }
  if (typeof deps?.llm?.prepareCall !== 'function') return { ok: false, reason: 'no-llm' }

  const model = deps.model ?? {}
  const counterpart = typeof input.counterpart === 'string' ? plainInlineText(input.counterpart).trim() : ''
  // 🔴 `context` 要在这里清理一次，不能指望调用方（2026-11-20 跨论文验证抓出）。
  //
  // `quote` 与 `counterpart` 都在这里过 `plainInlineText`，只有 `context` 原来直接用了
  // `input.context`。于是只要哪条调用路径忘了预清理，`context` 里就还带着
  // `<sup>1∗</sup>` 这类内联标签，而 `quote` 已经被清掉 ——
  // `locateIgnoringSpace` 当场落空，结构档返回 null，**静默掉进「长度由模型回复决定」
  // 的降级档**。实测这种块里模型抄短一半、跨度就只剩一半。
  //
  // 当前 `index.js` 的两条赋值路径都预清理过，所以不可达；但那是调用方的隐式契约，
  // 而这里恰恰是靠「两侧口径一致」才成立的判据。放在函数内自洽，代价只是一次替换。
  const context = typeof input.context === 'string' ? plainInlineText(input.context) : ''
  // 调用方知道 counterpart 属于哪一侧（index.js 的 fromSource），传进来就不必猜 ——
  // 猜错的代价见 {@link counterpartLanguage}：真实论文里 34% 的中文块会被判成英文。
  const counterpartKind = input.counterpartKind === 'source' || input.counterpartKind === 'translation'
    ? input.counterpartKind
    : undefined
  const alignment = counterpart ? {
    // 对齐这一档：**让模型从另一列里挑出对应内容**，不是让它重新翻一遍。
    //
    // 走过两次弯路，都记在这里，免得回潮：
    //   1. 「从 targetText 里挑最短唯一子串」→ 模型**回显选区**（划 `In this paper`、回它自己）；
    //   2. 「把选区翻成另一列的语言」→ 它能译，但用**自己一套措辞**，与另一列原文对不上
    //      （实测译出 `Our deep residual network`，原文写 `Our extremely deep residual nets`），
    //      而验收要求「结果出现在另一列里」，于是永远对不上。
    // 现在把 counterpart 全文交给它、让它照抄其中对应的一段，两个方向都命中。
    //
    // ## 三条必须写对的细节（都来自实测）
    //
    // 🔴 **指令必须进 user，不能只放 system**：本地 hy-mt2 端点（`api: openai-completions`）
    // 不认顶层 `system` 字段 —— 宿主 `llm-pi-ai` 的 `splitSystemPrompt` 把 system 折成
    // `systemPrompt`，这一路没把它落回 `messages[0]`。指令若只写在 system 里，模型收到的
    // user 里就只有一句没有指令的原话，它会自由发挥（实测 929 个汉字胡乱输出）。
    // 与 {@link buildSelectionPrompt} 那一档分开：那条走整篇翻译同一套 system，在能正确处理
    // system 的 provider 上照常工作；这一档只在「有 counterpart」时用，宁可自带指令。
    //
    // 🔴 **点名具体语言**：写成「另一种语言里的对应内容」这种抽象说法，模型会**原样回显输入**
    // （实测两个方向都落空）。必须写 `Output the English text …` 这种指名道姓的句子。
    //
    // 🔴 **说清「抄到哪里为止」**：只说 `Copy it exactly` 时它方向对、但停不下来 ——
    // 从正确的那句起头，一路写到 max_tokens（整段 449 字）。
    //
    // 🔴 但**不能一律要求「只抄第一句」**（2026-11-20 实测，用户截图）：选区跨三句时模型照办只抄
    // 一句，另一列只亮起开头 44 字（English 298 字 → 中文 44 字，而对应内容有 101 字）。
    // 选区的句数由用户决定，提示词不能替它拍板。现在两头都点明：该抄的整段，抄到内容结束为止。
    //
    // 🔴 **「答案只能来自 Paragraph」必须单独成句**（2026-11-27 实测 Hy-MT3）。
    //
    // 原措辞是 `Output the English text from the paragraph that corresponds to the Chinese.`，
    // 在 tencent/Hy-MT3-7B-GGUF 上两个方向都**原样回显输入**：英文选区回英文、中文选区回中文。
    // 逐条 A/B 之后根因不是「没说清语言」，而是这一句式被读成了「把选区转写一遍」——
    // 只要把约束换成 `Your answer must be copied from the Paragraph, never from the target.`
    // 单独占一行，再用 `The Paragraph is in X and the target is its Y translation.` 交代两侧语言，
    // 整句、多句、表格行三个方向全部命中（4/4）；仅把语言名换个位置（`The Paragraph is Chinese
    // and the Target is English. Copy the Chinese portion…`）仍会回显，可见起作用的是这一句约束。
    //
    // ⚠️ 剩下的已知短板：选区是**单个词**时（`注意力`）Hy-MT3 仍会把它当翻译任务而不是定位任务。
    // 结构档 {@link structuralSpan} 在能给出跨度时并不依赖这一档的回复，所以影响面只剩
    // 「结构档给不出跨度、且用户只划了一个词」的降级路径。
    system: '',
    user: 'Do not translate. Copy verbatim.\n\n'
      + 'Your answer must be copied from the Paragraph, never from the target.\n'
      + 'The Paragraph is in ' + otherLanguageName(counterpart, counterpartKind) + ' and the target is its '
      + quoteLanguageName(counterpart, counterpartKind) + ' translation.\n'
      + 'Output the ' + otherLanguageName(counterpart, counterpartKind) + ' substring of the Paragraph that the target translates — '
      + 'the whole span, which may cover several sentences. Copy it character for character.\n\n'
      + 'Paragraph:\n' + counterpart + '\n\n'
      + quoteLanguageName(counterpart, counterpartKind) + ' target:\n' + quote,
  } : null
  const local = !counterpart && isLocalTranslation(model)
  const compact = local && localProse(quote, input.targetLanguage)
  const signal = local ? AbortSignal.any(deps.signal ? [deps.signal] : []) : undefined
  let reference = input.reference
  let nearby = context.slice(0, GLOSS_CONTEXT_LIMIT)
  if (compact) {
    // 摘要和原段常含选区后续句，重复放入会诱发模型续译。短语保留附近语境消歧。
    reference = typeof reference === 'string' ? reference.split('\n', 1)[0].slice(0, 160) : ''
    if (reference.includes(quote)) reference = ''
    const at = context.indexOf(quote)
    nearby = quote.length <= 100 && at >= 0 && context.trim() !== quote
      ? context.slice(Math.max(0, at - 96), at + quote.length + 96) : ''
  }

  const send = async text => {
    signal?.throwIfAborted()
    const prompt = alignment ?? buildSelectionPrompt({
      quote: text, context: nearby, reference, referenceLimit: GLOSS_REFERENCE_LIMIT,
      glossary: deps.glossary, targetLanguage: input.targetLanguage, compact,
    })
    // 每次都要重新准备：宿主的一次性句柄二次派发会抛 INVALID_PREPARED_CALL（见 translate.js）。
    // 推理强度（D216）与整篇翻译同一条口径：设置里钉了档位才带，钉了就跟，不另设一套。
    const reasoningEffort = typeof model.reasoningEffort === 'string' && model.reasoningEffort !== '' ? model.reasoningEffort : undefined
    const prepared = await deps.llm.prepareCall({
      provider: model.provider,
      model: model.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      maxTokens: GLOSS_MAX_TOKENS,
    }, signal)
    signal?.throwIfAborted()
    // 🔴 与整篇翻译同一条规则：派发基座是 `prepared.config`，不是自己另写的一份。
    // 宿主会把路由默认值（defaultMaxTokens / defaultEffort）并进 prepared.config，而派发前
    // 是逐字段比较 —— 自己那份缺默认值就会被判成「配置在派发前被改动」（INVALID_PREPARED_CALL），
    // 于是官方与 opencode 模型上的划词释义每次都失败。
    const sessionId = typeof deps.sessionId === 'string' ? deps.sessionId : ''
    if (!prepared.config) throw new TypeError('dsh-paper: missing prepared.config')
    const request = {
      ...prepared.config,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt.user }] }],
      system: prompt.system,
      ...(signal ? { signal } : {}),
      ...(sessionId === '' ? {} : { sessionId }),
    }
    // 选区释义**从不附图**：页面图是整篇翻译为了拿到版式上下文才渲染的，一个词用不上，
    // 而渲染与落盘都是有代价的副作用。
    let raw = ''
    let finish = ''
    let usage
    for await (const chunk of prepared.stream(request)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
      else if (chunk?.type === 'usage') usage = chunk.usage
      else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        return { ok: false, reason: 'error', error: chunk.reason.failure?.message ?? '模型调用失败', usage }
      } else if (chunk?.type === 'finish') finish = typeof chunk.reason?.kind === 'string' ? chunk.reason.kind : ''
    }
    signal?.throwIfAborted()
    // 🔴 与整篇翻译同一条**完整性**规则：`max-tokens` 截断的回复不可能是完整译文，
    // 而 plain 档下它长得和正常回复一模一样，只是少了后半截 —— 收下就成了「看着像译文的半句话」。
    if (finish !== '' && finish !== 'stop') {
      return { ok: false, reason: 'error', error: `回复没有正常结束（终止原因 ${finish}），不收取被截断的释义`, usage }
    }
    const parsed = parsePlainReply(raw, [REPLY_ID])
    const zh = parsed.translations[0]?.zh ?? ''
    if (parsed.malformed || zh === '') {
      // 终止原因要留住：max-tokens 意味着回复被输出上限截断，与「模型什么都没返回」是两种
      // 故障，修法不同（抬上限 vs 换模型）。它不进译文，只进这条失败说明。
      const suffix = finish === '' || finish === 'stop' ? '' : `（终止原因 ${finish}）`
      return { ok: false, reason: 'error', error: `${parsed.detail || '模型没有返回译文'}${suffix}`, usage }
    }
    if (counterpart) {
      const matched = zh.trim()
      // 🔴 **不做前置的语言校验**（2026-11-20 真实数据回归后删掉）。
      //
      // 曾有一道「模型返回的不是目标语言」的前置判据，初衷是让错误说明说人话。但用整篇论文
      // 回归时它反而制造了 **66/219 次失败**：判据是「汉字数 > 拉丁字母数」，而真实译文里夹着
      // ImageNet、COCO、ILVRRC 2015、`$$…$$`、http 链接 —— 一段完全正确的中文，拉丁字母
      // 轻松反超汉字，于是被自己拦下；官方邮箱行、公式块更是 100% 误判。
      //
      // 它也是多余的：语言不对时模型给的串在另一列里**定位不到**，下游的位置校验一样会拒绝，
      // 而且拒绝得准。少一道会误伤的判据，比多一道「说人话」的说明更值。
      //
      // 🔴 **跨度由句子结构决定，不由模型的回复长度决定**（2026-11-20 定案）。
      //
      // 三轮实测同一个模型、同一段文字给出三个长度：不设终点抄到整段 449 字、设了终点只抄
      // 一句 44 字、改成「抄整个跨度」又抄过头 149 字（该 101）。**回复长度本身就是抖的。**
      //
      // 所以长度另算：选区在自己那段里覆盖了哪几个句读单元，就取另一列对应的那几个
      // （见 {@link structuralSpan}）。模型只用来**确认位置对不对**。
      const span = structuralSpan(context, quote, counterpart)
      // 表格明确判「译文里没有对应内容」时到此为止，不让模型补一个看起来像的东西。
      if (span && span.veto) {
        return { ok: false, reason: 'no-match', error: span.veto, usage }
      }
      const located = locateBySimilarity(counterpart, matched)
      if (span) {
        // 🔴 **模型没有否决权**（2026-11-20 A/B 实测推翻了原来的设计）。
        //
        // 原先这里有一道 veto：模型定位到的内容必须落在结构跨度上，否则拒绝。理由是
        // 「结构只看选区占自己那段的前几分之几，不知道两侧讲的是不是同一件事」。
        //
        // 那句话听着合理，但没量过。量了之后是反过来的：
        //
        // - 结构档位置准确率 **98.41%**（硬锚点：数字、缩略词、驼峰专名、型号，它们在译文里
        //   原样保留，与翻译语义无关。19.5 万句样本，只统计锚点跑到**别的句子**的真错位，
        //   把「缩写展开/音译」这类翻译行为排除在外）
        // - 再加一道 veto 之后，同样这批块上 **正确率从 98.3% 掉到 23.7%**（offset 型输入），
        //   **静默给错一点没少**（都是 1.1%）
        //
        // 也就是说：veto 触发 983 次，挡掉的**全是对的**。它没有换来任何安全，只是把正确答案
        // 变成了「对不上」。
        //
        // 根因是模型那侧本来就不该被期待：它抄多一句、抄少一句是常态（同一段文字三次调用给过
        // 449/44/149 三个长度）。拿一个已知会抖的信号去否决一个结构确定的信号，方向就错了。
        //
        // 模型仍然有用，只是用在**它擅长的两处**：定位（降级档拿它的起点）与结构给不出跨度时
        // 的兜底。到这一个分支时结构已经算出跨度，模型的话不再参与。
        // 结构算出来的跨度仍要过范围闸：推测出的段落可能比选区大得多（短选区尤甚）。
        //
        // 🔴 **公式块与表格不走这道闸**（2026-11-20 抓出）：
        //
        // 公式块：原子规则要求「碰到公式就整块上色」，而整块可能 82 字、用户只划了 20 字，
        // 按 20×4=80 的闸门当场误拒。整块正是公式块**应有**的答案。
        //
        // 表格：用户划一个单元格（`0.40%`、`LiLo`）时，**整行**才是正确答案 —— 表格是按行承载
        // 语义的，光给一个格子读者不知道它属于哪一行。实测按 5 字选区的 20×4 闸门会把 89 字的
        // 行拦下，23.3% 的表格选区卡在这里。
        const structured = looksNonProse(counterpart) || looksTable(counterpart)
        const proseBlock = !structured
        const spanLimit = Math.max(64, Math.ceil(quote.length * (counterpart.length / Math.max(1, context.trim().length)) * 4))
        if (proseBlock && span.text.length > spanLimit) {
          return { ok: false, reason: 'no-match',
            error: '算出的对应段落比选区大太多（' + span.text.length + ' 字，选区 ' + quote.length + ' 字）：'
              + span.text.slice(0, 60), usage }
        }
        return { ok: true, zh: span.text, usage }
      }
      if (!located) {
        return { ok: false, reason: 'no-match',
          error: (matched === 'NONE' ? '模型判定没有对应内容' : '没能在另一列里找到足够相似的一段')
            + '：' + matched.slice(0, 80), usage }
      }
      // 降级档：结构给不出跨度（两侧句数不等、选区不在 context 里等）。
      //
      // 🔴 **但「按句选中」与「划一个词」要区别对待**（2026-11-20 回归抓出）：
      // 吸附到句边界只对前者成立。用户划一个术语（`mechanisms`）时，把 `机制` 吸附成
      // 「注意力机制在远距离中退化。」是**替用户扩大范围**，他并没有要整句。
      //
      // 判据用与结构档同一个：选区覆盖它所在句读单元的比例。够高才按句吸附。
      // 🔴 公式块：降到这一档说明 structuralSpan 判「选区不在这块里」，那就是真的对不上，
      // 不能拿模型定位结果硬凑 —— 公式块没有「就近吸附」这回事。
      if (looksNonProse(counterpart)) {
        return { ok: false, reason: 'no-match',
          error: '选区与这块公式对不上：' + matched.slice(0, 60), usage }
      }
      const wholeSentence = selectsWholeSentence(context, quote)
      if (!wholeSentence) return { ok: true, zh: located, usage }
      const snapped = snapToSentence(context, quote, counterpart, located)
      return { ok: true, zh: snapped ? snapped.text : located, usage }
    }
    return { ok: true, zh, usage }
  }

  const run = async text => {
    try {
      return deps.gate === undefined ? await send(text) : await deps.gate.run(() => send(text))
    } catch (error) {
      return { ok: false, reason: 'error', error: String(error?.message ?? error) }
    }
  }
  const parts = compact ? selectionParts(quote) : [quote]
  if (parts.length === 1) return run(quote)
  const results = await Promise.all(parts.map(run))
  const usage = results.reduce((sum, result) => addUsage(sum, result.usage), undefined)
  const failed = results.find(result => !result.ok)
  return failed ? { ...failed, usage } : { ok: true, zh: results.map(result => result.zh).join(''), usage }
}
