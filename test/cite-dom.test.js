/**
 * 引用悬停的 DOM 装饰层（T25b）：跨文本节点包装与幂等。
 *
 * 这一层只能在**假 DOM** 上验：真实浏览器不在 CI 里，而它恰好是本功能最容易静默失效的地方
 * —— PDF 文字层逐字符渲染，每个 `.paper-pdf-char` 只装一个字符，在单个文本节点里
 * `indexOf('[23, 9]')` 永远不命中。跨节点这条路径**没有测试就等于没有实现**。
 *
 * 替身只实现 paintCiteSpans 真正用到的 API。多实现一个方法就是多一处与真实浏览器不一致。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createReactStub, loadClient } from './helpers.mjs'

const client = () => loadClient(createReactStub()).client

/** 一个文本节点。 */
const textNode = value => ({ nodeType: 3, nodeValue: value, parentNode: null })

/**
 * 造一个宿主节点（`.paper-pdf-block` 或正文段落）。
 *
 * @param {string[]} values 每个文本节点的内容；传多个字符串就是「逐字符渲染」的形态。
 * @param {string} blockId data-block-id。
 */
function host(values, blockId = 'b1') {
  const node = {
    nodeType: 1,
    _attrs: { 'data-block-id': blockId },
    _children: values.map(value => textNode(value)),
    wrapped: [],
    getAttribute: name => (name in node._attrs ? node._attrs[name] : null),
    // 真实现里这问的是「这个块里有没有已经包好的 .paper-cite」。
    querySelector: sel => (sel === '.paper-cite' && node.wrapped.length > 0 ? node.wrapped[0].span : null),
    querySelectorAll: () => [],
  }
  for (const child of node._children) child.parentNode = node
  return node
}

/** 一个节点或其子树的可见文字。 */
const treeText = node => (node.nodeValue !== undefined
  ? String(node.nodeValue)
  : (node._children ?? []).map(treeText).join(''))

/** 最小 document 替身。 */
function makeDocument() {
  return {
    createElement: () => ({
      nodeType: 1,
      className: '',
      _attrs: {},
      _children: [],
      parentNode: null,
      setAttribute(name, value) { this._attrs[name] = String(value) },
      getAttribute(name) { return this._attrs[name] ?? null },
      appendChild(child) { this._children.push(child); child.parentNode = this },
    }),
    createTreeWalker(root) {
      let at = -1
      const list = root._children
      return { nextNode: () => (++at < list.length ? list[at] : null) }
    },
    createRange() {
      let startNode = null, startOffset = 0, endNode = null, endOffset = 0
      // extractContents 摘走区间后，真实浏览器把 insertNode 的节点插回**原来的位置**。
      // 替身原先一律 unshift 到最前：只断言单标记片段时看不出问题，一旦断言整块文字顺序
      // （多标号 + 单编号共存的真实段落）就会把后一个标记排到前面去 —— 那是替身不忠实，
      // 不是产品代码的 bug。用「摘走位置的前一个兄弟」定位插入点，后续再包更靠前的标记
      // 也不会把它挤错位置。
      let anchorPrev = null
      const range = {
        setStart(node, offset) { startNode = node; startOffset = offset },
        setEnd(node, offset) { endNode = node; endOffset = offset },
        /** 单文本节点：换成「前段 + span(中段) + 后段」。 */
        surroundContents(span) {
          const parent = startNode?.parentNode
          if (!parent) throw new Error('no parent')
          const list = parent._children
          const index = list.indexOf(startNode)
          if (index < 0) throw new Error('detached')
          const value = String(startNode.nodeValue ?? '')
          const replacement = []
          const before = value.slice(0, startOffset)
          if (before !== '') { const n = textNode(before); n.parentNode = parent; replacement.push(n) }
          span._children = [textNode(value.slice(startOffset, endOffset))]
          span._children[0].parentNode = span
          span.parentNode = parent
          replacement.push(span)
          const after = value.slice(endOffset)
          if (after !== '') { const n = textNode(after); n.parentNode = parent; replacement.push(n) }
          list.splice(index, 1, ...replacement)
          parent.wrapped.push({ span })
        },
        /** 跨节点：取出覆盖范围，拼成片段返回。 */
        extractContents() {
          const parent = startNode?.parentNode
          if (!parent) throw new Error('no parent')
          const list = parent._children
          const from = list.indexOf(startNode)
          const to = list.indexOf(endNode)
          if (from < 0 || to < 0 || to < from) throw new Error('bad range')
          const pieces = []
          for (let i = from; i <= to; i++) {
            const value = String(list[i].nodeValue ?? '')
            pieces.push(value.slice(i === from ? startOffset : 0, i === to ? endOffset : value.length))
          }
          anchorPrev = from > 0 ? list[from - 1] : null
          list.splice(from, to - from + 1)
          const frag = { nodeType: 11, _children: pieces.map(textNode) }
          for (const child of frag._children) child.parentNode = frag
          return frag
        },
        /** 把 span 插回摘走区间的位置（真实 insertNode 的语义）。 */
        insertNode(span) {
          const parent = startNode?.parentNode
          if (!parent) throw new Error('no parent')
          span.parentNode = parent
          const list = parent._children
          const at = anchorPrev === null ? -1 : list.indexOf(anchorPrev)
          // 锚点还在就插到它后面；它已被更靠前的包装摘走时退回开头（与真实 DOM 一致）。
          list.splice(at + 1, 0, span)
          parent.wrapped.push({ span })
        },
      }
      return range
    },
  }
}

