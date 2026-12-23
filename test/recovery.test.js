import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { HOST_EXIT_ERROR, HOST_EXIT_ERROR_TRANSLATE, jobKindOf, PaperRepository } from '../lib/storage.js'
import { seedStoredDocument, tempRoot, waitForQuietRuntime } from './helpers.mjs'

// 宿主启动恢复:排队中(从未开始)的任务继续跑,已经开始的任务才需要人工重试。
test('host startup keeps queued jobs resumable and interrupts the ones already running', async t => {
  const root = tempRoot(t, 'dsh-paper-recovery-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const base = { documentId: 'a'.repeat(64), pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
  await repository.update(state => {
    state.jobs['job-queued'] = { ...base, id: 'job-queued', status: 'queued', error: '' }
    // 上一次进程真开跑过(记录了 attempt):可能已提交远端,只能人工重试
    state.jobs['job-running'] = { ...base, id: 'job-running', status: 'running', error: '', attempts: [{ model: 'vlm', status: 'running', startedAt: '2026-09-17T00:00:00.000Z' }] }
    // 上一次进程只排了队就被标成中断(没有 attempt):没提交过,直接接着排队
    state.jobs['job-strand'] = { ...base, id: 'job-strand', status: 'interrupted', error: '宿主在解析完成前退出，请手动重试' }
    // 真正的解析失败不会被自动重排
    state.jobs['job-failed'] = { ...base, id: 'job-failed', status: 'failed', error: 'MinerU 返回错误' }
    state.jobs['job-done'] = { ...base, id: 'job-done', status: 'ready', error: '' }
  })
  const recovery = await repository.recoverInterruptedJobs()
  assert.deepEqual([...recovery.resumable].sort(), ['job-queued', 'job-strand'])
  const state = await repository.snapshot()
  assert.equal(state.jobs['job-queued'].status, 'queued')
  assert.equal(state.jobs['job-strand'].status, 'queued')
  assert.equal(state.jobs['job-strand'].error, '')
  assert.equal(state.jobs['job-running'].status, 'interrupted')
  assert.match(state.jobs['job-running'].error, /宿主在解析完成前退出/)
  assert.equal(state.jobs['job-failed'].status, 'failed')
  assert.equal(state.jobs['job-done'].status, 'ready')
})

const waitFor = async (condition, label) => {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out: ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Apply the host half against a temp runtime; returns the mounted routes and captured logs.
 *
 * `runtimeDir` 指向 `<root>/runtime`,那里没有 `mineru.json` —— 桥接因此不成立,/state 报
 * 未配置,被恢复的任务会以「MinerU 未配置」收场。
 */
function startHost(root, { info = [], config = {} } = {}) {
  const routes = new Map()
  const ctx = {
    logger: { info(message) { info.push(String(message)) }, warn() {}, error() {} },
    get() { return undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }
  // config.resumeTranslate 是翻译队列的续排钩子(T12 落地):注入替身,断言启动恢复把
  // 翻译任务交到了接线点上,而不是塞进了解析池。
  apply(ctx, { runtimeDir: join(root, 'runtime'), ...config })
  return { routes, info }
}

/**
 * 让桥接不成立:把插件指向一个**没有 mineru.json** 的临时 runtime 目录。
 *
 * 桥接的开关现在是"插件自存的 Key 解不解得出来",与环境变量无关,所以被恢复的任务会以
 * “MinerU 未配置”快速收场,而不是真的去起 uvx(会挂 15 分钟)。
 */
async function withoutMineruToken(run) {
  const original = process.env.MINERU_API_TOKEN
  // 这一行是刻意的:它证明下面那条用例不再依赖这个环境变量(删掉它照样跑)。
  delete process.env.MINERU_API_TOKEN
  try { return await run() } finally {
    if (original !== undefined) process.env.MINERU_API_TOKEN = original
  }
}

test('a host restart re-enqueues queued jobs instead of stranding them as interrupted', async t => {
  await withoutMineruToken(async () => {
    const root = tempRoot(t, 'dsh-paper-resume-')
    const runtime = join(root, 'runtime')
    await mkdir(runtime, { recursive: true })
    const base = { pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', error: '', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
    await writeFile(join(runtime, 'state.json'), `${JSON.stringify({
      version: 3,
      documents: {},
      jobs: {
        'job-queued': { ...base, id: 'job-queued', documentId: 'a'.repeat(64), status: 'queued' },
        'job-running': { ...base, id: 'job-running', documentId: 'b'.repeat(64), status: 'running', attempts: [{ model: 'vlm', status: 'running', startedAt: '2026-09-17T00:00:00.000Z' }] },
      },
      selections: {},
      settings: {},
    }, null, 2)}\n`)
    const info = []
    startHost(root, { info })
    const statePath = join(runtime, 'state.json')
    const readJobs = () => JSON.parse(readFileSync(statePath, 'utf8')).jobs
    // 同步用状态信号而不是日志文本:等它真正跑完(而不是刚开始跑时的 running 瞬态)。
    await waitFor(() => ['failed', 'interrupted', 'ready'].includes(readJobs()['job-queued'].status), 'queued job settled')
    // 跑完这件事本身要归因到启动恢复:重排前宿主会打这条日志,而状态文件里的初始值
    // 是 queued,没有被恢复过的任务会一直停在那儿。
    assert.ok(info.some(message => /继续 1 个排队中的解析任务/.test(message)), 'the queued job was re-enqueued by recovery')
    const jobs = readJobs()
    assert.equal(jobs['job-queued'].status, 'failed')
    assert.match(jobs['job-queued'].error, /MinerU 未配置/)
    assert.equal(jobs['job-running'].status, 'interrupted')
    assert.match(jobs['job-running'].error, /宿主在解析完成前退出/)
  })
})

test('bulk retry re-queues the newest failed job per document and rejects a missing session', async t => {
  await withoutMineruToken(async () => {
    const root = tempRoot(t, 'dsh-paper-retry-all-')
    const { pdf, documentId: storedId } = await seedStoredDocument(root, {
      pdfBytes: '%PDF-1.7 bulk retry bytes',
      markdown: '# Bulk retry\n',
    })
    const { routes } = startHost(root)
    const post = (path, body) => routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080' }, body: JSON.stringify(body),
    }))
    const added = await (await post('/add', { path: pdf, sessionId: 'session-1' })).json()
    assert.equal(added.document?.id, storedId, '/add 应当命中 runtime 里已入库的这篇（D127 复用链）')
    const statePath = join(root, 'runtime', 'state.json')
    const state = JSON.parse(await readFile(statePath, 'utf8'))
    const base = { documentId: added.document.id, pdfPath: pdf, pdfName: 'paper.pdf', sessionId: 'session-1', error: '宿主在解析完成前退出', updatedAt: '2026-09-17T00:00:00.000Z' }
    state.jobs['job-old'] = { ...base, id: 'job-old', status: 'interrupted', createdAt: '2026-09-17T00:00:00.000Z' }
    state.jobs['job-newer'] = { ...base, id: 'job-newer', status: 'failed', createdAt: '2026-09-17T01:00:00.000Z' }
    state.jobs['job-other-session'] = { ...base, id: 'job-other-session', status: 'failed', createdAt: '2026-09-17T02:00:00.000Z', sessionId: 'session-9', documentId: 'f'.repeat(64) }
    await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)

    assert.equal((await post('/retry-all', {})).status, 400)
    const response = await post('/retry-all', { sessionId: 'session-1' })
    assert.equal(response.status, 202)
    const report = await response.json()
    // 同一文档只重排最新的一条(否则会给同一篇论文重复提交远端解析)
    assert.equal(report.scheduled, 1)
    assert.equal(report.retried, 1)
    assert.equal(report.skipped, 0)
    const after = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(after.jobs['job-newer'].status, 'retried')
    assert.equal(after.jobs['job-old'].status, 'interrupted')
    assert.equal(after.jobs['job-other-session'].status, 'failed')
    assert.equal(after.jobs[after.jobs['job-newer'].replacementJobId].status, 'ready')
    // 收尾：等 runtime 彻底静默。终态只是第一遍写盘，compact 那遍还在飞（见 helpers 的说明）。
    assert.equal(await waitForQuietRuntime(join(root, 'runtime')), true, '运行时应当在超时前静默')
  })
})

