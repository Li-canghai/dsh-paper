// test/translate-rate-limit.test.js —— 限流（429 / RPM）必须**等**再重试
//
// 实测事故（2026-10-25）：一次 22 篇的批量翻译里 14 篇失败，报的是腾讯 hy-mt2-pro 的
// `RPM limit 60`。旧实现重试之间**不等待**，三次尝试全撞在同一个分钟窗口里 —— 于是「重试」
// 这个动作在最需要它的时候等于没有。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { translateDocument } from '../lib/translate.js'

const RATE_LIMITED = '429: {"message":"The request rate exceeds the current model RPM limit 60. Please reduce the request frequency or contact Tencent Cloud support to request a higher limit."}'

/** 前 `failures` 次 prepareCall 抛限流，之后正常返回。记录等待时长与调用次数。 */
function limitedLlm({ failures = 1, error = RATE_LIMITED, hint } = {}) {
  const state = { calls: 0, waits: [] }
  state.llm = {
    async prepareCall(config) {
      state.calls += 1
      if (state.calls <= failures) throw Object.assign(new Error(error), hint === undefined ? {} : { retryAfterMs: hint })
      const text = JSON.stringify([{ id: 'p1-p1', zh: '译文' }])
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
  state.wait = async ms => { state.waits.push(ms) }
  return state
}

const BLOCK = { id: 'p1-p1', type: 'para', page: 1, sourceText: 'We study memory.' }
const deps = state => ({ llm: state.llm, retries: 2, maxBlocksPerBatch: 10, wait: state.wait })

test('一次限流之后重试成功，并且中间真的等了（不是立刻重发）', async () => {
  const state = limitedLlm({ failures: 1 })
  const result = await translateDocument({ blocks: [BLOCK] }, deps(state))
  assert.equal(result.blocks[0].status, 'ok', '等过之后应当成功')
  assert.equal(state.calls, 2, '一次失败 + 一次成功')
  assert.deepEqual(state.waits, [4000], '第一次退避 4 秒 —— 立刻重发必然还在同一个 RPM 窗口里')
})

test('连续限流按指数退避（4s → 8s），并且每次都真的等了', async () => {
  const state = limitedLlm({ failures: 2 })
  const result = await translateDocument({ blocks: [BLOCK] }, deps(state))
  assert.equal(result.blocks[0].status, 'ok')
  assert.deepEqual(state.waits, [4000, 8000])
})

test('错误自带 retryAfterMs 时按它等，且不超过上限', async () => {
  const hinted = limitedLlm({ failures: 1, hint: 1500 })
  await translateDocument({ blocks: [BLOCK] }, deps(hinted))
  assert.deepEqual(hinted.waits, [1500], '服务端给了等待时长就听它的')

  const huge = limitedLlm({ failures: 1, hint: 600000 })
  await translateDocument({ blocks: [BLOCK] }, deps(huge))
  assert.deepEqual(huge.waits, [30000], '离谱的等待请求夹到上限，不要卡死一小时')
})

test('一直限流时给可操作的错误：指明是限流、并说清下一步', async () => {
  const state = limitedLlm({ failures: 9 })
  const result = await translateDocument({ blocks: [BLOCK] }, deps(state))
  assert.equal(result.blocks[0].status, 'failed')
  assert.equal(state.calls, 3, 'retries=2 表示一共 3 次尝试')
  assert.match(result.blocks[0].error, /RPM/)
  assert.match(result.blocks[0].error, /限流/, '错误信息要说明这是限流')
  assert.match(result.blocks[0].error, /重试失败|并发/, '要告诉用户下一步怎么做')
  assert.deepEqual(state.waits, [4000, 8000], '最后一次失败后不再多等一次')
})

test('非限流错误照旧立刻重试（不引入无谓等待）', async () => {
  const state = limitedLlm({ failures: 1, error: '模型回复不是 JSON' })
  const result = await translateDocument({ blocks: [BLOCK] }, deps(state))
  assert.deepEqual(state.waits, [], '解析类失败不需要退避')
  assert.equal(state.calls, 2)
})
