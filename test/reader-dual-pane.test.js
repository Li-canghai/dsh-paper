/**
 * 并排与五档视图（D183，用户裁定）。
 *
 * 用户的三条诉求：①「原文」改成 PDF 原页 ②新增一档只显示英文正文 ③支持同时开两个论文窗口。
 * 这一批钉住它们落成的**判据**，不是落成的样子：
 *
 * - 改名不是换个字面量：所有「要不要走位图」的分支都得跟着走同一个判据，漏一处就会在
 *   某个档里静默失灵（PDF 加载不触发、选字层定位不到、高亮重涂拿错文本）。
 * - 两格必须是**两个真正独立的格**，靠宿主分栏而不是自己画两列；而两格各自记档位的前提
 *   是能分清主副 —— 判据是地址里的角色，不是宿主张口给的 paneId（它既不保序也不跨会话稳定）。
 * - 联动只在同屏并排时生效，且不能回声。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient } from './helpers.mjs'

const client = () => loadClient().client

// ---- 档位枚举 ----

test('顶栏是 PDF / 原文 / 译文 / 双语 / 笔记五档，顺序固定', () => {
  const views = client().PANE_VIEWS.map(entry => [entry.value, entry.label])
  assert.deepEqual(views, [['pdf', 'PDF'], ['src', '原文'], ['zh', '译文'], ['bi', '双语'], ['notes', '笔记']])
})

test('「原文」现在是英文正文档，「PDF」才是原页位图（D183）', () => {
  const { isPdfPane, PDF_PANE } = client()
  assert.equal(PDF_PANE, 'pdf')
  // 判据只认位图档。改名前它认 'src'，改名后仍认 'src' 就会让新的英文档去加载 PDF。
  assert.equal(isPdfPane('pdf'), true)
  assert.equal(isPdfPane('src'), false, '新的「原文」是文本档，不是位图档')
  assert.equal(isPdfPane('zh'), false)
  assert.equal(isPdfPane('notes'), false)
  assert.equal(isPdfPane(undefined), false, '认不出的一律按文本档，绝不误判成位图')
})

test('「原文」档出的是纯英文正文，不是译文', () => {
  const rows = client().readerRows([
    { id: 'b1', type: 'para', page: 1, sourceText: 'Hello world', zh: '你好，世界' },
  ])
  const lines = client().visibleRows(rows, 'src', 'single')
  assert.deepEqual(lines.map(line => [line.column, line.text, line.raw]),
    [['src', 'Hello world', true]])
})

// ---- 两格角色 ----

test('两格角色从地址读，不依赖宿主的 paneId', () => {
  const { paneRoleOf } = client()
  assert.equal(paneRoleOf('dsh-resource://paper/' + 'a'.repeat(64)), 'main')
  assert.equal(paneRoleOf('dsh-resource://paper/' + 'a'.repeat(64) + '?dual=1'), 'peer')
  // 认不出来的一律按主格：旧地址、手改过的地址、非字符串都落这里。
  assert.equal(paneRoleOf('dsh-resource://paper/x?dual=0'), 'main', 'dual=0 是显式主格')
  assert.equal(paneRoleOf('dsh-resource://paper/x?other=1'), 'main')
  assert.equal(paneRoleOf(''), 'main')
  assert.equal(paneRoleOf(null), 'main')
  assert.equal(paneRoleOf(undefined), 'main')
  // 参数顺序不影响判断。
  assert.equal(paneRoleOf('dsh-resource://paper/x?foo=2&dual=1'), 'peer')
})

test('主副两格各用各的档位键，默认档也不同', () => {
  const { panePrefKeyOf, defaultPaneViewOf } = client()
  assert.notEqual(panePrefKeyOf('main'), panePrefKeyOf('peer'), '共用一个键会让两格互相顶掉档位')
  assert.equal(defaultPaneViewOf('main'), 'zh', '主格沿用旧的默认：译文')
  assert.equal(defaultPaneViewOf('peer'), 'src', '副格是并排出来的，默认英文')
})

test('并排时副格取对偶：译文配原文、原文配译文，其余档退回原文', () => {
  const { dualPaneOf } = client()
  assert.equal(dualPaneOf('src'), 'zh')
  assert.equal(dualPaneOf('zh'), 'src')
  // PDF / 笔记 / 双语不参与对偶 —— 它们与「英中正文」不是一类东西，配对没有意义。
  assert.equal(dualPaneOf('pdf'), 'src')
  assert.equal(dualPaneOf('notes'), 'src')
  assert.equal(dualPaneOf('bi'), 'src')
})

// ---- 存在感与联动 ----

test('两格存在感：同篇才互认，不同篇不算并排', () => {
  const { noteLivePane, hasPeerPane } = client()
  const A = 'a'.repeat(64)
  const B = 'b'.repeat(64)
  const releaseMain = noteLivePane(A, 'main')
  assert.equal(hasPeerPane(A, 'main'), false, '只有自己一格时不算并排')
  assert.equal(hasPeerPane(B, 'main'), false, '别的篇更不算')
  const releasePeer = noteLivePane(A, 'peer')
  assert.equal(hasPeerPane(A, 'main'), true)
  assert.equal(hasPeerPane(A, 'peer'), true)
  releasePeer()
  assert.equal(hasPeerPane(A, 'main'), false, '副格走了，主格要立刻停掉广播')
  releaseMain()
})

test('两格加入 / 离开会通知：先挂的那格也能知道自己有对面', () => {
  const { noteLivePane, subscribeLivePanes } = client()
  let beats = 0
  const stop = subscribeLivePanes(() => { beats += 1 })
  const A = 'a'.repeat(64)
  const release = noteLivePane(A, 'peer')
  assert.equal(beats, 1, '第二格加入要通知第一格')
  release()
  assert.equal(beats, 2, '离开也要通知')
  // 重复登记同一格不该反复通知（会白触发刷新）。
  const again = noteLivePane(A, 'peer')
  noteLivePane(A, 'peer')
  assert.equal(beats, 3)
  again()
  stop()
})

test('联动锚点：同锚不重发，订阅方能收到，退订后不再收到', () => {
  const { publishScrollAnchor, subscribeScrollAnchor } = client()
  const seen = []
  const stop = subscribeScrollAnchor(anchor => seen.push(anchor))
  const A = 'a'.repeat(64)
  publishScrollAnchor(A, 'b1', 'main')
  publishScrollAnchor(A, 'b1', 'main')
  assert.equal(seen.length, 1, '同一个锚点反复广播是白花的重排')
  publishScrollAnchor(A, 'b2', 'main')
  assert.equal(seen.length, 2)
  // 空值不广播：没有块就没有可比对的锚。
  publishScrollAnchor(A, '', 'main')
  publishScrollAnchor('', 'b1', 'main')
  assert.equal(seen.length, 2)
  stop()
  publishScrollAnchor(A, 'b3', 'main')
  assert.equal(seen.length, 2, '退订之后不该再收到')
})

test('订阅方抛错不影响其他订阅方，也不打断滚动', () => {
  const { publishScrollAnchor, subscribeScrollAnchor } = client()
  const seen = []
  const stopBad = subscribeScrollAnchor(() => { throw new Error('这一格正在卸载') })
  const stopGood = subscribeScrollAnchor(anchor => seen.push(anchor.blockId))
  publishScrollAnchor('d'.repeat(64), 'b9', 'main')
  assert.deepEqual(seen, ['b9'], '一个订阅方出错不该拖垮另一个')
  stopBad(); stopGood()
})

test('原页档是全仓唯一不发滚动锚点的档，翻页必须由 changePdfPage 显式补发（D188）', () => {
  const { shouldFollowAnchor } = client()
  const A = 'a'.repeat(64)
  // 🔴 这条钉的是「为什么必须显式补发」这个前提，而不是补发那一行本身：
  // 正文档靠 onScroll 发锚点，而原页档的 onScroll 是 undefined（翻页是按钮，不产生 scroll 事件）。
  // 所以原页档要联动，只能由翻页那一刻自己发。
  //
  // 反过来说：一个从原页档发出来的锚点，对面必须收 —— 它的 from 是主格/副格之一，
  // 与其它档发出的锚点没有任何区别。
  const peerSelf = { live: true, role: 'peer', documentId: A }
  assert.equal(shouldFollowAnchor({ documentId: A, blockId: 'b5', from: 'main' }, peerSelf), true,
    '原页档发出的锚点与其它档同形，对面照收')
  // 自己发的仍然要挡住（否则翻页会来回推）。
  assert.equal(shouldFollowAnchor({ documentId: A, blockId: 'b5', from: 'peer' }, peerSelf), false)
})

test('跟随锚点的三个条件：联动开着、不是自己发的、同一篇', () => {
  const { shouldFollowAnchor } = client()
  const A = 'a'.repeat(64)
  const self = { live: true, role: 'peer', documentId: A }
  assert.equal(shouldFollowAnchor({ documentId: A, blockId: 'b1', from: 'main' }, self), true)
  // ① 联动没开：单格阅读时不该被拽走。
  assert.equal(shouldFollowAnchor({ documentId: A, blockId: 'b1', from: 'main' }, { ...self, live: false }), false)
  // ② 自己发的：没有这条，两格互相推着滚到底（回声）。
  assert.equal(shouldFollowAnchor({ documentId: A, blockId: 'b1', from: 'peer' }, self), false)
  // ③ 另一篇的：两格各自换篇时，旧篇的锚点不能拽走新篇。
  assert.equal(shouldFollowAnchor({ documentId: 'b'.repeat(64), blockId: 'b1', from: 'main' }, self), false)
  // 空锚点：没有块就没有可比对的锚。
  assert.equal(shouldFollowAnchor({ documentId: A, blockId: '', from: 'main' }, self), false)
  assert.equal(shouldFollowAnchor(null, self), false)
})

test('没有登记宿主分栏时，并排老实回「不支持」而不是假装成功', () => {
  const { openPaperDualPane } = client()
  assert.equal(openPaperDualPane('a'.repeat(64), 'src'), 'unsupported')
})

test('并排的成功判据是「宿主真给了新格」，不是「调用没抛错」（D186）', () => {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client } = loadClient(React, primitives)
  const A = 'a'.repeat(64)
  // 最小 ctx 桩：apply 只需要这五个成员（实测枚举出来的）。
  const mounted = []
  const makeCtx = sidebarRight => ({
    effect: setup => setup(),
    sidebarRightTabs: { register: () => () => {} },
    slots: { inject: (_n, cb) => cb(), register: () => () => {} },
    sidebarRight: { registerCloseHandler() { return () => {} }, ...sidebarRight },
    layout: { openRightbar: () => {} },
  })

  // ① 宿主分不了栏：split() 回 undefined。**没抛错**，但也没分成功 —— 必须是 blocked。
  const noSplit = []
  client.apply(makeCtx({
    openResource: (...args) => noSplit.push(args),
    split: () => undefined,
  }))
  assert.equal(client.openPaperDualPane(A, 'src'), 'blocked', 'split 回 undefined 就是分不了，不许报 opened')
  assert.equal(noSplit.length, 0, '分不出新格就不该把副格资源塞进去（那会在主格里多出一条重复 tab）')

  // ② 宿主给了新格：split() 回 paneId —— 这才算 opened，且资源要落进那一格。
  const opened = []
  client.apply(makeCtx({
    openResource: (...args) => opened.push(args),
    split: () => 'pane-2',
  }))
  assert.equal(client.openPaperDualPane(A, 'src'), 'opened')
  assert.equal(opened.length, 1, '分成之后才投递副格资源')
  assert.equal(opened[0][1].paneId, 'pane-2', '副格必须落进新开的那一格，不是当前格')
  assert.match(String(opened[0][0]), /dual=1/, '副格地址要带角色标记，否则宿主按 contentId 去重')
})

// ---- 平滑跟随（D189） ----

/** 一个块：bottom 是视口坐标、height 是块高。 */
const blockRect = (bottom, height) => ({ bottom, height })

