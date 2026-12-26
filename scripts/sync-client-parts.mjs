import { readFile, writeFile } from 'node:fs/promises'

/**
 * 把 lib/client-parts/*.js 拼接回 lib/client.js 的 factory 作用域内。
 *
 * 🔴 **为什么要拼回单文件**：宿主给客户端 factory 的 `require` 只走三条分支
 * （平台 seed → 已 materialize → 已注册包工厂），**相对路径的同步 require 直接抛错**
 * （packages/client/modules/src/client/system.ts）。唯一的分包入口 `require.async`
 * 是异步的，面板改异步就要加挂起态 —— 那会改变运行形态。所以拆分只发生在**源码层**：
 * 产物永远是同一个 `client.js`，同步 materialize，宿主与运行时看不见任何变化。
 *
 * 拼接点在 factory 内、`libraryModel` 与 `MarkdownText` 之后，所以被搬走的代码
 * **照旧能看见所有闭包变量** —— 一个字符都不用改。
 *
 * 行尾：写回时保持文件原有风格（仓库 `core.autocrlf=true`，磁盘上是 CRLF）。
 * 归一成 LF 写回会让 git 把整个文件当成重写。
 */
const PARTS = [
  '01-pure-helpers.js',
  '02-author-year.js',
  '03-pdf-stack.js',
  // 会话状态轮询：侧栏与文献库共用一条定时器（`createStateChannel`）。
  '04-state-channel.js',
  // 阅读器明暗与纸色：resolveReaderTheme / createPaperSurface 与阅读器同一个闭包。
  '05-paper-surface.js',
  // 文库分页：`libraryPageUrl` / `createLibraryPageLoader` 与 `LibraryView` 同一个闭包。
  '06-library.js',
  '07-next-view.js',
]

const BEGIN = '    // BEGIN CLIENT PARTS'
const END = '    // END CLIENT PARTS'
const BLOCK = /^ {4}\/\/ BEGIN CLIENT PARTS\r?\n[\s\S]*?^ {4}\/\/ END CLIENT PARTS\r?\n/m

const partsDir = new URL('../lib/client-parts/', import.meta.url)
const target = new URL('../lib/client.js', import.meta.url)
const client = await readFile(target, 'utf8')
// 🔴 行尾以**多数**为准，并把整份文件一起归一 —— 不只是拼接块。
// 踩过的坑：Git Bash 的 sed 在 Windows 上按文本模式处理，抽行时不保留 CR；用 sed 拼出来的
// 文件于是变成 CRLF/LF 混合，git 会把 7900 行全当重写。一次运行自愈，就不必记住这件事。
const crlfCount = (client.match(/\r\n/g) ?? []).length
const newlineCount = (client.match(/\n/g) ?? []).length
const eol = crlfCount * 2 > newlineCount ? '\r\n' : '\n'

if (!BLOCK.test(client)) throw new Error('lib/client.js 缺少 BEGIN/END CLIENT PARTS 标记块')

// 分片自己的行尾可能与目标文件不同（`core.autocrlf` 让检出与编辑器各写各的），
// 一律归一成目标文件的风格再拼 —— 否则产物会变成 CRLF/LF 混合，git 会把整份文件当重写。
const sameEol = text => text.replace(/\r?\n/g, eol)

// 🔴 分片可能同时被两处消费：`test/*.test.js` 直接 `import` 它（所以要有 `export`），
// 拼接产物却活在 client factory 的函数体里（那里写 `export` 是语法错，整个客户端不会加载）。
// 一份源码满足两边只有一个办法：拼接时剥掉**行首**的 `export `。缩进过的 export 不存在，
// 正则因此只锚行首，不去碰字符串里的同形内容。
const stripExport = text => text.replace(/^export\s+/gm, '')

let body = ''
for (const name of PARTS) {
  const text = await readFile(new URL(name, partsDir), 'utf8')
  if (text.trim() === '') throw new Error('lib/client-parts/' + name + ' 是空的')
  body += sameEol(stripExport(text.endsWith('\n') ? text : text + '\n'))
}

const base = client.replace(/\r?\n/g, eol)
const next = base.replace(BLOCK, () => BEGIN + eol + body + END + eol)
const lf = text => text.replace(/\r\n/g, '\n')

if (process.argv.includes('--check')) {
  if (lf(client) !== lf(next)) throw new Error('Run node scripts/sync-client-parts.mjs to synchronize lib/client-parts/* into lib/client.js')
} else if (client !== next) await writeFile(target, next)
