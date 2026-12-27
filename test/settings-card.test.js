import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { createPrimitivesStub, createReactStub, keyedSlot, loadClient, mountPaperPanel } from './helpers.mjs'
import { tempRoot } from './helpers.mjs'

// 够长、可辨认的假 Key:渲染树里出现它一次,断言就能指出是哪个字段漏了打码。
const FULL_KEY = 'mineru-fake-key-0123456789abcdef'
const MASKED_KEY = 'mine********cdef'

/**
 * 宿主双:保留精确路由表,并把浏览器侧的 fetch 接到这张表上。
 *
 * 卡片自己的 api 对象走的是全局 fetch,所以这样接完之后,`保存` 一路穿过真实路由、真实
 * 落盘与真实打码,而不是对着一份手写的假响应断言。
 */
function bridgeHost(t, config) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const real = globalThis.fetch
  globalThis.fetch = async (url, options = {}) => {
    const { pathname, search } = new URL(String(url), 'http://127.0.0.1')
    const route = routes.get(pathname)
    if (route === undefined) throw new Error(`没有这条路由：${pathname}`)
    return route.fetch(new Request(`http://127.0.0.1${pathname}${search}`, {
      method: options.method ?? 'GET',
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.body === undefined ? {} : { body: options.body }),
    }))
  }
  t.after(() => { globalThis.fetch = real })
}

/** 设置面已从插件详情页搬到**设置页的左栏**（D190），与「飞书」「数据源」同级。
 *  这条把"用户能在设置里找到它"钉成注册表断言，而不是靠人肉点进插件详情页。 */
test('设置面注册在 settings.section，三分区：门面 + 三签标签栏 + 卡片归位（D190/m3）', t => {
  const root = tempRoot(t, 'dsh-paper-card-')
  bridgeHost(t, { runtimeDir: root, pickFolder: async () => '' })
  const React = createReactStub()
  const { client } = loadClient(React)
  const { cards } = mountPaperPanel(client, React)
  // 🔴 旧的 `plugins.bundle.config` 必须**一条都不剩**：宿主按 entryKey 精确匹配，
  // 用户要找的是设置页左栏那一行，而不是「内置插件 → 详情」里那张卡。
  const legacy = cards.filter(card => card.registration?.name === 'plugins.bundle.config')
  assert.equal(legacy.length, 0, '插件详情页那条注册应当已经拆掉')
  const sections = cards.filter(card => card.registration?.name === 'settings.section')
  assert.equal(sections.length, 1, '设置页只该有一行')
  assert.equal(typeof sections[0].component, 'function')
  assert.equal(sections[0].registration.order, 50, 'order 决定它排在数据源(47)与飞书(52)之间')

  const tree = renderConfig(React, sections[0].component)
  assert.equal(tree.props.className, 'paper-config')
  const top = tree.children.filter(Boolean)
  const page = configPage(tree)
  assert.equal(top[0].props.key, 'intro', '门面卡常驻页首')
  // 胶囊标签栏三签：圆角容器 role=tablist，每个签 role=tab、图标 + 文字、aria-selected。
  const tablist = configTabList(tree)
  assert.ok(tablist, '门面下面要有胶囊标签栏')
  const tabs = tablist.children.filter(Boolean)
  assert.equal(tabs.length, 3, '三签：阅读 / 解析 / 翻译')
  assert.deepEqual(tabs.map(tab => tab.props['data-tab']), ['reading', 'parse', 'translate'])
  for (const tab of tabs) {
    assert.equal(tab.props.role, 'tab')
    const kids = tab.children.filter(Boolean)
    assert.equal(kids[0].props['aria-hidden'], 'true', '每签要有图标')
    assert.equal(typeof kids[1].children[0], 'string', '每签要有文字')
  }
  assert.equal(tabs[0].props['aria-selected'], true, '默认选中「阅读」')
  assert.equal(tabs[1].props['aria-selected'], false)
  assert.equal(tabs[2].props['aria-selected'], false)
    // 阅读签：「PDF 阅读」组 + 「阅读器」（多页签）。两组都归阅读（用户裁定：阅读器的设置
    // 不该长在别的签里）。
    assert.ok(page.children.find(child => child?.props?.key === 'reader-scheme'), '阅读签要渲染 PDF 阅读组')
    const readerCard = page.children.find(child => child?.props?.key === 'reader')
    assert.ok(readerCard, '阅读签要渲染阅读器组')
    assert.equal(readerCard.props.section, 'reader', '阅读器卡自己挑「阅读器」那一组')
    assert.ok(page.children.find(child => child?.props?.key === 'storage-migration'), '阅读签要渲染存储迁移卡')
    // 解析签归解析设置、MinerU 与渲染环境；翻译签归翻译与术语表。
    const parseCards = configPage(switchConfigTab(React, sections[0].component, 'parse')).children.filter(Boolean).filter(child => child?.props?.api !== undefined)
    assert.deepEqual(parseCards.map(card => card.props.key), ['parse', 'mineru', 'renderer'], '解析签归解析设置、MinerU 与渲染环境')
    assert.equal(parseCards[0].props.section, 'parse', '解析卡自己挑「解析」那一组')
    const translateCards = configPage(switchConfigTab(React, sections[0].component, 'translate')).children.filter(Boolean).filter(child => child?.props?.api !== undefined)
    assert.deepEqual(translateCards.map(card => card.props.key), ['translate', 'glossary'], '翻译签归翻译与术语表')
    assert.equal(translateCards[0].props.section, 'translate', '翻译卡自己挑「翻译 / 范围 / 模型」三组')
    const allApis = [...parseCards, ...translateCards, readerCard].map(card => card.props.api)
    assert.equal(new Set(allApis).size, 6, '六张配置卡各有各的 api')
  // 🔴 `typeof a ?? typeof b` 是错的：`typeof undefined` 是字符串 'undefined'，不是空值，
  // `??` 永远取左边。要逐个查「至少有一个入口是函数」。
    for (const card of [...parseCards, ...translateCards, readerCard]) {
    assert.equal(typeof card.props.api, 'object', card.props.key + ' 要拿到自己的 api')
    const entrypoints = [card.props.api.status, card.props.api.load, card.props.api.save, card.props.api.upsert].filter(fn => typeof fn === 'function')
    assert.ok(entrypoints.length > 0, card.props.key + ' 的 api 至少要有一个入口')
  }
})

