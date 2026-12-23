import { indexMetaText } from './index-fixture.mjs'
/**
 * 跨篇检索（Paper_read action=search）的宿主侧。
 *
 * 钉住三件事：命中带的是**文件里真实的 blockId**（所以能接回 blocks / Paper_annotate）；
 * 多词是「同一段里都出现」而不是「各段各出现一次」；范围（点名 / 集合 / 全库）真的决定候选池。
 *
 * 用例里直接用带 `<!-- b:... -->` 标记的正文覆盖 runtime 的 Markdown —— 真实解析产物
 * 就是这个样子（markBlocks 打标），这里只是跳过 MinerU 那一步。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { indexManifestPath } from '../lib/store-paths.js'
import { hydrateDocument } from '../lib/portable.js'
import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

/** 假解析只负责把一次任务跑完；正文随后由用例按需覆盖成"已打标"的样子。 */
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

/** 入库一篇并（可选）把它的 Markdown 换成本用例要的正文；返回 documentId。 */
async function seedPaper({ repository, resolver, userDir, name, markdown }) {
  const pdfPath = join(userDir, name)
  await writeFile(pdfPath, `%PDF-1.7 ${name}`)
  await resolver.add(pdfPath, 's1')
  await resolver.queue
  const state = await repository.snapshot()
  const record = Object.values(state.documents).find(doc => doc.pdfName === name)
  assert.ok(record, name + ' 应当已经入库')
  // 记录里存的是 artifact 相对路径，markdownPath 要 hydrate 才出来。
  if (markdown !== undefined) await writeFile(hydrateDocument(record).markdownPath, markdown)
  return record.id
}

/** a：LoCoMo 与「遗忘」分属两块；b：两词同块；c：没有块标记。 */
const MARKED_A = [
  '<!-- b:p1-h1 -->',
  '# 记忆衰减',
  '',
  '<!-- b:p2-p1 -->',
  '我们在 LoCoMo 上做评测。',
  '',
  '<!-- b:p2-p2 -->',
  '遗忘是渐进的。',
].join('\n')

const MARKED_B = [
  '<!-- b:p1-h1 -->',
  '# 长程对话',
  '',
  '<!-- b:p2-p1 -->',
  '在 LoCoMo 上，遗忘是渐进的。',
].join('\n')

async function fixture(t) {
  const root = tempRoot(t, 'dsh-paper-block-search-')
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'papers')
  await mkdir(runtime, { recursive: true })
  await mkdir(userDir, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const repository = new PaperRepository(runtime)
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  const idA = await seedPaper({ repository, resolver, userDir, name: 'a.pdf', markdown: MARKED_A })
  const idB = await seedPaper({ repository, resolver, userDir, name: 'b.pdf', markdown: MARKED_B })
  await seedPaper({ repository, resolver, userDir, name: 'c.pdf', markdown: undefined })
  const api = host({ runtimeDir: runtime })
  const tool = api.tools.get('Paper_read')
  assert.ok(tool, 'Paper_read 必须注册')
  return {
    api,
    idA,
    idB,
    search: args => tool.execute({ action: 'search', ...args }, { agent: { session: { id: 's1' } } }),
    close: () => waitForQuietRuntime(runtime),
  }
}

test('跨篇检索：命中带的是文件里的 blockId，多词要求同一段里都出现', async t => {
  const f = await fixture(t)

  const byWord = await f.search({ query: '遗忘' })
  assert.equal(byWord.ok, true)
  assert.equal(byWord.hits.length, 2, 'a 与 b 各命中一段')
  assert.deepEqual(byWord.hits.map(row => row.blockId).sort(), ['p2-p1', 'p2-p2'])
  assert.deepEqual(byWord.hits.map(row => row.paper).sort(), ['a.pdf', 'b.pdf'])
  assert.match(byWord.notice, /在 2 篇里找到 2 处/)
  assert.match(byWord.notice, /1 篇没有块标记/, '没标记的篇要报出来，不能假装搜过')

  const both = await f.search({ query: 'LoCoMo 遗忘' })
  assert.equal(both.hits.length, 1, 'a 的两个词不在同一段，按 AND 不该命中')
  assert.equal(both.hits[0].paper, 'b.pdf')
  assert.equal(both.hits[0].blockId, 'p2-p1')

  assert.equal((await f.search({ query: '完全不出现的词' })).hits, undefined, '没命中就不挂空数组')
  await f.close()
})

