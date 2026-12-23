/**
 * 一键翻译的宿主语义（D177，用户裁定）。
 *
 * 这里钉住四件事：
 *   1. 逐篇判定 —— 没有待译块的记 unchanged、翻不了的进 failures，都不该拖累其余论文；
 *   2. 整批只写一次 state.json（同 /scan、/selection 的口径）；
 *   3. 「已翻完」用的是**真正翻译时那一套判据**（planTranslation + pendingForIncremental），
 *      不是「译文文件存在」；
 *   4. 入参校验与 /selection 完全一致（同一个 batchDocumentIds）。
 *
 * 翻译本身由队列异步跑，所以用例只核「哪些论文被排上、报了什么数」，
 * 并把模型调用挂住 —— 真实译文的合并语义在 translate 自己的用例里。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { splitBlocks } from '../lib/blocks.js'
import { DEFAULT_LOCK_STALE_MS } from '../lib/file-lock.js'
import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { sourceHashOf } from '../lib/translate.js'
import { tempRoot as disposableRoot, waitForQuietRuntime } from './helpers.mjs'

const hosts = new Map()
function tempRoot(t, prefix) {
  const removals = []
  const root = disposableRoot({ after: hook => removals.push(hook) }, prefix)
  const shutdown = []
  hosts.set(root, shutdown)
  t.after(async () => {
    for (const stop of shutdown.reverse()) await stop()
    hosts.delete(root)
    for (const remove of removals) await remove()
  })
  return root
}

const hash = letter => letter.repeat(64)
const A = hash('a')
const B = hash('b')
const C = hash('c')

/** 两段有原文的块：一段标题、一段正文。page_number 之类会被 splitBlocks 丢掉，这里不用。 */
const CONTENT_LIST = [
  { type: 'text', text: 'Abstract', text_level: 1, page_idx: 0, bbox: [0, 0, 100, 20] },
  { type: 'text', text: 'We study the thing.', page_idx: 0, bbox: [0, 30, 100, 60] },
]
const BLOCKS = splitBlocks(CONTENT_LIST).filter(block => block.sourceText.trim() !== '')
const BLOCK_IDS = BLOCKS.map(block => block.id)

/** 宿主替身：只挂精确路由，一键翻译用不到工具注册与 MinerU。 */
function host(config) {
  const routes = new Map()
  const stackLogs = []
  const disposers = []
  let disposal
  const dispose = () => disposal ??= (async () => { for (const stop of disposers.reverse()) await stop() })()
  hosts.get(dirname(config.runtimeDir)).push(dispose)
  apply({
    logger: { info() {}, warn() {}, error: message => stackLogs.push(String(message)) },
    get: () => undefined,
    on: () => () => {},
    effect: setup => disposers.push(setup()),
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const call = async (method, path, body) => {
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    post: (path, body) => call('POST', path, body),
    state: async sessionId => (await call('GET', `/state?sessionId=${sessionId}`)).body,
    stackLogs,
    dispose,
  }
}

/**
 * 一篇 sidecar 论文：PDF、Markdown、目录、manifest、块列表都在 pdfPath 旁边。
 *
 * 必须用 sidecar 而不是 legacy 绝对路径 —— 后者的 `documentPaths` 不带 contentPath，
 * 而「还有几块没译」正是靠 contentPath + translation 两个文件算出来的。
 */
async function seedPaper(root, { id, stem, translated = [], extra = {} } = {}) {
  const dir = join(root, 'pdfs', id)
  await mkdir(dir, { recursive: true })
  const pdfPath = join(dir, `${stem}.pdf`)
  await writeFile(pdfPath, `%PDF-1.7 ${id}`)
  const markdownPath = join(dir, `${stem}.md`)
  await writeFile(markdownPath, '# Doc\n\nBody\n')
  await writeFile(join(dir, `${stem}.outline.md`), '- Doc\n')
  await writeFile(join(dir, `${stem}.dsh-paper.json`), `${JSON.stringify({ schemaVersion: 2 })}\n`)
  await writeFile(join(dir, `${stem}.content.json`), `${JSON.stringify(CONTENT_LIST)}\n`)
  if (translated.length > 0) {
    await writeFile(join(dir, `${stem}.translation.json`), `${JSON.stringify({
      schemaVersion: 1,
      blocks: translated,
    })}\n`)
  }
  return {
    id,
    pdfPath,
    pdfName: `${stem}.pdf`,
    outlineTruncated: false,
    readyAt: '2026-09-21T00:00:00.000Z',
    lastUsedAt: '2026-09-21T00:00:00.000Z',
    hidden: false,
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: `${stem}.md`,
      outlinePath: `${stem}.outline.md`,
      manifestPath: `${stem}.dsh-paper.json`,
      contentPath: `${stem}.content.json`,
    },
    ...extra,
  }
}

/** 已译块的形状：sourceHash 必须是真的，否则增量判据按「源文变了」重译，测不出「已译完」。 */
const translatedBlock = block => ({
  id: block.id,
  zh: `旧译文-${block.id}`,
  sourceHash: sourceHashOf(block),
  model: 'seed',
  revision: 1,
  status: 'ready',
})

/**
 * 一个能把模型调用**挂住**的 llm 替身。
 *
 * 挂住是刻意的：入队是同步返回的，紧跟其后的状态写入计数断言不能与异步结算赛跑。
 * 用例末尾 resolve 一次，让队列正常收尾再等 runtime 静默。
 */
function deferredLlm() {
  let release = null
  const gate = new Promise(resolve => { release = resolve })
  const started = Promise.withResolvers()
  return {
    started: started.promise,
    llm: {
      prepareCall: async config => { started.resolve(); return {
        config,
        inputModalities: ['text'],
        // eslint-disable-next-line require-yield
        stream: async function* (request) {
          let abort
          const cancelled = new Promise((_, reject) => {
            abort = () => reject(request.signal.reason ?? new Error('cancelled'))
            if (request.signal?.aborted) abort()
            else request.signal?.addEventListener('abort', abort, { once: true })
          })
          try { await Promise.race([gate, cancelled]); yield JSON.stringify({ translations: [] }) }
          finally { request.signal?.removeEventListener('abort', abort) }
        },
      } },
    },
    release: () => release(),
  }
}

const open = async (t, { documents = [], llm = null } = {}) => {
  const root = tempRoot(t, 'dsh-paper-translate-batch-')
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => { for (const document of documents) state.documents[document.id] = document })
  const api = host({ runtimeDir: join(root, 'runtime'), ...(llm === null ? {} : { translateHost: () => ({ llm }) }) })
  return { root, repository, api, statePath: join(root, 'runtime', 'state.json') }
}

