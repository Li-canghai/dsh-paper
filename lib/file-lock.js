// lib/file-lock.js —— 跨进程的目录锁：带持有者身份、租约与 fencing 校验。
//
// 只解决一件事：**一把锁在持有者还活着的时候不能被别人抢走，被抢走之后旧持有者也不能再提交。**
//
// 锁的形态是 `mkdir` 出来的目录（POSIX 与 Windows 上都原子），目录里一个 `owner` 文件记
// `{ id, at }`：id 是这一届持有者的身份，at 是最近一次心跳的时间。
//
// 🔴 为什么不能只看目录 mtime：mtime 只在**建目录**和**增删子项**时变，跟持有者是否还活着没有
// 关系。按"目录 30 秒没变就判死"来抢，等于把一次长操作（大库整理、慢磁盘）判成崩溃，而旧持有者
// 醒来后照样提交自己的旧快照 —— 那就是丢更新。心跳把"活着"这件事实体化：还在跑就一直在续，
// 真崩了就没人心跳，租约自然过期。
//
// 🔴 为什么 release / 提交前都要校验 id：抢锁与释放都是"删别人的目录"，一旦混淆就是互相踩。
// 旧持有者迟到释放时若不看身份，删掉的是**新持有者**的锁，第三个进程照样能进来。