test('跨篇检索的范围：点名论文 vs 集合 vs 全库', async t => {
  const f = await fixture(t)

  const scoped = await f.search({ query: '遗忘', papers: ['b.pdf'] })
  assert.equal(scoped.hits.length, 1)
  assert.equal(scoped.hits[0].paper, 'b.pdf')

  const created = await f.api.post('/library', { action: 'collection-create', name: '评测' })
  assert.equal(created.status, 200)
  const collectionId = created.body.collectionId
  assert.equal(typeof collectionId, 'string', '建集合要回 collectionId')
  const filed = await f.api.post('/library', { action: 'collection-add-items', collectionId, documentIds: [f.idA] })
  assert.equal(filed.status, 200)

  const inCollection = await f.search({ query: '遗忘', collection: '评测' })
  assert.equal(inCollection.hits.length, 1, '集合外的 b 不该出现')
  assert.equal(inCollection.hits[0].paper, 'a.pdf')

  const intersection = await f.search({ query: '遗忘', papers: ['a.pdf', 'b.pdf'], collection: '评测' })
  assert.deepEqual(intersection.hits.map(hit => hit.documentId), [f.idA])
  const excluded = await f.search({ query: '遗忘', paper: 'b.pdf', collection: '评测' })
  assert.equal(excluded.ok, false)
  assert.equal(excluded.hits, undefined)
  assert.match(excluded.notice, /筛选条件/)
  const invalidBoth = await f.search({ query: '遗忘', paper: 'a.pdf', collection: '不存在的集合' })
  assert.equal(invalidBoth.ok, false)

  const missing = await f.search({ query: '遗忘', collection: '不存在的集合' })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /没有叫「不存在的集合」的集合/)
  await f.close()
})

test('跨篇检索：一篇都没标记时明确说清楚，而不是回一条空列表', async t => {
  const root = tempRoot(t, 'dsh-paper-block-search-empty-')
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'papers')
  await mkdir(runtime, { recursive: true })
  await mkdir(userDir, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const repository = new PaperRepository(runtime)
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  await seedPaper({ repository, resolver, userDir, name: 'plain.pdf', markdown: undefined })

  const api = host({ runtimeDir: runtime })
  const value = await api.tools.get('Paper_read').execute({ action: 'search', query: '遗忘' }, {})
  assert.equal(value.ok, false)
  assert.match(value.notice, /没有可检索的论文/)
  assert.match(value.notice, /需要先重新解析/)
  assert.equal(value.hits, undefined)
  await waitForQuietRuntime(runtime)
})


/** 按「文件名 → 已打标 Markdown」建一批论文，用于排序 / 词形 / 词组 / 范围筛选的用例。 */
async function markdownFixture(t, papers) {
  const root = tempRoot(t, 'dsh-paper-search-rank-')
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'papers')
  await mkdir(runtime, { recursive: true })
  await mkdir(userDir, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const repository = new PaperRepository(runtime)
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  /** 文件名 → documentId：范围筛选的用例要按篇改状态与标签。 */
  const ids = {}
  for (const [name, markdown] of Object.entries(papers)) {
    ids[name.replace(/\.pdf$/i, '')] = await seedPaper({ repository, resolver, userDir, name, markdown })
  }
  const api = host({ runtimeDir: runtime })
  const tool = api.tools.get('Paper_read')
  assert.ok(tool, 'Paper_read 必须注册')
  return {
    api,
    ids,
    runtime,
    add: (name, markdown) => seedPaper({ repository, resolver, userDir, name, markdown }),
    search: args => tool.execute({ action: 'search', ...args }, { agent: { session: { id: 's1' } } }),
    close: () => waitForQuietRuntime(runtime),
  }
}

