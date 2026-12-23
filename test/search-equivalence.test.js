import { indexSql, indexMetaText, setIndexMetaText, setIndexDocText, removeIndexDoc } from './index-fixture.mjs'
/**
 * **等价性**：索引路径与扫描路径必须给同一个答案。
 *
 * 这是整个索引存在的底线 —— 索引只是加速层，它答得不一样就是 bug。所以这一组不测「索引能出
 * 结果」，而是逐条比对两条路的 `hits`（顺序、blockId、score 一起比）与 `notice`（scanned /
 * matched 都在里面）。
 *
 * 同时也钉住「索引答不了时退回扫描」的那些情形：中文子串、词组、以及索引文件坏掉。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { hydrateDocument } from '../lib/portable.js'
import { queryIndex, rebuildIndex, syncIndex } from '../lib/search-index.js'
import { pageOf, scanMatches } from '../lib/search-scan.js'
import { SCORING_VERSION, SCORING_VERSIONS } from '../lib/search-terms.js'
import { PaperRepository } from '../lib/storage.js'
import { indexManifestPath, searchIndexRoot } from '../lib/store-paths.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

test('legacy captionless assets have the same correct anchors in the index and scan without rewriting files', async t => {
  const root = tempRoot(t)
  const markdownPath = join(root, 'legacy.md'), contentPath = join(root, 'legacy.content.json')
  const table = '<table><tr><td>uniquesocial description 中文</td></tr></table>'
  const code = '```json\n{"uniqueconfig": true}\n```'
  const markdown = '<!-- b:p1-h1 -->\n# Paper\n\n' + table + '\n\n<!-- b:p2-h1 -->\n## Settings\n\n' + code + '\n'
  const content = JSON.stringify([
    { type: 'text', text: 'Paper', text_level: 1 },
    { type: 'table', table_body: table },
    { type: 'code', code_body: code, page_idx: 1 },
    { type: 'text', text: 'Settings', text_level: 2, page_idx: 1 },
  ])
  await writeFile(markdownPath, markdown)
  await writeFile(contentPath, content)
  const document = { documentId: 'a'.repeat(64), markdownPath, contentPath, pdfName: 'legacy.pdf' }
  const documents = [document]
  const legacy = await rebuildIndex({ root, documents: [{ ...document, contentPath: undefined }] })
  const manifest = await syncIndex({ root, documents })
  assert.notEqual(manifest.docs[document.documentId].contentHash, legacy.docs[document.documentId].contentHash,
    'an existing index is invalidated even though stored Markdown bytes have not changed')
  for (const [query, blockId] of [['uniquesocial', 'p1-t1'], ['uniqueconfig', 'p2-c1']]) {
    const indexed = await queryIndex({ root, manifest, documents, query, limit: 20, offset: 0, snippetChars: 90 })
    const scanned = await scanMatches({ records: [{ ...document, id: document.documentId }], query })
    assert.deepEqual(indexed.hits, pageOf({ rows: scanned.rows, limit: 20, offset: 0, snippetChars: 90 }))
    assert.deepEqual(indexed.hits.map(hit => hit.blockId), [blockId])
  }
  const cjk = await scanMatches({ records: [{ ...document, id: document.documentId }], query: '中文' })
  assert.equal(cjk.rows[0].blockId, 'p1-t1')
  assert.equal(await readFile(markdownPath, 'utf8'), markdown)
  assert.equal(await readFile(contentPath, 'utf8'), content)
  const info = await stat(contentPath)
  await writeFile(contentPath, content.replace('Paper', 'Papor'))
  await utimes(contentPath, info.atime, info.mtime)
  const changed = await syncIndex({ root, documents })
  assert.notEqual(changed.docs[document.documentId].contentHash, manifest.docs[document.documentId].contentHash,
    'same-size block-list edits invalidate the index even when mtime is restored')
  await writeFile(contentPath, content)
  await writeFile(markdownPath, table + '\n' + code)
  const unmarked = await scanMatches({ records: [{ ...document, id: document.documentId }], query: 'uniqueconfig' })
  assert.deepEqual(unmarked.unmarked, ['legacy.pdf'], 'one asset must not hide a completely unmarked document')
})

test('filtered index ranking uses the same corpus statistics as its scan fallback', async t => {
  const root = tempRoot(t)
  const documents = []
  for (let index = 0; index < 5; index++) {
    const id = String(index).padStart(64, '0')
    const markdownPath = join(root, id + '.md')
    const markdown = '<!-- b:p1-p1 -->\n' + (index < 2 ? 'memory '.repeat(index + 1) + 'retrieval' : 'memory retrieval '.repeat(50))
    await writeFile(markdownPath, markdown)
    documents.push({ documentId: id, markdownPath, pdfName: id + '.pdf' })
  }
  const manifest = await rebuildIndex({ root, documents })
  const scope = documents.slice(0, 2)
  for (const order of ['score', 'paper']) {
    const indexed = await queryIndex({ root, manifest, documents: scope, query: 'memory retrieval', limit: 20, offset: 0, snippetChars: 90, order })
    const scanned = await scanMatches({ records: scope.map(document => ({ ...document, id: document.documentId })), query: 'memory retrieval', order })
    assert.deepEqual(indexed.hits, pageOf({ rows: scanned.rows, limit: 20, offset: 0, snippetChars: 90 }))
  }
  const invalid = structuredClone(manifest)
  invalid.docs[scope[0].documentId].tokens = 'invalid'
  assert.equal(await queryIndex({ root, manifest: invalid, documents: scope, query: 'memory', limit: 20, offset: 0, snippetChars: 90 }), null)
})

test('an unreadable paper is reported instead of silently becoming a zero-hit paper', async t => {
  const f = await fixture(t)
  t.after(f.close)
  const record = Object.values((await f.repository.snapshot()).documents).find(document => document.pdfName === 'a.pdf')
  await rm(hydrateDocument(record).markdownPath)
  const result = await f.search({ query: 'temporal' })
  assert.ok(result.failures.some(failure => failure.includes('a.pdf')))
  assert.match(result.notice, /正文无法读取/)
})

function fakeParse() {
  return async input => {
    await mkdir(join(input.outputDir, 'images'), { recursive: true })
    await writeFile(join(input.outputDir, 'full.md'), '# 占位\n')
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.outputDir }) }] }
  }
}

function host(config) {
  const routes = new Map()
  const tools = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register(definition) { tools.set(definition.name, definition) } } })
    },
  }, config)
  const call = async (method, path, body) => {
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body), tools }
}

async function seedPaper({ repository, resolver, userDir, name, markdown }) {
  const pdfPath = join(userDir, name)
  await writeFile(pdfPath, `%PDF-1.7 ${name}`)
  await resolver.add(pdfPath, 's1')
  await resolver.queue
  const state = await repository.snapshot()
  const record = Object.values(state.documents).find(doc => doc.pdfName === name)
  assert.ok(record, name + ' 应当已经入库')
  if (markdown !== undefined) await writeFile(hydrateDocument(record).markdownPath, markdown)
  return record.id
}

const MARKED_A = [
  '<!-- b:p1-h1 -->',
  '# Temporal Decay in Memory',
  '',
  '<!-- b:p2-p1 -->',
  'We study temporal decay on LoCoMo, and forgetting is gradual.',
  '',
  '<!-- b:p2-p2 -->',
  '遗忘是渐进的，temporal decay 也是。',
  '',
  '<!-- b:p3-t1 -->',
  '| temporal | 3 |',
].join('\n')

const MARKED_B = [
  '<!-- b:p1-h1 -->',
  '# Long-context dialogue',
  '',
  '<!-- b:p2-p1 -->',
  'On LoCoMo, forgetting is gradual and temporality matters.',
].join('\n')

const MARKED_C = '# 没有块标记的正文\ntemporal 出现在这里但不可检索。\n'

async function fixture(t) {
  const root = tempRoot(t, 'dsh-paper-search-equiv-')
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'papers')
  await mkdir(runtime, { recursive: true })
  await mkdir(userDir, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const repository = new PaperRepository(runtime)
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  await seedPaper({ repository, resolver, userDir, name: 'a.pdf', markdown: MARKED_A })
  await seedPaper({ repository, resolver, userDir, name: 'b.pdf', markdown: MARKED_B })
  await seedPaper({ repository, resolver, userDir, name: 'c.pdf', markdown: MARKED_C })
  const api = host({ runtimeDir: runtime })
  const tool = api.tools.get('Paper_read')
  assert.ok(tool, 'Paper_read 必须注册')

  /** 同一批候选篇上跑一次**扫描**，得到「正确答案」。 */
  const scan = async (query, { limit = 20, offset = 0, snippetChars = 90 } = {}) => {
    const state = await repository.snapshot()
    const records = Object.values(state.documents).filter(d => d && typeof d.id === 'string')
    const scanned = await scanMatches({ records, query })
    return {
      ok: true,
      hits: pageOf({ rows: scanned.rows, offset, limit, snippetChars }),
      scanned: scanned.scanned,
      matched: scanned.matched,
      total: scanned.matched,
      offset,
      notice: '在 ' + scanned.scanned + ' 篇里找到 ' + scanned.matched + ' 处',
      unmarked: scanned.unmarked,
    }
  }
  const search = (args) => tool.execute({ action: 'search', ...args }, { agent: { session: { id: 's1' } } })
  return { api, repository, runtime, search, scan, close: () => waitForQuietRuntime(runtime) }
}

