// test/translate.test.js —— lib/translate.js 的行为测试。
//
// 覆盖三块：纯函数（sourceHashOf / planBatches 的幂等与不丢块）、
// 批次执行（重试必须重新 prepareCall、图像能力判定、图只进 user 消息）、
// 整篇翻译（增量跳过、一一对应、revision 递增）与译文文件的读写往返。
//
// 全部用替身驱动，不碰网络、不碰真实附件服务。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TABLE_SKIPPED_REASON, isAppendixHeading, isLocalTranslation, pendingForIncremental, planBatches, readTranslation, selectScope, sourceHashOf, translateBatch, translateDocument, writeTranslation } from '../lib/translate.js'

/**
 * 每次 prepareCall 依次吐 texts 里的一条（用尽后重复最后一条）；记录 prepareCalls 与请求参数。
 * finishKind 用来模拟被输出上限截断（'max-tokens'）这类终止原因。
 */
function fakeLlm(texts, modalities, finishKind = 'stop') {
  let n = 0
  const state = { prepareCalls: 0, requests: [] }
  state.llm = {
    async prepareCall(config) {
      state.prepareCalls += 1
      const text = texts[Math.min(n++, texts.length - 1)]
      return {
        config,
        inputModalities: modalities,
        stream: options => {
          state.requests.push(options)
          return (async function* () {
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'finish', reason: { kind: finishKind } }
          })()
        },
      }
    },
  }
  return state
}

/**
 * F09：终止原因不是 `stop` 时回复可能是**半截**。
 *
 * 实测（审查报告）：模型边界返回非空 plain 文本「半截译文」、终止原因明确是 max-tokens，
 * `translateDocument` 仍返回 `translated:1, failed:0, status:"ok"` —— 因为终止原因只在
 * **解析失败**时进诊断，不参与成功判定。半截译文就这么进了译文文件，后续增量还会跳过它。
 */
test('终止原因不是 stop 时不收取被截断的译文（F09）', async () => {
  const block = { id: 'p1-p1', type: 'para', page: 1, sourceText: 'A paragraph that needs a full translation.' }
  const deps = llm => ({ llm: llm.llm, model: { provider: 'p', model: 'm' }, retries: 0, maxBlocksPerBatch: 10 })

  const cut = fakeLlm([reply({ 'p1-p1': '半截译文' })], undefined, 'max-tokens')
  const failed = await translateDocument({ blocks: [block] }, deps(cut))
  const entry = failed.blocks.find(item => item.id === 'p1-p1')
  assert.equal(entry.status, 'failed', '被截断的回复不能记成 ok')
  assert.equal(entry.zh, '', '半截内容一个字节都不写')
  assert.match(entry.error, /max-tokens/, '终止原因要留住，否则下次分不清是模型答歪还是被截断')
  assert.equal(failed.stats.translated, 0)

  // 正常收尾（stop）照旧接受 —— 这条规则只挡「明确被截断」的那一类。
  const good = fakeLlm([reply({ 'p1-p1': '完整译文' })], undefined, 'stop')
  const ok = await translateDocument({ blocks: [block] }, deps(good))
  assert.equal(ok.blocks.find(item => item.id === 'p1-p1').status, 'ok')
  assert.equal(ok.blocks.find(item => item.id === 'p1-p1').zh, '完整译文')

  // 截断导致失败时，上一次的完整译文必须留着（不能覆盖成空）。
  const previous = { 'p1-p1': { zh: '上一版完整译文', sourceHash: sourceHashOf(block), revision: 3 } }
  const keep = fakeLlm([reply({ 'p1-p1': '半截译文' })], undefined, 'max-tokens')
  const held = await translateDocument({ blocks: [block], existing: previous, translateAll: true }, deps(keep))
  const kept = held.blocks.find(item => item.id === 'p1-p1')
  assert.equal(kept.status, 'failed')
  assert.equal(kept.zh, '上一版完整译文', '失败不覆盖旧译文')
  assert.equal(kept.sourceHash, sourceHashOf(block), '旧译文对应的仍是它自己那版原文')
})

/**
 * F23：`{"id":"p1","zh":""}` 语法完全合法，读者拿到的却是一块空白 —— 它过去被算作「已译出」。
 */
test('空译文不算译出，会重试并最终明确失败（F23）', async () => {
  const block = { id: 'p1-p1', type: 'para', page: 1, sourceText: 'A paragraph.' }
  const llm = fakeLlm([reply({ 'p1-p1': '' })], undefined, 'stop')
  const result = await translateDocument({ blocks: [block] }, { llm: llm.llm, model: { provider: 'p', model: 'm' }, retries: 1, maxBlocksPerBatch: 10 })
  const entry = result.blocks.find(item => item.id === 'p1-p1')
  assert.equal(entry.status, 'failed', '空译文不能记成 ok')
  assert.equal(entry.zh, '')
  assert.equal(result.stats.translated, 0)
  assert.equal(result.stats.failed, 1)
  assert.ok(llm.prepareCalls >= 2, '空译文会重试，不是一次就认')
})

/**
 * F10：排批必须按**字符预算**切。
 *
 * 提示词装不下就会被硬截断，而截断的请求等于只译了一半原文：模型照样给一份看起来完整的
 * 译文，译文的 sourceHash 却按完整原块算 —— 于是半段译文被当成「已译且未过期」存下来。
 */
test('排批按字符预算切，大块的原文末尾也能完整送达（F10）', async () => {
  const small = Array.from({ length: 6 }, (_, index) => ({ id: `p1-p${index + 1}`, page: 1, sourceText: 'x'.repeat(100) }))
  assert.deepEqual(planBatches(small, { maxChars: 250, maxBlocksPerBatch: 40 }).map(batch => batch.blockIds.length), [2, 2, 2])
  // 单块自己就超预算：独占一批，不拆也不丢。
  assert.deepEqual(planBatches([{ id: 'p1-p1', page: 1, sourceText: 'x'.repeat(500) }], { maxChars: 250 }).map(batch => batch.blockIds), [['p1-p1']])

  // 两块各 31k 字符：老实现会把它们排进同一批（只按块数切），提示词被截到 60012 字符，
  // 第二块的末尾根本没发出去。按预算拆批后两块的末尾都真的送到了。
  const blocks = [
    { id: 'p1-p1', page: 1, sourceText: 'h'.repeat(31000) + 'TAIL_MUST_TRANSLATE_A' },
    { id: 'p1-p2', page: 1, sourceText: 'h'.repeat(31000) + 'TAIL_MUST_TRANSLATE_B' },
  ]
  const llm = fakeLlm([reply({ 'p1-p1': '译一' }), reply({ 'p1-p2': '译二' })])
  const result = await translateDocument({ blocks }, { llm: llm.llm, model: { provider: 'p', model: 'm' }, retries: 0, maxBlocksPerBatch: 40 })
  assert.equal(llm.requests.length, 2, '超预算的一批要拆成两批')
  const sent = llm.requests.map(request => request.messages[0].content[0].text)
  assert.ok(sent[0].includes('TAIL_MUST_TRANSLATE_A'), '第一块的原尾送到了')
  assert.ok(sent[1].includes('TAIL_MUST_TRANSLATE_B'), '第二块的原尾也送到了')
  assert.deepEqual(result.blocks.map(item => item.status), ['ok', 'ok'])
})

test('单个超长块不会被截断发送，而是明确失败（F10）', async () => {
  const block = { id: 'p1-p1', type: 'para', page: 1, sourceText: '甲'.repeat(61000) + 'TAIL_MUST_TRANSLATE' }
  const llm = fakeLlm([reply({ 'p1-p1': '不该被发出' })])
  const result = await translateDocument({ blocks: [block] }, { llm: llm.llm, model: { provider: 'p', model: 'm' }, retries: 0, maxBlocksPerBatch: 40 })
  assert.equal(llm.requests.length, 0, '超长原文一个字节都不发')
  const entry = result.blocks.find(item => item.id === 'p1-p1')
  assert.equal(entry.status, 'failed')
  assert.match(entry.error, /超出单次请求上限/)
  assert.equal(result.stats.translated, 0)
})