test('检索按 score 全局降序：表格降权，同分时论文相关度靠前的先出', async t => {
  const f = await markdownFixture(t, {
    // 同一篇里：表格块命中 3 次（0.9）、正文块只命中 1 次（1.0）—— 正文仍要排在表格前面
    'table-heavy.pdf': [
      '<!-- b:p1-t1 -->', 'temporal | temporal | temporal',
      '', '<!-- b:p1-p1 -->', 'temporal decay is the mechanism.',
    ].join('\n'),
    // 另一篇：命中两段，整篇得分更高（2.0 > 1.9）→ paperRank 1
    'many.pdf': [
      '<!-- b:p2-p1 -->', 'temporal recall again and again.',
      '', '<!-- b:p2-p2 -->', 'temporal recall twice.',
    ].join('\n'),
  })

  const all = await f.search({ query: 'temporal' })
  assert.equal(all.ok, true)
  assert.equal(all.total, 4, '四段都命中（total 是这次查询的总命中数）')
  // 🔴 验收：score 单调不增 —— 一条平坦序列，翻页才有意义。
  const scores = all.hits.map(row => row.score)
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), 'score 必须单调不增')
  // 同分时的次序由 paperRank 定：这条与评分公式无关，所以两个评分版本下都得成立。
  for (let index = 1; index < all.hits.length; index += 1) {
    if (all.hits[index].score !== all.hits[index - 1].score) continue
    assert.ok(all.hits[index].paperRank >= all.hits[index - 1].paperRank, '同分时 paperRank 必须非降')
  }
  assert.match(all.notice, /按 score 降序/)
  assert.match(all.notice, /paperRank/)

  // 表格降权的验收：同一篇里正文只命中 1 次、表格命中 3 次，正文仍要排前面
  // （表格权重 0.3）。具体分数随评分版本变，这里只钉「谁在前」。
  const single = await f.search({ query: 'temporal', papers: ['table-heavy.pdf'] })
  assert.deepEqual(single.hits.map(row => row.blockId), ['p1-p1', 'p1-t1'], '正文排在表格前，但表格仍保留')
  assert.ok(single.hits[0].score > single.hits[1].score, '表格该比正文低分')
  await f.close()
})

test('检索支持 "词组" 与词形归一', async t => {
  const f = await markdownFixture(t, {
    'forms.pdf': [
      '<!-- b:p1-p1 -->', 'We study forgetting in agents.',
      '', '<!-- b:p1-p2 -->', 'Models forget quickly.',
      '', '<!-- b:p1-p3 -->', 'Decay driven activation is the trick.',
      '', '<!-- b:p1-p4 -->', 'Decay can be driven by age.',
    ].join('\n'),
  })

  // 词形归一：两个方向命中同一批段落 —— 子串匹配做不到反过来那一半。
  const forget = await f.search({ query: 'forget' })
  const forgetting = await f.search({ query: 'forgetting' })
  assert.deepEqual(forget.hits.map(row => row.blockId).sort(), ['p1-p1', 'p1-p2'])
  assert.deepEqual(forgetting.hits.map(row => row.blockId).sort(), ['p1-p1', 'p1-p2'])

  // 词组：必须连着出现；不加引号则是「同一段里都出现」。
  const phrase = await f.search({ query: '"decay driven"' })
  assert.deepEqual(phrase.hits.map(row => row.blockId), ['p1-p3'])
  assert.match(phrase.notice, /1 处/)
  const words = await f.search({ query: 'decay driven' })
  assert.deepEqual(words.hits.map(row => row.blockId).sort(), ['p1-p3', 'p1-p4'])
  await f.close()
})

test('命中片段去掉 <td>/<sup> 这类 HTML 残渣', async t => {
  const f = await markdownFixture(t, {
    'table.pdf': ['<!-- b:p1-t1 -->', '<td>temporal</td><td><sup>1</sup> decay</td>'].join('\n'),
  })
  const value = await f.search({ query: 'temporal' })
  assert.equal(value.hits.length, 1)
  assert.doesNotMatch(value.hits[0].snippet, /<td>|<sup>/)
  assert.match(value.hits[0].snippet, /temporal/)
  assert.match(value.hits[0].snippet, /decay/)
  await f.close()
})

