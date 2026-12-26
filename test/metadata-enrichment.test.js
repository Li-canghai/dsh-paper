import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { aclMetadata, crossrefMetadata, createMetadataResolver, metadataIdentifier } from '../lib/metadata-enrichment.js'
import { effectiveMetadata, enrichMetadata, keepMetadata, updateMetadata } from '../lib/paper-metadata.js'
import { PaperRepository } from '../lib/storage.js'
import { publishedRuntimeDocument, tempRoot, waitForQuietRuntime } from './helpers.mjs'
import { createToolHost } from '../lib/tool-host.js'
import { createLibraryTool } from '../lib/library-tool.js'
import { apply, API_BASE } from '../lib/index.js'

const doi = '10.18653/v1/2026.findings-acl.2069'
const bib = `@inproceedings{luo-etal-2026-storage,
  title = "From Storage to Experience: A Survey on the Evolution of {LLM} Agent Memory Mechanisms",
  author = "Luo, Jinghao and Tian, Yuchen",
  year = "2026", month = jul,
  booktitle = "Findings of the Association for Computational Linguistics: ACL 2026",
  publisher = "Association for Computational Linguistics",
  address = "San Diego, California, United States", pages = "41622--41652",
  doi = "${doi}"
}`
const crossref = (extra = {}) => ({ DOI: '10.1234/test', title: ['A Paper'], author: [{ given: 'Ada', family: 'Lovelace' }],
  type: 'journal-article', 'container-title': ['Journal'], publisher: 'Publisher', volume: '3', issue: '2', page: '1-9',
  published: { 'date-parts': [[2025, 4]] }, created: { 'date-parts': [[2099]] }, ...extra })
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
const xml = (id, extra = '') => `<feed><title>Feed</title><entry><id>https://arxiv.org/abs/${id}</id><title>A Paper</title><author><name>Ada Lovelace</name></author><published>2024-01-12T00:00:00Z</published>${extra}</entry></feed>`

async function fixture(t, fields = {}) {
  const root = tempRoot(t, 'paper-enrichment-')
  const repository = new PaperRepository(join(root, 'library-data'))
  const published = await publishedRuntimeDocument(root, repository, { pdfName: 'paper.pdf', markdown: '# A Paper\n\nText.\n' })
  const id = published.documentId
  await repository.withDocumentWrite(id, () => repository.updateDocument(id, record => Object.assign(record, fields)))
  return { root, repository, id, document: (await repository.snapshot()).documents[id] }
}

test('ACL official entry supplies publication facts and preserves author order', () => {
  const fields = aclMetadata(bib, doi)
  assert.deepEqual(fields.authors, ['Jinghao Luo', 'Yuchen Tian'])
  assert.equal(fields.title, 'From Storage to Experience: A Survey on the Evolution of LLM Agent Memory Mechanisms')
  assert.equal(fields.citationKey, 'luo-etal-2026-storage')
  assert.equal(fields.year, '2026')
  assert.equal(fields.date, '2026-07')
  assert.equal(fields.pages, '41622-41652')
  assert.equal(fields.publisher, 'Association for Computational Linguistics')
  assert.throws(() => aclMetadata(bib, '10.1234/other'), /DOI/)
  assert.throws(() => aclMetadata(bib.slice(0, -1), doi), /完整/)
  const organization = aclMetadata(bib.replace('Luo, Jinghao and Tian, Yuchen', '{Research and Development, Inc.} and Tian, Yuchen'), doi)
  assert.deepEqual(organization.authors, ['Research and Development, Inc.', 'Yuchen Tian'])
  assert.ok(aclMetadata(bib.replace('{LLM}', '$\\mathcal{M}$'), doi).title.includes('$\\mathcal{M}$'))
  // 2023 年之前的 ACL 条目没有 doi 字段：身份由取书目的 URL 确定，缺这个字段不是"指错论文"。
  const legacy = bib.replace(/,\s*\n\s*doi = "[^"]*"/, '')
  assert.ok(!legacy.includes('doi ='))
  assert.equal(aclMetadata(legacy, doi).title, fields.title)
  assert.equal(aclMetadata(legacy, doi).pages, '41622-41652')
  // 但主动声明了另一个 DOI 仍然拒绝 —— 那才是绑错论文的信号。
  assert.throws(() => aclMetadata(bib, '10.18653/v1/2024.sighan-1.18'), /DOI/)
  // 大小写保护括号要剥干净：`{P}er{LTQA}` 不能剩下 `Per{LTQA}`（实测 PerLTQA）。
  assert.equal(aclMetadata(bib.replace('{LLM} Agent', '{P}er{LTQA} Agent'), doi).title.includes('{'), false)
})

test('Crossref fields use publication dates and verify DOI identity', () => {
  const fields = crossrefMetadata(crossref(), '10.1234/test')
  assert.equal(fields.year, '2025')
  assert.equal(fields.date, '2025-04')
  assert.deepEqual(fields.authors, ['Ada Lovelace'])
  assert.equal(fields.itemType, 'article')
  assert.throws(() => crossrefMetadata(crossref(), '10.1234/other'), /不一致/)
  assert.equal(crossrefMetadata(crossref({ published: undefined }), '10.1234/test').year, undefined)
  assert.equal(crossrefMetadata(crossref({ published: { 'date-parts': [[2025, 2, 30]] } }), '10.1234/test').date, undefined)
  assert.equal(crossrefMetadata(crossref({ 'published-print': {}, 'published-online': { 'date-parts': [[2025, 6, 3]] } }), '10.1234/test').date, '2025-06-03')
  assert.equal(crossrefMetadata(crossref({ 'published-print': { 'date-parts': [[2025, 2, 30]] },
    'published-online': { 'date-parts': [[2024, 12]] } }), '10.1234/test').date, '2024-12')
})

