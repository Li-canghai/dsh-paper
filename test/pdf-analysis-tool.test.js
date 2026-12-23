/** Paper_analysis 工具的行为测试。全部依赖都是替身：不打网络、不起 MinerU、不读真实 runtime、
 *  不 import 真实 PaperResolver 或 storage。协作者此刻是否写完不影响这里——本模块不 import 它们。 */
import assert from 'node:assert/strict'
import { basename, dirname, join } from 'node:path'
import { writeFileSync } from 'node:fs'
import test from 'node:test'

// 宿主 register() 真正调用的校验器。validateJsonSchemaValue 只按关键字校验取值，**不检查关键字本身
// 是否受支持**——用它测 schema 会漏掉「DSL 语法写进裸 JSON Schema」这类致命错误，所以这里必须用真校验器。
// lib/pdf-analysis-tool.js 仍然零宿主 import：宿主依赖只出现在测试里。
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'

import { createPdfAnalysisTool, DEFAULT_POLL_MS, MAX_POLL_ROUNDS, MAX_WAIT_MS, readWaitMs } from '../lib/pdf-analysis-tool.js'
import { tempRoot } from './helpers.mjs'

const DOC_A = 'a'.repeat(64); const DOC_B = 'b'.repeat(64)
const PAPER = 'attention.pdf'

/**
 * 只在本次用例内存在的临时目录：里面有 PDF，也用作后面写 Markdown 路径的地方。
 *
 * 清理走 helpers 的 `tempRoot`（异步 `rm` + `maxRetries`），不用同步 `rmSync` ——
 * 后者在 Windows 上撞到未释放的句柄会 `ENOTEMPTY`，把整条用例判 red（tasks.test.js 实测踩过）。
 */
function fixture(t) {
  const root = tempRoot(t, 'dsh-paper-analysis-')
  const pdfPath = join(root, PAPER)
  writeFileSync(pdfPath, '%PDF-1.4 test')
  return { root, pdfPath }
}

const item = (pdfPath, extra = {}) => ({ pdfPath, pdfName: basename(pdfPath), sourceType: 'local', ...extra })

/** state.jobs 里一条解析任务记录：本模块只按 kind / documentId / createdAt / status 认它。 */
const parseJob = (documentId, status) => ({ kind: 'parse', documentId, status, createdAt: '2026-01-01T00:00:00.000Z' })

/** 与 revisions.js 里 usableDocument 的返回同形状，够本模块取用即可。 */
const usableDocument = (markdownPath, outlineText) => ({
  id: DOC_A, pdfPath: 'C:\\papers\\attention.pdf', markdownPath, outlinePath: '',
  assetDir: '', outlineText, outlineTruncated: false, markdownRevision: 'rev',
})

function tasksStub() {
  const calls = []
  return { calls,
    async createTask(spec) { calls.push(spec); return { id: `task-${calls.length}` } },
    async getTask(id) { return { id } } }
}

function jobFacadeStub() {
  const specs = []
  return { specs, available: true, kind: 'host',
    async start(spec) { specs.push(spec); return { jobId: `job-${specs.length}` } } }
}

/** 最小可用依赖集；每条用例只覆盖自己关心的那几个。tasks / jobFacade 默认缺失，由用例显式补。 */
function baseDeps(overrides = {}) {
  return {
    repository: { snapshot: async () => ({ documents: {}, jobs: {} }) },
    resolver: { add: async () => ({ job: { status: 'queued', documentId: DOC_A } }) },
    sessionCwds: { get: () => undefined }, logger: { warn() {} }, ...overrides,
  }
}

const execFor = sessionId => ({ agent: sessionId === undefined ? undefined : { session: { id: sessionId } } })
const tool = (deps = baseDeps()) => createPdfAnalysisTool(deps)

function schemaPaths(node, prefix = '') {
  const paths = []
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    paths.push(path)
    if (child.type === 'object') paths.push(...schemaPaths(child, path))
    else if (child.type === 'array' && child.items?.type === 'object') paths.push(...schemaPaths(child.items, `${path}[]`))
  }
  return paths
}

/** 裸 JSON Schema 的必填是对象级字符串数组，不是逐属性的 required: true。 */
const requiredKeys = node => [...(node.required ?? [])].map(String).sort()

/** 宿主按 additionalProperties: false 校验输出，多一个键就是 INVALID_TOOL_OUTPUT。 */
function assertNoExtraKeys(value, schema) {
  assert.deepEqual(Object.keys(value).sort().filter(key => !(key in schema.properties)), [])
  assert.deepEqual(Object.keys(value).sort().filter(key => value[key] === undefined), [])
  for (const paper of value.papers ?? []) {
    assert.deepEqual(Object.keys(paper).sort().filter(key => !(key in schema.properties.papers.items.properties)), [])
  }
}

