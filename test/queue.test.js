import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import test from 'node:test'

import { hashFile } from '../lib/documents.js'
import { DEFAULT_PARSE_CONCURRENCY, DEFAULT_SUBMISSIONS_PER_MINUTE, isRateLimitError, SubmissionLimiter } from '../lib/resolver.js'
import { PaperRepository, jobKindOf } from '../lib/storage.js'
import { addPdfThroughForm, createReactStub, loadClient, makeResolver, mountPaperPanel, stubClientFetch, tempRoot } from './helpers.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`超时等待：${what}`)
    await wait(10)
  }
}

async function makeRepository(root) {
  return new PaperRepository(join(root, 'runtime'))
}

async function writePdf(root, name) {
  const path = join(root, name)
  await writeFile(path, `%PDF-1.7 ${name}`)
  return path
}

test('parse workers run in parallel up to the configured limit and drain through resolver.queue', async t => {
  const root = tempRoot(t, 'dsh-paper-queue-')
  const repository = await makeRepository(root)
  const gates = []
  const parsed = []
  let inFlight = 0
  let peak = 0
  const resolver = makeResolver(repository, async call => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    parsed.push(call.arguments.file_sources[0])
    await new Promise(resolve => gates.push(resolve))
    inFlight -= 1
    return { content: [{ type: 'text', text: '# Parallel\n' }] }
  }, { maxConcurrent: 3 })

  const paths = []
  for (let index = 0; index < 5; index += 1) paths.push(await writePdf(root, `paper-${index}.pdf`))
  const jobs = []
  for (const path of paths) jobs.push((await resolver.add(path, 'session-1')).job)

  // 并发位是硬上限:队列里有五条,但同时只允许三个真的在跑。
  await waitFor(() => inFlight === 3, '三个解析同时进行')
  await wait(50)
  assert.equal(peak, 3)
  assert.equal(inFlight, 3)
  const parked = await repository.snapshot()
  const running = Object.values(parked.jobs).filter(job => job.status === 'running').map(job => job.id).sort()
  assert.deepEqual(running, jobs.slice(0, 3).map(job => job.id).sort())
  // 先入先出:剩下两个任务按入队顺序等在队列里,不插队。
  assert.deepEqual([...resolver.pending], [jobs[3].id, jobs[4].id])

  const pump = setInterval(() => {
    while (gates.length > 0) gates.shift()()
  }, 5)
  try {
    await resolver.queue
  } finally {
    clearInterval(pump)
  }

  assert.equal(peak, 3)
  // D128：解析 worker 收到的是 runtime 里那份 PDF 副本（入库时复制），不是用户原路径。
  const libraryRoot = join(root, 'runtime', 'library')
  assert.deepEqual([...parsed].map(path => path.startsWith(libraryRoot)), [true, true, true, true, true],
    `解析只该读 runtime 副本，实际：${[...parsed].join(', ')}`)
  assert.deepEqual([...parsed].map(path => basename(path)).sort(),
    paths.map(path => basename(path)).sort(), '副本沿用原文件名作主名')
  const settled = await repository.snapshot()
  for (const job of jobs) assert.equal(settled.jobs[job.id].status, 'ready')
  assert.equal(Object.keys(settled.documents).length, 5)
  assert.deepEqual([...resolver.pending], [])
  assert.equal(resolver.active, 0)
})

test('a job waiting for a MinerU submission slot has no attempt record yet', async t => {
  const root = tempRoot(t, 'dsh-paper-throttle-')
  const repository = await makeRepository(root)
  const releases = []
  let releaseSecond = null
  const limiter = {
    acquired: 0,
    async acquire() {
      this.acquired += 1
      if (this.acquired >= 2) await new Promise(resolve => { releaseSecond = resolve })
    },
  }
  const resolver = makeResolver(repository, async () => {
    await new Promise(resolve => releases.push(resolve))
    return { content: [{ type: 'text', text: '# Gated\n' }] }
  }, { maxConcurrent: 4, limiter })

  const first = (await resolver.add(await writePdf(root, 'a.pdf'), 'session-1')).job
  const second = (await resolver.add(await writePdf(root, 'b.pdf'), 'session-1')).job

  await waitFor(() => releaseSecond !== null, '第二个任务在提交额度闸门处排队')
  const parked = (await repository.snapshot()).jobs
  assert.equal(parked[second.id].status, 'running')
  // 额度是提交前才取的:等待期间没有 attempt,宿主此刻退出会被恢复成可自动重排的 queued。
  assert.equal(parked[second.id].attempts, undefined)

  // 放行第一个调用的远端返回,再放行第二个任务的提交额度;此后每次远端调用都由泵放行,
  // 否则第二个任务的第一个远端调用会一直挂在测试里(池永远不排空)。
  const pump = setInterval(() => {
    while (releases.length > 0) releases.shift()()
  }, 5)
  try {
    releases.splice(0).forEach(resolve => resolve())
    releaseSecond()
    await resolver.queue
  } finally {
    clearInterval(pump)
  }
  const settled = (await repository.snapshot()).jobs
  assert.equal(settled[first.id].status, 'ready')
  assert.equal(settled[second.id].status, 'ready')
  assert.equal(settled[second.id].attempts.length, 1)
  assert.equal(limiter.acquired, 2)
})

