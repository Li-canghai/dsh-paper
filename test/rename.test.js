/**
 * 改名（D156）。
 *
 * 这一组钉的是**不可逆操作的安全边界**：改名会搬动论文的全部资产，
 * 所以每条都要证明「该改的改了、不该动的一个字节没动」。
 *
 * 覆盖三层：
 *   1. 纯函数（lib/rename.js）—— 文件名怎么算；
 *   2. 执行器（lib/rename-document.js）—— 9 个文件搬家 + 记录同步 + 回滚；
 *   3. 元数据合成（composeRenameMetadata）—— 回退顺序。
 */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { access, link, mkdir, readdir, readFile, rename as renameFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { buildStem, cleanRenameMetadata, creatorSegment, disambiguateStem, isSameStem, MAX_STEM_CHARS, sanitizeSegment, sanitizeStemInput, splitAuthors, truncateTitle, yearSegment } from '../lib/rename.js'
import { composeRenameMetadata, moveFileNoClobber, renameAfterParse, renameDocument } from '../lib/rename-document.js'
import { PaperRepository } from '../lib/storage.js'
import { storePathsOf } from '../lib/store-paths.js'
import { PaperResolver } from '../lib/resolver.js'
import { createToolHost } from '../lib/tool-host.js'
import { effectiveMetadata } from '../lib/paper-metadata.js'
import { NO_SUBPROCESS, canSpawnChildProcess, tempRoot, withTimeout } from './helpers.mjs'

const exists = async path => access(path).then(() => true, () => false)
const DOC_ID = 'a'.repeat(64)

/** 造一篇「已入库」的论文：资产齐全（含可选的译文/划线），状态有记录。 */
async function seeded(t, { documentId = DOC_ID, pdfName = 'attention.pdf' } = {}) {
  const root = tempRoot(t, 'dsh-paper-rename-')
  const runtimeRoot = join(root, 'runtime')
  const repository = new PaperRepository(runtimeRoot)
  const paths = storePathsOf(runtimeRoot, { id: documentId, pdfName })
  await mkdir(paths.dir, { recursive: true })
  await writeFile(paths.pdf, '%PDF-1.7 rename bytes')
  await writeFile(paths.markdown, '# Attention\n')
  await writeFile(paths.outline, '- 目录\n')
  await writeFile(paths.translation, '{}\n')
  await writeFile(paths.reader, '{}\n')
  await writeFile(paths.item, '{}\n')
  await repository.update(state => {
    state.documents[documentId] = {
      id: documentId,
      pdfName,
      pdfPath: paths.pdf,
      hidden: false,
      artifact: { kind: 'sidecar', base: 'pdf-directory', markdownPath: pdfName.replace(/\.pdf$/i, '') + '.md', outlinePath: pdfName.replace(/\.pdf$/i, '') + '.outline.md', manifestPath: pdfName.replace(/\.pdf$/i, '') + '.dsh-paper.json', contentPath: pdfName.replace(/\.pdf$/i, '') + '.content.json' },
    }
  })
  return { root, runtimeRoot, repository, paths }
}

// ---------------------------------------------------------------------------
// 1. 纯函数

test('buildStem：抄 Zotero 的默认格式「作者 - 年份 - 标题」', () => {
  assert.equal(buildStem({ title: 'The First Room-Temperature Ambient-Pressure Superconductor', authors: ['Lee', 'Kim', 'Park'], year: '2023' }),
    'Lee et al. - 2023 - The First Room-Temperature Ambient-Pressure Superconductor')
  assert.equal(buildStem({ title: 'Deep Residual Learning', authors: ['He', 'Zhang'], year: '2016' }), 'He, Zhang - 2016 - Deep Residual Learning')
  // 缺字段就省略那一段，不留空格也不补占位。
  assert.equal(buildStem({ title: 'Some Paper', year: '2024' }), '2024 - Some Paper')
  assert.equal(buildStem({ title: 'Bare Title' }), 'Bare Title')
})

test('creatorSegment：分号是 arXiv PDF 的真实分隔符，不拆会把五位作者全塞进文件名（实测）', () => {
  // 🔴 真实 PDF 的 Author 字段：`Hanxiang Chao; Yihan Bai; Rui Sheng; Tianle Li; Yushi Sun`
  // 只按逗号拆的话整串被当成**一个**作者 → 既不写 et al.、名字长到侧栏换行。
  assert.equal(creatorSegment('Hanxiang Chao; Yihan Bai; Rui Sheng; Tianle Li; Yushi Sun'), 'Hanxiang Chao et al.')
  assert.equal(creatorSegment('Ashish Rana; Chia-Chien Hung'), 'Ashish Rana, Chia-Chien Hung', '两位分号 → 都列')
  assert.equal(creatorSegment('张三、李四、王五'), '张三 et al.', '中文顿号同样认')
  // 🔴 包成单元素数组也曾绕过拆分（composeRenameMetadata 踩过），splitAuthors 必须处理这种形状。
  assert.deepEqual(splitAuthors(['A; B; C']), ['A', 'B', 'C'])
  assert.equal(creatorSegment(['Hanxiang Chao; Yihan Bai', 'Rui Sheng']), 'Hanxiang Chao et al.')
})

test('splitAuthors：逗号是语境相关的（有分号时它是"姓, 名"，不是作者分隔符）', () => {
  // 🔴 两种约定不能在同一个串里混着读：`Smith, John; Jones, Mary` 是**两位**作者，
  // 各自写成 `姓, 名`。当成四位作者会把文件名搞成 `Smith, John, Jones, Mary`。
  assert.deepEqual(splitAuthors('Smith, John; Jones, Mary'), ['John Smith', 'Mary Jones'])
  assert.deepEqual(splitAuthors('Smith, John; and Jones, Mary'), ['John Smith', 'Mary Jones'], '连接词一并剥掉')
  // 没有分号时，逗号**就是**作者分隔符。
  assert.deepEqual(splitAuthors('He, Zhang'), ['He', 'Zhang'])
  assert.deepEqual(splitAuthors('He; Zhang'), ['He', 'Zhang'])
  // 多于一个逗号说不清是"姓, 名"还是作者分隔，原样保留而不是猜错。
  assert.deepEqual(splitAuthors('A, B, C; D'), ['A, B, C', 'D'])
})

test('author arrays preserve commas in organization names and personal suffixes', () => {
  const authors = ['Research and Development, Inc.', 'John Doe, Jr.']
  assert.deepEqual(splitAuthors(authors), authors)
  assert.deepEqual(cleanRenameMetadata({ authors }).authors, authors)
  assert.equal(creatorSegment(authors), authors.join(', '))
  assert.deepEqual(splitAuthors(['  Research and Development, Inc.  ', '', null]), [authors[0]])
})

test('buildStem：没有标题就返回空串（调用方据此放弃改名，绝不用 id 覆盖原名）', () => {
  assert.equal(buildStem({ authors: ['X'], year: '2024' }), '')
  assert.equal(buildStem({}), '')
  assert.equal(buildStem(null), '')
  assert.equal(buildStem({ title: '   ' }), '')
})

test('buildStem：et al. 的句点必须留住（逐段剥结尾点会把它变成 et al）', () => {
  const stem = buildStem({ title: 'T', authors: ['A', 'B', 'C'], year: '2020' })
  assert.equal(stem, 'A et al. - 2020 - T', '三作者写 et al. 且带句点')
  assert.equal(creatorSegment(['Solo']), 'Solo')
  assert.equal(creatorSegment(['A', 'B']), 'A, B')
  assert.equal(creatorSegment([]), '')
  assert.equal(creatorSegment('A, B, C'), 'A et al.', '逗号分隔的字符串同样收')
})

test('sanitizeSegment：非法字符按类别替换，而不是一律下划线', () => {
  // 🔴 分三类（实测反馈）：冒号是副标题分隔 → ` - `；`?` 是句末标点 → 去掉；
  // 其余真非法字符（`/ < > | *`）才换下划线。一律换下划线会让
  // `STALE: Can…Valid?` 变成 `STALE_ Can…Valid_`，既不是原文也不好看。
  assert.equal(sanitizeSegment('A/B: C<D>|E?F*G'), 'A_B - C_D__EF_G')
  // 真实那两篇的标题形态。
  assert.equal(sanitizeSegment('STALE: Can LLM Agents Know When Their Memories Are No Longer Valid?'),
    'STALE - Can LLM Agents Know When Their Memories Are No Longer Valid')
  assert.equal(sanitizeSegment('Title:'), 'Title', '分隔符残渣不该留成 " - "')
  // 🔴 控制字符肉眼看不见，落盘却直接失败 —— 必须替成下划线而不是原样带走。
  assert.equal(sanitizeSegment('Bad\u0000Title\nHere'), 'Bad_Title Here')
  // 🔴 片段级**刻意不剥**结尾点：`et al.` 是 Zotero 默认格式里的合法结尾，
  // 逐段剥会把它变成 `et al`（实测踩过）。剥尾点由 buildStem 在**最终主名**上做一次。
  assert.equal(sanitizeSegment('Trailing. . '), 'Trailing. .', '片段层保留尾点')
  assert.equal(sanitizeSegment('   '), '')
  assert.equal(sanitizeSegment(null), '')
})

test('尾点只在最终主名上剥一次：既留住 et al.，又不给文件名留尾点', () => {
  // 两个性质必须同时成立，这是把它们分别放在不同层的**理由**。
  assert.equal(buildStem({ title: 'T', authors: ['A', 'B', 'C'], year: '2020' }), 'A et al. - 2020 - T')
  assert.equal(buildStem({ title: 'Trailing. . ', authors: ['Q'], year: '2020' }), 'Q - 2020 - Trailing')
  // 仅标题、且标题自带结尾点（会被剥）；Windows 保留设备名另加下划线。
  assert.equal(buildStem({ title: 'Ends with dot.' }), 'Ends with dot')
  assert.equal(buildStem({ title: 'CON.' }), 'CON_')
})

test('truncateTitle：优先在词边界断开，找不到合适边界才硬截', () => {
  assert.equal(truncateTitle('aaa bbb ccc ddd eee', 11), 'aaa bbb')
  assert.equal(truncateTitle('short', 100), 'short')
  assert.equal(truncateTitle('abcdefghij', 4), 'abcd', '没有空格可用 → 硬截')
})

test('yearSegment：认 PDF 的 CreationDate，且挡住五位数字', () => {
  // 🔴 PDF 日期是 D:YYYYMMDD…，年份紧跟月份数字 —— 这是主格式，绝不能因为"后面还有数字"被拒。
  assert.equal(yearSegment("D:20231207093248+08'00'"), '2023')
  assert.equal(yearSegment('D:20240410211143Z'), '2024')
  assert.equal(yearSegment('2024'), '2024')
  assert.equal(yearSegment('2024-01-02'), '2024')
  assert.equal(yearSegment('12024'), '', '五位数字里的 2024 不是年份')
  assert.equal(yearSegment('0000'), '')
  assert.equal(yearSegment('no year'), '')
})

// 🔴 预算是**整体**的（审查 F31）：作者/年份合起来把 150 个字符吃光时，只保证「标题至少 20」
// 是不够的 —— 一个 200 字符的机构名作者配普通题名，主名曾到 226。撞名后缀同理：
// ` (<hash>)` 是 9 个字符，只按 8 个留预算就是 151。
test('主名长度上限是整体预算：长作者先收紧，撞名后缀也算进去', () => {
  const longAuthor = 'A'.repeat(200)
  const stem = buildStem({ title: 'A Short Title', authors: [longAuthor], year: '2024' })
  assert.ok(stem.length <= MAX_STEM_CHARS, `主名 ${stem.length} 字符，超过 ${MAX_STEM_CHARS}`)
  assert.ok(stem.includes('A Short Title'), '标题完整保留（它才是识别依据）')
  assert.ok(stem.includes('2024'), '年份保留')

  // 机构名列表（真实形状：一长串 Research and Development, Inc. 之类）同样不能顶穿。
  const institution = Array.from({ length: 20 }, (_, index) => `Research and Development Division ${index}`).join(', ')
  const org = buildStem({ title: 'X'.repeat(400), authors: [institution], year: '2023' })
  assert.ok(org.length <= MAX_STEM_CHARS, `机构作者 + 400 字符标题得到 ${org.length} 字符`)
  assert.ok(org.length >= MAX_STEM_CHARS - 10, '预算要尽量用满（词边界截断最多少一个词），而不是一超长就砍成很短的名字')

  // 只有标题也照样收口（没有作者/年份可让位）。
  const bare = buildStem({ title: 'y'.repeat(500) })
  assert.ok(bare.length <= MAX_STEM_CHARS)

  // 撞名后缀：` (<hash>)` 一共 9 个字符，两者相加必须仍在 150 以内。
  const full = 'z'.repeat(MAX_STEM_CHARS)
  const disambiguated = disambiguateStem(full, DOC_ID)
  assert.ok(disambiguated.length <= MAX_STEM_CHARS, `撞名后 ${disambiguated.length} 字符，超过 ${MAX_STEM_CHARS}`)
  assert.match(disambiguated, / \(aaaaaa\)$/, '后缀形状不变')
  assert.equal(disambiguateStem(disambiguated, DOC_ID), disambiguateStem(disambiguated, DOC_ID), '幂等')
  assert.ok(disambiguateStem('', DOC_ID).length <= MAX_STEM_CHARS, '空主名也要收口')

  // 不变量：任何组合都不超过上限（预算是整体算的，不是某一段的）。
  for (const authorLength of [0, 1, 20, 60, 120, 200, 400]) {
    for (const titleLength of [1, 20, 60, 150, 400]) {
      const produced = buildStem({
        title: 'w'.repeat(titleLength),
        authors: authorLength === 0 ? [] : ['Q'.repeat(authorLength)],
        year: authorLength % 2 === 0 ? '2021' : '',
      })
      assert.ok(produced.length <= MAX_STEM_CHARS, `作者 ${authorLength} + 标题 ${titleLength} 得到 ${produced.length} 字符`)
      assert.equal(produced, produced.replace(/[. ]+$/, ''), '结尾不留点号与空格')
    }
  }
})

test('disambiguateStem：用内容短哈希而不是 (2) 计数器（重复调用必须幂等）', () => {
  assert.equal(disambiguateStem('Title', DOC_ID), 'Title (aaaaaa)')
  assert.equal(disambiguateStem('Title', DOC_ID), disambiguateStem('Title', DOC_ID), '同 id 永远同结果')
  assert.notEqual(disambiguateStem('Title', DOC_ID), disambiguateStem('Title', 'b'.repeat(64)))
})

test('isSameStem：只比主名，含扩展名的 pdfName 与不含扩展名的主名要判为相同', () => {
  assert.equal(isSameStem('paper.pdf', 'paper'), true)
  assert.equal(isSameStem('paper', 'paper'), true)
  assert.equal(isSameStem('paper.pdf', 'other'), false)
})

test('cleanRenameMetadata：只收三个键，空值不挂', () => {
  assert.deepEqual(cleanRenameMetadata({ title: 'T', authors: ['A'], year: '2020', sourceType: 'arxiv', pdfPath: '/x' }),
    { title: 'T', authors: ['A'], year: '2020' })
  assert.deepEqual(cleanRenameMetadata(null), {})
  assert.deepEqual(cleanRenameMetadata({ title: '  ' }), {}, '空标题不挂键')
  assert.deepEqual(cleanRenameMetadata({ authors: 'A, B' }), { authors: ['A', 'B'] })
})

// ---------------------------------------------------------------------------
// 2. 元数据合成（回退顺序）

test('composeRenameMetadata：目录元数据优先，PDF 只补缺失的字段', () => {
  const both = composeRenameMetadata({
    catalog: { title: 'Catalog Title', authors: ['Cat'], year: '2017' },
    pdf: { title: 'Pdf Title', author: 'Pdf Author', created: 'D:20240410211143Z' },
  })
  assert.equal(both.title, 'Catalog Title')
  assert.deepEqual(both.authors, ['Cat'])
  assert.equal(both.year, '2017', '目录给了年份就不用 PDF 的编译时间')
  assert.equal(both.source, 'catalog')
})

test('composeRenameMetadata never treats PDF creation time as publication year', () => {
  const arxivLike = composeRenameMetadata({ pdf: { title: '', author: '', created: 'D:20240410211143Z' } })
  assert.equal(arxivLike.title, '', 'arXiv 的 LaTeX 产物没有 Title')
  assert.equal(arxivLike.year, '', '没有 Title 时不要把编译时间当出版年')
  assert.equal(arxivLike.source, 'none')
  const published = composeRenameMetadata({ pdf: { title: 'A Real Paper', author: 'Zhang', created: 'D:20231207093248+08\'00\'' } })
  assert.equal(published.title, 'A Real Paper')
  assert.deepEqual(published.authors, ['Zhang'])
  assert.equal(published.year, '')
  assert.equal(published.source, 'pdf')
})

for (const stem of ['attention', 'Renamed Paper']) {
  for (const fail of [false, true]) {
    test(`tool rename and metadata cannot overwrite one another (${stem}, failure=${fail})`, { timeout: 15000 }, async t => {
      const { repository, runtimeRoot, paths } = await seeded(t)
      await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => {
        record.title = 'Original Title'
        record.bibliography = { doi: '10.1000/old' }
      }))
      // Separate repository instances exercise the file lock, not an instance-local queue.
      const other = new PaperRepository(runtimeRoot)
      const host = repo => createToolHost({ repository: repo, root: runtimeRoot, ctx: { logger: {} }, serializeLibrary: operation => operation() })
      const write = repository.writeArchivedDocument.bind(repository)
      let enter, release
      const entered = new Promise(resolve => { enter = resolve })
      const proceed = new Promise(resolve => { release = resolve })
      repository.writeArchivedDocument = async document => {
        enter()
        await proceed
        await write(document)
        if (fail) throw new Error('fixture record commit failure')
      }
      const renaming = host(repository).runLibraryRequest({ action: 'rename', documentIds: [DOC_ID], name: stem })
      const renamed = renaming.then(value => ({ value }), error => ({ error }))
      let updating
      try {
        await entered
        updating = host(other).runLibraryRequest({ action: 'metadata', documentIds: [DOC_ID], fields: { doi: '10.1000/new' } })
          .then(value => ({ value }), error => ({ error }))
        // A queued state read completes after metadata without a document lock; with the lock
        // it completes while metadata waits. This makes the old lost-update sequence deterministic.
        await other.update(() => {})
      } finally {
        release()
      }
      const [result, updated] = await Promise.all([renamed, updating])
      assert.ifError(updated.error)
      if (fail) assert.match(result.error?.message ?? '', /fixture record commit failure/)
      else assert.equal(result.value.ok, true)
      assert.equal(updated.value.ok, true)
      const record = (await other.snapshot()).documents[DOC_ID]
      assert.equal(record.bibliography.doi, '10.1000/new')
      assert.equal((await effectiveMetadata(record)).bibliography.doi, '10.1000/new')
      assert.equal(await exists(record.pdfPath), true)
      if (fail) assert.equal(record.pdfPath, paths.pdf)
    })
  }
}

