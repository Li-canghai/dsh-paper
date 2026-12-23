import assert from 'node:assert/strict'
import test from 'node:test'

import { ACTIONS, createReadTool } from '../lib/read-tool.js'

/**
 * Paper_read 的行为测试。
 *
 * 切片是最容易错的一层：模型说「第 3 节」时，边界算错就是给它半节或两节。
 * 所以 sectionRange / findSection 是纯函数，直接按块列表测；执行层只负责把宿主的
 * 结果摆成稳定形状。
 */

const ID_A = 'a'.repeat(64)
const ID_B = 'b'.repeat(64)
const ID_C = 'c'.repeat(64)



// 指认记录必须与 Paper_library 共用 identityRecordOf：各拼一份时，「按文件夹名找不到」
// 会在补好一个工具之后继续留在另一个工具上（实测发生过）。
test('Paper_read 也认工作区文件夹名', async () => {
  const folder = 'C:\\papers\\2023 - Generative Agents- Interactive Simulacra of Human…'
  const tool = createReadTool({
    papers: async () => [
      {
        id: ID_A,
        pdfName: 'Generative Agents - Interactive Simulacra of Human Behavior.pdf',
        markdownPath: 'C:\\lib\\ga.md',
        title: 'Generative Agents: Interactive Simulacra of Human Behavior',
        sourceDir: folder,
      },
    ],
    read: async () => ({ ok: true, text: 'x' }),
    search: async () => ({ ok: true, hits: [] }),
  })
  const hit = await tool.execute({
    action: 'meta',
    paper: '2023 - Generative Agents- Interactive Simulacra of Human…',
  })
  assert.equal(hit.ok, true)
  assert.ok(JSON.stringify(hit).includes(ID_A), JSON.stringify(hit).slice(0, 200))
})

// outline 的批量分支曾经自己拼了一份记录（第四处），于是同一个工具里
// meta 认文件夹名、outline 不认。这条用例钉住批量分支。
test('Paper_read outline 的批量分支也认工作区文件夹名', async () => {
  const folder = 'C:\\papers\\2023 - Generative Agents- Interactive Simulacra of Human…'
  const tool = createReadTool({
    papers: async () => [
      {
        id: ID_A,
        pdfName: 'Generative Agents - Interactive Simulacra of Human Behavior.pdf',
        markdownPath: 'C:\\lib\\ga.md',
        title: 'Generative Agents: Interactive Simulacra of Human Behavior',
        sourceDir: folder,
      },
    ],
    read: async () => ({ ok: true, text: '- 章节' }),
    search: async () => ({ ok: true, hits: [] }),
  })
  const value = await tool.execute({
    action: 'outline',
    papers: ['2023 - Generative Agents- Interactive Simulacra of Human…'],
  })
  assert.equal(value.ok, true, JSON.stringify(value).slice(0, 200))
  // 只问一篇时走单篇回执（text + paper），不问「批量」那个数组。
  assert.equal(value.paper?.documentId, ID_A)
  assert.equal(value.text, '- 章节')
})
const PAPERS = [
  { id: ID_A, pdfName: 'Attention Is All You Need.pdf', markdownPath: 'C:\\lib\\a.md', title: 'Attention Is All You Need', sourceDir: 'C:\\papers\\attention' },
]

function toolOf(read, search) {
  const calls = []
  const searches = []
  const tool = createReadTool({
    papers: async () => PAPERS,
    read: async request => {
      calls.push(request)
      return (await read?.(request)) ?? { ok: true, text: '' }
    },
    search: async request => {
      searches.push(request)
      return (await search?.(request)) ?? { ok: true, hits: [], notice: '没有命中。' }
    },
  })
  return { tool, calls, searches }
}

function assertNoExtraKeys(value) {
  const schema = toolOf().tool.output.schema
  assert.deepEqual(Object.keys(value).filter(key => !(key in schema.properties)), [])
  assert.deepEqual(Object.keys(value).filter(key => value[key] === undefined), [])
  for (const key of ['marks', 'threads', 'translation', 'hits']) {
    for (const row of value[key] ?? []) {
      assert.deepEqual(Object.keys(row).filter(name => !(name in schema.properties[key].items.properties)), [])
    }
  }
}

test('schema 的 action 枚举与 ACTIONS 一致，paper 与 action 都是必填', () => {
  const tool = toolOf().tool
  assert.deepEqual(tool.parameters.properties.action.enum, [...ACTIONS])
  // search 不指认单篇，所以 paper 不在对象级必填里（由各 action 分支自己校验）。
  assert.deepEqual(tool.parameters.required, ['action'])
  for (const name of ACTIONS) assert.ok(tool.parameters.properties.action.description.includes(name))
})


