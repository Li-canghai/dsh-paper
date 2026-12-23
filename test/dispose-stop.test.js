/**
 * 停止（dispose / HMR）必须让**解析**也安静下来（审查报告 F14）。
 *
 * 过去 dispose 只结算翻译：dispose 已经完成时解析任务仍是 running，等 SDK 边界放开后，
 * 已经被替换掉的旧实例继续发布并把它写成 ready —— 与新实例的启动恢复判断（running → 判中断）
 * 打架。现在两条队列各有明确的停止语义：**停新提交 → 等在飞的收尾 → 关闭后不再写入**。
 *
 * 这里的 ctx 是宿主的最小替身，但 dispose 跑的是插件**真的**那段 effect 回调（`ctx.effect`
 * 拿到的就是它在 Cordis 里注册的那个函数），并发池、状态写入、发布路径都是真的。
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 等到 predicate 成立（默认 5s）。 */
async function waitFor(predicate, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error('超时等待：' + what)
    await wait(10)
  }
}

/** Host 替身：收路由、收 effect 的 disposer。 */
function host(root, config) {
  const routes = new Map()
  const disposers = []
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get() { return undefined },
    on() { return () => {} },
    // Cordis 的 ctx.effect(fn) 返回 disposer；这里把 fn() 的产物（插件注册的清理函数）收起来，
    // 测试自己按 Cordis 的顺序调用它们。
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return () => {}
    },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, {
    runtimeDir: join(root, 'runtime'),
    readPdfMetadata: async () => ({ title: '', author: '', created: '', available: true }),
    ...config,
  })
  const call = (method, path, body) => routes.get(`${API_BASE}${path.split('?')[0]}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }))
  /** 按 Cordis 的次序（后注册先清理）跑一遍。 */
  const dispose = async () => {
    for (const disposer of [...disposers].reverse()) await disposer()
  }
  return { call, dispose, quiet: () => waitForQuietRuntime(join(root, 'runtime')) }
}

/** 一个可以被测试卡住/放行的解析桩：`release()` 之后才产出结果。 */
function gatedParser() {
  const started = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const sdkParse = async ({ outputDir }) => {
    started.push(outputDir)
    await gate
    await mkdir(join(outputDir, 'images'), { recursive: true })
    await writeFile(join(outputDir, 'full.md'), '# Parsed after stop\nbody\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
  }
  return { started, release: () => release(), sdkParse }
}

function seedPdf(t, root, name) {
  const path = join(root, name)
  return writeFile(path, '%PDF-1.7 ' + name).then(() => path)
}

test('dispose 会等在飞的解析收尾，之后不再接新任务（F14）', async t => {
  const root = tempRoot(t, 'dsh-paper-stop-')
  // MinerU Key 在位（否则任务会以「MinerU 未配置」立刻收尾，根本走不到解析桩）。
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const parser = gatedParser()
  const { call, dispose, quiet } = host(root, { sdkParse: parser.sdkParse })
  const pdf = await seedPdf(t, root, 'stop-a.pdf')

  await call('POST', '/add', { sessionId: 'session-1', path: pdf })
  await waitFor(() => parser.started.length === 1, '解析真的开始')

  // dispose 开始：它要等在飞那一篇收尾，不能立刻返回。
  let disposed = false
  const disposing = dispose().then(() => { disposed = true })
  await wait(50)
  assert.equal(disposed, false, '有任务在飞时 dispose 不能早就完成')

  parser.release()
  await disposing
  assert.equal(disposed, true)

  const repository = new PaperRepository(join(root, 'runtime'))
  const state = await repository.snapshot()
  const jobs = Object.values(state.jobs)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].status, 'ready', '在飞那篇在关闭前正常落地（它已经付过远端调用）')
  assert.equal(Object.keys(state.documents).length, 1)

  // 关闭之后：再入队不会开跑（记录留着，下次启动按 queued 续跑）。
  const second = await seedPdf(t, root, 'stop-b.pdf')
  await call('POST', '/add', { sessionId: 'session-1', path: second })
  await wait(80)
  assert.equal(parser.started.length, 1, '停止后不再发起新的解析')
  assert.equal(await quiet(), true)
})

test('关闭之后 process 不再认领任务、也不再写状态（F14）', async t => {
  const root = tempRoot(t, 'dsh-paper-stop-closed-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const documentId = 'a'.repeat(64)
  const pdfPath = join(root, 'closed.pdf')
  await writeFile(pdfPath, '%PDF-1.7 closed')
  await repository.update(state => {
    state.jobs['job-closed'] = {
      id: 'job-closed', documentId, pdfPath, pdfName: 'closed.pdf', sessionId: 'session-1',
      status: 'queued', error: '', createdAt: '2026-10-25T00:00:00.000Z', updatedAt: '2026-10-25T00:00:00.000Z',
    }
  })
  let calls = 0
  const { PaperResolver } = await import('../lib/resolver.js')
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'test' }),
    sdkParse: async () => { calls += 1; return { content: [] } },
  })
  const stopped = await resolver.stop({ timeoutMs: 50 })
  assert.equal(stopped.drained, true, '没有在飞任务时立刻排空')

  await resolver.process('job-closed')
  assert.equal(calls, 0, '关闭后不再提交远端')
  assert.equal((await repository.snapshot()).jobs['job-closed'].status, 'queued',
    '关闭后连状态都不写：记录留给下次启动的恢复链')

  resolver.enqueue('job-closed')
  await wait(30)
  assert.equal(calls, 0, '关闭后 enqueue 不会启动任何任务')
})
