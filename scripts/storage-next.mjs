import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { openStore, restoreStore } from '../lib/next-store.js'
import { importLegacy } from '../lib/next-import.js'

// Deliberately no default runtime path, no in-place upgrade and no overwrite option.
export function manage(args) {
  const [action, source, target] = args
  const create = action === 'import' || action === 'restore'
  if (!['import','restore','verify','snapshot','sync'].includes(action) || args.length !== (create ? 3 : 2) ||
      !source || !isAbsolute(source) || !lstatSync(source).isDirectory() || relative(source, realpathSync.native(source))) {
    throw new Error('Usage: storage-next.mjs import|restore ABS_SOURCE ABS_NEW_TARGET, or verify|snapshot|sync ABS_LIBRARY')
  }
  if (create) {
    if (!target || !isAbsolute(target) || existsSync(target)) throw new Error('Expected absent absolute target')
    const rel = relative(resolve(source), resolve(target))
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Target inside source')
  }
  if (action !== 'import' && !existsSync(join(source, 'storage-format'))) throw new Error('Expected existing library')
  let store, report
  try {
    if (action === 'import') {
      store = openStore(target, { initialize(s) { report = importLegacy(source, s) } })
      return report
    }
    if (action === 'restore') {
      store = restoreStore(source, target)
      return { documents: store.list({ includeTrashed: true, limit: 1 }).total, indexed: store.sync() }
    }
    store = openStore(source)
    return store[action]()
  } finally { store?.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(manage(process.argv.slice(2))))
}