test('search 不需要 paper：命中必须带 blockId，没有的丢掉（回不到原文的行是噪声）', async () => {
  const { tool, searches } = toolOf(undefined, () => ({
    ok: true,
    notice: '在 3 篇里找到 2 处，返回 2 条。',
    hits: [
      { paper: 'a.pdf', documentId: ID_A, blockId: 'p2-p1', snippet: '…forgetting…' },
      { paper: 'a.pdf', documentId: ID_A, blockId: '', snippet: '没有块 id' },
    ],
  }))
  const value = await tool.execute({ action: 'search', query: 'forgetting LoCoMo' })
  assert.equal(value.ok, true)
  assert.equal(searches[0].query, 'forgetting LoCoMo')
  assert.deepEqual(searches[0].documentIds, [], '没点名论文 = 全库')
  assert.equal(value.hits.length, 1)
  assert.equal(value.hits[0].blockId, 'p2-p1')
  assertNoExtraKeys(value)
})

test('search：没有 query 直接拒；点名了却指认不到也不静默吞掉', async () => {
  const { tool, searches } = toolOf()
  const missing = await tool.execute({ action: 'search' })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /需要 query/)
  assert.equal(searches.length, 0, '参数不全不该走到宿主')

  const unknown = await tool.execute({ action: 'search', query: 'x', papers: ['没有这一篇'] })
  assert.equal(unknown.ok, false)
  assert.equal(searches.length, 0)
})

test('search 的范围：点名的论文折成 documentId 再交给宿主', async () => {
  const { tool, searches } = toolOf(undefined, () => ({ ok: true, hits: [], notice: '没有命中。' }))
  await tool.execute({ action: 'search', query: 'x', papers: ['Attention Is All You Need'] })
  assert.deepEqual(searches[0].documentIds, [ID_A])
})

test('meta 读取宿主维护字段', async () => {
  const { tool, calls } = toolOf()
  const value = await tool.execute({ action: 'meta', paper: 'Attention Is All You Need' })
  assert.equal(value.ok, true)
  assert.equal(value.paper.documentId, ID_A)
  assert.equal(value.paper.markdownPath, 'C:\\lib\\a.md')
  // 读到一篇时也要知道它在工作区的哪个文件夹（配套 Source/ 与 Thought.md 按它定位）。
  assert.equal(value.paper.sourceDir, 'C:\\papers\\attention')
  assert.deepEqual(calls, [{ action: 'meta', documentId: ID_A }])
  assertNoExtraKeys(value)
})

test('outline / section 把宿主结果摆成稳定形状', async () => {
  const { tool, calls } = toolOf(request => request.action === 'outline'
    ? { ok: true, text: '1 引言 [b1] p1' }
    : { ok: true, text: '# 引言\n\n正文 A', blockIds: ['b1', 'b2'], pageFrom: 1, pageTo: 2 })
  const outline = await tool.execute({ action: 'outline', paper: ID_A })
  assert.equal(outline.ok, true)
  assert.equal(outline.text, '1 引言 [b1] p1')

  const section = await tool.execute({ action: 'section', paper: ID_A, section: '引言' })
  assert.equal(section.ok, true)
  assert.deepEqual(section.blockIds, ['b1', 'b2'])
  assert.equal(section.pageFrom, 1)
  assert.equal(section.pageTo, 2)
  assert.equal(calls[1].section, '引言', '章节原样交给宿主去解析')
})

test('notes 把划线与边注收成紧凑字段', async () => {
  const { tool } = toolOf(() => ({
    ok: true,
    marks: [{ blockId: 'b2', quote: '正文 A', color: 'yellow', note: '记一笔', anchor: 'exact', offset: 0, stale: false, orphan: false, id: 'm1' }],
    threads: [{ blockId: 'b4', quote: '正文 B', question: '这句什么意思', answer: '就是字面意思', status: 'answered', orphan: false, id: 't1' }],
  }))
  const value = await tool.execute({ action: 'notes', paper: ID_A })
  assert.equal(value.ok, true)
  assert.deepEqual(value.marks, [{ blockId: 'b2', quote: '正文 A', color: 'yellow', note: '记一笔', anchor: 'exact' }])
  assert.deepEqual(value.threads, [{ id: 't1', blockId: 'b4', quote: '正文 B', question: '这句什么意思', answer: '就是字面意思', status: 'answered' }])
  assert.match(value.notice, /划线 1 条、边注 1 条/)
  assertNoExtraKeys(value)
})

