/**
 * **排序黄金集**：六条查询各自的 top-5 段落身份 + 命中数 + 一句 why，钉在一个 4 篇的固定语料上。
 *
 * 每条 `why` 写的是**这一条为什么该是这个顺序**（带上当时的分数），不是机制说明 —— 缺了它，
 * 半年后没人敢动这份快照，它就从护栏变成路障（测试会直接判红）。
 *
 * 为什么需要它：评分参数（`SCORING_VERSION` / `BM25_B` / `BM25_K1` / `KIND_WEIGHT`）没有
 * 「绝对正确」，只有「换了一组值，排序变成什么样」。没有这份快照，每次调参就只能临时写脚本
 * 去看构成，而临时脚本跑完就没了 —— 下次还是从零开始，也看不出「这次改动到底动了哪些结果」。
 *
 * 语料刻意造成**短标题与长正文对撞**的形状：`a.pdf` 的标题只有 4 个词却含 temporal，
 * `c.pdf` 的正文 101 个词里出现 6 次。这正是长度归一化会左右排序的地方 ——
 * 实测 b=0.75 时标题排第一，b=0.5 时正文排第一。所以改 b 一定会让这份快照变红，不会静默。
 *
 * 身份用 `<篇名>:<blockId>`，不用 documentId：后者的取值来自 PDF 内容哈希，
 * 而临时目录每次都不一样，把它写进快照等于写死一个随机数。
 *
 * 排序真的变了怎么办：**先确认是有意的**，再
 *
 *     DSH_GOLDEN_UPDATE=1 node --test test/search-golden.test.js
 *
 * 重新生成，并把 diff 读一遍（这是这份文件唯一的用途）。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { hydrateDocument } from '../lib/portable.js'
import { queryIndex, readManifest } from '../lib/search-index.js'
import { isPlainWord, parseQuery } from '../lib/search-terms.js'
import { PaperRepository } from '../lib/storage.js'
import { makeResolver, tempRoot, waitForQuietRuntime } from './helpers.mjs'

const GOLDEN = new URL('./search-golden.json', import.meta.url)

const FILLER = [
  'we', 'study', 'the', 'effect', 'of', 'long', 'dialogue', 'on', 'agent', 'behaviour',
  'with', 'retrieval', 'and', 'benchmark', 'results', 'across', 'many', 'sessions',
  'that', 'show', 'an', 'increase', 'in', 'quality', 'when', 'the', 'system', 'keeps', 'all', 'turns',
]
const fill = (count, extra = []) => {
  const out = [...extra]
  for (let index = 0; index < count; index += 1) out.push(FILLER[index % FILLER.length])
  return out.join(' ')
}

/** 4 篇：短标题 vs 长正文（a / c）、词组（a）、中文（a / d）、参考文献与表格降权（a）。 */
const CORPUS = {
  'a.pdf': [
    '<!-- b:p1-h1 -->',
    '# Temporal Decay in Memory',
    '',
    '<!-- b:p2-p1 -->',
    fill(52, ['temporal', 'decay', 'affects', 'dialogue', 'memory', 'and', 'temporal', 'ordering',
      'matters', 'more', 'than', 'recency', 'so', 'forgetting', 'is', 'temporal', 'decay', 'again',
      'and', 'memory', 'again']),
    '',
    '<!-- b:p2-p2 -->',
    '记忆的衰减：记忆容量有限，遗忘是渐进的。',
    '',
    '<!-- b:p3-t1 -->',
    '| temporal | 3 |',
    '',
    '<!-- b:p3-r1 -->',
    '[1] References on entropy.',
    '',
  ].join('\n'),
  'b.pdf': [
    '<!-- b:p1-h1 -->',
    '# Long-context Dialogue',
    '',
    '<!-- b:p2-p1 -->',
    fill(18, ['on', 'locomo', 'forgetting', 'is', 'gradual', 'and', 'temporal', 'ordering',
      'in', 'dialogue', 'forgetting', 'matters']),
    '',
    '<!-- b:p2-p2 -->',
    fill(8, ['entropy', 'of', 'the', 'reservoir', 'is', 'what', 'entropy', 'we', 'measure',
      'here', 'and', 'entropy', 'again']),
    '',
  ].join('\n'),
  'c.pdf': [
    '<!-- b:p1-h1 -->',
    '# Retrieval Windows',
    '',
    '<!-- b:p2-p1 -->',
    fill(74, ['temporal', 'ordering', 'of', 'dialogue', 'turns', 'is', 'the', 'core', 'reason',
      'temporal', 'windows', 'work', 'because', 'temporal', 'signal', 'is', 'strong', 'and',
      'temporal', 'again', 'and', 'temporal', 'once', 'more', 'and', 'temporal', 'last']),
    '',
    '<!-- b:p2-p2 -->',
    fill(33, ['decay', 'decay', 'decay', 'of', 'memory', 'is', 'gradual', 'decay', 'and', 'decay']),
    '',
  ].join('\n'),
  'd.pdf': [
    '<!-- b:p1-h1 -->',
    '# 中文评测',
    '',
    '<!-- b:p2-p1 -->',
    '记忆是长对话的核心：记忆容量有限，遗忘是渐进的，记忆检索需要时间信息。',
    '',
  ].join('\n'),
}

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
  return { tools }
}

async function seedPaper({ repository, resolver, userDir, name, markdown }) {
  const pdfPath = join(userDir, name)
  await writeFile(pdfPath, '%PDF-1.7 ' + name)
  await resolver.add(pdfPath, 's1')
  await resolver.queue
  const state = await repository.snapshot()
  const record = Object.values(state.documents).find(doc => doc.pdfName === name)
  assert.ok(record, name + ' 应当已经入库')
  await writeFile(hydrateDocument(record).markdownPath, markdown)
  return record.id
}

