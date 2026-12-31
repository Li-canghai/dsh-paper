/**
 * 论文库：分组 / 排序的纯函数，加主栏三栏视图（P7）的真实渲染。
 *
 * 🔴 这一版重写了 P6 的断言。P6 的文献库住在右侧栏 tab 里、走「库 → 详情 → 阅读」三段；
 * 用户对照 EasyRead 实物裁定那个格局不对：**文献库该在主栏**（conversation.view 标签），
 * 右栏 tab 只放译文（D111–D113）。于是旧的三段渲染用例连同它们描述的行为一起删掉，
 * 换成主栏三栏的行为断言 —— 测试描述行为，行为换了测试跟着换。
 *
 * 风险仍集中在纯函数那三处（分组口径、排序、降级），渲染侧新钉的是：
 *   1. 三栏各自的根节点与计数；点分类只筛中栏；
 *   2. 拖拽落点**决定做什么**（状态桶=改状态、星标=加星标、自建分类=加标签）；
 *   3. 右键菜单的每一项都真的发出对应请求；
 *   4. 「打开论文」= 打开右栏 + 选中译文标签 + 主栏换原页（一个动作三件事，缺一不可）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  createPrimitivesStub,
  createReactStub,
  loadClient,
  mountPaperPanel,
  mountLibraryView,
  stubClientFetch,
} from './helpers.mjs'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)

const paper = (id, extra = {}) => ({
  id,
  pdfName: `${id[0]}x.pdf`,
  pdfPath: `C:\\p\\${id[0]}x.pdf`,
  markdownPath: `C:\\p\\analysis\\${id[0]}x.md`,
  available: true,
  outlineText: '- 章节',
  ...extra,
})

const snapshot = documents => ({
  documents,
  jobs: [],
  selection: { documentIds: documents.map(document => document.id), desired: [], delivered: [], deliveredUnavailable: [] },
  progress: { total: documents.length, finished: documents.length, running: 0, pending: 0, blocked: 0, percent: 100 },
  queue: { pending: 0, running: 0 },
  mineru: { configured: true, status: 'configured' },
})

const item = (extra = {}) => ({
  schemaVersion: 1,
  starred: false,
  pinned: false,
  status: 'unread',
  tags: [],
  added: '2026-10-01T00:00:00.000Z',
  lastOpened: null,
  trashed: false,
  trashedAt: null,
  ...extra,
})

const entry = (id, extra = {}) => ({
  documentId: id,
  pdfName: `${id[0]}x.pdf`,
  pdfPath: `C:\\p\\${id[0]}x.pdf`,
  markdownPath: `C:\\p\\analysis\\${id[0]}x.md`,
  available: true,
  item: item(extra),
})

/**
 * 宿主 /library 的响应。
 *
 * 🔴 面板现在读的是**服务端分页**那一份：左栏的六个视图计数、各集合/保存搜索/未归档的篇数、
 * 最近阅读、标签候选都由宿主数出来（见 lib/library-catalog.js 的 facetsOf），不再从
 * `items` 里算。所以这份桩必须按同一条契约给数 —— 否则测试会让「拿当前页数一数」
 * 那种错误重新变成绿灯。
 *
 * 这里按「一个假库」把数算出来：items 就是全部条目（旧桩的语义），scope 计数从中统计。
 */
const libraryBody = (items, extra = {}) => {
  const live = items.filter(entry => entry?.item?.trashed !== true)
  const count = predicate => items.filter(predicate).length
  const scopes = {}
  for (const row of extra.library?.collections ?? []) {
    scopes['collection:' + row.id] = items.filter(entry => (row.documentIds ?? []).includes(entry.documentId)).length
  }
  // 未归档的数是「不属于任何集合」，与 filterLibrary 的 unfiled 分支同一口径。
  for (const row of extra.library?.savedSearches ?? []) scopes['search:' + row.id] = 0
  scopes['view:unfiled'] = count(entry => !new Set((extra.library?.collections ?? []).flatMap(row => row.documentIds ?? [])).has(entry.documentId))
  return {
    library: { schemaVersion: 1, categories: [], sort: 'added' },
    items,
    total: items.length,
    readStatuses: ['unread', 'reading', 'read'],
    sortModes: ['added', 'title', 'opened'],
    maxCategories: 50,
    counts: {
      all: live.length,
      unread: count(entry => entry?.item?.trashed !== true && (entry?.item?.status ?? 'unread') === 'unread'),
      reading: count(entry => entry?.item?.trashed !== true && entry?.item?.status === 'reading'),
      read: count(entry => entry?.item?.trashed !== true && entry?.item?.status === 'read'),
      starred: count(entry => entry?.item?.trashed !== true && entry?.item?.starred === true),
      trashed: count(entry => entry?.item?.trashed === true),
    },
    scopes,
    // 🔴 真实宿主查的是**全库**（facetsOf 的 `WHERE trashed=0 AND opened IS NOT NULL ORDER BY opened DESC`），
    // 与当前页无关。这里默认仍按 items 算，但允许调用方用 `extra.recent` 直接给全库口径的结果 ——
    // 否则「最近阅读里的论文不在当前页」这一类缺陷会被桩遮住：桩按页算，页外的条目永远不出现在 recent 里。
    recent: Array.isArray(extra.recent) ? extra.recent
      : live.filter(entry => typeof entry?.item?.lastOpened === 'string' && entry.item.lastOpened !== '')
        .sort((left, right) => String(right.item.lastOpened).localeCompare(String(left.item.lastOpened))).slice(0, 8),
    tags: [...new Map(live.flatMap(entry => entry?.item?.tags ?? []).map(tag => [String(tag).toLowerCase(), tag])).entries()]
      .map(([key, tag]) => ({ tag, count: live.filter(entry => (entry?.item?.tags ?? []).some(value => String(value).toLowerCase() === key)).length })),
    ...extra,
  }
}

/**
 * 模拟宿主的 /library 筛选（见 lib/library-catalog.js 的 compile）。
 *
 * 只实现面板真正会发的几项：集合 / 视图 / 回收站 / 阅读状态 / 标签交集 / 文字子串。
 * 排序交给输入的既有次序，不在这里做 —— 这些用例关心的是"筛出了哪些"。
 */
function filterLibrary(items, query, library = {}) {
  const selection = JSON.parse(query.get('selection') ?? '{"kind":"view","name":"all"}')
  const status = query.get('status') ?? ''
  const tags = JSON.parse(query.get('tags') ?? '[]')
  const text = String(query.get('query') ?? '').trim().toLowerCase()
  // 集合成员表在 library 里（宿主的 memberIds 读的也是它）。取不到就当作空集 ——
  // 不能 return true，那会让「点集合只剩一篇」变成「点了没反应」还照样通过。
  const members = selection.kind === 'collection'
    ? new Set((library.collections ?? []).find(row => row.id === selection.name)?.documentIds ?? [])
    : null
  return items.filter(entry => {
    const item = entry?.item ?? {}
    const trashed = item.trashed === true
    if (selection.kind === 'trash' ? !trashed : trashed) return false
    if (members !== null) return members.has(entry.documentId)
    // 「未分类」= 不属于任何集合。宿主用 NOT IN 表达（见 compile 的 unfiled 分支），这里同义。
    if (selection.name === 'unfiled') {
      const filed = new Set((library.collections ?? []).flatMap(row => row.documentIds ?? []))
      return !filed.has(entry.documentId)
    }
    if (['unread', 'reading', 'read'].includes(selection.name) && (item.status ?? 'unread') !== selection.name) return false
    if (selection.name === 'starred' && item.starred !== true) return false
    if (status !== '' && (item.status ?? 'unread') !== status) return false
    for (const tag of tags) if (!(item.tags ?? []).some(value => String(value).toLowerCase() === String(tag).toLowerCase())) return false
    if (text !== '') {
      const hay = [entry.pdfName, entry.title, ...(item.tags ?? [])].filter(Boolean).join(' ').toLowerCase()
      if (!hay.includes(text)) return false
    }
    return true
  })
}

test('libraryGroups 把回收站单独分开,不进任何正常分组', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const groups = client.libraryGroups([
    entry(A, { starred: true, status: 'reading', tags: ['RL'] }),
    entry(B, { trashed: true, starred: true, tags: ['RL'] }),
  ])
  assert.deepEqual(groups.starred.map(e => e.documentId), [A], '回收站里的不进星标组')
  assert.deepEqual(groups.reading.map(e => e.documentId), [A])
  assert.deepEqual(groups.trashed.map(e => e.documentId), [B])
  assert.deepEqual([...groups.tags.keys()], ['RL'], '回收站里的标签也不进标签组')
  assert.deepEqual(groups.tags.get('RL').map(e => e.documentId), [A])
})

test('libraryGroups:星标 / 置顶 / 状态 / 标签是四个独立维度,一篇可同时在多组', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const groups = client.libraryGroups([entry(A, { starred: true, pinned: true, status: 'read', tags: ['RL', '待读'] })])
  assert.deepEqual(groups.starred.map(e => e.documentId), [A])
  assert.deepEqual(groups.pinned.map(e => e.documentId), [A])
  assert.deepEqual(groups.read.map(e => e.documentId), [A])
  assert.deepEqual([...groups.tags.keys()].sort(), ['RL', '待读'])
})

test('libraryGroups 对坏数据降级:非数组、缺字段、未知 status 一律按未读', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  assert.deepEqual(client.libraryGroups(null).unread, [])
  assert.deepEqual(client.libraryGroups([null, 42, 'x']).unread, [])
  const groups = client.libraryGroups([{ documentId: A, item: { status: '胡说', tags: 'RL' } }])
  assert.deepEqual(groups.unread.map(e => e.documentId), [A], '未知状态退回未读')
  assert.deepEqual([...groups.tags.keys()], [], '非数组 tags 不产生标签组')
})

test('librarySort:置顶恒定在最前,与排序方式无关', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const rows = [entry(A, { added: '2026-10-05T00:00:00.000Z' }), entry(B, { added: '2026-10-01T00:00:00.000Z', pinned: true })]
  for (const mode of ['added', 'title', 'opened']) {
    assert.equal(client.librarySort(rows, mode)[0].documentId, B, `${mode} 下置顶仍在最前`)
  }
})

test('librarySort:三种方式各自的次序;认不出的方式退回最近加入', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const rows = [
    entry(A, { added: '2026-10-01T00:00:00.000Z', lastOpened: '2026-10-09T00:00:00.000Z' }),
    entry(B, { added: '2026-10-05T00:00:00.000Z', lastOpened: '2026-10-02T00:00:00.000Z' }),
  ]
  assert.deepEqual(client.librarySort(rows, 'added').map(e => e.documentId), [B, A])
  assert.deepEqual(client.librarySort(rows, 'opened').map(e => e.documentId), [A, B])
  assert.deepEqual(client.librarySort(rows, '胡说').map(e => e.documentId), [B, A], '认不出退回最近加入')
  assert.deepEqual(rows.map(e => e.documentId), [A, B], '排序不改入参')
})

test('librarySort:时间缺失排在最后,不当成"很久以前"', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const rows = [entry(A, { added: '' }), entry(B, { added: '2026-10-05T00:00:00.000Z' })]
  assert.deepEqual(client.librarySort(rows, 'added').map(e => e.documentId), [B, A])
})

test('librarySort:年份两档按出版年份排,缺年份的恒排最后(升序也不例外)', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub())
  const C = 'c'.repeat(64)
  const D = 'd'.repeat(64)
  const E = 'e'.repeat(64)
  // year 挂在**条目**上（宿主 libraryItems 的字段），不在 item.json 里。
  const row = (id, year, extra = {}) => ({ ...entry(id, extra), year })
  const rows = [row(A, '2012'), row(B, '2020'), row(C, ''), row(D, '1999'), row(E, '2005', { pinned: true })]
  // 置顶（E）恒定最前；缺年份（C）两个方向都在最后 —— 升序时把它顶到最前等于宣称「它最早」。
  assert.deepEqual(client.librarySort(rows, 'year-desc').map(e => e.documentId), [E, B, A, D, C], '新 → 旧')
  assert.deepEqual(client.librarySort(rows, 'year-asc').map(e => e.documentId), [E, D, A, B, C], '旧 → 新')
  assert.deepEqual(rows.map(e => e.documentId), [A, B, C, D, E], '排序不改入参')
})


// ---------- P7：主栏文献库（三栏） ----------

const settle = () => new Promise(resolve => setImmediate(resolve))
/**
 * 让面板把「渲染期检测到的筛选变化」发出去并拿到结果。
 *
 * 筛选现在由宿主做（客户端手里只有一页，不自己筛），而检测发生在**渲染期**
 * （替身不跑 effect，见 D97）。替身又不会自动重渲染 —— 所以「改了筛选」要
 * 走两轮：这一轮发现变化并发请求，等它回来，再渲染一次才看得见新列表。
 */
async function refilter(render, rounds = 3) {
  for (let round = 0; round < rounds; round += 1) { render(); await settle() }
  return render()
}
const findNodes = (node, predicate, out = []) => {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { node.forEach(child => findNodes(child, predicate, out)); return out }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  findNodes(node.children, predicate, out)
  return out
}
const hasClass = (node, name) => String(node?.props?.className ?? '').split(' ').includes(name)
const byClass = (tree, name) => findNodes(tree, node => hasClass(node, name))[0]
const byLabel = (tree, label) => findNodes(tree, node => node?.props?.['aria-label'] === label)[0]
const byText = (tree, text) => findNodes(tree, node => String(node?.children?.[0] ?? '') === text)[0]
// 下拉：先点触发按钮，再从宿主 Menu 的浮层里挑一项（D198）。
// 菜单根由替身展开成一个 span，开着的列表是里面的 [role="menu"]。
const openMenu = tree => findNodes(tree, node => node?.props?.role === 'menu')[0]
const chooseSelect = (render, label, optionLabel) => {
  byLabel(render(), label).props.onClick()
  const menu = openMenu(render())
  assert.ok(menu, '下拉浮层要出现：' + label)
  byText(menu, optionLabel).props.onClick()
}
const rowsIn = (tree, container) => findNodes(byClass(tree, container), node => hasClass(node, 'paper-lib-row') || hasClass(node, 'paper-cat-row'))
const libRows = tree => rowsIn(tree, 'paper-lib-rows')
const catRows = tree => rowsIn(tree, 'paper-lib-cats')
const texts = node => {
  if (node === null || node === undefined || typeof node === 'boolean') return []
  if (Array.isArray(node)) return node.flatMap(texts)
  if (typeof node === 'object') return texts(node.children)
  return [String(node)]
}
const textOf = node => texts(node).join('')
const catWith = (tree, needle) => catRows(tree).find(row => textOf(row).includes(needle))
const CATEGORY_LIBRARY = { schemaVersion: 2, collections: [{ id: 'stats', name: '统计', parentId: null, documentIds: [A] }], savedSearches: [], tagColors: [], hidden: [], pinned: [], sort: 'added', collectionsMigrated: true }
// 只取**写**请求：GET /library 也在 calls 里（它的 body 是 null），把它算进来会数错。
const libPosts = calls => calls.filter(call => call.path === '/library' && call.body !== null)

/**
 * 挂主栏视图并把库读进来。
 *
 * 首次加载走 `client.loadLibraryView()` —— 它与生产里那条挂载 effect 是**同一个入口**
 * （替身不跑 effect，见 D97），不为测试另开一扇门。
 */
