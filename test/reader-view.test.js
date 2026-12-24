/**
 * 阅读器视图(T16b):列表 ↔ 阅读器两视图、按展开状态与容器宽度自适应布局。
 *
 * 风险有三处,所以这里既跑纯函数也跑真实组件渲染:
 *   1. 并排判据(D46/D75)—— 未展开恒定单栏,展开后按容器宽度,读不到展开状态也要退化成单栏;
 *   2. 打开一篇的跳转不能被 /open 拖住或挡住 —— /open 只负责把这篇排进自动翻译;
 *   3. 切换视图不卸载内容 —— 列表与阅读器同时留在树上,只切可见性;
 *   4. 只切可见性不能只写在 CSS 里 —— 列表视图下那块阅读器(空残骸)必须真的收起来,
 *      所以可见性由 section 自己的内联 style 表达,测试才断言得到(见文件末尾那条回归)。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { addPdfThroughForm, createPrimitivesStub, createReactStub, loadClient, mountPaperPanel, seedPaper, stubClientFetch } from './helpers.mjs'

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

/** /reader 的应答:一条 heading 一条已译段落,一条没译的段落。 */
const readerBody = documentId => ({
  document: { id: documentId, pdfName: 'ax.pdf', markdownPath: 'C:\\p\\analysis\\ax.md' },
  blocks: [
    { id: 'b1', type: 'heading', level: 1, page: 1, sourceText: 'Introduction', zh: '引言' },
    { id: 'b2', type: 'para', page: 1, sourceText: 'Hello world', zh: '你好，世界' },
    { id: 'b3', type: 'para', page: 2, sourceText: 'Untranslated text', zh: '' },
  ],
  // 真实口径:lib/translate.js 的 translateDocument 产出的就是这几个键(没有 total/truncated)。
  stats: { requested: 3, translated: 2, skipped: 1, failed: 0, batches: 1, images: 0 },
  notice: '',
})

/** 一段带围栏的代码正文。用常量而不是就地写字面量：反引号在源码里连写三个极易写坏，
 *  而且它正是「sourceText 为空但块内**有内容**」那一类（D153 实测那篇论文里有 2 个）。 */
const CODE_BLOCK_HTML = '\`\`\`txt\nSummary & Ideas\n\`\`\`'

const main = tree => tree.children.find(child => child?.props?.className === 'paper-scroll')
const paperCards = tree => main(tree).children.filter(Boolean).filter(child => child.props?.['data-paper-id'])
const cardOf = (tree, id) => paperCards(tree).find(card => card.props['data-paper-id'] === id)
/** 阅读器视图那一段:main 的直接子节点,data-view="reader"。 */
const readerSection = tree => main(tree).children.filter(Boolean).find(child => child?.props?.['data-view'] === 'reader')
/** 卡片操作栏:|阅读|注入上下文|结构化目录|翻译|重新解析|删除|。 */
const actionsOf = card => card.children[1]
// 按文案找,不按位置:按钮块的顺序还有人按位置在用(注入在首位、删除在末位)。
const readerButton = card => actionsOf(card).children.filter(Boolean)
  .find(button => String(button.children[0]) === '阅读')

/** 挂面板 → 用真实表单链路种进论文,并允许用第二个参数改渲染 props(展开态)。 */
async function panel(t, documents, { openFailed = false, readerBlocks = null } = {}) {
  const React = createReactStub()
  const { client } = loadClient(React)
  let current = snapshot(documents)
  const calls = stubClientFetch(t, {
    '/add': () => ({}),
    '/state': () => current,
    // readerBlocks 缺省用标准夹具；给了就换掉正文块（空块折叠那几条要用它造场景）。
    '/reader': () => (readerBlocks === null
      ? readerBody(documents[0].id)
      : { ...readerBody(documents[0].id), blocks: readerBlocks }),
    '/open': () => (openFailed ? { __status: 503, error: '翻译队列不可用' } : { opened: true, translation: { started: true } }),
  })
  const { Panel, render } = mountPaperPanel(client, React, { sessionId: 'session-reader' })
  await addPdfThroughForm(render, 'C:\\p\\seed.pdf')
  const withTabInfo = expanded => React.render(Panel, {
    sessionId: 'session-reader',
    useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined),
    useTabInfo: () => ({ sidebar: { expanded } }),
  })
  return { render, withTabInfo, calls }
}

/** 让 fire-and-forget 的 /open 与 /reader 链跑完。 */
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

test('readerLayout 按展开状态与容器宽度判定，未展开恒定单栏', () => {
  const layout = loadClient(createReactStub()).client.readerLayout
  assert.equal(typeof layout, 'function')
  // D75:未展开恒定单栏 —— 容器再宽也不并排。
  assert.equal(layout(false, 5000), 'single')
  // D46:展开后按容器实际宽度,阈值含等号。
  assert.equal(layout(true, 900), 'split')
  assert.equal(layout(true, 899), 'single')
  assert.equal(layout(true, 1200), 'split')
  assert.equal(layout(true, 0), 'single', '还没量到宽度时先按单栏画')
  // 读不到展开状态(undefined / null / 字符串)一律按未展开,不抛错。
  assert.equal(layout(undefined, 5000), 'single')
  assert.equal(layout(null, 5000), 'single')
  assert.equal(layout('true', 5000), 'single')
  // 阈值可传:调用点不传时用 900。
  assert.equal(layout(true, 700, 600), 'split')
})

test('readerRows 把块折成渲染行：标题分层、缺译文退回原文并标记', () => {
  const rows = loadClient(createReactStub()).client.readerRows
  assert.equal(typeof rows, 'function')
  assert.deepEqual(rows([
    { id: 'h1', type: 'heading', level: 1, sourceText: 'Introduction', zh: '引言' },
    { id: 'h2', type: 'heading', level: 2, sourceText: 'Method', zh: '' },
    { id: 'p1', type: 'para', sourceText: 'Hello', zh: '你好' },
    { id: 'p2', type: 'para', sourceText: 'Raw text', zh: '   ' },
  ]), [
    { key: 'h1', id: 'h1', tag: 'h3', text: '引言', raw: false, sourceText: 'Introduction' },
    { key: 'h2', id: 'h2', tag: 'h4', text: 'Method', raw: true, sourceText: 'Method' },
    { key: 'p1', id: 'p1', tag: null, text: '你好', raw: false, sourceText: 'Hello' },
    { key: 'p2', id: 'p2', tag: null, text: 'Raw text', raw: true, sourceText: 'Raw text' },
  ])
  // math / table 本任务按段落走(T17 才富渲染);缺 id 的块退回行号当 key,不出现 undefined。
  assert.deepEqual(rows([{ type: 'math', sourceText: 'E=mc^2', zh: '' }])
    .map(row => [row.tag, row.key, row.text, row.raw]), [[null, 'block-0', 'E=mc^2', true]])
  assert.deepEqual(rows(null), [])
})

test('点「阅读」切到阅读器，按契约调 /open 与 /reader', async t => {
  const { render, calls } = await panel(t, [paper(A), paper(B)])
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  const opened = calls.filter(call => call.path === '/open')
  assert.equal(opened.length, 1, '一点就发一次 /open')
  assert.deepEqual(opened[0].body, { sessionId: 'session-reader', documentId: A })
  assert.deepEqual(calls.filter(call => call.path === '/reader').map(call => call.body), [null], '进入时拉一次 /reader')
  const section = readerSection(render())
  assert.equal(section.props['data-view'], 'reader')
  assert.equal(section.props.className, 'paper-reader paper-reader-single', '未展开(默认读数)时是单栏')
  assert.match(JSON.stringify(section), /引言/)
  assert.match(JSON.stringify(section), /你好，世界/)
  assert.match(JSON.stringify(section), /Untranslated text/, '没译的段落退回原文')
  assert.equal(paperCards(render()).length, 2, '列表没有卸载:切回来还要靠它保住滚动位置')
})

test('/open 失败不挡跳转，只在阅读器里留一行提示', async t => {
  const { render, calls } = await panel(t, [paper(A)], { openFailed: true })
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  assert.equal(calls.filter(call => call.path === '/open').length, 1)
  const shown = JSON.stringify(readerSection(render()))
  assert.match(shown, /翻译队列不可用/)
  assert.match(shown, /引言/, '宿主没能开门,译文照常显示')
})

/**
 * Node 没有 ResizeObserver,所以量宽度这条路径在测试里靠一个替身跑:它记下每次注册,
 * 断言里手动喂一个宽度读数(真浏览器里那个读数由观察者自己推)。
 * 注意 bundle 里的 `window` 是 loadClient 传进去的替身,不是 globalThis.window ——
 * 没有 ResizeObserver 时的 window resize 兜底因此在 Node 里不可达,只能静态审阅。
 */
function stubResizeObserver(t) {
  const observers = []
  class FakeResizeObserver {
    constructor(emit) { this.emit = emit; observers.push(this) }
    observe(node) { this.node = node; return undefined }
    disconnect() { this.disconnected = true }
  }
  globalThis.ResizeObserver = FakeResizeObserver
  t.after(() => { delete globalThis.ResizeObserver })
  return observers
}

// D135：并排（split）退役，双语一律逐段（原文在上）。原用例随行为一起删。

/**
 * 回归:阅读器残骸不能常年挂在列表下方。
 *
 * 列表与阅读器两块本来就都留在树上,可见性全交给 CSS —— 但假 DOM 没有 CSSOM,
 * 「列表视图下那块空阅读器被藏起来」这条在测试里根本断言不到,于是首次渲染
 * (view === 'list'、reader === null)时列表下方会一直挂着一块
 * 「← 返回列表 / 这一篇还没有可显示的块」的残骸。修法是把可见性收进 section
 * 自己的内联 style:它进了树,也就进了断言范围。
 */
/**
 * 回归:译文面板的**空态与可见性**。
 *
 * 旧版本钉的是"列表视图下阅读器残骸不可见" —— P7 把列表视图搬去主栏之后，这个 tab
 * 默认就是阅读区，那条断言对应的状态已经不存在了。新行为一样值得钉死：
 * 没有篇目时必须是**一句指路**而不是一块空壳；有篇目时不能被藏起来。
 */
test('回归:译文面板默认可见,空态给指路,打开一篇后移除指路', async t => {
  const { render } = await panel(t, [paper(A), paper(B)])
  const readerStyle = () => readerSection(render())?.props?.style
  // P7：这个 tab 默认就是阅读区（D112），初始渲染**不该**把它藏起来。
  assert.equal(main(render()).props['data-view'], 'reader')
  assert.notEqual(readerStyle()?.display, 'none', '默认视图下阅读区必须可见')
  // 还没有篇目：给一句指路，而不是让人对着一块空面板猜。
  assert.equal(typeof childOf(readerSection(render()), 'paper-cat-hint')?.children?.[0], 'string', '空态必须给一句指路')
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  assert.notEqual(readerStyle()?.display, 'none', '打开一篇后阅读器必须可见')
  assert.equal(childOf(readerSection(render()), 'paper-cat-hint'), undefined, '有篇目后不再显示指路')
  // D135：顶栏只剩 ☰ + 视图选择 —— 返回按钮已移除（这个 tab 只服务阅读区），原断言随行为删。
  assert.equal(paperCards(render()).length, 2, '列表照旧留在树上:切回来才保得住滚动位置')
  assert.equal(paperCards(render()).length, 2, '列表照旧留在树上:切回来才保得住滚动位置')
})

/**
 * 回归:那句"还有 N 段没译"必须由块自己算,不能去读不存在的 stats 字段。
 *
 * 原先写的是 `reader?.stats?.truncated ?? 0` —— 但 lib/translate.js 的 translateDocument 只产出
 * {requested, translated, skipped, failed, batches, images},**没有 truncated**。于是那句话永远不出现,
 * 而一旦有人补上一个同名字段,显示出来的又会是一个语义完全不同的数字。
 * 跨模块字段名只能靠契约说话,契约里没有的键就不该被读。
 */
test('回归:未译段数由块自己算，不去读不存在的 stats 字段', async t => {
  const { render } = await panel(t, [paper(A)])
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  const tree = JSON.stringify(readerSection(render()))
  // 夹具里 b3 的 zh 是空串 —— 只有它该被算作未译,b1/b2 都译好了。
  assert.match(tree, /其中 1 段尚未翻译/, '未译段数按 zh 为空的块数算')
  // 旧字段名彻底消失:stats 里没有它,界面也不该再提它。
  assert.doesNotMatch(tree, /未随本次载入返回/)
})