async function fixture(t) {
  const root = tempRoot(t, 'dsh-paper-search-golden-')
  const runtime = join(root, 'runtime')
  const userDir = join(root, 'papers')
  await mkdir(runtime, { recursive: true })
  await mkdir(userDir, { recursive: true })
  await writeFile(join(runtime, 'mineru.json'), JSON.stringify({ schemaVersion: 1, key: 'test-key' }))
  const repository = new PaperRepository(runtime)
  const resolver = makeResolver(repository, {}, { sdkParse: fakeParse() })
  for (const [name, markdown] of Object.entries(CORPUS)) await seedPaper({ repository, resolver, userDir, name, markdown })
  const api = host({ runtimeDir: runtime })
  const tool = api.tools.get('Paper_read')
  assert.ok(tool, 'Paper_read 必须注册')
  return {
    runtime,
    repository,
    search: args => tool.execute({ action: 'search', ...args }, { agent: { session: { id: 's1' } } }),
    close: () => waitForQuietRuntime(runtime),
  }
}

/** 快照里存的身份：篇名 + 块 id。`blockId` 只在**一篇之内**唯一，光存块 id 混不出是哪个块。 */
const identities = hits => hits.map(hit => hit.paper + ':' + hit.blockId)

/** 倒排能回答的查询形状：纯 ASCII 单词、没有词组（与 tool-host 的 indexable 同一判据）。 */
function indexable(query) {
  const { words, phrases } = parseQuery(query)
  return words.length > 0 && phrases.length === 0 && words.every(isPlainWord)
}

async function loadGolden() {
  return JSON.parse(await readFile(GOLDEN, 'utf8'))
}

test('黄金集：六条查询的 top-5 与命中数与快照逐条相同', async t => {
  const golden = await loadGolden()
  const f = await fixture(t)
  const update = process.env.DSH_GOLDEN_UPDATE === '1'
  const observed = []

  for (const entry of golden.queries) {
    const result = await f.search({ query: entry.query, limit: 20 })
    assert.equal(result.ok, true, '查询「' + entry.query + '」必须成功：' + result.notice)
    const top = identities(result.hits).slice(0, 5)
    // 工具层把宿主的 matched 改名成 total（read-tool 的 output schema），断言要认这个名字。
    observed.push({ query: entry.query, why: entry.why, note: entry.note, matched: result.total, top })

    // `why` 不是注释，是**验收条件**：没有它，半年后没人敢动这份快照，
    // 它就从护栏变成路障。所以缺 why 直接红，快照变了也把 why 摆出来。
    assert.ok(typeof entry.why === 'string' && entry.why.trim() !== '',
      '查询「' + entry.query + '」缺 why：要写清「为什么该是这个顺序」')

    if (!update) {
      assert.equal(result.total, entry.matched, '查询「' + entry.query + '」的命中数变了')
      assert.deepEqual(top, entry.top,
        '查询「' + entry.query + '」的排序变了。\n  为什么期望这个顺序：' + entry.why
        + '\n  现在：' + JSON.stringify(top)
        + '\n  期望：' + JSON.stringify(entry.top)
        + '\n  若这是有意改动：DSH_GOLDEN_UPDATE=1 node --test test/search-golden.test.js')
    }

    // 倒排能回答的查询必须真的由倒排回答：悄悄退回扫描时结果一模一样，
    // 光看 hits 会让「索引坏了」也全绿。这里直接向索引要同一条答案。
    if (!indexable(entry.query)) continue
    const manifest = await readManifest(f.runtime)
    assert.ok(manifest, '索引应当已经建好')
    const state = await f.repository.snapshot()
    const documents = []
    for (const raw of Object.values(state.documents)) {
      const document = hydrateDocument(raw)
      if (typeof document.markdownPath !== 'string' || document.markdownPath === '') continue
      documents.push({ documentId: raw.id, markdownPath: document.markdownPath, pdfName: document.pdfName })
    }
    const viaIndex = await queryIndex({
      root: f.runtime, manifest, documents, query: entry.query, limit: 20, offset: 0, snippetChars: 90,
    })
    assert.notEqual(viaIndex, null, '查询「' + entry.query + '」应当由倒排直接回答，不该退回扫描')
    assert.deepEqual(identities(viaIndex.hits), identities(result.hits), '查询「' + entry.query + '」两条路径的排序必须相同')
  }

  if (update) {
    // 重生成时把分数一并打出来：`why` 那段话必须写在这批数字上，不能凭印象编。
    for (const entry of golden.queries) {
      const result = await f.search({ query: entry.query, limit: 20 })
      t.diagnostic('== ' + entry.query)
      for (const hit of result.hits.slice(0, 5)) {
        t.diagnostic('   ' + String(hit.score).padEnd(6) + hit.paper + ':' + hit.blockId + '  ' + hit.snippet)
      }
    }
    const next = { ...golden, queries: observed }
    await writeFile(GOLDEN, JSON.stringify(next, null, 2) + '\n')
    t.diagnostic('已重写 search-golden.json')
  }
  await f.close()
})

test('BM25_B 的验收：短标题不能压过长正文', async t => {
  const f = await fixture(t)
  const result = await f.search({ query: 'temporal', limit: 20 })
  const first = result.hits[0]
  assert.ok(first, 'temporal 至少该有一条命中')
  // b=0.75 时这里会是 a.pdf 的标题（1 次出现、4 个词的块）；0.5 下由正文占位。
  assert.equal(/^p\d+-h\d+$/.test(first.blockId), false,
    'top-1 不该是标题块：' + first.paper + ':' + first.blockId
    + '（若确实想改长度归一化强度，先看 test/search-golden.json 的 diff）')
  await f.close()
})
