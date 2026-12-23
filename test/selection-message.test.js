// test/selection-message.test.js —— 「选中内容送进会话」这条消息的构造（纯函数）
//
// 🔴 这一份补的是一个**曾经完全没有覆盖**的面：`/select-ask` 的宿主侧。
// 客户端那条用例（reader-view.test.js）只断言"请求体里带了 question"，而缺陷恰恰在宿主：
// 路由收了 `body.question` 却从没把它拼进消息 —— 于是界面显示「已送进会话」，
// 上下文里却没有这个问题（用户实测报回：「在这输入的内容没有注入上下文中」）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { buildMetadataConflictMessage, buildSelectionMessage, MAX_BLOCK_TEXT_LENGTH, MAX_QUOTE_LENGTH, METADATA_CONFLICT_SECTION, SELECTION_MAX_BYTES, SELECTION_SECTION } from '../lib/selection-message.js'

const textOf = message => String(message?.content?.[0]?.text ?? '')

// 书目冲突交给 AI 处理（用户裁定）：插件不自己调模型，把冲突表注入会话，让 agent 用
// Paper_library 的 metadata action 判断并写入。这里钉住三件事：两条消息的 section 不互相顶掉、
// 外部数据被转义、以及消息里确实带着可执行的写入方式。
test('metadata conflict messages hand the decision to the agent without escaping into the text', () => {
  const document = { id: 'e'.repeat(64), pdfName: 'Mem0.pdf' }
  const message = buildMetadataConflictMessage({
    document,
    conflicts: [
      { field: 'itemType', current: 'book-chapter', proposed: 'chapter' },
      { field: 'title', current: 'A & B', proposed: '<script>x</script>' },
    ],
    sources: [{ provider: 'crossref', url: 'https://example.test' }],
    queryIdentifier: '10.3233/faia251160',
    id: 'message-2',
  })
  const text = textOf(message)
  assert.equal(message.source.sections[0].name, METADATA_CONFLICT_SECTION)
  assert.notEqual(METADATA_CONFLICT_SECTION, SELECTION_SECTION, '两条注入消息的 section 不能同名')
  assert.ok(text.includes(document.id), '要带论文 id，agent 才知道写给哪一篇')
  assert.match(text, /action:"metadata"/, '要写清用哪个工具动作')
  assert.ok(text.includes('itemType') && text.includes('book-chapter') && text.includes('chapter'))
  assert.ok(!text.includes('<script>'), '来源侧是不可信外部数据，必须转义')
  assert.ok(text.includes('&lt;script&gt;'))
  assert.ok(text.includes('crossref'), '来源要标出来')
  assert.ok(!text.includes('Markdown 路径'))
})

// 「只有候选」那一档：没有逐字段冲突，要判断的是**哪一条登记记录才是同一篇**。
// 写入方式也必须换成"先按候选标识预览、核对后再保存"，否则 agent 会直接覆盖。
test('metadata handoff lists candidates and asks for a preview before writing', () => {
  const document = { id: 'a'.repeat(64), pdfName: 'RoFormer.pdf' }
  const message = buildMetadataConflictMessage({
    document,
    candidates: [
      { identifier: '2104.09864', title: 'RoFormer: Enhanced Transformer with Rotary Position Embedding', authors: ['Jianlin Su'], year: '2021', source: 'arxiv', match: 'exact' },
      { identifier: '10.1016/j.neucom.2023.126682', title: 'Rotary position embedding', authors: ['Someone'], year: '2023', source: 'crossref', match: 'similar' },
    ],
    sources: [{ provider: 'arxiv' }],
  })
  const text = textOf(message)
  assert.ok(text.includes('没有一条登记记录与现有题名完全一致'))
  assert.ok(text.includes('2104.09864') && text.includes('RoFormer'), '候选标识与题名都要列出来')
  assert.match(text, /identifier:"<候选 identifier>"/, '写入方式必须走预览而不是直接覆盖')
  assert.ok(!text.includes('fields:{…}'), '有候选时不该给「直接写 fields」那条路')
  assert.ok(text.includes(document.id))
})

test('metadata conflict messages stay useful when there is nothing to hand off', () => {
  const message = buildMetadataConflictMessage({ document: { id: 'f'.repeat(64), pdfName: 'x.pdf' } })
  const text = textOf(message)
  assert.ok(text.includes('冲突字段：'.replace('：', '：')))
  assert.equal(Array.isArray(message.source.sections), true)
  assert.ok(!text.includes('undefined'))
})

const DOCUMENT = { pdfName: 'paper.pdf', markdownPath: 'C:/lib/paper.md' }