/** 渲染设置面（ConfigSections）整棵 div。 */
const renderConfig = (React, component) => React.render(component, {})
/** 取胶囊标签栏（role=tablist 且带 .paper-tabs 那一格）。 */
const configTabList = tree => tree.children.filter(Boolean).find(child => child?.props?.role === 'tablist' && String(child?.props?.className ?? '').includes('paper-tabs'))
/** 取标签栏里 data-tab 等于某值的那一个签。 */
const configTab = (tree, value) => configTabList(tree)?.children.filter(Boolean).find(button => button.props['data-tab'] === value)
/** 点某个签并重新渲染，返回切换后的树。 */
const switchConfigTab = (React, component, value) => {
  const tree = renderConfig(React, component)
  const button = configTab(tree, value)
  button.props.onClick()
  return renderConfig(React, component)
}
const configPage = tree => nodesOf(tree).find(child => String(child?.props?.className ?? '').split(' ').includes('paper-settings-rows'))
const nodesOf = tree => [tree, ...(Array.isArray(tree?.children) ? tree.children.flatMap(nodesOf) : [])].filter(node => node !== null && typeof node === 'object')

/** 从配置面里取某一段（MinerU / 翻译 / 术语表）。 */
const sectionOf = (tree, index) => tree.children.filter(Boolean)[index]

const MODEL_SELECTION_MODULE = '@deepseek-ai/dsh-client-ui-model-selection/client'
// 宿主模型选择器那一行的替身。真实组件在壳的模块表里，注册到 conversation.input.model 座位上；
// 这里只负责「被截获」这件事本身 —— 本插件要的是它注册的那个组件，不是它画出来的样子。
const hostModelSelect = function HostModelSelect() { return null }
const hostModelSelectionStub = {
  apply(ctx) {
    ctx.effect(() => ctx.locale.register('model', { zh: { 'field.model.title': '模型' }, en: { 'field.model.title': 'Model' } }))
    ctx.inject(['slots', 'modelDirectories'], scope => {
      scope.slots.inject('conversation.input.model', () => scope.slots.register({ name: 'conversation.input.model' }, hostModelSelect))
    })
  },
}
const PROVIDERS = [{
  id: 'ali-cloud',
  name: 'Ali Cloud',
  models: [
    { id: 'flash', name: 'DeepSeek-V4.1-Flash' },
    { id: 'local-mt', name: 'Hy MT3 7B', reasoning: { efforts: [{ id: 'off', name: '关闭' }, { id: 'high', name: '高' }], defaultEffort: 'off' } },
  ],
}]
// ModelPicker 只负责分派（返回宿主或主题选择器的元素），替身不展开嵌套组件 —— 所以要
// 走两级：先跑分派，再把它交给的那一个渲染出来。
const renderPicker = (React, client, props) => {
  const outer = React.render(client.ModelPicker, props)
  return React.render(outer.type, props)
}
const pickerProps = (patch = {}) => ({
  providers: PROVIDERS,
  failures: [],
  current: { provider: 'ali-cloud', model: 'local-mt', reasoningEffort: 'high' },
  status: 'ready',
  error: '',
  busy: false,
  onPick: async () => {},
  onReload: () => {},
  ...patch,
})

test('模型那一格借宿主的模型选择器：目录快照原样喂给它，选中经它回传', async () => {
  const React = createReactStub()
  const { client, required } = loadClient(React, createPrimitivesStub(), {}, { [MODEL_SELECTION_MODULE]: hostModelSelectionStub })
  // 这条依赖边是契约：壳的模块表里没有它，下面那条降级路就是唯一的路。
  assert.ok(required.includes(MODEL_SELECTION_MODULE), '客户端半要向壳的模块表要宿主的模型选择器：' + required.join(', '))

  const picked = []
  const tree = renderPicker(React, client, pickerProps({ onPick: async selection => { picked.push(selection) } }))
  assert.equal(tree.props.className, 'paper-model-picker paper-model-picker-native', '拿到宿主组件时用带框的那一版排版')
  const host = tree.children.filter(Boolean)[0]
  // 截获到的必须**就是**它注册的那个组件，而不是另找一个同名的东西。
  assert.equal(host.type, hostModelSelect, '要渲染宿主注册的那个组件本身')
  const snapshot = host.props.directory.getSnapshot()
  assert.deepEqual(snapshot.groups, PROVIDERS, 'provider / 模型 / 档位原样交出去，不在客户端再拼一份')
  assert.deepEqual(snapshot.failures, [])
  assert.equal(snapshot.current.model, 'local-mt')
  assert.equal(snapshot.current.reasoningEffort, 'high')
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.retainedEffort, undefined, '不编一档力度出来：模型没声明时触发器就不该显示它')
  assert.equal(host.props.locked, false)
  assert.equal(host.props.available, true)
  // 宿主的模型菜单靠这个 t 取文案；字典来自它自己的注册，缺键时显示键名（与宿主同一条降级口径）。
  assert.equal(host.props.t('field.model.title'), '模型')
  assert.equal(host.props.t('nope.key'), 'nope.key')

  const outcome = await host.props.select({ provider: 'ali-cloud', model: 'flash' })
  assert.deepEqual(outcome, { ok: true, value: undefined })
  assert.deepEqual(picked, [{ provider: 'ali-cloud', model: 'flash' }])
  assert.equal(host.props.directory.getSnapshot().current.model, 'flash', '成功后触发器落在新值上')
  assert.equal(host.props.directory.getSnapshot().pending, null)

  // 保存失败要回滚成宿主要的那种结果，而不是让触发器停在新值上装作成功。
  const failing = renderPicker(React, client, pickerProps({ onPick: async () => { throw new Error('保存失败') } }))
  const failed = await failing.children.filter(Boolean)[0].props.select({ provider: 'ali-cloud', model: 'flash' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.message, '保存失败')

  // 读失败时把原因交出去（宿主的菜单里有重试行），不是画一个空列表。
  const broken = renderPicker(React, client, pickerProps({ status: 'error', error: '目录读取失败' }))
  assert.equal(broken.children.filter(Boolean)[0].props.directory.getSnapshot().error, '目录读取失败')
})