test('identifiers accept official URLs and reject unrelated addresses', () => {
  assert.deepEqual(metadataIdentifier('https://doi.org/10.1234/TEST'), { type: 'doi', id: '10.1234/test' })
  assert.deepEqual(metadataIdentifier('https://arxiv.org/pdf/1706.03762v2.pdf'), { type: 'arxiv', id: '1706.03762v2' })
  assert.equal(metadataIdentifier('https://aclanthology.org/2026.findings-acl.2069/').id, doi)
  for (const input of ['https://evil.test/10.1234/test', 'file:///c:/paper.pdf', 'https://user@doi.org/10.1234/test']) assert.equal(metadataIdentifier(input), null)
})

test('preview leaves all files untouched; apply fills only absent fields and survives cold archival', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi: '10.1234/test' }, sourceDir: 'C:\\papers' })
  const before = await readFile(f.repository.path)
  let calls = 0
  const resolver = createMetadataResolver({ fetchImpl: async () => { calls++; return json({ message: crossref() }) } })
  const preview = await enrichMetadata(f.repository, f.id, resolver)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.fields.year, '2025')
  assert.deepEqual(await readFile(f.repository.path), before)
  await updateMetadata(f.repository, f.id, { publisher: '', authors: ['Manual Author'] })
  const applied = await enrichMetadata(f.repository, f.id, resolver, { dryRun: false })
  assert.equal(calls, 1, 'preview and apply reuse the verified response')
  assert.ok(applied.protected.includes('publisher'))
  const current = (await f.repository.snapshot()).documents[f.id]
  const facts = await effectiveMetadata(current)
  assert.equal(facts.bibliography.publisher, '')
  assert.deepEqual(facts.authors, ['Manual Author'])
  assert.equal(facts.year, '2025')
  assert.equal(facts.metadataSources.year.provider, 'crossref')
  assert.equal(current.sourceDir, 'C:\\papers')
  await f.repository.withDocumentWrite(f.id, () => f.repository.updateDocument(f.id, record => { record.hidden = true }))
  await f.repository.compact({ hiddenLimit: 0 })
  const cold = await effectiveMetadata(await f.repository.archivedDocument(f.id))
  assert.equal(cold.metadataSources.year.provider, 'crossref')
  assert.ok(cold.clearedMetadata.includes('publisher'))
  assert.equal((await enrichMetadata(f.repository, f.id, resolver, { dryRun: false })).fields.publisher, undefined)
})

test('manual changes while a lookup is running are preserved on apply', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi: '10.1234/test' } })
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const proceed = new Promise(resolve => { release = resolve })
  const resolver = createMetadataResolver({ fetchImpl: async () => { entered(); await proceed; return json({ message: crossref() }) } })
  const filling = enrichMetadata(f.repository, f.id, resolver, { dryRun: false })
  try { await ready; await updateMetadata(f.repository, f.id, { volume: 'Manual', publisher: '' }) }
  finally { release() }
  await filling
  const result = await effectiveMetadata((await f.repository.snapshot()).documents[f.id])
  assert.equal(result.bibliography.volume, 'Manual')
  assert.equal(result.bibliography.publisher, '')
})

test('changing the arXiv identifier during a lookup discards the pending result', async t => {
  // 记录只有 arXiv 编号、没有 DOI：旧实现在锁内只比 DOI，两侧都是空串就恒等通过，
  // 于是旧编号的年份与网址被写进新编号名下。这条用例锁住"标识也要复核"。
  const f = await fixture(t, { title: 'A Paper', bibliography: { archiveId: '2501.00001' } })
  let entered, release
  const ready = new Promise(resolve => { entered = resolve })
  const proceed = new Promise(resolve => { release = resolve })
  const resolver = createMetadataResolver({ minArxivIntervalMs: 0, fetchImpl: async () => {
    entered()
    await proceed
    return new Response(xml('2501.00001v1'))
  } })

  const filling = enrichMetadata(f.repository, f.id, resolver, { dryRun: false })
  let snapshot
  try {
    await ready
    await updateMetadata(f.repository, f.id, { archiveId: '2501.00002v2' })
    snapshot = await readFile(f.repository.path)
  } finally { release() }

  await assert.rejects(filling, /标识已改变/)
  assert.deepEqual(await readFile(f.repository.path), snapshot, '旧编号的年份与网址一个都不许落盘')
  const facts = await effectiveMetadata((await f.repository.snapshot()).documents[f.id])
  assert.equal(facts.bibliography.archiveId, '2501.00002v2')
  assert.equal(facts.bibliography.url, '')
  assert.notEqual(facts.year, '2024', '旧编号的出版年不许写进来')
})

// 🔴 F22：预览里「本次查询身份」与「溯源来源」是两件事，不能混成一个字段用。
//
// 实测：记录只绑了 arXiv、补全时 arXiv 关联出正式 DOI —— sources 的第一条成了那个 DOI，
// 客户端拿它当 identifier 回传，后端以「指定标识与论文已有标识不同」拒绝：
// 预览说 ready、点保存却失败。后端身份校验本身是对的，错在客户端传错了身份。
test('F22 预览把本次查询身份与溯源来源分开报', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { archiveId: '2501.00001' } })
  const resolver = createMetadataResolver({
    minArxivIntervalMs: 0,
    fetchImpl: async url => (String(url).includes('export.arxiv.org')
      ? new Response(xml('2501.00001', '<arxiv:doi>10.1234/test</arxiv:doi>'))
      : json({ message: crossref() })),
  })

  const lookup = await resolver.resolve({ bibliography: { archiveId: '2501.00001' } })
  // 溯源列表里正式 DOI 在前 —— 它描述的是"数据从哪来"，不是"这次查的是谁"。
  assert.deepEqual(lookup.sources.map(row => row.provider), ['crossref', 'arxiv'])
  assert.deepEqual(lookup.identifier, { type: 'arxiv', id: '2501.00001' })

  const preview = await enrichMetadata(f.repository, f.id, resolver)
  assert.equal(preview.queryIdentifier, '2501.00001', '预览要单独报出本次查询身份')
  assert.equal(preview.queryIdentifierType, 'arxiv')
  assert.equal(preview.sources[0].provider, 'crossref', '来源照旧按实际取数顺序列出')
})

