import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { rebuildIndex, readManifest } from '../lib/search-index.js'
import { tempRoot } from './helpers.mjs'

/**
 * 中文查询按篇跳过：manifest 的 `cjk` 位必须如实反映正文里有没有 CJK。
 *
 * 🔴 这条是「中文查询不是全库扫描」这个结论的**唯一依据**。文档里写着「已跳过 89% 的正文」，
 * 若这个位算错（漏标成 false），那些篇会被静默跳过 —— 搜索少返回结果，不报错、不提示。
 * 所以判据打在两边：含中文的篇必须 `cjk: true`，纯英文的篇必须 `cjk: false`。
 */

async function corpus(root) {
  const md = join(root, 'md')
  await mkdir(md, { recursive: true })
  const documents = []
  // 三种正文：纯英文、中文、中英混排。混排最容易漏标。
  const bodies = [
    '<!-- b:b0 -->\nattention is all you need, transformer encoder decoder.',
    '<!-- b:b0 -->\n注意力机制在长文本上的表现并不稳定，需要进一步研究。',
    '<!-- b:b0 -->\n本文提出 Transformer，它在 WMT 上取得 state of the art。',
  ]
  for (const [index, body] of bodies.entries()) {
    const markdownPath = join(md, index + '.md')
    await writeFile(markdownPath, body + '\n' + body + '\n')
    documents.push({ documentId: index.toString(16).padStart(64, '0'), markdownPath, pdfName: 'P' + index, title: 'T' + index })
  }
  return documents
}

test('manifest 的 cjk 位如实反映正文：纯英文 false，中文与混排 true', async t => {
  const root = tempRoot(t, 'dsh-paper-cjk-skip-')
  const documents = await corpus(root)
  await rebuildIndex({ root, documents })
  const manifest = await readManifest(root)
  assert.equal(manifest.docs[documents[0].documentId].cjk, false, '纯英文正文必须标 false，否则中文查询白扫它')
  assert.equal(manifest.docs[documents[1].documentId].cjk, true, '中文正文必须标 true，否则它会被中文查询跳过')
  assert.equal(manifest.docs[documents[2].documentId].cjk, true, '中英混排也必须标 true —— 只认 ASCII 会把这类篇漏掉')
})
