/**
 * 合并层：逐块择优的三档判据、位置字段的归属、源码独有块的插入位置。
 *
 * 这一层的错误都是「静默变差」型的 —— 内容换了但没人发现、位置被源码推算值覆盖、
 * 插入块跑到别的页 —— 所以每条用例都盯着一个具体的坏结果。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { mergeContentList } from '../lib/tex-merge.js'

const MINERU = [
  { type: 'text', text: 'Introduction', text_level: 1, page_idx: 0, bbox: [72, 80, 540, 92] },
  { type: 'text', text: 'We propose a new method that improves accuracy.', page_idx: 0, bbox: [72, 100, 540, 140] },
  { type: 'text', text: 'Experiments show large gains on standard benchmarks.', page_idx: 1, bbox: [72, 80, 540, 120] },
]

test('mergeContentList：替换内容时保留 MinerU 原文作对齐指纹', () => {
  // markdown 里那串字是 MinerU 写的：块的 text 换成源码后，若不留原文，块标记就找不到位置。
  // 实测一篇论文因此从 352 个块标记掉到 213 个，牵连划线笔记挂载与大纲的块 id 区间。
  const mineru = [{ type: 'text', text: 'the ocr version of this paragraph', page_idx: 2, bbox: [1, 2, 3, 4] }]
  const tex = [{ type: 'text', text: 'the source version of this paragraph', page_idx: 1, bbox: [9, 9, 9, 9] }]
  const { list } = mergeContentList(mineru, tex)
  assert.equal(list[0].text, 'the source version of this paragraph')
  assert.equal(list[0].mineru_source, 'the ocr version of this paragraph')
  // 位置仍然取 MinerU
  assert.equal(list[0].page_idx, 2)
  assert.deepEqual(list[0].bbox, [1, 2, 3, 4])
})

test('mergeContentList：完全一致的块用源码内容，位置字段仍取 MinerU', () => {
  const tex = [
    { type: 'text', text: 'Introduction', text_level: 1, page_idx: 0, bbox: [0, 0, 10, 10] },
  ]
  const { list, stats, applied } = mergeContentList(MINERU, tex)
  assert.equal(list[0].text, 'Introduction')
  // 🔴 位置不能跟着源码走：源码那份是推算出来的。
  assert.deepEqual(list[0].bbox, [72, 80, 540, 92])
  assert.equal(list[0].page_idx, 0)
  assert.equal(stats.high, 1)
  assert.deepEqual(applied, [{ kind: 'heading', confidence: 'high', similarity: 1 }])
})

test('mergeContentList：中等相似度采用源码但标 medium', () => {
  // 同一段落的两个版本：措辞有出入（OCR 与原文的常见差异），但词元数相当 ——
  // medium 档要求长度比落在 [0.8, 1.25]，长度差太多的那类实测是配错段或丢了内容。
  const mineru = [{ type: 'text', text: 'We propose a new method that improves accuracy on several extra tasks.', page_idx: 0, bbox: [72, 100, 540, 140] }]
  const tex = [{ type: 'text', text: 'We propose a new approach which improves accuracy substantially on several extra tasks.', page_idx: 0, bbox: [0, 0, 10, 10] }]
  const { list, stats, applied } = mergeContentList(mineru, tex)
  assert.equal(list[0].text, 'We propose a new approach which improves accuracy substantially on several extra tasks.')
  assert.equal(stats.medium, 1)
  assert.equal(applied[0].confidence, 'medium')
  assert.ok(applied[0].similarity >= 0.5 && applied[0].similarity < 0.85)
  // 位置还是 MinerU 的。
  assert.deepEqual(list[0].bbox, [72, 100, 540, 140])
})

test('mergeContentList：medium 档里词元数差得多的块保留 MinerU（防丢内容）', () => {
  // 实测形态：MinerU 把相邻两段并成一块，源码那一块只有后一段。相似度仍能到 0.7。
  const mineru = [{ type: 'text', text: 'Despite recent work on LLM agents, they mainly focus on efficacy and generalization, leaving trustworthiness under-explored. In particular, the incorporation of unreliable knowledge bases raises concerns.', page_idx: 0, bbox: [72, 100, 540, 140] }]
  const tex = [{ type: 'text', text: 'leaving trustworthiness under-explored. In particular, the incorporation of unreliable knowledge bases raises concerns.', page_idx: 0, bbox: [0, 0, 10, 10] }]
  const { list, stats } = mergeContentList(mineru, tex)
  assert.equal(stats.matched, 0)
  assert.equal(stats.granularity, 1)
  assert.equal(list[0].text, mineru[0].text)
})

test('mergeContentList：相似度不足时保留 MinerU，一个字都不换', () => {
  const tex = [
    { type: 'text', text: 'A completely unrelated sentence about biology.', page_idx: 0, bbox: [0, 0, 10, 10] },
  ]
  const { list, stats, applied } = mergeContentList(MINERU, tex)
  assert.equal(list[1].text, MINERU[1].text)
  assert.equal(stats.kept, 1)
  assert.equal(stats.matched, 0)
  assert.deepEqual(applied, [])
})

test('mergeContentList：类型不同不配对（标题不会吃掉段落）', () => {
  const tex = [
    { type: 'text', text: 'We propose a new method that improves accuracy.', page_idx: 0, bbox: [0, 0, 10, 10] },
  ]
  const mineru = [{ type: 'text', text: 'We propose a new method that improves accuracy.', text_level: 1, page_idx: 0, bbox: [72, 80, 540, 92] }]
  const { stats } = mergeContentList(mineru, tex)
  assert.equal(stats.matched, 0)
  assert.equal(stats.kept, 1)
})

test('mergeContentList：同一段文字出现两次时不倒退，各配各的', () => {
  const shared = 'the same sentence appears twice in this document'
  const mineru = [
    { type: 'text', text: shared, page_idx: 0, bbox: [72, 80, 540, 92] },
    { type: 'text', text: 'a unique middle paragraph', page_idx: 0, bbox: [72, 100, 540, 112] },
    { type: 'text', text: shared, page_idx: 1, bbox: [72, 80, 540, 92] },
  ]
  const tex = [
    { type: 'text', text: shared, page_idx: 0, bbox: [0, 0, 1, 1] },
    { type: 'text', text: 'a unique middle paragraph', page_idx: 0, bbox: [0, 0, 1, 1] },
    { type: 'text', text: shared, page_idx: 1, bbox: [0, 0, 1, 1] },
  ]
  const { list, stats } = mergeContentList(mineru, tex)
  assert.equal(stats.matched, 3)
  // 第三块仍落在第 2 页（位置来自 MinerU，没被源码推算值覆盖）。
  assert.equal(list[2].page_idx, 1)
})

test('mergeContentList：源码独有的公式块按页码插到正确位置', () => {
  const tex = [
    { type: 'text', text: 'Introduction', text_level: 1, page_idx: 0, bbox: [72, 80, 540, 92] },
    { type: 'equation', text: '$$' + String.fromCharCode(10) + 'a = b' + String.fromCharCode(10) + '$$', page_idx: 0, bbox: [72, 95, 540, 98] },
    { type: 'text', text: 'Experiments show large gains on standard benchmarks.', page_idx: 1, bbox: [72, 80, 540, 120] },
  ]
  const { list, stats } = mergeContentList(MINERU, tex)
  assert.equal(stats.inserted, 1)
  assert.equal(list.length, MINERU.length + 1)
  // 插在第 1 页的两段之间：位置 1。
  assert.equal(list[1].type, 'equation')
  assert.equal(list[1].page_idx, 0)
  assert.equal(list[2].text, 'We propose a new method that improves accuracy.')
  assert.equal(list[3].page_idx, 1)
})

test('mergeContentList：源码独有的正文块不插入（只有公式/表格/代码可以）', () => {
  const tex = [
    { type: 'text', text: '完全源码独有的一段正文，MinerU 那边没有对应块。', page_idx: 0, bbox: [0, 0, 10, 10] },
  ]
  const { list, stats } = mergeContentList(MINERU, tex)
  assert.equal(stats.inserted, 0)
  assert.equal(list.length, MINERU.length)
})

test('mergeContentList：空输入与缺字段都不抛错', () => {
  assert.deepEqual(mergeContentList([], []).stats, { total: 0, matched: 0, high: 0, medium: 0, kept: 0, inserted: 0, granularity: 0, unresolved: 0 })
  assert.equal(mergeContentList(undefined, undefined).list.length, 0)
  const { stats } = mergeContentList([{ type: 'text' }], [{ type: 'text' }])
  assert.equal(stats.total, 1)
})

test('mergeContentList：不修改传入的数组与元素', () => {
  const mineru = [{ type: 'text', text: 'Introduction', text_level: 1, page_idx: 0, bbox: [72, 80, 540, 92] }]
  const tex = [{ type: 'text', text: 'Introduction', text_level: 1, page_idx: 0, bbox: [0, 0, 1, 1] }]
  const before = JSON.stringify({ mineru, tex })
  mergeContentList(mineru, tex)
  assert.equal(JSON.stringify({ mineru, tex }), before)
})
test('mergeContentList：标了 unresolved 的源码块不采用（引用编号无从得知）', () => {
  const mineru = [{ type: 'text', text: 'as shown in Table 4 [24]', page_idx: 0, bbox: [0, 0, 1, 1] }]
  const tex = [{ type: 'text', text: 'as shown in Table 4', page_idx: 0, bbox: [0, 0, 1, 1], unresolved: 'cite' }]
  const { list, stats } = mergeContentList(mineru, tex)
  // 内容必须还是 MinerU 那一份：`[24]` 不能因为「源码更干净」而被丢掉。
  assert.equal(list[0].text, 'as shown in Table 4 [24]')
  assert.equal(stats.matched, 0)
  assert.equal(stats.unresolved, 1)
})

test('mergeContentList：两个不同公式不会因为公式归一被判成同一块', () => {
  // 公式块不做公式归一 —— 做了的话任何两个公式都只剩同一个占位词元，相似度恒为 1，
  // 于是 cursor 一路推进到错误的块，后面的块全部错位。
  const mineru = [{ type: 'equation', text: '$$\E = mc^2$$', page_idx: 0, bbox: [0, 0, 1, 1] }]
  const tex = [{ type: 'equation', text: '$$\alpha + \beta$$', page_idx: 0, bbox: [0, 0, 1, 1] }]
  const { stats } = mergeContentList(mineru, tex)
  assert.equal(stats.matched, 0)
})