test('submission limiter holds the window quota and the defaults stay inside the MinerU policy', async () => {
  // MinerU 提交接口 50 文件/分钟:默认值必须留在配额之内(留出余量)。
  assert.ok(DEFAULT_SUBMISSIONS_PER_MINUTE > 0 && DEFAULT_SUBMISSIONS_PER_MINUTE <= 50)
  assert.ok(DEFAULT_PARSE_CONCURRENCY >= 2)

  const limiter = new SubmissionLimiter(2, 60)
  const started = Date.now()
  await limiter.acquire()
  await limiter.acquire()
  let thirdSettled = false
  const third = limiter.acquire()
  void third.then(() => { thirdSettled = true })
  await wait(20)
  assert.equal(thirdSettled, false, '第三次提交必须等窗口腾出额度')
  await third
  assert.ok(Date.now() - started >= 55, '第三次提交发生在第一个额度滑出窗口之后')
})

test('penalize holds every submission through a cooldown even when the window has quota', async () => {
  const limiter = new SubmissionLimiter(10, 60)
  limiter.penalize(80)
  const started = Date.now()
  await limiter.acquire()
  assert.ok(Date.now() - started >= 70, '冷却未过时窗口内有余量也不放行')
  // 冷却截止只顺延不叠加:冷却期间再撞一次,新截止取较大者。
  limiter.penalize(80)
  limiter.penalize(80)
  await limiter.acquire()
  assert.ok(Date.now() - started >= 140, '重复 penalize 把冷却顺延了一次')
  assert.ok(Date.now() - started < 400, '顺延不是叠加,总等待接近两段冷却而非四段')
})

test('isRateLimitError matches only genuine rate-limit shapes', async () => {
  assert.equal(isRateLimitError(new Error("Client error '429 Too Many Requests'")), true)
  assert.equal(isRateLimitError(new Error('[-60018] 每日解析量超限')), true)
  assert.equal(isRateLimitError(new Error('请求过于频繁，请稍后再试')), true)
  assert.equal(isRateLimitError(new Error('远端拒绝')), false, '测试桩常用文案不得命中')
  assert.equal(isRateLimitError(new Error('远端 500')), false)
  assert.equal(isRateLimitError(new Error('调用超时')), false)
  assert.equal(isRateLimitError(new Error('MinerU 未配置')), false)
})

test('a failed parse does not stall the pool and every submission takes its own slot', async t => {
  const root = tempRoot(t, 'dsh-paper-queue-fail-')
  const repository = await makeRepository(root)
  const limiter = { acquired: 0, async acquire() { this.acquired += 1 } }
  const resolver = makeResolver(repository, async call => {
    if (String(call.arguments.file_sources[0]).endsWith('bad.pdf')) throw new Error('远端拒绝')
    return { content: [{ type: 'text', text: '# Fine\n' }] }
  }, { maxConcurrent: 2, limiter })

  const bad = (await resolver.add(await writePdf(root, 'bad.pdf'), 'session-1')).job
  const good = (await resolver.add(await writePdf(root, 'good.pdf'), 'session-1')).job
  await resolver.queue

  const jobs = (await repository.snapshot()).jobs
  assert.equal(jobs[bad.id].status, 'failed')
  assert.equal(jobs[good.id].status, 'ready')
  // VLM 与 pipeline 各算一次提交:失败任务占两次,成功任务占一次。
  // (两次提交本身就说明 VLM→pipeline 的回退链走通了,错误文本由 core.test.js 把守。)
  assert.equal(limiter.acquired, 3)
})

