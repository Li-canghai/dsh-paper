import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * 浏览器分片与宿主模块的**同名实现**必须逐字一致。
 *
 * 🔴 为什么需要这道闸门：宿主 client factory 的同步 `require` 只走三条分支
 * （平台 seed → 已 materialize → 已注册包工厂），**相对路径的同步 require 直接抛错**
 * （packages/client/modules/src/client/system.ts 的 makeRequire）。所以客户端不能
 * import 宿主模块，同一份逻辑必须存在两处。两处之间此前**没有任何机制**保证一致 ——
 * `lib/code-source.js` 的注释甚至写着「两边必须一起改」，而那只能靠人记得。
 *
 * 实测过的后果：`CODE_FENCE_LINE` 认 `~~~` 围栏而宿主的 `FENCE_LINE` 不认，
 * 同一段 Markdown 在导出（宿主）与阅读器（浏览器）里渲染成不同结果。
 *
 * 判据是**剥掉注释、剥掉 export 前缀、去缩进后逐字相同**。注释可以各自写
 * （两侧解释受众不同），措辞差异不该被这里拦住；代码差异一律转红。
 */

/** 去掉行注释与块注释，但保留字符串内容里的斜杠。 */
function stripComments(source) {
  let out = ''
  let index = 0
  while (index < source.length) {
    const current = source[index]
    const next = source[index + 1]
    if (current === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end < 0 ? source.length : end + 2
      continue
    }
    if (current === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      index = end < 0 ? source.length : end
      continue
    }
    if (current === '"' || current === "'" || current === '`') {
      const quote = current
      out += current
      index += 1
      while (index < source.length) {
        if (source[index] === '\\') {
          out += source[index] + (source[index + 1] ?? '')
          index += 2
          continue
        }
        out += source[index]
        if (source[index] === quote) { index += 1; break }
        index += 1
      }
      continue
    }
    out += current
    index += 1
  }
  return out
}

/** 归一成可比较的形态：剥注释、剥 export、去缩进、丢空行。 */
function normalize(source) {
  return stripComments(source)
    .replace(/^\s*export\s+/gm, '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
    .join('\n')
}

/** 按名字抓一个完整函数（花括号配平），找不到返回 null。 */
function functionOf(source, name) {
  const lines = source.split(/\r?\n/)
  const head = new RegExp('(?:export\\s+)?function\\s+' + name + '\\s*\\(')
  const start = lines.findIndex(line => head.test(line))
  if (start < 0) return null
  let depth = 0
  let opened = false
  const body = []
  for (let index = start; index < lines.length; index += 1) {
    body.push(lines[index])
    for (const character of lines[index]) {
      if (character === '{') { depth += 1; opened = true }
      else if (character === '}') depth -= 1
    }
    if (opened && depth === 0) break
  }
  return body.join('\n')
}

/** 两侧共享的函数：名字 → 宿主模块。 */
const SHARED = [
  ['tableCellText', 'table-gfm.js'],
  ['tableSpans', 'table-gfm.js'],
  ['tableRowCells', 'table-gfm.js'],
  ['tableGrid', 'table-gfm.js'],
  ['tableToGfm', 'table-gfm.js'],
  ['codeSource', 'code-source.js'],
  ['hasTranslatableText', 'gloss.js'],
  ['locateQuoteInText', 'reader-store.js'],
  ['bracketSpan', 'reader-store.js'],
  ['quoteTailInText', 'reader-store.js'],
  ['quoteHeadInText', 'reader-store.js'],
]

const root = fileURLToPath(new URL('..', import.meta.url))
const fragment = readFileSync(root + 'lib/client-parts/01-pure-helpers.js', 'utf8')
const failures = []

for (const [name, module] of SHARED) {
  const host = readFileSync(root + 'lib/' + module, 'utf8')
  const inFragment = functionOf(fragment, name)
  const inHost = functionOf(host, name)
  if (inFragment === null) { failures.push(name + '：lib/client-parts/01-pure-helpers.js 里没有这个函数'); continue }
  if (inHost === null) { failures.push(name + '：lib/' + module + ' 里没有这个函数'); continue }
  if (normalize(inFragment) !== normalize(inHost)) {
    failures.push(name + '：两侧实现已分叉（lib/' + module + ' vs lib/client-parts/01-pure-helpers.js）')
  }
}

if (process.argv.includes('--check')) {
  if (failures.length > 0) {
    console.error('宿主模块与浏览器分片的同名实现不一致：')
    for (const failure of failures) console.error('  · ' + failure)
    console.error('\n两处必须一起改（浏览器 factory 里 import 不进宿主模块，只能各自实现一份）。')
    process.exit(1)
  }
  console.log('浏览器分片与宿主模块的 ' + SHARED.length + ' 个同名实现逐字一致。')
}
