import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { hashFile } from '../lib/documents.js'
import test from 'node:test'

import { PaperResolver } from '../lib/resolver.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot } from './helpers.mjs'

/** 桥接"有配置"的信号;具体的失败由每个用例自己的 `sdkParse` 决定。 */
const SDK_CONFIG = { command: 'uvx', packageSpec: 'mineru-open-mcp==1.0.21', secret: 'test-secret-token' }

/**
 * A repository double that counts the times `process()` asked for a whole-state rewrite.
 *
 * `compact()` and the resolver's own writes all go through here; nested writes inside
 * `PaperRepository` (a batch's single attach, `saveDocument`'s own update) stay bound to the
 * real object, so the counter means "rewrites the resolver asked for".
 */
function countingRepository(repository, counters) {
  return new Proxy(repository, {
    get(target, key) {
      if (key === 'update') {
        return mutator => {
          counters.updates += 1
          return target.update(mutator)
        }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

async function makeTree(t, name) {
  const root = tempRoot(t, `dsh-paper-${name}-`)
  const pdfPath = join(root, 'paper.pdf')
  await writeFile(pdfPath, '%PDF-1.7 scratch bytes')
  const repository = new PaperRepository(join(root, 'runtime'))
  return { root, repository, pdfPath }
}

/** Seed one queued job for `pdfPath` without going through the parse queue. */
async function seedJob(repository, { pdfPath, documentId, jobId, status = 'queued' }) {
  await repository.update(state => {
    state.jobs[jobId] = {
      id: jobId,
      documentId,
      pdfPath,
      pdfName: 'paper.pdf',
      sessionId: 'session-1',
      status,
      error: '',
      createdAt: '2026-09-28T00:00:00.000Z',
      updatedAt: '2026-09-28T00:00:00.000Z',
    }
  })
  return join(repository.root, 'documents', documentId, jobId)
}

// Every parse attempt writes its output under `documents/<hash>/<job>/<model>/`. Only the
// success path used to clean, so a failed — or never retried — task left its scratch behind
// forever, and a folder scan that failed half its papers left half a folder of debris.
test('a failed parse removes its own scratch directory', async t => {
  const { repository, pdfPath } = await makeTree(t, 'scratch-fail')
  const documentId = 'a'.repeat(64)
  const scratch = await seedJob(repository, { pdfPath, documentId, jobId: 'job-failed' })
  const resolver = new PaperResolver(repository, {
    sdkConfig: () => SDK_CONFIG,
    sdkParse: async () => { throw new Error('MinerU 拒绝了这次提交') },
  })

  await resolver.process('job-failed')

  assert.equal(existsSync(scratch), false, 'the failed job left no scratch behind')
  const state = await repository.snapshot()
  assert.equal(state.jobs['job-failed'].status, 'failed')
  assert.match(state.jobs['job-failed'].error, /MinerU 拒绝了这次提交/)
})

/**
 * F15：发布只清理**自己那个任务**的 scratch。
 *
 * 两条通路（文献库解析 / 右栏独立解析）各自在 `documents/<hash>/<job>/` 里工作，而它们共用同一个
 * 并发池。过去发布成功会 `rm -r documents/<hash>` —— 同 PDF 并行时，另一条通路正在写的 VLM 正文
 * 就被端掉了（实测：独立解析恢复后不得不重跑，SDK 调用从 1 次变 2 次）。共同池不等于同一份工作目录。
 */
test('发布只回收自己那一层 scratch，不动同 hash 另一条通路（F15）', async t => {
  const { root, repository, pdfPath } = await makeTree(t, 'scratch-owner')
  const documentId = await hashFile(pdfPath)
  // 另一条通路（右栏独立解析）正在自己的任务子目录里写 VLM 正文。
  const sibling = join(root, 'runtime', 'documents', documentId, 'job-other-entry', 'vlm', 'full.md')
  await mkdir(dirname(sibling), { recursive: true })
  await writeFile(sibling, '# 另一条通路正在写的正文\n')
  const resolver = new PaperResolver(repository, {
    sdkConfig: () => SDK_CONFIG,
    sdkParse: async ({ outputDir }) => {
      await mkdir(outputDir, { recursive: true })
      await writeFile(join(outputDir, 'full.md'), '# Parsed\nbody\n')
      return { content: [{ type: 'text', text: JSON.stringify({ output_path: outputDir }) }] }
    },
  })

  const added = await resolver.add(pdfPath, 'session-1')
  await resolver.queue

  const state = await repository.snapshot()
  assert.equal(state.jobs[added.job.id].status, 'ready', state.jobs[added.job.id].error)
  assert.equal(existsSync(sibling), true, '另一条通路的 scratch 必须原样留着')
  assert.equal(existsSync(join(root, 'runtime', 'documents', documentId, added.job.id)), false,
    '自己那次任务的 scratch 照常回收')
})

// The abandoned case is a retry: the old job's record survives as `retried`, and its scratch
// is the one thing the replacement job will never touch.
test('retrying a job discards the superseded job scratch', async t => {
  const { repository, pdfPath } = await makeTree(t, 'scratch-retry')
  const documentId = 'b'.repeat(64)
  const scratch = await seedJob(repository, { pdfPath, documentId, jobId: 'job-old', status: 'failed' })
  await mkdir(join(scratch, 'vlm'), { recursive: true })
  await writeFile(join(scratch, 'vlm', 'leftover.md'), '# stale')
  const resolver = new PaperResolver(repository, {
    sdkConfig: () => SDK_CONFIG,
    sdkParse: async () => { throw new Error('未连接') },
  })

  await resolver.retry('job-old').catch(() => {})
  assert.equal(existsSync(scratch), false, 'the superseded job scratch is gone')
})

// A task record trimmed out of the terminal window by `compact()` is the residue nothing can
// name any more; the startup sweep is what reclaims it.
test('the startup sweep reclaims scratch no job record names anymore', async t => {
  const { repository, pdfPath } = await makeTree(t, 'scratch-prune')
  const liveJob = 'job-'.padEnd(8, '0')
  const hash = 'c'.repeat(64)
  const live = await seedJob(repository, { pdfPath, documentId: hash, jobId: liveJob, status: 'failed' })
  const orphan = join(repository.root, 'documents', hash, 'job-99999999')
  const otherOrphan = join(repository.root, 'documents', 'd'.repeat(64), 'job-88888888')
  for (const dir of [live, orphan, otherOrphan]) await mkdir(dir, { recursive: true })

  const resolver = new PaperResolver(repository)
  assert.equal(await resolver.pruneOrphanScratch(), 2)
  assert.equal(existsSync(live), true, 'a scratch a job record still names is left alone')
  assert.equal(existsSync(orphan), false)
  assert.equal(existsSync(otherOrphan), false)
})

// One failing task used to rewrite the whole state file six times (flip, attempt record,
// attempt outcome, twice each). The outcome now travels with the next write, so the audit
// trail stays complete while the rewrites halve.
test('a task that tried both models records every attempt in fewer state rewrites', async t => {
  const { repository, pdfPath } = await makeTree(t, 'scratch-writes')
  const counters = { updates: 0 }
  const tracked = countingRepository(repository, counters)
  const hash = 'e'.repeat(64)
  await seedJob(repository, { pdfPath, documentId: hash, jobId: 'job-merge' })
  const resolver = new PaperResolver(tracked, {
    limiter: { acquire: async () => {} },
    sdkConfig: () => SDK_CONFIG,
    sdkParse: async () => { throw new Error('远端失败') },
  })

  await resolver.process('job-merge')

  const state = await repository.snapshot()
  const job = state.jobs['job-merge']
  assert.deepEqual(job.attempts.map(attempt => attempt.status), ['failed', 'failed'],
    'both attempts are still recorded with their outcome')
  assert.deepEqual(job.attempts.map(attempt => attempt.model), ['vlm', 'pipeline'])
  assert.equal(job.status, 'failed')
  assert.ok(counters.updates <= 5, `a failed task asked for ${counters.updates} whole-state rewrites`)
})
