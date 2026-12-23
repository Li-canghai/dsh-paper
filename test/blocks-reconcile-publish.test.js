/**
 * 发布链路里的块对齐（reconciliation）。
 *
 * 这组用例守护的是一条接线：publishDocument 必须在**写盘之前**从上一份已发布 Markdown 里
 * 反解旧锚点，把旧 id 尽量保留到本次新切出的块上。不接这条线，重解析后页内序号一平移，
 * 挂在块 id 上的笔记与划线就整片错位（blocks-reconcile.js 的模块注释里有实测数字）。
 *
 * 用例都走真实入口（PaperResolver + 一次真实解析任务），不直接调内部函数 —— 接线断掉时
 * 纯函数用例照样全绿，只有端到端这条能红。
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'

import { markBlocks, splitBlocks, stripBlockMarkers } from '../lib/blocks.js'
import { anchorsOf, reconcileBlocks } from '../lib/blocks-reconcile.js'
import { inspectPdf } from '../lib/documents.js'
import { hydrateDocument } from '../lib/portable.js'
import { makeResolver, makeWorkspace, outlineBodyOf } from './helpers.mjs'

const MARKER_LINE = /^<!-- b:[\w.-]+ -->$/

/** 正文里出现的块标记，按出现顺序给出 id。 */
const markerIds = markdown => markdown
  .split('\n')
  .filter(line => MARKER_LINE.test(line))
  .map(line => line.slice('<!-- b:'.length, -' -->'.length))

/** 捕获 warn：对齐只在真有块让路改名或消失时出声，用例靠它断言"确实报了"与"没报"。 */
function captureLogger() {
  const warns = []
  return {
    warns,
    logger: { info() {}, warn: message => warns.push(String(message)), error() {} },
  }
}

/** 一个上游项；字段按 MinerU 的真实形态给。 */
const item = (text, pageIdx = 0, extra = {}) => ({
  type: 'text',
  text,
  bbox: [10, 10, 100, 30],
  page_idx: pageIdx,
  ...extra,
})

/** 造一份与 content_list 对应的 Markdown：标题按 heading 规则加 #，块之间空行分隔。 */
function markdownOf(contentList) {
  const body = contentList.map(entry => (
    Number.isInteger(entry.text_level) ? `${'#'.repeat(entry.text_level)} ${entry.text}` : entry.text
  ))
  return `${body.join('\n\n')}\n`
}

/**
 * MinerU 调用桩：把当前 contentList 对应的 Markdown 写进 output_dir，并按官方 MCP 的形状
 * 回传 content_list_path。`withContentList === false` 模拟 MinerU 降级（只有 Markdown）。
 */
function parseStub(stub) {
  return async ({ arguments: input }) => {
    await writeFile(join(input.output_dir, 'full.md'), markdownOf(stub.contentList))
    if (stub.withContentList === false) {
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
    }
    const path = join(input.output_dir, 'paper_content_list.json')
    await writeFile(path, JSON.stringify(stub.contentList))
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir, content_list_path: path }) }] }
  }
}

async function latestDocument(repository) {
  const state = await repository.snapshot()
  return hydrateDocument(Object.values(state.documents).at(-1))
}

/** 建工作区、跑第一次解析，返回后续用例要用的全部把手。 */
async function firstParse(t, { prefix = 'dsh-paper-align-', contentList, logger } = {}) {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix, pdfBytes: '%PDF-1.7 alignment bytes' })
  const stub = { contentList, withContentList: true }
  const resolver = makeResolver(repository, parseStub(stub), { logger })
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const document = await latestDocument(repository)
  return {
    root,
    pdfPath: pdf,
    repository,
    resolver,
    stub,
    document,
    analysis: { dir: dirname(document.markdownPath), markdown: document.markdownPath, outline: document.outlinePath },
  }
}

/** 重新解析一次（走真实队列），本次的块列表换成 next。 */
async function reparse(fixture, next) {
  fixture.stub.contentList = next
  await fixture.resolver.reparse(fixture.document.id, 'session-1')
  await fixture.resolver.queue
  return latestDocument(fixture.repository)
}