test('a metadata writer in another process waits for rename rollback', { timeout: 15000, skip: !canSpawnChildProcess() ? NO_SUBPROCESS : false }, async t => {
  const { repository, runtimeRoot } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => {
    record.title = 'Original Title'
    record.bibliography = { doi: '10.1000/old' }
  }))
  let enter, release
  const entered = new Promise(resolve => { enter = resolve })
  const proceed = new Promise(resolve => { release = resolve })
  const write = repository.writeArchivedDocument.bind(repository)
  repository.writeArchivedDocument = async document => {
    enter()
    await proceed
    await write(document)
    throw new Error('fixture record commit failure')
  }
  const renaming = renameDocument({ repository, documentId: DOC_ID, stem: 'attention' })
    .then(value => ({ value }), error => ({ error }))
  await entered
  const child = fork(fileURLToPath(new URL('./fixtures/metadata-writer.mjs', import.meta.url)), [], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  let checkpoint, completed
  const reached = new Promise(resolve => { checkpoint = resolve })
  const result = new Promise(resolve => { completed = resolve })
  child.on('message', message => {
    if (message.checkpoint) checkpoint()
    else { completed(message); if (message.error) checkpoint() }
  })
  child.on('error', error => { completed({ error: error.message }); checkpoint() })
  t.after(async () => {
    release()
    await renaming
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  })
  child.send({ root: runtimeRoot, documentId: DOC_ID })
  try { await reached } finally { release() }
  const [renamed, updated, exit] = await Promise.all([renaming, result, exited])
  assert.match(renamed.error?.message ?? '', /fixture record commit failure/)
  assert.equal(updated.error, undefined)
  assert.deepEqual(exit, { code: 0, signal: null })
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.title, 'Original Title')
  assert.equal((await effectiveMetadata(record)).bibliography.doi, '10.1000/new')
})