// T8a：任务类别判别。用户磁盘上已有真实旧记录（写它们的时候还没有 kind 字段），
// 缺字段一律读作 parse —— 不能当异常，也不能让翻译语义悄悄接管旧数据。
test('jobKindOf reads only an explicit translate kind as translate', () => {
  assert.equal(jobKindOf({ kind: 'translate' }), 'translate')
  assert.equal(jobKindOf({ kind: 'parse' }), 'parse')
  assert.equal(jobKindOf({ id: 'job-old', status: 'queued' }), 'parse')
  // 非对象与非字符串 kind 都不得抛错
  for (const value of [null, undefined, 'x', 42]) assert.equal(jobKindOf(value), 'parse')
  assert.equal(jobKindOf({ kind: null }), 'parse')
  assert.equal(jobKindOf({ kind: 42 }), 'parse')
})

// T8a 交叉用例：解析与翻译共用 state.jobs，各自的宿主退出前缀只认自己的。
// 拿解析的前缀去认翻译任务，那条记录会既不被自动重排、又带着「解析中断」的文本留在面板上。
test('host startup matches each job kind against its own host-exit marker', async t => {
  const root = tempRoot(t, 'dsh-paper-recovery-kind-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const base = { documentId: 'a'.repeat(64), pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
  await repository.update(state => {
    // 两种 kind 的排队记录都要接回去
    state.jobs['job-queued-parse'] = { ...base, id: 'job-queued-parse', status: 'queued', error: '' }
    state.jobs['job-queued-translate'] = { ...base, id: 'job-queued-translate', kind: 'translate', status: 'queued', error: '' }
    // 同类的中断、且一次都没开始过：直接接着排队
    state.jobs['job-parse-strand'] = { ...base, id: 'job-parse-strand', status: 'interrupted', error: `${HOST_EXIT_ERROR}，请手动重试` }
    state.jobs['job-translate-strand'] = { ...base, id: 'job-translate-strand', kind: 'translate', status: 'interrupted', error: `${HOST_EXIT_ERROR_TRANSLATE}，请手动重试` }
    // 🔴 交叉：翻译记录带解析的前缀、解析记录带翻译的前缀 —— 都不是「自己的」中断，必须保持人工
    state.jobs['job-translate-parse-marker'] = { ...base, id: 'job-translate-parse-marker', kind: 'translate', status: 'interrupted', error: `${HOST_EXIT_ERROR}，该任务已开始但未完成，请手动重试` }
    state.jobs['job-parse-translate-marker'] = { ...base, id: 'job-parse-translate-marker', status: 'interrupted', error: `${HOST_EXIT_ERROR_TRANSLATE}，该任务已开始但未完成，请手动重试` }
    // 上一次进程真开跑过的翻译任务：写回的标记必须也是翻译自己的前缀
    state.jobs['job-running-translate'] = { ...base, id: 'job-running-translate', kind: 'translate', status: 'running', error: '', attempts: [{ model: 'vlm', status: 'running', startedAt: '2026-09-17T00:00:00.000Z' }] }
  })
  const recovery = await repository.recoverInterruptedJobs()
  // 两种 kind 的排队任务混在同一个 resumable 里返回，由调用方自己按 jobKindOf 分流
  assert.deepEqual([...recovery.resumable].sort(), ['job-parse-strand', 'job-queued-parse', 'job-queued-translate', 'job-translate-strand'])
  const jobs = (await repository.snapshot()).jobs
  assert.equal(jobs['job-parse-strand'].status, 'queued')
  assert.equal(jobs['job-parse-strand'].error, '')
  assert.equal(jobs['job-translate-strand'].status, 'queued')
  assert.equal(jobs['job-translate-strand'].error, '')
  assert.equal(jobs['job-translate-parse-marker'].status, 'interrupted')
  assert.match(jobs['job-translate-parse-marker'].error, /宿主在解析完成前退出/)
  assert.equal(jobs['job-parse-translate-marker'].status, 'interrupted')
  assert.match(jobs['job-parse-translate-marker'].error, /宿主在翻译完成前退出/)
  assert.equal(jobs['job-running-translate'].status, 'interrupted')
  assert.match(jobs['job-running-translate'].error, /宿主在翻译完成前退出/)
  assert.doesNotMatch(jobs['job-running-translate'].error, /宿主在解析完成前退出/)
})

// T8b：重启续排按 kind 分流。resumable 里两种 kind 的 id 混在一起，只按 id 排队会把翻译
// 任务塞进解析池（解析 worker 根本不认识那条记录）；翻译这一侧只留 config.resumeTranslate
// 一个接线点。
test('a host restart hands translate jobs to the resume hook and parses to the resolver', async t => {
  await withoutMineruToken(async () => {
    const root = tempRoot(t, 'dsh-paper-resume-kind-')
    const runtime = join(root, 'runtime')
    await mkdir(runtime, { recursive: true })
    const base = { pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', error: '', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
    await writeFile(join(runtime, 'state.json'), `${JSON.stringify({
      version: 3,
      documents: {},
      jobs: {
        'job-parse-queued': { ...base, id: 'job-parse-queued', documentId: 'a'.repeat(64), status: 'queued' },
        'job-translate-queued': { ...base, id: 'job-translate-queued', kind: 'translate', documentId: 'b'.repeat(64), status: 'queued' },
      },
      selections: {},
      settings: {},
    }, null, 2)}\n`)
    const resumed = []
    const info = []
    startHost(root, { info, config: { resumeTranslate: async jobId => { resumed.push(jobId) } } })
    const statePath = join(runtime, 'state.json')
    const readJobs = () => JSON.parse(readFileSync(statePath, 'utf8')).jobs
    await waitFor(() => ['failed', 'interrupted', 'ready'].includes(readJobs()['job-parse-queued'].status), 'queued parse job settled')
    // 续排钩子只 await、不阻塞启动恢复(它是 fire-and-forget 的),所以等钩子真的被调到。
    await waitFor(() => resumed.length > 0, '翻译队列的续排钩子被调用')
    // 解析任务照旧被恢复并真的跑完（这个 runtime 里没有 mineru.json，以「未配置」收场）。
    assert.ok(info.some(message => /继续 1 个排队中的解析任务/.test(message)), '解析侧只数到那一条解析任务')
    assert.equal(readJobs()['job-parse-queued'].status, 'failed')
    assert.match(readJobs()['job-parse-queued'].error, /MinerU 未配置/)
    // 翻译任务原样交给钩子，解析池一下都没碰它：状态仍是 queued，错误为空。
    assert.deepEqual(resumed, ['job-translate-queued'])
    assert.equal(readJobs()['job-translate-queued'].status, 'queued')
    assert.equal(readJobs()['job-translate-queued'].error, '')
  })
})

// T12：钩子仍然是可选覆盖。给了钩子就由它接手，宿主不再动这条记录的状态。
test('a translate job with a resume hook is handed to the hook and left alone', async t => {
  const root = tempRoot(t, 'dsh-paper-resume-hookless-')
  const runtime = join(root, 'runtime')
  await mkdir(runtime, { recursive: true })
  const base = { pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', error: '', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
  await writeFile(join(runtime, 'state.json'), `${JSON.stringify({
    version: 3,
    documents: {},
    jobs: { 'job-translate-queued': { ...base, id: 'job-translate-queued', kind: 'translate', documentId: 'b'.repeat(64), status: 'queued' } },
    selections: {},
    settings: {},
  }, null, 2)}\n`)
  const handed = []
  const info = []
  const { routes } = startHost(root, { info, config: { resumeTranslate: async jobId => { handed.push(jobId) } } })
  const response = await routes.get(`${API_BASE}/state`).fetch(new Request(`http://dsh.internal${API_BASE}/state?sessionId=session-1`, { headers: { host: '127.0.0.1:3080' } }))
  assert.equal(response.status, 200)
  assert.deepEqual(handed, ['job-translate-queued'])
  const state = JSON.parse(readFileSync(join(runtime, 'state.json'), 'utf8'))
  assert.equal(state.jobs['job-translate-queued'].status, 'queued')
})

// T12：没有钩子时队列接手。结算是**故意不被 await** 的（否则启动时一条长任务就能把
// /state 挂住十几分钟），所以这里必须轮询等它落终态，不能断言即时值。
// 落终态是必须的：留在 queued 会让侧栏那张卡片永远点不动。
test('a translate job without a hook is resumed and settles terminal', async t => {
  const root = tempRoot(t, 'dsh-paper-resume-hookless-')
  const runtime = join(root, 'runtime')
  await mkdir(runtime, { recursive: true })
  const base = { pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', error: '', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
  await writeFile(join(runtime, 'state.json'), `${JSON.stringify({
    version: 3,
    documents: {},
    jobs: { 'job-translate-queued': { ...base, id: 'job-translate-queued', kind: 'translate', documentId: 'b'.repeat(64), status: 'queued' } },
    selections: {},
    settings: {},
  }, null, 2)}\n`)
  const info = []
  const { routes } = startHost(root, { info })
  const response = await routes.get(`${API_BASE}/state`).fetch(new Request(`http://dsh.internal${API_BASE}/state?sessionId=session-1`, { headers: { host: '127.0.0.1:3080' } }))
  assert.equal(response.status, 200)
  // 占位文案（等待翻译队列接手）必须消失 —— 留着它等于把没人管假装成有人管。
  assert.deepEqual(info.filter(message => /等待翻译队列接手/.test(message)), [])
  const deadline = Date.now() + 5000
  let state = JSON.parse(readFileSync(join(runtime, 'state.json'), 'utf8'))
  while (state.jobs['job-translate-queued'].status === 'queued' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20))
    state = JSON.parse(readFileSync(join(runtime, 'state.json'), 'utf8'))
  }
  assert.equal(state.jobs['job-translate-queued'].status, 'failed')
  assert.match(state.jobs['job-translate-queued'].error, /论文记录/)
})

// T8c：/state 的任务与进度按 kind 分流。jobs 两种都在（侧栏要分两组卡片，少一类就是凭空
// 消失），progress/queue 保持解析口径（字段名与今天完全一致），翻译另开一组。
test('the state route reports both job kinds and splits progress by kind', async t => {
  const root = tempRoot(t, 'dsh-paper-state-kind-')
  const runtime = join(root, 'runtime')
  await mkdir(runtime, { recursive: true })
  const base = { pdfPath: join(root, 'paper.pdf'), pdfName: 'paper.pdf', sessionId: 'session-1', error: '', createdAt: '2026-09-17T00:00:00.000Z', updatedAt: '2026-09-17T00:00:00.000Z' }
  await writeFile(join(runtime, 'state.json'), `${JSON.stringify({
    version: 3,
    documents: {},
    jobs: {
      // 只摆 ready / queued / failed：/state 会先跑一次启动恢复，running 会被它改写
      // （running → interrupted → 从未开始时翻回 queued），摆 running 就断言不到稳定值。
      'job-parse-ready': { ...base, id: 'job-parse-ready', documentId: 'a'.repeat(64), status: 'ready' },
      'job-parse-failed': { ...base, id: 'job-parse-failed', documentId: 'b'.repeat(64), status: 'failed' },
      // 缺 kind 的老记录：必须按解析算进 progress，不能被翻译那一组吞掉。
      // 🔴 用终态 failed 而不是 queued：queued 的 parse 任务会被启动恢复重新入队并异步跑到
      // failed，那条链路的时序不在本测试控制内（断言它会变成 flaky）。
      'job-legacy': { ...base, id: 'job-legacy', documentId: 'c'.repeat(64), status: 'failed' },
      'job-translate-queued': { ...base, id: 'job-translate-queued', kind: 'translate', documentId: 'd'.repeat(64), status: 'queued' },
      'job-translate-failed': { ...base, id: 'job-translate-failed', kind: 'translate', documentId: 'e'.repeat(64), status: 'failed' },
      // 别的会话的翻译任务：全机 translationQueue 要算它，本会话的 translationProgress 不能算
      'job-translate-other': { ...base, id: 'job-translate-other', kind: 'translate', sessionId: 'session-9', documentId: 'f'.repeat(64), status: 'queued' },
    },
    selections: {},
    settings: {},
  }, null, 2)}\n`)
  const { routes } = startHost(root)
  const response = await routes.get(`${API_BASE}/state`).fetch(new Request(`http://dsh.internal${API_BASE}/state?sessionId=session-1`, { headers: { host: '127.0.0.1:3080' } }))
  assert.equal(response.status, 200)
  const body = await response.json()
  // jobs 是本会话全部任务，两种 kind 与缺 kind 的老记录都在，每条都带着 jobKindOf 的判据
  // 顺序不用钉(宿主按 createdAt 排,这里几条时间戳相同),只看这五条是不是都在、kind 判得对不对
  // 顺序不用钉(宿主按 createdAt 排,这里几条时间戳相同),只看这五条是不是都在、kind 判得对不对。
  // 会话口径没有变:job-translate-other 属于别的会话、文档也没挂到本会话,所以不进 jobs,
  // 但它仍要出现在下面全机口径的 translationQueue 里。
  assert.deepEqual(body.jobs.map(job => job.id).sort(), ['job-legacy', 'job-parse-failed', 'job-parse-ready', 'job-translate-failed', 'job-translate-queued'])
  assert.deepEqual(Object.fromEntries(body.jobs.map(job => [job.id, jobKindOf(job)])), {
    'job-legacy': 'parse',
    'job-parse-failed': 'parse',
    'job-parse-ready': 'parse',
    'job-translate-failed': 'translate',
    'job-translate-queued': 'translate',
  })
  // progress 只算解析（缺 kind 的老记录按解析算），翻译那两条一条都不进
  // 🔴 启动恢复会把排队中的翻译任务接手（T12），而它的结算**故意不被 await** —— 否则一条长
  // 任务就能把 /state 挂住十几分钟。所以这里等它落终态再断言，不能读即时值。
  const drained = Date.now() + 5000
  while (body.translationQueue.pending + body.queue.pending > 0 && Date.now() < drained) {
    await new Promise(resolve => setTimeout(resolve, 20))
    body = await (await routes.get(`${API_BASE}/state`).fetch(new Request(`http://dsh.internal${API_BASE}/state?sessionId=session-1`, { headers: { host: '127.0.0.1:3080' } }))).json()
  }
  assert.deepEqual(body.progress, { total: 3, finished: 1, running: 0, pending: 0, blocked: 2, percent: 33 })
  // translationProgress 只算本会话的翻译任务：别的会话那条不算
  // 两条翻译任务都被启动恢复接手后落 failed（文档不在），所以 pending 归零、blocked 变 2。
  assert.deepEqual(body.translationProgress, { total: 2, finished: 0, running: 0, pending: 0, blocked: 2, percent: 0 })
  // queue 是全机解析口径；translationQueue 是全机翻译口径（别的会话那条要算进来）
  assert.deepEqual(body.queue, { pending: 0, running: 0 })
  assert.deepEqual(body.translationQueue, { pending: 0, running: 0 })
  // 不变量换成「两类任务一条都没被算进对方那一组」：会话内 3 条 parse + 2 条 translate，
  // 两个 total 相加必须正好是 5。原断言（两个 pending 相加）在两侧都排空后已经没有信息量。
  assert.equal(body.progress.total + body.translationProgress.total, 5)
})

