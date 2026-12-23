import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import {
  MAX_TASK_ITEMS,
  MAX_TASK_LABEL,
  TASKS_SCHEMA_VERSION,
  createTaskStore,
  summarizeTask,
} from '../lib/tasks.js'
import { tempRoot } from './helpers.mjs'

/**
 * 🔴 清理走 helpers 的 `tempRoot`，不用 `rmSync`。
 *
 * `tasks.js` 的写盘是**异步**的（临时文件 + rename）。同步 `rmSync` 既不重试也不等它落定，
 * Windows 上文件句柄还在就会被删成 `ENOTEMPTY` —— 表现为 after 钩子失败、整条用例判 red。
 * `tempRoot` 的 `rm` 带 `maxRetries`，且与套件里其它目录用同一条口径。
 */
function makeStore(t) {
  const root = tempRoot(t, 'dsh-paper-tasks-')
  const store = createTaskStore({ root })
  return { root, store }
}

function readRaw(store) {
  return JSON.parse(readFileSync(store.path, 'utf8'))
}

// documentId 缺省时不要写成 undefined:JSON 往返会把它丢掉,断言两边就不对称了。
const item = (key, documentId) => ({
  key,
  label: key,
  ...(documentId === undefined ? {} : { documentId }),
  pdfPath: `/tmp/${key}.pdf`,
})

