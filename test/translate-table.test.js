// test/translate-table.test.js —— 表格正文进翻译管线（用户实测反馈：表格内容从不翻译）
//
// 修之前：载荷只取 `block.sourceText`，而表格块的 sourceText **只是 caption**，正文在 `html` 里。
// 于是表格既不会被翻译、还会被 pendingBlocksOf 当成空块跳过。
// 这一组钉四件事：载荷里有表、待译判定认得它、源哈希跟着表体变、译文结构/数值对不上就拒收。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { sameTableShape, tableToGfm } from '../lib/table-gfm.js'
import { buildBatchPrompt, parseBatchReply, pendingBlocksOf } from '../lib/translate-prompts.js'
import { sourceHashOf, translateDocument } from '../lib/translate.js'
import { hasTranslatableBlock, tableBodyOf, translatableTextOf } from '../lib/translatable-text.js'

const TABLE_HTML = '<table><tr><td>Model</td><td>Recall</td><td>Precision</td></tr><tr><td>Mem0</td><td>0.61</td><td>0.58</td></tr></table>'
const TABLE_GFM = '| Model | Recall | Precision |\n| --- | --- | --- |\n| Mem0 | 0.61 | 0.58 |'
const TABLE_ZH = '| 模型 | 召回率 | 精确率 |\n| --- | --- | --- |\n| Mem0 | 0.61 | 0.58 |'

const table = (id, sourceText = '', extra = {}) => ({ id, type: 'table', page: 2, sourceText, html: TABLE_HTML, ...extra })
const para = (id, text) => ({ id, type: 'para', page: 1, sourceText: text })

/** 模型回复的 JSON —— 解析器要的是 [{ id, zh }] 数组。 */
function reply(map) {
  return JSON.stringify(Object.entries(map).map(([id, zh]) => ({ id, zh })))
}

