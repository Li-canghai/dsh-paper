import { newId, processAlive } from './next-batches.js'
import { addUsage } from './translate.js'
import { toUsage } from './usage.js'

const exists = db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='translation_runs' AND type='table'").get()
const active = "status IN ('queued','running')"
const blocked = "status IN ('failed','interrupted')"
const conflict = () => { throw new Error('Storage version conflict; reload translation task') }
const current = `SELECT r.*,p.pdf_name FROM translation_runs r JOIN papers p ON p.document_id=r.document`
const globalPause = db => !!db.prepare('SELECT paused FROM translation_control').get().paused

function init(db) {
  db.exec(`CREATE TABLE translation_control(paused INTEGER NOT NULL); INSERT INTO translation_control VALUES(0);
    CREATE TABLE translation_runs(task TEXT PRIMARY KEY, batch TEXT NOT NULL, pos INTEGER NOT NULL, document TEXT NOT NULL,
      owner TEXT NOT NULL, pid INTEGER NOT NULL, created TEXT NOT NULL, seq INTEGER NOT NULL, head INTEGER NOT NULL,
      status TEXT NOT NULL, paused INTEGER DEFAULT 0, expected INTEGER NOT NULL, source TEXT NOT NULL, options TEXT NOT NULL,
      total INTEGER NOT NULL, processed INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, batches INTEGER DEFAULT 0,
      attempts INTEGER DEFAULT 0, previous TEXT, error TEXT DEFAULT '', usage TEXT, metered INTEGER DEFAULT 0,
      last_usage INTEGER, at TEXT, UNIQUE(batch,pos)) WITHOUT ROWID;
    CREATE INDEX translation_by_document ON translation_runs(document);
    CREATE UNIQUE INDEX translation_head ON translation_runs(document) WHERE head=1;
    CREATE INDEX translation_active ON translation_runs(pid) WHERE ${active};
    CREATE INDEX translation_panel ON translation_runs(owner,status,seq DESC,pos) WHERE head=1;
    CREATE INDEX translation_finished ON translation_runs(owner,seq DESC,pos) WHERE head=1 AND status IN ('ready','cancelled');
    CREATE INDEX translation_recent ON translation_runs(last_usage DESC) WHERE usage IS NOT NULL;
    CREATE INDEX translation_document_usage ON translation_runs(document,last_usage DESC) WHERE usage IS NOT NULL;
    CREATE TABLE translation_versions(document TEXT PRIMARY KEY,base INTEGER NOT NULL,latest INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE translation_totals(document TEXT PRIMARY KEY, input REAL, output REAL, total REAL, calls INTEGER, reports INTEGER) WITHOUT ROWID`)
}

// One row per job, like the previous panel. Each reported request (including retries)
// updates both covering totals, even when cancellation wins the race to publish.
function meter(db, row, e, seq) {
  const usage = addUsage(row.usage && JSON.parse(row.usage), e.usage)
  db.prepare(`UPDATE translation_runs SET usage=?,metered=metered+1,last_usage=?,at=? WHERE task=?`)
    .run(JSON.stringify(usage), seq, e.at, row.task)
  const add = db.prepare(`INSERT INTO translation_totals VALUES(?,?,?,?,?,1) ON CONFLICT(document) DO UPDATE SET
    input=input+excluded.input, output=output+excluded.output,total=total+excluded.total,calls=calls+excluded.calls,reports=reports+1`)
  for (const id of new Set(['', row.document])) add.run(id, e.usage.inputTokens, e.usage.outputTokens, e.usage.totalTokens, row.usage ? 0 : 1)
}

export function forgetTranslations(db, id) {
  if (!exists(db)) return
  const row = db.prepare('DELETE FROM translation_totals WHERE document=? RETURNING *').get(id)
  if (row) db.prepare(`UPDATE translation_totals SET input=input-?,output=output-?,total=total-?,calls=calls-?,reports=reports-? WHERE document=''`)
    .run(row.input,row.output,row.total,row.calls,row.reports)
  db.prepare('DELETE FROM translation_versions WHERE document=?').run(id)
  db.prepare('DELETE FROM translation_runs WHERE document=?').run(id)
}

