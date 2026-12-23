// test/translate-gate.test.js —— D157：全局并发闸门真的把"整个宿主的模型请求数"压住。
//
// 这是本轮唯一能证伪「4 并发 = 4 × N」的地方：队列的并发按 documentId 分流，一篇只占一个位，
// 所以单看队列永远看不到叠加。这里让**两篇论文同时翻**，共用一个闸门，断言总在飞请求数 ≤ 上限。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConcurrencyGate } from '../lib/concurrency-gate.js'
import { translateDocument } from '../lib/translate.js'

/**
 * 造一个会**记账在飞请求数**的 llm 替身：stream 挂住不返回，由调用方逐一放行。
 * 一次 prepareCall = 一次模型请求。
 */
function trackedLlm() {
  const state = { inFlight: 0, peak: 0, calls: 0, pending: [] }
  state.llm = {
    async prepareCall(config) {
      return {
        config,
        inputModalities: ['text'],
        stream: async function* (request) {
          state.calls += 1
          state.inFlight += 1
          state.peak = Math.max(state.peak, state.inFlight)
          await new Promise(resolve => state.pending.push(resolve))
          state.inFlight -= 1
          const ids = [...String(request.messages[0].content[0].text).matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
          yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: '译' }))) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  /** 放行全部挂住的请求 */
  state.drain = () => { const list = state.pending.splice(0); list.forEach(resolve => resolve()) }
  return state
}

/** 8 块分居 8 页（batchPages=2）→ 4 个批次 */
const papers = count => Array.from({ length: count }, (_, paper) =>
  Array.from({ length: 8 }, (_, index) => ({ id: `p${paper}-b${index}`, type: 'para', page: index + 1, sourceText: `text ${paper}-${index}` })))

test('D157：两篇论文共用闸门时，总在飞模型请求数不超过上限', async () => {
  const gate = createConcurrencyGate(4)
  // 两篇各 4 个批次、单篇并发也放 4：没有闸门时峰值会是 8（4 × 2 篇）。
  const a = trackedLlm()
  const b = trackedLlm()
  let drainTimer = null
  const runs = [
    translateDocument({ blocks: papers(2)[0] }, { llm: a.llm, concurrency: 4, gate }),
    translateDocument({ blocks: papers(2)[1] }, { llm: b.llm, concurrency: 4, gate }),
  ]
  // 反复放行直到两篇都跑完；每轮之间让等待者有机会被 pump 唤醒。
  const keepDraining = setInterval(() => { a.drain(); b.drain() }, 5)
  try {
    const results = await Promise.all(runs)
    assert.equal(results[0].stats.translated, 8)
    assert.equal(results[1].stats.translated, 8)
  } finally {
    clearInterval(keepDraining)
    if (drainTimer !== null) clearTimeout(drainTimer)
  }
  const peak = Math.max(a.peak, b.peak)
  assert.ok(peak <= 4, `总在飞请求峰值必须 ≤ 4，实际 ${peak}`)
  assert.equal(a.calls + b.calls, 8, '两篇共 8 个批次 = 8 次请求，一个批次都没丢')
})

test('D157：没有闸门时同样的两篇会叠加到 8 —— 证明这条测试真的在测闸门', async () => {
  const a = trackedLlm()
  const b = trackedLlm()
  const runs = [
    translateDocument({ blocks: papers(2)[0] }, { llm: a.llm, concurrency: 4 }),
    translateDocument({ blocks: papers(2)[1] }, { llm: b.llm, concurrency: 4 }),
  ]
  // 无闸门时两篇的 4 个批次会立刻全部起飞（各 4 个）。
  await new Promise(resolve => setTimeout(resolve, 30))
  const inFlight = a.inFlight + b.inFlight
  assert.equal(inFlight, 8, `没有闸门时应当 8 个请求同时在飞，实际 ${inFlight}`)
  const keepDraining = setInterval(() => { a.drain(); b.drain() }, 5)
  try {
    await Promise.all(runs)
  } finally {
    clearInterval(keepDraining)
  }
})

test('D157：一次重试也算一次请求，同样走闸门', async () => {
  const gate = createConcurrencyGate(1)
  const state = { inFlight: 0, peak: 0, calls: 0 }
  // 首次回复畸形（触发重试），第二次给正确译文。
  const llm = {
    async prepareCall(config) {
      return {
        config,
        inputModalities: ['text'],
        stream: async function* (request) {
          state.calls += 1
          state.inFlight += 1
          state.peak = Math.max(state.peak, state.inFlight)
          await new Promise(resolve => setTimeout(resolve, 10))
          state.inFlight -= 1
          if (state.calls === 1) {
            yield { type: 'text-delta', index: 0, text: '这不是 JSON' }
            yield { type: 'finish', reason: { kind: 'stop' } }
            return
          }
          const ids = [...String(request.messages[0].content[0].text).matchAll(/\[([^\]]+)\]/g)].map(match => match[1])
          yield { type: 'text-delta', index: 0, text: JSON.stringify(ids.map(id => ({ id, zh: '译' }))) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
  const blocks = [{ id: 'a', type: 'para', page: 1, sourceText: 'x' }]
  const out = await translateDocument({ blocks }, { llm, concurrency: 4, gate, retries: 1 })
  assert.equal(out.stats.translated, 1)
  assert.equal(state.calls, 2, '畸形回复后重试')
  assert.equal(state.peak, 1, '即使批次并发给到 4，闸门 1 也只放行一个请求')
  assert.equal(gate.active, 0, '全部归还')
  assert.equal(gate.pending, 0)
})