test('createTask 落盘:文件存在、可解、schemaVersion 与 id 形状都对', async t => {
  const { store } = makeStore(t)
  const task = await store.createTask({
    kind: 'pdf-analysis',
    sessionId: 'session-a',
    label: '解析 3 篇论文',
    items: [item('k1'), item('k2', 'doc-2')],
  })

  assert.match(task.id, /^task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(task.kind, 'pdf-analysis')
  assert.equal(task.sessionId, 'session-a')
  assert.equal(task.createdAt, task.updatedAt)

  const raw = readRaw(store)
  assert.equal(raw.schemaVersion, TASKS_SCHEMA_VERSION)
  assert.equal(raw.tasks.length, 1)
  assert.equal(raw.tasks[0].id, task.id)
  assert.deepEqual(raw.tasks[0].items, task.items)
  // 进度绝不出现在文件里(两个真相源)。
  assert.equal('status' in raw.tasks[0].items[0], false)
  assert.equal(raw.tasks[0].items[0].status, undefined)
})

test('createTask 拒绝非法入参', async t => {
  const { store } = makeStore(t)
  const base = { kind: 'pdf-analysis', sessionId: 'session-a', label: '任务' }

  await assert.rejects(
    () => store.createTask({ ...base, items: [] }),
    error => /1 条/.test(error.message) && new RegExp(String(MAX_TASK_ITEMS)).test(error.message),
  )
  await assert.rejects(
    () => store.createTask({
      ...base,
      items: Array.from({ length: MAX_TASK_ITEMS + 1 }, (_, index) => item(`k${index}`)),
    }),
    error => new RegExp(String(MAX_TASK_ITEMS)).test(error.message),
  )
  await assert.rejects(
    () => store.createTask({ ...base, items: [{ label: '缺 key', pdfPath: '/tmp/a.pdf' }] }),
    /key/,
  )
  await assert.rejects(() => store.createTask({ ...base, kind: '', items: [item('k1')] }), /kind/)
  await assert.rejects(() => store.createTask({ ...base, sessionId: '', items: [item('k1')] }), /sessionId/)
  // 校验发生在写盘之前:一次都没落盘,文件根本不该存在。
  assert.throws(() => readRaw(store))
})

test('label 超长只截断,不抛', async t => {
  const { store } = makeStore(t)
  const task = await store.createTask({
    kind: 'pdf-analysis',
    sessionId: 'session-a',
    label: 'x'.repeat(MAX_TASK_LABEL + 50),
    items: [item('k1')],
  })
  assert.equal(task.label.length, MAX_TASK_LABEL)
  assert.equal(readRaw(store).tasks[0].label.length, MAX_TASK_LABEL)
})

test('getTask 找不到返回 undefined', async t => {
  const { store } = makeStore(t)
  await store.createTask({ kind: 'pdf-analysis', sessionId: 'session-a', label: '任务', items: [item('k1')] })
  assert.equal(await store.getTask('task-不存在'), undefined)
})

test('listTasks 按 createdAt 倒序,并支持 sessionId 过滤', async t => {
  const { store } = makeStore(t)
  const first = await store.createTask({
    kind: 'pdf-analysis', sessionId: 'session-a', label: '第一个', items: [item('a1')],
  })
  const second = await store.createTask({
    kind: 'pdf-analysis', sessionId: 'session-b', label: '第二个', items: [item('b1')],
  })
  const third = await store.createTask({
    kind: 'pdf-analysis', sessionId: 'session-a', label: '第三个', items: [item('a2')],
  })

  // 同一毫秒内连写三条:时间戳会并列,所以这里断言的是「新写的在前」而不是时间戳大小。
  const all = await store.listTasks()
  assert.deepEqual(all.map(task => task.id), [third.id, second.id, first.id])

  const scoped = await store.listTasks({ sessionId: 'session-a' })
  assert.deepEqual(scoped.map(task => task.id), [third.id, first.id])

  assert.equal((await store.listTasks({ limit: 1 })).length, 1)
})

test('updateTask 成功 / 找不到 / mutator 抛错时不落盘', async t => {
  const { store } = makeStore(t)
  const task = await store.createTask({
    kind: 'pdf-analysis', sessionId: 'session-a', label: '原标签', items: [item('k1')],
  })

  const updated = await store.updateTask(task.id, draft => { draft.label = '新标签' })
  assert.equal(updated.label, '新标签')
  assert.equal((await store.getTask(task.id)).label, '新标签')

  assert.equal(await store.updateTask('task-不存在', draft => { draft.label = '没人要' }), undefined)

  const before = readFileSync(store.path, 'utf8')
  await assert.rejects(
    () => store.updateTask(task.id, draft => { draft.label = '半改'; throw new Error('mutator 故意抛错') }),
    /mutator 故意抛错/,
  )
  // mutator 抛错必须在写盘之前中止:文件逐字节不变,内存里那份也不是被改过的中间态。
  assert.equal(readFileSync(store.path, 'utf8'), before)
  assert.equal((await store.getTask(task.id)).label, '新标签')
})

test('tasks.json 坏掉时当空处理,不抛也不拦住登记', async t => {
  const { store } = makeStore(t)
  await store.createTask({ kind: 'pdf-analysis', sessionId: 'session-a', label: '先有一条', items: [item('k1')] })

  writeFileSync(store.path, '{ not json', 'utf8')
  const afterBrokenJson = await store.createTask({
    kind: 'pdf-analysis', sessionId: 'session-a', label: '坏 JSON 之后', items: [item('k2')],
  })
  assert.equal((await store.listTasks()).length, 1, '旧内容应当被整个丢弃')
  assert.equal((await store.listTasks())[0].id, afterBrokenJson.id)
  assert.equal((await store.getTask(afterBrokenJson.id)).label, '坏 JSON 之后')

  writeFileSync(store.path, '[1,2,3]', 'utf8')
  const afterWrongShape = await store.createTask({
    kind: 'pdf-analysis', sessionId: 'session-a', label: '顶层是数组之后', items: [item('k3')],
  })
  assert.equal((await store.listTasks()).length, 1)
  assert.equal((await store.getTask(afterWrongShape.id)).label, '顶层是数组之后')
})

test('并发 createTask 全部落盘', async t => {
  const { root, store } = makeStore(t)
  // 语义:同进程内的写操作靠 tail promise 串行化 —— 后一个只有在前一个的
  // 「读文件 → 改 → 写文件」整体结束之后才开始读文件。
  // 跨进程那层由 .tasks.lock 保证;同进程这一步本可以靠抢锁(抢不到就 50ms 退避)兜住,
  // 但排队没有竞争也不需要等退避,五次 read-modify-write 不会互相覆盖。
  const created = await Promise.all(Array.from({ length: 5 }, (_, index) => store.createTask({
    kind: 'pdf-analysis',
    sessionId: 'session-a',
    label: `并发 ${index}`,
    items: [item(`c${index}`)],
  })))

  const tasks = await store.listTasks()
  assert.equal(tasks.length, 5)
  assert.deepEqual(new Set(tasks.map(task => task.id)), new Set(created.map(task => task.id)))
  assert.equal(new Set(tasks.map(task => task.label)).size, 5)
  assert.equal(readRaw(store).tasks.length, 5)
  // 队列没被毒化:并发之后单发依旧成功。
  await store.createTask({ kind: 'pdf-analysis', sessionId: 'session-a', label: '并发之后', items: [item('c9')] })
  assert.equal((await store.listTasks()).length, 6)
  // 锁目录与临时文件都必须清干净,否则下一次启动会被 stale 判定拖着走。
  assert.deepEqual(readdirSync(root).sort(), ['tasks.json'])
})

const job = (documentId, status, createdAt, kind = 'parse') => ({ id: `${kind}-${documentId}-${createdAt}`, kind, documentId, status, createdAt })

const taskWith = items => ({ id: 'task-x', items })

test('summarizeTask:空 items', () => {
  assert.deepEqual(
    summarizeTask(taskWith([]), {}),
    { total: 0, ready: 0, running: 0, pending: 0, blocked: 0, percent: 0, done: false },
  )
})

test('summarizeTask:ready / running / blocked 各一条', () => {
  const summary = summarizeTask(
    taskWith([{ documentId: 'doc-1' }, { documentId: 'doc-2' }, { documentId: 'doc-3' }]),
    {
      j1: job('doc-1', 'ready', '2026-01-01T00:00:00.000Z'),
      j2: job('doc-2', 'running', '2026-01-01T00:00:01.000Z'),
      j3: job('doc-3', 'failed', '2026-01-01T00:00:02.000Z'),
    },
  )
  assert.deepEqual(summary, { total: 3, ready: 1, running: 1, pending: 0, blocked: 1, percent: 33, done: false })
})

test('summarizeTask:全 ready 才算完成', () => {
  const summary = summarizeTask(
    taskWith([{ documentId: 'doc-1' }, { documentId: 'doc-2' }]),
    {
      j1: job('doc-1', 'ready', '2026-01-01T00:00:00.000Z'),
      j2: job('doc-2', 'ready', '2026-01-01T00:00:01.000Z'),
    },
  )
  assert.deepEqual(summary, { total: 2, ready: 2, running: 0, pending: 0, blocked: 0, percent: 100, done: true })
})

test('summarizeTask:没 key 的 job 不算数', () => {
  const summary = summarizeTask(
    taskWith([{ key: 'k1', pdfPath: '/tmp/a.pdf' }, { documentId: 'doc-9' }]),
    { j1: job('doc-9', 'ready', '2026-01-01T00:00:00.000Z') },
  )
  // 没有 documentId 的 item 直接算 blocked:它连队列位置都还没有。
  assert.deepEqual(summary, { total: 2, ready: 1, running: 0, pending: 0, blocked: 1, percent: 50, done: false })
})

test('summarizeTask:同一 documentId 取最新一条', () => {
  const items = [{ documentId: 'doc-1' }]
  const summary = summarizeTask(taskWith(items), {
    // 重试前的失败记录必须被它之后的 ready 覆盖 —— 这是整条链路的进度口径。
    j1: job('doc-1', 'failed', '2026-01-01T00:00:00.000Z'),
    j2: job('doc-1', 'ready', '2026-01-01T00:00:05.000Z'),
  })
  assert.deepEqual(summary, { total: 1, ready: 1, running: 0, pending: 0, blocked: 0, percent: 100, done: true })

  // 反过来(最新一条是 failed)也算 blocked,免得"有旧 ready 就算完成"。
  const reversed = summarizeTask(taskWith(items), {
    j1: job('doc-1', 'ready', '2026-01-01T00:00:00.000Z'),
    j2: job('doc-1', 'failed', '2026-01-01T00:00:05.000Z'),
  })
  assert.deepEqual(reversed, { total: 1, ready: 0, running: 0, pending: 0, blocked: 1, percent: 0, done: false })
})

test('summarizeTask:只看 parse,translate 不算进度', () => {
  const summary = summarizeTask(taskWith([{ documentId: 'doc-1' }]), {
    j1: job('doc-1', 'ready', '2026-01-01T00:00:00.000Z', 'translate'),
  })
  assert.deepEqual(summary, { total: 1, ready: 0, running: 0, pending: 0, blocked: 1, percent: 0, done: false })
})

test('summarizeTask:queued 算 pending', () => {
  const summary = summarizeTask(taskWith([{ documentId: 'doc-1' }]), {
    j1: job('doc-1', 'queued', '2026-01-01T00:00:00.000Z'),
  })
  assert.deepEqual(summary, { total: 1, ready: 0, running: 0, pending: 1, blocked: 0, percent: 0, done: false })
})
