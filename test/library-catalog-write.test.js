/**
 * 目录投影必须跟上**篇级**写入。
 *
 * 为什么单独盯这一条：`catalog.sqlite` 的失效原来只靠 `fs.watch`，监听的是
 * `library.json` / `state.json` / `archive/` 三个顶层路径。而篇级条目实际落在
 * `library/<documentId>/<主名>.item.json`（store-paths.js:154），**一个都不在监听范围内**。
 * 于是星标 / 阅读状态 / 标签 / 回收站改完，列表还显示旧值、左栏计数不动，且不报任何错。
 *
 * 监听一万个逐篇目录不可行，所以改由写路径通知（onLibraryWrite）；这两个用例就是它的判据。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createLibraryCatalog } from '../lib/library-catalog.js'
import { onLibraryWrite, readItem, writeItem } from '../lib/library.js'

const DOC = 'a'.repeat(64)

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-paper-catalog-write-'))
  const itemPath = join(root, 'library', DOC, 'a.item.json')
  await mkdir(join(root, 'library', DOC), { recursive: true })
  await writeItem(itemPath, { schemaVersion: 1, starred: false, status: 'unread', tags: [] })
  let builds = 0
  const catalog = createLibraryCatalog({
    root,
    documents: async () => [{ id: DOC, pdfName: 'a.pdf' }],
    libraryPath: join(root, 'library.json'),
    entry: {
      library: async () => ({ collections: [] }),
      metadata: () => ({ itemPath, readDocument: { markdownPath: '' }, identity: { pdfName: 'a.pdf' } }),
      read: async () => {
        builds += 1
        const item = JSON.parse(await readFile(itemPath, 'utf8'))
        return { documentId: DOC, pdfName: 'a.pdf', title: 'a', item }
      },
    },
  })
  // 与 index.js 的接线逐字一致：start 收的是订阅函数，不是回调。
  catalog.start(onLibraryWrite)
  return { catalog, itemPath, builds: () => builds }
}

test('篇级条目写入之后，投影与左栏计数都要跟上', async t => {
  const { catalog, itemPath } = await fixture()
  t.after(() => catalog.stop())

  const before = await catalog.view({ limit: 50 })
  assert.equal(before.items[0].item.starred, false)
  assert.equal(before.counts.starred, 0)

  await writeItem(itemPath, { ...(await readItem(itemPath)), starred: true })

  const after = await catalog.view({ limit: 50 })
  assert.equal(after.items[0].item.starred, true, '列表不能还显示旧的星标值')
  assert.equal(after.counts.starred, 1, '左栏「星标」计数不能停在 0')
})

test('标签与回收站同样要跟上；没写入时不重复重建', async t => {
  const { catalog, itemPath, builds } = await fixture()
  t.after(() => catalog.stop())

  await catalog.view({ limit: 50 })
  const seeded = builds()
  // 代数没动 = 不该再重建：这条短路是万篇下每页省掉全库 stat 的前提。
  await catalog.view({ limit: 50 })
  assert.equal(builds(), seeded, '没有写入时不得重复构建')

  await writeItem(itemPath, { ...(await readItem(itemPath)), tags: ['统计'] })
  const tagged = await catalog.view({ limit: 50 })
  assert.deepEqual(tagged.items[0].item.tags, ['统计'], '标签改动要立刻可见')
  assert.ok(tagged.tags.some(row => row.tag === '统计'), '左栏标签候选不能停在旧清单')

  await writeItem(itemPath, { ...(await readItem(itemPath)), trashed: true })
  const trashed = await catalog.view({ limit: 50 })
  assert.equal(trashed.counts.trashed, 1, '回收站计数要跟上')
  assert.equal(trashed.counts.all, 0)
})