// ---------------------------------------------------------------------------
// 3. 执行器：搬家 + 记录同步

test('renameDocument：9 个资产一起改名，记录与小名同步（D156）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  const result = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'New Title', authors: ['Zhang'], year: '2024' } })
  assert.equal(result.renamed, true)
  assert.equal(result.to, 'Zhang - 2024 - New Title.pdf')
  const stem = 'Zhang - 2024 - New Title'
  const next = storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: result.to })
  assert.equal(next.dir, paths.dir, '目录不变，只换主名')
  assert.equal(await exists(next.pdf), true, 'PDF 搬过去了')
  assert.equal(await exists(next.markdown), true, 'Markdown 搬过去了')
  assert.equal(await exists(next.outline), true, '目录搬过去了')
  assert.equal(await exists(next.translation), true, '译文搬过去了')
  assert.equal(await exists(next.reader), true, '划线搬过去了')
  assert.equal(await exists(next.item), true, '条目搬过去了')
  assert.equal(await exists(paths.pdf), false, '旧名文件不再存在')
  assert.equal(await exists(join(paths.dir, 'attention.md')), false, '旧 Markdown 不再存在')
  // 记录三处都要跟上：少一处，下次读盘就会把名字"读回"旧值。
  const state = await repository.snapshot()
  assert.equal(state.documents[DOC_ID].pdfName, result.to)
  assert.equal(state.documents[DOC_ID].artifact.markdownPath, stem + '.md')
  assert.equal(state.documents[DOC_ID].artifact.outlinePath, stem + '.outline.md')
  assert.equal(state.documents[DOC_ID].artifact.manifestPath, stem + '.dsh-paper.json')
  assert.equal(state.documents[DOC_ID].artifact.contentPath, stem + '.content.json')
  assert.equal(state.documents[DOC_ID].renamedBy, 'auto')
})

test('renameDocument：这次用到的元数据要落进记录与 manifest（否则冷归档后标题就没了）（D156）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  const result = await renameDocument({
    repository,
    documentId: DOC_ID,
    metadata: { title: 'Real Title', authors: 'A One; B Two', year: '2020' },
  })
  assert.equal(result.renamed, true)
  const record = (await repository.snapshot()).documents[DOC_ID]
  // 🔴 三级回退是唯一读过这些字段的地方，读到了却不留：下次还得重新 spawn uvx 去读 PDF；
  // 而 sidecar 的冷归档只留 {id, pdfPath, artifact}，title 只能靠 manifest 活下来。
  assert.equal(record.title, 'Real Title')
  assert.deepEqual(record.authors, ['A One', 'B Two'], '分号串已拆好再落盘')
  assert.equal(record.year, '2020')
  const manifest = JSON.parse(await readFile(join(paths.dir, result.to.replace(/\.pdf$/, '.dsh-paper.json')), 'utf8'))
  assert.equal(manifest.metadata.title, 'Real Title', 'manifest 里也要有（冷归档后靠它）')
  assert.equal(manifest.metadata.year, '2020')
  assert.deepEqual(manifest.metadata.authors, ['A One', 'B Two'])
})

test('renameDocument：元数据里没有的字段不许覆盖记录里已有的值', async t => {
  const { repository } = await seeded(t)
  // 记录里本来有作者，但这次只有标题可用（PDF 那级没读到作者）。
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.authors = ['Original Author']; record.year = '1999' }))
  await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'Only Title' } })
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.title, 'Only Title', '新拿到的标题要落')
  assert.deepEqual(record.authors, ['Original Author'], '没拿到作者时不许把原有的抹掉')
  assert.equal(record.year, '1999', '年份同理')
})

test('renameDocument：任务记录里的 pdfPath/pdfName 一起同步（否则解析重试会 ENOENT）（D156）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  // 这篇有一条**失败待重试**的解析任务，且 job 上冻结着旧路径（真实形状）。
  await repository.update(state => {
    state.jobs['job-parse'] = {
      id: 'job-parse', documentId: DOC_ID, sessionId: 's', status: 'failed', kind: 'parse',
      pdfPath: paths.pdf, pdfName: 'attention.pdf', error: '', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    }
    state.jobs['job-other'] = {
      id: 'job-other', documentId: 'b'.repeat(64), sessionId: 's', status: 'failed', kind: 'parse',
      pdfPath: paths.pdf, pdfName: 'other.pdf', error: '', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    }
  })
  const result = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'New Title', authors: ['Zhang'], year: '2024' } })
  assert.equal(result.renamed, true)
  const state = await repository.snapshot()
  // 🔴 job.pdfPath 是解析重试的**唯一**输入（resolver.retry → add(job.pdfPath)）。
  // 不同步的话，改名搬走文件之后重试会去 stat 一个已删路径 —— 实测报 ENOENT。
  const job = state.jobs['job-parse']
  assert.equal(job.pdfName, result.to, '任务记录的名字要跟着改')
  assert.equal(job.pdfPath, join(paths.dir, result.to), '任务记录的路径要指向搬过去的新文件')
  assert.equal(await exists(job.pdfPath), true, '任务记录的路径必须真实存在')
  // 别的篇的任务记录一个字不许动。
  assert.equal(state.jobs['job-other'].pdfName, 'other.pdf')
  assert.equal(state.jobs['job-other'].pdfPath, paths.pdf)
})

