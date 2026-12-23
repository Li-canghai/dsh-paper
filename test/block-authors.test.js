import assert from 'node:assert/strict'
import test from 'node:test'

import { authorsFromBlockList, parseAuthorLine, titleFromBlockList } from '../lib/block-authors.js'
import { plainInlineText } from '../lib/inline-html.js'

/**
 * 从块列表取标题与作者。
 *
 * 🔴 为什么不能用 `titleFromBlocks`（translate-prompts.js）：它只认 `type === 'heading'`，
 * 而**这个库 73/73 篇一个 heading 都没有**（实测块类型只有 text 13055 / ref_text 4128 /
 * table 671 / equation 498 …）。所以这里按**位置**取：第一个 text 是标题、作者行紧随其后。
 *
 * 下面每个 `texts` 都抄自真实块列表（原文的 `<sup>`/`<sub>` 都在），不是编的样例 ——
 * 这些形状（脚注粘在姓后、单位混在作者行、空格并排、邮箱占位符）都是实际踩到的。
 */

const blocksOf = texts => texts.map(text => ({ type: 'text', text }))
const titleOf = texts => titleFromBlockList(blocksOf(texts), plainInlineText)
const authorsOf = texts => authorsFromBlockList(blocksOf(texts), plainInlineText)

test('标题取第一个 text 块；Abstract 之类结构标题不算', () => {
  assert.equal(titleOf(['Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory', 'Prateek Chhikara']),
    'Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory')
  // 首个 text 是结构标题时继续往后找。
  assert.equal(titleOf(['Abstract', 'STALE: Can LLM Agents Know When Their Memories Are No Longer Valid?']),
    'STALE: Can LLM Agents Know When Their Memories Are No Longer Valid?')
  // 全都不像标题 → 空串，调用方据此保留原样，绝不拿文件名冒充标题。
  assert.equal(titleOf(['Abstract', '1 Introduction', 'a@b.com']), '')
  assert.equal(titleOf([]), '')
})

test('作者行：逗号分隔 + 末位 and（Mem0 的真实形状）', () => {
  const result = authorsOf([
    'Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory',
    'Prateek Chhikara, Dev Khant, Saket Aryan, Taranjeet Singh, and Deshraj Yadav',
    'research@mem0.ai',
  ])
  assert.deepEqual(result.authors, ['Prateek Chhikara', 'Dev Khant', 'Saket Aryan', 'Taranjeet Singh', 'Deshraj Yadav'])
  assert.equal(result.etal, false, '名单是完整的，不该标 etal')
})

test('作者行：脚注编号粘在姓后面（STALE 的真实形状）', () => {
  const result = authorsOf([
    'STALE: Can LLM Agents Know When Their Memories Are No Longer Valid?',
    'Hanxiang Chao<sup>1∗</sup>, Yihan Bai<sup>1∗</sup>, Rui Sheng<sup>3</sup>, Tianle Li<sup>2</sup>',
    'Wuhan University<sup>1</sup>, The Chinese University of Hong Kong<sup>2</sup>',
  ])
  // 🔴 不能是 `Rui Sheng3`：脚注数字混进名字会让引用写出一个不存在的姓。
  assert.deepEqual(result.authors, ['Hanxiang Chao', 'Yihan Bai', 'Rui Sheng', 'Tianle Li'])
  assert.equal(result.etal, false)
})

test('作者行：空格并排（LoCoMo 的真实形状）', () => {
  const result = authorsOf([
    'Evaluating Very Long-Term Conversational Memory of LLM Agents',
    'Adyasha Maharana<sup>1</sup> Dong-Ho Lee<sup>2</sup> Sergey Tulyakov<sup>3</sup> Mohit Bansal<sup>4</sup>',
    'University of North Carolina, Chapel Hill',
  ])
  // 靠脚注编号当分隔符拆开；"Dong-Ho Lee" 本身含空格，所以不能按空格拆。
  assert.deepEqual(result.authors, ['Adyasha Maharana', 'Dong-Ho Lee', 'Sergey Tulyakov', 'Mohit Bansal'])
})

test('作者行：名字后跟单位与邮箱占位符（“San Diego {…}@ucsd.edu” 的真实形状）', () => {
  const result = authorsOf([
    'Evaluating Memory in LLM Agents via Incremental Multi-Turn Interactions',
    'Yuanzhe Hu<sup>∗†</sup>\\*†, Yu Wang\\*†, Julian McAuley University of California, San Diego {yuh127, yuw164, jmcauley}@ucsd.edu',
  ])
  // 🔴 曾经因为「整块含 @ 就跳过」把这批论文的作者全丢了，下一块 `Datasets Source Code`
  // 于是被当成作者。名字后跟的单位（University … / San Diego）也不能进作者名。
  assert.deepEqual(result.authors, ['Yuanzhe Hu', 'Yu Wang', 'Julian McAuley'])
  assert.equal(result.etal, true, '单位尾巴被剥掉了，说明名单不完整')
})

test('作者行：整段带单位（ClawVM 的真实形状）→ 首作者 + etal，不是无作者', () => {
  const result = authorsOf([
    'ClawVM: Harness-Managed Virtual Memory for Stateful Tool-Using LLM Agents',
    'Mofasshara Rafique Independent Researcher Switzerland mo f ass har',
    'Abstract',
  ])
  assert.deepEqual(result.authors, ['Mofasshara Rafique'])
  // 🔴 标 etal 是关键：不标就等于断言这是单作者论文，而实际不是。错引比漏引严重。
  assert.equal(result.etal, true)
})