/**
 * 只比会影响调用方的那些字段：命中顺序、每条的身份与分数、总量。
 *
 * 工具层把宿主的 `matched` 改名成 `total`（`scanned` 只出现在 notice 里），
 * 所以这里用 `total ?? matched` 归一 —— 比对的是**答案**，不是两条路各自的字段名。
 */
function shape(result) {
  return {
    total: result.total ?? result.matched,
    blockIds: (result.hits ?? []).map(hit => hit.blockId),
    scores: (result.hits ?? []).map(hit => hit.score),
    papers: (result.hits ?? []).map(hit => hit.paper),
    snippets: (result.hits ?? []).map(hit => hit.snippet),
  }
}

const QUERIES = [
  'temporal',
  'temporal decay',
  'locomo',
  'forgetting',
  'forget',
  '记忆',
  '"temporal decay"',
  'nonexistentword',
]

test('索引与扫描：命中顺序、blockId、score、片段逐条相同', async t => {
  const f = await fixture(t)
  for (const query of QUERIES) {
    const viaTool = await f.search({ query })
    const viaScan = await f.scan(query)
    assert.deepEqual(shape(viaTool), shape(viaScan), '查询「' + query + '」两条路径必须一致')
    assert.equal(viaTool.ok, viaScan.ok, '查询「' + query + '」的 ok 必须一致')
  }
  await f.close()
})