async function openLibrary(t, { items = [entry(A)], documents = [paper(A)], desired = [], extra = {}, paths = [], translationQueue = null, translationPaused = false, blocked = 0, parseQueue = { pending: 0, running: 0 }, parseProgress, jobs = [], stateSequence = null, translate = null, translateBatch = null, translateRetry = null, rename = null, metadata = null, batchPage = null, nextWindow = null } = {}) {
  const React = createReactStub()
  // 带 ResizeObserver 时 useReaderWidth 不挂 window.resize 兜底，所以这里不必给 addEventListener 桩。
  const { client } = loadClient(React)
  // /state 可以按次给不同快照：入队 200 之后「结算成失败」是**下一次**轮询才看得见的事实，
  // 固定返回值测不出这条时间线（P12）。序列用尽后固定回最后一条。
  let stateCall = 0
  const calls = stubClientFetch(t, {
    '/state': () => {
      if (Array.isArray(stateSequence) && stateSequence.length > 0) {
        const next = stateSequence[Math.min(stateCall, stateSequence.length - 1)]
        stateCall += 1
        return next
      }
      const base = snapshot(documents)
      return {
        ...base,
        jobs,
        queue: parseQueue,
        progress: parseProgress === undefined ? base.progress : parseProgress,
        translationQueue: translationQueue ?? { pending: 0, running: 0 },
        // blocked 也算在 total 里（宿主口径：total 是这次范围的全部论文，卡住的同样占一个名额）。
        translationProgress: translationQueue === null ? null : { total: translationQueue.pending + translationQueue.running + blocked, finished: 0, pending: translationQueue.pending, running: translationQueue.running, blocked, percent: 0 },
        translationPaused,
      }
    },
    // 宿主按 ?sessionId= 把注入集合附在库响应上（主栏批量条的注入按钮读它）。
    // 筛选按**请求里的参数**做，与宿主的 SQL 同口径：面板现在发出筛选、自己不筛，
    // 桩若无视参数就会让「筛选后列表变短」的用例看着通过。
    '/next-window': (_, query) => nextWindow?.(query) ?? {},
    '/next-list': (_, params) => ({ items: [{ documentId: A, blockId: 'search-match', title: 'Match', snippet: 'orchard ' + params.get('offset') }],
      offset: Number(params.get('offset')), query: params.get('query'), limit: 32, total: 33 }),
    '/library': (body, query) => {
      const filtered = filterLibrary(items, query, extra.library)
      const base = libraryBody(filtered, extra)
      if (query?.get('allIds') === '1') return batchPage ? batchPage(query) : { ...base, injectedIds: desired }
      const limit = Number(query?.get('limit') ?? 50) || 50
      const offset = Number(query?.get('offset') ?? 0) || 0
      return { ...base, items: filtered.slice(offset, offset + limit), injectedIds: desired }
    },
    '/selection': body => ({
      selection: { desired: body.selected ? [...new Set([...desired, ...body.documentIds])] : desired.filter(id => !body.documentIds.includes(id)) },
      updated: body.documentIds.length,
      unchanged: 0,
      skipped: 0,
      failures: [],
    }),
    '/add': () => ({ document: { id: A } }),
    '/pick': () => ({ paths }),
    '/export': () => ({ text: '(引用)' }),
    '/translate': () => (translate === null ? {} : translate()),
    '/translate-batch': () => (translateBatch === null ? { scanned: 0, queued: 0, blocks: 0, unchanged: 0, skipped: 0, failures: [] } : translateBatch()),
    '/translate-retry': () => (translateRetry === null ? { scanned: 0, queued: 0, blocks: 0, unchanged: 0, skipped: 0, failures: [] } : translateRetry()),
    // 默认回一条"改成了"的成功体：键入改名那条用例只关心请求发得对不对。
    '/rename': () => (rename === null ? { documentId: A, renamed: true, pdfName: 'My Own Name.pdf', source: 'typed' } : rename()),
    '/metadata': body => metadata?.(body) ?? {},
  })
  const mount = mountLibraryView(client, React)
  const { render, opened } = mount
  await client.loadLibraryView()
  await client.loadQueueView()
  await settle()
  // 「切到别处再切回来」有两种真实形态，两条都留了入口：
  //   unmount —— 宿主只渲染当前标签，切走即整块卸载（hook 状态消失），再挂回来；
  //   remount —— 连同客户端半整份重新装载，等价于刷新页面（只剩端上那份记忆）。
  return {
    React, client, render, calls, opened,
    View: mount.View,
    unmount: () => React.unmount(mount.View),
    remount: () => mountLibraryView(client, React).render(),
  }
}

test('独立库目录也使用主栏布局，滚动区末尾避开输入框', async t => {
  const nextPage = { items: [], total: 0, offset: 0, limit: 32 }
  const { React, render } = await openLibrary(t, { items: [], extra: { nextPage } })
  React.useLayoutEffect = React.useEffect
  const view = render()
  const root = React.render(view.type, view.props)
  assert.equal(root.props['data-paper-main'], '')
  assert.equal(root.props['data-conversation-composer-overlay'], undefined)
  assert.equal(byClass(root, 'paper-next-scroll').props.role, 'region')
})

test('主栏视图:三栏骨架 + 固定桶与自建分类各自带计数', async t => {
  const { render } = await openLibrary(t, {
    items: [entry(A, { tags: ['统计'] }), entry(B, { status: 'read', starred: true })],
    extra: { library: CATEGORY_LIBRARY },
  })
  const tree = render()
  assert.equal(byClass(tree, 'paper-lib')?.props['data-dsh-paper'], true, '根节点带 data-dsh-paper（--paper-* 变量挂在它上面）')
  assert.equal(tree.props['data-paper-main'], '')
  assert.equal(tree.props['data-conversation-composer-overlay'], undefined)
  assert.ok(byClass(tree, 'paper-lib-cats'), '左栏是分类栏')
  assert.ok(byClass(tree, 'paper-lib-list'), '中栏是论文列表')
  assert.ok(byClass(tree, 'paper-lib-side'), '右栏是详情')
  assert.ok(textOf(catWith(tree, '全部')).includes('2'), '「全部」带计数')
  assert.ok(textOf(catWith(tree, '已读')).includes('1'), '「已读」带计数')
  assert.ok(textOf(catWith(tree, '星标')).includes('1'), '「星标」带计数')
  assert.ok(textOf(catWith(tree, '统计')).includes('1'), '自建分类带计数')
  assert.equal(libRows(tree).length, 2, '中栏列出两篇')
})

test('点分类只筛中栏；点论文行右栏出信息与按钮', async t => {
  const { render } = await openLibrary(t, {
    items: [entry(A, { tags: ['统计'] }), entry(B)],
    extra: { library: CATEGORY_LIBRARY },
  })
  assert.equal(libRows(render()).length, 2)
  catWith(render(), '统计').props.onClick()
  // 筛选已搬到宿主：点分类只改 scope，检测在渲染期、请求异步，两轮之后才看得见新列表。
  await refilter(render)
  assert.equal(libRows(render()).length, 1, '只剩这个分类里的一篇')
  assert.ok(textOf(libRows(render())[0]).includes('ax.pdf'))
  assert.ok(textOf(byClass(render(), 'paper-lib-side')).includes('选择论文以查看详情'), '未选中时右栏是空态')
  libRows(render())[0].props.onClick()
  assert.ok(textOf(byClass(render(), 'paper-lib-side')).includes('论文操作'), '选中后右栏出操作分组')
})

/**
 * 一份带子集合的分类夹具：收起父集合这条路径要有后代才看得出来。
 */
const NESTED_LIBRARY = {
  schemaVersion: 2,
  collections: [
    { id: 'stats', name: '统计', parentId: null, documentIds: [A] },
    { id: 'sub', name: '子集', parentId: 'stats', documentIds: [B] },
  ],
  savedSearches: [], tagColors: [], hidden: [], pinned: [], sort: 'added', collectionsMigrated: true,
}

/**
 * 装一层内存版 localStorage。
 *
 * 视图偏好记忆在端上留了一份（刷新页面也要回到原处），Node 默认没有 localStorage，
 * 这里给最小实现：只有 get/set/remove，够覆盖读写两条路径。用例之间靠 t.after 清干净。
 */
function stubLocalStorage(t, entries = {}) {
  const disk = new Map(Object.entries(entries))
  const real = globalThis.localStorage
  globalThis.localStorage = {
    getItem: key => (disk.has(key) ? disk.get(key) : null),
    setItem: (key, value) => { disk.set(key, String(value)) },
    removeItem: key => { disk.delete(key) },
  }
  t.after(() => { if (real === undefined) delete globalThis.localStorage; else globalThis.localStorage = real })
  return disk
}

test('离开「文献库」标签再回来：选的分类、集合树收起、选中的论文都还在', async t => {
  stubLocalStorage(t)
  const { client, render, unmount } = await openLibrary(t, {
    items: [entry(A), entry(B)],
    extra: { library: NESTED_LIBRARY },
  })
  catWith(render(), '统计').props.onClick()
  byLabel(render(), '展开或收起 统计').props.onClick()
  assert.ok(!textOf(catRows(render())).includes('子集'), '收起父集合后子集合不列出')
  libRows(render())[0].props.onClick()

  // 切走再切回来：宿主只渲染当前标签，这个面板整个卸载，hook 状态随之消失。
  // 挂回来时重新读库 —— 真实浏览器里那一步是挂载 effect，替身不跑 effect（D97），所以显式调同一入口。
  unmount()
  render() // 挂回来：hook 槽重建，加载入口重新登记
  await client.loadLibraryView()
  await settle()
  const back = render()
  assert.ok(!textOf(catRows(back)).includes('子集'), '集合树还是收起的')
  assert.equal(libRows(back).length, 1, '中栏还停在离开时那个集合上')
  assert.ok(textOf(libRows(back)[0]).includes('ax.pdf'))
  assert.ok(textOf(byClass(back, 'paper-lib-side')).includes('论文操作'), '右栏还显示离开时选中的那一篇')
})

test('拿不到 localStorage（隐私模式或被禁）时，本次运行照样保留', async t => {
  // 一个 setItem 就抛的实现：写入失败是真实场景，记忆仍须在本轮运行里生效。
  globalThis.localStorage = { getItem: () => null, setItem: () => { throw new Error('denied') }, removeItem() {} }
  t.after(() => { delete globalThis.localStorage })
  const { client, render, unmount } = await openLibrary(t, { items: [entry(A), entry(B)], extra: { library: CATEGORY_LIBRARY } })
  catWith(render(), '统计').props.onClick()
  unmount()
  render()
  await client.loadLibraryView()
  await settle()
  assert.equal(libRows(render()).length, 1, '内存那份仍然生效')
})

test('刷新页面（客户端整份重新装载）后，仍旧回到上次那一页', async t => {
  stubLocalStorage(t)
  const before = await openLibrary(t, { items: [entry(A), entry(B)], extra: { library: CATEGORY_LIBRARY } })
  catWith(before.render(), '统计').props.onClick()
  await refilter(before.render)
  // 刷新 = 工厂作用域那份内存没了，端上那份还在。
  const after = await openLibrary(t, { items: [entry(A), entry(B)], extra: { library: CATEGORY_LIBRARY } })
  assert.equal(libRows(after.render()).length, 1, '分类选择跨刷新保留')
})

test('记忆里的集合已经被删掉：回落「全部」，不留一张空列表', async t => {
  stubLocalStorage(t, { 'dsh-paper:library-view': JSON.stringify({ pick: { kind: 'collection', name: 'gone' } }) })
  const { render } = await openLibrary(t, { items: [entry(A), entry(B)], extra: { library: CATEGORY_LIBRARY } })
  // 校正发生在响应处理里（那个集合不在 shelf 里 → 回落「全部」），回落又要再发一次请求。
  await refilter(render)
  assert.equal(libRows(render()).length, 2, '库数据到手时校正了失效的分类')
})

test('右栏显示文献字段，缺失信息明确留空', async t => {
  const { render } = await openLibrary(t, {
    items: [entry(A, { tags: ['统计'], progress: { ratio: 0.5, block: '', at: '2026-10-02T00:00:00.000Z' } })],
  })
  libRows(render())[0].props.onClick()
  const side = textOf(byClass(render(), 'paper-lib-side'))
  assert.ok(side.includes('50%'), '进度按百分比显示（不是 0.5 也不是裸数字）')
  assert.ok(side.includes('统计'), '分类列出来')
  assert.ok(side.includes('ax.pdf'))
  // 空字段整行不列：我们没有作者字段，就不该出现一个空行。
  assert.ok(side.includes('作者') && side.includes('DOI') && side.includes('修改日期'), '文献字段包含缺失值占位')
})

test('拖到状态桶 = 改状态；拖到星标 = 加星标；拖到集合 = 添加独立归属', async t => {
  const { render, calls } = await openLibrary(t, { extra: { library: CATEGORY_LIBRARY } })
  const drag = row => row.props.onDragStart({ dataTransfer: { setData() {} } })
  const drop = row => row.props.onDrop({ preventDefault() {} })
  drag(libRows(render())[0])
  drop(catWith(render(), '在读'))
  await settle()
  drag(libRows(render())[0])
  drop(catWith(render(), '星标'))
  await settle()
  drag(libRows(render())[0])
  drop(catWith(render(), '统计'))
  await settle()
  const bodies = libPosts(calls).map(call => call.body)
  assert.deepEqual(bodies.map(body => [body.action, body.status ?? body.tag ?? body.starred]),
    [['status', 'reading'], ['star', true], ['collection-add-items', undefined]])
})

test('集合菜单提供子集合、编辑与两种删除，删除需要确认', async t => {
  const { render, calls } = await openLibrary(t, { extra: { library: CATEGORY_LIBRARY } })
  const context = () => ({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 5 })
  catWith(render(), '统计').props.onContextMenu(context())
  const menu = openMenu(render())
  assert.deepEqual(menu.children.map(child => String(child.children[0])), ['新建子集合','重命名 / 移动集合','删除集合','删除集合并将论文移入回收站'])
  menu.children.find(child => String(child.children[0]) === '删除集合').props.onClick()
  assert.equal(libPosts(calls).length,0)
  await byText(byClass(render(),'paper-management-dialog'),'确认').props.onClick()
  await settle()
  assert.deepEqual(libPosts(calls).at(-1).body,{ action:'collection-remove', collectionId:'stats', trashItems:false, confirm:true })
})

test('新建集合提供名称与父级，并提交稳定 ID 接口', async t => {
  const { render, calls } = await openLibrary(t)
  byLabel(render(),'新建集合').props.onClick()
  byLabel(render(),'名称').props.onChange({ target:{value:'统计'} })
  await byText(byClass(render(),'paper-management-dialog'),'确认').props.onClick()
  await settle()
  assert.deepEqual(libPosts(calls).at(-1).body,{ action:'collection-create', name:'统计', parentId:null })
})

test('中栏搜索过滤；排序切换发给宿主', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A), entry(B)] })
  assert.equal(libRows(render()).length, 2)
  byLabel(render(), '搜索论文').props.onChange({ target: { value: 'bx.pdf' } })
  // 搜索词也发给宿主（见 libraryPageUrl 的 query），要等一次往返。
  await refilter(render)
  assert.equal(libRows(render()).length, 1, '搜索只留命中的那一篇')
  chooseSelect(render, '文献库排序', '标题')
  await settle()
  assert.deepEqual(libPosts(calls).at(-1).body, { action: 'sort', sort: 'title' })
})

test('新库批量分页固定版本，后页失效时不发出部分补全', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A), entry(B)], extra: { storageNext: true },
    batchPage: q => q.has('offset') ? { storageNext: true, revision: 4, items: [entry(B)], total: 2 }
      : { storageNext: true, revision: 3, items: [entry(A)], total: 2 } })
  byText(render(), '补全书目').props.onClick()
  await settle()
  const pages = calls.filter(c => c.path === '/library' && c.query.includes('allIds=1'))
  assert.equal(pages.length, 2)
  assert.equal(new URLSearchParams(pages[1].query).get('revision'), '3')
  assert.equal(calls.some(c => c.path === '/metadata'), false)
  assert.match(textOf(render()), /批量范围已改变/)
})

test('新库主栏共用三栏、右键菜单与集合详情；打开和返回按窗口锚点写回', async t => {
  const row = { ...entry(A, { progress: { block: 'p1-p2', ratio: 0.4 } }), readable: true, collectionIds: ['stats'] }
  const library = { ...CATEGORY_LIBRARY, collections: [{ id: 'stats', name: '统计', parentId: null }] }
  const { render, calls, opened } = await openLibrary(t, { items: [row], extra: { library, storageNext: true } })
  const view = () => byLabel(render(), '全文搜索结果')
  libRows(render())[0].props.onClick()
  assert.ok(byLabel(render(), '移出集合 统计'))
  libRows(render())[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 5 })
  assert.ok(byText(openMenu(render()), '星标'))
  assert.equal(byText(openMenu(render()), '编辑原 PDF'), undefined)
  await libRows(render())[0].props.onDoubleClick()
  await settle()
  assert.deepEqual(opened, [{ kind: 'dsh-paper' }, { track: true, fullscreen: false }])
  assert.equal(view(), undefined)
  assert.equal(libRows(render()).length, 1)
  assert.equal(libPosts(calls).at(-1).body.action, 'opened')
  assert.ok(byLabel(render(), '移出集合 统计'))
  assert.equal(byText(render(), '全文搜索'), undefined)
  byText(render(), '添加论文').props.onClick()
  assert.equal(byText(openMenu(render()), '全文搜索'), undefined)
  const field = () => byLabel(render(), '搜索论文')
  const enter = isComposing => field().props.onKeyDown({ key: 'Enter', isComposing, preventDefault() {} })
  field().props.onChange({ target: { value: ' orchard ' } })
  enter(true)
  assert.equal(calls.some(c => c.path === '/next-list'), false)
  enter(false)
  await settle()
  assert.ok(byClass(render(), 'paper-lib-side'))
  const results = () => byLabel(render(), '全文搜索结果')
  assert.ok(byClass(render(), 'paper-lib-list'))
  assert.ok(results())
  assert.equal(new URLSearchParams(calls.find(c => c.path === '/next-list').query).get('query'), 'orchard')
  await byText(results(), '下一页').props.onClick()
  await settle()
  assert.match(textOf(results()), /orchard 32/)
  const hit = await byLabel(results(), '打开命中段落 search-match · Match').props.onClick()
  assert.equal(hit.block, 'search-match')
  byText(results(), '关闭').props.onClick()
  assert.equal(results(), undefined)
  assert.equal(field().props.value, ' orchard ')
})

