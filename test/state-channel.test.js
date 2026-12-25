/**
 * 会话状态的共享轮询器（`createStateChannel`）。
 *
 * 🔴 为什么值得单独钉：这条通道同时承担三件事 —— 侧栏与文献库**共用一条定时器**、
 * **响应文本没变就不解析也不 setState**、页面隐藏时整条停掉。任何一条退回去，用户看到的是
 * 「面板每 2 秒闪一下」或「后台标签页把宿主敲成每秒一次全量读 State」，而这两种症状都不会
 * 让现有任何一条用例变红。
 *
 * 定时器与请求都由本文件注入：不碰真网络，也不依赖机器速度。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClient } from './helpers.mjs'

async function within(promise, t, ms = 2000) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('state-channel test timed out')), ms) }),
    ])
  } finally { clearTimeout(timer) }
}

/** 手控定时器：记下每次排程的间隔，`tick` 只跑出下一个到期回调。 */
function fakeTimers() {
  const timers = new Map()
  let sequence = 1
  return {
    timers,
    setTimer(fn, ms) {
      const id = sequence
      sequence += 1
      timers.set(id, { fn, ms })
      return id
    },
    clearTimer(id) { timers.delete(id) },
    intervals: () => [...timers.values()].map(timer => timer.ms),
    async tick() {
      const pending = [...timers.entries()]
      if (pending.length === 0) return false
      for (const [, timer] of pending) await timer.fn()
      return true
    },
  }
}

/** 一份简化的 /state 响应文本；`running` 决定它算不算「有任务在跑」。 */
function stateText({ running = 0, pending = 0, jobStatus = 'ready' } = {}) {
  return JSON.stringify({
    documents: [],
    jobs: [{ id: 'job-1', status: jobStatus }],
    progress: { total: 1, finished: 1 - (running + pending > 0 ? 0 : 1), running, pending, blocked: 0, percent: 0 },
    queue: { pending, running },
    translationQueue: { pending: 0, running: 0 },
    selection: { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] },
  })
}