test('索引与扫描：翻页两页无重叠、并集等于 total', async t => {
  const f = await fixture(t)
  const first = await f.search({ query: 'temporal', limit: 2, offset: 0 })
  const second = await f.search({ query: 'temporal', limit: 2, offset: 2 })
  assert.deepEqual(shape(first), shape((await f.scan('temporal', { limit: 2, offset: 0 }))))
  assert.deepEqual(shape(second), shape((await f.scan('temporal', { limit: 2, offset: 2 }))))
  // 🔴 去重键必须是「篇 + 块」：blockId 只在**一篇之内**唯一，两篇都可能有 p2-p1。
  const ids = [...first.hits, ...second.hits].map(hit => hit.documentId + ':' + hit.blockId)
  assert.equal(new Set(ids).size, ids.length, '两页不该有重复')
  await f.close()
})

test('索引落后于库：删掉 md 后该篇从结果消失，且不报错', async t => {
  const f = await fixture(t)
  const state = await f.repository.snapshot()
  const record = Object.values(state.documents).find(doc => doc.pdfName === 'a.pdf')
  await rm(hydrateDocument(record).markdownPath, { force: true })

  const result = await f.search({ query: 'temporal' })
  assert.notEqual(result.ok, undefined, '不该抛，要给出结果')
  assert.equal(result.hits.some(hit => hit.paper === 'a.pdf'), false, 'md 没了的篇不该再出命中')
  assert.deepEqual(shape(result), shape(await f.scan('temporal')))
  await f.close()
})