/**
 * 第 1 页：一个标题 + 两段；第 2 页：一个标题 + 两段。
 * 首次解析的机械 id：p1-h1 p1-p1 p1-p2 / p2-h1 p2-p1 p2-p2。
 */
const CONTENT_A = [
  item('Introduction', 0, { text_level: 1 }),
  item('First paragraph of the paper.'),
  item('Second paragraph of the paper.'),
  item('Method', 1, { text_level: 2 }),
  item('Third paragraph of the paper.', 1),
  item('Fourth paragraph of the paper.', 1),
]

/** 重新解析：第 2 页在 Third 与 Fourth **中间**多切出一段。 */
const CONTENT_B = [
  ...CONTENT_A.slice(0, 4),
  item('Third paragraph of the paper.', 1),
  item('Inserted paragraph that the first parse never saw.', 1),
  item('Fourth paragraph of the paper.', 1),
]

/** 重新解析：新段落在 Third **之前** —— 它自己的机械 id 会撞上 Third 认领的 p2-p1。 */
const CONTENT_D = [
  ...CONTENT_A.slice(0, 4),
  item('Inserted paragraph that the first parse never saw.', 1),
  item('Third paragraph of the paper.', 1),
  item('Fourth paragraph of the paper.', 1),
]

/** 重新解析：第 1 页的第二段消失了。 */
const CONTENT_C = CONTENT_A.filter(entry => entry.text !== 'Second paragraph of the paper.')

test('a reparse without fresh structure preserves every published artifact and exhausts model fallback', async t => {
  const fixture = await firstParse(t, { contentList: CONTENT_A })
  const paths = [fixture.document.markdownPath, fixture.document.contentPath, fixture.document.outlinePath, fixture.document.manifestPath]
  const before = await Promise.all(paths.map(path => readFile(path)))
  fixture.stub.withContentList = false
  fixture.stub.contentList = CONTENT_B
  const { job } = await fixture.resolver.reparse(fixture.document.id, 'session-1')
  await fixture.resolver.queue
  const state = await fixture.repository.snapshot()
  assert.equal(state.jobs[job.id].status, 'failed')
  assert.match(state.jobs[job.id].error, /缺少新的块列表/)
  assert.deepEqual(state.jobs[job.id].attempts.map(attempt => attempt.model), ['vlm', 'pipeline'])
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before)
})

test('a fresh publish cannot borrow the previous structure even when called directly', async t => {
  const fixture = await firstParse(t, { contentList: CONTENT_A })
  const scratch = join(fixture.root, 'new.md')
  await writeFile(scratch, '# Different parse\nEntirely new body\n')
  const before = await readFile(fixture.document.markdownPath)
  const pdf = await inspectPdf(fixture.document.pdfPath)
  await assert.rejects(fixture.resolver.publishDocument(pdf, scratch, { freshParse: true }), /缺少新的块列表/)
  assert.deepEqual(await readFile(fixture.document.markdownPath), before)
})

test('an invalid existing manifest prevents replacement of every parsed file', async t => {
  const fixture = await firstParse(t, { contentList: CONTENT_A })
  const paths = [fixture.document.markdownPath, fixture.document.contentPath, fixture.document.outlinePath]
  const before = await Promise.all(paths.map(path => readFile(path)))
  const manifest = JSON.parse(await readFile(fixture.document.manifestPath, 'utf8'))
  manifest.documentId = '0'.repeat(64)
  await writeFile(fixture.document.manifestPath, JSON.stringify(manifest))
  fixture.stub.contentList = CONTENT_B
  const { job } = await fixture.resolver.reparse(fixture.document.id, 'session-1')
  await fixture.resolver.queue
  assert.equal((await fixture.repository.snapshot()).jobs[job.id].status, 'failed')
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), before)
})

