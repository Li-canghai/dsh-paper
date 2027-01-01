// Offline only: import an explicit D127/D128 runtime into a separate, freshly opened store.
import { hashFile } from './next-pack.js'
import { importedPdf } from './next-document.js'
import { lstatSync, mkdirSync, statfsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { historyRows } from './next-history.js'
import { isPlainObject } from './json-store.js'
import { ITEM_SCHEMA_VERSION, LIBRARY_SCHEMA_VERSION, libraryPathOf, normalizeItem, normalizeLibrary } from './library.js'
import { imageNames } from './next-parse.js'
import { addressKey } from './next-address.js'
import { legacySessions, legacyPreferences, preferenceValue } from './paper-preferences.js'
import { isSafeSegment, libraryAssetsRoot, MANIFEST_SUFFIX, storePathsOf } from './store-paths.js'
import { STYLE_FILE, EXPORT_FILE } from './next-artifacts.js'
import { createCitationStyles, describeStyle } from './citation-styles.js'

const ID = /^[0-9a-f]{64}$/
const IMAGE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|svg|avif)$/i
const LEGACY_SIDECAR_SUFFIXES = [
  '.dsh-paper.json', '.translation.json', '.reader.json', '.discussion.json', '.item.json',
  '.outline.md', '.content.json', '.tex-analysis.json', '.md', '.pdf',
]
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function check(ok, message) {
  if (!ok) throw new Error(`Legacy import: ${message}`)
}

function directory(path) {
  check(isAbsolute(path) && resolve(path) !== dirname(resolve(path)), 'expected an absolute, non-root directory')
  for (let p = resolve(path); p !== dirname(p); p = dirname(p)) {
    check(lstatSync(p).isDirectory(), `linked or invalid directory: ${p}`)
  }
  const canonical = realpathSync.native(path)
  check(relative(resolve(path), canonical) === '', 'linked directory')
  return canonical
}

// Only activation can opt into a reserved direct child. The legacy inventory reads
// fixed root entries (library, archive, exports, ...), never the new store subtree.
export function managedStorePath(root, number) {
  return join(root, number === 1 ? 'storage-next' : 'storage-next-' + number)
}

export function isManagedStore(root, path) {
  const name = relative(root, path)
  return /^storage-next(?:-(?:[2-9]|[1-9]\d+))?$/.test(name)
}