test('装了 dsh-claude-style 就让它的模型与思考强度控件接管', () => {
  const React = createReactStub()
  const mounted = []
  const controls = {
    has: id => id === 'model-picker',
    mount: (id, options) => { mounted.push({ id, options }); return () => {} },
  }
  const { client } = loadClient(React, createPrimitivesStub(), { __DSH_CLAUDE_STYLE_CONTROLS__: controls })
  const tree = renderPicker(React, client, pickerProps())
  // 接管时不再套我们自己那层框：它是两个自带样式的 chip。
  assert.equal(tree.props.className, 'paper-model-picker paper-model-picker-claude')

  // 替身不跑 effect，所以挂载契约直接验：参数就是它对外 API 认的那三个。
  const slot = {}
  const stop = client.mountClaudeModelPicker(controls, {
    slot, disabled: true, directory: { store: {}, load() {}, select() {} },
  })
  assert.deepEqual(mounted.map(item => item.id), ['model-picker'])
  assert.equal(mounted[0].options.slot, slot)
  assert.equal(mounted[0].options.disabled, true)
  assert.equal(typeof mounted[0].options.directory.select, 'function')
  assert.equal(typeof stop, 'function')

  // 没有这个插件（或它的版本里没有这一档）时不抛、不挂，交给下面两档。
  assert.equal(client.mountClaudeModelPicker(undefined, {}), undefined)
  assert.equal(client.mountClaudeModelPicker({ has: () => false, mount: () => { throw new Error('不该挂载') } }, {}), undefined)
  assert.equal(client.mountClaudeModelPicker({ has: () => true }, {}), undefined, '只有 has 没有 mount 也不能挂')
})

test('没装 claude-style、但有宿主选择器时用宿主那一档', () => {
  const React = createReactStub()
  const { client } = loadClient(React, createPrimitivesStub(), {}, { [MODEL_SELECTION_MODULE]: hostModelSelectionStub })
  const tree = renderPicker(React, client, pickerProps())
  assert.equal(tree.props.className, 'paper-model-picker paper-model-picker-native')
})

test('宿主缺少声明的选择器注册时明确报错', () => {
  assert.throws(() => loadClient(createReactStub(), createPrimitivesStub(), {}, {
    [MODEL_SELECTION_MODULE]: { apply() {} },
  }), /model selector missing/)
})

