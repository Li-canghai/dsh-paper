import { readFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isPageImageUnavailable } from './page-image.js'
import { PAPER_IDS, paperVariant } from './paper-sheets.js'

/**
 * 宿主资源路由：把 MinerU 结果目录里的图片与页面位图**按字节**喂给浏览器。
 *
 * 客户端用 `<img src="/api/dsh-paper/analysis-asset?...">` 取图，而 `<img onError>` 只认状态码，
 * 所以这里回的是原始字节而不是 JSON 信封；出错时回一句纯文本原因（界面只当它失败，原因留给
 * 开发面板）。
 *
 * 两条路由的依赖**全部由 deps 注入**，测试可整体替身（不起 uvx、不碰网络、不碰 runtime 目录）：
 *
 * - `documentFor(documentId)` —— 查表函数，返回 `{ markdownPath, pdfPath }`（Promise 或同步值都行，
 *   查不到返回 null）。`markdownPath` 供 `/analysis-asset` 定结果目录，`pdfPath` 供 `/page-image` 渲染。
 * - `renderPageImages(input, options)` —— **必须是 lib/page-image.js 的那一个**：D49 要求共用渲染器与
 *   缓存族、只取不同 width variant。这里不新建渲染链。
 * - `cacheDir` —— 页面图缓存根目录（`<cacheDir>/pages/<内容标识>/<页码>@<宽度>.webp`）。
 * - `command` —— 可选启动器覆盖，原样透传给 renderPageImages（不传就是它自己的默认值）。
 *
 * @param {{documentFor?: Function, renderPageImages?: Function, cacheDir?: string, command?: string}} [deps]
 * @returns {{'analysis-asset': (request: Request, url?: URL|string) => Promise<Response>,
 *            'page-image': (request: Request, url?: URL|string) => Promise<Response>}}
 */
