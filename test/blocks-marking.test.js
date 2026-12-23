import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { markBlocks, markedSegments, matchBlocks, repairAssetMarkers, splitBlocks, stripBlockMarkers } from '../lib/blocks.js'
import { buildContextMessage } from '../lib/context.js'
import { buildOutline } from '../lib/outline.js'
import { hydrateDocument } from '../lib/portable.js'
import { makeResolver, makeWorkspace, outlineBodyOf } from './helpers.mjs'

const MARKER_LINE = /^<!-- b:[\w.-]+ -->$/

/** 块的定位指纹就够打标了：这里只补上 splitBlocks 会填的四个必需键。 */
const block = (id, type, sourceText, extra = {}) => ({ id, type, page: 1, bbox: undefined, sourceText, ...extra })

const markerLines = markdown => markdown.split('\n').filter(line => MARKER_LINE.test(line))

test('captionless tables and code get their own anchors even when layout order differs', () => {
  const table = '<table><tr><td>Distinct social description and children</td></tr></table>'
  const code = '```json\n{"unique_configuration": true}\n```'
  const markdown = '# Paper\n\n## Settings\n\n' + code + '\n\n' + table + '\n'
  const blocks = splitBlocks([
    { type: 'text', text: 'Paper', text_level: 1 },
    { type: 'table', table_body: table },
    { type: 'text', text: 'Settings', text_level: 2 },
    { type: 'code', code_body: code },
  ])
  const marked = markBlocks(markdown, blocks)
  assert.deepEqual(marked.marked, ['p1-h1', 'p1-h2', 'p1-c1', 'p1-t1'])
  const segments = new Map(markedSegments(marked.markdown).map(row => [row.blockId, row.text]))
  assert.equal(segments.get('p1-t1'), table)
  assert.equal(segments.get('p1-c1'), code)
  assert.equal(stripBlockMarkers(marked.markdown), markdown)
  assert.equal(markBlocks(marked.markdown, blocks).markdown, marked.markdown)
  assert.equal(blocks[1].sourceText, '', 'translation fingerprints stay unchanged')
})

// 实测形态：源码独有的表格（MinerU 从没写过它）caption 与正文里一个小节标题巧合相同，
// 拿着 caption 去正文里找，落在标题处，单调游标被推到那里之后，它前面的段落全部落空。
// 一篇论文因此丢掉 99 个块的标记 —— 而这些块正是划线与检索要靠的。
test('源码独有的块不参与正文定位，不会把标记游标推过头', () => {
  const markdown = '# Paper\n\nfirst paragraph here\n\n## 2.5 Statistical Analysis\n\ntail text\n'
  const blocks = [
    block('p1-t1', 'table', '2.5 Statistical Analysis', { inserted: true, html: '<table><tr><td>1</td></tr></table>' }),
    block('p1-p1', 'para', 'first paragraph here'),
    block('p1-h1', 'heading', '2.5 Statistical Analysis'),
    block('p1-p2', 'para', 'tail text'),
  ]
  const marked = markBlocks(markdown, blocks)
  assert.deepEqual(marked.marked, ['p1-p1', 'p1-h1', 'p1-p2'])
  assert.ok(marked.unmatched.includes('p1-t1'))
})

test('legacy anchor repair preserves existing ids, line endings and source bytes', () => {
  const code = '```json\r\n{"unique_legacy_setting": true}\r\n```'
  const markdown = '<!-- b:p1-h9 -->\r\n# Old heading\r\n\r\n' + code + '\r\n'
  const blocks = splitBlocks([{ type: 'code', code_body: code }])
  const view = repairAssetMarkers(markdown, blocks)
  assert.deepEqual(markedSegments(view).map(row => row.blockId), ['p1-h9', 'p1-c1'])
  assert.equal(stripBlockMarkers(view), stripBlockMarkers(markdown))
  assert.equal(repairAssetMarkers(view, blocks), view)
})

