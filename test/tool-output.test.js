import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createReadTool } from '../lib/read-tool.js'
import { createPdfAnalysisTool } from '../lib/pdf-analysis-tool.js'
import { paperOutput, publicPaperTool } from '../lib/tool-contract.js'
import { tempRoot } from './helpers.mjs'

function assertPublic(value, root) {
  if (typeof value === 'string') {
    assert.ok(!value.replaceAll('\\', '/').toLowerCase().includes(root.replaceAll('\\', '/').toLowerCase()), value)
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) assertPublic(item, root)
  }
}

test('published failures hide internal paths across separator styles and nested diagnostics', async t => {
  const root = tempRoot(t)
  const id = 'a'.repeat(64)
  for (const configuredRoot of [root, root.replaceAll('\\', '/')]) {
    const tool = publicPaperTool(createReadTool({
      papers: async () => [{ id, pdfName: 'Paper' }],
      read: () => readFile(join(root, 'missing.content.json'), 'utf8'),
    }), configuredRoot)
    const value = await tool.execute({ action: 'blocks', paper: id })
    assert.equal(value.ok, false)
    assertPublic(value, root)
  }
  const tool = publicPaperTool({ name: 'Paper_analysis', output: { schema: { properties: {} } },
    execute: async () => ({ ok: true, notice: 'Queued', jobUnavailableReason: `Cannot open ${join(root, 'state.json')}` }),
  }, root)
  assertPublic(await tool.execute({}), root)
})

test('background analysis errors use the same public output boundary', async t => {
  const root = tempRoot(t)
  const output = []
  let done
  const tool = publicPaperTool(createPdfAnalysisTool({
    publicMessage: paperOutput(root).message,
    resolveSource: async () => ({ items: [{ pdfPath: join(root, 'Paper.pdf') }] }),
    resolver: { add: async () => ({ job: { documentId: 'b'.repeat(64), status: 'queued' } }) },
    repository: { snapshot: () => readFile(join(root, 'state.json'), 'utf8') },
    pollMs: 1, maxPollRounds: 1,
    jobFacade: { start: async ({ run }) => {
      done = run({ append: text => output.push(text), updateProgress() {} }).done
      return { jobId: 'synthetic-job' }
    } },
  }), root)
  await tool.execute({ source: 'Paper.pdf' }, { agent: { session: { id: 'reader' } } })
  output.push((await done).result)
  assert.ok(output.length > 1)
  assertPublic(output, root)
})
