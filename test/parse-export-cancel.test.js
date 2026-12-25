import assert from 'node:assert/strict'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { createParseExport } from '../lib/parse-export.js'
import { PaperResolver } from '../lib/resolver.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, withTimeout } from './helpers.mjs'

const exists = async p => { try { await access(p); return true } catch { return false } }
const wait = ms => new Promise(r => setTimeout(r, ms))
const logger = { info() {}, warn() {}, error() {} }

function watchUncaught(t) {
  let count = 0
  const fn = () => { count += 1 }
  process.on('uncaughtException', fn)
  t.after(() => process.removeListener('uncaughtException', fn))
  return () => count
}

async function seedPdf(root, name) {
  const dir = join(root, 'papers')
  await mkdir(dir, { recursive: true })
  const p = join(dir, name)
  await writeFile(p, '%PDF-1.7 parse-export cancel ' + name)
  return p
}

function gatedParseFactory() {
  const gates = []
  const calls = []
  const sdkParse = async input => {
    calls.push(input)
    await new Promise(r => gates.push(r))
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'full.md'), '# Export Parsed\n\nBody text paragraph.\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
  return { sdkParse, calls, gates, releaseAll() { while (gates.length) gates.shift()() } }
}

async function until(fn, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await fn()) return
    if (Date.now() > deadline) throw new Error('超时等待：' + label)
    await wait(15)
  }
}