test('renameDocument：中途失败时状态与磁盘都不留错位（实测踩到过 state 说新名、盘上旧名）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  // 删掉 outline：writeArchivedDocument 要读它，读不到就抛 —— 制造一次「记录阶段失败」。
  await rm(paths.outline, { force: true })
  await assert.rejects(
    () => renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'New Title', authors: ['Zhang'], year: '2024' } }),
    /改名后记录未能更新/,
  )
  // 🔴 关键性质：**状态与磁盘必须自洽**。曾经是先提交 state 再写归档，归档一失败就留下
  // 「state 说新名、盘上还是旧名」的双真相（catch 只回滚文件、不回滚已提交的 state）。
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.pdfName, 'attention.pdf', 'state 退回旧名')
  const onDisk = (await readdir(paths.dir)).filter(name => name.endsWith('.pdf'))
  assert.deepEqual(onDisk, ['attention.pdf'], '盘上也退回旧名')
  assert.equal(record.pdfName, onDisk[0], '两边一致')
})

test('renameDocument：目标名已被占用时加短哈希兜底，且绝不覆盖别人的文件', async t => {
  const { repository, paths } = await seeded(t)
  // 同目录里先放一个"别人"的同名文件（另一篇论文留下的）。
  const occupied = join(paths.dir, 'Zhang - 2024 - New Title.pdf')
  await writeFile(occupied, '%PDF someone else')
  const result = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'New Title', authors: ['Zhang'], year: '2024' } })
  assert.equal(result.renamed, true)
  assert.equal(result.to, 'Zhang - 2024 - New Title (aaaaaa).pdf', '撞名 → 追加内容短哈希')
  // 🔴 覆盖别人的文件是不可逆的数据丢失，是这条兜底存在的**全部理由**。
  assert.equal(await readFile(occupied, 'utf8'), '%PDF someone else', '别人的文件一个字节都没动')
  const state = await repository.snapshot()
  assert.equal(state.documents[DOC_ID].pdfName, result.to)
  assert.equal(await exists(join(paths.dir, result.to)), true, '自己的新名在盘上')
})

test('renameDocument：文件名已经是目标名时不动（幂等）', async t => {
  const { repository } = await seeded(t, { pdfName: 'Zhang - 2024 - New Title.pdf' })
  const result = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'New Title', authors: ['Zhang'], year: '2024' } })
  assert.equal(result.renamed, false)
  assert.equal(result.reason, 'same')
})

test('renameDocument：手动改过名的论文不被自动改名覆盖（抄 Zotero 的粘性）', async t => {
  const { repository } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.renamedBy = 'manual' }))
  const blocked = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'Auto Title' } })
  assert.equal(blocked.renamed, false)
  assert.equal(blocked.reason, 'manual')
  // force：手动点「重命名」按钮时必须能改。
  const forced = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'Auto Title' }, force: true })
  assert.equal(forced.renamed, true)
  assert.equal(forced.to, 'Auto Title.pdf')
})

test('renameDocument：缺标题、id 无效、论文不存在都安静跳过（不抛）', async t => {
  const { repository } = await seeded(t)
  assert.equal((await renameDocument({ repository, documentId: DOC_ID, metadata: {} })).reason, 'no-title')
  assert.equal((await renameDocument({ repository, documentId: '', metadata: { title: 'T' } })).reason, 'invalid-id')
  assert.equal((await renameDocument({ repository, documentId: 'f'.repeat(64), metadata: { title: 'T' } })).reason, 'not-found')
})

/** 取 hydrate 后的文档视图（改名要 pdfPath 才能读 PDF 元数据）。 */
async function hydrated(repository) {
  const record = (await repository.snapshot()).documents[DOC_ID]
  return { ...record, pdfPath: record.pdfPath }
}

test('renameAfterParse：目录元数据缺标题时回退到 PDF，两者都没有才放弃', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  // 目录没给标题 → 用 PDF 的。
  const pdfStub = async () => ({ title: 'From Pdf', author: 'PdfAuthor', created: 'D:20200101000000Z', available: true })
  const viaPdf = await renameAfterParse({ repository, document: await hydrated(repository), metadata: {}, readPdfMetadata: pdfStub })
  assert.equal(viaPdf.renamed, true)
  assert.equal(viaPdf.to, 'PdfAuthor - From Pdf.pdf')
  assert.equal(viaPdf.source, 'pdf')
  assert.equal(await exists(storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: viaPdf.to }).pdf), true)
})

test('renameAfterParse：目录元数据齐了就不起 uvx 读 PDF（省一次子进程）（D156）', async t => {
  const { repository } = await seeded(t)
  let called = false
  const spy = async () => { called = true; return { title: 'Ignored', author: '', created: '', available: true } }
  const outcome = await renameAfterParse({
    repository,
    document: await hydrated(repository),
    metadata: { title: 'Catalog Title', authors: ['Cat'], year: '2020' },
    readPdfMetadata: spy,
  })
  assert.equal(outcome.renamed, true)
  // 目录已给全三项，PDF 那一路的每个字段都会被覆盖 —— 读它纯粹是白花一次进程启动。
  assert.equal(called, false, '目录元数据齐了就不该 spawn uvx')
  assert.equal(outcome.source, 'catalog')
})

test('renameAfterParse：目录只给了一部分时仍去读 PDF 补缺（该花的钱要花）', async t => {
  const { repository } = await seeded(t)
  let called = false
  const spy = async () => { called = true; return { title: 'From Pdf', author: 'PdfAuthor', created: 'D:20200101000000Z', available: true } }
  const outcome = await renameAfterParse({
    repository,
    document: await hydrated(repository),
    // 缺作者时读取 PDF 补作者；创建日期不补出版年。
    metadata: { title: 'Catalog Title' },
    readPdfMetadata: spy,
  })
  assert.equal(called, true, '缺字段就该去读 PDF')
  assert.equal(outcome.renamed, true)
  assert.equal(outcome.to, 'PdfAuthor - Catalog Title.pdf', 'PDF 仅补作者，不以创建日期补出版年')
})

test('renameAfterParse does not read PDF metadata solely to fill a missing publication year', async t => {
  const { repository } = await seeded(t)
  const outcome = await renameAfterParse({
    repository,
    document: await hydrated(repository),
    metadata: { title: 'Known Title', authors: ['Known Author'] },
    readPdfMetadata: async () => { assert.fail('creation time cannot supply a publication year') },
  })
  assert.equal(outcome.to, 'Known Author - Known Title.pdf')
  assert.equal((await repository.snapshot()).documents[DOC_ID].year, undefined)
})

test('renameAfterParse retains an existing publication year when PDF was generated later', async t => {
  const { repository } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.year = '2017' }))
  const outcome = await renameAfterParse({
    repository,
    document: await hydrated(repository),
    metadata: { title: 'Known Title' },
    readPdfMetadata: async () => ({ title: 'Known Title', author: 'Known Author', created: 'D:20261022000000Z' }),
  })
  assert.equal(outcome.to, 'Known Author - 2017 - Known Title.pdf')
  assert.equal((await repository.snapshot()).documents[DOC_ID].year, '2017')
})

test('renameAfterParse：PDF 读不出来（uvx 缺失/坏 PDF）时安静跳过，不抛', async t => {
  const { repository } = await seeded(t)
  const brokenStub = async () => ({ title: '', author: '', created: '', available: false, error: 'uvx not found' })
  const outcome = await renameAfterParse({ repository, document: await hydrated(repository), metadata: {}, readPdfMetadata: brokenStub })
  assert.equal(outcome.renamed, false)
  assert.equal(outcome.reason, 'no-title')
})

test('publishDocument 会继承已有的标题/作者/年份与粘性标记（重解析不该把它们抹掉）（D156）', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  const resolver = new PaperResolver(repository, { logger: { warn() {}, info() {}, error() {} } })
  // 先给记录安上元数据与手动改名标记（模拟「解析过一次」之后的状态）。
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => {
    record.title = 'Original Title'
    record.authors = ['Orig']
    record.year = '2019'
    record.renamedBy = 'manual'
  }))
  const record = (await repository.snapshot()).documents[DOC_ID]
  const paths = storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: record.pdfName })
  const markdown = await readFile(paths.markdown, 'utf8')
  // 重解析走 publishDocument：它**每次都是新造一条记录**，不继承就会把上面四项全丢掉。
  const published = await resolver.publishDocument({ hash: DOC_ID, name: record.pdfName, path: paths.pdf }, paths.markdown, {})
  assert.equal(published.title, 'Original Title', '标题要继承')
  assert.deepEqual(published.authors, ['Orig'], '作者要继承')
  assert.equal(published.year, '2019', '年份要继承')
  assert.equal(published.renamedBy, 'manual', '粘性标记要继承 —— 丢了下次自动改名就会覆盖用户的选择')
  assert.equal(markdown.trim() !== '', true)
})

