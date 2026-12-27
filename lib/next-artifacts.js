import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { citationPreferences, describeStyle } from './citation-styles.js'
import { blobPath, publishBlob, publishAttachment, verifyBlob } from './next-pack.js'
import { checkBlob } from './next-document.js'
import { hasPurges, preferenceOf } from './next-state.js'

export const STYLE_FILE = /^custom-[a-f0-9]{24}\.csl$/
export const EXPORT_FILE = /^[a-f0-9]{64}\.(?:bib|ris|json|txt|notes\.md|html)$/

function key(name) {
  if (typeof name !== 'string' || !(STYLE_FILE.test(name) || EXPORT_FILE.test(name))) throw new Error('Invalid attachment name')
  return 'file:' + name
}

// Store only the immutable object digest in the journal. GLOB uses the primary key prefix,
// so opening the style menu never enumerates the paper or download collection.
export function artifactRefs(db, stylesOnly = false) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='preferences'").get()) return []
  return db.prepare('SELECT name, body FROM preferences WHERE name GLOB ? ORDER BY name')
    .all(stylesOnly ? 'file:custom-*' : 'file:*').map(row => {
      const name = row.name.slice(5)
      key(name)
      return { name, id: JSON.parse(row.body) }
    })
}

// Early v6 builds wrote unmanaged sidecars. Journal entries always win over those files.
// Admit only the original, fixed layouts; never resolve a name obtained from an export body.
function previousPath(root, parts, directory = false) {
  let path = root
  for (const [i, part] of parts.entries()) {
    path = join(path, part)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return undefined
    const folder = directory || i < parts.length - 1
    if ((folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) || relative(path, realpathSync.native(path))) {
      throw new Error('Invalid earlier storage attachment')
    }
  }
  return path
}

export function previousCitation(root) {
  const path = previousPath(root, ['bibliography-style.json'])
  if (!path) return {}
  const data = JSON.parse(readFileSync(path, 'utf8'))
  if (!data?.settings || Object.keys(data).length !== 1) throw new Error('书目样式设置文件损坏，已停止读取')
  return citationPreferences(data.settings)
}

function previousNames(root, styles) {
  const path = previousPath(root, styles ? ['csl', 'styles'] : ['exports'], true)
  return path ? readdirSync(path).filter(name => (styles ? STYLE_FILE : EXPORT_FILE).test(name)) : []
}

function previousFile(root, name) {
  const path = previousPath(root, STYLE_FILE.test(name) ? ['csl', 'styles', name] : ['exports', name])
  return path ? readFileSync(path) : undefined
}

export function recoverPreviousFiles(source, store, known) {
  const refs = new Set(known.map(ref => ref.name))
  for (const name of [...previousNames(source, true), ...previousNames(source, false)]) {
    if (refs.has(name) || store.artifacts.retired(name)) continue
    const bytes = previousFile(source, name)
    if (STYLE_FILE.test(name) && describeStyle(bytes.toString('utf8')).key + '.csl' !== name) throw new Error('Invalid earlier CSL file')
    store.artifacts.put(name, bytes, 0)
  }
  if (!store.preference('citation').version) {
    const prefs = previousCitation(source)
    if (Object.keys(prefs).length) store.setPreference('citation', prefs, 0)
  }
}

export function artifactStore(root, db, commit) {
  function retired(name) {
    return /\.(?:html|notes\.md)$/.test(name) && hasPurges(db) &&
      !!db.prepare('SELECT 1 FROM purged WHERE id=?').get(name.slice(0, 64))
  }
  function get(name) {
    const { value } = preferenceOf(db, key(name))
    if (value !== undefined) return checkBlob(root, value, 'attachment')
    if (!retired(name)) return previousFile(root, name)
  }
  function put(name, bytes, expected, document) {
    const field = key(name)
    const previous = preferenceOf(db, field)
    const value = publishBlob(root, bytes, 'attachment')
    if (!document && previous.value === value && (expected === undefined || expected === previous.version)) return previous.version
    return commit({ type: 'preference', name: field, value, document, expected: expected ?? previous.version })
  }
  function importBatch(files, validate) {
    const refs = files.map(({ name, path }) => {
      validate(path)
      return { name: key(name), value: publishAttachment(root, path) }
    })
    commit({ type: 'attachments', refs })
    for (const { name, value } of refs) {
      if (preferenceOf(db, name).value !== value) throw new Error('Attachment reference mismatch')
      verifyBlob(blobPath(root, value, 'attachment'), value)
    }
  }
  return { get, put, retired, importBatch, styles: () => [...new Set([...previousNames(root, true), ...artifactRefs(db, true).map(row => row.name)])] }
}

export function verifyArtifacts(root, db) {
  const unique = new Set(artifactRefs(db).map(ref => ref.id))
  for (const id of unique) verifyBlob(blobPath(root, id, 'attachment'), id)
}
