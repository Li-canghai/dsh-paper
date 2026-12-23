import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createPdfAnalysisTool } from '../lib/pdf-analysis-tool.js'
import { inspectPdf } from '../lib/documents.js'
import { selectPapers } from '../lib/library-tool.js'
import { classifySource, resolvePdfSource } from '../lib/source-resolver.js'
import { findSection, normalizeBlockId } from '../lib/slicing.js'
import { identifyDocument, normalizePunctuation } from '../lib/tool-identity.js'
import { tempRoot } from './helpers.mjs'

const ID_A = 'ab'.repeat(32)
const ID_B = 'cd'.repeat(32)
const record = (id, title) => ({ id, title, pdfName: id + '.pdf' })

test('literal paper names and fragments precede aliases in their matching tiers', () => {
  for (const [first, second, fragment] of [
    ['C++ Models', 'C# Models', 'C++'],
    ['α+β Analysis', 'α−β Analysis', 'α+β'],
    ['Energy-based Models', 'Energy based Models', 'Energy-based'],
    ['H₂O Transport', 'H2O Transport', 'H₂O'],
  ]) {
    const documents = [record(ID_A, first), record(ID_B, second)]
    assert.equal(identifyDocument(documents, first).document?.id, ID_A, first)
    assert.equal(identifyDocument(documents, second).document?.id, ID_B, second)
    assert.equal(identifyDocument(documents, fragment).document?.id, ID_A, fragment)
    assert.equal(identifyDocument(documents, ID_A.toUpperCase()).document?.id, ID_A)
  }
  const ambiguous = [record(ID_A, 'Models: Study'), record(ID_B, 'Models - Study')]
  assert.equal(identifyDocument(ambiguous, 'Models — Study').code, 'AMBIGUOUS_PAPER')
  assert.equal(identifyDocument(ambiguous, 'Models').code, 'AMBIGUOUS_PAPER')
  assert.equal(identifyDocument([{ ...record(ID_A, 'Memory'), pdfPath: 'C:\\Library\\Memory.pdf' }], 'D:\\Wrong\\Memory.pdf').code, 'PAPER_NOT_FOUND')
  for (const [first, second] of [['C++ Models', 'C# Models'], ['α+β Analysis', 'α−β Analysis']]) {
    assert.equal(identifyDocument([record(ID_B, second)], first).code, 'PAPER_NOT_FOUND')
  }
})

test('Unicode name matching retains marks that distinguish words across scripts', () => {
  for (const [first, second] of [
    ['कला', 'कल'], ['العَلَم', 'العِلْم'], ['กุ้ง', 'กง'],
  ]) {
    assert.notEqual(normalizePunctuation(first), normalizePunctuation(second), first)
    const documents = [record(ID_A, first + ' - Study'), record(ID_B, second + ' - Study')]
    assert.equal(identifyDocument(documents, first + ': Study').document?.id, ID_A)
    assert.equal(identifyDocument(documents, second + ': Study').document?.id, ID_B)
    assert.equal(identifyDocument([documents[0]], second + ' Study').code, 'PAPER_NOT_FOUND')
  }
  assert.equal(identifyDocument([record(ID_A, 'Café - Study')], 'Cafe\u0301: Study').document?.id, ID_A)
})

test('analysis reuses the same document for lowercase, uppercase and mixed-case addresses', async t => {
  const root = tempRoot(t)
  const pdfPath = join(root, 'Model.pdf')
  await writeFile(pdfPath, '%PDF-1.7 synthetic analysis input')
  for (const reference of [ID_A, ID_A.toUpperCase(), 'Ab'.repeat(32), '"' + ID_A.toUpperCase() + '"', "'" + ID_A + "'"]) {
    assert.deepEqual(await classifySource(reference, { cwd: root }), { sourceType: 'library', id: ID_A })
    let lookupId
    let submitted = 0
    const tool = createPdfAnalysisTool({
      resolveSource: (source, options) => resolvePdfSource(source, { ...options, cwd: root }),
      repository: { snapshot: async () => ({ documents: { [ID_A]: { pdfPath } }, jobs: {} }) },
      resolver: { add: async path => {
        submitted++
        assert.equal(path, pdfPath)
        return { job: { status: 'ready', documentId: ID_A }, document: { id: ID_A } }
      } },
    })
    const resolved = await resolvePdfSource(reference, { cwd: root, lookupDocument: async id => { lookupId = id; return { pdfPath } } })
    assert.equal(lookupId, ID_A)
    assert.equal(resolved.items.length, 1)
    assert.deepEqual(resolved.failures, [])
    const result = await tool.execute({ source: reference })
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'result')
    assert.equal(result.papers[0].documentId, ID_A)
    assert.equal(submitted, 1)
  }
  const unknown = await resolvePdfSource(ID_B.toUpperCase(), { cwd: root, lookupDocument: async () => undefined })
  assert.equal(unknown.items.length, 0)
  assert.equal(unknown.failures.length, 1)
  for (const reference of ['"' + pdfPath + '"', "'" + pdfPath + "'"]) {
    assert.deepEqual(await classifySource(reference, { cwd: root }), { sourceType: 'local', path: pdfPath })
  }
})