test('排队解析：目录元数据经任务记录活到发布那一刻，再交给改名钩子（D156 端到端）', async t => {
  const root = tempRoot(t, 'dsh-paper-rename-queue-')
  const runtimeRoot = join(root, 'runtime')
  await mkdir(runtimeRoot, { recursive: true })
  await writeFile(join(runtimeRoot, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'k' }))
  const pdfPath = join(root, '1706.03762.pdf')
  await writeFile(pdfPath, '%PDF-1.7 queue bytes')
  const repository = new PaperRepository(runtimeRoot)
  let hook = null
  const resolver = new PaperResolver(repository, {
    logger: { warn() {}, info() {}, error() {} },
    sdkConfig: () => ({ command: 'uvx', packageSpec: 'x', secret: 's' }),
    sdkParse: async ({ outputDir }) => {
      const path = join(outputDir, 'full.md')
      await writeFile(path, '# Whatever\nBody\n')
      return { extract_path: path }
    },
    onRenamed: async ({ document, metadata }) => { hook = { pdfName: document.pdfName, metadata } },
  })
  const metadata = { title: 'Attention Is All You Need', authors: ['Vaswani', 'Shazeer', 'Parmar'], year: '2017' }
  const added = await resolver.add(pdfPath, 's1', { metadata })
  // 🔴 元数据必须挂在**任务记录**上：发布发生在 worker 里，add 的局部变量那时早就没了。
  assert.deepEqual(added.job.metadata, metadata, '任务记录带着元数据')
  await resolver.queue
  const document = Object.values((await repository.snapshot()).documents)[0]
  assert.equal(document.title, 'Attention Is All You Need', '标题落进文档记录（供归档与引用导出）')
  assert.deepEqual(document.authors, ['Vaswani', 'Shazeer', 'Parmar'])
  assert.equal(document.year, '2017')
  assert.equal(hook?.metadata?.title, 'Attention Is All You Need', '改名钩子拿得到同一份元数据')
})

test('publishDocument：新的目录元数据覆盖继承来的旧值（arXiv/DOI 的更正优先）', async t => {
  const { runtimeRoot, repository } = await seeded(t)
  const resolver = new PaperResolver(repository, { logger: { warn() {}, info() {}, error() {} } })
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.title = 'Stale Title'; record.year = '2019' }))
  const record = (await repository.snapshot()).documents[DOC_ID]
  const paths = storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: record.pdfName })
  const published = await resolver.publishDocument({ hash: DOC_ID, name: record.pdfName, path: paths.pdf }, paths.markdown,
    { metadata: { title: 'Fresh Title', authors: ['New'], year: '2024' } })
  assert.equal(published.title, 'Fresh Title', '本次带来的元数据要盖过继承值')
  assert.deepEqual(published.authors, ['New'])
  assert.equal(published.year, '2024')
})

test('renameAfterParse：readPdfMetadata 抛异常也要兜住（改名不该让解析失败）', async t => {
  const { repository } = await seeded(t)
  const throwingStub = async () => { throw new Error('boom') }
  const outcome = await renameAfterParse({ repository, document: await hydrated(repository), metadata: { title: 'Catalog Wins' }, readPdfMetadata: throwingStub })
  // 目录元数据仍在 → 照样能改；异常只被记一行日志。
  assert.equal(outcome.renamed, true)
  assert.equal(outcome.to, 'Catalog Wins.pdf')
})
// ---------------------------------------------------------------------------
// 4. 用户键入的主名（D181）

test('sanitizeStemInput：清洗复用文件名规则，并剥掉用户顺手打进来的 .pdf', () => {
  assert.deepEqual(sanitizeStemInput('  My   Paper.pdf '), { ok: true, stem: 'My Paper' })
  // 冒号是副标题分隔 → 换成分隔号；问号/感叹号在文件名里没有意义 → 去掉。
  assert.deepEqual(sanitizeStemInput('STALE: Can It Be Valid?'), { ok: true, stem: 'STALE - Can It Be Valid' })
  // 非法字符换下划线，而不是删掉（删掉会让两个不同的名字撞成一个）。
  assert.deepEqual(sanitizeStemInput('a/b'), { ok: true, stem: 'a_b' })
  // 结尾的点与空格在 Windows 上会被静默吃掉，最终主名必须干净。
  assert.deepEqual(sanitizeStemInput('Trailing...  '), { ok: true, stem: 'Trailing' })
  // 保留名加下划线，否则文件打不开。
  assert.deepEqual(sanitizeStemInput('CON'), { ok: true, stem: 'CON_' })
})

test('sanitizeStemInput：洗成空与超长都**拒绝**，不静默改成别的名字', () => {
  assert.deepEqual(sanitizeStemInput('   '), { ok: false, reason: 'empty', stem: '' })
  // 整串都是非法字符时同样只剩空白 —— 静默改成 '_' 会让用户以为打的字生效了。
  assert.equal(sanitizeStemInput('???').ok, false, '只剩标点也算空')
  const long = 'x'.repeat(MAX_STEM_CHARS + 1)
  assert.deepEqual(sanitizeStemInput(long), { ok: false, reason: 'too-long', stem: long }, '超长不截断，交给上层报错')
  assert.equal(sanitizeStemInput('x'.repeat(MAX_STEM_CHARS)).ok, true, '恰好到上限是允许的')
})

test('renameDocument：用户键入的主名直接搬 9 个资产，并置上手动粘性（D181）', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'My Own Name' })
  assert.equal(result.renamed, true)
  assert.equal(result.to, 'My Own Name.pdf')
  const next = storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: result.to })
  assert.equal(next.dir, paths.dir, '目录不变，只换主名')
  assert.equal(await exists(next.pdf), true)
  assert.equal(await exists(next.markdown), true)
  assert.equal(await exists(next.item), true)
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.pdfName, 'My Own Name.pdf')
  assert.equal(record.artifact.markdownPath, 'My Own Name.md')
  // 🔴 键入 = 手动意图：必须置粘性，否则下一次解析的自动改名会把用户打的名字覆盖掉。
  assert.equal(record.renamedBy, 'manual')
})

test('renameDocument：键入的名字撞名时**拒绝**，不静默加短哈希（磁盘名必须与打的一致）', async t => {
  const { repository, paths } = await seeded(t)
  const occupied = join(paths.dir, 'Taken.pdf')
  await writeFile(occupied, '%PDF someone else')
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'Taken' })
  assert.equal(result.renamed, false)
  assert.equal(result.reason, 'occupied')
  assert.equal(await readFile(occupied, 'utf8'), '%PDF someone else', '别人的文件一个字节都没动')
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.pdfName, 'attention.pdf', '拒绝时记录不变')
})

test('renameDocument：键入的名字洗成空 / 超长都安静拒绝，不抛也不改盘', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  const empty = await renameDocument({ repository, documentId: DOC_ID, stem: '   ' })
  assert.equal(empty.reason, 'invalid-name')
  const tooLong = await renameDocument({ repository, documentId: DOC_ID, stem: 'x'.repeat(MAX_STEM_CHARS + 1) })
  assert.equal(tooLong.reason, 'name-too-long')
  assert.equal(await exists(paths.pdf), true, '被拒绝时旧资产原地不动')
  assert.equal((await repository.snapshot()).documents[DOC_ID].pdfName, 'attention.pdf')
  assert.equal(storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: 'attention.pdf' }).pdf, paths.pdf)
})

test('renameDocument：键入与当前主名相同时幂等（逐字节构造的那份文件不再被搬）', async t => {
  const { repository } = await seeded(t)
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'attention' })
  assert.equal(result.renamed, false)
  assert.equal(result.reason, 'same')
})

test('renameDocument：键入路径同样要写下 manifest，冷归档后名字才读得回来（D181）', async t => {
  const { repository, paths } = await seeded(t)
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'Typed Name' })
  assert.equal(result.renamed, true)
  const manifestPath = join(paths.dir, 'Typed Name.dsh-paper.json')
  assert.equal(await exists(manifestPath), true, 'manifest 跟着主名搬过去并重写')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  // 🔴 hydrateDocument 会拿 manifest 的 pdfNameAtParse 覆盖记录上的名字：
  // 这里若还是旧名，下次读盘就把键入的名字"读回"旧值。
  assert.equal(manifest.pdfNameAtParse, 'Typed Name.pdf')
})
// ---------------------------------------------------------------------------
// 5. 显示名（title）与改名同步（D181 实测：界面显示的是 title，不是 pdfName）