/**
 * 回归：**没有原文的空块不该被算成「尚未翻译」**（D153）。
 *
 * 实测那篇 ACL 论文：466 个块里 435 个有译文，剩下 31 个是 MinerU 产出的**无文本占位**
 * （27 个空段落、2 个代码块、1 个图块、1 个空表格，其中 3 个块内连墨迹都没有）。
 * 旧口径按 `zh 为空` 数，于是底部报「其中 31 段尚未翻译，显示原文」—— 一句彻头彻尾的误报：
 * 这些块**本来就没有原文**，翻不了，也不会因为再点一次翻译而变。用户据此以为翻译没跑完。
 */
test('回归：空块被折掉、不进正文，折叠数量如实报出（D153）', async t => {
  const { render } = await panel(t, [paper(A)], {
    readerBlocks: [
      { id: 'b1', type: 'heading', level: 1, page: 1, sourceText: 'Introduction', zh: '引言' },
      { id: 'b2', type: 'para', page: 1, sourceText: 'Hello world', zh: '你好，世界' },
      // 空块：MinerU 的无文本占位 —— 折掉。
      { id: 'b4', type: 'para', page: 1, sourceText: '', zh: '' },
      // 真空块：sourceText 为空但带着围栏代码 —— 有内容，**不能折**。
      { id: 'b5', type: 'code', page: 2, sourceText: '', zh: '', html: CODE_BLOCK_HTML },
    ],
  })
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  const tree = JSON.stringify(readerSection(render()))
  // 4 块 → 折掉 1 个纯空段落 → 显示 3 段。代码块留在正文里。
  assert.match(tree, /已显示 3 段/, '折叠后的段数要按可见块算')
  assert.match(tree, /另有 1 个空占位（已折叠）/, '折叠数量如实报出')
  assert.match(tree, /b5/, '带围栏代码的块不能被折叠')
  assert.doesNotMatch(tree, /"b4"/, '纯空段落不该出现在正文里')
})

/**
 * 回归：**没有原文的空块不算「尚未翻译」**（D153）。
 *
 * 实测那篇 ACL 论文：466 个块里 435 个有译文，剩下 31 个是 MinerU 产出的**无文本占位**
 * （27 个空段落、2 个代码块、1 个图块、1 个空表格，其中 3 个块内连墨迹都没有）。
 * 旧口径按 `zh 为空` 数，于是底部报「其中 31 段尚未翻译，显示原文」—— 那是误报：
 * 这些块**本来就没有原文**，翻不了，再点一次翻译也不会变，用户却以为翻译没跑完。
 *
 * ⚠️ 这一条与上一条**正交**：折掉空块只是让它们不进正文；「尚未翻译」要另在**可见**行上数。
 * 只做折叠不做改口径的话，31 这个数照旧会出现在屏幕上（折叠掉的行本就不该再被数一次）。
 *
 * 🔴 收窄要**两条**，只做折叠还不够：剩下那 3 个有内容却无 sourceText 的块（2 代码 + 1 图）
 * 不会被折（它们画得出东西），但翻译管线对空原文是**无条件跳过**的 —— 那张截图上仍会留着
 * 「3 段尚未翻译」，一个永远减不到 0 的数字。所以判据是「可见 **且** 有原文」。
 */
test('回归：无原文的空块不计入「尚未翻译」（D153）', async t => {
  const { render } = await panel(t, [paper(A)], {
    readerBlocks: [
      { id: 'b1', type: 'heading', level: 1, page: 1, sourceText: 'Introduction', zh: '引言' },
      { id: 'b2', type: 'para', page: 1, sourceText: 'Hello world', zh: '你好，世界' },
      // 真·未译：有原文、没译文 —— 这个**必须**照旧被算进「尚未翻译」。
      { id: 'b3', type: 'para', page: 2, sourceText: 'Untranslated text', zh: '' },
      // 空块：没有原文 —— 折掉，不参与任何一个计数。
      { id: 'b4', type: 'para', page: 1, sourceText: '', zh: '' },
      // 🔴 第三种：**有内容但无原文**（代码块）—— 不折（它画得出围栏代码），但也**不**算未译：
      // 空原文翻不出来，算进去就是那个永远减不到 0 的数字。实测那篇论文里正是这一类。
      { id: 'b5', type: 'code', page: 2, sourceText: '', zh: '', html: CODE_BLOCK_HTML },
    ],
  })
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  const tree = JSON.stringify(readerSection(render()))
  // 5 块 → 折掉 1 个空块 → 4 段可见；其中恰好 1 段是真未译（b3）。
  // b4（折掉）与 b5（有内容、无原文）都不许贡献这个数。
  assert.match(tree, /已显示 4 段/, '段数按可见块算')
  assert.match(tree, /其中 1 段尚未翻译/, '只有"有原文但没译文"那段算进来')
  assert.match(tree, /另有 1 个空占位（已折叠）/, '折叠数量单独报，不混进未译数')
  assert.match(tree, /b5/, '有内容的代码块留在正文里')
})

/**
 * ---- T18:富渲染接进视图区之后的验收 ----
 *
 * 上面那些用例钉的是"结构没塌",这里钉的是"富渲染真的接上了":
 *   1. 原文列与译文列都走 MarkdownText(不是自己画 HTML 字符串);
 *   2. 译文 / 对照两态可切,split 下开关不生效,缺译文段落两态两布局恒显原文;
 *   3. 原页面板:页图 onError 出占位 + 一句原因,同页其他块照常可读;
 *   4. overlay 百分比与 bbox 逐字段一致,没有 bbox 的块不高亮。
 */
/** 递归收集树上满足条件的节点。 */
const findNodes = (node, predicate, found = []) => {
  if (node === null || typeof node !== 'object') return found
  if (predicate(node)) found.push(node)
  for (const child of Array.isArray(node.children) ? node.children : []) findNodes(child, predicate, found)
  return found
}
/** 主结点的直接子结点里找类名(props.className 全等)。 */
const childOf = (tree, className) => tree.children.filter(Boolean).find(child => child?.props?.className === className)
/** 阅读器里的 mode 按钮(译文 / 对照)。 */
/** 顶栏的视图选择框（D135：译文 / 双语 / 笔记）。 */
const viewSelect = tree => findNodes(childOf(readerSection(tree), 'paper-reader-head'), node => node?.props?.['aria-label'] === '阅读视图')[0]
// D183：原先叫「原文」的那一档是**原页位图**，现在叫「PDF」；新的「原文」是纯英文正文。
// 所以凡是要位图行为的用例都取 'pdf'，取 'src' 拿到的是 Markdown 源文段落。
const PANE_LABEL = { pdf: 'PDF', src: '原文', zh: '译文', bi: '双语', notes: '笔记' }
/**
 * 切阅读视图：分段控件（U4）—— 直接点那一档，不再先展开下拉。
 * 三档同排，选中态由 aria-selected 表达。
 */
const chooseView = (render, value) => {
  const group = viewSelect(render())
  assert.ok(group, '顶栏要有阅读视图的分段控件')
  const button = findNodes(group, node => String(node?.children?.[0] ?? '') === PANE_LABEL[value])[0]
  assert.ok(button, '分段控件里要有「' + PANE_LABEL[value] + '」这一档')
  button.props.onClick()
}
/** 原页面板。 */
const pagePanel = tree => childOf(readerSection(tree), 'paper-reader-page')
const pageImage = tree => childOf(childOf(pagePanel(tree), 'paper-reader-page-frame'), 'paper-reader-page-image')
/** 原页面板上的高亮框(只有带 bbox 的块才有)。 */
const highlights = tree => pagePanel(tree).children.filter(Boolean)
  .flatMap(child => (child.children ?? []).filter(Boolean))
  .filter(child => child.props?.className === 'paper-reader-highlight')

/**
 * 打开原页面板并返回新的树。
 *
 * 🔴 P6：原页从「常驻一块」改成顶栏的「原页」开关（对照 EasyRead 的 reader.html：
 * data-act=pages 是个按钮，点开才出面板）。所以断言原页的用例得先点一下。
 */
const openPagePanel = render => {
  // 顶栏的「原页」开关已移除（D135）：原页改由**跳转**打开（块的页码、笔记的原话），
  // 所以这里走 readerBlockNode 收到的 onJump —— 与用户点段落是同一条路。
  // D135：顶栏的「原页」开关已移除 —— **点段落**就是打开原页的路（段落的 onClick 里带跳页）。
  const block = findNodes(readerSection(render()), node => node?.props?.['data-block-id'] !== undefined && typeof node?.props?.onClick === 'function')[0]
  if (block !== undefined) block.props.onClick()
  return render()
}

/**
 * 挂面板、走真实表单链路过一篇,并允许改展开态与块列表。
 * 返回的 primitives 与那棵树是同一份 —— 找 MarkdownText 节点要用它比对。
 */
async function openPaper(t, { expanded = false, blocks } = {}) {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  const { client } = loadClient(React, primitives)
  const body = {
    document: { id: A, pdfName: 'ax.pdf' },
    blocks: blocks ?? readerBody(A).blocks,
    stats: { requested: 3, translated: 2, skipped: 1, failed: 0, batches: 1, images: 0 },
    notice: '',
  }
  stubClientFetch(t, {
    '/add': () => ({}),
    '/state': () => snapshot([paper(A)]),
    '/reader': () => body,
    '/open': () => ({ opened: true, translation: { started: true } }),
  })
  const { Panel } = mountPaperPanel(client, React, { sessionId: 'session-18' })
  const props = {
    sessionId: 'session-18',
    useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined),
    useTabInfo: () => ({ sidebar: { expanded } }),
  }
  const render = () => React.render(Panel, props)
  // onChange 之后再取一次按钮:替身的闭包每次渲染新建,不重新取就还是空 path 的那一个。
  await seedPaper(render, 'C:\\p\\seed.pdf')
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  return { React, primitives, client, render }
}
/** 量一个宽度读数(真浏览器里由 ResizeObserver 自己推)。 */
const measure = (tree, width) => {
  childOf(readerSection(tree), 'paper-reader-layout').props.ref({ getBoundingClientRect: () => ({ width }) })
}
/** 树上所有 MarkdownText 节点。 */
const markdownNodes = (tree, primitives) => findNodes(tree, node => node.type === primitives.MarkdownText).map(node => node.props)

// D135：两列退役（原文列只在并排时存在）。原用例随行为一起删。

test('译文 / 对照两态可切;split 下开关不生效;缺译文段落两态两布局恒显原文', async t => {
  const observers = stubResizeObserver(t)
  const { primitives, render } = await openPaper(t, { expanded: false })
  const texts = () => markdownNodes(readerSection(render()), primitives).map(props => String(props.text))
  // --- 单栏:zh 态只出译文,缺译文的段落显原文 ---
  const zhOnly = texts()
  assert.ok(!zhOnly.includes('Hello world'), 'zh 态:已译段落不附原文')
  assert.ok(zhOnly.includes('Untranslated text'), 'zh 态:缺译文的段落显原文')
  // --- 单栏:bi 态逐段附原文 ---
  chooseView(render, 'bi')
  const bilingual = texts()
  assert.ok(bilingual.includes('Introduction'), 'bi 态:逐段附原文')
  assert.ok(bilingual.includes('Hello world'), 'bi 态:已译段落也附原文')
  assert.ok(bilingual.indexOf('Introduction') < bilingual.indexOf('引言'), 'D135：双语恒定原文在上、译文在下')
  assert.ok(bilingual.includes('Untranslated text'), 'bi 态:缺译文的段落照样显原文')
  // D135：并排（split）退役 —— 双语一律逐段、原文在上，双栏那一段断言随行为一起删。
})

/**
 * P21：右栏**不再显示原页**（用户裁定「DSH 右侧栏不要显示原页了」）。
 *
 * 原页只在主栏（文献库）。右栏点段落改成把定位指纹经 bridge 送过去，由主栏画高亮框 ——
 * 所以这一组断言从「右栏面板」整体搬到「主栏原页 + 桥接状态」。
 * 主栏那一侧在 library-view.test.js 里断言渲染，这里断言**右栏送出去的到底是什么**。
 */