test('CR-04 runSlot 真实 AbortController：50ms 内 AbortError 拒绝、waiters 清零、active 不重复扣减且零 uncaughtException', { timeout: 20000 }, async t => {
  const uncaught = watchUncaught(t)
  const root = tempRoot(t, 'dsh-paper-cr04-slot-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = new PaperResolver(repository, { logger, maxConcurrent: 1 })
  let releaseFirst
  const firstGate = new Promise(r => { releaseFirst = r })
  t.after(() => { releaseFirst() })
  const first = withTimeout(resolver.runSlot(() => firstGate), 5000, 'first runSlot')
  assert.equal(resolver.active, 1)

  const secondController = new AbortController()
  let taskRan = 0, settledTimes = 0
  const second = resolver.runSlot(async () => { taskRan += 1 }, { signal: secondController.signal }).finally(() => { settledTimes += 1 })
  const caughtSecond = second.catch(e => e)
  await until(() => resolver.slotWaiters.length === 1, 'second queued in slotWaiters')
  const beforeAbort = Date.now()
  secondController.abort(new Error('user cancel'))
  secondController.abort(new Error('second abort duplicate'))
  const err = await withTimeout(caughtSecond, 50, 'second runSlot abort reject')
  assert.ok(Date.now() - beforeAbort < 200)
  assert.equal(err.name, 'AbortError')
  assert.equal(err.code, 'ABORT_ERR')
  assert.equal(resolver.slotWaiters.length, 0, 'abort 后 waiters 清零')
  assert.equal(resolver.active, 1, '未获位 abort 不动 active')
  assert.equal(taskRan, 0, '未获位任务回调未执行')
  await wait(20)
  assert.equal(settledTimes, 1, 'promise 只结算一次（重复 abort/监听幂等）')
  releaseFirst()
  await first
  assert.equal(resolver.active, 0, '第一个释放后 active 归 0')
  assert.equal(resolver.slotWaiters.length, 0)
  assert.equal(uncaught(), 0, '无 uncaughtException（原 signal ReferenceError 防线）')
})

test('CR-04 集成 (i)：maxConcurrent:1 下 3 篇只有 1 篇进 sdkParse，pe.stop 后释放槽无新 parse/md/清单写入，重启 queued 退 pending', { timeout: 20000 }, async t => {
  const uncaught = watchUncaught(t)
  const root = tempRoot(t, 'dsh-paper-cr04-i-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const gp = gatedParseFactory()
  t.after(() => gp.releaseAll())
  const resolver = new PaperResolver(repository, { logger, maxConcurrent: 1, sdkConfig: () => ({ secret: 'k' }), sdkParse: gp.sdkParse })
  const pe = createParseExport({ root: runtime, repository, slots: resolver, logger })
  t.after(async () => { gp.releaseAll(); await withTimeout(pe.whenIdle(), 5000, 'cleanup idle').catch(() => {}) })

  const pdfs = [await seedPdf(root, 'a.pdf'), await seedPdf(root, 'b.pdf'), await seedPdf(root, 'c.pdf')]
  await pe.add(pdfs)
  await pe.startRun()
  await until(() => gp.calls.length === 1 && resolver.slotWaiters.length === 2, '1 running + 2 ungranted waiters')
  const inMem = pe.list().items.map(i => i.status).sort()
  assert.deepEqual(inMem, ['queued', 'queued', 'running'], '未获位项保持 queued 而非 running')

  const stopped = await withTimeout(pe.stop({ timeoutMs: 40 }), 3000, 'pe.stop')
  assert.equal(stopped.drained, false)
  await assert.rejects(pe.startRun(), /已停止/, 'stop 后 startRun 拒绝')
  await assert.rejects(pe.requeue(), /已停止/, 'stop 后 requeue 拒绝')
  const recordPath = join(runtime, 'parse-export.json')
  await until(async () => (await readFile(recordPath, 'utf8')).length > 0, 'record file exists')
  // 等未获位 cancel catch 跑完（不 persist）后再取持久文件基线
  await wait(50)
  const diskBeforeRelease = await readFile(recordPath)
  const diskParsed = JSON.parse(diskBeforeRelease.toString('utf8'))
  assert.equal(diskParsed.items.filter(i => i.status === 'queued').length, 2, '持久清单未获位两项仍为 queued')

  gp.releaseAll()
  await withTimeout(pe.whenIdle(), 6000, 'pe drain after gate release')
  await wait(100)
  assert.equal(gp.calls.length, 1, '释放后不再发起新 sdkParse')
  assert.equal(resolver.active, 0, 'slots active 归 0')
  assert.equal(resolver.slotWaiters.length, 0, 'slotWaiters 清零')
  for (const p of ['a.md', 'b.md', 'c.md']) assert.equal(await exists(join(root, 'papers', p)), false, '取消后不 mirror 写用户目录 md: ' + p)
  assert.equal(pe.list().done.length, 0, '取消项不进 done')
  assert.deepEqual(await readFile(recordPath), diskBeforeRelease, '取消后不得覆盖 parse-export.json')

  const resolver2 = new PaperResolver(new PaperRepository(runtime), { logger, maxConcurrent: 1, sdkConfig: () => ({ secret: 'k' }), sdkParse: gp.sdkParse })
  const pe2 = createParseExport({ root: runtime, repository: new PaperRepository(runtime), slots: resolver2, logger })
  await withTimeout(pe2.start(), 5000, 'pe2 restart start')
  const afterReconcile = pe2.list().items.map(i => i.status).sort()
  assert.ok(afterReconcile.every(s => s === 'pending' || s === 'interrupted'), '未获位 queued 重启退 pending（已获位超时中断为 interrupted）：' + JSON.stringify(afterReconcile))
  const namesPending = pe2.list().items.filter(i => i.status === 'pending').map(i => i.pdfName).sort()
  assert.deepEqual(namesPending, ['b.pdf', 'c.pdf'], '两篇未获位项重启精确退 pending')
  assert.equal(gp.calls.length, 1, '重启对账不自动花钱重跑')
  await pe2.stop({ timeoutMs: 50 })
  assert.equal(uncaught(), 0)
})

test('CR-04 集成 (ii)：宽限内正常完成的条目照常 mirror 用户目录、进 done，stop 返回 drained:true 且槽位配对归零', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr04-ii-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  let release, enteredResolve
  const gate = new Promise(r => { release = r })
  const entered = new Promise(r => { enteredResolve = r })
  t.after(() => { release() })
  const resolver = new PaperResolver(repository, {
    logger, maxConcurrent: 1, sdkConfig: () => ({ secret: 'k' }),
    sdkParse: async input => {
      enteredResolve()
      await gate
      await mkdir(join(input.outputDir, 'images'), { recursive: true })
      await writeFile(join(input.outputDir, 'full.md'), '# Grace Export\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
    },
  })
  const pe = createParseExport({ root: runtime, repository, slots: resolver, logger })
  t.after(async () => { release(); await withTimeout(pe.whenIdle(), 3000, 'cleanup idle').catch(() => {}) })
  await pe.add([await seedPdf(root, 'grace.pdf')])
  await pe.startRun()
  await withTimeout(entered, 4000, 'sdk entered')
  const stopP = pe.stop({ timeoutMs: 2500 })
  await wait(30)
  release()
  const res = await withTimeout(stopP, 4000, 'pe grace stop')
  assert.equal(res.drained, true)
  await withTimeout(pe.whenIdle(), 5000, 'idle')
  assert.equal(await readFile(join(root, 'papers', 'grace.md'), 'utf8'), '# Grace Export\n')
  assert.equal(pe.list().done.length, 1)
  assert.equal(pe.list().items.length, 0)
  assert.equal(resolver.active, 0)
  assert.equal(resolver.slotWaiters.length, 0)
})

test('CR-04 remove 与未获位 inFlight：移出的项被 abort 且槽位释放后绝不运行，其余项正常完成', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr04-rm-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  let releaseExt
  const extGate = new Promise(r => { releaseExt = r })
  t.after(() => { releaseExt() })
  const resolver = new PaperResolver(repository, {
    logger, maxConcurrent: 1, sdkConfig: () => ({ secret: 'k' }),
    sdkParse: async input => {
      await mkdir(join(input.outputDir, 'images'), { recursive: true })
      await writeFile(join(input.outputDir, 'full.md'), '# Ran\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
    },
  })
  const pe = createParseExport({ root: runtime, repository, slots: resolver, logger })
  const holder = resolver.runSlot(() => extGate)
  assert.equal(resolver.active, 1)
  const p1 = await seedPdf(root, 'keep-run.pdf'), p2 = await seedPdf(root, 'removed-run.pdf')
  const { added } = await pe.add([p1, p2])
  await pe.startRun()
  await until(() => resolver.slotWaiters.length === 2, 'two ungranted waiters')
  const removedId = added.find(i => i.pdfName === 'removed-run.pdf').id
  await pe.remove(removedId)
  assert.equal(pe.list().items.some(i => i.id === removedId), false)
  releaseExt()
  await holder
  await withTimeout(pe.whenIdle(), 8000, 'idle after remove')
  await wait(80)
  assert.equal(await exists(join(root, 'papers', 'keep-run.md')), true, '未被移除的项槽位释放后正常运行')
  assert.equal(await exists(join(root, 'papers', 'removed-run.md')), false, '被 remove 的未获位项绝不运行')
  assert.equal(pe.list().done.length, 1)
  assert.equal(pe.list().done[0].id, added.find(i => i.pdfName === 'keep-run.pdf').id)
  assert.equal(resolver.active, 0)
  assert.equal(resolver.slotWaiters.length, 0)
})

test('CR-04 pe.stop 不误伤共享 resolver 上别人的 slot 任务；许可零泄漏', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr04-share-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  let releaseOther, otherStartedResolve
  const otherGate = new Promise(r => { releaseOther = r })
  const otherStarted = new Promise(r => { otherStartedResolve = r })
  t.after(() => { releaseOther() })
  let otherDone = false, sdkCalls = 0
  const resolver = new PaperResolver(repository, {
    logger, maxConcurrent: 1, sdkConfig: () => ({ secret: 'k' }),
    sdkParse: async () => { sdkCalls += 1; return { content: [] } },
  })
  const otherP = resolver.runSlot(async () => { otherStartedResolve(); await otherGate; otherDone = true })
  await otherStarted
  const pe = createParseExport({ root: runtime, repository, slots: resolver, logger })
  await pe.add([await seedPdf(root, 'waiter.pdf')])
  await pe.startRun()
  await until(() => resolver.slotWaiters.length === 1, 'pe queued behind other slot')
  await withTimeout(pe.stop({ timeoutMs: 30 }), 3000, 'pe stop')
  releaseOther()
  await withTimeout(otherP, 4000, 'other runSlot completes')
  assert.equal(otherDone, true, '共享池上别人的 runSlot 未被 pe.stop abort')
  await withTimeout(pe.whenIdle(), 4000, 'pe idle')
  assert.equal(sdkCalls, 0)
  assert.equal(resolver.active, 0)
  assert.equal(resolver.slotWaiters.length, 0)
})

test('CR-04 多轮 startRun / stop / 重启后 active 与 slotWaiters 全部归零且 Promise 全部 settle', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr04-loop-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  let totalCalls = 0
  for (let round = 0; round < 3; round++) {
    let releaseCur
    const curGate = new Promise(r => { releaseCur = r })
    t.after(() => { releaseCur() })
    const resolver = new PaperResolver(repository, {
      logger, maxConcurrent: 1, sdkConfig: () => ({ secret: 'k' }),
      sdkParse: async input => {
        totalCalls += 1
        await curGate
        await mkdir(join(input.outputDir, 'images'), { recursive: true })
        await writeFile(join(input.outputDir, 'full.md'), '# Round\n')
        return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
      },
    })
    const pe = createParseExport({ root: runtime, repository, slots: resolver, logger })
    await pe.add([await seedPdf(root, 'loop-' + round + '-a.pdf'), await seedPdf(root, 'loop-' + round + '-b.pdf')])
    await pe.startRun()
    await until(() => totalCalls >= round + 1 && resolver.slotWaiters.length >= 1, 'round ' + round + ' queued')
    const st = await withTimeout(pe.stop({ timeoutMs: 20 }), 3000, 'round stop ' + round)
    assert.equal(st.drained, false)
    const callsAtStop = totalCalls
    releaseCur()
    await withTimeout(pe.whenIdle(), 5000, 'round idle ' + round)
    await wait(60)
    assert.equal(totalCalls, callsAtStop, '第 ' + round + ' 轮 stop 后无新 sdkParse')
    assert.equal(resolver.active, 0, 'active 配对归零')
    assert.equal(resolver.slotWaiters.length, 0, 'waiters 清零')
  }
})

