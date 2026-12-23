/**
 * 划线的文本级高亮(D167):原话区间计划、多条标注、跨块夹回、假 DOM 涂色。
 *
 * 四个纯函数不碰 React;paintMarkHighlights 只经 scope/names 两个参数碰 DOM,
 * 测试喂假节点与假 Range/Highlight/CSS 全局 —— 组件里的 effect 只是它的转发。
 * 块级色带(D93)的既有行为由 reader-view.test.js 与 markGroups 的用例钉着,这里不重复。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { createPrimitivesStub, createReactStub, loadClient } from './helpers.mjs'

/** 三反引号围栏(构造式,避免源码里出现裸反引号)。 */
const FENCED = "```txt\nHello world\n```"
const FENCE_TXT = "```txt\nx\n```"

const client = () => loadClient(createReactStub(), createPrimitivesStub()).client

test('词级双语划线匹配截图场景，不扩张到前后句，中文选择同样可映回英文', t => {
  const en='The critical dietary preferences can be buried among thousands of tokens of coding discussions. Moreover, simply presenting longer contexts does not ensure effective retrieval or utilization of past information, as attention mechanisms degrade over distant tokens (Guo et al., 2024, Nelson et al., 2024). This limitation matters in healthcare.'
  const zh='重要的饮食偏好可能隐藏在数千个编程讨论的令牌中。此外，仅仅提供更长的上下文并不能确保有效检索或利用过去的信息，因为注意力机制会在远离的令牌上下文中降低性能（Guo等，2024；Nelson等，2024）。这一限制在医疗领域很重要。'
  for (const [quote, parallelQuote] of [['mechanisms','机制'],['机制','mechanisms']]) {
    const enNode=text(en), zhNode=text(zh)
    const registry=withHighlightGlobals(t,null,[enNode,zhNode])
    const paint=client()
    assert.equal(paint.paintMarkHighlights(fakeScope([blockNode('b1',[enNode]),blockNode('b1',[zhNode])]),new Map(),paint.markGroups([{id:'m1',blockId:'b1',anchor:'exact',color:'pink',quote,parallelQuote}]),[{id:'b1',type:'para',sourceText:en,zh}]),2)
    assert.deepEqual(registry.get('dsh-paper-mark-pink').ranges.map(range=>range.toString()).sort(),['mechanisms','机制'].sort())
  }
})

test('整句、跨句、整段和中文拆句保持双向完整范围，标点不丢失', t => {
  for (const [en, zh, quote, expected, gloss] of [
    ['First result. Attention mechanisms degrade. Last result.','第一项结果。注意力机制会退化。最后一项结果。','Attention mechanisms degrade.','注意力机制会退化。','注意力机制会退化'],
    ['First result. Attention mechanisms degrade. Last result.','第一项结果。注意力机制会退化。最后一项结果。','注意力机制会退化。','Attention mechanisms degrade.','Attention mechanisms degrade'],
    ['First result. Second result. Final result.','第一项结果。第二项结果。最终结果。','Second result. Final result.','第二项结果。最终结果。',''],
    ['First result. Second result. Final result.','第一项结果。第二项结果。最终结果。','第二项结果。最终结果。','Second result. Final result.',''],
    ['First result. Second result.','第一项结果。第二项结果。','First result. Second result.','第一项结果。第二项结果。',''],
    ['First result. Second result.','第一项结果。第二项结果。','第一项结果。第二项结果。','First result. Second result.',''],
    ['Setup is long. Memory improves 90%, with lower latency. Final result.','准备很长。记忆提高90%。延迟降低。最终结果。','Memory improves 90%, with lower latency.','记忆提高90%。延迟降低。','记忆提高90%。延迟降低。'],
    ['Setup is long. Memory improves 90%, with lower latency. Final result.','准备很长。记忆提高90%。延迟降低。最终结果。','记忆提高90%。延迟降低。','Memory improves 90%, with lower latency.','Memory improves 90%, with lower latency.'],
  ]) {
    const enNode=text(en),zhNode=text(zh),paint=client()
    const registry=withHighlightGlobals(t,null,[enNode,zhNode])
    assert.equal(paint.paintMarkHighlights(fakeScope([blockNode('b1',[enNode]),blockNode('b1',[zhNode])]),new Map(),paint.markGroups([{id:'m1',blockId:'b1',anchor:'exact',color:'blue',quote,gloss}]),[{id:'b1',type:'para',sourceText:en,zh}]),2)
    assert.deepEqual(registry.get('dsh-paper-mark-blue').ranges.map(range=>range.toString()).sort(),[quote,expected].sort())
  }
})

test('没有可信词级匹配时只画原侧，不能用整句或整段色带冒充匹配', t => {
  const enNode=text('Attention mechanisms degrade. Another sentence.'), zhNode=text('注意力机制会退化。另一句。')
  const enRow=blockNode('b1',[enNode]), zhRow=blockNode('b1',[zhNode])
  const registry=withHighlightGlobals(t,null,[enNode,zhNode]), paint=client()
  assert.equal(paint.paintMarkHighlights(fakeScope([enRow,zhRow]),new Map(),paint.markGroups([{id:'m1',blockId:'b1',anchor:'exact',color:'pink',quote:'mechanisms',gloss:'...'}]),[{id:'b1',type:'para'}]),1)
  assert.deepEqual(registry.get('dsh-paper-mark-pink').ranges.map(range=>range.toString()),['mechanisms'])
  assert.equal(zhRow.getAttribute('data-mark-line'),'solo')
})

test('仅一侧可见仍能画词级对应范围；中英同有 AI 时按选区语言消歧', t => {
  const paint=client()
  const en='Attention mechanisms degrade.', zh='注意力机制退化。'
  for (const display of [en,zh]) {
    const node=text(display),registry=withHighlightGlobals(t,null,[node])
    assert.equal(paint.paintMarkHighlights(fakeScope([blockNode('b1',[node])]),new Map(),paint.markGroups([{id:'m',blockId:'b1',anchor:'exact',color:'pink',quote:'mechanisms',parallelQuote:'机制',sourceLanguage:'source'}]),[{id:'b1',type:'para',sourceText:en,zh}]),1)
    assert.deepEqual(registry.get('dsh-paper-mark-pink').ranges.map(range=>range.toString()),[display===en?'mechanisms':'机制'])
  }
  const source='AI safety comes first; other AI systems follow.',translated='其他AI系统在后面，AI安全优先。'
  const enNode=text(source),zhNode=text(translated),registry=withHighlightGlobals(t,null,[enNode,zhNode])
  paint.paintMarkHighlights(fakeScope([blockNode('b1',[enNode]),blockNode('b1',[zhNode])]),new Map(),paint.markGroups([{id:'m',blockId:'b1',anchor:'exact',color:'blue',quote:'AI',prefix:'在后面，',suffix:'安全优先。',sourceLanguage:'translation',parallelQuote:'AI safety'}]),[{id:'b1',type:'para',sourceText:source,zh:translated}])
  const ranges=registry.get('dsh-paper-mark-blue').ranges
  assert.deepEqual(ranges.map(range=>range.toString()).sort(),['AI','AI safety'].sort())
  assert.equal(ranges.find(range=>range.startAt[0]===zhNode).startAt[1],translated.lastIndexOf('AI'))
})