test('输出 schema 的键集合与必填集合就是约定的那套', () => {
  const schema = tool().output.schema
  assert.equal(schema.type, 'object')
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(schemaPaths(schema).sort(), ['code', 'failures', 'jobId', 'jobUnavailableReason', 'mode', 'notice', 'ok', 'papers',
    'papers[].documentId', 'papers[].error', 'papers[].markdownPath', 'papers[].outlineText', 'papers[].pdfName', 'papers[].pdfPath',
    'papers[].sourceDir', 'papers[].sourceType', 'papers[].status', 'papers[].title', 'taskId'])
  assert.deepEqual(requiredKeys(schema), ['mode', 'notice', 'ok', 'papers'])
  assert.deepEqual(schema.properties.mode.enum, ['result', 'queued'])
  assert.deepEqual(schema.properties.failures, { type: 'array', items: { type: 'string' } })

  const paper = schema.properties.papers.items
  assert.equal(paper.additionalProperties, false)
  assert.deepEqual(requiredKeys(paper), ['pdfName', 'pdfPath', 'sourceType', 'status'])
  assert.deepEqual(paper.properties.status.enum, ['ready', 'queued', 'running', 'failed'])

  // 顶层的 required 必须是**对象级字符串数组**。写成逐属性 required: true 会让 register() 抛
  // TypeError → apply() 抛错 → 整个 dsh-paper 插件加载失败，而不是「工具不可用」。
  assert.deepEqual(schema.required, ['ok', 'mode', 'notice', 'papers'])
  assert.deepEqual(paper.required, ['pdfName', 'pdfPath', 'sourceType', 'status'])
})

test('output.schema 与 parameters 都通过宿主的 assertSupportedJsonSchema', () => {
  for (const deps of [baseDeps(), { repository: { snapshot: async () => ({ documents: {}, jobs: {} }) } }]) {
    const definition = tool(deps)
    // 宿主 register() 的第一道门。抛错就等于插件起不来，所以这里不能只做形状断言。
    assert.doesNotThrow(() => assertSupportedJsonSchema(definition.output.schema),
      'output.schema 必须落在宿主支持的关键字子集内')
    assert.doesNotThrow(() => assertSupportedJsonSchema(definition.parameters),
      'parameters 必须是编译后的 object-root JSON Schema')
  }

  // 反向对照：真校验器确实会拒掉本轮修掉的那种写法 —— 否则上面两条 doesNotThrow 可能是空跑。
  assert.throws(() => assertSupportedJsonSchema({
    type: 'object',
    properties: { ok: { type: 'boolean', required: true } },
  }), /required is not supported on type "boolean"/)
  assert.throws(() => assertSupportedJsonSchema({
    source: { type: 'string', required: true },
  }), /source is not a supported keyword/)
})

test('parameters 是编译后的 object-root schema，把 source 标成必填', () => {
  const definition = tool()
  assert.equal(definition.name, 'Paper_analysis')

  // parameters 直接进模型请求与网关，必须是已编译的 JSON Schema：object 根 + 对象级 required 数组。
  // 写成 defineTool 的 { source: { required: true } } 会让宿主的 assertSupportedJsonSchema 把 source
  // 当成未知关键字而拒掉。
  assert.equal(definition.parameters.type, 'object')
  assert.deepEqual(definition.parameters.required, ['source'])
  assert.equal(definition.parameters.properties.source.type, 'string')
  assert.equal(definition.parameters.properties.title.type, 'string')
  assert.equal(typeof definition.parameters.properties.source.description, 'string')
  assert.equal(typeof definition.parameters.properties.title.description, 'string')
  assert.equal(definition.parameters.properties.library.type, 'boolean')
  assert.equal(definition.parameters.properties.wait_ms.type, 'number')
  assert.equal(typeof definition.parameters.properties.library.description, 'string')
  assert.equal(typeof definition.parameters.properties.wait_ms.description, 'string')

  // 工具预算要盖住 wait_ms 的上限，否则等满上限的那次调用会被宿主按默认预算掐断。
  assert.equal(typeof definition.timeoutMs, 'number')
  assert.ok(definition.timeoutMs > 120000)

  // 逐属性 DSL 的残留会同时污染两个方向：属性上不该再挂 required，根上不该平铺属性名。
  for (const name of ['source', 'title', 'library', 'wait_ms']) {
    assert.equal(definition.parameters.properties[name].required, undefined)
    assert.equal(definition.parameters[name], undefined)
  }
})

test('工具说明说清五种来源、library 与 wait_ms，且不含界面与实现词汇', () => {
  const definition = tool()
  // 写法示例挂在 source 参数上（参数规则归参数），其余语义归工具说明。
  const text = `${definition.description}\n${definition.parameters.properties.source.description}`
  const samples = ['C:\\papers\\a.pdf', 'D:\\papers', 'https://arxiv.org/pdf/1706.03762', '1706.03762', '10.1038/s41586-023-06600-9', 'documentId', 'outlineText', 'Paper_read', 'job_output']
  for (const sample of samples) assert.ok(text.includes(sample), `description 里缺 ${sample}`)
  assert.match(definition.description, /library/)
  assert.match(definition.description, /wait_ms/)
  for (const word of ['路由', '会话', '材料化', 'materializ']) assert.ok(!text.includes(word), `description 含实现词汇：${word}`)
})

