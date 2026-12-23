import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { MAX_CACHED_FILES, REVISION_TRUST_MS, createDocumentReader } from '../lib/revisions.js'
import { OUTLINE_VERSION, outlineFileText, outlineInputRevision, parseOutlineFile } from '../lib/outline.js'

/** Windows indexers briefly hold a fresh tree open, so removal retries. */
const REMOVE_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-paper-revisions-'))
  t.after(async () => { await rm(root, REMOVE_OPTIONS) })
  return root
}

/**
 * A reader over real files that records every path it actually took off the disk.
 *
 * The count is the assertion: the fix is about not re-reading, and the returned values show
 * a hit still answers with the real outline and revision.
 */
function countingReader(options = {}) {
  const reads = []
  const reader = createDocumentReader({
    readFileImpl: async (path, encoding) => {
      reads.push(path)
      return readFile(path, encoding)
    },
    ...options,
  })
  return { reader, reads }
}

const BUDGET = 32 * 1024

async function paperRecord(root, { markdown = '# 标题\n正文一\n', outline = '- 标题 [b:p1-h1 .. b:p1-p1]' } = {}) {
  const markdownPath = join(root, 'paper.md')
  const outlinePath = join(root, 'paper.outline.md')
  await writeFile(markdownPath, markdown)
  // 夹具写的是「当前格式、当前输入」的目录：头里带输入身份，读端才不会因为 NTFS 的
  // mtime 精度（十几毫秒）把刚写出来的目录判成过期（见 helpers 的 publishedOutline）。
  await writeFile(outlinePath, outlineFileText({ text: outline }, BUDGET, outlineInputRevision(await stat(markdownPath), null)))
  return { id: 'paper', pdfName: 'paper.pdf', markdownPath, outlinePath, outlineText: outline }
}

test('an unchanged Markdown is answered without reading the file again', async t => {
  const root = workspace(t)
  const document = await paperRecord(root)
  const { reader, reads } = countingReader()

  const first = await reader.usableDocument(document, BUDGET)
  const second = await reader.usableDocument(document, BUDGET)

  assert.deepEqual(reads, [document.markdownPath], 'the second pass never touches the body again')
  assert.equal(second.markdownRevision, first.markdownRevision)
  assert.equal(second.outlineText, first.outlineText)
  assert.ok(first.markdownRevision.length === 64, 'the revision is still the content hash')
})

