import { readFile, writeFile } from 'node:fs/promises'

/**
 * 把 `lib/paper-sheets.js` 的正文嵌进 `lib/client.js` 的 PAPER SHEETS 标记块。
 *
 * 写法定型照 `sync-library-model.mjs`：模块是纯表 + 纯函数，宿主半边与浏览器半边共用同一份源码；
 * 浏览器 factory 里写 `export` 是语法错（整个客户端都不会加载），所以拼接时剥掉**行首**的 `export `
 * （与 `sync-client-parts.mjs` 同一口径：只锚行首，不碰字符串里的同形内容）。
 *
 * 三点与 library-model 的不同：
 * 1. 标记块首次插入点也是 `const h = React.createElement` 之后，但位置让给已在的 LIBRARY MODEL 块 ——
 *    两个块都插同一行之后的话，谁后跑谁压在上面，`--check` 就会互相判「没同步」。
 * 2. 比较与写回都按文件自己的行尾风格（仓库 `core.autocrlf=true`，磁盘上是 CRLF），
 *    否则每次重新检出都被判成「没同步」。
 * 3. 标记块匹配不依赖缩进，且只认「BEGIN 在前、END 在后」的第一对。
 */
const BEGIN = '// BEGIN PAPER SHEETS'
const END = '// END PAPER SHEETS'
const BLOCK = /^[ \t]*\/\/ BEGIN PAPER SHEETS[^\n]*\n[\s\S]*?^[ \t]*\/\/ END PAPER SHEETS[^\n]*$/m
const LIBRARY_BLOCK_END = /^[ \t]*\/\/ END LIBRARY MODEL[^\n]*$/m
const ANCHOR = 'const h = React.createElement'

const source = await readFile(new URL('../lib/paper-sheets.js', import.meta.url), 'utf8')
const target = new URL('../lib/client.js', import.meta.url)
const client = await readFile(target, 'utf8')

// 行尾以多数为准，并把整份文件一起归一（同 sync-client-parts.mjs）。
const crlfCount = (client.match(/\r\n/g) ?? []).length
const newlineCount = (client.match(/\n/g) ?? []).length
const eol = crlfCount * 2 > newlineCount ? '\r\n' : '\n'
const sameEol = text => text.replace(/\r?\n/g, eol)
const lf = text => text.replace(/\r\n/g, '\n')

const body = source
  .replace(/^export\s+/gm, '')
  .replace(/\r?\n/g, eol)
  .replace(/(\r?\n)*$/, '')
const block = sameEol('    ' + BEGIN) + eol + body + eol + sameEol('    ' + END)

const insert = base => {
  const libraryEnd = LIBRARY_BLOCK_END.exec(base)
  if (libraryEnd) {
    const at = libraryEnd.index + libraryEnd[0].length
    return base.slice(0, at) + eol + block + base.slice(at)
  }
  const anchor = /^[ \t]*const h = React\.createElement[^\n]*$/m.exec(base)
  if (!anchor) throw new Error('lib/client.js 里既没有 ' + ANCHOR + ' 也没有 LIBRARY MODEL 标记块，无法确定 PAPER SHEETS 的插入点')
  const at = anchor.index + anchor[0].length
  return base.slice(0, at) + eol + block + base.slice(at)
}

const base = sameEol(client)
const next = BLOCK.test(base) ? base.replace(BLOCK, () => block) : insert(base)

if (process.argv.includes('--check')) {
  if (lf(client) !== lf(next)) throw new Error('Run node scripts/sync-paper-sheets.mjs to synchronize lib/paper-sheets.js into lib/client.js')
} else if (client !== next) await writeFile(target, next)

