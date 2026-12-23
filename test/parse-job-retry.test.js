/**
 * 解析任务记录的**身份**与**意图**（审查报告 F17 / F18 / F39）。
 *
 * 三条都出在"任务记录这一层信息不够"上：
 *   - F17：解析与翻译共用 state.jobs，按 documentId 一抓就会抓到同篇的翻译任务；
 *   - F18：失败任务里采集到的书目事实（题名/作者/年份/DOI）没跟着重试走；
 *   - F39：重试不记得"这是一次强制重解析"，而 add() 看到旧正文可读就直接复用旧结果。
 *
 * 夹具走真 resolver、真 runtime：'add' → 'queue' → 'retry' 都是生产路径，
 * 只有 MinerU 那一头用桩。
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'

import { hashFile } from '../lib/documents.js'
import { makeResolver, makeWorkspace } from './helpers.mjs'

/** 一次成功的解析：桩在 output_dir 写 Markdown（+ 可选块列表）。 */
function parsedStub({ markdown = '# Parsed\nbody\n', contentList } = {}) {
  return async ({ arguments: input }) => {
    await mkdir(join(input.output_dir, 'images'), { recursive: true })
    await writeFile(join(input.output_dir, 'full.md'), markdown)
    if (!Array.isArray(contentList)) return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir }) }] }
    const contentPath = join(input.output_dir, 'paper_content_list.json')
    await writeFile(contentPath, JSON.stringify(contentList))
    return { content: [{ type: 'text', text: JSON.stringify({ output_path: input.output_dir, content_list_path: contentPath }) }] }
  }
}

/** 一次失败的解析：两个模型都报错。 */
const failingStub = async () => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'error', error: 'boom' }) }] })

/** 入库并发布一篇，返回它的 documentId。 */
async function publishOne(t, { prefix }) {
  const { root, pdf, repository } = await makeWorkspace(t, { prefix, pdfBytes: '%PDF-1.7 ' + prefix })
  const resolver = makeResolver(repository, parsedStub())
  const added = await resolver.add(pdf, 'session-1')
  await resolver.queue
  const state = await repository.snapshot()
  const documentId = added.job?.documentId ?? Object.keys(state.documents)[0]
  return { root, pdf, repository, resolver, documentId }
}

/**
 * F17：同篇有**翻译**任务在跑时，`reparse` 必须仍然真的排一次解析。
 *
 * 过去它按 documentId 抓任意 running 任务，抓到翻译任务就直接返回 —— 用户拿到一条翻译任务的
 * 回执，解析队列里 pending=0，什么都没有真的开始。`add()` 的 createQueuedJob 是同一个错。
 */