async function openWindowTab(React, client, block) {
  const { Panel } = mountPaperPanel(client, React)
  const view = React.render(Panel, { sessionId: 's', useSessions: () => undefined, useProjection: () => undefined,
    useTabInfo: () => ({ tab: { visible: true, navigation: { params: { documentId: A, storageNext: '1', block } } } }) })
  const read = () => React.render(view.type, view.props)
  let open
  React.useEffect = (fn, deps) => { if (deps?.[0] === A && deps[2] === view.props.target) open = fn }
  read(); open(); await settle()
  return read
}

test('新库阅读器在同一窗口切换五种视图、修改排版和编辑已经保存的划线', async t => {
  const { React, client, render } = await openLibrary(t, { items: [{ ...entry(A), readable: true }], extra: { storageNext: true },
    nextWindow: () => ({ documentId: A, version: 1, total: 1, offset: 0, headings: [], threads: [],
      blocks: [{ id: 'a', page: 1, sourceText: 'Source text', zh: '翻译结果' }], marks: [{ id: 'm', blockId: 'a', quote: 'text', note: '批注', color: 'yellow' }] }) })
  await libRows(render())[0].props.onDoubleClick()
  await settle()
  const read = await openWindowTab(React, client)
  const choose = label => findNodes(read(), n => n.props?.role === 'tab' && n.children[0] === label)[0].props.onClick()
  const body = () => findNodes(byClass(read(), 'paper-reader-layout'), n => n.props?.text).map(n => n.props.text)
  assert.ok(byLabel(read(), '目录')); assert.ok(byLabel(read(), '并排'))
  choose('双语'); assert.deepEqual(body(), ['Source text', '翻译结果'])
  choose('原文'); assert.deepEqual(body(), ['Source text'])
  choose('译文'); assert.deepEqual(body(), ['翻译结果'])
  assert.equal(byText(byClass(read(), 'paper-reader-layout'), '原文'), undefined)
  assert.ok(byClass(read(), 'paper-type-row-holder'))
  choose('笔记'); assert.equal(byLabel(read(), 'text 的笔记').props.value, '批注')
  choose('PDF'); byLabel(read(), '放大 PDF').props.onClick()
  assert.ok(byText(read(), '125%'))
})

test('新库主栏旧定位失效时保留返回和从头打开，不显示空搜索列表或再次触发翻译', async t => {
  const row = { ...entry(A, { progress: { block: 'retired', ratio: 0.4 } }), readable: true }
  const { React, client, render, calls } = await openLibrary(t, { items: [row], extra: { storageNext: true },
    nextWindow: params => params.has('block') ? { __status: 416, status: 416 }
      : { documentId: A, version: 8, total: 1, offset: 0, blocks: [{ id: 'current', sourceText: 'new text' }], headings: [], marks: [], threads: [] } })
  await libRows(render())[0].props.onDoubleClick()
  await settle()
  const before = calls.length
  const read = await openWindowTab(React, client, 'retired')
  const failure = read()
  assert.equal(libRows(render()).length, 1)
  assert.match(textOf(failure), /原定位已失效/)
  assert.doesNotMatch(textOf(failure), /此页暂无论文/)
  await byText(failure, '从头打开').props.onClick()
  assert.ok(findNodes(read(), n => n.props?.text === 'new text').length)
  assert.deepEqual(calls.slice(before).map(c => [c.path, new URLSearchParams(c.query).get('block')]), [
    ['/next-window', 'retired'], ['/next-window', null],
  ])
})

test('打开论文进入右侧阅读页，左侧保留文献库与已有选择', async t => {
  const { render, opened, calls } = await openLibrary(t)
  const rowsBefore = libRows(render()).length
  libRows(render())[0].props.onClick()
  // 🔴 按钮那排**不能**复用 .paper-actions（六等分网格 + ellipsis）：320px 窄栏里每个按钮
  // 只剩约 50px，文字被截成「打…」。真浏览器抓到的，这里把它钉住。
  assert.ok(byClass(byClass(render(), 'paper-lib-side'), 'paper-side-actions'), '右栏按钮排在可换行的 flex 行里')
  assert.equal(byClass(byClass(render(), 'paper-lib-side'), 'paper-actions'), undefined, '不许用六等分网格')
  // 用户裁定：星标与「打开」已有独立按钮，⋯ 整个去掉；剩下那两件**直接放出来**。
  const side = byClass(render(), 'paper-lib-side')
  assert.ok(byText(side, '置顶'), '置顶是可见按钮，不藏在更多菜单里')
  assert.ok(byText(side, '删除'), '删除是可见按钮，不藏在更多菜单里')
  assert.equal(byText(side, '⋯'), undefined, '更多菜单整个去掉')
  await libRows(render())[0].props.onDoubleClick()
  await settle()
  assert.deepEqual(opened, [{ kind: 'dsh-paper' }, { track: true, fullscreen: false }], '先选中译文标签再把右栏叫出来')
  const tree = render()
  assert.equal(byClass(tree, 'paper-reader'), undefined)
  assert.equal(libRows(tree).length, rowsBefore, '主栏继续显示论文列表')
  const openedCall = libPosts(calls).filter(call => call.body.action === 'opened')
  assert.equal(openedCall.length, 1, '打开只发**一次**写请求')
  assert.equal(openedCall[0].body.advanceStatus, true, '顺带让宿主把「未读」推成「在读」')
})

test('论文翻页与段落定位不会将左侧文献库替换为 PDF', async t => {
  const { render, client } = await openLibrary(t)
  const count = libRows(render()).length
  client.bridgeSet({ mode: 'reader', documentId: A, page: 3, blockId: 'b2', bbox: [100, 100, 300, 200] })
  assert.equal(libRows(render()).length, count)
  assert.equal(byClass(render(), 'paper-reader-page'), undefined)
  assert.equal(byClass(render(), 'paper-reader'), undefined)
})
/**
 * P21：原页只在**主栏**，高亮框由右栏点段落驱动。
 *
 * 两侧各断言自己那一半，契约是 bridgeState 的形状（`{page, blockId, bbox}`）：
 *   - 右栏侧（reader-view.test.js）：点段落 → 桥接状态里出现正确的 page/blockId/bbox；
 *   - 主栏侧（这里）：桥接状态里有 bbox → 页图上出现高亮框，百分比逐字段一致。
 * 这样拆比"真挂两个面板"更简单，而且两半各自都有产品代码在跑。
 *
 * 三条口径一起钉：有 bbox 就画框且百分比逐字段一致；没有 bbox 一个框都不画（不编造坐标）；
 * 翻页要同时清掉高亮（bbox 是相对某一页的坐标，带到别的页就是画在错的地方）。
 */
async function openMainPanel(t) {
  const { client, render } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  await libRows(render())[0].props.onDoubleClick()
  await settle()
  return { client, render }
}




/**
 * P23：窄屏（width < 900）下两个浮层**互斥**，且都能关掉。
 *
 * 🔴 真实症状（用户实测）：窄屏下先点一篇论文（右侧详情浮层 inset:0 0 0 auto），
 * 再点 ☰（左侧分类浮层 inset:0 auto 0 0）—— 两层都是 position:absolute 的覆盖层，
 * 盖满整个面板，把 ☰ 压在**自己那层**下面，于是**开得了、关不掉**。
 *
 * 修法两条：① 同时只留一层；② 加一层底衬（z-index 15，在浮层 20 之下），
 * 点它就收起 —— 「点中间」与「再点一次 ☰」都靠它。
 *
 * 窄屏得**先造出来**：narrow = width > 0 && width < 900，宽度来自 useReaderWidth 的
 * ref 回调，而假 DOM 不会调 ref —— 所以这里手动喂一个读数（与 reader-view.test.js 的
 * measure 同一手法）。
 */
function stubResizeObserver(t) {
  class FakeResizeObserver {
    constructor(emit) { this.emit = emit }
    observe() { return undefined }
    disconnect() { return undefined }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  t.after(() => { delete globalThis.ResizeObserver })
}

/** 窄屏模式挂在**容器宽度**上，而替身不跑 effect、也不给布局：喂一次宽度让它切过去。
 *  宽度就是全部输入 —— 高度不吃 JS 量的值，主栏吃宿主钉出来的一屏（D180）。 */
const measureLibrary = (render, width) => {
  byClass(render(), 'paper-lib').props.ref({ getBoundingClientRect: () => ({ width }) })
}

/** 窄屏下的「☰ 分类」按钮。 */
const catsToggle = tree => byLabel(tree, '分类')

test('窄屏左栏常驻，详情移到列表下方并可关闭',async t=>{
  stubResizeObserver(t)
  const {render}=await openLibrary(t)
  measureLibrary(render,800)
  assert.ok(byClass(render(),'paper-lib-cats'))
  assert.equal(catsToggle(render()),undefined)
  libRows(render())[0].props.onClick()
  assert.ok(hasClass(byClass(render(),'paper-lib'),'stacked'))
  assert.ok(byClass(render(),'paper-lib-side'))
  assert.equal(byClass(render(),'paper-lib-backdrop'),undefined)
  assert.equal(byText(byClass(render(),'paper-lib-side'),'打开论文'),undefined)
  byLabel(render(),'关闭详情').props.onClick()
  assert.equal(byClass(render(),'paper-lib-side'),undefined)
  assert.ok(byClass(render(),'paper-lib-cats'))
})

test('P23 宽屏:三栏照旧常驻,不出 ☰ 也不出底衬', async t => {
  stubResizeObserver(t)
  const { render } = await openLibrary(t)
  measureLibrary(render, 1400)
  assert.equal(catsToggle(render()), undefined, '宽屏没有 ☰ 按钮')
  libRows(render())[0].props.onClick()
  assert.ok(byClass(render(), 'paper-lib-cats'), '宽屏左栏常驻')
  assert.ok(byClass(render(), 'paper-lib-side'), '宽屏详情常驻')
  assert.equal(byClass(render(), 'paper-lib-backdrop'), undefined, '宽屏不铺底衬 —— 三栏都在，不该有遮罩')
})

test('添加论文直接选择文件或文件夹，不打开独立侧栏', async t => {
  const { render, calls } = await openLibrary(t, { paths: ['C:/p/a.pdf','C:/p/b.pdf'] })
  byText(render(), '添加论文').props.onClick()
  assert.equal(byClass(render(), 'paper-dialog'), undefined)
  assert.ok(byText(render(), '打开文件夹'))
  await byText(render(), '浏览文件').props.onClick()
  await settle()
  assert.equal(openMenu(render()), undefined, '选完就收起')
  assert.deepEqual(calls.filter(call => call.path === '/add').map(call => call.body.path), ['C:/p/a.pdf','C:/p/b.pdf'])
  // 回执（D182）：列表是全库、不是「本次新增」，不点名就分不清进了几篇。
  assert.match(JSON.stringify(render()), /已添加 2 篇：a\.pdf、b\.pdf/)
})

test('选一篇就只说一篇（回执不拿「全库列表」充当结果）', async t => {
  const { render } = await openLibrary(t, { items: [entry(A), entry(B)], paths: ['C:/p/only.pdf'] })
  byText(render(), '添加论文').props.onClick()
  await byText(render(), '浏览文件').props.onClick()
  await settle()
  const shown = JSON.stringify(render())
  assert.match(shown, /已添加 1 篇：only\.pdf/)
  assert.equal(/已添加 2 篇/.test(shown), false, '一篇不许报成两篇')
})

test('取消选择不留下任何回执', async t => {
  const { render, calls } = await openLibrary(t, { paths: [] })
  byText(render(), '添加论文').props.onClick()
  await byText(render(), '浏览文件').props.onClick()
  await settle()
  assert.equal(calls.filter(call => call.path === '/add').length, 0)
  assert.equal(/已添加/.test(JSON.stringify(render())), false)
})

test('未分类视图：标题说中文，不掉回内部键名 `unfiled`', async t => {
  // 截图回归：`unfiled` 不在 LIBRARY_BUCKETS 里，pickLabel 曾经一路回退到键名，
  // 于是左栏写着「未分类」、中栏标题却写着英文 `unfiled`。
  const { render } = await openLibrary(t, {
    items: [entry(A), entry(B)],
    extra: { library: { ...CATEGORY_LIBRARY, collections: [{ id: 'c1', name: '全收走', parentId: null, documentIds: [A, B] }] } },
  })
  catWith(render(), '未分类').props.onClick()
  await refilter(render)
  const heading = textOf(byClass(render(), 'paper-lib-heading'))
  assert.match(heading, /未分类/)
  assert.equal(/unfiled/.test(heading), false, '标题不能露出内部键名')
  assert.match(JSON.stringify(render()), /0 \/ 0 篇/, '两篇都在集合里，未分类就该是 0 篇')
})

test('库读不出来时显示原因,而不是假装库是空的', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  stubClientFetch(t, { '/state': () => snapshot([]), '/library': () => ({ __status: 500, error: '库文件坏了' }) })
  const { render } = mountLibraryView(client, React)
  await client.loadLibraryView()
  await settle()
  assert.match(textOf(byClass(render(), 'paper-error')), /库文件坏了/)
})

test('桥接状态变化时换引用 —— React 靠引用判断要不要重渲染', () => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const before = client.bridgeSnapshot()
  client.openPaperInPanel(A)
  const after = client.bridgeSnapshot()
  // 🔴 原地改对象 / 返回同一个引用 = 订阅方的 setState 被 React 直接 bail out，
  // 界面上表现为「点了没反应」。真浏览器抓到过一次，这条把它钉住。
  assert.notEqual(after, before, '变化必须换一个新对象')
  // P21：桥接状态多了 blockId / bbox（主栏原页的高亮靠它）。打开一篇时两者都清空 ——
  // 上一篇的块 id 与坐标留在里面，会在新篇的原页上画一个位置完全不对的框。
  assert.deepEqual(after, { documentId: A, page: 1, mode: 'reader', blockId: '', bbox: null })
  assert.equal(client.bridgeSnapshot(), after, '没变时保持同一引用（避免无谓重渲染）')
  client.openPaperInPanel(A)
  assert.equal(client.bridgeSnapshot(), after, '同样的值再设一次不该换引用')
})

test('库只在挂载时拉一次,反复重渲染不重复拉', async t => {
  const { render, calls } = await openLibrary(t)
  render(); render(); render()
  assert.equal(calls.filter(call => call.path === '/library' && call.body === null).length, 1, '读取恰好一次')
})

test('切回文献库先显示上次列表，刷新返回后替换为最新内容', async t => {
  const { client, render, unmount } = await openLibrary(t, { items: [entry(A), entry(B)] })
  unmount()
  assert.equal(libRows(render()).length, 2, '不等待新的请求才显示论文')
  const upstream = globalThis.fetch
  let release
  const gate = new Promise(resolve => { release = resolve })
  globalThis.fetch = async (url, options) => String(url).includes('/library')
    ? { ok: true, json: async () => { await gate; return libraryBody([entry(B)]) } }
    : upstream(url, options)
  const pending = client.loadLibraryView()
  assert.match(textOf(render()), /正在刷新文献库/)
  assert.equal(libRows(render()).length, 2)
  release()
  await pending
  assert.equal(libRows(render()).length, 1)
  assert.match(textOf(libRows(render())[0]), /bx.pdf/)
  assert.doesNotMatch(textOf(render()), /正在刷新文献库/)
})

test('首次加载显示进度，失败可重试，刷新失败时保留列表', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  let fail = true
  stubClientFetch(t, { '/library': () => fail ? { __status: 503, error: '临时不可用' } : libraryBody([entry(A)]) })
  const { render } = mountLibraryView(client, React)
  assert.match(textOf(render()), /正在加载论文列表/)
  assert.doesNotMatch(textOf(render()), /这里还没有论文/)
  await client.loadLibraryView()
  assert.match(textOf(render()), /临时不可用/)
  assert.match(textOf(render()), /论文列表加载失败/)
  fail = false
  await byText(render(), '重新加载文献库').props.onClick()
  await settle()
  assert.equal(libRows(render()).length, 1)
  fail = true
  await client.loadLibraryView()
  assert.equal(libRows(render()).length, 1, '刷新失败不清空上次列表')
  assert.match(textOf(render()), /临时不可用/)
})

test('先发后到的库响应不能覆盖最新列表或重挂载时的快照', async t => {
  const { client, render, unmount } = await openLibrary(t)
  const releases = []
  globalThis.fetch = async () => ({ ok: true, json: () => new Promise(resolve => { releases.push(resolve) }) })
  const old = client.loadLibraryView()
  await settle()
  const latest = client.loadLibraryView()
  await settle()
  releases[1](libraryBody([entry(B)]))
  await latest
  releases[0](libraryBody([entry(A)]))
  await old
  assert.match(textOf(libRows(render())[0]), /bx.pdf/)
  unmount()
  assert.match(textOf(libRows(render())[0]), /bx.pdf/)
})