const stored = path => readFile(path, 'utf8').then(JSON.parse)
const quiet = root => waitForQuietRuntime(join(root, 'runtime'))

test('一键翻译把当前分类里没译的块排上：逐篇计数 + 整批一次状态写入（D177）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-batch-writes-')
  const papers = [
    await seedPaper(root, { id: A, stem: 'alpha' }),
    await seedPaper(root, { id: B, stem: 'beta', translated: [translatedBlock(BLOCKS[0])] }),
    await seedPaper(root, { id: C, stem: 'gamma', translated: BLOCKS.map(translatedBlock) }),
  ]
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => { for (const paper of papers) state.documents[paper.id] = paper })
  const real = PaperRepository.prototype.update
  let writes = 0
  // 只数「建任务记录」那一次：compact 内部也走 update（storage.js:400），而路由收尾必然要 compact 一次，
  // 把它算进来量到的是回收次数、不是批量语义。
  PaperRepository.prototype.update = function (...args) {
    if (!String(new Error().stack).includes('PaperRepository.compact')) writes += 1
    return real.apply(this, args)
  }
  t.after(() => { PaperRepository.prototype.update = real })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  // 宿主启动时另有一轮对账（迁移 + 整理），它会写盘；先等 runtime 静默再开始计数，
  // 否则量到的是启动那两次写入，而不是这条路由自己写了几次。
  assert.equal(await quiet(root), true, '启动对账应当在超时前静默')
  const writesBefore = writes
  const response = await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [A, B, C] })
  assert.equal(response.status, 202)
  // A 两块全没译、B 只差一块、C 已翻完。
  assert.deepEqual({
    scanned: response.body.scanned,
    queued: response.body.queued,
    blocks: response.body.blocks,
    unchanged: response.body.unchanged,
    skipped: response.body.skipped,
  }, { scanned: 3, queued: 2, blocks: 3, unchanged: 1, skipped: 0 })
  assert.deepEqual(response.body.failures, [])
  // 97 篇的那条老用例量的是同一个口径：判定只读快照，写入只发生一次。
  assert.equal(writes - writesBefore, 1, `整批只允许一次状态写入，实际 ${writes - writesBefore} 次`)
  const state = await stored(join(root, 'runtime', 'state.json'))
  const jobs = Object.values(state.jobs)
  assert.deepEqual(jobs.map(job => job.documentId).sort(), [A, B], '只有真的要翻的才建记录')
  assert.equal(jobs.every(job => job.kind === 'translate' && job.status === 'queued'), true)
  gate.release()
  assert.equal(await quiet(root), true, '运行时应当在超时前静默')
})

test('一键翻译判「已翻完」用的是真翻译那套判据，不是「译文文件存在」（D177）', async t => {
  // 空壳译文（blocks: []）看起来「有文件」，但一个块都没译 —— 它必须算没译过。
  const root = tempRoot(t, 'dsh-paper-translate-batch-empty-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  await writeFile(join(root, 'pdfs', A, 'alpha.translation.json'), `${JSON.stringify({ schemaVersion: 1, blocks: [] })}\n`)
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => { state.documents[A] = paper })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  const response = await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [A] })
  assert.equal(response.body.queued, 1, '空壳译文不算译过')
  assert.equal(response.body.blocks, BLOCK_IDS.length)
  gate.release()
  assert.equal(await quiet(root), true)
})

