import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'

import { killProcessTree, runMineruSdkHelper } from '../lib/mineru-sdk.js'
import { runPdfMetadataHelper } from '../lib/pdf-metadata.js'
import { runPageImageHelper } from '../lib/page-image.js'
import { withTimeout } from './helpers.mjs'

function fakeChild(pid = 43210) {
  const c = new EventEmitter()
  c.pid = pid
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.stdin = new EventEmitter()
  c.stdin.end = () => {}
  let kills = 0
  c.kill = () => { kills += 1; return true }
  c.killCount = () => kills
  return c
}

function useSpawnMock(t, impl) {
  const m = t.mock.method(childProcess, 'spawn', impl)
  syncBuiltinESMExports()
  t.after(() => { m.mock.restore(); syncBuiltinESMExports() })
  return m
}

test('CR-12 预中止 signal：三个 helper 在 spawn 之前直接 reject，spawn 调用严格 0 次', { timeout: 20000 }, async t => {
  let spawnCalls = 0
  useSpawnMock(t, () => { spawnCalls += 1; return fakeChild() })
  for (const run of [runMineruSdkHelper, runPdfMetadataHelper, runPageImageHelper]) {
    const controller = new AbortController()
    const reason = new Error('pre-aborted reason')
    controller.abort(reason)
    await assert.rejects(
      withTimeout(run({ command: 'uvx', args: [], timeoutMs: 5000, signal: controller.signal }, {}), 1000, 'pre-abort helper'),
      err => { assert.equal(err, reason, '原样抛 signal.reason'); return true }
    )
  }
  assert.equal(spawnCalls, 0)
})

test('CR-12 注册监听后同步竞态 abort：killProcessTree 只触发一次，promise 立即 reject 不悬挂', { timeout: 20000 }, async t => {
  const child = fakeChild(54321)
  let taskkillCalls = 0
  useSpawnMock(t, cmd => {
    if (cmd === 'taskkill.exe') {
      taskkillCalls += 1
      const k = new EventEmitter()
      k.kill = () => {}
      queueMicrotask(() => k.emit('close', 1))
      return k
    }
    return child
  })
  let reads = 0
  const raceSignal = {
    reason: new Error('race'),
    get aborted() { reads += 1; return reads > 1 },
    addEventListener(_type, fn) { fn() },
    removeEventListener() {},
  }
  for (const run of [runMineruSdkHelper, runPdfMetadataHelper, runPageImageHelper]) {
    reads = 0
    await assert.rejects(
      withTimeout(run({ command: 'uvx', args: [], timeoutMs: 5000, signal: raceSignal }, {}), 2000, 'race abort helper'),
    )
  }
  await new Promise(r => setTimeout(r, 30))
  if (process.platform === 'win32') {
    assert.equal(taskkillCalls, 3, '三次 helper 各杀一次树（无双倍 abort 杀两次）')
    assert.equal(child.killCount(), 3, 'taskkill 回退后每个 child.kill 各一次')
  }
})

test('CR-12 killProcessTree：Windows taskkill 参数固定无 shell，退出码 1 回退 child.kill；POSIX 进程组失败回退 child.kill', { timeout: 20000 }, async () => {
  const calls = []
  let childKills = 0
  const okKiller = new EventEmitter()
  okKiller.kill = () => {}
  const winChild = { pid: 24680, kill: () => { childKills += 1 } }
  await withTimeout(killProcessTree(winChild, { platform: 'win32', spawnImpl: (cmd, args, opts) => {
    calls.push({ cmd, args, opts })
    queueMicrotask(() => okKiller.emit('close', 0))
    return okKiller
  } }), 3000, 'taskkill ok')
  assert.equal(calls[0].cmd, 'taskkill.exe')
  assert.deepEqual(calls[0].args, ['/PID', '24680', '/T', '/F'])
  assert.equal(calls[0].opts.stdio, 'ignore')
  assert.equal(calls[0].opts.shell, undefined)
  assert.equal(childKills, 0, 'taskkill 成功不额外 child.kill')

  const failKiller = new EventEmitter()
  failKiller.kill = () => {}
  await withTimeout(killProcessTree(winChild, { platform: 'win32', spawnImpl: () => {
    queueMicrotask(() => failKiller.emit('close', 1))
    return failKiller
  } }), 3000, 'taskkill fail')
  assert.equal(childKills, 1, 'taskkill 非 0 回退 child.kill')

  const posixKill = []
  let posixChildKill = 0
  const posChild = { pid: 13579, kill: () => { posixChildKill += 1 } }
  await killProcessTree(posChild, { platform: 'linux', killImpl: (pid, sig) => posixKill.push([pid, sig]) })
  assert.deepEqual(posixKill, [[-13579, 'SIGKILL']])
  assert.equal(posixChildKill, 0)
  await killProcessTree(posChild, { platform: 'linux', killImpl: () => { throw new Error('ESRCH') } })
  assert.equal(posixChildKill, 1, 'POSIX 进程组 kill 失败回退 child.kill')
  await killProcessTree({ pid: 'bad' }, { platform: 'win32', spawnImpl: () => { throw new Error('must not spawn for invalid pid') } })
})