// 🔴 客户端那一半：保存时回传的是"这次预览所用的身份"，不是来源列表的第一条。
// 这条按源码钉住 —— 要守的只是"别再把来源当身份"，结构断言比造一整套可点击的 LibraryView
// 夹具更直接，也不会因为渲染细节变动而空转。
test('F22 客户端保存补全项时不拿来源列表当身份', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.equal(/sources\?\.\[0\]\?\.identifier/.test(source), false, 'sources 是溯源列表，不能当本次查询身份')
  assert.match(source, /completeMetadata\(selected\.documentId, metadataPreview\.identifier, false\)/)
  assert.match(source, /本次查询身份：/, '预览里要能让用户看见这次查的是哪一条')
})

test('version conflicts never combine preprint and published publication facts', async t => {
  const f = await fixture(t, { title: 'A Paper', year: '2024', bibliography: { doi: '10.1234/test', itemType: 'preprint', publicationTitle: 'arXiv' } })
  const resolver = createMetadataResolver({ fetchImpl: async () => json({ message: crossref() }) })
  const before = await readFile(f.repository.path)
  const result = await enrichMetadata(f.repository, f.id, resolver, { dryRun: false })
  assert.equal(result.status, 'version-conflict')
  assert.deepEqual(result.fields, {})
  assert.equal(result.proposed.publisher, 'Publisher')
  assert.equal((await effectiveMetadata((await f.repository.snapshot()).documents[f.id])).bibliography.publisher, '')
  // The no-op may take a state lock, but publication facts must remain unchanged.
  assert.equal(JSON.parse(await readFile(f.repository.path)).documents[f.id].year, JSON.parse(before).documents[f.id].year)
})

// 🔴 「这条冲突我判断过」：keptMetadata 记的是**本次来源值**，来源没变就不再报；
// 来源更新了照样重新报 —— 不是永久忽略该字段。
test('kept metadata hides a judged conflict until the source value or the record changes', async t => {
  // 这条用例用它自己的 DOI：resolver 的查询缓存按标识复用，与前面用例共用 '10.1234/test'
  // 会命中那边缓存下来的 journal-article，版本判定就演不出来了。
  const doi = '10.1234/kept-test'
  const entry = (extra = {}) => crossref({ DOI: doi, ...extra })
  const f = await fixture(t, { title: 'A Paper', year: '2025', bibliography: { doi, publicationTitle: 'ECAI 2025' } })
  const resolver = () => createMetadataResolver({ fetchImpl: async () => json({ message: entry() }) })
  const first = await enrichMetadata(f.repository, f.id, resolver(), { dryRun: true })
  assert.ok(first.conflicts.some(row => row.field === 'publicationTitle'), '先要有这条冲突')

  // 版本差异（记录是会议版、来源是预印本）走同一条判据：**判断过就不再报**。
  // 放在 publicationTitle 还没被保留之前测 —— 那一条也参与版本判定。
  const preprintLookup = () => createMetadataResolver({ fetchImpl: async () => json({ message: entry({ type: 'posted-content' }) }) })
  const beforeKeep = await enrichMetadata(f.repository, f.id, preprintLookup(), { dryRun: true })
  assert.equal(beforeKeep.status, 'version-conflict', '记录是会议版、来源是预印本 → 版本冲突')
  await keepMetadata(f.repository, f.id, ['itemType'], preprintLookup())
  const afterKeep = await enrichMetadata(f.repository, f.id, preprintLookup(), { dryRun: true })
  assert.notEqual(afterKeep.status, 'version-conflict', '版本差异判断过一次就不再报')

  const kept = await keepMetadata(f.repository, f.id, ['publicationTitle'], resolver())
  assert.deepEqual(kept.kept, ['publicationTitle'])

  const second = await enrichMetadata(f.repository, f.id, resolver(), { dryRun: true })
  assert.equal(second.conflicts.some(row => row.field === 'publicationTitle'), false, '同一来源值不再打扰')
  // 记的是「判断过」，不是「忽略」：登记记录换了值就重新冒出来。
  const changed = createMetadataResolver({ fetchImpl: async () => json({ message: entry({ 'container-title': ['Another Journal'] }) }) })
  const third = await enrichMetadata(f.repository, f.id, changed, { dryRun: true })
  assert.ok(third.conflicts.some(row => row.field === 'publicationTitle'), '来源值变了要重新报')

  // 用户手动改过这个字段，保留的前提就不成立了。
  await updateMetadata(f.repository, f.id, { publicationTitle: 'Manual' })
  const fourth = await enrichMetadata(f.repository, f.id, resolver(), { dryRun: true })
  assert.ok(fourth.conflicts.some(row => row.field === 'publicationTitle'), '手动写入后保留记录失效')
})