test('a reparse keeps every untouched block id and gives the inserted block a fresh one', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-e2e-', contentList: CONTENT_A, logger })
  assert.deepEqual(markerIds(await readFile(fixture.analysis.markdown, 'utf8')),
    ['p1-h1', 'p1-p1', 'p1-p2', 'p2-h1', 'p2-p1', 'p2-p2'])

  const document = await reparse(fixture, CONTENT_B)
  const published = await readFile(document.markdownPath, 'utf8')

  // ① 未被触碰的旧块 id 全部保留。第 2 页多出一段后，Fourth 的机械 id 会从 p2-p2 漂到
  // p2-p3；对齐后它仍是 p2-p2，新块拿的是 p2-p3（同方案、不与任何块重号）。
  assert.deepEqual(markerIds(published),
    ['p1-h1', 'p1-p1', 'p1-p2', 'p2-h1', 'p2-p1', 'p2-p3', 'p2-p2'])
  assert.match(markerIds(published)[5], /^p2-p\d+$/, '新 id 仍是 p<页>-<字母><序号> 方案')
  // ② 正文仍逐字节等于本次解析给的 Markdown：标记只是注释。
  assert.equal(stripBlockMarkers(published), markdownOf(CONTENT_B))
  // ③ 目录的块 id 区间用的是**对齐后**的 id。不接对齐时末块是 Fourth 的机械 id p2-p3，
  // 这里必须是对齐后的 p2-p2 —— 这一行就是"接线断了会红"的那条断言。
  assert.equal(await outlineBodyOf(document.outlinePath),
    '- Introduction [b:p1-h1 .. b:p2-p2]\n  - Method [b:p2-h1 .. b:p2-p2]\n')
  // ④ 新块让路改名要出声，且只报计数、不报正文。
  assert.deepEqual(warns, ['dsh-paper: 块对齐 paper.pdf：保留 6、新建 0、让路改名 1、消失 0'])
  assert.doesNotMatch(warns[0], /paragraph/)
})

test('a block that has to give way is renamed inside the scheme and reported', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-rename-', contentList: CONTENT_A, logger })

  const document = await reparse(fixture, CONTENT_D)
  const published = await readFile(document.markdownPath, 'utf8')

  // 新段落被切在 Third 之前，机械 id 是 p2-p1 —— 那正是 Third 要认领的旧 id。让路的是新块。
  assert.deepEqual(markerIds(published),
    ['p1-h1', 'p1-p1', 'p1-p2', 'p2-h1', 'p2-p3', 'p2-p1', 'p2-p2'])
  assert.equal(await outlineBodyOf(document.outlinePath),
    '- Introduction [b:p1-h1 .. b:p2-p2]\n  - Method [b:p2-h1 .. b:p2-p2]\n')
  assert.deepEqual(warns, ['dsh-paper: 块对齐 paper.pdf：保留 6、新建 0、让路改名 1、消失 0'])
})

test('a first parse has no anchors to align to and matches splitBlocks exactly', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-first-', contentList: CONTENT_A, logger })
  const published = await readFile(fixture.analysis.markdown, 'utf8')

  // analysis/<主名>.md 此时并不存在（首次解析）：读锚点失败必须静默降级，id 与纯 splitBlocks 一致。
  assert.deepEqual(markerIds(published), splitBlocks(CONTENT_A).map(block => block.id))
  assert.equal(stripBlockMarkers(published), markdownOf(CONTENT_A))
  assert.deepEqual(warns, [], '首次解析没有旧锚点，不该报块对齐')
})

test('a published Markdown without markers degrades to the first-parse behaviour', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-nomarker-', contentList: CONTENT_A, logger })
  const published = await readFile(fixture.analysis.markdown, 'utf8')
  // 手工抹掉标记（旧产物、被外部工具改过）：anchorsOf 反解不出任何锚点。
  await writeFile(fixture.analysis.markdown, stripBlockMarkers(published), 'utf8')

  const document = await reparse(fixture, CONTENT_B)
  const republished = await readFile(document.markdownPath, 'utf8')

  assert.deepEqual(anchorsOf(stripBlockMarkers(published)), [])
  assert.deepEqual(markerIds(republished), splitBlocks(CONTENT_B).map(block => block.id))
  assert.deepEqual(warns, [], '没有锚点就没有对齐可报')
})