test('认不出的来源返回 ok:false，不让异常冒到宿主', async () => {
  const deps = baseDeps({ resolveSource: async () => { throw new Error('不认识这个来源') } })
  const value = await tool(deps).execute({ source: '???', title: undefined }, execFor('s1'))
  assert.equal(value.ok, false)
  assert.equal(value.mode, 'queued')
  assert.deepEqual(value.papers, [])
  assert.deepEqual(value.failures, ['不认识这个来源'])
  assert.ok(value.notice.includes('不认识这个来源'))
  assert.deepEqual(value.taskId, undefined)
  assert.deepEqual(value.jobId, undefined)
  assertNoExtraKeys(value, tool().output.schema)
})

test('failures 折成非空字符串，不出现 [object Object] / undefined / null', async () => {
  // source-resolver 的失败项是 { input, error }（source-resolver.js:427），既不是 Error 也不是字符串。
  // 直接 String() 会渲染成 [object Object]，模型看到的就是一句没有信息量的报错。
  const entries = [
    { input: '完全不是来源的字符串', error: '没能识别这个来源' },
    { input: 'D:\\papers\\空目录', error: '文件夹里没有找到 PDF' },
    '已经是给人看的字符串',
    { input: 'C:\\papers\\broken.pdf' }, // 没有 error：也不许渲染成字面的 undefined
    {},                                      // 两个字段都没有：兜底成非空字符串
    undefined,
  ]
  const deps = baseDeps({ resolveSource: async () => ({ items: [], failures: entries }) })
  const value = await tool(deps).execute({ source: '完全不是来源的字符串' }, execFor('s1'))

  assert.equal(value.ok, false)
  assert.equal(value.failures.length, entries.length)
  for (const failure of value.failures) {
    assert.equal(typeof failure, 'string')
    assert.ok(failure.trim().length > 0, `失败项不能为空：${JSON.stringify(failure)}`)
  }
  // { input, error } 取的是 error 字段，不是对象本身。
  assert.equal(value.failures[0], '没能识别这个来源')
  assert.equal(value.failures[1], '文件夹里没有找到 PDF')
  assert.equal(value.failures[2], '已经是给人看的字符串')

  const rendered = `${value.notice}\n${value.failures.join('\n')}`
  assert.ok(!rendered.includes('[object Object]'), `不许出现 [object Object]：${rendered}`)
  assert.ok(!rendered.includes('undefined'), `不许出现字面的 undefined：${rendered}`)
  assert.ok(!rendered.includes('null'), `不许出现字面的 null：${rendered}`)
  assert.ok(value.notice.includes('没能识别这个来源'))
  assertNoExtraKeys(value, tool().output.schema)
})

test('resolveSource 抛错时 failures 同样是干净的字符串', async () => {
  const deps = baseDeps({ resolveSource: async () => { throw new Error('没有可用的来源解析器') } })
  const value = await tool(deps).execute({ source: '完全不是来源的字符串' }, execFor('s1'))

  assert.deepEqual(value.failures, ['没有可用的来源解析器'])
  for (const failure of value.failures) {
    assert.equal(typeof failure, 'string')
    assert.ok(failure.trim().length > 0)
  }
  const rendered = `${value.notice}\n${value.failures.join('\n')}`
  assert.ok(!rendered.includes('[object Object]'))
  assert.ok(!rendered.includes('undefined'))
  assert.ok(!rendered.includes('null'))
})

