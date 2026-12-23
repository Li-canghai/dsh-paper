import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { blocksForScope, planTranslation, saveTranslation, translationPathOf } from '../lib/translate-task.js'

const para = (id, page, sourceText) => ({ id, page, type: 'para', sourceText })

function scratch() {
  return mkdtempSync(join(tmpdir(), 'dsh-paper-translate-task-'))
}

test('translationPathOf：与 Markdown 同目录同主名，缺路径时为空串', () => {
  assert.equal(translationPathOf({ markdownPath: join('a', 'analysis', 'foo.md') }), join('a', 'analysis', 'foo.translation.json'))
  // 主名本身含点时只剥最后一个扩展名——"my.paper.md" 的主名是 "my.paper"。
  assert.equal(translationPathOf({ markdownPath: join('a', 'my.paper.md') }), join('a', 'my.paper.translation.json'))
  assert.equal(translationPathOf({}), '')
  assert.equal(translationPathOf(null), '')
})

test('blocksForScope：默认全选，页码与正文模式各自收窄', () => {
  const blocks = [para('a', 1, 'A'), para('b', 2, 'B'), { id: 'r', page: 3, type: 'references', sourceText: 'R' }]
  assert.equal(blocksForScope(blocks).selected.length, 3)
  assert.deepEqual(blocksForScope(blocks, { mode: 'pages', pageFrom: 2, pageTo: 2 }).selected.map(block => block.id), ['b'])
  assert.deepEqual(blocksForScope(blocks, { mode: 'body' }).selected.map(block => block.id), ['a', 'b'])
})

// 现在实现自己读 artifact 里的 content.json（不能复用 revisions 的 usableDocument ——
// 它的返回里没有 blocks，实测踩过），所以夹具都写真文件，顺带把这条链路也测了。
function writePaper(dir, items, name = 'paper') {
  mkdirSync(join(dir, 'analysis'), { recursive: true })
  writeFileSync(join(dir, 'analysis', `${name}.md`), '# T\n', 'utf8')
  writeFileSync(join(dir, 'analysis', `${name}.content.json`), JSON.stringify(items), 'utf8')
  return { id: 'x', pdfPath: join(dir, `${name}.pdf`), artifact: {
    kind: 'sidecar', base: 'pdf-directory',
    markdownPath: `analysis/${name}.md`,
    outlinePath: `analysis/${name}.outline.md`,
    manifestPath: `analysis/${name}.dsh-paper.json`,
    contentPath: `analysis/${name}.content.json`,
  } }
}

test('planTranslation：算出路径、取到块，首次没有旧译文', async () => {
  const dir = scratch()
  const document = writePaper(dir, [
    { type: 'text', page_idx: 0, text: 'First' },
    { type: 'text', page_idx: 0, text: 'Second' },
  ])
  const planned = await planTranslation({ document })
  assert.equal(planned.path, join(dir, 'analysis', 'paper.translation.json'))
  assert.deepEqual(planned.blocks.map(block => block.id), ['p1-p1', 'p1-p2'])
  assert.deepEqual(planned.existing, {})
  assert.deepEqual(planned.scopeSkipped, [])
})

test('planTranslation：范围之外的块不进这次翻译，但会被记进 scopeSkipped', async () => {
  const dir = scratch()
  const document = writePaper(dir, [
    { type: 'text', page_idx: 0, text: 'A' },
    { type: 'text', page_idx: 1, text: 'B' },
  ])
  const planned = await planTranslation({ document, scope: { mode: 'pages', pageFrom: 1, pageTo: 1 } })
  assert.deepEqual(planned.blocks.map(block => block.id), ['p1-p1'])
  assert.equal(planned.scopeSkipped.length, 1)
  assert.equal(planned.scopeSkipped[0].id, 'p2-p1')
})

test('planTranslation：读得到磁盘上的旧译文，作为增量判断的输入', async () => {
  const dir = scratch()
  const document = writePaper(dir, [
    { type: 'text', page_idx: 0, text: 'A' },
    { type: 'text', page_idx: 1, text: 'B' },
  ])
  writeFileSync(join(dir, 'analysis', 'paper.translation.json'),
    JSON.stringify({ schemaVersion: 1, blocks: [{ id: 'p1-p1', zh: '甲' }, null, 42] }), 'utf8')
  const planned = await planTranslation({ document })
  // 只认 id 是字符串的条目；坏条目被跳过而不是让整次规划失败。
  assert.deepEqual(Object.keys(planned.existing), ['p1-p1'])
  assert.equal(planned.existing['p1-p1'].zh, '甲')
})

