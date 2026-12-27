import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { API_BASE, apply } from '../lib/index.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

test('host registers the exact API surface and delivers selection changes through pre-step', async t => {
  const routes = new Map()
  const listeners = new Map()
  const root = tempRoot(t, 'dsh-paper-plugin-')
  const pdf = join(root, 'paper.pdf')
  await writeFile(pdf, '%PDF-1.7 plugin flow')
  // 解析走注入的 sdkParse 桩（不碰真 uvx）；mineru key 让 sdkConfig 非空，worker 才进得了桩。
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  let releasePick
  const pickGate = new Promise(resolve => { releasePick = resolve })
  let pickCalls = 0
  const pickDirs = []
  const tools = new Map()
  // 边注投递(T20)要经 ctx.get('agents') 拿到当前会话的 agent。这里收下每一次 followup ——
  // 它是本轮唯一无法靠单测证明的接缝(见下面那一段的说明)。
  const followed = []
  const ctx = {
    logger: { warn() {}, error() {}, info() {} },
    // No tool registry in this harness double: /state reports MinerU as missing.
    // agents 是**可选服务**(用 ctx.get 惰性取,不上 inject):只有 session-1 有在跑的 agent。
    get(name) {
      if (name !== 'agents') return undefined
      return { get: id => (id === 'session-1' ? { followup: message => followed.push(message) } : undefined) }
    },
    on(name, handler, options) { listeners.set(name, { handler, options }); return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register(tool) { tools.set(tool.name, tool) } } })
    },
  }
  apply(ctx, {
    runtimeDir: join(root, 'runtime'),
    pick: async ({ initialDir }) => {
      pickCalls += 1
      pickDirs.push(initialDir)
      if (pickCalls === 1) await pickGate
      return pickCalls === 1 ? [pdf] : []
    },
    sdkParse: async ({ outputDir }) => {
      const markdownPath = join(outputDir, 'full.md')
      await writeFile(markdownPath, '# Introduction\nBody\n')
      return { extract_path: markdownPath }
    },
  })
  // 阅读器的两条资源路由是**字节响应**，与其余 JSON 路由共用同一张精确路由表，但走 assetDispatch
  // （dispatch 的 json() 只发 JSON，浏览器 <img> 不认）。状态码与越界由 test/asset-routes.test.js 逐条单测。
  assert.deepEqual([...routes.keys()].sort(), ['add', 'analysis-asset', 'bibliography-import', 'bibliography-export', 'citation-styles', 'delete', 'glossary', 'job', 'marks', 'mineru-key', 'open', 'open-pdf', 'page-image', 'pdf-page', 'pick', 'pick-folder', 'reader', 'rename', 'reparse', 'retry', 'retry-all', 'scan', 'selection', 'settings', 'state', 'storage-activation', 'storage-activation/start', 'task', 'translate', 'translate-batch', 'translate-cancel', 'translate-retry', 'translate-models', 'translate-pause', 'translate-resume', 'usage', 'select-ask', 'gloss', 'library', 'metadata', 'metadata-conflict-ask', 'item', 'export', 'mirror', 'font-file', 'parse-list', 'parse-add', 'parse-scan', 'parse-start', 'parse-remove', 'parse-retry', 'renderer-status', 'install-dependency',].map(path => `${API_BASE}/${path}`).sort())
  assert.equal(listeners.get('agent/pre-step').options.prepend, true)

  // 两条资源路由走 assetDispatch 而不是 JSON dispatch：这条通路（跨源拒绝、参数解析、未接线降级）
  // 属于调度者接线，不在 asset-routes.test.js 的范围内。这里只跑**不需要真 uvx** 的三条路径。
  const assetFetch = (path, query = '', origin = 'http://127.0.0.1:3080') =>
    routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}${query}`, {
      method: 'GET', headers: { host: '127.0.0.1:3080', origin },
    }))

  // ① 跨源拒绝：与 JSON dispatch 同口径，但回的是字节响应 —— 浏览器 <img> 不认 JSON 信封。
  const foreignOrigin = await assetFetch('/analysis-asset', '?documentId=x&path=y.jpg', 'http://evil.example')
  assert.equal(foreignOrigin.status, 403)
  assert.match(foreignOrigin.headers.get('Content-Type') ?? '', /^text\/plain/)

  // ② 缺参数 → 400（证明它确实接到了 createAssetRoutes，而不是落回 dispatch 的 404）。
  const missingParams = await assetFetch('/analysis-asset')
  assert.equal(missingParams.status, 400)

  const badPage = await assetFetch('/page-image', '?documentId=abc')
  assert.equal(badPage.status, 400)

  // ③ 论文不存在 → 404。这里**不能**断言 503：这条用例的 repository 是空的，pathOf 拿到空串就
  // 在触到渲染器之前返回 404 —— 「渲染器没接线」那一层由 asset-routes.test.js 用替身直接覆盖
  //（真跑到渲染器就得起真 uvx，插件测试不做这件事）。
  const unknownDoc = await assetFetch('/page-image', '?documentId=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&page=1')
  assert.equal(unknownDoc.status, 404)

  // Connection's HTTP bridge uses an internal URL while retaining browser headers.
  const post = async (path, body, origin = 'http://127.0.0.1:3080') => routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080', origin }, body: JSON.stringify(body),
  }))
  // /pick:并发请求复用同一在飞选择窗口(路由 fetch 直调;首个请求要穿过真实的
  // repositoryReady 文件恢复,用有界轮询等它进入注入的 pick;后续请求只剩微任务,
  // 一次 setImmediate 即保证已挂到在飞 Promise 上,断言无竞态)。
  // 🔴 真实时间轮询，不用 setImmediate 空转：解析 worker 在等并发槽或等一次写盘，
  // 空转推不动它（固定 tick 数只是碰运气，跑几十轮会红一次）。
  const waitFor = async condition => {
    const deadline = Date.now() + 15000
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error('waitFor: condition not met in 15s')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  const pickRequest = body => routes.get(`${API_BASE}/pick`).fetch(new Request(`http://127.0.0.1${API_BASE}/pick`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
  const firstPick = pickRequest({ sessionId: 'session-1', dir: root })
  await waitFor(() => pickCalls === 1)
  const secondPick = pickRequest({ sessionId: 'session-1', dir: root })
  await new Promise(resolve => setImmediate(resolve))
  releasePick()
  assert.deepEqual(await (await firstPick).json(), { paths: [pdf] })
  assert.deepEqual(await (await secondPick).json(), { paths: [pdf] })
  assert.equal(pickCalls, 1)
  assert.deepEqual(pickDirs, [root])
  const canceledPick = await (await post('/pick', { sessionId: 'session-1', dir: 'not/absolute' })).json()
  assert.deepEqual(canceledPick, { paths: [] })
  assert.equal(pickCalls, 2)
  assert.deepEqual(pickDirs, [root, ''])
  const stateFor = async sessionId => (await routes.get(`${API_BASE}/state`).fetch(new Request(`http://127.0.0.1${API_BASE}/state?sessionId=${sessionId}`))).json()
  // /state 的全机队列计数(worker 池是宿主级共享的,默认 4 路并发);
  // 空仓库的进度口径本身由 progress.test.js 直接对 summarizeProgress 把守。
  const emptyProgress = await stateFor('session-1')
  assert.deepEqual(emptyProgress.queue, { pending: 0, running: 0 })
  // 首次添加是异步解析：返回 {job}。等这篇**真正落定**再继续 ——
  // 🔴 只等 documents 出现是不够的：worker 写完文档记录后还要写一次 state 并 compact，
  // 用例若在那之前结束，tempRoot 的清理会先删目录，那次迟到的写盘变成 unhandledRejection（随机红）。
  // 再次添加命中 runtime 里的记录（D127 复用链），同步返回 {document}。
  await post('/add', { path: pdf, sessionId: 'session-1' })
  await waitFor(async () => {
    const state = await stateFor('session-1')
    if (state.documents.length !== 1) return false
    const parseJobs = state.jobs.filter(job => (job.kind ?? 'parse') === 'parse')
    return parseJobs.length > 0 && parseJobs.every(job => ['ready', 'failed', 'interrupted'].includes(job.status))
  })
  const added = await (await post('/add', { path: pdf, sessionId: 'session-1' })).json()
  const addedElsewhere = await (await post('/add', { path: pdf, sessionId: 'session-2' })).json()
  assert.equal(addedElsewhere.document.id, added.document.id)
  // 两个会话各加过一次同一份 PDF:任务记录可能两条,但进度只算每个文档最新的一条。
  const withJob = await stateFor('session-1')
  assert.equal(withJob.progress.total, 1)
  assert.equal(withJob.progress.finished + withJob.progress.running + withJob.progress.pending + withJob.progress.blocked, 1)
  const selectionBody = { sessionId: 'session-1', documentId: added.document.id, selected: true }
  const selected = await post('/selection', selectionBody)
  assert.equal(selected.status, 200)
  assert.deepEqual((await selected.json()).selection.desired, [added.document.id])
  for (const origin of ['http://evil.example', 'http://127.0.0.1:3081', 'null', 'invalid-origin', 'http://dsh.internal']) {
    const rejected = await post('/selection', { ...selectionBody, selected: false }, origin)
    assert.equal(rejected.status, 403, origin)
    assert.deepEqual((await stateFor('session-1')).selection.desired, [added.document.id])
  }

  // ---- 选中内容的投递路径(P6,取代 P5 的 /ask) ----
  // 🔴 语义差别:P5 的 /ask 是「插件自己的篇级问答」,用户裁定不要 ——
  // **对话一律走 DSH 官方对话框,插件不做自己的问答面板**。
  // 这条只做一件事:读者选中了一段内容时,把什么交给 agent。
  // 与边注同一条投递口径(followup 唤醒驱动),但锚点用途不同:边注把回答**贴回段落旁**,
  // 这里只是把上下文**送进对话**。
  const selectAskPost = body => routes.get(`${API_BASE}/select-ask`).fetch(new Request(`http://dsh.internal${API_BASE}/select-ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, body: JSON.stringify(body),
  }))
  const before = followed.length
  const askedSelection = await selectAskPost({ sessionId: 'session-1', documentId: added.document.id, blockId: 'p1-p1', quote: '选中的那句话' })
  assert.equal(askedSelection.status, 200)
  assert.equal((await askedSelection.json()).delivered, true)
  assert.equal(followed.length, before + 1, '选中内容也走 followup 恰好一次')
  const selectedMessage = followed[followed.length - 1]
  assert.equal(selectedMessage.source.kind, 'plugin:dsh-paper')
  assert.equal(selectedMessage.role, 'user')
  const selectedText = selectedMessage.content[0].text
  // 🔴 两条路都必须带 Markdown 路径(用户明确指出):不带,agent 不知道是哪篇论文。
  assert.match(selectedText, /paper\.pdf/)
  assert.match(selectedText, /选中的那句话/)
  assert.match(selectedText, /p1-p1/, '选中内容必须带上块 id')
  // 🔴 **读者敲的问题必须真的进上下文**（用户实测报回：「在这输入的内容没有注入上下文中」）。
  // 客户端一路把它发到宿主，宿主却从来没读 `body.question` —— 界面照旧显示「已送进会话」，
  // 而 context 里根本没有这个问题。断言必须落在**投递出去的那条消息**上：
  // 只断言请求体（reader-view 那条就是）永远抓不到这个缺陷，因为客户端本来就发对了。
  const askedWithQuestion = await selectAskPost({
    sessionId: 'session-1', documentId: added.document.id, blockId: 'p1-p1', quote: '选中的那句话', question: '这句到底怎么理解？',
  })
  assert.equal(askedWithQuestion.status, 200)
  const withQuestion = followed[followed.length - 1].content[0].text
  assert.match(withQuestion, /这句到底怎么理解？/, '读者敲的问题必须进投递的消息')
  assert.ok(withQuestion.includes('读者的问题：'), '问题要有自己的段落，不能混在别处')
  // 空问题（「问这句」那条路）不得凭空多出一个空段落。
  assert.ok(!selectedText.includes('读者的问题：'), '没写问题时不该有这一行')
  // 🔴 D100:绝不能带 dsh-paper-state —— 它会把注入状态那条顶掉(deliveredPaperState 只认最后一条)。
  assert.ok(!selectedText.includes('dsh-paper-state'), '选中内容不得携带注入状态段')
  assert.ok(!(selectedMessage.source.sections ?? []).some(section => section.name === 'dsh-paper-state'), '选中内容的 sections 里不得有注入状态段')
  // 没选中内容 = 走 /selection 注入,不该走这条。
  assert.equal((await selectAskPost({ sessionId: 'session-1', documentId: added.document.id, quote: '   ' })).status, 400)
  // ---- 导出(T23) ----
  // 三种动作共用一条路由,这里各走一次:引用与笔记是纯文本,HTML 是自包含产物。
  const exportPost = body => routes.get(`${API_BASE}/export`).fetch(new Request(`http://dsh.internal${API_BASE}/export`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, body: JSON.stringify(body),
  }))
  const citation = await (await exportPost({ documentId: added.document.id, action: 'citation', format: 'bibtex' })).json()
  assert.equal(citation.format, 'bibtex')
  assert.match(citation.text, /@\w+\{/)
  const notes = await (await exportPost({ documentId: added.document.id, action: 'notes' })).json()
  assert.equal(notes.format, 'markdown')
  const html = await (await exportPost({ documentId: added.document.id, action: 'html' })).json()
  assert.equal(html.format, 'html')
  assert.match(html.text, /^<!doctype html>/i, '导出必须是完整 HTML 文档')
  assert.equal((await exportPost({ documentId: added.document.id, action: 'citation', format: '胡说' })).status, 400)
  assert.equal((await exportPost({ documentId: added.document.id, action: '胡说' })).status, 400)
  // 非哈希 id:它过了 validId 的字符集校验,但没有冷归档可找 —— 是**不存在**(404),
  // 不是参数错误(400)。这条曾经是 500:archivedDocument 对非哈希形状直接抛。
  assert.equal((await exportPost({ documentId: 'not-a-hash', action: 'html' })).status, 404)

  // ---- 手动「存一份到论文文件夹」----
  // 入库不再自动旁挂（用户 2026-10-23 裁定），这条路由是**唯一**还会往用户目录写文件的入口，
  // 所以它必须：点一次才写、内容一致时如实回报"没写"、不存在的手要 404 而不是静默成功。
  const mirrorPost = body => routes.get(`${API_BASE}/mirror`).fetch(new Request(`http://dsh.internal${API_BASE}/mirror`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }, body: JSON.stringify(body),
  }))
  const mirrored = await (await mirrorPost({ documentId: added.document.id })).json()
  assert.equal(mirrored.mirrored, true, '第一次点要真的写下去')
  assert.match(mirrored.markdown, /paper\.md$/)
  assert.equal(await readFile(mirrored.markdown, 'utf8'), '# Introduction\nBody\n')
  assert.equal(mirrored.sourceDir, root, '写入目标是记录上的源目录')
  // 再点一次：正文逐字节相同、图也都在 → 一个字节都不写，而且必须如实说"没改动"。
  const mirroredAgain = await (await mirrorPost({ documentId: added.document.id })).json()
  assert.equal(mirroredAgain.mirrored, false, '内容没变就不能声称写过')
  assert.equal(mirroredAgain.reason, 'unchanged', '要说清是"内容一致"而不是含糊地什么都没发生')
  assert.equal((await mirrorPost({ documentId: 'a'.repeat(64) })).status, 404)
  // 非哈希 id 过了 validId 的字符集校验、但没有记录可找 —— 与 /export 同口径，是 404 不是 400。
  assert.equal((await mirrorPost({ documentId: 'not-a-hash' })).status, 404)

  // 论文不存在必须是 4xx,而不是静默投一条空消息。
  assert.equal((await selectAskPost({ sessionId: 'session-1', documentId: 'a'.repeat(64), quote: '选中了东西' })).status, 404)

  const preStep = listeners.get('agent/pre-step').handler
  const session = { id: 'session-1', header: { cwd: root }, snapshotEvents: () => [] }
  const first = await preStep({ agent: { session }, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  assert.match(first.messages[0].content[0].text, /新增或更新注入.*paper\.pdf/s)
  const deselected = await post('/selection', { ...selectionBody, selected: false })
  assert.equal(deselected.status, 200)
  assert.deepEqual((await deselected.json()).selection.desired, [])
  session.snapshotEvents = () => [{ type: 'user/message', data: first.messages[0] }]
  const canceled = await preStep({ agent: { session }, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  assert.match(canceled.messages[0].content[0].text, /取消注入.*paper\.pdf/s)

  const statePath = join(root, 'runtime', 'state.json')
  const invalidDelete = await post('/delete', { sessionId: 'session-1', documentId: 'not-a-hash' })
  assert.equal(invalidDelete.status, 400)
  const invalidReparse = await post('/reparse', { sessionId: 'session-1', documentId: 'not-a-hash' })
  assert.equal(invalidReparse.status, 400)
  // D136：并发翻译数只收 1–8 的整数；越界/非整数当场拒，不静默回落。
  assert.equal((await post('/settings', { translateConcurrency: 0 })).status, 400)
  assert.equal((await post('/settings', { translateConcurrency: 9 })).status, 400)
  assert.equal((await post('/settings', { translateConcurrency: 2.5 })).status, 400)
  assert.equal((await post('/settings', { translateConcurrency: 4 })).status, 200)
  assert.equal((await (await post('/settings', {})).json()).settings.translateConcurrency, 4, '保存后读回来还是 4')

  // D138 / D139：翻译输出协议只有 json / lines / plain 三档；非法值当场拒，合法值真的落盘。
  assert.equal((await post('/settings', { translationProtocol: 'xml' })).status, 400)
  assert.equal((await post('/settings', { translationProtocol: 'lines' })).status, 200)
  assert.equal((await (await post('/settings', {})).json()).settings.translationProtocol, 'lines', '保存后读回来还是 lines')
  assert.equal((await post('/settings', { translationProtocol: 'plain' })).status, 200)
  assert.equal((await (await post('/settings', {})).json()).settings.translationProtocol, 'plain', '保存后读回来还是 plain')
  assert.equal((await post('/settings', { translationProtocol: 'json' })).status, 200)
  // D140：目标语言按白名单校验；合法值落盘，选项清单由 GET /translate-models 下发。
  assert.equal((await post('/settings', { translationLanguage: 'xx' })).status, 400)
  assert.equal((await post('/settings', { translationLanguage: 'ja' })).status, 200)
  assert.equal((await (await post('/settings', {})).json()).settings.translationLanguage, 'ja', '保存后读回来还是 ja')
  assert.equal((await post('/settings', { translationLanguage: 'zh' })).status, 200)
  // 与 post 同一套同源头：缺 origin 会被 sameOrigin 挡成 403（实测踩过）。
  // 头要齐：缺 content-type 会被宿主挡成「请求必须使用 application/json」，缺 origin 被 sameOrigin 挡成 403。
  const get = async path => routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, { headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'content-type': 'application/json' } }))
  const translateModels = await (await get('/translate-models')).json()
  assert.equal(Array.isArray(translateModels.languages), true, '目标语言选项必须由宿主下发：' + JSON.stringify(translateModels).slice(0, 200))
  assert.ok(translateModels.languages.some(entry => entry.code === 'zh' && entry.name === '简体中文'), 'zh 必须在白名单里')
  const removed = await post('/delete', { sessionId: 'session-1', documentId: added.document.id })
  assert.equal(removed.status, 200)
  const hiddenState = await stateFor('session-1')
  assert.deepEqual(hiddenState.documents, [])
  assert.deepEqual(hiddenState.selection.desired, [])
  assert.equal((await stateFor('session-2')).documents.length, 1)
  let stored = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(stored.documents[added.document.id].hidden, false)
  await post('/delete', { sessionId: 'session-2', documentId: added.document.id })
  stored = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(stored.documents[added.document.id].hidden, true)
  const reAdded = await (await post('/add', { path: pdf, sessionId: 'session-1' })).json()
  assert.equal(reAdded.document.id, added.document.id)
  // D133（用户裁定）：解析与翻译针对**论文本身**，入库即可做 —— 文献库是跨会话的全集，
  // 不再要求这篇先出现在这个会话的侧栏里。session-3 从没关联过它，照样必须受理。
  const detachedReparse = await post('/reparse', { sessionId: 'session-3', documentId: added.document.id })
  assert.equal(detachedReparse.status, 202, '没在这个会话侧栏里也要能重解析')
  const restored = await stateFor('session-1')
  assert.equal(restored.documents.length, 1)
  // 论文总结已整体退役(P4 之前注册表是空的);P4 起是解析与写回两个,再扩出文献库那一个。
  // 宿主 register() 会跑 assertSupportedJsonSchema,所以这里顺带把 schema 形状也钉住 ——
  // 写成 defineTool 的参数 DSL(逐属性 required:true)会让 register 抛错、整个插件加载失败。
  assert.deepEqual([...tools.keys()], ['Paper_analysis', 'Paper_annotate', 'Paper_library', 'Paper_read'])
  assert.deepEqual(tools.get('Paper_analysis').output.schema.required, ['ok', 'mode', 'notice', 'papers'])
  assert.equal(tools.get('Paper_analysis').parameters.type, 'object')
  assert.deepEqual(tools.get('Paper_library').output.schema.required, ['ok', 'action', 'notice'])
  assert.deepEqual(tools.get('Paper_library').parameters.required, ['action'])

  // 收尾：等 runtime 彻底静默。一次结算写两遍盘（终态 + compact），只等终态会在第二遍飞行中
  // 结束，随后清理删目录 → 迟到的 rename 变成 unhandledRejection（实测复现过）。
  assert.equal(await waitForQuietRuntime(join(root, 'runtime')), true, '运行时应当在超时前静默')
})