test('没声明档位的模型不显示推理强度那一格', () => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const tree = renderPicker(React, client, pickerProps({
    current: { provider: 'ali-cloud', model: 'flash' },
    providers: [{ id: 'ali-cloud', name: 'Ali Cloud', models: [{ id: 'flash', name: 'DeepSeek-V4.1-Flash' }] }],
  }))
  assert.doesNotMatch(JSON.stringify(tree), /翻译推理强度/)
})
test('translateApi 拆掉路由信封:给卡片的是设置对象本身', async t => {
  const root = tempRoot(t, 'dsh-paper-settings-')
  bridgeHost(t, { runtimeDir: root, pickFolder: async () => '' })
  const React = createReactStub()
  const { client } = loadClient(React)
  const { cards } = mountPaperPanel(client, React)
  const section = cards.filter(card => card.registration?.name === 'settings.section')[0]
  const translateApi = configPage(switchConfigTab(React, section.component, 'translate')).children.find(card => card.props.key === 'translate').props.api

  // 🔴 卡片直接读 `loaded.translationAuto` / `loaded.translationScope`。
  // `/settings` 的 GET 与 POST 都回 `{ settings }`；把这个信封原样交给卡片，
  // 两个字段都读成 undefined，表现就是用户实测报的：
  //   「解析完成后自动翻译」恒空（默认本来是 true）、**点「整篇」没反应**（保存后弹回「前 N 页」）。
  const loaded = await translateApi.load()
  assert.equal(loaded.settings, undefined, '信封不得交给卡片')
  assert.equal(loaded.translationAuto, true, '默认开自动翻译')
  assert.equal(loaded.translationScope, 'pages')
  assert.equal(loaded.translationPages, 20)
  // D136：并发翻译数默认 4（用户裁定）。
  assert.equal(loaded.translateConcurrency, 4)

  // D138：输出协议默认 JSON 数组；切成 lines 后真的落盘（专用翻译模型要用这一档）。
  assert.equal(loaded.translationProtocol, 'json')
  // D140：目标语言默认简体中文。
  assert.equal(loaded.translationLanguage, 'zh')
  assert.equal(loaded.parseLanguage, 'ch')
  assert.equal(loaded.parseOcr, false)
  const parsing = await translateApi.save({ parseLanguage: 'en', parseOcr: true })
  assert.equal(parsing.parseLanguage, 'en')
  assert.equal((await translateApi.load()).parseOcr, true)
  await assert.rejects(translateApi.save({ parseLanguage: 'not a language' }), /语言/)
  await assert.rejects(translateApi.save({ parseOcr: 'true' }), /布尔/)

  // 保存同样回**更新后**的设置对象，而不是信封 —— 卡片拿它 setSettings 覆盖本地。
  const saved = await translateApi.save({ translationScope: 'all' })
  assert.equal(saved.settings, undefined)
  assert.equal(saved.translationScope, 'all', '保存后回的必须是新值')
  assert.equal((await translateApi.load()).translationScope, 'all', '真的落盘了')
})
test('the card posts the key and renders back only the masked value', async t => {
  const root = tempRoot(t, 'dsh-paper-card-render-')
  bridgeHost(t, { runtimeDir: root, pickFolder: async () => '' })
  const React = createReactStub()
  const { client } = loadClient(React)
  const { cards } = mountPaperPanel(client, React)
  const section = cards.filter(item => item.registration?.name === 'settings.section')[0]
  // 替身不展开嵌套组件（`h()` 只造元素、不调用函数组件），所以先看合并面把四段接对了，
  // 再单独把 MinerU 那一段渲染出来跑真实的 Key 写入链路。
  // 解析签里才有 MinerU 卡；先切到解析签再取（门面卡与标签栏不含 api）。
  const shell = switchConfigTab(React, section.component, 'parse')
  assert.equal(shell.props.className, 'paper-config')
  const sections = configPage(shell).children.filter(Boolean)
  const mineru = sections.find(part => part.props.key === 'mineru')
  assert.ok(mineru, '解析签要有 MinerU 卡')
  const api = mineru.props.api
  const render = () => React.render(mineru.type, { view: 'page', api })

  const empty = render()
  assert.equal(empty.type, 'form')
  assert.equal(empty.props.className, 'paper-mineru')
  // 壳照订阅插件的账号卡：卡头一行（标题 · 状态徽标 · 清除），下面一行打码 Key，
  // 替换输入框与保存留在卡外。
  const [card, edit] = empty.children.filter(Boolean)
  assert.equal(card.props.className, 'paper-key-card')
  const [head, masked] = card.children.filter(Boolean)
  const [title, clearButton] = head.children.filter(Boolean)
  assert.equal(title.children[0], 'MinerU API Key')
  const badge = title.children.filter(Boolean).find(child => child?.props?.className === 'paper-key-badge')
  assert.ok(badge, '卡头要有一个状态徽标')
  // 状态还没到手时不能先自称「未配置」：徽标显示读取中，打码行留空。
  assert.equal(badge.children[0], '读取中')
  assert.equal(masked.children[0], '')
  assert.equal(clearButton.children[0], '清除')
  const [input, saveButton] = edit.children.filter(Boolean)
  assert.equal(edit.props.className, 'paper-key-edit')
  assert.equal(input.type, 'input')
  assert.equal(input.props.type, 'password', '输入框必须是密码型,不能明文显示已录入的 Key')
  assert.equal(typeof input.props.onChange, 'function')
  assert.equal(saveButton.children[0], '保存')

  // 输入并保存:走的是卡片自己的 api → 真实路由 → 真实文件。
  input.props.onChange({ target: { value: FULL_KEY } })
  await render().props.onSubmit({ preventDefault() {} })

  const saved = render()
  const [savedCard, savedEdit] = saved.children.filter(Boolean)
  const [savedHead, savedMasked] = savedCard.children.filter(Boolean)
  const savedBadge = savedHead.children.filter(Boolean)[0].children.filter(Boolean).find(child => child?.props?.className === 'paper-key-badge')
  assert.equal(savedBadge.children[0], '已配置')
  assert.equal(savedMasked.children[0], MASKED_KEY)
  assert.equal(savedEdit.children.filter(Boolean)[0].props.value, '', '保存后输入框要清空,本地不留明文')
  assert.ok(!JSON.stringify(saved).includes(FULL_KEY), '渲染树里不得出现完整 Key')

  // 清除：回到未配置。
  await savedHead.children.filter(Boolean)[1].props.onClick()
  const cleared = render()
  const [clearedCard] = cleared.children.filter(Boolean)
  const [clearedHead, clearedMasked] = clearedCard.children.filter(Boolean)
  const clearedBadge = clearedHead.children.filter(Boolean)[0].children.filter(Boolean).find(child => child?.props?.className === 'paper-key-badge')
  assert.equal(clearedBadge.children[0], '未配置')
  assert.equal(clearedMasked.children[0], '还没有录入 Key')
  assert.ok(!JSON.stringify(cleared).includes(FULL_KEY))
})

