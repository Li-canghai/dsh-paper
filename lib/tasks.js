/**
 * durable 任务清单(tasks.json)。
 *
 * 🔴 这里不写任何进度数字:item 上没有 status 字段,整个文件里也没有任何 ready/running 计数。
 * 逐篇的解析状态在 state.json 的 jobs 里,而且那份已经 durable(D78);
 * 在 tasks.json 再存一份就是两个真相源 —— 不一致时没有谁是权威,也没有收敛路径(D85,刻意如此)。
 * 本文件只回答「哪些文件被排进了这个任务」,「干到哪一步」由调用方在读取时用
 * summarizeTask(task, jobs) 从 jobs 现算。
 *
 * 与 storage.js 的关系:刻意零依赖 storage 本身。原子写与退避重试照抄它的实现
 * (同样要面对 Windows 上的 EPERM/EBUSY 抖动与多宿主并发),但不 import 它 ——
 * 任务清单比论文状态更靠前,一份写坏的 state.json 不该连累任务登记这条路径。
 * 锁例外:共用 file-lock.js 的带租约实现。锁的判据只该有一份,两处各写一遍正是
 * 「活锁被按 mtime 抢走」这类缺陷的温床。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireFileLock } from './file-lock.js'

export const TASKS_SCHEMA_VERSION = 1
// 上限是防呆:一次几百篇的批量登记应该被拆成多个任务,而不是把 tasks.json 撑成一个数据库。
export const MAX_TASK_ITEMS = 500
export const MAX_TASK_LABEL = 200

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// 与 storage.js 同因:Windows 上「写临时文件再 rename 覆盖」会被杀软扫描或并发读取短暂挡住,
// 报 EPERM/EBUSY/EACCES(POSIX 上不会)。这不是损坏,重试即可 ——
// 不重试的话一次抖动就会让整批任务登记失败。
const REPLACE_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const REPLACE_ATTEMPTS = 10

async function replaceFile(temporary, path) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, path)
      return
    } catch (error) {
      if (attempt >= REPLACE_ATTEMPTS || !REPLACE_RETRY_CODES.has(error?.code)) throw error
      await wait(20 * (attempt + 1))
    }
  }
}

/**
 * .tasks.lock —— 与 .state.lock 分开的两把锁。
 * 分开是刻意的:state.json 每次解析进展都要写,任务清单只在登记/改名时写;
 * 共用一把锁会让「登记一个任务」被「正在写论文状态」阻塞,反过来也一样。
 * 两份文件之间没有跨文件一致性要求,没有必要互相串行。
 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`dsh-paper 任务缺少必需的 ${field}(必须是非空字符串)`)
  }
  return value
}

/** 校验 + 定型。超限一律抛错而不是静默截断 —— 静默截断会让模型以为全都排上了。 */
function buildTask({ kind, sessionId, label, items } = {}) {
  const kindText = requireText(kind, 'kind')
  const sessionText = requireText(sessionId, 'sessionId')
  const labelText = requireText(label, 'label')
  if (!Array.isArray(items) || items.length === 0) {
    const size = Array.isArray(items) ? items.length : '非数组'
    throw new Error(`dsh-paper 任务的 items 至少要有 1 条(上限 ${MAX_TASK_ITEMS} 条),收到 ${size}`)
  }
  if (items.length > MAX_TASK_ITEMS) {
    throw new Error(`dsh-paper 任务的 items 超过上限 ${MAX_TASK_ITEMS} 条,收到 ${items.length} 条`)
  }
  const now = new Date().toISOString()
  return {
    // 与 jobId 不同层:任务 ID 不随宿主重启变化,永久标识这次登记。
    id: `task-${randomUUID()}`,
    kind: kindText,
    sessionId: sessionText,
    // label 只用于显示,超长截断而不抛错:为一行展示文字拒掉整次登记不值得。
    label: labelText.length > MAX_TASK_LABEL ? labelText.slice(0, MAX_TASK_LABEL) : labelText,
    createdAt: now,
    updatedAt: now,
    items: items.map((item, index) => {
      if (!item || typeof item !== 'object' || typeof item.key !== 'string' || item.key.trim() === '') {
        throw new Error(`dsh-paper 任务的 items[${index}] 缺少字符串 key`)
      }
      // 浅拷贝:调用方之后改动自己那个对象,不该影响已经入队的内容。
      return { ...item }
    }),
  }
}