test('PDF 原生文字与 OCR 不同，译文仍按已保存的对应短语高亮', t => {
  const node = text('原页文字的适应性。')
  const registry = withHighlightGlobals(t, null, [node])
  const paint = client()
  assert.equal(paint.paintMarkHighlights(fakeScope([blockNode('b1', [node])]), new Map(), paint.markGroups([
    { id: 'pdf', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'adaptability', sourceLanguage: 'source', pdfPage: 1, parallelQuote: '适应性' },
  ]), [{ id: 'b1', type: 'para', sourceText: 'OCR misspells adaptabi1ity.', zh: '原页文字的适应性。' }]), 1)
  assert.deepEqual(registry.get('dsh-paper-mark-yellow').ranges.map(range => range.toString()), ['适应性'])
})

test('旧标注的释义可精确匹配短词；重复译词和英文子词不强行定位', t => {
  for (const [gloss, zh, expected] of [['机制。','注意力机制退化。',2],['机制','两种机制中，一种机制退化。',1],['net','internet results.',1]]) {
    const enNode=text('Attention mechanisms degrade.'), zhNode=text(zh), paint=client()
    withHighlightGlobals(t,null,[enNode,zhNode])
    assert.equal(paint.paintMarkHighlights(fakeScope([blockNode('b1',[enNode]),blockNode('b1',[zhNode])]),new Map(),paint.markGroups([{id:'m1',blockId:'b1',anchor:'exact',color:'green',quote:'mechanisms',gloss}]),[{id:'b1',type:'para'}]),expected)
  }
})

// ---------- quoteSpanPlan:在"屏上那份显示文本"里定位原话 ----------

test('quoteSpanPlan:译文命中返回区间,stale / orphan / 空原话返回 null', () => {
  const mark = { anchor: 'exact', quote: 'world', prefix: 'Hello ', suffix: '' }
  assert.deepEqual(client().quoteSpanPlan(mark, 'Say Hello world now'), { quote: 'world', start: 10, end: 15 })
  // 🔴 offset 是原文坐标,这里不消费它 —— 译文上划的线照样在 zhText 里精确定位。
  assert.deepEqual(client().quoteSpanPlan({ anchor: 'exact', quote: '你所需要的一切' }, '注意力就是你所需要的一切。'),
    { quote: '你所需要的一切', start: 5, end: 12 })
  assert.equal(client().quoteSpanPlan({ anchor: 'stale', quote: 'world' }, 'Say Hello world now'), null)
  assert.equal(client().quoteSpanPlan({ anchor: 'orphan', quote: 'world' }, 'Say Hello world now'), null)
  assert.equal(client().quoteSpanPlan(null, 'x'), null)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: '' }, 'x'), null)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'x' }, ''), null)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact' }, 'x'), null)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'x' }, 42), null)
})

test('quoteSpanPlan:PDF 文字层行接缝没有分隔符，按空白无关仍能定位', () => {
  // 实测形状（ResNet 第 2 页 p2-p2）：原话来自服务端 group.text，行接缝**补了空格**；
  // PDF 的 .paper-pdf-block 是逐词逐字符 span 拼的，行接缝**一个分隔符都没有**。
  // 同一次拖选在两侧差着几个空格，精确匹配必然落空 —— 划线于是画不出来。
  const display = 'we address the degradation problem byintroducing a deep residual learning framework'
  const quote = 'problem by introducing a deep residual learning'
  assert.equal(display.indexOf(quote), -1, '前提：精确匹配确实落空')
  const plan = client().quoteSpanPlan({ anchor: 'exact', quote }, display)
  assert.notEqual(plan, null, '空白无关比较应当命中')
  // 区间取回的是**显示文本**里那一段（没有补出来的空格），不能是原话本身。
  assert.equal(display.slice(plan.start, plan.end), 'problem byintroducing a deep residual learning')
  assert.equal(plan.start, display.indexOf('problem byintroducing'))
})

test('locateQuoteAcrossFormulas:公式当通配，两侧文字逐段对齐', () => {
  const locate = client().locateQuoteAcrossFormulas
  // 一侧含 $…$ 源码、另一侧是渲染后的字形 —— 同一条划线在两栏的真实形态。
  const display = 'mapping as $\\mathcal{H}(\\mathbf{x})$, we let the stacked layers fit'
  const quote = 'mapping as H(x), we let the stacked layers fit'
  const span = locate(display, quote)
  assert.notEqual(span, null, '跨公式应当命中')
  // 公式整块落在区间内（原子单位）。
  assert.equal(display.slice(span.start, span.end), display)
})

test('locateQuoteAcrossFormulas:反向 —— quote 含公式、display 是字形', () => {
  const locate = client().locateQuoteAcrossFormulas
  const display = 'Formally, denoting the mapping as H(x), we let'
  const quote = 'Formally, denoting the mapping as $\\mathcal{H}(\\mathbf{x})$, we let'
  const span = locate(display, quote)
  assert.notEqual(span, null, '反向也应当命中')
  assert.equal(display.slice(span.start, span.end), display)
})

test('locateQuoteAcrossFormulas:两侧都没有公式时不接管', () => {
  const locate = client().locateQuoteAcrossFormulas
  // 没有 $…$ 就没有通配可言，必须返回 null 让逐字那两步处理。
  assert.equal(locate('plain text here', 'plain text'), null)
  assert.equal(locate('plain text here', ''), null)
  assert.equal(locate('', 'plain'), null)
})

test('locateQuoteAcrossFormulas:文字真的对不上时不放行', () => {
  const locate = client().locateQuoteAcrossFormulas
  const display = 'mapping as $\\mathcal{H}(\\mathbf{x})$, we let'
  // 公式之外的字必须逐字对上，放宽的只有公式内部。
  assert.equal(locate(display, 'mapping as H(x), we LET'), null)
})

test('formulaSplit:带捕获组切分，公式位占位且为 null', () => {
  const split = client().formulaSplit
  // 🔴 String.split 在**没有捕获组**时会把分隔符整个丢掉（返回 [' A ', ' B ']），
  // 旧实现据此把下标 1 的真文字误判成公式 —— 实测把 7 段切成 4 段，公式全部消失。
  const parts = split('A $X$ B $Y$ C')
  assert.deepEqual(parts, ['A ', null, ' B ', null, ' C'])
  assert.equal(split('no formula here'), null)
})

