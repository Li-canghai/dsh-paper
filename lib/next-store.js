import { createHash, randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { splitBlocks, withDocumentTitle } from './blocks.js'
import { normalizeItem, READ_STATUSES, SORT_MODES } from './library.js'
import { compile, collectionIdOf } from './library-catalog.js'
import { isSafeSegment } from './store-paths.js'
import { openJournal, restoreJournal } from './next-journal.js'
import { openPack, packPath, blobPath, publicationBatch, publishBlob } from './next-pack.js'
import { prepareDocument, prepareParse, readAssets, readSource, readerSource, checkBlob } from './next-document.js'
import { schema, libraryOf, refOf, transaction } from './next-state.js'
import { openProjection } from './next-projection.js'
import { translateInStore } from './next-translate.js'

const FORMATS = ['dsh-paper-next/1', 'dsh-paper-next/2', 'dsh-paper-next/3', 'dsh-paper-next/4', 'dsh-paper-next/5']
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
  // Never reuse a legacy absolute file location as the active PDF or Markdown.
  for (const key of ['pdfPath','markdownPath','outlinePath','contentPath','artifact','manifestPath']) delete metadata[key]
  const row = { ...metadata, id: ref.id, documentId: ref.id, pdfName, readable: ref.count > 0,
    available: true, item: normalizeItem(input.item) }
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
    const incoming = JSON.parse(edit.value)
    if (incoming.status !== 'failed' || !current.get(edit.block)?.zh) current.set(edit.block, incoming)
  }
  return { ...baseline, blocks: [...current.values()] }
}

function readDocument(db, root, id) {
  const found = db.prepare('SELECT value FROM papers WHERE document_id=?').get(id)
  if (!found) return null
  const ref = refOf(db, id)
  const source = readSource(root, ref)
  const blocks = titled(source.blocks ?? splitBlocks(source.content), JSON.parse(found.value))
  return { ...source, blocks, ...annotations(db, id), version: ref.version,
    translation: translated(db, id, source.translation) }
}

function withReader(db, root, id, visit) {
  const found = db.prepare('SELECT value FROM papers WHERE document_id=?').get(id)
  if (!found) return null
  const ref = refOf(db, id)
  const pack = openPack(root, ref.pack)
  try {
    const row = JSON.parse(found.value)
    const source = readerSource(pack, ref.count)
    const blocks = Object.freeze(titled(source.blocks, row))
    return visit({ row, blocks, version: ref.version, sourceChange: ref.change_id, outline: source.outline,
      get markdown() { return source.markdown },
      annotations: selected => annotations(db, id, selected),
      translation(selected) {
        const ids = new Set(selected.map(b => b.id))
        return translated(db, id, source.baseline(ids), ids)
      },
    })
  } finally { pack.close() }
}