/** 跑一次并返回结果。 */
function paint(values, parts, blockId = 'b1') {
  const node = host(values, blockId)
  const doc = makeDocument()
  const painted = client().paintCiteSpans.call(null, { querySelectorAll: () => [node] }, new Map([[blockId, parts]]), doc)
  return { painted, node, doc }
}

test('跨文本节点：逐字符渲染的标记也能包成一个 span（PDF 文字层的真实形态）', () => {
  // 每个字符一个文本节点 —— 与 .paper-pdf-char 的 DOM 结构一致。
  const { painted, node } = paint(['[', '2', '3', ',', ' ', '9', ']'], [
    { type: 'ref', value: '23,9', items: ['23', '9'], raw: '[23, 9]' },
  ])
  assert.equal(painted, 1, '跨字符分片的标记必须被包起来')
  assert.equal(node.wrapped.length, 1)
  assert.equal(treeText(node.wrapped[0].span), '[23, 9]', '包起来的文字必须与原文逐字相同')
  assert.equal(treeText(node), '[23, 9]', '宿主整体文字不能因为包装而改变')
})

test('单文本节点：段落里的标记照常包起来', () => {
  const { painted, node } = paint(['See [41] for details.'], [{ type: 'ref', value: '41' }])
  assert.equal(painted, 1)
  assert.equal(treeText(node.wrapped[0].span), '[41]')
  assert.equal(treeText(node), 'See [41] for details.')
})

test('已包过的块跳过：重复调用是幂等的', () => {
  const { painted, node } = paint(['[41]'], [{ type: 'ref', value: '41' }])
  assert.equal(painted, 1)
  // 第二次调到同一个宿主上：querySelector 命中已包的 .paper-cite，应当跳过。
  const again = client().paintCiteSpans({ querySelectorAll: () => [node] }, new Map([['b1', [{ type: 'ref', value: '41' }]]]), makeDocument())
  assert.equal(again, 0)
})

test('paintCiteSpans 在没有 document 的环境里安全返回 0', () => {
  const { paintCiteSpans } = client()
  assert.equal(paintCiteSpans(null, new Map()), 0)
  assert.equal(paintCiteSpans({}, new Map()), 0)
  assert.equal(paintCiteSpans({ querySelectorAll: () => [] }, null), 0)
  assert.equal(paintCiteSpans({ querySelectorAll: () => [] }, new Map(), null), 0)
})

test('citeSlice:整串偏移映射回具体文本节点', () => {
  const { citeSlice } = client()
  const runs = [
    { node: 'a', start: 0, length: 5 },
    { node: 'b', start: 5, length: 5 },
  ]
  assert.deepEqual(citeSlice(runs, 1, 3), [{ node: 'a', start: 1, end: 3 }])
  assert.deepEqual(citeSlice(runs, 3, 7), [
    { node: 'a', start: 3, end: 5 },
    { node: 'b', start: 0, end: 2 },
  ])
  assert.deepEqual(citeSlice(runs, 6, 9), [{ node: 'b', start: 1, end: 4 }])
  assert.deepEqual(citeSlice(runs, 20, 30), [])
})