test('locateQuoteIgnoringSpace:把去空白后的命中换算回原文下标', () => {
  const locate = client().locateQuoteIgnoringSpace
  // 压缩后的下标与原文下标不同：原文里夹着空白，换算错了高亮就会偏移。
  const text = 'AB CD EF'
  assert.deepEqual(locate(text, 'CD EF'), { start: 3, end: 8 })
  assert.deepEqual(locate(text, 'ABCDEF'), { start: 0, end: 8 })
  // 行接缝两侧口径不同：一边有空格、一边没有。
  assert.deepEqual(locate('byintroducing', 'by introducing'), { start: 0, end: 13 })
  // 反向这一条 end 是 14 而不是 13：原文里那个空格占了一位，覆盖全文就要含它。
  assert.deepEqual(locate('by introducing', 'byintroducing'), { start: 0, end: 14 })
  // 真的对不上仍然返回 null，不因为放宽了空白就把别的字也放过。
  assert.equal(locate('alpha beta', 'gamma'), null)
  assert.equal(locate('', 'x'), null)
  assert.equal(locate('x', ''), null)
  assert.equal(locate('   ', 'x'), null)
})

test('quoteSpanPlan:围栏内容整段跳过,不返回计划', () => {
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'x' }, FENCE_TXT), null)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'x' }, '~~~\nx\n~~~'), null)
})

test('quoteSpanPlan:同块重复原话靠 prefix/suffix 消歧,消不了退回第一处(与宿主同口径)', () => {
  const display = 'Alpha target Beta target Gamma'
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'target', prefix: 'Beta ' }, display).start, 18)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'target', suffix: ' Gamma' }, display).start, 18)
  // 上下文对不上 / 没给上下文:退回第一处 —— 原话确实还在,不算 stale。
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'target', prefix: 'Gamma ' }, display).start, 6)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'target' }, display).start, 6)
})

// ---------- D169:判命中前先把两侧折到同一形态 ----------

test('quoteSpanPlan:上下标字形 / Markdown 转义折回后仍能命中（D169）', () => {
  // 🔴 这是用户实测报「没有啊」的根因:选区文本是**屏上渲染后**的字,而正文那侧带着
  // 标签原串与转义。逐字比会把 `prowess` 这种纯英文词判成「译文已改」。
  const block = client().displayInlineHtml('Lar<sub>g</sub>e Language Models have demonstrated remarkable <sub>p</sub>rowess in generating.')
  assert.equal(block, 'Large Language Models have demonstrated remarkable prowess in generating.')
  // 用户在屏上划的是折回后的字;锚点里存的也是它 —— 两侧同形态,逐字命中。
  assert.deepEqual(client().quoteSpanPlan({ anchor: 'exact', quote: 'prowess' }, block), { quote: 'prowess', start: 51, end: 58 })
  // 反过来:锚点里存的是**未折**的原串(旧文件),也要能在屏上文字里找到。
  assert.deepEqual(client().quoteSpanPlan({ anchor: 'exact', quote: 'atta\u2071ns' }, 'Mem0 attains a 91% lower latency.'),
    { quote: 'attains', start: 5, end: 12 })
  // Markdown 转义:盘上是 `lives\_in`,屏上渲染出来是 `lives_in`。
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: "label (e.g., 'lives\\_in', 'prefers')" },
    "with an appropriate label (e.g., 'lives_in', 'prefers').").start, 20)
})

test('quoteSpanPlan:公式段选区逐字对不上时,用首尾两截夹出区间（D169）', () => {
  // KaTeX 的 MathML 臂与 HTML 臂都留在 textContent 里,用户框选到的是两臂拼起来的串,
  // 而屏上正文那一处是渲染后的另一串 —— 逐字永远对不上。
  const display = 'We have introduced Mem0 and MemOg\\mathtt { M e m O } ^ { g }MemOg , two complementary memory architectures.'
  const quote = 'We have introduced Mem0 and \n\u{1D440}\nMemO \ng\n  , two complementary memory architectures.'
  const plan = client().quoteSpanPlan({ anchor: 'exact', quote, prefix: '', suffix: '' }, display)
  assert.notEqual(plan, null, '首尾两截都在,必须夹出区间')
  assert.equal(plan.start, 0)
  assert.equal(display.slice(plan.start, plan.end).startsWith('We have introduced Mem0 and'), true)
  assert.equal(display.slice(plan.start, plan.end).endsWith('memory architectures.'), true)
  // 缺口里没有渲染噪声(两截之间是被换掉的真词)不算命中 —— 那正是「已改」。
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu' },
    'Alpha beta gamma delta CHANGED WORDS HERE zeta eta theta iota kappa lambda mu'), null)
})

test('quoteSpanPlan:短原话不走括号法（太短的首尾谁都能对上）', () => {
  const long = 40
  // 恰好短于阈值:即使首尾都在,也不该被夹成区间。
  const shortQuote = 'abcdefghij' + 'x'.repeat(10) + 'klmnopqrst'
  assert.ok(shortQuote.length < 32)
  assert.equal(client().quoteSpanPlan({ anchor: 'exact', quote: shortQuote }, 'abcdefghij something else klmnopqrst'), null)
  assert.ok(long > 0)
})

// ---------- 跨块夹回:quoteTailInText / quoteHeadInText ----------

test('quoteTailInText:取 quote 尾部仍在本块文字里的最长一段(选区终点所在块)', () => {
  assert.equal(client().quoteTailInText('Dragons love gold', 'love gold and silver'), 'love gold')
  assert.equal(client().quoteTailInText('Say Hello world', 'Hello world'), 'Hello world')
  // 选区完全在本块内:整句都在 → 原样返回(与旧行为一致)。
  assert.equal(client().quoteTailInText('Hello world', 'Say Hello world now'), 'Hello world')
  // 一段都配不上 → 空串,调用方放弃这次划线。
  assert.equal(client().quoteTailInText('abc', 'xyz'), '')
  assert.equal(client().quoteTailInText('', 'x'), '')
  assert.equal(client().quoteTailInText('x', ''), '')
  assert.equal(client().quoteTailInText(undefined, 'x'), '')
})

test('quoteHeadInText:取 quote 头部仍在本块文字里的最长一段(选区起点所在块)', () => {
  assert.equal(client().quoteHeadInText('Dragons love gold', 'Here be Dragons love'), 'Dragons love')
  assert.equal(client().quoteHeadInText('Say Hello world now', 'Say Hello'), 'Say Hello')
  assert.equal(client().quoteHeadInText('Hello world', 'Say Hello world now'), 'Hello world')
  assert.equal(client().quoteHeadInText('abc', 'xyz'), '')
  assert.equal(client().quoteHeadInText('', 'x'), '')
  assert.equal(client().quoteHeadInText(null, 'x'), '')
})

// ---------- paintMarkHighlights:假 DOM 全程驱动 ----------

/** 文本节点:nodeType 3,textContent 就是字符串本身。 */
const text = value => ({ nodeType: 3, textContent: value })
/**
 * 块节点:属性按真 DOM 存一份 —— data-block-id 供定位,data-mark-line 是 D168 挂给
 * 兜底色带的退场标记。textContent 按文本子节点拼接(可注入覆盖)。
 */
