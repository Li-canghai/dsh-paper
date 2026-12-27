// This is an external-file work list, not a document source. Only paths and the
// approved PDF digest are retained. Replay never opens those paths or runs a job.
import { randomUUID } from 'node:crypto'
import { MAX_PARSE_BATCH, newId, processAlive } from './next-batches.js'

const exists = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='export_items' AND type='table'").get()
const active = ['queued', 'running', 'publishing']
const conflict = () => { throw new Error('Storage version conflict; reload export list') }
const stamp = () => new Date().toISOString()

export function applyExport(db, e, seq) {
  if (e.action === 'add') {
    db.exec(`CREATE TABLE IF NOT EXISTS export_items (id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      path TEXT NOT NULL, name TEXT NOT NULL, target TEXT NOT NULL, digest TEXT NOT NULL,
      status TEXT NOT NULL, task TEXT, created TEXT NOT NULL, updated TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS export_current ON export_items(owner,target)
        WHERE status NOT IN ('ready','removed','cancelled');
      CREATE UNIQUE INDEX IF NOT EXISTS export_writer ON export_items(target)
        WHERE status IN ('queued','running','publishing');
      CREATE INDEX IF NOT EXISTS export_recent ON export_items(owner,status,seq DESC);
      CREATE TABLE IF NOT EXISTS export_runs (task TEXT PRIMARY KEY, batch TEXT NOT NULL, pos INTEGER NOT NULL,
        id TEXT NOT NULL, pid INTEGER NOT NULL, label TEXT NOT NULL, started TEXT NOT NULL, status TEXT NOT NULL,
        error TEXT NOT NULL, UNIQUE(batch,pos)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS export_active ON export_runs(status) WHERE status IN ('queued','running','publishing')`)
    const count = db.prepare(`SELECT count(*) n FROM export_items INDEXED BY export_current WHERE owner=?
      AND status NOT IN ('ready','removed','cancelled')`).get(e.owner).n
    if (!e.items.length || count + e.items.length > MAX_PARSE_BATCH) conflict()
    const insert = db.prepare("INSERT OR IGNORE INTO export_items VALUES (?,?,?,?,?,?,'pending',NULL,?,?,?)")
    for (const r of e.items) {
      if (!insert.run(r.id, e.owner, r.path, r.name, r.target, r.digest, e.at, e.at, seq).changes) conflict()
    }
    return
  }
  if (e.action === 'start') {
    if (!e.items.length || e.items.length > MAX_PARSE_BATCH) conflict()
    const claim = db.prepare(`UPDATE OR IGNORE export_items SET task=?,status='queued',updated=?,seq=?
      WHERE owner=? AND id=? AND seq=? AND status IN ('pending','failed','interrupted')`)
    const insert = db.prepare("INSERT INTO export_runs VALUES (?,?,?,?,?,?,?,'queued','')")
    for (const [pos, item] of e.items.entries()) {
      if (!claim.run(item.task, e.at, seq, e.owner, item.id, item.seq).changes) conflict()
      insert.run(item.task, e.task, pos, item.id, e.pid, e.label, e.at)
    }
    return
  }
  if (e.action === 'remove') {
    if (db.prepare("DELETE FROM export_items WHERE owner=? AND id=? AND seq=? AND status='pending' AND task IS NULL").run(e.owner, e.id, e.seq).changes) return
    if (!db.prepare(`UPDATE export_items SET status='removed',updated=?,seq=? WHERE owner=? AND id=?
      AND seq=? AND status IN ('pending','failed','interrupted')`).run(e.at, seq, e.owner, e.id, e.seq).changes) conflict()
    return
  }
  if (e.action !== 'move') conflict()
  const row = db.prepare('SELECT id,status FROM export_runs WHERE task=?').get(e.task)
  const allowed = { running: ['queued'], publishing: ['running'], ready: ['publishing'],
    failed: active, interrupted: active, cancelled: ['queued','running'] }
  if (!row || !allowed[e.status]?.includes(row.status)) conflict()
  db.prepare('UPDATE export_runs SET status=?,error=? WHERE task=?').run(e.status, e.error, e.task)
  const status = e.status === 'interrupted' && row.status === 'queued' ? 'pending' : e.status
  if (!db.prepare('UPDATE export_items SET status=?,updated=?,seq=? WHERE id=? AND task=? AND status=?')
    .run(status, e.at, seq, row.id, e.task, row.status).changes) conflict()
}