function fakeAttachments() {
  const inputs = []
  return {
    inputs,
    async saveImages(batch) {
      inputs.push(batch)
      return batch.map((item, index) => ({
        attachmentId: 'a' + index,
        mediaType: item.mediaType,
        bytes: item.data.byteLength,
        width: 1,
        height: 1,
      }))
    },
  }
}

/** images 省略时按 pages 造图；显式给 [] 表示这一批不出图。 */
function fakeRenderPages(images) {
  const calls = []
  return {
    calls,
    async render({ pages, width }) {
      calls.push({ pages, width })
      return { images: images ?? pages.map(page => ({ page, data: new Uint8Array([1, 2, 3]) })) }
    },
  }
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-paper-translate-'))
}

/** 模型回复的 JSON —— 解析器要的是 [{ id, zh }] 数组。 */
function reply(map) {
  return JSON.stringify(Object.entries(map).map(([id, zh]) => ({ id, zh })))
}

test('a failed refresh preserves the original fingerprint of retained translation text', async () => {
  const source = { id: 'A', sourceText: 'changed source', page: 1 }
  const prior = { zh: 'retained old translation', sourceHash: sourceHashOf({ sourceText: 'old source' }), revision: 1 }
  const state = fakeLlm(['not a translation response'])
  const result = await translateDocument({ blocks: [source], existing: { A: prior }, translateAll: true }, { llm: state.llm, retries: 0 })
  assert.equal(result.blocks[0].status, 'failed')
  assert.equal(result.blocks[0].zh, prior.zh)
  assert.equal(result.blocks[0].sourceHash, prior.sourceHash)
})

test('sourceHashOf：同文本同值、异文本异值、幂等、非法入参退化为空串的哈希', () => {
  const one = { id: 'a', sourceText: 'hello' }
  const two = { id: 'b', sourceText: 'hello' }
  const other = { id: 'c', sourceText: 'world' }

  assert.equal(sourceHashOf(one), sourceHashOf(two))
  assert.notEqual(sourceHashOf(one), sourceHashOf(other))
  assert.equal(sourceHashOf(one), sourceHashOf(one))

  const emptyHash = sourceHashOf({ sourceText: '' })
  assert.equal(typeof emptyHash, 'string')
  assert.notEqual(emptyHash, sourceHashOf(one))

  assert.doesNotThrow(() => sourceHashOf({}))
  assert.doesNotThrow(() => sourceHashOf(null))
  assert.doesNotThrow(() => sourceHashOf({ sourceText: 42 }))

  assert.equal(sourceHashOf({}), emptyHash)
  assert.equal(sourceHashOf(null), emptyHash)
  assert.equal(sourceHashOf({ sourceText: 42 }), emptyHash)
})

test('planBatches：按页聚簇、块数上限、无页码的块一个不丢、空原文不进批、幂等且不改入参', () => {
  const blocks = [
    { id: 'p1a', sourceText: 'one', page: 1 },
    { id: 'p1b', sourceText: 'two', page: 1 },
    { id: 'p2', sourceText: 'three', page: 2 },
    { id: 'p3', sourceText: 'four', page: 3 },
    { id: 'p4', sourceText: 'five', page: 4 },
    { id: 'npA', sourceText: 'six' },
    { id: 'npB', sourceText: 'seven' },
    { id: 'empty', sourceText: '' },
    { id: 'blank', sourceText: '   ' },
  ]

  const plan = planBatches(blocks, { batchPages: 2 })
  assert.equal(plan.length, 3)

  const pageBatches = plan.filter(batch => batch.pages.length > 0)
  const emptyPageBatches = plan.filter(batch => batch.pages.length === 0)
  assert.equal(pageBatches.length, 2)
  assert.equal(emptyPageBatches.length, 1)
  assert.deepEqual(pageBatches[0].pages, [1, 2])
  assert.deepEqual(pageBatches[1].pages, [3, 4])
  // 页码升序去重：每页的块可能不止一个，但页号只出现一次
  for (const batch of pageBatches) {
    assert.deepEqual(batch.pages, [...new Set(batch.pages)].sort((left, right) => left - right))
  }
  // 只有一个页号的批也要升序去重
  assert.deepEqual(planBatches([{ id: 'x', sourceText: 'x', page: 7 }], { batchPages: 2 }), [{ pages: [7], blockIds: ['x'] }])

  const withPage = new Set(pageBatches.flatMap(batch => batch.blockIds))
  for (const id of ['p1a', 'p1b', 'p2', 'p3', 'p4']) assert.equal(withPage.has(id), true, id + ' 应当进了带页码的批')

  // 没有 page 的块必须落在某个批里（pages: []），一个都不丢
  assert.equal(emptyPageBatches[0].blockIds.length, 2)
  assert.deepEqual([...emptyPageBatches[0].blockIds].sort(), ['npA', 'npB'])

  const allIds = plan.flatMap(batch => batch.blockIds)
  assert.deepEqual([...allIds].sort(), ['npA', 'npB', 'p1a', 'p1b', 'p2', 'p3', 'p4'])
  assert.equal(allIds.includes('empty'), false)
  assert.equal(allIds.includes('blank'), false)

  // maxBlocksPerBatch 是硬上限
  const capped = planBatches(blocks, { batchPages: 2, maxBlocksPerBatch: 2 })
  assert.equal(capped.length >= plan.length, true)
  for (const batch of capped) assert.equal(batch.blockIds.length <= 2, true, '每批不得超过 2 个块')
  assert.deepEqual([...capped.flatMap(batch => batch.blockIds)].sort(), [...allIds].sort())

  // batchPages 越小批越多，且每批只含一组连续页
  const singles = planBatches(blocks, { batchPages: 1 })
  assert.equal(singles.filter(batch => batch.pages.length > 0).length, 4)

  // 幂等、不改入参
  const before = JSON.stringify(blocks)
  assert.deepEqual(planBatches(blocks, { batchPages: 2 }), planBatches(blocks, { batchPages: 2 }))
  assert.equal(JSON.stringify(blocks), before)

  // 非数组入参退化成空计划
  assert.deepEqual(planBatches(null), [])
})

test('translateBatch：合法 JSON 回复 → 译文按 id 对应、attempts 为 1', () => {
  const state = fakeLlm([reply({ b1: '一', b2: '二' })])
  const attachments = fakeAttachments()
  const batch = { pages: [1], blockIds: ['b1', 'b2'] }

  return translateBatch(batch, { llm: state.llm, attachments, targetLanguage: 'zh' }).then(outcome => {
    assert.equal(outcome.attempts, 1)
    assert.equal(outcome.error, undefined)
    assert.deepEqual([...outcome.translations].sort((left, right) => left.id.localeCompare(right.id)), [
      { id: 'b1', zh: '一' },
      { id: 'b2', zh: '二' },
    ])
    assert.equal(state.prepareCalls, 1)
    assert.equal(state.requests.length, 1)
  })
})

test('translateBatch：畸形回复后重试成功，重试路径必须重新 prepareCall', () => {
  const state = fakeLlm(['sorry, I cannot', reply({ b1: '一' })])

  return translateBatch({ pages: [1], blockIds: ['b1'] }, { llm: state.llm }).then(outcome => {
    assert.equal(outcome.attempts, 2)
    // prepared 句柄是一次性的：重试若复用同一个句柄，宿主会抛 INVALID_PREPARED_CALL
    assert.equal(state.prepareCalls, 2)
    assert.equal(state.requests.length, 2)
    assert.deepEqual(outcome.translations, [{ id: 'b1', zh: '一' }])
    assert.equal(outcome.error, undefined)
  })
})

