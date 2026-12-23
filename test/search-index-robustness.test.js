import { indexSql, indexMetaText, setIndexMetaText, setIndexDocText, removeIndexDoc } from './index-fixture.mjs'
/**
 * 索引的**坏状态与并发**。
 *
 * 这一组钉的都是「没有它也不会报错、只会悄悄变慢或悄悄变少」的情形：
 *
 *   - `docs/<docNo>.json` 坏掉或丢掉之后，这篇会不会被永久跳过；
 *   - 一次对齐要改多个分片，两路检索同时对齐会不会互相覆盖；
 *   - 翻页复用对齐结果时，索引还能不能兑现（分片还在不在）。
 *
 * 它们的共同点是：出问题时没有异常，只表现为「某些查询忽然退化成 340 ms 的扫描」，
 * 或者「命中数少了几处」。所以必须由测试盯着，而不是等人去看。
 *
 * 「索引与扫描给同一个答案」仍由 `search-equivalence.test.js` 钉，两件事分开测，
 * 坏了才能一眼看出是存取层还是答案层。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildDocument, INDEX_SCHEMA_VERSION, queryIndex, readDoc, readManifest, readPostings, rebuildIndex,
  runIndexedSearch, syncIndex,
} from '../lib/search-index.js'
import { indexManifestPath, searchIndexRoot } from '../lib/store-paths.js'
import { tempRoot } from './helpers.mjs'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)

const MARKED_A = [
  '<!-- b:p1-h1 -->',
  '# 记忆衰减',
  '',
  '<!-- b:p2-p1 -->',
  '遗忘是渐进的，temporal decay 也是。',
  '',
  '<!-- b:p2-p2 -->',
  'LoCoMo 上做评测。',
].join('\n')

const MARKED_B = [
  '<!-- b:p1-h1 -->',
  '# 长程对话',
  '',
  '<!-- b:p2-p1 -->',
  '在 LoCoMo 上，遗忘是渐进的。',
].join('\n')

/** 纯 ASCII 的一篇：用来对照 `cjk` 位。 */
const MARKED_ASCII = [
  '<!-- b:p1-h1 -->',
  '# Temporal Decay',
  '',
  '<!-- b:p2-p1 -->',
  'Forgetting is gradual.',
].join('\n')

const docs = () => [
  { documentId: A, markdown: MARKED_A },
  { documentId: B, markdown: MARKED_B },
]

test('并发对齐是串行的：两路同时发现新论文，不会撞到同一个 docNo', async t => {
  const root = tempRoot(t, 'dsh-paper-index-lock-')
  const base = { documentId: A, markdown: MARKED_A }
  await rebuildIndex({ root, documents: [base] })
  const fresh = (letter, word) => ({
    documentId: letter.repeat(64),
    markdown: MARKED_B + '\n\n<!-- b:p3-p1 -->\n' + word,
  })
  // 两路检索同时发现「库里多了一篇」。没有写锁时两路各自读到 nextDocNo=2 并都分给它：
  // 两篇的块长表落到同一个 docs/2.json，先后写回时互相覆盖，manifest 也只留下一个。
  await Promise.all([
    syncIndex({ root, documents: [base, fresh('x', 'quokka')] }),
    syncIndex({ root, documents: [base, fresh('y', 'wombat')] }),
  ])

  // 两路看到的是不同版本的库，谁最后写谁说了算；但**落下的一定要自洽**。
  const manifest = await readManifest(root)
  assert.notEqual(manifest, null, 'manifest 必须可读')
  const known = new Set()
  for (const [documentId, entry] of Object.entries(manifest.docs)) {
    assert.equal(await readDoc(root, entry.docNo) !== null, true, documentId + ' 的块长表必须在')
    known.add(entry.docNo)
  }
  assert.equal(known.size, Object.keys(manifest.docs).length, '两个 docNo 不许撞在一起')
  for (const [term, flat] of await readPostings({ root, terms: ['quokka', 'wombat', 'locomo', 'temporal'] })) {
    for (let index = 0; index < flat.length; index += 3) {
      assert.equal(known.has(flat[index]), true, term + ' 的倒排里有 manifest 不认识的 docNo')
    }
  }
  // 活下来的那一篇仍然能被检索到：它的词条指向它自己的 docNo。
  const survivor = await readPostings({ root, terms: ['quokka', 'wombat'] })
  const words = [...survivor.keys()]
  assert.equal(words.length, 1, '只该有一篇新论文留在库里')
  const documentId = words[0] === 'quokka' ? 'x'.repeat(64) : 'y'.repeat(64)
  assert.equal(survivor.get(words[0])[0], manifest.docs[documentId].docNo)
})

