import assert from 'node:assert/strict'
import test from 'node:test'
import { createPrimitivesStub, createReactStub, loadClient } from './helpers.mjs'

test('选区与释义使用正文公式渲染器，同时保留普通文字的星号、尖括号与链接字面量', () => {
  const primitives = createPrimitivesStub()
  const { renderSelectionText, glossRow } = loadClient(createReactStub(), primitives).client
  const plain = '*原话* <tag> [链接](url)'
  assert.equal(renderSelectionText(plain), plain)
  const input = plain + ' 状态 $S_{t}$，信念 $v_t(a) \\mid a \\in \\mathcal{A}$'
  const preview = renderSelectionText(input)
  assert.equal(preview.type, primitives.MarkdownText)
  assert.match(preview.props.text, /\\\*原话\\\* \\<tag\\>/)
  assert.ok(preview.props.text.includes('$v_t(a) \\mid a \\in \\mathcal{A}$'))
  assert.equal(glossRow({ state: 'ready', zh: input }).children[0].props.text, preview.props.text)
  assert.ok(renderSelectionText('式子 $$x^2 + y^2$$').props.text.includes('$$x^2 + y^2$$'))
})

test('提取 KaTeX 文字时只读克隆，以 TeX 源代替无障碍与可视两棵树', () => {
  const { formulaSelectionText } = loadClient(createReactStub()).client
  let replaced = null
  const original = {
    textContent: '状态 StS_{t}St',
    cloneNode(deep) {
      assert.equal(deep, true)
      return {
        get textContent() { return `状态 ${replaced}` },
        querySelectorAll(selector) {
          assert.equal(selector, '.katex')
          return [{
            querySelector: query => ({ textContent: query.startsWith('annotation') ? 'S_{t}' : 'St' }),
            replaceWith: text => { replaced = text },
          }]
        },
      }
    },
  }
  assert.equal(formulaSelectionText(original), '状态 $S_{t}$')
  assert.equal(original.textContent, '状态 StS_{t}St', '不修改正文 DOM 或浏览器选区')
})

test('旧引擎没有 Range 克隆能力时仍走原有选区捕获路径', () => {
  const { selectionTextInBlock } = loadClient(createReactStub()).client
  assert.equal(selectionTextInBlock(null, {}), null)
  assert.equal(selectionTextInBlock({ rangeCount: 1, getRangeAt: () => ({}) }, { cloneNode() {} }), null)
})

test('只点击公式形成的光标不应扩成公式选区', () => {
  const { selectionTextInBlock } = loadClient(createReactStub()).client
  const range = { collapsed: true, intersectsNode() { throw new Error('不应继续扩选') } }
  const result = selectionTextInBlock({ rangeCount: 1, getRangeAt: () => ({ cloneRange: () => range }) }, { cloneNode() {} })
  assert.equal(result.quote, '')
})
