import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync } from 'node:fs'
import { dirname, join, parse, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PAGE_IMAGE_PAGES_DIR, isSafeSegment } from './store-paths.js'

const DATABASE = 'page-budget-v1.sqlite'
const APPLICATION_ID = 0x44535047 // DSPG
const MAX_EVICTIONS = 64 // one render can publish up to 50 pages
const MIN_AGE_MS = 60_000
const WEBP = /^[1-9]\d*@[1-9]\d*(?:-p-(?:cotton|laid|linen|onionskin|parchment|night)-(?:light|dark))?(?:-crop)?\.webp$/
const TEXT = /^text\/[1-9]\d*\.text\.json$/
const PAGE = { test: name => WEBP.test(name) || TEXT.test(name) }

function cachePath(directory, name, allowed) {
  check(allowed.test(name))
  if (TEXT.test(name)) {
    const dir = join(directory, 'text')
    const info = infoOf(dir)
    if (info) check(info.isDirectory() && !info.isSymbolicLink() && canonical(dir) && info.dev === infoOf(directory).dev)
  }
  return join(directory, name)
}

function check(ok) {
  if (!ok) throw new Error('页面图缓存路径或归属不明确，已停止操作')
}

export function checkPageKey(key) {
  if (!isSafeSegment(key) || !/^[A-Za-z0-9._-]+$/.test(key) || key.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(key)) {
    throw new Error('页面图渲染的 documentId 不是安全的目录名')
  }
}

const infoOf = path => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const canonical = path => relative(path, realpathSync.native(path)) === ''

// Check ancestors from the outside in, including junctions. Never follow a link to make a missing path.
export function pageDirectory(cacheDir, key) {
  checkPageKey(key)
  check(typeof cacheDir === 'string' && cacheDir.trim() !== '')
  const root = resolve(cacheDir)
  check(root !== parse(root).root)
  const directory = join(root, PAGE_IMAGE_PAGES_DIR, key)
  const parts = []
  for (let path = directory; dirname(path) !== path; path = dirname(path)) parts.push(path)
  let last
  for (const path of parts.reverse()) {
    const info = infoOf(path)
    if (!info) break
    check(info.isDirectory() && !info.isSymbolicLink())
    last = path
    if (path === root || path === directory || path === dirname(directory)) {
      check(info.dev === infoOf(dirname(path)).dev)
    }
  }
  // Some mediated Windows filesystems report a junction as an ordinary directory.
  if (last) check(canonical(last))
  return directory
}

export function pageFile(path) {
  const info = infoOf(path)
  if (info) check(info.isFile() && info.nlink === 1n && info.dev === infoOf(dirname(path)).dev && canonical(path))
  return info
}

function identity(info) {
  return [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join(':')
}

// Check a pre-existing database before SQLite can recover its journal or change its journal mode.
function ownedLedger(path) {
  const fd = openSync(path, 'r')
  try {
    const header = Buffer.alloc(72)
    return readSync(fd, header, 0, header.length, 0) === header.length &&
      header.toString('ascii', 0, 16) === 'SQLite format 3\0' && header[18] === 1 && header[19] === 1 &&
      header.readUInt32BE(68) === APPLICATION_ID
  } finally { closeSync(fd) }
}

// A disposable index, not the library database. A short IMMEDIATE transaction serializes pins,
// byte accounting and final identity check + unlink. Never hold a transaction while rendering.
function transaction(DatabaseSync, path, operation) {
  const existing = pageFile(path)
  check(!existing || ownedLedger(path))
  for (const suffix of ['-journal', '-wal', '-shm']) check(!infoOf(path + suffix))
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=500; PRAGMA trusted_schema=OFF; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE')
    const id = db.prepare('PRAGMA application_id').get().application_id
    if (id !== APPLICATION_ID) {
      check(!existing && id === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get())
      db.exec(`PRAGMA application_id=${APPLICATION_ID};
        CREATE TABLE usage (bytes INTEGER NOT NULL, tick INTEGER NOT NULL);
        INSERT INTO usage VALUES(0, 0);
        CREATE TABLE pins (id TEXT PRIMARY KEY, doc TEXT NOT NULL, pid INTEGER NOT NULL);
        CREATE INDEX pins_by_doc ON pins(doc);
        CREATE TABLE pages (doc TEXT NOT NULL, name TEXT NOT NULL, signature TEXT NOT NULL,
          bytes INTEGER NOT NULL, access INTEGER NOT NULL, tick INTEGER NOT NULL, PRIMARY KEY(doc, name));
        CREATE INDEX lru ON pages(access, tick);`)
    }
    operation(db)
    db.exec('COMMIT')
  } finally {
    db.close() // rolls back any unfinished transaction
  }
}

function removeDeadPins(db) {
  for (const { pid } of db.prepare('SELECT DISTINCT pid FROM pins WHERE pid <> ?').all(process.pid)) {
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') db.prepare('DELETE FROM pins WHERE pid=?').run(pid)
    }
  }
}

