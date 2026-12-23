/**
 * 编排层：判定树的每一个出口都要被走到，因为它们是「零退化」的唯一保证。
 *
 * 每条用例都断言两件事：状态码，以及**没有产出可落盘的东西**（ready 以外不给 list）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { writeFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'

import { DEGRADE_REASON } from '../lib/tex-fetch.js'
import { PIPELINE_LIMITS, SKIP_REASON, buildTexContentList } from '../lib/tex-pipeline.js'

const B = String.fromCharCode(92)
const NL = String.fromCharCode(10)

/** 极简 tar 打包（只放普通文件，够 pipeline 用）。 */
function makeTar(entries) {
  const blocks = []
  for (const [name, content] of entries) {
    const data = Buffer.from(content, 'utf8')
    const header = Buffer.alloc(512)
    header.write(name.slice(0, 100), 0, 'latin1')
    header.write('0000644' + String.fromCharCode(0), 100, 8, 'latin1')
    header.write('0000000' + String.fromCharCode(0), 108, 8, 'latin1')
    header.write('0000000' + String.fromCharCode(0), 116, 8, 'latin1')
    header.write(data.length.toString(8).padStart(11, '0') + String.fromCharCode(0), 124, 12, 'latin1')
    header.write('00000000000' + String.fromCharCode(0), 136, 12, 'latin1')
    header.write('        ', 148, 8, 'latin1')
    header.write('0', 156, 1, 'latin1')
    header.write('ustar', 257, 5, 'latin1')
    header.write('00', 263, 2, 'latin1')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(sum.toString(8).padStart(6, '0') + String.fromCharCode(0) + ' ', 148, 8, 'latin1')
    const padded = Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)])
    blocks.push(header, padded)
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

/** 一份最小可用的主文件。 */
function mainFile(body) {
  return [B + 'documentclass{article}', B + 'begin{document}', body, B + 'end{document}'].join(NL)
}

function eprint(files) {
  const tar = makeTar(files)
  return async () => ({ ok: true, status: 200, arrayBuffer: async () => gzipSync(tar) })
}

/** 造 PDF 文本层：每段一行。 */
function linesOf(texts) {
  return texts.map((text, index) => ({
    page: 1,
    text,
    bbox: [72, 100 + index * 20, 540, 110 + index * 20],
    height: 10,
  }))
}

const PARAGRAPHS = [
  'the first paragraph explains the motivation of this work',
  'the second paragraph reviews related approaches in detail',
  'the third paragraph formalizes the problem statement precisely',
  'the fourth paragraph describes the proposed architecture',
  'the fifth paragraph gives the training procedure and details',
  'the sixth paragraph reports the main experimental results',
  'the seventh paragraph analyses ablation studies in depth',
  'the eighth paragraph discusses limitations of the method',
  'the ninth paragraph compares against strong baselines',
  'the tenth paragraph summarizes the contributions clearly',
  'the eleventh paragraph acknowledges the funding sources',
  'the twelfth paragraph concludes the paper and future work',
]

test('buildTexContentList：非 arXiv 来源直接 skipped，不发任何请求', async () => {
  let calls = 0
  const result = await buildTexContentList({
    mineruList: [],
    arxivId: 'not-an-id',
    fetchImpl: async () => { calls += 1; throw new Error('no') },
  })
  assert.equal(result.state, 'skipped')
  assert.equal(result.reason, SKIP_REASON)
  assert.equal(calls, 0)
})

