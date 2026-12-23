import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'

import { splitBlocks } from '../lib/blocks.js'
import { sourceHashOf } from '../lib/translate.js'
import { hashFile } from '../lib/documents.js'
import { API_BASE, apply } from '../lib/index.js'
import { itemPathOf } from '../lib/library.js'
import { usagePathOf } from '../lib/usage.js'
import { PaperRepository } from '../lib/storage.js'
import { libraryAssetsDir, stemOf, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/**
 * `replaceStateFile` 撞上 EPERM/EBUSY/EACCES 时的退避重试总预算：20+40+…+200 ms ≈ 1.1s（10 次）。
 * F30 的用例靠它划出「故障注入必须持续多久」，等不够就会与那次重试赛跑。
 */
const REPLACE_RETRY_BUDGET_MS = 1500

/** 解析任务的终态。等到这里才算 worker 写完盘（见 addReady 的说明）。 */
const TERMINAL_JOB_STATUSES = ['ready', 'failed', 'interrupted']

/** 文件在不在。 */
const exists = async path => access(path).then(() => true, () => false)

/**
 * Host double for the two reader-facing routes.
 *
 * 🔴 `runtimeDir` 必须指向本次的临时目录：不设它就落回 `~/.dsh/runtime/dsh-paper`，
 * 用例会往用户真实的 state.json 里写论文与任务记录（实测踩过）。
 *
 * 其余 `config` 原样进 `apply`，所以用例注入一个会炸的 translateHost 时，
 * 自动翻译那一步看到的正是那份配置的含义。
 */
function host(root, config = {}) {
  const routes = new Map()
  const tools = new Map()
  const warnings = []
  apply({
    logger: { info() {}, warn: message => warnings.push(String(message)), error: message => warnings.push(String(message)) },
    get() { return undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register(tool) { tools.set(tool.name, tool) } } })
    },
  }, {
    runtimeDir: join(root, 'runtime'),
    // 解析走注入的 sdkParse 桩（不碰真 uvx）；mineru key 让 sdkConfig 非空，worker 才进得了桩。
    // 产物形状按 PDF 名取：config.stubByPdfName[<文件名>] 覆盖 config.stubMarkdown / stubContentList 的默认值。
    sdkParse: async ({ pdfPath, outputDir }) => {
      await mkdir(outputDir, { recursive: true })
      const override = config.stubByPdfName?.[basename(pdfPath)] ?? {}
      const markdown = override.markdown ?? config.stubMarkdown ?? '# Introduction\nBody\n'
      const contentList = override.contentList ?? config.stubContentList
      const markdownPath = join(outputDir, 'full.md')
      await writeFile(markdownPath, markdown)
      const result = { extract_path: markdownPath }
      if (Array.isArray(contentList)) {
        const contentPath = join(outputDir, 'paper_content_list.json')
        await writeFile(contentPath, JSON.stringify(contentList))
        result.content_list_path = contentPath
      }
      return result
    },
    // 🔴 D156 起解析成功会自动改名，而改名会去读 PDF 的 Info dict —— 那要 spawn 真 uvx。
    // 测试必须把这一层也换成替身：否则每个用例都会起子进程（慢），
    // 而且 fixture 的 pdfName 会被改成别的东西（断言 'plain.pdf' 之类的用例直接红）。
    // 默认返回空元数据 = 不改名，与「这三篇没有可用标题」的真实降级路径一致。
    readPdfMetadata: async () => ({ title: '', author: '', created: '', available: true }),
    ...config,
  })
  // Routes are registered by exact path, so the query string stays out of the lookup.
  const call = (method, path, body) => routes.get(`${API_BASE}${path.split('?')[0]}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }))
  // 每个用例结尾都该调它：一次结算要写两遍盘（终态 + compact），只等终态会在第二遍飞行中结束，
  // 随后 tempRoot 删目录 → 迟到的 rename 变成 unhandledRejection，整文件随机红。
  const quiet = () => waitForQuietRuntime(join(root, 'runtime'))
  return { call, tools, warnings, quiet }
}

/** Poll instead of sleeping a fixed amount: the enqueue path crosses several file reads. */
/**
 * 轮询直到条件成立（真实时间，最多 15s）。
 *
 * 🔴 倒退一档的 `setImmediate` 空转在这里是不够的：解析 / 翻译 worker 在等并发槽或等一次
 * 写盘，事件循环空转推不动它 —— 之前的固定 tick 数只是碰运气，跑几十轮就会红一次。
 */
async function waitFor(condition, label) {
  const deadline = Date.now() + 15000
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`waitFor: ${label} 未在 15s 内达成`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** 造一篇真 PDF 并把 mineru key 写进 runtime（sdkConfig 非空的前提）。 */
async function seedPaper(root, { pdfName = 'paper.pdf', pdfBytes = '%PDF-1.7 reader bytes', contentList } = {}) {
  const pdf = join(root, pdfName)
  await writeFile(pdf, pdfBytes)
  const documentId = await hashFile(pdf)
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const stem = pdfName.replace(/\.pdf$/i, '') || 'document'
  const assetsDir = join(root, 'runtime', 'library', documentId)
  let contentPath
  if (Array.isArray(contentList)) {
    await mkdir(assetsDir, { recursive: true })
    contentPath = join(assetsDir, `${stem}.content.json`)
    await writeFile(contentPath, `${JSON.stringify(contentList)}\n`)
  }
  return { pdf, documentId, assetsDir, contentPath, stem }
}

/**
 * D127：首次 /add 是异步解析。add → 等这篇**真正落定** → 再 add 命中复用，拿到 {document}。
 *
 * 🔴 **必须等到任务终态，不能只等文档记录出现**。文档记录是解析 worker 在 publish 时写的，
 * 而 worker 之后还要写一次 state 并 compact；只等前者就往下走、用例随即结束时，`tempRoot` 的
 * 清理会先把临时目录删掉，那次迟到的写盘就变成一个 unhandledRejection —— 表现为**随机红**。
 * 同类教训在本文件末尾那条 D73 用例里已经记过一次，这里是同一根因的第二处入口。
 */
async function addReady(call, pdf, sessionId = 'session-1') {
  const documentId = await hashFile(pdf)
  await call('POST', '/add', { path: pdf, sessionId })
  await waitFor(async () => {
    const state = await (await call('GET', `/state?sessionId=${sessionId}`)).json()
    if (!state.documents.some(document => document.id === documentId)) return false
    // 这篇的解析任务必须已经终态：running/queued 时 worker 还没写完盘。
    const parseJobs = state.jobs.filter(job => job.documentId === documentId && (job.kind ?? 'parse') === 'parse')
    return parseJobs.length > 0 && parseJobs.every(job => TERMINAL_JOB_STATUSES.includes(job.status))
  }, '论文解析落定')
  const result = await (await call('POST', '/add', { path: pdf, sessionId })).json()
  if (!result.document) throw new Error(`addReady: 复用未命中，返回 ${Object.keys(result)}`)
  return result.document
}

/** 造一篇「已入库」的论文：runtime library/<hash>/ 有资产 + sidecar 记录（D127 复用链认的形状）。 */
async function seedPublished(root, { pdfName = 'paper.pdf', pdfBytes = '%PDF-1.7 reader bytes', markdown = '# Introduction\nBody\n', contentList } = {}) {
  const pdf = join(root, pdfName)
  await writeFile(pdf, pdfBytes)
  const documentId = await hashFile(pdf)
  const stem = pdfName.replace(/\.pdf$/i, '') || 'document'
  const assetsDir = join(root, 'runtime', 'library', documentId)
  await mkdir(assetsDir, { recursive: true })
  await writeFile(join(assetsDir, `${stem}.md`), markdown)
  await writeFile(join(assetsDir, `${stem}.outline.md`), '- outline\n')
  let contentPath
  if (Array.isArray(contentList)) {
    contentPath = join(assetsDir, `${stem}.content.json`)
    await writeFile(contentPath, `${JSON.stringify(contentList)}\n`)
  }
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const artifact = {
    kind: 'sidecar', base: 'pdf-directory',
    markdownPath: `${stem}.md`, outlinePath: `${stem}.outline.md`, manifestPath: `${stem}.dsh-paper.json`,
    ...(contentPath ? { contentPath: `${stem}.content.json` } : {}),
  }
  return { pdf, documentId, assetsDir, contentPath, artifact, stem }
}

/** A MinerU content_list wide enough to exercise every per-kind field splitBlocks can emit. */
const CONTENT_LIST = [
  { type: 'text', text: 'Abstract', text_level: 1, page_idx: 0, bbox: [0, 0, 100, 20] },
  { type: 'text', text: 'We study the thing.', page_idx: 0, bbox: [0, 30, 100, 60] },
  { type: 'equation', text: '$$E = mc^2 \\tag{1}$$', page_idx: 0, bbox: [0, 70, 100, 90] },
  { type: 'table', table_caption: ['Table 1: Results'], table_body: '<table></table>', page_idx: 1, bbox: [0, 0, 100, 50] },
  { type: 'image', image_caption: ['Figure 1: Pipeline'], img_path: 'images/fig1.jpg', page_idx: 1, bbox: [0, 60, 100, 120] },
  { type: 'page_footnote', text: '1 Corresponding author.', page_idx: 1, bbox: [0, 130, 100, 140] },
  { type: 'page_number', text: '2', page_idx: 1, bbox: [0, 150, 100, 160] },
]

/** Keys the reader may carry: the four alignment fingerprints + zh, plus any present derived key. */
// 🔴 `bbox` 在列（P21）：主栏原页的高亮框按它换算百分比。它一度被白名单漏掉，
// 症状是「高亮一条都不显示」而且不报任何错（客户端拿到 row.bbox 恒为 undefined）。
const DERIVED_KEYS = ['level', 'math', 'caption', 'html', 'footnote', 'imagePath', 'bbox']

function readerKeysOf(block) {
  return ['id', 'type', 'page', 'sourceText', 'zh', ...DERIVED_KEYS.filter(key => block[key] !== undefined)].sort()
}

test('POST /open always answers 200, whether auto-translate is off or unusable', async t => {
  const root = tempRoot(t, 'dsh-paper-open-')
  const { pdf } = await seedPaper(root)
  // No `translateHost`: the default host options come from `ctx.get`, which this double answers
  // with undefined — exactly the "host has no llm service" deployment.
  const { call, warnings, quiet } = host(root, { pickFolder: async () => '', pick: async () => [] })
  const documentId = (await addReady(call, pdf)).id

  for (const body of [
    { sessionId: '', documentId },
    { sessionId: 'session-1', documentId: '' },
    { sessionId: 'session-1', documentId: 'not a valid id' },
  ]) {
    assert.equal((await call('POST', '/open', body)).status, 400, JSON.stringify(body))
  }
  assert.equal((await call('POST', '/open', { sessionId: 'session-1', documentId: 'a'.repeat(64) })).status, 404)

  // 默认设置是 translationAuto: true，走的正是"开着但没得翻"那条路。
  const opened = await call('POST', '/open', { sessionId: 'session-1', documentId })
  assert.equal(opened.status, 200)
  const payload = await opened.json()
  assert.equal(payload.opened, true)
  assert.equal(payload.translation.started, false)
  assert.equal(typeof payload.translation.reason, 'string')
  assert.notEqual(payload.translation.reason, '')
  // 没得翻不等于失败：队列里不留任务记录，日志里也不该有错误。
  const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs.filter(job => job.kind === 'translate')
  assert.deepEqual(jobs, [])
  assert.deepEqual(warnings, [])

  // 设置关掉之后理由换成 auto-off —— 这条就是 D73 的开关语义。
  assert.equal((await call('POST', '/settings', { translationAuto: false })).status, 200)
  const disabled = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(disabled.opened, true)
  assert.deepEqual(disabled.translation, { started: false, reason: 'auto-off' })
  // 收尾：等这个 runtime 彻底静默（两遍写盘都结束），否则 tempRoot 会与迟到的写盘抢目录。
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('POST /open stays 200 when the translation path throws, and only logs one line', async t => {
  const root = tempRoot(t, 'dsh-paper-open-error-')
  const { pdf } = await seedPaper(root)
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    translateHost: () => { throw new Error('宿主 llm 服务已损坏') },
  })
  const documentId = (await addReady(call, pdf)).id

  const opened = await call('POST', '/open', { sessionId: 'session-1', documentId })
  assert.equal(opened.status, 200, '打开文献是主路径，翻译炸了也必须 200')
  const payload = await opened.json()
  assert.equal(payload.opened, true)
  assert.equal(payload.translation.started, false)
  assert.equal(payload.translation.reason, '宿主 llm 服务已损坏')
  assert.equal(warnings.length, 1, '抛错只记一行，不写栈')
  assert.match(warnings[0], /dsh-paper open/)
  assert.doesNotMatch(warnings[0], /\n\s+at /)
  // 收尾：等这个 runtime 彻底静默（两遍写盘都结束），否则 tempRoot 会与迟到的写盘抢目录。
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 D157：都翻译完了就不该再排队 —— 这正是「都翻译完了为什么还有排队」的来源。
//
// 打开文献会走 /open → autoTranslate，而增量翻一篇已译完的论文**一个块都不需要翻**。
// 不预判的话每次打开都会排进一个零译出的空任务：侧栏的翻译任务数凭空涨一，用户看到的
// 就是"明明全译完了，为什么还有待处理"。判据必须与真跑一遍同源（planTranslation +
// pendingForIncremental），不能另写一套。
test('POST /open skips enqueueing when every block already has a translation', async t => {
  const root = tempRoot(t, 'dsh-paper-open-done-')
  const { pdf, documentId } = await seedPaper(root, { contentList: CONTENT_LIST })
  const prepareCalls = []
  const { call, warnings, quiet } = host(root, {
    stubContentList: CONTENT_LIST,
    pickFolder: async () => '',
    pick: async () => [],
    translateHost: () => ({
      llm: {
        async prepareCall(config) {
          prepareCalls.push({})
          return {
            config,
            inputModalities: ['text'],
            // 默认是 json 协议：回复必须按提示词里出现的块 id 认领。
            // 🔴 取 id 要用 **stream 收到的 request**：prepareCall 收的是模型路由参数，
            // 两者不是一个对象（拿错就会读到 undefined[0]）。
            stream: async function* (request) {
              const prompt = String(request.messages[0].content[0].text)
              const ids = [...prompt.matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
              yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: `译文-${id}` }))) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        },
      },
    }),
  })
  const id = (await addReady(call, pdf)).id
  assert.equal(id, documentId)

  // 第一次打开：真的排进去并翻完。
  const first = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(first.translation.started, true, '首次打开要真的翻')
  await waitFor(async () => {
    const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
      .filter(job => job.kind === 'translate')
    return jobs.length > 0 && jobs.every(job => ['ready', 'failed', 'interrupted'].includes(job.status))
  }, '首次翻译结算')
  const afterFirst = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
    .filter(job => job.kind === 'translate')
  assert.equal(afterFirst.length, 1)
  assert.equal(afterFirst[0].status, 'ready', '首次翻译应当成功：' + afterFirst[0].error)
  const callsAfterFirst = prepareCalls.length

  // 第二次打开：这一次必须**跳过**，不建任何新任务记录。
  const second = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(second.opened, true)
  assert.equal(second.translation.started, false)
  assert.equal(second.translation.reason, 'already-translated')
  const afterSecond = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
    .filter(job => job.kind === 'translate')
  assert.equal(afterSecond.length, 1, '已译完的论文不得再排一个新任务')
  assert.equal(prepareCalls.length, callsAfterFirst, '跳过时一个模型请求都不该发')
  assert.deepEqual(warnings, [], '预期内的跳过不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('GET /reader degrades to an empty block list instead of failing', async t => {
  const root = tempRoot(t, 'dsh-paper-reader-empty-')
  // 没有 contentList 的产物就是"这篇没有块列表"：老产物与 MinerU 降级都长这样。
  // 两份 PDF 的字节必须不同：文档 id 是内容哈希，同字节就是同一篇，后者会覆盖前者。
  const plain = await seedPaper(root, { pdfName: 'plain.pdf', pdfBytes: '%PDF-1.7 plain' })
  const rich = await seedPaper(root, { pdfName: 'rich.pdf', pdfBytes: '%PDF-1.7 rich' })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubByPdfName: {
      'plain.pdf': { markdown: '# Published result\n' },
      'rich.pdf': { markdown: '# Rich result\n', contentList: CONTENT_LIST },
    },
  })
  const plainId = (await addReady(call, plain.pdf)).id
  const richId = (await addReady(call, rich.pdf)).id

  for (const query of [
    `/reader?sessionId=&documentId=${plainId}`,
    `/reader?sessionId=session-1&documentId=`,
    '/reader?sessionId=session-1&documentId=not%20valid',
  ]) {
    assert.equal((await call('GET', query)).status, 400, query)
  }
  assert.equal((await call('GET', `/reader?sessionId=session-1&documentId=${'a'.repeat(64)}`)).status, 404)

  const response = await call('GET', `/reader?sessionId=session-1&documentId=${plainId}`)
  assert.equal(response.status, 200, '块列表读不到不是 500')
  const payload = await response.json()
  assert.deepEqual(payload.blocks, [])
  assert.deepEqual(payload.stats, null)
  assert.equal(typeof payload.notice, 'string')
  assert.notEqual(payload.notice, '')
  assert.deepEqual(Object.keys(payload.document).sort(), ['id', 'markdownPath', 'pdfName'])
  assert.equal(payload.document.id, plainId)
  assert.equal(payload.document.pdfName, 'plain.pdf')
  assert.match(payload.document.markdownPath, /library[\\/][0-9a-f]{64}[\\/]plain\.md$/)
  assert.match(payload.document.markdownPath, /library[\\/][0-9a-f]{64}[\\/]plain\.md$/)

  // 块列表在、但被写坏 / 被改成非数组 / 被删掉：三种都是"没有块列表"，都不是 500。
  const richReader = async () => (await call('GET', `/reader?sessionId=session-1&documentId=${richId}`)).json()
  assert.equal((await richReader()).blocks.length, CONTENT_LIST.length - 1, '对照组：块列表读得出来')
  const richContentPath = join(root, 'runtime', 'library', rich.documentId, 'rich.content.json')
  for (const broken of ['{"not":"an array"}\n', '{ this is not json']) {
    await writeFile(richContentPath, broken)
    const degraded = await richReader()
    assert.deepEqual(degraded.blocks, [])
    assert.notEqual(degraded.notice, '')
    assert.deepEqual(degraded.stats, null)
  }
  await rm(richContentPath)
  const missing = await richReader()
  assert.deepEqual(missing.blocks, [])
  assert.notEqual(missing.notice, '')
  assert.deepEqual(warnings, [])
  // 收尾：等这个 runtime 彻底静默（两遍写盘都结束），否则 tempRoot 会与迟到的写盘抢目录。
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('GET /reader returns splitBlocks ids, carries present-only keys, and merges zh', async t => {
  const root = tempRoot(t, 'dsh-paper-reader-blocks-')
  const { pdf, documentId: seededId } = await seedPaper(root)
  const dir = join(root, 'runtime', 'library', seededId)
  const { call, warnings, quiet } = host(root, { pickFolder: async () => '', pick: async () => [], stubContentList: CONTENT_LIST })
  const documentId = (await addReady(call, pdf)).id

  const payload = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.equal(payload.notice, '')
  assert.deepEqual(payload.stats, null)

  // 🔴 块 id 与顺序必须与 splitBlocks 逐字节一致 —— 阅读器的锚点就挂在 id 上。
  const expected = splitBlocks(CONTENT_LIST)
  assert.deepEqual(payload.blocks.map(block => block.id), expected.map(block => block.id))
  assert.equal(payload.blocks.length, 6, 'page_number 不产块')
  assert.deepEqual(payload.blocks.map(block => block.type), ['heading', 'para', 'math', 'table', 'figure', 'note'])
  assert.deepEqual(payload.blocks.map(block => block.page), [1, 1, 1, 2, 2, 2])

  for (const [index, block] of payload.blocks.entries()) {
    const source = expected[index]
    assert.equal(block.sourceText, source.sourceText)
    assert.equal(block.zh, '', '没有译文时 zh 是空串，不是缺失')
    // 存在的派生键原样带上（值也要一致）；不存在的键一个都不能凭空造出来。
    for (const key of DERIVED_KEYS) assert.deepEqual(block[key], source[key], `${block.id}.${key}`)
    assert.deepEqual(Object.keys(block).sort(), readerKeysOf(source), `${block.id} 的键集`)
  }
  assert.equal(payload.blocks[0].level, 1)
  assert.deepEqual(payload.blocks[2].math, { tex: 'E = mc^2', tag: '1' })
  assert.equal(payload.blocks[3].caption, 'Table 1: Results')
  assert.equal(payload.blocks[3].html, '<table></table>')
  assert.equal('math' in payload.blocks[3], false, '表块不该带 math 键')
  assert.equal(payload.blocks[4].imagePath, 'images/fig1.jpg')
  assert.equal('caption' in payload.blocks[5], false)
  // P21：bbox 必须**进**数据面 —— 主栏原页的高亮框靠它。有就带上、没有就没有，都不编造。
  assert.deepEqual(payload.blocks[0].bbox, expected[0].bbox, 'bbox 随块下发，值逐字段一致')

  // 译文按 id 合并；译文里有块列表没有的 id 时，绝不因此多渲染一个块。
  const zh = { [expected[0].id]: '摘要', [expected[1].id]: '我们研究了这件事。', 'p9-p9': '正文里不存在的段落' }
  const stats = { requested: 2, translated: 2, skipped: 0, failed: 0, batches: 1, images: 0 }
  const translationPath = join(dir, 'paper.translation.json')
  await writeFile(translationPath, `${JSON.stringify({ schemaVersion: 1, blocks: Object.entries(zh).map(([id, text]) => ({ id, zh: text, status: 'ok' })), stats })}\n`)

  const translated = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.equal(translated.blocks.length, 6, '译文不能改变块的数量与顺序')
  assert.deepEqual(translated.blocks.map(block => block.id), expected.map(block => block.id))
  assert.equal(translated.blocks[0].zh, '摘要')
  assert.equal(translated.blocks[1].zh, '我们研究了这件事。')
  assert.deepEqual(translated.blocks.slice(2).map(block => block.zh), ['', '', '', ''])
  assert.deepEqual(translated.stats, stats)

  // 译文文件坏掉只丢译文，块照旧 —— 与 readTranslation 的"返回 null"同一口径。
  await writeFile(translationPath, '{ not json')
  const degraded = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.deepEqual(degraded.stats, null)
  assert.equal(degraded.blocks.length, 6)
  assert.deepEqual(degraded.blocks.map(block => block.zh), ['', '', '', '', '', ''])
  assert.deepEqual(warnings, [])
  // 收尾：等这个 runtime 彻底静默（两遍写盘都结束），否则 tempRoot 会与迟到的写盘抢目录。
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('POST /open queues a translation when the host can report a model', async t => {
  const root = tempRoot(t, 'dsh-paper-open-queued-')
  const { pdf } = await seedPaper(root)
  const prepareCalls = []
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    translateHost: () => ({
      // 模型调用挂住不返回：批次一直"在飞"，任务不结算，"重复打开"那条分支因此是确定性的。
      // inputModalities 不含 image ⇒ 不渲染页面图，这个用例不需要 renderPages。
      llm: {
        prepareCall: async request => {
          prepareCalls.push(request)
          return { config: request, inputModalities: ['text'], stream: async function* () { await new Promise(() => {}) } }
        },
      },
    }),
    stubContentList: CONTENT_LIST,
  })
  const documentId = (await addReady(call, pdf)).id

  const opened = await call('POST', '/open', { sessionId: 'session-1', documentId })
  assert.equal(opened.status, 200)
  assert.deepEqual(await opened.json(), { opened: true, translation: { started: true } })
  await waitFor(() => prepareCalls.length > 0, '翻译批次开始')
  const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs.filter(job => job.kind === 'translate')
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].documentId, documentId)
  assert.equal(['queued', 'running'].includes(jobs[0].status), true, jobs[0].status)
  assert.deepEqual(warnings, [], '正常入队不写日志')

  // 同一篇再打开一次：**入队前**就看出这一篇正在翻，直接跳过（D157）。
  // 路由照旧 200，只是 started 变 false，理由是 'already-queued' —— 这是个预期状态，不是故障。
  const again = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(again.opened, true)
  assert.equal(again.translation.started, false)
  assert.equal(again.translation.reason, 'already-queued')
  // 🔴 跳过发生在写记录**之前**，所以这里一行日志都不该有 —— 更不该多出一条 failed 记录：
  // 那正是「一篇正在正常翻译的论文被侧栏报成需手动重试」的来源（实测同一篇留下过 7 条）。
  assert.deepEqual(warnings, [], '预期内的跳过不写日志')
  const settlePoll = []
  for (let attempt = 0; attempt < 5; attempt += 1) settlePoll.push((await (await call('GET', '/state?sessionId=session-1')).json()).jobs)
  const translateJobs = settlePoll.at(-1).filter(job => job.kind === 'translate')
  assert.equal(translateJobs.length, 1, '重复打开不得留下第二条任务记录')
  assert.equal(translateJobs[0].status, 'queued', '那条记录仍是原来正在跑的任务')
  // 收尾：等这个 runtime 彻底静默（两遍写盘都结束），否则 tempRoot 会与迟到的写盘抢目录。
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

/**
 * D73 的产品级验收本身:打开一篇未译文献,译文要**真的落到磁盘上**,且与块一一对应。
 *
 * 这是整条链唯一能证伪的地方 —— 上面几条用的都是挂住的模型或会炸的宿主,它们证明
 * "路由不崩",证明不了"翻完了并且写对了"。这里给一个真会返回译文的 llm,
 * 把 /open 的落盘结果读回来对齐。
 */
test('D73:打开一篇未译文献,translation.json 真的落盘且与块一一对应', async t => {
  const root = tempRoot(t, 'dsh-paper-open-e2e-')
  const seeded = await seedPaper(root, { contentList: CONTENT_LIST })
  const pdf = seeded.pdf
  const contentPath = seeded.contentPath
  const { call, warnings, quiet } = host(root, {
    stubContentList: CONTENT_LIST,
    pickFolder: async () => '',
    pick: async () => [],
    translateHost: () => ({
      llm: {
        prepareCall: async config => ({
          config,
          inputModalities: ['text'],
          // 回什么译文的决定权在用例手里:按提示词里出现的块 id 逐个认领。
          stream: async function* () {
            const ids = [...contentIds]
            yield { type: 'text-delta', text: JSON.stringify(ids.map(id => ({ id, zh: `译文-${id}` }))) }
          },
        }),
      },
    }),
  })
  // 这份 content_list 会切出哪些块,由 splitBlocks 说了算 —— 别在用例里抄一份 id 表。
  const contentIds = (await splitBlocks(JSON.parse(await readFile(contentPath, 'utf8'))))
    .filter(block => block.sourceText.trim() !== '')
    .map(block => block.id)

  const documentId = (await addReady(call, pdf)).id
  const opened = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(opened.translation.started, true, '有可用模型时这次打开要真的开始翻译')

  // 等到译文文件出现并能解析:整条链跨了若干次磁盘读与一次模型往返,轮询而不是定长等待。
  // 🔴 轮询要有**时间**预算，不能只数次数：整仓并行跑时，200 次 `setImmediate` 会在写盘
  // 落定之前就耗完（全量套件偶发红、单跑必绿）。10s 对本机实测足够宽，真挂住也仍会失败。
  const translationPath = join(dirname(contentPath), 'paper.translation.json')
  const readTranslationFile = async () => {
    try { return JSON.parse(await readFile(translationPath, 'utf8')) } catch { return null }
  }
  let payload = null
  const payloadDeadline = Date.now() + 10000
  while (payload === null && Date.now() < payloadDeadline) {
    payload = await readTranslationFile()
    if (payload === null) await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.notEqual(payload, null, '打开之后 translation.json 必须真的落盘')
  assert.equal(payload.schemaVersion, 1)
  const written = payload.blocks.map(block => block.id).sort()
  assert.deepEqual(written, [...contentIds].sort(), '译文与块一一对应:不多不少')
  for (const block of payload.blocks) assert.equal(block.zh, `译文-${block.id}`)
  assert.equal(payload.stats.translated, contentIds.length)

  // 再走一遍阅读器路由:磁盘上的译文要能被 /reader 读出来并挂到对应块上。
  const reader = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  const byId = new Map(reader.blocks.map(block => [block.id, block.zh]))
  for (const id of contentIds) assert.equal(byId.get(id), `译文-${id}`)
  assert.deepEqual(warnings, [], '整条正常链路不该写日志')

  // 🔴 **等全部任务落到终态再交还控制权**，两类都要等。
  //
  // 队列是后台跑的：翻译收尾（`settleTranslation`）与**解析收尾**（`process()` 末尾那次
  // `compact()`）都还要再写一次 state.json。不等就结束，`tempRoot` 的清理会先把临时目录删掉，
  // 那次迟到的 rename 于是变成 unhandledRejection —— 整文件判失败，表现为随机红（已实测复现）。
  //
  // 两个坑都踩过：① 只过滤 translate，解析那次写盘没人等；② 达成条件后 `return`，
  // 直接把用例结束掉、后面的收尾依旧没等。正确形状是「等全部 + 只跳出循环」。
  // 用**真实时间**轮询而不是 setImmediate：worker 在等并发槽时事件循环空转推不动它，
  // 空转次数只是碰运气（这几篇查过了，任务其实很快，但那是实现细节、不该被依赖）。
  let settled = false
  const deadline = Date.now() + 15000
  for (;;) {
    const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
    settled = jobs.length > 0 && jobs.every(job => TERMINAL_JOB_STATUSES.includes(job.status))
    if (settled || Date.now() > deadline) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(settled, true, '解析与翻译任务都应当落到终态')
  // 收尾：等这个 runtime 彻底静默（两遍写盘都结束），否则 tempRoot 会与迟到的写盘抢目录。
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

/**
 * 文献库右栏那**一个**「翻译」按钮的服务端语义（`POST /translate { auto: true }`）。
 *
 * 🔴 判定放在服务端是刻意的：客户端不预先读译文状态（那要多一次列表读盘，且两边各判一次
 * 迟早分叉）。于是这里必须按**真实请求**把两条分支都钉住。
 *
 * 🔴 **判据是「哪些块被送去翻」**，另两种写法都测不出东西（都试过）：
 *   - 「入队成功」对任何实现都成立 —— 变异测试证明过：把判定整段短路掉，那种断言仍然全绿；
 *   - 「译文有没有变」也不行：`saveTranslation` 是**合并**语义（translate-task.js:113），
 *     桩返回空译文时旧译文会被保留，两条分支看起来一样。
 * 只有「这次把哪些块交给了模型」能区分它们：`translateAll` 会把**已译块也送进去**，
 * 增量只送没译过的与 `sourceHash` 变了的（translate.js:506）。
 */
async function autoTranslateRun(t, { prefix, explicit = {}, settings = {} }) {
  const root = tempRoot(t, prefix)
  const seeded = await seedPaper(root, { contentList: CONTENT_LIST })
  // 每次请求的正文都记下来：它含这次要翻的块（buildBatchPrompt 的产物）。
  const prompts = []
  const { call, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: CONTENT_LIST,
    translateHost: () => ({ llm: { prepareCall: async config => ({
      config,
      inputModalities: ['text'],
      stream: async function* (request) {
        prompts.push(String(request?.messages?.[0]?.content?.[0]?.text ?? ''))
        yield JSON.stringify({ translations: [] })
      },
    }) } }),
  })
  const documentId = (await addReady(call, seeded.pdf)).id
  const translationPath = join(seeded.assetsDir, `${seeded.stem}.translation.json`)
  const blocks = splitBlocks(CONTENT_LIST).filter(block => block.sourceText.trim() !== '')
  // 种一份已译译文 —— 必须用**真实的** `sourceHashOf(block)`。
  // 🔴 这里不能用占位串：跳过条件是 `previous.sourceHash === sourceHash`（translate.js:506），
  // 占位串恒不相等，于是两条分支都会把全部块送进模型，用例就再也分辨不出区别了
  // （变异测试实测踩过：短路 auto 后仍然全绿）。
  await writeFile(translationPath, `${JSON.stringify({
    schemaVersion: 1,
    blocks: blocks.map(block => ({ id: block.id, zh: `旧译文-${block.id}`, sourceHash: sourceHashOf(block), model: 'seed', revision: 1, status: 'ready' })),
  })}\n`)
  // 翻译模型是任务错误文案的一部分（「模型 provider/model」），所以用**设置页那条真实路由**
  // 把它钉住，而不是在断言里容错成「未指定模型」。
  if (Object.keys(settings).length > 0) await call('POST', '/settings', settings)
  prompts.length = 0
  await call('POST', '/translate', { sessionId: 'session-1', documentId, auto: true, ...explicit })
  await waitFor(async () => {
    const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs.filter(job => job.kind === 'translate')
    return jobs.length > 0 && jobs.every(job => TERMINAL_JOB_STATUSES.includes(job.status))
  }, '翻译落定')
  const sent = prompts.join('\n')
  const resent = blocks.filter(block => sent.includes(block.id)).map(block => block.id)
  const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
    .filter(job => job.kind === 'translate')
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)))
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
  return { resent, ids: blocks.map(block => block.id), job: jobs[0] }
}

test('POST /translate auto re-translates a paper that already has a translation', async t => {
  const { resent, ids } = await autoTranslateRun(t, { prefix: 'dsh-paper-auto-retranslate-' })
  assert.equal(ids.length > 0, true, '夹具本身应当切出块来')
  assert.deepEqual(resent.slice().sort(), ids.slice().sort(), '已有译文时 auto 应当整篇重译（已译块也送进模型）')
})

// 零译出必须当场算失败（T25）。踩过的坑：模型一条可用译文都没返回时，队列批次照样「完成」，
// 任务以 ready 收尾、界面报「翻译完成」，而译文一个字没变 —— 用户看到的就是「点一下就结束」。
// D139：plain 协议的整条接线 —— 设置页选 plain 之后，发出去的提示词里**不带 [id] 标签**。
// 这条走的是真实链路（/settings → /translate → 生成批次 → 提示词），补上单测覆盖不到的那一跳。
test('POST /translate：设置成 plain 后，提示词不再带 [id] 标签', async t => {
  const root = tempRoot(t, 'dsh-paper-plain-plumbing-')
  const seeded = await seedPaper(root, { contentList: CONTENT_LIST })
  const prompts = []
  const systems = []
  const { call, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: CONTENT_LIST,
    translateHost: () => ({ llm: { prepareCall: async config => ({
      config,
      inputModalities: ['text'],
      stream: async function* (request) {
        prompts.push(String(request?.messages?.[0]?.content?.[0]?.text ?? ''))
        systems.push(String(request?.system ?? ''))
        yield { type: 'text-delta', index: 0, text: '译' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }) } }),
  })
  const documentId = (await addReady(call, seeded.pdf)).id
  assert.equal((await call('POST', '/settings', { translationProtocol: 'plain', translationLanguage: 'ja' })).status, 200)
  await call('POST', '/translate', { sessionId: 'session-1', documentId, auto: true })
  await waitFor(async () => {
    const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs.filter(job => job.kind === 'translate')
    return jobs.length > 0 && jobs.every(job => TERMINAL_JOB_STATUSES.includes(job.status))
  }, '翻译落定')
  assert.equal(prompts.length > 1, true, 'plain 下请求数应当与块数同量级')
  for (const prompt of prompts) {
    // 判据是「没有 id 标签行」而不是「没有方括号」：正文自己会带 [12] 这类引用编号。
    assert.equal(/^\[[^\]]+\] /m.test(prompt), false, 'plain 的 user 不得出现 [id] 标签行')
  }
  // D140：参考段在 system（不在 user），且 user 必须干净到只剩载荷。
  for (const system of systems) assert.ok(system.includes('【论文标题与摘要'), 'system 必须带参考段')
  for (const prompt of prompts) assert.equal(prompt.includes('【论文标题与摘要'), false, 'user 不得混进参考段')
  // D140：目标语言也要一路传到提示词（设置页选了日语，system 里就必须是「日本語」）。
  for (const system of systems) assert.ok(system.includes('日本語'), 'system 必须按设置里的目标语言措辞')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('POST /translate：整篇一块都没译出来 → 任务落 failed，原因带模型路由与模型回复摘要', async t => {
  const { job } = await autoTranslateRun(t, {
    prefix: 'dsh-paper-auto-all-failed-',
    settings: { translationModel: { provider: 'stub-provider', model: 'stub-model' } },
  })
  assert.equal(job?.status, 'failed', '零译出不能报「完成」')
  assert.match(job.error, /个块全部翻译失败（模型 stub-provider\/stub-model）/)
  assert.match(job.error, /模型返回|模型没有返回任何文本/)
})

test('POST /translate auto does not override an explicit incremental request', async t => {
  // 显式 incremental 是**另一条**真实调用（保守的那个入口）。auto 不得把它升级成整篇重译 ——
  // 否则「只补没译的」会变成「把整篇翻一遍」，白花用户的钱。
  const { resent } = await autoTranslateRun(t, { prefix: 'dsh-paper-auto-incremental-', explicit: { incremental: true } })
  assert.deepEqual(resent, [], '显式增量时已译块不该被再次送去翻')
})

// 🔴 D157 的**接线**回归：全局闸门必须在 `apply()` 这条真实路径上生效。
//
// 为什么必须单独有这一条：`test/concurrency-gate.test.js` 与 `test/translate-gate.test.js`
// 都是**手工把 gate 传进** `translateDocument` 的 —— 它们证明闸门类本身能限流，但**穿不过
// apply()**。实测：把 index.js 里 `gate: translationGate` 那一行摘掉（等价于"忘了接线"），
// 全仓 745 个测试**一个都不红**。也就是说用户报的「4 并发变成 4 × N」在部署路径上可以无声复发。
//
// 这条用例走完整链路：POST /translate → startTranslation(入队) → runBatch → translateDocumentToDisk
// → translateDocument(单篇批次并发) → translateBatch → gate.run → 模型请求。
// 每篇 8 块分居 8 页（batchPages=2）⇒ 每篇 4 个批次，两篇共 8 个请求；
// 接线在 ⇒ 总在飞 ≤ 4；接线断 ⇒ 2 × 4 = 8 同时在飞，这条立刻红。
test('D157：两篇同时翻，总在飞模型请求数被限制在设置页那个数上（穿透 apply 的真实接线）', async t => {
  const root = tempRoot(t, 'dsh-paper-gate-wiring-')
  // 8 块分居 8 个不同页：batchPages 默认 2 ⇒ 每篇 4 个批次。
  const contentList = Array.from({ length: 8 }, (_, index) => ({
    type: 'text',
    text: `Paper body paragraph ${index}`,
    page_idx: index,
    bbox: [0, 0, 100, 20],
  }))
  const first = await seedPaper(root, { pdfName: 'gate-a.pdf', pdfBytes: '%PDF-1.7 gate a', contentList })
  const second = await seedPaper(root, { pdfName: 'gate-b.pdf', pdfBytes: '%PDF-1.7 gate b', contentList })

  // 记账在飞请求数的 llm 替身：一次 prepareCall = 一次模型请求，stream 挂住由用例放行。
  const state = { inFlight: 0, peak: 0, calls: 0, released: false, pending: [] }
  const { call, warnings, quiet } = host(root, {
    stubContentList: contentList,
    pickFolder: async () => '',
    pick: async () => [],
    translateHost: () => ({
      llm: {
        prepareCall: async config => ({
          config,
          // 只声明 text ⇒ 不渲染页面图，这条用例不需要 renderPages。
          inputModalities: ['text'],
          stream: async function* (request) {
            state.calls += 1
            state.inFlight += 1
            state.peak = Math.max(state.peak, state.inFlight)
            // 挂住直到用例说"放行"（或整体放行开关被打开）。
            if (!state.released) await new Promise(resolve => state.pending.push(resolve))
            state.inFlight -= 1
            const ids = [...String(request.messages[0].content[0].text).matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
            yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: `译-${id}` }))) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      },
    }),
  })
  const a = (await addReady(call, first.pdf)).id
  const b = (await addReady(call, second.pdf)).id
  assert.notEqual(a, b, '两篇必须是不同的 documentId')

  // 两篇同时入队（不 await 完：它们要一起在飞）。
  await call('POST', '/translate', { sessionId: 'session-1', documentId: a })
  await call('POST', '/translate', { sessionId: 'session-1', documentId: b })

  const releaseAll = () => { state.released = true; const list = state.pending.splice(0); list.forEach(resolve => resolve()) }
  const keepReleasing = setInterval(releaseAll, 5)
  try {
    // 等到"有请求挂住"就够看清峰值了；再等全部落定，避免用例结束时写盘还在飞。
    await waitFor(() => state.calls > 0, '翻译请求开始')
    // 给调度一点时间把该起的都起起来（没有这一步，峰值可能只抓到 1）。
    await new Promise(resolve => setTimeout(resolve, 120))
    await waitFor(async () => {
      const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
        .filter(job => job.kind === 'translate')
      return jobs.length === 2 && jobs.every(job => TERMINAL_JOB_STATUSES.includes(job.status))
    }, '两篇翻译都落定')
  } finally {
    clearInterval(keepReleasing)
    releaseAll()
  }

  assert.equal(state.calls, 8, `两篇共 8 个批次 = 8 次请求，一个都不能丢（实际 ${state.calls}）`)
  assert.ok(state.peak <= 4, `总在飞请求峰值必须 ≤ 设置页的 4，实际 ${state.peak}（接线断了就是 8）`)
  assert.deepEqual(warnings, [], '正常翻译不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 Required #3：预检与入队之间的**竞态窗口**不能让自动翻译报成红字。
//
// `autoTranslate` 先 `translateQueue.has()` 预判、再 `startTranslation` 入队；两次判断之间
// 队列可能被别人占上（两次 /open 并发，或 /open 撞上 /translate）。旧实现在那个窗口里把
// `errorText(error)`（中文句子「任务 … 已在队列中，不能重复入队」）当成 reason 回给客户端，
// 而客户端的良性集合是按**结构化 reason** 判的 —— 于是它原样渲染成红字，正是
// 「都翻译完了为什么还有排队」那类误报。这里断言：那个窗口里回的也是 'already-queued'。
//
// 手工把队列占上再调 /open，就是这个窗口的确定性复现（不需要真并发）。
test('POST /open：入队时才被拒（竞态窗口）仍回 already-queued，不拼原始中文消息', async t => {
  const root = tempRoot(t, 'dsh-paper-open-race-')
  const { pdf } = await seedPaper(root, { contentList: CONTENT_LIST })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: CONTENT_LIST,
    // 模型挂住不返回 ⇒ 第一遍翻译的任务稳定停在队列里，后续 /open 必然撞上"已在队列中"。
    translateHost: () => ({ llm: { prepareCall: async config => ({ config, inputModalities: ['text'], stream: async function* () { await new Promise(() => {}) } }) } }),
  })
  const documentId = (await addReady(call, pdf)).id

  // 第一遍：真的排进去并停在队列里（预检此时看不到它，因为它是这一遍才建的）。
  const first = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(first.translation.started, true)
  await waitFor(async () => {
    const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
      .filter(job => job.kind === 'translate')
    return jobs.length > 0 && ['queued', 'running'].includes(jobs[0].status)
  }, '第一遍翻译进入队列')

  // 第二遍起：预检命中，走 already-queued 那条路。
  const second = await (await call('POST', '/open', { sessionId: 'session-1', documentId })).json()
  assert.equal(second.translation.reason, 'already-queued', '预检命中')
  assert.deepEqual(warnings, [], '预检命中不写日志、不报红字')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 Required #3 的另一半：**手工**入口（右栏「翻译 / 整篇重译」）连点两下也不该出红字。
//
// 这条路由没有 autoTranslate 的预判，旧实现直接落到 startTranslation 的 409，客户端把
// 「任务 … 已在队列中，不能重复入队」渲染成红字。现在与自动那条同判据：回 200 + reason。
test('POST /translate：同一篇已在翻时回 200 + already-queued，不落 409 红字（D157）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-dup-')
  const { pdf } = await seedPaper(root, { contentList: CONTENT_LIST })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: CONTENT_LIST,
    translateHost: () => ({ llm: { prepareCall: async config => ({ config, inputModalities: ['text'], stream: async function* () { await new Promise(() => {}) } }) } }),
  })
  const documentId = (await addReady(call, pdf)).id

  const first = await call('POST', '/translate', { sessionId: 'session-1', documentId, incremental: true })
  assert.equal(first.status, 200)
  await waitFor(async () => {
    const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
      .filter(job => job.kind === 'translate')
    return jobs.length === 1 && ['queued', 'running'].includes(jobs[0].status)
  }, '第一次翻译进入队列')

  // 连点第二下：必须 200，且给得出理由；不能再落一条 failed 记录。
  const again = await call('POST', '/translate', { sessionId: 'session-1', documentId, incremental: true })
  assert.equal(again.status, 200, '重复点击是预期状态，不是 409')
  const body = await again.json()
  assert.equal(body.started, false)
  assert.equal(body.reason, 'already-queued')
  const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
    .filter(job => job.kind === 'translate')
  assert.equal(jobs.length, 1, '重复点击不得留下第二条记录')
  assert.deepEqual(warnings, [], '预期内的拒绝不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 Required #3 的**竞态窗口**本体：并发的两个 /translate 都必须回 200，一个都不许 409。
//
// 预检（translateQueue.has）与入队（enqueue）之间横跨若干次 await（snapshot / update），
// 所以**并发**的两个请求可以双双通过预检、再双双入队 —— 后到的那个会抛「已在队列中」。
// 旧实现把它当 500/409 抛出去，客户端渲染成红字，而这只是个预期状态。
//
// 🔴 这条与上面那条的区别：上面那两条走的是**预检命中**（队列里已经有任务，第二遍请求
// 一眼就看得到）；这条走的是**预检没命中、入队时才被拒**，两条代码路径完全不同。
// 实测：把 route 里那层 already-queued 转换摘掉，只有这条会红。
test('POST /translate：并发重复点击在竞态窗口里也回 200，不落 409（D157）', async t => {
  const root = tempRoot(t, 'dsh-paper-translate-race-')
  const { pdf } = await seedPaper(root, { contentList: CONTENT_LIST })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: CONTENT_LIST,
    // 模型挂住：第一个入队者的任务停在队列里，后到的必然撞上"已在队列中"。
    translateHost: () => ({ llm: { prepareCall: async config => ({ config, inputModalities: ['text'], stream: async function* () { await new Promise(() => {}) } }) } }),
  })
  const documentId = (await addReady(call, pdf)).id

  // 并发打出 4 个：预检窗口里它们都看到"队列是空的"。
  const responses = await Promise.all(Array.from({ length: 4 }, () =>
    call('POST', '/translate', { sessionId: 'session-1', documentId, incremental: true })))
  const bodies = []
  for (const response of responses) {
    bodies.push({ status: response.status, body: await response.json() })
  }
  // 一个都不许是 409 —— 那正是会被渲染成红字的那条路。
  assert.deepEqual(bodies.filter(one => one.status !== 200), [], '并发重复点击不得回非 200')
  // ⚠️ 成功那条**没有** started 字段：它回的是 startTranslation 的 {taskId, jobId, job, state}
  // （只有"没排上"那两条才带 started/reason）。判成功要看 jobId，不能看 started —— 这条
  // 断言一开始就是写成看 started 才红的（四个请求全被当成没排上）。
  const succeeded = bodies.filter(one => typeof one.body?.jobId === 'string' || one.body?.job !== undefined)
  assert.equal(succeeded.length >= 1, true, `至少要有一个真的排上，实际响应 ${JSON.stringify(bodies.map(one => one.body))}`)
  for (const one of bodies) {
    if (typeof one.body?.jobId === 'string' || one.body?.job !== undefined) continue
    assert.equal(one.body?.reason, 'already-queued', `没排上的那个必须给结构化 reason，实际 ${JSON.stringify(one.body)}`)
  }
  const jobs = (await (await call('GET', '/state?sessionId=session-1')).json()).jobs
    .filter(job => job.kind === 'translate')
  assert.equal(jobs.length, 1, '并发点击只得留下一条任务记录')
  assert.deepEqual(warnings, [], '预期内的拒绝不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// ---------------- D160：选区即时释义 ----------------

/** 一块一页的正文：整篇翻译只有 1 个批次，于是只占 1 个闸门许可。 */
const ONE_BLOCK_LIST = [
  { type: 'text', text: 'Large Language Models have demonstrated remarkable prowess.', page_idx: 0, bbox: [0, 0, 100, 20] },
]

/**
 * 整段选区**不问模型**：覆盖整段时另一侧就是整段，模型那一档要它「挑最短唯一子串」无解。
 *
 * 🔴 实测形状（ResNet 第 2 页 p2-p2）：用户在 PDF 原页上从头划到尾，原话 693 字，
 * 与 group.text 折空白后全等。旧实现走模型对齐，模型只回 6–9 个 token 被验收拒掉
 * （输出 NONE 一类，indexOf 落空），界面报「另一语言暂未定位」—— 两侧文字都在且一一对应。
 * 这条用例钉住的是：整段时**不产生任何模型调用**，parallelQuote 直接是整段译文。
 */
test('整段划线的双语匹配不问模型，直接取整段译文', async t => {
  const root = tempRoot(t, 'dsh-paper-whole-')
  const source = 'In this paper, we address the degradation problem by introducing a deep residual learning framework.'
  const translated = '在本文中，我们通过引入一种深度残差学习框架来解决退化问题。'
  const content = [{ type: 'text', text: source, page_idx: 0 }]
  const { pdf } = await seedPaper(root, { contentList: content })
  let calls = 0
  const llm = { async prepareCall(config) { calls += 1; return { config, stream: () => (async function* () { yield { type: 'text-delta', text: 'NONE' } })() } } }
  const { call, quiet } = host(root, { pickFolder: async () => '', pick: async () => [], stubContentList: content, translateHost: () => ({ llm }) })
  const doc = await addReady(call, pdf), documentId = doc.id
  await writeFile(join(dirname(doc.markdownPath), 'paper.translation.json'), JSON.stringify({ schemaVersion: 1, blocks: [{ id: 'p1-p1', zh: translated, status: 'ok' }] }))
  const added = await call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: source, color: 'yellow', sourceLanguage: 'source' })
  const markId = (await added.json()).added
  const response = await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: source, align: true, markId })
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.equal(body.parallelQuote, translated, '整段选区另一侧就是整段译文')
  assert.equal(calls, 0, '整段选区不该产生模型调用')
  const read = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.equal(read.marks[0].parallelQuote, translated, 'parallelQuote 已写回盘')
  assert.equal(await quiet(), true)
})

test('双语范围匹配从磁盘取两列，持久化且不覆盖并发笔记；删除中的标注不复活', async t => {
  const root=tempRoot(t,'dsh-paper-match-')
  const content=[{type:'text',text:'Attention mechanisms degrade over distant tokens.',page_idx:0}]
  const {pdf}=await seedPaper(root,{contentList:content})
  let reply='机制', gate=Promise.resolve(), entered, release
  const llm={async prepareCall(config){return { config,stream:()=> (async function*(){entered?.();await gate;yield {type:'text-delta',text:reply}})()}}}
  const config={pickFolder:async()=>'',pick:async()=>[],stubContentList:content,translateHost:()=>({llm})}
  const {call,quiet}=host(root,config)
  const doc=await addReady(call,pdf), documentId=doc.id
  await writeFile(join(dirname(doc.markdownPath),'paper.translation.json'),JSON.stringify({schemaVersion:1,blocks:[{id:'p1-p1',zh:'注意力机制在远离的令牌上下文中降低性能。',status:'ok'}]}))
  // 建划线失败时把响应原样报出来：只取 .added 会把"500 + 原因"变成 undefined，
  // 后面那一步再挂成一句"事件循环已空"，真正的病因就丢了。
  const add=async (quote,sourceLanguage)=>{const response=await call('POST','/marks',{documentId,blockId:'p1-p1',quote,color:'pink',note:'原笔记',sourceLanguage});const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));assert.ok(body.added);return body.added}
  const markId=await add('mechanisms','source')
  gate=new Promise(resolve=>{release=resolve})
  const started=new Promise(resolve=>{entered=resolve})
  const matching=call('POST','/gloss',{documentId,blockId:'p1-p1',quote:'mechanisms',align:true,markId,context:'客户端伪造正文'})
  await started
  await call('POST','/marks',{documentId,action:'update',id:markId,color:'blue',note:'并发写入的新笔记'})
  release()
  assert.equal((await (await matching).json()).parallelQuote,'机制')
  let read=await (await call('GET',`/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.equal(read.marks[0].parallelQuote,'机制')
  assert.equal(read.marks[0].sourceLanguage,'source')
  assert.equal(read.marks[0].note,'并发写入的新笔记')
  assert.equal(read.marks[0].color,'blue')
  reply='mechanisms';gate=Promise.resolve();entered=null
  const zhId=await add('机制','translation')
  assert.equal((await (await call('POST','/gloss',{documentId,blockId:'p1-p1',quote:'机制',align:true,markId:zhId})).json()).parallelQuote,'mechanisms')
  gate=new Promise(resolve=>{release=resolve})
  const startedAgain=new Promise(resolve=>{entered=resolve})
  reply='机制'
  const deleted=call('POST','/gloss',{documentId,blockId:'p1-p1',quote:'mechanisms',align:true,markId})
  await startedAgain
  await call('POST','/marks',{documentId,action:'remove',id:markId})
  release()
  assert.equal((await (await deleted).json()).reason,'no-match')
  assert.equal(await quiet(),true)
  const reloaded=host(root,config)
  read=await (await reloaded.call('GET',`/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.deepEqual(read.marks.map(mark=>mark.id),[zhId])
  assert.equal(read.marks[0].parallelQuote,'mechanisms')
  assert.equal(read.marks[0].sourceLanguage,'translation')
  assert.equal(await reloaded.quiet(),true)
})

/**
 * 一份同时服务整篇翻译与选区释义的 llm 替身。
 *
 * 两条路靠 **user 文本** 区分：整篇是 \`[id] 原文\`（json 协议），选区是**只有那段文字**
 * （plain 协议，见 gloss.js）。区分判据不能靠 prepareCall 的参数 —— 那里两者都是同一个模型路由。
 */
function twoWayLlm({ translateHangs = false } = {}) {
  const state = { translateCalls: 0, glossCalls: 0, released: false, pending: [], glossRequest: null }
  const llm = {
    async prepareCall(config) {
      return {
        config,
        inputModalities: ['text'],
        stream: request => {
          const text = String(request.messages?.[0]?.content?.[0]?.text ?? '')
          const batch = /\[([^\]]+)\]/.test(text)
          return (async function* () {
            if (batch) {
              state.translateCalls += 1
              if (translateHangs && !state.released) await new Promise(resolve => state.pending.push(resolve))
              const ids = [...text.matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
              yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: `译文-${id}` }))) }
            } else {
              state.glossCalls += 1
              state.glossRequest = request
              yield { type: 'text-delta', index: 0, text: '证明' }
              yield { type: 'usage', usage: { inputTokens: 41, outputTokens: 3 } }
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  state.release = () => { state.released = true; const list = state.pending.splice(0); list.forEach(resolve => resolve()) }
  return { state, llm }
}

test('POST /gloss：回译文、只发一次请求、所在段落取自磁盘而不是请求体，并进用量账本', async t => {
  const root = tempRoot(t, 'dsh-paper-gloss-route-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { state, llm } = twoWayLlm()
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm }),
  })
  const documentId = (await addReady(call, pdf)).id

  const response = await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: 'demonstrated' })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.zh, '证明')
  assert.equal(state.glossCalls, 1, '一次释义只发一次请求')

  // 所在段落由宿主**从磁盘上的块列表**取（不信任客户端传来的正文 —— 它可能被改过、也可能是
  // 另一篇的）。这里客户端没传 context，而请求里必须有它。
  const system = String(state.glossRequest.system)
  assert.ok(system.includes('Large Language Models have demonstrated remarkable prowess.'), '所在段落取自磁盘')
  assert.ok(system.includes('【选中内容所在的段落，仅供理解，不要翻译，也不要输出】'), '段落带只读表头')
  // 协议固定 plain：user 里只有选中的那一小段，没有 [id] 标记（有标记就会被当成整篇那一档）。
  assert.equal(state.glossRequest.messages[0].content[0].text, 'demonstrated')
  // 释义从不附图。
  assert.equal(state.glossRequest.messages[0].content.length, 1)

  // 用量进账本（T24 的口径：账本是"这些 token 是哪几次调用攒出来的"）。
  // 🔴 记账是**不 await 的副作用**（释义路径不该等一次写盘），所以这里要等它落定。
  await waitFor(async () => (await (await call('GET', `/usage?documentId=${documentId}`)).json()).total === 1, '释义的用量落进账本')
  const usage = await (await call('GET', `/usage?documentId=${documentId}`)).json()
  assert.equal(usage.summary.calls, 1, '选区释义也计一笔')
  assert.equal(usage.summary.inputTokens, 41)
  assert.equal(String(usage.recent[0].documentId), documentId)

  assert.deepEqual(warnings, [], '成功路径不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 一次账本写入失败曾经让**后续每一次记账**都被跳过（审查 F30）：尾链指向那个 rejected
// promise，后面的 `.then` 一分钱都不跑 —— 两次请求都返回 200、账本里却空着，用量从此一直少记
// 直到实例重建，而且没有任何错误信号。
test('一次用量写入失败不会让后续记账永久跳过', async t => {
  const root = tempRoot(t, 'dsh-paper-usage-fail-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { state, llm } = twoWayLlm()
  const { call, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm }),
  })
  const documentId = (await addReady(call, pdf)).id
  // 让账本写入必然失败：把 usage.json 的位置占成一个**目录**（读盘当空账本、写盘 EPERM）。
  // 记账是**不 await 的副作用**，所以不能靠「POST 回来就说明写过了」—— 失败的写会留下
  // `usage.json.<pid>.<ts>.<n>.tmp`（临时文件写成、改名失败），用它证明注入真的生效。
  const ledger = usagePathOf(join(root, 'runtime'))
  const leftovers = async () => (await readdir(join(root, 'runtime'))).filter(name => name.startsWith('usage.json.') && name.endsWith('.tmp'))
  await mkdir(ledger, { recursive: true })
  for (const quote of ['demonstrated', 'prowess']) {
    const response = await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote })
    assert.equal(response.status, 200, '记账失败不影响释义本身（这是既有口径）')
    assert.equal((await response.json()).zh, '证明')
  }
  await waitFor(async () => (await leftovers()).length >= 2, '两次失败的账本写入都真的执行过')
  // 🔴 不能「看到两个临时文件就撤掉故障」：`replaceStateFile` 对 EPERM 会退避重试 10 次
  // （20+40+…+200 ≈ 1.1s），重试窗口里把目录删掉会让**那次本该失败的写入**改名成功，
  // 用例于是既没测到污染、也数错了记录。等过整个重试预算再撤。
  await new Promise(resolve => setTimeout(resolve, REPLACE_RETRY_BUDGET_MS))
  assert.equal((await (await call('GET', `/usage?documentId=${documentId}`)).json()).total, 0, '故障期内一条都没记上')
  // 撤掉故障：接下来这次必须真的写进去。尾链若被 rejected promise 污染，它会被静默跳过。
  await rm(ledger, { recursive: true, force: true })
  const recovered = await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: 'remarkable' })
  assert.equal(recovered.status, 200)
  await waitFor(async () => (await (await call('GET', `/usage?documentId=${documentId}`)).json()).total >= 1, '恢复后的用量落进账本')
  const usage = await (await call('GET', `/usage?documentId=${documentId}`)).json()
  assert.equal(usage.total, 1, `恢复后的那次必须记上，实际 ${usage.total}`)
  assert.ok(usage.summary.inputTokens > 0, '记的是真实用量，不是一个空壳')
  assert.equal(state.glossCalls, 3, '三次释义都真的发了请求')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('POST /gloss：同一个词翻两次在账本里仍是一条（键是确定性的，不是随机 id）', async t => {
  const root = tempRoot(t, 'dsh-paper-gloss-usagekey-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { call, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm: twoWayLlm().llm }),
  })
  const documentId = (await addReady(call, pdf)).id
  await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: 'demonstrated' })
  await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: 'demonstrated' })
  await waitFor(async () => (await (await call('GET', `/usage?documentId=${documentId}`)).json()).total >= 1, '释义的用量落进账本')
  const usage = await (await call('GET', `/usage?documentId=${documentId}`)).json()
  // 🔴 账本按 jobId 幂等合并（usage.js 的 mergeUsage）。随机 id 会把同一个词翻两次记成两笔 ——
  // 而这一档本就分辨不出"两次真实调用"与"同一次被观测两遍"。
  assert.equal(usage.total, 1, `同一个词的两次请求合成一条，实际 ${usage.total}`)
  // 换一个词就是另一笔。
  await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: 'prowess' })
  await waitFor(async () => (await (await call('GET', `/usage?documentId=${documentId}`)).json()).total === 2, '第二个词的用量也落进账本')
  const after = await (await call('GET', `/usage?documentId=${documentId}`)).json()
  assert.equal(after.total, 2, '不同原话是两笔')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('POST /gloss：纯符号选区回 reason=no-text，而且**一次模型请求都不发**', async t => {
  const root = tempRoot(t, 'dsh-paper-gloss-notext-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { state, llm } = twoWayLlm()
  const { call, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm }),
  })
  const documentId = (await addReady(call, pdf)).id
  const body = await (await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: '—' })).json()
  assert.equal(body.reason, 'no-text')
  assert.equal(body.error, undefined, '这不是故障，不给错误文案')
  // 🔴 实测（hy-mt2-1.8b，参考段带论文标题）：选中「—」时 3/3 次它无视选区、直接把论文标题
  // 翻出来当答案。挡在发请求之前是唯一可靠的处置 —— 那个结果看着像正常译文，没有信号能分开。
  assert.equal(state.glossCalls, 0, '纯符号选区一次请求都不发')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

test('POST /gloss：入参不全时回 400 / 404，且都不落成 500', async t => {
  const root = tempRoot(t, 'dsh-paper-gloss-inputs-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '', pick: async () => [], stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm: twoWayLlm().llm }),
  })
  const documentId = (await addReady(call, pdf)).id
  // blockId 是**可选**的：缺了只是没有「所在段落」这一层上下文，翻译照常（与 /select-ask 同口径 ——
  // 取不到段落不是错误）。真正必需的是 documentId 与 quote。
  const withoutBlock = await call('POST', '/gloss', { documentId, quote: 'demonstrated' })
  assert.equal(withoutBlock.status, 200, '缺 blockId 仍能转，只是没有段落上下文')
  assert.equal(typeof (await withoutBlock.json()).zh, 'string')
  assert.equal((await call('POST', '/gloss', { documentId, blockId: 'p1-p1' })).status, 400, '缺 quote')
  assert.equal((await call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: '   ' })).status, 400, '空白 quote')
  assert.equal((await call('POST', '/gloss', { blockId: 'p1-p1', quote: 'x' })).status, 400, '缺 documentId')
  // 'nope' 是**合法**的 id（合法字符集允许字母）—— 它只是查不到，所以走 404 那条。真正非法的是
  // 带空格的（validId 只收 [A-Za-z0-9._:-]，长度 1–256）。两条边界一次钉住。
  assert.equal((await call('POST', '/gloss', { documentId: 'not an id', blockId: 'p1-p1', quote: 'x' })).status, 400, '非法 id')
  assert.equal((await call('POST', '/gloss', { documentId: 'nope', blockId: 'p1-p1', quote: 'x' })).status, 404, '合法但查不到 → 404')
  const missing = await call('POST', '/gloss', { documentId: 'a'.repeat(64), blockId: 'p1-p1', quote: 'x' })
  assert.equal(missing.status, 404, '论文不存在')
  assert.deepEqual(warnings.filter(message => message.includes('dsh-paper api: 5')), [], '这些都不该落成 500')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 D157 的**接线**回归（第二条）：选区即时释义也走那道全局闸门。
//
// 用户裁定「设置页那个并发数 = 整个宿主同时在飞的模型请求数」。再给释义开一条独立的并发路，
// 等于把刚裁定过的那个数又撕开一个口子，而本地推理服务正是被并发压垮过。
//
// 这条用例把并发数设成 1，再用一个挂住的整篇翻译占满那唯一一个许可 ⇒ 释义**必须等着**；
// 放行之后它才回。闸门没接上线的话它立刻就返回了，这条立刻红。
test('D160：选区释义走全局闸门 —— 整篇占满名额时它排队等着，不另开一条并发路', async t => {
  const root = tempRoot(t, 'dsh-paper-gloss-gate-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { state, llm } = twoWayLlm({ translateHangs: true })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '',
    pick: async () => [],
    stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm }),
  })
  const documentId = (await addReady(call, pdf)).id
  // 并发 1：整篇那 1 个批次占满唯一许可。
  assert.equal((await call('POST', '/settings', { translateConcurrency: 1 })).status, 200)

  await call('POST', '/translate', { sessionId: 'session-1', documentId, incremental: true })
  await waitFor(() => state.translateCalls > 0, '整篇翻译的请求开始（许可已被占住）')

  let settled = false
  const glossPromise = call('POST', '/gloss', { documentId, blockId: 'p1-p1', quote: 'demonstrated' })
    .then(async response => { settled = true; return response.json() })

  // 给调度足够的时间把释义推起来 —— 它在等许可，所以这一刻还不能有结果。
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(settled, false, '整篇占满唯一许可时，释义必须排队等着（闸门没接线的话它立刻返回）')
  assert.equal(state.glossCalls, 0, '还没拿到许可就一个模型请求都不发')

  state.release()
  // 整篇那一批翻完之后许可才空出来。放行后释义必须能拿到它并跑完。
  const body = await glossPromise
  assert.equal(body.zh, '证明', '放行之后释义照常出结果')
  assert.equal(state.glossCalls, 1)
  assert.deepEqual(warnings, [], '正常路径不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 D160 的**落盘往返**：POST /marks 写的 gloss 必须能被 GET /reader 原样读回来。
//
// 为什么必须单独有这一条：客户端那几条用例是**替身驱动**的（/marks 的应答由 stub 给），
// 它们证明不了宿主把 gloss 真的写进了 reader.json、也证明不了 /reader 把它带了回来。
// 实测：把 /marks 落盘那一行的 gloss: body.gloss 摘掉，或把 reader-store 的
// gloss: stringOf(mark.gloss) 换成空串，**全仓一条都不红**（两次都是全绿）。
// 这条按真实链路走一遍：/marks → reader.json → /reader → marks[]。
test('D160 落盘往返：/marks 写进去的 gloss 必须能被 /reader 原样读回来', async t => {
  const root = tempRoot(t, 'dsh-paper-gloss-persist-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '', pick: async () => [], stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm: twoWayLlm().llm }),
  })
  const documentId = (await addReady(call, pdf)).id

  // 划线 + 释义一起写进去（客户端就是这么发的：一个请求体里同时带锚点与 gloss）。
  const written = await (await call('POST', '/marks', {
    documentId, blockId: 'p1-p1', quote: 'demonstrated',
    prefix: 'have ', suffix: ' remarkable', color: 'yellow', note: '这里是"展示"',
    gloss: '证明了（选区即时释义）',
  })).json()
  assert.equal(Array.isArray(written.marks), true)
  assert.equal(written.marks[0].gloss, '证明了（选区即时释义）', '/marks 的响应里就带着它')

  // 🔴 读回来：/reader 下发的是**磁盘上的** reader.json。
  const reader = await (await call('GET', '/reader?sessionId=session-1&documentId=' + documentId)).json()
  const mark = reader.marks.find(entry => entry.quote === 'demonstrated')
  assert.ok(mark, '这条划线读得回来')
  assert.equal(mark.gloss, '证明了（选区即时释义）', 'gloss 随 /reader 一起回来')
  assert.equal(mark.note, '这里是"展示"', 'note 照旧，两件事互不吃掉')
  const edited = await (await call('POST', '/marks', { documentId, action: 'update', id: mark.id, color: 'blue', note: '修改后的笔记' })).json()
  assert.equal(edited.marks[0].id, mark.id)
  assert.equal(edited.marks[0].quote, mark.quote)
  assert.equal(edited.marks[0].prefix, mark.prefix)
  assert.equal(edited.marks[0].gloss, mark.gloss)
  assert.equal(edited.marks[0].color, 'blue')
  assert.equal(edited.marks[0].note, '修改后的笔记')
  assert.equal((await call('POST', '/marks', { documentId, action: 'update', id: mark.id, color: 'invalid', note: '' })).status, 400)
  // Separate tabs can add/update simultaneously; neither read-modify-write may overwrite the other.
  await Promise.all([
    call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'parallel A', color: 'yellow' }),
    call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'parallel B', color: 'green' }),
    call('POST', '/marks', { documentId, action: 'update', id: mark.id, color: 'pink', note: '并发修改' }),
  ])
  const concurrent = await (await call('GET', '/reader?sessionId=session-1&documentId=' + documentId)).json()
  assert.ok(concurrent.marks.some(row => row.quote === 'parallel A'))
  assert.ok(concurrent.marks.some(row => row.quote === 'parallel B'))
  assert.equal(concurrent.marks.find(row => row.id === mark.id).note, '并发修改')

  // 老客户端 / 老调用方不带 gloss 时：写进去的是空串，读回来也是空串（不是 undefined、不抛）。
  await call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'prowess', color: 'green', note: '' })
  const after = await (await call('GET', '/reader?sessionId=session-1&documentId=' + documentId)).json()
  assert.equal(after.marks.find(entry => entry.quote === 'prowess').gloss, '', '没有释义时是空串')
  // 非字符串一律降级成空串，不抛（与 makeMark 的既有口径一致）。
  await call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'context', gloss: 42 })
  const numerics = await (await call('GET', '/reader?sessionId=session-1&documentId=' + documentId)).json()
  assert.equal(numerics.marks.find(entry => entry.quote === 'context').gloss, '', '数字 42 不隐式转成 "42"')

  assert.deepEqual(warnings, [], '正常写入不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})
// ---------- D46：一次跨块拖选落成同 groupId 的一组划线 ----------
// 宿主侧是这组语义的**唯一所有者**：组级改笔记/删除、逐段译文、PDF 页码校验都在这里。
test('D46 跨块选区：一次请求落成一组划线，组级动作作用于整组', async t => {
  const root = tempRoot(t, 'dsh-paper-group-marks-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { call, warnings, quiet } = host(root, {
    pickFolder: async () => '', pick: async () => [], stubContentList: ONE_BLOCK_LIST,
    translateHost: () => ({ llm: twoWayLlm().llm }),
  })
  const documentId = (await addReady(call, pdf)).id

  // 一次请求、两段：每段各带自己那段译文。
  const written = await (await call('POST', '/marks', {
    documentId, color: 'yellow', note: '整组的笔记',
    segments: [
      { blockId: 'p1-p1', quote: 'demonstrated', prefix: 'have ', suffix: ' remarkable', gloss: '证明了' },
      { blockId: 'p1-p1', quote: 'prowess', prefix: '', suffix: '', gloss: '实力' },
    ],
  })).json()
  assert.ok(written.groupId, '一次写入回一个 groupId')
  assert.equal(written.marks.length, 2, '两段各落一条')
  assert.deepEqual(written.marks.map(mark => mark.groupId), [written.groupId, written.groupId])
  assert.deepEqual(written.marks.map(mark => mark.gloss), ['证明了', '实力'], '每段各存自己那段译文')
  assert.deepEqual(written.marks.map(mark => mark.note), ['整组的笔记', '整组的笔记'])

  // /reader 读回来也是同一组（磁盘上的 groupId 原样下发）。
  const reader = await (await call('GET', '/reader?sessionId=session-1&documentId=' + documentId)).json()
  const grouped = reader.marks.filter(mark => mark.groupId === written.groupId)
  assert.equal(grouped.length, 2, '组读得回来')

  // 组级改笔记：对整组生效（面板上看到的是「一次选择」，不能只改一半）。
  const first = written.marks[0].id
  const noted = await (await call('POST', '/marks', { documentId, action: 'note', id: first, note: '改过的组笔记' })).json()
  assert.deepEqual(noted.marks.filter(mark => mark.groupId === written.groupId).map(mark => mark.note), ['改过的组笔记', '改过的组笔记'])

  // 组级改颜色：同样整组。
  const painted = await (await call('POST', '/marks', { documentId, action: 'update', id: first, color: 'green', note: '再改一次' })).json()
  assert.deepEqual(painted.marks.filter(mark => mark.groupId === written.groupId).map(mark => mark.color), ['green', 'green'])

  // 组级删除：删一条 = 删整组，不留半截记录。
  const removed = await (await call('POST', '/marks', { documentId, action: 'remove', id: first })).json()
  assert.equal(removed.marks.filter(mark => mark.groupId === written.groupId).length, 0, '整组一起删')

  assert.deepEqual(warnings, [], '正常写入不写日志')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 F06：划线 / 边注的读改写必须在**这篇论文的写锁**里。
//
// 路由层确实对 /marks 串行化了（process 内队列），但队列不是锁：它挡不住第二个宿主，
// 也挡不住同进程的改名（改名走的是 withDocumentWrite）。实测过的伤害是改名之后新划线写进
// **旧主名**文件，阅读器再也读不到它。
//
// 这里不去赌时序，直接钉住不变量：**另一个实例持着这篇的写锁时，两条写入路都必须排队**。
// 两条是 /marks（划线）与 Paper_annotate（边注）—— 后者曾经走进程内队列的 discussionGate，
// 队列挡不住第二个宿主、也挡不住改名，写回的边注会留在旧主名文件里。
test('F06 /marks 与 Paper_annotate 都在这篇论文的写锁里执行', async t => {
  const root = tempRoot(t, 'dsh-paper-doc-lock-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { call, tools, quiet } = host(root, { pickFolder: async () => '', pick: async () => [], stubContentList: ONE_BLOCK_LIST })
  const documentId = (await addReady(call, pdf)).id

  // 第二个实例（= 第二个宿主）先占住这篇的写锁。
  const peer = new PaperRepository(join(root, 'runtime'))
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const holding = peer.withDocumentWrite(documentId, () => {
    entered()
    return new Promise(resolve => { release = resolve })
  })
  await started

  let marksSettled = false
  const pendingMark = call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'demonstrated', color: 'yellow' })
    .then(response => { marksSettled = true; return response })
  // 边注走工具，不走路由：HTTP 面没有写入口（P6）。
  let annotateSettled = false
  const pendingNote = Promise.resolve(tools.get('Paper_annotate').execute({ paper: documentId, blockId: 'p1-p1', text: '边注正文' }))
    .then(result => { annotateSettled = true; return result })
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(marksSettled, false, 'peer 持锁时 /marks 必须排队，不能直接写')
  assert.equal(annotateSettled, false, 'peer 持锁时 Paper_annotate 也必须排队')

  release()
  await holding
  assert.equal((await pendingMark).status, 200)
  const noteResult = await pendingNote
  assert.equal(noteResult.ok, true, noteResult.notice)
  assert.equal(await quiet(), true)
})

// 🔴 F06 的第二个面：两个宿主共用一份 runtime 时，各加一条划线不能丢其中一条。
test('F06 两个实例并发各加一条划线，两条都要保留', async t => {
  const root = tempRoot(t, 'dsh-paper-marks-two-hosts-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const config = { pickFolder: async () => '', pick: async () => [], stubContentList: ONE_BLOCK_LIST }
  const { call, quiet } = host(root, config)
  const documentId = (await addReady(call, pdf)).id
  // 第二个宿主：同一个 runtime 根，各自一套路由。
  const second = host(root, config)

  await Promise.all([
    call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'parallel A', color: 'yellow' }),
    second.call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'parallel B', color: 'green' }),
  ])
  const read = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.deepEqual(read.marks.map(mark => mark.quote).sort(), ['parallel A', 'parallel B'], '两次新增都要在')
  assert.equal(await quiet(), true)
  assert.equal(await second.quiet(), true)
})

// 🔴 F12：术语表的读-改-写必须在同一把锁里。
// 唯一临时名 + 原子 rename 只防半写，不防两个旧快照互相覆盖整表 ——
// 实测：两个请求各加一个词，两次都 200，最终只留一个。
test('F12 术语表并发新增不会互相覆盖', async t => {
  const root = tempRoot(t, 'dsh-paper-glossary-race-')
  const { call, quiet } = host(root, { pickFolder: async () => '', pick: async () => [] })

  // 1) 确定性面：别人持着「glossary」这把具名锁时，写入必须排队。
  const peer = new PaperRepository(join(root, 'runtime'))
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const holding = peer.withNamedWrite('glossary', () => {
    entered()
    return new Promise(resolve => { release = resolve })
  })
  await started
  let settled = false
  const pending = call('POST', '/glossary', { source: 'Token', target: '词元' })
    .then(response => { settled = true; return response })
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(settled, false, '别人持锁时术语表写入必须排队')
  release()
  await holding
  assert.equal((await pending).status, 200)

  // 2) 并发面：两次同时新增，两个词都要在。
  const responses = await Promise.all([
    call('POST', '/glossary', { source: 'Attention', target: '注意力' }),
    call('POST', '/glossary', { source: 'Embedding', target: '嵌入' }),
  ])
  for (const response of responses) assert.equal(response.status, 200, await response.text())
  const view = await (await call('GET', '/glossary')).json()
  assert.deepEqual(view.entries.map(entry => entry.source).sort(), ['Attention', 'Embedding', 'Token'])
  assert.equal(await quiet(), true)
})

// 🔴 D163 的**落盘往返**：POST /library 的 progress 写进去的阅读位置，必须能被 GET /reader 带回来。
//
// 为什么必须单独有这一条：客户端那几条是替身驱动的（/reader 的 progress 由 stub 给），它们
// 证明不了宿主真把 progress.block 存进了 item.json、也证明不了 /reader 把它带了回来 —— 而
// 「下次打开回到那一段」全靠这一条。
test('D163 落盘往返：/reader 下发该篇存下的阅读位置，条目写坏时降级成 null', async t => {
  const root = tempRoot(t, 'dsh-paper-reader-progress-')
  const { pdf } = await seedPaper(root, { pdfName: 'paper.pdf', contentList: CONTENT_LIST })
  const { call, warnings, quiet } = host(root, { pickFolder: async () => '', pick: async () => [], stubContentList: CONTENT_LIST })
  const documentId = (await addReady(call, pdf)).id
  const reader = async () => (await call(`GET`, `/reader?sessionId=session-1&documentId=${documentId}`)).json()

  // 没读过：null（不是 0、也不是空对象）—— 面板据此判「从开头读」。
  const fresh = await reader()
  assert.equal(fresh.progress, null)
  assert.ok(fresh.blocks.length > 0)

  // 经**真实写入路径**落一次（面板滚动时走的就是这条：POST /library 的 progress）。
  const target = fresh.blocks[fresh.blocks.length - 1]
  const written = await (await call('POST', '/library', { documentId, action: 'progress', ratio: 0.75, block: target.id })).json()
  assert.equal(written.item.progress.block, target.id, '写入路径原样收下段落 id')
  assert.ok(Math.abs(written.item.progress.ratio - 0.75) < 1e-9)

  // 读回来：进度与块列表互不影响 —— 它不该改变块的数量与顺序。
  const resumed = await reader()
  assert.equal(resumed.progress.block, target.id, '段落 id 随 /reader 一起回来')
  assert.ok(Math.abs(resumed.progress.ratio - 0.75) < 1e-9)
  assert.equal(typeof resumed.progress.at, 'string', 'at 由写侧盖章')
  assert.deepEqual(resumed.blocks.map(block => block.id), fresh.blocks.map(block => block.id))

  // 条目写坏：降级成 null（「读不出来只是从开头读」），绝不能让 /reader 变成 500。
  const state = await (await call('GET', '/state?sessionId=session-1')).json()
  const itemPath = itemPathOf(join(root, 'runtime'), state.documents.find(document => document.id === documentId))
  assert.notEqual(itemPath, '', '条目路径算得出来，写坏它才有意义')
  await writeFile(itemPath, '{ not json')
  const response = await call(`GET`, `/reader?sessionId=session-1&documentId=${documentId}`)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).progress, null)

  assert.deepEqual(warnings, [])
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

// 🔴 F01：展示用的读取把"文件坏了"降级成"还没有内容"，这条降级**绝不能**进入写入路径。
// 实测过的伤害：损坏的 reader.json 上新增一条划线，HTTP 200，文件被改写成只剩新划线；
// 损坏的 glossary.json 上新增一条术语，同样只剩新术语。原文件是那些内容的**唯一副本**。
test('F01 坏读不许被写回：损坏的划线文件与术语表上写入必须整条失败', async t => {
  const root = tempRoot(t, 'dsh-paper-corrupt-write-')
  const { pdf } = await seedPaper(root, { contentList: ONE_BLOCK_LIST })
  const { call, warnings, quiet } = host(root, { pickFolder: async () => '', pick: async () => [], stubContentList: ONE_BLOCK_LIST })
  const documentId = (await addReady(call, pdf)).id
  const readerJson = join(libraryAssetsDir(root, documentId), `${stemOf(basename(pdf))}.reader.json`)

  // 先写一条真划线：文件存在、里面确实是用户内容。
  assert.equal((await call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'demonstrated', color: 'yellow', note: '原笔记' })).status, 200)
  assert.ok((await readFile(readerJson, 'utf8')).includes('原笔记'), '夹具先落一份真实内容')

  // 弄坏它（保留可辨认的残片），再试图新增一条。
  const brokenReader = '{"marks":[{"id":"keep-me","note":"原笔记"'
  await writeFile(readerJson, brokenReader, 'utf8')
  const refusedMark = await call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'another', color: 'green' })
  assert.notEqual(refusedMark.status, 200, '坏文件上的写入必须整条失败，不能返回成功')
  assert.equal(await readFile(readerJson, 'utf8'), brokenReader, '被拒绝的写入一个字节都不动')

  // 术语表同样：坏读不能变成"空表"再写回去。
  const glossaryFile = join(root, 'runtime', 'glossary.json')
  assert.equal((await call('POST', '/glossary', { source: 'Attention', target: '注意力' })).status, 200)
  const brokenGlossary = '{"entries":[{"source":"Keep","target":"保留"'
  await writeFile(glossaryFile, brokenGlossary, 'utf8')
  const refusedTerm = await call('POST', '/glossary', { source: 'Token', target: '词元' })
  assert.notEqual(refusedTerm.status, 200, '坏术语表上的写入必须整条失败')
  assert.equal(await readFile(glossaryFile, 'utf8'), brokenGlossary, '被拒绝的写入不改动原文件')

  // 拒绝的是"读不懂"，不是"这个文件"：恢复成合法内容之后照常可写。
  await writeFile(readerJson, '{"schemaVersion":1,"marks":[]}\n', 'utf8')
  assert.equal((await call('POST', '/marks', { documentId, blockId: 'p1-p1', quote: 'demonstrated', color: 'yellow' })).status, 200)
  await writeFile(glossaryFile, '{"version":1,"entries":[]}\n', 'utf8')
  assert.equal((await call('POST', '/glossary', { source: 'Token', target: '词元' })).status, 200)

  // 这是"用户文件坏了"这种服务端失败：日志里要留下一条能查的记录，而不是静默成功。
  // （下面三条断言之前，先说明这条用例与 F06 分开：这里测的是坏读不被写回。）
  assert.equal(warnings.length, 2, '两次拒绝各自留下一条记录')
  assert.ok(warnings.every(line => /不是合法 JSON/.test(line)), '记录里说清原因')
  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})
