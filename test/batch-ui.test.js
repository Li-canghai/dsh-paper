/**
 * 多选集合的纯函数与批量动作的回执文案。
 *
 * 🔴 右栏那套卡片多选（`.paper-selection` 动作条、划过连续选中、Ctrl/Shift 微调）
 * 随右栏库 UI 一起删除了：从阅读页进不去那两段，批量注入已经搬到主栏批量条。
 * 这里留下的是仍然在用的纯函数（主栏多选复用同一套 range/union/toggle 语义）与
 * `batchReport` 的文案口径 —— 后者是注入、取消注入、删除三条路共同的回执。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClient } from './helpers.mjs'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const C = 'c'.repeat(64)

test('the pick-set helpers keep range, union and toggle semantics predictable', () => {
  const { client } = loadClient()
  const ids = [A, B, C]
  // 区间含两端、方向无关,结果一律按列表顺序(集合语义下倒序没有意义)。
  assert.deepEqual(client.rangeIds(ids, A, C), [A, B, C])
  assert.deepEqual(client.rangeIds(ids, C, A), [A, B, C])
  assert.deepEqual(client.rangeIds(ids, B, B), [B])
  // 任一端不在当前列表里就不选:搜索过滤掉的论文不能被区间顺带选中。
  assert.deepEqual(client.rangeIds(ids, B, 'd'.repeat(64)), [])
  assert.deepEqual(client.rangeIds(ids, undefined, B), [])
  // 并集按"先选先到"去重,拖动只增不减就靠它。
  assert.deepEqual(client.unionIds([A], [B, A], []), [A, B])
  assert.deepEqual(client.unionIds(null, [B]), [B])
  assert.deepEqual(client.toggleId([A, B], A), [B])
  assert.deepEqual(client.toggleId([A], B), [A, B])
  // 已不在当前列表里的 id 不参与批量动作(删除后刷新、换会话都走这一条)。
  assert.deepEqual(client.visiblePicked([A, B, C], [{ id: C }, { id: A }]), [A, C])
  assert.deepEqual(client.visiblePicked(undefined, undefined), [])
  assert.equal(client.cardIdOf({ closest: () => ({ getAttribute: () => B }) }), B)
  assert.equal(client.cardIdOf({ closest: () => ({ dataset: { paperId: B } }) }), B)
  assert.equal(client.cardIdOf({ closest: () => null }), '')
})

test('batchReport tells the count apart from the per-paper refusals', () => {
  const { client } = loadClient()
  const { batchReport } = client
  assert.deepEqual(batchReport('inject', { updated: 3, unchanged: 2, skipped: 0, failures: [] }), {
    notice: '已把 3 篇论文的章节目录排进下一轮，另有 2 篇本来就在注入集合里',
    error: '',
  })
  assert.match(batchReport('inject', { updated: 12, skipped: 0 }).notice, /上下文会明显变长/)
  assert.match(batchReport('uninject', { updated: 4 }).notice, /已取消注入 4 篇/)
  assert.match(batchReport('delete', { removed: 7 }).notice, /移除 7 篇.*插件数据目录/s)
  // 失败明细最多列 5 篇,其余只报数量;没有 pdfName 时用 id 前缀,不说"某篇未知论文"。
  const many = batchReport('inject', {
    updated: 1,
    skipped: 7,
    failures: Array.from({ length: 7 }, (_, index) => ({ documentId: `${index}`.repeat(64), pdfName: `论文 ${index}.pdf`, error: 'Markdown 不存在或为空，不能注入' })),
  })
  assert.match(many.notice, /7 篇没能注入/)
  assert.equal(many.error.split(String.fromCharCode(10)).length, 7)
  assert.match(many.error, /…另有 2 篇/)
  assert.match(batchReport('delete', { removed: 0, skipped: 1, failures: [{ documentId: 'f'.repeat(64), error: '论文不存在' }] }).error, /f{8}…：论文不存在/)
})