test('a missing published Markdown is not an error either', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-missing-', contentList: CONTENT_A, logger })
  await rm(fixture.analysis.markdown)

  const document = await reparse(fixture, CONTENT_B)
  const republished = await readFile(document.markdownPath, 'utf8')

  assert.deepEqual(markerIds(republished), splitBlocks(CONTENT_B).map(block => block.id))
  assert.deepEqual(warns, [])
})

test('a vanished block becomes a tombstone and is reported without printing any text', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-tombstone-', contentList: CONTENT_A, logger })

  const document = await reparse(fixture, CONTENT_C)
  const published = await readFile(document.markdownPath, 'utf8')

  assert.deepEqual(markerIds(published), ['p1-h1', 'p1-p1', 'p2-h1', 'p2-p1', 'p2-p2'])
  assert.deepEqual(warns, ['dsh-paper: 块对齐 paper.pdf：保留 5、新建 0、让路改名 0、消失 1'])
  // 只报计数：日志里不得出现任何块正文。
  assert.doesNotMatch(warns[0], /paragraph/)
})

// selfPublished 为真时 analysis.markdown 就是被当作旧版的那份文件，而本次发布**不覆盖**它
// （publishDocument 只读它）。读它当锚点是正确的；这条用例钉住"读的是磁盘上那一份"：
// 手工把 Method 的标记改成 p2-h7，只有真的读了这份文件，目录里的节起始 id 才会是它。
test('the self-published branch reads its anchors from the file on disk', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-self-', contentList: CONTENT_A, logger })
  const published = await readFile(fixture.analysis.markdown, 'utf8')
  const edited = published.replace('<!-- b:p2-h1 -->', '<!-- b:p2-h7 -->')
  assert.notEqual(edited, published)
  await writeFile(fixture.analysis.markdown, edited, 'utf8')
  // 目录缺失，好让本次发布把目录写出来 —— 目录的 id 区间就是对结果的观测面。
  await rm(fixture.analysis.outline)

  const pdf = await inspectPdf(fixture.pdfPath)
  await fixture.resolver.publishDocument(pdf, fixture.analysis.markdown, { contentList: CONTENT_B })

  assert.equal(await readFile(fixture.analysis.markdown, 'utf8'), edited,
    'selfPublished 分支不改写正文')
  assert.equal(await outlineBodyOf(fixture.analysis.outline),
    '- Introduction [b:p1-h1 .. b:p2-p2]\n  - Method [b:p2-h7 .. b:p2-p2]\n')
  assert.deepEqual(warns, ['dsh-paper: 块对齐 paper.pdf：保留 6、新建 0、让路改名 1、消失 0'])
})

// 覆盖路径上的「先读后写」：本次发布会把 analysis/<主名>.md 整个重写，锚点必须取自**重写前**
// 的那份文件。这里手工摆一份上一轮的正文（id 是 p1-p5 / p1-p6，与本次的机械 id 完全不同），
// 对齐若发生在写盘之后，读到的就是本次刚写下的 p1-p1 / p1-p2，两个旧 id 一个也留不下。
test('the anchors are read before this publish overwrites the file', async t => {
  const { warns, logger } = captureLogger()
  const { root, pdf, repository } = await makeWorkspace(t, {
    prefix: 'dsh-paper-align-order-', pdfBytes: '%PDF-1.7 ordering bytes',
  })
  const analysis = { dir: join(root, 'analysis'), markdown: join(root, 'analysis', 'paper.md'), outline: join(root, 'analysis', 'paper.outline.md') }
  await mkdir(analysis.dir, { recursive: true })
  await writeFile(analysis.markdown,
    '<!-- b:p1-p5 -->\nFirst paragraph of the paper.\n\n<!-- b:p1-p6 -->\nSecond paragraph of the paper.\n')

  // 本次解析的产物在 analysis 之外，所以 selfPublished 为假 —— 这条走的是会覆盖的那条分支。
  const parsedDir = join(root, 'parsed')
  await mkdir(parsedDir, { recursive: true })
  const parsed = join(parsedDir, 'full.md')
  const contentList = CONTENT_A.slice(1, 3)
  await writeFile(parsed, markdownOf(contentList))

  const resolver = makeResolver(repository, async () => { throw new Error('不该走到远端') }, { logger })
  const pdfInfo = await inspectPdf(pdf)
  await resolver.publishDocument(pdfInfo, parsed, { contentList })

  const published = await readFile(analysis.markdown, 'utf8')
  assert.deepEqual(markerIds(published), ['p1-p5', 'p1-p6'], '锚点来自重写前的那份文件')
  assert.equal(stripBlockMarkers(published), markdownOf(contentList))
  assert.deepEqual(warns, [])
})