test('复用命中：单篇同步返回 markdownPath 与章节树，且没有 taskId', async (t) => {
  const f = fixture(t); const markdownPath = join(f.root, 'attention.md'); const calls = []
  // add 在复用命中的分支里会连同文档记录一起返回；reader 该拿到这一个对象，而不是另造一个。
  const resolverDocument = { id: DOC_A, pdfPath: 'C:\\papers\\attention.pdf', markdownPath: 'C:\\runtime\\attention.md' }
  const deps = baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: { add: async () => ({ job: { status: 'ready', documentId: DOC_A }, document: resolverDocument }) },
    reader: {
      usableDocument: async (document, budget) => {
        calls.push({ document, budget })
        return usableDocument(markdownPath, '- 第一章')
      },
    },
    tasks: tasksStub(),
    jobFacade: jobFacadeStub(),
  })
  const definition = tool(deps)
  const value = await definition.execute({ source: f.pdfPath }, execFor('s1'))

  assert.equal(value.mode, 'result')
  assert.equal(value.ok, true)
  assert.equal(value.papers.length, 1)
  assert.equal(value.papers[0].status, 'ready')
  assert.equal(value.papers[0].markdownPath, markdownPath)
  assert.equal(value.papers[0].outlineText, '- 第一章')
  assert.equal(value.papers[0].documentId, DOC_A)
  assert.ok(!('taskId' in value))
  assert.ok(!('jobId' in value))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].document, resolverDocument)
  // 路径以 reader 报回的那份为准：它才读过磁盘，runtime 里的旧路径可能已经搬走。
  assert.equal(calls[0].document.markdownPath, 'C:\\runtime\\attention.md')
  // 大纲预算没经 deps 传入时用兜底值，与 storage 的默认设置同值。
  assert.equal(calls[0].budget, 32 * 1024)
  assertNoExtraKeys(value, definition.output.schema)

  // add 没带文档对象时，reader 仍要收到一个能用的入参，而不是 undefined。
  const bare = tool(baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: { add: async () => ({ job: { status: 'ready', documentId: DOC_A } }) },
    reader: { usableDocument: async document => { assert.deepEqual(document, { id: DOC_A }); return usableDocument(markdownPath, '- 第一章') } },
  }))
  const bareValue = await bare.execute({ source: f.pdfPath }, execFor('s1'))
  assert.equal(bareValue.mode, 'result')
  assert.equal(bareValue.papers[0].outlineText, '- 第一章')
})

test('第一次解析：一篇也走 queued，并登记任务与后台任务（D84）', async (t) => {
  const f = fixture(t)
  const added = []
  const tasks = tasksStub()
  const jobFacade = jobFacadeStub()
  const deps = baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: {
      add: async (...args) => { added.push(args); return { job: { status: 'queued', documentId: DOC_B } } },
    },
    tasks,
    jobFacade,
  })
  const value = await tool(deps).execute({ source: f.pdfPath }, execFor('s1'))

  assert.equal(value.mode, 'queued')
  assert.equal(value.ok, true)
  assert.equal(value.papers[0].status, 'queued')
  assert.equal(value.papers[0].documentId, DOC_B)
  assert.equal(value.taskId, 'task-1')
  assert.equal(value.jobId, 'job-1')
  assert.ok(!('jobUnavailableReason' in value))
  // 判据是「结果是否已存在」，不是「入参几篇」：单篇第一次解析同样走 queued。
  assert.deepEqual(added, [[f.pdfPath, 's1', { deferCompaction: true }]])
  assert.equal(tasks.calls[0].kind, 'pdf-analysis')
  assert.equal(tasks.calls[0].sessionId, 's1')
  assert.equal(tasks.calls[0].label, '解析 1 篇论文')
  assert.deepEqual(tasks.calls[0].items, [{ key: DOC_B, label: PAPER, documentId: DOC_B, pdfPath: f.pdfPath }])
  assert.equal(jobFacade.specs[0].label, '解析 1 篇论文')
  assert.equal(jobFacade.specs[0].owner, 's1')
  assert.equal(typeof jobFacade.specs[0].run, 'function')
  assertNoExtraKeys(value, tool(deps).output.schema)
})

test('乱码 id 不从 snapshot 里猜路径，返回 undefined 交回调用方', async (t) => {
  const f = fixture(t)
  let lookup
  const deps = baseDeps({
    repository: { snapshot: async () => ({ documents: { [DOC_A]: { pdfPath: f.pdfPath } } }) },
    resolveSource: async (_raw, opts) => { lookup = opts.lookupDocument; return { items: [], failures: [] } },
  })
  const value = await tool(deps).execute({ source: DOC_A }, execFor('s1'))
  assert.deepEqual(await lookup(DOC_A), { pdfPath: f.pdfPath })
  assert.equal(await lookup('attention.pdf'), undefined)
  assert.equal(await lookup(undefined), undefined)
  assert.equal(value.ok, false)
})

/**
 * F34：按完整 documentId 找论文时要问一声冷归档。
 *
 * 长期没用的论文会被 compact() 挪进 archive/，之后 state.documents 里就没有它了 ——
 * 只查热层等于「文献库列表里点得到、按 id 调工具却说库里没有这篇」。resolver.reparse
 * 本来就支持 archivedDocument，这个判断不能挡在它前面。
 */
test('lookupDocument 查不到热记录时回落到冷归档（F34）', async (t) => {
  const f = fixture(t)
  const coldPath = join(f.root, 'cold', PAPER)
  let lookup
  const deps = baseDeps({
    repository: {
      snapshot: async () => ({ documents: {}, jobs: {} }),
      archivedDocument: async id => (id === DOC_A ? { id, pdfPath: coldPath } : undefined),
    },
    resolveSource: async (_raw, opts) => { lookup = opts.lookupDocument; return { items: [], failures: [] } },
  })
  await tool(deps).execute({ source: DOC_A }, execFor('s1'))
  assert.deepEqual(await lookup(DOC_A), { pdfPath: coldPath }, '冷记录也要能换成路径')
  assert.equal(await lookup(DOC_B), undefined, '真的不存在时仍然返回 undefined')
})

