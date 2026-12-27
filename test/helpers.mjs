/**
 * Shared fixtures for the dsh-paper host/client suites.
 *
 * Every suite here drives real code against a throwaway directory on disk, so the
 * helpers exist to make one thing cheap and one thing hard to get wrong: a temp
 * tree that is always removed again, and the on-disk layout of an already
 * published parse result.
 */
import { spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { access, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import { join, sep } from 'node:path'

import { hashFile } from '../lib/documents.js'
import { DEFAULT_OUTLINE_BUDGET_BYTES, outlineFileText, outlineInputRevision } from '../lib/outline.js'
import { PaperRepository } from '../lib/storage.js'
import { PaperResolver } from '../lib/resolver.js'

/**
 * 盘上一份**当前格式、当前输入**的章节树：版本头 + 输入身份 + 正文。
 *
 * 夹具必须按当前格式写：读端拿不到版本头就会认为这份是旧算法的产物，按 Markdown 重建 ——
 * 于是「夹具里写死的目录」与「读端交回来的目录」不再相等，而这跟被断言的代码毫无关系。
 *
 * 🔴 输入身份（`rev`）也得补上，否则读端只剩「目录不早于输入」这条判据，而 NTFS 的 mtime
 * 精度只有十几毫秒：紧挨着写出来的 Markdown、块列表与目录会拿到同一个时间戳，「谁更新」
 * 在测试里根本不成立，同一份夹具会因为调度顺序时红时绿。
 *
 * @param {string} text 目录正文。
 * @param {{markdownPath?: string, contentPath?: string}} [inputs] 目录依赖的输入落点。
 * @returns {Promise<string>} 落盘内容。
 */
export async function publishedOutline(text, { markdownPath, contentPath } = {}) {
  const markdownInfo = markdownPath === undefined ? null : await stat(markdownPath).catch(() => null)
  const contentInfo = contentPath === undefined ? null : await stat(contentPath).catch(() => null)
  return outlineFileText({ text }, DEFAULT_OUTLINE_BUDGET_BYTES, outlineInputRevision(markdownInfo, contentInfo))
}

/** 盘上章节树文件的**正文**（去掉版本头），断言目录内容时用它。 */
export async function outlineBodyOf(path) {
  const raw = await readFileSync(path, 'utf8')
  return raw.replace(/^<!-- dsh-paper:outline v\d+ bytes=\d+(?: rev=[0-9a-f]+)? -->\n/, '')
}

/**
 * Windows Defender/indexers briefly hold handles on a fresh tree, so removal retries.
 *
 * 导出它是为了让**自己建临时目录**的测试套件复用同一组参数：tex-fetch / tex-figures /
 * documents 三个文件原来写的是不带 maxRetries 的 rm，句柄被占时清理抛错、整个文件被
 * 判失败，而闸门看到的只是「测试失败」——一次纯粹的句柄抖动就这样挡住了发布。
 * 加一个目录的实现不该顺手把这个坑重新踩一遍。
 */
export const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

// Windows runners can expose TEMP through a junction or an 8.3 alias. Resolve only
// the fixture parent; activation must still reject aliased user-supplied runtimes.
export function freshRuntime(prefix) {
  return mkdtempSync(join(realpathSync.native(tmpdir()), prefix))
}

/**
 * A temp directory that is guaranteed to be removed when `t` finishes.
 * Leaking these was a real defect: 33 of the 38 trees this suite builds survived the run.
 */
export function tempRoot(t, prefix = 'dsh-paper-') {
  const root = freshRuntime(prefix)
  t.after(async () => {
    // 若 catalog 监听挂在该临时目录下且调用方未 dispose：调用所属 catalog 的 stopInternal（同步停 token 防事件回调重挂），
    // 并等 watcher close 事件后再 rm 目录（Windows 下未关先删会挂住 node:test 进程）。
    const registry = globalThis[Symbol.for('dsh-paper.catalogActiveWatcherEntries')]
    if (registry && registry.size > 0) {
      const prefixPath = root + sep
      const entries = [...registry].filter(e => typeof e?.dirPath === 'string' && (e.dirPath === root || e.dirPath.startsWith(prefixPath)))
      if (entries.length > 0) {
        const stops = new Set(entries.map(e => e.catalogStop).filter(fn => typeof fn === 'function'))
        for (const fn of stops) { try { fn() } catch {} }
        for (const e of entries) { registry.delete(e); if (!e.closed) { try { e.w.close() } catch {} } }
        await Promise.all(entries.filter(e => !e.closed).map(e => new Promise(resolve => {
          let doneFlag = false
          const done = () => { if (!doneFlag) { doneFlag = true; resolve() } }
          const timer = setTimeout(done, 500)
          timer.unref?.()
          try { e.w.once('close', () => { clearTimeout(timer); done() }) } catch { clearTimeout(timer); done() }
        })))
      }
    }
    await rm(root, REMOVE_OPTIONS)
  })
  return root
}

/**
 * 等这个 runtime 目录**彻底静默**：没有任何写盘在飞。
 *
 * 🔴 为什么需要它（已实测复现）：一次结算要写**两遍**盘 —— 先把任务记成终态（`repository.update`），
 * 再 `repository.compact()` 整理一次。测试若只等「任务记录变成终态」，就会在第一遍写完之后、
 * 第二遍还在飞的时候结束；`tempRoot` 的清理随即删掉临时目录，那次迟到的 rename 于是变成
 * `unhandledRejection`，把**整个测试文件**判失败（症状是随机红，不是断言失败）。
 *
 * 判据用 `.state.lock`：`storage.js` 的每次写盘都持有它，锁不在就说明这一轮写完了。
 * 再连稳两拍，避免「刚释放、下一遍还没抢到」的窗口。
 *
 * @param {string} runtimeRoot
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<boolean>} 是否在超时前静默
 */
export async function waitForQuietRuntime(runtimeRoot, { timeoutMs = 15000 } = {}) {
  const lockPath = join(runtimeRoot, '.state.lock')
  const deadline = Date.now() + timeoutMs
  let quietStreak = 0
  for (;;) {
    const held = await access(lockPath).then(() => true, () => false)
    quietStreak = held ? 0 : quietStreak + 1
    if (quietStreak >= 3) return true
    if (Date.now() > deadline) return false
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/**
 * 一篇论文在 runtime 里的资产目录（D127）：`<root>/runtime/library/<documentId>/`，
 * 与 lib/store-paths.js 同布局。测试断言产物落点时用它，不再手写 `join(root,'analysis')`。
 */
export function libraryAssetsDir(root, documentId) {
  return join(root, 'runtime', 'library', documentId)
}

/** 主名规则：与 lib/store-paths.js 的 stemOf 逐字相同。 */
export function stemOf(pdfName) {
  const stem = String(pdfName ?? '').replace(/\.pdf$/i, '')
  return stem === '' ? 'document' : stem
}

/** 桥接可用时 `mineruSdkConfig()` 返回的启动配置(测试里只当"有配置"的信号用)。 */
const SDK_CONFIG = { command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'test-secret-token' }

/** A workspace: temp root, a real PDF on disk, and its repository. */
export async function makeWorkspace(t, {
  prefix = 'dsh-paper-',
  pdfName = 'paper.pdf',
  pdfBytes = '%PDF-1.7 workspace bytes',
} = {}) {
  const root = tempRoot(t, prefix)
  const pdf = join(root, pdfName)
  await writeFile(pdf, pdfBytes)
  return { root, pdf, repository: new PaperRepository(join(root, 'runtime')) }
}

/**
 * A resolver whose MinerU bridge is `callTool`; `options` reach PaperResolver itself.
 *
 * 签名保持 `(repository, callTool, options)` 不变 —— 调用点有二十来个,而它们传进来的
 * "假的 MinerU 调用"现在就是 SDK 桥接的返回值,不必每个调用点都改写成 `sdkParse`。
 *
 * 形状有两种,按调用点写法自动选:
 * - 桩只用了 `arguments`(绝大多数用例把 `input.output_dir` 写文件、回一个 MCP 风格的
 *   `{content:[{type:'text',text}]}`):再包一层适配器,把它喂进来的入参补成 SDK 形状
 *   (`arguments` + 顶层 `pdfPath`/`outputDir`/`model`),这样两种写法都能跑;
 * - 桩直接用 `pdfPath`/`outputDir`/`model`(SDK 原生形状):原样当 `sdkParse` 用。
 *
 * 显式传了 `options.sdkParse` 的用例不受影响,仍以它们自己那份为准。
 */
export function makeResolver(repository, callTool, options = {}) {
  const call = typeof callTool === 'function' ? callTool : async () => undefined
  const sdkParse = async input => call({
    ...input,
    arguments: { file_sources: [input.pdfPath], output_dir: input.outputDir, model: input.model },
    serverName: 'mineru',
    toolName: 'parse_documents',
  })
  return new PaperResolver(repository, {
    ...options,
    sdkConfig: () => SDK_CONFIG,
    sdkParse: options.sdkParse ?? sdkParse,
  })
}

/**
 * A PDF that already has a published result beside it.
 *
 * 复用链的第一步是 PDF 旁的 `analysis/` 便携结果，所以"这篇已经有解析结果了、别调 MinerU"
 * 就是"把结果摆在它旁边"。产出的形状与 resolver 自己发布的完全一致：Markdown 带块标记
 * （有块列表时）、目录、可选的块列表与 manifest —— `findPortableAnalysis` 读的就是它们。
 *
 * @returns {{pdf: string, dir: string, markdownPath: string, outlinePath: string, contentPath?: string, manifestPath: string}}
 */
export async function publishedAnalysis(root, {
  pdfName = 'paper.pdf',
  pdfBytes = '%PDF-1.7 published bytes',
  markdown = '# Published result\n',
  contentList,
} = {}) {
  const pdf = join(root, pdfName)
  await writeFile(pdf, pdfBytes)
  const stem = pdfName.replace(/\.pdf$/i, '') || 'document'
  const dir = join(root, 'analysis')
  await mkdir(dir, { recursive: true })
  const markdownPath = join(dir, `${stem}.md`)
  const outlinePath = join(dir, `${stem}.outline.md`)
  await writeFile(markdownPath, markdown)
  const documentId = await hashFile(pdf)
  const manifestPath = join(dir, `${stem}.dsh-paper.json`)
  const files = { markdown: `${stem}.md`, outline: `${stem}.outline.md` }
  const result = { pdf, dir, markdownPath, outlinePath, manifestPath }
  if (Array.isArray(contentList) && contentList.length > 0) {
    const contentPath = join(dir, `${stem}.content.json`)
    await writeFile(contentPath, `${JSON.stringify(contentList)}\n`)
    files.content = `${stem}.content.json`
    result.contentPath = contentPath
  }
  // 目录写在**它的输入之后**，并把输入的修订身份一起写进头里（F38）：先写目录再写块列表
  // 会让每次读取都重算一遍，夹具也就测不到「沿用盘上目录」这条路径。
  await writeFile(outlinePath, await publishedOutline('- Published outline', { markdownPath, contentPath: result.contentPath }))
  await writeFile(manifestPath, `${JSON.stringify({
    schemaVersion: 2,
    documentId,
    pdfNameAtParse: pdfName,
    files,
    metadata: {},
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`)
  return result
}

/**
 * 一篇「已入库」的论文：runtime `library/<hash>/` 里有 Markdown 等资产，
 * 且 repository 的 `state.documents` 里有一条指向它们的 sidecar 记录（D127）。
 * 这是 `resolver.add()` 复用链现在唯一识别的「结果已存在」形状 ——
 * 用它替代旧的「PDF 旁 analysis/」夹具（D127 后那条不再被识别）。
 *
 * @returns {{pdf: string, documentId: string, assetsDir: string, markdownPath: string, repository}}
 */
export async function publishedRuntimeDocument(root, repository, {
  pdfName = 'paper.pdf',
  pdfBytes = '%PDF-1.7 published bytes',
  markdown = '# Published result\n',
  contentList,
} = {}) {
  const pdf = join(root, pdfName)
  await writeFile(pdf, pdfBytes)
  const documentId = await hashFile(pdf)
  const stem = pdfName.replace(/\.pdf$/i, '') || 'document'
  const assetsDir = libraryAssetsDir(root, documentId)
  await mkdir(assetsDir, { recursive: true })
  const markdownPath = join(assetsDir, `${stem}.md`)
  await writeFile(markdownPath, markdown)
  if (Array.isArray(contentList) && contentList.length > 0) {
    await writeFile(join(assetsDir, `${stem}.content.json`), `${JSON.stringify(contentList)}\n`)
  }
  // 目录最后写，并带上当前输入的修订身份（F38）。
  await writeFile(join(assetsDir, `${stem}.outline.md`), await publishedOutline('- Published outline', {
    markdownPath,
    contentPath: Array.isArray(contentList) && contentList.length > 0 ? join(assetsDir, `${stem}.content.json`) : undefined,
  }))
  await repository.update(state => {
    state.documents[documentId] = {
      id: documentId,
      pdfName,
      pdfPath: join(assetsDir, `${stem}.pdf`),
      hidden: false,
      artifact: {
        kind: 'sidecar', base: 'pdf-directory',
        markdownPath: `${stem}.md`,
        outlinePath: `${stem}.outline.md`,
        manifestPath: `${stem}.dsh-paper.json`,
        ...(Array.isArray(contentList) && contentList.length > 0 ? { contentPath: `${stem}.content.json` } : {}),
      },
    }
  })
  return { pdf, documentId, assetsDir, markdownPath, repository }
}

/**
 * Evaluate the browser bundle the way the host's module loader does and hand back
 * its factory exports. `window` and `document` are the only globals the bundle
 * touches at registration time; everything else (`URL`, `fetch`, timers) is
 * already a Node global, and no effect runs during registration.
 *
 * The resolver answers exactly the three specifiers the bundle requires — react, model selection and
 * `@deepseek-ai/dsh-client-ui-primitives` — and throws on anything else. Widening it
 * to answer every name would let a genuine typo load cleanly instead of failing here.
 */
/**
 * 提前把一篇「已入库」的论文种进 runtime：PDF + `library/<hash>/` 资产 + `state.json` 里的文档记录。
 *
 * 这是 `apply()` 起来的真 host 也能用的夹具 —— repository 在 apply 内部，测试没法直接写它的状态，
 * 所以改为**在 host 启动前**把 state.json 与资产都摆好（与 seedJobs 同一手法）。启动后
 * `resolver.add()` 的复用链（D127 只剩这一条）读到的就是这篇。
 *
 * @returns {{pdf: string, documentId: string, assetsDir: string, markdownPath: string, contentPath?: string, statePath: string}}
 */
export async function seedStoredDocument(root, {
  pdfName = 'paper.pdf',
  pdfBytes = '%PDF-1.7 published bytes',
  markdown = '# Published result\n',
  contentList,
  state = {},
} = {}) {
  const runtime = join(root, 'runtime')
  const pdf = join(root, pdfName)
  await mkdir(root, { recursive: true })
  await writeFile(pdf, pdfBytes)
  const documentId = await hashFile(pdf)
  const stem = pdfName.replace(/\.pdf$/i, '') || 'document'
  const assetsDir = libraryAssetsDir(root, documentId)
  await mkdir(assetsDir, { recursive: true })
  const markdownPath = join(assetsDir, `${stem}.md`)
  await writeFile(markdownPath, markdown)
  let contentPath
  if (Array.isArray(contentList)) {
    contentPath = join(assetsDir, `${stem}.content.json`)
    await writeFile(contentPath, `${JSON.stringify(contentList)}\n`)
  }
  // 目录最后写，并带上当前输入的修订身份（F38）。
  await writeFile(join(assetsDir, `${stem}.outline.md`), await publishedOutline('- Published outline', { markdownPath, contentPath }))
  await mkdir(runtime, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const statePath = join(runtime, 'state.json')
  const documents = { ...(state.documents ?? {}) }
  documents[documentId] = {
    id: documentId,
    pdfName,
    pdfPath: join(assetsDir, `${stem}.pdf`),
    hidden: false,
    artifact: {
      kind: 'sidecar', base: 'pdf-directory',
      markdownPath: `${stem}.md`,
      outlinePath: `${stem}.outline.md`,
      manifestPath: `${stem}.dsh-paper.json`,
      ...(contentPath ? { contentPath: `${stem}.content.json` } : {}),
    },
  }
  await writeFile(statePath, `${JSON.stringify({ version: 3, documents, jobs: {}, selections: {}, settings: {}, ...state, documents }, null, 2)}\n`)
  return { pdf, documentId, assetsDir, markdownPath, contentPath, statePath }
}

export function loadClient(react = createReactStub(), primitives = createPrimitivesStub(), windowExtras = {}, modules = {}, documentExtras = {}) {
  let definition
  // `windowExtras` adds browser capabilities the suite needs to drive (selection, for the
  // reader's highlight capture). They land on the injected window — the bundle closes over
  // this object, so patching `globalThis.window` from a spec would never be seen.
  const fakeWindow = { __ModuleLoader__: { load: value => { definition = value } }, ...windowExtras }
  const fakeDocument = {
    createElement: () => ({ dataset: {}, style: {}, textContent: '', remove() {} }),
    head: { appendChild() {} },
    ...documentExtras,
  }
  new Function('window', 'document', readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))(fakeWindow, fakeDocument)
  // The names the bundle actually asked for, in order: a spec that must prove the
  // client half takes a shared module cannot do that from a successful load alone.
  const required = []
  const client = definition.factory(name => {
    required.push(name)
    if (name === 'react') return react
    if (name === PRIMITIVES_MODULE) return primitives
    if (name in modules) return modules[name]
    if (name === '@deepseek-ai/dsh-client-ui-model-selection/client') return modelSelectionFixture
    throw new Error(`unexpected client dependency: ${name}`)
  })
  return { client, required, document: fakeDocument }
}

/** The platform module the client half takes MarkdownText from (it is a shell seed-table key). */
export const PRIMITIVES_MODULE = '@deepseek-ai/dsh-client-ui-primitives'

/** Provide the declared model-picker slot to tests that mount other client components. */
export const modelSelectionFixture = {
  apply(ctx) {
    ctx.inject(['slots', 'modelDirectories'], scope => {
      scope.slots.inject('conversation.input.model', () => scope.slots.register({ name: 'conversation.input.model' }, () => null))
    })
  },
}

/**
 * Stand-in for that module. `MarkdownText` is a **function component** so a tree made
 * by {@link createReactStub} carries it on `node.type`: a spec finds the node with
 * `node.type === primitives.MarkdownText` and reads `node.props.text`.
 *
 * The real component renders Markdown to React elements, which a fake tree cannot
 * represent, so it renders one element carrying the source it was handed.
 */
export function createPrimitivesStub() {
  return {
    MarkdownText: function MarkdownText(props) {
      return {
        type: 'div',
        props: { 'data-markdown-text': true, ...(props ?? {}) },
        children: [String(props?.text ?? '')],
      }
    },
    /**
     * 宿主的 `Menu`，就地展开成可遍历的节点树。
     *
     * 🔴 为什么必须在替身里展开，不能像别的组件那样只留一个未展开的 `type`：
     * 本地画的下拉已经全部换成这个组件（D198），而测试替身**不会递归渲染函数组件** ——
     * 留个未展开的节点，所有"点开下拉再挑一项"的用例就都找不到菜单项了。
     *
     * 展开出来的结构刻意与宿主一致：根 `span` 包住 anchor，开着的列表是根里的
     * `[role="menu"]`，每项是 `button[role="menuitem"]`（带 `aria-checked` 的是选中项）。
     * 只展开 `items`，不展开 `children` / `footer` —— 本插件的菜单全走 items。
     */
    Menu: Object.assign(function Menu(props) {
      const items = props?.items ?? []
      const rows = items.map(entry => (entry?.type === 'label'
        ? { type: 'div', props: { className: 'paper-menu-label', 'data-menu-label': entry.text }, children: [entry.text] }
        : entry?.type === 'separator'
          ? { type: 'div', props: { 'data-menu-separator': '' }, children: [] }
          : {
            type: 'button',
            props: {
              role: 'menuitem',
              disabled: entry?.disabled === true,
              'aria-checked': entry?.id !== undefined && entry.id === props?.selectedId,
              onClick: () => props?.onSelect?.(entry.id),
            },
            children: [entry?.label],
          }))
      return {
        type: 'span',
        props: { 'data-menu-root': '', 'data-menu-open': props?.open === true },
        children: [
          props?.anchor ?? null,
          props?.open === true
            ? { type: 'div', props: { role: 'menu' }, children: rows }
            : null,
        ],
      }
    }, { expandInTree: true }),
  }
}

/**
 * A hooks runtime stable across render passes, so `useState` survives re-renders.
 *
 * 🔴 **hook 按组件分槽**（与真实 React 一致）：`hooks` 是 per-component 的，不是整个替身共用一份。
 * 共用一份时两个组件会互相覆盖对方的 hook —— 症状是"同时挂主栏与右栏，右栏读到的 state 变成
 * 主栏的"。实测踩过：那一版替身让「右栏点段落 → 主栏出高亮」的集成用例永远拿不到段落节点，
 * 而产品代码是对的 —— **是替身不忠实，不是产品有 bug**。真 React 从不这样。
 */
export function createReactStub() {
  // component → { hooks, cursor }。用 WeakMap 而不是普通 Map：组件函数是不可回收的模块级常量，
  // 这里只为"按组件分槽"，不持有它们的生命周期。
  const perComponent = new WeakMap()
  // 渲染期之外（比如测试直接调 client 的导出函数）没有"当前组件"，给一个兜底槽，
  // 保持老行为：单组件场景与从前逐字一致。
  const fallback = { hooks: [], cursor: 0 }
  let current = fallback
  const slot = () => {
    const index = current.cursor++
    return { index, hooks: current.hooks }
  }
  return {
    createElement: (type, props, ...children) => {
      const node = { type, props: props ?? {}, children: children.flat(Infinity) }
      // 🔴 个别组件用 `anchor` 这类 **prop** 携带元素（宿主 `Menu` 就是），而树遍历只跟
      // `children` 走 —— 不展开的话触发器按钮与菜单项在测试眼里根本不存在。
      // 打了 `expandInTree` 标记的替身组件在创建处就地展开成它渲染的节点。
      return typeof type === 'function' && type.expandInTree === true ? type(node.props) : node
    },
    useState(initial) {
      const { index, hooks } = slot()
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], next => { hooks[index] = typeof next === 'function' ? next(hooks[index]) : next }]
    },
    useRef(initial) {
      const { index, hooks } = slot()
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useCallback: fn => fn,
    // Real React recomputes a memo only when a dependency changes; the stub recomputes every
    // render. That is the conservative direction for these tests — a stale memo would hide a
    // bug, a fresh one only costs work — and the panel's derived values are cheap.
    useMemo: (fn) => fn(),
    // Side effects never run: `refresh` would fetch and the poll timer would keep the process alive.
    useEffect() {},
    /**
     * 卸载：把这个组件的 hook 槽丢掉。
     *
     * 真实 React 卸载组件后 hook 状态随之消失，重挂时 `useState` 回到初值 ——
     * 宿主正是这样渲染主栏视图的（`renderSlot('conversation.view', …, { only: 当前标签 })`，
     * 同一时刻只挂当前那一个）。替身按组件函数缓存 hook 槽、重挂不丢，
     * 于是"离开标签再回来"这条路径在替身里永远不会发生，测不出任何东西。
     */
    unmount(component) { perComponent.delete(component) },
    render: function render(component, props) {
      let entry = perComponent.get(component)
      if (entry === undefined) {
        entry = { hooks: [], cursor: 0 }
        perComponent.set(component, entry)
      }
      entry.cursor = 0
      current = entry
      try {
        const tree = component(props)
        // Window tests drive the actual shared reader's mount/visibility effects explicitly.
        return tree?.type?.name === 'PaperReaderPanel' && !tree.props.target ? render(tree.type, tree.props) : tree
      } finally {
        current = fallback
      }
    },
  }
}

const CLIENT_API = '/api/dsh-paper'

/**
 * Route the client bundle's `fetch` into canned responses and log every call.
 *
 * The sidebar's `api()` reads the global `fetch`, so this drives the whole
 * request chain (picker → scan → refresh) without a browser. A handler may set
 * `__status` to answer with an error code.
 */
export function stubClientFetch(t, handlers) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, options) => {
    const full = String(url).slice(CLIENT_API.length)
    const path = full.split('?')[0]
    const body = options?.body ? JSON.parse(options.body) : null
    calls.push({ path, body, query: full.includes('?') ? full.slice(full.indexOf('?') + 1) : '' })
    // 第二个参数是本条请求的 query string：文库面板现在把筛选发给宿主、由 SQL 去筛，
    // 桩要像宿主那样按这些参数作答，否则「筛选后列表变短」这类用例测的就不是真实行为。
    const value = { ...(handlers[path] ? handlers[path](body, full.includes('?') ? new URLSearchParams(full.slice(full.indexOf('?') + 1)) : new URLSearchParams()) : {}) }
    const status = value.__status ?? 200
    delete value.__status
    // `text()` 给共享轮询器用：它按**响应原文**判断这一拍的值有没有变（相同就不解析、不重渲染）。
    // 桩用同一份 JSON 文本作答，与宿主那条路一致。
    return { ok: status < 400, status, json: async () => value, text: async () => JSON.stringify(value) }
  }
  t.after(() => { globalThis.fetch = real })
  return calls
}

/**
 * Mount the 论文 sidebar panel for real: register the client half, grab the
 * `sidebar.right.pane.tab` component, and render it once.
 *
 * Effects never run under {@link createReactStub}, so the panel starts with an
 * empty snapshot — suites seed `/state` through a user action that ends in
 * `refresh()` (see {@link addPdfThroughForm}).
 */
export function mountPaperPanel(client, React, { sessionId = 'session-1', dshLocale = 'zh', cwd, projections = {} } = {}) {
  const panels = new Map()
  const tabs = []
  const cards = []
  const ctx = {
    effect(setup) { return setup() },
    locale: { getSnapshot: () => ({ active: dshLocale }), subscribe: () => () => {} },
    sidebarRight: { registerCloseHandler() { return () => {} } },
    sidebarRightTabs: { register(definition) { tabs.push(definition); return () => {} } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        // 🔴 右栏现在有**两个** tab 正文（译文 / 解析），注册在同一个 keyed 槽上。
        // 早先这里"最后一个胜出"，加了第二个 tab 之后两个面板会互相顶掉 —— 必须按键取。
        if (value.name === 'sidebar.right.pane.tab') panels.set(value.key, component)
        else cards.push({ registration: value, component })
        return () => {}
      },
    },
  }
  client.apply(ctx)
  const Panel = panels.get('dsh-paper')
  const props = { sessionId, useSessions: selector => selector({ byId: { [sessionId]: { cwd } } }), useProjection: (key, select) => select(projections[key]) }
  const render = () => React.render(Panel, props)
  return { Panel, render, tree: render(), cards, panels, tabs }
}

