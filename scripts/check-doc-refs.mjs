import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * 代码注释里的 `D<n>` 必须指向 `docs/DECISIONS.md` 里现存的条目。
 *
 * 🔴 为什么要这道闸门：2026-11-08「四件套重建」把决策编号从 D1 重新起算，重建之前那代
 * （D48–D182）的正文没有随迁移保留。代码注释却一直引用着那些编号 —— 读者顺着注释查过去，
 * 得到的是一片空白。这类腐烂不会让任何测试变红，只能机械拦。
 *
 * 判据是**收缩式**的：`BASELINE` 里登记的是本文档写就时就已经悬空的编号（只许减不许增）。
 *  - 出现新的悬空编号 → 失败，要求补条目或改注释；
 *  - 基线里的编号补上了正文 → 也失败，要求把它从基线里删掉（让清单只能缩小）。
 *
 * 读法：`node scripts/check-doc-refs.mjs`；加 `--check` 只是显式表达"只检查"。
 */
const BASELINE = new Set([
  47, 48, 49, 66, 67, 68, 70, 72, 73, 75, 76, 77, 78, 80, 84, 85, 93, 95, 96, 97, 98,
  100, 101, 111, 112, 113, 114, 117, 118, 119, 121, 127, 128, 133, 134, 135, 136, 138, 139, 140,
  146, 148, 149, 150, 152, 153, 156, 157, 158, 160, 163, 164, 165, 166, 167, 168, 171,
  176, 177, 178, 179, 180, 181, 182, 187, 188, 191, 195, 198,
])

const root = fileURLToPath(new URL('..', import.meta.url))

/** `## D12.` / `### D12 ` 都算条目；编号后的分隔符不做要求。 */
function headingsIn(text) {
  const ids = new Set()
  for (const match of text.matchAll(/^#{2,4}\s+D(\d{1,3})(?=[.、\s]|$)/gm)) ids.add(Number(match[1]))
  return ids
}

/** 只看代码里的引用：注释与字符串都在内 —— 这里要的是"文档里出现过的编号"，不做语法分析。 */
function referencesIn(files) {
  const refs = new Map()
  for (const [name, text] of files) {
    for (const match of text.matchAll(/(?:^|[^A-Za-z0-9_$])D(\d{1,3})(?![0-9])/g)) {
      const id = Number(match[1])
      if (!refs.has(id)) refs.set(id, new Set())
      refs.get(id).add(name)
    }
  }
  return refs
}

function sources() {
  const files = []
  for (const name of readdirSync(new URL('../lib/', import.meta.url)).filter(entry => entry.endsWith('.js'))) {
    files.push(['lib/' + name, readFileSync(new URL('../lib/' + name, import.meta.url), 'utf8')])
  }
  for (const name of readdirSync(new URL('../lib/client-parts/', import.meta.url)).filter(entry => entry.endsWith('.js'))) {
    files.push(['lib/client-parts/' + name, readFileSync(new URL('../lib/client-parts/' + name, import.meta.url), 'utf8')])
  }
  return files
}

const documented = headingsIn(readFileSync(new URL('../docs/DECISIONS.md', import.meta.url), 'utf8'))
const refs = referencesIn(sources())
const missing = [...refs.keys()].filter(id => !documented.has(id)).sort((left, right) => left - right)
const added = missing.filter(id => !BASELINE.has(id))
const healed = [...BASELINE].filter(id => documented.has(id)).sort((left, right) => left - right)

if (added.length === 0 && healed.length === 0) {
  console.log('代码引用的 ' + refs.size + ' 个决策编号都有交代（现存条目 ' + documented.size + ' 条，登记的历史编号 ' + BASELINE.size + ' 个）。')
  process.exit(0)
}

if (added.length > 0) {
  console.error('新增了悬空决策引用（DECISIONS.md 里没有对应条目）：')
  for (const id of added) console.error('  · D' + id + ' ← ' + [...refs.get(id)].slice(0, 4).join(', '))
  console.error('\n要么把这条决策写进 docs/DECISIONS.md，要么改掉注释里的编号。')
}
if (healed.length > 0) {
  console.error('基线里的编号已经有正文了，请从 scripts/check-doc-refs.mjs 的 BASELINE 里删掉：')
  console.error('  · ' + healed.map(id => 'D' + id).join(', '))
}
process.exit(1)