export function applyTranslation(db, e, seq, writeBlocks) {
  if (!exists(db)) init(db)
  if (e.action === 'report') {
    if (!e.historical && !db.prepare('SELECT 1 FROM sources WHERE id=?').get(e.id)) conflict()
    db.prepare(`INSERT INTO translation_runs(task,batch,pos,document,owner,pid,created,seq,head,status,expected,source,options,total)
      VALUES(?,?,0,?,'',0,?,?,0,'ready',0,'',?,0)`)
      .run(e.task,e.task,e.id,e.at,seq,JSON.stringify({ model: e.model }))
    return meter(db, { task: e.task, document: e.id }, e, seq)
  }
  if (e.action === 'begin') {
    if (!e.items.length || db.prepare(`SELECT COUNT(*) n FROM translation_runs WHERE ${active}`).get().n + e.items.length > 500) conflict()
    const lookup = db.prepare(`SELECT version,change_id FROM sources JOIN papers ON document_id=id WHERE trashed=0 AND pack<>'' AND id=?`)
    const parsing = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='parse_tasks'").get() &&
      db.prepare("SELECT 1 FROM parse_tasks WHERE document=? AND status IN ('queued','running')")
    const latest = db.prepare('SELECT status,task FROM translation_runs WHERE document=? AND head=1')
    const insert = db.prepare(`INSERT INTO translation_runs(task,batch,pos,document,owner,pid,created,seq,head,status,expected,source,options,total,previous)
      VALUES(?,?,?,?,?,?,?,?,1,?,?,?,?,?,?)`)
    for (const [pos, item] of e.items.entries()) {
      const ref = lookup.get(item.id), prior = latest.get(item.id)
      if (!ref || parsing?.get(item.id) || ref?.version !== item.expected || ref.change_id !== item.source || prior?.task !== item.previous ||
          ['queued','running'].includes(prior?.status)) conflict()
      if (prior) db.prepare('UPDATE translation_runs SET head=0 WHERE task=?').run(prior.task)
      insert.run(item.task,e.task,pos,item.id,e.owner,e.pid,e.at,seq,item.total ? 'queued' : 'ready',
        item.expected,item.source,JSON.stringify(item.options),item.total,item.previous ?? null)
    }
    return
  }
  if (e.action === 'control') {
    const target = e.task ? ' AND task=?' : ''
    if (e.command === 'cancel') db.prepare(`UPDATE translation_runs SET status='cancelled',paused=0 WHERE ${active}${target}`)
      .run(...(e.task ? [e.task] : []))
    else if (e.task) db.prepare(`UPDATE translation_runs SET paused=? WHERE ${active}${target}`).run(Number(e.command === 'pause'),e.task)
    else db.prepare('UPDATE translation_control SET paused=?').run(Number(e.command === 'pause'))
    return
  }
  if (e.action === 'claim') {
    const change = db.prepare("UPDATE translation_runs SET pid=? WHERE task=? AND status='queued' AND pid=?")
    for (const task of e.tasks) if (!change.run(e.pid, task, e.previous).changes) conflict()
    return
  }
  const row = db.prepare('SELECT * FROM translation_runs WHERE task=?').get(e.task)
  if (!row) conflict()
  if (e.action === 'meter') return meter(db, row, e, seq)
  if (!row.head || !['queued','running'].includes(row.status)) conflict()
  if (e.action === 'start') {
    if (row.status !== 'queued' || row.paused || globalPause(db)) conflict()
    db.prepare("UPDATE translation_runs SET status='running' WHERE task=?").run(e.task)
  } else if (e.action === 'publish') {
    const ref = db.prepare('SELECT version,change_id FROM sources JOIN papers ON document_id=id WHERE id=? AND trashed=0').get(row.document)
    if (row.status !== 'running' || !ref || ref.version !== e.expected || ref.change_id !== row.source ||
        row.processed + e.count > row.total || e.failed > e.count) conflict()
    if (e.changes.length) {
      writeBlocks(db, row.document, e.changes, seq)
      // Only a contiguous chain of automatic translation writes can rebase a reading anchor.
      db.prepare(`INSERT INTO translation_versions VALUES(?,?,?) ON CONFLICT(document) DO UPDATE SET
        base=CASE WHEN latest=excluded.base THEN base ELSE excluded.base END,latest=excluded.latest`)
        .run(row.document, e.expected, seq)
    }
    db.prepare(`UPDATE translation_runs SET processed=processed+?,failed=failed+?,batches=batches+1,attempts=attempts+? WHERE task=?`)
      .run(e.count,e.failed,e.attempts,e.task)
  } else if (e.action === 'end') {
    if (e.status === 'ready' && (row.failed || row.processed !== row.total)) conflict()
    db.prepare('UPDATE translation_runs SET status=?,error=?,paused=0 WHERE task=?').run(e.status,e.error,e.task)
  } else conflict()
}