test('translation 只回有译文的那几块', async () => {
  const { tool } = toolOf(() => ({ ok: true, translation: [{ blockId: 'b2', zh: '正文甲' }, { blockId: 'b3', zh: '' }] }))
  const value = await tool.execute({ action: 'translation', paper: ID_A, section: '引言' })
  assert.deepEqual(value.translation, [{ blockId: 'b2', zh: '正文甲' }])
  assert.match(value.notice, /译文 1 块/)

  const empty = await toolOf(() => ({ ok: true, translation: [] })).tool.execute({ action: 'translation', paper: ID_A })
  assert.equal(empty.translation, undefined)
  assert.match(empty.notice, /还没有译文/)
})

test('page 成功与失败都如实回报', async () => {
  const ok = await toolOf(() => ({ ok: true, path: 'C:\\cache\\p3.png' })).tool.execute({ action: 'page', paper: ID_A, page: 3 })
  assert.equal(ok.ok, true)
  assert.equal(ok.path, 'C:\\cache\\p3.png')

  const bad = await toolOf(() => ({ ok: false, notice: '页码越界' })).tool.execute({ action: 'page', paper: ID_A, page: 99 })
  assert.equal(bad.ok, false)
  assert.match(bad.notice, /页码越界/)
})

test('page 收到图片引用时，render 多出一个图片块', async () => {
  const image = { attachmentId: 'att-1', mediaType: 'image/webp', bytes: 2048, width: 1200, height: 1600 }
  const { tool } = toolOf(() => ({ ok: true, path: 'C:\\cache\\p3.webp', image }))
  const value = await tool.execute({ action: 'page', paper: ID_A, page: 3 })
  assert.equal(value.ok, true)
  assert.deepEqual(value.image, image)
  assert.equal(value.path, 'C:\\cache\\p3.webp')
  assert.match(value.notice, /图片就在上面/)

  // 收图时：文本信封 + 图片块；不收图时：只有文本。
  const withImage = tool.output.render({}, value)
  assert.equal(withImage.length, 2)
  assert.equal(withImage[1].type, 'image')
  assert.deepEqual(withImage[1].attachment, image)

  const textOnly = toolOf(() => ({ ok: true, path: 'C:\\cache\\p3.webp' })).tool
  const plain = await textOnly.execute({ action: 'page', paper: ID_A, page: 3 })
  assert.equal(plain.image, undefined)
  assert.match(plain.notice, /当前模型不收图片/)
  assert.equal(textOnly.output.render({}, plain).length, 1)
})

test('找不到论文、缺参数、宿主抛错都不抛到宿主', async () => {
  const { tool, calls } = toolOf(() => { throw new Error('content.json 坏了') })
  const missing = await tool.execute({ action: 'section', paper: '没有这篇', section: '引言' })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /找不到/)
  assert.deepEqual(calls, [])

  const noPaper = await tool.execute({ action: 'outline' })
  assert.equal(noPaper.ok, false)
  assert.match(noPaper.notice, /需要 paper/)

  const broken = await tool.execute({ action: 'section', paper: ID_A, section: '引言' })
  assert.equal(broken.ok, false)
  assert.match(broken.notice, /content\.json 坏了/)

  const unknown = await tool.execute({ action: 'nope', paper: ID_A })
  assert.equal(unknown.ok, false)
  assert.match(unknown.notice, /不认识的 action/)
})


