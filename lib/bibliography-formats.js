import { effectiveBibliography } from './bibliography.js'
import { effectiveMetadata } from './paper-metadata.js'
import { citationMetadataOfRecord } from './citation-metadata.js'
import { documentPaths, hydrateDocument } from './portable.js'

export const BIBLIOGRAPHY_FORMATS = Object.freeze(['bibtex', 'ris', 'csl-json'])
export const MAX_BIBLIOGRAPHY_BYTES = 8 * 1024 * 1024
export const MAX_BIBLIOGRAPHY_ITEMS = 5000
let engine

/** Load local parsers only. Imported DOI, URL and attachment fields never trigger requests. */
export async function citationLibrary() {
  engine ??= Promise.all([
    import('@citation-js/core'), import('@citation-js/plugin-bibtex'),
    import('@citation-js/plugin-ris'), import('@citation-js/plugin-csl'),
  ]).then(([core]) => core).catch(error => { engine = undefined; throw new Error('书目引擎加载失败，请安装插件依赖：' + error.message) })
  return engine
}

const string = value => typeof value === 'string' ? value.trim() : ''
const clone = value => JSON.parse(JSON.stringify(value))
export const creatorName = name => string(name?.literal) || [name?.given, name?.['dropping-particle'], name?.['non-dropping-particle'], name?.family, name?.suffix].map(string).filter(Boolean).join(' ')
const TYPE_TO_CSL = { article: 'article-journal', journalArticle: 'article-journal', journal: 'article-journal',
  conference: 'paper-conference', conferencePaper: 'paper-conference', inproceedings: 'paper-conference',
  bookSection: 'chapter', incollection: 'chapter', part: 'chapter', preprint: 'article', thesis: 'thesis', dissertation: 'thesis', webpage: 'webpage' }
const TYPE_FROM_CSL = { 'article-journal': 'article', 'paper-conference': 'conference', chapter: 'chapter' }
const CSL_FIELDS = { publicationTitle: 'container-title', publisher: 'publisher', volume: 'volume', issue: 'issue', pages: 'page',
  place: 'publisher-place', doi: 'DOI', url: 'URL', abstract: 'abstract', language: 'language', shortTitle: 'title-short',
  series: 'collection-title', seriesNumber: 'collection-number', rights: 'license', extra: 'note', citationKey: 'citation-key' }

export function fieldsFromCsl(item) {
  const issued = item.issued?.['date-parts']?.[0]
  const year = Array.isArray(issued) && Number.isInteger(issued[0]) ? String(issued[0]) : ''
  const result = { title: string(item.title), authors: (item.author ?? []).map(creatorName).filter(Boolean), year,
    itemType: TYPE_FROM_CSL[item.type] ?? string(item.type) }
  for (const [field, csl] of Object.entries(CSL_FIELDS)) {
    const value = Array.isArray(item[csl]) ? item[csl].join('; ') : item[csl]
    if (string(value)) result[field] = string(value)
  }
  if (year) result.date = issued.slice(0, 3).map((part, index) => index ? String(part).padStart(2, '0') : String(part)).join('-')
  return result
}

