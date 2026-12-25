import assert from 'node:assert/strict'
import test from 'node:test'
import { createTranslateQueue } from '../lib/translate-queue.js'

const FIXED_KEYS = ['cancelled', 'completed', 'failed', 'paused', 'pending', 'running', 'total']
const flush = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej }); return { promise, resolve, reject } }

async function withTimeout(promise, t, ms = 2000) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms) })]) } finally { clearTimeout(timer) }
}

test('已结算任务只留固定7键统计；原 enqueue promise 仍给完整 results/batches；轻量 cancel 返回精确五键', async t => {
  const queue = createTranslateQueue({ concurrency: 2, runBatch: async batch => ({ ok: true }) })
  const done = queue.enqueue('settled-full', [{ text: 'a' }, { text: 'b' }])
  const summary = await withTimeout(done, t)
  assert.deepEqual(summary, {
    taskId: 'settled-full', completed: 2, failed: 0, cancelled: false,
    results: [ { index: 0, batch: { text: 'a' }, ok: true, status: 'completed' }, { index: 1, batch: { text: 'b' }, ok: true, status: 'completed' } ],
  })
  const stats = queue.stats('settled-full')
  assert.deepEqual(Object.keys(stats).sort(), FIXED_KEYS)
  assert.deepEqual(stats, { total: 2, completed: 2, failed: 0, running: 0, pending: 0, paused: false, cancelled: false })
  assert.equal(queue.has('settled-full'), false)
  assert.deepEqual(queue.trackedIds(), [])
  const lightweight = await withTimeout(queue.cancel('settled-full', 'noop'), t)
  assert.deepEqual(lightweight, { taskId: 'settled-full', total: 2, completed: 2, failed: 0, cancelled: false })
  assert.equal(Object.hasOwn(lightweight, 'results'), false)
  assert.equal(summary.results[0].batch.text, 'a', 'original caller promise still owns full results')
})

test('已取消且已结算：pause/resume 沿用原文案抛错且不改 paused；stats 仍固定7键无 cancelReason', async t => {
  const gate = []
  const queue = createTranslateQueue({ concurrency: 2, runBatch: () => { const d = deferred(); gate.push(d); return d.promise } })
  const done = queue.enqueue('cancelled-settled', ['a', 'b'])
  assert.equal(gate.length, 2)
  const pending = queue.cancel('cancelled-settled', '用户取消')
  assert.equal(pending, done, 'activity cancel still returns original promise')
  gate[0].reject(new Error('AbortError'))
  gate[1].reject(new Error('AbortError'))
  const summary = await withTimeout(done, t)
  assert.equal(summary.cancelled, true)
  assert.deepEqual(summary.results.map(row => row.status), ['cancelled', 'cancelled'])
  assert.throws(() => queue.pause('cancelled-settled'), /任务 cancelled-settled 已取消，无法暂停/)
  assert.throws(() => queue.resume('cancelled-settled'), /任务 cancelled-settled 已取消，无法继续/)
  const settledAfter = queue.stats('cancelled-settled')
  assert.deepEqual(Object.keys(settledAfter).sort(), FIXED_KEYS)
  assert.deepEqual(settledAfter, { total: 2, completed: 0, failed: 0, running: 0, pending: 0, paused: false, cancelled: true })
  const again = await withTimeout(queue.cancel('cancelled-settled', 'again'), t)
  assert.deepEqual(again, { taskId: 'cancelled-settled', total: 2, completed: 0, failed: 0, cancelled: true })
  assert.equal(Object.hasOwn(again, 'results'), false)
})

test('未取消已结算：pause/resume 幂等切 paused，不调度、不加批次，stats形状与活动态一致', async t => {
  let calls = 0
  const queue = createTranslateQueue({ concurrency: 1, runBatch: async () => { calls += 1; return { ok: true } } })
  const done = queue.enqueue('plain-settled', ['only'])
  await withTimeout(done, t)
  assert.equal(calls, 1)
  assert.equal(queue.pause('plain-settled'), undefined)
  assert.equal(queue.stats('plain-settled').paused, true)
  assert.equal(queue.resume('plain-settled'), undefined)
  assert.equal(queue.stats('plain-settled').paused, false)
  assert.equal(calls, 1, 'settled resume does not restart work')
  const stats = queue.stats('plain-settled')
  assert.deepEqual(Object.keys(stats).sort(), FIXED_KEYS)
  assert.equal(queue.runningCount(), 0)
  assert.equal(queue.stats('never-existed'), null)
  assert.throws(() => queue.pause('never-existed'), /找不到任务/)
})

