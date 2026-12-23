import assert from 'node:assert/strict'
import test from 'node:test'

import { buildContextMessage } from '../lib/context.js'
import { DEFAULT_SETTINGS } from '../lib/storage.js'

/**
 * One paper record as the injection path sees it, after `usableDocument` has read its
 * Markdown: the outline is already the per-paper `outlineBudgetBytes` render.
 */
function paper(index, outlineText) {
  const stem = `paper-${String(index).padStart(3, '0')}`
  return {
    id: stem,
    pdfName: `${stem}.pdf`,
    markdownPath: `C:\\papers\\${stem}\\analysis\\${stem}.md`,
    outlinePath: `C:\\papers\\${stem}\\analysis\\${stem}.outline.md`,
    outlineText,
    outlineTruncated: false,
    markdownRevision: `rev-${index}`,
  }
}

function catalogue(count, outlineText) {
  return new Map(Array.from({ length: count }, (unused, index) => {
    const record = paper(index, outlineText)
    return [record.id, record]
  }))
}

const inject = (documents, options = {}) => buildContextMessage({
  desiredIds: [...documents.keys()],
  documents,
  id: 'ctx-1',
  sessionVersion: 4,
  ...options,
})

const stateOf = message => JSON.parse(message.source.sections.find(section => section.name === 'dsh-paper-state').text)
const textOf = message => message.content[0].text

// A folder scan queues an unbounded number of papers, and each one used to contribute a
// full outline block to the same message: 300 papers at the 32 KiB per-paper default is
// ~9.5 MiB in one request. The cap is per message, so the count itself is bounded.
test('one injected message is capped in total bytes, not per paper', () => {
  const documents = catalogue(300, `- 章节 [b:p1-h1 .. b:p1-p40]\n${'x'.repeat(32 * 1024)}`)
  const text = textOf(inject(documents))

  assert.ok(Buffer.byteLength(text, 'utf8') <= DEFAULT_SETTINGS.contextBudgetBytes,
    `the message must not exceed the per-message cap (${DEFAULT_SETTINGS.contextBudgetBytes} bytes), got ${Buffer.byteLength(text, 'utf8')}`)
  assert.ok(text.includes('<dsh-paper-reference>'), 'the papers that do fit keep their full block')
  // 🔴 降级只留**篇名**：注入里出现磁盘路径，模型就会去读盘而不用工具。
  assert.ok(/^- paper-\d+\.pdf \[.+\]$/m.test(text),
    'a paper that no longer fits is still listed by name')
  assert.doesNotMatch(text, /C:\\papers|analysis\\\\/, '注入消息里不出现任何文件路径')
  assert.match(text, /超出单条注入上限/)
  assert.ok((text.match(/<outline>/g) ?? []).length < 10,
    'only the papers the budget could carry keep an outline body')
})

// The cap has to be a real shrink, not a rounding: the same catalogue built with an
// effectively unbounded budget is the "before" the message-level cap replaced.
test('the cap shrinks the message by a measurable factor and the downgrade is observable', () => {
  const documents = catalogue(300, `- 章节 [b:p1-h1 .. b:p1-p40]\n${'x'.repeat(32 * 1024)}`)
  const capped = textOf(inject(documents))
  const uncapped = textOf(inject(documents, { contextBudgetBytes: 64 * 1024 * 1024 }))
  const cappedBytes = Buffer.byteLength(capped, 'utf8')
  const uncappedBytes = Buffer.byteLength(uncapped, 'utf8')

  assert.ok(uncappedBytes > 8 * 1024 * 1024, `an uncapped 300-paper message is ~9.5 MiB, got ${uncappedBytes}`)
  assert.ok(cappedBytes <= DEFAULT_SETTINGS.contextBudgetBytes, `capped to ${cappedBytes} bytes`)
  assert.ok(cappedBytes * 20 < uncappedBytes, `${uncappedBytes} → ${cappedBytes}: the cap is the difference, not noise`)
  assert.match(capped, /超出单条注入上限，只列名称/)
  assert.ok((capped.match(/<dsh-paper-reference>/g) ?? []).length < (uncapped.match(/<dsh-paper-reference>/g) ?? []).length,
    'full blocks are traded for name-only lines past the cap')
})

// Dropping papers silently would leave the model believing the set is smaller than it is,
// so the baseline the next round diffs against stays complete whatever the cap cut.
test('the delivery baseline keeps every selected paper even when the message was capped', () => {
  const documents = catalogue(300, 'x'.repeat(32 * 1024))
  const state = stateOf(inject(documents))
  assert.equal(state.active.length, 300)
  assert.equal(Object.keys(state.revisions).length, 300)
})

test('the configured byte cap is the one the message is built with', () => {
  const documents = catalogue(50, 'y'.repeat(8 * 1024))
  assert.ok(Buffer.byteLength(textOf(inject(documents, { contextBudgetBytes: 16 * 1024 })), 'utf8') <= 16 * 1024)
  const wider = textOf(inject(documents, { contextBudgetBytes: 128 * 1024 }))
  assert.ok(Buffer.byteLength(wider, 'utf8') > 16 * 1024, 'a larger cap carries more of the same catalogue')
})

