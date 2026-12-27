import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { apply, API_BASE } from '../lib/index.js'
import { createPrimitivesStub, createReactStub, modelSelectionFixture, PRIMITIVES_MODULE } from '../test/helpers.mjs'
import { DEFAULT_PARSE_CONCURRENCY, DEFAULT_SUBMISSIONS_PER_MINUTE, SubmissionLimiter } from '../lib/resolver.js'

const routes = new Map()
const registeredTools = new Map()
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  // Host API this double must answer: /state asks for the tool registry to
  // report official MinerU connection state; none is mounted here.
  get() { return undefined },
  on() { return () => {} },
  inject(names, callback) {
    if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
    if (names.includes('tools')) callback({ tools: { register(definition) { registeredTools.set(definition.name, definition); return () => {} } } })
  },
}
apply(ctx, { runtimeDir: mkdtempSync(join(tmpdir(), 'dsh-paper-smoke-')) })
const route = routes.get(`${API_BASE}/state`)
if (!route) throw new Error('state route was not registered')
const response = await route.fetch(new Request(`http://127.0.0.1${API_BASE}/state?sessionId=smoke`, { method: 'GET' }))
const state = await response.json()
if (!response.ok || !Array.isArray(state.documents) || !Array.isArray(state.jobs)) throw new Error('state route returned an invalid response')
// 论文总结已整体退役;P4 起是 Paper_analysis,P6 起多一个 Paper_annotate,本轮扩出 Paper_library 与 Paper_read
// (多一个或少一个都是接口漂移)。
// 顺带验 schema 形状:写成 defineTool 的参数 DSL 会被宿主 register() 的 assertSupportedJsonSchema 拒掉,
// 那时插件是**整个加载失败**,不是工具不可用 —— 冒烟就该拦住这一条。
const toolNames = [...registeredTools.keys()].sort()
if (JSON.stringify(toolNames) !== JSON.stringify(['Paper_analysis', 'Paper_annotate', 'Paper_library', 'Paper_read'])) {
  throw new Error(`unexpected tool registration: ${toolNames.join(', ')}`)
}
const pdfTool = registeredTools.get('Paper_analysis')
if (pdfTool.parameters?.type !== 'object' || pdfTool.parameters?.required?.join(',') !== 'source') {
  throw new Error('Paper_analysis parameters must be a compiled object-root JSON Schema with required source')
}
if (pdfTool.output?.schema?.required?.join(',') !== 'ok,mode,notice,papers') {
  throw new Error('Paper_analysis output schema must declare object-level required [ok, mode, notice, papers]')
}
// Paper_annotate 是 D11「agent 回答 → 工具写回页边」的落地件:P5 从来没注册过它,
// 于是「提问 → 回答贴回段落旁」这条链是断的。它的参数面与输出面一并钉在这里。
const annotateTool = registeredTools.get('Paper_annotate')
// 指认改成 `paper`（注入上下文里没有 documentId），并支持 targets 多段；输出多一个 written。
if (annotateTool.parameters?.type !== 'object' || annotateTool.parameters?.required?.join(',') !== 'paper') {
  throw new Error('Paper_annotate parameters must be a compiled object-root JSON Schema with required paper')
}
if (annotateTool.output?.schema?.required?.join(',') !== 'ok,notice,documentId,blockId,kind') {
  throw new Error('Paper_annotate output schema must declare object-level required [ok, notice, documentId, blockId, kind]')
}
// 新工具的面也钉住:action 枚举与必填是它们对外唯一的稳定契约。
const libraryTool = registeredTools.get('Paper_library')
if (libraryTool.parameters?.required?.join(',') !== 'action' || !Array.isArray(libraryTool.parameters?.properties?.action?.enum)) {
  throw new Error('Paper_library must declare an action enum and require it')
}
if (libraryTool.output?.schema?.required?.join(',') !== 'ok,action,notice') {
  throw new Error('Paper_library output schema must declare object-level required [ok, action, notice]')
}
const readTool = registeredTools.get('Paper_read')
// search 不指认单篇，所以 paper 不再是对象级必填（由 action 分支各自校验）。
if (readTool.parameters?.required?.join(',') !== 'action') {
  throw new Error('Paper_read must require [action] only')
}
if (readTool.output?.schema?.required?.join(',') !== 'ok,action,notice') {
  throw new Error('Paper_read output schema must declare object-level required [ok, action, notice]')
}