test('CR-04 B3 cleanScratch 未完成前不释放 inFlight：requeue 在 gate 阻塞清理期间不启动新解析，放行后新解析正常完成', { timeout: 20000 }, async t => {
  const uncaught = watchUncaught(t)
  const root = tempRoot(t, 'dsh-paper-cr04-b3-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const pdfFile = await seedPdf(root, 'b3-gate.pdf')
  let releaseClean, enteredCleanResolve, calls = 0, runningNow = 0, maxConcurrentSeen = 0
  const cleanGate = new Promise(r => { releaseClean = r })
  const enteredClean = new Promise(r => { enteredCleanResolve = r })
  t.after(() => { releaseClean() })
  let blockNextClean = true
  const rmImpl = async (target, opts) => {
    if (blockNextClean) {
      blockNextClean = false
      enteredCleanResolve()
      await cleanGate
    }
    return rm(target, opts)
  }
  const sdkParse = async ({ outputDir }) => {
    calls += 1
    const callNo = calls
    runningNow += 1
    maxConcurrentSeen = Math.max(maxConcurrentSeen, runningNow)
    try {
      if (callNo <= 2) { await wait(20); throw new Error('injected non-cancel parse failure #' + callNo) }
      await mkdir(join(outputDir, 'images'), { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# B3 Requeue\n\nSecond run body paragraph.\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    } finally {
      runningNow -= 1
    }
  }
  const resolver = new PaperResolver(repository, {
    logger,
    maxConcurrent: 1,
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-api', secret: 'k' }),
    sdkParse,
  })
  const pe = createParseExport({ root: runtimeRoot, repository, slots: resolver, logger, rmImpl })
  await pe.add([pdfFile])
  const id = pe.list().items[0].id
  await pe.startRun(id)
  await withTimeout(enteredClean, 8000, '旧任务 cleanScratch 进入 rmImpl gate')
  assert.equal(pe.list().items.find(i => i.id === id)?.status, 'failed')
  const callsAtGate = calls
  const rq = await withTimeout(pe.requeue(id), 5000, 'cleanScratch 阻塞期间 requeue')
  assert.equal(rq.queued, 1)
  await wait(200)
  assert.equal(calls, callsAtGate, 'cleanScratch 未完成前新解析不得启动')
  assert.equal(maxConcurrentSeen, 1, '同 id 无并发两个解析实例')
  releaseClean()
  await withTimeout(pe.whenIdle(), 8000, '放行 cleanScratch 后队列排空')
  const view = pe.list()
  assert.equal(view.items.length, 0, '新任务成功后从 items 移除')
  assert.equal(view.done.length, 1, '新任务产出成功写入 done')
  assert.equal(calls, 3, '第二轮解析恰好跑一次（vlm 一次即成功）')
  assert.equal(resolver.active, 0, 'active 归零')
  assert.equal(resolver.slotWaiters.length, 0, 'slotWaiters 清空')
  assert.equal(uncaught(), 0, '无 uncaughtException')
})


