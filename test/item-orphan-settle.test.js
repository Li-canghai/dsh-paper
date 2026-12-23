/**
 * 孤儿条目文件的**合并与清理**。
 *
 * 🔴 背景（实测）：`itemPathOf` 用记录上冻结的 `pdfName` 派生 `<主名>.item.json`；
 * 历史改名产生的主名差异（`:`→`-`、补 ` - 年份 - ` 段）会在同一篇的目录里留下上一代条目。
 * 真实库里有 3 篇（STALE / Mem0 / ClawVM）各多一份。
 *
 * 🔴 为什么不能直接删掉非现役那份：两份内容可能**不一样**（实测 Mem0 一份 reading、一份 read）。
 * 直接删 = 静默丢用户的阅读状态。必须先合并（只补空、不覆盖），再删。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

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
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body) }
}

/** 播种一篇可读的 sidecar 记录，并在它旁边放若干个条目文件。 */
async function seed({ runtime, items }) {
  const dir = join(runtime, 'library', ID)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'paper.md'), '<!-- b:p1-h1 -->\n# 标题\n')
  await writeFile(join(dir, 'paper.outline.md'), '- 标题 [b:p1-h1 .. b:p1-h1]\n')
  await writeFile(join(dir, 'paper.dsh-paper.json'), JSON.stringify({
    schemaVersion: 2,
    documentId: ID,
    pdfNameAtParse: PDF_NAME,
    files: { markdown: 'paper.md', outline: 'paper.outline.md' },
    metadata: { title: 'Some Paper Title', authors: ['Alpha Beta'] },
    updatedAt: '2026-01-01T00:00:00.000Z',
  }, null, 2) + '\n')
  for (const [name, body] of Object.entries(items)) {
    await writeFile(join(dir, name), JSON.stringify({ schemaVersion: 1, ...body }, null, 2) + '\n')
  }
  const repository = new PaperRepository(runtime)
  await repository.update(state => {
    state.documents[ID] = {
      id: ID,
      pdfName: PDF_NAME,
      pdfPath: join(dir, 'paper.pdf'),
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json' },
      hidden: false,
    }
  })
  return { dir }
}

test('孤儿条目里的值要**并进**现役条目，然后才删除孤儿', async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-settle-')
  const runtime = join(root, 'runtime')
  const { dir } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'unread', tags: [], starred: false, added: '' },
    'Old - Name.item.json': { status: 'reading', tags: ['事实'], starred: true, added: '2026-01-02T00:00:00.000Z' },
  } })
  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200)
  // 合并结果：现役是默认值，所以孤儿里的三项都要补进来。
  assert.equal(response.body.items[0].item.status, 'reading')
  assert.deepEqual(response.body.items[0].item.tags, ['事实'])
  assert.equal(response.body.items[0].item.starred, true)
  assert.equal(response.body.items[0].item.added, '2026-01-02T00:00:00.000Z')
  // 孤儿文件必须已经清掉，只剩现役那份。
  const left = (await readdir(dir)).filter(name => name.endsWith('.item.json'))
  assert.deepEqual(left, [LIVE_STEM + '.item.json'])
  await waitForQuietRuntime(runtime)
})

test('现役已有值时孤儿不得覆盖它（合并只补空）', async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-noclobber-')
  const runtime = join(root, 'runtime')
  const { dir } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'read', tags: ['用户'], starred: true, added: '2026-01-05T00:00:00.000Z' },
    'Old - Name.item.json': { status: 'reading', tags: ['事实'], starred: false, added: '2026-01-02T00:00:00.000Z' },
  } })
  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200)
  const item = response.body.items[0].item
  assert.equal(item.status, 'read', '现役的 read 不能被孤儿的 reading 覆盖')
  assert.deepEqual(item.tags, ['用户'])
  assert.equal(item.starred, true)
  assert.equal(item.added, '2026-01-05T00:00:00.000Z')
  const left = (await readdir(dir)).filter(name => name.endsWith('.item.json'))
  assert.deepEqual(left, [LIVE_STEM + '.item.json'])
  await waitForQuietRuntime(runtime)
})

// 🔴 F02：孤儿是独有价值唯一的副本，所以清理必须排在"现役已经提交"**之后**。
// 实测过的伤害：现役条目是更新版本的格式时，旧主名文件被先删掉，而它带的标签一个都没迁过来。
test('写不进现役条目时，孤儿必须原样保留', async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-future-')
  const runtime = join(root, 'runtime')
  const { dir } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'unread', tags: [], starred: false, added: '' },
    'Old - Name.item.json': { status: 'reading', tags: ['事实'], starred: true, added: '2026-01-02T00:00:00.000Z' },
  } })
  // 现役换成**更新版本**的格式：读得出来（字段只增不减），但写侧必须拒绝覆盖。
  const future = JSON.stringify({ schemaVersion: 2, status: 'unread', tags: [], starred: false, added: '' }, null, 2) + '\n'
  await writeFile(join(dir, `${LIVE_STEM}.item.json`), future, 'utf8')

  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200)
  // 展示层照旧给出合并后的值：用户不该因为"盘上暂时写不进去"就看不见自己的标签。
  assert.equal(response.body.items[0].item.status, 'reading')
  assert.deepEqual(response.body.items[0].item.tags, ['事实'])
  // 🔴 关键：一处都没写成功 → 一条孤儿都不能删。
  const left = (await readdir(dir)).filter(name => name.endsWith('.item.json')).sort()
  assert.deepEqual(left, [`${LIVE_STEM}.item.json`, 'Old - Name.item.json'].sort(), '写失败时孤儿必须原样保留')
  assert.equal(await readFile(join(dir, `${LIVE_STEM}.item.json`), 'utf8'), future, '被拒绝的写入不改动现役文件')
  await waitForQuietRuntime(runtime)
})

test('没有孤儿时什么也不做（不写盘、不报错）', async t => {
  const root = tempRoot(t, 'dsh-paper-orphan-none-')
  const runtime = join(root, 'runtime')
  const { dir } = await seed({ runtime, items: {
    [LIVE_STEM + '.item.json']: { status: 'reading', tags: [], starred: false, added: '' },
  } })
  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200)
  assert.equal(response.body.items[0].item.status, 'reading')
  const left = (await readdir(dir)).filter(name => name.endsWith('.item.json'))
  assert.deepEqual(left, [LIVE_STEM + '.item.json'])
  await waitForQuietRuntime(runtime)
})