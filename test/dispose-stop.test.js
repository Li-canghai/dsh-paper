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
import { access, mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime, withTimeout } from './helpers.mjs'
import { inspectPdf } from '../lib/documents.js'
import { analysisPathsOf, writeAnalysisBundle, writeFileAtomicGuarded } from '../lib/portable.js'
import { stampOutlineRevision } from '../lib/revisions.js'
import { replaceStateFile } from '../lib/storage.js'
import { buildOutline, outlineFileText } from '../lib/outline.js'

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


// ---------------------------------------------------------------------------
// CR-03：解析停止关闭准入、shouldCommit 门禁与发布前原字节整体恢复
// ---------------------------------------------------------------------------

const SDK_TEST_CONFIG = { command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'test' }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const existsPath = async p => { try { await access(p); return true } catch { return false } }

async function seedResolverJob(t, { texEnabled = false, hooks = {}, sdkParse, limiter, onPublished, onRenamed } = {}) {
  const root = tempRoot(t, 'dsh-paper-cr03-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const pdfPath = join(root, 'sample.pdf')
  await writeFile(pdfPath, '%PDF-1.7 cr03 bytes ' + Math.random().toString(36).slice(2))
  const pdf = await inspectPdf(pdfPath)
  const jobId = 'job-cr03'
  await repository.update(state => {
    if (texEnabled) state.settings.texSourceEnabled = true
    state.jobs[jobId] = {
      id: jobId, kind: 'parse', documentId: pdf.hash, pdfPath, pdfName: 'sample.pdf', sessionId: 'session-1',
      status: 'queued', error: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }
  })
  const defaultParse = async ({ outputDir }) => {
    await mkdir(outputDir, { recursive: true })
    await writeFile(join(outputDir, 'full.md'), '# Parsed Heading\n\nBody text paragraph for CR-03 tests.\n')
    const clPath = join(outputDir, 'list_content_list.json')
    await writeFile(clPath, JSON.stringify([{ type: 'text', text: 'Body text paragraph for CR-03 tests.', bbox: [0, 0, 100, 20], page_idx: 0 }]))
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir, content_list_path: clPath }) }] }
  }
  const { PaperResolver } = await import('../lib/resolver.js')
  const logs = []
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn: m => logs.push(String(m)), error: m => logs.push('ERR ' + m) },
    sdkConfig: () => SDK_TEST_CONFIG,
    sdkParse: sdkParse ?? defaultParse,
    hooks, limiter, onPublished, onRenamed,
  })
  const analysis = analysisPathsOf(runtime, { hash: pdf.hash, name: 'sample.pdf' })
  t.after(async () => {
    if (!resolver.closed) await withTimeout(resolver.stop({ timeoutMs: 50 }), 3000, 'cleanup stop').catch(() => {})
  })
  return { root, runtime, repository, pdf, pdfPath, jobId, resolver, analysis, logs }
}

test('CR-03 (a) 慢 TeX 跨过 stop 后返回：closed 生效不发布、不写 ready、回调 0、不残留任务控制器', { timeout: 20000 }, async t => {
  let releaseTex, enteredResolve
  const texGate = new Promise(r => { releaseTex = r })
  const entered = new Promise(r => { enteredResolve = r })
  let observedAbort = null
  let published = 0, renamed = 0, parseCalls = 0
  const { repository, pdf, jobId, resolver, analysis } = await seedResolverJob(t, {
    texEnabled: true,
    onPublished: () => { published += 1 }, onRenamed: () => { renamed += 1 },
    sdkParse: async ({ outputDir }) => {
      parseCalls += 1
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# TeX Test\n\nParagraph body text\n')
      const clPath = join(outputDir, 'x_content_list.json')
      await writeFile(clPath, JSON.stringify([{ type: 'text', text: 'Paragraph body text', page_idx: 0 }]))
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir, content_list_path: clPath }) }] }
    },
  })
  resolver.applyTexSource = async ({ signal }) => {
    enteredResolve()
    await texGate
    observedAbort = signal?.aborted
    return null
  }
  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 10000, 'process slow tex')
  await withTimeout(entered, 4000, 'tex entered')
  const st = await withTimeout(resolver.stop({ timeoutMs: 20 }), 2000, 'stop 20ms')
  assert.equal(st.drained, false)
  assert.equal(resolver.closed, true)
  releaseTex()
  await running
  assert.equal(observedAbort, true, '控制器 signal 已随 stop 一起 abort')
  assert.equal(parseCalls, 1)
  assert.equal(published, 0)
  assert.equal(renamed, 0)
  const state = await repository.snapshot()
  assert.notEqual(state.jobs[jobId].status, 'ready')
  assert.notEqual(state.jobs[jobId].status, 'failed', '关闭后不写 failed 状态')
  assert.equal(state.documents[pdf.hash], undefined, '关闭后慢 TeX 返回不得发布文档记录')
  assert.equal(await existsPath(analysis.markdown), false, '不得新建正式正文文件')
  assert.equal(resolver.jobAbortControllers.size, 0)
})