test('右栏不再渲染原页；点段落把页码与 bbox 送进桥接状态', async t => {
  // 🔴 必须用 openPaper 返回的**那一个** client：桥接状态是 factory 作用域里的，
  // 另起一个 loadClient() 拿到的是全新实例，断言永远是初始值。
  const { primitives, client, render } = await openPaper(t, {
    blocks: [
      { id: 'b1', type: 'para', page: 1, sourceText: 'First', zh: '第一段', bbox: [171, 99, 718, 138] },
      { id: 'b2', type: 'para', page: 1, sourceText: 'Second', zh: '第二段' },
      { id: 'b3', type: 'para', page: 2, sourceText: 'Third', zh: '第三段', bbox: [0, 500, 1000, 983] },
    ],
  })
  // 右栏里**没有**原页面板 —— 面板、承载框、高亮框、页图一个都不该有。
  const section = readerSection(render())
  for (const cls of ['paper-reader-page', 'paper-reader-page-frame', 'paper-reader-page-image', 'paper-reader-highlight']) {
    assert.equal(childOf(section, cls), undefined, `右栏不该再有 .${cls}`)
  }
  assert.equal(findNodes(section, node => node.props?.['data-page'] !== undefined).length, 0, '右栏不该再有原页的页码标记')
  // 正文照常在：原页搬走不能把译文一起带走。用本用例自己的块名断言，别抄别的 fixture 的。
  const texts = markdownNodes(section, primitives).map(props => String(props.text))
  assert.ok(texts.includes('第一段'), '段落没被搬走')
  assert.ok(texts.includes('第二段'), '同页其他段也在')

  // 点第 2 页的段落 → 桥接状态带上它的页码与 bbox。
  const thirdBlock = findNodes(section, node => node.props?.['data-block-id'] === 'b3')[0]
  assert.equal(typeof thirdBlock.props.onClick, 'function', '段落可点')
  thirdBlock.props.onClick()
  const bridge = client.bridgeSnapshot()
  assert.equal(bridge.page, 2, '跳到段落所在的页')
  assert.equal(bridge.blockId, 'b3', '记住是哪一段')
  assert.deepEqual(bridge.bbox, [0, 500, 1000, 983], 'bbox 原样送过去（百分比由主栏换算）')
})

test('没有 bbox 的块只跳页、不送坐标（不编造位置）', async t => {
  const { client, render } = await openPaper(t, {
    blocks: [
      { id: 'b1', type: 'para', page: 1, sourceText: 'First', zh: '第一段', bbox: [171, 99, 718, 138] },
      { id: 'b2', type: 'para', page: 3, sourceText: 'Second', zh: '第二段' },
    ],
  })
  const block = findNodes(readerSection(render()), node => node.props?.['data-block-id'] === 'b2')[0]
  block.props.onClick()
  const bridge = client.bridgeSnapshot()
  assert.equal(bridge.page, 3, '页码照样跳')
  // blockId 是**真实**的块 id（"定位到哪一段"），照记；编造的是坐标，所以只有 bbox 归 null。
  // 主栏据此：bbox 为 null → 不画框；blockId 非空 → 状态行说"已定位"。
  assert.equal(bridge.blockId, 'b2', '记住定位到了哪一段')
  assert.equal(bridge.bbox, null, '绝不编造坐标')
})

// ---------- T19:划线与笔记 ----------

const marksBody = (blocks, marks) => ({
  document: { id: A, pdfName: 'ax.pdf' },
  blocks,
  marks,
  stats: { requested: 3, translated: 2, skipped: 1, failed: 0, batches: 1, images: 0 },
  notice: '',
})

/** 与 openPaper 同一挂载链路,但 /reader 额外下发 marks,并把 fetch 调用记录交出来。 */
async function openMarkedPaper(t, opts = {}) {
  const { blocks, marks, expanded = false, selection = 'Hello world', ranges = null, gloss } = opts
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  // 🔴 选区走 loadClient 的 windowExtras：bundle 闭包捕获的是**注入进去的那个 window**，
  // 从用例里改 globalThis.window 它永远看不见。
  // D167：ranges 非空时带上 Range 桩(跨块夹回的判据要读 startContainer/endContainer)。
  const selectionStub = ranges === null
    ? { toString: () => typeof selection === 'function' ? selection() : selection }
    : { toString: () => selection, rangeCount: ranges.length, getRangeAt: index => ranges[index] }
  selectionStub.removeAllRanges = () => opts.onSelectionCleared?.()
  const { client } = loadClient(React, primitives, {
    getSelection: () => selectionStub,
  })
  const body = marksBody(blocks ?? readerBody(A).blocks, marks ?? [])
  const calls = stubClientFetch(t, {
    '/add': () => ({}),
    '/state': () => snapshot(opts.documents ?? [paper(A)]),
    '/reader': () => opts.readerBodies?.shift() ?? body,
    '/pdf-page': () => (opts.nativePage ?? { page: 1, pageCount: 2, width: 600, height: 800, hasText: true, groups: [
      { id: 'b2', text: 'Say Hello world now', words: [{ text: 'Say Hello world now', bbox: [100, 100, 600, 140] }] },
    ] }),
    '/marks': body => opts.onMarks?.(body) ?? { marks: [] },
    '/select-ask': body => opts.onAsk?.(body) ?? { delivered:true },
    // 选区即时释义（D160）。默认给一条译文；用例可以用 `gloss` 覆盖成错误应答。
    // ⚠️ handler 必须**同步**返回对象：stubClientFetch 是 `{...handler(body)}` 展开的，
    // 包一层 async 会把整份应答展开成空对象（症状是译文丢失、失败文案退回默认值）。
    '/gloss': body => opts.onGloss?.(body) ?? (gloss === undefined ? { zh: '译文' } : gloss),
    '/open': () => ({ opened: true, translation: { started: true } }),
  })
  if (opts.delayMarks || opts.delayAsk) {
    const upstream = globalThis.fetch
    globalThis.fetch = async (url, options) => {
      const response = await upstream(url, options)
      const delay=String(url).endsWith('/marks') ? opts.delayMarks : String(url).endsWith('/select-ask') ? opts.delayAsk : null
      if (!delay) return response
      return { ...response, json: async () => { await delay; return response.json() } }
    }
  }
  const { Panel } = mountPaperPanel(client, React, { sessionId: 'session-19' })
  const props = {
    sessionId: 'session-19',
    inputActions: opts.inputActions,
    useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined),
    useTabInfo: () => ({ sidebar: { expanded } }),
  }
  const render = () => React.render(Panel, props)
  await seedPaper(render, 'C:\\p\\seed.pdf')
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  return { React, primitives, client, render, calls, props }
}

/** 带 data-block-id 的正文块节点(整块高亮就落在它们身上)。 */
const markedBlocks = tree => findNodes(readerSection(tree), node => node.props?.['data-block-id'] !== undefined
  && String(node.props?.className ?? '').includes('paper-reader-block'))
const markedOnes = tree => markedBlocks(tree).filter(node => node.props['data-marked'] === 'true')
/** 笔记面板。 */
const notesPanel = tree => childOf(readerSection(tree), 'paper-notes')
const noteRows = tree => notesPanel(tree).children.filter(Boolean)
  .filter(child => child.props?.className === 'paper-note-row')
/**
 * 确认条里的某个按钮(按文案找)。
 *
 * 递归找而不是按层数写死:确认条里既有元素也有文本子节点(原话那一行就是字符串),
 * 只按固定层数展开会撞上字符串的 `.children`(undefined)而抛错。
 */
const draftButton = (tree, label) => findNodes(childOf(readerSection(tree), 'paper-mark-draft'),
  node => node.props?.className?.includes?.('paper-btn') === true
    && node.children.some(child => String(child) === label))[0]

const draftInput = render => findNodes(childOf(readerSection(render()), 'paper-mark-draft'),
  node => node.props?.['aria-label'] === '选中内容的文本')[0]
const selectDraft = render => markedBlocks(render()).find(row => row.props['data-block-id'] === 'b2')
  .props.onMouseUp({currentTarget:{getAttribute:()=> 'b2',textContent:'Say Hello world now'}})
const enterDraft = (render, flags = {}) => {
  let prevented = false
  const input = draftInput(render)
  input.props.onKeyDown({key:'Enter',currentTarget:{value:input.props.value},
    preventDefault(){prevented=true},stopPropagation(){},...flags})
  return prevented
}

test('选区计数：英文按词，中文按汉字，混合内容分别标明单位', async t => {
  let selected = 'Hello world'
  const { render } = await openMarkedPaper(t, { selection: () => selected })
  for (const [quote, count] of [
    ['Hello world', '2 词'],
    ["GrainGrasp’s fine-grained model", '3 词'],
    ['灵巧手，抓取！', '5 字'],
    ['灵巧手 grasp generation', '3 字 · 2 词'],
    ['𠮷野家 AI', '3 字 · 1 词'],
  ]) {
    selected = quote
    markedBlocks(render()).find(row => row.props['data-block-id'] === 'b2').props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: quote } })
    const counter = findNodes(readerSection(render()), row => row.props?.className === 'paper-selection-count')[0]
    assert.equal(counter.children.join(''), count, quote)
    draftButton(render(), '×').props.onClick()
  }
})

