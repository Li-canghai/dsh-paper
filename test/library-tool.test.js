import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ACTIONS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  clampLimit,
  clampOffset,
  collectionPathsOf,
  createLibraryTool,
  findCollection,
  selectPapers,
  sortEntries,
  SORT_MODES as TOOL_SORT_MODES,
  summarizePaper,
} from '../lib/library-tool.js'
import { SORT_MODES } from '../lib/library.js'

/**
 * Paper_library 的行为测试。
 *
 * 两条线分开测：
 *   1. **筛选与指认**（纯函数）—— 决定模型能不能在库里找到目标；
 *   2. **动作编排**（execute）—— 决定它把什么交给了宿主侧那把写锁。
 * 写路径本身（写锁、条目文件、集合校验）不在本模块，由 index.js 的实现负责。
 */

const ID_A = 'a'.repeat(64)
const ID_B = 'b'.repeat(64)
const ID_C = 'c'.repeat(64)

function paper(over = {}) {
  return {
    documentId: ID_A,
    pdfName: 'Vaswani - 2017 - Attention Is All You Need.pdf',
    pdfPath: 'C:\\papers\\a.pdf',
    markdownPath: 'C:\\lib\\a.md',
    available: true,
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani'],
    year: '2017',
    bibliography: {},
    item: { status: 'reading', tags: ['nlp'], starred: true },
    ...over,
  }
}

const LIBRARY = {
  collections: [
    { id: 'c1', name: '综述', parentId: null, documentIds: [ID_A] },
    { id: 'c2', name: 'Transformer', parentId: 'c1', documentIds: [ID_B] },
  ],
}

const PAPERS = [
  paper(),
  paper({
    documentId: ID_B,
    pdfName: 'Devlin - 2019 - BERT.pdf',
    pdfPath: 'C:\\papers\\b.pdf',
    markdownPath: 'C:\\lib\\b.md',
    title: 'BERT',
    authors: ['Jacob Devlin'],
    year: '2019',
    item: { status: 'unread', tags: [] },
  }),
  paper({ documentId: ID_C, pdfName: 'Doe - 2020 - Trashed.pdf', title: 'Trashed', item: { status: 'read', tags: [], trashed: true } }),
]

function toolOf({ items = PAPERS, library = LIBRARY, run, dirExists, metadataOf } = {}) {
  const calls = []
  const tool = createLibraryTool({
    view: async () => ({ library, items }),
    ...(metadataOf === undefined ? {} : { metadataOf }),
    run: async request => {
      calls.push(request)
      return (await run?.(request)) ?? { ok: true }
    },
    // 只有 list 的 unbound 过滤会用它；不给就等于「不知道磁盘」，只按有没有 sourceDir 判。
    dirExists,
  })
  return { tool, calls }
}

/** 宿主按 additionalProperties: false 校验输出，多一个键就是 INVALID_TOOL_OUTPUT。 */
function assertNoExtraKeys(value) {
  const schema = toolOf().tool.output.schema
  assert.deepEqual(Object.keys(value).filter(key => !(key in schema.properties)), [])
  assert.deepEqual(Object.keys(value).filter(key => value[key] === undefined), [])
  for (const row of value.papers ?? []) {
    assert.deepEqual(Object.keys(row).filter(key => !(key in schema.properties.papers.items.properties)), [])
  }
  for (const row of value.collections ?? []) {
    assert.deepEqual(Object.keys(row).filter(key => !(key in schema.properties.collections.items.properties)), [])
  }
}

const ids = rows => rows.map(row => row.documentId)

test('schema 的 action 枚举与导出的 ACTIONS 一致，必填只有 action', () => {
  const tool = toolOf().tool
  assert.deepEqual(tool.parameters.properties.action.enum, [...ACTIONS])
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.equal(tool.output.schema.additionalProperties, false)
  // 每个动作都得有给人看的一句话，否则 enum 里会出现「查不到这个名字」的裸键。
  for (const name of ACTIONS) assert.ok(tool.parameters.properties.action.description.includes(name))
})

test('selectPapers 默认排除回收站，并按状态/标签/星标/集合/关键词筛', () => {
  const live = selectPapers(PAPERS, { library: LIBRARY })
  assert.deepEqual(ids(live), [ID_A, ID_B])

  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, status: 'unread' })), [ID_B])
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, tag: 'NLP' })), [ID_A], '标签大小写不敏感')
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, starred: true })), [ID_A])
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, query: 'bert' })), [ID_B])
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, query: '2017' })), [ID_A], '年份也参与子串匹配')
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, trashed: true })), [ID_C], 'trashed:true 只看回收站')
  // 集合递归：综述 下面还有 Transformer，两篇都算成员。
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, collectionId: 'c1' })), [ID_A, ID_B])
  assert.deepEqual(ids(selectPapers(PAPERS, { library: LIBRARY, collectionId: 'c2' })), [ID_B])
})

