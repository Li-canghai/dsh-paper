import assert from 'node:assert/strict'
import test from 'node:test'

import { loadClient } from './helpers.mjs'

/**
 * 「浏览文件」回执（D182）。
 *
 * 这组用例守的是**一条会静默出错的体验**：宿主按选择窗口返回的数组逐篇 /add，
 * 成功时侧栏原先一个字都不说，用户只能对着「全库列表」判断进了几篇 ——
 * 于是「只选了一篇，却好像整个文件夹都入库了」成了必然的误读。
 */
function addReport() {
  const { client } = loadClient({
    createElement: () => null,
    useState: () => {},
    useCallback: () => () => {},
    useEffect: () => {},
  })
  assert.equal(typeof client.addReport, 'function', '选文件回执必须是可单测的纯函数')
  return client.addReport
}

test('addReport 点名进了哪几篇', () => {
  const report = addReport()
  assert.deepEqual(report({ added: ['C:\\p\\a.pdf'] }), { notice: '已添加 1 篇：a.pdf', error: '' })
  assert.deepEqual(report({ added: ['C:\\p\\a.pdf', 'C:/p/b.pdf'] }), { notice: '已添加 2 篇：a.pdf、b.pdf', error: '' })
})

test('addReport 取消选择时什么都不说', () => {
  const report = addReport()
  assert.deepEqual(report({ added: [], failures: [] }), { notice: '', error: '' })
  assert.deepEqual(report({}), { notice: '', error: '' }, '缺参也不能炸')
})

test('addReport 多选时只列前三篇，数量说的是全部', () => {
  const report = addReport()
  const added = ['C:\\p\\a.pdf', 'C:\\p\\b.pdf', 'C:\\p\\c.pdf', 'C:\\p\\d.pdf', 'C:\\p\\e.pdf']
  assert.equal(report({ added }).notice, '已添加 5 篇：a.pdf、b.pdf、c.pdf 等 5 篇')
})

test('addReport 部分失败：回执只点名加进来的，错误块逐条点名（最多 5 条）', () => {
  const report = addReport()
  const failures = [
    { path: 'C:\\p\\b.pdf', error: '只能添加 PDF 文件' },
    { path: 'C:\\p\\c.pdf', error: '文件内容不是有效 PDF' },
  ]
  assert.deepEqual(report({ added: ['C:\\p\\a.pdf'], failures }), {
    notice: '已添加 1 篇：a.pdf，2 篇没能加入（见下方）',
    error: '以下 PDF 没能加入：\nb.pdf：只能添加 PDF 文件\nc.pdf：文件内容不是有效 PDF',
  })
  const many = Array.from({ length: 8 }, (unused, index) => ({ path: `C:\\p\\x${index}.pdf`, error: '坏文件' }))
  const capped = report({ added: [], failures: many })
  assert.equal(capped.notice, '', '一篇都没进来时不出「已添加」')
  assert.equal(capped.error.split('\n').length, 1 + 5 + 1, '5 条明细 + 标题 + 折叠那一句')
  assert.match(capped.error, /…另有 3 篇/)
})

test('addReport 全部失败时不出「已添加 N 篇」', () => {
  const report = addReport()
  const result = report({ added: [], failures: [{ path: 'C:\\p\\a.pdf', error: '所选路径不是文件' }] })
  assert.equal(result.notice, '')
  assert.equal(result.error, '以下 PDF 没能加入：\na.pdf：所选路径不是文件')
})