test('翻页：offset 两页无重叠，并集等于 total', async t => {
  // 12 段都命中同一词，score 各不相同（靠出现次数），于是全序是确定的。
  const papers = {}
  for (let index = 0; index < 12; index += 1) {
    papers['p' + index + '.pdf'] = ['<!-- b:p1-p1 -->', 'temporal '.repeat(index + 1).trim()].join('\n')
  }
  const f = await markdownFixture(t, papers)

  const first = await f.search({ query: 'temporal', limit: 5, offset: 0 })
  const second = await f.search({ query: 'temporal', limit: 5, offset: 5 })
  const third = await f.search({ query: 'temporal', limit: 5, offset: 10 })
  assert.equal(first.total, 12)
  assert.equal(first.hits.length, 5)
  assert.equal(second.hits.length, 5)
  assert.equal(third.hits.length, 2)
  assert.equal(first.offset, 0)
  assert.equal(second.offset, 5)
  assert.equal(first.nextOffset, 5)
  assert.equal(second.nextOffset, 10)
  assert.equal(third.nextOffset, undefined)

  const ids = [...first.hits, ...second.hits, ...third.hits].map(row => row.documentId + ':' + row.blockId)
  assert.equal(new Set(ids).size, 12, '三页之间不许重叠，并集必须正好是 12 条')
  // 翻页必须落在同一条全序上：三页拼起来的 score 仍然单调不增。
  const scores = [...first.hits, ...second.hits, ...third.hits].map(row => row.score)
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a))

  assert.equal(first.truncated, true, '还有下一页时要置 truncated')
  assert.equal(third.truncated, undefined, '最后一页不再标 truncated')
  assert.match(first.notice, /offset=5/, 'notice 要直接给出下一页的 offset')
  assert.doesNotMatch(third.notice, /offset=/, '最后一页不该再给翻页提示')

  // 越界不该报错，只是空页 —— 翻页出错不该让整次检索失败。
  const beyond = await f.search({ query: 'temporal', offset: 999 })
  assert.equal(beyond.ok, true)
  assert.equal(beyond.hits, undefined)
  assert.equal(beyond.nextOffset, undefined)
  assert.match(beyond.notice, /越过全部 12 处/)

  for (const query of ['temporal', '"temporal"']) {
    for (const order of ['score', 'paper']) {
      const seen = new Set()
      let offset = 0
      for (;;) {
        const page = await f.search({ query, order, limit: 5, offset })
        assert.equal(page.engine, query === 'temporal' ? 'index' : 'scan')
        for (const hit of page.hits) {
          const key = hit.documentId + ':' + hit.blockId
          assert.ok(!seen.has(key), '翻页不可重复返回同一论文的同一块')
          seen.add(key)
        }
        if (!page.truncated) {
          assert.equal(page.nextOffset, undefined)
          break
        }
        assert.equal(page.nextOffset, page.offset + page.hits.length)
        assert.ok(page.nextOffset > offset)
        offset = page.nextOffset
      }
      assert.equal(seen.size, first.total)
    }
  }
  const fullLastPage = await f.search({ query: 'temporal', limit: 6, offset: 6 })
  assert.equal(fullLastPage.hits.length, 6)
  assert.equal(fullLastPage.nextOffset, undefined, '末页恰好填满时仍没有续页')
  for (const limit of [-5, 2.9]) {
    const page = await f.search({ query: 'temporal', limit })
    assert.equal(page.nextOffset, limit < 1 ? 1 : 2, '游标按实际返回条数计算')
  }
  const empty = await f.search({ query: 'nonexistent' })
  assert.equal(empty.total, 0)
  assert.equal(empty.nextOffset, undefined)
  await f.close()
})

