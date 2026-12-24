import assert from 'node:assert/strict'
import test from 'node:test'
import { addDialogActions, createReactStub, loadClient, mountPaperPanel, openAddDialog, scrollRow, stubClientFetch } from './helpers.mjs'

const ids = items => [...items].map(item => item.id)

const scanResult = { found: 2, queued: 2, reused: 0, blocked: 0, failed: 0, failures: [], unreadable: 0, unattached: 0 }
/**
 * 两个选择入口（浏览文件 / 选择文件夹）。
 *
 * 🔴 P6 起它们在**添加对话框**里（用户裁定「一次点击在跳出的框里支持」），
 * 不再摊在侧栏上。这个辅助顺手把框打开，调用点因此不必各自记得开框。
 * 动作区是 [添加并解析, 浏览文件, 选择文件夹]，取后两个。
 */
const picksRow = render => addDialogActions(openAddDialog(render)).slice(1)
const riskRow = tree => scrollRow(tree, 'paper-risk')
const mount = (client, React) => mountPaperPanel(client, React, { sessionId: 'session-search' })

test('filterPapers matches title and path case-insensitively, and passes an empty query through', () => {
  const { filterPapers } = loadClient().client
  const papers = [
    { id: 'a', pdfName: 'Attention Is All You Need.pdf', pdfPath: 'C:\\Research\\Q1\\Attention.pdf', markdownPath: 'C:\\Research\\Q1\\analysis\\Attention Is All You Need.md' },
    { id: 'b', pdfName: 'DeepSeek-V2.pdf', pdfPath: 'C:\\Research\\Q3\\DeepSeek-V2.pdf' },
  ]
  assert.equal(filterPapers(papers, ''), papers)
  assert.equal(filterPapers(papers, '   ').length, 2)
  assert.deepEqual(ids(filterPapers(papers, 'attention')), ['a'])
  assert.deepEqual(ids(filterPapers(papers, 'ATTENTION')), ['a'])
  assert.deepEqual(ids(filterPapers(papers, 'q3')), ['b'])
  assert.deepEqual(ids(filterPapers(papers, 'analysis')), ['a'])
  assert.deepEqual(ids(filterPapers(papers, '不存在')), [])
  assert.deepEqual(ids(filterPapers([{ id: 'c' }], 'anything')), [])
  assert.deepEqual(ids(filterPapers(undefined, 'anything')), [])
})

test('visibleLists filters before truncating and reports the match count', () => {
  const { visibleLists } = loadClient().client
  const documents = [
    { id: 'a', pdfName: 'Transformer.pdf' },
    { id: 'b', pdfName: 'Diffusion.pdf' },
  ]
  const queued = Array.from({ length: 9 }, (_, index) => ({ id: `job-${index}`, status: 'queued', pdfName: `排队论文 ${index}.pdf` }))
  queued[8] = { id: 'job-late', status: 'queued', pdfName: 'Late Hit.pdf' }
  const jobs = [...queued, { id: 'job-ready', status: 'ready', pdfName: 'Transformer 完成.pdf' }]

  // ready 任务不进卡片列表、也不进总数;查询为空时 matched 等于 total。
  const all = visibleLists({ documents, jobs }, '')
  assert.deepEqual([all.documents.length, all.jobs.length, all.matched, all.total], [2, 8, 11, 11])

  // 命中排在第 9 位的任务:先过滤再截断,所以它必须显示出来。
  const late = visibleLists({ documents, jobs }, 'late hit')
  assert.deepEqual(ids(late.jobs), ['job-late'])
  assert.deepEqual([late.matched, late.total], [1, 11])

  const named = visibleLists({ documents, jobs }, 'TRANSFORMER')
  assert.deepEqual(ids(named.documents), ['a'])
  assert.deepEqual(ids(named.jobs), [])
  assert.deepEqual([named.matched, named.total], [1, 11])

  const none = visibleLists({ documents, jobs }, '没有这个词')
  assert.deepEqual([none.documents.length, none.jobs.length, none.matched, none.total], [0, 0, 0, 11])
  const blank = visibleLists(undefined, 'x')
  assert.deepEqual([blank.documents.length, blank.jobs.length, blank.matched, blank.total], [0, 0, 0, 0])
})