test('换会话复用列表时，须取得当前会话注入集合后才允许批量注入', async t => {
  const { React, client, View, unmount } = await openLibrary(t, { desired: [A] })
  unmount()
  const render = () => React.render(View, { sessionId: 'other-session' })
  assert.equal(libRows(render()).length, 1)
  ctrlPick(render(), 0)
  assert.equal(byText(batchBar(render()), '取消注入'), undefined, '不能沿用上一会话的注入集合')
  assert.equal(byText(batchBar(render()), '注入所选').props.disabled, true)
  globalThis.fetch = async () => ({ ok: true, json: async () => libraryBody([entry(A)], { injectedIds: [] }) })
  await client.loadLibraryView()
  assert.equal(byText(batchBar(render()), '注入所选').props.disabled, false)
})

test('主栏视图里没有设置入口:设置全在插件详情页', async t => {
  const { render } = await openLibrary(t)
  const tree = render()
  assert.equal(findNodes(tree, node => node?.props?.['data-dsh-paper-config'] !== undefined).length, 0)
  assert.equal(findNodes(tree, node => node?.props?.['aria-label'] === 'MinerU API Key').length, 0)
  assert.equal(byClass(tree, 'paper-config'), undefined, '配置面不在主栏视图里')
})

// ---------- D223：中栏工具条「任务」入口（悬停浮层）与按需出现的「重新解析」 ----------

const taskRowOf = (section, kind) => findNodes(section, node => node?.props?.['data-task-kind'] === kind)[0]

test('任务入口:在「一键翻译」右边且不在左栏,默认显示保留一位小数的未完成百分比', async t => {
  const { render } = await openLibrary(t, {
    translationQueue: { pending: 1, running: 2 },
    parseQueue: { pending: 2, running: 1 },
    parseProgress: { total: 4, finished: 1, running: 1, pending: 2, blocked: 0, percent: 25 },
  })
  const tree = render()
  const head = byClass(tree, 'paper-lib-head')
  const kids = head.children.filter(Boolean)
  const idxTranslate = kids.findIndex(node => textOf(node) === '一键翻译')
  const idxTask = kids.findIndex(node => hasClass(node, 'paper-task-pop'))
  assert.ok(idxTranslate >= 0 && idxTask === idxTranslate + 1, '任务入口紧挨在「一键翻译」右边')
  assert.equal(byClass(byClass(tree, 'paper-lib-cats'), 'paper-tasks'), undefined, '左栏不再挂任务区')
  assert.equal(byClass(tree, 'paper-task-summary'), undefined, '左栏旧的「任务 · N 进行中」折叠条已移除')

  const pop = byClass(head, 'paper-task-pop')
  assert.equal(hasClass(pop, 'open'), false, '默认不强行展开（悬停由 CSS 负责）')
  assert.equal(textOf(byClass(pop, 'paper-task-trigger')), '85.7%未完成', '两类合计未完成 6/7 = 85.714…% → 85.7%')

  const popover = byClass(pop, 'paper-task-popover')
  assert.ok(popover, '悬停浮层常驻 DOM，由 CSS 控制显隐')
  const section = byLabel(tree, '解析与翻译任务')
  assert.ok(section, '浮层里有解析与翻译任务组')
  const rows = findNodes(section, node => hasClass(node, 'paper-tasks-row'))
  assert.deepEqual(rows.map(node => node.props['data-task-kind']), ['translate', 'parse'], '浮层按翻译、解析两行排列')

  const tr = taskRowOf(section, 'translate')
  assert.ok(textOf(tr).includes('翻译'), '翻译行标题')
  assert.equal(textOf(byClass(tr, 'paper-tasks-count')), '未完成 3', '翻译还有多少未完成')
  assert.equal(byClass(tr, 'paper-progress-fill').props.style.width, '0%', '翻译进度条宽度用宿主 percent')
  assert.ok(textOf(tr).includes('翻译进行中 3'), '翻译行报活着数')

  const pr = taskRowOf(section, 'parse')
  assert.ok(textOf(pr).includes('解析'), '解析行标题')
  assert.equal(textOf(byClass(pr, 'paper-tasks-count')), '未完成 3', '解析还有多少未完成')
  assert.equal(byClass(pr, 'paper-progress-fill').props.style.width, '25%', '解析进度条宽度用宿主 percent')
  assert.ok(textOf(pr).includes('待处理 3（进行中 1）'), '解析行报剩余明细')

  assert.ok(byText(section, '暂停翻译'), '未暂停时是暂停')
  assert.ok(byText(section, '取消翻译'), '取消常驻')
  assert.equal(byText(section, '继续翻译'), undefined, '没暂停时没有继续')
})

test('taskSummaryOf:用 finished/total 算一位小数，不拿取整 percent 反推也不重复加队列数', () => {
  const { client } = loadClient(createReactStub(), createPrimitivesStub())
  const mixed = client.taskSummaryOf(
    { total: 3, finished: 1, percent: 33, pending: 2, running: 0, blocked: 0 },
    { total: 4, finished: 3, percent: 75, pending: 1, running: 0, blocked: 0 },
  )
  assert.equal(mixed.label, '42.9%未完成', '未完成 3/7 = 42.857…%，不是取整 33/75 的加权')
  assert.equal(mixed.unfinished, 3)
  const zero = client.taskSummaryOf({ total: 0, finished: 0, percent: 0 }, null)
  assert.equal(zero.label, '任务', 'total 为 0 也按无未完成任务处理')
  assert.equal(zero.unfinished, 0)
  assert.equal(client.taskSummaryOf({ total: 5, finished: 5, percent: 100 }, null).label, '任务', '全部完成时显示「任务」')
})

test('任务浮层:换到行首、行中或窄栏时仍贴住按钮并留在列表内', async t => {
  const { render } = await openLibrary(t)
  const pop = byClass(render(), 'paper-task-pop')
  const list = { clientWidth: 640, clientHeight: 500 }
  const style = {}
  const entry = { offsetParent: list, offsetLeft: 12, offsetTop: 50, offsetWidth: 48, offsetHeight: 32,
    querySelector: selector => selector === '.paper-task-popover' ? { style } : null }
  const event = { currentTarget: entry }
  pop.props.onMouseEnter(event)
  assert.equal(style.left, '0px', '第二行首原来会伸出左边界 240px')
  assert.equal(style.width, '300px')
  assert.equal(style.maxHeight, '410px', '浮层内可滚动到最后一项')
  entry.offsetLeft = 510
  entry.offsetWidth = 118
  pop.props.onFocus(event)
  assert.equal(style.left, '-182px', '空间足够时继续右对齐长按钮')
  entry.offsetLeft = 108
  list.clientWidth = 260
  list.clientHeight = 220
  pop.props.onMouseEnter(event)
  assert.equal(style.width, '236px')
  assert.equal(style.left, '-96px', '按钮在行中，浮层两边各留 12px')
  assert.equal(style.maxHeight, '130px')
  entry.offsetTop = 164
  pop.props.onFocus(event)
  assert.equal(style.top, 'auto')
  assert.equal(style.bottom, '100%', '下方过窄时贴着按钮上边缘展开')
  assert.equal(style.maxHeight, '156px')
  entry.offsetTop = 12
  pop.props.onMouseEnter(event)
  assert.equal(style.top, '100%')
  assert.equal(style.bottom, 'auto', '回到第一行不保留旧位置')
})

test('任务浮层:不做锁定或强制常驻,Esc 释放焦点以便移出即收起', async t => {
  const { render } = await openLibrary(t, { translationQueue: { pending: 2, running: 0 } })
  const pop = () => byClass(byClass(render(), 'paper-lib-head'), 'paper-task-pop')
  const trigger = () => byClass(pop(), 'paper-task-trigger')
  assert.equal(trigger().props.onClick, undefined, '点击不进入锁定态，只靠 :hover 与 :focus-within')
  trigger().props.onClick?.()
  assert.equal(hasClass(pop(), 'open'), false, '点击后也不会留下强制展开类')
  let blurred = false
  pop().props.onKeyDown({ key: 'Escape', target: { blur: () => { blurred = true } } })
  assert.equal(blurred, true, 'Esc 主动 blur 容器内焦点，焦点移出即自动消失')
})

test('任务区按钮发对应端点:全局形态只带 sessionId,不带 documentId', async t => {
  const { render, calls } = await openLibrary(t, { translationQueue: { pending: 0, running: 1 } })
  byText(byLabel(render(), '解析与翻译任务'), '暂停翻译').props.onClick()
  await settle()
  assert.deepEqual(calls.find(call => call.path === '/translate-pause')?.body,
    { sessionId: 'session-1' }, '全局暂停只带 sessionId')
  byText(byLabel(render(), '解析与翻译任务'), '取消翻译').props.onClick()
  await settle()
  const cancel = calls.find(call => call.path === '/translate-cancel')
  assert.equal(cancel?.body?.sessionId, 'session-1')
  assert.equal(typeof cancel?.body?.reason, 'string', '取消带原因,宿主日志要留痕')
})

test('暂停态:文案分解为收尾中/等待,主按钮换成继续翻译', async t => {
  const { render } = await openLibrary(t, { translationQueue: { pending: 2, running: 1 }, translationPaused: true })
  const section = byLabel(render(), '解析与翻译任务')
  assert.ok(textOf(section).includes('翻译已暂停'), '暂停文案')
  assert.ok(textOf(section).includes('1 个收尾中'), '在飞的单独说')
  assert.ok(textOf(section).includes('2 个等待'), '等待的单独说')
  assert.ok(byText(section, '继续翻译'), '暂停时主按钮是继续')
  assert.equal(byText(section, '暂停翻译'), undefined, '暂停时不再给暂停')
})

test('没有未完成任务时:按钮显示「任务」而不是 0.0%未完成,浮层两行给出未完成 0 与暂无任务', async t => {
  const { render } = await openLibrary(t, {
    translationQueue: { pending: 0, running: 0 },
    parseProgress: { total: 0, finished: 0, running: 0, pending: 0, blocked: 0, percent: 0 },
  })
  const tree = render()
  assert.equal(textOf(byClass(tree, 'paper-task-trigger')), '任务', '无未完成任务时默认文案是「任务」')
  const section = byLabel(tree, '解析与翻译任务')
  assert.equal(textOf(byClass(taskRowOf(section, 'parse'), 'paper-tasks-count')), '未完成 0')
  assert.ok(textOf(taskRowOf(section, 'parse')).includes('暂无任务'))
  assert.equal(byText(section, '暂停翻译'), undefined)
  assert.equal(byText(section, '取消翻译'), undefined)
})

test('「重新解析」需要时才出现:未选中不出,选中出现在任务右边,上膛后也不强制展开浮层', async t => {
  const { render } = await openLibrary(t, { parseProgress: null })
  assert.equal(byClass(render(), 'paper-reparse-btn'), undefined, '未选中论文且未上膛时不出现')
  libRows(render())[0].props.onClick()
  const head = byClass(render(), 'paper-lib-head')
  const kids = head.children.filter(Boolean)
  const reparseBtn = byClass(head, 'paper-reparse-btn')
  assert.ok(reparseBtn, '选中论文后出现「重新解析」')
  assert.equal(textOf(reparseBtn), '重新解析')
  assert.ok(kids.findIndex(n => hasClass(n, 'paper-task-pop')) < kids.findIndex(n => hasClass(n, 'paper-reparse-btn')), '在任务入口右侧')
  byText(byClass(render(), 'paper-lib-side'), '重新解析').props.onClick()
  await settle()
  assert.equal(hasClass(byClass(byClass(render(), 'paper-lib-head'), 'paper-task-pop'), 'open'), false, '上膛也不强制展开浮层，鼠标移出自动收起')
  assert.equal(textOf(byClass(byClass(render(), 'paper-lib-head'), 'paper-reparse-btn')), '确认重新解析')
  assert.ok(textOf(byLabel(render(), '解析与翻译任务')).includes('重新解析会重跑 MinerU'), '上膛后任务区出现')
})

test('详情栏点翻译:只补没译的(incremental);主栏右侧不再飘任何文字（D134/D153）', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '翻译').props.onClick()
  await settle()
  const post = calls.find(call => call.path === '/translate')
  // 🔴 D153：这个按钮恒定增量。原来发的是 `auto`，那条启发式对已译过的论文会整篇重译 ——
  // 用户点这个按钮的意思是"补上还没翻的"，不是"把 435 块再翻一遍"。
  assert.equal(post?.body?.incremental, true, '「翻译」只补没译过的块')
  assert.equal(post?.body?.auto, undefined, '不再走服务端 auto 启发式')
  assert.equal(post?.body?.translateAll, undefined, '也不许顺手整篇重译')
  assert.equal(post?.body?.documentId, A)
  const { render: again } = { render }
  assert.equal(byClass(again(), 'paper-lib-msg'), undefined, '不再有浮动消息（任务区自己会说）')
})

test('详情栏点整篇重译:translateAll 发给宿主,覆盖旧译文（D153）', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '整篇重译').props.onClick()
  await settle()
  const post = calls.find(call => call.path === '/translate')
  // 覆盖旧译文是**要额外付钱**的例外动作，只能显式点它 —— 不能混进「翻译」那一个按钮里。
  assert.equal(post?.body?.translateAll, true, '「整篇重译」走 translateAll')
  assert.equal(post?.body?.incremental, undefined, '整篇重译不是增量')
  assert.equal(post?.body?.documentId, A)
})

// 🔴 D159：右栏「翻译」这一条是**手工**入口，它没有 autoTranslate 的预判 —— 连点两下会
// 撞上服务端的 already-queued。那是**预期状态**，不是故障：必须给一句提示，不能弹红字，也不能
// 把 watchedJob 指向一条根本不存在的新任务（否则任务条会跟一条永远不结算的记录）。
// 实测：把 `translatePaperWith` 里那个分支短路掉，这一条转红。
test('详情栏点翻译，服务端回 already-queued:给一句提示，不弹红字、不跟错任务（D159）', async t => {
  const { render, calls } = await openLibrary(t, { translate: () => ({ started: false, reason: 'already-queued' }) })
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '翻译').props.onClick()
  await settle()
  assert.equal(calls.filter(call => call.path === '/translate').length, 1, '仍然真的发了请求')
  // 提示在、错误不在。⚠️ 两者共用外层 .paper-lib-msg 容器（有任何一个就会渲染它）：
  // 提示是 .paper-notice[role=status]，红字是 .paper-error[role=alert] —— 判红字要看**内层**，
  // 看外层容器会把"只有提示"误判成"弹了红字"（这条断言一开始就是这么写错的）。
  const notices = findNodes(render(), node => hasClass(node, 'paper-notice'))
  assert.ok(notices.some(node => textOf(node).includes('已经在翻译中')), `要有"已在翻译中"的提示，实际 ${JSON.stringify(notices.map(textOf))}`)
  assert.equal(byClass(render(), 'paper-error'), undefined, '预期状态不该弹红字')
})

test('详情栏点按文章名重命名:走 /rename 且不带 force（粘性由服务端定）（D156）', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '按文章名重命名').props.onClick()
  await settle()
  const post = calls.find(call => call.path === '/rename')
  assert.equal(post?.body?.documentId, A)
  // 🔴 客户端**不**自己传 force：粘性（手动改过名就不再自动改）的判定只有服务端一处，
  // 客户端说"我这是手动"会变成两处判据，迟早分叉。
  assert.equal(post?.body?.force, undefined)
  assert.equal(post?.body?.sessionId, undefined, '重命名是针对论文本身，与哪个会话在看它无关')
})

// 🔴 D181 的键入改名，入口已改成「点标题」（用户裁定）：标题与右下角铅笔都可点，点别处自动保存。
// 与「按文章名重命名」仍是两个动作、共用一个路由 —— 不带 name 是元数据路径，带 name 是文件层改名。
// 书目弹框（导入 / 导出 / 引用样式三态，含「添加论文 → 导入书目文件」）只盖中间栏（用户裁定）：
// 背板是 absolute inset:0，挂在 .paper-lib 根上会把左右两栏一起盖住。
test('书目弹框挂在列表栏内部:背板只铺中间那一栏', async t => {
  const { render } = await openLibrary(t)
  byText(byClass(render(), 'paper-lib-list'), '导出书目').props.onClick()
  const tree = render()
  // 替身不递归渲染函数组件（见 helpers 的说明），所以找的是**组件节点**本身，而不是它画出来的背板。
  const mountOf = node => node?.props?.mode === 'export' && typeof node?.props?.onClose === 'function'
  assert.ok(findNodes(byClass(tree, 'paper-lib-list'), mountOf)[0], '书目弹框要挂在中间列表栏内部')
  assert.equal(findNodes(byClass(tree, 'paper-lib-side'), mountOf).length, 0, '右侧详情栏里不该挂它')
  assert.equal(findNodes(byClass(tree, 'paper-lib'), mountOf).length, 1, '整棵树里只有一处挂载（别在根上重复挂一份）')
})

