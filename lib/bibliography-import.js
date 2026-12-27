import { createHash } from 'node:crypto'
import { effectiveBibliography, METADATA_FACT_FIELDS } from './bibliography.js'
import { fieldsFromCsl, parseBibliography } from './bibliography-formats.js'
import { readDocumentManifest } from './portable.js'
import { SKIP_ITEM_WRITE, updateItemUnderDocLock } from './item-write.js'
import { validateMetadata } from './paper-metadata.js'

const text = value => typeof value === 'string' ? value.trim() : ''
const fold = value => text(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
const doiOf = value => fold(value).replace(/^https?:\/\/(?:dx\.)?doi\.org\//, '').replace(/^doi:\s*/, '')
const populated = value => Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && text(String(value)) !== ''

function identity(item) {
  if (text(item.DOI)) return 'doi:' + doiOf(item.DOI)
  if (text(item.ISBN)) return 'isbn:' + fold(item.ISBN).replace(/[^0-9x]/g, '') + ':' + fold(item.title)
  const fields = fieldsFromCsl(item)
  return 'title:' + fold(fields.title) + ':' + fold(fields.authors.join(';')) + ':' + fields.year
}

function matches(record, item) {
  const bibliography = effectiveBibliography(record)
  if (text(item.DOI)) return doiOf(bibliography.doi) === doiOf(item.DOI)
  if (text(item.ISBN) && record.csl?.ISBN) return identity(record.csl) === identity(item)
  const fields = fieldsFromCsl(item)
  // A title alone is insufficient evidence for joining two records.
  return fields.title && fields.authors.length && fields.year && fold(record.title) === fold(fields.title)
    && fold((record.authors ?? []).join(';')) === fold(fields.authors.join(';')) && String(record.year ?? '') === fields.year
}

function missingFields(record, fields) {
  const bibliography = effectiveBibliography(record)
  const cleared = new Set(record.clearedMetadata ?? [])
  return Object.fromEntries(Object.entries(fields).filter(([key, value]) => METADATA_FACT_FIELDS.includes(key) && populated(value)
    && !cleared.has(key) && record.metadataSources?.[key]?.provider !== 'manual'
    && !populated(['title', 'authors', 'year'].includes(key) ? record[key] : bibliography[key])))
}

/** Preview and commit use the same identity rules. Conflicts never overwrite existing facts. */
export function createBibliographyImporter({ repository, allDocuments, libraryService }) {
  async function run({ data, format, dryRun = true, collectionId } = {}) {
    const entries = await parseBibliography(data, format)
    for (const item of entries) validateMetadata(fieldsFromCsl(item))
    const execute = async () => {
      if (collectionId && !(await libraryService.load()).collections.some(row => row.id === collectionId)) throw new Error('目标集合不存在')
      const records = await allDocuments()
      const rows = [], failures = []
      let imported = 0, updated = 0, unchanged = 0
      for (const [index, csl] of entries.entries()) {
        try {
          const fields = fieldsFromCsl(csl)
          const documentId = createHash('sha256').update('dsh-paper:bibliography:' + identity(csl)).digest('hex')
          const candidates = records.filter(record => record.id === documentId || matches(record, csl))
          if (candidates.length > 1) throw new Error('匹配到多个已有条目，请先核对重复文献；本条未导入')
          const existing = candidates[0]
          const id = existing?.id ?? documentId
          let changed = existing ? missingFields(existing, fields) : fields
          let action = existing ? Object.keys(changed).length ? 'update' : 'unchanged' : 'import'
          if (dryRun === false) {
            await repository.withDocumentWrite(id, async () => {
              await repository.update(async state => {
              const stored = state.documents[id] ?? await repository.archivedDocument(id)
              const raw = stored ? await readDocumentManifest(stored) ?? stored : undefined
              changed = raw ? missingFields(raw, fields) : fields
              action = raw ? Object.keys(changed).length ? 'update' : 'unchanged' : 'import'
              const next = raw ? { ...raw, bibliography: effectiveBibliography(raw) } : {
                id, kind: 'bibliography', pdfName: '书目 - ' + id.slice(0, 12), pdfPath: '',
                title: '', authors: [], year: '', bibliography: {}, createdAt: new Date().toISOString(),
              }
              for (const [key, value] of Object.entries(changed)) {
                if (['title', 'authors', 'year'].includes(key)) next[key] = value
                else next.bibliography[key] = value
              }
              // Preserve structured creators and fields not represented by the editing form.
              next.csl = { ...csl, ...(raw?.csl ?? {}), id }
              delete next.csl._graph
              next.bibliography.modifiedAt = new Date().toISOString()
              await repository.writeArchivedDocument(next)
              // PDF-free facts live in the durable record, without a second state.json copy.
              if (next.kind === 'bibliography') delete state.documents[id]
              else if (state.documents[id]) state.documents[id] = next
              const position = records.findIndex(record => record.id === id)
              if (position < 0) records.push(next)
              else records[position] = next
              })
              await updateItemUnderDocLock(repository, id, current => current.added === '' ? current : SKIP_ITEM_WRITE, { allowMissingStore: true })
            })
            if (collectionId) await libraryService.attachImported(collectionId, [id])
          } else if (!existing) {
            records.push({ id, ...fields, bibliography: fields, csl })
          }
          if (action === 'import') imported += 1
          else if (action === 'update') updated += 1
          else unchanged += 1
          rows.push({ index: index + 1, documentId: id, title: fields.title, action, fields: Object.keys(changed) })
        } catch (error) { failures.push({ index: index + 1, error: error.message }) }
      }
      return { dryRun: dryRun !== false, total: entries.length, imported, updated, unchanged, rows, failures }
    }
    return dryRun === false ? repository.withNamedWrite('bibliography-import', execute) : execute()
  }
  return { run }
}

function newBibliographyRecord(id, fields, csl, now) {
  const record = {
    id, kind: 'bibliography', pdfName: '书目 - ' + id.slice(0, 12), pdfPath: '', title: '', authors: [], year: '',
    bibliography: {}, createdAt: now,
  }
  for (const [key, value] of Object.entries(fields)) {
    if (['title', 'authors', 'year'].includes(key)) record[key] = value
    else record.bibliography[key] = value
  }
  record.csl = { ...csl, id }
  delete record.csl._graph
  delete record.csl._wiki
  record.bibliography.modifiedAt = now
  return record
}

/**
 * PDF-free bibliography import for the independent store. Preview is read-only;
 * commit uses addBibliography for new rows and updateCatalog for existing rows.
 * No placeholder source pack or PDF is ever created.
 */
export function createStoreBibliographyImporter(store) {
  if (typeof store?.all !== 'function' || typeof store?.get !== 'function' || typeof store?.library !== 'function') {
    throw new TypeError('A storage-next store is required for bibliography import')
  }
  function membership(collectionId, id) {
    if (!collectionId) return
    const library = store.library()
    const target = library.collections.find(row => row.id === collectionId)
    if (!target) throw new Error('目标集合不存在')
    if (target.documentIds.includes(id)) return
    const collections = library.collections.map(row => row === target
      ? { ...row, documentIds: [...row.documentIds, id] } : row)
    return { library: { ...library, collections }, expectedLibrary: library.version }
  }
  async function run({ data, format, dryRun = true, collectionId } = {}) {
    const entries = await parseBibliography(data, format)
    for (const item of entries) validateMetadata(fieldsFromCsl(item))
    const execute = async () => {
      const executeWrite = dryRun === false
      if (collectionId && !store.library().collections.some(row => row.id === collectionId)) throw new Error('目标集合不存在')
      const records = store.all()
      const rows = [], failures = []
      let imported = 0, updated = 0, unchanged = 0
      for (const [index, csl] of entries.entries()) {
        try {
          const fields = fieldsFromCsl(csl)
          const documentId = createHash('sha256').update('dsh-paper:bibliography:' + identity(csl)).digest('hex')
          const candidates = records.filter(record => record.id === documentId || matches(record, csl))
          if (candidates.length > 1) throw new Error('匹配到多个已有条目，请先核对重复文献；本条未导入')
          const existing = candidates[0]
          const id = existing?.id ?? documentId
          let changed, action
          if (!existing) {
            const now = new Date().toISOString()
            const record = newBibliographyRecord(id, fields, csl, now)
            changed = fields
            action = 'import'
            if (executeWrite) {
              if (typeof store.addBibliography !== 'function') throw new Error('当前独立库不支持写入纯书目记录')
              store.addBibliography(record, membership(collectionId, id))
              records.push(store.get(id) ?? record)
            } else records.push(record)
          } else {
            changed = missingFields(existing, fields)
            action = Object.keys(changed).length ? 'update' : 'unchanged'
            const filing = executeWrite && membership(collectionId, id)
            if (executeWrite && Object.keys(changed).length) {
              if (typeof store.updateCatalog !== 'function') throw new Error('当前独立库不支持补全已有书目记录')
              const now = new Date().toISOString()
              const bibliography = { ...effectiveBibliography(existing) }
              const changes = {}
              for (const [key, value] of Object.entries(changed)) {
                if (['title', 'authors', 'year'].includes(key)) changes[key] = value
                else bibliography[key] = value
              }
              bibliography.modifiedAt = now
              changes.bibliography = bibliography
              const structured = { ...csl, ...(existing.csl ?? {}), id }
              delete structured._graph
              delete structured._wiki
              changes.csl = structured
              store.updateCatalog({ ...filing, rows: [{ id, expected: existing.version, changes }] })
              const position = records.indexOf(existing)
              const fresh = store.get(id) ?? { ...existing, ...changes, version: (existing.version ?? 0) + 1 }
              if (position < 0) records.push(fresh)
              else records[position] = fresh
            } else if (filing) store.updateCatalog(filing)
          }
          if (action === 'import') imported += 1
          else if (action === 'update') updated += 1
          else unchanged += 1
          rows.push({ index: index + 1, documentId: id, title: fields.title, action, fields: Object.keys(changed) })
        } catch (error) { failures.push({ index: index + 1, error: error.message }) }
      }
      return { dryRun: dryRun !== false, total: entries.length, imported, updated, unchanged, rows, failures }
    }
    return execute()
  }
  return { run }
}
