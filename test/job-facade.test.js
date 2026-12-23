import assert from 'node:assert/strict'
import test from 'node:test'

import { createJobFacade } from '../lib/job-facade.js'

/** 假宿主服务:计数器从 1 开始(与真实宿主一样,进程重启就归零),并记录每次调用。 */
function fakeJobs() {
  const calls = []
  const attached = []
  return {
    calls,
    attached,
    start(spec) {
      calls.push(spec)
      return { jobId: `${spec.kind}-${calls.length}` }
    },
    attachController() {
      attached.push(Date.now())
    },
  }
}

const spec = { label: '解析 3 篇', owner: 'dsh-paper', run: () => {} }

test('jobs 不可用时降级成 reason,且 available 为 false', () => {
  const facade = createJobFacade({ jobs: undefined, bootNonce: 'aaa' })
  assert.equal(facade.available, false)
  const result = facade.start(spec)
  assert.equal(result.jobId, null)
  assert.equal(typeof result.reason, 'string')
  assert.ok(result.reason.length > 0)
})

test('jobs.start 抛错时不抛出,原始错误摘要进 reason', () => {
  const facade = createJobFacade({
    jobs: { start() { throw new Error('宿主服务已销毁') } },
    bootNonce: 'aaa',
  })
  assert.equal(facade.available, true)
  const result = facade.start(spec)
  assert.equal(result.jobId, null)
  assert.match(result.reason, /宿主服务已销毁/)
})

test('jobs 正常时透传 spec 并塞进 kind', () => {
  const jobs = fakeJobs()
  const facade = createJobFacade({ jobs, bootNonce: 'aaa' })
  assert.equal(facade.available, true)
  assert.equal(facade.kind, 'pdf-aaa')

  const result = facade.start(spec)
  assert.deepEqual(result, { jobId: 'pdf-aaa-1' })
  assert.equal(jobs.calls.length, 1)
  assert.equal(jobs.calls[0].label, spec.label)
  assert.equal(jobs.calls[0].run, spec.run, 'run 必须原样透传,不能在门面里被包装')
  assert.equal(jobs.calls[0].kind, 'pdf-aaa')
  // kind 只有门面一处权威:调用方带进来的同名字段一律作废。
  assert.equal(facade.start({ ...spec, kind: 'caller' }).jobId, 'pdf-aaa-2')
  assert.equal(jobs.calls[1].kind, 'pdf-aaa')
})

test('bootNonce 为空时 kind 退化成 pdf,available 不受影响', () => {
  for (const bootNonce of ['', null, undefined, '   ']) {
    const facade = createJobFacade({ jobs: fakeJobs(), bootNonce })
    assert.equal(facade.kind, 'pdf', `bootNonce=${JSON.stringify(bootNonce)} 时应退化成 pdf`)
    assert.equal(facade.available, true)
    assert.equal(facade.start(spec).jobId, 'pdf-1')
  }
})

test('门面绝不调用 attachController', () => {
  const jobs = fakeJobs()
  const facade = createJobFacade({ jobs, bootNonce: 'aaa' })
  facade.start(spec)
  facade.start(spec)
  // 自己挂控制器会让 start() 在没有 tool-jobs 的宿主上也成功,
  // 于是模型拿到 jobId 却无处可查 —— 这比直接报不可用更坏。
  assert.equal(jobs.attached.length, 0)
})

test('不同 bootNonce 之间不重号(D47)', () => {
  const first = createJobFacade({ jobs: fakeJobs(), bootNonce: 'aaa' })
  const second = createJobFacade({ jobs: fakeJobs(), bootNonce: 'bbb' })

  const a = first.start(spec).jobId
  const b = second.start(spec).jobId
  assert.equal(a, 'pdf-aaa-1')
  assert.equal(b, 'pdf-bbb-1')
  assert.notEqual(a, b, '两个宿主生命周期各从计数 1 开始,id 必须不相等')

  // 第二个门面无论跑多少次都不会产出第一个门面的 id。
  const produced = new Set([b, second.start(spec).jobId, second.start(spec).jobId])
  assert.equal(produced.has(a), false)
  assert.deepEqual([...produced].sort(), ['pdf-bbb-1', 'pdf-bbb-2', 'pdf-bbb-3'])
})