test('详情栏点标题进入改名:原地展开输入框,预填屏幕上那串字', async t => {
  const { render } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  // 铅笔只在**没在编辑**时才画（编辑态那一支是输入框），所以要在点开之前看。
  assert.ok(byClass(byClass(render(), 'paper-lib-side'), 'paper-detail-title-edit'), '右下角的铅笔提示在')
  byClass(render(), 'paper-detail-title').props.onClick()
  const input = byLabel(render(), '论文名')
  assert.ok(input, '点开之后要有输入框')
  // 这一篇没有 title，退回文件名 —— 与详情栏标题的显示口径逐字一致。
  assert.equal(input.props.value, 'ax.pdf', '预填的是屏幕上那串字，不是另一串')
  assert.equal(byText(byClass(render(), 'paper-lib-side'), '重命名'), undefined, '动作区里那个旧按钮已撤')
  assert.equal(byText(byClass(render(), 'paper-lib-side'), '按文章名重命名') !== undefined, true, '按文章名重命名还在')
})

test('新库翻译带上可见版本，已经完成时不跟踪空任务，打开正文通知宿主', async t => {
  const { render, calls } = await openLibrary(t, { items: [{ ...entry(A), version: 27, readable: true }],
    extra: { storageNext: true }, translate: () => ({ started: false, reason: 'already-translated' }) })
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '翻译').props.onClick()
  await settle()
  assert.deepEqual(calls.find(c => c.path === '/translate').body, { sessionId: 'session-1', documentId: A, version: 27, incremental: true })
  assert.match(textOf(render()), /所选范围已译完/)
  await libRows(render())[0].props.onDoubleClick()
  await settle()
  assert.ok(calls.some(c => c.path === '/state' && new URLSearchParams(c.query).get('queueOnly') === '1'))
  assert.deepEqual(calls.filter(c => c.path === '/open').map(c => c.body), [{ sessionId: 'session-1', documentId: A }])
})

test('新库详情无需内部路径即可按编号和版本打开 PDF，纯书目禁用', async t => {
  const items = [{ ...entry(A), pdfPath: undefined, version: 19 }, { ...entry(B), kind: 'bibliography', pdfPath: undefined }]
  const { render, calls } = await openLibrary(t, { items, extra: { storageNext: true } })
  const button = () => byText(byClass(render(), 'paper-lib-side'), '打开原 PDF')
  libRows(render())[0].props.onClick()
  assert.equal(button().props.disabled, false)
  button().props.onClick()
  await settle()
  assert.deepEqual(calls.find(c => c.path === '/open-pdf')?.body, { documentId: A, version: 19 })
  const files = byClass(render(), 'paper-detail-files')
  assert.match(textOf(files), new RegExp('paper://' + A + '/original.pdf'))
  assert.match(textOf(files), new RegExp('paper://' + A + '/source.md'))
  byText(files, '编辑原 PDF').props.onClick()
  await settle()
  assert.deepEqual(calls.filter(c => c.path === '/open-pdf').at(-1).body, { documentId: A, version: 19, editable: true })
  libRows(render())[1].props.onClick()
  assert.equal(button().props.disabled, true)
  assert.equal(byText(render(), '编辑原 PDF'), undefined)
  assert.doesNotMatch(textOf(byClass(render(), 'paper-detail-files')), /paper:\/\//)
})

test('新库主栏按书目重命名和标题失焦均传条目版本，编辑时预填库内显示名', async t => {
  const row = { ...entry(A), title: 'Citable', displayTitle: 'Label', version: 19 }
  const { render, calls } = await openLibrary(t, { items: [row], extra: { storageNext: true } })
  libRows(render())[0].props.onClick()
  assert.equal(byClass(render(), 'paper-detail-title-text').children[0], 'Label')
  byClass(render(), 'paper-detail-title').props.onClick()
  assert.equal(byLabel(render(), '论文名').props.value, 'Label')
  byLabel(render(), '论文名').props.onChange({ target: { value: 'New' } })
  byLabel(render(), '论文名').props.onBlur()
  await settle()
  byText(byClass(render(), 'paper-lib-side'), '按文章名重命名').props.onClick()
  await settle()
  assert.deepEqual(calls.filter(c => c.path === '/rename').map(c => c.body), [
    { documentId: A, name: 'New', version: 19 }, { documentId: A, version: 19 },
  ])
})

test('详情栏改完点别处:失焦即保存,走 /rename 并带上 name（不传 force，粘性由服务端置）', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byClass(render(), 'paper-detail-title').props.onClick()
  byLabel(render(), '论文名').props.onChange({ target: { value: 'My Own Name' } })
  byLabel(render(), '论文名').props.onBlur()
  await settle()
  const post = calls.find(call => call.path === '/rename')
  assert.equal(post?.body?.documentId, A)
  assert.equal(post?.body?.name, 'My Own Name', '键入的名字原样发出（清洗与校验在服务端一处）')
  assert.equal(post?.body?.force, undefined, 'force 是服务端内部判定，客户端不许自己声明手动')
  assert.equal(byLabel(render(), '论文名'), undefined, '成功后输入框收起')
})

test('详情栏点进标题又点别处、一个字没改:不发请求,框直接收起', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byClass(render(), 'paper-detail-title').props.onClick()
  byLabel(render(), '论文名').props.onBlur()
  await settle()
  // 🔴 标题与主名常常不同：点进点出就把文件名重排一次太吓人。
  assert.equal(calls.filter(call => call.path === '/rename').length, 0)
  assert.equal(byLabel(render(), '论文名'), undefined)
})

test('详情栏改标题按 Esc 取消:不发请求,输入框收起', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byClass(render(), 'paper-detail-title').props.onClick()
  byLabel(render(), '论文名').props.onChange({ target: { value: 'Changed' } })
  byLabel(render(), '论文名').props.onKeyDown({ key: 'Escape' })
  await settle()
  assert.equal(calls.filter(call => call.path === '/rename').length, 0)
  assert.equal(byLabel(render(), '论文名'), undefined)
})

test('详情栏改标题被服务端拒绝(409 撞名):红字留在原地,用户打的字不清空', async t => {
  const { render, calls } = await openLibrary(t, {
    rename: () => ({ __status: 409, error: '这个名字已经被同目录的另一篇论文占用，请换一个' }),
  })
  libRows(render())[0].props.onClick()
  byClass(render(), 'paper-detail-title').props.onClick()
  byLabel(render(), '论文名').props.onChange({ target: { value: 'Taken' } })
  byLabel(render(), '论文名').props.onBlur()
  await settle()
  assert.equal(calls.filter(call => call.path === '/rename').length, 1, '真的发了请求')
  const side = render()
  assert.ok(textOf(byClass(side, 'paper-error')).includes('占用'), '红字说清为什么没改成')
  const input = byLabel(side, '论文名')
  assert.equal(input?.props?.value, 'Taken', '输入框里用户打的字一个字都不能丢：清掉就得重打')
  assert.equal(input?.props?.disabled, false, '失败后要能接着改，不能卡在禁用态')
})

// 标签框（用户裁定）：与改名框同一形态 —— 一行起步、随文字长高、最多 3 行，超出在框内滚动。
// 换成 textarea 的代价是原生 datalist 下拉没了（它只认 input），所以建议改成一排可点的标签。
test('详情栏加标签：多行框一行起步，Enter 直接加且不插换行', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  const box = byLabel(render(), '添加标签')
  assert.equal(box?.type, 'textarea', '要能折行显示长标签，只能用它（与改名框同一形态）')
  assert.equal(box?.props?.rows, 1, '一行起步，随文字长高')
  assert.equal(box?.props?.list, undefined, '多行框不支持原生 datalist 下拉，别再挂着 list')
  byLabel(render(), '添加标签').props.onChange({ target: { value: '扩散模型' } })
  let prevented = 0
  byLabel(render(), '添加标签').props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1 } })
  await settle()
  assert.equal(prevented, 1, 'Enter 必须 preventDefault：多行框默认会插入换行')
  const post = libPosts(calls).find(call => call.body?.action === 'tag')
  assert.equal(post?.body?.tag, '扩散模型')
  assert.equal(post?.body?.documentId, A)
  assert.equal(byLabel(render(), '添加标签')?.props?.value, '', '加完清空，接着可以打下一个')
})

test('详情栏标签外框：× 用 .paper-x，不再套 .paper-btn（那个类的 min-height 会顶高整框）', async t => {
  const { render } = await openLibrary(t, { items: [entry(A, { tags: ['111'] })] })
  libRows(render())[0].props.onClick()
  const chip = byClass(render(), 'paper-chips').children.filter(Boolean)[0]
  const close = chip.children.filter(node => node && node.props && node.props['aria-label'] === '移出 111')[0]
  // 实测：套 .paper-btn 时框高 33.1px（按钮 min-height:28px），换成 .paper-x 后 21.6px。
  assert.equal(close?.props?.className, 'paper-x', '× 不许再带 .paper-btn：框高会由按钮决定')
})

test('详情栏加标签：输入时列出库里已有的标签，点一下直接加', async t => {
  const { render, calls } = await openLibrary(t, {
    items: [entry(A), entry(B, { tags: ['扩散模型', '扩散方程'] })],
  })
  libRows(render())[0].props.onClick()
  assert.equal(byClass(render(), 'paper-tag-suggest'), undefined, '没输入时不留一排空建议占高度')
  byLabel(render(), '添加标签').props.onChange({ target: { value: '扩散' } })
  const suggest = byClass(render(), 'paper-tag-suggest')
  assert.ok(suggest, '输入后要出现建议排')
  assert.deepEqual(suggest.children.filter(Boolean).map(node => textOf(node)), ['扩散模型', '扩散方程'], '按子串列出已有标签')
  byText(suggest, '扩散模型').props.onClick()
  await settle()
  const post = libPosts(calls).find(call => call.body?.action === 'tag')
  assert.equal(post?.body?.tag, '扩散模型', '点建议就是加这个标签，不必再打一遍全名')
})

test('详情栏加标签：已有的不进建议，方向键选中后 Enter 加那一条', async t => {
  const { render, calls } = await openLibrary(t, {
    items: [entry(A, { tags: ['统计'] }), entry(B, { tags: ['扩散模型', '扩散方程'] })],
  })
  libRows(render())[0].props.onClick()
  // 这一篇已经有的不必再建议：点它等于什么也没做。
  byLabel(render(), '添加标签').props.onChange({ target: { value: '统计' } })
  assert.equal(byClass(render(), 'paper-tag-suggest'), undefined, '已有的标签不进建议')
  byLabel(render(), '添加标签').props.onChange({ target: { value: '扩散' } })
  const suggest = () => byClass(render(), 'paper-tag-suggest').children.filter(Boolean)
  assert.deepEqual(suggest().map(node => textOf(node)), ['扩散模型', '扩散方程'])
  byLabel(render(), '添加标签').props.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} })
  byLabel(render(), '添加标签').props.onKeyDown({ key: 'ArrowDown', preventDefault: () => {} })
  assert.deepEqual(suggest().map(node => node.props['data-active']), ['false', 'true'], '高亮跟着方向键走')
  byLabel(render(), '添加标签').props.onKeyDown({ key: 'Enter', preventDefault: () => {} })
  await settle()
  const post = libPosts(calls).find(call => call.body?.action === 'tag')
  assert.equal(post?.body?.tag, '扩散方程', '加的是选中的建议，不是框里那半截草稿')
})

// ---------- P12：入队 200 ≠ 翻译成功 ----------

const queuedState = () => ({
  ...snapshot([paper(A)]),
  jobs: [{ id: 'job-1', kind: 'translate', documentId: A, pdfName: 'ax.pdf', status: 'queued', error: '', createdAt: '2026-10-05T12:36:24.000Z', updatedAt: '2026-10-05T12:36:24.000Z' }],
  translationQueue: { pending: 1, running: 0 },
  translationProgress: { total: 1, finished: 0, pending: 1, running: 0, blocked: 0, percent: 0 },
})
const failedState = () => ({
  ...snapshot([paper(A)]),
  jobs: [{ id: 'job-1', kind: 'translate', documentId: A, pdfName: 'ax.pdf', status: 'failed', error: '这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译', createdAt: '2026-10-05T12:36:24.000Z', updatedAt: '2026-10-05T12:36:24.003Z' }],
  translationQueue: { pending: 0, running: 0 },
  translationProgress: { total: 1, finished: 0, pending: 0, running: 0, blocked: 1, percent: 0 },
})

test('点翻译后这一条结算为失败:任务区如实报原因并给重试', async t => {
  const { render } = await openLibrary(t, {
    translate: () => ({ job: 'job-1' }),
    stateSequence: [queuedState(), failedState()],
  })
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '翻译').props.onClick()
  await settle()
  const section = byLabel(render(), '解析与翻译任务')
  assert.ok(textOf(section).includes('翻译失败：这篇论文没有块列表'), '失败原因原样现身,不假装成功')
  assert.ok(byText(section, '重试'), '给出重试')
  assert.ok(byText(section, '知道了'), '给出收起')
})

test('任务区「重试」重发同一条翻译请求;「知道了」把提示收掉', async t => {
  const { render, calls } = await openLibrary(t, {
    translate: () => ({ job: 'job-1' }),
    stateSequence: [queuedState(), failedState()],
  })
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '翻译').props.onClick()
  await settle()
  byText(byLabel(render(), '解析与翻译任务'), '重试').props.onClick()
  await settle()
  const posts = calls.filter(call => call.path === '/translate' && call.body !== null)
  assert.equal(posts.length, 2, '重试真的又发了 /translate')
  // 重试沿用 retryTranslation → translatePaper（D153 之后是增量）：失败的那批本来就是
  // 没译出来的块，增量重发才是"只补没完成的"，不会为已译好的内容再付一次钱。
  assert.equal(posts[1].body.incremental, true)
  assert.equal(posts[1].body.documentId, A)
  byText(byLabel(render(), '解析与翻译任务'), '知道了').props.onClick()
  await settle()
  assert.equal(textOf(render()).includes('翻译失败：'), false, '知道了之后不再报')
})


test('窄屏切换集合与阅读状态始终保留分类栏',async t=>{
  stubResizeObserver(t)
  const {render}=await openLibrary(t,{items:[entry(A),entry(B,{status:'reading'})]})
  measureLibrary(render,800)
  catWith(render(),'在读').props.onClick()
  await refilter(render)
  assert.ok(byClass(render(),'paper-lib-cats'))
  assert.equal(libRows(render()).length,1)
  libRows(render())[0].props.onClick()
  assert.ok(byClass(render(),'paper-lib-cats'))
  assert.ok(byClass(render(),'paper-lib-side'))
})

test('「重新解析」两段确认:提示长在工具条任务浮层,确认与取消都在那里', async t => {
  const { render, calls } = await openLibrary(t)
  libRows(render())[0].props.onClick()
  byText(byClass(render(), 'paper-lib-side'), '重新解析').props.onClick()
  await settle()
  assert.equal(calls.find(call => call.path === '/reparse'), undefined, '第一次不发请求')
  const section = byLabel(render(), '解析与翻译任务')
  assert.ok(textOf(section).includes('重新解析会重跑 MinerU'), '提示长在任务浮层里')
  assert.equal(byClass(render(), 'paper-notice'), undefined, '不再占用右上角通知位')
  byText(section, '取消').props.onClick()
  await settle()
  assert.equal(textOf(byLabel(render(), '解析与翻译任务')).includes('重新解析会重跑 MinerU'), false, '取消后提示收回')
  assert.ok(!hasClass(byClass(byClass(render(), 'paper-lib-head'), 'paper-task-pop'), 'open'), '取消后仍无强制展开类')
  byClass(byClass(render(), 'paper-lib-head'), 'paper-reparse-btn').props.onClick()
  await settle()
  assert.equal(calls.find(call => call.path === '/reparse'), undefined, '工具条「重新解析」第一次点也只上膛')
  byText(byClass(byClass(render(), 'paper-lib-head'), 'paper-reparse-btn'), '确认重新解析').props.onClick()
  await settle()
  const post = calls.find(call => call.path === '/reparse')
  assert.equal(post?.body?.documentId, A)
  assert.equal(post?.body?.sessionId, 'session-1')
})
// ---------- D177：一键翻译（文献库当前分类里没有译文的块） ----------

test('一键翻译:按钮在中栏工具条,回收站里不出现（D177）', async t => {
  const { render } = await openLibrary(t, {
    items: [entry(A, { tags: ['统计'] }), entry(B, { tags: ['统计'] }), entry(A, { trashed: true })],
    documents: [paper(A), paper(B)],
    extra: { library: CATEGORY_LIBRARY },
  })
  const head = byClass(render(), 'paper-lib-head')
  assert.ok(byText(head, '一键翻译'), '工具条上有入口')
  assert.ok(byText(head, '一键翻译').props.title.includes('「全部」'), '标题说清作用范围')
  // 回收站里没有「补上没译块」这回事。
  catWith(render(), '回收站').props.onClick()
  await settle()
  assert.equal(byText(byClass(render(), 'paper-lib-head'), '一键翻译'), undefined, '回收站里不出这个按钮')
})

