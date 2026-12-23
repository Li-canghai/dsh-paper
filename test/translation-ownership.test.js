import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import callbacks from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import test from 'node:test'
import { Worker } from 'node:worker_threads'

import { acquireFileLock, LOCK_OWNER_FILE } from '../lib/file-lock.js'
import { PaperRepository } from '../lib/storage.js'
import { translateDocumentToDisk, translationPathOf } from '../lib/translate-task.js'
import { readTranslation, translateBatch } from '../lib/translate.js'
import { writeUsage } from '../lib/usage.js'
import { tempRoot } from './helpers.mjs'

// 在真实 I/O 的精确边界插入另一个宿主的动作，不靠 sleep 猜时序。
async function intercept(method, hook, run, target = fs) {
  const original = target[method]
  target[method] = (...args) => hook(original, ...args)
  syncBuiltinESMExports()
  return Promise.resolve().then(run).finally(() => {
    target[method] = original
    syncBuiltinESMExports()
  })
}

const options = { heartbeatMs: 60_000, skipBusy: true, retryMs: 1 }
const expire = (path, id) => fs.writeFile(join(path, LOCK_OWNER_FILE), JSON.stringify({ id, at: 1 }))

test('迟到的过期快照不能逐出刚完成认领的宿主', async t => {
  let successor, late
  t.after(async () => {
    await late?.release()
    await successor?.release()
  })
  const path = join(tempRoot(t), '.lock')
  await fs.mkdir(path)
  await expire(path, 'old')
  let injected = false
  // 观察完旧快照、尚未进入短锁时，另一个宿主完成接管。
  late = await intercept('mkdir', async (make, file, ...args) => {
    if (!injected && file.startsWith(path + '.guard.')) {
      injected = true
      successor = await acquireFileLock(path, options)
      await successor.assertOwned()
    }
    return make(file, ...args)
  }, () => acquireFileLock(path, options))
  assert.ok(injected)
  assert.equal(late, null)
  await successor.assertOwned()
})

function model(zh) {
  return { async prepareCall(config) {
    return { config, async *stream() {
      yield { type: 'text-delta', text: JSON.stringify([{ id: 'p1-p1', zh }]) }
    } }
  } }
}

test('译文临时文件写完后被接管，旧宿主不能覆盖接管者的译文', async t => {
  let old, successor
  t.after(async () => {
    await old?.release()
    await successor?.release()
  })
  const root = tempRoot(t)
  const document = { id: 'x', pdfPath: join(root, 'paper.pdf'), artifact: {
    kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', contentPath: 'paper.content.json',
    outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json',
  } }
  await fs.writeFile(join(root, 'paper.md'), '# Title')
  await fs.writeFile(join(root, 'paper.content.json'), JSON.stringify([{ type: 'text', text: 'First', page_idx: 0 }]))
  const target = translationPathOf(document)
  const path = join(root, '.lock')
  old = await acquireFileLock(path, options)
  let injected = false
  const translate = (lease, zh) => translateDocumentToDisk(document, {
    llm: model(zh), assertOwned: lease.assertOwned, lease,
  })
  const delayed = intercept('writeFile', async (write, file, ...args) => {
    await write(file, ...args)
    if (!injected && file.startsWith(target + '.') && file.endsWith('.tmp')) {
      injected = true
      await expire(path, old.id)
      successor = await acquireFileLock(path, options)
      await translate(successor, 'new')
    }
  }, () => translate(old, 'late'))
  await assert.rejects(delayed, /接管/)
  assert.ok(injected)
  assert.equal((await readTranslation(target)).blocks[0].zh, 'new')
  assert.equal((await fs.readdir(root)).some(file => file.endsWith('.tmp')), false)
  await successor.assertOwned()
})