test('CR-03 (b) stop 宽限期内正常完成的在飞任务照常发布并落 ready', { timeout: 20000 }, async t => {
  let releaseParse, enteredResolve
  const gate = new Promise(r => { releaseParse = r })
  const entered = new Promise(r => { enteredResolve = r })
  let published = 0
  const { repository, pdf, jobId, resolver } = await seedResolverJob(t, {
    onPublished: () => { published += 1 },
    sdkParse: async ({ outputDir }) => {
      enteredResolve()
      await gate
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# Grace Finish\n\nCompleted within grace.\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    },
  })
  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 8000, 'process grace')
  await withTimeout(entered, 4000, 'parse entered')
  const stopP = resolver.stop({ timeoutMs: 2500 })
  await wait(30)
  assert.equal(resolver.closed, false, '宽限期内尚未置 closed')
  releaseParse()
  const st = await withTimeout(stopP, 3000, 'stop grace wait')
  assert.equal(st.drained, true)
  assert.equal(resolver.closed, true, '宽限结束后同样置 closed')
  await running
  const state = await repository.snapshot()
  assert.equal(state.jobs[jobId].status, 'ready')
  assert.ok(state.documents[pdf.hash], '宽限内完成的文档已落 state')
  assert.equal(published, 1)
})

test('CR-03 (c) limiter 冷却阻塞中 stop：AbortSignal 中断等待且不触 sdkParse、不残留控制器', { timeout: 20000 }, async t => {
  const { SubmissionLimiter } = await import('../lib/resolver.js')
  const limiter = new SubmissionLimiter(5, 60000)
  limiter.cooldownUntil = Date.now() + 60000
  let parseCalls = 0
  const { repository, pdf, jobId, resolver } = await seedResolverJob(t, {
    limiter,
    sdkParse: async () => { parseCalls += 1; return { content: [] } },
  })
  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 8000, 'limiter blocked process')
  await withTimeout((async () => { while ((await repository.snapshot()).jobs[jobId].status !== 'running') await wait(10) })(), 3000, 'job claimed running')
  await resolver.stop({ timeoutMs: 20 })
  assert.equal(resolver.closed, true)
  await running
  assert.equal(parseCalls, 0, 'limiter 被 abort 后不得调用 sdkParse')
  assert.equal((await repository.snapshot()).jobs[jobId].status, 'running')
  assert.equal(resolver.jobAbortControllers.size, 0)
  assert.equal((await repository.snapshot()).documents[pdf.hash], undefined)
})

test('CR-03 (d) 新代次接管改写 claimToken 后，旧实例终态 ready 不覆盖该 job', { timeout: 20000 }, async t => {
  const { repository, runtime, jobId, resolver } = await seedResolverJob(t)
  const peer = new PaperRepository(runtime)
  let touched = false
  const { PaperResolver } = await import('../lib/resolver.js')
  // 用带 hooks 的 resolver 重挂（seed 创建的 hooks 为空，这里直接换实例属性）
  resolver.hooks.beforeStateRename = async () => {
    touched = true
    await peer.update(s => {
      if (s.jobs[jobId]) { s.jobs[jobId].claimToken = 'takeover-new-generation'; s.jobs[jobId].status = 'running' }
    })
  }
  await withTimeout(resolver.process(jobId), 8000, 'process takeover')
  assert.equal(touched, true, '已执行到发布提交前 hook')
  const job = (await repository.snapshot()).jobs[jobId]
  assert.equal(job.claimToken, 'takeover-new-generation')
  assert.equal(job.status, 'running', '旧代次 ready 不得覆盖新接管记录的状态')
})

