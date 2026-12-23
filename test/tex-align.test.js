/**
 * 对齐层：bbox-layout 解析、词级锚点、单调约束、区间插值。
 *
 * 用例的重点不是「正常文档能对上」，而是三种会静默出错的情形：
 * 同一段文字出现两次（必须配到后面的那一次）、没有可比文本的块（公式/表格）仍有页码、
 * 文本层缺失时不能抛错。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { alignBlocks, parseBboxLayout } from '../lib/tex-align.js'

/** 造一页 bbox-layout 输出；rows 是 [文本, y] 的数组，同一页里按顺序排。 */
function page(rows, number = 1) {
  const lines = rows.map(([text, y]) => [
    '<line xMin="72" yMin="' + y + '" xMax="540" yMax="' + (y + 10) + '">',
    text.split(' ').map((word, index) => '<word xMin="' + (72 + index * 20) + '" yMin="' + y + '" xMax="' + (88 + index * 20) + '" yMax="' + (y + 10) + '">' + word + '</word>').join(''),
    '</line>',
  ].join(''))
  return [
    '<page width="612" height="792">',
    '<flow><block xMin="72" yMin="10" xMax="540" yMax="780">',
    lines.join(''),
    '</block></flow>',
    '</page>',
  ].join('')
}

function layout(pages) {
  return '<?xml version="1.0"?><html><body><doc>' + pages.join('') + '</doc></body></html>'
}

test('parseBboxLayout：按页按行解析出文本、页码与高度', () => {
  const xml = layout([
    page([['Introduction', 100], ['We present a new method.', 130]], 1),
    page([['Experiments show improvements.', 100]], 2),
  ])
  const lines = parseBboxLayout(xml)
  assert.equal(lines.length, 3)
  assert.deepEqual(lines.map(line => line.page), [1, 1, 2])
  assert.deepEqual(lines.map(line => line.text), [
    'Introduction',
    'We present a new method.',
    'Experiments show improvements.',
  ])
  assert.deepEqual(lines[0].bbox, [72, 100, 540, 110])
  assert.equal(lines[0].height, 10)
})

test('parseBboxLayout：空 XML、缺属性、空行都不抛错', () => {
  assert.deepEqual(parseBboxLayout(''), [])
  assert.deepEqual(parseBboxLayout('<html></html>'), [])
  const partial = layout(['<page><line><word>x</word></line></page>'])
  const lines = parseBboxLayout(partial)
  assert.equal(lines.length, 1)
  assert.deepEqual(lines[0].bbox, [0, 0, 0, 0])
})

test('alignBlocks：对齐上的块拿到页码与联合 bbox，直连率如实统计', () => {
  const items = [
    { type: 'text', text: 'Introduction', text_level: 1 },
    { type: 'text', text: 'We present a new method.' },
    { type: 'equation', text: '$$' + String.fromCharCode(10) + 'x = y' + String.fromCharCode(10) + '$$' },
    { type: 'text', text: 'Experiments show improvements.' },
  ]
  const lines = parseBboxLayout(layout([
    page([['Introduction', 100], ['We present a new method.', 130], ['Experiments show improvements.', 200]], 1),
  ]))
  const { items: placed, stats } = alignBlocks(items, lines)
  assert.equal(placed[0].page_idx, 0)
  assert.equal(placed[1].page_idx, 0)
  assert.equal(placed[3].page_idx, 0)
  // 公式没有可比文本：插值拿到页码，不会掉出列表。
  assert.equal(placed[2].page_idx, 0)
  assert.equal(stats.total, 4)
  assert.equal(stats.direct, 3)
  assert.equal(stats.interpolated, 1)
  // 分母只算可对齐的块：公式没有可比文本，靠插值定位，不该把直连率压下去。
  assert.equal(stats.alignable, 3)
  assert.ok(Math.abs(stats.directRatio - 1) < 1e-9)
})

test('alignBlocks：同一段文字出现两次时，靠单调约束配到后面的那一次', () => {
  const shared = 'the same sentence appears twice in this document'
  const items = [
    { type: 'text', text: shared },
    { type: 'text', text: 'a unique middle paragraph' },
    { type: 'text', text: shared },
  ]
  const lines = parseBboxLayout(layout([
    page([[shared, 100], ['a unique middle paragraph', 130], [shared, 200]], 1),
  ]))
  const { items: placed } = alignBlocks(items, lines)
  assert.deepEqual(placed.map(item => item.page_idx), [0, 0, 0])
  // 第三块的行号必须落在第二块之后（顺序不能倒退）。
  assert.ok(placed[2].bbox[1] > placed[1].bbox[1])
})

