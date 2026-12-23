import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DOCUMENT_ID_PATTERN,
  MAX_CANDIDATES,
  baseName,
  describeCandidate,
  identifyDocument,
  normalizeReference,
  stemOf,
} from '../lib/tool-identity.js'

/**
 * 模型怎么指认一篇论文。
 *
 * 这组用例盯的是**注入上下文里没有 documentId** 这件事：模型手上只有 `<pdf-name>`、
 * `<markdown-path>` 和章节树，所以 `paper` 必须能接受 id / 文件名 / 主名 / 路径。
 * 判据是「唯一命中才执行」——多命中时**不猜**，把候选交回去。
 */

const ID_A = 'a'.repeat(64)
const ID_B = 'b'.repeat(64)
const ID_C = 'c'.repeat(64)

const DOCS = [
  {
    id: ID_A,
    pdfName: 'Vaswani - 2017 - Attention Is All You Need.pdf',
    pdfPath: 'C:\\papers\\Vaswani - 2017 - Attention Is All You Need.pdf',
    markdownPath: 'C:\\dsh\\library\\' + ID_A + '\\Vaswani - 2017 - Attention Is All You Need.md',
    title: 'Attention Is All You Need',
  },
  {
    id: ID_B,
    pdfName: 'Attention Is All You Need (v2).pdf',
    pdfPath: 'D:\\inbox\\Attention Is All You Need (v2).pdf',
    markdownPath: 'C:\\dsh\\library\\' + ID_B + '\\Attention Is All You Need (v2).md',
  },
  {
    id: ID_C,
    pdfName: 'Devlin - 2019 - BERT.pdf',
    markdownPath: 'C:\\dsh\\library\\' + ID_C + '\\Devlin - 2019 - BERT.md',
  },
]

test('identifyDocument 认 64 位 id', () => {
  const hit = identifyDocument(DOCS, ID_A)
  assert.equal(hit.document?.id, ID_A)
  assert.ok(DOCUMENT_ID_PATTERN.test(ID_A))
})

test('explicit IDs cannot be overridden by title aliases or fall back to a different paper', () => {
  const documents = [{ id: ID_A, pdfName: 'A.pdf' }, { id: ID_B, title: ID_A }]
  assert.equal(identifyDocument(documents, ID_A).document?.id, ID_A)
  assert.equal(identifyDocument([{ id: ID_B, title: ID_A }], ID_A).code, 'PAPER_NOT_FOUND')
})

test('unknown paths and longer unrelated titles never fall back to a contained filename', () => {
  const documents = [{ id: ID_A, title: 'Memory', pdfName: 'Memory.pdf', sourcePdfPath: 'C:\\Project\\Memory.pdf' }]
  assert.equal(identifyDocument(documents, 'C:/Project/Memory.pdf').document?.id, ID_A)
  assert.equal(identifyDocument(documents, 'D:/Unrelated/Memory.pdf').code, 'PAPER_NOT_FOUND')
  assert.equal(identifyDocument(documents, 'Unknown Work on Memory').code, 'PAPER_NOT_FOUND')
})

test('identifyDocument 认 PDF 文件名与去掉 .pdf 的主名', () => {
  assert.equal(identifyDocument(DOCS, 'Devlin - 2019 - BERT.pdf').document?.id, ID_C)
  assert.equal(identifyDocument(DOCS, 'Devlin - 2019 - BERT').document?.id, ID_C)
  // 大小写不敏感：模型转述文件名时很少完全照抄。
  assert.equal(identifyDocument(DOCS, 'devlin - 2019 - bert.PDF').document?.id, ID_C)
})

test('identifyDocument 认 Markdown 绝对路径', () => {
  assert.equal(identifyDocument(DOCS, DOCS[0].markdownPath).document?.id, ID_A)
})

test('identifyDocument 剥掉成对引号与首尾空白', () => {
  assert.equal(normalizeReference('  "C:\\a\\b.pdf"  '), 'C:\\a\\b.pdf')
  assert.equal(normalizeReference("'x.pdf'"), 'x.pdf')
  assert.equal(normalizeReference('"half.pdf'), '"half.pdf', '单边引号原样保留')
  assert.equal(identifyDocument(DOCS, '  "' + ID_C + '"  ').document?.id, ID_C)
})

test('identifyDocument 在精确落空时按标题片段唯一命中', () => {
  // 精确轮全落空（没有哪条记录以这串结尾/相等），包含轮只命中 BERT 那条。
  const hit = identifyDocument(DOCS, 'Devlin - 2019')
  assert.equal(hit.document?.id, ID_C)
})

test('identifyDocument 多命中不猜，把候选交回去', () => {
  const hit = identifyDocument(DOCS, 'Attention')
  assert.equal(hit.document, undefined)
  assert.match(hit.error, /匹配到 2 篇/)
  assert.equal(hit.candidates?.length, 2)
  assert.match(hit.error, new RegExp(ID_A))
  assert.match(hit.error, new RegExp(ID_B))
})

