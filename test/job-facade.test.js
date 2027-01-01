import assert from 'node:assert/strict'
import test from 'node:test'

import { createJobFacade } from '../lib/job-facade.js'

/** 夹具返回与 Jobs 契约相同的字符串，记录收到的 spec。 */
function fakeJobs() {
  const calls = []
  const attached = []
  return {
    calls,
    attached,
    start(spec) {
      calls.push(spec)
      return `${spec.kind}-${calls.length}`
    },
    attachController() {
      attached.push(Date.now())
    },
  }
}

const spec = { label: '解析 3 篇', owner: 'dsh-paper', run: () => {} }

test('jobs 不可用时降级成 reason,且 available 为 false', () => {
  const facade = createJobFacade({ jobs: undefined })
  assert.equal(facade.available, false)
  const result = facade.start(spec)
  assert.equal(result.jobId, null)
  assert.equal(typeof result.reason, 'string')
  assert.ok(result.reason.length > 0)
})

test('jobs.start 抛错时不抛出,原始错误摘要进 reason', () => {
  const facade = createJobFacade({
    jobs: { start() { throw new Error('宿主服务已销毁') } },
  })
  assert.equal(facade.available, true)
  const result = facade.start(spec)
  assert.equal(result.jobId, null)
  assert.match(result.reason, /宿主服务已销毁/)
})

test('jobs 正常时透传 spec 并塞进 kind', () => {
  const jobs = fakeJobs()
  const facade = createJobFacade({ jobs })
  assert.equal(facade.available, true)

  const result = facade.start(spec)
  assert.deepEqual(result, { jobId: 'pdf-1' })
  assert.equal(jobs.calls.length, 1)
  assert.equal(jobs.calls[0].label, spec.label)
  assert.equal(jobs.calls[0].run, spec.run, 'run 必须原样透传,不能在门面里被包装')
  assert.equal(jobs.calls[0].kind, 'pdf')
  // kind 只有门面一处权威:调用方带进来的同名字段一律作废。
  assert.equal(facade.start({ ...spec, kind: 'caller' }).jobId, 'pdf-2')
  assert.equal(jobs.calls[1].kind, 'pdf')
})

test('缺少宿主 JobId 时返回明确原因，不伪造句柄', () => {
  for (const value of [undefined, '', { jobId: 'wrong-shape' }]) {
    const facade = createJobFacade({ jobs: { start: () => value } })
    assert.deepEqual(facade.start(spec), { jobId: null, reason: '宿主后台任务服务没有返回 jobId,任务没有登记成功' })
  }
})

test('门面绝不调用 attachController', () => {
  const jobs = fakeJobs()
  const facade = createJobFacade({ jobs })
  facade.start(spec)
  facade.start(spec)
  // 自己挂控制器会让 start() 在没有 tool-jobs 的宿主上也成功,
  // 于是模型拿到 jobId 却无处可查 —— 这比直接报不可用更坏。
  assert.equal(jobs.attached.length, 0)
})