test('一键翻译：没有块列表的论文进 failures，其余照常排队（D177）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-batch-fail-')
  const good = await seedPaper(root, { id: A, stem: 'alpha' })
  // 记录在、Markdown 在，但没有 contentPath —— 旧产物或 MinerU 降级，块列表根本不存在。
  const noBlocks = { ...good, id: B, pdfPath: join(root, 'pdfs', B, 'beta.pdf'), pdfName: 'beta.pdf', artifact: { ...good.artifact, markdownPath: 'beta.md', outlinePath: 'beta.outline.md', manifestPath: 'beta.dsh-paper.json' } }
  delete noBlocks.artifact.contentPath
  const dir = join(root, 'pdfs', B)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'beta.pdf'), '%PDF-1.7 beta')
  await writeFile(join(dir, 'beta.md'), '# Beta\n\nBody\n')
  await writeFile(join(dir, 'beta.outline.md'), '- Beta\n')
  await writeFile(join(dir, 'beta.dsh-paper.json'), '{}\n')
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => { state.documents[A] = good; state.documents[B] = noBlocks })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  const response = await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [A, B] })
  assert.equal(response.status, 202, '一篇翻不了不该把整批拒掉')
  assert.equal(response.body.queued, 1)
  assert.equal(response.body.unchanged, 0, '翻不了不是「已翻完」')
  assert.deepEqual(response.body.failures.map(failure => [failure.documentId, failure.error]), [[B, '这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译']])
  assert.equal(response.body.failures[0].pdfName, 'beta.pdf')
  gate.release()
  assert.equal(await quiet(root), true)
})

test('一键翻译：整批都翻不了时不在 state 里留下任务（D177）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-batch-none-')
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {})
  const api = host({ runtimeDir: join(root, 'runtime') })
  const response = await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [C] })
  assert.equal(response.status, 202)
  assert.deepEqual({ scanned: response.body.scanned, queued: response.body.queued, failures: response.body.failures.length }, { scanned: 1, queued: 0, failures: 1 })
  assert.match(response.body.failures[0].error, /论文已被移除/)
  assert.deepEqual(Object.keys((await stored(join(root, 'runtime', 'state.json'))).jobs), [])
  assert.equal(await quiet(root), true)
})

test('一键翻译的入参校验与批量注入同源（D177）', async t => {
  const { api } = await open(t)
  const cases = [
    [{ sessionId: 'session-1', documentIds: [], }, /未选择论文/],
    [{ sessionId: 'session-1' }, /未选择论文/],
    [{ sessionId: 'session-1', documentIds: ['nope'] }, /论文 ID 无效/],
    [{ sessionId: 'session-1', documentIds: [A], documentId: A }, /不能同时给出/],
    [{ sessionId: 'session-1', documentIds: Array.from({ length: 501 }, () => A) }, /一次最多处理 500 篇/],
  ]
  for (const [body, pattern] of cases) {
    const response = await api.post('/translate-batch', body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.match(response.body.error, pattern)
  }
  assert.deepEqual(api.stackLogs, [], '4xx 拒绝不该往宿主日志写错误栈')
})

test('一键翻译：已经在队列里的论文记 skipped，不重复入队（D177）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-batch-queued-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => { state.documents[A] = paper })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  const first = await api.post('/translate', { sessionId: 'session-1', documentId: A, incremental: true })
  assert.equal(first.status, 200)
  const second = await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [A] })
  assert.equal(second.status, 202)
  assert.deepEqual({ queued: second.body.queued, skipped: second.body.skipped, unchanged: second.body.unchanged }, { queued: 0, skipped: 1, unchanged: 0 })
  const state = await stored(join(root, 'runtime', 'state.json'))
  assert.equal(Object.values(state.jobs).filter(job => job.documentId === A).length, 1, '同一篇不许留下两条记录')
  gate.release()
  assert.equal(await quiet(root), true)
})

