import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { citationMetadata, citationMetadataOfRecord, citationMetadataWithDisk, metadataFromFileName } from '../lib/citation-metadata.js'
import { bibtex } from '../lib/export.js'

/**
 * 引用元数据的补齐。
 *
 * 🔴 真实数据驱动（73 篇库，实测）：`state.json` 里 authors 只有 47 条、year 只有 **5** 条，
 * 于是 68 篇引用全是 `n.d.`、26 篇连 `author` 字段都不出现 —— 一份参考文献表都生成不出来。
 * 而渲染器本身是对的（拿一篇齐全的论文试过），所以问题在**输入覆盖率**。
 *
 * 三个来源都是现成事实：记录上的值、文件名、`sourceDir` 里磁盘上的规范文件名。
 * 本模块只补空字段 —— 记录里的值来自出版方元数据，比文件名准，绝不能被覆盖。
 */

const roots = []

test('disk metadata follows the bound source PDF and never borrows a neighbouring paper', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-citation-identity-'))
  roots.push(dir)
  const main = 'Z Author - 2025 - Main.pdf'
  await writeFile(join(dir, main), '%PDF-1.7 main')
  await writeFile(join(dir, 'A Author - 1999 - Supplement.pdf'), '%PDF-1.7 supplement')
  const bound = { pdfName: 'paper.pdf', sourceDir: dir, sourcePdfPath: join(dir, main) }
  const result = await citationMetadataOfRecord(bound, '')
  assert.deepEqual(result.authors, ['Z Author'])
  assert.equal(result.year, '2025')
  const unknown = await citationMetadataWithDisk({ pdfName: 'unknown.pdf', sourceDir: dir })
  assert.deepEqual(unknown.authors, [])
  assert.equal(unknown.year, '')
})
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

test('从文件名拆出作者与年份；没有 " - YYYY - " 就整段放弃（不猜）', () => {
  // 🔴 `etal: true` 是必须的：文件名只写了「首作者 et al.」，名单并不完整。
  // 少了这个标记，引用就会写成「Prateek Chhikara. …」（单作者断言），而 Mem0 实际 5 人署名。
  assert.deepEqual(
    metadataFromFileName('Prateek Chhikara et al. - 2025 - Mem0- Building Production-Ready AI Agents.pdf'),
    { authors: ['Prateek Chhikara'], year: '2025', etal: true },
  )
  // 两位作者：逗号是分隔符（无分号语境）。
  // 两位作者并列、没有 et al. → 名单完整，etal 为假。
  assert.deepEqual(
    metadataFromFileName('Mofasshara Rafique, Laurent Bindschaedler - 2026 - ClawVM- Harness-Managed Virtual Memory.pdf'),
    { authors: ['Mofasshara Rafique', 'Laurent Bindschaedler'], year: '2026', etal: false },
  )
  // 🔴 没有年份段时**不能**把第一段当作者：那多半是标题的一部分。
  assert.equal(metadataFromFileName('LONGMEMEVAL - BENCHMARKING CHAT ASSIST-ANTS.pdf'), null)
  assert.equal(metadataFromFileName('Evaluating Very Long-Term Conversational Memory.pdf'), null)
  assert.equal(metadataFromFileName(''), null)
})

test('段尾的 et al. 必须剥掉：它不是作者名', () => {
  // 留着会让 bibtex 写成 author = {Prateek Chhikara et al.}，APA 写成
  // "Prateek Chhikara et al. (2025)" —— 两处都把「还有别人」当成了一个人的姓。
  for (const name of ['X Y et al. - 2024 - T.pdf', 'X Y et al - 2024 - T.pdf', 'X Y 等 - 2024 - T.pdf']) {
    const meta = metadataFromFileName(name)
    assert.deepEqual(meta.authors, ['X Y'], name)
    assert.equal(meta.year, '2024', name)
  }
})

test('已有值优先：记录上的 authors / year 不被文件名覆盖', () => {
  const meta = citationMetadata({
    authors: ['Zhen Tao'],
    year: '2026',
    pdfName: 'Someone Else et al. - 1999 - Wrong.pdf',
  })
  assert.deepEqual(meta.authors, ['Zhen Tao'])
  assert.equal(meta.year, '2026')
  assert.equal(meta.filledAuthors, false)
  assert.equal(meta.filledYear, false)
})