test('clampLimit / clampOffset 收口分页参数', () => {
  assert.equal(clampLimit(undefined), DEFAULT_LIMIT)
  assert.equal(clampLimit('50'), DEFAULT_LIMIT, '字符串按默认，不猜')
  assert.equal(clampLimit(0), 1)
  assert.equal(clampLimit(5), 5)
  assert.equal(clampLimit(MAX_LIMIT + 500), MAX_LIMIT)
  assert.equal(clampOffset(-3), 0)
  assert.equal(clampOffset(undefined), 0)
  assert.equal(clampOffset(12.7), 12)
})

test('collectionPathsOf 与 findCollection 用「父 / 子」全路径认集合', () => {
  const paths = collectionPathsOf(LIBRARY)
  assert.deepEqual(paths.get(ID_A), ['综述'])
  assert.deepEqual(paths.get(ID_B), ['综述 / Transformer'], '嵌套集合给全路径')

  assert.equal(findCollection(LIBRARY, '综述')?.id, 'c1')
  assert.equal(findCollection(LIBRARY, '综述 / Transformer')?.id, 'c2', '全路径也能命中')
  assert.equal(findCollection(LIBRARY, 'Transformer')?.id, 'c2', '短名同样命中')
  assert.equal(findCollection(LIBRARY, '不存在'), undefined)
})

test('summarizePaper 只给有值的字段（输出 schema 不容 undefined 键）', () => {
  const row = summarizePaper(paper(), collectionPathsOf(LIBRARY))
  assert.deepEqual(row, {
    paper: 'Vaswani - 2017 - Attention Is All You Need.pdf',
    documentId: ID_A,
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani'],
    year: '2017',
    status: 'reading',
    tags: ['nlp'],
    starred: true,
    collections: ['综述'],
    markdownPath: 'C:\\lib\\a.md',
    // 能不能读由库视图现 stat 算出来；这里没给 readable:false，所以按「能读」算。
    readable: true,
  })
  const bare = summarizePaper({ documentId: ID_C, pdfName: 'x.pdf' })
  assert.deepEqual(Object.keys(bare).sort(), ['documentId', 'paper', 'readable'], '空条目只剩必填键与可读性')
  // 读不了的篇要明说：只给 markdownPath 等于把 stat 推给调用方，而模型没有 stat。
  assert.equal(summarizePaper({ documentId: ID_C, pdfName: 'x.pdf', readable: false }).readable, false)
})

test('list：默认排除回收站，返回总数与本页，并说清翻页', async () => {
  const { tool } = toolOf()
  const all = await tool.execute({ action: 'list' })
  assert.equal(all.ok, true)
  assert.equal(all.total, 2)
  assert.equal(all.papers.length, 2)
  assert.deepEqual(ids(all.papers), [ID_A, ID_B])
  assert.match(all.notice, /共 2 篇/)

  const page = await tool.execute({ action: 'list', limit: 1 })
  assert.equal(page.total, 2)
  assert.equal(page.papers.length, 1)
  assert.match(page.notice, /还有更多/)
  assertNoExtraKeys(page)

  const second = await tool.execute({ action: 'list', limit: 1, offset: 1 })
  assert.deepEqual(ids(second.papers), [ID_B])

  const trash = await tool.execute({ action: 'list', trashed: true })
  assert.deepEqual(ids(trash.papers), [ID_C])
  assert.equal(trash.papers[0].trashed, true)
})

test('list：空结果与非法参数都给可执行的下一步', async () => {
  const { tool } = toolOf()
  const empty = await tool.execute({ action: 'list', query: '没有这一篇' })
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.papers, [])
  assert.match(empty.notice, /没有符合条件/)

  const badStatus = await tool.execute({ action: 'list', status: '已读' })
  assert.equal(badStatus.ok, false)
  assert.match(badStatus.notice, /unread \/ reading \/ read/)

  const badCollection = await tool.execute({ action: 'list', collection: '不存在' })
  assert.equal(badCollection.ok, false)
  assert.match(badCollection.notice, /collections/)
})