for (const [label, hookKey] of [['b1 bundle 完成后 manifest 前', 'beforeManifest'], ['b2 manifest 后 stamp 前', 'beforeStamp'], ['b3 state rename 前', 'beforeStateRename']]) {
  for (const existing of [false, true]) {
    test('CR-03 (' + label + ') existing=' + existing + '：closed 后放行 gate，正式文件与 state.documents 严格恢复发布前原字节', { timeout: 20000 }, async t => {
      let releaseGate, enteredResolve
      const gate = new Promise(r => { releaseGate = r })
      const entered = new Promise(r => { enteredResolve = r })
      let published = 0, renamed = 0
      const ctx = await seedResolverJob(t, {
        onPublished: () => { published += 1 }, onRenamed: () => { renamed += 1 },
        hooks: { [hookKey]: async () => { enteredResolve(); await gate } },
      })
      const { repository, pdf, jobId, resolver, analysis, runtime } = ctx
      const targets = [analysis.markdown, analysis.outline, analysis.content, analysis.manifest, repository.archivePath(pdf.hash)]
      let prevDocSnap
      const beforeSha = new Map()
      if (existing) {
        await mkdir(analysis.dir, { recursive: true })
        await writeFile(analysis.markdown, 'PRE EXISTING MARKDOWN BYTES')
        await writeFile(analysis.outline, 'PRE EXISTING OUTLINE BYTES')
        await writeFile(analysis.content, '[{"old":1}]')
        await writeFile(analysis.manifest, JSON.stringify({ schemaVersion: 2, documentId: pdf.hash, pdfNameAtParse: 'sample.pdf', files: { markdown: 'sample.md', outline: 'sample.outline.md' }, metadata: {} }))
        await mkdir(join(repository.root, 'archive', pdf.hash.slice(0, 2)), { recursive: true })
        await writeFile(repository.archivePath(pdf.hash), JSON.stringify({ id: pdf.hash, oldArchive: true }))
        await repository.update(s => { s.documents[pdf.hash] = { id: pdf.hash, pdfName: 'sample.pdf', pdfPath: pdf.path, title: 'PRE-EXISTING TITLE', marker: 'before-publish' } })
        prevDocSnap = structuredClone((await repository.snapshot()).documents[pdf.hash])
      }
      for (const path of targets) if (await existsPath(path)) beforeSha.set(path, sha256(await readFile(path)))
      const beforeTmpNames = new Set((await existsPath(analysis.dir) ? await readdir(analysis.dir) : []).filter(n => n.endsWith('.tmp')))
      const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 12000, 'gated process ' + hookKey)
      await withTimeout(entered, 5000, 'gate entered ' + hookKey)
      const st = await withTimeout(resolver.stop({ timeoutMs: 20 }), 2000, 'stop 20ms')
      assert.equal(st.drained, false)
      assert.equal(resolver.closed, true)
      releaseGate()
      await running
      assert.equal(published, 0)
      assert.equal(renamed, 0)
      assert.equal(resolver.jobAbortControllers.size, 0)
      const state = await repository.snapshot()
      assert.equal(state.jobs[jobId].status, 'running', 'job 留给下次启动 interrupted 对账，不写 ready/failed')
      if (existing) {
        assert.deepEqual(state.documents[pdf.hash], prevDocSnap, 'state.documents 文档记录恢复发布前快照')
        for (const path of targets) assert.equal(sha256(await readFile(path)), beforeSha.get(path), '文件 sha256 与发布前一致：' + path)
      } else {
        assert.equal(state.documents[pdf.hash], undefined, '原本无文档记录则恢复后仍无')
        for (const path of targets) assert.equal(await existsPath(path), false, '发布新建的文件恢复后应被清除：' + path)
      }
      if (await existsPath(analysis.dir)) {
        const leftTmps = (await readdir(analysis.dir)).filter(n => n.endsWith('.tmp') && !beforeTmpNames.has(n))
        assert.deepEqual(leftTmps, [], '不残留 publish/rollback 临时文件')
      }
    })
  }
}

test('CR-03 tex 报告写前 gate：saveDocument 已完成后 stop，不写 .tex-analysis.json、回调 0、不写 ready（r3 窄窗口口径）', { timeout: 20000 }, async t => {
  let releaseGate, enteredResolve
  const gate = new Promise(r => { releaseGate = r })
  const entered = new Promise(r => { enteredResolve = r })
  let published = 0
  const { repository, jobId, resolver, analysis } = await seedResolverJob(t, {
    texEnabled: true,
    onPublished: () => { published += 1 },
    hooks: { beforeTexReport: async () => { enteredResolve(); await gate } },
  })
  resolver.applyTexSource = async ({ contentList }) => ({ list: contentList, report: { decision: 'use' } })
  const running = withTimeout(resolver.runSlot(() => resolver.process(jobId)), 10000, 'tex report gate process')
  await withTimeout(entered, 5000, 'beforeTexReport entered')
  await withTimeout(resolver.stop({ timeoutMs: 20 }), 2000, 'stop 20ms')
  releaseGate()
  await running
  const reportPath = analysis.markdown.replace(/\.md$/, '.tex-analysis.json')
  assert.equal(await existsPath(reportPath), false, 'closed 后绝不写 .tex-analysis.json')
  assert.equal(published, 0, 'onPublished 在 tex 报告之后，closed 后不执行')
  assert.notEqual((await repository.snapshot()).jobs[jobId].status, 'ready')
})