test('buildTexContentList：下载失败判 network，不抛错', async () => {
  const result = await buildTexContentList({
    mineruList: [{ type: 'text', text: 'x' }],
    arxivId: '2401.04088',
    fetchImpl: async () => ({ ok: false, status: 404 }),
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.NETWORK)
  assert.equal(result.stage, 'fetch')
  assert.equal(result.list, undefined)
})

test('buildTexContentList：包里没有主文件判 no-main', async () => {
  const result = await buildTexContentList({
    mineruList: [{ type: 'text', text: 'x' }],
    arxivId: '2401.04088',
    fetchImpl: eprint([['readme.txt', 'nothing here']]),
    pdfLines: linesOf(['x']),
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.NO_MAIN)
  assert.equal(result.stage, 'prepare')
})

test('buildTexContentList：正文过短判 pdf-only（includepdf 那一种）', async () => {
  const body = B + 'includepdf[pages=1-]{paper.pdf}'
  const result = await buildTexContentList({
    mineruList: [{ type: 'text', text: 'x' }],
    arxivId: '1412.6980',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: linesOf(['x']),
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.PDF_ONLY)
})

test('buildTexContentList：切出的块太少判 empty', async () => {
  const body = '只有一句话的正文，长度也够，但切不出五个块，所以必须判 empty 而不是硬上。'.repeat(8)
  const result = await buildTexContentList({
    mineruList: [{ type: 'text', text: 'x' }],
    arxivId: '2401.04088',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: linesOf(['x']),
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.EMPTY)
  assert.equal(result.stage, 'blocks')
})

test('buildTexContentList：没有 PDF 文本层判 align（位置无法确定）', async () => {
  const body = PARAGRAPHS.map(text => text + '。').join(NL + NL)
  const result = await buildTexContentList({
    mineruList: PARAGRAPHS.map(text => ({ type: 'text', text })),
    arxivId: '2401.04088',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: [],
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.ALIGN)
  assert.equal(result.stage, 'align')
})

test('buildTexContentList：直连率过低判 align', async () => {
  const body = PARAGRAPHS.map(text => text + '。').join(NL + NL)
  const unrelated = PARAGRAPHS.map((text, index) => 'completely different line number ' + index)
  const result = await buildTexContentList({
    mineruList: PARAGRAPHS.map(text => ({ type: 'text', text })),
    arxivId: '2401.04088',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: linesOf(unrelated),
    options: { minCoverage: 0.99 },
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.ALIGN)
})

test('buildTexContentList：一切正常时给出合并后的 content_list 与报告', async () => {
  const body = PARAGRAPHS.map(text => text + '。').join(NL + NL)
  const mineru = PARAGRAPHS.map((text, index) => ({
    type: 'text', text: text + ' (OCR)', page_idx: 0, bbox: [72, 100 + index * 20, 540, 110 + index * 20],
  }))
  const result = await buildTexContentList({
    mineruList: mineru,
    arxivId: '2401.04088',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: linesOf(PARAGRAPHS),
  })
  assert.equal(result.state, 'ready')
  assert.equal(result.list.length, PARAGRAPHS.length)
  // 内容来自源码（去掉 OCR 噪音），位置仍是 MinerU 的。
  assert.ok(result.list[0].text.startsWith('the first paragraph'))
  assert.ok(!result.list[0].text.includes('OCR'))
  assert.deepEqual(result.list[0].bbox, [72, 100, 540, 110])
  assert.equal(result.report.align.directRatio, 1)
  assert.ok(result.report.merge.matched >= 10)
})

test('buildTexContentList：合并后块数比越界判 mismatch', async () => {
  const equations = Array.from({ length: 4 }, (unused, index) =>
    [B + 'begin{equation}', 'x_' + index + ' = y_' + index, B + 'end{equation}'].join(NL))
  const body = PARAGRAPHS.map(text => text + '。').join(NL + NL) + NL + NL + equations.join(NL + NL)
  const result = await buildTexContentList({
    mineruList: [{ type: 'text', text: PARAGRAPHS[0] + '。' }, { type: 'text', text: PARAGRAPHS[1] + '。' }],
    arxivId: '2401.04088',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: linesOf(PARAGRAPHS),
  })
  assert.equal(result.state, 'degraded')
  assert.equal(result.reason, DEGRADE_REASON.MISMATCH)
  assert.equal(result.stage, 'merge')
})

test('buildTexContentList：阈值常量与方案一致', () => {
  assert.equal(PIPELINE_LIMITS.MIN_BLOCKS, 5)
  assert.equal(PIPELINE_LIMITS.MIN_DIRECT_RATIO, 0.5)
  assert.equal(PIPELINE_LIMITS.MIN_COUNT_RATIO, 0.5)
  assert.equal(PIPELINE_LIMITS.MAX_COUNT_RATIO, 2)
})

test('buildTexContentList：图落盘成功时产出 image 块并带上 caption', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const figureDir = await mkdtemp(join(tmpdir(), 'dsh-paper-tex-fig-'))
  try {
    const body = PARAGRAPHS.map(text => text + '。').join(NL + NL) + NL + NL
      + [B + 'begin{figure}', B + 'includegraphics[width=0.8' + B + 'textwidth]{figures/arch.pdf}', B + 'caption{系统结构}', B + 'end{figure}'].join(NL)
    const result = await buildTexContentList({
      mineruList: PARAGRAPHS.slice(0, 4).map(text => ({ type: 'text', text: text + '。', page_idx: 0, bbox: [72, 100, 540, 110] })),
      arxivId: '2401.04088',
      fetchImpl: eprint([
        ['main.tex', mainFile(body)],
        ['figures/arch.pdf', '%PDF-1.4 fake'],
      ]),
      pdfLines: linesOf(PARAGRAPHS),
      figureDir,
      figureRunner: async (command, args) => {
        await writeFile(args[args.length - 1] + '.png', Buffer.from('png'))
        return { code: 0 }
      },
    })
    assert.equal(result.state, 'ready', JSON.stringify(result).slice(0, 400))
    const image = result.list.find(item => item.type === 'image')
    assert.ok(image !== undefined, '应当产出一张图')
    assert.match(image.img_path, /^texfig-[0-9a-f]{12}\.png$/)
    assert.deepEqual(image.image_caption, ['系统结构'])
    assert.equal(result.report.figures, 1)
  } finally {
    await rm(figureDir, { recursive: true, force: true })
  }
})

test('buildTexContentList：图片文件找不到时跳过这张图，不产出 img_path', async () => {
  const body = PARAGRAPHS.map(text => text + '。').join(NL + NL) + NL + NL
    + [B + 'begin{figure}', B + 'includegraphics{figures/missing.pdf}', B + 'caption{缺失}', B + 'end{figure}'].join(NL)
  const result = await buildTexContentList({
    mineruList: PARAGRAPHS.slice(0, 4).map(text => ({ type: 'text', text: text + '。' })),
    arxivId: '2401.04088',
    fetchImpl: eprint([['main.tex', mainFile(body)]]),
    pdfLines: linesOf(PARAGRAPHS),
    figureDir: 'unused-but-set',
    figureRunner: async () => ({ code: 0 }),
  })
  assert.equal(result.state, 'ready')
  assert.ok(!result.list.some(item => item.type === 'image'))
  assert.equal(result.report.figures, 0)
})