test('collections：扁平前序 + 全路径 + 各集合直属篇数', async () => {
  const { tool, calls } = toolOf()
  const value = await tool.execute({ action: 'collections' })
  assert.equal(value.ok, true)
  assert.deepEqual(value.collections, [
    { name: '综述', path: '综述', count: 1 },
    { name: 'Transformer', path: '综述 / Transformer', parent: '综述', count: 1 },
  ])
  assert.deepEqual(calls, [], '纯读不该进写路径')
  assertNoExtraKeys(value)
})

test('get：按篇名或标题片段定位到唯一一篇，且不进写路径', async () => {
  const { tool, calls } = toolOf()
  const byStem = await tool.execute({ action: 'get', paper: 'Devlin - 2019 - BERT' })
  assert.equal(byStem.ok, true)
  assert.equal(byStem.papers.length, 1)
  assert.equal(byStem.papers[0].documentId, ID_B)
  assert.equal(byStem.papers[0].markdownPath, 'C:\\lib\\b.md')
  assert.deepEqual(calls, [])
})

test('指认多命中时不猜：把候选交回来，且一次写都没发生', async () => {
  const { tool, calls } = toolOf()
  // 「201」同时出现在 2017 与 2019 两篇的篇名里；2020 那篇没有。精确轮全落空，包含轮命中两篇。
  const value = await tool.execute({ action: 'star', paper: '201' })
  assert.equal(value.ok, false)
  assert.equal(value.failures.length, 1)
  assert.match(value.failures[0], /匹配到 2 篇/)
  assert.deepEqual(calls, [])
})

test('star：把唯一命中的 id 交给宿主，starred 缺省为 true', async () => {
  const { tool, calls } = toolOf()
  const value = await tool.execute({ action: 'star', paper: 'Attention Is All You Need' })
  assert.equal(value.ok, true)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].documentIds, [ID_A])
  assert.equal(calls[0].starred, true)
  assert.equal(value.papers[0].documentId, ID_A, '回执里带执行后的条目')

  await tool.execute({ action: 'star', paper: ID_A, starred: false })
  assert.equal(calls[1].starred, false)
})

test('papers 支持一次批量，重复引用只落一次', async () => {
  const { tool, calls } = toolOf()
  const value = await tool.execute({ action: 'status', papers: ['BERT', 'Devlin - 2019', ID_B], status: 'read' })
  assert.equal(value.ok, true)
  assert.deepEqual(calls[0].documentIds, [ID_B], '同一篇写三次只算一次')
  assert.equal(calls[0].status, 'read')
})

test('缺参数的动作在本地就拦下，不惊动宿主', async () => {
  const { tool, calls } = toolOf()
  const cases = [
    [{ action: 'rename', paper: ID_A }, /需要 name/],
    [{ action: 'file', paper: ID_A }, /需要 collection/],
    [{ action: 'tag', paper: ID_A }, /需要 tag/],
    [{ action: 'status', paper: ID_A, status: 'done' }, /unread \/ reading \/ read/],
    [{ action: 'citation', paper: ID_A, format: 'mla' }, /bibtex \/ apa \/ gb-t-7714/],
    [{ action: 'sort', mode: 'random' }, /added \/ title \/ opened/],
    [{ action: 'group-pin' }, /需要 group/],
    [{ action: 'star' }, /需要 paper 或 papers/],
    [{ action: 'nope' }, /不认识的 action/],
  ]
  for (const [args, pattern] of cases) {
    const value = await tool.execute(args)
    assert.equal(value.ok, false, JSON.stringify(args))
    assert.match(value.notice, pattern, JSON.stringify(args))
    assertNoExtraKeys(value)
  }
  assert.deepEqual(calls, [])
})

test('宿主报错时把原因说清，不抛到宿主', async () => {
  const { tool } = toolOf({ run: async () => { throw new Error('名称已被占用') } })
  const value = await tool.execute({ action: 'rename', paper: ID_A, name: '新名字' })
  assert.equal(value.ok, false)
  assert.match(value.notice, /名称已被占用/)
  assert.match(value.notice, /重命名/)
})

test('写操作只读一次库：宿主带回执行后的条目，不再整库回读', async () => {
  let views = 0
  const tool = createLibraryTool({
    view: async () => { views += 1; return { library: LIBRARY, items: PAPERS } },
    run: async () => ({ ok: true, items: [{ documentId: ID_A, item: { status: 'read', tags: ['nlp'], starred: true } }] }),
  })
  const value = await tool.execute({ action: 'status', paper: ID_A, status: 'read' })
  assert.equal(views, 1, '整库只读一次')
  assert.equal(value.papers[0].status, 'read', '回执用的是宿主带回的那一条，而不是写前的快照')
})