test('多个标记同时存在：各自独立包装，文字整体不变', () => {
  const { painted, node } = paint(
    ['A ', '[41]', ' B ', '[23, 9, 37, 13]', ' C'],
    [
      { type: 'ref', value: '41' },
      { type: 'ref', value: '23,9,37,13', items: ['23', '9', '37', '13'], raw: '[23, 9, 37, 13]' },
    ],
  )
  assert.equal(painted, 2)
  assert.equal(treeText(node), 'A [41] B [23, 9, 37, 13] C')
})

/**
 * 🔴 回归：`inlinePart` 曾经只复制 key/type/value/text，把 `raw` 与 `items` 静默丢掉。
 *
 * 后果是**只有多标号失效**：`paintCiteSpans` 退回用 value 拼 `[41,44,13,16]`（无空格）去
 * 正文里找，而页面上真实的字带空格 —— 找不到就不包 span，悬停没有任何反应。单编号
 * `[23]` 拼出来恰好等于原文，所以一直是好的，肉眼完全看不出是丢字段导致的。
 *
 * 这条用例**必须经过生产代码**：用 readerRows 算 parts，再把结果喂给 paintCiteSpans，
 * 而不是手写一个带 raw 的片段 —— 手写的片段永远是对的，正是它让这个洞漏了过去。
 */
test('多标号端到端：readerRows 算出的片段能驱动 paintCiteSpans（回归：raw/items 曾被丢掉）', () => {
  const blocks = [
    {
      id: 'p1', type: 'para', page: 1, bbox: [0, 0, 1, 1],
      sourceText: 'Prior work [41, 44, 13, 16] and [23].',
    },
    { id: 'r13', type: 'references', sourceText: '[13] Alpha et al. 2020.' },
    { id: 'r16', type: 'references', sourceText: '[16] Beta et al. 2021.' },
    { id: 'r41', type: 'references', sourceText: '[41] Gamma et al. 2022.' },
    { id: 'r44', type: 'references', sourceText: '[44] Delta et al. 2023.' },
    { id: 'r23', type: 'references', sourceText: '[23] Eta et al. 2017.' },
  ]
  const api = client()
  const rows = api.readerRows(blocks, { render: true })
  const rowsById = new Map(rows.map(row => [row.id, row]))
  const grouped = api.citePartsOf(rowsById, blocks, null)
  const parts = grouped.get('p1')
  assert.equal(parts.length, 2, '两个标记都要留在片段里')

  const multi = parts.find(part => part.value === '41,44,13,16')
  assert.equal(multi.raw, '[41, 44, 13, 16]', 'raw 必须原样穿过 inlinePart')
  assert.deepEqual(multi.items, ['41', '44', '13', '16'], 'items 必须原样穿过 inlinePart')

  // 逐字符宿主：与 PDF 文字层同形。
  const node = host('[41, 44, 13, 16] and [23]'.split(''), 'p1')
  const painted = api.paintCiteSpans({ querySelectorAll: () => [node] }, grouped, makeDocument())
  assert.equal(painted, 2, '多标号与单编号都要包起来')
  assert.equal(treeText(node), '[41, 44, 13, 16] and [23]', '包装不能改变文字')
})

test('citeLocate:空白被重排的 PDF 文字层也能命中（无空格 / 多空格）', () => {
  const { citeLocate } = client()
  // 精确命中优先。
  assert.deepEqual(citeLocate('x [41, 44] y', '[41, 44]'), [{ at: 2, length: 8 }])
  // 一处都没有时才容错：PDF 拼出来的串可能没有空格，也可能多出空格。
  assert.deepEqual(citeLocate('work[41,44]and', '[41, 44]'), [{ at: 4, length: 7 }])
  assert.deepEqual(citeLocate('work [41,  44] and', '[41, 44]'), [{ at: 5, length: 9 }])
})

