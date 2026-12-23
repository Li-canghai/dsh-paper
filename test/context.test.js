import assert from 'node:assert/strict'
import test from 'node:test'

import { buildContextMessage, deliveredPaperState } from '../lib/context.js'

test('paper context source uses the producer-owned session format v4 kind', () => {
  const documents = new Map([['paper-a', {
    id: 'paper-a',
    pdfName: 'A.pdf',
    markdownPath: 'C:\\papers\\A.md',
    outlineText: '- A [b:p1-h1 .. b:p1-p9]',
    markdownRevision: 'rev-1',
  }]])
  const message = buildContextMessage({ desiredIds: ['paper-a'], documents, id: 'ctx-1' })

  assert.equal(message.source.kind, 'plugin:dsh-paper')
  assert.equal(message.source.plugin, undefined, 'the shared plugin wrapper is not written')
  assert.equal(message.source.form, 'snapshot', 'the form axis is unchanged')

  const delivered = events => deliveredPaperState({ snapshotEvents: () => events }).active
  assert.deepEqual(
    delivered([{ seq: 0, type: 'user/message', data: message }]),
    ['paper-a'],
    'the current shape round-trips through the reader',
  )
  // 历史日志里仍有 v3 的 `{kind:'plugin'}` 行，读取面必须继续认得出。
  assert.deepEqual(
    delivered([{ seq: 0, type: 'user/message', data: { ...message, source: { ...message.source, kind: 'plugin', plugin: 'dsh-paper' } } }]),
    ['paper-a'],
    'a released v3 row still round-trips through the same reader',
  )
})

test('delivery baseline ignores paper context shadowed by compaction', () => {
  const paperMessage = buildContextMessage({
    desiredIds: ['paper-a'],
    documents: new Map([['paper-a', {
      id: 'paper-a',
      pdfName: 'Paper A.pdf',
      markdownPath: 'C:\\papers\\Paper A.md',
      outlineText: '- Paper A [b:p1-h1 .. b:p1-p10]',
      markdownRevision: 'rev-1',
    }]]),
    id: 'paper-context-1',
  })
  const events = [
    { seq: 0, type: 'user/message', data: paperMessage, surfaceOp: 'append' },
    { seq: 1, type: 'compaction/start', data: { turn: null } },
    { seq: 2, type: 'compaction/summary', data: { shadowedSeqs: [0] } },
    {
      seq: 3,
      type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: 'summary' }], source: { kind: 'plugin', plugin: 'dsh-compaction' } },
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
    },
    { seq: 4, type: 'compaction/end', data: { turn: null } },
  ]
  const session = { surface: { nodes: [3] }, snapshotEvents: () => events }

  const delivered = deliveredPaperState(session)
  assert.deepEqual(delivered, { active: [], unavailable: [], revisions: {} })
  // 基线被压缩抹平后,下一轮 buildContextMessage 会按"未注入"重发;该消息文本本身
  // 由 core.test.js 的 `新增或更新注入` 断言把守,这里不再重复。
})