test('宿主返回的 failures 与本地失败合并，结果文案原样透出', async () => {
  const { tool } = toolOf({ run: async () => ({ ok: false, notice: '第 2 篇没有可写的正文', failures: ['b.pdf：没有 Markdown'] }) })
  const value = await tool.execute({ action: 'notes', papers: ['BERT'] })
  assert.equal(value.ok, false)
  assert.equal(value.notice, '第 2 篇没有可写的正文')
  assert.deepEqual(value.failures, ['b.pdf：没有 Markdown'])
})

test('summarizePaper 带上 sourceDir：有就给，没有不挂空键', () => {
  const withDir = summarizePaper({ ...PAPERS[0], sourceDir: 'C:\\papers\\attention' })
  assert.equal(withDir.sourceDir, 'C:\\papers\\attention')
  assert.equal('sourceDir' in summarizePaper(PAPERS[0]), false, '缺字段时不能挂 undefined')
})

test('bind 把文件夹原样交给宿主写路径，并按「新绑 / 已最新 / 库里没有」报账', async () => {
  const { tool, calls } = toolOf({
    run: async () => ({
      ok: true,
      scanned: 3,
      already: 1,
      bound: [{ documentId: ID_A, pdfName: 'a.pdf', sourceDir: 'C:\\papers\\attention' }],
      unknown: ['C:\\papers\\attention\\stranger.pdf'],
      failures: [],
    }),
  })
  const value = await tool.execute({ action: 'bind', dir: 'C:\\papers' })
  assert.equal(value.ok, true)
  assert.equal(value.action, 'bind')
  assert.equal(value.notice, '扫描 3 个 PDF：新绑定 1 篇，已是最新 1 篇，库里没有 1 个（先入库再绑）。')
  assert.deepEqual(ids(value.papers), [ID_A])
  assert.equal(value.papers[0].sourceDir, 'C:\\papers\\attention')
  assert.deepEqual(value.failures, ['C:\\papers\\attention\\stranger.pdf'])
  assertNoExtraKeys(value)
  // 只把 dir 原样交出去：扫描与写记录都在宿主，工具这边不碰文件系统。
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'bind')
  assert.equal(calls[0].dir, 'C:\\papers')
})

test('bind 没有 dir 就直接拒，不去猜工作目录', async () => {
  const { tool, calls } = toolOf()
  const value = await tool.execute({ action: 'bind' })
  assert.equal(value.ok, false)
  assert.match(value.notice, /需要 dir/)
  assert.equal(calls.length, 0, '参数不全不该走到宿主写路径')
})

test('bind 报出「还有多少条没有源目录」—— 这是它唯一能看见反方向的地方', async () => {
  const { tool } = toolOf({
    run: async () => ({
      ok: true, scanned: 1, already: 0, unknown: [], failures: [],
      bound: [{ documentId: ID_A, pdfName: 'a.pdf', sourceDir: 'C:\\papers\\a' }],
      unboundCount: 4,
    }),
  })
  const value = await tool.execute({ action: 'bind', dir: 'C:\\papers' })
  assert.match(value.notice, /另有 4 条记录没有源目录/)
  assert.match(value.notice, /unbound/)
})

test('bind 预演：dryRun 原样传到宿主，回执说清「没写记录」', async () => {
  const { tool, calls } = toolOf({
    run: async () => ({
      ok: true, dryRun: true, scanned: 2, already: 1, unknown: [], failures: [],
      bound: [{ documentId: ID_A, pdfName: 'a.pdf', sourceDir: 'C:\\papers\\a' }],
    }),
  })
  const value = await tool.execute({ action: 'bind', dir: 'C:\\papers', dryRun: true })
  assert.equal(calls[0].dryRun, true)
  assert.match(value.notice, /^（预演，未写记录）/)
  assert.match(value.notice, /会绑定 1 篇/)
  assert.doesNotMatch(value.notice, /另有/)
})

