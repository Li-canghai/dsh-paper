/**
 * 编排层：把获取、预处理、切块、对齐、合并串成一条可整体失败的流水线。
 *
 * 这一层是「零退化」的**唯一执行点**：任何一步不通过都返回 degraded（或 skipped），
 * **不产出任何要落盘的东西**，调用方据此原样走 MinerU 那条路。所以这里的每个 return
 * 都必须带上原因码，让日志能说清「为什么这次没用源码」。
 *
 * 判定顺序（方案第 3.2 节）：
 *   not-arxiv → 不发请求
 *   network    → e-print 拿不到
 *   no-tex / no-main / pdf-only / macros → 包不可用（预处理判定）
 *   empty      → 切出的块少于 5 个
 *   align      → 直连率低于 50%（有 PDF 文本层时）
 *   mismatch   → 合并后的块数与原块数比越界
 *
 * 有 IO（下载、读缓存），但没有隐藏状态：所有注入项都从参数进。
 */
import { createHash } from 'node:crypto'

import { DEGRADE_REASON, fetchEprint, normalizeArxivId } from './tex-fetch.js'
import { prepareDocument } from './tex-prepare.js'
import { blocksOfDocument } from './tex-blocks.js'
import { alignBlocks } from './tex-align.js'
import { mergeContentList } from './tex-merge.js'
import { materializeFigure } from './tex-figures.js'
import { plainInlineText } from './inline-html.js'

/** 非 arXiv 来源的原因码：这一条不是降级，是「压根不该走这条路」。 */
export const SKIP_REASON = 'not-arxiv'

/** 切出的块少于这个数就判 empty：一篇真论文不可能只有两三个块。 */
const MIN_BLOCKS = 5
/** 直连率下限。实测现代论文 63.9%–69.1%，取 50% 留出余量。 */
const MIN_DIRECT_RATIO = 0.5
/** 合并后块数与原块数的比值上下限。超出说明两边不是同一篇（或切块炸了）。 */
const MIN_COUNT_RATIO = 0.5
const MAX_COUNT_RATIO = 2
/** 交叉引用编号与 PDF 允许的差异比例（对称差 / 并集）。超过就整篇不用编号。 */
const CROSS_REF_TOLERANCE = 0.1

/** 图片可能省略扩展名：按常见后缀逐个试，找不到就放弃这张图。 */
const FIGURE_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.eps']

function resolveFigureFile(path, files) {
  const clean = String(path ?? '').replace(/\\/g, '/').trim()
  if (clean === '') return null
  const candidates = [clean]
  if (!/\.[a-z0-9]+$/i.test(clean)) {
    for (const extension of FIGURE_EXTENSIONS) candidates.push(clean + extension)
  }
  for (const candidate of candidates) {
    const found = files.find(file => file.name.toLowerCase() === candidate.toLowerCase())
    if (found !== undefined) return found
  }
  return null
}

/**
 *
 * @param {{mineruList: Array<object>, arxivId?: string, version?: string,
 *          pdfLines?: Array<object>, fetchImpl?: Function, cacheDir?: string,
 *          logger?: object, options?: object}} input
 * @returns {Promise<{state: 'ready'|'degraded'|'skipped', reason?: string, detail?: string,
 *            list?: Array<object>, report?: object}>}
 */
