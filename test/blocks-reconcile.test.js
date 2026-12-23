/**
 * 重解析对齐（reconciliation）的行为契约。
 *
 * 这组用例守护的是「重解析后旧 id 尽量不变」——笔记与划线锚在 id 上，id 一变笔记就错位。
 * 实测：不做事后对齐，一次「页内插入一个块」会让 92% 的 id 变化（样本 329：274 → 275 块，
 * 253 个 id 变化）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { splitBlocks, markBlocks } from '../lib/blocks.js'
import { anchorsOf, reconcileBlocks } from '../lib/blocks-reconcile.js'

/** 一个上游项；字段按 MinerU 的真实形态给。 */
function item(type, fields, pageIdx = 0) {
  return { type, bbox: [10, 10, 100, 30], page_idx: pageIdx, ...fields }
}

/** 造一份 Markdown：每个块前一行标记，正文是块文本。标题按 heading 规则加 #。 */
function markdownOf(blocks) {
  return blocks
    .map(block => {
      const body = block.type === 'heading' ? `# ${block.sourceText}` : block.sourceText
      return `<!-- b:${block.id} -->\n${body}`
    })
    .join('\n\n')
}

test('anchorsOf recovers id, page and type from the markers alone', () => {
  const blocks = splitBlocks([
    item('text', { text: 'Title', text_level: 1 }),
    item('text', { text: 'Body one' }),
    item('text', { text: 'Body two' }, 1),
  ])
  const anchors = anchorsOf(markdownOf(blocks))

  assert.deepEqual(anchors.map(anchor => anchor.id), ['p1-h1', 'p1-p1', 'p2-p1'])
  // page 与 type 都从 id 反解，不依赖 Markdown 以外的存储。
  assert.deepEqual(anchors.map(anchor => anchor.page), [1, 1, 2])
  assert.deepEqual(anchors.map(anchor => anchor.type), ['heading', 'para', 'para'])
})

test('anchorsOf strips the Markdown heading prefix so a heading still matches its block', () => {
  // 回归：Markdown 里标题带 "# "，块的 sourceText 不带。不剥前缀会让全部 heading 落进 tombstones
  // （真实样本上实测 47 个未认领里 44 个是 heading）。
  const blocks = splitBlocks([item('text', { text: 'Abstract', text_level: 2 })])
  const anchors = anchorsOf(markdownOf(blocks))

  assert.equal(anchors[0].text, 'Abstract')
  const result = reconcileBlocks(blocks, anchors)
  assert.equal(result.stats.kept, 1)
  assert.deepEqual(result.tombstones, [])
})

test('an unchanged reparse keeps every id and reports no tombstone', () => {
  const blocks = splitBlocks([
    item('text', { text: 'Title', text_level: 1 }),
    item('text', { text: 'Body one' }),
    item('text', { text: 'Body two' }),
    item('equation', { text: '$$x$$' }),
  ])
  const anchors = anchorsOf(markdownOf(blocks))
  const result = reconcileBlocks(blocks, anchors)

  assert.deepEqual(result.blocks.map(block => block.id), blocks.map(block => block.id))
  assert.deepEqual(result.tombstones, [])
  assert.equal(result.stats.created, 0)
})

test('an inserted block takes a new id and leaves every later id untouched', () => {
  const before = splitBlocks([
    item('text', { text: 'Body one' }),
    item('text', { text: 'Body two' }),
    item('text', { text: 'Body three' }),
  ])
  const anchors = anchorsOf(markdownOf(before))

  // 重解析多切出一段：不做事后对齐，后面两个段落的序号都会平移。
  const after = splitBlocks([
    item('text', { text: 'Body one' }),
    item('text', { text: 'A brand new paragraph' }),
    item('text', { text: 'Body two' }),
    item('text', { text: 'Body three' }),
  ])
  const result = reconcileBlocks(after, anchors)

  // 旧块 id 全部保留（这是重点）；新块让路，拿到同方案的下一个空闲序号。
  assert.deepEqual(result.blocks.filter(block => block.reconciled === 'kept').map(block => block.id), ['p1-p1', 'p1-p2', 'p1-p3'])
  // 新块因为要给认领者让路而改了名，所以状态是 renamed（不是 new）——
  // 这个区分有用：new 表示「拿到的就是它自己的机械 id」，renamed 表示「让路改过名」。
  assert.equal(result.blocks[1].reconciled, 'renamed')
  // 🔴 新 id 必须仍是 `p<页>-<字母><序号>` 方案：带后缀的 id 下一轮反解不出来，会永远被当成新块。
  assert.match(result.blocks[1].id, /^p1-p\d+$/)
  assert.equal(new Set(result.blocks.map(block => block.id)).size, 4)
  assert.deepEqual(result.tombstones, [])
})