test('一键翻译：跑完之后再点一次，全部记 unchanged（D177）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-batch-again-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha', translated: BLOCKS.map(translatedBlock) })
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => { state.documents[A] = paper })
  const api = host({ runtimeDir: join(root, 'runtime') })
  const response = await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [A] })
  assert.equal(response.status, 202)
  assert.deepEqual({ queued: response.body.queued, blocks: response.body.blocks, unchanged: response.body.unchanged, failures: response.body.failures.length }, { queued: 0, blocks: 0, unchanged: 1, failures: 0 })
  assert.equal(await quiet(root), true)
})
test('重试失败：只挑还挂着 failed 记录的论文，判据与一键翻译同源（D179）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-retry-')
  const papers = [
    await seedPaper(root, { id: A, stem: 'alpha' }),
    await seedPaper(root, { id: B, stem: 'beta', translated: BLOCKS.map(translatedBlock) }),
    // C 已经全译完（D178 修好劈主名之后就是这种形态），但它最近一条记录是 interrupted。
    await seedPaper(root, { id: C, stem: 'gamma', translated: BLOCKS.map(translatedBlock) }),
  ]
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    for (const paper of papers) state.documents[paper.id] = paper
    state.selections['session-1'] = { documentIds: [A, B, C], desired: [], delivered: [], deliveredUnavailable: [] }
    // A 挂着 failed（真失败过，还差两块）；B 虽然也在列表里，但最新一条是 ready —— 它不该被重排；
    // C 有 failed 记录却已经译完（D178 修好劈主名之后就是这种形态）—— 进 unchanged，不重复花钱。
    state.jobs['job-a'] = { id: 'job-a', kind: 'translate', documentId: A, sessionId: 'session-1', pdfName: 'alpha.pdf', status: 'failed', error: '模型返回 0 字符', createdAt: '2026-10-14T11:17:42.000Z', updatedAt: '2026-10-14T11:17:42.000Z' }
    state.jobs['job-b'] = { id: 'job-b', kind: 'translate', documentId: B, sessionId: 'session-1', pdfName: 'beta.pdf', status: 'ready', error: '', createdAt: '2026-10-14T11:17:43.000Z', updatedAt: '2026-10-14T11:17:43.000Z' }
    state.jobs['job-c'] = { id: 'job-c', kind: 'translate', documentId: C, sessionId: 'session-1', pdfName: 'gamma.pdf', status: 'interrupted', error: '翻译已取消', createdAt: '2026-10-14T11:17:44.000Z', updatedAt: '2026-10-14T11:17:44.000Z' }
  })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  const response = await api.post('/translate-retry', { sessionId: 'session-1' })
  assert.equal(response.status, 202)
  // 范围只到 A 与 C：B 的最新一条是 ready，根本没进候选。
  assert.deepEqual({ scanned: response.body.scanned, queued: response.body.queued, blocks: response.body.blocks, unchanged: response.body.unchanged }, { scanned: 2, queued: 1, blocks: BLOCK_IDS.length, unchanged: 1 })
  assert.deepEqual(response.body.failures, [])
  const state = await stored(join(root, 'runtime', 'state.json'))
  const retried = Object.values(state.jobs).filter(job => job.id !== 'job-a' && job.id !== 'job-b' && job.id !== 'job-c')
  assert.deepEqual(retried.map(job => job.documentId), [A], '只给真的要翻的那篇建记录')
  gate.release()
  assert.equal(await quiet(root), true)
})

test('重试失败：给 documentId 时只看这一篇，不看会话（D179）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-retry-one-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    state.documents[A] = paper
    // 这一篇根本没挂到 session-1 的侧栏里 —— 单篇形态不该被会话归属拦住（D176 同一口径）。
    state.selections['session-1'] = { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] }
    state.jobs['job-a'] = { id: 'job-a', kind: 'translate', documentId: A, sessionId: 'session-9', pdfName: 'alpha.pdf', status: 'failed', error: 'empty input', createdAt: '2026-10-14T11:17:42.000Z', updatedAt: '2026-10-14T11:17:42.000Z' }
  })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  const response = await api.post('/translate-retry', { sessionId: 'session-1', documentId: A })
  assert.equal(response.status, 202)
  assert.deepEqual({ scanned: response.body.scanned, queued: response.body.queued, blocks: response.body.blocks }, { scanned: 1, queued: 1, blocks: BLOCK_IDS.length })
  gate.release()
  assert.equal(await quiet(root), true)
})

test('重试失败：会话里没有挂着 failed 的论文时不排队、也不写盘（D179）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-retry-none-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    state.documents[A] = paper
    state.selections['session-1'] = { documentIds: [A], desired: [], delivered: [], deliveredUnavailable: [] }
    state.jobs['job-a'] = { id: 'job-a', kind: 'translate', documentId: A, sessionId: 'session-1', pdfName: 'alpha.pdf', status: 'ready', error: '', createdAt: '2026-10-14T11:17:42.000Z', updatedAt: '2026-10-14T11:17:42.000Z' }
  })
  const api = host({ runtimeDir: join(root, 'runtime') })
  const response = await api.post('/translate-retry', { sessionId: 'session-1' })
  assert.equal(response.status, 202)
  assert.deepEqual({ scanned: response.body.scanned, queued: response.body.queued, unchanged: response.body.unchanged, skipped: response.body.skipped }, { scanned: 0, queued: 0, unchanged: 0, skipped: 0 })
  assert.deepEqual(response.body.failures, [])
  assert.equal(await quiet(root), true)
})