/** 「PDF 阅读」三档设置的纯函数：localStorage 读写与非法值夹回（m3）。 */
test('「PDF 阅读」三档设置：localStorage 读写与非法值夹回', () => {
  const store = new Map()
  const previous = globalThis.localStorage
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  }
  try {
    const React = createReactStub()
    const { client } = loadClient(React)
    const defaults = { light: { paper: false, sheet: 'cotton' }, auto: { paper: false, sheet: 'cotton' }, dark: { paper: false, sheet: 'cotton' } }
    // 空存储：三档都回默认（纸色关、棉纸）。
    assert.deepEqual(client.readReaderScheme(), defaults)
    // 写入：读回来一致，且落的是同一把钥匙。
    const saved = { light: { paper: true, sheet: 'night' }, auto: { paper: false, sheet: 'linen' }, dark: { paper: true, sheet: 'parchment' } }
    client.writeReaderScheme(saved)
    assert.deepEqual(client.readReaderScheme(), saved)
    assert.equal(store.get('dsh-paper:reader-scheme'), JSON.stringify(saved))
    // 非法值夹回默认：paper 不是布尔、sheet 不是已知纸样、缺档。
    store.set('dsh-paper:reader-scheme', JSON.stringify({ light: { paper: 'yes', sheet: '不存在' }, auto: 'not-an-object' }))
    assert.deepEqual(client.readReaderScheme(), defaults)
    // 整键损坏 → 整份回默认。
    store.set('dsh-paper:reader-scheme', 'not json')
    assert.deepEqual(client.readReaderScheme(), defaults)
    // 部分合法：合法值保留，非法值夹回。
    store.set('dsh-paper:reader-scheme', JSON.stringify({ light: { paper: true, sheet: 'laid' }, auto: { paper: false, sheet: 42 }, dark: null }))
    assert.deepEqual(client.readReaderScheme(), { light: { paper: true, sheet: 'laid' }, auto: { paper: false, sheet: 'cotton' }, dark: { paper: false, sheet: 'cotton' } })
  } finally {
    if (previous === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previous
  }
})
/** 当前明暗档：没写过或非法值夹回 auto（跟随宿主），不夹回 light。 */
test('「PDF 阅读」当前档：空存储与非法值都回 auto', () => {
  const store = new Map()
  const previous = globalThis.localStorage
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  }
  try {
    const React = createReactStub()
    const { client } = loadClient(React)
    // 空存储：没写过当前档 → 跟随宿主，而不是钉成浅色。
    assert.equal(client.readReaderSchemeActive(), 'auto')
    // 写入：读回来一致，且落的是同一把钥匙。
    client.writeReaderSchemeActive('dark')
    assert.equal(client.readReaderSchemeActive(), 'dark')
    assert.equal(store.get('dsh-paper:reader-scheme-active'), JSON.stringify({ scheme: 'dark' }))
    // 非法值夹回 auto：未知档、整键损坏都一样。
    store.set('dsh-paper:reader-scheme-active', JSON.stringify({ scheme: 'neon' }))
    assert.equal(client.readReaderSchemeActive(), 'auto')
    store.set('dsh-paper:reader-scheme-active', 'not json')
    assert.equal(client.readReaderSchemeActive(), 'auto')
  } finally {
    if (previous === undefined) delete globalThis.localStorage
    else globalThis.localStorage = previous
  }
})

/** 「PDF 阅读」组：明暗三档 + 六张纸色卡（纸底色块 + 中文名）+ 纸色开关的置灰（m3）。 */
test('「PDF 阅读」组：六张纸色卡与纸色开关', t => {
  const root = tempRoot(t, 'dsh-paper-scheme-')
  bridgeHost(t, { runtimeDir: root, pickFolder: async () => '' })
  const React = createReactStub()
  const { client } = loadClient(React)
  const { cards } = mountPaperPanel(client, React)
  const section = cards.filter(card => card.registration?.name === 'settings.section')[0]
  const paneNode = configPage(React.render(section.component, {})).children.find(child => child?.props?.key === 'reader-scheme')
  const Card = paneNode.type
  const renderCard = () => React.render(Card, {})
  const cardChildren = () => renderCard().children.filter(Boolean)

  // 明暗三档分段控件：浅色 / 跟随 / 深色。
  const seg = nodesOf(renderCard()).find(child => child?.props?.role === 'tablist' && String(child?.props?.className ?? '').includes('paper-seg'))
  assert.ok(seg, '要有明暗三档分段控件')
  assert.deepEqual(seg.children.filter(Boolean).map(btn => btn.children[0]), ['浅色', '跟随', '深色'])

  // 六张纸色卡：纸底色块 + 中文名，纸色默认关 → 全部置灰。
  const grid = nodesOf(renderCard()).find(child => child?.props?.role === 'radiogroup')
  assert.ok(grid, '要有纸样网格')
  const swatches = grid.children.filter(Boolean)
  assert.equal(swatches.length, 6, '六张纸色卡')
  assert.deepEqual(swatches.map(s => s.props['data-sheet']), ['cotton', 'laid', 'linen', 'onionskin', 'parchment', 'night'])
  assert.deepEqual(swatches.map(s => s.props['data-disabled']), Array(6).fill('true'), '纸色关时六张卡全置灰')
  for (const s of swatches) {
    assert.equal(s.props.disabled, true)
    assert.ok(s.children.filter(Boolean).some(c => c.props?.className === 'paper-sheet-swatch'), '每卡有纸底色块')
    assert.equal(typeof s.children.filter(Boolean).find(c => c.props?.className === 'paper-sheet-swatch').props.ref, 'function', '每卡纸底色块要接上纸纹小样的宿主 ref')
    assert.ok(s.children.filter(Boolean).some(c => c.props?.className === 'paper-sheet-name'), '每卡有中文名')
  }
  // 纸底色块颜色取自嵌入的 PAPER_SHEETS（原生外观），中文名一一对应。
  assert.deepEqual(swatches.map(s => s.children.filter(Boolean).find(c => c.props?.className === 'paper-sheet-name').children[0]), ['棉浆纸', '帘纹纸', '亚麻纸', '葱皮纸', '羊皮纸', '夜纸'])
  assert.deepEqual(swatches.map(s => s.children.filter(Boolean).find(c => c.props?.className === 'paper-sheet-swatch').props.style.background), ['#eee6d5', '#f1e9d6', '#ebe5d8', '#f2f1ea', '#efdfbd', '#1d1a20'])

  // 打开纸色开关 → 六张卡不再置灰；选一张（羊皮纸）落盘并标记选中。
  // 纸色开关照抄 claude-style 的 settings-switch：role=switch 的按钮 + 一个滑块。
  const switchRow = cardChildren().find(child => String(child?.props?.className ?? '').includes('paper-switch-row'))
  const sw = nodesOf(switchRow).find(child => child?.props?.role === 'switch')
  assert.equal(sw.props['aria-checked'], 'false', '纸色默认关')
  assert.equal(sw.children.filter(Boolean)[0].props?.className, 'paper-switch-knob', '开关里是那个滑块')
  sw.props.onClick()
  const onGrid = nodesOf(renderCard()).find(child => child?.props?.role === 'radiogroup')
  assert.deepEqual(onGrid.children.filter(Boolean).map(s => s.props['data-disabled']), Array(6).fill('false'), '开纸色后不再置灰')
  onGrid.children.filter(Boolean).find(s => s.props['data-sheet'] === 'parchment').props.onClick()
  const afterGrid = nodesOf(renderCard()).find(child => child?.props?.role === 'radiogroup')
  assert.equal(afterGrid.children.filter(Boolean).find(s => s.props['data-sheet'] === 'parchment').props['data-selected'], 'true', '选中的纸样要标记')
  assert.equal(afterGrid.children.filter(Boolean).find(s => s.props['data-sheet'] === 'cotton').props['data-selected'], 'false')
})
// bundle 是纯文本下发的,没有"渲染出来看一眼"的中间层:直接对源码断言是这里唯一能把
// 卡片样式与文案的删除钉住的手段。域名 + 类名 + 文案三层都查,漏删任何一层都会红。
test('the client bundle carries no summary-cleanup styles or copy', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /dsh-paper-cleanup/)
  assert.doesNotMatch(source, /summary[-_]?cleanup/i)
  assert.doesNotMatch(source, /总结/)
})