// 不可见空白不是冲突：Crossref 常把题名里的空格写成 NBSP，页面上完全一样。
// 实测一篇 LNCS 论文与登记记录都是 73 字符，只差 `with` 后面那个 U+00A0 —— 以前每次
// 补全都会报一条「题名冲突」，而用户无论怎么选都消不掉它。
test('invisible whitespace never counts as a title conflict', async t => {
  const doi = '10.1234/nbsp-test'
  const f = await fixture(t, { title: 'A Paper', year: '2025', bibliography: { doi } })
  const resolver = createMetadataResolver({ fetchImpl: async () => json({ message: crossref({ DOI: doi, title: ['A\u00a0Paper'] }) }) })
  const result = await enrichMetadata(f.repository, f.id, resolver, { dryRun: true })
  assert.equal(result.conflicts.some(row => row.field === 'title'), false)
})

test('title search only returns candidates, even when apply is requested', async t => {
  const f = await fixture(t, { title: 'A Paper' })
  const before = await readFile(f.repository.path)
  const resolver = createMetadataResolver({ fetchImpl: async () => json({ message: { items: [crossref()] } }) })
  const result = await enrichMetadata(f.repository, f.id, resolver, { dryRun: false })
  assert.equal(result.status, 'candidates')
  assert.equal(result.candidates[0].identifier, '10.1234/test')
  assert.deepEqual(await readFile(f.repository.path), before)
  const selected = await enrichMetadata(f.repository, f.id, createMetadataResolver({ fetchImpl: async () => json({ message: crossref() }) }), { identifier: '10.1234/test' })
  assert.equal(selected.status, 'ready')
  // 题名对不上（正式发表改名）**不拒绝**：只记一条 warning 给预览和回执。
  const renamed = createMetadataResolver({ fetchImpl: async () => json({ message: crossref({ title: ['A Paper, Renamed at Publication'] }) }) })
  const warned = await renamed.resolve({ title: 'A Paper', authors: ['Ada Lovelace'] }, { identifier: '10.1234/test' })
  assert.ok((warned.warnings ?? []).some(text => text.includes('题名')), '改名要留下 warning')
  // 首位作者对不上**仍然拒绝**：那是绑错论文的信号，给了显式标识也不能放过。
  const wrongAuthor = createMetadataResolver({ fetchImpl: async () => json({ message: crossref({ author: [{ given: 'Other', family: 'Person' }] }) }) })
  await assert.rejects(() => wrongAuthor.resolve({ title: 'A Paper', authors: ['Ada Lovelace'] }, { identifier: '10.1234/test' }), /作者/)
  // 但作者名里的注记要先剥掉再比：邮箱/单位脚注不是名字的一部分（U-Net 那篇的实测形态）。
  const noise = createMetadataResolver({ fetchImpl: async () => json({ message: crossref() }) })
  const cleaned = await noise.resolve({ title: 'A Paper', authors: ['Ada Lovelace (ada@example.org)'] }, { identifier: '10.1234/test' })
  assert.equal(cleaned.warnings, undefined, '只带注记的作者不该被判成不同的人')
})

test('arXiv identity is verified and a linked DOI uses formal publication dates', async () => {
  const resolver = createMetadataResolver({ minArxivIntervalMs: 0, fetchImpl: async url => url.includes('arxiv')
    ? new Response(xml('2401.12345v2', '<arxiv:doi>10.1234/test</arxiv:doi>')) : json({ message: crossref() }) })
  const result = await resolver.resolve({ bibliography: { archiveId: '2401.12345v2' } })
  assert.equal(result.fields.year, '2025')
  assert.equal(result.fields.archiveId, '2401.12345v2')
  assert.equal(result.sources.length, 2)
  await assert.rejects(() => resolver.resolve({ bibliography: { archiveId: '2401.12345v1' } }), /不同论文或版本/)
})

test('arXiv 声明的正式 DOI 还没注册时退回 arXiv 自身字段', async () => {
  // 实测形态：CIKM 2026 的 DOI 由作者填在 arXiv 页上，但 handle 返回 responseCode 100、
  // Crossref 与 DataCite 都是 404 —— 会议刚开完，注册机构还没收录。
  const formal = '10.1145/3799682.3840567'
  const resolver = createMetadataResolver({ minArxivIntervalMs: 0, fetchImpl: async url =>
    url.includes('export.arxiv.org') ? new Response(xml('2608.22752v1', `<arxiv:doi>${formal}</arxiv:doi>`))
      : new Response('Resource not found.', { status: 404 }) })
  const result = await resolver.resolve({ title: 'A Paper', authors: ['Ada Lovelace'] }, { identifier: '2608.22752v1' })
  assert.equal(result.fields.archiveId, '2608.22752v1')
  assert.equal(result.fields.doi, formal, '那个 DOI 是真的，只是暂时取不到登记元数据，不该丢')
  assert.equal(result.fields.year, '2024')
  assert.equal(result.sources.length, 1)
  assert.equal(result.sources[0].provider, 'arxiv')
  assert.match(result.warnings.join('；'), /取不到登记元数据/)
})

test('指定标识与记录不同时，只要来源声明了记录上那个标识就放行', async () => {
  const formal = '10.1145/3799682.3840567'
  const resolver = createMetadataResolver({ minArxivIntervalMs: 0, fetchImpl: async url =>
    url.includes('export.arxiv.org') ? new Response(xml('2608.22752v1', `<arxiv:doi>${formal}</arxiv:doi>`))
      : new Response('Resource not found.', { status: 404 }) })
  const record = { title: 'A Paper', authors: ['Ada Lovelace'], bibliography: { doi: formal } }
  const result = await resolver.resolve(record, { identifier: '2608.22752v1' })
  assert.equal(result.identifier.type, 'arxiv')
  assert.equal(result.fields.archiveId, '2608.22752v1')
  // 声明的是别的 DOI 说明这是另一篇论文，仍然拒绝。
  await assert.rejects(() => resolver.resolve({ ...record, bibliography: { doi: '10.1234/other' } }, { identifier: '2608.22752v1' }), /已有标识不同/)
})