test('重试失败：论文已移出侧栏，只要失败记录带着本会话就照样重排（统计与动作同源）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-retry-detached-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    state.documents[A] = paper
    // 侧栏是空的：这篇已被移出侧栏，但失败记录带着本会话的 sessionId。
    // 「需手动重试 N」把它数进去了，动作就必须够得着 —— 否则用户点了没反应。
    state.selections['session-1'] = { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] }
    state.jobs['job-a'] = { id: 'job-a', kind: 'translate', documentId: A, sessionId: 'session-1', pdfName: 'alpha.pdf', status: 'failed', error: '表格结构与原文不一致', createdAt: '2026-10-14T11:17:42.000Z', updatedAt: '2026-10-14T11:17:42.000Z' }
  })
  const gate = deferredLlm()
  const api = host({ runtimeDir: join(root, 'runtime'), translateHost: () => ({ llm: gate.llm }) })
  const response = await api.post('/translate-retry', { sessionId: 'session-1' })
  assert.equal(response.status, 202)
  assert.deepEqual({ scanned: response.body.scanned, queued: response.body.queued }, { scanned: 1, queued: 1 })
  gate.release()
  assert.equal(await quiet(root), true)
})

test('重试失败：其实已经译完的失败记录会被结案，统计不再卡在「需手动重试」', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-retry-settle-')
  const paper = await seedPaper(root, { id: A, stem: 'alpha', translated: BLOCKS.map(translatedBlock) })
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    state.documents[A] = paper
    state.selections['session-1'] = { documentIds: [A], desired: [], delivered: [], deliveredUnavailable: [] }
    // 这一篇早就译完了，但最后一条记录停在 failed（历史结论）。不结案的话统计永远显示
    // 「需手动重试 N」，而按钮每次都判"已翻完" —— 用户点几次都不会变。
    state.jobs['job-a'] = { id: 'job-a', kind: 'translate', documentId: A, sessionId: 'session-1', pdfName: 'alpha.pdf', status: 'failed', error: '429: rate limit', createdAt: '2026-10-14T11:17:42.000Z', updatedAt: '2026-10-14T11:17:42.000Z' }
  })
  const api = host({ runtimeDir: join(root, 'runtime') })
  const response = await api.post('/translate-retry', { sessionId: 'session-1' })
  assert.equal(response.status, 202)
  assert.equal(response.body.unchanged, 1, '没有待译块')
  assert.equal(response.body.queued, 0, '不该再建任务')
  const state = await stored(join(root, 'runtime', 'state.json'))
  assert.equal(state.jobs['job-a'].status, 'ready', '陈旧失败记录要结案')
  assert.equal(state.jobs['job-a'].error, '')
})

test('重试失败：入参校验与一键翻译同源（D179）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-retry-bad-')
  const api = host({ runtimeDir: join(root, 'runtime') })
  assert.equal((await api.post('/translate-retry', {})).status, 400)
  assert.equal((await api.post('/translate-retry', { sessionId: 'session-1', documentId: 'nope' })).status, 400)
  assert.deepEqual(api.stackLogs, [])
})

test('translation disposal waits for compaction after the terminal job write', { timeout: 15000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-translate-dispose-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  await repository.update(state => { state.documents[A] = paper })
  const gate = deferredLlm()
  const api = host({ runtimeDir: runtime, translateHost: () => ({ llm: gate.llm }) })
  await api.post('/translate-batch', { sessionId: 'session-1', documentIds: [A] })
  await gate.started
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const compact = PaperRepository.prototype.compact
  PaperRepository.prototype.compact = async function (...args) {
    if (this.root === runtime) { entered.resolve(); await release.promise }
    return compact.apply(this, args)
  }
  try {
    let disposed = false
    const stopping = api.dispose().then(() => { disposed = true })
    await entered.promise
    assert.equal(disposed, false, 'terminal status alone must not let disposal finish')
    const state = await repository.snapshot()
    assert.equal(Object.values(state.jobs)[0].status, 'interrupted')
    release.resolve()
    await stopping
    assert.equal(disposed, true)
  } finally {
    release.resolve()
    gate.release()
    await api.dispose()
    PaperRepository.prototype.compact = compact
  }
})

// 走真实路由、队列、块筛选与落盘，仅替换模型边界。每个原文块只占一行。
function recordingHost(runtimeDir, calls) {
  const llm = { async prepareCall(config) {
    return {
      config,
      inputModalities: ['text'],
      async *stream(request) {
        const text = request.messages[0].content[0].text
        calls.push({ system: request.system, text })
        const rows = [...text.matchAll(/^\[([^\]]+)\] /gm)].map(([, id]) => ({ id, zh: 'translated' }))
        yield { type: 'text-delta', text: JSON.stringify(rows) }
      },
    }
  } }
  return host({ runtimeDir, translateHost: () => ({ llm }) })
}