/**
 * Mount the 文献库 main-panel view for real: register the client half, grab the
 * `conversation.view` component, and render it once.
 *
 * The registration carries an `inject` face (`sessionId` → `{sessionId, openTranslations}`),
 * exactly as the host renders a view: this stub calls it the same way and merges the result
 * into the component's props, so a spec never hand-builds a face the host would build.
 *
 * Effects never run under {@link createReactStub}, so the first library read is driven by
 * `client.loadLibraryView()` — the same entry point the view registers for its mount effect.
 */
/**
 * 一次 `apply` 同时挂**两个面板**（主栏文献库 + 右栏译文）。
 *
 * 🔴 为什么必须有这个 helper：桥接状态是 **factory 作用域**里的（`bridgeState` / `bridgeSet`），
 * 而 `apply()` 每调一次就重跑一次工厂、生成**一份全新的桥接状态**。
 * {@link mountLibraryView} 与 {@link mountPaperPanel} 各自 apply 一次 —— 分别用时没问题，
 * 但**同时**用它们就等于造了两个互不相通的世界：主栏永远收不到右栏送出的定位指纹。
 * 生产里 `apply()` 只跑一次，所以这里也必须只跑一次。
 *
 * 两个组件各拿一个 React 替身：替身的 hook 游标是单调的，共用一份会把彼此的 hook 序号串掉。
 *
 * @returns {{client, libRender, panelRender, opened, cards}}
 */
