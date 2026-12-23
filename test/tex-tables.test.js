/**
 * 表格层：列格式解析、行/列切分、合并单元格、HTML 转义。
 *
 * 用例都盯着会静默出错的点：合并单元格里的与号不能被当列分隔、行尾的垂直间距不能
 * 变成一列、排版命令不能漏进单元格文本。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { columnCountOf, tabularToHtml } from '../lib/tex-tables.js'
import { tableToGfm } from '../lib/table-gfm.js'

const B = String.fromCharCode(92)
const ROW = B + B

test('columnCountOf：对齐字母、竖线、定宽列与星号重复', () => {
  assert.equal(columnCountOf('ll'), 2)
  assert.equal(columnCountOf('|l|c|r|'), 3)
  assert.equal(columnCountOf('p{3cm}l'), 2)
  assert.equal(columnCountOf('@{}l@{}'), 1)
  assert.equal(columnCountOf('*{3}{c}'), 3)
  assert.equal(columnCountOf(''), 0)
})

test('tabularToHtml：普通表格按行列产出 td', () => {
  const body = 'a & b ' + ROW + ' c & d '
  const { html, rows, columns } = tabularToHtml(body, { columnSpec: 'll' })
  assert.equal(rows, 2)
  assert.equal(columns, 2)
  assert.equal(html, '<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>')
})

test('tabularToHtml：横线类排版命令不产出内容', () => {
  const body = B + 'toprule a & b ' + ROW + ' ' + B + 'midrule c & d ' + ROW + ' ' + B + 'bottomrule'
  const { html } = tabularToHtml(body, { columnSpec: 'll' })
  assert.doesNotMatch(html, /rule/)
  assert.match(html, /<td>a<\/td>/)
})

test('tabularToHtml：multicolumn 吃掉合并列，内容里的与号不外泄', () => {
  const body = B + 'multicolumn{2}{c}{合并 & 内容} ' + ROW + ' x & y '
  const { html, columns } = tabularToHtml(body, { columnSpec: 'll' })
  assert.match(html, /<td colspan="2">合并 &amp; 内容<\/td>/)
  // 第二行两列，第一行靠 colspan 补满两列。
  assert.equal(columns, 2)
})

test('tabularToHtml：multirow 产出 rowspan', () => {
  const body = B + 'multirow{2}{*}{跨行} & b ' + ROW + ' & c '
  const { html } = tabularToHtml(body, { columnSpec: 'll' })
  assert.match(html, /<td rowspan="2">跨行<\/td>/)
})

test('tabularToHtml：行尾的垂直间距不会变成一列', () => {
  const body = 'a & b ' + ROW + '[2pt] c & d '
  const { html, columns } = tabularToHtml(body, { columnSpec: 'll' })
  assert.equal(columns, 2)
  assert.doesNotMatch(html, /2pt/)
})

test('tabularToHtml：HTML 特殊字符被转义', () => {
  const body = 'a<b & c>d '
  const { html } = tabularToHtml(body)
  assert.match(html, /&lt;b/)
  assert.match(html, /c&gt;d/)
})

test('tabularToHtml：空表与零列返回空 html（调用方据此保留 MinerU 那一份）', () => {
  assert.equal(tabularToHtml('').html, '')
  assert.equal(tabularToHtml(B + 'hline').html, '')
})

test('tabularToHtml：产出的 HTML 能被 tableToGfm 转回 Markdown（同构契约）', () => {
  const body = 'memory & 4096 ' + ROW + ' speed & fast '
  const { html } = tabularToHtml(body, { columnSpec: 'll' })
  const gfm = tableToGfm(html)
  assert.equal(gfm, ['| memory | 4096 |', '| --- | --- |', '| speed | fast |'].join(String.fromCharCode(10)))
})
