/**
 * 来源识别层：从 PDF 首页文本认出 arXiv 编号。
 *
 * 用例按「真实版式长什么样」来写：NeurIPS 的水印、ICLR 的「Published as a conference paper」
 * 没有水印、pdftotext 把编号在换行处断开、以及首页出现别人的编号（这时必须放弃而不是猜）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { arxivIdFromLines, arxivIdOf } from '../lib/arxiv-id.js'

/** 造一页逐行文本；行内容按传入顺序拼。 */
function linesOf(page, texts) {
  return texts.map((text) => ({ page, text }))
}

test('arxivIdFromLines：认 NeurIPS 首页那行水印，带版本号', () => {
  const id = arxivIdFromLines(linesOf(1, [
    'AgentPoison: Red-teaming LLM Agents via Poisoning Memory or Knowledge Bases',
    'arXiv:2407.12784v1  [cs.CL]  14 Jul 2024',
  ]))
  assert.deepEqual(id, { id: '2407.12784', version: 'v1', idWithVersion: '2407.12784v1', raw: 'arXiv:2407.12784v1' })
})

test('arxivIdFromLines：没有版本号时给空串，不是 undefined', () => {
  const id = arxivIdFromLines(linesOf(1, ['arXiv:2304.03442 [cs.AI]']))
  assert.equal(id.version, '')
  assert.equal(id.idWithVersion, '2304.03442')
})

test('arxivIdFromLines：大小写与冒号后的空白都不影响', () => {
  assert.equal(arxivIdOf(linesOf(1, ['ARXIV:   2407.12784'])), '2407.12784')
  assert.equal(arxivIdOf(linesOf(1, ['arXiv : 2407.12784v3'])), '2407.12784v3')
})

test('arxivIdFromLines：编号在换行处被截断时仍能拼回来', () => {
  // pdftotext 的 bbox 模式按位置切行，竖排水印常被切成两行。
  assert.equal(arxivIdOf(linesOf(1, ['arXiv:2407.', '12784v1', '[cs.CL]'])), '2407.12784v1')
  // 点号两侧都被空白包围的情况（双栏排版挤压）。
  assert.equal(arxivIdOf(linesOf(1, ['arXiv: 2504 . 19413'])), '2504.19413')
})

test('arxivIdFromLines：版本号写成 v 2 时归一成 v2', () => {
  assert.equal(arxivIdOf(linesOf(1, ['arXiv:2504.19413 v 2'])), '2504.19413v2')
})

test('arxivIdFromLines：只看第一页——第二页的编号是引用别人的', () => {
  assert.equal(arxivIdFromLines(linesOf(2, ['arXiv:2407.12784v1'])), null)
  assert.equal(arxivIdOf([{ page: 2, text: 'arXiv:2407.12784v1' }]), '')
})

test('arxivIdFromLines：首页两个不同编号时放弃，不猜', () => {
  assert.equal(arxivIdFromLines(linesOf(1, ['arXiv:2407.12784v1', 'compare arXiv:2504.19413v2'])), null)
})

test('arxivIdFromLines：同一编号出现多次时取第一次', () => {
  const id = arxivIdFromLines(linesOf(1, ['arXiv:2407.12784v1', 'again arXiv:2407.12784v1']))
  assert.equal(id.idWithVersion, '2407.12784v1')
  assert.equal(id.raw, 'arXiv:2407.12784v1')
})

test('arxivIdFromLines：月份不合法（2613）不算编号', () => {
  assert.equal(arxivIdFromLines(linesOf(1, ['arXiv:2613.12345'])), null)
  // 同一页里另一个合法编号仍然认。
  assert.equal(arxivIdOf(linesOf(1, ['arXiv:2613.12345', 'arXiv:2603.19935v2'])), '2603.19935v2')
})

test('arxivIdFromLines：旧式分类编号也认', () => {
  assert.equal(arxivIdOf(linesOf(1, ['arXiv:hep-th/9901001v1'])), 'hep-th/9901001v1')
  assert.equal(arxivIdOf(linesOf(1, ['arXiv:cs/0112017'])), 'cs/0112017')
})

test('arxivIdFromLines：出版版首页没有水印时返回 null（ICLR 那种）', () => {
  assert.equal(arxivIdFromLines(linesOf(1, [
    'Published as a conference paper at ICLR 2025',
    'LONGMEMEVAL: BENCHMARKING CHAT ASSISTANTS ON LONG-TERM INTERACTIVE MEMORY',
  ])), null)
})

test('arxivIdFromLines：输入异常一律 null，不抛错', () => {
  assert.equal(arxivIdFromLines(null), null)
  assert.equal(arxivIdFromLines(undefined), null)
  assert.equal(arxivIdFromLines([]), null)
  assert.equal(arxivIdFromLines(['arXiv:2407.12784']), null)
  assert.equal(arxivIdOf(null), '')
})

test('arxivIdFromLines：没有 page 字段的行按第一页算（宽松兜底）', () => {
  assert.equal(arxivIdOf([{ text: 'arXiv:2407.12784v1' }]), '2407.12784v1')
})

test('arxivIdFromLines：水印与别的文字同行时也能取出来', () => {
  assert.equal(arxivIdOf(linesOf(1, ['Preprint. Under review.  arXiv:2405.14831v2  [cs.IR]  23 May 2024'])), '2405.14831v2')
})