test('一键翻译:第一次点只上膛,第二次才发请求,范围是当前分类（D177）', async t => {
  const { render, calls } = await openLibrary(t, {
    items: [entry(A, { tags: ['统计'] }), entry(B, { tags: ['统计'] })],
    documents: [paper(A), paper(B)],
    extra: { library: CATEGORY_LIBRARY },
    translateBatch: () => ({ scanned: 2, queued: 2, blocks: 7, unchanged: 0, skipped: 0, failures: [] }),
  })
  const button = () => byText(byClass(render(), 'paper-lib-head'), '一键翻译') ?? byText(byClass(render(), 'paper-lib-head'), '确认翻译')
  button().props.onClick()
  await settle()
  // 花的是真额度：第一下只把按钮变成「确认翻译」，并把规模说清楚。
  assert.equal(calls.find(call => call.path === '/translate-batch'), undefined, '第一次不发请求')
  assert.ok(textOf(byClass(render(), 'paper-lib-msg')).includes('2 篇论文中还没译的块'), '提示里给出规模')
  assert.equal(button().props.className.includes('danger'), true, '上膛后按钮变成危险色')
  button().props.onClick()
  await settle()
  const post = calls.find(call => call.path === '/translate-batch')
  assert.deepEqual(post?.body?.documentIds, [A, B], '只处理当前分类里的论文')
  assert.equal(post?.body?.sessionId, 'session-1')
  assert.ok(textOf(byClass(render(), 'paper-lib-msg')).includes('已排队翻译 2 篇论文的 7 个待译块'), '结果文案给队列口径')
})

test('一键翻译:不传整篇重译的开关,逐篇由宿主判有没有待译块（D177）', async t => {
  const { render, calls } = await openLibrary(t, { translateBatch: () => ({ scanned: 1, queued: 0, blocks: 0, unchanged: 1, skipped: 0, failures: [] }) })
  // 上膛之后按钮的文案就变成「确认翻译」了，两次点击要按各自那一刻的文案找。
  const click = () => {
    const head = byClass(render(), 'paper-lib-head')
    const button = byText(head, '一键翻译') ?? byText(head, '确认翻译')
    button.props.onClick()
  }
  click()
  await settle()
  click()
  await settle()
  const post = calls.find(call => call.path === '/translate-batch')
  // 🔴 这条是 D153/D177 的共同底线：批量入口**只**做增量。带上 translateAll 就是拿整批
  // 论文的全文重译去烧额度 —— 用户点这个按钮的意思是「把没译的补上」。
  assert.equal(post?.body?.translateAll, undefined, '不带整篇重译开关')
  assert.equal(post?.body?.incremental, undefined, '增量与否由宿主按队列状态定，客户端不指定')
  assert.ok(textOf(byClass(render(), 'paper-lib-msg')).includes('都已翻译完成'), '全译完时给一句结论')
})

test('一键翻译:空分类不发请求（D177）', async t => {
  const { render, calls } = await openLibrary(t, { items: [], documents: [], extra: { library: CATEGORY_LIBRARY } })
  const button = byText(byClass(render(), 'paper-lib-head'), '一键翻译')
  assert.ok(button, '空分类时按钮照样在（消失会让人以为坏了）')
  button.props.onClick()
  await settle()
  assert.equal(calls.find(call => call.path === '/translate-batch'), undefined, '没有目标就不发请求')
  assert.ok(textOf(byClass(render(), 'paper-lib-msg')).includes('没有可以翻译的论文'), '说清为什么没动')
})

test('阅读状态、标签交集与文字搜索组合；集合归属不依赖标签', async t => {
  const { render } = await openLibrary(t, { items: [entry(A, { tags: ['X','Y'], status: 'reading' }),entry(B, { tags: ['X'], status: 'unread' })],extra:{library:CATEGORY_LIBRARY} })
  catWith(render(),'统计').props.onClick()
  await refilter(render)
  assert.equal(libRows(render()).length,1)
  catWith(render(),'全部').props.onClick()
  await refilter(render)
  const tags=()=>findNodes(render(),node=>hasClass(node,'paper-tag-option'))
  tags().find(node=>textOf(node)==='X').props.onClick()
  await refilter(render)
  tags().find(node=>textOf(node)==='Y').props.onClick()
  await refilter(render)
  assert.equal(libRows(render()).length,1)
  chooseSelect(render,'阅读状态筛选','未读')
  await refilter(render)
  assert.equal(libRows(render()).length,0)
  byText(render(),'清除筛选').props.onClick()
  await refilter(render)
  assert.equal(libRows(render()).length,2)
})

test('Delete 仅移除当前集合归属；输入框内不触发，彩色标签快捷键只在列表处理',async t=>{
  const {render,calls}=await openLibrary(t,{extra:{library:{...CATEGORY_LIBRARY,tagColors:[{tag:'X',color:'#123456',slot:1}]}}})
  catWith(render(),'统计').props.onClick();libRows(render())[0].props.onClick()
  const keyboard=()=>byClass(render(),'paper-lib-list').props.onKeyDown
  keyboard()({key:'Delete',target:{tagName:'INPUT'},preventDefault(){}})
  const task = { tagName: 'BUTTON', closest: selector => selector === '.paper-task-pop' }
  for (const key of ['ArrowDown', 'ArrowUp', 'Delete', '1']) {
    keyboard()({ key, target: task, preventDefault: () => assert.fail('任务浮层内滚动和操作不应触发列表快捷键') })
  }
  assert.equal(libPosts(calls).length,0)
  keyboard()({key:'1',target:{tagName:'SECTION'},preventDefault(){}})
  await settle()
  assert.equal(libPosts(calls).at(-1).body.action,'tags-toggle')
  keyboard()({key:'Delete',target:{tagName:'SECTION'},preventDefault(){}})
  await settle()
  assert.deepEqual(libPosts(calls).at(-1).body,{action:'collection-remove-items',collectionId:'stats',documentIds:[A]})
})

test('更改筛选使翻译确认失效；第二次确认只发送新的筛选结果',async t=>{
  const {render,calls}=await openLibrary(t,{items:[entry(A),entry(B,{status:'read'})]})
  byText(render(),'一键翻译').props.onClick()
  chooseSelect(render,'阅读状态筛选','已读')
  // 确认态有两件事要成立：旧的确认被筛选变化作废，且第二次确认用的是**新筛选**的结果。
  // 而新结果要经一次服务端往返才拿到（列表已由宿主筛）。
  await refilter(render)
  byText(render(),'确认翻译').props.onClick()
  await settle()
  assert.equal(calls.filter(row=>row.path==='/translate-batch').length,0)
  byText(render(),'确认翻译').props.onClick()
  await settle()
  assert.deepEqual(calls.find(row=>row.path==='/translate-batch').body.documentIds,[B])
})

test('导入使用打开添加菜单时捕获的目标集合',async t=>{
  const {render,calls}=await openLibrary(t,{extra:{library:CATEGORY_LIBRARY},paths:['C:/test/paper.pdf']})
  catWith(render(),'统计').props.onClick()
  byText(render(),'添加论文').props.onClick()
  catWith(render(),'全部').props.onClick()
  await byText(openMenu(render()),'浏览文件').props.onClick()
  await settle()
  assert.equal(calls.find(row=>row.path==='/add').body.collectionId,'stats')
})

test('保存搜索编辑器提交结构化条件，预览使用相同的搜索逻辑',async t=>{
  const {render,calls}=await openLibrary(t,{items:[entry(A),entry(B,{status:'read'})]})
  byLabel(render(),'新建保存搜索').props.onClick()
  byLabel(render(),'搜索名称').props.onChange({target:{value:'已读论文'}})
  chooseSelect(render,'条件字段 1','阅读状态')
  chooseSelect(render,'条件值 1','已读')
  assert.ok(textOf(byClass(render(),'paper-search-preview')).includes('匹配 1 篇'))
  await findNodes(byClass(render(),'paper-search-dialog'),node=>node.type==='button' && textOf(node)==='保存搜索')[0].props.onClick()
  await settle()
  assert.deepEqual(libPosts(calls).at(-1).body.search.conditions,[{field:'status',op:'is',value:'read',recursive:false}])
})

test('batchTranslateReport:失败明细最多列 5 篇,其余折成一句（D177）', () => {
  const { client } = loadClient(createReactStub())
  const failures = Array.from({ length: 7 }, (unused, index) => ({ documentId: String(index), pdfName: `paper-${index}.pdf`, error: '这篇论文没有块列表（旧产物或 MinerU 降级），无法按块翻译' }))
  const report = client.batchTranslateReport({ scanned: 7, queued: 0, blocks: 0, unchanged: 0, skipped: 0, failures })
  assert.ok(report.notice.includes('7 篇没能排队'), '计数说的是全部，不是被列出来的那几篇')
  assert.ok(report.error.includes('paper-4.pdf'), '第 5 篇还在明细里')
  assert.equal(report.error.includes('paper-5.pdf'), false, '第 6 篇不再逐条列')
  assert.ok(report.error.includes('另有 2 篇'), '超出的折成一句')
  const empty = client.batchTranslateReport({ scanned: 0, queued: 0, blocks: 0, unchanged: 0, skipped: 0, failures: [] })
  assert.equal(empty.error, '', '没有失败就不出红字')
  assert.ok(empty.notice.includes('没有论文'), '空范围给一句结论，不留空白')
})
test('最近阅读使用可收起区，按最近打开排序', async t => {
  const { render } = await openLibrary(t,{items:[entry(A,{lastOpened:'2026-10-01'}),entry(B,{lastOpened:'2026-10-02'})]})
  const recent = byClass(render(),'paper-recent')
  assert.equal(recent.type,'details')
  assert.equal(recent.props.open,false)
  assert.ok(textOf(rowsIn(render(),'paper-recent')[0]).includes('bx.pdf'))
  recent.children[0].props.onClick({preventDefault(){}})
  assert.equal(byClass(render(),'paper-recent').props.open,true)
})

test('最近阅读里的论文不在当前页时，点它右栏照样出内容', async t => {
  // 列表是服务端分页的：中栏只有一页，而「最近阅读」是宿主按**全库**算的
  // （见 library-catalog 的 facetsOf.recent）。两者交集为空很正常 —— 只查当前页的话，
  // 点「最近阅读」里的论文会把 selectedId 设好、右栏却仍停在「选择论文以查看详情」。
  // 当前页只有 A；宿主的 recent 里有 B（它按全库算，见 facetsOf）。
  const { render } = await openLibrary(t, {
    items: [entry(A)],
    extra: { library: { ...CATEGORY_LIBRARY }, recent: [entry(B, { lastOpened: '2026-10-02' })] },
    documents: [paper(A), paper(B)],
  })
  const rows = rowsIn(render(), 'paper-recent')
  assert.equal(rows.length, 1, 'B 在最近阅读里（虽然不在当前页）')
  assert.equal(libRows(render()).length, 1, '中栏只渲染当前页的 A')
  rows[0].props.onClick()
  await settle()
  const side = textOf(byClass(render(), 'paper-lib-side'))
  assert.equal(side.includes('选择论文以查看详情'), false, '点了最近阅读里的论文，右栏不能还是空态')
})

test('重试失败按钮:只有真的卡着失败记录时才出现,点了只发 sessionId（D179）', async t => {
  // 「需手动重试 6」过去只能看不能点（用户实测）。它长在翻译那条进度条下面，
  // 判据直接用宿主算好的 progress.blocked —— 客户端不自己重数一遍。
  let retries = 0
  const { render, calls } = await openLibrary(t, {
    translationQueue: { pending: 0, running: 0 },
    blocked: 3,
    translateRetry: () => {
      retries += 1
      return { scanned: 3, queued: 2, blocks: 5, unchanged: 1, skipped: 0, failures: [] }
    },
  })
  const section = byLabel(render(), '解析与翻译任务')
  const retry = byText(section, '重试失败')
  assert.ok(retry, '卡着失败记录时要有可点的入口')
  assert.ok(textOf(section).includes('需手动重试 3'), '文案仍然是宿主那个数字')
  retry.props.onClick()
  // 点下之后要跨三次 await（请求 → 文案 → 轮询），一拍不够。
  await settle()
  await settle()
  await settle()
  assert.equal(retries, 1)
  const post = calls.find(call => call.path === '/translate-retry')
  assert.ok(post, '点一下要真的发请求')
  assert.deepEqual(Object.keys(post.body), ['sessionId'], '重排的是还没译的块，不需要客户端报范围')
  // 重新取一次树：上面那个 tasks 是点之前那一版的节点，重渲染不会改它。
  // 进度区搬去了工具条浮层，重排回执仍走左栏底部的通知块（messageBlock）。
  const after = textOf(byClass(render(), 'paper-lib-cats'))
  assert.ok(after.includes('已排队翻译 2 篇论文的 5 个待译块'), '回来的话要看得见')
  assert.ok(after.includes('另有 1 篇本来就没有待译的块'))
})

test('重试失败按钮:没有失败记录时不出现（D179）', async t => {
  // 刻意让进度条**在**（还有待处理的块），这样总数为 0 那条短路不参与 ——
  // 否则这条用例量到的是「进度条没渲染」，按钮的判据根本没被检查。
  const { render } = await openLibrary(t, { translationQueue: { pending: 2, running: 0 }, blocked: 0 })
  const tasks = byLabel(render(), '解析与翻译任务')
  assert.ok(textOf(tasks).includes('翻译进行中 2'), '进度条本身要在')
  assert.equal(byText(tasks, '重试失败'), undefined, '没有要重排的就不该有这个按钮')
})

test('bibliographic completion previews before saving and remains tied to the selected paper', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A), entry(B)], metadata: () => ({
    ok: true, notice: 'Preview', enrichment: { status: 'ready', fields: { year: '2026', publisher: 'Publisher' }, conflicts: [], sources: [] },
  }) })
  libRows(render())[0].props.onClick()
  byText(render(), '补全书目信息').props.onClick()
  assert.ok(byText(byLabel(render(), '论文信息'), '正在核对书目…').props.disabled)
  assert.ok(textOf(byLabel(render(), '论文信息')).includes('正在查询公开书目'))
  await settle()
  assert.deepEqual(calls.filter(call => call.path === '/metadata').map(call => call.body.dryRun), [true])
  assert.ok(textOf(byLabel(render(), '书目补全预览')).includes('年份：2026'))
  assert.ok(textOf(byLabel(render(), '论文信息')).includes('找到 2 个可补全字段'))
  libRows(render())[1].props.onClick()
  assert.equal(byText(render(), '保存补全项'), undefined, 'a preview for A cannot be saved into B')
  assert.equal(textOf(byLabel(render(), '论文信息')).includes('找到 2 个可补全字段'), false)
  libRows(render())[0].props.onClick()
  byText(render(), '保存补全项').props.onClick()
  await settle()
  assert.deepEqual(calls.filter(call => call.path === '/metadata').map(call => [call.body.documentId, call.body.dryRun]), [[A, true], [A, false]])
  assert.ok(textOf(byLabel(render(), '论文信息')).includes('已保存 2 个补全字段'))
})

test('书目查询失败在按钮旁显示原因，重试可恢复预览', async t => {
  let attempt = 0
  const { render } = await openLibrary(t, { metadata: () => ++attempt === 1
    ? { __status: 400, error: '书目来源请求失败（HTTP 503）。' }
    : { ok: true, enrichment: { status: 'ready', fields: { year: '2026' } } } })
  libRows(render())[0].props.onClick()
  byText(render(), '补全书目信息').props.onClick()
  await settle()
  const info = byLabel(render(), '论文信息')
  assert.ok(textOf(info).includes('HTTP 503'))
  assert.equal(findNodes(info, node => node.props?.role === 'alert').length, 1)
  assert.equal(byText(info, '补全书目信息').props.disabled, false)
  assert.equal(byLabel(info, '书目补全预览'), undefined)
  byText(info, '补全书目信息').props.onClick()
  await settle()
  assert.ok(byText(byLabel(render(), '论文信息'), '保存补全项'))
  assert.equal(findNodes(byLabel(render(), '论文信息'), node => node.props?.role === 'alert').length, 0)
})

test('书目补全没有可保存字段时也在详情内给出明确结果', async t => {
  for (const [enrichment, expected] of [
    [{ status: 'unchanged', fields: {} }, '没有可自动补全的空缺'],
    [{ status: 'candidates', fields: {}, candidates: [] }, '未找到可核对的书目候选'],
    [{ status: 'version-conflict', fields: {}, proposed: { year: '2026' } }, '出版年份或版本冲突'],
  ]) {
    await t.test(enrichment.status, async t => {
      const { render } = await openLibrary(t, { metadata: () => ({ ok: true, enrichment }) })
      libRows(render())[0].props.onClick()
      byText(render(), '补全书目信息').props.onClick()
      await settle()
      const info = byLabel(render(), '论文信息')
      assert.ok(textOf(info).includes(expected))
      assert.equal(byText(info, '保存补全项'), undefined)
    })
  }
})

