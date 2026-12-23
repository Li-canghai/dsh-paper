import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeProgress } from '../lib/index.js'
import { loadClient } from './helpers.mjs'

test('summarizeProgress counts the newest job of each document', () => {
  const jobs = [
    { id: 'job-old', documentId: 'a', status: 'retried', createdAt: '2026-09-17T12:00:00.000Z' },
    { id: 'job-new', documentId: 'a', status: 'ready', createdAt: '2026-09-17T12:05:00.000Z' },
    { id: 'job-b', documentId: 'b', status: 'queued', createdAt: '2026-09-17T12:06:00.000Z' },
    { id: 'job-c', documentId: 'c', status: 'running', createdAt: '2026-09-17T12:07:00.000Z' },
    { id: 'job-d', documentId: 'd', status: 'interrupted', createdAt: '2026-09-17T12:08:00.000Z' },
  ]
  assert.deepEqual(summarizeProgress(jobs), { total: 4, finished: 1, running: 1, pending: 1, blocked: 1, percent: 25 })
})

test('summarizeProgress keeps a job without documentId distinct and reports an empty queue', () => {
  assert.deepEqual(summarizeProgress([]), { total: 0, finished: 0, running: 0, pending: 0, blocked: 0, percent: 0 })
  const two = [
    { id: 'job-1', status: 'queued', createdAt: '2026-09-17T12:00:00.000Z' },
    { id: 'job-2', status: 'ready', createdAt: '2026-09-17T12:01:00.000Z' },
  ]
  assert.deepEqual(summarizeProgress(two), { total: 2, finished: 1, running: 0, pending: 1, blocked: 0, percent: 50 })
})

// compact 会把终态任务裁到 MAX_TERMINAL_JOBS，整目录导入几百篇后先完成的那批已经没有任务记录
// 可数——只按 jobs 算就把"共 N"算少、百分比虚高。论文记录才是"这篇已就绪"的持久证据。
test('summarizeProgress counts attached ready papers whose terminal job record was pruned', () => {
  const one = [{ id: 'job-1', documentId: 'a', status: 'ready', createdAt: '2026-09-17T12:00:00.000Z' }]
  assert.deepEqual(summarizeProgress([], { readyDocumentIds: ['a', 'b', 'c'] }), { total: 3, finished: 3, running: 0, pending: 0, blocked: 0, percent: 100 })
  // 已有任务记录的文档不重复计；排队中的那篇仍以任务状态为准，不因存在旧论文记录被算成完成。
  const mixed = [
    { id: 'j1', documentId: 'a', status: 'queued', createdAt: '2026-09-17T12:00:00.000Z' },
    { id: 'j2', documentId: 'b', status: 'ready', createdAt: '2026-09-17T12:01:00.000Z' },
  ]
  assert.deepEqual(summarizeProgress(mixed, { readyDocumentIds: ['a', 'b', 'd'] }), { total: 3, finished: 2, running: 0, pending: 1, blocked: 0, percent: 67 })
  assert.deepEqual(summarizeProgress(one, {}), summarizeProgress(one), '不传兜底集合时口径不变')
})

// T8d：progress 只算解析。两类任务的并发位是分开的，翻译任务的 running 混进解析进度条，
// 数字叠加后两边都对不上；老记录缺 kind，必须照旧算作解析。
test('summarizeProgress counts one job kind at a time and reads a missing kind as parse', () => {
  const jobs = [
    { id: 'p1', documentId: 'a', status: 'ready', createdAt: '2026-09-17T12:00:00.000Z' },
    { id: 'p2', documentId: 'b', status: 'queued', createdAt: '2026-09-17T12:01:00.000Z' },
    { id: 'p3', documentId: 'c', status: 'failed', createdAt: '2026-09-17T12:02:00.000Z' },
    { id: 't1', documentId: 'd', kind: 'translate', status: 'queued', createdAt: '2026-09-17T12:03:00.000Z' },
    { id: 't2', documentId: 'e', kind: 'translate', status: 'ready', createdAt: '2026-09-17T12:04:00.000Z' },
  ]
  // 默认口径一字未变：不传 kind 就是解析
  assert.deepEqual(summarizeProgress(jobs), { total: 3, finished: 1, running: 0, pending: 1, blocked: 1, percent: 33 })
  assert.deepEqual(summarizeProgress(jobs, { kind: 'parse' }), summarizeProgress(jobs), 'kind 缺省即 parse')
  assert.deepEqual(summarizeProgress(jobs, { kind: 'translate' }), { total: 2, finished: 1, running: 0, pending: 1, blocked: 0, percent: 50 })
  // 两边合计等于全部任务：没有一条会被两个口径同时算到、也没有一条被漏掉
  assert.equal(summarizeProgress(jobs).total + summarizeProgress(jobs, { kind: 'translate' }).total, 5)

  // readyDocumentIds 是解析侧的兜底（"有论文记录即已完成"），翻译那一侧不能借用它：
  // 翻译完成不会把论文记录变成 ready，借用就会把每一篇都算成翻译已完成。
  const attached = ['x', 'y', 'z']
  assert.deepEqual(summarizeProgress([], { readyDocumentIds: attached }), { total: 3, finished: 3, running: 0, pending: 0, blocked: 0, percent: 100 })
  assert.deepEqual(summarizeProgress([], { readyDocumentIds: attached, kind: 'translate' }), { total: 0, finished: 0, running: 0, pending: 0, blocked: 0, percent: 0 })
  // 翻译的兜底集合（T12）落在 tasks 侧，这里的 readyDocumentIds 不参与翻译口径
  const [translate] = [
    { id: 't1', documentId: 'x', kind: 'translate', status: 'queued', createdAt: '2026-09-17T12:00:00.000Z' },
  ]
  assert.deepEqual(summarizeProgress([translate], { readyDocumentIds: attached, kind: 'translate' }), { total: 1, finished: 0, running: 0, pending: 1, blocked: 0, percent: 0 })
})

test('the sidebar progress note names pending work, completion and manual retries', () => {
  const { client } = loadClient({
    createElement: () => null,
    useState: () => {},
    useCallback: () => () => {},
    useEffect: () => {},
  })
  assert.equal(typeof client.progressNote, 'function')
  assert.equal(client.progressNote({ total: 99, finished: 39, running: 2, pending: 58, blocked: 0, percent: 39 }), '待处理 60（进行中 2）')
  assert.equal(client.progressNote({ total: 99, finished: 99, running: 0, pending: 0, blocked: 0, percent: 100 }), '全部完成')
  assert.equal(client.progressNote({ total: 5, finished: 1, running: 0, pending: 0, blocked: 4, percent: 20 }), '待处理 0 · 需手动重试 4')
})