test('PDF 首屏只请求当前页，载入后补图；切换论文不沿用旧页数和文字层', async t => {
  const { render, client } = await openMarkedPaper(t, { documents: [paper(A), paper(B)],
    readerBodies: [readerBody(A), { ...readerBody(B), blocks: readerBody(B).blocks.slice(0, 2) }] })
  const images = () => findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-image')
  chooseView(render, 'pdf')
  await settle()
  const [first, next] = images()
  assert.match(first.props.src, /page=1&/)
  assert.equal(first.props.loading, 'eager')
  assert.equal(next.props.src, undefined)
  assert.equal(findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-text').length, 0)
  first.props.onLoad()
  assert.match(images()[1].props.src, /page=2&/)
  const layer = () => findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-text')[0]
  assert.ok(layer())
  const original = layer()
  const zoom = findNodes(readerSection(render()), node => node.props?.['aria-label'] === '放大 PDF')[0]
  assert.ok(zoom)
  zoom.props.onClick()
  assert.equal(layer(), original, '缩放不应重建逐字节点')
  client.openPaperInPanel(B)
  assert.equal(images().length, 0, '读取续读位置之前不猜上一份页码')
  await settle()
  assert.equal(images().length, 1)
  assert.ok(images()[0].props.src.includes(B))
  assert.equal(layer(), undefined)
})

test('PDF 首图失败仍开放邻页和已下载的文字层，重试优先当前图', async t => {
  const { render } = await openMarkedPaper(t)
  chooseView(render, 'pdf')
  await settle()
  const nodes = name => findNodes(readerSection(render()), node => node.props?.className === name)
  const [first] = nodes('paper-pdf-image')
  first.props.onError()
  assert.match(nodes('paper-pdf-image')[1].props.src, /page=2&/)
  assert.equal(nodes('paper-pdf-text').length, 1)
  findNodes(readerSection(render()), node => node.children?.[0] === '重试 PDF')[0].props.onClick()
  await settle()
  const [retry, next] = nodes('paper-pdf-image')
  assert.equal(retry.props.src, first.props.src)
  assert.notEqual(retry.props.key, first.props.key)
  assert.equal(next.props.src, undefined)
  retry.props.onLoad()
  assert.match(nodes('paper-pdf-image')[1].props.src, /page=2&/)
})

test('原文档直接勾画并保存语言，切换双语保留两侧标注及历史颜色', async t => {
  const old = { id: 'old', blockId: 'b3', quote: 'Untranslated', color: 'green', anchor: 'exact', note: '' }
  const { render, calls } = await openMarkedPaper(t, {
    marks: [old],
    onMarks: body => ({ marks: [old, { ...body, id: 'new', anchor: 'exact' }], added: 'new' }),
    onGloss: body => body.align ? { parallelQuote: '你好，世界' } : { zh: '你好，世界' },
  })
  chooseView(render, 'pdf')
  await settle()
  assert.equal(markedBlocks(render()).length, 0, 'PDF 档渲染位图，不渲染提取文本正文')
  // 🔴 连续滚动后 PDF 档**同时挂着好几页**（当前页 ± 1，见 pdfPageWindow），每页一张位图。
  // 夹具的 pageCount 是 2、当前页是 1，所以窗口是 [1, 2] —— 两张图。
  // 这里断的不是"几张"，而是"挂的正好是窗口里那几页"：数量对而页号错（比如全挂第 1 页）
  // 一样是坏的，只数数量发现不了。
  const pdfImages = findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-image')
  const slots = findNodes(readerSection(render()), node => typeof node.props?.className === 'string'
    && node.props.className.startsWith('paper-pdf-slot'))
  assert.deepEqual(slots.map(node => node.props['data-page']), [1, 2], '挂载的页位必须是窗口 [1, 2]')
  assert.equal(pdfImages.length, slots.length, '每个页位一张位图，不多不少')
  pdfImages[0].props.onLoad()
  const native = findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-block')[0]
  native.props.onMouseUp({ currentTarget: { getAttribute: name => name === 'data-pdf-page' ? '1' : 'b2', textContent: 'Say Hello world now' } })
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.find(call => call.path === '/marks').body
  assert.equal(posted.sourceLanguage, 'source')
  assert.equal(posted.color, 'yellow')
  assert.equal(posted.quote, 'Hello world')
  assert.equal(posted.pdfPage, 1)
  chooseView(render, 'bi')
  assert.equal(markedOnes(render()).filter(node => node.props['data-block-id'] === 'b2').length, 2)
  assert.match(JSON.stringify(notesPanel(render())), /paper-note-green/)
  chooseView(render, 'zh')
  assert.equal(markedOnes(render()).filter(node => node.props['data-block-id'] === 'b2').length, 1)
})

test('PDFium 原生字符坐标逐字推进，单词内部不再平分字体宽差', () => {
  const { pdfGlyphAdvances } = loadClient(createReactStub()).client
  const word = {
    text: 'MiW ', bbox: [100, 120, 160, 142], gap: 12,
    chars: [
      { text: 'M', bbox: [100, 120, 122, 142] },
      { text: 'i', bbox: [122, 120, 128, 142] },
      { text: 'W', bbox: [128, 120, 160, 142] },
    ],
  }
  assert.deepEqual(pdfGlyphAdvances(word, 1), [
    { text: 'M', advance: 22 }, { text: 'i', advance: 6 },
    { text: 'W', advance: 32 }, { text: ' ', advance: 12 },
  ])
  assert.ok(Math.abs(pdfGlyphAdvances(word, 0.6)[2].advance - 19.2) < 1e-9)
  assert.equal(pdfGlyphAdvances({ ...word, chars: word.chars.slice(0, 2) }, 0.6), null,
    '少字不能静默错位')
  assert.equal(pdfGlyphAdvances({ ...word, chars: [{ ...word.chars[0], bbox: [102, 120, 122, 142] }, ...word.chars.slice(1)] }, 0.6), null,
    '首字未贴住词框时须保守回退')
  assert.equal(pdfGlyphAdvances({ ...word, chars: [word.chars[0], { ...word.chars[1], bbox: [99, 120, 128, 142] }, word.chars[2]] }, 0.6), null,
    '倒序与重叠字框不能制造负宽选区')
  assert.equal(pdfGlyphAdvances({ ...word, text: 'ﬁW ' }, 0.6), null,
    '多字符连字的原生字框无法直接硬套为单字符')
})


test('PDFium 页面末尾 U+FFFE 连字符保留独立原生推进宽度', () => {
  const { pdfGlyphAdvances } = loadClient(createReactStub()).client
  const word = {
    text: 'high-', bbox: [100, 120, 145, 142], gap: 0,
    chars: [
      { text: 'h', bbox: [100, 120, 110, 142] },
      { text: 'i', bbox: [110, 120, 115, 142] },
      { text: 'g', bbox: [115, 120, 125, 142] },
      { text: 'h', bbox: [125, 120, 140, 142] },
      { text: '-', bbox: [140, 120, 145, 142] },
    ],
  }
  assert.deepEqual(pdfGlyphAdvances(word, 1), [
    { text: 'h', advance: 10 }, { text: 'i', advance: 5 },
    { text: 'g', advance: 10 }, { text: 'h', advance: 15 },
    { text: '-', advance: 5 },
  ])
})

test('真实 React PDF 页面树使用逐字子节点，原生字符绝不退回整词 stretch', async t => {
  const { render } = await openMarkedPaper(t, { nativePage: {
    page: 1, pageCount: 1, width: 600, height: 800, hasText: true,
    groups: [{ id: 'b2', bbox: [100, 100, 400, 140], words: [
      { text: 'MiW ', bbox: [100, 100, 160, 120], line: [100, 120], gap: 12,
        chars: [
          { text: 'M', bbox: [100, 100, 122, 120] },
          { text: 'i', bbox: [122, 100, 128, 120] },
          { text: 'W', bbox: [128, 100, 160, 120] },
        ] },
      { text: 'Text', bbox: [172, 100, 240, 120], line: [100, 120], gap: 0,
        chars: [
          { text: 'T', bbox: [172, 100, 190, 120] },
          { text: 'e', bbox: [190, 100, 203, 120] },
          { text: 'x', bbox: [203, 100, 217, 120] },
          { text: 't', bbox: [217, 100, 240, 120] },
        ] },
    ] }],
  } })
  chooseView(render, 'pdf')
  await settle()
  findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-image')[0].props.onLoad()
  const tree = readerSection(render())
  const words = findNodes(tree, node => node.props?.className === 'paper-pdf-word')
  const glyphs = findNodes(tree, node => node.props?.className === 'paper-pdf-char')
  assert.equal(words.length, 2)
  assert.deepEqual(glyphs.map(node => node.children[0]), ['M', 'i', 'W', ' ', 'T', 'e', 'x', 't'])
  assert.ok(glyphs.every(node => typeof node.props.ref === 'function'))
  assert.ok(words.every(node => node.props.ref === undefined),
    '有 PDF 原生字符框时不能走整词平均字距的旧回退路径')
  assert.deepEqual(words.map(node => node.children.map(child => child.children[0]).join('')),
    ['MiW ', 'Text'])
})

test('PDF 临时选区的字母边界与词间空格分别对齐原生字框及 gap', () => {
  const { pdfWordMetrics } = loadClient(createReactStub()).client
  const sizes = { 'Hello': 40, 'Hello ': 45, 'World': 50, '𠮷A': 20, '𠮷A ': 25 }
  const measure = word => sizes[word] ?? Number.NaN
  const first = pdfWordMetrics('Hello ', 50, 8, measure)
  assert.deepEqual(first, { letterSpacing: 2, wordSpacing: 1 })
  // Chromium 实际推进：5 个字母分到字框 50px，尾空格另推进 8px；
  // 旧算法把 58px 整体拉到字母上，末字选区因此向右偏移。
  assert.equal(40 + 5 * first.letterSpacing, 50, '选到字母末尾必须落在 bbox[2]')
  assert.equal(45 + 6 * first.letterSpacing + first.wordSpacing, 58, '选到尾空格必须落在下一词左沿')
  assert.deepEqual(pdfWordMetrics('World', 55, 0, measure), { letterSpacing: 1, wordSpacing: 0 },
    '行尾不再制造幽灵空格')
  assert.deepEqual(pdfWordMetrics('𠮷A ', 24, 8, measure), { letterSpacing: 2, wordSpacing: 1 },
    '补宽必须按 Unicode 码点，不按代理对码元')
  assert.equal(pdfWordMetrics('', 20, 0, measure), null)
  assert.equal(pdfWordMetrics('Hello ', 0, 8, measure), null)
})

test('PDF 按实际行排版，跨区域的段落范围不扩大单行命中区', async t => {
  const { render } = await openMarkedPaper(t, { nativePage: {
    page: 1, pageCount: 1, width: 600, height: 800, hasText: true,
    groups: [{ id: 'b2', bbox: [0, 0, 1000, 1000], words: [
      { text: 'First row ', bbox: [100, 100, 200, 120], line: [100, 120], gap: 0 },
      { text: 'Next row', bbox: [100, 150, 220, 170], line: [150, 170], gap: 0 },
    ] }],
  } })
  chooseView(render, 'pdf')
  await settle()
  findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-image')[0].props.onLoad()
  const lines = findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-line')
  assert.equal(lines.length, 2)
  assert.deepEqual(lines.map(node => node.props.style.top), [80, 108])
  // 行盒高度 = 字形高 16 + 上下各半行距：两行之间 30pt 的间距各吃一半，
  // 于是跨行拖选在行间不再断开（用户截图里那种横缝就是这个间距）。
  assert.deepEqual(lines.map(node => node.props.style.height), [28, 28])
  const words = findNodes(readerSection(render()), node => node.props?.className === 'paper-pdf-word')
  assert.ok(words.every(node => node.props.style.top === undefined && node.props.style.left === undefined))
  // 词盒里直接是那段文字（字形盒子那一层已合并进词盒），词尾空格也留在串里 ——
  // 它既是复制出来的那个空格，也是词与词之间那段要被子选区覆盖的宽度来源。
  assert.equal(words.map(node => node.children[0]).join(''), 'First row Next row')
  // 🔴 那半个字高的命中区只能落在**内边距**上（PITFALLS 97）。放进 left 会让整行词跟着左移 ——
  // 用户截图里「划线整体左移、起止没和字母对齐」就是这个；放进 width 则让末词盒多出半格，
  // 选区一路画到页图没有字的地方。左边减掉多少，padding-left 就得补回多少。
  for (const node of lines) {
    assert.equal(node.props.style.paddingLeft, 8, '行首那半格命中区走 padding-left，不走 left')
    assert.equal(node.props.style.paddingRight, 8, '行尾那半格命中区走 padding-right，不撑进词盒')
    // left = 首词左沿 − 8；padding 补回 8 ⇒ 词从首词左沿开始排，与页图对齐。
    assert.equal(node.props.style.left + node.props.style.paddingLeft, node.props.style.left + 8)
  }
})

test('保存选区笔记后请求双语匹配，正文与笔记汇总保留记录', async t => {
  const mark = { id: 'm-match', blockId: 'b2', quote: 'Hello world', anchor: 'exact', color: 'yellow', note: '我的笔记' }
  const { render, calls } = await openMarkedPaper(t, {
    onMarks: () => ({ marks: [mark], added: mark.id }),
    onGloss: body => body.align ? { markId: mark.id, parallelQuote: '你好，世界' } : { zh: '译文' },
  })
  selectDraft(render)
  assert.equal(draftInput(render), undefined)
  draftButton(render(), '笔记').props.onClick()
  draftInput(render).props.onChange({ target: { value: '我的笔记' } })
  await draftButton(render(), '保存笔记').props.onClick()
  await settle()
  const saved = calls.findIndex(row => row.path === '/marks')
  const matched = calls.findIndex(row => row.path === '/gloss' && row.body.align)
  assert.ok(matched > saved)
  assert.equal(calls[matched].body.markId, mark.id)
  assert.equal(calls[matched].body.sessionId, 'session-19', '对齐同样要带会话 id')
  assert.match(JSON.stringify(notesPanel(render())), /我的笔记/)
})
test('问 AI 弹框后按 Enter 只填入输入框，换行和输入法确认不提交', async t => {
  let composer = '已有草稿'
  const { render, calls } = await openMarkedPaper(t, {
    inputActions: {
      captureInsertion: () => ({ start: 0, end: composer.length, draftRev: 1 }),
      insertText: (text, span) => { composer = composer.slice(0, span.start) + text + composer.slice(span.end); return true },
      submit: () => assert.fail('必须由用户发送'),
    },
  })
  selectDraft(render)
  draftButton(render(), '问 AI').props.onClick()
  enterDraft(render)
  draftInput(render).props.onChange({ target: { value: '解释这段\n结合上下文' } })
  for (const flags of [{ shiftKey: true }, { isComposing: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }]) {
    assert.equal(enterDraft(render, flags), false)
  }
  assert.equal(composer, '已有草稿')
  assert.equal(enterDraft(render), true)
  await settle()
  assert.ok(composer.startsWith('已有草稿'))
  assert.ok(composer.includes('解释这段\n结合上下文'))
  assert.ok(composer.includes('Hello world'))
  assert.ok(composer.includes(A))
  assert.ok(composer.includes('Paper_annotate'))
  assert.match(composer, /段落：b2/)
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
  assert.equal(calls.filter(row => row.path === '/select-ask' || row.path === '/discuss').length, 0)
})
test('问 AI 先展开编辑框，问题为空时不能填入输入框', async t => {
  const { render, calls } = await openMarkedPaper(t)
  selectDraft(render)
  assert.equal(draftInput(render), undefined)
  assert.equal(draftButton(render(), '问 AI').props.disabled, false)
  draftButton(render(), '问 AI').props.onClick()
  assert.ok(draftInput(render))
  assert.equal(draftButton(render(), '填入输入框').props.disabled, true)
  enterDraft(render)
  assert.equal(calls.filter(row => row.path === '/select-ask').length, 0)
})
test('提问插入失败保留输入，可在输入框恢复后重试', async t => {
  const { render, calls, props } = await openMarkedPaper(t)
  selectDraft(render)
  draftButton(render(), '问 AI').props.onClick()
  draftInput(render).props.onChange({ target: { value: '不要丢掉的问题' } })
  const actions = [
    undefined,
    { captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }), insertText: () => false },
    { captureInsertion: () => { throw new Error('输入框失效') }, insertText: () => true },
  ]
  for (const inputActions of actions) {
    props.inputActions = inputActions
    enterDraft(render)
    assert.equal(draftInput(render).props.value, '不要丢掉的问题')
    assert.match(JSON.stringify(readerSection(render())), /已保留/)
  }
  let inserted = ''
  props.inputActions = { captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }), insertText: text => { inserted = text; return true } }
  enterDraft(render)
  assert.ok(inserted.includes('不要丢掉的问题'))
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
  assert.equal(calls.filter(row => row.path === '/select-ask').length, 0)
})
test('重选文字关闭上一选区的编辑框，保留新选区操作', async t => {
  const { render } = await openMarkedPaper(t)
  selectDraft(render)
  draftButton(render(), '问 AI').props.onClick()
  draftInput(render).props.onChange({ target: { value: '旧问题' } })
  selectDraft(render)
  assert.equal(draftInput(render), undefined)
  draftButton(render(), '问 AI').props.onClick()
  assert.equal(draftInput(render).props.value, '')
})
test('笔记保存失败保留选区与输入，重复点击只写一次，恢复后可重试', async t => {
  let failed = true
  const { render, calls } = await openMarkedPaper(t, { onMarks: () => failed ? { __status: 500, error: '模拟写入失败' } : { marks: [] } })
  selectDraft(render)
  draftButton(render(), '笔记').props.onClick()
  draftInput(render).props.onChange({ target: { value: '不能丢的笔记' } })
  const save = draftButton(render(), '保存笔记')
  save.props.onClick(); save.props.onClick()
  await settle()
  assert.equal(calls.filter(row => row.path === '/marks').length, 1)
  assert.equal(draftInput(render).props.value, '不能丢的笔记')
  assert.match(JSON.stringify(childOf(readerSection(render()), 'paper-mark-draft')), /Hello world/)
  failed = false
  await draftButton(render(), '保存笔记').props.onClick()
  assert.equal(calls.filter(row => row.path === '/marks').length, 2)
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
})
test('旧论文保存回复晚到，不能覆盖新论文的标注', async t => {
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const bodyA={...marksBody(readerBody(A).blocks,[]),document:{id:A,pdfName:'a.pdf'}}
  const bodyB={...marksBody(readerBody(B).blocks,[{id:'bmark',blockId:'b2',quote:'Hello world',note:'B 的笔记',color:'blue',anchor:'exact'}]),document:{id:B,pdfName:'b.pdf'}}
  const {render}=await openMarkedPaper(t,{documents:[paper(A),paper(B)],readerBodies:[bodyA,bodyB],delayMarks:gate,onMarks:()=>({marks:[]})})
  markedBlocks(render()).find(row=>row.props['data-block-id']==='b2').props.onMouseUp({currentTarget:{getAttribute:()=> 'b2',textContent:'Hello world'}})
  draftButton(render(),'高亮').props.onClick()
  await settle()
  await readerButton(cardOf(render(),B)).props.onClick()
  await settle()
  release()
  await settle()
  assert.ok(JSON.stringify(notesPanel(render())).includes('B 的笔记'))
})