test('list unbound：只看没有可用源目录的，并分开报「未绑定」与「目录已不存在」', async () => {
  const items = [
    paper({ documentId: ID_A, sourceDir: 'C:\\papers\\a' }),
    paper({ documentId: ID_B, sourceDir: 'C:\\papers\\gone' }),
    paper({ documentId: ID_C, pdfName: 'Doe - 2020 - Never bound.pdf', item: { status: 'read', tags: [] } }),
  ]
  const { tool } = toolOf({ items, dirExists: async dir => dir === 'C:\\papers\\a' })
  const value = await tool.execute({ action: 'list', unbound: true })
  assert.equal(value.ok, true)
  assert.deepEqual(ids(value.papers), [ID_B, ID_C])
  assert.equal(value.total, 2)
  assert.match(value.notice, /未绑定 1 篇，目录已不存在 1 篇/)
  assert.match(value.notice, /只看没有可用源目录的/)
  assertNoExtraKeys(value)

  const clean = await toolOf({ items: [paper({ sourceDir: 'C:\\papers\\a' })], dirExists: async () => true })
    .tool.execute({ action: 'list', unbound: true })
  assert.equal(clean.ok, true)
  assert.deepEqual(clean.papers, [])
  assert.match(clean.notice, /每一条记录都有可用的源目录/)
})

test('list unbound：宿主不提供磁盘探针时只按「有没有 sourceDir」判，不假装知道磁盘', async () => {
  const items = [
    paper({ documentId: ID_A, sourceDir: 'C:\\papers\\a' }),
    paper({ documentId: ID_C, pdfName: 'Doe - 2020 - Never bound.pdf', item: { status: 'read', tags: [] } }),
  ]
  const { tool } = toolOf({ items })
  const value = await tool.execute({ action: 'list', unbound: true })
  assert.deepEqual(ids(value.papers), [ID_C])
})

test('rebind / unbind：改的是记录上的 sourceDir，回执按改写后的值给', async () => {
  const { tool, calls } = toolOf({
    run: async request => request.action === 'rebind'
      ? { ok: true, notice: '已把源目录指到 C:\\papers\\v3（文件夹里的 PDF 与库记录内容不同：库里的仍是旧那份，要换正文得重新入库）', sourceDir: 'C:\\papers\\v3' }
      : { ok: true, notice: '已解绑这篇的源目录（划线与笔记都在，没有动）。' },
  })

  const rebound = await tool.execute({ action: 'rebind', paper: ID_A, dir: 'C:\\papers\\v3' })
  assert.equal(rebound.ok, true)
  assert.equal(rebound.papers[0].sourceDir, 'C:\\papers\\v3', '回执要用改写后的值，不是这次调用开始时的快照')
  assert.match(rebound.notice, /内容不同/)
  assert.deepEqual(calls[0].documentIds, [ID_A])
  assert.equal(calls[0].dir, 'C:\\papers\\v3')
  assertNoExtraKeys(rebound)

  const unbound = await tool.execute({ action: 'unbind', paper: ID_A })
  assert.equal(unbound.ok, true)
  assert.equal('sourceDir' in unbound.papers[0], false, '解绑后不挂空键')
  assert.equal(calls[1].action, 'unbind')
})

test('rebind 没有 dir 就拒；unbind 不需要 dir', async () => {
  const { tool, calls } = toolOf()
  const missing = await tool.execute({ action: 'rebind', paper: ID_A })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /需要 dir/)
  assert.equal(calls.length, 0, '参数不全不该走到宿主写路径')

  const bare = await tool.execute({ action: 'unbind' })
  assert.equal(bare.ok, false)
  assert.match(bare.notice, /需要 paper/)
})

test('list unfiled：只看不属于任何集合的', async () => {
  const { tool } = toolOf()
  const value = await tool.execute({ action: 'list', unfiled: true })
  assert.equal(value.ok, true)
  // LIBRARY 里 c1 收了 A、c2 收了 B；C 在回收站里，默认视图本来就不列它。
  assert.deepEqual(ids(value.papers), [])
  assert.match(value.notice, /每一条记录都归了集合/)

  const items = [paper(), paper({ documentId: ID_C, pdfName: 'Doe - 2020 - Loose.pdf', item: { status: 'read', tags: [] } })]
  const mixed = await toolOf({ items }).tool.execute({ action: 'list', unfiled: true })
  assert.deepEqual(ids(mixed.papers), [ID_C])
  assert.match(mixed.notice, /只看不属于任何集合的/)
  assertNoExtraKeys(mixed)
})