export function mountBothPanels(client, { sessionId = 'session-1' } = {}) {
  let View
  let face = {}
  const panels = new Map()
  const cards = []
  const opened = []
  const ctx = {
    effect(setup) { return setup() },
    sidebarRightTabs: { register() { return () => {} } },
    layout: { openRightbar: (track, fullscreen) => { opened.push({ track, fullscreen }) } },
    sidebarRight: { registerCloseHandler() { return () => {} }, openTab: kind => { opened.push({ kind }) } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        if (value.name === 'conversation.view') {
          View = component
          face = typeof value.inject === 'function' ? value.inject(sessionId) : {}
        } else if (value.name === 'sidebar.right.pane.tab') {
          panels.set(value.key, component)
        } else cards.push({ registration: value, component })
        return () => {}
      },
    },
  }
  client.apply(ctx)
  const ReactLib = createReactStub()
  const ReactPanel = createReactStub()
  const libProps = { ...face, useSessions: selector => selector({ byId: {} }) }
  const panelProps = { sessionId, useSessions: selector => selector({ byId: {} }), useProjection: (_key, select) => select(undefined) }
  return {
    client,
    opened,
    cards,
    panels,
    libRender: () => ReactLib.render(View, libProps),
    panelRender: () => ReactPanel.render(panels.get('dsh-paper'), panelProps),
  }
}

