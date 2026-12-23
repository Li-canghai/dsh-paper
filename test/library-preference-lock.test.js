/**
 * F13：library.json 是**一份文件**，所有替换它的动作必须落在同一个读改写事务里。
 *
 * 报告实测的伤害：`Paper_library` 的 sort 读到旧库 → 界面那边刚建好一个集合 →
 * sort 用旧库整体替换 → 集合数从 1 变 0，而两次调用都返回 ok:true。
 * 偏好动作改的是"排序方式"，覆盖范围却是整份库（集合、保存搜索、标签颜色都在里面）。
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'

import { readLibrary, writeLibrary } from '../lib/library.js'
import { PaperRepository } from '../lib/storage.js'
import { createToolHost } from '../lib/tool-host.js'
import { tempRoot } from './helpers.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('F13 偏好动作与集合动作共用同一把库文件锁', async t => {
  const runtime = join(tempRoot(t, 'dsh-paper-library-lock-'), 'runtime')
  const libraryFile = join(runtime, 'library.json')
  const repository = new PaperRepository(runtime)
  await writeLibrary(libraryFile, {
    collections: [{ id: 'c1', name: '既有集合', parentId: null, documentIds: [] }],
  })
  const host = createToolHost({
    repository,
    root: runtime,
    libraryFile,
    ctx: { logger: { info() {}, warn() {}, error() {} } },
    serializeLibrary: operation => operation(),
    libraryService: { handle: async () => ({}), load: async () => readLibrary(libraryFile) },
  })

  // 1) 确定性面：别人持着「library」这把锁时，偏好写入必须排队 —— 这就是"读到旧快照"的入口。
  const peer = new PaperRepository(runtime)
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  const holding = peer.withNamedWrite('library', () => {
    entered()
    return new Promise(resolve => { release = resolve })
  })
  await started
  let settled = false
  const pending = host.runLibraryRequest({ action: 'sort', mode: 'title' })
    .then(result => { settled = true; return result })
  await wait(250)
  assert.equal(settled, false, '别人持锁时偏好写入必须排队')
  release()
  await holding
  assert.equal((await pending).ok, true)

  // 2) 集合没被偏好写入的旧快照抹掉，偏好本身也确实落盘了。
  const library = await readLibrary(libraryFile)
  assert.deepEqual(library.collections.map(row => row.id), ['c1'], '偏好写入不得连带删掉集合')
  assert.equal(library.sort, 'title')
})