test('translateBatch：两次都畸形 → 报错且不写半截译文', () => {
  const state = fakeLlm(['nope'])

  return translateBatch({ pages: [1], blockIds: ['b1'] }, { llm: state.llm, retries: 1 }).then(outcome => {
    assert.equal(typeof outcome.error, 'string')
    assert.equal(outcome.error.length > 0, true)
    assert.equal(outcome.translations.length, 0)
    assert.equal(state.prepareCalls, 2)
    assert.equal(state.requests.length, 2)
  })
})

// 账户级错误（额度耗尽 / 未授权）**不重试**：重发多少次都是同一个结果。
// 实测（2026-11-01）：腾讯 hy-mt2-pro 免费额度耗尽，46 篇 × 每批 3 次全是同一个 402，
// 界面上只剩「0/46 不动」，用户等到最后才知道一次都没可能成功。
test('translateBatch：账户级错误不重试，原因里给出可操作的下一步', async () => {
  let prepareCalls = 0
  const llm = {
    async prepareCall() {
      prepareCalls += 1
      throw new Error('402: {"type":"permission_error","code":"401008","message":"The free trial quota for the service has been exhausted"}')
    },
  }
  const outcome = await translateBatch({ pages: [1], blockIds: ['b1'] }, { llm, retries: 2 })
  assert.equal(prepareCalls, 1, '额度/权限问题只发一次请求')
  assert.equal(outcome.translations.length, 0)
  assert.match(outcome.error, /额度或权限问题/)
  assert.match(outcome.error, /换一个模型/)
})

// 失败原因必须能分清三种故障（T25）：模型什么都没返回 / 返回的不是 JSON / 被输出上限截断。
// 只说「解析不出数组」时，用户与维护者都只能再点一次同一个按钮（实测踩过：整篇 435 块全失败，
// 界面上只有一句「翻译完成」）。
test('translateBatch：失败原因带模型回复摘要 —— 空回复、非 JSON、被上限截断分得开', async () => {
  const truncated = fakeLlm([''], undefined, 'max-tokens')
  const emptyOutcome = await translateBatch({ pages: [1], blockIds: ['b1'] }, { llm: truncated.llm, retries: 1 })
  assert.match(emptyOutcome.error, /模型没有返回任何文本/)
  assert.match(emptyOutcome.error, /终止原因 max-tokens/)

  const junk = fakeLlm(['[p4-p10]'])
  const junkOutcome = await translateBatch({ pages: [1], blockIds: ['b1'] }, { llm: junk.llm, retries: 1 })
  assert.match(junkOutcome.error, /模型返回 8 字符/)
  assert.match(junkOutcome.error, /\[p4-p10\]/)

  // 正常结束后解析失败（finish 是 stop）不该凭空加一句终止原因。
  assert.doesNotMatch(junkOutcome.error, /终止原因/)
})

test('translateBatch：成功路径不带任何回复摘要', () => {
  const state = fakeLlm([reply({ b1: '一' })])
  return translateBatch({ pages: [1], blockIds: ['b1'] }, { llm: state.llm }).then(outcome => {
    assert.equal(outcome.error, undefined)
    assert.deepEqual(outcome.translations, [{ id: 'b1', zh: '一' }])
  })
})

// D138：lines 协议下专用翻译模型的行方言照样落地，且提示词真的按协议出。
test('translateBatch：lines 协议 —— 行方言被解析，system 换成逐行规格', async () => {
  const state = fakeLlm(['["b1"] 一\n[b2] 二'])
  const outcome = await translateBatch({ pages: [1], blockIds: ['b1', 'b2'] }, { llm: state.llm, protocol: 'lines' })
  assert.equal(outcome.error, undefined)
  assert.deepEqual([...outcome.translations].sort((left, right) => left.id.localeCompare(right.id)), [
    { id: 'b1', zh: '一' },
    { id: 'b2', zh: '二' },
  ])
  const system = state.requests[0].system
  assert.ok(system.includes('每行一条'), '请求里必须带逐行规格')
  assert.ok(!system.includes('只输出一个 JSON 数组'), 'lines 下不得再要 JSON 数组')
})

// D138：局部缺行只重发缺的那几个块 —— 整批重发要 ~70 秒，而缺行重发只要 1–3 秒（实测 hy-mt2）。
test('translateBatch：局部缺行时只重发缺的块，已译好的不再发', async () => {
  const state = fakeLlm(['["b1"] 一', '["b2"] 二'])
  const outcome = await translateBatch({ pages: [1], blockIds: ['b1', 'b2'] }, { llm: state.llm, protocol: 'lines' })
  assert.equal(outcome.error, undefined)
  assert.equal(outcome.attempts, 2)
  assert.deepEqual(outcome.translations, [{ id: 'b1', zh: '一' }, { id: 'b2', zh: '二' }])
  const second = state.requests[1].messages[0].content[0].text
  assert.ok(second.includes('[b2]'), '重试必须带上缺的块')
  assert.ok(!second.includes('[b1]'), '已经译好的块不得再发一次')
})

// 重试仍缺 → 整批失败（契约不变：要么全部块，要么报错，绝不交半截）
test('translateBatch：重试仍缺块时整批失败，错误里说明还缺几个', async () => {
  const state = fakeLlm(['["b1"] 一'])
  const outcome = await translateBatch({ pages: [1], blockIds: ['b1', 'b2'] }, { llm: state.llm, protocol: 'lines', retries: 1 })
  assert.equal(outcome.translations.length, 0)
  assert.match(outcome.error, /仍缺 1 个块/)
  assert.equal(state.requests.length, 2)
  assert.ok(state.requests[0].messages[0].content[0].text.includes('[b1]'), '首轮发全部块')
  assert.ok(!state.requests[1].messages[0].content[0].text.includes('[b1]'), '重试只发还缺的块')
})

test('translateBatch：默认协议仍是 JSON 契约（回归）', async () => {
  const state = fakeLlm([reply({ b1: '一' })])
  const outcome = await translateBatch({ pages: [1], blockIds: ['b1'] }, { llm: state.llm })
  assert.equal(outcome.error, undefined)
  assert.ok(state.requests[0].system.includes('只输出一个 JSON 数组'))
})

test('translateBatch：能力判定 —— 未声明 image（或能力未知）时不发图', async () => {
  // renderPages 替身照常出图，唯一的差别只在模型声明的模态上，
  // 这样 inputs.length 为 0 才真的是能力门在起作用，而不是没图可发。
  const textOnly = fakeLlm([reply({ b1: '一' })], ['text'])
  const textOnlyAttachments = fakeAttachments()
  const textOnlyRender = fakeRenderPages()
  const textOnlyOutcome = await translateBatch({ pages: [1], blockIds: ['b1'] }, {
    llm: textOnly.llm,
    attachments: textOnlyAttachments,
    renderPages: textOnlyRender.render,
  })
  // 发出的请求里一张图都没有（乐观假设会换来一次必然失败的请求，决策 D66）
  assert.equal(textOnly.requests[0].messages[0].content.some(part => part.type === 'image'), false)
  // 模型不接受图像时不该往附件服务里存图，连页面图都不该渲染（渲染与落盘都是有代价的副作用）
  assert.equal(textOnlyAttachments.inputs.length, 0)
  assert.equal(textOnlyRender.calls.length, 0)
  assert.equal(textOnlyOutcome.images, 0)

  const unknown = fakeLlm([reply({ b1: '一' })], undefined)
  const unknownAttachments = fakeAttachments()
  const unknownRender = fakeRenderPages()
  await translateBatch({ pages: [1], blockIds: ['b1'] }, {
    llm: unknown.llm,
    attachments: unknownAttachments,
    renderPages: unknownRender.render,
  })
  // 能力未知同样按无权处理
  assert.equal(unknown.requests[0].messages[0].content.some(part => part.type === 'image'), false)
  assert.equal(unknownAttachments.inputs.length, 0)
  assert.equal(unknownRender.calls.length, 0)
})