export function createAssetRoutes(deps = {}) {
  const documentFor = typeof deps.documentFor === 'function' ? deps.documentFor : null
  const renderPageImages = typeof deps.renderPageImages === 'function' ? deps.renderPageImages : null
  const cacheDir = typeof deps.cacheDir === 'string' ? deps.cacheDir.trim() : ''
  const command = typeof deps.command === 'string' && deps.command.trim() !== '' ? deps.command : undefined
  const fontDir = typeof deps.fontDir === 'string' ? deps.fontDir.trim() : ''

  /** `GET /analysis-asset?documentId=&path=`：结果目录内的图片。 */
  async function analysisAsset(request, url) {
    const params = searchParamsOf(request, url)
    const documentId = (params.get('documentId') ?? '').trim()
    const rawPath = (params.get('path') ?? '').trim()
    if (documentId === '' || rawPath === '') return textResponse('缺少 documentId 或 path', 400)
    if (documentFor === null) return textResponse('论文查表未接线，无法定位结果目录', 503)
    const markdownPath = pathOf(await documentFor(documentId), 'markdownPath')
    if (markdownPath === '') return textResponse('论文不存在或尚未就绪', 404)
    let path
    try {
      path = resolvedAssetPath(markdownPath, rawPath)
    } catch (error) {
      return textResponse(reasonOf(error), 400)
    }
    let data
    try {
      data = await readFile(path)
    } catch (error) {
      // 不存在、不是文件、读不动都收成同一个 404：客户端只有"画得出来/画不出来"两种结果，
      // 区别只在原因串里（带上 errno，便于在开发面板里分辨到底是缺文件还是权限）。
      return textResponse(`图片不存在或读不到(${error?.code ?? reasonOf(error)})`, 404)
    }
    return byteResponse(data, IMAGE_TYPES.get(extname(path).toLowerCase()) ?? OCTET_STREAM)
  }

  /** `GET /page-image?documentId=&page=&width=&paper=`：PDF 某一页的位图（缺省 1200 宽的 UI 变体）。 */
  async function pageImage(request, url) {
    const params = searchParamsOf(request, url)
    const documentId = (params.get('documentId') ?? '').trim()
    if (documentId === '' || !DOCUMENT_ID_PATTERN.test(documentId)) {
      return textResponse('documentId 缺失或格式非法（只允许 [A-Za-z0-9._-]）', 400)
    }
    const page = positiveInteger(params.get('page'))
    if (page === null) return textResponse('page 必须是正整数', 400)
    const widthParam = params.get('width')
    const width = widthParam === null || widthParam.trim() === '' ? DEFAULT_PAGE_WIDTH : positiveInteger(widthParam)
    if (width === null || width > MAX_PAGE_WIDTH) {
      return textResponse(`width 必须是 1–${MAX_PAGE_WIDTH} 的整数`, 400)
    }
    // 纸色随查询串下来（?paper=<纸样>-<light|dark>）；缺省不合成，与接入前逐字节一致。
    const paper = resolvePaper(params.get('paper'))
    if (paper.error !== null) return textResponse(paper.error, 400)
    if (documentFor === null || renderPageImages === null || cacheDir === '') {
      return textResponse('页面图渲染未接线：缺少论文查表 / 渲染器 / 缓存目录', 503)
    }
    const pdfPath = pathOf(await documentFor(documentId), 'pdfPath')
    if (pdfPath === '') return textResponse('论文不存在或尚未就绪', 404)
    // 裁边开关随查询串下来（?crop=1）；缺省不裁，与接入前逐字节一致。
    const crop = params.get('crop') === '1'
    const renderInput = { pdfPath, pages: [page], width, documentId, crop }
    if (paper.paper !== null) renderInput.paper = paper.paper
    let result
    try {
      result = await renderPageImages(renderInput, { cacheDir, command })
    } catch (error) {
      // 🔴 渲染不可用（uvx 缺失 / 超时 / helper 报错）在这里收成 503 + 一句可读原因：
      // 既不能裸崩成 500，也不能拿一张空白图冒充。其它错误属于接线缺陷，原样抛给调用方，
      // 由它的 catch 记栈 —— 那才是能定位的形状。
      if (!isPageImageUnavailable(error)) throw error
      return textResponse(`页面图暂不可用：${reasonOf(error)}`, 503)
    }
    const images = Array.isArray(result?.images) ? result.images : []
    const image = images.find(entry => entry?.page === page)
    // 页码越界或渲染被跳过：page-image.js 把它记进 skipped，images 里就没有这一页。
    if (!image || !(image.data instanceof Uint8Array) || image.data.byteLength === 0) {
      return textResponse(`第 ${page} 页没有页面图`, 404)
    }
    return byteResponse(image.data, PAGE_IMAGE_CONTENT_TYPE)
  }

  /**
   * `GET /font-file?name=`：随包自带的中文分片字体（D207）。
   *
   * 🔴 文件名走**白名单正则**而不是路径拼接：`..`、分隔符、绝对路径一个都进不来，
   * 也不需要 relative() 那种越界判定 —— 正则本身就把范围钉死在"编号或语种 + 数字"的形状上。
   *
   * 🔴 缓存一年：文件名里带着分片编号，字体内容变了编号就变了，所以长缓存安全。
   * 这一点与图片那两条不同 —— 图片是私有一小时（按 documentId 变），字体是包内静态资产。
   *
   * 缺文件回 404 而不是 500：客户端据此判断"这个分片没有"，静默跳过即可 ——
   * 分片缺一片只会让那几个字落到下一档字体，不该在控制台留 500 的红字。
   */
  async function fontFile(request, url) {
    if (fontDir === '') return textResponse('字体目录未接线', 503)
    const params = searchParamsOf(request, url)
    const name = (params.get('name') ?? '').trim()
    if (!FONT_FILE_PATTERN.test(name)) return textResponse('字体文件名非法', 400)
    let data
    try {
      data = await readFile(join(fontDir, name))
    } catch {
      return textResponse('字体分片不存在', 404)
    }
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': 'font/woff2',
        'Content-Length': String(data.byteLength),
        'Cache-Control': FONT_CACHE_CONTROL,
      },
    })
  }

  return { 'analysis-asset': analysisAsset, 'page-image': pageImage, 'font-file': fontFile }
}

/** 扩展名 → Content-Type。**不猜**：表里没有的一律 application/octet-stream。 */
const IMAGE_TYPES = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
])
const OCTET_STREAM = 'application/octet-stream'
const PAGE_IMAGE_CONTENT_TYPE = 'image/webp'
/** 结果目录内的图片与内容寻址的页图都属于「私有一小时的静态资源」。 */
const CACHE_CONTROL = 'private, max-age=3600'
/** 字体是包内静态资产：文件名即内容标识，缓存一年。 */
const FONT_CACHE_CONTROL = 'public, max-age=31536000, immutable'
/**
 * 字体文件名白名单。只认随包自带的这两款 Noto 的命名形状：
 * `NotoSerifSC-common.woff2` / `NotoSansSC-common.woff2`（当前实际发布的子集），
 * 以及 @fontsource 那套 `noto-<serif|sans>-sc-<编号>-400-normal.woff2` 切片 ——
 * 后者留作将来换回切片方案的余地，两种形态都钉在这条正则里。
 *
 * 🔴 用**闭集正则**而不是"不含 `..`"这类黑名单：黑名单永远漏一种写法，
 * 正则可以反过来把整个命名空间钉死。哪天要加第三款，是改这一行加一条分支，
 * 而不是放宽成通配。
 */