// 没有 archivedDocument 的装配（测试替身 / 老版本仓储）照旧只查热层，不能因此抛错。
test('仓储没有冷归档接口时 lookupDocument 仍按热层工作（F34）', async (t) => {
  const f = fixture(t)
  let lookup
  const deps = baseDeps({
    repository: { snapshot: async () => ({ documents: { [DOC_A]: { pdfPath: f.pdfPath } } }) },
    resolveSource: async (_raw, opts) => { lookup = opts.lookupDocument; return { items: [], failures: [] } },
  })
  await tool(deps).execute({ source: DOC_A }, execFor('s1'))
  assert.deepEqual(await lookup(DOC_A), { pdfPath: f.pdfPath })
})

test('把 cwd、tmpRoot 与 lookupDocument 交给来源解析；没有会话就不猜 cwd', async (t) => {
  const f = fixture(t)
  const seen = []
  const deps = baseDeps({
    tmpRoot: join(f.root, 'tmp'),
    sessionCwds: { get: id => (id === 's1' ? f.root : undefined) },
    resolveSource: async (source, opts) => { seen.push({ source, opts }); return { items: [], failures: ['没找到'] } },
  })
  const definition = tool(deps)
  const value = await definition.execute({ source: 'papers' }, execFor('s1'))
  await definition.execute({ source: 'papers' }, { agent: undefined })

  assert.equal(seen[0].opts.cwd, f.root)
  assert.equal(seen[0].opts.tmpRoot, join(f.root, 'tmp'))
  assert.equal(typeof seen[0].opts.lookupDocument, 'function')
  // 取不到会话时宁可传 undefined，也不退回宿主进程目录：那个目录不是用户的项目目录。
  assert.equal(seen[1].opts.cwd, undefined)
  assert.equal(value.ok, false)
  assert.deepEqual(value.failures, ['没找到'])
  assert.deepEqual(value.papers, [])
})

test('单篇 add 抛错只让那一篇失败，整批不中断', async (t) => {
  const f = fixture(t)
  const broken = join(f.root, 'broken.pdf')
  writeFileSync(broken, '%PDF-1.4 broken')
  const tasks = tasksStub()
  const deps = baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath), item(broken)], failures: [] }),
    resolver: {
      add: async pdfPath => {
        if (pdfPath === broken) throw new Error('这个 PDF 读不了')
        return { job: { status: 'ready', documentId: DOC_A } }
      },
    },
    reader: { usableDocument: async () => usableDocument(join(f.root, 'a.md'), '- 第一章') },
    tasks,
    jobFacade: jobFacadeStub(),
  })
  const value = await tool(deps).execute({ source: f.root }, execFor('s1'))

  assert.equal(value.papers.length, 2)
  assert.equal(value.papers[0].status, 'ready')
  assert.equal(value.papers[1].status, 'failed')
  assert.equal(value.papers[1].error, '这个 PDF 读不了')
  assert.equal(value.papers[1].documentId, undefined)
  // 有一篇没就绪，整批就不是 result —— D84 的判据是「全部」。
  assert.equal(value.mode, 'queued')
  assert.deepEqual(tasks.calls[0].items.map(entry => entry.key), [DOC_A])
})

test('jobFacade 用不了也不让工具失败：taskId 照常，原因进 jobUnavailableReason', async (t) => {
  const f = fixture(t)
  const deps = baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    tasks: tasksStub(),
    jobFacade: { available: true, kind: 'host', start: async () => ({ jobId: null, reason: '没有后台任务服务' }) },
  })
  const value = await tool(deps).execute({ source: f.pdfPath }, execFor('s1'))

  assert.equal(value.ok, true)
  assert.equal(value.mode, 'queued')
  assert.equal(value.taskId, 'task-1')
  assert.ok(!('jobId' in value))
  assert.equal(value.jobUnavailableReason, '没有后台任务服务')
  assert.ok(value.notice.includes('没有后台任务服务'))
})

test('tasks 缺失时不崩，notice 说明任务清单没登记', async (t) => {
  const f = fixture(t)
  const deps = baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    jobFacade: jobFacadeStub(),
  })
  const value = await tool(deps).execute({ source: f.pdfPath }, execFor('s1'))

  assert.equal(value.ok, true)
  assert.ok(!('taskId' in value))
  assert.equal(value.jobId, 'job-1')
  assert.ok(value.notice.includes('任务清单'))
})