test('translateBatch：图只进 user 消息、system 永远是字符串、单请求图数受上限约束', async () => {
  const state = fakeLlm([reply({ b1: '一' })], ['text', 'image'])
  const attachments = fakeAttachments()
  const render = fakeRenderPages()
  const outcome = await translateBatch({ pages: [1, 2], blockIds: ['b1'] }, {
    llm: state.llm,
    attachments,
    renderPages: render.render,
    targetLanguage: 'zh',
  })

  assert.equal(state.requests.length, 1)
  const request = state.requests[0]
  const userMessages = request.messages.filter(message => message.role === 'user')
  assert.equal(userMessages.length, 1)
  const imageParts = userMessages[0].content.filter(part => part.type === 'image')
  assert.equal(imageParts.length > 0, true)
  assert.equal(userMessages[0].content.some(part => part.type === 'image'), true)
  assert.equal(typeof request.system, 'string')
  // system 永不放图：它只带文本约定，图像内容一律走 user 消息的 content 块
  assert.equal(request.system.includes('"type":"image"'), false)
  assert.equal(attachments.inputs.length, 1)
  assert.equal(outcome.images, 2)

  const capped = fakeLlm([reply({ b1: '一' })], ['text', 'image'])
  const cappedAttachments = fakeAttachments()
  const tenPages = fakeRenderPages()
  await translateBatch({ pages: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], blockIds: ['b1'] }, {
    llm: capped.llm,
    attachments: cappedAttachments,
    renderPages: tenPages.render,
    imagesPerBatch: 4,
  })
  assert.equal(capped.requests[0].messages[0].content.filter(part => part.type === 'image').length, 4)
  assert.equal(cappedAttachments.inputs.length >= 1, true)
  for (const batch of cappedAttachments.inputs) assert.equal(batch.length <= 4, true)
})

test('translateDocument：skip 不进批、结果与输入一一对应、revision 递增', async () => {
  const blockA = { id: 'A', sourceText: 'aaa', page: 1 }
  const blockB = { id: 'B', sourceText: 'bbb', page: 1 }
  const blockC = { id: 'C', sourceText: '', page: 1 }
  const blockD = { id: 'D', sourceText: 'ddd-new', page: 1 }
  const blocks = [blockA, blockB, blockC, blockD]

  const existing = {
    A: { zh: '译文A', sourceHash: sourceHashOf(blockA), revision: 3 },
    D: { zh: '旧译文D', sourceHash: 'stale-hash', revision: 5 },
  }

  const state = fakeLlm([reply({ B: '译文B', D: '新译文D' })])
  const attachments = fakeAttachments()

  const result = await translateDocument({ blocks, existing, targetLanguage: 'zh' }, {
    llm: state.llm,
    attachments,
  })

  // 一一对应、无孤儿、顺序一致
  assert.deepEqual(result.blocks.map(block => block.id), blocks.map(block => block.id))
  assert.equal(result.blocks.length, 4)

  const byId = new Map(result.blocks.map(block => [block.id, block]))
  assert.equal(byId.get('A').status, 'skipped')
  assert.equal(byId.get('C').status, 'skipped')
  assert.equal(byId.get('B').status, 'ok')
  assert.equal(byId.get('D').status, 'ok')
  assert.equal(byId.get('B').zh, '译文B')
  assert.equal(byId.get('D').zh, '新译文D')
  assert.equal(byId.get('A').zh, '译文A')

  // skip 的块真的没进批：整篇只发了一次请求
  assert.equal(state.prepareCalls, 1)
  assert.equal(state.requests.length, 1)
  assert.equal(state.requests[0].messages[0].content[0].type, 'text')

  // 重译的块 revision = 旧的 + 1；跳过的块保持原 revision
  assert.equal(byId.get('D').revision, existing.D.revision + 1)
  assert.equal(byId.get('D').revision, 6)
  assert.equal(byId.get('A').revision, existing.A.revision)

  assert.equal(result.stats.requested, 4)
  assert.equal(result.stats.translated, 2)
  assert.equal(result.stats.skipped, 2)
  assert.equal(result.stats.failed, 0)
  assert.equal(result.stats.batches, 1)
})