/** 一次 prepareCall 依次吐一条回复；记录调用次数。 */
function fakeLlm(texts) {
  let n = 0
  const state = { prepareCalls: 0 }
  state.llm = {
    async prepareCall(config) {
      state.prepareCalls += 1
      const text = texts[Math.min(n++, texts.length - 1)]
      return {
        config,
        inputModalities: ['text'],
        stream: () => (async function* () {
          yield { type: 'text-delta', index: 0, text }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      }
    },
  }
  return state
}

// ---------- 载荷口径 ----------

test('translatableTextOf：表格正文进载荷，caption 排在最前', () => {
  assert.equal(translatableTextOf(table('p2-t1', 'Table 1: Results')), 'Table 1: Results\n\n' + TABLE_GFM)
  // 没有 caption 的表格**也有**可翻译内容 —— 这正是以前被当成空块吞掉的那一类。
  assert.equal(translatableTextOf(table('p2-t1')), TABLE_GFM)
  assert.equal(hasTranslatableBlock(table('p2-t1')), true)
  // 段落照旧（折行内标签），代码块只翻 caption（代码里的标识符不该被翻译）。
  assert.equal(translatableTextOf(para('p1-p1', 'Lar<sub>g</sub>e')), 'Large')
  assert.equal(translatableTextOf({ id: 'c1', type: 'code', sourceText: '', html: 'x = 1' }), '', '代码正文不进翻译')
  assert.equal(translatableTextOf({ id: 'c1', type: 'code', sourceText: 'Listing 1', html: 'x = 1' }), 'Listing 1')
  // 转不出 GFM 时退回 caption：宁可只翻题注，也不给一张错列的表。
  assert.equal(translatableTextOf({ id: 't', type: 'table', sourceText: 'Table 2', html: '<div>坏表</div>' }), 'Table 2')
  assert.equal(translatableTextOf(null), '')
})

test('pendingBlocksOf：有表体没 caption 的表格是可译的，不再算空块', () => {
  const { translatable, empty } = pendingBlocksOf([table('t1'), para('p1', '正文'), { id: 't2', type: 'table', sourceText: '', html: '' }])
  assert.deepEqual(translatable, ['t1', 'p1'], '表格正文在 html 里，不能当空块')
  assert.deepEqual(empty, ['t2'], '连表体都没有才是空块')
})

test('buildBatchPrompt：user 里是 GFM 表格的每一行，system 里有表格规则', () => {
  const prompt = buildBatchPrompt({ blocks: [table('p2-t1', 'Table 1: Results')] })
  assert.ok(prompt.user.includes('[p2-t1] Table 1: Results'), 'caption 在块首')
  assert.ok(prompt.user.includes('| Model | Recall | Precision |'), '表头行要送出去')
  assert.ok(prompt.user.includes('| --- | --- | --- |'), '分隔行要送出去')
  assert.ok(prompt.user.includes('| Mem0 | 0.61 | 0.58 |'), '数据行要送出去')
  assert.ok(prompt.system.includes('必须原样返回成一张表'), '规则必须要求返回一张表')
  assert.ok(prompt.system.includes('不得增删行列'))
})

test('sourceHashOf：跟着表体变（caption 没变、表改了也要重译）', () => {
  const before = sourceHashOf(table('p2-t1', 'Table 1'))
  const same = sourceHashOf(table('p2-t1', 'Table 1'))
  const changed = sourceHashOf(table('p2-t1', 'Table 1', { html: TABLE_HTML.replace('0.61', '0.62') }))
  assert.equal(before, same, '同内容同哈希')
  assert.notEqual(before, changed, '表体变了，哈希必须变 —— 否则旧译文永远不会被刷新')
  assert.notEqual(before, sourceHashOf({ id: 'p2-t1', type: 'table', page: 2, sourceText: 'Table 1', html: '' }), '与只有 caption 的旧口径不同')
})

// ---------- lines 方言：多行译文接续 ----------

test('parseBatchReply 的 lines 方言：表格的后续行并进同一块译文', () => {
  const text = [
    '["p1-h1"] 引言',
    '["p2-t1"] | 模型 | 召回率 |',
    '| --- | --- |',
    '| Mem0 | 0.61 |',
    '["p3-p1"] 正文',
  ].join('\n')
  const parsed = parseBatchReply(text, ['p1-h1', 'p2-t1', 'p3-p1'])
  const tableEntry = parsed.translations.find(item => item.id === 'p2-t1')
  assert.equal(tableEntry.zh, '| 模型 | 召回率 |\n| --- | --- |\n| Mem0 | 0.61 |', '三行都要留下')
  assert.equal(parsed.translations.find(item => item.id === 'p3-p1').zh, '正文', '续行不能吃掉下一块')
})

// ---------- 整篇翻译：结构校验 ----------

test('表格译文形状与原文一致才入库', async () => {
  const blocks = [para('p1-p1', 'We study memory.'), table('p2-t1', 'Table 1: Results')]
  const good = fakeLlm([reply({ 'p1-p1': '我们研究记忆。', 'p2-t1': '表 1：结果\n\n' + TABLE_ZH })])
  const result = await translateDocument({ blocks }, { llm: good.llm, retries: 0, maxBlocksPerBatch: 10 })
  const entry = result.blocks.find(item => item.id === 'p2-t1')
  assert.equal(entry.status, 'ok', '结构一致就收下：' + (entry.error ?? ''))
  assert.ok(entry.zh.includes('| 模型 | 召回率 | 精确率 |'), '译文是翻过的表头')
  assert.ok(entry.zh.includes('| Mem0 | 0.61 | 0.58 |'), '数值原样保留')
  assert.equal(result.stats.translated, 2)
})

test('表格译文改了数值或吞了一行时必须拒收（保留原文，不让整批失败）', async () => {
  const blocks = [table('p2-t1', 'Table 1: Results')]
  const altered = fakeLlm([reply({ 'p2-t1': TABLE_ZH.replace('0.61', '0.91') })])
  const wrong = await translateDocument({ blocks }, { llm: altered.llm, retries: 0, maxBlocksPerBatch: 10 })
  const entry = wrong.blocks.find(item => item.id === 'p2-t1')
  assert.equal(entry.status, 'skipped', '结构对不上的表保留原文，整篇照常完成')
  assert.equal(entry.zh, '', '一个字节都不写')
  assert.match(entry.error ?? '', /表格结构与原文不一致/, '错误信息要指出是哪一类问题')
  assert.equal(wrong.stats.failed, 0, '降级后不再算 failed（否则整篇回到「需手动重试」）')
  assert.equal(wrong.stats.skipped, 1, '记 skipped')

  const dropped = fakeLlm([reply({ 'p2-t1': '| 模型 | 召回率 | 精确率 |\n| --- | --- | --- |' })])
  const short = await translateDocument({ blocks }, { llm: dropped.llm, retries: 0, maxBlocksPerBatch: 10 })
  assert.equal(short.blocks[0].status, 'skipped', '丢掉数据行的表同样不能收（保留原文）')
})


// ---------- 阅读器：译文列真的会画出这张表 ----------

test('阅读器把表格译文放进译文列（不是原文列）', async () => {
  const { createReactStub, loadClient } = await import('./helpers.mjs')
  const bundle = loadClient(createReactStub())
  const rows = bundle.client.readerRows([{ id: 'p2-t1', type: 'table', page: 2, sourceText: 'Table 1: Results', html: TABLE_HTML, zh: TABLE_ZH }], { render: true })
  const row = rows[0]
  assert.equal(row.kind, 'table')
  // 原文列来自 html 折成的 GFM（既有行为，不能被这次改动影响）。
  assert.equal(row.payload.markdownText, TABLE_GFM)
  // 译文列取的是 zh（GFM 表格），并且标成已翻译 —— 以前表格的 zh 永远是空的。
  assert.equal(row.zhText, TABLE_ZH)
  assert.equal(row.zhTranslated, true, '有 zh 就该按已翻译渲染')
  assert.equal(row.sourceText, 'Table 1: Results', '原文列仍是 caption')
})
test('表结构与原文一致但文字不同的译文照收（翻译本来就要改文字）', () => {
  const source = tableBodyOf(table('p2-t1'))
  assert.equal(sameTableShape(source, TABLE_ZH), true)
  assert.equal(sameTableShape(source, TABLE_GFM), true, '原样返回同样合格')
  assert.equal(sameTableShape(source, TABLE_ZH.replace('0.58', '')), false, '少一个数就不合格')
  assert.equal(sameTableShape(source, '<p>没有表</p>'), false)
})

test('单列表格是版面框：允许分段换行，只守数值', () => {
  // 实测来源：论文把整段案例塞进一个 <td>，解析出来是 N 行 1 格。译者分段是正常的，
  // 按多列表格逐行比对会判死（三次不过 → 整批失败 → 重试也过不去）。
  const source = '| Reach 24 using [0, 8, 1, 4] |\n| --- |\n| Threshold 20Hz |'
  assert.equal(sameTableShape(source, '用 0、8、1、4 凑 24'), false, '丢了阈值那个数仍然不收')
  assert.equal(sameTableShape(source, '用 0、8、1、4 凑 24\n\n阈值 20Hz'), true, '分段写同样合格')
  assert.equal(sameTableShape(source, '| 用 0 8 1 4 凑 24 |\n| --- |\n| 阈值 20Hz |'), true, '保留表格结构也合格')
  assert.equal(sameTableShape(source, '凑不出来'), false, '一个数都没有当然不收')
})
