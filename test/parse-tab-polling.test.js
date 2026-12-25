import assert from 'node:assert/strict'
import test from 'node:test'
import { createReactStub, loadClient } from './helpers.mjs'

const settle = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)) }
async function withTimeout(promise, t, ms = 3000) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('parse polling test timed out')), ms) })]) } finally { clearTimeout(timer) }
}
function fakeIntervals() {
  const timers = new Map(); let sequence = 1
  return {
    timers,
    setInterval(fn, ms) { const id = sequence++; timers.set(id, { fn, ms }); return id },
    clearInterval(id) { timers.delete(id) },
    intervals: () => [...timers.values()].map(timer => timer.ms),
    async tick() { for (const [, timer] of [...timers]) { timer.fn(); await settle() } },
  }
}
function eventDocument(initial = 'visible') {
  const listeners = new Set()
  return {
    visibilityState: initial,
    addEventListener(type, fn) { if (type === 'visibilitychange') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'visibilitychange') listeners.delete(fn) },
    emit(type) { if (type !== 'visibilitychange') return; for (const fn of [...listeners]) fn({ type }) },
    listenerCount: () => listeners.size,
  }
}
function mountParsePanel(t, { initialVisibility = 'visible', fetchImpl } = {}) {
  const React = createReactStub()
  let active = false; let cleanup = null
  React.useEffect = setup => { if (active) return; active = true; cleanup = setup() }
  const events = eventDocument(initialVisibility)
  const loaded = loadClient(React, undefined, {}, {}, events)
  const doc = loaded.document
  doc.visibilityState = initialVisibility
  const baselineListeners = events.listenerCount()
  const panels = new Map()
  loaded.client.apply({
    effect(setup) { return setup() },
    sidebarRightTabs: { register() { return () => {} } },
    layout: { openRightbar() {} },
    sidebarRight: { registerCloseHandler() { return () => {} }, openTab() {} },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) { if (value.name === 'sidebar.right.pane.tab') panels.set(value.key, component); return () => {} },
    },
  })
  const panel = panels.get('dsh-paper-parse')
  const intervals = fakeIntervals()
  const realSetInterval = globalThis.setInterval; const realClearInterval = globalThis.clearInterval; const realFetch = globalThis.fetch
  globalThis.setInterval = intervals.setInterval; globalThis.clearInterval = intervals.clearInterval
  globalThis.fetch = fetchImpl
  let unmounted = false
  const unmount = () => { if (unmounted) return; unmounted = true; if (cleanup) { const fn = cleanup; cleanup = null; fn() } active = false }
  t.after(() => {
    unmount()
    globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; globalThis.fetch = realFetch
  })
  return { React, panel, doc, intervals, unmount, baselineListeners }
}
const okBody = (name = 'fresh') => ({ items: [{ id: 'i1', pdfName: name + '.pdf', status: 'running', error: '', markdown: '' }], done: [], limits: {} })
const okResponse = body => ({ ok: true, status: 200, json: async () => body })

test('ParsePanel：可见时2s轮询；hidden停表；恢复立即补拉；卸载清timer与监听', async t => {
  let calls = 0
  const env = mountParsePanel(t, { fetchImpl: async url => { if (String(url).includes('/parse-list')) calls += 1; return okResponse(okBody()) } })
  t.after(() => env.unmount())
  await withTimeout((async () => {
    env.React.render(env.panel, {})
    assert.equal(calls, 1, 'first render loads once')
    assert.deepEqual(env.intervals.intervals(), [2000])
    assert.equal(env.doc.listenerCount(), env.baselineListeners + 1, 'ParsePanel registers one visibility listener')
    await settle()
    env.doc.visibilityState = 'hidden'
    env.doc.emit('visibilitychange')
    assert.equal(env.intervals.timers.size, 0, 'hidden clears interval')
    await settle(); assert.equal(calls, 1, 'hidden makes no new request')
    env.doc.visibilityState = 'visible'
    env.doc.emit('visibilitychange')
    assert.equal(calls, 2, 'visible immediately refreshes')
    assert.deepEqual(env.intervals.intervals(), [2000], 'visible restarts 2s timer')
    await settle()
    await env.intervals.tick()
    assert.equal(calls, 3, 'one visible timer tick performs one request')
    env.unmount()
    assert.equal(env.intervals.timers.size, 0, 'unmount clears interval')
    assert.equal(env.doc.listenerCount(), env.baselineListeners, 'unmount removes only the ParsePanel visibility listener')
    env.doc.visibilityState = 'hidden'; env.doc.emit('visibilitychange'); env.doc.visibilityState = 'visible'; env.doc.emit('visibilitychange')
    await settle(); assert.equal(calls, 3, 'unmounted panel ignores visibility events')
  })(), t)
})