// 分词和模型调用期间不持有状态锁。必须先看到目标任务落盘，不能用几次空闲采样替代完成信号。
async function waitForPublishedTranslation(repository, id) {
  const deadline = Date.now() + 5000
  let job = (await repository.snapshot()).jobs[id]
  while (job?.status === 'queued' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
    job = (await repository.snapshot()).jobs[id]
  }
  assert.equal(job?.status, 'ready', job?.error || '翻译任务未按时完成：' + id)
}

for (const mode of ['pages', 'body']) {
  test('翻译恢复：' + mode + ' 只增量发送原范围，语言不随设置漂移', { timeout: 10000 }, async t => {
    const root = tempRoot(t, 'dsh-paper-resume-scope-')
    const runtimeDir = join(root, 'runtime')
    const repository = new PaperRepository(runtimeDir)
    const paper = await seedPaper(root, { id: A, stem: 'alpha', translated: [translatedBlock(BLOCKS[0])] })
    const blocks = [...CONTENT_LIST,
      { type: 'text', text: 'Appendix', text_level: 1, page_idx: 1, bbox: [0, 0, 100, 20] },
      { type: 'text', text: 'Outside.', page_idx: 2, bbox: [0, 30, 100, 60] },
    ]
    await writeFile(join(root, 'pdfs', A, 'alpha.content.json'), JSON.stringify(blocks))
    await repository.update(state => {
      state.documents[A] = paper
      state.settings.translationScope = mode
      state.settings.translationLanguage = mode === 'body' ? 'en' : 'de'
    })
    const first = host({ runtimeDir })
    await first.post('/translate-pause', {})
    const response = mode === 'body'
      ? await first.post('/translate-batch', { sessionId: 's1', documentIds: [A] })
      : await first.post('/translate', { sessionId: 's1', documentId: A, targetLanguage: 'en', batchPages: 1,
        scope: { mode, pageFrom: 1, pageTo: 1 }, translateAll: true })
    assert.ok(response.status < 300)
    const queued = Object.values((await repository.snapshot()).jobs)[0]
    assert.equal(queued.status, 'queued')
    await first.dispose()
    // 还原进程中断时磁盘上那一条，不把 dispose 写回的取消状态带进重启。
    await repository.update(state => {
      state.jobs[queued.id] = queued
      state.settings.translationScope = 'all'
      state.settings.translationLanguage = 'zh'
    })
    const calls = []
    const second = recordingHost(runtimeDir, calls)
    await second.state('s1')
    await waitForPublishedTranslation(repository, queued.id)
    assert.equal(await quiet(root), true)
    assert.equal(calls.length, 1)
    assert.match(calls[0].system, /English/)
    assert.match(calls[0].text, /We study the thing/)
    assert.doesNotMatch(calls[0].text, /Appendix|Outside|Abstract/)
    assert.equal((await repository.snapshot()).jobs[queued.id].status, 'ready')
    if (mode === 'pages') assert.equal(queued.translation.batchPages, 1)
  })
}

test('翻译恢复：旧记录或不完整的页范围不派发，提示重新选择', async t => {
  const root = tempRoot(t, 'dsh-paper-resume-legacy-')
  const runtimeDir = join(root, 'runtime')
  const repository = new PaperRepository(runtimeDir)
  const papers = [await seedPaper(root, { id: A, stem: 'alpha' }), await seedPaper(root, { id: B, stem: 'beta' })]
  await repository.update(state => {
    for (const paper of papers) {
      state.documents[paper.id] = paper
      const id = 'job-' + paper.id
      state.jobs[id] = { id, documentId: paper.id, sessionId: 's1', kind: 'translate', status: 'queued' }
      if (paper.id === B) state.jobs[id].translation = { scope: { mode: 'pages', pageFrom: 1 }, targetLanguage: 'en' }
    }
  })
  const calls = []
  const second = recordingHost(runtimeDir, calls)
  await second.state('s1')
  assert.equal(await quiet(root), true)
  assert.equal(calls.length, 0)
  const payload = { sessionId: 's1', documentId: A }
  assert.equal((await second.post('/open', payload)).body.translation.started, false)
  assert.equal((await second.post('/translate-retry', payload)).body.queued, 0)
  assert.equal((await second.post('/translate', { ...payload, scope: { mode: 'pages', pageFrom: 1 } })).status, 400)
  assert.equal(calls.length, 0)
  for (const job of Object.values((await repository.snapshot()).jobs)) {
    assert.equal(job.status, 'failed')
    assert.match(job.error, /重新选择/)
  }
})