test('账本重试 rename 前重验租约，失主不能覆盖新账本', async t => {
  let old, successor
  t.after(async () => {
    await old?.release()
    await successor?.release()
  })
  const root = tempRoot(t)
  const path = join(root, '.lock')
  const target = join(root, 'usage.json')
  old = await acquireFileLock(path, options)
  let injected = false, takingOver = false
  await assert.rejects(intercept('rename', async (rename, source, destination) => {
    if (!injected && destination === target) {
      injected = true
      // 首次发布失败；退避时接管。不能沿用上一次 rename 的身份校验。
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    return rename(source, destination)
  }, () => intercept('rmdir', async (remove, file, ...args) => {
    await remove(file, ...args)
    if (injected && !takingOver && file === path + '.guard') {
      takingOver = true
      await expire(path, old.id)
      successor = await acquireFileLock(path, options)
      await fs.writeFile(target, 'new')
    }
  }, () => writeUsage(target, { records: {} }, [old]))), /接管/)
  assert.ok(injected && successor)
  assert.equal(await fs.readFile(target, 'utf8'), 'new')
})

test('旧宿主即使已生成终态快照也不能在接管后提交 state.json', async t => {
  let old, successor
  t.after(async () => {
    await old?.release()
    await successor?.release()
  })
  const root = tempRoot(t)
  const repository = new PaperRepository(root)
  await repository.update(state => { state.settings.translationLanguage = 'en' })
  const lock = repository.translationLockPath('paper')
  old = await repository.claimTranslation('paper')
  await assert.rejects(intercept('writeFile', async (write, file, ...args) => {
    await write(file, ...args)
    if (file.startsWith(join(root, '.state.')) && file.endsWith('.tmp') && !file.includes('.state.lock')) {
      await expire(lock, old.id)
      successor = await repository.claimTranslation('paper')
    }
  }, () => repository.update(state => { state.settings.translationLanguage = 'zh' }, [old])), /接管/)
  assert.equal((await repository.snapshot()).settings.translationLanguage, 'en')
  await successor.assertOwned()
})

test('模型在飞不占仲裁锁；失主不再发第二次请求', async t => {
  let old, successor
  t.after(async () => {
    await old?.release()
    await successor?.release()
  })
  const path = join(tempRoot(t), '.lock')
  old = await acquireFileLock(path, options)
  let calls = 0
  const llm = { async prepareCall(config) {
    calls += 1
    return { config, async *stream() {
      await expire(path, old.id)
      successor = await acquireFileLock(path, options)
      yield { type: 'text-delta', text: '[]' } // 故意漏译，正常应触发重试
    } }
  } }
  const blocks = [{ id: 'p1-p1', type: 'para', page: 1, sourceText: 'First' }]
  await assert.rejects(translateBatch({ blocks, blockIds: ['p1-p1'] }, { llm, lease: old, retries: 1 }), { code: 'LEASE_LOST' })
  assert.equal(calls, 1)
  await successor.assertOwned()
})

test('无效的锁记录不是空锁，不能接管或重写', async t => {
  const path = join(tempRoot(t), '.lock')
  await fs.mkdir(path)
  const owner = join(path, LOCK_OWNER_FILE)
  await fs.writeFile(owner, '{')
  await assert.rejects(acquireFileLock(path, options), SyntaxError)
  assert.equal(await fs.readFile(owner, 'utf8'), '{')
  await fs.writeFile(owner, '{"id":"another"}')
  await assert.rejects(acquireFileLock(path, options), /锁记录无效/)
})

test('首次持有者发布失败返回原始 I/O 错误，短锁及临时文件都清理', async t => {
  const path = join(tempRoot(t), '.lock')
  const failure = Object.assign(new Error('owner write failed'), { code: 'EIO' })
  let calls = 0
  await assert.rejects(intercept('rename', async (rename, source, dest) => {
    if (dest === join(path, LOCK_OWNER_FILE)) {
      calls += 1
      throw failure
    }
    return rename(source, dest)
  }, () => acquireFileLock(path, options)), error => error === failure)
  assert.equal(calls, 1)
  await assert.rejects(fs.stat(path + '.guard'), { code: 'ENOENT' })
  assert.deepEqual(await fs.readdir(path), [])
})

async function heartbeatFixture(t) {
  const { held, path } = await heldGuard(t, { ...options, heartbeatMs: 20 })
  const attempted = Promise.withResolvers()
  const deadline = setTimeout(() => attempted.reject(new Error('heartbeat did not start')), 3000)
  t.after(() => clearTimeout(deadline))
  return { held, path, owner: join(path, LOCK_OWNER_FILE), attempted }
}

test('续租遇 Windows 短暂共享冲突，重试期间旧记录完整可读', { timeout: 5000 }, async t => {
  const { held, owner, path, attempted } = await heartbeatFixture(t)
  const transient = ['EPERM', 'EACCES', 'EBUSY']
  let original, attempts = 0
  await intercept('rename', async (rename, source, dest) => {
    if (dest === owner) {
      const before = await fs.readFile(owner, 'utf8')
      if (attempts === 0) original = before
      if (attempts <= transient.length) assert.equal(before, original)
      if (attempts++ < transient.length) {
        attempted.resolve()
        throw fault(transient[attempts - 1])
      }
    }
    return rename(source, dest)
  }, async () => {
    await attempted.promise
    await held.withOwnership(async () => {
      assert.ok(attempts >= transient.length + 1)
      assert.equal(JSON.parse(await fs.readFile(owner, 'utf8')).id, held.id)
      assert.deepEqual(await fs.readdir(path), [LOCK_OWNER_FILE])
    })
    await held.release()
  })
})

for (const [code, limit] of [['EIO', 1], ['EACCES', 5]]) {
  test(`续租 ${code} 失败保留既有 owner 和原错，禁止发布`, { timeout: 5000 }, async t => {
    const { held, owner, path, attempted } = await heartbeatFixture(t)
    const failure = fault(code)
    let original, attempts = 0
    await intercept('rename', async (rename, source, dest) => {
      if (dest === owner) {
        if (++attempts === 1) original = await fs.readFile(owner, 'utf8')
        attempted.resolve()
        throw failure
      }
      return rename(source, dest)
    }, async () => {
      await attempted.promise
      await assert.rejects(held.assertOwned(), error => error === failure)
      assert.equal(attempts, limit)
      assert.deepEqual(await fs.readdir(path), [LOCK_OWNER_FILE])
      assert.equal(await fs.readFile(owner, 'utf8'), original)
      await assert.rejects(held.release(), error => error === failure)
      await assert.rejects(fs.stat(path), { code: 'ENOENT' })
    })
  })
}

test('续租失败必须在清理短锁标记前阻止下一次认主', { timeout: 5000 }, async t => {
  const { held, owner, path, attempted } = await heartbeatFixture(t)
  const guard = path + '.guard'
  const failure = fault('EIO')
  const markerDropped = Promise.withResolvers()
  const resumeCleanup = Promise.withResolvers()
  let paused = false
  await intercept('rename', async (rename, source, dest) => {
    if (dest === owner) {
      attempted.resolve()
      throw failure
    }
    return rename(source, dest)
  }, () => intercept('rmdir', async (remove, file, ...args) => {
    await remove(file, ...args)
    if (dirname(file) === guard && !paused) {
      paused = true
      markerDropped.resolve()
      await resumeCleanup.promise
    }
  }, async () => {
    await attempted.promise
    await markerDropped.promise
    await assert.rejects(held.assertOwned(), error => error === failure).finally(resumeCleanup.resolve)
    await assert.rejects(held.release(), error => error === failure)
  }))
})

test('续租退避期间持有者变化，下一次 rename 不得覆盖继任记录', { timeout: 5000 }, async t => {
  const { held, owner, path, attempted } = await heartbeatFixture(t)
  let attempts = 0
  await intercept('rename', async (rename, source, dest) => {
    if (dest === owner && ++attempts === 1) {
      await expire(path, 'successor')
      attempted.resolve()
      throw fault('EPERM')
    }
    return rename(source, dest)
  }, async () => {
    await attempted.promise
    await assert.rejects(held.assertOwned(), { code: 'LEASE_LOST' })
    await held.release()
  })
  assert.equal(attempts, 1)
  assert.deepEqual(await fs.readdir(path), [LOCK_OWNER_FILE])
  assert.equal(JSON.parse(await fs.readFile(owner, 'utf8')).id, 'successor')
})

test('续租退避期间释放锁，下一次 rename 不再执行', { timeout: 5000 }, async t => {
  const { held, owner, path, attempted } = await heartbeatFixture(t)
  let attempts = 0
  await intercept('rename', async (rename, source, dest) => {
    if (dest === owner && ++attempts === 1) {
      attempted.resolve()
      throw fault('EBUSY')
    }
    return rename(source, dest)
  }, async () => {
    await attempted.promise
    await held.release()
  })
  assert.equal(attempts, 1)
  await assert.rejects(fs.stat(path), { code: 'ENOENT' })
})

test('续租与释放都失败时保留原续租失败，释放错误单独警告', { timeout: 5000 }, async t => {
  const { held, owner, attempted } = await heartbeatFixture(t)
  const failure = fault('EIO')
  const denied = fault('EACCES')
  const warnings = []
  const emit = process.emitWarning
  t.mock.method(process, 'emitWarning', (message, opts, ...args) => {
    if (opts?.code === 'DSH_PAPER_LEASE_CLEANUP') warnings.push(message)
    else emit(message, opts, ...args)
  })
  await intercept('rename', async (rename, source, dest) => {
    if (dest === owner) {
      attempted.resolve()
      throw failure
    }
    return rename(source, dest)
  }, () => intercept('rm', async (remove, file, ...args) => {
    if (file === owner) throw denied
    return remove(file, ...args)
  }, async () => {
    await attempted.promise
    await assert.rejects(held.release(), error => error === failure)
  }))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /EACCES/)
  assert.equal(JSON.parse(await fs.readFile(owner, 'utf8')).id, held.id)
})

