import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { bibliographyOf } from '../lib/bibliography.js'
import { readDocumentManifest, writePortableManifest } from '../lib/portable.js'
import { tempRoot } from './helpers.mjs'

test('书目信息只使用已记录字符串，空值回退，不接受其他字段', () => {
  const result = bibliographyOf({ doi: '', date: 2026 }, { doi: ' 10.1234/test ', abstract: 'Abstract', unknown: 'ignored' })
  assert.equal(result.doi, '10.1234/test')
  assert.equal(result.date, '')
  assert.equal(result.abstract, 'Abstract')
  assert.equal(result.unknown, undefined)
})

test('manifest 读写保留 DOI、日期和摘要，冷记录可恢复', async t => {
  const root = tempRoot(t), id = 'a'.repeat(64)
  const paths = { manifest: join(root,'paper.dsh-paper.json'), markdown: join(root,'paper.md'), outline: join(root,'paper.outline.md') }
  await writeFile(paths.markdown,'# Paper\n')
  await writeFile(paths.outline,'# Outline\n')
  await writePortableManifest({hash:id,name:'paper.pdf'},paths,{ bibliography:{doi:'10.1234/test',date:'2026-01-02',abstract:'Recorded abstract'} })
  const restored = await readDocumentManifest({ id, pdfPath: join(root,'paper.pdf'), artifact: {kind:'sidecar',manifestPath:'paper.dsh-paper.json',markdownPath:'paper.md',outlinePath:'paper.outline.md'} })
  assert.equal(restored.bibliography.doi,'10.1234/test')
  assert.equal(restored.bibliography.date,'2026-01-02')
  assert.equal(restored.bibliography.abstract,'Recorded abstract')
})