test('共享翻译：第二宿主既不恢复活跃任务，也不能为同一篇另建任务', { timeout: 10000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-active-owner-')
  const runtimeDir = join(root, 'runtime')
  const repository = new PaperRepository(runtimeDir)
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  await repository.update(state => { state.documents[A] = paper })
  const gate = deferredLlm()
  const first = host({ runtimeDir, translateHost: () => ({ llm: gate.llm }) })
  const payload = { sessionId: 's1', documentId: A }
  hosts.get(root).push(() => gate.release())
  const posted = await first.post('/translate', payload)
  assert.equal(posted.status, 200)
  await gate.started
  const calls = []
  const second = recordingHost(runtimeDir, calls)
  await second.state('s1')
  assert.equal(await quiet(root), true)
  assert.equal(calls.length, 0, '第二个宿主不得启动相同任务')
  assert.equal((await second.post('/translate', payload)).body.reason, 'already-queued')
  const jobs = (await repository.snapshot()).jobs
  assert.deepEqual(Object.keys(jobs), [posted.body.job])
  assert.equal(jobs[posted.body.job].status, 'queued')
})

// 真租约、真任务，只截住启动复查那一拍。测试决定何时让对端交还租约，不等 31 秒。
async function busyRecovery(t) {
  const root = tempRoot(t, 'dsh-paper-busy-recovery-')
  const runtimeDir = join(root, 'runtime')
  const repository = new PaperRepository(runtimeDir)
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  const owner = await repository.claimTranslation(A)
  hosts.get(root).push(() => owner.release())
  await repository.update(state => {
    state.documents[A] = paper
    state.settings.translationAuto = true
    state.settings.translationLanguage = 'zh'
    state.jobs.old = {
      id: 'old', sessionId: 's1', kind: 'translate', documentId: A, status: 'queued',
      translation: { scope: { mode: 'pages', pageFrom: 1, pageTo: 1 }, targetLanguage: 'en' },
    }
  })
  const timers = []
  const schedule = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (run, delay, ...args) => {
    if (delay !== DEFAULT_LOCK_STALE_MS + 1000) return schedule(run, delay, ...args)
    timers.push(run)
    return { unref() {} }
  })
  const attempts = t.mock.method(PaperRepository.prototype, 'claimTranslation')
  const calls = []
  const api = recordingHost(runtimeDir, calls)
  await api.state('s1')
  assert.equal(attempts.mock.callCount(), 1)
  assert.equal(timers.length, 1)
  return { api, calls, owner, repository, attempts, timers }
}

for (const path of ['/translate-resume', '/open']) {
  test('翻译复查：持续占用只复查一次；对端退出后 ' + path + ' 仍接回原任务', async t => {
    const { api, calls, owner, repository, attempts, timers } = await busyRecovery(t)
    await timers[0]()
    assert.equal(attempts.mock.callCount(), 2)
    assert.equal(timers.length, 1, '不得再次定时轮询')
    assert.equal((await repository.snapshot()).jobs.old.status, 'queued')
    assert.equal(calls.length, 0)
    await owner.release()
    if (path === '/translate-resume') await api.post('/translate-pause', {})
    const response = await api.post(path, path === '/open' ? { sessionId: 's1', documentId: A } : {})
    assert.equal(response.status, 200)
    await waitForPublishedTranslation(repository, 'old')
    assert.deepEqual(Object.keys((await repository.snapshot()).jobs), ['old'])
    assert.equal(calls.length, 1)
    assert.match(calls[0].system, /English/)
  })
}

test('翻译复查：旧宿主已退出，到期自动接手且不再定时', async t => {
  const { calls, owner, repository, attempts, timers } = await busyRecovery(t)
  await owner.release()
  await timers[0]()
  await waitForPublishedTranslation(repository, 'old')
  assert.equal(attempts.mock.callCount(), 2)
  assert.equal(timers.length, 1)
  assert.equal(calls.length, 1)
})

test('翻译复查：检查后取锁前同名记录已经换代，不替新记录派发', async t => {
  const claim = PaperRepository.prototype.claimTranslation
  const { calls, owner, repository, attempts, timers } = await busyRecovery(t)
  attempts.mock.mockImplementationOnce(async function (id) {
    await repository.update(state => { state.jobs.old.createdAt = '2026-10-14T11:17:42.000Z' }, [owner])
    await owner.release()
    return claim.call(this, id)
  })
  await timers[0]()
  assert.equal(attempts.mock.callCount(), 2)
  assert.equal(calls.length, 0)
  assert.equal((await repository.snapshot()).jobs.old.status, 'queued')
  await assert.rejects(readFile(join(repository.translationLockPath(A), 'owner')), { code: 'ENOENT' })
})

test('翻译复查：本机暂停时不取锁，继续时才接手', async t => {
  const { api, owner, repository, attempts, timers } = await busyRecovery(t)
  await api.post('/translate-pause', {})
  await owner.release()
  await timers[0]()
  assert.equal(attempts.mock.callCount(), 1)
  await api.post('/translate-resume', {})
  await waitForPublishedTranslation(repository, 'old')
  assert.equal(attempts.mock.callCount(), 2)
})

test('翻译复查：已完成的任务不再尝试拿锁', async t => {
  const { owner, repository, attempts, timers } = await busyRecovery(t)
  await repository.update(state => { state.jobs.old.status = 'ready' }, [owner])
  await timers[0]()
  assert.equal(attempts.mock.callCount(), 1)
  assert.equal(timers.length, 1)
})