test('asset repair refuses ambiguous bodies and never inserts a marker inside a fence', () => {
  const body = 'print("a unique code statement")'
  const blocks = splitBlocks([{ type: 'code', code_body: body }])
  const markdown = '# Existing\n\n```txt\n' + body + '\n```\n'
  const view = repairAssetMarkers(markdown, blocks)
  assert.equal(markedSegments(view)[0].text, '```txt\n' + body + '\n```')
  assert.equal(repairAssetMarkers(markdown + '\n```txt\n' + body + '\n```\n', blocks), markdown + '\n```txt\n' + body + '\n```\n')
  assert.equal(repairAssetMarkers(markdown, [...blocks, { ...blocks[0], id: 'p1-c2' }]), markdown)
  const bound = '<!-- b:p1-c8 -->\n```txt\n' + body + '\n```\n'
  assert.equal(repairAssetMarkers(bound, blocks), bound, 'a pre-existing asset anchor is authoritative')
  assert.equal(repairAssetMarkers('prefix ```txt\n' + body + '\n```', blocks), 'prefix ```txt\n' + body + '\n```')
  const quotedCode = '````markdown\n```txt\n' + body + '\n```\n````\n'
  assert.equal(repairAssetMarkers(quotedCode, blocks), quotedCode, 'a code example inside a larger fence is not the asset')
  const table = '<table><tr><td>A distinct table example</td></tr></table>'
  const quotedTable = '~~~html\n' + table + '\n~~~\n'
  assert.equal(repairAssetMarkers(quotedTable, splitBlocks([{ type: 'table', table_body: table }])), quotedTable)
})

test('marking inserts one line-start marker per matched block and rewrites nothing', () => {
  const markdown = '# Paper\n\nintro text\n\n## Data\n\nbody text\n'
  const blocks = [
    block('p1-h1', 'heading', 'Paper', { level: 1 }),
    block('p1-p1', 'para', 'intro text'),
    block('p1-h2', 'heading', 'Data', { level: 2 }),
    block('p1-p2', 'para', 'body text'),
  ]
  const result = markBlocks(markdown, blocks)

  assert.deepEqual(result.marked, ['p1-h1', 'p1-p1', 'p1-h2', 'p1-p2'])
  assert.deepEqual(result.unmatched, [])
  // 每个匹配到的块有且仅有一个标记，且都单独占一行、从第 0 列开始。
  assert.deepEqual(markerLines(result.markdown), ['<!-- b:p1-h1 -->', '<!-- b:p1-p1 -->', '<!-- b:p1-h2 -->', '<!-- b:p1-p2 -->'])
  assert.ok(result.markdown.split('\n').every(line => !line.includes('<!-- b:') || MARKER_LINE.test(line)),
    'a marker never shares a line with body text')
  // 🔴 原有内容零改动：去掉标记行后与原文逐字节相等。
  assert.equal(stripBlockMarkers(result.markdown), markdown)
  assert.equal(result.markdown, '<!-- b:p1-h1 -->\n# Paper\n\n<!-- b:p1-p1 -->\nintro text\n\n<!-- b:p1-h2 -->\n## Data\n\n<!-- b:p1-p2 -->\nbody text\n')
})

test('marking is idempotent and does not stack a second marker on a marked body', () => {
  const markdown = '# Paper\n\nintro text\n'
  const blocks = [block('p1-h1', 'heading', 'Paper', { level: 1 }), block('p1-p1', 'para', 'intro text')]
  const once = markBlocks(markdown, blocks).markdown
  const twice = markBlocks(once, blocks)

  assert.equal(twice.markdown, once, 'the second pass re-derives the same bytes')
  assert.deepEqual(twice.marked, ['p1-h1', 'p1-p1'])
  assert.deepEqual(markerLines(once), markerLines(twice.markdown))
})

// 无序 indexOf 会把后出现的块配到前一个位置上：同一段文字在正文里重复是常态
// （摘要与正文、正文与附录），那样得到的标记顺序与文档顺序相反。
test('marking follows the document order instead of the first occurrence anywhere', () => {
  const markdown = '# A\nsame words\n\n# B\nsame words\n'
  const blocks = [
    block('p1-h1', 'heading', 'A', { level: 1 }),
    block('p1-p1', 'para', 'same words'),
    block('p2-h1', 'heading', 'B', { level: 1 }),
    block('p2-p1', 'para', 'same words'),
  ]
  const result = markBlocks(markdown, blocks)

  assert.deepEqual(result.marked, ['p1-h1', 'p1-p1', 'p2-h1', 'p2-p1'])
  assert.equal(result.markdown, '<!-- b:p1-h1 -->\n# A\n<!-- b:p1-p1 -->\nsame words\n\n<!-- b:p2-h1 -->\n# B\n<!-- b:p2-p1 -->\nsame words\n')
})

