/**
 * 右栏「解析」Tab 的宿主语义（parse-export）。
 *
 * 这个模块的三条硬承诺各有一组用例：**不写文献库**（state.json 里查不到任何痕迹）、
 * **复用库内结果**（命中就不重新调 MinerU）、**与文献库共用并发**（抢的是同一个池）。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { createParseExport } from '../lib/parse-export.js'
import { PaperResolver } from '../lib/resolver.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** 一次假的 MinerU 解析：Markdown + 一张图落进输出目录。 */
function fakeParse(calls) {
  return async input => {
    calls.push({ pdfPath: input.pdfPath, model: input.model })
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'images', 'fig.jpg'), 'IMAGE-BYTES')
    await writeFile(join(input.outputDir, 'full.md'), `# ${input.model}\n\n![fig](images/fig.jpg)\n`)
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
}

async function makeService(t, { sdkParse, maxConcurrent = 2, limiter } = {}) {
  const root = tempRoot(t, 'dsh-paper-parse-export-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const calls = []
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'test' }),
    sdkParse: sdkParse ?? fakeParse(calls),
    maxConcurrent,
    ...(limiter === undefined ? {} : { limiter }),
  })
  const service = createParseExport({
    root: join(root, 'runtime'),
    repository,
    slots: resolver,
    logger: { info() {}, warn() {}, error() {} },
  })
  return { root, runtime: join(root, 'runtime'), repository, resolver, service, calls }
}

/**
 * F33：清单写不进去时，**这一次请求**必须收到失败，而且内存要跟着回滚。
 *
 * 过去 `persist()` 把 `writeChain.catch(...)` 直接当返回值，于是 `add()` 的 `await` 等到的是
 * 一个**已经恢复**的 promise：磁盘写失败也照样回 `added=1`（实测注入 ENOSPC：接口说加好了，
 * 重启后清单是空的）。这里用一个不可能 mkdir 成功的 root 造 ENOTDIR，等价于写盘失败。
 */
test('清单写入失败时加入/移除都要回执失败，并回滚内存（F33）', async t => {
  const root = tempRoot(t, 'dsh-paper-parse-export-persist-')
  // runtime 的父级是个**普通文件**：mkdir(root) 必然 ENOTDIR。
  const blocker = join(root, 'blocker')
  const runtime = join(blocker, 'runtime')
  const warnings = []
  const service = createParseExport({
    root: runtime,
    repository: new PaperRepository(runtime),
    slots: { runSlot: async run => run(), limiter: null, sdkConfig: () => null },
    logger: { info() {}, warn: message => warnings.push(message), error() {} },
  })
  // 先完成空清单读取，再阻断写入。否则 POSIX 的 ENOTDIR 读错会混入写入断言。
  await service.start()
  await writeFile(blocker, 'not a directory')
  const pdfPath = await seedPdf(root, 'fail.pdf')

  await assert.rejects(() => service.add([pdfPath]), /清单写入失败/)
  assert.deepEqual(service.list().items, [], '写不进去就不能留下「已加入」的内存行')
  assert.equal(warnings.length, 0, '用户意图的写失败要走回执，不是只记一行警告')

  // 读侧不受影响：坏路径下 list 仍然可用（不抛）。
  assert.equal(service.list().items.length, 0)
})

async function seedPdf(root, name, bytes = '%PDF-1.7 ' + name) {
  const dir = join(root, 'papers')
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, bytes)
  return path
}

test('both parse entry paths forward the same saved language and OCR options', async t => {
  const inputs = []
  const { root, repository, resolver, service } = await makeService(t, { sdkParse: async input => {
    inputs.push(input)
    await writeFile(join(input.outputDir, 'full.md'), '# Paper\nBody\n')
    return { extract_path: join(input.outputDir, 'full.md') }
  } })
  await repository.update(state => { Object.assign(state.settings, { parseLanguage: 'japan', parseOcr: true }) })
  const pdf = await seedPdf(root, 'library.pdf')
  await resolver.add(pdf, 'reader')
  await resolver.queue
  const second = await seedPdf(root, 'export.pdf')
  await service.add([second])
  await service.startRun()
  await service.whenIdle()
  assert.equal(inputs.length, 2)
  assert.ok(inputs.every(input => input.language === 'japan' && input.ocr === true))
})

