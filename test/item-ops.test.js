import assert from 'node:assert/strict'
import test from 'node:test'

import { ITEM_ACTIONS, applyItemAction } from '../lib/item-ops.js'
import { MAX_TAGS_PER_ITEM } from '../lib/library.js'

/**
 * 条目怎么随一个动作改变。
 *
 * 这组用例盯的是**一处定义、两处调用**：`/item` 路由与 `Paper_library` 工具过去各写一遍，
 * 连标签去重都写了两种。现在算法只在这里，所以这里的断言就是界面的断言。
 */

const BASE = Object.freeze({ status: 'unread', tags: ['nlp'], starred: false, pinned: false })

const NOW = '2026-01-01T00:00:00.000Z'

test('星标与置顶各翻各的，缺省都当 true', () => {
  assert.equal(applyItemAction(BASE, { action: 'star' }).starred, true)
  assert.equal(applyItemAction(BASE, { action: 'star', starred: false }).starred, false)
  assert.equal(applyItemAction(BASE, { action: 'pin' }).pinned, true)
  assert.equal(applyItemAction(BASE, { action: 'pin', pinned: false }).pinned, false)
  // 两个维度互不影响：改星标不该顺手把置顶也改了。
  const starred = applyItemAction({ ...BASE, pinned: true }, { action: 'star' })
  assert.equal(starred.pinned, true)
})

test('阅读状态只认三个合法值', () => {
  assert.equal(applyItemAction(BASE, { action: 'status', status: 'reading' }).status, 'reading')
  for (const bad of ['done', '', '已读', undefined]) {
    assert.throws(() => applyItemAction(BASE, { action: 'status', status: bad }), /阅读状态无效/)
  }
})

test('标签：加时去首尾空白，删时大小写不敏感', () => {
  const added = applyItemAction(BASE, { action: 'tag', tag: '  推理  ' })
  assert.deepEqual(added.tags, ['nlp', '推理'])
  // 大小写不敏感的查重落在 writeItem 的 normalizeTags 里；这里只保证"加得进去"。
  assert.deepEqual(applyItemAction(BASE, { action: 'tag', tag: 'NLP' }).tags, ['nlp', 'NLP'])

  const removed = applyItemAction({ ...BASE, tags: ['NLP', '推理'] }, { action: 'untag', tag: 'nlp' })
  assert.deepEqual(removed.tags, ['推理'])
  assert.throws(() => applyItemAction(BASE, { action: 'tag', tag: '   ' }), /标签不能为空/)
  assert.throws(() => applyItemAction(BASE, { action: 'untag' }), /标签不能为空/)
})

test('回收站带伴生时间戳，还原时清掉', () => {
  const trashed = applyItemAction(BASE, { action: 'trash', }, NOW)
  assert.equal(trashed.trashed, true)
  assert.equal(trashed.trashedAt, NOW)

  const restored = applyItemAction(trashed, { action: 'restore' }, NOW)
  assert.equal(restored.trashed, false)
  assert.equal(restored.trashedAt, null)
})

test('打开：记时间，且只把未读推成在读', () => {
  const fromUnread = applyItemAction(BASE, { action: 'opened', advanceStatus: true }, NOW)
  assert.equal(fromUnread.lastOpened, NOW)
  assert.equal(fromUnread.status, 'reading')

  // 已读的不退回去：打开一次复习不该把「已读」改回「在读」。
  const fromRead = applyItemAction({ ...BASE, status: 'read' }, { action: 'opened', advanceStatus: true }, NOW)
  assert.equal(fromRead.status, 'read')

  // 没要求推进时只记时间。
  assert.equal(applyItemAction(BASE, { action: 'opened' }, NOW).status, 'unread')
})

test('阅读进度按 setProgress 的口径夹到 0–1，非法值抛错', () => {
  const clamped = applyItemAction(BASE, { action: 'progress', ratio: 3, block: 'b7' }, NOW)
  assert.deepEqual(clamped.progress, { ratio: 1, block: 'b7', at: NOW })
  assert.throws(() => applyItemAction(BASE, { action: 'progress', ratio: 'abc' }), /阅读进度必须是数字/)
})

test('不认识的动作与坏条目都不静默', () => {
  assert.throws(() => applyItemAction(BASE, { action: 'archive' }), /文献库操作无效/)
  assert.throws(() => applyItemAction(BASE, {}), /文献库操作无效/)
  // 条目形状不作保证：null 当默认条目处理，动作照常生效。
  assert.equal(applyItemAction(null, { action: 'star' }).starred, true)
})

test('返回新对象，不改入参', () => {
  const item = { ...BASE, tags: ['nlp'] }
  const next = applyItemAction(item, { action: 'tag', tag: '推理' })
  assert.notEqual(next, item)
  assert.deepEqual(item.tags, ['nlp'], '入参原样')
  assert.equal(ITEM_ACTIONS.includes('opened'), true, '界面专用的动作也收在这里')
})

test('第 21 个标签要报错，不能静默丢掉', () => {
  // 回归：label 上限原来只在落盘的 normalizeTags 里截，applyItemAction 照给 21 条 ——
  // writeItem 落盘 20 条、新标签不在里面，而两条调用路径都无条件回报成功。
  // 用户看到「已添加」，刷新后没了。
  const full = { ...BASE, tags: Array.from({ length: MAX_TAGS_PER_ITEM }, (_, index) => 'tag' + index) }
  assert.throws(() => applyItemAction(full, { action: 'tag', tag: 'brand-new' }), /每篇最多/)
  // 已经在集合里的标签再点一次不能因为满了就报错：去重是 normalizeTags 的职责，
  // 本函数只负责「加上这一条」，落盘时同名条目会被折叠掉，根本不会超限。
  assert.doesNotThrow(() => applyItemAction(full, { action: 'tag', tag: 'tag0' }))
})
