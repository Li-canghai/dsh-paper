import { createHash } from 'node:crypto'
import { copyFileSync, constants, createReadStream, mkdirSync, realpathSync, watchFile, unwatchFile } from 'node:fs'
import { join, relative } from 'node:path'
import { pageFile } from './next-page-budget.js'
import { stagePdf, verifyBlob } from './next-pack.js'
import { PDF_MAX_BYTES } from './source-resolver.js'
import { readPdfMetadata } from './pdf-metadata.js'
import { createConcurrencyGate } from './concurrency-gate.js'

// Never give external editors a link to a shared object. Bound validation work across all watchers.
export function editableOriginals(store, warn, inspect = readPdfMetadata) {
  const active = new Map(), queue = createConcurrencyGate(1)
  const directory = join(store.root, 'originals')
  function location(id) {
    if (!/^[a-f0-9]{64}$/.test(id) || relative(directory, realpathSync.native(directory))) throw new Error('Invalid original path')
    return join(directory, id + '.pdf')
  }
  function track(id, path) {
    let checked, pending, dirty
    function stamp() {
      const info = pageFile(path)
      if (!info?.size || info.size > BigInt(PDF_MAX_BYTES)) throw new Error('Unavailable working PDF')
      return [info.ino, info.dev, info.size, info.mtimeNs, info.ctimeNs].join(':')
    }
    async function sync() {
      const row = store.get(id)
      if (!row?.editablePdf) { stop(); return }
      const before = stamp()
      if (before === checked) return
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path)) hash.update(chunk)
      const digest = hash.digest('hex')
      if (stamp() !== before) throw new Error('Working copy changed')
      if (digest !== (row.pdfDigest ?? id)) {
        const result = await inspect(path, { verifyDigest: digest })
        if (!result?.verified || stamp() !== before) throw new Error('Incomplete PDF')
        const current = store.get(id)
        if (!current?.editablePdf || (current.pdfDigest ?? id) !== (row.pdfDigest ?? id)) throw new Error('PDF changed')
        stagePdf(store.root, path, digest)
        store.revisePdf(id, current.version, digest)
      }
      checked = before
    }
    function schedule() {
      dirty = true
      return pending ??= queue.run(async () => {
        do {
          dirty = false
          try { await sync() } catch (error) { if (!dirty) throw error }
        } while (dirty)
      }).finally(() => { pending = null })
    }
    function changed() { return schedule().catch(() => warn('外部 PDF 未能同步，已保留编辑文件和上一版原件。')) }
    // Keep detecting late saves (including atomic replacement) after the editor
    // loses focus. Only recent opens/writes need the short polling interval.
    let timer, interval, stopped = false
    function listen(ms) {
      if (stopped || interval === ms) return
      if (interval) unwatchFile(path, notify)
      interval = ms
      watchFile(path, { persistent: false, interval }, notify)
    }
    function focus() {
      if (stopped) return
      listen(1500)
      clearTimeout(timer)
      timer = setTimeout(() => listen(30000), 5 * 60000)
      timer.unref()
    }
    function notify() { focus(); void changed() }
    function stop() {
      stopped = true
      clearTimeout(timer)
      unwatchFile(path, notify)
      active.delete(id)
    }
    listen(30000)
    active.set(id, { schedule, changed, focus, stop })
    return active.get(id)
  }
  return {
    async open(row) {
      verifyBlob(row.pdfPath, row.pdfDigest ?? row.id)
      mkdirSync(directory, { recursive: true })
      const path = location(row.id)
      if (!pageFile(path)) copyFileSync(row.pdfPath, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      if (!row.editablePdf) {
        verifyBlob(path, row.pdfDigest ?? row.id)
        store.registerWorkingPdf(row.id, row.version)
      }
      const entry = active.get(row.id) ?? track(row.id, path)
      entry.focus()
      if (row.editablePdf) await entry.schedule()
      return path
    },
    resume() {
      for (const id of store.editableIds()) {
        if (active.has(id)) continue
        try { const path = location(id); if (pageFile(path)) void track(id, path).changed() } catch { warn('外部 PDF 不可用。') }
      }
    },
    async close() {
      const entries = [...active.values()]
      for (const entry of entries) entry.stop()
      await Promise.all(entries.map(entry => entry.changed()))
    },
  }
}