export function mountLibraryView(client, React, { sessionId = 'session-1' } = {}) {
  let View
  let face = {}
  const cards = []
  const opened = []
  const ctx = {
    effect(setup) { return setup() },
    sidebarRightTabs: { register() { return () => {} } },
    layout: { openRightbar: (track, fullscreen) => { opened.push({ track, fullscreen }) } },
    sidebarRight: { registerCloseHandler() { return () => {} }, openTab: kind => { opened.push({ kind }) } },
    slots: {
      inject(name, callback) { return callback() },
      register(value, component) {
        if (value.name === 'conversation.view') {
          View = component
          face = typeof value.inject === 'function' ? value.inject(sessionId) : {}
        } else cards.push({ registration: value, component })
        return () => {}
      },
    },
  }
  client.apply(ctx)
  const props = { ...face, useSessions: selector => selector({ byId: {} }) }
  const render = () => React.render(View, props)
  return { View, render, tree: render(), cards, opened, face }
}

/**
 * 按**宿主**的语义解析一个 keyed 槽位：只留 key 精确等于 entryKey 的那一个。
 *
 * 🔴 来自 `packages/client/ui-renderer/src/client/scoped-slots.tsx:1179`：
 *   `entriesOfSlot(slotKey).find(e => e.options.key === opts?.entryKey)`
 * 而 `PluginManagerPage.tsx:612` 传的是 `entryKey: pkg.name`。
 *
 * 替身原来只把注册收进一个数组、不过滤，于是「注册了三个 key、宿主只认一个」这种错
 * 在测试里是绿的 —— P5B 起翻译卡与术语表卡从来没在界面上出现过，就是这么漏掉的。
 * 这个函数把宿主的判定搬进替身：客户端半的替身就是它的运行时（D97）。
 */
