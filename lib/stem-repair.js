/**
 * 论文资产被劈成两套主名时的对账与修复（D178）。
 *
 * 🔴 **为什么会劈开**：`pdfName` 同时是一篇论文 9 个资产的主名（见 store-paths.js）。`add()`
 * 早先跟着**源文件名**走，而用户目录里的文件名可能已经和记录里冻结的那个不同（D156 改过名、
 * 或用户自己改过）—— 于是同一个 `library/<documentId>/` 目录里落下两套主名的资产：
 * 记录指向的那套缺块列表/译文/划线，另一套有。
 *
 * 症状不是"文件多了几个"：缺 `.content.json` 意味着块列表读不出来，`planTranslation` 直接报
 * 「这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译」—— 一键翻译整批里就有两篇卡在这。
 *
 * 🔴 **目录即论文**：`library/<documentId>/` 里的所有文件都属于同一篇（documentId 是 PDF 内容的
 * sha256）。所以同目录里另一个主名的文件不是"别人的东西"，就是这篇论文自己的另一半。判据仍然
 * 收紧到「**恰好一个**别的候选主名」：多份就只报告不猜（同一条口径 —— 错误的线比没有线更坏）。
 *
 * 🔴 **覆盖正文前必须逐字核对**：把另一套的 `.md` 搬过来是为了拿回 `<!-- b:id -->` 块标记，
 * 不是为了让两份正文互相覆盖。去掉标记后不是逐字相同就一个字节都不动 —— 宁可继续没有标记，
 * 也不能把用户正在读的正文换成另一份内容。
 */
import { copyFile, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hydrateDocument } from './portable.js'
import { stemOf, storePathsOf } from './store-paths.js'

/** 主名派生出来的资产后缀。**最长优先**：`.outline.md` 必须先于 `.md` 试，否则主名会被截成 `X.outline`。 */
const ASSET_SUFFIXES = ['.outline.md', '.content.json', '.dsh-paper.json', '.translation.json', '.reader.json', '.discussion.json', '.item.json', '.pdf', '.md']

/** 记录这套里缺了就去另一套拿的资产。正文与目录另走 adoptMarked（要逐字核对，不能直接搬）。 */
const ADOPTED_SUFFIXES = ['.content.json', '.translation.json', '.reader.json', '.discussion.json', '.item.json']

const BLOCK_MARKER = /^<!-- b:[\w.-]+ -->\r?\n?/gm
const OUTLINE_RANGE = / \[b:[^\]]*\]/g

function errorText(error) {
  return String(error?.message ?? error).slice(0, 500)
}

/** 去掉块标记。用来把"有没有标记"与"内容对不对"分开看。 */
export function withoutBlockMarkers(text) {
  return String(text ?? '').replace(BLOCK_MARKER, '')
}

/** 去掉目录里的 `[b:… .. b:…]` 区间，只留标题与缩进。 */
export function withoutOutlineRanges(text) {
  return String(text ?? '').replace(OUTLINE_RANGE, '')
}

/** 比较正文时忽略行尾差异：同一份内容在 Windows 与 LF 两种写法下都算相同。 */
function sameText(left, right) {
  return String(left ?? '').replace(/\r\n/g, '\n') === String(right ?? '').replace(/\r\n/g, '\n')
}

/**
 * 同目录里"另一套"的主名。**恰好一个**才返回，0 个或 2 个以上都返回空串。
 *
 * @param {string[]} names 目录下的文件名（不含子目录）。
 * @param {string} stem 记录当前用的主名。
 * @returns {string} 唯一候选主名，或空串。
 */
export function donorStemOf(names, stem) {
  const others = new Set()
  for (const name of names) {
    const suffix = ASSET_SUFFIXES.find(candidate => name.endsWith(candidate))
    if (suffix === undefined) continue
    const owner = name.slice(0, name.length - suffix.length)
    if (owner === '' || owner === stem) continue
    others.add(owner)
  }
  return others.size === 1 ? [...others][0] : ''
}

async function readText(path) {
  try { return await readFile(path, 'utf8') } catch { return undefined }
}

/**
 * 把另一套的正文/目录搬过来 —— **只在两边去掉标记后逐字相同**时动手。
 *
 * 记录那份整个不在时直接拿另一套的补上（它自己就是这篇论文的资产，没有"换成别的内容"的风险）；
 * 两份都在就要求逐字核对，不同就原样不动，让记录这份继续保持没有标记的状态。
 *
 * @returns {Promise<boolean>} 是否动过盘。
 */
async function adoptMarked(targetPath, donorPath, strip) {
  const donor = await readText(donorPath)
  if (donor === undefined) return false
  const target = await readText(targetPath)
  if (target === undefined) {
    await copyFile(donorPath, targetPath)
    return true
  }
  if (sameText(donor, target)) return false
  if (!sameText(strip(donor), strip(target))) return false
  await writeFile(targetPath, donor, 'utf8')
  return true
}