// 🔴 D158 回归：「都翻译完了为什么还有排队」。
//
// 进度条按"每篇最新一条"算（宿主的 summarizeProgress），卡片列表却曾把历史上每一条失败都
// 渲染出来 —— 同一屏里既写 4/4 全部完成、又堆着几张旧的「翻译失败」卡片。实测：4 篇论文
// 留下 19 张未结算卡片，而两个进度条都是 100%。折叠口径必须与进度条一致。
test('visibleLists 每篇只留最新一条任务，与进度条口径一致', () => {
  const { visibleLists } = loadClient().client
  const jobs = [
    // 同一篇的三代记录：两次失败（含重复入队留下的幽灵）之后成功了。
    { id: 'j1', documentId: 'a', kind: 'translate', status: 'failed', pdfName: 'a.pdf', createdAt: '2026-10-07T12:00:00.000Z', error: '已在队列中' },
    { id: 'j2', documentId: 'a', kind: 'translate', status: 'failed', pdfName: 'a.pdf', createdAt: '2026-10-07T12:05:00.000Z', error: '已在队列中' },
    { id: 'j3', documentId: 'a', kind: 'translate', status: 'ready', pdfName: 'a.pdf', createdAt: '2026-10-07T12:10:00.000Z' },
    // 另一篇确实还没跑完：它的最新一条仍是 queued，必须照常显示。
    { id: 'j4', documentId: 'b', kind: 'translate', status: 'queued', pdfName: 'b.pdf', createdAt: '2026-10-07T12:01:00.000Z' },
    // 解析侧同理：旧的 failed 被新的 ready 取代。
    { id: 'j5', documentId: 'c', status: 'failed', pdfName: 'c.pdf', createdAt: '2026-10-07T12:00:00.000Z' },
    { id: 'j6', documentId: 'c', status: 'ready', pdfName: 'c.pdf', createdAt: '2026-10-07T12:02:00.000Z' },
  ]
  const lists = visibleLists({ documents: [], jobs }, '')
  // 只有仍"未结算"的那些进卡片列表；a 的最新是 ready，所以一张都不剩。
  assert.deepEqual(lists.translationJobs.map(job => job.id), ['j4'], '已译完的论文不该再有卡片')
  assert.deepEqual(lists.jobs.map(job => job.id), [], '解析侧同样只留最新')
  // 没有查询时 matched 等于 total，且 total 只数折叠后的存活任务。
  assert.equal(lists.total, 1)
  assert.equal(lists.matched, 1)
})

// 🔴 折叠键必须带 **kind**，否则解析与翻译会互相吃掉（实测复现）。
//
// 宿主 summarizeProgress 是**先按 kind 过滤、再按 documentId 折叠**，而两种任务共用一个
// documentId 命名空间。只按 documentId 折叠时，较新的那条（无论哪种 kind）会把另一种挤掉：
//   A) 一篇解析失败的论文，用户一点「翻译」→ 更新的翻译记录盖掉解析记录，
//      进度条仍写着 blocked=1，那张「需手动重试」卡片却没了；
//   B) 一次翻译在跑时重解析 → 翻译卡片消失，进度条仍写着 running=1。
// 两边各自成立、合起来自相矛盾 —— 这正是 D158 要消灭的那类问题换了个方向。
test('visibleLists 折叠键带 kind：解析与翻译不互相吃（D158 回归）', () => {
  const { visibleLists } = loadClient().client
  const at = (id, kind, status, minute) => ({
    id, kind, documentId: 'doc-shared', status, pdfName: 'Mem0.pdf',
    createdAt: `2026-10-08T09:${minute}:00.000Z`,
  })

  // A) 解析失败（旧）+ 翻译完成（新）：解析那张卡必须还在。
  const a = visibleLists({ documents: [], jobs: [at('p1', 'parse', 'failed', '00'), at('t1', 'translate', 'ready', '30')] }, '')
  assert.deepEqual(a.jobs.map(job => job.id), ['p1'], '更新的翻译记录不得吃掉解析待重试')
  assert.deepEqual(a.translationJobs.map(job => job.id), [])

  // B) 翻译在跑（旧）+ 解析排队（新）：翻译那张卡必须还在。
  const b = visibleLists({ documents: [], jobs: [at('t1', 'translate', 'running', '00'), at('p2', 'parse', 'queued', '30')] }, '')
  assert.deepEqual(b.jobs.map(job => job.id), ['p2'])
  assert.deepEqual(b.translationJobs.map(job => job.id), ['t1'], '更新的解析记录不得吃掉在跑的翻译')

  // C) 同一个 kind 内仍然折叠（既有口径不能被这条改动放松）。
  const c = visibleLists({ documents: [], jobs: [at('t1', 'translate', 'failed', '00'), at('t2', 'translate', 'ready', '30')] }, '')
  assert.deepEqual(c.translationJobs, [], '同 kind 里最新那条是 ready，旧 failed 不该再渲染')
})