// T8e：侧栏按 kind 分流。解析与翻译的任务卡片共用同一套 status 文案，合在一张列表里就会
// 让翻译任务被解析的"全部重试"顺手重排（那条解析路径不认识翻译记录），所以两组必须分开。
test('the sidebar splits parse and translate job cards and keeps a missing kind as parse', () => {
  const { client } = loadClient()
  const { visibleLists, jobKindOf, jobKindLabel, translationActions } = client
  // 缺 kind 是用户磁盘上的真实旧记录：读作解析，绝不能当异常或归到翻译那组
  assert.equal(jobKindOf({ id: 'legacy', status: 'queued' }), 'parse')
  assert.equal(jobKindOf({ id: 't', kind: 'translate' }), 'translate')
  assert.equal(jobKindOf({ id: 'p', kind: 'parse' }), 'parse')
  for (const value of [null, undefined, 'x', { kind: null }, { kind: 'weird' }]) assert.equal(jobKindOf(value), 'parse')
  assert.equal(jobKindLabel({ id: 'legacy' }), '解析')
  assert.equal(jobKindLabel({ id: 't', kind: 'translate' }), '翻译')

  const documents = [{ id: 'a', pdfName: 'Transformer.pdf' }]
  const jobs = [
    { id: 'parse-queued', status: 'queued', pdfName: '解析排队.pdf' },
    { id: 'legacy-run', status: 'running', pdfName: '老记录.pdf' },
    { id: 'parse-ready', status: 'ready', pdfName: '解析完成.pdf' },
    { id: 'translate-queued', kind: 'translate', status: 'queued', pdfName: '翻译排队.pdf' },
    { id: 'translate-failed', kind: 'translate', status: 'failed', pdfName: '翻译失败.pdf' },
    { id: 'translate-ready', kind: 'translate', status: 'ready', pdfName: '翻译完成.pdf' },
  ]
  const all = visibleLists({ documents, jobs }, '')
  // ready 一条都不进卡片列表；解析那组含缺 kind 的老记录，翻译那组只含显式的 translate
  assert.deepEqual([...all.documents].map(item => item.id), ['a'])
  assert.deepEqual([...all.jobs].map(job => job.id), ['parse-queued', 'legacy-run'])
  assert.deepEqual([...all.translationJobs].map(job => job.id), ['translate-queued', 'translate-failed'])
  // total 只数未完结的任务(1 篇论文 + 4 条 queued/running/failed):ready 的不进列表,
  // 所以两组卡片加不出这个数。matched 与 total 相等是因为查询为空。
  assert.deepEqual([all.jobs.length, all.translationJobs.length, all.matched, all.total], [2, 2, 5, 5])

  // 两组共用同一个搜索口径：命中翻译任务时解析那组必须为空，反之亦然
  const translated = visibleLists({ documents, jobs }, '翻译排队')
  assert.deepEqual([...translated.jobs], [])
  assert.deepEqual([...translated.translationJobs].map(job => job.id), ['translate-queued'])
  assert.deepEqual([translated.matched, translated.total], [1, 5])
  const parsed = visibleLists({ documents, jobs }, '老记录')
  assert.deepEqual([...parsed.jobs].map(job => job.id), ['legacy-run'])
  assert.deepEqual([...parsed.translationJobs], [])
  // 两组各自截断，8 条上限不会让一组的溢出吃掉另一组的名额
  const many = Array.from({ length: 10 }, (_, index) => ({ id: `p-${index}`, status: 'queued', pdfName: `解析 ${index}` }))
    .concat(Array.from({ length: 10 }, (_, index) => ({ id: `t-${index}`, kind: 'translate', status: 'queued', pdfName: `翻译 ${index}` })))
  const capped = visibleLists({ jobs: many }, '')
  assert.deepEqual([capped.jobs.length, capped.translationJobs.length, capped.total], [8, 8, 20])
  // 没有翻译任务时新字段是空数组而不是 undefined：面板直接 map 它
  assert.deepEqual(visibleLists({ documents, jobs: jobs.filter(job => job.kind !== 'translate') }, '').translationJobs, [])
  assert.deepEqual(visibleLists(undefined, 'x').translationJobs, [])
})

