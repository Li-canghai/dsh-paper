import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { rebuildIndex, syncIndex } from '../lib/search-index.js'
import { tempRoot } from './helpers.mjs'

/**
 * 对齐的写锁**只覆盖落盘**，不覆盖读文件与切词。
 *
 * 🔴 判据必须是**另一个进程**：`node:sqlite` 是同步 API，主进程持写事务时事件循环被堵住，
 * 同进程的定时器根本跑不到 —— 那样量到的是探针自己的阻塞，会给出「全 busy」的假结论。
 *
 * 🔴 判据也必须是**窗口内的成功数**，不能是「整个探针期间的累计成功数」：探针跑 2.5 秒
 * 而同步只占其中几百毫秒，累计数在两种实现下都大于零 —— 那样写出来的断言永远成立，
 * 反向验证时果然没红。这里让子进程记下每次成功的时刻，只数落在 [开始同步, 同步结束]
 * 这个窗口里的。
 */

const CHILD = `
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(process.argv[2])
db.exec('PRAGMA busy_timeout=0')
const successes = []
let busy = 0
process.send('ready')
const end = Date.now() + Number(process.argv[3])
// 🔴 睡眠必须真的让出 CPU。忙等（\`while (Date.now() < at)\`）会占满一个核，
// 与同时跑的其它测试抢时间片 —— 实测并发跑整个套件时，子进程在同步窗口里
// 一次都抢不到执行机会，于是「窗口内 0 次成功」被误读成「写锁覆盖了整段对齐」。
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const sleep = ms => Atomics.wait(sleeper, 0, 0, ms)
while (Date.now() < end) {
  try {
    db.prepare("INSERT OR REPLACE INTO metadata(key,value) VALUES ('probe',?)").run(String(Date.now()))
    successes.push(Date.now())
  } catch { busy++ }
  sleep(2)
}
db.close()
console.log(JSON.stringify({ successes, busy }))
`

async function corpus(root, count) {
  const md = join(root, 'md')
  await mkdir(md, { recursive: true })
  const documents = []
  for (let index = 0; index < count; index += 1) {
    const markdownPath = join(md, index + '.md')
    await writeFile(markdownPath, '<!-- b:b' + index + ' -->\n' + ('entropy semantics ' + index + ' ').repeat(200))
    documents.push({ documentId: index.toString(16).padStart(64, '0'), markdownPath, pdfName: 'P' + index, title: 'T' + index })
  }
  return documents
}

test('对齐期间另一个进程仍能写入：写锁只覆盖落盘那一段', async t => {
  const root = tempRoot(t, 'dsh-paper-sync-lock-')
  const documents = await corpus(root, 1500)
  await rebuildIndex({ root, documents })
  // 全部改过：下一次对齐必须逐篇重读、重切词，那正是原先被写锁覆盖的慢活。
  for (const document of documents) {
    await writeFile(document.markdownPath, '<!-- b:b0 -->\n' + ('changed entropy ' + document.title + ' ').repeat(200))
  }
  const childPath = join(root, 'probe-child.mjs')
  await writeFile(childPath, CHILD)
  const child = spawn(process.execPath, [childPath, join(root, 'index', 'search.sqlite'), '4000'], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'] })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  const closed = once(child, 'close')
  // 等另一个进程确实开好数据库，不能把启动调度时间算进持锁时间。
  const [status] = await Promise.race([once(child, 'message'), closed])
  assert.equal(status, 'ready')

  const started = Date.now()
  await syncIndex({ root, documents })
  const finished = Date.now()

  assert.equal((await closed)[0], 0)
  const { successes } = JSON.parse(output.trim() || '{"successes":[]}')
  const inside = successes.filter(at => at >= started && at <= finished)
  assert.ok(inside.length > 0,
    '同步窗口 [' + started + ', ' + finished + ']（' + (finished - started) + 'ms）内另一个进程一次都没写成 —— '
    + '写锁仍然覆盖着读文件与切词（窗口内成功 ' + inside.length + ' / 全程成功 ' + successes.length + '）')
})