/** 造一条通道：记录每次请求，并允许中途换作答文本。 */
function makeChannel(initial = stateText()) {
  const client = loadClient().client
  const replies = { text: initial }
  let requests = 0
  const timers = fakeTimers()
  const channel = client.createStateChannel({
    request: async () => {
      requests += 1
      return replies.text
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  return { channel, replies, timers, requests: () => requests }
}

test('两个订阅者共用一条定时器，一次轮询只发一次请求', async () => {
  const { channel, timers, requests } = makeChannel()
  const seen = []
  const offA = channel.subscribe('session-1', { onState: value => seen.push(['a', value]) })
  const offB = channel.subscribe('session-1', { onState: value => seen.push(['b', value]) })
  assert.equal(timers.timers.size, 1, '同一个 sessionId 只该留一个定时器')

  await timers.tick()
  assert.equal(requests(), 1, '两个订阅者不该各发一次请求')
  assert.deepEqual(seen.map(([who]) => who), ['a', 'b'], '一次结果分发给两个订阅者')
  assert.equal(seen[0][1], seen[1][1], '两份订阅者拿到同一个对象（同一个引用，setState 才会被 React 合并）')
  offA()
  offB()
})

test('响应文本没变时返回 null，不通知订阅者', async () => {
  const { channel, timers } = makeChannel()
  const seen = []
  const off = channel.subscribe('session-1', { onState: value => seen.push(value) })
  await timers.tick()
  const before = seen.length
  await timers.tick()
  assert.equal(seen.length, before, '文本逐字节相同 → 不重渲染')
  off()
})

test('force 轮询即使文本没变也交出解析结果（用户动作之后那条路径）', async () => {
  const { channel } = makeChannel()
  const first = await channel.poll('session-1', { force: true })
  assert.ok(first && Array.isArray(first.jobs))
  const second = await channel.poll('session-1', { force: true })
  assert.ok(second && Array.isArray(second.jobs), '用户动作之后必须真的拿到一份数据')
  assert.equal(await channel.poll('session-1'), null, '不带 force 的轮询仍然去重')
})

test('有任务在跑时 2 秒一拍，空闲时降频', async () => {
  const busy = makeChannel(stateText({ running: 1 }))
  const offBusy = busy.channel.subscribe('session-1', {})
  await busy.timers.tick()
  assert.deepEqual(busy.timers.intervals(), [2000], '有任务在跑：2 秒')
  offBusy()

  const idle = makeChannel(stateText({ running: 0, pending: 0 }))
  const offIdle = idle.channel.subscribe('session-1', {})
  await idle.timers.tick()
  assert.deepEqual(idle.timers.intervals(), [10000], '空闲：10 秒')
  offIdle()
})

test('页面隐藏时停掉定时器，切回来立刻补一发', async () => {
  const { channel, timers, requests } = makeChannel()
  const off = channel.subscribe('session-1', {})
  await timers.tick()
  const before = requests()

  channel.pause()
  assert.equal(timers.timers.size, 0, '暂停后不该留着定时器')

  channel.resume()
  assert.equal(requests(), before + 1, '恢复时立刻补一发，不必等满一个间隔')
  assert.equal(timers.timers.size, 1)
  off()
})

test('并发轮询合并成一次请求', async () => {
  const { channel, requests } = makeChannel()
  const [a, b] = await Promise.all([
    channel.poll('session-1', { force: true }),
    channel.poll('session-1', { force: true }),
  ])
  assert.equal(requests(), 1)
  assert.equal(a, b, '合流后两个调用方拿到同一份结果')
})

test('最后一个订阅者退订后定时器被收掉', async () => {
  const { channel, timers } = makeChannel()
  const off = channel.subscribe('session-1', {})
  assert.equal(timers.timers.size, 1)
  off()
  assert.equal(timers.timers.size, 0, '没有订阅者就不该继续打请求')
})

test('失败会通知订阅者，并允许手动那一路自己处理', async () => {
  const client = loadClient().client
  const timers = fakeTimers()
  const failures = []
  const channel = client.createStateChannel({
    request: async () => { throw new Error('boom') },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  const off = channel.subscribe('session-1', { onError: error => failures.push(error.message) })
  await assert.rejects(() => channel.poll('session-1', { force: true }), /boom/)
  assert.deepEqual(failures, ['boom'])
  off()
})

test('没有订阅者的裸 poll 保留去重壳；发生订阅并退订后才删除 entry', async t => {
  const { channel, timers } = makeChannel()
  t.after(() => channel.stop())
  const first = await within(channel.poll('session-1', { force: true }), t)
  assert.ok(first && Array.isArray(first.jobs))
  assert.equal(await within(channel.poll('session-1'), t), null, 'bare poll keeps text for non-force dedupe')
  const seen = []
  const off = channel.subscribe('session-1', { onState: value => seen.push(value) })
  assert.equal(seen.length, 1, 'existing cached value still delivered to a subscriber')
  off()
  assert.equal(timers.timers.size, 0, 'last unsubscribe clears its timer before dropping the entry')
  const afterDrop = await within(channel.poll('session-1'), t)
  assert.ok(afterDrop && Array.isArray(afterDrop.jobs), 'a new bare entry parses the same text after the old entry was dropped')
  assert.equal(await within(channel.poll('session-1'), t), null, 'new bare entry again dedupes non-force polls')
})

test('退订时仍有在飞请求：finally 删除 orphan entry，不重挂 timer', async t => {
  const client = loadClient().client
  const timers = fakeTimers()
  let releaseFirst
  let requests = 0
  const channel = client.createStateChannel({
    request: () => { requests += 1; return requests === 1 ? new Promise(resolve => { releaseFirst = resolve }) : Promise.resolve(stateText()) },
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  })
  t.after(() => channel.stop())
  const off = channel.subscribe('session-1', {})
  const flight = channel.poll('session-1')
  off()
  assert.equal(timers.timers.size, 0, 'unsubscribe already cleared timer even while request is in flight')
  releaseFirst(stateText())
  const value = await within(flight, t)
  assert.ok(value && Array.isArray(value.jobs))
  assert.equal(timers.timers.size, 0, 'orphan finally must not re-arm a timer')
  const fresh = await within(channel.poll('session-1'), t)
  assert.ok(fresh && Array.isArray(fresh.jobs), 'entry was deleted so the next bare poll parses anew')
  assert.equal(requests, 2)
})

test('退订后重订阅同一会话：旧请求的 finally 按身份与 orphaned 保留新 entry', async t => {
  const client = loadClient().client
  const timers = fakeTimers()
  let releaseFirst
  let requests = 0
  const channel = client.createStateChannel({
    request: () => { requests += 1; return requests === 1 ? new Promise(resolve => { releaseFirst = resolve }) : Promise.resolve(stateText()) },
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  })
  t.after(() => channel.stop())
  const off = channel.subscribe('session-1', {})
  const flight = channel.poll('session-1')
  off()
  const seen = []
  const offAgain = channel.subscribe('session-1', { onState: value => seen.push(value) })
  releaseFirst(stateText())
  await within(flight, t)
  assert.equal(requests, 1)
  assert.equal(seen.length, 1, 'resubscribed listener receives the completing in-flight result')
  assert.equal(await within(channel.poll('session-1'), t), null, 'new entry text was kept; old finally did not delete it')
  assert.equal(requests, 2, 'a non-force poll still performs its request and dedupes against retained text')
  offAgain()
  assert.equal(timers.timers.size, 0)
})

test('两个订阅者只退订一个：entry 仍非 orphan，另一订阅者继续收状态', async t => {
  const { channel, timers, requests } = makeChannel()
  t.after(() => channel.stop())
  const seenB = []
  const offA = channel.subscribe('session-1', {})
  const offB = channel.subscribe('session-1', { onState: value => seenB.push(value) })
  offA()
  assert.equal(timers.timers.size, 1)
  await within(timers.tick(), t)
  assert.equal(requests(), 1)
  assert.equal(seenB.length, 1)
  const before = requests()
  assert.equal(await within(channel.poll('session-1'), t), null)
  assert.equal(requests(), before + 1)
  assert.equal(timers.timers.size, 1)
  offB()
  assert.equal(timers.timers.size, 0)
})