test('list compact：省掉路径与作者，但**保留**批量操作需要的状态字段', async () => {
  // 🔴 旧实现只回 paper / documentId / collections，于是「哪些还没读、哪些打了标」这类
  // 批量操作拿到的是一张 id 列表 —— 仍然要再来一次完整 list，compact 就白省了。
  // status / tags / starred 都是短值，73 篇合计几 KB，不该和路径一起被砍。
  const { tool } = toolOf()
  const value = await tool.execute({ action: 'list', compact: true })
  assert.equal(value.ok, true)
  assert.equal(value.papers[0].documentId, ID_A)
  assert.equal(value.papers[0].paper, 'Vaswani - 2017 - Attention Is All You Need.pdf')
  assert.deepEqual(value.papers[0].collections, ['综述'])
  // 贵且批量操作不需要的字段仍然不出现。
  assert.equal('markdownPath' in value.papers[0], false, 'compact 不带路径')
  assert.equal('authors' in value.papers[0], false, 'compact 不带作者')
  assert.equal('sourceDir' in value.papers[0], false, 'compact 不带工作区目录')
  assertNoExtraKeys(value)
})

test('list compact 带上 status / tags / starred：批量操作不必再拉全量', async () => {
  const items = [
    paper({ item: { status: 'reading', tags: ['事实', '用户'], starred: true } }),
  ]
  const { tool } = toolOf({ items })
  const value = await tool.execute({ action: 'list', compact: true })
  assert.equal(value.papers[0].status, 'reading')
  assert.deepEqual(value.papers[0].tags, ['事实', '用户'])
  assert.equal(value.papers[0].starred, true)
  assertNoExtraKeys(value)
})

test('tags：全库标签计数，按篇数降序，回收站里的不算', async () => {
  const items = [
    paper({ item: { status: 'reading', tags: ['事实', '用户'] } }),
    paper({ documentId: ID_B, pdfName: 'B.pdf', item: { status: 'unread', tags: ['事实'] } }),
    paper({ documentId: ID_C, pdfName: 'C.pdf', item: { status: 'read', tags: ['事实'], trashed: true } }),
  ]
  const { tool } = toolOf({ items })
  const value = await tool.execute({ action: 'tags' })
  assert.equal(value.ok, true)
  assert.deepEqual(value.tags, [{ tag: '事实', count: 2 }, { tag: '用户', count: 1 }])
  assert.match(value.notice, /共 2 个标签/)
  assertNoExtraKeys(value)

  const empty = await toolOf({ items: [paper({ item: { status: 'read', tags: [] } })] }).tool.execute({ action: 'tags' })
  assert.equal(empty.ok, true)
  assert.equal(empty.tags, undefined, '没有标签就不挂空数组')
  assert.match(empty.notice, /还没有任何标签/)
})

test('tag-rename：全库改名交给宿主同一个实现，回执按成功篇数', async () => {
  const { tool, calls } = toolOf({
    run: async () => ({ ok: true, succeeded: [ID_A, ID_B], failures: [] }),
  })
  const value = await tool.execute({ action: 'tag-rename', from: 'Fact', to: '事实' })
  assert.equal(value.ok, true)
  assert.match(value.notice, /把「Fact」改成「事实」：2 篇/)
  assert.equal(calls[0].action, 'tag-rename')
  assert.equal(calls[0].tag, 'Fact')
  assert.equal(calls[0].next, '事实')
  assertNoExtraKeys(value)

  const missing = await tool.execute({ action: 'tag-rename', from: 'Fact' })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /需要 to/)
})

test('collection-remove 透传 trashItems；默认只删集合不动论文', async () => {
  const withTrash = toolOf({ run: async () => ({ ok: true, succeeded: [ID_A], failures: [] }) })
  const value = await withTrash.tool.execute({ action: 'collection-remove', collection: '综述', trashItems: true })
  assert.equal(value.ok, true)
  assert.equal(withTrash.calls[0].trashItems, true)
  assert.match(value.notice, /移入了回收站/)

  const plain = toolOf({ run: async () => ({ ok: true, succeeded: [], failures: [] }) })
  await plain.tool.execute({ action: 'collection-remove', collection: '综述' })
  assert.equal(plain.calls[0].trashItems, false)
})

