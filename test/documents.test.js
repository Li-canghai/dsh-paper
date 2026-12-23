import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { inspectPdf } from '../lib/documents.js'

import { REMOVE_OPTIONS } from './helpers.mjs'

/**
 * 入库前的文件检查（D183）。
 *
 * 这一组盯的是「换台机器/换批文件还能不能加进来」——本机恰好没遇到的问题：
 *   1. 文件头不在第 0 字节（规范允许，扫描仪/部分排版工具会这么导出）；
 *   2. 从资源管理器「复制文件地址」粘进来的路径带成对引号；
 *   3. 路径首尾带空白时，校验用 trim 过的值、打开用的却是原值。
 */
const PDF_BODY = '%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-paper-inspect-'))
  // 清理带重试：见 helpers.mjs 的 REMOVE_OPTIONS。
  t.after(() => rm(dir, REMOVE_OPTIONS))
  return dir
}

test('inspectPdf 接受文件头前带垃圾字节的 PDF（规范窗口 1024 字节）', async t => {
  const dir = await workspace(t)
  const good = join(dir, 'junk-prefix.pdf')
  await writeFile(good, Buffer.concat([Buffer.alloc(300, 0x20), Buffer.from(PDF_BODY)]))
  const info = await inspectPdf(good)
  assert.equal(info.name, 'junk-prefix.pdf')
  assert.equal(info.hash.length, 64, '哈希照算')
  assert.ok(info.size > 0)

  // 窗口之外的头不算数：否则任何文件只要后面藏一串 %PDF- 都能混进来。
  const late = join(dir, 'too-late.pdf')
  await writeFile(late, Buffer.concat([Buffer.alloc(2048, 0x20), Buffer.from(PDF_BODY)]))
  await assert.rejects(inspectPdf(late), /文件内容不是有效 PDF/)
})

test('inspectPdf 容忍粘贴带来的成对引号与首尾空白', async t => {
  const dir = await workspace(t)
  const pdf = join(dir, 'a.pdf')
  await writeFile(pdf, PDF_BODY)
  assert.equal((await inspectPdf('"' + pdf + '"')).path, pdf, '资源管理器「复制文件地址」带引号')
  assert.equal((await inspectPdf("'" + pdf + "'")).path, pdf, '单引号同样处理')
  assert.equal((await inspectPdf(pdf + '  ')).path, pdf, '尾随空白不该变成文件名的一部分')
  assert.equal((await inspectPdf('\r\n' + pdf + ' \r\n')).path, pdf)
  // 只有一端的引号不剥：那是畸形输入，宁可报「必须是绝对路径」。
  await assert.rejects(inspectPdf('"' + pdf), /绝对路径/)
})

test('inspectPdf 仍然拒绝目录、非 PDF 与不存在的文件', async t => {
  const dir = await workspace(t)
  const folder = join(dir, 'folder.pdf')
  await mkdir(folder)
  await assert.rejects(inspectPdf(folder), /所选路径不是文件/)
  await assert.rejects(inspectPdf(join(dir, 'note.txt')), /只能添加 PDF 文件/)
  await assert.rejects(inspectPdf(join(dir, 'missing.pdf')), /ENOENT/)
  await assert.rejects(inspectPdf(''), /请输入 PDF 的绝对路径/)
  await assert.rejects(inspectPdf('relative.pdf'), /绝对路径/)
})
