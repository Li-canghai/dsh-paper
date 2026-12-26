import { isMainThread, parentPort } from 'node:worker_threads'
import { openJournal } from '../../lib/next-journal.js'
import { schema } from './next-journal-schema.mjs'

function run({ root, mode, name, count, external }) {
  function stop(code) {
    if (!external) process.exit(code)
    // Keep the transaction open at this exact boundary. A missing parent
    // must time out, not accidentally finish the commit.
    process.send({ boundary: mode, pid: process.pid })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000)
    process.exit(74)
  }
  const journal = openJournal(root, { ...schema, apply(db, event, seq) {
    schema.apply(db, event, seq)
    if (mode === 'before-log' && event.label === `${name}:0`) stop(71)
  } })
  // Signal readiness only after each connection is open. The parent releases
  // all writers together, and independently checks the exact labels on disk.
  const receive = fn => (parentPort ?? process).once('message', fn)
  receive(() => {
    if (mode === 'after-log') {
      const exec = journal.db.exec
      journal.db.exec = function (sql) {
        if (sql === 'COMMIT') stop(72)
        return exec.call(this, sql)
      }
    }
    for (let i = 0; i < count; i++) journal.commit({ label: `${name}:${i}`, stop: mode })
    if (mode === 'after-main') stop(73)
    journal.close()
    if (isMainThread) process.disconnect()
  })
  if (parentPort) parentPort.postMessage(process.pid)
  else process.send(process.pid)
}

if (parentPort || process.send) (parentPort ?? process).once('message', run)