// 「待确认」那批（只有候选、没有一条题名完全一致）同样要有可执行的下一步：
// 把候选清单交给 AI 判断哪条是同一篇，而不是只把候选列出来让人自己找。
test('只有候选时也给「交给 AI 处理」', async t => {
  const { render } = await openLibrary(t, { metadata: () => ({ ok: true, enrichment: {
    status: 'candidates', fields: {},
    candidates: [{ identifier: '2104.09864', title: 'RoFormer: Enhanced Transformer', authors: ['Jianlin Su'], year: '2021', source: 'arxiv', match: 'exact' }],
  } }) })
  libRows(render())[0].props.onClick()
  byText(render(), '补全书目信息').props.onClick()
  await settle()
  const preview = byLabel(render(), '书目补全预览')
  assert.ok(byText(preview, '交给 AI 处理'))
  assert.equal(byText(preview, '保存补全项'), undefined, '没有确定标识就不该直接保存')
})

test('保存回包丢失时保留预览并提示核对，不声称数据未改动', async t => {
  let attempt = 0
  const { render } = await openLibrary(t, { metadata: () => ++attempt === 1
    ? { ok: true, enrichment: { status: 'ready', fields: { year: '2026' } } }
    : { __status: 502, error: '网关响应失败' } })
  libRows(render())[0].props.onClick()
  byText(render(), '补全书目信息').props.onClick()
  await settle()
  byText(render(), '保存补全项').props.onClick()
  await settle()
  const info = byLabel(render(), '论文信息')
  assert.ok(textOf(info).includes('请刷新信息核对保存结果后重试'))
  assert.equal(textOf(info).includes('原有信息未改动'), false)
  assert.ok(byText(info, '保存补全项'))
})

/**
 * 切到对话页会卸载文献库面板 —— 组件 state 跟着走光，而后台批量循环还在跑。
 * 用户报过这件事：切回来进度与结果都不见了，看起来像白跑。
 * 结算必须住在模块级槽位里，重新挂载的那一份要读得到。
 */
test('批量补全的结算跟着模块走:面板重新挂载后仍然可见', async t => {
  const { render, remount } = await openLibrary(t, {
    items: [entry(A), entry(B)],
    metadata: () => ({ ok: true, enrichment: { status: 'ready', fields: { year: '2026' }, auto: true, matchedBy: 'crossref' } }),
  })
  byText(render(), '补全书目').props.onClick()
  for (let attempt = 0; attempt < 30 && !textOf(render()).includes('自动补齐'); attempt++) await settle()
  assert.ok(textOf(render()).includes('自动补齐'), '批量结束要留下可读的结算')
  assert.ok(textOf(remount()).includes('自动补齐'), '重新挂载后仍读得到结算')
})

test('batch completion reports version conflicts and locates the affected paper', async t => {
  const { render } = await openLibrary(t, { metadata: () => ({ ok: true,
    enrichment: { status: 'version-conflict', fields: {}, proposed: { year: '2026' } } }) })
  byText(render(), '补全书目').props.onClick()
  await settle()
  assert.ok(textOf(render()).includes('1 篇出版年份或版本冲突、未保存'))
  assert.equal(textOf(render()).includes('没有可补的空缺'), false)
  const review = byLabel(render(), '书目补全待核对论文')
  byText(review, '版本冲突：ax.pdf').props.onClick()
  await settle()
  // 点一条**直接打开候选预览**（不用再滚到详情里点一次「补全书目信息」）——
  // 用户报过「只弹出了问题，无法人工决定」，那一跳就是卡点。
  const preview = byLabel(render(), '书目补全预览')
  assert.ok(textOf(preview).includes('版本冲突'))
  // 冲突必须有**可执行的下一步**：用户原话是「报了我冲突，没有让我怎么处理，应该给我选项」。
  assert.ok(byText(preview, '交给 AI 处理'))
  assert.ok(byText(byLabel(render(), '论文信息'), '补全书目信息'))
})

test('batch completion includes missing publication fields even when author, year and DOI exist', async t => {
  const complete = { itemType: 'conference', doi: '10.1234/test', date: '2026-01', url: 'https://doi.org/10.1234/test',
    publicationTitle: 'Conference', publisher: 'Publisher', pages: '1-10' }
  const { render, calls } = await openLibrary(t, { items: [
    { ...entry(A), authors: ['John Smith'], year: '2026', bibliography: { ...complete, pages: '' } },
    { ...entry(B), authors: ['Jane Doe'], year: '2026', bibliography: complete },
  ], metadata: () => ({ ok: true, enrichment: { status: 'ready', fields: { pages: '1-10' } } }) })
  byText(render(), '补全书目').props.onClick()
  await settle()
  assert.deepEqual(calls.filter(call => call.path === '/metadata').map(call => call.body.documentId), [A])
  assert.ok(textOf(render()).includes('自动补齐 1 篇'))
})

test('a complete arXiv preprint does not require a publisher, pages or a formal DOI', async t => {
  const { render, calls } = await openLibrary(t, { items: [{ ...entry(A), authors: ['John Smith'], year: '2026',
    bibliography: { itemType: 'preprint', archiveId: '2601.00001', publicationTitle: 'arXiv',
      date: '2026-01-01', url: 'https://arxiv.org/abs/2601.00001' } }] })
  byText(render(), '补全书目').props.onClick()
  await settle()
  assert.equal(calls.filter(call => call.path === '/metadata').length, 0)
  assert.ok(textOf(render()).includes('没有缺书目的论文'))
})

test('batch completion skips fields explicitly cleared by user (clearedMetadata)', async t => {
  const baseBib = { itemType: 'conference', doi: '10.1234/test', date: '2026-01', url: 'https://doi.org/10.1234/test',
    publicationTitle: 'Conference', publisher: 'Publisher', pages: '' }
  const { render, calls } = await openLibrary(t, { items: [
    { ...entry(A), authors: ['John Smith'], year: '2026', bibliography: { ...baseBib }, clearedMetadata: ['pages'] },
    { ...entry(B), authors: ['Jane Doe'], year: '2026', bibliography: { ...baseBib } },
  ], metadata: () => ({ ok: true, enrichment: { status: 'ready', fields: { pages: '1-10' } } }) })
  byText(render(), '补全书目').props.onClick()
  for (let attempt = 0; attempt < 20 && !textOf(render()).includes('自动补齐'); attempt++) { await settle(); render() }
  assert.deepEqual(calls.filter(call => call.path === '/metadata').map(call => call.body.documentId), [B],
    '手动清空的 pages 不再让 A 进补全候选')
})

test('batch review list drops items resolved by external edits and keeps unresolved ones', async t => {
  const incomplete = { itemType: 'conference', doi: '10.1234/test', date: '2026-01', url: 'https://doi.org/10.1234/test',
    publicationTitle: 'Conference', publisher: 'Publisher', pages: '' }
  const items = [
    { ...entry(A), authors: ['John Smith'], year: '2025', bibliography: { ...incomplete } },
    { ...entry(B), authors: ['Jane Doe'], year: '2025', bibliography: { ...incomplete } },
  ]
  const { render } = await openLibrary(t, { items, metadata: body => {
    if (body.documentId === A) {
      // 模拟 AI 在批量运行期间把冲突字段 year 改成了人工值（pages 仍未补，靠 manual 分支移出）。
      items[0] = { ...items[0], metadataSources: { year: { provider: 'manual' } } }
    }
    return { ok: true, enrichment: { status: 'version-conflict', fields: {}, conflicts: [{ field: 'year' }], proposed: { year: '2026' } } }
  } })
  byText(render(), '补全书目').props.onClick()
  for (let attempt = 0; attempt < 30 && !textOf(render()).includes('版本冲突、未保存'); attempt++) { await settle(); render() }
  const review = byLabel(render(), '书目补全待核对论文')
  assert.ok(review, 'B 仍需核对，待核对块保留')
  assert.ok(textOf(review).includes('待人工核对 1 篇'), 'A 已由人工值覆盖冲突字段，不应还显示 2 篇')
  assert.ok(byText(review, '版本冲突：bx.pdf'))
  assert.equal(byText(review, '版本冲突：ax.pdf'), undefined, 'A 不应再出现在待核对按钮里')
})

test('batch completion counts in-flight external metadata edits as skipped, not failed or review', async t => {
  const incomplete = { itemType: 'conference', doi: '10.1234/test', date: '2026-01', url: 'https://doi.org/10.1234/test',
    publicationTitle: 'Conference', publisher: 'Publisher', pages: '' }
  const { render } = await openLibrary(t, {
    items: [{ ...entry(A), authors: ['John Smith'], year: '2025', bibliography: { ...incomplete } }],
    metadata: () => ({ __status: 400, error: '查询期间论文元数据已改变，请重新预览。' }),
  })
  byText(render(), '补全书目').props.onClick()
  for (let attempt = 0; attempt < 20 && !textOf(render()).includes('没有可补的空缺'); attempt++) { await settle(); render() }
  assert.ok(textOf(render()).includes('1 篇没有可补的空缺'))
  assert.equal(textOf(render()).includes('查询失败'), false)
  assert.equal(byLabel(render(), '书目补全待核对论文'), undefined)
})

const makePagedRows = count => Array.from({ length: count }, (_, i) => {
  const id = String(i + 1).padStart(64, '0')
  return { ...entry(id), pdfName: `paper-${i}.pdf`, title: `T${String(i).padStart(4, '0')}` }
})
const rowSpacers = tree => findNodes(byClass(tree, 'paper-lib-rows'), node => hasClass(node, 'paper-lib-window-spacer'))
const spacerHeights = tree => rowSpacers(tree).map(node => parseInt(node.props.style.height, 10))
const assertWindowGeometry = (tree, total) => {
  const count = libRows(tree).length
  const heights = spacerHeights(tree)
  assert.equal(heights.reduce((sum, h) => sum + h, 0) + count * 28, total * 28, '上下 spacer + 挂载行高必须恒等于全库总高')
  const windowOffset = heights.length === 2 ? heights[0] / 28 : 0
  const expectedBottom = (total - (windowOffset + count)) * 28
  assert.equal(heights[heights.length - 1], expectedBottom, '底部 spacer 与剩余未挂载条数一致')
  return windowOffset
}

test('列表接近已加载末尾自动加载下一页，不再显示「加载更多」按钮', async t => {
  const total = 200
  const { render, calls } = await openLibrary(t, { items: makePagedRows(total) })
  assert.equal(libRows(render()).length, 50, '首屏只挂载第一页 50 条')
  assert.equal(textOf(render()).includes('加载更多'), false, '加载更多按钮已移除')
  const scroll = async top => {
    byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: { scrollTop: top, clientHeight: 500 } })
    for (let i = 0; i < 4; i++) { await settle(); render() }
  }
  await scroll(100)
  assert.equal(libRows(render()).length, 100, '预取跑道（1400px）覆盖首屏时自动缓冲下一页')
  await scroll(900)
  assert.equal(libRows(render()).length, 150, '跑道低于阈值时自动再补一页维持缓冲')
  const nextReq = calls.find(call => call.path === '/library' && new URLSearchParams(call.query).get('offset') === '50')
  assert.ok(nextReq, '自动加载按 offset=50, limit=50 请求')
  assert.equal(new URLSearchParams(nextReq.query).get('limit'), '50')
  assert.equal(new URLSearchParams(nextReq.query).get('lite'), '1', '相邻页加载走 lite=1 跳过全库 facets 统计')
})

test('向下滚动裁掉上方与加载方向相背的整页旧条目，spacer 补高且窗口刷新不缩回首页', async t => {
  const total = 400
  const { client, render } = await openLibrary(t, { items: makePagedRows(total) })
  const scroll = async top => {
    byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: { scrollTop: top, clientHeight: 500 } })
    for (let i = 0; i < 4; i++) { await settle(); render() }
  }
  for (let top = 450; top <= 9600; top += 380) await scroll(top)
  let tree = render()
  const rows = libRows(tree)
  const heights = spacerHeights(tree)
  assert.ok(heights.length >= 1 && heights[0] > 0, '向下滚深后上方已裁掉旧条目，出现非零顶部 spacer')
  const windowOffset = assertWindowGeometry(tree, total)
  assert.ok(rows.length <= 300 && rows.length > 50, `窗口挂载数有界：${rows.length}，spacers=${JSON.stringify(spacerHeights(tree))}，首=${textOf(rows[0] ?? {})}`)
  assert.ok(textOf(rows[0]).includes(`T${String(windowOffset).padStart(4, '0')}`), '首条挂载行与 windowOffset 对应')
  assert.ok(textOf(rows[rows.length - 1]).includes(`T${String(windowOffset + rows.length - 1).padStart(4, '0')}`), '窗口内条目连续无断档')

  // 不带参数的 load()（十几处星标/标签/外部取消注入刷新共用）保持当前窗口。
  await client.loadLibraryView()
  for (let i = 0; i < 4; i++) { await settle(); render() }
  tree = render()
  assertWindowGeometry(tree, total)
  const afterHeights = spacerHeights(tree)
  const afterOffset = afterHeights.length === 2 ? afterHeights[0] / 28 : 0
  assert.equal(afterOffset, windowOffset, '窗口刷新后起始位置不变')
  assert.equal(libRows(tree).length, rows.length, '窗口刷新后挂载条数不缩回 50')
})

test('向上滚动接近窗口上沿自动前插上一页并裁下方相背条目', async t => {
  const total = 300
  const { render } = await openLibrary(t, { items: makePagedRows(total) })
  const scroll = async top => {
    byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: { scrollTop: top, clientHeight: 500 } })
    for (let i = 0; i < 4; i++) { await settle(); render() }
  }
  for (let top = 450; top <= 6200; top += 380) await scroll(top)
  const beforeSpacers = spacerHeights(render())
  const beforeOffset = beforeSpacers.length === 2 ? beforeSpacers[0] / 28 : 0
  assert.ok(beforeOffset > 0, '先滚出非零窗口起点')
  // 向上滚：离当前已加载行起点（windowOffset*28）600px 以内即前插上一页。
  const targetTop = beforeOffset * 28 + 300
  await scroll(beforeOffset * 28 + 1800)
  await scroll(targetTop)
  const tree = render()
  assertWindowGeometry(tree, total)
  const afterSpacers = spacerHeights(tree)
  const afterOffset = afterSpacers.length === 2 ? afterSpacers[0] / 28 : 0
  assert.ok(afterOffset < beforeOffset, `向上自动前插后窗口起点前移：${beforeOffset} -> ${afterOffset}`)
  assert.ok(textOf(libRows(tree)[0]).includes(`T${String(afterOffset).padStart(4, '0')}`), '前插后首行与全局下标对齐')
})

test('同一帧内连续滚动只处理一次，停顿后才成页裁剪', async t => {
  const previous = globalThis.requestAnimationFrame
  const frames = []
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previous
  })
  const { render, calls } = await openLibrary(t, { items: makePagedRows(400) })
  const node = { scrollTop: 0, clientHeight: 500 }
  const scroll = top => {
    node.scrollTop = top
    byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: node })
  }
  const paintFrame = async () => {
    assert.equal(frames.length, 1, '一帧只排一个回调')
    frames.shift()()
    for (let i = 0; i < 4; i++) { await settle(); render() }
  }
  scroll(980); scroll(995); scroll(1000)
  assert.equal(frames.length, 1, '同一帧的多个 scroll 事件合并')
  assert.equal(libRows(render()).length, 50, '帧回调前不提交窗口更新')
  await paintFrame()
  assert.equal(libRows(render()).length, 150, '一帧内一次批量预取补足两页跑道')
  const adjacent = calls.filter(call => call.path === '/library' && new URLSearchParams(call.query).get('lite') === '1')
  assert.equal(adjacent.length, 1, '连续滚动事件只发一次相邻页请求')
  assert.equal(new URLSearchParams(adjacent[0].query).get('limit'), '100', '两页跑道合并为一个请求')
  assert.equal(libRows(render()).length, 150, '帧回调中不立即裁剪，避免手势中重排')
  scroll(400)
  await paintFrame()
  assert.equal(libRows(render()).length, 150, '反向上滑后的第一帧仍保留窗口')
  await new Promise(resolve => setTimeout(resolve, 180))
  assert.equal(libRows(render()).length, 100, '滚动停顿后才裁掉远离视口的整页尾部')
  assert.ok(textOf(libRows(render())[0]).includes('T0000'), '裁剪不移动窗口头')
})