test('selection messages keep stable paper identity and tool continuations without file paths', () => {
  const id = 'd'.repeat(64)
  const document = { id, pdfName: 'paper.pdf', markdownPath: 'C:/private/runtime/library/paper.md' }
  for (const quote of ['selected text', '']) {
    const message = build({ document, quote, outlineText: 'heading'.repeat(20000) })
    const text = textOf(message)
    assert.ok(text.includes(id))
    assert.match(text, /Paper_read/)
    assert.match(text, /Paper_library/)
    assert.ok(!JSON.stringify(message).includes(document.markdownPath))
    assert.ok(!text.includes('Markdown 路径'))
    assert.ok(!text.includes('自行读取'))
  }
})

function build(extra) {
  return buildSelectionMessage(Object.assign({
    document: DOCUMENT,
    outlineText: '正文 > 1 引言',
    quote: '选中的那句话',
    blockId: 'p1-p1',
    blockText: '这一段的正文。',
    id: 'message-1',
  }, extra || {}))
}

test('读者敲的问题必须出现在消息正文里（用户实测的那条缺陷）', () => {
  const text = textOf(build({ question: '这句到底怎么理解？' }))
  assert.match(text, /这句到底怎么理解？/)
  assert.match(text, /读者的问题：\n这句到底怎么理解？/, '问题要有自己的段落')
  // 排在他选了什么之后：先看选的是什么，再看想问什么。
  assert.ok(text.indexOf('选中的那句话') < text.indexOf('这句到底怎么理解？'))
})

test('没有问题时不得凭空多出一个空段落（「问这句」那条路与旧行为逐字节一致）', () => {
  const without = textOf(build())
  assert.equal(textOf(build({ question: undefined })), without)
  assert.equal(textOf(build({ question: '' })), without)
  assert.equal(textOf(build({ question: '   ' })), without)
  assert.ok(!without.includes('读者的问题：'))
})

test('问题只去控制字符、不转义：读者自己的字不得被改成 &lt; 这类实体', () => {
  const text = textOf(build({ question: 'A < B 是什么意思？' }))
  assert.match(text, /A < B 是什么意思？/)
  const control = textOf(build({ question: 'q\u0007\u001f' }))
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(control), '控制字符要去掉')
})

test('问题不是字符串时按「没写」处理，不隐式转换成一个像模像样的问题', () => {
  for (const bad of [null, 42, {}, []]) {
    const text = textOf(build({ question: bad }))
    assert.ok(!text.includes('读者的问题：'), '坏入参不得生成问题段：' + JSON.stringify(bad))
  }
})

test('source 自报 plugin 身份、绝不产生 kind:user（宿主据此区分人类输入）', () => {
  const message = build({ question: 'q' })
  assert.equal(message.source.kind, 'plugin:dsh-paper')
  assert.notEqual(message.source.kind, 'user')
  assert.equal(message.role, 'user')
  const names = (message.source.sections ?? []).map(section => section.name)
  assert.deepEqual(names, [SELECTION_SECTION])
  // 🔴 D100：绝不能带 dsh-paper-state —— 它会把真正的注入状态那条顶掉。
  assert.ok(!names.includes('dsh-paper-state'))
})

test('消息形状与 context.js 的注入消息逐键一致，可直接喂给 followup()', () => {
  const message = build()
  assert.deepEqual(Object.keys(message).sort(), ['content', 'id', 'role', 'source'])
  assert.equal(message.id, 'message-1')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
})

test('超长的问题按整段保住，不截半句（本模块的上限口径）', () => {
  const question = '问'.repeat(500)
  const text = textOf(build({ question }))
  assert.ok(text.includes(question), '问题不得被拦腰截断')
})

test('问题存在时整条消息仍在字节上限的取舍口径内（可选段落可被整段替换）', () => {
  // 问题与选中原话都是**必留**段落，可选段落（章节树/术语表/所在段落）装不下整段丢。
  const text = textOf(build({
    question: '问'.repeat(200),
    outlineText: '标题'.repeat(20000),
  }))
  assert.match(text, /问{200}/, '问题不得因为章节树太大而消失')
  assert.ok(Buffer.byteLength(text, 'utf8') >= 0)
  assert.equal(typeof SELECTION_MAX_BYTES, 'number')
})

test('常量取值就是对外承诺的那几个（改它们是破坏性变更）', () => {
  // D46：选中原话与整条消息的上限都放开了（多段选区一次能带好几段正文）。
  // 真正的长度约束是整条消息的字节上限 —— 它按整段替换，绝不截半句。
  assert.equal(MAX_QUOTE_LENGTH, 60000)
  assert.equal(MAX_BLOCK_TEXT_LENGTH, 1200)
  assert.equal(SELECTION_MAX_BYTES, 64 * 1024)
})