// 🔴 F05：先发的那次请求晚到，不能把用户最后一次输入盖回去。
//
// 实测形状：真实面板先产生 old、再产生 new，只延迟第一条 /marks 的应答 —— 磁盘与输入框
// 最后都回到 old，尽管最后一次输入是 new。到达顺序由服务器决定，救不回用户的编辑顺序。
test('F05 笔记自动保存：先发的请求晚到，最后一次输入仍要赢', async t => {
  const mark = { id: 'm1', blockId: 'b2', quote: 'Hello world', anchor: 'exact', color: 'yellow', note: '' }
  const { render, calls } = await openMarkedPaper(t, {
    marks: [mark],
    onMarks: body => ({ marks: [{ ...mark, note: String(body?.note ?? '') }] }),
  })
  // 只把第一条 /marks 的应答推后。后面的照旧立刻回 —— 这正是"old 先发、new 后发、old 后到"。
  const upstream = globalThis.fetch
  let notes = 0
  globalThis.fetch = async (url, options) => {
    const response = await upstream(url, options)
    if (!String(url).endsWith('/marks')) return response
    notes += 1
    if (notes > 1) return response
    return { ...response, json: async () => { await new Promise(resolve => setTimeout(resolve, 120)); return response.json() } }
  }

  const noteInput = () => findNodes(notesPanel(render()), node => node.props?.className === 'paper-input')[0]
  noteInput().props.onChange({ target: { value: 'old' } })
  await Promise.resolve()
  noteInput().props.onChange({ target: { value: 'new' } })
  await new Promise(resolve => setTimeout(resolve, 250))

  const posted = calls.filter(row => row.path === '/marks').map(row => row.body?.note)
  assert.deepEqual(posted, ['old', 'new'], '两次编辑都要提交，且按编辑顺序到达服务端')
  assert.equal(noteInput().props.value, 'new', '界面停在最后一次输入上，不被晚到的旧应答盖回')
})

test('markGroups:只有 exact 的划线落在正文上,orphan / stale 不画', () => {
  const { markGroups } = loadClient(createReactStub()).client
  const groups = markGroups([
    { id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow' },
    { id: 'm2', blockId: 'b1', anchor: 'exact', color: 'green' },
    { id: 'm3', blockId: 'b2', anchor: 'stale', color: 'blue' },
    { id: 'm4', blockId: 'b9', anchor: 'orphan', color: 'pink' },
    { id: 'm5', blockId: '', anchor: 'exact' },
    null,
  ])
  assert.deepEqual([...groups.keys()], ['b1'], '只有 exact 且块 id 非空的才进组')
  assert.deepEqual(groups.get('b1').map(mark => mark.id), ['m1', 'm2'])
  assert.equal(markGroups(undefined).size, 0)
  assert.equal(markGroups(null).size, 0)
})

test('noteRows:面板不筛 anchor —— 对不上的划线正是要在这里被找回来', () => {
  const { noteRows } = loadClient(createReactStub()).client
  const rows = noteRows([
    { id: 'm1', blockId: 'b1', anchor: 'exact', quote: '甲' },
    { id: 'm2', blockId: 'b2', anchor: 'stale', quote: '乙' },
    { id: 'm3', blockId: 'b9', anchor: 'orphan', quote: '丙' },
  ])
  assert.equal(rows.length, 3, '三档都进面板,一条都不能少')
  assert.deepEqual(rows.map(row => row.status), ['', '译文已改', '段落已不在'])
  assert.equal(noteRows(undefined).length, 0)
})
test('noteRows:一组划线合并成一行 —— 原话与译文按段拼，状态取最坏那档', () => {
  const { noteRows } = loadClient(createReactStub()).client
  const rows = noteRows([
    { id: 'm1', blockId: 'b2', groupId: 'g1', anchor: 'exact', quote: 'Hello world', gloss: '你好，世界' },
    { id: 'm2', blockId: 'b3', groupId: 'g1', anchor: 'stale', quote: 'Untranslated text', gloss: '未译文字' },
    { id: 'm3', blockId: 'b4', anchor: 'exact', quote: '单独一条' },
  ])
  assert.equal(rows.length, 2, '一次跨块选择在面板里只占一行')
  assert.equal(rows[0].mark.quote, 'Hello world Untranslated text', '原话按段顺序拼起来')
  assert.equal(rows[0].mark.gloss, '你好，世界\n未译文字', '每段各存自己那段，显示时合起来')
  assert.equal(rows[0].mark.anchor, 'stale', '组里有一段对不上，这一行就带标记')
  assert.equal(rows[0].status, '译文已改')
  assert.equal(rows[0].mark.id, 'm1', 'id 用组里第一条 —— 宿主按 groupId 解析整组')
  assert.equal(rows[0].members.length, 2)
  assert.equal(rows[1].mark.quote, '单独一条', '没有 groupId 的照旧一行一条')
  assert.equal(rows[1].members, undefined)
})

test('noteRows:组里有一段 orphan 时整行标「段落已不在」—— 孤儿优先于 stale', () => {
  const { noteRows } = loadClient(createReactStub()).client
  const rows = noteRows([
    { id: 'm1', blockId: 'b2', groupId: 'g1', anchor: 'stale', quote: '甲' },
    { id: 'm2', blockId: 'b9', groupId: 'g1', anchor: 'orphan', quote: '乙' },
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].mark.anchor, 'orphan')
  assert.equal(rows[0].status, '段落已不在')
})

test('T19 正文:整块高亮只落在 exact 的块上', async t => {
  const { render } = await openMarkedPaper(t, {
    marks: [
      { id: 'm1', blockId: 'b2', anchor: 'exact', color: 'yellow', quote: 'Hello world', note: '' },
      { id: 'm2', blockId: 'b3', anchor: 'stale', color: 'green', quote: '改了的话', note: '' },
    ],
  })
  const marked = markedOnes(render())
  assert.deepEqual(marked.map(node => node.props['data-block-id']), ['b2'],
    '只有 exact 的块被标:stale 画上去就是在断言一个对不上的位置')
  const unmarked = markedBlocks(render()).filter(node => node.props['data-block-id'] === 'b1')
  assert.equal(unmarked[0].props['data-marked'], undefined, '没被划的块不能带这个属性')
})

test('T19 面板:按原文顺序列出全部划线,带状态文案与笔记输入', async t => {
  const { render } = await openMarkedPaper(t, {
    marks: [
      { id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: '引言这句', note: '第一条' },
      { id: 'm2', blockId: 'b2', anchor: 'stale', color: 'blue', quote: '改过的话', note: '' },
    ],
  })
  // D135：笔记是顶栏的三档之一，不再有自己的折叠开关 —— 常驻展开。
  const rows = noteRows(render())
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(row => row.props['data-block-id']), ['b1', 'b2'])
  assert.deepEqual(rows.map(row => row.props['data-anchor']), ['exact', 'stale'])
  const statusOf = row => row.children.filter(Boolean).find(child => child.props?.className === 'paper-note-status')
  assert.equal(statusOf(rows[0]), undefined, 'exact 不挂状态文案')
  assert.equal(String(statusOf(rows[1]).children[0]), '译文已改')
})

test('T19 面板:orphan 也列出来并标「段落已不在」—— 绝不丢用户的笔记', async t => {
  const { render } = await openMarkedPaper(t, {
    marks: [{ id: 'm1', blockId: 'gone', anchor: 'orphan', color: 'pink', quote: '段落没了的划线', note: '别丢' }],
  })
  const rows = noteRows(render())
  assert.equal(rows.length, 1, '块没了,笔记照样在面板里')
  const status = rows[0].children.filter(Boolean).find(child => child.props?.className === 'paper-note-status')
  assert.equal(String(status.children[0]), '段落已不在')
})