function inside(root, path) {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

// Writers replace files by rename. Remember both directory membership and file identities
// through preflight and publication. This detects drift, not a substitute for stopping writers.
function sourceSnapshot(root) {
  const seen = new Map()
  let inputBytes = 0
  const device = lstatSync(root, { bigint: true }).dev
  function track(path, dir) {
    const s = lstatSync(path, { bigint: true })
    dir ??= s.isDirectory()
    // Windows junctions can appear as ordinary directories under the host filesystem facade.
    check(s.dev === device && (dir ? s.isDirectory() : s.isFile() && s.nlink === 1n) &&
      realpathSync.native(path) === path, `link or unexpected file type: ${path}`)
    const signature = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    if (seen.has(path)) check(seen.get(path) === signature, `source changed: ${path}`)
    else {
      seen.set(path, signature)
      if (!dir) inputBytes += Number(s.size)
    }
    return Number(s.size)
  }
  function names(path) {
    track(path, true)
    return readdirSync(path)
  }
  function bytes(path) {
    track(path, false)
    return readFileSync(path)
  }
  function text(path) {
    const data = bytes(path)
    try { return utf8.decode(data) } catch { throw new Error(`Invalid UTF-8: ${path}`) }
  }
  function json(path) {
    const raw = text(path)
    let value
    try { value = JSON.parse(raw) } catch { throw new Error(`Invalid JSON: ${path}`) }
    // JSON.parse alone silently keeps only the last occurrence, including escaped keys.
    const stack = []
    for (const [token, colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
      if (token === '{') stack.push(new Set())
      else if (token === '}') stack.pop()
      else if (colon) {
        const key = JSON.parse(token.slice(0, -colon.length))
        check(!stack.at(-1).has(key), `duplicate JSON key: ${path}`)
        stack.at(-1).add(key)
      } else if (/^[-0-9]/.test(token)) {
        const number = Number(token)
        check(Number.isFinite(number) && (!Number.isInteger(number) || Number.isSafeInteger(number)),
          `unsupported number: ${path}`)
      }
    }
    return value
  }
  function verify() {
    for (const path of seen.keys()) track(path)
  }
  const entries = names(root)
  for (const name of entries) {
    const canonical = name.toLowerCase()
    if (['state.json', 'tasks.json', 'parse-export.json', 'usage.json', 'trash-log.json', 'glossary.json', 'mineru.json', 'exports', 'csl', 'archive', 'library', basename(libraryPathOf(root))].includes(canonical)) {
      check(name === canonical, `ambiguous legacy root entry: ${name}`)
    }
  }
  check(!entries.some(name => /\.lock(?:\.guard)?$|\.tmp$/.test(name)), 'legacy writes pending; stop writers first')
  return { root, entries, names, file: path => track(path, false), bytes, text, json, verify, get inputBytes() { return inputBytes } }
}

function envelope(value, versions, label) {
  check(isPlainObject(value) && versions.includes(value.schemaVersion), `invalid ${label} or unsupported schemaVersion`)
  return value
}

// The destination normalizes these objects. Reject every supplied field that it would drop or alter.
function lossless(value, normalized, label) {
  for (const key of Object.keys(value)) {
    check(Object.hasOwn(normalized, key) && isDeepStrictEqual(value[key], normalized[key]), `unsupported or lossy ${label} field: ${key}`)
  }
  return normalized
}

function bibliographyRecord(source, records, hasFolder) {
  const [record] = records
  check(records.every(r => isDeepStrictEqual(r, record)), 'conflicting bibliography records')
  check(!record.pdfPath && !record.artifact && !record.markdownPath && !record.item &&
    !['version','readable','available','documentId'].some(key => Object.hasOwn(record, key)) &&
    isSafeSegment(record.pdfName), 'invalid bibliography record')
  const paths = storePathsOf(source.root, record)
  check(paths, 'invalid bibliography stem')
  const files = hasFolder ? source.names(paths.dir) : []
  check(files.every(name => name === basename(paths.item)), 'unsupported bibliography assets')
  const item = files.length ? envelope(source.json(paths.item), [ITEM_SCHEMA_VERSION], 'item') : {}
  return { ...record, item: lossless(item, normalizeItem(item), 'item') }
}

// Track names and identities during preflight, then publish one object at a time.
function legacyFiles(source, selected) {
  const { root, entries, names, text, file } = source
  const files = [], styles = new Set()
  if (entries.includes('csl')) {
    const dir = join(root, 'csl')
    for (const sub of names(dir)) {
      check(sub === 'styles', 'unexpected CSL directory')
      const folder = join(dir, sub)
      for (const name of names(folder)) {
        check(STYLE_FILE.test(name), 'unknown CSL file')
        const path = join(folder, name)
        check(file(path) <= 2 * 1024 * 1024, 'oversize CSL file')
        const style = describeStyle(text(path))
        check(name === style.key + '.csl', 'mismatched CSL identity')
        styles.add(style.key)
        files.push({ name, path })
      }
    }
  }
  if (selected?.startsWith('custom-')) check(styles.has(selected), 'missing selected CSL style')
  if (entries.includes('exports')) {
    const dir = join(root, 'exports')
    for (const name of names(dir)) {
      check(EXPORT_FILE.test(name), 'unknown export file')
      const path = join(dir, name)
      file(path)
      files.push({ name, path })
    }
  }
  return { files, styles: styles.size }
}

function inventory(source, includeSessions) {
  const { root, entries, names, json } = source
  const docs = new Map()
  function register(id, record) {
    check(ID.test(id) && record?.id === id && (record.artifact?.kind === 'sidecar' || record.kind === 'bibliography'),
      `invalid or unsupported document record: ${id}`)
    if (!docs.has(id)) docs.set(id, [])
    docs.get(id).push(record)
  }
  const preferences = new Map()
  if (entries.includes('glossary.json')) preferences.set('glossary', preferenceValue('glossary', json(join(root, 'glossary.json'))))
  let sessions = []
  if (entries.includes('state.json')) {
    const state = json(join(root, 'state.json'))
    check(state?.version === 3 && isPlainObject(state.documents), 'expected state.json version 3 with documents')
    check(isPlainObject(state.purgeTombstones ?? {}) && !Object.keys(state.purgeTombstones ?? {}).length, 'pending purge')
    if (Object.hasOwn(state, 'settings')) {
      const { settings, citation } = legacyPreferences(state.settings)
      preferences.set('settings', settings)
      if (Object.keys(citation).length) preferences.set('citation', citation)
    }
    if (includeSessions && Object.hasOwn(state, 'selections')) sessions = legacySessions(state.selections)
    for (const [id, record] of Object.entries(state.documents)) register(id, record)
  }
  if (entries.includes('archive')) {
    const archive = join(root, 'archive')
    for (const prefix of names(archive)) {
      check(/^[0-9a-f]{2}$/.test(prefix), `invalid archive shard: ${prefix}`)
      for (const file of names(join(archive, prefix))) {
        const id = file.slice(0, -5)
        check(ID.test(id) && id.startsWith(prefix) && file === `${id}.json`, `invalid or duplicate archive entry: ${file}`)
        register(id, json(join(archive, prefix, file)))
      }
    }
  }
  const assets = libraryAssetsRoot(root)
  const ids = new Set(entries.includes(basename(assets)) ? names(assets) : [])
  for (const id of ids) check(docs.has(id), `orphan asset directory: ${id}`)
  const bibliography = []
  for (const [id, records] of docs) {
    if (records.some(row => row.kind === 'bibliography')) bibliography.push(bibliographyRecord(source, records, ids.has(id)))
    else check(ids.has(id), `missing assets: ${id}`)
  }
  check(entries.includes('state.json') || entries.includes('archive'), 'no state or archive inventory')

  const path = libraryPathOf(root)
  let library
  if (entries.includes(basename(path))) {
    const raw = envelope(json(path), [1, LIBRARY_SCHEMA_VERSION], 'library')
    library = lossless({ ...raw, schemaVersion: LIBRARY_SCHEMA_VERSION }, normalizeLibrary(raw), 'library')
    for (const row of library.collections) {
      check(new Set(row.documentIds).size === row.documentIds.length, 'duplicate collection member')
      for (const id of row.documentIds) check(docs.has(id), `orphan collection member: ${id}`)
    }
    for (const [rows, key] of [[library.savedSearches, 'id'], [library.tagColors, 'tag']]) {
      check(new Set(rows.map(row => row[key])).size === rows.length, `duplicate library ${key}`)
    }
  }
  for (const { value } of sessions) {
    for (const id of value.documentIds) check(docs.has(id), 'orphan session attachment')
  }
  for (const row of bibliography) docs.delete(row.id)
  return { docs, library, bibliography, preferences, sessions }
}

// Use only validated directory entries for reads, never a path from state or a manifest.
function readImages(source, paths, files, markdown, content) {
  const { dir: paperDir, ...sidecarPaths } = paths
  const sidecars = new Set(Object.values(sidecarPaths).map(path => basename(path)))
  const images = new Map()
  const archived = []
  const missingImages = []
  const oldStems = new Map()
  const activeStem = basename(paths.manifest).slice(0, -MANIFEST_SUFFIX.length)
  function legacySidecar(name) {
    for (const suffix of LEGACY_SIDECAR_SUFFIXES) {
      if (name.length > suffix.length && name.endsWith(suffix)) return { suffix, stem: name.slice(0, -suffix.length) }
    }
  }
  function archive(name, path) {
    source.bytes(path)
    archived.push({ name, path })
  }
  function walk(dir, names, prefix = '') {
    for (const name of names) {
      if (!prefix && sidecars.has(name)) continue
      const key = prefix + name
      check(isSafeSegment(name) && !name.includes(':'), `unsafe asset: ${key}`)
      const path = join(dir, name)
      if (lstatSync(path).isDirectory()) {
        walk(path, source.names(path), `${key}/`)
      } else {
        if (prefix || IMAGE.test(name)) {
          check(IMAGE.test(name), `multiple stems or unsupported asset: ${key}`)
          images.set(key, source.bytes(path))
          continue
        }
        const part = legacySidecar(name)
        check(part, `multiple stems or unsupported asset: ${key}`)
        if (part.suffix === '.tex-analysis.json') { archive(name, path); continue }
        const group = oldStems.get(part.stem) ?? new Map()
        group.set(part.suffix, { name, path })
        oldStems.set(part.stem, group)
      }
    }
  }
  walk(paperDir, files)
  for (const [stem, group] of oldStems) {
    if (stem === activeStem || !group.has('.md') || !group.has('.pdf')) {
      check(false, `multiple stems or unsupported asset: ${group.values().next().value.name}`)
    }
    for (const { name, path } of group.values()) archive(name, path)
  }
  for (const name of imageNames(markdown, content)) {
    if (images.has(name)) continue
    check(!name.startsWith('/') && !name.includes(':') && !name.split('/').some(part => !part || part === '.' || part === '..'),
      `unsafe image: ${name}`)
    missingImages.push(name)
  }
  return { images: [...images].map(([name, bytes]) => ({ name, bytes })), archived, missingImages }
}

function metadataOf(manifest, paths, records) {
  check(isPlainObject(manifest.metadata), 'missing or malformed manifest metadata')
  const metadata = { ...manifest.metadata }
  const reserved = ['id', 'documentId', 'pdfName', 'pdfPath', 'artifact', 'manifestPath', 'markdownPath',
    'legacyMarkdownKeys', 'contentPath', 'outlinePath', 'version', 'item', 'available', 'readable']
  check(!reserved.some(key => Object.hasOwn(metadata, key)), 'unsupported metadata field conflicts with store')
  for (const record of records) {
    const { id, pdfName, pdfPath, artifact, hidden, outlineText, ...extra } = record
    check(pdfName === undefined || pdfName === manifest.pdfNameAtParse, `conflicting PDF name: ${id}`)
    check(typeof pdfPath === 'string' && win32.basename(pdfPath) === basename(paths.pdf), `conflicting PDF locator: ${id}`)
    check(win32.basename(win32.dirname(pdfPath)) === id && artifact.base === 'pdf-directory', `unsupported PDF location: ${id}`)
    for (const label of ['markdown', 'outline', 'manifest', 'content']) {
      const expected = label === 'content' && !manifest.files.content ? undefined : basename(paths[label])
      check(artifact[`${label}Path`] === expected, `conflicting ${label} locator: ${id}`)
    }
    for (const [key, value] of Object.entries(extra)) {
      check(!reserved.includes(key) && key !== '__proto__', `unsupported document field: ${key}`)
      if (Object.hasOwn(metadata, key)) {
        if (key === 'bibliography' && isPlainObject(value) && isPlainObject(metadata[key])) {
          lossless(value, metadata[key], key)
        } else check(isDeepStrictEqual(metadata[key], value), `conflicting metadata: ${key}`)
      } else metadata[key] = value
    }
  }
  for (const key of ['title', 'year', 'abstract', 'abstractTranslation']) {
    check(metadata[key] === undefined || typeof metadata[key] === 'string', `invalid metadata: ${key}`)
  }
  check(metadata.authors === undefined || Array.isArray(metadata.authors) && metadata.authors.every(a => typeof a === 'string'), 'invalid authors')
  for (const key of ['bibliography', 'metadataSources', 'csl', 'keptMetadata']) {
    check(metadata[key] === undefined || isPlainObject(metadata[key]), `invalid metadata: ${key}`)
  }
  return metadata
}

function readPaper(source, id, records, preflight) {
  const dir = join(libraryAssetsRoot(source.root), id)
  const files = source.names(dir)
  const manifests = files.filter(name => name.endsWith(MANIFEST_SUFFIX))
  check(manifests.length === 1, 'missing or multiple manifests')
  const manifest = envelope(source.json(join(dir, manifests[0])), [1, 2], 'manifest')
  const supported = ['documentId', 'pdfNameAtParse', 'files', 'metadata', 'schemaVersion', 'updatedAt']
  check(Object.keys(manifest).every(key => supported.includes(key)), 'unsupported manifest field')
  const pdfName = manifest.pdfNameAtParse
  check(manifest.documentId === id && isSafeSegment(pdfName) && /^.+\.pdf$/i.test(pdfName) && !pdfName.includes(':'), 'invalid manifest identity')
  const paths = storePathsOf(source.root, { id, pdfName })
  check(paths && basename(paths.manifest) === manifests[0], 'multiple stems or mismatched manifest')
  const has = key => files.includes(basename(paths[key]))
  for (const key of ['pdf', 'markdown', 'outline']) check(has(key), `missing ${key}`)
  const expected = { markdown: basename(paths.markdown), outline: basename(paths.outline) }
  if (has('content')) expected.content = basename(paths.content)
  check(isDeepStrictEqual(expected, manifest.files), 'missing, orphan or mismatched manifest files')
  const metadata = metadataOf(manifest, paths, records)
  const length = source.file(paths.pdf)
  if (preflight) {
    // The source snapshot still guards every subsequent use. The publication
    // pass hashes the bytes again while writing the immutable destination.
    const prefix = Buffer.alloc(Math.min(1024, length))
    let used = 0
    const actual = hashFile(paths.pdf, chunk => {
      if (used < prefix.length) used += chunk.copy(prefix, used)
    })
    check(actual === id, 'PDF SHA-256 mismatch')
    check(prefix.includes('%PDF-'), 'missing PDF signature')
    source.file(paths.pdf)
  }
  check(metadata.pdfSize === undefined || metadata.pdfSize === length, 'PDF size mismatch')
  const pdf = importedPdf(paths.pdf, length)
  const markdown = source.text(paths.markdown)
  check(markdown.trim(), 'empty markdown')
  const outline = source.text(paths.outline)
  const content = has('content') ? source.json(paths.content) : []
  check(Array.isArray(content), 'invalid content array')
  const { images, archived, missingImages } = readImages(source, paths, files, markdown, content)
  const item = has('item') ? envelope(source.json(paths.item), [ITEM_SCHEMA_VERSION], 'item') : {}
  const normalized = lossless(item, normalizeItem(item), 'item')

  function entries(key, field) {
    if (!has(key)) return { [field]: [] }
    const raw = envelope(source.json(paths[key]), [1], key)
    if (key !== 'translation') lossless(raw, { schemaVersion: 1, [field]: raw[field] }, key)
    check(Array.isArray(raw[field]), `invalid ${field}`)
    const ids = new Set()
    for (const row of raw[field]) {
      check(typeof row?.id === 'string' && row.id.trim() && !ids.has(row.id), `invalid or duplicate ${field} id`)
      ids.add(row.id)
    }
    return raw
  }
  const { marks } = entries('reader', 'marks')
  const { threads } = entries('discussion', 'threads')
  const translation = entries('translation', 'blocks')
  const legacyKeys = new Set([addressKey(paths.markdown)])
  for (const { pdfPath } of records) {
    if (win32.isAbsolute(pdfPath)) legacyKeys.add(addressKey(win32.join(win32.dirname(pdfPath), basename(paths.markdown))))
  }
  return { id, pdfName, pdf, markdown, outline, content, metadata, item: normalized, marks, threads, translation, images, archived, missingImages,
    legacyMarkdownKeys: [...legacyKeys] }
}

// Estimate additional space on the destination volume. PDFs are already unique by
// digest; reserve headroom for sidecars, the two SQLite stores, FTS and staging.
function capacity(target, inputBytes, pdfBytes, documents) {
  const { bavail, bsize } = statfsSync(target, { bigint: true })
  const availableBytes = Number(bavail * bsize)
  const reserveBytes = 64 * 1024 * 1024 + documents * 16384
  const estimatedBytes = pdfBytes + 3 * (inputBytes - pdfBytes) + reserveBytes
  check(Number.isSafeInteger(estimatedBytes) && estimatedBytes > 0 && bsize > 0n, 'invalid capacity estimate')
  const mib = bytes => Math.ceil(bytes / 1048576)
  check(availableBytes >= estimatedBytes, `目标磁盘空间不足：估计需新增 ${mib(estimatedBytes)} MiB，当前可用 ${Math.floor(availableBytes / 1048576)} MiB。旧库不会删除。`)
  return { inputBytes, pdfBytes, estimatedBytes, availableBytes }
}

/**
 * Copy validated preferences with the library. Only an in-place runtime activation opts
 * into session identities. Never access credentials, repair or write to the source.
 * Preflight the entire inventory before committing any rows, without retaining its PDFs.
 * A destination I/O failure can leave a partial store; do not activate or reuse it.
 */
function prepareImport(sourceRoot, store, maxDocs, { includeSessions = false, managed = false } = {}) {
  const root = directory(sourceRoot)
  const target = directory(store.root)
  check(managed ? isManagedStore(root, target) : !inside(root, target) && !inside(target, root), 'source and destination overlap')
  store.assertEmpty()
  const source = sourceSnapshot(root)
  const { docs, library, bibliography, preferences, sessions } = inventory(source, includeSessions)
  const history = []
  if (includeSessions) {
    if (source.entries.includes('state.json')) history.push(...historyRows('jobs', source.json(join(root,'state.json')).jobs ?? {}))
    for (const file of ['tasks.json','parse-export.json','usage.json','trash-log.json']) {
      if (!source.entries.includes(file)) continue
      const records = historyRows(file, source.json(join(root,file)))
      if (file === 'usage.json') records.sort((a,b) => String(a.value.at).localeCompare(String(b.value.at)))
      for (const record of records) history.push(record)
    }
  }
  const { files, styles } = legacyFiles(source, preferences.get('citation')?.citationStyle)
  check(!files.length || store.artifacts, 'exports require storage-next/6')
  check(!(preferences.size || sessions.length) || store.storageVersion >= 6, 'preferences require storage-next/6')
  check(!bibliography.length || store.storageVersion >= 6, 'bibliography requires storage-next/6')
  const report = { documents: 0, marks: 0, threads: 0, translations: 0, images: 0, emptyMetadata: 0,
    archived: 0,
    missingImages: 0,
    collections: library?.collections.length ?? 0, library: !!library,
    styles, exports: files.length - styles, citation: preferences.has('citation'),
    settings: preferences.has('settings'), glossaryEntries: preferences.get('glossary')?.entries.length ?? 0, sessions: sessions.length,
    ...(history.length && { history: history.length }),
    excluded: [...(!includeSessions ? ['jobs','selections','usage','trash-log'] : []), 'credentials', 'caches'] }
  function load(id, records, preflight) {
    try { return readPaper(source, id, records, preflight) } catch (error) {
      throw new Error(`Legacy document ${id}: ${error.message}`, { cause: error })
    }
  }
  // Measure actual source bytes during the existing preflight. Bound by input size
  // and count, not an estimate of JS heap. A single oversize document stands alone.
  const sizes = new Map()
  let pdfBytes = 0
  for (const [id, records] of docs) {
    const start = source.inputBytes
    pdfBytes += load(id, records, true).pdf.length
    sizes.set(id, source.inputBytes - start)
  }
  report.capacity = capacity(target, source.inputBytes, pdfBytes, docs.size + bibliography.length)
  source.verify()
  store.assertEmpty()
  function* batches() {
    let batch = [], size = 0
    for (const [id, records] of docs) {
      if (batch.length && (batch.length >= maxDocs || size + sizes.get(id) > 16 * 1024 * 1024)) {
        yield batch
        batch = []
        size = 0
      }
      batch.push(load(id, records))
      size += sizes.get(id)
    }
    if (batch.length) yield batch
  }
  function acknowledge(batch) {
    for (const doc of batch) {
      if (doc.archived.length || doc.missingImages.length) {
        const dir = join(target, 'legacy-archive', doc.id)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const info = lstatSync(dir)
        check(info.isDirectory() && !info.isSymbolicLink() && realpathSync.native(dir) === dir, 'unsafe legacy archive directory')
        for (const file of doc.archived) {
          const dest = join(dir, file.name)
          check(isSafeSegment(file.name) && !file.name.includes(':') && inside(dir, dest), 'unsafe legacy archive file')
          writeFileSync(dest, source.bytes(file.path), { flag: 'wx' })
          report.archived++
        }
        if (doc.missingImages.length) {
          writeFileSync(join(dir, 'missing-images.json'), JSON.stringify(doc.missingImages, null, 2) + '\n', { flag: 'wx' })
          report.missingImages += doc.missingImages.length
        }
      }
      report.documents++
      report.marks += doc.marks.length
      report.threads += doc.threads.length
      report.translations += doc.translation.blocks.length
      report.images += doc.images.length
      if (!Object.keys(doc.metadata).length) report.emptyMetadata++
    }
  }
  function finish() {
    for (const record of bibliography) { store.addBibliography(record); report.documents++ }
    report.bibliographyOnly = bibliography.length
    if (library) store.setLibrary(library)
    // Small events keep the recovery log independent of export sizes.
    for (let i = 0; i < files.length; i += 128) {
      store.artifacts.importBatch(files.slice(i, i + 128), source.file)
    }
    for (const [name, value] of preferences) {
      store.setPreference(name, value, 0)
      check(isDeepStrictEqual(store.preference(name).value, value), 'preference mismatch')
    }
    for (const { owner, value } of sessions) {
      store.importSession(owner, value)
      check(isDeepStrictEqual(store.session(owner).value, value), 'session mismatch')
    }
    for (let i = 0; i < history.length; i += 128) store.importHistory(history.slice(i, i + 128))
    source.verify()
    check(store.list({ limit: 1, includeTrashed: true }).total === docs.size + bibliography.length, 'destination count mismatch')
    return report
  }
  function incomplete(error) {
    throw new Error(`Legacy import incomplete (${report.documents}/${docs.size + bibliography.length} acknowledged); do not reuse target: ${error.message}`, { cause: error })
  }
  return { batches, acknowledge, finish, verify: source.verify, incomplete }
}

// Preserve the synchronous low-level API for callers requiring one event per paper.
export function importLegacy(sourceRoot, store) {
  const plan = prepareImport(sourceRoot, store, 1)
  try {
    for (const batch of plan.batches()) {
      store.add(batch[0])
      plan.acknowledge(batch)
    }
    return plan.finish()
  } catch (error) { plan.incomplete(error) }
}

export async function importLegacyBatched(sourceRoot, store, options = {}) {
  const plan = prepareImport(sourceRoot, store, 32, options)
  try {
    for (const batch of plan.batches()) {
      await store.addBatch(batch)
      plan.acknowledge(batch)
    }
    const result = plan.finish()
    if (result.styles || result.citation) {
      const styles = createCitationStyles({ root: store.root, styleFiles: store.artifacts,
        snapshot: () => ({ settings: store.preference('citation').value }) })
      await styles.validateInstalled()
      plan.verify()
    }
    return result
  } catch (error) { plan.incomplete(error) }
}
