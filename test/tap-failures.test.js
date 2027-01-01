import assert from 'node:assert/strict'
import test from 'node:test'
import { createTapFailureCollector, formatTapFailureSummary } from '../scripts/tap-failures.mjs'

test('TAP 失败汇总跨字节块收集唯一编号并区分普通输出', () => {
  const collector = createTapFailureCollector()
  const input = Buffer.from('TAP version 13\nok 1 - fine\nnot ok 2 - 中文失败\r\n  ---\n  error: x\nnot ok 3 - second\n')
  const split = input.indexOf(Buffer.from('失败')) + 1
  collector.push(input.subarray(0, split))
  collector.push(input.subarray(split))
  collector.push('not ok 2 - duplicate summary line\n')
  collector.end()
  assert.deepEqual(collector.failures(), [
    { number: 2, name: '中文失败' },
    { number: 3, name: 'second' },
  ])
  const summary = formatTapFailureSummary(collector.failures())
  assert.match(summary, /#2 中文失败/)
  assert.match(summary, /#3 second/)
  assert.equal(summary.match(/#2 /g)?.length, 1)
  assert.equal(formatTapFailureSummary([]), '')
})