test('copied block handles normalize only complete wrappers', () => {
  for (const value of ['p2-p3', 'b:p2-p3', '[b:p2-p3]', '<!-- b:p2-p3 -->',
    '`p2-p3`', '`[b:p2-p3]`', '`<!-- b:p2-p3 -->`']) assert.equal(normalizeBlockId(value), 'p2-p3', value)
  for (const value of ['<!-- b:p2-p3', '<!-- b:p2-p3 --> <!-- b:p2-p4 -->', '`p2-p3', '[b:p2-p3 .. b:p2-p4]', '` `', '`b:`', 'b:']) {
    assert.equal(normalizeBlockId(value), value, 'invalid or multiple addresses must not be narrowed: ' + value)
  }
})

test('section fragments respect word boundaries beyond ASCII and retain CJK adjacency', () => {
  for (const [title, fragment, word] of [
    ['Измерение параметров', 'мет', 'параметров'],
    ['Έλεγχος παραμετροποίησης', 'μετ', 'παραμετροποίησης'],
    ['قياس المعلمون', 'علم', 'المعلمون'],
    ['Sensitivity evaluation', 'IV', 'evaluation'],
  ]) {
    const blocks = [{ id: 'p1-h1', type: 'heading', level: 1, sourceText: title },
      { id: 'p1-p1', type: 'para', sourceText: 'Independent section body.' }]
    assert.equal(findSection(blocks, fragment).code, 'SECTION_NOT_FOUND', title)
    assert.equal(findSection(blocks, word).index, 0, title)
    assert.equal(findSection(blocks, '<!-- b:p1-h1 -->').index, 0)
  }
  for (const [title, fragment] of [['系统结构研究', '结构'], ['结构Methods方法', 'Methods'], ['注意機構の評価', '注意機構']]) {
    const blocks = [{ id: 'p1-h1', type: 'heading', level: 1, sourceText: title },
      { id: 'p1-p1', type: 'para', sourceText: 'Body.' }]
    assert.equal(findSection(blocks, fragment).index, 0, title)
  }
})

test('canonical Unicode paper names retain their literal symbols before compatibility aliases', () => {
  for (const name of ['Café', 'Việt', 'Ångström', 'Ελλάδα', '가나다']) {
    const first = 'H₂O ' + name
    const second = 'H2O ' + name
    const documents = [record(ID_A, first), record(ID_B, second)]
    for (const form of ['NFC', 'NFD']) {
      assert.equal(identifyDocument(documents, first.normalize(form)).document?.id, ID_A, first + ' ' + form)
      assert.equal(identifyDocument(documents, second.normalize(form)).document?.id, ID_B, second + ' ' + form)
      const longer = documents.map(document => ({ ...document, title: document.title + ' Transport' }))
      assert.equal(identifyDocument(longer, first.normalize(form)).document?.id, ID_A)
      assert.equal(identifyDocument(longer, second.normalize(form)).document?.id, ID_B)
    }
  }
  const paths = [{ ...record(ID_A, 'Café'), markdownPath: '/papers/Café.md' }]
  assert.equal(identifyDocument(paths, '/papers/Cafe\u0301.md').code, 'PAPER_NOT_FOUND', 'explicit file paths keep their literal identity')
  const literalNames = [record(ID_A, 'Café'), record(ID_B, 'Cafe\u0301')]
  assert.equal(identifyDocument(literalNames, 'Café').document?.id, ID_A)
  assert.equal(identifyDocument(literalNames, 'Cafe\u0301').document?.id, ID_B)
})

test('library keyword filtering recognizes canonical text without folding distinct letters or symbols', () => {
  const items = [
    { documentId: ID_A, title: 'H₂O Café', authors: ['Åsa'], item: { tags: ['Ελλάδα'] } },
    { documentId: ID_B, title: 'H2O Cafe', authors: ['Asa'], item: { tags: ['Ελλαδα'] } },
  ]
  for (const query of ['Café', 'H₂O Café', 'Åsa', 'Ελλάδα']) {
    for (const form of ['NFC', 'NFD']) assert.deepEqual(selectPapers(items, { query: query.normalize(form) }).map(item => item.documentId), [ID_A], query + ' ' + form)
  }
  assert.deepEqual(selectPapers(items, { query: 'H2O' }).map(item => item.documentId), [ID_B])
  assert.deepEqual(selectPapers(items, { query: 'Cafè' }), [])
  assert.deepEqual(selectPapers(items, { query: 'H₂O', status: 'read' }), [], 'text normalization must not bypass other filters')
  assert.equal(selectPapers([{ documentId: ID_A, title: 'Cafe\u0301' }], { query: 'e' }).length, 1, 'existing literal substring matches remain available')
})

