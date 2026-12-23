import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { markedSegments } from '../lib/blocks.js'
import { plainInlineText } from '../lib/inline-html.js'
import { createReadTool } from '../lib/read-tool.js'
import { queryIndex, rebuildIndex } from '../lib/search-index.js'
import { pageOf, scanMatches } from '../lib/search-scan.js'
import { parseQuery, searchableText } from '../lib/search-terms.js'
import { createToolHost } from '../lib/tool-host.js'
import { CONTENT_CONTRASTS, EXTENDED_CONTENT_CASES } from './fixtures/content-generality-extended.mjs'
import { tempRoot } from './helpers.mjs'

async function writeDocuments(root, items) {
  return Promise.all(items.map(async (item, index) => {
    const id = String(index + 1).padStart(64, '0')
    const document = { id, documentId: id, pdfName: 'variant-' + index + '.pdf', markdownPath: join(root, index + '.md') }
    await writeFile(document.markdownPath, '<!-- b:' + (item.blockId ?? 'p1-p1') + ' -->\n' + item.text)
    return document
  }))
}

test('content variants have exact hits through scans, indexes and Paper_read', async t => {
  const root = tempRoot(t)
  const documents = await writeDocuments(root, EXTENDED_CONTENT_CASES)
  const manifest = await rebuildIndex({ root, documents })
  const host = createToolHost({ root: join(root, 'tools'), ctx: { logger: { warn() {} } }, allDocuments: async () => documents })
  const tool = createReadTool({ papers: async () => documents, search: host.searchPapers })
  let indexedCases = 0
  for (const [index, item] of EXTENDED_CONTENT_CASES.entries()) {
    const document = documents[index]
    const expected = item.expected ? [item.blockId] : []
    const scanned = await scanMatches({ records: [document], query: item.query })
    assert.deepEqual(scanned.rows.map(hit => hit.blockId), expected, item.name)
    const indexed = await queryIndex({ root, manifest, documents: [document], query: item.query, offset: 0, limit: 50 })
    if (indexed !== null) {
      indexedCases++
      assert.deepEqual(indexed.hits, pageOf({ rows: scanned.rows, offset: 0, limit: 50 }), item.name)
    }
    const result = await tool.execute({ action: 'search', papers: [document.id], query: item.query })
    assert.equal(result.ok, true, item.name)
    assert.equal(result.total, expected.length, item.name)
    assert.deepEqual((result.hits ?? []).map(hit => hit.blockId), expected, item.name)
  }
  assert.ok(indexedCases > 0, 'the fixture must exercise the index as well as phrase scans')
})

test('cross-paper contrasts exclude near-matching code, formulas and markup attributes', async t => {
  for (const item of CONTENT_CONTRASTS) {
    const root = tempRoot(t)
    const documents = await writeDocuments(root, item.texts.map(text => ({ text })))
    const expected = item.expected.map(index => documents[index].id).sort()
    const host = createToolHost({ root, ctx: { logger: { warn() {} } }, allDocuments: async () => documents })
    const tool = createReadTool({ search: host.searchPapers })
    const result = await tool.execute({ action: 'search', query: item.query })
    assert.equal(result.ok, true, item.name)
    assert.deepEqual((result.hits ?? []).map(hit => hit.documentId).sort(), expected, item.name)
    const scanned = await scanMatches({ records: documents, query: item.query })
    assert.deepEqual(scanned.rows.map(hit => hit.documentId).sort(), expected, item.name)
  }
})

test('markup recognition retains literal placeholders, autolinks and explicit code queries', () => {
  assert.equal(searchableText('A <record title="a > b">visible signal</record>.'), 'A visible signal .')
  assert.equal(searchableText('A <svg:path data-origin="hiddenprobe"/> observation.'), 'A observation.')
  const literal = 'Use <operand>, <https://example.test/a/> and <reader@example.test>.'
  assert.equal(searchableText(literal), literal)
  assert.deepEqual(parseQuery('"<record title=\"a > b\">visible signal</record>"'), { words: [], phrases: ['visible signal'] })
  assert.deepEqual(parseQuery('"`<record>visible signal</record>`"'), { words: [], phrases: ['<record>visible signal</record>'] })
  assert.equal(searchableText('Use `<record>visible signal</record>` as XML.'), 'Use `<record>visible signal</record>` as XML.')
})

test('code indentation and quote containers do not swallow adjacent prose', () => {
  for (const [source, expected] of [
    ['Intro <b>word</b>.\n\n    <span>literal</span>\n    x-\n    y\n\nTail <i>text</i>.',
      'Intro word.\n\n    <span>literal</span>\n    x-\n    y\n\nTail text.'],
    ['> ~~~html\n> <span>literal</span>\n> ~~~\nTail <b>text</b>.', '> ~~~html\n> <span>literal</span>\n> ~~~\nTail text.'],
    ['> ~~~html\n> <span>literal</span>\n\nTail <b>text</b>.', '> ~~~html\n> <span>literal</span>\n\nTail text.'],
    ['>     <span>literal</span>\n\nTail <b>text</b>.', '>     <span>literal</span>\n\nTail text.'],
    ['Before line\n    Al<sub>g</sub>ebra follows.', 'Before line\n    Algebra follows.'],
  ]) assert.equal(plainInlineText(source), expected, source)
  const markdown = '<!-- b:p1-c1 -->\n\n    <span>literal</span>\n\n'
  assert.equal(markedSegments(markdown)[0].text, '<span>literal</span>')
  assert.equal(markedSegments(markdown, { preserveIndent: true })[0].text, '    <span>literal</span>')
})