test('块长表坏掉：查询撞到就记一笔，下一次对齐顺手修好（不逐篇预验证）', async t => {
  const root = tempRoot(t, 'dsh-paper-index-heal-')
  const md = join(root, 'md')
  await mkdir(md, { recursive: true })
  await writeFile(join(md, 'a.md'), MARKED_A)
  await writeFile(join(md, 'b.md'), MARKED_B)
  const sources = [
    { documentId: A, markdownPath: join(md, 'a.md'), pdfName: 'a.pdf' },
    { documentId: B, markdownPath: join(md, 'b.md'), pdfName: 'b.pdf' },
  ]
  const first = await rebuildIndex({ root, documents: sources })
  const docNo = first.docs[A].docNo
  setIndexDocText(root, docNo, '{"lens": [1, 2,')
  assert.equal(await readDoc(root, docNo), null, '前提：坏文件读不出')

  // 哈希对得上、但块长表坏了：索引这次答不了（整次退回，宁可慢也不给少几处的答案），
  // 同时把这篇记下来。只比 contentHash 的话它会就此被永久跳过。
  const search = () => queryIndex({
    root, manifest: first, documents: sources, query: 'temporal', limit: 20, offset: 0, snippetChars: 90,
  })
  assert.equal(await search(), null, '坏块长表必须整次退回扫描')

  // 下一次对齐（任何一次检索都会先对齐）顺手修好，不需要再撞一次。
  const healed = await syncIndex({ root, documents: sources })
  assert.notEqual(await readDoc(root, docNo), null, '块长表要被重建')
  assert.deepEqual(healed.docs[A], first.docs[A])
  assert.notEqual(await queryIndex({
    root, manifest: healed, documents: sources, query: 'temporal', limit: 20, offset: 0, snippetChars: 90,
  }), null, '修好之后索引要能回答')
})

test('块长表丢了也能把旧词条摘干净：不知道占过哪些分片时扫全部分片', async t => {
  const root = tempRoot(t, 'dsh-paper-index-strip-')
  const first = await rebuildIndex({ root, documents: docs() })
  const docNo = first.docs[A].docNo
  assert.equal((await readPostings({ root, terms: ['temporal'] })).has('temporal'), true, '前提：a 的 temporal 在倒排里')
  removeIndexDoc(root, docNo)

  // 正文改成不再提 temporal。只按新正文写一遍的话，旧词条会永远指着这篇：
  // 之后每次命中它的查询都因「块序号对不上」退回扫描，而且没有东西会修好它。
  const changed = MARKED_A.replace('遗忘是渐进的，temporal decay 也是。', '只剩遗忘。')
  await syncIndex({ root, documents: [{ documentId: A, markdown: changed }, { documentId: B, markdown: MARKED_B }] })
  assert.equal((await readPostings({ root, terms: ['temporal'] })).has('temporal'), false, '旧词条必须被摘掉')
})

test('删一篇时块长表读不出，也要把它的倒排摘干净', async t => {
  const root = tempRoot(t, 'dsh-paper-index-drop-broken-')
  const first = await rebuildIndex({ root, documents: docs() })
  const bDocNo = first.docs[B].docNo
  removeIndexDoc(root, bDocNo)

  // 库缩到只剩 a：b 被当成「已删除」。它自己的块长表没了，只能按分片扫一遍去摘。
  const next = await syncIndex({ root, documents: [{ documentId: A, markdown: MARKED_A }] })
  assert.equal(next.docs[B], undefined)
  const locomo = (await readPostings({ root, terms: ['locomo'] })).get('locomo') ?? []
  const docNos = new Set()
  for (let index = 0; index < locomo.length; index += 3) docNos.add(locomo[index])
  assert.deepEqual([...docNos], [next.docs[A].docNo], 'b 的三元组不许留在分片里')
})

test('reuseMs：窗口内复用对齐结果，不给窗口就必须重新对哈希', async t => {
  const root = tempRoot(t, 'dsh-paper-index-reuse-')
  await rebuildIndex({ root, documents: docs() })
  const cached = await syncIndex({ root, documents: docs(), reuseMs: 60000 })
  // 文档集合必须与上一次相同，否则键就变了（那是另一批文档，复用没有意义）。
  const changed = [
    { documentId: A, markdown: MARKED_A + '\n\n<!-- b:p9-p1 -->\n新增 entropic 段落。' },
    { documentId: B, markdown: MARKED_B },
  ]

  const reused = await syncIndex({ root, documents: changed, reuseMs: 60000 })
  assert.deepEqual(reused.docs, cached.docs, '窗口内不重新对齐（翻页靠它省掉一遍全库哈希）')
  const fresh = await syncIndex({ root, documents: changed })
  assert.notDeepEqual(fresh.docs, cached.docs, '不给窗口就必须看到新内容')
})