test('resolver.queue resolves immediately when the pool is idle', async t => {
  const root = tempRoot(t, 'dsh-paper-queue-idle-')
  const resolver = makeResolver(await makeRepository(root), async () => ({ content: [{ type: 'text', text: '# Idle\n' }] }))
  assert.equal(resolver.maxConcurrent, DEFAULT_PARSE_CONCURRENCY)
  let settled = false
  void resolver.queue.then(() => { settled = true })
  await wait(10)
  assert.equal(settled, true)
})

// T8e：面板渲染。翻译任务画成卡片、但不给解析的重试按钮（翻译重试在 T12 接翻译队列），
// 两类任务的角标把"排队中/失败"到底是哪条队列说清楚；"全部重试"只数解析那一类。
test('the panel renders translate job cards without a parse retry button', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const snapshot = {
    documents: [],
    jobs: [
      { id: 'parse-failed', status: 'failed', pdfName: '解析失败.pdf', error: 'MinerU 返回错误' },
      { id: 'translate-failed', kind: 'translate', status: 'failed', pdfName: '翻译失败.pdf', error: '翻译模型返回错误' },
      { id: 'translate-queued', kind: 'translate', status: 'queued', pdfName: '翻译排队.pdf', error: '' },
    ],
    selection: { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] },
    progress: { total: 1, finished: 0, running: 0, pending: 0, blocked: 1, percent: 0 },
    translationProgress: { total: 2, finished: 0, running: 0, pending: 1, blocked: 1, percent: 0 },
    queue: { pending: 0, running: 0 },
    translationQueue: { pending: 1, running: 0 },
    mineru: { configured: true },
  }
  stubClientFetch(t, { '/add': () => ({}), '/state': () => snapshot })
  const { render } = mountPaperPanel(client, React, { sessionId: 'session-queue' })
  await addPdfThroughForm(render, 'C:\p\seed.pdf')
  const tree = render()
  const main = tree.children.find(child => child?.props?.className === 'paper-scroll')
  const jobCards = main.children.filter(Boolean).filter(child => child.props?.['data-job-kind'])
  assert.deepEqual(jobCards.map(card => card.props['data-job-kind']), ['parse', 'translate', 'translate'])
  const statusOf = card => String(card.children[0].children[1].children.join(''))
  const kindOfCard = id => jobCards.find(card => card.props.key === id)
  // 角标:两类任务共用一套 status 文案,不标出来分不清哪条队列
  assert.equal(statusOf(kindOfCard('parse-failed')), '解析 · failed')
  assert.equal(statusOf(kindOfCard('translate-failed')), '翻译 · failed')
  assert.equal(statusOf(kindOfCard('translate-queued')), '翻译 · queued')
  // 解析任务的按钮是 article 的直接子节点;翻译任务的按钮包在 paper-actions 里,要下潜一层。
  // (包装里的 && 会对没有的动作留下 false,先 filter 掉。)
  const buttonsOf = card => {
    const wrapper = card.children[1]
    return Array.isArray(wrapper?.children) ? wrapper.children.filter(Boolean) : []
  }
  assert.deepEqual(kindOfCard('parse-failed').children.slice(1).map(button => button.children[0]), ['↻ 重新解析'])
  // failed 的翻译:补译未完成的块(走增量,不为已译好的内容再付费)
  assert.deepEqual(buttonsOf(kindOfCard('translate-failed')).map(button => button.children[0]), ['翻译', '补译未完成的块'])
  // queued 的翻译:暂停与取消。取消是两段式确认,未点亮时文案是「取消」而不是「确认取消」
  assert.deepEqual(buttonsOf(kindOfCard('translate-queued')).map(button => button.children[0]), ['暂停', '取消'])
  // 任务区把两类任务合在一行里说(D70):解析待重试与翻译进行中各自报数,"全部重试"仍只对解析生效。
  const bulk = main.children.filter(Boolean).find(child => child.props?.className === 'paper-bulk')
  assert.equal(String(bulk.children[0].children[0]), '解析待重试 1 · 翻译进行中 1')
  assert.deepEqual(taskButtons(bulk), ['全部重试', '暂停翻译', '取消翻译'])
})

// 只取任务区里的按钮（跳过 <span> 文本节点 —— 它是 children[0]，filter(Boolean) 滤不掉）。
const taskButtons = bulk => bulk.children.filter(child => child?.type === 'button').map(button => button.children[0])