test('alignBlocks：跨页时页码跟着走，插值不会把块放回上一页', () => {
  const items = [
    { type: 'text', text: 'first paragraph on page one' },
    { type: 'equation', text: '$$' + String.fromCharCode(10) + 'a = b' + String.fromCharCode(10) + '$$' },
    { type: 'text', text: 'second paragraph lives on page two' },
  ]
  const lines = parseBboxLayout(layout([
    page([['first paragraph on page one', 700]], 1),
    page([['second paragraph lives on page two', 100]], 2),
  ]))
  const { items: placed } = alignBlocks(items, lines)
  assert.equal(placed[0].page_idx, 0)
  assert.equal(placed[2].page_idx, 1)
})

test('alignBlocks：没有文本层时全部落在第 1 页且不抛错', () => {
  const items = [{ type: 'text', text: 'anything' }, { type: 'text', text: 'else' }]
  const { items: placed, stats } = alignBlocks(items, [])
  assert.deepEqual(placed.map(item => item.page_idx), [0, 0])
  assert.equal(stats.direct, 0)
  assert.equal(stats.coverage, 0)
})

test('alignBlocks：一个都锚不上时按块序均分，顺序仍然正确', () => {
  const items = [
    { type: 'text', text: 'alpha alpha alpha' },
    { type: 'text', text: 'beta beta beta' },
    { type: 'text', text: 'gamma gamma gamma' },
  ]
  const lines = parseBboxLayout(layout([
    page([['完全不相关的一行', 100], ['另一行无关内容', 130], ['第三行无关内容', 200]], 1),
  ]))
  const { items: placed, stats } = alignBlocks(items, lines, { minCoverage: 0.99 })
  assert.equal(stats.direct, 0)
  assert.deepEqual(placed.map(item => item.page_idx), [0, 0, 0])
  const tops = placed.map(item => item.bbox[1])
  assert.deepEqual([...tops].sort((left, right) => left - right), tops)
})

test('alignBlocks：不修改传入的块对象', () => {
  const items = [{ type: 'text', text: 'Introduction' }]
  const lines = parseBboxLayout(layout([page([['Introduction', 100]], 1)]))
  const before = JSON.stringify(items)
  alignBlocks(items, lines)
  assert.equal(JSON.stringify(items), before)
})
test('alignBlocks：短标题的误配不推动游标，后续正文块仍回到正确位置', () => {
  // 真实场景：一个 1 词元的 "Mem0" 小节标题在页眉与正文里到处都有，它自己可以配到
  // 第 50 行那处孤立出现，但绝不能让游标跟着跳过去 —— 一跳，后面几十个正文块全会
  // 落在扫描区间之外（实测 142 块的论文里直连率因此只剩 13.7%）。
  const rows = [
    ['We present an approach for long term memory', 100],
    ['system overview of the approach with details', 130],
  ]
  for (let index = 0; index < 48; index += 1) rows.push(['filler content number ' + index + ' here', 160 + index * 10])
  rows.push(['Mem0', 700])
  const lines = parseBboxLayout(layout([page(rows, 1)]))
  const items = [
    { type: 'text', text: 'Mem0' },
    { type: 'text', text: 'We present an approach for long term memory' },
  ]
  const { items: placed, stats } = alignBlocks(items, lines)
  assert.equal(placed[0].bbox[1], 700)
  assert.equal(placed[1].bbox[1], 100)
  assert.equal(stats.direct, 2)
})

test('alignBlocks：窗口按块大小自适应，长段落不会被 14 行卡住', () => {
  // 300 词元的段落在 12 词/行的排版里要 25 行以上才装得下。窗口固定时覆盖率天然
  // 上不去，长段落成片失配。
  const words = []
  for (let index = 0; index < 240; index += 1) words.push('word' + index)
  const rows = []
  for (let index = 0; index < 24; index += 1) rows.push([words.slice(index * 10, index * 10 + 10).join(' '), 100 + index * 12])
  const lines = parseBboxLayout(layout([page(rows, 1)]))
  const items = [{ type: 'text', text: words.join(' ') }]
  const { items: placed, stats } = alignBlocks(items, lines)
  assert.equal(stats.direct, 1)
  assert.equal(placed[0].page_idx, 0)
  assert.equal(placed[0].bbox[1], 100)
})