test('标识不同且指定标识本身取不到时，报出真正的原因', async () => {
  const resolver = createMetadataResolver({ fetchImpl: async () => new Response('', { status: 404 }) })
  await assert.rejects(
    () => resolver.resolve({ title: 'A Paper', bibliography: { doi: '10.1234/test' } }, { identifier: '10.9999/other' }),
    error => {
      assert.match(error.message, /已有标识不同/, '不能只剩一句 404，看不出是指错了论文')
      assert.match(error.message, /HTTP 404/)
      assert.equal(error.status, 404)
      return true
    })
})

test('CSL fallback handles a DOI registered outside Crossref, and repeated lookups share a request', async () => {
  let calls = 0
  const resolver = createMetadataResolver({ fetchImpl: async url => {
    calls++
    if (url.includes('api.crossref.org')) return new Response('', { status: 404 })
    return json({ DOI: '10.1234/test', title: 'A Paper', type: 'article-journal', author: [{ given: 'Ada', family: 'Lovelace' }], issued: { 'date-parts': [[2025]] }, 'container-title': 'Journal' })
  } })
  const [one, two] = await Promise.all([resolver.resolve({ doi: '10.1234/test' }), resolver.resolve({ doi: '10.1234/test' })])
  assert.equal(one.fields.year, '2025')
  assert.deepEqual(one, two)
  assert.equal(calls, 2)
})

test('timeouts identify the source without caching a failure or changing any records', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi: '10.1234/test' } })
  const before = await readFile(f.repository.path)
  let failing = true
  const resolver = createMetadataResolver({ timeoutMs: 10, fetchImpl: async (url, options) => {
    if (!failing) return json({ message: crossref() })
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
  } })
  await assert.rejects(() => enrichMetadata(f.repository, f.id, resolver, { dryRun: false }), error => {
    assert.equal(error.code, 'METADATA_TIMEOUT')
    assert.match(error.message, /doi\.org.*查询超时/)
    assert.ok(!error.message.includes('This operation was aborted'))
    return true
  })
  assert.deepEqual(await readFile(f.repository.path), before)
  failing = false
  assert.equal((await resolver.resolve({ doi: '10.1234/test' })).fields.year, '2025')
})

test('an ACL timeout falls back to verified Crossref facts and concurrent lookups share the work', async () => {
  const urls = []
  const resolver = createMetadataResolver({ timeoutMs: 10, fetchImpl: async (url, options) => {
    urls.push(url)
    if (url.startsWith('https://aclanthology.org/')) return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
    })
    return json({ message: crossref({ DOI: doi }) })
  } })
  const [one, two] = await Promise.all([resolver.resolve({ doi }), resolver.resolve({ doi })])
  assert.deepEqual(one, two)
  assert.equal(one.fields.doi, doi)
  assert.equal(one.sources[0].provider, 'crossref')
  assert.deepEqual(urls, ['https://aclanthology.org/2026.findings-acl.2069.bib', 'https://api.crossref.org/works/' + encodeURIComponent(doi)])
})

test('a stalled response body remains covered by the request deadline', async () => {
  const resolver = createMetadataResolver({ timeoutMs: 10, minArxivIntervalMs: 0, fetchImpl: async (url, options) =>
    new Response(new ReadableStream({ start(controller) {
      options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true })
    } })) })
  await assert.rejects(() => resolver.resolve({ bibliography: { archiveId: '2401.12345' } }), error => {
    assert.equal(error.code, 'METADATA_TIMEOUT')
    assert.match(error.message, /export\.arxiv\.org.*超时/)
    return true
  })
})

test('temporary source failures reach DOI CSL once and release unused response bodies', async () => {
  const urls = []
  let cancelled = 0
  const resolver = createMetadataResolver({ fetchImpl: async url => {
    urls.push(url)
    if (!url.startsWith('https://doi.org/')) return new Response(new ReadableStream({ cancel() { cancelled++ } }), { status: 503 })
    return json({ DOI: doi, title: 'A Paper', type: 'article-journal', issued: { 'date-parts': [[2025]] } })
  } })
  const result = await resolver.resolve({ doi })
  assert.equal(result.sources[0].provider, 'doi')
  assert.equal(result.fields.doi, doi)
  assert.equal(result.fields.year, '2025')
  assert.equal(urls.length, 3)
  assert.equal(new Set(urls).size, 3)
  assert.equal(cancelled, 2)
})

test('connection failures identify the final source without exposing transport error details', async () => {
  const urls = []
  const resolver = createMetadataResolver({ fetchImpl: async url => {
    urls.push(url)
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('private transport detail'), { code: 'ECONNRESET' }) })
  } })
  await assert.rejects(() => resolver.resolve({ doi }), error => {
    assert.equal(error.code, 'METADATA_NETWORK')
    assert.match(error.message, /doi\.org.*网络或代理/)
    assert.ok(!error.message.includes('private transport detail'))
    return true
  })
  assert.equal(urls.length, 3)
})

test('certificate, permission and identity failures are not hidden by provider fallback', async t => {
  for (const [name, fetchImpl, expected] of [
    ['certificate', async () => { throw new TypeError('fetch failed', { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }) }, /证书校验失败/],
    ['forbidden', async () => new Response('', { status: 403 }), /HTTP 403/],
    ['identity', async () => new Response(bib.replace(doi, '10.1234/wrong')), /DOI.*不一致/],
    ['malformed', async () => new Response('not BibTeX'), /有效书目/],
  ]) await t.test(name, async () => {
    let calls = 0
    const resolver = createMetadataResolver({ fetchImpl: async (...args) => { calls++; return fetchImpl(...args) } })
    await assert.rejects(() => resolver.resolve({ doi }), expected)
    assert.equal(calls, 1)
  })
})