// D70：全局刹车的显示条件。没有翻译任务时不出暂停/取消，避免给一个点了没反应的按钮。
test('the task bar hides translation brakes when no translation is live', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const snapshot = {
    documents: [],
    jobs: [
      { id: 'parse-failed', status: 'failed', pdfName: '解析失败.pdf', error: 'MinerU 返回错误' },
      { id: 'translate-ready', kind: 'translate', status: 'ready', pdfName: '翻译完成.pdf' },
    ],
    selection: { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] },
    progress: { total: 1, finished: 0, running: 0, pending: 0, blocked: 1, percent: 0 },
    translationProgress: { total: 1, finished: 1, running: 0, pending: 0, blocked: 0, percent: 100 },
    queue: { pending: 0, running: 0 },
    translationQueue: { pending: 0, running: 0 },
    translationPaused: false,
    mineru: { configured: true },
  }
  stubClientFetch(t, { '/add': () => ({}), '/state': () => snapshot })
  const { render } = mountPaperPanel(client, React, { sessionId: 'session-brake' })
  await addPdfThroughForm(render, 'C:\p\seed.pdf')
  const main = render().children.find(child => child?.props?.className === 'paper-scroll')
  const bulk = main.children.filter(Boolean).find(child => child.props?.className === 'paper-bulk')
  // 只剩解析待重试:任务区仍然出现(全部重试要有地方放),但不该有暂停/取消翻译。
  assert.equal(String(bulk.children[0].children[0]), '解析待重试 1')
  assert.deepEqual(taskButtons(bulk), ['全部重试'])
})

// D70：暂停态的文案要把"在飞收尾"与"等待继续"分开 —— 只报"收尾中"会把没开始跑的也说成在收尾。
test('the task bar separates finishing from waiting while translations are paused', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const snapshot = {
    documents: [],
    jobs: [{ id: 'translate-queued', kind: 'translate', status: 'queued', pdfName: '翻译排队.pdf' }],
    selection: { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] },
    progress: { total: 0, finished: 0, running: 0, pending: 0, blocked: 0, percent: 0 },
    translationProgress: { total: 1, finished: 0, running: 0, pending: 1, blocked: 0, percent: 0 },
    queue: { pending: 0, running: 0 },
    translationQueue: { pending: 1, running: 0 },
    translationPaused: true,
    mineru: { configured: true },
  }
  stubClientFetch(t, { '/add': () => ({}), '/state': () => snapshot })
  const { render } = mountPaperPanel(client, React, { sessionId: 'session-paused' })
  await addPdfThroughForm(render, 'C:\p\seed.pdf')
  const main = render().children.find(child => child?.props?.className === 'paper-scroll')
  const bulk = main.children.filter(Boolean).find(child => child.props?.className === 'paper-bulk')
  // 只有等待中的批次：说"收尾中"是错的，一个都没在飞。
  assert.equal(String(bulk.children[0].children[0]), '翻译已暂停（1 个等待）')
  assert.deepEqual(taskButtons(bulk), ['继续翻译', '取消翻译'])
})

// D70：暂停时同时有在飞与等待，两者都要报 —— 处置不同（在飞的自己跑完，等待的要等继续）。
test('the task bar reports both finishing and waiting while paused', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const snapshot = {
    documents: [],
    jobs: [{ id: 'translate-queued', kind: 'translate', status: 'queued', pdfName: '翻译排队.pdf' }],
    selection: { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] },
    progress: { total: 0, finished: 0, running: 0, pending: 0, blocked: 0, percent: 0 },
    translationProgress: { total: 1, finished: 0, running: 0, pending: 1, blocked: 0, percent: 0 },
    queue: { pending: 0, running: 0 },
    translationQueue: { pending: 2, running: 3 },
    translationPaused: true,
    mineru: { configured: true },
  }
  stubClientFetch(t, { '/add': () => ({}), '/state': () => snapshot })
  const { render } = mountPaperPanel(client, React, { sessionId: 'session-mixed' })
  await addPdfThroughForm(render, 'C:\p\seed.pdf')
  const main = render().children.find(child => child?.props?.className === 'paper-scroll')
  const bulk = main.children.filter(Boolean).find(child => child.props?.className === 'paper-bulk')
  assert.equal(String(bulk.children[0].children[0]), '翻译已暂停（3 个收尾中 · 2 个等待）')
  assert.deepEqual(taskButtons(bulk), ['继续翻译', '取消翻译'])
})