test('literal section titles and ancestor paths precede compatibility aliases', () => {
  for (const [first, second] of [['H₂O Café', 'H2O Café'], ['α−β Analysis', 'α-β Analysis'], ['Ａ Model', 'A Model']]) {
    const blocks = [first, second].flatMap((title, index) => [
      { id: 'p' + (index + 1) + '-h1', type: 'heading', level: 1, sourceText: title },
      { id: 'p' + (index + 1) + '-p1', type: 'para', sourceText: 'Body ' + index },
    ])
    for (const form of ['NFC', 'NFD']) {
      assert.equal(findSection(blocks, first.normalize(form)).index, 0, first)
      assert.equal(findSection(blocks, second.normalize(form)).index, 2, second)
      assert.equal(findSection(blocks, first.split(' ')[0].normalize(form)).index, 0, first + ' fragment')
      assert.equal(findSection(blocks, second.split(' ')[0].normalize(form)).index, 2, second + ' fragment')
    }
    const nested = blocks.flatMap(block => block.type !== 'para' ? [block] : [
      { ...block, id: block.id + '-h', type: 'heading', level: 2, sourceText: 'Results' }, block,
    ])
    assert.equal(findSection(nested, first.normalize('NFD') + ' / Results').index, 1)
    assert.equal(findSection(nested, second.normalize('NFD') + ' / Results').index, 4)
    assert.equal(findSection(nested, 'Results').code, 'AMBIGUOUS_SECTION')
  }
  const compatible = [{ id: 'p1-h1', type: 'heading', level: 1, sourceText: 'Ａ Model' },
    { id: 'p1-p1', type: 'para', sourceText: 'A single compatible section.' }]
  assert.equal(findSection(compatible, 'A Model').index, 0, 'compatibility fallback remains available')
  assert.equal(findSection(compatible, 'A').index, 0, 'partial compatibility fallback remains available')
})

test('a section reference containing only formatting cannot select an arbitrary section', () => {
  const blocks = [{ id: 'p1-h1', type: 'heading', level: 1, sourceText: '1 Evaluation (Models)' },
    { id: 'p1-p1', type: 'para', sourceText: 'Must not be returned for an empty selector.' }]
  for (const reference of ['<sub></sub>', '<i> </i>', '<b>\n</b>']) {
    assert.equal(findSection(blocks, reference).code, 'SECTION_REQUIRED', reference)
  }
  assert.equal(findSection(blocks, 'Evaluation (Models)').index, 0)
})

test('analysis accepts the same mixed-validity batch line endings in both parsing modes', async t => {
  const root = tempRoot(t)
  const paths = [join(root, 'Café, Δ+.pdf'), join(root, '方法 H₂O.pdf')]
  for (const path of paths) await writeFile(path, '%PDF-1.7 synthetic batch input')
  const missing = join(root, 'missing.pdf')
  for (const separator of ['\n', '\r\n', '\r']) {
    for (const library of [true, false]) {
      const accepted = []
      const items = new Map(), done = []
      const parseExport = {
        items, start: async () => {},
        add: async paths => { for (const path of paths) items.set(path, { id: path, pdfPath: path, pdfName: path, status: 'pending' }) },
        startRun: async id => {
          accepted.push(id)
          items.delete(id)
          done.push({ id, markdown: id.replace(/\.pdf$/i, '.md') })
        },
        list: () => ({ items: [...items.values()], done }),
      }
      const tool = createPdfAnalysisTool({
        parseExport, inspectPdf,
        resolveSource: (source, options) => resolvePdfSource(source, { ...options, cwd: root }),
        repository: { snapshot: async () => ({ documents: {}, jobs: {} }) },
        resolver: { add: async path => {
          assert.equal(library, true, 'standalone parsing must not write the library')
          accepted.push(path)
          const documentId = path === paths[0] ? ID_A : ID_B
          return { job: { status: 'ready', documentId }, document: { id: documentId } }
        } },
      })
      const result = await tool.execute({ source: ['"' + paths[0] + '"', missing, paths[1]].join(separator), library })
      assert.equal(result.ok, true, JSON.stringify({ separator, library, result }))
      assert.equal(result.mode, 'result')
      assert.equal(result.papers.length, 2)
      assert.equal(result.failures.length, 1)
      assert.deepEqual(accepted, paths)
    }
  }
})
