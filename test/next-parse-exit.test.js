import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openStore } from '../lib/next-store.js'

test('dead parse owner is interrupted on lookup without retrying or stealing a live job', { skip: !!process.versions.electron }, () => {
  const tmp = join(import.meta.dirname, '..', '.tmp')
  mkdirSync(tmp, { recursive: true })
  assert(lstatSync(tmp).isDirectory() && !relative(tmp, realpathSync.native(tmp)))
  const root = mkdtempSync(join(tmp, 'parse-exit-'))
  const store = openStore(root)
  const spec = { id: 'a'.repeat(64), owner: 'home', source: 'local', name: 'test.pdf' }
  try {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', [
      `import { openStore } from '${new URL('../lib/next-store.js', import.meta.url).href}'`,
      'const store = openStore(process.argv[1])',
      'const task = store.parseTasks.begin(JSON.parse(process.argv[2]))',
      `store.parseTasks.move(task, 'running')`,
      `const rows = store.exportQueue.add('home', ['a','b'].map(name => ({ name, digest: 'b'.repeat(64), path: name, target: name }))).selected`,
      `const job = store.exportQueue.begin('home', 'export', rows)`,
      `store.exportQueue.move(job.items[0].task, 'running')`,
      'process.exit(37)',
    ].join('\n'), root, JSON.stringify(spec)], { windowsHide: true, encoding: 'utf8', timeout: 20000 })
    if (child.error) throw child.error
    assert.equal(child.status, 37, child.stderr)
    const db = new DatabaseSync(join(root, 'db', 'main.sqlite'), { readOnly: true })
    let row
    try { row = db.prepare('SELECT task,pid,status FROM parse_tasks').get() } finally { db.close() }
    assert.equal(row.pid, child.pid)
    assert.equal(row.status, 'running')
    const exports = store.exportQueue.list('home')
    assert.deepEqual(exports.map(item => item.status), ['interrupted','pending'])
    assert.equal(store.exportQueue.lookup('home', exports[1].task)[0].status, 'interrupted')
    const status = store.parseTasks.get(row.task, spec.owner)
    assert.equal(status.status, 'interrupted')
    assert.equal(store.parseTasks.get(row.task, spec.owner).version, status.version)
    assert.equal(store.get(spec.id), null)
    const retry = store.parseTasks.begin(spec)
    assert.notEqual(retry, row.task)
    assert.equal(store.parseTasks.get(retry, spec.owner).status, 'queued')
    store.parseTasks.move(retry, 'cancelled')
  } finally { store.close() }
})