import { hostname } from 'node:os'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs'
import { mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { threadId } from 'node:worker_threads'

/** 锁目录里记录持有者身份与心跳的文件名。 */
export const LOCK_OWNER_FILE = 'owner'

/**
 * 租约时长：超过这么久没有心跳就认为持有者已经不在了。
 *
 * 必须远大于一次正常的持锁时长（一次读改写通常是毫秒级），否则慢磁盘上会误抢；
 * 也不能太长，否则崩溃的持有者会让后来者干等。
 */
export const DEFAULT_LOCK_STALE_MS = 30 * 1000

/**
 * 心跳间隔。取租约的 1/7 左右：留足余量，让一次抖动（GC、磁盘排队）不会把活锁判死。
 */
export const DEFAULT_LOCK_HEARTBEAT_MS = 4 * 1000

const DEFAULT_ATTEMPTS = 80
const DEFAULT_RETRY_MS = 50

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// Windows 上扫描或读文件的句柄可能短暂挡住改名与目录操作。
const SHARING_ATTEMPTS = 5
const sharingConflict = code => code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'

function warnCleanup(code, resource, error) {
  process.emitWarning(`dsh-paper ${resource}清理失败：${error}`, { code, detail: error?.stack })
}

/**
 * 写持有者记录：**先落临时文件、再 rename 覆盖**，不做就地覆盖。
 *
 * 🔴 就地 `writeFile` 不是原子写：写端在截断与写完之间留着一个「文件只有半截」的窗口，
 * 而读端（另一进程的 {@link readOwner}，或本进程下一轮心跳）随时可能撞进去。
 * 实测 3000ms / 389 次读里出现 6 次 JSON 解析失败 —— 单看像噪声，后果却是
 * `assertOwned` 把「文件被我读坏了」当成「锁已经不是我的」，于是**活着的持有者被判死**。
 *
 * 写入失败必须通知调用方：初次落盘失败不能返回有效租约，续租失败不能继续提交。
 */
async function writeOwner(path, id, previousId, isOpen = () => true) {
  const temporary = join(path, `.owner.${process.pid}.${randomBytes(12).toString('hex')}.tmp`)
  const destination = join(path, LOCK_OWNER_FILE)
  const publish = async () => {
    await writeFile(temporary, JSON.stringify({ id, at: Date.now() }), 'utf8')
    // 调用方持有短仲裁锁。首次发布要求 owner 缺席，续租要求仍是同一届；退避后重新确认。
    for (let attempt = 1; ; attempt += 1) {
      if (!isOpen()) return false
      const owner = await readOwner(path)
      if (owner?.id !== previousId || !isOpen()) return false
      const [replacement] = await Promise.allSettled([rename(temporary, destination)])
      if (replacement.status === 'fulfilled') return true
      if (!sharingConflict(replacement.reason?.code) || attempt === SHARING_ATTEMPTS) throw replacement.reason
      await wait(10 * attempt)
    }
  }
  const [outcome] = await Promise.allSettled([publish()])
  if (outcome.status === 'fulfilled' && outcome.value) return true

  // 失败只清理本次临时文件，现有 owner 与原异常保留。
  const [cleanup] = await Promise.allSettled([rm(temporary, { force: true })])
  if (cleanup.status === 'rejected') {
    warnCleanup('DSH_PAPER_OWNER_CLEANUP', '持有者临时文件', cleanup.reason)
  }
  if (outcome.status === 'rejected') throw outcome.reason
  return false
}

// 只有确实不存在才返回空。仅扫描仲裁目录时重试共享冲突，owner 读取不重试。
function optionalEntry(read, path, options, attempts = 1) {
  return new Promise((resolve, reject) => {
    const run = remaining => read(path, options, (error, entry) => {
      if (error?.code === 'ENOENT') resolve(undefined)
      else if (remaining > 1 && sharingConflict(error?.code)) setTimeout(run, 10, remaining - 1)
      else if (error) reject(error)
      else resolve(entry)
    })
    run(attempts)
  })
}

const guardEntries = path => optionalEntry(readdir, path, 'utf8', SHARING_ATTEMPTS)

async function readOwner(path) {
  const raw = await optionalEntry(readFile, join(path, LOCK_OWNER_FILE), 'utf8')
  if (raw === undefined) return undefined
  const parsed = JSON.parse(raw)
  if (typeof parsed?.id !== 'string' || !parsed.id || !Number.isFinite(parsed.at)) {
    throw new Error('dsh-paper 的锁记录无效，无法确认持有者')
  }
  return parsed
}

/**
 * 没有 owner 记录的目录，宽限期一过就判死。
 *
 * 🔴 不能直接判死：`mkdir` 成功与 `writeOwner` 落盘之间有个真空窗口，并发抢锁时
 * 后来者正好会撞进去 —— 直接判死会把它 `evict` 掉，于是**两个进程同时以为自己拿到了锁**
 * （实测：6 路并发里出现 2 个赢家）。这个窗口是微秒级的，但要留够慢磁盘与杀软扫描的余量。
 *
 * 🔴 也不能按完整租约（30 秒）等：`removeLockDirectory` 在极端竞争下仍可能留下空壳目录，
 * 按租约等会让后来者把 4 秒的重试预算耗尽，报出「状态正被另一个宿主占用」——
 * 那正是本次要修的症状。
 *
 * 取 `min(250ms, staleMs)`：250ms 够覆盖 mkdir→writeOwner 的落盘（实测微秒级，
 * 留四个数量级余量）；小租约的测试里跟着缩小，不破坏注入语义。
 */
const ownerlessGraceOf = staleMs => Math.min(250, staleMs)

/**
 * 只删除普通文件和空目录。持有短锁时心跳不能并发写回，不需要递归清理。
 */
async function removeLockDirectory(path) {
  const entries = await optionalEntry(readdir, path, { withFileTypes: true })
  if (!entries) return
  for (const entry of entries) {
    if (entry.isFile()) await rm(join(path, entry.name), { force: true })
  }
  await removeEmpty(path)
}

// 短锁自己的标记被摘掉后，另一个进程可能刚好放入了它的标记。此时保留新目录。
async function removeEmpty(path, allowSuccessor = false) {
  for (let attempt = 0; attempt < SHARING_ATTEMPTS; attempt += 1) {
    try {
      await rmdir(path)
      return
    } catch (error) {
      if (error?.code === 'ENOENT') return
      const occupied = error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST'
      if (occupied && allowSuccessor) return
      if (!occupied && !sharingConflict(error?.code)) throw error
      if (attempt + 1 === SHARING_ATTEMPTS) {
        // EPERM 本身不能证明已换届。确认目录已消失或已有新标记才能停止清理。
        if (allowSuccessor) {
          const markers = await guardEntries(path)
          if (!markers || markers.length > 0) return
        }
        throw error
      }
      await wait(10)
    }
  }
}

async function evict(path) {
  const trash = `${path}.stale.${process.pid}.${randomUUID().slice(0, 8)}`
  await rename(path, trash)
  await removeLockDirectory(trash)
}

// 同机 PID 可复用。timeOrigin 标识这次进程启动，不拿目录年龄推断存活。
// 同进程各 Worker 的活跃集合相互独立；同线程的插件热重载共享这份集合。
const machine = createHash('sha256').update(hostname()).digest('hex').slice(0, 12)
const started = String(Math.round(performance.timeOrigin * 1000))
const activeGuards = process[Symbol.for('dsh-paper.activeGuards')] ??= new Set()

function localGuard(markers) {
  if (markers.length !== 1) return
  const [marker] = markers
  const match = /^([a-f0-9]{12})-([1-9]\d{0,9})-(.+)$/.exec(marker)
  if (!match || match[1] !== machine || Number(match[2]) > 0x7fffffff) return
  const pid = Number(match[2])
  const owner = /^([1-9]\d{15})\.(0|[1-9]\d{0,9})\.[a-f0-9]{24}$/.exec(match[3])
  if (pid !== process.pid) {
    // 兼容旧标记：没有启动标识时，只有本机 PID 明确不存在才可回收。
    if (owner || /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(match[3])) return { marker, pid }
  } else if (owner && (owner[1] !== started || (Number(owner[2]) === threadId && !activeGuards.has(marker)))) {
    return { marker, pid }
  }
}

async function dropGuard(directory, marker) {
  await removeEmpty(join(directory, marker))
  await removeEmpty(directory, true)
}

async function arbitrate(path, operation) {
  const guard = path + '.guard'
  const nonce = randomBytes(12).toString('hex')
  const marker = `${machine}-${process.pid}-${started}.${threadId}.${nonce}`
  let directory = guard + '.' + nonce
  await mkdir(directory)
  activeGuards.add(marker)
  return mkdir(join(directory, marker)).then(async () => {
    await claimGuard(directory, guard)
    directory = guard
    return operation()
  }).finally(async () => {
    const [cleanup] = await Promise.allSettled([dropGuard(directory, marker)])
    activeGuards.delete(marker)
    // 清理不能把已经提交的操作变成可重试的失败，也不能替换原有的 LEASE_LOST。
    if (cleanup.status === 'rejected') {
      warnCleanup('DSH_PAPER_GUARD_CLEANUP', '仲裁锁', cleanup.reason)
    }
  })
}

/**
 * 拿一把目录锁。
 *
 * @param {string} path 锁目录的绝对路径
 * @param {{staleMs?: number, heartbeatMs?: number, attempts?: number, retryMs?: number, skipBusy?: boolean}} [options]
 *   三个时间参数只为测试可注入；生产一律用默认值
 * @returns {Promise<{assertOwned: () => Promise<void>, withOwnership: Function, release: () => Promise<void>, id: string}|null>} skipBusy 时，已有活跃持有者就返回 null。
 * @throws {Error} 在 attempts × retryMs 预算内没拿到锁
 */
export async function acquireFileLock(path, options = {}) {
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : DEFAULT_LOCK_STALE_MS
  const heartbeatMs = Number.isFinite(options.heartbeatMs) ? options.heartbeatMs : DEFAULT_LOCK_HEARTBEAT_MS
  const attempts = Number.isFinite(options.attempts) ? options.attempts : DEFAULT_ATTEMPTS
  const retryMs = Number.isFinite(options.retryMs) ? options.retryMs : DEFAULT_RETRY_MS
  const message = typeof options.message === 'string' ? options.message : 'dsh-paper 的状态正被另一个宿主占用，请稍后重试'
  const id = randomUUID()

  for (let remaining = attempts; remaining > 0; remaining -= 1) {
    // 无锁快照只能用来跳过忙锁；不能凭它直接挪走目录。
    const seen = await readOwner(path)
    if (!seen || Date.now() - seen.at > staleMs) {
      const acquired = await arbitrate(path, async () => {
        const info = await optionalEntry(stat, path, {})
        if (info) {
          const owner = await readOwner(path)
          if (owner?.id !== seen?.id || owner?.at !== seen?.at) return false
          const limit = owner ? staleMs : ownerlessGraceOf(staleMs)
          if (Date.now() - (owner?.at ?? info.mtimeMs) <= limit) return false
          await evict(path)
        }
        await mkdir(path)
        return (await writeOwner(path, id)) && (await readOwner(path))?.id === id
      })
      if (acquired) return leaseOf(path, id, heartbeatMs, message)
    }
    if (options.skipBusy) return null
    if (remaining > 1) await wait(retryMs)
  }
  throw new Error(message)
}

// 占位与存活检查共用原来的锁争用边界。只有确定的竞争才重试；其他错误立即返回。
async function claimGuard(directory, guard) {
  const attempts = DEFAULT_ATTEMPTS
  let candidate
  let missingAfterConflict = 0
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      if (candidate) process.kill(candidate.pid, 0)
      await rename(directory, guard)
      return
    } catch (error) {
      if (candidate && error?.code === 'ESRCH') {
        await dropGuard(guard, candidate.marker)
        candidate = undefined
        continue
      }
      if (!['EEXIST', 'ENOTEMPTY'].includes(error?.code) && !sharingConflict(error?.code)) throw error
      const markers = await guardEntries(guard)
      candidate = undefined
      if (!markers) {
        // Windows 上非空目录冲突也报 EPERM/EACCES；读目录时前任可能已正常释放。
        // 只给消失的目标留两次重新占位机会，持续拒绝仍抛出原始系统错误。
        const accessDenied = error.code === 'EACCES' || error.code === 'EPERM'
        missingAfterConflict = accessDenied ? missingAfterConflict + 1 : 0
        if (missingAfterConflict >= 3 || attempt + 1 === attempts) throw error
        await wait(10)
        continue
      }
      missingAfterConflict = 0
      if (markers.length === 0) {
        await removeEmpty(guard, true)
        continue
      }
      candidate = localGuard(markers)
      if (candidate?.pid === process.pid) {
        await dropGuard(guard, candidate.marker)
        candidate = undefined
        continue
      }
      await wait(10)
    }
  }
  throw new Error('dsh-paper 正在提交，暂时无法取得所有权仲裁锁')
}