test('identifyDocument 精确命中优先于包含命中', () => {
  // 「Attention Is All You Need」同时是 A 的主名与 B 名的前缀；精确轮只命中 A，不该报歧义。
  assert.equal(identifyDocument(DOCS, 'Attention Is All You Need').document?.id, ID_A)
})

test('identifyDocument 找不到与空引用都给出可执行的下一步', () => {
  const missing = identifyDocument(DOCS, '不存在的论文')
  assert.equal(missing.document, undefined)
  assert.match(missing.error, /找不到/)
  assert.match(missing.error, /Paper_library/)

  const empty = identifyDocument(DOCS, '   ')
  assert.match(empty.error, /没有给出论文/)
  assert.match(empty.error, /64 位 id/)
  assert.equal(identifyDocument([], ID_A).document, undefined, '空库不抛错，只报找不到')
})

test('describeCandidate 篇名在前、id 在后，候选数受 MAX_CANDIDATES 约束', () => {
  assert.equal(describeCandidate(DOCS[0]), `Vaswani - 2017 - Attention Is All You Need.pdf — ${ID_A}`)
  assert.equal(describeCandidate({ id: ID_A }), ID_A, '没有篇名时退回 id')
  const many = Array.from({ length: MAX_CANDIDATES + 2 }, (_, index) => ({ id: String(index).padStart(64, '0'), pdfName: `Attention ${index}.pdf` }))
  const hit = identifyDocument(many, 'Attention')
  assert.equal(hit.candidates?.length, MAX_CANDIDATES + 2, '候选数组本身完整')
  assert.equal(hit.error.split('\n').length, MAX_CANDIDATES + 1, '错误文本只列 MAX_CANDIDATES 条（首行 + N 条）')
})

test('baseName / stemOf 同时认两种分隔符（不依赖运行平台）', () => {
  assert.equal(baseName('C:\\papers\\a.pdf'), 'a.pdf')
  assert.equal(baseName('/home/me/a.pdf'), 'a.pdf')
  assert.equal(baseName('a.pdf'), 'a.pdf')
  assert.equal(stemOf('C:\\papers\\a.pdf'), 'a')
  assert.equal(stemOf('/home/me/a.b.md'), 'a.b', '只剥最后一层扩展名')
})
test('identifyDocument 认工作区里的论文文件夹名（用户看的就是它）', () => {
  // 文件名与标题都刻意与文件夹名无关 —— 命中只可能来自 sourceDir。
  // 精确轮与包含轮**各自**都能认出它（双层保障），所以这里只断言结果；
  // 两条路各自是否真的接了 sourceDir，见下一条用例。
  const withDir = [{ id: ID_C, pdfName: 'zzz.pdf', title: 'zzz',
    sourceDir: 'C:\\Project\\Memory\\Methods_and_Systems\\2023 - Generative Agents- Interactive Simulacra' }]
  assert.equal(identifyDocument(withDir, '2023 - Generative Agents- Interactive Simulacra').document?.id, ID_C)
  // 只有半截（包含轮）：同样要认得出。
  assert.equal(identifyDocument(withDir, '2023 - Generative Agents').document?.id, ID_C)
})

test('文件夹名互为前缀时，精确写法必须唯一命中（不报歧义）', () => {
  // 两条路都能认出文件夹名，但**只有精确轮**能在「互为前缀」时消歧：
  // `2023 - Generative Agents` 是另一条 `… Extended` 的前缀，包含轮会同时命中两篇。
  const a = { id: ID_A, pdfName: 'x.pdf', sourceDir: 'C:\\P\\2023 - Generative Agents' }
  const b = { id: ID_B, pdfName: 'y.pdf', sourceDir: 'C:\\P\\2023 - Generative Agents Extended' }
  assert.equal(identifyDocument([a, b], '2023 - Generative Agents').document?.id, ID_A)
  // 只写共同前缀时仍然不猜。
  assert.equal(identifyDocument([a, b], '2023 - Generative').document, undefined)
})

test('identifyDocument 对冒号/连字符/全角标点不敏感', () => {
  // 🔴 磁盘上的目录名把标题里的 `:` 规范成了 `-`（rename.js 的标题清理），
  // 而模型照论文标题写成 `:`。只比小写就会报「找不到」。
  // 两边各自排他：文件名不含同一串，命中只可能来自标点归一。
  const hyphenName = [{ id: ID_A, pdfName: 'zzz.pdf', title: 'Generative Agents- Interactive Simulacra' }]
  assert.equal(identifyDocument(hyphenName, 'Generative Agents: Interactive Simulacra').document?.id, ID_A)
  const colonTitle = [{ id: ID_B, pdfName: 'zzz.pdf', title: 'Generative Agents: Interactive Simulacra' }]
  assert.equal(identifyDocument(colonTitle, 'Generative Agents - Interactive Simulacra').document?.id, ID_B)
  // 归一不能把「不同的论文」折成同一串：词序不同的引用仍不该命中。
  assert.equal(identifyDocument(colonTitle, 'Interactive Simulacra Generative Agents').document, undefined)
})