const blockNode = (id, children, overrides = {}) => {
  const attrs = { 'data-block-id': id }
  return {
    nodeType: 1,
    getAttribute: key => (key in attrs ? attrs[key] : null),
    setAttribute: (key, value) => { attrs[key] = String(value) },
    removeAttribute: key => { delete attrs[key] },
    attrs,
    childNodes: children,
    textContent: children.map(child => child.textContent).join(''),
    ...overrides,
  }
}
/** 伪造的正文容器:querySelectorAll 返回喂进来的块。 */
const fakeScope = nodes => ({ querySelectorAll: () => nodes })
/** 按"块内文本节点序"拼 Range 串 —— 与真 DOM 的 textContent=后代文本拼接同一契约。 */
class FakeRange {
  constructor() { this.startAt = null; this.endAt = null; this.contents = null }
  setStart(node, offset) { this.startAt = [node, offset] }
  setEnd(node, offset) { this.endAt = [node, offset] }
  /** 选中整个节点的内容（公式可见臂那条区间用它）。 */
  selectNodeContents(node) { this.sel = node }
  toString() {
    if (this.sel !== undefined) return this.sel.textContent
    const list = this.nodes
    const si = list.indexOf(this.startAt[0])
    const ei = list.indexOf(this.endAt[0])
    if (si < 0 || ei < 0) return ''
    if (si === ei) return this.startAt[0].textContent.slice(this.startAt[1], this.endAt[1])
    let out = this.startAt[0].textContent.slice(this.startAt[1])
    for (let at = si + 1; at < ei; at += 1) out += list[at].textContent
    return out + this.endAt[0].textContent.slice(0, this.endAt[1])
  }
  /** 终验走 formulaSelectionText：它需要 cloneContents 的产物。 */
  cloneContents() { return this.contents ?? fakeFragment(this.toString()) }
}

/** 极简文档片段替身：只有 textContent 与 querySelectorAll，够 formulaSelectionText 用。 */
function fakeFragment(textValue) {
  return { textContent: textValue, querySelectorAll: () => [] }
}

function withHighlightGlobals(t, scopeNodes, textNodes) {
  const registry = new Map()
  class FakeHighlight {
    constructor(...ranges) { this.ranges = ranges }
  }
  const fakeCss = { highlights: registry }
  const previous = {
    Range: globalThis.Range,
    Highlight: globalThis.Highlight,
    CSS: globalThis.CSS,
  }
  globalThis.Range = class extends FakeRange { constructor() { super(); this.nodes = textNodes } }
  globalThis.Highlight = FakeHighlight
  globalThis.CSS = fakeCss
  t.after(() => {
    globalThis.Range = previous.Range
    globalThis.Highlight = previous.Highlight
    globalThis.CSS = previous.CSS
  })
  return registry
}

test('paintMarkHighlights:exact 原话画成 Range 并按颜色登记,起止偏移正确', t => {
  const first = text('Say ')
  const second = text('Hello world')
  const third = text(' now')
  const registry = withHighlightGlobals(t, null, [first, second, third])
  const scope = fakeScope([blockNode('b1', [first, second, third])])
  const names = new Map()
  const grouped = client().markGroups([
    { id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'Hello world', prefix: 'Say ', suffix: ' now' },
  ])
  const painted = client().paintMarkHighlights(scope, names, grouped, [{ id: 'b1', type: 'para' }])
  assert.equal(painted, 1)
  assert.equal(registry.get('dsh-paper-mark-yellow').ranges.length, 1)
  const range = registry.get('dsh-paper-mark-yellow').ranges[0]
  // 文档位置等价即可:起点允许落在前一节点末尾(与下一节点开头是同一位置),终点同理。
  const docPos = ([node, offset]) => {
    const base = node === first ? 0 : node === second ? first.textContent.length : first.textContent.length + second.textContent.length
    return base + offset
  }
  assert.equal(range.toString(), 'Hello world', '终验:围出来的就是原话本身')
  assert.equal(docPos(range.startAt), docPos([second, 0]), '起点在文档位置上等于原话开头')
  assert.equal(docPos(range.endAt), docPos([second, 11]), '终点在文档位置上等于原话结尾')
})

test('paintMarkHighlights:颜色对号入座,四色各有自己的名字', t => {
  const colors = ['green', 'blue', 'pink']
  const textNodes = colors.map((color, index) => text('Attention ' + index))
  const registry = withHighlightGlobals(t, null, textNodes)
  const scope = fakeScope(textNodes.map((node, index) => blockNode('b' + index, [node])))
  const grouped = client().markGroups(colors.map((color, index) => ({
    id: 'm' + index, blockId: 'b' + index, anchor: 'exact', color, quote: 'Attention', prefix: '', suffix: '',
  })))
  const names = new Map()
  assert.equal(client().paintMarkHighlights(scope, names, grouped, [{ id: 'b1', type: 'para' }]), 3)
  for (const color of colors) {
    assert.equal(registry.get(`dsh-paper-mark-${color}`).ranges.length, 1, color + ' 一条')
    assert.equal(registry.get(`dsh-paper-mark-${color}`).ranges[0].toString(), 'Attention')
  }
})

test('paintMarkHighlights:定位不到 / 认不出的颜色 / 越界都退回块级,不画也不抛', t => {
  const registry = withHighlightGlobals(t, null, [])
  const node = text('Attention is all you need.')
  const scope = fakeScope([blockNode('b1', [node]), blockNode('b2', [text('nothing here')])])
  const grouped = client().markGroups([
    { id: 'm1', blockId: 'b1', anchor: 'stale', color: 'yellow', quote: 'Attention is what' },
    { id: 'm2', blockId: 'b2', anchor: 'exact', color: 'yellow', quote: '不在这一块的话' },
    { id: 'm3', blockId: 'b1', anchor: 'exact', color: 'cyan', quote: 'Attention' },
    { id: 'm4', blockId: 'missing', anchor: 'exact', color: 'yellow', quote: 'Attention' },
  ])
  const names = new Map()
  assert.equal(client().paintMarkHighlights(scope, names, grouped, [{ id: 'b1', type: 'para' }]), 0)
  assert.equal(registry.size, 0)
})

test('paintMarkHighlights:公式 / 表格 / 代码块整块跳过,含围栏的显示文本同样跳过', t => {
  const registry = withHighlightGlobals(t, null, [])
  const scope = fakeScope([
    blockNode('e1', [text('a^2+b^2=c^2')]),
    blockNode('c1', [text('let x = 1')]),
    blockNode('p1', [text(FENCED)]),
  ])
  const grouped = client().markGroups([
    { id: 'm1', blockId: 'e1', anchor: 'exact', color: 'yellow', quote: 'b^2' },
    { id: 'm2', blockId: 'c1', anchor: 'exact', color: 'green', quote: 'let x = 1' },
    { id: 'm3', blockId: 'p1', anchor: 'exact', color: 'blue', quote: 'Hello world' },
  ])
  const names = new Map()
  assert.equal(client().paintMarkHighlights(scope, names, grouped,
    [{ id: 'e1', type: 'math' }, { id: 'c1', type: 'code' }, { id: 'p1', type: 'para' }]), 0)
  assert.equal(registry.size, 0)
})