export function keyedSlot(cards, slotName, entryKey) {
  return cards.filter(card => card.registration?.name === slotName && card.registration?.key === entryKey)
}

/** Direct children of `.paper-scroll` with a given class (nested rows excluded). */
export function scrollRow(tree, className) {
  return tree.children.find(child => child?.props?.className === 'paper-scroll').children
    .filter(Boolean).find(child => child?.props?.className === className)
}

/**
 * 打开添加论文对话框。
 *
 * 🔴 P6 起添加走**对话框**（用户裁定「一次点击在跳出的框里支持」），P5 那排摊在侧栏上的
 * 「路径输入 + 添加并解析 + 浏览 PDF + 选择文件夹」已删。所有旧调用点都经这里，
 * 所以界面再变也只需要改这一个函数。
 */
export function openAddDialog(render) {
  // ⚠️ **必须每次 render() 取最新的一棵**：对话框里的按钮文案随状态变（"选择文件夹" →
  // "扫描中…"），复用上一次的节点就会读到过期文案。
  // 开框本身是幂等的（按钮 onClick 是 `setAddOpen(true)`），所以已开时不重复点。
  let tree = render()
  if (!scrollRow(tree, 'paper-dialog-backdrop')) {
    scrollRow(tree, 'paper-add').children.filter(Boolean)[0].props.onClick()
    tree = render()
  }
  const backdrop = scrollRow(tree, 'paper-dialog-backdrop')
  return backdrop.children.filter(Boolean).find(child => child?.props?.className === 'paper-dialog')
}