// The full list of currently injected papers is a repeat of what the blocks above already
// said; it is worth its bytes only when the set itself changed.
test('the full list is re-listed only when the set changed, not on a revision-only round', () => {
  const documents = catalogue(3, '- 甲 [b:p1-h1 .. b:p1-p9]')
  const first = inject(documents)
  assert.match(textOf(first), /当前注入的论文：/)
  const baseline = stateOf(first)

  assert.equal(inject(documents, { deliveredState: baseline }), undefined,
    'an unchanged set with unchanged revisions says nothing')

  const revised = new Map([...documents].map(([id, record]) => [id, { ...record, markdownRevision: `${record.markdownRevision}-b` }]))
  const updated = textOf(inject(revised, { deliveredState: baseline }))
  assert.match(updated, /新增或更新注入：/, 'a revision change still ships the new outlines')
  assert.doesNotMatch(updated, /当前注入的论文：/, 'and does not repeat a list nobody changed')

  const grown = catalogue(4, '- 甲 [b:p1-h1 .. b:p1-p9]')
  assert.match(textOf(inject(grown, { deliveredState: baseline })), /当前注入的论文：/,
    'a fourth paper changes the set, so the list comes back')
})


// 论文尺寸不一：真实文献库里既有几行的小目录，也有上万字节的大目录。同一份预算下，
// 「放得下几篇」必须由**逐篇字节**决定，而不是由篇数或某篇的尺寸外推。
test('a catalogue of mixed outline sizes degrades by per-paper bytes, not by count', () => {
  const small = paper(0, '- 小目录 [b:p1-h1 .. b:p1-p2]')
  const medium = paper(1, `- 中目录 [b:p1-h1 .. b:p1-p40]\n${'m'.repeat(2 * 1024)}`)
  // 大目录刻意超过整条消息的预算，保证它必然放不下。
  const huge = paper(2, `- 大目录 [b:p1-h1 .. b:p1-p600]\n${'L'.repeat(256 * 1024)}`)
  const documents = new Map([small, medium, huge].map(record => [record.id, record]))

  const text = textOf(inject(documents))
  assert.ok(Buffer.byteLength(text, 'utf8') <= DEFAULT_SETTINGS.contextBudgetBytes,
    '混合尺寸的目录同样受单条消息字节上限约束')
  // 小目录必须在场：它是最该被保住的那一篇。
  assert.match(text, /小目录 \[b:p1-h1 \.\. b:p1-p2\]/)
  // 放不下的那篇降级为篇名行，而不是被整篇丢掉（也不再给路径：模型会去读盘）。
  assert.match(text, /^- paper-002\.pdf \[.+\]$/m)
  // 大目录的正文绝不能出现 —— 它的 256 KiB 要么整块保留、要么整块丢弃。
  assert.ok(!text.includes('L'.repeat(64)), 'a block that does not fit is dropped whole, never half')
  // 而放得下的中目录，其正文必须完整在场（同样是整块语义，这次是「保留」那一侧）。
  assert.ok(text.includes('m'.repeat(2 * 1024)), 'a block that fits is kept whole')
})

// 精确边界：断言必须落在「等于上限仍然放得下、多一字节就放不下」这条线上。
// 现有用例全部用 `<=`，无法区分「预算被正确执行」与「预算被放宽了」。
test('the budget boundary is exact: the largest fitting block is kept, one byte more is not', () => {
  const marker = (size) => `- 边界 [b:p1-h1 .. b:p1-p1]\n${'b'.repeat(size)}`
  // 只有一篇、且 id 是新的 —— 空 catalogue 不发消息，所以基准必须带一篇。
  const build = (size) => inject(new Map([['paper-000', paper(0, marker(size))]]))

  const baseline = textOf(build(0))
  assert.ok(Buffer.byteLength(baseline, 'utf8') <= DEFAULT_SETTINGS.contextBudgetBytes)

  // 二分找「仍能整块保留」的最大目录正文尺寸。
  let low = 0
  let high = 256 * 1024
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const text = textOf(build(mid))
    if (text.includes('<outline>') && !text.includes('超出单条注入上限')) low = mid
    else high = mid - 1
  }

  const atBoundary = textOf(build(low))
  assert.ok(atBoundary.includes('<outline>'), `${low} 字节的目录必须仍以整块保留`)
  assert.ok(Buffer.byteLength(atBoundary, 'utf8') <= DEFAULT_SETTINGS.contextBudgetBytes,
    `边界内的消息不得越过预算（${Buffer.byteLength(atBoundary, 'utf8')} > ${DEFAULT_SETTINGS.contextBudgetBytes}）`)

  const overBoundary = textOf(build(low + 1))
  assert.ok(Buffer.byteLength(overBoundary, 'utf8') <= DEFAULT_SETTINGS.contextBudgetBytes,
    '多一字节必须触发降级，而不是让消息越过预算')
  assert.ok(!overBoundary.includes('b'.repeat(low + 1)),
    '放不下的目录正文不得以半截形式出现在消息里')
})
