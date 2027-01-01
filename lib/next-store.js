import { parseJson } from './next-codec.js'
import { ordered, ensureOrdered, noteChange, memberChange } from './next-delta.js'
import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { splitBlocks, visibleHeadingIndexes, withDocumentTitle } from './blocks.js'
import { normalizeItem, READ_STATUSES, SORT_MODES } from './library.js'
import { catalogFacets, catalogOrder, compileSaved, compile, collectionIdOf, registerCatalogFunctions } from './library-catalog.js'
import { legacyAddress } from './next-address.js'
import { isSafeSegment } from './store-paths.js'
import { openJournal, restoreJournal } from './next-journal.js'
import { openPack, packPath, blobPath, publicationBatch, publishBlob, verifyBlob, verifyPack } from './next-pack.js'
import { packSource, prepareDocument, prepareParse, readAssets, readMarkdownAssets, readSource, readerSource, checkBlob } from './next-document.js'
import { buildOutline, outlineFileText } from './outline.js'
import { schema, catalogRevision, libraryOf, preferenceOf, sessionOf, isSelected, readSessionDocuments, sessionOwners, sessionOwnerVersions, refOf, rowOf, transaction } from './next-state.js'
import { artifactRefs, artifactStore, recoverPreviousFiles, verifyArtifacts } from './next-artifacts.js'
import { legacySessions, preferenceValue, validId } from './paper-preferences.js'
import { openProjection } from './next-projection.js'
import { translateInStore } from './next-translate.js'
import { chooseName, typedName } from './next-rename.js'
import { batchTasks, stagedPdfs, processAlive } from './next-batches.js'
import { exportQueue } from './next-export-queue.js'
import { history, historicalTask } from './next-history.js'
import { translationTasks } from './next-translation-tasks.js'

const FORMATS = Array.from({ length: 7 }, (_, index) => 'dsh-paper-next/' + (index + 1))
const FORMAT = FORMATS.at(-1)
const marker = root => join(root, 'storage-format')

function ensureRoot(path) {
  if (!isAbsolute(path)) throw new Error('Storage requires an absolute path')
  const root = resolve(path)
  if (root === dirname(root)) throw new Error('Refusing filesystem root')
  for (let p = root; p !== dirname(p); p = dirname(p)) {
    if (!existsSync(p)) continue
    if (!lstatSync(p).isDirectory() || relative(p, realpathSync.native(p))) throw new Error('Storage path is not a real directory')
    break
  }
  mkdirSync(root, { recursive: true })
  return root
}

function fileName(value) {
  if (!isSafeSegment(value) || !/^.+\.pdf$/i.test(value)) throw new Error('Invalid PDF name')
  return value
}

function prepare(root, input, version, pending) {
  const pdfName = fileName(input.pdfName)
  const ref = prepareDocument(root, input, pending, version)
  return preparedRow(input, pdfName, ref)
}

function preparedRow(input, pdfName, ref) {
  const metadata = { ...input.metadata }
  if (metadata.kind === 'bibliography') throw new Error('Use the PDF-free bibliography entry point')
  // Never reuse a legacy absolute file location as the active PDF or Markdown.
  for (const key of ['pdfDigest','editablePdf','pdfPath','markdownPath','outlinePath','contentPath','artifact','manifestPath']) delete metadata[key]
  const row = { ...metadata, id: ref.id, documentId: ref.id, pdfName, readable: ref.count > 0,
    available: true, item: normalizeItem(input.item) }
  if (input.legacyMarkdownKeys) row.legacyMarkdownKeys = input.legacyMarkdownKeys
  return { ref, row, marks: input.marks, threads: input.threads }
}

function filter(req, library) {
  const name = req.collection || req.collectionId
  if (req.status && !READ_STATUSES.includes(req.status)) throw new Error('Invalid reading status')
  if (req.unbound || req.injected || req.selection?.kind === 'search') throw new Error('Unsupported storage filter')
  if (!name) return compile(req, library)
  const id = collectionIdOf(library, name)
  if (!id) throw new Error('Unknown or ambiguous collection')
  return compile({ ...req, selection: { kind: 'collection', name: id } }, library)
}

function titled(blocks, row) {
  return withDocumentTitle(blocks, row.title ?? row.metadata?.title)
}

function annotations(db, id, selected) {
  const result = { marks: [], threads: [] }
  if (ordered(db)) {
    const sql = selected ? `SELECT kind,value FROM note_rows INDEXED BY note_blocks WHERE id=? AND block IN
      (SELECT value FROM json_each(?)) ORDER BY kind,slot` : 'SELECT kind,value FROM note_rows WHERE id=? ORDER BY kind,slot'
    const args = selected ? [id, JSON.stringify(selected.map(b => b.id))] : [id]
    for (const row of db.prepare(sql).iterate(...args)) result[row.kind].push(JSON.parse(row.value))
    return result
  }
  if (selected) {
    // Existing stores keep two JSON arrays per paper. Filter in SQLite so unrelated
    // notes are not deserialized into JS or sent to the client. Keep array order.
    const rows = db.prepare(`SELECT a.kind, j.value FROM annotations a, json_each(a.value) j
      WHERE a.id=? AND j.type='object' AND json_extract(j.value,'$.blockId') IN
        (SELECT value FROM json_each(?)) ORDER BY a.kind, j.key`)
    for (const row of rows.iterate(id, JSON.stringify(selected.map(block => block.id)))) result[row.kind].push(JSON.parse(row.value))
    return result
  }
  for (const row of db.prepare('SELECT kind,value FROM annotations WHERE id=?').all(id)) result[row.kind] = JSON.parse(row.value)
  return result
}

function translated(db, id, baseline, ids) {
  const edits = ids
    ? db.prepare('SELECT block,value FROM translation_edits WHERE id=? AND block IN (SELECT value FROM json_each(?))').all(id, JSON.stringify([...ids]))
    : db.prepare('SELECT block,value FROM translation_edits WHERE id=?').all(id)
  if (!edits.length) return baseline
  const current = new Map((baseline.blocks ?? []).map(b => [b.id, b]))
  for (const edit of edits) {
    const incoming = parseJson(edit.value)
    if (incoming.status !== 'failed' || !current.get(edit.block)?.zh) current.set(edit.block, incoming)
  }
  return { ...baseline, blocks: [...current.values()] }
}

