/**
 * 测试替身自身的不变量。
 *
 * 🔴 替身就是客户端半的运行时（D97），**它不忠实的地方会把产品 bug 藏起来、
 * 也会把正确的产品代码判成错的**。实测踩过一次：`createReactStub` 原本只有一个全局
 * `hooks` 数组 + 一个游标，两个组件交替渲染时会互相覆盖对方的 hook ——
 * 症状是"同时挂主栏与右栏，右栏读到的 state 变成了主栏的"，
 * 而**产品代码是对的**。真 React 的 hook 是按组件实例分槽的，从不这样。
 *
 * 这一组把替身与真实 React 对齐的那几条钉住。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReactStub } from './helpers.mjs'

test('hook 按组件分槽:一个组件 setState 不影响另一个', () => {
  const React = createReactStub()
  let setA
  let setB
  const A = () => { const [value, set] = React.useState('a0'); setA = set; return { type: 'a', props: { value }, children: [] } }
  const B = () => { const [value, set] = React.useState('b0'); setB = set; return { type: 'b', props: { value }, children: [] } }

  assert.equal(React.render(A).props.value, 'a0')
  assert.equal(React.render(B).props.value, 'b0')

  // A 的更新只改 A；B 必须原封不动（真实 React 的语义）。
  setA('a1')
  assert.equal(React.render(A).props.value, 'a1')
  assert.equal(React.render(B).props.value, 'b0', 'A 的 setState 不该动到 B')

  setB('b1')
  assert.equal(React.render(B).props.value, 'b1')
  assert.equal(React.render(A).props.value, 'a1', 'B 的 setState 不该动到 A')
})

test('交替渲染不串槽:同一次渲染里两个组件各拿自己的 hook 序号', () => {
  const React = createReactStub()
  // 两个组件的 hook 数量**不同**：共用一份游标时，多的那个会把少的那个挤到别的槽上。
  const One = () => { const [v] = React.useState('one'); return { type: 'one', props: { v }, children: [] } }
  const Three = () => {
    const [a] = React.useState('A')
    const [b] = React.useState('B')
    const [c] = React.useState('C')
    return { type: 'three', props: { a, b, c }, children: [] }
  }
  for (let round = 0; round < 3; round += 1) {
    assert.deepEqual(React.render(One).props, { v: 'one' }, `第 ${round} 轮 One`)
    assert.deepEqual(React.render(Three).props, { a: 'A', b: 'B', c: 'C' }, `第 ${round} 轮 Three`)
  }
})

test('useRef 同样按组件分槽（ref 是组件私有的）', () => {
  const React = createReactStub()
  const A = () => { const ref = React.useRef(0); ref.current += 1; return { type: 'a', props: { n: ref.current }, children: [] } }
  const B = () => { const ref = React.useRef(100); ref.current += 1; return { type: 'b', props: { n: ref.current }, children: [] } }
  assert.equal(React.render(A).props.n, 1)
  assert.equal(React.render(B).props.n, 101, 'B 的 ref 不受 A 影响')
  assert.equal(React.render(A).props.n, 2, 'A 的 ref 跨渲染保持')
})