export async function buildTexContentList({
  mineruList,
  arxivId = '',
  version = '',
  pdfLines = [],
  fetchImpl,
  cacheDir = '',
  figureDir = '',
  figureRunner,
  logger,
  options = {},
  signal,
} = {}) {
  const base = Array.isArray(mineruList) ? mineruList : []
  const normalized = normalizeArxivId(arxivId)
  if (normalized === null) {
    return { state: 'skipped', reason: SKIP_REASON, detail: '来源不是 arXiv，不尝试源码解析' }
  }

  const fetched = await fetchEprint({
    id: normalized.id,
    version: version === '' ? normalized.version : version,
    fetchImpl,
    cacheDir,
    // 慢网络下 30s 两次都不够（实测 export.arxiv.org 会有超过 30s 的响应）；
    // 调用方可以放宽，默认仍走 fetchEprint 自己的 30s。
    ...(Number.isFinite(options.fetchTimeoutMs) ? { timeoutMs: options.fetchTimeoutMs } : {}),
    signal,
    logger,
  })
  if (fetched.state !== 'ready') {
    return { state: 'degraded', reason: fetched.reason ?? DEGRADE_REASON.NETWORK, detail: fetched.detail ?? '', stage: 'fetch' }
  }

  const prepared = prepareDocument({ files: fetched.files })
  if (prepared.state !== 'ready') {
    return { state: 'degraded', reason: prepared.reason, detail: prepared.detail ?? '', stage: 'prepare' }
  }

  const blocks = blocksOfDocument(prepared.body)
  if (blocks.items.length < MIN_BLOCKS) {
    return { state: 'degraded', reason: DEGRADE_REASON.EMPTY, detail: '只切出 ' + blocks.items.length + ' 个块', stage: 'blocks' }
  }

  const aligned = alignBlocks(blocks.items, pdfLines)
  // 没有 PDF 文本层时不判直连率：判了必然 0，会把所有离线/破损文本层的情形一起毙掉。
  // 但位置准确性是方案的三要素之一，所以这种情况仍然降级 —— 交给调用方决定要不要
  // 显式传一个允许无位置的开关。
  if (!Array.isArray(pdfLines) || pdfLines.length === 0) {
    return {
      state: 'degraded', reason: DEGRADE_REASON.ALIGN,
      detail: '没有可用的 PDF 文本层，无法确定位置', stage: 'align',
    }
  }
  const requiredRatio = Number.isFinite(options.minDirectRatio) ? options.minDirectRatio : MIN_DIRECT_RATIO
  if (aligned.stats.directRatio < requiredRatio) {
    return {
      state: 'degraded', reason: DEGRADE_REASON.ALIGN,
      detail: '直连率 ' + (aligned.stats.directRatio * 100).toFixed(1) + '%（下限 ' + (requiredRatio * 100) + '%）',
      stage: 'align',
    }
  }

  // 图：先落盘再插块。落不下就跳过这张 —— 宁可少一张图，也不要留下指向不存在文件的 img_path。
  const figureBlocks = []
  if (typeof figureDir === 'string' && figureDir !== '' && Array.isArray(blocks.figures) && blocks.figures.length > 0) {
    for (const figure of blocks.figures) {
      const file = resolveFigureFile(figure.path, fetched.files)
      if (file === null) continue
      const targetName = 'texfig-' + createHash('sha256').update(file.name).digest('hex').slice(0, 12) + '.png'
      const materialized = await materializeFigure({
        name: file.name,
        bytes: file.bytes,
        targetDir: figureDir,
        targetName,
        runner: figureRunner,
      })
      if (materialized === null) continue
      figureBlocks.push({ ...figure, img: materialized.path })
    }
  }
  // 插进对齐后的块序列：位置取自源码里的块序号（它前面最近一块之后）。
  let figureInserted = 0
  for (const figure of figureBlocks) {
    const at = Math.max(0, Math.min(aligned.items.length, figure.afterIndex + figureInserted))
    const before = aligned.items[at - 1]
    aligned.items.splice(at, 0, {
      type: 'image',
      img_path: figure.img,
      ...(figure.caption === '' ? {} : { image_caption: [figure.caption] }),
      page_idx: Number.isInteger(before?.page_idx) ? before.page_idx : 0,
      ...(Array.isArray(before?.bbox) ? { bbox: before.bbox } : {}),
    })
    figureInserted += 1
  }


/**
 * 交叉引用的自检：拿源码侧算出的图表编号与 MinerU 侧（PDF 上真实的编号）对一遍。
 *
 * 为什么需要：编号是按 LaTeX 计数器算的，而每篇论文的模板都可能多出几种带 `\\caption` 的容器
 * （wrapfigure / longtable / algorithm / captionof）。实测 716 对编号里 550 对与 PDF 一致（76.8%），
 * 其余是**系统性偏移**（`Figure 3` 对 `Figure 5`、`Table 10` 对 `Table 19`）—— 计数器漏数或多数。
 *
 * 错编号比留空更糟：读者会照着它去翻一张不存在的图。所以先自检，不一致就整篇不用编号，
 * 由合并层让这些段落退回 MinerU（那边有 PDF 上印的编号）。没有可比对的编号时不因此否定。
 */
function crossRefTrust(items, base) {
  const pattern = /\b(Table|Figure|Fig\.|Algorithm)\s*(\d+(?:\.\d+)*)/g
  const collect = (list, textOf) => {
    const out = new Map()
    for (const item of list) {
      const text = textOf(item)
      if (text === '') continue
      for (const match of text.matchAll(pattern)) {
        const kind = match[1] === 'Fig.' ? 'Figure' : match[1]
        if (!out.has(kind)) out.set(kind, new Set())
        out.get(kind).add(match[2])
      }
    }
    return out
  }
  const mine = collect(items, (item) => (typeof item?.text === 'string' ? item.text : ''))
  const truth = collect(base, (item) => plainInlineText(typeof item?.text === 'string' ? item.text : ''))
  let seen = 0
  let differ = 0
  for (const [kind, set] of mine) {
    const other = truth.get(kind)
    if (other === undefined) continue
    for (const value of set) {
      seen += 1
      if (!other.has(value)) differ += 1
    }
    for (const value of other) {
      if (!set.has(value)) { seen += 1; differ += 1 }
    }
  }
  if (seen === 0) return true
  return differ / seen <= CROSS_REF_TOLERANCE
}
  const refTrust = crossRefTrust(aligned.items, base)
  const merged = mergeContentList(base, aligned.items, { ...options, refTrust })
  const ratio = base.length === 0 ? 1 : merged.list.length / base.length
  if (ratio < MIN_COUNT_RATIO || ratio > MAX_COUNT_RATIO) {
    return {
      state: 'degraded', reason: DEGRADE_REASON.MISMATCH,
      detail: '合并后块数比 ' + ratio.toFixed(2) + '（允许 ' + MIN_COUNT_RATIO + '–' + MAX_COUNT_RATIO + '）',
      stage: 'merge',
    }
  }

  return {
    state: 'ready',
    list: merged.list,
    report: {
      source: fetched.source,
      arxivId: normalized.id,
      version: version === '' ? normalized.version : version,
      mainFile: prepared.mainFile,
      documentClass: prepared.documentClass,
      macros: prepared.macros,
      environments: prepared.environments,
      includes: prepared.includes,
      bodyChars: prepared.bodyChars,
      expandedCalls: prepared.expandedCalls,
      unresolvedCalls: prepared.unresolvedCalls,
      unknownCommands: prepared.stats,
      blocks: blocks.stats,
      figures: figureBlocks.length,
      align: aligned.stats,
      merge: merged.stats,
      refTrust,
      applied: merged.applied,
    },
  }
}

/** 导出阈值，供测试与调参引用。 */
export const PIPELINE_LIMITS = { MIN_BLOCKS, MIN_DIRECT_RATIO, MIN_COUNT_RATIO, MAX_COUNT_RATIO }