test('canonical organization and suffix names survive citation metadata reads', async () => {
  const authors = ['Research and Development, Inc.', 'John Doe, Jr.']
  const metadata = await citationMetadataOfRecord({ title: 'A Paper', authors, year: '2025' }, '')
  assert.deepEqual(metadata.authors, authors)
  assert.match(bibtex({ ...metadata, title: 'A Paper' }), /Research and Development, Inc\. and John Doe, Jr\./)
  assert.equal(metadata.etal, false)
})

test('缺哪补哪：只有 year 缺时 authors 原样保留', () => {
  const meta = citationMetadata({
    authors: ['Zhen Tao', 'Jinxiang Zhao'],
    pdfName: '',
    year: '',
  })
  assert.deepEqual(meta.authors, ['Zhen Tao', 'Jinxiang Zhao'])
  assert.equal(meta.year, '')
  // 全都没有时，filled* 才为真。
  const nothing = citationMetadata({ pdfName: 'A B - 2020 - T.pdf' })
  assert.deepEqual(nothing.authors, ['A B'])
  assert.equal(nothing.year, '2020')
  assert.equal(nothing.filledAuthors, true)
  assert.equal(nothing.filledYear, true)
})

test('磁盘名是第三层：记录与文件名都没有时读 sourceDir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-citedisk-'))
  roots.push(dir)
  await writeFile(join(dir, 'Di Wu et al. - 2025 - LongMemEval- Benchmarking.pdf'), '%PDF-1.7 x')
  const meta = await citationMetadataWithDisk({
    // 记录里是旧名、没有年份 —— 这正是 64/73 篇的真实形状。
    pdfName: 'LONGMEMEVAL - BENCHMARKING CHAT ASSIST-ANTS.pdf',
    sourceDir: dir,
    authors: undefined,
    year: undefined,
  })
  assert.deepEqual(meta.authors, ['Di Wu'])
  assert.equal(meta.year, '2025')
  assert.match(meta.fromDiskName, /LongMemEval/)
})

test('磁盘读不到就原样退回上一层，不报错（引用少一个年份不该让导出失败）', async () => {
  const missing = await citationMetadataWithDisk({ pdfName: 'A - 2020 - T.pdf', sourceDir: 'C:\\definitely\\not\\here' })
  assert.deepEqual(missing.authors, ['A'])
  assert.equal(missing.year, '2020')
  assert.equal(missing.fromDiskName, '')

  const noDir = await citationMetadataWithDisk({ pdfName: 'A - 2020 - T.pdf' })
  assert.equal(noDir.year, '2020')
  assert.equal(noDir.fromDiskName, '')

  // 目录里只有不带年份的 PDF：整段放弃，仍是上一层的结果。
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-citedisk2-'))
  roots.push(dir)
  await writeFile(join(dir, 'no-year-here.pdf'), '%PDF-1.7 x')
  const bare = await citationMetadataWithDisk({ pdfName: 'A - 2020 - T.pdf', sourceDir: dir })
  assert.equal(bare.year, '2020')
  assert.equal(bare.fromDiskName, '')
})


// 🔴 Paper_library get 与 Paper_library citation 共用这一个函数 —— 两条路径各拼一遍输入时，
// 同一条 Mem0 在 citation 是 5 位作者、在 get 只有首位（实测 19/73 漂）。
test('citationMetadataOfRecord：块列表的完整名单优先于文件名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-citeblocks-'))
  roots.push(dir)
  const contentPath = join(dir, 'p.content.json')
  await writeFile(contentPath, JSON.stringify([
    { type: 'text', text: 'Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Prateek Chhikara, Dev Khant, Saket Aryan, Taranjeet Singh, Deshraj Yadav', page_idx: 0 },
    { type: 'text', text: 'Abstract', text_level: 2, page_idx: 0 },
  ]))
  const meta = await citationMetadataOfRecord(
    { pdfName: 'Prateek Chhikara et al. - 2025 - Mem0- Building Production-Ready AI Agents.pdf' },
    contentPath,
  )
  assert.equal(meta.authors.length, 5, '块列表有全部 5 位，不能被文件名压成 1 位')
  assert.equal(meta.etal, false, '完整名单不能标「等」')
  assert.equal(meta.year, '2025')
  assert.equal(meta.filledAuthors, true, '相对原始记录仍是补出来的')
})