test('contaminated root display follows title changes and explicit clears without rewriting source files', async t => {
  const root = workspace(t)
  const rawTitle = 'Paper: ' + 'mixed layout '.repeat(35)
  const document = await paperRecord(root, { markdown: '# ' + rawTitle + '\nbody\n' })
  document.contentPath = join(root, 'paper.content.json')
  document.title = 'Canonical Long Title'
  const content = JSON.stringify([{ type: 'text', text: rawTitle, text_level: 1, page_idx: 0 }, { type: 'text', text: 'body', page_idx: 0 }])
  await writeFile(document.contentPath, content)
  const { reader } = countingReader()
  assert.match((await reader.documentView(document)).outlineText, /^- Canonical Long Title \[b:/)
  document.title = 'Canonical'
  assert.match((await reader.documentView(document)).outlineText, /^- Canonical \[b:/)
  document.title = ''
  assert.ok((await reader.documentView(document)).outlineText.startsWith('- ' + rawTitle.trim() + ' [b:'))
  assert.equal(await readFile(document.contentPath, 'utf8'), content)
  assert.equal(await readFile(document.markdownPath, 'utf8'), '# ' + rawTitle + '\nbody\n')
})

test('a changed Markdown is re-read, and only a changed Markdown', async t => {
  const root = workspace(t)
  const document = await paperRecord(root)
  const { reader, reads } = countingReader()
  const before = await reader.usableDocument(document, BUDGET)

  await writeFile(document.markdownPath, '# 标题\n换过内容的正文，比原来长得多\n')
  const after = await reader.usableDocument(document, BUDGET)
  assert.equal(reads.length, 2, 'a real edit costs one re-read')
  assert.notEqual(after.markdownRevision, before.markdownRevision, 'and the injection re-sends that paper')

  await reader.usableDocument(document, BUDGET)
  assert.equal(reads.length, 2, 'settling back down does not read it a third time')
})

// An outside rewrite can preserve both the byte count and the timestamp, which is exactly
// what mtime+size cannot see; the trust window bounds how long that can go unnoticed.
test('a rewrite that hides from mtime+size is caught when the trust window expires', async t => {
  const root = workspace(t)
  const document = await paperRecord(root, { markdown: '# 标题\n原始正文\n' })
  // An explicit integer timestamp, so restoring it is exact: `stat` reports sub-millisecond
  // mtimes on NTFS, and a restored fractional mtime would look like a change.
  const stamped = new Date(1_700_000_000_000)
  await utimes(document.markdownPath, stamped, stamped)
  let clock = stamped.getTime()
  const { reader, reads } = countingReader({ nowImpl: () => clock })

  const first = await reader.usableDocument(document, BUDGET)
  // Same length, and the same mtime stamped back: the fast path has nothing to see.
  await writeFile(document.markdownPath, '# 标题\n改写正文\n')
  await utimes(document.markdownPath, stamped, stamped)
  const hidden = await reader.usableDocument(document, BUDGET)
  assert.equal(reads.length, 1, 'a preserved mtime and size is a cache hit')
  assert.equal(hidden.markdownRevision, first.markdownRevision)

  clock += REVISION_TRUST_MS + 1
  const caught = await reader.usableDocument(document, BUDGET)
  assert.equal(reads.length, 2, 'the window expiry forces one re-read')
  assert.notEqual(caught.markdownRevision, first.markdownRevision, 'and the rewrite then reaches the model')
})

// The per-paper outline is a function of both the file and the budget, so a budget change
// must not be answered from a render made under the previous one.
test('a different outline budget re-renders instead of reusing the old truncation', async t => {
  const root = workspace(t)
  const headings = Array.from({ length: 600 }, (unused, index) => `## 章节 ${index} [b:p1-h${index} .. b:p1-p${index + 3}]`).join('\n')
  const document = await paperRecord(root, { markdown: `# 标题\n${headings}\n` })
  const { reader, reads } = countingReader()

  const full = await reader.usableDocument(document, BUDGET)
  assert.equal(full.outlineTruncated, false, 'the whole outline fits the default budget')
  const tight = await reader.usableDocument(document, 4096)
  assert.equal(reads.length, 2)
  assert.equal(tight.outlineTruncated, true)
  assert.ok(tight.outlineText.length < full.outlineText.length)

  const back = await reader.usableDocument(document, BUDGET)
  assert.equal(reads.length, 2, 'each budget keeps its own render, so the first one is still a cache hit')
  assert.equal(back.outlineTruncated, false)
})

// 目录由块序列渲染，所以块列表也是 Markdown 渲染结果的一部分：手工换掉 content.json
// 是合法操作（重新解析前替换产物），此时 Markdown 的 mtime 一点没动，缓存键必须能看见它。
test('a replaced content list re-renders the outline even when the Markdown never moved', async t => {
  const root = workspace(t)
  const document = await paperRecord(root, { markdown: '# 标题\n\n正文一\n' })
  document.contentPath = join(root, 'paper.content.json')
  const write = list => writeFile(document.contentPath, JSON.stringify(list))
  await write([{ type: 'text', text: '标题', text_level: 1, page_idx: 0 }])
  const { reader, reads } = countingReader()

  const first = await reader.usableDocument(document, BUDGET)
  assert.equal(first.outlineText, '- 标题 [b:p1-h1 .. b:p1-h1]')

  // 同一份 Markdown、同一个预算，只有块列表变了：正文不重读，但目录必须重渲。
  await write([
    { type: 'text', text: '标题', text_level: 1, page_idx: 0 },
    { type: 'text', text: '正文一', page_idx: 0 },
  ])
  const second = await reader.usableDocument(document, BUDGET)
  assert.equal(second.outlineText, '- 标题 [b:p1-h1 .. b:p1-p1]')
  assert.equal(second.markdownRevision, first.markdownRevision)
  assert.equal(reads.filter(path => path === document.markdownPath).length, 2, 'the body is re-read with the new render')

  // 块列表没动就回到缓存：同一份输入不会一直重读正文。
  await reader.usableDocument(document, BUDGET)
  assert.equal(reads.filter(path => path === document.markdownPath).length, 2)
})

test('a paper without a content list renders the title-only outline and stays usable', async t => {
  const root = workspace(t)
  const document = await paperRecord(root, { markdown: '# 标题\n\n正文一\n' })
  const { reader } = countingReader()

  // contentPath 缺失（旧产物、MinerU 降级）与文件读不出来是同一件事：降级，不报错。
  const without = await reader.usableDocument(document, BUDGET)
  assert.equal(without.unavailable, undefined)
  assert.equal(without.outlineText, '- 标题')

  document.contentPath = join(root, 'missing.content.json')
  const missing = await reader.usableDocument(document, BUDGET)
  assert.equal(missing.unavailable, undefined)
  assert.equal(missing.outlineText, '- 标题')

  // 顶层不是数组（上游改结构）同样按没有块列表处理。
  document.contentPath = join(root, 'paper.content.json')
  await writeFile(document.contentPath, JSON.stringify({ blocks: [] }))
  assert.equal((await reader.usableDocument(document, BUDGET)).outlineText, '- 标题')
})

test('the sidebar view stats the body and reads the outline at most once', async t => {
  const root = workspace(t)
  const document = await paperRecord(root, { outline: '- 标题 [b:p1-h1 .. b:p1-p1]\n' })
  const { reader, reads } = countingReader()

  const first = await reader.documentView(document)
  const second = await reader.documentView(document)

  assert.deepEqual(reads, [document.outlinePath], 'the Markdown body is never read for the panel')
  assert.equal(first.available, true)
  assert.equal(first.outlineText, '- 标题 [b:p1-h1 .. b:p1-p1]')
  assert.deepEqual(second, first)
})

// 🔴 章节树在解析时落盘，之后一直读那个文件 —— 只改 buildOutline 不会让任何一篇变样。
// 版本头就是为了让读端发现「盘上那份是旧算法产的」，按当前代码重建并覆盖。
test('a stale outline file is rebuilt from the Markdown and rewritten', async t => {
  const root = workspace(t)
  const document = await paperRecord(root, {
    markdown: '# 标题\n## 2 Related Work\n## 2.1 A\n',
    outline: '- 旧目录',
  })
  // 退回老格式：没有版本头。
  await writeFile(document.outlinePath, '- 旧目录\n')
  const { reader, reads } = countingReader()

  const view = await reader.documentView(document)
  assert.equal(view.outlineText, '- 标题\n  - 2 Related Work\n    - 2.1 A', '旧文件按当前算法重建')
  assert.deepEqual(reads, [document.outlinePath, document.markdownPath], '重建要读一次正文')
  assert.match(await readFile(document.outlinePath, 'utf8'), new RegExp('^<!-- dsh-paper:outline v' + OUTLINE_VERSION + ' bytes=32768 rev=[0-9a-f]{16} -->\\n'),
    '重建结果要回写，并带上版本头与输入身份，否则每次打开都要重算')

  // 第二遍不再重算：头已匹配，且不再读正文。
  const again = await reader.documentView(document)
  assert.equal(again.outlineText, view.outlineText)
  assert.equal(reads.filter(path => path === document.markdownPath).length, 1, '同一个文件只读一次正文')
})

/**
 * F38：同版本的目录侧车不随当前解析块更新。
 *
 * 目录由 Markdown + 块列表渲染，版本头只回答「算法是不是当前这版」，回答不了
 * 「产出它的输入还是不是当前这份」。只换掉 content.json 里的标题（Markdown 一字不动、
 * 版本也没变），旧目录过去照样被接受 —— 页面与导出留着旧标题，而同一次读取里按块重算的
 * 路径已经是新标题，两边分叉。
 */
test('a same-version outline is rebuilt when its inputs change (F38)', async t => {
  const root = workspace(t)
  const document = await paperRecord(root, { markdown: '# Paper\nbody\n' })
  document.contentPath = join(root, 'paper.content.json')
  const contentWith = title => JSON.stringify([
    { type: 'text', text: 'Paper', text_level: 1, page_idx: 0 },
    { type: 'text', text: title, text_level: 1, page_idx: 0 },
    { type: 'text', text: 'body', page_idx: 0 },
  ])
  await writeFile(document.contentPath, contentWith('1 Results'))
  const { reader } = countingReader()

  const before = await reader.documentView(document, BUDGET)
  assert.match(before.outlineText, /1 Results/)
  const stamped = parseOutlineFile(await readFile(document.outlinePath, 'utf8'))
  assert.equal(stamped.version, OUTLINE_VERSION)
  assert.match(stamped.revision, /^[0-9a-f]{16}$/, '盘上侧车带输入修订身份')

  // 只改块列表里的标题：Markdown、目录文件本身、算法版本都没动。
  await writeFile(document.contentPath, contentWith('1 Completely Revised Findings'))
  const after = await reader.documentView(document, BUDGET)
  assert.match(after.outlineText, /1 Completely Revised Findings/, '页面读到的目录跟着输入变')
  assert.ok(!after.outlineText.includes('1 Results'), '旧标题不能留在目录里')
  const rewritten = parseOutlineFile(await readFile(document.outlinePath, 'utf8'))
  assert.match(rewritten.text, /1 Completely Revised Findings/, '磁盘侧车同时更新')
  assert.match(rewritten.revision, /^[0-9a-f]{16}$/, '新侧车带新的输入身份')

  // 稳态：已经一致就不再重算（缓存快路径保留）。
  const again = await reader.documentView(document, BUDGET)
  assert.equal(again.outlineText, after.outlineText)
})

test('an empty or missing Markdown stays unusable rather than cached as usable', async t => {
  const root = workspace(t)
  const document = await paperRecord(root)
  const { reader } = countingReader()

  // The sidebar's `available` answers with the file's byte count, the injection path with a
  // readable non-empty body: both must notice a repair on the next turn.
  await writeFile(document.markdownPath, '')
  assert.equal((await reader.usableDocument(document, BUDGET)).unavailable, true)
  assert.equal((await reader.documentView(document)).available, false)

  await writeFile(document.markdownPath, '# 标题\n补回来的正文\n')
  const ready = await reader.usableDocument(document, BUDGET)
  assert.equal(ready.unavailable, undefined, 'a repaired file is usable on the next turn')
  assert.equal((await reader.documentView(document)).available, true)
})

test('the cache is bounded no matter how many papers a folder scan added', async t => {
  const root = workspace(t)
  const { reader } = countingReader()
  const count = MAX_CACHED_FILES + 40
  for (let index = 0; index < count; index += 1) {
    const path = join(root, `paper-${index}.md`)
    await writeFile(path, `# 论文 ${index}\n正文\n`)
    await reader.usableDocument({ id: `p${index}`, pdfName: `paper-${index}.pdf`, markdownPath: path }, BUDGET)
  }
  assert.ok(reader.cachedFiles() <= MAX_CACHED_FILES * 2, `the reader kept ${reader.cachedFiles()} entries`)
})

test('activation migration reconciles old hot and cold records without reading current bodies', async t => {
  const root = workspace(t)
  const documents = []
  for (let index = 0; index < 3; index++) {
    const directory = join(root, String(index))
    await mkdir(directory)
    const document = await paperRecord(directory)
    document.id = String(index)
    if (index < 2) await writeFile(document.outlinePath, '<!-- dsh-paper:outline v9 bytes=32768 -->\n- Old\n')
    documents.push(document)
  }
  // The archive stores portable paths; migration must hydrate them just like hot records.
  const cold = documents[1]
  documents[1] = { id: cold.id, pdfPath: join(root, '1', 'paper.pdf'), artifact: {
    kind: 'sidecar', base: 'pdf-directory', markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.dsh-paper.json',
  } }
  const { reader, reads } = countingReader()
  const before = await Promise.all(documents.map((document, index) => readFile(join(root, String(index), 'paper.md'))))
  assert.deepEqual(await reader.migrateOutlines(documents), { changed: 2, failures: [] })
  for (let index = 0; index < 3; index++) {
    assert.match(await readFile(join(root, String(index), 'paper.outline.md'), 'utf8'), new RegExp('outline v' + OUTLINE_VERSION))
    assert.deepEqual(await readFile(join(root, String(index), 'paper.md')), before[index])
  }
  assert.ok(!reads.includes(documents[2].markdownPath), 'current outlines do not read Markdown bodies')
  const count = reads.filter(path => path.endsWith('paper.md')).length
  assert.deepEqual(await reader.migrateOutlines(documents), { changed: 0, failures: [] })
  assert.equal(reads.filter(path => path.endsWith('paper.md')).length, count)
})

test('failed outline replacement retains the old file and a later read retries', async t => {
  const root = workspace(t)
  const document = await paperRecord(root)
  const old = '<!-- dsh-paper:outline v9 bytes=32768 -->\n- Old\n'
  await writeFile(document.outlinePath, old)
  let attempts = 0
  const { reader } = countingReader({ replaceFileImpl: async (temporary, target) => {
    if (++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    await rename(temporary, target)
  } })
  const result = await reader.migrateOutlines([document])
  assert.equal(result.changed, 0)
  assert.equal(result.failures[0].id, document.id)
  assert.equal(await readFile(document.outlinePath, 'utf8'), old)
  assert.ok(!(await readdir(root)).some(name => name.endsWith('.tmp')))
  const view = await reader.documentView(document)
  assert.equal(attempts, 2, 'a failed replacement is not cached as a persisted success')
  assert.match(view.outlineText, /标题/)
  assert.match(await readFile(document.outlinePath, 'utf8'), new RegExp('outline v' + OUTLINE_VERSION))
})

test('concurrent outline reads share one complete atomic replacement', async t => {
  const root = workspace(t)
  const document = await paperRecord(root)
  const old = '- Old\n'
  await writeFile(document.outlinePath, old)
  let enter, release
  const entered = new Promise(resolve => { enter = resolve })
  const barrier = new Promise(resolve => { release = resolve })
  t.after(() => release())
  let writes = 0
  const { reader } = countingReader({ writeFileImpl: async (...args) => {
    writes++
    await writeFile(...args)
    enter()
    await barrier
  } })
  const first = reader.documentView(document)
  await entered
  const second = reader.documentView(document)
  assert.equal(await readFile(document.outlinePath, 'utf8'), old, 'readers never see a partially written outline')
  release()
  const views = await Promise.all([first, second])
  assert.equal(writes, 1)
  assert.equal(views[0].outlineText, views[1].outlineText)
  assert.match(await readFile(document.outlinePath, 'utf8'), new RegExp('outline v' + OUTLINE_VERSION))
})