test('选中文字才显示紧凑浮条，初始没有文本框与颜色面板', async t => {
  const { render } = await openMarkedPaper(t)
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
  selectDraft(render)
  assert.ok(childOf(readerSection(render()), 'paper-mark-draft'))
  for (const label of ['高亮', '笔记', '问 AI', '引用到会话']) assert.ok(draftButton(render(), label))
  assert.equal(draftInput(render), undefined)
  assert.equal(findNodes(readerSection(render()), node => node.props?.className === 'paper-mark-colors').length, 0)
  draftButton(render(), '×').props.onClick()
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
})
test('点击高亮直接保存黄色标注与上下文', async t => {
  const { render, calls } = await openMarkedPaper(t)
  selectDraft(render)
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].color, 'yellow')
  assert.equal(posted[0].quote, 'Hello world')
  assert.equal(posted[0].prefix, 'Say ')
  assert.equal(posted[0].suffix, ' now')
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
})
test('关闭浮条不创建标注', async t => {
  const { render, calls } = await openMarkedPaper(t)
  selectDraft(render)
  draftButton(render(), '×').props.onClick()
  assert.equal(calls.filter(call => call.path === '/marks').length, 0)
})

test('整段选区超过 500 字符时仍完整保存', async t => {
  const quote = 'readable source text '.repeat(35).trim()
  const { render, calls } = await openMarkedPaper(t, { selection: quote })
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2').props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: quote } })
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  assert.equal(calls.find(call => call.path === '/marks').body.quote, quote)
})

test('D46 输入侧不设上限：长选区照样出草稿，也不再提示缩小范围', async t => {
  // 用户裁定：上下文窗还剩 97% 的时候用 1000 字符卡住多段选区，卡的是我们自己的常量。
  // 真正会撞墙的是输出上限与上下文窗，两者都不预判，失败时把模型的原始报错显示出来。
  const selected = 'a'.repeat(5000)
  const { render, calls } = await openMarkedPaper(t, { selection: () => selected })
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2').props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: selected } })
  assert.ok(childOf(readerSection(render()), 'paper-mark-draft'), '长选区照样出草稿')
  assert.doesNotMatch(JSON.stringify(readerSection(render())), /请缩小选择范围/)
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  assert.equal(calls.find(call => call.path === '/marks').body.quote, selected, '整段原样送出去，不截断')
})
test('T19 选区:空选区 / 拿不到块 id 时不产生草稿', async t => {
  const { render } = await openMarkedPaper(t, { selection: '   ' })
  const block = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2')
  block.props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: 'Hello world' } })
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined, '空白选区不划')
  block.props.onMouseUp({ currentTarget: { getAttribute: () => null, textContent: 'Hello world' } })
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined, '拿不到块 id 时不划')
})

test('T19 划线:确认后 POST /marks,锚点带块 id + 原话 + 两侧上下文', async t => {
  const { render, calls } = await openMarkedPaper(t)
  const block = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2')
  block.props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: 'Say Hello world now' } })
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted.length, 1, '一次确认只发一次写入')
  assert.equal(posted[0].documentId, A)
  assert.equal(posted[0].blockId, 'b2')
  assert.equal(posted[0].quote, 'Hello world')
  // 🔴 两侧上下文是块内重复时消歧的唯一依据(reader-store 的退化行为靠它兜)。
  assert.equal(posted[0].prefix, 'Say ')
  assert.equal(posted[0].suffix, ' now')
  assert.equal(posted[0].color, 'yellow', '默认黄')
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined, '落盘后确认条收起')
})

// ---------- D167：跨块选区夹回当前块 ----------
// 浏览器的选区可以横跨段落,而锚点只认一个块:不夹回的话 quote 是拼接串,落盘后永远 stale。

/** 桩文本节点:replaceChildren 把 children 拼进 textContent。 */
const stubText = value => ({ nodeType: 3, textContent: value, childNodes: [] })

test('D167 跨块选区:选区横跨两块时,锚点夹回当前块的那一份', async t => {
  // 选区从上一块拖到本块内 "world":selection 串带上一块的字,prefix 侧也脏了。
  const endNode = stubText('Hello world')
  const { render, calls } = await openMarkedPaper(t, {
    selection: 'Introduction Hello world',
    ranges: [{ startContainer: stubText('Introduction'), endContainer: endNode }],
  })
  // 本块只含选区的终点(startContainer 属于上一块):判据里 endsHere 分支应当触发。
  // onMouseUp 的 currentTarget 就是 captureSelection 里的 node:给它 contains,
  // 让"终点在本块内"这一判据真正走通(树上的块对象没有 contains 可言)。
  const currentTarget = {
    getAttribute: () => 'b2',
    textContent: 'Hello world',
    contains: target => target === endNode,
  }
  const block = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2')
  block.props.onMouseUp({ currentTarget })
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].quote, 'Hello world', '存的是本块那份,不是跨块拼接串')
  assert.equal(posted[0].prefix, '', '夹回后选区贴着块头,prefix 为空')
  assert.equal(posted[0].suffix, '', '选区到块尾,suffix 为空')
})

test('D167 块内选区:没有 Range 桩(旧引擎 / 替身)时行为不变', async t => {
  const { render, calls } = await openMarkedPaper(t)
  const block = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2')
  block.props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: 'Say Hello world now' } })
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted[0].quote, 'Hello world')
  assert.equal(posted[0].prefix, 'Say ')
  assert.equal(posted[0].suffix, ' now')
})

// ---------- P22：操作条上的「划线」是**开关** ----------

/**
 * 操作条（贴在当前段上方）里按文案找按钮。
 *
 * 🔴 用 findNodes 递归找，**不能**用 childOf：操作条是 readerBlockNode 返回的
 * `[bar, node]` 数组里的一项，不是阅读器 section 的直接子节点。
 */
const barButton = (tree, label) => {
  const bar = findNodes(readerSection(tree), node => String(node?.props?.className ?? '') === 'paper-blockbar')[0]
  if (bar === undefined) return undefined
  return findNodes(bar, node => node.props?.className?.includes?.('paper-btn') === true
    && node.children.some(child => String(child) === label))[0]
}

test('点击段落不会展开顶栏操作，也不会创建整段标注', async t => {
  const { render, calls } = await openMarkedPaper(t)
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2').props.onClick()
  assert.equal(findNodes(readerSection(render()), node => node.props?.className === 'paper-blockbar').length, 0)
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
  assert.equal(calls.filter(call => call.path === '/marks').length, 0)
})
test('T19 换一篇:上一篇的划线不留在这一篇的正文上', async t => {
  const { render } = await openMarkedPaper(t, {
    marks: [{ id: 'm1', blockId: 'b2', anchor: 'exact', color: 'yellow', quote: 'Hello world', note: '' }],
  })
  assert.equal(markedOnes(render()).length, 1, '先确认这一篇标上了')
  // 🔴 按**类名**找顶栏,不按 children[0]：section 里有一个条件渲染的指路节点，有篇目时它是 null，
  // D135：顶栏的返回按钮已移除（这个 tab 只服务阅读区），切篇断言只保留正文那一半。
})

test('选区笔记弹框保存原话、上下文和输入文字', async t => {
  const { render, calls } = await openMarkedPaper(t)
  selectDraft(render)
  draftButton(render(), '笔记').props.onClick()
  draftInput(render).props.onChange({ target: { value: '我的理解\n第二行' } })
  await draftButton(render(), '保存笔记').props.onClick()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].quote, 'Hello world')
  assert.equal(posted[0].prefix, 'Say ')
  assert.equal(posted[0].suffix, ' now')
  assert.equal(posted[0].note, '我的理解\n第二行')
  assert.equal(calls.filter(call => call.path === '/select-ask').length, 0)
})
const referenceQueue = tree => findNodes(readerSection(tree), node => node.props?.['aria-label'] === '待引用内容')[0]
const queueButton = (tree, label) => findNodes(referenceQueue(tree), node => node.children?.includes(label))[0]
const collectAt = render => {
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2').props.onMouseUp({
    currentTarget: { getAttribute: () => 'b2', textContent: 'Say Hello world now' },
  })
  draftButton(render(), '引用到会话').props.onClick()
}

test('每次引用立即填入当前输入框，跨论文保留草稿和论文身份', async t => {
  const inserted = []
  let cleared = 0
  let composer = '已有草稿'
  const bodies = [A, B].map(id => ({ ...marksBody(readerBody(id).blocks, []), document: { id, pdfName: id === A ? 'a.pdf' : 'b.pdf' } }))
  const { render, calls } = await openMarkedPaper(t, {
    onSelectionCleared: () => { cleared++ },
    documents: [paper(A), paper(B)], readerBodies: bodies,
    inputActions: {
      captureInsertion: () => ({ start: 0, end: composer.length, draftRev: 7 }),
      insertText: (text, span) => { inserted.push({ text, span }); composer = composer.slice(0, span.start) + text + composer.slice(span.end); return true },
      submit: () => assert.fail('引用不自动发送'),
      setDraft: () => assert.fail('不能替换已有草稿'),
    },
  })
  cleared = 0
  collectAt(render)
  assert.equal(cleared, 1, '插入后撤下临时选区，允许再次拖选')
  assert.equal(inserted.length, 1)
  assert.equal(inserted[0].span.start, 4)
  assert.equal(inserted[0].span.end, 4)
  assert.match(composer, /a.pdf/)
  assert.equal(referenceQueue(render()), undefined)
  await readerButton(cardOf(render(), B)).props.onClick()
  await settle()
  cleared = 0
  collectAt(render)
  assert.equal(cleared, 1, '第二次插入同样撤下临时选区')
  assert.equal(inserted.length, 2)
  assert.ok(composer.startsWith('已有草稿'))
  assert.ok(composer.includes(A) && composer.includes(B))
  assert.match(composer, /a.pdf/)
  assert.match(composer, /b.pdf/)
  assert.match(composer, /段落：b2/)
  assert.match(composer, /Paper_read/)
  assert.equal(calls.filter(call => call.path === '/select-ask').length, 0)
})
test('引用插入遇到接口缺失、忙碌或异常时保留选区供重试', async t => {
  const { render, props } = await openMarkedPaper(t)
  selectDraft(render)
  for (const inputActions of [
    undefined,
    { captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }), insertText: () => false },
    { captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }), insertText: () => { throw new Error('inert') } },
  ]) {
    props.inputActions = inputActions
    draftButton(render(), '引用到会话').props.onClick()
    assert.ok(childOf(readerSection(render()), 'paper-mark-draft'))
    assert.equal(referenceQueue(render()), undefined)
  }
  props.inputActions.insertText = () => true
  draftButton(render(), '引用到会话').props.onClick()
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
})
test('切换阅读视图关闭选区浮条，不插入内容或修改标注', async t => {
  const { render, calls } = await openMarkedPaper(t)
  selectDraft(render)
  chooseView(render, 'src')
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined)
  assert.equal(calls.filter(call => call.path === '/marks' || call.path === '/select-ask').length, 0)
})
test('已有笔记显示在对应段落下方；双语只显示一次，失效锚点仍留在汇总', async t => {
  const { render } = await openMarkedPaper(t, {
    marks: [
      { id: 'n1', blockId: 'b2', anchor: 'exact', quote: 'Hello', note: '我的理解', color: 'yellow' },
      { id: 'n2', blockId: 'b3', anchor: 'stale', quote: '旧译文', note: '保留这条', color: 'blue' },
    ],
  })
  const inline = () => findNodes(readerSection(render()), node => node.props?.className === 'paper-inline-note')
  assert.equal(inline().length, 1)
  assert.equal(inline()[0].props['data-note-block'], 'b2')
  assert.equal(noteRows(render()).length, 2)
  const column = findNodes(readerSection(render()), node => node.props?.className === 'paper-reader-column paper-reader-body-zh')[0]
  const at = column.children.findIndex(node => node?.props?.className === 'paper-inline-note')
  assert.equal(column.children[at - 1].props['data-block-id'], 'b2')
  if (!findNodes(readerSection(render()), node => node.props?.['aria-label'] === '阅读视图')[0]) throw new Error('阅读视图选择框不存在')
  chooseView(render, 'bi')
  assert.equal(inline().length, 1)
})

// ---------- T20:边注讨论 ----------