test('outline 批量：一次要几篇的骨架，单篇仍走 text', async t => {
  const many = [
    { id: ID_A, pdfName: 'A.pdf', markdownPath: 'C:\\lib\\a.md', title: 'A' },
    { id: ID_B, pdfName: 'B.pdf', markdownPath: 'C:\\lib\\b.md', title: 'B' },
    { id: ID_C, pdfName: 'C.pdf', markdownPath: 'C:\\lib\\c.md', title: 'C' },
  ]
  const calls = []
  const tool = createReadTool({
    papers: async () => many,
    read: async request => {
      calls.push(request)
      if (request.documentId === ID_C) return { ok: false, notice: '没有 content.json' }
      return { ok: true, text: '骨架 ' + request.documentId.slice(0, 2) }
    },
  })

  const batch = await tool.execute({ action: 'outline', papers: ['A.pdf', 'B.pdf', 'C.pdf'] })
  assert.equal(batch.ok, false, '有一篇读不出来就如实回 false')
  assert.equal(batch.outlines.length, 2, '读得出来的两篇都要给')
  assert.deepEqual(batch.outlines.map(row => row.paper), ['A.pdf', 'B.pdf'])
  assert.equal(batch.outlines[0].text, '骨架 aa')
  assert.equal(batch.failures.length, 1)
  assert.match(batch.failures[0], /C\.pdf/)
  assert.match(batch.notice, /2 篇的章节树/)
  assert.equal(calls.length, 3, '三篇各读一次 —— 一次调用换三次读盘，不是三次往返')
  assertNoExtraKeys(batch)

  // 单篇走原路：text 与原来那句提示，不进数组。
  const one = await tool.execute({ action: 'outline', paper: 'A.pdf' })
  assert.equal(one.ok, true)
  assert.equal(one.text, '骨架 aa')
  assert.equal(one.outlines, undefined)
  assert.match(one.notice, /章节树如下/)

  // 没有目录的篇：批量里给空串 + 计数，不编造内容。
  const blank = createReadTool({ papers: async () => many, read: async () => ({ ok: true, text: '' }) })
  const empty = await blank.execute({ action: 'outline', papers: ['A.pdf', 'B.pdf'] })
  assert.equal(empty.ok, true)
  assert.equal(empty.outlines.every(row => row.text === ''), true)
  assert.match(empty.notice, /2 篇没有目录/)
})

test('outline 批量：不拿一篇的游标去切其他论文，指认失败先返回', async () => {
  const many = [
    { id: ID_A, pdfName: 'A.pdf', markdownPath: 'C:\\lib\\a.md' },
    { id: ID_B, pdfName: 'B.pdf', markdownPath: 'C:\\lib\\b.md' },
  ]
  const lengths = new Map([[ID_A, 1000], [ID_B, 200]])
  let reads = 0
  const tool = createReadTool({
    papers: async () => many,
    read: async request => { reads++; return { ok: true, text: 'x'.repeat(lengths.get(request.documentId) ?? 0) } },
  })
  const first = await tool.execute({ action: 'outline', papers: ['A.pdf', 'B.pdf'], maxChars: 500 })
  assert.equal(first.ok, true)
  const next = first.outlines.find(row => row.documentId === ID_A).nextOffset
  assert.equal(next, 500)
  const continued = await tool.execute({ action: 'outline', papers: ['A.pdf', 'B.pdf'], offset: next })
  assert.equal(continued.ok, false)
  assert.equal(continued.code, 'INVALID_OFFSET')
  assert.match(continued.notice, /单篇 paper/)
  assert.equal(reads, 2, '不能把属于 A 的游标套到 B；在继续读任何一篇前先拒绝')

  const wrongCursor = await tool.execute({ action: 'outline', papers: ['A.pdf'], offset: next })
  assert.equal(wrongCursor.ok, false)
  assert.equal(wrongCursor.code, 'INVALID_OFFSET', 'papers 数组形式的单篇同样不能续读到目录之外')
  assert.equal(reads, 2)
  const single = await tool.execute({ action: 'outline', paper: 'A.pdf', offset: next })
  assert.equal(single.ok, true)
  assert.equal(single.offset, next)
  assert.equal(reads, 3)

  const unresolved = await tool.execute({ action: 'outline', papers: ['A.pdf', '没有这篇'] })
  assert.equal(unresolved.ok, false)
  assert.equal(unresolved.code, 'PAPER_NOT_FOUND')
  assert.match(unresolved.failures?.[0] ?? '', /找不到/)
  assert.equal(reads, 3, '批量范围未确定前不读其他论文')
})

test('outline 批量：maxChars 截断每篇，指认失败先返回', async t => {
  const long = 'x'.repeat(5000)
  const tool = createReadTool({
    papers: async () => [{ id: ID_A, pdfName: 'A.pdf', markdownPath: 'C:\\lib\\a.md' }],
    read: async () => ({ ok: true, text: long }),
  })
  const cut = await tool.execute({ action: 'outline', papers: ['A.pdf', 'A.pdf'], maxChars: 100 })
  assert.equal(cut.ok, true)
  assert.equal(cut.text.length, 100, '同一篇写两遍只读一次')
  assert.equal(cut.truncated, true)

  const missing = await tool.execute({ action: 'outline', papers: ['没有这篇'] })
  assert.equal(missing.ok, false)
  assert.match(missing.notice, /找不到/)

  const none = await tool.execute({ action: 'outline' })
  assert.equal(none.ok, false)
  assert.match(none.notice, /需要 paper 或 papers/)
})