test('paintMarkHighlights:下标对不齐时终验拦下,宁可退回块级也不画错位置', t => {
  const registry = withHighlightGlobals(t, null, [])
  // textContent(显示串)里带了一个子节点拼接里没有的字符 —— 模拟真 DOM 的字形改写:
  // indexOf 在显示串上命中,Range 按子节点装配出来的却是另一个串。
  const drift = blockNode('b1', [text('ab'), text('cd')], { textContent: 'ab cd' })
  const scope = fakeScope([drift])
  const grouped = client().markGroups([
    { id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'b c', prefix: 'a', suffix: 'd' },
  ])
  const names = new Map()
  assert.equal(client().paintMarkHighlights(scope, names, grouped, [{ id: 'b1', type: 'para' }]), 0,
    '装配串 ≠ 原话:这条区间必须整个放弃')
  assert.equal(registry.size, 0)
})

test('paintMarkHighlights:同 id 有两行时,逐行试到能定位的那一行（D170）', t => {
  // 🔴 用户实测报「点划线按钮后不是在字下面划线」。双语档把**同一个块**渲染成两行
  // (原文行 + 译文行),两行的 data-block-id 完全相同;只认第一个节点时,划在译文上的
  // 线会先撞上原文行 —— 定位必然落空,横线一条都画不出,只剩整段色带。
  //
  // D171 之后这两行还会**同时**画上(中英匹配):所以这里断言的是「译文行必须画上」,
  // 而不是「只画一行」。
  const srcNode = text('We have introduced Mem0 and more.')
  const zhNode = text('我们提出了 Mem0 以及更多。')
  const srcRow = blockNode('p14-p4', [srcNode])
  const zhRow = blockNode('p14-p4', [zhNode])
  withHighlightGlobals(t, null, [srcNode, zhNode])
  const scope = fakeScope([srcRow, zhRow])
  const names = new Map()
  // 划在**译文**上:原话是中文,第一行(英文原文)里根本找不到 —— 必须继续试第二行。
  const painted = client().paintMarkHighlights(scope, names,
    client().markGroups([{ id: 'm1', blockId: 'p14-p4', anchor: 'exact', color: 'yellow', quote: '以及更多' }]),
    [{ id: 'p14-p4', type: 'para' }])
  assert.ok(painted >= 1, '译文行能定位,必须画上')
  const ranges = [...names.values()].flatMap(entry => entry.ranges)
  assert.ok(ranges.some(range => range.toString() === '以及更多'), '画的是译文行里的那一段')
  // 退场标记挂**画上的那一行**。
  assert.equal(zhRow.getAttribute('data-mark-line'), 'solo')
})

// ---------- 中英划线匹配(D171) ----------

test('sentenceSpans:中英句末标点都认,缩写后面的点不算句号', () => {
  const { sentenceSpans } = client()
  assert.deepEqual(sentenceSpans('One. Two! Three?').map(s => s.end - s.start), [4, 4, 6])
  assert.equal(sentenceSpans('第一句。第二句！第三句？').length, 3)
  // 🔴 `et al. 2024` 里的点不是句号 —— 不排除的话一句会被切成两句,整个句序就错了。
  const abbr = sentenceSpans('See Zhang et al. 2024 for details. Next one here.')
  assert.equal(abbr.length, 2, '缩写后的点不算句号')
  // 小数与缩写混排也不该切。
  assert.equal(sentenceSpans('Accuracy is 55.2% overall. Models often fail.').length, 2)
  assert.equal(sentenceSpans('').length, 0)
  assert.equal(sentenceSpans('   ').length, 0)
})

test('crossSentenceSpan:句数相等才映射,划到哪句就映到哪句', () => {
  const { crossSentenceSpan, sentenceSpans } = client()
  const en = 'Alpha one. Beta two. Gamma three.'
  const zh = '甲一。乙二。丙三。'
  const spans = sentenceSpans(en)
  // 划第二句 → 映射到中文第二句。
  const mid = crossSentenceSpan(en, zh, { start: spans[1].start, end: spans[1].end })
  assert.equal(zh.slice(mid.start, mid.end), '乙二。')
  // 跨两句 → 映射到对应的两句。
  const two = crossSentenceSpan(en, zh, { start: spans[1].start, end: spans[2].end })
  assert.equal(zh.slice(two.start, two.end), '乙二。丙三。')
  // 首句。
  const first = crossSentenceSpan(en, zh, { start: spans[0].start, end: spans[0].end })
  assert.equal(zh.slice(first.start, first.end), '甲一。')
})

test('crossSentenceSpan:句数不等走单调对齐,译文拆句也不整体错位', () => {
  const { crossSentenceSpan, sentenceSpans } = client()
  // 🔴 夹具必须让长度**明确可判**:两句一样长时怎么切都说得通,断言就成了在考算法的
  // 任意选择。这里第 2 句远长于第 1 句,正确切法唯一。
  const en = 'Tiny. A much longer second English sentence with plenty of words in it.'
  const zh = '小。一个长得多的第二句英文，里面有相当多的词。结束。'
  const es = sentenceSpans(en)
  const first = crossSentenceSpan(en, zh, { start: es[0].start, end: es[0].end })
  const second = crossSentenceSpan(en, zh, { start: es[1].start, end: es[1].end })
  assert.notEqual(first, null, '句数不等也要给映射')
  assert.notEqual(second, null)
  assert.equal(zh.slice(first.start, first.end), '小。', '短句映到短句')
  assert.match(zh.slice(second.start, second.end), /一个长得多的第二句英文/, '长句映到长句')
  // 🔴 硬约束是**不逆序**(后一句的起点不早于前一句的起点),不是"不重叠"。
  // 比例法按字符长度落点、再吸附到离散句边界,相邻区间**共享边界**是正常形态:
  // 译文把一句拆开时,本列相邻两句的落点会首尾相接。实测全仓 2373 个相邻句对里
  // 真逆序 **0 例**(句数相等时连重叠都是 0)。断言"不重叠"会把正常行为判成错。
  assert.ok(second.start >= first.start, '不许逆序')
  // 区间不落在任何句子上 → null。
  assert.equal(crossSentenceSpan(en, zh, { start: 999, end: 1000 }), null)
  // 入参坏掉不抛。
  assert.equal(crossSentenceSpan(null, '甲。', { start: 0, end: 1 }), null)
  assert.equal(crossSentenceSpan('A.', 'B.', null), null)
})