function leaseOf(path, id, heartbeatMs, message) {
  let released = false
  let lost = false
  let renewal
  let failedRenewal
  const verify = async () => {
    if (failedRenewal) throw failedRenewal.reason
    if (released || lost || (await readOwner(path))?.id !== id) {
      lost = true
      throw Object.assign(new Error(`${message}（锁已释放或被其他实例接管，本次修改未提交）`), { code: 'LEASE_LOST' })
    }
  }
  const withOwnership = operation => arbitrate(path, async () => {
    await verify()
    return operation()
  })
  const refreshOwner = async () => {
    if (released) return
    const owner = await readOwner(path)
    if (owner?.id !== id) { lost = true; return }
    if (!await writeOwner(path, id, id, () => !released)) lost = true
  }
  const failRenewal = failure => {
    failedRenewal ??= failure
    lost = true
  }
  const heartbeat = async () => {
    if (released || lost || renewal) return
    renewal = arbitrate(path, async () => {
      const [outcome] = await Promise.allSettled([refreshOwner()])
      if (outcome.status === 'rejected') {
        // 别等到仲裁标记清理完才记失败；下一次提交在拿到短锁时必须看到原异常。
        failRenewal(outcome)
        throw outcome.reason
      }
    })
    const [outcome] = await Promise.allSettled([renewal])
    // 短锁本身也可能失败。verify 只读已记录的失败，不等一个正在排队的心跳。
    if (outcome.status === 'rejected') failRenewal(outcome)
    else renewal = undefined
  }

  const timer = setInterval(heartbeat, heartbeatMs)
  timer.unref?.()

  return {
    id,
    withOwnership,
    assertOwned: () => withOwnership(() => {}),
    async release() {
      if (released) return
      released = true
      clearInterval(timer)
      const [settledRenewal] = await Promise.allSettled([renewal])
      const [cleanup] = await Promise.allSettled([arbitrate(path, async () => {
        if ((await readOwner(path))?.id === id) await removeLockDirectory(path)
      })])
      if (settledRenewal.status === 'rejected') {
        if (cleanup.status === 'rejected') warnCleanup('DSH_PAPER_LEASE_CLEANUP', '长租约', cleanup.reason)
        throw settledRenewal.reason
      }
      if (cleanup.status === 'rejected') throw cleanup.reason
    },
  }
}
