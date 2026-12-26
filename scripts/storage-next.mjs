import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { initializeStore, openStore, restoreStore } from '../lib/next-store.js'
import { importLegacyBatched } from '../lib/next-import.js'
import { capacity } from './next-capacity.mjs'
import { references } from './next-references.mjs'

// Deliberately no default runtime path, no in-place upgrade and no overwrite option.
export function manage(args) {
  const [action, source, target] = args
  const create = action === 'import' || action === 'restore'
  if (!['import','restore','verify','snapshot','sync','capacity','references'].includes(action) || args.length !== (create ? 3 : 2) ||
      !source || !isAbsolute(source) || !lstatSync(source).isDirectory() || relative(source, realpathSync.native(source))) {
    throw new Error('Usage: storage-next.mjs import|restore ABS_SOURCE ABS_NEW_TARGET, or verify|snapshot|sync|capacity|references ABS_LIBRARY')
  }
  if (action === 'capacity') return capacity(source)
  if (action === 'references') return references(resolve(source))
  if (create) {
    if (!target || !isAbsolute(target) || existsSync(target)) throw new Error('Expected absent absolute target')
    const rel = relative(resolve(source), resolve(target))
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Target inside source')
  }
  if (action !== 'import' && !existsSync(join(source, 'storage-format'))) throw new Error('Expected existing library')
  if (action === 'import') return initializeStore(target, store => importLegacyBatched(source, store))
  let store
  try {
    if (action === 'restore') {
      store = restoreStore(source, target)
      return { documents: store.list({ includeTrashed: true, limit: 1 }).total, indexed: store.sync() }
    }
    store = openStore(source)
    return store[action]()
  } finally { store?.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(await manage(process.argv.slice(2)))) }
  catch (error) {
    if (process.argv[2] !== 'references') throw error
    // Filesystem errors can include the library path or a document identifier.
    console.error('Reference check incomplete. Close all writers and check database and object integrity. No cleanup authorized.')
    process.exitCode = 1
  }
}