test('设置页切签：走 Claude Style 同款的进入/离开层与方向', () => {
  const React = createReactStub()
  const { client } = loadClient(React)
  const { cards } = mountPaperPanel(client, React)
  const section = cards.find(card => card.registration?.name === 'settings.section')
  const first = renderConfig(React, section.component)
  assert.equal(configPage(first).props['data-page-enter'], undefined, '首屏不播过场')
  configTab(first, 'parse').props.onClick()
  const second = renderConfig(React, section.component)
  assert.equal(configPage(second).props['data-page-enter'], 'forward')
  assert.equal(configPage(second).props.key, 'parse')
  const leaving = nodesOf(second).find(node => String(node?.props?.className ?? '').includes('paper-settings-leaving'))
  assert.ok(leaving, '旧签要被留在纸面上播退场')
  assert.equal(leaving.props['data-page-leave'], 'forward')
  configTab(second, 'reading').props.onClick()
  const back = renderConfig(React, section.component)
  assert.equal(configPage(back).props['data-page-enter'], 'back')
})


test('文档语言是下拉选择：选项是 MinerU 语言代码，未手选时默认跟随 DSH 界面语言', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  assert.ok(client.inject.includes('locale'), '客户端要声明 locale 服务才能读 DSH 界面语言')
  assert.equal(client.documentLanguageForDshLocale('zh'), 'ch')
  assert.equal(client.documentLanguageForDshLocale('zh-CN'), 'ch')
  assert.equal(client.documentLanguageForDshLocale('zh-TW'), 'chinese_cht')
  assert.equal(client.documentLanguageForDshLocale('zh-Hant'), 'chinese_cht')
  assert.equal(client.documentLanguageForDshLocale('en'), 'en')
  assert.equal(client.documentLanguageForDshLocale('en-US'), 'en')
  assert.equal(client.documentLanguageForDshLocale('ja'), 'japan')
  assert.equal(client.documentLanguageForDshLocale('fr'), 'latin')
  assert.equal(client.documentLanguageForDshLocale('ru'), 'east_slavic')
  assert.equal(client.documentLanguageForDshLocale('not-a-locale'), 'ch')
  const options = client.DOCUMENT_LANGUAGE_OPTIONS
  assert.equal(options.find(option => option.value === 'ch').label, '中文（中英混排）')
  assert.equal(options.find(option => option.value === 'en').label, '英文')
  assert.ok(options.some(option => option.value === 'japan'))
  assert.ok(options.some(option => option.value === 'latin'))
  assert.ok(options.some(option => option.value === 'chinese_cht'))

  const root = tempRoot(t, 'dsh-paper-settings-language-')
  bridgeHost(t, { runtimeDir: root, pickFolder: async () => '' })
  const React2 = createReactStub()
  const loaded = loadClient(React2)
  const { cards } = mountPaperPanel(loaded.client, React2)
  const section = cards.filter(card => card.registration?.name === 'settings.section')[0]
  const parse = configPage(switchConfigTab(React2, section.component, 'parse')).children.find(card => card.props.key === 'parse')
  assert.doesNotThrow(() => React2.render(parse.type, parse.props), 'SettingsCard 在工厂作用域，不能引用 apply 闭包里的 ctx')
  const loadedSettings = await parse.props.api.load()
  assert.equal(loadedSettings.parseLanguageChosen, false, '新安装的文档语言是未手选，交给 DSH 界面语言取默认')
  assert.equal((await parse.props.api.save({ parseLanguage: 'en', parseLanguageChosen: true })).parseLanguageChosen, true)
  await assert.rejects(parse.props.api.save({ parseLanguageChosen: 'true' }), /布尔/)
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(source.includes("pickSelect('解析文档语言', documentLanguage"), '文档语言要用与目标语言同款的下拉')
  assert.ok(source.includes('maxVisibleRows: 8'), '文档语言的宿主 Menu 下拉要用内置 maxVisibleRows 限高滚动')
  assert.ok(source.includes("{ className: 'paper-translate-language', disabled: busy, maxVisibleRows: 6, align: 'end' }"),
    '目标语言 11 项不限高会触发 Menu 的窗口回退盖住输入框，必须限高并右对齐')
  assert.ok(!source.includes("placeholder: 'ch（中英）、en、japan、latin'"), '旧的自由文本输入占位文案要消失')
})