// T12：翻译任务的按钮按 status 分流。不认识的 status 一律不给按钮 —— 宁可少一个入口,
// 也不给一个点了会 500 的按钮。
test('translationActions：按 status 给出这套任务当前能做的动作', () => {
  const { translationActions } = loadClient().client
  const cases = [
    ['queued', ['pause', 'cancel']],
    ['running', ['pause', 'cancel']],
    ['failed', ['translate', 'retryFailed']],
    ['interrupted', ['translate', 'retryFailed']],
    ['ready', ['translateAll']],
    // 不认识的 status 与解析任务都不给按钮
    ['weird', []],
    [undefined, []],
    [null, []],
  ]
  for (const [status, expected] of cases) {
    assert.deepEqual(translationActions({ id: 't', kind: 'translate', status }), expected, `status=${status}`)
  }
  // 解析任务（含缺 kind 的老记录）永远拿不到翻译按钮
  assert.deepEqual(translationActions({ id: 'p', status: 'queued' }), [])
  assert.deepEqual(translationActions({ id: 'p', kind: 'parse', status: 'ready' }), [])
})

test('translationActions：异常入参一律返回空数组，不抛错', () => {
  const { translationActions } = loadClient().client
  for (const value of [null, undefined, 'x', 42, {}, { kind: 'translate' }, { kind: 'translate', status: 42 }]) {
    assert.deepEqual(translationActions(value), [], `value=${JSON.stringify(value)}`)
  }
})

// 🔴 D157 回归：单篇「取消」按钮点下去**必须真的把请求发出去**。
//
// 曾经的 bug：渲染侧用 job.id 判确认态，而写入侧（cancelTranslation(documentId)）用 documentId
// 做键 —— 两个键永远对不上，于是第一下只把 armed 置上却不变文案，第二下又落回同一分支。
// 用户看到的就是「点击取消翻译后没有反应」，请求从头到尾没发过。
test('单篇取消：第一下进入确认态，第二下真的发 POST /translate-cancel', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const documentId = 'doc-cancel-1'
  const snapshot = {
    documents: [],
    // 🔴 job.id 与 documentId **刻意不同**：这个 bug 只在两者不相等时暴露。
    jobs: [{ id: 'job-abc', kind: 'translate', documentId, status: 'queued', pdfName: '取消我.pdf', error: '' }],
    selection: { documentIds: [], desired: [], delivered: [], deliveredUnavailable: [] },
    progress: { total: 0, finished: 0, running: 0, pending: 0, blocked: 0, percent: 0 },
    translationProgress: { total: 1, finished: 0, running: 0, pending: 1, blocked: 0, percent: 0 },
    queue: { pending: 0, running: 0 },
    translationQueue: { pending: 1, running: 0 },
    translationPaused: false,
    mineru: { configured: true },
  }
  const calls = stubClientFetch(t, {
    '/add': () => ({}),
    '/state': () => snapshot,
    '/translate-cancel': () => ({ state: null }),
  })
  const { render } = mountPaperPanel(client, React, { sessionId: 'session-cancel' })
  await addPdfThroughForm(render, 'C:\\p\\seed.pdf')
  const card = () => render().children
    .find(child => child?.props?.className === 'paper-scroll')
    .children.filter(Boolean)
    .find(child => child.props?.['data-job-kind'] === 'translate')
  const cancelButton = () => card().children[1].children.filter(Boolean)
    .find(button => button.children[0] === '取消' || button.children[0] === '确认取消')

  assert.equal(cancelButton().children[0], '取消', '未确认时是「取消」')
  cancelButton().props.onClick()
  // 一下之后必须变成确认态 —— 文案不变就说明两个键对不上（这就是原 bug）。
  assert.equal(cancelButton().children[0], '确认取消', '第一下进入确认态')
  assert.equal(calls.filter(call => call.path === '/translate-cancel').length, 0, '确认之前不发请求')

  cancelButton().props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  const cancel = calls.find(call => call.path === '/translate-cancel')
  assert.ok(cancel, '第二下必须真的发出取消请求')
  assert.equal(cancel.body.documentId, documentId, '按 documentId 取消这一篇')
  assert.equal(cancel.body.sessionId, 'session-cancel')
})
test('同一条任务不会被两个 worker 各跑一遍：已是 running 的那条直接退出', async t => {
  const root = tempRoot(t, 'dsh-paper-claim-running-')
  const repository = await makeRepository(root)
  const pdfPath = await writePdf(root, 'claim.pdf')
  const submits = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const parse = async ({ outputDir }) => {
    submits.push(outputDir)
    await gate
    const path = join(outputDir, 'full.md')
    await writeFile(path, '# Claimed\n')
    return { extract_path: path }
  }
  const owner = makeResolver(repository, null, { sdkParse: parse })
  const { job } = await owner.add(pdfPath, 'session-1')
  await waitFor(() => submits.length === 1, '第一个 worker 已经提交')
  // 🔴 另一个宿主（与它共用同一份 runtime 状态）拿到同一个任务 id 再领一次。
  // 旧实现里 `job` 是状态对象的**引用**：锁内因为「已经 running」而跳过状态更新，
  // 锁外那句 `job.status !== 'running'` 读到的却是自己刚写进去的值 —— 守卫永远为真，
  // 于是两边都去提交 MinerU（实测同一条任务产生 4 次提交，重复计费且并发覆盖产物）。
  const other = makeResolver(repository, null, { sdkParse: parse })
  await other.process(job.id)
  assert.equal(submits.length, 1, '第二个 worker 不得再提交一次')
  const attempts = (await repository.snapshot()).jobs[job.id].attempts ?? []
  assert.equal(attempts.length, 1, '也不得再记一次尝试')
  release()
  await owner.queue
})