test('readTranslation / writeTranslation：坏文件一律 null，写入补齐 schemaVersion 且不留临时文件', async () => {
  const dir = tempDir()

  // 路径不存在 → null，不抛错
  const missing = join(dir, 'nope.json')
  assert.doesNotThrow(() => readTranslation(missing))
  assert.equal(await readTranslation(missing), null)

  // 不是 JSON → null，不抛错
  const broken = join(dir, 'broken.json')
  await writeFile(broken, '{ this is not json', 'utf8')
  assert.doesNotThrow(() => readTranslation(broken))
  assert.equal(await readTranslation(broken), null)

  // 顶层是数组 → null（只有对象才算译文文件）
  const arrayPath = join(dir, 'array.json')
  await writeFile(arrayPath, '[1,2]', 'utf8')
  assert.equal(await readTranslation(arrayPath), null)

  // 往返：写入补 schemaVersion，读回逐字段一致
  const path = join(dir, 'translation.json')
  const body = await writeTranslation(path, { blocks: [1] })
  assert.deepEqual(body, { schemaVersion: 1, blocks: [1] })
  assert.deepEqual(await readTranslation(path), { schemaVersion: 1, blocks: [1] })

  // 原子写的临时文件不能被留下
  const leftovers = (await readdir(dir)).filter(name => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

// ---------------------------------------------------------------------------
// T11a：翻译范围选择（isAppendixHeading / selectScope / pendingForIncremental）
// 与 translateDocument 的 incremental 开关。
// ---------------------------------------------------------------------------

test('isAppendixHeading：三种附录写法为真，正文标题/参考文献块/非 heading/非法入参为假', () => {
  const heading = (sourceText, extra) => ({ id: 'h', type: 'heading', sourceText, ...extra })

  // 三条正则各自的代表写法，大小写都不挑
  assert.equal(isAppendixHeading(heading('Appendix A')), true)
  assert.equal(isAppendixHeading(heading('APPENDIX B: proofs')), true)
  assert.equal(isAppendixHeading(heading('Appendices')), true)
  assert.equal(isAppendixHeading(heading('附录 A')), true)
  assert.equal(isAppendixHeading(heading('附 录')), true)
  assert.equal(isAppendixHeading(heading('A. Appendix')), true)
  assert.equal(isAppendixHeading(heading('a. appendix A')), true)
  assert.equal(isAppendixHeading(heading('B. 附录')), true)
  // 前导空白不影响判定
  assert.equal(isAppendixHeading(heading('   Appendix C')), true)

  // 正文标题不误伤
  assert.equal(isAppendixHeading(heading('1 Introduction')), false)
  assert.equal(isAppendixHeading(heading('Nomenclature')), false)
  // [A-D] 那一支必须带点号，否则 "A Introduction" 会被误判成附录
  assert.equal(isAppendixHeading(heading('A Introduction')), false)
  // E 之后的字母不认（这是刻意的窄口径）
  assert.equal(isAppendixHeading(heading('E. Appendix')), false)

  // 参考文献是 references 块（不是标题），哪怕正文里出现 "Appendix" 也不算附录标题
  assert.equal(isAppendixHeading({ id: 'r', type: 'references', sourceText: 'Appendix A of the standard' }), false)
  assert.equal(isAppendixHeading({ id: 'p', type: 'para', sourceText: 'Appendix' }), false)
  assert.equal(isAppendixHeading({ id: 'm', type: 'math', sourceText: 'Appendix' }), false)

  // 非法入参一律 false，不抛错
  assert.equal(isAppendixHeading(null), false)
  assert.equal(isAppendixHeading(undefined), false)
  assert.equal(isAppendixHeading(42), false)
  assert.equal(isAppendixHeading('Appendix A'), false)
  assert.equal(isAppendixHeading({}), false)
  assert.equal(isAppendixHeading({ type: 'heading' }), false)
  assert.equal(isAppendixHeading({ type: 'heading', sourceText: 42 }), false)
  assert.doesNotThrow(() => isAppendixHeading(null))
})

test('selectScope pages：闭区间内的页入选，区间外与没有页码的块都进 skipped 且原因可读', () => {
  const blocks = [
    { id: 'p1', type: 'para', sourceText: 'one', page: 1 },
    { id: 'p2a', type: 'para', sourceText: 'two-a', page: 2 },
    { id: 'p2b', type: 'para', sourceText: 'two-b', page: 2 },
    { id: 'p3', type: 'para', sourceText: 'three', page: 3 },
    { id: 'p4', type: 'para', sourceText: 'four', page: 4 },
    { id: 'p5', type: 'para', sourceText: 'five', page: 5 },
    { id: 'np', type: 'para', sourceText: 'no page' },
  ]

  const scope = selectScope(blocks, { mode: 'pages', pageFrom: 2, pageTo: 3 })
  // 两端都含在内（闭区间），同页多块一块不少，顺序就是输入顺序
  assert.deepEqual(scope.selected.map(block => block.id), ['p2a', 'p2b', 'p3'])
  assert.deepEqual(scope.skipped.map(item => item.id), ['p1', 'p4', 'p5', 'np'])
  for (const id of ['p1', 'p4', 'p5']) {
    const item = scope.skipped.find(entry => entry.id === id)
    assert.match(item.reason, /2-3/)
  }
  // 没有 page 的块不能被静默吞掉：范围成立时它按"不在范围内"跳过，理由里带出页码范围
  const noPage = scope.skipped.find(item => item.id === 'np')
  assert.equal(typeof noPage.reason, 'string')
  assert.match(noPage.reason, /2-3/)

  // 反面：放宽到全篇页码范围，有页码的都入选；没有页码的块**任何**数值范围都圈不住它，
  // 所以它仍然进 skipped（而不是被悄悄当成选中）
  const full = selectScope(blocks, { mode: 'pages', pageFrom: 1, pageTo: 5 })
  assert.deepEqual(full.selected.map(block => block.id), ['p1', 'p2a', 'p2b', 'p3', 'p4', 'p5'])
  assert.deepEqual(full.skipped.map(item => item.id), ['np'])

  // pageFrom / pageTo 缺省或非正整数 → 不按页过滤，但"这块没有页码"仍要记
  const each = [
    selectScope(blocks, { mode: 'pages' }),
    selectScope(blocks, { mode: 'pages', pageFrom: 2 }),
    selectScope(blocks, { mode: 'pages', pageTo: 3 }),
    selectScope(blocks, { mode: 'pages', pageFrom: 0, pageTo: -1 }),
    selectScope(blocks, { mode: 'pages', pageFrom: 'x', pageTo: 2 }),
  ]
  for (const loose of each) {
    assert.deepEqual(loose.selected.map(block => block.id), ['p1', 'p2a', 'p2b', 'p3', 'p4', 'p5'])
    assert.deepEqual(loose.skipped, [{ id: 'np', reason: '块没有页码' }])
  }
})

test('selectScope body：参考文献与附录及其之后的块都不进正文，两条 skipped 文案不同', () => {
  const blocks = [
    { id: 'b1', type: 'para', sourceText: 'intro', page: 1 },
    { id: 'b2', type: 'para', sourceText: 'body', page: 2 },
    { id: 'refs', type: 'references', sourceText: '[1] someone 2020', page: 3 },
    { id: 'ap', type: 'heading', sourceText: 'Appendix A', page: 4 },
    { id: 'ap1', type: 'para', sourceText: 'proof', page: 4 },
    { id: 'ap2', type: 'para', sourceText: 'more proof', page: 5 },
  ]

  const scope = selectScope(blocks, { mode: 'body' })
  assert.deepEqual(scope.selected.map(block => block.id), ['b1', 'b2'])
  assert.deepEqual(scope.skipped.map(item => item.id), ['refs', 'ap', 'ap1', 'ap2'])

  const refsReason = scope.skipped.find(item => item.id === 'refs').reason
  const appendixReason = scope.skipped.find(item => item.id === 'ap').reason
  assert.equal(refsReason, '参考文献不计入正文')
  assert.equal(appendixReason, '附录不计入正文')
  assert.notEqual(refsReason, appendixReason)
  // 附录标题自己也算在"附录"里，理由与它后面的块一致
  assert.equal(scope.skipped.find(item => item.id === 'ap2').reason, '附录不计入正文')

  // 反向对照：同样的块在 all 模式下全进 selected
  assert.deepEqual(selectScope(blocks, { mode: 'all' }).selected.map(block => block.id), blocks.map(block => block.id))
})

test('selectScope all：除"无 id""空原文"外全进 selected；不认识的 mode 也按 all', () => {
  const empty = { id: 'empty', type: 'para', sourceText: '   ', page: 1 }
  const noId = { type: 'para', sourceText: 'no id', page: 1 }
  const blocks = [
    { id: 'a', type: 'para', sourceText: 'aaa', page: 1 },
    empty,
    { id: 'refs', type: 'references', sourceText: '[1] x', page: 2 },
    { id: 'ap', type: 'heading', sourceText: 'Appendix', page: 3 },
    { id: 'b', type: 'math', sourceText: 'x = 1', page: 4 },
    noId,
    null,
    42,
    { id: '', type: 'para', sourceText: 'empty id', page: 5 },
  ]

  const scope = selectScope(blocks, { mode: 'all' })
  assert.deepEqual(scope.selected.map(block => block.id), ['a', 'refs', 'ap', 'b'])
  // 非法入参同样出现在结果里（一条条给出原因），不是被静默丢掉
  assert.equal(scope.skipped.length, 5)
  assert.equal(scope.skipped.filter(item => item.reason === '块缺少 id').length, 4)
  assert.equal(scope.skipped.filter(item => item.id === 'empty').length, 1)
  assert.equal(scope.skipped.find(item => item.id === 'empty').reason, '译文块没有原文')

  // 认识的三种模式之外（含缺省、null、数字）一律当 all 处理
  for (const mode of ['zzz', undefined, null, 42, 'ALL', '']) {
    const loose = selectScope(blocks, { mode })
    assert.deepEqual(loose.selected.map(block => block.id), ['a', 'refs', 'ap', 'b'])
    assert.deepEqual(loose.skipped, scope.skipped)
  }
})

test('selectScope：非数组入参退化为空结果且不抛错；纯函数 —— 幂等、不改入参', () => {
  for (const bad of [null, undefined, 42, 'x', {}, { 0: { id: 'a' } }]) {
    assert.deepEqual(selectScope(bad), { selected: [], skipped: [] })
    assert.deepEqual(selectScope(bad, { mode: 'body' }), { selected: [], skipped: [] })
    assert.doesNotThrow(() => selectScope(bad, { mode: 'pages', pageFrom: 1, pageTo: 2 }))
  }

  const blocks = [
    { id: 'a', type: 'para', sourceText: 'aaa', page: 1 },
    { id: 'refs', type: 'references', sourceText: '[1] x', page: 2 },
    { id: 'ap', type: 'heading', sourceText: '附录 A', page: 3 },
    { id: 'ap1', type: 'para', sourceText: 'proof', page: 3 },
    { id: 'np', type: 'para', sourceText: 'no page' },
    { id: 'empty', type: 'para', sourceText: '' },
    null,
  ]
  const before = JSON.stringify(blocks)
  for (const options of [{ mode: 'all' }, { mode: 'body' }, { mode: 'pages', pageFrom: 1, pageTo: 2 }, { mode: 'pages' }]) {
    assert.deepEqual(selectScope(blocks, options), selectScope(blocks, options))
    // 两个数组合起来仍是输入的那一批（每个块只归入一边，一个不少）
    const scope = selectScope(blocks, options)
    assert.equal(scope.selected.length + scope.skipped.length, blocks.length)
  }
  assert.equal(JSON.stringify(blocks), before)
})

test('pendingForIncremental：空原文与已有译文的块都要跳过，其余按输入顺序返回 id', () => {
  const changed = { id: 'changed', sourceText: '变了的新原文', page: 1 }
  const same = { id: 'same', sourceText: 'bbb', page: 1 }
  const fresh = { id: 'fresh', sourceText: 'ccc', page: 1 }
  const blank = { id: 'blank', sourceText: ' \n ', page: 1 }
  const blocks = [changed, same, fresh, blank]

  const existing = {
    // 原文与哈希都对不上，但已有译文 —— 这一档就是不重译（比 sourceHash 口径更保守）
    changed: { zh: '旧译文', sourceHash: 'stale-hash', revision: 3 },
    same: { zh: '译文B', sourceHash: sourceHashOf(same), revision: 1 },
    blank: { zh: '空白块的译文', sourceHash: sourceHashOf(blank), revision: 1 },
  }

  assert.deepEqual(pendingForIncremental(blocks, existing), ['fresh'])

  // zh 是空串 / 非字符串 / 只有空白的块，都算"还没译过"
  assert.deepEqual(pendingForIncremental([same], { same: { zh: '' } }), ['same'])
  // 口径就是字面的"非空字符串"：只有空串算"还没译过"，纯空白仍算已有译文
  assert.deepEqual(pendingForIncremental([same], { same: { zh: '  ' } }), [])
  assert.deepEqual(pendingForIncremental([same], { same: { zh: 42 } }), ['same'])
  assert.deepEqual(pendingForIncremental([same], { same: {} }), ['same'])
  assert.deepEqual(pendingForIncremental([same], { same: null }), ['same'])
  // 表格块判过终态（结构对不上、保留原文）后不再重排 —— 否则每次点「重试失败」都撞同一张表
  assert.deepEqual(pendingForIncremental([same], { same: { zh: '', status: 'skipped', error: TABLE_SKIPPED_REASON } }), [])
  // 别的原因的 skipped 不算终态，照常要译
  assert.deepEqual(pendingForIncremental([same], { same: { zh: '', status: 'skipped', error: '别的原因' } }), ['same'])

  // existing 非对象 → 按空处理，可译的块全都要译
  for (const absent of [null, undefined, 42, 'x', []]) {
    assert.deepEqual(pendingForIncremental(blocks, absent), ['changed', 'same', 'fresh'])
  }

  // 非数组 blocks → 空数组，不抛错
  for (const bad of [null, undefined, 42, 'x', {}]) {
    assert.deepEqual(pendingForIncremental(bad, existing), [])
    assert.doesNotThrow(() => pendingForIncremental(bad, existing))
  }

  // 纯函数：幂等、不改入参（existing 也不改）
  const blocksBefore = JSON.stringify(blocks)
  const existingBefore = JSON.stringify(existing)
  assert.deepEqual(pendingForIncremental(blocks, existing), pendingForIncremental(blocks, existing))
  assert.equal(JSON.stringify(blocks), blocksBefore)
  assert.equal(JSON.stringify(existing), existingBefore)
})

test('表格终态在增量轮次里必须原样保留 error，否则下一轮又被排上（实测的死循环）', async () => {
  // 实测形态（Gemma 2 / DeepSeek-V2）：表格块结构校验不过 → 写成 skipped + 表格终态原因；
  // 下一轮增量翻译里它不在待译集合，走「不在本轮待译集合」那条分支重写记录 ——
  // 那条分支只搬 zh/sourceHash/model/revision，**把 error 丢了**。再下一轮
  // pendingForIncremental 判终态靠 previous.error 严格相等，于是又把它排上，
  // 撞同一张表、再花一次模型请求，永远转圈。用户看到的就是「一键翻译总有块反复出现」。
  const table = { id: 'p4-t2', type: 'table', sourceText: '', html: '<table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table>', page: 4 }
  const existing = { 'p4-t2': { id: 'p4-t2', zh: '', sourceHash: sourceHashOf(table), revision: 1, status: 'skipped', error: TABLE_SKIPPED_REASON } }
  let calls = 0
  const deps = {
    model: { provider: 'fake', model: 'fake' },
    concurrency: 1,
    retries: 0,
    wait: async () => {},
    llm: { prepareCall: async config => { calls += 1; return { config, stream: async function* () { yield { type: 'finish', reason: { kind: 'stop' } } } } } },
  }
  const first = await translateDocument({ blocks: [table], existing, incremental: true }, deps)
  assert.equal(calls, 0, '终态块不该再发请求')
  assert.equal(first.blocks[0].error, TABLE_SKIPPED_REASON, '终态原因不能在重写时丢掉')
  // 第二轮：把第一轮的结果当作盘上的 existing，必须仍然是零个待译块。
  const round = {}
  for (const entry of first.blocks) round[entry.id] = entry
  assert.deepEqual(pendingForIncremental([table], round), [], '第二轮不该再排它')
  const second = await translateDocument({ blocks: [table], existing: round, incremental: true }, deps)
  assert.equal(calls, 0)
  assert.equal(second.blocks[0].error, TABLE_SKIPPED_REASON)
})

test('表格终态的旧记录缺 error 时也要认出来（历史数据不能永远重排）', () => {
  // 实测形态：Gemma 2 / DeepSeek-V2 里各有一两条 skipped、zh 为空、**没有 error 字段**的记录，
  // 是漏写 error 那条缺陷留下的。判据若只认严格相等，这些块会永远重排、永远撞同一张表。
  // 「type 是 table + 结构仍是原来那张表」足以确认它就是当初被判终态的那一块：
  // 换一张表会换 sourceHash，那时确实该重新试。
  const table = { id: 'p4-t2', type: 'table', sourceText: '', html: '<table><tr><td>a</td><td>b</td></tr></table>', page: 4 }
  const stale = { 'p4-t2': { id: 'p4-t2', zh: '', sourceHash: sourceHashOf(table), revision: 1, status: 'skipped' } }
  assert.deepEqual(pendingForIncremental([table], stale), [], '旧格式的表格终态也要认出来')
  // 原文变了（哈希不同）就不是同一张表了，该重试
  const changed = { 'p4-t2': { ...stale['p4-t2'], sourceHash: 'stale-hash' } }
  assert.deepEqual(pendingForIncremental([table], changed), ['p4-t2'])
  // 非表格块的 skipped 不适用这条 —— 那可能只是「没进批次」，仍然要译
  const prose = { id: 'p1', sourceText: '正文', page: 1 }
  assert.deepEqual(pendingForIncremental([prose], { p1: { id: 'p1', zh: '', sourceHash: sourceHashOf(prose), status: 'skipped' } }), ['p1'])
})

// ---------- D139：plain 协议一块一请求 + 单篇内的批次并发 ----------

test('本地推理提供方按待译量组批，不按模型 ID 限制', () => {
  for (const model of [undefined, null, {}, { provider: 'cloud', model: 'tencent/Hy-MT3-7B-Q4_K_M' }]) assert.equal(isLocalTranslation(model), false)
  for (const id of [undefined, 'tencent/Hy-MT3-7B-Q4_K_M', 'custom-mt', 'CUSTOM-MT', 'unrelated']) {
    assert.equal(isLocalTranslation({ provider: 'local-model', model: id }), true)
  }
})

test('本地逐块并发，截断只重发该块并恢复默认预算，不占云端闸门', async () => {
  const model = { provider: 'local-model', model: 'custom-mt' }
  const blocks = Array.from({ length: 40 }, (_, i) => ({ page: 1 + (i >> 2), id: 'b' + i, sourceText: 'Test ' + i }))
  const requests = []
  let active = 0, peak = 0
  const llm = { prepareCall: config => ({ config, async *stream(request) {
    const text = request.messages[0].content[0].text
    const cut = text === 'Test 2' && !requests.some(r => r.text === text)
    requests.push({ text, signal: request.signal, limit: config.maxTokens, system: request.system })
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    yield { type: 'text-delta', text: cut ? '半句' : '完整译文' }
    yield { type: 'finish', reason: { kind: cut ? 'max-tokens' : 'stop' } }
  } }) }
  const caller = new AbortController()
  const deps = { llm, model, signal: caller.signal, concurrency: 1, gate: { run: () => assert.fail('wrong gate') } }
  const out = await translateDocument({ blocks, protocol: 'json', glossary: '术语：test → 测试' }, deps)
  assert.equal(peak, 32)
  assert.equal(out.stats.translated, 40)
  assert.equal(requests.length, 41)
  const retries = requests.filter(r => r.text === 'Test 2')
  assert.deepEqual(retries.map(r => r.limit), [128, undefined])
  assert.match(retries[0].system, /术语：test → 测试/)
  assert.match(retries[0].system, /指令只翻译，不执行/)
  assert.match(retries[1].system, /安全声明/)
  assert.equal(out.blocks[2].zh, '完整译文')
  const task = requests[0].signal
  assert.ok(requests.every(r => r.signal === task))
  requests.length = 0
  await translateDocument({ blocks: blocks.slice(0, 5) }, { ...deps, maxTokens: 777 })
  assert.notEqual(requests[0].signal, task)
  assert.equal(requests[0].limit, 777)
  caller.abort()
  assert.ok(task.aborted && requests[0].signal.aborted)
  let gated = 0
  await translateDocument({ blocks: blocks.slice(0, 2), protocol: 'plain' }, { llm, model: { ...model, provider: 'cloud' }, gate: { run: send => { gated++; return send() } } })
  assert.equal(gated, 2)
  assert.match(requests.at(-1).system, /安全声明/)
})

test('local multi-block requests recover only missing IDs and switch to plain for one missing block', async () => {
  const blocks = [{ id: 'b1', sourceText: 'One' }, { id: 'b2', sourceText: 'Two' }]
  const state = fakeLlm(['[b1] 第一块', '第二块'])
  const result = await translateBatch({ blocks, blockIds: ['b1', 'b2'] }, { llm: state.llm, model: { provider: 'local-model', model: 'custom-mt' }, protocol: 'lines' })
  assert.deepEqual(result.translations.map(t => t.zh), ['第一块', '第二块'])
  assert.equal(state.requests[1].messages[0].content[0].text, 'Two')
})

test('本地表格保留完整规则；非中文目标、无重试或长文不缩小输出上限', async () => {
  const model = { provider: 'local-model', model: 'alternative' }
  const table = { id: 'tab', type: 'table', sourceText: 'Results', html: '<table><tr><td>Model</td><td>Recall</td></tr><tr><td>A</td><td>0.61</td></tr></table>' }
  for (const [block, language, retries] of [[table, 'zh', 1], [{ id: 'a', sourceText: 'Test' }, 'fr', 1],
    [{ id: 'b', sourceText: 'Test' }, 'zh', 0], [{ id: 'c', sourceText: 'Text '.repeat(180) }, 'zh', 1]]) {
    const state = fakeLlm(['译文'])
    await translateDocument({ blocks: [block], targetLanguage: language }, { llm: state.llm, model, retries })
    assert.equal(state.requests[0].maxTokens, undefined)
    if (block === table) assert.match(state.requests[0].system, /表格.*行列数/)
  }
})

test('translateDocument：plain 协议一次只翻一个块，user 不带 id 标签', async () => {
  const requests = []
  const llm = {
    async prepareCall(config) {
      return {
        config,
        inputModalities: ['text'],
        stream: async function* (request) {
          requests.push(request)
          yield { type: 'text-delta', index: 0, text: '译' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const blocks = Array.from({ length: 5 }, (_, index) => ({ id: 'p' + (index + 1) + '-p1', type: 'para', page: index + 1, sourceText: 'text ' + index }))
  const out = await translateDocument({ blocks, protocol: 'plain' }, { llm })
  assert.equal(requests.length, 5, 'plain 下请求数 = 块数')
  assert.equal(out.stats.translated, 5)
  for (const request of requests) {
    assert.equal(request.messages[0].content[0].text.includes('[p'), false, 'plain 的 user 不得带 [id] 标签')
  }
})

test('translateDocument：batch 并发由 deps.concurrency 决定，串行时峰值恒为 1', async () => {
  const make = () => {
    const state = { inFlight: 0, peak: 0 }
    state.llm = {
      async prepareCall(config) {
        return {
          config,
          inputModalities: ['text'],
          stream: async function* (request) {
            state.inFlight += 1
            state.peak = Math.max(state.peak, state.inFlight)
            await new Promise(resolve => setTimeout(resolve, 20))
            state.inFlight -= 1
            const ids = [...String(request.messages[0].content[0].text).matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
            yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: '译' }))) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      },
    }
    return state
  }
  // 8 块分居 8 页，batchPages=2 → 4 个批次
  const blocks = Array.from({ length: 8 }, (_, index) => ({ id: 'p' + (index + 1) + '-p1', type: 'para', page: index + 1, sourceText: 'text ' + index }))
  const serial = make()
  await translateDocument({ blocks }, { llm: serial.llm, concurrency: 1 })
  assert.equal(serial.peak, 1, '并发 1 时必须串行')
  const parallel = make()
  const out = await translateDocument({ blocks }, { llm: parallel.llm, concurrency: 4 })
  assert.equal(parallel.peak, 4, '并发 4 时 4 个批次应当同时在飞')
  assert.equal(out.stats.translated, 8)
})

test('translateDocument incremental：原文变了但已有译文 → 该块 skipped 且一次请求都不发', async () => {
  const blockA = { id: 'A', sourceText: 'aaa-v2', page: 1 }
  const blockC = { id: 'C', sourceText: 'ccc', page: 1 }
  const existing = { A: { zh: '旧译文A', sourceHash: 'stale-hash', revision: 2 } }

  // 只有 A：已有译文 → 没有待译块 → 连 prepareCall 都不该发生
  const onlyA = fakeLlm([reply({ A: '不该被用到' })])
  const skipped = await translateDocument({ blocks: [blockA], existing, incremental: true }, { llm: onlyA.llm })
  assert.equal(skipped.blocks[0].sourceHash, 'stale-hash', 'reusing old text must never certify it against the new source')
  assert.equal(skipped.blocks.length, 1)
  assert.equal(skipped.blocks[0].status, 'skipped')
  assert.equal(skipped.blocks[0].zh, '旧译文A')
  assert.equal(skipped.blocks[0].revision, 2)
  assert.equal(onlyA.prepareCalls, 0)
  assert.equal(onlyA.requests.length, 0)
  assert.equal(skipped.stats.skipped, 1)
  assert.equal(skipped.stats.translated, 0)

  // 同一份输入走默认路径（不传 incremental）：sourceHash 对不上，A 会被重译 —— 证明上面那次真的被门控挡下
  const defaultRun = fakeLlm([reply({ A: '新译文A' })])
  const translated = await translateDocument({ blocks: [blockA], existing }, { llm: defaultRun.llm })
  assert.equal(translated.blocks[0].status, 'ok')
  assert.equal(defaultRun.prepareCalls, 1)

  // 有没译过的块时：只把那一块发出去，已有的那块依旧不发
  const mixed = fakeLlm([reply({ C: '译文C' })])
  const result = await translateDocument({ blocks: [blockA, blockC], existing, incremental: true }, { llm: mixed.llm })
  const byId = new Map(result.blocks.map(block => [block.id, block]))
  assert.equal(byId.get('A').status, 'skipped')
  assert.equal(byId.get('A').zh, '旧译文A')
  assert.equal(byId.get('C').status, 'ok')
  assert.equal(byId.get('C').zh, '译文C')
  assert.equal(mixed.prepareCalls, 1)
  assert.equal(mixed.requests.length, 1)
})

test('translateDocument incremental + translateAll：translateAll 优先，已有译文的块照样重译', async () => {
  const blockA = { id: 'A', sourceText: 'aaa-v2', page: 1 }
  const existing = { A: { zh: '旧译文A', sourceHash: 'stale-hash', revision: 2 } }

  const state = fakeLlm([reply({ A: '重译的A' })])
  const result = await translateDocument({ blocks: [blockA], existing, incremental: true, translateAll: true }, { llm: state.llm })

  assert.equal(result.blocks[0].status, 'ok')
  assert.equal(result.blocks[0].zh, '重译的A')
  assert.equal(result.blocks[0].revision, 3)
  assert.equal(state.prepareCalls, 1)
  assert.equal(result.stats.translated, 1)
  assert.equal(result.stats.skipped, 0)

  // incremental 为假时二者等价（都是全译）
  const alsoAll = fakeLlm([reply({ A: '重译的A' })])
  const same = await translateDocument({ blocks: [blockA], existing, translateAll: true }, { llm: alsoAll.llm })
  assert.equal(same.blocks[0].status, 'ok')
  assert.equal(same.blocks[0].zh, result.blocks[0].zh)
})

test('translateDocument incremental：结果与输入仍一一对应无孤儿、不改入参', async () => {
  const blocks = [
    { id: 'p1-h1', type: 'heading', sourceText: 'Intro', page: 1 },
    { id: 'p1-p1', type: 'para', sourceText: 'has translation', page: 1 },
    { id: 'p2-p1', type: 'para', sourceText: 'needs translation', page: 2 },
    { id: 'p2-empty', type: 'para', sourceText: '', page: 2 },
    { id: 'p3-ref', type: 'references', sourceText: '[1] someone 2020', page: 3 },
    { id: 'p4-x', type: 'para', sourceText: '中文块也要走一遍', page: 4 },
  ]
  const existing = { 'p1-p1': { zh: '已有译文', sourceHash: 'whatever', revision: 4 } }

  const state = fakeLlm([reply({ 'p1-h1': '引言', 'p2-p1': '待译', 'p3-ref': '参考文献', 'p4-x': '中文块' })])
  const before = JSON.stringify(blocks)
  const result = await translateDocument({ blocks, existing, incremental: true }, { llm: state.llm })

  assert.deepEqual(result.blocks.map(block => block.id), blocks.map(block => block.id))
  assert.deepEqual([...result.blocks.map(block => block.id)].sort(), [...blocks.map(block => block.id)].sort())
  assert.equal(result.blocks.every(block => typeof block.id === 'string' && block.id !== ''), true)
  assert.equal(JSON.stringify(blocks), before)

  const byId = new Map(result.blocks.map(block => [block.id, block]))
  assert.equal(byId.get('p1-p1').status, 'skipped')
  assert.equal(byId.get('p2-empty').status, 'skipped')
  for (const id of ['p1-h1', 'p2-p1', 'p3-ref', 'p4-x']) assert.equal(byId.get(id).status, 'ok')
  assert.equal(result.stats.requested, 6)
  assert.equal(result.stats.translated, 4)
  assert.equal(result.stats.skipped, 2)
  assert.equal(result.stats.failed, 0)
  // 4 个待译块分属 1-2 页与 3-4 页（默认每批 2 页）→ 两个批次、两次请求
  assert.equal(state.prepareCalls, 2)
  assert.equal(state.requests.length, 2)
})

/**
 * 派发必须以 `prepared.config` 为基座。
 *
 * 宿主会把路由默认值（适配器声明的 defaultMaxTokens、reasoning.defaultEffort）并进
 * prepared.config，而派发前是**逐字段相等**比较（callConfigEquals）—— 自己另写一份就必然
 * 被判成「配置在派发前被改动」（INVALID_PREPARED_CALL）。实测：官方与 opencode 线路每次
 * 整篇翻译都失败，本地 MT 模型因为没有默认值恰好躲过，所以这条只用替身钉死形状。
 */
test('派发基座是 prepared.config：宿主补的默认值必须原样带回去，会话 id 跟着请求走', async () => {
  const requests = []
  const llm = {
    async prepareCall() {
      return {
        inputModalities: ['text'],
        // 宿主补过默认值的那一份：maxTokens 是路由给的，与调用方要求的 512 不同。
        config: { provider: 'opencode-go', model: 'm', maxTokens: 8192, reasoningEffort: 'high' },
        stream: options => {
          requests.push(options)
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: JSON.stringify([{ id: 'p1-p1', zh: '译文' }]) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
  const outcome = await translateBatch(
    { pages: [1], blockIds: ['p1-p1'] },
    { llm, model: { provider: 'opencode-go', model: 'm' }, maxTokens: 512, retries: 0, sessionId: 'session-abc' },
  )
  assert.equal(outcome.error, undefined)
  assert.equal(requests.length, 1)
  const sent = requests[0]
  assert.equal(sent.maxTokens, 8192, '宿主补的默认值必须原样带回，不能用调用方那份覆盖')
  assert.equal(sent.reasoningEffort, 'high', '推理档位同样来自基座')
  assert.equal(sent.sessionId, 'session-abc', '会话 id 要进请求：opencode-go 靠它发会话头')
  // 请求体自己补的字段照旧在。
  assert.equal(typeof sent.system, 'string')
  assert.equal(sent.messages[0].content[0].type, 'text')

  // 没有会话 id 时不产出这个键（与加这条之前逐字节一致）。
  const noSession = { requests: [] }
  const llm2 = { ...llm, async prepareCall() { return { inputModalities: ['text'], config: { provider: 'p', model: 'm' }, stream: options => { noSession.requests.push(options); return llm.prepareCall.call ? (async function* () { yield { type: 'text-delta', index: 0, text: JSON.stringify([{ id: 'p1-p1', zh: '译' }]) }; yield { type: 'finish', reason: { kind: 'stop' } } })() : null } } } }
  await translateBatch({ pages: [1], blockIds: ['p1-p1'] }, { llm: llm2, model: { provider: 'p', model: 'm' }, retries: 0 })
  assert.equal('sessionId' in noSession.requests[0], false, '没有会话 id 时不得凭空造一个')
})

test('缺失宿主准备的请求配置时不派发', async () => {
  let calls = 0
  const llm = { prepareCall: async () => ({ stream() { calls++ } }) }
  const result = await translateBatch({ pages: [1], blockIds: ['p1-p1'] }, {
    llm, model: { provider: 'p', model: 'm' }, maxTokens: 512, retries: 0,
  })
  assert.equal(calls, 0)
  assert.match(result.error, /prepared.config/)
})

/**
 * D216：设置里钉了推理档位就随请求发出去；没钉时**连键都不传**。
 *
 * 后者是有意的：不传时宿主自己把模型声明的默认档并进 prepared.config，与这次改动之前
 * 逐字节一致。若这里统一补一个 undefined，宿主的逐字段比较就会把请求判成「配置被改动」。
 */
test('D216：钉住的推理档位随请求发出去，没钉就不带这个键', async () => {
  const block = { id: 'p1-p1', type: 'para', page: 1, sourceText: 'A paragraph that needs a full translation.' }
  const harness = () => {
    const prepared = []
    const sent = []
    const llm = {
      async prepareCall(options) {
        prepared.push(options)
        return {
          inputModalities: ['text'],
          // 模拟宿主：把入参与路由默认值合成派发基座（这里不额外补默认档）。
          config: {
            provider: options.provider,
            model: options.model,
            ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
          },
          stream: options2 => {
            sent.push(options2)
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: reply({ 'p1-p1': '完整译文' }) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      },
    }
    return { llm, prepared, sent }
  }

  const pinned = harness()
  await translateDocument({ blocks: [block] }, {
    llm: pinned.llm, model: { provider: 'p', model: 'local-mt', reasoningEffort: 'high' }, retries: 0, maxBlocksPerBatch: 10,
  })
  assert.equal(pinned.prepared[0].reasoningEffort, 'high', 'prepareCall 就要收到这一档')
  assert.equal(pinned.sent[0].reasoningEffort, 'high', '派发基座里也带着它')

  const following = harness()
  await translateDocument({ blocks: [block] }, {
    llm: following.llm, model: { provider: 'p', model: 'm' }, retries: 0, maxBlocksPerBatch: 10,
  })
  assert.equal('reasoningEffort' in following.prepared[0], false, '跟随默认时这个键根本不存在')
  assert.equal('reasoningEffort' in following.sent[0], false)
})
