/**
 * 锁的判据只有一份，所以它的回归也只有一份：**活着的持有者不能被按时间抢走，被抢走之后旧持有者
 * 也不能再提交。**
 *
 * 上一版按目录 mtime 判死（30 秒），实测能在持有者仍停在异步 mutator 里时被第二个实例拿走，
 * 于是两个实例各自读改写、旧快照后到就覆盖新快照。下面四条分别钉住这四个面。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { LOCK_OWNER_FILE, acquireFileLock } from '../lib/file-lock.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot } from './helpers.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 锁目录还在不在。 */
const exists = path => access(path).then(() => true, () => false)

/** 锁目录里有没有 owner 记录 —— 没有就是"谁都不拥有、谁都抢不走"的空壳。 */
const hasOwner = async path => {
  try {
    await access(join(path, LOCK_OWNER_FILE))
    return true
  } catch {
    return false
  }
}

/**
 * 把租约压到毫秒级：心跳 30ms、600ms 无心跳才算过期，测试跑完不到两秒。
 *
 * 🔴 staleMs 不能贴着 heartbeatMs 设。心跳是 setInterval + 两次磁盘操作
 * （读 owner、写 owner），在 Windows 上 Defender 一扫就可能耗掉几十毫秒，
 * 闸门里连跑上百个测试文件时尤其明显。原来设 150 只留了 5 个间隔的预算，
 * 实测在闸门里偶发失败 ——`assert.rejects` 报 "Missing expected rejection"，
 * 即刚睡醒的那一方判定租约已过期，把还活着的持有者抢走了。
 * 留 20 个间隔的预算后，连着两次心跳各被拖 100ms 也不会误判；
 * 而「活着的持有者不能被抢走」这条判据本身没有放宽。
 */
const FAST = { staleMs: 600, heartbeatMs: 30 }

test('持锁者还在心跳时，锁不会被按时间抢走', async t => {
  const path = join(tempRoot(t, 'dsh-paper-lock-'), '.lock')
  const held = await acquireFileLock(path, FAST)
  // 等得比整个租约长得多：按“目录 30 秒没变就判死”的旧实现在这里早被第二个人拿走了。
  await sleep(FAST.staleMs * 3)
  await assert.rejects(acquireFileLock(path, { ...FAST, attempts: 3, retryMs: 20 }), /占用/)
  await held.assertOwned()
  await held.release()
  // 释放之后立刻可以交接：锁没有被"判死"污染。
  const next = await acquireFileLock(path, FAST)
  await next.release()
})

test('心跳停了才算崩溃：租约过期后可被接管，旧持有者再也提交不了', async t => {
  const path = join(tempRoot(t, 'dsh-paper-lock-'), '.lock')
  // 心跳间隔远大于测试时长 = 这个进程再也不会续租，正是"被杀死之后"的形状。
  const dead = await acquireFileLock(path, { staleMs: 100, heartbeatMs: 60_000 })
  await writeFile(join(path, LOCK_OWNER_FILE), JSON.stringify({ id: 'dead-holder', at: Date.now() - 60_000 }), 'utf8')
  const next = await acquireFileLock(path, { staleMs: 100, heartbeatMs: 60_000, attempts: 30, retryMs: 20 })
  await assert.rejects(dead.assertOwned(), /接管/)
  // 迟到的释放绝不能删掉接管者那把锁 —— 否则第三个进程照样能进来。
  await dead.release()
  await next.assertOwned()
  await next.release()
})

test('并发获取同一把锁只允许一个成功', async t => {
  const path = join(tempRoot(t, 'dsh-paper-lock-'), '.lock')
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => acquireFileLock(path, { ...FAST, attempts: 2, retryMs: 10 })))
  const winners = results.filter(row => row.status === 'fulfilled')
  assert.equal(winners.length, 1, '同一时刻只能有一个持有者')
  for (const row of winners) await row.value.release()
})

test('文档锁被接管之后，旧持有者的状态提交被拒绝', async t => {
  const repository = new PaperRepository(join(tempRoot(t, 'dsh-paper-lock-'), 'runtime'))
  const documentId = 'a'.repeat(64)
  const key = createHash('sha256').update(documentId).digest('hex')
  const lockPath = join(repository.root, `.document.${key}.lock`)
  await repository.update(state => { state.settings.parseLanguage = 'en' })

  await repository.withDocumentWrite(documentId, async () => {
    // 模拟租约被判死、另一个实例接管：锁目录整体被挪走，接管者重建了一把。
    await rename(lockPath, `${lockPath}.evicted`)
    await mkdir(lockPath)
    await writeFile(join(lockPath, LOCK_OWNER_FILE), JSON.stringify({ id: 'intruder', at: Date.now() }), 'utf8')
    // 旧持有者手里的读改写序列必须整段作废：只校验状态锁是不够的，那把锁是它自己合法拿到的。
    await assert.rejects(repository.update(state => { state.settings.parseLanguage = 'ch' }), /接管/)
  })

  const state = await repository.snapshot()
  assert.equal(state.settings.parseLanguage, 'en', '被接管之后的提交一个字节都不该落盘')
})

test('释放之后目录如果没清掉，也必须留下可判死的痕迹', async t => {
  const path = join(tempRoot(t, 'dsh-paper-lock-'), '.lock')
  const lease = await acquireFileLock(path, FAST)
  await lease.release()
  // 正常释放要清干净；万一清不干净（并发写入把 owner 写回来了），
  // 那个目录也必须带 owner 记录 —— 没有身份的目录谁都判不死。
  if (await exists(path)) {
    assert.equal(await hasOwner(path), true, '留下的锁目录必须带 owner 记录，否则就是个谁都不拥有的空壳')
  }
})

test('没有 owner 记录的锁目录不能被当成"活着的持有者"干等', async t => {
  const path = join(tempRoot(t, 'dsh-paper-lock-'), '.lock')
  // 直接造一个空壳：目录存在、里面什么都没有。这正是 rmdir 撞 ENOTEMPTY 之后的形态。
  await mkdir(path)
  assert.equal(await hasOwner(path), false, '前提：这个目录里没有 owner')
  // 以真实目录 mtime 为基准控制判定时钟，不把 CI 磁盘与调度延迟算进租约年龄。
  // 宽限期内不驱逐正在建立 owner 的目录；宽限期后一次尝试即接管，无须等满 600ms。
  const { mtimeMs } = await stat(path)
  let now = mtimeMs + 249
  t.mock.method(Date, 'now', () => now)
  assert.equal(await acquireFileLock(path, { ...FAST, attempts: 1, skipBusy: true }), null)
  assert.equal(await hasOwner(path), false)
  now = mtimeMs + 251
  const lease = await acquireFileLock(path, { ...FAST, attempts: 1 })
  await lease.assertOwned()
  await lease.release()
})