test('两个宿主同时抢同一条 queued 任务时，只有一方提交给 MinerU', async t => {
  const root = tempRoot(t, 'dsh-paper-claim-race-')
  const runtime = join(root, 'runtime')
  const pdfPath = await writePdf(root, 'race.pdf')
  const hash = await hashFile(pdfPath)
  // 两个**独立的**仓库实例：这才是「两个宿主共用一份 runtime」的形状（.state.lock 才是锁）。
  const repositoryOfA = new PaperRepository(runtime)
  const repositoryOfB = new PaperRepository(runtime)
  const submits = []
  const parse = async ({ outputDir }) => {
    submits.push(outputDir)
    const path = join(outputDir, 'full.md')
    await writeFile(path, '# Race\n')
    return { extract_path: path }
  }
  const a = makeResolver(repositoryOfA, null, { sdkParse: parse })
  const b = makeResolver(repositoryOfB, null, { sdkParse: parse })
  const job = await a.createJob({ hash, path: pdfPath, name: 'race.pdf' }, 'session-1', 'queued', '')
  await Promise.all([a.process(job.id), b.process(job.id)])
  assert.equal(submits.length, 1, '同一条任务只允许一次远端提交')
  const stored = (await repositoryOfA.snapshot()).jobs[job.id]
  assert.equal(stored.attempts.length, 1, '尝试记录也只有一条')
  assert.equal(submits[0], join(runtime, 'documents', hash, job.id, 'vlm'), '提交给了那次领取成功的一方')
})

test('jobMetaText：有任务编号时露出来，翻译卡不显示编号', () => {
  const { client } = loadClient()
  const { jobMetaText } = client
  // 正常在跑：给默认文案
  assert.equal(jobMetaText({ id: 'p', status: 'queued' }), '后台处理中')
  assert.equal(jobMetaText({ id: 't', kind: 'translate', status: 'queued' }), '后台翻译中')
  // 有空编号：与没有一样，不留下孤零零的分隔符
  assert.equal(jobMetaText({ id: 'p', status: 'queued', taskId: '' }), '后台处理中')
  assert.equal(jobMetaText({ id: 'p', status: 'queued', taskId: null }), '后台处理中')
  // 有编号：跟在文案后面
  assert.equal(jobMetaText({ id: 'p', status: 'queued', taskId: 'task-9' }), '后台处理中 · 编号 task-9')
  // 失败优先说原因，编号照样带上
  assert.equal(jobMetaText({ id: 'p', status: 'failed', error: 'MinerU 超时', taskId: 'task-9' }), 'MinerU 超时 · 编号 task-9')
  // 翻译任务不进任务清单，即使带了个编号也不显示
  assert.equal(jobMetaText({ id: 't', kind: 'translate', status: 'queued', taskId: 'task-9' }), '后台翻译中')
  // 空对象不能抛
  assert.equal(jobMetaText(undefined), '后台处理中')
  assert.equal(jobMetaText({}), '后台处理中')
})

