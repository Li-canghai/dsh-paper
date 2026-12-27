// Ordered manifests are journal projections, not a second queue. Each attempt keeps its
// own outcome. Only the newest attempt may authorize an explicit retry of that PDF.
import { randomUUID } from 'node:crypto'

export const MAX_PARSE_BATCH = 500
export const newId = () => 'task-' + randomUUID()
const exists = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='parse_batches' AND type='table'").get()

// Signal 0 checks existence without sending a signal. Only ESRCH proves the
// recorded owner is gone; permission or platform uncertainty stays fail-closed.
// A recycled live PID can keep an interrupted attempt blocked, never expose it.
export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true } catch (cause) { return cause?.code !== 'ESRCH' }
}

// Return only the fields used by the task panel. No paths, provider errors or job handles.
export function parseJob(row) {
  return { id: row.task, taskId: row.batch, kind: 'parse', documentId: row.document, pdfName: row.name,
    status: row.status, createdAt: row.created, ...(row.status === 'failed' ? { error: '解析失败，原文未替换。' }
      : row.status === 'interrupted' ? { error: '解析中断，未自动重提。' } : {}) }
}

export function recordBatch(db, e, seq, start) {
  db.exec(`CREATE TABLE IF NOT EXISTS parse_batches (batch TEXT PRIMARY KEY, owner TEXT NOT NULL, label TEXT NOT NULL,
      created TEXT NOT NULL, seq INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS parse_members (batch TEXT NOT NULL, pos INTEGER NOT NULL, document TEXT NOT NULL,
      task TEXT UNIQUE, metadata TEXT, previous TEXT, collection TEXT, PRIMARY KEY(batch,pos)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS parse_owner_status ON parse_tasks(owner,status);
    CREATE INDEX IF NOT EXISTS member_document ON parse_members(document);
    CREATE TABLE IF NOT EXISTS parse_heads (document TEXT PRIMARY KEY, task TEXT NOT NULL UNIQUE) WITHOUT ROWID;`)
  db.prepare('INSERT INTO parse_batches VALUES (?,?,?,?,?)').run(e.task, e.owner, e.label, e.created, seq)
  const insert = db.prepare('INSERT INTO parse_members VALUES (?,?,?,?,?,?,?)')
  const head = db.prepare('INSERT OR REPLACE INTO parse_heads VALUES (?,?)')
  const retry = db.prepare(`SELECT t.status FROM parse_heads h JOIN parse_tasks t USING(task)
    WHERE h.document=? AND h.task=? AND t.owner=?`)
  for (const [pos, item] of e.items.entries()) {
    if (item.reuse) {
      const row = db.prepare('SELECT version FROM sources WHERE id=?').get(item.id)
      if (!row || row.version !== item.expected) throw new Error('Storage version conflict')
    } else {
      if (item.previous && !['failed','interrupted'].includes(retry.get(item.id, item.previous, e.owner)?.status)) {
        throw new Error('Storage version conflict; superseded parse')
      }
      start({ ...item, owner: e.owner, pid: e.pid })
      head.run(item.id, item.task)
    }
    insert.run(e.task, pos, item.id, item.task ?? null, item.metadata ? JSON.stringify(item.metadata) : null, item.previous ?? null, item.collection ?? null)
  }
}

export function forgetBatchMembers(db) {
  if (!exists(db)) return
  const members = db.prepare('SELECT batch FROM parse_members WHERE document=?')
  const remove = db.prepare('DELETE FROM parse_members WHERE document=?')
  const drop = db.prepare('DELETE FROM parse_batches WHERE batch=? AND NOT EXISTS (SELECT 1 FROM parse_members WHERE batch=?)')
  const head = db.prepare('DELETE FROM parse_heads WHERE document=?')
  return id => {
    const affected = members.all(id)
    head.run(id)
    remove.run(id)
    for (const { batch } of affected) drop.run(batch, batch)
  }
}

// Unpublished originals have no sources row. They are required recovery objects too.
export function stagedPdfs(db) {
  if (!exists(db)) return []
  return db.prepare(`SELECT h.document AS id FROM parse_heads h JOIN parse_tasks t USING(task)
    WHERE t.source='local' AND t.status<>'cancelled' AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id=h.document) ORDER BY h.document`).iterate()
}

const details = `SELECT t.*, m.batch, m.metadata, m.previous, m.collection, b.created, b.label FROM parse_tasks t
  JOIN parse_members m ON m.task=t.task JOIN parse_batches b ON b.batch=m.batch`
const current = details + ' JOIN parse_heads h ON h.task=t.task'
const unpack = row => row && ({ ...row, metadata: row.metadata ? JSON.parse(row.metadata) : undefined })