test('renameDocument：键入改名同时把**显示名**改成这个名字（否则界面看着像没改）', async t => {
  const { repository } = await seeded(t)
  // 这篇的 title 是解析时算错的（真实案例：AgentPoison 被算成 "Broader Impacts"）。
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.title = 'Broader Impacts' }))
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'AgentPoison - Red-teaming LLM Agents' })
  assert.equal(result.renamed, true)
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.title, 'AgentPoison - Red-teaming LLM Agents', '显示名跟着键入的名字走')
  assert.equal(record.pdfName, 'AgentPoison - Red-teaming LLM Agents.pdf')
})

test('renameDocument：自动改名照旧把元数据标题落进记录（D156），键入路径不带元数据所以不打架', async t => {
  const { repository } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.title = 'Catalog Title' }))
  const result = await renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'New Title', authors: ['Zhang'], year: '2024' } })
  assert.equal(result.renamed, true)
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.pdfName, 'Zhang - 2024 - New Title.pdf')
  // D156 的既有口径：改名时**这次用到的元数据**要落进记录（否则冷归档后标题就没了）。
  assert.equal(record.title, 'New Title')
})

test('renameDocument：文件名已经对、只是显示名错时，仍要把显示名改掉并如实报告', async t => {
  const { runtimeRoot, repository, paths } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.title = 'Broader Impacts' }))
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'attention' })
  // 文件不用搬，但界面上的字必须变过来 —— 否则用户点了确认看不到任何变化。
  assert.equal(result.renamed, false)
  assert.equal(result.reason, 'same')
  assert.equal(result.titleUpdated, true)
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.title, 'attention')
  assert.equal(record.pdfName, 'attention.pdf')
  assert.equal(record.renamedBy, 'manual')
  // 文件一个都没搬：旧资产原地不动。
  assert.equal(await exists(paths.pdf), true)
  const next = storePathsOf(runtimeRoot, { id: DOC_ID, pdfName: 'attention.pdf' })
  assert.equal(next.pdf, paths.pdf)
})

test('renameDocument：显示名与键入的名字相同时不写盘（幂等，reason 仍是 same）', async t => {
  const { repository } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.title = 'attention' }))
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'attention' })
  assert.equal(result.reason, 'same')
  assert.equal(result.titleUpdated, undefined, '没有任何要写的字段时不要假称改了')
})

/**
 * 造一篇「已入库、随后被 compact 挪进冷归档」的论文：state 里没有它，archive/ 里有。
 *
 * `edit` 在驱逐**之前**改记录 —— 源目录、标题这类元数据只有走 `updateDocument` 才落得进 manifest，
 * 驱逐之后就只剩冷记录 + manifest 了。
 */
async function archived(t, { edit, ...options } = {}) {
  const seededWorkspace = await seeded(t, options)
  if (typeof edit === 'function') await seededWorkspace.repository.withDocumentWrite(DOC_ID, () => seededWorkspace.repository.updateDocument(DOC_ID, edit))
  // 先标成隐藏再 compact({ hiddenLimit: 0 })：这是 compact 唯一的驱逐路径。
  await seededWorkspace.repository.withDocumentWrite(DOC_ID, () => seededWorkspace.repository.updateDocument(DOC_ID, record => { record.hidden = true }))
  await seededWorkspace.repository.compact({ hiddenLimit: 0 })
  assert.equal((await seededWorkspace.repository.snapshot()).documents[DOC_ID], undefined, '夹具必须真的把它挪进冷归档')
  return seededWorkspace
}

test('renameDocument：冷归档的论文同样能改名（否则工具面会谎报「已更新显示名」）', async t => {
  const { repository, paths } = await archived(t)
  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'Cold Rename' })
  assert.equal(result.renamed, true)
  assert.equal(result.reason, 'ok')
  assert.equal(result.to, 'Cold Rename.pdf')
  // 盘上：该搬的都搬了，旧主名不留一份。
  assert.equal(await exists(join(paths.dir, 'Cold Rename.pdf')), true)
  assert.equal(await exists(paths.pdf), false, '旧主名不该还在')
  assert.equal(await exists(join(paths.dir, 'Cold Rename.md')), true, '正文跟着主名走')
  assert.equal(await exists(join(paths.dir, 'Cold Rename.dsh-paper.json')), true, 'manifest 同样要重写')
  // 记录层面：冷记录与 manifest 都要读得回新名与新的显示名。
  const cold = await repository.archivedDocument(DOC_ID)
  assert.equal(cold.pdfName, 'Cold Rename.pdf', 'manifest 的 pdfNameAtParse 必须换掉，否则下次读盘会读回旧名')
  assert.equal(cold.title, 'Cold Rename', '键入的名字同时是显示名')
  assert.equal(cold.renamedBy, 'manual', '粘性标记要落进 manifest（否则下一次自动改名会覆盖用户的选择）')
  // 🔴 state 里不该凭空长出这条记录：那会让已经被 compact 驱逐的论文重新变「热」并出现在列表里。
  assert.equal((await repository.snapshot()).documents[DOC_ID], undefined, '冷记录改名不写 state.documents')
})

test('工具面：资产整个不在磁盘上时改名如实报失败，不假装改过', async t => {
  const { repository, paths } = await archived(t)
  // 资产目录整个消失（用户手动清过 runtime / 换过机器）。冷记录上的元数据本来就在 manifest 上，
  // 它会跟着资产一起消失 —— 所以连「当前叫什么名字」都读不回来了。落在哪个 reason 不重要，
  // 重要的是**不许**回 ok:true 说「已更新显示名」。
  await rm(paths.dir, { recursive: true, force: true })
  const direct = await renameDocument({ repository, documentId: DOC_ID, stem: 'Nowhere' })
  assert.equal(direct.renamed, false)
  assert.equal(direct.reason, 'no-name')

  const host = createToolHost({ ctx: { logger: { info() {}, warn() {} } }, root: '', repository })
  const result = await host.runLibraryRequest({ action: 'rename', documentIds: [DOC_ID], name: 'Nowhere' })
  assert.equal(result.ok, false)
  assert.match(result.notice, /改名没有执行/)
})

test('工具面：改名结果逐项检查 —— 记录不存在时回失败，不许落到「已更新显示名」', async t => {
  const { repository } = await seeded(t)
  const host = createToolHost({ ctx: { logger: { info() {}, warn() {} } }, root: '', repository })
  const missing = await host.runLibraryRequest({ action: 'rename', documentIds: ['f'.repeat(64)], name: 'Whatever' })
  assert.equal(missing.ok, false, '记录不存在却回 ok:true 就是这个缺陷')
  assert.match(missing.notice, /不在本机文献库/)
})

test('renameDocument：冷归档改名保留工作区关联（重读若落在搬文件之后，元数据就没了）', async t => {
  const userDir = 'C:\\papers\\attention'
  const userPdf = 'C:\\papers\\attention.pdf'
  const { repository } = await archived(t, {
    // 标题不在这里断言：键入改名**故意**把显示名换成用户打的名字（D181），那是预期行为。
    // 作者才是「只存在于 manifest 上的元数据」，丢了就说明记录是从定位壳重造出来的。
    edit: record => { record.sourceDir = userDir; record.sourcePdfPath = userPdf; record.authors = ['Vaswani', 'Shazeer'] },
  })
  const before = await repository.archivedDocument(DOC_ID)
  assert.equal(before.sourceDir, userDir, '夹具：冷记录里必须先是有关联的')

  const result = await renameDocument({ repository, documentId: DOC_ID, stem: 'Cold Keep' })
  assert.equal(result.renamed, true)

  // 🔴 主名一改，manifest 已经被搬到新主名下。这时候再按旧主名去读它必然读不到，
  // 冷记录就只剩 { id, pdfPath, artifact } 这个定位壳 —— 用它造新记录再写回 manifest，
  // `sourceDir` / `sourcePdfPath` 就被当成「这次要显式清掉」删掉了（实测复现）。
  const cold = await repository.archivedDocument(DOC_ID)
  assert.equal(cold.sourceDir, userDir, '改名不该抹掉工作区关联')
  assert.equal(cold.sourcePdfPath, userPdf)
  assert.deepEqual(cold.authors, ['Vaswani', 'Shazeer'], '作者同样是 manifest 上的元数据，不该被抹掉')
  const nextPaths = storePathsOf(repository.root, { id: DOC_ID, pdfName: 'Cold Keep.pdf' })
  const manifest = JSON.parse(await readFile(nextPaths.manifest, 'utf8'))
  assert.equal(manifest.metadata.sourceDir, userDir, 'manifest 上也要留住')
})