test('CR-03 三处漏网写与 state 门禁单测：guarded outline/tex 写、stampOutlineRevision、replaceStateFile 在 shouldCommit=false 时零写入', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr03-guards-')
  const target = join(root, 'sub', 'guarded.txt')
  await assert.rejects(writeFileAtomicGuarded(target, 'DATA', { shouldCommit: () => false }), err => err.code === 'RESOLVER_CLOSED')
  assert.equal(await existsPath(target), false)
  await mkdir(join(root, 'sub'), { recursive: true })
  assert.deepEqual((await readdir(join(root, 'sub'))), [], 'guarded 写失败清理 .gwrite 临时文件')

  // replaceStateFile 同步门禁（rename 前不调用）
  const tmpState = join(root, 's.tmp')
  const statePath = join(root, 'state.json')
  await writeFile(tmpState, '{"new":1}')
  let renameCalls = 0
  await assert.rejects(replaceStateFile(tmpState, statePath, async (f, t2) => { renameCalls += 1; return rename(f, t2) }, [], { shouldCommit: () => false }), err => err.code === 'RESOLVER_CLOSED')
  assert.equal(renameCalls, 0, 'shouldCommit=false 时 replaceStateFile 不发起 rename')

  // stampOutlineRevision：合法版本头目录，shouldCommit=true 控制组可写、false 时两条 replace 路径均零写入
  const outlinePath = join(root, 'o.outline.md')
  const mdPath = join(root, 'o.md')
  await writeFile(mdPath, '# One\n\nBody paragraph\n')
  await writeFile(outlinePath, outlineFileText(buildOutline('# One\n\nBody paragraph\n', 40000), 40000))
  const firstStamp = await withTimeout(stampOutlineRevision({ markdownPath: mdPath, outlinePath }), 4000, 'initial stamp')
  assert.equal(firstStamp, true, '首次合法 stamp 应真正写目录')
  await new Promise(r => setTimeout(r, 20))
  await writeFile(mdPath, '# One CHANGED TITLE\n\nBody paragraph with extra length\n')
  let replaceTrueCalls = 0
  const rTrue = await stampOutlineRevision({ markdownPath: mdPath, outlinePath }, { shouldCommit: () => true, replaceFileImpl: async (tmp, dest) => { replaceTrueCalls += 1; return rename(tmp, dest) } })
  assert.equal(rTrue, true)
  assert.equal(replaceTrueCalls, 1)
  await writeFile(mdPath, '# One SECOND CHANGE\n\nBody paragraph changed again more\n')
  const beforeFalseOutline = await readFile(outlinePath, 'utf8')
  let replaceFalseCalls = 0
  const rFalse = await withTimeout(stampOutlineRevision({ markdownPath: mdPath, outlinePath }, { shouldCommit: () => false, replaceFileImpl: async () => { replaceFalseCalls += 1 } }), 4000, 'stamp closed custom')
  assert.equal(rFalse, false)
  assert.equal(replaceFalseCalls, 0, 'shouldCommit=false 时自定义 replaceFileImpl 不得调用')
  assert.equal(await readFile(outlinePath, 'utf8'), beforeFalseOutline)
  const rDefault = await stampOutlineRevision({ markdownPath: mdPath, outlinePath }, { shouldCommit: () => false })
  assert.equal(rDefault, false)
  assert.equal(await readFile(outlinePath, 'utf8'), beforeFalseOutline)
  assert.deepEqual((await readdir(root)).filter(n => n.endsWith('.tmp') && n !== 's.tmp'), [], 'stamp 各路径不残留临时文件')
})

test('CR-03 writeAnalysisBundle 在 shouldCommit 中途关闭时内部回滚不受门禁拦截并抛 RESOLVER_CLOSED', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-cr03-brollback-')
  const paths = { markdown: join(root, 'p.md'), outline: join(root, 'p.outline.md'), content: join(root, 'p.content.json') }
  await writeFile(paths.markdown, 'OLD MD CONTENT')
  await writeFile(paths.outline, 'OLD OUTLINE CONTENT')
  let open = true, moves = 0
  await assert.rejects(writeAnalysisBundle(paths, { markdown: 'NEW MD', outline: 'NEW OUTLINE' }, {
    shouldCommit: () => open,
    renameFile: async (from, to) => {
      await rename(from, to)
      if (to.endsWith('.md')) { moves += 1; open = false }
    },
  }), err => err.code === 'RESOLVER_CLOSED')
  assert.equal(moves, 1, '只第一个文件完成 rename，第二个在 rename 前被 shouldCommit 拦截')
  assert.equal(await readFile(paths.markdown, 'utf8'), 'OLD MD CONTENT', 'bundle 内部回滚恢复原字节不受 shouldCommit 拦截')
  assert.equal(await readFile(paths.outline, 'utf8'), 'OLD OUTLINE CONTENT')
  assert.deepEqual((await readdir(root)).sort(), ['p.md', 'p.outline.md'], '无临时或备份文件残留')
})