test('title 用来给这批任务起名', async (t) => {
  const f = fixture(t)
  const tasks = tasksStub()
  const jobFacade = jobFacadeStub()
  const deps = baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    tasks,
    jobFacade,
  })
  await tool(deps).execute({ source: f.pdfPath, title: 'Transformer 系列' }, execFor('s1'))
  assert.equal(tasks.calls[0].label, 'Transformer 系列')
  assert.equal(jobFacade.specs[0].label, 'Transformer 系列')
})

test('render 返回模型可见的完整结果', () => {
  const definition = tool()
  const value = { ok: true, mode: 'result', notice: '两篇都好了', papers: [] }
  assert.deepEqual(JSON.parse(definition.output.render({ source: 'x' }, value)[0].text), value)
})

test('run 轮询到位后报 completed，只在状态变化时写进度行', async (t) => {
  const f = fixture(t); const markdownPath = join(f.root, 'attention.md')
  const snapshots = ['queued', 'running', 'ready'].map(status => ({ jobs: { 'job-1': parseJob(DOC_A, status) } }))
  snapshots[2].documents = { [DOC_A]: { markdownPath } }
  let cursor = 0
  const deps = baseDeps({
    pollMs: 1,
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: { add: async () => ({ job: { status: 'queued', documentId: DOC_A } }) },
    repository: { snapshot: async () => snapshots[Math.min(cursor++, snapshots.length - 1)] },
    tasks: tasksStub(),
    jobFacade: jobFacadeStub(),
  })
  const value = await tool(deps).execute({ source: f.pdfPath }, execFor('s1'))
  assert.equal(value.mode, 'queued')

  const progress = []; const appended = []
  const hooks = deps.jobFacade.specs[0].run({
    updateProgress: text => { progress.push(text) },
    append: text => { appended.push(text) },
  })
  assert.equal(typeof hooks.cancel, 'function')
  const outcome = await hooks.done

  assert.equal(outcome.status, 'completed')
  assert.ok(progress.length >= 2)
  // 三轮里只有 running / ready 两次是真变化：每轮都 append 同一行会把任务输出环刷成噪音。
  assert.deepEqual(appended, [`- ${PAPER}：解析中`, `- ${PAPER}：已完成`])
  assert.ok(outcome.result.startsWith('成功 1 篇，失败 0 篇'))
  assert.match(outcome.result, /Paper_read/)
})

test('run 的 cancel 同步且幂等，done 报 killed', async (t) => {
  const f = fixture(t)
  const deps = baseDeps({
    pollMs: 1,
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: { add: async () => ({ job: { status: 'queued', documentId: DOC_B } }) },
    repository: { snapshot: async () => ({ jobs: { 'job-1': parseJob(DOC_B, 'queued') } }) },
    tasks: tasksStub(),
    jobFacade: jobFacadeStub(),
  })
  await tool(deps).execute({ source: f.pdfPath }, execFor('s1'))
  const hooks = deps.jobFacade.specs[0].run({ updateProgress() {}, append() {} })

  hooks.cancel('不要了')
  hooks.cancel()  // 幂等：不该改写已记录的理由，也不该抛
  const outcome = await hooks.done
  assert.equal(outcome.status, 'killed')
  assert.equal(outcome.detail, '不要了')
})

test('轮询超过上限就报 failed，不会永远挂着', async (t) => {
  const f = fixture(t)
  let rounds = 0
  const deps = baseDeps({
    pollMs: 1,
    maxPollRounds: 2,
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: { add: async () => ({ job: { status: 'queued', documentId: DOC_B } }) },
    repository: { snapshot: async () => { rounds += 1; return { jobs: { 'job-1': parseJob(DOC_B, 'queued') } } } },
    tasks: tasksStub(),
    jobFacade: jobFacadeStub(),
  })
  await tool(deps).execute({ source: f.pdfPath }, execFor('s1'))
  const outcome = await deps.jobFacade.specs[0].run({ updateProgress() {}, append() {} }).done

  assert.equal(rounds, 2)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.detail, '等待解析超时')
  assert.ok(outcome.result.startsWith('成功 0 篇，失败 1 篇'))
  assert.equal(MAX_POLL_ROUNDS, 600)
  assert.equal(DEFAULT_POLL_MS, 1000)
})

test('只给最小集依赖也能返回结构完整的值', async (t) => {
  const f = fixture(t)
  const schema = tool().output.schema
  const deps = {
    repository: { snapshot: async () => ({ documents: {}, jobs: {} }) },
    resolver: { add: async () => ({ job: { status: 'queued', documentId: DOC_A } }) },
    sessionCwds: { get: () => undefined },
    logger: { warn() {} },
  }
  const definition = tool(deps)
  // reader / tasks / jobFacade / resolveSource / tmpRoot 全缺：resolveSource 缺失应当被归到「没认出来」，
  // 而不是抛 TypeError 让整次工具调用崩掉。
  const value = await definition.execute({ source: f.pdfPath }, execFor('s1'))
  assert.equal(value.ok, false)
  assert.equal(value.mode, 'queued')
  assert.equal(typeof value.notice, 'string')
  assert.deepEqual(value.papers, [])
  assert.ok(value.failures.length > 0)
  assertNoExtraKeys(value, schema)
})