// 并发与限流默认值:MinerU 提交接口 50 文件/分钟,默认额度必须在配额内且真的会阻塞超额提交。
if (typeof SubmissionLimiter !== 'function' || DEFAULT_PARSE_CONCURRENCY < 2 || DEFAULT_SUBMISSIONS_PER_MINUTE <= 0 || DEFAULT_SUBMISSIONS_PER_MINUTE > 50) {
  throw new Error('parse concurrency / MinerU submit quota defaults are invalid')
}
const probe = new SubmissionLimiter(1, 50)
await probe.acquire()
const throttled = probe.acquire().then(() => true)
let throttledNow = false
void throttled.then(() => { throttledNow = true })
await new Promise(resolve => setTimeout(resolve, 10))
if (throttledNow) throw new Error('submission limiter did not throttle above its window quota')
await throttled

let clientModule
const styles = []
vm.runInNewContext(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'), {
  window: { __ModuleLoader__: { load(definition) { clientModule = definition } }, location: { origin: 'http://127.0.0.1' } },
  document: { createElement() { return { dataset: {}, remove() {} } }, head: { appendChild(style) { styles.push(style) } } },
  fetch() { throw new Error('client must not fetch during registration') },
  URL, Request, Response, AbortController, setInterval, clearInterval, setTimeout, clearTimeout, console,
})
// 🔴 React 替身直接用 test/helpers.mjs 里的那一份，不在这里另抄：抄出来的 `useState() {}`
// 返回 undefined，任何被**渲染**到、又带 state 的组件（设置页三分区就是）会当场抛
// `undefined is not iterable`。替身只留一处定义，它与用例的口径就不会再分叉。
const React = createReactStub()
const primitives = createPrimitivesStub()
const client = clientModule.factory(name => {
  if (name === 'react') return React
  // 阅读器的块渲染把正文交给宿主的 MarkdownText（它是 shell 种子表里的键，见 test/helpers.mjs）。
  // 这里与 loadClient 同一口径：放行声明的模块名，其余仍抛 —— 放宽成「什么名字都返回」会让真正的拼写错误静默通过。
  if (name === PRIMITIVES_MODULE) return primitives
  if (name === '@deepseek-ai/dsh-client-ui-model-selection/client') return modelSelectionFixture
  throw new Error(`unexpected client dependency: ${name}`)
})
const tabs = []
const registered = []
const clientCtx = {
  effect(setup) { return setup() },
  sidebarRight: { registerCloseHandler() { return () => {} } },
  sidebarRightTabs: { register(value) { tabs.push(value); return () => {} } },
  slots: { inject(name, callback) { return callback() }, register(value, component) { registered.push({ ...value, component }); return () => {} } },
}
client.apply(clientCtx)
// 右栏现在有两个 tab 正文（译文 / 解析）：必须按 key 取，否则后注册的解析面板会把它顶掉。
const body = registered.find(entry => entry.name === 'sidebar.right.pane.tab' && entry.key === 'dsh-paper')
// D190/D191: 文献库设置从 plugins.bundle.config 迁到了 settings.section，
// 宿主把组件作为 register 的第二个参数传入，API 则由闭包捕获（没有 inject 字段）。
const settingsSections = registered.filter(entry => entry.name === 'settings.section')
const settingsIcons = registered.filter(entry => entry.name === 'settings.section.icon')
const viewCard = registered.find(entry => entry.name === 'conversation.view')
const tab = tabs.find(value => value.id === 'dsh-paper')
const parseTab = tabs.find(value => value.id === 'dsh-paper-parse')
if (tab?.kind !== 'dsh-paper' || body?.key !== 'dsh-paper'
  || settingsSections.length !== 1 || settingsIcons.length !== 1 || registered.length !== 5 || tabs.length !== 2 || styles.length !== 1) {
  throw new Error('client sidebar, library view, parse tab or settings section registration failed')
}
if (tab.title() !== '译文') {
  throw new Error(`right-pane tab title must be 译文, got: ${tab.title()}`)
}
if (parseTab?.title() !== '解析') {
  throw new Error(`parse tab title must be 解析, got: ${parseTab?.title?.()}`)
}
if (viewCard?.id !== 'dsh-paper' || typeof viewCard.label !== 'function' || viewCard.label() !== '文献库') {
  throw new Error(`conversation.view entry must be dsh-paper/文献库, got: ${JSON.stringify(viewCard?.id)} / ${viewCard?.label?.()}`)
}
const settingsSection = settingsSections[0]
if (settingsSection.id !== 'dsh-paper' || settingsSection.label !== '文献库'
  || typeof settingsSection.component !== 'function') {
  throw new Error('settings.section must register the paper settings component')
}
const settingsIcon = settingsIcons[0]
if (settingsIcon.id !== settingsSection.id || typeof settingsIcon.component !== 'function') {
  throw new Error('settings.section.icon must match the paper settings section id')
}
const glyph = React.render(settingsIcon.component, { size: 18, active: true })
if (glyph?.type !== 'svg' || glyph.props.width !== 18 || glyph.props.height !== 18) {
  throw new Error('settings.section.icon must render a glyph at the requested size')
}
// 设置面（D190/m3）是三分区：门面卡常驻页首，胶囊标签栏三签，卡片按签归位。
const renderConfig = () => React.render(settingsSection.component, {})
// 必须经替身的 render() 取树 —— hook 槽按组件分，直接调组件函数拿不到 useState 的持久状态。
const nodesOf = tree => [tree, ...(Array.isArray(tree?.children) ? tree.children.flatMap(nodesOf) : [])].filter(node => node !== null && typeof node === 'object')
const tabListOf = tree => nodesOf(tree).find(child => child?.props?.role === 'tablist')
const pageOf = tree => nodesOf(tree).find(child => String(child?.props?.className ?? '').split(' ').includes('paper-settings-rows'))
const settingsTree = renderConfig()
const topParts = settingsTree.children.filter(Boolean)
const settingsPages = topParts.find(child => String(child?.props?.className ?? '').split(' ').includes('paper-settings-pages'))
const settingsPage = pageOf(settingsTree)
const readingCards = settingsPage?.children?.filter(Boolean).map(card => card?.props?.key).join(',')
const tabNames = () => String(tabListOf(settingsTree)?.children?.filter(Boolean).map(tab => tab.props['data-tab']).join(','))
const readingCardKeys = settingsPage?.children?.filter(Boolean).map(card => card?.props?.key).join(',')
if (settingsTree?.props?.className !== 'paper-config'
  || settingsTree?.props?.['data-dsh-paper-config'] !== true
  || topParts.length !== 3
  || topParts[1] !== tabListOf(settingsTree)
  || topParts[0]?.props?.key !== 'intro'
  || settingsPages === undefined
  || tabNames() !== 'reading,parse,translate'
  || settingsPage?.props?.key !== 'reading'
  || settingsPage?.props?.role !== 'tabpanel'
  || readingCards !== 'reader-scheme,reader,storage-migration'
  || readingCardKeys !== 'reader-scheme,reader,storage-migration') {
  throw new Error('paper settings must render the facade card, the three-tab bar and the reading pane')
}
// 卡片仍从闭包拿到各自的 api：切到某签再渲染，只取那一签带 api 的卡。
const cardsOfTab = value => {
  const tab = tabListOf(renderConfig()).children.filter(Boolean).find(button => button.props['data-tab'] === value)
  if (tab === undefined) throw new Error(`settings tab ${value} was not rendered`)
  tab.props.onClick()
  const page = pageOf(renderConfig())
  if (page === undefined) throw new Error(`settings tab ${value} has no active pane`)
  return page.children.filter(Boolean).filter(part => part?.props?.api !== undefined)
}
const parseCards = cardsOfTab('parse')
const translateCards = cardsOfTab('translate')
const readerCard = settingsPage.children.filter(Boolean).find(card => card?.props?.key === 'reader')
if (parseCards.map(card => card.props.key).join(',') !== 'parse,mineru,renderer'
  || translateCards.map(card => card.props.key).join(',') !== 'translate,glossary'
  || readerCard?.props?.section !== 'reader') {
  throw new Error('parse tab must own the parse settings, MinerU and renderer, translate tab the translation and glossary card')
}
const apiOf = key => [...parseCards, ...translateCards, readerCard].find(card => card.props.key === key)?.props?.api
if (typeof apiOf('parse')?.save !== 'function'
  || apiOf('parse')?.models !== undefined
  || typeof apiOf('mineru')?.status !== 'function'
  || typeof apiOf('renderer')?.status !== 'function'
  || typeof apiOf('translate')?.save !== 'function'
  || typeof apiOf('translate')?.models !== 'function'
  || typeof apiOf('reader')?.save !== 'function'
  || typeof apiOf('glossary')?.upsert !== 'function') {
  throw new Error('paper settings cards did not receive expected APIs from closure')
}
if (typeof client.progressNote !== 'function' || !String(styles[0]?.textContent ?? '').includes('.paper-progress{')) {
  throw new Error('client progress strip (解析进度) was not registered')
}
if (typeof client.filterPapers !== 'function' || typeof client.visibleLists !== 'function' || !String(styles[0]?.textContent ?? '').includes('.paper-search{')) {
  throw new Error('client sidebar search (搜索已添加的论文) was not registered')
}
// 选文件夹批量入队:两条宿主路由 + 侧栏按钮行、结果文案与大范围位置的确认行缺一不可。
for (const path of ['/pick-folder', '/scan']) {
  if (!routes.has(`${API_BASE}${path}`)) throw new Error(`folder scan route ${path} was not registered`)
}
// 阅读器的两条资源路由(原页图 + 结果目录内图片)走同一张精确路由表:T18 的原页与配图全挂在它们上面。
// 它们是字节响应而不是 JSON 信封,所以这里只能核注册面;状态码与越界由 test/asset-routes.test.js 逐条单测。
for (const path of ['/analysis-asset', '/page-image']) {
  if (!routes.has(`${API_BASE}${path}`)) throw new Error(`reader asset route ${path} was not registered`)
}
// 术语表(T22):全局一份,不进 state.json 也不跟论文目录走。
// 划线与笔记(T19):跟 PDF 走(analysis/<主名>.reader.json),写入走 /marks。
// 边注的读取跟着 /reader 的 threads 下发;写入不在 HTTP 面上(提问走 /select-ask,回答由
// Paper_annotate 写回,见 P6)。所以这里只钉读侧还在的那两条注解路由。
for (const path of ['/glossary', '/marks']) {
  if (!routes.has(`${API_BASE}${path}`)) throw new Error(`annotation route ${path} was not registered`)
}
// 用量账本(T24):全局一份(runtime/dsh-paper/usage.json),采集点在 translate.js 的 usage chunk。
if (!routes.has(`${API_BASE}/usage`)) throw new Error('usage route /usage was not registered')
// 选中内容注入(P6,取代 P5 的 /ask):对话一律走 DSH 官方对话框,插件不做自己的问答面板。
// 没选内容走 /selection 注入;选中内容走这条,把块 id + 原话 + 段落送进会话。
if (!routes.has(`${API_BASE}/select-ask`)) throw new Error('selection route /select-ask was not registered')
if (routes.has(`${API_BASE}/ask`)) throw new Error('P5 的 /ask 通道必须已删除')
// 选区即时释义(D160):选中一段当场译。它是**新开的一条路由**,不是搭 /select-ask 的便车 ——
// 那条的职责是"把选中内容送进会话",两件事塞一起会互相牵制。
if (!routes.has(`${API_BASE}/gloss`)) throw new Error('selection gloss route /gloss was not registered')
// 全局文献库(T21):库级数据在 runtime/dsh-paper/library.json,篇级标记在 <PDF目录>/analysis/<主名>.item.json。
for (const path of ['/library', '/metadata', '/item']) {
  if (!routes.has(`${API_BASE}${path}`)) throw new Error(`library route ${path} was not registered`)
}
// 一键翻译(D177,用户裁定):当前分类里还没译的块整批排队。它与单篇 /translate 是两条路 ——
// 少掉这条,中栏那个按钮按下去就是一个 404。客户端文案助手也要在导出面上。
if (!routes.has(`${API_BASE}/translate-batch`)) throw new Error('batch translate route /translate-batch was not registered')
if (typeof client.batchTranslateReport !== 'function') throw new Error('client batch translate report was not registered')
// 重排失败的翻译(D179):「需手动重试 N」下面那个按钮的入口。判据与 /translate-batch 同源
// (还差几块没译),只是范围收窄到挂着 failed 记录的论文 —— 少掉这条,那个数字永远只能看不能点。
if (!routes.has(`${API_BASE}/translate-retry`)) throw new Error('translate retry route /translate-retry was not registered')
// 导出(T23):离线单文件 HTML + 三种引用 + 笔记 Markdown,三个动作共用一条路由。
if (!routes.has(`${API_BASE}/export`)) throw new Error('export route /export was not registered')
// 右栏「解析」Tab(独立通路):只回写 PDF 旁的 md + images,不进文献库。六条路由缺一不可 ——
// 少任何一条,面板上不是按钮点了没反应,就是整块清单拿不到，或者**没有点火的那一下**
// (/parse-start:加进清单与开始花钱是两件事)。
for (const path of ['/parse-list', '/parse-add', '/parse-scan', '/parse-start', '/parse-remove', '/parse-retry']) {
  if (!routes.has(`${API_BASE}${path}`)) throw new Error(`parse tab route ${path} was not registered`)
}
// 两个右栏 tab(译文 / 解析)都必须注册类型;面板正文的 key 也要跟着出现。
const tabIds = tabs.filter(Boolean).map(tab => tab.id)
for (const id of ['dsh-paper', 'dsh-paper-parse']) {
  if (!tabIds.includes(id)) throw new Error(`sidebar tab type ${id} was not registered`)
}
for (const helper of ['parseItemText', 'parseItemDetail', 'parseProgressText', 'parseLimitsText', 'loadParseView']) {
  if (typeof client[helper] !== 'function') throw new Error(`parse tab helper ${helper} was not exported`)
}
const bundle = String(styles[0]?.textContent ?? '')
if (!bundle.includes('.paper-parse{') || !bundle.includes('.paper-parse-progress{') || !bundle.includes('.paper-parse-limits{')) {
  throw new Error('parse tab styles were not registered')
}
if (typeof client.scanReport !== 'function' || !bundle.includes('.paper-picks{') || !bundle.includes('.paper-risk{')) {
  throw new Error('client folder-scan entry (选择文件夹 + 大范围位置确认) was not registered')
}
// 鼠标滑动多选与批量动作条:区间/并集/文案纯函数 + 动作条与选中卡片的样式缺一不可。
for (const helper of ['rangeIds', 'unionIds', 'toggleId', 'visiblePicked', 'batchReport']) {
  if (typeof client[helper] !== 'function') throw new Error(`drag-select helper ${helper} was not exported`)
}
// 🔴 批量条搬家之后这里一度还盯着旧类名 `.paper-selection`：文献库搬进主栏（D111）时那条
// 侧栏批量条一起重写成了中栏工具条 `.paper-lib-batch`，类名没了、断言就恒假 —— 冒烟从这里
// 直接抛出，后面几条检查一条都跑不到。盯当前实现的那一格，才拦得住真的退化。
if (!bundle.includes('.paper-lib-batch{') || !bundle.includes('[data-picked="true"]')) {
  throw new Error('client drag-select batch bar (滑动多选 + 批量注入/取消注入/删除) was not registered')
}
  console.log(`smoke: PASS (${routes.size} exact routes incl. folder scan + MinerU key + translation controls + reader assets, state API ready, Paper_analysis tool registered, parallel parse workers + MinerU submit throttle, progress strip + sidebar search + folder-scan entry + drag-select batch bar + sidebar client registered, settings section = facade + 阅读/解析/翻译 three tabs + six config cards wired)`)