test('锚点带上「这一块被滚过去了多少」，不再只给块 id（D189）', () => {
  const { topAnchorOf, blockOffsetRatioOf } = client()
  // 容器上沿在 100；b1 整块在上沿之上（bottom 80）已滚过去，b2 bottom 180、高 400
  // → 块顶在 -220，滚过去 100 - (-220) = 320，读掉了 320/400 = 0.8。
  const area = {
    getBoundingClientRect: () => ({ top: 100 }),
    querySelectorAll: () => [
      { getAttribute: () => 'b1', getBoundingClientRect: () => blockRect(80, 40) },
      { getAttribute: () => 'b2', getBoundingClientRect: () => blockRect(180, 400) },
      { getAttribute: () => 'b3', getBoundingClientRect: () => blockRect(500, 100) },
    ],
  }
  const anchor = topAnchorOf(area)
  assert.equal(anchor.blockId, 'b2', '跨过上沿的那一段才是正在读的')
  assert.ok(Math.abs(anchor.ratio - 0.8) < 1e-9, '这一块读掉了八成，剩下的两成才刚露头')
  // 🔴 只给块 id 就会让对面把这整块对齐到自己的上沿，两边永远差着「这一块里已经读掉的部分」——
  // 用户报的「滑走一个块马上滑完这个块」正是这个落差被一次性补上。
  assert.equal(topAnchorOf(null), null)
  assert.equal(topAnchorOf({}), null)
  assert.equal(topAnchorOf({ querySelectorAll: () => [] }), null)
  // 比例有界：[0, 1]，量不出来是 0（不编）。
  assert.equal(blockOffsetRatioOf(blockRect(180, 400), 100), 0.8)
  assert.equal(blockOffsetRatioOf(blockRect(600, 400), 100), 0, '整块在上沿之下 = 没读过')
  assert.equal(blockOffsetRatioOf(blockRect(20, 400), 100), 1, '整块在上沿之上 = 整块读过')
  assert.equal(blockOffsetRatioOf(null, 100), 0)
  assert.equal(blockOffsetRatioOf(blockRect(180, 0), 100), 0, '块高量不出来时不算比例')
})

