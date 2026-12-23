import assert from 'node:assert/strict'
import test from 'node:test'

import { blockOwners, readingOrder, readingPositions, sectionBlocks } from '../lib/reading-order.js'

/**
 * 阅读顺序：块数组顺序 ≠ 阅读顺序时的可证修正。
 *
 * 这一层的正确性直接决定「读第 N 节拿到的是不是第 N 节」：MinerU 会把表格 / 代码块排到
 * 正文之前（实测 73 篇 2201 个资产块里 198 个如此），按数组下标切就会把表划进上一节、
 * 让真正拥有它的那一节变成空节。
 *
 * 判据只有一条硬边界：**几何可证**才改序 —— 单栏页、正文块 y 单调不减、每块都带 bbox。
 * 其余页一律退回数组顺序，因为猜错比不修更糟。
 */

/** 单栏页：块按 (y, x) 有明确先后。 */
const SINGLE_COLUMN = [
  { id: 'p1-h1', type: 'heading', level: 1, page: 1, bbox: [100, 80, 500, 100], sourceText: 'A' },
  { id: 'p1-t1', type: 'table', page: 1, bbox: [100, 400, 500, 600], sourceText: '' },
  { id: 'p1-p1', type: 'para', page: 1, bbox: [100, 120, 500, 200], sourceText: 'first' },
  { id: 'p1-p2', type: 'para', page: 1, bbox: [100, 210, 500, 300], sourceText: 'second' },
]

test('单栏页按 (y, x) 给出阅读顺序，表格回到它的几何位置', () => {
  assert.deepEqual(readingOrder(SINGLE_COLUMN), [0, 2, 3, 1], '表格 y=400 应排在 y=210 的段落之后')
  const positions = readingPositions(SINGLE_COLUMN)
  assert.equal(positions[1], 3, '表格在阅读顺序里的位置是最后')
})

test('双栏页一律退回数组顺序', () => {
  // 左右两栏并排：左栏两段与右栏两段的 y 区间大面积重叠、x 不相交。
  const blocks = [
    { id: 'p1-p1', type: 'para', page: 1, bbox: [60, 100, 280, 400], sourceText: 'left 1' },
    { id: 'p1-p2', type: 'para', page: 1, bbox: [60, 420, 280, 800], sourceText: 'left 2' },
    { id: 'p1-p3', type: 'para', page: 1, bbox: [320, 100, 540, 400], sourceText: 'right 1' },
    { id: 'p1-p4', type: 'para', page: 1, bbox: [320, 420, 540, 800], sourceText: 'right 2' },
  ]
  assert.deepEqual(readingOrder(blocks), [0, 1, 2, 3], '双栏页的 y 小不等于先读，不动')
})

test('正文块 y 非单调的页不动（版面本身混排，几何不可证）', () => {
  const blocks = [
    { id: 'p1-p1', type: 'para', page: 1, bbox: [60, 400, 500, 500], sourceText: 'low' },
    { id: 'p1-p2', type: 'para', page: 1, bbox: [60, 100, 500, 200], sourceText: 'high' },
  ]
  assert.deepEqual(readingOrder(blocks), [0, 1])
})

test('缺 bbox 的页不动', () => {
  const blocks = [
    { id: 'p1-p1', type: 'para', page: 1, bbox: [60, 400, 500, 500], sourceText: 'low' },
    { id: 'p1-p2', type: 'para', page: 1, sourceText: 'no box' },
  ]
  assert.deepEqual(readingOrder(blocks), [0, 1])
})

test('同一视觉行（y 差在容差内）保持原顺序，不按精确 y 互换', () => {
  const blocks = [
    { id: 'p1-p1', type: 'para', page: 1, bbox: [60, 85, 500, 120], sourceText: 'first in array' },
    { id: 'p1-p2', type: 'para', page: 1, bbox: [60, 84, 500, 119], sourceText: 'second in array' },
  ]
  assert.deepEqual(readingOrder(blocks), [0, 1], 'y 差 1 点不是阅读顺序的依据')
})

test('页序本身永远保持：跨页块不会互相穿插', () => {
  const blocks = [
    { id: 'p1-p1', type: 'para', page: 1, bbox: [60, 400, 500, 500], sourceText: 'page1 late' },
    { id: 'p2-p1', type: 'para', page: 2, bbox: [60, 100, 500, 200], sourceText: 'page2 early' },
  ]
  assert.deepEqual(readingOrder(blocks), [0, 1])
})

test('节归属按阅读顺序算：表格归给几何上包住它的那个标题', () => {
  const blocks = [
    { id: 'p1-h1', type: 'heading', level: 1, page: 1, bbox: [100, 80, 500, 100], sourceText: 'C.1' },
    { id: 'p1-t1', type: 'table', page: 1, bbox: [100, 530, 900, 890], sourceText: '' },
    { id: 'p1-p1', type: 'para', page: 1, bbox: [100, 120, 500, 200], sourceText: 'body' },
    { id: 'p1-h2', type: 'heading', level: 2, page: 1, bbox: [100, 510, 400, 528], sourceText: 'Social values' },
  ]
  const owners = blockOwners(blocks)
  assert.equal(owners[1], 3, '表格在阅读顺序里落在 Social values 之后，归属它')
  assert.deepEqual(sectionBlocks(blocks, 3), [3, 1], 'Social values 的正文含表格')
  // `self` 口径：C.1 自己的正文只有 body 那段，表格不在里面（它归 Social values）。
  assert.deepEqual(sectionBlocks(blocks, 0, 'self'), [0, 2], 'C.1 不再吞掉那张表')
  // 默认含子节时 C.1 仍包住 Social values 整棵子树 —— 那是层级语义，不是错位。
  assert.deepEqual(sectionBlocks(blocks, 0), [0, 2, 3, 1])
})

test('sectionBlocks 的 self 口径只到下一个标题，with-children 含子节', () => {
  const blocks = [
    { id: 'h1', type: 'heading', level: 1, page: 1, bbox: [0, 10, 100, 20], sourceText: '1 Parent' },
    { id: 'p1', type: 'para', page: 1, bbox: [0, 30, 100, 40], sourceText: 'intro' },
    { id: 'h2', type: 'heading', level: 2, page: 1, bbox: [0, 50, 100, 60], sourceText: '1.1 Child' },
    { id: 'p2', type: 'para', page: 1, bbox: [0, 70, 100, 80], sourceText: 'child body' },
    { id: 'h3', type: 'heading', level: 1, page: 1, bbox: [0, 90, 100, 100], sourceText: '2 Next' },
  ]
  assert.deepEqual(sectionBlocks(blocks, 0, 'self'), [0, 1], 'self 不含子节')
  assert.deepEqual(sectionBlocks(blocks, 0), [0, 1, 2, 3], '默认含子节')
  assert.deepEqual(sectionBlocks(blocks, 2), [2, 3])
})

test('非标题块与越界下标返回空列表，不抛错', () => {
  assert.deepEqual(sectionBlocks(SINGLE_COLUMN, 2), [])
  assert.deepEqual(sectionBlocks(SINGLE_COLUMN, -1), [])
  assert.deepEqual(sectionBlocks(SINGLE_COLUMN, 99), [])
  assert.deepEqual(sectionBlocks([], 0), [])
})

test('空块列表与非法入参一律返回空，不抛错', () => {
  assert.deepEqual(readingOrder([]), [])
  assert.deepEqual(readingOrder(undefined), [])
  assert.deepEqual(readingOrder('nope'), [])
  assert.deepEqual(Array.from(blockOwners([])), [])
})