/** Parse the complete input before any write; reject empty, malformed or oversized databases. */
export async function parseBibliography(data, format) {
  if (!BIBLIOGRAPHY_FORMATS.includes(format)) throw new Error('书目格式必须是 bibtex / ris / csl-json')
  if (typeof data !== 'string' || !data.trim()) throw new Error('书目内容不能为空')
  if (Buffer.byteLength(data, 'utf8') > MAX_BIBLIOGRAPHY_BYTES) throw new Error('书目文件超过 8 MiB，请分批导入')
  let input = data.replace(/^\uFEFF/, '')
  if (format === 'csl-json') {
    try { input = JSON.parse(input) } catch { throw new Error('CSL-JSON 不是合法 JSON') }
    if (!Array.isArray(input)) throw new Error('CSL-JSON 须为条目数组')
    if (input.some(item => !item || typeof item !== 'object' || Array.isArray(item))) throw new Error('CSL-JSON 条目须为对象')
  } else if (format === 'bibtex' && !/@\w+\s*[{(]/.test(input)) throw new Error('没有找到 BibTeX 条目')
  else if (format === 'ris' && (!/^TY\s{2}- /m.test(input) || !/^ER\s{2}-/m.test(input))) throw new Error('RIS 须包含 TY 和 ER 条目标记')
  const { Cite } = await citationLibrary()
  let parsed
  try { parsed = new Cite(input, { forceType: { bibtex: '@biblatex/text', ris: '@ris/file', 'csl-json': '@csl/list+object' }[format] }).data }
  catch (error) { throw new Error('无法解析书目：' + error.message) }
  if (!parsed.length || parsed.length > MAX_BIBLIOGRAPHY_ITEMS) throw new Error('每批须包含 1–5000 条书目')
  return parsed.map((item, index) => {
    const clean = clone(item)
    delete clean._graph
    delete clean._wiki
    if (!string(clean.title) && !string(clean.DOI) && !string(clean.ISBN)) throw new Error('第 ' + (index + 1) + ' 条缺少题名、DOI 或 ISBN')
    if (clean.author !== undefined && (!Array.isArray(clean.author) || clean.author.some(name => !name || typeof name !== 'object'))) throw new Error('第 ' + (index + 1) + ' 条作者格式无效')
    return clean
  })
}

/** Keep structured imported creators unless the user has edited the corresponding flat field. */
export async function cslOfRecord(record) {
  const meta = await effectiveMetadata(record).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return citationMetadataOfRecord(record, documentPaths(hydrateDocument(record)).contentPath)
  })
  const bibliography = effectiveBibliography(record)
  const item = clone(record.csl ?? {})
  delete item._graph
  item.id = record.id
  item.type = (TYPE_TO_CSL[bibliography.itemType] ?? bibliography.itemType) || item.type
    || (bibliography.doi || bibliography.url || bibliography.sourceUrl || record.sourceUrl ? 'webpage' : 'document')
  item.title = record.clearedMetadata?.includes('title') ? '' : string(record.title) || meta.title || meta.fromBlocks?.title
    || (record.kind === 'bibliography' ? '' : string(record.pdfName).replace(/\.pdf$/i, ''))
  const names = (item.author ?? []).map(creatorName)
  if (JSON.stringify(names) !== JSON.stringify(meta.authors ?? [])) item.author = (meta.authors ?? []).map(literal => ({ literal }))
  const cleared = new Set(record.clearedMetadata ?? [])
  for (const [field, csl] of Object.entries(CSL_FIELDS)) {
    if (cleared.has(field)) delete item[csl]
    else if (bibliography[field]) item[csl] = bibliography[field]
  }
  if (!cleared.has('url') && !item.URL) item.URL = bibliography.sourceUrl || record.sourceUrl || undefined
  if (cleared.has('itemType')) delete item.type
  if (cleared.has('year') || cleared.has('date')) delete item.issued
  else if (bibliography.date && /^\d{4}(?:-\d{1,2}){0,2}$/.test(bibliography.date)) item.issued = { 'date-parts': [bibliography.date.split('-').map(Number)] }
  else if (meta.year && String(item.issued?.['date-parts']?.[0]?.[0] ?? '') !== String(meta.year)) item.issued = { 'date-parts': [[Number(meta.year)]] }
  if (cleared.has('accessDate')) delete item.accessed
  else if (/^\d{4}-\d{2}-\d{2}$/.test(bibliography.accessDate)) item.accessed = { 'date-parts': [bibliography.accessDate.split('-').map(Number)] }
  return item
}

export async function serializeBibliography(items, format) {
  if (!BIBLIOGRAPHY_FORMATS.includes(format)) throw new Error('书目格式必须是 bibtex / ris / csl-json')
  if (format === 'csl-json') return JSON.stringify(items, null, 2) + '\n'
  const { Cite, plugins } = await citationLibrary()
  if (format === 'bibtex') {
    const used = new Set()
    items = items.map((item, index) => {
      const original = string(item['citation-key'])
      const base = /^[\p{L}\p{N}_:.+/-]+$/u.test(original) ? original : 'dsh_' + String(item.id ?? index).replace(/[^a-z0-9_]/gi, '').slice(0, 24)
      let key = base, suffix = 2
      while (used.has(key)) key = base + '_' + suffix++
      used.add(key)
      // Generic CSL documents have no BibTeX journal field; retain the recorded source as a note.
      const note = ['document', 'webpage'].includes(item.type) && item['container-title']
        ? [item.note, item['container-title']].filter(Boolean).join('; ') : item.note
      return { ...item, ...(note ? { note } : {}), 'citation-key': key }
    })
    // Citation.js otherwise replaces legal keys containing a hyphen. Formatting is synchronous.
    const config = plugins.config.get('@bibtex')
    const checkLabel = config.format.checkLabel
    try { config.format.checkLabel = false; return new Cite(items).format(format) }
    finally { config.format.checkLabel = checkLabel }
  }
  return new Cite(items).format(format)
}
