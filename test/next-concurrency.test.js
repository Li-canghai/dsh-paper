import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, lstatSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import test from 'node:test'
import { openJournal, restoreJournal } from '../lib/next-journal.js'
import { schema } from './fixtures/next-journal-schema.mjs'

const entry = new URL('./fixtures/next-writer.mjs', import.meta.url)
const rows = journal => journal.db.prepare('SELECT label FROM entries ORDER BY seq').all().map(row => row.label)

async function writers(root, kind, jobs) {
  const children = []
  let deadline
  try {
    const ready = jobs.map(job => {
      const child = kind === 'process' ? fork(entry, [], { execArgv: [], windowsHide: true,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }) : new Worker(entry, { execArgv: [] })
      const send = msg => kind === 'process' ? child.send(msg) : child.postMessage(msg)
      let killed = false
      const exited = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => {
          if (job.external && killed && signal === 'SIGKILL') resolve(signal)
          else if (signal) reject(new Error(String(signal)))
          else resolve(code)
        })
      })
      children.push({ child, exited, send })
      return new Promise((resolve, reject) => {
        child.once('message', pid => {
          if (kind === 'process' && pid !== child.pid) return reject(new Error('writer pid mismatch'))
          if (job.external) child.once('message', checkpoint => {
            if (checkpoint?.pid === child.pid && checkpoint.boundary === job.mode) killed = child.kill('SIGKILL')
          })
          resolve(pid)
        })
        exited.then(() => reject(new Error('writer quit before ready')), reject)
        send({ root, ...job })
      })
    })
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('writer timeout')), 30000)
    })
    const pids = await Promise.race([Promise.all(ready), timeout])
    if (kind === 'process') assert.equal(new Set([process.pid, ...pids]).size, jobs.length + 1)
    for (const { send } of children) send('go')
    return await Promise.race([Promise.all(children.map(c => c.exited)), timeout])
  } finally {
    clearTimeout(deadline)
    for (const { child } of children) {
      if (kind === 'thread') await child.terminate()
      else if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    await Promise.allSettled(children.map(c => c.exited))
  }
}

// Read the actual committed positions before openJournal can replay a pending event.
function position(root, file, table) {
  const db = new DatabaseSync(join(root, file), { readOnly: true })
  try { return db.prepare(`SELECT seq FROM ${table} WHERE id=1`).get().seq } finally { db.close() }
}

export async function exercise(kind, external = false) {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  mkdirSync(tmp, { recursive: true })
  assert(lstatSync(tmp).isDirectory() && !relative(tmp, realpathSync.native(tmp)))
  const dir = mkdtempSync(join(tmp, 'journal-race-')), root = join(dir, 'source')
  const first = openJournal(root, schema)
  first.commit({ label: 'start' })
  first.snapshot()
  first.close()
  const jobs = ['one','two','three','four'].map(name => ({ name, count: 16 }))
  assert.deepEqual(await writers(root, kind, jobs), [0,0,0,0])
  const expected = jobs.flatMap(({ name, count }) => Array.from({ length: count }, (_, i) => `${name}:${i}`))
  expected.push('start')
  function check(root) {
    const journal = openJournal(root, schema)
    try {
      assert.equal(journal.verify().seq, expected.length)
      assert.deepEqual(rows(journal).sort(), [...expected].sort())
    } finally { journal.close() }
  }
  check(root)
  for (const [mode, code] of [['before-log',71],['after-log',72],['after-main',73]]) {
    const result = await writers(root, kind, [{ mode, name: mode, count: 1, external }])
    assert.deepEqual(result, [external ? 'SIGKILL' : code])
    const main = expected.length + (mode === 'after-main' ? 1 : 0)
    if (mode !== 'before-log') expected.push(`${mode}:0`)
    assert.equal(position(root, 'main.sqlite', 'journal_cursor_v1'), main)
    assert.equal(position(root, 'recovery.sqlite', 'journal_v1'), expected.length)
    check(root)
  }
  const copy = join(dir, 'recovered')
  restoreJournal(root, copy, schema).close()
  check(copy)
}

test('independent Node processes serialize writes and recover at three exit boundaries', { skip: !!process.versions.electron }, () => exercise('process'))
test('parent kills independent writers at three verified commit boundaries', { skip: !!process.versions.electron }, () => exercise('process', true))
test('worker connections serialize writes and recover at three exit boundaries', () => exercise('thread'))
