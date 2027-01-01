import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { createPdfAnalysisTool } from '../lib/pdf-analysis-tool.js'
import { publicPaperTool } from '../lib/tool-contract.js'
import { tempRoot } from './helpers.mjs'
import { executeOne } from './fixtures/execute-one.mjs'


const require = createRequire(import.meta.url)
const host = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
const load = name => import(pathToFileURL(host.resolve(name)))
const documentId = 'a'.repeat(64)

function dependencies(root, overrides = {}) {
  return {
    resolveSource: async () => ({ items: [{ pdfPath: join(root, 'Paper.pdf'), pdfName: 'Paper.pdf', sourceType: 'local' }] }),
    resolver: { add: async () => ({ job: { documentId, status: 'queued' } }) },
    repository: { snapshot: async () => ({ documents: {}, jobs: {} }) },
    tasks: { createTask: async () => ({ id: 'task-receipt' }) },
    jobFacade: { start: async () => ({ jobId: 'job-receipt' }) },
    ...overrides,
  }
}

test('aborted analysis stops waiting and preserves a public receipt through native and PTC dispatch', async t => {
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const { default: ToolRuntime } = await load('@deepseek-ai/dsh-tools')
  const NativeToolRegistry = await load('@deepseek-ai/dsh-tool-registry-native')
  const PtcToolRegistry = await load('@deepseek-ai/dsh-tool-registry-ptc')
  const { PtcRuntime } = await load('@deepseek-ai/dsh-ptc-runtime')
  const { validateSessionEventData } = await load('@deepseek-ai/dsh-session')
  for (const mode of ['native', 'ptc']) await t.test(mode, async t => {
    const root = tempRoot(t)
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin((await load('@deepseek-ai/dsh-session-data')).SessionDataService)
    await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default)
    await ctx.plugin(SystemPrompt)
    // The tool scope selects the root registry in this composition.
    await ctx.plugin(ToolRuntime)
    if (mode === 'native') await ctx.plugin(NativeToolRegistry)
    const entered = Promise.withResolvers()
    const released = Promise.withResolvers()
    let submitted = 0
    const definition = createPdfAnalysisTool(dependencies(root, {
      resolver: { add: async () => {
        submitted++
        entered.resolve()
        await released.promise
        return { job: { documentId, status: 'queued' } }
      } },
      repository: { snapshot: async () => ({ documents: {}, jobs: {
        finished: { kind: 'parse', documentId, status: 'ready', createdAt: '2026-01-01T00:00:00.000Z' },
      } }) },
    }))
    const execute = definition.execute
    definition.execute = async (args, exec) => {
      const release = () => released.resolve()
      exec.signal.addEventListener('abort', release, { once: true })
      try { return await execute(args, exec) } finally { exec.signal.removeEventListener('abort', release) }
    }
    ctx.get('tools').register(publicPaperTool(definition, root))
    if (mode === 'ptc') {
      // Only the runtime provider is scripted; the registry and nested dispatch bridge are real.
      class DeadlineRuntime extends PtcRuntime {
        language = 'typescript'
        isolation = 'test'
        resolve(request) { return { ...request, cwd: root, timeoutMs: 12000 } }
        async run(request) {
          void request.bindings[0].functions.Paper_analysis({ source: 'Paper.pdf', wait_ms: 120000 }).catch(() => {})
          await entered.promise
          return { output: [], error: { kind: 'timeout', message: 'execution deadline reached (12000ms)' } }
        }
      }
      await ctx.plugin(DeadlineRuntime)
      await ctx.plugin(PtcToolRegistry)
    }
    const controller = new AbortController()
    const resultPromise = executeOne(ctx.get('tools'), {
      name: mode === 'native' ? 'Paper_analysis' : 'run_code', callId: 'abort-receipt', signal: controller.signal,
      arguments: mode === 'native' ? { source: 'Paper.pdf', wait_ms: 120000 } : { code: 'program', description: 'Parse a paper' },
    })
    if (mode === 'native') {
      await entered.promise
      controller.abort(new Error('execution deadline reached'))
    }
    const result = await resultPromise
    assert.equal(result.isError, true, 'cancellation must remain an error')
    assert.match(result.content.map(block => block.text ?? '').join('\n'), mode === 'native' ? /tool call aborted/ : /execution deadline reached/)
    assert.equal(submitted, 1)
    assert.equal(result.additionalContexts?.length, 1)
    const context = result.additionalContexts[0]
    assert.equal(typeof context.id, 'string')
    assert.ok(context.id.length > 0)
    assert.equal(context.source.kind, 'dsh-paper')
    const text = context.content[0].text
    assert.match(text, /已提交后台队列/)
    assert.match(text, /job_output/)
    assert.ok(!text.replaceAll('\\', '/').includes(root.replaceAll('\\', '/')), 'receipt must use the public output filter')
    const value = JSON.parse(text.slice(text.indexOf('\n') + 1))
    assert.equal(value.mode, 'queued')
    assert.equal(value.jobId, 'job-receipt')
    assert.equal(value.taskId, 'task-receipt')
    assert.equal(value.papers[0].documentId, documentId)
    assert.equal(value.papers[0].status, 'queued')
    // Exercise the same message admission boundary the loop uses after tool/result.
    assert.doesNotThrow(() => validateSessionEventData({ type: 'user/message', data: context }, 'abort-receipt'))
  })
})