export function batchTasks({ db, journal, commit, fileName, interruptDead, active, validId, readSession }) {
  function beginBatch(owner, label, specs, collectionId) {
    if (!validId(owner) || !specs.length || specs.length > MAX_PARSE_BATCH) throw new Error('Invalid batch')
    const items = specs.map(({ id, name, source, expected, metadata, reuse, previous, collection }) => {
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid PDF id')
      if (reuse) return { id, expected, reuse: true }
      if (!['library','local'].includes(source) || (source === 'library') !== Number.isSafeInteger(expected)) throw new Error('Invalid source')
      const existing = interruptDead(active(id))
      if (existing && ['queued','running'].includes(existing.status)) throw new Error('Parse already active')
      return { id, name: fileName(name), task: newId(), source, expected, metadata, previous, collection: collectionId ?? collection }
    })
    if (!items.some(item => item.task)) throw new Error('Missing work')
    const task = items.length === 1 ? items[0].task : newId()
    const event = { type: 'parse-batch', task, owner, label, collectionId, created: new Date().toISOString(), pid: process.pid, items }
    try { commit(event) } catch (error) {
      if (error.code === 'JOURNAL_COMMIT_PENDING') Object.assign(error, { task, items })
      throw error
    }
    return { task, items }
  }
  function batch(task, owner) {
    journal.reconcile()
    if (!exists(db)) return
    const header = db.prepare('SELECT * FROM parse_batches WHERE batch=? AND owner=?').get(task, owner)
    if (!header) return
    const rows = db.prepare(`SELECT m.document, m.task, m.previous, m.metadata, t.pid, t.owner, t.status, t.name, t.source,
      json_extract(p.value,'$.pdfName') AS reusedName, json_extract(p.value,'$.title') AS title,
      json_extract(p.value,'$.sourceType') AS sourceType, json_extract(p.value,'$.sourceDir') AS sourceDir
      FROM parse_members m LEFT JOIN parse_tasks t USING(task) LEFT JOIN papers p ON p.document_id=m.document
      WHERE m.batch=? ORDER BY m.pos`).all(task)
    const items = rows.map(row => {
      const catalog = { title: row.title, sourceType: row.sourceType, sourceDir: row.sourceDir }
      return row.task ? unpack({ ...row, ...interruptDead(row), catalog })
        : { document: row.document, name: row.reusedName, source: 'library', status: 'ready', catalog }
    })
    return items.length ? { ...header, items } : undefined
  }
  function lookup(task, owner) {
    journal.reconcile()
    if (!exists(db)) return
    const row = db.prepare(details + ' WHERE t.task=? AND t.owner=?').get(task, owner)
    if (row) return unpack({ ...row, ...interruptDead(row) })
  }
  function pending(owner, retryOnly = false, limit = MAX_PARSE_BATCH) {
    journal.reconcile()
    if (!exists(db)) return []
    const where = retryOnly ? `t.status IN ('failed','interrupted')` : `t.status IN ('running','queued','failed','interrupted')`
    const rows = db.prepare(current + ` WHERE t.owner=? AND ${where}
      ORDER BY CASE t.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,b.seq DESC,m.pos LIMIT ?`).all(owner, limit)
    return rows.map(row => unpack({ ...row, ...interruptDead(row) }))
  }
  // Keep the cards bounded even when several batches overlap. Count every current
  // attempt, excluding re-parses from the ready-document fallback exactly once.
  function panel(owner, readyIds, summarize, limit = MAX_PARSE_BATCH) {
    const jobs = validId(owner) ? pending(owner, false, limit).map(parseJob) : []
    if (readyIds && jobs.length < limit) return { jobs, progress: summarize(jobs, { readyDocumentIds: readyIds }) }
    if (!readyIds && !validId(owner)) return { jobs, progress: summarize(jobs) }
    // The task bar needs counts, not one document row or even one ID per attachment.
    if (!readyIds) return readSession(owner, (sql, params) => aggregate(jobs, owner, sql, params))
    return aggregate(jobs, owner, 'SELECT value AS document FROM json_each(?)', [JSON.stringify(readyIds)], true)
  }
  function aggregate(jobs, owner, ready, params, materialize = false) {
    const finished = db.prepare(`SELECT COUNT(*) n FROM (${ready})`).get(...params).n
    const overlap = materialize ? `t.document IN (${ready})`
      : `EXISTS (SELECT 1 FROM (${ready}) r WHERE r.document=t.document)`
    const counts = !exists(db) ? [] : db.prepare(`SELECT t.status,COUNT(*) AS n,
      SUM(${overlap}) AS overlap FROM parse_tasks t
      JOIN parse_heads h ON h.task=t.task
      WHERE t.owner=? AND t.status IN ('queued','running','failed','interrupted') GROUP BY t.status`)
      .all(...params, owner)
    const totals = { finished, running: 0, pending: 0, blocked: 0 }
    for (const { status, n, overlap } of counts) {
      totals.finished -= overlap
      totals[status === 'queued' ? 'pending' : status === 'running' ? 'running' : 'blocked'] += n
    }
    const total = totals.finished + totals.running + totals.pending + totals.blocked
    return { jobs, progress: { ...totals, total, percent: total ? Math.round(totals.finished * 100 / total) : 0 } }
  }
  function queue() {
    const counts = { pending: 0, running: 0 }
    if (exists(db)) for (const row of db.prepare(`SELECT status,COUNT(*) n FROM parse_tasks
      WHERE status IN ('queued','running') GROUP BY status`).all()) counts[row.status === 'running' ? 'running' : 'pending'] = row.n
    return counts
  }
  function retryable(task, owner) {
    const row = lookup(task, owner)
    if (!row || !['failed','interrupted'].includes(row.status) || !db.prepare('SELECT 1 FROM parse_heads WHERE task=?').get(task)) return
    return row
  }
  function dismiss(task, owner) {
    if (!retryable(task, owner)) return false
    commit({ type: 'parse-dismiss', task, owner })
    return true
  }
  function resumable() {
    journal.reconcile()
    return exists(db) ? db.prepare(current + " WHERE t.status='queued' ORDER BY b.seq,m.pos").all()
      .filter(row => row.pid === -1 || !processAlive(row.pid)).map(unpack) : []
  }
  function transfer(task, previous, pid) { commit({ type: 'parse-claim', task, previous, pid }) }
  return { beginBatch, batch, lookup, pending, panel, queue, retryable, dismiss, resumable, transfer }
}