function readDocument(db, root, id) {
  const found = db.prepare('SELECT value FROM papers WHERE document_id=?').get(id)
  if (!found) return null
  const ref = refOf(db, id)
  if (!ref.pack) return null
  const source = readSource(root, ref)
  const blocks = titled(source.blocks ?? splitBlocks(source.content), JSON.parse(found.value))
  return { ...source, blocks, ...annotations(db, id), version: ref.version,
    translation: translated(db, id, source.translation) }
}

function withReader(db, root, id, visit) {
  const found = db.prepare('SELECT value FROM papers WHERE document_id=?').get(id)
  if (!found) return null
  const ref = refOf(db, id)
  if (!ref.pack) return null
  const pack = openPack(root, ref.pack)
  try {
    const row = JSON.parse(found.value)
    const source = readerSource(pack, ref.count)
    let blocks
    const all = () => blocks ??= Object.freeze(titled(source.blocks, row))
    return visit({ row, get blocks() { return all() }, version: ref.version, sourceChange: ref.change_id, outline: source.outline,
      get length() { return source.length ?? all().length },
      indexOf: key => source.indexOf ? source.indexOf(key) : (source.layout ?? all()).findIndex(b => b.id === key),
      slice(start, end) {
        // The old flat reader also accepts negative and omitted Array.slice bounds.
        const window = Number.isInteger(start) && start >= 0 && Number.isInteger(end) && end >= 0
        if (!source.slice || (source.layout && !window)) return all().slice(start, end)
        const selected = source.slice(start, end)
        return start <= source.firstHeading && source.firstHeading < end ? titled(selected, row) : selected
      },
      anchored(ids) {
        if (!source.indexOf) return all().filter(b => ids.has(b.id))
        return [...ids].map(source.indexOf).filter(i => i >= 0).sort((a, b) => a - b)
          .flatMap(i => this.slice(i, i + 1))
      },
      pageRange: (from, to) => source.pageRange?.(from, to) ?? all().filter(b => b.page >= from && b.page <= to),
      // Navigation needs the layout, not a lazy body accessor for every paragraph.
      pages: source.pages ?? (() => {
        const starts = {}
        let lastPage = 0
        for (const b of source.layout ?? all()) if (Number.isSafeInteger(b.page) && b.page > 0) {
          starts[b.page] ??= b.id
          lastPage = Math.max(lastPage, b.page)
        }
        return { starts, lastPage }
      }),
      headings() {
        if (source.headings) return titled(source.headings(), row)
        const headers = source.layout ? titled(source.layout, row) : all()
        return visibleHeadingIndexes(headers).map(i => {
          const { at, ...heading } = headers[i]
          return heading
        })
      },
      specials: () => source.specials?.() ?? all().filter(b => b.type === 'references' || b.type === 'math'),
      byPage: page => source.byPage?.(page) ?? all().filter(b => b.page === page),
      get markdown() { return source.markdown },
      annotations: selected => annotations(db, id, selected),
      notePage(offset) {
        if (!ordered(db)) {
          const { marks, threads } = annotations(db, id)
          return { total: marks.length + threads.length, notes: [...marks, ...threads].slice(offset, offset + 50) }
        }
        const { total } = db.prepare('SELECT count(*) AS total FROM note_rows WHERE id=?').get(id)
        const rows = db.prepare('SELECT value FROM note_rows WHERE id=? ORDER BY kind,slot LIMIT 50 OFFSET ?').all(id, offset)
        return { total, notes: rows.map(r => JSON.parse(r.value)) }
      },
      translation(selected) {
        const ids = new Set(selected.map(b => b.id))
        return translated(db, id, source.baseline(ids), ids)
      },
    })
  } finally { pack.close() }
}

