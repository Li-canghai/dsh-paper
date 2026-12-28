import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'

function category(path) {
  if (path === 'storage-format') return 'marker'
  if (/^db\/snapshot-[a-f0-9-]+\.sqlite$/.test(path)) return 'snapshots'
  if (path === 'db/main.sqlite') return 'main'
  if (path === 'db/recovery.sqlite') return 'recovery'
  if (path === 'search.sqlite') return 'search'
  if (/^(?:db\/(?:main|recovery)|search)\.sqlite-(?:wal|shm|journal)$/.test(path)) return 'sidecars'
  if (/^packs\/[0-9a-f]{64}\.pack$/.test(path)) return 'packs'
  if (/^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}\.pdf$/.test(path)) return 'pdf'
  if (/^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}\.attachment$/.test(path)) return 'attachments'
  if (/^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}\.(?:jpeg|png|webp|unknown)$/.test(path)) return 'images'
  if (path.startsWith('sdk-output/')) {
    if (path.endsWith('/result.zip')) return 'sdkZip'
    if (path.endsWith('/full.md')) return 'sdkMarkdown'
    if (path.endsWith('/content_list.json')) return 'sdkStructure'
    return 'sdkOther'
  }
  return 'other'
}

// Offline logical file lengths, not allocation units or reachability. Do not open
// SQLite: even a read connection can create sidecars and skew this measurement.
export function capacity(root, onFile) {
  if (!isAbsolute(root) || !lstatSync(root).isDirectory() || relative(root, realpathSync.native(root))) throw new Error('Expected real absolute directory')
  const marker = join(root, 'storage-format')
  const info = lstatSync(marker)
  if (!info.isFile() || info.nlink !== 1) throw new Error('Expected unlinked regular marker')
  if (info.size > 32 || !/^dsh-paper-next\/[1-7]$/.test(readFileSync(marker, 'utf8'))) {
    throw new Error('Expected storage-next library')
  }
  const report = { files: 0, bytes: 0, sdkBytes: 0, categories: {} }
  function visit(dir, prefix) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name), info = lstatSync(path)
      if (info.isSymbolicLink() || relative(path, realpathSync.native(path))) throw new Error('Linked path in storage')
      if (info.isDirectory()) { visit(path, prefix + name + '/'); continue }
      if (!info.isFile() || info.nlink !== 1) throw new Error('Expected unlinked regular file')
      const key = category(prefix + name)
      onFile?.(path, key, info)
      const row = report.categories[key] ??= { files: 0, bytes: 0 }
      row.files++; row.bytes += info.size
      report.files++; report.bytes += info.size
      if (key.startsWith('sdk')) report.sdkBytes += info.size
    }
  }
  visit(root, '')
  return report
}