/**
 * `parse-export` 的替身：只实现工具真正用的那几件事。
 *
 * `complete` 为真时 `startRun` 当场把条目移到 `done` 并给出 Markdown —— 模拟「解析瞬间完成」，
 * 让 wait 分支不必靠 sleep 猜时序；为假时停在 queued，用来测「等不到」那一路。
 */
function exportStub({ complete = true, markdown = 'C:\\out\\attention.md' } = {}) {
  const items = new Map()
  const done = []
  const started = []
  let sequence = 0
  return {
    items,
    started,
    done,
    async start() { return { items: [...items.values()], done } },
    async add(paths) {
      const added = []
      for (const path of paths) {
        sequence += 1
        const record = { id: `item-${sequence}`, pdfPath: path, pdfName: basename(path), status: 'pending', error: '', markdown: '' }
        items.set(record.id, record)
        added.push(record)
      }
      return { added, skipped: 0 }
    },
    async startRun(id) {
      started.push(id)
      const record = items.get(id)
      if (record === undefined) return { started: 0 }
      if (!complete) { record.status = 'queued'; return { started: 1 } }
      record.status = 'running'
      items.delete(id)
      done.unshift({ id, pdfPath: record.pdfPath, pdfName: record.pdfName, markdown, at: '2026-01-01T00:00:00.000Z' })
      return { started: 1 }
    },
    list() { return { items: [...items.values()], done } },
  }
}

/** 独立解析不做真实文件检查：只按路径回一个「这就是那个 PDF」的结论。 */
const acceptAnyPdf = async path => ({ path, name: basename(path), hash: 'h'.repeat(64), size: 1 })

test('library=false 走独立解析：不碰文献库、不产生 documentId，Markdown 落在 PDF 旁边', async (t) => {
  const f = fixture(t)
  const exportService = exportStub()
  const added = []
  const deps = baseDeps({
    resolver: { add: async (...args) => { added.push(args); throw new Error('library=false 不该入文献库') } },
    parseExport: exportService,
    inspectPdf: acceptAnyPdf,
  })
  const value = await tool(deps).execute({ source: f.pdfPath, library: false }, execFor('s1'))
  assert.deepEqual(added, [], 'library=false 不该调用 resolver.add')
  assert.equal(value.ok, true)
  assert.equal(value.mode, 'result')
  assert.equal(value.papers.length, 1)
  assert.equal(value.papers[0].markdownPath, 'C:\\out\\attention.md')
  assert.equal(value.papers[0].documentId, undefined)
  assert.match(value.notice, /PDF 旁边/)
  assertNoExtraKeys(value, tool().output.schema)
})

test('library=false 只点火本次条目，不把面板里排队的整批一起烧掉', async (t) => {
  const f = fixture(t)
  const exportService = exportStub({ complete: false })
  // 面板里已经有一条用户排着、还没点「开始解析」的条目。
  await exportService.add(['D:\\papers\\user.pdf'])
  const deps = baseDeps({ parseExport: exportService, inspectPdf: acceptAnyPdf, jobFacade: jobFacadeStub() })
  const value = await tool(deps).execute({ source: f.pdfPath, library: false }, execFor('s1'))
  assert.deepEqual(exportService.started, ['item-2'], '只点名本次加进来的那条')
  assert.equal(value.mode, 'queued')
  assert.equal(typeof value.jobId, 'string')
  assert.equal(value.papers[0].status, 'queued')
  assertNoExtraKeys(value, tool().output.schema)
})

test('library=false 拒绝非 PDF 输入：报可执行的下一步，且什么都不排队', async () => {
  const exportService = exportStub()
  const deps = baseDeps({
    parseExport: exportService,
    inspectPdf: async path => { throw new Error(`不是可解析的 PDF：${path}`) },
  })
  const value = await tool(deps).execute({ source: '1706.03762', library: false }, execFor('s1'))
  assert.equal(value.ok, false)
  assert.equal(value.papers.length, 0)
  assert.ok(value.failures.length > 0)
  assert.match(value.notice, /library=false/)
  assert.equal(exportService.items.size, 0, '认不出的路径不该进清单')
})

test('wait_ms 在入库那条路上等到 ready 就同步给结果，不再挂后台任务', async (t) => {
  const f = fixture(t)
  let round = 0
  const deps = baseDeps({
    pollMs: 1,
    jobFacade: jobFacadeStub(),
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    resolver: { add: async () => ({ job: { status: 'queued', documentId: DOC_A }, document: { id: DOC_A } }) },
    repository: {
      snapshot: async () => {
        round += 1
        const ready = round > 1
        return {
          documents: ready ? { [DOC_A]: { markdownPath: 'C:\\m\\attention.md' } } : {},
          jobs: { j1: parseJob(DOC_A, ready ? 'ready' : 'queued') },
        }
      },
    },
  })
  const value = await tool(deps).execute({ source: f.pdfPath, wait_ms: 200 }, execFor('s1'))
  assert.equal(value.mode, 'result')
  assert.equal(value.papers[0].status, 'ready')
  assert.equal(value.papers[0].markdownPath, 'C:\\m\\attention.md')
  assert.equal(value.jobId, undefined)
  assertNoExtraKeys(value, tool().output.schema)
})