test('a publish without a content list never enters alignment', async t => {
  const { warns, logger } = captureLogger()
  const fixture = await firstParse(t, { prefix: 'dsh-paper-align-none-', contentList: CONTENT_A, logger })
  assert.ok(markerIds(await readFile(fixture.analysis.markdown, 'utf8')).length > 0, '前置：第一轮确实打了标记')

  // 去掉块列表的全部来源：本次解析不给（MinerU 降级），目录里那份也删掉。
  await rm(join(fixture.analysis.dir, 'paper.content.json'))
  fixture.stub.withContentList = false
  const document = await reparse(fixture, CONTENT_A)
  const published = await readFile(document.markdownPath, 'utf8')

  // 与改动前逐字节一致：正文就是 MinerU 给的原文（不插标记），目录退回纯标题。
  assert.equal(published, markdownOf(CONTENT_A))
  assert.deepEqual(markerIds(published), [])
  assert.equal(await outlineBodyOf(document.outlinePath), '- Introduction\n  - Method\n')
  assert.deepEqual(warns, [], '没有块列表就不该有任何对齐动作')
})

// 不接对齐会漂多少、接上能留多少：一份 60 段的合成 content_list，在第 31 段前插一段。
test('alignment keeps the ids a plain re-split would have shifted (synthetic 60-block sample)', () => {
  const before = Array.from({ length: 60 }, (_, index) =>
    item(`Synthetic paragraph number ${String(index + 1).padStart(2, '0')} of the sample.`))
  const insertedAt = 30
  const after = [...before.slice(0, insertedAt), item('A paragraph the first parse never produced.'), ...before.slice(insertedAt)]

  const mechanicalBefore = splitBlocks(before).map(block => block.id)
  const mechanicalAfter = splitBlocks(after).map(block => block.id)
  // 漂移 = 同一段文字在重解析后拿到了不同的机械 id。插入点那一个是新块，不计。
  const drifted = mechanicalAfter.filter((id, index) => {
    if (index === insertedAt) return false
    return id !== mechanicalBefore[index < insertedAt ? index : index - 1]
  }).length

  // 旧锚点来自上一轮**打过标记**的正文 —— 这正是发布链路喂给 anchorsOf 的东西。
  const markedBefore = markBlocks(markdownOf(before), splitBlocks(before)).markdown
  const aligned = reconcileBlocks(splitBlocks(after), anchorsOf(markedBefore))
  const kept = aligned.blocks.filter((block, index) => {
    if (index === insertedAt) return false
    return block.id === mechanicalBefore[index < insertedAt ? index : index - 1]
  }).length

  console.log(`dsh-paper alignment sample: ${mechanicalAfter.length} blocks, ${drifted}/${mechanicalBefore.length} old blocks drift without alignment, ${kept}/${mechanicalBefore.length} keep their id with it`)
  assert.equal(anchorsOf(markedBefore).length, 60, '前置：60 个旧锚点都反解得出来')
  assert.equal(mechanicalAfter.length, 61)
  assert.equal(drifted, 30, '插入点之后的同类型块序号全部平移一位')
  assert.equal(kept, 60, '旧块 id 一个不少')
  assert.equal(aligned.stats.kept, 60)
  assert.equal(aligned.stats.renamed, 1, '新块要让路改名')
  assert.deepEqual(aligned.tombstones, [])
  assert.equal(new Set(aligned.blocks.map(block => block.id)).size, aligned.blocks.length)
})