// 🔴 实测 ClawVM：两位作者分处两个文本块，块解析只拿到首位并**自己标了 etal**。
// 此时块列表承认「没拿全」，而文件名（出版方元数据）有完整两位 —— 必须换源，
// 否则就是把两人论文写成一人（错作者比没作者更糟）。
test('citationMetadataOfRecord：块列表自称不完整且文件名更长时改用文件名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-citeclaw-'))
  roots.push(dir)
  const contentPath = join(dir, 'p.content.json')
  await writeFile(contentPath, JSON.stringify([
    { type: 'text', text: 'ClawVM: Harness-Managed Virtual Memory for Stateful Tool-Using LLM Agents', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Mofasshara Rafique Independent Researcher Switzerland mo@hotmail.com', page_idx: 0 },
    { type: 'text', text: 'Laurent Bindschaedler Max Planck Institute for Software Systems Saarbruecken', page_idx: 0 },
    { type: 'text', text: 'Abstract', text_level: 2, page_idx: 0 },
  ]))
  const meta = await citationMetadataOfRecord(
    { pdfName: 'Mofasshara Rafique, Laurent Bindschaedler - 2026 - ClawVM- Harness-Managed Virtual Memory.pdf' },
    contentPath,
  )
  assert.deepEqual(meta.authors, ['Mofasshara Rafique', 'Laurent Bindschaedler'])
  assert.equal(meta.etal, false)
  assert.equal(meta.year, '2026')
})

test('citationMetadataOfRecord：记录自己的作者最高优先，块列表不覆盖它', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-citeown-'))
  roots.push(dir)
  const contentPath = join(dir, 'p.content.json')
  await writeFile(contentPath, JSON.stringify([
    { type: 'text', text: 'Some Title', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Prateek Chhikara, Dev Khant', page_idx: 0 },
  ]))
  const meta = await citationMetadataOfRecord(
    { authors: ['Zhen Tao'], year: '2026', pdfName: 'A B et al. - 1999 - Wrong.pdf' },
    contentPath,
  )
  assert.deepEqual(meta.authors, ['Zhen Tao'])
  assert.equal(meta.year, '2026')
  assert.equal(meta.filledAuthors, false)
  assert.equal(meta.filledYear, false)
})
test('两样都齐时根本不碰磁盘（元数据完整的论文走快路径）', async () => {
  const meta = await citationMetadataWithDisk({
    authors: ['Zhen Tao'],
    year: '2026',
    // 故意给一个不存在的目录：若它被读了，结果会退化。
    sourceDir: 'C:\\definitely\\not\\here',
  })
  assert.deepEqual(meta.authors, ['Zhen Tao'])
  assert.equal(meta.year, '2026')
  assert.equal(meta.fromDiskName, '')
})

test('recorded authors retain their completeness when parsed authors are incomplete', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-cite-complete-'))
  roots.push(dir)
  const contentPath = join(dir, 'paper.content.json')
  await writeFile(contentPath, JSON.stringify([
    { type: 'text', text: 'A Paper', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'Mofasshara Rafique Independent Researcher Switzerland', page_idx: 0 },
    { type: 'text', text: 'Abstract', text_level: 1, page_idx: 0 },
  ]))
  const authors = ['Mofasshara Rafique', 'Laurent Bindschaedler']
  const record = { authors, year: '2020', pdfName: 'paper.pdf' }
  const complete = await citationMetadataOfRecord(record, contentPath)
  assert.equal(complete.fromBlocks.etal, true, 'fixture must contain an incomplete parsed list')
  assert.deepEqual(complete.authors, authors)
  assert.equal(complete.etal, false)
  assert.ok(!bibtex({ ...complete, title: 'A Paper' }).includes('and others'))
  const derived = await citationMetadataOfRecord({ year: '2020', pdfName: 'paper.pdf' }, contentPath)
  assert.equal(derived.etal, true, 'a list actually taken from incomplete blocks keeps the flag')
  const cleared = await citationMetadataOfRecord({ ...record, clearedMetadata: ['authors'] }, contentPath)
  assert.deepEqual(cleared.authors, [])
  assert.equal(cleared.etal, false)
})
