/**
 * 库列表读冷记录的那条路（2026-10-18 改）。
 *
 * 过去 `rawDocuments()` 调的是 `repository.archivedDocuments()`：它给 archive 里**每一条**
 * 都读 manifest，而 manifest 读取要读整份 Markdown 并逐张校验图片（实测 73 篇 103–126 ms）。
 * 读完之后才按 hotIds 过滤 —— 而热记录同时也躺在 archive 里（compact 只复制、热表不少一条），
 * 过滤完一条都不剩。每次检索与每次库列表都在为这份白活付钱。
 *
 * 改成「先按 id 过滤、再只给真正冷的读 manifest」。这组用例钉住**行为没有跟着变**：
 *   - 真冷记录仍要读到 manifest（它的 pdfName / title 只在 manifest 里 —— writeArchivedRecord
 *     对 sidecar 只留 { id, pdfPath, artifact }）；
 *   - 同时存在于热表与 archive 的记录只出现一次；
 *   - 冷记录的 manifest 读不出来时退回原始定位记录，不抛。
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { API_BASE, apply } from '../lib/index.js'
import { PaperRepository } from '../lib/storage.js'
import { tempRoot, waitForQuietRuntime } from './helpers.mjs'

const COLD = 'c'.repeat(64)
const HOT = 'a'.repeat(64)
const BROKEN = 'd'.repeat(64)

function host(config) {
  const routes = new Map()
  apply({
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    on: () => () => {},
    inject(names, callback) {
      if (names.includes('connection')) callback({ connection: { fetch: { register(route) { routes.set(route.path, route) } } } })
      if (names.includes('tools')) callback({ tools: { register() {} } })
    },
  }, config)
  const call = async (method, path, body) => {
    const [route] = path.split('?')
    const response = await routes.get(`${API_BASE}${route}`).fetch(new Request(`http://127.0.0.1${API_BASE}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  return { get: path => call('GET', path), post: (path, body) => call('POST', path, body), routes }
}

/** 一个可读的 sidecar 篇：Markdown（带块标记）、目录、manifest、PDF 壳。 */
async function seedSidecar(runtime, id, { pdfName, title, withManifest = true }) {
  const dir = join(runtime, 'library', id)
  await mkdir(dir, { recursive: true })
  const files = {
    markdown: 'paper.md',
    outline: 'paper.outline.md',
    manifest: 'paper.dsh-paper.json',
  }
  await writeFile(join(dir, files.markdown), '<!-- b:p1-h1 -->\n# 标题\n')
  await writeFile(join(dir, files.outline), '- 标题 [b:p1-h1 .. b:p1-h1]\n')
  if (withManifest) {
    await writeFile(join(dir, files.manifest), JSON.stringify({
      schemaVersion: 2,
      documentId: id,
      pdfNameAtParse: pdfName,
      files: { markdown: files.markdown, outline: files.outline },
      metadata: { title, authors: ['Hanxiang Chao'] },
      updatedAt: '2026-01-01T00:00:00.000Z',
    }, null, 2) + '\n')
  }
  return {
    id,
    pdfPath: join(dir, 'paper.pdf'),
    artifact: {
      kind: 'sidecar',
      base: 'pdf-directory',
      markdownPath: files.markdown,
      outlinePath: files.outline,
      manifestPath: files.manifest,
    },
  }
}

test('冷记录仍然读到 manifest：pdfName 与 title 只在清单里', async t => {
  const root = tempRoot(t, 'dsh-paper-cold-hydrate-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const cold = await seedSidecar(runtime, COLD, {
    pdfName: 'Hanxiang Chao et al. - 2026 - STALE- Can LLM Agents Know.pdf',
    title: 'STALE: Can LLM Agents Know When Their Memories Are No Longer Valid',
  })
  // writeArchivedRecord 对 sidecar 只留 { id, pdfPath, artifact } —— pdfName 不在里面。
  await repository.writeArchivedRecord(cold)

  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200)
  const items = response.body.items
  assert.equal(items.length, 1, '冷记录要出现在库列表里')
  const item = items[0]
  assert.equal(item.documentId, COLD)
  assert.equal(item.pdfName, 'Hanxiang Chao et al. - 2026 - STALE- Can LLM Agents Know.pdf', 'pdfName 必须来自 manifest')
  assert.equal(item.title, 'STALE: Can LLM Agents Know When Their Memories Are No Longer Valid', 'title 必须来自 manifest')
  assert.deepEqual(item.authors, ['Hanxiang Chao'])
  assert.equal(item.readable, true)
  await waitForQuietRuntime(runtime)
})

