import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { seedStoredDocument, tempRoot, waitForQuietRuntime } from './helpers.mjs'

const pdf = marker => `%PDF-1.7 ${marker}`

/** Host double: mount the exact fetch routes and leave MinerU unconfigured. */
function host(config) {
  const routes = new Map()
  const ctx = {
    logger: { warn() {}, error() {}, info() {} },
    get() { return undefined },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }
  apply(ctx, config)
  const post = async (path, body, origin = 'http://127.0.0.1:3080') => routes.get(`${API_BASE}${path}`).fetch(new Request(`http://dsh.internal${API_BASE}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', host: '127.0.0.1:3080', origin }, body: JSON.stringify(body),
  }))
  const state = async sessionId => routes.get(`${API_BASE}/state`).fetch(new Request(`http://127.0.0.1${API_BASE}/state?sessionId=${sessionId}`)).then(async response => response.json())
  // 「选这个目录 → 拿授权 → 扫这个目录」是侧栏的真实顺序，测试里也按这条链走。
  const pick = async dir => (await (await post('/pick-folder', { sessionId: 'session-1', ...(dir === undefined ? {} : { dir }) })).json())
  const scan = async (dir, extra = {}) => {
    const { grant } = await pick(dir)
    return { response: await post('/scan', { sessionId: 'session-1', dir, grant, ...extra }), grant }
  }
  return { post, state, pick, scan }
}

/**
 * 等这个会话的全部任务落到终态（真实时间轮询，最多 15s）。
 *
 * 🔴 用 `setTimeout` 而不是 `setImmediate`：解析 worker 在等并发槽，事件循环空转推不动它。
 * 返回是否达成，调用方自行断言 —— 超时不该被静默吞掉。
 */
async function waitForJobs(state, sessionId, timeoutMs = 15000) {
  const terminal = ['ready', 'failed', 'interrupted']
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const jobs = (await state(sessionId)).jobs
    if (jobs.length > 0 && jobs.every(job => terminal.includes(job.status))) return true
    if (Date.now() > deadline) return false
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function writeTree(root, files) {
  for (const [relative, bytes] of files) {
    const path = join(root, relative)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, bytes)
  }
}

test('/pick-folder mints a scan grant, and cancelling mints nothing', async t => {
  const root = tempRoot(t, 'dsh-paper-folder-')
  const scanDir = join(root, 'papers')
  await writeTree(scanDir, [['intro.pdf', pdf('intro')]])
  let picked = scanDir
  let folderPicks = 0
  const seenDirs = []
  let releasePick
  const pickGate = new Promise(resolve => { releasePick = resolve })
  const { post, pick } = host({
    runtimeDir: join(root, 'runtime'),
    pickFolder: async ({ initialDir }) => {
      folderPicks += 1
      seenDirs.push(initialDir)
      if (folderPicks === 1) await pickGate
      return picked
    },
  })
  const waitFor = async condition => {
    const deadline = Date.now() + 5000
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('waitFor: condition not met in 5s')
      await new Promise(resolve => setImmediate(resolve))
    }
  }

  // 并发 /pick-folder 共用同一个在飞窗口(与 /pick 同一护栏)。
  const first = post('/pick-folder', { sessionId: 'session-1' })
  await waitFor(() => folderPicks === 1)
  const second = post('/pick-folder', { sessionId: 'session-1' })
  await new Promise(resolve => setImmediate(resolve))
  releasePick()
  const firstBody = await (await first).json()
  assert.deepEqual({ dir: firstBody.dir }, { dir: scanDir })
  assert.match(firstBody.grant, /^[0-9a-f-]{36}$/)
  assert.deepEqual(await (await second).json(), firstBody, '在飞窗口共用同一枚授权')
  assert.equal(folderPicks, 1)
  // 在飞 Promise 要释放:下一次点击得真的重开窗口,并换一枚新授权。
  picked = ''
  const canceled = await pick()
  assert.deepEqual(canceled, { dir: '', grant: '' })
  assert.equal(folderPicks, 2)
  assert.deepEqual(seenDirs, ['', ''])
})

test('/scan only accepts a live grant for exactly the directory it was minted for', async t => {
  const root = tempRoot(t, 'dsh-paper-folder-')
  const scanDir = join(root, 'papers')
  const elsewhere = join(root, 'elsewhere')
  await writeTree(scanDir, [['a.pdf', pdf('a')]])
  await writeTree(elsewhere, [['secret.pdf', pdf('secret')], ['nested', 'deeper.pdf']])
  const fresh = host({ runtimeDir: join(root, 'runtime'), pickFolder: async () => scanDir })
  const { post, scan, state } = fresh

  assert.deepEqual(await (await post('/scan', { sessionId: 's', dir: scanDir })).json(), { error: '扫描授权无效或已过期，请先用「选择文件夹」选一次' })
  assert.equal((await post('/scan', { sessionId: 's', dir: scanDir, grant: 'not-a-grant' })).status, 403)
  // 拿 A 目录的授权去扫 B：既不能扫成，也不能顺带把 B 的 PDF 摸出来。
  const { grant } = await scan(scanDir)
  const swapped = await post('/scan', { sessionId: 'session-1', dir: elsewhere, grant })
  assert.equal(swapped.status, 403)
  assert.match((await swapped.json()).error, /只能扫描刚才/)
  assert.deepEqual((await state('session-1')).jobs.map(job => job.pdfName), ['a.pdf'])
  // 授权会过期（TTL 由 config 缩短，测的是机制不是钟）。
  const expiring = host({
    runtimeDir: join(root, 'runtime-2'), scanGrantTtlMs: 1,
    pickFolder: async () => scanDir,
  })
  const shortGrant = (await expiring.pick()).grant
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal((await expiring.post('/scan', { sessionId: 'session-1', dir: scanDir, grant: shortGrant })).status, 403)
})

test('/scan stops at a wide-risk location until the sidebar confirms it', async t => {
  const root = tempRoot(t, 'dsh-paper-folder-')
  const risky = join(root, 'wide')
  await writeTree(risky, [['a.pdf', pdf('a')]])
  const { scan, post, pick, state } = host({
    runtimeDir: join(root, 'runtime'), pickFolder: async () => risky,
    // 把这个临时目录判成高危：测的是"先 409 再确认"这条链，不用真拿盘根做实验。
    scanRiskRoots: [{ path: risky, label: '测试用的大范围位置' }],
  })
  const { response, grant } = await scan(risky)
  assert.equal(response.status, 409)
  const refusal = await response.json()
  assert.deepEqual({ risky: refusal.risky, reason: refusal.reason, dir: refusal.dir }, { risky: true, reason: '测试用的大范围位置', dir: risky })
  assert.deepEqual((await state('session-1')).jobs, [], '确认之前一篇都不该入队')
  // 确认沿用同一枚授权（不必重开选择窗口），授权本身也回在 409 响应里带回来。
  assert.equal(refusal.grant, grant)
  const confirmed = await (await post('/scan', { sessionId: 'session-1', dir: risky, grant, confirm: true })).json()
  assert.deepEqual({ found: confirmed.found, queued: confirmed.queued }, { found: 1, queued: 1 })
  assert.ok((await pick()).grant, '再选一次会换一枚新授权')
})

test('/scan caps the failure list at 10 and reports unreadable subfolders by count', async t => {
  const root = tempRoot(t, 'dsh-paper-folder-')
  const scanDir = join(root, 'papers')
  const broken = Array.from({ length: 12 }, (_unused, index) => [`bad${index}.pdf`, 'not a pdf at all'])
  await writeTree(scanDir, broken)
  const { scan } = host({
    runtimeDir: join(root, 'runtime'),
    pickFolder: async () => scanDir,
    // 注入扫描器才能造出"读不动的子目录"：Windows 上真做一个不可读目录要靠 ACL。
    scanFolder: async dir => ({ root: dir, pdfs: broken.map(([name]) => join(dir, name)), unreadable: [{ path: join(dir, 'locked'), error: 'EACCES' }] }),
  })
  const result = await (await scan(scanDir)).response.json()
  assert.equal(result.found, 12)
  assert.equal(result.failed, 12)
  assert.equal(result.failures.length, 10, '明细只回前 10 条')
  assert.equal(result.unattached, 0)
  assert.equal(result.unreadable, 1, '不可读子目录只回计数')
  assert.equal('path' in result.failures[0], true)
})

test('/scan queues every PDF in the folder and its two sub-levels', async t => {
  const root = tempRoot(t, 'dsh-paper-folder-')
  const scanDir = join(root, 'papers')
  const knownBytes = pdf('known paper')
  const duplicateBytes = pdf('same paper twice')
  await writeTree(scanDir, [
    ['intro.pdf', pdf('intro')],
    [join('drafts', 'dup-b.pdf'), duplicateBytes],
    ['dup-a.pdf', duplicateBytes],
    ['known.pdf', knownBytes],
    ['broken.pdf', 'this is not a PDF payload'],
    [join('preprint', 'deep.pdf'), pdf('deep')],
    [join('preprint', 'notes.txt'), 'not a pdf'],
    [join('preprint', 'draft', 'deeper.pdf'), pdf('deeper')],
    [join('preprint', 'draft', 'archive', 'too-deep.pdf'), pdf('too deep')],
    [join('preprint', '$RECYCLE.BIN', 'deleted.pdf'), pdf('deleted')],
  ])
  // known.pdf 已经入库（D127/D128）：runtime 里有资产与记录，原文件还在扫描目录里 ——
  // 扫描要按内容哈希认出它并复用，而不是重新排队。
  await seedStoredDocument(root, { pdfName: 'known.pdf', pdfBytes: knownBytes, markdown: '# Known paper\n\nBody\n' })
  await writeTree(scanDir, [['known.pdf', knownBytes]])
  // 🔴 **把解析桩 gate 住**：这条用例钉的是「扫描把哪些 PDF 排进了队列」，不是 worker 的进度。
  // 但 worker 是后台跑的，本 host 又不接 MinerU —— 它一拿到任务就抛「未配置」并把 job 标 failed。
  // 从前这里没有 gate，于是「扫描返回」与「测试读 state」之间多跑了几篇，
  // `progress.finished` 就从 1 变成 1+N；单跑永远绿、全量并发时偶发红（worker 跑得慢一点就赢）。
  // 现在前半段 worker 停在 gate 上，断言测的确实是扫描本身；末尾再放行，让它照常落到终态。
  let releaseParse
  const parseGate = new Promise(resolve => { releaseParse = resolve })
  // MinerU 配一个假 Key：`sdkConfig` 为空时 worker 根本不进解析桩（直接判未配置），
  // gate 也就无从谈起。桩本身不会发任何网络请求。
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const { post, scan, state } = host({
    runtimeDir: join(root, 'runtime'),
    // 替身按"窗口在请求给的目录打开、用户就选了它"来演，这样 scan(任意目录) 拿到的是该目录的授权。
    pickFolder: async ({ initialDir }) => initialDir || scanDir,
    sdkParse: async () => {
      await parseGate
      throw new Error('用例只关心入队，不需要真的解析')
    },
  })

  assert.deepEqual(await (await post('/scan', { sessionId: 'session-1' })).json(), { error: '扫描授权无效或已过期，请先用「选择文件夹」选一次' })
  assert.equal((await scan(join(root, 'missing'))).response.status, 404)
  assert.equal((await scan(join(scanDir, 'intro.pdf'))).response.status, 400)
  assert.equal((await post('/scan', { sessionId: 'session-1', dir: scanDir, grant: 'x' }, 'http://evil.example')).status, 403)

  const counts = result => ({ dir: result.dir, found: result.found, reused: result.reused, queued: result.queued, blocked: result.blocked, failed: result.failed })
  const scanned = await (await scan(scanDir)).response.json()
  // 计数按"文件"口径,found = reused + queued + blocked + failed 恒成立:两个副本各算一次入队,
  // 但它们在队列里是同一篇论文(下面用 jobs 与 documentId 去重把这件事钉住)。
  assert.deepEqual(counts(scanned), { dir: scanDir, found: 7, reused: 1, queued: 5, blocked: 0, failed: 1 })
  assert.equal(scanned.unattached, 0)
  assert.equal(scanned.unreadable, 0)
  assert.equal(scanned.failures.length, 1)
  assert.equal(scanned.failures[0].path, join(scanDir, 'broken.pdf'))
  assert.match(scanned.failures[0].error, /不是有效 PDF/)

  const shown = await state('session-1')
  // 只有已就绪的那篇成为论文卡片;排队中的还是任务卡片(解析完才有 document 记录)。
  assert.equal(shown.documents.length, 1)
  assert.equal(shown.documents[0].pdfName, 'known.pdf')
  assert.equal(shown.documents[0].markdownPath, join(root, 'runtime', 'library', shown.documents[0].id, 'known.md'))
  assert.equal(shown.jobs.length, 5)
  assert.equal(new Set(shown.jobs.map(job => job.documentId)).size, 5, '两个副本只算一篇论文')
  assert.equal(shown.progress.total, 5)
  assert.equal(shown.progress.finished, 1)
  const queuedNames = shown.jobs.filter(job => ['queued', 'running', 'failed'].includes(job.status)).map(job => job.pdfName)
  for (const name of ['intro.pdf', 'deep.pdf', 'deeper.pdf']) assert.ok(queuedNames.includes(name), `${name} 未进入队列`)
  assert.equal(queuedNames.filter(name => name.startsWith('dup-')).length, 1)
  assert.equal(queuedNames.some(name => ['too-deep.pdf', 'deleted.pdf'].includes(name)), false)

  // 再扫同一文件夹:计数不变(已就绪的仍复用,未完成的重新排队),也不会多出论文记录。
  assert.deepEqual(counts(await (await scan(scanDir)).response.json()), counts(scanned))
  assert.equal((await state('session-1')).documents.length, 1)

  // 🔴 收尾：本轮进队的 5 篇解析任务都是后台跑的，每一篇落定时 worker 还要写一次 state.json
  // 并 compact。不等它们落定就结束，tempRoot 的清理会先删目录，那次迟到的 rename 变成
  // unhandledRejection —— 整文件判失败、表现为随机红（open-reader 里已实测复现同一条根因）。
  //
  // 用**真实时间**轮询而不是 setImmediate：worker 在等并发槽，事件循环空转推不动它。
  // 前半段它们被 gate 挂着，这里放行；桩随即抛错，5 篇一起落 failed，最长也就几秒。
  releaseParse()
  const settled = await waitForJobs(state, 'session-1')
  assert.equal(settled, true, '扫描进队的任务都应当落到终态')
  // 再等彻底静默：终态只是第一遍写盘，compact 那遍还在飞（见 helpers 的 waitForQuietRuntime）。
  assert.equal(await waitForQuietRuntime(join(root, 'runtime')), true, '运行时应当在超时前静默')
})