test('wait_ms 到点还没结果就退回 queued，并给出 jobId 让模型接着等', async (t) => {
  const f = fixture(t)
  const deps = baseDeps({
    pollMs: 1,
    jobFacade: jobFacadeStub(),
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
    repository: { snapshot: async () => ({ documents: {}, jobs: { j1: parseJob(DOC_A, 'running') } }) },
  })
  const value = await tool(deps).execute({ source: f.pdfPath, wait_ms: 20 }, execFor('s1'))
  assert.equal(value.mode, 'queued')
  assert.equal(value.papers[0].status, 'running')
  assert.equal(typeof value.jobId, 'string')
})

test('papers[].sourceDir 只对本地来源给：下载件的目录在 runtime 里，不能冒充用户目录', async (t) => {
  const f = fixture(t)
  const local = await tool(baseDeps({
    resolveSource: async () => ({ items: [item(f.pdfPath)], failures: [] }),
  })).execute({ source: f.pdfPath }, execFor('s1'))
  assert.equal(local.papers[0].sourceDir, dirname(f.pdfPath))

  // arxiv / doi / url 的 pdfPath 是下载缓存，library 是 runtime 副本：三种都不该挂 sourceDir。
  for (const sourceType of ['arxiv', 'doi', 'url', 'library']) {
    const remote = await tool(baseDeps({
      resolveSource: async () => ({ items: [item(f.pdfPath, { sourceType })], failures: [] }),
    })).execute({ source: 'whatever' }, execFor('s1'))
    assert.ok(!('sourceDir' in remote.papers[0]), sourceType + ' 不该带 sourceDir')
  }
})

test('readWaitMs 把字符串、负数与超限值收口', () => {
  assert.equal(readWaitMs('3000'), 0, '字符串按 0 走：报参数错不如按不等')
  assert.equal(readWaitMs(-1), 0)
  assert.equal(readWaitMs(Number.NaN), 0)
  assert.equal(readWaitMs(1500), 1500)
  assert.equal(readWaitMs(MAX_WAIT_MS + 1), MAX_WAIT_MS)
})

test('只传 taskId 时按编号查任务，不需要 source', async () => {
  const calls = []
  const tasks = {
    async getTask(id) { calls.push(id); return { id, kind: 'pdf-analysis', label: '批次', items: [{ documentId: 'a'.repeat(64), label: 'x.pdf', pdfPath: '/tmp/x.pdf' }] } },
  }
  const definition = createPdfAnalysisTool({ tasks })
  const result = await definition.execute({ taskId: 'task-1' }, {})
  assert.deepEqual(calls, ['task-1'])
  assert.equal(result.ok, true)
  assert.equal(result.taskId, 'task-1')
  assert.equal(result.papers.length, 1)
  assert.equal(result.papers[0].pdfName, 'x.pdf')
  // OUTPUT_SCHEMA 要求这四个字段都在，缺一个宿主就会拒掉整条回执
  for (const key of ['pdfName', 'pdfPath', 'sourceType', 'status']) assert.ok(key in result.papers[0], key + ' 缺失')
})

test('查不到任务时不装作成功，也不编一份进度', async () => {
  const definition = createPdfAnalysisTool({ tasks: { async getTask() { return undefined } } })
  const result = await definition.execute({ taskId: 'nope' }, {})
  assert.equal(result.ok, false)
  assert.match(result.notice, /没有任务 nope/)
  assert.deepEqual(result.papers, [])
})

test('宿主没有任务清单时查询降级成说明，不抛错', async () => {
  const definition = createPdfAnalysisTool({})
  const result = await definition.execute({ taskId: 'task-1' }, {})
  assert.equal(result.ok, false)
  assert.match(result.notice, /没有任务清单/)
})

test('taskId 与 source 同时给时按 source 解析，查询分支不抢跑', async () => {
  const calls = []
  const definition = createPdfAnalysisTool({
    tasks: { async getTask(id) { calls.push('get:' + id); return { id, items: [] } } },
    resolveSource: async () => ({ items: [], failures: ['故意失败以确认走到了解析分支'] }),
  })
  const result = await definition.execute({ taskId: 'task-1', source: 'x.pdf' }, {})
  assert.deepEqual(calls, [])
  assert.deepEqual(result.failures, ['故意失败以确认走到了解析分支'])
})

