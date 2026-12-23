/**
 * 串行尾链的契约（审查 F30 的根因）。
 *
 * 三个「读-改-写」调用点（library / marks / usage）共用它。要证明的只有两件事：
 *   1. 操作严格按入队顺序执行（否则并发写会丢更新 —— 那才是它存在的理由）；
 *   2. **一次失败不影响后面**（尾链必须吞掉失败，返回值仍然照实 reject）。
 *
 * 第 2 条曾被写成 `tail = tail.then(operation)`：一次 ENOSPC 之后所有记账都被跳过，
 * 而且不报错 —— 表现为「用量统计一直比实际少」，直到实例重建。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createSerialTail } from '../lib/serial-tail.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 1))

test('串行尾链按入队顺序执行，慢的那个不会被后入队的超车', async () => {
  const enqueue = createSerialTail()
  const order = []
  const slow = enqueue(async () => { await tick(); await tick(); order.push('slow') })
  const fast = enqueue(async () => { order.push('fast') })
  await Promise.all([slow, fast])
  assert.deepEqual(order, ['slow', 'fast'], '后入队的必须等前一个做完')
})

test('一次失败之后的每一次仍然真的执行（不能永久跳过）', async () => {
  const enqueue = createSerialTail()
  let runs = 0
  const failed = enqueue(async () => { runs += 1; throw new Error('ENOSPC') })
  await assert.rejects(failed, /ENOSPC/, '返回值照实 reject，调用方要看得见这次失败')
  const next = enqueue(async () => { runs += 1; return 'written' })
  assert.equal(await next, 'written')
  assert.equal(runs, 2, '第二次必须真的跑了 —— 尾链被污染的写法在这里只跑一次')
})

test('连续失败也不拖死后续，且失败按各自的 promise 报出去', async () => {
  const enqueue = createSerialTail()
  const first = enqueue(async () => { throw new Error('one') })
  const second = enqueue(async () => { throw new Error('two') })
  await assert.rejects(first, /one/)
  await assert.rejects(second, /two/)
  assert.equal(await enqueue(async () => 'ok'), 'ok')
})

test('未处理拒绝不会因为排队而产生：失败都已由返回值交代', async () => {
  const enqueue = createSerialTail()
  const seen = []
  const onUnhandled = reason => seen.push(String(reason))
  process.on('unhandledRejection', onUnhandled)
  try {
    await enqueue(async () => { throw new Error('boom') }).catch(() => {})
    // 给事件循环一个机会派发 unhandledRejection（尾链内部那份不能被当成未处理）。
    await tick(); await tick()
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
  assert.deepEqual(seen, [])
})