// 归一化把换行折成空格，所以针能跨行命中；标记仍落在**整段的行首**，不塞进段落中间。
test('a needle that spans a line break still lands its marker at the start of the paragraph', () => {
  const markdown = '# Paper\n\nfirst half\nsecond half\n'
  const result = markBlocks(markdown, [block('p1-p1', 'para', 'first half second half')])

  assert.equal(result.markdown, '# Paper\n\n<!-- b:p1-p1 -->\nfirst half\nsecond half\n')
  assert.equal(stripBlockMarkers(result.markdown), markdown)
})

test('blocks whose source text is empty or unfindable get no marker and no error', () => {
  const markdown = '# Paper\n\nintro text\n'
  const blocks = [
    block('p1-h1', 'heading', 'Paper', { level: 1 }),
    block('p6-f1', 'figure', ''),                          // 图表 caption 为空数组是常态
    block('p9-p1', 'para', '   \n  '),                    // 只有空白，归一化后同样是空串
    block('p9-p2', 'para', 'text that is not in this file'),
  ]
  const result = markBlocks(markdown, blocks)

  assert.deepEqual(result.marked, ['p1-h1'])
  // 空 sourceText 既不算命中也不算未命中：它本来就没有可定位的文本。
  assert.deepEqual(result.unmatched, ['p9-p2'])
  assert.deepEqual(markerLines(result.markdown), ['<!-- b:p1-h1 -->'])
  assert.equal(stripBlockMarkers(result.markdown), markdown)
})

test('a missing or malformed block list leaves the Markdown untouched', () => {
  const markdown = '# Paper\n\nintro text\n'
  for (const blocks of [undefined, null, [], 'not an array', [{ id: 'p1-p1' }]]) {
    const result = markBlocks(markdown, blocks)
    assert.equal(result.markdown, markdown, String(blocks))
    assert.deepEqual(result.marked, [], String(blocks))
  }
  assert.equal(markBlocks(markdown).markdown, markdown)
})

test('stripBlockMarkers only removes whole marker lines and keeps everything else', () => {
  const markdown = '<!-- b:p1-h1 -->\n# Paper\n<!-- a note that is not ours -->\ntext with <!-- b:p1-p1 --> inline\n'
  assert.equal(stripBlockMarkers(markdown), '# Paper\n<!-- a note that is not ours -->\ntext with <!-- b:p1-p1 --> inline\n')
  assert.equal(stripBlockMarkers(undefined), '')
  // 没有标记行时逐字节原样返回。
  assert.equal(stripBlockMarkers('# Paper\n'), '# Paper\n')
})

test('matchBlocks reports the offsets the markers are built from', () => {
  const markdown = '# Paper\n\nintro\n'
  const blocks = [block('p1-h1', 'heading', 'Paper', { level: 1 }), block('p1-p1', 'para', 'intro')]
  const matched = matchBlocks(markdown, blocks)

  assert.deepEqual(matched.map(entry => entry.block.id), ['p1-h1', 'p1-p1'])
  // offset 指向原文里该块**第一个字符**的下标：这是插入行首标记的锚点。
  for (const [index, entry] of matched.entries()) {
    assert.ok(markdown.startsWith(blocks[index].sourceText, entry.offset),
      `offset ${entry.offset} should start the block text`)
  }
  assert.deepEqual(matchBlocks(markdown, []), [])
})

// 目录由块序列渲染，所以对正文打标记不能反过来改变目录 —— 标记行只是注释。
test('marking the body does not change the outline the body produces', () => {
  const markdown = '# Paper\n\nintro\n\n## Data\n\nbody\n'
  const blocks = [
    block('p1-h1', 'heading', 'Paper', { level: 1 }),
    block('p1-p1', 'para', 'intro'),
    block('p1-h2', 'heading', 'Data', { level: 2 }),
    block('p1-p2', 'para', 'body'),
  ]
  const marked = markBlocks(markdown, blocks).markdown
  assert.equal(buildOutline(marked, 32 * 1024, blocks).text, buildOutline(markdown, 32 * 1024, blocks).text)
})

// 标题里的 & 与 < 必须照样过 dataText：块 id 区间进的是 XML 区块，转义口径不能因为
// 目录换了格式就放宽。
test('injected outline keeps escaping titles that carry XML metacharacters', () => {
  const markdown = '# A & B <unsafe>\n\nintro\n'
  const blocks = [
    block('p1-h1', 'heading', 'A & B <unsafe>', { level: 1 }),
    block('p1-p1', 'para', 'intro'),
  ]
  const outline = buildOutline(markdown, 32 * 1024, blocks)
  assert.equal(outline.text, '- A & B <unsafe> [b:p1-h1 .. b:p1-p1]')

  const message = buildContextMessage({
    desiredIds: ['paper-a'],
    documents: new Map([['paper-a', {
      id: 'paper-a',
      pdfName: 'A.pdf',
      markdownPath: 'C:\\papers\\A.md',
      outlineText: outline.text,
      markdownRevision: 'rev-1',
    }]]),
    id: 'ctx-1',
  })
  const text = message.content[0].text
  assert.match(text, /A &amp; B &lt;unsafe&gt; \[b:p1-h1 \.\. b:p1-p1\]/)
  assert.doesNotMatch(text, /<unsafe>/, 'the raw angle brackets never reach the message')
})