test('paintMarkHighlights:中英匹配 —— 英文上划的线,中文那一列同时画上（D171）', t => {
  const enNode = text('Alpha one. Beta two. Gamma three.')
  const zhNode = text('甲一。乙二。丙三。')
  const enRow = blockNode('p1-p4', [enNode])
  const zhRow = blockNode('p1-p4', [zhNode])
  withHighlightGlobals(t, null, [enNode, zhNode])
  const scope = fakeScope([enRow, zhRow])
  const names = new Map()
  // 划在**英文**上(第二句)。
  const painted = client().paintMarkHighlights(scope, names,
    client().markGroups([{ id: 'm1', blockId: 'p1-p4', anchor: 'exact', color: 'green', quote: 'Beta two.' }]),
    [{ id: 'p1-p4', type: 'para' }])
  assert.equal(painted, 2, '两列各一条')
  const texts = [...names.values()].flatMap(entry => entry.ranges).map(range => range.toString()).sort()
  assert.deepEqual(texts, ['Beta two.', '乙二。'], '英文原话 + 中文对应句')
  // 两列都画上了 → 两列的色带都该退场。
  assert.equal(enRow.getAttribute('data-mark-line'), 'solo')
  assert.equal(zhRow.getAttribute('data-mark-line'), 'solo')
})

test('paintMarkHighlights:句数不等也映射 —— 英文划第 2 句,中文列画对应的那一段（D172）', t => {
  // 夹具同前:长度明确可判,正确切法唯一。
  const enNode = text('Tiny. A much longer second English sentence with plenty of words in it.')
  const zhNode = text('小。一个长得多的第二句英文，里面有相当多的词。结束。')
  const enRow = blockNode('p1-p4', [enNode])
  const zhRow = blockNode('p1-p4', [zhNode])
  withHighlightGlobals(t, null, [enNode, zhNode])
  const scope = fakeScope([enRow, zhRow])
  const names = new Map()
  const painted = client().paintMarkHighlights(scope, names,
    client().markGroups([{ id: 'm1', blockId: 'p1-p4', anchor: 'exact', color: 'blue',
      quote: 'A much longer second English sentence with plenty of words in it.' }]),
    [{ id: 'p1-p4', type: 'para' }])
  assert.equal(painted, 2, '两列都画')
  const texts = [...names.values()].flatMap(entry => entry.ranges).map(range => range.toString())
  assert.ok(texts.some(t => t.startsWith('A much longer second')), '英文列画原话')
  assert.ok(texts.some(t => t.includes('一个长得多的第二句英文')), '中文列画对齐到的那一段')
  assert.equal(enRow.getAttribute('data-mark-line'), 'solo')
  assert.equal(zhRow.getAttribute('data-mark-line'), 'solo', '两列都画上了,两列色带都退场')
})

test('paintMarkHighlights:参考文献/表格/代码/公式/图注不做跨列句对齐（D172）', t => {
  // 🔴 这些块里的"句号"多半是作者名缩写,句子切分本就无意义 —— 实测把它们排除后,
  // 带数字锚点的句对准确率从 95% 升到 100%。排除**只影响映射**,本列照常画。
  const enNode = text('Tiny. A much longer second English sentence with plenty of words in it.')
  const zhNode = text('小。一个长得多的第二句英文，里面有相当多的词。结束。')
  // 两类分开断言:它们的排除原因不同,期望也就不同。
  //   · references / figure:本列照常画,只是不映射另一列;
  //   · table / code / math:连本列都不画(它们整块不挂文本级,见 rawKinds)。
  for (const type of ['references', 'figure']) {
    const enRow = blockNode('p1-p4', [enNode])
    const zhRow = blockNode('p1-p4', [zhNode])
    withHighlightGlobals(t, null, [enNode, zhNode])
    const scope = fakeScope([enRow, zhRow])
    const names = new Map()
    const painted = client().paintMarkHighlights(scope, names,
      client().markGroups([{ id: 'm1', blockId: 'p1-p4', anchor: 'exact', color: 'blue', quote: 'Tiny.' }]),
      [{ id: 'p1-p4', type }])
    assert.equal(painted, 1, type + ': 只画本列,不映射另一列')
    assert.equal(zhRow.getAttribute('data-mark-line'), null, type + ': 中文列没画,色带不动')
  }
  for (const type of ['table', 'code', 'math']) {
    const enRow = blockNode('p1-p4', [enNode])
    const zhRow = blockNode('p1-p4', [zhNode])
    withHighlightGlobals(t, null, [enNode, zhNode])
    const names = new Map()
    assert.equal(client().paintMarkHighlights(fakeScope([enRow, zhRow]), names,
      client().markGroups([{ id: 'm1', blockId: 'p1-p4', anchor: 'exact', color: 'blue', quote: 'Tiny.' }]),
      [{ id: 'p1-p4', type }]), 0, type + ': 整块不挂文本级,一条都不画')
  }
  // 对照:普通段落照旧映射两列。
  const enRow = blockNode('p1-p4', [enNode])
  const zhRow = blockNode('p1-p4', [zhNode])
  withHighlightGlobals(t, null, [enNode, zhNode])
  const names = new Map()
  assert.equal(client().paintMarkHighlights(fakeScope([enRow, zhRow]), names,
    client().markGroups([{ id: 'm1', blockId: 'p1-p4', anchor: 'exact', color: 'blue', quote: 'Tiny.' }]),
    [{ id: 'p1-p4', type: 'para' }]), 2, '普通段落两列都画')
})

test('crossSentenceSpan:本列句数更多时也拿得到映射（D173）', () => {
  const { crossSentenceSpan, sentenceSpans } = client()
  // 🔴 这是本轮要解决的:此前 DP 要求"每句 own 至少占一句 other",本列句更多时**整个块无解**,
  // 那一侧映射率 0%(实测中文句更多时划中文 0/51 块)。
  const en = 'Tiny. A much longer second English sentence with plenty of words in it.'
  const zh = '小。一个长得多的第二句英文，里面有相当多的词。结束。'
  // 中文 3 句 > 英文 2 句:划中文必须拿得到映射。
  const zs = sentenceSpans(zh)
  for (const span of zs) {
    const r = crossSentenceSpan(zh, en, { start: span.start, end: span.end })
    assert.notEqual(r, null, '中文列句更多时也要给映射:' + JSON.stringify(zh.slice(span.start, span.end)))
    assert.ok(r.end > r.start)
  }
  // 且不逆序。
  const mapped = zs.map(s => crossSentenceSpan(zh, en, { start: s.start, end: s.end }))
  for (let i = 1; i < mapped.length; i += 1) {
    assert.ok(mapped[i].start >= mapped[i - 1].start, '相邻句不许逆序')
  }
  // 反向(英文 2 句 < 中文 3 句)同样拿得到。
  for (const span of sentenceSpans(en)) {
    assert.notEqual(crossSentenceSpan(en, zh, { start: span.start, end: span.end }), null)
  }
})