test('snippetChars：默认 90 字符，可调大取整段', async t => {
  const long = 'temporal ' + 'x'.repeat(400) + ' 结尾'
  const f = await markdownFixture(t, { 'long.pdf': ['<!-- b:p1-p1 -->', long].join('\n') })

  const byDefault = await f.search({ query: 'temporal' })
  assert.ok(byDefault.hits[0].snippet.length <= 92, '默认片段是短的')

  const wide = await f.search({ query: 'temporal', snippetChars: 500 })
  assert.ok(wide.hits[0].snippet.length > 200, '调大后能拿到整段')
  assert.match(wide.hits[0].snippet, /结尾/)

  // 上限 2000：再大也不许把整篇塞回上下文。
  const capped = await f.search({ query: 'temporal', snippetChars: 999999 })
  assert.ok(capped.hits[0].snippet.length <= 2002)
  await f.close()
})


test('词形归一：-ity / -ful 派生形与词根互相命中', async t => {
  const f = await markdownFixture(t, {
    'derived.pdf': [
      '<!-- b:p1-p1 -->', 'We measure temporality and forgetfulness of agents.',
      '', '<!-- b:p1-p2 -->', 'Memory decays over time.',
    ].join('\n'),
  })
  // temporality → temporal → tempor（与 temporal 同落点），forgetfulness → forget。
  // 单轮切词尾或先做 y → i 都会让这两组分成两个落点，这里把结论钉住。
  for (const query of ['temporal', 'temporality', 'forget', 'forgetfulness']) {
    const value = await f.search({ query })
    assert.deepEqual(value.hits?.map(row => row.blockId), ['p1-p1'], query + ' 应当命中 p1-p1')
  }
  await f.close()
})

test('检索范围能按阅读状态与标签筛：还没读的论文里哪些提到 X', async t => {
  const f = await markdownFixture(t, {
    'a.pdf': ['<!-- b:p1-p1 -->', 'temporal decay in agents.'].join('\n'),
    'b.pdf': ['<!-- b:p1-p1 -->', 'temporal decay again.'].join('\n'),
    'c.pdf': ['<!-- b:p1-p1 -->', 'temporal decay once more.'].join('\n'),
  })
  assert.equal((await f.search({ query: 'temporal', status: 'unread' })).hits.length, 3, '三篇默认都是未读')

  // 把 a 标成已读、b 标成在读，再问「还没读的」—— 这正是「下一篇读什么」那个问题。
  assert.equal((await f.api.post('/library', { documentId: f.ids.a, action: 'status', status: 'read' })).status, 200)
  assert.equal((await f.api.post('/library', { documentId: f.ids.b, action: 'status', status: 'reading' })).status, 200)

  assert.deepEqual((await f.search({ query: 'temporal', status: 'unread' })).hits.map(row => row.paper), ['c.pdf'])
  assert.deepEqual((await f.search({ query: 'temporal', status: 'reading' })).hits.map(row => row.paper), ['b.pdf'])

  // 标签：多个标签是 AND。
  assert.equal((await f.api.post('/library', { documentId: f.ids.a, action: 'tag', tag: '衰减' })).status, 200)
  assert.equal((await f.api.post('/library', { documentId: f.ids.a, action: 'tag', tag: '评测' })).status, 200)
  assert.equal((await f.api.post('/library', { documentId: f.ids.b, action: 'tag', tag: '衰减' })).status, 200)

  assert.deepEqual((await f.search({ query: 'temporal', tags: ['衰减'] })).hits.map(row => row.paper).sort(), ['a.pdf', 'b.pdf'])
  assert.deepEqual((await f.search({ query: 'temporal', tags: ['衰减', '评测'] })).hits.map(row => row.paper), ['a.pdf'])
  assert.deepEqual((await f.search({ query: 'temporal', tags: ['衰减'], status: 'read' })).hits.map(row => row.paper), ['a.pdf'])

  const bad = await f.search({ query: 'temporal', status: '不存在' })
  assert.equal(bad.ok, false)
  assert.match(bad.notice, /unread \/ reading \/ read/)

  // 筛空了要说「换个条件」，而不是「需要重新解析」—— 前者换个词就有结果，后者得先解析。
  const emptied = await f.search({ query: 'temporal', tags: ['没有这个标签'] })
  assert.equal(emptied.ok, false)
  assert.match(emptied.notice, /这个筛选条件下没有可检索的论文/)
  assert.match(emptied.notice, /没有这个标签/)
  assert.doesNotMatch(emptied.notice, /需要先重新解析/)
  await f.close()
})

