/**
 * CR-01：`.item.json` 孤儿合并与读路径纯读。
 * 现役对布尔/status 权威；标签并集；写前严格校验；写并回读确认后才删孤儿；
 * GET /library 永不写或删孤儿文件。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { settleOrphanItems } from '../lib/item-settle.js'
import { tempRoot, waitForQuietRuntime, withTimeout } from './helpers.mjs'

const ID = 'a'.repeat(64)
const PDF_NAME = 'Alpha Beta - 2026 - Some Paper Title.pdf'
const LIVE_STEM = PDF_NAME.replace(/\.pdf$/i, '')

function host(config) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() { return () => {} } } })
    },
  }, config)
  return { get: async path => {
    const response = await routes.get(`${API_BASE}${path}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`))
    return { status: response.status, body: await response.json() }
  } }
}

async function seed({ runtime, items }) {
  const dir = join(runtime, 'library', ID)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'paper.md'), '<!-- b:p1-h1 -->\n# 标题\n')
  await writeFile(join(dir, 'paper.outline.md'), '- 标题 [b:p1-h1 .. b:p1-h1]\n')
  await writeFile(join(dir, 'paper.dsh-paper.json'), JSON.stringify({ schemaVersion: 2, documentId: ID, pdfNameAtParse: PDF_NAME, files: { markdown: 'paper.md', outline: 'paper.outline.md' }, metadata: { title: 'Some Paper Title' }, updatedAt: '2026-01-01T00:00:00.000Z' }, null, 2) + '\n')
  for (const [name, body] of Object.entries(items)) {
    await writeFile(join(dir, name), JSON.stringify({ schemaVersion: 1, ...body }, null, 2) + '\n')
  }
  const repository = new PaperRepository(runtime)
  await repository.update(state => {
    state.documents[ID] = {
      id: ID, pdfName: PDF_NAME, pdfPath: join(dir, 'paper.pdf'),
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
      hidden: false,
    }
  })
  return { dir, repository }
}

const snapFiles = async dir => {
  const out = {}
  for (const name of (await readdir(dir)).filter(n => n.endsWith('.item.json')).sort()) {
    const bytes = await readFile(join(dir, name), 'utf8')
    out[name] = { sha: createHash('sha256').update(bytes).digest('hex'), mtimeMs: (await stat(join(dir, name))).mtimeMs }
  }
  return out
}

test('现役默认值不被孤儿布尔/status 覆盖，标签取并集，孤儿在启动维护合并后删除', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-settle-')
  const runtime = join(root, 'runtime')
  const { dir, repository } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'unread', tags: [], starred: false, added: '' },
    'Old - Name.item.json': { status: 'reading', tags: ['事实'], starred: true, added: '2026-01-02T00:00:00.000Z' },
  } })
  await withTimeout(settleOrphanItems(repository, { warn() {} }), 8000, 'settle')
  const item = (await readFile(join(dir, LIVE_STEM + '.item.json'), 'utf8'))
  const parsed = JSON.parse(item)
  assert.equal(parsed.status, 'unread')
  assert.equal(parsed.starred, false)
  assert.deepEqual(parsed.tags, ['事实'])
  assert.equal(parsed.added, '2026-01-02T00:00:00.000Z')
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.item.json')), [LIVE_STEM + '.item.json'])
  await waitForQuietRuntime(runtime)
})

test('现役已有值不被孤儿覆盖，孤儿标签按并集并入（现役在前）', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-noclobber-')
  const runtime = join(root, 'runtime')
  const { dir, repository } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'read', tags: ['用户'], starred: true, added: '2026-01-05T00:00:00.000Z' },
    'Old - Name.item.json': { status: 'reading', tags: ['事实'], starred: false, added: '2026-01-02T00:00:00.000Z' },
  } })
  await withTimeout(settleOrphanItems(repository, { warn() {} }), 8000, 'settle')
  const parsed = JSON.parse(await readFile(join(dir, LIVE_STEM + '.item.json'), 'utf8'))
  assert.equal(parsed.status, 'read')
  assert.deepEqual(parsed.tags, ['用户', '事实'])
  assert.equal(parsed.starred, true)
  assert.equal(parsed.added, '2026-01-02T00:00:00.000Z')
  await waitForQuietRuntime(runtime)
})

test('现役为未来 schemaVersion 时跳过合并保留孤儿；GET /library 在有孤儿时纯读不改 sha/mtime', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-future-')
  const runtime = join(root, 'runtime')
  const { dir, repository } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'unread', tags: [], starred: false, added: '' },
    'Old - Name.item.json': { status: 'reading', tags: ['事实'], starred: true, added: '2026-01-02T00:00:00.000Z' },
  } })
  const future = JSON.stringify({ schemaVersion: 2, status: 'unread', tags: [], starred: false, added: '' }, null, 2) + '\n'
  await writeFile(join(dir, `${LIVE_STEM}.item.json`), future, 'utf8')
  const before = await snapFiles(dir)
  await new Promise(r => setTimeout(r, 25))
  await withTimeout(settleOrphanItems(repository, { warn() {} }), 8000, 'settle')
  assert.deepEqual(await snapFiles(dir), before)
  const api = host({ runtimeDir: runtime })
  const response = await withTimeout(api.get('/library'), 8000, 'GET /library')
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.items[0].item.tags, [], 'GET 返回现役纯读视图而非临时合并值')
  await new Promise(r => setTimeout(r, 20))
  assert.deepEqual(await snapFiles(dir), before, 'GET /library 不得修改任何条目文件字节或 mtime')
  await waitForQuietRuntime(runtime)
})

test('没有孤儿时什么也不做（不写盘、不报错）', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-none-')
  const runtime = join(root, 'runtime')
  const { dir, repository } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'reading', tags: [], starred: false, added: '' },
  } })
  const before = await snapFiles(dir)
  await withTimeout(settleOrphanItems(repository, { warn() {} }), 8000, 'settle')
  assert.deepEqual(await snapFiles(dir), before)
  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200)
  assert.equal(response.body.items[0].item.status, 'reading')
  await waitForQuietRuntime(runtime)
})

test('启动 repositoryReady 链在 compact 前自动完成一次孤儿结算', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-startup-')
  const runtime = join(root, 'runtime')
  const { dir } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'unread', tags: ['Keep'], starred: false, added: '' },
    'Old - Name.item.json': { status: 'unread', tags: ['Extra'], starred: false, added: '' },
  } })
  host({ runtimeDir: runtime })
  await withTimeout((async () => {
    for (let i = 0; i < 100; i++) {
      const left = (await readdir(dir)).filter(n => n.endsWith('.item.json'))
      if (left.length === 1) return
      await new Promise(r => setTimeout(r, 50))
    }
    throw new Error('startup orphan settle did not finish in 5s')
  })(), 6000, 'startup settle poll')
  assert.deepEqual((await readdir(dir)).filter(n => n.endsWith('.item.json')), [LIVE_STEM + '.item.json'])
  await waitForQuietRuntime(runtime)
})