const current = `SELECT i.*,r.pid,r.error FROM export_items i INDEXED BY export_current LEFT JOIN export_runs r ON r.task=i.task
  WHERE i.owner=? AND i.status NOT IN ('ready','removed','cancelled') ORDER BY i.rowid`
const attempts = `SELECT r.*,i.owner,i.name,i.path FROM export_runs r JOIN export_items i ON i.id=r.id
  WHERE i.owner=? AND `

export function exportQueue({ db, journal, commit, validId }) {
  function write(action, fields) { return commit({ type: 'standalone', action, at: stamp(), ...fields }) }
  function move(task, status, error = '') { write('move', { task, status, error }) }
  function interrupt(task) { move(task, 'interrupted', '上次执行中断，请先检查 PDF 旁的输出，再决定是否重试。') }
  function read(owner, sql, ...args) {
    if (!validId(owner)) throw new Error('Missing export owner')
    journal.reconcile()
    if (!exists(db)) return []
    const select = db.prepare(sql)
    const rows = select.all(owner, ...args)
    let changed = false
    for (const row of rows) if (active.includes(row.status) && !processAlive(row.pid)) {
      try { interrupt(row.task) } catch (error) {
        if (!error.message.includes('Storage version conflict')) throw error
      }
      changed = true
    }
    return changed ? select.all(owner, ...args) : rows
  }
  const list = owner => read(owner, current)
  function lookup(owner, task) {
    const rows = read(owner, attempts + 'r.batch=? ORDER BY r.pos', task)
    return rows.length ? rows : read(owner, attempts + 'r.task=?', task)
  }
  function byTasks(owner, tasks) {
    const rows = read(owner, attempts + 'r.task IN (SELECT value FROM json_each(?))', JSON.stringify(tasks))
    const byTask = new Map(rows.map(row => [row.task, row]))
    return tasks.map(task => byTask.get(task))
  }
  function running(task) {
    journal.reconcile()
    return db.prepare('SELECT status FROM export_runs WHERE task=?').get(task)?.status === 'running'
  }
  function add(owner, inputs) {
    const byTarget = new Map(list(owner).map(row => [row.target, row]))
    const added = [], selected = [], failures = [], seen = new Set()
    for (const input of inputs) {
      if (seen.has(input.target)) continue
      seen.add(input.target)
      const row = byTarget.get(input.target)
      if (row && row.digest !== input.digest) failures.push(input.name + '：文件已改变，请先移除旧条目。')
      else if (row) selected.push(row)
      else if (added.length + byTarget.size >= MAX_PARSE_BATCH) failures.push(input.name + '：清单已满。')
      else added.push({ id: randomUUID(), ...input })
    }
    if (added.length) {
      const seq = write('add', { owner, items: added })
      for (const item of added) selected.push({ ...item, seq, status: 'pending' })
    }
    const order = new Map([...seen].map((target, i) => [target, i]))
    selected.sort((a, b) => order.get(a.target) - order.get(b.target))
    return { selected, added: added.map(item => item.id), skipped: inputs.length - added.length, failures }
  }
  function begin(owner, label, rows) {
    const items = rows.map(row => ({ ...row, owner, task: newId() }))
    const task = items.length === 1 ? items[0].task : newId()
    try {
      write('start', { owner, task, label, pid: process.pid, items: items.map(({ id, seq, task }) => ({ id, seq, task })) })
    } catch (error) {
      if (error.code === 'JOURNAL_COMMIT_PENDING') Object.assign(error, { task, items })
      throw error
    }
    return { task, items }
  }
  function remove(owner, row) { write('remove', { owner, id: row.id, seq: row.seq }) }
  function recent(owner) {
    if (!exists(db)) return []
    return db.prepare(`SELECT id,path,name,updated FROM export_items WHERE owner=? AND status='ready'
      ORDER BY seq DESC LIMIT 50`).all(owner)
  }
  function interruptAll() {
    if (!exists(db)) return
    for (;;) {
      const rows = db.prepare("SELECT task FROM export_runs WHERE status IN ('queued','running','publishing') LIMIT 500").all()
      if (!rows.length) return
      for (const row of rows) interrupt(row.task)
    }
  }
  return { list, recent, lookup, byTasks, running, add, begin, move, remove, interruptAll }
}