test('落点是「块顶 + 块高 × 比例」，不是把整块对齐到上沿', () => {
  const { blockScrollTopOf } = client()
  // 容器上沿在 100、当前 scrollTop 500；目标块 top 在 400（视口坐标），块高 400，读了 0.25。
  const container = { scrollTop: 500, getBoundingClientRect: () => ({ top: 100 }) }
  const node = { getBoundingClientRect: () => ({ top: 400, height: 400 }) }
  // 块顶在文档坐标 500 + (400 - 100) = 800；再加上块内的 100 → 900。
  assert.equal(blockScrollTopOf(container, node, 0.25), 900)
  assert.equal(blockScrollTopOf(container, node, 0), 800)
  assert.equal(blockScrollTopOf(container, node, 1), 1200)
  // 超界的比例夹到 [0, 1]：一条脏锚点不该把对面甩到别的段去。
  assert.equal(blockScrollTopOf(container, node, 7), 1200)
  assert.equal(blockScrollTopOf(container, node, -3), 800)
  // 量不出来 → null（调用方什么都不做）。
  assert.equal(blockScrollTopOf(container, {}, 0), null)
  assert.equal(blockScrollTopOf({}, node, 0), null)
})

test('跟随一帧：按比例收敛，且永不越过目标', () => {
  const { followStep, FOLLOW_ALPHA } = client()
  const start = followStep(0, 1000)
  assert.ok(start > 0 && start < 1000, '第一帧只走一部分，不是瞬移')
  assert.equal(start, 1000 * FOLLOW_ALPHA)
  let pos = 0
  let frames = 0
  while (pos !== 1000 && frames < 200) {
    const next = followStep(pos, 1000)
    assert.ok(next >= pos, '不该往回走')
    assert.ok(next <= 1000, '绝不越过目标')
    pos = next
    frames += 1
  }
  assert.equal(pos, 1000, '最终精确落到目标 ——「定位依然准确」靠的就是这一下')
  assert.ok(frames < 60, '一秒钟之内该走完，实测 ' + frames + ' 帧')
  assert.equal(followStep(1000, 0), 1000 - 1000 * FOLLOW_ALPHA)
  assert.equal(followStep(1000, 1000), 1000)
  assert.equal(followStep(0.2, 0), 0, '差得比半像素还少时直接落到目标上')
  assert.equal(followStep(Number.NaN, 42), 42)
})

test('锚点的块内比例量化到 2% 一档：逐次广播只是让对面白算', () => {
  const { publishScrollAnchor, subscribeScrollAnchor } = client()
  const seen = []
  const stop = subscribeScrollAnchor(anchor => seen.push(anchor.ratio))
  const A = 'a'.repeat(64)
  publishScrollAnchor(A, 'b1', 'main', 0.2)
  publishScrollAnchor(A, 'b1', 'main', 0.201)
  assert.equal(seen.length, 1, '同一档比例不重复广播')
  publishScrollAnchor(A, 'b1', 'main', 0.5)
  assert.equal(seen.length, 2)
  assert.equal(seen[1], 0.5)
  publishScrollAnchor(A, 'b2', 'main')
  assert.equal(seen[2], 0, '不给比例时是 0（翻页那种「从这一块开头读」）')
  stop()
})

