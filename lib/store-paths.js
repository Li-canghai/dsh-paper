import { copyFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * 一篇论文在 runtime 里的**持久资产**布局（D127/D128）—— 全插件**唯一**的路径所有者。
 *
 * 布局：`<runtimeRoot>/library/<documentId>/`，documentId 是该 PDF 的 sha256。
 *
 * 🔴 **不是** `documents/<hash>/`：那一层是 resolver 的**解析 scratch**（`documents/<hash>/<job>/`），
 * 发布后被 `cleanScratch` 整个 `rm -rf` 回收。持久资产放那里会被清掉，所以独占 `library/` 一层。
 *
 * 目录内（主名 = 入库时冻结的 `pdfName` 剥掉 `.pdf`，空则 `'document'`）：
 *
 *   <主名>.pdf                       入库时复制进来的 PDF 本体（D128；用主名，整目录主名统一）
 *   <主名>.md                        Markdown（解析产物）
 *   <主名>.outline.md                章节树
 *   <主名>.content.json              MinerU 原始块列表（可选产物）
 *   <主名>.dsh-paper.json            manifest
 *   <主名>.translation.json          译文
 *   <主名>.reader.json               划线与笔记
 *   <主名>.discussion.json           边注/讨论
 *   <主名>.item.json                 库条目（星标/标签/回收站/进度）
 *
 * 主名规则与旧 analysis/ 布局同源 —— 同一篇从 PDF 旁搬到 runtime 后**文件名不变，只是目录换了**。
 *
 * 🔴 **只收文档记录，不收零散的 pdfName 字符串。** 记录里的 `pdfName` 是入库那一刻冻结的原始文件名，
 * 此后不再改（`reparse` 全程不碰它）。调用方**不得**从 `pdfPath` 现算主名 —— 那会让"原 PDF 改名/移走"
 * 改变主名、把所有派生路径全打断（与 D127"改名仍能命中"直接冲突）。把签名收窄成收记录，就是为了
 * 让那条错误写法在编译期就写不出来。
 *
 * 别的模块**不得自己拼这些路径**。要哪个文件，向本模块要。
 */

/** `<runtimeRoot>/library`。 */
export function libraryAssetsRoot(runtimeRoot) {
  return join(runtimeRoot, 'library')
}

/**
 * 页面图缓存的根：index.js 传给 `renderPageImages` 的 `cacheDir`。
 *
 * 🔴 一篇论文的页面图缓存**不在** `library/<id>/` 里 —— 它按内容标识单独分层
 * （`<cacheDir>/pages/<内容标识>/`）。一篇读满的论文这里可以有几 MB，
 * 永久删除时漏掉它，就再也没有任何回收路径。
 */
export function pageImageCacheRoot(runtimeRoot) {
  return join(runtimeRoot, 'page-images')
}

/** `<cacheDir>` 下按内容标识分目录的那一层；渲染器与 purge 共用这一个字面量。 */
export const PAGE_IMAGE_PAGES_DIR = 'pages'

/** 一篇论文的页面图缓存目录；`documentId` 为空或不是合法路径段时返回 undefined（没有可删的目标）。 */
export function pageImageCacheDirOf(runtimeRoot, documentId) {
  const id = typeof documentId === 'string' ? documentId : ''
  if (!isSafeSegment(id)) return undefined
  return join(pageImageCacheRoot(runtimeRoot), PAGE_IMAGE_PAGES_DIR, id)
}

// ---------------------------------------------------------------------------
// 跨篇检索索引（**可重建的加速层**：删掉整个 index/ 不丢任何用户数据）

/**
 * `<runtimeRoot>/index`：倒排、manifest 与每篇的块长度都在这。
 *
 * 与 `library/` 分开的理由：`library/<id>/` 里全是**不可重建**的用户资产（PDF 副本、正文、
 * 划线、条目），而这一层随时可以整目录删掉重建 —— 混在一起会让「删了重来」变得很危险。
 */
export function searchIndexRoot(runtimeRoot) {
  return join(runtimeRoot, 'index')
}

/** SQLite is a rebuildable index. Legacy JSON shards are retained until manually removed. */
export function indexDatabasePath(runtimeRoot) {
  return join(searchIndexRoot(runtimeRoot), 'search.sqlite')
}

export function indexManifestPath(runtimeRoot) {
  return join(searchIndexRoot(runtimeRoot), 'manifest.json')
}

export function indexTermsDir(runtimeRoot) {
  return join(searchIndexRoot(runtimeRoot), 'terms')
}

export function indexDocsDir(runtimeRoot) {
  return join(searchIndexRoot(runtimeRoot), 'docs')
}

/**
 * 一个字符串能不能**原样**当一个路径段落（目录名或文件主名）拼进路径。
 *
 * 🔴 这是本模块作为「唯一路径所有者」的自守：调用方传进来的 id / 主名大多来自记录，
 * 而记录里的字段有几个来源（`/rename` 的键入名、`/rebind` 的路径、旧版本留下的记录）。
 * 只要有一个漏过清洗，`join()` 就会把它当成分隔符解掉、算出目标目录之外的路径 ——
 * 而 `purge` 会拿这里的结果做 `rm(recursive, force)`。于是：
 *
 *   - 分隔符（`/` 与 `\`，两个平台都挡：同一份状态文件可能被另一个平台读到）
 *   - `.` / `..` 这种整段就是跳转的名字
 *   - 控制字符（`\u0000-`）与 NUL 截断
 *   - 盘符形状（`C:`）：不带分隔符也能让 Windows 的 `join` 把前半段丢掉
 *
 * 都判为不安全。**不收窄到 64 位哈希**：id 是哈希，但主名是文件名，且旧记录里还有
 * 非哈希形状的历史值；这一层挡的是「越界」，不是「不像哈希」。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeSegment(value) {
  if (typeof value !== 'string') return false
  if (value === '' || value === '.' || value === '..') return false
  if (/[\\/\u0000-\u001f]/.test(value)) return false
  if (/^[A-Za-z]:/.test(value)) return false
  return true
}

/** 主名规则：与 library.js 的 stemOf、旧 portable.js 的 analysisPathsOf 逐字相同。 */
export function stemOf(pdfName) {
  const stem = String(pdfName ?? '').replace(/\.pdf$/i, '')
  return stem === '' ? 'document' : stem
}

export const MANIFEST_SUFFIX = '.dsh-paper.json'
export const TRANSLATION_SUFFIX = '.translation.json'
export const READER_SUFFIX = '.reader.json'
export const DISCUSSION_SUFFIX = '.discussion.json'
export const ITEM_SUFFIX = '.item.json'

/**
 * 一篇论文的全部落点。
 *
 * @param {string} runtimeRoot 插件 runtime 根（index.js 的 `runtimeRoot(config)`）。
 * @param {{id?: string, pdfName?: string}} document 文档记录（用冻结的 `id` 与 `pdfName`）。
 * @returns 各文件的绝对路径；只回答"该放哪"，不代表文件存在。记录缺 `id` 时返回 undefined。
 */
export function storePathsOf(runtimeRoot, document) {
  const id = typeof document?.id === 'string' ? document.id : ''
  // 🔴 两个段落都要判：id 决定目录，主名决定文件名。它们任一不是合法路径段时这里回 undefined，
  // 与「没有 id」同一条契约（调用方按「定位不到」处理），而不是拼出一个越界的路径交出去。
  if (!isSafeSegment(id)) return undefined
  const stem = stemOf(document.pdfName)
  if (!isSafeSegment(stem)) return undefined
  const dir = join(libraryAssetsRoot(runtimeRoot), id)
  return {
    dir,
    pdf: join(dir, `${stem}.pdf`),
    markdown: join(dir, `${stem}.md`),
    outline: join(dir, `${stem}.outline.md`),
    content: join(dir, `${stem}.content.json`),
    manifest: join(dir, `${stem}${MANIFEST_SUFFIX}`),
    translation: join(dir, `${stem}${TRANSLATION_SUFFIX}`),
    reader: join(dir, `${stem}${READER_SUFFIX}`),
    discussion: join(dir, `${stem}${DISCUSSION_SUFFIX}`),
    item: join(dir, `${stem}${ITEM_SUFFIX}`),
  }
}
// ---------------------------------------------------------------------------
// 解析 scratch（与持久资产分层）

/** `<runtimeRoot>/documents`：resolver 的解析 scratch 根（现状沿用，发布即回收）。 */
export function scratchRoot(runtimeRoot) {
  return join(runtimeRoot, 'documents')
}

/** 一篇论文的解析 scratch 根目录 `<runtimeRoot>/documents/<hash>`；id 为空或不是合法路径段时 undefined。 */
export function scratchDocumentDir(runtimeRoot, documentId) {
  const id = typeof documentId === 'string' ? documentId : ''
  if (!isSafeSegment(id)) return undefined
  return join(scratchRoot(runtimeRoot), id)
}

/** 一次解析作业自己的输出目录（不含模型层）：`<runtimeRoot>/documents/<hash>/<job>`。 */
export function scratchJobRoot(runtimeRoot, documentId, jobId) {
  return join(scratchRoot(runtimeRoot), documentId, jobId)
}

/** 一次解析作业自己的输出目录 `<runtimeRoot>/documents/<hash>/<job>/<model>`。 */
export function scratchJobDir(runtimeRoot, documentId, jobId, model) {
  return join(scratchJobRoot(runtimeRoot, documentId, jobId), model)
}

// ---------------------------------------------------------------------------
// 入库复制 PDF（D128）

let copySequence = 0

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RETRY_ATTEMPTS = 10

async function replaceFile(temporary, path) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      if (!RETRY_CODES.has(error?.code) || attempt >= RETRY_ATTEMPTS - 1) throw error
      await wait(20 * (attempt + 1))
    }
  }
}