test('fallback still rejects another DOI and leaves the original publication facts untouched', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi } })
  const before = await readFile(f.repository.path)
  const urls = []
  const resolver = createMetadataResolver({ fetchImpl: async url => {
    urls.push(url)
    return url.startsWith('https://aclanthology.org/') ? new Response('', { status: 503 }) : json({ message: crossref() })
  } })
  await assert.rejects(() => enrichMetadata(f.repository, f.id, resolver, { dryRun: false }), /DOI.*不一致/)
  assert.deepEqual(await readFile(f.repository.path), before)
  assert.equal(urls.length, 2)
})

test('malformed responses, HTTP failures and forbidden redirects never write metadata', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi: '10.1234/test' } })
  const before = await readFile(f.repository.path)
  for (const fetchImpl of [async () => new Response('bad json'), async () => new Response('', { status: 429 }),
    async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/private' } }),
    async () => json({ message: crossref({ DOI: '10.1234/wrong' }) }), async () => new Response('x'.repeat(1024 * 1024 + 1))]) {
    await assert.rejects(() => enrichMetadata(f.repository, f.id, createMetadataResolver({ fetchImpl }), { dryRun: false }))
    assert.deepEqual(await readFile(f.repository.path), before)
  }
})

test('the public metadata action previews by default and rejects mixed manual and automatic fields', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi: '10.1234/test' } })
  const resolver = createMetadataResolver({ fetchImpl: async () => json({ message: crossref() }) })
  const host = createToolHost({ repository: f.repository, root: f.repository.root, ctx: { logger: {} }, serializeLibrary: fn => fn(), metadataResolver: resolver })
  const tool = createLibraryTool({ view: async () => ({ items: [{ documentId: f.id, pdfName: 'paper.pdf', title: 'A Paper' }] }), run: request => host.runLibraryRequest(request) })
  const preview = await tool.execute({ action: 'metadata', paper: 'paper.pdf', enrich: true })
  assert.equal(preview.enrichment.dryRun, true)
  assert.equal(preview.enrichment.fields.year, '2025')
  assert.equal((await tool.execute({ action: 'metadata', paper: 'paper.pdf', enrich: true, fields: { year: '2020' } })).ok, false)
  const applied = await tool.execute({ action: 'metadata', paper: 'paper.pdf', enrich: true, dryRun: false })
  assert.equal(applied.papers[0].year, '2025')
})

test('the HTTP metadata route uses the same fill policy and requires same origin', async t => {
  const f = await fixture(t, { title: 'A Paper', bibliography: { doi: '10.1234/test' } })
  const routes = new Map()
  apply({ logger: { info() {}, warn() {}, error() {} }, get: () => undefined, on: () => () => {},
    inject(names, cb) { if (names.includes('connection')) cb({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } }) } },
  { runtimeDir: f.repository.root, metadataResolver: createMetadataResolver({ fetchImpl: async () => json({ message: crossref() }) }) })
  const call = origin => routes.get(API_BASE + '/metadata').fetch(new Request('http://127.0.0.1' + API_BASE + '/metadata', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ documentId: f.id, enrich: true }) }))
  assert.equal((await call('https://evil.test')).status, 403)
  const preview = await (await call()).json()
  assert.equal(preview.enrichment.dryRun, true)
})

test('a new DOI import retains its identifier and fills missing facts after parsing', { timeout: 15000 }, async t => {
  const root = tempRoot(t, 'paper-import-enrich-')
  const runtime = join(root, 'runtime')
  await mkdir(runtime)
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'fixture-key' }))
  const tools = new Map()
  let enriched = 0
  // CR-09：生产默认下载改走固定 IP pinnedFetch 不再读全局 globalThis.fetch；此处显式注入受控 fetch 替身。
  const fixtureFetch = async url => {
    if (String(url) === 'https://api.crossref.org/works/10.1234/test') return json({ message: crossref({ link: [{ URL: 'https://publisher.test/paper.pdf', 'content-type': 'application/pdf' }] }) })
    if (String(url) === 'https://publisher.test/paper.pdf') return new Response('%PDF-1.7 import fixture', { headers: { 'content-type': 'application/pdf' } })
    throw new Error('unexpected fixture URL')
  }
  apply({ logger: { info() {}, warn() {}, error() {} }, get: () => undefined, on: () => () => {},
    inject(names, cb) {
      if (names.includes('tools')) cb({ tools: { register(tool) { tools.set(tool.name, tool) } } })
      if (names.includes('connection')) cb({ connection: { fetch: { register() {} } } })
    } }, { runtimeDir: runtime,
    fetch: fixtureFetch,
    metadataResolver: createMetadataResolver({ fetchImpl: async () => { enriched++; return json({ message: crossref() }) } }),
    readPdfMetadata: async () => ({ title: '', author: '', created: '' }),
    sdkParse: async ({ outputDir }) => {
      await writeFile(join(outputDir, 'full.md'), '# A Paper\n\nBody.\n')
      await writeFile(join(outputDir, 'content_list.json'), JSON.stringify([{ type: 'text', text: 'A Paper', text_level: 1, page_idx: 0 }, { type: 'text', text: 'Body.', page_idx: 0 }]))
      return { extract_path: join(outputDir, 'full.md') }
    },
  })
  try {
    const result = await tools.get('Paper_analysis').execute({ source: '10.1234/test', wait_ms: 10000 }, { agent: { session: { id: 'reader', header: { cwd: root } } } })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.mode, 'result')
    const repository = new PaperRepository(runtime)
    const record = (await repository.snapshot()).documents[result.papers[0].documentId]
    const metadata = await effectiveMetadata(record)
    assert.equal(metadata.bibliography.doi, '10.1234/test')
    assert.equal(metadata.bibliography.publisher, 'Publisher')
    assert.equal(metadata.metadataSources.publisher.provider, 'crossref')
    assert.equal(enriched, 1)
  } finally {
    await waitForQuietRuntime(runtime)
  }
})