test('renameDocument：提交状态失败时，冷记录与 manifest 一起退回旧名', async t => {
  // 先给一个原显示名：回滚要能证明「本次写进去的新标题与新标记都没留下」，而不只是「路径对了」。
  const { repository, paths } = await archived(t, { edit: record => { record.title = 'Original Display' } })
  const manifestPath = join(paths.dir, 'attention.dsh-paper.json')
  const manifestBefore = await readFile(manifestPath, 'utf8')

  // 注入最后一次状态写入失败：文件已搬到新主名、manifest 与冷记录也已按新名写过。
  const update = repository.update.bind(repository)
  repository.update = async () => { throw Object.assign(new Error('fixture state failure'), { code: 'EIO' }) }
  await assert.rejects(() => renameDocument({ repository, documentId: DOC_ID, stem: 'Cold Broken' }), /改名后记录未能更新/)
  repository.update = update

  // 文件退回旧名。
  assert.equal(await exists(paths.pdf), true, '原 PDF 回到旧名')
  assert.equal(await exists(join(paths.dir, 'Cold Broken.pdf')), false, '新名的文件不该还在')
  // 🔴 只搬回文件是不够的：冷记录是**唯一的定位入口**，它若还指着新名，这篇就再也找不到；
  // manifest 里的 files / pdfNameAtParse 同理，必须一起退回。
  const cold = await repository.archivedDocument(DOC_ID)
  assert.equal(cold.pdfPath, paths.pdf, '冷记录必须指回真实存在的旧文件')
  assert.equal(cold.artifact.markdownPath, 'attention.md')
  // 🔴 恢复必须是**字节级**的。按记录对象重写一遍走的是合并语义：旧值留下了，本次新增的
  // `title` / `renamedBy` / `renamedAt` 也留下了 —— 于是「改名失败」这条记录仍带着
  // `renamedBy: 'manual'`，下一次自动改名被当成「用户手动改过」而拒绝执行。
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBefore, 'manifest 必须逐字节退回改名前的样子')
  assert.equal(cold.title, 'Original Display', '新标题不许残留')
  assert.equal(cold.renamedBy, undefined, '新写入的粘性标记不许残留')
  assert.equal(await exists(join(paths.dir, 'Cold Broken.dsh-paper.json')), false, '新主名下的清单不该留一份')
})
test('renameDocument：热记录改名失败时，manifest 同样退回旧名（不只冷记录要回滚）', async t => {
  const { repository, paths } = await seeded(t)
  // 先把 manifest 造出来：热记录正常路径上也会写它，不写的话这条用例验不到回滚。
  await repository.writeArchivedDocument((await repository.snapshot()).documents[DOC_ID])
  const manifestBefore = await readFile(join(paths.dir, 'attention.dsh-paper.json'), 'utf8')

  const update = repository.update.bind(repository)
  repository.update = async () => { throw Object.assign(new Error('fixture state failure'), { code: 'EIO' }) }
  await assert.rejects(() => renameDocument({ repository, documentId: DOC_ID, stem: 'Hot Broken' }), /改名后记录未能更新/)
  repository.update = update

  // state 没动（那次写入本身就失败了）：记录仍是旧名、盘上也退回旧名，两边一致。
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.pdfName, 'attention.pdf')
  assert.equal(await exists(paths.pdf), true)
  assert.equal(await exists(join(paths.dir, 'Hot Broken.pdf')), false)
  // manifest 逐字节退回：files 指回真实存在的旧文件，且本次写入的 title/renamedBy 不许残留。
  assert.equal(await readFile(join(paths.dir, 'attention.dsh-paper.json'), 'utf8'), manifestBefore, 'manifest 逐字节退回')
})
test('renameDocument：只改显示名失败时，manifest 与冷记录一起退回原样（不许只改一半）', async t => {
  const { repository, paths } = await seeded(t)
  await repository.withDocumentWrite(DOC_ID, () => repository.updateDocument(DOC_ID, record => { record.title = 'Broader Impacts' }))
  const manifestPath = join(paths.dir, 'attention.dsh-paper.json')
  const manifestBefore = await readFile(manifestPath, 'utf8')

  // 键入的名字与现有文件名相同 → 走「只更新显示名」那条路：不搬文件，只写记录。
  const update = repository.update.bind(repository)
  repository.update = async () => { throw Object.assign(new Error('fixture state failure'), { code: 'EIO' }) }
  await assert.rejects(() => renameDocument({ repository, documentId: DOC_ID, stem: 'attention' }), /显示名未能更新/)
  repository.update = update

  // 热记录没被改（那次写入本身就失败了），manifest 也必须回到「Broader Impacts」——
  // 否则界面说失败、文件里却已经改了，下一次读取按新标题走（实测复现）。
  const record = (await repository.snapshot()).documents[DOC_ID]
  assert.equal(record.title, 'Broader Impacts', '热记录保持原样')
  assert.equal(record.renamedBy, undefined)
  assert.equal(await readFile(manifestPath, 'utf8'), manifestBefore, 'manifest 逐字节退回')
})
test('快照读不出来时终止改名：manifest 那一路（一个字节都不动）', async t => {
  const { repository, paths } = await seeded(t)
  // 故障注入：manifest 该在的位置放一个**目录** —— readFile 报 EISDIR（不是 ENOENT），
  // 快照读不出来。ENOENT 才是「原本没有这个文件」的正常情形。
  const manifestPath = join(paths.dir, 'attention.dsh-paper.json')
  await mkdir(manifestPath)

  await assert.rejects(
    () => renameDocument({ repository, documentId: DOC_ID, stem: 'Blocked' }),
    /快照读取失败.*已取消改名/,
  )
  // 🔴 终止发生在任何写入之前：不搬文件、不写 manifest、不动记录。
  assert.equal(await exists(paths.pdf), true, '原 PDF 原地不动')
  assert.equal(await exists(join(paths.dir, 'Blocked.pdf')), false, '改名没开始')
  assert.equal((await repository.snapshot()).documents[DOC_ID].pdfName, 'attention.pdf')
})

test('快照读不出来时终止改名：冷记录那一路同样不许继续', async t => {
  const { repository, paths } = await archived(t)
  const brokenArchive = join(paths.dir, '..', 'broken-archive')
  await mkdir(brokenArchive, { recursive: true })
  // 故障注入：取记录那次走真实路径，快照那次指向一个**目录**（readFile → EISDIR）。
  // 这模拟的是「冷记录文件读不动」（占用 / 权限），与「本来就没有冷记录」必须区分开。
  const realArchivePath = repository.archivePath.bind(repository)
  let calls = 0
  repository.archivePath = id => (++calls === 1 ? realArchivePath(id) : brokenArchive)
  try {
    await assert.rejects(
      () => renameDocument({ repository, documentId: DOC_ID, stem: 'Blocked' }),
      /快照读取失败.*已取消改名/,
    )
  } finally {
    delete repository.archivePath
  }
  // 一个字节都没动：文件、manifest、冷记录全在原样。
  assert.equal(await exists(paths.pdf), true)
  assert.equal(await exists(join(paths.dir, 'Blocked.pdf')), false)
  const manifest = JSON.parse(await readFile(join(paths.dir, 'attention.dsh-paper.json'), 'utf8'))
  assert.equal(manifest.pdfNameAtParse, 'attention.pdf')
  assert.equal((await repository.rawArchivedDocument(DOC_ID)).pdfPath, paths.pdf)
})
test('工具面：冷归档论文的改名真的执行，并如实报告新名字', async t => {
  const { repository, paths } = await archived(t)
  const host = createToolHost({ ctx: { logger: { info() {}, warn() {} } }, root: '', repository })
  const result = await host.runLibraryRequest({ action: 'rename', documentIds: [DOC_ID], name: 'Cold Tool' })
  assert.equal(result.ok, true, result.notice)
  assert.match(result.notice, /已改名为「Cold Tool\.pdf」/)
  assert.equal(await exists(join(paths.dir, 'Cold Tool.pdf')), true, '说改了就必须真的改了')
})


// ---------------------------------------------------------------------------
// CR-02：9 后缀占用全查与 link+unlink 不覆盖原子搬移

