// Names are catalog facts, never paths. Resolve conflicts under the journal writer lock;
// only the chosen name and metadata patch are replayed, never the PDF lookup or naming rules.
import { composeRenameMetadata } from './rename-document.js'
import { buildStem, cleanRenameMetadata, disambiguateStem, MAX_STEM_CHARS, sanitizeStemInput } from './rename.js'
import { isSafeSegment, stemOf } from './store-paths.js'

function reject(status, message) { throw Object.assign(new Error(message), { status }) }

export function typedName(name) {
  if (typeof name !== 'string') reject(400, '名字必须是文本。')
  const result = sanitizeStemInput(name)
  if (!result.ok) reject(400, result.reason === 'too-long'
    ? '名字太长了（上限 ' + MAX_STEM_CHARS + ' 个字符）。' : '名字不能为空或无效。')
  return { stem: result.stem, source: 'typed', manual: true }
}

export async function articleName(row, { readInfo, heading, manual = false }) {
  if (!manual && row.renamedBy === 'manual') return
  const catalog = cleanRenameMetadata(row)
  const cleared = new Set(Array.isArray(row.clearedMetadata) ? row.clearedMetadata : [])
  const wantTitle = !catalog.title && !cleared.has('title')
  const wantAuthors = !catalog.authors && !cleared.has('authors')
  let pdf
  if (readInfo && (wantTitle || wantAuthors)) pdf = await readInfo()
  const metadata = composeRenameMetadata({ catalog, pdf: { title: wantTitle && pdf?.title, author: wantAuthors && pdf?.author },
    heading: wantTitle && !(typeof pdf?.title === 'string' && pdf.title.trim()) ? heading() : '' })
  const stem = buildStem(metadata)
  if (!stem) {
    if (manual) reject(409, '这篇论文没有可用的标题，无法按文章名重命名。')
    return
  }
  const facts = {}
  if (wantTitle) facts.title = metadata.title
  if (wantAuthors && metadata.authors.length) facts.authors = metadata.authors
  return { stem, facts, source: metadata.source, manual }
}

// search_text starts with the catalog's trimmed, lower-case NFC filename. An expression
// index lets old snapshots opt in without rewriting their rows or registering a SQL function.
const nameKey = 'substr(search_text,1,instr(search_text,char(10))-1)'
export function chooseName(db, row, plan) {
  const typed = plan.source === 'typed'
  const extension = row.kind === 'bibliography' ? '' : '.pdf'
  let stem = plan.stem
  if (!isSafeSegment(stem) || stem.length > MAX_STEM_CHARS) reject(400, '无效的论文名。')
  let pdfName = stemOf(row.pdfName) === stem ? row.pdfName : stem + extension
  if (pdfName !== row.pdfName) {
    db.exec(`CREATE INDEX IF NOT EXISTS next_name ON papers(${nameKey})`)
    const match = db.prepare(`SELECT 1 FROM papers WHERE ${nameKey} IN (?,?) AND document_id<>? LIMIT 1`)
    const occupied = value => {
      const key = value.trim().toLowerCase().normalize('NFC')
      return match.get(key, key + '.pdf', row.id)
    }
    if (occupied(stem)) {
      if (typed) reject(409, '这个名字已经被库内另一篇论文占用，请换一个。')
      const base = disambiguateStem(stem, row.id)
      stem = base
      for (let i = 2; occupied(stem); i++) {
        if (i > 1000) {
          if (!plan.manual) return
          reject(409, '同名论文过多，请直接键入名字。')
        }
        const suffix = '-' + i
        stem = base.slice(0, MAX_STEM_CHARS - suffix.length) + suffix
      }
      pdfName = stem + extension
    }
  }
  // A typed label must be visible even when the file stem was already correct. Do not
  // replace the publication title used by citations, enrichment and bibliographic export.
  const displayTitle = typed ? stem : undefined
  const title = plan.facts?.title || row.title
  if (pdfName === row.pdfName && (displayTitle || title || pdfName) === (row.displayTitle || row.title || row.pdfName)
      && !Object.keys(plan.facts ?? {}).length) return
  const naming = { pdfName, displayTitle, renamedBy: plan.manual ? 'manual' : 'auto', renamedAt: new Date().toISOString() }
  if (!typed && plan.facts?.title) naming.title = plan.facts.title
  if (!typed && plan.facts?.authors) naming.authors = plan.facts.authors
  return naming
}