// 🔴 F04：整理只搬定位索引，不重写随 PDF 走的权威清单。
//
// 实测形状：updateMetadata 已把新事实写进 manifest，state 提交失败留下**陈旧热记录**；
// 之后的 compact 用那份热记录调 writeArchivedDocument，把旧题名写回 manifest ——
// 一次本可恢复的索引写失败，就此固化成事实回退。
test('compact 不从陈旧热记录倒灌 manifest', async t => {
  const root = tempRoot(t, 'dsh-paper-compact-authority-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  const id = 'e'.repeat(64)
  const locator = await seedSidecar(runtime, id, {
    pdfName: 'Author - 2026 - Correct title.pdf',
    title: 'Correct authoritative title',
  })
  await repository.update(state => {
    // 热记录停在旧题名上 —— 就是"manifest 已成功、state 提交失败"留下的那一份。
    state.documents[id] = { ...locator, pdfName: 'Author - 2026 - Correct title.pdf', title: 'Old indexed title', hidden: true }
    // 用**默认**淘汰阈值触发整理：再补 200 条更新的隐藏记录，目标这条才会被选中。
    for (let index = 0; index < 200; index += 1) {
      const filler = index.toString(16).padStart(64, '0')
      state.documents[filler] = {
        id: filler,
        pdfName: `filler-${index}.pdf`,
        hidden: true,
        readyAt: new Date(Date.UTC(2026, 1, 1, 0, 0, index)).toISOString(),
      }
    }
  })

  const report = await repository.compact()
  assert.equal(report.archivedDocuments, 1, '默认阈值下正好淘汰这一条')

  const cold = await repository.archivedDocument(id)
  assert.equal(cold.title, 'Correct authoritative title', '归档后的事实必须以权威清单为准')
  const manifest = JSON.parse(await readFile(join(runtime, 'library', id, 'paper.dsh-paper.json'), 'utf8'))
  assert.equal(manifest.metadata.title, 'Correct authoritative title', '整理不得重写随 PDF 走的清单')
})

test('同时存在于热表与 archive 的记录只出现一次', async t => {
  const root = tempRoot(t, 'dsh-paper-cold-dedupe-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  // 热记录：与 compact() 之后的状态一致 —— 热表里还在，archive 里也复制了一份。
  await repository.update(state => {
    state.documents[HOT] = { id: HOT, pdfName: 'hot.pdf', pdfPath: join(runtime, 'library', HOT, 'hot.pdf'), hidden: false }
  })
  const archived = await seedSidecar(runtime, HOT, { pdfName: 'hot.pdf', title: '热记录' })
  await repository.writeArchivedRecord(archived)

  assert.equal((await repository.rawArchivedDocuments()).length, 1)
  assert.deepEqual(await repository.rawArchivedDocuments({ excludeIds: new Set([HOT]) }), [])

  const api = host({ runtimeDir: runtime })
  const items = (await api.get('/library')).body.items
  assert.equal(items.length, 1, '同一篇不能因为同时在两处就列两遍')
  assert.equal(items[0].documentId, HOT)
  assert.equal(items[0].pdfName, 'hot.pdf', '热记录用热表里的字段，不被 archive 那份覆盖')
  await waitForQuietRuntime(runtime)
})

test('冷记录的 manifest 读不出来时退回定位记录，不抛', async t => {
  const root = tempRoot(t, 'dsh-paper-cold-broken-')
  const runtime = join(root, 'runtime')
  const repository = new PaperRepository(runtime)
  // 没有 manifest 文件的 sidecar：readDocumentManifest 会抛，库列表必须原样降级。
  const broken = await seedSidecar(runtime, BROKEN, { pdfName: 'broken.pdf', title: '丢了清单', withManifest: false })
  await repository.writeArchivedRecord(broken)

  const api = host({ runtimeDir: runtime })
  const response = await api.get('/library')
  assert.equal(response.status, 200, '一条坏记录不该让整库打不开')
  const items = response.body.items
  assert.equal(items.length, 1)
  assert.equal(items[0].documentId, BROKEN)
  assert.equal(items[0].pdfName, '', '读不到清单就没有 pdfName，但记录本身要在')
  await waitForQuietRuntime(runtime)
})