export function createTaskStore({ root, logger } = {}) {
  const path = join(root, 'tasks.json')
  const lockPath = join(root, '.tasks.lock')
  // tail 负责同进程内的顺序:mkdir 锁是跨进程的,同进程里的并发调用只会互相抢锁
  // (抢不到就 50ms 一退避),排队比互抢更快、也更可预测。
  let tail = Promise.resolve()

  const warn = message => { try { logger?.warn?.(message) } catch {} }

  function serialize(operation) {
    const result = tail.then(operation)
    // 队列尾部只关心「上一个已经结束」;失败由 result 交给调用方,不能毒化后面的调用。
    tail = result.then(() => {}, () => {})
    return result
  }

  function withLock(operation) {
    return serialize(async () => {
      const lease = await acquireFileLock(lockPath, { message: 'dsh-paper 任务清单正被另一个宿主占用,请稍后重试' })
      try {
        // 交给 operation 一个"提交前自证":锁在排队期间被判死、被别的实例接管时,
        // 这一轮读改写必须整段作废,而不是把旧清单写回去。
        return await operation(() => lease.assertOwned())
      } finally {
        await lease.release()
      }
    })
  }

  /**
   * 读失败一律当空。tasks.json 是派生 UI 状态,重建代价只是模型重新登记一次;
   * 让一个坏文件把整个插件拦在启动之外,是拿最贵的东西去换最便宜的东西。
   */
  async function readTasks() {
    let raw
    try {
      raw = await readFile(path, 'utf8')
    } catch {
      return []
    }
    let value
    try {
      value = JSON.parse(raw)
    } catch (error) {
      warn(`tasks.json 不是合法 JSON,按空处理:${error?.message ?? error}`)
      return []
    }
    if (!value || typeof value !== 'object' || !Array.isArray(value.tasks)) {
      warn('tasks.json 结构不对(tasks 不是数组),按空处理')
      return []
    }
    return value.tasks.filter(task => task && typeof task === 'object')
  }

  /**
   * 只读路径用的**带签名缓存**的读取。
   *
   * 🔴 `/state` 每 2 秒轮询一次，每次都要用任务清单把 documentId 反查成 taskId；那份文件
   * 在本机是 87 KB，每拍重读重解是白花的钱。缓存判据与 storage.js 的 state 快照同款
   * （mtime + ctime + size）：写盘走 rename，每次都是新 inode。
   *
   * 写路径（`createTask` / `updateTask` / `forgetDocument`）**必须继续用不带缓存的
   * `readTasks()`**：它们会就地 push / 替换元素，读到共享数组就等于把缓存改脏。
   * 返回的条目已深冻结 —— 谁顺手改一下会当场抛错，而不是让下一拍读到被改过的历史。
   */
  let shared
  async function readTasksShared() {
    let signature
    try {
      const info = await stat(path)
      signature = `${info.mtimeMs}:${info.ctimeMs}:${info.size}`
    } catch {
      signature = 'missing'
    }
    if (shared !== undefined && shared.signature === signature) return shared.tasks
    const tasks = deepFreeze(await readTasks())
    shared = { signature, tasks }
    return tasks
  }

  async function writeTasks(tasks) {
    await mkdir(root, { recursive: true })
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: TASKS_SCHEMA_VERSION, tasks }, null, 2)}\n`, 'utf8')
    await replaceFile(temporary, path)
    // 自己刚写的那次不靠签名去猜，与 storage.js 的 update() 同一口径。
    shared = undefined
  }

  async function createTask(spec = {}) {
    // 先校验再排队:参数是调用方写错的,不值得占一次锁的排队位置,也不该把坏数据带进读-改-写。
    const task = buildTask(spec)
    return withLock(async commit => {
      const tasks = await readTasks()
      tasks.push(task)
      await commit()
      await writeTasks(tasks)
      return task
    })
  }

  async function getTask(taskId) {
    const tasks = await readTasksShared()
    return tasks.find(task => task?.id === taskId)
  }

  async function listTasks({ sessionId, limit } = {}) {
    const tasks = await readTasksShared()
    const selected = tasks
      .map((task, index) => ({ task, index }))
      .filter(({ task }) => sessionId === undefined || task.sessionId === sessionId)
      .sort((left, right) => {
        const byTime = String(right.task.createdAt ?? '').localeCompare(String(left.task.createdAt ?? ''))
        // 同一毫秒内登记的几条时间戳完全相同,稳定排序会把旧的那条留在前面 ——
        // 用落盘顺序兜底,让「倒序」在时间戳并列时也成立(后写的更新)。
        return byTime !== 0 ? byTime : right.index - left.index
      })
      .map(({ task }) => task)
    return Number.isInteger(limit) && limit >= 0 ? selected.slice(0, limit) : selected
  }

  async function updateTask(taskId, mutator) {
    if (typeof mutator !== 'function') throw new Error('dsh-paper updateTask 需要一个 mutator 函数')
    return withLock(async commit => {
      const tasks = await readTasks()
      const index = tasks.findIndex(task => task?.id === taskId)
      // 找不到不是异常:任务可能已经被另一个宿主清掉了,调用方按 undefined 处理即可。
      if (index === -1) return undefined
      // 交给 mutator 的是深拷贝。mutator 抛错时下面的写盘一行都不会执行,
      // 半改的状态既不会落盘,也不会顺着返回值漏给调用方。
      const draft = structuredClone(tasks[index])
      mutator(draft)
      draft.updatedAt = new Date().toISOString()
      tasks[index] = draft
      await commit()
      await writeTasks(tasks)
      return draft
    })
  }

  /**
   * 把某篇论文从所有任务清单里摘掉，返回**改动过的任务数**。
   *
   * 🔴 永久删除必须连任务清单一起清：item 上带着 documentId，留着就是对一篇已经不存在的
   * 论文的残留引用。摘空的任务（items 归零）整条丢掉 —— 一个没有任何条目的任务只是
   * 一条无处可点的卡片。改不到任何任务时不写盘（避免为一次无关的删除重写整份清单）。
   */
  async function forgetDocument(documentId) {
    const id = typeof documentId === 'string' ? documentId : ''
    if (id === '') return 0
    return withLock(async commit => {
      const tasks = await readTasks()
      let changed = 0
      const next = []
      for (const task of tasks) {
        const items = Array.isArray(task?.items) ? task.items : []
        if (!items.some(item => item?.documentId === id)) { next.push(task); continue }
        changed += 1
        const kept = items.filter(item => item?.documentId !== id)
        if (kept.length > 0) next.push({ ...task, items: kept, updatedAt: new Date().toISOString() })
      }
      if (changed > 0) { await commit(); await writeTasks(next) }
      return changed
    })
  }

  return { createTask, getTask, listTasks, updateTask, forgetDocument, path }
}

/** 深冻结（只含 JSON 解析产物，不带环）。见 readTasksShared 的注释。 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/** 与 index.js 的 jobKindOf 同款一行:只有 translate 是另一类,其余都按 parse 归。 */
function jobKindOf(job) {
  return job?.kind === 'translate' ? 'translate' : 'parse'
}

/**
 * 从 jobs(state.json 的 jobs 对象,{ jobId: job })现算任务进度。
 *
 * 「最新一条」的口径与 index.js 的 summarizeProgress 完全一致:同一个 documentId 可能留下多轮记录
 * (旧的那条 failed、重试后的那条 ready),只有最新一条代表当前真相。
 *
 * item 没有 documentId、或该文档在 jobs 里一条都没有 → blocked:
 * 登记过但宿主还没给出队列位置,对用户来说就是「卡着」,报 running 是谎报。
 */
export function summarizeTask(task, jobs) {
  const items = Array.isArray(task?.items) ? task.items : []
  const newest = new Map()
  for (const job of Object.values(jobs ?? {})
    .filter(job => jobKindOf(job) === 'parse' && typeof job.documentId === 'string' && job.documentId !== '')
    .sort((left, right) => String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? '')))) {
    if (!newest.has(job.documentId)) newest.set(job.documentId, job)
  }
  const counts = { ready: 0, running: 0, pending: 0, blocked: 0 }
  for (const item of items) {
    const documentId = typeof item?.documentId === 'string' ? item.documentId : ''
    const job = documentId === '' ? undefined : newest.get(documentId)
    if (job?.status === 'ready') counts.ready += 1
    else if (job?.status === 'running') counts.running += 1
    else if (job?.status === 'queued') counts.pending += 1
    else counts.blocked += 1
  }
  const total = items.length
  return {
    total,
    ...counts,
    percent: total === 0 ? 0 : Math.round((counts.ready / total) * 100),
    done: total > 0 && counts.ready === total,
  }
}