test('解析成功后：PDF 旁出现 md + images，而文献库里查不到这一篇', async t => {
  const { root, repository, service, calls } = await makeService(t)
  const pdfPath = await seedPdf(root, 'attention.pdf')

  await service.add([pdfPath])
  await service.startRun()
  await service.whenIdle()

  assert.equal(await readFile(join(root, 'papers', 'attention.md'), 'utf8'), '# vlm\n\n![fig](images/fig.jpg)\n')
  assert.equal(await readFile(join(root, 'papers', 'images', 'fig.jpg'), 'utf8'), 'IMAGE-BYTES')
  assert.equal(calls.length, 1, 'vlm 成功就不该再试 pipeline')
  // 不建文档记录、不建任务记录。
  const state = await repository.snapshot()
  assert.deepEqual(Object.keys(state.documents), [])
  assert.deepEqual(Object.keys(state.jobs), [])
  // 清单里也没有它了：成功即删。
  assert.deepEqual(service.list().items, [])
  // 但界面要看得见落点：内存态 done 里留着一条（用户裁定「成功后保留一行灰字」）。
  const [finished] = service.list().done
  assert.equal(finished.pdfName, 'attention.pdf')
  assert.equal(finished.markdown, join(root, 'papers', 'attention.md'))
  // 临时产物也清干净：那是解析中途的工作区，不是长期缓存（用户裁定"不落 runtime"）。
  const leftovers = await readdir(join(root, 'runtime', 'documents')).catch(() => [])
  assert.deepEqual(leftovers, [], `解析完不该在 runtime 里留临时目录，实际：${leftovers.join(', ')}`)
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('MinerU Key 没录入：报一句能执行的话，而不是桥接层内部那串错', async t => {
  const root = tempRoot(t, 'dsh-paper-parse-export-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    // 未配置：与 index.js 的 sdkConfig 读不到 Key 时同一形状。
    sdkConfig: () => null,
    sdkParse: async () => { throw new Error('不该走到这里') },
    maxConcurrent: 2,
  })
  const service = createParseExport({ root: join(root, 'runtime'), repository, slots: resolver, logger: { info() {}, warn() {}, error() {} } })
  const pdf = await seedPdf(root, 'no-key.pdf')
  await service.add([pdf])
  await service.startRun()
  await service.whenIdle()

  const [item] = service.list().items
  assert.equal(item.status, 'failed')
  assert.match(item.error, /MinerU 未配置/)
  assert.match(item.error, /录入 MinerU API Key/, '要指向录入位置，不能只报错')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('add 会自己先 start：清单文件里的旧条目不会被丢掉，也不会被顺带改状态', async t => {
  const root = tempRoot(t, 'dsh-paper-parse-export-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const resolver = new PaperResolver(repository, {
    logger: { info() {}, warn() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'x', secret: 's' }),
    sdkParse: async input => {
      await mkdir(join(input.outputDir, 'images'), { recursive: true })
      await writeFile(join(input.outputDir, 'full.md'), '# ok\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
    },
    maxConcurrent: 2,
  })
  // 先往清单文件里塞一条**上一次运行留下的失败条目**（不 start 就读不到它）。
  await mkdir(runtime, { recursive: true })
  const { RECORD_SCHEMA_VERSION } = await import('../lib/parse-export.js')
  await writeFile(join(runtime, 'parse-export.json'), JSON.stringify({
    schemaVersion: RECORD_SCHEMA_VERSION,
    items: [{
      id: 'old-1', pdfPath: join(root, 'papers', 'gone.pdf'), pdfName: 'gone.pdf',
      status: 'failed', error: '上次失败', markdown: '',
      createdAt: '2026-10-09T00:00:00.000Z', updatedAt: '2026-10-09T00:00:00.000Z',
    }],
  }, null, 2))
  const service = createParseExport({ root: runtime, repository, slots: resolver, logger: { info() {}, warn() {}, error() {} } })
  const pdf = await seedPdf(root, 'fresh.pdf')
  // 🔴 不调 start()，直接 add —— 服务自己必须先读清单，否则这条 add 会建在"空清单"上，
  // 用户会看到旧的那条失败记录凭空消失。
  await service.add([pdf])
  const kept = service.list().items.find(item => item.id === 'old-1')
  assert.ok(kept, '旧条目必须还在清单里')
  assert.equal(kept.status, 'failed', '旧条目状态不该被动过')
  const fresh = service.list().items.find(item => item.pdfName === 'fresh.pdf')
  assert.ok(fresh, '新的那条也在')
  assert.equal(fresh.status, 'pending', '加进来只是排进待办，还没开跑')
  await service.whenIdle()
  await waitForQuietRuntime(runtime)
})

test('加进清单会立刻落盘：add() 返回后另起一个实例也能读到它（关窗不丢）', async t => {
  const { root, runtime, repository, resolver } = await makeService(t)
  const pdfPath = await seedPdf(root, 'kept.pdf')
  const logger = { info() {}, warn() {}, error() {} }
  const service = createParseExport({ root: runtime, repository, slots: resolver, logger })
  // 🔴 add() 必须 await 落盘：这里是"加完立刻关窗重开"的等价场景 ——
  // 用 void persist() 放走这次写，第二个实例就会读到空清单（实测复现过）。
  const result = await service.add([pdfPath])
  assert.equal(result.added.length, 1)
  const reopened = createParseExport({ root: runtime, repository, slots: resolver, logger })
  await reopened.start()
  assert.deepEqual(reopened.list().items.map(item => [item.pdfName, item.status]), [['kept.pdf', 'pending']])
  await waitForQuietRuntime(runtime)
})

test('remove 也立刻落盘：移走之后另起一个实例读不到它', async t => {
  const { root, runtime, repository, resolver } = await makeService(t)
  const pdfPath = await seedPdf(root, 'gone.pdf')
  const logger = { info() {}, warn() {}, error() {} }
  const service = createParseExport({ root: runtime, repository, slots: resolver, logger })
  const added = await service.add([pdfPath])
  const removed = await service.remove(added.added[0].id)
  assert.equal(removed.removed, true)
  const reopened = createParseExport({ root: runtime, repository, slots: resolver, logger })
  await reopened.start()
  assert.deepEqual(reopened.list().items, [], '撤了就该是撤了的样子')
  await waitForQuietRuntime(runtime)
})

test('pending 就是"还没开跑"：不点开始，一个 MinerU 调用都不发', async t => {
  const { root, service, calls } = await makeService(t)
  const pdfPath = await seedPdf(root, 'later.pdf')
  await service.add([pdfPath])
  await service.whenIdle()
  assert.equal(calls.length, 0, '加进清单不该自动提交远端（那要花钱）')
  assert.equal(service.list().items[0].status, 'pending')
  assert.equal(service.list().items.filter(item => item.status === 'pending').length, 1, '待办计数从这里看：按 status 自己数')

  const started = await service.startRun()
  assert.equal(started.started, 1, '「开始解析」把这批待办转成排队')
  await service.whenIdle()
  assert.equal(await readFile(join(root, 'papers', 'later.md'), 'utf8'), '# vlm\n\n![fig](images/fig.jpg)\n')
  assert.deepEqual(service.list().items, [], '成功后从清单里删掉')
})

test('解析失败：清单里留一行可重试，错误带着试过哪几个模型', async t => {
  const { root, service } = await makeService(t, {
    sdkParse: async () => { throw new Error('远端 500') },
  })
  const pdfPath = await seedPdf(root, 'broken.pdf')

  await service.add([pdfPath])
  await service.startRun()
  await service.whenIdle()

  const [item] = service.list().items
  assert.equal(item.status, 'failed')
  assert.match(item.error, /vlm 失败/, '失败原因要能看出试过哪个模型')
  assert.match(item.error, /pipeline 失败/)
  assert.equal(item.pdfName, 'broken.pdf')
})

test('命中库内已有结果：不调 MinerU，直接把那份搬过去', async t => {
  const { root, repository, service, calls } = await makeService(t)
  const pdfPath = await seedPdf(root, 'known.pdf')
  // 造一篇"已入库"的记录：哈希就是该 PDF 的 sha256，Markdown 真的躺在盘上。
  const { inspectPdf } = await import('../lib/documents.js')
  const inspected = await inspectPdf(pdfPath)
  const libraryDir = join(root, 'runtime', 'library', inspected.hash)
  await mkdir(join(libraryDir, 'images'), { recursive: true })
  await writeFile(join(libraryDir, 'known.md'), '# From Library\n\n![x](images/lib.jpg)\n')
  await writeFile(join(libraryDir, 'images', 'lib.jpg'), 'LIB-IMAGE')
  await repository.saveDocument({
    id: inspected.hash,
    pdfName: 'known.pdf',
    pdfPath: join(libraryDir, 'known.pdf'),
    markdownPath: join(libraryDir, 'known.md'),
    readyAt: '2026-10-10T00:00:00.000Z',
  })

  await service.add([pdfPath])
  await service.startRun()
  await service.whenIdle()

  assert.equal(calls.length, 0, '命中库内结果时一次 MinerU 都不该调')
  assert.equal(await readFile(join(root, 'papers', 'known.md'), 'utf8'), '# From Library\n\n![x](images/lib.jpg)\n')
  assert.equal(await readFile(join(root, 'papers', 'images', 'lib.jpg'), 'utf8'), 'LIB-IMAGE')
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('并发位与文献库共用：两边同时在飞的总数不超过 resolver 的上限', async t => {
  const { root, resolver, service } = await makeService(t, { maxConcurrent: 2 })
  const gates = []
  let inFlight = 0
  let peak = 0
  const sdkParse = async input => {
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise(resolve => gates.push(resolve))
    inFlight -= 1
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'full.md'), '# ok\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
  resolver.sdkParse = sdkParse

  // 两篇走文献库那条路（resolver.add），两篇走独立解析：加起来上限仍是 2。
  const libraryPdfs = [await seedPdf(root, 'lib-a.pdf'), await seedPdf(root, 'lib-b.pdf')]
  for (const path of libraryPdfs) await resolver.add(path, 'session-1')
  await service.add([await seedPdf(root, 'tab-a.pdf'), await seedPdf(root, 'tab-b.pdf')])
  await service.startRun()

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const deadline = Date.now() + 5000
  while (inFlight < 2 && Date.now() < deadline) await wait(10)
  await wait(60)
  assert.equal(peak, 2, `同时在飞该正好等于上限 2，实际 ${peak}`)
  assert.equal(inFlight, 2)

  const pump = setInterval(() => { while (gates.length > 0) gates.shift()() }, 5)
  try {
    await resolver.queue
    await service.whenIdle()
  } finally {
    clearInterval(pump)
  }
  assert.equal(peak, 2)
  assert.equal(resolver.active, 0)
  await waitForQuietRuntime(join(root, 'runtime'))
})

test('重启对账：pending 原样停着、queued 退回待办、running 判中断 —— 都不自动花钱', async t => {
  const { root, runtime, repository, resolver } = await makeService(t)
  const pdfPath = await seedPdf(root, 'resume.pdf')
  const logger = { info() {}, warn() {}, error() {} }

  // 手写一份清单，模拟"上次退出时的现场"：待办 / 已下令 / 正在跑 各一条。
  const { RECORD_SCHEMA_VERSION } = await import('../lib/parse-export.js')
  await mkdir(runtime, { recursive: true })
  const base = { error: '', markdown: '', createdAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z' }
  await writeFile(join(runtime, 'parse-export.json'), JSON.stringify({
    schemaVersion: RECORD_SCHEMA_VERSION,
    items: [
      { ...base, id: 'pending-1', pdfPath, pdfName: 'resume.pdf', status: 'pending' },
      { ...base, id: 'queued-1', pdfPath: join(root, 'papers', 'queued.pdf'), pdfName: 'queued.pdf', status: 'queued' },
      { ...base, id: 'running-1', pdfPath: join(root, 'papers', 'other.pdf'), pdfName: 'other.pdf', status: 'running' },
    ],
  }, null, 2))

  const service2 = createParseExport({ root: runtime, repository, slots: resolver, logger })
  await service2.start()
  await service2.whenIdle()

  // 🔴 一条都不自动跑：每一次提交都会花钱，而"点开始"才是用户的授权。
  const items = service2.list().items
  assert.deepEqual(items.map(item => [item.id, item.status]).sort(), [
    ['pending-1', 'pending'],
    ['queued-1', 'pending'],
    ['running-1', 'interrupted'],
  ].sort())
  assert.match(items.find(item => item.id === 'running-1').error, /请重试/)
  // 谁都没被跑过：papers 目录里只剩种子进去的那一个 PDF，一份 md 都没有。
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual((await readdir(join(root, 'papers'))).sort(), ['resume.pdf'], '没有任何一篇被自动提交')

  // 全部重试（id 缺省）只挑能重试的两种状态，且**不碰正在跑的**（那等于重复提交远端）。
  // 这里那条中断的指向一个并不存在的 PDF —— 重排后它会**失败**留在清单里，
  // 这正是"重排确实把它又跑了一遍"的证据（不是空转）。
  const running = service2.list().items.find(item => item.id === 'running-1')
  assert.equal(running.status, 'interrupted')
  // **只**重排那一条：待办里的两条（pending-1 / queued-1）不在可重试面里。
  assert.equal((await service2.requeue()).queued, 1, '中断的那条可以重排')
  assert.equal((await service2.requeue()).queued, 0, '待办那两条不在可重试面里，再点一次不动它们')
  await service2.whenIdle()
  const retried = service2.list().items.find(item => item.id === 'running-1')
  assert.equal(retried.status, 'failed', '文件不存在 → 重排后如实失败')

  // 重复添加同一路径：一次调用里给两遍，只新增一行（手滑点两次不该得到两行）。
  const stable = await seedPdf(root, 'stable.pdf')
  const again = await service2.add([stable, stable])
  assert.equal(again.added.length, 1)
  assert.equal(again.skipped, 1)
  // 同一个路径再单独加一次也不会多一行。
  const third = await service2.add([stable])
  assert.equal(third.added.length, 0)
  assert.equal(third.skipped, 1)
  await waitForQuietRuntime(runtime)
})

test('清单文件里不该出现 ready；认不出的状态按终态收，不按"待办"收', async t => {
  const { root, runtime, repository, resolver } = await makeService(t)
  const logger = { info() {}, warn() {}, error() {} }
  await mkdir(runtime, { recursive: true })
  const { RECORD_SCHEMA_VERSION } = await import('../lib/parse-export.js')
  const base = { error: '', markdown: '', createdAt: '2026-10-10T00:00:00.000Z', updatedAt: '2026-10-10T00:00:00.000Z' }
  // 手改过的清单：一条**成功**（本不该落盘）、一条状态是乱码、一条没有状态。
  await writeFile(join(runtime, 'parse-export.json'), JSON.stringify({
    schemaVersion: RECORD_SCHEMA_VERSION,
    items: [
      { ...base, id: 'ghost-ready', pdfPath: join(root, 'papers', 'done.pdf'), pdfName: 'done.pdf', status: 'ready' },
      { ...base, id: 'garbled', pdfPath: join(root, 'papers', 'odd.pdf'), pdfName: 'odd.pdf', status: '半路出家' },
      { ...base, id: 'no-status', pdfPath: join(root, 'papers', 'bare.pdf'), pdfName: 'bare.pdf' },
    ],
  }, null, 2))

  const service = createParseExport({ root: runtime, repository, slots: resolver, logger })
  await service.start()
  await service.whenIdle()
  const statuses = service.list().items.map(item => [item.id, item.status]).sort()
  assert.deepEqual(statuses, [['garbled', 'failed'], ['ghost-ready', 'failed'], ['no-status', 'failed']].sort(),
    '认不出的状态一律按终态收 —— 显示「要重试」，而不是退回待办假装还得点一次火')
  // 🔴 一条都没跑：这几种状态都不在「开始解析」的收面里，重启不该替用户花钱。
  assert.equal(service.list().items.filter(item => item.status === 'pending').length, 0, '没有一条掉回待办')
  await waitForQuietRuntime(runtime)
})