const FONT_FILE_PATTERN = /^(?:Noto(?:Serif|Sans)SC-common|noto-(?:serif|sans)-sc-(?:\d{1,3}|latin|cyrillic|vietnamese)(?:-ext)?-400-normal)\.woff2$/
/** UI 高清变体；翻译侧走 896，两档在缓存键里分开（D49），互不干扰。 */
const DEFAULT_PAGE_WIDTH = 1200
/** width 直接决定 uvx 渲染出的位图大小，不设上限就是一个内存放大器。 */
const MAX_PAGE_WIDTH = 4096
/**
 * documentId 会被 page-image.js 拼进缓存路径，必须与它同一口径地挡掉分隔符；
 * 比它多挡一条：纯 `.` / `..` 虽然过了它的字符类，却会让缓存落到 `pages/` 的上一级。
 */
const DOCUMENT_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/
/** 503 的原因串来自 uvx 的 stderr，不能整段塞进响应体。 */
const MAX_REASON_CHARS = 400
const LOCAL_ORIGIN = 'http://127.0.0.1'

function reasonOf(error) {
  const text = String(error?.message ?? error ?? '').trim() || '未知原因'
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS)}…` : text
}

/**
 * 取查询串。宿主把 url 直接交给 handler，但单测与将来的调用点未必；三种形态都认：
 * URL 对象、字符串、以及只有 request.url 的情况。
 */
export function searchParamsOf(request, url) {
  if (url && typeof url === 'object' && typeof url.searchParams?.get === 'function') return url.searchParams
  const raw = typeof url === 'string' && url !== '' ? url : request?.url
  try {
    return new URL(String(raw ?? ''), LOCAL_ORIGIN).searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** 查表结果里的路径字段；不是非空字符串就当"这篇还没就绪"。 */
function pathOf(document, key) {
  const value = document?.[key]
  return typeof value === 'string' ? value.trim() : ''
}

function positiveInteger(value) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!/^\d+$/.test(text)) return null
  const number = Number(text)
  return Number.isSafeInteger(number) && number > 0 ? number : null
}

/**
 * 把查询串里的 paper=<纸样>-<light|dark> 折成渲染器要的纸色对象。
 *
 * 缺省或空 → { error: null, paper: null }（不合成，与接入前逐字节一致）；
 * 形状不对、纸样未知、外观不是 light/dark → { error: 一句话, paper: null }；
 * 合法 → { error: null, paper: { sheet, appearance, color } }，color 取自 paper-sheets 的
 * paperVariant(sheet, appearance).paper（#rrggbb）。
 */
function resolvePaper(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { error: null, paper: null }
  const parts = text.split('-')
  if (parts.length !== 2) return { error: 'paper 必须是 <纸样>-<light|dark>，如 cotton-light', paper: null }
  const [sheet, appearance] = parts
  if (!PAPER_IDS.includes(sheet)) return { error: 'paper 纸样未知（只认 ' + PAPER_IDS.join('/') + '）', paper: null }
  if (appearance !== 'light' && appearance !== 'dark') return { error: 'paper 外观只认 light 或 dark', paper: null }
  return { error: null, paper: { sheet, appearance, color: paperVariant(sheet, appearance).paper } }
}

/**
 * 把查询串里的 `path` 收成一个结果目录内的绝对路径，越界抛错。
 *
 * 🔴 口径与 markdown-assets.js#resolvedImagePath **完全一致** —— 同一类问题在仓库里已经解过一次，
 * 不发明第二套：先按 `?`/`#` 截断、再 `decodeURIComponent`（它遇到孤立的 `%` 会抛错，那时
 * 按原值处理）、然后 `resolve`，最后用 `relative` 判是不是还在根里（`''` 放行，`..` 开头或
 * 绝对路径拒绝）。`path` 来自可被改写的 MinerU 产物，这是一条**安全边界**而不是防御性编程：
 * 放行绝对路径就等于把整个磁盘读给浏览器。
 */
function resolvedAssetPath(markdownPath, rawPath) {
  const withoutSuffix = rawPath.split(/[?#]/, 1)[0]
  let decoded
  try {
    decoded = decodeURIComponent(withoutSuffix)
  } catch {
    decoded = withoutSuffix
  }
  if (decoded.trim() === '') throw new Error('图片路径为空')
  // 显式先挡绝对路径：不依赖各平台 relative() 的返回值形状给出同一个状态码。
  if (isAbsolute(decoded)) throw new Error(`不接受绝对路径：${decoded}`)
  const root = dirname(resolve(markdownPath))
  const path = resolve(root, decoded)
  const child = relative(root, path)
  if (child !== '' && (isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`))) {
    throw new Error(`图片路径越出结果目录：${decoded}`)
  }
  return path
}

function byteResponse(data, contentType) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  return new Response(bytes, {
    status: 200,
    // Content-Length 显式给出：客户端按它拿进度，测试也按它断言"回的是字节"。
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': CACHE_CONTROL,
    },
  })
}

export function textResponse(message, status) {
  return new Response(`${message}\n`, {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}
