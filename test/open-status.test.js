/**
 * 「打开论文 → 未读变在读」的宿主语义（用户裁定：只推不改退，且只发一次写请求）。
 *
 * 宿主侧只看三件事：unread 推成 reading、read/reading 不动、advanceStatus 缺省时行为与之前一致。
 * 「只发一次请求」在客户端侧钉（test/library-view.test.js）。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot } from './helpers.mjs'

const A = 'a'.repeat(64)

/** 宿主替身：只挂精确路由（与 batch-api.test.js 同法）。 */
function host(config) {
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
  const call = async (method, path, body) => {
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { post: (path, body) => call('POST', path, body) }
}

/** 种一篇文档 + 一个已知状态的条目文件。 */
async function seed(t, status) {
  const root = tempRoot(t, 'dsh-paper-open-')
  const repository = new PaperRepository(join(root, 'runtime'))
  const dir = join(root, 'runtime', 'library', A)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'paper.md'), '# A\n正文\n')
  await writeFile(join(dir, 'paper.outline.md'), '- A\n')
  await writeFile(join(dir, 'paper.item.json'), JSON.stringify({
    schemaVersion: 1, starred: false, pinned: false, status, tags: [], added: '2026-10-01T00:00:00.000Z',
    lastOpened: null, progress: null, trashed: false, trashedAt: null,
  }))
  await repository.update(state => {
    // 🔴 必须是 sidecar 形态：itemPathOf 对非 sidecar 记录返回 ''（那条分支连条目都不写），
    // 用 legacy 形态种进来会把"打开即在读"这条路径整个绕过去，用例就永远是绿的。
    state.documents[A] = {
      id: A,
      pdfName: 'paper.pdf',
      pdfPath: join(dir, 'paper.pdf'),
      readyAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      hidden: false,
      artifact: {
        kind: 'sidecar',
        base: 'pdf-directory',
        markdownPath: 'paper.md',
        outlinePath: 'paper.outline.md',
        manifestPath: 'paper.dsh-paper.json',
      },
    }
    state.selections['session-1'] = { documentIds: [A], desired: [], delivered: [], deliveredUnavailable: [] }
  })
  return { root, api: host({ runtimeDir: join(root, 'runtime') }), itemPath: join(dir, 'paper.item.json') }
}

const itemOf = async path => JSON.parse(await readFile(path, 'utf8'))

test('未读 → 在读：打开时带上 advanceStatus，同一次写里既记时间又推状态', async t => {
  const { api, itemPath } = await seed(t, 'unread')
  const result = await api.post('/library', { documentId: A, action: 'opened', advanceStatus: true })
  assert.equal(result.status, 200)
  assert.equal(result.body.item.status, 'reading')
  const stored = await itemOf(itemPath)
  assert.equal(stored.status, 'reading')
  assert.equal(typeof stored.lastOpened, 'string', '「最近打开」照旧记')
})

test('只推不改退：已读的保持已读，在读的还是在读', async t => {
  for (const status of ['read', 'reading']) {
    const { api, itemPath } = await seed(t, status)
    const result = await api.post('/library', { documentId: A, action: 'opened', advanceStatus: true })
    assert.equal(result.body.item.status, status, `${status} 不该被打开动作改掉`)
    assert.equal((await itemOf(itemPath)).status, status)
  }
})

test('不带 advanceStatus 时行为与之前逐字一致（只记最近打开）', async t => {
  const { api, itemPath } = await seed(t, 'unread')
  const result = await api.post('/library', { documentId: A, action: 'opened' })
  assert.equal(result.body.item.status, 'unread', '老客户端不该被动改状态')
  assert.equal(typeof (await itemOf(itemPath)).lastOpened, 'string')
})