/** 取第一条登记上去的 Range(断言用)。 */
const registry0 = (scope, names) => {
  for (const entry of names.values()) if (entry.ranges.length > 0) return entry.ranges[0]
  return null
}

test('paintMarkHighlights:重复调用先撤旧区间再重挂,不残留上一轮的名字与 Range', t => {
  const node = text('Say Hello world now')
  const registry = withHighlightGlobals(t, null, [node])
  const scope = fakeScope([blockNode('b1', [node])])
  const names = new Map()
  const paintedOnce = client().paintMarkHighlights(scope, names,
    client().markGroups([{ id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'Hello world' }]),
    [{ id: 'b1', type: 'para' }])
  assert.equal(paintedOnce, 1)
  // 第二轮划线清空:注册表清干净,不再有 yellow 的名字。
  client().paintMarkHighlights(scope, names, client().markGroups([]), [{ id: 'b1', type: 'para' }])
  assert.equal(registry.size, 0)
  assert.equal(names.get('dsh-paper-mark-yellow').ranges.length, 0)
})

test('paintMarkHighlights:唯一条划线画上横线后,兜底色带整体退场（D168）', t => {
  const node = text('Say Hello world now')
  const block = blockNode('b1', [node])
  withHighlightGlobals(t, null, [node])
  const scope = fakeScope([block])
  const names = new Map()
  const solo = client().paintMarkHighlights(scope, names,
    client().markGroups([{ id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'Hello world' }]),
    [{ id: 'b1', type: 'para' }])
  assert.equal(solo, 1)
  // 🔴 用户要的是"只在所选文字底下划横线":整段泛黄必须跟着退场,否则观感还是旧的。
  assert.equal(block.getAttribute('data-mark-line'), 'solo')

  // 同一块的多条划线均有自己的文本范围。
  const two = client().paintMarkHighlights(scope, names,
    client().markGroups([
      { id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'Hello' },
      { id: 'm2', blockId: 'b1', anchor: 'exact', color: 'blue', quote: 'world' },
    ]), [{ id: 'b1', type: 'para' }])
  assert.equal(two, 2, '同块的每条划线均显示')
  assert.equal(block.getAttribute('data-mark-line'), 'solo', '所有划线都画成细线，不保留整段色带')

  // 划线全删:上一轮的标记必须清掉,否则这块会一辈子不带色带。
  assert.equal(client().paintMarkHighlights(scope, names, client().markGroups([]), [{ id: 'b1', type: 'para' }]), 0)
  assert.equal(block.getAttribute('data-mark-line'), null)
})

/**
 * 🔴 **公式整块上色**（用户裁定：公式是原子单位，选区碰到哪一部分都整块亮）。
 *
 * 实测形状（ResNet 第 2 页 p2-p3，2026-11-19 在浏览器里量的）：
 *   · quote 224 字，以 `$\\mathcal{F}(\\mathbf{x})+\\mathbf{x}$` 开头；
 *   · DOM 234 字，开头是 `F(x)+x` + `\\mathcal{F}(\\mathbf{x})+\\mathbf{x}` + `F(x)+x`，
 *     即 KaTeX 的可见臂与 mathml 臂叠在一起。
 * 旧实现有两处缺陷，缺一都画不出来：
 *   1. 定位只拿「公式之间」的文字段 → 起点落在公式**之后**（实测 [40,228)），公式被排除；
 *   2. 终验要求 `range.toString() === quote` → TeX 源码与 `$…$` 永不相等，整条被拒（painted=0）。
 * 现在：区间从块首起算，终验走 formulaSelectionText 还原，另给可见臂补一条 Range。
 */
test('公式整块上色：划线以公式开头时区间覆盖公式，可见臂另补一条 Range', t => {
  const tex = '\\mathcal{F}(\\mathbf{x})+\\mathbf{x}'
  const tail = '的构造可以通过具有“捷径连接”的前向传播神经网络来实现。'
  const quote = '$' + tex + '$' + tail
  const armBefore = text('F(x)+x')
  const mathml = text(tex)
  const armAfter = text('F(x)+x')
  const rest = text(tail)
  const visible = { nodeType: 1, className: 'katex-html',
    childNodes: [armBefore, armAfter], textContent: 'F(x)+xF(x)+x',
    querySelector: () => null, getAttribute: () => null }
  const katex = { nodeType: 1, className: 'katex', childNodes: [mathml, armAfter],
    textContent: tex + 'F(x)+x', getAttribute: () => null,
    querySelector: sel => (sel === '.katex-html' ? visible : null) }
  const block = blockNode('p2-p3', [katex, rest])
  block.textContent = katex.textContent + rest.textContent
  block.querySelectorAll = sel => (sel === '.katex' ? [katex] : [])
  const allText = [armBefore, mathml, armAfter, rest]
  const registry = withHighlightGlobals(t, [block], allText)
  const painted = client().paintMarkHighlights(fakeScope([block]), new Map(),
    client().markGroups([{ id: 'm1', blockId: 'p2-p3', anchor: 'exact', color: 'yellow', quote }]),
    [{ id: 'p2-p3', type: 'para', zh: quote }])
  assert.equal(painted, 1, '覆盖公式的划线必须画出来（旧实现这里被终验拒成 0）')
  const ranges = [...registry.values()].flatMap(entry => entry.ranges)
  assert.ok(ranges.some(range => range.toString() === 'F(x)+xF(x)+x'),
    '可见臂要有一条独立的整块区间 —— 那才是浏览器涂得出颜色的地方')
})

test('paintMarkHighlights:画不上横线的块不挂退场标记（D168）', t => {
  withHighlightGlobals(t, null, [])
  const stale = blockNode('b1', [text('Attention is all you need.')])
  const math = blockNode('e1', [text('a^2+b^2=c^2')])
  const fence = blockNode('p1', [text(FENCED)])
  const scope = fakeScope([stale, math, fence])
  const names = new Map()
  const grouped = client().markGroups([
    { id: 'm1', blockId: 'b1', anchor: 'stale', color: 'yellow', quote: 'Attention is what' },
    { id: 'm2', blockId: 'e1', anchor: 'exact', color: 'yellow', quote: 'b^2' },
    { id: 'm3', blockId: 'p1', anchor: 'exact', color: 'blue', quote: 'Hello world' },
  ])
  assert.equal(client().paintMarkHighlights(scope, names, grouped,
    [{ id: 'b1', type: 'para' }, { id: 'e1', type: 'math' }, { id: 'p1', type: 'para' }]), 0)
  // 横线没画出来 → 色带是唯一的示出方式,标记绝不能挂。
  for (const block of [stale, math, fence]) {
    assert.equal(block.getAttribute('data-mark-line'), null, '没画上横线的块不许退掉色带')
  }
})

/**
 * 🔴 源码级断言(这条只能这么测):组件里的 effect 体在替身下**从不执行**(createReactStub
 * 的 useEffect 是空实现),所以"清场那一次调用不能被提前返回挡掉"这件事在运行时用例里
 * 永远抓不住 —— 实测把早退加回去,上面 16 条全绿。用源码把这条不变量钉死。
 */