test('检索默认排除回收站；显式 trashed 才只看回收站', async t => {
  const f = await markdownFixture(t, {
    'live.pdf': ['<!-- b:p1-p1 -->', 'temporal decay live.'].join('\n'),
    'gone.pdf': ['<!-- b:p1-p1 -->', 'temporal decay trashed.'].join('\n'),
  })
  assert.equal((await f.api.post('/library', { documentId: f.ids.gone, action: 'trash' })).status, 200)

  // 不筛：保持原行为（全库，含回收站）。
  assert.equal((await f.search({ query: 'temporal' })).hits.length, 2)
  // 一旦给了筛选，回收站里的默认不算。
  assert.deepEqual((await f.search({ query: 'temporal', status: 'unread' })).hits.map(row => row.paper), ['live.pdf'])
  // 显式要回收站。
  assert.deepEqual((await f.search({ query: 'temporal', trashed: true })).hits.map(row => row.paper), ['gone.pdf'])
  await f.close()
})




test('多词全零命中时退到部分命中，并如实标出命中词数', async t => {
  const f = await markdownFixture(t, {
    // 三段各只命中两个词之一下的部分 —— 没有任何一段同时含三个词。
    'a.pdf': ['<!-- b:p1-p1 -->', 'p95 latency numbers reported here.'].join('\n'),
    'b.pdf': ['<!-- b:p1-p1 -->', 'memory reduction study without the other terms.'].join('\n'),
  })

  // 🔴 严格 AND 仍然是默认：能把三个词凑齐的查询不该走退化。
  const strict = await f.search({ query: 'p95 latency' })
  assert.equal(strict.total, 1, '两个词同时出现的段只有一段')
  assert.equal(strict.hits[0].matched, undefined, '全部命中时不标 matched（那是常态）')

  // 三个词全库零命中 → 退到部分命中，每条都带「命中数/总数」。
  const degraded = await f.search({ query: 'p95 latency reduction' })
  assert.ok(degraded.total > 0, '零命中不该静默变成「论文没写」')
  assert.match(degraded.notice, /部分命中/)
  assert.match(degraded.notice, /减少词数/)
  for (const hit of degraded.hits) {
    // 🔴 标注必须来自**行上的 hit 数**：只把命中数喂给评分、不存到行上时，
    // 这里读到的就是 undefined，197 条部分命中会一条标注都没有（实测踩过）。
    assert.match(hit.matched, /^\d+\/3$/, '每条都要标命中词数')
  }
  // 命中更多的排前面：2/3 在 1/3 之前。
  const firstMatched = degraded.hits[0].matched
  assert.equal(firstMatched, '2/3', '命中两个词的那段排第一')
  assert.equal(degraded.hits.length, 1, '只命中 reduction 的无关篇目不能返回')
  await f.close()
})
test('检索结果标出这次由谁回答：倒排还是扫描', async t => {
  const f = await markdownFixture(t, { 'a.pdf': ['<!-- b:p1-p1 -->', 'temporal decay in agents.'].join('\n') })
  const indexed = await f.search({ query: 'temporal' })
  assert.equal(indexed.engine, 'index', '纯 ASCII 单词该由倒排回答')
  const scanned = await f.search({ query: '"temporal decay"' })
  assert.equal(scanned.engine, 'scan', '词组要按原文校验，倒排答不了 —— 得说清是扫描回答的')
  assert.deepEqual(scanned.hits.map(row => row.blockId), ['p1-p1'])
  await f.close()
})

