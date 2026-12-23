import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createTranslateQueue } from '../lib/translate-queue.js'

/** 手动 resolve / reject 的 promise，用来精确控制时序（不用定时器等待） */
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** 让已排入微任务的调度跑完（setImmediate 是事件循环让位，不是定时等待） */
function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** 造一个「每次调用都挂住」的 runBatch，并记录全部调用 */
function createGate() {
  const calls = []
  const runBatch = (batch, ctx) => {
    const pending = deferred()
    calls.push({ batch, ctx, pending })
    return pending.promise
  }
  return { calls, runBatch }
}

/** 逐个放行：resolve 后必须让位一次，调度补位的新批次才会进 calls，故用 while 动态取边界 */
async function drain(gate, outcome) {
  let i = 0
  while (i < gate.calls.length) {
    const call = gate.calls[i]
    call.pending.resolve(outcome === undefined ? { ok: true } : outcome(call.ctx.index))
    i += 1
    await flush()
  }
}

test('并发上限：concurrency=2 时同时在飞恒为 2，放行一个立刻补位', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 2, runBatch: gate.runBatch })
  const done = queue.enqueue('t1', ['a', 'b', 'c', 'd', 'e'])

  assert.equal(gate.calls.length, 2, '首批只应发起 2 个批次')
  assert.equal(queue.runningCount(), 2)
  assert.deepEqual(gate.calls.map((c) => c.ctx.index), [0, 1])

  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  assert.equal(queue.runningCount(), 2, '放行一个后应立刻补上，仍在飞 2 个')
  assert.equal(gate.calls.length, 3)
  assert.equal(gate.calls[2].ctx.index, 2)

  await drain(gate)
  const summary = await done
  assert.equal(summary.completed, 5)
  assert.equal(gate.calls.length, 5)
})

test('全部完成：结构正确且 results 按 batch 原始下标排序', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 3, runBatch: gate.runBatch })
  const done = queue.enqueue('t2', ['a', 'b', 'c', 'd', 'e'])
  await drain(gate)
  const summary = await done

  assert.equal(summary.taskId, 't2')
  assert.equal(summary.completed, 5)
  assert.equal(summary.failed, 0)
  assert.equal(summary.cancelled, false)
  assert.deepEqual(summary.results.map((r) => r.index), [0, 1, 2, 3, 4])
  assert.deepEqual(summary.results.map((r) => r.batch), ['a', 'b', 'c', 'd', 'e'])
  assert.ok(summary.results.every((r) => r.ok === true && r.status === 'completed'))
})

test('单批失败不拖垮其余：第 2 批返回 ok:false，promise 仍正常 resolve', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 2, runBatch: gate.runBatch })
  const done = queue.enqueue('t3', ['a', 'b', 'c', 'd', 'e'])
  await drain(gate, (index) => (index === 1 ? { ok: false, error: 'boom' } : { ok: true }))
  const summary = await done

  assert.equal(summary.completed, 4)
  assert.equal(summary.failed, 1)
  assert.equal(summary.cancelled, false)
  const failed = summary.results.find((r) => r.index === 1)
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'boom')
  assert.equal(failed.status, 'failed')
  assert.deepEqual(summary.results.map((r) => r.index), [0, 1, 2, 3, 4])
})

test('抛错也算失败：runBatch reject 后该批进 failed，error 是抛出的 message', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 3, runBatch: gate.runBatch })
  const done = queue.enqueue('t4', ['a', 'b', 'c'])

  await flush()
  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  gate.calls[1].pending.reject(new Error('翻译接口 500'))
  await flush()
  gate.calls[2].pending.resolve({ ok: true })

  const summary = await done
  assert.equal(summary.completed, 2)
  assert.equal(summary.failed, 1)
  assert.equal(summary.results[1].error, '翻译接口 500')
})

test('暂停：pause 后不再发起新批次，已在飞的那批能正常收尾', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 2, runBatch: gate.runBatch })
  const done = queue.enqueue('t5', ['a', 'b', 'c'])

  assert.equal(gate.calls.length, 2)
  queue.pause('t5')
  assert.equal(queue.stats('t5').paused, true)

  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  assert.equal(gate.calls.length, 2, '暂停期间不得发起新批次')
  assert.equal(queue.runningCount(), 1)
  assert.equal(queue.stats('t5').completed, 1)
  assert.equal(queue.stats('t5').pending, 1)

  gate.calls[1].pending.resolve({ ok: true })
  await flush()
  assert.equal(queue.runningCount(), 0)
  assert.equal(queue.stats('t5').completed, 2, '已在飞的那批应正常收尾')
  assert.equal(gate.calls.length, 2)

  queue.resume('t5')
  await flush()
  await drain(gate)
  const summary = await done
  assert.equal(summary.completed, 3)
})