const SEARCH_TITLE = 'From Storage to Experience: A Survey on the Evolution of LLM Agent Memory'
const arxivFeed = (...entries) => `<feed><title>ArXiv Query</title>${entries.join('')}</feed>`
const arxivEntry = (id, title, author = 'Ada Lovelace') =>
  `<entry><id>https://arxiv.org/abs/${id}</id><title>${title}</title><author><name>${author}</name></author><published>2024-10-15T00:00:00Z</published></entry>`
const searchResolver = (fetchImpl, extra = {}) => createMetadataResolver({ minArxivIntervalMs: 0, fetchImpl, ...extra })

test('an exactly matching title is adopted from Crossref without asking the user to choose', async t => {
  const f = await fixture(t, { title: SEARCH_TITLE })
  const resolver = searchResolver(async url => url.includes('api.crossref.org/works/')
    ? json({ message: crossref({ title: [SEARCH_TITLE] }) })
    : json({ message: { items: [crossref({ title: [SEARCH_TITLE] })] } }))
  const preview = await enrichMetadata(f.repository, f.id, resolver)
  assert.equal(preview.status, 'ready')
  assert.equal(preview.auto, true)
  assert.equal(preview.matchedBy, 'crossref')
  assert.equal(preview.sources[0].identifier, '10.1234/test')
  assert.equal(preview.fields.publisher, 'Publisher')
  assert.equal(preview.candidates, undefined)
})

test('different full given names cannot bind a DOI even when the surname matches', async t => {
  const f = await fixture(t, { title: SEARCH_TITLE, authors: ['John Smith'] })
  const remote = crossref({ title: [SEARCH_TITLE], author: [{ given: 'Jane', family: 'Smith' }] })
  const resolver = searchResolver(async url => url.startsWith('https://export.arxiv.org/')
    ? new Response(arxivFeed()) : json({ message: url.includes('?') ? { items: [remote] } : remote }))
  const result = await enrichMetadata(f.repository, f.id, resolver, { dryRun: false })
  assert.equal(result.auto, undefined)
  assert.equal(result.status, 'candidates')
  assert.equal((await effectiveMetadata((await f.repository.snapshot()).documents[f.id])).bibliography.doi, '')
  await assert.rejects(() => resolver.resolve({ title: SEARCH_TITLE, authors: ['John Smith'] }, { identifier: '10.1234/test' }), /首位作者/)
})

test('author matching accepts compatible initials but rejects conflicting names and initials', async t => {
  for (const [known, found, accepted] of [
    ['J. Smith', 'John Smith', true], ['John P. Smith', 'John Paul Smith', true],
    ['José Smith', 'Jose Smith', true], ['John Smith', 'Jane Smith', false],
    ['J. Smith', 'A. Smith', false], ['John Paul Smith', 'John Peter Smith', false],
    ['张三', '李三', false],
  ]) await t.test(known + ' / ' + found, async () => {
    const remote = crossref({ title: [SEARCH_TITLE], author: [{ name: found }] })
    const resolver = searchResolver(async url => url.startsWith('https://export.arxiv.org/')
      ? new Response(arxivFeed()) : json({ message: url.includes('?') ? { items: [remote] } : remote }))
    assert.equal((await resolver.resolve({ title: SEARCH_TITLE, authors: [known] })).auto === true, accepted)
  })
})

test('the exact record must pass author validation independently of the search hit', async () => {
  const resolver = searchResolver(async url => json({ message: url.includes('?')
    ? { items: [crossref({ title: [SEARCH_TITLE], author: [{ name: 'John Smith' }] })] }
    : crossref({ title: [SEARCH_TITLE], author: [{ name: 'Jane Smith' }] }) }))
  const result = await resolver.resolve({ title: SEARCH_TITLE, authors: ['John Smith'] })
  assert.equal(result.auto, undefined)
  assert.ok(result.candidates.length)
})

test('title queries and exact lookups are shared across concurrent previews and later saves', async () => {
  let calls = 0
  const resolver = searchResolver(async url => {
    calls++
    return json({ message: url.includes('?') ? { items: [crossref({ title: [SEARCH_TITLE] })] }
      : crossref({ title: [SEARCH_TITLE] }) })
  })
  const results = await Promise.all(Array.from({ length: 4 }, () => resolver.resolve({ title: SEARCH_TITLE })))
  assert.ok(results.every(row => row.auto))
  assert.equal(calls, 2, 'one title search and one exact lookup')
  results[0].fields.publisher = 'changed by caller'
  assert.equal((await resolver.resolve({ title: SEARCH_TITLE })).fields.publisher, 'Publisher')
  assert.equal(calls, 2)
})

test('cached title results are rechecked against each local author and failed searches are retried', async () => {
  let searches = 0, failing = true
  const resolver = searchResolver(async url => {
    if (url.startsWith('https://export.arxiv.org/')) return new Response(arxivFeed())
    if (url.includes('?')) {
      searches++
      if (failing) throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
      return json({ message: { items: [crossref({ title: [SEARCH_TITLE], author: [{ name: 'John Smith' }] })] } })
    }
    return json({ message: crossref({ title: [SEARCH_TITLE], author: [{ name: 'John Smith' }] }) })
  })
  await assert.rejects(() => resolver.resolve({ title: SEARCH_TITLE }), /无法连接/)
  failing = false
  assert.equal((await resolver.resolve({ title: SEARCH_TITLE, authors: ['John Smith'] })).auto, true)
  assert.equal(searches, 2)
  assert.equal((await resolver.resolve({ title: SEARCH_TITLE, authors: ['Jane Smith'] })).auto, undefined)
  assert.equal(searches, 2)
})