test('新论文入库后自动参与索引，按通用规则匹配带标点的问句', async t => {
  const f = await markdownFixture(t, { 'old.pdf': '<!-- b:p1-p1 -->\nExisting historical records.' })
  assert.equal((await f.search({ query: 'uncertainty calibration' })).total, 0)
  const id = await f.add('new-study.pdf', '<!-- b:p1-p1 -->\nUncertainty-aware calibration evaluates predictive confidence.')
  const result = await f.search({ query: 'What is uncertainty, calibration?' })
  assert.equal(result.engine, 'index')
  assert.deepEqual(result.hits.map(hit => hit.documentId), [id])
  await f.close()
})

test('混合查询降级时不跳过仍可满足多数关键词的英文论文', async t => {
  const f = await markdownFixture(t, { 'english.pdf': '<!-- b:p1-p1 -->\nNeural retrieval ranks passages.' })
  assert.equal((await f.search({ query: 'neural retrieval' })).engine, 'index')
  const result = await f.search({ query: 'neural retrieval 缺失项' })
  assert.equal(result.engine, 'scan')
  assert.deepEqual(result.hits.map(hit => hit.paper), ['english.pdf'])
  assert.equal(result.hits[0].matched, '2/3')
  await f.close()
})

test('筛过的检索也走倒排，而且不许把其余篇从索引里摘掉', async t => {
  const f = await markdownFixture(t, {
    'a.pdf': ['<!-- b:p1-p1 -->', 'temporal decay in agents.'].join('\n'),
    'b.pdf': ['<!-- b:p1-p1 -->', 'temporal decay again.'].join('\n'),
  })
  const all = await f.search({ query: 'temporal' })
  assert.equal(all.engine, 'index', '全库检索先把索引建起来')
  assert.equal(all.total, 2)

  const scoped = await f.search({ query: 'temporal', papers: ['a.pdf'] })
  assert.equal(scoped.engine, 'index', '筛过的检索不该退回扫描：范围外只是丢掉，不是答不了')
  assert.deepEqual(scoped.hits.map(row => row.paper), ['a.pdf'])
  assert.equal(scoped.total, 1)

  // 索引镜像的是**整个库**：传进来的文档少了几篇，不能当成「其余篇已删除」——
  // 那会把它们的倒排全摘掉，下一次全库检索得逐篇重写回来（实测约 9 s）。
  const manifest = JSON.parse(indexMetaText(f.runtime))
  assert.equal(Object.keys(manifest.docs).length, 2, '筛过的检索不许让 manifest 缩水')
  assert.equal((await f.search({ query: 'temporal' })).total, 2, '再查全库仍然有两条')
  await f.close()
})

test('中文查询的跳过只省力气：有没有索引都给同一批命中', async t => {
  const corpus = {
    // 英文那篇故意做长：跳过它省的是切词与打分，不是一次 readFile。
    'en.pdf': ['<!-- b:p1-p1 -->', 'temporal decay '.repeat(200).trim()].join('\n'),
    'zh.pdf': ['<!-- b:p1-p1 -->', '记忆衰减是渐进的。'].join('\n'),
  }
  // 冷启动：没有索引，也就不知道哪篇含非 ASCII，只能逐篇读。
  const cold = await markdownFixture(t, corpus)
  const coldResult = await cold.search({ query: '记忆' })
  assert.equal(coldResult.engine, 'scan')
  assert.match(coldResult.notice, /在 2 篇里找到 1 处/)
  const coldHits = coldResult.hits.map(row => row.paper + ':' + row.blockId)
  await cold.close()

  // 先跑一条索引查询，manifest 里才有 cjk 位；再查中文时会整篇跳过 en.pdf。
  const warm = await markdownFixture(t, corpus)
  assert.equal((await warm.search({ query: 'temporal' })).engine, 'index')
  const skipped = await warm.search({ query: '记忆' })
  assert.equal(skipped.engine, 'scan')
  assert.deepEqual(skipped.hits.map(row => row.paper + ':' + row.blockId), coldHits, '跳过不许改变答案')
  // 跳过不是「没搜」：篇数照实说，否则会被读成「库里只有一篇」。
  assert.match(skipped.notice, /在 2 篇里找到 1 处/)
  await warm.close()
})