test('citeLocate:容错不抢精确（[4] 不会命中 [44] 的内部）', () => {
  const { citeLocate } = client()
  // [44] 在这条串里，若容错先上场，[4] 会匹配到它开头的 "[4" —— 那会把标记包错位置。
  assert.deepEqual(citeLocate('x [44] y [4] z', '[4]'), [{ at: 9, length: 3 }])
  assert.deepEqual(citeLocate('x [44] y [4] z', '[44]'), [{ at: 2, length: 4 }])
})
/**
 * 🔴 回归：PDF 文字层逐字符渲染，同一处标记会拆成十几个独立元素。
 *
 * 早先用 CSS `:hover` 上色，它只命中鼠标正下方**那一个**字符元素 —— 用户实测的现象是
 * 「\`[41, 44, 13, 16]\` 里只有指着的那个字变色」。这不是样式问题，是选择器语义与 DOM 结构
 * 不匹配：高亮必须按**组**写，不能按元素写。
 *
 * 这条用例锁定两件事：同一处标记的每个字符元素都带同一个组号；不同标记的组号不同。
 */
test('PDF 逐字符渲染：同一处标记的全部字符共用一个组号', () => {
  const doc = makeDocument()
  // 造一棵和 PDF 文字层同形的树：块 > 行 > 词 > 逐字符。
  const block = {
    nodeType: 1,
    _attrs: { 'data-block-id': 'p1' },
    _children: [],
    closest: sel => (sel === '.paper-pdf-text' ? {} : null),
    getAttribute: name => (name in block._attrs ? block._attrs[name] : null),
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  const line = { nodeType: 1, _children: [], parentNode: block, setAttribute() {} }
  block._children.push(line)
  const text = '[41, 44] and [7]'
  const chars = [...text].map(value => {
    const node = { nodeType: 3, nodeValue: value, parentNode: null }
    const element = {
      nodeType: 1,
      _attrs: {},
      classList: { _set: new Set(), add(c) { this._set.add(c) }, remove(c) { this._set.delete(c) }, contains(c) { return this._set.has(c) } },
      setAttribute(name, value) { this._attrs[name] = String(value) },
      getAttribute(name) { return this._attrs[name] ?? null },
      get parentNode() { return node.parentNode },
    }
    node.parentNode = element
    element._child = node
    line._children.push(element)
    return element
  })
  // TreeWalker 要能遍历到这棵树的文本节点。
  doc.createTreeWalker = () => {
    let at = -1
    return { nextNode: () => (++at < chars.length ? chars[at]._child : null) }
  }

  const api = client()
  const painted = api.paintCiteSpans(
    { querySelectorAll: () => [block] },
    new Map([['p1', [
      { type: 'ref', value: '41,44', items: ['41', '44'], raw: '[41, 44]' },
      { type: 'ref', value: '7' },
    ]]]),
    doc,
  )

  assert.equal(painted, 2, '两处标记都要标上')
  const groups = new Map()
  for (const element of chars) {
    const id = element.getAttribute('data-cite-span')
    if (id === null) continue
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(element)
  }
  assert.equal(groups.size, 2, '两处标记 = 两个组号，不能混成一组')
  const sizes = [...groups.values()].map(list => list.length)
  // "[41, 44]" 8 个字符、"[7]" 3 个字符：整组都要标上，漏一个就有一格不亮。
  assert.deepEqual(sizes.sort((a, b) => a - b), [3, 8], '每个组覆盖的字符数必须等于标记长度')
})
/**
 * 🔴 回归：**任何让 PDF 页面树重建的输入都必须触发重涂**。
 *
 * 页面树的 useMemo 依赖 [activePdf, readerId, currentPage, pdfZoom, pdfImageAttempt, pdfCrop]。
 * 每次重算都会新建全部 .paper-pdf-char 元素，旧的 data-cite-span 随之消失。若重涂的
 * 判定条件只覆盖其中一部分（例如只比对页码与块内容），缩放之后悬停就会整片失灵 ——
 * 而且**界面上完全不报错**，只是鼠标放上去没反应。
 *
 * 这条用源码文本断言，因为规则的载体就是那两行清单：页面树依赖与重涂判定。它们必须对齐，
 * 谁改了其中一边都该被这条测试拦住。
 */
test('PDF 重涂的判定必须覆盖页面树的全部重建条件（回归：缩放后悬停失灵）', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // 页栈那段的依赖数组（pdfPageView 的 useMemo 结尾）。
  const treeDeps = /\}, \[(pdfWindow, pdfPages, readerId, currentPage, pdfZoom[^\]]*)\]\)/.exec(source)
  assert.notEqual(treeDeps, null, '找不到 PDF 页栈的依赖数组')
  const rebuildInputs = treeDeps[1].split(',').map(s => s.trim()).filter(Boolean)
  assert.ok(rebuildInputs.includes('pdfZoom'), '页栈依赖里应当有 pdfZoom')

  const effectDeps = /\}, \[(view, reader, readerBlocks, paneView, pdfGroupsAll, pdfPages, pdfWindow[^\]]*)\]/.exec(source)
  assert.notEqual(effectDeps, null, '找不到引用重涂 effect 的依赖数组')
  const effectInputs = effectDeps[1].split(',').map(s => s.trim()).filter(Boolean)

  for (const input of rebuildInputs) {
    if (input === 'readerId') continue // 换篇必然换 reader，已在依赖里
    assert.ok(
      effectInputs.includes(input),
      '页面树会因为 ' + input + ' 重建，重涂 effect 的依赖里必须有它，否则重建后标记全丢',
    )
  }

  const pdfKey = /const pdfKey = pdfMode\s*\?\s*`([^`]+)`/.exec(source)
  assert.notEqual(pdfKey, null, '找不到 PDF 侧内容签名')
  // 🔴 pdfWindow 必须在签名里：连续滚动时窗口换人（挂载的页换了）而块内容一个字没变，
  // 少这一项会在"滚过去再滚回来"之后看到标记全丢、悬停整片失灵。
  for (const input of ['pdfWindow', 'pdfZoom', 'pdfImageAttempt']) {
    assert.ok(pdfKey[1].includes(input), '内容签名里必须有 ' + input + '，否则依赖触发了也会被签名挡住')
  }
})
/**
 * 🔴 回归：**重涂不能只靠穷举「哪些输入会让 React 重建 DOM」**。
 *
 * 症状：双击打开论文时正文悬停正常，切到 PDF 再切回原文就整片失灵，界面不报任何错。
 * 原因是切档位让 React 重建了那批段落节点、事后包的 .paper-cite 全部消失，而块 id 与
 * 标记原文一个字没变 —— 只按内容哈希判就提前返回了。同一个错误在 PDF 侧也犯过一次
 * （漏了 pdfZoom）。
 *
 * 所以正确性必须落在「DOM 里标记还在不在」上，签名只当省钱的门槛。
 * 这条用例锁的是判定方式本身：源码里必须存在 DOM 探测分支。
 */
test('重涂判定必须落到 DOM 探测，不能只靠内容签名（回归：切换视图后悬停失灵）', async () => {
  const { readFileSync } = await import('node:fs')
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // 正文栏：重涂条件里必须有一次真实的 DOM 探测，而不是只比字符串。
  const layoutGuard = /if \(painted\.layout !== layoutKey \|\| !stillMarked\(\)\)/.exec(source)
  assert.notEqual(layoutGuard, null, '正文栏重涂条件必须带 DOM 探测（!stillMarked()）')

  // PDF 侧同理。连续滚动后探测要**逐页**做（窗口里挂着前后各一页），所以函数名是
  // pdfMissing：任何一页丢了标记都要重涂 —— 只探当前页会让「滚过去再滚回来」那页失灵。
  const pdfGuard = /painted\.pdf !== pdfKey \|\| pdfMissing\(\)/.exec(source)
  assert.notEqual(pdfGuard, null, 'PDF 侧重涂条件必须带 DOM 探测（pdfMissing()）')
  const pdfMissing = /const pdfMissing = \(\) => \{([\s\S]*?)\n        \}/.exec(source)
  assert.notEqual(pdfMissing, null, '找不到 pdfMissing 实现')
  assert.match(pdfMissing[1], /for \(const page of pdfWindow\)/, 'pdfMissing 必须逐页探测，不能只看一页')
  assert.match(pdfMissing[1], /querySelectorAll/, 'pdfMissing 要用 querySelectorAll')

  // 探测要数数量，不能只判存在 —— 切档位后可能残留别的块的标记。
  const stillMarked = /const stillMarked = \(\) => \{([\s\S]*?)\n        \}/.exec(source)
  assert.notEqual(stillMarked, null, '找不到 stillMarked 实现')
  assert.match(stillMarked[1], /querySelectorAll/, 'stillMarked 要用 querySelectorAll 数数量')
  assert.match(stillMarked[1], /expected/, 'stillMarked 要与应有的标记数比较，不能只判存在')
})