test('真的单作者就报单作者（不无脑标 etal）', () => {
  const result = authorsOf([
    'Control-Plane Placement Shapes Forgetting: An Architectural Study',
    'Dongxu Yang',
    'DeepLethe',
  ])
  assert.deepEqual(result.authors, ['Dongxu Yang'])
  assert.equal(result.etal, false)
})

test('Abstract 紧跟作者行时不能被当成作者名（ClawVM 相邻块）', () => {
  // 这一条单独钉 parseAuthorLine：它既要能拆 `Mofasshara Rafique …`，
  // 又要在轮到 `Abstract` 时返回空（由调用方去试下一块或放弃）。
  assert.deepEqual(parseAuthorLine('Abstract'), { authors: [], etal: false })
  assert.deepEqual(parseAuthorLine('1 Introduction'), { authors: [], etal: false })
  assert.deepEqual(parseAuthorLine('university of somewhere'), { authors: [], etal: false })
  assert.deepEqual(parseAuthorLine(''), { authors: [], etal: false })
})

test('摘要正文不能被当成作者行（“Stateful tool-using LLM agents treat …” 的真实形状）', () => {
  // 🔴 实测踩过：ClawVM 的签名行结尾是裸邮箱，被「含 @ 就跳过」判掉之后，
  // 下一个 text 块就是摘要 —— 它首词 `Stateful` 首字母大写，被 fallback 当成了作者名。
  // 引用于是写出「Stateful, 等. ClawVM: …」，一个不存在的作者。
  const result = authorsOf([
    'ClawVM: Harness-Managed Virtual Memory for Stateful Tool-Using LLM Agents',
    'Mofasshara Rafique Independent Researcher Switzerland mofasshara@hotmail.com',
    'Abstract',
    'Stateful tool-using LLM agents treat the context window as working memory, yet today’s agent harnesses manage residency and durability',
  ])
  assert.deepEqual(result.authors, ['Mofasshara Rafique'], '签名行带邮箱仍要能拆出作者')
  assert.equal(result.etal, true)

  // 整段没有签名行时，摘要正文也不能冒充作者。
  const noSignature = authorsOf([
    'Some Title',
    'Abstract',
    'Stateful tool-using LLM agents treat the context window as working memory, and this sentence is long enough to look like body text with many words in it',
  ])
  assert.deepEqual(noSignature.authors, [], '摘要正文不是作者行')
})

test('拆不干净时宁少写：只留可信名字并标 etal', () => {
  const mixed = parseAuthorLine('Jane Roe, some institution without caps, John Doe')
  assert.deepEqual(mixed.authors, ['Jane Roe', 'John Doe'])
  assert.equal(mixed.etal, true)
})
test('作者行冒充标题：带星号脚注或机构名的首块不能当标题（AgentPoison 的真实形状）', () => {
  // 🔴 实测：AgentPoison 的块 0 就是署名行，被当成标题后引用写出了
  // 「Zhaorun Chen, 等. Zhaorun Chen1∗, Zhen Xiang2, … 1University of Chicago …」——
  // 标题位置上是一句错误断言，比「标题是文件名」更糟。
  // 后面还有真标题块时，要跳过署名行继续往后找。
  assert.equal(titleOf([
    'Zhaorun Chen1\u2217, Zhen Xiang2, Chaowei Xiao3 1University of Chicago, 2University of Illinois',
    'Abstract',
    'AgentPoison: Red-teaming LLM Agents via Poisoning Memory',
  ]), 'AgentPoison: Red-teaming LLM Agents via Poisoning Memory')
  // 全是署名行/结构标题时返回空，交回上游保留原值（绝不拿作者行当标题）。
  assert.equal(titleOf([
    'Zhaorun Chen1\u2217, Zhen Xiang2, Chaowei Xiao3 1University of Chicago, 2University of Illinois',
    'Abstract',
  ]), '')
  // 纯粹的机构行也不能当标题。
  assert.equal(titleOf(['Department of Computer Science, Stanford University']), '')
})

test('标题里的数字不能被误判成脚注（SubtleMemory 的 `Project Page` 陷阱）', () => {
  // 🔴 只认星号/剑号，不认上标数字：`1 Harbin Institute…` 是单位行该拦，
  // 但真标题里出现数字很常见，按数字拦会误杀。
  assert.equal(titleOf(['1 Harbin Institute of Technology 2 Shanghai AI Laboratory']), '',
    '编号单位行不是标题')
  assert.equal(titleOf(['AgentPoison: Red-teaming LLM Agents']), 'AgentPoison: Red-teaming LLM Agents')
})

test('作者名含机构词时整块弃用，交回上游（HippoRAG / Generative Agents 的真实形状）', () => {
  // 🔴 六位作者各占一块、每块自带单位。曾经「跳过这块试下一块」，结果取到第 6 位的
  // `Carrie J. Cai Google` —— 只是换了个错名字。必须整篇弃用，让磁盘规范名兜底。
  const perBlock = authorsOf([
    'Generative Agents: Interactive Simulacra of Human Behavior',
    'Joon Sung Park Stanford University Stanford, USA joonspk@stanford.edu',
    'Meredith Ringel Morris Google DeepMind Seattle, WA, USA merrie@google.com',
    'Carrie J. Cai Google Research Mountain View, CA, USA cjcai@google.com',
  ])
  assert.deepEqual(perBlock.authors, [], '块列表这层给不出可信作者，交回上游')
  assert.equal(perBlock.etal, false)
})