test('ParsePanel：hidden期间旧响应不落地；恢复时旧请求未结清则等它结束再串行补拉，绝不重叠', async t => {
  const pending = []; let calls = 0
  const env = mountParsePanel(t, { fetchImpl: async url => { if (String(url).includes('/parse-list')) calls += 1; assert.match(String(url), /\/parse-list/); return new Promise(resolve => pending.push(resolve)) } })
  t.after(() => env.unmount())
  await withTimeout((async () => {
    env.React.render(env.panel, {})
    await settle()
    assert.equal(calls, 1); assert.equal(pending.length, 1); assert.equal(env.intervals.timers.size, 1)
    env.doc.visibilityState = 'hidden'; env.doc.emit('visibilitychange')
    assert.equal(env.intervals.timers.size, 0)
    env.doc.visibilityState = 'visible'; env.doc.emit('visibilitychange')
    assert.deepEqual(env.intervals.intervals(), [2000])
    assert.equal(calls, 1, 'resume while old request is in flight must not overlap a second request')
    pending.shift()(okResponse(okBody('stale')))
    await settle()
    assert.equal(calls, 2, 'queued resume refresh starts serially after stale request settles')
    const whilePending = JSON.stringify(env.React.render(env.panel, {}))
    assert.doesNotMatch(whilePending, /stale\.pdf/, 'hidden/stale response must not update the list')
    assert.equal(calls, 2)
    pending.shift()(okResponse(okBody('fresh')))
    await settle()
    const rendered = JSON.stringify(env.React.render(env.panel, {}))
    assert.match(rendered, /fresh\.pdf/)
    assert.doesNotMatch(rendered, /stale\.pdf/)
    assert.equal(calls, 2, 'no duplicate request after fresh result')
  })(), t)
})

test('ParsePanel：单个请求在飞时多次定时/恢复触发只合并为一个后续刷新', async t => {
  const pending = []; let calls = 0
  const env = mountParsePanel(t, { fetchImpl: async () => { calls += 1; return new Promise(resolve => pending.push(resolve)) } })
  t.after(() => env.unmount())
  await withTimeout((async () => {
    env.React.render(env.panel, {})
    await settle(); assert.equal(calls, 1)
    await env.intervals.tick(); await env.intervals.tick()
    await env.intervals.tick()
    assert.equal(calls, 1, 'overlapping timer ticks never start a second request')
    pending.shift()(okResponse(okBody('first')))
    await settle(); assert.equal(calls, 2, 'coalesced follow-up runs exactly once after the in-flight request')
    pending.shift()(okResponse(okBody('second')))
    await settle(); assert.equal(calls, 2)
    const rendered = JSON.stringify(env.React.render(env.panel, {}))
    assert.match(rendered, /second\.pdf/)
  })(), t)
})

test('ParsePanel：以hidden状态挂载时首屏不拉取也不排程，显示后才拉取', async t => {
  let calls = 0
  const env = mountParsePanel(t, { initialVisibility: 'hidden', fetchImpl: async () => { calls += 1; return okResponse(okBody()) } })
  t.after(() => env.unmount())
  await withTimeout((async () => {
    env.React.render(env.panel, {})
    await settle()
    assert.equal(calls, 0, 'hidden mount does not load in render')
    assert.equal(env.intervals.timers.size, 0)
    env.doc.visibilityState = 'visible'; env.doc.emit('visibilitychange')
    await settle()
    assert.equal(calls, 1)
    assert.deepEqual(env.intervals.intervals(), [2000])
  })(), t)
})