test('a title Crossref does not know is adopted from arXiv title search', async () => {
  const title = 'LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory'
  const resolver = searchResolver(async url => {
    if (url.startsWith('https://export.arxiv.org/')) {
      if (url.includes('search_query')) assert.match(url, /search_query=ti:%22/, 'title search must be scoped to the title field')
      return new Response(arxivFeed(arxivEntry('2410.10813v2', title, 'Di Wu')))
    }
    return json({ message: { items: [] } })
  })
  const result = await resolver.resolve({ title, authors: ['Di Wu'] })
  assert.equal(result.auto, true)
  assert.equal(result.matchedBy, 'arxiv')
  assert.equal(result.fields.archiveId, '2410.10813v2')
  assert.equal(result.fields.year, '2024')
})

test('PDF-style title pollution still matches: casing and hyphenated line breaks are normalised', async () => {
  const polluted = 'LONGMEMEVAL: BENCHMARKING CHAT ASSIST-ANTS ON LONG-TERM INTERACTIVE MEMORY'
  const clean = 'LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory'
  const resolver = searchResolver(async url => url.includes('api.crossref.org/works/')
    ? json({ message: crossref({ title: [clean] }) })
    : json({ message: { items: [crossref({ title: [clean] })] } }))
  const result = await resolver.resolve({ title: polluted })
  assert.equal(result.auto, true)
  assert.equal(result.matchedBy, 'crossref')
})

test('ambiguity, author conflicts and short titles never become an automatic match', async t => {
  for (const [name, items, record, expected] of [
    ['two exact candidates', [crossref({ title: [SEARCH_TITLE] }), crossref({ DOI: '10.1234/other', title: [SEARCH_TITLE] })], { title: SEARCH_TITLE }, 'exact'],
    ['author conflict', [crossref({ title: [SEARCH_TITLE], author: [{ given: 'Other', family: 'Person' }] })], { title: SEARCH_TITLE, authors: ['Ada Lovelace'] }, ''],
    ['short title', [crossref()], { title: 'A Paper' }, 'similar'],
  ]) await t.test(name, async () => {
    const resolver = searchResolver(async url => url.includes('/works/')
      ? json({ message: crossref({ title: [SEARCH_TITLE] }) })
      : json({ message: { items } }))
    const result = await resolver.resolve(record)
    assert.equal(result.fields ? Object.keys(result.fields).length : 0, 0, 'nothing may be adopted')
    const matches = (result.candidates ?? []).map(row => row.match)
    assert.ok(matches.includes(expected), JSON.stringify(matches))
    assert.equal(matches[0], expected, 'the strongest match sorts first')
  })
})

test('a polluted title falls back to the subtitle prefix before giving up', async () => {
  const polluted = 'LONGMEMEVAL: BENCHMARKING CHAT ASSIST-ANTS ON LONG-TERM INTERACTIVE MEMORY'
  const clean = 'LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory'
  const queries = []
  const resolver = searchResolver(async url => {
    if (url.startsWith('https://api.crossref.org/')) return json({ message: { items: [] } })
    if (url.includes('search_query')) {
      queries.push(decodeURIComponent(url).replace(/\+/g, ' '))
      // 完整题名（含 PDF 断词）查不到；冒号前的主标题能查到。
      return new Response(queries.length === 1 ? arxivFeed() : arxivFeed(arxivEntry('2410.10813v2', clean, 'Di Wu')))
    }
    return new Response(arxivFeed(arxivEntry('2410.10813v2', clean, 'Di Wu')))
  })
  const result = await resolver.resolve({ title: polluted })
  assert.equal(queries.length, 2, 'the full title is tried first, then the prefix')
  assert.match(queries[1], /ti:"LONGMEMEVAL"/)
  assert.equal(result.auto, true)
  assert.equal(result.matchedBy, 'arxiv')
})

test('one failing source does not block the other, and both failing surfaces the error', async () => {
  const title = 'Towards Lifelong Dialogue Agents via Timeline-based Memory Management'
  const partial = searchResolver(async url => {
    if (url.startsWith('https://api.crossref.org/')) return new Response('', { status: 503 })
    return new Response(arxivFeed(arxivEntry('2506.15841v2', title, 'Zijian Zhou')))
  })
  const result = await partial.resolve({ title })
  assert.equal(result.auto, true)
  assert.equal(result.matchedBy, 'arxiv')
  const dead = searchResolver(async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }) })
  await assert.rejects(() => dead.resolve({ title }), error => {
    assert.equal(error.code, 'METADATA_NETWORK')
    return true
  })
})

test('candidates are ranked by match strength and say where they came from', async () => {
  const weak = async url => {
    if (url.startsWith('https://export.arxiv.org/')) return new Response(arxivFeed())
    return json({ message: { items: [crossref({ DOI: '10.1234/weak', title: ['Storage and Experience'] })] } })
  }
  const loose = await searchResolver(weak).resolve({ title: SEARCH_TITLE })
  assert.equal(loose.candidates[0].source, 'crossref')
  assert.equal(loose.candidates[0].match, '')
  const exact = await searchResolver(async url => {
    if (url.startsWith('https://export.arxiv.org/')) return new Response(arxivFeed(arxivEntry('2410.10813v2', SEARCH_TITLE)))
    return json({ message: { items: [crossref({ DOI: '10.1234/weak', title: ['Storage and Experience'] })] } })
  }).resolve({ title: SEARCH_TITLE })
  assert.equal(exact.auto, true)
  assert.equal(exact.matchedBy, 'arxiv')
})