test('改一个字节：新内容生效、旧 blockId 不再出现', async t => {
  const f = await fixture(t)
  const state = await f.repository.snapshot()
  const record = Object.values(state.documents).find(doc => doc.pdfName === 'b.pdf')
  const path = hydrateDocument(record).markdownPath
  const before = await f.search({ query: 'temporal' })
  assert.ok(before.hits.some(hit => hit.paper === 'b.pdf' && hit.blockId === 'p2-p1'))

  // 换掉 b 的那一段：不再提 temporal，改提 entropy，块 id 也换一个。
  await writeFile(path, [
    '<!-- b:p1-h1 -->',
    '# Long-context dialogue',
    '',
    '<!-- b:p2-p9 -->',
    'On LoCoMo, entropy is what matters.',
  ].join('\n'))

  const after = await f.search({ query: 'temporal' })
  assert.equal(after.hits.some(hit => hit.paper === 'b.pdf'), false, 'b 不该再有 temporal 命中')
  assert.deepEqual(shape(after), shape(await f.scan('temporal')))

  const entropy = await f.search({ query: 'entropy' })
  assert.ok(entropy.hits.some(hit => hit.paper === 'b.pdf' && hit.blockId === 'p2-p9'), '新块要被检索到')
  assert.deepEqual(shape(entropy), shape(await f.scan('entropy')))
  await f.close()
})

