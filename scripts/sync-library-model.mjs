import { readFile, writeFile } from 'node:fs/promises'

// 两侧都按 LF 读取再比较/写回。
// 🔴 仓库 core.autocrlf=true，检出时会把文件转成 CRLF；而生成块来自 library-model.js。
// 只要两个文件的行尾风格不同，「内容一致」就会被判成「没同步」——纯误报，且每次重新检出
// 都会复现。行尾对 JS 没有语义，归一到 LF 之后比较才是内容比较，写回也只剩唯一一种形态。
const lf = text => text.replace(/\r\n/g, '\n')
const source = lf(await readFile(new URL('../lib/library-model.js', import.meta.url), 'utf8'))
const path = new URL('../lib/client.js', import.meta.url)
const client = lf(await readFile(path, 'utf8'))
const embedded = source.replace('export function', 'function') + '\n    const libraryModel = createLibraryModel()\n'
const block = '    // BEGIN LIBRARY MODEL\n' + embedded + '    // END LIBRARY MODEL'
const next = client.includes('// BEGIN LIBRARY MODEL')
  ? client.replace(/    \/\/ BEGIN LIBRARY MODEL[\s\S]*?    \/\/ END LIBRARY MODEL/, () => block)
  : client.replace("    const h = React.createElement", () => "    const h = React.createElement\n" + block)
if (process.argv.includes('--check')) {
  if (client !== next) throw new Error('Run node scripts/sync-library-model.mjs to synchronize browser library model')
} else await writeFile(path, next)