/**
 * F16：暂停期间**最后一批自己跑完**，resume 之后同一篇必须还能重新入队。
 *
 * 结算是「活干完了」，释放是「taskId 退出活动表」，过去两者挤在 maybeSettle 里、并且只在
 * `!paused` 时释放 —— 暂停中跑完的任务于是结算了却留在活动表里；resume 不重算终态，那条记录
 * 永远在，`has()` 恒为真，用户对同一篇论文再点「翻译」直接被「已在队列中」挡住（真实装配下
 * 每篇恰好是一条外层 batch，所以这一撞就是必现的）。
 */
test('暂停期间最后一批跑完，resume 后同一篇还能重新入队（F16）', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 1, runBatch: gate.runBatch })
  const done = queue.enqueue('t16', ['a'])
  queue.pause('t16')
  assert.equal(gate.calls.length, 1, '暂停前已经在飞的那一批不受影响')

  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  const summary = await done
  assert.equal(summary.completed, 1)
  // 结算与释放是两件事：活干完了就立刻退出活动表（暂停标志不该拦住释放）。
  assert.equal(queue.has('t16'), false, '暂停中跑完的任务同样要退出活动表')
  assert.equal(queue.stats('t16').completed, 1, '只读快照仍回答得出这个 taskId（失败页重试靠它）')
  assert.doesNotThrow(() => queue.resume('t16'), 'resume 一个已经结算的任务不该报错（它是幂等的）')
  await flush()
  assert.equal(queue.stats('t16').paused, false)

  // 同一篇再翻译一次：这一步就是那个 deadlock 的判据 —— 以前这里抛「已在队列中」。
  const again = queue.enqueue('t16', ['b'])
  gate.calls[1].pending.resolve({ ok: true })
  await flush()
  assert.equal((await again).completed, 1)
})

/**
 * F16（第二面）：取消暂停中的任务后同样要释放 taskId。
 */
test('取消暂停中的任务后 taskId 释放，可以重新入队（F16）', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 1, runBatch: gate.runBatch })
  const done = queue.enqueue('t17', ['a', 'b'])
  queue.pause('t17')
  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  queue.cancel('t17', '不要了')
  const summary = await done
  assert.equal(summary.cancelled, true)
  assert.equal(queue.has('t17'), false, '取消后也必须退出活动表')
  assert.doesNotThrow(() => queue.enqueue('t17', ['c']))
})

test('继续：resume 后剩余批次被调度完成', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 1, runBatch: gate.runBatch })
  const done = queue.enqueue('t6', ['a', 'b', 'c'])

  assert.equal(gate.calls.length, 1)
  queue.pause('t6')
  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  assert.equal(gate.calls.length, 1)

  queue.resume('t6')
  await flush()
  assert.equal(gate.calls.length, 2)
  assert.equal(queue.stats('t6').paused, false)

  await drain(gate)
  const summary = await done
  assert.equal(summary.completed, 3)
  assert.equal(summary.cancelled, false)
})

test('取消：abort 在飞批次、保留已完成结果、promise resolve 且 cancelled 为 true', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 2, runBatch: gate.runBatch })
  const done = queue.enqueue('t7', ['a', 'b', 'c'])

  gate.calls[0].pending.resolve({ ok: true })
  await flush()
  assert.equal(gate.calls.length, 3, '完成一批后应补上第 3 个')

  // 不能 await cancel 的 promise：它要等在飞批次收尾，而收尾由下面两行触发
  queue.cancel('t7', '用户取消')
  assert.equal(gate.calls[1].ctx.signal.aborted, true, '在飞批次的 signal 必须已 abort')
  assert.equal(gate.calls[2].ctx.signal.aborted, true)

  gate.calls[1].pending.reject(new Error('AbortError'))
  gate.calls[2].pending.reject(new Error('AbortError'))
  const summary = await done

  assert.equal(summary.cancelled, true)
  assert.equal(summary.completed, 1)
  assert.equal(summary.failed, 0, 'abort 收尾不得污染失败清单')
  const kept = summary.results.find((r) => r.index === 0)
  assert.equal(kept.ok, true, '已完成的批次结果必须保留')
  assert.equal(summary.results.find((r) => r.index === 1).status, 'cancelled')
  assert.equal(summary.results.find((r) => r.index === 2).status, 'cancelled')
})