test('collection-merge / collection-move-items：来源集合折成 id 再交给宿主', async () => {
  const merge = toolOf({ run: async () => ({ ok: true, merged: 3 }) })
  const value = await merge.tool.execute({ action: 'collection-merge', collection: '综述', from: '综述 / Transformer' })
  assert.equal(value.ok, true)
  assert.equal(merge.calls[0].sourceCollectionId, 'c2', '来源集合按全路径折成 id')
  assert.equal(merge.calls[0].collectionId, 'c1')
  // 回归：名字也要一起往下传。宿主侧的回执文案是「已把「X」并入目标集合」，
  // 只带 id 时那句话印出来是空引号（tool-host 读 request.from）。
  assert.equal(merge.calls[0].from, '综述 / Transformer', '来源集合的名字要透传到宿主')
  assert.match(value.notice, /新增 3 篇/)

  const move = toolOf({ run: async () => ({ ok: true, succeeded: [ID_A] }) })
  const moved = await move.tool.execute({ action: 'collection-move-items', collection: '综述', from: 'Transformer', papers: [ID_A], keepInSource: true })
  assert.equal(moved.ok, true)
  assert.equal(move.calls[0].keepInSource, true)
  assert.match(moved.notice, /保留在来源集合/)

  const missing = await merge.tool.execute({ action: 'collection-merge', collection: '综述' })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /需要 from/)
})

test('get 能查到回收站里的记录，但要说清自己在看一条回收站里的', async () => {
  const { tool } = toolOf()
  const live = await tool.execute({ action: 'get', paper: ID_A })
  assert.equal(live.ok, true)
  assert.equal(live.notice, '论文信息如下。')
  assert.equal(live.papers[0].trashed, undefined)

  const trashed = await tool.execute({ action: 'get', paper: ID_C })
  assert.equal(trashed.ok, true)
  assert.equal(trashed.papers[0].trashed, true)
  assert.match(trashed.notice, /在回收站里/)
  assertNoExtraKeys(trashed)
})

// 🔴 用户看到的是资源管理器里的文件夹名。判据里没有 sourceDir 这一项时，
// 「2023 - Generative Agents- Interactive Simulacra of Human…」永远「找不到」。
test('get 认工作区里的论文文件夹名（resolveIds 必须把 sourceDir 带进判据）', async () => {
  const items = [
    paper({
      pdfName: 'Generative Agents - Interactive Simulacra of Human Behavior.pdf',
      title: 'Generative Agents: Interactive Simulacra of Human Behavior',
      sourceDir: 'C:\\papers\\2023 - Generative Agents- Interactive Simulacra of Human…',
    }),
    paper({
      documentId: ID_B,
      pdfName: 'Devlin - 2019 - BERT.pdf',
      title: 'BERT',
      sourceDir: 'C:\\papers\\2019 - BERT',
    }),
  ]
  const { tool } = toolOf({ items })
  for (const reference of [
    '2023 - Generative Agents- Interactive Simulacra of Human…',
    'Generative Agents- Interactive Simulacra of Human…',
    'Generative Agents: Interactive Simulacra of Human Behavior',
  ]) {
    const hit = await tool.execute({ action: 'get', paper: reference })
    assert.equal(hit.ok, true, reference)
    assert.equal(hit.papers[0].documentId, ID_A, reference)
  }
})

// get 与 citation 必须是同一套值：记录里缺作者/年份时，两边都要按文件名补齐。
test('get 用与 citation 相同的派生元数据补齐作者与年份', async () => {
  const items = [
    paper({
      pdfName: 'Prateek Chhikara et al. - 2025 - Mem0- Building Production-Ready AI Agents.pdf',
      title: 'Mem0',
      authors: [],
      year: '',
    }),
  ]
  const { tool } = toolOf({ items })
  const value = await tool.execute({ action: 'get', paper: 'Mem0' })
  assert.equal(value.ok, true)
  assert.deepEqual(value.papers[0].authors, ['Prateek Chhikara'])
  assert.equal(value.papers[0].year, '2025')
  assert.equal(value.papers[0].authorsEtal, true, '名单不完整时必须标记，不能假装单作者')
  assert.match(value.notice, /按文件名或正文补出来/)
  assertNoExtraKeys(value)
})

// 宿主给了 metadataOf 就必须用它 —— 那是与 citation **同一个函数**，两边不可能再漂。
// 自拼输入时同一条 Mem0 在 citation 是 5 位作者、在 get 只有首位并标「等」（实测 19/73 漂）。
test('get 走宿主提供的 metadataOf，不自己拼输入', async () => {
  const FIVE = ['Prateek Chhikara', 'Dev Khant', 'Saket Aryan', 'Taranjeet Singh', 'Deshraj Yadav']
  let asked = null
  const { tool } = toolOf({
    metadataOf: async documentId => {
      asked = documentId
      return { authors: FIVE, year: '2025', etal: false, filledAuthors: true, filledYear: true }
    },
  })
  const value = await tool.execute({ action: 'get', paper: 'Attention Is All You Need' })
  assert.equal(value.ok, true)
  assert.equal(asked, ID_A, '按 documentId 问宿主')
  assert.deepEqual(value.papers[0].authors, FIVE)
  assert.equal(value.papers[0].authorsEtal, undefined, '完整名单不能标「等」')
  assert.equal(value.papers[0].year, '2025')
  assert.match(value.notice, /补出来/)
})