/**
 * 把源 PDF 复制到 `target`（runtime 那篇目录里，`<主名>.pdf`）。同哈希幂等：
 * 目标已存在且体积一致就直接复用，不重复拷贝（D128/Q2-A）。走临时文件 + 原子替换，
 * 序号口径与 storage.js / library.js 一致。
 *
 * @returns {Promise<{path: string, copied: boolean}>} copied=false 表示命中已有副本。
 */
/**
 * 入库那一刻把源 PDF 复制进 runtime（D128），返回**指向副本**的 pdf 描述对象。
 *
 * 🔴 复制只在这里发生，且幂等（同哈希不重复拷贝）。调用方此后一律用返回的对象 ——
 * `path` 是 runtime 副本，`name` 仍是原始文件名（主名靠它冻结，改名不影响资产位置）。
 * 复制之后，资产与 PDF 同目录，artifact 里的相对路径退化成纯文件名。
 */
export async function storePdfCopy(runtimeRoot, pdf) {
  const paths = storePathsOf(runtimeRoot, { id: pdf.hash, pdfName: pdf.name })
  // 这里抛而不是让 `paths.pdf` 崩成 TypeError：哈希必是 sha256、主名来自 basename，
  // 走到这一行说明上游给了不合形状的值，一句能定位的错误比调用栈有用。
  if (!paths) throw new Error('无法为这篇 PDF 定位存储目录：id 或主名不是合法的路径段')
  await copyPdfIntoStore(pdf.path, paths.pdf, pdf.size)
  return { ...pdf, path: paths.pdf }
}

export async function copyPdfIntoStore(sourcePath, target, expectedSize) {
  await mkdir(dirname(target), { recursive: true })
  try {
    const existing = await stat(target)
    if (existing.isFile() && (!Number.isFinite(expectedSize) || existing.size === expectedSize)) {
      return { path: target, copied: false }
    }
  } catch {}
  copySequence += 1
  const temporary = `${target}.${process.pid}.${Date.now()}.${copySequence}.tmp`
  await copyFile(sourcePath, temporary)
  await replaceFile(temporary, target)
  return { path: target, copied: true }
}