test('重复 enqueue 同一 taskId：抛错且不破坏已有任务', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 2, runBatch: gate.runBatch })
  const done = queue.enqueue('t10', ['a', 'b'])

  assert.throws(() => queue.enqueue('t10', ['c']), /已在队列/)
  assert.equal(queue.stats('t10').total, 2)

  await drain(gate)
  assert.equal((await done).completed, 2)
})

test('onProgress：每批结束回调一次且 total 正确，回调抛错不影响队列', async () => {
  const gate = createGate()
  const events = []
  const queue = createTranslateQueue({
    concurrency: 3,
    runBatch: gate.runBatch,
    onProgress: (event) => {
      events.push(event)
      throw new Error('进度回调炸了')
    }
  })
  const done = queue.enqueue('t11', ['a', 'b', 'c'])
  await drain(gate, (index) => (index === 2 ? { ok: false, error: 'boom' } : { ok: true }))
  const summary = await done

  assert.equal(summary.completed, 2)
  assert.equal(events.length, 3, '每批结束恰好回调一次')
  assert.deepEqual(events.map((e) => e.index).sort((a, b) => a - b), [0, 1, 2])
  assert.ok(events.every((e) => e.total === 3 && e.taskId === 't11'))
  const failedEvent = events.find((e) => e.index === 2)
  assert.equal(failedEvent.ok, false)
  assert.equal(failedEvent.error, 'boom')
  assert.equal(failedEvent.completed, 2)
  assert.equal(failedEvent.failed, 1)
})

test('stats：字段正确；未知 taskId 返回 null', async () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 2, runBatch: gate.runBatch })
  const done = queue.enqueue('t12', ['a', 'b', 'c'])

  assert.deepEqual(queue.stats('t12'), {
    total: 3,
    completed: 0,
    failed: 0,
    running: 2,
    pending: 1,
    paused: false,
    cancelled: false
  })
  assert.equal(queue.stats('不存在'), null)

  queue.pause('t12')
  assert.equal(queue.stats('t12').paused, true)
  queue.resume('t12')

  await drain(gate)
  const summary = await done
  assert.equal(summary.completed, 3)
})

test('未知 taskId 的 pause / resume / cancel 一律抛错', () => {
  const gate = createGate()
  const queue = createTranslateQueue({ concurrency: 1, runBatch: gate.runBatch })

  assert.throws(() => queue.pause('ghost'), /找不到任务/)
  assert.throws(() => queue.resume('ghost'), /找不到任务/)
  assert.throws(() => queue.cancel('ghost'), /找不到任务/)
})

test('构造参数校验：缺 runBatch / 非法 concurrency 抛错', () => {
  assert.throws(() => createTranslateQueue({}), /runBatch/)
  assert.throws(() => createTranslateQueue({ runBatch: () => {} , concurrency: 0 }), /正整数/)
  assert.throws(() => createTranslateQueue({ runBatch: () => {}, concurrency: '2' }), /正整数/)
})

// ---------- translationQueue.running 的口径（B） ----------
// /state 的 translationQueue.running 曾从 state.jobs 数 running，而翻译任务从来不写
// running（只有解析任务写），于是那个字段恒为 0 —— 客户端所有按 running 分支的消费者
// （ACTIVE_JOB_STATUSES、按钮判据、收尾中文案）全都白写了。真值在队列里：
// runningCount() 数的是跨文档在飞批次的总数。
test('runningCount 数的是所有文档在飞批次的总数，不是会话内的任务记录', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const queue = createTranslateQueue({ concurrency: 4, runBatch: () => gate.then(() => ({ ok: true })) })
  assert.equal(queue.runningCount(), 0, '空队列没有在飞批次')
  queue.enqueue('doc-a', ['p1'])
  queue.enqueue('doc-b', ['p1'])
  // 两个不同文档各占一个在飞位 —— 按单个 taskId 看永远只有 1，跨文档才数得出 2
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(queue.runningCount(), 2)
  release()
})

test('runningCount 在批次结清后归零，不残留', async () => {
  const queue = createTranslateQueue({ concurrency: 4, runBatch: async () => ({ ok: true }) })
  await queue.enqueue('doc-c', ['p1'])
  assert.equal(queue.runningCount(), 0)
})