/** 对话框里的路径输入框。 */
export function addDialogInput(body) {
  const field = body.children.filter(Boolean).find(child => child?.props?.className === 'paper-dialog-field')
  return field.children.filter(Boolean)[1]
}

/** 对话框动作区的三个按钮：添加并解析 / 浏览文件 / 选择文件夹。 */
export function addDialogActions(body) {
  return body.children.filter(Boolean).find(child => child?.props?.className === 'paper-dialog-actions').children.filter(Boolean)
}

/**
 * 兼容旧调用点：把 `[input, 添加并解析]` 这一对从对话框里取出来。
 *
 * ⚠️ 它**只取元素、不开框** —— 调用方得先 `openAddDialog`。保留这个形状是为了让
 * P5 时期写下的十几个调用点不必逐个改写；开框那一步交给 `addPdfThroughForm`。
 */
export function formRow(tree) {
  const backdrop = scrollRow(tree, 'paper-dialog-backdrop')
  const body = backdrop.children.filter(Boolean).find(child => child?.props?.className === 'paper-dialog')
  return [addDialogInput(body), addDialogActions(body)[0]]
}

/**
 * Seed the panel's snapshot through the real 添加 → `refresh()` chain.
 *
 * The panel only ever learns about papers from `/state`, and the stub never runs
 * the poll effect, so the add dialog is the one user path that fills it in.
 */