test('planTranslation：没有 Markdown / 没有块列表都返回 error 而不是抛错', async () => {
  const noMarkdown = await planTranslation({ document: { id: 'y' }, reader: { usableDocument: async () => ({ blocks: [] }) } })
  assert.equal(noMarkdown.path, '')
  assert.match(noMarkdown.error, /Markdown/)
  assert.doesNotThrow(async () => { await planTranslation({ document: { id: 'y' }, reader: {} }) })

  const dir = scratch()
  const markdownPath = join(dir, 'paper.md')
  writeFileSync(markdownPath, '# T\n', 'utf8')
  const noBlocks = await planTranslation({ document: { id: 'x', markdownPath }, reader: { usableDocument: async () => ({ blocks: [] }) } })
  assert.match(noBlocks.error, /块列表/)
})

test('saveTranslation：范围之外的旧块必须保留 —— 只译一页不能抹掉别的页', async () => {
  const dir = scratch()
  const path = join(dir, 'x.translation.json')
  const previous = [{ id: 'a', zh: '甲', status: 'ok' }, { id: 'b', zh: '乙', status: 'ok' }]
  const result = await saveTranslation(path, [{ id: 'a', zh: '新甲', status: 'ok' }], previous, { requested: 1 })
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(stored.blocks.length, 2)
  assert.equal(stored.blocks.find(block => block.id === 'a').zh, '新甲')
  assert.equal(stored.blocks.find(block => block.id === 'b').zh, '乙')
  assert.equal(stored.schemaVersion, 1)
  assert.deepEqual(result, { path, total: 2, translated: 1 })
})

test('saveTranslation：失败的块不覆盖旧译文，但新块照常追加', async () => {
  const dir = scratch()
  const path = join(dir, 'x.translation.json')
  const previous = [{ id: 'a', zh: '甲', status: 'ok' }]
  await saveTranslation(path, [{ id: 'a', zh: '', status: 'failed', error: 'boom' }], previous, {})
  const afterFailure = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(afterFailure.blocks.find(block => block.id === 'a').zh, '甲')

  await saveTranslation(path, [{ id: 'c', zh: '丙', status: 'ok' }], afterFailure.blocks, {})
  const afterAppend = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(afterAppend.blocks.length, 2)
  assert.ok(afterAppend.blocks.some(block => block.id === 'c' && block.zh === '丙'))
})

// 失败诊断必须能被后续的失败刷新：旧条目自己也没有译文时它就是一枚空壳，留着它等于让
// 这份文件永远记着**最早那次**失败的原因 —— 用户换了模型再点一次，看到的还是几天前那句话。
test('saveTranslation：旧条目没有译文时，新的失败诊断覆盖它；有译文时不被覆盖', async () => {
  const dir = scratch()
  const path = join(dir, 'x.translation.json')
  await saveTranslation(path, [{ id: 'a', zh: '', status: 'failed', error: '旧原因' }], null, {})
  await saveTranslation(path, [{ id: 'a', zh: '', status: 'failed', error: '新原因' }], [{ id: 'a', zh: '', status: 'failed', error: '旧原因' }], {})
  const refreshed = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(refreshed.blocks.find(block => block.id === 'a').error, '新原因')

  await saveTranslation(path, [{ id: 'a', zh: '', status: 'failed', error: '再次失败' }], [{ id: 'a', zh: '甲', status: 'ok' }], {})
  const kept = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(kept.blocks.find(block => block.id === 'a').zh, '甲')
})

test('saveTranslation：previous 为空或含坏条目都不抛错', async () => {
  const dir = scratch()
  const path = join(dir, 'x.translation.json')
  assert.equal((await saveTranslation(path, [{ id: 'z', zh: 'Z', status: 'ok' }], null, {})).total, 1)
  // 合并的是**传进来的** previous，不是磁盘上的当前内容：坏条目被跳过，只留下 keep 与被写入的 y。
  const messy = await saveTranslation(path, [{ id: 'y', zh: 'Y', status: 'ok' }], [null, 42, {}, { id: 'keep', zh: 'K', status: 'ok' }], {})
  assert.equal(messy.total, 2)
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(stored.blocks.map(block => block.id).sort(), ['keep', 'y'])
})