test('list order：单次覆盖排序，置顶恒定在最前，时间缺失排最后', async () => {
  const items = [
    paper({ documentId: ID_A, pdfName: 'B - old.pdf', item: { status: 'read', tags: [], added: '2026-01-01T00:00:00.000Z', lastOpened: '2026-01-02T00:00:00.000Z' } }),
    paper({ documentId: ID_B, pdfName: 'A - new.pdf', item: { status: 'read', tags: [], added: '2026-03-01T00:00:00.000Z', lastOpened: '2026-05-01T00:00:00.000Z' } }),
    paper({ documentId: ID_C, pdfName: 'C - none.pdf', item: { status: 'read', tags: [] } }),
    paper({ documentId: 'd'.repeat(64), pdfName: 'Z - pinned.pdf', item: { status: 'read', tags: [], pinned: true, added: '2025-01-01T00:00:00.000Z' } }),
  ]
  const { tool } = toolOf({ items, library: {} })

  // added：新的在前；置顶的在最前；没有 added 的排最后。
  const added = await tool.execute({ action: 'list', order: 'added' })
  assert.deepEqual(ids(added.papers), ['d'.repeat(64), ID_B, ID_A, ID_C])
  assert.equal(added.order, 'added')
  assert.match(added.notice, /按 added 排/)

  const byTitle = await tool.execute({ action: 'list', order: 'title' })
  assert.deepEqual(byTitle.papers.map(row => row.paper), ['Z - pinned.pdf', 'A - new.pdf', 'B - old.pdf', 'C - none.pdf'])

  const opened = await tool.execute({ action: 'list', order: 'opened' })
  assert.deepEqual(ids(opened.papers), ['d'.repeat(64), ID_B, ID_A, ID_C], '按最后打开时间倒序')

  // 不给 order 时用全局设置，回执里照样说清用的是哪个。
  const fallback = await toolOf({ items, library: { sort: 'title' } }).tool.execute({ action: 'list' })
  assert.equal(fallback.order, 'title')
  assert.doesNotMatch(fallback.notice, /按 title 排/, '没显式要求时不念排序')
  assertNoExtraKeys(fallback)

  const bad = await tool.execute({ action: 'list', order: '最近' })
  assert.equal(bad.ok, false)
  assert.match(bad.notice, /order 只能是/)
})

test('sortEntries 与面板 librarySort 同一条规则', () => {
  const entries = [
    { documentId: ID_A, pdfName: 'b.pdf', item: { added: '2026-01-01T00:00:00.000Z' } },
    { documentId: ID_B, pdfName: 'a.pdf', item: { added: '2026-02-01T00:00:00.000Z', pinned: true } },
    { documentId: ID_C, pdfName: 'c.pdf', item: {} },
  ]
  assert.deepEqual(sortEntries(entries, 'added').map(row => row.documentId), [ID_B, ID_A, ID_C])
  assert.deepEqual(sortEntries(entries, 'title').map(row => row.documentId), [ID_B, ID_A, ID_C])
  // 不改入参。
  assert.deepEqual(entries.map(row => row.documentId), [ID_A, ID_B, ID_C])
  // 两处各写一份 SORT_MODES（模型看得到的 enum 与库层落盘的值必须是同一串）。
  assert.deepEqual([...TOOL_SORT_MODES], [...SORT_MODES])
})

test('sortEntries:年份两档与面板同一条规则 —— 置顶最前、缺年份两个方向都最后', () => {
  const ID_D = 'd'.repeat(64)
  const row = (id, year, extra = {}) => ({ documentId: id, pdfName: id + '.pdf', year, item: extra })
  const rows = [row(ID_A, '2012'), row(ID_B, '2020', { pinned: true }), row(ID_C, ''), row(ID_D, '1999')]
  assert.deepEqual(sortEntries(rows, 'year-desc').map(r => r.documentId), [ID_B, ID_A, ID_D, ID_C])
  assert.deepEqual(sortEntries(rows, 'year-asc').map(r => r.documentId), [ID_B, ID_D, ID_A, ID_C])
})