test('manifest 记下每篇正文有没有非 ASCII：含中文的查询据此跳过整篇', async t => {
  const root = tempRoot(t, 'dsh-paper-index-nonascii-')
  assert.equal(buildDocument(MARKED_ASCII).cjk, false)
  assert.equal(buildDocument(MARKED_A).cjk, true, '汉字算')
  // 🔴 破折号、乘号、希腊字母都**不**算：真实库 96 个 Markdown 几乎都含这些，按「任意非 ASCII」
  // 算一篇也跳不过去（实测 73/73 全中），这项优化等于没做。这是这条用例存在的理由。
  assert.equal(buildDocument(['<!-- b:p1-p1 -->', 'width 3 × 4 — see α and μ.'].join('\n')).cjk, false)

  const manifest = await rebuildIndex({ root, documents: [{ documentId: 'e'.repeat(64), markdown: MARKED_ASCII }, { documentId: A, markdown: MARKED_A }] })
  assert.equal(manifest.docs['e'.repeat(64)].cjk, false)
  assert.equal(manifest.docs[A].cjk, true)
  const reread = await readManifest(root)
  assert.equal(reread.docs[A].cjk, true, '写进磁盘的 manifest 也要有这一位')
})

test('旧版本的索引整体作废：schema 2 没有 cjk 位，一次重建补齐', async t => {
  const root = tempRoot(t, 'dsh-paper-index-schema-')
  await rebuildIndex({ root, documents: docs() })
  const stored = JSON.parse(indexMetaText(root))
  stored.schemaVersion = 2
  setIndexMetaText(root, JSON.stringify(stored) + '\n')
  assert.equal(await readManifest(root), null, '缺 cjk 位的索引不能继续用')

  const rebuilt = await syncIndex({ root, documents: docs() })
  assert.equal(rebuilt.schemaVersion, INDEX_SCHEMA_VERSION)
  assert.equal(rebuilt.docs[A].cjk, true)
})

test('块长表比倒排旧（写完分片、还没写块长表就崩了）：整次退回，不给失真分数', async t => {
  const root = tempRoot(t, 'dsh-paper-index-short-meta-')
  const md = join(root, 'md')
  await mkdir(md, { recursive: true })
  await writeFile(join(md, 'a.md'), MARKED_A)
  await writeFile(join(md, 'b.md'), MARKED_B)
  const sources = [
    { documentId: A, markdownPath: join(md, 'a.md'), pdfName: 'a.pdf' },
    { documentId: B, markdownPath: join(md, 'b.md'), pdfName: 'b.pdf' },
  ]
  const manifest = await rebuildIndex({ root, documents: sources })
  const docNo = manifest.docs[A].docNo
  const path = join(searchIndexRoot(root), 'docs', docNo + '.json')
  const meta = await readDoc(root, docNo)
  // 只留第 0 块：倒排里 temporal 落在第 1 块 → 越界。这就是「新倒排 + 旧块长表」那一半。
  setIndexDocText(root, docNo, JSON.stringify({ ...meta, lens: meta.lens.slice(0, 1), kinds: meta.kinds.slice(0, 1) }))
  assert.notEqual(await readDoc(root, docNo), null, '前提：文件读得出来（是「旧」，不是「坏」）')

  const result = await queryIndex({
    root, manifest, documents: sources, query: 'temporal', limit: 20, offset: 0, snippetChars: 90,
  })
  assert.equal(result, null, '块序号越界必须整次退回：按 0 长度兜底会算出失真的分数且不报错')
})

test('对齐与查询在同一个临界区：排队中的对齐不会插进查询里', async t => {
  const root = tempRoot(t, 'dsh-paper-index-lock-pair-')
  // 12 篇让 queryIndex 有真活干（倒排要读、块要打分），否则这条用例量的是调度噪声。
  const corpus = []
  const md = join(root, 'md')
  await mkdir(md, { recursive: true })
  for (let index = 0; index < 12; index += 1) {
    const name = 'p' + index + '.md'
    await writeFile(join(md, name), ['<!-- b:p1-p1 -->', 'temporal '.repeat(index + 2).trim()].join('\n'))
    corpus.push({
      documentId: String(index).padStart(2, '0').repeat(32),
      markdownPath: join(md, name),
      pdfName: 'p' + index + '.pdf',
    })
  }
  await rebuildIndex({ root, documents: corpus })
  const order = []
  const search = runIndexedSearch({
    root, documents: corpus, scope: corpus, query: 'temporal', limit: 20, offset: 0, snippetChars: 90,
  }).then(result => { order.push('query'); return result })
  // 紧接着发起一次对齐：它必须等查询整段跑完才能拿到写锁。
  const write = syncIndex({ root, documents: corpus }).then(result => { order.push('sync'); return result })
  const [result] = await Promise.all([search, write])
  assert.notEqual(result, null, '索引要答得出来（否则这条测的是另一件事）')
  assert.deepEqual(order, ['query', 'sync'], '查询必须先跑完，写才能开始 —— 这正是「读不到中间态」的来源')
})
