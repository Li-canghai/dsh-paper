import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { CITATION_FORMATS, createLibraryTool } from '../lib/library-tool.js'
import { createToolHost } from '../lib/tool-host.js'
import { hashFile } from '../lib/documents.js'
import { PaperRepository } from '../lib/storage.js'
import { parseBibliography } from '../lib/bibliography-formats.js'

/**
 * 「工具层给的引用格式，宿主层认不认」——**这个文件存在的唯一理由是一次真实死锁**：
 *
 *   `library-tool.js` 的 enum 写的是 `gb7714`，而 `tool-host.js` 的 exportFor 只认
 *   `gb-t-7714`。于是**两个值都取不到结果**：
 *     传 `gb7714`   → 工具层放行 → 宿主层抛「引用格式必须是 gb-t-7714」
 *     传 `gb-t-7714` → 工具层的 enum 先把它拒掉
 *   GB/T 7714 是中文综述的标准格式，等于该格式完全不可用。
 *
 * 为什么两层各自的测试都是绿的：工具层只测「非法值被拦」，宿主层只测「gb-t-7714 能生成」，
 * **没人把工具层放行的值真的喂给宿主层**。所以这里枚举 CITATION_FORMATS 逐个走通。
 *
 * 拼写一旦再分叉，这条用例立刻红 —— 它不关心具体拼写是什么，只要求两边是同一个。
 */

