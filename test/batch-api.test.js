/**
 * 批量注入 / 批量删除的宿主语义。
 *
 * 侧栏的鼠标滑动多选会把几十上百个论文 ID 放进同一个请求,所以这里把三件事钉住:
 * 逐篇判定(不可用的那篇不能拖累其余)、整批一次状态写入、以及计数与失败明细的口径;
 * 同时钉住单篇 `documentId` 的老写法不受影响。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot } from './helpers.mjs'

const hash = letter => letter.repeat(64)
const A = hash('a')
const B = hash('b')
const EMPTY = hash('c')
const ELSEWHERE = hash('d')

/** 宿主替身:只挂精确路由,批量语义用不到工具注册与 MinerU。 */
function host(config) {
  const routes = new Map()
  const stackLogs = []
  apply({
    logger: { info() {}, warn() {}, error: message => stackLogs.push(String(message)) },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const call = async (method, path, body) => {
    // 路由表按精确路径登记,查询串只在请求 URL 上带。
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return {
    post: (path, body) => call('POST', path, body),
    state: async sessionId => (await call('GET', `/state?sessionId=${sessionId}`)).body,
    stackLogs,
  }
}

/**
 * 两篇可注入论文 + 一篇空 Markdown + 一篇只挂在别的会话上的论文。
 *
 * Markdown 与 outline 都给绝对路径(legacy 形态,`hydrateDocument` 原样透传),这样
 * 种子不必经过 MinerU 与 `analysis/` 清单——批量语义只关心逐篇判定和一次状态写入。
 */
async function seedPapers(root) {
  await mkdir(root, { recursive: true })
  const repository = new PaperRepository(join(root, 'runtime'))
  const ready = async (id, markdown, extra = {}) => {
    await writeFile(join(root, `${id}.md`), markdown)
    await writeFile(join(root, `${id}.outline.md`), `- ${id} 章节\n`)
    return {
      id,
      pdfPath: join(root, `${id}.pdf`),
      pdfName: `${id.slice(0, 2)}.pdf`,
      markdownPath: join(root, `${id}.md`),
      outlinePath: join(root, `${id}.outline.md`),
      readyAt: '2026-09-21T00:00:00.000Z',
      lastUsedAt: '2026-09-21T00:00:00.000Z',
      hidden: false,
      ...extra,
    }
  }
  const documents = [
    await ready(A, '# A\n正文\n'),
    await ready(B, '# B\n正文\n'),
    await ready(EMPTY, '   \n'),
    await ready(ELSEWHERE, '# D\n正文\n'),
  ]
  await repository.update(state => {
    for (const document of documents) state.documents[document.id] = document
    state.selections['session-1'] = { documentIds: [A, B, EMPTY], desired: [], delivered: [], deliveredUnavailable: [] }
    state.selections['session-2'] = { documentIds: [ELSEWHERE], desired: [], delivered: [] }
  })
  return { repository, statePath: join(root, 'runtime', 'state.json') }
}

const open = async t => {
  const root = tempRoot(t, 'dsh-paper-batch-')
  const seeded = await seedPapers(root)
  return { ...seeded, ...host({ runtimeDir: join(root, 'runtime') }) }
}

const stored = path => readFile(path, 'utf8').then(JSON.parse)

/**
 * 把"整批只写一次状态"钉成断言,而不是 README 里的一句承诺。
 *
 * `apply` 自建 PaperRepository,没有注入缝,所以按类打补丁数 `update` 调用次数;
 * 判定阶段只读快照,写入只应该发生一次。
 */
function countStateWrites(t) {
  const real = PaperRepository.prototype.update
  const calls = { count: 0, run: null }
  let interrupting = false
  PaperRepository.prototype.update = async function patched(mutator) {
    if (interrupting) return real.call(this, mutator) // 插队的那次写入是"另一个宿主",不计入本请求
    calls.count += 1
    const interruption = calls.run
    calls.run = null
    if (interruption) {
      interrupting = true
      try { await interruption() } finally { interrupting = false }
    }
    return real.call(this, mutator)
  }
  t.after(() => { PaperRepository.prototype.update = real })
  return calls
}

test('a paper deleted by another host during the judging window never lands in desired', async t => {
  const root = tempRoot(t, 'dsh-paper-batch-race-')
  const seeded = await seedPapers(root)
  const api = host({ runtimeDir: join(root, 'runtime') })
  await api.state('session-1')
  // web 与 desktop 两面共用同一份 runtime 状态(AGENTS.md §1):"读完 → 落盘"之间
  // 另一个宿主完全可能把论文整个删掉。判定阶段读多少篇,这个窗口就有多宽。
  //
  // 🔴 D176 之后这条只对**记录消失**成立:会话归属不再是判定条件(注入即关联),
  // 所以摘关联那一半由下面那条用例正面钉住。
  const other = new PaperRepository(join(root, 'runtime'))
  const writes = countStateWrites(t)
  writes.run = () => other.update(state => {
    delete state.documents[A]
  })
  const response = await api.post('/selection', { sessionId: 'session-1', documentIds: [A, B], selected: true })
  assert.equal(writes.count, 1, '插队必须正好落在批量写入之前')
  assert.equal(response.status, 200)
  assert.equal(response.body.updated, 1, '记录在判定窗口里被删掉的那篇不能算已注入')
  assert.deepEqual(response.body.failures.map(failure => [failure.documentId, failure.error]), [[A, '论文已被移除']])
  assert.deepEqual((await api.state('session-1')).selection.desired, [B], '悬空 desired 会让模型收到面板上并不存在的论文')
})

test('原型键不会被当成会话 id：__proto__ / constructor / prototype 一律 400', async t => {
  const root = tempRoot(t, 'dsh-paper-proto-keys-')
  const seeded = await seedPapers(root)
  const api = host({ runtimeDir: join(root, 'runtime') })

  // 回归：这三个词都能过 validId 的字符集正则，但把它们当 state.selections 的键时，
  // `__proto__` 的赋值写的是原型而不是自有属性 —— 本次写入静默丢失（不落盘），
  // 而同一进程里再读又拿得到，看起来像存住了。真实会话 id 形如 session-…，不会长这样。
  for (const sessionId of ['__proto__', 'constructor', 'prototype']) {
    const response = await api.post('/selection', { sessionId, documentIds: [A], selected: true })
    assert.equal(response.status, 400, sessionId + ' 必须被拒')
    assert.match(response.body.error, /选择参数无效/)
  }

  // 被拒之后原型没有被污染：selections 仍是普通空对象，A 没有被挂到任何会话上。
  const state = await seeded.repository.snapshot()
  assert.equal(Object.getPrototypeOf(state.selections), Object.prototype, '原型不得被改写')
  assert.deepEqual(Object.keys(state.selections).sort(), ['session-1', 'session-2'], '只留下种子那两个会话')
})

test('selecting a hundred papers writes the state once, not a hundred times', async t => {
  const root = tempRoot(t, 'dsh-paper-batch-writes-')
  const seeded = await seedPapers(root)
  // 再补 97 篇可直接注入的论文,凑成一次真实的批量规模(id 取 2 位十六进制重复 32 次,互不相同)。
  const extra = Array.from({ length: 97 }, (_, index) => index.toString(16).padStart(2, '0').repeat(32))
  for (const id of extra) {
    await writeFile(join(root, `${id}.md`), `# ${id.slice(0, 2)}\n正文\n`)
    await writeFile(join(root, `${id}.outline.md`), `- ${id.slice(0, 2)} 章节\n`)
  }
  await seeded.repository.update(state => {
    for (const id of extra) {
      state.documents[id] = {
        id,
        pdfPath: join(root, `${id}.pdf`),
        pdfName: `${id.slice(0, 2)}.pdf`,
        markdownPath: join(root, `${id}.md`),
        outlinePath: join(root, `${id}.outline.md`),
        readyAt: '2026-09-21T00:00:00.000Z',
        hidden: false,
      }
    }
    state.selections['session-1'].documentIds = [...state.selections['session-1'].documentIds, ...extra]
  })
  const api = host({ runtimeDir: join(root, 'runtime') })
  await api.state('session-1') // 先等启动恢复的写入(recovery / migration / compact)落定
  const writes = countStateWrites(t)
  writes.count = 0
  const response = await api.post('/selection', { sessionId: 'session-1', documentIds: [A, B, ...extra], selected: true })
  assert.equal(response.status, 200)
  assert.equal(response.body.updated, 99)
  assert.equal(writes.count, 1, `整批注入只允许一次状态写入,实际 ${writes.count} 次`)
  const deletion = await api.post('/delete', { sessionId: 'session-1', documentIds: [A, B, ...extra] })
  assert.equal(deletion.status, 200)
  assert.equal(deletion.body.removed, 99)
  // 删除多一步批末 compact,所以是 1+2 次而不是 99×2。
  assert.equal(writes.count, 3, `批量删除 = 一次关联写入 + 一次整理,实际又多写了 ${writes.count - 3} 次`)
})

test('batch injection judges every paper on its own and writes the state once', async t => {
  const api = await open(t)
  // ELSEWHERE 只挂在 session-2:它有合法 ID、记录也在。D176 之后它照样能被本会话注入 ——
  // 注入即关联,归属是这次动作建立的结果,不是前置条件(唯一的失败原因只剩「Markdown 为空」)。
  const response = await api.post('/selection', { sessionId: 'session-1', documentIds: [A, B, EMPTY, ELSEWHERE], selected: true })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.selection.desired.sort(), [A, B, ELSEWHERE])
  assert.deepEqual({ updated: response.body.updated, unchanged: response.body.unchanged, skipped: response.body.skipped }, { updated: 3, unchanged: 0, skipped: 1 })
  // 一篇都判定不过也要说清是哪几篇、为什么。
  assert.deepEqual(response.body.failures.map(failure => failure.error), ['Markdown 不存在或为空，不能注入'])
  assert.equal(response.body.failures[0]?.pdfName, `${EMPTY.slice(0, 2)}.pdf`)
  assert.deepEqual((await api.state('session-1')).selection.desired.sort(), [A, B, ELSEWHERE])
  // 重复注入同一批:宿主报 updated 0、unchanged 2,侧栏才不会说"又注入了 2 篇"。
  const again = await api.post('/selection', { sessionId: 'session-1', documentIds: [A, B], selected: true })
  assert.deepEqual({ updated: again.body.updated, unchanged: again.body.unchanged, skipped: again.body.skipped }, { updated: 0, unchanged: 2, skipped: 0 })
  // 取消注入按整批摘掉,与逐篇点"取消注入"同一结果。ELSEWHERE 这一轮也被注入了(D176),
  // 所以只摘 A B 之后它还留在集合里 —— 取消注入**不动关联**,它仍在 session-1 侧栏。
  const canceled = await api.post('/selection', { sessionId: 'session-1', documentIds: [A, B], selected: false })
  assert.deepEqual(canceled.body.selection.desired, [ELSEWHERE])
  assert.equal(canceled.body.updated, 2)
})

test('a batch whose every paper is rejected keeps the single-paper error status', async t => {
  const api = await open(t)
  const blocked = await api.post('/selection', { sessionId: 'session-1', documentIds: [EMPTY], selected: true })
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /Markdown 不存在或为空/)
  assert.deepEqual((await api.state('session-1')).selection.desired, [], '被拒的一批不能留下悬空 desired')
})

test('injecting a paper that lives in another session attaches it here first（D176）', async t => {
  const api = await open(t)
  // 旧口径在这里回 409「论文不在当前会话侧栏」,而 /reader 是**库级**查找 ——
  // 从全局文献库打开论文再点注入必然被拒,且按钮没有任何反馈(用户报的「注入按钮点击无反应」)。
  const elsewhere = await api.post('/selection', { sessionId: 'session-1', documentIds: [ELSEWHERE], selected: true })
  assert.equal(elsewhere.status, 200)
  assert.equal(elsewhere.body.updated, 1)
  assert.deepEqual(elsewhere.body.selection.desired, [ELSEWHERE])
  const state = await stored(api.statePath)
  assert.ok(state.selections['session-1'].documentIds.includes(ELSEWHERE), '注入要把它挂到本会话')
  assert.ok(state.selections['session-2'].documentIds.includes(ELSEWHERE), '别的会话的归属不受影响')
  // 放宽的边界是「本机库里有没有」,不是「id 合法就行」:记录根本不存在仍然拒。
  const ghost = await api.post('/selection', { sessionId: 'session-1', documentIds: ['f'.repeat(64)], selected: true })
  assert.equal(ghost.status, 409)
  assert.match(ghost.body.error, /不在本机文献库/)
})

test('batch delete detaches the whole set and leaves other sessions and analysis results alone', async t => {
  const api = await open(t)
  await api.post('/selection', { sessionId: 'session-1', documentIds: [A, B], selected: true })
  const response = await api.post('/delete', { sessionId: 'session-1', documentIds: [B, ELSEWHERE] })
  assert.equal(response.status, 200)
  assert.deepEqual({ ok: response.body.ok, removed: response.body.removed, skipped: response.body.skipped }, { ok: true, removed: 1, skipped: 1 })
  assert.match(response.body.failures[0].error, /不在当前会话侧栏/)
  const state = await stored(api.statePath)
  assert.deepEqual(state.selections['session-1'].documentIds, [A, EMPTY])
  assert.deepEqual(state.selections['session-1'].desired, [A], '删除的那篇要同时从注入集合里消失')
  // 摘关联只改本会话的关联与注入状态:别再没人关联的论文转冷,记录本身原样留着。
  assert.equal(state.documents[B].hidden, true)
  assert.equal(state.documents[B].markdownPath.endsWith(`${B}.md`), true, '摘关联不碰磁盘路径')
  assert.equal(state.documents[ELSEWHERE].hidden, false, '被拒的论文不受影响')
  await api.post('/delete', { sessionId: 'session-2', documentIds: [ELSEWHERE] })
  const after = await stored(api.statePath)
  assert.equal(after.documents[ELSEWHERE].hidden, true)
  assert.equal(after.documents[A].hidden, false, '仍挂在 session-1 上的论文保持热记录')
  // 摘关联不碰磁盘上的解析结果。
  assert.match(await readFile(join(api.statePath, '..', '..', `${B}.md`), 'utf8'), /正文/)
})

test('malformed batches are rejected as 400 without a host-side stack trace', async t => {
  const api = await open(t)
  const cases = [
    [{ sessionId: 'session-1', documentIds: 'x', selected: true }, /未选择论文|论文 ID 无效/],
    [{ sessionId: 'session-1', documentIds: [], selected: true }, /未选择论文/],
    [{ sessionId: 'session-1', documentIds: ['not-a-hash'], selected: true }, /论文 ID 无效/],
    [{ sessionId: 'session-1', documentIds: [A, B], selected: true, documentId: A }, /不能同时给出/],
    [{ sessionId: 'session-1', documentIds: Array.from({ length: 501 }, (_, index) => hash('0123456789abcdef')[index % 16].repeat(64)), selected: true }, /一次最多处理 500 篇/],
    [{ sessionId: 'session-1', selected: true }, /未选择论文/],
  ]
  for (const [body, pattern] of cases) {
    const selection = await api.post('/selection', body)
    assert.equal(selection.status, 400, JSON.stringify(body))
    assert.match(selection.body.error, pattern)
    // 同一批入参喂给 /delete(它只多一个 selected 字段的差别),两条端点都要拒。
    const { selected, ...ids } = body
    const deletion = await api.post('/delete', ids)
    assert.equal(deletion.status, 400, JSON.stringify(body))
  }
  assert.deepEqual((await api.state('session-1')).selection.desired, [], '被拒的请求不能改动注入集合')
  assert.deepEqual(api.stackLogs, [], '4xx 拒绝不该往宿主日志写错误栈')
})

test('the single documentId form still behaves exactly as before', async t => {
  const api = await open(t)
  const selected = await api.post('/selection', { sessionId: 'session-1', documentId: A, selected: true })
  assert.equal(selected.status, 200)
  assert.deepEqual(selected.body.selection.desired, [A])
  assert.equal(selected.body.updated, 1)
  const rejected = await api.post('/selection', { sessionId: 'session-1', documentId: 'not-a-hash', selected: true })
  assert.equal(rejected.status, 400)
  const removed = await api.post('/delete', { sessionId: 'session-1', documentId: A })
  assert.equal(removed.status, 200)
  assert.equal(removed.body.removed, 1)
  assert.deepEqual((await api.state('session-1')).selection.documentIds, [B, EMPTY])
})