test('owner 临时文件清理失败时仍抛出原发布失败并单独警告', async t => {
  const path = join(tempRoot(t), '.lock')
  const failure = fault('EIO')
  const denied = fault('EACCES')
  const warnings = []
  const emit = process.emitWarning
  t.mock.method(process, 'emitWarning', (message, opts, ...args) => {
    if (opts?.code === 'DSH_PAPER_OWNER_CLEANUP') warnings.push(message)
    else emit(message, opts, ...args)
  })
  await assert.rejects(intercept('rename', async (rename, source, dest) => {
    if (dest === join(path, LOCK_OWNER_FILE)) throw failure
    return rename(source, dest)
  }, () => intercept('rm', async (remove, file, ...args) => {
    if (dirname(file) === path) throw denied
    return remove(file, ...args)
  }, () => acquireFileLock(path, options))), error => error === failure)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /EACCES/)
  await assert.rejects(fs.stat(join(path, LOCK_OWNER_FILE)), { code: 'ENOENT' })
})

test('模型立即拒绝仍完整传到调用方，不等待下一批才暴露', async t => {
  let held
  t.after(() => held?.release())
  held = await acquireFileLock(join(tempRoot(t), '.lock'), options)
  const blocks = [{ id: 'p1-p1', type: 'para', page: 1, sourceText: 'First' }]
  const llm = { async prepareCall() { throw new Error('fixture failed immediately') } }
  const result = await translateBatch({ blocks, blockIds: ['p1-p1'] }, { llm, lease: held, retries: 0 })
  assert.match(result.error, /fixture failed immediately/)
  await held.assertOwned()
})