test('划线的 effect 无条件调用 paintMarkHighlights,不因 API 不可用提前返回（D168）', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.equal(source.includes('highlightSupport === false'), false,
    'highlightSupport 只该留在依赖数组里:提前返回会让失去 API 时的清场整段丢' + 
    '—— 色带撤了、横线也画不出,划线彻底隐形')
  // 依赖数组就是这次调用所在 effect 的锚点:它的前面必须有一次无条件的调用。
  // 依赖数组里的 PDF 侧输入是**窗口内全部页**的段落合集（连续滚动），不再是单页的 activePdf。
  const effectAt = source.indexOf('[highlightSupport, view, reader, marks, paneView, pdfGroupsAll]')
  assert.notEqual(effectAt, -1, '找不到划线 effect 的依赖数组')
  const headAt = source.lastIndexOf('React.useEffect(', effectAt)
  assert.notEqual(headAt, -1, '依赖数组必须属于一个 React.useEffect')
  // 逐行看整个 effect 体:调用必须是一条**独立的语句**。(用 indexOf 会在
  // `void 0 && paintMarkHighlights(` 这种被短路掉的写法上照样通过 —— 实测过。)
  const bodyLines = source.slice(headAt, effectAt).split(/\r?\n/)
  const calls = bodyLines.filter(line => line.trim() === 'paintMarkHighlights(')
  assert.equal(calls.length, 1, 'effect 里要有且只有一次无条件的 paintMarkHighlights 调用')
})

test('paintMarkHighlights:中途失去 Highlight API 时,上一轮的退场标记必须被清掉（D168）', t => {
  // 这是 effect 不再因 highlightSupport 提前返回的理由本身:能力没了,色带必须回来,
  // 否则"色带撤了 + 横线也画不出"= 划线彻底隐形。
  const node = text('Say Hello world now')
  const block = blockNode('b1', [node])
  const scope = fakeScope([block])
  withHighlightGlobals(t, null, [node])
  const names = new Map()
  assert.equal(client().paintMarkHighlights(scope, names,
    client().markGroups([{ id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'Hello world' }]),
    [{ id: 'b1', type: 'para' }]), 1)
  assert.equal(block.getAttribute('data-mark-line'), 'solo')

  const saved = globalThis.CSS
  globalThis.CSS = undefined
  try {
    assert.equal(client().paintMarkHighlights(scope, names, client().markGroups([
      { id: 'm1', blockId: 'b1', anchor: 'exact', color: 'yellow', quote: 'Hello world' },
    ]), [{ id: 'b1', type: 'para' }]), 0, '画不出横线:返回 0')
    assert.equal(block.getAttribute('data-mark-line'), null,
      '标记必须清掉 -- 留着就是色带撤了、横线也没有,划线彻底隐形')
  } finally {
    globalThis.CSS = saved
  }
})

test('paintMarkHighlights:缺全局(替身)或缺 scope 时静默返回 0,不抛错', t => {
  const registry = withHighlightGlobals(t, null, [])
  const names = new Map()
  assert.equal(client().paintMarkHighlights(null, names, client().markGroups([]), []), 0)
  assert.equal(client().paintMarkHighlights(undefined, names, client().markGroups([]), []), 0)
  assert.equal(client().paintMarkHighlights('nope', names, client().markGroups([]), []), 0)
  assert.equal(client().paintMarkHighlights(fakeScope([]), names, client().markGroups([]), null), 0)
  assert.equal(client().paintMarkHighlights(fakeScope([]), null, client().markGroups([]), []), 0)
  assert.equal(registry.size, 0)
})

test('只显示中文时仍能映射英文划线；只显示英文时同样支持中文划线', t=>{
  const {paintMarkHighlights,markGroups}=client()
  const en='First result. Memory improved by 90%. Final result.'
  const zh='第一项结果。记忆效果提高90%。最终结果。'
  const node=text(zh), row=blockNode('b1',[node])
  const registry=withHighlightGlobals(t,null,[node])
  const blocks=[{id:'b1',type:'para',sourceText:en,zh}]
  assert.equal(paintMarkHighlights(fakeScope([row]),new Map(),markGroups([{id:'m1',blockId:'b1',anchor:'exact',color:'blue',quote:'Memory improved by 90%.'}]),blocks),1)
  assert.equal(registry.get('dsh-paper-mark-blue').ranges[0].toString(),'记忆效果提高90%。')
  const enNode=text(en)
  withHighlightGlobals(t,null,[enNode])
  assert.equal(paintMarkHighlights(fakeScope([blockNode('b1',[enNode])]),new Map(),markGroups([{id:'m2',blockId:'b1',anchor:'exact',color:'pink',quote:'记忆效果提高90%。'}]),blocks),1)
})

test('跨语言句子拆分时，以唯一百分比锚点定位并双向保持一致',()=>{
  const {crossSentenceSpan}=client()
  const en='Setup is long and detailed. A second setup sentence. Cost drops 90%. Done.'
  const zh='准备。成本下降90%。完成。'
  const from=en.indexOf('Cost'), to=en.indexOf(' Done')
  const span=crossSentenceSpan(en,zh,{start:from,end:to})
  assert.equal(zh.slice(span.start,span.end),'成本下降90%。')
  const back=crossSentenceSpan(zh,en,span)
  assert.equal(en.slice(back.start,back.end),'Cost drops 90%.')
})

test('句间空白不计入长度比例坐标，不将最后一句错误扩大到前一句', () => {
  const own = 'Long setup. X.', other = '甲。          乙。 丙。'
  const span = client().crossSentenceSpan(own, other, { start: own.indexOf('X'), end: own.length })
  assert.equal(other.slice(span.start, span.end), '丙。')
})

test('两个阅读页签共享颜色时保留双方范围；卸载一个不清掉另一页签', t => {
  const c = client(), left = text('Left text'), right = text('Right text')
  const registry = withHighlightGlobals(t, null, [left,right])
  const namesA = new Map(), namesB = new Map()
  const mark = quote => c.markGroups([{id:quote,blockId:'b1',anchor:'exact',color:'blue',quote}])
  c.paintMarkHighlights(fakeScope([blockNode('b1',[left])]),namesA,mark('Left'),[{id:'b1',type:'para'}])
  c.paintMarkHighlights(fakeScope([blockNode('b1',[right])]),namesB,mark('Right'),[{id:'b1',type:'para'}])
  assert.deepEqual(registry.get('dsh-paper-mark-blue').ranges.map(range=>range.toString()),['Left','Right'])
  c.clearMarkHighlights(namesA)
  assert.deepEqual(registry.get('dsh-paper-mark-blue').ranges.map(range=>range.toString()),['Right'])
  c.clearMarkHighlights(namesB)
  assert.equal(registry.has('dsh-paper-mark-blue'),false)
})