test('visibleLists 折叠时保留无 documentId 的记录，不把它们互相吞掉', () => {
  const { visibleLists } = loadClient().client
  // 缺 documentId 的老记录按 id 各自成键 —— 否则一整批无主记录会被折成一条。
  const jobs = [
    { id: 'x1', kind: 'translate', status: 'failed', pdfName: 'x1.pdf', createdAt: '2026-10-07T12:00:00.000Z' },
    { id: 'x2', kind: 'translate', status: 'failed', pdfName: 'x2.pdf', createdAt: '2026-10-07T12:01:00.000Z' },
  ]
  const lists = visibleLists({ documents: [], jobs }, '')
  assert.deepEqual(lists.translationJobs.map(job => job.id).sort(), ['x1', 'x2'])
  assert.equal(lists.total, 2)
})

test('the folder button picks a directory, scans with the minted grant, and disables both entries while running', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { render } = mount(client, React)
  const calls = stubClientFetch(t, {
    '/pick-folder': () => ({ dir: 'C:\\papers', grant: 'g-1' }),
    '/scan': () => scanResult,
    '/state': () => ({}),
  })
  const row = picksRow(render)
  assert.deepEqual(row.map(button => button.children[0]), ['浏览文件', '选择文件夹'])
  const flying = row[1].props.onClick()
  // 扫描在飞时两个入口都禁用：系统窗口同一时刻只能开一个。
  const busy = picksRow(render)
  assert.deepEqual(busy.map(button => button.props.disabled), [true, true])
  assert.deepEqual(busy.map(button => button.children[0]), ['浏览文件', '扫描中…'])
  await flying
  assert.deepEqual(calls.map(call => call.path), ['/pick-folder', '/scan', '/state'])
  assert.deepEqual(calls[1].body, { sessionId: 'session-search', dir: 'C:\\papers', grant: 'g-1' })
  assert.match(JSON.stringify(render()), /扫描到 2 个 PDF，2 个已排队解析/)
  assert.deepEqual(picksRow(render).map(button => button.props.disabled), [false, false])
})

test('local pickers use the current directory projection, never the remote host path, then the original directory', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const projections = { workingDirectory: 'C:/current', workingDirectoryHost: { id: 'ssh', cwd: '/srv/remote' } }
  const { render } = mountPaperPanel(client, React, { sessionId: 'session-picker', cwd: 'C:/original', projections })
  const calls = stubClientFetch(t, { '/pick': () => ({ paths: [] }), '/pick-folder': () => ({ dir: '' }), '/state': () => ({}) })
  await picksRow(render)[0].props.onClick()
  await picksRow(render)[1].props.onClick()
  projections.workingDirectory = null
  await picksRow(render)[0].props.onClick()
  assert.deepEqual(calls.filter(call => call.path.startsWith('/pick')).map(call => call.body.dir),
    ['C:/current', 'C:/current', 'C:/original'])
})

