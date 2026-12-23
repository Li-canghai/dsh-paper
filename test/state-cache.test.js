/**
 * `/state` 每 2 秒轮询一次读的那两份文件：state.json 与 tasks.json。
 *
 * 🔴 这里钉的不是「快多少」（benchmark 在别处），而是**缓存不能把数据搞错**：
 *  - 同一份文件两次快照必须是同一个对象（否则缓存等于没做）；
 *  - 本进程写完必须立刻看见新值（不能靠 mtime 去猜自己刚写的那次）；
 *  - 别的宿主写入也必须被试出来（runtime 与状态按 `$DSH_HOME` 共享）；
 *  - 返回的对象是只读的 —— 谁顺手改一下要当场抛错，而不是把缓存改脏。
 */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { PaperRepository } from '../lib/storage.js'
import { createTaskStore } from '../lib/tasks.js'
import { tempRoot } from './helpers.mjs'

test('快照按文件签名缓存，写完立刻作废', async t => {
  const root = tempRoot(t, 'paper-state-cache-')
  const repository = new PaperRepository(root)
  await repository.update(state => { state.settings.parseOcr = false })

  const first = await repository.snapshot()
  const second = await repository.snapshot()
  assert.equal(first, second, '文件没变 → 同一个对象，不重复解析')

  await repository.update(state => { state.settings.parseOcr = true })
  const third = await repository.snapshot()
  assert.notEqual(third, first, '本进程写完 → 立刻换一份')
  assert.equal(third.settings.parseOcr, true)
})

test('别的宿主写入（外部改名落盘）会被签名试出来', async t => {
  const root = tempRoot(t, 'paper-state-cache-external-')
  const repository = new PaperRepository(root)
  await repository.update(state => { state.settings.parseOcr = false })
  const before = await repository.snapshot()
  assert.equal(before.settings.parseOcr, false)

  // 模拟另一个进程直接落盘：内容长度与时间戳都变，签名必然不同。
  const path = join(root, 'state.json')
  const raw = JSON.parse(await readFile(path, 'utf8'))
  raw.settings = { ...raw.settings, parseOcr: true }
  raw.settings.parseLanguage = 'en'
  await writeFile(path, JSON.stringify(raw, null, 2) + '\n', 'utf8')

  const after = await repository.snapshot()
  assert.notEqual(after, before)
  assert.equal(after.settings.parseOcr, true, '外部写的新值必须读得到')
  assert.equal(after.settings.parseLanguage, 'en')
})

test('快照是深冻结的：顺手改一下当场抛错，update() 照常能改', async t => {
  const root = tempRoot(t, 'paper-state-cache-freeze-')
  const repository = new PaperRepository(root)
  await repository.update(state => { state.settings.parseOcr = false })
  const snapshot = await repository.snapshot()

  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.settings), true)
  assert.throws(() => { snapshot.settings.parseOcr = true }, TypeError)
  assert.throws(() => { snapshot.documents['x'] = { id: 'x' } }, TypeError)

  // 写路径不受影响：update 自己读一份未冻结的副本。
  const changed = await repository.update(state => {
    state.documents['x'] = { id: 'x', pdfName: 'x.pdf' }
    return true
  })
  assert.equal(changed, true)
  assert.equal((await repository.snapshot()).documents['x'].pdfName, 'x.pdf')
})

test('任务清单的只读读取同样按签名缓存，写路径不受缓存影响', async t => {
  const root = tempRoot(t, 'paper-tasks-cache-')
  const store = createTaskStore({ root })
  const task = await store.createTask({ kind: 'parse', sessionId: 's-1', label: '批次', items: [{ key: 'a', documentId: 'a'.repeat(64) }] })

  const first = await store.listTasks()
  const second = await store.listTasks()
  // listTasks 每次都会按排序派生一个新数组，所以比的是**条目**：同一个对象 = 没重新读盘解析。
  assert.equal(first[0], second[0], '文件没变 → 复用同一份解析结果')
  assert.equal(Object.isFrozen(first[0]), true, '只读路径交出去的是冻结条目')

  // 写路径：缓存必须让位，不能拿共享数组去 push。
  await store.createTask({ kind: 'parse', sessionId: 's-1', label: '第二批', items: [{ key: 'b', documentId: 'b'.repeat(64) }] })
  const third = await store.listTasks()
  assert.notEqual(third, first)
  assert.equal(third.length, 2)
  assert.ok(third.some(item => item.id === task.id))

  // 冻结的条目被改要报错（而不是把缓存里那份历史改掉）。
  assert.throws(() => { third[0].label = '改一下' }, TypeError)
})
