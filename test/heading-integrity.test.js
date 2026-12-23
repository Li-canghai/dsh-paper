import assert from 'node:assert/strict'
import test from 'node:test'
import { headingEntries, splitBlocks, withDocumentTitle } from '../lib/blocks.js'
import { buildOutline } from '../lib/outline.js'
import { findSection, renderBlock, sectionRange, sliceText } from '../lib/slicing.js'
import { exportHtml } from '../lib/export.js'

const h = (text, bbox, page_idx = 0) => ({ type: 'text', text, text_level: 2, bbox, page_idx })
const p = text => ({ type: 'text', text, page_idx: 0 })

test('a canonical root title is a display overlay; all original text and IDs survive', () => {
  const blocks = Object.freeze(splitBlocks([h('A Benchmark: ' + 'layout noise '.repeat(40)), h('1 Introduction'), p('body')]).map(Object.freeze))
  const original = structuredClone(blocks)
  const view = withDocumentTitle(blocks, 'A Benchmark: A Reliable Title')
  assert.deepEqual(blocks, original)
  assert.deepEqual(view.map(block => block.sourceText), blocks.map(block => block.sourceText))
  assert.deepEqual(view.map(block => block.id), blocks.map(block => block.id))
  assert.equal(headingEntries(view)[0].title, 'A Benchmark: A Reliable Title')
  assert.match(sliceText(view, 0, view.length), /^#+ A Benchmark: A Reliable Title/)
  assert.equal(findSection(view, 'A Benchmark: A Reliable Title').index, 0)
  const html = exportHtml({ blocks: view, title: 'A Benchmark: A Reliable Title' })
  assert.ok(html.includes('A Benchmark: A Reliable Title'))
  assert.ok(!html.includes('layout noise'))
  assert.equal(withDocumentTitle(blocks, ''), blocks)
})

test('legitimate repeated headings receive unique contextual titles and keep separate bodies', () => {
  const blocks = Object.freeze(splitBlocks([h('Paper'), h('1 First parent'), h('Results'), p('First body.'),
    h('2 Second parent'), h('Results'), p('Second body.'), h('3 Closing'), p('Conclusion')]).map(Object.freeze))
  const entries = headingEntries(blocks).filter(entry => !entry.noise)
  const repeated = entries.filter(entry => entry.title.endsWith('/ Results'))
  assert.deepEqual(repeated.map(entry => entry.title), ['1 First parent / Results', '2 Second parent / Results'])
  assert.equal(findSection(blocks, 'Results').candidates.length, 2)
  for (const entry of repeated) assert.equal(findSection(blocks, entry.title).index, entry.index)
  const outline = buildOutline(sliceText(blocks, 0, blocks.length), 32768, blocks)
  for (const node of outline.items) {
    const index = blocks.findIndex(block => block.id === node.startId)
    assert.equal(node.endId, blocks[sectionRange(blocks, index).to - 1].id)
  }
})

test('only an out-of-order detached duplicate is hidden; missing source text is never erased', () => {
  const blocks = splitBlocks([h('Paper'), h('Repeated example', [100, 780, 400, 800]), h('A Case Studies', [100, 80, 400, 100]),
    p('Intro'), h('Repeated example', [100, 150, 400, 170]), p('Example body'), h('B Other Studies', undefined, 1),
    h('Repeated example', undefined, 1), h('C Other Studies', undefined, 2), h('Repeated example', undefined, 2), p('Other body')])
  const entries = headingEntries(blocks)
  assert.equal(entries.find(entry => entry.index === 1).noise, true)
  assert.notEqual(entries.find(entry => entry.index === 7).noise, true, 'a cross-page empty source may have unparsed PDF text')
  assert.equal(blocks[1].sourceText, 'Repeated example')
})

test('authored titles that resemble generated addresses cannot make a displayed title ambiguous', () => {
  const blocks = splitBlocks([h('Paper'), h('Results'), p('one'), h('Other'), p('middle'), h('Results'), p('two'),
    h('Results [b:p1-h2]'), p('a literal title')])
  const entries = headingEntries(blocks).filter(entry => !entry.noise && !entry.toc)
  assert.equal(new Set(entries.map(entry => entry.title.toLowerCase())).size, entries.length)
  for (const entry of entries) assert.equal(findSection(blocks, entry.title).index, entry.index, entry.title)
})

test('geometry restores empty containers without absorbing numbered siblings or deleting short text', () => {
  const blocks = splitBlocks([h('Paper'), h('1 Setup'), p('Setup body'), h('Judge Prompt.', [100, 200, 250, 220]),
    h('Evaluator', [125, 230, 350, 250]), p('tiny'), h('2 Results'), p('Results body')])
  const range = findSection(blocks, 'Judge Prompt.')
  assert.match(sliceText(blocks, range.from, range.to), /Evaluator\n\ntiny/)
  assert.doesNotMatch(sliceText(blocks, range.from, range.to), /2 Results/)
  assert.ok(findSection(blocks, 'Evaluator').index >= 0, 'a valid short section remains addressable')
})

test('reading a table retains both its caption and its cells, including tables without captions', () => {
  const html = '<table><tr><td>memory</td><td>4096</td></tr></table>'
  const gfm = '| memory | 4096 |\n| --- | --- |'
  assert.equal(renderBlock({ type: 'table', sourceText: '', html }), gfm)
  assert.equal(renderBlock({ type: 'table', sourceText: 'Table 1: Settings', html }), 'Table 1: Settings\n\n' + gfm)
})

test('a nested full path resolves repeated headings', async () => {
  const blocks = splitBlocks([h('Paper'), h('1 Introduction'), p('intro'), h('References'), p('references'), h('C Appendix'), h('C.1 Ontology'), h('Practical values'), p('definition'), h('Children.'), p('one'),
    h('Protective values'), p('definition'), h('Children.'), p('two'), h('C.2 Other Ontology'), h('Practical values'), p('other'), h('C.3 End'), p('end')])
  const index = blocks.findIndex(block => block.sourceText === 'Children.')
  const entry = headingEntries(blocks).find(entry => entry.index === index)
  assert.equal(findSection(blocks, entry.path.join(' / ')).index, index)
  assert.equal(findSection(blocks, 'C.1 Ontology / Practical values / Children.').index, index)
})

test('an ambiguous ancestor path reports stable candidates instead of selecting a partial title', () => {
  const blocks = splitBlocks([h('Paper'), h('1 Parent'), h('Results'), p('one'), h('Other'), p('middle'),
    h('Results'), p('two'), h('2 End'), p('end')])
  const results = headingEntries(blocks).filter(entry => entry.path?.at(-1) === 'Results')
  assert.equal(results.length, 2)
  const outcome = findSection(blocks, results[0].path.join(' / '))
  assert.equal(outcome.code, 'AMBIGUOUS_SECTION')
  assert.deepEqual(outcome.candidates.map(candidate => candidate.blockId), results.map(entry => blocks[entry.index].id))
})
