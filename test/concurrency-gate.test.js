import assert from 'node:assert/strict'
import test from 'node:test'
import { createConcurrencyGate } from '../lib/concurrency-gate.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

test('createConcurrencyGate 拒绝非正整数上限', () => {
  // 注意不含 undefined：那是"没传"，走默认值 1，不是非法值。
  for (const bad of [0, -1, 1.5, NaN, '2', null]) {
    assert.throws(() => createConcurrencyGate(bad), /正整数/, JSON.stringify(bad))
  }
  assert.equal(createConcurrencyGate(4).limit, 4)
})

test('闸门把同时在飞的任务数压在 limit 上，超出的一律排队', async () => {
  const gate = createConcurrencyGate(2)
  const started = []
  const releases = []
  const task = id => gate.run(async () => {
    started.push(id)
    await new Promise(resolve => releases.push(resolve))
  })
  const all = [task('a'), task('b'), task('c'), task('d')]
  await flush()
  // 只有前两个拿到许可；后两个还在 FIFO 队列里，一个都不许开跑。
  assert.deepEqual(started, ['a', 'b'])
  assert.equal(gate.active, 2)
  assert.equal(gate.pending, 2)

  releases.shift()()
  await flush()
  assert.deepEqual(started, ['a', 'b', 'c'], '归还一个许可后按 FIFO 放行下一个')
  releases.shift()()
  await flush()
  assert.deepEqual(started, ['a', 'b', 'c', 'd'])
  releases.splice(0).forEach(release => release())
  await Promise.all(all)
  assert.equal(gate.active, 0)
  assert.equal(gate.pending, 0)
})

test('任务抛错也归还许可，不会把闸门永久占死', async () => {
  const gate = createConcurrencyGate(1)
  await assert.rejects(() => gate.run(async () => { throw new Error('boom') }), /boom/)
  assert.equal(gate.active, 0, 'finally 必须归还')
  // 归还了才轮得到下一个 —— 这条是「一次失败卡死整条翻译队列」的回归守卫。
  assert.equal(await gate.run(async () => 'ok'), 'ok')
})

test('acquire 的归还函数是幂等的：重复调用不会多扣一个许可', async () => {
  const gate = createConcurrencyGate(2)
  const first = await gate.acquire()
  const second = await gate.acquire()
  assert.equal(gate.active, 2)
  first()
  first()
  first()
  assert.equal(gate.active, 1, '三次归还只算一次')
  second()
  assert.equal(gate.active, 0)
})

test('setLimit 调小不打断已持有的许可，之后按新上限放行', async () => {
  const gate = createConcurrencyGate(4)
  const releases = []
  const started = []
  for (let index = 0; index < 4; index += 1) {
    void gate.run(async () => {
      started.push(index)
      await new Promise(resolve => releases.push(resolve))
    })
  }
  await flush()
  assert.equal(started.length, 4)
  gate.setLimit(1)
  assert.equal(gate.active, 4, '已持有的许可照常收尾')
  releases.splice(0).forEach(release => release())
  await flush()
  assert.equal(gate.pending, 0)
  // 4 个都归还后，新上限 1 生效：一个在飞、第二个等待。
  const held = []
  void gate.run(async () => { held.push('x'); await new Promise(resolve => releases.push(resolve)) })
  void gate.run(async () => { held.push('y'); await new Promise(resolve => releases.push(resolve)) })
  await flush()
  assert.deepEqual(held, ['x'], '新上限 1 只放行一个')
  assert.equal(gate.pending, 1)
  releases.splice(0).forEach(release => release())
})

test('setLimit 非法值抛错且不改动现有上限', () => {
  const gate = createConcurrencyGate(3)
  assert.throws(() => gate.setLimit(0), /正整数/)
  assert.equal(gate.limit, 3, '拒绝后上限保持不变')
})
