/**
 * 分页响应的附带字段 + 年份排序的真实路由行为。
 *
 * 🔴 起因是一个**静默退化**：`GET /library` 的两个分支都走 `libraryView({ ... })`（allIds 与普通分页），
 * 而 `sortModes` 只写在「不传 list」那条**死分支**上 —— 客户端拿到 undefined 就退回 `['added']`，
 * 排序下拉里只剩「最近加入」，「标题」「最近打开」再也没出现过，且一条报错都没有。
 * 界面侧的用例给的是替身桩（桩自己带 sortModes），所以只有打真路由才抓得住。
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)
const D = 'd'.repeat(64)

function host(runtime) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, { runtimeDir: runtime })
  const call = async (method, path, body) => {
    const [routePath] = path.split('?')
    const response = await routes.get(API_BASE + routePath).fetch(new Request('http://127.0.0.1' + API_BASE + path, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body) }
}

/** 一页的查询串，与面板 `libraryPageUrl` 同形（selection/tags 都是 JSON）。 */
const page = extra => '/library?' + new URLSearchParams({
  page: '1',
  limit: '10',
  offset: '0',
  selection: JSON.stringify({ kind: 'view', name: 'all' }),
  status: '',
  tags: JSON.stringify([]),
  query: '',
  ...extra,
}).toString()

/**
 * 四篇 sidecar：A 2012、B 2020、C 没有年份、D 1999。
 *
 * 年份挂在**记录**上（与 `libraryItems` 读的 `document.year ?? raw.year` 同一处），
 * 不靠 manifest 的元数据 —— 这条用例要测排序，不是测清单解析。
 */
async function seed(t) {
  const root = tempRoot(t, 'dsh-paper-sort-routes-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const years = { [A]: '2012', [B]: '2020', [C]: '', [D]: '1999' }
  for (const id of [A, B, C, D]) {
    const dir = join(runtime, 'library', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'paper.md'), '<!-- b:p1-h1 -->\n# 标题\n')
    await writeFile(join(dir, 'paper.outline.md'), '- 标题 [b:p1-h1 .. b:p1-h1]\n')
    await writeFile(join(dir, 'paper.item.json'), JSON.stringify({
      schemaVersion: 1, starred: false, pinned: false, status: 'unread', tags: [],
      added: '2026-10-0' + (id === A ? '1' : id === B ? '2' : id === C ? '3' : '4') + 'T00:00:00.000Z',
      lastOpened: null, progress: null, trashed: false, trashedAt: null,
    }))
  }
  await repository.update(state => {
    for (const id of [A, B, C, D]) {
      const dir = join(runtime, 'library', id)
      state.documents[id] = {
        id,
        pdfName: id + '.pdf',
        year: years[id],
        pdfPath: join(dir, 'paper.pdf'),
        readyAt: '2026-10-01T00:00:00.000Z',
        lastUsedAt: '2026-10-01T00:00:00.000Z',
        hidden: false,
        artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
      }
    }
  })
  return { runtime }
}

test('分页响应与整库响应给同一份附带字段：sortModes 少一个，界面就少一项且不报错', async t => {
  const { runtime } = await seed(t)
  const api = host(runtime)
  const response = await api.get(page())
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.sortModes, ['added', 'title', 'opened', 'year-desc', 'year-asc'],
    '分页分支也必须带 sortModes —— 客户端只读这一份')
  assert.deepEqual(response.body.readStatuses, ['unread', 'reading', 'read'])
  assert.ok(Array.isArray(response.body.viewKeys) && response.body.viewKeys.includes('all'), 'viewKeys 同样别漏')
  assert.equal(response.body.paged, true)
  await waitForQuietRuntime(runtime)
})

test('真实路由的年份排序：降序 / 升序都按出版年份，缺年份两个方向都垫底', async t => {
  const { runtime } = await seed(t)
  const api = host(runtime)
  const names = async sort => (await api.get(page({ sort }))).body.items.map(row => row.pdfName).join(' ')
  assert.equal(await names('year-desc'), B + '.pdf ' + A + '.pdf ' + D + '.pdf ' + C + '.pdf', '新 → 旧')
  assert.equal(await names('year-asc'), D + '.pdf ' + A + '.pdf ' + B + '.pdf ' + C + '.pdf', '旧 → 新')
  // added 是「新在前」：D 最新（10-04）→ A 最旧（10-01）。
  assert.equal(await names('added'), D + '.pdf ' + C + '.pdf ' + B + '.pdf ' + A + '.pdf', '别的排序不受影响')
  assert.equal((await api.get(page({ sort: 'year' }))).body.items.length, 4, '认不出的 sort 退回全局设置，而不是整页空掉')
  await waitForQuietRuntime(runtime)
})

test('年份排序会落成全局偏好：POST sort 之后不带 sort 的请求就按它排', async t => {
  const { runtime } = await seed(t)
  const api = host(runtime)
  const saved = await api.post('/library', { action: 'sort', sort: 'year-asc' })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.library.sort, 'year-asc', '落盘的偏好就是两档之一')
  const names = (await api.get(page())).body.items.map(row => row.pdfName).join(' ')
  assert.equal(names, D + '.pdf ' + A + '.pdf ' + B + '.pdf ' + C + '.pdf')
  const refused = await api.post('/library', { action: 'sort', sort: 'year' })
  assert.equal(refused.status, 400, '没这个方式就拒绝，不许静默落成别的值')
  await waitForQuietRuntime(runtime)
})