const roots = []
after(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

async function makeHost(extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-paper-citation-'))
  roots.push(root)
  const pdfPath = join(root, 'paper.pdf')
  await writeFile(pdfPath, '%PDF-1.7 citation seam bytes')
  await writeFile(join(root, 'paper.md'), '# MemConflict\n\n正文\n')
  const documentId = await hashFile(pdfPath)
  const repository = new PaperRepository(join(root, 'runtime'))
  await repository.update(state => {
    // 🔴 必须是 sidecar 形状：exportFor 先过「有没有可用 Markdown」这道门，
    // 而 markdownPath 只有经 documentPaths() 才从 artifact 解出来。
    state.documents[documentId] = {
      id: documentId,
      pdfName: 'Zhen Tao et al. - 2026 - MemConflict - Evaluating Long-Term Memory Systems.pdf',
      pdfPath,
      title: 'MemConflict: Evaluating Long-Term Memory Systems Under Memory Conflicts',
      authors: ['Zhen Tao', 'Jinxiang Zhao'],
      year: '2026',
      hidden: false,
      ...extra,
      artifact: {
        kind: 'sidecar', base: 'pdf-directory',
        markdownPath: 'paper.md', outlinePath: 'paper.outline.md', manifestPath: 'paper.json',
      },
    }
  })
  const host = createToolHost({
    ctx: { logger: { info() {}, warn() {}, error() {} }, get: () => undefined },
    root: join(root, 'runtime'),
    repository,
    // exportFor 只读记录 + 块列表，这两样给空的就够拼引用。
    readerDocumentOf: async (state, id) => state.documents[id],
    readerBlocksOf: async () => ({ blocks: [] }),
    readerMarksOf: async () => ({ marks: [], threads: [] }),
    outlineTextOf: async () => '',
    exportAssetsOf: async () => ({}),
    mergeReaderBlocks: blocks => blocks,
  })
  return { host, documentId }
}

test('工具层放行的每一个引用格式，宿主层都必须认（gb7714 死锁的回归）', async () => {
  const { host, documentId } = await makeHost()
  // 直接打宿主层：这是工具层最终会把 format 原样送去的地方。
  for (const format of CITATION_FORMATS) {
    const result = await host.exportFor(documentId, 'citation', format)
    assert.equal(result.format, format)
    assert.ok(typeof result.text === 'string' && result.text.trim() !== '', `${format} 应产出非空引用`)
  }
  // GB/T 7714 必须真的产出中文格式的那一套（不是退化成了 bibtex）。
  const gb = await host.exportFor(documentId, 'citation', 'gb-t-7714')
  assert.match(gb.text, /MemConflict/)
  assert.match(gb.text, /2026/, '年份要出现')
  assert.doesNotMatch(gb.text, /@article/, 'GB/T 7714 不是 bibtex 形状')
})

// 🔴 书目字段（刊名 / 卷期页 / 类型 / DOI）以前**从来没被传给渲染器** ——
// `citationFields` 读的就是这几个键，而 `exportFor` 只传了 title/authors/year/url/doi。
// 于是哪怕记录里有刊名，GB/T 也永远出不了 `[J]` 与刊名。
// 现在走 `bibliographyOf`（记录 → manifest → 原始记录，只取非空），有就带上、没有就不写。
test('记录里有的书目字段会进引用：刊名 / 类型 / DOI', async () => {
  // 直接改记录：模拟从出版方元数据补齐过的一篇（真实库现在没有这些字段，通路要先接通）。
  const { host, documentId } = await makeHost({
    bibliography: {
      publicationTitle: 'ACM Transactions on Information Systems',
      volume: '44',
      issue: '2',
      pages: '1-37',
      itemType: 'article',
      doi: '10.1145/3748302',
    },
  })
  const gb = await host.exportFor(documentId, 'citation', 'gb-t-7714')
  assert.match(gb.text, /\[J(?:\/OL)?\]/, '期刊类型由 CSL 样式排版')
  assert.match(gb.text, /ACM Transactions on Information Systems/, '刊名要出现')
  assert.match(gb.text, /44/, '卷号要出现')
  assert.match(gb.text, /10\.1145\/3748302/, 'DOI 优先于 URL')
  const bib = await host.exportFor(documentId, 'citation', 'bibtex')
  assert.match(bib.text, /journal = \{ACM Transactions on Information Systems\}/)
  assert.match(bib.text, /doi = \{10\.1145\/3748302\}/)
})

// 🔴 引用里的地址以前只取**旧顶层字段** `sourceUrl`（审查 F29）。书目层的 `url` —— 手工修正
// 写在那里，`get` / `meta` 与阅读器「网址」行显示的也是它 —— 在 BibTeX 与 GB/T 里一个字都不出现。
// 同一条记录在界面上写着改好的网址、导出的引用却指着另一个，比缺地址更糟。
test('引用地址取有效书目：手工修正生效、DOI 优先、显式清空不被绕回', async () => {
  const fixed = await makeHost({ bibliography: { url: 'https://publisher.example/paper' } })
  for (const format of ['bibtex', 'gb-t-7714', 'apa']) {
    const out = await fixed.host.exportFor(fixed.documentId, 'citation', format)
    assert.match(out.text, /publisher\.example\/paper/, format + ' 要用书目里的网址')
  }
  // DOI 在场时仍以 DOI 为准（DOI 是稳定标识，URL 会烂）。
  const both = await makeHost({ bibliography: { url: 'https://publisher.example/paper', doi: '10.1/xyz' } })
  const gb = await both.host.exportFor(both.documentId, 'citation', 'gb-t-7714')
  assert.match(gb.text, /10\.1\/xyz/)
  assert.doesNotMatch(gb.text, /publisher\.example/, 'DOI 在场时不写网址')
  // 显式清空：一个字都不写，也不能从 sourceUrl 绕回来。
  const cleared = await makeHost({ sourceUrl: 'https://arxiv.org/abs/2401.00001', bibliography: { url: '' }, clearedMetadata: ['url'] })
  const clearedBib = await cleared.host.exportFor(cleared.documentId, 'citation', 'bibtex')
  assert.doesNotMatch(clearedBib.text, /arxiv\.org/, '清空后的地址不得出现在引用里')
  // 只有旧字段（书目层没记过 url）时照旧给 sourceUrl：老记录不能因为这条改动丢掉地址。
  const legacy = await makeHost({ sourceUrl: 'https://arxiv.org/abs/2401.00002' })
  const legacyBib = await legacy.host.exportFor(legacy.documentId, 'citation', 'bibtex')
  assert.match(legacyBib.text, /arxiv\.org\/abs\/2401\.00002/)
})

test('工具层把 format 原样交给宿主，中途不改写拼写', async () => {
  const { host, documentId } = await makeHost()
  const seen = []
  const items = [{
    documentId,
    pdfName: 'p.pdf',
    available: true,
    title: 'MemConflict',
    authors: ['Zhen Tao'],
    year: '2026',
    item: {},
  }]
  const tool = createLibraryTool({
    view: async () => ({ library: { collections: [] }, items }),
    // 工具层调用宿主的真实路径；记下它到底传了什么。
    run: request => {
      seen.push(request.format)
      return host.runLibraryRequest({ ...request, documentId, documentIds: [documentId] })
    },
  })
  for (const format of CITATION_FORMATS) {
    const value = await tool.execute({ action: 'citation', paper: documentId, format })
    assert.equal(value.ok, true, `${format} 应成功，收到：${JSON.stringify(value).slice(0, 200)}`)
  }
  assert.deepEqual(seen, [...CITATION_FORMATS], '传下去的就是 enum 里那些值，一个字都不改')
})
// 🔴 书名必须真的从记录走到渲染器：渲染器认得 `[M]//书名` 还不够，
//   中间那层 `exportFor` 只传 title/authors/year/url/doi 的话，书章永远渲染成整本专著。
test('记录里的书名进 GB/T 的析出位置，arXiv 预印本给 [EB/OL]', async () => {
  const chapter = await makeHost({
    bibliography: {
      itemType: 'chapter',
      publicationTitle: 'Frontiers in Artificial Intelligence and Applications',
      publisher: 'IOS Press',
      doi: '10.3233/FAIA251160',
    },
  })
  const gb = await chapter.host.exportFor(chapter.documentId, 'citation', 'gb-t-7714')
  assert.match(gb.text, /\[M(?:\/OL)?\]\/\/Frontiers in Artificial Intelligence and Applications/, '书名写在 // 之后')
  assert.match(gb.text, /IOS Press/, '出版者仍然出现')
  const bib = await chapter.host.exportFor(chapter.documentId, 'citation', 'bibtex')
  assert.equal((await parseBibliography(bib.text, 'bibtex'))[0].type, 'chapter', '书章类型在标准格式往返后保留')
  assert.equal((await parseBibliography(bib.text, 'bibtex'))[0]['container-title'], 'Frontiers in Artificial Intelligence and Applications')

  const preprint = await makeHost({ bibliography: { publicationTitle: 'arXiv', doi: '10.48550/arXiv.2502.12110' } })
  const gb2 = await preprint.host.exportFor(preprint.documentId, 'citation', 'gb-t-7714')
  assert.match(gb2.text, /\[EB\/OL\]/, '没有出版类型但有 DOI → 联机电子资源')
  assert.doesNotMatch(gb2.text, /\[J\]|\[C\]|\[M\]/, '不猜一个假的出版类型')
})