test('同篇的翻译任务不会被当成解析任务（F17）', async t => {
  const { repository, resolver, documentId } = await publishOne(t, { prefix: 'dsh-paper-f17-' })
  // 塞一条正在跑的**翻译**任务：解析与翻译共用 state.jobs。
  await repository.update(state => {
    state.jobs['job-translate-1'] = {
      id: 'job-translate-1', documentId, kind: 'translate', status: 'running',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
  })

  const reparsed = await resolver.reparse(documentId, 'session-1')
  assert.notEqual(reparsed.job.id, 'job-translate-1', '不能把翻译任务当解析任务交回去')
  assert.equal(reparsed.job.documentId, documentId)
  await resolver.queue
  const after = await repository.snapshot()
  assert.equal(after.jobs[reparsed.job.id].status, 'ready')
  assert.equal(after.jobs['job-translate-1'].status, 'running', '翻译任务本身不受影响')
})

test('add 也不会把同篇的翻译任务当成「解析已在跑」（F17）', async t => {
  // 这篇**还没发布**（库里没有记录、没有可读正文），所以 add 会一路走到 createQueuedJob ——
  // 那正是会被"同篇翻译任务"骗到的地方。
  const { pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-f17b-', pdfBytes: '%PDF-1.7 f17b' })
  const hash = await hashFile(pdf)
  await repository.update(state => {
    state.jobs['job-translate-2'] = {
      id: 'job-translate-2', documentId: hash, kind: 'translate', status: 'running',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
  })
  const resolver = makeResolver(repository, parsedStub())
  const added = await resolver.add(pdf, 'session-1')
  assert.notEqual(added.job.id, 'job-translate-2', '交回去的必须是新排的解析任务')
  assert.equal(added.job.documentId, hash)
  assert.equal(added.job.status, 'queued')
  await resolver.queue
  const after = await repository.snapshot()
  assert.equal(after.jobs[added.job.id].status, 'ready')
  assert.equal(after.jobs['job-translate-2'].status, 'running', '翻译任务本身不受影响')
})

/**
 * F18：失败任务里采集到的书目事实要跟着重试走。
 *
 * 首次解析失败时，job.metadata 是**唯一**采集到的那份题名/作者/年份/DOI；不继承它，
 * 重试成功后这篇只能退回文件名或正文猜测。
 */
test('重试继承失败任务采集到的书目事实（F18）', async t => {
  const { pdf, repository, resolver } = await makeWorkspace(t, { prefix: 'dsh-paper-f18-', pdfBytes: '%PDF-1.7 f18' })
  const flaky = makeResolver(repository, async input => {
    if (flaky.fail) return failingStub(input)
    return parsedStub()(input)
  })
  flaky.fail = true
  const metadata = { title: 'Collected Title', authors: ['First Author', 'Second Author'], year: '2026', bibliography: { doi: '10.0000/collected' } }
  const { job } = await flaky.add(pdf, 'session-1', { metadata })
  await flaky.queue
  const failed = (await repository.snapshot()).jobs[job.id]
  assert.equal(failed.status, 'failed')
  assert.equal(failed.metadata.title, 'Collected Title', '任务记录上确实带着采集到的事实')

  flaky.fail = false
  const retried = await flaky.retry(job.id)
  const queued = (await repository.snapshot()).jobs[retried.job.id]
  assert.equal(queued.metadata?.title, 'Collected Title', '重试的新任务要继承原采集事实')
  assert.deepEqual(queued.metadata?.authors, ['First Author', 'Second Author'])
  await flaky.queue
  const state = await repository.snapshot()
  const document = state.documents[retried.job.documentId]
  assert.equal(document?.title, 'Collected Title', '重试成功后库里就是这份题名')
  assert.deepEqual(document?.authors, ['First Author', 'Second Author'])
})

/**
 * F39：重试一次失败的重解析必须**真的再解析一遍**。
 *
 * 旧正文可读时，重试一律走 add()，而 add() 命中旧 Markdown 就按「已就绪」复用 ——
 * 用户点重试，拿到的是旧结果和一条成功回执（实测：SDK 调用数不变，替代任务却立即 ready）。
 */
test('重试失败的重解析会再次真正发起解析（F39）', async t => {
  const calls = []
  const { pdf, repository } = await makeWorkspace(t, { prefix: 'dsh-paper-f39-', pdfBytes: '%PDF-1.7 f39' })
  const resolver = makeResolver(repository, async input => {
    calls.push(input.arguments?.model ?? 'call')
    if (resolver.fail) return failingStub(input)
    return parsedStub({ markdown: '# Reparsed\nfresh body\n' })(input)
  })
  await resolver.add(pdf, 'session-1')
  await resolver.queue
  const published = Object.values((await repository.snapshot()).documents)[0]
  const before = calls.length

  resolver.fail = true
  const { job } = await resolver.reparse(published.id, 'session-1')
  await resolver.queue
  const failed = (await repository.snapshot()).jobs[job.id]
  assert.equal(failed.status, 'failed')
  assert.equal(failed.intent, 'reparse', '这次操作的身份要留在任务记录上')
  const callsWhileFailed = calls.length
  assert.ok(callsWhileFailed > before, '重解析确实调了远端并失败')

  resolver.fail = false
  const retried = await resolver.retry(job.id)
  assert.equal(retried.document, undefined, '不能直接把旧结果当成就绪交回去')
  await resolver.queue
  const state = await repository.snapshot()
  assert.equal(state.jobs[retried.job.id].status, 'ready')
  assert.ok(calls.length > callsWhileFailed, '重试必须再次真的发起解析')
  assert.equal(state.jobs[job.id].status, 'retried')
  const document = state.documents[retried.job.documentId]
  assert.equal(document.id, published.id, '还是同一篇论文')
})