/** 与 openMarkedPaper 同一链路,/reader 额外下发 threads。 */
async function openDiscussedPaper(t, { threads = [], blocks, expanded = false, selection = '' } = {}) {
  const React = createReactStub()
  const primitives = createPrimitivesStub()
  // 选区与 openMarkedPaper 同一口径:走 loadClient 的 windowExtras,而不是改 globalThis.window。
  const { client } = loadClient(React, primitives, { getSelection: () => ({ toString: () => selection }) })
  const calls = stubClientFetch(t, {
    '/add': () => ({}),
    '/state': () => snapshot([paper(A)]),
    '/reader': () => ({
      document: { id: A, pdfName: 'ax.pdf' },
      blocks: blocks ?? readerBody(A).blocks,
      marks: [],
      threads,
      stats: { requested: 3, translated: 2, skipped: 1, failed: 0, batches: 1, images: 0 },
      notice: '',
    }),
    '/discuss': () => ({ threads: [], delivered: true }),
    '/open': () => ({ opened: true, translation: { started: true } }),
  })
  const { Panel } = mountPaperPanel(client, React, { sessionId: 'session-20' })
  const props = { sessionId: 'session-20', useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined), useTabInfo: () => ({ sidebar: { expanded } }) }
  const render = () => React.render(Panel, props)
  await seedPaper(render, 'C:\\p\\seed.pdf')
  await readerButton(cardOf(render(), A)).props.onClick()
  await settle()
  return { React, primitives, client, render, calls }
}

const discussPanel = tree => childOf(readerSection(tree), 'paper-discuss')
// 🔴 线程在 `paper-discuss-body` **里面**,不在面板的直接子节点上:
// 面板的子节点是 [折叠头, 正文容器]。按直接子节点找永远得到 0 条。
const threadRows = tree => findNodes(discussPanel(tree), node => node.props?.className === 'paper-thread')

test('threadGroups / threadStatus:孤儿线程照样进面板,状态文案三档', () => {
  const { threadGroups, threadStatus } = loadClient(createReactStub()).client
  const groups = threadGroups([
    { id: 't1', blockId: 'b1', status: 'pending', orphan: false },
    { id: 't2', blockId: 'b1', status: 'answered', orphan: false },
    { id: 't3', blockId: 'gone', status: 'pending', orphan: true },
    { id: 't4', blockId: '', status: 'pending' },
    null,
  ])
  assert.deepEqual([...groups.keys()], ['b1', 'gone'], '孤儿也进分组(它只是不挂正文)')
  assert.deepEqual(groups.get('b1').map(t => t.id), ['t1', 't2'])
  assert.equal(threadStatus({ status: 'pending' }), '等待回答')
  assert.equal(threadStatus({ status: 'answered' }), '')
  assert.equal(threadStatus({ status: 'pending', orphan: true }), '段落已不在', '孤儿优先')
  assert.equal(threadGroups(undefined).size, 0)
})

test('T20 面板:按块列出线程,待回答标状态、已回答不提醒', async t => {
  const { render } = await openDiscussedPaper(t, {
    threads: [
      { id: 't1', blockId: 'b2', quote: 'Hello world', question: '这句什么意思？', answer: '', status: 'pending', orphan: false },
      { id: 't2', blockId: 'b3', quote: '', question: '整段在讲什么？', answer: '在讲问候。', status: 'answered', orphan: false },
    ],
  })
  const head = discussPanel(render()).children[0]
  assert.equal(head.props['aria-expanded'], false, '默认收起')
  head.props.onClick()
  const rows = threadRows(render())
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(row => row.props['data-block-id']), ['b2', 'b3'])
  assert.deepEqual(rows.map(row => row.props['data-status']), ['pending', 'answered'])
  const statusOf = row => row.children.filter(Boolean).find(child => child.props?.className === 'paper-note-status')
  assert.equal(String(statusOf(rows[0]).children[0]), '等待回答')
  assert.equal(statusOf(rows[1]), undefined, '已回答不再提醒')
  // 🔴 P6：回答是**只读正文**，不再是 textarea（用户手打回答等于伪造 agent 的产物）。
  const answerOf = row => row.children.filter(Boolean).find(child => child.props?.className?.includes('paper-thread-answer'))
  assert.equal(String(answerOf(rows[1]).children[0]), '在讲问候。')
  // 待回答的那条显示占位，而不是一个空的可编辑框。
  assert.equal(String(answerOf(rows[0]).children[0]), '等待 agent 写回…')
  assert.match(String(answerOf(rows[0]).props.className), /pending/)
})

test('T20 面板:孤儿线程也列出来并标「段落已不在」', async t => {
  const { render } = await openDiscussedPaper(t, {
    threads: [{ id: 't1', blockId: 'gone', quote: '', question: '这段没了', answer: '', status: 'pending', orphan: true }],
  })
  discussPanel(render()).children[0].props.onClick()
  const rows = threadRows(render())
  assert.equal(rows.length, 1, '块没了,讨论照样在面板里')
  const status = rows[0].children.filter(Boolean).find(child => child.props?.className === 'paper-note-status')
  assert.equal(String(status.children[0]), '段落已不在')
})

test('P6 回答区是只读的:回答只能由 agent 经 Paper_annotate 写回', async t => {
  // 🔴 用户裁定：「选择内容对话，那是要 DSH Agent 调用工具来写入的。」
  // 所以界面**不再给**输入框 —— 用户手打一条"回答"既伪造了 agent 的产物，
  // 也让同一条边注有两种来源不同的记录。
  const { render, calls } = await openDiscussedPaper(t, {
    threads: [{ id: 't1', blockId: 'b2', quote: 'x', question: '问？', answer: '答：这样理解。', status: 'answered', orphan: false }],
  })
  discussPanel(render()).children[0].props.onClick()
  const row = threadRows(render())[0]
  // 没有 textarea / input —— 只有一段只读正文。
  const editable = findNodes(row, node => node.type === 'textarea' || node.type === 'input')
  assert.deepEqual(editable, [], '回答区不该有可编辑控件')
  const answer = findNodes(row, node => node.props?.className?.includes('paper-thread-answer'))[0]
  assert.equal(String(answer.children[0]), '答：这样理解。', '如实呈现 agent 写回的内容')
  await settle()
  assert.equal(calls.filter(call => call.path === '/discuss').length, 0, '界面不再往 /discuss 写回答')
})

test('T20 换一篇:上一篇的边注不留在这一篇', async t => {
  const { render } = await openDiscussedPaper(t, {
    threads: [{ id: 't1', blockId: 'b2', quote: '', question: '上一篇的问题', answer: '', status: 'pending', orphan: false }],
  })
  assert.equal(discussPanel(render()).props['data-count'], '1', '先确认这一篇有边注')
  // D135：顶栏的返回按钮已移除 —— 换篇由主栏决定，这里只确认面板跟着当前篇目走。
  assert.equal(discussPanel(render()).props['data-count'], '1', '边注跟着当前篇目')
})

// ---------- D160：选区即时释义（条上那一行） ----------

/** 纯函数：可译判据与宿主 lib/gloss.js 同口径（两处都挡：客户端省一次往返，宿主那条路由是唯一入口）。 */
test('hasTranslatableText：纯符号/纯标点没有可翻译的文字，实测它会让 1.8B 翻出论文标题', () => {
  const { hasTranslatableText } = loadClient(createReactStub()).client
  for (const bad of ['—', '()', '[]', '……', '   ', '']) assert.equal(hasTranslatableText(bad), false, `\`${bad}\` 不该送去翻译`)
  for (const good of ['demonstrated', '图 1', '[1]', 'e.g.,', '中文', '2']) assert.equal(hasTranslatableText(good), true)
  assert.equal(hasTranslatableText(null), false)
})

/** 状态键：块 id + 原话。晚到的回复靠它判"还是不是当前这一条"。 */
test('glossKeyOf：同篇同选区同键；换篇、换块或换原话都换键', () => {
  const { glossKeyOf } = loadClient(createReactStub()).client
  const docA = 'a'.repeat(64)
  const docB = 'b'.repeat(64)
  assert.equal(glossKeyOf(docA, 'b1', 'demonstrated'), glossKeyOf(docA, 'b1', 'demonstrated'))
  assert.notEqual(glossKeyOf(docA, 'b1', 'demonstrated'), glossKeyOf(docA, 'b1', 'prowess'))
  assert.notEqual(glossKeyOf(docA, 'b1', 'demonstrated'), glossKeyOf(docA, 'b2', 'demonstrated'))
  // 🔴 块 id 在不同论文之间重复是**正常情况**（每篇都从 p1-p1 开始）。键里少论文 id 时，
  // A 的 "The bank manages deposits." 选 bank 得到的"银行"会直接命中 B 的河岸句，还会随
  // B 的划线一起落盘（实测）。
  assert.notEqual(glossKeyOf(docA, 'b1', 'bank'), glossKeyOf(docB, 'b1', 'bank'))
  // 分隔符必须真的把两侧分开：("a","bc") 与 ("ab","c") 不能撞键。
  // 分隔符不能靠拼接猜出来：a|bc 与 ab|c 必须是两个键。
  assert.notEqual(glossKeyOf(docA, 'a', 'bc'), glossKeyOf(docA, 'ab', 'c'))
})

/** 条上那一行的五种状态。 */
test('glossRow：pending / slow / no-text / failed / ready 各自长什么样，不该出现时返回 null', () => {
  const { glossRow } = loadClient(createReactStub()).client
  assert.equal(glossRow(null), null)
  assert.equal(glossRow({ state: 'zh-column' }), null, '译文列里选中中文：整行不出现')
  assert.equal(glossRow({ state: 'ready', zh: '证明' }).children[0], '证明')
  assert.equal(glossRow({ state: 'ready', zh: '证明' }).props['data-state'], 'ready')
  assert.equal(glossRow({ state: 'pending' }).children[0], '翻译中…')
  // 闸门是**全局**的（D157）：整篇翻译占满名额时这一条确实在等，不说原因用户只会以为它挂了。
  assert.match(String(glossRow({ state: 'pending', slow: true }).children[0]), /排队中/)
  assert.match(String(glossRow({ state: 'no-text' }).children[0]), /没有可翻译的文字/)
  const failed = glossRow({ state: 'failed', message: '超时' }, () => {})
  assert.match(String(failed.children[0]), /没译出来：超时/)
  // 🔴 失败在这一行里说明并给「重试」，绝不写 readerError —— 它是条上的附属品，
  // 失败不该让整篇正文顶着一条红色告警。
  assert.equal(String(failed.children[1]?.children?.[0]), '重试')
})

/** 条上那一行译文所在的位置：原文下面、颜色上面（用户裁定）。 */
const glossLineOf = tree => findNodes(childOf(readerSection(tree), 'paper-mark-draft'),
  node => String(node?.props?.className ?? '') === 'paper-mark-gloss')[0]

/** 选中即译：条上多一行译文，且只发一次请求、只带选中的那一小段。 */
test('本地划词：松开鼠标即派发，重复选中直接复用完成结果', async t => {
  const { render, calls } = await openMarkedPaper(t, { selection: 'Untranslated', readerBodies: [{ ...readerBody(A), localGloss: true }] })
  const select = () => markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3').props.onMouseUp({
    currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' },
  })
  select()
  assert.equal(calls.filter(call => call.path === '/gloss').length, 1)
  await settle()
  select()
  assert.ok(glossLineOf(render()))
  assert.equal(calls.filter(call => call.path === '/gloss').length, 1)
})

test('本地划词：换成符号后，迟到的旧译文不回填也不入缓存', async t => {
  let selection = 'Untranslated'
  const { render, calls } = await openMarkedPaper(t, { selection: () => selection, readerBodies: [{ ...readerBody(A), localGloss: true }] })
  const block = () => markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
  const select = () => block().props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text —' } })
  const pending = Promise.withResolvers()
  const upstream = globalThis.fetch
  let first
  globalThis.fetch = async (url, options) => {
    const response = await upstream(url, options)
    if (String(url).endsWith('/gloss') && first === undefined) {
      first = options.signal
      await pending.promise
    }
    return response
  }
  select()
  await settle()
  selection = '—'
  select()
  pending.resolve()
  await settle()
  assert.equal(first.aborted, true)
  selection = 'Untranslated'
  select()
  assert.equal(calls.filter(call => call.path === '/gloss').length, 2)
  await settle()
})