test('翻译复查：显式新任务替换失主记录，旧范围不再续跑', async t => {
  const { api, owner, repository, attempts, timers } = await busyRecovery(t)
  await owner.release()
  await api.post('/translate-pause', {})
  const next = await api.post('/translate', { sessionId: 's1', documentId: A, targetLanguage: 'de' })
  assert.equal(next.status, 200)
  const { old } = (await repository.snapshot()).jobs
  assert.equal(old.status, 'retried')
  assert.equal(old.replacementJobId, next.body.job)
  await api.post('/translate-resume', {})
  await waitForPublishedTranslation(repository, next.body.job)
  await timers[0]()
  assert.equal(attempts.mock.callCount(), 2)
})

test('共享翻译：旧租约过期后两个宿主竞争恢复，只能发送一次', { timeout: 10000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-stale-owner-')
  const runtimeDir = join(root, 'runtime')
  const repository = new PaperRepository(runtimeDir)
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  await repository.update(state => {
    state.documents[A] = paper
    state.jobs.old = { id: 'old', documentId: A, sessionId: 's1', kind: 'translate', status: 'queued',
      translation: { scope: { mode: 'body' }, targetLanguage: 'en' } }
  })
  const lock = repository.translationLockPath(A)
  await mkdir(lock)
  await writeFile(join(lock, 'owner'), JSON.stringify({ id: 'old-host', at: 1 }))
  const calls = []
  const first = recordingHost(runtimeDir, calls)
  const second = recordingHost(runtimeDir, calls)
  await Promise.all([first.state('s1'), second.state('s1')])
  await waitForPublishedTranslation(repository, 'old')
  assert.equal(await quiet(root), true)
  assert.equal(calls.length, 1)
  assert.match(calls[0].system, /English/)
  assert.equal((await repository.snapshot()).jobs.old.status, 'ready')
  // state.json 已经写完时，队列仍可能在释放租约。轮询真实 owner 消失而非只等状态锁。
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (!existsSync(join(lock, 'owner'))) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await assert.rejects(readFile(join(lock, 'owner')), { code: 'ENOENT' })
})

test('翻译恢复：自动翻译被取消后显式重试，仍用当时的页数和语言', async t => {
  const root = tempRoot(t, 'dsh-paper-auto-retry-')
  const runtimeDir = join(root, 'runtime')
  const repository = new PaperRepository(runtimeDir)
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  await repository.update(state => {
    state.documents[A] = paper
    state.settings.translationLanguage = 'en'
    state.settings.translationPages = 1
  })
  const calls = []
  const first = recordingHost(runtimeDir, calls)
  await first.post('/translate-pause', {})
  const payload = { sessionId: 's1', documentId: A }
  assert.equal((await first.post('/open', payload)).body.translation.started, true)
  await first.dispose()
  await repository.update(state => {
    state.settings.translationLanguage = 'zh'
    state.settings.translationScope = 'all'
  })
  const second = recordingHost(runtimeDir, calls)
  await second.post('/translate-pause', {})
  assert.equal((await second.post('/translate-retry', payload)).body.queued, 1)
  const jobs = Object.values((await repository.snapshot()).jobs)
  assert.equal(jobs.length, 2)
  for (const job of jobs) {
    assert.deepEqual(job.translation.scope, { mode: 'pages', pageFrom: 1, pageTo: 1 })
    assert.equal(job.translation.targetLanguage, 'en')
    assert.equal(job.translation.incremental, true)
  }
  assert.equal(calls.length, 0)
})

test('共享翻译：失主的迟到回复不能覆盖译文或任务终态', { timeout: 10000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-lost-owner-')
  const runtimeDir = join(root, 'runtime')
  const repository = new PaperRepository(runtimeDir)
  const paper = await seedPaper(root, { id: A, stem: 'alpha' })
  await repository.update(state => { state.documents[A] = paper })
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const llm = { async prepareCall(config) {
    return {
      config,
      async *stream() {
        started.resolve()
        await gate.promise
        yield { type: 'text-delta', text: JSON.stringify(BLOCK_IDS.map(id => ({ id, zh: 'late' }))) }
      },
    }
  } }
  const first = host({ runtimeDir, translateHost: () => ({ llm }) })
  hosts.get(root).push(() => gate.resolve())
  const posted = await first.post('/translate', { sessionId: 's1', documentId: A })
  await started.promise
  const lock = repository.translationLockPath(A)
  await writeFile(join(lock, 'owner'), JSON.stringify({ id: 'new-host', at: Date.now() }))
  gate.resolve()
  await first.dispose()
  assert.equal((await repository.snapshot()).jobs[posted.body.job].status, 'queued')
  assert.equal((await stored(join(lock, 'owner'))).id, 'new-host')
  await assert.rejects(readFile(join(root, 'pdfs', A, 'alpha.translation.json')), { code: 'ENOENT' })
})
