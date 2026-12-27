import { isPlainObject } from './json-store.js'
import { toUsage } from './usage.js'
import { applyTranslation } from './next-translation-tasks.js'

const text = s => typeof s === 'string' && s.trim() !== ''
const fields = (obj, keys) => Object.fromEntries(keys.split(' ').filter(k => ['number','string','boolean'].includes(typeof obj[k])).map(k => [k,obj[k]]))
const invalid = () => { throw new Error('Unsupported legacy history format') }
// History is evidence, not executable input. Never import job arguments, URLs, paths or arbitrary error text.
export function historyRows(name, data) {
  if (!isPlainObject(data)) invalid()
  if (name === 'jobs') return Object.entries(data).map(([id, job]) => {
    if (!isPlainObject(job) || !text(job.status) || (job.id && job.id !== id)) invalid()
    return { kind: 'job', id, owner: job.sessionId || '', value: { id, ...fields(job, 'kind sessionId documentId pdfName status createdAt updatedAt finishedAt startedAt pages attempts'),
      ...(['running','queued'].includes(job.status) && { status: 'interrupted', previousStatus: job.status }) } }
  })
  if (name === 'usage.json') {
    if (data.version !== 1 || !isPlainObject(data.records)) invalid()
    return Object.entries(data.records).map(([id, r]) => {
      if (!isPlainObject(r) || !isPlainObject(r.usage)) invalid()
      return { kind: 'usage', id, owner: '', value: { ...fields(r, 'jobId documentId provider model at'), usage: toUsage(r.usage) } }
    })
  }
  const [kind, list, props] = ({
    'tasks.json': ['task', data.tasks, 'id sessionId kind label createdAt updatedAt'],
    'trash-log.json': ['trash', data.entries, 'at documentId pdfName files jobs usage tasks'],
    'parse-export.json': ['export', data.items, 'id pdfName hash status createdAt updatedAt'],
  })[name]
  if (data.schemaVersion !== 1 || !Array.isArray(list)) invalid()
  return list.map((r, index) => {
    if (!isPlainObject(r) || (kind !== 'trash' && !text(r.id))) invalid()
    const value = fields(r, props)
    if (kind === 'task') {
      if (!text(value.sessionId) || !Array.isArray(r.items)) invalid()
      value.items = r.items.map(item => fields(item, 'key label documentId jobId status'))
    }
    return { kind, id: kind === 'trash' ? String(index) : r.id, owner: value.sessionId || '', value }
  })
}

const exists = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_history'").get()
export function importHistory(db, entries, seq) {
  db.exec(`CREATE TABLE IF NOT EXISTS legacy_history(kind TEXT, id TEXT, owner TEXT, document TEXT, value TEXT, PRIMARY KEY(kind,id));
    CREATE INDEX IF NOT EXISTS history_owner ON legacy_history(kind,owner);
    CREATE INDEX IF NOT EXISTS history_document ON legacy_history(kind,document)`)
  const insert = db.prepare('INSERT INTO legacy_history VALUES(?,?,?,?,?)')
  for (const { kind, id, owner, value } of entries) {
    insert.run(kind, id, owner, value.documentId ?? '', JSON.stringify(value))
    if (kind === 'usage') applyTranslation(db, { action: 'report', historical: true, task: 'legacy:' + id,
      id: value.documentId || '', model: { provider: value.provider, model: value.model }, at: value.at ?? '', usage: value.usage }, seq)
  }
}
export function forgetHistory(db, id) {
  if (!exists(db)) return
  db.prepare("DELETE FROM legacy_history WHERE document=? AND kind<>'trash'").run(id)
  const write = db.prepare("UPDATE legacy_history SET value=? WHERE kind='task' AND id=?")
  for (const row of db.prepare("SELECT id,value FROM legacy_history WHERE kind='task'").all()) {
    const task = JSON.parse(row.value), items = task.items.filter(i => i.documentId !== id && i.key !== id)
    if (items.length === task.items.length) continue
    if (items.length) write.run(JSON.stringify({ ...task, items }), row.id)
    else db.prepare("DELETE FROM legacy_history WHERE kind='task' AND id=?").run(row.id)
  }
}
// Old task items contain document IDs, not job IDs. Do not page through unrelated sessions.
export function historicalTask(db, owner, id) {
  const [task] = history(db, 'task', owner, id)
  if (!task) return
  const documents = [...new Set(task.items.map(item => item.documentId).filter(Boolean))]
  const jobs = db.prepare(`SELECT value FROM legacy_history WHERE kind='job' AND (owner='' OR owner=?)
    AND document IN (SELECT value FROM json_each(?)) AND json_extract(value,'$.kind') IS NOT 'translate'
    ORDER BY json_extract(value,'$.createdAt') DESC, rowid`).iterate(owner, JSON.stringify(documents))
  const latest = new Map()
  for (const { value } of jobs) {
    const job = JSON.parse(value)
    if (!latest.has(job.documentId)) latest.set(job.documentId, job)
  }
  return { task, latest }
}

export function history(db, kind, owner, id, offset = 0) {
  if (!exists(db)) return []
  const rows = db.prepare(`SELECT value FROM legacy_history WHERE kind=? AND (owner='' OR owner=?)
    ${id ? 'AND id=?' : ''} ORDER BY rowid DESC LIMIT 50 OFFSET ?`).all(kind, owner, ...(id ? [id] : []), offset)
  return rows.map(row => JSON.parse(row.value))
}