test('cancelling the folder window never sends a scan', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { render } = mount(client, React)
  const calls = stubClientFetch(t, {
    '/pick-folder': () => ({ dir: '', grant: '' }),
    '/scan': () => scanResult,
    '/state': () => ({}),
  })
  await picksRow(render)[1].props.onClick()
  assert.deepEqual(calls.map(call => call.path), ['/pick-folder', '/state'])
})

test('the file button reports exactly which papers it added（D182）', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { render } = mount(client, React)
  const calls = stubClientFetch(t, {
    '/pick': () => ({ paths: ['C:\\p\\a.pdf', 'C:\\p\\b.pdf'] }),
    '/add': () => ({ document: { id: 'a' } }),
    '/state': () => ({}),
  })
  await picksRow(render)[0].props.onClick()
  assert.deepEqual(calls.filter(call => call.path === '/add').map(call => call.body.path), ['C:\\p\\a.pdf', 'C:\\p\\b.pdf'])
  // 只选一篇却整目录入库的错觉，一半来自这里原先成功时一声不吭。
  assert.match(JSON.stringify(render()), /已添加 2 篇：a\.pdf、b\.pdf/)
})

test('a failed pick reports the failures instead of claiming success', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { render } = mount(client, React)
  stubClientFetch(t, {
    '/pick': () => ({ paths: ['C:\\p\\bad.pdf'] }),
    '/add': () => ({ __status: 400, error: '所选路径不是文件' }),
    '/state': () => ({}),
  })
  await picksRow(render)[0].props.onClick()
  const shown = JSON.stringify(render())
  assert.equal(/已添加 \d+ 篇/.test(shown), false, '一篇都没进来就不许说已添加（搜索框占位符里那个「已添加」不算）')
  assert.match(shown, /bad\.pdf：所选路径不是文件/)
})

test('a wide-risk directory comes back as a refusal and only scans after the sidebar confirms', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { render } = mount(client, React)
  let scans = 0
  const calls = stubClientFetch(t, {
    '/pick-folder': () => ({ dir: 'C:\\', grant: 'g-root' }),
    '/scan': () => (++scans === 1
      ? { __status: 409, error: '磁盘根目录范围太大，确认后才扫描', risky: true, reason: '磁盘根目录', dir: 'C:\\', grant: 'g-root' }
      : scanResult),
    '/state': () => ({}),
  })
  await picksRow(render)[1].props.onClick()
  const refusal = calls.find(call => call.path === '/scan')
  assert.equal(refusal.body.confirm, undefined, '第一次不能自带确认')
  const risk = riskRow(render())
  assert.ok(risk, '409 后要把确认行画出来')
  assert.match(JSON.stringify(risk), /磁盘根目录/)
  assert.match(JSON.stringify(risk), /按量计费/)
  const buttons = risk.children[1].children.filter(Boolean)
  assert.deepEqual(buttons.map(button => button.children[0]), ['仍要扫描', '取消'])
  await buttons[0].props.onClick()
  const sent = calls.filter(call => call.path === '/scan').map(call => call.body)
  assert.deepEqual(sent.map(body => body.confirm), [undefined, true], '确认沿用同一枚授权，不重开选择窗口')
  assert.deepEqual(sent.map(body => body.grant), ['g-root', 'g-root'])
  assert.deepEqual(calls.filter(call => call.path === '/pick-folder').length, 1)
})

test('dismissing the risk confirmation scans nothing', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { render } = mount(client, React)
  stubClientFetch(t, {
    '/pick-folder': () => ({ dir: 'C:\\', grant: 'g-root' }),
    '/scan': () => ({ __status: 409, error: '范围太大', risky: true, reason: '磁盘根目录', dir: 'C:\\', grant: 'g-root' }),
    '/state': () => ({}),
  })
  await picksRow(render)[1].props.onClick()
  const risk = riskRow(render())
  await risk.children[1].children.filter(Boolean)[1].props.onClick()
  assert.equal(riskRow(render()), undefined, '取消后确认行要收回去')
})
