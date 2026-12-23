/**
 * 章节树**现读盘**(用户截图报过:抽屉里每一篇都写「没有可用的章节树」)。
 *
 * 风险点:
 *   1. `outlineText` 是**不落盘的缓存字段** —— storage 的 writeArchivedRecord 显式摘掉它、
 *      compact() 还会从冷归档里 delete 它,所以任何一篇的 state.json 记录上都没有这个键。
 *      宿主若照抄记录上的字段,每一篇的抽屉都会显示「没有可用的章节树」,而且**只有真打开
 *      抽屉才看得见** —— 单测若给 /state 喂一个带 outlineText 的夹具,这个缺陷永远抓不到。
 *      所以这里的夹具走 seedStoredDocument:它落的正是生产条件的记录(无 outlineText 键)。
 *   2. 读不出来(文件被删 / 权限)是**降级**,不是 500:抽屉空着,阅读器照旧能打开。
 *   3. 章节树不止喂抽屉:选中内容注入(selection-message 的「章节树：」段)与导出 HTML 的
 *      「章节目录」一节都吃它 —— 三处都从同一个源头读,才不会出现"抽屉有、导出没有"。
 */
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { parseOutlineFile } from '../lib/outline.js'
import { seedStoredDocument, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** 盘上那份章节树的正文(seedStoredDocument 固定写这一串,末尾带换行)。 */
const OUTLINE = '- Published outline'

/**
 * Host double。与 open-reader.test.js 那份同法,多收一条 `get`:`/select-ask` 的投递
 * 要经 ctx.get('agents') 拿当前会话的 agent,收下每条 followup 才断言得了"章节树真的进了消息"。
 */
function host(root) {
  const routes = new Map()
  const followed = []
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get(name) {
      if (name !== 'agents') return undefined
      return { get: id => (id === 'session-1' ? { followup: message => followed.push(message) } : undefined) }
    },
    on() { return () => {} },
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, {
    runtimeDir: join(root, 'runtime'),
    // 🔴 这条用例不解析任何 PDF,但仍要压住 D156 的自动改名:那条路会 spawn 真 uvx。
    readPdfMetadata: async () => ({ title: '', author: '', created: '', available: true }),
  })
  const call = (method, path, body) => routes.get(`${API_BASE}${path.split('?')[0]}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }))
  return { call, followed, quiet: () => waitForQuietRuntime(join(root, 'runtime')) }
}

test('章节树现读盘:记录上没有 outlineText,抽屉/注入/导出三处仍拿到盘上那份', async t => {
  const root = tempRoot(t, 'dsh-paper-outline-')
  const { documentId, statePath } = await seedStoredDocument(root, { pdfName: 'outline.pdf' })
  const { call, followed, quiet } = host(root)

  // 夹具先自证:盘上的记录**没有** outlineText 这个键 —— 这正是生产条件的记录。
  const stored = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(Object.hasOwn(stored.documents[documentId], 'outlineText'), false,
    '夹具必须复刻生产记录:outlineText 是不落盘的缓存字段')

  // ① 阅读器数据面:抽屉读的就是它。
  const reader = await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)
  assert.equal(reader.status, 200)
  const readerBody = await reader.json()
  assert.equal(readerBody.outlineText, OUTLINE, '章节树要现读盘,而不是照抄记录上的空字段')

  // ② 选中内容注入:消息里那一段「章节树：」同源。
  const asked = await call('POST', '/select-ask', { sessionId: 'session-1', documentId, quote: '选中的那句话' })
  assert.equal(asked.status, 200)
  assert.equal(followed.length, 1)
  const message = followed[0].content[0].text
  assert.ok(message.includes('章节树：\n' + OUTLINE), '注入消息里的章节树要来自盘上那份')
  assert.ok(!message.includes('没有可用的章节树'), '有目录时说没有目录,等于把读者引到错的地方')

  // ③ 导出 HTML:离线产物里的「章节目录」一节。
  const html = await (await call('POST', '/export', { documentId, action: 'html' })).json()
  assert.equal(html.format, 'html')
  assert.ok(html.text.includes('<h3>章节目录</h3>'), '导出要带章节目录一节')
  assert.ok(html.text.includes(OUTLINE), '那一节的正文是盘上那份章节树')

  // ④ 章节树文件没了 = **降级**,不是 500:抽屉空着,阅读器与导出都还能用。
  await rm(join(root, 'runtime', 'library', documentId, 'outline.outline.md'), { force: true })
  const degraded = await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)
  assert.equal(degraded.status, 200, '读不到章节树不该让阅读器打不开')
  assert.equal((await degraded.json()).outlineText, '')
  const degradedHtml = await (await call('POST', '/export', { documentId, action: 'html' })).json()
  assert.equal(degradedHtml.text.includes('<h3>章节目录</h3>'), false, '没有目录时整节不出现,不留空壳')

  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})

/**
 * F38：同版本的目录侧车不随当前解析块更新。
 *
 * 目录由 Markdown + 块列表渲染。只换掉 content.json 里的标题（Markdown 一字不动、算法版本
 * 也没变），盘上那份旧目录过去照样被接受 —— 于是**页面**（抽屉/阅读器）与**导出**留着旧标题，
 * 而同一时刻按当前块重算的工具路径已经是新标题，两处对不上。修法是给目录头记输入修订身份。
 *
 * 这条用例同时核对四处：阅读器数据面、侧栏 /state、导出 HTML、磁盘侧车。
 */
test('换掉块列表里的标题后,页面、导出与磁盘侧车一起换成新标题（F38）', async t => {
  const root = tempRoot(t, 'dsh-paper-outline-f38-')
  const contentWith = title => JSON.stringify([
    { type: 'text', text: 'Paper', text_level: 1, page_idx: 0 },
    { type: 'text', text: title, text_level: 1, page_idx: 0 },
    { type: 'text', text: 'body', page_idx: 0 },
  ])
  const { documentId, contentPath, assetsDir, statePath } = await seedStoredDocument(root, {
    pdfName: 'f38.pdf',
    markdown: '# Paper\nbody\n',
    contentList: JSON.parse(contentWith('1 Results')),
  })
  // /state 只回**本会话关联**的论文；侧栏那一面必须先把这篇挂进会话。
  const stored = JSON.parse(await readFile(statePath, 'utf8'))
  stored.selections['session-1'] = { documentIds: [documentId], desired: [], delivered: [] }
  await writeFile(statePath, JSON.stringify(stored, null, 2))
  const { call, quiet } = host(root)

  // 只改块列表：Markdown、目录文件本身、算法版本都没动。
  await writeFile(contentPath, contentWith('1 Completely Revised Findings'))

  const readerBody = await (await call('GET', `/reader?sessionId=session-1&documentId=${documentId}`)).json()
  assert.match(readerBody.outlineText, /1 Completely Revised Findings/, '阅读器读到当前块产出的目录')
  assert.ok(!readerBody.outlineText.includes('1 Results'), '旧标题不能留在页面目录里')

  const stateBody = await (await call('GET', `/state?sessionId=session-1`)).json()
  const sidebar = stateBody.documents.find(document => document.id === documentId)
  assert.match(sidebar.outlineText, /1 Completely Revised Findings/, '侧栏 /state 同一份目录')

  const html = await (await call('POST', '/export', { documentId, action: 'html' })).json()
  assert.match(html.text, /1 Completely Revised Findings/, '导出带新标题')
  assert.ok(!html.text.includes('1 Results'), '导出不能同时留着旧标题')

  const onDisk = parseOutlineFile(await readFile(join(assetsDir, 'f38.outline.md'), 'utf8'))
  assert.match(onDisk.text, /1 Completely Revised Findings/, '磁盘侧车同步更新')
  assert.match(onDisk.revision, /^[0-9a-f]{16}$/, '更新后的侧车带当前输入的修订身份')

  assert.equal(await quiet(), true, '运行时应当在超时前静默')
})