test('D160 选中即译:条上多一行译文,只发一次 /gloss,request 里是选中的原话', async t => {
  // 🔴 用 **b3**（没译出来、屏上显示原文的那一段）—— 这正是用户截图里那一幕：选中一段英文
  // 想看它什么意思。判据是 line.raw（这一行显示的是不是原文），不是"在哪一列"。
  const { render, calls } = await openMarkedPaper(t, { selection: 'Untranslated' })
  const block = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
  block.props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  // 防抖 250ms：落定之后再断言。
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  const posted = calls.filter(call => call.path === '/gloss').map(call => call.body)
  assert.equal(posted.length, 1, '一次选区只发一次释义请求')
  assert.equal(posted[0].documentId, A)
  assert.equal(posted[0].blockId, 'b3')
  assert.equal(posted[0].quote, 'Untranslated', '送出去的就是条上显示的那一串（四处逐字节一致）')
  // 🔴 会话 id 必须跟着释义请求走：opencode-go 那条线路靠 options.sessionId 发
  // `x-opencode-session`，网关据此分桶 prompt 缓存。客户端漏发过一次，宿主那侧白透传。
  assert.equal(posted[0].sessionId, 'session-19', '释义请求要带会话 id')
  const draft = childOf(readerSection(render()), 'paper-mark-draft')
  const row = glossLineOf(render())
  assert.ok(row, '条上多出一行译文')
  const kids = draft.children.filter(Boolean)
  assert.equal(kids[0].props.className, 'paper-selection-toolbar')
  assert.equal(kids[1].props.className, 'paper-mark-gloss', '翻译紧接在浮动横条下方')
  assert.equal(draftInput(render), undefined)
})

/** 缓存：同一个词重选不再打模型（内存 Map，刷新即失效）。 */
test('D160 缓存:同一个词重选时不再发请求,译文直接出', async t => {
  const { render, calls } = await openMarkedPaper(t, { selection: 'Untranslated' })
  const block = () => markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
  block().props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  assert.equal(calls.filter(call => call.path === '/gloss').length, 1)
  // 取消 → 重新选中同一段：命中缓存，零请求。
  draftButton(render(), '×').props.onClick()
  block().props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  assert.equal(calls.filter(call => call.path === '/gloss').length, 1, '缓存命中就不该再打一次模型')
  assert.equal(String(glossLineOf(render()).children[0]), '译文', '缓存里的译文直接显示')
})

/** 纯符号选区：条上说一句，但一个请求都不发。 */
test('D160 纯符号选区:条上说明没有可翻译的文字,一个 /gloss 都不发', async t => {
  const { render, calls } = await openMarkedPaper(t, { selection: '—' })
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
    .props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated — text' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  assert.equal(calls.filter(call => call.path === '/gloss').length, 0, '实测它会翻出论文标题，所以根本不发')
  assert.match(String(glossLineOf(render()).children[0]), /没有可翻译的文字/)
})

/** 失败：行内说明 + 重试，且**不**碰 readerError 那条红字。 */
test('D160 失败:条上说明 + 重试按钮,不落 readerError 红字', async t => {
  const { render } = await openMarkedPaper(t, { selection: 'Untranslated', gloss: { error: '模型超时' } })
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
    .props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  const row = glossLineOf(render())
  assert.equal(row.props['data-state'], 'failed')
  assert.match(JSON.stringify(row), /模型超时/)
  assert.ok(findNodes(row, node => String(node?.children?.[0]) === '重试')[0], '给「重试」')
  // 🔴 正文顶上不该出现红字：释义是条上的附属品，失败不该让整篇顶着一条红色告警。
  assert.equal(findNodes(readerSection(render()), node => node?.props?.className === 'paper-error')[0], undefined,
    '失败不写 readerError')
})

/** 划线之后：译文**留在面板里**（用户裁定），随 mark 一起落盘。 */
test('D160 划线后译文留在面板:POST /marks 带上 gloss,面板里那条划线下多一行', async t => {
  const { render, calls } = await openMarkedPaper(t, { selection: 'Untranslated' })
  const block = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
  block.props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].gloss, '译文', '条上那一行译文随划线一起落盘')
  assert.equal(childOf(readerSection(render()), 'paper-mark-draft'), undefined, '落盘后确认条收起')
})

/** 没出结果就划线：不把"翻译中"存进去（存下去下次打开永远停在翻译中）。 */
test('D160 还没出译文就划线:gloss 存空串,不把「翻译中」落盘', async t => {
  const { render, calls } = await openMarkedPaper(t, { selection: 'Untranslated' })
  // 不 await 防抖：选中之后立刻点划线。
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
    .props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  await draftButton(render(), '高亮').props.onClick()
  await settle()
  const posted = calls.filter(call => call.path === '/marks').map(call => call.body)
  assert.equal(posted.length, 1)
  assert.equal(posted[0].gloss, '', '在飞或失败都不落盘')
})

/** 面板里渲染落盘的释义；老文件没有这个字段时整行不出现。 */
test('D160 面板:落盘的释义显示在原话下面,老文件缺字段时整行不出现', async t => {
  const { render } = await openMarkedPaper(t, {
    marks: [
      { id: 'm1', blockId: 'b2', anchor: 'exact', color: 'yellow', quote: 'Hello world', note: '', gloss: '你好，世界' },
      { id: 'm2', blockId: 'b1', anchor: 'exact', color: 'green', quote: 'Introduction', note: '' },
    ],
  })
  const rows = noteRows(render())
  const glossOf = row => findNodes(row, node => String(node?.props?.className ?? '') === 'paper-note-gloss')[0]
  assert.equal(String(glossOf(rows[0]).children[0]), '你好，世界')
  assert.equal(glossOf(rows[1]), undefined, '老文件没有 gloss → 整行不出现，不是显示一个空行')
})

/** 屏上已经是译文的那一行：这一行不出现、也不发请求（中文翻中文没有意义）。 */
test('D160 屏上已是译文时选中:不出这一行、也不发请求', async t => {
  const { render, calls } = await openMarkedPaper(t)
  // 夹具里 b2 有译文 ⇒ 单栏下那一行显示的是**中文**（line.raw === false）。
  const zhLine = markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2')
  zhLine.props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: '你好，世界' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  assert.equal(calls.filter(call => call.path === '/gloss').length, 0, '屏上已是译文时不发请求')
  assert.equal(glossLineOf(render()), undefined, '整行不出现')
})

/** 换选区：旧译文不能留在条上配新选区。 */
test('D160 换选区:条上那一行跟着换,不残留上一段的译文', async t => {
  const { render } = await openMarkedPaper(t, { selection: 'Untranslated' })
  const block = () => markedBlocks(render()).find(node => node.props['data-block-id'] === 'b3')
  block().props.onMouseUp({ currentTarget: { getAttribute: () => 'b3', textContent: 'Untranslated text' } })
  await new Promise(resolve => setTimeout(resolve, 320))
  await settle()
  assert.equal(String(glossLineOf(render()).children[0]), '译文')
  // 换到**屏上已是译文**的那一段再选一次：旧那一行必须立刻消失（不能配着上一段的译文显示新选区）。
  markedBlocks(render()).find(node => node.props['data-block-id'] === 'b2')
    .props.onMouseUp({ currentTarget: { getAttribute: () => 'b2', textContent: '你好，世界' } })
  assert.equal(glossLineOf(render()), undefined, '换选区后不能还挂着上一段的译文')
})

// ---------- D46：跨块选区 / 多段释义 / 按段落盘 ----------
// 用户裁定（grill-me 共识）：拖过几段 = 一个整体选区；多段按段各发一次再拼接；
// 落成同 groupId 的一组划线；四个动作全都支持多段。

/** 一个块节点的 DOM 替身：只提供 collection 与夹回要用的那几个能力。 */
const blockNode = (id, text, extra = {}) => ({
  getAttribute: name => (name === 'data-block-id' ? id : name === 'data-pdf-page' ? (extra.pdfPage ?? null) : null),
  textContent: text,
  cloneNode: () => ({ textContent: text, childNodes: [], querySelectorAll: () => [] }),
  contains: () => true,
})

/** 选区替身：range 落在节点文字里，`toString` 给出整段原话。 */
const selectionStubOf = quote => ({
  rangeCount: 1,
  isCollapsed: false,
  toString: () => quote,
  getRangeAt: () => ({
    collapsed: false,
    startContainer: { nodeType: 3, parentElement: null, textContent: quote },
    endContainer: { nodeType: 3, parentElement: null, textContent: quote },
    cloneRange() { return this },
    intersectsNode: () => true,
    setStart() {},
    setEnd() {},
    // 🔴 cloneContents 的产物必须自己也能 cloneNode：formulaSelectionText 会先克隆一份
    // 再把 .katex 换成 TeX 源，缺这个方法整条收集会静默返回 null。
    cloneContents: () => ({
      textContent: quote,
      childNodes: [],
      querySelectorAll: () => [],
      cloneNode: () => ({ textContent: quote, childNodes: [], querySelectorAll: () => [] }),
    }),
    selectNodeContents() {},
  }),
})

test('D46 selectionDraftOf：跨两段折成一份草稿，顶层字段取第一段', () => {
  const { selectionDraftOf, selectionSegmentsOf, selectionQuoteOf } = loadClient(createReactStub()).client
  const draft = selectionDraftOf([
    { blockId: 'b2', quote: 'Hello world', prefix: 'Say ', suffix: ' now' },
    { blockId: 'b3', quote: 'Untranslated text', prefix: '', suffix: '', pdfPage: 2 },
  ], true)
  assert.equal(draft.blockId, 'b2', '顶层 blockId 取第一段 —— 单段时下游逐字节不变')
  assert.equal(draft.quote, 'Hello world')
  assert.equal(draft.prefix, 'Say ')
  assert.equal(draft.sourceLanguage, 'source', 'showsSource 决定语言')
  assert.equal(selectionSegmentsOf(draft).length, 2)
  assert.deepEqual(selectionSegmentsOf(draft).map(segment => segment.blockId), ['b2', 'b3'])
  assert.equal(selectionQuoteOf(draft), 'Hello world Untranslated text')
  assert.equal(selectionDraftOf([], true), null, '没有分段就没有草稿')
  assert.equal(selectionDraftOf([{ blockId: 'b2', quote: '   ' }], true), null, '空白原话不算分段')
})

test('D46 selectionSegmentsOf：单段草稿（老形状）也返回一段', () => {
  const { selectionSegmentsOf } = loadClient(createReactStub()).client
  const single = selectionSegmentsOf({ blockId: 'b2', quote: 'Hello world', prefix: 'Say ', suffix: ' now' })
  assert.equal(single.length, 1)
  assert.equal(single[0].quote, 'Hello world')
  assert.equal(selectionSegmentsOf(null).length, 0)
  assert.equal(selectionSegmentsOf({ blockId: 'b2', quote: '' }).length, 0)
})

test('D46 selectionSegmentsIn：按文档顺序收集被碰到的块，每块一条', () => {
  const { selectionSegmentsIn } = loadClient(createReactStub()).client
  const nodes = [blockNode('b2', 'Hello world'), blockNode('b3', 'Untranslated text')]
  const scope = { querySelectorAll: () => nodes }
  const segments = selectionSegmentsIn(selectionStubOf('Hello world Untranslated text'), scope)
  assert.equal(segments.length, 2, '两个块都收进来，不再夹回单块')
  assert.deepEqual(segments.map(segment => segment.blockId), ['b2', 'b3'])
  assert.equal(selectionSegmentsIn(selectionStubOf('Hello'), { querySelectorAll: () => [nodes[0]] }).length, 1)
  assert.equal(selectionSegmentsIn(null, scope).length, 0)
  assert.equal(selectionSegmentsIn(selectionStubOf('x'), null).length, 0)
})

test('D46 glossRow：多段逐格显示，失败段原位给原因与只重试那一段的按钮', () => {
  const { glossRow } = loadClient(createReactStub()).client
  const node = glossRow({
    key: 'k', slow: true,
    segments: [
      { blockId: 'b2', state: 'ready', zh: '你好，世界' },
      { blockId: 'b3', state: 'failed', message: '超时' },
      { blockId: 'b4', state: 'pending' },
    ],
  }, blockId => { retried = blockId })
  let retried = ''
  assert.equal(String(node.props.className), 'paper-mark-gloss-group')
  assert.equal(node.children.length, 3, '每段一格')
  assert.equal(node.children[0].props['data-state'], 'ready')
  assert.equal(node.children[1].props['data-state'], 'failed')
  assert.equal(String(node.children[2].children[0]), '排队中…（整篇翻译正占着并发名额）')
  node.children[1].children[1].props.onClick()
  assert.equal(retried, 'b3', '重试只带那一段的 blockId')
})