test('向下滚动中停顿只回收视口上方，继续下滑不会掉进未加载空白区', async t => {
  const previous = globalThis.requestAnimationFrame
  const frames = []
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previous
  })
  const { render, calls } = await openLibrary(t, { items: makePagedRows(400) })
  const node = { scrollTop: 0, clientHeight: 500 }
  const scroll = top => {
    node.scrollTop = top
    byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: node })
  }
  const paintFrame = async () => {
    assert.equal(frames.length, 1, '一帧只排一个回调')
    frames.shift()()
    for (let i = 0; i < 4; i++) { await settle(); render() }
  }
  scroll(900)
  await paintFrame()
  assert.equal(libRows(render()).length, 150, '第一次下滑就把向下跑道补到两页')
  await new Promise(resolve => setTimeout(resolve, 180))
  const paused = render()
  assert.equal(libRows(paused).length, 150, '向下停顿期间不能裁掉视口下方的预取跑道')
  assert.ok(textOf(libRows(paused)[149]).includes('T0149'), '最后一条预取行仍在挂载窗口内')
  const adjacent = calls.filter(call => call.path === '/library' && new URLSearchParams(call.query).get('lite') === '1')
  assert.deepEqual(adjacent.map(call => Number(new URLSearchParams(call.query).get('offset'))), [50, 100],
    '停顿没有让窗口后退，也没有重新请求已经加载的页')
  scroll(2500)
  await paintFrame()
  assert.equal(libRows(render()).length, 160, '恢复下滑时沿现有跑道继续追加，不出现空窗')
  const resumed = calls.filter(call => call.path === '/library' && new URLSearchParams(call.query).get('lite') === '1')
  assert.deepEqual(resumed.map(call => Number(new URLSearchParams(call.query).get('offset'))), [50, 100, 150],
    '恢复下滑从已加载的 150 条之后继续，不重复请求 runway 内的旧页')
})

test('深处直接拖动滚动条时持续批量补页，直到视口与底部预取跑道都落在已挂载范围', async t => {
  const previous = globalThis.requestAnimationFrame
  const frames = []
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previous
  })
  const total = 4000
  const { render } = await openLibrary(t, { items: makePagedRows(total) })
  const node = { scrollTop: 3500 * 28, clientHeight: 500 }
  byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: node })
  assert.equal(frames.length, 1)
  frames.shift()()
  for (let i = 0; i < 80; i++) { await settle(); render() }
  const tree = render()
  const rows = libRows(tree)
  const offset = assertWindowGeometry(tree, total)
  const viewportBottom = Math.ceil((node.scrollTop + node.clientHeight) / 28)
  assert.ok(rows.length > 0)
  assert.ok(offset + rows.length >= viewportBottom,
    `深处跳转后视口不能落进底部 spacer：已加载到 ${offset + rows.length}，视口底部 ${viewportBottom}`)
  assert.ok(textOf(rows[0]).includes(`T${String(offset).padStart(4, '0')}`), '窗口首行与顶部 spacer 对应')
})

test('深处补页在飞时轻微回滑仍补到视口，不因方向反转丢掉眼前的新行', async t => {
  const previous = globalThis.requestAnimationFrame
  const frames = []
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previous
  })
  const total = 4000
  const { render } = await openLibrary(t, { items: makePagedRows(total) })
  const node = { scrollTop: 3500 * 28, clientHeight: 500 }
  const baseFetch = globalThis.fetch
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  let held = 0
  globalThis.fetch = async (url, options) => {
    const full = String(url)
    const query = new URLSearchParams(full.includes('?') ? full.slice(full.indexOf('?') + 1) : '')
    if (full.includes('/library?') && query.get('lite') === '1') {
      held += 1
      await gate
    }
    return baseFetch(url, options)
  }
  try {
    const scroll = top => {
      node.scrollTop = top
      byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: node })
    }
    scroll(3500 * 28)
    assert.equal(frames.length, 1)
    frames.shift()()
    for (let i = 0; i < 8; i++) await settle()
    assert.equal(held, 1, '深处补页已进入在飞请求')
    // 用户尚在已加载窗口下方，只轻微回滑 100px；手势已经反向，但眼前仍是空白。
    scroll(3500 * 28 - 100)
    assert.equal(frames.length, 1)
    frames.shift()()
    for (let i = 0; i < 4; i++) await settle()
    assert.equal(held, 1, '反向时仍复用同一在飞任务，不并发请求')
    releaseGate()
    for (let i = 0; i < 160; i++) { await settle(); render() }
    const tree = render()
    const rows = libRows(tree)
    const offset = assertWindowGeometry(tree, total)
    const viewportBottom = Math.ceil((node.scrollTop + node.clientHeight) / 28)
    assert.ok(offset + rows.length >= viewportBottom,
      `轻微回滑不能停在空白里：已加载到 ${offset + rows.length}，视口底部 ${viewportBottom}`)
    assert.ok(textOf(rows[0]).includes(`T${String(offset).padStart(4, '0')}`), '回滑后窗口首行仍与顶部 spacer 对应')
  } finally {
    releaseGate()
    globalThis.fetch = baseFetch
  }
})

test('向下预取在飞时反向上滑，响应落地后立即改补上一页', async t => {
  const previous = globalThis.requestAnimationFrame
  const frames = []
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = previous
  })
  const { render, calls } = await openLibrary(t, { items: makePagedRows(400) })
  const node = { scrollTop: 0, clientHeight: 500 }
  const scroll = top => {
    node.scrollTop = top
    byClass(render(), 'paper-lib-rows').props.onScroll({ currentTarget: node })
  }
  const paintFrame = async () => {
    assert.equal(frames.length, 1, '一帧只排一个回调')
    frames.shift()()
    for (let i = 0; i < 6; i++) { await settle(); render() }
  }
  scroll(1000)
  await paintFrame()
  assert.equal(libRows(render()).length, 150, '首次下滑一次补两页')
  scroll(2300)
  await paintFrame()
  assert.equal(spacerHeights(render())[0], 40 * 28, '到达窗口上限后只裁掉顶部相背的一页内余量')
  assert.equal(libRows(render()).length, 160)
  const baseFetch = globalThis.fetch
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  let held = 0
  globalThis.fetch = async (url, options) => {
    const full = String(url)
    const query = new URLSearchParams(full.includes('?') ? full.slice(full.indexOf('?') + 1) : '')
    if (full.includes('/library?') && query.get('lite') === '1' && query.get('offset') === '200') {
      held += 1
      await gate
    }
    return baseFetch(url, options)
  }
  try {
    scroll(3700)
    assert.equal(frames.length, 1, '向下滚动排入一帧')
    frames.shift()()
    for (let i = 0; i < 4; i++) await settle()
    assert.equal(held, 1, '向下预取已进入在飞请求')
    scroll(1700)
    assert.equal(frames.length, 1, '反向上滑排入下一帧')
    frames.shift()()
    for (let i = 0; i < 4; i++) await settle()
    assert.equal(libRows(render()).length, 160, '反向上滑时旧窗口没有被提前裁掉')
    releaseGate()
    for (let i = 0; i < 14; i++) { await settle(); render() }
    const after = render()
    const finalHeights = spacerHeights(after)
    assert.equal(finalHeights.length === 2 ? finalHeights[0] / 28 : 0, 0, '上一页已经前插，窗口回到起点')
    assert.equal(finalHeights[finalHeights.length - 1], (400 - 160) * 28, '底部 spacer 仍精确补齐未挂载余量')
    assert.equal(libRows(after).length, 160, '窗口仍有一页以上且不超上限')
    assert.ok(textOf(libRows(after)[0]).includes('T0000'), '反向后补回的是更早的条目')
    const adjacent = calls.filter(call => call.path === '/library' && new URLSearchParams(call.query).get('lite') === '1')
    const offsets = adjacent.map(call => Number(new URLSearchParams(call.query).get('offset')))
    assert.ok(offsets.includes(0), '反向后真正发出了上一页请求')
    assert.ok(offsets.lastIndexOf(0) > offsets.indexOf(200), '上一页请求发生在被挂起的向下响应结算之后')
  } finally {
    releaseGate()
    globalThis.fetch = baseFetch
  }
})

test('batch completion bounds concurrency, survives a failed paper and rejects a duplicate start', { timeout: 10000 }, async t => {
  const C = 'c'.repeat(64)
  const { render, remount } = await openLibrary(t, { items: [entry(A), entry(B), entry(C)] })
  const fetch = globalThis.fetch
  const releases = [], jobs = []
  let active = 0, peak = 0, calls = 0
  let entered
  const twoStarted = new Promise(resolve => { entered = resolve })
  globalThis.fetch = (url, options) => {
    if (!String(url).endsWith('/metadata')) return fetch(url, options)
    calls++; active++; peak = Math.max(peak, active)
    const id = JSON.parse(options.body).documentId
    const job = new Promise(resolve => { releases.push(resolve) }).then(() => {
      active--
      return { ok: true, json: async () => id === B ? { ok: false, notice: 'fixture failure' }
        : { ok: true, enrichment: { status: 'ready', fields: { year: '2026' } } } }
    })
    jobs.push(job)
    if (calls === 2) entered()
    return job
  }
  try {
    byText(render(), '补全书目').props.onClick()
    await twoStarted
    assert.equal(calls, 2)
    byText(remount(), '补全中 0/3').props.onClick()
    assert.equal(calls, 2, 'the shared running state prevents a second batch')
    for (let i = 0; i < 20 && calls < 3; i++) { releases.forEach(resolve => resolve()); await settle() }
    releases.forEach(resolve => resolve())
    await Promise.all(jobs)
    await settle()
    assert.equal(calls, 3)
    assert.equal(peak, 2)
    assert.ok(textOf(render()).includes('自动补齐 2 篇'))
    assert.ok(textOf(render()).includes('1 篇查询失败'))
    assert.ok(byText(byLabel(render(), '书目补全待核对论文'), '查询失败：bx.pdf'))
  } finally {
    releases.forEach(resolve => resolve())
    await Promise.allSettled(jobs)
    await settle()
    globalThis.fetch = fetch
  }
})
/**
 * 下拉浮层的摆位。
 *
 * 用户当年实测的 bug：「加入集合」的目标集合下拉打开后，十条长路径的列表**顶穿屏幕底部**，
 * 后面的选项点都点不到；横向也因为路径太长撑出了右边界。当时只能自己量宽高、自己翻方向。
 *
 * 🔴 现在这套逻辑不归我们了（D198）：下拉一律走宿主的 `Menu`，它的浮层 `portal` 到
 * `document.body`、按 CSS anchor 定位，翻转与滚动上限由它自己的 useAnchoredMaxHeight 管。
 * 所以"摆位算法"这条不再有可测的自家函数 —— 测试跟着行为一起退场，换成正向的一条：
 * **下拉确实是宿主 Menu，而不是又退回自绘**。
 */
test('下拉一律走宿主的 Menu：浮层不再由本插件自己摆位（D198）', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  // 自家摆位那两段已经删干净；留着任何一段都说明有人把老路又接了回来。
  for (const gone of ['const placeSelectMenu', 'const renderSelectMenu', 'const openSelect =', '.paper-menu{', '.paper-menu-label{']) {
    assert.equal(source.includes(gone), false, '不该再有自绘下拉的' + gone)
  }
  // 下拉的实现只此一处，且用宿主 Menu。
  assert.match(source, /const selectControlOf = \(open, setOpen, label, value, options, onPick, extra = \{\}\) =>[\s\S]{0,400}?h\(Menu, \{/)
})

// ---------- 主栏批量条与右键导出（D-批量注入 / D-导出笔记） ----------

const ctrlPick = (tree, index) => libRows(tree)[index].props.onClick({ ctrlKey: true })
const batchBar = tree => byClass(tree, 'paper-lib-batch')
const menuItem = (tree, label) => byText(openMenu(tree), label)

test('排序下拉:年份只占一项,再点同一项就在新旧之间翻', async t => {
  const modes = ['added', 'title', 'opened', 'year-desc', 'year-asc']
  // 从「最近加入」出发：菜单里给出去向明确的一行，点了落在「新→旧」。
  const first = await openLibrary(t, { items: [entry(A)], extra: { sortModes: modes } })
  byLabel(first.render(), '文献库排序').props.onClick()
  const menu = openMenu(first.render())
  assert.ok(byText(menu, '年份 新→旧'), '菜单里那一行写清它会怎么排')
  assert.equal(byText(menu, '年份 旧→新'), undefined, '升降是同一项，不该摆成两行')
  byText(menu, '年份 新→旧').props.onClick()
  await settle()
  assert.deepEqual(libPosts(first.calls).pop().body, { action: 'sort', sort: 'year-desc' })

  // 已经在「新→旧」上：再点同一项就翻成「旧→新」（下拉默认吞掉重选，这里靠 onReselect）。
  const second = await openLibrary(t, { items: [entry(A)], extra: { sortModes: modes, library: { ...CATEGORY_LIBRARY, sort: 'year-desc' } } })
  byLabel(second.render(), '文献库排序').props.onClick()
  const again = openMenu(second.render())
  assert.ok(byText(again, '年份 新→旧'), '选中态那一行显示的是当前方向')
  byText(again, '年份 新→旧').props.onClick()
  await settle()
  assert.deepEqual(libPosts(second.calls).pop().body, { action: 'sort', sort: 'year-asc' }, '再点一次就是另一个方向')
})

test('排序下拉:其它方式重选同一项照旧什么都不做', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A)], extra: { sortModes: ['added', 'title', 'opened', 'year-desc', 'year-asc'] } })
  byLabel(render(), '文献库排序').props.onClick()
  byText(openMenu(render()), '最近加入').props.onClick()
  await settle()
  assert.deepEqual(libPosts(calls), [], '没换方式就不该发写请求')
})

test('批量条:未注入时是「注入所选」,点了把所选论文送进当前会话', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A), entry(B)] })
  ctrlPick(render(), 0)
  ctrlPick(render(), 1)
  const bar = batchBar(render())
  assert.ok(bar, '选中两篇后出现批量条')
  const inject = byText(bar, '注入所选')
  assert.ok(inject, '都没注入时按钮是「注入所选」')
  inject.props.onClick()
  await settle()
  const post = calls.filter(call => call.path === '/selection').pop()
  assert.ok(post, '要走 /selection 那条与阅读页单篇注入相同的路由')
  assert.deepEqual([...post.body.documentIds].sort(), [A, B].sort(), '一次带多篇')
  assert.equal(post.body.selected, true)
  assert.equal(post.body.sessionId, 'session-1', '注入按会话算,必须指名会话')
})

test('批量条:所选全都已注入时按钮变成「取消注入」', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A), entry(B)], desired: [A, B] })
  ctrlPick(render(), 0)
  ctrlPick(render(), 1)
  const off = byText(batchBar(render()), '取消注入')
  assert.ok(off, '全已注入时不再是「注入所选」')
  off.props.onClick()
  await settle()
  const post = calls.filter(call => call.path === '/selection').pop()
  assert.equal(post.body.selected, false)
  assert.deepEqual([...post.body.documentIds].sort(), [A, B].sort())
})

test('批量条:两个标签动作并成「标签 ⋯」，菜单里两项都在', async t => {
  const { render } = await openLibrary(t, { items: [entry(A)] })
  ctrlPick(render(), 0)
  const bar = batchBar(render())
  assert.equal(byText(bar, '添加标签'), undefined, '不再各占一个按钮')
  assert.equal(byText(bar, '移除标签'), undefined)
  byText(bar, '标签 ⋯').props.onClick({ preventDefault() {}, stopPropagation() {}, clientX: 5, clientY: 5 })
  assert.ok(menuItem(render(), '添加标签…'), '菜单里有添加')
  assert.ok(menuItem(render(), '移除标签…'), '菜单里有移除')
})

test('右键菜单:导出 HTML 与导出笔记都真的发出 /export（此前这两个名字在主栏作用域里不存在）', async t => {
  const { render, calls } = await openLibrary(t, { items: [entry(A)] })
  // 右键菜单也换成宿主的 Menu（D198）：光标坐标走 anchorPoint，列表仍是 [role="menu"]。
  const openMenu = () => {
    libRows(render())[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 8, clientY: 8 })
    const menu = findNodes(render(), node => node?.props?.role === 'menu')[0]
    assert.ok(menu, '右键菜单要出现')
    return menu
  }
  menuItem(render(), undefined)
  byText(openMenu(), '导出笔记').props.onClick()
  await settle()
  const notes = calls.filter(call => call.path === '/export').pop()
  assert.equal(notes.body.action, 'notes', '导出笔记走同一个导出路由')
  assert.equal(notes.body.documentId, A)
  byText(openMenu(), '导出 HTML').props.onClick()
  await settle()
  const html = calls.filter(call => call.path === '/export').pop()
  assert.equal(html.body.action, 'html')
})

test('导出与旁挂的实现住在模块级,两个面板各包一层', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  for (const name of ['exportDocumentWith', 'mirrorToSourceWith']) {
    const at = source.indexOf('const ' + name + ' = ' + (name === 'mirrorToSourceWith'
      ? 'async (documentId, io) => {'
      : 'async (documentId, action, format, io) => {'))
    assert.ok(at > 0, name + ' 定义在模块级')
    const lineStart = source.lastIndexOf(String.fromCharCode(10), at) + 1
    assert.equal(source.slice(lineStart, at), '    ', name + ' 是模块级的四格缩进，不在某个组件体内')
  }
  // 两个作用域各有自己的绑定:PaperPanel 的原实现与 LibraryView 的薄封装。
  assert.ok((source.match(/const exportDocument = /g) ?? []).length >= 2, '导出有两个绑定')
  assert.ok((source.match(/const mirrorToSource = /g) ?? []).length >= 2, '旁挂有两个绑定')
})