test('设置页截图收尾：四段说明小字删掉，arXiv 源码开关补「解析」二字', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  for (const text of [
    '对之后的解析生效。普通文本 PDF 保持关闭；扫描件或文字层损坏时开启。公式和表格识别始终开启。',
    '源码是作者写的原文，公式与表格比 OCR 准。只在 arXiv 来源生效；源码包拿不到或不完整时自动整篇退回 MinerU，与未开启时完全一致。',
    '开着时每篇论文在右栏有自己的页签，重复打开同一篇切回它；关掉则所有论文共用一个页签。',
    '给正文铺上当前纸张的底色与纹理；纸色关闭时正文仍按深浅主题渲染。',
  ]) assert.ok(!source.includes(text), '说明小字应删除：' + text)
  assert.ok(source.includes("'arXiv 论文优先用作者源码解析'"), 'arXiv 源码开关标题要补「解析」二字')
})

test('术语表单框逐行录入：冒号自动识别、4 行限高，映射用 dsh-search 同款 SVG 箭头', async t => {
  const React = createReactStub()
  const { client } = loadClient(React)
  assert.equal(client.GLOSSARY_INPUT_ROWS, 4)
  assert.deepEqual(client.parseGlossaryLines(' attention: 注意力 \n\nmemory：记忆\nratio: a:b '), {
    entries: [{ source: 'attention', target: '注意力' }, { source: 'memory', target: '记忆' }, { source: 'ratio', target: 'a:b' }], invalid: [],
  })
  assert.deepEqual(client.parseGlossaryLines('good: ok\nbad line\n: x\nfoo:').invalid, [2, 3, 4])

  const root = tempRoot(t, 'dsh-paper-glossary-ui-')
  bridgeHost(t, { runtimeDir: root, pickFolder: async () => '' })
  const React2 = createReactStub()
  const loaded = loadClient(React2)
  const { cards } = mountPaperPanel(loaded.client, React2)
  const section = cards.find(card => card.registration?.name === 'settings.section')
  const glossary = configPage(switchConfigTab(React2, section.component, 'translate')).children.find(card => card.props.key === 'glossary')
  const render = () => React2.render(glossary.type, glossary.props)
  const byClass = (tree, name) => nodesOf(tree).filter(node => String(node?.props?.className ?? '').split(' ').includes(name))
  let tree = render()
  const textarea = byClass(tree, 'paper-glossary-input')[0]
  assert.equal(textarea.type, 'textarea', '两个单行输入要收成一个多行输入框')
  assert.equal(textarea.props.rows, 4, '默认最多同时看 4 行')
  assert.equal(textarea.props.style['--paper-glossary-rows'], 4)
  assert.ok(textarea.props.placeholder.includes('原词: 指定译法'))
  assert.equal(nodesOf(tree).filter(node => node.type === 'input').length, 0, '旧的原词 / 译法两个 input 不再出现')
  const compose = byClass(tree, 'paper-glossary-compose')[0]
  assert.ok(compose, '输入框要有自己的输入区容器')
  const add = byClass(tree, 'paper-glossary-add')[0]
  assert.equal(add.type, 'button')
  assert.equal(add.props.type, 'submit')
  assert.equal(add.children.join(''), '添加')
  assert.equal(add.props.disabled, true)
  assert.equal(compose.children.length, 2, '输入区由输入框与下方工具行两段组成')
  assert.ok(byClass(compose.children[1], 'paper-glossary-add').includes(add), '添加按钮放在输入框下方的工具行里，不浮在框内')
  assert.ok(byClass(tree, 'paper-glossary-hint')[0], '工具行左侧给出格式提示')
  textarea.props.onChange({ target: { value: 'attention: 注意力\nmemory：记忆' } })
  tree = render()
  assert.equal(byClass(tree, 'paper-glossary-add')[0].props.disabled, false)
  nodesOf(tree).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  let entries = []
  for (let attempt = 0; attempt < 100; attempt += 1) {
    entries = (await glossary.props.api.load()).entries
    if (entries.length === 2) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.deepEqual(entries.map(entry => [entry.source, entry.target]), [['attention', '注意力'], ['memory', '记忆']])
  for (let attempt = 0; attempt < 100 && byClass(render(), 'paper-glossary-input')[0].props.value !== ''; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  tree = render()
  assert.equal(byClass(tree, 'paper-glossary-input')[0].props.value, '', '保存成功后清空草稿')
  assert.ok(JSON.stringify(tree).includes('已保存 2 条'))
  const rows = byClass(tree, 'paper-glossary-row')
  assert.equal(rows.length, 2)
  assert.deepEqual(byClass(rows[0], 'paper-glossary-term').map(node => node.children[0]), ['attention', '注意力'])
  const arrow = byClass(rows[0], 'paper-glossary-arrow')[0]
  assert.equal(arrow.props['aria-hidden'], 'true')
  const svg = arrow.children[0]
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.viewBox, '0 0 16 16')
  assert.equal(svg.props.width, 14)
  assert.equal(svg.props.height, 14)
  assert.equal(svg.props.stroke, 'currentColor')
  assert.equal(svg.props.strokeWidth, 1.5)
  assert.equal(svg.children[0].props.d, 'M6 4l4 4-4 4')
  assert.ok(!JSON.stringify(rows[0]).includes('→'), '映射不再用文本箭头')
  byClass(tree, 'paper-glossary-input')[0].props.onChange({ target: { value: 'good: ok\nbad line' } })
  tree = render()
  nodesOf(tree).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  tree = render()
  assert.match(byClass(tree, 'paper-error')[0].children[0], /第 2 行无法识别/)
  assert.equal((await glossary.props.api.load()).entries.length, 2, '有无法识别的行时整批不写')
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(!source.includes('.paper-glossary-add{position:absolute'), '添加按钮不再绝对定位浮在输入框里')
  assert.ok(source.includes('height:calc(var(--paper-glossary-rows,4) * 20px + 22px)'), '输入框按 4 行紧凑限高')
  assert.ok(source.includes('overflow-y:auto'), '超过行数在框内滚动')
  assert.ok(!source.includes('添加 / 更新'), '旧按钮文案退场')
  assert.ok(source.includes('.paper-config .paper-glossary-compose{margin-top:12px}'), '输入框和上面的状态行要留空')
  assert.ok(source.includes(".paper-config .paper-model-row .paper-settings-inline{flex:1 1 auto;justify-content:flex-end;min-width:0}"), '模型选择器要在同一行靠右')
  assert.ok(source.includes("settingsRow('model', '模型选择', h(ModelPicker, {"), '模型标题改为模型选择并与选择器同一行')
  assert.ok(!source.includes("key: 'scope' }, '范围'"), '翻译范围上面的范围小标题要移除')
  assert.ok(source.includes("className: 'paper-mineru-title paper-settings-row-title' }, '翻译术语表'"), '翻译术语表字号颜色要和并发与输出一致')
  assert.ok(source.includes('.paper-config .paper-key-edit{margin-top:8px}'), 'MinerU Key 替换输入框要和上方卡片空一行')
})

test('术语表满 200 条时支持搜索、首字母筛选、分组吸顶标题与紧凑列表', async t => {
  const React3 = createReactStub()
  const loaded = loadClient(React3)
  const client = loaded.client
  const letters = ['a', 'b', 'c', 'd', 'm', 'z']
  const many = []
  for (const l of letters) for (let i = 0; i < 30; i++) many.push({ source: `${l}word${i}`, target: `${l} 译法 ${i}` })
  for (let i = 0; i < 20; i++) many.push({ source: `词-${i}`, target: `中文词 ${i}` })
  many.find(row => row.source === 'mword7').source = 'memory'
  many.push(many.splice(many.findIndex(r => r.source === 'memory'), 1)[0])
  many.push(many.splice(many.length - 1, 1)[0]) // keep length 200
  many.length = 200

  const orgAll = client.organizeGlossaryEntries(many)
  assert.equal(orgAll.total, 200)
  assert.equal(orgAll.matched, 200)
  assert.deepEqual(orgAll.letters, ['A', 'B', 'C', 'D', 'M', 'Z', '#'], '英文字母按 A–Z 归组，非字母开头排在末尾 # 组')
  const orgM = client.organizeGlossaryEntries(many, '', 'm')
  assert.equal(orgM.matched, 30)
  assert.deepEqual(orgM.groups.map(g => g.letter), ['M'])
  const orgMem = client.organizeGlossaryEntries(many, 'memory')
  assert.ok(orgMem.matched >= 1)
  assert.equal(client.organizeGlossaryEntries(many, '中文词 3').matched, 1, '按译法子串也能搜到')

  let current = { entries: many, limit: 200 }
  const api = { load: async () => current, upsert: async () => current, remove: async () => current }
  const { cards } = mountPaperPanel(client, React3)
  const section = cards.find(card => card.registration?.name === 'settings.section')
  const glossary = configPage(switchConfigTab(React3, section.component, 'translate')).children.find(card => card.props.key === 'glossary')
  const render = () => React3.render(glossary.type, { ...glossary.props, api })
  const byClass = (tree, name) => nodesOf(tree).filter(node => String(node?.props?.className ?? '').split(' ').includes(name))

  byClass(render(), 'paper-glossary-input')[0].props.onChange({ target: { value: 'tmp: 临时' } })
  nodesOf(render()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  for (let i = 0; i < 50 && byClass(render(), 'paper-glossary-row').length !== 200; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    render()
  }
  assert.equal(byClass(render(), 'paper-glossary-row').length, 200, '200 条全部在分组列表中可达')
  assert.ok(byClass(render(), 'paper-glossary-group').length >= 6, '多字母分组标题存在')
  assert.ok(byClass(render(), 'paper-glossary-letter').length >= 6, '首字母筛选胶囊存在')

  byClass(render(), 'paper-glossary-search')[0].props.onChange({ target: { value: 'memory' } })
  render()
  assert.equal(byClass(render(), 'paper-glossary-row').length, 1, '搜索 memory 后只剩这一条')
  assert.ok(String(byClass(render(), 'paper-glossary-count')[0].children[0]).includes('匹配'), '计数文案提示匹配结果')
  byClass(render(), 'paper-glossary-search')[0].props.onChange({ target: { value: '' } })
  const mLetter = byClass(render(), 'paper-glossary-letter').find(node => node.children[0] === 'M')
  mLetter.props.onClick()
  assert.equal(byClass(render(), 'paper-glossary-row').length, 30, '点 M 字母胶囊后只显示 M 组 30 条')

  // 收尾把模块级缓存还原为空，避免影响同文件后续用例。
  current = { entries: [], limit: 200 }
  byClass(render(), 'paper-glossary-input')[0].props.onChange({ target: { value: 'tmp: 临时' } })
  nodesOf(render()).find(node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  for (let i = 0; i < 50 && byClass(render(), 'paper-glossary-row').length !== 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    render()
  }
})