test('standalone analysis also hands off its receipt when waiting is aborted', async t => {
  const root = tempRoot(t)
  const pdfPath = join(root, 'Paper.pdf')
  const controller = new AbortController()
  const contexts = []
  const item = { id: 'standalone', pdfPath, pdfName: 'Paper.pdf', status: 'pending' }
  let reads = 0
  const tool = publicPaperTool(createPdfAnalysisTool(dependencies(root, {
    inspectPdf: async () => ({ path: pdfPath }),
    parseExport: {
      items: new Map([[item.id, item]]), start: async () => {}, add: async () => {},
      startRun: async () => { item.status = 'running'; controller.abort() },
      list: () => ++reads === 1 ? { items: [item], done: [] } : { items: [], done: [{ id: item.id, markdown: join(root, 'Paper.md') }] },
    },
    pollMs: 1,
  })), root)
  const value = await tool.execute({ source: pdfPath, library: false, wait_ms: 120000 }, {
    signal: controller.signal, deferContext: context => contexts.push(context),
  })
  assert.equal(reads, 1, 'aborted calls must skip the optional wait loop')
  assert.equal(value.mode, 'queued')
  assert.equal(value.jobId, 'job-receipt')
  assert.equal(value.papers[0].status, 'running')
  assert.equal(contexts.length, 1)
  assert.match(contexts[0].content[0].text, /已提交后台队列/)
  assert.match(contexts[0].content[0].text, /不写文献库/)
})

test('receipt distinguishes missing tracking, completed results and rejected input, without normal-call noise', async t => {
  const root = tempRoot(t)
  for (const scenario of ['normal', 'no-jobs', 'ready', 'invalid']) {
    const contexts = []
    const controller = new AbortController()
    const deps = dependencies(root, {
      resolver: { add: async () => {
        if (scenario !== 'normal') controller.abort()
        return { job: { documentId, status: scenario === 'ready' ? 'ready' : 'queued' } }
      } },
      ...(scenario === 'no-jobs' ? { jobFacade: undefined } : {}),
    })
    if (scenario === 'invalid') deps.resolveSource = async () => { controller.abort(); throw new Error('invalid source') }
    const tool = publicPaperTool(createPdfAnalysisTool(deps), root)
    const value = await tool.execute({ source: 'Paper.pdf' }, {
      signal: controller.signal,
      deferContext: context => contexts.push(context),
    })
    if (scenario === 'normal') { assert.equal(contexts.length, 0); continue }
    assert.equal(contexts.length, 1)
    const text = contexts[0].content[0].text
    if (scenario === 'no-jobs') {
      assert.match(text, /已提交后台队列/)
      assert.match(text, /无法跟踪进度/)
      assert.equal(value.jobId, undefined)
    } else {
      assert.ok(!text.includes('已提交后台队列'))
      assert.equal(value.ok, scenario === 'ready')
    }
  }
})

test('aborted calls before dispatch never claim a background submission', async t => {
  const { Context } = await load('@deepseek-ai/cordis')
  const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const { default: ToolRuntime } = await load('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin((await load('@deepseek-ai/dsh-session-data')).SessionDataService)
  await ctx.plugin((await load('@deepseek-ai/dsh-session-projection')).default)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(await load('@deepseek-ai/dsh-tool-registry-native'))
  let submitted = 0
  ctx.get('tools').register(publicPaperTool(createPdfAnalysisTool(dependencies(tempRoot(t), {
    resolver: { add: async () => { submitted++; return {} } },
  })), 'unused'))
  const controller = new AbortController()
  controller.abort()
  const result = await executeOne(ctx.get('tools'), { name: 'Paper_analysis', arguments: { source: 'Paper.pdf' }, callId: 'not-started', signal: controller.signal })
  assert.equal(result.isError, true)
  assert.equal(submitted, 0)
  assert.equal(result.additionalContexts, undefined)
})