test('索引坏掉时自动回退扫描，结果不变', async t => {
  const f = await fixture(t)
  const warm = await f.search({ query: 'temporal' })
  // 把 manifest 写坏：readManifest 读到 null，于是整库重建；再坏一次让它连分片都读不出来。
  setIndexMetaText(f.runtime, '{"schemaVersion": 1, "docs": {' + '\n')
  const broken = await f.search({ query: 'temporal' })
  assert.deepEqual(shape(broken), shape(warm), '坏 manifest 之后结果必须完全一样')

  // 把整个 index/ 目录端掉：索引不存在 → 全量重建；重建失败也只能退回扫描。
  await rm(searchIndexRoot(f.runtime), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  const gone = await f.search({ query: 'temporal' })
  assert.deepEqual(shape(gone), shape(warm), '索引目录没了之后结果必须完全一样')
  await f.close()
})
test('评分版本 2（BM25）是默认：两个版本下两条路径都逐条相同', async t => {
  const f = await fixture(t)
  const state = await f.repository.snapshot()
  const records = Object.values(state.documents).filter(d => d && typeof d.id === 'string')
  const docs = []
  for (const raw of records) {
    const document = hydrateDocument(raw)
    if (typeof document.markdownPath !== 'string' || document.markdownPath === '') continue
    docs.push({ documentId: raw.id, markdownPath: document.markdownPath, pdfName: document.pdfName })
  }
  const manifest = await rebuildIndex({ root: f.runtime, documents: docs })

  // v1 保留下来只为对照：换公式之后，「差在哪里」必须还能算得出来。
  for (const scoringVersion of SCORING_VERSIONS) {
    for (const query of ['temporal', 'forgetting', 'locomo', 'decay memory']) {
      const viaScan = await scanMatches({ records, query, scoringVersion })
      const viaIndex = await queryIndex({
        root: f.runtime, manifest, documents: docs, query, limit: 20, offset: 0, snippetChars: 90, scoringVersion,
      })
      assert.equal(viaIndex.matched, viaScan.matched, 'v' + scoringVersion + ' 查询「' + query + '」命中数必须一致')
      assert.deepEqual(
        viaIndex.hits.map(hit => [hit.documentId, hit.blockId, hit.score]),
        viaScan.rows.slice(0, 20).map(row => [row.documentId, row.blockId, Math.round(row.score * 100) / 100]),
        'v' + scoringVersion + ' 查询「' + query + '」两条路径必须逐条相同',
      )
    }
  }

  const byDefault = await queryIndex({ root: f.runtime, manifest, documents: docs, query: 'temporal', limit: 20, offset: 0, snippetChars: 90 })
  const explicit2 = await queryIndex({ root: f.runtime, manifest, documents: docs, query: 'temporal', limit: 20, offset: 0, snippetChars: 90, scoringVersion: 2 })
  const explicit1 = await queryIndex({ root: f.runtime, manifest, documents: docs, query: 'temporal', limit: 20, offset: 0, snippetChars: 90, scoringVersion: 1 })
  assert.equal(SCORING_VERSION, 2, '现行评分版本是 2')
  assert.deepEqual(byDefault.hits, explicit2.hits, '不传版本就是现行版本')
  assert.notDeepEqual(byDefault.hits.map(hit => hit.score), explicit1.hits.map(hit => hit.score), 'v2 必须真的换了公式')
  await f.close()
})

test('词组与中文的分数：不能因为「词干化不了」就一律算 0 分', async t => {
  const f = await fixture(t)
  const state = await f.repository.snapshot()
  const records = Object.values(state.documents).filter(d => d && typeof d.id === 'string')
  // 这两类查询由扫描回答（倒排没有词组/子串信息）。v2 的 BM25 只能对 `counts` 里的单元求和，
  // 词组与中文若不进 counts，每一处命中都是 0 分 —— 命中数不变、顺序退回篇名顺序，且不报错。
  for (const query of ['"temporal decay"', '遗忘']) {
    const scanned = await scanMatches({ records, query })
    assert.ok(scanned.rows.length > 0, '查询「' + query + '」应当有命中')
    for (const row of scanned.rows) {
      assert.ok(row.score > 0, '查询「' + query + '」的命中必须有非零分数：' + row.paper + ':' + row.blockId + ' = ' + row.score)
    }
  }
  // 词组在同一段里出现两次、在另一段里只出现一次：分数必须不同，否则等于没打分。
  const phrase = await scanMatches({ records, query: '"temporal decay"' })
  assert.equal(new Set(phrase.rows.map(row => row.score)).size > 1, true, '词组命中的分数不该全部相同')
  await f.close()
})
/**
 * 退化路径上「查询里有点全库不存在的词」是**常态**，不是边角：用户随手多打一个词就到了那里。
 * 这一组钉住它不抛、而且与扫描路径逐条一致。
 */
test('退化检索里出现全库不存在的词：不抛，且与扫描逐条一致', async t => {
  const f = await fixture(t)
  const state = await f.repository.snapshot()
  const records = Object.values(state.documents).filter(d => d && typeof d.id === 'string')
  // 每一例都是「严格 AND 零命中 → 退化那趟」，且至少有一个词不在库里。
  // 这几例曾经直接抛 TypeError（按全部 stems 建表时缺词取到 undefined），
  // 宿主侧表现为静默退回扫描（答案对、慢一个数量级），日志里只有一条 warn。
  for (const query of ['temporal zzznotacorpusword', 'temporal decay zzznotacorpusword', 'locomo forgetting qqqnope']) {
    const scanned = await scanMatches({ records, query })
    if (query === 'temporal zzznotacorpusword') assert.equal(scanned.matched, 0, '只命中一词不构成相关结果')
    else assert.ok(scanned.matched > 0, '查询「' + query + '」应保留多数词命中的段落')
    const viaTool = await f.search({ query })
    assert.equal(viaTool.ok, true, '查询「' + query + '」不该失败')
    assert.equal(viaTool.engine, 'index', '查询「' + query + '」该由倒排回答，不该退回扫描')
    assert.deepEqual(shape(viaTool), shape(await f.scan(query)), '查询「' + query + '」两条路径必须一致')
    // 命中数必须标出「缺了词」，否则调用方会把部分命中当成全文命中。
    for (const hit of viaTool.hits ?? []) {
      assert.match(hit.matched ?? '', /^\d+\/\d+$/, '部分命中要标命中数：' + JSON.stringify(hit))
    }
  }
  await f.close()
})