function job(row) {
  return { id: row.task, taskId: row.batch, kind: 'translate', documentId: row.document, pdfName: row.pdf_name,
    status: row.status, paused: !!row.paused, createdAt: row.created, error: row.error, previous: row.previous,
    blocks: { total: row.total, processed: row.processed, failed: row.failed }, batches: row.batches, attempts: row.attempts,
    reports: row.metered }
}

export function translationTasks({ db, journal, commit, validId, transaction }) {
  const write = (action, data) => commit({ type: 'translation', action, at: new Date().toISOString(), ...data })
  function available() { journal.reconcile(); return exists(db) }
  function end(task, status, error = '') {
    if (!['ready','failed','interrupted'].includes(status)) conflict()
    write('end', { task, status, error })
  }
  // Only unstarted work can change hands. A running request may already have been billed.
  function transfer(tasks, previous, pid) { write('claim', { tasks, previous, pid }) }
  function resume() {
    if (!available()) return []
    const rows = db.prepare(`SELECT task,document AS id,owner,pid,options,expected,source,total FROM translation_runs
      WHERE head=1 AND status='queued' ORDER BY seq,pos`).all()
    const claimed = []
    for (const row of rows) {
      if (row.pid !== -1 && processAlive(row.pid)) continue
      try { transfer([row.task], row.pid, process.pid) } catch (error) {
        if (error.message.includes('Storage version conflict')) continue
        throw error
      }
      claimed.push({ ...row, options: JSON.parse(row.options) })
    }
    return claimed
  }
  function recover(all = false) {
    if (!available()) return
    const rows = db.prepare(`SELECT pid,task,status FROM translation_runs WHERE ${active}`).all()
    const dead = new Set([...new Set(rows.map(row => row.pid))].filter(pid => all || !processAlive(pid)))
    for (const row of rows) if (dead.has(row.pid) && (all || row.status !== 'queued')) {
      try { end(row.task, 'interrupted', '上次翻译中断，已保存完成的批次，请核对后补译。') } catch (error) {
        if (!error.message.includes('Storage version conflict')) throw error
      }
    }
  }
  function latest(id) {
    if (!available()) return
    return db.prepare('SELECT task,status,owner,options,source,paused FROM translation_runs WHERE head=1 AND document=?').get(id)
  }
  function state(task) {
    if (!available()) return
    return db.prepare(`SELECT r.status,r.paused,c.paused AS stopped,s.change_id=r.source AND p.trashed=0 AS valid
      FROM translation_runs r JOIN sources s ON s.id=r.document JOIN papers p ON p.document_id=r.document
      CROSS JOIN translation_control c WHERE r.task=?`).get(task)
  }
  function begin(owner, items) {
    if (!validId(owner)) conflict()
    const rows = items.map(item => ({ ...item, task: newId() }))
    const task = rows.length === 1 ? rows[0].task : newId()
    write('begin', { task, owner, pid: process.pid, items: rows })
    return { task, rows }
  }
  function control(command, id, owner, expected) {
    if (!['pause','resume','cancel'].includes(command)) conflict()
    const prior = id && latest(id)
    if (id && (!prior || prior.owner !== owner || (expected && expected !== prior.task) || !['queued','running'].includes(prior.status))) conflict()
    write('control', { command, task: prior?.task })
    return prior?.task
  }
  function lookup(owner, id) {
    recover()
    if (!exists(db)) return []
    const rows = db.prepare(current + ' WHERE r.owner=? AND batch=? ORDER BY pos').all(owner,id)
    return (rows.length ? rows : db.prepare(current + ' WHERE r.owner=? AND task=?').all(owner,id)).map(job)
  }
  function retry(owner, id) {
    if (!available()) return []
    return db.prepare(`SELECT document,task,options,source FROM translation_runs WHERE head=1 AND owner=? AND ${blocked}
      ${id ? 'AND document=?' : ''} ORDER BY seq,pos LIMIT 500`).all(owner,...(id ? [id] : []))
  }
  function panel(owner) {
    recover()
    return transaction(db, () => {
      const translationQueue = { pending: 0, running: 0 }, jobs = []
      const progress = { total: 0, finished: 0, pending: 0, running: 0, blocked: 0, percent: 0 }
      if (exists(db)) {
        for (const row of db.prepare(`SELECT status,count(*) n FROM translation_runs WHERE ${active} GROUP BY status`).all()) {
          translationQueue[row.status === 'queued' ? 'pending' : 'running'] = row.n
        }
        if (validId(owner)) {
          for (const { status, n } of db.prepare(`SELECT status, count(*) n FROM translation_runs WHERE owner=? AND head=1
              AND status<>'cancelled' GROUP BY status`).all(owner)) {
            progress[({ ready:'finished', queued:'pending', running:'running' })[status] ?? 'blocked'] += n
            progress.total += n
          }
          if (progress.total) progress.percent = Math.round(100 * progress.finished / progress.total)
          const cards = db.prepare(current + ` WHERE r.owner=? AND head=1 AND r.status IN ('queued','running','failed','interrupted')
            ORDER BY seq DESC,pos LIMIT 500`).all(owner)
          const settled = db.prepare(current + ` WHERE r.owner=? AND head=1 AND r.status IN ('ready','cancelled')
            ORDER BY seq DESC,pos LIMIT 20`).all(owner)
          jobs.push(...cards.map(job), ...settled.map(job))
        }
      }
      return { jobs, translationQueue, translationProgress: progress, translationPaused: !!exists(db) && globalPause(db) }
    })
  }
  function usage(id, limit = 50) {
    const summary = { inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, reports: 0 }
    if (!available()) return { summary, recent: [], total: 0 }
    return transaction(db, () => {
      Object.assign(summary, db.prepare(`SELECT input AS inputTokens,output AS outputTokens,total AS totalTokens,calls,reports
        FROM translation_totals WHERE document=?`).get(id))
      const rows = db.prepare(`SELECT document,options,usage,at FROM translation_runs WHERE usage IS NOT NULL
        ${id ? 'AND document=?' : ''} ORDER BY last_usage DESC LIMIT ?`).all(...(id ? [id] : []),limit)
      const recent = rows.map(row => {
        const { provider, model } = JSON.parse(row.options).model
        return { documentId: row.document, provider, model, usage: JSON.parse(row.usage), at: row.at }
      })
      return { summary, recent, total: summary.calls }
    })
  }
  function onlyTranslations(id, version, latest) {
    if (!Number.isSafeInteger(version) || !available()) return false
    const row = db.prepare('SELECT base,latest FROM translation_versions WHERE document=?').get(id)
    return row?.latest === latest && row.base <= version && version < latest
  }
  return { resume, transfer, latest, onlyTranslations, state, begin, control, lookup, retry, recover, panel, usage, end,
    report: (id, model, usage) => write('report', { task: newId(), id, model, usage: toUsage(usage) }),
    start: task => write('start', { task }), publish: (task, expected, result) => write('publish', { task, expected, ...result }),
    meter: (task, usage) => write('meter', { task, usage: toUsage(usage) }) }
}