test('a removed block becomes a tombstone and its neighbours keep their ids', () => {
  const before = splitBlocks([
    item('text', { text: 'Body one' }),
    item('text', { text: 'Body two' }),
    item('text', { text: 'Body three' }),
  ])
  const anchors = anchorsOf(markdownOf(before))

  const after = splitBlocks([
    item('text', { text: 'Body one' }),
    item('text', { text: 'Body three' }),
  ])
  const result = reconcileBlocks(after, anchors)

  assert.deepEqual(result.tombstones, ['p1-p2'])
  assert.deepEqual(result.blocks.map(block => block.id), ['p1-p1', 'p1-p3'])
})

test('blocks never share an id, even when a claimed old id collides with a fresh one', () => {
  const before = splitBlocks([item('text', { text: 'Alpha' }), item('text', { text: 'Beta' })])
  const anchors = anchorsOf(markdownOf(before))
  // 新解析只留下 Beta —— 它自己会被分到 p1-p1，而旧锚点 p1-p2 认领的是 Beta。
  const after = splitBlocks([item('text', { text: 'Beta' })])
  const result = reconcileBlocks(after, anchors)

  assert.equal(new Set(result.blocks.map(block => block.id)).size, result.blocks.length, 'id 必须互不相同')
  assert.ok(result.blocks.some(block => block.id === 'p1-p2'), '认领的旧 id 优先')
})

test('reconciliation is idempotent and never mutates its inputs', () => {
  const before = splitBlocks([item('text', { text: 'Body one' }), item('text', { text: 'Body two' })])
  const anchors = anchorsOf(markdownOf(before))
  const after = splitBlocks([item('text', { text: 'Body one' }), item('text', { text: 'Body two' })])

  const snapshot = JSON.stringify(after)
  const first = reconcileBlocks(after, anchors)
  const second = reconcileBlocks(after, anchors)

  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(after), snapshot, '入参不得被修改')
})

test('missing or malformed inputs degrade to a plain copy, never throwing', () => {
  assert.deepEqual(reconcileBlocks(null, null).stats, { anchors: 0, blocks: 0, kept: 0, created: 0, renamed: 0, tombstones: 0 })
  assert.deepEqual(reconcileBlocks(undefined, []).blocks, [])

  const blocks = splitBlocks([item('text', { text: 'Body' })])
  const noAnchors = reconcileBlocks(blocks, [])
  assert.equal(noAnchors.stats.created, 1)
  assert.deepEqual(noAnchors.tombstones, [])

  // 标记里的 id 解析不出页码/类型时跳过，不参与对齐（拿不准就不认领）。
  assert.deepEqual(anchorsOf('<!-- b:not-an-id -->\nBody'), [])
  assert.deepEqual(anchorsOf('plain text without markers'), [])
})

test('a short prefix never claims a block it merely starts', () => {
  // 回归：长度守卫原本只挡「公共前缀比例」那一条，前缀分支在它之前返回 true，
  // 于是 5 字符的图注能认领整段正文的 id —— 挂在该段上的笔记与划线随之搬走。
  const before = splitBlocks([
    item('text', { text: 'Fig. 3' }),
    item('text', { text: 'Body one' }),
  ])
  const anchors = anchorsOf(markdownOf(before))

  // 重解析把图注并进了正文：新块以旧图注开头，但它不是同一段。
  const after = splitBlocks([
    item('text', { text: 'Fig. 3 shows the ablation results on three held-out sets.' }),
    item('text', { text: 'Body one' }),
  ])
  const result = reconcileBlocks(after, anchors)

  assert.equal(result.blocks[0].reconciled, 'new', '短前缀不得认领')
  assert.deepEqual(result.tombstones, ['p1-p1'], '旧图注应当报消失')
  assert.equal(result.stats.kept, 1, '只有真正相同的那段被保留')
})

test('a short block does not claim a long one, but a long prefix still matches', () => {
  // 闸门看短边：两边都够长时前缀仍然有效（重解析常见「同一段被多切/少切一句」）。
  const long = 'The quick brown fox jumps over the lazy dog near the river bank.'
  const before = splitBlocks([item('text', { text: long })])
  const anchors = anchorsOf(markdownOf(before))

  const shorter = 'The quick brown fox jumps over the lazy dog'
  const result = reconcileBlocks(splitBlocks([item('text', { text: shorter })]), anchors)
  assert.equal(result.blocks[0].reconciled, 'kept', '够长的前缀仍然认作同一块')
  assert.equal(result.blocks[0].id, 'p1-p1')

  // 反向：新块比旧锚点长一点点，同样保留。
  const longer = 'The quick brown fox jumps over the lazy dog near the river bank today.'
  const backwards = reconcileBlocks(splitBlocks([item('text', { text: longer })]), anchors)
  assert.equal(backwards.blocks[0].id, 'p1-p1')

  // 但长度差超过 2 倍就不是同一段了。
  const stretched = 'The quick brown fox jumps over the lazy dog near the river bank and then it kept running for a very long time indeed.'
  const far = reconcileBlocks(splitBlocks([item('text', { text: stretched })]), anchors)
  assert.equal(far.blocks[0].reconciled, 'new', '长度差过大不得靠前缀认领')
})