test('短锁冲突返回时前任已离开：重新占位且不吞持续拒绝', async t => {
  let held
  t.after(() => held?.release())
  const path = join(tempRoot(t), '.lock')
  let collisions = 0
  held = await intercept('rename', async (rename, source, dest) => {
    if (dest === path + '.guard' && collisions++ === 0) {
      throw Object.assign(new Error('previous owner just left'), { code: 'EPERM' })
    }
    return rename(source, dest)
  }, () => acquireFileLock(path, options))
  assert.equal(collisions, 2)
  await held.assertOwned()
  await held.release()

  const denied = Object.assign(new Error('write access denied'), { code: 'EACCES' })
  let attempts = 0
  await assert.rejects(intercept('rename', async (rename, source, dest) => {
    if (dest === path + '.guard') {
      attempts += 1
      throw denied
    }
    return rename(source, dest)
  }, () => acquireFileLock(path, options)), error => error === denied)
  assert.equal(attempts, 3)
  assert.deepEqual(await fs.readdir(join(path, '..')), [])
})

async function heldGuard(t, lockOptions = options) {
  let held
  t.after(() => held?.release())
  const path = join(tempRoot(t), '.lock')
  held = await acquireFileLock(path, lockOptions)
  return { held, path, guard: path + '.guard' }
}

const fault = code => Object.assign(new Error('fixture: ' + code), { code })

test('Windows 短锁清理遇共享冲突时重试，不改变已提交结果', async t => {
  const { held, guard } = await heldGuard(t)
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
    let attempts = 0
    const committed = await intercept('rmdir', async (remove, file, ...args) => {
      if (file === guard && ++attempts === 1) throw fault(code)
      return remove(file, ...args)
    }, () => held.withOwnership(() => code))
    assert.equal(committed, code)
    assert.equal(attempts, 2)
    await assert.rejects(fs.stat(guard), { code: 'ENOENT' })
  }
  await held.assertOwned()
})

test('Windows 短锁扫描遇共享冲突时重试，持续拒绝与设备错误保留原异常', async t => {
  const { held, guard } = await heldGuard(t)
  for (const [code, failures, expected] of [
    ['EPERM', 1, 2], ['EACCES', 1, 2], ['EBUSY', 1, 2], ['EACCES', Infinity, 5], ['EIO', Infinity, 1],
  ]) {
    let moves = 0, scans = 0
    const failure = fault(code)
    const check = intercept('rename', async (rename, source, dest) => {
      if (dest === guard && moves++ === 0) throw fault('ENOTEMPTY')
      return rename(source, dest)
    }, () => intercept('readdir', (read, file, opts, done) => {
      if (file === guard && ++scans <= failures) return queueMicrotask(() => done(failure))
      return read(file, opts, done)
    }, held.assertOwned, callbacks))
    if (failures === Infinity) await assert.rejects(check, error => error === failure)
    else await check
    assert.equal(scans, expected)
  }
  await held.assertOwned()
})