function finish(db, { root, key, token, maxBytes, minAge, allowed }, result) {
  db.prepare('DELETE FROM pins WHERE id=?').run(token)
  if (!result) return
  const { bytes, tick } = db.prepare('UPDATE usage SET tick=tick+1 RETURNING bytes,tick').get()
  let total = bytes
  const now = Date.now()
  const touch = db.prepare('UPDATE pages SET access=?, tick=? WHERE doc=? AND name=?')
  const remove = db.prepare('DELETE FROM pages WHERE doc=? AND name=? RETURNING bytes')
  const add = db.prepare('INSERT INTO pages VALUES(?,?,?,?,?,?)')
  const directory = pageDirectory(root, key)
  for (const image of result.images) {
    const name = relative(directory, image.path).replaceAll('\\', '/')
    check(image.path === cachePath(directory, name, allowed))
    if (!result.created.has(name)) {
      touch.run(now, tick, key, name) // Do not adopt pre-existing cache hits.
      continue
    }
    const info = pageFile(image.path)
    if (!info || Number(info.size) !== image.bytes) continue
    total -= remove.get(key, name)?.bytes ?? 0
    add.run(key, name, identity(info), image.bytes, now, tick)
    total += image.bytes
  }
  if (maxBytes && total > maxBytes) {
    removeDeadPins(db)
    const victims = db.prepare(`SELECT * FROM pages WHERE access <= ? AND tick < ?
      AND NOT EXISTS (SELECT 1 FROM pins WHERE pins.doc=pages.doc)
      ORDER BY access,tick LIMIT ?`).all(now - minAge, tick, MAX_EVICTIONS)
    for (const row of victims) {
      if (total <= maxBytes) break
      let replaced = false
      try {
        const path = cachePath(pageDirectory(root, row.doc), row.name, allowed)
        const info = pageFile(path)
        // A replaced file belongs to nobody we can prove. Forget it, do not delete it.
        if (info && identity(info) === row.signature) unlinkSync(path)
        else replaced = Boolean(info)
      } catch (error) {
        warn(error)
        break // Preserve prior accounting and release our pin even if an OS lock vetoes eviction.
      }
      total -= remove.get(row.doc, row.name).bytes
      if (replaced) break
    }
  }
  db.prepare('UPDATE usage SET bytes=?').run(total)
}

function warn(error) {
  process.emitWarning(`页面图缓存维护已停止：${error.message}`, { code: 'DSH_PAPER_PAGE_BUDGET' })
}

function limitOf(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** Opt in by positive byte limit only. A disabled host still pins reads if another host created the ledger. */
export function withPageBudget(options, key, render) {
  return withBudget(options, key, render, PAGE)
}

export function withTextBudget(options, key, page, read) {
  return withPageBudget(options, key, async ({ directory, created }) => {
    const name = `text/${page}.text.json`
    const path = cachePath(directory, name, PAGE)
    const before = pageFile(path)
    const value = await read()
    cachePath(directory, name, PAGE)
    const info = pageFile(path)
    if (!before && info) created.add(name)
    return { value, images: info ? [{ path, bytes: Number(info.size) }] : [] }
  }).then(result => result.value)
}

// A separate ledger and namespace: page eviction must never adopt a PDF.
export function withPdfBudget(root, id, prepare) {
  return withBudget({ cacheDir: join(root, 'cache', 'viewer'), pageCacheMaxBytes: 512 * 1024 * 1024,
    pageCacheMinAgeMs: 10 * MIN_AGE_MS }, id, prepare, /^original\.pdf$/)
}

async function withBudget(options, key, render, allowed) {
  const root = resolve(options.cacheDir.trim())
  const directory = pageDirectory(root, key)
  const path = join(root, DATABASE)
  const maxBytes = limitOf(options.pageCacheMaxBytes ?? (options.parentEnv ?? process.env).DSH_PAPER_PAGE_CACHE_MAX_BYTES)
  const minAge = options.pageCacheMinAgeMs ?? MIN_AGE_MS
  const state = { directory, created: new Set(), enabled: Boolean(maxBytes) }
  // Another process can see the empty SQLite file before the first initialization commits.
  // Do not adopt it, even after a crash: wait briefly for the owner to publish its header.
  for (let i = 0; i < 5 && pageFile(path)?.size === 0n; i++) await delay(10 * (i + 1))
  if (!maxBytes && (!pageFile(path) || !ownedLedger(path))) return render(state)
  check(Number.isSafeInteger(minAge) && minAge >= 0)
  const token = randomUUID()
  const { DatabaseSync } = await import('node:sqlite')
  if (!infoOf(root)) mkdirSync(root, { recursive: true })
  pageDirectory(root, key)
  transaction(DatabaseSync, path, db => db.prepare('INSERT INTO pins VALUES(?,?,?)').run(token, key, process.pid))
  let result
  try {
    result = await render(state)
    return result
  } finally {
    try {
      pageDirectory(root, key)
      transaction(DatabaseSync, path, db => finish(db, { root, key, token, maxBytes, minAge, allowed },
        result && { images: result.images, created: state.created }))
    } catch (error) {
      warn(error)
    }
  }
}