// A receipt is private to a single initialization/reopen pair. Normal verify and
// restore always start cold. Reuse only immutable PDFs with unchanged identities.
const receipts = new WeakMap()
function verifyPdf(root, id, receipt) {
  const path = blobPath(root, id, 'pdf')
  const checked = receipts.get(receipt)
  if (!checked) return verifyBlob(path, id)
  function fingerprint() {
    const s = lstatSync(path, { bigint: true })
    if (!s.isFile() || s.nlink !== 1n || relative(path, realpathSync.native(path))) throw new Error('Unsafe PDF object')
    return [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(':')
  }
  const before = fingerprint()
  if (checked.get(path) === before) return
  verifyBlob(path, id)
  if (fingerprint() !== before) throw new Error('PDF changed during verification')
  checked.set(path, before)
}

function createStore(root, journal, format = FORMAT) {
  const storageVersion = FORMATS.indexOf(format) + 1
  const { db } = journal
  registerCatalogFunctions(db)
  let projection
  const index = () => projection ??= openProjection(root, db)
  const rows = 'SELECT value,version FROM papers JOIN sources ON sources.id=papers.document_id'
  function unpack(row) {
    if (!row) return null
    const data = JSON.parse(row.value)
    return { ...data, version: row.version, pdfPath: data.kind === 'bibliography' ? '' : blobPath(root, data.pdfDigest ?? data.id, 'pdf') }
  }
  function commit(event, decide) {
    const format = storageVersion >= 7 ? 2 : 1
    if (format === 2 && (event.type === 'edit' || event.library !== undefined)) {
      decide = (db, e) => {
        ensureOrdered(db)
        if (e.type === 'edit') return { ...e, changes: noteChange(db, e.id, e.changes) }
        return { ...e, ...memberChange(db, e.library) }
      }
    }
    if (format === 2 && ['item','catalog'].includes(event.type)) event = { ...event, stamp: randomUUID() }
    try { return journal.commitWithResult({ format, ...event }, decide).seq } catch (error) {
      if (!event.task || error.code !== 'JOURNAL_COMMIT_PENDING') throw error
      // The exact task event is already durable. Catch up without resending the SDK request
      // or creating a second task. If recovery is still unavailable keep the original warning.
      try { journal.reconcile() } catch { throw error }
      return error.seq
    }
  }

  function addBibliography(record, { library, expectedLibrary } = {}) {
    if (storageVersion < 6 || record.kind !== 'bibliography' || !/^[a-f0-9]{64}$/.test(record.id) ||
        !isSafeSegment(record.pdfName) || record.pdfPath || record.artifact || record.markdownPath) {
      throw new Error('Invalid PDF-free bibliography record')
    }
    const { id, pdfName, item, pdfPath, ...metadata } = record
    // Empty pack is reserved for records without a PDF. No dummy PDF or text object.
    const row = { ...metadata, id, documentId: id, pdfName, item: normalizeItem(item), available: false, readable: false }
    const version = commit({ type: 'bibliography', row, changeId: randomUUID(), library, expectedLibrary })
    return { id, version }
  }

  function updateCatalog({ library, expectedLibrary, rows = [] }) {
    if (storageVersion < 6) throw new Error('Catalog edits require storage-next/6')
    if (!Array.isArray(rows) || (library === undefined && !rows.length) ||
        (library !== undefined && (!library || !Number.isSafeInteger(expectedLibrary)))) throw new Error('Invalid catalog change')
    return commit({ type: 'catalog', rows, library, expectedLibrary })
  }
  // Capture only objects owned by the requested papers, under the journal writer lock.
  // Recheck every live reference after the durable purge, including staged PDFs and shared figures.
  const objects = (ref, visit, images = true) => {
    if (!ref.pack) return
    visit(packPath(root, ref.pack), ref.pack)
    visit(blobPath(root, ref.id, 'pdf'), ref.id)
    const row = rowOf(db, ref.id)
    if (row.pdfDigest) visit(blobPath(root, row.pdfDigest, 'pdf'), row.pdfDigest)
    if (row.editablePdf) visit(join(root, 'originals', ref.id + '.pdf'), row.pdfDigest ?? ref.id)
    if (images) for (const asset of readAssets(root, ref)) visit(blobPath(root, asset.id, asset.format), asset.id)
  }
  function physicalPurge(event, candidates = new Map()) {
    const remember = (path, digest) => candidates.set(path, digest)
    const { result } = journal.commitWithResult(event, () => {
      const ids = new Set(event.refs.map(r => r.id))
      for (const id of ids) {
        const ref = db.prepare('SELECT * FROM sources WHERE id=?').get(id)
        if (ref) objects(ref, remember)
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='retired_objects'").get()) {
          for (const old of db.prepare('SELECT digest,count FROM retired_objects WHERE document=?').iterate(id)) {
            if (old.count === -1) remember(blobPath(root, old.digest, 'pdf'), old.digest)
            else if (existsSync(packPath(root, old.digest))) {
              remember(packPath(root, old.digest), old.digest)
              for (const asset of readAssets(root, { pack: old.digest, count: old.count })) remember(blobPath(root,asset.id,asset.format),asset.id)
            }
          }
        }
      }
      for (const { name, id } of artifactRefs(db)) if (ids.has(name.slice(0,64))) remember(blobPath(root,id,'attachment'),id)
      return event
    })
    if (event.single && result.purged) reclaim(candidates, result)
    return result
  }
  function reclaim(candidates, result) {
    try {
      index().sync()
      journal.snapshot(true)
      journal.withCurrentMain(() => {
        if (!candidates.size) return
        // Do not open unrelated packs when the batch has no shared image candidates.
        const images = [...candidates.keys()].some(path => !/\.(pdf|pack|attachment)$/.test(path))
        for (const ref of db.prepare("SELECT * FROM sources WHERE pack<>''").iterate()) {
          objects(ref, path => candidates.delete(path), images)
        }
        // A different paper can still own a historical revision or share its assets.
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='retired_objects'").get()) {
          for (const { digest, count } of db.prepare('SELECT DISTINCT digest,count FROM retired_objects').iterate()) {
            if (count === -1) candidates.delete(blobPath(root, digest, 'pdf'))
            else {
              candidates.delete(packPath(root, digest))
              if (images && existsSync(packPath(root, digest))) {
                for (const asset of readAssets(root, { pack: digest, count })) candidates.delete(blobPath(root, asset.id, asset.format))
              }
            }
          }
        }
        for (const { id } of stagedPdfs(db)) candidates.delete(blobPath(root,id,'pdf'))
        for (const { id } of artifactRefs(db)) candidates.delete(blobPath(root,id,'attachment'))
        for (const [path, digest] of candidates) {
          const info = lstatSync(path, { throwIfNoEntry: false })
          if (!info) continue
          if (!info.isFile() || info.nlink !== 1 || relative(path,realpathSync.native(path)) || info.dev !== lstatSync(root).dev) throw new Error('Unsafe object')
          if (path.endsWith('.pack')) verifyPack(path, digest)
          else verifyBlob(path, digest)
          unlinkSync(path)
          result.files++
        }
      })
    } catch { result.cleanupPending = true }
  }
  function purge(id, expected) {
    if (storageVersion < 6 || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw new Error('论文 ID 无效')
    const row = db.prepare('SELECT version FROM sources WHERE id=?').get(id)
    if (!row) throw Object.assign(new Error('论文不存在'), { status: 404 })
    store.translations.recover()
    store.parseTasks.checkOwner(id)
    return physicalPurge({ format: storageVersion >= 7 ? 2 : 1, type: 'purge', single: true, changeId: randomUUID(),
      refs: [{ id, expected: expected ?? row.version }] })
  }

  async function emptyTrash() {
    if (storageVersion < 6) throw new Error('Purge requires storage-next/6')
    const summary = { purged: 0, files: 0, failed: 0, failures: [] }
    store.translations.recover()
    const cutoff = db.prepare('SELECT seq FROM journal_cursor_v1 WHERE id=1').get().seq
    const page = db.prepare(`SELECT id,version AS expected FROM papers JOIN sources ON id=document_id
      WHERE trashed=1 AND document_id>? AND version<=? ORDER BY document_id LIMIT 128`)
    let after = '', pending = 0
    const candidates = new Map()
    function flush() {
      if (pending) reclaim(candidates, summary)
      candidates.clear()
      pending = 0
    }
    try {
      for (;;) {
        const refs = page.all(after, cutoff)
        if (!refs.length) return summary
        for (const { id } of refs) store.parseTasks.checkOwner(id)
        const result = physicalPurge({ format: storageVersion >= 7 ? 2 : 1, type: 'purge', refs, changeId: randomUUID() }, candidates)
        summary.purged += result.purged
        pending += result.purged
        summary.failed += result.failed
        summary.failures.push(...result.failures.slice(0, 10 - summary.failures.length))
        if (refs.length < 128) return summary
        // Amortize snapshot publication, but bound the retained candidate set.
        if (candidates.size >= 4096 || pending >= 2048) flush()
        if (summary.cleanupPending) return summary
        after = refs.at(-1).id
        await new Promise(resolve => setImmediate(resolve))
      }
    } finally { flush() }
  }

  function preference(name) {
    const { value, version } = preferenceOf(db, name)
    return { value: preferenceValue(name, value ?? {}), version }
  }
  function setPreference(name, value, expected) {
    if (storageVersion < 6) throw new Error('Preferences require storage-next/6')
    return commit({ type: 'preference', name, value: preferenceValue(name, value), expected })
  }
  function session(owner) {
    if (!validId(owner)) throw new Error('Invalid session id')
    return transaction(db, () => sessionOf(db, owner))
  }
  const selected = owner => transaction(db, () => sessionOf(db, owner, true).value.desired)
  function sessionEvent(owner, action, changes, expected) {
    if (storageVersion < 6 || !validId(owner)) throw new Error('Invalid session or storage version')
    return commit({ type: 'session', owner, action, expected, ...changes })
  }
  function select(owner, refs, selected, expected) {
    if (typeof selected !== 'boolean' || !refs.length) throw new Error('Invalid selection')
    return sessionEvent(owner, 'select', { refs: refs.map(({ id, expected }) => ({ id, expected })), selected }, expected)
  }

  function parseTasks() {
    function available() {
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='parse_tasks'").get()
    }
    function move(task, status) { return commit({ type: 'parse-progress', task, status }) }
    function interruptDead(row) {
      if (row && ['queued', 'running'].includes(row.status) && !processAlive(row.pid)) {
        try { move(row.task, 'interrupted') } catch (failure) {
          if (failure.code === 'JOURNAL_COMMIT_PENDING' || active(row.document)?.task === row.task) throw failure
        }
        return get(row.task, row.owner)
      }
      return row
    }
    function active(id) {
      return available() && db.prepare("SELECT * FROM parse_tasks WHERE document=? AND status IN ('queued','running')").get(id)
    }
    function get(task, owner) {
      // A different writer may have decided the result but not applied it yet.
      journal.reconcile()
      return interruptDead(available() && db.prepare('SELECT * FROM parse_tasks WHERE task=? AND owner=?').get(task, owner))
    }
    function begin({ id, name, owner, source, expected }) {
      if (typeof owner !== 'string' || !owner.trim() || !/^[a-f0-9]{64}$/.test(id) || !['local','library'].includes(source)) {
        throw new Error('Invalid parse task')
      }
      const task = 'task-' + randomUUID()
      const existing = interruptDead(active(id))
      if (existing && ['queued','running'].includes(existing.status)) throw new Error('Parse already active')
      try { commit({ type: 'parse-start', task, id, name: fileName(name), owner, source, expected, pid: process.pid }) }
      catch (error) {
        if (error.code === 'JOURNAL_COMMIT_PENDING') error.task = task
        throw error
      }
      return task
    }
    const batches = storageVersion >= 6 && batchTasks({ db, journal, commit, fileName, interruptDead, active, validId,
      readSession: (owner, visit) => readSessionDocuments(db, owner, visit) })
    return { begin, get, move, active, ...batches, checkOwner: id => interruptDead(active(id)) }
  }

  function renamePaper(id, plan, expected) {
    store.parseTasks?.checkOwner(id)
    let receipt
    const { seq } = journal.commitWithResult({ format: storageVersion >= 7 ? 2 : 1, type: 'rename', id, expected, changeId: randomUUID() }, (db, event) => {
      const row = store.get(id)
      if (!row) throw Object.assign(new Error('论文不存在。'), { status: 404 })
      if (row.version !== expected) throw new Error('Storage version conflict')
      if (store.parseTasks?.active(id)) throw Object.assign(new Error('论文正在解析，请先结束任务。'), { status: 409 })
      const naming = chooseName(db, row, plan)
      const pdfName = naming?.pdfName ?? row.pdfName
      const title = naming ? naming.displayTitle || naming.title || row.title || '' : row.displayTitle || row.title || ''
      receipt = { documentId: id, pdfName, title, source: plan.source, renamed: pdfName !== row.pdfName,
        titleUpdated: title !== (row.displayTitle || row.title || '') }
      return naming ? { ...event, naming } : null
    })
    return { ...receipt, version: seq ?? expected }
  }

  function decideParse(row, plan) {
    return (db, event) => {
      // Objects are staged outside the transaction. A concurrent purge may have retired a
      // matching digest since then. Never publish a dangling reference.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='purged'").get()) {
        for (const { ref } of event.docs ?? [{ ref: event }]) {
          if (!existsSync(blobPath(root, ref.id, 'pdf'))) throw new Error('Storage version conflict; missing PDF')
          for (const image of readAssets(root, ref)) {
            if (!existsSync(blobPath(root, image.id, image.format))) throw new Error('Storage version conflict; missing image')
          }
        }
      }
      return plan ? { ...event, naming: chooseName(db, row, plan) } : event
    }
  }

  function addMany(inputs) {
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('Empty batch')
    return publish(inputs.map(input => prepare(root, input, storageVersion)))
  }
  async function addBatch(inputs) {
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('Empty batch')
    const docs = [], pending = publicationBatch()
    try {
      for (const input of inputs) {
        docs.push(prepare(root, input, storageVersion, pending))
        if (pending.full) await pending.drain()
      }
    } finally { await pending.drain() }
    return publish(docs)
  }
  function publish(docs, task, attach, plan) {
    const version = commit({ type: 'add', docs, task, attach, changeId: randomUUID() }, decideParse(docs[0].row, plan))
    return docs.map(({ ref }) => ({ ...ref, version }))
  }
  async function parse(input, parser, { signal, outlineBudgetBytes, task, attach, autoName } = {}) {
    if (task !== undefined && (storageVersion < 5 || !task)) throw new Error('Invalid host parse task')
    if (storageVersion < 4) throw new Error('Parsing requires storage-next/4')
    if (typeof parser !== 'function') throw new TypeError('Expected parse provider')
    signal?.throwIfAborted()
    const { expected } = input
    const staged = task && input.staged === true && storageVersion >= 6
    const fresh = staged || input.pdf !== undefined
    const pdfName = fresh ? fileName(input.pdfName) : undefined
    if (fresh && !staged && (!Buffer.isBuffer(input.pdf) || !input.pdf.length)) throw new Error('Missing PDF bytes')
    const digest = fresh ? input.id : rowOf(db, input.id).pdfDigest ?? input.id
    const pdf = fresh && !staged ? Buffer.from(input.pdf) : checkBlob(root, digest, 'pdf')
    const id = fresh && !staged ? createHash('sha256').update(pdf).digest('hex') : input.id
    if (fresh && input.id !== undefined && input.id !== id) throw new Error('PDF identity mismatch')
    const found = unpack(db.prepare(rows + ' WHERE document_id=?').get(id))
    if (fresh && found) throw new Error('Paper already exists; reparse by id and version')
    if (!fresh && (!found || found.version !== expected)) throw new Error('Storage version conflict; reload before parsing')
    if (task) {
      const current = db.prepare('SELECT document,status,expected FROM parse_tasks WHERE task=?').get(task)
      if (current?.document !== id || current.status !== 'running' || current.expected !== (expected ?? null)) {
        throw new Error('Storage task conflict; reload before parsing')
      }
    }
    // The SDK receives only the immutable, hash-checked copy, never a mutable user path.
    if (fresh && task && !staged) publishBlob(root, pdf, 'pdf', undefined, id)
    const result = await parser({ id, pdf: fresh && !staged ? Buffer.from(pdf) : pdf, pdfName: pdfName ?? found.pdfName, signal })
    signal?.throwIfAborted()
    const previous = fresh ? undefined : transaction(db, () => {
      const ref = refOf(db, id)
      if (ref.version !== expected) throw new Error('Storage version conflict; reload before publishing')
      const source = readSource(root, ref)
      return { ...source, ref: { id, pack: ref.pack, count: ref.count }, blocks: source.blocks ?? splitBlocks(source.content), ...annotations(db, id),
        editedIds: db.prepare('SELECT block FROM translation_edits WHERE id=?').all(id).map(row => row.block) }
    })
    const { ref, blocks, ...report } = prepareParse(root, id, result, previous, outlineBudgetBytes, storageVersion)
    const row = found ?? input.metadata ?? {}
    const plan = autoName && await autoName(row, blobPath(root, digest ?? id, 'pdf'), blocks)
    signal?.throwIfAborted()
    let version
    if (fresh) {
      if (!task) publishBlob(root, pdf, 'pdf', undefined, id)
      version = publish([preparedRow({ metadata: input.metadata, item: input.item }, pdfName, ref)], task, attach, plan)[0].version
    } else {
      version = commit({ type: 'reparse', ...ref, expected, task, attach, changeId: randomUUID() }, decideParse(found, plan))
    }
    return { ...ref, version, ...report }
  }

  function rebuildOutline(id) {
    if (storageVersion < 6) throw new Error('Rebuild requires storage-next/6')
    const ref = refOf(db, id)
    const source = readSource(root, ref)
    const blocks = source.blocks ?? splitBlocks(source.content)
    const budget = preference('settings').value.outlineBudgetBytes
    const outline = outlineFileText(buildOutline(source.markdown, budget, blocks), budget)
    if (outline === source.outline) return ref.version
    // Repack the immutable baseline only. Do not fold edits into it or run alignment again.
    const updated = packSource(root, id, { ...source, blocks, outline }, undefined, storageVersion)
    if (updated.count !== ref.count) throw new Error('Rebuilding the outline changed the search layout')
    return commit({ type: 'outline', ...updated, expected: ref.version, changeId: randomUUID() }, decideParse())
  }

  let shelf, facets, pageCounts
  function savedSearchSignature(search, keys, version) {
    const dependencies = search.conditions.map(condition => {
      switch (condition?.field) {
        case 'status': case 'starred': return keys.views
        case 'tag': return keys.tags
        // The shelf version covers both tree edits and automatic filing after parsing.
        case 'collection': return [keys.members, version]
        case 'title': case 'authors': case 'year': return keys.metadata
        case 'added': case 'lastOpened': return keys.dates
        default: return keys.covered
      }
    })
    return JSON.stringify([search, dependencies])
  }
  function catalogPage(request) {
    return transaction(db, () => {
      const { version } = db.prepare('SELECT version FROM library_state').get()
      if (shelf?.version !== version) {
        const library = libraryOf(db, false)
        shelf = { ...library, collections: library.collections.map(({ documentIds, ...row }) => row) }
      }
      const now = Date.now()
      const revision = catalogRevision(db)
      if (request.revision !== undefined && request.revision !== revision) throw new Error('Storage version conflict')
      const bucket = Math.floor(now / 30000)
      if (!request.lite && (facets?.revision !== revision || facets.bucket !== bucket)) {
        const keys = ordered(db) && db.prepare('SELECT * FROM facet_revision').get()
        const reuse = {}, searchKeys = new Map()
        // Missing coverage means an older writer may have changed searchable fields.
        // catalogFacets always reevaluates relative dates on refresh.
        if (keys && keys.covered === revision) {
          reuse.searches = {}
          for (const search of shelf.savedSearches ?? []) {
            const key = 'search:' + search.id
            // A scope key cannot represent two definitions. Invalidate it in both
            // directions when a legacy shelf contains the same search ID twice.
            if (searchKeys.has(key)) {
              searchKeys.set(key, null)
              delete reuse.searches[key]
              continue
            }
            const signature = savedSearchSignature(search, keys, version)
            searchKeys.set(key, signature)
            if (facets?.searchKeys.get(key) === signature) reuse.searches[key] = facets.data.scopes[key]
          }
        } else if (facets?.revision === revision && facets.version === version) {
          reuse.searches = facets.data.scopes
        }
        if (keys && facets?.keys) {
          if (keys.views === facets.keys.views) reuse.counts = facets.data.counts
          if (keys.tags === facets.keys.tags) reuse.tags = facets.data.tags
          if (version === facets.version && keys.members === facets.keys.members) reuse.scopes = facets.data.scopes
        }
        facets = { revision, version, bucket, keys, searchKeys, data: catalogFacets(db, shelf, now, compileSaved, reuse) }
      }
      const current = facets?.revision === revision && facets.version === version ? facets.data : undefined
      const page = pageOfCatalog(request, shelf, now, !request.lite, current)
      const membership = db.prepare('SELECT collection_id FROM collection_members WHERE document_id=?')
      const present = ({ pdfPath, sourceDir, sourcePdfPath, legacyMarkdownKeys, markdownPath, outlinePath, contentPath, manifestPath, artifact, ...entry }) => ({
        ...entry, collectionIds: membership.all(entry.documentId).map(row => row.collection_id),
      })
      const result = { ...page, items: page.items.map(present), revision, storageNext: true }
      if (!request.lite) {
        const versionOf = db.prepare('SELECT version FROM sources WHERE id=?')
        const recent = facets.data.recent.map(row => present({ ...row, version: versionOf.get(row.documentId).version }))
        // Preserve the shared view-count object while keeping pagination totals private.
        const { counts, scopes } = facets.data
        if (!pageCounts || Object.keys(counts).some(key => pageCounts[key] !== counts[key])) pageCounts = { ...counts }
        Object.assign(result, facets.data, { recent, counts: pageCounts, scopes: { ...scopes } })
        if (validId(request.sessionId)) result.injectedIds = sessionOf(db, request.sessionId, true).value.desired
      }
      return result
    })
  }
  function list(request = {}) {
    return transaction(db, () => pageOfCatalog(request, libraryOf(db), Date.now()))
  }
  function pageOfCatalog(request, library, now, clamp = false, current) {
    const order = SORT_MODES.includes(request.order) ? request.order : library.sort
    const saved = request.selection?.kind === 'search'
    // Details expose logical addresses, never blob/pack paths. Old paths still require
    // the full registered digest; never infer an old file from its embedded ID alone.
    if (typeof request.query === 'string') {
      const text = request.query.trim()
      const address = /^paper:\/\/([a-f0-9]{64})\/(?:original\.pdf|source\.md)$/i.exec(text)
      const alias = !address && legacyAddress(text.replace(/[.]pdf$/i, '.md'))
      const id = address?.[1].toLowerCase() || alias?.id
      if (id) {
        const row = store.get(id)
        const allowed = row && row.kind !== 'bibliography' && (address || row.legacyMarkdownKeys?.includes(alias.key))
          && (!Array.isArray(request.documentIds) || request.documentIds.includes(id))
        request = { ...request, query: '', documentIds: allowed ? [id] : [] }
      }
    }
    const q = filter({ ...request, selection: saved ? undefined : request.selection, order }, library)
    const unfiltered = current && q.where === 'trashed=?' && q.params[0] === 0
    let total, countWhere
    if (saved) {
      const search = library.savedSearches.find(row => row.id === request.selection.name)
      // Only an unfiltered live selection matches the sidebar count. Relative dates
      // can expire inside a bucket. Duplicate legacy IDs share a single sidebar key.
      if (unfiltered && search
        && !search.conditions.some(c => c?.op === 'last-days')
        && library.savedSearches.findLast(row => row.id === search.id) === search) {
        total = current.scopes['search:' + search.id]
      }
      const extra = compileSaved(search, library, now)
      // Resolve tag membership on the narrow document index before reading JSON.
      // Otherwise SQLite may visit a full paper for every entry in the year index.
      if ((request.tag || request.tags?.length) && search?.conditions.some(c => c?.field === 'title' || c?.field === 'authors')) {
        countWhere = `rowid IN (SELECT rowid FROM papers WHERE ${q.where}) AND ${extra.where}`
      }
      q.where += ' AND ' + extra.where
      q.params.push(...extra.params)
    } else if (unfiltered) total = current.counts.all
    let offset = Math.max(0, Math.floor(request.offset || 0))
    const limit = Math.max(1, Math.min(400, Math.floor(request.limit || 20)))
    total ??= db.prepare('SELECT COUNT(*) AS n FROM papers WHERE ' + (countWhere ?? q.where)).get(...q.params).n
    if (clamp && offset >= total) offset = Math.max(0, total - limit)
    if (offset >= total) return { items: [], total, offset, limit, order, library, paged: true }
    // Count and page share a snapshot. Near the tail skip from the other end,
    // taking only the remainder on a partial last page. Keep the public offset.
    const tail = Math.max(0, total - offset - limit)
    const reverse = offset < total && tail < offset
    const sort = reverse ? catalogOrder(order, true) : q.order
    const page = `FROM papers WHERE ${q.where} ORDER BY ${sort} LIMIT ? OFFSET ?`
    // next_page covers the normal added order. Keep JSON and version lookups
    // out of other sorts, then explicitly order just the bounded result.
    const direct = order === 'added' && !request.includeTrashed
    const from = direct ? page : `FROM papers WHERE rowid IN (SELECT rowid ${page}) ORDER BY ${q.order}`
    const items = db.prepare(`SELECT value,(SELECT version FROM sources WHERE id=document_id) AS version ${from}`)
      .all(...q.params, reverse ? Math.min(limit, total - offset) : limit, reverse ? tail : offset).map(unpack)
    if (reverse && direct) items.reverse()
    return { items, total, offset, limit, order, library, paged: true }
  }
  function scope(request) {
    const explicit = request.documentIds?.length ? request.documentIds : undefined
    const filtered = !!(request.status || request.tags?.length || typeof request.trashed === 'boolean')
    if (storageVersion >= 7 && request.trashed === false && !explicit && !request.status && !request.tags?.length && !request.collection) {
      const unmarked = db.prepare(`SELECT pdf_name FROM sources INDEXED BY sources_unmarked
        CROSS JOIN papers ON document_id=id WHERE count=0 AND pack<>'' AND trashed=0`).all()
      return { activeOnly: true, unmarked: unmarked.map(row => row.pdf_name) }
    }
    if (!explicit && !filtered && !request.collection) {
      return { ids: undefined, unmarked: db.prepare("SELECT pdf_name FROM sources JOIN papers ON document_id=id WHERE count=0 AND pack<>''").all().map(row => row.pdf_name) }
    }
    const q = filter({ documentIds: explicit, tags: request.tags, status: request.status,
      trashed: request.trashed, includeTrashed: !filtered, collection: request.collection }, libraryOf(db, false))
    const selected = db.prepare(`SELECT id,pdf_name,count FROM sources JOIN papers ON document_id=id WHERE pack<>'' AND ${q.where}`).all(...q.params)
    return { ids: selected.filter(row => row.count).map(row => row.id),
      unmarked: selected.filter(row => !row.count).map(row => row.pdf_name) }
  }
  const store = {
    root, storageVersion, list, catalogPage, addMany, addBatch, addBibliography, parse, updateCatalog, selected, select,
    preference, setPreference, session, purge, emptyTrash,
    importHistory: entries => commit({ type: 'history', entries }),
    history: (...args) => history(db, ...args),
    historicalTask: (owner, id) => transaction(db, () => historicalTask(db, owner, id)),
    artifacts: storageVersion >= 6 ? artifactStore(root, db, commit) : undefined,
    isSelected: (owner, id) => isSelected(db, owner, id),
    sessionOwners: () => transaction(db, () => sessionOwners(db)),
    sessionVersions(owners) {
      if (!Array.isArray(owners) || !owners.every(validId)) throw new Error('Invalid session ids')
      return transaction(db, () => sessionOwnerVersions(db, owners))
    },
    pruneSession: (owner, expected) => sessionEvent(owner, 'prune', {}, expected),
    importSession: (owner, value) => sessionEvent(owner, 'import', { value: legacySessions({ [owner]: value })[0].value }, 0),
    detach: (owner, ids, expected) => sessionEvent(owner, 'detach', { ids }, expected),
    attach: (owner, ids, collectionId) => sessionEvent(owner, 'attach', { collectionId, refs: ids.map(id => ({ id })) }),
    delivered(owner, delivered, deliveredUnavailable) {
      const { value } = legacySessions({ [owner]: { delivered, deliveredUnavailable } })[0]
      return sessionEvent(owner, 'delivery', { delivered: value.delivered, deliveredUnavailable: value.deliveredUnavailable })
    },
    parseTasks: storageVersion >= 5 ? parseTasks() : undefined,
    exportQueue: storageVersion >= 6 ? exportQueue({ db, journal, commit, validId }) : undefined,
    translations: storageVersion >= 6 ? translationTasks({ db, journal, commit, validId, transaction }) : undefined,
    translate: (id, deps) => translateInStore(store, id, deps),
    add: input => addMany([input])[0],
    assertEmpty() {
      if (libraryOf(db).version || db.prepare('SELECT 1 FROM sources LIMIT 1').get() ||
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name IN ('preferences','session_state','selections','purged','export_items','translation_runs')").get()) {
        throw new Error('Non-empty storage target')
      }
    },
    library: () => libraryOf(db),
    setLibrary: (library, expected = library.version ?? 0) => commit({ type: 'library', library, expected }),
    registerWorkingPdf: (id, expected) => commit({ type: 'pdf-working', id, expected }),
    revisePdf: (id, expected, digest) => commit({ type: 'pdf-revision', id, expected, digest, changeId: randomUUID() }),
    editableIds() {
      const dir = join(root, 'originals')
      if (!existsSync(dir) || relative(dir, realpathSync.native(dir))) return []
      return readdirSync(dir).filter(name => /^[a-f0-9]{64}\.pdf$/.test(name))
        .map(name => name.slice(0, 64)).filter(id => store.get(id)?.editablePdf)
    },
    get: id => unpack(db.prepare(rows + ' WHERE document_id=?').get(id)),
    tagged: key => db.prepare(rows + ' WHERE id IN (SELECT document_id FROM tags WHERE tag=?)').all(key).map(unpack),
    all: () => db.prepare(rows).all().map(unpack),
    contextDocuments(ids) {
      const results = new Map()
      if (!ids.length) return results
      const lookup = db.prepare(`SELECT document_id, pdf_name, trashed, pack, count, change_id
        FROM papers JOIN sources ON id=document_id WHERE document_id=?`)
      return transaction(db, () => {
        for (const id of ids) {
          const row = lookup.get(id)
          const pdfName = row?.pdf_name ?? id
          if (!row?.pack || row.trashed) results.set(id, { id, pdfName, unavailable: true })
          else results.set(id, { id, pdfName, markdownRevision: row.change_id, outline() {
            const pack = openPack(root, row.pack)
            try { return pack.read(row.count).outline } finally { pack.close() }
          } })
        }
        return results
      })
    },
    read: id => transaction(db, () => readDocument(db, root, id)),
    withReader: (id, visit) => transaction(db, () => withReader(db, root, id, visit)),
    markdownAssets(id) {
      const ref = db.prepare('SELECT pack,count FROM sources WHERE id=?').get(id)
      return ref?.pack ? readMarkdownAssets(root, ref) : null
    },
    block(id, ordinal) {
      const ref = refOf(db, id)
      if (ordinal >= ref.count) throw new RangeError('Bad block offset')
      const pack = openPack(root, ref.pack)
      try { return pack.read(ordinal) } finally { pack.close() }
    },
    image(id, name, expected) {
      const ref = refOf(db, id)
      if (expected !== undefined && ref.version !== expected) return null
      const resource = readAssets(root, ref).find(a => a.name === name)
      return resource ? { ...resource, bytes: checkBlob(root, resource.id, resource.format) } : null
    },
    savePosition(id, expected, { ratio, block }) {
      commit({ type: 'reading-position', id, expected, now: new Date().toISOString(), request: { action: 'progress', ratio, block } }, (_, event) => {
        const ref = refOf(db, id), prior = rowOf(db, id).item.progress
        if (ref.version !== expected) throw new Error('Storage version conflict')
        return prior && prior.ratio === ratio && prior.block === block ? null : event
      })
    },
    item(ids, request) {
      if (!Array.isArray(ids) || !ids.length) throw new Error('Missing document ids')
      return commit({ type: 'item', ids: [...new Set(ids)], request, now: new Date().toISOString() })
    },
    renamePaper,
    rename: (id, name, expected) => renamePaper(id, typedName(name), expected).version,
    edit: (id, expected, changes) => commit({ type: 'edit', id, expected, changes }),
    search: request => index().search(request, () => scope(request)),
    sync: () => index().sync(),
    rebuildIndex: () => index().sync(true),
    rebuildOutline,
    snapshot: (compact = false) => journal.snapshot(compact === true),
    verify(receipt) {
      journal.verify()
      return transaction(db, () => {
        let documents = 0
        verifyArtifacts(root, db)
        for (const { id } of stagedPdfs(db)) verifyPdf(root, id, receipt)
        for (const ref of db.prepare('SELECT * FROM sources').iterate()) {
          if (isBibliography(db, ref)) { documents++; continue }
          verifyPdf(root, ref.id, receipt)
          const digest = rowOf(db, ref.id).pdfDigest
          if (digest && digest !== ref.id) verifyPdf(root, digest, receipt)
          for (const asset of readSource(root, ref, true).assets) checkBlob(root, asset.id, asset.format)
          documents++
        }
        return { documents }
      })
    },
    close() { try { projection?.close() } finally { journal.close() } },
  }
  return store
}