/**
 * 种一篇论文进面板：开对话框 → 填路径 → 提交。
 *
 * 这是 P5 的 `addPdfThroughForm` 的**返回 promise 版**：那个函数用的 `void add()`
 * 曾让调用方 await 不到（提交两篇只等到第一篇）。现在提交按钮返回 promise。
 */
export async function seedPaper(render, pdfPath) {
  await addPdfThroughForm(render, pdfPath)
}

export async function addPdfThroughForm(render, pdfPath) {
  const body = openAddDialog(render)
  addDialogInput(body).props.onChange({ target: { value: pdfPath } })
  // ⚠️ onChange 之后要**重新取**对话框：旧引用上的按钮 disabled 还是上一次渲染的值。
  await addDialogActions(openAddDialog(render))[0].props.onClick()
}


/**
 * 本机能不能真的起子进程。
 *
 * 🔴 为什么需要它：受限沙箱里 `spawn` / `spawnSync` 一律 EPERM，而需要 PowerShell、
 * 独立 node 进程或进程间文件锁的那几条用例会因此整条失败——报的是「测试红了」，实际是
 * 「这条用例在这台机器上根本跑不了」。把环境限制伪装成回归，比少跑几条更糟：
 * 真正的回归会淹没在这片红里，而人一旦习惯忽略它，闸门就等于没有。
 *
 * 判据是**真起一次进程**，不是查平台：Windows 上沙箱照样禁子进程。探测只做一次，
 * 结果缓存——每个用例各起一次太贵。
 */