test('清理故障单独报告，不顶掉成功、操作失败或 LEASE_LOST，残留标记下次可收回', async t => {
  const { held, path, guard } = await heldGuard(t)
  const warnings = []
  const emit = process.emitWarning
  t.mock.method(process, 'emitWarning', (message, opts, ...args) => {
    if (opts?.code === 'DSH_PAPER_GUARD_CLEANUP') warnings.push(message)
    else emit(message, opts, ...args)
  })
  let attempts = 0
  const cleanFails = (run, markerOnly = false) => intercept('rmdir', async (remove, file, ...args) => {
    if (markerOnly ? dirname(file) === guard : file === guard) {
      attempts += 1
      throw fault('EACCES')
    }
    return remove(file, ...args)
  }, run)
  const value = {}
  assert.equal(await cleanFails(() => held.withOwnership(() => value), true), value)
  assert.equal(attempts, 5)
  assert.equal((await fs.readdir(guard)).length, 1)
  await held.assertOwned()
  const primary = fault('EIO')
  await assert.rejects(cleanFails(() => held.withOwnership(() => { throw primary })), error => error === primary)
  await held.assertOwned()
  await expire(path, 'replaced')
  await assert.rejects(cleanFails(held.assertOwned), { code: 'LEASE_LOST' })
  assert.equal(warnings.length, 3)
  for (const message of warnings) assert.match(message, /EACCES/)
})

test('同机同 PID 但启动代际不同的短锁可回收', async t => {
  const { held, guard } = await heldGuard(t)
  const host = createHash('sha256').update(hostname()).digest('hex').slice(0, 12)
  const earlier = Math.round(performance.timeOrigin * 1000) - 1
  const previous = `${host}-${process.pid}-${earlier}.0.${'a'.repeat(24)}`
  await fs.mkdir(join(guard, previous), { recursive: true })
  await held.assertOwned()
  await assert.rejects(fs.stat(guard), { code: 'ENOENT' })
})

test('热重载不能误收活跃短锁；同代其他线程、旧式同 PID、异机与未知标记保持原状', async t => {
  const { held, guard, path } = await heldGuard(t)
  const reloaded = await import('../lib/file-lock.js?guard-reload')
  const inspect = async marker => {
    await expire(path, held.id)
    const halt = fault('EIO')
    let moves = 0
    // 第一次遇到非空短锁后检查它是否被误删，不用等满争用预算。
    await assert.rejects(intercept('rename', async (rename, source, dest) => {
      if (dest === guard && ++moves === 2) throw halt
      return rename(source, dest)
    }, () => reloaded.acquireFileLock(path, options)), error => error === halt)
    assert.deepEqual(await fs.readdir(guard), [marker])
  }
  const current = await held.withOwnership(async () => {
    const [marker] = await fs.readdir(guard)
    await inspect(marker)
    return marker
  })
  const [identity, thread, nonce] = current.split('.')
  const [host, pid, started] = identity.split('-')
  const worker = new Worker(`
    const { parentPort, threadId } = require('node:worker_threads')
    const { performance } = require('node:perf_hooks')
    parentPort.postMessage({ pid: process.pid, origin: performance.timeOrigin, threadId })
  `, { eval: true })
  t.after(() => worker.terminate())
  const [peer] = await once(worker, 'message')
  assert.equal(peer.pid, process.pid)
  assert.equal(peer.origin, performance.timeOrigin)
  assert.notEqual(peer.threadId, Number(thread))
  const other = host.startsWith('f') ? '0'.repeat(12) : 'f'.repeat(12)
  for (const marker of [
    `${identity}.${peer.threadId}.${nonce}`, `${host}-${pid}-${randomUUID()}`,
    `${other}-${pid}-${Number(started) - 1}.${thread}.${nonce}`, 'unknown',
  ]) {
    await fs.mkdir(join(guard, marker), { recursive: true })
    await inspect(marker)
    await fs.rmdir(join(guard, marker))
    await fs.rmdir(guard)
  }
})

test('旧式标记仅在本机异 PID 确认已退出时收回', async t => {
  const { held, guard } = await heldGuard(t)
  const host = createHash('sha256').update(hostname()).digest('hex').slice(0, 12)
  const absent = 0x7fffffff
  const probe = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, absent)
    assert.equal(signal, 0)
    throw fault('ESRCH')
  })
  await fs.mkdir(join(guard, `${host}-${absent}-${randomUUID()}`), { recursive: true })
  await held.assertOwned()
  assert.equal(probe.mock.callCount(), 1)
  await assert.rejects(fs.stat(guard), { code: 'ENOENT' })
})