function isBibliography(db, ref) {
  if (ref.pack !== '') return false
  if (ref.count !== 0 || rowOf(db, ref.id).kind !== 'bibliography') throw new Error('Missing document pack')
  return true
}

function beginOpen(path, initialize) {
  const root = ensureRoot(path)
  for (const name of ['db', 'blobs', 'packs', 'search.sqlite', 'storage-format']) {
    const file = join(root, name)
    if (existsSync(file) && relative(file, realpathSync.native(file))) throw new Error('Linked storage path')
  }
  const fresh = readdirSync(root).length === 0
  if (initialize && !fresh) throw new Error('Initialization requires a fresh storage root')
  // Keep the original write contract on reopen. Only a fresh root opts in.
  const format = fresh ? FORMAT : existsSync(marker(root)) && readFileSync(marker(root), 'utf8')
  if (!fresh && (!FORMATS.includes(format) || !existsSync(join(root, 'db', 'main.sqlite')))) {
    throw new Error('Not a complete storage-next library; use an empty root or explicit recovery')
  }
  const journal = openJournal(join(root, 'db'), schema)
  return { store: createStore(root, journal, format), fresh }
}

function activate(store, fresh, initialized, receipt) {
  if (initialized) {
    store.verify(receipt)
    store.sync()
  }
  if (fresh) writeFileSync(marker(store.root), FORMAT, { flag: 'wx', flush: true })
  return store
}