let childProcessSupport
export function canSpawnChildProcess() {
  if (childProcessSupport !== undefined) return childProcessSupport
  // 🔴 必须用**默认 stdio（pipe）**来探：受限沙箱对 stdio:'ignore' / 'inherit' 照样放行，
  // 只有管道型 stdio 报 EPERM。用 ignore 探会得到「能起进程」的假阳性，而那正是本条
  // 用例真正会踩的坑 —— 它要读子进程的输出。
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { timeout: 20000 })
  childProcessSupport = result.error === undefined && result.status === 0
  return childProcessSupport
}

/** 子进程跑不了时统一的跳过理由（`t.skip` 与 `{ skip }` 两种写法共用）。 */
/** 给异步断言包一层硬超时（定时器 unref，finally 清理），防止永久挂住 runner。 */
export function withTimeout(promise, ms = 3000, label = 'operation') {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}
export const NO_SUBPROCESS = '本机沙箱禁止子进程（spawn EPERM），这条用例要真起进程'

// Only use with the picker spawn double. Production dialogs remain Windows-only.
export function mockWindowsPicker(t) {
  if (process.platform === 'win32') return
  const platform = t.mock.method(os, 'platform', () => 'win32')
  syncBuiltinESMExports()
  t.after(() => {
    platform.mock.restore()
    syncBuiltinESMExports()
  })
}