function createStore(root, journal, format = FORMAT) {
  const storageVersion = FORMATS.indexOf(format) + 1
  const { db } = journal
  let projection
  const index = () => projection ??= openProjection(root, db)
  const rows = 'SELECT value,version FROM papers JOIN sources ON sources.id=papers.document_id'
  function unpack(row) {
    if (!row) return null
    const data = JSON.parse(row.value)
    return { ...data, version: row.version, pdfPath: blobPath(root, data.id, 'pdf') }
  }
  function commit(event) {
    try { return journal.commit({ format: 1, ...event }) } catch (error) {
      if (!event.task || error.code !== 'JOURNAL_COMMIT_PENDING') throw error
      // The exact task event is already durable. Catch up without resending the SDK request
      // or creating a second task. If recovery is still unavailable keep the original warning.
      try { journal.reconcile() } catch { throw error }
      return error.seq
    }
  }

  function parseTasks() {
    function available() {
      return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='parse_tasks'").get()
    }
    function move(task, status) { return commit({ type: 'parse-progress', task, status }) }
    function interruptDead(row) {
      if (row && ['queued', 'running'].includes(row.status) && row.pid !== process.pid) {
        try { process.kill(row.pid, 0) } catch (error) {
          // Unknown or denied is not evidence of a dead owner. Never resubmit automatically.
          if (error.code === 'ESRCH') {
            try { move(row.task, 'interrupted') } catch (failure) {
              if (failure.code === 'JOURNAL_COMMIT_PENDING' || active(row.document)?.task === row.task) throw failure
            }
            return get(row.task, row.owner)
          }
        }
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
    return { begin, get, move }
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
  function publish(docs, task) {
    const version = commit({ type: 'add', docs, task, changeId: randomUUID() })
    return docs.map(({ ref }) => ({ ...ref, version }))
  }
  async function parse(input, parser, { signal, outlineBudgetBytes, task } = {}) {
    if (task !== undefined && (storageVersion < 5 || !task)) throw new Error('Invalid host parse task')
    if (storageVersion < 4) throw new Error('Parsing requires storage-next/4')
    if (typeof parser !== 'function') throw new TypeError('Expected parse provider')
    signal?.throwIfAborted()
    const { expected } = input
    const fresh = input.pdf !== undefined
    const pdfName = fresh ? fileName(input.pdfName) : undefined
    if (fresh && (!Buffer.isBuffer(input.pdf) || !input.pdf.length)) throw new Error('Missing PDF bytes')
    const pdf = fresh ? Buffer.from(input.pdf) : checkBlob(root, input.id, 'pdf')
    const id = fresh ? createHash('sha256').update(pdf).digest('hex') : input.id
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
    if (fresh && task) publishBlob(root, pdf, 'pdf', undefined, id)
    const result = await parser({ id, pdf: Buffer.from(pdf), pdfName: pdfName ?? found.pdfName, signal })
    signal?.throwIfAborted()
    const previous = fresh ? undefined : transaction(db, () => {
      const ref = refOf(db, id)
      if (ref.version !== expected) throw new Error('Storage version conflict; reload before publishing')
      const source = readSource(root, ref)
      return { ...source, blocks: source.blocks ?? splitBlocks(source.content), ...annotations(db, id),
        editedIds: db.prepare('SELECT block FROM translation_edits WHERE id=?').all(id).map(row => row.block) }
    })
    const { ref, ...report } = prepareParse(root, id, result, previous, outlineBudgetBytes)
    let version
    if (fresh) {
      if (!task) publishBlob(root, pdf, 'pdf', undefined, id)
      version = publish([preparedRow({ metadata: input.metadata, item: input.item }, pdfName, ref)], task)[0].version
    } else {
      version = commit({ type: 'reparse', ...ref, expected, task, changeId: randomUUID() })
    }
    return { ...ref, version, ...report }
  }

  function list(request = {}) {
    return transaction(db, () => {
      const library = libraryOf(db)
      const order = SORT_MODES.includes(request.order) ? request.order : library.sort
      const q = filter({ ...request, order }, library)
      const offset = Math.max(0, Math.floor(request.offset || 0))
      const limit = Math.max(1, Math.min(400, Math.floor(request.limit || 20)))
      const total = db.prepare('SELECT COUNT(*) AS n FROM papers WHERE ' + q.where).get(...q.params).n
      // Page on the covering catalog key first: avoid a version lookup for each skipped row.
      const items = db.prepare(`SELECT value,(SELECT version FROM sources WHERE id=document_id) AS version
        FROM papers WHERE ${q.where} ORDER BY ${q.order} LIMIT ? OFFSET ?`)
        .all(...q.params, limit, offset).map(unpack)
      return { items, total, offset, limit, order, library, paged: true }
    })
  }
  function scope(request) {
    const explicit = request.documentIds?.length ? request.documentIds : undefined
    const filtered = !!(request.status || request.tags?.length || typeof request.trashed === 'boolean')
    if (!explicit && !filtered && !request.collection) {
      return { ids: undefined, unmarked: db.prepare('SELECT pdf_name FROM sources JOIN papers ON document_id=id WHERE count=0').all().map(row => row.pdf_name) }
    }
    const q = filter({ documentIds: explicit, tags: request.tags, status: request.status,
      trashed: request.trashed, includeTrashed: !filtered, collection: request.collection }, libraryOf(db))
    const selected = db.prepare(`SELECT id,pdf_name,count FROM sources JOIN papers ON document_id=id WHERE ${q.where}`).all(...q.params)
    return { ids: selected.filter(row => row.count).map(row => row.id),
      unmarked: selected.filter(row => !row.count).map(row => row.pdf_name) }
  }
  const store = {
    root, list, addMany, addBatch, parse,
    parseTasks: storageVersion >= 5 ? parseTasks() : undefined,
    translate: (id, deps) => translateInStore(store, id, deps),
    add: input => addMany([input])[0],
    assertEmpty() {
      if (libraryOf(db).version || db.prepare('SELECT 1 FROM sources LIMIT 1').get()) throw new Error('Non-empty storage target')
    },
    library: () => libraryOf(db),
    setLibrary: (library, expected = library.version ?? 0) => commit({ type: 'library', library, expected }),
    get: id => unpack(db.prepare(rows + ' WHERE document_id=?').get(id)),
    all: () => db.prepare(rows).all().map(unpack),
    read: id => transaction(db, () => readDocument(db, root, id)),
    withReader: (id, visit) => transaction(db, () => withReader(db, root, id, visit)),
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
    item(ids, request) {
      if (!Array.isArray(ids) || !ids.length) throw new Error('Missing document ids')
      return commit({ type: 'item', ids: [...new Set(ids)], request, now: new Date().toISOString() })
    },
    rename: (id, name, expected) => commit({ type: 'rename', id, pdfName: fileName(name), expected, changeId: randomUUID() }),
    edit: (id, expected, changes) => commit({ type: 'edit', id, expected, changes }),
    search: request => index().search(request, () => scope(request)),
    sync: () => index().sync(),
    snapshot: () => journal.snapshot(),
    verify() {
      journal.verify()
      return transaction(db, () => {
        let documents = 0
        for (const ref of db.prepare('SELECT * FROM sources').iterate()) {
          checkBlob(root, ref.id, 'pdf')
          const pack = openPack(root, ref.pack)
          try { for (let i = 0; i < ref.count; i++) pack.read(i) } finally { pack.close() }
          for (const asset of readSource(root, ref).assets) checkBlob(root, asset.id, asset.format)
          documents++
        }
        return { documents }
      })
    },
    close() { try { projection?.close() } finally { journal.close() } },
  }
  return store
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

function activate(store, fresh, initialized) {
  if (initialized) {
    store.verify()
    store.sync()
  }
  if (fresh) writeFileSync(marker(store.root), FORMAT, { flag: 'wx', flush: true })
  return store
}

export function openStore(path, { initialize } = {}) {
  const { store, fresh } = beginOpen(path, initialize)
  try {
    if (initialize && initialize(store)?.then) throw new TypeError('Expected synchronous initialization')
    return activate(store, fresh, !!initialize)
  } catch (error) { store.close(); throw error }
}

// Maintenance only. Keep the marker absent through all asynchronous writes,
// verification and indexing. Nothing can open a partially initialized store.
export async function initializeStore(path, initialize) {
  if (typeof initialize !== 'function') throw new TypeError('Expected initializer')
  const { store, fresh } = beginOpen(path, true)
  try {
    const result = await initialize(store)
    activate(store, fresh, true)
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
    for (const ref of journal.db.prepare('SELECT * FROM sources').iterate()) {
      copy(blobPath(source, ref.id, 'pdf'))
      copy(packPath(source, ref.pack))
      for (const asset of readSource(source, ref).assets) copy(blobPath(source, asset.id, asset.format))
    }
    const store = createStore(root, journal)
    // A restored copy cannot inherit work running against the source directory.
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