// 端到端：真实发布路径写出的 analysis/paper.md 带标记、outline 是块 id 区间，
// 且去掉标记行后与 MinerU 给的 Markdown 逐字节相等。
test('publishing writes a marked Markdown and a block-id outline', async t => {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-marking-', pdfBytes: '%PDF-1.7 marking bytes' })
  const markdown = '# Parsed\n\nbody text\n\n## Data\n\nmore text\n'
  const contentList = [
    { type: 'text', text: 'Parsed', text_level: 1, bbox: [1, 2, 3, 4], page_idx: 0 },
    { type: 'text', text: 'body text', bbox: [1, 2, 3, 4], page_idx: 0 },
    { type: 'text', text: 'Data', text_level: 2, bbox: [1, 2, 3, 4], page_idx: 0 },
    { type: 'text', text: 'more text', bbox: [1, 2, 3, 4], page_idx: 0 },
  ]
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    await (await import('node:fs/promises')).writeFile(join(input.output_dir, 'full.md'), markdown)
    const path = join(input.output_dir, 'paper_content_list.json')
    await (await import('node:fs/promises')).writeFile(path, JSON.stringify(contentList))
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir, content_list_path: path }) }] }
  })

  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const document = hydrateDocument(Object.values(state.documents).at(-1))
  const published = await readFile(document.markdownPath, 'utf8')

  assert.equal(stripBlockMarkers(published), markdown, '打标记不改写任何一个原有字符')
  assert.deepEqual(markerLines(published), ['<!-- b:p1-h1 -->', '<!-- b:p1-p1 -->', '<!-- b:p1-h2 -->', '<!-- b:p1-p2 -->'])
  assert.equal(await outlineBodyOf(document.outlinePath),
    '- Parsed [b:p1-h1 .. b:p1-p2]\n  - Data [b:p1-h2 .. b:p1-p2]\n')
  assert.doesNotMatch(await outlineBodyOf(document.outlinePath), /lines /)
  assert.equal(document.outlineTruncated, false)
  // 复用同一份 analysis 时目录不能变：目录由块序列决定，正文里的标记只是注释。
  const reused = await resolver.add(pdf, 'session-1')
  await resolver.queue
  assert.equal(reused.document.id, document.id)
  assert.equal(await outlineBodyOf(document.outlinePath),
    '- Parsed [b:p1-h1 .. b:p1-p2]\n  - Data [b:p1-h2 .. b:p1-p2]\n')
})

// 没有块列表的论文（旧产物、MinerU 降级）发布时不该被插入任何标记，也不该报错。
test('publishing without a content list writes the plain Markdown and a title-only outline', async t => {
  const { pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-marking-none-', pdfBytes: '%PDF-1.7 no content bytes' })
  const markdown = '# Parsed\n\nbody text\n'
  const resolver = makeResolver(repository, async ({ arguments: input }) => {
    await (await import('node:fs/promises')).writeFile(join(input.output_dir, 'full.md'), markdown)
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
  })

  await resolver.add(pdf, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  const job = Object.values(state.jobs).at(-1)
  assert.equal(job.status, 'ready')
  const document = hydrateDocument(Object.values(state.documents).at(-1))
  assert.equal(await readFile(document.markdownPath, 'utf8'), markdown, '没有块列表就不打标记')
  assert.equal(await outlineBodyOf(document.outlinePath), '- Parsed\n')
})

test('splitBlocks stays the source of the ids the markers use', () => {
  const contentList = [
    { type: 'text', text: 'Paper', text_level: 1, page_idx: 0 },
    { type: 'text', text: 'intro', page_idx: 0 },
  ]
  const markdown = '# Paper\n\nintro\n'
  const result = markBlocks(markdown, splitBlocks(contentList))
  assert.deepEqual(result.marked, ['p1-h1', 'p1-p1'])
  assert.equal(stripBlockMarkers(result.markdown), markdown)
})