/**
 * 修一篇论文。返回 `{changed, reason, files, swapped, contentPath}`，**不碰记录**（落记录由调用方统一做）。
 *
 * @param {{runtimeRoot: string, document: object}} input
 */
export async function repairDocumentStem({ runtimeRoot, document }) {
  const empty = { changed: false, files: [], swapped: [], contentPath: '' }
  const paths = storePathsOf(runtimeRoot, document)
  if (!paths) return { ...empty, reason: 'no-id' }
  const stem = stemOf(document.pdfName)
  let names
  try { names = await readdir(paths.dir) } catch (error) {
    if (error?.code === 'ENOENT') return { ...empty, reason: 'no-dir' }
    throw error
  }
  const donor = donorStemOf(names, stem)
  if (donor === '') return { ...empty, reason: 'no-donor' }
  const files = []
  for (const suffix of ADOPTED_SUFFIXES) {
    if (!names.includes(donor + suffix) || names.includes(stem + suffix)) continue
    await copyFile(join(paths.dir, donor + suffix), join(paths.dir, stem + suffix))
    files.push(suffix)
  }
  const swapped = []
  if (await adoptMarked(join(paths.dir, stem + '.md'), join(paths.dir, donor + '.md'), withoutBlockMarkers)) swapped.push('.md')
  if (await adoptMarked(join(paths.dir, stem + '.outline.md'), join(paths.dir, donor + '.outline.md'), withoutOutlineRanges)) swapped.push('.outline.md')
  const contentName = stem + '.content.json'
  const contentPath = names.includes(contentName) || files.includes('.content.json') ? contentName : ''
  return { changed: files.length > 0 || swapped.length > 0, reason: 'ok', files, swapped, contentPath }
}

/**
 * 对账全部 sidecar 记录，把劈开的资产搬回记录主名，并补上 `artifact.contentPath`。
 *
 * 🔴 **一次 `update` 落所有记录**：逐条 `updateDocument` 会把整份 state.json 重写 N 遍
 * （每次还要抢一次跨进程状态锁），与 compact 的既有口径一致。
 *
 * @param {{root: string, snapshot: Function, rawArchivedDocuments: Function, update: Function, writeArchivedDocument: Function}} repository
 * @param {{info?: Function, warn?: Function}} [logger]
 * @returns {Promise<{repaired: Array<object>, failures: Array<{id: string, error: string}>}>}
 */
export async function repairSplitStems(repository, logger) {
  const state = await repository.snapshot()
  const hot = new Map(Object.entries(state.documents ?? {}))
  const cold = new Map((await repository.rawArchivedDocuments()).map(document => [document.id, document]))
  const ids = new Set([...hot.keys(), ...cold.keys()])
  const patches = new Map()
  const failures = []
  for (const id of ids) {
    const base = hot.get(id) ?? cold.get(id)
    if (base?.artifact?.kind !== 'sidecar') continue
    // 🔴 记录上没有主名就不动。sidecar 冷记录在 archive/ 里只留 `{ id, pdfPath, artifact }`
    // （writeArchivedRecord 显式剔掉 pdfName），于是 stemOf(undefined) 落到兜底名 'document'，
    // 而目录里那套**真实主名**的资产会被 donorStemOf 当成「劈开的两套」，正文被复制成
    // `document.md` —— 冷记录每被驱逐一次就白占一份全文，而且对账会永远认为它「劈开了」。
    // 「搬回记录主名」在没有主名时本来就没有目标；按本模块自己的口径（多份候选只报告不猜）跳过。
    if (typeof base.pdfName !== 'string' || base.pdfName === '') continue
    try {
      const result = await repairDocumentStem({ runtimeRoot: repository.root, document: base })
      const missingContent = result.contentPath !== '' && (typeof base.artifact.contentPath !== 'string' || base.artifact.contentPath === '')
      if (!result.changed && !missingContent) continue
      patches.set(id, { document: base, contentPath: missingContent ? result.contentPath : '', files: result.files, swapped: result.swapped })
    } catch (error) {
      failures.push({ id, error: errorText(error) })
    }
  }
  const repaired = []
  if (patches.size > 0) {
    await repository.update(async current => {
      for (const [id, patch] of patches) {
        const record = current.documents?.[id]
        const target = record ?? patch.document
        if (patch.contentPath !== '' && target?.artifact?.kind === 'sidecar') target.artifact.contentPath = patch.contentPath
        try {
          await repository.writeArchivedDocument(hydrateDocument(target))
        } catch (error) {
          failures.push({ id, error: errorText(error) })
          continue
        }
        if (record) current.documents[id] = target
        repaired.push({ id, files: patch.files, swapped: patch.swapped })
      }
    })
  }
  for (const item of repaired) {
    logger?.info?.(`dsh-paper stem repair: 论文 ${item.id} 的资产从另一套主名搬回 ${item.files.length + item.swapped.length} 个文件`)
  }
  for (const failure of failures) {
    logger?.warn?.(`dsh-paper stem repair: 论文 ${failure.id} 修复失败：${failure.error}`)
  }
  return { repaired, failures }
}