test('CR-02 #1 目标仅占 .reader.json 时 typed 返回 occupied 且字节不变；auto 复查消歧结果并落到无占用主名', { timeout: 20000 }, async t => {
  const { repository, runtimeRoot, paths } = await seeded(t)
  const dir = join(runtimeRoot, 'library', DOC_ID)
  const targetReader = join(dir, 'TargetOnlyReader.reader.json')
  await writeFile(targetReader, 'TARGET EXISTING READER')
  const typed = await withTimeout(renameDocument({ repository, documentId: DOC_ID, stem: 'TargetOnlyReader' }), 4000, 'typed occupied')
  assert.deepEqual(typed, { renamed: false, from: 'attention.pdf', to: 'attention.pdf', reason: 'occupied' })
  assert.equal(await readFile(targetReader, 'utf8'), 'TARGET EXISTING READER')

  // auto 目标 buildStem 恰好等于 TargetOnlyReader，而消歧第一候选也被占用 -> 必须再复查并避开两个已占路径
  const { disambiguateStem } = await import('../lib/rename.js')
  const dis = disambiguateStem('TargetOnlyReader', DOC_ID)
  const secondOccupied = join(dir, dis + '.reader.json')
  await writeFile(secondOccupied, 'SECOND OCCUPIED BYTES')
  const auto = await withTimeout(renameDocument({ repository, documentId: DOC_ID, metadata: { title: 'TargetOnlyReader' } }), 4000, 'auto rename')
  assert.equal(auto.renamed, true, JSON.stringify(auto))
  assert.equal(auto.to !== 'TargetOnlyReader.pdf' && auto.to !== dis + '.pdf', true, 'auto 避开全部已占主名: ' + auto.to)
  assert.equal(await readFile(targetReader, 'utf8'), 'TARGET EXISTING READER', '原有占用目标字节不动')
  assert.equal(await readFile(secondOccupied, 'utf8'), 'SECOND OCCUPIED BYTES')
  const movedStem = auto.to.replace(/\.pdf$/i, '')
  assert.equal(await readFile(join(dir, movedStem + '.reader.json'), 'utf8'), '{}\n')
})

test('CR-02 #2 竞争者 tmp+rename 抢占：moveFileNoClobber 报 EEXIST 且目标仍为 RIVAL REAL CONTENT；renameDocument 回滚完整', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-move-noclobber-')
  const from = join(root, 'src.md'), to = join(root, 'dst.md')
  await writeFile(from, 'ORIGINAL SOURCE BYTES')
  await assert.rejects(
    withTimeout(moveFileNoClobber(from, to, {
      beforeLink: async (f, t) => { await writeFile(t + '.rival.tmp', 'RIVAL REAL CONTENT'); await renameFile(t + '.rival.tmp', t) },
    }), 4000, 'rival moveFileNoClobber'),
    err => err.code === 'EEXIST'
  )
  assert.equal(await readFile(to, 'utf8'), 'RIVAL REAL CONTENT')
  assert.equal(await readFile(from, 'utf8'), 'ORIGINAL SOURCE BYTES', '竞争 EEXIST 后源文件仍在')

  const { repository, runtimeRoot } = await seeded(t, { pdfName: 'rival-race.pdf' })
  const dir = join(runtimeRoot, 'library', DOC_ID)
  let fired = false
  const beforeLink = async (f, t) => {
    if (fired || !t.endsWith('RivalTarget.md')) return
    fired = true
    await writeFile(join(dir, 'RivalTarget.reader.json.tmp'), 'RIVAL READER LATE WIN')
    await renameFile(join(dir, 'RivalTarget.reader.json.tmp'), join(dir, 'RivalTarget.reader.json'))
  }
  const res = await withTimeout(renameDocument({ repository, documentId: DOC_ID, stem: 'RivalTarget', beforeLink }), 4000, 'rename rival typed')
  assert.equal(res.renamed, false)
  assert.equal(res.reason, 'occupied', JSON.stringify(res))
  assert.equal(await readFile(join(dir, 'RivalTarget.reader.json'), 'utf8'), 'RIVAL READER LATE WIN', '竞争者真实内容未被覆盖')
  for (const f of ['rival-race.pdf', 'rival-race.md', 'rival-race.outline.md', 'rival-race.reader.json']) {
    assert.equal(await exists(join(dir, f)), true, '旧主名资产已完整回滚: ' + f)
  }
  for (const f of ['RivalTarget.pdf', 'RivalTarget.md', 'RivalTarget.outline.md']) {
    assert.equal(await exists(join(dir, f)), false, '已搬的新主名文件已退回旧名: ' + f)
  }
})

test('CR-02 #3 崩在 link 后 unlink 前无零字节、双硬链接同 inode，重试走 resumed:true 自动删源', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-move-crash-')
  const from = join(root, 'asset.pdf'), to = join(root, 'asset-moved.pdf')
  const content = '%PDF-1.7 full non-empty payload bytes for hardlink crash check'
  await writeFile(from, content)
  await assert.rejects(moveFileNoClobber(from, to, { afterLink: async () => { throw new Error('SIMULATED PROCESS CRASH') } }), /SIMULATED PROCESS CRASH/)
  const [sFrom, sTo] = await Promise.all([stat(from, { bigint: true }), stat(to, { bigint: true })])
  assert.equal(sFrom.ino, sTo.ino)
  assert.equal(sFrom.dev, sTo.dev)
  assert.equal(Number(sTo.size), Buffer.byteLength(content), '目标绝非 0 字节文件')
  const retry = await withTimeout(moveFileNoClobber(from, to), 4000, 'resumed move')
  assert.deepEqual(retry, { moved: true, resumed: true })
  assert.equal(await exists(from), false, '重试后源目录项已摘除')
  assert.equal(await readFile(to, 'utf8'), content)
})

test('CR-02 #4 unlink(from) 失败回滚保护：外部换入新 inode 的 to 不被误删；未换入时回滚删 to 并抛原始错误', { timeout: 20000 }, async t => {
  const root = tempRoot(t, 'dsh-paper-move-unlinkfail-')
  const from1 = join(root, 'f1.txt'), to1 = join(root, 't1.txt')
  await writeFile(from1, 'SOURCE ONE')
  let calls = 0
  await assert.rejects(moveFileNoClobber(from1, to1, {
    unlinkImpl: async p => {
      if (p === from1) {
        calls += 1
        await unlink(to1)
        await writeFile(to1, 'EXTERNAL REPLACED INODE')
        throw Object.assign(new Error('injected unlink EPERM'), { code: 'EPERM' })
      }
      throw new Error('UNEXPECTED UNLINK ON ROLLBACK TARGET')
    },
  }), err => err?.code === 'EPERM' && /injected unlink EPERM/.test(err.message))
  assert.equal(calls, 1, '目标已换为外部 inode，绝不执行回滚 unlink(to)')
  assert.equal(await readFile(to1, 'utf8'), 'EXTERNAL REPLACED INODE')
  assert.equal(await readFile(from1, 'utf8'), 'SOURCE ONE')

  // 未换入时同 inode 回滚删 to，且抛出的仍是原始 unlink 错误对象
  const from2 = join(root, 'f2.txt'), to2 = join(root, 't2.txt')
  await writeFile(from2, 'SOURCE TWO')
  const origErr = Object.assign(new Error('original unlink failure'), { code: 'EPERM' })
  await assert.rejects(moveFileNoClobber(from2, to2, { unlinkImpl: async p => { if (p === from2) throw origErr; return unlink(p) } }), err => err === origErr)
  assert.equal(await exists(to2), false, '同 inode 回滚删除本次 link 建立的 to')
  assert.equal(await readFile(from2, 'utf8'), 'SOURCE TWO')
})

test('CR-02 #5 初次搬家回滚部分失败时错误消息包含 fileDetail 未搬回路径清单且不覆盖占位文件', { timeout: 20000 }, async t => {
  const { repository, runtimeRoot } = await seeded(t, { pdfName: 'detail.pdf' })
  const dir = join(runtimeRoot, 'library', DOC_ID)
  const oldPdf = join(dir, 'detail.pdf'), oldMd = join(dir, 'detail.md')
  const beforeLink = async (f, to) => {
    if (!to.endsWith('DetailRollback.md')) return
    await writeFile(oldPdf, 'SQUATTER ON OLD PDF PATH')
    throw new Error('INJECTED FAILURE ON SECOND ASSET')
  }
  let caught = null
  try { await withTimeout(renameDocument({ repository, documentId: DOC_ID, stem: 'DetailRollback', beforeLink }), 4000, 'rename rollback detail') } catch (e) { caught = e }
  assert.ok(caught instanceof Error, '应抛出改名失败错误')
  assert.match(caught.message, /未能搬回旧名/, caught.message)
  assert.ok(caught.message.includes(oldPdf) || caught.message.includes(join(dir, 'DetailRollback.pdf')), '包含残局路径：' + caught.message)
  assert.equal(await readFile(oldPdf, 'utf8'), 'SQUATTER ON OLD PDF PATH', '回滚不覆盖旧路径上外部新文件')
  assert.equal(await readFile(join(dir, 'DetailRollback.pdf'), 'utf8'), '%PDF-1.7 rename bytes', '新主名文件保留供人工收拾')
  assert.equal(await readFile(oldMd, 'utf8'), '# Attention\n')
})