export function openStore(path, { initialize, requireCurrent = false } = {}) {
  // An activation typo must not create an empty library or open an older experimental format.
  if (requireCurrent) {
    const file = marker(path)
    if (!isAbsolute(path) || !existsSync(file) || !lstatSync(file).isFile() || relative(file, realpathSync.native(file)) ||
        readFileSync(file, 'utf8') !== FORMAT) throw new Error('Expected an initialized storage-next/7 library')
  }
  const { store, fresh } = beginOpen(path, initialize)
  try {
    if (initialize && initialize(store)?.then) throw new TypeError('Expected synchronous initialization')
    return activate(store, fresh, !!initialize)
  } catch (error) { store.close(); throw error }
}

// Maintenance only. Keep the marker absent through all asynchronous writes,
// verification and indexing. Nothing can open a partially initialized store.
export async function initializeStore(path, initialize, receipt) {
  if (typeof initialize !== 'function') throw new TypeError('Expected initializer')
  const { store, fresh } = beginOpen(path, true)
  try {
    const result = await initialize(store)
    if (receipt) receipts.set(receipt, new Map())
    activate(store, fresh, true, receipt)
    return result
  } finally { store.close() }
}

// Offline recovery does not require opening the damaged primary or its search projection.
export function restoreStore(source, target) {
  if (!isAbsolute(source) || !isAbsolute(target) || existsSync(target)) throw new Error('Expected fresh absolute recovery target')
  const root = ensureRoot(target)
  const journal = restoreJournal(join(source, 'db'), join(root, 'db'), schema)
  function copy(path) {
    const rel = relative(source, path)
    if (rel.startsWith('..') || isAbsolute(rel) || relative(path, realpathSync.native(path))) throw new Error('Invalid recovery path')
    const destination = join(root, rel)
    if (existsSync(destination)) return
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(path, destination, constants.COPYFILE_EXCL)
  }
  try {
    const artifacts = artifactRefs(journal.db)
    for (const { id } of artifacts) copy(blobPath(source, id, 'attachment'))
    for (const { id } of stagedPdfs(journal.db)) copy(blobPath(source, id, 'pdf'))
    for (const ref of journal.db.prepare('SELECT * FROM sources').iterate()) {
      if (isBibliography(journal.db, ref)) continue
      copy(blobPath(source, ref.id, 'pdf'))
      const digest = rowOf(journal.db, ref.id).pdfDigest
      if (digest && digest !== ref.id) copy(blobPath(source, digest, 'pdf'))
      copy(packPath(source, ref.pack))
      for (const asset of readAssets(root, ref)) copy(blobPath(source, asset.id, asset.format))
    }
    const store = createStore(root, journal)
    recoverPreviousFiles(source, store, artifacts)
    // A restored copy cannot inherit work running against the source directory.
    store.exportQueue.interruptAll()
    store.translations.recover(true)
    if (journal.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='parse_tasks'").get()) {
      for (const row of journal.db.prepare("SELECT task FROM parse_tasks WHERE status IN ('queued','running')").all()) {
        store.parseTasks.move(row.task, 'interrupted')
      }
    }
    store.verify()
    writeFileSync(marker(root), FORMAT, { flag: 'wx', flush: true })
    return store
  } catch (error) { journal.close(); throw error }
}
